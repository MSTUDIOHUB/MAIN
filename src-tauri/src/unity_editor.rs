//! MAIN-owned Unity authoring and verification against an exact project.
#[path = "unity_batch_compile.rs"]
mod batch_compile;
#[path = "unity_dotnet_compile.rs"]
mod dotnet_compile;
#[path = "unity_shader_includes.rs"]
mod shader_includes;
pub(crate) use shader_includes::check_shader_includes;
pub(crate) use shader_includes::installed_package;
#[path = "unity_shader_import.rs"]
mod shader_import;
#[path = "unity_playmode_evidence.rs"]
mod playmode_evidence;
pub(crate) use playmode_evidence::{test_declaration, TestDeclaration};
#[path = "unity_canvas_editmode.rs"]
pub(crate) mod canvas_editmode;
#[path = "unity_game_view.rs"]
mod game_view;
pub use game_view::run_unity_game_view_capture;
#[path = "unity_cli_catalog.rs"]
mod cli_catalog;
pub use cli_catalog::run_unity_cli_catalog;
#[cfg(test)]
use shader_import::connected_shader_import_result;
use shader_import::import_shaders_connected;

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

type EditorCancellation = Arc<AtomicBool>;
pub(crate) fn editor_cancellations() -> &'static Mutex<HashMap<String, (Instant, EditorCancellation)>> {
    static CANCELLATIONS: OnceLock<Mutex<HashMap<String, (Instant, EditorCancellation)>>> =
        OnceLock::new();
    CANCELLATIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn editor_cancellation(operation_id: &str) -> Result<EditorCancellation, String> {
    if operation_id.len() != 36
        || !operation_id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
    {
        return Err("UNITY_INVALID_OPERATION_ID".to_string());
    }
    let mut active = editor_cancellations()
        .lock()
        .map_err(|_| "Unity cancellation registry unavailable")?;
    active.retain(|_, (started, _)| started.elapsed() < Duration::from_secs(600));
    Ok(active
        .entry(operation_id.to_owned())
        .or_insert_with(|| (Instant::now(), Arc::new(AtomicBool::new(false))))
        .1
        .clone())
}

#[tauri::command]
pub fn cancel_unity_editor_operation(operation_id: String) -> Result<(), String> {
    editor_cancellation(&operation_id)?.store(true, Ordering::Release);
    Ok(())
}

pub(crate) fn available_time(deadline_at: u64, canceled: &AtomicBool, cap: u64) -> Result<Duration, String> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    if canceled.load(Ordering::Acquire) {
        return Err("UNITY_OPERATION_CANCELED: no new Editor action was dispatched".to_string());
    }
    if now >= deadline_at {
        return Err("UNITY_OPERATION_TIMEOUT: the Editor operation exceeded its deadline".to_string());
    }
    Ok(Duration::from_millis((deadline_at - now).min(cap * 1_000)))
}

use quick_xml::{
    events::{BytesStart, Event},
    Reader,
};
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::State;

use crate::{
    apply_process_terminal_env, capture_command_output_with_cancel, get_workspace_write_lock,
    isolate_process_group, resolve_workspace_root,
    trusted_execution::{resolve_workspace_path, TrustedShellInspection, WorkspacePathMode},
    TerminalCommandOutput, WorkspaceState,
};

use crate::mcp::stdio::StdioMcpClient;

pub(crate) struct BatchReportExpectation {
    path: PathBuf,
    before: Option<SystemTime>,
    started: SystemTime,
    filter: Vec<(bool, Regex)>,
}

fn exact_argument<'a>(args: &[&'a str], flag: &str) -> Option<Option<&'a str>> {
    let mut result = None;
    for (index, arg) in args.iter().enumerate() {
        let (name, inline) = arg
            .split_once('=')
            .map_or((*arg, None), |(name, value)| (name, Some(value)));
        if !name.eq_ignore_ascii_case(flag) {
            continue;
        }
        if result.is_some() {
            return None;
        }
        let value = inline.or_else(|| args.get(index + 1).copied())?;
        if value.is_empty() || value.starts_with('-') {
            return None;
        }
        result = Some(value);
    }
    Some(result)
}

fn nunit_filter(value: &str) -> Option<Vec<(bool, Regex)>> {
    value
        .split(';')
        .filter(|part| !part.is_empty())
        .map(|part| {
            let negated = part.starts_with('!');
            Regex::new(part.strip_prefix('!').unwrap_or(part))
                .ok()
                .map(|regex| (negated, regex))
        })
        .collect()
}

pub(crate) fn batch_report_expectations(
    project: &Path,
    working_directory: &Path,
    inspection: &TrustedShellInspection,
) -> Vec<Option<BatchReportExpectation>> {
    inspection
        .segments
        .iter()
        .filter_map(|segment| {
            let mut words = segment.words.iter().map(String::as_str).peekable();
            while words
                .peek()
                .is_some_and(|word| matches!(*word, "command" | "env") || word.contains('='))
            {
                words.next();
            }
            let executable = words.next()?.rsplit(['/', '\\']).next()?;
            if !["unity", "unity.exe", "tuanjie", "tuanjie.exe"]
                .iter()
                .any(|name| executable.eq_ignore_ascii_case(name))
            {
                return None;
            }
            let args = words.collect::<Vec<_>>();
            if args
                .iter()
                .any(|arg| matches!(*arg, "--help" | "-h" | "--version"))
            {
                return None;
            }
            let cli_test = args.first() == Some(&"test");
            let editor_test = args.iter().any(|arg| arg.eq_ignore_ascii_case("-runTests"))
                && args
                    .iter()
                    .any(|arg| arg.eq_ignore_ascii_case("-batchmode"));
            if !cli_test && !editor_test {
                return None;
            }
            let expectation = (|| {
                let selected_project = if cli_test {
                    args.get(1).copied()
                } else {
                    exact_argument(&args, "-projectPath")?
                }?;
                if selected_project.starts_with('-')
                    || fs::canonicalize(working_directory.join(selected_project))
                        .ok()
                        .as_deref()
                        != Some(project)
                {
                    return None;
                }
                let flag = if cli_test { "--output" } else { "-testResults" };
                let output =
                    exact_argument(&args, flag)?.or(cli_test.then_some("test-results.xml"))?;
                let filter_flag = if cli_test { "--filter" } else { "-testFilter" };
                let filter = nunit_filter(exact_argument(&args, filter_flag)?.unwrap_or(""))?;
                let path = working_directory.join(output);
                let trusted =
                    resolve_workspace_path(project, &path, WorkspacePathMode::AllowMissing).ok()?;
                if trusted.path() != path
                    || path.extension().and_then(|ext| ext.to_str()) != Some("xml")
                {
                    return None;
                }
                let before = match fs::symlink_metadata(&path) {
                    Ok(metadata) if metadata.is_file() => Some(metadata.modified().ok()?),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                    _ => return None,
                };
                Some(BatchReportExpectation {
                    path,
                    before,
                    started: SystemTime::now(),
                    filter,
                })
            })();
            Some(expectation)
        })
        .collect()
}

pub(crate) fn verify_batch_reports(
    project: &Path,
    checks: Vec<Option<BatchReportExpectation>>,
) -> Option<Value> {
    if checks.is_empty() {
        return None;
    }
    let mut paths = HashSet::new();
    if checks
        .iter()
        .flatten()
        .any(|check| !paths.insert(&check.path))
    {
        return Some(json!([{ "status": "ambiguous_report_path" }]));
    }
    let reports: Vec<_> = checks.into_iter().map(|expectation| {
        let Some(check) = expectation else { return json!({ "status": "report_path_unavailable" }); };
        let relative = check.path.strip_prefix(project).ok();
        let report = (|| {
            let path = resolve_workspace_path(project, &check.path, WorkspacePathMode::Existing).ok()?;
            if path.path() != check.path {
                return None;
            }
            let metadata = fs::symlink_metadata(path.path()).ok()?;
            let modified = metadata.modified().ok()?;
            if !metadata.is_file() || check.before.is_some_and(|before| modified <= before) ||
                modified + Duration::from_secs(1) < check.started {
                return None;
            }
            const MAX_REPORT_BYTES: u64 = 4 * 1024 * 1024;
            let mut bytes = Vec::new();
            fs::File::open(path.path()).ok()?.take(MAX_REPORT_BYTES + 1).read_to_end(&mut bytes).ok()?;
            if bytes.len() as u64 > MAX_REPORT_BYTES {
                return None;
            }
            parse_nunit_pass(&bytes, &check.filter)
        })();
        match report {
            Some(passed) => json!({ "status": "verified", "path": relative, "passed": passed }),
            None => json!({ "status": "fresh_nonempty_passing_report_unavailable", "path": relative }),
        }
    }).collect();
    Some(json!(reports))
}

fn attribute(start: &BytesStart<'_>, key: &[u8]) -> Option<String> {
    start
        .try_get_attribute(key)
        .ok()
        .flatten()?
        .unescape_value()
        .ok()
        .map(|value| value.into_owned())
}

fn parse_nunit_pass(xml: &[u8], filter: &[(bool, Regex)]) -> Option<usize> {
    parse_nunit_passing_cases(xml, filter).map(|names| names.len())
}

fn parse_nunit_passing_cases(xml: &[u8], filter: &[(bool, Regex)]) -> Option<Vec<String>> {
    let mut reader = Reader::from_reader(xml);
    reader.config_mut().expand_empty_elements = true;
    let mut total = None;
    let mut passed = BTreeSet::new();
    let mut depth = 0usize;
    let mut root_closed = false;
    loop {
        match reader.read_event().ok()? {
            Event::DocType(_) => return None,
            Event::Start(start) if depth == 0 => {
                if total.is_some()
                    || start.name().as_ref() != b"test-run"
                    || attribute(&start, b"result").as_deref() != Some("Passed")
                    || [b"failed".as_slice(), b"skipped", b"inconclusive"]
                        .iter()
                        .any(|key| attribute(&start, key).as_deref() != Some("0"))
                {
                    return None;
                }
                let expected: usize = attribute(&start, b"total")?.parse().ok()?;
                if expected == 0 || attribute(&start, b"passed")?.parse::<usize>().ok()? != expected
                {
                    return None;
                }
                total = Some(expected);
                depth = 1;
            }
            Event::Start(start) if start.name().as_ref() == b"test-case" => {
                let name = attribute(&start, b"fullname")?;
                let needs_include = filter.iter().any(|(negated, _)| !negated);
                if attribute(&start, b"result").as_deref() != Some("Passed")
                    || name.is_empty()
                    || (needs_include
                        && !filter
                            .iter()
                            .any(|(negated, pattern)| !negated && pattern.is_match(&name)))
                    || filter
                        .iter()
                        .any(|(negated, pattern)| *negated && pattern.is_match(&name))
                {
                    return None;
                }
                if !passed.insert(name) {
                    return None;
                }
                depth += 1;
            }
            Event::Start(_) => depth += 1,
            Event::End(_) => {
                depth = depth.checked_sub(1)?;
                root_closed |= depth == 0;
            }
            Event::Eof => {
                return (root_closed && depth == 0 && total == Some(passed.len()))
                    .then(|| passed.into_iter().collect())
            }
            _ => {}
        }
    }
}

fn nunit_report_summary(xml: &[u8]) -> Option<(usize, String)> {
    let mut reader = Reader::from_reader(xml);
    reader.config_mut().expand_empty_elements = true;
    let mut counts = None;
    let mut total = None;
    let mut failures = Vec::new();
    loop {
        match reader.read_event().ok()? {
            Event::DocType(_) => return None,
            Event::Start(start) if start.name().as_ref() == b"test-run" && counts.is_none() => {
                let count = |name| attribute(&start, name)?.parse::<usize>().ok();
                total = count(b"total");
                counts = Some(format!(
                    "PlayMode: {} total, {} passed, {} failed, {} skipped.",
                    total?,
                    count(b"passed")?,
                    count(b"failed")?,
                    count(b"skipped")?
                ));
            }
            Event::Start(start) if start.name().as_ref() == b"test-case" && failures.len() < 8 => {
                if let Some(result @ ("Failed" | "Skipped" | "Inconclusive")) =
                    attribute(&start, b"result").as_deref()
                {
                    if let Some(name) = attribute(&start, b"fullname") {
                        failures.push(format!(
                            "{result}: {}",
                            name.chars().take(240).collect::<String>()
                        ));
                    }
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    Some((total?,
        std::iter::once(counts?)
            .chain(failures)
            .collect::<Vec<_>>()
            .join("\n"),
    ))
}

fn asset_path<'a>(value: &'a str, extension: &str) -> Result<&'a str, String> {
    let path = Path::new(value);
    if !value.starts_with("Assets/")
        || value.contains('\\')
        || value.contains(':')
        || value.chars().any(char::is_control)
        || value
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
        || path.extension().and_then(|part| part.to_str()) != Some(extension)
    {
        return Err(format!(
            "UNITY_INVALID_ASSET_PATH: expected a workspace-relative Assets/*.{} path",
            extension
        ));
    }
    Ok(value)
}

fn project_argument(project: &Path) -> String {
    let text = project.to_string_lossy();
    if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned()
}

fn reports_exact_project(project: &Path, envelope: &Value) -> bool {
    envelope
        .pointer("/data/target/projectPath")
        .and_then(Value::as_str)
        .and_then(|path| fs::canonicalize(path).ok())
        .as_deref()
        == Some(project)
}

// Newer Pipeline versions stream the Editor result without routing metadata.
// Use that form only for a native command pinned to the project and Editor PID.
fn playmode_command_result<'a>(project: &Path, expected_pid: u64, output: &'a Value, pid_pinned: bool) -> Option<&'a Value> {
    if output.get("data").is_some() {
        let target = output.pointer("/data/target")?;
        let pid = target.get("pid").or_else(|| target.get("processId"));
        return (output["success"] == true && reports_exact_project(project, output) &&
            pid.is_none_or(|pid| pid.as_u64() == Some(expected_pid)))
            .then(|| output.pointer("/data/result")).flatten();
    }
    if !pid_pinned || !output.is_object() || output.get("target").is_some() ||
        output.get("projectPath").is_some() || output.get("success").is_some_and(|success| success != true) {
        return None;
    }
    Some(output)
}

fn run_cli_result(
    project: &Path,
    label: &str,
    args: &[&str],
    timeout: Duration,
    canceled: Option<&AtomicBool>,
) -> Result<(i32, Value), String> {
    let command = unity_cli_command(project, args)?;
    let output = capture_command_output_with_cancel(command, label, None, timeout, canceled);
    if canceled.is_some_and(|flag| flag.load(Ordering::Acquire)) {
        return Err(format!("UNITY_OPERATION_CANCELED: {label} was interrupted."));
    }
    let output = output.map_err(|error| format!("UNITY_CLI_UNAVAILABLE: {label}: {error}"))?;
    if output.timed_out {
        return Err(format!("UNITY_COMMAND_TIMEOUT: {label}"));
    }
    if output.stdout_truncated {
        return Err(format!("UNITY_COMMAND_RESULT_UNAVAILABLE: {label} was truncated"));
    }
    let envelope = serde_json::from_str::<Value>(&output.stdout).map_err(|_| {
        format!(
            "UNITY_COMMAND_RESULT_UNAVAILABLE: {label} (exit {})",
            output.exit_code
        )
    })?;
    Ok((output.exit_code, envelope))
}

pub(crate) fn resolve_unity_cli(workspace: Option<&Path>) -> Result<PathBuf, String> {
    let mut command = Command::new("unity");
    apply_process_terminal_env(&mut command);
    command
        .get_envs()
        .find_map(|(name, value)| (name == "PATH").then_some(value).flatten())
        .and_then(|path| {
            std::env::split_paths(path)
                .filter(|dir| dir.is_absolute())
                .find_map(|dir| {
                    let path = dir.join(if cfg!(windows) { "unity.exe" } else { "unity" });
                    let path = fs::canonicalize(path).ok()?;
                    (path.is_file() && workspace.is_none_or(|root| !path.starts_with(root)))
                        .then_some(path)
                })
        })
        .ok_or_else(|| "UNITY_CLI_UNAVAILABLE: install Unity CLI on the login PATH".to_string())
}

fn unity_cli_command(project: &Path, args: &[&str]) -> Result<Command, String> {
    let executable = resolve_unity_cli(Some(project))?;
    Ok(unity_cli_process(&executable, project, args))
}

pub(crate) fn unity_cli_process(executable: &Path, working_dir: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(executable);
    apply_process_terminal_env(&mut command);
    let forward = args
        .iter()
        .position(|arg| *arg == "--")
        .unwrap_or(args.len());
    command
        .current_dir(working_dir)
        .args(&args[..forward])
        .args(["--format", "json", "--non-interactive", "--no-pager"])
        .args(&args[forward..])
        .env("UNITY_NO_UPDATE_CHECK", "1");
    isolate_process_group(&mut command);
    command
}

pub(crate) fn parse_unity_cli_version(output: &str) -> Option<semver::Version> {
    let envelope = serde_json::from_str::<Value>(output).ok();
    let version = envelope
        .as_ref()
        .and_then(|result| result.pointer("/data/version")?.as_str())
        .unwrap_or_else(|| output.trim());
    (version.len() <= 96).then(|| version.parse().ok()).flatten()
}

fn unsupported_unity_mcp_cli_version(output: &str) -> Option<String> {
    let version = parse_unity_cli_version(output)?;
    version
        .cmp_precedence(&semver::Version::new(1, 0, 0))
        .is_lt()
        .then(|| version.to_string())
}

#[derive(Clone, Copy)]
enum EditorRoute {
    Connected { pid: u64 },
    Closed,
}

struct ProjectEditor {
    version: String,
    tuanjie_version: Option<String>,
}

impl ProjectEditor {
    fn read_unity6(project: &Path, expected_version: &str) -> Result<Option<Self>, String> {
        Ok(Self::read(project)?.filter(|editor| {
            editor.tuanjie_version.is_none()
                && editor.version.starts_with("6000.")
                && editor.version == expected_version
        }))
    }

