//! Optional failure details. The Session ledger remains the authority. Losing
//! this table must never invalidate a checkpoint or cause an effect to repeat.
use super::*;
use crate::terminal_credentials;

const TTL_MS: i64 = 72 * 60 * 60 * 1000;
const STREAM: usize = crate::COMMAND_OUTPUT_LIMIT_BYTES;
const PER_TURN: i64 = 8 * 1024 * 1024;
const TOTAL: i64 = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiagnosticOwner {
    pub session_id: String,
    session_epoch: String,
    turn_id: String,
    run_id: String,
    attempt_id: String,
    command_key: String,
    result_id: String,
    requires_full_access: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DiagnosticBody {
    stdout: String,
    stderr: String,
}

fn unavailable() -> SessionStoreError {
    SessionStoreError::invalid(
        "diagnostic",
        "Command details are unavailable for this task.",
    )
}

fn active_events<'a>(
    snapshot: &'a Value,
    key: &SessionKey,
    epoch: &str,
    turn: &str,
) -> Option<&'a Vec<Value>> {
    let runtime = snapshot.get("runtimeSnapshot")?;
    let checkpoint = runtime.get("runtimeV2Checkpoints")?.get(turn)?;
    let owner = &checkpoint["owner"];
    if snapshot["recordingDisabled"] == true
        || snapshot["storageStatus"] == "temporary"
        || snapshot["planLifecycleEpoch"] != epoch
        || owner["sessionEpoch"] != epoch
        || owner["workspaceKey"] != key.workspace
        || owner["turnId"] != turn
        || owner["sessionKey"] != format!("{}:{}", key.workspace, key.session_id)
        || !runtime["runtimeV2EmergencyTerminalEnvelopes"][turn].is_null()
    {
        return None;
    }
    let events = checkpoint["events"].as_array()?;
    if events
        .iter()
        .rev()
        .take_while(|event| event["type"] != "run.started")
        .any(|event| event["type"] == "turn.completed" || event["type"] == "run.completed")
        || runtime["runtimeEvents"].as_array().is_some_and(|items| {
            items
                .iter()
                .rev()
                .any(|e| e["turnId"] == turn && e["type"] == "turn.completed")
        })
    {
        return None;
    }
    Some(events)
}

impl DiagnosticOwner {
    fn check(
        &self,
        connection: &Connection,
        key: &SessionKey,
        reading: bool,
    ) -> SessionStoreResult<()> {
        if self.session_id != key.session_id
            || !(16..=64).contains(&self.result_id.len())
            || !self
                .result_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err(unavailable());
        }
        for field in [
            &self.session_epoch,
            &self.turn_id,
            &self.run_id,
            &self.attempt_id,
            &self.command_key,
        ] {
            validate_identity("owner", field)?;
        }
        let record = read_session_snapshot(connection, key)?.ok_or_else(unavailable)?;
        let events = active_events(&record.snapshot, key, &self.session_epoch, &self.turn_id)
            .ok_or_else(unavailable)?;
        let run = json!({
            "sessionKey": format!("{}:{}", key.workspace, key.session_id),
            "sessionEpoch": self.session_epoch, "turnId": self.turn_id,
            "runId": self.run_id, "parentRunId": null, "attemptId": self.attempt_id,
        });
        let mut scheduled = false;
        for event in events {
            if event["type"] == "command.scheduled"
                && event["command"]["idempotencyKey"] == self.command_key
            {
                let cmd = &event["command"];
                scheduled = cmd["run"] == run
                    && cmd["payload"]["toolName"] == "run_command"
                    && (cmd["kind"] == "execute_tool" || cmd["kind"] == "execute_validation");
            }
            if scheduled
                && event["idempotencyKey"] == self.command_key
                && (event["type"] == "tool.completed" || event["type"] == "validation.completed")
            {
                return if reading
                    && event["run"] == run
                    && (event["status"] == "failed" || event["passed"] == false)
                    && event["diagnostic"]["id"] == self.result_id
                    && event["diagnostic"]["requiresFullAccess"] == self.requires_full_access
                {
                    Ok(())
                } else {
                    Err(unavailable())
                };
            }
        }
        if scheduled && !reading {
            Ok(())
        } else {
            Err(unavailable())
        }
    }
}

