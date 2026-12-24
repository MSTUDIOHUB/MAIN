use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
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
    let next_api_key = if clear_api_key {
        String::new()
    } else if let Some(key) = api_key.map(|k| k.trim().to_string()).filter(|k| !k.is_empty()) {
        key
    } else {
        existing.api_key
    };
    let next = KnowledgeEmbeddingConfig {
        enabled,
        endpoint: endpoint.trim().to_string(),
        model: model.trim().to_string(),
        api_key: next_api_key,
    };
    let path = config_path(app_data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建向量配置目录失败: {e}"))?;
    }
    let data = serde_json::to_vec_pretty(&next)
        .map_err(|e| format!("序列化向量配置失败: {e}"))?;
    fs::write(&path, data).map_err(|e| format!("保存向量配置失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    Ok(KnowledgeEmbeddingConfigView::from(&next))
}

pub fn normalize_embedding_url(endpoint: &str) -> Result<String, String> {
    let trimmed = endpoint.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("向量模型 Endpoint 不能为空".into());
    }
    let parsed = url::Url::parse(trimmed).map_err(|e| format!("无效的向量模型 Endpoint URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("向量模型 Endpoint 仅支持 http/https".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.ends_with("/embeddings") || lower.ends_with("/api/embed") {
        Ok(trimmed.to_string())
    } else {
        Ok(format!("{trimmed}/embeddings"))
    }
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

pub async fn embed_texts(
    config: &KnowledgeEmbeddingConfig,
    texts: &[String],
) -> Result<Vec<Vec<f32>>, String> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    let model = config.model.trim();
    if model.is_empty() {
        return Err("向量模型名称不能为空".into());
    }
    let url = normalize_embedding_url(&config.endpoint)?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;

    let mut out = Vec::with_capacity(texts.len());
    for batch in texts.chunks(16) {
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
            .map_err(|e| format!("请求向量服务失败 ({url}): {e}"))?;
        let status = resp.status();
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("读取向量服务响应失败: {e}"))?;
        if !status.is_success() {
            let preview = String::from_utf8_lossy(&bytes);
            let short: String = preview.chars().take(240).collect();
            return Err(format!("向量服务返回错误 ({status}): {short}"));
        }
        let json: serde_json::Value = serde_json::from_slice(&bytes)
            .map_err(|e| format!("向量服务返回了无效 JSON: {e}"))?;

        let parsed = parse_embedding_response(&json, batch.len())?;
        for mut vec in parsed {
            l2_normalize(&mut vec);
            out.push(vec);
        }
    }
    Ok(out)
}

fn parse_embedding_response(json: &serde_json::Value, expected: usize) -> Result<Vec<Vec<f32>>, String> {
    if let Some(data) = json.get("data").and_then(|v| v.as_array()) {
        let mut items: Vec<(usize, Vec<f32>)> = Vec::with_capacity(data.len());
        for (fallback_idx, entry) in data.iter().enumerate() {
            let idx = entry
                .get("index")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize)
                .unwrap_or(fallback_idx);
            let arr = entry
                .get("embedding")
                .and_then(|v| v.as_array())
                .ok_or_else(|| "向量响应缺少 data[].embedding".to_string())?;
            let vec: Vec<f32> = arr
                .iter()
                .map(|v| v.as_f64().map(|f| f as f32).ok_or_else(|| "向量元素非数字".to_string()))
                .collect::<Result<Vec<_>, _>>()?;
            items.push((idx, vec));
        }
        items.sort_by_key(|(idx, _)| *idx);
        if items.len() != expected {
            return Err(format!(
                "向量响应数量不匹配: 预期 {expected}，实际 {}",
                items.len()
            ));
        }
        return Ok(items.into_iter().map(|(_, v)| v).collect());
    }
    if let Some(embeddings) = json.get("embeddings").and_then(|v| v.as_array()) {
        let mut result = Vec::with_capacity(embeddings.len());
        for item in embeddings {
            let arr = item
                .as_array()
                .ok_or_else(|| "向量响应 embeddings 元素非数组".to_string())?;
            let vec: Vec<f32> = arr
                .iter()
                .map(|v| v.as_f64().map(|f| f as f32).ok_or_else(|| "向量元素非数字".to_string()))
                .collect::<Result<Vec<_>, _>>()?;
            result.push(vec);
        }
        if result.len() != expected {
            return Err(format!(
                "向量响应数量不匹配: 预期 {expected}，实际 {}",
                result.len()
            ));
        }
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
        assert_eq!(parse_embedding_response(&ollama, 1).unwrap(), vec![vec![1.0, 0.0]]);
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
}
