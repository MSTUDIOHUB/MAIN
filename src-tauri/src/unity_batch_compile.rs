//! A closed Editor can compile in batch mode. Only retry an unclassified
//! process exit, using the same workspace, deadline and source versions.
use super::{available_time, batch_compile_diagnostics};
use serde_json::{json, Value};
use std::{path::Path, sync::atomic::AtomicBool};

pub(super) enum Verdict {
    Complete(Value),
    Indeterminate(i32),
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
        json!({"status":"failed", "diagnostics":diagnostics, "batchExitCode":exit})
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
