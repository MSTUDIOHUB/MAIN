//! Group deletion is one compare-and-swap. The caller describes what was
//! reviewed. Only the store decides which rows belong to that parent.
use super::*;

#[derive(Debug, Clone, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct SessionDeleteMember {
    pub session_id: String,
    pub revision: i64,
    pub epoch: String,
}

fn changed() -> SessionStoreError {
    SessionStoreError::new(
        SessionStoreErrorCode::RevisionConflict,
        "The session group changed. Review its members and drafts again.",
    )
    .with_entity("session_snapshot")
}

fn parent_id<'a>(workspace: &str, link: &'a Value) -> Option<&'a str> {
    let (scope, id) = link
        .pointer("/parent/sessionKey")?
        .as_str()?
        .rsplit_once(':')?;
    // IPC stores canonical paths. Runtime keys may retain a symlink.
    if scope != workspace
        && Path::new(scope)
            .canonicalize()
            .ok()?
            .to_string_lossy()
            .replace('\\', "/")
            != workspace
    {
        return None;
    }
    Some(id)
}

pub(super) fn check_link(
    db: &Connection,
    key: &SessionKey,
    previous: Option<i64>,
    snapshot: &Value,
) -> SessionStoreResult<()> {
    let link = &snapshot["collaborationMember"];
    if let Some(revision) = previous {
        let old: Option<String> = db.query_row(
            "SELECT json_extract(COALESCE(c.summary_json,s.snapshot_json),'$.collaborationMember')
             FROM session_snapshots s LEFT JOIN session_list_cache c
             ON s.workspace=c.workspace AND s.session_id=c.session_id AND s.revision=c.revision
             WHERE s.workspace=?1 AND s.session_id=?2 AND s.revision=?3",
            params![key.workspace, key.session_id, revision], |r| r.get(0),
        ).map_err(SessionStoreError::database)?;
        if old.is_none() && link.is_null() {
            return Ok(());
        }
        if old
            .as_deref()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .as_ref()
            != Some(link)
        {
            return Err(changed());
        }
        return Ok(());
    }
    if link.is_null() {
        return Ok(());
    }
    // A delayed member creation cannot resurrect a deleted group.
    let id = parent_id(&key.workspace, link).ok_or_else(changed)?;
    let epoch = link
        .pointer("/parent/sessionEpoch")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .ok_or_else(changed)?;
    let exists = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM session_snapshots WHERE workspace=?1 AND session_id=?2
         AND json_extract(snapshot_json,'$.planLifecycleEpoch')=?3
         AND json_extract(snapshot_json,'$.collaborationMember') IS NULL)",
            params![key.workspace, id, epoch],
            |r| r.get::<_, bool>(0),
        )
        .map_err(SessionStoreError::database)?;
    if !exists {
        return Err(changed());
    }
    Ok(())
}

pub(super) fn review(
    db: &Connection,
    workspace: &str,
    parent: Option<(&str, Option<&str>)>,
    expected: Option<&[SessionDeleteMember]>,
) -> SessionStoreResult<Vec<SessionDeleteMember>> {
    let mut statement = db
        .prepare(
            "SELECT session_id,revision,json_extract(doc,'$.planLifecycleEpoch'),
          json_extract(doc,'$.collaborationMember') FROM (
          SELECT s.session_id,s.revision,COALESCE(c.summary_json,s.snapshot_json) AS doc
          FROM session_snapshots s LEFT JOIN session_list_cache c
          ON s.workspace=c.workspace AND s.session_id=c.session_id AND s.revision=c.revision
          WHERE s.workspace=?1)",
        )
        .map_err(SessionStoreError::database)?;
    let rows = statement
        .query_map(params![workspace], |row| {
            Ok((
                SessionDeleteMember {
                    session_id: row.get(0)?,
                    revision: row.get(1)?,
                    epoch: row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                },
                row.get::<_, Option<String>>(3)?,
            ))
        })
        .map_err(SessionStoreError::database)?;
    let mut actual = Vec::new();
    let mut has_members = false;
    for row in rows {
        let (record, raw) = row.map_err(SessionStoreError::database)?;
        if let Some((owner, epoch)) = parent {
            let Some(raw) = &raw else { continue };
            if record.session_id == owner {
                return Err(changed());
            }
            let link: Value = serde_json::from_str(raw).map_err(|_| changed())?;
            if parent_id(workspace, &link) != Some(owner) {
                continue;
            }
            if epoch.is_none()
                || link.pointer("/parent/sessionEpoch").and_then(Value::as_str) != epoch
            {
                return Err(changed());
            }
        }
        has_members |= raw.is_some();
        actual.push(record);
    }
    if let Some(expected) = expected {
        let mut reviewed = expected.to_vec();
        reviewed.sort_unstable();
        actual.sort_unstable();
        if reviewed != actual {
            return Err(changed());
        }
    } else if has_members {
        return Err(changed());
    }
    Ok(actual)
}
