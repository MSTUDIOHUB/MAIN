//! A closed Editor can compile in batch mode. Only retry an unclassified
//! process exit, using the same workspace, deadline and source versions.
use super::{available_time, batch_compile_diagnostics};
use serde_json::{json, Value};
use std::{path::Path, sync::atomic::AtomicBool};

pub(super) enum Verdict {
    Complete(Value),
    Indeterminate(i32),
}

// Import errors can precede the C# compiler and have no line or error
// code. Keep the Editor's project-scoped messages only for a known failure.
fn project_messages(channels: [&str; 3]) -> String {
    static MESSAGE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let pattern = MESSAGE
        .get_or_init(|| regex::Regex::new(r"^[\w ]+ '([^']+)' [\w .,\-]+ \(([^()]+)\)$").unwrap());
    let in_project = |value: &str| {
        let path = Path::new(value);
        !value.contains(['\\', ':'])
            && ["Assets", "Packages", "ProjectSettings"]
                .iter()
                .any(|root| path.starts_with(root))
            && path
                .components()
                .all(|part| matches!(part, std::path::Component::Normal(_)))
    };
    const CYCLE: &str = "One or more cyclic dependencies detected between assemblies: ";
    const MAX_LINE: usize = 512;
    let mut remaining = 12 * MAX_LINE;
    let mut messages = Vec::new();
    for line in channels.into_iter().flat_map(str::lines).map(str::trim) {
        // Graph failures list several project assets on one line, before
        // the C# compiler runs. Never forward the surrounding Editor log.
        if line.len() > remaining || line.chars().any(char::is_control) {
            continue;
        }
        let scoped = if let Some(paths) = line.strip_prefix(CYCLE) {
            paths
                .split(',')
                .map(str::trim)
                .all(|path| path.len() <= MAX_LINE && path.ends_with(".asmdef") && in_project(path))
        } else if let Some(parts) = pattern.captures(line) {
            // Keep only subjects backed by project paths. Unity may quote
            // the asset's name instead of its path in an import diagnostic.
            let asset = Path::new(&parts[2]);
            let known = in_project(&parts[1])
                || asset.file_stem().and_then(|stem| stem.to_str()) == Some(&parts[1]);
            line.len() <= MAX_LINE && known && in_project(&parts[2])
        } else {
            false
        };
        if scoped && !messages.contains(&line) {
            remaining -= line.len();
            messages.push(line);
            if messages.len() == 12 {
                break;
            }
        }
    }
    messages.join("\n")
}

pub(super) fn classify(
    project: &Path,
    exit: i32,
    success: bool,
    log: &[u8],
    stdout: &str,
    stderr: &str,
) -> Verdict {
    let log = String::from_utf8_lossy(log);
    // Some Editor failures reach the process streams before the dedicated
    // log is flushed. Retain only bounded, structured diagnostics across all
    // three channels. A duplicated error must not consume another slot.
    let mut diagnostics = Vec::new();
    for text in [log.as_ref(), stdout, stderr] {
        if diagnostics.len() == 12 {
            break;
        }
        for item in batch_compile_diagnostics(project, text.as_bytes()) {
            if !diagnostics.contains(&item) {
                diagnostics.push(item);
            }
            if diagnostics.len() == 12 {
                break;
            }
        }
    }
    let contains = |pattern: &str| {
        [log.as_ref(), stdout, stderr]
            .iter()
            .any(|s| s.contains(pattern))
    };
    let result = if !diagnostics.is_empty() || contains("Scripts have compiler errors") {
        let mut result =
            json!({"status":"failed", "diagnostics":diagnostics, "batchExitCode":exit});
        if diagnostics.is_empty() {
            let messages = project_messages([&log, stdout, stderr]);
            if !messages.is_empty() {
                result["message"] = Value::String(messages);
            }
        }
        result
    } else if contains("No valid Unity Editor license")
        || contains("No valid license")
        || contains("Failed to activate/update license")
    {
        json!({"status":"unavailable", "message":"UNITY_LICENSE_UNAVAILABLE: the batch Editor could not acquire a license.", "batchExitCode":exit})
    } else if contains("Unity instance is running with this project open")
        || contains("project is already open")
    {
        json!({"status":"unavailable", "message":"UNITY_PROJECT_LOCKED: the project is in use.", "batchExitCode":exit})
    } else if contains("Failed to resolve packages")
        || contains("An error occurred while resolving packages")
    {
        json!({"status":"unavailable", "message":"UNITY_PACKAGES_UNAVAILABLE: the project dependencies could not be resolved.", "batchExitCode":exit})
    } else if success && exit == 0 && !log.trim().is_empty() {
        json!({"status":"passed", "diagnostics":[], "batchExitCode":exit})
    } else {
        return Verdict::Indeterminate(exit);
    };
    Verdict::Complete(result)
}

