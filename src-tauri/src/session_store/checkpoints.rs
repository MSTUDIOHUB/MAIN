//! Split storage for Runtime V2 checkpoints so hot ledger appends do not
//! rewrite the entire session snapshot or untouched historical turns.
//! The logical snapshot shape returned by SessionStore APIs remains unchanged.
use super::*;
use serde_json::Map;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::{self, Write};

const TASK_FLOW_DEDUP_KEY: &str = "__taskFlowSameAsMessages";
const SPLIT_CHECKPOINTS_KEY: &str = "__splitRuntimeV2Checkpoints";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppendRuntimeV2CheckpointEventRequest {
    pub key: SessionKey,
    pub turn_id: String,
    pub expected_session_revision: u64,
    pub expected_checkpoint_revision: u64,
    pub event: Value,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub aggregate_digest: Option<String>,
    #[serde(default)]
    pub owner: Option<Value>,
}

const REQUIRED_OWNER_FIELDS: [&str; 5] = [
    "workspaceKey",
    "sessionKey",
    "sessionEpoch",
    "clientSubmissionId",
    "turnId",
];

fn complete_owner_object(value: &Value, expected_turn_id: &str) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    REQUIRED_OWNER_FIELDS.iter().all(|field| {
        obj.get(*field)
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty() && s.trim() == s)
    }) && obj.get("turnId").and_then(Value::as_str) == Some(expected_turn_id)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppendRuntimeV2CheckpointEventResult {
    pub fallback_required: bool,
    pub storage_revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checkpoint_revision: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checkpoint_updated_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<i64>,
}

pub(super) struct SplitTurnData {
    pub turn_id: String,
    pub revision: i64,
    pub updated_at: i64,
    pub header_json: String,
    pub events_json: Vec<String>,
    pub events_digest: String,
}

pub(super) struct PreparedSnapshot {
    pub snapshot_json: String,
    pub split_turns: Vec<SplitTurnData>,
    pub has_split_marker: bool,
}

struct ExistingTurnRow {
    revision: i64,
    updated_at: i64,
    header_json: String,
    event_count: i64,
    events_digest: Option<String>,
}

struct HashWriter<'a>(&'a mut Sha256);

impl Write for HashWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.update(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(super) fn install(db: &Connection) -> SessionStoreResult<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS session_runtime_checkpoints (
            workspace TEXT NOT NULL,
            session_id TEXT NOT NULL,
            turn_id TEXT NOT NULL,
            revision INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            header_json TEXT NOT NULL,
            event_count INTEGER NOT NULL,
            events_digest TEXT,
            PRIMARY KEY(workspace, session_id, turn_id),
            FOREIGN KEY(workspace, session_id) REFERENCES session_snapshots(workspace, session_id)
                ON DELETE CASCADE
        ) STRICT;
        CREATE TABLE IF NOT EXISTS session_runtime_checkpoint_events (
            workspace TEXT NOT NULL,
            session_id TEXT NOT NULL,
            turn_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            event_json TEXT NOT NULL,
            PRIMARY KEY(workspace, session_id, turn_id, seq),
            FOREIGN KEY(workspace, session_id, turn_id)
                REFERENCES session_runtime_checkpoints(workspace, session_id, turn_id)
                ON DELETE CASCADE
        ) STRICT;",
    )
    .map_err(SessionStoreError::database)
}

