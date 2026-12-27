//! Embeddings are a replaceable projection. A base contains at most one vector
//! space, regardless of how many batches completed before a cancellation.
use super::embeddings::{self, KnowledgeEmbeddingConfig, EMBEDDING_BATCH_SIZE};
use super::*;
use std::sync::LazyLock;
use tokio::sync::watch;

const STALE: &str = "知识库或向量配置已变化，请重新生成向量";
static JOBS: LazyLock<Mutex<HashMap<String, watch::Sender<bool>>>> =
    LazyLock::new(Default::default);

pub fn cancel(kb_id: &str) {
    if let Some(flag) = JOBS.lock().unwrap_or_else(|e| e.into_inner()).get(kb_id) {
        flag.send_replace(true);
    }
}

pub fn profile(cfg: &KnowledgeEmbeddingConfig) -> Result<String, String> {
    if !cfg.enabled || cfg.model.trim().is_empty() {
        return Err("请先启用并配置语义向量模型的 Endpoint 与模型名称。".into());
    }
    let url = embeddings::normalize_embedding_url(&cfg.endpoint)?;
    let inputs = serde_json::json!([url, cfg.model.trim(), "title-heading-text-v1", INPUT_CHARS]);
    Ok(format!("hybrid:v2:{}:", version_hash(&inputs.to_string())))
}

pub(super) fn dimension(saved: &str, profile: &str) -> Option<usize> {
    saved.strip_prefix(profile)?.parse().ok().filter(|v| *v > 0)
}

pub(super) fn matches(base: &KnowledgeBase, profile: &str, dim: usize) -> bool {
    base.preset_id.is_none() && dimension(&base.embedding_profile, profile) == Some(dim)
}

/// Validate scope before sending a query to an optional embedding endpoint.
pub fn has_vectors(
    root: &Path,
    refs: &[KnowledgeReference],
    profile: &str,
) -> Result<bool, String> {
    for selected in resolve_selected_bases(root, refs)? {
        if selected.base.preset_id.is_some()
            || dimension(&selected.base.embedding_profile, profile).is_none()
        {
            continue;
        }
        let conn = open_db(root, &selected.base.id)?;
        let filter = serde_json::to_string(&selected.source_ids).map_err(|e| e.to_string())?;
        let ready = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM chunks c JOIN sources s ON s.id=c.source_id
             WHERE s.status='indexed' AND c.embedding_status='ready'
             AND (?1='null' OR c.source_id IN (SELECT value FROM json_each(?1))))",
                [filter],
                |r| r.get::<_, bool>(0),
            )
            .map_err(|e| e.to_string())?;
        if ready {
            return Ok(true);
        }
    }
    Ok(false)
}

const INPUT_CHARS: usize = 2400;
const SCOPE: &str = "FROM chunks c JOIN sources s ON s.id=c.source_id
    WHERE s.status='indexed' AND (?1 OR c.embedding_status!='ready')";
pub struct ChunkInput {
    id: String,
    hash: String,
    title: String,
    heading: Option<String>,
    pub input: String,
}

pub struct Job<'a> {
    root: &'a Path,
    kb: &'a str,
    cfg: &'a KnowledgeEmbeddingConfig,
    profile: String,
    saved: String,
    revision: String,
    cursor: String,
    rebuild: bool,
    cancelled: watch::Receiver<bool>,
    pub total: usize,
    pub completed: usize,
}

impl Drop for Job<'_> {
    fn drop(&mut self) {
        JOBS.lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(self.kb);
    }
}

impl<'a> Job<'a> {
    pub fn start(
        root: &'a Path,
        kb: &'a str,
        cfg: &'a KnowledgeEmbeddingConfig,
        force: bool,
    ) -> Result<Self, String> {
        let profile = profile(cfg)?;
        let conn = open_db(root, kb)?;
        conn.execute_batch("BEGIN DEFERRED")
            .map_err(|e| e.to_string())?;
        let base = base_from_row(&conn)?;
        if base.preset_id.is_some() {
            return Err("仅支持个人知识库生成向量".into());
        }
        let rebuild = force || dimension(&base.embedding_profile, &profile).is_none();
        let total = conn
            .query_row(&format!("SELECT COUNT(*) {SCOPE}"), [rebuild], |r| {
                r.get::<_, i64>(0).map(|v| v as usize)
            })
            .map_err(|e| e.to_string())?;
        let mut jobs = JOBS.lock().unwrap_or_else(|e| e.into_inner());
        if jobs.contains_key(kb) {
            return Err("此知识库已有向量生成任务".into());
        }
        let (cancel, cancelled) = watch::channel(false);
        jobs.insert(kb.to_owned(), cancel);
        Ok(Self {
            root,
            kb,
            cfg,
            profile,
            saved: base.embedding_profile,
            revision: base.index_revision,
            cursor: String::new(),
            rebuild,
            cancelled,
            total,
            completed: 0,
        })
    }