// A separate, optional table leaves the previous Session schema readable.
// A cascading foreign key also covers workspace clears and old clients.
const TABLE: &str = "
    CREATE TABLE IF NOT EXISTS command_diagnostics (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, session_id TEXT NOT NULL,
        epoch TEXT NOT NULL, turn TEXT NOT NULL, run TEXT NOT NULL, attempt TEXT NOT NULL,
        command_key TEXT NOT NULL, full_access INTEGER NOT NULL, created INTEGER NOT NULL,
        bytes INTEGER NOT NULL, stdout TEXT NOT NULL, stderr TEXT NOT NULL,
        FOREIGN KEY(workspace, session_id) REFERENCES session_snapshots(workspace, session_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS command_diagnostics_task ON command_diagnostics(workspace, session_id, epoch, turn);
";

fn expire(db: &Connection, now: i64) -> rusqlite::Result<()> {
    db.execute(
        "DELETE FROM command_diagnostics WHERE created <= ?1 OR created > ?2",
        params![now - TTL_MS, now],
    )?;
    Ok(())
}

pub(super) fn discard_closed(
    db: &Connection,
    key: &SessionKey,
    snapshot: &Value,
) -> rusqlite::Result<()> {
    if !db.table_exists(None, "command_diagnostics")? {
        return Ok(());
    }
    let mut statement = db.prepare(
        "SELECT DISTINCT epoch, turn FROM command_diagnostics WHERE workspace=?1 AND session_id=?2",
    )?;
    let owners = statement
        .query_map(params![key.workspace, key.session_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (epoch, turn) in owners {
        if active_events(snapshot, key, &epoch, &turn).is_none() {
            db.execute("DELETE FROM command_diagnostics WHERE workspace=?1 AND session_id=?2 AND epoch=?3 AND turn=?4",
                params![key.workspace, key.session_id, epoch, turn])?;
        }
    }
    Ok(())
}

pub(super) fn discard_turn(db: &Connection, key: &SessionKey, turn: &str) -> rusqlite::Result<()> {
    if !db.table_exists(None, "command_diagnostics")? {
        return Ok(());
    }
    db.execute(
        "DELETE FROM command_diagnostics WHERE workspace=?1 AND session_id=?2 AND turn=?3",
        params![key.workspace, key.session_id, turn],
    )?;
    Ok(())
}

impl SessionStore {
    pub fn expire_command_diagnostics(&self) -> SessionStoreResult<()> {
        let db = self.lock_connection()?;
        if db.table_exists(None, "command_diagnostics")? {
            expire(&db, session_store_now_ms())?;
        }
        Ok(())
    }

    pub fn store_command_diagnostic(
        &self,
        key: &SessionKey,
        owner: &DiagnosticOwner,
        body: DiagnosticBody,
    ) -> SessionStoreResult<()> {
        if body.stdout.len() > STREAM || body.stderr.len() > STREAM {
            return Err(unavailable());
        }
        if [&body.stdout, &body.stderr].iter().any(|stream| {
            stream
                .as_bytes()
                .split_inclusive(|b| *b == b'\n')
                .any(terminal_credentials::unsafe_command_record)
        }) {
            return Err(unavailable());
        }
        let stdout = terminal_credentials::redact_command(&body.stdout);
        let stderr = terminal_credentials::redact_command(&body.stderr);
        if stdout.len() > STREAM || stderr.len() > STREAM || stdout.len() + stderr.len() < 1 {
            return Err(unavailable());
        }
        let mut db = self.lock_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        owner.check(&tx, key, false)?;
        tx.execute_batch(TABLE)?;
        let now = session_store_now_ms();
        expire(&tx, now)?;
        tx.execute("INSERT INTO command_diagnostics
            (id,workspace,session_id,epoch,turn,run,attempt,command_key,full_access,created,bytes,stdout,stderr)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            params![owner.result_id,key.workspace,key.session_id,owner.session_epoch,owner.turn_id,owner.run_id,
                owner.attempt_id,owner.command_key,owner.requires_full_access,now,(stdout.len()+stderr.len()) as i64,stdout,stderr])?;
        tx.execute("DELETE FROM command_diagnostics WHERE rowid IN (
            SELECT seq FROM (SELECT rowid AS seq, SUM(bytes) OVER (ORDER BY created DESC,rowid DESC) AS size
            FROM command_diagnostics WHERE workspace=?1 AND session_id=?2 AND epoch=?3 AND turn=?4)
            WHERE size > ?5)", params![key.workspace,key.session_id,owner.session_epoch,owner.turn_id,PER_TURN])?;
        tx.execute("DELETE FROM command_diagnostics WHERE rowid IN (
            SELECT seq FROM (SELECT rowid AS seq, SUM(bytes) OVER (ORDER BY created DESC,rowid DESC) AS size
            FROM command_diagnostics) WHERE size > ?1)", [TOTAL])?;
        tx.commit()?;
        Ok(())
    }

    pub fn read_command_diagnostic(
        &self,
        key: &SessionKey,
        owner: &DiagnosticOwner,
        stream: &str,
        full_access: bool,
    ) -> SessionStoreResult<String> {
        if owner.requires_full_access && !full_access || !matches!(stream, "stdout" | "stderr") {
            return Err(unavailable());
        }
        let mut db = self.lock_connection()?;
        let tx = db.transaction()?;
        owner.check(&tx, key, true)?;
        let now = session_store_now_ms();
        let text = tx.query_row("SELECT CASE WHEN ?1 = 'stdout' THEN stdout ELSE stderr END FROM command_diagnostics
            WHERE id=?2 AND workspace=?3 AND session_id=?4 AND epoch=?5 AND turn=?6 AND run=?7 AND attempt=?8
            AND command_key=?9 AND full_access=?10 AND created>?11 AND created<=?12",
            params![stream, owner.result_id,key.workspace,key.session_id,owner.session_epoch,owner.turn_id,owner.run_id,
                owner.attempt_id,owner.command_key,owner.requires_full_access,now-TTL_MS,now],
            |row| row.get::<_,String>(0)).optional()?.ok_or_else(unavailable)?;
        tx.commit()?;
        Ok(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn fixture() -> (SessionKey, DiagnosticOwner, Value) {
        let key = SessionKey {
            workspace: "/project".into(),
            session_id: "5".into(),
        };
        let owner = DiagnosticOwner {
            session_id: "5".into(),
            session_epoch: "epoch".into(),
            turn_id: "turn".into(),
            run_id: "run".into(),
            attempt_id: "attempt".into(),
            command_key: "test".into(),
            result_id: "synthetic-record-12345".into(),
            requires_full_access: false,
        };
        let run = json!({"sessionKey":"/project:5","sessionEpoch":"epoch","turnId":"turn",
            "runId":"run","attemptId":"attempt","parentRunId":null});
        let scheduled = json!({"type":"command.scheduled","command":{"run":run,"idempotencyKey":"test",
            "kind":"execute_validation","payload":{"toolName":"run_command"}}});
        let snapshot = json!({"id":5,"planLifecycleEpoch":"epoch","recordingDisabled":false,
            "storageStatus":"ok","runtimeSnapshot":{"runtimeV2Checkpoints":{"turn":{
                "owner":{"workspaceKey":"/project","sessionKey":"/project:5","sessionEpoch":"epoch","turnId":"turn"},
                "events":[scheduled]}}}});
        (key, owner, snapshot)
    }

    fn receipt(s: &mut Value, o: &DiagnosticOwner) {
        let events = s["runtimeSnapshot"]["runtimeV2Checkpoints"]["turn"]["events"]
            .as_array_mut()
            .unwrap();
        events.push(json!({"type":"validation.completed","passed":false,"run":events[0]["command"]["run"],
            "idempotencyKey":"test","diagnostic":{"id":o.result_id,"requiresFullAccess":o.requires_full_access}}));
    }

    fn save(store: &SessionStore, key: &SessionKey, rev: u64, snapshot: &Value) {
        store
            .compare_and_swap_session_snapshot(CompareAndSwapSessionSnapshotRequest {
                key: key.clone(),
                expected_revision: rev,
                snapshot: snapshot.clone(),
                updated_at_ms: 1234,
            })
            .unwrap();
    }
    fn body() -> DiagnosticBody {
        DiagnosticBody {
            stdout: "header\n--accessToken private-example\nend".into(),
            stderr: "error here".into(),
        }
    }
    fn count(store: &SessionStore) -> i64 {
        store
            .lock_connection()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM command_diagnostics", [], |r| r.get(0))
            .unwrap()
    }

    #[test]
    fn reopens_only_with_committed_failure_and_original_owner() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("session.db");
        let (key, mut owner, mut s) = fixture();
        owner.requires_full_access = true;
        {
            let store = SessionStore::open(&path).unwrap();
            save(&store, &key, 0, &s);
            store
                .store_command_diagnostic(&key, &owner, body())
                .unwrap();
            assert!(store
                .read_command_diagnostic(&key, &owner, "stderr", true)
                .is_err());
            receipt(&mut s, &owner);
            save(&store, &key, 1, &s);
        }
        let store = SessionStore::open(&path).unwrap();
        assert_eq!(
            store
                .read_command_diagnostic(&key, &owner, "stdout", true)
                .unwrap(),
            "header\n--accessToken [REDACTED]\nend"
        );
        assert_eq!(
            store
                .read_command_diagnostic(&key, &owner, "stderr", true)
                .unwrap(),
            "error here"
        );
        assert!(store
            .read_command_diagnostic(&key, &owner, "stderr", false)
            .is_err());
        assert!(store
            .read_command_diagnostic(&key, &owner, "../stderr", true)
            .is_err());
        let mut foreign = key.clone();
        foreign.session_id = "6".into();
        assert!(store
            .read_command_diagnostic(&foreign, &owner, "stderr", true)
            .is_err());
        owner.attempt_id = "foreign".into();
        assert!(store
            .read_command_diagnostic(&key, &owner, "stderr", true)
            .is_err());
        owner.attempt_id = "attempt".into();
        owner.session_epoch = "copy".into();
        assert!(store
            .read_command_diagnostic(&key, &owner, "stderr", true)
            .is_err());
        assert_eq!(
            store.get_session_snapshot(&key).unwrap().unwrap().snapshot,
            s
        );
        s["runtimeSnapshot"]["runtimeEvents"] =
            json!([{"turnId":"turn","type":"turn.completed","resultKind":"canceled"}]);
        save(&store, &key, 2, &s);
        assert_eq!(count(&store), 0);
    }

    #[test]
    fn disabled_temporary_child_and_unscheduled_never_store() {
        for field in ["recordingDisabled", "storageStatus", "child", "tool"] {
            let (key, owner, mut s) = fixture();
            let store = SessionStore::open_in_memory_with_options(Default::default()).unwrap();
            match field {
                "child" => {
                    s["runtimeSnapshot"]["runtimeV2Checkpoints"]["turn"]["events"][0]["command"]
                        ["run"]["parentRunId"] = json!("parent")
                }
                "tool" => {
                    s["runtimeSnapshot"]["runtimeV2Checkpoints"]["turn"]["events"][0]["command"]
                        ["payload"]["toolName"] = json!("read_file")
                }
                "storageStatus" => s[field] = json!("temporary"),
                _ => s[field] = json!(true),
            }
            save(&store, &key, 0, &s);
            assert!(store
                .store_command_diagnostic(&key, &owner, body())
                .is_err());
            assert!(!store
                .lock_connection()
                .unwrap()
                .table_exists(None, "command_diagnostics")
                .unwrap());
        }
    }

    #[test]
    fn expiry_old_database_deletion_and_eviction_do_not_change_receipts() {
        let (key, mut owner, mut s) = fixture();
        let store = SessionStore::open_in_memory_with_options(Default::default()).unwrap();
        save(&store, &key, 0, &s);
        store.expire_command_diagnostics().unwrap();
        for n in 0..5 {
            owner.result_id = format!("test-diagnostic-record-{n}");
            store
                .store_command_diagnostic(
                    &key,
                    &owner,
                    DiagnosticBody {
                        stdout: "s".repeat(STREAM),
                        stderr: "x".repeat(STREAM),
                    },
                )
                .unwrap();
        }
        assert_eq!(count(&store), 4);
        receipt(&mut s, &owner);
        save(&store, &key, 1, &s);
        store
            .lock_connection()
            .unwrap()
            .execute(
                "UPDATE command_diagnostics SET created=?1",
                [session_store_now_ms() - TTL_MS],
            )
            .unwrap();
        assert!(store
            .read_command_diagnostic(&key, &owner, "stdout", true)
            .is_err());
        store.expire_command_diagnostics().unwrap();
        assert_eq!(count(&store), 0);
        assert_eq!(
            store.get_session_snapshot(&key).unwrap().unwrap().snapshot,
            s
        );
        let (_, _, active) = fixture();
        save(&store, &key, 2, &active);
        store
            .store_command_diagnostic(&key, &owner, body())
            .unwrap();
        store.delete_session_snapshot(&key).unwrap();
        assert_eq!(count(&store), 0);
    }
}