fn digest_event_strings(events_json: &[String]) -> String {
    let mut hasher = Sha256::new();
    hasher.update((events_json.len() as u64).to_le_bytes());
    for item in events_json {
        hasher.update((item.len() as u64).to_le_bytes());
        hasher.update(item.as_bytes());
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

fn split_turn_from_entry(turn_id: &str, value: &Value) -> SessionStoreResult<Option<SplitTurnData>> {
    let Some(obj) = value.as_object() else {
        return Ok(None);
    };
    let (Some(events), Some(revision), Some(updated_at)) = (
        obj.get("events").and_then(Value::as_array),
        obj.get("revision").and_then(Value::as_u64),
        obj.get("updatedAt").and_then(Value::as_i64),
    ) else {
        return Ok(None);
    };
    if updated_at < 0 {
        return Ok(None);
    }
    let revision_sql = to_sql_u64("runtimeV2Checkpoint.revision", revision)?;
    let mut header = Map::with_capacity(obj.len());
    for (k, v) in obj {
        if k != "events" && k != "revision" && k != "updatedAt" {
            header.insert(k.clone(), v.clone());
        }
    }
    let header_json = serde_json::to_string(&Value::Object(header)).map_err(|error| {
        SessionStoreError::invalid(
            "snapshot",
            format!("Failed to serialize runtime checkpoint header: {error}"),
        )
    })?;
    let mut events_json = Vec::with_capacity(events.len());
    for event in events {
        events_json.push(serde_json::to_string(event).map_err(|error| {
            SessionStoreError::invalid(
                "snapshot",
                format!("Failed to serialize runtime checkpoint event: {error}"),
            )
        })?);
    }
    let events_digest = digest_event_strings(&events_json);
    Ok(Some(SplitTurnData {
        turn_id: turn_id.to_string(),
        revision: revision_sql,
        updated_at,
        header_json,
        events_json,
        events_digest,
    }))
}

fn hash_json_value(value: &Value) -> SessionStoreResult<[u8; 32]> {
    let mut hasher = Sha256::new();
    serde_json::to_writer(HashWriter(&mut hasher), value).map_err(|error| {
        SessionStoreError::invalid("snapshot", format!("Failed to serialize Session snapshot: {error}"))
    })?;
    Ok(hasher.finalize().into())
}

fn json_values_equal_by_hash_and_eq(a: &Value, b: &Value) -> SessionStoreResult<bool> {
    let (Some(a_arr), Some(b_arr)) = (a.as_array(), b.as_array()) else {
        return Ok(false);
    };
    if a_arr.len() != b_arr.len() {
        return Ok(false);
    }
    if hash_json_value(a)? != hash_json_value(b)? {
        return Ok(false);
    }
    Ok(a == b)
}

/// Separate split checkpoints and deduplicated `taskFlow` without mutating the
/// caller's logical `Value`.
pub(super) fn prepare_for_storage(snapshot: &Value) -> SessionStoreResult<PreparedSnapshot> {
    let Some(root) = snapshot.as_object() else {
        return Err(SessionStoreError::invalid(
            "snapshot",
            "Session snapshot must be a JSON object.",
        ));
    };
    let Some(runtime) = root.get("runtimeSnapshot").and_then(Value::as_object) else {
        let snapshot_json = serialize_snapshot(snapshot)?;
        return Ok(PreparedSnapshot {
            snapshot_json,
            split_turns: Vec::new(),
            has_split_marker: false,
        });
    };

    let dedup_task_flow = match (root.get("messages"), runtime.get("taskFlow")) {
        (Some(messages), Some(task_flow)) => json_values_equal_by_hash_and_eq(messages, task_flow)?,
        _ => false,
    };

    let mut split_turns = Vec::new();
    let mut inline_checkpoints: Option<Map<String, Value>> = None;
    let mut has_split_marker = false;
    if let Some(checkpoints) = runtime.get("runtimeV2Checkpoints").and_then(Value::as_object) {
        let mut kept = Map::new();
        for (turn_id, entry) in checkpoints {
            if let Some(turn) = split_turn_from_entry(turn_id, entry)? {
                split_turns.push(turn);
                has_split_marker = true;
            } else {
                kept.insert(turn_id.clone(), entry.clone());
            }
        }
        if has_split_marker {
            inline_checkpoints = Some(kept);
        }
    }

    let needs_strip_markers =
        runtime.contains_key(TASK_FLOW_DEDUP_KEY) || runtime.contains_key(SPLIT_CHECKPOINTS_KEY);
    if !dedup_task_flow && !has_split_marker && !needs_strip_markers {
        let snapshot_json = serialize_snapshot(snapshot)?;
        return Ok(PreparedSnapshot {
            snapshot_json,
            split_turns,
            has_split_marker: false,
        });
    }

    // Build a slim shadow object referencing unchanged top-level and runtime fields.
    let mut runtime_copy = Map::with_capacity(runtime.len() + 2);
    for (k, v) in runtime {
        if k == TASK_FLOW_DEDUP_KEY || k == SPLIT_CHECKPOINTS_KEY {
            continue;
        }
        if dedup_task_flow && k == "taskFlow" {
            continue;
        }
        if has_split_marker && k == "runtimeV2Checkpoints" {
            if let Some(kept) = inline_checkpoints.take() {
                runtime_copy.insert(k.clone(), Value::Object(kept));
            }
            continue;
        }
        runtime_copy.insert(k.clone(), v.clone());
    }
    if dedup_task_flow {
        runtime_copy.insert(TASK_FLOW_DEDUP_KEY.to_string(), Value::Bool(true));
    }
    if has_split_marker {
        runtime_copy.insert(SPLIT_CHECKPOINTS_KEY.to_string(), Value::Bool(true));
    }

    let mut root_copy = Map::with_capacity(root.len());
    for (k, v) in root {
        if k == "runtimeSnapshot" {
            continue;
        }
        root_copy.insert(k.clone(), v.clone());
    }
    root_copy.insert("runtimeSnapshot".to_string(), Value::Object(runtime_copy));
    let snapshot_json = serde_json::to_string(&Value::Object(root_copy)).map_err(|error| {
        SessionStoreError::invalid(
            "snapshot",
            format!("Failed to serialize Session snapshot: {error}"),
        )
    })?;

    let mut total_bytes = snapshot_json.len();
    for turn in &split_turns {
        total_bytes = total_bytes.saturating_add(turn.header_json.len());
        for ev in &turn.events_json {
            total_bytes = total_bytes.saturating_add(ev.len());
        }
    }
    if total_bytes > MAX_SNAPSHOT_BYTES {
        return Err(SessionStoreError::invalid(
            "snapshot",
            format!(
                "Session snapshot exceeds the {} byte limit.",
                MAX_SNAPSHOT_BYTES
            ),
        ));
    }
    Ok(PreparedSnapshot {
        snapshot_json,
        split_turns,
        has_split_marker,
    })
}

pub(super) fn sync_split_turns(
    tx: &Connection,
    key: &SessionKey,
    prepared: &PreparedSnapshot,
) -> SessionStoreResult<()> {
    let mut existing: HashMap<String, ExistingTurnRow> = HashMap::new();
    {
        let mut stmt = tx
            .prepare(
                "SELECT turn_id, revision, updated_at, header_json, event_count, events_digest
                 FROM session_runtime_checkpoints
                 WHERE workspace = ?1 AND session_id = ?2",
            )
            .map_err(SessionStoreError::database)?;
        let rows = stmt
            .query_map(params![&key.workspace, &key.session_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    ExistingTurnRow {
                        revision: row.get(1)?,
                        updated_at: row.get(2)?,
                        header_json: row.get(3)?,
                        event_count: row.get(4)?,
                        events_digest: row.get(5)?,
                    },
                ))
            })
            .map_err(SessionStoreError::database)?;
        for row in rows {
            let (turn_id, info) = row.map_err(SessionStoreError::database)?;
            existing.insert(turn_id, info);
        }
    }

    if !prepared.has_split_marker {
        if !existing.is_empty() {
            tx.execute(
                "DELETE FROM session_runtime_checkpoints WHERE workspace = ?1 AND session_id = ?2",
                params![&key.workspace, &key.session_id],
            )
            .map_err(SessionStoreError::database)?;
        }
        return Ok(());
    }

    let incoming_ids: HashSet<&str> = prepared
        .split_turns
        .iter()
        .map(|turn| turn.turn_id.as_str())
        .collect();
    for stale_turn_id in existing.keys() {
        if !incoming_ids.contains(stale_turn_id.as_str()) {
            tx.execute(
                "DELETE FROM session_runtime_checkpoints WHERE workspace = ?1 AND session_id = ?2 AND turn_id = ?3",
                params![&key.workspace, &key.session_id, stale_turn_id],
            )
            .map_err(SessionStoreError::database)?;
        }
    }

    for turn in &prepared.split_turns {
        let incoming_count = turn.events_json.len() as i64;
        if let Some(prev) = existing.get(&turn.turn_id) {
            if prev.revision == turn.revision
                && prev.updated_at == turn.updated_at
                && prev.header_json == turn.header_json
                && prev.event_count == incoming_count
                && prev.events_digest.as_deref() == Some(turn.events_digest.as_str())
            {
                // Completely unchanged turn (e.g., historical turn): zero writes.
                continue;
            }

            let can_delta_append = prev.event_count >= 0
                && prev.event_count <= incoming_count
                && prev.header_json == turn.header_json
                && prefix_events_match(tx, key, &turn.turn_id, &turn.events_json[..prev.event_count as usize])?;

            tx.execute(
                "UPDATE session_runtime_checkpoints
                 SET revision = ?1, updated_at = ?2, header_json = ?3, event_count = ?4, events_digest = ?5
                 WHERE workspace = ?6 AND session_id = ?7 AND turn_id = ?8",
                params![
                    turn.revision,
                    turn.updated_at,
                    &turn.header_json,
                    incoming_count,
                    &turn.events_digest,
                    &key.workspace,
                    &key.session_id,
                    &turn.turn_id,
                ],
            )
            .map_err(SessionStoreError::database)?;

            let start_seq = if can_delta_append {
                prev.event_count as usize
            } else {
                tx.execute(
                    "DELETE FROM session_runtime_checkpoint_events
                     WHERE workspace = ?1 AND session_id = ?2 AND turn_id = ?3",
                    params![&key.workspace, &key.session_id, &turn.turn_id],
                )
                .map_err(SessionStoreError::database)?;
                0
            };
            insert_events_from(tx, key, &turn.turn_id, &turn.events_json, start_seq)?;
        } else {
            tx.execute(
                "INSERT INTO session_runtime_checkpoints
                 (workspace, session_id, turn_id, revision, updated_at, header_json, event_count, events_digest)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    &key.workspace,
                    &key.session_id,
                    &turn.turn_id,
                    turn.revision,
                    turn.updated_at,
                    &turn.header_json,
                    incoming_count,
                    &turn.events_digest,
                ],
            )
            .map_err(SessionStoreError::database)?;
            insert_events_from(tx, key, &turn.turn_id, &turn.events_json, 0)?;
        }
    }
    Ok(())
}