    pub fn is_cancelled(&self) -> bool {
        *self.cancelled.borrow()
    }

    pub async fn advance(&mut self, client: &reqwest::Client) -> Result<(), String> {
        let batch = self.next_batch()?;
        let texts = batch
            .iter()
            .map(|chunk| chunk.input.as_str())
            .collect::<Vec<_>>();
        let vectors = tokio::select! {
            biased;
            _ = self.cancelled.changed() => return Err("向量生成已取消".into()),
            result = embeddings::embed_with_client(client, self.cfg, &texts) => result?,
        };
        self.publish(&batch, &vectors)
    }

    fn verify(&self, conn: &Connection) -> Result<(), String> {
        if self.is_cancelled() {
            return Err("向量生成已取消".into());
        }
        let saved: String = conn
            .query_row(
                "SELECT embedding_profile FROM knowledge_base WHERE id=?1",
                [self.kb],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if self.saved != saved
            || index_revision(conn)? != self.revision
            || self.cfg != &embeddings::load_embedding_config(self.root)
        {
            return Err(STALE.into());
        }
        Ok(())
    }

    // Bound memory to the current batch. No database locks survive a network await.
    pub fn next_batch(&self) -> Result<Vec<ChunkInput>, String> {
        let conn = open_db(self.root, self.kb)?;
        conn.execute_batch("BEGIN DEFERRED")
            .map_err(|e| e.to_string())?;
        self.verify(&conn)?;
        let sql = format!(
            "SELECT c.id,c.hash,s.title,c.heading,c.text {SCOPE}
                           AND c.id>?2 ORDER BY c.id LIMIT ?3"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(
                params![self.rebuild, self.cursor, EMBEDDING_BATCH_SIZE as i64],
                |row| {
                    let title: String = row.get(2)?;
                    let heading: Option<String> = row.get(3)?;
                    let text: String = row.get(4)?;
                    let prefix = match heading.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        Some(h) => format!("{title} | {h}\n"),
                        None => format!("{title}\n"),
                    };
                    let input = prefix
                        .chars()
                        .chain(text.chars())
                        .take(INPUT_CHARS)
                        .collect();
                    Ok(ChunkInput {
                        id: row.get(0)?,
                        hash: row.get(1)?,
                        title,
                        heading,
                        input,
                    })
                },
            )
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        if rows.is_empty() && self.completed != self.total {
            return Err(STALE.into());
        }
        Ok(rows)
    }

    pub fn publish(&mut self, batch: &[ChunkInput], vectors: &[Vec<f32>]) -> Result<(), String> {
        let dim = embeddings::vector_dimension(vectors, batch.len())?;
        let next = format!("{}{dim}", self.profile);
        let mut conn = open_db(self.root, self.kb)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        self.verify(&tx)?;
        if self.rebuild && self.completed == 0 {
            // Clear the previous space and publish its first replacement atomically.
            tx.execute("UPDATE chunks SET embedding='[]',embedding_status='not_required' WHERE embedding_status='ready'",[])
              .map_err(|e|e.to_string())?;
        } else if self.saved != next {
            return Err("向量服务返回的维度已变化，请重建向量索引".into());
        }
        {
            let mut stmt=tx.prepare("UPDATE chunks SET embedding=?1,embedding_status='ready'
                WHERE id=?2 AND hash=?3 AND heading IS ?4
                AND EXISTS(SELECT 1 FROM sources s WHERE s.id=chunks.source_id AND s.status='indexed' AND s.title=?5)")
                .map_err(|e|e.to_string())?;
            for (chunk, vector) in batch.iter().zip(vectors) {
                let json = serde_json::to_string(vector).map_err(|e| e.to_string())?;
                if stmt
                    .execute(params![
                        json,
                        chunk.id,
                        chunk.hash,
                        chunk.heading,
                        chunk.title
                    ])
                    .map_err(|e| e.to_string())?
                    != 1
                {
                    return Err(STALE.into());
                }
            }
        }
        self.verify(&tx)?;
        tx.execute(
            "UPDATE knowledge_base SET embedding_profile=?1, updated_at_ms=?2 WHERE id=?3",
            params![next, now_millis() as i64, self.kb],
        )
        .map_err(|e| e.to_string())?;
        // Embeddings are not part of the immutable source/index revision.
        tx.commit().map_err(|e| e.to_string())?;
        self.saved = next;
        self.cursor.clone_from(&batch.last().unwrap().id);
        self.completed += batch.len();
        Ok(())
    }
}
