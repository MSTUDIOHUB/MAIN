use super::{canonicalize_workspace_dir, open_regular_workspace_file, run_file_read_io};
use crate::trusted_execution::{resolve_workspace_path, WorkspacePathMode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, io, io::Read, path::Path};

const MAX_CHECKS: usize = 16;
const MAX_FILE_BYTES: u64 = 1024 * 1024;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Operator {
    Exists,
    Absent,
    Contains,
    NotContains,
}

#[derive(Deserialize)]
pub struct FileAssertion {
    path: String,
    operator: Operator,
    text: Option<String>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Verdict {
    Passed,
    Failed,
    Unavailable,
}

#[derive(Serialize)]
pub struct FileAssertionResult {
    path: String,
    operator: Operator,
    status: Verdict,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
}

fn evaluate(workspace: &Path, assertion: &FileAssertion) -> Option<(bool, Option<String>)> {
    let path =
        resolve_workspace_path(workspace, &assertion.path, WorkspacePathMode::AllowMissing).ok()?;
    let canonical = path.revalidate().ok()?;
    match fs::metadata(canonical) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Some((
            matches!(assertion.operator, Operator::Absent),
            Some("deleted".into()),
        )),
        Ok(metadata) if metadata.is_file() => match assertion.operator {
            Operator::Exists => Some((true, None)),
            Operator::Absent => Some((false, None)),
            Operator::Contains | Operator::NotContains => {
                let mut bytes = Vec::new();
                open_regular_workspace_file(&assertion.path, workspace)
                    .ok()?
                    .take(MAX_FILE_BYTES + 1)
                    .read_to_end(&mut bytes)
                    .ok()?;
                if bytes.len() as u64 > MAX_FILE_BYTES {
                    return None;
                }
                let contains = std::str::from_utf8(&bytes)
                    .ok()?
                    .contains(assertion.text.as_deref()?);
                let passed = contains == matches!(assertion.operator, Operator::Contains);
                Some((passed, Some(format!("sha256-{:x}", Sha256::digest(&bytes)))))
            }
        },
        _ => None,
    }
}

pub fn check_workspace_files(
    workspace: &Path,
    assertions: Vec<FileAssertion>,
) -> Result<Vec<FileAssertionResult>, String> {
    if assertions.is_empty()
        || assertions.len() > MAX_CHECKS
        || assertions.iter().any(|assertion| {
            let path = &assertion.path;
            let content_check = matches!(
                assertion.operator,
                Operator::Contains | Operator::NotContains
            );
            path.is_empty()
                || path == "."
                || path.starts_with(['/', '~', '\\'])
                || path.encode_utf16().count() > 520
                || path
                    .chars()
                    .any(|ch| ch.is_control() || "*?[]{}:".contains(ch))
                || path.split(['/', '\\']).any(|component| component == "..")
                || if content_check {
                    assertion
                        .text
                        .as_deref()
                        .is_none_or(|text| text.is_empty() || text.encode_utf16().count() > 2_000)
                } else {
                    assertion.text.is_some()
                }
        })
    {
        return Err("WORKSPACE_FILE_ASSERTIONS_INVALID".into());
    }
    Ok(assertions
        .into_iter()
        .map(|assertion| {
            let (status, version) = match evaluate(workspace, &assertion) {
                Some((true, version)) => (Verdict::Passed, version),
                Some((false, version)) => (Verdict::Failed, version),
                None => (Verdict::Unavailable, None),
            };
            FileAssertionResult {
                path: assertion.path,
                operator: assertion.operator,
                status,
                version,
            }
        })
        .collect())
}

#[tauri::command]
pub async fn assert_workspace_files(
    workspace: String,
    assertions: Vec<FileAssertion>,
) -> Result<Vec<FileAssertionResult>, String> {
    run_file_read_io(move || {
        let workspace = canonicalize_workspace_dir(&workspace)?;
        check_workspace_files(&workspace, assertions)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn static_file_checks_read_literal_content_and_check_exact_absence() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("source.txt"), "first\n  chosen text\n").unwrap();
        let assertions = serde_json::from_value(serde_json::json!([
            {"path": "source.txt", "operator": "exists"},
            {"path": "missing/file.txt", "operator": "absent"},
            {"path": "source.txt", "operator": "contains", "text": "\n  chosen text\n"},
            {"path": "source.txt", "operator": "not_contains", "text": "chosen text"},
            {"path": "missing.txt", "operator": "not_contains", "text": "chosen text"}
        ]))
        .unwrap();
        let results = check_workspace_files(temp.path(), assertions).unwrap();
        assert_eq!(
            results
                .iter()
                .map(|result| &result.status)
                .collect::<Vec<_>>(),
            [
                &Verdict::Passed,
                &Verdict::Passed,
                &Verdict::Passed,
                &Verdict::Failed,
                &Verdict::Failed
            ]
        );
        assert_eq!(results[1].version.as_deref(), Some("deleted"));
        assert!(results[2]
            .version
            .as_deref()
            .unwrap()
            .starts_with("sha256-"));
    }

    #[cfg(unix)]
    #[test]
    fn contract_preflight_reports_native_rejection_before_embedded_code_runs() {
        let temp = tempfile::tempdir().unwrap();
        let long_file = "a".repeat(640);
        let command = format!(
            "python3 -c \"files=['{long_file}/Pool.cs', 'Assets/B.cs']; assert len(files) == 2\""
        );
        let legacy =
            crate::inspect_workspace_shell_permission(temp.path(), &command, None, false).unwrap();
        assert_ne!(
            legacy.decision,
            crate::harness::permissions::PermissionDecisionKind::Deny
        );
        // Length alone is not a path violation. Exercise both outcomes on
        // the same script, adding a real invalid workspace argument.
        crate::inspect_workspace_shell_permission(temp.path(), &command, Some("."), true).unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), temp.path().join("external")).unwrap();
        let command = format!("{command} external/input.txt");
        let error =
            crate::inspect_workspace_shell_permission(temp.path(), &command, Some("."), true)
                .unwrap_err();
        assert!(error.starts_with("TRUSTED_EXECUTION_REJECTED:"), "{error}");
    }

    #[cfg(unix)]
    #[test]
    fn inaccessible_and_oversized_inputs_cannot_prove_static_checks() {
        let temp = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), temp.path().join("escape")).unwrap();
        fs::write(
            temp.path().join("oversize.txt"),
            vec![b'x'; MAX_FILE_BYTES as usize + 1],
        )
        .unwrap();
        let assertions = serde_json::from_value(serde_json::json!([
            {"path": "escape/missing.txt", "operator": "absent"},
            {"path": "oversize.txt", "operator": "not_contains", "text": "y"}
        ]))
        .unwrap();
        let results = check_workspace_files(temp.path(), assertions).unwrap();
        assert!(results
            .iter()
            .all(|result| result.status == Verdict::Unavailable));
    }
}
