use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
pub const EMBEDDING_BATCH_SIZE: usize = 16;

#[derive(Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeEmbeddingConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub endpoint: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub api_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeEmbeddingConfigView {
    pub enabled: bool,
    pub endpoint: String,
    pub model: String,
    pub has_api_key: bool,
}

impl From<&KnowledgeEmbeddingConfig> for KnowledgeEmbeddingConfigView {
    fn from(config: &KnowledgeEmbeddingConfig) -> Self {
        Self {
            enabled: config.enabled,
            endpoint: config.endpoint.clone(),
            model: config.model.clone(),
            has_api_key: !config.api_key.trim().is_empty(),
        }
    }
}

fn config_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("knowledge").join("embedding_config.json")
}

pub fn load_embedding_config(app_data_dir: &Path) -> KnowledgeEmbeddingConfig {
    let path = config_path(app_data_dir);
    let Ok(bytes) = fs::read(&path) else {
        return KnowledgeEmbeddingConfig::default();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

pub fn save_embedding_config(
    app_data_dir: &Path,
    enabled: bool,
    endpoint: String,
    model: String,
    api_key: Option<String>,
    clear_api_key: bool,
) -> Result<KnowledgeEmbeddingConfigView, String> {
    let existing = load_embedding_config(app_data_dir);
    let endpoint = endpoint.trim().to_owned();
    if enabled {
        normalize_embedding_url(&endpoint)?;
        if model.trim().is_empty() {
            return Err("向量模型名称不能为空".into());
        }
    }
    let next_api_key = if clear_api_key {
        String::new()
    } else if let Some(key) = api_key
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
    {
        key
    } else if normalize_embedding_url(&endpoint)
        .ok()
        .is_some_and(|url| normalize_embedding_url(&existing.endpoint).as_ref() == Ok(&url))
    {
        existing.api_key
    } else {
        String::new()
    };
    let next = KnowledgeEmbeddingConfig {
        enabled,
        endpoint,
        model: model.trim().to_string(),
        api_key: next_api_key,
    };
    let path = config_path(app_data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建向量配置目录失败: {e}"))?;
    }
    let data = serde_json::to_vec_pretty(&next).map_err(|e| format!("序列化向量配置失败: {e}"))?;
    // A concurrent query must see either the old or the complete new config.
    let mut temp = tempfile::NamedTempFile::new_in(path.parent().unwrap())
        .map_err(|e| format!("创建临时向量配置失败: {e}"))?;
    temp.write_all(&data)
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|e| format!("保存向量配置失败: {e}"))?;
    temp.persist(&path)
        .map_err(|e| format!("保存向量配置失败: {e}"))?;
    Ok(KnowledgeEmbeddingConfigView::from(&next))
}

pub fn normalize_embedding_url(endpoint: &str) -> Result<String, String> {
    let mut url = url::Url::parse(endpoint.trim())
        .map_err(|e| format!("无效的向量模型 Endpoint URL: {e}"))?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("向量模型 Endpoint 仅支持无内嵌凭证的 http/https 地址".into());
    }
    let path = url.path().trim_end_matches('/');
    let lower = path.to_ascii_lowercase();
    let path = if lower.ends_with("/embeddings") || lower.ends_with("/api/embed") {
        path.to_owned()
    } else {
        format!("{path}/embeddings")
    };
    url.set_path(&path);
    Ok(url.to_string())
}

pub(crate) fn vector_dimension(vectors: &[Vec<f32>], expected: usize) -> Result<usize, String> {
    if vectors.len() != expected || vectors.is_empty() {
        return Err(format!(
            "向量响应数量不匹配: 预期 {expected}，实际 {}",
            vectors.len()
        ));
    }
    let dim = vectors[0].len();
    if dim == 0
        || vectors.iter().any(|v| {
            let norm = v.iter().map(|n| n * n).sum::<f32>();
            v.len() != dim || !norm.is_finite() || norm <= 0.0
        })
    {
        return Err("向量维度不一致或包含无效向量".into());
    }
    Ok(dim)
}

pub fn l2_normalize(vec: &mut [f32]) {
    let norm = vec.iter().map(|v| v * v).sum::<f32>().sqrt();
    if norm > 0.0 && norm.is_finite() {
        for v in vec.iter_mut() {
            *v /= norm;
        }
    }
}