    fn name(&self) -> &'static str {
        if self.tuanjie_version.is_some() {
            "Tuanjie"
        } else {
            "Unity"
        }
    }

    fn read(project: &Path) -> Result<Option<Self>, String> {
        let version_path = project.join("ProjectSettings/ProjectVersion.txt");
        match fs::symlink_metadata(&version_path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            _ => {}
        }
        let trusted = resolve_workspace_path(project, &version_path, WorkspacePathMode::Existing)
            .map_err(|_| "UNITY_PROJECT_VERSION_UNAVAILABLE".to_string())?;
        if trusted.path() != version_path {
            return Err(
                "UNITY_PROJECT_VERSION_UNAVAILABLE: project version must belong to this workspace"
                    .to_string(),
            );
        }
        let file = super::open_regular_workspace_file("ProjectSettings/ProjectVersion.txt", project)
            .map_err(|_| "UNITY_PROJECT_VERSION_UNAVAILABLE".to_string())?;
        let mut text = String::new();
        file.take(4096)
            .read_to_string(&mut text)
            .map_err(|_| "UNITY_PROJECT_VERSION_UNAVAILABLE".to_string())?;
        Self::parse(&text).map(Some)
    }

    fn parse(text: &str) -> Result<Self, String> {
        let field = |key: &str| {
            text.lines()
                .filter_map(|line| line.split_once(':'))
                .find_map(|(name, value)| (name.trim() == key).then(|| value.trim().to_owned()))
        };
        let valid_version = |value: &String| {
            value.len() <= 64
                && value.as_bytes().first().is_some_and(u8::is_ascii_digit)
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-')
        };
        let version = field("m_EditorVersion")
            .filter(valid_version)
            .ok_or_else(|| "UNITY_PROJECT_VERSION_INVALID".to_string())?;
        let tuanjie_version = field("m_TuanjieEditorVersion");
        if tuanjie_version
            .as_ref()
            .is_some_and(|version| !valid_version(version))
        {
            return Err("UNITY_PROJECT_VERSION_INVALID".to_string());
        }
        Ok(Self {
            version,
            tuanjie_version,
        })
    }

    fn matches_binary_version(&self, version: &str) -> bool {
        version == self.version
            || version
                .strip_prefix(&self.version)
                .is_some_and(|suffix| suffix.starts_with(".git."))
    }
}

/// Batch compilation errors can leave the lock file behind. Only an active
/// handle prevents batch mode; an inconclusive probe never authorizes it.
fn project_editor_closed(
    project: &Path,
    editor: &ProjectEditor,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> bool {
    let expected = if editor.tuanjie_version.is_some() {
        "TuanjieLockfile"
    } else {
        "UnityLockfile"
    };
    let other = if expected == "UnityLockfile" {
        "TuanjieLockfile"
    } else {
        "UnityLockfile"
    };
    [expected, other].iter().all(|name| {
        let lock = project.join("Temp").join(name);
        match fs::symlink_metadata(&lock) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
            Ok(metadata) if metadata.is_file() => {
                editor_lock_inactive(&lock, deadline_at, canceled)
            }
            _ => false,
        }
    })
}

fn editor_lock_inactive(lock: &Path, deadline_at: u64, canceled: &AtomicBool) -> bool {
    if fs::canonicalize(lock).ok().as_deref() != Some(lock) {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        return available_time(deadline_at, canceled, 1).is_ok()
            && fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(lock)
                .is_ok();
    }
    #[cfg(not(windows))]
    {
        let Ok(timeout) = available_time(deadline_at, canceled, 3) else {
            return false;
        };
        let mut probe = if cfg!(target_os = "macos") {
            let mut lsof = Command::new("/usr/sbin/lsof");
            lsof.args(["-n", "-P", "-t", "--"]);
            lsof
        } else {
            let mut fuser = Command::new("/usr/bin/fuser");
            fuser.args(["-s", "--"]);
            fuser
        };
        probe.arg(lock);
        isolate_process_group(&mut probe);
        capture_command_output_with_cancel(
            probe,
            "Editor project lock",
            None,
            timeout,
            Some(canceled),
        )
        .is_ok_and(|output| {
            output.exit_code == 1
                && !output.timed_out
                && output.stdout.trim().is_empty()
                && output.stderr.trim().is_empty()
        })
    }
}