pub(super) fn verify(
    deadline_at: u64,
    canceled: &AtomicBool,
    mut attempt: impl FnMut() -> Result<Verdict, String>,
) -> Result<Value, String> {
    let mut attempts = 0;
    let mut result = loop {
        available_time(deadline_at, canceled, 300)?;
        attempts += 1;
        match attempt()? {
            Verdict::Complete(result) => break result,
            Verdict::Indeterminate(_) if attempts == 1 => continue,
            Verdict::Indeterminate(exit) => {
                break json!({
                    "status":"unavailable", "batchExitCode":exit,
                    "message": format!("UNITY_BATCH_COMPILE_VERDICT_UNAVAILABLE: no compiler result after {attempts} batch attempts (exit {exit}).")
                })
            }
        }
    };
    result["batchAttempts"] = json!(attempts);
    result["editor"] = json!("closed");
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering;

    #[test]
    fn indeterminate_batch_gets_one_fresh_attempt_in_the_same_deadline() {
        let canceled = AtomicBool::new(false);
        let mut attempts = 0;
        let result = verify(u64::MAX, &canceled, || {
            attempts += 1;
            if attempts == 1 {
                Ok(Verdict::Indeterminate(17))
            } else {
                Ok(Verdict::Complete(json!({"status":"passed"})))
            }
        })
        .unwrap();
        assert_eq!(result["status"], "passed");
        assert_eq!(result["batchAttempts"], 2);
        assert_eq!(attempts, 2);

        let mut attempts = 0;
        let result = verify(u64::MAX, &canceled, || {
            attempts += 1;
            Ok(Verdict::Indeterminate(23))
        })
        .unwrap();
        assert_eq!(attempts, 2);
        assert_eq!(result["status"], "unavailable");
        assert_eq!(result["batchExitCode"], 23);
        assert!(result["message"]
            .as_str()
            .unwrap()
            .starts_with("UNITY_BATCH_COMPILE_VERDICT_UNAVAILABLE:"));
    }

    #[test]
    fn batch_failure_preserves_project_messages_without_exposing_unrelated_logs() {
        let note =
            "Folder 'Assets/Modules/' contains conflicting files (Assets/Modules/example.asset)";
        let conflict =
            "Assembly with name 'Game.Tools' already exists (Assets/Tools/Game.Tools.asmdef)";
        let log = format!(
            "private user=token\n{note}\n{conflict}\n{conflict}\nFolder 'Assets/Bad/' failed (Assets/../private.key)\nAsset 'private' failed (Assets/Public.asset)\nAsset 'private' failed (/outside/private.asset)\nScripts have compiler errors."
        );
        let Verdict::Complete(result) =
            classify(Path::new("."), 1, false, log.as_bytes(), note, "")
        else {
            panic!("expected a settled compiler verdict");
        };
        assert_eq!(result["status"], "failed");
        assert_eq!(result["message"], format!("{note}\n{conflict}"));
        assert!(!result.to_string().contains("private"));
        let Verdict::Complete(success) = classify(Path::new("."), 0, true, note.as_bytes(), "", "")
        else {
            panic!("a message alone cannot fail a build");
        };
        assert_eq!(success["status"], "passed");
        assert!(success.get("message").is_none());
    }

    #[test]
    fn batch_dependency_report_retains_the_project_paths_only_for_a_confirmed_failure() {
        let label = "One or more cyclic dependencies detected between assemblies: ";
        let paths = (0..11)
            .map(|i| format!("Assets/Sub Systems/Runtime/Component/Example.{i}.asmdef"))
            .collect::<Vec<_>>()
            .join(", ");
        let line = format!("{label}{paths}");
        assert!(line.len() > 512);
        let log = format!("private output\n{label}Assets/Ok.asmdef, ../private.asmdef\n{label}Assets/Ok.asmdef,/private/b.asmdef\n{line}\nScripts have compiler errors.");
        let Verdict::Complete(result) = classify(Path::new("."), 1, false, log.as_bytes(), "", "")
        else {
            panic!("expected compiler failure");
        };
        assert_eq!(result["status"], "failed");
        assert_eq!(result["message"], line);
        assert!(project_messages(["private: Assets/Ok.asmdef", "", ""]).is_empty());
    }

    #[test]
    fn real_errors_and_unavailable_prerequisites_do_not_retry_or_leak_output() {
        for (log, status) in [
            (
                "Assets/Weather.cs(7,9): error CS0029: incompatible type",
                "failed",
            ),
            ("Scripts have compiler errors.", "failed"),
            (
                "No valid Unity Editor license found. user=private",
                "unavailable",
            ),
            (
                "Another Unity instance is running with this project open. private",
                "unavailable",
            ),
        ] {
            let mut calls = 0;
            let result = verify(u64::MAX, &AtomicBool::new(false), || {
                calls += 1;
                Ok(classify(Path::new("."), 1, false, log.as_bytes(), "", ""))
            })
            .unwrap();
            assert_eq!(calls, 1);
            assert_eq!(result["status"], status);
            assert!(!result.to_string().contains("private"));
        }
    }

    #[test]
    fn diagnostics_on_process_streams_preempt_an_ambiguous_exit() {
        for (out, err) in [
            ("Assets/Rain.cs(8,7): error CS0001: failure", ""),
            ("", "Assets/Ice.cs(9,3): error CS0002: failure"),
        ] {
            let mut calls = 0;
            let result = verify(u64::MAX, &AtomicBool::new(false), || {
                calls += 1;
                Ok(classify(
                    Path::new("."),
                    1,
                    false,
                    b"Editor starting",
                    out,
                    err,
                ))
            })
            .unwrap();
            assert_eq!(calls, 1);
            assert_eq!(result["status"], "failed");
            assert_eq!(result["diagnostics"].as_array().unwrap().len(), 1);
        }
    }

    #[test]
    fn batch_does_not_retry_after_cancel_timeout_or_scope_loss() {
        let canceled = AtomicBool::new(false);
        let mut calls = 0;
        assert!(verify(u64::MAX, &canceled, || {
            calls += 1;
            canceled.store(true, Ordering::Release);
            Ok(Verdict::Indeterminate(1))
        })
        .unwrap_err()
        .starts_with("UNITY_OPERATION_CANCELED"));
        assert_eq!(calls, 1);
        canceled.store(false, Ordering::Release);
        assert!(verify(0, &canceled, || panic!())
            .unwrap_err()
            .starts_with("UNITY_OPERATION_TIMEOUT"));
        let mut attempts = 0;
        assert!(verify(u64::MAX, &canceled, || {
            attempts += 1;
            Err("UNITY_CHECK_TARGET_CHANGED".to_owned())
        })
        .is_err());
        assert_eq!(attempts, 1);
    }
}
