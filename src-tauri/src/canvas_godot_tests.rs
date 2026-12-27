//! User-initiated Godot headless test runner (GUT & GdUnit4) for Canvas Project Map.
//! Runs only exact locally discovered test names (`<relative-file>::<test_method>`)
//! after `PermissionGuard` + explicit one-time approval and revision freshness checks.
//! Spawns `godot` directly with no shell invocation.
use crate::{
    canvas_structure::{
        digest_ok, gdscript, scan_canvas_structure_with_domain, valid_entry, StructureDomain,
        StructureSnapshot,
    },
    harness::permissions::{PermissionGuard, ShellPermissionApproval},
    unity_editor::{
        available_time,
        canvas_editmode::{sanitize_summary, EditModeReport, Outcome, MAX_TEST_METHODS},
        editor_cancellation, editor_cancellations,
    },
};
use quick_xml::{events::Event, Reader};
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

const INVALID: &str = "CANVAS_GODOT_TESTS_INVALID";
const STALE: &str = "CANVAS_GODOT_TESTS_CHANGED";
const REPORT: &str = "CANVAS_GODOT_TESTS_REPORT";
const NO_BIN: &str = "CANVAS_GODOT_BINARY_REQUIRED";
const OUTPUT_LIMIT: usize = 512 * 1024;

pub(crate) fn is_runnable_godot_editor(editor: Option<&str>) -> bool {
    editor.is_some_and(|e| e.starts_with("GUT") || e.starts_with("GdUnit4"))
}

pub(crate) fn godot_runner_kind(editor: &str) -> Option<&'static str> {
    if editor.starts_with("GUT") {
        Some("GUT")
    } else if editor.starts_with("GdUnit4") {
        Some("GdUnit4")
    } else {
        None
    }
}

pub(crate) fn valid_godot_test_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 384 || name.chars().any(|c| c.is_control()) {
        return false;
    }
    let Some((file, method)) = name.split_once("::") else {
        return false;
    };
    if method.contains("::")
        || !method.starts_with("test_")
        || !method.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return false;
    }
    valid_entry(file)
        && file.to_ascii_lowercase().ends_with(".gd")
        && !file.contains(['\'', '"'])
}

pub(crate) fn declared_godot_tests(
    snapshot: &StructureSnapshot,
    names: &[String],
) -> Option<BTreeMap<String, usize>> {
    if snapshot.domain != StructureDomain::Gdscript
        || !is_runnable_godot_editor(snapshot.editor.as_deref())
        || snapshot.skipped != 0
        || snapshot.truncated
    {
        return None;
    }
    let mut declarations: HashMap<String, Option<usize>> = HashMap::new();
    for t in &snapshot.types {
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
        .map(|name| Some((name.clone(), declarations.get(name).copied().flatten()?.max(1))))
        .collect()
}

fn rel_to_godot_root<'a>(godot_root_rel: &str, file: &'a str) -> &'a str {
    if godot_root_rel.is_empty() {
        return file;
    }
    let prefix = format!("{godot_root_rel}/");
    file.strip_prefix(&prefix).unwrap_or(file)
}

/// Deterministic canonical approval command matching TS `godotTestCommand`.
pub(crate) fn godot_test_command(
    runner: &str,
    godot_root_rel: &str,
    names: &[String],
) -> Option<String> {
    if names.is_empty() || names.iter().any(|n| !valid_godot_test_name(n)) {
        return None;
    }
    let mut files = BTreeSet::new();
    let mut methods = BTreeSet::new();
    for name in names {
        let (file, method) = name.split_once("::")?;
        files.insert(file);
        methods.insert(method);
    }
    let path_arg = if godot_root_rel.is_empty() {
        "."
    } else {
        godot_root_rel
    };
    let file_list: Vec<&str> = files.into_iter().collect();
    let method_list: Vec<&str> = methods.into_iter().collect();
    match runner {
        "GUT" => Some(format!(
            "godot --headless --path {path_arg} -s addons/gut/gut_cmdln.gd -gselect={} -gunit_test_name={} -gexit",
            file_list.join(","),
            method_list.join("|"),
        )),
        "GdUnit4" => {
            let args: Vec<String> = file_list
                .iter()
                .map(|f| format!("-a res://{}", rel_to_godot_root(godot_root_rel, f)))
                .collect();
            Some(format!(
                "godot --headless --path {path_arg} -s addons/gdUnit4/runtest.gd --continue {}",
                args.join(" "),
            ))
        }
        _ => None,
    }
}