fn editor_route(
    project: &Path,
    editor: &ProjectEditor,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<EditorRoute, String> {
    editor_route_with_readiness(project, project, editor, deadline_at, canceled, false)
}

fn editor_route_with_readiness(
    workspace: &Path,
    project: &Path,
    editor: &ProjectEditor,
    deadline_at: u64,
    canceled: &AtomicBool,
    wait_for_csharp: bool,
) -> Result<EditorRoute, String> {
    // A locked project cannot be started in batch mode. Discover only its
    // connected Editor, without collecting process arguments or credentials.
    if project_editor_closed(project, editor, deadline_at, canceled) {
        return Ok(EditorRoute::Closed);
    }
    let (exit, status) = unity_editor_status(project, deadline_at, canceled)?;
    if let Some(pid) = successful_editor_pid(project, editor, exit, &status) {
        return Ok(EditorRoute::Connected { pid });
    }
    if wait_for_csharp
        && editor.tuanjie_version.is_none()
        && editor.version.starts_with("6000.")
        && unity_status_is_starting(&status)
    {
        let pending_pid = match exact_editor_instance(project, editor, &status) {
            Some(pid) => Some(pid),
            None => running_editor_inventory(workspace, project, deadline_at, canceled)?
                .and_then(|listing| exact_editor_instance(project, editor, &listing)),
        };
        if let Some(pid) = pending_pid {
            if wait_for_ready_editor(workspace, project, editor, pid, deadline_at, canceled)? {
                return Ok(EditorRoute::Connected { pid });
            }
        }
    }
    Err(format!("UNITY_EDITOR_UNREACHABLE: {} {} has a project lock but its connector is unavailable. Wait for the exact Editor to become ready or close it to use batch mode.",
        editor.name(), editor.version))
}

fn unity_editor_status(
    project: &Path,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<(i32, Value), String> {
    let project_path = project_argument(project);
    run_cli_result(
        project,
        "unity status",
        &["status", "--project-path", &project_path],
        available_time(deadline_at, canceled, 8)?,
        Some(canceled),
    )
}

fn connected_editor_pid(
    project: &Path,
    editor: &ProjectEditor,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<Option<u64>, String> {
    let (exit, status) = unity_editor_status(project, deadline_at, canceled)?;
    Ok(successful_editor_pid(project, editor, exit, &status))
}

fn successful_editor_pid(
    project: &Path,
    editor: &ProjectEditor,
    exit: i32,
    status: &Value,
) -> Option<u64> {
    (exit == 0 && status["success"] == true)
        .then(|| exact_editor_instance(project, editor, status))
        .flatten()
}

fn unity_status_is_starting(status: &Value) -> bool {
    status["success"] == false && status["errors"].as_array().is_some_and(|errors| {
        errors.len() == 1 && matches!(errors[0]["code"].as_str(),
            Some("STATUS_NOT_READY" | "STATUS_PIPELINE_LOAD_PENDING"))
    })
}

fn wait_for_ready_editor(
    workspace: &Path,
    project: &Path,
    editor: &ProjectEditor,
    expected_pid: u64,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<bool, String> {
    inspect_editor_check_permission_in_roots(workspace, project, "unity status --until-ready")?;
    let timeout = available_time(deadline_at, canceled, 20)?;
    let seconds = timeout.as_secs().saturating_sub(2);
    if seconds == 0 {
        return Ok(false);
    }
    let result = run_cli_result(
        project,
        "unity status --until-ready",
        &[
            "status", "--project-path", &project_argument(project),
            "--until-ready", "--timeout", &seconds.to_string(),
        ],
        timeout,
        Some(canceled),
    );
    available_time(deadline_at, canceled, 1)?;
    Ok(result.ok().and_then(|(exit, status)| successful_editor_pid(project, editor, exit, &status)) == Some(expected_pid))
}

fn exact_editor_instance(project: &Path, editor: &ProjectEditor, status: &Value) -> Option<u64> {
    exact_editor_record(project, editor, status).map(|(_, pid)| pid)
}

fn exact_editor_record<'a>(project: &Path, editor: &ProjectEditor, status: &'a Value) -> Option<(&'a Value, u64)> {
    let mut matching = status
        .pointer("/data/instances")?
        .as_array()?
        .iter()
        .filter(|instance| {
            instance
                .get("projectPath")
                .or_else(|| instance.get("project"))
                .and_then(Value::as_str)
                .and_then(|path| fs::canonicalize(path).ok())
                .as_deref()
                == Some(project)
                && instance
                    .get("editorVersion")
                    .or_else(|| instance.get("version"))
                    .and_then(Value::as_str)
                    .is_some_and(|version| {
                        editor.matches_binary_version(version)
                            || editor.tuanjie_version.as_deref() == Some(version)
                    })
        });
    let instance = matching.next()?;
    if matching.next().is_some() {
        return None;
    }
    let pid = instance
        .get("pid")
        .or_else(|| instance.get("processId"))?
        .as_u64()
        .filter(|pid| *pid > 0)?;
    Some((instance, pid))
}

fn pipeline_package_installed(project: &Path, editor: &ProjectEditor, listing: &Value) -> Option<bool> {
    if listing["success"] != true {
        return None;
    }
    exact_editor_record(project, editor, listing)?.0["hasPipeline"].as_bool()
}

fn running_editor_inventory(
    workspace: &Path,
    project: &Path,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<Option<Value>, String> {
    if inspect_editor_check_permission_in_roots(workspace, project, "unity editors running").is_err() {
        return Ok(None);
    }
    // The running list includes Editors without Pipeline and doesn't check for registry updates.
    let result = run_cli_result(
        project,
        "unity editors running",
        &["editors", "running"],
        available_time(deadline_at, canceled, 3)?,
        Some(canceled),
    );
    available_time(deadline_at, canceled, 1)?;
    Ok(result.ok().filter(|(exit, listing)| *exit == 0 && listing["success"] == true).map(|(_, listing)| listing))
}

fn editor_connection_issue(
    project: &Path,
    editor: &ProjectEditor,
    status: &Value,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<&'static str, String> {
    if unity_status_is_starting(status) {
        return Ok("EDITOR_STARTING");
    }
    let installed = running_editor_inventory(project, project, deadline_at, canceled)?
        .and_then(|listing| pipeline_package_installed(project, editor, &listing));
    Ok(match installed {
        Some(false) => "PIPELINE_MISSING",
        Some(true) => "PIPELINE_UNAVAILABLE",
        None => "EDITOR_UNAVAILABLE",
    })
}

const UNITY_CONSOLE_LIMIT: usize = 100;

fn cli_console_result(envelope: &Value) -> Option<Value> {
    if envelope.pointer("/data/command")?.as_str()? != "console get" {
        return None;
    }
    console_snapshot_result(envelope.pointer("/data/result")?)
}

fn console_snapshot_result(result: &Value) -> Option<Value> {
    let entries = result.get("entries")?.as_array()?;
    let mut counts = [0, 0];
    let items: Vec<Value> = entries
        .iter()
        .take(UNITY_CONSOLE_LIMIT)
        .map(|entry| {
            let kind = match entry.get("level")?.as_str()? {
                "error" => {
                    counts[0] += 1;
                    entry
                        .get("logType")
                        .and_then(Value::as_str)
                        .unwrap_or("Error")
                }
                "warn" => {
                    counts[1] += 1;
                    "Warning"
                }
                _ => return None,
            };
            let message = entry
                .get("message")?
                .as_str()?
                .chars()
                .take(2_000)
                .collect::<String>();
            let stack = entry
                .get("stackTrace")
                .and_then(Value::as_str)
                .unwrap_or("");
            Some(json!({ "type": kind, "message": message, "seq": entry.get("seq").and_then(Value::as_u64),
                "stackTrace": stack.chars().take(1_000).collect::<String>() }))
        })
        .collect::<Option<_>>()?;
    let error_count = result.pointer("/counts/error").and_then(Value::as_u64);
    let warning_count = result.pointer("/counts/warn").and_then(Value::as_u64);
    let ground_truth = result.get("groundTruth").unwrap_or(&Value::Null);
    // Capture coverage says how much of the retained buffer we returned.
    // The separately sampled Editor counters do not identify its live rows.
    let retained_window_complete = entries.len() == items.len()
        && result.get("dropped").and_then(Value::as_bool) == Some(false)
        && result.get("reset").and_then(Value::as_bool) == Some(false)
        && error_count == Some(counts[0])
        && warning_count == Some(counts[1]);
    Some(
        json!({ "success": true, "data": { "items": items, "cursor": 0,
        "total": error_count.zip(warning_count).map(|(errors, warnings)| errors.saturating_add(warnings)),
        "truncated": !retained_window_complete, "groundTruth": ground_truth,
        "consoleEvidence": {
            "rowSource": "retained",
            "retainedWindowComplete": retained_window_complete,
            "retainedErrors": error_count,
            "retainedWarnings": warning_count,
            "session": result.get("session").and_then(Value::as_str).filter(|value| value.len() <= 80),
            "cursor": result.get("cursor").and_then(Value::as_u64)
        } } }),
    )
}

pub fn run_unity_cli_console(
    project: &Path,
    editor_version: &str,
    expected_pid: Option<u64>,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<Value, String> {
    let editor = ProjectEditor::read(project)?
        .filter(|editor| editor.version == editor_version)
        .ok_or("UNITY_CONSOLE_SCOPE_MISMATCH: this project's Editor version changed.")?;
    inspect_editor_check_permission(project, "unity status")?;
    inspect_editor_check_permission(project, "unity command console get")?;
    let pid = connected_editor_pid(project, &editor, deadline_at, canceled)?
        .filter(|pid| expected_pid.is_none_or(|expected| expected == *pid))
        .ok_or("UNITY_CONSOLE_EDITOR_UNAVAILABLE: the exact Editor is not connected.")?;
    let project_path = project_argument(project);
    let pid_arg = pid.to_string();
    let mut args = if expected_pid.is_some() {
        vec!["command", "console", "get"]
    } else {
        vec!["command", "--query", "^console get$"]
    };
    args.extend([
        "--project-path",
        &project_path,
        "--pid",
        &pid_arg,
        "--caller",
        "plugin",
        "--skill",
        "unity-cli",
    ]);
    let limit = UNITY_CONSOLE_LIMIT.to_string();
    if expected_pid.is_some() {
        args.extend(["--", "--level", "warn", "--tail", &limit]);
    }
    let (exit, envelope) = run_cli_result(
        project,
        "Unity Console",
        &args,
        available_time(deadline_at, canceled, 5)?,
        Some(canceled),
    )?;
    // Newer Editors stream the JSON result directly. The command is already
    // scoped by the project and the PID verified through Unity CLI status.
    if exit == 0 && expected_pid.is_some() && envelope.get("success").is_none() {
        return console_snapshot_result(&envelope)
            .ok_or_else(|| "UNITY_CONSOLE_RESULT_INVALID: missing Console entries.".into());
    }
    if exit != 0
        || envelope.get("success") != Some(&Value::Bool(true))
        || !reports_exact_project(project, &envelope)
    {
        return Err(
            "UNITY_CONSOLE_UNAVAILABLE: the exact Editor did not return a Console result.".into(),
        );
    }
    if expected_pid.is_some() {
        return cli_console_result(&envelope)
            .ok_or_else(|| "UNITY_CONSOLE_RESULT_INVALID: missing Console entries.".into());
    }
    let available = envelope
        .pointer("/data/search/matches")
        .and_then(Value::as_array)
        .is_some_and(|matches| {
            matches.iter().any(|command| {
                command.get("kind").and_then(Value::as_str) == Some("pipeline")
                    && command.get("path").and_then(Value::as_str) == Some("console get")
            })
        });
    if !available {
        return Err(
            "UNITY_CONSOLE_UNAVAILABLE: the installed Pipeline does not expose console get.".into(),
        );
    }
    Ok(json!({"editorPid": pid, "editorVersion": editor.version}))
}

/// Start a scoped stdio exchange. Each request owns its process so a failed or
/// canceled invocation cannot leave a shared Editor selection behind.
pub async fn run_unity_official_mcp(
    project: PathBuf,
    editor_version: String,
    expected_pid: Option<u64>,
    call: Option<Value>,
    console_observation: bool,
    deadline_at: u64,
    canceled: Arc<AtomicBool>,
) -> Result<Value, String> {
    let cancel_prepare = canceled.clone();
    let discovery = call.is_none();
    let (command, pid) = tauri::async_runtime::spawn_blocking(move || {
        let editor = ProjectEditor::read_unity6(&project, &editor_version)?
            .ok_or("UNITY_OFFICIAL_MCP_PROJECT_MISMATCH")?;
        inspect_editor_check_permission(&project, "unity mcp")?;
        if discovery {
            let version_command = unity_cli_command(&project, &["--version"])?;
            let timeout = available_time(deadline_at, &cancel_prepare, 2)?;
            let unsupported = capture_command_output_with_cancel(
                version_command,
                "unity --version",
                None,
                timeout,
                Some(&cancel_prepare),
            )
            .ok()
            .filter(|output| output.exit_code == 0)
            .and_then(|output| unsupported_unity_mcp_cli_version(&output.stdout));
            if let Some(version) = unsupported {
                return Err(format!("UNITY_OFFICIAL_MCP_CLI_TOO_OLD: {version}"));
            }
        }
        let (exit, status) = unity_editor_status(&project, deadline_at, &cancel_prepare)?;
        let pid = successful_editor_pid(&project, &editor, exit, &status)
            .filter(|pid| expected_pid.is_none_or(|expected| expected == *pid));
        let Some(pid) = pid else {
            if discovery {
                let issue = editor_connection_issue(&project, &editor, &status, deadline_at, &cancel_prepare)?;
                return Err(format!("UNITY_OFFICIAL_MCP_{issue}"));
            }
            return Err("UNITY_OFFICIAL_MCP_EDITOR_UNAVAILABLE".into());
        };
        let command = unity_cli_command(
            &project,
            &[
                "mcp",
                "--tool-groups",
                "--project-path",
                &project_argument(&project),
                "--pid",
                &pid.to_string(),
            ],
        )?;
        Ok::<_, String>((command, pid))
    })
    .await
    .map_err(|_| "UNITY_OFFICIAL_MCP_PREPARE_FAILED")??;
    let timeout = available_time(deadline_at, &canceled, 120)?;
    let exchange = async move {
        let mut mcp = StdioMcpClient::connect(command, "unity-mcp").await?;
        if let Some(call) = call {
            if expected_pid.is_none() || !call["name"].is_string() || !call["arguments"].is_object()
            {
                return Err("UNITY_OFFICIAL_MCP_CALL_INVALID".into());
            }
            if console_observation
                && call
                    != json!({
                        "name": "console",
                        "arguments": { "command": "get", "args": { "tail": UNITY_CONSOLE_LIMIT, "level": "warn" } }
                    })
            {
                return Err("UNITY_OFFICIAL_MCP_CONSOLE_CALL_INVALID".into());
            }
            let result = mcp.request("tools/call", call).await?;
            if !console_observation || result["isError"] == true {
                return Ok(result);
            }
            let snapshot = if let Some(value) = result.get("structuredContent") {
                console_snapshot_result(value)
            } else {
                result["content"]
                    .as_array()
                    .and_then(|blocks| match blocks.as_slice() {
                        [block] if block["type"] == "text" => {
                            serde_json::from_str::<Value>(block["text"].as_str()?).ok()
                        }
                        _ => None,
                    })
                    .as_ref()
                    .and_then(console_snapshot_result)
            }
            .ok_or("UNITY_OFFICIAL_MCP_CONSOLE_RESULT_INVALID")?;
            return Ok(json!({ "structuredContent": snapshot }));
        }
        let mut tools = Vec::new();
        let mut params = json!({});
        for _ in 0..8 {
            let page = mcp.request("tools/list", params).await?;
            let items = page["tools"]
                .as_array()
                .ok_or("UNITY_OFFICIAL_MCP_LIST_INVALID")?;
            if items.len() + tools.len() > 256 {
                return Err("UNITY_OFFICIAL_MCP_LIST_TOO_LARGE".into());
            }
            tools.extend(items.iter().cloned());
            match page["nextCursor"].as_str() {
                Some(cursor) if !cursor.is_empty() => params = json!({ "cursor": cursor }),
                _ => return Ok(json!({"editorPid": pid, "tools": tools})),
            }
        }
        Err("UNITY_OFFICIAL_MCP_LIST_TOO_LARGE".into())
    };
    let wait_for_cancel = async {
        while !canceled.load(Ordering::Acquire) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    use futures_util::future::{select, Either};
    match select(
        Box::pin(tokio::time::timeout(timeout, exchange)),
        Box::pin(wait_for_cancel),
    )
    .await
    {
        Either::Left((result, _)) => {
            result.map_err(|_| "UNITY_OFFICIAL_MCP_TIMEOUT".to_string())?
        }
        Either::Right(_) => Err("UNITY_OPERATION_CANCELED".into()),
    }
}

fn hub_install_root(product: &str) -> Option<PathBuf> {
    let mut config = if cfg!(target_os = "windows") {
        PathBuf::from(std::env::var_os("APPDATA")?)
    } else {
        let home = PathBuf::from(std::env::var_os("HOME")?);
        home.join(if cfg!(target_os = "macos") {
            "Library/Application Support"
        } else {
            ".config"
        })
    };
    config.push(format!("{product}Hub/secondaryInstallPath.json"));
    let file = fs::File::open(config).ok()?;
    let root = PathBuf::from(serde_json::from_reader::<_, String>(file.take(16 * 1024)).ok()?);
    root.is_absolute().then_some(root)
}

fn editor_executable(install: &Path, product: &str) -> PathBuf {
    if cfg!(target_os = "macos") {
        return install.join(format!("{product}.app/Contents/MacOS/{product}"));
    }
    let name = if cfg!(windows) {
        format!("{product}.exe")
    } else {
        product.to_string()
    };
    install.join("Editor").join(name)
}

fn editor_install_candidates(editor: &ProjectEditor) -> Vec<PathBuf> {
    let product = editor.name();
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let mut standard = if cfg!(target_os = "macos") {
        vec![PathBuf::from("/Applications")]
    } else if cfg!(windows) {
        ["ProgramFiles", "ProgramFiles(x86)"]
            .into_iter()
            .filter_map(std::env::var_os)
            .map(PathBuf::from)
            .collect()
    } else {
        vec![PathBuf::from("/opt")]
    };
    if let Some(home) = home {
        standard.push(if cfg!(target_os = "macos") {
            home.join("Applications")
        } else {
            home
        });
    }
    let mut candidates = Vec::new();
    let install = |root: &Path| editor_executable(&root.join(&editor.version), product);
    if let Some(root) = hub_install_root(product) {
        candidates.push(install(&root));
    }
    for root in standard {
        let root = root.join(product);
        candidates.push(install(&root.join("Hub/Editor")));
        candidates.push(editor_executable(&root, product));
    }
    candidates
}

fn batch_editor_executable(
    project: &Path,
    editor: &ProjectEditor,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<PathBuf, String> {
    let product = editor.name();
    let mut candidates = editor_install_candidates(editor);
    if editor.tuanjie_version.is_none() && !candidates.iter().any(|path| path.is_file()) {
        if let Ok((0, inventory)) = run_cli_result(
            project,
            "unity editors --installed",
            &["editors", "--installed"],
            available_time(deadline_at, canceled, 8)?,
            Some(canceled),
        ) {
            if let Some(entries) = inventory.get("data").and_then(Value::as_array) {
                candidates.extend(entries.iter().filter_map(|entry| {
                    if entry.get("version")?.as_str()? != editor.version {
                        return None;
                    }
                    let location = PathBuf::from(entry.get("location")?.as_str()?);
                    if !location.is_absolute() {
                        return None;
                    }
                    Some(
                        if cfg!(target_os = "macos")
                            && location.extension().is_some_and(|ext| ext == "app")
                        {
                            location.join("Contents/MacOS/Unity")
                        } else if location.is_file() {
                            location
                        } else {
                            editor_executable(&location, product)
                        },
                    )
                }));
            }
        }
    }
    let mut checked = HashSet::new();
    for candidate in candidates
        .into_iter()
        .filter_map(|path| fs::canonicalize(path).ok())
    {
        if !candidate.is_file()
            || candidate.starts_with(project)
            || !checked.insert(candidate.clone())
        {
            continue;
        }
        let mut probe = Command::new(&candidate);
        probe.current_dir(project).arg("-version");
        isolate_process_group(&mut probe);
        let output = capture_command_output_with_cancel(
            probe,
            "Editor -version",
            None,
            available_time(deadline_at, canceled, 5)?,
            Some(canceled),
        );
        if output.is_ok_and(|output| {
            output.success
                && output
                    .stdout
                    .lines()
                    .any(|line| editor.matches_binary_version(line.trim()))
        }) {
            return Ok(candidate);
        }
    }
    Err(format!(
        "UNITY_EDITOR_VERSION_UNAVAILABLE: install {product} {} for this project.",
        editor.version
    ))
}

fn run_batch_editor(
    project: &Path,
    editor: &ProjectEditor,
    log: &Path,
    args: &[&str],
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<TerminalCommandOutput, String> {
    let binary = batch_editor_executable(project, editor, deadline_at, canceled)?;
    if !project_editor_closed(project, editor, deadline_at, canceled) {
        return Err("UNITY_PROJECT_LOCKED: the exact project is already open.".to_string());
    }
    let mut command = Command::new(binary);
    apply_process_terminal_env(&mut command);
    command
        .current_dir(project)
        .args([
            "-batchmode",
            "-projectPath",
            &project_argument(project),
            "-logFile",
            &project_argument(log),
            "-forgetProjectPath",
        ])
        .args(args);
    isolate_process_group(&mut command);
    capture_command_output_with_cancel(
        command,
        "Unity-family Editor batch",
        None,
        available_time(deadline_at, canceled, 300)?,
        Some(canceled),
    )
}

fn compile_diagnostic(
    project: &Path,
    file: &str,
    line: u64,
    column: u64,
    code: &str,
    message: &str,
) -> Value {
    let path = Path::new(file);
    let relative = if path.is_absolute() {
        path.strip_prefix(project).ok()
    } else {
        Some(path)
    };
    let safe = relative.filter(|path| {
        path.components()
            .all(|part| matches!(part, std::path::Component::Normal(_)))
    });
    json!({ "file": safe.map(|path| path.to_string_lossy().replace('\\', "/").chars().take(512).collect::<String>()),
        "line": line, "column": column, "code": code.chars().take(24).collect::<String>(),
        "message": message.chars().take(320).collect::<String>() })
}

fn connected_compilation_result(project: &Path, exit: i32, envelope: &Value) -> Option<Value> {
    if envelope.get("command")?.as_str()? != "recompile"
        || !matches!(
            envelope.pointer("/data/status")?.as_str()?,
            "completed" | "up_to_date"
        )
    {
        return None;
    }
    let failed = envelope.pointer("/data/failed")?.as_bool()?;
    if !failed && (exit != 0 || envelope.get("success")?.as_bool()? != true) {
        return None;
    }
    let errors = envelope.pointer("/data/errors").and_then(Value::as_array);
    let diagnostics = errors
        .into_iter()
        .flatten()
        .take(12)
        .map(|error| {
            compile_diagnostic(
                project,
                error.get("file").and_then(Value::as_str).unwrap_or(""),
                error.get("line").and_then(Value::as_u64).unwrap_or(0),
                error.get("column").and_then(Value::as_u64).unwrap_or(0),
                error.get("code").and_then(Value::as_str).unwrap_or(""),
                error
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("Unity reported a compiler error."),
            )
        })
        .collect::<Vec<_>>();
    Some(
        json!({"status": if failed { "failed" } else { "passed" }, "editor": "connected",
        "errorCount": envelope.pointer("/data/summary/errors").and_then(Value::as_u64).unwrap_or(0)
            .max(errors.map_or(0, Vec::len) as u64),
        "diagnostics": diagnostics,
        "warnings": envelope.pointer("/data/warnings").and_then(Value::as_array)
            .map(|warnings| warnings.iter().take(8).cloned().collect::<Vec<_>>()).unwrap_or_default() }),
    )
}

fn compile_connected(
    project: &Path,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<Value, String> {
    let timeout = available_time(deadline_at, canceled, 125)?;
    let seconds = timeout.as_secs().saturating_sub(3).max(1).to_string();
    let project_path = project_argument(project);
    let (exit, envelope) = run_cli_result(
        project,
        "unity recompile",
        &[
            "recompile",
            "--project-path",
            &project_path,
            "--timeout",
            &seconds,
        ],
        timeout,
        Some(canceled),
    )?;
    connected_compilation_result(project, exit, &envelope).ok_or_else(||
        "UNITY_COMPILE_VERDICT_UNAVAILABLE: the connected Editor did not return a completed compilation result.".to_string())
}

fn batch_compile_diagnostics(project: &Path, log: impl Read) -> Vec<Value> {
    static COMPILER_ERROR: OnceLock<Regex> = OnceLock::new();
    let pattern = COMPILER_ERROR.get_or_init(|| {
        Regex::new(r"^(.+?)\((\d+),(\d+)\): error ([A-Z]+[0-9]+): (.+)$")
            .expect("compiler diagnostic regex")
    });
    let mut seen = HashSet::new();
    BufReader::new(log.take(8 * 1024 * 1024))
        .lines()
        .map_while(Result::ok)
        .filter_map(|line| {
            let diagnostic = pattern.captures(line.trim())?;
            let (_, [file, row, column, code, message]) = diagnostic.extract();
            seen.insert(line.trim().to_owned()).then(|| {
                compile_diagnostic(
                    project,
                    file,
                    row.parse().unwrap_or(0),
                    column.parse().unwrap_or(0),
                    code,
                    message,
                )
            })
        })
        .take(12)
        .collect()
}

fn compile_closed(
    project: &Path,
    editor: &ProjectEditor,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<batch_compile::Verdict, String> {
    let temp = tempfile::tempdir().map_err(|_| "UNITY_COMPILE_LOG_UNAVAILABLE".to_string())?;
    let log_path = temp.path().join("unity-compile.log");
    let result = run_batch_editor(
        project,
        editor,
        &log_path,
        &["-nographics", "-quit"],
        deadline_at,
        canceled,
    )?;
    if result.timed_out {
        return Err("UNITY_OPERATION_TIMEOUT: batch compilation exceeded its deadline.".into());
    }
    let mut log = Vec::new();
    match fs::File::open(log_path) {
        Ok(file) => {
            file.take(8 * 1024 * 1024).read_to_end(&mut log)
                .map_err(|_| "UNITY_BATCH_COMPILE_LOG_UNAVAILABLE: could not read the batch log.")?;
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("UNITY_BATCH_COMPILE_LOG_UNAVAILABLE: could not open the batch log.".into()),
    }
    Ok(batch_compile::classify(project, result.exit_code, result.success,
        &log, &result.stdout, &result.stderr))
}

const EDITOR_CHECK_TARGET_LIMIT: usize = 24;
const EDITOR_CHECK_FILE_BYTES: u64 = crate::WORKSPACE_VERSION_BYTE_LIMIT;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnityConsoleCheckBinding {
    pub editor_version: String,
    pub editor_pid: u64,
}

fn is_unity_asset_path(path: &Path) -> bool {
    let Some(std::path::Component::Normal(first)) = path.components().next() else { return false };
    first.to_str().is_some_and(|part| {
        if cfg!(windows) {
            part.eq_ignore_ascii_case("Assets") || part.eq_ignore_ascii_case("Packages")
        } else {
            matches!(part, "Assets" | "Packages")
        }
    })
}

fn same_lexical_path(left: &Path, right: &Path) -> bool {
    left == right || cfg!(windows) && left.to_string_lossy().eq_ignore_ascii_case(&right.to_string_lossy())
}

fn editor_check_versions(project: &Path, targets: &[String]) -> Result<Vec<Value>, String> {
    workspace_check_versions(project, targets, true)
}

fn workspace_check_versions(project: &Path, targets: &[String], compilation_only: bool) -> Result<Vec<Value>, String> {
    if targets.len() > EDITOR_CHECK_TARGET_LIMIT {
        return Err("UNITY_CHECK_TARGET_LIMIT".to_string());
    }
    targets
        .iter()
        .map(|target| {
            let relative = Path::new(target);
            let extension = relative
                .extension()
                .and_then(|ext| ext.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if !relative
                    .components()
                    .all(|part| matches!(part, std::path::Component::Normal(_)))
                || compilation_only && (!is_unity_asset_path(relative) || !matches!(
                    extension.as_str(),
                    "cs" | "asmdef" | "asmref" | "shader" | "hlsl" | "cginc" | "compute"
                ))
            {
                return Err("UNITY_INVALID_CHECK_TARGET".to_string());
            }
            let resolved =
                resolve_workspace_path(project, relative, WorkspacePathMode::AllowMissing)
                    .map_err(|_| "UNITY_CHECK_TARGET_UNAVAILABLE".to_string())?;
            if !same_lexical_path(resolved.path(), &project.join(relative)) {
                return Err("UNITY_INVALID_CHECK_TARGET".to_string());
            }
            let version = match fs::File::open(resolved.path()) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Ok(file) if file.metadata().is_ok_and(|meta| meta.is_file()) => Some(
                    crate::workspace_content_version(file)
                        .map_err(|_| "UNITY_CHECK_TARGET_UNAVAILABLE".to_string())?
                        .ok_or_else(|| "UNITY_CHECK_TARGET_TOO_LARGE".to_string())?,
                ),
                _ => return Err("UNITY_CHECK_TARGET_UNAVAILABLE".to_string()),
            };
            Ok(json!({"path":target, "version":version}))
        })
        .collect()
}

fn unity_fragment_source(project: &Path, targets: &[String]) -> bool {
    // Check the admitted sources, since Assets is also common outside Unity.
    static UNITY_SOURCE: OnceLock<Regex> = OnceLock::new();
    let unity_source = UNITY_SOURCE.get_or_init(|| {
        Regex::new(r"(?m)(?:^\s*(?:global\s+)?using\s+Unity(?:Engine|Editor)\b|\bUnity(?:Engine|Editor)\.|:\s*(?:MonoBehaviour|ScriptableObject)\b|^\s*Shader\s+\x22)").unwrap()
    });
    targets.iter().take(32).any(|target| {
        let path = Path::new(target);
        if !is_unity_asset_path(path) {
            return false;
        }
        let Ok(source) = resolve_workspace_path(project, path, WorkspacePathMode::Existing) else {
            return false;
        };
        if !source.path().is_file() {
            return false;
        }
        let Ok(file) = fs::File::open(source.path()) else {
            return false;
        };
        let mut bytes = Vec::new();
        if file.take(32 * 1024).read_to_end(&mut bytes).is_err() {
            return false;
        }
        let source = String::from_utf8_lossy(&bytes);
        if matches!(path.extension().and_then(|ext| ext.to_str()), Some("asmdef" | "asmref")) {
            return serde_json::from_str::<Value>(&source).is_ok_and(|descriptor| {
                descriptor.get("name").is_some() || descriptor.get("reference").is_some()
            });
        }
        unity_source.is_match(&source)
    })
}

/// Inspect root project structure without starting Unity or creating compiler evidence.
pub fn probe_unity_source_fragment(workspace: &Path) -> Result<bool, String> {
    let canonical = crate::trusted_execution::canonical_workspace_root(workspace)
        .map_err(|error| error.to_string())?;
    let project = canonical.as_path();
    let descriptor = project.join("ProjectSettings/ProjectVersion.txt");
    let trusted = resolve_workspace_path(project, &descriptor, WorkspacePathMode::AllowMissing)
        .map_err(|error| error.to_string())?;
    if trusted.path() != descriptor {
        return Ok(false);
    }
    match fs::symlink_metadata(descriptor) {
        Ok(_) => return Ok(false),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.to_string()),
    }
    let mut candidates = Vec::new();
    for folder in ["Assets", "Packages"] {
        let directory = project.join(folder);
        let Ok(trusted) = resolve_workspace_path(project, &directory, WorkspacePathMode::Existing)
        else {
            continue;
        };
        if trusted.path() != directory || !directory.is_dir() {
            continue;
        }
        for entry in walkdir::WalkDir::new(directory)
            .follow_root_links(false)
            .max_depth(5)
            .into_iter()
            .take(256)
            .flatten()
        {
            if !entry.file_type().is_file()
                || !matches!(entry.path().extension().and_then(|ext| ext.to_str()), Some("cs" | "asmdef" | "asmref" | "shader"))
            {
                continue;
            }
            if let Some(path) = entry.path().strip_prefix(project).ok().and_then(super::portable_relative_path) {
                candidates.push(path);
                if candidates.len() == 32 {
                    break;
                }
            }
        }
        if unity_fragment_source(project, &candidates) {
            return Ok(true);
        }
        candidates.clear();
    }
    Ok(false)
}

#[tauri::command]
pub async fn inspect_unity_source_fragment(workspace: String) -> Result<bool, String> {
    super::run_file_read_io(move || probe_unity_source_fragment(Path::new(&workspace))).await
}

fn csharp_target_project(workspace: &Path, target: &str) -> Result<PathBuf, String> {
    let relative = Path::new(target);
    if !relative.components().all(|part| matches!(part, std::path::Component::Normal(_))) {
        return Err("UNITY_INVALID_CHECK_TARGET".into());
    }
    let trusted = resolve_workspace_path(workspace, relative, WorkspacePathMode::AllowMissing)
        .map_err(|_| "UNITY_CHECK_TARGET_UNAVAILABLE".to_string())?;
    if !same_lexical_path(trusted.path(), &workspace.join(relative)) {
        return Err("UNITY_INVALID_CHECK_TARGET".into());
    }
    let mut fragment_root = None;
    for ancestor in trusted.path().ancestors().skip(1).take_while(|path| path.starts_with(workspace)) {
        let inside = trusted.path().strip_prefix(ancestor).map_err(|_| "UNITY_INVALID_CHECK_TARGET")?;
        if !is_unity_asset_path(inside) {
            continue;
        }
        if ProjectEditor::read(ancestor)?.is_some() {
            return Ok(ancestor.to_path_buf());
        }
        fragment_root.get_or_insert_with(|| ancestor.to_path_buf());
    }
    fragment_root.ok_or_else(|| "UNITY_INVALID_CHECK_TARGET".into())
}

fn run_scoped_csharp_check(
    workspace: &Path,
    kind: &str,
    defer_closed: bool,
    targets: &[String],
    expected_versions: &HashMap<String, Option<String>>,
    console_binding: Option<&UnityConsoleCheckBinding>,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<Value, String> {
    available_time(deadline_at, canceled, 1)?;
    if targets.len() > EDITOR_CHECK_TARGET_LIMIT {
        return Err("UNITY_CHECK_TARGET_LIMIT".into());
    }
    let mut projects = targets.iter().map(|target| csharp_target_project(workspace, target));
    let project = projects.next().transpose()?.unwrap_or_else(|| workspace.to_path_buf());
    for candidate in projects {
        if candidate? != project {
            return Ok(json!({"status": "unavailable", "kind": "csharp",
                "message": "UNITY_MULTIPLE_PROJECT_TARGETS: C# changes span multiple Unity project roots. Verify each admitted project separately."}));
        }
    }
    let root = super::portable_relative_path(project.strip_prefix(workspace).map_err(|_| "UNITY_INVALID_PROJECT_ROOT")?)
        .ok_or_else(|| "UNITY_INVALID_PROJECT_ROOT".to_string())?;
    let root = if cfg!(windows) { root.to_ascii_lowercase() } else { root };
    let relative = |target: &str| -> Result<String, String> {
        let path = if root == "." { Some(target) } else { target.strip_prefix(&root).and_then(|suffix| suffix.strip_prefix('/')) };
        path.map(str::to_string).ok_or_else(|| "UNITY_INVALID_CHECK_TARGET".to_string())
    };
    let local_targets = targets.iter().map(|target| relative(target)).collect::<Result<Vec<_>, _>>()?;
    let local_versions = expected_versions.iter().map(|(target, version)| {
        Ok((relative(target)?, version.clone()))
    }).collect::<Result<HashMap<_, _>, String>>()?;
    let mut output = run_editor_check_in_workspace(workspace, &project, defer_closed, kind, &local_targets, &local_versions, None, console_binding, deadline_at, canceled)
        .unwrap_or_else(|message| json!({"status": "unavailable", "kind": "csharp", "message": message}));
    if root != "." {
        if let Some(sources) = output.get_mut("addedSources").and_then(Value::as_array_mut) {
            for path in sources {
                if let Some(local) = path.as_str() {
                    *path = json!(format!("{root}/{local}"));
                }
            }
        }
        for (list, field) in [("targets", "path"), ("diagnostics", "file")] {
            if let Some(items) = output.get_mut(list).and_then(Value::as_array_mut) {
                for item in items {
                    if let Some(path) = item.get(field).and_then(Value::as_str).filter(|path| is_unity_asset_path(Path::new(path))) {
                        item[field] = json!(format!("{root}/{path}"));
                    }
                }
            }
        }
    }
    output["projectRoot"] = json!(root);
    Ok(output)
}

#[cfg(test)]
fn run_editor_check(
    project: &Path,
    defer_closed: bool,
    kind: &str,
    targets: &[String],
    expected_versions: &HashMap<String, Option<String>>,
    shader_import_targets: Option<&[String]>,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<Value, String> {
    run_editor_check_in_workspace(project, project, defer_closed, kind, targets, expected_versions,
        shader_import_targets, None, deadline_at, canceled)
}

fn run_editor_check_in_workspace(
    workspace: &Path,
    project: &Path,
    defer_closed: bool,
    kind: &str,
    targets: &[String],
    expected_versions: &HashMap<String, Option<String>>,
    shader_import_targets: Option<&[String]>,
    console_binding: Option<&UnityConsoleCheckBinding>,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<Value, String> {
    available_time(deadline_at, canceled, 1)?;
    let offline = kind == "dotnet_csharp";
    let kind = if offline { "csharp" } else { kind };
    let Some(editor) = ProjectEditor::read(project)? else {
        if unity_fragment_source(project, targets) {
            return Ok(json!({
                "status": "project_fragment", "kind": kind,
                "message": "UNITY_PROJECT_FRAGMENT: Unity source is present, but ProjectSettings/ProjectVersion.txt is missing from the admitted workspace. No Editor compilation or import was run."
            }));
        }
        return Ok(json!({"status":"not_unity_project", "kind":kind}));
    };
    if console_binding.is_some_and(|binding| project != workspace || binding.editor_version != editor.version) {
        return Err("UNITY_EDITOR_INSTANCE_CHANGED: the checked project differs from the Console binding.".into());
    }
    let before = editor_check_versions(project, targets)?;
    if expected_versions.iter().any(|(path, expected)| {
        !before.iter().any(|target| {
            target.get("path").and_then(Value::as_str) == Some(path.as_str())
                && target.get("version") == Some(&json!(expected))
        })
    }) {
        return Ok(json!({
            "status":"unavailable", "kind":kind,
            "message":"UNITY_CHECK_TARGET_CHANGED: checked bytes differ from the expected version."
        }));
    }
    // Offline means no Editor discovery, launch, or fallback, even on failure.
    if offline {
        let mut result = dotnet_compile::verify(workspace, project, &editor, &before, deadline_at, canceled)?;
        if editor_check_versions(project, targets)? != before ||
            !ProjectEditor::read(project)?.is_some_and(|current|
                current.version == editor.version && current.tuanjie_version == editor.tuanjie_version) {
            return Err("UNITY_CHECK_TARGET_CHANGED: the project changed during validation.".into());
        }
        result["targets"] = json!(before);
        result["kind"] = json!(kind);
        return Ok(result);
    }
    if workspace != project {
        inspect_editor_check_permission(workspace, "unity status")?;
        inspect_editor_check_permission(project, "unity status")?;
    }
    let route = editor_route_with_readiness(workspace, project, &editor, deadline_at, canceled, kind == "csharp")?;
    let pid = match route {
        EditorRoute::Connected { pid } => Some(pid),
        EditorRoute::Closed => None,
    };
    if console_binding.is_some_and(|binding| Some(binding.editor_pid) != pid) {
        return Err("UNITY_EDITOR_INSTANCE_CHANGED: the Console's Editor process is no longer connected.".into());
    }
    if defer_closed && pid.is_none() {
        return Ok(
            json!({"status":"deferred_closed", "editor":"closed", "kind":kind, "targets":before}),
        );
    }
    let route_name = if pid.is_some() { "connected" } else { "closed" };
    let outcome = if kind == "shader_import" {
        if let Some(pid) = pid {
            let import_targets = targets
                .iter()
                .zip(&before)
                .filter_map(|(path, item)| {
                    let extension = Path::new(path).extension().and_then(|ext| ext.to_str())?;
                    (matches!(
                        extension.to_ascii_lowercase().as_str(),
                        "shader" | "compute"
                    ) && item.get("version") != Some(&Value::Null))
                    .then(|| path.clone())
                })
                .collect::<Vec<_>>();
            // The runtime only supplies a subset when current source evidence
            // links each versioned include to an exact Shader owner.
            let include_scope_proven = shader_import_targets == Some(import_targets.as_slice())
                && targets.iter().all(|path| expected_versions.get(path).is_some_and(Option::is_some));
            inspect_editor_check_permission(project, "unity command script eval")
                .and_then(|_| import_shaders_connected(project, pid, &import_targets, deadline_at, canceled))
                .map(|mut result| {
                    if import_targets.len() != targets.len() && !include_scope_proven && result["status"] == "passed" {
                        result["status"] = json!("unavailable");
                        result["message"] = json!("UNITY_SHADER_IMPORT_UNVERIFIED: changed includes or deleted assets need exact dependent Shader imports.");
                    }
                    result["importedPaths"] = json!(import_targets);
                    result
                })
        } else {
            Err("UNITY_SHADER_IMPORT_UNVERIFIED: a connected Editor is required for verified Shader import.".to_string())
        }
    } else {
        let operation = if pid.is_some() {
            "unity recompile"
        } else {
            "unity run ."
        };
        // Readiness and an earlier batch attempt can take several seconds.
        // Recheck the operation and all owned inputs before each dispatch.
        let verify_inputs = || -> Result<(), String> {
            inspect_editor_check_permission(project, operation)?;
            if workspace != project {
                inspect_editor_check_permission(workspace, operation)?;
            }
            if !ProjectEditor::read(project)?.is_some_and(|current|
                current.version == editor.version && current.tuanjie_version == editor.tuanjie_version) {
                return Err("UNITY_PROJECT_VERSION_CHANGED: the project's Editor version changed before validation.".into());
            }
            if editor_check_versions(project, targets)? != before {
                return Err("UNITY_CHECK_TARGET_CHANGED: a checked file changed before validation.".into());
            }
            Ok(())
        };
        if pid.is_some() {
            verify_inputs()?;
        }
        match pid {
            Some(pid) => compile_connected(project, deadline_at, canceled).map(|mut result| {
                if console_binding.is_some() && result["status"] == "passed" {
                    if let Some(playmode) = playmode_evidence::affected_playmode(project, pid, targets, deadline_at, canceled) {
                        result["playMode"] = playmode;
                    }
                }
                result
            }),
            None => batch_compile::verify(deadline_at, canceled, || {
                verify_inputs()?;
                compile_closed(project, &editor, deadline_at, canceled)
            }),
        }
    };
    let mut result = match outcome {
        Ok(_) if !ProjectEditor::read(project)?.is_some_and(|current|
            current.version == editor.version && current.tuanjie_version == editor.tuanjie_version) => {
            json!({"status":"unavailable", "message":"UNITY_PROJECT_VERSION_CHANGED: the project's Editor version changed during validation."})
        }
        Ok(result) if editor_check_versions(project, targets)? == before => {
            if let Some(pid) = pid {
                if !matches!(editor_route(project, &editor, deadline_at, canceled), Ok(EditorRoute::Connected { pid: current }) if current == pid)
                {
                    json!({"status":"unavailable", "message":"UNITY_EDITOR_INSTANCE_CHANGED: the Editor instance could not be revalidated."})
                } else {
                    result
                }
            } else {
                result
            }
        }
        Ok(_) => {
            json!({"status":"unavailable", "message":"UNITY_CHECK_TARGET_CHANGED: a checked file changed during validation."})
        }
        Err(error) => json!({"status":"unavailable", "message":error}),
    };
    result["editor"] = json!(route_name);
    result["editorPid"] = json!(pid);
    result["editorVersion"] = json!(editor.version);
    result["kind"] = json!(kind);
    result["targets"] = json!(before);
    Ok(result)
}

fn inspect_editor_check_permission_in_roots(
    workspace: &Path,
    project: &Path,
    operation: &str,
) -> Result<(), String> {
    inspect_editor_check_permission(project, operation)?;
    if workspace != project {
        inspect_editor_check_permission(workspace, operation)?;
    }
    Ok(())
}

fn inspect_editor_check_permission(project: &Path, operation: &str) -> Result<(), String> {
    let guard = crate::harness::permissions::PermissionGuard::from_workspace(project)
        .map_err(|error| error.to_string())?;
    let decision = guard.inspect(operation);
    use crate::harness::permissions::PermissionDecisionKind;
    if decision.decision == PermissionDecisionKind::Deny
        || decision.segment_decisions.iter().any(|segment| {
            segment.decision == PermissionDecisionKind::Ask && segment.matched_rule.is_some()
        })
    {
        return Err(
            "UNITY_COMPILE_POLICY_DENIED: project permissions deny the verification command.".to_string(),
        );
    }
    Ok(())
}

pub(crate) fn live_playmode_filter(inspection: &TrustedShellInspection) -> Option<&str> {
    let [segment] = inspection.segments.as_slice() else {
        return None;
    };
    let [program, action, tests, start, args @ ..] = segment.words.as_slice() else {
        return None;
    };
    if !segment.redirections.is_empty()
        || !program.rsplit(['/', '\\']).next().is_some_and(|name| {
            name.eq_ignore_ascii_case("unity") || name.eq_ignore_ascii_case("unity.exe")
        })
        || (action.as_str(), tests.as_str(), start.as_str()) != ("command", "test", "run")
        || !args.iter().any(|argument| argument == "--async-tests")
    {
        return None;
    }
    let args = args.iter().map(String::as_str).collect::<Vec<_>>();
    if exact_argument(&args, "--project-path")? != Some(".")
        || !exact_argument(&args, "--mode")?
            .is_some_and(|mode| mode.eq_ignore_ascii_case("playmode"))
    {
        return None;
    }
    exact_argument(&args, "--filter")?
}

pub(crate) fn run_live_playmode(
    project: &Path,
    directory: &Path,
    filter: &str,
    timeout: Duration,
    canceled: Option<&AtomicBool>,
    pinned_start_pid: Option<u64>,
    start: impl FnOnce(Duration) -> Result<TerminalCommandOutput, String>,
) -> Result<TerminalCommandOutput, String> {
    if project != directory {
        return Err("UNITY_PLAYMODE_PROJECT_SCOPE: run the reviewed check from the exact Unity workspace root".to_string());
    }
    let started = Instant::now();
    let deadline_at = (SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default() + timeout).as_millis() as u64;
    let never_canceled = AtomicBool::new(false);
    let guard = canceled.unwrap_or(&never_canceled);
    let Some(editor) = ProjectEditor::read(project)? else {
        return Err("UNITY_PROJECT_REQUIRED: no bound test project".to_string());
    };
    let EditorRoute::Connected { pid } = editor_route(project, &editor, deadline_at, guard)? else {
        return Err("UNITY_EDITOR_INSTANCE_CHANGED: no connected PlayMode Editor.".to_string());
    };
    if pinned_start_pid.is_some_and(|expected| expected != pid) {
        return Err("UNITY_EDITOR_INSTANCE_CHANGED: the bound PlayMode Editor changed.".to_string());
    }
    let remaining = || {
        if canceled.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            Duration::ZERO
        } else {
            timeout.saturating_sub(started.elapsed())
        }
    };
    let project_arg = project_argument(project);
    let pid_arg = pid.to_string();
    let common = [
        "--project-path",
        &project_arg,
        "--pid",
        &pid_arg,
        "--caller",
        "plugin",
        "--skill",
        "unity-cli",
    ];
    let query = ["command", "test", "status"]
        .into_iter()
        .chain(common)
        .collect::<Vec<_>>();
    let (status_exit, status) = run_cli_result(
        project,
        "unity test status",
        &query,
        remaining().min(Duration::from_secs(8)),
        canceled,
    )?;
    if status_exit != 0
        || !matches!(
            playmode_command_result(project, pid, &status, true).and_then(|result| result.get("status")).and_then(Value::as_str),
            Some("no_tests" | "completed" | "error" | "cancelled" | "canceled")
        )
    {
        return Err(
            "UNITY_PLAYMODE_BUSY: an Editor test run is already active or its state is unavailable"
                .to_string(),
        );
    }
    let busy_probe = "return UnityEditor.EditorApplication.isPlayingOrWillChangePlaymode || UnityEditor.EditorApplication.isCompiling || (bool)(typeof(UnityEditor.TestTools.TestRunner.Api.TestRunnerApi).GetMethod(\"IsRunActive\", System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic)?.Invoke(null, null) ?? true);";
    let query = ["command", "script", "eval", "--code", busy_probe]
        .into_iter()
        .chain(common)
        .collect::<Vec<_>>();
    let (readiness_exit, readiness) = run_cli_result(
        project,
        "unity Editor readiness",
        &query,
        remaining().min(Duration::from_secs(8)),
        canceled,
    )?;
    if readiness_exit != 0 || playmode_command_result(project, pid, &readiness, true)
        .and_then(|result| result.get("result")).and_then(Value::as_bool) != Some(false)
        || remaining().is_zero()
    {
        return Err(
            "UNITY_PLAYMODE_BUSY: the Editor is compiling, playing, or running tests".to_string(),
        );
    }
    const STATUS_FILE: &str = "Temp/pipeline_test_status.json";
    let status_path = project.join(STATUS_FILE);
    let before = fs::symlink_metadata(&status_path)
        .ok()
        .and_then(|metadata| metadata.modified().ok());
    let invoked = SystemTime::now();
    let mut output = start(remaining())?;
    if !output.success || output.stdout_truncated {
        return Ok(output);
    }
    let envelope = serde_json::from_str::<Value>(&output.stdout).ok();
    let ack = envelope
        .as_ref()
        .and_then(|envelope| playmode_command_result(project, pid, envelope, pinned_start_pid == Some(pid)));
    let filter_applied = ack
        .as_ref()
        .and_then(|result| result.get("FilterApplied"))
        .and_then(Value::as_str)
        .and_then(|applied| applied.split_once(": "));
    if ack
        .as_ref()
        .and_then(|result| result.get("success"))
        .and_then(Value::as_bool)
        != Some(true)
        || ack
            .as_ref()
            .and_then(|result| result.get("StatusPath"))
            .and_then(Value::as_str)
            != Some(STATUS_FILE)
        || ack
            .as_ref()
            .and_then(|result| result.get("Mode"))
            .and_then(Value::as_str)
            != Some("PlayMode")
        || !filter_applied
            .is_some_and(|(kind, value)| kind.eq_ignore_ascii_case("testname") && value == filter)
    {
        return Ok(output); // A dispatch without the exact acknowledgment cannot pass validation.
    }
    while !remaining().is_zero() {
        if let Some(mut report) = fresh_live_report(project, &status_path, before, invoked) {
            match report.get("status").and_then(Value::as_str) {
                Some("completed") => {
                    if !ProjectEditor::read(project)?.is_some_and(|current| current.version == editor.version && current.tuanjie_version == editor.tuanjie_version) ||
                        !matches!(editor_route(project, &editor, deadline_at, guard)?, EditorRoute::Connected { pid: current } if current == pid) {
                        return Err("UNITY_EDITOR_INSTANCE_CHANGED: the PlayMode report's Editor could not be revalidated.".to_string());
                    }
                    report["success"] = json!(true);
                    report["mode"] = json!("PlayMode");
                    report["filterApplied"] = json!(format!("testname: {filter}"));
                    output.stdout =
                        json!({"success": true, "data": {"result": report}}).to_string();
                    output.duration_ms = started.elapsed().as_millis();
                    return Ok(output);
                }
                Some("error" | "cancelled" | "canceled") => {
                    output.success = false;
                    output.stderr = format!("Unity PlayMode did not finish successfully: {report}");
                    return Ok(output);
                }
                _ => {}
            }
        }
        thread::sleep(remaining().min(Duration::from_millis(250)));
    }
    output.success = false;
    output.timed_out = true;
    output.stderr =
        "Unity PlayMode did not publish a fresh completed report within the bounded check."
            .to_string();
    Ok(output)
}

fn managed_playmode_filter(command: &str) -> Option<&str> {
    let words = command.split_ascii_whitespace().collect::<Vec<_>>();
    let [unity, test, ".", "--mode", mode, "--filter", filter] = words.as_slice() else {
        return None;
    };
    (unity.eq_ignore_ascii_case("unity")
        && test.eq_ignore_ascii_case("test")
        && mode.eq_ignore_ascii_case("playmode")
        && valid_playmode_filter(filter))
    .then_some(*filter)
}

fn valid_playmode_filter(filter: &str) -> bool {
    filter.len() <= 200 && filter.as_bytes().first().is_some_and(|byte| byte.is_ascii_alphabetic() || *byte == b'_') &&
        filter.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'+'))
}

fn test_project_playmode(
    project: &Path,
    filter: &str,
    expected_cases: Option<&[String]>,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<TerminalCommandOutput, String> {
    let editor = ProjectEditor::read(project)?
        .ok_or_else(|| "UNITY_PROJECT_REQUIRED: ProjectVersion.txt is unavailable".to_string())?;
    if let EditorRoute::Connected { pid } = editor_route(project, &editor, deadline_at, canceled)? {
        let project_path = project_argument(project);
        let pid_arg = pid.to_string();
        if expected_cases.is_some() {
            let args = ["command", "editor", "status", "--project-path", &project_path, "--pid", &pid_arg,
                "--caller", "plugin", "--skill", "unity-cli"];
            let (code, status) = run_cli_result(project, "Unity Editor status before PlayMode", &args,
                available_time(deadline_at, canceled, 100)?.min(Duration::from_secs(8)), Some(canceled))?;
            let status = (code == 0).then(|| {
                playmode_command_result(project, pid, &status, true).or_else(|| {
                    let path = status.get("projectPath")?.as_str()?;
                    let version = status.get("unityVersion")?.as_str()?;
                    (status.get("data").is_none() && version == editor.version &&
                        Path::new(path).canonicalize().is_ok_and(|path| path == project)).then_some(&status)
                })
            }).flatten()
                .ok_or("UNITY_EDITOR_NOT_READY: the bound Editor did not return its current PlayMode state.")?;
            if status.get("playMode").and_then(Value::as_str) != Some("stopped") ||
                status.get("compiling").and_then(Value::as_bool) != Some(false) ||
                status.get("domainReloadInProgress").and_then(Value::as_bool) != Some(false) {
                return Err("UNITY_PLAYMODE_BUSY: the bound Editor is playing, compiling, or reloading.".into());
            }
        }
        let compilation = compile_connected(project, deadline_at, canceled)?;
        if compilation.get("status").and_then(Value::as_str) != Some("passed") {
            return Err(format!("UNITY_COMPILE_FAILED: {compilation}"));
        }
        if let Some(expected_cases) = expected_cases {
            let args = ["command", "test", "list", "--project-path", &project_path, "--pid", &pid_arg,
                "--caller", "plugin", "--skill", "unity-cli", "--mode", "playmode"];
            let (code, list) = run_cli_result(project, "Unity PlayMode discovery", &args,
                available_time(deadline_at, canceled, 100)?.min(Duration::from_secs(10)), Some(canceled))?;
            if code != 0 || !playmode_command_result(project, pid, &list, true)
                .is_some_and(|result| playmode_evidence::matches_declared_cases(result, filter, expected_cases)) {
                return Err("UNITY_PLAYMODE_CASES_UNAVAILABLE: the Editor did not discover the exact expected PlayMode cases.".into());
            }
        }
        let args = [
            "command",
            "test",
            "run",
            "--project-path",
            &project_path,
            "--pid",
            &pid_arg,
            "--caller",
            "plugin",
            "--skill",
            "unity-cli",
            "--mode",
            "playmode",
            "--filter",
            filter,
            "--async-tests",
            "--timeout",
            "90",
        ];
        let process = unity_cli_command(project, &args)?;
        let output = run_live_playmode(
            project,
            project,
            filter,
            available_time(deadline_at, canceled, 100)?,
            Some(canceled),
            Some(pid),
            |remaining| {
                capture_command_output_with_cancel(
                    process,
                    "Editor PlayMode",
                    None,
                    remaining,
                    Some(canceled),
                )
            },
        )?;
        if expected_cases.is_some() {
            if output.timed_out {
                return Err("UNITY_PLAYMODE_TIMEOUT: the Editor did not publish a fresh PlayMode report before the deadline.".into());
            }
            let report = serde_json::from_str::<Value>(&output.stdout).ok();
            let verdict = report.as_ref().and_then(|item| item.pointer("/data/result"));
            let count = verdict.and_then(|item| item.get("summary").or_else(|| item.get("Summary")))
                .and_then(|summary| summary.get("total").or_else(|| summary.get("Total"))).and_then(Value::as_u64);
            match count {
                Some(0) => return Err("UNITY_PLAYMODE_CASES_UNAVAILABLE: the Editor ran no PlayMode cases.".into()),
                None => return Err("UNITY_PLAYMODE_REPORT_UNAVAILABLE: the Editor did not return a fresh structured PlayMode report.".into()),
                _ => {}
            }
        }
        return Ok(output);
    }

    let temp = tempfile::tempdir().map_err(|_| "UNITY_TEST_REPORT_UNAVAILABLE".to_string())?;
    let report = temp.path().join("tests.xml");
    let log = temp.path().join("editor.log");
    let escaped_filter = match expected_cases {
        Some(cases) => format!("^(?:{})$", cases.iter().map(|name| regex::escape(name)).collect::<Vec<_>>().join("|")),
        None => regex::escape(filter),
    };
    let mut output = run_batch_editor(
        project,
        &editor,
        &log,
        &[
            "-runTests",
            "-testPlatform",
            "PlayMode",
            "-testFilter",
            &escaped_filter,
            "-testResults",
            &project_argument(&report),
        ],
        deadline_at,
        canceled,
    )?;
    if expected_cases.is_some() && output.timed_out {
        return Err("UNITY_PLAYMODE_TIMEOUT: the batch Editor exceeded the PlayMode deadline.".into());
    }
    let matched = nunit_filter(&escaped_filter).unwrap_or_default();
    let report_bytes = (|| {
        let metadata = fs::symlink_metadata(&report).ok()?;
        if !metadata.is_file() || metadata.len() > 4 * 1024 * 1024 {
            return None;
        }
        fs::read(report).ok()
    })();
    let summary = report_bytes.as_deref().and_then(nunit_report_summary);
    let diagnostics = fs::File::open(&log).ok()
        .map(|file| batch_compile_diagnostics(project, file)).unwrap_or_default();
    if expected_cases.is_some() && diagnostics.is_empty() {
        match summary.as_ref().map(|(total, _)| *total) {
            Some(0) => return Err("UNITY_PLAYMODE_CASES_UNAVAILABLE: the batch Editor ran no matching PlayMode cases.".into()),
            None if batch_graphics_unavailable(&log) => return Err("UNITY_PLAYMODE_GRAPHICS_UNAVAILABLE: the batch Editor could not initialize a graphics device for PlayMode.".into()),
            None => return Err("UNITY_PLAYMODE_REPORT_UNAVAILABLE: the batch Editor did not produce a fresh PlayMode report.".into()),
            _ => {}
        }
    }
    let verified = report_bytes
        .as_deref()
        .filter(|_| output.success)
        .and_then(|bytes| parse_nunit_passing_cases(bytes, &matched))
        .filter(|names| expected_cases.is_none_or(|expected| exact_case_names(names, expected)));
    output.unity_test_reports = Some(match &verified {
        Some(names) => json!([{ "status": "verified", "passed": names.len(), "testCaseNames": names }]),
        None => json!([{ "status": "fresh_nonempty_passing_report_unavailable" }]),
    });
    output.stdout = match verified {
        Some(names) => format!("PlayMode: {} matching tests passed ({filter}).", names.len()),
        None => summary.map(|(_, summary)| summary)
            .unwrap_or_else(|| {
                format!("PlayMode did not return a fresh nonempty passing report for {filter}.")
            }),
    };
    if !diagnostics.is_empty() {
        output.success = false;
        output.stderr = serde_json::to_string(&diagnostics).unwrap_or_default();
    }
    Ok(output)
}

fn batch_graphics_unavailable(log: &Path) -> bool {
    let mut bytes = Vec::new();
    if fs::File::open(log).and_then(|file| file.take(512 * 1024).read_to_end(&mut bytes)).is_err() {
        return false;
    }
    String::from_utf8_lossy(&bytes).lines().map(str::trim).any(|line| matches!(line,
        "Failed to initialize graphics." | "Failed to initialize graphics device." |
        "GfxDevice: Failed to create graphics device." | "No compatible graphics device found."))
}

fn exact_case_names(actual: &[String], expected: &[String]) -> bool {
    actual.len() == expected.len() && actual.iter().collect::<HashSet<_>>() == expected.iter().collect::<HashSet<_>>()
}

fn fresh_live_report(
    project: &Path,
    path: &Path,
    before: Option<SystemTime>,
    invoked: SystemTime,
) -> Option<Value> {
    let resolved = resolve_workspace_path(project, path, WorkspacePathMode::Existing).ok()?;
    if resolved.path() != path {
        return None;
    }
    let metadata = fs::symlink_metadata(path).ok()?;
    let modified = metadata.modified().ok()?;
    if !metadata.is_file()
        || metadata.len() > 1_048_576
        || modified < invoked
        || before.is_some_and(|stamp| modified <= stamp)
    {
        return None;
    }
    serde_json::from_str(&fs::read_to_string(path).ok()?).ok()
}

fn scene_program(path: &str, root_name: &str, script_path: &str) -> String {
    let path = json!(path);
    let root_name = json!(root_name);
    let script_path = json!(script_path);
    format!(
        r#"
var path = {path};
var absolutePath = System.IO.Path.Combine(UnityEngine.Application.dataPath, path.Substring(7));
if (UnityEditor.EditorApplication.isPlayingOrWillChangePlaymode || UnityEditor.EditorApplication.isCompiling)
    throw new System.InvalidOperationException("The Editor is playing or compiling.");
if (System.IO.File.Exists(absolutePath) || !string.IsNullOrEmpty(UnityEditor.AssetDatabase.AssetPathToGUID(path, UnityEditor.AssetPathToGUIDOptions.OnlyExistingAssets)))
    throw new System.InvalidOperationException("The target scene already exists.");
var script = UnityEditor.AssetDatabase.LoadAssetAtPath<UnityEditor.MonoScript>({script_path});
var componentType = script == null ? null : script.GetClass();
if (componentType == null || componentType.IsAbstract || !typeof(UnityEngine.MonoBehaviour).IsAssignableFrom(componentType))
    throw new System.InvalidOperationException("The script has no compiled concrete MonoBehaviour.");
var active = UnityEngine.SceneManagement.SceneManager.GetActiveScene();
for (int index = 0; index < UnityEngine.SceneManagement.SceneManager.sceneCount; index++)
    if (string.IsNullOrEmpty(UnityEngine.SceneManagement.SceneManager.GetSceneAt(index).path))
        throw new System.InvalidOperationException("Save or close the untitled scene before adding a new scene. Existing scenes are left alone.");
var scene = UnityEditor.SceneManagement.EditorSceneManager.NewScene(UnityEditor.SceneManagement.NewSceneSetup.EmptyScene, UnityEditor.SceneManagement.NewSceneMode.Additive);
try {{
    var root = new UnityEngine.GameObject({root_name});
    UnityEngine.SceneManagement.SceneManager.MoveGameObjectToScene(root, scene);
    var component = root.AddComponent(componentType);
    if (component == null || root.GetComponent(componentType) == null || scene.rootCount != 1)
        throw new System.InvalidOperationException("The scene did not receive the requested component and single root.");
    if (System.IO.File.Exists(absolutePath) || !UnityEditor.SceneManagement.EditorSceneManager.SaveScene(scene, path))
        throw new System.InvalidOperationException("The exact new scene could not be saved.");
    return path;
}} finally {{
    if (active.IsValid() && active.isLoaded) UnityEngine.SceneManagement.SceneManager.SetActiveScene(active);
    if (scene.IsValid() && scene.isLoaded) UnityEditor.SceneManagement.EditorSceneManager.CloseScene(scene, true);
}}
"#
    )
}

fn scene_save_result(project: &Path, pid: u64, path: &str, exit: i32, reply: &Value) -> Result<(), String> {
    // Newer Pipeline versions stream the script's returned path directly.
    // Older ones wrap it in an EvalResponse in the CLI envelope.
    if exit == 0 && (reply.as_str() == Some(path)
        || playmode_command_result(project, pid, reply, true).is_some_and(|result| {
            result["success"] == true && result["result"].as_str() == Some(path)
        }))
    {
        return Ok(());
    }
    let diagnostics: String = reply.get("errors").unwrap_or(reply)
        .to_string().chars().take(2_000).collect();
    Err(format!("UNITY_COMMAND_FAILED: unity create scene (exit {exit}): {diagnostics}"))
}

fn create_scene(
    project: &Path,
    path: &str,
    root_name: &str,
    script_path: &str,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<Value, String> {
    let path = asset_path(path, "unity")?;
    let script_path = asset_path(script_path, "cs")?;
    if root_name.trim().is_empty()
        || root_name.len() > 128
        || root_name.chars().any(char::is_control)
    {
        return Err("UNITY_INVALID_ROOT_NAME: use a nonempty single-line name".to_string());
    }
    let editor = ProjectEditor::read(project)?
        .ok_or_else(|| "UNITY_PROJECT_REQUIRED: ProjectVersion.txt is unavailable".to_string())?;
    let target = resolve_workspace_path(project, path, WorkspacePathMode::AllowMissing)
        .map_err(|error| format!("UNITY_INVALID_ASSET_PATH: {error}"))?;
    let script = resolve_workspace_path(project, script_path, WorkspacePathMode::Existing)
        .map_err(|error| format!("UNITY_SCRIPT_UNAVAILABLE: {error}"))?;
    if target.path() != project.join(path)
        || script.path() != project.join(script_path)
        || !script.path().is_file()
        || !target.path().parent().is_some_and(Path::is_dir)
    {
        return Err("UNITY_INVALID_ASSET_PATH: the script and scene parent must be real paths in this project".to_string());
    }
    if target.path().exists() {
        return Err(
            "UNITY_SCENE_ALREADY_EXISTS: inspect the scene before making further changes"
                .to_string(),
        );
    }
    let EditorRoute::Connected { pid } = editor_route(project, &editor, deadline_at, canceled)? else {
        return Err(
            "UNITY_EDITOR_NOT_READY: open this project in a compatible Pipeline Editor".to_string(),
        );
    };
    let project_path = project_argument(project);
    let compile = compile_connected(project, deadline_at, canceled)?;
    if compile.get("status").and_then(Value::as_str) != Some("passed") {
        return Err(format!("UNITY_COMPILE_FAILED: {compile}"));
    }
    // Compilation can reload the project. Recheck the files and pin the write
    // to the already verified Editor instead of listing unrelated commands.
    if target.revalidate().ok().as_deref() != Some(target.path())
        || script.revalidate().ok().as_deref() != Some(script.path())
        || !script.path().is_file()
        || !target.path().parent().is_some_and(Path::is_dir)
    {
        return Err("UNITY_INVALID_ASSET_PATH: scene or script path changed during compilation".into());
    }
    if target.path().exists() {
        return Err("UNITY_SCENE_ALREADY_EXISTS: inspect the scene before making further changes".into());
    }
    let program = scene_program(path, root_name, script_path);
    let result = run_cli_result(
        project,
        "unity create scene",
        &[
            "command",
            "script",
            "eval",
            "--project-path",
            &project_path,
            "--pid",
            &pid.to_string(),
            "--caller",
            "plugin",
            "--skill",
            "unity-cli",
            "--timeout",
            "25",
            "--code",
            &program,
        ],
        available_time(deadline_at, canceled, 30)?,
        Some(canceled),
    ).and_then(|(exit, reply)| scene_save_result(project, pid, path, exit, &reply));
    if let Err(error) = &result {
        if target.path().exists() {
            return Err(format!("UNITY_SCENE_RESULT_UNCERTAIN: {error}. The target now exists. Inspect it before continuing."));
        }
    }
    result?;
    if target.revalidate().ok().as_deref() != Some(target.path())
        || !fs::symlink_metadata(target.path())
            .is_ok_and(|metadata| metadata.is_file() && metadata.len() > 0)
    {
        return Err("UNITY_SCENE_RESULT_UNCERTAIN: the CLI did not verify the new scene. Inspect it before continuing.".to_string());
    }
    let version = fs::read(target.path())
        .map(|bytes| format!("sha256-{:x}", Sha256::digest(bytes)))
        .map_err(|error| format!("UNITY_SCENE_RESULT_UNCERTAIN: {error}"))?;
    Ok(
        json!({"success": true, "path": path, "version": version, "scriptPath": script_path,
        "changedPaths": [path], "warnings": compile.get("warnings")}),
    )
}

#[tauri::command]
pub async fn unity_create_scene(
    state: State<'_, WorkspaceState>,
    workspace: String,
    path: String,
    root_name: String,
    script_path: String,
    operation_id: String,
    deadline_at: u64,
) -> Result<Value, String> {
    if workspace.trim().is_empty() {
        return Err("UNITY_PROJECT_REQUIRED: no admitted workspace".to_string());
    }
    let project: PathBuf = resolve_workspace_root(&state, Some(workspace))?;
    let canceled = editor_cancellation(&operation_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = get_workspace_write_lock()
            .lock()
            .map_err(|_| "Workspace write lock is unavailable".to_string())?;
        let result = create_scene(
            &project,
            &path,
            &root_name,
            &script_path,
            deadline_at,
            &canceled,
        );
        if let Ok(mut active) = editor_cancellations().lock() {
            active.remove(&operation_id);
        }
        result
    })
    .await
    .map_err(|error| format!("UNITY_SCENE_TASK_FAILED: {error}"))?
}

#[tauri::command]
pub async fn unity_probe_editor(
    state: State<'_, WorkspaceState>,
    workspace: String,
    project_root: Option<String>,
    operation_id: String,
    deadline_at: u64,
) -> Result<Value, String> {
    if workspace.trim().is_empty() {
        return Err("UNITY_PROJECT_REQUIRED".to_string());
    }
    let workspace = resolve_workspace_root(&state, Some(workspace))?;
    let canceled = editor_cancellation(&operation_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let result = (|| {
            let requested = Path::new(project_root.as_deref().unwrap_or("."));
            if requested.is_absolute() {
                return Err("UNITY_INVALID_PROJECT_ROOT".into());
            }
            let project = resolve_workspace_path(&workspace, requested, WorkspacePathMode::Existing)
                .map_err(|_| "UNITY_INVALID_PROJECT_ROOT".to_string())?;
            let project = project.path();
            if !same_lexical_path(project, &workspace.join(requested)) {
                return Err("UNITY_INVALID_PROJECT_ROOT".into());
            }
            let Some(editor) = ProjectEditor::read(project)? else {
                return Ok(json!({"route": "unavailable"}));
            };
            inspect_editor_check_permission(&workspace, "unity status")?;
            if project != workspace {
                inspect_editor_check_permission(project, "unity status")?;
            }
            let route = editor_route(project, &editor, deadline_at, &canceled)?;
            Ok(match route {
                EditorRoute::Connected { pid } => json!({"route": "connected", "pid": pid, "version": editor.version}),
                EditorRoute::Closed => json!({"route": "closed", "version": editor.version}),
            })
        })();
        if let Ok(mut active) = editor_cancellations().lock() {
            active.remove(&operation_id);
        }
        result
    })
    .await
    .map_err(|error| format!("UNITY_EDITOR_PROBE_FAILED: {error}"))?
}

#[tauri::command]
pub async fn unity_cli_catalog(
    state: State<'_, WorkspaceState>,
    workspace: String,
    editor_version: String,
    operation_id: String,
    deadline_at: u64,
) -> Result<Value, String> {
    if workspace.trim().is_empty() {
        return Err("UNITY_PROJECT_REQUIRED: no admitted workspace".into());
    }
    let project = resolve_workspace_root(&state, Some(workspace))?;
    let canceled = editor_cancellation(&operation_id)?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        run_unity_cli_catalog(&project, &editor_version, deadline_at, &canceled)
    })
    .await;
    if let Ok(mut active) = editor_cancellations().lock() {
        active.remove(&operation_id);
    }
    result.map_err(|_| "UNITY_CLI_CATALOG_UNAVAILABLE".to_string())?
}

#[tauri::command]
pub async fn unity_cli_console(
    state: State<'_, WorkspaceState>,
    workspace: String,
    editor_version: String,
    expected_pid: Option<u64>,
    operation_id: String,
    deadline_at: u64,
) -> Result<Value, String> {
    if workspace.trim().is_empty() {
        return Err("UNITY_PROJECT_REQUIRED: no admitted workspace".to_string());
    }
    let project = resolve_workspace_root(&state, Some(workspace))?;
    let canceled = editor_cancellation(&operation_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let result = run_unity_cli_console(
            &project,
            &editor_version,
            expected_pid,
            deadline_at,
            &canceled,
        );
        if let Ok(mut active) = editor_cancellations().lock() {
            active.remove(&operation_id);
        }
        result
    })
    .await
    .map_err(|error| format!("UNITY_CONSOLE_TASK_FAILED: {error}"))?
}

#[tauri::command]
pub async fn capture_unity_game_view(
    state: State<'_, WorkspaceState>,
    workspace: String,
    operation_id: Option<String>,
    deadline_at: Option<u64>,
) -> Result<Value, String> {
    if workspace.trim().is_empty() {
        return Ok(game_view::unavailable("Open the Unity project in MAIN before capturing Game View."));
    }
    let project = resolve_workspace_root(&state, Some(workspace))?;
    let canceled = match operation_id.as_deref() {
        Some(operation_id) => editor_cancellation(operation_id)?,
        None => Arc::new(AtomicBool::new(false)),
    };
    tauri::async_runtime::spawn_blocking(move || {
        let result = run_unity_game_view_capture(&project, deadline_at, &canceled);
        if let Some(operation_id) = operation_id {
            if let Ok(mut active) = editor_cancellations().lock() {
                active.remove(&operation_id);
            }
        }
        result
    })
    .await
    .map_err(|error| format!("UNITY_GAME_VIEW_TASK_FAILED: {error}"))
}

#[tauri::command]
pub async fn unity_official_mcp(
    state: State<'_, WorkspaceState>,
    workspace: String,
    editor_version: String,
    expected_pid: Option<u64>,
    call: Option<Value>,
    console_observation: Option<bool>,
    operation_id: String,
    deadline_at: u64,
) -> Result<Value, String> {
    if workspace.trim().is_empty() {
        return Err("UNITY_PROJECT_REQUIRED: no admitted workspace".into());
    }
    let project = resolve_workspace_root(&state, Some(workspace))?;
    let canceled = editor_cancellation(&operation_id)?;
    let result = run_unity_official_mcp(
        project,
        editor_version,
        expected_pid,
        call,
        console_observation.unwrap_or(false),
        deadline_at,
        canceled,
    )
    .await;
    if let Ok(mut active) = editor_cancellations().lock() {
        active.remove(&operation_id);
    }
    result
}

pub fn run_unity_compile_project(
    project: &Path,
    defer_closed: bool,
    kind: &str,
    targets: &[String],
    expected_versions: &HashMap<String, Option<String>>,
    shader_import_targets: Option<&[String]>,
    console_binding: Option<&UnityConsoleCheckBinding>,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<Value, String> {
    match kind {
        "dotnet_csharp" if console_binding.is_none() && shader_import_targets.is_none() => {
            if targets.iter().any(|path| !path.to_ascii_lowercase().ends_with(".cs")) {
                return Err("DOTNET_INVALID_TARGET: only C# source changes can be verified offline.".into());
            }
            let mut result = run_scoped_csharp_check(project, kind, false, targets, expected_versions,
                None, deadline_at, canceled)?;
            result["source"] = json!("dotnet_roslyn");
            Ok(result)
        }
        "csharp" => run_scoped_csharp_check(project, kind, defer_closed, targets, expected_versions,
            console_binding, deadline_at, canceled),
        "csharp_baseline" => {
            let binding = console_binding
                .filter(|binding| binding.editor_pid > 0 && !binding.editor_version.trim().is_empty())
                .ok_or("UNITY_BASELINE_BINDING_REQUIRED: a live project Editor binding is required.")?;
            // Retained Console rows only suggest source paths. The bound Editor
            // can still report current compiler diagnostics if no path was found.
            if targets.iter().any(|target| {
                let path = Path::new(target);
                !is_unity_asset_path(path)
                    || !path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| ext.eq_ignore_ascii_case("cs"))
            }) {
                return Err("UNITY_INVALID_BASELINE_TARGET: expected Unity C# source paths.".into());
            }
            run_scoped_csharp_check(project, "csharp", true, targets, expected_versions,
                Some(binding), deadline_at, canceled)
        }
        "shader_import" => run_editor_check_in_workspace(project, project, defer_closed, kind, targets,
            expected_versions, shader_import_targets, console_binding, deadline_at, canceled),
        _ => Err("UNITY_INVALID_CHECK_KIND".to_string()),
    }
}

#[tauri::command]
pub async fn unity_compile_project(
    state: State<'_, WorkspaceState>,
    workspace: String,
    defer_closed: bool,
    check_kind: Option<String>,
    targets: Option<Vec<String>>,
    expected_versions: Option<HashMap<String, Option<String>>>,
    shader_import_targets: Option<Vec<String>>,
    console_binding: Option<UnityConsoleCheckBinding>,
    operation_id: String,
    deadline_at: u64,
) -> Result<Value, String> {
    if workspace.trim().is_empty() {
        return Err("UNITY_PROJECT_REQUIRED: no admitted workspace".to_string());
    }
    let project = resolve_workspace_root(&state, Some(workspace))?;
    let canceled = editor_cancellation(&operation_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let result = run_unity_compile_project(
            &project, defer_closed, check_kind.as_deref().unwrap_or("csharp"), targets.as_deref().unwrap_or_default(),
            &expected_versions.unwrap_or_default(), shader_import_targets.as_deref(), console_binding.as_ref(), deadline_at, &canceled,
        );
        if let Ok(mut active) = editor_cancellations().lock() {
            active.remove(&operation_id);
        }
        result
    })
    .await
    .map_err(|error| format!("UNITY_COMPILE_TASK_FAILED: {error}"))?
}

#[tauri::command]
pub async fn unity_test_project(
    state: State<'_, WorkspaceState>,
    workspace: String,
    approved_command: String,
    permission_approval: Option<crate::harness::permissions::ShellPermissionApproval>,
    console_binding: Option<UnityConsoleCheckBinding>,
    expected_versions: Option<HashMap<String, Option<String>>>,
    expectation: Option<UnityPlayModeExpectation>,
    operation_id: String,
    deadline_at: u64,
) -> Result<TerminalCommandOutput, String> {
    if workspace.trim().is_empty() {
        return Err("UNITY_PROJECT_REQUIRED: no admitted workspace".to_string());
    }
    let project = resolve_workspace_root(&state, Some(workspace))?;
    let canceled = editor_cancellation(&operation_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let result = run_scoped_unity_test_project(&project, &approved_command, permission_approval.as_ref(), console_binding.as_ref(),
            expected_versions.as_ref(), expectation.as_ref(), deadline_at, &canceled);
        if let Ok(mut active) = editor_cancellations().lock() {
            active.remove(&operation_id);
        }
        result
    }).await.map_err(|error| format!("UNITY_PLAYMODE_TASK_FAILED: {error}"))?
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnityPlayModeExpectation {
    editor_version: Option<String>,
    test_case_names: Vec<String>,
    test_source_paths: Vec<String>,
}

#[doc(hidden)]
pub fn run_unity_test_project(
    project: &Path,
    approved_command: &str,
    permission_approval: Option<&crate::harness::permissions::ShellPermissionApproval>,
    console_binding: Option<&UnityConsoleCheckBinding>,
    expected_versions: Option<&HashMap<String, Option<String>>>,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<TerminalCommandOutput, String> {
    run_scoped_unity_test_project(project, approved_command, permission_approval, console_binding,
        expected_versions, None, deadline_at, canceled)
}

#[doc(hidden)]
pub fn run_scoped_unity_test_project(
    project: &Path,
    approved_command: &str,
    permission_approval: Option<&crate::harness::permissions::ShellPermissionApproval>,
    console_binding: Option<&UnityConsoleCheckBinding>,
    expected_versions: Option<&HashMap<String, Option<String>>>,
    expectation: Option<&UnityPlayModeExpectation>,
    deadline_at: u64,
    canceled: &AtomicBool,
) -> Result<TerminalCommandOutput, String> {
    let filter = managed_playmode_filter(approved_command)
        .ok_or_else(|| "UNITY_PLAYMODE_COMMAND_INVALID: expected the reviewed exact project PlayMode command".to_string())?;
    crate::harness::permissions::PermissionGuard::from_workspace(project)
        .and_then(|guard| guard.validate_with_approval(approved_command, permission_approval))
        .map_err(|error| error.to_string())?;
    let expected_cases = expectation.map(|value| value.test_case_names.as_slice());
    if expected_cases.is_some_and(|names| names.is_empty() || names.len() > 128 ||
        names.iter().collect::<HashSet<_>>().len() != names.len() || names.iter().any(|name|
            name.len() > 500 || name.contains(';') || name.chars().any(char::is_control) ||
            !name.strip_prefix(filter).is_some_and(|tail| tail.starts_with('.') && tail.len() > 1))) {
        return Err("UNITY_PLAYMODE_COMMAND_INVALID: invalid exact PlayMode test case names.".into());
    }
    if expectation.is_some() && expected_versions.is_none_or(HashMap::is_empty) {
        return Err("UNITY_CHECK_TARGET_CHANGED: the PlayMode check has no admitted project file versions.".into());
    }
    let admitted_editor = if let Some(expectation) = expectation {
        if expectation.test_source_paths.is_empty() || expectation.test_source_paths.len() > 32 ||
            expectation.test_source_paths.iter().any(|path| !is_unity_asset_path(Path::new(path)) || !path.to_ascii_lowercase().ends_with(".cs") ||
                !expected_versions.and_then(|versions| versions.get(path)).is_some_and(Option::is_some)) {
            return Err("UNITY_CHECK_TARGET_CHANGED: a PlayMode test source has no admitted file version.".into());
        }
        let editor = ProjectEditor::read(project)?.ok_or("UNITY_PROJECT_REQUIRED: no bound test project")?;
        if expectation.editor_version.as_ref().is_some_and(|expected| &editor.version != expected) {
            return Err("UNITY_PROJECT_VERSION_CHANGED: the PlayMode project version differs from the admitted version.".into());
        }
        Some(editor)
    } else {
        None
    };
    let verify = || {
        if let Some(admitted) = &admitted_editor {
            if !ProjectEditor::read(project)?.is_some_and(|editor|
                editor.version == admitted.version && editor.tuanjie_version == admitted.tuanjie_version) {
                return Err("UNITY_PROJECT_VERSION_CHANGED: the PlayMode project version changed during verification.".into());
            }
        }
        if let Some(binding) = console_binding {
            let editor = ProjectEditor::read(project)?.ok_or("UNITY_PROJECT_REQUIRED: no bound test project")?;
            if editor.version != binding.editor_version ||
                !matches!(editor_route(project, &editor, deadline_at, canceled)?, EditorRoute::Connected { pid } if pid == binding.editor_pid) {
                return Err("UNITY_EDITOR_INSTANCE_CHANGED: the bound PlayMode Editor changed.".to_string());
            }
        }
        if let Some(versions) = expected_versions {
            let targets: Vec<String> = versions.keys().cloned().collect();
            if workspace_check_versions(project, &targets, expectation.is_none())?.iter().any(|target| {
                target.get("path").and_then(Value::as_str).and_then(|path| versions.get(path))
                    .is_none_or(|expected| target.get("version") != Some(&json!(expected)))
            }) { return Err("UNITY_CHECK_TARGET_CHANGED: a file changed around PlayMode verification.".to_string()); }
        }
        Ok(())
    };
    verify()?;
    if let Some(expectation) = expectation {
        if !playmode_evidence::contains_declared_fixture(project, &expectation.test_source_paths, filter) {
            return Err("UNITY_PLAYMODE_CASES_UNAVAILABLE: the exact suite does not appear in the admitted PlayMode test sources.".into());
        }
    }
    let output = test_project_playmode(project, filter, expected_cases, deadline_at, canceled)?;
    verify()?;
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::trusted_execution::inspect_shell_command_in_workspace;

    const REPORT: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<test-run total="1" passed="1" failed="0" skipped="0" inconclusive="0" result="Passed">
  <test-suite><test-case result="Passed" fullname="Fixture.SceneLoads" /></test-suite>
</test-run>"#;

    #[test]
    fn identifies_cli_versions_that_predate_official_mcp_tool_groups() {
        assert_eq!(
            unsupported_unity_mcp_cli_version("1.0.0-beta.14\n").as_deref(),
            Some("1.0.0-beta.14")
        );
        assert_eq!(
            unsupported_unity_mcp_cli_version(r#"{"data":{"version":"0.9.0"}}"#).as_deref(),
            Some("0.9.0")
        );
        for output in [
            "1.0.0+build",
            r#"{"data":{"version":"1.1.0"}}"#,
            "1.2.0-beta.4",
            "unknown version format",
        ] {
            assert!(unsupported_unity_mcp_cli_version(output).is_none(), "{output}");
        }
    }

    #[test]
    fn pipeline_package_diagnosis_requires_one_exact_running_project() {
        let fixture = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(fixture.path()).unwrap();
        let unrelated = fs::canonicalize(elsewhere.path()).unwrap();
        let editor = ProjectEditor::parse("m_EditorVersion: 6000.7.0f1").unwrap();
        let mut listing = json!({"success": true, "data": {"instances": [
            {"projectPath": unrelated, "editorVersion": "6000.7.0f1", "pid": 10, "hasPipeline": true},
            {"projectPath": root, "editorVersion": "6000.7.0f1", "pid": 11, "hasPipeline": false}
        ]}});
        assert_eq!(pipeline_package_installed(&root, &editor, &listing), Some(false));
        listing["data"]["instances"][1]["hasPipeline"] = json!(true);
        assert_eq!(pipeline_package_installed(&root, &editor, &listing), Some(true));
        let duplicate = listing["data"]["instances"][1].clone();
        let rows = listing["data"]["instances"].as_array_mut().unwrap();
        rows.push(duplicate);
        assert_eq!(pipeline_package_installed(&root, &editor, &listing), None);
        listing["data"]["instances"][1]["editorVersion"] = json!("6000.7.0b1");
        listing["data"]["instances"][2]["pid"] = json!(0);
        assert_eq!(pipeline_package_installed(&root, &editor, &listing), None);
    }

    #[test]
    fn csharp_readiness_wait_is_for_explicit_transient_statuses_and_honors_cancellation() {
        for code in ["STATUS_NOT_READY", "STATUS_PIPELINE_LOAD_PENDING"] {
            assert!(unity_status_is_starting(&json!({"success": false, "errors": [{"code": code}]})));
        }
        for code in ["STATUS_NO_INSTANCES", "STATUS_ALL_UNREACHABLE", "STATUS_SAFE_MODE", "STATUS_BLOCKED_BY_DIALOG"] {
            assert!(!unity_status_is_starting(&json!({"success": false, "errors": [{"code": code}]})));
        }
        let project = tempfile::tempdir().unwrap();
        let editor = ProjectEditor::parse("m_EditorVersion: 6000.7.0f1").unwrap();
        let canceled = AtomicBool::new(true);
        let result = wait_for_ready_editor(project.path(), project.path(), &editor, 42, u64::MAX, &canceled);
        assert!(result.unwrap_err().starts_with("UNITY_OPERATION_CANCELED:"));
    }

    #[test]
    fn csharp_readiness_probes_honor_outer_workspace_permissions() {
        let fixture = tempfile::tempdir().unwrap();
        let workspace = fixture.path();
        let project = workspace.join("NestedUnity");
        fs::create_dir(&project).unwrap();
        fs::create_dir(workspace.join(".MAIN")).unwrap();
        fs::write(
            workspace.join(".MAIN/permissions.yaml"),
            "shell:\n  deny:\n    - unity status --until-ready\n  ask:\n    - unity editors running\n",
        ).unwrap();

        let editor = ProjectEditor::parse("m_EditorVersion: 6000.7.0f1").unwrap();
        let canceled = AtomicBool::new(true);
        assert!(inspect_editor_check_permission(workspace, "unity status").is_ok());
        assert!(inspect_editor_check_permission(&project, "unity status --until-ready").is_ok());
        let error = wait_for_ready_editor(workspace, &project, &editor, 42, u64::MAX, &canceled)
            .unwrap_err();
        assert!(error.starts_with("UNITY_COMPILE_POLICY_DENIED:"));
        assert_eq!(running_editor_inventory(workspace, &project, u64::MAX, &canceled).unwrap(), None);
        let error = running_editor_inventory(&project, &project, u64::MAX, &canceled).unwrap_err();
        assert!(error.starts_with("UNITY_OPERATION_CANCELED:"));
    }

    #[test]
    fn cli_console_reports_retained_coverage_separately_from_editor_counts() {
        let mut envelope = json!({"data": {"command": "console get", "result": {
            "entries": [
                {"level": "error", "logType": "Error", "message": "Assets/Fixture.cs(3,7): error CS1002: ; expected", "seq": 4},
                {"level": "warn", "message": "Fixture warning"}
            ],
            "session": "fixture", "cursor": 5,
            "counts": {"error": 1, "warn": 1},
            "dropped": false,
            "reset": false,
            "groundTruth": {"compiling": false, "seeded": true, "consoleErrors": 1, "consoleWarnings": 1}
        }}});
        let result = cli_console_result(&envelope).unwrap();
        assert_eq!(result.pointer("/data/truncated"), Some(&Value::Bool(false)));
        assert_eq!(result.pointer("/data/consoleEvidence"), Some(&json!({
            "rowSource": "retained", "retainedWindowComplete": true, "retainedErrors": 1,
            "retainedWarnings": 1, "session": "fixture", "cursor": 5
        })));
        assert_eq!(result.pointer("/data/items/0/seq"), Some(&json!(4)));
        assert_eq!(
            result.pointer("/data/items/1/type").and_then(Value::as_str),
            Some("Warning")
        );

        envelope["data"]["result"]["groundTruth"]["consoleErrors"] = json!(0);
        let current = cli_console_result(&envelope).unwrap();
        assert_eq!(current.pointer("/data/truncated"), Some(&Value::Bool(false)));
        assert_eq!(current.pointer("/data/groundTruth/consoleErrors"), Some(&json!(0)));
        envelope["data"]["result"]["dropped"] = json!(true);
        assert_eq!(cli_console_result(&envelope).unwrap().pointer("/data/truncated"), Some(&Value::Bool(true)));
        envelope["data"]["result"]["entries"] = json!([{"level": "error"}]);
        assert!(cli_console_result(&envelope).is_none());
    }

    #[test]
    fn unity_source_fragment_returns_no_compiler_verdict_for_service_base_fixture() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(fixture.path()).unwrap();
        fs::create_dir_all(root.join("Assets")).unwrap();
        let source = "Assets/ServiceBase.cs".to_string();
        fs::write(root.join(&source), "namespace Fixture { class ServiceBase : MonoBehaviour {} }").unwrap();
        assert!(probe_unity_source_fragment(&root).unwrap());
        let canceled = AtomicBool::new(false);
        let result = run_editor_check(&root, false, "csharp", std::slice::from_ref(&source), &HashMap::new(), None, u64::MAX, &canceled).unwrap();
        assert_eq!(result["status"], "project_fragment");
        assert!(result.get("editor").is_none());
        assert!(result.get("errorCount").is_none());
        fs::write(root.join(&source), "namespace Fixture { class ServiceBase {} }").unwrap();
        assert!(!probe_unity_source_fragment(&root).unwrap());
        let ordinary = run_editor_check(&root, false, "csharp", &[source], &HashMap::new(), None, u64::MAX, &canceled).unwrap();
        assert_eq!(ordinary["status"], "not_unity_project");
    }

    #[test]
    fn unity_fragment_probe_distinguishes_a_complete_project_before_running_editor() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path();
        fs::create_dir(root.join("Assets")).unwrap();
        fs::write(root.join("Assets/Fixture.cs"), "using UnityEngine;\npublic class Fixture : MonoBehaviour {}").unwrap();
        fs::create_dir(root.join("ProjectSettings")).unwrap();
        fs::write(root.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.6.5f1\n").unwrap();
        assert!(!probe_unity_source_fragment(root).unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn unity_layout_probe_does_not_open_a_special_project_descriptor() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(fixture.path()).unwrap();
        fs::create_dir(root.join("ProjectSettings")).unwrap();
        let path = root.join("ProjectSettings/ProjectVersion.txt");
        assert!(Command::new("mkfifo").arg(&path).status().unwrap().success());
        assert!(!probe_unity_source_fragment(&root).unwrap());
        assert!(ProjectEditor::read(&root).is_err());
    }

    #[test]
    fn nested_unity_check_binds_the_exact_project_before_editor_dispatch() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(fixture.path()).unwrap();
        let target = "Game/Assets/Player.cs".to_string();
        let other = "Other/Assets/Player.cs".to_string();
        for project in ["Game", "Other"] {
            fs::create_dir_all(root.join(project).join("ProjectSettings")).unwrap();
            fs::create_dir_all(root.join(project).join("Assets")).unwrap();
            fs::write(root.join(project).join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.6.5f1\n").unwrap();
            fs::write(root.join(project).join("Assets/Player.cs"), "using UnityEngine; class Player : MonoBehaviour {}").unwrap();
        }
        assert_eq!(csharp_target_project(&root, &target).unwrap(), root.join("Game"));
        let canceled = AtomicBool::new(false);
        let stale = HashMap::from([(target.clone(), Some(format!("sha256-{}", "a".repeat(64))))]);
        let bound = run_scoped_csharp_check(&root, "csharp", false, std::slice::from_ref(&target), &stale, None, u64::MAX, &canceled).unwrap();
        assert_eq!(bound["projectRoot"], "Game");
        assert_eq!(bound["status"], "unavailable");
        assert!(bound["message"].as_str().unwrap().starts_with("UNITY_CHECK_TARGET_CHANGED:"));
        let editor = UnityConsoleCheckBinding { editor_version: "6000.6.5f1".into(), editor_pid: 42 };
        let wrong_root = run_unity_compile_project(
            &root, false, "csharp", std::slice::from_ref(&target), &HashMap::new(),
            None, Some(&editor), u64::MAX, &canceled,
        ).unwrap();
        assert_eq!(wrong_root["status"], "unavailable");
        assert!(wrong_root["message"].as_str().unwrap().starts_with("UNITY_EDITOR_INSTANCE_CHANGED:"));
        let wrong_version = UnityConsoleCheckBinding { editor_version: "6000.6.5f2".into(), editor_pid: 42 };
        let drift = run_unity_compile_project(
            &root.join("Game"), false, "csharp", &["Assets/Player.cs".into()], &HashMap::new(),
            None, Some(&wrong_version), u64::MAX, &canceled,
        ).unwrap();
        assert_eq!(drift["status"], "unavailable");
        assert!(drift["message"].as_str().unwrap().starts_with("UNITY_EDITOR_INSTANCE_CHANGED:"));
        let mixed = run_scoped_csharp_check(&root, "csharp", false, &[target, other], &HashMap::new(), None, u64::MAX, &canceled).unwrap();
        assert!(mixed["message"].as_str().unwrap().starts_with("UNITY_MULTIPLE_PROJECT_TARGETS:"));
        assert!(csharp_target_project(&root, "../Game/Assets/Player.cs").is_err());
    }

    #[test]
    fn offline_compiler_needs_project_inputs_and_current_versions_even_when_unbound() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(fixture.path()).unwrap();
        let project = root.join("Game");
        fs::create_dir_all(project.join("ProjectSettings")).unwrap();
        fs::create_dir_all(project.join("Assets")).unwrap();
        fs::write(project.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.6.5f1\n").unwrap();
        fs::write(project.join("Assets/Logic.cs"), "class Logic {}").unwrap();
        let target = "Game/Assets/Logic.cs".to_owned();
        let check = |expected| run_unity_compile_project(
            &root, false, "dotnet_csharp", std::slice::from_ref(&target), &expected,
            None, None, u64::MAX, &AtomicBool::new(false),
        ).unwrap();
        let missing = check(HashMap::new());
        assert_eq!(missing["source"], "dotnet_roslyn");
        assert_eq!(missing["kind"], "csharp");
        assert_eq!(missing["projectRoot"], "Game");
        assert_eq!(missing["status"], "unavailable");
        assert!(missing.get("editor").is_none());
        assert!(missing["message"].as_str().unwrap().starts_with("DOTNET_PROJECT_UNAVAILABLE"));
        let stale = check(HashMap::from([(target.clone(), Some(format!("sha256-{}", "a".repeat(64))))]));
        assert!(stale["message"].as_str().unwrap().starts_with("UNITY_CHECK_TARGET_CHANGED:"));
    }

    #[test]
    fn compiler_baseline_requires_a_binding_and_scopes_optional_source_hints() {
        let fixture = tempfile::tempdir().unwrap();
        let project = fs::canonicalize(fixture.path()).unwrap();
        fs::create_dir_all(project.join("ProjectSettings")).unwrap();
        fs::create_dir_all(project.join("Assets")).unwrap();
        fs::write(project.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.6.5f1\n").unwrap();
        fs::write(project.join("Assets/Player.cs"), "class Player {}").unwrap();
        let canceled = AtomicBool::new(false);
        let check = |targets: &[String], expected: &HashMap<String, Option<String>>, binding: Option<&UnityConsoleCheckBinding>| {
            run_unity_compile_project(&project, false, "csharp_baseline", targets, expected,
                None, binding, u64::MAX, &canceled)
        };
        let empty = HashMap::new();
        assert!(check(&[], &empty, None).unwrap_err().starts_with("UNITY_BASELINE_BINDING_REQUIRED:"));
        let original = UnityConsoleCheckBinding { editor_version: "6000.6.5f1".into(), editor_pid: 42 };
        assert!(check(&["Assets/Tests.asmdef".into()], &empty, Some(&original))
            .unwrap_err().starts_with("UNITY_INVALID_BASELINE_TARGET:"));

        let outdated = UnityConsoleCheckBinding { editor_version: "6000.6.5f2".into(), editor_pid: 42 };
        let drift = check(&[], &empty, Some(&outdated)).unwrap();
        assert_eq!(drift["kind"], "csharp");
        assert_eq!(drift["projectRoot"], ".");
        assert_eq!(drift["status"], "unavailable");
        assert!(drift["message"].as_str().unwrap().starts_with("UNITY_EDITOR_INSTANCE_CHANGED:"));

        let target = "Assets/Player.cs".to_string();
        let stale = HashMap::from([(target.clone(), Some(format!("sha256-{}", "a".repeat(64))))]);
        let rejected = check(&[target], &stale, Some(&original)).unwrap();
        assert_eq!(rejected["status"], "unavailable");
        assert!(rejected["message"].as_str().unwrap().starts_with("UNITY_CHECK_TARGET_CHANGED:"));
    }

    #[test]
    fn editor_deadline_expiry_is_distinct_from_user_cancellation() {
        let canceled = AtomicBool::new(false);
        assert!(available_time(0, &canceled, 1).unwrap_err().starts_with("UNITY_OPERATION_TIMEOUT:"));
        canceled.store(true, Ordering::Release);
        assert!(available_time(u64::MAX, &canceled, 1).unwrap_err().starts_with("UNITY_OPERATION_CANCELED:"));
    }

    #[test]
    fn engine_and_exact_editor_version_come_from_the_project() {
        let unity = ProjectEditor::parse("m_EditorVersion: 6000.6.5f1\n").unwrap();
        assert_eq!(unity.name(), "Unity");
        assert!(unity.matches_binary_version("6000.6.5f1"));
        assert!(!unity.matches_binary_version("6000.6.5f10"));
        let tuanjie =
            ProjectEditor::parse("m_EditorVersion: 2022.3.62t16\nm_TuanjieEditorVersion: 1.10.4\n")
                .unwrap();
        assert_eq!(tuanjie.name(), "Tuanjie");
        assert!(tuanjie.matches_binary_version("2022.3.62t16.git.tuanjie/1.10/staging.11212648"));
        assert!(!tuanjie.matches_binary_version("2022.3.62t12"));
        assert!(ProjectEditor::parse("m_EditorVersion: ../../Unity").is_err());
        assert!(
            ProjectEditor::parse("m_EditorVersion: 2022.3.62t16\nm_TuanjieEditorVersion: ")
                .is_err()
        );
    }

    #[test]
    fn tuanjie_lock_prevents_batch_when_the_lock_state_is_inconclusive() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(fixture.path()).unwrap();
        let editor =
            ProjectEditor::parse("m_EditorVersion: 2022.3.62t16\nm_TuanjieEditorVersion: 1.10.4")
                .unwrap();
        let canceled = AtomicBool::new(false);
        assert!(project_editor_closed(&root, &editor, u64::MAX, &canceled));
        fs::create_dir_all(root.join("Temp/TuanjieLockfile")).unwrap();
        assert!(!project_editor_closed(&root, &editor, u64::MAX, &canceled));
    }

    #[test]
    fn connected_shader_import_requires_the_same_instance_and_completed_file_set() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(fixture.path()).unwrap();
        let editor = ProjectEditor::parse("m_EditorVersion: 6000.6.5f1").unwrap();
        let status = json!({"data":{"instances":[
            {"project":root, "version":"6000.6.5f0", "pid":99},
            {"project":root, "version":"6000.6.5f1", "pid":42}
        ]}});
        assert_eq!(exact_editor_instance(&root, &editor, &status), Some(42));
        let target = "Assets/Atmosphere.shader".to_string();
        let paths = std::slice::from_ref(&target);
        let mut result = json!({"success":true,"data":{"target":{"projectPath":root},"result":{
            "success":true,"result":{"pid":42,"imports":[
                {"path":target,"completed":true,"diagnostics":[{"line":17,"message":"Couldn't open include file."}]}
            ]}
        }}});
        assert!(connected_shader_import_result(&root, 99, paths, &result).is_none());
        let failed = connected_shader_import_result(&root, 42, paths, &result).unwrap();
        assert_eq!(failed["status"], "failed");
        assert_eq!(failed["diagnostics"][0]["file"], target);
        result["data"]["result"]["result"]["imports"][0]["diagnostics"] = json!([]);
        assert_eq!(
            connected_shader_import_result(&root, 42, paths, &result).unwrap()["status"],
            "passed"
        );
        result["data"]["result"]["result"]["imports"][0]["completed"] = json!(false);
        assert_eq!(
            connected_shader_import_result(&root, 42, paths, &result).unwrap()["status"],
            "unavailable"
        );
    }

    #[test]
    fn editor_check_rejects_changed_committed_bytes_before_connecting() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(fixture.path()).unwrap();
        fs::create_dir(root.join("Assets")).unwrap();
        fs::create_dir(root.join("ProjectSettings")).unwrap();
        fs::write(
            root.join("ProjectSettings/ProjectVersion.txt"),
            "m_EditorVersion: 6000.6.5f1",
        )
        .unwrap();
        fs::write(root.join("Assets/Changed.cs"), "different contents").unwrap();
        let path = "Assets/Changed.cs".to_string();
        let expected = HashMap::from([(path.clone(), Some(format!("sha256-{}", "b".repeat(64))))]);
        let result = run_editor_check(
            &root,
            false,
            "csharp",
            &[path],
            &expected,
            None,
            u64::MAX,
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(result["status"], "unavailable");
        assert!(result["message"]
            .as_str()
            .unwrap()
            .contains("UNITY_CHECK_TARGET_CHANGED"));
    }

    #[test]
    fn connected_compiler_preserves_count_before_limiting_diagnostics() {
        let mut envelope = json!({"command": "recompile", "data": {
            "status": "completed", "failed": true, "errors": vec![json!({"code":"CS1002"}); 15]
        }});
        for count in [15, 21] {
            let result = connected_compilation_result(Path::new("/fixture"), 6, &envelope).unwrap();
            assert_eq!(result["errorCount"], count);
            assert_eq!(result["diagnostics"].as_array().unwrap().len(), 12);
            envelope["data"]["summary"] = json!({"errors":21});
        }
    }

    #[test]
    fn compile_failure_keeps_structured_source_diagnostics() {
        let envelope = json!({"success": false, "command": "recompile", "data": {
            "status": "completed", "failed": true, "errors": [{
                "file": "Assets/Tests/BreakoutTests.cs", "line": 88, "column": 10, "code": "CS0246",
                "message": "The type or namespace name UnityTest could not be found."
            }]
        }});
        let root = Path::new("/fixture");
        let result = connected_compilation_result(root, 6, &envelope).unwrap();
        assert_eq!(result.get("status").and_then(Value::as_str), Some("failed"));
        assert_eq!(
            result
                .pointer("/diagnostics/0/line")
                .and_then(Value::as_u64),
            Some(88)
        );
        let log = b"Assets/Tests/BreakoutTests.cs(88,10): error CS0246: Missing reference\n";
        let result = batch_compile_diagnostics(root, &log[..]);
        assert_eq!(
            result[0].get("code").and_then(Value::as_str),
            Some("CS0246")
        );
        assert_eq!(
            managed_playmode_filter("unity test . --mode PlayMode --filter BreakoutTests"),
            Some("BreakoutTests")
        );
        assert!(managed_playmode_filter(
            "unity test . --mode PlayMode --filter BreakoutTests && echo ok"
        )
        .is_none());
    }

    #[test]
    fn playmode_command_result_checks_envelopes_and_requires_a_pinned_stream() {
        let root = tempfile::tempdir().unwrap();
        let project = fs::canonicalize(root.path()).unwrap();
        let status = json!({"status":"no_tests", "message":"No test run in progress"});
        let list = json!({"Mode":"PlayMode", "Count":0, "Tests":[], "success":true, "result":null});
        let start = json!({"success":true,"Mode":"PlayMode","StatusPath":"Temp/pipeline_test_status.json","FilterApplied":"testName: Example.Tests"});
        for output in [&status, &list, &start] {
            assert_eq!(playmode_command_result(&project, 24, output, true), Some(output));
            assert!(playmode_command_result(&project, 24, output, false).is_none());
        }
        let mut envelope = json!({"success":true,"data":{"target":{"projectPath":project,"pid":24},"result":status}});
        assert_eq!(playmode_command_result(&project, 24, &envelope, false), Some(&status));
        assert!(playmode_command_result(&project, 25, &envelope, true).is_none());
        envelope["data"]["target"]["projectPath"] = json!(project.join("different"));
        assert!(playmode_command_result(&project, 24, &envelope, true).is_none());
        assert!(playmode_command_result(&project, 24, &json!({"status":"completed", "success":false}), true).is_none());
        assert!(playmode_command_result(&project, 24, &json!({"status":"completed", "target":{"projectPath":"/elsewhere"}}), true).is_none());
    }

    #[test]
    fn managed_playmode_rejects_drift_before_testing() {
        let root = tempfile::tempdir().unwrap();
        let project = fs::canonicalize(root.path()).unwrap();
        fs::create_dir(project.join("Assets")).unwrap();
        fs::create_dir(project.join("ProjectSettings")).unwrap();
        fs::write(project.join("Assets/TestFixture.cs"), "class TestFixture {}").unwrap();
        fs::write(project.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.6.5f1\n").unwrap();
        let command = "unity test . --mode PlayMode --filter Example.TestFixture";
        let approval = crate::harness::permissions::ShellPermissionApproval {
            command: command.to_string(), approved_at_ms: None, scope: Some("once".into()), rules: Vec::new(), risk_level: None,
        };
        let canceled = AtomicBool::new(false);
        let previous = UnityConsoleCheckBinding { editor_version: "6000.6.4f1".into(), editor_pid: 24 };
        let changed_editor = run_unity_test_project(&project, command, Some(&approval), Some(&previous), None, u64::MAX, &canceled).err();
        assert!(changed_editor.as_deref().is_some_and(|error| error.starts_with("UNITY_EDITOR_INSTANCE_CHANGED")), "{changed_editor:?}");
        let expected = HashMap::from([("Assets/TestFixture.cs".into(), Some(format!("sha256-{}", "a".repeat(64))))]);
        let changed_file = run_unity_test_project(&project, command, Some(&approval), None, Some(&expected), u64::MAX, &canceled).err();
        assert!(changed_file.as_deref().is_some_and(|error| error.starts_with("UNITY_CHECK_TARGET_CHANGED")), "{changed_file:?}");
    }

    #[test]
    fn managed_playmode_graphics_failure_requires_a_native_marker() {
        let root = tempfile::tempdir().unwrap();
        let log = root.path().join("editor.log");
        fs::write(&log, "Fixture assertion: expected a graphics device\n").unwrap();
        assert!(!batch_graphics_unavailable(&log));
        fs::write(&log, "Initialize engine version: 6000.6.5f1\nFailed to initialize graphics device.\n").unwrap();
        assert!(batch_graphics_unavailable(&log));
    }

    #[test]
    #[ignore = "requires the disposable TestCli restart fixture and Unity 6000.6.5f1"]
    fn managed_playmode_checks_exact_testcli_restart_cases() {
        let project = fs::canonicalize(std::env::var_os("MAIN_DISPOSABLE_UNITY_FIXTURE").unwrap()).unwrap();
        assert_eq!(fs::read_to_string(project.join(".main-unity-disposable")).unwrap().trim(), "isolated test workspace");
        let route = std::env::var("MAIN_FIXTURE_EDITOR_ROUTE").unwrap();
        let source = "Assets/Tests/PlayMode/RestartAcceptance.cs".to_string();
        let paths = vec![source.clone(), "Assets/Tests/PlayMode/Main.Breakout.Tests.asmdef".into(),
            "Assets/Scripts/Breakout/Bootstrap.cs".into(), "Assets/Scripts/Breakout/GameController.cs".into()];
        let expected_versions = editor_check_versions(&project, &paths).unwrap().iter().map(|entry| (
            entry["path"].as_str().unwrap().to_string(), Some(entry["version"].as_str().unwrap().to_string()),
        )).collect();
        let filter = "MainBreakoutAcceptance.RestartAcceptance";
        let approved_command = format!("unity test . --mode PlayMode --filter {filter}");
        let approval = crate::harness::permissions::ShellPermissionApproval {
            command: approved_command.clone(), approved_at_ms: None, scope: Some("once".into()), rules: Vec::new(), risk_level: None,
        };
        let expectation = UnityPlayModeExpectation {
            editor_version: Some("6000.6.5f1".into()), test_source_paths: vec![source],
            test_case_names: vec![format!("{filter}.KeyboardRestarts"), format!("{filter}.MouseClickRestarts")],
        };
        let deadline_at = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64 + 120_000;
        let output = run_scoped_unity_test_project(&project, &approved_command, Some(&approval), None,
            Some(&expected_versions), Some(&expectation), deadline_at, &AtomicBool::new(false)).unwrap();
        assert!(output.success, "{}\n{}", output.stdout, output.stderr);
        if route == "connected" {
            let result: Value = serde_json::from_str(&output.stdout).unwrap();
            let cases = result.pointer("/data/result/results").and_then(Value::as_array).unwrap();
            assert!(cases.iter().all(|case| case.get("status").or_else(|| case.get("Status")).and_then(Value::as_str) == Some("Passed")), "{result}");
            let observed = cases.iter().map(|case| case.get("fullName").or_else(|| case.get("FullName"))
                .and_then(Value::as_str).unwrap().to_string()).collect::<Vec<_>>();
            assert!(exact_case_names(&observed, &expectation.test_case_names));
        } else {
            assert_eq!(output.unity_test_reports.unwrap()[0]["testCaseNames"], json!(expectation.test_case_names));
        }
    }

    #[test]
    #[ignore = "launches a matching batch Editor on a newly created disposable project"]
    fn disposable_project_batch_compiles_bad_then_fixed_csharp() {
        let version = std::env::var("MAIN_DISPOSABLE_EDITOR_VERSION").unwrap();
        let tuanjie = std::env::var("MAIN_DISPOSABLE_TUANJIE_VERSION").ok();
        let root = tempfile::tempdir().unwrap();
        let root_path = fs::canonicalize(root.path()).unwrap();
        fs::create_dir(root_path.join("Assets")).unwrap();
        fs::create_dir(root_path.join("Packages")).unwrap();
        fs::create_dir(root_path.join("ProjectSettings")).unwrap();
        let mut version_file = format!("m_EditorVersion: {version}\n");
        if let Some(tuanjie) = tuanjie {
            version_file.push_str(&format!("m_TuanjieEditorVersion: {tuanjie}\n"));
        }
        fs::write(
            root_path.join("ProjectSettings/ProjectVersion.txt"),
            version_file,
        )
        .unwrap();
        fs::write(
            root_path.join("Packages/manifest.json"),
            r#"{"dependencies":{}}"#,
        )
        .unwrap();
        assert_disposable_csharp_results(&root_path, "closed");
    }

    #[test]
    #[ignore = "requires a disposable project with a connected Pipeline Editor"]
    fn disposable_connected_editor_compiles_bad_then_fixed_csharp() {
        let project =
            fs::canonicalize(std::env::var_os("MAIN_DISPOSABLE_UNITY_FIXTURE").unwrap()).unwrap();
        assert_eq!(
            fs::read_to_string(project.join(".main-unity-disposable"))
                .unwrap()
                .trim(),
            "isolated test workspace",
        );
        assert_disposable_csharp_results(&project, "connected");
    }

    fn assert_disposable_csharp_results(project: &Path, route: &str) {
        let target = "Assets/CompileProbe.cs".to_string();
        let target_path = project.join(&target);
        let canceled = AtomicBool::new(false);
        for (content, expected) in [
            (
                "public class CompileProbe { public MissingFixtureType Value; }",
                "failed",
            ),
            (
                "public class CompileProbe { public int Value => 7; }",
                "passed",
            ),
        ] {
            fs::write(&target_path, content).unwrap();
            let version = format!("sha256-{:x}", Sha256::digest(content.as_bytes()));
            let versions = HashMap::from([(target.clone(), Some(version.clone()))]);
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_millis() as u64;
            let result = run_editor_check(
                project,
                false,
                "csharp",
                std::slice::from_ref(&target),
                &versions,
                None,
                now + 150_000,
                &canceled,
            )
            .unwrap();
            assert_eq!(result["status"], expected, "{result}");
            assert_eq!(result["editor"], route);
            if route == "connected" {
                assert!(result["editorPid"].as_u64().unwrap() > 0);
            }
            assert_eq!(result["targets"][0]["version"], version);
            if expected == "failed" {
                assert_eq!(result["diagnostics"][0]["file"], target, "{result}");
                assert_eq!(result["diagnostics"][0]["code"], "CS0246", "{result}");
            }
        }
    }

    #[test]
    #[ignore = "requires a disposable project with a connected Pipeline Editor"]
    fn disposable_connected_editor_imports_bad_then_fixed_shader() {
        let project =
            fs::canonicalize(std::env::var_os("MAIN_DISPOSABLE_UNITY_FIXTURE").unwrap()).unwrap();
        assert_eq!(
            fs::read_to_string(project.join(".main-unity-disposable"))
                .unwrap()
                .trim(),
            "isolated test workspace",
        );
        let target = "Assets/ImportProbe.shader".to_string();
        let source = r#"Shader "Fixture/ImportProbe" {
            SubShader { Pass {
                CGPROGRAM
                #pragma vertex vert
                #pragma fragment frag
                INJECT_INCLUDE
                float4 vert(float4 position : POSITION) : SV_POSITION { return position; }
                float4 frag() : SV_Target { return float4(1, 0, 0, 1); }
                ENDCG
            } }
        }"#;
        let canceled = AtomicBool::new(false);
        for (include, expected) in [
            ("#include \"MAIN_MissingShaderFixture.hlsl\"", "failed"),
            ("", "passed"),
        ] {
            let content = source.replace("INJECT_INCLUDE", include);
            fs::write(project.join(&target), &content).unwrap();
            let version = format!("sha256-{:x}", Sha256::digest(content.as_bytes()));
            let versions = HashMap::from([(target.clone(), Some(version.clone()))]);
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_millis() as u64;
            let result = run_editor_check(
                &project,
                false,
                "shader_import",
                std::slice::from_ref(&target),
                &versions,
                None,
                now + 100_000,
                &canceled,
            )
            .unwrap();
            assert_eq!(result["status"], expected, "{result}");
            assert_eq!(result["editor"], "connected");
            assert!(result["editorPid"].as_u64().unwrap() > 0);
            assert_eq!(result["targets"][0]["version"], version);
            if expected == "failed" {
                assert_eq!(result["diagnostics"][0]["file"], target, "{result}");
                assert_eq!(
                    result["diagnostics"][0]["code"], "SHADER_IMPORT",
                    "{result}"
                );
            }
        }
    }

    #[test]
    #[ignore = "requires a disposable Unity or Tuanjie project with the fixture PlayMode suite"]
    fn project_editor_compiles_and_verifies_playmode() {
        let project =
            fs::canonicalize(std::env::var_os("MAIN_DISPOSABLE_UNITY_FIXTURE").unwrap()).unwrap();
        assert_eq!(
            fs::read_to_string(project.join(".main-unity-disposable"))
                .unwrap()
                .trim(),
            "isolated test workspace"
        );
        let route = std::env::var("MAIN_FIXTURE_EDITOR_ROUTE").unwrap();
        let deadline = || {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_millis() as u64
                + 120_000
        };
        let canceled = AtomicBool::new(false);
        let probe = project.join("Assets/CompileProbe.cs");
        fs::write(
            &probe,
            "public class CompileProbe { public MissingFixtureType Value; }",
        )
        .unwrap();
        let failed = run_editor_check(
            &project,
            false,
            "csharp",
            &["Assets/CompileProbe.cs".to_string()],
            &HashMap::new(),
            None,
            deadline(),
            &canceled,
        )
        .unwrap();
        assert_eq!(
            failed.get("status").and_then(Value::as_str),
            Some("failed"),
            "{failed}"
        );
        assert_eq!(
            failed.get("editor").and_then(Value::as_str),
            Some(route.as_str())
        );
        assert_eq!(
            failed
                .pointer("/diagnostics/0/code")
                .and_then(Value::as_str),
            Some("CS0246"),
            "{failed}"
        );
        fs::write(
            &probe,
            "public class CompileProbe { public int Value => 7; }",
        )
        .unwrap();
        let passed = run_editor_check(
            &project,
            false,
            "csharp",
            &["Assets/CompileProbe.cs".to_string()],
            &HashMap::new(),
            None,
            deadline(),
            &canceled,
        )
        .unwrap();
        assert_eq!(
            passed.get("status").and_then(Value::as_str),
            Some("passed"),
            "{passed}"
        );
        let tests =
            test_project_playmode(&project, "FixturePlayModeTests", None, deadline(), &canceled).unwrap();
        assert!(
            tests.success,
            "{}",
            tests.stderr.chars().take(1200).collect::<String>()
        );
        if route == "connected" {
            let data: Value = serde_json::from_str(&tests.stdout).unwrap();
            assert_eq!(
                data.pointer("/data/result/summary/passed")
                    .and_then(Value::as_u64),
                Some(1),
                "{data}"
            );
        } else {
            assert_eq!(
                tests
                    .unity_test_reports
                    .unwrap()
                    .pointer("/0/passed")
                    .and_then(Value::as_u64),
                Some(1)
            );
        }
        let missing = test_project_playmode(
            &project,
            "NoSuchFixturePlayModeSuite",
            None,
            deadline(),
            &canceled,
        )
        .unwrap();
        if route == "connected" {
            assert!(
                serde_json::from_str::<Value>(&missing.stdout)
                    .unwrap()
                    .pointer("/data/result/summary/passed")
                    .and_then(Value::as_u64)
                    .unwrap_or(0)
                    == 0
            );
        } else {
            assert_eq!(
                missing
                    .unity_test_reports
                    .unwrap()
                    .pointer("/0/status")
                    .and_then(Value::as_str),
                Some("fresh_nonempty_passing_report_unavailable")
            );
        }
    }

    #[test]
    #[ignore = "requires a disposable Unity 6 fixture with a connected Pipeline Editor"]
    fn connected_editor_creates_and_verifies_exact_scene() {
        let workspace =
            fs::canonicalize(std::env::var_os("MAIN_DISPOSABLE_UNITY_FIXTURE").unwrap()).unwrap();
        assert_eq!(
            fs::read_to_string(workspace.join(".main-unity-disposable"))
                .unwrap()
                .trim(),
            "isolated test workspace"
        );
        let result = create_scene(
            &workspace,
            "Assets/Scenes/MainFixture.unity",
            "Bootstrap",
            "Assets/Scripts/ProbeBootstrap.cs",
            u64::MAX,
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(result["success"], true);
        assert!(workspace.join("Assets/Scenes/MainFixture.unity").is_file());
        assert!(create_scene(
            &workspace,
            "Assets/Scenes/MainFixture.unity",
            "Bootstrap",
            "Assets/Scripts/ProbeBootstrap.cs",
            u64::MAX,
            &AtomicBool::new(false)
        )
        .unwrap_err()
        .starts_with("UNITY_SCENE_ALREADY_EXISTS"));
    }

    #[test]
    fn nunit_verdict_needs_a_complete_nonempty_pass() {
        assert_eq!(parse_nunit_pass(REPORT.as_bytes(), &[]), Some(1));
        assert_eq!(
            parse_nunit_pass(
                REPORT.as_bytes(),
                &nunit_filter("Fixture;!Unrelated").unwrap()
            ),
            Some(1)
        );
        assert_eq!(
            parse_nunit_pass(REPORT.as_bytes(), &nunit_filter("OtherFixture").unwrap()),
            None
        );
        assert_eq!(
            parse_nunit_pass(
                REPORT.as_bytes(),
                &nunit_filter("Fixture;!SceneLoads").unwrap()
            ),
            None
        );
        for bad in [
            REPORT.replace("total=\"1\"", "total=\"0\""),
            REPORT.replace("failed=\"0\"", "failed=\"1\""),
            REPORT.replace("fullname=\"Fixture.SceneLoads\"", ""),
            REPORT.replace("</test-run>", ""),
            REPORT.replace("result=\"Passed\" fullname", "result=\"Skipped\" fullname"),
        ] {
            assert_eq!(parse_nunit_pass(bad.as_bytes(), &[]), None, "{bad}");
        }
    }

    #[test]
    fn batch_verification_uses_the_report_from_this_invocation_only() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let file = root.join("playmode.xml");
        let inspection = inspect_shell_command_in_workspace(
            "unity test . --mode PlayMode --filter Fixture --output playmode.xml",
            &root,
        )
        .unwrap();
        let before = batch_report_expectations(&root, &root, &inspection);
        fs::write(&file, REPORT).unwrap();
        assert_eq!(verify_batch_reports(&root, before).unwrap()[0]["passed"], 1);
        let before = batch_report_expectations(&root, &root, &inspection);
        assert_eq!(
            verify_batch_reports(&root, before).unwrap()[0]["status"],
            "fresh_nonempty_passing_report_unavailable"
        );
        let second = inspect_shell_command_in_workspace(
            "unity test . --mode PlayMode --output missing.xml",
            &root,
        )
        .unwrap();
        let before = batch_report_expectations(&root, &root, &second);
        assert_eq!(
            verify_batch_reports(&root, before).unwrap()[0]["status"],
            "fresh_nonempty_passing_report_unavailable"
        );
    }

    #[test]
    fn scene_save_accepts_only_exact_results_from_the_pinned_editor() {
        let fixture = tempfile::tempdir().unwrap();
        let project = fixture.path().canonicalize().unwrap();
        let scene = "Assets/Level.unity";
        let raw = json!({"success": true, "result": scene});
        assert!(scene_save_result(&project, 7, scene, 0, &json!(scene)).is_ok());
        assert!(scene_save_result(&project, 7, scene, 1, &json!(scene)).is_err());
        assert!(scene_save_result(&project, 7, scene, 0, &raw).is_ok());
        assert!(scene_save_result(&project, 7, "Assets/Other.unity", 0, &raw).is_err());
        let mut envelope = json!({"success": true, "data": {
            "target": {"projectPath": project, "pid": 7}, "result": raw
        }});
        assert!(scene_save_result(&project, 7, scene, 0, &envelope).is_ok());
        assert!(scene_save_result(&project, 8, scene, 0, &envelope).is_err());
        assert!(scene_save_result(project.parent().unwrap(), 7, scene, 0, &envelope).is_err());
        envelope["data"]["result"]["success"] = json!(false);
        assert!(scene_save_result(&project, 7, scene, 0, &envelope).is_err());
    }

    #[test]
    fn scene_target_and_script_are_literal_assets_and_authoring_can_expire() {
        assert_eq!(
            asset_path("Assets/Scenes/Fixture.unity", "unity").unwrap(),
            "Assets/Scenes/Fixture.unity"
        );
        for path in [
            "Assets/../Outside.unity",
            "Assets//Empty.unity",
            "/Assets/Escape.unity",
            "Assets/Scene.cs",
        ] {
            assert!(asset_path(path, "unity").is_err(), "{path}");
        }
        let program = scene_program(
            "Assets/Scene.unity",
            "Root\"; breakout",
            "Assets/Bootstrap.cs",
        );
        assert!(program.contains(r#"new UnityEngine.GameObject("Root\"; breakout")"#));
        assert_eq!(program.matches("SaveScene(scene, path)").count(), 1);
        assert!(available_time(0, &AtomicBool::new(false), 30).is_err());
        assert!(available_time(u64::MAX, &AtomicBool::new(true), 30).is_err());
    }
}