pub fn cosine_dot(a: &[f32], b: &[f32]) -> f32 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    a.iter().zip(b.iter()).map(|(x, y)| x * y).sum::<f32>()
}

pub fn parse_embedding_json(raw: &str) -> Option<Vec<f32>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "[]" {
        return None;
    }
    let vec: Vec<f32> = serde_json::from_str(trimmed).ok()?;
    (!vec.is_empty()).then_some(vec)
}

pub fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))
}

pub async fn embed_with_client(
    client: &reqwest::Client,
    config: &KnowledgeEmbeddingConfig,
    texts: &[&str],
) -> Result<Vec<Vec<f32>>, String> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    let model = config.model.trim();
    if model.is_empty() {
        return Err("向量模型名称不能为空".into());
    }
    let url = normalize_embedding_url(&config.endpoint)?;
    let mut out = Vec::with_capacity(texts.len());
    for batch in texts.chunks(EMBEDDING_BATCH_SIZE) {
        let body = serde_json::to_vec(&serde_json::json!({
            "model": model,
            "input": batch,
        }))
        .map_err(|e| format!("序列化向量请求失败: {e}"))?;

        let mut req = client
            .post(&url)
            .header("Content-Type", "application/json")
            .body(body);
        if !config.api_key.trim().is_empty() {
            req = req.header("Authorization", format!("Bearer {}", config.api_key.trim()));
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("请求向量服务失败: {}", e.without_url()))?;
        let status = resp.status();
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("读取向量服务响应失败: {}", e.without_url()))?;
        if !status.is_success() {
            return Err(format!("向量服务返回错误 ({status})"));
        }
        let json: serde_json::Value =
            serde_json::from_slice(&bytes).map_err(|e| format!("向量服务返回了无效 JSON: {e}"))?;

        let parsed = parse_embedding_response(&json, batch.len())?;
        for mut vec in parsed {
            if out
                .first()
                .is_some_and(|first: &Vec<f32>| first.len() != vec.len())
            {
                return Err("向量服务批次维度不一致".into());
            }
            l2_normalize(&mut vec);
            out.push(vec);
        }
    }
    Ok(out)
}