fn check_snapshot(
    project: &Path,
    path: &str,
    revision: &str,
    names: &[String],
) -> Result<(String, String, BTreeMap<String, usize>), String> {
    let snapshot =
        scan_canvas_structure_with_domain(project, path, Some(StructureDomain::Gdscript))
            .map_err(|_| STALE)?;
    if snapshot.revision != revision || snapshot.truncated || snapshot.skipped != 0 {
        return Err(STALE.into());
    }
    let editor = snapshot.editor.clone().ok_or_else(|| INVALID.to_string())?;
    let runner = godot_runner_kind(&editor)
        .ok_or_else(|| INVALID.to_string())?
        .to_owned();
    let godot_root_rel = gdscript::find_godot_root_rel(project, &snapshot.scope);
    let declared = declared_godot_tests(&snapshot, names).ok_or_else(|| INVALID.to_string())?;
    Ok((runner, godot_root_rel, declared))
}

fn resolve_godot_binary() -> Result<PathBuf, String> {
    if let Some(raw) = std::env::var_os("GODOT_BIN") {
        if !raw.is_empty() {
            let p = PathBuf::from(raw);
            return if p.is_file() { Ok(p) } else { Err(NO_BIN.into()) };
        }
    }
    let names: &[&str] = if cfg!(windows) {
        &["godot4.exe", "godot.exe", "godot4", "godot"]
    } else {
        &["godot4", "godot"]
    };
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for name in names {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Ok(candidate);
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        for path in [
            "/Applications/Godot.app/Contents/MacOS/Godot",
            "/Applications/Godot_mono.app/Contents/MacOS/Godot",
            "/Applications/Godot4.app/Contents/MacOS/Godot",
        ] {
            let p = PathBuf::from(path);
            if p.is_file() {
                return Ok(p);
            }
        }
    }
    Err(NO_BIN.into())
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
    available_time(deadline, canceled, 180)?;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|_| NO_BIN)?;
    let stdout_pipe = child.stdout.take().ok_or(REPORT)?;
    let stderr_pipe = child.stderr.take().ok_or(REPORT)?;
    let stdout_thread = thread::spawn(move || read_bounded(stdout_pipe, OUTPUT_LIMIT));
    let stderr_thread = thread::spawn(move || read_bounded(stderr_pipe, OUTPUT_LIMIT));

    let status = loop {
        if let Some(status) = child.try_wait().map_err(|_| REPORT)? {
            break status;
        }
        if available_time(deadline, canceled, 180).is_err() {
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

fn xml_attr(tag: &quick_xml::events::BytesStart<'_>, key: &[u8]) -> Option<String> {
    tag.attributes().filter_map(Result::ok).find_map(|attr| {
        (attr.key.as_ref() == key)
            .then(|| String::from_utf8_lossy(&attr.value).into_owned())
    })
}

fn stem_of(raw: &str) -> String {
    let normalized = raw.trim().trim_start_matches("res://").replace('\\', "/");
    let file = normalized.rsplit_once('/').map_or(normalized.as_str(), |(_, f)| f);
    file.strip_suffix(".gd").unwrap_or(file).to_owned()
}

fn match_wanted_test(
    wanted: &HashSet<String>,
    suite_or_class: &str,
    method: &str,
) -> Option<String> {
    let clean_method = method.trim();
    let candidates: Vec<&String> = wanted
        .iter()
        .filter(|full| full.split_once("::").is_some_and(|(_, m)| m == clean_method))
        .collect();
    if candidates.is_empty() {
        return None;
    }
    let cleaned_src = suite_or_class
        .trim()
        .trim_start_matches("res://")
        .replace('\\', "/");
    if !cleaned_src.is_empty() {
        if let Some(exact) = candidates.iter().find(|full| {
            let file = full.split_once("::").map_or("", |(f, _)| f);
            file == cleaned_src || file.ends_with(&format!("/{cleaned_src}"))
        }) {
            return Some((*exact).clone());
        }
        let target_stem = stem_of(&cleaned_src);
        let stem_matches: Vec<&String> = candidates
            .iter()
            .copied()
            .filter(|full| {
                let file = full.split_once("::").map_or("", |(f, _)| f);
                stem_of(file) == target_stem
            })
            .collect();
        if stem_matches.len() == 1 {
            return Some(stem_matches[0].clone());
        }
    }
    (candidates.len() == 1).then(|| candidates[0].clone())
}

type ParsedGodotResults = (
    BTreeMap<String, Vec<Outcome>>,
    BTreeMap<String, String>,
    BTreeMap<String, String>,
);

pub(crate) fn parse_godot_junit_xml(
    xml: &[u8],
    wanted: &HashSet<String>,
) -> Option<ParsedGodotResults> {
    let mut reader = Reader::from_reader(xml);
    reader.config_mut().expand_empty_elements = true;
    let mut cases: BTreeMap<String, Vec<Outcome>> = BTreeMap::new();
    let mut details: BTreeMap<String, String> = BTreeMap::new();
    let mut current_suite = String::new();
    let mut current_case: Option<String> = None;
    let mut current_outcome = Outcome::Passed;
    let mut current_failure = String::new();
    let mut in_failure = false;

    loop {
        match reader.read_event().ok()? {
            Event::DocType(_) => return None,
            Event::Start(s) => match s.name().as_ref() {
                b"testsuite" => {
                    current_suite = xml_attr(&s, b"name").unwrap_or_default();
                }
                b"testcase" => {
                    let name = xml_attr(&s, b"name").unwrap_or_default();
                    let cls = xml_attr(&s, b"classname").unwrap_or_else(|| current_suite.clone());
                    current_case = match_wanted_test(wanted, &cls, &name);
                    current_outcome = Outcome::Passed;
                    current_failure.clear();
                }
                b"failure" | b"error" if current_case.is_some() => {
                    current_outcome = Outcome::Failed;
                    in_failure = true;
                    if let Some(msg) = xml_attr(&s, b"message") {
                        if !msg.trim().is_empty() {
                            if !current_failure.is_empty() {
                                current_failure.push('\n');
                            }
                            current_failure.push_str(msg.trim());
                        }
                    }
                }
                b"skipped" if current_case.is_some() => {
                    if current_outcome != Outcome::Failed {
                        current_outcome = Outcome::Skipped;
                    }
                }
                _ => {}
            },
            Event::Text(t) if in_failure => {
                let text = String::from_utf8_lossy(t.as_ref()).into_owned();
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    if !current_failure.is_empty() {
                        current_failure.push('\n');
                    }
                    current_failure.push_str(trimmed);
                }
            }
            Event::End(e) => match e.name().as_ref() {
                b"failure" | b"error" => {
                    in_failure = false;
                }
                b"testcase" => {
                    if let Some(key) = current_case.take() {
                        cases.entry(key.clone()).or_default().push(current_outcome);
                        if current_outcome == Outcome::Failed && !current_failure.trim().is_empty()
                        {
                            details.insert(key, current_failure.trim().to_owned());
                        }
                    }
                    current_failure.clear();
                    in_failure = false;
                }
                b"testsuite" => {
                    current_suite.clear();
                }
                _ => {}
            },
            Event::Eof => break,
            _ => {}
        }
    }

    if cases.is_empty() {
        return None;
    }
    let summaries = build_summaries(&cases, &details);
    Some((cases, details, summaries))
}

fn build_summaries(
    cases: &BTreeMap<String, Vec<Outcome>>,
    details: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let mut summaries = BTreeMap::new();
    for (name, outcomes) in cases {
        if outcomes.contains(&Outcome::Failed) {
            if let Some(detail) = details.get(name) {
                let s = sanitize_summary(detail);
                if !s.is_empty() {
                    summaries.insert(name.clone(), s);
                }
            }
        }
    }
    summaries
}

pub(crate) fn parse_gut_stdout(
    stdout: &[u8],
    wanted: &HashSet<String>,
) -> Option<ParsedGodotResults> {
    let text = String::from_utf8_lossy(stdout);
    let mut cases: BTreeMap<String, Vec<Outcome>> = BTreeMap::new();
    let mut details: BTreeMap<String, String> = BTreeMap::new();
    let mut current_script = String::new();
    let mut last_failed_key: Option<String> = None;

    for raw in text.lines() {
        let line = raw.trim();
        if line.contains(".gd") && !line.starts_with('*') && !line.starts_with('[') {
            if let Some(pos) = line.find("res://") {
                let token = line[pos..].split_whitespace().next().unwrap_or("");
                if let Some(gd_end) = token.find(".gd") {
                    current_script = token[..gd_end + 3].to_owned();
                    last_failed_key = None;
                }
            }
        }
        if let Some(rest) = line.strip_prefix("* ") {
            let method = rest.split_whitespace().next().unwrap_or("");
            if method.starts_with("test_") {
                if let Some(key) = match_wanted_test(wanted, &current_script, method) {
                    if line.contains("[Passed]") {
                        cases.entry(key).or_default().push(Outcome::Passed);
                        last_failed_key = None;
                    } else if line.contains("[Failed]") {
                        cases.entry(key.clone()).or_default().push(Outcome::Failed);
                        last_failed_key = Some(key);
                    } else if line.contains("[Pending]") || line.contains("[Skipped]") {
                        cases.entry(key).or_default().push(Outcome::Skipped);
                        last_failed_key = None;
                    }
                }
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("FAILED:").or_else(|| line.strip_prefix("PASSED:")) {
            let outcome = if line.starts_with("FAILED:") {
                Outcome::Failed
            } else {
                Outcome::Passed
            };
            let method = rest.split_whitespace().next().unwrap_or("");
            if method.starts_with("test_") {
                if let Some(key) = match_wanted_test(wanted, &current_script, method) {
                    cases.entry(key.clone()).or_default().push(outcome);
                    last_failed_key = (outcome == Outcome::Failed).then_some(key);
                }
            }
            continue;
        }
        if let Some(ref key) = last_failed_key {
            if line.starts_with("at ") || line.starts_with("Expected") || line.starts_with("FAILED") {
                let entry = details.entry(key.clone()).or_default();
                if !entry.is_empty() {
                    entry.push('\n');
                }
                entry.push_str(line);
            }
        }
    }

    if cases.is_empty() {
        return None;
    }
    let summaries = build_summaries(&cases, &details);
    Some((cases, details, summaries))
}

fn find_results_xml(dir: &Path) -> Option<PathBuf> {
    let direct = dir.join("results.xml");
    if direct.is_file() {
        return Some(direct);
    }
    let mut stack = vec![dir.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(entries) = fs::read_dir(cur) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case("results.xml") || n.ends_with(".xml"))
            {
                return Some(path);
            }
        }
    }
    None
}

fn run_canvas_godot_tests_with_bin(
    project: &Path,
    path: &str,
    revision: &str,
    names: &[String],
    approval: &ShellPermissionApproval,
    deadline: u64,
    canceled: &AtomicBool,
    bin_override: Option<&Path>,
) -> Result<Value, String> {
    if !digest_ok(revision)
        || !(1..=MAX_TEST_METHODS).contains(&names.len())
        || names.iter().collect::<HashSet<_>>().len() != names.len()
        || names.iter().any(|n| !valid_godot_test_name(n))
    {
        return Err(INVALID.into());
    }
    let (runner, godot_root_rel, _declared) = check_snapshot(project, path, revision, names)?;
    let command =
        godot_test_command(&runner, &godot_root_rel, names).ok_or_else(|| INVALID.to_string())?;
    if approval.command != command || approval.scope.as_deref() != Some("once") {
        return Err("CANVAS_EDITMODE_APPROVAL".into());
    }
    let lock = crate::get_workspace_write_lock().try_lock();
    PermissionGuard::from_workspace(project)
        .and_then(|g| g.validate_with_approval(&command, Some(approval)))
        .map_err(|_| "CANVAS_EDITMODE_DENIED")?;
    let _lock = lock.map_err(|_| "CANVAS_EDITMODE_BUSY")?;
    available_time(deadline, canceled, 180)?;

    let bin = match bin_override {
        Some(p) => p.to_path_buf(),
        None => resolve_godot_binary()?,
    };
    let temp = tempfile::tempdir().map_err(|_| REPORT)?;
    let mut files = BTreeSet::new();
    let mut methods = BTreeSet::new();
    for name in names {
        let (file, method) = name.split_once("::").ok_or(INVALID)?;
        files.insert(file);
        methods.insert(method);
    }
    let godot_abs = if godot_root_rel.is_empty() {
        project.to_path_buf()
    } else {
        project.join(&godot_root_rel)
    };
    let mut cmd = Command::new(&bin);
    cmd.current_dir(project).args(["--headless", "--path"]);
    cmd.arg(&godot_abs);

    let xml_target = temp.path().join("results.xml");
    match runner.as_str() {
        "GUT" => {
            let file_list: Vec<&str> = files.into_iter().collect();
            let method_list: Vec<&str> = methods.into_iter().collect();
            cmd.args([
                "-s",
                "addons/gut/gut_cmdln.gd",
                &format!("-gselect={}", file_list.join(",")),
                &format!("-gunit_test_name={}", method_list.join("|")),
                &format!("-gjunit_xml_file={}", xml_target.display()),
                "-gexit",
            ]);
        }
        "GdUnit4" => {
            cmd.args(["-s", "addons/gdUnit4/runtest.gd", "--continue", "-r"]);
            cmd.arg(temp.path());
            for f in files {
                cmd.arg("-a");
                cmd.arg(format!("res://{}", rel_to_godot_root(&godot_root_rel, f)));
            }
        }
        _ => return Err(INVALID.into()),
    }

    let (exit, stdout, _stderr) = run_command_bounded(cmd, deadline, canceled)?;
    if !matches!(exit, 0 | 1) {
        return Err(REPORT.into());
    }

    let wanted: HashSet<String> = names.iter().cloned().collect();
    let parsed = if let Some(xml_path) = find_results_xml(temp.path()) {
        fs::read(xml_path)
            .ok()
            .filter(|b| b.len() <= OUTPUT_LIMIT)
            .and_then(|bytes| parse_godot_junit_xml(&bytes, &wanted))
    } else {
        None
    }
    .or_else(|| {
        if runner == "GUT" {
            parse_gut_stdout(&stdout, &wanted)
        } else {
            None
        }
    })
    .ok_or(REPORT)?;

    let (cases, details, summaries) = parsed;
    if cases.len() != names.len() || names.iter().any(|n| !cases.contains_key(n)) {
        return Err(REPORT.into());
    }
    check_snapshot(project, path, revision, names)?;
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

#[doc(hidden)]
pub fn run_canvas_godot_tests(
    project: &Path,
    path: &str,
    revision: &str,
    names: &[String],
    approval: &ShellPermissionApproval,
    deadline: u64,
    canceled: &AtomicBool,
) -> Result<Value, String> {
    run_canvas_godot_tests_with_bin(
        project, path, revision, names, approval, deadline, canceled, None,
    )
}

#[tauri::command]
pub(crate) async fn canvas_run_godot_tests(
    workspace: String,
    path: String,
    revision: String,
    names: Vec<String>,
    permission_approval: ShellPermissionApproval,
    operation_id: String,
    deadline_at: u64,
) -> Result<Value, String> {
    if workspace.trim().is_empty() {
        return Err(NO_BIN.into());
    }
    let project = crate::canonicalize_workspace_dir(&workspace)?;
    let canceled = editor_cancellation(&operation_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let result = run_canvas_godot_tests(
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
    .map_err(|_| "CANVAS_GODOT_TESTS_TASK_FAILED".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn godot_command_is_deterministic_for_gut_and_gdunit4() {
        let names = vec![
            "tests/test_b.gd::test_two".to_owned(),
            "tests/test_a.gd::test_one".to_owned(),
        ];
        assert_eq!(
            godot_test_command("GUT", "", &names).as_deref(),
            Some("godot --headless --path . -s addons/gut/gut_cmdln.gd -gselect=tests/test_a.gd,tests/test_b.gd -gunit_test_name=test_one|test_two -gexit")
        );
        assert_eq!(
            godot_test_command(
                "GdUnit4",
                "game",
                &vec!["game/tests/test_player.gd::test_jump".to_owned()]
            )
            .as_deref(),
            Some("godot --headless --path game -s addons/gdUnit4/runtest.gd --continue -a res://tests/test_player.gd")
        );
        assert!(!valid_godot_test_name("tests/test_a.gd::helper"));
        assert!(!valid_godot_test_name("../escape.gd::test_x"));
    }

    #[test]
    fn parses_gut_and_gdunit4_junit_xml_with_failure_summaries() {
        let xml = br#"<?xml version="1.0"?>
<testsuites>
  <testsuite name="res://tests/test_player.gd" tests="2" failures="1">
    <testcase classname="res://tests/test_player.gd" name="test_pass" />
    <testcase classname="res://tests/test_player.gd" name="test_fail">
      <failure message="Expected 2 to equal 1">at test_player.gd:12
extra line 1
extra line 2
extra line 3</failure>
    </testcase>
  </testsuite>
</testsuites>"#;
        let wanted: HashSet<String> = [
            "tests/test_player.gd::test_pass".to_owned(),
            "tests/test_player.gd::test_fail".to_owned(),
        ]
        .into_iter()
        .collect();
        let (cases, details, summaries) = parse_godot_junit_xml(xml, &wanted).unwrap();
        assert_eq!(cases["tests/test_player.gd::test_pass"], vec![Outcome::Passed]);
        assert_eq!(cases["tests/test_player.gd::test_fail"], vec![Outcome::Failed]);
        assert!(details["tests/test_player.gd::test_fail"].contains("Expected 2 to equal 1"));
        let summary = &summaries["tests/test_player.gd::test_fail"];
        assert!(summary.len() <= 240);
        assert!(summary.lines().count() <= 3);
    }

    #[test]
    fn parses_gut_stdout_fallback() {
        let stdout = b"res://tests/test_math.gd\n* test_add [Passed]\n* test_sub [Failed]\nExpected 4 to equal 3\n";
        let wanted: HashSet<String> = [
            "tests/test_math.gd::test_add".to_owned(),
            "tests/test_math.gd::test_sub".to_owned(),
        ]
        .into_iter()
        .collect();
        let (cases, details, summaries) = parse_gut_stdout(stdout, &wanted).unwrap();
        assert_eq!(cases["tests/test_math.gd::test_add"], vec![Outcome::Passed]);
        assert_eq!(cases["tests/test_math.gd::test_sub"], vec![Outcome::Failed]);
        assert!(details["tests/test_math.gd::test_sub"].contains("Expected 4"));
        assert!(summaries["tests/test_math.gd::test_sub"].contains("Expected 4"));
    }

    #[cfg(unix)]
    #[test]
    fn runs_fake_godot_bin_and_enforces_approval_and_revision_checks() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("addons/gut")).unwrap();
        fs::create_dir_all(root.join("tests")).unwrap();
        fs::write(root.join("project.godot"), "[application]\nconfig/features=PackedStringArray(\"4.4\")\n").unwrap();
        fs::write(root.join("addons/gut/gut_cmdln.gd"), "extends SceneTree\n").unwrap();
        fs::write(
            root.join("tests/test_hero.gd"),
            "extends GutTest\nfunc test_ok() -> void:\n\tpass\nfunc test_bad() -> void:\n\tpass\n",
        )
        .unwrap();

        let fake_bin = root.join("fake-godot.sh");
        let script = r#"#!/bin/sh
xml=""
for arg in "$@"; do
  case "$arg" in
    -gjunit_xml_file=*) xml="${arg#-gjunit_xml_file=}" ;;
  esac
done
cat > "$xml" << 'EOF'
<?xml version="1.0"?>
<testsuite name="res://tests/test_hero.gd" tests="2" failures="1">
  <testcase classname="res://tests/test_hero.gd" name="test_ok" />
  <testcase classname="res://tests/test_hero.gd" name="test_bad">
    <failure message="Hero HP mismatch">Expected 100, got 50</failure>
  </testcase>
</testsuite>
EOF
exit 1
"#;
        fs::write(&fake_bin, script).unwrap();
        fs::set_permissions(&fake_bin, fs::Permissions::from_mode(0o755)).unwrap();

        let snap = scan_canvas_structure_with_domain(&root, "", Some(StructureDomain::Gdscript)).unwrap();
        assert_eq!(snap.editor.as_deref(), Some("GUT · Godot 4.4"));
        let names = vec![
            "tests/test_hero.gd::test_bad".to_owned(),
            "tests/test_hero.gd::test_ok".to_owned(),
        ];
        let cmd = godot_test_command("GUT", "", &names).unwrap();
        let bad_approval: ShellPermissionApproval = serde_json::from_value(json!({
            "command": "wrong",
            "scope": "once",
            "approvedAtMs": 1
        }))
        .unwrap();
        let good_approval: ShellPermissionApproval = serde_json::from_value(json!({
            "command": cmd,
            "scope": "once",
            "approvedAtMs": 1
        }))
        .unwrap();
        let deadline = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64
            + 30_000;
        let cancel = AtomicBool::new(false);

        assert_eq!(
            run_canvas_godot_tests_with_bin(&root, "", &"0".repeat(64), &names, &good_approval, deadline, &cancel, Some(&fake_bin)).unwrap_err(),
            STALE
        );
        assert_eq!(
            run_canvas_godot_tests_with_bin(&root, "", &snap.revision, &names, &bad_approval, deadline, &cancel, Some(&fake_bin)).unwrap_err(),
            "CANVAS_EDITMODE_APPROVAL"
        );
        let run = run_canvas_godot_tests_with_bin(&root, "", &snap.revision, &names, &good_approval, deadline, &cancel, Some(&fake_bin)).unwrap();
        assert_eq!(run["report"]["cases"]["tests/test_hero.gd::test_ok"], json!(["passed"]));
        assert_eq!(run["report"]["cases"]["tests/test_hero.gd::test_bad"], json!(["failed"]));
        assert!(run["report"]["summaries"]["tests/test_hero.gd::test_bad"]
            .as_str()
            .unwrap()
            .contains("Hero HP mismatch"));
    }
}
