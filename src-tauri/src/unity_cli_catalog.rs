//! Read-only discovery for the connected Editor. Command names describe what
//! Pipeline advertises. They never authorize an invocation.
use super::{
    available_time, editor_connection_issue, inspect_editor_check_permission, project_argument,
    reports_exact_project, run_cli_result, successful_editor_pid, unity_editor_status,
    ProjectEditor,
};
use serde_json::{json, Value};
use std::{collections::HashSet, path::Path, sync::atomic::AtomicBool};

const INVALID: &str = "UNITY_CLI_CATALOG_INVALID";
const MAX_COMMANDS: usize = 4096;
const LIST: &str = "unity command --detail compact";

pub fn run_unity_cli_catalog(
    project: &Path,
    editor_version: &str,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<Value, String> {
    available_time(deadline_at, canceled, 1)?;
    let editor =
        ProjectEditor::read_unity6(project, editor_version)?.ok_or("UNITY_CLI_PROJECT_MISMATCH")?;
    inspect_editor_check_permission(project, "unity status")?;
    inspect_editor_check_permission(project, LIST)?;
    let (exit, status) = unity_editor_status(project, deadline_at, canceled)?;
    let Some(pid) = successful_editor_pid(project, &editor, exit, &status) else {
        let issue = editor_connection_issue(project, &editor, &status, deadline_at, canceled)?;
        return Err(format!("UNITY_CLI_{issue}"));
    };

    let (exit, reply) = run_cli_result(
        project,
        LIST,
        &[
            "command",
            "--detail",
            "compact",
            "--project-path",
            &project_argument(project),
            "--pid",
            &pid.to_string(),
            "--caller",
            "plugin",
            "--skill",
            "unity-cli",
        ],
        available_time(deadline_at, canceled, 8)?,
        Some(canceled),
    )?;
    if exit != 0 || reply.get("success") == Some(&Value::Bool(false)) {
        return Err("UNITY_CLI_CATALOG_UNAVAILABLE".into());
    }
    let commands = catalog_commands(project, pid, &reply)?;
    available_time(deadline_at, canceled, 1)?;
    Ok(json!({"editorPid": pid, "editorVersion": editor.version, "commands": commands}))
}

fn catalog_commands(project: &Path, pid: u64, reply: &Value) -> Result<Vec<Value>, &'static str> {
    // A raw Pipeline response has no routing metadata. Only accept it from
    // the fixed, PID-pinned invocation above. A CLI envelope must confirm it.
    let listing = if let Some(data) = reply.get("data") {
        if reply["success"] != true
            || !reports_exact_project(project, reply)
            || ["pid", "processId"].iter().any(|key| {
                data["target"]
                    .get(key)
                    .is_some_and(|id| id.as_u64() != Some(pid))
            })
        {
            return Err(INVALID);
        }
        data
    } else {
        if ["success", "target", "projectPath", "pid", "processId"]
            .iter()
            .any(|key| reply.get(key).is_some())
        {
            return Err(INVALID);
        }
        reply
    };
    let rows = listing["commands"].as_array().ok_or(INVALID)?;
    if rows.len() > MAX_COMMANDS {
        return Err("UNITY_CLI_CATALOG_TOO_LARGE");
    }
    if rows.is_empty()
        || listing["partial"] == true
        || listing.get("offset").is_some_and(|n| n.as_u64() != Some(0))
        || ["count", "total"].iter().any(|key| {
            listing
                .get(key)
                .is_some_and(|n| n.as_u64() != Some(rows.len() as u64))
        })
    {
        return Err(INVALID);
    }
    let mut names = HashSet::new();
    let mut commands = Vec::with_capacity(rows.len());
    for row in rows {
        let name = row
            .get("command")
            .or_else(|| row.get("name"))
            .and_then(Value::as_str)
            .ok_or(INVALID)?;
        let name = match row["group"].as_str() {
            Some(group) if !group.is_empty() && !name.contains(' ') => format!("{group} {name}"),
            _ => name.to_owned(),
        };
        if name.len() > 256
            || !name.split(' ').all(|word| {
                !word.is_empty()
                    && !word.starts_with('-')
                    && word
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
            })
            || !names.insert(name.clone())
        {
            return Err(INVALID);
        }
        let description = row["description"].as_str().unwrap_or_default();
        commands.push(
            json!({"name": name, "description": crate::terminal_credentials::redact(description)}),
        );
    }
    Ok(commands)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn accepts_pinned_stream_or_matching_envelope_and_projects_only_catalog_fields() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap();
        let listing = json!({"commands": [
            {"command": "console get", "name": "get", "group": "console", "description": "Read messages", "readOnly": true},
            {"group": "editor.playmode", "name": "start"},
            {"name": "custom_action", "description": "Run --access-token abc"}
        ], "count": 3, "total": 3, "offset": 0});
        let expected = vec![
            json!({"name": "console get", "description": "Read messages"}),
            json!({"name": "editor.playmode start", "description": ""}),
            json!({"name": "custom_action", "description": "Run --access-token [REDACTED]"}),
        ];
        assert_eq!(catalog_commands(&root, 7, &listing).unwrap(), expected);
        let mut envelope = json!({"success": true, "data": listing});
        envelope["data"]["target"] = json!({"projectPath": root});
        assert_eq!(catalog_commands(&root, 7, &envelope).unwrap(), expected);
        envelope["data"]["target"]["pid"] = json!(7);
        assert_eq!(catalog_commands(&root, 7, &envelope).unwrap(), expected);
        assert_eq!(catalog_commands(&root, 8, &envelope), Err(INVALID));
        assert_eq!(
            catalog_commands(root.parent().unwrap(), 7, &envelope),
            Err(INVALID)
        );
        envelope["success"] = json!(false);
        assert_eq!(catalog_commands(&root, 7, &envelope), Err(INVALID));
    }

    #[test]
    fn rejects_truncated_ambiguous_or_misrouted_lists() {
        let row = json!({"command": "console get"});
        for listing in [
            json!({"commands": []}),
            json!({"commands": [row], "total": 2}),
            json!({"commands": [row], "offset": 2}),
            json!({"commands": [row], "count": 0}),
            json!({"commands": [row], "partial": true}),
            json!({"commands": [row, row]}),
            json!({"commands": [row], "target": {}}),
            json!({"commands": [{"name": "scene save\nexec"}]}),
            json!({"commands": [{"name": "--help"}]}),
            json!({"success": true, "data": {"commands": [row]}}),
        ] {
            assert_eq!(catalog_commands(Path::new("."), 2, &listing), Err(INVALID));
        }
        let too_many = json!({"commands": vec![row; MAX_COMMANDS+1]});
        assert_eq!(
            catalog_commands(Path::new("."), 2, &too_many),
            Err("UNITY_CLI_CATALOG_TOO_LARGE")
        );
    }

    #[test]
    fn respects_editor_version_permission_and_cancellation_before_starting_cli() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap();
        fs::create_dir(root.join("ProjectSettings")).unwrap();
        let version_file = root.join("ProjectSettings/ProjectVersion.txt");
        for (version, expected) in [
            ("2022.3.10f1", "2022.3.10f1"),
            ("6000.1.0f1", "6000.2.0f1"),
            ("6000.1.0f1\nm_TuanjieEditorVersion: 1.0.0", "6000.1.0f1"),
        ] {
            fs::write(&version_file, format!("m_EditorVersion: {version}")).unwrap();
            assert_eq!(
                run_unity_cli_catalog(&root, expected, u64::MAX, &AtomicBool::new(false))
                    .unwrap_err(),
                "UNITY_CLI_PROJECT_MISMATCH"
            );
        }
        let version = "6000.1.0f1";
        fs::write(&version_file, format!("m_EditorVersion: {version}")).unwrap();
        let error = |deadline, canceled| {
            run_unity_cli_catalog(&root, version, deadline, &AtomicBool::new(canceled)).unwrap_err()
        };
        assert!(error(0, false).starts_with("UNITY_OPERATION_TIMEOUT:"));
        assert!(error(u64::MAX, true).starts_with("UNITY_OPERATION_CANCELED:"));
        fs::create_dir(root.join(".MAIN")).unwrap();
        for rule in [
            "deny:\n    - unity status",
            "ask:\n    - unity command --detail compact",
        ] {
            fs::write(
                root.join(".MAIN/permissions.yaml"),
                format!("shell:\n  {rule}\n"),
            )
            .unwrap();
            assert!(error(u64::MAX, false).starts_with("UNITY_COMPILE_POLICY_DENIED:"));
        }
    }
}
