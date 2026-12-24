//! Run an approved test against exact input bytes in a disposable directory.
//! Staging isolates files, not the privileges of code executed by the user.
mod process;
mod storage;
pub(crate) use storage::recover;

use crate::{
    build_workspace_shell_command,
    harness::permissions::{
        PermissionDecision, PermissionDecisionKind, PermissionGuard, ShellPermissionApproval,
    },
    looks_long_running_shell_command, open_regular_workspace_file, redact_terminal_command_output,
    resolve_workspace_root, terminal_credentials, trusted_execution, TerminalCommandOutput,
    WorkspaceState,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, Read, Write},
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, State};

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
struct Source {
    path: String,
    version: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
struct Fixture {
    path: String,
    content: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    sources: Vec<Source>,
    files: Vec<Fixture>,
    command: String,
    timeout_ms: Option<u64>,
    description: Option<String>,
    expected_stdout: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preflight {
    #[serde(flatten)]
    decision: PermissionDecision,
    request_digest: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Approval {
    #[serde(flatten)]
    shell: ShellPermissionApproval,
    request_digest: String,
}

#[derive(Serialize)]
struct Cleanup {
    verified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    #[serde(flatten)]
    output: TerminalCommandOutput,
    sources: Vec<Source>,
    request_digest: String,
    sources_current: bool,
    cleanup: Cleanup,
    canceled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    launch_error: Option<String>,
}

fn validate_layout(request: &Request) -> Result<(), String> {
    if request.sources.is_empty() && request.files.is_empty() {
        return Err("ISOLATED_TEST_NO_INPUT".into());
    }
    let mut source_paths = HashSet::new();
    for path in request.sources.iter().map(|s| &s.path) {
        if path.contains(['\\', ':'])
            || path.chars().any(char::is_control)
            || path.split('/').any(|part| matches!(part, "" | "." | ".."))
        {
            return Err(format!(
                "ISOLATED_TEST_INVALID_PATH: invalid relative path {:?}; expected distinct relative paths",
                path
            ));
        }
        if !source_paths.insert(Path::new(path)) {
            return Err(format!(
                "ISOLATED_TEST_INVALID_PATH: duplicate relative path {:?}; expected distinct relative paths",
                path
            ));
        }
    }
    let mut paths = source_paths.clone();
    for path in request.files.iter().map(|f| &f.path) {
        if path.contains(['\\', ':'])
            || path.chars().any(char::is_control)
            || path.split('/').any(|part| matches!(part, "" | "." | ".."))
        {
            return Err(format!(
                "ISOLATED_TEST_INVALID_PATH: invalid relative path {:?}; expected distinct relative paths",
                path
            ));
        }
        let parsed = Path::new(path);
        if source_paths.contains(parsed) {
            return Err(format!(
                "ISOLATED_TEST_INVALID_PATH: temporary file {:?} overlaps workspace source; expected distinct relative paths",
                path
            ));
        }
        if !paths.insert(parsed) {
            return Err(format!(
                "ISOLATED_TEST_INVALID_PATH: duplicate relative path {:?}; expected distinct relative paths",
                path
            ));
        }
    }
    if paths
        .iter()
        .any(|path| path.ancestors().skip(1).any(|p| paths.contains(p)))
    {
        return Err("ISOLATED_TEST_PATH_COLLISION".into());
    }
    if request.sources.iter().any(|s| {
        !s.version.strip_prefix("sha256-").is_some_and(|v| {
            v.len() == 64
                && v.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
    }) {
        return Err("ISOLATED_TEST_SOURCE_VERSION_REQUIRED".into());
    }
    Ok(())
}

pub fn inspect(workspace: &Path, request: &Request) -> Result<Preflight, String> {
    validate_layout(request)?;
    if looks_long_running_shell_command(&request.command) {
        return Err("ISOLATED_TEST_LONG_RUNNING: use a finite test command".into());
    }
    let mut decision =
        crate::inspect_workspace_shell_permission(workspace, &request.command, None, false)?;
    if decision
        .segment_decisions
        .iter()
        .any(|s| s.decision == PermissionDecisionKind::Deny)
    {
        decision.decision = PermissionDecisionKind::Deny;
    }
    if decision.decision != PermissionDecisionKind::Deny {
        // Only relative paths make sense before a private working directory exists.
        trusted_execution::inspect_shell_command(&request.command).map_err(|e| {
            terminal_credentials::redact(&format!("TRUSTED_EXECUTION_REJECTED: {e}")).into_owned()
        })?;
        if decision.decision == PermissionDecisionKind::Allow {
            decision.review_reason = Some(
                "Review the test files, source versions and command for this execution.".into(),
            );
        }
        decision.decision = PermissionDecisionKind::Ask;
        decision.requires_approval = true;
        decision.allowed_by = None;
        decision.suggested_rule = None;
        decision.suggested_rules.clear();
    }
    // Bind the approval to this workspace, the entire immutable packet, and
    // the current shell decision. Preflight does not read any source file.
    let mut digest = Sha256::new();
    serde_json::to_writer(
        &mut digest,
        &("run_isolated_test/v1", workspace, request, &decision),
    )
    .map_err(|e| e.to_string())?;
    Ok(Preflight {
        decision,
        request_digest: format!("sha256-{:x}", digest.finalize()),
    })
}

fn authorize(
    workspace: &Path,
    request: &Request,
    approval: Option<&Approval>,
) -> Result<String, String> {
    let check = inspect(workspace, request)?;
    if check.decision.decision == PermissionDecisionKind::Deny {
        return Err("ISOLATED_TEST_DENIED".into());
    }
    let approval = approval
        .filter(|a| {
            a.shell.scope.as_deref() == Some("once")
                && a.shell.command == check.decision.command
                && a.request_digest == check.request_digest
        })
        .ok_or("ISOLATED_TEST_APPROVAL_REQUIRED: approve this exact test request")?;
    PermissionGuard::from_workspace(workspace)
        .and_then(|guard| guard.validate_with_approval(&request.command, Some(&approval.shell)))
        .map_err(|e| terminal_credentials::redact(&e.to_string()).into_owned())?;
    Ok(check.request_digest)
}

fn io_error(error: io::Error) -> String {
    format!("ISOLATED_TEST_IO: {error}")
}

// Hash the very bytes being staged. Checking a path and then reopening it
// for the copy would leave a window to run a different source revision.
fn copy_source(workspace: &Path, source: &Source, mut dest: impl Write) -> Result<(), String> {
    let mut path = workspace.to_path_buf();
    let target = workspace.join(&source.path);
    for part in source.path.split('/') {
        path.push(part);
        storage::plain(&path, path != target)
            .map_err(|e| format!("ISOLATED_TEST_SOURCE_UNAVAILABLE: {}: {e}", source.path))?;
    }
    let mut input = open_regular_workspace_file(&source.path, workspace)?;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = input.read(&mut buffer).map_err(io_error)?;
        if read == 0 {
            break;
        }
        hash.update(&buffer[..read]);
        dest.write_all(&buffer[..read]).map_err(io_error)?;
    }
    if format!("sha256-{:x}", hash.finalize()) != source.version {
        return Err(format!("ISOLATED_TEST_SOURCE_CHANGED: {}", source.path));
    }
    Ok(())
}

fn new_input(work: &Path, relative: &str) -> Result<File, String> {
    let target = work.join(relative);
    let mut parent = work.to_path_buf();
    let mut parts = relative.split('/').peekable();
    while let Some(part) = parts.next() {
        if parts.peek().is_none() {
            break;
        }
        parent.push(part);
        match storage::plain(&parent, true) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                fs::create_dir(&parent).map_err(io_error)?
            }
            result => result.map_err(io_error)?,
        }
    }
    File::create_new(target).map_err(io_error)
}

fn stage(
    workspace: &Path,
    scratch: &Path,
    request: &Request,
) -> Result<std::process::Command, String> {
    let work = scratch.join("work");
    fs::create_dir(&work).map_err(io_error)?;
    for source in &request.sources {
        copy_source(workspace, source, new_input(&work, &source.path)?)?;
    }
    for file in &request.files {
        new_input(&work, &file.path)?
            .write_all(file.content.as_bytes())
            .map_err(io_error)?;
    }
    let prepared =
        trusted_execution::prepare_trusted_shell_execution(&work, &work, &request.command)
            .map_err(|e| {
                terminal_credentials::redact(&format!("TRUSTED_EXECUTION_REJECTED: {e}"))
                    .into_owned()
            })?;
    let mut process = build_workspace_shell_command(request.command.trim());
    process.current_dir(prepared.working_directory());
    // Keep standard tool caches and temporary output disposable too, without
    // putting them in the source tree searched by build-system globs.
    for (name, keys) in [
        ("home", &["HOME", "USERPROFILE", "DOTNET_CLI_HOME"][..]),
        ("temp", &["TMP", "TEMP", "TMPDIR"][..]),
        ("cache", &["XDG_CACHE_HOME", "LOCALAPPDATA"][..]),
        ("config", &["XDG_CONFIG_HOME", "APPDATA"][..]),
        ("data", &["XDG_DATA_HOME"][..]),
        ("nuget", &["NUGET_PACKAGES"][..]),
    ] {
        let dir = scratch.join(name);
        fs::create_dir(&dir).map_err(io_error)?;
        for key in keys {
            process.env(key, &dir);
        }
    }
    process
        .env("DOTNET_CLI_TELEMETRY_OPTOUT", "1")
        .env("DOTNET_NOLOGO", "1")
        .env("MSBUILDDISABLENODEREUSE", "1")
        .env("UseSharedCompilation", "false");
    Ok(process)
}

pub fn execute(
    workspace: &Path,
    cache: &Path,
    request: Request,
    approval: Option<Approval>,
    canceled: &AtomicBool,
) -> Result<Receipt, String> {
    // Only exact-version snapshots leave the workspace. The per-run lease
    // protects all writes without blocking unrelated edits or other tests.
    let request_digest = authorize(workspace, &request, approval.as_ref())?;
    let mut scratch = storage::Scratch::create(cache, workspace).map_err(io_error)?;
    let command = request.command.trim();
    let timeout = Duration::from_millis(request.timeout_ms.unwrap_or(60_000).clamp(100, 600_000));
    let result = stage(workspace, &scratch.path, &request)
        .map(|process| process::capture(process, &scratch, command, timeout, canceled));
    let error = scratch.cleanup_after_process().err().map(io_error);
    if let Some(reason) = &error {
        eprintln!("ISOLATED_TEST_CLEANUP_UNVERIFIED: {reason}");
    }
    let cleanup = Cleanup {
        verified: error.is_none(),
        error,
    };
    let capture = result.map_err(|e| match &cleanup.error {
        Some(reason) => format!("{e}; ISOLATED_TEST_CLEANUP_UNVERIFIED: {reason}"),
        None => e,
    })?;
    let canceled = capture
        .as_ref()
        .err()
        .is_some_and(|e| e == "COMMAND_CANCELED");
    let launch_error = capture
        .as_ref()
        .err()
        .filter(|_| !canceled)
        .map(|e| terminal_credentials::redact(e).into_owned());
    let mut output = capture.unwrap_or_else(|e| TerminalCommandOutput {
        command: command.into(),
        stdout: String::new(),
        stderr: e,
        exit_code: -1,
        success: false,
        timed_out: false,
        duration_ms: 0,
        stdout_truncated: false,
        stderr_truncated: false,
        unity_test_reports: None,
    });
    let sources_current = request
        .sources
        .iter()
        .all(|s| copy_source(workspace, s, io::sink()).is_ok());
    output.success &= sources_current && cleanup.verified;
    Ok(Receipt {
        output: redact_terminal_command_output(output),
        sources: request.sources,
        request_digest,
        sources_current,
        cleanup,
        canceled,
        launch_error,
    })
}

#[tauri::command]
pub(crate) fn isolated_test_preflight(
    state: State<'_, WorkspaceState>,
    workspace: Option<String>,
    request: Request,
) -> Result<Preflight, String> {
    inspect(&resolve_workspace_root(&state, workspace)?, &request)
}

enum Operation {
    EarlyCancel(Instant),
    Active(Arc<AtomicBool>),
}

fn operations() -> &'static Mutex<HashMap<String, Operation>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, Operation>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

struct OperationLease(String, Arc<AtomicBool>);

impl Drop for OperationLease {
    fn drop(&mut self) {
        if let Ok(mut active) = operations().lock() {
            active.remove(&self.0);
        }
    }
}

fn registry(
    id: &str,
) -> Result<std::sync::MutexGuard<'static, HashMap<String, Operation>>, String> {
    if id.len() != 36 || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        return Err("ISOLATED_TEST_INVALID_OPERATION_ID".into());
    }
    let mut active = operations()
        .lock()
        .map_err(|_| "ISOLATED_TEST_REGISTRY_UNAVAILABLE")?;
    active.retain(
        |_, op| !matches!(op, Operation::EarlyCancel(t) if t.elapsed() > Duration::from_secs(600)),
    );
    Ok(active)
}

fn begin(id: String) -> Result<OperationLease, String> {
    let mut active = registry(&id)?;
    if matches!(active.get(&id), Some(Operation::Active(_))) {
        return Err("ISOLATED_TEST_DUPLICATE_OPERATION".into());
    }
    let flag = Arc::new(AtomicBool::new(active.contains_key(&id)));
    active.insert(id.clone(), Operation::Active(flag.clone()));
    Ok(OperationLease(id, flag))
}

#[tauri::command]
pub fn cancel_isolated_test(operation_id: String) -> Result<(), String> {
    let mut active = registry(&operation_id)?;
    match active.get(&operation_id) {
        Some(Operation::Active(flag)) => flag.store(true, Ordering::Release),
        _ => {
            active.insert(operation_id, Operation::EarlyCancel(Instant::now()));
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn run_isolated_test(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    workspace: Option<String>,
    request: Request,
    permission_approval: Option<Approval>,
    operation_id: String,
) -> Result<Receipt, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let cache = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    let lease = begin(operation_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        execute(&workspace, &cache, request, permission_approval, &lease.1)
    })
    .await
    .map_err(|e| format!("ISOLATED_TEST_TASK_FAILED: {e}"))?
}

#[cfg(test)]
mod tests;