fn parse_embedding_response(
    json: &serde_json::Value,
    expected: usize,
) -> Result<Vec<Vec<f32>>, String> {
    if let Some(data) = json.get("data").and_then(|v| v.as_array()) {
        let mut items: Vec<(usize, Vec<f32>)> = Vec::with_capacity(data.len());
        for (fallback_idx, entry) in data.iter().enumerate() {
            let idx = match entry.get("index") {
                None => fallback_idx,
                Some(index) => index
                    .as_u64()
                    .and_then(|n| usize::try_from(n).ok())
                    .ok_or_else(|| "向量响应索引无效".to_string())?,
            };
            let arr = entry
                .get("embedding")
                .and_then(|v| v.as_array())
                .ok_or_else(|| "向量响应缺少 data[].embedding".to_string())?;
            let vec: Vec<f32> = arr
                .iter()
                .map(|v| {
                    v.as_f64()
                        .map(|f| f as f32)
                        .ok_or_else(|| "向量元素非数字".to_string())
                })
                .collect::<Result<Vec<_>, _>>()?;
            items.push((idx, vec));
        }
        items.sort_by_key(|(idx, _)| *idx);
        if items
            .iter()
            .enumerate()
            .any(|(position, (idx, _))| *idx != position)
        {
            return Err("向量响应索引缺失、重复或越界".into());
        }
        let vectors: Vec<_> = items.into_iter().map(|(_, v)| v).collect();
        vector_dimension(&vectors, expected)?;
        return Ok(vectors);
    }
    if let Some(embeddings) = json.get("embeddings").and_then(|v| v.as_array()) {
        let mut result = Vec::with_capacity(embeddings.len());
        for item in embeddings {
            let arr = item
                .as_array()
                .ok_or_else(|| "向量响应 embeddings 元素非数组".to_string())?;
            let vec: Vec<f32> = arr
                .iter()
                .map(|v| {
                    v.as_f64()
                        .map(|f| f as f32)
                        .ok_or_else(|| "向量元素非数字".to_string())
                })
                .collect::<Result<Vec<_>, _>>()?;
            result.push(vec);
        }
        vector_dimension(&result, expected)?;
        return Ok(result);
    }
    Err("无法识别向量服务响应格式（需要 OpenAI data[].embedding 或 Ollama embeddings[][]）".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_urls_vectors_and_parses_openai_and_ollama_payloads() {
        assert_eq!(
            normalize_embedding_url("http://127.0.0.1:11434/v1").unwrap(),
            "http://127.0.0.1:11434/v1/embeddings"
        );
        assert_eq!(
            normalize_embedding_url("http://127.0.0.1:11434/api/embed").unwrap(),
            "http://127.0.0.1:11434/api/embed"
        );
        let openai = serde_json::json!({
            "data": [
                { "index": 1, "embedding": [0.0, 2.0] },
                { "index": 0, "embedding": [3.0, 4.0] }
            ]
        });
        let vecs = parse_embedding_response(&openai, 2).unwrap();
        assert_eq!(vecs[0], vec![3.0, 4.0]);
        assert_eq!(vecs[1], vec![0.0, 2.0]);
        let mut a = vec![3.0, 4.0];
        l2_normalize(&mut a);
        assert!((cosine_dot(&a, &a) - 1.0).abs() < 1e-5);
        assert_eq!(parse_embedding_json("[]"), None);

        let ollama = serde_json::json!({ "embeddings": [[1.0, 0.0]] });
        assert_eq!(
            parse_embedding_response(&ollama, 1).unwrap(),
            vec![vec![1.0, 0.0]]
        );
    }

    #[test]
    fn saves_and_preserves_api_key_without_leaking_in_view() {
        let dir = tempfile::tempdir().unwrap();
        let saved = save_embedding_config(
            dir.path(),
            true,
            "http://localhost:1234/v1".into(),
            "bge-m3".into(),
            Some("secret-token".into()),
            false,
        )
        .unwrap();
        assert!(saved.has_api_key);
        let updated = save_embedding_config(
            dir.path(),
            true,
            "http://localhost:1234/v1".into(),
            "bge-m3".into(),
            None,
            false,
        )
        .unwrap();
        assert!(updated.has_api_key);
        assert_eq!(load_embedding_config(dir.path()).api_key, "secret-token");
        let cleared = save_embedding_config(
            dir.path(),
            false,
            "http://localhost:1234/v1".into(),
            "bge-m3".into(),
            None,
            true,
        )
        .unwrap();
        assert!(!cleared.has_api_key);
    }

    #[test]
    fn invalid_or_ambiguous_embedding_responses_are_never_attached_to_inputs() {
        for json in [
            serde_json::json!({"data":[{"index":0,"embedding":[1]},{"index":0,"embedding":[2]}]}),
            serde_json::json!({"data":[{"index":0,"embedding":[1]},{"index":2,"embedding":[2]}]}),
            serde_json::json!({"data":[{"index":-1,"embedding":[1]},{"embedding":[2]}]}),
            serde_json::json!({"embeddings":[[1,2],[1]]}),
            serde_json::json!({"embeddings":[[],[]]}),
            serde_json::json!({"embeddings":[[0,0],[0,2]]}),
            serde_json::json!({"embeddings":[[1e100],[1]]}),
        ] {
            assert!(parse_embedding_response(&json, 2).is_err());
        }
    }

    #[test]
    fn changing_the_endpoint_does_not_reuse_secrets_or_expose_them_in_a_profile() {
        let dir = tempfile::tempdir().unwrap();
        let provider = "https://example.test/v1";
        save_embedding_config(
            dir.path(),
            true,
            provider.into(),
            "m".into(),
            Some("key".into()),
            false,
        )
        .unwrap();
        let equivalent = save_embedding_config(
            dir.path(),
            true,
            format!("{provider}/embeddings/"),
            "m".into(),
            None,
            false,
        )
        .unwrap();
        assert!(equivalent.has_api_key);
        let changed = save_embedding_config(
            dir.path(),
            true,
            "https://other.test/v1".into(),
            "m".into(),
            None,
            false,
        )
        .unwrap();
        assert!(!changed.has_api_key);
        assert!(normalize_embedding_url("https://example:pw@example.test/v1").is_err());
        assert_eq!(
            normalize_embedding_url("https://example.test/v1?version=22").unwrap(),
            "https://example.test/v1/embeddings?version=22"
        );
    }
}
