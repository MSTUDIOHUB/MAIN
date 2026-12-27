//! User-initiated JS/TS test runner for Canvas Project Map.
//! Runs only exact locally discovered test names (`<relative-file>::<title>`)
//! after `PermissionGuard` + explicit one-time approval and revision freshness checks.
//! Spawns `node`, local `vitest`, or local `jest` directly with no shell invocation.
use crate::{
    canvas_structure::{
        digest_ok, is_typescript_file, is_valid_label, scan_canvas_structure_with_domain,
        valid_entry, StructureDomain, StructureSnapshot,
    },
    harness::permissions::{PermissionGuard, ShellPermissionApproval},
    unity_editor::{
        available_time,
        canvas_editmode::{sanitize_summary, EditModeReport, Outcome, MAX_TEST_METHODS},
        editor_cancellation, editor_cancellations,
    },
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::AtomicBool,
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const INVALID: &str = "CANVAS_JS_TESTS_INVALID";
const STALE: &str = "CANVAS_JS_TESTS_CHANGED";
const REPORT: &str = "CANVAS_JS_TESTS_REPORT";
const OUTPUT_LIMIT: usize = 4 * 1024 * 1024;

pub(crate) fn valid_js_test_name(name: &str) -> bool {
    if name.len() > 384 || name.contains('\'') {
        return false;
    }
    let Some((file, title)) = name.split_once("::") else {
        return false;
    };
    !title.contains("::")
        && valid_entry(file)
        && is_typescript_file(file)
        && is_valid_label(title)
}

pub(crate) fn declared_js_tests(
    snapshot: &StructureSnapshot,
    names: &[String],
) -> Option<BTreeMap<String, usize>> {
    if snapshot.domain != StructureDomain::Typescript {
        return None;
    }
    let mut declarations: HashMap<String, Option<usize>> = HashMap::new();
    for t in &snapshot.types {
        if t.kind != "module" {
            continue;
        }
        let file_path = snapshot.files.get(t.file)?.path.as_str();
        for (index, (method, _)) in t.methods.iter().enumerate() {
            let eligible = t
                .tests
                .binary_search_by_key(&index, |v| v.0)
                .ok()
                .and_then(|i| t.tests[i].1);
            let full = format!("{file_path}::{method}");
            declarations
                .entry(full)
                .and_modify(|v| *v = None)
                .or_insert(eligible);
        }
    }
    names
        .iter()
        .map(|name| Some((name.clone(), declarations.get(name).copied().flatten()?)))
        .collect()
}

pub(crate) fn escape_regex_literal(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if matches!(
            ch,
            '.' | '*' | '+' | '?' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\'
        ) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn build_name_pattern(runner: &str, titles: &[&str]) -> String {
    let mut segments = BTreeSet::new();
    for title in titles {
        if runner == "node:test" {
            for seg in title.split(" > ") {
                segments.insert(escape_regex_literal(seg.trim()));
            }
        } else {
            segments.insert(escape_regex_literal(&title.replace(" > ", " ")));
        }
    }
    let joined: Vec<String> = segments.into_iter().collect();
    format!("^(?:{})$", joined.join("|"))
}

pub(crate) fn js_test_command(runner: &str, names: &[String]) -> Option<String> {
    if names.is_empty() || names.iter().any(|n| !valid_js_test_name(n)) {
        return None;
    }
    let mut files = BTreeSet::new();
    let mut titles = Vec::new();
    for name in names {
        let (file, title) = name.split_once("::")?;
        files.insert(file);
        titles.push(title);
    }
    let file_list: Vec<&str> = files.into_iter().collect();
    let pattern = build_name_pattern(runner, &titles);
    match runner {
        "node:test" => Some(format!(
            "node --test {} --test-name-pattern '{}'",
            file_list.join(" "),
            pattern
        )),
        "vitest" => Some(format!(
            "vitest run {} -t '{}'",
            file_list.join(" "),
            pattern
        )),
        "jest" => Some(format!("jest {} -t '{}'", file_list.join(" "), pattern)),
        _ => None,
    }
}

fn check_snapshot(
    project: &Path,
    path: &str,
    revision: &str,
    names: &[String],
) -> Result<(String, BTreeMap<String, usize>), String> {
    let snapshot =
        scan_canvas_structure_with_domain(project, path, Some(StructureDomain::Typescript))
            .map_err(|_| STALE)?;
    if snapshot.revision != revision || snapshot.truncated || snapshot.skipped != 0 {
        return Err(STALE.into());
    }
    let runner = snapshot
        .editor
        .clone()
        .ok_or_else(|| "JS_TEST_RUNNER_REQUIRED".to_string())?;
    let declared = declared_js_tests(&snapshot, names).ok_or_else(|| INVALID.to_string())?;
    Ok((runner, declared))
}

fn read_bounded(mut reader: impl Read, limit: usize) -> Vec<u8> {
    let mut buf = Vec::new();
    let _ = reader.by_ref().take((limit + 1) as u64).read_to_end(&mut buf);
    buf
}

fn run_command_bounded(
    mut cmd: Command,
    deadline: u64,
    canceled: &AtomicBool,
) -> Result<(i32, Vec<u8>, Vec<u8>), String> {
    available_time(deadline, canceled, 120)?;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|_| "JS_TEST_RUNNER_REQUIRED")?;
    let stdout_pipe = child.stdout.take().ok_or(REPORT)?;
    let stderr_pipe = child.stderr.take().ok_or(REPORT)?;
    let stdout_thread = thread::spawn(move || read_bounded(stdout_pipe, OUTPUT_LIMIT));
    let stderr_thread = thread::spawn(move || read_bounded(stderr_pipe, 512 * 1024));

    let status = loop {
        if let Some(status) = child.try_wait().map_err(|_| REPORT)? {
            break status;
        }
        if available_time(deadline, canceled, 120).is_err() {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout_thread.join();
            let _ = stderr_thread.join();
            return Err(if canceled.load(std::sync::atomic::Ordering::Relaxed) {
                "UNITY_OPERATION_CANCELLED".into()
            } else {
                "UNITY_OPERATION_TIMEOUT".into()
            });
        }
        thread::sleep(Duration::from_millis(40));
    };
    let stdout = stdout_thread.join().unwrap_or_default();
    let stderr = stderr_thread.join().unwrap_or_default();
    if stdout.len() > OUTPUT_LIMIT {
        return Err(REPORT.into());
    }
    Ok((status.code().unwrap_or(-1), stdout, stderr))
}

fn local_bin_path(project: &Path, name: &str) -> Option<PathBuf> {
    let bin_dir = project.join("node_modules/.bin");
    #[cfg(windows)]
    {
        let cmd_path = bin_dir.join(format!("{name}.cmd"));
        if cmd_path.is_file() {
            return Some(cmd_path);
        }
    }
    let path = bin_dir.join(name);
    path.is_file().then_some(path)
}

fn unescape_tap_title(raw: &str) -> String {
    raw.replace("\\#", "#").replace("\\\\", "\\").trim().to_owned()
}

pub(crate) fn parse_node_tap_output(
    file_path: &str,
    tap: &str,
    wanted: &HashSet<String>,
) -> (BTreeMap<String, Vec<Outcome>>, BTreeMap<String, String>) {
    let mut cases = BTreeMap::new();
    let mut details = BTreeMap::new();
    let lines: Vec<&str> = tap.lines().collect();
    let mut suite_stack: Vec<(usize, String)> = Vec::new();
    let mut i = 0;

    while i < lines.len() {
        let raw_line = lines[i];
        let trimmed_start = raw_line.trim_start_matches(' ');
        let indent = raw_line.len() - trimmed_start.len();

        while suite_stack
            .last()
            .is_some_and(|(level, _)| *level >= indent)
        {
            if trimmed_start.starts_with("# Subtest:")
                || trimmed_start.starts_with("ok ")
                || trimmed_start.starts_with("not ok ")
            {
                suite_stack.pop();
            } else {
                break;
            }
        }

        if let Some(sub) = trimmed_start.strip_prefix("# Subtest:") {
            let name = unescape_tap_title(sub);
            if !name.is_empty() {
                suite_stack.push((indent, name));
            }
            i += 1;
            continue;
        }

        let (failed, after_status) = if let Some(rest) = trimmed_start.strip_prefix("not ok ") {
            (true, Some(rest))
        } else if let Some(rest) = trimmed_start.strip_prefix("ok ") {
            (false, Some(rest))
        } else {
            (false, None)
        };

        if let Some(rest) = after_status {
            if let Some((_, after_dash)) = rest.split_once(" - ") {
                let (title_part, directive) = match after_dash.split_once(" # ") {
                    Some((t, d)) => (t, d.trim().to_ascii_uppercase()),
                    None => (after_dash, String::new()),
                };
                let leaf = unescape_tap_title(title_part);
                let mut parts: Vec<&str> = suite_stack.iter().map(|(_, s)| s.as_str()).collect();
                // Avoid duplicating the leaf name when `# Subtest: <leaf>` immediately preceded this line.
                if parts.last().is_some_and(|last| *last == leaf) {
                    parts.pop();
                }
                parts.push(&leaf);
                let full_title = parts.join(" > ");
                let key = format!("{file_path}::{full_title}");
                let outcome = if directive.starts_with("SKIP") || directive.starts_with("TODO") {
                    Outcome::Skipped
                } else if failed {
                    Outcome::Failed
                } else {
                    Outcome::Passed
                };

                // Look ahead for optional YAML diagnostic block (`  ---` .. `  ...`).
                let mut err_lines = Vec::new();
                let mut actual = None;
                let mut expected = None;
                if i + 1 < lines.len() && lines[i + 1].trim() == "---" {
                    let mut j = i + 2;
                    let mut in_error_block = false;
                    let mut error_indent = 0usize;
                    while j < lines.len() {
                        let diag = lines[j];
                        if diag.trim() == "..." {
                            i = j;
                            break;
                        }
                        let diag_trimmed = diag.trim_start_matches(' ');
                        let diag_indent = diag.len() - diag_trimmed.len();
                        if in_error_block {
                            if diag_trimmed.is_empty() || diag_indent > error_indent {
                                if !diag_trimmed.is_empty() {
                                    err_lines.push(diag_trimmed.to_owned());
                                }
                                j += 1;
                                continue;
                            }
                            in_error_block = false;
                        }
                        if let Some(val) = diag_trimmed.strip_prefix("error:") {
                            let val = val.trim();
                            if val == "|-" || val == "|" {
                                in_error_block = true;
                                error_indent = diag_indent;
                            } else if !val.is_empty() {
                                err_lines.push(val.trim_matches('\'').trim_matches('"').to_owned());
                            }
                        } else if let Some(val) = diag_trimmed.strip_prefix("expected:") {
                            expected = Some(val.trim().to_owned());
                        } else if let Some(val) = diag_trimmed.strip_prefix("actual:") {
                            actual = Some(val.trim().to_owned());
                        }
                        j += 1;
                    }
                }

                if wanted.contains(&key) {
                    cases.insert(key.clone(), vec![outcome]);
                    if outcome == Outcome::Failed {
                        let mut parts = Vec::new();
                        if !err_lines.is_empty() {
                            parts.push(err_lines.join("\n"));
                        }
                        if let (Some(exp), Some(act)) = (expected, actual) {
                            parts.push(format!("expected {exp}, got {act}"));
                        }
                        let raw_detail = parts.join("\n");
                        let redacted = crate::terminal_credentials::redact(raw_detail.trim())
                            .chars()
                            .filter(|c| !c.is_control() || *c == '\n')
                            .take(500)
                            .collect::<String>();
                        if !redacted.is_empty() {
                            details.insert(key, redacted);
                        }
                    }
                }
            }
        }
        i += 1;
    }

    (cases, details)
}

pub(crate) fn parse_jest_vitest_json(
    project: &Path,
    bytes: &[u8],
    wanted: &HashSet<String>,
) -> Option<(BTreeMap<String, Vec<Outcome>>, BTreeMap<String, String>)> {
    let value: Value = serde_json::from_slice(bytes).ok()?;
    let test_results = value.get("testResults")?.as_array()?;
    let mut cases = BTreeMap::new();
    let mut details = BTreeMap::new();

    for file_entry in test_results {
        let raw_name = file_entry.get("name")?.as_str()?;
        let abs = Path::new(raw_name);
        let rel = abs
            .strip_prefix(project)
            .ok()
            .and_then(crate::portable_relative_path)
            .unwrap_or_else(|| raw_name.replace('\\', "/"));
        let Some(assertions) = file_entry.get("assertionResults").and_then(Value::as_array) else {
            continue;
        };
        for item in assertions {
            let status = match item.get("status").and_then(Value::as_str)? {
                "passed" => Outcome::Passed,
                "failed" => Outcome::Failed,
                "pending" | "skipped" | "todo" | "disabled" => Outcome::Skipped,
                _ => Outcome::Inconclusive,
            };
            let title = item.get("title").and_then(Value::as_str).unwrap_or("");
            let ancestors: Vec<&str> = item
                .get("ancestorTitles")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            let mut joined_parts = ancestors;
            joined_parts.push(title);
            let key_gt = format!("{rel}::{}", joined_parts.join(" > "));
            let key_leaf = format!("{rel}::{title}");
            let matched = if wanted.contains(&key_gt) {
                Some(key_gt)
            } else if wanted.contains(&key_leaf) {
                Some(key_leaf)
            } else {
                None
            };
            if let Some(key) = matched {
                cases.insert(key.clone(), vec![status]);
                if status == Outcome::Failed {
                    let msg = item
                        .get("failureMessages")
                        .and_then(Value::as_array)
                        .and_then(|arr| arr.first())
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let redacted = crate::terminal_credentials::redact(msg.trim())
                        .chars()
                        .filter(|c| !c.is_control() || *c == '\n')
                        .take(500)
                        .collect::<String>();
                    if !redacted.is_empty() {
                        details.insert(key, redacted);
                    }
                }
            }
        }
    }
    Some((cases, details))
}

#[doc(hidden)]
pub fn run_canvas_js_tests(
    project: &Path,
    path: &str,
    revision: &str,
    names: &[String],
    approval: &ShellPermissionApproval,
    deadline: u64,
    canceled: &AtomicBool,
) -> Result<Value, String> {
    if !digest_ok(revision)
        || !(1..=MAX_TEST_METHODS).contains(&names.len())
        || names.iter().collect::<HashSet<_>>().len() != names.len()
        || names.iter().any(|n| !valid_js_test_name(n))
    {
        return Err(INVALID.into());
    }
    let (runner, _declared) = check_snapshot(project, path, revision, names)?;
    let command = js_test_command(&runner, names).ok_or_else(|| INVALID.to_string())?;
    if approval.command != command || approval.scope.as_deref() != Some("once") {
        return Err("CANVAS_EDITMODE_APPROVAL".into());
    }
    let lock = crate::get_workspace_write_lock().try_lock();
    PermissionGuard::from_workspace(project)
        .and_then(|g| g.validate_with_approval(&command, Some(approval)))
        .map_err(|_| "CANVAS_EDITMODE_DENIED")?;
    let _lock = lock.map_err(|_| "CANVAS_EDITMODE_BUSY")?;
    available_time(deadline, canceled, 120)?;

    let wanted: HashSet<String> = names.iter().cloned().collect();
    let mut cases = BTreeMap::new();
    let mut details = BTreeMap::new();

    match runner.as_str() {
        "node:test" => {
            let mut by_file: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
            for name in names {
                let (file, title) = name.split_once("::").ok_or(INVALID)?;
                by_file.entry(file).or_default().push(title);
            }
            for (file, titles) in by_file {
                let pattern = build_name_pattern("node:test", &titles);
                let mut cmd = Command::new("node");
                cmd.current_dir(project)
                    .env_remove("NODE_TEST_CONTEXT")
                    .args([
                        "--test",
                        "--test-reporter=tap",
                        &format!("--test-name-pattern={pattern}"),
                        file,
                    ]);
                let (exit, stdout, _) = run_command_bounded(cmd, deadline, canceled)?;
                if !matches!(exit, 0 | 1) {
                    return Err(REPORT.into());
                }
                let text = String::from_utf8_lossy(&stdout);
                let (file_cases, file_details) = parse_node_tap_output(file, &text, &wanted);
                cases.extend(file_cases);
                details.extend(file_details);
            }
        }
        "vitest" | "jest" => {
            let bin = local_bin_path(project, &runner).ok_or("JS_TEST_RUNNER_REQUIRED")?;
            let temp = tempfile::tempdir().map_err(|_| REPORT)?;
            let out_file = temp.path().join("results.json");
            let mut files = BTreeSet::new();
            let mut titles = Vec::new();
            for name in names {
                let (file, title) = name.split_once("::").ok_or(INVALID)?;
                files.insert(file);
                titles.push(title);
            }
            let pattern = build_name_pattern(&runner, &titles);
            let mut cmd = Command::new(bin);
            cmd.current_dir(project);
            if runner == "vitest" {
                cmd.args(["run", "--reporter=json", &format!("--outputFile={}", out_file.display()), "-t", &pattern]);
            } else {
                cmd.args(["--json", &format!("--outputFile={}", out_file.display()), "-t", &pattern]);
            }
            for file in files {
                cmd.arg(file);
            }
            let (exit, _, _) = run_command_bounded(cmd, deadline, canceled)?;
            if !matches!(exit, 0 | 1) || !out_file.is_file() {
                return Err(REPORT.into());
            }
            let bytes = fs::read(&out_file).map_err(|_| REPORT)?;
            if bytes.len() > OUTPUT_LIMIT {
                return Err(REPORT.into());
            }
            let (parsed_cases, parsed_details) =
                parse_jest_vitest_json(project, &bytes, &wanted).ok_or(REPORT)?;
            cases.extend(parsed_cases);
            details.extend(parsed_details);
        }
        _ => return Err("JS_TEST_RUNNER_REQUIRED".into()),
    }

    if cases.len() != names.len() || names.iter().any(|n| !cases.contains_key(n)) {
        return Err(REPORT.into());
    }
    check_snapshot(project, path, revision, names)?;
    let mut summaries = BTreeMap::new();
    for (name, outcomes) in &cases {
        if outcomes.contains(&Outcome::Failed) {
            if let Some(detail) = details.get(name) {
                let summary = sanitize_summary(detail);
                if !summary.is_empty() {
                    summaries.insert(name.clone(), summary);
                }
            }
        }
    }
    let report = EditModeReport {
        revision: revision.to_owned(),
        finished_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
        cases,
        summaries,
    };
    Ok(json!({ "report": report, "details": details }))
}

#[tauri::command]
pub(crate) async fn canvas_run_js_tests(
    workspace: String,
    path: String,
    revision: String,
    names: Vec<String>,
    permission_approval: ShellPermissionApproval,
    operation_id: String,
    deadline_at: u64,
) -> Result<Value, String> {
    if workspace.trim().is_empty() {
        return Err("JS_TEST_RUNNER_REQUIRED".into());
    }
    let project = crate::canonicalize_workspace_dir(&workspace)?;
    let canceled = editor_cancellation(&operation_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let result = run_canvas_js_tests(
            &project,
            &path,
            &revision,
            &names,
            &permission_approval,
            deadline_at,
            &canceled,
        );
        if let Ok(mut active) = editor_cancellations().lock() {
            active.remove(&operation_id);
        }
        result
    })
    .await
    .map_err(|_| "CANVAS_JS_TESTS_TASK_FAILED".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_string_escapes_regex_and_sorts_deterministically() {
        let names = vec![
            "tests/b.test.mjs::suite > adds (1+2)".to_owned(),
            "tests/a.test.mjs::simple".to_owned(),
        ];
        assert_eq!(
            js_test_command("node:test", &names).unwrap(),
            "node --test tests/a.test.mjs tests/b.test.mjs --test-name-pattern '^(?:adds \\(1\\+2\\)|simple|suite)$'"
        );
        assert_eq!(
            js_test_command("vitest", &names).unwrap(),
            "vitest run tests/a.test.mjs tests/b.test.mjs -t '^(?:simple|suite adds \\(1\\+2\\))$'"
        );
    }

    #[test]
    fn parses_node_tap_with_nested_describe_skipped_and_multiline_failure() {
        let tap = r#"TAP version 13
# Subtest: Math
    # Subtest: adds
    ok 1 - adds
      ---
      duration_ms: 0.5
      ...
    # Subtest: fails loudly
    not ok 2 - fails loudly
      ---
      duration_ms: 0.9
      error: |-
        Expected values to be strictly equal:
        1 !== 2
      expected: 2
      actual: 1
      ...
    ok 3 - pending # SKIP
    1..3
ok 1 - Math
1..1
"#;
        let wanted: HashSet<String> = [
            "tests/math.test.mjs::Math > adds",
            "tests/math.test.mjs::Math > fails loudly",
            "tests/math.test.mjs::Math > pending",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let (cases, details) = parse_node_tap_output("tests/math.test.mjs", tap, &wanted);
        assert_eq!(cases["tests/math.test.mjs::Math > adds"], vec![Outcome::Passed]);
        assert_eq!(cases["tests/math.test.mjs::Math > fails loudly"], vec![Outcome::Failed]);
        assert_eq!(cases["tests/math.test.mjs::Math > pending"], vec![Outcome::Skipped]);
        assert!(details["tests/math.test.mjs::Math > fails loudly"].contains("1 !== 2"));
    }

    #[test]
    fn parses_vitest_jest_json_report() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let payload = json!({
            "testResults": [{
                "name": root.join("src/foo.test.ts").to_string_lossy(),
                "assertionResults": [
                    { "ancestorTitles": ["Foo"], "title": "works", "status": "passed", "failureMessages": [] },
                    { "ancestorTitles": ["Foo"], "title": "breaks", "status": "failed", "failureMessages": ["AssertionError: expected 1 to equal 2"] }
                ]
            }]
        });
        let wanted: HashSet<String> = [
            "src/foo.test.ts::Foo > works",
            "src/foo.test.ts::Foo > breaks",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let (cases, details) =
            parse_jest_vitest_json(&root, &serde_json::to_vec(&payload).unwrap(), &wanted)
                .unwrap();
        assert_eq!(cases["src/foo.test.ts::Foo > works"], vec![Outcome::Passed]);
        assert_eq!(cases["src/foo.test.ts::Foo > breaks"], vec![Outcome::Failed]);
        assert!(details["src/foo.test.ts::Foo > breaks"].contains("expected 1 to equal 2"));
    }

    #[test]
    fn runs_real_node_test_and_enforces_approval_and_revision_checks() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::write(root.join("math.mjs"), "export const add = (a, b) => a + b;\n").unwrap();
        fs::write(
            root.join("math.test.mjs"),
            "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './math.mjs';\ntest('passes', () => { assert.equal(add(1, 2), 3); });\ntest('fails', () => { assert.equal(add(1, 2), 4); });\n",
        )
        .unwrap();
        let snap = scan_canvas_structure_with_domain(&root, "", Some(StructureDomain::Typescript)).unwrap();
        assert_eq!(snap.editor.as_deref(), Some("node:test"));
        let names = vec![
            "math.test.mjs::passes".to_owned(),
            "math.test.mjs::fails".to_owned(),
        ];
        let command = js_test_command("node:test", &names).unwrap();
        let deadline = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64
            + 30_000;
        let bad_approval: ShellPermissionApproval = serde_json::from_value(json!({
            "command": "node --test other",
            "scope": "once",
            "approvedAtMs": 1
        }))
        .unwrap();
        assert_eq!(
            run_canvas_js_tests(&root, "", &snap.revision, &names, &bad_approval, deadline, &AtomicBool::new(false))
                .unwrap_err(),
            "CANVAS_EDITMODE_APPROVAL"
        );
        let good_approval: ShellPermissionApproval = serde_json::from_value(json!({
            "command": command,
            "scope": "once",
            "approvedAtMs": 1
        }))
        .unwrap();
        let result = run_canvas_js_tests(
            &root,
            "",
            &snap.revision,
            &names,
            &good_approval,
            deadline,
            &AtomicBool::new(false),
        )
        .unwrap();
        let report: EditModeReport = serde_json::from_value(result["report"].clone()).unwrap();
        assert!(report.valid(&snap));
        assert_eq!(report.cases["math.test.mjs::passes"], vec![Outcome::Passed]);
        assert_eq!(report.cases["math.test.mjs::fails"], vec![Outcome::Failed]);
        assert!(report.summaries.contains_key("math.test.mjs::fails"));
        assert!(!report.summaries.contains_key("math.test.mjs::passes"));
    }
}
