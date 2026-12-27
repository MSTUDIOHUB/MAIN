//! A disposable list projection. The snapshot and its CAS revision remain
//! authoritative. No queue state or execution lease is reconstructed here.
use super::*;
use std::collections::HashSet;

pub(super) fn install(db: &Connection) -> SessionStoreResult<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS session_list_cache (
         workspace TEXT NOT NULL, session_id TEXT NOT NULL, revision INTEGER NOT NULL,
         summary_json TEXT NOT NULL, PRIMARY KEY(workspace, session_id),
         FOREIGN KEY(workspace, session_id) REFERENCES session_snapshots(workspace, session_id)
         ON DELETE CASCADE) STRICT;",
    )
    .map_err(SessionStoreError::database)
}

fn project(snapshot: &Value) -> Value {
    let mut projected = serde_json::Map::new();
    if let Some(object) = snapshot.as_object() {
        for (name, value) in object {
            if name != "messages" && name != "runtimeSnapshot" && name != "lastResultKind" {
                projected.insert(name.clone(), value.clone());
            }
        }
        if let Some(turns) = snapshot
            .pointer("/runtimeSnapshot/conversationTurns")
            .and_then(Value::as_array)
        {
            if let Some(result) = turns
                .last()
                .and_then(|t| t.pointer("/runtimeOutcome/resultKind"))
                .and_then(Value::as_str)
            {
                projected.insert("lastResultKind".into(), json!(result));
            }
        }
    }
    Value::Object(projected)
}

pub(super) fn update(
    db: &Connection,
    key: &SessionKey,
    revision: i64,
    snapshot: &Value,
) -> SessionStoreResult<()> {
    cache_summary(db, key, revision, &project(snapshot))
}

fn cache_summary(
    db: &Connection,
    key: &SessionKey,
    revision: i64,
    summary: &Value,
) -> SessionStoreResult<()> {
    db.execute(
        "INSERT INTO session_list_cache(workspace,session_id,revision,summary_json)
         SELECT workspace,session_id,revision,?4 FROM session_snapshots
         WHERE workspace=?1 AND session_id=?2 AND revision=?3
         ON CONFLICT(workspace,session_id) DO UPDATE SET revision=excluded.revision,summary_json=excluded.summary_json",
        params![key.workspace,key.session_id,revision,summary.to_string()],
    ).map_err(SessionStoreError::database)?;
    Ok(())
}

/// A dispatch appends to an existing transcript. CAS protects the revision,
/// but cannot tell a hydrated transcript from a list-only snapshot at that
/// same revision. Check the previous ids once, in the admitting transaction.
pub(super) fn check_append(
    db: &Connection,
    key: &SessionKey,
    revision: i64,
    incoming: &Value,
) -> SessionStoreResult<()> {
    let Some(dispatch) = incoming
        .pointer("/managedDispatch/operationId")
        .and_then(Value::as_str)
    else {
        return Ok(());
    };
    let previous: Option<String> = db.query_row(
        "SELECT json_extract(summary_json,'$.managedDispatch.operationId') FROM session_list_cache
         WHERE workspace=?1 AND session_id=?2 AND revision=?3",
        params![key.workspace,key.session_id,revision], |r| r.get::<_, Option<String>>(0)
    ).optional().map_err(SessionStoreError::database)?.flatten();
    if previous.as_deref() == Some(dispatch) {
        return Ok(());
    }
    if let Some(base) = read_session_snapshot(db, key)? {
        for pointer in ["/messages", "/runtimeSnapshot/conversationTurns"] {
            let Some(rows) = base.snapshot.pointer(pointer).and_then(Value::as_array) else {
                continue;
            };
            let ids: HashSet<_> = incoming
                .pointer(pointer)
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|v| v.get("id"))
                .map(Value::to_string)
                .collect();
            if rows
                .iter()
                .filter_map(|v| v.get("id"))
                .any(|id| !ids.contains(&id.to_string()))
            {
                return Err(SessionStoreError::new(
                    SessionStoreErrorCode::RevisionConflict,
                    "The target session transcript is incomplete. Reload it before appending.",
                )
                .with_entity("session_snapshot"));
            }
        }
    }
    Ok(())
}

impl SessionStore {
    pub fn list_session_summaries(
        &self,
        workspace: &str,
    ) -> SessionStoreResult<Vec<SessionSnapshotRecord>> {
        validate_identity("workspace", workspace)?;
        let connection = self.lock_connection()?;
        let mut statement = connection.prepare(
            "SELECT s.workspace,s.session_id,s.revision,COALESCE(c.summary_json,s.snapshot_json),s.updated_at_ms,c.revision IS NULL
             FROM session_snapshots s LEFT JOIN session_list_cache c
             ON s.workspace=c.workspace AND s.session_id=c.session_id AND s.revision=c.revision
             WHERE s.workspace=?1 ORDER BY s.updated_at_ms DESC,s.session_id ASC",
        ).map_err(SessionStoreError::database)?;
        let rows = statement
            .query_map(params![workspace], |row| {
                Ok((
                    (
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ),
                    row.get::<_, bool>(5)?,
                ))
            })
            .map_err(SessionStoreError::database)?;
        let mut entries = Vec::new();
        let mut backfill = Vec::new();
        for row in rows {
            let (raw, missing) = row.map_err(SessionStoreError::database)?;
            let mut record = decode_session_snapshot_row(raw)?;
            if missing {
                record.snapshot = project(&record.snapshot);
                backfill.push(entries.len());
            }
            entries.push(record);
        }
        drop(statement);
        // Reading an old workspace never requires a migration or changes its
        // revision. A concurrent update can safely win over this optional fill.
        for index in backfill {
            let record = &entries[index];
            let key = SessionKey {
                workspace: record.workspace.clone(),
                session_id: record.session_id.clone(),
            };
            let _ = cache_summary(&connection, &key, record.revision as i64, &record.snapshot);
        }
        Ok(entries)
    }
}