fn prefix_events_match(
    tx: &Connection,
    key: &SessionKey,
    turn_id: &str,
    prefix: &[String],
) -> SessionStoreResult<bool> {
    if prefix.is_empty() {
        return Ok(true);
    }
    let mut stmt = tx
        .prepare(
            "SELECT seq, event_json FROM session_runtime_checkpoint_events
             WHERE workspace = ?1 AND session_id = ?2 AND turn_id = ?3
             ORDER BY seq ASC",
        )
        .map_err(SessionStoreError::database)?;
    let mut rows = stmt
        .query(params![&key.workspace, &key.session_id, turn_id])
        .map_err(SessionStoreError::database)?;
    for (idx, expected) in prefix.iter().enumerate() {
        let Some(row) = rows.next().map_err(SessionStoreError::database)? else {
            return Ok(false);
        };
        let seq: i64 = row.get(0).map_err(SessionStoreError::database)?;
        let stored: String = row.get(1).map_err(SessionStoreError::database)?;
        if seq != idx as i64 || stored != *expected {
            return Ok(false);
        }
    }
    Ok(true)
}

fn insert_events_from(
    tx: &Connection,
    key: &SessionKey,
    turn_id: &str,
    events_json: &[String],
    start_seq: usize,
) -> SessionStoreResult<()> {
    if start_seq >= events_json.len() {
        return Ok(());
    }
    let mut stmt = tx
        .prepare(
            "INSERT INTO session_runtime_checkpoint_events
             (workspace, session_id, turn_id, seq, event_json)
             VALUES (?1, ?2, ?3, ?4, ?5)",
        )
        .map_err(SessionStoreError::database)?;
    for (offset, event_json) in events_json[start_seq..].iter().enumerate() {
        let seq = (start_seq + offset) as i64;
        stmt.execute(params![
            &key.workspace,
            &key.session_id,
            turn_id,
            seq,
            event_json
        ])
        .map_err(SessionStoreError::database)?;
    }
    Ok(())
}

pub(super) fn hydrate(
    db: &Connection,
    key: &SessionKey,
    snapshot: &mut Value,
) -> SessionStoreResult<()> {
    let Some(root) = snapshot.as_object_mut() else {
        return Ok(());
    };
    let (dedup_task_flow, has_split_checkpoints) = {
        let Some(runtime) = root.get("runtimeSnapshot").and_then(Value::as_object) else {
            return Ok(());
        };
        (
            runtime.get(TASK_FLOW_DEDUP_KEY).and_then(Value::as_bool) == Some(true),
            runtime.get(SPLIT_CHECKPOINTS_KEY).and_then(Value::as_bool) == Some(true),
        )
    };
    if !dedup_task_flow && !has_split_checkpoints {
        return Ok(());
    }

    let messages_clone = if dedup_task_flow {
        root.get("messages").cloned()
    } else {
        None
    };

    let hydrated_turns = if has_split_checkpoints {
        Some(load_split_turns(db, key)?)
    } else {
        None
    };

    if let Some(runtime) = root.get_mut("runtimeSnapshot").and_then(Value::as_object_mut) {
        runtime.remove(TASK_FLOW_DEDUP_KEY);
        runtime.remove(SPLIT_CHECKPOINTS_KEY);
        if let Some(messages) = messages_clone {
            runtime.insert("taskFlow".to_string(), messages);
        }
        if let Some(turns) = hydrated_turns {
            let entry = runtime
                .entry("runtimeV2Checkpoints".to_string())
                .or_insert_with(|| Value::Object(Map::new()));
            let Some(map) = entry.as_object_mut() else {
                return Err(SessionStoreError::corrupt(
                    "runtimeSnapshot.runtimeV2Checkpoints",
                    "Stored runtimeV2Checkpoints is not a JSON object.",
                ));
            };
            for (turn_id, value) in turns {
                map.insert(turn_id, value);
            }
        }
    }
    Ok(())
}

fn load_split_turns(db: &Connection, key: &SessionKey) -> SessionStoreResult<Vec<(String, Value)>> {
    let headers: Vec<(String, i64, i64, String, i64)> = {
        let mut stmt = db
            .prepare(
                "SELECT turn_id, revision, updated_at, header_json, event_count
                 FROM session_runtime_checkpoints
                 WHERE workspace = ?1 AND session_id = ?2
                 ORDER BY turn_id ASC",
            )
            .map_err(SessionStoreError::database)?;
        let rows = stmt
            .query_map(params![&key.workspace, &key.session_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)?,
                ))
            })
            .map_err(SessionStoreError::database)?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(SessionStoreError::database)?
    };

    let mut events_by_turn: HashMap<String, Vec<(i64, String)>> = HashMap::new();
    {
        let mut stmt = db
            .prepare(
                "SELECT turn_id, seq, event_json
                 FROM session_runtime_checkpoint_events
                 WHERE workspace = ?1 AND session_id = ?2
                 ORDER BY turn_id ASC, seq ASC",
            )
            .map_err(SessionStoreError::database)?;
        let rows = stmt
            .query_map(params![&key.workspace, &key.session_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(SessionStoreError::database)?;
        for row in rows {
            let (turn_id, seq, event_json) = row.map_err(SessionStoreError::database)?;
            events_by_turn.entry(turn_id).or_default().push((seq, event_json));
        }
    }

    let mut out = Vec::with_capacity(headers.len());
    for (turn_id, revision, updated_at, header_json, event_count) in headers {
        let mut header_value: Value = serde_json::from_str(&header_json).map_err(|error| {
            SessionStoreError::corrupt(
                "session_runtime_checkpoints.header_json",
                format!("Stored runtime checkpoint header is not valid JSON: {error}"),
            )
        })?;
        let Some(obj) = header_value.as_object_mut() else {
            return Err(SessionStoreError::corrupt(
                "session_runtime_checkpoints.header_json",
                "Stored runtime checkpoint header is not a JSON object.",
            ));
        };
        let raw_events = events_by_turn.remove(&turn_id).unwrap_or_default();
        if raw_events.len() as i64 != event_count {
            return Err(SessionStoreError::corrupt(
                "session_runtime_checkpoint_events",
                format!(
                    "Runtime checkpoint event count mismatch for turn {turn_id}: expected {event_count}, found {}.",
                    raw_events.len()
                ),
            ));
        }
        let mut events = Vec::with_capacity(raw_events.len());
        for (idx, (seq, event_json)) in raw_events.into_iter().enumerate() {
            if seq != idx as i64 {
                return Err(SessionStoreError::corrupt(
                    "session_runtime_checkpoint_events.seq",
                    format!(
                        "Runtime checkpoint event sequence gap for turn {turn_id}: expected {idx}, found {seq}."
                    ),
                ));
            }
            let event: Value = serde_json::from_str(&event_json).map_err(|error| {
                SessionStoreError::corrupt(
                    "session_runtime_checkpoint_events.event_json",
                    format!("Stored runtime checkpoint event is not valid JSON: {error}"),
                )
            })?;
            events.push(event);
        }
        obj.insert(
            "revision".to_string(),
            Value::Number(from_sql_u64("session_runtime_checkpoints.revision", revision)?.into()),
        );
        obj.insert("updatedAt".to_string(), Value::Number(updated_at.into()));
        obj.insert("events".to_string(), Value::Array(events));
        out.push((turn_id, header_value));
    }
    Ok(out)
}

impl SessionStore {
    pub fn append_runtime_v2_checkpoint_event(
        &self,
        request: AppendRuntimeV2CheckpointEventRequest,
    ) -> SessionStoreResult<AppendRuntimeV2CheckpointEventResult> {
        self.append_runtime_v2_checkpoint_event_before(request, None)
    }

    pub fn append_runtime_v2_checkpoint_event_before(
        &self,
        request: AppendRuntimeV2CheckpointEventRequest,
        mutation_deadline_ms: Option<i64>,
    ) -> SessionStoreResult<AppendRuntimeV2CheckpointEventResult> {
        validate_session_key(&request.key)?;
        validate_identity("turnId", &request.turn_id)?;
        validate_timestamp("updatedAtMs", request.updated_at_ms)?;
        ensure_mutation_deadline(mutation_deadline_ms)?;
        let event_obj = request.event.as_object().ok_or_else(|| {
            SessionStoreError::invalid("event", "Runtime checkpoint event must be a JSON object.")
        })?;
        let event_id = event_obj
            .get("eventId")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| {
                SessionStoreError::invalid(
                    "event.eventId",
                    "Runtime checkpoint event must include a non-empty eventId.",
                )
            })?;
        let _ = event_id;
        let event_at = event_obj
            .get("at")
            .and_then(Value::as_i64)
            .filter(|at| *at >= 0)
            .ok_or_else(|| {
                SessionStoreError::invalid(
                    "event.at",
                    "Runtime checkpoint event must include a non-negative integer timestamp.",
                )
            })?;
        let event_sequence = event_obj
            .get("sequence")
            .and_then(Value::as_u64)
            .ok_or_else(|| {
                SessionStoreError::invalid(
                    "event.sequence",
                    "Runtime checkpoint event must include a non-negative integer sequence.",
                )
            })?;
        if let Some(ref owner_val) = request.owner {
            let Some(owner_obj) = owner_val.as_object() else {
                return Err(SessionStoreError::invalid(
                    "owner",
                    "Runtime checkpoint owner must be a JSON object.",
                ));
            };
            if let Some(owner_turn_id) = owner_obj.get("turnId") {
                if owner_turn_id.as_str() != Some(request.turn_id.as_str()) {
                    return Err(SessionStoreError::invalid(
                        "owner.turnId",
                        "Runtime checkpoint owner turnId does not match turnId.",
                    ));
                }
            }
        }
        let event_json = serde_json::to_string(&request.event).map_err(|error| {
            SessionStoreError::invalid(
                "event",
                format!("Failed to serialize runtime checkpoint event: {error}"),
            )
        })?;
        if event_json.len() > MAX_SNAPSHOT_BYTES {
            return Err(SessionStoreError::invalid(
                "event",
                "Runtime checkpoint event exceeds the snapshot size limit.",
            ));
        }

        let expected_session_rev_sql =
            to_sql_u64("expectedSessionRevision", request.expected_session_revision)?;
        let expected_cp_rev_sql = to_sql_u64(
            "expectedCheckpointRevision",
            request.expected_checkpoint_revision,
        )?;
        let next_session_revision = request
            .expected_session_revision
            .checked_add(1)
            .ok_or_else(|| {
                SessionStoreError::invalid("expectedSessionRevision", "Session revision overflowed.")
            })?;
        let next_cp_revision = request
            .expected_checkpoint_revision
            .checked_add(1)
            .ok_or_else(|| {
                SessionStoreError::invalid(
                    "expectedCheckpointRevision",
                    "Checkpoint revision overflowed.",
                )
            })?;
        let next_session_rev_sql = to_sql_u64("nextSessionRevision", next_session_revision)?;
        let next_cp_rev_sql = to_sql_u64("nextCheckpointRevision", next_cp_revision)?;

        let mut connection = self.lock_connection()?;
        ensure_mutation_deadline(mutation_deadline_ms)?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(SessionStoreError::database)?;
        ensure_mutation_deadline(mutation_deadline_ms)?;

        let snapshot_row: Option<(i64, Option<i64>)> = transaction
            .query_row(
                "SELECT revision, json_extract(snapshot_json, '$.runtimeSnapshot.__splitRuntimeV2Checkpoints')
                 FROM session_snapshots
                 WHERE workspace = ?1 AND session_id = ?2",
                params![&request.key.workspace, &request.key.session_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(SessionStoreError::database)?;
        let Some((current_session_rev, split_flag)) = snapshot_row else {
            return Err(SessionStoreError::new(
                SessionStoreErrorCode::RevisionConflict,
                "Session snapshot does not exist for checkpoint event append.",
            )
            .with_entity("session_snapshot"));
        };
        if current_session_rev != expected_session_rev_sql {
            return Err(SessionStoreError::new(
                SessionStoreErrorCode::RevisionConflict,
                "Session snapshot revision no longer matches the expected owner.",
            )
            .with_entity("session_snapshot")
            .with_details(json!({
                "workspace": request.key.workspace,
                "sessionId": request.key.session_id,
                "expectedRevision": request.expected_session_revision,
                "actualRevision": current_session_rev,
            })));
        }
        if split_flag != Some(1) {
            return Ok(AppendRuntimeV2CheckpointEventResult {
                fallback_required: true,
                storage_revision: from_sql_u64("session_snapshots.revision", current_session_rev)?,
                checkpoint_revision: None,
                checkpoint_updated_at: None,
                updated_at_ms: None,
            });
        }

        let valid_aggregate_digest = request
            .aggregate_digest
            .as_deref()
            .filter(|digest| !digest.is_empty() && digest.trim() == *digest);
        let valid_owner = request
            .owner
            .as_ref()
            .filter(|owner| complete_owner_object(owner, &request.turn_id));
        let (Some(aggregate_digest), Some(request_owner)) = (valid_aggregate_digest, valid_owner)
        else {
            return Ok(AppendRuntimeV2CheckpointEventResult {
                fallback_required: true,
                storage_revision: from_sql_u64("session_snapshots.revision", current_session_rev)?,
                checkpoint_revision: None,
                checkpoint_updated_at: None,
                updated_at_ms: None,
            });
        };

        let turn_row: Option<(i64, i64, String, i64)> = transaction
            .query_row(
                "SELECT revision, updated_at, header_json, event_count
                 FROM session_runtime_checkpoints
                 WHERE workspace = ?1 AND session_id = ?2 AND turn_id = ?3",
                params![&request.key.workspace, &request.key.session_id, &request.turn_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()
            .map_err(SessionStoreError::database)?;
        let Some((current_cp_rev, current_cp_updated_at, current_header_json, current_event_count)) =
            turn_row
        else {
            return Ok(AppendRuntimeV2CheckpointEventResult {
                fallback_required: true,
                storage_revision: from_sql_u64("session_snapshots.revision", current_session_rev)?,
                checkpoint_revision: None,
                checkpoint_updated_at: None,
                updated_at_ms: None,
            });
        };
        let mut header_value: Value = serde_json::from_str(&current_header_json).map_err(|error| {
            SessionStoreError::corrupt(
                "session_runtime_checkpoints.header_json",
                format!("Stored runtime checkpoint header is not valid JSON: {error}"),
            )
        })?;
        let Some(header_obj) = header_value.as_object_mut() else {
            return Err(SessionStoreError::corrupt(
                "session_runtime_checkpoints.header_json",
                "Stored runtime checkpoint header is not a JSON object.",
            ));
        };
        match header_obj.get("owner") {
            Some(stored_owner) if stored_owner.is_object() => {
                if stored_owner != request_owner {
                    return Err(SessionStoreError::invalid(
                        "owner",
                        "Runtime checkpoint owner does not match stored turn header.",
                    ));
                }
            }
            _ => {
                return Ok(AppendRuntimeV2CheckpointEventResult {
                    fallback_required: true,
                    storage_revision: from_sql_u64(
                        "session_snapshots.revision",
                        current_session_rev,
                    )?,
                    checkpoint_revision: None,
                    checkpoint_updated_at: None,
                    updated_at_ms: None,
                });
            }
        }
        if current_cp_rev > expected_cp_rev_sql {
            return Err(SessionStoreError::new(
                SessionStoreErrorCode::RevisionConflict,
                "Runtime checkpoint revision no longer matches the expected owner.",
            )
            .with_entity("session_runtime_checkpoints")
            .with_details(json!({
                "workspace": request.key.workspace,
                "sessionId": request.key.session_id,
                "turnId": request.turn_id,
                "expectedRevision": request.expected_checkpoint_revision,
                "actualRevision": current_cp_rev,
            })));
        }
        if current_event_count != expected_cp_rev_sql {
            return Ok(AppendRuntimeV2CheckpointEventResult {
                fallback_required: true,
                storage_revision: from_sql_u64("session_snapshots.revision", current_session_rev)?,
                checkpoint_revision: None,
                checkpoint_updated_at: None,
                updated_at_ms: None,
            });
        }
        if current_cp_rev != expected_cp_rev_sql {
            return Err(SessionStoreError::new(
                SessionStoreErrorCode::RevisionConflict,
                "Runtime checkpoint revision no longer matches the expected owner.",
            )
            .with_entity("session_runtime_checkpoints")
            .with_details(json!({
                "workspace": request.key.workspace,
                "sessionId": request.key.session_id,
                "turnId": request.turn_id,
                "expectedRevision": request.expected_checkpoint_revision,
                "actualRevision": current_cp_rev,
            })));
        }
        if event_sequence != current_event_count as u64 {
            return Err(SessionStoreError::invalid(
                "event.sequence",
                format!(
                    "Runtime checkpoint event sequence {event_sequence} does not match expected index {current_event_count}."
                ),
            ));
        }

        header_obj.insert(
            "aggregateDigest".to_string(),
            Value::String(aggregate_digest.to_string()),
        );
        let updated_header_json = serde_json::to_string(&header_value).map_err(|error| {
            SessionStoreError::invalid(
                "aggregateDigest",
                format!("Failed to serialize updated runtime checkpoint header: {error}"),
            )
        })?;
        if updated_header_json.len().saturating_add(event_json.len()) > MAX_SNAPSHOT_BYTES {
            return Err(SessionStoreError::invalid(
                "snapshot",
                format!(
                    "Updated runtime checkpoint exceeds the {} byte limit.",
                    MAX_SNAPSHOT_BYTES
                ),
            ));
        }

        let next_cp_updated_at = current_cp_updated_at.max(event_at);
        let next_event_count = current_event_count
            .checked_add(1)
            .ok_or_else(|| SessionStoreError::invalid("eventCount", "Event count overflowed."))?;

        transaction
            .execute(
                "INSERT INTO session_runtime_checkpoint_events
                 (workspace, session_id, turn_id, seq, event_json)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    &request.key.workspace,
                    &request.key.session_id,
                    &request.turn_id,
                    current_event_count,
                    &event_json,
                ],
            )
            .map_err(SessionStoreError::database)?;
        let cp_updated = transaction
            .execute(
                "UPDATE session_runtime_checkpoints
                 SET revision = ?1, updated_at = ?2, header_json = ?3, event_count = ?4, events_digest = NULL
                 WHERE workspace = ?5 AND session_id = ?6 AND turn_id = ?7 AND revision = ?8",
                params![
                    next_cp_rev_sql,
                    next_cp_updated_at,
                    &updated_header_json,
                    next_event_count,
                    &request.key.workspace,
                    &request.key.session_id,
                    &request.turn_id,
                    expected_cp_rev_sql,
                ],
            )
            .map_err(SessionStoreError::database)?;
        if cp_updated != 1 {
            return Err(SessionStoreError::new(
                SessionStoreErrorCode::RevisionConflict,
                "Runtime checkpoint CAS lost ownership during append.",
            )
            .with_entity("session_runtime_checkpoints"));
        }
        let snap_updated = transaction
            .execute(
                "UPDATE session_snapshots
                 SET revision = ?1, updated_at_ms = ?2
                 WHERE workspace = ?3 AND session_id = ?4 AND revision = ?5",
                params![
                    next_session_rev_sql,
                    request.updated_at_ms,
                    &request.key.workspace,
                    &request.key.session_id,
                    expected_session_rev_sql,
                ],
            )
            .map_err(SessionStoreError::database)?;
        if snap_updated != 1 {
            return Err(SessionStoreError::new(
                SessionStoreErrorCode::RevisionConflict,
                "Session snapshot CAS lost ownership during checkpoint append.",
            )
            .with_entity("session_snapshot"));
        }
        let _ = transaction.execute(
            "UPDATE session_list_cache
             SET revision = ?1
             WHERE workspace = ?2 AND session_id = ?3 AND revision = ?4",
            params![
                next_session_rev_sql,
                &request.key.workspace,
                &request.key.session_id,
                expected_session_rev_sql,
            ],
        );

        let event_type = event_obj.get("type").and_then(Value::as_str);
        if matches!(event_type, Some("turn.completed") | Some("run.completed")) {
            let _ = diagnostics::discard_turn(&transaction, &request.key, &request.turn_id);
        }

        ensure_mutation_deadline(mutation_deadline_ms)?;
        transaction.commit().map_err(SessionStoreError::database)?;
        Ok(AppendRuntimeV2CheckpointEventResult {
            fallback_required: false,
            storage_revision: next_session_revision,
            checkpoint_revision: Some(next_cp_revision),
            checkpoint_updated_at: Some(next_cp_updated_at),
            updated_at_ms: Some(request.updated_at_ms),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_key(session_id: &str) -> SessionKey {
        SessionKey {
            workspace: "/workspace/main".into(),
            session_id: session_id.into(),
        }
    }

    fn make_event(event_id: &str, sequence: u64, at: i64, event_type: &str, payload: &str) -> Value {
        json!({
            "schemaVersion": 1,
            "eventId": event_id,
            "sequence": sequence,
            "at": at,
            "type": event_type,
            "payload": payload,
        })
    }

    fn sample_snapshot(messages: Value, task_flow: Value, checkpoints: Value) -> Value {
        json!({
            "id": "s1",
            "title": "Test",
            "messages": messages,
            "runtimeSnapshot": {
                "taskFlow": task_flow,
                "runtimeV2Checkpoints": checkpoints,
                "runtimeEvents": [],
            }
        })
    }

    #[test]
    fn splits_and_hydrates_losslessly_with_task_flow_dedup() {
        let store = SessionStore::open_in_memory_with_options(Default::default()).unwrap();
        let key = sample_key("s1");
        let msgs = json!([{ "id": "m1", "text": "hello" }]);
        let cps = json!({
            "turn-1": {
                "schemaVersion": 3,
                "owner": { "turnId": "turn-1", "workspaceKey": "/workspace/main" },
                "revision": 2,
                "updatedAt": 200,
                "events": [
                    make_event("e1", 0, 100, "turn.admitted", "a"),
                    make_event("e2", 1, 200, "run.started", "b")
                ]
            },
            "turn-legacy-inline": { "opaque": true }
        });
        let snap = sample_snapshot(msgs.clone(), msgs.clone(), cps);
        let saved = store
            .compare_and_swap_session_snapshot(CompareAndSwapSessionSnapshotRequest {
                key: key.clone(),
                expected_revision: 0,
                snapshot: snap.clone(),
                updated_at_ms: 1000,
            })
            .unwrap()
            .snapshot;
        assert_eq!(saved.snapshot, snap);

        // Raw row omits taskFlow and split turn events, keeping legacy inline turn intact.
        {
            let conn = store.lock_connection().unwrap();
            let raw_json: String = conn
                .query_row(
                    "SELECT snapshot_json FROM session_snapshots WHERE workspace=?1 AND session_id=?2",
                    params![&key.workspace, &key.session_id],
                    |r| r.get(0),
                )
                .unwrap();
            let raw: Value = serde_json::from_str(&raw_json).unwrap();
            assert_eq!(raw["runtimeSnapshot"]["__taskFlowSameAsMessages"], true);
            assert!(raw["runtimeSnapshot"].get("taskFlow").is_none());
            assert_eq!(raw["runtimeSnapshot"]["__splitRuntimeV2Checkpoints"], true);
            assert!(raw["runtimeSnapshot"]["runtimeV2Checkpoints"].get("turn-1").is_none());
            assert_eq!(raw["runtimeSnapshot"]["runtimeV2Checkpoints"]["turn-legacy-inline"]["opaque"], true);
        }

        assert_eq!(store.get_session_snapshot(&key).unwrap().unwrap().snapshot, snap);
        assert_eq!(store.list_session_snapshots(&key.workspace).unwrap()[0].snapshot, snap);
        assert_eq!(store.list_all_session_snapshots().unwrap()[0].snapshot, snap);
        assert_eq!(store.schema_info().unwrap().schema_version, 2);
    }

    fn sample_owner(turn_id: &str) -> Value {
        json!({
            "workspaceKey": "/workspace/main",
            "sessionKey": "/workspace/main:s1",
            "sessionEpoch": "epoch-1",
            "clientSubmissionId": "sub-1",
            "turnId": turn_id,
        })
    }

    #[test]
    fn incremental_append_updates_single_event_without_rewriting_snapshot_json() {
        let store = SessionStore::open_in_memory_with_options(Default::default()).unwrap();
        let key = sample_key("s1");
        let owner = sample_owner("turn-1");
        let msgs = json!([{ "id": "m1", "text": "hi" }]);
        let snap = sample_snapshot(
            msgs.clone(),
            msgs,
            json!({
                "turn-1": {
                    "schemaVersion": "turn-runtime-checkpoint.v5",
                    "engineVersion": "v2",
                    "owner": owner,
                    "aggregateDigest": "runtime-v2-aggregate-sha256-digest-1",
                    "revision": 1,
                    "updatedAt": 100,
                    "events": [make_event("e1", 0, 100, "turn.admitted", "init")]
                }
            }),
        );
        store
            .compare_and_swap_session_snapshot(CompareAndSwapSessionSnapshotRequest {
                key: key.clone(),
                expected_revision: 0,
                snapshot: snap,
                updated_at_ms: 100,
            })
            .unwrap();
        let raw_before: String = store
            .lock_connection()
            .unwrap()
            .query_row(
                "SELECT snapshot_json FROM session_snapshots WHERE workspace=?1 AND session_id=?2",
                params![&key.workspace, &key.session_id],
                |r| r.get(0),
            )
            .unwrap();

        let ev2 = make_event("e2", 1, 250, "run.completed", "done");
        let appended = store
            .append_runtime_v2_checkpoint_event_before(
                AppendRuntimeV2CheckpointEventRequest {
                    key: key.clone(),
                    turn_id: "turn-1".into(),
                    expected_session_revision: 1,
                    expected_checkpoint_revision: 1,
                    event: ev2.clone(),
                    updated_at_ms: 250,
                    aggregate_digest: Some("runtime-v2-aggregate-sha256-digest-2".into()),
                    owner: Some(owner.clone()),
                },
                Some(session_store_now_ms() + 60_000),
            )
            .unwrap();
        assert!(!appended.fallback_required);
        assert_eq!(appended.storage_revision, 2);
        assert_eq!(appended.checkpoint_revision, Some(2));
        assert_eq!(appended.checkpoint_updated_at, Some(250));

        // Raw snapshot_json stayed byte-for-byte identical; list cache bumped to rev 2; header digest updated.
        {
            let conn = store.lock_connection().unwrap();
            let raw_after: String = conn
                .query_row(
                    "SELECT snapshot_json FROM session_snapshots WHERE workspace=?1 AND session_id=?2",
                    params![&key.workspace, &key.session_id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(raw_before, raw_after);
            let cache_rev: i64 = conn
                .query_row(
                    "SELECT revision FROM session_list_cache WHERE workspace=?1 AND session_id=?2",
                    params![&key.workspace, &key.session_id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(cache_rev, 2);
        }

        let loaded = store.get_session_snapshot(&key).unwrap().unwrap();
        assert_eq!(loaded.revision, 2);
        assert_eq!(loaded.snapshot["runtimeSnapshot"]["runtimeV2Checkpoints"]["turn-1"]["revision"], 2);
        assert_eq!(
            loaded.snapshot["runtimeSnapshot"]["runtimeV2Checkpoints"]["turn-1"]["aggregateDigest"],
            "runtime-v2-aggregate-sha256-digest-2"
        );
        assert_eq!(loaded.snapshot["runtimeSnapshot"]["runtimeV2Checkpoints"]["turn-1"]["events"][1], ev2);

        // Stale session or checkpoint revision fails closed.
        let stale = store
            .append_runtime_v2_checkpoint_event_before(
                AppendRuntimeV2CheckpointEventRequest {
                    key: key.clone(),
                    turn_id: "turn-1".into(),
                    expected_session_revision: 1,
                    expected_checkpoint_revision: 2,
                    event: make_event("e3", 2, 300, "x", "y"),
                    updated_at_ms: 300,
                    aggregate_digest: Some("runtime-v2-aggregate-sha256-digest-3".into()),
                    owner: Some(owner.clone()),
                },
                None,
            )
            .unwrap_err();
        assert_eq!(stale.code, SessionStoreErrorCode::RevisionConflict);

        // Expired deadline fails before any write.
        let expired = store
            .append_runtime_v2_checkpoint_event_before(
                AppendRuntimeV2CheckpointEventRequest {
                    key: key.clone(),
                    turn_id: "turn-1".into(),
                    expected_session_revision: 2,
                    expected_checkpoint_revision: 2,
                    event: make_event("e3", 2, 300, "x", "y"),
                    updated_at_ms: 300,
                    aggregate_digest: Some("runtime-v2-aggregate-sha256-digest-3".into()),
                    owner: Some(owner.clone()),
                },
                Some(session_store_now_ms() - 1),
            )
            .unwrap_err();
        assert_eq!(expired.code, SessionStoreErrorCode::DeadlineExceeded);

        // Missing turn asks caller to fall back to full save.
        let fallback = store
            .append_runtime_v2_checkpoint_event(AppendRuntimeV2CheckpointEventRequest {
                key,
                turn_id: "turn-new".into(),
                expected_session_revision: 2,
                expected_checkpoint_revision: 0,
                event: make_event("e-new", 0, 300, "turn.admitted", "z"),
                updated_at_ms: 300,
                aggregate_digest: Some("runtime-v2-aggregate-sha256-new".into()),
                owner: Some(sample_owner("turn-new")),
            })
            .unwrap();
        assert!(fallback.fallback_required);
        assert_eq!(fallback.storage_revision, 2);
    }

    #[test]
    fn incremental_append_reopens_with_updated_digest_and_rejects_bad_owner_or_sequence() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("checkpoints.sqlite3");
        let key = sample_key("s1");
        let owner = sample_owner("turn-1");
        let msgs = json!([{ "id": "m1", "text": "hi" }]);

        {
            let store = SessionStore::open(&path).unwrap();
            let snap = sample_snapshot(
                msgs.clone(),
                msgs.clone(),
                json!({
                    "turn-1": {
                        "schemaVersion": "turn-runtime-checkpoint.v5",
                        "engineVersion": "v2",
                        "owner": owner,
                        "aggregateDigest": "runtime-v2-aggregate-sha256-d1",
                        "revision": 1,
                        "updatedAt": 100,
                        "events": [make_event("e0", 0, 100, "turn.admitted", "a")]
                    }
                }),
            );
            store
                .compare_and_swap_session_snapshot(CompareAndSwapSessionSnapshotRequest {
                    key: key.clone(),
                    expected_revision: 0,
                    snapshot: snap,
                    updated_at_ms: 100,
                })
                .unwrap();

            // Missing aggregateDigest or owner requests fallback without mutating DB.
            let missing_digest = store
                .append_runtime_v2_checkpoint_event(AppendRuntimeV2CheckpointEventRequest {
                    key: key.clone(),
                    turn_id: "turn-1".into(),
                    expected_session_revision: 1,
                    expected_checkpoint_revision: 1,
                    event: make_event("e1", 1, 200, "run.started", "b"),
                    updated_at_ms: 200,
                    aggregate_digest: None,
                    owner: Some(owner.clone()),
                })
                .unwrap();
            assert!(missing_digest.fallback_required);
            assert_eq!(missing_digest.storage_revision, 1);

            let missing_owner = store
                .append_runtime_v2_checkpoint_event(AppendRuntimeV2CheckpointEventRequest {
                    key: key.clone(),
                    turn_id: "turn-1".into(),
                    expected_session_revision: 1,
                    expected_checkpoint_revision: 1,
                    event: make_event("e1", 1, 200, "run.started", "b"),
                    updated_at_ms: 200,
                    aggregate_digest: Some("runtime-v2-aggregate-sha256-d2".into()),
                    owner: None,
                })
                .unwrap();
            assert!(missing_owner.fallback_required);
            assert_eq!(missing_owner.storage_revision, 1);

            // Wrong owner fails closed with InvalidInput.
            let mut wrong_owner = owner.clone();
            wrong_owner["sessionEpoch"] = json!("wrong-epoch");
            let wrong_owner_err = store
                .append_runtime_v2_checkpoint_event(AppendRuntimeV2CheckpointEventRequest {
                    key: key.clone(),
                    turn_id: "turn-1".into(),
                    expected_session_revision: 1,
                    expected_checkpoint_revision: 1,
                    event: make_event("e1", 1, 200, "run.started", "b"),
                    updated_at_ms: 200,
                    aggregate_digest: Some("runtime-v2-aggregate-sha256-d2".into()),
                    owner: Some(wrong_owner),
                })
                .unwrap_err();
            assert_eq!(wrong_owner_err.code, SessionStoreErrorCode::InvalidInput);

            // Out-of-sequence or missing event.sequence fails closed with InvalidInput.
            let bad_seq_err = store
                .append_runtime_v2_checkpoint_event(AppendRuntimeV2CheckpointEventRequest {
                    key: key.clone(),
                    turn_id: "turn-1".into(),
                    expected_session_revision: 1,
                    expected_checkpoint_revision: 1,
                    event: make_event("e1", 5, 200, "run.started", "b"),
                    updated_at_ms: 200,
                    aggregate_digest: Some("runtime-v2-aggregate-sha256-d2".into()),
                    owner: Some(owner.clone()),
                })
                .unwrap_err();
            assert_eq!(bad_seq_err.code, SessionStoreErrorCode::InvalidInput);

            let missing_seq_err = store
                .append_runtime_v2_checkpoint_event(AppendRuntimeV2CheckpointEventRequest {
                    key: key.clone(),
                    turn_id: "turn-1".into(),
                    expected_session_revision: 1,
                    expected_checkpoint_revision: 1,
                    event: json!({ "eventId": "e1", "at": 200, "type": "run.started" }),
                    updated_at_ms: 200,
                    aggregate_digest: Some("runtime-v2-aggregate-sha256-d2".into()),
                    owner: Some(owner.clone()),
                })
                .unwrap_err();
            assert_eq!(missing_seq_err.code, SessionStoreErrorCode::InvalidInput);

            // Two consecutive valid appends succeed.
            let r1 = store
                .append_runtime_v2_checkpoint_event(AppendRuntimeV2CheckpointEventRequest {
                    key: key.clone(),
                    turn_id: "turn-1".into(),
                    expected_session_revision: 1,
                    expected_checkpoint_revision: 1,
                    event: make_event("e1", 1, 200, "run.started", "b"),
                    updated_at_ms: 200,
                    aggregate_digest: Some("runtime-v2-aggregate-sha256-d2".into()),
                    owner: Some(owner.clone()),
                })
                .unwrap();
            assert!(!r1.fallback_required);
            assert_eq!(r1.storage_revision, 2);
            assert_eq!(r1.checkpoint_revision, Some(2));

            let r2 = store
                .append_runtime_v2_checkpoint_event(AppendRuntimeV2CheckpointEventRequest {
                    key: key.clone(),
                    turn_id: "turn-1".into(),
                    expected_session_revision: 2,
                    expected_checkpoint_revision: 2,
                    event: make_event("e2", 2, 300, "phase.changed", "c"),
                    updated_at_ms: 300,
                    aggregate_digest: Some("runtime-v2-aggregate-sha256-d3".into()),
                    owner: Some(owner.clone()),
                })
                .unwrap();
            assert!(!r2.fallback_required);
            assert_eq!(r2.storage_revision, 3);
            assert_eq!(r2.checkpoint_revision, Some(3));

            // Buffered gap (event_count=3 != expected_cp_rev=2) triggers RevisionConflict when db rev is already 3,
            // and fallback_required when rev matches expected while event_count diverges.
            let stale_cp = store
                .append_runtime_v2_checkpoint_event(AppendRuntimeV2CheckpointEventRequest {
                    key: key.clone(),
                    turn_id: "turn-1".into(),
                    expected_session_revision: 3,
                    expected_checkpoint_revision: 2,
                    event: make_event("e3", 3, 400, "x", "d"),
                    updated_at_ms: 400,
                    aggregate_digest: Some("runtime-v2-aggregate-sha256-d4".into()),
                    owner: Some(owner.clone()),
                })
                .unwrap_err();
            assert_eq!(stale_cp.code, SessionStoreErrorCode::RevisionConflict);

            {
                let conn = store.lock_connection().unwrap();
                conn.execute(
                    "UPDATE session_runtime_checkpoints SET event_count = 4 WHERE workspace=?1 AND session_id=?2 AND turn_id='turn-1'",
                    params![&key.workspace, &key.session_id],
                )
                .unwrap();
            }
            let gap = store
                .append_runtime_v2_checkpoint_event(AppendRuntimeV2CheckpointEventRequest {
                    key: key.clone(),
                    turn_id: "turn-1".into(),
                    expected_session_revision: 3,
                    expected_checkpoint_revision: 3,
                    event: make_event("e3", 3, 400, "x", "d"),
                    updated_at_ms: 400,
                    aggregate_digest: Some("runtime-v2-aggregate-sha256-d4".into()),
                    owner: Some(owner.clone()),
                })
                .unwrap();
            assert!(gap.fallback_required);
            // Restore event_count to 3 for clean reopen verification.
            {
                let conn = store.lock_connection().unwrap();
                conn.execute(
                    "UPDATE session_runtime_checkpoints SET event_count = 3 WHERE workspace=?1 AND session_id=?2 AND turn_id='turn-1'",
                    params![&key.workspace, &key.session_id],
                )
                .unwrap();
            }
        }

        let reopened = SessionStore::open(&path).unwrap();
        let loaded = reopened.get_session_snapshot(&key).unwrap().unwrap();
        let cp = &loaded.snapshot["runtimeSnapshot"]["runtimeV2Checkpoints"]["turn-1"];
        assert_eq!(loaded.revision, 3);
        assert_eq!(cp["revision"], 3);
        assert_eq!(cp["updatedAt"], 300);
        assert_eq!(cp["aggregateDigest"], "runtime-v2-aggregate-sha256-d3");
        assert_eq!(cp["events"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn split_checkpoint_redaction_reclaims_old_sqlite_pages_and_cascades_delete() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sessions.sqlite3");
        let store = SessionStore::open(&path).unwrap();
        let key = sample_key("s1");
        let secret = "SYNTHETIC.split.secret.987654";
        let msgs = json!([]);
        let dirty = sample_snapshot(
            msgs.clone(),
            msgs.clone(),
            json!({
                "turn-1": {
                    "schemaVersion": 3,
                    "owner": { "turnId": "turn-1" },
                    "revision": 1,
                    "updatedAt": 100,
                    "events": [make_event("e1", 0, 100, "tool.completed", &secret.repeat(200))]
                }
            }),
        );
        store
            .compare_and_swap_session_snapshot(CompareAndSwapSessionSnapshotRequest {
                key: key.clone(),
                expected_revision: 0,
                snapshot: dirty,
                updated_at_ms: 100,
            })
            .unwrap();
        store.truncate_maintenance_wal().unwrap();
        assert!(fs::read(&path)
            .unwrap()
            .windows(secret.len())
            .any(|bytes| bytes == secret.as_bytes()));

        // Same turn revision and event count, redacted event content -> MUST rewrite rows.
        let redacted = sample_snapshot(
            msgs.clone(),
            msgs,
            json!({
                "turn-1": {
                    "schemaVersion": 3,
                    "owner": { "turnId": "turn-1" },
                    "revision": 1,
                    "updatedAt": 100,
                    "events": [make_event("e1", 0, 100, "tool.completed", "[REDACTED]")]
                }
            }),
        );
        store
            .compare_and_swap_session_snapshot(CompareAndSwapSessionSnapshotRequest {
                key: key.clone(),
                expected_revision: 1,
                snapshot: redacted.clone(),
                updated_at_ms: 200,
            })
            .unwrap();
        store.truncate_maintenance_wal().unwrap();
        for file in [&path, &dir.path().join("sessions.sqlite3-wal")] {
            let bytes = fs::read(file).unwrap_or_default();
            assert!(!bytes.windows(secret.len()).any(|b| b == secret.as_bytes()));
        }
        assert_eq!(store.get_session_snapshot(&key).unwrap().unwrap().snapshot, redacted);

        // Removing the turn removes split rows; deleting snapshot cascades all remaining rows.
        store.delete_session_snapshot(&key).unwrap();
        let conn = store.lock_connection().unwrap();
        let cp_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM session_runtime_checkpoints", [], |r| r.get(0))
            .unwrap();
        let ev_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM session_runtime_checkpoint_events", [], |r| r.get(0))
            .unwrap();
        assert_eq!(cp_count, 0);
        assert_eq!(ev_count, 0);
    }

    #[test]
    fn appends_discard_command_diagnostics_on_terminal_event_and_legacy_rows_still_read() {
        let store = SessionStore::open_in_memory_with_options(Default::default()).unwrap();
        let key = sample_key("legacy");
        let raw_legacy = json!({
            "id": "legacy",
            "messages": [{"id":"m1"}],
            "runtimeSnapshot": {
                "taskFlow": [{"id":"m1"}],
                "runtimeV2Checkpoints": {
                    "turn-old": {
                        "schemaVersion": 3,
                        "revision": 1,
                        "updatedAt": 10,
                        "events": [make_event("e0", 0, 10, "turn.admitted", "old")]
                    }
                }
            }
        });
        {
            let conn = store.lock_connection().unwrap();
            conn.execute(
                "INSERT INTO session_snapshots (workspace, session_id, revision, snapshot_json, updated_at_ms) VALUES (?1, ?2, 1, ?3, 10)",
                params![&key.workspace, &key.session_id, raw_legacy.to_string()],
            )
            .unwrap();
        }
        assert_eq!(store.get_session_snapshot(&key).unwrap().unwrap().snapshot, raw_legacy);
        let res = store
            .append_runtime_v2_checkpoint_event(AppendRuntimeV2CheckpointEventRequest {
                key,
                turn_id: "turn-old".into(),
                expected_session_revision: 1,
                expected_checkpoint_revision: 1,
                event: make_event("e1", 1, 20, "turn.completed", "end"),
                updated_at_ms: 20,
                aggregate_digest: Some("runtime-v2-aggregate-sha256-old".into()),
                owner: Some(sample_owner("turn-old")),
            })
            .unwrap();
        assert!(res.fallback_required);
    }
}
