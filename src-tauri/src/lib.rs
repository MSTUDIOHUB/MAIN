use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use glob::{glob, MatchOptions, Pattern};
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use rand::{distributions::Alphanumeric, rngs::OsRng, Rng, RngCore};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, ToSocketAddrs};
use std::path::{Component, Path, PathBuf};
use std::process::{
    Child as ProcessChild, ChildStdin, Command as ProcessCommand, ExitStatus, Stdio,
};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;
use walkdir::WalkDir;

use crate::session_store::diagnostics::{DiagnosticBody, DiagnosticOwner};
use crate::network_guard::{
    is_explicit_local_network_url, AuthorizedNetworkTarget, NetworkGrant, NetworkGuardError,
};
use crate::session_store::{
    CompareAndSwapSessionSnapshotRequest, ImportLegacySnapshotIfAbsentRequest,
    LegacyWorkspaceImportRecord, SessionKey, SessionSnapshotRecord, SessionStore,
    SessionStoreError,
};

#[cfg(unix)]
use std::os::raw::c_int;
#[cfg(unix)]
use std::os::unix::process::CommandExt;

mod agent_skills;
mod canvas_assets;
mod canvas_impact;
#[doc(hidden)]
pub use canvas_impact::scan_canvas_dependencies;
mod canvas_store;
mod canvas_structure;
#[doc(hidden)]
pub use canvas_structure::scan_canvas_structure;
pub mod code_ast;
pub mod critic;
pub mod eval;
pub mod executor;
pub mod harness;
pub mod indexer;
pub mod knowledge;
pub mod plan_documents;
mod legacy_assets;
mod legacy_session_migration;
pub mod mcp;
pub mod memory;
pub mod network_guard;
pub mod planner;
pub mod remote_control;
mod remote_git;
mod remote_pty;
mod remote_tray;
pub mod runtime;
pub mod session_store;
pub mod skill_packages;
mod source_navigation;
#[doc(hidden)]
pub use source_navigation::read_source_navigation_for_harness;
mod system_memory;
pub mod task_graph;
mod terminal_credentials;
mod browser_ephemeral_server;
mod command_capture;
mod command_deadline;
mod command_jobs;
mod command_permission;
pub mod trusted_execution;
#[doc(hidden)]
pub mod isolated_test;
mod unity_assembly_dependencies;
mod unity_editor;
mod unity_cli_update;
#[doc(hidden)]
pub use unity_assembly_dependencies::inspect_unity_assembly_dependencies;
#[doc(hidden)]
pub use unity_cli_update::{apply_unity_cli_update, check_unity_cli_updates};
#[doc(hidden)]
pub use unity_editor::{
    probe_unity_source_fragment, run_scoped_unity_test_project, run_unity_cli_catalog, run_unity_cli_console,
    run_unity_compile_project, run_unity_official_mcp,
    run_unity_test_project, UnityConsoleCheckBinding, UnityPlayModeExpectation,
};
#[doc(hidden)]
pub use unity_editor::run_unity_game_view_capture;
#[doc(hidden)]
pub use unity_editor::canvas_editmode::run_canvas_editmode;
pub mod web_search;
pub mod web_search_config;
mod workspace_engine;
mod workspace_file_assertions;
mod workspace_image;
#[doc(hidden)]
pub use workspace_file_assertions::{check_workspace_files, FileAssertion, FileAssertionResult};

// region: 全局常量与状态

const PTY_BUFFER_LIMIT_BYTES: usize = 512 * 1024;
const PTY_TAIL_DEFAULT_CHARS: usize = 8_000;
const GREP_MATCH_LIMIT: usize = 2000;
const GREP_OUTPUT_LIMIT_BYTES: usize = 512 * 1024;
const COMMAND_OUTPUT_LIMIT_BYTES: usize = 1024 * 1024;
// The Playwright script enforces the user-facing validation budget itself.
// Keep the native supervisor alive briefly after that budget so the script can
// serialize its structured failure and close Chromium instead of being killed
// at the same instant as the inner timeout.
const BROWSER_EVALUATE_CLEANUP_GRACE_MS: u64 = 5_000;
#[cfg(not(target_os = "windows"))]
const LOGIN_SHELL_ENV_TIMEOUT_MS: u64 = 4_000;
#[cfg(not(target_os = "windows"))]
const LOGIN_SHELL_ENV_OUTPUT_LIMIT_BYTES: usize = 256 * 1024;
const DOCUMENT_READER_SCRIPT: &str = include_str!("../Scripts/document_reader.py");
const HTTP_CONNECT_TIMEOUT_SECS: u64 = 15;
const HTTP_SHORT_TIMEOUT_SECS: u64 = 15;
const MODEL_REQUEST_TIMEOUT_SECS: u64 = 30 * 60;
const STREAM_READ_TIMEOUT_SECS: u64 = 15 * 60;
const HTTP_ERROR_BODY_LIMIT_BYTES: usize = 64 * 1024;
const CURL_FALLBACK_OUTPUT_LIMIT_BYTES: usize = 8 * 1024 * 1024;
const CURL_FALLBACK_STDERR_LIMIT_BYTES: usize = 64 * 1024;
const CURL_FALLBACK_SUPERVISOR_GRACE_SECS: u64 = 5;
// This watchdog applies independently to response headers, the first chunk,
// and each subsequent idle gap. It is not a total model-generation or Turn
// duration limit; every received chunk opens a fresh phase window.
const STREAM_PHASE_TIMEOUT_SECS: u64 = 600;
const READ_FILE_WINDOW_DEFAULT_MAX_LINES: usize = 1_000;
const READ_FILE_WINDOW_MAX_LINES: usize = 2_000;
const READ_FILE_WINDOW_DEFAULT_MAX_CHARS: usize = 32_000;
const READ_FILE_WINDOW_MAX_CHARS: usize = 64_000;

#[cfg(unix)]
const SIGTERM_SIGNAL: c_int = 15;
#[cfg(unix)]
const SIGKILL_SIGNAL: c_int = 9;

#[cfg(unix)]
extern "C" {
    fn kill(pid: c_int, sig: c_int) -> c_int;
    fn setpgid(pid: c_int, pgid: c_int) -> c_int;
}

static TERMINAL_ENV_OVERRIDES: OnceLock<HashMap<String, String>> = OnceLock::new();
static WORKSPACE_WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn get_workspace_write_lock() -> &'static Mutex<()> {
    WORKSPACE_WRITE_LOCK.get_or_init(|| Mutex::new(()))
}

// region: 调试日志

const DEBUG_LOG_FILE_NAME: &str = "main-debug.log";
const DEBUG_LOG_MAX_BYTES: u64 = 4 * 1024 * 1024;
const DEBUG_LOG_TRIM_KEEP_BYTES: usize = 3 * 1024 * 1024;
static DEBUG_LOG_WRITE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DebugLogPayload {
    timestamp: String,
    level: String,
    source: String,
    message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DebugLogSnapshot {
    path: String,
    content: String,
    truncated: bool,
}

fn debug_timestamp() -> String {
    let elapsed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_else(|_| Duration::from_secs(0));
    format!("{}.{:03}", elapsed.as_secs(), elapsed.subsec_millis())
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_else(|_| Duration::from_secs(0))
        .as_millis() as u64
}

fn sanitize_log_part(value: &str) -> String {
    let mut result = terminal_credentials::redact(value)
        .replace('\r', "\\r")
        .replace('\n', "\\n")
        .replace('\t', "\\t");
    if result.len() > 8_000 {
        let mut end = 8_000;
        while !result.is_char_boundary(end) {
            end -= 1;
        }
        result.truncate(end);
        result.push_str("...<truncated>");
    }
    result
}

fn debug_log_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_log_dir()
        .map_err(|e| format!("解析调试日志目录失败: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建调试日志目录失败: {e}"))?;
    Ok(dir.join(DEBUG_LOG_FILE_NAME))
}

fn debug_log_tail(bytes: &[u8], max_bytes: usize) -> &[u8] {
    let cut = bytes.len().saturating_sub(max_bytes);
    let tail = &bytes[cut..];
    if cut == 0 || bytes[cut - 1] == b'\n' {
        return tail;
    }
    // Skip the partial first row unless the last row alone exceeds the limit.
    match tail.iter().position(|byte| *byte == b'\n') {
        Some(i) if i + 1 < tail.len() => &tail[i + 1..],
        _ => tail,
    }
}

fn trim_debug_log_file(path: &Path) {
    let Ok(metadata) = fs::metadata(path) else {
        return;
    };
    if metadata.len() <= DEBUG_LOG_MAX_BYTES {
        return;
    }
    let Ok(bytes) = fs::read(path) else {
        return;
    };
    if bytes.len() <= DEBUG_LOG_TRIM_KEEP_BYTES {
        return;
    }
    let _ = fs::write(path, debug_log_tail(&bytes, DEBUG_LOG_TRIM_KEEP_BYTES));
}

fn append_debug_log_line(app: &AppHandle, payload: &DebugLogPayload) -> Result<(), String> {
    let _lock = DEBUG_LOG_WRITE_LOCK.lock().map_err(|_| "调试日志锁不可用")?;
    let path = debug_log_path(app)?;
    let line = format!(
        "[{}] [{}] [{}] {}\n",
        sanitize_log_part(&payload.timestamp),
        sanitize_log_part(&payload.level),
        sanitize_log_part(&payload.source),
        sanitize_log_part(&payload.message),
    );
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("打开调试日志失败: {e}"))?;
    file.write_all(line.as_bytes())
        .map_err(|e| format!("写入调试日志失败: {e}"))?;
    trim_debug_log_file(&path);
    Ok(())
}

fn record_debug_log(app: &AppHandle, level: &str, source: &str, message: impl AsRef<str>) {
    let payload = DebugLogPayload {
        timestamp: debug_timestamp(),
        level: terminal_credentials::redact(level).into_owned(),
        source: terminal_credentials::redact(source).into_owned(),
        message: terminal_credentials::redact(message.as_ref()).into_owned(),
    };
    let _ = append_debug_log_line(app, &payload);
    let _ = app.emit("main-debug-log", payload);
}

#[tauri::command]
fn append_debug_log(
    app: AppHandle,
    level: String,
    source: String,
    message: String,
) -> Result<(), String> {
    let payload = DebugLogPayload {
        timestamp: debug_timestamp(),
        level,
        source,
        message,
    };
    append_debug_log_line(&app, &payload)
}

#[tauri::command]
fn read_debug_log(app: AppHandle, max_bytes: Option<usize>) -> Result<DebugLogSnapshot, String> {
    let _lock = DEBUG_LOG_WRITE_LOCK.lock().map_err(|_| "调试日志锁不可用")?;
    let path = debug_log_path(&app)?;
    if !path.exists() {
        return Ok(DebugLogSnapshot {
            path: path.to_string_lossy().to_string(),
            content: String::new(),
            truncated: false,
        });
    }

    let log = fs::read_to_string(&path).or_else(|_| fs::read(&path).map(|bytes| String::from_utf8_lossy(&bytes).into_owned()))
        .map_err(|e| format!("读取调试日志失败: {e}"))?;
    let redacted = terminal_credentials::redact_history(&log);
    let bytes = redacted.as_bytes();
    let max = max_bytes.unwrap_or(256 * 1024).clamp(1_024, 1024 * 1024);
    Ok(DebugLogSnapshot {
        path: path.to_string_lossy().to_string(),
        content: decode_utf8_lossy_for_display(debug_log_tail(bytes, max)),
        truncated: bytes.len() > max,
    })
}

#[tauri::command]
fn clear_debug_log(app: AppHandle) -> Result<(), String> {
    let _lock = DEBUG_LOG_WRITE_LOCK.lock().map_err(|_| "调试日志锁不可用")?;
    let path = debug_log_path(&app)?;
    fs::write(path, "").map_err(|e| format!("清空调试日志失败: {e}"))
}

fn redact_debug_log_history_at(path: &Path) -> Result<bool, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => metadata,
        Ok(_) => return Err("调试日志路径不是普通文件".to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(format!("读取调试日志元数据失败: {error}")),
    };
    let bytes = fs::read(path).map_err(|error| format!("读取调试日志失败: {error}"))?;
    let original = String::from_utf8_lossy(&bytes);
    let redacted = terminal_credentials::redact_history(&original);
    if redacted == original {
        return Ok(false);
    }
    let parent = path.parent().ok_or("调试日志缺少父目录")?;
    let mut output = tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    output.as_file().set_permissions(metadata.permissions()).map_err(|error| error.to_string())?;
    output.write_all(redacted.as_bytes()).and_then(|_| output.as_file().sync_all()).map_err(|error| error.to_string())?;
    output.persist(path).map_err(|error| error.error.to_string())?;
    Ok(true)
}

#[tauri::command]
async fn finalize_terminal_credential_history_cleanup(app: AppHandle) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let log_changed = {
            let _lock = DEBUG_LOG_WRITE_LOCK.lock().map_err(|_| "调试日志锁不可用")?;
            redact_debug_log_history_at(&debug_log_path(&app)?)?
        };
        // The snapshot CAS ran first. Reclaim old WAL pages once the committed
        // replacement can survive a crash; a busy reader makes this retryable.
        open_project_session_store(&app)?.truncate_maintenance_wal().map_err(project_session_store_error)?;
        Ok(log_changed)
    }).await.map_err(|error| error.to_string())?
}

// endregion

#[derive(Default)]
struct PtyManager {
    sessions: Mutex<HashMap<String, PtySession>>,
}

struct FeishuAdapterManager {
    process: Mutex<Option<FeishuAdapterProcess>>,
    status: Arc<Mutex<FeishuAdapterStatus>>,
}

struct WorkspaceState {
    root: Mutex<PathBuf>,
}

struct FeishuAdapterProcess {
    child: ProcessChild,
    writer: Arc<Mutex<ChildStdin>>,
}

struct PtySession {
    owner_session_key: Option<String>,
    remote_inputs: remote_pty::RemoteInputs,
    opened_remotely: bool,
    master: Box<dyn portable_pty::MasterPty + Send>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    buffer: Arc<Mutex<PtyBuffer>>,
    child: Box<dyn portable_pty::Child + Send>,
    workspace: PathBuf,
    pending_command: String,
    foreground_generation: u64,
    foreground_generation_start_offset: u64,
    delivered_control_ids: HashSet<String>,
}

#[derive(Default)]
struct PtyBuffer {
    bytes: Vec<u8>,
    start_offset: u64,
    // When eviction cuts an argument/value pair, its remaining line can no
    // longer be parsed from the retained bytes. Withhold just that fragment.
    leading_credential_fragment: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PtyReadResult {
    text: String,
    start_offset: u64,
    end_offset: u64,
    truncated: bool,
    buffer_start_offset: u64,
    buffer_end_offset: u64,
    foreground_generation: u64,
    foreground_generation_start_offset: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PtyStatus {
    active: bool,
    running: bool,
    pid: Option<u32>,
    foreground_pid: Option<u32>,
    shell_available: bool,
    foreground_state: String,
    foreground_generation: u64,
    foreground_generation_start_offset: u64,
    exit_code: Option<i32>,
    buffer_start_offset: u64,
    buffer_end_offset: u64,
    buffer_bytes: usize,
    tail: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PtyWriteResult {
    accepted: bool,
    duplicate: bool,
    delivery_state: String,
    foreground_pid: Option<u32>,
    foreground_state: String,
    foreground_generation: u64,
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PtyCloseResult {
    session_key: String,
    closed: bool,
    pid: Option<u32>,
    exit_code: Option<i32>,
}

struct CapturedPipe {
    text: String,
    truncated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalCommandOutput {
    command: String,
    stdout: String,
    stderr: String,
    exit_code: i32,
    timed_out: bool,
    duration_ms: u128,
    success: bool,
    stdout_truncated: bool,
    stderr_truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    unity_test_reports: Option<Value>,
}

struct GitProcessOutput {
    stdout: String,
    stderr: String,
    truncated: bool,
    exit_code: i32,
    timed_out: bool,
    success: bool,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitStatus {
    is_repo: bool,
    git_available: bool,
    repo_root: Option<String>,
    branch: Option<String>,
    upstream: Option<String>,
    ahead: usize,
    behind: usize,
    changed_files: usize,
    insertions: usize,
    deletions: usize,
    untracked_files: usize,
    staged_files: usize,
    unstaged_files: usize,
    conflicted_files: usize,
    clean: bool,
    has_origin: bool,
    error: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitFileEntry {
    path: String,
    status: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitDiffEntry {
    path: String,
    status: String,
    old: String,
    new: String,
    existed: bool,
    full_file: bool,
    binary: bool,
}

struct GitPorcelainEntry {
    path: String,
    original_path: Option<String>,
    status: String,
}

#[derive(Default)]
struct GitBranchInfo {
    branch: Option<String>,
    upstream: Option<String>,
    ahead: usize,
    behind: usize,
}

#[derive(Default)]
struct GitWorktreeCounts {
    changed_files: usize,
    untracked_files: usize,
    staged_files: usize,
    unstaged_files: usize,
    conflicted_files: usize,
}

#[derive(Default)]
struct GitNumstatCounts {
    insertions: usize,
    deletions: usize,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FeishuAdapterStatus {
    status: String,
    running: bool,
    message: String,
    updated_at: u64,
    pid: Option<u32>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FeishuAdapterConfigPayload {
    app_id: String,
    app_secret: String,
    domain: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NodeRuntimeStatus {
    found: bool,
    executable: Option<String>,
    version: Option<String>,
    message: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PtyDataPayload {
    session_key: String,
    chunk: String,
}

impl Default for FeishuAdapterManager {
    fn default() -> Self {
        Self {
            process: Mutex::new(None),
            status: Arc::new(Mutex::new(FeishuAdapterStatus::default())),
        }
    }
}

impl Default for FeishuAdapterStatus {
    fn default() -> Self {
        Self {
            status: "idle".to_string(),
            running: false,
            message: "Feishu adapter is idle.".to_string(),
            updated_at: now_millis(),
            pid: None,
        }
    }
}

impl FeishuAdapterProcess {
    fn shutdown(&mut self) {
        if let Ok(mut writer) = self.writer.lock() {
            let _ = writeln!(writer, "{}", json!({ "type": "stop" }));
            let _ = writer.flush();
        }
        thread::sleep(Duration::from_millis(120));
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl PtySession {
    fn shutdown(&mut self) -> Result<Option<i32>, String> {
        let kill_error = self.child.kill().err();
        let status = self
            .child
            .wait()
            .map_err(|error| format!("等待 PTY 进程退出失败: {error}"))?;
        if let Some(error) = kill_error {
            // A process that exited between removal and kill is still fully
            // reaped by wait() above, so only report kill failure when the
            // resulting status does not provide a terminal observation.
            if self
                .child
                .try_wait()
                .map_err(|wait_error| format!("检查 PTY 进程回收状态失败: {wait_error}"))?
                .is_none()
            {
                return Err(format!("终止 PTY 进程失败: {error}"));
            }
        }
        Ok(Some(status.exit_code() as i32))
    }
}

impl PtyBuffer {
    fn end_offset(&self) -> u64 {
        self.start_offset + self.bytes.len() as u64
    }

    fn append(&mut self, data: &[u8]) {
        self.bytes.extend_from_slice(data);
        if self.bytes.len() > PTY_BUFFER_LIMIT_BYTES {
            let overflow = self.bytes.len() - PTY_BUFFER_LIMIT_BYTES;
            let line_start = self.bytes[..overflow].iter().rposition(|byte| *byte == b'\n').map_or(0, |index| index + 1);
            let line_end = self.bytes[overflow..].iter().position(|byte| *byte == b'\n').map_or(self.bytes.len(), |index| index + overflow);
            let discarded = overflow - line_start;
            self.leading_credential_fragment = (self.leading_credential_fragment && line_start == 0)
                || (discarded > 0 && terminal_credentials::credential_matches(&self.bytes[line_start..line_end]).into_iter()
                    .any(|matched| matched.argument_start < discarded && matched.value.end >= discarded));
            self.bytes.drain(..overflow);
            self.start_offset += overflow as u64;
        }
    }

    fn clear(&mut self) {
        let line_start = self.bytes.iter().rposition(|byte| *byte == b'\n').map_or(0, |index| index + 1);
        let partial_line = &self.bytes[line_start..];
        self.leading_credential_fragment = (self.leading_credential_fragment && line_start == 0)
            || terminal_credentials::credential_matches(partial_line).into_iter().any(|matched| matched.value.end == partial_line.len());
        self.start_offset = self.end_offset();
        self.bytes.clear();
    }

    fn read_all(&self, max_chars: Option<usize>) -> PtyReadResult {
        self.read_since(self.start_offset, max_chars)
    }

    fn read_since(&self, requested_offset: u64, max_chars: Option<usize>) -> PtyReadResult {
        let buffer_end = self.end_offset();
        let mut truncated = false;
        let start_offset = if requested_offset < self.start_offset {
            truncated = true;
            self.start_offset
        } else {
            requested_offset.min(buffer_end)
        };
        let start_idx = (start_offset - self.start_offset) as usize;
        let text = decode_utf8_lossy_for_display(&self.bytes[start_idx..]);

        let (text, truncated_by_chars) = match max_chars {
            Some(max) => take_tail_chars(&text, max.clamp(1, 200_000)),
            None => (text, false),
        };
        let effective_start = if truncated_by_chars {
            buffer_end.saturating_sub(text.len() as u64).max(start_offset)
        } else {
            start_offset
        };

        let effective_idx = (effective_start - self.start_offset) as usize;
        let mut ranges = terminal_credentials::credential_ranges(&self.bytes);
        if self.leading_credential_fragment {
            let leading_end = self.bytes.iter().position(|byte| *byte == b'\n').unwrap_or(self.bytes.len());
            ranges.retain(|range| range.start >= leading_end);
            ranges.insert(0, 0..leading_end);
        }
        let text = if ranges.is_empty() {
            text
        } else {
            decode_utf8_lossy_for_display(&terminal_credentials::redact_window(&self.bytes, effective_idx, &ranges))
        };

        PtyReadResult {
            text,
            start_offset: effective_start,
            end_offset: buffer_end,
            truncated: truncated || truncated_by_chars,
            buffer_start_offset: self.start_offset,
            buffer_end_offset: buffer_end,
            foreground_generation: 0,
            foreground_generation_start_offset: 0,
        }
    }
}

fn read_pty_generation_since(
    buffer: &PtyBuffer,
    requested_offset: u64,
    max_chars: Option<usize>,
    foreground_generation: u64,
    generation_start_offset: u64,
) -> PtyReadResult {
    let mut result = buffer.read_since(requested_offset.max(generation_start_offset), max_chars);
    if requested_offset < generation_start_offset {
        result.truncated = true;
    }
    result.foreground_generation = foreground_generation;
    result.foreground_generation_start_offset = generation_start_offset;
    result
}

fn read_pty_current_generation_view(
    buffer: &PtyBuffer,
    max_chars: Option<usize>,
    foreground_generation: u64,
    generation_start_offset: u64,
) -> PtyReadResult {
    if foreground_generation == 0 {
        return buffer.read_all(max_chars);
    }
    read_pty_generation_since(
        buffer,
        generation_start_offset,
        max_chars,
        foreground_generation,
        generation_start_offset,
    )
}

fn read_pty_generation_tail(
    buffer: &PtyBuffer,
    max_chars: Option<usize>,
    foreground_generation: u64,
    generation_start_offset: u64,
) -> PtyReadResult {
    read_pty_generation_since(
        buffer,
        generation_start_offset,
        Some(max_chars.unwrap_or(PTY_TAIL_DEFAULT_CHARS)),
        foreground_generation,
        generation_start_offset,
    )
}

impl WorkspaceState {
    fn new(root: PathBuf) -> Self {
        Self {
            root: Mutex::new(root),
        }
    }

    fn get_root(&self) -> Result<PathBuf, String> {
        let guard = self
            .root
            .lock()
            .map_err(|_| "无法读取工作区路径：状态锁已损坏".to_string())?;
        Ok(guard.clone())
    }

    fn set_root(&self, root: PathBuf) -> Result<(), String> {
        let mut guard = self
            .root
            .lock()
            .map_err(|_| "无法写入工作区路径：状态锁已损坏".to_string())?;
        *guard = root;
        Ok(())
    }
}

// endregion

// region: 路径安全辅助

fn default_workspace_root() -> Result<PathBuf, String> {
    let configured = std::env::var("LOCAL_AGENT_WORKSPACE").ok();
    let base = match configured {
        Some(root) => PathBuf::from(root),
        None => std::env::current_dir().map_err(|e| format!("无法获取当前目录: {e}"))?,
    };
    base.canonicalize()
        .map_err(|e| format!("无法解析工作区路径: {e}"))
}

fn canonicalize_workspace_dir(path: &str) -> Result<PathBuf, String> {
    let raw = PathBuf::from(path);
    if !raw.exists() {
        return Err("工作区路径不存在".to_string());
    }
    if !raw.is_dir() {
        return Err("工作区路径必须是目录".to_string());
    }
    raw.canonicalize()
        .map_err(|e| format!("无法解析工作区路径: {e}"))
}

fn resolve_workspace_root(
    state: &WorkspaceState,
    workspace: Option<String>,
) -> Result<PathBuf, String> {
    match workspace {
        Some(path) if !path.trim().is_empty() => canonicalize_workspace_dir(path.trim()),
        _ => state.get_root(),
    }
}

// Only an explicit absolute target can opt out of workspace containment.
// The selected workspace (including its permission rules) never changes.
fn file_tool_root<'a>(workspace: &'a Path, path: &'a str, full_access: Option<bool>) -> &'a Path {
    trusted_execution::FileSystemAccess::from_full_access(full_access)
        .root_for(workspace, Path::new(path))
}

fn normalize_pty_session_key(session_key: Option<String>) -> String {
    let raw = session_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("__MAIN_DEFAULT_PTY__");
    sanitize_session_key(raw)
}

fn sanitize_session_key(session_key: &str) -> String {
    let sanitized = session_key
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.' {
                ch
            } else {
                '_'
            }
        })
        .collect::<String>();
    let trimmed = sanitized.trim_matches('_');
    if trimmed.is_empty() {
        "session".to_string()
    } else {
        trimmed.to_string()
    }
}

fn ensure_chat_temp_root(session_key: &str) -> Result<PathBuf, String> {
    let safe_key = sanitize_session_key(session_key);
    let root = std::env::temp_dir()
        .join("MAIN")
        .join(".tmp")
        .join("chat-sessions")
        .join(safe_key);
    fs::create_dir_all(&root).map_err(|e| format!("创建聊天临时目录失败: {e}"))?;
    root.canonicalize()
        .map_err(|e| format!("无法解析聊天临时目录: {e}"))
}

const CHAT_ATTACHMENT_PREFIX: &str = ".MAIN-chat-attachments";

const SUPPORTED_ATTACHMENT_EXTENSIONS: &[&str] = &[
    "txt",
    "log",
    "md",
    "markdown",
    "js",
    "ts",
    "tsx",
    "jsx",
    "py",
    "cs",
    "java",
    "c",
    "cpp",
    "h",
    "hpp",
    "json",
    "yaml",
    "yml",
    "toml",
    "xml",
    "html",
    "css",
    "scss",
    "less",
    "sh",
    "bash",
    "zsh",
    "fish",
    "rs",
    "go",
    "rb",
    "php",
    "swift",
    "kt",
    "dart",
    "lua",
    "sql",
    "graphql",
    "env",
    "gitignore",
    "ignore",
    "pdf",
    "docx",
    "xlsx",
    "xls",
    "csv",
    "tsv",
];

const SUPPORTED_IMAGE_ATTACHMENT_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg"];

fn attachment_extension(path: &Path) -> String {
    path.extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn is_supported_attachment_path(path: &Path) -> bool {
    let ext = attachment_extension(path);
    SUPPORTED_ATTACHMENT_EXTENSIONS.contains(&ext.as_str())
}

fn is_supported_image_attachment_path(path: &Path) -> bool {
    let ext = attachment_extension(path);
    SUPPORTED_IMAGE_ATTACHMENT_EXTENSIONS.contains(&ext.as_str())
}

fn image_attachment_mime(path: &Path) -> &'static str {
    match attachment_extension(path).as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        _ => "application/octet-stream",
    }
}

fn sanitize_attachment_filename(name: &str) -> String {
    let sanitized = name
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '.' || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .collect::<String>();
    let trimmed = sanitized.trim_matches('_');
    if trimmed.is_empty() {
        "attachment".to_string()
    } else {
        trimmed.chars().take(120).collect()
    }
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(((bytes.len() + 2) / 3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);
        output.push(TABLE[(b0 >> 2) as usize] as char);
        output.push(TABLE[(((b0 & 0b0000_0011) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            output.push(TABLE[(((b1 & 0b0000_1111) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            output.push('=');
        }
        if chunk.len() > 2 {
            output.push(TABLE[(b2 & 0b0011_1111) as usize] as char);
        } else {
            output.push('=');
        }
    }
    output
}

fn stable_project_hash(input: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in input.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

fn normalize_workspace_for_sessions(workspace: &str) -> String {
    let trimmed = workspace.trim();
    if trimmed.is_empty() {
        return "__MAIN_GLOBAL_CHAT__".to_string();
    }
    let path = PathBuf::from(trimmed);
    path.canonicalize()
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn session_project_id(workspace_root: &str) -> String {
    let scope = if workspace_root == "__MAIN_GLOBAL_CHAT__" {
        "global".to_string()
    } else {
        workspace_root.to_string()
    };
    format!("p_{}", stable_project_hash(&scope))
}

fn sessions_project_root(
    app: &AppHandle,
    workspace: &str,
) -> Result<(PathBuf, String, String), String> {
    let workspace_root = normalize_workspace_for_sessions(workspace);
    let project_id = session_project_id(&workspace_root);
    let data_root = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("解析应用数据目录失败: {e}"))?
        .join("sessions")
        .join("projects")
        .join(&project_id);
    Ok((data_root, project_id, workspace_root))
}

fn session_id_from_value(value: &Value) -> Result<String, String> {
    let raw = match value {
        Value::Number(number) => number.to_string(),
        Value::String(text) => text.trim().to_string(),
        _ => String::new(),
    };
    let session_id = sanitize_session_key(&raw);
    if session_id.is_empty() || session_id == "session" {
        Err("会话 id 缺失，无法保存记录".to_string())
    } else {
        Ok(session_id)
    }
}

fn session_id_from_object(value: &Value) -> Result<String, String> {
    session_id_from_value(value.get("id").unwrap_or(&Value::Null))
}

fn session_dir(project_root: &Path, session_id: &str) -> PathBuf {
    project_root
        .join("sessions")
        .join(sanitize_session_key(session_id))
}

fn write_text_atomic(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建会话记录父目录失败: {e}"))?;
    }
    let temp_path = path.with_extension("tmp");
    fs::write(&temp_path, content).map_err(|e| format!("写入会话记录临时文件失败: {e}"))?;
    fs::rename(&temp_path, path).map_err(|e| format!("替换会话记录失败: {e}"))
}

fn read_json_file(path: &Path) -> Result<Value, String> {
    let content = fs::read_to_string(path).map_err(|e| format!("读取会话记录失败: {e}"))?;
    serde_json::from_str(&content).map_err(|e| format!("解析会话记录失败: {e}"))
}

fn read_jsonl_file(path: &Path) -> Result<Vec<Value>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let file = File::open(path).map_err(|e| format!("打开会话消息记录失败: {e}"))?;
    let reader = BufReader::new(file);
    let mut rows = Vec::new();
    for (index, line) in reader.lines().enumerate() {
        let line = line.map_err(|e| format!("读取会话消息记录失败: {e}"))?;
        if line.trim().is_empty() {
            continue;
        }
        let value = serde_json::from_str::<Value>(&line)
            .map_err(|e| format!("解析会话消息第 {} 行失败: {e}", index + 1))?;
        rows.push(value);
    }
    Ok(rows)
}

#[derive(Clone, Debug)]
struct SessionTranscript {
    messages: Vec<Value>,
    turns: Vec<Value>,
    recovered_from_agent_messages: bool,
}

fn runtime_array_field(path: &Path, field: &str) -> Result<Vec<Value>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    Ok(read_json_file(path)?
        .get(field)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

fn agent_message_role(value: &Value) -> &str {
    value
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
}

fn agent_message_content(value: &Value) -> String {
    value
        .get("content")
        .or_else(|| value.get("text"))
        .or_else(|| value.get("message"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

fn push_synthetic_turn(
    turns: &mut Vec<Value>,
    turn_id: &mut Option<String>,
    block_ids: &mut Vec<Value>,
    first_user_prompt: &mut String,
    turn_index: usize,
) {
    if let Some(id) = turn_id.take() {
        let title = if first_user_prompt.trim().is_empty() {
            "Recovered conversation".to_string()
        } else {
            first_user_prompt.chars().take(80).collect::<String>()
        };
        turns.push(json!({
            "id": id,
            "userPrompt": first_user_prompt,
            "title": title,
            "mode": "chat",
            "status": "done",
            "summary": title,
            "blockIds": block_ids.clone(),
            "collapsed": false,
            "createdAt": turn_index,
            "recoveredFromAgentMessages": true,
        }));
    }
    block_ids.clear();
    first_user_prompt.clear();
}

fn agent_messages_to_synthetic_transcript(
    agent_messages: Vec<Value>,
    session_id: &str,
) -> (Vec<Value>, Vec<Value>) {
    let mut messages = Vec::new();
    let mut turns = Vec::new();
    let mut current_turn_id: Option<String> = None;
    let mut current_block_ids: Vec<Value> = Vec::new();
    let mut first_user_prompt = String::new();
    let mut turn_index = 0usize;
    let mut block_id = 1usize;

    for message in agent_messages {
        let role = agent_message_role(&message);
        if role == "system" || role.is_empty() {
            continue;
        }

        let content = agent_message_content(&message);
        if content.trim().is_empty() {
            continue;
        }

        if role == "user" || current_turn_id.is_none() {
            if current_turn_id.is_some() {
                push_synthetic_turn(
                    &mut turns,
                    &mut current_turn_id,
                    &mut current_block_ids,
                    &mut first_user_prompt,
                    turn_index,
                );
                turn_index += 1;
            }
            current_turn_id = Some(format!("recovered-{session_id}-{turn_index}"));
            first_user_prompt = if role == "user" {
                content.clone()
            } else {
                String::new()
            };
        }

        let turn_id = current_turn_id
            .clone()
            .unwrap_or_else(|| format!("recovered-{session_id}-{turn_index}"));
        let id = block_id as u64;
        block_id += 1;
        current_block_ids.push(Value::Number(id.into()));

        let block = match role {
            "user" => json!({
                "id": id,
                "turnId": turn_id,
                "type": "user",
                "content": content,
                "recoveredFromAgentMessages": true,
            }),
            "assistant" => json!({
                "id": id,
                "turnId": turn_id,
                "type": "agent",
                "content": content,
                "recoveredFromAgentMessages": true,
            }),
            "tool" => json!({
                "id": id,
                "turnId": turn_id,
                "type": "tool",
                "toolName": message
                    .get("name")
                    .or_else(|| message.get("toolName"))
                    .and_then(Value::as_str)
                    .unwrap_or("tool"),
                "target": message
                    .get("tool_call_id")
                    .or_else(|| message.get("toolCallId"))
                    .and_then(Value::as_str)
                    .unwrap_or(""),
                "status": "done",
                "toolStatus": "executed",
                "message": content,
                "recoveredFromAgentMessages": true,
            }),
            _ => json!({
                "id": id,
                "turnId": turn_id,
                "type": "agent",
                "content": content,
                "recoveredFromAgentMessages": true,
            }),
        };
        messages.push(block);
    }

    if current_turn_id.is_some() && !current_block_ids.is_empty() {
        push_synthetic_turn(
            &mut turns,
            &mut current_turn_id,
            &mut current_block_ids,
            &mut first_user_prompt,
            turn_index,
        );
    }

    (messages, turns)
}

fn read_session_transcript_with_fallback(
    messages_path: &Path,
    turns_path: &Path,
    runtime_path: &Path,
    session_id: &str,
) -> Result<SessionTranscript, String> {
    let messages = read_jsonl_file(messages_path)?;
    let turns = read_jsonl_file(turns_path)?;
    if !messages.is_empty() || !turns.is_empty() {
        return Ok(SessionTranscript {
            messages,
            turns,
            recovered_from_agent_messages: false,
        });
    }

    let runtime_messages = runtime_array_field(runtime_path, "taskFlow")?;
    let runtime_turns = runtime_array_field(runtime_path, "conversationTurns")?;
    if !runtime_messages.is_empty() || !runtime_turns.is_empty() {
        return Ok(SessionTranscript {
            messages: runtime_messages,
            turns: runtime_turns,
            recovered_from_agent_messages: false,
        });
    }

    let agent_messages = runtime_array_field(runtime_path, "agentMessages")?;
    if !agent_messages.is_empty() {
        let (messages, turns) = agent_messages_to_synthetic_transcript(agent_messages, session_id);
        if !messages.is_empty() || !turns.is_empty() {
            return Ok(SessionTranscript {
                messages,
                turns,
                recovered_from_agent_messages: true,
            });
        }
    }

    Ok(SessionTranscript {
        messages: Vec::new(),
        turns: Vec::new(),
        recovered_from_agent_messages: false,
    })
}

fn restore_runtime_transcript_fields(runtime: &mut Value, messages: Vec<Value>, turns: Vec<Value>) {
    if let Some(object) = runtime.as_object_mut() {
        object.insert("taskFlow".to_string(), Value::Array(messages));
        object.insert("conversationTurns".to_string(), Value::Array(turns));
    }
}

fn session_detail_status(dir: &Path) -> &'static str {
    let has_messages = dir.join("messages.jsonl").exists();
    let has_runtime = dir.join("runtime.json").exists();
    if has_messages || has_runtime {
        "ok"
    } else {
        "missing"
    }
}

fn annotate_session_meta(
    mut meta: Value,
    project_id: &str,
    workspace_root: &str,
    dir: &Path,
) -> Value {
    if let Some(object) = meta.as_object_mut() {
        object.insert(
            "projectId".to_string(),
            Value::String(project_id.to_string()),
        );
        object.insert(
            "workspaceRoot".to_string(),
            Value::String(workspace_root.to_string()),
        );
        object.insert(
            "storageStatus".to_string(),
            Value::String(session_detail_status(dir).to_string()),
        );
    }
    meta
}

fn session_sort_numeric(value: &Value, key: &str) -> i64 {
    match value.get(key) {
        Some(Value::Number(number)) => number.as_i64().unwrap_or(0),
        Some(Value::String(text)) => text.trim().parse::<i64>().unwrap_or(0),
        _ => 0,
    }
}

fn session_sort_string(value: &Value, key: &str) -> String {
    match value.get(key) {
        Some(Value::String(text)) => text.trim().to_string(),
        Some(Value::Number(number)) => number.to_string(),
        _ => String::new(),
    }
}

fn sort_sessions_by_recent(sessions: &mut Vec<Value>) {
    sessions.sort_by(|a, b| {
        let a_updated_ms = session_sort_numeric(a, "updatedAtMs");
        let b_updated_ms = session_sort_numeric(b, "updatedAtMs");
        if a_updated_ms != b_updated_ms {
            return b_updated_ms.cmp(&a_updated_ms);
        }

        let a_updated = session_sort_string(a, "updatedAt");
        let b_updated = session_sort_string(b, "updatedAt");
        if a_updated != b_updated {
            return b_updated.cmp(&a_updated);
        }

        let a_date = session_sort_string(a, "date");
        let b_date = session_sort_string(b, "date");
        if a_date != b_date {
            return b_date.cmp(&a_date);
        }

        let a_id_num = session_sort_numeric(a, "id");
        let b_id_num = session_sort_numeric(b, "id");
        if a_id_num != b_id_num {
            return b_id_num.cmp(&a_id_num);
        }

        let a_id = session_sort_string(a, "id");
        let b_id = session_sort_string(b, "id");
        b_id.cmp(&a_id)
    });
}

fn scan_legacy_sessions_for_project(
    project_root: &Path,
    project_id: &str,
    workspace_root: &str,
) -> Result<Vec<Value>, String> {
    let sessions_root = project_root.join("sessions");
    if !sessions_root.is_dir() {
        return Ok(Vec::new());
    }

    let mut sessions = Vec::new();
    for entry in fs::read_dir(&sessions_root).map_err(|e| format!("读取会话目录失败: {e}"))?
    {
        let entry = entry.map_err(|e| format!("读取会话目录项失败: {e}"))?;
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let meta_path = path.join("session.json");
        let meta = if meta_path.exists() {
            read_json_file(&meta_path)?
        } else if path.join("messages.jsonl").exists()
            || path.join("turns.jsonl").exists()
            || path.join("runtime.json").exists()
        {
            let session_id = path
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or("session");
            json!({
                "id": session_id,
                "title": "Recovered Session",
                "date": "",
                "active": false,
                "recoveredFromPartialLegacyWrite": true,
            })
        } else {
            continue;
        };
        sessions.push(annotate_session_meta(
            meta,
            project_id,
            workspace_root,
            &path,
        ));
    }

    sort_sessions_by_recent(&mut sessions);
    Ok(sessions)
}

fn ensure_in_workspace(path: &Path, workspace: &Path) -> Result<(), String> {
    if path.starts_with(workspace) {
        Ok(())
    } else {
        Err("路径越界：禁止访问工作区之外的内容".to_string())
    }
}

fn resolve_workspace_delete_parent(
    parent: &Path,
    workspace: &Path,
) -> Result<Option<PathBuf>, String> {
    let mut probe = parent;
    loop {
        match probe.canonicalize() {
            Ok(canonical) => {
                ensure_in_workspace(&canonical, workspace)?;
                // If an ancestor rather than the requested parent was the first
                // existing path, the requested entry cannot currently exist.
                return Ok((probe == parent).then_some(canonical));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                probe = probe
                    .parent()
                    .ok_or_else(|| "待删除路径没有可解析的父目录".to_string())?;
            }
            Err(error) => return Err(format!("无法解析待删除路径父目录: {error}")),
        }
    }
}

fn remove_workspace_symlink(path: &Path) -> Result<(), String> {
    #[cfg(not(target_os = "windows"))]
    {
        fs::remove_file(path).map_err(|error| format!("删除符号链接失败: {error}"))
    }

    #[cfg(target_os = "windows")]
    {
        // Windows distinguishes file and directory symlinks at deletion time.
        // Both operations remove the reparse point itself rather than its target.
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(file_error) => fs::remove_dir(path).map_err(|dir_error| {
                format!("删除符号链接失败: 文件链接错误 {file_error}; 目录链接错误 {dir_error}")
            }),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeletedWorkspaceEntry {
    changed: bool,
    previous_version: String,
}

impl DeletedWorkspaceEntry {
    fn absent() -> Self {
        Self { changed: false, previous_version: "deleted".into() }
    }
}

fn delete_path_within_workspace(raw_path: &Path, workspace: &Path) -> Result<DeletedWorkspaceEntry, String> {
    delete_path_within_workspace_if_current(raw_path, workspace, None)
}

fn delete_path_within_workspace_if_current(
    raw_path: &Path,
    workspace: &Path,
    expected_version: Option<&str>,
) -> Result<DeletedWorkspaceEntry, String> {
    if raw_path == workspace {
        return Err("禁止删除工作区根目录".to_string());
    }

    let file_name = raw_path
        .file_name()
        .ok_or_else(|| "待删除路径必须指向工作区内的文件或目录".to_string())?;
    let parent = raw_path
        .parent()
        .ok_or_else(|| "待删除路径没有有效父目录".to_string())?;
    let Some(canonical_parent) = resolve_workspace_delete_parent(parent, workspace)? else {
        return Ok(DeletedWorkspaceEntry::absent());
    };
    let delete_path = canonical_parent.join(file_name);

    let metadata = match fs::symlink_metadata(&delete_path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(DeletedWorkspaceEntry::absent()),
        Err(error) => return Err(format!("无法访问待删除路径: {error}")),
    };

    if !metadata.file_type().is_symlink() {
        let canonical_target = delete_path
            .canonicalize()
            .map_err(|error| format!("无法解析待删除路径: {error}"))?;
        ensure_in_workspace(&canonical_target, workspace)?;
        if canonical_target == workspace {
            return Err("禁止删除工作区根目录".to_string());
        }
    }

    // Operate through the already-canonical parent, and re-check it immediately
    // before mutation. This prevents a parent symlink from redirecting deletion
    // outside the workspace. The process-wide write lock serializes MAIN writes;
    // this second check also narrows the remaining external TOCTOU window.
    let current_parent = canonical_parent
        .canonicalize()
        .map_err(|error| format!("删除前无法重新解析父目录: {error}"))?;
    ensure_in_workspace(&current_parent, workspace)?;
    if current_parent != canonical_parent {
        return Err("待删除路径的父目录在删除前发生变化".to_string());
    }

    let metadata = match fs::symlink_metadata(&delete_path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(DeletedWorkspaceEntry::absent()),
        Err(error) => return Err(format!("删除前无法访问目标路径: {error}")),
    };
    if expected_version.is_some() && !metadata.is_file() {
        return Err("WORKSPACE_DELETE_SOURCE_CHANGED: the reviewed path is no longer a regular file".into());
    }
    if metadata.file_type().is_symlink() {
        remove_workspace_symlink(&delete_path)?;
        return Ok(DeletedWorkspaceEntry { changed: true, previous_version: "present".into() });
    }

    let canonical_target = delete_path
        .canonicalize()
        .map_err(|error| format!("删除前无法重新解析目标路径: {error}"))?;
    ensure_in_workspace(&canonical_target, workspace)?;
    if canonical_target == workspace {
        return Err("禁止删除工作区根目录".to_string());
    }

    let previous_version = if let Some(expected_version) = expected_version {
        let source = open_regular_workspace_file(&canonical_target.to_string_lossy(), workspace)
            .map_err(|error| format!("WORKSPACE_DELETE_SOURCE_CHANGED: {error}"))?;
        let mut reader = BufReader::new(source);
        let mut hasher = Sha256::new();
        loop {
            let bytes = reader.fill_buf().map_err(|error| format!("WORKSPACE_DELETE_SOURCE_CHANGED: {error}"))?;
            if bytes.is_empty() {
                break;
            }
            hasher.update(bytes);
            let length = bytes.len();
            reader.consume(length);
        }
        let current_version = format!("sha256-{:x}", hasher.finalize());
        if current_version != expected_version {
            return Err("WORKSPACE_DELETE_SOURCE_CHANGED: the file changed after review".into());
        }
        current_version
    } else if metadata.is_file() && metadata.len() <= 1024 * 1024 {
        File::open(&canonical_target).ok().and_then(|file| {
            let mut bytes = Vec::new();
            file.take(1024 * 1024 + 1).read_to_end(&mut bytes).ok()?;
            (bytes.len() <= 1024 * 1024).then(|| format!("sha256-{:x}", Sha256::digest(&bytes)))
        }).unwrap_or_else(|| "present".into())
    } else {
        "present".into()
    };
    if metadata.is_dir() {
        // std::fs::remove_dir_all does not follow symlinks encountered while
        // walking. The final entry was also checked with symlink_metadata above.
        fs::remove_dir_all(&delete_path).map_err(|error| format!("删除目录失败: {error}"))?;
    } else {
        fs::remove_file(&delete_path).map_err(|error| format!("删除文件失败: {error}"))?;
    }

    Ok(DeletedWorkspaceEntry { changed: true, previous_version })
}

fn resolve_existing_path(input: &str, workspace: &Path) -> Result<PathBuf, String> {
    trusted_execution::resolve_workspace_path(
        workspace,
        input,
        trusted_execution::WorkspacePathMode::Existing,
    )
    .map(|trusted| trusted.path().to_path_buf())
    .map_err(|error| match error {
        trusted_execution::WorkspacePathError::Escape { .. } => {
            format!("READ_PATH_OUT_OF_WORKSPACE: 路径越界，禁止访问工作区之外的内容: {error}")
        }
        trusted_execution::WorkspacePathError::Missing { .. } => {
            format!("READ_TARGET_NOT_FOUND: 目标路径不存在: {error}")
        }
        trusted_execution::WorkspacePathError::NotDirectory { .. } => {
            format!("READ_PARENT_NOT_DIRECTORY: 无法访问，父路径不是目录: {error}")
        }
        trusted_execution::WorkspacePathError::InvalidRoot { .. }
        | trusted_execution::WorkspacePathError::Io { .. } => {
            format!("READ_TARGET_INACCESSIBLE: 无法访问目标路径: {error}")
        }
    })
}

fn resolve_write_path(input: &str, workspace: &Path) -> Result<PathBuf, String> {
    trusted_execution::resolve_workspace_path(
        workspace,
        input,
        trusted_execution::WorkspacePathMode::AllowMissing,
    )
    .map(|trusted| trusted.path().to_path_buf())
    .map_err(|error| format!("写入路径越界或无法访问: {error}"))
}

/// Resolve the destination again immediately before a write. The initial
/// resolver canonicalizes existing parents; this identity check additionally
/// rejects a parent or destination that was replaced by a symlink after that
/// first decision.
fn revalidate_write_path(path: &Path, workspace: &Path) -> Result<PathBuf, String> {
    let current = trusted_execution::resolve_workspace_path(
        workspace,
        path,
        trusted_execution::WorkspacePathMode::AllowMissing,
    )
    .map_err(|error| format!("写入前路径校验失败: {error}"))?;
    if current.path() != path {
        return Err("写入路径在执行前发生变化，已拒绝写入".to_string());
    }
    Ok(current.path().to_path_buf())
}

fn revalidate_existing_write_path(path: &Path, workspace: &Path) -> Result<PathBuf, String> {
    let current = trusted_execution::resolve_workspace_path(
        workspace,
        path,
        trusted_execution::WorkspacePathMode::Existing,
    )
    .map_err(|error| format!("写入前现有路径校验失败: {error}"))?;
    if current.path() != path {
        return Err("现有写入路径在执行前发生变化，已拒绝操作".to_string());
    }
    Ok(current.path().to_path_buf())
}

fn validate_glob_pattern(pattern: &str) -> Result<(), String> {
    let path = Path::new(pattern);
    if path.is_absolute() {
        return Err("glob 模式不允许绝对路径".to_string());
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("glob 模式不允许包含 ..".to_string());
    }
    Ok(())
}

fn portable_relative_path(path: &Path) -> Option<String> {
    let components: Option<Vec<_>> = path
        .components()
        .map(|component| {
            let Component::Normal(part) = component else {
                return None;
            };
            let part = part.to_str()?;
            (!part.contains('\\') && !part.chars().any(char::is_control)).then_some(part)
        })
        .collect();
    let components = components?;
    Some(if components.is_empty() {
        ".".into()
    } else {
        components.join("/")
    })
}

// endregion

fn parse_curl_status_output(output: String, url: &str) -> Result<String, String> {
    let marker = "\n__HTTP_STATUS__:";
    let Some(idx) = output.rfind(marker) else {
        return Err("curl 回退未返回状态标记".to_string());
    };

    let body = output[..idx].to_string();
    let status_raw = output[idx + marker.len()..].trim();
    let status_code = status_raw
        .parse::<u16>()
        .map_err(|_| format!("curl 回退返回了无法解析的状态码: {status_raw}"))?;

    if (200..300).contains(&status_code) {
        if url.contains("/backend-api/codex/responses") {
            Ok(response_with_content_type(body, Some("text/event-stream")))
        } else {
            Ok(body)
        }
    } else {
        Err(format!(
            "HTTP {}: {}",
            status_code,
            body.chars().take(500).collect::<String>()
        ))
    }
}

fn format_proxy_http_status_error(
    url: &str,
    status: reqwest::StatusCode,
    error_body: &str,
    retry_after: Option<&str>,
    is_model_request: bool,
) -> String {
    let error_message = if url.contains("/v1internal:generateContent") {
        classify_gemini_code_assist_error(status, error_body)
    } else {
        format!(
            "HTTP {}: {}",
            status,
            error_body.chars().take(500).collect::<String>()
        )
    };
    let is_gemini_generation = url.contains("/models/") && url.contains(":generateContent");
    match retry_after.filter(|_| is_model_request || is_gemini_generation) {
        Some(value) => format!("{error_message}\nRetry-After: {value}"),
        None => error_message,
    }
}

fn should_try_curl_transport_fallback(url: &str, method: &str, error_message: &str) -> bool {
    if !method.eq_ignore_ascii_case("POST") {
        return false;
    }

    if !(url.contains("/v1/responses")
        || url.contains("/v1/chat/completions")
        || url.contains("/v1/messages")
        || url.contains("/backend-api/codex/responses")
        || url.contains("/v1internal:generateContent"))
    {
        return false;
    }

    let normalized = error_message.to_ascii_lowercase();
    normalized.contains("error sending request")
        || normalized.contains("connection closed")
        || normalized.contains("connection reset")
        || normalized.contains("error decoding response body")
        || normalized.contains("error reading a body")
        || normalized.contains("error reading response body")
        || normalized.contains("unexpected eof")
        || normalized.contains("operation timed out")
        || normalized.contains("timed out")
        || normalized.contains("timeout")
        || normalized.contains("tls")
        || normalized.contains("certificate")
}

struct BoundedProcessOutput {
    status: ExitStatus,
    stdout: CapturedPipe,
    stderr: CapturedPipe,
}

fn run_cancellable_bounded_process(
    mut command: ProcessCommand,
    cancel_flag: Arc<std::sync::atomic::AtomicBool>,
    timeout: Duration,
    stdout_limit: usize,
    stderr_limit: usize,
) -> Result<BoundedProcessOutput, String> {
    if cancel_flag.load(std::sync::atomic::Ordering::Acquire) {
        return Err("Aborted".to_string());
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    isolate_process_group(&mut command);

    let mut child = command
        .spawn()
        .map_err(|e| format!("无法启动受信任代理进程: {e}"))?;
    let stdout_handle = child
        .stdout
        .take()
        .map(|stdout| thread::spawn(move || read_limited_pipe(stdout, stdout_limit)));
    let stderr_handle = child
        .stderr
        .take()
        .map(|stderr| thread::spawn(move || read_limited_pipe(stderr, stderr_limit)));

    let started_at = Instant::now();
    let mut cancelled = false;
    let mut timed_out = false;
    let status_result = loop {
        if cancel_flag.load(std::sync::atomic::Ordering::Acquire) {
            cancelled = true;
            break terminate_timed_out_child(&mut child);
        }
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) if started_at.elapsed() >= timeout => {
                timed_out = true;
                break terminate_timed_out_child(&mut child);
            }
            Ok(None) => thread::sleep(Duration::from_millis(10)),
            Err(error) => {
                let _ = terminate_timed_out_child(&mut child);
                break Err(format!("等待受信任代理进程结束失败: {error}"));
            }
        }
    };

    // Always drain and join the capture threads after the child has exited so
    // cancellation cannot leave either a process or pipe reader behind.
    let stdout = join_captured_pipe(stdout_handle, "curl stdout")?;
    let stderr = join_captured_pipe(stderr_handle, "curl stderr")?;
    let status = status_result?;
    if cancelled {
        return Err("Aborted".to_string());
    }
    if timed_out {
        return Err(format!(
            "curl 回退超过 {} 秒的受信任执行上限",
            timeout.as_secs()
        ));
    }
    if stdout.truncated {
        return Err(format!("curl 回退响应超过 {} 字节上限", stdout_limit));
    }

    Ok(BoundedProcessOutput {
        status,
        stdout,
        stderr,
    })
}

async fn proxy_request_via_curl(
    url: &str,
    method: &str,
    headers: Option<&std::collections::HashMap<String, String>>,
    body: Option<&str>,
    request_lease: &ProxyRequestLease,
) -> Result<String, String> {
    if request_lease.is_cancelled() {
        return Err("Aborted".to_string());
    }

    let guarded_headers = headers.cloned().unwrap_or_default();
    let grant = proxy_network_grant(url, &guarded_headers, true)?;
    let resolved =
        resolve_proxy_target(&grant, url, Some(GuardedRequestLease::Proxy(request_lease))).await?;

    let max_time_secs = if method.eq_ignore_ascii_case("POST")
        && (url.contains("/v1/responses")
            || url.contains("/v1/chat/completions")
            || url.contains("/v1/messages")
            || url.contains("/backend-api/codex/responses")
            || url.contains("/v1internal:generateContent"))
    {
        MODEL_REQUEST_TIMEOUT_SECS
    } else {
        HTTP_SHORT_TIMEOUT_SECS
    };

    let target_host = resolved
        .target
        .url
        .host_str()
        .ok_or_else(|| "NETWORK_GUARD_DENIED: network URL has no host".to_string())?
        .to_string();
    let target_port = resolved
        .target
        .url
        .port_or_known_default()
        .ok_or_else(|| "NETWORK_GUARD_DENIED: network URL has no effective port".to_string())?;
    let curl_resolve_entries = if target_host.parse::<IpAddr>().is_ok() {
        Vec::new()
    } else {
        resolved
            .addresses
            .iter()
            .map(|address| {
                let ip = match address.ip() {
                    IpAddr::V4(ip) => ip.to_string(),
                    IpAddr::V6(ip) => format!("[{ip}]"),
                };
                format!("{target_host}:{target_port}:{ip}")
            })
            .collect::<Vec<_>>()
    };
    let owned_url = resolved.target.url.to_string();
    let owned_method = method.to_string();
    let owned_headers = Some(guarded_headers);
    let owned_body = body.map(str::to_string);
    let cancel_flag = request_lease.cancel_flag.clone();
    let supervisor_timeout =
        Duration::from_secs(max_time_secs.saturating_add(CURL_FALLBACK_SUPERVISOR_GRACE_SECS));
    let output = tauri::async_runtime::spawn_blocking(move || {
        let mut command = ProcessCommand::new("curl");
        command.arg("-sS");
        command.arg("--noproxy").arg("*");
        for entry in &curl_resolve_entries {
            command.arg("--resolve").arg(entry);
        }
        command.arg("-X").arg(&owned_method);
        command.arg(&owned_url);
        command
            .arg("--connect-timeout")
            .arg(HTTP_CONNECT_TIMEOUT_SECS.to_string());
        command.arg("--max-time").arg(max_time_secs.to_string());
        command.arg("-w").arg("\n__HTTP_STATUS__:%{http_code}");

        let has_content_type = owned_headers
            .as_ref()
            .map(|hdrs| {
                hdrs.keys()
                    .any(|key| key.eq_ignore_ascii_case("content-type"))
            })
            .unwrap_or(false);
        if !has_content_type {
            command.arg("-H").arg("Content-Type: application/json");
        }

        let has_accept_encoding = owned_headers
            .as_ref()
            .map(|hdrs| {
                hdrs.keys()
                    .any(|key| key.eq_ignore_ascii_case("accept-encoding"))
            })
            .unwrap_or(false);
        if !has_accept_encoding {
            command.arg("-H").arg("Accept-Encoding: identity");
        }

        if let Some(hdrs) = owned_headers.as_ref() {
            for (key, value) in hdrs {
                command.arg("-H").arg(format!("{key}: {value}"));
            }
        }

        if let Some(body_str) = owned_body.as_ref() {
            command.arg("--data-binary").arg(body_str);
        }

        run_cancellable_bounded_process(
            command,
            cancel_flag,
            supervisor_timeout,
            CURL_FALLBACK_OUTPUT_LIMIT_BYTES,
            CURL_FALLBACK_STDERR_LIMIT_BYTES,
        )
    })
    .await
    .map_err(|error| format!("curl 回退监督任务失败: {error}"))??;

    if request_lease.is_cancelled() {
        return Err("Aborted".to_string());
    }

    let stdout = output.stdout.text;
    let mut stderr = output.stderr.text.trim().to_string();
    if output.stderr.truncated {
        stderr.push_str(" [stderr truncated]");
    }

    if !output.status.success() && stdout.trim().is_empty() {
        return Err(if stderr.is_empty() {
            format!("curl 回退失败，退出码 {:?}", output.status.code())
        } else {
            format!("curl 回退失败: {stderr}")
        });
    }

    parse_curl_status_output(stdout, url).map_err(|err| {
        if stderr.is_empty() {
            err
        } else {
            format!("{err} | curl stderr: {stderr}")
        }
    })
}

fn inject_gemini_code_assist_project(body: &str, project_id: &str) -> Result<String, String> {
    let mut payload = serde_json::from_str::<Value>(body)
        .map_err(|e| format!("解析 Gemini Code Assist 请求失败: {e}"))?;
    let object = payload
        .as_object_mut()
        .ok_or_else(|| "Gemini Code Assist 请求体必须是 JSON object。".to_string())?;
    object
        .entry("project".to_string())
        .or_insert_with(|| Value::String(project_id.to_string()));
    serde_json::to_string(&payload).map_err(|e| format!("序列化 Gemini Code Assist 请求失败: {e}"))
}

fn has_header_case_insensitive(headers: &HashMap<String, String>, name: &str) -> bool {
    headers.keys().any(|key| key.eq_ignore_ascii_case(name))
}

fn response_with_content_type(body: String, content_type: Option<&str>) -> String {
    if let Some(content_type) =
        content_type.filter(|value| value.to_ascii_lowercase().contains("text/event-stream"))
    {
        format!("__CONTENT_TYPE__:{}\n{}", content_type.trim(), body)
    } else {
        body
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProxyDetailedResponse {
    status: u16,
    ok: bool,
    body: String,
    content_type: Option<String>,
    headers: std::collections::HashMap<String, String>,
}

// region: grep 辅助

fn is_probably_binary(path: &Path) -> bool {
    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(_) => return false,
    };
    let mut head = [0_u8; 1024];
    let n = match file.read(&mut head) {
        Ok(size) => size,
        Err(_) => return false,
    };
    head[..n].contains(&0)
}

fn append_grep_hit(
    workspace: &Path,
    file_path: &Path,
    line_no: usize,
    line: &str,
    output: &mut String,
) {
    let display_path = file_path
        .strip_prefix(workspace)
        .unwrap_or(file_path)
        .to_string_lossy();
    output.push_str(&format!("{display_path}:{line_no}:{line}\n"));
}

fn grep_file(
    workspace: &Path,
    file_path: &Path,
    regex: &Regex,
    output: &mut String,
    matched: &mut usize,
) -> Result<(), String> {
    let file =
        File::open(file_path).map_err(|e| format!("无法读取文件 {}: {e}", file_path.display()))?;
    let reader = BufReader::new(file);

    for (idx, line_result) in reader.lines().enumerate() {
        let line = match line_result {
            Ok(text) => text,
            Err(_) => continue,
        };
        if regex.is_match(&line) {
            *matched += 1;
            append_grep_hit(workspace, file_path, idx + 1, &line, output);
            if *matched >= GREP_MATCH_LIMIT || output.len() >= GREP_OUTPUT_LIMIT_BYTES {
                break;
            }
        }
    }
    Ok(())
}

// endregion

// region: PTY 辅助

fn default_shell() -> String {
    #[cfg(target_os = "windows")]
    {
        "cmd.exe".to_string()
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string())
    }
}

#[cfg(not(target_os = "windows"))]
fn shell_file_name(shell: &str) -> String {
    Path::new(shell)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(shell)
        .trim_start_matches('-')
        .to_ascii_lowercase()
}

#[cfg(not(target_os = "windows"))]
fn apply_login_shell_args(cmd: &mut CommandBuilder, shell: &str) {
    match shell_file_name(shell).as_str() {
        "bash" | "fish" | "zsh" => cmd.args(["-l"]),
        _ => {}
    }
}

#[cfg(target_os = "windows")]
fn apply_login_shell_args(_cmd: &mut CommandBuilder, _shell: &str) {}

#[cfg(unix)]
fn pty_foreground_process_id(master: &(dyn portable_pty::MasterPty + Send)) -> Option<u32> {
    master
        .process_group_leader()
        .and_then(|pid| u32::try_from(pid).ok())
}

#[cfg(not(unix))]
fn pty_foreground_process_id(_master: &(dyn portable_pty::MasterPty + Send)) -> Option<u32> {
    None
}

fn pty_shell_available(running: bool, shell_pid: Option<u32>, foreground_pid: Option<u32>) -> bool {
    if !running {
        return false;
    }
    match (shell_pid, foreground_pid) {
        (Some(shell_pid), Some(foreground_pid)) => shell_pid == foreground_pid,
        _ => true,
    }
}

fn pty_foreground_state(
    running: bool,
    shell_pid: Option<u32>,
    foreground_pid: Option<u32>,
) -> &'static str {
    if !running {
        return "stopped";
    }
    match (shell_pid, foreground_pid) {
        (Some(shell_pid), Some(foreground_pid)) if shell_pid == foreground_pid => "idle",
        (Some(_), Some(_)) => "busy",
        _ => "unknown",
    }
}

#[cfg(not(target_os = "windows"))]
fn configure_login_env_probe(command: &mut ProcessCommand, shell: &str) {
    match shell_file_name(shell).as_str() {
        "bash" | "fish" | "zsh" => {
            command.args(["-i", "-l", "-c", "/usr/bin/env -0"]);
        }
        _ => {
            command.args(["-l", "-c", "/usr/bin/env -0"]);
        }
    }
}

#[cfg(any(not(target_os = "windows"), test))]
fn is_valid_env_key(key: &str) -> bool {
    !key.is_empty()
        && key
            .chars()
            .all(|ch| ch == '_' || ch.is_ascii_alphanumeric())
}

#[cfg(any(not(target_os = "windows"), test))]
fn parse_login_shell_env_output(output: &str) -> HashMap<String, String> {
    let mut env = HashMap::new();

    for entry in output.split('\0') {
        let cleaned = entry.rsplit('\n').next().unwrap_or(entry);
        let Some((key, value)) = cleaned.split_once('=') else {
            continue;
        };
        if is_valid_env_key(key) {
            env.insert(key.to_string(), value.to_string());
        }
    }

    env
}

fn push_unique_path_text(paths: &mut Vec<String>, path: String) {
    if path.is_empty() || paths.iter().any(|existing| existing == &path) {
        return;
    }
    paths.push(path);
}

fn push_unique_path(paths: &mut Vec<String>, path: impl AsRef<Path>) {
    push_unique_path_text(paths, path.as_ref().to_string_lossy().to_string());
}

fn push_existing_path(paths: &mut Vec<String>, path: impl AsRef<Path>) {
    let path = path.as_ref();
    if path.is_dir() {
        push_unique_path(paths, path);
    }
}

fn collect_glob_path_candidates(paths: &mut Vec<String>, pattern: String) {
    if let Ok(matches) = glob(&pattern) {
        let mut entries = matches.flatten().collect::<Vec<_>>();
        entries.sort_by(|a, b| b.cmp(a));
        for entry in entries {
            push_existing_path(paths, entry);
        }
    }
}

fn developer_path_candidates() -> Vec<String> {
    let mut paths = Vec::new();

    if cfg!(target_os = "macos") {
        push_existing_path(&mut paths, "/opt/homebrew/bin");
        push_existing_path(&mut paths, "/opt/homebrew/sbin");
        push_existing_path(&mut paths, "/usr/local/bin");
        push_existing_path(&mut paths, "/usr/local/sbin");
        push_existing_path(&mut paths, "/opt/local/bin");
        push_existing_path(&mut paths, "/opt/local/sbin");
    } else if cfg!(target_os = "linux") {
        push_existing_path(&mut paths, "/usr/local/bin");
        push_existing_path(&mut paths, "/usr/local/sbin");
        push_existing_path(&mut paths, "/snap/bin");
    }

    if let Some(home) = std::env::var_os("HOME") {
        let home = PathBuf::from(home);
        push_existing_path(&mut paths, home.join(".local/bin"));
        push_existing_path(&mut paths, home.join("bin"));
        push_existing_path(&mut paths, home.join(".cargo/bin"));
        push_existing_path(&mut paths, home.join(".volta/bin"));
        push_existing_path(&mut paths, home.join(".asdf/shims"));
        push_existing_path(&mut paths, home.join(".pyenv/shims"));
        push_existing_path(&mut paths, home.join(".rbenv/shims"));
        push_existing_path(&mut paths, home.join(".deno/bin"));
        push_existing_path(&mut paths, home.join(".bun/bin"));
        push_existing_path(&mut paths, home.join(".npm-global/bin"));
        push_existing_path(&mut paths, home.join(".local/share/pnpm"));
        push_existing_path(&mut paths, home.join("Library/pnpm"));
        collect_glob_path_candidates(
            &mut paths,
            home.join(".nvm/versions/node/*/bin")
                .to_string_lossy()
                .to_string(),
        );
        collect_glob_path_candidates(
            &mut paths,
            home.join(".fnm/node-versions/*/installation/bin")
                .to_string_lossy()
                .to_string(),
        );
    }

    paths
}

fn split_path_text(path: &str) -> Vec<String> {
    let raw = std::ffi::OsString::from(path);
    std::env::split_paths(&raw)
        .map(|entry| entry.to_string_lossy().to_string())
        .collect()
}

fn join_path_text(paths: &[String]) -> Option<String> {
    let path_bufs = paths.iter().map(PathBuf::from).collect::<Vec<_>>();
    std::env::join_paths(path_bufs)
        .ok()
        .and_then(|value| value.into_string().ok())
}

fn build_terminal_path(base_path: Option<&str>, prefer_base_order: bool) -> Option<String> {
    let mut paths = Vec::new();
    let developer_paths = developer_path_candidates();

    if !prefer_base_order {
        for path in developer_paths.iter() {
            push_unique_path_text(&mut paths, path.clone());
        }
    }

    if let Some(base_path) = base_path {
        for path in split_path_text(base_path) {
            push_unique_path_text(&mut paths, path);
        }
    }

    for path in developer_paths {
        push_unique_path_text(&mut paths, path);
    }

    join_path_text(&paths)
}

#[cfg(not(target_os = "windows"))]
fn capture_login_shell_environment() -> Option<HashMap<String, String>> {
    let shell = default_shell();
    let mut command = ProcessCommand::new(&shell);
    configure_login_env_probe(&mut command, &shell);
    isolate_process_group(&mut command);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = command.spawn().ok()?;
    let stdout_handle = child.stdout.take().map(|stdout| {
        thread::spawn(move || read_limited_pipe(stdout, LOGIN_SHELL_ENV_OUTPUT_LIMIT_BYTES))
    });
    let stderr_handle = child.stderr.take().map(|stderr| {
        thread::spawn(move || read_limited_pipe(stderr, LOGIN_SHELL_ENV_OUTPUT_LIMIT_BYTES))
    });

    let started_at = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if started_at.elapsed() >= Duration::from_millis(LOGIN_SHELL_ENV_TIMEOUT_MS) {
                    let _ = terminate_timed_out_child(&mut child);
                    let _ = join_captured_pipe(stdout_handle, "login shell stdout");
                    let _ = join_captured_pipe(stderr_handle, "login shell stderr");
                    return None;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(_) => return None,
        }
    };

    let stdout = join_captured_pipe(stdout_handle, "login shell stdout").ok()?;
    let _ = join_captured_pipe(stderr_handle, "login shell stderr");
    if !status.success() && stdout.text.trim().is_empty() {
        return None;
    }

    let env = parse_login_shell_env_output(&stdout.text);
    if env.is_empty() {
        None
    } else {
        Some(env)
    }
}

#[cfg(target_os = "windows")]
fn capture_login_shell_environment() -> Option<HashMap<String, String>> {
    None
}

fn terminal_env_overrides() -> &'static HashMap<String, String> {
    TERMINAL_ENV_OVERRIDES.get_or_init(|| {
        let mut env = capture_login_shell_environment().unwrap_or_default();
        let has_login_path = env
            .get("PATH")
            .is_some_and(|value| !value.trim().is_empty());
        let base_path = if has_login_path {
            env.get("PATH").map(String::as_str)
        } else {
            None
        };
        let fallback_path = std::env::var("PATH").ok();
        let final_path =
            build_terminal_path(base_path.or(fallback_path.as_deref()), has_login_path);
        if let Some(path) = final_path {
            env.insert("PATH".to_string(), path);
        }
        env
    })
}

fn apply_terminal_env_to_pty(cmd: &mut CommandBuilder) {
    for (key, value) in terminal_env_overrides() {
        cmd.env(key, value);
    }
}

fn apply_terminal_env_to_process(cmd: &mut ProcessCommand) {
    for (key, value) in terminal_env_overrides() {
        cmd.env(key, value);
    }
}

fn preferred_utf8_locale() -> String {
    for key in ["LC_ALL", "LC_CTYPE", "LANG"] {
        if let Ok(value) = std::env::var(key) {
            let upper = value.to_ascii_uppercase();
            if upper.contains("UTF-8") || upper.contains("UTF8") {
                return value;
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        "en_US.UTF-8".to_string()
    }
    #[cfg(target_os = "windows")]
    {
        "en_US.UTF-8".to_string()
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        "C.UTF-8".to_string()
    }
}

fn apply_pty_terminal_env(cmd: &mut CommandBuilder) {
    apply_terminal_env_to_pty(cmd);
    let locale = preferred_utf8_locale();
    cmd.env("LANG", &locale);
    cmd.env("LC_ALL", &locale);
    cmd.env("LC_CTYPE", &locale);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.env("PYTHONUTF8", "1");
}

fn apply_process_terminal_env(cmd: &mut ProcessCommand) {
    apply_terminal_env_to_process(cmd);
    let locale = preferred_utf8_locale();
    cmd.env("LANG", &locale)
        .env("LC_ALL", &locale)
        .env("LC_CTYPE", &locale)
        .env("TERM", "xterm-256color")
        .env("COLORTERM", "truecolor")
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUTF8", "1");
}

fn decode_utf8_stream_chunk(pending: &mut Vec<u8>, data: &[u8]) -> String {
    let mut bytes = Vec::with_capacity(pending.len() + data.len());
    bytes.extend_from_slice(pending);
    bytes.extend_from_slice(data);
    pending.clear();

    let mut output = String::new();
    let mut start = 0;

    while start < bytes.len() {
        match std::str::from_utf8(&bytes[start..]) {
            Ok(valid) => {
                output.push_str(valid);
                break;
            }
            Err(error) => {
                let valid_up_to = error.valid_up_to();
                if valid_up_to > 0 {
                    output.push_str(
                        std::str::from_utf8(&bytes[start..start + valid_up_to]).unwrap_or_default(),
                    );
                }

                let invalid_start = start + valid_up_to;
                match error.error_len() {
                    Some(error_len) => {
                        output.push('\u{FFFD}');
                        start = invalid_start + error_len;
                    }
                    None => {
                        pending.extend_from_slice(&bytes[invalid_start..]);
                        break;
                    }
                }
            }
        }
    }

    output
}

fn decode_utf8_lossy_for_display(bytes: &[u8]) -> String {
    let first_boundary = bytes
        .iter()
        .position(|byte| (*byte & 0b1100_0000) != 0b1000_0000)
        .unwrap_or(bytes.len());
    String::from_utf8_lossy(&bytes[first_boundary..]).to_string()
}

#[cfg(test)]
mod terminal_utf8_tests {
    use super::*;

    #[test]
    fn stream_decoder_preserves_split_cjk_bytes() {
        let mut pending = Vec::new();
        let bytes = "中文输出".as_bytes();

        let first = decode_utf8_stream_chunk(&mut pending, &bytes[..2]);
        let second = decode_utf8_stream_chunk(&mut pending, &bytes[2..7]);
        let third = decode_utf8_stream_chunk(&mut pending, &bytes[7..]);

        assert_eq!(format!("{first}{second}{third}"), "中文输出");
        assert!(pending.is_empty());
    }

    #[test]
    fn display_decoder_skips_leading_continuation_bytes() {
        let bytes = "中文".as_bytes();

        assert_eq!(decode_utf8_lossy_for_display(&bytes[1..]), "文");
    }

    #[test]
    fn terminal_credentials_mask_split_pty_tokens_at_the_original_cursor() {
        let mut buffer = PtyBuffer::default();
        buffer.append(b"/Unity -access");
        buffer.append(b"Token synthetic");
        let resume = buffer.end_offset();
        assert_eq!(buffer.read_all(None).text, "/Unity -accessToken [REDACTED]");
        buffer.append(b".credential -projectPath /fixture\n");
        let suffix = buffer.read_since(resume, None);
        assert_eq!(suffix.start_offset, resume);
        assert_eq!(suffix.end_offset, buffer.end_offset());
        assert_eq!(suffix.text, "[REDACTED] -projectPath /fixture\n");
        let tail = buffer.read_all(Some(36));
        assert!(tail.truncated);
        assert_eq!(tail.text, "[REDACTED] -projectPath /fixture\n");
    }

    #[test]
    fn terminal_credentials_mask_a_pty_value_whose_argument_was_evicted() {
        let mut buffer = PtyBuffer::default();
        buffer.append(b"-accessToken synthetic.credential\n");
        let suffix = b"\nReady\n";
        buffer.append(&vec![b'x'; PTY_BUFFER_LIMIT_BYTES - suffix.len() - 9]);
        buffer.append(suffix);
        assert!(buffer.start_offset > 13);
        assert!(buffer.read_since(0, None).text.starts_with("[REDACTED]\n"));
        assert!(buffer.read_all(None).text.ends_with("Ready\n"));
    }

    #[cfg(unix)]
    #[test]
    fn terminal_credentials_native_shell_preserves_output_and_status() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().canonicalize().unwrap();
        let command = "printf '%s\\n' 'Unity -accessToken SYNTHETIC.unity.123456 -projectPath /fixture' 'Assets/Probe.cs(3,7): error CS1002'";
        let approval = harness::permissions::ShellPermissionApproval {
            command: command.to_string(),
            approved_at_ms: Some(1),
            scope: Some("once".to_string()),
            rules: Vec::new(),
            risk_level: None,
        };
        let result = run_workspace_shell_command(&workspace, &workspace, command.into(), None, Duration::from_secs(2), Some(approval)).unwrap();
        assert!(result.success);
        assert_eq!(result.exit_code, 0);
        assert!(!result.command.contains("SYNTHETIC.unity.123456"));
        assert_eq!(result.stdout, "Unity -accessToken [REDACTED] -projectPath /fixture\nAssets/Probe.cs(3,7): error CS1002\n");
    }

    #[test]
    fn terminal_credentials_rewrite_only_affected_debug_lines() {
        let temp = tempfile::tempdir().unwrap();
        let log = temp.path().join(DEBUG_LOG_FILE_NAME);
        let original = "[1] process -accessToken SYNTHETIC.only.123456 -keep\n[2] echo SYNTHETIC.only.123456\n[3] ordinary\n";
        fs::write(&log, original).unwrap();
        assert!(redact_debug_log_history_at(&log).unwrap());
        assert_eq!(fs::read_to_string(&log).unwrap(), "[1] process -accessToken [REDACTED] -keep\n[2] echo [REDACTED]\n[3] ordinary\n");
        assert!(!redact_debug_log_history_at(&log).unwrap());
    }

    #[test]
    fn debug_log_tail_keeps_whole_rows_and_utf8_boundaries() {
        let log = "old\n中間\nlast\n";
        let tail = |limit| decode_utf8_lossy_for_display(debug_log_tail(log.as_bytes(), limit));
        assert_eq!(tail(log.len()), log);
        assert_eq!(tail(log.len() - 4), "中間\nlast\n");
        assert_eq!(tail(log.len() - 5), "last\n");
        assert_eq!(tail(5), "last\n");
        // A sole oversize row still has a usable tail, without a broken leading character.
        let single = "中間\n".as_bytes();
        assert_eq!(decode_utf8_lossy_for_display(debug_log_tail(single, 5)), "間\n");
    }

    #[test]
    fn login_shell_env_parser_skips_noise_and_invalid_keys() {
        let parsed = parse_login_shell_env_output(
            "startup banner\nPATH=/opt/homebrew/bin:/usr/bin\0BAD-KEY=value\0HOME=/Users/test\0",
        );

        assert_eq!(
            parsed.get("PATH").map(String::as_str),
            Some("/opt/homebrew/bin:/usr/bin")
        );
        assert_eq!(parsed.get("HOME").map(String::as_str), Some("/Users/test"));
        assert!(!parsed.contains_key("BAD-KEY"));
    }
}

fn take_tail_chars(text: &str, max_chars: usize) -> (String, bool) {
    let char_count = text.chars().count();
    if char_count <= max_chars {
        return (text.to_string(), false);
    }
    (
        text.chars()
            .skip(char_count - max_chars)
            .collect::<String>(),
        true,
    )
}

fn read_limited_pipe<R: Read>(mut reader: R, limit: usize) -> CapturedPipe {
    let mut bytes = Vec::new();
    let mut chunk = [0_u8; 8192];
    let mut truncated = false;

    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if bytes.len() < limit {
                    let remaining = limit - bytes.len();
                    let take = remaining.min(n);
                    bytes.extend_from_slice(&chunk[..take]);
                    if take < n {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => {
                truncated = true;
                break;
            }
        }
    }

    CapturedPipe {
        text: String::from_utf8_lossy(&bytes).to_string(),
        truncated,
    }
}

fn join_captured_pipe(
    handle: Option<JoinHandle<CapturedPipe>>,
    label: &str,
) -> Result<CapturedPipe, String> {
    match handle {
        Some(handle) => handle
            .join()
            .map_err(|_| format!("读取 {label} 线程异常退出")),
        None => Ok(CapturedPipe {
            text: String::new(),
            truncated: false,
        }),
    }
}

#[cfg(unix)]
fn isolate_process_group(command: &mut ProcessCommand) {
    unsafe {
        command.pre_exec(|| {
            let result = setpgid(0, 0);
            if result == 0 {
                Ok(())
            } else {
                Err(std::io::Error::last_os_error())
            }
        });
    }
}

#[cfg(not(unix))]
fn isolate_process_group(_command: &mut ProcessCommand) {}

fn terminate_timed_out_child(child: &mut ProcessChild) -> Result<ExitStatus, String> {
    #[cfg(unix)]
    {
        let process_group_id = child.id() as c_int;
        unsafe {
            let _ = kill(-process_group_id, SIGTERM_SIGNAL);
        }
        thread::sleep(Duration::from_millis(250));
        unsafe {
            let _ = kill(-process_group_id, SIGKILL_SIGNAL);
        }
    }

    let _ = child.kill();
    child
        .wait()
        .map_err(|e| format!("等待被终止的命令结束失败: {e}"))
}

pub(crate) fn looks_long_running_shell_command(command: &str) -> bool {
    static LONG_RUNNING_COMMAND_RE: OnceLock<Regex> = OnceLock::new();
    LONG_RUNNING_COMMAND_RE
        .get_or_init(|| {
            Regex::new(
                r"(?i)\b(?:npm|pnpm|yarn|bun)\s+run\s+tauri\s+dev\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?dev\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:start|serve|watch|preview|storybook)\b|\b(?:cargo\s+)?tauri\s+dev\b|\bvite(?:\s+(?:dev|serve|preview)\b|\s+--|$)|\bnext\s+(?:dev|start)\b|\b(?:nuxt|nuxi)\s+(?:dev|start|preview)\b|\bastro\s+(?:dev|preview)\b|\bwebpack-dev-server\b|\bstorybook(?:\s+dev\b|\s+--|$)",
            )
            .expect("valid long-running command regex")
        })
        .is_match(command)
}

pub(crate) fn build_workspace_shell_command(command: &str) -> ProcessCommand {
    if cfg!(target_os = "windows") {
        let mut cmd = ProcessCommand::new("cmd");
        let utf8_command = format!("chcp 65001>nul && {command}");
        cmd.args(["/C", &utf8_command]);
        apply_process_terminal_env(&mut cmd);
        cmd
    } else {
        let mut cmd = ProcessCommand::new("/bin/sh");
        // Login shells may replace current_dir. The application already
        // supplies its normalized login environment, so preserve the exact
        // trusted working directory selected below.
        cmd.args(["-c", command]);
        apply_process_terminal_env(&mut cmd);
        isolate_process_group(&mut cmd);
        cmd
    }
}

fn resolve_command_working_directory(
    workspace: &Path,
    working_directory: Option<&str>,
) -> Result<PathBuf, String> {
    resolve_run_command_directory(workspace, working_directory, trusted_execution::FileSystemAccess::Workspace)
}

fn resolve_run_command_directory(
    workspace: &Path,
    working_directory: Option<&str>,
    access: trusted_execution::FileSystemAccess,
) -> Result<PathBuf, String> {
    let requested = working_directory
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(".");
    let root = access.root_for(workspace, Path::new(requested));
    trusted_execution::resolve_workspace_working_directory(root, requested)
        .map(|trusted| trusted.path().to_path_buf())
        .map_err(|error| format!("WORKING_DIRECTORY_REJECTED: {error}"))
}

pub fn run_workspace_shell_command(
    workspace: &Path,
    working_directory: &Path,
    command: String,
    input: Option<String>,
    timeout: Duration,
    permission_approval: Option<harness::permissions::ShellPermissionApproval>,
) -> Result<TerminalCommandOutput, String> {
    run_shell_command_with_access(
        workspace, working_directory, command, input,
        Instant::now().checked_add(timeout).ok_or("RUN_COMMAND_INVALID_TIMEOUT")?, permission_approval,
        trusted_execution::FileSystemAccess::Workspace, None,
    )
}

fn run_shell_command_with_access(
    workspace: &Path,
    working_directory: &Path,
    command: String,
    input: Option<String>,
    deadline: Instant,
    permission_approval: Option<harness::permissions::ShellPermissionApproval>,
    access: trusted_execution::FileSystemAccess,
    watch: Option<&command_permission::Watch>,
) -> Result<TerminalCommandOutput, String> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err("命令不能为空".to_string());
    }
    if looks_long_running_shell_command(trimmed) {
        return Err(
            "run_command 只适合会自行结束的命令。检测到长驻服务或 watch 命令。若一次性验证能满足目标，可用项目已有的非监听测试或构建。若需要长驻服务，请使用本次可用且已授权的服务工具，缺少该能力时如实说明。"
                .to_string(),
        );
    }
    harness::permissions::PermissionGuard::for_run_command(workspace, access)
        .map(|guard| guard.with_working_directory(Some(working_directory.to_path_buf())))
        .and_then(|guard| guard.validate_with_approval(trimmed, permission_approval.as_ref()))
        .map_err(|error| terminal_credentials::redact(&error.to_string()).into_owned())?;
    let prepared =
        trusted_execution::prepare_shell_execution_with_access(workspace, working_directory, trimmed, access)
            .map_err(|error| terminal_credentials::redact(&format!("TRUSTED_EXECUTION_REJECTED: {error}")).into_owned())?;

    let mut process = build_workspace_shell_command(trimmed);
    process.current_dir(prepared.working_directory());
    if let Some(filter) = unity_editor::live_playmode_filter(prepared.inspection()) {
        let timeout = command_deadline::remaining(deadline)?;
        return unity_editor::run_live_playmode(workspace, prepared.working_directory(), filter, timeout, None, None,
            |remaining| capture_command_output(process, trimmed, input, remaining))
            .map(redact_terminal_command_output)
            .map_err(|error| terminal_credentials::redact(&error).into_owned());
    }
    let report_checks = unity_editor::batch_report_expectations(workspace, prepared.working_directory(), prepared.inspection());
    let timeout = command_deadline::remaining(deadline)?;
    let mut output = capture_process_output(process, trimmed, input, timeout, None, COMMAND_OUTPUT_LIMIT_BYTES, true, watch)?;
    if output.success {
        output.unity_test_reports = unity_editor::verify_batch_reports(workspace, report_checks);
    }
    Ok(redact_terminal_command_output(output))
}

fn redact_terminal_command_output(mut output: TerminalCommandOutput) -> TerminalCommandOutput {
    output.command = terminal_credentials::redact_command(&output.command);
    output.stdout = terminal_credentials::redact(&output.stdout).into_owned();
    output.stderr = terminal_credentials::redact(&output.stderr).into_owned();
    output
}

fn capture_command_output(
    process: ProcessCommand,
    command: &str,
    input: Option<String>,
    timeout: Duration,
) -> Result<TerminalCommandOutput, String> {
    capture_command_output_with_cancel(process, command, input, timeout, None)
}

fn capture_command_output_with_cancel(
    process: ProcessCommand,
    command: &str,
    input: Option<String>,
    timeout: Duration,
    canceled: Option<&std::sync::atomic::AtomicBool>,
) -> Result<TerminalCommandOutput, String> {
    capture_command_output_with_limit(process, command, input, timeout, canceled, COMMAND_OUTPUT_LIMIT_BYTES)
}

fn capture_command_output_with_limit(
    process: ProcessCommand,
    command: &str,
    input: Option<String>,
    timeout: Duration,
    canceled: Option<&std::sync::atomic::AtomicBool>,
    stdout_limit: usize,
) -> Result<TerminalCommandOutput, String> {
    capture_process_output(process, command, input, timeout, canceled, stdout_limit, false, None)
}

fn capture_process_output(
    mut process: ProcessCommand,
    command: &str,
    input: Option<String>,
    timeout: Duration,
    canceled: Option<&std::sync::atomic::AtomicBool>,
    stdout_limit: usize,
    diagnostic_windows: bool,
    watch: Option<&command_permission::Watch>,
) -> Result<TerminalCommandOutput, String> {
    let is_canceled = || canceled.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Acquire)) ||
        watch.is_some_and(command_permission::Watch::canceled);
    if is_canceled() {
        return Err("COMMAND_CANCELED".to_string());
    }
    process
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let started_at = Instant::now();
    let mut child = process.spawn().map_err(|e| format!("启动命令失败: {e}"))?;
    let mut clock = command_permission::Clock::start(watch, started_at, child.id());

    let stdout_handle = child
        .stdout
        .take()
        .map(|stdout| thread::spawn(move || {
            if diagnostic_windows { command_capture::read(stdout) }
            else { read_limited_pipe(stdout, stdout_limit) }
        }));
    let stderr_handle = child
        .stderr
        .take()
        .map(|stderr| thread::spawn(move || {
            if diagnostic_windows { command_capture::read(stderr) }
            else { read_limited_pipe(stderr, COMMAND_OUTPUT_LIMIT_BYTES) }
        }));

    // A child may fill its stdin pipe without consuming the payload. Keep
    // the supervisor free to enforce the same deadline during the write.
    let stdin_handle = child.stdin.take().zip(input).map(|(mut stdin, payload)| {
        thread::spawn(move || stdin.write_all(payload.as_bytes()))
    });
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if is_canceled() {
                    terminate_timed_out_child(&mut child)?;
                    return Err("COMMAND_CANCELED".to_string());
                }
                if clock.remaining(Instant::now(), timeout).is_zero() {
                    timed_out = true;
                    break terminate_timed_out_child(&mut child)?;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(e) => return Err(format!("等待命令结束失败: {e}")),
        }
    };

    // A shell can exit before descendants close the inherited pipes. The
    // workspace lock must not be held indefinitely waiting for those threads.
    if diagnostic_windows {
        let drained = || {
            stdin_handle.as_ref().is_none_or(JoinHandle::is_finished)
                && stdout_handle.as_ref().is_none_or(JoinHandle::is_finished)
                && stderr_handle.as_ref().is_none_or(JoinHandle::is_finished)
        };
        let left = clock.remaining(Instant::now(), timeout);
        if !command_deadline::wait_for_io(left.min(trusted_execution::PIPE_DRAIN_TIMEOUT), drained) {
            if !timed_out {
                trusted_execution::terminate_process_group(Some(child.id()));
                timed_out = true;
            }
            if !command_deadline::wait_for_io(Duration::from_millis(400), drained) {
                return Err("RUN_COMMAND_PIPE_TIMEOUT: command pipes did not close after termination".into());
            }
        }
    }
    if let Some(writer) = stdin_handle.filter(|_| !timed_out) {
        writer.join().map_err(|_| "写入命令线程异常退出")?
            .map_err(|e| format!("写入命令输入失败: {e}"))?;
    }
    let stdout = join_captured_pipe(stdout_handle, "stdout")?;
    let stderr = join_captured_pipe(stderr_handle, "stderr")?;
    let exit_code = if timed_out { -1 } else { status.code().unwrap_or(1) };

    Ok(TerminalCommandOutput {
        command: command.to_string(),
        stdout: stdout.text,
        stderr: stderr.text,
        exit_code,
        timed_out,
        duration_ms: started_at.elapsed().as_millis(),
        success: !timed_out && status.success(),
        stdout_truncated: stdout.truncated,
        stderr_truncated: stderr.truncated,
        unity_test_reports: None,
    })
}

fn validate_pty_input(
    workspace: &Path,
    pending_command: &mut String,
    input: &str,
    permission_approval: Option<&harness::permissions::ShellPermissionApproval>,
) -> Result<(), String> {
    let mut next_pending = pending_command.clone();

    for ch in input.chars() {
        match ch {
            '\u{3}' => next_pending.clear(),
            '\u{8}' | '\u{7f}' => {
                let _ = next_pending.pop();
            }
            '\r' | '\n' => {
                let command = next_pending.trim();
                if !command.is_empty() {
                    harness::permissions::PermissionGuard::from_workspace(workspace)
                        .and_then(|guard| {
                            guard.validate_with_approval(command, permission_approval)
                        })
                        .map_err(|error| terminal_credentials::redact(&error.to_string()).into_owned())?;
                }
                next_pending.clear();
            }
            '\t' => next_pending.push(' '),
            _ if !ch.is_control() => next_pending.push(ch),
            _ => {}
        }
    }

    *pending_command = next_pending;
    Ok(())
}

struct PreparedPtyAgentInput {
    text: String,
    launched_command: bool,
}

#[cfg(not(target_os = "windows"))]
fn quote_posix_shell_word(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[cfg(not(target_os = "windows"))]
fn build_trusted_pty_cwd_command(
    working_directory: &Path,
    command: &str,
) -> Result<String, String> {
    // The interactive shell only parses quoted argv. A fixed /bin/sh wrapper
    // receives cwd and the already-inspected command as data, so user syntax
    // cannot alter the trusted cd step or persistently change the PTY shell cwd.
    let wrapper = "cd -- \"$1\" && exec /bin/sh -c \"$2\"";
    Ok(format!(
        "/bin/sh -c {} main-pty-cwd {} {}",
        quote_posix_shell_word(wrapper),
        quote_posix_shell_word(&working_directory.to_string_lossy()),
        quote_posix_shell_word(command),
    ))
}

#[cfg(target_os = "windows")]
fn build_trusted_pty_cwd_command(
    working_directory: &Path,
    command: &str,
) -> Result<String, String> {
    let working_directory = working_directory.to_string_lossy();
    if working_directory.contains(['\r', '\n', '"', '%', '!']) {
        return Err(
            "WORKING_DIRECTORY_REJECTED: Windows PTY cwd contains unsafe cmd characters"
                .to_string(),
        );
    }
    Ok(format!(
        "cmd.exe /D /S /C \"cd /D \"\"{}\"\" && ({})\"",
        working_directory, command
    ))
}

fn prepare_pty_agent_input(
    workspace: &Path,
    working_directory: &Path,
    pending_command: &mut String,
    input: &str,
    permission_approval: Option<&harness::permissions::ShellPermissionApproval>,
) -> Result<PreparedPtyAgentInput, String> {
    let mut next_pending = pending_command.clone();
    let mut text = String::new();
    let mut launched_command = false;
    let mut previous_was_carriage_return = false;

    for ch in input.chars() {
        if ch == '\n' && previous_was_carriage_return {
            previous_was_carriage_return = false;
            continue;
        }
        previous_was_carriage_return = ch == '\r';
        match ch {
            '\u{3}' => {
                if next_pending.is_empty() {
                    text.push(ch);
                } else {
                    next_pending.clear();
                }
            }
            '\u{8}' | '\u{7f}' => {
                let _ = next_pending.pop();
            }
            '\r' | '\n' => {
                let command = next_pending.trim();
                if command.is_empty() {
                    text.push('\r');
                } else {
                    harness::permissions::PermissionGuard::from_workspace(workspace)
                        .and_then(|guard| {
                            guard.validate_with_approval(command, permission_approval)
                        })
                        .map_err(|error| error.to_string())?;
                    trusted_execution::prepare_trusted_shell_execution(
                        workspace,
                        working_directory,
                        command,
                    )
                    .map_err(|error| format!("TRUSTED_EXECUTION_REJECTED: {error}"))?;
                    text.push_str(&build_trusted_pty_cwd_command(working_directory, command)?);
                    text.push('\r');
                    launched_command = true;
                }
                next_pending.clear();
            }
            '\t' => next_pending.push(' '),
            _ if !ch.is_control() => next_pending.push(ch),
            _ => {}
        }
    }

    *pending_command = next_pending;
    Ok(PreparedPtyAgentInput {
        text,
        launched_command,
    })
}

#[tauri::command]
async fn build_repository_index(
    state: State<'_, WorkspaceState>,
    workspace: Option<String>,
) -> Result<indexer::RepositoryIndex, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let (index, _) = indexer::RepositoryIndexer::new(&workspace)
        .build_and_store()
        .await?;
    Ok(index)
}

#[tauri::command]
fn code_ast_query(
    state: State<'_, WorkspaceState>,
    path: String,
    query: Option<String>,
    kinds: Option<String>,
    max_results: Option<usize>,
    workspace: Option<String>,
) -> Result<code_ast::AstQueryResult, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let real_path = resolve_existing_path(&path, &workspace)?;
    if !real_path.is_file() {
        return Err(format!(
            "AST_FILE_REQUIRED: {} is not a file.",
            real_path.display()
        ));
    }
    code_ast::query_file(
        &workspace,
        &real_path,
        query.as_deref(),
        kinds.as_deref(),
        max_results,
    )
}

#[tauri::command]
fn check_source_syntax(
    state: State<WorkspaceState>,
    path: String,
    content: String,
    workspace: Option<String>,
    patch_paths: Option<std::collections::HashMap<String, bool>>,
) -> Result<code_ast::SourceSyntaxCheckResult, String> {
    if let Some(workspace) = workspace.filter(|workspace| !workspace.trim().is_empty()) {
        let project = resolve_workspace_root(&state, Some(workspace))?;
        if let Some(result) = unity_editor::check_shader_includes(
            &project, Path::new(&path), &content, patch_paths.as_ref(),
        ) {
            return Ok(result);
        }
    }
    code_ast::check_source_syntax(Path::new(&path), content.as_bytes())
}

#[tauri::command]
async fn find_symbol_references(
    state: State<'_, WorkspaceState>,
    symbol: String,
    path: Option<String>,
    max_results: Option<usize>,
    workspace: Option<String>,
) -> Result<code_ast::SymbolReferencesResult, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let scope = match path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(path) => resolve_existing_path(path, &workspace)?,
        None => workspace.clone(),
    };
    tauri::async_runtime::spawn_blocking(move || {
        code_ast::find_references(&workspace, &scope, &symbol, max_results)
    })
    .await
    .map_err(|error| format!("AST_REFERENCE_TASK_FAILED: {error}"))?
}

#[tauri::command]
async fn load_session_memory(
    state: State<'_, WorkspaceState>,
    workspace: Option<String>,
) -> Result<memory::SessionMemory, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let store = memory::SessionMemoryStore::for_workspace(&workspace);
    let memory = store.profile_repository(&workspace).await?;
    Ok(memory)
}

#[tauri::command]
async fn record_session_failure(
    state: State<'_, WorkspaceState>,
    step_id: String,
    tool_call: String,
    stderr: String,
    verification: String,
    workspace: Option<String>,
) -> Result<memory::ReflectionRecord, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let store = memory::SessionMemoryStore::for_workspace(&workspace);
    let (_, reflection) = store
        .record_failure(memory::failure_record(
            step_id,
            tool_call,
            stderr,
            verification,
        ))
        .await?;
    Ok(reflection)
}

#[tauri::command]
fn run_eval_harness(
    state: State<WorkspaceState>,
    workspace: Option<String>,
) -> Result<eval::EvalReport, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    eval::EvalHarness::for_workspace(&workspace).run()
}

#[tauri::command]
async fn run_runtime_harness(
    state: State<'_, WorkspaceState>,
    request: runtime::harness_runner::RuntimeHarnessRequest,
    workspace: Option<String>,
) -> Result<runtime::harness_runner::RuntimeHarnessReport, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    runtime::harness_runner::run_workspace_harness(&workspace, request).await
}

#[tauri::command]
fn create_multi_agent_plan(objective: String) -> Result<planner::MultiAgentPlan, String> {
    Ok(planner::PlannerAgent::new().plan(objective))
}

#[tauri::command]
fn list_mcp_tools() -> Result<Vec<mcp::McpToolDescriptor>, String> {
    Ok(mcp::McpRuntimeMesh::list_tools())
}

#[tauri::command]
async fn call_mcp_tool(
    state: State<'_, WorkspaceState>,
    call: mcp::McpToolCall,
    workspace: Option<String>,
) -> Result<mcp::McpToolResult, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let mesh = mcp::McpRuntimeMesh::for_workspace(&workspace)?;
    mesh.call_tool(call).await
}

#[tauri::command]
async fn execute_task_graph(
    state: State<'_, WorkspaceState>,
    graph: task_graph::TaskGraph,
    workspace: Option<String>,
) -> Result<task_graph::TaskGraphExecution, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let mesh = mcp::McpRuntimeMesh::for_workspace(&workspace)?;
    let runner = mcp::McpTaskGraphRunner::new(&mesh, graph.id.clone());
    executor::ExecutorAgent::new()
        .execute(&graph, &runner)
        .await
}

#[tauri::command]
fn review_task_graph_execution(
    execution: task_graph::TaskGraphExecution,
) -> Result<critic::CriticReport, String> {
    Ok(critic::CriticAgent::new().review_execution(&execution))
}

fn run_git_process(
    workspace: &Path,
    args: &[&str],
    timeout: Duration,
) -> Result<GitProcessOutput, String> {
    run_git_command(ProcessCommand::new("git"), workspace, args, timeout)
}

fn run_git_command(
    mut process: ProcessCommand,
    workspace: &Path,
    args: &[&str],
    timeout: Duration,
) -> Result<GitProcessOutput, String> {
    process
        .args(args)
        .current_dir(workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = process.spawn().map_err(|e| format!("启动 git 失败: {e}"))?;

    let stdout_handle = child
        .stdout
        .take()
        .map(|stdout| thread::spawn(move || read_limited_pipe(stdout, COMMAND_OUTPUT_LIMIT_BYTES)));
    let stderr_handle = child
        .stderr
        .take()
        .map(|stderr| thread::spawn(move || read_limited_pipe(stderr, COMMAND_OUTPUT_LIMIT_BYTES)));

    let started_at = Instant::now();
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if started_at.elapsed() >= timeout {
                    timed_out = true;
                    let _ = child.kill();
                    break child
                        .wait()
                        .map_err(|e| format!("等待被终止的 git 命令结束失败: {e}"))?;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(e) => return Err(format!("等待 git 命令结束失败: {e}")),
        }
    };

    let stdout = join_captured_pipe(stdout_handle, "git stdout")?;
    let stderr = join_captured_pipe(stderr_handle, "git stderr")?;
    let exit_code = status.code().unwrap_or(if timed_out { -1 } else { 1 });

    Ok(GitProcessOutput {
        stdout: stdout.text,
        stderr: stderr.text,
        truncated: stdout.truncated || stderr.truncated,
        exit_code,
        timed_out,
        success: !timed_out && status.success(),
    })
}

fn git_failure_message(output: &GitProcessOutput) -> String {
    let detail = if output.stderr.trim().is_empty() {
        output.stdout.trim()
    } else {
        output.stderr.trim()
    };
    let fallback = if output.timed_out {
        "git 命令超时".to_string()
    } else {
        format!("git 命令失败，退出码 {}", output.exit_code)
    };
    if detail.is_empty() {
        fallback
    } else {
        detail.to_string()
    }
}

fn has_git_marker(mut path: &Path) -> bool {
    loop {
        if path.join(".git").exists() {
            return true;
        }
        match path.parent() {
            Some(parent) => path = parent,
            None => return false,
        }
    }
}

fn empty_git_status(git_available: bool, is_repo: bool, error: Option<String>) -> GitStatus {
    GitStatus {
        is_repo,
        git_available,
        clean: true,
        error,
        ..GitStatus::default()
    }
}

fn parse_git_ahead_behind(detail: &str) -> (usize, usize) {
    let mut ahead = 0;
    let mut behind = 0;
    for part in detail.split(',') {
        let trimmed = part.trim();
        if let Some(value) = trimmed.strip_prefix("ahead ") {
            ahead = value.trim().parse::<usize>().unwrap_or(0);
        } else if let Some(value) = trimmed.strip_prefix("behind ") {
            behind = value.trim().parse::<usize>().unwrap_or(0);
        }
    }
    (ahead, behind)
}

fn parse_git_branch_line(line: &str) -> GitBranchInfo {
    let mut info = GitBranchInfo::default();
    let mut text = line.strip_prefix("## ").unwrap_or(line).trim();

    if let Some(rest) = text
        .strip_prefix("No commits yet on ")
        .or_else(|| text.strip_prefix("Initial commit on "))
    {
        info.branch = Some(rest.trim().to_string());
        return info;
    }

    if let Some(bracket_start) = text.rfind(" [") {
        if text.ends_with(']') {
            let detail = &text[bracket_start + 2..text.len() - 1];
            let (ahead, behind) = parse_git_ahead_behind(detail);
            info.ahead = ahead;
            info.behind = behind;
            text = text[..bracket_start].trim();
        }
    }

    if let Some((branch, upstream)) = text.split_once("...") {
        let branch = branch.trim();
        if !branch.is_empty() {
            info.branch = Some(branch.to_string());
        }
        let upstream = upstream.trim();
        if !upstream.is_empty() {
            info.upstream = Some(upstream.to_string());
        }
    } else if !text.is_empty() {
        info.branch = Some(text.to_string());
    }

    info
}

fn is_git_conflict_status(x: char, y: char) -> bool {
    matches!(
        (x, y),
        ('D', 'D') | ('A', 'U') | ('U', 'D') | ('U', 'A') | ('D', 'U') | ('A', 'A') | ('U', 'U')
    )
}

fn parse_git_porcelain_status(output: &str) -> (GitBranchInfo, GitWorktreeCounts) {
    let mut branch = GitBranchInfo::default();
    let mut counts = GitWorktreeCounts::default();

    for line in output.lines() {
        if line.trim().is_empty() {
            continue;
        }
        if line.starts_with("## ") {
            branch = parse_git_branch_line(line);
            continue;
        }
        if line.starts_with("!!") {
            continue;
        }

        counts.changed_files += 1;
        let mut chars = line.chars();
        let x = chars.next().unwrap_or(' ');
        let y = chars.next().unwrap_or(' ');

        if x == '?' && y == '?' {
            counts.untracked_files += 1;
            continue;
        }

        if is_git_conflict_status(x, y) {
            counts.conflicted_files += 1;
            continue;
        }

        if x != ' ' && x != '?' {
            counts.staged_files += 1;
        }
        if y != ' ' && y != '?' {
            counts.unstaged_files += 1;
        }
    }

    (branch, counts)
}

fn parse_git_numstat(output: &str) -> GitNumstatCounts {
    let mut counts = GitNumstatCounts::default();
    for line in output.lines() {
        let mut parts = line.split('\t');
        let Some(insertions) = parts.next() else {
            continue;
        };
        let Some(deletions) = parts.next() else {
            continue;
        };
        counts.insertions += insertions.parse::<usize>().unwrap_or(0);
        counts.deletions += deletions.parse::<usize>().unwrap_or(0);
    }
    counts
}

fn unquote_git_porcelain_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        let inner = &trimmed[1..trimmed.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                match chars.next() {
                    Some('"') => out.push('"'),
                    Some('\\') => out.push('\\'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => out.push('\\'),
                }
            } else {
                out.push(ch);
            }
        }
        out
    } else {
        trimmed.to_string()
    }
}

fn parse_git_porcelain_entries(output: &str, filter: Option<&str>) -> Vec<GitPorcelainEntry> {
    let filter_type = filter.unwrap_or("");
    let mut entries = Vec::new();

    for line in output.lines() {
        if line.len() < 3 {
            continue;
        }

        let mut chars = line.chars();
        let x = chars.next().unwrap_or(' ');
        let y = chars.next().unwrap_or(' ');
        let path_part = line[2..].trim_start();
        let (original_path, display_path) = if let Some(arrow_pos) = path_part.find(" -> ") {
            (
                Some(unquote_git_porcelain_path(&path_part[..arrow_pos])),
                unquote_git_porcelain_path(&path_part[arrow_pos + 4..]),
            )
        } else {
            (None, unquote_git_porcelain_path(path_part))
        };

        let primary_status = if x == '?' && y == '?' {
            "U"
        } else if x == 'R' || y == 'R' {
            "R"
        } else if x == 'D' || y == 'D' {
            "D"
        } else if x == 'A' || y == 'A' {
            "A"
        } else {
            "M"
        };

        match filter_type {
            "changed" | "modified" => {
                if primary_status != "M" && primary_status != "R" {
                    continue;
                }
            }
            "added" => {
                if primary_status != "A" && primary_status != "U" {
                    continue;
                }
            }
            "deleted" => {
                if primary_status != "D" {
                    continue;
                }
            }
            "untracked" => {
                if primary_status != "U" {
                    continue;
                }
            }
            _ => {}
        }

        entries.push(GitPorcelainEntry {
            path: display_path,
            original_path,
            status: primary_status.to_string(),
        });
    }

    entries
}

fn is_valid_git_branch_name(branch: &str) -> bool {
    let trimmed = branch.trim();
    if trimmed.is_empty() || trimmed != branch || trimmed == "HEAD" || trimmed.starts_with('-') {
        return false;
    }
    if trimmed.starts_with('/') || trimmed.ends_with('/') || trimmed.ends_with(".lock") {
        return false;
    }
    if trimmed.contains("..") || trimmed.contains("//") || trimmed.contains("@{") {
        return false;
    }
    if trimmed
        .chars()
        .any(|ch| ch.is_control() || ch.is_whitespace() || "\\~^:?*[".contains(ch))
    {
        return false;
    }
    trimmed.split('/').all(|part| {
        !part.is_empty() && !part.starts_with('.') && !part.ends_with('.') && part != "@"
    })
}

fn get_git_status_for_workspace(
    workspace: &Path,
    include_stats: bool,
) -> Result<GitStatus, String> {
    let timeout = Duration::from_millis(10_000);
    let repo = match run_git_process(workspace, &["rev-parse", "--show-toplevel"], timeout) {
        Ok(output) if output.success => output.stdout.trim().to_string(),
        Ok(_) => return Ok(empty_git_status(true, false, None)),
        Err(error) => {
            return Ok(empty_git_status(
                false,
                has_git_marker(workspace),
                Some(error),
            ));
        }
    };

    let repo_root = PathBuf::from(repo.trim());
    let repo_root_string = repo_root.to_string_lossy().to_string();
    let status_output = run_git_process(
        &repo_root,
        &["status", "--porcelain=v1", "--branch"],
        timeout,
    )?;
    if !status_output.success {
        return Ok(GitStatus {
            is_repo: true,
            git_available: true,
            repo_root: Some(repo_root_string),
            clean: true,
            error: Some(git_failure_message(&status_output)),
            ..GitStatus::default()
        });
    }

    let (branch, counts) = parse_git_porcelain_status(&status_output.stdout);
    let has_head = run_git_process(&repo_root, &["rev-parse", "--verify", "HEAD"], timeout)
        .map(|output| output.success)
        .unwrap_or(false);
    let numstat = if include_stats && has_head {
        run_git_process(&repo_root, &["diff", "--numstat", "HEAD", "--"], timeout)
            .ok()
            .filter(|output| output.success)
            .map(|output| parse_git_numstat(&output.stdout))
            .unwrap_or_default()
    } else {
        GitNumstatCounts::default()
    };
    let has_origin = run_git_process(&repo_root, &["remote", "get-url", "origin"], timeout)
        .map(|output| output.success && !output.stdout.trim().is_empty())
        .unwrap_or(false);

    Ok(GitStatus {
        is_repo: true,
        git_available: true,
        repo_root: Some(repo_root_string),
        branch: branch.branch,
        upstream: branch.upstream,
        ahead: branch.ahead,
        behind: branch.behind,
        changed_files: counts.changed_files,
        insertions: numstat.insertions,
        deletions: numstat.deletions,
        untracked_files: counts.untracked_files,
        staged_files: counts.staged_files,
        unstaged_files: counts.unstaged_files,
        conflicted_files: counts.conflicted_files,
        clean: counts.changed_files == 0,
        has_origin,
        error: None,
    })
}

fn ensure_git_ready(status: &GitStatus) -> Result<(), String> {
    if !status.git_available {
        return Err(status
            .error
            .clone()
            .unwrap_or_else(|| "未找到 Git".to_string()));
    }
    if !status.is_repo {
        return Err("当前文件夹不是 Git 仓库".to_string());
    }
    Ok(())
}

fn current_git_branch(status: &GitStatus) -> Result<String, String> {
    let branch = status.branch.as_deref().unwrap_or("").trim();
    if branch.is_empty() || branch.starts_with("HEAD") {
        return Err("当前仓库不在普通分支上，无法执行该操作".to_string());
    }
    Ok(branch.to_string())
}

#[tauri::command]
fn get_git_status(
    state: State<WorkspaceState>,
    workspace: Option<String>,
    include_stats: Option<bool>,
) -> Result<GitStatus, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    get_git_status_for_workspace(&workspace, include_stats.unwrap_or(false))
}

#[tauri::command]
fn get_git_file_list(
    state: State<WorkspaceState>,
    workspace: Option<String>,
    filter: Option<String>,
) -> Result<Vec<GitFileEntry>, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let timeout = Duration::from_millis(10_000);

    let repo = match run_git_process(&workspace, &["rev-parse", "--show-toplevel"], timeout) {
        Ok(output) if output.success => output.stdout.trim().to_string(),
        Ok(_) => return Ok(Vec::new()),
        Err(_) => return Ok(Vec::new()),
    };

    let repo_root = PathBuf::from(repo.trim());
    let status_output = run_git_process(
        &repo_root,
        &["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall"],
        timeout,
    )?;

    if !status_output.success {
        return Ok(Vec::new());
    }

    let max_entries = 100;
    Ok(
        parse_git_porcelain_entries(&status_output.stdout, filter.as_deref())
            .into_iter()
            .take(max_entries)
            .map(|entry| GitFileEntry {
                path: entry.path,
                status: entry.status,
            })
            .collect(),
    )
}

fn read_git_head_file(repo_root: &Path, path: &str, timeout: Duration) -> Result<String, String> {
    let spec = format!("HEAD:{path}");
    let output = run_git_process(repo_root, &["show", &spec], timeout)?;
    if !output.success {
        return Err(git_failure_message(&output));
    }
    Ok(output.stdout)
}

fn read_worktree_text_file(repo_root: &Path, path: &str) -> Result<String, String> {
    let full_path = repo_root.join(path);
    let bytes = fs::read(&full_path).map_err(|e| format!("读取文件失败: {e}"))?;
    String::from_utf8(bytes).map_err(|_| "binary_or_non_utf8".to_string())
}

fn build_git_diff_entry(
    repo_root: &Path,
    entry: GitPorcelainEntry,
    has_head: bool,
    timeout: Duration,
) -> GitDiffEntry {
    let head_path = entry.original_path.as_deref().unwrap_or(&entry.path);
    let mut old_text = String::new();
    let mut new_text = String::new();
    let mut existed = false;
    let mut binary = false;

    if has_head && entry.status != "A" && entry.status != "U" {
        match read_git_head_file(repo_root, head_path, timeout) {
            Ok(text) => {
                old_text = text;
                existed = true;
            }
            Err(_) => {
                binary = true;
            }
        }
    }

    if entry.status != "D" {
        match read_worktree_text_file(repo_root, &entry.path) {
            Ok(text) => {
                new_text = text;
            }
            Err(_) => {
                binary = true;
            }
        }
    }

    if binary {
        old_text.clear();
        new_text.clear();
    }

    GitDiffEntry {
        path: entry.path,
        status: entry.status,
        old: old_text,
        new: new_text,
        existed,
        full_file: true,
        binary,
    }
}

#[tauri::command]
fn get_git_diff(
    state: State<WorkspaceState>,
    workspace: Option<String>,
    path: Option<String>,
    filter: Option<String>,
) -> Result<Vec<GitDiffEntry>, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let timeout = Duration::from_millis(10_000);
    let repo = match run_git_process(&workspace, &["rev-parse", "--show-toplevel"], timeout) {
        Ok(output) if output.success => output.stdout.trim().to_string(),
        Ok(_) => return Ok(Vec::new()),
        Err(_) => return Ok(Vec::new()),
    };
    let repo_root = PathBuf::from(repo.trim());
    let status_output = run_git_process(
        &repo_root,
        &["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall"],
        timeout,
    )?;
    if !status_output.success {
        return Ok(Vec::new());
    }
    let requested_path = path.map(|value| value.replace('\\', "/"));
    let has_head = run_git_process(&repo_root, &["rev-parse", "--verify", "HEAD"], timeout)
        .map(|output| output.success)
        .unwrap_or(false);

    Ok(
        parse_git_porcelain_entries(&status_output.stdout, filter.as_deref())
            .into_iter()
            .filter(|entry| {
                requested_path
                    .as_ref()
                    .map(|path| {
                        entry.path == *path || entry.original_path.as_deref() == Some(path.as_str())
                    })
                    .unwrap_or(true)
            })
            .take(100)
            .map(|entry| build_git_diff_entry(&repo_root, entry, has_head, timeout))
            .collect(),
    )
}

#[tauri::command]
fn git_commit_all(
    state: State<WorkspaceState>,
    workspace: Option<String>,
    message: String,
) -> Result<GitStatus, String> {
    let _lock = get_workspace_write_lock().lock().unwrap();
    let message = message.trim();
    if message.is_empty() {
        return Err("提交信息不能为空".to_string());
    }

    let workspace = resolve_workspace_root(&state, workspace)?;
    let status = get_git_status_for_workspace(&workspace, true)?;
    ensure_git_ready(&status)?;
    if status.conflicted_files > 0 {
        return Err("当前存在冲突文件，请先解决冲突再提交".to_string());
    }
    if status.changed_files == 0 {
        return Err("没有可提交的更改".to_string());
    }

    let repo_root = status
        .repo_root
        .as_deref()
        .ok_or_else(|| "无法确定 Git 仓库根目录".to_string())?;
    let repo_root = PathBuf::from(repo_root);
    let timeout = Duration::from_millis(120_000);

    let add = run_git_process(&repo_root, &["add", "-A"], timeout)?;
    if !add.success {
        return Err(git_failure_message(&add));
    }

    let diff = run_git_process(
        &repo_root,
        &["diff", "--cached", "--quiet", "--exit-code"],
        timeout,
    )?;
    if diff.success {
        return Err("没有可提交的更改".to_string());
    }
    if diff.exit_code != 1 {
        return Err(git_failure_message(&diff));
    }

    let commit = run_git_process(&repo_root, &["commit", "-m", message], timeout)?;
    if !commit.success {
        return Err(git_failure_message(&commit));
    }

    get_git_status_for_workspace(&repo_root, true)
}

#[tauri::command]
fn git_push_current_branch(
    state: State<WorkspaceState>,
    workspace: Option<String>,
) -> Result<GitStatus, String> {
    let _lock = get_workspace_write_lock().lock().unwrap();
    let workspace = resolve_workspace_root(&state, workspace)?;
    let status = get_git_status_for_workspace(&workspace, true)?;
    ensure_git_ready(&status)?;
    let branch = current_git_branch(&status)?;
    let repo_root = status
        .repo_root
        .as_deref()
        .ok_or_else(|| "无法确定 Git 仓库根目录".to_string())?;
    let repo_root = PathBuf::from(repo_root);
    let timeout = Duration::from_millis(120_000);
    let push = if status.upstream.is_some() {
        run_git_process(&repo_root, &["push"], timeout)?
    } else if status.has_origin {
        run_git_process(
            &repo_root,
            &["push", "-u", "origin", branch.as_str()],
            timeout,
        )?
    } else {
        return Err("当前分支没有 upstream，且没有 origin remote".to_string());
    };

    if !push.success {
        return Err(git_failure_message(&push));
    }

    get_git_status_for_workspace(&repo_root, true)
}

#[tauri::command]
fn git_create_branch(
    state: State<WorkspaceState>,
    workspace: Option<String>,
    branch: String,
) -> Result<GitStatus, String> {
    let _lock = get_workspace_write_lock().lock().unwrap();
    let branch = branch.trim();
    if !is_valid_git_branch_name(branch) {
        return Err("分支名不合法".to_string());
    }

    let workspace = resolve_workspace_root(&state, workspace)?;
    let status = get_git_status_for_workspace(&workspace, true)?;
    ensure_git_ready(&status)?;
    let repo_root = status
        .repo_root
        .as_deref()
        .ok_or_else(|| "无法确定 Git 仓库根目录".to_string())?;
    let repo_root = PathBuf::from(repo_root);
    let timeout = Duration::from_millis(60_000);

    let check = run_git_process(
        &repo_root,
        &["check-ref-format", "--branch", branch],
        timeout,
    )?;
    if !check.success {
        return Err(git_failure_message(&check));
    }

    let created = run_git_process(&repo_root, &["switch", "-c", branch], timeout)?;
    if !created.success {
        return Err(git_failure_message(&created));
    }

    get_git_status_for_workspace(&repo_root, true)
}

fn start_pty_reader_thread(
    mut reader: Box<dyn Read + Send>,
    buffer: Arc<Mutex<PtyBuffer>>,
    app: AppHandle,
    session_key: String,
) {
    std::thread::spawn(move || {
        let mut chunk = [0_u8; 4096];
        let mut pending_utf8 = Vec::new();
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    let data = &chunk[..n];
                    if let Ok(mut shared) = buffer.lock() {
                        shared.append(data);
                    } else {
                        break;
                    }

                    let text = decode_utf8_stream_chunk(&mut pending_utf8, data);
                    if !text.is_empty() {
                        let _ = app.emit(
                            "pty-data",
                            PtyDataPayload {
                                session_key: session_key.clone(),
                                chunk: text,
                            },
                        );
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
    });
}

// endregion

// region: IPC 命令实现

#[tauri::command]
fn get_workspace_root(state: State<WorkspaceState>) -> Result<String, String> {
    let root = state.get_root()?;
    Ok(root.to_string_lossy().to_string())
}

#[tauri::command]
fn set_workspace_root(state: State<WorkspaceState>, path: String) -> Result<String, String> {
    let canonical = canonicalize_workspace_dir(&path)?;
    state.set_root(canonical.clone())?;
    Ok(canonical.to_string_lossy().to_string())
}

#[tauri::command]
fn canonicalize_workspace_path(path: String) -> Result<String, String> {
    Ok(canonicalize_workspace_dir(&path)?
        .to_string_lossy()
        .to_string())
}

pub use workspace_engine::EngineProfile;

pub fn inspect_workspace_engine_profile_in_workspace(
    workspace: &Path,
    context_paths: &[String],
    project_root_hint: Option<&str>,
) -> Option<EngineProfile> {
    workspace_engine::inspect(workspace, context_paths, project_root_hint)
}

#[tauri::command]
async fn inspect_workspace_engine_profile(
    workspace: String,
    context_paths: Vec<String>,
    project_root_hint: Option<String>,
) -> Result<Option<EngineProfile>, String> {
    run_file_read_io(move || {
        Ok(inspect_workspace_engine_profile_in_workspace(
            Path::new(workspace.trim()),
            &context_paths,
            project_root_hint.as_deref(),
        ))
    })
    .await
}

#[tauri::command]
async fn read_file(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    path: String,
    workspace: Option<String>,
    full_access: Option<bool>,
) -> Result<String, String> {
    run_logged_workspace_read(app, &state, path, workspace, "read_file", move |path, root| {
        read_file_in_workspace(path, file_tool_root(root, path, full_access))
    }).await
}

async fn run_logged_workspace_read<T: Send + 'static>(
    app: AppHandle,
    state: &WorkspaceState,
    path: String,
    workspace: Option<String>,
    name: &'static str,
    read: impl FnOnce(&str, &Path) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let workspace = workspace.filter(|root| !root.trim().is_empty());
    let root = match &workspace {
        Some(root) => PathBuf::from(root.trim()),
        None => state.get_root()?,
    };
    let default_root = root.clone();
    let target = path.clone();
    let operation = run_file_read_io(move || {
        resolve_workspace_root(&WorkspaceState::new(default_root), workspace)
            .and_then(|workspace| read(&target, &workspace))
    });
    observe_workspace_read(name, &root, &path, operation, |source, data| {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            record_debug_log(&app, "info", &source, data.to_string());
        })
    })
    .await
}

async fn observe_workspace_read<T, F: std::future::Future>(
    name: &str,
    root: &Path,
    path: &str,
    operation: impl std::future::Future<Output = Result<T, String>>,
    mut log: impl FnMut(String, Value) -> F,
) -> Result<T, String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT_OPERATION_ID: AtomicU64 = AtomicU64::new(1);
    const SLOW_READ: Duration = Duration::from_millis(250);

    let started = tokio::time::Instant::now();
    // The timer only controls logging. Retain the same future across the threshold.
    let mut operation = std::pin::pin!(operation);
    let completed = match tokio::time::timeout(SLOW_READ, &mut operation).await {
        Ok(Ok(value)) if started.elapsed() < SLOW_READ => return Ok(value),
        Ok(result) => Some(result),
        Err(_) => None,
    };
    let target = Path::new(path);
    let relative = target.strip_prefix(root).unwrap_or(target);
    let label = if relative.has_root() {
        "[absolute path]"
    } else {
        relative.to_str().unwrap_or_default()
    };
    let mut details = json!({
        "operationId": NEXT_OPERATION_ID.fetch_add(1, Ordering::Relaxed),
        "workspaceHash": stable_project_hash(&root.to_string_lossy()),
        "path": terminal_credentials::redact(label).chars().take(256).collect::<String>(),
        "elapsedMs": started.elapsed().as_millis(),
        "result": "pending",
    });
    let result = match completed {
        Some(result) => result,
        None => {
            let _ = log(format!("{name}.start"), details.clone()).await;
            operation.await
        }
    };
    details["elapsedMs"] = json!(started.elapsed().as_millis());
    details["result"] = json!(if result.is_ok() { "ok" } else { "error" });
    if let Err(error) = &result {
        // Native errors can include absolute paths and other untrusted text.
        let code = error.split(':').next().unwrap_or_default();
        details["errorCode"] = json!(match code {
            "READ_PATH_OUT_OF_WORKSPACE" | "READ_TARGET_NOT_FOUND" | "READ_PARENT_NOT_DIRECTORY"
            | "READ_TARGET_INACCESSIBLE" | "FILE_READ_NOT_REGULAR" | "FILE_READ_WORKER_FAILED" => code,
            "list_directory 目标不是目录" => "READ_TARGET_NOT_DIRECTORY",
            "工作区路径不存在" | "工作区路径必须是目录" | "无法解析工作区路径" => "WORKSPACE_UNAVAILABLE",
            _ => "FILE_READ_FAILED",
        });
    }
    let _ = log(format!("{name}.finish"), details).await;
    result
}

fn read_file_in_workspace(path: &str, workspace: &Path) -> Result<String, String> {
    let mut file = open_regular_workspace_file(path, workspace)?;
    let mut content = String::new();
    file.read_to_string(&mut content)
        .map_err(|error| error.to_string())?;
    Ok(content)
}

fn open_regular_workspace_file(path: &str, workspace: &Path) -> Result<File, String> {
    let real_path = resolve_existing_path(path, workspace)?;
    if !fs::metadata(&real_path)
        .map_err(|error| error.to_string())?
        .is_file()
    {
        return Err("FILE_READ_NOT_REGULAR: 目标不是普通文件".to_string());
    }
    let file = File::open(&real_path).map_err(|error| error.to_string())?;
    if !file
        .metadata()
        .map_err(|error| error.to_string())?
        .is_file()
    {
        return Err("FILE_READ_NOT_REGULAR: 目标不是普通文件".to_string());
    }
    Ok(file)
}

async fn run_file_read_io<T, F>(operation: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|error| format!("FILE_READ_WORKER_FAILED: {error}"))?
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FileMetadata {
    path: String,
    size_bytes: u64,
    modified_ms: u128,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ReadFileWindowResult {
    path: String,
    content: String,
    content_version: String,
    start_line: usize,
    end_line: usize,
    total_lines: usize,
    total_chars: usize,
    returned_chars: usize,
    truncated: bool,
    next_start_line: Option<usize>,
    returned_start_char: Option<usize>,
    returned_end_char: Option<usize>,
    next_start_char: Option<usize>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenFileExternalResult {
    path: String,
    opened: bool,
}

fn read_file_window_from_reader<R: BufRead>(
    path: String,
    reader: &mut R,
    start_line: Option<usize>,
    end_line: Option<usize>,
    max_lines: Option<usize>,
    max_chars: Option<usize>,
    start_char: Option<usize>,
) -> Result<ReadFileWindowResult, String> {
    let start = start_line.unwrap_or(1).max(1);
    let requested_max_lines = max_lines
        .unwrap_or(READ_FILE_WINDOW_DEFAULT_MAX_LINES)
        .clamp(1, READ_FILE_WINDOW_MAX_LINES);
    let requested_end = end_line
        .filter(|end| *end >= start)
        .unwrap_or(start.saturating_add(requested_max_lines).saturating_sub(1))
        .min(start.saturating_add(requested_max_lines).saturating_sub(1));
    let char_limit = max_chars
        .unwrap_or(READ_FILE_WINDOW_DEFAULT_MAX_CHARS)
        .clamp(1, READ_FILE_WINDOW_MAX_CHARS);
    let requested_start_char = start_char.unwrap_or(0);
    let requested_end_char = requested_start_char.saturating_add(char_limit);
    let mut raw = String::new();
    let mut content = String::new();
    let mut total_lines = 0usize;
    let mut total_chars = 0usize;
    let mut selected_lines = 0usize;
    let mut selected_chars = 0usize;
    let mut selection_closed = false;
    let mut long_line_char_range: Option<(usize, usize)> = None;
    let mut content_hasher = Sha256::new();

    loop {
        raw.clear();
        let bytes = reader
            .read_line(&mut raw)
            .map_err(|error| error.to_string())?;
        if bytes == 0 {
            break;
        }
        content_hasher.update(raw.as_bytes());
        let line_start_char = total_chars;
        let line_chars = raw.chars().count();
        let line_end_char = line_start_char.saturating_add(line_chars);
        total_lines += 1;
        total_chars = line_end_char;

        if start_char.is_some() {
            let overlap_start = requested_start_char.max(line_start_char);
            let overlap_end = requested_end_char.min(line_end_char);
            if overlap_start < overlap_end {
                content.extend(
                    raw.chars()
                        .skip(overlap_start - line_start_char)
                        .take(overlap_end - overlap_start),
                );
            }
            continue;
        }
        if total_lines < start || total_lines > requested_end || selection_closed {
            continue;
        }
        if selected_lines == 0 && line_chars > char_limit {
            content.extend(raw.chars().take(char_limit));
            selected_chars = char_limit;
            long_line_char_range =
                Some((line_start_char, line_start_char.saturating_add(char_limit)));
            selection_closed = true;
            continue;
        }
        if selected_lines > 0 && selected_chars.saturating_add(line_chars) > char_limit {
            selection_closed = true;
            continue;
        }
        content.push_str(&raw);
        selected_lines += 1;
        selected_chars = selected_chars.saturating_add(line_chars);
    }

    let content_version = format!("sha256-{:x}", content_hasher.finalize());
    if start_char.is_some() {
        let returned_start_char = requested_start_char.min(total_chars);
        let returned_end_char = requested_end_char.min(total_chars);
        return Ok(ReadFileWindowResult {
            path,
            content,
            content_version,
            start_line: 0,
            end_line: 0,
            total_lines,
            total_chars,
            returned_chars: returned_end_char.saturating_sub(returned_start_char),
            truncated: returned_start_char != 0 || returned_end_char != total_chars,
            next_start_line: None,
            returned_start_char: Some(returned_start_char),
            returned_end_char: Some(returned_end_char),
            next_start_char: (returned_end_char < total_chars).then_some(returned_end_char),
        });
    }
    if let Some((returned_start_char, returned_end_char)) = long_line_char_range {
        return Ok(ReadFileWindowResult {
            path,
            content,
            content_version,
            start_line: 0,
            end_line: 0,
            total_lines,
            total_chars,
            returned_chars: returned_end_char.saturating_sub(returned_start_char),
            truncated: true,
            next_start_line: None,
            returned_start_char: Some(returned_start_char),
            returned_end_char: Some(returned_end_char),
            next_start_char: Some(returned_end_char),
        });
    }

    let returned_start = if selected_lines == 0 { 0 } else { start };
    let returned_end = if selected_lines == 0 {
        0
    } else {
        returned_start + selected_lines.saturating_sub(1)
    };
    let more_requested_lines =
        returned_end > 0 && returned_end < requested_end.min(total_lines.max(1));
    let more_file_lines = returned_end > 0 && returned_end < total_lines;
    let not_whole_file = total_lines > 0 && (returned_start != 1 || returned_end != total_lines);
    let truncated = not_whole_file || more_requested_lines || more_file_lines;

    Ok(ReadFileWindowResult {
        path,
        content,
        content_version,
        start_line: returned_start,
        end_line: returned_end,
        total_lines,
        total_chars,
        returned_chars: selected_chars,
        truncated,
        next_start_line: if more_file_lines || more_requested_lines {
            Some(returned_end + 1)
        } else {
            None
        },
        returned_start_char: None,
        returned_end_char: None,
        next_start_char: None,
    })
}

#[tauri::command]
fn get_file_metadata(
    state: State<WorkspaceState>,
    path: String,
    workspace: Option<String>,
    full_access: Option<bool>,
) -> Result<FileMetadata, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let root = file_tool_root(&workspace, &path, full_access);
    let raw_path = if Path::new(&path).is_absolute() {
        PathBuf::from(&path)
    } else {
        root.join(&path)
    };
    let real_path = match raw_path.canonicalize() {
        Ok(real_path) => real_path,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(format!("FILE_METADATA_NOT_FOUND: {error}"));
        }
        Err(error) => return Err(format!("FILE_METADATA_UNAVAILABLE: {error}")),
    };
    // Windows returns a verbatim drive prefix for a canonicalized path.
    let root = root.canonicalize().map_err(|error| format!("FILE_METADATA_UNAVAILABLE: {error}"))?;
    ensure_in_workspace(&real_path, &root)
        .map_err(|error| format!("FILE_METADATA_UNAVAILABLE: {error}"))?;
    if !real_path.is_file() {
        return Err("FILE_METADATA_UNAVAILABLE: get_file_metadata 目标不是文件".to_string());
    }
    let metadata = fs::metadata(&real_path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            format!("FILE_METADATA_NOT_FOUND: {error}")
        } else {
            format!("FILE_METADATA_UNAVAILABLE: {error}")
        }
    })?;
    let modified_ms = metadata
        .modified()
        .map_err(|e| format!("读取文件修改时间失败: {e}"))?
        .duration_since(UNIX_EPOCH)
        .map_err(|e| format!("文件修改时间早于 UNIX_EPOCH: {e}"))?
        .as_millis();

    Ok(FileMetadata {
        path: real_path.to_string_lossy().to_string(),
        size_bytes: metadata.len(),
        modified_ms,
    })
}

const WORKSPACE_VERSION_BYTE_LIMIT: u64 = 16 * 1024 * 1024;

fn workspace_content_version(file: File) -> std::io::Result<Option<String>> {
    let mut hash = Sha256::new();
    let size = std::io::copy(&mut file.take(WORKSPACE_VERSION_BYTE_LIMIT + 1), &mut hash)?;
    Ok((size <= WORKSPACE_VERSION_BYTE_LIMIT).then(|| format!("sha256-{:x}", hash.finalize())))
}

/// Positive observations only. Inaccessible or ambiguous entries stay unknown.
#[doc(hidden)]
pub fn observe_workspace_versions(
    workspace: &Path,
    paths: &[String],
    include_present: bool,
) -> Vec<(String, String)> {
    observe_file_versions(workspace, paths, include_present, None)
}

fn observe_file_versions(
    workspace: &Path,
    paths: &[String],
    include_present: bool,
    full_access: Option<bool>,
) -> Vec<(String, String)> {
    paths
        .iter()
        .take(32)
        .filter_map(|path| {
            let workspace = file_tool_root(workspace, path, full_access);
            let trusted = trusted_execution::resolve_workspace_path(
                workspace,
                path,
                trusted_execution::WorkspacePathMode::AllowMissing,
            )
            .ok()?;
            let version = match fs::symlink_metadata(trusted.path()) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => "deleted".into(),
                Ok(meta) if include_present && meta.is_file() => {
                    let file = open_regular_workspace_file(path, workspace).ok()?;
                    workspace_content_version(file).ok()??
                }
                _ => return None,
            };
            Some((path.clone(), version))
        })
        .collect()
}

#[tauri::command]
async fn observe_worktree_versions(
    workspace: String,
    paths: Vec<String>,
    full_access: Option<bool>,
) -> Result<Vec<(String, String)>, String> {
    run_file_read_io(move || {
        let workspace = canonicalize_workspace_dir(&workspace)?;
        Ok(observe_file_versions(&workspace, &paths, true, full_access))
    })
    .await
}

#[tauri::command]
async fn observe_worktree_absence(
    workspace: String,
    paths: Vec<String>,
    full_access: Option<bool>,
) -> Result<Vec<String>, String> {
    run_file_read_io(move || {
        let workspace = canonicalize_workspace_dir(&workspace)?;
        Ok(observe_file_versions(&workspace, &paths, false, full_access)
            .into_iter()
            .map(|(path, _)| path)
            .collect())
    }).await
}

const PROJECT_INIT_TARGET_NAME: &str = "AGENTS.md";
const PROJECT_INIT_MAX_CONTENT_BYTES: usize = 1024 * 1024;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInitTargetSnapshot {
    canonical_workspace: String,
    target_path: String,
    exists: bool,
    content: String,
    content_version: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInitCommitResult {
    canonical_workspace: String,
    target_path: String,
    created: bool,
    unchanged: bool,
    content_version: String,
}

fn project_init_content_version(content: &str) -> String {
    format!("sha256-{:x}", Sha256::digest(content.as_bytes()))
}

pub fn inspect_project_init_target_in_workspace(
    workspace: &Path,
) -> Result<ProjectInitTargetSnapshot, String> {
    let raw_target = workspace.join(PROJECT_INIT_TARGET_NAME);
    let metadata = match fs::symlink_metadata(&raw_target) {
        Ok(metadata) => Some(metadata),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => {
            return Err(format!(
                "PROJECT_INIT_TARGET_UNAVAILABLE: 无法访问 {}: {error}",
                raw_target.display()
            ));
        }
    };

    if let Some(metadata) = metadata {
        if metadata.file_type().is_symlink() {
            return Err(
                "PROJECT_INIT_TARGET_SYMLINK: AGENTS.md 是符号链接，已拒绝初始化".to_string(),
            );
        }
        if !metadata.is_file() {
            return Err("PROJECT_INIT_TARGET_INVALID: AGENTS.md 不是普通文件".to_string());
        }
        if metadata.len() as usize > PROJECT_INIT_MAX_CONTENT_BYTES {
            return Err(format!(
                "PROJECT_INIT_TARGET_TOO_LARGE: AGENTS.md 超过 {} bytes",
                PROJECT_INIT_MAX_CONTENT_BYTES
            ));
        }
        let real_target = resolve_existing_path(PROJECT_INIT_TARGET_NAME, workspace)?;
        if real_target != raw_target {
            return Err(
                "PROJECT_INIT_TARGET_IDENTITY_CHANGED: AGENTS.md 的真实路径与预期不一致"
                    .to_string(),
            );
        }
        let bytes = fs::read(&real_target)
            .map_err(|error| format!("PROJECT_INIT_TARGET_UNAVAILABLE: {error}"))?;
        let content = String::from_utf8(bytes)
            .map_err(|_| "PROJECT_INIT_TARGET_NOT_UTF8: AGENTS.md 必须是 UTF-8 文本".to_string())?;
        let content_version = Some(project_init_content_version(&content));
        return Ok(ProjectInitTargetSnapshot {
            canonical_workspace: workspace.to_string_lossy().to_string(),
            target_path: real_target.to_string_lossy().to_string(),
            exists: true,
            content,
            content_version,
        });
    }

    let target = resolve_write_path(PROJECT_INIT_TARGET_NAME, workspace)?;
    if target != raw_target {
        return Err(
            "PROJECT_INIT_TARGET_IDENTITY_CHANGED: AGENTS.md 的待写入路径与预期不一致".to_string(),
        );
    }
    Ok(ProjectInitTargetSnapshot {
        canonical_workspace: workspace.to_string_lossy().to_string(),
        target_path: target.to_string_lossy().to_string(),
        exists: false,
        content: String::new(),
        content_version: None,
    })
}

fn resolve_active_project_init_workspace(
    state: &WorkspaceState,
    workspace: &str,
) -> Result<PathBuf, String> {
    let expected = canonicalize_workspace_dir(workspace.trim())?;
    let active = state.get_root()?;
    if active != expected {
        return Err(
            "PROJECT_INIT_WORKSPACE_STALE: 当前工作区已切换，请重新生成审阅内容".to_string(),
        );
    }
    Ok(expected)
}

#[tauri::command]
fn inspect_project_init_target(
    state: State<WorkspaceState>,
    workspace: String,
) -> Result<ProjectInitTargetSnapshot, String> {
    let workspace = resolve_active_project_init_workspace(&state, &workspace)?;
    inspect_project_init_target_in_workspace(&workspace)
}

fn resolve_open_file_external_path(path: &str, workspace: &Path) -> Result<PathBuf, String> {
    let real_path = resolve_existing_path(path, workspace)?;
    if !real_path.is_file() {
        return Err("open_file_external 目标不是文件".to_string());
    }
    Ok(real_path)
}

#[tauri::command]
fn open_file_external(
    app: AppHandle,
    state: State<WorkspaceState>,
    path: String,
    workspace: Option<String>,
) -> Result<OpenFileExternalResult, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let real_path = resolve_open_file_external_path(&path, &workspace)?;
    let open_path = real_path.to_string_lossy().to_string();
    app.opener()
        .open_path(open_path.clone(), None::<&str>)
        .map_err(|e| format!("无法使用系统默认应用打开文件：{e}"))?;

    Ok(OpenFileExternalResult {
        path: open_path,
        opened: true,
    })
}

#[tauri::command]
async fn read_file_window(
    state: State<'_, WorkspaceState>,
    path: String,
    workspace: Option<String>,
    start_line: Option<usize>,
    end_line: Option<usize>,
    max_lines: Option<usize>,
    max_chars: Option<usize>,
    start_char: Option<usize>,
    full_access: Option<bool>,
) -> Result<ReadFileWindowResult, String> {
    let default_root = if workspace
        .as_deref()
        .is_some_and(|path| !path.trim().is_empty())
    {
        PathBuf::new()
    } else {
        state.get_root()?
    };
    run_file_read_io(move || {
        let workspace = resolve_workspace_root(&WorkspaceState::new(default_root), workspace)?;
        let root = file_tool_root(&workspace, &path, full_access).to_path_buf();
        read_file_window_in_workspace(
            path, &root, start_line, end_line, max_lines, max_chars, start_char,
        )
    })
    .await
}

fn read_file_window_in_workspace(
    path: String,
    workspace: &Path,
    start_line: Option<usize>,
    end_line: Option<usize>,
    max_lines: Option<usize>,
    max_chars: Option<usize>,
    start_char: Option<usize>,
) -> Result<ReadFileWindowResult, String> {
    let file = open_regular_workspace_file(&path, workspace)?;
    let mut reader = BufReader::new(file);
    read_file_window_from_reader(
        path,
        &mut reader,
        start_line,
        end_line,
        max_lines,
        max_chars,
        start_char,
    )
}

#[tauri::command]
fn write_file(
    state: State<WorkspaceState>,
    path: String,
    content: String,
    workspace: Option<String>,
    expected_version: Option<String>,
    full_access: Option<bool>,
) -> Result<(), String> {
    let _lock = get_workspace_write_lock().lock().unwrap();
    let workspace = resolve_workspace_root(&state, workspace)?;
    let root = file_tool_root(&workspace, &path, full_access);
    if root != workspace && expected_version.is_none() {
        return Err("WORKSPACE_WRITE_SOURCE_CHANGED: external replacement requires the reviewed file version".into());
    }
    let workspace = root;
    let real_path = resolve_write_path(&path, workspace)?;
    if real_path.exists() && real_path.is_dir() {
        return Err("write_file 目标是目录，无法写入".to_string());
    }
    if let Some(parent) = real_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建父目录失败: {e}"))?;
    }
    let real_path = revalidate_write_path(&real_path, workspace)?;
    if real_path.is_dir() {
        return Err("write_file 目标是目录，无法写入".to_string());
    }
    if let Some(expected) = expected_version {
        return replace_workspace_file_if_current(real_path, content, workspace, &expected);
    }
    fs::write(real_path, content).map_err(|e| format!("写入文件失败: {e}"))
}

// Edits and their rollback check the expected bytes under the same write
// lock, after staging the replacement and immediately before swapping it.
fn replace_workspace_file_if_current(
    target: PathBuf,
    content: String,
    workspace: &Path,
    expected: &str,
) -> Result<(), String> {
    write_file_atomic_resolved(target.clone(), content, workspace, |staged| {
        let changed = "WORKSPACE_WRITE_SOURCE_CHANGED: File changed after review.";
        if revalidate_existing_write_path(&target, workspace).as_ref() != Ok(&target) {
            return Err(changed.to_owned());
        }
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&target)
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::NotFound => changed.to_owned(),
                _ => e.to_string(),
            })?;
        let permissions = file.metadata().map_err(|e| e.to_string())?.permissions();
        if workspace_content_version(file)
            .map_err(|e| e.to_string())?
            .as_deref()
            != Some(expected)
        {
            return Err(changed.to_owned());
        }
        fs::set_permissions(staged, permissions).map_err(|e| e.to_string())
    })
}

#[tauri::command]
fn write_file_create_new(
    state: State<WorkspaceState>,
    path: String,
    content: String,
    workspace: Option<String>,
    full_access: Option<bool>,
) -> Result<(), String> {
    let _lock = get_workspace_write_lock().lock().unwrap();
    let workspace = resolve_workspace_root(&state, workspace)?;
    let workspace = file_tool_root(&workspace, &path, full_access);
    let real_path = resolve_write_path(&path, workspace)?;
    if let Some(parent) = real_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建父目录失败: {e}"))?;
    }
    let real_path = revalidate_write_path(&real_path, workspace)?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&real_path)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                format!("CREATE_NEW_TARGET_EXISTS: {}", real_path.display())
            } else {
                format!("创建新文件失败: {error}")
            }
        })?;
    if let Err(error) = file.write_all(content.as_bytes()) {
        drop(file);
        let cleanup = fs::remove_file(&real_path)
            .err()
            .map(|cleanup_error| format!("；清理未完成文件失败: {cleanup_error}"))
            .unwrap_or_default();
        return Err(format!("写入新文件失败: {error}{cleanup}"));
    }
    Ok(())
}

#[tauri::command]
fn write_file_atomic(
    state: State<WorkspaceState>,
    path: String,
    content: String,
    workspace: Option<String>,
) -> Result<(), String> {
    let _lock = get_workspace_write_lock().lock().unwrap();
    let workspace = resolve_workspace_root(&state, workspace)?;
    let mut real_path = resolve_write_path(&path, &workspace)?;
    if real_path.exists() && real_path.is_dir() {
        return Err("write_file_atomic 目标是目录，无法写入".to_string());
    }
    let parent = real_path
        .parent()
        .ok_or_else(|| "无法解析目标父目录".to_string())?
        .to_path_buf();
    fs::create_dir_all(&parent).map_err(|e| format!("创建父目录失败: {e}"))?;
    real_path = revalidate_write_path(&real_path, &workspace)?;
    if real_path.is_dir() {
        return Err("write_file_atomic 目标是目录，无法写入".to_string());
    }
    write_file_atomic_resolved(real_path, content, &workspace, |_| Ok(()))
}

fn write_file_atomic_resolved<F>(
    mut real_path: PathBuf,
    content: String,
    workspace: &Path,
    before_swap: F,
) -> Result<(), String>
where
    F: FnOnce(&Path) -> Result<(), String>,
{
    let parent = real_path
        .parent()
        .ok_or_else(|| "无法解析目标父目录".to_string())?
        .to_path_buf();
    let file_name = real_path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("goal-state")
        .to_string();
    let temp_path = revalidate_write_path(
        &parent.join(format!(".{file_name}.{}.tmp", now_millis())),
        workspace,
    )?;
    let mut temp_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)
        .map_err(|e| format!("创建临时文件失败: {e}"))?;
    if let Err(error) = temp_file.write_all(content.as_bytes()) {
        drop(temp_file);
        let _ = fs::remove_file(&temp_path);
        return Err(format!("写入临时文件失败: {error}"));
    }
    if let Err(error) = temp_file.sync_all() {
        drop(temp_file);
        let _ = fs::remove_file(&temp_path);
        return Err(format!("同步临时文件失败: {error}"));
    }
    drop(temp_file);

    let temp_path = match revalidate_existing_write_path(&temp_path, workspace) {
        Ok(path) => path,
        Err(error) => {
            let _ = fs::remove_file(&temp_path);
            return Err(error);
        }
    };
    if let Err(error) = before_swap(&temp_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(error);
    }
    real_path = revalidate_write_path(&real_path, workspace)?;

    if let Err(rename_error) = fs::rename(&temp_path, &real_path) {
        if !real_path.exists() {
            let _ = fs::remove_file(&temp_path);
            return Err(format!("原子替换文件失败: {rename_error}"));
        }

        // Windows does not replace an existing destination with rename. Keep a
        // recoverable backup while swapping the new file into place.
        real_path = revalidate_existing_write_path(&real_path, workspace)?;
        let backup_path = revalidate_write_path(
            &parent.join(format!(".{file_name}.{}.bak", now_millis())),
            workspace,
        )?;
        fs::rename(&real_path, &backup_path).map_err(|e| format!("创建原子写入备份失败: {e}"))?;
        let swap_result = (|| -> Result<(), String> {
            let temp_path = revalidate_existing_write_path(&temp_path, workspace)?;
            real_path = revalidate_write_path(&real_path, workspace)?;
            fs::rename(&temp_path, &real_path).map_err(|error| format!("替换目标文件失败: {error}"))
        })();
        if let Err(swap_error) = swap_result {
            let rollback_result = (|| -> Result<(), String> {
                let backup_path = revalidate_existing_write_path(&backup_path, workspace)?;
                let target_path = revalidate_write_path(&real_path, workspace)?;
                fs::rename(&backup_path, &target_path)
                    .map_err(|error| format!("恢复原文件失败: {error}"))
            })();
            if let Ok(temp_path) = revalidate_existing_write_path(&temp_path, workspace) {
                let _ = fs::remove_file(temp_path);
            }
            return Err(match rollback_result {
                Ok(()) => swap_error,
                Err(rollback_error) => format!("{swap_error}；{rollback_error}"),
            });
        }
        let _ = fs::remove_file(backup_path);
    }
    Ok(())
}

fn create_file_atomic_resolved(
    real_path: PathBuf,
    content: String,
    workspace: &Path,
) -> Result<(), String> {
    let parent = real_path
        .parent()
        .ok_or_else(|| "PROJECT_INIT_WRITE_FAILED: 无法解析目标父目录".to_string())?
        .to_path_buf();
    let file_name = real_path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(PROJECT_INIT_TARGET_NAME);
    let temp_path = revalidate_write_path(
        &parent.join(format!(".{file_name}.{}.tmp", now_millis())),
        workspace,
    )?;
    let mut temp_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)
        .map_err(|error| format!("PROJECT_INIT_WRITE_FAILED: {error}"))?;
    if let Err(error) = temp_file.write_all(content.as_bytes()) {
        drop(temp_file);
        let _ = fs::remove_file(&temp_path);
        return Err(format!("PROJECT_INIT_WRITE_FAILED: {error}"));
    }
    if let Err(error) = temp_file.sync_all() {
        drop(temp_file);
        let _ = fs::remove_file(&temp_path);
        return Err(format!("PROJECT_INIT_WRITE_FAILED: {error}"));
    }
    drop(temp_file);

    let publish_result = (|| -> Result<(), String> {
        let temp_path = revalidate_existing_write_path(&temp_path, workspace)?;
        let target_path = revalidate_write_path(&real_path, workspace)?;
        fs::hard_link(&temp_path, &target_path).map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                "PROJECT_INIT_CONTENT_STALE: AGENTS.md 在审阅后已创建，请重新生成 diff".to_string()
            } else {
                format!("PROJECT_INIT_WRITE_FAILED: 无法原子发布 AGENTS.md: {error}")
            }
        })
    })();
    let _ = fs::remove_file(&temp_path);
    publish_result
}

pub fn commit_project_init_in_workspace(
    workspace: &Path,
    expected_target_path: &str,
    expected_base_version: Option<&str>,
    content: String,
) -> Result<ProjectInitCommitResult, String> {
    if content.len() > PROJECT_INIT_MAX_CONTENT_BYTES {
        return Err(format!(
            "PROJECT_INIT_CONTENT_TOO_LARGE: 待写入内容超过 {} bytes",
            PROJECT_INIT_MAX_CONTENT_BYTES
        ));
    }
    let reviewed = inspect_project_init_target_in_workspace(workspace)?;
    if reviewed.target_path != expected_target_path {
        return Err("PROJECT_INIT_TARGET_STALE: AGENTS.md 路径在审阅后发生变化".to_string());
    }
    if reviewed.content_version.as_deref() != expected_base_version {
        return Err(
            "PROJECT_INIT_CONTENT_STALE: AGENTS.md 在审阅后已被修改，请重新生成 diff".to_string(),
        );
    }
    let next_version = project_init_content_version(&content);
    if reviewed.exists && reviewed.content == content {
        return Ok(ProjectInitCommitResult {
            canonical_workspace: reviewed.canonical_workspace,
            target_path: reviewed.target_path,
            created: false,
            unchanged: true,
            content_version: next_version,
        });
    }

    let target_path = PathBuf::from(&reviewed.target_path);
    if !reviewed.exists {
        create_file_atomic_resolved(target_path, content, workspace)?;
        return Ok(ProjectInitCommitResult {
            canonical_workspace: reviewed.canonical_workspace,
            target_path: reviewed.target_path,
            created: true,
            unchanged: false,
            content_version: next_version,
        });
    }

    let expected_path = reviewed.target_path.clone();
    let expected_version = reviewed.content_version.clone();
    write_file_atomic_resolved(target_path, content, workspace, |_| {
        // Re-read at the final safe boundary, after the temporary file is
        // complete but before replacing the reviewed target.
        let latest = inspect_project_init_target_in_workspace(workspace)?;
        if latest.target_path != expected_path || latest.content_version != expected_version {
            return Err(
                "PROJECT_INIT_CONTENT_STALE: AGENTS.md 在审阅后已被修改，请重新生成 diff"
                    .to_string(),
            );
        }
        Ok(())
    })?;
    Ok(ProjectInitCommitResult {
        canonical_workspace: reviewed.canonical_workspace,
        target_path: reviewed.target_path,
        created: false,
        unchanged: false,
        content_version: next_version,
    })
}

#[tauri::command]
fn commit_project_init(
    state: State<WorkspaceState>,
    workspace: String,
    expected_target_path: String,
    expected_base_version: Option<String>,
    content: String,
) -> Result<ProjectInitCommitResult, String> {
    let _lock = get_workspace_write_lock().lock().unwrap();
    let workspace = resolve_active_project_init_workspace(&state, &workspace)?;
    commit_project_init_in_workspace(
        &workspace,
        &expected_target_path,
        expected_base_version.as_deref(),
        content,
    )
}

#[tauri::command]
fn write_chat_temp_file(
    session_key: String,
    path: String,
    content: String,
) -> Result<String, String> {
    let workspace = ensure_chat_temp_root(&session_key)?;
    let real_path = resolve_write_path(&path, &workspace)?;
    if real_path.exists() && real_path.is_dir() {
        return Err("write_chat_temp_file 目标是目录，无法写入".to_string());
    }
    if let Some(parent) = real_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建聊天临时父目录失败: {e}"))?;
    }
    let real_path = revalidate_write_path(&real_path, &workspace)?;
    fs::write(&real_path, content).map_err(|e| format!("写入聊天临时文件失败: {e}"))?;
    Ok(real_path.to_string_lossy().to_string())
}

#[tauri::command]
fn write_chat_temp_file_create_new(
    session_key: String,
    path: String,
    content: String,
) -> Result<String, String> {
    let workspace = ensure_chat_temp_root(&session_key)?;
    let real_path = resolve_write_path(&path, &workspace)?;
    if let Some(parent) = real_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建聊天临时父目录失败: {e}"))?;
    }
    let real_path = revalidate_write_path(&real_path, &workspace)?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&real_path)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                format!("CREATE_NEW_TARGET_EXISTS: {}", real_path.display())
            } else {
                format!("创建聊天临时新文件失败: {error}")
            }
        })?;
    if let Err(error) = file.write_all(content.as_bytes()) {
        drop(file);
        let cleanup = fs::remove_file(&real_path)
            .err()
            .map(|cleanup_error| format!("；清理未完成文件失败: {cleanup_error}"))
            .unwrap_or_default();
        return Err(format!("写入聊天临时新文件失败: {error}{cleanup}"));
    }
    Ok(real_path.to_string_lossy().to_string())
}

#[tauri::command]
fn read_chat_temp_file(session_key: String, path: String) -> Result<String, String> {
    let workspace = ensure_chat_temp_root(&session_key)?;
    let real_path = resolve_existing_path(&path, &workspace)?;
    fs::read_to_string(real_path).map_err(|e| format!("读取聊天临时文件失败: {e}"))
}

#[tauri::command]
fn get_chat_temp_root(session_key: String) -> Result<String, String> {
    Ok(ensure_chat_temp_root(&session_key)?
        .to_string_lossy()
        .to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentIngestResult {
    path: String,
    workspace: String,
    original_path: String,
    display_name: String,
    size_bytes: u64,
}

#[tauri::command]
fn ingest_attachment_file(
    session_key: String,
    source_path: String,
) -> Result<AttachmentIngestResult, String> {
    let raw = PathBuf::from(source_path.trim());
    let source = raw
        .canonicalize()
        .map_err(|e| format!("附件路径不存在或无法访问: {e}"))?;
    if !source.is_file() {
        return Err("只能添加文件，不能添加文件夹".to_string());
    }
    if !is_supported_attachment_path(&source) {
        return Err("不支持的附件格式".to_string());
    }

    let workspace = ensure_chat_temp_root(&session_key)?;
    let display_name = source
        .file_name()
        .and_then(|value| value.to_str())
        .map(str::to_string)
        .unwrap_or_else(|| "attachment".to_string());
    let safe_name = sanitize_attachment_filename(&display_name);
    let source_key = source.to_string_lossy().to_string();
    let relative_path = format!(
        "{}/{}-{}",
        CHAT_ATTACHMENT_PREFIX,
        stable_project_hash(&source_key),
        safe_name,
    );
    let real_path = resolve_write_path(&relative_path, &workspace)?;
    if let Some(parent) = real_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建附件临时目录失败: {e}"))?;
    }
    let real_path = revalidate_write_path(&real_path, &workspace)?;
    fs::copy(&source, &real_path).map_err(|e| format!("复制附件失败: {e}"))?;
    let metadata = fs::metadata(&real_path).map_err(|e| format!("读取附件元数据失败: {e}"))?;

    Ok(AttachmentIngestResult {
        path: relative_path,
        workspace: workspace.to_string_lossy().to_string(),
        original_path: source.to_string_lossy().to_string(),
        display_name,
        size_bytes: metadata.len(),
    })
}

#[tauri::command]
fn ingest_attachment_bytes(
    session_key: String,
    file_name: String,
    bytes: Vec<u8>,
) -> Result<AttachmentIngestResult, String> {
    if bytes.is_empty() {
        return Err("附件内容为空".to_string());
    }
    let display_name = if file_name.trim().is_empty() {
        "attachment".to_string()
    } else {
        file_name.trim().to_string()
    };
    let safe_name = sanitize_attachment_filename(&display_name);
    let probe_path = PathBuf::from(&safe_name);
    if !is_supported_attachment_path(&probe_path) {
        return Err("不支持的附件格式".to_string());
    }

    let workspace = ensure_chat_temp_root(&session_key)?;
    let relative_path = format!(
        "{}/{}-{}",
        CHAT_ATTACHMENT_PREFIX,
        stable_project_hash(&format!(
            "{}:{}:{}",
            display_name,
            bytes.len(),
            now_millis()
        )),
        safe_name,
    );
    let real_path = resolve_write_path(&relative_path, &workspace)?;
    if let Some(parent) = real_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建附件临时目录失败: {e}"))?;
    }
    let real_path = revalidate_write_path(&real_path, &workspace)?;
    fs::write(&real_path, &bytes).map_err(|e| format!("写入附件失败: {e}"))?;

    Ok(AttachmentIngestResult {
        path: relative_path,
        workspace: workspace.to_string_lossy().to_string(),
        original_path: display_name.clone(),
        display_name,
        size_bytes: bytes.len() as u64,
    })
}

#[tauri::command]
async fn read_workspace_image(
    state: State<'_, WorkspaceState>,
    workspace: String,
    path: String,
) -> Result<String, String> {
    let root = resolve_workspace_root(&state, Some(workspace))?;
    run_file_read_io(move || workspace_image::read(&path, &root)).await
}

#[tauri::command]
fn read_attachment_image_data_url(source_path: String) -> Result<String, String> {
    let raw = PathBuf::from(source_path.trim());
    let source = raw
        .canonicalize()
        .map_err(|e| format!("图片路径不存在或无法访问: {e}"))?;
    if !source.is_file() {
        return Err("只能添加图片文件，不能添加文件夹".to_string());
    }
    if !is_supported_image_attachment_path(&source) {
        return Err("不支持的图片格式".to_string());
    }
    let bytes = fs::read(&source).map_err(|e| format!("读取图片失败: {e}"))?;
    Ok(format!(
        "data:{};base64,{}",
        image_attachment_mime(&source),
        encode_base64(&bytes),
    ))
}

fn list_legacy_project_sessions(app: &AppHandle, workspace: &str) -> Result<Vec<Value>, String> {
    let (project_root, project_id, workspace_root) = sessions_project_root(app, workspace)?;
    scan_legacy_sessions_for_project(&project_root, &project_id, &workspace_root)
}

fn load_legacy_project_session(
    app: &AppHandle,
    workspace: &str,
    session_id: Value,
) -> Result<Value, String> {
    let (project_root, project_id, workspace_root) = sessions_project_root(app, workspace)?;
    let session_id = session_id_from_value(&session_id)?;
    let dir = session_dir(&project_root, &session_id);
    let meta_path = dir.join("session.json");

    let mut session = if meta_path.exists() {
        read_json_file(&meta_path)?
    } else {
        json!({
            "id": session_id,
            "title": "Missing Session",
            "date": "",
            "active": false,
        })
    };

    let messages_path = dir.join("messages.jsonl");
    let turns_path = dir.join("turns.jsonl");
    let runtime_path = dir.join("runtime.json");
    let messages_missing = !messages_path.exists();
    let runtime_missing = !runtime_path.exists();
    let transcript = read_session_transcript_with_fallback(
        &messages_path,
        &turns_path,
        &runtime_path,
        &session_id,
    )?;
    let mut runtime = if runtime_path.exists() {
        Some(read_json_file(&runtime_path)?)
    } else {
        None
    };
    if let Some(runtime_value) = runtime.as_mut() {
        restore_runtime_transcript_fields(
            runtime_value,
            transcript.messages.clone(),
            transcript.turns.clone(),
        );
        if let Some(object) = runtime_value.as_object_mut() {
            object.insert(
                "recoveredFromAgentMessages".to_string(),
                Value::Bool(transcript.recovered_from_agent_messages),
            );
        }
    }

    if let Some(object) = session.as_object_mut() {
        object.insert("projectId".to_string(), Value::String(project_id));
        object.insert("workspaceRoot".to_string(), Value::String(workspace_root));
        object.insert(
            "storageStatus".to_string(),
            Value::String(
                if messages_missing && runtime_missing {
                    "missing"
                } else {
                    "ok"
                }
                .to_string(),
            ),
        );
        let message_count = transcript.messages.len();
        let turn_count = transcript.turns.len();
        object.insert("messages".to_string(), Value::Array(transcript.messages));
        object.insert(
            "messageCount".to_string(),
            Value::Number(message_count.into()),
        );
        object.insert("turnCount".to_string(), Value::Number(turn_count.into()));
        object.insert(
            "recoveredFromAgentMessages".to_string(),
            Value::Bool(transcript.recovered_from_agent_messages),
        );
        if let Some(runtime_value) = runtime {
            object.insert("runtimeSnapshot".to_string(), runtime_value);
        }
    }

    Ok(session)
}

const PROJECT_SESSION_STORAGE_VERSION: u64 = 3;

fn project_session_error(
    code: &str,
    message: impl Into<String>,
    entity: Option<&str>,
    details: Option<Value>,
) -> String {
    let mut error = serde_json::Map::new();
    error.insert("code".to_string(), Value::String(code.to_string()));
    error.insert("message".to_string(), Value::String(message.into()));
    if let Some(entity) = entity {
        error.insert("entity".to_string(), Value::String(entity.to_string()));
    }
    if let Some(details) = details {
        error.insert("details".to_string(), details);
    }
    Value::Object(error).to_string()
}

fn project_session_store_error(error: SessionStoreError) -> String {
    serde_json::to_string(&error).unwrap_or_else(|_| {
        project_session_error("database", error.to_string(), Some("session_store"), None)
    })
}

static PROJECT_SESSION_STORES: OnceLock<Mutex<HashMap<PathBuf, Arc<SessionStore>>>> =
    OnceLock::new();
static LEGACY_IMPORTED_WORKSPACES: OnceLock<Mutex<HashSet<(PathBuf, String)>>> =
    OnceLock::new();

fn project_session_store_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|error| {
            project_session_error(
                "io",
                format!("解析应用数据目录失败: {error}"),
                Some("session_store.path"),
                None,
            )
        })?
        .join("sessions")
        .join("session-store.sqlite3"))
}

fn open_project_session_store_at_path(path: PathBuf) -> Result<Arc<SessionStore>, String> {
    let cache = PROJECT_SESSION_STORES.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = cache.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(existing) = guard.get(&path) {
        return Ok(Arc::clone(existing));
    }
    let store = Arc::new(SessionStore::open(&path).map_err(project_session_store_error)?);
    guard.insert(path, Arc::clone(&store));
    Ok(store)
}

fn open_project_session_store(app: &AppHandle) -> Result<Arc<SessionStore>, String> {
    open_project_session_store_at_path(project_session_store_path(app)?)
}

fn project_session_now_ms() -> i64 {
    i64::try_from(now_millis()).unwrap_or(i64::MAX)
}

fn project_session_json_i64(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => number
            .as_i64()
            .or_else(|| number.as_u64().and_then(|value| i64::try_from(value).ok())),
        Value::String(text) => text.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn project_session_json_u64(value: &Value) -> Option<u64> {
    match value {
        Value::Number(number) => number
            .as_u64()
            .or_else(|| number.as_i64().and_then(|value| u64::try_from(value).ok())),
        Value::String(text) => text.trim().parse::<u64>().ok(),
        _ => None,
    }
}

fn project_session_updated_at_ms(snapshot: &Value, fallback: i64) -> i64 {
    snapshot
        .get("updatedAtMs")
        .and_then(project_session_json_i64)
        .or_else(|| snapshot.get("updatedAt").and_then(project_session_json_i64))
        .or_else(|| snapshot.get("id").and_then(project_session_json_i64))
        .filter(|value| *value >= 0)
        .unwrap_or(fallback.max(0))
}

fn project_session_key(workspace: &str, session_id: String) -> SessionKey {
    SessionKey {
        workspace: normalize_workspace_for_sessions(workspace),
        session_id,
    }
}

fn project_session_snapshot_from_record(record: SessionSnapshotRecord) -> Result<Value, String> {
    let workspace_root = record.workspace.clone();
    let project_id = session_project_id(&workspace_root);
    let mut snapshot = record.snapshot;
    let object = snapshot.as_object_mut().ok_or_else(|| {
        project_session_error(
            "corrupt_data",
            "SQLite Session snapshot is not a JSON object.",
            Some("session_snapshot"),
            Some(json!({
                "workspace": record.workspace,
                "sessionId": record.session_id,
                "revision": record.revision,
            })),
        )
    })?;
    object.insert("projectId".to_string(), Value::String(project_id));
    object.insert("workspaceRoot".to_string(), Value::String(workspace_root));
    object.insert(
        "storageVersion".to_string(),
        Value::Number(PROJECT_SESSION_STORAGE_VERSION.into()),
    );
    object.insert(
        "storageRevision".to_string(),
        Value::Number(record.revision.into()),
    );
    object.insert("storageStatus".to_string(), Value::String("ok".to_string()));
    object.insert(
        "updatedAtMs".to_string(),
        Value::Number(record.updated_at_ms.into()),
    );
    Ok(snapshot)
}

fn project_session_list_snapshot(record: SessionSnapshotRecord) -> Result<Value, String> {
    let mut snapshot = project_session_snapshot_from_record(record)?;
    if let Some(object) = snapshot.as_object_mut() {
        object.remove("messages");
        object.remove("runtimeSnapshot");
    }
    Ok(snapshot)
}

fn project_session_meta_snapshot(record: SessionSnapshotRecord) -> Result<Value, String> {
    let mut snapshot = project_session_snapshot_from_record(record)?;
    if let Some(object) = snapshot.as_object_mut() {
        object.remove("messages");
    }
    Ok(snapshot)
}

fn project_session_transcript(snapshot: &Value) -> SessionTranscript {
    let messages = snapshot
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let turns = snapshot
        .get("runtimeSnapshot")
        .and_then(|runtime| runtime.get("conversationTurns"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let recovered_from_agent_messages = snapshot
        .get("recoveredFromAgentMessages")
        .and_then(Value::as_bool)
        .or_else(|| {
            snapshot
                .get("runtimeSnapshot")
                .and_then(|runtime| runtime.get("recoveredFromAgentMessages"))
                .and_then(Value::as_bool)
        })
        .unwrap_or(false);
    SessionTranscript {
        messages,
        turns,
        recovered_from_agent_messages,
    }
}

fn import_legacy_project_sessions_if_needed(
    app: &AppHandle,
    store: &SessionStore,
    workspace: &str,
) -> Result<(), String> {
    let workspace_root = normalize_workspace_for_sessions(workspace);
    let import_key = project_session_store_path(app)
        .ok()
        .map(|path| (path, workspace_root.clone()));
    if let Some(key) = &import_key {
        let imported = LEGACY_IMPORTED_WORKSPACES.get_or_init(|| Mutex::new(HashSet::new()));
        if imported
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .contains(key)
        {
            return Ok(());
        }
    }
    if store
        .get_legacy_workspace_import(&workspace_root)
        .map_err(project_session_store_error)?
        .is_some()
    {
        if let Some(key) = import_key {
            LEGACY_IMPORTED_WORKSPACES
                .get_or_init(|| Mutex::new(HashSet::new()))
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .insert(key);
        }
        return Ok(());
    }

    let (legacy_root, project_id, _) = sessions_project_root(app, workspace)?;
    let legacy_sessions = list_legacy_project_sessions(app, workspace)?;
    let imported_at_ms = project_session_now_ms();
    let mut imported_sessions = 0_u64;
    for (index, legacy_meta) in legacy_sessions.into_iter().enumerate() {
        let session_id = session_id_from_object(&legacy_meta)?;
        let legacy_dir = session_dir(&legacy_root, &session_id);
        let has_legacy_payload = legacy_dir.join("session.json").exists()
            || legacy_dir.join("messages.jsonl").exists()
            || legacy_dir.join("turns.jsonl").exists()
            || legacy_dir.join("runtime.json").exists();
        if !has_legacy_payload {
            continue;
        }

        let mut snapshot =
            load_legacy_project_session(app, workspace, Value::String(session_id.clone()))?;
        let fallback_updated_at_ms = imported_at_ms.saturating_sub(index as i64);
        let updated_at_ms = project_session_updated_at_ms(&snapshot, fallback_updated_at_ms);
        if let Some(object) = snapshot.as_object_mut() {
            object.insert("projectId".to_string(), Value::String(project_id.clone()));
            object.insert(
                "workspaceRoot".to_string(),
                Value::String(workspace_root.clone()),
            );
            object.insert(
                "storageVersion".to_string(),
                Value::Number(PROJECT_SESSION_STORAGE_VERSION.into()),
            );
            object.insert("storageRevision".to_string(), Value::Number(1_u64.into()));
            object.insert("storageStatus".to_string(), Value::String("ok".to_string()));
            object.insert(
                "updatedAtMs".to_string(),
                Value::Number(updated_at_ms.into()),
            );
        }
        store
            .import_legacy_snapshot_if_absent(ImportLegacySnapshotIfAbsentRequest {
                key: SessionKey {
                    workspace: workspace_root.clone(),
                    session_id,
                },
                snapshot,
                updated_at_ms,
            })
            .map_err(project_session_store_error)?;
        imported_sessions = imported_sessions.saturating_add(1);
    }

    store
        .mark_legacy_workspace_imported(LegacyWorkspaceImportRecord {
            workspace: workspace_root,
            imported_at_ms,
            imported_sessions,
        })
        .map_err(project_session_store_error)?;
    if let Some(key) = import_key {
        LEGACY_IMPORTED_WORKSPACES
            .get_or_init(|| Mutex::new(HashSet::new()))
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(key);
    }
    Ok(())
}

fn list_sqlite_project_sessions(
    store: &SessionStore,
    workspace: &str,
) -> Result<Vec<Value>, String> {
    store
        .list_session_snapshots(&normalize_workspace_for_sessions(workspace))
        .map_err(project_session_store_error)?
        .into_iter()
        .map(project_session_list_snapshot)
        .collect()
}

fn missing_project_session(workspace: &str, session_id: &str) -> Value {
    let workspace_root = normalize_workspace_for_sessions(workspace);
    json!({
        "id": session_id,
        "title": "Missing Session",
        "date": "",
        "active": false,
        "messages": [],
        "messageCount": 0,
        "turnCount": 0,
        "projectId": session_project_id(&workspace_root),
        "workspaceRoot": workspace_root,
        "storageVersion": PROJECT_SESSION_STORAGE_VERSION,
        "storageRevision": 0,
        "storageStatus": "missing",
    })
}

#[tauri::command]
fn save_plan_document(
    app: AppHandle,
    input: plan_documents::SavePlanDocumentInput,
) -> Result<plan_documents::PlanDocumentRef, String> {
    let root = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    plan_documents::save(&root, input)
}
#[tauri::command]
fn read_plan_document(
    app: AppHandle,
    reference: plan_documents::PlanDocumentRef,
) -> Result<plan_documents::PlanDocumentContent, String> {
    let root = app.path().app_data_dir().map_err(|e| e.to_string())?;
    plan_documents::read(&root, reference)
}
#[tauri::command]
fn list_plan_documents(
    app: AppHandle,
    scope: plan_documents::PlanDocumentScope,
) -> Result<Vec<plan_documents::PlanDocumentRef>, String> {
    let root = app.path().app_data_dir().map_err(|e| e.to_string())?;
    plan_documents::list(&root, scope)
}
#[tauri::command]
fn cleanup_legacy_image_studio_outputs() -> Result<legacy_assets::CleanupResult, String> {
    legacy_assets::cleanup_at(&std::env::temp_dir())
}

fn discover_legacy_session_owners(
    projects: &Path,
    workspaces: &mut HashSet<String>,
) -> Result<(), String> {
    let mut legacy_project_ids = Vec::new();
    if projects.is_dir() {
        for project in fs::read_dir(&projects).map_err(|e| e.to_string())? {
            let project = project.map_err(|e| e.to_string())?;
            if !project.file_type().map_err(|e| e.to_string())?.is_dir() {
                continue;
            }
            let sessions = project.path().join("sessions");
            if !sessions.is_dir() {
                continue;
            }
            let mut has_payload = false;
            for session in fs::read_dir(&sessions).map_err(|e| e.to_string())? {
                let session = session.map_err(|e| e.to_string())?;
                if !session.file_type().map_err(|e| e.to_string())?.is_dir() {
                    continue;
                }
                let meta = session.path().join("session.json");
                if meta.is_file() {
                    has_payload = true;
                    let value = read_json_file(&meta)?;
                    if let Some(workspace) = value.get("workspaceRoot").and_then(Value::as_str) {
                        workspaces.insert(normalize_workspace_for_sessions(workspace));
                    }
                } else if ["messages.jsonl", "runtime.json", "turns.jsonl"]
                    .iter()
                    .any(|name| session.path().join(name).is_file())
                {
                    has_payload = true;
                }
            }
            if has_payload {
                legacy_project_ids.push(project.file_name().to_string_lossy().into_owned());
            }
        }
    }
    for project_id in legacy_project_ids {
        if !workspaces
            .iter()
            .any(|workspace| session_project_id(workspace) == project_id)
        {
            return Err(project_session_error(
                "legacy_session_owner_unresolved",
                "旧会话缺少工作区归属，请提供已知工作区后重试迁移。",
                Some("legacy_session"),
                Some(json!({"projectId":project_id})),
            ));
        }
    }
    Ok(())
}

/// Enumerate known legacy owners before returning opaque full SQLite snapshots.
/// A missing legacy owner fails maintenance closed instead of guessing a project.
#[tauri::command]
fn list_all_session_snapshots(
    app: AppHandle,
    known_workspaces: Option<Vec<String>>,
) -> Result<Vec<SessionSnapshotRecord>, String> {
    let store = open_project_session_store(&app)?;
    let mut workspaces: HashSet<String> = store
        .list_all_session_snapshots()
        .map_err(project_session_store_error)?
        .into_iter()
        .map(|record| record.workspace)
        .collect();
    workspaces.insert("__MAIN_GLOBAL_CHAT__".into());
    workspaces.extend(
        known_workspaces
            .unwrap_or_default()
            .into_iter()
            .map(|root| normalize_workspace_for_sessions(&root)),
    );
    let projects = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("sessions/projects");
    discover_legacy_session_owners(&projects, &mut workspaces)?;
    for workspace in workspaces {
        import_legacy_project_sessions_if_needed(&app, &store, &workspace)?;
    }
    store
        .list_all_session_snapshots()
        .map_err(project_session_store_error)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompareAndSwapOpaqueSnapshotInput {
    workspace: String,
    session_id: String,
    expected_revision: u64,
    snapshot: Value,
    mutation_deadline_ms: Option<i64>,
}
#[tauri::command]
fn compare_and_swap_session_snapshot(
    app: AppHandle,
    input: CompareAndSwapOpaqueSnapshotInput,
) -> Result<SessionSnapshotRecord, String> {
    if !input.snapshot.is_object() {
        return Err(project_session_error(
            "invalid_input",
            "Session snapshot must be an object.",
            Some("snapshot"),
            None,
        ));
    }
    if input
        .snapshot
        .get("id")
        .map(|id| session_id_from_value(id))
        .transpose()?
        .as_deref()
        != Some(input.session_id.as_str())
    {
        return Err(project_session_error(
            "invalid_input",
            "Session snapshot id does not match its captured owner.",
            Some("sessionId"),
            None,
        ));
    }
    let key = project_session_key(&input.workspace, input.session_id);
    let store = open_project_session_store(&app)?;
    let updated_at_ms = project_session_updated_at_ms(&input.snapshot, project_session_now_ms());
    let mut snapshot = input.snapshot;
    let object = snapshot.as_object_mut().expect("validated snapshot");
    object.insert("workspaceRoot".into(), json!(key.workspace));
    object.insert(
        "projectId".into(),
        json!(session_project_id(&key.workspace)),
    );
    object.insert(
        "storageRevision".into(),
        json!(input
            .expected_revision
            .checked_add(1)
            .ok_or("revision overflow")?),
    );
    object.insert(
        "storageVersion".into(),
        json!(PROJECT_SESSION_STORAGE_VERSION),
    );
    object.insert("storageStatus".into(), json!("ok"));
    object.insert("updatedAtMs".into(), json!(updated_at_ms));
    store
        .compare_and_swap_session_snapshot_before(
            CompareAndSwapSessionSnapshotRequest {
                key,
                expected_revision: input.expected_revision,
                snapshot,
                updated_at_ms,
            },
            input.mutation_deadline_ms,
        )
        .map(|result| result.snapshot)
        .map_err(project_session_store_error)
}

#[tauri::command]
fn list_legacy_session_files(app: AppHandle, known_workspaces: Option<Vec<String>>) -> Result<Vec<legacy_session_migration::LegacySessionFile>, String> {
    let app_data = app.path().app_data_dir().map_err(|error| error.to_string())?;
    let mut workspaces = known_workspaces.unwrap_or_default().into_iter().map(|workspace| normalize_workspace_for_sessions(&workspace)).collect::<HashSet<_>>();
    workspaces.insert("__MAIN_GLOBAL_CHAT__".into());
    for record in open_project_session_store(&app)?.list_all_session_snapshots().map_err(project_session_store_error)? { workspaces.insert(record.workspace); }
    discover_legacy_session_owners(&app_data.join("sessions/projects"), &mut workspaces)?;
    legacy_session_migration::list_at(&app_data, &workspaces.into_iter().map(|workspace| (session_project_id(&workspace), workspace)).collect())
}
#[tauri::command]
fn compare_and_swap_legacy_session_file(app: AppHandle, input: legacy_session_migration::LegacySessionFileMutation) -> Result<String, String> {
    let app_data = app.path().app_data_dir().map_err(|error| error.to_string())?;
    legacy_session_migration::compare_and_swap_at(&app_data, &input)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FinalizeLegacySessionImportInput {
    workspace: String,
    session_id: String,
    expected_revision: u64,
    expected_snapshot: Value,
}

fn legacy_copy_matches_native_snapshot(dir: &Path, snapshot: &Value) -> Result<bool, String> {
    for name in ["session.json", "messages.jsonl", "turns.jsonl", "runtime.json"] {
        let path = dir.join(name);
        if !path.exists() { continue; }
        let value = legacy_session_migration::parse(name, &fs::read(path).map_err(|error| error.to_string())?)?;
        let expected = match name {
            "messages.jsonl" => snapshot.get("messages"),
            "turns.jsonl" => snapshot.get("runtimeSnapshot").and_then(|runtime| runtime.get("conversationTurns")),
            "runtime.json" => snapshot.get("runtimeSnapshot"),
            _ => Some(snapshot),
        };
        if let Some(object) = value.as_object() {
            for (field, item) in object {
                // Native storage owns these derived metadata fields, not transcript content.
                if name == "session.json" && ["storageVersion", "storageRevision", "storageStatus", "updatedAtMs", "messageCount", "turnCount"].contains(&field.as_str()) { continue; }
                if expected.and_then(|record| record.get(field)) != Some(item) { return Ok(false); }
            }
        } else if expected != Some(&value) { return Ok(false); }
    }
    Ok(true)
}

// No arbitrary path is accepted. Legacy details are obsolete only after the
// exact complete replacement is durable; metadata is removed last for retries.
fn finalize_legacy_session_copy(
    store: &SessionStore,
    app_data_root: &Path,
    key: &SessionKey,
    expected_revision: u64,
    expected_snapshot: &Value,
) -> Result<usize, String> {
    let _copy_lock = legacy_session_migration::COPY_MUTATION_LOCK.lock().map_err(|_| "LEGACY_SESSION_LOCK_POISONED")?;
    if session_id_from_object(expected_snapshot)? != key.session_id {
        return Err("LEGACY_SESSION_OWNER_MISMATCH".into());
    }
    let trusted_root = app_data_root.canonicalize().map_err(|error| error.to_string())?;
    let mut dir = trusted_root.clone();
    for part in ["sessions", "projects", &session_project_id(&key.workspace), "sessions", &key.session_id] {
        dir.push(part);
        match fs::symlink_metadata(&dir) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                // Even an absent legacy copy still needs the exact revision fence.
                return store.with_verified_snapshot_revision(key, expected_revision, expected_snapshot, || Ok(0))
                    .map_err(project_session_store_error);
            }
            Err(error) => return Err(error.to_string()),
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => return Err("LEGACY_SESSION_UNTRUSTED_PATH".into()),
            Ok(_) => (),
        }
    }
    let names = ["messages.jsonl", "turns.jsonl", "runtime.json", "session.json"];
    // Check all owned files before deleting any. Unknown files are preserved.
    for name in names {
        match fs::symlink_metadata(dir.join(name)) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.to_string()),
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => return Err("LEGACY_SESSION_UNTRUSTED_FILE".into()),
            Ok(_) => (),
        }
    }
    let metadata_path = dir.join("session.json");
    if metadata_path.is_file() {
        let metadata = read_json_file(&metadata_path)?;
        if session_id_from_object(&metadata)? != key.session_id ||
            metadata.get("workspaceRoot").and_then(Value::as_str)
                .is_some_and(|owner| normalize_workspace_for_sessions(owner) != key.workspace) {
            return Err("LEGACY_SESSION_OWNER_MISMATCH".into());
        }
    }
    store.with_verified_snapshot_revision(key, expected_revision, expected_snapshot, || {
        // Divergent ordinary legacy content remains as a cleaned inert copy.
        // Absence of a component match is never permission to erase that copy.
        if !legacy_copy_matches_native_snapshot(&dir, expected_snapshot)? { return Ok(0); }
        let mut removed = 0;
        for name in names {
            let path = dir.join(name);
            match fs::symlink_metadata(&path) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error.to_string()),
                Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => return Err("LEGACY_SESSION_UNTRUSTED_FILE".into()),
                Ok(_) => (),
            }
            if dir.canonicalize().map_err(|error| error.to_string())? != dir || !dir.starts_with(&trusted_root) {
                return Err("LEGACY_SESSION_UNTRUSTED_PATH".into());
            }
            fs::remove_file(path).map_err(|error| error.to_string())?;
            removed += 1;
        }
        Ok(removed)
    }).map_err(project_session_store_error)
}

#[tauri::command]
fn finalize_legacy_session_import(app: AppHandle, input: FinalizeLegacySessionImportInput) -> Result<usize, String> {
    let key = project_session_key(&input.workspace, input.session_id);
    let app_data = app.path().app_data_dir().map_err(|error| error.to_string())?;
    let store = open_project_session_store(&app)?;
    finalize_legacy_session_copy(&store, &app_data, &key, input.expected_revision, &input.expected_snapshot)
}

#[tauri::command]
fn list_project_sessions(app: AppHandle, workspace: String) -> Result<Vec<Value>, String> {
    let store = open_project_session_store(&app)?;
    import_legacy_project_sessions_if_needed(&app, &store, &workspace)?;
    list_sqlite_project_sessions(&store, &workspace)
}

#[tauri::command]
fn rebuild_project_sessions_index(app: AppHandle, workspace: String) -> Result<Vec<Value>, String> {
    let store = open_project_session_store(&app)?;
    import_legacy_project_sessions_if_needed(&app, &store, &workspace)?;
    list_sqlite_project_sessions(&store, &workspace)
}

#[tauri::command]
async fn store_command_diagnostic(
    app: AppHandle,
    workspace: String,
    owner: DiagnosticOwner,
    body: DiagnosticBody,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let key = project_session_key(&workspace, owner.session_id.clone());
        open_project_session_store(&app)?.store_command_diagnostic(&key, &owner, body)
            .map_err(project_session_store_error)
    }).await.map_err(|_| "Command detail storage unavailable".to_string())?
}

#[tauri::command]
async fn read_command_diagnostic(
    app: AppHandle,
    workspace: String,
    owner: DiagnosticOwner,
    stream: String,
    full_access: bool,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let key = project_session_key(&workspace, owner.session_id.clone());
        open_project_session_store(&app)?.read_command_diagnostic(&key, &owner, &stream, full_access)
            .map_err(project_session_store_error)
    }).await.map_err(|_| "Command details unavailable".to_string())?
}

#[tauri::command]
fn save_project_session(
    app: AppHandle,
    workspace: String,
    session: Value,
    mutation_deadline_ms: Option<i64>,
    compact_response: Option<bool>,
) -> Result<Value, String> {
    if !session.is_object() {
        return Err(project_session_error(
            "invalid_input",
            "Session snapshot must be a JSON object.",
            Some("session"),
            None,
        ));
    }
    let session_id = session_id_from_object(&session)?;
    let key = project_session_key(&workspace, session_id);
    let store = open_project_session_store(&app)?;
    import_legacy_project_sessions_if_needed(&app, &store, &workspace)?;

    let expected_revision = match session.get("storageRevision") {
        None | Some(Value::Null) => None,
        Some(value) => Some(project_session_json_u64(value).ok_or_else(|| {
            project_session_error(
                "invalid_input",
                "storageRevision must be a non-negative integer.",
                Some("storageRevision"),
                None,
            )
        })?),
    };
    let expected_revision = expected_revision.unwrap_or(0);
    let next_revision = expected_revision.checked_add(1).ok_or_else(|| {
        project_session_error(
            "invalid_input",
            "storageRevision overflowed.",
            Some("storageRevision"),
            None,
        )
    })?;

    let mut snapshot = session;
    let updated_at_ms = project_session_updated_at_ms(&snapshot, project_session_now_ms());
    let object = snapshot
        .as_object_mut()
        .expect("Session snapshot object validated before storage envelope projection");
    object.insert(
        "projectId".to_string(),
        Value::String(session_project_id(&key.workspace)),
    );
    object.insert(
        "workspaceRoot".to_string(),
        Value::String(key.workspace.clone()),
    );
    object.insert(
        "storageVersion".to_string(),
        Value::Number(PROJECT_SESSION_STORAGE_VERSION.into()),
    );
    object.insert(
        "storageRevision".to_string(),
        Value::Number(next_revision.into()),
    );
    object.insert("storageStatus".to_string(), Value::String("ok".to_string()));
    object.insert(
        "updatedAtMs".to_string(),
        Value::Number(updated_at_ms.into()),
    );

    let result = store
        .compare_and_swap_session_snapshot_before(
            CompareAndSwapSessionSnapshotRequest {
                key,
                expected_revision,
                snapshot,
                updated_at_ms,
            },
            mutation_deadline_ms,
        )
        .map_err(project_session_store_error)?;
    if compact_response.unwrap_or(false) {
        project_session_list_snapshot(result.snapshot)
    } else {
        project_session_snapshot_from_record(result.snapshot)
    }
}

#[tauri::command]
fn load_project_session(
    app: AppHandle,
    workspace: String,
    session_id: Value,
) -> Result<Value, String> {
    let session_id = session_id_from_value(&session_id)?;
    let key = project_session_key(&workspace, session_id.clone());
    let store = open_project_session_store(&app)?;
    import_legacy_project_sessions_if_needed(&app, &store, &workspace)?;
    match store
        .get_session_snapshot(&key)
        .map_err(project_session_store_error)?
    {
        Some(record) => project_session_snapshot_from_record(record),
        None => Ok(missing_project_session(&workspace, &session_id)),
    }
}

#[tauri::command]
fn load_project_session_meta(
    app: AppHandle,
    workspace: String,
    session_id: Value,
) -> Result<Value, String> {
    let session_id = session_id_from_value(&session_id)?;
    let key = project_session_key(&workspace, session_id.clone());
    let store = open_project_session_store(&app)?;
    import_legacy_project_sessions_if_needed(&app, &store, &workspace)?;
    match store
        .get_session_snapshot(&key)
        .map_err(project_session_store_error)?
    {
        Some(record) => project_session_meta_snapshot(record),
        None => {
            let mut missing = missing_project_session(&workspace, &session_id);
            if let Some(object) = missing.as_object_mut() {
                object.remove("messages");
            }
            Ok(missing)
        }
    }
}

#[tauri::command]
fn load_project_session_page(
    app: AppHandle,
    workspace: String,
    session_id: Value,
    before_turn_index: Option<usize>,
    limit: Option<usize>,
) -> Result<Value, String> {
    let session_id = session_id_from_value(&session_id)?;
    let key = project_session_key(&workspace, session_id.clone());
    let store = open_project_session_store(&app)?;
    import_legacy_project_sessions_if_needed(&app, &store, &workspace)?;
    let transcript = store
        .get_session_snapshot(&key)
        .map_err(project_session_store_error)?
        .map(|record| project_session_transcript(&record.snapshot))
        .unwrap_or(SessionTranscript {
            messages: Vec::new(),
            turns: Vec::new(),
            recovered_from_agent_messages: false,
        });
    let total_turns = transcript.turns.len();
    let page_limit = limit.unwrap_or(30).clamp(1, 120);
    let end = before_turn_index.unwrap_or(total_turns).min(total_turns);
    let start = end.saturating_sub(page_limit);
    let page_turns = transcript.turns[start..end].to_vec();
    let mut block_ids = HashSet::new();
    for turn in &page_turns {
        if let Some(ids) = turn.get("blockIds").and_then(Value::as_array) {
            for id in ids {
                match id {
                    Value::Number(number) => {
                        block_ids.insert(number.to_string());
                    }
                    Value::String(text) => {
                        block_ids.insert(text.trim().to_string());
                    }
                    _ => {}
                }
            }
        }
    }
    let messages: Vec<Value> = transcript
        .messages
        .into_iter()
        .filter(|value| {
            let key = match value.get("id") {
                Some(Value::Number(number)) => number.to_string(),
                Some(Value::String(text)) => text.trim().to_string(),
                _ => String::new(),
            };
            block_ids.contains(&key)
        })
        .collect();
    Ok(json!({
        "sessionId": session_id,
        "turns": page_turns,
        "messages": messages,
        "startTurnIndex": start,
        "endTurnIndex": end,
        "totalTurns": total_turns,
        "hasMore": start > 0,
        "nextBeforeTurnIndex": if start > 0 { Value::Number(start.into()) } else { Value::Null },
        "recoveredFromAgentMessages": transcript.recovered_from_agent_messages,
    }))
}

#[tauri::command]
fn delete_project_session(
    app: AppHandle,
    workspace: String,
    session_id: Value,
) -> Result<Vec<Value>, String> {
    let session_id = session_id_from_value(&session_id)?;
    let key = project_session_key(&workspace, session_id);
    let store = open_project_session_store(&app)?;
    import_legacy_project_sessions_if_needed(&app, &store, &workspace)?;
    store
        .delete_session_snapshot(&key)
        .map_err(project_session_store_error)?;
    list_sqlite_project_sessions(&store, &workspace)
}

#[tauri::command]
fn clear_project_sessions(app: AppHandle, workspace: String) -> Result<(), String> {
    let store = open_project_session_store(&app)?;
    import_legacy_project_sessions_if_needed(&app, &store, &workspace)?;
    store
        .clear_workspace(&normalize_workspace_for_sessions(&workspace))
        .map_err(project_session_store_error)?;
    Ok(())
}

#[tauri::command]
fn export_text_file(path: String, content: String) -> Result<(), String> {
    let real_path = PathBuf::from(&path);
    if !real_path.is_absolute() {
        return Err("导出路径必须是绝对路径".to_string());
    }
    if real_path.exists() && real_path.is_dir() {
        return Err("导出目标是目录，无法写入".to_string());
    }
    if let Some(parent) = real_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建导出目录失败: {e}"))?;
    }
    fs::write(real_path, content).map_err(|e| format!("导出文件失败: {e}"))
}

#[derive(serde::Serialize)]
pub struct FileNode {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
}

const LIST_DIRECTORY_IGNORED_DIRS: &[&str] = &[
    "Library",
    "Logs",
    "obj",
    "bin",
    ".git",
    "node_modules",
    "Temp",
    "UserSettings",
    ".vs",
    "Build",
    "Builds",
    "dist",
    "out",
    "target",
    "coverage",
    "PackageCache",
];

fn should_hide_list_directory_entry(name: &str, is_dir: bool) -> bool {
    name == ".DS_Store" || (is_dir && LIST_DIRECTORY_IGNORED_DIRS.contains(&name))
}

fn compare_file_nodes(a: &FileNode, b: &FileNode) -> Ordering {
    match (a.is_dir, b.is_dir) {
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        _ => a.name.cmp(&b.name),
    }
}

#[tauri::command]
async fn list_directory(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    path: String,
    workspace: Option<String>,
    full_access: Option<bool>,
) -> Result<Vec<FileNode>, String> {
    run_logged_workspace_read(
        app, &state, path, workspace, "list_directory", move |path, root| {
            if full_access == Some(true) {
                list_directory_entries(path, file_tool_root(root, path, full_access), true)
            } else {
                list_directory_in_workspace(path, root)
            }
        },
    )
    .await
}

fn list_directory_in_workspace(path: &str, workspace: &Path) -> Result<Vec<FileNode>, String> {
    list_directory_entries(path, workspace, false)
}

fn list_directory_entries(path: &str, workspace: &Path, include_hidden: bool) -> Result<Vec<FileNode>, String> {
    let real_path = resolve_existing_path(path, workspace)?;
    if !real_path.is_dir() {
        return Err("list_directory 目标不是目录".to_string());
    }
    let mut nodes = Vec::new();
    let entries = fs::read_dir(&real_path).map_err(|e| e.to_string())?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let file_name = entry.file_name().to_string_lossy().to_string();
        let meta = fs::symlink_metadata(entry.path()).map_err(|e| e.to_string())?;
        let is_symlink = meta.file_type().is_symlink();
        let is_dir = !is_symlink && meta.is_dir();
        if !include_hidden && should_hide_list_directory_entry(&file_name, is_dir) {
            continue;
        }
        nodes.push(FileNode {
            name: file_name,
            path: entry.path().to_string_lossy().to_string(),
            is_dir,
            is_symlink,
        });
    }
    nodes.sort_by(compare_file_nodes);
    Ok(nodes)
}

// region: get_project_skeleton 辅助

const SKELETON_WHITELIST_EXT: &[&str] = &[
    "cs", "asmdef", "asmref", "shader", "hlsl", "compute", "scene", "xlsx", "xls", "csv", "tsv",
    "pdf", "docx", "doc", "txt", "md", "json",
];
const SKELETON_BLACKLIST_EXT: &[&str] = &[
    "meta",
    "png",
    "fbx",
    "mat",
    "anim",
    "controller",
    "unitypackage",
    "asset",
];
const SKELETON_IGNORED_DIRS: &[&str] = &[
    "Library",
    "Logs",
    "obj",
    "bin",
    ".git",
    "node_modules",
    "Temp",
    "UserSettings",
    ".vs",
    "Build",
    "dist",
    "out",
    "target",
    "coverage",
    "PackageCache",
    ".protocols",
];
const ENGINE_GENERATED_SEARCH_DIRS: &[&str] = &[
    ".godot",
    "Binaries",
    "DerivedDataCache",
    "Intermediate",
    "Saved",
];
const CS_COLLAPSE_THRESHOLD: usize = 12;

fn should_skip_recursive_search_dir(name: &str) -> bool {
    SKELETON_IGNORED_DIRS.contains(&name) || LIST_DIRECTORY_IGNORED_DIRS.contains(&name)
}

fn should_skip_source_search_dir(name: &str) -> bool {
    should_skip_recursive_search_dir(name) || ENGINE_GENERATED_SEARCH_DIRS.contains(&name)
}

fn ext_in_list(name: &str, list: &[&str]) -> bool {
    list.iter().any(|ext| name.ends_with(&format!(".{}", ext)))
}

/// Recursively build the skeleton tree. Returns `true` if this subtree
/// contains any whitelist files (used by elastic-depth logic).
fn build_skeleton_tree(
    dir: &Path,
    current_depth: usize,
    max_depth: usize,
    elastic_budget: usize,
    tree: &mut String,
) -> bool {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return false,
    };

    let mut dirs: Vec<fs::DirEntry> = Vec::new();
    let mut cs_files: Vec<String> = Vec::new();
    let mut asm_files: Vec<String> = Vec::new();
    let mut other_wl_files: Vec<String> = Vec::new();

    for entry in entries.filter_map(|e| e.ok()) {
        let name = entry.file_name().to_string_lossy().to_string();
        if name == ".DS_Store" || should_skip_recursive_search_dir(&name) {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            dirs.push(entry);
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        // Skip blacklisted extensions entirely
        if ext_in_list(&name, SKELETON_BLACKLIST_EXT) {
            continue;
        }
        // Classify whitelist files
        if name.ends_with(".asmdef") || name.ends_with(".asmref") {
            asm_files.push(name);
        } else if name.ends_with(".cs") {
            cs_files.push(name);
        } else if ext_in_list(&name, SKELETON_WHITELIST_EXT)
            || code_ast::supports_source_navigation(Path::new(&name)) {
            other_wl_files.push(name);
        }
    }

    dirs.sort_by(|a, b| a.file_name().cmp(&b.file_name()));
    asm_files.sort();
    cs_files.sort();
    other_wl_files.sort();

    let prefix = "  ".repeat(current_depth);
    let mut has_content = false;

    // ── Render files ──────────────────────────────────────────
    // asmdef/asmref: always visible (penetration)
    for f in &asm_files {
        tree.push_str(&format!("{}{}\n", prefix, f));
        has_content = true;
    }

    // .cs files: dynamic truncation
    if cs_files.len() > CS_COLLAPSE_THRESHOLD {
        tree.push_str(&format!("{}[... +{} .cs files]\n", prefix, cs_files.len()));
        has_content = true;
    } else {
        for f in &cs_files {
            tree.push_str(&format!("{}{}\n", prefix, f));
            has_content = true;
        }
    }

    // Other whitelist files
    for f in &other_wl_files {
        tree.push_str(&format!("{}{}\n", prefix, f));
        has_content = true;
    }

    // ── Render subdirectories ─────────────────────────────────
    for sub in &dirs {
        let sub_name = sub.file_name().to_string_lossy().to_string();
        let sub_path = sub.path();

        // Check for .asmdef/.asmref anywhere inside this subtree (penetration)
        let has_asm = directory_contains_asmdef(&sub_path, 0, 3);

        // Determine effective depth limits
        let (can_recurse, new_elastic) = if current_depth + 1 < max_depth {
            (true, elastic_budget)
        } else if current_depth + 1 == max_depth {
            (true, elastic_budget)
        } else if has_asm {
            // Penetration: force recurse even past max_depth for asmdef boundaries
            (true, elastic_budget)
        } else if elastic_budget > 0 {
            // Elastic depth: use one unit of budget
            (true, elastic_budget - 1)
        } else {
            (false, 0)
        };

        if !can_recurse {
            // Just show the directory name
            tree.push_str(&format!("{}{}/\n", prefix, sub_name));
            has_content = true;
            continue;
        }

        // Build subtree into a temp buffer to decide whether to show it
        let mut sub_tree = String::new();
        let sub_has_content = build_skeleton_tree(
            &sub_path,
            current_depth + 1,
            max_depth,
            new_elastic,
            &mut sub_tree,
        );

        if sub_has_content {
            tree.push_str(&format!("{}{}/\n", prefix, sub_name));
            tree.push_str(&sub_tree);
            has_content = true;
        } else if has_asm {
            // Even with no whitelist content, show dirs that contain asmdef boundaries
            tree.push_str(&format!("{}{}/\n", prefix, sub_name));
            has_content = true;
        } else {
            // Elastic depth: this dir had no whitelist content at current level.
            // Grant extra budget to probe deeper.
            if elastic_budget < 2 {
                let mut probe_tree = String::new();
                let probe_has = build_skeleton_tree(
                    &sub_path,
                    current_depth + 1,
                    max_depth,
                    elastic_budget + 1,
                    &mut probe_tree,
                );
                if probe_has {
                    tree.push_str(&format!("{}{}/\n", prefix, sub_name));
                    tree.push_str(&probe_tree);
                    has_content = true;
                }
            } else {
                // Already maxed out elastic budget — just show the dir
                tree.push_str(&format!("{}{}/\n", prefix, sub_name));
                has_content = true;
            }
        }
    }

    has_content
}

/// Check whether a directory (or its descendants up to `probe_depth` levels)
/// contains any `.asmdef` or `.asmref` files.
fn directory_contains_asmdef(dir: &Path, current: usize, probe_depth: usize) -> bool {
    if current > probe_depth {
        return false;
    }
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return false,
    };
    for entry in entries.filter_map(|e| e.ok()) {
        let name = entry.file_name().to_string_lossy().to_string();
        if should_skip_recursive_search_dir(&name) || name == ".DS_Store" {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            if directory_contains_asmdef(&entry.path(), current + 1, probe_depth) {
                return true;
            }
        } else if file_type.is_file() && (name.ends_with(".asmdef") || name.ends_with(".asmref")) {
            return true;
        }
    }
    false
}

struct TreeNode {
    name: String,
    is_dir: bool,
    children: std::collections::BTreeMap<String, TreeNode>,
}

impl TreeNode {
    fn new(name: String, is_dir: bool) -> Self {
        Self {
            name,
            is_dir,
            children: std::collections::BTreeMap::new(),
        }
    }

    fn insert_path(&mut self, parts: &[&str], index: usize) {
        if index >= parts.len() {
            return;
        }
        let part = parts[index];
        let is_last = index == parts.len() - 1;
        let child = self
            .children
            .entry(part.to_string())
            .or_insert_with(|| TreeNode::new(part.to_string(), !is_last));
        if !is_last {
            child.is_dir = true;
            child.insert_path(parts, index + 1);
        }
    }

    fn render(&self, depth: usize, max_depth: usize, output: &mut String) {
        if depth > 0 {
            let indent = "  ".repeat(depth - 1);
            if self.is_dir {
                output.push_str(&format!("{}{}/\n", indent, self.name));
            } else {
                output.push_str(&format!("{}{}\n", indent, self.name));
            }
        }
        if depth >= max_depth && self.is_dir {
            let file_count = self.count_files_recursive();
            if file_count > 0 {
                let indent = "  ".repeat(depth);
                output.push_str(&format!("{}[... +{} files]\n", indent, file_count));
            }
            return;
        }
        let mut child_nodes: Vec<&TreeNode> = self.children.values().collect();
        child_nodes.sort_by(|a, b| match (a.is_dir, b.is_dir) {
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
            _ => a.name.cmp(&b.name),
        });
        for child in child_nodes {
            child.render(depth + 1, max_depth, output);
        }
    }

    fn count_files_recursive(&self) -> usize {
        let mut count = 0;
        for child in self.children.values() {
            if child.is_dir {
                count += child.count_files_recursive();
            } else {
                count += 1;
            }
        }
        count
    }
}

#[tauri::command]
async fn get_project_skeleton(
    state: State<'_, WorkspaceState>,
    depth: Option<serde_json::Value>,
    workspace: Option<String>,
    path: Option<String>,
    detail: Option<String>,
    max_chars: Option<usize>,
) -> Result<String, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    run_file_read_io(move || project_skeleton_in_workspace(
        &workspace, path.as_deref(), detail.as_deref(), depth, max_chars,
    )).await
}

#[doc(hidden)]
pub fn project_skeleton_in_workspace(
    workspace: &Path,
    path: Option<&str>,
    detail: Option<&str>,
    depth: Option<serde_json::Value>,
    max_chars: Option<usize>,
) -> Result<String, String> {
    let max_depth = match depth {
        Some(serde_json::Value::Number(n)) => n.as_u64().map(|v| v as usize).unwrap_or(4),
        Some(serde_json::Value::String(s)) => s.parse::<usize>().unwrap_or(4),
        _ => 4,
    }.min(12);
    let max_chars = max_chars.unwrap_or(32_000).clamp(1, 32_000);
    let path = path.map(str::trim).filter(|path| !path.is_empty()).unwrap_or(".");
    let root = resolve_existing_path(path, workspace)?;
    if !root.is_dir() {
        return Err("PROJECT_SKELETON_DIRECTORY_REQUIRED: choose a workspace directory.".to_string());
    }
    match detail.unwrap_or(if path == "." { "tree" } else { "symbols" }) {
        "symbols" => return Ok(source_navigation::project_symbol_skeleton(workspace, &root, max_depth, max_chars)),
        "tree" => {}
        _ => return Err("PROJECT_SKELETON_DETAIL_INVALID: choose tree or symbols.".to_string()),
    }
    let mut tree = String::new();

    // 1. Try Git Index first
    let mut git_success = false;
    let timeout = Duration::from_millis(5000);
    if let Ok(output) = run_git_process(&root, &["ls-files", "-z"], timeout) {
        if output.success {
            let mut root = TreeNode::new("".to_string(), true);
            for line in output.stdout.split('\0') {
                if line.is_empty() {
                    continue;
                }
                let parts: Vec<&str> = line
                    .split(|c| c == '/' || c == '\\')
                    .filter(|s| !s.is_empty())
                    .collect();
                if !parts.is_empty() {
                    root.insert_path(&parts, 0);
                }
            }
            root.render(0, max_depth, &mut tree);
            git_success = true;
        }
    }

    // 2. Fall back to Native Walker if not a Git repo or Git fails
    if !git_success {
        build_skeleton_tree(&root, 0, max_depth, 0, &mut tree);
    }

    if tree.is_empty() {
        return Ok("项目当前为空或目录受限。".to_string());
    }

    Ok(source_navigation::limit_skeleton_output(tree, max_chars, false))
}

#[tauri::command]
async fn glob_search(
    state: State<'_, WorkspaceState>,
    pattern: String,
    workspace: Option<String>,
    source_search: Option<bool>,
) -> Result<Vec<String>, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    run_file_read_io(move || {
        search_workspace_paths(&workspace, &pattern, source_search == Some(true))
    })
    .await
}

pub fn search_workspace_paths(
    workspace: &Path,
    pattern: &str,
    source_search: bool,
) -> Result<Vec<String>, String> {
    if source_search {
        source_glob_search(workspace, pattern)
    } else {
        glob_search_in_workspace(workspace, pattern)
    }
}

fn glob_search_in_workspace(workspace: &Path, pattern: &str) -> Result<Vec<String>, String> {
    validate_glob_pattern(pattern)?;
    let full_pattern = workspace.join(pattern).to_string_lossy().to_string();
    let mut hits = Vec::new();

    for entry in glob(&full_pattern).map_err(|e| format!("glob 模式错误: {e}"))? {
        if let Ok(path) = entry {
            let canonical = match path.canonicalize() {
                Ok(p) => p,
                Err(_) => continue,
            };
            if !canonical.starts_with(&workspace) {
                continue;
            }
            // Keep the matched alias (for example .agents/skills/review),
            // while using its canonical target only for the workspace check.
            let Ok(relative) = path.strip_prefix(workspace) else {
                continue;
            };
            let relative = relative.to_string_lossy().replace('\\', "/");
            hits.push(relative);
        }
    }

    hits.sort();
    hits.dedup();
    Ok(hits)
}

fn source_glob_search(workspace: &Path, pattern: &str) -> Result<Vec<String>, String> {
    #[cfg(windows)]
    let windows_pattern = pattern.replace('\\', "/");
    #[cfg(windows)]
    let pattern = windows_pattern.as_str();
    let pattern = pattern.strip_prefix("./").unwrap_or(pattern);
    validate_glob_pattern(pattern)?;
    let components: Vec<_> = pattern
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect();
    let compiled =
        Pattern::new(&components.join("/")).map_err(|error| format!("glob 模式错误: {error}"))?;
    let literal_count = components
        .iter()
        .take_while(|part| !part.contains(['*', '?', '[']))
        .count();
    let literal = components[..literal_count].join("/");
    let start = if literal.is_empty() { "." } else { &literal };
    let Ok(start_path) = resolve_existing_path(start, workspace) else {
        return Ok(Vec::new());
    };
    if literal_count == components.len() {
        return Ok(portable_relative_path(Path::new(&literal))
            .into_iter()
            .collect());
    }
    let depth = if components[literal_count..].contains(&"**") {
        usize::MAX
    } else {
        components.len() - literal_count
    };
    let options = MatchOptions {
        case_sensitive: true,
        require_literal_separator: true,
        require_literal_leading_dot: false,
    };
    let mut hits = Vec::new();
    for entry in WalkDir::new(&start_path)
        .min_depth(1)
        .max_depth(depth)
        .into_iter()
        .filter_entry(|entry| {
            !entry.file_type().is_dir()
                || !should_skip_source_search_dir(&entry.file_name().to_string_lossy())
        })
        .filter_map(Result::ok)
    {
        let Ok(suffix) = entry.path().strip_prefix(&start_path) else {
            continue;
        };
        let Some(relative) = portable_relative_path(&Path::new(&literal).join(suffix)) else {
            continue;
        };
        if compiled.matches_with(&relative, options)
            && (!entry.file_type().is_symlink()
                || resolve_existing_path(&relative, workspace).is_ok())
        {
            hits.push(relative);
        }
    }
    hits.sort();
    Ok(hits)
}

#[tauri::command]
async fn grep_search(
    state: State<'_, WorkspaceState>,
    query: String,
    path: String,
    workspace: Option<String>,
    full_access: Option<bool>,
) -> Result<String, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    run_file_read_io(move || grep_search_with_access(&workspace, &query, &path, full_access)).await
}

pub fn grep_search_in_workspace(
    workspace: &Path,
    query: &str,
    path: &str,
) -> Result<String, String> {
    grep_search_with_access(workspace, query, path, None)
}

fn grep_search_with_access(
    workspace: &Path,
    query: &str,
    path: &str,
    full_access: Option<bool>,
) -> Result<String, String> {
    let regex = Regex::new(query).map_err(|e| format!("无效正则表达式: {e}"))?;
    let target = resolve_existing_path(path, file_tool_root(workspace, path, full_access))?;

    let mut output = String::new();
    let mut matched = 0_usize;

    if target.is_file() {
        grep_file(workspace, &target, &regex, &mut output, &mut matched)?;
    } else if target.is_dir() {
        for entry in WalkDir::new(&target)
            .follow_links(false)
            .into_iter()
            .filter_entry(|entry| {
                if entry.depth() == 0 || !entry.file_type().is_dir() {
                    return true;
                }
                let name = entry.file_name().to_string_lossy();
                !should_skip_source_search_dir(name.as_ref())
            })
        {
            let entry = match entry {
                Ok(v) => v,
                Err(_) => continue,
            };
            let file_path = entry.path();
            if !entry.file_type().is_file() || is_probably_binary(file_path) {
                continue;
            }
            // Skip macOS system junk files
            if file_path.file_name().map_or(false, |n| n == ".DS_Store") {
                continue;
            }

            let _ = grep_file(workspace, file_path, &regex, &mut output, &mut matched);
            if matched >= GREP_MATCH_LIMIT || output.len() >= GREP_OUTPUT_LIMIT_BYTES {
                break;
            }
        }
    } else {
        return Err("grep_search 目标路径无效".to_string());
    }

    Ok(output)
}

#[tauri::command]
fn spawn_pty(
    app: AppHandle,
    state: State<PtyManager>,
    workspace_state: State<WorkspaceState>,
    cols: u16,
    rows: u16,
    session_key: Option<String>,
    workspace: Option<String>,
) -> Result<(), String> {
    let mut guard = state
        .sessions
        .lock()
        .map_err(|_| "无法获取 PTY 会话锁".to_string())?;
    let key = normalize_pty_session_key(session_key.clone());
    let root = resolve_workspace_root(&workspace_state, workspace)?;

    // A browser can open the terminal between RightPanel's status check and
    // this call. Reuse it only for that exact session, preserving the desktop
    // restart semantics for terminals created on the desktop.
    if let Some(existing) = guard.get_mut(&key) {
        if existing.opened_remotely && existing.owner_session_key == session_key
            && existing.workspace == root
            && existing.child.try_wait().map_err(|e| e.to_string())?.is_none()
        {
            return Ok(());
        }
    }

    if let Some(mut existing) = guard.remove(&key) {
        let _ = existing.shutdown();
    }
    let session = create_pty_session(app, key.clone(), session_key, root, cols, rows, false)?;
    guard.insert(key, session);
    Ok(())
}

fn create_pty_session(
    app: AppHandle,
    key: String,
    owner_session_key: Option<String>,
    root: PathBuf,
    cols: u16,
    rows: u16,
    opened_remotely: bool,
) -> Result<PtySession, String> {
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("创建 PTY 失败: {e}"))?;

    let shell = default_shell();
    let mut cmd = CommandBuilder::new(&shell);
    if cfg!(target_os = "windows") {
        cmd.args(["/K", "chcp 65001>nul"]);
    } else {
        apply_login_shell_args(&mut cmd, &shell);
    }
    apply_pty_terminal_env(&mut cmd);
    cmd.cwd(&root);
    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("启动 PTY 进程失败: {e}"))?;
    drop(pair.slave);

    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("创建 PTY Reader 失败: {e}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("创建 PTY Writer 失败: {e}"))?;

    let shared_buffer = Arc::new(Mutex::new(PtyBuffer::default()));
    let shared_writer = Arc::new(Mutex::new(writer));
    start_pty_reader_thread(reader, Arc::clone(&shared_buffer), app, key.clone());

    Ok(PtySession {
        owner_session_key,
        remote_inputs: remote_pty::RemoteInputs::default(),
        opened_remotely,
        master: pair.master,
        writer: shared_writer,
        buffer: shared_buffer,
        child,
        workspace: root,
        pending_command: String::new(),
        foreground_generation: 0,
        foreground_generation_start_offset: 0,
        delivered_control_ids: HashSet::new(),
    })
}

#[tauri::command]
fn close_pty(
    state: State<PtyManager>,
    session_key: Option<String>,
) -> Result<PtyCloseResult, String> {
    let key = normalize_pty_session_key(session_key);
    let mut session = {
        let mut guard = state
            .sessions
            .lock()
            .map_err(|_| "无法获取 PTY 会话锁".to_string())?;
        guard.remove(&key)
    };
    let Some(session) = session.as_mut() else {
        return Ok(PtyCloseResult {
            session_key: key,
            closed: false,
            pid: None,
            exit_code: None,
        });
    };
    let pid = session.child.process_id();
    let exit_code = session.shutdown()?;
    Ok(PtyCloseResult {
        session_key: key,
        closed: true,
        pid,
        exit_code,
    })
}

#[tauri::command]
fn resize_pty(
    state: State<PtyManager>,
    cols: u16,
    rows: u16,
    session_key: Option<String>,
) -> Result<(), String> {
    let guard = state
        .sessions
        .lock()
        .map_err(|_| "无法获取 PTY 会话锁".to_string())?;
    let key = normalize_pty_session_key(session_key);
    let session = guard
        .get(&key)
        .ok_or_else(|| "PTY 尚未启动，请先调用 spawn_pty".to_string())?;
    session
        .master
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("调整 PTY 尺寸失败: {e}"))
}

#[tauri::command]
fn write_pty(
    state: State<PtyManager>,
    input: String,
    session_key: Option<String>,
    permission_approval: Option<harness::permissions::ShellPermissionApproval>,
    working_directory: Option<String>,
    user_terminal: Option<bool>,
    allow_foreground_input: Option<bool>,
    expected_foreground_pid: Option<u32>,
    expected_foreground_generation: Option<u64>,
    control_id: Option<String>,
) -> Result<PtyWriteResult, String> {
    let mut guard = state
        .sessions
        .lock()
        .map_err(|_| "无法获取 PTY 会话锁".to_string())?;
    let key = normalize_pty_session_key(session_key);
    let session = guard
        .get_mut(&key)
        .ok_or_else(|| "PTY 尚未启动，请先调用 spawn_pty".to_string())?;
    write_pty_to_session(
        session, input, permission_approval, working_directory, user_terminal,
        allow_foreground_input, expected_foreground_pid, expected_foreground_generation, control_id,
    )
}

fn write_pty_to_session(
    session: &mut PtySession,
    input: String,
    permission_approval: Option<harness::permissions::ShellPermissionApproval>,
    working_directory: Option<String>,
    user_terminal: Option<bool>,
    allow_foreground_input: Option<bool>,
    expected_foreground_pid: Option<u32>,
    expected_foreground_generation: Option<u64>,
    control_id: Option<String>,
) -> Result<PtyWriteResult, String> {
    let shell_pid = session.child.process_id();
    let foreground_pid = pty_foreground_process_id(session.master.as_ref());
    let foreground_state = pty_foreground_state(true, shell_pid, foreground_pid);
    let foreground_generation = session.foreground_generation;
    if allow_foreground_input == Some(true) {
        if foreground_state == "idle" {
            return Err(
                "PTY_INPUT_NO_ACTIVE_FOREGROUND: the integrated terminal shell is idle."
                    .to_string(),
            );
        }
        if let Some(expected) = expected_foreground_generation {
            if expected != foreground_generation {
                return Err(format!(
                    "PTY_FOREGROUND_CHANGED: expected generation {expected}, current generation {foreground_generation}."
                ));
            }
        }
        if let Some(expected) = expected_foreground_pid {
            if foreground_pid != Some(expected) {
                return Err(format!(
                    "PTY_FOREGROUND_CHANGED: expected foreground pid {expected}, current foreground pid {}.",
                    foreground_pid
                        .map(|value| value.to_string())
                        .unwrap_or_else(|| "unknown".to_string()),
                ));
            }
        }
        if let Some(id) = control_id.as_ref() {
            if session.delivered_control_ids.contains(id) {
                return Ok(PtyWriteResult {
                    accepted: false,
                    duplicate: true,
                    delivery_state: "duplicate".to_string(),
                    foreground_pid,
                    foreground_state: foreground_state.to_string(),
                    foreground_generation,
                    error: None,
                });
            }
        }
    }
    if user_terminal != Some(true)
        && allow_foreground_input != Some(true)
        && !pty_shell_available(true, shell_pid, foreground_pid)
    {
        return Err(format!(
            "PTY_BUSY: integrated terminal shell pid={} is occupied by foreground process group pid={}. Do not resend a shell command; inspect the existing process or use send_pty_input for intentional foreground input.",
            shell_pid
                .map(|value| value.to_string())
                .unwrap_or_else(|| "unknown".to_string()),
            foreground_pid
                .map(|value| value.to_string())
                .unwrap_or_else(|| "unknown".to_string()),
        ));
    }
    let ordinary_agent_command =
        user_terminal != Some(true) && allow_foreground_input != Some(true);
    let prepared_agent_input = if ordinary_agent_command {
        let working_directory =
            resolve_command_working_directory(&session.workspace, working_directory.as_deref())?;
        Some(prepare_pty_agent_input(
            &session.workspace,
            &working_directory,
            &mut session.pending_command,
            &input,
            permission_approval.as_ref(),
        )?)
    } else if user_terminal != Some(true) {
        validate_pty_input(
            &session.workspace,
            &mut session.pending_command,
            &input,
            permission_approval.as_ref(),
        )?;
        None
    } else {
        session.pending_command.clear();
        None
    };
    let outbound_input = prepared_agent_input
        .as_ref()
        .map(|prepared| prepared.text.as_str())
        .unwrap_or(input.as_str());
    let starts_new_generation = prepared_agent_input
        .as_ref()
        .is_some_and(|prepared| prepared.launched_command)
        || (user_terminal == Some(true) && input.chars().any(|ch| ch == '\r' || ch == '\n'));
    if starts_new_generation {
        session.foreground_generation_start_offset = session
            .buffer
            .lock()
            .map_err(|_| "无法读取 PTY 缓冲区：buffer 锁已损坏".to_string())?
            .end_offset();
        session.foreground_generation = session.foreground_generation.saturating_add(1);
        session.delivered_control_ids.clear();
    }
    let write_generation = session.foreground_generation;
    if let Some(id) = control_id.as_ref() {
        // Reserve the id before attempting the write. A partial write, flush
        // failure, or lost IPC response has unknown delivery and must not be
        // replayed as a second control action.
        session.delivered_control_ids.insert(id.clone());
    }
    let mut writer = session
        .writer
        .lock()
        .map_err(|_| "无法写入 PTY：writer 锁已损坏".to_string())?;
    if let Err(error) = writer.write_all(outbound_input.as_bytes()) {
        if control_id.is_some() {
            return Ok(PtyWriteResult {
                accepted: true,
                duplicate: false,
                delivery_state: "unknown".to_string(),
                foreground_pid,
                foreground_state: foreground_state.to_string(),
                foreground_generation: write_generation,
                error: Some(format!("写入 PTY 失败: {error}")),
            });
        }
        return Err(format!("写入 PTY 失败: {error}"));
    }
    if let Err(error) = writer.flush() {
        if control_id.is_some() {
            return Ok(PtyWriteResult {
                accepted: true,
                duplicate: false,
                delivery_state: "unknown".to_string(),
                foreground_pid,
                foreground_state: foreground_state.to_string(),
                foreground_generation: write_generation,
                error: Some(format!("刷新 PTY 失败: {error}")),
            });
        }
        return Err(format!("刷新 PTY 失败: {error}"));
    }
    Ok(PtyWriteResult {
        accepted: true,
        duplicate: false,
        delivery_state: "delivered".to_string(),
        foreground_pid,
        foreground_state: foreground_state.to_string(),
        foreground_generation: write_generation,
        error: None,
    })
}

#[tauri::command]
fn read_pty_buffer(
    state: State<PtyManager>,
    max_chars: Option<usize>,
    session_key: Option<String>,
) -> Result<String, String> {
    let guard = state
        .sessions
        .lock()
        .map_err(|_| "无法获取 PTY 会话锁".to_string())?;
    let key = normalize_pty_session_key(session_key);
    let session = guard
        .get(&key)
        .ok_or_else(|| "PTY 尚未启动，请先调用 spawn_pty".to_string())?;
    let buffer = session
        .buffer
        .lock()
        .map_err(|_| "无法读取 PTY 缓冲区：buffer 锁已损坏".to_string())?;
    // Keep the legacy String return shape for the integrated terminal and old
    // tool callers, but once an agent command generation exists, expose only
    // that generation. Otherwise a prior launch's ready/error marker can be
    // replayed as evidence for the current launch.
    let result = read_pty_current_generation_view(
        &buffer,
        max_chars,
        session.foreground_generation,
        session.foreground_generation_start_offset,
    );
    if result.truncated {
        Ok(format!(
            "[terminal output truncated; buffer offsets {}..{}]\n{}",
            result.start_offset, result.end_offset, result.text
        ))
    } else {
        Ok(result.text)
    }
}

#[tauri::command]
fn read_pty_tail(
    state: State<PtyManager>,
    max_chars: Option<usize>,
    session_key: Option<String>,
) -> Result<PtyReadResult, String> {
    let guard = state
        .sessions
        .lock()
        .map_err(|_| "无法获取 PTY 会话锁".to_string())?;
    let key = normalize_pty_session_key(session_key);
    let session = guard
        .get(&key)
        .ok_or_else(|| "PTY 尚未启动，请先调用 spawn_pty".to_string())?;
    let buffer = session
        .buffer
        .lock()
        .map_err(|_| "无法读取 PTY 缓冲区：buffer 锁已损坏".to_string())?;
    // Tail observations belong to the current command generation. Replaying
    // an older generation's ready/error marker can incorrectly satisfy or
    // fail a newly launched dev server before it emits any output.
    Ok(read_pty_generation_tail(
        &buffer,
        max_chars,
        session.foreground_generation,
        session.foreground_generation_start_offset,
    ))
}

#[tauri::command]
fn read_pty_since(
    state: State<PtyManager>,
    offset: u64,
    max_chars: Option<usize>,
    session_key: Option<String>,
) -> Result<PtyReadResult, String> {
    let guard = state
        .sessions
        .lock()
        .map_err(|_| "无法获取 PTY 会话锁".to_string())?;
    let key = normalize_pty_session_key(session_key);
    let session = guard
        .get(&key)
        .ok_or_else(|| "PTY 尚未启动，请先调用 spawn_pty".to_string())?;
    let buffer = session
        .buffer
        .lock()
        .map_err(|_| "无法读取 PTY 缓冲区：buffer 锁已损坏".to_string())?;
    Ok(read_pty_generation_since(
        &buffer,
        offset,
        max_chars,
        session.foreground_generation,
        session.foreground_generation_start_offset,
    ))
}

#[tauri::command]
fn clear_pty_buffer(
    state: State<PtyManager>,
    session_key: Option<String>,
) -> Result<PtyReadResult, String> {
    let guard = state
        .sessions
        .lock()
        .map_err(|_| "无法获取 PTY 会话锁".to_string())?;
    let key = normalize_pty_session_key(session_key);
    let session = guard
        .get(&key)
        .ok_or_else(|| "PTY 尚未启动，请先调用 spawn_pty".to_string())?;
    let mut buffer = session
        .buffer
        .lock()
        .map_err(|_| "无法清空 PTY 缓冲区：buffer 锁已损坏".to_string())?;
    let had_content = !buffer.bytes.is_empty();
    buffer.clear();
    Ok(PtyReadResult {
        text: String::new(),
        start_offset: buffer.start_offset,
        end_offset: buffer.end_offset(),
        truncated: had_content,
        buffer_start_offset: buffer.start_offset,
        buffer_end_offset: buffer.end_offset(),
        foreground_generation: session.foreground_generation,
        foreground_generation_start_offset: session.foreground_generation_start_offset,
    })
}

#[tauri::command]
fn get_pty_status(
    state: State<PtyManager>,
    session_key: Option<String>,
) -> Result<PtyStatus, String> {
    let mut guard = state
        .sessions
        .lock()
        .map_err(|_| "无法获取 PTY 会话锁".to_string())?;
    let key = normalize_pty_session_key(session_key);

    let Some(session) = guard.get_mut(&key) else {
        return Ok(PtyStatus {
            active: false,
            running: false,
            pid: None,
            foreground_pid: None,
            shell_available: false,
            foreground_state: "stopped".to_string(),
            foreground_generation: 0,
            foreground_generation_start_offset: 0,
            exit_code: None,
            buffer_start_offset: 0,
            buffer_end_offset: 0,
            buffer_bytes: 0,
            tail: String::new(),
        });
    };

    let status = session
        .child
        .try_wait()
        .map_err(|e| format!("检查 PTY 进程状态失败: {e}"))?;
    let running = status.is_none();
    let exit_code = status.map(|s| s.exit_code() as i32);
    let pid = session.child.process_id();
    let foreground_pid = pty_foreground_process_id(session.master.as_ref());
    let shell_available = pty_shell_available(running, pid, foreground_pid);
    let foreground_state = pty_foreground_state(running, pid, foreground_pid);
    let buffer = session
        .buffer
        .lock()
        .map_err(|_| "无法读取 PTY 缓冲区：buffer 锁已损坏".to_string())?;
    let tail = buffer
        .read_since(session.foreground_generation_start_offset, Some(2_000))
        .text;

    Ok(PtyStatus {
        active: true,
        running,
        pid,
        foreground_pid,
        shell_available,
        foreground_state: foreground_state.to_string(),
        foreground_generation: session.foreground_generation,
        foreground_generation_start_offset: session.foreground_generation_start_offset,
        exit_code,
        buffer_start_offset: buffer.start_offset,
        buffer_end_offset: buffer.end_offset(),
        buffer_bytes: buffer.bytes.len(),
        tail,
    })
}

#[tauri::command]
async fn run_command(
    state: State<'_, WorkspaceState>,
    webview: tauri::Webview,
    permission_watch: Option<command_permission::WatchRequest>,
    command: String,
    input: Option<String>,
    timeout_ms: Option<u64>,
    deadline_unix_ms: Option<u64>,
    workspace: Option<String>,
    permission_approval: Option<harness::permissions::ShellPermissionApproval>,
    working_directory: Option<String>,
    full_access: Option<bool>,
) -> Result<TerminalCommandOutput, String> {
    let deadline = command_deadline::from_request(timeout_ms, deadline_unix_ms);
    let watch = permission_watch.map(|request| request.connect(webview));
    let workspace = resolve_workspace_root(&state, workspace)?;
    let access = trusted_execution::FileSystemAccess::from_full_access(full_access);
    let working_directory =
        resolve_run_command_directory(&workspace, working_directory.as_deref(), access)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = command_deadline::lock_until(get_workspace_write_lock(), deadline, watch.as_ref())?;
        run_shell_command_with_access(
            &workspace,
            &working_directory,
            command,
            input,
            deadline,
            permission_approval,
            access,
            watch.as_ref(),
        )
    })
    .await
    .map_err(|error| format!("RUN_COMMAND_TASK_FAILED: {error}"))?
}

#[tauri::command]
async fn start_command_job(
    state: State<'_, WorkspaceState>,
    command: String,
    input: Option<String>,
    initial_wait_ms: Option<u64>,
    workspace: Option<String>,
    permission_approval: Option<harness::permissions::ShellPermissionApproval>,
    working_directory: Option<String>,
    full_access: Option<bool>,
    owner: command_jobs::CommandJobOwner,
) -> Result<command_jobs::CommandJobSnapshot, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let access = trusted_execution::FileSystemAccess::from_full_access(full_access);
    let working_directory =
        resolve_run_command_directory(&workspace, working_directory.as_deref(), access)?;
    tauri::async_runtime::spawn_blocking(move || {
        command_jobs::start_job(
            &workspace,
            &working_directory,
            command,
            input,
            initial_wait_ms,
            permission_approval,
            access,
            owner,
        )
    })
    .await
    .map_err(|error| format!("START_COMMAND_JOB_TASK_FAILED: {error}"))?
}

#[tauri::command]
async fn wait_command_job(
    job_id: String,
    owner: command_jobs::CommandJobOwner,
    wait_ms: Option<u64>,
    stall_timeout_ms: Option<u64>,
    action: Option<String>,
) -> Result<command_jobs::CommandJobSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        command_jobs::wait_job(&job_id, &owner, wait_ms, stall_timeout_ms, action.as_deref())
    })
    .await
    .map_err(|error| format!("WAIT_COMMAND_JOB_TASK_FAILED: {error}"))?
}

#[tauri::command]
async fn cancel_turn_command_jobs(
    owner: command_jobs::CommandJobOwner,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || command_jobs::cancel_owner_jobs(&owner))
        .await
        .map_err(|error| format!("CANCEL_COMMAND_JOBS_TASK_FAILED: {error}"))
}

#[tauri::command]
async fn browser_evaluate(
    state: State<'_, WorkspaceState>,
    url: String,
    actions: Option<String>,
    checks: Option<String>,
    wait_for_text: Option<String>,
    wait_for_selector: Option<String>,
    screenshot: Option<bool>,
    fail_on_console_error: Option<bool>,
    timeout_ms: Option<u64>,
    start_command: Option<String>,
    start_cwd: Option<String>,
    ready_timeout_ms: Option<u64>,
    permission_approval: Option<harness::permissions::ShellPermissionApproval>,
    workspace: Option<String>,
) -> Result<Value, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let start_command = start_command.filter(|cmd| !cmd.trim().is_empty());
    let start_dir = match start_command.as_deref() {
        Some(_) => Some(resolve_run_command_directory(
            &workspace,
            start_cwd.as_deref(),
            trusted_execution::FileSystemAccess::Workspace,
        )?),
        None => None,
    };
    tauri::async_runtime::spawn_blocking(move || {
        run_browser_evaluate_with_optional_server(
            browser_validation_script_path(),
            workspace,
            url,
            actions,
            checks,
            wait_for_text,
            wait_for_selector,
            screenshot,
            fail_on_console_error,
            timeout_ms,
            start_command,
            start_dir,
            ready_timeout_ms,
            permission_approval,
        )
    })
    .await
    .map_err(|error| format!("BROWSER_EVALUATE_TASK_FAILED: {error}"))?
}

#[allow(clippy::too_many_arguments)]
fn run_browser_evaluate_with_optional_server(
    script_path: PathBuf,
    workspace: PathBuf,
    url: String,
    actions: Option<String>,
    checks: Option<String>,
    wait_for_text: Option<String>,
    wait_for_selector: Option<String>,
    screenshot: Option<bool>,
    fail_on_console_error: Option<bool>,
    timeout_ms: Option<u64>,
    start_command: Option<String>,
    start_dir: Option<PathBuf>,
    ready_timeout_ms: Option<u64>,
    permission_approval: Option<harness::permissions::ShellPermissionApproval>,
) -> Result<Value, String> {
    let server = match start_command {
        Some(command) => {
            let ready_timeout = Duration::from_millis(
                ready_timeout_ms
                    .unwrap_or(browser_ephemeral_server::DEFAULT_READY_TIMEOUT_MS)
                    .clamp(
                        browser_ephemeral_server::MIN_READY_TIMEOUT_MS,
                        browser_ephemeral_server::MAX_READY_TIMEOUT_MS,
                    ),
            );
            let working_directory = start_dir.unwrap_or_else(|| workspace.clone());
            match browser_ephemeral_server::start_ephemeral_server(
                &workspace,
                browser_ephemeral_server::EphemeralServerConfig {
                    command,
                    working_directory,
                    target_url: url.clone(),
                    ready_timeout,
                    permission_approval,
                },
            )? {
                Ok(started) => Some(started),
                Err(startup_failure) => return Ok(startup_failure),
            }
        }
        None => None,
    };
    let mut result = run_browser_evaluate_process(
        script_path,
        workspace,
        url,
        actions,
        checks,
        wait_for_text,
        wait_for_selector,
        screenshot,
        fail_on_console_error,
        timeout_ms,
    )?;
    if let Some((guard, ready_ms)) = server {
        if let Some(obj) = result.as_object_mut() {
            obj.insert(
                "serverStartup".to_string(),
                json!({
                    "started": true,
                    "readyElapsedMs": ready_ms,
                }),
            );
        }
        drop(guard);
    }
    Ok(result)
}

#[tauri::command]
async fn computer_use(
    state: State<'_, WorkspaceState>,
    app_name: String,
    app_path: Option<String>,
    launch: Option<bool>,
    activate: Option<bool>,
    actions: Option<String>,
    checks: Option<String>,
    screenshot: Option<bool>,
    timeout_ms: Option<u64>,
    workspace: Option<String>,
) -> Result<Value, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    tauri::async_runtime::spawn_blocking(move || {
        run_computer_use_process(
            workspace, app_name, app_path, launch, activate, actions, checks, screenshot,
            timeout_ms,
        )
    })
    .await
    .map_err(|error| format!("COMPUTER_USE_TASK_FAILED: {error}"))?
}

fn run_computer_use_process(
    workspace: PathBuf,
    app_name: String,
    app_path: Option<String>,
    launch: Option<bool>,
    activate: Option<bool>,
    actions: Option<String>,
    checks: Option<String>,
    screenshot: Option<bool>,
    timeout_ms: Option<u64>,
) -> Result<Value, String> {
    let script_path = computer_use_script_path();
    if !script_path.exists() {
        return Err(format!(
            "computer_use script not found: {}",
            script_path.display()
        ));
    }
    let node_path = resolve_node_executable().ok_or_else(|| {
        "computer_use requires Node.js so it can run the constrained desktop automation adapter."
            .to_string()
    })?;

    let action_timeout = Duration::from_millis(timeout_ms.unwrap_or(15_000).clamp(1_000, 120_000));
    let supervisor_timeout =
        action_timeout.saturating_add(Duration::from_millis(BROWSER_EVALUATE_CLEANUP_GRACE_MS));
    let payload = json!({
        "appName": app_name,
        "appPath": app_path,
        "launch": launch.unwrap_or(false),
        "activate": activate.unwrap_or(true),
        "actions": actions.unwrap_or_default(),
        "checks": checks.unwrap_or_default(),
        "screenshot": screenshot.unwrap_or(false),
        "timeoutMs": action_timeout.as_millis() as u64,
        "workspace": workspace.to_string_lossy(),
    });

    let mut command = ProcessCommand::new(&node_path);
    command
        .arg(script_path)
        .current_dir(&workspace)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    isolate_process_group(&mut command);

    let mut child = command
        .spawn()
        .map_err(|error| format!("启动 computer_use 失败: {error}"))?;
    let stdout_handle = child
        .stdout
        .take()
        .map(|stdout| thread::spawn(move || read_limited_pipe(stdout, COMMAND_OUTPUT_LIMIT_BYTES)));
    let stderr_handle = child
        .stderr
        .take()
        .map(|stderr| thread::spawn(move || read_limited_pipe(stderr, COMMAND_OUTPUT_LIMIT_BYTES)));

    if let Some(stdin) = child.stdin.as_mut() {
        let input = serde_json::to_string(&payload)
            .map_err(|error| format!("序列化 computer_use 输入失败: {error}"))?;
        stdin
            .write_all(input.as_bytes())
            .map_err(|error| format!("写入 computer_use 输入失败: {error}"))?;
    }
    let _ = child.stdin.take();

    let started_at = Instant::now();
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if started_at.elapsed() >= supervisor_timeout {
                    timed_out = true;
                    break terminate_timed_out_child(&mut child)?;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(error) => return Err(format!("等待 computer_use 结束失败: {error}")),
        }
    };

    let stdout = join_captured_pipe(stdout_handle, "computer_use stdout")?;
    let stderr = join_captured_pipe(stderr_handle, "computer_use stderr")?;
    let stdout_text = stdout.text.trim();
    let stderr_text = stderr.text.trim();

    if timed_out {
        return Err(format!(
            "computer_use timed out after {}ms (action budget {}ms + cleanup grace {}ms){}",
            supervisor_timeout.as_millis(),
            action_timeout.as_millis(),
            BROWSER_EVALUATE_CLEANUP_GRACE_MS,
            if stderr_text.is_empty() {
                String::new()
            } else {
                format!(": {stderr_text}")
            }
        ));
    }
    if !status.success() {
        return Err(format!(
            "computer_use exited with code {:?}. stdout: {} stderr: {}",
            status.code(),
            stdout_text,
            stderr_text
        ));
    }
    if stdout_text.is_empty() {
        return Err(format!(
            "computer_use produced no JSON result{}",
            if stderr_text.is_empty() {
                String::new()
            } else {
                format!("; stderr: {stderr_text}")
            }
        ));
    }

    serde_json::from_str::<Value>(stdout_text).map_err(|error| {
        format!("computer_use returned invalid JSON: {error}; stdout: {stdout_text}")
    })
}

fn run_browser_evaluate_process(
    script_path: PathBuf,
    workspace: PathBuf,
    url: String,
    actions: Option<String>,
    checks: Option<String>,
    wait_for_text: Option<String>,
    wait_for_selector: Option<String>,
    screenshot: Option<bool>,
    fail_on_console_error: Option<bool>,
    timeout_ms: Option<u64>,
) -> Result<Value, String> {
    if !script_path.exists() {
        return Ok(browser_runtime_unavailable("The browser validation script is missing."));
    }
    let Some(node_path) = browser_validation_node(&script_path) else {
        return Ok(browser_runtime_unavailable("Node.js for browser validation is missing."));
    };

    let validation_timeout =
        Duration::from_millis(timeout_ms.unwrap_or(15_000).clamp(1_000, 180_000));
    let supervisor_timeout = browser_evaluate_supervisor_timeout(validation_timeout);
    let payload = json!({
        "url": url,
        "actions": actions.unwrap_or_default(),
        "checks": checks.unwrap_or_default(),
        "waitForText": wait_for_text,
        "waitForSelector": wait_for_selector,
        "screenshot": screenshot.unwrap_or(true),
        "failOnConsoleError": fail_on_console_error.unwrap_or(true),
        "timeoutMs": validation_timeout.as_millis() as u64,
    });

    let mut command = ProcessCommand::new(&node_path);
    command
        .arg(script_path)
        .current_dir(&workspace)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    isolate_process_group(&mut command);

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return Ok(browser_runtime_unavailable(&format!(
            "Could not start the browser validation runtime: {error}"
        ))),
    };

    let stdout_handle = child
        .stdout
        .take()
        .map(|stdout| thread::spawn(move || read_limited_pipe(stdout, COMMAND_OUTPUT_LIMIT_BYTES)));
    let stderr_handle = child
        .stderr
        .take()
        .map(|stderr| thread::spawn(move || read_limited_pipe(stderr, COMMAND_OUTPUT_LIMIT_BYTES)));

    if let Some(stdin) = child.stdin.as_mut() {
        let input = serde_json::to_string(&payload)
            .map_err(|e| format!("序列化 browser_evaluate 输入失败: {e}"))?;
        stdin
            .write_all(input.as_bytes())
            .map_err(|e| format!("写入 browser_evaluate 输入失败: {e}"))?;
    }
    let _ = child.stdin.take();

    let started_at = Instant::now();
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if started_at.elapsed() >= supervisor_timeout {
                    timed_out = true;
                    break terminate_timed_out_child(&mut child)?;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(e) => return Err(format!("等待 browser_evaluate 结束失败: {e}")),
        }
    };

    let stdout = join_captured_pipe(stdout_handle, "browser_evaluate stdout")?;
    let stderr = join_captured_pipe(stderr_handle, "browser_evaluate stderr")?;
    let stdout_text = stdout.text.trim();
    let stderr_text = stderr.text.trim();

    if timed_out {
        return Err(format!(
            "browser_evaluate timed out after {}ms (validation budget {}ms + cleanup grace {}ms){}",
            supervisor_timeout.as_millis(),
            validation_timeout.as_millis(),
            BROWSER_EVALUATE_CLEANUP_GRACE_MS,
            if stderr_text.is_empty() {
                String::new()
            } else {
                format!(": {stderr_text}")
            }
        ));
    }

    if !status.success() {
        return Err(format!(
            "browser_evaluate exited with code {:?}. stdout: {} stderr: {}",
            status.code(),
            stdout_text,
            stderr_text
        ));
    }

    if stdout_text.is_empty() {
        return Err(format!(
            "browser_evaluate produced no JSON result{}",
            if stderr_text.is_empty() {
                String::new()
            } else {
                format!("; stderr: {stderr_text}")
            }
        ));
    }

    serde_json::from_str::<Value>(stdout_text)
        .map_err(|e| format!("browser_evaluate returned invalid JSON: {e}; stdout: {stdout_text}"))
}

fn browser_runtime_unavailable(message: &str) -> Value {
    json!({
        "ok": false,
        "failureType": "browser_runtime_unavailable",
        "failureReasons": ["browser_runtime_unavailable"],
        "failureSummary": message,
        "error": message,
        "navigationCompleted": false,
        "actions": [],
        "assertions": [],
    })
}

fn browser_evaluate_supervisor_timeout(validation_timeout: Duration) -> Duration {
    validation_timeout.saturating_add(Duration::from_millis(BROWSER_EVALUATE_CLEANUP_GRACE_MS))
}

#[tauri::command]
fn shell_permission_preflight(
    state: State<WorkspaceState>,
    command: String,
    workspace: Option<String>,
    working_directory: Option<String>,
    validate_execution: Option<bool>,
    full_access: Option<bool>,
) -> Result<harness::permissions::PermissionDecision, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    inspect_shell_permission_with_access(
        &workspace, &command, working_directory.as_deref(), validate_execution == Some(true),
        trusted_execution::FileSystemAccess::from_full_access(full_access),
    )
}

#[doc(hidden)]
pub fn inspect_workspace_shell_permission(
    workspace: &Path,
    command: &str,
    working_directory: Option<&str>,
    validate_execution: bool,
) -> Result<harness::permissions::PermissionDecision, String> {
    inspect_shell_permission_with_access(
        workspace, command, working_directory, validate_execution, trusted_execution::FileSystemAccess::Workspace,
    )
}

fn inspect_shell_permission_with_access(
    workspace: &Path,
    command: &str,
    working_directory: Option<&str>,
    validate_execution: bool,
    access: trusted_execution::FileSystemAccess,
) -> Result<harness::permissions::PermissionDecision, String> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err("命令不能为空".to_string());
    }
    let resolved_cwd = resolve_run_command_directory(workspace, working_directory, access);
    let decision = harness::permissions::PermissionGuard::for_run_command(workspace, access)
        .map(|guard| guard.with_working_directory(resolved_cwd.as_ref().ok().cloned()))
        .map(|guard| guard.inspect(trimmed))
        .map_err(|error| error.to_string())?;
    if validate_execution && decision.decision != harness::permissions::PermissionDecisionKind::Deny {
        let cwd = resolved_cwd?;
        trusted_execution::prepare_shell_execution_with_access(workspace, &cwd, trimmed, access)
            .map_err(|error| terminal_credentials::redact(&format!("TRUSTED_EXECUTION_REJECTED: {error}")).into_owned())?;
    }
    Ok(decision)
}

#[tauri::command]
fn get_system_memory() -> Result<serde_json::Value, String> {
    Ok(system_memory::snapshot())
}

// region: 云端账号 OAuth 登录与安全存储

const CLOUD_AUTH_FILE_NAME: &str = "cloud-auth.json";
const CLOUD_AUTH_REFRESH_SKEW_MS: u64 = 60_000;
const OPENAI_CHATGPT_CODEX_ENDPOINT: &str = "https://chatgpt.com/backend-api/codex/responses";
const GEMINI_CODE_ASSIST_ENDPOINT: &str =
    "https://cloudcode-pa.googleapis.com/v1internal:generateContent";
const GEMINI_CODE_ASSIST_LOAD_ENDPOINT: &str =
    "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
const GEMINI_CODE_ASSIST_ONBOARD_ENDPOINT: &str =
    "https://cloudcode-pa.googleapis.com/v1internal:onboardUser";
const GEMINI_CODE_ASSIST_OPERATIONS_ENDPOINT: &str =
    "https://cloudcode-pa.googleapis.com/v1internal";
const GEMINI_CODE_ASSIST_CLIENT_IDE_TYPE: &str = "IDE_UNSPECIFIED";
const GEMINI_CODE_ASSIST_CLIENT_PLATFORM: &str = "PLATFORM_UNSPECIFIED";
const GEMINI_CODE_ASSIST_CLIENT_PLUGIN_TYPE: &str = "GEMINI";
const OPENAI_OAUTH_CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
const OPENAI_OAUTH_ISSUER: &str = "https://auth.openai.com";
const OPENAI_OAUTH_PREFERRED_PORT: u16 = 1455;
const GEMINI_OAUTH_CLIENT_ID: &str =
    "681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com";
const GEMINI_OAUTH_CLIENT_SECRET: &str = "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";
#[cfg(target_os = "macos")]
const CLOUD_AUTH_KEYCHAIN_SERVICE: &str = "MAIN Cloud Auth";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudAuthPublicStatus {
    mode: String,
    status: String,
    token_ref: Option<String>,
    account_id: Option<String>,
    email: Option<String>,
    expires_at: Option<u64>,
    storage: Option<String>,
    message: Option<String>,
    project_id: Option<String>,
    tier: Option<String>,
    onboarded: Option<bool>,
    code_assist_message: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CloudAuthBeginResult {
    session_id: String,
    provider: String,
    mode: String,
    auth_url: String,
    redirect_uri: String,
    expires_at: u64,
    browser_opened: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredCloudToken {
    provider: String,
    mode: String,
    token_ref: String,
    access_token: String,
    refresh_token: Option<String>,
    id_token: Option<String>,
    expires_at: u64,
    account_id: Option<String>,
    email: Option<String>,
    project_id: Option<String>,
    tier: Option<String>,
    onboarded: Option<bool>,
    code_assist_message: Option<String>,
    storage: String,
    message: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredCloudTokenSecrets {
    access_token: String,
    refresh_token: Option<String>,
    id_token: Option<String>,
}

#[derive(Default, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudAuthStore {
    records: HashMap<String, StoredCloudToken>,
}

#[derive(Default, Clone, Debug)]
struct PendingCloudAuthCallback {
    code: Option<String>,
    error: Option<String>,
}

#[derive(Clone, Debug)]
struct PendingCloudAuth {
    session_id: String,
    provider: String,
    mode: String,
    server_id: Option<String>,
    verifier: String,
    redirect_uri: String,
    started_at_ms: u64,
    callback: Arc<Mutex<PendingCloudAuthCallback>>,
}

static CLOUD_AUTH_PENDING: OnceLock<Mutex<HashMap<String, PendingCloudAuth>>> = OnceLock::new();

fn cloud_auth_pending() -> &'static Mutex<HashMap<String, PendingCloudAuth>> {
    CLOUD_AUTH_PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

fn normalize_cloud_auth_mode(mode: &str) -> &str {
    match mode {
        "openai_chatgpt_oauth" => "openai_chatgpt_oauth",
        "gemini_google_oauth" => "gemini_google_oauth",
        _ => "api_key",
    }
}

fn normalize_cloud_auth_provider(provider: &str, mode: &str) -> String {
    let normalized = provider.trim().to_ascii_lowercase();
    if normalized.contains("gemini") || mode == "gemini_google_oauth" {
        "gemini".to_string()
    } else {
        "openai".to_string()
    }
}

fn random_urlsafe_bytes(byte_len: usize) -> String {
    let mut bytes = vec![0u8; byte_len];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn random_pkce_verifier() -> String {
    (&mut OsRng)
        .sample_iter(&Alphanumeric)
        .take(64)
        .map(char::from)
        .collect()
}

fn pkce_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

fn cloud_auth_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("解析云端登录存储目录失败: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建云端登录存储目录失败: {e}"))?;
    Ok(dir.join(CLOUD_AUTH_FILE_NAME))
}

fn load_cloud_auth_store(app: &AppHandle) -> Result<CloudAuthStore, String> {
    let path = cloud_auth_file_path(app)?;
    if !path.exists() {
        return Ok(CloudAuthStore::default());
    }
    let content = fs::read_to_string(&path).map_err(|e| format!("读取云端登录存储失败: {e}"))?;
    serde_json::from_str(&content).map_err(|e| format!("解析云端登录存储失败: {e}"))
}

fn save_cloud_auth_store(app: &AppHandle, store: &CloudAuthStore) -> Result<(), String> {
    let path = cloud_auth_file_path(app)?;
    let content =
        serde_json::to_string_pretty(store).map_err(|e| format!("序列化云端登录存储失败: {e}"))?;
    write_text_atomic(&path, &(content + "\n"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = fs::metadata(&path)
            .map_err(|e| format!("读取云端登录存储权限失败: {e}"))?
            .permissions();
        permissions.set_mode(0o600);
        fs::set_permissions(&path, permissions)
            .map_err(|e| format!("设置云端登录存储权限失败: {e}"))?;
    }
    Ok(())
}

fn cloud_token_secrets(record: &StoredCloudToken) -> StoredCloudTokenSecrets {
    StoredCloudTokenSecrets {
        access_token: record.access_token.clone(),
        refresh_token: record.refresh_token.clone(),
        id_token: record.id_token.clone(),
    }
}

fn clear_record_secrets_for_keychain(record: &mut StoredCloudToken) {
    record.access_token.clear();
    record.refresh_token = None;
    record.id_token = None;
}

fn apply_token_secrets(record: &mut StoredCloudToken, secrets: StoredCloudTokenSecrets) {
    record.access_token = secrets.access_token;
    record.refresh_token = secrets.refresh_token;
    record.id_token = secrets.id_token;
}

#[cfg(target_os = "macos")]
fn save_cloud_token_to_keychain(
    token_ref: &str,
    secrets: &StoredCloudTokenSecrets,
) -> Result<(), String> {
    let payload =
        serde_json::to_vec(secrets).map_err(|e| format!("序列化 Keychain token 失败: {e}"))?;
    security_framework::passwords::set_generic_password(
        CLOUD_AUTH_KEYCHAIN_SERVICE,
        token_ref,
        &payload,
    )
    .map_err(|e| format!("写入 macOS Keychain 失败: {e}"))?;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn save_cloud_token_to_keychain(
    _token_ref: &str,
    _secrets: &StoredCloudTokenSecrets,
) -> Result<(), String> {
    Err("当前平台没有可用的 OS keychain 适配。".to_string())
}

#[cfg(target_os = "macos")]
fn load_cloud_token_from_keychain(token_ref: &str) -> Result<StoredCloudTokenSecrets, String> {
    let payload =
        security_framework::passwords::get_generic_password(CLOUD_AUTH_KEYCHAIN_SERVICE, token_ref)
            .map_err(|e| format!("读取 macOS Keychain 失败: {e}"))?;
    serde_json::from_slice(&payload).map_err(|e| format!("解析 Keychain token 失败: {e}"))
}

#[cfg(not(target_os = "macos"))]
fn load_cloud_token_from_keychain(_token_ref: &str) -> Result<StoredCloudTokenSecrets, String> {
    Err("当前平台没有可用的 OS keychain 适配。".to_string())
}

#[cfg(target_os = "macos")]
fn delete_cloud_token_from_keychain(token_ref: &str) -> Result<(), String> {
    match security_framework::passwords::delete_generic_password(
        CLOUD_AUTH_KEYCHAIN_SERVICE,
        token_ref,
    ) {
        Ok(()) => Ok(()),
        Err(err) => {
            let message = err.to_string();
            if message.contains("-25300") || message.contains("ItemNotFound") {
                Ok(())
            } else {
                Err(format!("删除 macOS Keychain token 失败: {err}"))
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn delete_cloud_token_from_keychain(_token_ref: &str) -> Result<(), String> {
    Ok(())
}

fn record_with_loaded_secrets(record: &StoredCloudToken) -> Result<StoredCloudToken, String> {
    if record.storage == "keychain" {
        let mut loaded = record.clone();
        let secrets = load_cloud_token_from_keychain(&record.token_ref)?;
        apply_token_secrets(&mut loaded, secrets);
        return Ok(loaded);
    }
    Ok(record.clone())
}

fn store_cloud_auth_record(
    app: &AppHandle,
    record: &StoredCloudToken,
) -> Result<StoredCloudToken, String> {
    let mut persisted = record.clone();
    let secrets = cloud_token_secrets(record);
    match save_cloud_token_to_keychain(&record.token_ref, &secrets) {
        Ok(()) => {
            clear_record_secrets_for_keychain(&mut persisted);
            persisted.storage = "keychain".to_string();
            persisted.message = Some("Stored in the operating system keychain.".to_string());
        }
        Err(err) => {
            persisted.storage = "file".to_string();
            persisted.message = Some(format!(
                "Keychain unavailable ({err}); stored in app data with 0600 file permissions."
            ));
        }
    }

    let mut store = load_cloud_auth_store(app)?;
    store
        .records
        .insert(persisted.token_ref.clone(), persisted.clone());
    save_cloud_auth_store(app, &store)?;
    Ok(record_with_loaded_secrets(&persisted).unwrap_or(persisted))
}

fn cloud_auth_status_from_record(record: &StoredCloudToken) -> CloudAuthPublicStatus {
    let status = if record.expires_at <= now_millis() {
        "expired"
    } else {
        "connected"
    };
    CloudAuthPublicStatus {
        mode: record.mode.clone(),
        status: status.to_string(),
        token_ref: Some(record.token_ref.clone()),
        account_id: record.account_id.clone(),
        email: record.email.clone(),
        expires_at: Some(record.expires_at),
        storage: Some(record.storage.clone()),
        message: record.message.clone(),
        project_id: record.project_id.clone(),
        tier: record.tier.clone(),
        onboarded: record.onboarded,
        code_assist_message: record.code_assist_message.clone(),
    }
}

fn disconnected_cloud_auth_status(mode: &str, message: Option<String>) -> CloudAuthPublicStatus {
    CloudAuthPublicStatus {
        mode: normalize_cloud_auth_mode(mode).to_string(),
        status: "disconnected".to_string(),
        token_ref: None,
        account_id: None,
        email: None,
        expires_at: None,
        storage: None,
        message,
        project_id: None,
        tier: None,
        onboarded: None,
        code_assist_message: None,
    }
}

fn pending_cloud_auth_status(pending: &PendingCloudAuth) -> CloudAuthPublicStatus {
    CloudAuthPublicStatus {
        mode: pending.mode.clone(),
        status: "pending".to_string(),
        token_ref: pending
            .server_id
            .clone()
            .or_else(|| Some(pending.session_id.clone())),
        account_id: None,
        email: None,
        expires_at: Some(pending.started_at_ms + 5 * 60 * 1000),
        storage: None,
        message: Some("Browser authorization is still pending.".to_string()),
        project_id: None,
        tier: None,
        onboarded: None,
        code_assist_message: None,
    }
}

fn parse_jwt_claims(token: &str) -> Option<Value> {
    let payload = token.split('.').nth(1)?;
    let decoded = URL_SAFE_NO_PAD
        .decode(payload)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(payload))
        .ok()?;
    serde_json::from_slice(&decoded).ok()
}

fn extract_openai_account_id(claims: &Value) -> Option<String> {
    claims
        .get("chatgpt_account_id")
        .and_then(Value::as_str)
        .or_else(|| {
            claims
                .get("https://api.openai.com/auth")
                .and_then(Value::as_object)
                .and_then(|auth| auth.get("chatgpt_account_id"))
                .and_then(Value::as_str)
        })
        .or_else(|| {
            claims
                .get("organizations")
                .and_then(Value::as_array)
                .and_then(|orgs| orgs.first())
                .and_then(|org| org.get("id"))
                .and_then(Value::as_str)
        })
        .map(str::to_string)
}

fn extract_claim_string(claims: &Value, key: &str) -> Option<String> {
    claims.get(key).and_then(Value::as_str).map(str::to_string)
}

fn build_openai_oauth_url(
    redirect_uri: &str,
    challenge: &str,
    state: &str,
) -> Result<String, String> {
    let mut url = url::Url::parse(&format!("{OPENAI_OAUTH_ISSUER}/oauth/authorize"))
        .map_err(|e| format!("构建 OpenAI 登录地址失败: {e}"))?;
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", OPENAI_OAUTH_CLIENT_ID)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("scope", "openid profile email offline_access")
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("id_token_add_organizations", "true")
        .append_pair("codex_cli_simplified_flow", "true")
        .append_pair("originator", "main")
        .append_pair("state", state);
    Ok(url.to_string())
}

fn build_gemini_oauth_url(
    redirect_uri: &str,
    challenge: &str,
    state: &str,
) -> Result<String, String> {
    let mut url = url::Url::parse("https://accounts.google.com/o/oauth2/v2/auth")
        .map_err(|e| format!("构建 Gemini 登录地址失败: {e}"))?;
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", GEMINI_OAUTH_CLIENT_ID)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair(
            "scope",
            "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/generative-language https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile",
        )
        .append_pair("access_type", "offline")
        .append_pair("prompt", "consent")
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", state);
    Ok(url.to_string())
}

fn bind_oauth_listener(mode: &str) -> Result<(TcpListener, u16), String> {
    if mode == "openai_chatgpt_oauth" {
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", OPENAI_OAUTH_PREFERRED_PORT)) {
            return Ok((listener, OPENAI_OAUTH_PREFERRED_PORT));
        }
    }
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("启动本地登录回调服务失败: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("读取本地登录回调端口失败: {e}"))?
        .port();
    Ok((listener, port))
}

fn oauth_success_html() -> &'static str {
    "<!doctype html><html><head><meta charset=\"utf-8\"><title>MAIN authorization complete</title></head><body style=\"font-family:system-ui,sans-serif;background:#09090b;color:#f4f4f5;display:grid;place-items:center;min-height:100vh;margin:0\"><main style=\"text-align:center\"><h1>Authorization complete</h1><p>You can close this window and return to MAIN.</p><script>setTimeout(()=>window.close(),1600)</script></main></body></html>"
}

fn oauth_error_html(message: &str) -> String {
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>MAIN authorization failed</title></head><body style=\"font-family:system-ui,sans-serif;background:#09090b;color:#f4f4f5;display:grid;place-items:center;min-height:100vh;margin:0\"><main style=\"text-align:center;max-width:640px\"><h1 style=\"color:#fca5a5\">Authorization failed</h1><p>{}</p></main></body></html>",
        message.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;"),
    )
}

fn write_oauth_response(stream: &mut std::net::TcpStream, status: &str, body: String) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.as_bytes().len(),
        body,
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn spawn_oauth_callback_listener(
    listener: TcpListener,
    expected_path: String,
    expected_state: String,
    callback: Arc<Mutex<PendingCloudAuthCallback>>,
) {
    thread::spawn(move || {
        let Ok((mut stream, _)) = listener.accept() else {
            return;
        };
        let mut buffer = [0u8; 4096];
        let read_len = stream.read(&mut buffer).unwrap_or(0);
        let request = String::from_utf8_lossy(&buffer[..read_len]);
        let request_target = request
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .unwrap_or("/");
        let parsed = url::Url::parse(&format!("http://localhost{request_target}"));
        let mut status = "200 OK";
        let mut html = oauth_success_html().to_string();

        match parsed {
            Ok(url) if url.path() == expected_path => {
                let code = url
                    .query_pairs()
                    .find(|(key, _)| key == "code")
                    .map(|(_, value)| value.to_string());
                let state = url
                    .query_pairs()
                    .find(|(key, _)| key == "state")
                    .map(|(_, value)| value.to_string());
                let error = url
                    .query_pairs()
                    .find(|(key, _)| key == "error_description")
                    .or_else(|| url.query_pairs().find(|(key, _)| key == "error"))
                    .map(|(_, value)| value.to_string());
                let mut slot = callback
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(message) = error {
                    slot.error = Some(message.clone());
                    status = "400 Bad Request";
                    html = oauth_error_html(&message);
                } else if state.as_deref() != Some(expected_state.as_str()) {
                    let message = "Invalid OAuth state.".to_string();
                    slot.error = Some(message.clone());
                    status = "400 Bad Request";
                    html = oauth_error_html(&message);
                } else if let Some(code) = code {
                    slot.code = Some(code);
                } else {
                    let message = "Missing authorization code.".to_string();
                    slot.error = Some(message.clone());
                    status = "400 Bad Request";
                    html = oauth_error_html(&message);
                }
            }
            _ => {
                status = "404 Not Found";
                html = oauth_error_html("Unknown OAuth callback path.");
            }
        }

        write_oauth_response(&mut stream, status, html);
    });
}

async fn fetch_gemini_userinfo(access_token: &str) -> (Option<String>, Option<String>) {
    let client = reqwest::Client::new();
    let result = client
        .get("https://www.googleapis.com/oauth2/v2/userinfo")
        .bearer_auth(access_token)
        .send()
        .await;
    let Ok(response) = result else {
        return (None, None);
    };
    let Ok(payload_text) = response.text().await else {
        return (None, None);
    };
    let Ok(payload) = serde_json::from_str::<Value>(&payload_text) else {
        return (None, None);
    };
    (
        extract_claim_string(&payload, "id").or_else(|| extract_claim_string(&payload, "sub")),
        extract_claim_string(&payload, "email"),
    )
}

fn extract_gemini_code_assist_project(payload: &Value) -> Option<String> {
    payload
        .pointer("/cloudaicompanionProject")
        .and_then(Value::as_str)
        .or_else(|| {
            payload
                .pointer("/cloudaicompanionProject/id")
                .and_then(Value::as_str)
        })
        .or_else(|| {
            payload
                .pointer("/response/cloudaicompanionProject")
                .and_then(Value::as_str)
        })
        .or_else(|| {
            payload
                .pointer("/response/cloudaicompanionProject/id")
                .and_then(Value::as_str)
        })
        .or_else(|| payload.pointer("/project").and_then(Value::as_str))
        .or_else(|| payload.pointer("/response/project").and_then(Value::as_str))
        .or_else(|| {
            payload
                .pointer("/metadata/cloudaicompanionProject")
                .and_then(Value::as_str)
        })
        .map(str::to_string)
}

fn extract_gemini_code_assist_tier(payload: &Value) -> Option<String> {
    payload
        .pointer("/paidTier/id")
        .and_then(Value::as_str)
        .or_else(|| {
            payload
                .pointer("/response/paidTier/id")
                .and_then(Value::as_str)
        })
        .or_else(|| payload.pointer("/currentTier/id").and_then(Value::as_str))
        .or_else(|| payload.pointer("/tier/id").and_then(Value::as_str))
        .or_else(|| {
            payload
                .pointer("/response/currentTier/id")
                .and_then(Value::as_str)
        })
        .or_else(|| payload.pointer("/response/tier/id").and_then(Value::as_str))
        .map(str::to_string)
}

fn gemini_code_assist_metadata(project_id: Option<&str>) -> Value {
    let mut metadata = json!({
        "ideType": GEMINI_CODE_ASSIST_CLIENT_IDE_TYPE,
        "platform": GEMINI_CODE_ASSIST_CLIENT_PLATFORM,
        "pluginType": GEMINI_CODE_ASSIST_CLIENT_PLUGIN_TYPE,
    });
    if let Some(project_id) = project_id.filter(|value| !value.trim().is_empty()) {
        if let Some(object) = metadata.as_object_mut() {
            object.insert(
                "duetProject".to_string(),
                Value::String(project_id.to_string()),
            );
        }
    }
    metadata
}

fn gemini_code_assist_load_body(project_id: Option<&str>) -> Value {
    json!({
        "cloudaicompanionProject": project_id,
        "metadata": gemini_code_assist_metadata(project_id),
    })
}

fn gemini_code_assist_onboard_body(tier_id: &str, project_id: Option<&str>) -> Value {
    let is_free_tier = tier_id == "free-tier";
    json!({
        "tierId": tier_id,
        "cloudaicompanionProject": if is_free_tier { None } else { project_id },
        "metadata": gemini_code_assist_metadata(if is_free_tier { None } else { project_id }),
    })
}

fn extract_gemini_code_assist_onboard_tier(payload: &Value) -> Option<String> {
    payload
        .pointer("/allowedTiers")
        .and_then(Value::as_array)
        .and_then(|tiers| {
            tiers
                .iter()
                .find(|tier| {
                    tier.get("isDefault")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                })
                .or_else(|| tiers.first())
        })
        .and_then(|tier| tier.get("id").and_then(Value::as_str))
        .map(str::to_string)
        .or_else(|| Some("legacy-tier".to_string()))
}

fn extract_gemini_code_assist_ineligible_message(payload: &Value) -> Option<String> {
    let tiers = payload
        .pointer("/ineligibleTiers")
        .and_then(Value::as_array)?;
    let messages = tiers
        .iter()
        .filter_map(|tier| {
            tier.get("reasonMessage")
                .and_then(Value::as_str)
                .or_else(|| tier.get("validationErrorMessage").and_then(Value::as_str))
        })
        .filter(|value| !value.trim().is_empty())
        .collect::<Vec<_>>();
    if messages.is_empty() {
        None
    } else {
        Some(messages.join(" "))
    }
}

async fn poll_gemini_code_assist_operation(
    client: &reqwest::Client,
    access_token: &str,
    operation_name: &str,
) -> Result<Value, String> {
    let trimmed_name = operation_name.trim().trim_start_matches('/');
    if trimmed_name.is_empty() {
        return Err("Gemini Code Assist operation name is empty.".to_string());
    }
    let endpoint = format!(
        "{}/{}",
        GEMINI_CODE_ASSIST_OPERATIONS_ENDPOINT, trimmed_name
    );
    let mut last_payload = json!({});
    for _ in 0..6 {
        tokio::time::sleep(Duration::from_secs(2)).await;
        let response = client
            .get(&endpoint)
            .bearer_auth(access_token)
            .header("Content-Type", "application/json")
            .send()
            .await
            .map_err(|e| format!("Gemini Code Assist operation 查询失败: {e}"))?;
        let status = response.status();
        let payload_text = response
            .text()
            .await
            .map_err(|e| format!("读取 Gemini Code Assist operation 响应失败: {e}"))?;
        let payload = serde_json::from_str::<Value>(&payload_text)
            .unwrap_or_else(|_| json!({ "raw": payload_text }));
        if !status.is_success() {
            return Err(format!(
                "Gemini Code Assist operation HTTP {status}: {}",
                payload
            ));
        }
        if payload
            .get("done")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            return Ok(payload);
        }
        last_payload = payload;
    }
    Ok(last_payload)
}

async fn post_gemini_code_assist_json(
    client: &reqwest::Client,
    endpoint: &str,
    access_token: &str,
    body: Value,
) -> Result<Value, String> {
    let body_text = serde_json::to_string(&body)
        .map_err(|e| format!("序列化 Gemini Code Assist 请求失败: {e}"))?;
    let response = client
        .post(endpoint)
        .bearer_auth(access_token)
        .header("Content-Type", "application/json")
        .body(body_text)
        .send()
        .await
        .map_err(|e| format!("Gemini Code Assist 请求失败: {e}"))?;
    let status = response.status();
    let payload_text = response
        .text()
        .await
        .map_err(|e| format!("读取 Gemini Code Assist 响应失败: {e}"))?;
    let payload = serde_json::from_str::<Value>(&payload_text)
        .unwrap_or_else(|_| json!({ "raw": payload_text }));
    if !status.is_success() {
        return Err(format!("Gemini Code Assist HTTP {status}: {}", payload));
    }
    Ok(payload)
}

async fn initialize_gemini_code_assist_record(mut record: StoredCloudToken) -> StoredCloudToken {
    if record.mode != "gemini_google_oauth" || record.project_id.is_some() {
        return record;
    }
    let project_override = std::env::var("GOOGLE_CLOUD_PROJECT")
        .ok()
        .or_else(|| std::env::var("GOOGLE_CLOUD_PROJECT_ID").ok())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let project_override_ref = project_override.as_deref();

    let Ok(client) = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(HTTP_CONNECT_TIMEOUT_SECS))
        .timeout(Duration::from_secs(HTTP_SHORT_TIMEOUT_SECS))
        .build()
    else {
        record.onboarded = Some(false);
        record.code_assist_message =
            Some("Could not create Gemini Code Assist client.".to_string());
        return record;
    };

    match post_gemini_code_assist_json(
        &client,
        GEMINI_CODE_ASSIST_LOAD_ENDPOINT,
        &record.access_token,
        gemini_code_assist_load_body(project_override_ref),
    )
    .await
    {
        Ok(payload) => {
            record.project_id =
                extract_gemini_code_assist_project(&payload).or_else(|| project_override.clone());
            record.tier = extract_gemini_code_assist_tier(&payload);
            if record.project_id.is_some() {
                record.onboarded = Some(true);
                record.code_assist_message = Some("Gemini Code Assist project loaded.".to_string());
                return record;
            }
            if record.code_assist_message.is_none() {
                record.code_assist_message =
                    extract_gemini_code_assist_ineligible_message(&payload);
            }
            let Some(tier_id) = extract_gemini_code_assist_onboard_tier(&payload) else {
                record.onboarded = Some(false);
                record.code_assist_message =
                    Some(record.code_assist_message.unwrap_or_else(|| {
                        "Gemini Code Assist requires GOOGLE_CLOUD_PROJECT for this account."
                            .to_string()
                    }));
                return record;
            };

            match post_gemini_code_assist_json(
                &client,
                GEMINI_CODE_ASSIST_ONBOARD_ENDPOINT,
                &record.access_token,
                gemini_code_assist_onboard_body(&tier_id, project_override_ref),
            )
            .await
            {
                Ok(mut payload) => {
                    if !payload.get("done").and_then(Value::as_bool).unwrap_or(true) {
                        if let Some(name) = payload.get("name").and_then(Value::as_str) {
                            if let Ok(polled_payload) = poll_gemini_code_assist_operation(
                                &client,
                                &record.access_token,
                                name,
                            )
                            .await
                            {
                                payload = polled_payload;
                            }
                        }
                    }
                    record.project_id = extract_gemini_code_assist_project(&payload)
                        .or_else(|| project_override.clone());
                    record.tier = Some(tier_id);
                    record.onboarded = Some(record.project_id.is_some());
                    record.code_assist_message = Some(if record.project_id.is_some() {
                        "Gemini Code Assist onboarding completed.".to_string()
                    } else {
                        "Gemini Code Assist onboarding did not return a project.".to_string()
                    });
                }
                Err(err) => {
                    record.onboarded = Some(false);
                    record.code_assist_message = Some(err);
                }
            }
        }
        Err(err) => {
            record.onboarded = Some(false);
            record.code_assist_message = Some(err);
        }
    }
    record
}

fn classify_gemini_code_assist_error(status: reqwest::StatusCode, body: &str) -> String {
    let body_excerpt = body.chars().take(500).collect::<String>();
    if body.contains("SERVICE_DISABLED")
        || body.contains("Cloud Code Private API has not been used")
    {
        return format!(
            "Gemini Code Assist 请求使用的 Google Cloud Project 未启用 Cloud Code Private API。请在 Google Cloud Console 启用 cloudcode-pa.googleapis.com，或清除 GOOGLE_CLOUD_PROJECT / GOOGLE_CLOUD_PROJECT_ID 后重新登录让 Code Assist 使用可用项目；也可以改用 Gemini API Key。原始响应: {}",
            body_excerpt
        );
    }
    if body.contains("ACCESS_TOKEN_SCOPE_INSUFFICIENT") {
        return format!(
            "Gemini Code Assist 登录 token 缺少 cloud-platform 授权范围。请退出后重新登录 Gemini Google 账号；也可以改用 Gemini API Key。原始响应: {}",
            body_excerpt
        );
    }
    if body.contains("PERMISSION_DENIED") || status.as_u16() == 403 {
        return format!(
            "Gemini Code Assist 登录通道未获得可用项目或权限。请确认账号已完成 Gemini Code Assist onboarding，或设置可用的 GOOGLE_CLOUD_PROJECT；也可以改用 Gemini API Key。原始响应: {}",
            body_excerpt
        );
    }
    if status.is_server_error() {
        return format!(
            "Gemini Code Assist 后端返回 {}。这通常是账号/项目 provisioning 或预览模型波动；请尝试 gemini-2.5-pro/flash，或改用 Gemini API Key。原始响应: {}",
            status,
            body_excerpt
        );
    }
    format!("HTTP {}: {}", status, body_excerpt)
}

async fn exchange_cloud_oauth_code(
    pending: &PendingCloudAuth,
    code: &str,
) -> Result<StoredCloudToken, String> {
    let token_ref = pending
        .server_id
        .clone()
        .unwrap_or_else(|| pending.session_id.clone());
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(HTTP_CONNECT_TIMEOUT_SECS))
        .timeout(Duration::from_secs(HTTP_SHORT_TIMEOUT_SECS))
        .build()
        .map_err(|e| format!("创建 OAuth 客户端失败: {e}"))?;

    let (token_url, mut form): (String, Vec<(&str, String)>) =
        if pending.mode == "gemini_google_oauth" {
            (
                "https://oauth2.googleapis.com/token".to_string(),
                vec![
                    ("grant_type", "authorization_code".to_string()),
                    ("code", code.to_string()),
                    ("redirect_uri", pending.redirect_uri.clone()),
                    ("client_id", GEMINI_OAUTH_CLIENT_ID.to_string()),
                    ("client_secret", GEMINI_OAUTH_CLIENT_SECRET.to_string()),
                    ("code_verifier", pending.verifier.clone()),
                ],
            )
        } else {
            (
                format!("{OPENAI_OAUTH_ISSUER}/oauth/token"),
                vec![
                    ("grant_type", "authorization_code".to_string()),
                    ("code", code.to_string()),
                    ("redirect_uri", pending.redirect_uri.clone()),
                    ("client_id", OPENAI_OAUTH_CLIENT_ID.to_string()),
                    ("code_verifier", pending.verifier.clone()),
                ],
            )
        };

    let response = client
        .post(&token_url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .form(&form)
        .send()
        .await
        .map_err(|e| format!("OAuth token exchange failed: {e}"))?;
    let status = response.status();
    let payload_text = response
        .text()
        .await
        .map_err(|e| format!("读取 OAuth token 响应失败: {e}"))?;
    let payload = serde_json::from_str::<Value>(&payload_text)
        .map_err(|e| format!("解析 OAuth token 响应失败: {e}"))?;
    if !status.is_success() {
        return Err(format!(
            "OAuth token exchange failed: HTTP {status}: {}",
            payload
        ));
    }

    let access_token = payload
        .get("access_token")
        .and_then(Value::as_str)
        .ok_or_else(|| "OAuth token 响应缺少 access_token".to_string())?
        .to_string();
    let refresh_token = payload
        .get("refresh_token")
        .and_then(Value::as_str)
        .map(str::to_string);
    let id_token = payload
        .get("id_token")
        .and_then(Value::as_str)
        .map(str::to_string);
    let expires_in = payload
        .get("expires_in")
        .and_then(Value::as_u64)
        .unwrap_or(3600);
    let expires_at = now_millis().saturating_add(expires_in.saturating_mul(1000));

    let mut account_id = None;
    let mut email = None;
    if pending.mode == "openai_chatgpt_oauth" {
        if let Some(claims) = id_token.as_deref().and_then(parse_jwt_claims) {
            account_id = extract_openai_account_id(&claims);
            email = extract_claim_string(&claims, "email");
        }
        if account_id.is_none() {
            if let Some(claims) = parse_jwt_claims(&access_token) {
                account_id = extract_openai_account_id(&claims);
                if email.is_none() {
                    email = extract_claim_string(&claims, "email");
                }
            }
        }
    } else {
        if let Some(claims) = id_token.as_deref().and_then(parse_jwt_claims) {
            account_id = extract_claim_string(&claims, "sub");
            email = extract_claim_string(&claims, "email");
        }
        let (userinfo_id, userinfo_email) = fetch_gemini_userinfo(&access_token).await;
        if account_id.is_none() {
            account_id = userinfo_id;
        }
        if email.is_none() {
            email = userinfo_email;
        }
    }

    form.clear();
    Ok(StoredCloudToken {
        provider: pending.provider.clone(),
        mode: pending.mode.clone(),
        token_ref,
        access_token,
        refresh_token,
        id_token,
        expires_at,
        account_id,
        email,
        project_id: None,
        tier: None,
        onboarded: None,
        code_assist_message: None,
        storage: "file".to_string(),
        message: None,
    })
}

async fn refresh_stored_cloud_token(
    app: &AppHandle,
    token_ref: &str,
    force: bool,
) -> Result<StoredCloudToken, String> {
    let mut store = load_cloud_auth_store(app)?;
    let stored_record = store
        .records
        .get(token_ref)
        .cloned()
        .ok_or_else(|| "未找到云端登录 token，请重新登录。".to_string())?;
    let mut record = record_with_loaded_secrets(&stored_record)?;
    if !force && record.expires_at > now_millis().saturating_add(CLOUD_AUTH_REFRESH_SKEW_MS) {
        return Ok(record);
    }
    let refresh_token = record
        .refresh_token
        .clone()
        .ok_or_else(|| "当前登录没有 refresh token，请重新登录。".to_string())?;

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(HTTP_CONNECT_TIMEOUT_SECS))
        .timeout(Duration::from_secs(HTTP_SHORT_TIMEOUT_SECS))
        .build()
        .map_err(|e| format!("创建 OAuth 刷新客户端失败: {e}"))?;

    let (token_url, form): (String, Vec<(&str, String)>) = if record.mode == "gemini_google_oauth" {
        (
            "https://oauth2.googleapis.com/token".to_string(),
            vec![
                ("grant_type", "refresh_token".to_string()),
                ("refresh_token", refresh_token),
                ("client_id", GEMINI_OAUTH_CLIENT_ID.to_string()),
                ("client_secret", GEMINI_OAUTH_CLIENT_SECRET.to_string()),
            ],
        )
    } else {
        (
            format!("{OPENAI_OAUTH_ISSUER}/oauth/token"),
            vec![
                ("grant_type", "refresh_token".to_string()),
                ("refresh_token", refresh_token),
                ("client_id", OPENAI_OAUTH_CLIENT_ID.to_string()),
            ],
        )
    };

    let response = client
        .post(&token_url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .form(&form)
        .send()
        .await
        .map_err(|e| format!("OAuth token refresh failed: {e}"))?;
    let status = response.status();
    let payload_text = response
        .text()
        .await
        .map_err(|e| format!("读取 OAuth 刷新响应失败: {e}"))?;
    let payload = serde_json::from_str::<Value>(&payload_text)
        .map_err(|e| format!("解析 OAuth 刷新响应失败: {e}"))?;
    if !status.is_success() {
        return Err(format!(
            "OAuth token refresh failed: HTTP {status}: {}",
            payload
        ));
    }

    if let Some(access_token) = payload.get("access_token").and_then(Value::as_str) {
        record.access_token = access_token.to_string();
    }
    if let Some(refresh_token) = payload.get("refresh_token").and_then(Value::as_str) {
        record.refresh_token = Some(refresh_token.to_string());
    }
    if let Some(id_token) = payload.get("id_token").and_then(Value::as_str) {
        record.id_token = Some(id_token.to_string());
    }
    let expires_in = payload
        .get("expires_in")
        .and_then(Value::as_u64)
        .unwrap_or(3600);
    record.expires_at = now_millis().saturating_add(expires_in.saturating_mul(1000));

    if record.mode == "openai_chatgpt_oauth" {
        if let Some(claims) = record.id_token.as_deref().and_then(parse_jwt_claims) {
            record.account_id = extract_openai_account_id(&claims).or(record.account_id);
            record.email = extract_claim_string(&claims, "email").or(record.email);
        }
    }

    let mut persisted = record.clone();
    if stored_record.storage == "keychain" {
        save_cloud_token_to_keychain(token_ref, &cloud_token_secrets(&record))?;
        clear_record_secrets_for_keychain(&mut persisted);
        persisted.storage = "keychain".to_string();
        persisted.message = Some("Stored in the operating system keychain.".to_string());
    }
    store.records.insert(token_ref.to_string(), persisted);
    save_cloud_auth_store(app, &store)?;
    Ok(record)
}

async fn valid_cloud_oauth_token(
    app: &AppHandle,
    token_ref: &str,
) -> Result<StoredCloudToken, String> {
    refresh_stored_cloud_token(app, token_ref, false).await
}

#[tauri::command]
async fn cloud_auth_begin(
    app: AppHandle,
    provider: String,
    mode: String,
    server_id: Option<String>,
) -> Result<CloudAuthBeginResult, String> {
    let mode = normalize_cloud_auth_mode(&mode).to_string();
    if mode == "api_key" {
        return Err("API Key 模式不需要浏览器登录。".to_string());
    }
    let provider = normalize_cloud_auth_provider(&provider, &mode);
    let (listener, port) = bind_oauth_listener(&mode)?;
    let callback_path = if mode == "gemini_google_oauth" {
        "/oauth2callback"
    } else {
        "/auth/callback"
    };
    let host = if mode == "openai_chatgpt_oauth" {
        "localhost"
    } else {
        "127.0.0.1"
    };
    let redirect_uri = format!("http://{host}:{port}{callback_path}");
    let verifier = random_pkce_verifier();
    let challenge = pkce_challenge(&verifier);
    let state = random_urlsafe_bytes(32);
    let auth_url = if mode == "gemini_google_oauth" {
        build_gemini_oauth_url(&redirect_uri, &challenge, &state)?
    } else {
        build_openai_oauth_url(&redirect_uri, &challenge, &state)?
    };
    let session_id = format!("cloud-auth-{}", random_urlsafe_bytes(18));
    let callback = Arc::new(Mutex::new(PendingCloudAuthCallback::default()));
    spawn_oauth_callback_listener(listener, callback_path.to_string(), state, callback.clone());

    let pending = PendingCloudAuth {
        session_id: session_id.clone(),
        provider: provider.clone(),
        mode: mode.clone(),
        server_id,
        verifier,
        redirect_uri: redirect_uri.clone(),
        started_at_ms: now_millis(),
        callback,
    };
    {
        let mut pending_map = cloud_auth_pending()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        pending_map.insert(session_id.clone(), pending);
    }

    let browser_opened = match app.opener().open_url(auth_url.clone(), None::<&str>) {
        Ok(_) => true,
        Err(err) => {
            record_debug_log(
                &app,
                "warn",
                "cloud_auth",
                format!("open_browser_failed mode={} err={}", mode, err),
            );
            false
        }
    };

    Ok(CloudAuthBeginResult {
        session_id,
        provider,
        mode,
        auth_url,
        redirect_uri,
        expires_at: now_millis() + 5 * 60 * 1000,
        browser_opened,
    })
}

#[tauri::command]
async fn cloud_auth_finish(
    app: AppHandle,
    session_id: String,
    server_id: Option<String>,
) -> Result<CloudAuthPublicStatus, String> {
    let pending = {
        let pending_map = cloud_auth_pending()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        pending_map.get(&session_id).cloned()
    }
    .ok_or_else(|| "登录会话不存在或已结束，请重新开始登录。".to_string())?;

    let callback_state = pending
        .callback
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();

    if let Some(error) = callback_state.error {
        let mut pending_map = cloud_auth_pending()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        pending_map.remove(&session_id);
        return Ok(CloudAuthPublicStatus {
            mode: pending.mode,
            status: "error".to_string(),
            token_ref: None,
            account_id: None,
            email: None,
            expires_at: None,
            storage: None,
            message: Some(error),
            project_id: None,
            tier: None,
            onboarded: None,
            code_assist_message: None,
        });
    }

    let Some(code) = callback_state.code else {
        return Ok(pending_cloud_auth_status(&pending));
    };

    let mut pending_for_exchange = pending.clone();
    if pending_for_exchange.server_id.is_none() {
        pending_for_exchange.server_id = server_id;
    }
    let record = exchange_cloud_oauth_code(&pending_for_exchange, &code).await?;
    let record = initialize_gemini_code_assist_record(record).await;
    let record = store_cloud_auth_record(&app, &record)?;

    {
        let mut pending_map = cloud_auth_pending()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        pending_map.remove(&session_id);
    }

    Ok(cloud_auth_status_from_record(&record))
}

#[tauri::command]
fn cloud_auth_status(app: AppHandle, server_id: String) -> Result<CloudAuthPublicStatus, String> {
    let store = load_cloud_auth_store(&app)?;
    let Some(record) = store.records.get(&server_id) else {
        return Ok(disconnected_cloud_auth_status("api_key", None));
    };
    Ok(cloud_auth_status_from_record(record))
}

#[tauri::command]
fn cloud_auth_logout(app: AppHandle, server_id: String) -> Result<CloudAuthPublicStatus, String> {
    let mut store = load_cloud_auth_store(&app)?;
    let removed = store.records.remove(&server_id);
    let keychain_error = removed
        .as_ref()
        .filter(|record| record.storage == "keychain")
        .and_then(|_| delete_cloud_token_from_keychain(&server_id).err());
    save_cloud_auth_store(&app, &store)?;
    Ok(disconnected_cloud_auth_status(
        removed
            .as_ref()
            .map(|record| record.mode.as_str())
            .unwrap_or("api_key"),
        Some(keychain_error.unwrap_or_else(|| "Logged out.".to_string())),
    ))
}

async fn prepare_cloud_auth_request(
    app: &AppHandle,
    url: String,
    headers: Option<HashMap<String, String>>,
    auth_mode: Option<String>,
    token_ref: Option<String>,
) -> Result<(String, HashMap<String, String>, Option<String>), String> {
    let mode = auth_mode
        .as_deref()
        .map(normalize_cloud_auth_mode)
        .unwrap_or("api_key");
    let mut next_url = url;
    let mut next_headers = headers.unwrap_or_default();
    let mut next_body: Option<String> = None;
    if mode == "api_key" {
        return Ok((next_url, next_headers, next_body));
    }

    let token_ref = token_ref
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "当前云端配置缺少 OAuth token 引用，请重新登录。".to_string())?;
    let token = valid_cloud_oauth_token(app, &token_ref).await?;

    if mode == "openai_chatgpt_oauth" {
        next_headers.retain(|key, _| {
            let key = key.to_ascii_lowercase();
            key != "authorization" && key != "x-api-key"
        });
        next_headers.insert(
            "Authorization".to_string(),
            format!("Bearer {}", token.access_token),
        );
        if let Some(account_id) = token
            .account_id
            .as_ref()
            .filter(|value| !value.trim().is_empty())
        {
            next_headers.insert("ChatGPT-Account-Id".to_string(), account_id.clone());
        }
        if next_url.contains("/v1/responses")
            || next_url.contains("/responses")
            || next_url.contains("/v1/chat/completions")
            || next_url.contains("/chat/completions")
        {
            next_url = OPENAI_CHATGPT_CODEX_ENDPOINT.to_string();
        }
        next_headers.insert("originator".to_string(), "main".to_string());
        next_headers.insert("session_id".to_string(), token_ref.clone());
        next_headers.insert("version".to_string(), env!("CARGO_PKG_VERSION").to_string());
        next_headers.insert("OpenAI-Beta".to_string(), "responses=v1".to_string());
        next_headers.insert("Accept".to_string(), "text/event-stream".to_string());
        next_headers.insert(
            "User-Agent".to_string(),
            format!(
                "MAIN/{} ({} {}; {})",
                env!("CARGO_PKG_VERSION"),
                std::env::consts::OS,
                std::env::consts::ARCH,
                token_ref
            ),
        );
    } else if mode == "gemini_google_oauth" {
        let mut token = token;
        let is_native_gemini = next_url.contains("generativelanguage.googleapis.com")
            || !next_url.contains("cloudcode-pa.googleapis.com");
        if !is_native_gemini
            && token.project_id.is_none()
            && std::env::var("GOOGLE_CLOUD_PROJECT").ok().is_none()
            && std::env::var("GOOGLE_CLOUD_PROJECT_ID").ok().is_none()
        {
            token = initialize_gemini_code_assist_record(token).await;
            let mut store = load_cloud_auth_store(app)?;
            if let Some(stored) = store.records.get_mut(&token_ref) {
                stored.project_id = token.project_id.clone();
                stored.tier = token.tier.clone();
                stored.onboarded = token.onboarded;
                stored.code_assist_message = token.code_assist_message.clone();
                save_cloud_auth_store(app, &store)?;
            }
        }
        next_headers.retain(|key, _| {
            let key = key.to_ascii_lowercase();
            key != "authorization" && key != "x-goog-api-key" && key != "x-goog-user-project"
        });
        next_headers.insert(
            "Authorization".to_string(),
            format!("Bearer {}", token.access_token),
        );
        if is_native_gemini {
            // Keep the original standard/native Gemini URL and pass the request body unchanged.
        } else {
            next_url = GEMINI_CODE_ASSIST_ENDPOINT.to_string();
            let project_id = std::env::var("GOOGLE_CLOUD_PROJECT")
                .ok()
                .or_else(|| std::env::var("GOOGLE_CLOUD_PROJECT_ID").ok())
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .or_else(|| token.project_id.clone());
            if let Some(project_id) = project_id {
                next_body = Some(project_id);
            }
        }
    }

    Ok((next_url, next_headers, next_body))
}

// endregion

/// Proxy an HTTP request through the Rust backend (bypasses WebView CORS).
/// Each request owns an independent cancellation slot. A foreground Turn must
/// never abort an unrelated request that belongs to another Session or Run.
struct ProxyRequestContext {
    generation: u64,
    cancel_flag: Arc<std::sync::atomic::AtomicBool>,
    abort_handle: Option<futures_util::future::AbortHandle>,
    settled: bool,
}

const EARLY_CANCELLED_PROXY_REQUEST_LIMIT: usize = 1_024;

#[derive(Default)]
struct ProxyRequestRegistry {
    active: HashMap<String, ProxyRequestContext>,
    early_cancelled: std::collections::VecDeque<String>,
    next_generation: u64,
}

impl ProxyRequestRegistry {
    fn take_early_cancel(&mut self, request_id: &str) -> bool {
        let Some(index) = self
            .early_cancelled
            .iter()
            .position(|candidate| candidate == request_id)
        else {
            return false;
        };
        self.early_cancelled.remove(index);
        true
    }

    fn remember_early_cancel(&mut self, request_id: String) {
        if self
            .early_cancelled
            .iter()
            .any(|candidate| candidate == &request_id)
        {
            return;
        }
        if self.early_cancelled.len() >= EARLY_CANCELLED_PROXY_REQUEST_LIMIT {
            self.early_cancelled.pop_front();
        }
        self.early_cancelled.push_back(request_id);
    }

    fn allocate_generation(&mut self) -> u64 {
        self.next_generation = self.next_generation.wrapping_add(1);
        if self.next_generation == 0 {
            self.next_generation = 1;
        }
        self.next_generation
    }
}

static PROXY_REQUEST_REGISTRY: OnceLock<Mutex<ProxyRequestRegistry>> = OnceLock::new();

fn get_proxy_request_registry() -> &'static Mutex<ProxyRequestRegistry> {
    PROXY_REQUEST_REGISTRY.get_or_init(|| Mutex::new(ProxyRequestRegistry::default()))
}

pub(crate) fn normalize_proxy_request_id(request_id: Option<String>) -> String {
    request_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            format!(
                "proxy-legacy-{}-{}",
                now_millis(),
                rand::thread_rng()
                    .sample_iter(&Alphanumeric)
                    .take(8)
                    .map(char::from)
                    .collect::<String>()
            )
        })
}

pub(crate) struct ProxyRequestLease {
    request_id: String,
    generation: u64,
    cancel_flag: Arc<std::sync::atomic::AtomicBool>,
}

impl ProxyRequestLease {
    pub(crate) fn acquire(request_id: String) -> Result<Self, String> {
        let mut registry = get_proxy_request_registry()
            .lock()
            .map_err(|_| "代理请求注册表锁已损坏".to_string())?;
        if registry.active.contains_key(&request_id) {
            return Err(format!(
                "DUPLICATE_PROXY_REQUEST_ID: request_id `{request_id}` 已在执行"
            ));
        }
        let was_cancelled_early = registry.take_early_cancel(&request_id);
        let generation = registry.allocate_generation();
        let cancel_flag = Arc::new(std::sync::atomic::AtomicBool::new(was_cancelled_early));
        registry.active.insert(
            request_id.clone(),
            ProxyRequestContext {
                generation,
                cancel_flag: cancel_flag.clone(),
                abort_handle: None,
                settled: false,
            },
        );
        Ok(Self {
            request_id,
            generation,
            cancel_flag,
        })
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        get_proxy_request_registry()
            .lock()
            .ok()
            .and_then(|registry| {
                registry.active.get(&self.request_id).and_then(|context| {
                    (context.generation == self.generation).then(|| {
                        context
                            .cancel_flag
                            .load(std::sync::atomic::Ordering::Acquire)
                    })
                })
            })
            .unwrap_or(true)
    }

    pub(crate) fn set_abort_handle(&self, handle: Option<futures_util::future::AbortHandle>) {
        let Ok(mut registry) = get_proxy_request_registry().lock() else {
            if let Some(handle) = handle {
                handle.abort();
            }
            return;
        };
        let Some(context) = registry.active.get_mut(&self.request_id) else {
            if let Some(handle) = handle {
                handle.abort();
            }
            return;
        };
        if context.generation != self.generation || context.settled {
            if let Some(handle) = handle {
                handle.abort();
            }
            return;
        }
        if let Some(handle) = handle {
            if context
                .cancel_flag
                .load(std::sync::atomic::Ordering::Acquire)
            {
                handle.abort();
            } else {
                context.abort_handle = Some(handle);
            }
        } else {
            context.abort_handle = None;
        }
    }

    pub(crate) fn try_settle_success(&self) -> bool {
        let Ok(mut registry) = get_proxy_request_registry().lock() else {
            return false;
        };
        let Some(context) = registry.active.get_mut(&self.request_id) else {
            return false;
        };
        if context.generation != self.generation
            || context.settled
            || context
                .cancel_flag
                .load(std::sync::atomic::Ordering::Acquire)
        {
            return false;
        }
        context.settled = true;
        context.abort_handle = None;
        true
    }
}

impl Drop for ProxyRequestLease {
    fn drop(&mut self) {
        if let Ok(mut registry) = get_proxy_request_registry().lock() {
            if registry
                .active
                .get(&self.request_id)
                .map(|context| context.generation == self.generation)
                .unwrap_or(false)
            {
                registry.active.remove(&self.request_id);
            }
        }
    }
}

async fn read_http_response_body_limited(
    response: reqwest::Response,
    limit: usize,
) -> Result<CapturedPipe, reqwest::Error> {
    use futures_util::StreamExt;

    let mut stream = response.bytes_stream();
    let mut bytes = Vec::with_capacity(limit.min(8 * 1024));
    let mut truncated = false;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk?;
        let remaining = limit.saturating_sub(bytes.len());
        if chunk.len() > remaining {
            bytes.extend_from_slice(&chunk[..remaining]);
            truncated = true;
            break;
        }
        bytes.extend_from_slice(&chunk);
        if bytes.len() == limit {
            // Read at most one more chunk to distinguish an exact-limit body
            // from a larger one; the captured allocation never grows further.
            if let Some(next_chunk) = stream.next().await {
                let next_chunk = next_chunk?;
                truncated = !next_chunk.is_empty();
            }
            break;
        }
    }

    Ok(CapturedPipe {
        text: String::from_utf8_lossy(&bytes).to_string(),
        truncated,
    })
}

fn render_limited_http_body(body: CapturedPipe) -> String {
    if body.truncated {
        format!("{} [body truncated]", body.text)
    } else {
        body.text
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ProxyPhaseError<E> {
    Aborted,
    TimedOut,
    Inner(E),
}

#[derive(Clone, Copy)]
enum GuardedRequestLease<'a> {
    Proxy(&'a ProxyRequestLease),
    Stream(&'a ChatStreamLease),
}

impl GuardedRequestLease<'_> {
    fn is_cancelled(self) -> bool {
        match self {
            Self::Proxy(lease) => lease.is_cancelled(),
            Self::Stream(lease) => lease.is_cancelled(),
        }
    }

    fn set_abort_handle(self, handle: Option<futures_util::future::AbortHandle>) {
        match self {
            Self::Proxy(lease) => lease.set_abort_handle(handle),
            Self::Stream(lease) => lease.set_abort_handle(handle),
        }
    }
}

async fn await_guarded_abortable_phase<F, T, E>(
    request_lease: GuardedRequestLease<'_>,
    timeout: Duration,
    future: F,
) -> Result<T, ProxyPhaseError<E>>
where
    F: std::future::Future<Output = Result<T, E>>,
{
    if request_lease.is_cancelled() {
        return Err(ProxyPhaseError::Aborted);
    }

    let (abort_handle, abort_registration) = futures_util::future::AbortHandle::new_pair();
    request_lease.set_abort_handle(Some(abort_handle));
    let result = tokio::time::timeout(
        timeout,
        futures_util::future::Abortable::new(future, abort_registration),
    )
    .await;
    request_lease.set_abort_handle(None);

    if request_lease.is_cancelled() {
        return Err(ProxyPhaseError::Aborted);
    }
    match result {
        Err(_) => Err(ProxyPhaseError::TimedOut),
        Ok(Err(_)) => Err(ProxyPhaseError::Aborted),
        Ok(Ok(Err(error))) => Err(ProxyPhaseError::Inner(error)),
        Ok(Ok(Ok(value))) => Ok(value),
    }
}

pub(crate) async fn await_proxy_abortable_phase<F, T, E>(
    request_lease: &ProxyRequestLease,
    timeout: Duration,
    future: F,
) -> Result<T, ProxyPhaseError<E>>
where
    F: std::future::Future<Output = Result<T, E>>,
{
    await_guarded_abortable_phase(GuardedRequestLease::Proxy(request_lease), timeout, future).await
}

const PROXY_MAX_REDIRECT_HOPS: usize = 8;

struct ResolvedProxyNetworkTarget {
    target: AuthorizedNetworkTarget,
    addresses: Vec<SocketAddr>,
}

fn proxy_network_grant(
    url: &str,
    headers: &HashMap<String, String>,
    user_configured_endpoint: bool,
) -> Result<NetworkGrant, String> {
    let allow_authorization = headers
        .keys()
        .any(|name| is_sensitive_cross_origin_header(name));
    let grant = if user_configured_endpoint && is_explicit_local_network_url(url) {
        NetworkGrant::for_explicit_local_origin(url, allow_authorization)
    } else if user_configured_endpoint {
        NetworkGrant::for_user_configured_public_origin(url, allow_authorization)
    } else {
        NetworkGrant::from_urls([url], allow_authorization)
    };
    grant.map_err(|error| format!("NETWORK_GUARD_DENIED: {error}"))
}

async fn resolve_authorized_proxy_target(
    target: AuthorizedNetworkTarget,
    request_lease: Option<GuardedRequestLease<'_>>,
) -> Result<ResolvedProxyNetworkTarget, String> {
    let host = target
        .url
        .host_str()
        .ok_or_else(|| "NETWORK_GUARD_DENIED: network URL has no host".to_string())?
        .to_string();
    let port = target
        .url
        .port_or_known_default()
        .ok_or_else(|| "NETWORK_GUARD_DENIED: network URL has no effective port".to_string())?;
    let lookup_host = host.clone();
    let lookup = async move {
        tauri::async_runtime::spawn_blocking(move || {
            (lookup_host.as_str(), port)
                .to_socket_addrs()
                .map(|addresses| addresses.collect::<Vec<_>>())
                .map_err(|error| format!("DNS 解析失败: {error}"))
        })
        .await
        .map_err(|error| format!("DNS 解析任务失败: {error}"))?
    };
    let timeout = Duration::from_secs(HTTP_CONNECT_TIMEOUT_SECS);
    let mut addresses = if let Some(request_lease) = request_lease {
        match await_guarded_abortable_phase(request_lease, timeout, lookup).await {
            Ok(addresses) => addresses,
            Err(ProxyPhaseError::Aborted) => return Err("Aborted".to_string()),
            Err(ProxyPhaseError::TimedOut) => {
                return Err(format!("DNS 解析超过 {} 秒", HTTP_CONNECT_TIMEOUT_SECS))
            }
            Err(ProxyPhaseError::Inner(error)) => return Err(error),
        }
    } else {
        tokio::time::timeout(timeout, lookup)
            .await
            .map_err(|_| format!("DNS 解析超过 {} 秒", HTTP_CONNECT_TIMEOUT_SECS))??
    };
    addresses.sort_unstable();
    addresses.dedup();
    let resolved_ips = addresses.iter().map(SocketAddr::ip).collect::<Vec<_>>();
    target
        .validate_resolved_addresses(&resolved_ips)
        .map_err(|error| format!("NETWORK_GUARD_DENIED: {error}"))?;

    Ok(ResolvedProxyNetworkTarget { target, addresses })
}

async fn resolve_proxy_target(
    grant: &NetworkGrant,
    url: &str,
    request_lease: Option<GuardedRequestLease<'_>>,
) -> Result<ResolvedProxyNetworkTarget, String> {
    let target = grant
        .authorize_url(url)
        .map_err(|error| format!("NETWORK_GUARD_DENIED: {error}"))?;
    resolve_authorized_proxy_target(target, request_lease).await
}

fn is_followable_proxy_redirect(status: reqwest::StatusCode) -> bool {
    matches!(
        status,
        reqwest::StatusCode::MOVED_PERMANENTLY
            | reqwest::StatusCode::FOUND
            | reqwest::StatusCode::SEE_OTHER
            | reqwest::StatusCode::TEMPORARY_REDIRECT
            | reqwest::StatusCode::PERMANENT_REDIRECT
    )
}

fn is_sensitive_cross_origin_header(name: &str) -> bool {
    let normalized = name.trim().to_ascii_lowercase();
    matches!(
        normalized.as_str(),
        "authorization"
            | "proxy-authorization"
            | "cookie"
            | "cookie2"
            | "api-key"
            | "x-api-key"
            | "x-goog-api-key"
            | "x-goog-user-project"
            | "chatgpt-account-id"
            | "openai-organization"
            | "openai-project"
            | "x-csrf-token"
            | "x-xsrf-token"
            | "x-subscription-token"
    ) || normalized.ends_with("-api-key")
        || normalized.contains("access-token")
        || normalized.contains("auth-token")
        || normalized.contains("security-token")
        || normalized.contains("secret")
}

fn is_forbidden_proxy_request_header(name: &str) -> bool {
    matches!(
        name.trim().to_ascii_lowercase().as_str(),
        // Request framing and routing belong to the trusted transport. A
        // caller-controlled value here can override the URL authority or
        // create an ambiguous HTTP message after reqwest attaches a body.
        "host"
            | "content-length"
            | "transfer-encoding"
            | "connection"
            | "proxy-connection"
            | "keep-alive"
            | "upgrade"
            | "te"
            | "trailer"
            | "expect"
    )
}

fn validate_proxy_request_headers(headers: &HashMap<String, String>) -> Result<(), String> {
    for (name, value) in headers {
        let normalized = name.trim();
        reqwest::header::HeaderName::from_bytes(normalized.as_bytes()).map_err(|error| {
            format!("NETWORK_GUARD_DENIED: invalid request header name `{name}`: {error}")
        })?;
        reqwest::header::HeaderValue::from_str(value).map_err(|error| {
            format!("NETWORK_GUARD_DENIED: invalid request header value for `{name}`: {error}")
        })?;
        if is_forbidden_proxy_request_header(normalized) {
            return Err(format!(
                "NETWORK_GUARD_DENIED: request header `{name}` is owned by the trusted transport"
            ));
        }
    }
    Ok(())
}

fn is_safe_cross_origin_proxy_header(name: &str) -> bool {
    matches!(
        name.trim().to_ascii_lowercase().as_str(),
        // Unknown custom headers may contain credentials even when their
        // names do not match today's provider-specific token conventions.
        "accept"
            | "accept-language"
            | "accept-charset"
            | "user-agent"
            | "range"
            | "cache-control"
            | "pragma"
            | "if-match"
            | "if-none-match"
            | "if-modified-since"
            | "if-unmodified-since"
            | "content-type"
    )
}

struct AuthorizedProxyRedirectHop {
    grant: NetworkGrant,
    target: AuthorizedNetworkTarget,
    forward_sensitive_headers: bool,
    cross_origin: bool,
}

fn authorize_proxy_redirect_hop(
    grant: &NetworkGrant,
    previous: &AuthorizedNetworkTarget,
    redirect_url: &str,
) -> Result<AuthorizedProxyRedirectHop, String> {
    match grant.authorize_redirect(previous, redirect_url) {
        Ok(redirect) => Ok(AuthorizedProxyRedirectHop {
            grant: grant.clone(),
            target: redirect.target,
            forward_sensitive_headers: redirect.forward_authorization,
            cross_origin: false,
        }),
        Err(NetworkGuardError::OriginNotGranted(_)) => {
            // A public redirect may establish a new exact-origin grant, but
            // it never inherits the local-endpoint exception or credentials.
            let public_grant = if grant.allows_proxy_virtual_dns() {
                NetworkGrant::for_user_configured_public_origin(redirect_url, false)
            } else {
                NetworkGrant::from_urls([redirect_url], false)
            }
            .map_err(|error| format!("NETWORK_GUARD_DENIED: redirect rejected: {error}"))?;
            let target = public_grant
                .authorize_url(redirect_url)
                .map_err(|error| format!("NETWORK_GUARD_DENIED: redirect rejected: {error}"))?;
            if previous.url.scheme() == "https" && target.url.scheme() != "https" {
                return Err(
                    "NETWORK_GUARD_DENIED: HTTPS redirect cannot downgrade to HTTP".to_string(),
                );
            }
            Ok(AuthorizedProxyRedirectHop {
                grant: public_grant,
                target,
                forward_sensitive_headers: false,
                cross_origin: true,
            })
        }
        Err(error) => Err(format!("NETWORK_GUARD_DENIED: redirect rejected: {error}")),
    }
}

#[allow(clippy::too_many_arguments)]
async fn send_guarded_proxy_request(
    url: &str,
    method: &str,
    headers: &HashMap<String, String>,
    body: Option<&str>,
    client_timeout: Option<Duration>,
    response_timeout: Duration,
    http1_only: bool,
    default_json_content_type: bool,
    identity_encoding: bool,
    user_configured_endpoint: bool,
    request_lease: Option<GuardedRequestLease<'_>>,
    url_scope: Option<&(dyn Fn(&url::Url) -> bool + Sync)>,
) -> Result<reqwest::Response, String> {
    validate_proxy_request_headers(headers)?;
    if let Some(allows_url) = url_scope {
        let initial_url = url::Url::parse(url).map_err(|error| error.to_string())?;
        if !allows_url(&initial_url) {
            return Err("NETWORK_GUARD_DENIED: URL outside the granted documentation scope".into());
        }
    }
    let mut grant = proxy_network_grant(url, headers, user_configured_endpoint)?;
    let mut resolved = resolve_proxy_target(&grant, url, request_lease).await?;
    let mut current_method = method.to_uppercase();
    let mut current_body = body.map(str::to_string);
    let mut forward_sensitive_headers = true;

    for redirect_hops in 0..=PROXY_MAX_REDIRECT_HOPS {
        let host = resolved
            .target
            .url
            .host_str()
            .ok_or_else(|| "NETWORK_GUARD_DENIED: network URL has no host".to_string())?;
        let mut client_builder = reqwest::Client::builder()
            .read_timeout(Duration::from_secs(STREAM_READ_TIMEOUT_SECS))
            .connect_timeout(Duration::from_secs(HTTP_CONNECT_TIMEOUT_SECS))
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .resolve_to_addrs(host, &resolved.addresses);
        if let Some(client_timeout) = client_timeout {
            client_builder = client_builder.timeout(client_timeout);
        }
        if http1_only {
            client_builder = client_builder.http1_only();
        }
        let client = client_builder
            .build()
            .map_err(|error| format!("创建 HTTP 客户端失败: {error}"))?;
        let request_method = reqwest::Method::from_bytes(current_method.as_bytes())
            .map_err(|_| format!("Unsupported HTTP method: {current_method}"))?;
        let mut request = client.request(request_method, resolved.target.url.clone());

        if default_json_content_type && !has_header_case_insensitive(headers, "Content-Type") {
            request = request.header("Content-Type", "application/json");
        }
        if identity_encoding {
            request = request.header("Accept-Encoding", "identity");
        }
        for (key, value) in headers {
            if !forward_sensitive_headers && !is_safe_cross_origin_proxy_header(key) {
                continue;
            }
            if identity_encoding && key.eq_ignore_ascii_case("Accept-Encoding") {
                continue;
            }
            request = request.header(key.as_str(), value.as_str());
        }
        if let Some(body) = current_body.as_deref() {
            request = request.body(body.to_string());
        }

        let response = if let Some(request_lease) = request_lease {
            match await_guarded_abortable_phase(request_lease, response_timeout, request.send())
                .await
            {
                Ok(response) => response,
                Err(ProxyPhaseError::Aborted) => return Err("Aborted".to_string()),
                Err(ProxyPhaseError::TimedOut) => {
                    return Err(format!(
                        "HTTP_RESPONSE_TIMEOUT: HTTP 请求超过 {} 秒",
                        response_timeout.as_secs()
                    ))
                }
                Err(ProxyPhaseError::Inner(error)) => {
                    let transient =
                        user_configured_endpoint && (error.is_connect() || error.is_timeout());
                    let message = if transient {
                        format!("MODEL_NETWORK_TRANSIENT: {error}")
                    } else {
                        error.to_string()
                    };
                    return Err(message);
                }
            }
        } else {
            request
                .send()
                .await
                .map_err(|error| format!("请求失败: {error}"))?
        };

        let status = response.status();
        if !is_followable_proxy_redirect(status) {
            return Ok(response);
        }
        let Some(location) = response.headers().get(reqwest::header::LOCATION) else {
            return Ok(response);
        };
        if redirect_hops == PROXY_MAX_REDIRECT_HOPS {
            return Err(format!(
                "NETWORK_GUARD_DENIED: redirect exceeded {} hops",
                PROXY_MAX_REDIRECT_HOPS
            ));
        }
        let location = location
            .to_str()
            .map_err(|_| "NETWORK_GUARD_DENIED: redirect Location is not valid text".to_string())?;
        let redirect_url = resolved
            .target
            .url
            .join(location)
            .map_err(|error| format!("NETWORK_GUARD_DENIED: invalid redirect URL: {error}"))?;
        if url_scope.is_some_and(|allows_url| !allows_url(&redirect_url)) {
            return Err("NETWORK_GUARD_DENIED: redirect outside the granted documentation scope".into());
        }
        let redirect =
            authorize_proxy_redirect_hop(&grant, &resolved.target, redirect_url.as_str())?;
        forward_sensitive_headers = redirect.forward_sensitive_headers;
        let rewrite_to_get = status == reqwest::StatusCode::SEE_OTHER
            || ((status == reqwest::StatusCode::MOVED_PERMANENTLY
                || status == reqwest::StatusCode::FOUND)
                && current_method == "POST");
        if redirect.cross_origin && current_body.is_some() && !rewrite_to_get {
            return Err(
                "NETWORK_GUARD_DENIED: cross-origin redirect cannot forward a request body"
                    .to_string(),
            );
        }
        if rewrite_to_get {
            current_method = "GET".to_string();
            current_body = None;
        }
        grant = redirect.grant;
        resolved = resolve_authorized_proxy_target(redirect.target, request_lease).await?;
    }

    unreachable!("redirect loop returns or advances within the configured bound")
}

pub(crate) async fn send_guarded_api_get_no_redirect(
    url: &str,
    headers: &HashMap<String, String>,
    grant: NetworkGrant,
    url_scope: &(dyn Fn(&url::Url) -> bool + Sync),
    timeout: Duration,
) -> Result<reqwest::Response, String> {
    validate_proxy_request_headers(headers)?;
    let initial_url = url::Url::parse(url)
        .map_err(|_| "NETWORK_GUARD_DENIED: invalid API URL".to_string())?;
    if !url_scope(&initial_url) {
        return Err("NETWORK_GUARD_DENIED: URL outside the granted search API scope".to_string());
    }
    let resolved = resolve_proxy_target(&grant, url, None).await?;
    let host = resolved
        .target
        .url
        .host_str()
        .ok_or_else(|| "NETWORK_GUARD_DENIED: network URL has no host".to_string())?;
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(HTTP_CONNECT_TIMEOUT_SECS))
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .resolve_to_addrs(host, &resolved.addresses)
        .build()
        .map_err(|_| "Failed to initialize HTTP client".to_string())?;
    let mut request = client.get(resolved.target.url.clone());
    for (key, value) in headers {
        request = request.header(key.as_str(), value.as_str());
    }
    let response = request
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                "HTTP_RESPONSE_TIMEOUT: request timed out".to_string()
            } else {
                "Network request failed".to_string()
            }
        })?;
    if response.status().is_redirection() {
        return Err("NETWORK_GUARD_DENIED: redirects are not allowed for search API endpoints".to_string());
    }
    Ok(response)
}

pub(crate) async fn send_guarded_public_get(
    url: &str,
    user_agent: &str,
    timeout_duration: Duration,
) -> Result<reqwest::Response, String> {
    send_guarded_public_get_scoped(url, user_agent, timeout_duration, None).await
}

pub(crate) async fn send_guarded_public_get_scoped(
    url: &str,
    user_agent: &str,
    timeout_duration: Duration,
    url_scope: Option<&(dyn Fn(&url::Url) -> bool + Sync)>,
) -> Result<reqwest::Response, String> {
    let headers = HashMap::from([
        ("User-Agent".to_string(), user_agent.to_string()),
        (
            "Accept".to_string(),
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8"
                .to_string(),
        ),
        (
            "Accept-Language".to_string(),
            "zh-CN,zh;q=0.9,en;q=0.8".to_string(),
        ),
    ]);
    send_guarded_proxy_request(
        url,
        "GET",
        &headers,
        None,
        Some(timeout_duration),
        timeout_duration,
        false,
        false,
        false,
        false,
        None,
        url_scope,
    )
    .await
}

async fn read_proxy_error_body(
    response: reqwest::Response,
    request_lease: &ProxyRequestLease,
) -> Result<String, String> {
    match await_proxy_abortable_phase(
        request_lease,
        Duration::from_secs(HTTP_SHORT_TIMEOUT_SECS),
        read_http_response_body_limited(response, HTTP_ERROR_BODY_LIMIT_BYTES),
    )
    .await
    {
        Err(ProxyPhaseError::Aborted) => Err("Aborted".to_string()),
        Err(ProxyPhaseError::TimedOut) => Err(format!(
            "HTTP_ERROR_BODY_TIMEOUT: 非成功响应体读取超过 {} 秒",
            HTTP_SHORT_TIMEOUT_SECS
        )),
        Err(ProxyPhaseError::Inner(error)) => Err(format!("读取错误响应失败: {error}")),
        Ok(body) => Ok(render_limited_http_body(body)),
    }
}

#[tauri::command]
async fn proxy_request(
    app: AppHandle,
    url: String,
    method: String,
    headers: Option<std::collections::HashMap<String, String>>,
    body: Option<String>,
    auth_mode: Option<String>,
    token_ref: Option<String>,
    request_id: Option<String>,
) -> Result<String, String> {
    let request_id = normalize_proxy_request_id(request_id);
    let request_lease = ProxyRequestLease::acquire(request_id.clone())?;
    if request_lease.is_cancelled() {
        return Err("Aborted".to_string());
    }
    let (url, headers, body_project_id) =
        prepare_cloud_auth_request(&app, url, headers, auth_mode, token_ref).await?;
    if request_lease.is_cancelled() {
        return Err("Aborted".to_string());
    }
    let meth = method.to_uppercase();
    let body = if let Some(project_id) = body_project_id {
        body.map(|body_str| inject_gemini_code_assist_project(&body_str, &project_id))
            .transpose()?
    } else {
        body
    };
    let body_for_debug = body.clone();
    let request_started_at = std::time::Instant::now();

    let is_model_request = url.contains("/v1/chat/completions")
        || url.contains("/v1/responses")
        || url.contains("/v1/messages")
        || url.contains("/api/chat")
        || url.contains("/backend-api/codex/responses")
        || url.contains("/v1internal:generateContent");
    let request_timeout_secs = if meth == "POST" && is_model_request {
        MODEL_REQUEST_TIMEOUT_SECS
    } else {
        HTTP_SHORT_TIMEOUT_SECS
    };

    if !matches!(meth.as_str(), "GET" | "POST") {
        return Err(format!("Unsupported HTTP method: {meth}"));
    }

    if is_model_request {
        let mut debug_parts = vec![format!("method={meth}"), format!("url={url}")];

        if let Some(body_str) = &body_for_debug {
            if let Ok(json) = serde_json::from_str::<Value>(body_str) {
                if let Some(model) = json.get("model").and_then(Value::as_str) {
                    debug_parts.push(format!("model={model}"));
                }
                if let Some(stream) = json.get("stream").and_then(Value::as_bool) {
                    debug_parts.push(format!("stream={stream}"));
                }
                if let Some(tools) = json.get("tools").and_then(Value::as_array) {
                    debug_parts.push(format!("tools_len={}", tools.len()));
                }
                if let Some(tool_choice) = json.get("tool_choice") {
                    if let Some(tool_choice_str) = tool_choice.as_str() {
                        debug_parts.push(format!("tool_choice={tool_choice_str}"));
                    } else {
                        debug_parts.push("tool_choice=object".to_string());
                    }
                }
                if let Some(max_tokens) = json
                    .get("max_tokens")
                    .or_else(|| json.get("max_completion_tokens"))
                    .and_then(Value::as_i64)
                {
                    debug_parts.push(format!("max_tokens={max_tokens}"));
                }
                if let Some(store) = json.get("store").and_then(Value::as_bool) {
                    debug_parts.push(format!("store={store}"));
                }
                if let Some(input) = json.get("input").and_then(Value::as_array) {
                    debug_parts.push(format!("input_len={}", input.len()));
                    if let Some(first) = input.first() {
                        if let Some(role) = first.get("role").and_then(Value::as_str) {
                            debug_parts.push(format!("first_input_role={role}"));
                        }
                        if let Some(content) = first.get("content").and_then(Value::as_array) {
                            debug_parts
                                .push(format!("first_input_content_parts={}", content.len()));
                        } else if first.get("content").is_some() {
                            debug_parts.push("first_input_content=scalar".to_string());
                        }
                    }
                }
                if let Some(messages) = json.get("messages").and_then(Value::as_array) {
                    debug_parts.push(format!("messages_len={}", messages.len()));
                    if let Some(first) = messages.first() {
                        if let Some(role) = first.get("role").and_then(Value::as_str) {
                            debug_parts.push(format!("first_message_role={role}"));
                        }
                    }
                }
                if let Some(instructions) = json.get("instructions").and_then(Value::as_str) {
                    debug_parts.push(format!("instructions_len={}", instructions.len()));
                }
                if let Some(reasoning_effort) = json
                    .get("reasoning")
                    .and_then(Value::as_object)
                    .and_then(|reasoning| reasoning.get("effort"))
                    .and_then(Value::as_str)
                {
                    debug_parts.push(format!("reasoning_effort={reasoning_effort}"));
                }
            } else {
                debug_parts.push(format!("body_chars={}", body_str.len()));
            }
        } else {
            debug_parts.push("body=<none>".to_string());
        }

        record_debug_log(&app, "info", "proxy_request", debug_parts.join(" "));
    }

    let response = send_guarded_proxy_request(
        &url,
        &meth,
        &headers,
        body_for_debug.as_deref(),
        Some(Duration::from_secs(request_timeout_secs)),
        Duration::from_secs(request_timeout_secs),
        is_model_request,
        true,
        is_model_request,
        true,
        Some(GuardedRequestLease::Proxy(&request_lease)),
        None,
    )
    .await;

    let response = match response {
        Ok(response) => response,
        Err(e) => {
            request_lease.set_abort_handle(None);
            if request_lease.is_cancelled() {
                return Err("Aborted".to_string());
            }
            let msg = e.to_string();
            let should_retry_transport = should_try_curl_transport_fallback(&url, &meth, &msg);
            if is_model_request {
                record_debug_log(
                    &app,
                    if should_retry_transport {
                        "warn"
                    } else {
                        "error"
                    },
                    "proxy_request",
                    if should_retry_transport {
                        format!(
                            "primary_transport_failed url={} err={} trying_curl_fallback=true",
                            url, msg
                        )
                    } else {
                        format!("request_failed url={} err={}", url, msg)
                    },
                );
            }

            if should_retry_transport {
                if request_lease.is_cancelled() {
                    return Err("Aborted".to_string());
                }
                record_debug_log(
                    &app,
                    "warn",
                    "proxy_request",
                    format!("primary failed, trying curl fallback: {}", url),
                );
                match proxy_request_via_curl(
                    &url,
                    &meth,
                    Some(&headers),
                    body_for_debug.as_deref(),
                    &request_lease,
                )
                .await
                {
                    Ok(result) => {
                        if !request_lease.try_settle_success() {
                            return Err("Aborted".to_string());
                        }
                        record_debug_log(
                            &app,
                            "info",
                            "proxy_request",
                            format!(
                                "recovered_by=curl url={} elapsed_ms={}",
                                url,
                                request_started_at.elapsed().as_millis()
                            ),
                        );
                        return Ok(result);
                    }
                    Err(curl_err) => {
                        if request_lease.is_cancelled() || curl_err == "Aborted" {
                            return Err("Aborted".to_string());
                        }
                        record_debug_log(&app, "error", "proxy_request", format!("curl fallback failed after transport error url={} primary_err={} curl_err={}", url, msg, curl_err));
                    }
                }
            }

            return Err(if msg.contains("dns") || msg.contains("resolve") {
                format!("DNS 解析失败，请检查地址是否正确: {msg}")
            } else if msg.contains("Connection refused") || msg.contains("connect") {
                format!("连接被拒绝，请确认服务正在运行: {msg}")
            } else if msg.contains("timed out") || msg.contains("timeout") {
                format!("连接超时，请检查网络或服务状态: {msg}")
            } else if msg.contains("tls") || msg.contains("certificate") {
                format!("TLS/SSL 错误: {msg}")
            } else {
                format!("请求失败: {msg}")
            });
        }
    };

    let status = response.status();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    if !status.is_success() {
        let retry_after = model_response_retry_after(&response);
        let error_body = read_proxy_error_body(response, &request_lease).await?;
        if request_lease.is_cancelled() {
            return Err("Aborted".to_string());
        }
        if is_model_request {
            let error_excerpt = error_body.chars().take(240).collect::<String>();
            record_debug_log(
                &app,
                "error",
                "proxy_request",
                format!("error status={} url={} body={}", status, url, error_excerpt),
            );
        }

        return Err(format_proxy_http_status_error(
            &url,
            status,
            &error_body,
            retry_after.as_deref(),
            is_model_request,
        ));
    }

    if request_lease.is_cancelled() {
        return Err("Aborted".to_string());
    }
    let (text_abort_handle, text_abort_registration) =
        futures_util::future::AbortHandle::new_pair();
    request_lease.set_abort_handle(Some(text_abort_handle));
    let text_result = match futures_util::future::Abortable::new(
        response.text(),
        text_abort_registration,
    )
    .await
    {
        Err(_) => {
            request_lease.set_abort_handle(None);
            return Err("Aborted".to_string());
        }
        Ok(result) => result,
    };
    request_lease.set_abort_handle(None);

    let text = match text_result {
        Ok(text) => text,
        Err(e) => {
            if request_lease.is_cancelled() {
                return Err("Aborted".to_string());
            }
            let msg = e.to_string();
            let should_retry_read = should_try_curl_transport_fallback(&url, &meth, &msg);
            if is_model_request {
                record_debug_log(
                    &app,
                    if should_retry_read { "warn" } else { "error" },
                    "proxy_request",
                    if should_retry_read {
                        format!(
                            "primary_read_failed url={} err={} trying_curl_fallback=true",
                            url, msg
                        )
                    } else {
                        format!("read_failed url={} err={}", url, msg)
                    },
                );
            }
            if should_retry_read {
                if request_lease.is_cancelled() {
                    return Err("Aborted".to_string());
                }
                record_debug_log(
                    &app,
                    "warn",
                    "proxy_request",
                    format!("primary failed, trying curl fallback: {}", url),
                );
                match proxy_request_via_curl(
                    &url,
                    &meth,
                    Some(&headers),
                    body_for_debug.as_deref(),
                    &request_lease,
                )
                .await
                {
                    Ok(result) => {
                        if !request_lease.try_settle_success() {
                            return Err("Aborted".to_string());
                        }
                        record_debug_log(
                            &app,
                            "info",
                            "proxy_request",
                            format!(
                                "recovered_by=curl url={} elapsed_ms={}",
                                url,
                                request_started_at.elapsed().as_millis()
                            ),
                        );
                        return Ok(result);
                    }
                    Err(curl_err) => {
                        if request_lease.is_cancelled() || curl_err == "Aborted" {
                            return Err("Aborted".to_string());
                        }
                        record_debug_log(&app, "error", "proxy_request", format!("curl fallback failed after read error url={} primary_err={} curl_err={}", url, msg, curl_err));
                    }
                }
            }
            return Err(format!("读取响应失败: {msg}"));
        }
    };
    if !request_lease.try_settle_success() {
        return Err("Aborted".to_string());
    }
    if is_model_request {
        record_debug_log(
            &app,
            "info",
            "proxy_request",
            format!(
                "success status={} url={} elapsed_ms={}",
                status,
                url,
                request_started_at.elapsed().as_millis()
            ),
        );
    }
    Ok(response_with_content_type(text, content_type.as_deref()))
}

fn resolve_proxy_detailed_timeout_secs(timeout_secs: Option<u64>) -> u64 {
    timeout_secs.unwrap_or(HTTP_SHORT_TIMEOUT_SECS).clamp(1, 120)
}

#[tauri::command]
async fn proxy_request_detailed(
    url: String,
    method: String,
    headers: Option<std::collections::HashMap<String, String>>,
    body: Option<String>,
    timeout_secs: Option<u64>,
) -> Result<ProxyDetailedResponse, String> {
    let headers = headers.unwrap_or_default();
    let meth = method.to_uppercase();
    if !matches!(meth.as_str(), "GET" | "POST" | "DELETE") {
        return Err(format!("Unsupported HTTP method: {meth}"));
    }
    let timeout = Duration::from_secs(resolve_proxy_detailed_timeout_secs(timeout_secs));
    let response = send_guarded_proxy_request(
        &url,
        &meth,
        &headers,
        body.as_deref(),
        Some(timeout),
        timeout,
        false,
        meth == "POST",
        false,
        true,
        None,
        None,
    )
    .await?;

    let status = response.status();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);

    let mut response_headers = std::collections::HashMap::new();
    for (name, value) in response.headers().iter() {
        if let Ok(text) = value.to_str() {
            response_headers.insert(name.as_str().to_ascii_lowercase(), text.to_string());
        }
    }

    let body = response
        .text()
        .await
        .map_err(|e| format!("读取响应失败: {e}"))?;

    Ok(ProxyDetailedResponse {
        status: status.as_u16(),
        ok: status.is_success(),
        body,
        content_type,
        headers: response_headers,
    })
}

#[tauri::command]
fn cancel_proxy_request(request_id: Option<String>) -> Result<(), String> {
    let request_id = request_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if let Some(request_id) = request_id {
        if let Ok(mut registry) = get_proxy_request_registry().lock() {
            if let Some(context) = registry.active.get_mut(&request_id) {
                if !context.settled {
                    context
                        .cancel_flag
                        .store(true, std::sync::atomic::Ordering::Release);
                    if let Some(handle) = context.abort_handle.take() {
                        handle.abort();
                    }
                }
            } else {
                registry.remember_early_cancel(request_id);
            }
        }
    } else if let Ok(mut registry) = get_proxy_request_registry().lock() {
        // Compatibility for legacy callers only. Turn-owned model requests
        // always supply request_id and therefore cannot cross-cancel.
        for context in registry.active.values_mut() {
            if context.settled {
                continue;
            }
            context
                .cancel_flag
                .store(true, std::sync::atomic::Ordering::Release);
            if let Some(handle) = context.abort_handle.take() {
                handle.abort();
            }
        }
    }
    Ok(())
}

// endregion

// region: 流式聊天代理 (Cloud SSE Proxy)

/// Per-stream cancellation state. Registration, early-cancel consumption,
/// handle installation, and cancellation share one lock so no stream can
/// cross the boundary between those phases without observing its cancellation.
struct StreamContext {
    generation: u64,
    cancel_flag: Arc<std::sync::atomic::AtomicBool>,
    abort_handle: Option<futures_util::future::AbortHandle>,
    settled: bool,
}

const EARLY_CANCELLED_STREAM_LIMIT: usize = 1_024;

#[derive(Default)]
struct StreamRegistry {
    active: HashMap<String, StreamContext>,
    early_cancelled: std::collections::VecDeque<String>,
    next_generation: u64,
}

impl StreamRegistry {
    fn take_early_cancel(&mut self, stream_id: &str) -> bool {
        let Some(index) = self
            .early_cancelled
            .iter()
            .position(|candidate| candidate == stream_id)
        else {
            return false;
        };
        self.early_cancelled.remove(index);
        true
    }

    fn remember_early_cancel(&mut self, stream_id: String) {
        if self
            .early_cancelled
            .iter()
            .any(|candidate| candidate == &stream_id)
        {
            return;
        }
        if self.early_cancelled.len() >= EARLY_CANCELLED_STREAM_LIMIT {
            self.early_cancelled.pop_front();
        }
        self.early_cancelled.push_back(stream_id);
    }

    fn allocate_generation(&mut self) -> u64 {
        self.next_generation = self.next_generation.wrapping_add(1);
        if self.next_generation == 0 {
            self.next_generation = 1;
        }
        self.next_generation
    }
}

static STREAM_REGISTRY: OnceLock<Mutex<StreamRegistry>> = OnceLock::new();

fn get_stream_registry() -> &'static Mutex<StreamRegistry> {
    STREAM_REGISTRY.get_or_init(|| Mutex::new(StreamRegistry::default()))
}

struct ChatStreamLease {
    stream_id: String,
    generation: u64,
    cancel_flag: Arc<std::sync::atomic::AtomicBool>,
}

impl ChatStreamLease {
    fn acquire(stream_id: String) -> Result<Self, String> {
        let mut registry = get_stream_registry()
            .lock()
            .map_err(|_| "流注册表锁已损坏".to_string())?;
        if registry.active.contains_key(&stream_id) {
            return Err(format!(
                "DUPLICATE_STREAM_ID: stream_id `{stream_id}` 已在执行"
            ));
        }
        let was_cancelled_early = registry.take_early_cancel(&stream_id);
        let generation = registry.allocate_generation();
        let cancel_flag = Arc::new(std::sync::atomic::AtomicBool::new(was_cancelled_early));
        registry.active.insert(
            stream_id.clone(),
            StreamContext {
                generation,
                cancel_flag: cancel_flag.clone(),
                abort_handle: None,
                settled: false,
            },
        );
        Ok(Self {
            stream_id,
            generation,
            cancel_flag,
        })
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        get_stream_registry()
            .lock()
            .ok()
            .and_then(|registry| {
                registry.active.get(&self.stream_id).and_then(|context| {
                    (context.generation == self.generation).then(|| {
                        context
                            .cancel_flag
                            .load(std::sync::atomic::Ordering::Acquire)
                    })
                })
            })
            .unwrap_or(true)
    }

    pub(crate) fn set_abort_handle(&self, handle: Option<futures_util::future::AbortHandle>) {
        let Ok(mut registry) = get_stream_registry().lock() else {
            if let Some(handle) = handle {
                handle.abort();
            }
            return;
        };
        let Some(context) = registry.active.get_mut(&self.stream_id) else {
            if let Some(handle) = handle {
                handle.abort();
            }
            return;
        };
        if context.generation != self.generation || context.settled {
            if let Some(handle) = handle {
                handle.abort();
            }
            return;
        }
        if let Some(handle) = handle {
            if context
                .cancel_flag
                .load(std::sync::atomic::Ordering::Acquire)
            {
                handle.abort();
            } else {
                context.abort_handle = Some(handle);
            }
        } else {
            context.abort_handle = None;
        }
    }

    fn abort_active_request(&self) {
        let Ok(mut registry) = get_stream_registry().lock() else {
            return;
        };
        let Some(context) = registry.active.get_mut(&self.stream_id) else {
            return;
        };
        if context.generation == self.generation {
            if let Some(handle) = context.abort_handle.take() {
                handle.abort();
            }
        }
    }

    pub(crate) fn try_settle_success(&self) -> bool {
        let Ok(mut registry) = get_stream_registry().lock() else {
            return false;
        };
        let Some(context) = registry.active.get_mut(&self.stream_id) else {
            return false;
        };
        if context.generation != self.generation
            || context.settled
            || context
                .cancel_flag
                .load(std::sync::atomic::Ordering::Acquire)
        {
            return false;
        }
        context.settled = true;
        context.abort_handle = None;
        true
    }
}

impl Drop for ChatStreamLease {
    fn drop(&mut self) {
        if let Ok(mut registry) = get_stream_registry().lock() {
            if registry
                .active
                .get(&self.stream_id)
                .map(|context| context.generation == self.generation)
                .unwrap_or(false)
            {
                registry.active.remove(&self.stream_id);
            }
        }
    }
}

async fn read_stream_error_body(
    response: reqwest::Response,
    stream_lease: &ChatStreamLease,
) -> Result<String, String> {
    if stream_lease.is_cancelled() {
        return Err("Aborted".to_string());
    }

    let (abort_handle, abort_registration) = futures_util::future::AbortHandle::new_pair();
    stream_lease.set_abort_handle(Some(abort_handle));
    let read_result = tokio::time::timeout(
        Duration::from_secs(HTTP_SHORT_TIMEOUT_SECS),
        futures_util::future::Abortable::new(
            read_http_response_body_limited(response, HTTP_ERROR_BODY_LIMIT_BYTES),
            abort_registration,
        ),
    )
    .await;
    stream_lease.set_abort_handle(None);

    if stream_lease.is_cancelled() {
        return Err("Aborted".to_string());
    }
    match read_result {
        Err(_) => Err(format!(
            "HTTP_ERROR_BODY_TIMEOUT: 非成功流响应体读取超过 {} 秒",
            HTTP_SHORT_TIMEOUT_SECS
        )),
        Ok(Err(_)) => Err("Aborted".to_string()),
        Ok(Ok(Err(error))) => Err(format!("读取错误流响应失败: {error}")),
        Ok(Ok(Ok(body))) => Ok(render_limited_http_body(body)),
    }
}

fn should_emit_chat_stream_done(status: &str) -> bool {
    // The frontend settles Abort immediately and unregisters both stream
    // listeners before asking Rust to cancel. Broadcasting a second
    // `cancelled` event after that cleanup races Tauri's callback registry and
    // can target an already-removed callback id. Success and real Rust-owned
    // errors still use the terminal event channel.
    status != "cancelled"
}

fn model_response_retry_after(response: &reqwest::Response) -> Option<String> {
    response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

fn emit_chat_stream_done(app: &AppHandle, stream_id: &str, status: &str, error: Option<String>) {
    if !should_emit_chat_stream_done(status) {
        return;
    }
    let _ = app.emit(
        "chat-stream-done",
        StreamDonePayload {
            stream_id: stream_id.to_string(),
            status: status.to_string(),
            error,
            http_status: None,
            retry_after: None,
        },
    );
}

#[derive(Clone, Serialize)]
struct StreamChunkPayload {
    stream_id: String,
    chunk: String,
}

#[derive(Clone, Serialize)]
struct StreamDonePayload {
    stream_id: String,
    status: String, // "ok" | "error" | "cancelled"
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    retry_after: Option<String>,
}

async fn dispatch_chat_stream_worker<F, Fut, E>(
    stream_id: String,
    worker: F,
    report_error: E,
) -> Result<(), String>
where
    F: FnOnce(Arc<ChatStreamLease>) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = Result<(), String>> + Send + 'static,
    E: FnOnce(String) + Send + 'static,
{
    let lease = Arc::new(ChatStreamLease::acquire(stream_id)?);
    // A Tauri invocation acknowledges admission, not the entire SSE lifetime.
    // Holding its custom-protocol response until generation completes lets a
    // navigation failure replay the same command through postMessage while
    // its original network request is still active. The Rust task owns the
    // lease after this immediate acknowledgement; events own its conclusion.
    tauri::async_runtime::spawn(async move {
        use futures_util::FutureExt;
        let outcome = std::panic::AssertUnwindSafe(worker(lease.clone()))
            .catch_unwind()
            .await
            .unwrap_or_else(|_| Err("STREAM_WORKER_PANICKED".to_string()));
        if let Err(error) = outcome {
            // Cancellation wins over a late worker error, and a worker that
            // already settled cannot publish a second terminal event.
            if lease.try_settle_success() {
                report_error(error);
            }
        }
    });
    Ok(())
}

/// Start a streaming chat completion request through Rust (bypasses CORS).
/// Chunks are emitted as Tauri events `chat-stream-chunk`.
/// When done, emits `chat-stream-done`.
#[tauri::command]
async fn start_chat_stream(
    app: AppHandle,
    stream_id: String,
    url: String,
    headers: std::collections::HashMap<String, String>,
    body: String,
    auth_mode: Option<String>,
    token_ref: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<(), String> {
    let stream_id = stream_id.trim().to_string();
    if stream_id.is_empty() {
        return Err("STREAM_ID_REQUIRED: stream_id 不能为空".to_string());
    }
    let error_app = app.clone();
    let error_stream_id = stream_id.clone();
    dispatch_chat_stream_worker(
        stream_id.clone(),
        move |lease| {
            run_chat_stream_worker(
                app, stream_id, url, headers, body, auth_mode, token_ref, timeout_ms, lease,
            )
        },
        move |error| {
            emit_chat_stream_done(&error_app, &error_stream_id, "error", Some(error));
        },
    )
    .await
}

async fn run_chat_stream_worker(
    app: AppHandle,
    stream_id: String,
    url: String,
    headers: std::collections::HashMap<String, String>,
    body: String,
    auth_mode: Option<String>,
    token_ref: Option<String>,
    timeout_ms: Option<u64>,
    stream_lease: Arc<ChatStreamLease>,
) -> Result<(), String> {
    let stream_started_at = Instant::now();
    let requested_timeout =
        timeout_ms.map(|value| Duration::from_millis(value.clamp(1_000, 600_000)));
    let stream_phase_timeout =
        requested_timeout.unwrap_or(Duration::from_secs(STREAM_PHASE_TIMEOUT_SECS));
    let stream_phase_timeout_ms = stream_phase_timeout.as_millis();
    let original_url = url.clone();
    let cancel_flag = stream_lease.cancel_flag.clone();
    if cancel_flag.load(std::sync::atomic::Ordering::Acquire) {
        emit_chat_stream_done(&app, &stream_id, "cancelled", None);
        return Ok(());
    }

    let (auth_abort_handle, auth_abort_registration) =
        futures_util::future::AbortHandle::new_pair();
    stream_lease.set_abort_handle(Some(auth_abort_handle));
    let auth_result = futures_util::future::Abortable::new(
        prepare_cloud_auth_request(&app, url, Some(headers), auth_mode, token_ref),
        auth_abort_registration,
    )
    .await;
    stream_lease.set_abort_handle(None);
    if auth_result.is_err() || cancel_flag.load(std::sync::atomic::Ordering::Acquire) {
        record_debug_log(
            &app,
            "info",
            "stream_cancelled",
            format!(
                "cancelled_during_auth stream_id={} url={} elapsed_ms={}",
                stream_id,
                original_url,
                stream_started_at.elapsed().as_millis(),
            ),
        );
        emit_chat_stream_done(&app, &stream_id, "cancelled", None);
        return Ok(());
    }
    let (url, headers, body_project_id) = auth_result.expect("checked aborted auth result")?;
    let body = if let Some(project_id) = body_project_id {
        inject_gemini_code_assist_project(&body, &project_id)?
    } else {
        body
    };

    let is_model_request = url.contains("/v1/chat/completions")
        || url.contains("/v1/responses")
        || url.contains("/v1/messages")
        || url.contains("/api/chat")
        || url.contains("/backend-api/codex/responses")
        || url.contains("/v1internal:generateContent");

    if is_model_request {
        let mut debug_parts = vec![
            format!("stream_id={}", stream_id),
            format!("method=POST"),
            format!("url={}", url),
            format!("phase_timeout_ms={}", stream_phase_timeout_ms),
        ];
        if let Ok(body_json) = serde_json::from_str::<Value>(&body) {
            if let Some(model) = body_json.get("model").and_then(|v| v.as_str()) {
                debug_parts.push(format!("model={}", model));
            }
            if let Some(messages) = body_json.get("messages").and_then(|v| v.as_array()) {
                debug_parts.push(format!("messages_len={}", messages.len()));
                if let Some(role) = messages
                    .first()
                    .and_then(|v| v.get("role"))
                    .and_then(|v| v.as_str())
                {
                    debug_parts.push(format!("first_message_role={}", role));
                }
            }
            if let Some(stream) = body_json.get("stream").and_then(|v| v.as_bool()) {
                debug_parts.push(format!("stream={}", stream));
            }
            if let Some(tools) = body_json.get("tools").and_then(|v| v.as_array()) {
                debug_parts.push(format!("tools_len={}", tools.len()));
            }
            if let Some(tool_choice) = body_json.get("tool_choice") {
                if let Some(tool_choice_str) = tool_choice.as_str() {
                    debug_parts.push(format!("tool_choice={}", tool_choice_str));
                } else {
                    debug_parts.push("tool_choice=object".to_string());
                }
            }
            if let Some(max_tokens) = body_json
                .get("max_tokens")
                .or_else(|| body_json.get("max_completion_tokens"))
                .and_then(|v| v.as_i64())
            {
                debug_parts.push(format!("max_tokens={}", max_tokens));
            }
        }
        record_debug_log(&app, "info", "start_chat_stream", debug_parts.join(" "));
    }

    // `timeout_ms` is an inactivity watchdog for each transport phase, not a
    // total generation deadline. The Runtime owns total lifecycle deadlines;
    // this layer only bounds response headers, the first chunk, and each gap
    // between later chunks so an actively streaming local model is not killed
    // merely because its complete generation exceeds one phase window.
    let response_timeout = stream_phase_timeout;
    let response = match send_guarded_proxy_request(
        &url,
        "POST",
        &headers,
        Some(&body),
        None,
        response_timeout,
        is_model_request,
        true,
        is_model_request,
        true,
        Some(GuardedRequestLease::Stream(&stream_lease)),
        None,
    )
    .await
    {
        Ok(response) => response,
        Err(error) if error == "Aborted" || stream_lease.is_cancelled() => {
            record_debug_log(
                &app,
                "info",
                "stream_cancelled",
                format!(
                    "cancelled_before_response stream_id={} url={} elapsed_ms={}",
                    stream_id,
                    url,
                    stream_started_at.elapsed().as_millis(),
                ),
            );
            emit_chat_stream_done(&app, &stream_id, "cancelled", None);
            return Ok(());
        }
        Err(error) if error.starts_with("HTTP_RESPONSE_TIMEOUT:") => {
            stream_lease.abort_active_request();
            cancel_flag.store(true, std::sync::atomic::Ordering::Release);
            record_debug_log(
                &app,
                "warn",
                "stream_first_chunk_timeout",
                format!(
                    "phase=response_headers url={} timeout_ms={} elapsed_ms={}",
                    url,
                    response_timeout.as_millis(),
                    stream_started_at.elapsed().as_millis(),
                ),
            );
            record_debug_log(
                &app,
                "info",
                "stream_cancelled_by_watchdog",
                format!("phase=response_headers url={}", url),
            );
            emit_chat_stream_done(
                &app,
                &stream_id,
                "error",
                Some(format!(
                    "STREAM_FIRST_CHUNK_TIMEOUT: 模型在 {} 毫秒内没有返回响应头，本轮已暂停。",
                    response_timeout.as_millis(),
                )),
            );
            return Ok(());
        }
        Err(error) => {
            record_debug_log(
                &app,
                "error",
                "start_chat_stream",
                format!("request_failed url={} err={}", url, error),
            );
            return Err(format!("请求失败: {error}"));
        }
    };

    if !response.status().is_success() {
        let status = response.status();
        let retry_after = model_response_retry_after(&response);
        let error_body = match read_stream_error_body(response, &stream_lease).await {
            Ok(body) => body,
            Err(error) if error == "Aborted" || stream_lease.is_cancelled() => {
                emit_chat_stream_done(&app, &stream_id, "cancelled", None);
                return Ok(());
            }
            Err(error) => error,
        };
        if stream_lease.is_cancelled() {
            emit_chat_stream_done(&app, &stream_id, "cancelled", None);
            return Ok(());
        }
        if is_model_request {
            record_debug_log(
                &app,
                "error",
                "start_chat_stream",
                format!(
                    "error status={} url={} body={}",
                    status,
                    url,
                    error_body.chars().take(240).collect::<String>(),
                ),
            );
        }
        if stream_lease.try_settle_success() {
            let _ = app.emit(
                "chat-stream-done",
                StreamDonePayload {
                    stream_id: stream_id.clone(),
                    status: "error".to_string(),
                    error: Some(format!(
                        "HTTP {}: {}",
                        status,
                        error_body.chars().take(500).collect::<String>()
                    )),
                    http_status: Some(status.as_u16()),
                    retry_after,
                },
            );
        }
        return Ok(());
    }

    let mut stream = response.bytes_stream();
    use futures_util::StreamExt;

    // Buffer for incomplete UTF-8 tail bytes that straddle chunk boundaries.
    // Without this, multi-byte CJK characters get mangled by from_utf8_lossy.
    let mut utf8_tail: Vec<u8> = Vec::new();
    let mut chunk_count: usize = 0;
    let mut byte_count: usize = 0;

    loop {
        let (chunk_abort_handle, chunk_abort_registration) =
            futures_util::future::AbortHandle::new_pair();
        stream_lease.set_abort_handle(Some(chunk_abort_handle));
        let next_chunk = if chunk_count == 0 {
            let chunk_timeout = stream_phase_timeout;
            match tokio::time::timeout(
                chunk_timeout,
                futures_util::future::Abortable::new(stream.next(), chunk_abort_registration),
            )
            .await
            {
                Err(_) => {
                    stream_lease.set_abort_handle(None);
                    stream_lease.abort_active_request();
                    cancel_flag.store(true, std::sync::atomic::Ordering::Release);
                    record_debug_log(
                        &app,
                        "warn",
                        "stream_first_chunk_timeout",
                        format!(
                            "phase=first_chunk url={} timeout_ms={} elapsed_ms={}",
                            url,
                            chunk_timeout.as_millis(),
                            stream_started_at.elapsed().as_millis(),
                        ),
                    );
                    record_debug_log(
                        &app,
                        "info",
                        "stream_cancelled_by_watchdog",
                        format!("phase=first_chunk url={}", url),
                    );
                    emit_chat_stream_done(
                        &app,
                        &stream_id,
                        "error",
                        Some(format!(
                            "STREAM_FIRST_CHUNK_TIMEOUT: 模型在 {} 毫秒内没有返回首个流式 chunk，本轮已暂停。",
                            chunk_timeout.as_millis(),
                        )),
                    );
                    return Ok(());
                }
                Ok(Err(_)) => {
                    stream_lease.set_abort_handle(None);
                    record_debug_log(
                        &app,
                        "info",
                        "stream_cancelled",
                        format!(
                            "cancelled_waiting_for_first_chunk stream_id={} url={} elapsed_ms={}",
                            stream_id,
                            url,
                            stream_started_at.elapsed().as_millis(),
                        ),
                    );
                    emit_chat_stream_done(&app, &stream_id, "cancelled", None);
                    return Ok(());
                }
                Ok(Ok(item)) => {
                    stream_lease.set_abort_handle(None);
                    item
                }
            }
        } else {
            let chunk_timeout = stream_phase_timeout;
            match tokio::time::timeout(
                chunk_timeout,
                futures_util::future::Abortable::new(stream.next(), chunk_abort_registration),
            )
            .await
            {
                Err(_) => {
                    stream_lease.abort_active_request();
                    cancel_flag.store(true, std::sync::atomic::Ordering::Release);
                    record_debug_log(
                        &app,
                        "warn",
                        "stream_idle_timeout",
                        format!(
                            "stream_id={} url={} timeout_ms={} chunks={} bytes={} elapsed_ms={}",
                            stream_id,
                            url,
                            chunk_timeout.as_millis(),
                            chunk_count,
                            byte_count,
                            stream_started_at.elapsed().as_millis(),
                        ),
                    );
                    record_debug_log(
                        &app,
                        "info",
                        "stream_cancelled_by_watchdog",
                        format!(
                            "phase=after_first_chunk stream_id={} url={}",
                            stream_id, url
                        ),
                    );
                    emit_chat_stream_done(
                        &app,
                        &stream_id,
                        "error",
                        Some(format!(
                            "STREAM_IDLE_TIMEOUT: 模型已返回首个流式 chunk，但 {} 毫秒内没有继续输出，本轮已暂停。",
                            chunk_timeout.as_millis(),
                        )),
                    );
                    return Ok(());
                }
                Ok(Err(_)) => {
                    stream_lease.set_abort_handle(None);
                    record_debug_log(
                        &app,
                        "info",
                        "stream_cancelled",
                        format!(
                            "cancelled stream_id={} url={} chunks={} bytes={} elapsed_ms={}",
                            stream_id,
                            url,
                            chunk_count,
                            byte_count,
                            stream_started_at.elapsed().as_millis(),
                        ),
                    );
                    emit_chat_stream_done(&app, &stream_id, "cancelled", None);
                    return Ok(());
                }
                Ok(Ok(item)) => {
                    stream_lease.set_abort_handle(None);
                    item
                }
            }
        };

        if cancel_flag.load(std::sync::atomic::Ordering::Acquire) {
            record_debug_log(
                &app,
                "info",
                "stream_cancelled",
                format!(
                    "cancelled stream_id={} url={} chunks={} bytes={} elapsed_ms={}",
                    stream_id,
                    url,
                    chunk_count,
                    byte_count,
                    stream_started_at.elapsed().as_millis()
                ),
            );
            emit_chat_stream_done(&app, &stream_id, "cancelled", None);
            return Ok(());
        }

        let Some(chunk_result) = next_chunk else {
            break;
        };

        match chunk_result {
            Ok(bytes) => {
                chunk_count += 1;
                byte_count += bytes.len();
                // Prepend any leftover bytes from the previous chunk
                let mut combined = Vec::with_capacity(utf8_tail.len() + bytes.len());
                combined.extend_from_slice(&utf8_tail);
                utf8_tail.clear();
                combined.extend_from_slice(&bytes);

                // Find the longest valid UTF-8 prefix; trailing incomplete
                // bytes are saved for the next chunk.
                let text = match std::str::from_utf8(&combined) {
                    Ok(s) => s.to_string(),
                    Err(e) => {
                        let valid_up_to = e.valid_up_to();
                        if valid_up_to == 0 {
                            // No valid bytes yet — keep buffering
                            utf8_tail = combined;
                            continue;
                        }
                        // Save the incomplete tail for the next iteration
                        utf8_tail = combined[valid_up_to..].to_vec();
                        std::str::from_utf8(&combined[..valid_up_to])
                            .unwrap_or("")
                            .to_string()
                    }
                };

                if !text.is_empty() {
                    let _ = app.emit(
                        "chat-stream-chunk",
                        StreamChunkPayload {
                            stream_id: stream_id.clone(),
                            chunk: text,
                        },
                    );
                }
            }
            Err(e) => {
                record_debug_log(
                    &app,
                    "error",
                    "stream_error",
                    format!(
                        "read_error stream_id={} url={} chunks={} bytes={} elapsed_ms={} err={}",
                        stream_id,
                        url,
                        chunk_count,
                        byte_count,
                        stream_started_at.elapsed().as_millis(),
                        e
                    ),
                );
                emit_chat_stream_done(&app, &stream_id, "error", Some(format!("流读取错误: {e}")));
                return Ok(());
            }
        }
    }

    stream_lease.set_abort_handle(None);
    if cancel_flag.load(std::sync::atomic::Ordering::Acquire) || !stream_lease.try_settle_success()
    {
        emit_chat_stream_done(&app, &stream_id, "cancelled", None);
        return Ok(());
    }
    emit_chat_stream_done(&app, &stream_id, "ok", None);

    if is_model_request {
        record_debug_log(
            &app,
            "info",
            "stream_done",
            format!(
                "success stream_id={} url={} chunks={} bytes={} elapsed_ms={}",
                stream_id,
                url,
                chunk_count,
                byte_count,
                stream_started_at.elapsed().as_millis()
            ),
        );
    }

    Ok(())
}

/// Cancel the active chat stream.
#[tauri::command]
fn cancel_chat_stream(stream_id: Option<String>) -> Result<(), String> {
    if let Some(raw_stream_id) = stream_id {
        let stream_id = raw_stream_id.trim().to_string();
        if stream_id.is_empty() {
            return Ok(());
        }
        let mut registry = get_stream_registry().lock().unwrap();
        if let Some(ctx) = registry.active.get_mut(&stream_id) {
            if !ctx.settled {
                ctx.cancel_flag
                    .store(true, std::sync::atomic::Ordering::Release);
                if let Some(handle) = ctx.abort_handle.take() {
                    handle.abort();
                }
            }
        } else {
            registry.remember_early_cancel(stream_id);
        }
    } else {
        let mut registry = get_stream_registry().lock().unwrap();
        for ctx in registry.active.values_mut() {
            if ctx.settled {
                continue;
            }
            ctx.cancel_flag
                .store(true, std::sync::atomic::Ordering::Release);
            if let Some(handle) = ctx.abort_handle.take() {
                handle.abort();
            }
        }
    }
    Ok(())
}

// endregion

// region: get_file_outline C# 符号提取

/// Lightweight regex-based C#/multi-language symbol extractor.
/// Produces an "interface-first" outline: type declarations + public/protected
/// members, with method bodies stripped.
#[tauri::command]
fn get_file_outline(
    state: State<WorkspaceState>,
    path: String,
    workspace: Option<String>,
) -> Result<String, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let real_path = resolve_existing_path(&path, &workspace)?;

    let ext = real_path
        .extension()
        .map(|e| e.to_string_lossy().to_string())
        .unwrap_or_default()
        .to_lowercase();

    let source = fs::read_to_string(&real_path).map_err(|e| format!("无法读取文件: {e}"))?;

    if ext == "cs" {
        Ok(extract_csharp_outline(&source))
    } else {
        Ok(extract_generic_outline(&source, &ext))
    }
}

fn extract_generic_outline(source: &str, ext: &str) -> String {
    match ext {
        "ts" | "tsx" | "js" | "jsx" => extract_typescript_outline(source),
        "rs" => extract_rust_outline(source),
        "py" => extract_python_outline(source),
        "go" => extract_go_outline(source),
        _ => extract_fallback_outline(source),
    }
}

fn extract_typescript_outline(source: &str) -> String {
    let mut outline = String::new();
    let mut brace_depth: i32 = 0;
    let mut type_depth: i32 = -1;
    let mut in_type_body = false;
    let mut current_type_kind = String::new();

    let re_decl = Regex::new(
        r"(?i)^\s*(export\s+(?:default\s+)?)?(class|interface|type|enum|function|const|let|var)\s+([A-Za-z_]\w*)"
    ).unwrap();

    let re_method = Regex::new(r"^\s*(?:[A-Za-z_]\w*\s+)*([A-Za-z_]\w*)\s*\([^)]*\)").unwrap();

    let re_property = Regex::new(r"^\s*(?:[A-Za-z_]\w*\s+)*([A-Za-z_]\w*)\s*(\??:|=)").unwrap();

    let mut in_block_comment = false;

    for line in source.lines() {
        let trimmed = line.trim();

        if in_block_comment {
            if trimmed.contains("*/") {
                in_block_comment = false;
            }
            continue;
        }
        if trimmed.starts_with("/*") {
            if !trimmed.contains("*/") {
                in_block_comment = true;
            }
            continue;
        }

        if trimmed.is_empty() || trimmed.starts_with("//") {
            continue;
        }

        let opens = trimmed.chars().filter(|c| *c == '{').count() as i32;
        let closes = trimmed.chars().filter(|c| *c == '}').count() as i32;

        let start_depth = brace_depth;

        if start_depth == 0 || (start_depth == 1 && opens > 0 && closes == 0 && !in_type_body) {
            if let Some(caps) = re_decl.captures(trimmed) {
                let kind = caps.get(2).map(|m| m.as_str()).unwrap_or("");

                let decl_line = match trimmed.find('{') {
                    Some(idx) => trimmed[..idx].trim().to_string(),
                    None => trimmed.to_string(),
                };
                outline.push_str(&format!("{}\n", decl_line));

                current_type_kind = kind.to_lowercase();
                type_depth = start_depth;
                in_type_body = true;
                brace_depth += opens - closes;
                continue;
            }
        }

        if in_type_body && start_depth == type_depth + 1 {
            if current_type_kind == "class" || current_type_kind == "interface" {
                if !trimmed.contains("private ") && !trimmed.contains("internal ") {
                    if let Some(caps) = re_method.captures(trimmed) {
                        let method_name = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                        if method_name != "if"
                            && method_name != "for"
                            && method_name != "while"
                            && method_name != "switch"
                        {
                            let sig_line = match trimmed.find('{') {
                                Some(idx) => trimmed[..idx].trim().to_string(),
                                None => trimmed.to_string(),
                            };
                            outline.push_str(&format!("  {}\n", sig_line));
                        }
                    } else if let Some(caps) = re_property.captures(trimmed) {
                        let prop_name = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                        if prop_name != "return" {
                            outline.push_str(&format!("  {}\n", trimmed));
                        }
                    }
                }
            } else if current_type_kind == "enum" {
                if !trimmed.starts_with('}') {
                    outline.push_str(&format!("  {}\n", trimmed));
                }
            }
        }

        brace_depth += opens - closes;

        if in_type_body && brace_depth <= type_depth {
            in_type_body = false;
            current_type_kind.clear();
            outline.push('\n');
        }
    }

    if outline.is_empty() {
        outline.push_str("(No class/interface/type declarations found)\n");
    }
    outline
}

fn extract_rust_outline(source: &str) -> String {
    let mut outline = String::new();
    let mut brace_depth: i32 = 0;
    let mut type_depth: i32 = -1;
    let mut in_type_body = false;
    let mut current_type_kind = String::new();

    let re_decl = Regex::new(
        r"^\s*(pub(?:\([^)]+\))?\s+)?(struct|enum|trait|impl|fn|const|type|macro_rules!)\b",
    )
    .unwrap();

    let re_rust_method =
        Regex::new(r"^\s*(pub(?:\([^)]+\))?\s+)?(async\s+)?fn\s+([A-Za-z_]\w*)").unwrap();

    let re_rust_field = Regex::new(r"^\s*pub(?:\([^)]+\))?\s+([A-Za-z_]\w*)\s*:").unwrap();

    let mut in_block_comment = false;

    for line in source.lines() {
        let trimmed = line.trim();

        if in_block_comment {
            if trimmed.contains("*/") {
                in_block_comment = false;
            }
            continue;
        }
        if trimmed.starts_with("/*") {
            if !trimmed.contains("*/") {
                in_block_comment = true;
            }
            continue;
        }

        if trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with("#[") {
            continue;
        }

        let opens = trimmed.chars().filter(|c| *c == '{').count() as i32;
        let closes = trimmed.chars().filter(|c| *c == '}').count() as i32;

        let start_depth = brace_depth;

        if start_depth == 0 || (start_depth == 1 && opens > 0 && closes == 0 && !in_type_body) {
            if let Some(caps) = re_decl.captures(trimmed) {
                let kind = caps.get(2).map(|m| m.as_str()).unwrap_or("");

                let decl_line = match trimmed.find('{') {
                    Some(idx) => trimmed[..idx].trim().to_string(),
                    None => trimmed.to_string(),
                };
                outline.push_str(&format!("{}\n", decl_line));

                current_type_kind = kind.to_string();
                type_depth = start_depth;
                in_type_body = true;
                brace_depth += opens - closes;
                continue;
            }
        }

        if in_type_body && start_depth == type_depth + 1 {
            if current_type_kind == "impl" || current_type_kind == "trait" {
                if let Some(_) = re_rust_method.captures(trimmed) {
                    if current_type_kind == "trait"
                        || trimmed.starts_with("pub ")
                        || trimmed.starts_with("pub(")
                    {
                        let sig_line = match trimmed.find('{') {
                            Some(idx) => trimmed[..idx].trim().to_string(),
                            None => trimmed.to_string(),
                        };
                        outline.push_str(&format!("  {}\n", sig_line));
                    }
                }
            } else if current_type_kind == "struct" {
                if let Some(_) = re_rust_field.captures(trimmed) {
                    outline.push_str(&format!("  {}\n", trimmed));
                }
            } else if current_type_kind == "enum" {
                if !trimmed.starts_with('}') && !trimmed.is_empty() {
                    outline.push_str(&format!("  {}\n", trimmed));
                }
            }
        }

        brace_depth += opens - closes;

        if in_type_body && brace_depth <= type_depth {
            in_type_body = false;
            current_type_kind.clear();
            outline.push('\n');
        }
    }

    if outline.is_empty() {
        outline.push_str("(No struct/enum/trait/impl/fn declarations found)\n");
    }
    outline
}

fn extract_python_outline(source: &str) -> String {
    let mut outline = String::new();

    for line in source.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }

        if trimmed.starts_with("def ") || trimmed.starts_with("class ") {
            let leading_spaces = line.len() - line.trim_start().len();
            if leading_spaces <= 4 {
                outline.push_str(&format!("{}{}\n", " ".repeat(leading_spaces), trimmed));
            }
        }
    }

    if outline.is_empty() {
        outline.push_str("(No class or function definitions found)\n");
    }
    outline
}

fn extract_go_outline(source: &str) -> String {
    let mut outline = String::new();
    let mut brace_depth: i32 = 0;
    let mut type_depth: i32 = -1;
    let mut in_type_body = false;
    let mut current_type_kind = String::new();

    let re_decl = Regex::new(
        r"^\s*(type\s+([A-Za-z_]\w*)\s+(struct|interface)|func\s+(?:\([^)]+\)\s+)?([A-Za-z_]\w*)\s*\()"
    ).unwrap();

    for line in source.lines() {
        let trimmed = line.trim();

        if trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with("/*") {
            continue;
        }

        let opens = trimmed.chars().filter(|c| *c == '{').count() as i32;
        let closes = trimmed.chars().filter(|c| *c == '}').count() as i32;

        let start_depth = brace_depth;

        if start_depth == 0 || (start_depth == 1 && opens > 0 && closes == 0 && !in_type_body) {
            if let Some(caps) = re_decl.captures(trimmed) {
                let _name = caps
                    .get(2)
                    .or(caps.get(4))
                    .map(|m| m.as_str())
                    .unwrap_or("");
                let kind = caps.get(3).map(|m| m.as_str()).unwrap_or("func");

                let decl_line = match trimmed.find('{') {
                    Some(idx) => trimmed[..idx].trim().to_string(),
                    None => trimmed.to_string(),
                };
                outline.push_str(&format!("{}\n", decl_line));

                if kind == "struct" || kind == "interface" {
                    current_type_kind = kind.to_string();
                    type_depth = start_depth;
                    in_type_body = true;
                }
                brace_depth += opens - closes;
                continue;
            }
        }

        if in_type_body && start_depth == type_depth + 1 {
            if !trimmed.starts_with('}') && !trimmed.is_empty() {
                outline.push_str(&format!("  {}\n", trimmed));
            }
        }

        brace_depth += opens - closes;

        if in_type_body && brace_depth <= type_depth {
            in_type_body = false;
            current_type_kind.clear();
            outline.push('\n');
        }
    }

    if outline.is_empty() {
        outline.push_str("(No type or func declarations found)\n");
    }
    outline
}

fn extract_fallback_outline(source: &str) -> String {
    let mut outline = String::new();
    let re_fallback = Regex::new(
        r"(?i)^\s*(public|protected|private|export|pub)?\s*(class|struct|interface|enum|fn|function|def|func|void|int|string|var|let|const)\s+([A-Za-z_]\w*)"
    ).unwrap();

    for line in source.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("//")
            || trimmed.starts_with('#')
            || trimmed.starts_with("/*")
        {
            continue;
        }

        if let Some(_) = re_fallback.captures(trimmed) {
            if trimmed.len() < 120 {
                let display_line = match trimmed.find('{') {
                    Some(idx) => trimmed[..idx].trim().to_string(),
                    None => trimmed.to_string(),
                };
                outline.push_str(&format!("{}\n", display_line));
            }
        }
    }

    if outline.is_empty() {
        outline.push_str("(No recognizable declarations found)\n");
    }
    outline
}

fn extract_csharp_outline(source: &str) -> String {
    let mut outline = String::new();
    let mut brace_depth: i32 = 0;
    let mut in_type_body = false;
    let mut type_depth: i32 = -1;

    // Regex patterns (compiled lazily)
    let re_type = Regex::new(
        r"(?i)^\s*(public|protected|internal|private)?\s*(sealed|abstract|static|partial)?\s*(class|interface|enum|struct)\s+([A-Za-z_]\w*)(?:\s*<[^>]+>)?(?:\s*:\s*([^{]+))?"
    ).unwrap();

    let re_method = Regex::new(
        r"(?i)^\s*(public|protected)\s+(?:static\s+|virtual\s+|override\s+|async\s+|unsafe\s+)*(?:\w+(?:<[^>]+>)?(?:\[\])?)\s+([A-Za-z_]\w*)\s*\([^)]*\)"
    ).unwrap();

    let re_property = Regex::new(r"(?i)^\s*(public|protected)\s+.*\s+([A-Za-z_]\w*)\s*\{").unwrap();

    let re_enum_member = Regex::new(r"^\s*([A-Za-z_]\w*)\s*(?:=|,|$)").unwrap();

    let mut current_type_kind = String::new(); // "class", "interface", "enum", "struct"

    for line in source.lines() {
        let trimmed = line.trim();

        // Skip empty lines and comments
        if trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with("/*") {
            // Still count braces in block comments — but for simplicity, skip
            continue;
        }

        // Track brace depth
        let opens = trimmed.chars().filter(|c| *c == '{').count() as i32;
        let closes = trimmed.chars().filter(|c| *c == '}').count() as i32;

        let start_depth = brace_depth;

        // At depth 0: look for type declarations
        if start_depth == 0 || (start_depth == 1 && opens > 0 && closes == 0 && !in_type_body) {
            if let Some(caps) = re_type.captures(trimmed) {
                let access = caps.get(1).map(|m| m.as_str()).unwrap_or("internal");
                let modifier = caps.get(2).map(|m| m.as_str()).unwrap_or("");
                let kind = caps.get(3).map(|m| m.as_str()).unwrap_or("class");
                let name = caps.get(4).map(|m| m.as_str()).unwrap_or("?");
                let inherits = caps.get(5).map(|m| m.as_str().trim()).unwrap_or("");

                current_type_kind = kind.to_lowercase();

                let mod_str = if modifier.is_empty() {
                    String::new()
                } else {
                    format!("{} ", modifier)
                };
                let inherit_str = if inherits.is_empty() {
                    String::new()
                } else {
                    format!(" : {}", inherits)
                };
                outline.push_str(&format!(
                    "{} {}{} {}{}\n",
                    access, mod_str, kind, name, inherit_str
                ));

                type_depth = start_depth;
                in_type_body = true;
                brace_depth += opens - closes;
                continue;
            }
        }

        // Inside a type body at depth 1 (relative to type)
        if in_type_body && start_depth == type_depth + 1 {
            // Enums: extract members
            if current_type_kind == "enum" {
                if let Some(caps) = re_enum_member.captures(trimmed) {
                    let member = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                    if !member.is_empty() && member != "get" && member != "set" {
                        outline.push_str(&format!("  {}\n", member));
                    }
                }
            } else {
                // Properties
                if let Some(caps) = re_property.captures(trimmed) {
                    let access = caps.get(1).map(|m| m.as_str()).unwrap_or("public");
                    let prop_name = caps.get(2).map(|m| m.as_str()).unwrap_or("?");
                    let sig = extract_property_signature(trimmed, access, prop_name);
                    outline.push_str(&format!("  {}\n", sig));
                } else if let Some(caps) = re_method.captures(trimmed) {
                    // Methods
                    let access = caps.get(1).map(|m| m.as_str()).unwrap_or("public");
                    let method_name = caps.get(2).map(|m| m.as_str()).unwrap_or("?");
                    let sig = extract_method_signature(trimmed, access, method_name);
                    outline.push_str(&format!("  {}\n", sig));
                }
            }
        }

        brace_depth += opens - closes;

        // If we just closed a type body
        if in_type_body && brace_depth <= type_depth {
            in_type_body = false;
            current_type_kind.clear();
            outline.push('\n');
        }
    }

    if outline.is_empty() {
        outline.push_str("(No public/protected type definitions found)\n");
    }

    outline
}

/// Extract a clean method signature from a line of C# source.
fn extract_method_signature(line: &str, access: &str, name: &str) -> String {
    // Find the parameter list
    let start = line.find(name).unwrap_or(0) + name.len();
    let rest = &line[start..];
    let paren_open = rest.find('(').unwrap_or(0);
    let mut depth = 0;
    let mut end = 0;
    for (i, c) in rest[paren_open..].char_indices() {
        match c {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    end = paren_open + i + 1;
                    break;
                }
            }
            _ => {}
        }
    }
    let params = &rest[paren_open..end.min(rest.len())];

    // Collect modifiers before the return type
    let before_name = &line[..line.find(name).unwrap_or(line.len())];
    let mods: Vec<&str> = before_name
        .split_whitespace()
        .filter(|w| *w != access)
        .collect();

    let return_type_idx = mods.len().saturating_sub(1);
    let return_type = mods.get(return_type_idx).unwrap_or(&"void");
    let modifier_strs: Vec<&str> = mods.iter().filter(|w| *w != return_type).copied().collect();

    let mod_str = if modifier_strs.is_empty() {
        String::new()
    } else {
        format!("{} ", modifier_strs.join(" "))
    };

    format!("{} {}{} {}{}", access, mod_str, return_type, name, params)
}

/// Extract a clean property signature from a line of C# source.
fn extract_property_signature(line: &str, access: &str, name: &str) -> String {
    // Get the portion before the name to extract type and modifiers
    let before_name = &line[..line.find(name).unwrap_or(line.len())];
    let mods: Vec<&str> = before_name
        .split_whitespace()
        .filter(|w| *w != access)
        .collect();

    let type_name = mods.last().unwrap_or(&"object");
    let modifier_strs: Vec<&str> = mods.iter().filter(|w| *w != type_name).copied().collect();

    let mod_str = if modifier_strs.is_empty() {
        String::new()
    } else {
        format!("{} ", modifier_strs.join(" "))
    };

    // Detect get/set from remainder of line
    let after = &line[line.find(name).unwrap_or(0) + name.len()..];
    let has_get = after.contains("get");
    let has_set = after.contains("set");
    let accessors = match (has_get, has_set) {
        (true, true) => " { get; set; }",
        (true, false) => " { get; }",
        (false, true) => " { set; }",
        _ => "",
    };

    format!("{} {}{} {}{}", access, mod_str, type_name, name, accessors)
}

// endregion

// region: Protocol Package 管理

use agent_skills::{
    discover_personal_agent_skills, list_registered_local_agent_skill_paths, read_agent_skill_resource,
    register_local_agent_skill, unregister_local_agent_skill,
};
pub use agent_skills::{
    discover_personal_agent_skills_in_app_data, list_registered_local_agent_skill_paths_in_app_data,
    register_local_agent_skill_in_app_data, unregister_local_agent_skill_in_app_data, SkillPathScope,
};
#[cfg(test)]
use agent_skills::discover_agent_skills_in_root;

#[derive(serde::Serialize)]
pub struct ProtocolPackageMeta {
    pub name: String,
    pub entry_point: String,
    pub entry_points: Vec<String>,
    pub local_path: String,
}

/// Extract a protocol package ZIP into `.protocols/<slot>/` under the workspace.
/// Returns metadata about the extracted package.
#[tauri::command]
fn extract_protocol_package(
    state: State<WorkspaceState>,
    zip_path: String,
    workspace: Option<String>,
) -> Result<ProtocolPackageMeta, String> {
    let _lock = get_workspace_write_lock().lock().unwrap();
    let workspace = resolve_workspace_root(&state, workspace)?;
    extract_protocol_package_in_workspace(&workspace, Path::new(&zip_path))
}

fn extract_protocol_package_in_workspace(
    workspace: &Path,
    zip: &Path,
) -> Result<ProtocolPackageMeta, String> {
    let extracted = extract_package_archive_in_workspace(workspace, zip)?;
    let entry_points = find_entry_points(&extracted.target_dir);
    if entry_points.is_empty() {
        let _ = fs::remove_dir_all(&extracted.target_dir);
        return Err("协议包必须包含可读取的 SKILL.md（兼容旧包时可使用 program.md）".to_string());
    }
    Ok(ProtocolPackageMeta {
        name: extracted.name,
        entry_point: entry_points[0].clone(),
        entry_points,
        local_path: extracted.local_path,
    })
}

struct ExtractedPackageArchive {
    name: String,
    target_dir: PathBuf,
    local_path: String,
}

/// Both import formats share the same bounded extraction and rollback path.
/// Format-specific validation happens only after bytes are safely staged.
fn extract_package_archive_in_workspace(
    workspace: &Path,
    zip: &Path,
) -> Result<ExtractedPackageArchive, String> {
    const MAX_PROTOCOL_PACKAGE_ENTRIES: usize = 2_048;
    const MAX_PROTOCOL_PACKAGE_BYTES: u64 = 64 * 1024 * 1024;

    if !zip.exists() || !zip.is_file() {
        return Err("ZIP 文件不存在或不是文件".to_string());
    }

    // Read the ZIP archive
    let file = File::open(zip).map_err(|e| format!("无法打开 ZIP 文件: {e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("ZIP 解析失败: {e}"))?;
    if archive.len() == 0 || archive.len() > MAX_PROTOCOL_PACKAGE_ENTRIES {
        return Err(format!(
            "协议包条目数必须在 1..={MAX_PROTOCOL_PACKAGE_ENTRIES} 之间"
        ));
    }
    let mut declared_bytes = 0_u64;
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|e| format!("读取 ZIP 条目失败: {e}"))?;
        declared_bytes = declared_bytes
            .checked_add(entry.size())
            .ok_or_else(|| "协议包解压大小溢出".to_string())?;
        if declared_bytes > MAX_PROTOCOL_PACKAGE_BYTES {
            return Err(format!(
                "协议包解压后不得超过 {} MiB",
                MAX_PROTOCOL_PACKAGE_BYTES / 1024 / 1024
            ));
        }
    }

    // Derive package name from the ZIP filename (without extension)
    let package_name = zip
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "unknown-package".to_string());
    let safe_package_name = package_name
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || character == '-' || character == '_' {
                character
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .chars()
        .take(64)
        .collect::<String>();
    let safe_package_name = if safe_package_name.is_empty() {
        "skill-package".to_string()
    } else {
        safe_package_name
    };

    // A fresh slot must never reuse a prior import or follow a pre-existing link.
    let slot = format!(
        "{}-{}-{:016x}",
        safe_package_name,
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
        rand::random::<u64>(),
    );

    let protocols_dir = workspace.join(".protocols");
    fs::create_dir_all(&protocols_dir).map_err(|e| format!("创建协议目录失败: {e}"))?;
    let canonical_protocols = protocols_dir
        .canonicalize()
        .map_err(|e| format!("无法解析协议目录: {e}"))?;
    ensure_in_workspace(&canonical_protocols, &workspace)?;
    let target_dir = protocols_dir.join(&slot);

    // Create the target directory
    fs::create_dir(&target_dir).map_err(|e| format!("创建目录失败: {e}"))?;

    let extraction = (|| -> Result<(), String> {
        let canonical_target = target_dir
            .canonicalize()
            .map_err(|e| format!("无法解析协议包目录: {e}"))?;
        if !canonical_target.starts_with(&canonical_protocols) {
            return Err("协议包目录越界".to_string());
        }
        let mut written_bytes = 0_u64;
        let mut entry_paths = HashSet::new();
        for i in 0..archive.len() {
            let mut entry = archive
                .by_index(i)
                .map_err(|e| format!("读取 ZIP 条目失败: {e}"))?;

            let entry_name = entry
                .name()
                .map_err(|e| format!("读取 ZIP 条目名称失败: {e}"))?;
            let enclosed = entry
                .enclosed_name()
                .ok_or_else(|| format!("ZIP 条目路径越界: {entry_name}"))?;
            if entry_name.contains('\\')
                || enclosed
                    .components()
                    .any(|component| !matches!(component, Component::Normal(_)))
                || entry
                    .unix_mode()
                    .is_some_and(|mode| mode & 0o170000 == 0o120000)
            {
                return Err(format!("ZIP 条目路径或链接不受支持: {entry_name}"));
            }
            let entry_identity = enclosed.to_string_lossy().to_lowercase();
            if !entry_paths.insert(entry_identity) {
                return Err(format!("ZIP 条目路径重复: {entry_name}"));
            }
            let out_path = target_dir.join(enclosed);
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("创建子目录失败: {e}"))?;
                let canonical_parent = parent
                    .canonicalize()
                    .map_err(|e| format!("无法解析 ZIP 条目父目录: {e}"))?;
                if !canonical_parent.starts_with(&canonical_target) {
                    return Err(format!("ZIP 条目父目录越界: {entry_name}"));
                }
            }

            if entry.is_dir() {
                fs::create_dir_all(&out_path).map_err(|e| format!("创建目录失败: {e}"))?;
            } else {
                let mut outfile =
                    File::create(&out_path).map_err(|e| format!("创建文件失败: {e}"))?;
                let remaining_bytes = MAX_PROTOCOL_PACKAGE_BYTES.saturating_sub(written_bytes);
                let copied =
                    std::io::copy(&mut (&mut entry).take(remaining_bytes + 1), &mut outfile)
                        .map_err(|e| format!("写入文件失败: {e}"))?;
                written_bytes = written_bytes
                    .checked_add(copied)
                    .ok_or_else(|| "协议包实际解压大小溢出".to_string())?;
                if written_bytes > MAX_PROTOCOL_PACKAGE_BYTES {
                    return Err(format!(
                        "协议包解压后不得超过 {} MiB",
                        MAX_PROTOCOL_PACKAGE_BYTES / 1024 / 1024
                    ));
                }
            }
        }

        Ok(())
    })();
    if let Err(error) = extraction {
        let _ = fs::remove_dir_all(&target_dir);
        return Err(error);
    }

    // Compute the relative path from workspace
    let local_path = target_dir
        .strip_prefix(&workspace)
        .unwrap_or(&target_dir)
        .to_string_lossy()
        .to_string();

    Ok(ExtractedPackageArchive {
        name: package_name,
        target_dir,
        local_path,
    })
}

/// Discover every Skill entry, including those in repository ZIP wrappers.
/// Legacy packages without SKILL.md keep a single preferred program.md entry.
fn find_entry_points(dir: &Path) -> Vec<String> {
    let mut matches = WalkDir::new(dir)
        .min_depth(1)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_file())
        .filter_map(|entry| {
            let file_name = entry.file_name().to_string_lossy();
            let rank = if file_name.eq_ignore_ascii_case("SKILL.md") {
                0_u8
            } else if file_name.eq_ignore_ascii_case("program.md") {
                1_u8
            } else {
                return None;
            };
            let relative = entry.path().strip_prefix(dir).ok()?.to_path_buf();
            let depth = relative.components().count();
            Some((rank, depth, relative))
        })
        .collect::<Vec<_>>();
    matches.sort_by(|left, right| {
        left.0
            .cmp(&right.0)
            .then(left.1.cmp(&right.1))
            .then(left.2.cmp(&right.2))
    });
    let has_skills = matches.first().is_some_and(|(rank, _, _)| *rank == 0);
    matches
        .into_iter()
        .filter(|(rank, _, _)| !has_skills || *rank == 0)
        .take(if has_skills { usize::MAX } else { 1 })
        .map(|(_, _, relative)| relative.to_string_lossy().replace('\\', "/"))
        .collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HookCommandOutput {
    stdout: String,
    stderr: String,
    exit_code: i32,
    timed_out: bool,
}

#[tauri::command]
fn run_hook_command(
    state: State<WorkspaceState>,
    command: String,
    input: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<HookCommandOutput, String> {
    let workspace = state.get_root()?;
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err("Hook 命令不能为空".to_string());
    }
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(4_000).clamp(100, 60_000));
    let output = run_workspace_shell_command(
        &workspace,
        &workspace,
        trimmed.to_string(),
        input,
        timeout,
        None,
    )
    .map_err(|e| format!("Hook 命令执行失败: {e}"))?;

    Ok(HookCommandOutput {
        stdout: output.stdout,
        stderr: output.stderr,
        exit_code: output.exit_code,
        timed_out: output.timed_out,
    })
}

fn user_home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(PathBuf::from))
}

fn candidate_python_binaries() -> Vec<String> {
    let mut candidates: Vec<String> = Vec::new();

    for key in ["CODEX_PYTHON", "PYTHON_EXECUTABLE"] {
        if let Some(value) = std::env::var_os(key) {
            let candidate = PathBuf::from(value).to_string_lossy().to_string();
            if !candidate.trim().is_empty() && !candidates.contains(&candidate) {
                candidates.push(candidate);
            }
        }
    }

    if let Some(home) = user_home_dir() {
        let runtime_bin = home
            .join(".cache")
            .join("codex-runtimes")
            .join("codex-primary-runtime")
            .join("dependencies")
            .join("python")
            .join("bin");
        for name in ["python3", "python", "python3.12"] {
            let candidate = runtime_bin.join(name);
            if candidate.exists() {
                let text = candidate.to_string_lossy().to_string();
                if !candidates.contains(&text) {
                    candidates.push(text);
                }
            }
        }
    }

    for fallback in ["python3", "python"] {
        let text = fallback.to_string();
        if !candidates.contains(&text) {
            candidates.push(text);
        }
    }

    candidates
}

fn run_document_reader_with_python(
    python_bin: &str,
    workspace: &Path,
    payload: &Value,
) -> Result<Value, String> {
    let mut process = ProcessCommand::new(python_bin);
    process
        .arg("-c")
        .arg(DOCUMENT_READER_SCRIPT)
        .current_dir(workspace)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUTF8", "1");

    let mut child = process
        .spawn()
        .map_err(|e| format!("无法启动 Python 解析器 `{python_bin}`: {e}"))?;

    if let Some(stdin) = child.stdin.as_mut() {
        let input =
            serde_json::to_vec(payload).map_err(|e| format!("无法序列化文档读取参数: {e}"))?;
        stdin
            .write_all(&input)
            .map_err(|e| format!("无法写入文档读取请求: {e}"))?;
    }
    let _ = child.stdin.take();

    let output = child
        .wait_with_output()
        .map_err(|e| format!("等待文档解析器输出失败: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let details = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            "unknown error".to_string()
        };
        return Err(format!("文档解析器执行失败: {details}"));
    }

    serde_json::from_slice(&output.stdout).map_err(|e| {
        let stdout = String::from_utf8_lossy(&output.stdout);
        format!("文档解析器返回了无效 JSON: {e}. Output: {stdout}")
    })
}

fn run_document_reader(workspace: &Path, payload: &Value) -> Result<Value, String> {
    let mut failures: Vec<String> = Vec::new();

    for python_bin in candidate_python_binaries() {
        match run_document_reader_with_python(&python_bin, workspace, payload) {
            Ok(value) => return Ok(value),
            Err(error) => failures.push(format!("{python_bin}: {error}")),
        }
    }

    Err(format!(
        "无法找到可用的文档解析 Python 运行时。已尝试: {}",
        failures.join(" | ")
    ))
}

#[tauri::command]
fn read_document(
    state: State<WorkspaceState>,
    path: String,
    max_chars: Option<usize>,
    max_blocks: Option<usize>,
    row_offset: Option<usize>,
    max_rows: Option<usize>,
    sheet: Option<String>,
    workspace: Option<String>,
    full_access: Option<bool>,
) -> Result<Value, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let workspace = file_tool_root(&workspace, &path, full_access);
    let real_path = resolve_existing_path(&path, workspace)?;
    if !real_path.is_file() {
        return Err("read_document 目标不是文件".to_string());
    }

    let resolved_max_chars = max_chars.unwrap_or(6_000).clamp(500, 20_000);
    let resolved_max_blocks = max_blocks.unwrap_or(24).clamp(1, 100);
    let has_tabular_window = sheet.is_some() || row_offset.unwrap_or(0) > 0 || max_rows.is_some();
    let ext = real_path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    if !has_tabular_window
        && matches!(
            ext.as_str(),
            "epub" | "pptx" | "pdf" | "docx" | "xlsx" | "csv" | "tsv" | "html" | "htm" | "md" | "markdown" | "txt" | "rst"
        )
    {
        let fallback_ws = workspace.to_path_buf();
        return knowledge::extractor::extract_document_native_first(
            &real_path,
            resolved_max_chars,
            resolved_max_blocks,
            |fallback_path| {
                let payload = json!({
                    "command": "read_document",
                    "workspaceRoot": fallback_ws.to_string_lossy().to_string(),
                    "path": fallback_path.to_string_lossy().to_string(),
                    "maxChars": resolved_max_chars,
                    "maxBlocks": resolved_max_blocks,
                });
                run_document_reader(&fallback_ws, &payload)
            },
        );
    }

    let payload = json!({
        "command": "read_document",
        "workspaceRoot": workspace.to_string_lossy().to_string(),
        "path": real_path.to_string_lossy().to_string(),
        "maxChars": resolved_max_chars,
        "maxBlocks": resolved_max_blocks,
        "rowOffset": row_offset.unwrap_or(0),
        "maxRows": max_rows,
        "sheet": sheet,
    });

    run_document_reader(workspace, &payload)
}

#[tauri::command]
fn analyze_tabular_document(
    state: State<WorkspaceState>,
    path: String,
    sheet: Option<String>,
    max_columns: Option<usize>,
    sample_rows: Option<usize>,
    focus_columns: Option<String>,
    workspace: Option<String>,
    full_access: Option<bool>,
) -> Result<Value, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let workspace = file_tool_root(&workspace, &path, full_access);
    let real_path = resolve_existing_path(&path, workspace)?;
    if !real_path.is_file() {
        return Err("analyze_tabular_document 目标不是文件".to_string());
    }

    let payload = json!({
        "command": "analyze_tabular_document",
        "workspaceRoot": workspace.to_string_lossy().to_string(),
        "path": real_path.to_string_lossy().to_string(),
        "sheet": sheet,
        "maxColumns": max_columns.unwrap_or(40).clamp(1, 200),
        "sampleRows": sample_rows.unwrap_or(5).clamp(1, 20),
        "focusColumns": focus_columns,
    });

    run_document_reader(workspace, &payload)
}

#[tauri::command]
fn query_tabular_document(
    state: State<WorkspaceState>,
    path: String,
    sheet: Option<String>,
    select_columns: Option<String>,
    filters: Option<String>,
    filter_logic: Option<String>,
    group_by: Option<String>,
    aggregations: Option<String>,
    sort_by: Option<String>,
    row_offset: Option<usize>,
    limit: Option<usize>,
    workspace: Option<String>,
    full_access: Option<bool>,
) -> Result<Value, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let workspace = file_tool_root(&workspace, &path, full_access);
    let real_path = resolve_existing_path(&path, workspace)?;
    if !real_path.is_file() {
        return Err("query_tabular_document 目标不是文件".to_string());
    }

    let payload = json!({
        "command": "query_tabular_document",
        "workspaceRoot": workspace.to_string_lossy().to_string(),
        "path": real_path.to_string_lossy().to_string(),
        "sheet": sheet,
        "selectColumns": select_columns,
        "filters": filters,
        "filterLogic": filter_logic.unwrap_or_else(|| "and".to_string()),
        "groupBy": group_by,
        "aggregations": aggregations,
        "sortBy": sort_by,
        "rowOffset": row_offset.unwrap_or(0),
        "limit": limit.unwrap_or(50).clamp(1, 500),
    });

    run_document_reader(workspace, &payload)
}

#[tauri::command]
fn index_workspace_documents(
    state: State<WorkspaceState>,
    path: Option<String>,
    max_files: Option<usize>,
    max_chars_per_file: Option<usize>,
    extensions: Option<String>,
    workspace: Option<String>,
) -> Result<Value, String> {
    let workspace = resolve_workspace_root(&state, workspace)?;
    let requested_path = path.unwrap_or_else(|| ".".to_string());
    let real_path = resolve_existing_path(&requested_path, &workspace)?;
    if !real_path.is_dir() {
        return Err("index_workspace_documents 目标不是目录".to_string());
    }

    let payload = json!({
        "command": "index_workspace_documents",
        "workspaceRoot": workspace.to_string_lossy().to_string(),
        "path": real_path.to_string_lossy().to_string(),
        "maxFiles": max_files.unwrap_or(8).clamp(1, 100),
        "maxCharsPerFile": max_chars_per_file.unwrap_or(700).clamp(200, 10_000),
        "extensions": extensions,
    });

    run_document_reader(&workspace, &payload)
}

fn knowledge_app_data_dir(
    app: &AppHandle,
    state: &State<'_, WorkspaceState>,
) -> Result<PathBuf, String> {
    let directory = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    let mut roots = HashSet::new();
    roots.insert(state.get_root()?);
    if let Ok(store) = open_project_session_store(app) {
        for record in store
            .list_all_session_snapshots()
            .map_err(project_session_store_error)?
        {
            if record.workspace != "__MAIN_GLOBAL_CHAT__" {
                roots.insert(PathBuf::from(record.workspace));
            }
        }
    }
    for root in roots {
        knowledge::migration::migrate_legacy_root(&directory, &root.join(".MAIN"))?;
    }
    Ok(directory)
}

fn resolve_knowledge_import_path(
    state: &State<WorkspaceState>,
    path: &str,
    workspace: Option<String>,
) -> Result<PathBuf, String> {
    let candidate = PathBuf::from(path);
    if candidate.is_absolute() {
        return candidate
            .canonicalize()
            .map_err(|error| format!("解析知识库源文件失败 {}: {error}", candidate.display()));
    }
    let workspace = resolve_workspace_root(state, workspace)?;
    resolve_existing_path(path, &workspace)
}

fn extract_document_for_knowledge(storage_path: &Path) -> Result<Value, String> {
    let workspace_root = storage_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();
    knowledge::extractor::extract_document_native_first(
        storage_path,
        5_000_000,
        20_000,
        |fallback_path| {
            let payload = json!({
                "command": "read_document",
                "workspaceRoot": workspace_root.to_string_lossy().to_string(),
                "path": fallback_path.to_string_lossy().to_string(),
                "maxChars": 5_000_000,
                "maxBlocks": 20_000,
            });
            run_document_reader(&workspace_root, &payload)
        },
    )
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct KnowledgeBatchImportResult {
    base: knowledge::KnowledgeBase,
    imported: usize,
    deduped: usize,
    failed: usize,
    skipped: usize,
    errors: Vec<String>,
}

fn is_binary_document_url_path(url: &url::Url) -> Option<&'static str> {
    let path = url.path().to_ascii_lowercase();
    for (suffix, ext) in [
        (".pdf", ".pdf"),
        (".epub", ".epub"),
        (".docx", ".docx"),
        (".pptx", ".pptx"),
        (".xlsx", ".xlsx"),
    ] {
        if path.ends_with(suffix) {
            return Some(ext);
        }
    }
    None
}

fn binary_document_ext_from_content_type(content_type: &str) -> Option<&'static str> {
    let lower = content_type.to_ascii_lowercase();
    if lower.contains("application/pdf") {
        Some(".pdf")
    } else if lower.contains("application/epub+zip") {
        Some(".epub")
    } else if lower.contains("wordprocessingml.document") {
        Some(".docx")
    } else if lower.contains("presentationml.presentation") {
        Some(".pptx")
    } else if lower.contains("spreadsheetml.sheet") {
        Some(".xlsx")
    } else {
        None
    }
}

fn binary_document_ext_from_magic(bytes: &[u8], hint: Option<&'static str>) -> Option<&'static str> {
    if bytes.starts_with(b"%PDF-") {
        return Some(".pdf");
    }
    if bytes.starts_with(b"PK\x03\x04") {
        if let Some(ext @ (".epub" | ".docx" | ".pptx" | ".xlsx")) = hint {
            return Some(ext);
        }
        // Check for uncompressed EPUB mimetype marker near start of zip.
        if bytes.len() > 64 && bytes[..bytes.len().min(128)].windows(20).any(|w| w == b"application/epub+zip") {
            return Some(".epub");
        }
    }
    hint
}

fn copy_knowledge_source_to_store(
    app_data_dir: &Path,
    kb_id: &str,
    source_path: &Path,
) -> Result<PathBuf, String> {
    knowledge::get_knowledge_base(app_data_dir, kb_id)?;
    if !source_path.is_file() {
        return Err("知识库导入目标不是文件".to_string());
    }
    let hash = knowledge::file_hash(source_path)?;
    let file_name = source_path
        .file_name()
        .and_then(|name| name.to_str())
        .map(knowledge::sanitize_file_name)
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "source".to_string());
    let target_dir = knowledge::source_storage_dir(app_data_dir, kb_id);
    fs::create_dir_all(&target_dir)
        .map_err(|error| format!("创建知识库源文件目录失败 {}: {error}", target_dir.display()))?;
    let target_path = target_dir.join(format!("{hash}_{file_name}"));
    if !target_path.exists() {
        fs::copy(source_path, &target_path).map_err(|error| {
            format!(
                "复制知识库源文件失败 {} -> {}: {error}",
                source_path.display(),
                target_path.display()
            )
        })?;
    }
    Ok(target_path)
}

#[tauri::command]
fn knowledge_list_bases(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
) -> Result<Vec<knowledge::KnowledgeBase>, String> {
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;
    knowledge::list_knowledge_bases(&app_data_dir)
}

#[tauri::command]
fn knowledge_create_base(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    name: String,
    description: Option<String>,
) -> Result<knowledge::KnowledgeBase, String> {
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;
    let name = name.trim();
    if name.is_empty() {
        return Err("知识库名称不能为空".to_string());
    }
    knowledge::create_knowledge_base(&app_data_dir, name, description.as_deref().unwrap_or(""))
}

#[tauri::command]
fn knowledge_set_base_enabled(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    kb_id: String,
    enabled: bool,
) -> Result<knowledge::KnowledgeBase, String> {
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;
    knowledge::set_knowledge_base_enabled(&app_data_dir, &kb_id, enabled)
}

#[tauri::command]
fn knowledge_delete_base(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    kb_id: String,
) -> Result<(), String> {
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;
    knowledge::delete_knowledge_base(&app_data_dir, &kb_id)
}

#[tauri::command]
fn knowledge_list_sources(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    kb_id: String,
) -> Result<Vec<knowledge::KnowledgeSource>, String> {
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;
    knowledge::list_sources(&app_data_dir, &kb_id)
}

#[tauri::command]
async fn knowledge_import_source(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    kb_id: String,
    path: String,
    workspace: Option<String>,
) -> Result<knowledge::KnowledgeImportResult, String> {
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;
    if let Some(ref workspace) = workspace {
        knowledge::migration::migrate_legacy_root(
            &app_data_dir,
            &PathBuf::from(workspace).join(".MAIN"),
        )?;
    }
    let source_path = resolve_knowledge_import_path(&state, &path, workspace)?;
    let storage_path = copy_knowledge_source_to_store(&app_data_dir, &kb_id, &source_path)?;
    tokio::task::spawn_blocking(move || {
        let extracted = match extract_document_for_knowledge(&storage_path) {
            Ok(extracted) => extracted,
            Err(error) => {
                knowledge::record_source_failure(
                    &app_data_dir,
                    &kb_id,
                    &source_path,
                    &storage_path,
                    &error,
                )?;
                return Err(error);
            }
        };
        knowledge::index_extracted_source(
            &app_data_dir,
            &kb_id,
            &source_path,
            &storage_path,
            &extracted,
            false,
        )
    })
    .await
    .map_err(|e| format!("知识库导入任务异常: {e}"))?
}

fn should_skip_knowledge_walk_dir(entry: &walkdir::DirEntry) -> bool {
    if entry.depth() == 0 {
        return false;
    }
    if !entry.file_type().is_dir() {
        return false;
    }
    let name = entry.file_name().to_string_lossy();
    name.starts_with('.')
        || matches!(
            name.as_ref(),
            "node_modules" | "target" | "dist" | "build" | "__pycache__" | "Library" | "Temp" | "Obj" | "obj" | "bin"
        )
}

#[tauri::command]
async fn knowledge_import_sources(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    kb_id: String,
    paths: Vec<String>,
    workspace: Option<String>,
) -> Result<KnowledgeBatchImportResult, String> {
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;
    if let Some(ref ws) = workspace {
        knowledge::migration::migrate_legacy_root(&app_data_dir, &PathBuf::from(ws).join(".MAIN"))?;
    }
    knowledge::get_knowledge_base(&app_data_dir, &kb_id)?;
    set_import_cancelled(&kb_id, false);

    let mut files: Vec<PathBuf> = Vec::new();
    let mut skipped = 0usize;
    let mut seen_files: HashSet<PathBuf> = HashSet::new();

    for raw_path in paths {
        let resolved = match resolve_knowledge_import_path(&state, &raw_path, workspace.clone()) {
            Ok(p) => p,
            Err(_) => {
                skipped += 1;
                continue;
            }
        };
        if resolved.is_file() {
            let ext = resolved
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("");
            if knowledge::extractor::is_supported_extension(ext) && seen_files.insert(resolved.clone()) {
                files.push(resolved);
            } else {
                skipped += 1;
            }
        } else if resolved.is_dir() {
            let walker = walkdir::WalkDir::new(&resolved)
                .into_iter()
                .filter_entry(|e| !should_skip_knowledge_walk_dir(e));
            for entry in walker.flatten() {
                if !entry.file_type().is_file() {
                    continue;
                }
                let p = entry.path().to_path_buf();
                let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("");
                if knowledge::extractor::is_supported_extension(ext) && seen_files.insert(p.clone()) {
                    files.push(p);
                } else {
                    skipped += 1;
                }
            }
        }
    }

    let total = files.len();
    let mut imported = 0usize;
    let mut deduped = 0usize;
    let mut failed = 0usize;
    let mut errors = Vec::new();
    let mut cancelled = false;

    for (idx, source_path) in files.into_iter().enumerate() {
        if is_import_cancelled(&kb_id) {
            cancelled = true;
            break;
        }
        let file_name = source_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("source")
            .to_string();
        let _ = app.emit(
            "knowledge-import-progress",
            json!({
                "kbId": kb_id,
                "status": "importing",
                "fileName": file_name,
                "current": idx + 1,
                "total": total,
            }),
        );
        let storage_path = match copy_knowledge_source_to_store(&app_data_dir, &kb_id, &source_path) {
            Ok(p) => p,
            Err(err) => {
                failed += 1;
                errors.push(format!("{file_name}: {err}"));
                continue;
            }
        };
        let app_data_clone = app_data_dir.clone();
        let kb_id_clone = kb_id.clone();
        let src_clone = source_path.clone();
        let st_clone = storage_path.clone();
        let outcome = tokio::task::spawn_blocking(move || {
            let extracted = match extract_document_for_knowledge(&st_clone) {
                Ok(val) => val,
                Err(error) => {
                    let _ = knowledge::record_source_failure(
                        &app_data_clone,
                        &kb_id_clone,
                        &src_clone,
                        &st_clone,
                        &error,
                    );
                    return Err(error);
                }
            };
            knowledge::index_extracted_source(
                &app_data_clone,
                &kb_id_clone,
                &src_clone,
                &st_clone,
                &extracted,
                false,
            )
        })
        .await
        .map_err(|e| format!("导入任务异常: {e}"))?;

        match outcome {
            Ok(res) => {
                if res.deduped {
                    deduped += 1;
                } else {
                    imported += 1;
                }
            }
            Err(err) => {
                failed += 1;
                errors.push(format!("{file_name}: {err}"));
            }
        }
    }

    let final_status = if cancelled {
        "cancelled"
    } else if failed > 0 && imported == 0 && deduped == 0 {
        "error"
    } else {
        "done"
    };
    let _ = app.emit(
        "knowledge-import-progress",
        json!({
            "kbId": kb_id,
            "status": final_status,
            "current": total,
            "total": total,
            "error": errors.first(),
        }),
    );

    let base = knowledge::get_knowledge_base(&app_data_dir, &kb_id)?;
    Ok(KnowledgeBatchImportResult {
        base,
        imported,
        deduped,
        failed,
        skipped,
        errors,
    })
}

#[tauri::command]
fn knowledge_cancel_import(kb_id: String) -> Result<(), String> {
    set_import_cancelled(&kb_id, true);
    Ok(())
}

#[tauri::command]
fn knowledge_delete_source(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    kb_id: String,
    source_id: String,
) -> Result<knowledge::KnowledgeBase, String> {
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;
    knowledge::delete_source(&app_data_dir, &kb_id, &source_id)
}

#[tauri::command]
async fn knowledge_reindex_source(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    kb_id: String,
    source_id: String,
) -> Result<knowledge::KnowledgeImportResult, String> {
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;
    let stored = knowledge::get_stored_source(&app_data_dir, &kb_id, &source_id)?;
    if !stored.storage_path.exists() {
        let error = "知识库来源副本不存在，未能重新索引";
        knowledge::mark_source_failure(&app_data_dir, &kb_id, &stored.source.id, error)?;
        return Err(error.into());
    }
    let expected_root = knowledge::source_storage_dir(&app_data_dir, &kb_id)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let actual = stored
        .storage_path
        .canonicalize()
        .map_err(|e| e.to_string())?;
    if !actual.starts_with(&expected_root) {
        return Err("KNOWLEDGE_UNTRUSTED_SOURCE_PATH".into());
    }
    tokio::task::spawn_blocking(move || {
        let mut extracted = match extract_document_for_knowledge(&actual) {
            Ok(extracted) => extracted,
            Err(error) => {
                knowledge::mark_source_failure(&app_data_dir, &kb_id, &stored.source.id, &error)?;
                return Err(error);
            }
        };
        if knowledge::file_hash(&actual)? == stored.source.hash {
            if let Some(previous) = stored.source.metadata.get("metadata") {
                if let Some(metadata) = extracted.as_object_mut() {
                    let mut merged = previous.clone();
                    if let (Some(prev_obj), Some(new_obj)) = (
                        merged.as_object_mut(),
                        metadata.get("metadata").and_then(Value::as_object),
                    ) {
                        for (k, v) in new_obj {
                            prev_obj.insert(k.clone(), v.clone());
                        }
                        prev_obj.remove("importError");
                    }
                    metadata.insert("metadata".into(), merged);
                }
            }
        }
        let original_path = PathBuf::from(&stored.source.original_path);
        knowledge::index_extracted_source(
            &app_data_dir,
            &kb_id,
            &original_path,
            &stored.storage_path,
            &extracted,
            true,
        )
    })
    .await
    .map_err(|e| format!("重新索引任务异常: {e}"))?
}

#[tauri::command]
fn knowledge_inspect_source(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    kb_id: String,
    source_id: String,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<knowledge::KnowledgeSourceInspection, String> {
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;
    knowledge::inspect_source(
        &app_data_dir,
        &kb_id,
        &source_id,
        offset.unwrap_or(0),
        limit.unwrap_or(10),
    )
}

#[tauri::command]
fn knowledge_get_embedding_config(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
) -> Result<knowledge::embeddings::KnowledgeEmbeddingConfigView, String> {
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;
    let cfg = knowledge::embeddings::load_embedding_config(&app_data_dir);
    Ok(knowledge::embeddings::KnowledgeEmbeddingConfigView::from(&cfg))
}

#[tauri::command]
fn knowledge_set_embedding_config(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    enabled: bool,
    endpoint: String,
    model: String,
    api_key: Option<String>,
    clear_api_key: Option<bool>,
) -> Result<knowledge::embeddings::KnowledgeEmbeddingConfigView, String> {
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;
    knowledge::embeddings::save_embedding_config(
        &app_data_dir,
        enabled,
        endpoint,
        model,
        api_key,
        clear_api_key.unwrap_or(false),
    )
}

#[tauri::command]
async fn knowledge_generate_embeddings(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    kb_id: String,
    force: Option<bool>,
) -> Result<knowledge::KnowledgeBase, String> {
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;
    let cfg = knowledge::embeddings::load_embedding_config(&app_data_dir);
    if !cfg.enabled || cfg.endpoint.trim().is_empty() || cfg.model.trim().is_empty() {
        return Err("请先启用并配置语义向量模型的 Endpoint 与模型名称。".into());
    }
    knowledge::get_knowledge_base(&app_data_dir, &kb_id)?;
    set_import_cancelled(&kb_id, false);
    let pending = knowledge::list_chunks_for_embedding(&app_data_dir, &kb_id, force.unwrap_or(false))?;
    let total = pending.len();
    if total == 0 {
        let _ = app.emit(
            "knowledge-embedding-progress",
            json!({ "kbId": kb_id, "current": 0, "total": 0, "status": "done" }),
        );
        return knowledge::get_knowledge_base(&app_data_dir, &kb_id);
    }

    let mut completed = 0usize;
    for batch in pending.chunks(16) {
        if is_import_cancelled(&kb_id) {
            let _ = app.emit(
                "knowledge-embedding-progress",
                json!({ "kbId": kb_id, "current": completed, "total": total, "status": "cancelled" }),
            );
            return Err("向量生成已取消".into());
        }
        let texts: Vec<String> = batch.iter().map(|(_, t)| t.clone()).collect();
        let vectors = knowledge::embeddings::embed_texts(&cfg, &texts).await?;
        let updates: Vec<(String, Vec<f32>)> = batch
            .iter()
            .zip(vectors.into_iter())
            .map(|((id, _), v)| (id.clone(), v))
            .collect();
        knowledge::store_chunk_embeddings(&app_data_dir, &kb_id, &cfg.model, &updates)?;
        completed += updates.len();
        let _ = app.emit(
            "knowledge-embedding-progress",
            json!({ "kbId": kb_id, "current": completed, "total": total, "status": "embedding" }),
        );
    }
    let _ = app.emit(
        "knowledge-embedding-progress",
        json!({ "kbId": kb_id, "current": total, "total": total, "status": "done" }),
    );
    knowledge::get_knowledge_base(&app_data_dir, &kb_id)
}

use std::collections::VecDeque;

static CANCELLED_IMPORTS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn is_import_cancelled(kb_id: &str) -> bool {
    if let Some(set_mutex) = CANCELLED_IMPORTS.get() {
        if let Ok(set) = set_mutex.lock() {
            return set.contains(kb_id);
        }
    }
    false
}

fn set_import_cancelled(kb_id: &str, cancelled: bool) {
    let set_mutex = CANCELLED_IMPORTS.get_or_init(|| Mutex::new(HashSet::new()));
    if let Ok(mut set) = set_mutex.lock() {
        if cancelled {
            set.insert(kb_id.to_string());
        } else {
            set.remove(kb_id);
        }
    }
}

#[tauri::command]
fn knowledge_cancel_import_url(kb_id: String) -> Result<(), String> {
    set_import_cancelled(&kb_id, true);
    Ok(())
}

#[tauri::command]
async fn knowledge_import_url(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    kb_id: String,
    url: String,
    recursive: bool,
    max_depth: Option<usize>,
    max_pages: Option<usize>,
) -> Result<knowledge::KnowledgeBase, String> {
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;

    knowledge::get_knowledge_base(&app_data_dir, &kb_id)?;
    // Clear cancel flag
    set_import_cancelled(&kb_id, false);

    let mut entry_url = url::Url::parse(&url).map_err(|e| format!("无效的 URL: {e}"))?;

    // Normalize path trailing slash for directory listings (e.g. without trailing slash)
    if !entry_url.path().ends_with('/')
        && !entry_url
            .path()
            .split('/')
            .last()
            .unwrap_or("")
            .contains('.')
    {
        let mut new_path = entry_url.path().to_string();
        new_path.push('/');
        entry_url.set_path(&new_path);
    }

    // Calculate folder prefix
    let mut prefix = entry_url.to_string();
    if let Some(last_slash_idx) = prefix.rfind('/') {
        prefix.truncate(last_slash_idx + 1);
    }

    let depth_limit = if recursive {
        max_depth.unwrap_or(2).clamp(1, 3)
    } else {
        1
    };
    let page_limit = if recursive {
        max_pages.unwrap_or(50).clamp(1, 100)
    } else {
        1
    };

    let mut queue = VecDeque::new();
    queue.push_back((entry_url.clone(), 1));

    let mut visited = HashSet::new();
    let mut import_errors: Vec<String> = Vec::new();
    let mut queued = HashSet::new();
    queued.insert(url.clone());

    // Unity ScriptReference TOC Loader Optimization
    if recursive
        && entry_url
            .path()
            .to_ascii_lowercase()
            .contains("/scriptreference")
    {
        if let Ok(toc_url) = entry_url.join("docdata/toc.json") {
            record_debug_log(
                &app,
                "info",
                "knowledge",
                format!("检测到 Unity ScriptReference，尝试加载 TOC: {}", toc_url),
            );
            if let Ok(fetched_toc) = web_search::fetch_page_raw(toc_url.as_str()).await {
                let link_re = Regex::new(r#""link":"([^"]+)""#).unwrap();
                for caps in link_re.captures_iter(&fetched_toc.content) {
                    let link = &caps[1];
                    if link != "null" && link != "toc" {
                        if let Ok(mut resolved) = entry_url.join(&format!("{}.html", link)) {
                            resolved.set_fragment(None);
                            let link_str = resolved.to_string();
                            if !queued.contains(&link_str)
                                && visited.len() + queue.len() < page_limit
                            {
                                queued.insert(link_str);
                                queue.push_back((resolved, 1)); // Queue to crawl at depth 1
                            }
                        }
                    }
                }
            }
        }
    }

    while let Some((current_url, depth)) = queue.pop_front() {
        if is_import_cancelled(&kb_id) {
            record_debug_log(
                &app,
                "info",
                "knowledge",
                format!("网页导入任务被取消: {}", kb_id),
            );
            break;
        }

        let url_str = current_url.to_string();
        visited.insert(url_str.clone());

        // Emit progress
        let _ = app.emit(
            "knowledge-import-progress",
            json!({
                "kbId": kb_id,
                "status": "fetching",
                "url": url_str,
                "current": visited.len(),
                "total": visited.len() + queue.len(),
            }),
        );

        // If the URL points to a binary document (PDF/EPUB/DOCX/PPTX/XLSX), fetch raw bytes and parse natively.
        if let Some(hint_ext) = is_binary_document_url_path(&current_url) {
            match web_search::fetch_url_raw_bytes(&url_str, 50 * 1024 * 1024).await {
                Ok(raw) => {
                    if raw.truncated {
                        import_errors.push(format!("{url_str}: 文件超过 50 MB 限制"));
                        continue;
                    }
                    let ext = binary_document_ext_from_magic(
                        &raw.bytes,
                        binary_document_ext_from_content_type(&raw.content_type).or(Some(hint_ext)),
                    )
                    .unwrap_or(hint_ext);
                    let hash = {
                        use sha2::{Digest, Sha256};
                        let digest = Sha256::digest(&raw.bytes);
                        digest.iter().take(12).map(|b| format!("{b:02x}")).collect::<String>()
                    };
                    let url_name = current_url
                        .path_segments()
                        .and_then(|s| s.last())
                        .map(knowledge::sanitize_file_name)
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| format!("document{ext}"));
                    let file_name = if url_name.to_ascii_lowercase().ends_with(ext) {
                        format!("{hash}_{url_name}")
                    } else {
                        format!("{hash}_{url_name}{ext}")
                    };
                    let target_dir = knowledge::source_storage_dir(&app_data_dir, &kb_id);
                    if let Err(e) = fs::create_dir_all(&target_dir) {
                        import_errors.push(format!("创建目录失败: {e}"));
                        continue;
                    }
                    let storage_path = target_dir.join(&file_name);
                    if let Err(e) = fs::write(&storage_path, &raw.bytes) {
                        import_errors.push(format!("写入文件失败: {e}"));
                        continue;
                    }
                    let app_data_clone = app_data_dir.clone();
                    let kb_id_clone = kb_id.clone();
                    let url_clone = url_str.clone();
                    let st_clone = storage_path.clone();
                    let outcome = tokio::task::spawn_blocking(move || {
                        let mut extracted = match extract_document_for_knowledge(&st_clone) {
                            Ok(val) => val,
                            Err(err) => {
                                let _ = knowledge::record_source_failure(
                                    &app_data_clone,
                                    &kb_id_clone,
                                    Path::new(&url_clone),
                                    &st_clone,
                                    &err,
                                );
                                return Err(err);
                            }
                        };
                        if let Some(obj) = extracted.as_object_mut() {
                            let meta = obj.entry("metadata").or_insert_with(|| json!({}));
                            if let Some(meta_obj) = meta.as_object_mut() {
                                meta_obj.insert("sourceUrl".into(), Value::String(url_clone.clone()));
                            }
                        }
                        knowledge::index_extracted_source(
                            &app_data_clone,
                            &kb_id_clone,
                            Path::new(&url_clone),
                            &st_clone,
                            &extracted,
                            true,
                        )
                    })
                    .await
                    .map_err(|e| format!("远程文档解析异常: {e}"))?;
                    if let Err(err) = outcome {
                        import_errors.push(err);
                    }
                }
                Err(err) => {
                    import_errors.push(err);
                }
            }
            continue;
        }

        match web_search::fetch_page_raw(&url_str).await {
            Ok(fetched) => {
                // Guard against binary PDF/EPUB/Office URLs without a file extension in the path.
                if let Some(bin_ext) = binary_document_ext_from_content_type(&fetched.content_type) {
                    if let Ok(raw) = web_search::fetch_url_raw_bytes(&url_str, 50 * 1024 * 1024).await {
                        if raw.truncated {
                            import_errors.push(format!("{url_str}: 文件超过 50 MB 限制"));
                            continue;
                        }
                        let ext = binary_document_ext_from_magic(&raw.bytes, Some(bin_ext)).unwrap_or(bin_ext);
                        let hash = {
                            use sha2::{Digest, Sha256};
                            let digest = Sha256::digest(&raw.bytes);
                            digest.iter().take(12).map(|b| format!("{b:02x}")).collect::<String>()
                        };
                        let target_dir = knowledge::source_storage_dir(&app_data_dir, &kb_id);
                        if let Err(e) = fs::create_dir_all(&target_dir) {
                            import_errors.push(format!("创建目录失败: {e}"));
                            continue;
                        }
                        let storage_path = target_dir.join(format!("{hash}_document{ext}"));
                        if let Err(e) = fs::write(&storage_path, &raw.bytes) {
                            import_errors.push(format!("写入文件失败: {e}"));
                            continue;
                        }
                        let app_data_clone = app_data_dir.clone();
                        let kb_id_clone = kb_id.clone();
                        let url_clone = url_str.clone();
                        let st_clone = storage_path.clone();
                        let outcome = tokio::task::spawn_blocking(move || {
                            let mut extracted = extract_document_for_knowledge(&st_clone)?;
                            if let Some(obj) = extracted.as_object_mut() {
                                let meta = obj.entry("metadata").or_insert_with(|| json!({}));
                                if let Some(meta_obj) = meta.as_object_mut() {
                                    meta_obj.insert("sourceUrl".into(), Value::String(url_clone.clone()));
                                }
                            }
                            knowledge::index_extracted_source(
                                &app_data_clone,
                                &kb_id_clone,
                                Path::new(&url_clone),
                                &st_clone,
                                &extracted,
                                true,
                            )
                        })
                        .await
                        .map_err(|e| format!("远程文档解析异常: {e}"))?;
                        if let Err(err) = outcome {
                            import_errors.push(err);
                        }
                        continue;
                    }
                }
                // Determine file name & path
                let content_bytes = fetched.content.as_bytes();
                let hash = {
                    use sha2::{Digest, Sha256};
                    let digest = Sha256::digest(content_bytes);
                    digest
                        .iter()
                        .take(12)
                        .map(|b| format!("{b:02x}"))
                        .collect::<String>()
                };
                let sanitized_title = knowledge::sanitize_file_name(&fetched.title);
                let file_name = if sanitized_title.is_empty() {
                    format!("{hash}.md")
                } else {
                    format!("{hash}_{sanitized_title}.md")
                };

                let target_dir = knowledge::source_storage_dir(&app_data_dir, &kb_id);
                if let Err(e) = fs::create_dir_all(&target_dir) {
                    import_errors.push(format!("创建目录失败: {e}"));
                    record_debug_log(&app, "error", "knowledge", format!("创建目录失败: {e}"));
                    continue;
                }
                let storage_path = target_dir.join(&file_name);
                if let Err(e) = fs::write(&storage_path, content_bytes) {
                    import_errors.push(format!("写入文件失败: {e}"));
                    record_debug_log(&app, "error", "knowledge", format!("写入文件失败: {e}"));
                    continue;
                }

                // Call index_extracted_source
                let extracted = json!({
                    "title": fetched.title,
                    "documentType": "text",
                    "content": fetched.content,
                    "charCount": fetched.char_count,
                    "truncated": fetched.truncated,
                    "metadata": {
                        "sourceUrl": url_str.clone()
                    }
                });

                let original_path = PathBuf::from(&url_str);
                let indexed = knowledge::index_extracted_source(
                    &app_data_dir,
                    &kb_id,
                    &original_path,
                    &storage_path,
                    &extracted,
                    true, // force reindex
                );
                if let Err(error) = indexed {
                    import_errors.push(error.clone());
                    knowledge::record_source_failure(
                        &app_data_dir,
                        &kb_id,
                        &original_path,
                        &storage_path,
                        &error,
                    )?;
                }

                // If recursive, extract links and queue them
                if recursive && depth < depth_limit && visited.len() + queue.len() < page_limit {
                    let links = web_search::extract_links(&fetched.content, &current_url, &prefix);
                    for link in links {
                        if !web_search::is_crawlable_url(&link) {
                            continue;
                        }
                        let link_str = link.to_string();
                        if !queued.contains(&link_str) && visited.len() + queue.len() < page_limit {
                            queued.insert(link_str);
                            queue.push_back((link, depth + 1));
                        }
                    }
                }
            }
            Err(err) => {
                import_errors.push(err.clone());
                record_debug_log(
                    &app,
                    "warn",
                    "knowledge",
                    format!("抓取网页失败 {}: {}", url_str, err),
                );
                let _ = app.emit(
                    "knowledge-import-progress",
                    json!({
                        "kbId": kb_id,
                        "status": "error",
                        "url": url_str,
                        "error": err,
                        "current": visited.len(),
                        "total": visited.len() + queue.len(),
                    }),
                );
            }
        }
    }

    // Completion is truthful: canceled/error imports cannot emit a successful done.
    let import_status = if is_import_cancelled(&kb_id) {
        "cancelled"
    } else if import_errors.is_empty() {
        "done"
    } else {
        "error"
    };
    let _ = app.emit(
        "knowledge-import-progress",
        json!({
            "kbId": kb_id,
            "status": import_status,
            "error": import_errors.first(),
            "current": visited.len(),
            "total": visited.len(),
        }),
    );

    if import_status == "cancelled" {
        return Err("知识库导入已取消".into());
    }
    if !import_errors.is_empty() {
        return Err(format!(
            "知识库导入部分或全部失败：{}",
            import_errors.join("; ")
        ));
    }
    // Return the updated knowledge base
    knowledge::list_knowledge_bases(&app_data_dir)?
        .into_iter()
        .find(|base| base.id == kb_id)
        .ok_or_else(|| "知识库不存在".to_string())
}

#[tauri::command]
fn knowledge_rebuild_base(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    kb_id: String,
) -> Result<knowledge::KnowledgeBase, String> {
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;
    let sources = knowledge::stored_sources(&app_data_dir, &kb_id)?;
    for stored in sources {
        if !stored.storage_path.exists() {
            let error="知识库来源副本不存在，未能重建索引";
            knowledge::mark_source_failure(&app_data_dir,&kb_id,&stored.source.id,error)?;
            return Err(error.into());
        }
        let expected_root=knowledge::source_storage_dir(&app_data_dir,&kb_id).canonicalize().map_err(|e|e.to_string())?;
        let actual=stored.storage_path.canonicalize().map_err(|e|e.to_string())?;
        if !actual.starts_with(&expected_root) { return Err("KNOWLEDGE_UNTRUSTED_SOURCE_PATH".into()); }
        let mut extracted = match extract_document_for_knowledge(&actual) {
            Ok(extracted)=>extracted,
            Err(error)=>{knowledge::mark_source_failure(&app_data_dir,&kb_id,&stored.source.id,&error)?;return Err(error);}
        };
        if knowledge::file_hash(&actual)? == stored.source.hash {
            if let Some(previous) = stored.source.metadata.get("metadata") {
                if let Some(metadata) = extracted.as_object_mut() {
                    metadata.insert("metadata".into(), previous.clone());
                }
            }
        }
        let original_path = PathBuf::from(&stored.source.original_path);
        let _ = knowledge::index_extracted_source(
            &app_data_dir,
            &kb_id,
            &original_path,
            &stored.storage_path,
            &extracted,
            true,
        )?;
    }
    knowledge::list_knowledge_bases(&app_data_dir)?
        .into_iter()
        .find(|base| base.id == kb_id)
        .ok_or_else(|| "知识库不存在".to_string())
}

#[tauri::command]
fn knowledge_list_presets(app: AppHandle) -> Result<Vec<knowledge::presets::EngineManualPreset>, String> {
    let app_data_dir = app.path().app_data_dir().map_err(|error| error.to_string())?;
    list_engine_manual_presets_in_app_data(&app_data_dir)
}

pub fn list_engine_manual_presets_in_app_data(
    app_data_dir: &Path,
) -> Result<Vec<knowledge::presets::EngineManualPreset>, String> {
    let mut presets = knowledge::unity_releases::list_presets(app_data_dir)?;
    presets.extend(knowledge::tuanjie_releases::list_presets(app_data_dir)?);
    presets.extend(knowledge::presets::list_engine_manual_presets().into_iter()
        .filter(|preset| !matches!(preset.engine_family.as_str(), "unity6" | "tuanjie" | "godot")));
    presets.extend(knowledge::godot_releases::list_presets(app_data_dir)?);
    Ok(presets)
}

pub async fn refresh_unity_versions_in_app_data(
    app_data_dir: &Path,
) -> Result<Vec<knowledge::presets::EngineManualPreset>, String> {
    let page = web_search::fetch_official_document(
        knowledge::unity_releases::UNITY_RELEASE_SELECTOR,
        true,
        &knowledge::unity_releases::allows_selector_url,
    ).await?;
    if page.truncated {
        return Err("KNOWLEDGE_UNITY_RELEASE_SELECTOR_TRUNCATED".into());
    }
    let releases = knowledge::unity_releases::parse_release_selector(&page.content)?;
    knowledge::unity_releases::cache_releases(app_data_dir, releases)?;
    list_engine_manual_presets_in_app_data(app_data_dir)
}

#[tauri::command]
async fn knowledge_refresh_unity_versions(app: AppHandle) -> Result<Vec<knowledge::presets::EngineManualPreset>, String> {
    let app_data_dir = app.path().app_data_dir().map_err(|error| error.to_string())?;
    refresh_unity_versions_in_app_data(&app_data_dir).await
}

pub async fn refresh_godot_versions_in_app_data(
    app_data_dir: &Path,
) -> Result<Vec<knowledge::presets::EngineManualPreset>, String> {
    let page = web_search::fetch_official_document(
        knowledge::godot_releases::GODOT_RELEASE_SELECTOR,
        true,
        &knowledge::godot_releases::allows_selector_url,
    ).await?;
    if page.truncated {
        return Err("KNOWLEDGE_GODOT_RELEASE_SELECTOR_TRUNCATED".into());
    }
    let releases = knowledge::godot_releases::parse_release_selector(&page.content)?;
    knowledge::godot_releases::cache_releases(app_data_dir, releases)?;
    list_engine_manual_presets_in_app_data(app_data_dir)
}

#[tauri::command]
async fn knowledge_refresh_godot_versions(app: AppHandle) -> Result<Vec<knowledge::presets::EngineManualPreset>, String> {
    let app_data_dir = app.path().app_data_dir().map_err(|error| error.to_string())?;
    refresh_godot_versions_in_app_data(&app_data_dir).await
}

pub async fn refresh_tuanjie_versions_in_app_data(
    app_data_dir: &Path,
) -> Result<Vec<knowledge::presets::EngineManualPreset>, String> {
    use knowledge::tuanjie_releases as releases;
    let (selector, current) = futures_util::try_join!(
        web_search::fetch_official_document(releases::TUANJIE_RELEASE_SELECTOR, true, &releases::allows_release_url),
        web_search::fetch_official_document(releases::TUANJIE_CURRENT_REFERENCE, true, &releases::allows_release_url),
    )?;
    if selector.truncated || current.truncated {
        return Err("KNOWLEDGE_TUANJIE_RELEASE_SOURCE_TRUNCATED".into());
    }
    let mut versions = releases::parse_release_selector(&selector.content)?;
    let current = releases::published_release(&current.content)
        .ok_or("KNOWLEDGE_TUANJIE_CURRENT_RELEASE_UNAVAILABLE")?;
    let reference = web_search::fetch_official_document(
        &releases::versioned_reference(current), true, &releases::allows_release_url,
    ).await;
    if reference.is_ok_and(|reference| !reference.truncated
        && releases::exact_release_from_url(&reference.final_url) == Some(current)
        && releases::published_release(&reference.content) == Some(current))
    {
        releases::mark_current(&mut versions, current);
    }
    releases::cache_releases(app_data_dir, &versions)?;
    list_engine_manual_presets_in_app_data(app_data_dir)
}

#[tauri::command]
async fn knowledge_refresh_tuanjie_versions(app: AppHandle) -> Result<Vec<knowledge::presets::EngineManualPreset>, String> {
    let app_data_dir = app.path().app_data_dir().map_err(|error| error.to_string())?;
    refresh_tuanjie_versions_in_app_data(&app_data_dir).await
}

fn emit_preset_progress(
    app: Option<&AppHandle>,
    base: &knowledge::KnowledgeBase,
    status: &str,
    url: &str,
    current: usize,
    total: usize,
) {
    if let Some(app) = app {
        let _ = app.emit(
            "knowledge-import-progress",
            json!({
                "kbId": base.id, "presetId": base.preset_id, "status": status,
                "url": url, "current": current, "total": total,
            }),
        );
    }
}

pub async fn bootstrap_preset_in_app_data(
    app_data_dir: &Path,
    preset_id: &str,
    app: Option<&AppHandle>,
) -> Result<knowledge::KnowledgeBase, String> {
    use futures_util::StreamExt;

    let preset = knowledge::presets::find_engine_manual_preset(preset_id)
        .ok_or_else(|| format!("未知的引擎手册预设: {preset_id}"))?;
    let base = knowledge::ensure_preset_knowledge_base(app_data_dir, &preset)?;
    set_import_cancelled(&base.id, false);
    let cancelled = || is_import_cancelled(&base.id);
    let total = preset.toc_urls.len();
    let mut current = 0;
    emit_preset_progress(
        app,
        &base,
        "toc_indexing",
        &preset.entry_url,
        current,
        total,
    );

    let shared_preset = std::sync::Arc::new(preset.clone());
    let fetches = futures_util::stream::iter(preset.toc_urls.clone()).map(move |toc_url| {
        let preset = shared_preset.clone();
        async move {
            let fetched = PublicKnowledgeTransport {
                lease: None,
                config_dir: None,
                service_manager: None,
            }.fetch(&preset, &toc_url, true).await;
            (toc_url, fetched)
        }
    }).buffer_unordered(4);
    futures_util::pin_mut!(fetches);
    let mut incomplete = false;
    while let Some((toc_url, fetched)) = fetches.next().await {
        if cancelled() {
            break;
        }
        current += 1;
        emit_preset_progress(app, &base, "toc_indexing", &toc_url, current, total);
        let result = match fetched {
            Ok(fetched)
                if !fetched.truncated
                    && !cancelled()
                    && (preset.engine_family != "godot" || fetched.final_url == toc_url)
                    && (!toc_url.contains("/docdata/")
                        || url::Url::parse(&fetched.final_url).is_ok_and(|url| {
                            toc_url.ends_with(url.path()) && url.path().ends_with(".json")
                        })) =>
            {
                knowledge::presets::parse_toc_payload(&preset, &fetched.final_url, &fetched.content)
                    .and_then(|entries| {
                        let snapshot = preset.catalog_snapshot_key(&toc_url);
                        knowledge::replace_toc_snapshot(app_data_dir, &base, &snapshot, &entries)
                    })
            }
            _ => Err("KNOWLEDGE_TOC_FETCH_INCOMPLETE".into()),
        };
        if result.is_err() {
            incomplete = true;
        }
    }

    let status = if cancelled() {
        "cancelled"
    } else if incomplete {
        "partial"
    } else {
        "done"
    };
    emit_preset_progress(app, &base, status, &preset.entry_url, current, total);
    let updated = knowledge::record_preset_sync_status(app_data_dir, &base, status)?;
    if cancelled() {
        return Err("知识库预设获取已取消".into());
    }
    Ok(updated)
}

#[tauri::command]
async fn knowledge_bootstrap_preset(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    preset_id: String,
) -> Result<knowledge::KnowledgeBase, String> {
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;
    bootstrap_preset_in_app_data(&app_data_dir, &preset_id, Some(&app)).await
}

#[derive(Debug, Default, Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum KnowledgeLookupPolicy {
    #[default]
    Local,
    OfficialToc,
    OfficialSearch {
        provider: String,
        #[serde(default)]
        network_read: Option<web_search::WebSearchPolicyInput>,
    },
}

trait KnowledgeTransport {
    fn fetch(
        &self,
        preset: &knowledge::presets::EngineManualPreset,
        url: &str,
        preserve_markup: bool,
    ) -> impl std::future::Future<Output = Result<web_search::WebFetchResponse, String>> + Send;

    fn search(
        &self,
        query: String,
        provider: &str,
        network_read: Option<&web_search::WebSearchPolicyInput>,
    ) -> impl std::future::Future<Output = Result<Vec<web_search::WebSearchResultItem>, String>> + Send;

    fn cancelled(&self) -> bool;
}

struct PublicKnowledgeTransport<'a> {
    lease: Option<GuardedRequestLease<'a>>,
    config_dir: Option<std::path::PathBuf>,
    service_manager: Option<&'a web_search_config::WebSearchServiceManager>,
}

impl PublicKnowledgeTransport<'_> {
    async fn request<T>(
        &self,
        deadline: Duration,
        future: impl std::future::Future<Output = Result<T, String>> + Send,
    ) -> Result<T, String> {
        match self.lease {
            Some(lease) => await_guarded_abortable_phase(lease, deadline, future)
                .await
                .map_err(|error| match error {
                    ProxyPhaseError::Aborted => "Aborted".into(),
                    ProxyPhaseError::TimedOut => "KNOWLEDGE_NETWORK_TIMEOUT".into(),
                    ProxyPhaseError::Inner(error) => error,
                }),
            None => tokio::time::timeout(deadline, future)
                .await
                .map_err(|_| "KNOWLEDGE_NETWORK_TIMEOUT".to_string())?,
        }
    }
}

impl KnowledgeTransport for PublicKnowledgeTransport<'_> {
    async fn fetch(
        &self,
        preset: &knowledge::presets::EngineManualPreset,
        url: &str,
        preserve_markup: bool,
    ) -> Result<web_search::WebFetchResponse, String> {
        let allows_url = |target: &url::Url| preset.allows_document_url(target);
        let deadline = web_search::official_document_timeout(url, preserve_markup) + Duration::from_secs(1);
        self.request(deadline, web_search::fetch_official_document(
            url,
            preserve_markup,
            &allows_url,
        ))
        .await
    }

    async fn search(
        &self,
        query: String,
        provider: &str,
        network_read: Option<&web_search::WebSearchPolicyInput>,
    ) -> Result<Vec<web_search::WebSearchResultItem>, String> {
        let timeout = Duration::from_secs(16);
        self.request(timeout, web_search::execute_web_search_for_knowledge(
            query,
            network_read,
            Some(provider),
            timeout,
            self.config_dir.as_deref(),
            self.service_manager,
        ))
        .await
    }

    fn cancelled(&self) -> bool {
        self.lease.is_some_and(GuardedRequestLease::is_cancelled)
    }
}

fn preset_document_from_fetch<'a>(
    fetched: &'a web_search::WebFetchResponse,
    fallback_title: &'a str,
) -> knowledge::PresetDocument<'a> {
    knowledge::PresetDocument {
        title: if fetched.title.trim().is_empty() {
            fallback_title
        } else {
            &fetched.title
        },
        content: &fetched.content,
        source_url: &fetched.final_url,
        builtin_summary: false,
        truncated: fetched.truncated,
    }
}

async fn search_knowledge_with_transport(
    app_data_dir: &Path,
    query: &str,
    references: &[knowledge::KnowledgeReference],
    limit: Option<usize>,
    policy: KnowledgeLookupPolicy,
    transport: &impl KnowledgeTransport,
) -> Result<knowledge::KnowledgeSearchResult, String> {
    let resolved_limit = limit.unwrap_or(8);
    let mut result = knowledge::search(app_data_dir, query, references, resolved_limit)?;
    if matches!(policy, KnowledgeLookupPolicy::Local) || references.is_empty() {
        return Ok(result);
    }

    let mut active = references.iter().filter_map(|reference| match reference {
        knowledge::KnowledgeReference::Base {
            kb_id,
            index_revision,
            activation_mode,
            preset_id,
            ..
        } if activation_mode.as_deref() == Some("workspace_active") => {
            Some((kb_id, index_revision, preset_id.as_deref()?))
        }
        _ => None,
    });
    let Some((kb_id, admitted_revision, preset_id)) = active.next() else {
        return Ok(result);
    };
    // There is only one automatically bound engine manual per Turn.
    if active.next().is_some() {
        return Err("KNOWLEDGE_MULTIPLE_ACTIVE_PRESETS".into());
    }
    let base = knowledge::get_knowledge_base(app_data_dir, kb_id)?;
    let Some(preset) = knowledge::presets::find_engine_manual_preset(preset_id).filter(|preset| {
        base.preset_id.as_deref() == Some(preset.preset_id.as_str())
    }) else {
        return Ok(result);
    };
    if knowledge::has_relevant_official_hit(&result, kb_id) {
        return Ok(result);
    }

    let mut attempted_tiers = vec!["local".into(), "official_toc".into()];
    let mut hydrated_count = 0;
    let mut failures = 0;
    for entry in knowledge::catalog_hydration_candidates(&result, kb_id) {
        if transport.cancelled() {
            return Err("Aborted".into());
        }
        let outcome = match transport.fetch(&preset, &entry.url, false).await {
            Ok(fetched) => knowledge::append_preset_document(
                app_data_dir,
                &base,
                &preset,
                knowledge::PresetDocument {
                    title: &entry.title,
                    ..preset_document_from_fetch(&fetched, &entry.title)
                },
                Some(knowledge::HydrationScope {
                    admitted_revision,
                    toc_entry: Some((&entry.entry_id, &entry.url)),
                }),
                || transport.cancelled(),
            ),
            Err(error) => Err(error),
        };
        tally_hydration(outcome, &mut hydrated_count, &mut failures)?;
    }
    // A concurrent Turn may have hydrated the matching page while this one was fetching.
    result = knowledge::search(app_data_dir, query, references, resolved_limit)?;

    if !knowledge::has_relevant_official_hit(&result, kb_id) {
        if let KnowledgeLookupPolicy::OfficialSearch { provider, network_read } = policy {
            if network_read.is_none()
                && !matches!(
                    provider.as_str(),
                    "yahoo" | "quark" | "duckduckgo" | "bing" | "baidu"
                )
            {
                return Err("KNOWLEDGE_UNSUPPORTED_SEARCH_PROVIDER".into());
            }
            if transport.cancelled() {
                return Err("Aborted".into());
            }
            attempted_tiers.push("official_search".into());
            let scoped_query = format!("{} {}", query.trim(), preset.search_site_filter);
            match transport.search(scoped_query, &provider, network_read.as_ref()).await {
                Ok(items) => {
                    let mut seen = std::collections::HashSet::new();
                    let candidates = items
                        .into_iter()
                        .filter_map(|item| {
                            let url = preset.document_url(url::Url::parse(&item.url).ok()?)?;
                            seen.insert(url.clone()).then_some((item.title, url))
                        })
                        .take(2);
                    for (title, url) in candidates {
                        if transport.cancelled() {
                            return Err("Aborted".into());
                        }
                        let outcome = match transport.fetch(&preset, url.as_str(), false).await {
                            Ok(fetched) => knowledge::append_preset_document(
                                app_data_dir,
                                &base,
                                &preset,
                                preset_document_from_fetch(&fetched, &title),
                                Some(knowledge::HydrationScope {
                                    admitted_revision,
                                    toc_entry: None,
                                }),
                                || transport.cancelled(),
                            ),
                            Err(error) => Err(error),
                        };
                        tally_hydration(outcome, &mut hydrated_count, &mut failures)?;
                    }
                }
                Err(error) => tally_hydration(Err(error), &mut hydrated_count, &mut failures)?,
            }
            result = knowledge::search(app_data_dir, query, references, resolved_limit)?;
        }
    }
    if transport.cancelled() {
        return Err("Aborted".into());
    }
    result.attempted_tiers = attempted_tiers;
    result.hydrated_count = hydrated_count;
    if failures > 0 {
        result
            .note
            .push_str(" Some official document requests or cache commits failed.");
    }
    Ok(result)
}

fn tally_hydration(
    outcome: Result<bool, String>,
    hydrated_count: &mut usize,
    failures: &mut usize,
) -> Result<(), String> {
    match outcome {
        Ok(true) => *hydrated_count += 1,
        Ok(false) => {}
        Err(error) if error == "Aborted" || error.starts_with("STALE_KNOWLEDGE_REFERENCE") => {
            return Err(error)
        }
        Err(_) => *failures += 1,
    }
    Ok(())
}

pub async fn search_with_tier_penetration_in_app_data(
    app_data_dir: &Path,
    query: &str,
    references: &[knowledge::KnowledgeReference],
    limit: Option<usize>,
    policy: KnowledgeLookupPolicy,
) -> Result<knowledge::KnowledgeSearchResult, String> {
    search_knowledge_with_transport(
        app_data_dir,
        query,
        references,
        limit,
        policy,
        &PublicKnowledgeTransport {
            lease: None,
            config_dir: None,
            service_manager: None,
        },
    )
    .await
}

#[tauri::command]
async fn knowledge_search(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    query: String,
    references: Vec<knowledge::KnowledgeReference>,
    limit: Option<usize>,
    policy: Option<KnowledgeLookupPolicy>,
    request_id: Option<String>,
) -> Result<knowledge::KnowledgeSearchResult, String> {
    if references.is_empty() {
        return knowledge::search(Path::new(""), &query, &references, limit.unwrap_or(8));
    }
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;
    let lease = ProxyRequestLease::acquire(normalize_proxy_request_id(request_id))?;
    let resolved_policy = policy.unwrap_or_default();
    if matches!(resolved_policy, KnowledgeLookupPolicy::Local) {
        let has_hybrid_base = references.iter().any(|r| {
            let kb_id = match r {
                knowledge::KnowledgeReference::Base { kb_id, .. }
                | knowledge::KnowledgeReference::Source { kb_id, .. } => kb_id,
            };
            knowledge::get_knowledge_base(&app_data_dir, kb_id)
                .is_ok_and(|b| b.preset_id.is_none() && b.embedding_profile.starts_with("hybrid:"))
        });
        let query_vec = if has_hybrid_base {
            let cfg = knowledge::embeddings::load_embedding_config(&app_data_dir);
            if cfg.enabled && !cfg.endpoint.trim().is_empty() && !cfg.model.trim().is_empty() {
                knowledge::embeddings::embed_texts(&cfg, &[query.clone()])
                    .await
                    .ok()
                    .and_then(|mut vs| vs.pop())
            } else {
                None
            }
        } else {
            None
        };
        let result = knowledge::search_hybrid(
            &app_data_dir,
            &query,
            &references,
            limit.unwrap_or(8),
            query_vec.as_deref(),
        )?;
        if !lease.try_settle_success() {
            return Err("Aborted".into());
        }
        return Ok(result);
    }
    let config_dir = web_search_config::app_config_dir(&app).ok();
    let service_manager = app.try_state::<web_search_config::WebSearchServiceManager>();
    let transport = PublicKnowledgeTransport {
        lease: Some(GuardedRequestLease::Proxy(&lease)),
        config_dir,
        service_manager: service_manager.as_deref(),
    };
    let result = search_knowledge_with_transport(
        &app_data_dir,
        &query,
        &references,
        limit,
        resolved_policy,
        &transport,
    )
    .await?;
    if !lease.try_settle_success() {
        return Err("Aborted".into());
    }
    Ok(result)
}

#[tauri::command]
fn knowledge_get_excerpt(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    source_id: String,
    chunk_id: String,
    references: Vec<knowledge::KnowledgeReference>,
) -> Result<Option<knowledge::KnowledgeSearchHit>, String> {
    if references.is_empty() {
        return Ok(None);
    }
    let app_data_dir = knowledge_app_data_dir(&app, &state)?;
    knowledge::get_excerpt(&app_data_dir, &source_id, &chunk_id, &references)
}

#[cfg(test)]
mod knowledge_tier_tests {
    use super::*;

    const TOC_PAGE: &str =
        "https://docs.unity3d.com/6000.0/Documentation/ScriptReference/FixtureToc.html";
    const SEARCH_PAGE: &str =
        "https://docs.unity3d.com/6000.0/Documentation/ScriptReference/FixtureSearch.html";

    #[derive(Default)]
    struct FakeKnowledgeTransport {
        requests: Mutex<Vec<String>>,
    }

    impl KnowledgeTransport for FakeKnowledgeTransport {
        async fn fetch(
            &self,
            _preset: &knowledge::presets::EngineManualPreset,
            url: &str,
            _markup: bool,
        ) -> Result<web_search::WebFetchResponse, String> {
            self.requests.lock().unwrap().push(url.into());
            let content = match url {
                TOC_PAGE => "FixtureToc is the authoritative fixture for this indexed method.",
                SEARCH_PAGE => {
                    "FixtureSearch is the authoritative fixture for the other indexed method."
                }
                _ => panic!("Unexpected fixture fetch: {url}"),
            };
            Ok(web_search::WebFetchResponse {
                url: url.into(),
                final_url: url.into(),
                title: "Fixture documentation".into(),
                content: content.into(),
                content_type: "text/plain".into(),
                char_count: content.chars().count(),
                truncated: false,
                source: "fixture".into(),
                retrieval: None,
            })
        }

        async fn search(
            &self,
            query: String,
            provider: &str,
            _network_read: Option<&web_search::WebSearchPolicyInput>,
        ) -> Result<Vec<web_search::WebSearchResultItem>, String> {
            assert_eq!(provider, "bing");
            assert!(query.starts_with("FixtureSearch site:docs.unity.com/en-us/engine/6000.0"));
            self.requests.lock().unwrap().push("search".into());
            Ok([
                "https://example.org/6000.0/Documentation/ScriptReference/FixtureSearch.html",
                "https://docs.unity3d.com/2022.3/Documentation/ScriptReference/FixtureSearch.html",
                SEARCH_PAGE,
            ]
            .into_iter()
            .map(|url| web_search::WebSearchResultItem {
                url: url.into(),
                title: "Fixture documentation".into(),
                snippet: String::new(),
                source: "fixture".into(),
                matched_providers: None,
            })
            .collect())
        }

        fn cancelled(&self) -> bool {
            false
        }
    }

    #[test]
    fn local_toc_and_search_tiers_are_strictly_ordered_and_scoped() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let root = tempfile::tempdir().unwrap();
            let preset = knowledge::presets::find_engine_manual_preset("unity6").unwrap();
            let base = knowledge::ensure_preset_knowledge_base(root.path(), &preset).unwrap();
            knowledge::replace_toc_snapshot(
                root.path(),
                &base,
                "fixture",
                &[knowledge::presets::TocSeedEntry {
                    symbol: "FixtureToc".into(),
                    title: "FixtureToc".into(),
                    url: TOC_PAGE.into(),
                }],
            )
            .unwrap();
            let make_ref = |activation_mode| knowledge::KnowledgeReference::Base {
                kb_id: base.id.clone(),
                index_revision: base.index_revision.clone(),
                activation_mode,
                preset_id: base.preset_id.clone(),
            };
            let exact = [make_ref(None)];
            let active = [make_ref(Some("workspace_active".into()))];
            let transport = FakeKnowledgeTransport::default();
            let search_policy = || KnowledgeLookupPolicy::OfficialSearch {
                provider: "bing".into(),
                network_read: None,
            };
            let result = search_knowledge_with_transport(
                root.path(),
                "FixtureToc",
                &active,
                None,
                KnowledgeLookupPolicy::Local,
                &transport,
            )
            .await
            .unwrap();
            assert!(result.hits.is_empty());
            assert_eq!(result.catalog_matches[0].url, TOC_PAGE);
            assert!(!result.catalog_matches[0].cached);
            let result = search_knowledge_with_transport(
                root.path(),
                "FixtureToc",
                &exact,
                None,
                search_policy(),
                &transport,
            )
            .await
            .unwrap();
            assert!(result.hits.is_empty());
            assert!(transport.requests.lock().unwrap().is_empty());
            let result = search_knowledge_with_transport(
                root.path(),
                "FixtureToc",
                &active,
                None,
                search_policy(),
                &transport,
            )
            .await
            .unwrap();
            assert_eq!(result.attempted_tiers, ["local", "official_toc"]);
            assert_eq!(result.hydrated_count, 1);
            assert!(result.catalog_matches[0].cached);
            assert_eq!(
                result.hits[0].citation.source_url.as_deref(),
                Some(TOC_PAGE)
            );
            let result = search_knowledge_with_transport(
                root.path(),
                "FixtureToc",
                &active,
                None,
                search_policy(),
                &transport,
            )
            .await
            .unwrap();
            assert_eq!(result.attempted_tiers, ["local"]);
            let result = search_knowledge_with_transport(
                root.path(),
                "FixtureSearch",
                &active,
                None,
                KnowledgeLookupPolicy::OfficialToc,
                &transport,
            )
            .await
            .unwrap();
            assert_eq!(result.attempted_tiers, ["local", "official_toc"]);
            assert!(result.hits.is_empty());
            let result = search_knowledge_with_transport(
                root.path(),
                "FixtureSearch",
                &active,
                None,
                search_policy(),
                &transport,
            )
            .await
            .unwrap();
            assert_eq!(
                result.attempted_tiers,
                ["local", "official_toc", "official_search"]
            );
            assert_eq!(result.hydrated_count, 1);
            assert_eq!(
                result.hits[0].citation.source_url.as_deref(),
                Some(SEARCH_PAGE)
            );
            assert_eq!(
                *transport.requests.lock().unwrap(),
                [TOC_PAGE, "search", SEARCH_PAGE]
            );
        });
    }

    #[test]
    fn exact_api_hydrates_when_builtin_and_personal_text_already_match() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let root = tempfile::tempdir().unwrap();
            let preset = knowledge::presets::find_engine_manual_preset("unity6").unwrap();
            let base = knowledge::ensure_preset_knowledge_base(root.path(), &preset).unwrap();
            knowledge::replace_toc_snapshot(root.path(), &base, "fixture", &[
                knowledge::presets::TocSeedEntry {
                    symbol: "Engine.Internal.FixtureToc".into(),
                    title: "FixtureToc<T>".into(),
                    url: TOC_PAGE.into(),
                },
                knowledge::presets::TocSeedEntry {
                    symbol: "Engine.Internal.FixtureRoot".into(),
                    title: "FixtureToc root class".into(),
                    url: SEARCH_PAGE.into(),
                },
            ]).unwrap();
            knowledge::append_preset_document(root.path(), &base, &preset, knowledge::PresetDocument {
                title: "FixtureToc summary",
                content: "FixtureToc appears here before the upstream reference has been downloaded.",
                source_url: TOC_PAGE,
                builtin_summary: true,
                truncated: false,
            }, None, || false).unwrap();
            let base = knowledge::get_knowledge_base(root.path(), &base.id).unwrap();
            let personal = knowledge::create_knowledge_base(root.path(), "Personal", "").unwrap();
            let source_dir = knowledge::source_storage_dir(root.path(), &personal.id);
            fs::create_dir_all(&source_dir).unwrap();
            let source = source_dir.join("notes.md");
            let body = "FixtureToc FixtureToc FixtureToc FixtureToc repeated in personal notes.";
            fs::write(&source, body).unwrap();
            let personal = knowledge::index_extracted_source(root.path(), &personal.id, &source, &source,
                &json!({"content": body, "documentType": "text", "title": "FixtureToc"}), false).unwrap().base;
            let refs = [
                knowledge::KnowledgeReference::Base {
                    kb_id: personal.id,
                    index_revision: personal.index_revision,
                    activation_mode: None,
                    preset_id: None,
                },
                knowledge::KnowledgeReference::Base {
                    kb_id: base.id.clone(),
                    index_revision: base.index_revision.clone(),
                    activation_mode: Some("workspace_active".into()),
                    preset_id: base.preset_id.clone(),
                },
            ];
            let transport = FakeKnowledgeTransport::default();
            let result = search_knowledge_with_transport(root.path(), "FixtureToc<T>", &refs,
                Some(2), KnowledgeLookupPolicy::OfficialToc, &transport).await.unwrap();
            assert_eq!(result.hydrated_count, 1);
            assert_eq!(*transport.requests.lock().unwrap(), [TOC_PAGE]);
            assert!(result.catalog_matches[0].cached);
            assert_eq!(result.hits.len(), 2);
            assert_eq!(result.hits[0].citation.source_kind.as_deref(), Some("official_document"));
            assert_eq!(result.hits[0].citation.source_url.as_deref(), Some(TOC_PAGE));
        });
    }
}

/// Delete a protocol package folder without trusting persisted relative paths.
fn delete_protocol_package_at(workspace: &Path, local_path: &str) -> Result<(), String> {
    let relative = Path::new(local_path);
    if relative.is_absolute() {
        return Err("协议包路径必须是工作区相对路径".to_string());
    }
    let components = relative.components().collect::<Vec<_>>();
    if components.len() != 2
        || components
            .iter()
            .any(|component| !matches!(component, Component::Normal(_)))
        || components.first().and_then(|component| match component {
            Component::Normal(value) => value.to_str(),
            _ => None,
        }) != Some(".protocols")
    {
        return Err("只能删除 .protocols/<package> 的精确包目录".to_string());
    }
    let canonical_workspace = workspace
        .canonicalize()
        .map_err(|error| format!("无法解析协议包工作区: {error}"))?;
    delete_path_within_workspace(&canonical_workspace.join(relative), &canonical_workspace).map(|_| ())
}

#[tauri::command]
fn delete_protocol_package(
    state: State<WorkspaceState>,
    local_path: String,
    workspace: Option<String>,
) -> Result<(), String> {
    let _lock = get_workspace_write_lock().lock().unwrap();
    let workspace = resolve_workspace_root(&state, workspace)?;
    delete_protocol_package_at(&workspace, &local_path)
}

#[tauri::command]
fn delete_workspace_path(
    state: State<WorkspaceState>,
    path: String,
    workspace: Option<String>,
    expected_version: Option<String>,
    full_access: Option<bool>,
) -> Result<DeletedWorkspaceEntry, String> {
    let _lock = get_workspace_write_lock().lock().unwrap();
    let workspace = resolve_workspace_root(&state, workspace)?;
    let root = file_tool_root(&workspace, &path, full_access);
    if root != workspace && expected_version.is_none() {
        return Err("WORKSPACE_DELETE_SOURCE_CHANGED: external deletion requires the reviewed file version".into());
    }
    if root != workspace && Path::new(&path).components().any(|part| part == std::path::Component::ParentDir) {
        return Err("External deletion requires an absolute path without parent traversal".into());
    }
    let root = root.canonicalize().map_err(|error| format!("无法解析删除范围: {error}"))?;
    let workspace = &root;
    let raw_path = if Path::new(&path).is_absolute() {
        PathBuf::from(&path)
    } else {
        workspace.join(&path)
    };
    delete_path_within_workspace_if_current(&raw_path, workspace, expected_version.as_deref())
}

#[tauri::command]
fn delete_chat_temp_path(session_key: String, path: String) -> Result<(), String> {
    let workspace = ensure_chat_temp_root(&session_key)?;
    let raw_path = if Path::new(&path).is_absolute() {
        PathBuf::from(&path)
    } else {
        workspace.join(&path)
    };

    if !raw_path.exists() {
        return Ok(());
    }

    let real_path = raw_path
        .canonicalize()
        .map_err(|e| format!("无法解析聊天临时删除路径: {e}"))?;
    ensure_in_workspace(&real_path, &workspace)?;

    if real_path.is_dir() {
        fs::remove_dir_all(&real_path).map_err(|e| format!("删除聊天临时目录失败: {e}"))?;
    } else {
        fs::remove_file(&real_path).map_err(|e| format!("删除聊天临时文件失败: {e}"))?;
    }

    Ok(())
}

/// Clear the explicitly selected workspace or global session's saved plan files.
#[tauri::command]
fn delete_plan_files(
    app: AppHandle,
    state: State<WorkspaceState>,
    workspace: Option<String>,
    chat_temp_session_key: Option<String>,
    protected_turn_ids: Option<Vec<String>>,
    protect_legacy_files: Option<bool>,
) -> Result<plan_documents::PlanFileCleanup, String> {
    let _lock = get_workspace_write_lock().lock().unwrap();
    let protected = protected_turn_ids.as_deref().unwrap_or_default();
    let protect_legacy_files = protect_legacy_files.unwrap_or_default();
    if let Some(session_key) = chat_temp_session_key {
        if workspace.is_some()
            || !session_key
                .strip_prefix("__MAIN_GLOBAL_CHAT__:")
                .is_some_and(|session_id| {
                    !session_id.is_empty() && session_id.bytes().all(|byte| byte.is_ascii_digit())
                })
        {
            return Err("PLAN_DOCUMENT_OWNER_MISMATCH".into());
        }
        let legacy_plans = std::env::temp_dir()
            .canonicalize()
            .map_err(|error| error.to_string())?
            .join("MAIN")
            .join(".tmp")
            .join("chat-sessions")
            .join(sanitize_session_key(&session_key))
            .join(".MAIN")
            .join("plans");
        let app_data = app.path().app_data_dir().map_err(|error| error.to_string())?;
        return plan_documents::cleanup_global_session(
            &app_data,
            &session_key,
            &legacy_plans,
            protected,
            protect_legacy_files,
        );
    }
    plan_documents::cleanup_workspace(
        &resolve_workspace_root(&state, workspace)?,
        protected,
        protect_legacy_files,
    )
}

// endregion

// region: 飞书 IM Adapter

fn sanitize_feishu_domain(domain: Option<String>) -> String {
    let trimmed = domain
        .unwrap_or_else(|| "https://open.feishu.cn".to_string())
        .trim()
        .trim_end_matches('/')
        .to_string();
    if trimmed.is_empty() {
        "https://open.feishu.cn".to_string()
    } else {
        trimmed
    }
}

fn feishu_project_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn runtime_script_path(file_name: &str) -> PathBuf {
    let executable = std::env::current_exe().ok();
    runtime_script_path_for(file_name, executable.as_deref())
}

fn runtime_script_path_for(file_name: &str, executable: Option<&Path>) -> PathBuf {
    let source_path = feishu_project_root().join("scripts").join(file_name);
    let mut candidates = Vec::new();
    if let Some(binary_dir) = executable.and_then(Path::parent) {
        candidates.push(binary_dir.join("scripts").join(file_name));
        candidates.push(binary_dir.join("resources").join("scripts").join(file_name));
        if let Some(contents_dir) = binary_dir.parent() {
            candidates.push(contents_dir.join("Resources").join("scripts").join(file_name));
        }
    }
    candidates.push(source_path.clone());
    candidates
        .into_iter()
        .find(|candidate| candidate.exists())
        .unwrap_or(source_path)
}

fn browser_validation_script_path() -> PathBuf {
    runtime_script_path("browser_evaluate.mjs")
}

fn browser_validation_node(script: &Path) -> Option<PathBuf> {
    let runtime = script.parent()?.parent()?.join("browser-runtime").join("runtime");
    let manifest_path = runtime.join("manifest.json");
    if manifest_path.is_file() {
        let manifest: Value = fs::read_to_string(&manifest_path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or(Value::Null);
        let (platform, name) = match (std::env::consts::OS, std::env::consts::ARCH) {
            ("macos", "aarch64") => ("darwin-arm64", "node"),
            ("windows", "x86_64") => ("win32-x64", "node.exe"),
            _ => ("", ""),
        };
        if !platform.is_empty() {
            let bundled = runtime.join(platform).join(name);
            if bundled.is_file() {
                return Some(bundled);
            }
        }
        if manifest.get("mode").and_then(Value::as_str) == Some("on_demand")
            && runtime.join("playwright-core").join("index.mjs").is_file()
        {
            return resolve_node_executable();
        }
        return None;
    }
    resolve_node_executable()
}

fn computer_use_script_path() -> PathBuf {
    runtime_script_path("computer_use.mjs")
}

fn feishu_sidecar_script_path(app: &AppHandle) -> Result<PathBuf, String> {
    // Only development builds may use the source checkout. A packaged app
    // must send its configuration to the adapter in its own resources.
    let root = if tauri::is_dev() {
        feishu_project_root()
    } else {
        app.path().resource_dir().map_err(|e| e.to_string())?
    };
    Ok(root.join("scripts").join("feishu_adapter_sidecar.mjs"))
}

fn node_executable_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "node.exe"
    } else {
        "node"
    }
}

fn push_node_candidate(candidates: &mut Vec<PathBuf>, path: impl Into<PathBuf>) {
    let path = path.into();
    if !candidates.iter().any(|candidate| candidate == &path) {
        candidates.push(path);
    }
}

fn collect_glob_node_candidates(candidates: &mut Vec<PathBuf>, pattern: String) {
    if let Ok(paths) = glob(&pattern) {
        for entry in paths.flatten() {
            push_node_candidate(candidates, entry);
        }
    }
}

fn candidate_node_paths() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let executable = node_executable_name();

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            push_node_candidate(&mut candidates, dir.join(executable));
        }
    }

    if cfg!(target_os = "macos") {
        push_node_candidate(&mut candidates, "/opt/homebrew/bin/node");
        push_node_candidate(&mut candidates, "/usr/local/bin/node");
        push_node_candidate(&mut candidates, "/usr/bin/node");
        push_node_candidate(&mut candidates, "/usr/local/opt/node/bin/node");
        if let Some(home) = std::env::var_os("HOME") {
            let home = PathBuf::from(home);
            push_node_candidate(&mut candidates, home.join(".volta/bin/node"));
            push_node_candidate(&mut candidates, home.join(".asdf/shims/node"));
            collect_glob_node_candidates(
                &mut candidates,
                home.join(".nvm/versions/node/*/bin/node")
                    .to_string_lossy()
                    .to_string(),
            );
            collect_glob_node_candidates(
                &mut candidates,
                home.join(".fnm/node-versions/*/installation/bin/node")
                    .to_string_lossy()
                    .to_string(),
            );
        }
    } else if cfg!(target_os = "windows") {
        if let Some(program_files) = std::env::var_os("ProgramFiles") {
            push_node_candidate(
                &mut candidates,
                PathBuf::from(program_files).join("nodejs/node.exe"),
            );
        }
        if let Some(program_files_x86) = std::env::var_os("ProgramFiles(x86)") {
            push_node_candidate(
                &mut candidates,
                PathBuf::from(program_files_x86).join("nodejs/node.exe"),
            );
        }
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            push_node_candidate(
                &mut candidates,
                PathBuf::from(local_app_data).join("Programs/nodejs/node.exe"),
            );
        }
    } else {
        push_node_candidate(&mut candidates, "/usr/bin/node");
        push_node_candidate(&mut candidates, "/usr/local/bin/node");
        push_node_candidate(&mut candidates, "/snap/bin/node");
        if let Some(home) = std::env::var_os("HOME") {
            let home = PathBuf::from(home);
            push_node_candidate(&mut candidates, home.join(".volta/bin/node"));
            push_node_candidate(&mut candidates, home.join(".asdf/shims/node"));
            collect_glob_node_candidates(
                &mut candidates,
                home.join(".nvm/versions/node/*/bin/node")
                    .to_string_lossy()
                    .to_string(),
            );
            collect_glob_node_candidates(
                &mut candidates,
                home.join(".fnm/node-versions/*/installation/bin/node")
                    .to_string_lossy()
                    .to_string(),
            );
        }
    }

    candidates
}

fn resolve_node_executable() -> Option<PathBuf> {
    candidate_node_paths()
        .into_iter()
        .find(|path| path.is_file())
}

fn get_node_version(path: &Path) -> Option<String> {
    let output = ProcessCommand::new(path).arg("-v").output().ok()?;
    if !output.status.success() {
        return None;
    }
    let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if version.is_empty() {
        None
    } else {
        Some(version)
    }
}

#[tauri::command]
fn get_feishu_node_runtime_status() -> Result<NodeRuntimeStatus, String> {
    let Some(path) = resolve_node_executable() else {
        return Ok(NodeRuntimeStatus {
            found: false,
            executable: None,
            version: None,
            message: "未找到 Node.js。请在飞书设置中使用快速配置，或手动安装 Node.js LTS。"
                .to_string(),
        });
    };
    let version = get_node_version(&path);
    Ok(NodeRuntimeStatus {
        found: true,
        executable: Some(path.to_string_lossy().to_string()),
        version: version.clone(),
        message: match version {
            Some(version) => format!("已找到 Node.js {version}"),
            None => "已找到 Node.js，但无法读取版本号。".to_string(),
        },
    })
}

fn set_feishu_status(
    status_slot: &Arc<Mutex<FeishuAdapterStatus>>,
    status: &str,
    running: bool,
    message: impl Into<String>,
    pid: Option<u32>,
) -> FeishuAdapterStatus {
    let next = FeishuAdapterStatus {
        status: status.to_string(),
        running,
        message: message.into(),
        updated_at: now_millis(),
        pid,
    };
    if let Ok(mut guard) = status_slot.lock() {
        *guard = next.clone();
    }
    next
}

fn update_feishu_status_from_event(
    status_slot: &Arc<Mutex<FeishuAdapterStatus>>,
    value: &Value,
    fallback_pid: Option<u32>,
) {
    let event_type = value.get("type").and_then(Value::as_str).unwrap_or("");
    if event_type != "status" && event_type != "error" {
        return;
    }

    let status = value
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or(if event_type == "error" {
            "error"
        } else {
            "idle"
        });
    let running = value
        .get("running")
        .and_then(Value::as_bool)
        .unwrap_or(matches!(status, "starting" | "connected"));
    let message =
        value
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or(if event_type == "error" {
                "Feishu adapter error."
            } else {
                ""
            });
    let pid = value
        .get("pid")
        .and_then(Value::as_u64)
        .and_then(|raw| u32::try_from(raw).ok())
        .or(fallback_pid);

    let _ = set_feishu_status(status_slot, status, running, message, pid);
}

fn write_feishu_sidecar_command(
    writer: &Arc<Mutex<ChildStdin>>,
    command: Value,
) -> Result<(), String> {
    let mut guard = writer
        .lock()
        .map_err(|_| "无法写入飞书适配器：状态锁已损坏".to_string())?;
    writeln!(guard, "{command}").map_err(|e| format!("写入飞书适配器失败: {e}"))?;
    guard
        .flush()
        .map_err(|e| format!("刷新飞书适配器命令失败: {e}"))
}

#[tauri::command]
fn get_feishu_adapter_status(
    state: State<FeishuAdapterManager>,
) -> Result<FeishuAdapterStatus, String> {
    state
        .status
        .lock()
        .map(|guard| guard.clone())
        .map_err(|_| "无法读取飞书适配器状态：状态锁已损坏".to_string())
}

#[tauri::command]
fn start_feishu_adapter(
    app: AppHandle,
    state: State<FeishuAdapterManager>,
    config: FeishuAdapterConfigPayload,
) -> Result<FeishuAdapterStatus, String> {
    let app_id = config.app_id.trim().to_string();
    let app_secret = config.app_secret;
    if app_id.is_empty() || app_secret.trim().is_empty() {
        return Err("请先填写飞书 App ID 和 App Secret".to_string());
    }

    let script_path = feishu_sidecar_script_path(&app)?;
    if !script_path.is_file() {
        return Err(format!("未找到飞书适配器脚本: {}", script_path.display()));
    }

    {
        let mut process_guard = state
            .process
            .lock()
            .map_err(|_| "无法启动飞书适配器：状态锁已损坏".to_string())?;
        if let Some(mut existing) = process_guard.take() {
            existing.shutdown();
        }
    }

    let starting = set_feishu_status(
        &state.status,
        "starting",
        true,
        "正在启动飞书长连接...",
        None,
    );
    let _ = app.emit(
        "feishu-adapter-event",
        json!({
            "type": "status",
            "adapter": "feishu",
            "status": starting.status,
            "running": starting.running,
            "message": starting.message,
            "timestamp": starting.updated_at,
        }),
    );

    let node_path = resolve_node_executable().ok_or_else(|| {
        "启动飞书适配器失败：未找到 Node.js。请在「系统设置 > 即时通讯适配器」点击「快速配置 Node.js」，或手动安装 Node.js LTS 后重启 MAIN。".to_string()
    })?;
    record_debug_log(
        &app,
        "info",
        "feishu.adapter",
        format!("using node runtime: {}", node_path.display()),
    );

    let mut command = ProcessCommand::new(&node_path);
    command
        .arg(&script_path)
        .current_dir(script_path.parent().ok_or("飞书适配器目录无效")?)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = command
        .spawn()
        .map_err(|e| format!("启动飞书适配器失败，请确认已安装 Node.js: {e}"))?;
    let pid = child.id();
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "无法打开飞书适配器输入管道".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "无法打开飞书适配器输出管道".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "无法打开飞书适配器日志管道".to_string())?;
    let writer = Arc::new(Mutex::new(stdin));
    let status_slot = state.status.clone();
    let app_for_stdout = app.clone();

    thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line_result in reader.lines() {
            let Ok(line) = line_result else {
                break;
            };
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<Value>(&line) {
                Ok(value) => {
                    update_feishu_status_from_event(&status_slot, &value, Some(pid));
                    let _ = app_for_stdout.emit("feishu-adapter-event", value);
                }
                Err(err) => {
                    record_debug_log(
                        &app_for_stdout,
                        "warn",
                        "feishu.adapter",
                        format!("忽略无法解析的飞书适配器输出: {err}"),
                    );
                }
            }
        }
        let stopped = set_feishu_status(
            &status_slot,
            "stopped",
            false,
            "飞书适配器进程已退出。",
            Some(pid),
        );
        let _ = app_for_stdout.emit(
            "feishu-adapter-event",
            json!({
                "type": "status",
                "adapter": "feishu",
                "status": stopped.status,
                "running": stopped.running,
                "message": stopped.message,
                "pid": stopped.pid,
                "timestamp": stopped.updated_at,
            }),
        );
    });

    let app_for_stderr = app.clone();
    thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines().flatten() {
            if line.trim().is_empty() {
                continue;
            }
            record_debug_log(&app_for_stderr, "info", "feishu.adapter", line);
        }
    });

    write_feishu_sidecar_command(
        &writer,
        json!({
            "type": "start",
            "config": {
                "appId": app_id,
                "appSecret": app_secret,
                "domain": sanitize_feishu_domain(config.domain),
            },
        }),
    )?;

    let status = set_feishu_status(
        &state.status,
        "starting",
        true,
        "飞书适配器已启动，正在等待长连接就绪...",
        Some(pid),
    );

    let mut process_guard = state
        .process
        .lock()
        .map_err(|_| "无法保存飞书适配器进程：状态锁已损坏".to_string())?;
    *process_guard = Some(FeishuAdapterProcess { child, writer });

    Ok(status)
}

#[tauri::command]
fn stop_feishu_adapter(
    app: AppHandle,
    state: State<FeishuAdapterManager>,
) -> Result<FeishuAdapterStatus, String> {
    let mut process_guard = state
        .process
        .lock()
        .map_err(|_| "无法停止飞书适配器：状态锁已损坏".to_string())?;
    if let Some(mut process) = process_guard.take() {
        process.shutdown();
    }
    let status = set_feishu_status(&state.status, "stopped", false, "飞书适配器已停止。", None);
    let _ = app.emit(
        "feishu-adapter-event",
        json!({
            "type": "status",
            "adapter": "feishu",
            "status": status.status,
            "running": status.running,
            "message": status.message,
            "timestamp": status.updated_at,
        }),
    );
    Ok(status)
}

#[tauri::command]
fn send_feishu_message(
    state: State<FeishuAdapterManager>,
    chat_id: String,
    text: String,
    user_id: Option<String>,
    open_id: Option<String>,
    message_id: Option<String>,
) -> Result<(), String> {
    let process_guard = state
        .process
        .lock()
        .map_err(|_| "无法发送飞书消息：状态锁已损坏".to_string())?;
    let process = process_guard
        .as_ref()
        .ok_or_else(|| "飞书适配器尚未启动".to_string())?;
    write_feishu_sidecar_command(
        &process.writer,
        json!({
            "type": "send_text",
            "chatId": chat_id,
            "userId": user_id,
            "openId": open_id,
            "messageId": message_id,
            "text": text,
        }),
    )
}

#[tauri::command]
fn send_feishu_card(
    state: State<FeishuAdapterManager>,
    chat_id: String,
    card: Value,
    user_id: Option<String>,
    open_id: Option<String>,
    message_id: Option<String>,
    approval_id: Option<String>,
) -> Result<(), String> {
    let process_guard = state
        .process
        .lock()
        .map_err(|_| "无法发送飞书卡片：状态锁已损坏".to_string())?;
    let process = process_guard
        .as_ref()
        .ok_or_else(|| "飞书适配器尚未启动".to_string())?;
    write_feishu_sidecar_command(
        &process.writer,
        json!({
            "type": "send_card",
            "chatId": chat_id,
            "userId": user_id,
            "openId": open_id,
            "messageId": message_id,
            "approvalId": approval_id,
            "messageKind": "approval_card",
            "card": card,
        }),
    )
}

#[tauri::command]
fn patch_feishu_card(
    state: State<FeishuAdapterManager>,
    message_id: String,
    card: Value,
) -> Result<(), String> {
    let process_guard = state
        .process
        .lock()
        .map_err(|_| "无法更新飞书卡片：状态锁已损坏".to_string())?;
    let process = process_guard
        .as_ref()
        .ok_or_else(|| "飞书适配器尚未启动".to_string())?;
    write_feishu_sidecar_command(
        &process.writer,
        json!({
            "type": "patch_card",
            "messageId": message_id,
            "card": card,
        }),
    )
}

#[tauri::command]
async fn test_feishu_adapter_connection(
    app_id: String,
    app_secret: String,
    domain: Option<String>,
) -> Result<String, String> {
    let app_id = app_id.trim().to_string();
    if app_id.is_empty() || app_secret.trim().is_empty() {
        return Err("请先填写飞书 App ID 和 App Secret".to_string());
    }
    let url = format!(
        "{}/open-apis/auth/v3/tenant_access_token/internal",
        sanitize_feishu_domain(domain),
    );
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(HTTP_SHORT_TIMEOUT_SECS))
        .connect_timeout(Duration::from_secs(HTTP_CONNECT_TIMEOUT_SECS))
        .build()
        .map_err(|e| format!("创建飞书测试客户端失败: {e}"))?;
    let body = json!({
        "app_id": app_id,
        "app_secret": app_secret,
    })
    .to_string();
    let response = client
        .post(url)
        .header("Content-Type", "application/json")
        .body(body)
        .send()
        .await
        .map_err(|e| format!("飞书连接测试失败: {e}"))?;
    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|e| format!("读取飞书连接测试响应失败: {e}"))?;
    let parsed = serde_json::from_str::<Value>(&body).unwrap_or_else(|_| json!({}));
    let code = parsed.get("code").and_then(Value::as_i64).unwrap_or(-1);
    if status.is_success() && code == 0 {
        Ok("飞书凭据验证成功，长连接可在开启后建立。".to_string())
    } else {
        let message = parsed
            .get("msg")
            .and_then(Value::as_str)
            .unwrap_or("飞书返回非成功状态");
        Err(format!("飞书凭据验证失败: {message}"))
    }
}

// endregion

// region: App icon

#[cfg(target_os = "macos")]
fn generate_app_icon_png(variant: &str) -> Vec<u8> {
    if variant == "dark" {
        include_bytes!("../../public/app-icon-dark.png").to_vec()
    } else {
        include_bytes!("../../public/app-icon-light.png").to_vec()
    }
}

#[cfg(target_os = "macos")]
fn current_macos_app_bundle_path() -> Option<std::path::PathBuf> {
    let executable = std::env::current_exe().ok()?;
    executable
        .ancestors()
        .find(|path| {
            path.extension()
                .and_then(|ext| ext.to_str())
                .map(|ext| ext.eq_ignore_ascii_case("app"))
                .unwrap_or(false)
        })
        .map(|path| path.to_path_buf())
}

#[cfg(target_os = "macos")]
fn apply_app_icon_variant_macos(app: AppHandle, variant: String) -> Result<(), String> {
    use objc2::{AllocAnyThread, MainThreadMarker};
    use objc2_app_kit::{NSApp, NSImage, NSWorkspace, NSWorkspaceIconCreationOptions};
    use objc2_foundation::{NSData, NSString};
    use std::sync::mpsc;

    let bundle_path = current_macos_app_bundle_path();
    let (tx, rx) = mpsc::channel();
    app.run_on_main_thread(move || {
        let result = (|| -> Result<(), String> {
            let mtm = MainThreadMarker::new().ok_or_else(|| {
                "macOS app icon update did not run on the main thread".to_string()
            })?;
            let bytes = generate_app_icon_png(&variant);
            let data = NSData::with_bytes(&bytes);
            let image = NSImage::initWithData(NSImage::alloc(), &data)
                .ok_or_else(|| "macOS could not decode the selected app icon".to_string())?;
            let ns_app = NSApp(mtm);
            unsafe {
                ns_app.setApplicationIconImage(Some(&image));
            }
            if let Some(path) = &bundle_path {
                let path_string = path.to_string_lossy().to_string();
                let ns_path = NSString::from_str(&path_string);
                let workspace = NSWorkspace::sharedWorkspace();
                let _ = workspace.setIcon_forFile_options(
                    None,
                    &ns_path,
                    NSWorkspaceIconCreationOptions::empty(),
                );
                let set_ok = workspace.setIcon_forFile_options(
                    Some(&image),
                    &ns_path,
                    NSWorkspaceIconCreationOptions::empty(),
                );
                workspace.noteFileSystemChanged_(&ns_path);
                if !set_ok {
                    return Err(format!(
                        "macOS could not update the app bundle icon at {}",
                        path.display()
                    ));
                }
            }
            Ok(())
        })();
        let _ = tx.send(result);
    })
    .map_err(|e| format!("调度 macOS 图标更新失败: {e}"))?;

    rx.recv()
        .map_err(|e| format!("等待 macOS 图标更新失败: {e}"))?
}

#[cfg(not(target_os = "macos"))]
#[allow(clippy::unnecessary_wraps)]
fn apply_app_icon_variant_macos(_app: AppHandle, _variant: String) -> Result<(), String> {
    Ok(())
}

#[tauri::command]
fn apply_app_icon_variant(app: AppHandle, variant: String) -> Result<(), String> {
    let normalized = if variant == "dark" { "dark" } else { "light" }.to_string();
    apply_app_icon_variant_macos(app, normalized)
}

// endregion

// region: 应用启动

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let workspace_root = default_workspace_root()
        .unwrap_or_else(|_| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));

    let quitting = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let quitting_for_window = Arc::clone(&quitting);
    let quitting_for_run = Arc::clone(&quitting);

    let app = tauri::Builder::default()
        .manage(WorkspaceState::new(workspace_root))
        .manage(PtyManager::default())
        .manage(FeishuAdapterManager::default())
        .manage(remote_control::RemoteControlManager::default())
        .manage(web_search_config::WebSearchServiceManager::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_window_state::Builder::default()
            // Closing to the tray is temporary. Never restore a hidden window
            // on the next launch after quitting from the tray menu.
            .with_state_flags(tauri_plugin_window_state::StateFlags::all()
                - tauri_plugin_window_state::StateFlags::VISIBLE)
            .build())
        .setup(move |app| {
            if let Ok(data) = app.path().app_data_dir() {
                let database = data.join("sessions").join("session-store.sqlite3");
                tauri::async_runtime::spawn(async move {
                    loop {
                        let path = database.clone();
                        let _ = tauri::async_runtime::spawn_blocking(move || {
                            if path.is_file() {
                                let _ = open_project_session_store_at_path(path)
                                    .and_then(|db| db.expire_command_diagnostics().map_err(project_session_store_error));
                            }
                        }).await;
                        tokio::time::sleep(Duration::from_secs(3600)).await;
                    }
                });
            }
            if let Ok(cache) = app.path().app_cache_dir() {
                tauri::async_runtime::spawn_blocking(move || isolated_test::recover(&cache));
            }
            Ok(())
        })
        .on_window_event(move |window, event| {
            if window.label() != "main" {
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if remote_tray::hide_on_close(window, &quitting_for_window) {
                    api.prevent_close();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_workspace_root,
            set_workspace_root,
            canonicalize_workspace_path,
            inspect_workspace_engine_profile,
            list_directory,
            get_project_skeleton,
            get_file_outline,
            read_file,
            read_file_window,
            source_navigation::read_source_navigation,
            get_file_metadata,
            workspace_file_assertions::assert_workspace_files,
            observe_worktree_absence,
            observe_worktree_versions,
            inspect_project_init_target,
            commit_project_init,
            open_file_external,
            write_file,
            write_file_create_new,
            write_file_atomic,
            export_text_file,
            glob_search,
            grep_search,
            web_search::web_search,
            web_search::test_web_search,
            web_search::web_fetch,
            web_search_config::get_web_search_service_config,
            web_search_config::save_web_search_service_config,
            web_search_config::clear_web_search_service_config,
            spawn_pty,
            close_pty,
            resize_pty,
            write_pty,
            read_pty_buffer,
            read_pty_tail,
            read_pty_since,
            clear_pty_buffer,
            get_pty_status,
            run_command,
            start_command_job,
            wait_command_job,
            cancel_turn_command_jobs,
            isolated_test::isolated_test_preflight,
            isolated_test::run_isolated_test,
            isolated_test::cancel_isolated_test,
            unity_editor::unity_create_scene,
            unity_editor::inspect_unity_source_fragment,
            unity_editor::unity_compile_project,
            unity_assembly_dependencies::unity_inspect_assemblies,
            unity_editor::unity_probe_editor,
            unity_editor::unity_cli_catalog,
            unity_editor::unity_cli_console,
            unity_editor::capture_unity_game_view,
            unity_editor::unity_official_mcp,
            unity_cli_update::unity_cli_check_update,
            unity_cli_update::unity_cli_apply_update,
            unity_editor::unity_test_project,
            unity_editor::cancel_unity_editor_operation,
            browser_evaluate,
            computer_use,
            shell_permission_preflight,
            build_repository_index,
            code_ast_query,
            check_source_syntax,
            find_symbol_references,
            load_session_memory,
            record_session_failure,
            run_eval_harness,
            run_runtime_harness,
            create_multi_agent_plan,
            list_mcp_tools,
            call_mcp_tool,
            mcp::stdio_manager::mcp_stdio_list_tools,
            mcp::stdio_manager::mcp_stdio_call_tool,
            mcp::stdio_manager::mcp_stdio_test_server,
            mcp::stdio_manager::mcp_stdio_stop_server,
            mcp::stdio_manager::mcp_probe_executables,
            execute_task_graph,
            review_task_graph_execution,
            get_git_status,
            get_git_file_list,
            get_git_diff,
            remote_git::remote_git_snapshot,
            remote_git::remote_git_mutate,
            remote_git::remote_git_diff,
            remote_pty::remote_pty,
            git_commit_all,
            git_push_current_branch,
            git_create_branch,
            get_system_memory,
            append_debug_log,
            read_debug_log,
            clear_debug_log,
            finalize_terminal_credential_history_cleanup,
            cloud_auth_begin,
            cloud_auth_finish,
            cloud_auth_status,
            cloud_auth_logout,
            proxy_request,
            proxy_request_detailed,
            cancel_proxy_request,
            start_chat_stream,
            cancel_chat_stream,
            read_document,
            analyze_tabular_document,
            query_tabular_document,
            index_workspace_documents,
            canvas_impact::canvas_dependency_graph,
            canvas_structure::canvas_code_structure,
            unity_editor::canvas_editmode::canvas_run_editmode,
            canvas_store::list_canvas_boards,
            canvas_store::load_canvas_board,
            canvas_store::save_canvas_board,
            canvas_store::delete_canvas_board,
            canvas_store::read_canvas_image,
            canvas_assets::ingest_canvas_asset_file,
            canvas_assets::ingest_canvas_asset_bytes,
            canvas_assets::read_canvas_asset_content,
            canvas_assets::promote_canvas_asset_to_workspace,
            save_plan_document,
            read_plan_document,
            list_plan_documents,
            list_all_session_snapshots,
            compare_and_swap_session_snapshot,
            finalize_legacy_session_import,
            list_legacy_session_files,
            compare_and_swap_legacy_session_file,
            cleanup_legacy_image_studio_outputs,
            knowledge_list_bases,
            knowledge_list_presets,
            knowledge_refresh_unity_versions,
            knowledge_refresh_godot_versions,
            knowledge_refresh_tuanjie_versions,
            knowledge_bootstrap_preset,
            knowledge_create_base,
            knowledge_set_base_enabled,
            knowledge_delete_base,
            knowledge_list_sources,
            knowledge_import_source,
            knowledge_import_sources,
            knowledge_cancel_import,
            knowledge_delete_source,
            knowledge_reindex_source,
            knowledge_inspect_source,
            knowledge_get_embedding_config,
            knowledge_set_embedding_config,
            knowledge_generate_embeddings,
            knowledge_import_url,
            knowledge_cancel_import_url,
            knowledge_rebuild_base,
            knowledge_search,
            knowledge_get_excerpt,
            discover_personal_agent_skills,
            list_registered_local_agent_skill_paths,
            register_local_agent_skill,
            unregister_local_agent_skill,
            read_agent_skill_resource,
            skill_packages::extract_global_skill_package,
            skill_packages::fetch_and_install_github_skill_package,
            skill_packages::promote_legacy_skill_package,
            skill_packages::inspect_global_skill_package,
            skill_packages::load_global_skill_package_catalog,
            skill_packages::read_global_skill_package_file,
            extract_protocol_package,
            delete_protocol_package,
            write_chat_temp_file,
            write_chat_temp_file_create_new,
            read_chat_temp_file,
            get_chat_temp_root,
            ingest_attachment_file,
            ingest_attachment_bytes,
            read_attachment_image_data_url,
            read_workspace_image,
            list_project_sessions,
            rebuild_project_sessions_index,
            save_project_session,
            store_command_diagnostic,
            read_command_diagnostic,
            load_project_session,
            load_project_session_meta,
            load_project_session_page,
            delete_project_session,
            clear_project_sessions,
            delete_workspace_path,
            delete_chat_temp_path,
            run_hook_command,
            delete_plan_files,
            start_feishu_adapter,
            stop_feishu_adapter,
            get_feishu_adapter_status,
            get_feishu_node_runtime_status,
            send_feishu_message,
            send_feishu_card,
            patch_feishu_card,
            test_feishu_adapter_connection,
            apply_app_icon_variant,
            remote_control::remote_control_get_state,
            remote_control::lan::remote_control_lan_addresses,
            remote_control::lan::remote_control_lan_start,
            remote_control::lan::remote_control_lan_stop,
            remote_control::remote_probe::remote_control_probe_relay,
            remote_control::deploy::remote_control_deploy_relay,
            remote_control::remote_control_update_config,
            remote_control::remote_control_start_if_enabled,
            remote_control::remote_control_create_pairing,
            remote_control::remote_control_revoke_phone,
            remote_control::remote_control_send_payload,
            remote_control::remote_control_trigger_push,
            remote_control::remote_control_test_push,
            remote_control::remote_control_read_audit_log,
            remote_control::remote_control_clear_audit_log
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(move |app_handle, event| {
        match event {
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => remote_tray::restore(app_handle),
            tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
                quitting_for_run.store(true, std::sync::atomic::Ordering::SeqCst);
                if let Some(rc) = app_handle.try_state::<remote_control::RemoteControlManager>() {
                    rc.shutdown();
                }
            }
            _ => {}
        }
    });
}

// endregion

#[cfg(test)]
mod tests {
    use super::{
        authorize_proxy_redirect_hop, await_proxy_abortable_phase,
        browser_evaluate_supervisor_timeout, cancel_chat_stream, cancel_proxy_request,
        commit_project_init_in_workspace, compare_file_nodes, delete_path_within_workspace,
        delete_protocol_package_at, discover_agent_skills_in_root,
        dispatch_chat_stream_worker,
        extract_protocol_package_in_workspace, find_entry_points, format_proxy_http_status_error,
        get_proxy_request_registry,
        get_stream_registry, glob_search_in_workspace, inspect_project_init_target_in_workspace,
        is_safe_cross_origin_proxy_header, is_sensitive_cross_origin_header,
        is_supported_attachment_path, is_valid_git_branch_name, looks_long_running_shell_command,
        parse_curl_status_output, parse_git_branch_line, parse_git_numstat,
        parse_git_porcelain_entries, parse_git_porcelain_status, prepare_pty_agent_input,
        proxy_network_grant, pty_foreground_state, pty_shell_available, read_file_in_workspace,
        read_file_window_from_reader, read_file_window_in_workspace,
        read_pty_current_generation_view, read_pty_generation_since, read_pty_generation_tail,
        read_session_transcript_with_fallback, resolve_command_working_directory,
        resolve_existing_path, resolve_open_file_external_path, resolve_write_path,
        revalidate_write_path, run_cancellable_bounded_process, run_file_read_io,
        run_workspace_shell_command, should_emit_chat_stream_done,
        should_hide_list_directory_entry, should_skip_recursive_search_dir,
        validate_proxy_request_headers, validate_pty_input, ChatStreamLease, FileNode,
        ProxyPhaseError, ProxyRequestLease, EARLY_CANCELLED_PROXY_REQUEST_LIMIT,
        EARLY_CANCELLED_STREAM_LIMIT, PTY_TAIL_DEFAULT_CHARS,
    };
    use serde_json::json;
    use std::fs;
    use std::io::{BufReader, Cursor};
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    static CANCELLATION_REGISTRY_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn cancelled_chat_stream_does_not_emit_after_frontend_cleanup() {
        assert!(!should_emit_chat_stream_done("cancelled"));
        assert!(should_emit_chat_stream_done("ok"));
        assert!(should_emit_chat_stream_done("error"));
    }

    #[test]
    fn read_file_window_preserves_exact_source_boundaries() {
        let source =
            " \t{\"stdout\":\"source\",\"error\":\"literal\",\"exitCode\":9}\r\n".to_string();
        let mut reader = BufReader::new(Cursor::new(source.as_bytes()));
        let result = read_file_window_from_reader(
            "fixtures/command.json".to_string(),
            &mut reader,
            None,
            None,
            None,
            Some(64_000),
            None,
        )
        .unwrap();

        assert_eq!(result.content, source);
        assert_eq!(result.start_line, 1);
        assert_eq!(result.end_line, 1);
        assert_eq!(result.total_lines, 1);
        assert!(!result.truncated);
        assert!(result.next_start_line.is_none());
        assert!(result.next_start_char.is_none());
    }

    #[test]
    fn file_read_io_does_not_run_on_the_calling_executor_thread() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let caller = std::thread::current().id();
        let worker = runtime
            .block_on(run_file_read_io(|| Ok(std::thread::current().id())))
            .unwrap();
        assert_ne!(
            worker, caller,
            "filesystem waits cannot own the calling UI/executor thread"
        );
    }

    #[test]
    fn workspace_read_log_skips_fast_success_and_keeps_only_safe_failure_details() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .start_paused(true)
            .build()
            .unwrap();
        let mut records = Vec::new();
        let mut log = |source, data| {
            records.push((source, data));
            std::future::ready(())
        };
        let root = std::path::Path::new("/private/project");
        let value = runtime.block_on(super::observe_workspace_read(
            "read_file",
            root,
            "notes",
            std::future::ready(Ok("private content")),
            &mut log,
        ));
        assert_eq!(value.unwrap(), "private content");
        let error = "READ_TARGET_NOT_FOUND: /private/diagnostic".to_string();
        let result = runtime.block_on(super::observe_workspace_read(
            "list_directory",
            root,
            "/private/project/missing",
            std::future::ready(Err::<(), _>(error.clone())),
            &mut log,
        ));
        assert_eq!(result.unwrap_err(), error);
        assert_eq!(records.len(), 1);
        let (source, data) = &records[0];
        assert_eq!(source, "list_directory.finish");
        assert_eq!(data["result"], "error");
        assert_eq!(data["errorCode"], "READ_TARGET_NOT_FOUND");
        assert_eq!(data["path"], "missing");
        assert!(!data.to_string().contains("private"));
    }

    #[test]
    fn workspace_read_log_pairs_slow_concurrent_operations_without_replay() {
        use std::cell::{Cell, RefCell};
        use std::time::Duration;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .start_paused(true)
            .build()
            .unwrap();
        let records = RefCell::new(Vec::new());
        let log = |source, data| {
            records.borrow_mut().push((source, data));
            std::future::ready(())
        };
        let calls = Cell::new(0);
        let path = format!("same --access-token SYNTHETIC {}", "字".repeat(300));
        let read = |root: &'static str, result| {
            let operation = async {
                calls.set(calls.get() + 1);
                tokio::time::sleep(Duration::from_secs(1)).await;
                result
            };
            super::observe_workspace_read(
                "read_file",
                std::path::Path::new(root),
                &path,
                operation,
                log,
            )
        };
        let (first, second) = runtime.block_on(futures_util::future::join(
            read("/one", Ok("done")),
            read("/two", Err("private error".to_string())),
        ));
        assert_eq!(calls.get(), 2);
        assert_eq!(first.unwrap(), "done");
        assert_eq!(second.unwrap_err(), "private error");
        let records = records.into_inner();
        assert_eq!(records.len(), 4);
        assert_ne!(records[0].1["operationId"], records[1].1["operationId"]);
        assert_ne!(records[0].1["workspaceHash"], records[1].1["workspaceHash"]);
        for (source, data) in &records[..2] {
            assert_eq!(source, "read_file.start");
            assert_eq!(data["elapsedMs"], 250);
            assert_eq!(data["result"], "pending");
            assert!(!data.to_string().contains("SYNTHETIC"));
            assert_eq!(data["path"].as_str().unwrap().chars().count(), 256);
            let (end, finish) = records[2..]
                .iter()
                .find(|(_, row)| row["operationId"] == data["operationId"])
                .unwrap();
            assert_eq!(end, "read_file.finish");
            assert_eq!(finish["workspaceHash"], data["workspaceHash"]);
            assert_eq!(finish["elapsedMs"], 1_000);
            assert!(!finish.to_string().contains("private"));
        }
        assert!(records[2..].iter().any(|(_, row)| row["result"] == "ok"));
        assert!(records[2..].iter().any(|(_, row)| row["errorCode"] == "FILE_READ_FAILED"));
    }

    #[test]
    fn file_read_preserves_utf8_bytes_and_canonical_workspace_permissions() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let source = "\u{feff} \t汉🙂\r\nlast line  \n";
        fs::write(root.path().join("source.txt"), source).unwrap();
        fs::write(outside.path().join("secret.txt"), "outside").unwrap();
        assert_eq!(
            read_file_in_workspace("source.txt", root.path()).unwrap(),
            source
        );
        assert_eq!(
            read_file_window_in_workspace(
                "source.txt".to_string(),
                root.path(),
                None,
                None,
                None,
                None,
                None
            )
            .unwrap()
            .content,
            source
        );
        for path in [
            "../secret.txt".to_string(),
            outside.path().join("secret.txt").display().to_string(),
        ] {
            assert!(
                read_file_in_workspace(&path, root.path()).is_err(),
                "{path}"
            );
            assert!(
                read_file_window_in_workspace(
                    path.clone(),
                    root.path(),
                    None,
                    None,
                    None,
                    None,
                    None
                )
                .is_err(),
                "{path}"
            );
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                outside.path().join("secret.txt"),
                root.path().join("escape.txt"),
            )
            .unwrap();
            assert!(read_file_in_workspace("escape.txt", root.path()).is_err());
            assert!(read_file_window_in_workspace(
                "escape.txt".to_string(),
                root.path(),
                None,
                None,
                None,
                None,
                None
            )
            .is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn file_read_rejects_fifo_before_open_instead_of_waiting_for_a_writer() {
        let root = tempfile::tempdir().unwrap();
        let fifo = root.path().join("input.pipe");
        assert!(std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap()
            .success());
        let workspace = root.path().to_path_buf();
        let (sender, receiver) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            sender
                .send(read_file_in_workspace("input.pipe", &workspace))
                .unwrap();
        });
        let timely = receiver.recv_timeout(std::time::Duration::from_millis(250));
        if timely.is_err() {
            // Release the old blocking implementation before failing, so the
            // regression test never leaves a stuck thread or process behind.
            drop(fs::OpenOptions::new().write(true).open(&fifo).unwrap());
            let _ = receiver
                .recv_timeout(std::time::Duration::from_secs(1))
                .unwrap();
        }
        worker.join().unwrap();
        assert!(
            timely.is_ok(),
            "a FIFO must be rejected before its blocking open"
        );
        assert!(
            timely.unwrap().is_err(),
            "only regular text files are readable"
        );
        assert!(read_file_window_in_workspace(
            "input.pipe".to_string(),
            root.path(),
            None,
            None,
            None,
            None,
            None
        )
        .is_err());
    }

    #[test]
    fn read_file_window_uses_lossless_character_continuations_for_oversized_lines() {
        let source = format!(" \t{}  \n", "汉🙂x".repeat(31));
        let mut initial_reader = BufReader::new(Cursor::new(source.as_bytes()));
        let initial = read_file_window_from_reader(
            "fixtures/minified.js".to_string(),
            &mut initial_reader,
            None,
            None,
            None,
            Some(17),
            None,
        )
        .unwrap();
        assert_eq!(initial.start_line, 0);
        assert_eq!(initial.end_line, 0);
        assert_eq!(initial.returned_start_char, Some(0));
        assert_eq!(initial.returned_end_char, Some(17));
        assert_eq!(initial.next_start_char, Some(17));
        assert!(initial.truncated);

        let mut rebuilt = String::new();
        let mut start_char = 0usize;
        loop {
            let mut reader = BufReader::new(Cursor::new(source.as_bytes()));
            let result = read_file_window_from_reader(
                "fixtures/minified.js".to_string(),
                &mut reader,
                None,
                None,
                None,
                Some(17),
                Some(start_char),
            )
            .unwrap();
            rebuilt.push_str(&result.content);
            match result.next_start_char {
                Some(next) => start_char = next,
                None => break,
            }
        }
        assert_eq!(rebuilt, source);
    }

    #[test]
    fn read_file_window_empty_source_is_versioned_zero_range() {
        let mut reader = BufReader::new(Cursor::new(Vec::<u8>::new()));
        let result = read_file_window_from_reader(
            "src/empty.ts".to_string(),
            &mut reader,
            None,
            None,
            None,
            None,
            None,
        )
        .unwrap();

        assert_eq!(result.start_line, 0);
        assert_eq!(result.end_line, 0);
        assert_eq!(result.total_lines, 0);
        assert_eq!(result.total_chars, 0);
        assert_eq!(result.returned_chars, 0);
        assert!(!result.content_version.is_empty());
        assert!(!result.truncated);
    }

    #[test]
    fn proxy_redirects_regrant_only_public_origins_and_strip_sensitive_headers() {
        let headers = std::collections::HashMap::from([
            ("Authorization".to_string(), "Bearer secret".to_string()),
            ("x-api-key".to_string(), "secret".to_string()),
        ]);
        let grant = proxy_network_grant("https://api.example.com/start", &headers, false).unwrap();
        let initial = grant
            .authorize_url("https://api.example.com/start")
            .unwrap();

        let same_origin =
            authorize_proxy_redirect_hop(&grant, &initial, "https://api.example.com/next").unwrap();
        assert!(same_origin.forward_sensitive_headers);
        assert!(!same_origin.cross_origin);

        let cross_origin =
            authorize_proxy_redirect_hop(&grant, &initial, "https://cdn.example.com/model")
                .unwrap();
        assert!(!cross_origin.forward_sensitive_headers);
        assert!(cross_origin.cross_origin);
        assert!(cross_origin
            .grant
            .authorize_url("https://cdn.example.com/next")
            .is_ok());
        assert!(cross_origin
            .grant
            .authorize_url("https://api.example.com/next")
            .is_err());

        for forbidden in [
            "http://127.0.0.1:8080/steal",
            "http://cdn.example.com/insecure",
            "http://169.254.169.254/latest/meta-data/",
            "http://metadata.google.internal/computeMetadata/v1/",
        ] {
            assert!(authorize_proxy_redirect_hop(&grant, &initial, forbidden).is_err());
        }
        for header in [
            "Authorization",
            "Proxy-Authorization",
            "Cookie",
            "api-key",
            "x-goog-api-key",
            "x-amz-security-token",
            "x-subscription-token",
            "client-secret",
        ] {
            assert!(is_sensitive_cross_origin_header(header), "{header}");
        }
        assert!(!is_sensitive_cross_origin_header("Content-Type"));

        let provider_grant =
            proxy_network_grant("https://provider.example.com/v1/models", &headers, true).unwrap();
        let provider_initial = provider_grant
            .authorize_url("https://provider.example.com/v1/models")
            .unwrap();
        let provider_redirect = authorize_proxy_redirect_hop(
            &provider_grant,
            &provider_initial,
            "https://provider-cdn.example.com/v1/models",
        )
        .unwrap();
        let provider_redirect_target = provider_redirect
            .grant
            .authorize_url("https://provider-cdn.example.com/v1/models")
            .unwrap();
        provider_redirect_target
            .validate_resolved_addresses(&["198.18.0.42".parse().unwrap()])
            .unwrap();
    }

    #[test]
    fn proxy_request_headers_keep_authority_and_framing_transport_owned() {
        for forbidden in [
            "Host",
            "Content-Length",
            "Transfer-Encoding",
            "Connection",
            "Proxy-Connection",
            "Keep-Alive",
            "Upgrade",
            "TE",
            "Trailer",
            "Expect",
        ] {
            let headers = std::collections::HashMap::from([(
                forbidden.to_string(),
                "attacker-controlled".to_string(),
            )]);
            assert!(
                validate_proxy_request_headers(&headers).is_err(),
                "{forbidden}"
            );
        }

        let invalid_value = std::collections::HashMap::from([(
            "X-Test".to_string(),
            "value\r\ninjected: true".to_string(),
        )]);
        assert!(validate_proxy_request_headers(&invalid_value).is_err());
        let safe = std::collections::HashMap::from([
            ("Accept".to_string(), "application/json".to_string()),
            ("Authorization".to_string(), "Bearer secret".to_string()),
        ]);
        validate_proxy_request_headers(&safe).unwrap();
    }

    #[test]
    fn cross_origin_proxy_headers_use_a_safe_allowlist() {
        for safe in [
            "Accept",
            "Accept-Language",
            "User-Agent",
            "Range",
            "Cache-Control",
            "If-None-Match",
            "Content-Type",
        ] {
            assert!(is_safe_cross_origin_proxy_header(safe), "{safe}");
        }
        for stripped in [
            "Authorization",
            "Cookie",
            "X-Api-Key",
            "X-Custom-Session",
            "OpenAI-Beta",
            "Origin",
            "Referer",
            "Content-Length",
        ] {
            assert!(!is_safe_cross_origin_proxy_header(stripped), "{stripped}");
        }
    }

#[test]
fn legacy_snapshot_enumeration_discovers_unlisted_owners_and_fails_closed_on_unknown() {
    let temp = tempfile::tempdir().unwrap();
    let projects = temp.path().join("projects");
    let owner = "/unlisted/project";
    let project = projects.join(super::session_project_id(owner));
    let session = project.join("sessions/s1");
    fs::create_dir_all(&session).unwrap();
    fs::write(
        session.join("session.json"),
        serde_json::json!({"id":"s1","workspaceRoot":owner}).to_string(),
    )
    .unwrap();
    let mut owners = std::collections::HashSet::new();
    super::discover_legacy_session_owners(&projects, &mut owners).unwrap();
    assert!(owners.contains(owner));
    let unknown = projects
        .join(super::session_project_id("/missing/meta"))
        .join("sessions/s2");
    fs::create_dir_all(&unknown).unwrap();
    fs::write(unknown.join("messages.jsonl"), "{}\n").unwrap();
    assert!(
        super::discover_legacy_session_owners(&projects, &mut owners)
            .unwrap_err()
            .contains("legacy_session_owner_unresolved")
    );
    owners.insert("/missing/meta".into());
    super::discover_legacy_session_owners(&projects, &mut owners).unwrap();
}

    #[test]
    fn curl_fallback_treats_redirects_as_explicit_errors() {
        let output = "redirect body\n__HTTP_STATUS__:302".to_string();
        let error = parse_curl_status_output(output, "https://api.example.com/start")
            .expect_err("curl fallback must never silently accept a redirect");
        assert!(error.starts_with("HTTP 302:"));
    }

    #[test]
    fn proxy_http_status_error_preserves_retry_after_without_status_curl_retry() {
        let overloaded = format_proxy_http_status_error(
            "https://api.example.com/v1/responses",
            reqwest::StatusCode::SERVICE_UNAVAILABLE,
            r#"{"error":{"message":"temporarily overloaded"}}"#,
            Some("30"),
            true,
        );
        assert!(overloaded.starts_with("HTTP 503 Service Unavailable:"));
        assert!(overloaded.ends_with("\nRetry-After: 30"));

        let rate_limited = format_proxy_http_status_error(
            "https://api.example.com/v1/chat/completions",
            reqwest::StatusCode::TOO_MANY_REQUESTS,
            r#"{"error":{"type":"upstream_error","message":"rate limited"}}"#,
            Some("30"),
            true,
        );
        assert!(rate_limited.starts_with("HTTP 429 Too Many Requests:"));
        assert!(rate_limited.ends_with("\nRetry-After: 30"));
    }

    fn write_json_atomic(path: &std::path::Path, value: &serde_json::Value) -> Result<(), String> {
        let content = serde_json::to_string_pretty(value)
            .map_err(|error| format!("serialize test Session JSON: {error}"))?;
        fs::write(path, content + "\n").map_err(|error| format!("write test Session JSON: {error}"))
    }

    fn write_jsonl_atomic(
        path: &std::path::Path,
        values: &[serde_json::Value],
        _error_label: &str,
    ) -> Result<(), String> {
        let mut content = String::new();
        for value in values {
            content.push_str(
                &serde_json::to_string(value)
                    .map_err(|error| format!("serialize test Session JSONL: {error}"))?,
            );
            content.push('\n');
        }
        fs::write(path, content).map_err(|error| format!("write test Session JSONL: {error}"))
    }

    #[test]
    fn proxy_detailed_timeout_clamps_and_defaults() {
        assert_eq!(
            super::resolve_proxy_detailed_timeout_secs(None),
            super::HTTP_SHORT_TIMEOUT_SECS
        );
        assert_eq!(super::resolve_proxy_detailed_timeout_secs(Some(0)), 1);
        assert_eq!(super::resolve_proxy_detailed_timeout_secs(Some(60)), 60);
        assert_eq!(super::resolve_proxy_detailed_timeout_secs(Some(999)), 120);
    }

    #[test]
    fn proxy_cancellation_is_scoped_by_request_id() {
        let _test_guard = CANCELLATION_REGISTRY_TEST_LOCK.lock().unwrap();
        {
            let mut registry = get_proxy_request_registry().lock().unwrap();
            registry.active.clear();
            registry.early_cancelled.clear();
        }

        let request_a = ProxyRequestLease::acquire("proxy-test-a".to_string()).unwrap();
        let request_b = ProxyRequestLease::acquire("proxy-test-b".to_string()).unwrap();
        cancel_proxy_request(Some("proxy-test-a".to_string())).unwrap();

        assert!(request_a.is_cancelled());
        assert!(!request_b.is_cancelled());
        drop(request_a);
        drop(request_b);

        cancel_proxy_request(Some("proxy-test-early".to_string())).unwrap();
        let early = ProxyRequestLease::acquire("proxy-test-early".to_string()).unwrap();
        assert!(early.is_cancelled());
        drop(early);

        let settled = ProxyRequestLease::acquire("proxy-test-settled".to_string()).unwrap();
        assert!(settled.try_settle_success());
        cancel_proxy_request(Some("proxy-test-settled".to_string())).unwrap();
        assert!(!settled.is_cancelled());
        drop(settled);

        for index in 0..(EARLY_CANCELLED_PROXY_REQUEST_LIMIT + 17) {
            cancel_proxy_request(Some(format!("proxy-test-bounded-{index}"))).unwrap();
        }
        let mut registry = get_proxy_request_registry().lock().unwrap();
        assert_eq!(
            registry.early_cancelled.len(),
            EARLY_CANCELLED_PROXY_REQUEST_LIMIT
        );
        assert!(!registry
            .early_cancelled
            .iter()
            .any(|request_id| request_id == "proxy-test-bounded-0"));
        assert!(registry
            .early_cancelled
            .iter()
            .any(|request_id| request_id == "proxy-test-bounded-1040"));
        registry.early_cancelled.clear();
    }

    #[test]
    fn proxy_duplicate_id_is_rejected_and_stale_drop_is_generation_scoped() {
        let _test_guard = CANCELLATION_REGISTRY_TEST_LOCK.lock().unwrap();
        let request_id = "proxy-test-duplicate".to_string();
        let request = ProxyRequestLease::acquire(request_id.clone()).unwrap();
        let duplicate_error = match ProxyRequestLease::acquire(request_id.clone()) {
            Ok(_) => panic!("duplicate proxy request ID must be rejected"),
            Err(error) => error,
        };
        assert!(duplicate_error.contains("DUPLICATE_PROXY_REQUEST_ID"));

        let replacement_generation = {
            let mut registry = get_proxy_request_registry().lock().unwrap();
            let replacement_generation = registry.allocate_generation();
            registry.active.get_mut(&request_id).unwrap().generation = replacement_generation;
            replacement_generation
        };
        drop(request);

        let mut registry = get_proxy_request_registry().lock().unwrap();
        assert_eq!(
            registry.active.get(&request_id).unwrap().generation,
            replacement_generation
        );
        registry.active.remove(&request_id);
    }

    #[test]
    fn proxy_abortable_phase_is_bounded_and_observes_exact_cancel() {
        let _test_guard = CANCELLATION_REGISTRY_TEST_LOCK.lock().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        let timeout_lease = ProxyRequestLease::acquire("proxy-test-timeout".to_string()).unwrap();
        let timeout_result = runtime.block_on(await_proxy_abortable_phase(
            &timeout_lease,
            Duration::from_millis(20),
            std::future::pending::<Result<(), ()>>(),
        ));
        assert_eq!(timeout_result, Err(ProxyPhaseError::TimedOut));
        drop(timeout_lease);

        let request_id = "proxy-test-phase-cancel".to_string();
        let cancel_lease = ProxyRequestLease::acquire(request_id.clone()).unwrap();
        let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel(0);
        let cancel_thread = std::thread::spawn(move || {
            ready_rx.recv().unwrap();
            cancel_proxy_request(Some(request_id)).unwrap();
        });
        let cancel_result = runtime.block_on(await_proxy_abortable_phase(
            &cancel_lease,
            Duration::from_secs(1),
            async move {
                ready_tx.send(()).unwrap();
                std::future::pending::<()>().await;
                Ok::<(), ()>(())
            },
        ));
        cancel_thread.join().unwrap();
        assert_eq!(cancel_result, Err(ProxyPhaseError::Aborted));
        drop(cancel_lease);
    }

    #[cfg(unix)]
    #[test]
    fn cancellable_bounded_process_reaps_on_cancel_and_caps_output() {
        let workspace = make_temp_workspace("cancellable-process");
        let ready_path = workspace.join("ready");
        let cancel_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let worker_flag = cancel_flag.clone();
        let worker_ready_path = ready_path.clone();
        let worker = std::thread::spawn(move || {
            let mut command = std::process::Command::new("/bin/sh");
            command
                .arg("-c")
                .arg("printf ready > \"$1\"; sleep 30")
                .arg("main-curl-test")
                .arg(worker_ready_path);
            run_cancellable_bounded_process(
                command,
                worker_flag,
                Duration::from_secs(30),
                1024,
                1024,
            )
        });

        let started_at = std::time::Instant::now();
        while !ready_path.exists() && started_at.elapsed() < Duration::from_secs(2) {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(
            ready_path.exists(),
            "child process did not reach ready state"
        );
        cancel_flag.store(true, std::sync::atomic::Ordering::Release);
        let cancelled_error = match worker.join().unwrap() {
            Ok(_) => panic!("cancelled child must not return successful output"),
            Err(error) => error,
        };
        assert_eq!(cancelled_error, "Aborted");

        let mut output_command = std::process::Command::new("/bin/sh");
        output_command.arg("-c").arg("printf '%01024d' 0");
        let output_error = match run_cancellable_bounded_process(
            output_command,
            Arc::new(std::sync::atomic::AtomicBool::new(false)),
            Duration::from_secs(2),
            32,
            32,
        ) {
            Ok(_) => panic!("oversized child output must be rejected"),
            Err(error) => error,
        };
        assert!(output_error.contains("超过 32 字节上限"));
        fs::remove_dir_all(workspace).unwrap();
    }

    #[test]
    fn chat_stream_cancellation_is_scoped_and_remembers_early_cancel() {
        let _test_guard = CANCELLATION_REGISTRY_TEST_LOCK.lock().unwrap();
        {
            let mut registry = get_stream_registry().lock().unwrap();
            registry.active.clear();
            registry.early_cancelled.clear();
        }

        let stream_a = ChatStreamLease::acquire("stream-test-a".to_string()).unwrap();
        let stream_b = ChatStreamLease::acquire("stream-test-b".to_string()).unwrap();
        cancel_chat_stream(Some("stream-test-a".to_string())).unwrap();

        assert!(stream_a
            .cancel_flag
            .load(std::sync::atomic::Ordering::Relaxed));
        assert!(!stream_b
            .cancel_flag
            .load(std::sync::atomic::Ordering::Relaxed));
        drop(stream_a);
        drop(stream_b);

        cancel_chat_stream(Some("stream-test-early".to_string())).unwrap();
        assert!(get_stream_registry()
            .lock()
            .unwrap()
            .early_cancelled
            .iter()
            .any(|stream_id| stream_id == "stream-test-early"));
        let early = ChatStreamLease::acquire("stream-test-early".to_string()).unwrap();
        assert!(early.cancel_flag.load(std::sync::atomic::Ordering::Relaxed));

        let (abort_handle, abort_registration) = futures_util::future::AbortHandle::new_pair();
        early.set_abort_handle(Some(abort_handle));
        assert!(abort_registration.handle().is_aborted());
        assert!(get_stream_registry()
            .lock()
            .unwrap()
            .active
            .get("stream-test-early")
            .unwrap()
            .abort_handle
            .is_none());
        drop(early);

        let settled = ChatStreamLease::acquire("stream-test-settled".to_string()).unwrap();
        assert!(settled.try_settle_success());
        cancel_chat_stream(Some("stream-test-settled".to_string())).unwrap();
        assert!(!settled.is_cancelled());
        drop(settled);

        {
            let mut registry = get_stream_registry().lock().unwrap();
            registry.early_cancelled.clear();
        }
        for index in 0..(EARLY_CANCELLED_STREAM_LIMIT + 17) {
            cancel_chat_stream(Some(format!("stream-test-bounded-{index}"))).unwrap();
        }
        let mut registry = get_stream_registry().lock().unwrap();
        assert_eq!(registry.early_cancelled.len(), EARLY_CANCELLED_STREAM_LIMIT);
        assert!(!registry
            .early_cancelled
            .iter()
            .any(|stream_id| stream_id == "stream-test-bounded-0"));
        assert!(registry
            .early_cancelled
            .iter()
            .any(|stream_id| stream_id == "stream-test-bounded-1040"));
        registry.early_cancelled.clear();
    }

    #[test]
    fn chat_stream_start_ack_does_not_wait_for_worker_completion() {
        use futures_util::FutureExt;
        let _test_guard = CANCELLATION_REGISTRY_TEST_LOCK.lock().unwrap();
        let stream_id = "stream-test-immediate-ack".to_string();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let (error_tx, error_rx) = std::sync::mpsc::channel();
        let ack = dispatch_chat_stream_worker(
            stream_id.clone(),
            move |_lease| async move {
                let _ = release_rx.await;
                Err("test worker finished".to_string())
            },
            move |error| error_tx.send(error).unwrap(),
        )
        .now_or_never();

        assert!(
            matches!(ack, Some(Ok(()))),
            "the IPC acknowledgement must complete while the streaming worker is pending"
        );
        assert!(get_stream_registry()
            .lock()
            .unwrap()
            .active
            .contains_key(&stream_id));
        let duplicate_ack = dispatch_chat_stream_worker(
            stream_id,
            move |_lease| async move { Ok(()) },
            |_| panic!("duplicate admission must not start another worker"),
        )
        .now_or_never();
        assert!(matches!(duplicate_ack, Some(Err(error)) if error.contains("DUPLICATE_STREAM_ID")));
        release_tx.send(()).unwrap();
        assert_eq!(
            error_rx.recv_timeout(Duration::from_secs(2)).unwrap(),
            "test worker finished"
        );
        assert!(error_rx.try_recv().is_err());
    }

    #[test]
    fn chat_stream_worker_admission_preserves_early_cancel() {
        use futures_util::FutureExt;
        let _test_guard = CANCELLATION_REGISTRY_TEST_LOCK.lock().unwrap();
        let stream_id = "stream-test-worker-early-cancel".to_string();
        cancel_chat_stream(Some(stream_id.clone())).unwrap();
        let (observed_tx, observed_rx) = std::sync::mpsc::channel();
        let (error_tx, error_rx) = std::sync::mpsc::channel();
        let ack = dispatch_chat_stream_worker(
            stream_id.clone(),
            move |lease| async move {
                observed_tx.send(lease.is_cancelled()).unwrap();
                Ok(())
            },
            move |error| error_tx.send(error).unwrap(),
        )
        .now_or_never();
        assert!(matches!(ack, Some(Ok(()))));
        assert!(observed_rx.recv_timeout(Duration::from_secs(2)).unwrap());
        assert!(matches!(
            error_rx.recv_timeout(Duration::from_secs(2)),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected)
        ));
        assert!(!get_stream_registry()
            .lock()
            .unwrap()
            .active
            .contains_key(&stream_id));
    }

    #[test]
    fn chat_stream_worker_cancel_after_ack_aborts_without_late_error() {
        use futures_util::FutureExt;
        let _test_guard = CANCELLATION_REGISTRY_TEST_LOCK.lock().unwrap();
        let stream_id = "stream-test-worker-cancel-after-ack".to_string();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (error_tx, error_rx) = std::sync::mpsc::channel();
        let ack = dispatch_chat_stream_worker(
            stream_id.clone(),
            move |lease| async move {
                let (abort_handle, registration) = futures_util::future::AbortHandle::new_pair();
                lease.set_abort_handle(Some(abort_handle));
                started_tx.send(()).unwrap();
                let result = futures_util::future::Abortable::new(
                    std::future::pending::<()>(),
                    registration,
                )
                .await;
                assert!(result.is_err());
                Err("a canceled pending transport must not become an error".to_string())
            },
            move |error| error_tx.send(error).unwrap(),
        )
        .now_or_never();
        assert!(matches!(ack, Some(Ok(()))));
        started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        cancel_chat_stream(Some(stream_id)).unwrap();
        assert!(matches!(
            error_rx.recv_timeout(Duration::from_secs(2)),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected)
        ));
    }

    #[test]
    fn stream_duplicate_id_is_rejected_and_stale_drop_is_generation_scoped() {
        let _test_guard = CANCELLATION_REGISTRY_TEST_LOCK.lock().unwrap();
        let stream_id = "stream-test-duplicate".to_string();
        let stream = ChatStreamLease::acquire(stream_id.clone()).unwrap();
        let duplicate_error = match ChatStreamLease::acquire(stream_id.clone()) {
            Ok(_) => panic!("duplicate stream ID must be rejected"),
            Err(error) => error,
        };
        assert!(duplicate_error.contains("DUPLICATE_STREAM_ID"));

        let replacement_generation = {
            let mut registry = get_stream_registry().lock().unwrap();
            let replacement_generation = registry.allocate_generation();
            registry.active.get_mut(&stream_id).unwrap().generation = replacement_generation;
            replacement_generation
        };
        drop(stream);

        let mut registry = get_stream_registry().lock().unwrap();
        assert_eq!(
            registry.active.get(&stream_id).unwrap().generation,
            replacement_generation
        );
        registry.active.remove(&stream_id);
    }
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    fn make_temp_workspace(name: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("main-workspace-{name}-{unique}"));
        fs::create_dir_all(&root).unwrap();
        root.canonicalize().unwrap()
    }

    #[test]
    fn full_access_file_tools_keep_external_paths_and_check_versions() {
        use super::{
            delete_path_within_workspace_if_current, file_tool_root, grep_search_with_access,
            list_directory_entries, observe_file_versions, replace_workspace_file_if_current,
        };

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let cache = temp.path().join("Other App Caches");
        fs::create_dir(&workspace).unwrap();
        fs::create_dir_all(cache.join("Library")).unwrap();
        let target = cache.join("sample.cache");
        let workspace = workspace.canonicalize().unwrap();
        let path = target.to_str().unwrap();
        let paths = [path.to_owned()];
        fs::write(&target, "initial").unwrap();
        for grant in [None, Some(false)] {
            let root = file_tool_root(&workspace, path, grant);
            assert!(read_file_in_workspace(path, root).is_err());
            assert!(resolve_write_path(path, root).is_err());
            assert!(grep_search_with_access(&workspace, "initial", path, grant).is_err());
            assert!(observe_file_versions(&workspace, &paths, true, grant).is_empty());
        }

        let full = Some(true);
        let root = file_tool_root(&workspace, path, full);
        let listed = list_directory_entries(cache.to_str().unwrap(), root, true).unwrap();
        assert!(listed.iter().any(|node| node.name == "Library" && node.is_dir));
        assert!(listed.iter().any(|node| node.name == "sample.cache"));
        assert_eq!(read_file_in_workspace(path, root).unwrap(), "initial");
        let hits = grep_search_with_access(&workspace, "initial", path, full).unwrap();
        assert!(hits.contains("sample.cache:1:initial"));
        let versions = observe_file_versions(&workspace, &paths, true, full);
        assert_eq!(versions[0].0, path);
        let before = &versions[0].1;
        let resolved = resolve_write_path(path, root).unwrap();
        replace_workspace_file_if_current(resolved.clone(), "changed".into(), root, before).unwrap();
        assert!(replace_workspace_file_if_current(resolved, "stale".into(), root, before).is_err());
        assert!(delete_path_within_workspace_if_current(&target, root, Some(before)).is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), "changed");
        let after = observe_file_versions(&workspace, &paths, true, full);
        assert!(delete_path_within_workspace_if_current(&target, root, Some(&after[0].1)).unwrap().changed);
        assert!(!target.exists());
        assert_eq!(observe_file_versions(&workspace, &paths, false, full)[0].1, "deleted");

        let relative = "../Other App Caches/sample.cache";
        assert!(resolve_write_path(relative, file_tool_root(&workspace, relative, full)).is_err());
        assert_eq!(file_tool_root(&workspace, "relative.txt", full), workspace);
    }

    #[cfg(unix)]
    #[test]
    fn global_full_access_uses_the_sessions_native_temp_root_as_default_cwd() {
        use super::{get_chat_temp_root, resolve_run_command_directory, run_shell_command_with_access};
        use super::trusted_execution::FileSystemAccess;
        use std::path::PathBuf;

        let fixture = tempfile::tempdir().unwrap();
        let nonce = fixture.path().file_name().unwrap().to_string_lossy();
        let root_for = |id| PathBuf::from(
            get_chat_temp_root(format!("__MAIN_GLOBAL_CHAT__:test-{nonce}-{id}")).unwrap()
        );
        let first = root_for(1);
        let second = root_for(2);
        assert_ne!(first, second);
        let full = FileSystemAccess::Full;
        let cwd = resolve_run_command_directory(&first, None, full).unwrap();
        let output = run_shell_command_with_access(
            &first, &cwd, "pwd".to_owned(), None, std::time::Instant::now() + Duration::from_secs(5), None, full, None,
        ).unwrap();
        assert!(output.success, "{}", output.stderr);
        assert_eq!(PathBuf::from(output.stdout.trim()), first);
        assert_eq!(resolve_run_command_directory(&second, Some("."), full).unwrap(), second);
        let outside = fixture.path().to_str();
        assert!(resolve_run_command_directory(&first, outside, FileSystemAccess::Workspace).is_err());
        assert_eq!(resolve_run_command_directory(&first, outside, full).unwrap(), fixture.path().canonicalize().unwrap());
        fs::remove_dir(first).unwrap();
        fs::remove_dir(second).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn full_access_shell_uses_external_paths_only_for_the_requested_call() {
        use super::harness::permissions::{PermissionDecisionKind, ShellPermissionApproval};
        use super::trusted_execution::FileSystemAccess;
        use super::{inspect_shell_permission_with_access, resolve_run_command_directory, run_shell_command_with_access};

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let cache = temp.path().join("Other App Caches");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&cache).unwrap();
        let target = cache.join("temporary.txt");
        let command = format!("printf cache > '{}' && wc -c '{}'", target.display(), target.display());
        let approve = |command: &str| ShellPermissionApproval {
            command: command.to_owned(),
            approved_at_ms: None,
            scope: Some("once".to_owned()),
            rules: Vec::new(),
            risk_level: None,
        };
        let run = |access, cwd: &std::path::Path, command: &str, approval| {
            run_shell_command_with_access(
                &workspace, cwd, command.to_owned(), None, std::time::Instant::now() + Duration::from_secs(5), approval, access, None,
            )
        };
        let full = FileSystemAccess::from_full_access(Some(true));
        for flag in [None, Some(false)] {
            let access = FileSystemAccess::from_full_access(flag);
            assert!(resolve_run_command_directory(&workspace, cache.to_str(), access).is_err());
            let decision = inspect_shell_permission_with_access(&workspace, &command, None, true, access).unwrap();
            assert_eq!(decision.decision, PermissionDecisionKind::Deny);
            assert!(run(access, &workspace, &command, Some(approve(&command))).is_err());
            assert!(!target.exists());
        }

        let cwd = resolve_run_command_directory(&workspace, cache.to_str(), full).unwrap();
        assert_eq!(cwd, cache.canonicalize().unwrap());
        let decision = inspect_shell_permission_with_access(&workspace, &command, cache.to_str(), true, full).unwrap();
        assert_eq!(decision.decision, PermissionDecisionKind::Ask);
        assert!(run(full, &cwd, &command, None).is_err());
        assert!(run(full, &cwd, &command, Some(approve("printf"))).is_err());
        assert!(!target.exists());
        let output = run(full, &cwd, &command, Some(approve(&command))).unwrap();
        assert!(output.success, "{}", output.stderr);
        assert_eq!(fs::read_to_string(&target).unwrap(), "cache");
        assert!(run(full, &cwd, "wc -c temporary.txt", None).unwrap().success);
        assert!(run_workspace_shell_command(
            &workspace, &cwd, "pwd".to_string(), None, Duration::from_secs(5), None,
        ).is_err());

        // Only this temporary fixture may be removed; review is bound to the
        // concrete command, and a later workspace deny still wins.
        let cleanup = format!("rm -rf '{}'", target.display());
        let review = inspect_shell_permission_with_access(&workspace, &cleanup, None, true, full).unwrap();
        assert_eq!(review.decision, PermissionDecisionKind::Ask);
        assert!(run(full, &workspace, &cleanup, None).is_err());
        let mut session = approve(&cleanup);
        session.scope = Some("session".to_owned());
        assert!(run(full, &workspace, &cleanup, Some(session)).is_err());
        fs::create_dir(workspace.join(".MAIN")).unwrap();
        let policy = workspace.join(".MAIN/permissions.yaml");
        fs::write(&policy, "shell:\n  deny:\n    - rm\n").unwrap();
        assert!(run(full, &cwd, &cleanup, Some(approve(&cleanup))).is_err());
        assert!(target.exists());
        fs::remove_file(policy).unwrap();
        assert!(run(full, &workspace, &cleanup, Some(approve(&cleanup))).unwrap().success);
        assert!(!target.exists());
    }

    #[cfg(unix)]
    #[test]
    fn production_shell_cwd_is_explicit_and_rejects_symlink_escape() {
        use std::os::unix::fs::symlink;

        let parent = make_temp_workspace("trusted-command-cwd");
        let workspace = parent.join("workspace");
        let outside = parent.join("outside");
        let subdir = workspace.join("subdir");
        fs::create_dir_all(&subdir).unwrap();
        fs::create_dir_all(&outside).unwrap();
        symlink(&outside, workspace.join("outside-cwd")).unwrap();
        symlink(&outside, subdir.join("escape")).unwrap();
        let workspace = workspace.canonicalize().unwrap();
        let subdir = subdir.canonicalize().unwrap();

        assert_eq!(
            resolve_command_working_directory(&workspace, None).unwrap(),
            workspace
        );
        assert_eq!(
            resolve_command_working_directory(&workspace, Some(".")).unwrap(),
            workspace
        );
        assert_eq!(
            resolve_command_working_directory(&workspace, Some("subdir")).unwrap(),
            subdir
        );
        assert!(resolve_command_working_directory(&workspace, Some("outside-cwd")).is_err());

        let output = run_workspace_shell_command(
            &workspace,
            &subdir,
            "pwd".to_string(),
            None,
            Duration::from_secs(2),
            None,
        )
        .unwrap();
        assert!(output.success);
        assert_eq!(output.stdout.trim(), subdir.to_string_lossy());

        let command = "printf ok > escape/out.txt";
        let approval = crate::harness::permissions::ShellPermissionApproval {
            command: command.to_string(),
            approved_at_ms: Some(1),
            scope: Some("once".to_string()),
            rules: Vec::new(),
            risk_level: None,
        };
        let error = match run_workspace_shell_command(
            &workspace,
            &subdir,
            command.to_string(),
            None,
            Duration::from_secs(2),
            Some(approval),
        ) {
            Ok(_) => panic!("production redirection must revalidate symlink parents"),
            Err(error) => error,
        };
        assert!(error.contains("TRUSTED_EXECUTION_REJECTED"));
        assert!(!outside.join("out.txt").exists());

        fs::remove_dir_all(parent).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn pty_agent_input_buffers_raw_command_then_applies_trusted_cwd() {
        let parent = make_temp_workspace("trusted-pty-cwd");
        let workspace = parent.join("workspace");
        let subdir = workspace.join("subdir-with-'quote");
        fs::create_dir_all(&subdir).unwrap();
        let workspace = workspace.canonicalize().unwrap();
        let subdir = subdir.canonicalize().unwrap();
        let mut pending = String::new();

        let partial =
            prepare_pty_agent_input(&workspace, &subdir, &mut pending, "pwd", None).unwrap();
        assert!(partial.text.is_empty());
        assert!(!partial.launched_command);
        assert_eq!(pending, "pwd");

        let completed =
            prepare_pty_agent_input(&workspace, &subdir, &mut pending, "\r", None).unwrap();
        assert!(completed.launched_command);
        assert!(completed.text.starts_with("/bin/sh -c "));
        assert!(completed.text.contains("main-pty-cwd"));
        assert!(completed.text.contains("'\\''quote"));
        assert!(completed.text.ends_with("'pwd'\r"));
        assert!(pending.is_empty());

        fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn delete_plan_files_removes_plan_md_and_legacy_artifacts() {
        let workspace = make_temp_workspace("plan-cleanup");
        let plans_dir = workspace.join(".MAIN").join("plans");
        fs::create_dir_all(&plans_dir).unwrap();
        for name in [
            "plan.md",
            "requirements.md",
            "design.md",
            "tasks.md",
            "bugfix.md",
        ] {
            fs::write(plans_dir.join(name), "# plan").unwrap();
        }
        fs::write(plans_dir.join("notes.md"), "# keep").unwrap();

        let removed = super::plan_documents::cleanup_workspace(&workspace, &[], false).unwrap();
        assert_eq!(removed.removed_legacy_files, 5);

        for name in [
            "plan.md",
            "requirements.md",
            "design.md",
            "tasks.md",
            "bugfix.md",
        ] {
            assert!(!plans_dir.join(name).exists(), "{name} should be deleted");
        }
        assert!(plans_dir.join("notes.md").exists());
    }

    #[cfg(unix)]
    #[test]
    fn workspace_delete_unlinks_directory_symlink_without_deleting_target() {
        use std::os::unix::fs::symlink;

        let workspace = make_temp_workspace("delete-directory-symlink");
        let target = workspace.join("kept-directory");
        let link = workspace.join("directory-link");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("keep.txt"), "keep").unwrap();
        symlink(&target, &link).unwrap();

        delete_path_within_workspace(&link, &workspace).unwrap();

        assert!(fs::symlink_metadata(&link).is_err());
        assert_eq!(fs::read_to_string(target.join("keep.txt")).unwrap(), "keep");
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn workspace_delete_unlinks_file_symlink_without_deleting_target() {
        use std::os::unix::fs::symlink;

        let workspace = make_temp_workspace("delete-file-symlink");
        let target = workspace.join("kept-file.txt");
        let link = workspace.join("file-link.txt");
        fs::write(&target, "keep").unwrap();
        symlink(&target, &link).unwrap();

        delete_path_within_workspace(&link, &workspace).unwrap();

        assert!(fs::symlink_metadata(&link).is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), "keep");
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn workspace_delete_removes_dangling_symlink() {
        use std::os::unix::fs::symlink;

        let workspace = make_temp_workspace("delete-dangling-symlink");
        let link = workspace.join("dangling-link");
        symlink(workspace.join("missing-target"), &link).unwrap();

        delete_path_within_workspace(&link, &workspace).unwrap();

        assert!(fs::symlink_metadata(&link).is_err());
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn workspace_delete_removes_real_directory() {
        let workspace = make_temp_workspace("delete-real-directory");
        let target = workspace.join("real-directory");
        fs::create_dir_all(target.join("nested")).unwrap();
        fs::write(target.join("nested").join("file.txt"), "delete").unwrap();

        delete_path_within_workspace(&target, &workspace).unwrap();

        assert!(!target.exists());
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn patch_replacement_requires_the_observed_bytes_for_edit_and_rollback() {
        let workspace = make_temp_workspace("patch-write-guard");
        let target = workspace.join("name.txt");
        let _lock = super::get_workspace_write_lock().lock().unwrap();
        let original = "original\r\n";
        let patched = "new\n";
        let replace = |expected: &str, next: &str| {
            super::replace_workspace_file_if_current(
                target.clone(),
                next.into(),
                &workspace,
                &super::project_init_content_version(expected),
            )
        };
        fs::write(&target, original).unwrap();
        let permissions = fs::metadata(&target).unwrap().permissions();
        assert!(replace("original\n", patched).is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), original);
        replace(original, patched).unwrap();
        assert_eq!(fs::metadata(&target).unwrap().permissions(), permissions);
        replace(patched, original).unwrap();
        fs::write(&target, "other").unwrap();
        assert!(replace(patched, original).is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), "other");
        fs::remove_file(&target).unwrap();
        assert!(replace(patched, original).is_err());
        assert_eq!(fs::read_dir(&workspace).unwrap().count(), 0);
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn workspace_delete_checks_reviewed_version_under_the_write_lock() {
        use sha2::{Digest, Sha256};

        let workspace = make_temp_workspace("delete-reviewed-version");
        let target = workspace.join("reviewed.txt");
        let reviewed = b"reviewed file\r\n";
        let expected_version = format!("sha256-{:x}", Sha256::digest(reviewed));
        let _lock = super::get_workspace_write_lock().lock().unwrap();

        fs::write(&target, b"changed after approval").unwrap();
        let stale = super::delete_path_within_workspace_if_current(&target, &workspace, Some(&expected_version)).unwrap_err();
        assert!(stale.starts_with("WORKSPACE_DELETE_SOURCE_CHANGED:"));
        assert_eq!(fs::read(&target).unwrap(), b"changed after approval");

        fs::remove_file(&target).unwrap();
        fs::create_dir(&target).unwrap();
        let changed_type = super::delete_path_within_workspace_if_current(&target, &workspace, Some(&expected_version)).unwrap_err();
        assert!(changed_type.starts_with("WORKSPACE_DELETE_SOURCE_CHANGED:"));
        assert!(target.is_dir());

        fs::remove_dir(&target).unwrap();
        fs::write(&target, reviewed).unwrap();
        let deletion = super::delete_path_within_workspace_if_current(&target, &workspace, Some(&expected_version)).unwrap();
        assert!(deletion.changed);
        assert_eq!(deletion.previous_version, expected_version);
        let absent = super::delete_path_within_workspace_if_current(&target, &workspace, Some(&expected_version)).unwrap();
        assert!(!absent.changed);
        assert_eq!(absent.previous_version, "deleted");
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn protocol_package_delete_rejects_traversal_and_keeps_victim() {
        let workspace = make_temp_workspace("protocol-delete-traversal");
        let package = workspace.join(".protocols").join("package-one");
        let victim = workspace.join("victim");
        fs::create_dir_all(&package).unwrap();
        fs::create_dir_all(&victim).unwrap();
        fs::write(package.join("SKILL.md"), "# skill").unwrap();
        fs::write(victim.join("keep.txt"), "keep").unwrap();

        assert!(delete_protocol_package_at(&workspace, ".protocols/../victim",).is_err());
        assert!(victim.join("keep.txt").exists());
        assert!(package.exists());

        delete_protocol_package_at(&workspace, ".protocols/package-one").unwrap();
        assert!(!package.exists());
        assert!(victim.join("keep.txt").exists());
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn protocol_package_entry_must_exist_and_prefers_skill_md() {
        let workspace = make_temp_workspace("protocol-entry");
        let package = workspace.join("package");
        fs::create_dir_all(package.join("nested")).unwrap();

        assert!(find_entry_points(&package).is_empty());
        fs::write(package.join("program.md"), "# legacy").unwrap();
        fs::write(package.join("nested").join("SKILL.md"), "# skill").unwrap();

        assert_eq!(find_entry_points(&package), vec!["nested/SKILL.md"],);
        fs::remove_dir_all(&workspace).unwrap();
    }

    fn write_protocol_zip(path: &std::path::Path, entries: &[(&str, &str)]) {
        use std::io::Write;

        let file = fs::File::create(path).unwrap();
        let mut archive = zip::ZipWriter::new(file);
        for (name, content) in entries {
            archive
                .start_file(*name, zip::write::SimpleFileOptions::default())
                .unwrap();
            archive.write_all(content.as_bytes()).unwrap();
        }
        archive.finish().unwrap();
    }

    #[test]
    fn protocol_package_zip_imports_all_skills_with_complete_support_files() {
        let workspace = make_temp_workspace("protocol-multi-skill-zip");
        let archive = workspace.join("unity-skills.zip");
        write_protocol_zip(
            &archive,
            &[
                (
                    "skills-main/skills/zeta/SKILL.md",
                    "---\nname: zeta\n---\n# Zeta",
                ),
                (
                    "skills-main/skills/alpha/SKILL.md",
                    "---\nname: alpha\n---\n# Alpha",
                ),
                ("program.md", "# Legacy must not become an extra skill"),
                (
                    "skills-main/skills/alpha/references/deep/guide.md",
                    "# Guide",
                ),
                (
                    "skills-main/skills/alpha/scripts/Example.cs",
                    "class Example {}",
                ),
                ("skills-main/skills/alpha/resources/icon.svg", "<svg/>"),
                ("skills-main/skills/alpha/文档/示例.md", "# 示例"),
                (
                    "nested/vendor/owner/repository/skills/deep/SKILL.md",
                    "# Deep skill",
                ),
            ],
        );

        let imported = extract_protocol_package_in_workspace(&workspace, &archive).unwrap();
        let metadata = serde_json::to_value(&imported).unwrap();
        assert_eq!(
            metadata["entry_points"],
            json!([
                "skills-main/skills/alpha/SKILL.md",
                "skills-main/skills/zeta/SKILL.md",
                "nested/vendor/owner/repository/skills/deep/SKILL.md",
            ])
        );
        assert_eq!(imported.entry_point, "skills-main/skills/alpha/SKILL.md");
        let installed = workspace.join(&imported.local_path);
        for (relative, expected) in [
            (
                "skills-main/skills/alpha/references/deep/guide.md",
                "# Guide",
            ),
            (
                "skills-main/skills/alpha/scripts/Example.cs",
                "class Example {}",
            ),
            ("skills-main/skills/alpha/resources/icon.svg", "<svg/>"),
            ("skills-main/skills/alpha/文档/示例.md", "# 示例"),
        ] {
            assert_eq!(
                fs::read_to_string(installed.join(relative)).unwrap(),
                expected
            );
        }
        let repeated = extract_protocol_package_in_workspace(&workspace, &archive).unwrap();
        assert_ne!(repeated.local_path, imported.local_path);
        assert!(installed.join(&imported.entry_point).is_file());
        assert_eq!(
            fs::read_dir(workspace.join(".protocols")).unwrap().count(),
            2
        );
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn protocol_package_zip_keeps_legacy_program_fallback() {
        let workspace = make_temp_workspace("protocol-legacy-zip");
        let archive = workspace.join("legacy.zip");
        write_protocol_zip(
            &archive,
            &[
                ("nested/program.md", "# Nested legacy"),
                ("program.md", "# Preferred legacy"),
                ("README.md", "# Not a skill"),
            ],
        );

        let imported = extract_protocol_package_in_workspace(&workspace, &archive).unwrap();
        let metadata = serde_json::to_value(&imported).unwrap();
        assert_eq!(metadata["entry_points"], json!(["program.md"]));
        assert_eq!(imported.entry_point, "program.md");
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn protocol_package_zip_rejects_traversal_and_rolls_back_partial_files() {
        let workspace = make_temp_workspace("protocol-zip-traversal");
        let archive = workspace.join("unsafe.zip");
        fs::write(workspace.join("victim.txt"), "keep").unwrap();
        write_protocol_zip(
            &archive,
            &[
                ("first/SKILL.md", "# Written before rejection"),
                ("../victim.txt", "overwrite"),
            ],
        );

        let error = extract_protocol_package_in_workspace(&workspace, &archive)
            .err()
            .expect("traversal must be rejected");
        assert!(error.contains("越界"));
        assert_eq!(
            fs::read_to_string(workspace.join("victim.txt")).unwrap(),
            "keep"
        );
        assert_eq!(
            fs::read_dir(workspace.join(".protocols")).unwrap().count(),
            0
        );
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn protocol_package_zip_without_skill_rolls_back_and_preserves_other_packages() {
        let workspace = make_temp_workspace("protocol-zip-no-skill");
        let archive = workspace.join("invalid.zip");
        let existing = workspace.join(".protocols/existing");
        fs::create_dir_all(&existing).unwrap();
        fs::write(existing.join("SKILL.md"), "# Keep").unwrap();
        write_protocol_zip(&archive, &[("README.md", "# Not a skill")]);

        assert!(extract_protocol_package_in_workspace(&workspace, &archive).is_err());
        assert_eq!(
            fs::read_dir(workspace.join(".protocols")).unwrap().count(),
            1
        );
        assert_eq!(
            fs::read_to_string(existing.join("SKILL.md")).unwrap(),
            "# Keep"
        );
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn protocol_package_zip_rejects_empty_and_excessive_entries_before_extracting() {
        let workspace = make_temp_workspace("protocol-zip-entry-limits");
        let archive = workspace.join("invalid.zip");
        write_protocol_zip(&archive, &[]);
        assert!(extract_protocol_package_in_workspace(&workspace, &archive).is_err());
        assert!(!workspace.join(".protocols").exists());

        let names = (0..2_049)
            .map(|index| format!("files/{index}.md"))
            .collect::<Vec<_>>();
        let entries = names
            .iter()
            .map(|name| (name.as_str(), "entry"))
            .collect::<Vec<_>>();
        write_protocol_zip(&archive, &entries);
        let error = extract_protocol_package_in_workspace(&workspace, &archive)
            .err()
            .expect("too many entries must be rejected");
        assert!(error.contains("条目数"));
        assert!(!workspace.join(".protocols").exists());
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn protocol_package_zip_rejects_protocol_directory_symlink_escape() {
        use std::os::unix::fs::symlink;

        let parent = make_temp_workspace("protocol-zip-directory-escape");
        let workspace = parent.join("workspace");
        let outside = parent.join("outside");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&outside).unwrap();
        symlink(&outside, workspace.join(".protocols")).unwrap();
        let archive = workspace.join("valid.zip");
        write_protocol_zip(&archive, &[("SKILL.md", "# Skill")]);

        assert!(extract_protocol_package_in_workspace(&workspace, &archive).is_err());
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
        fs::remove_dir_all(&parent).unwrap();
    }

    #[test]
    #[ignore = "set MAIN_SKILLS_ZIP to a local skill repository ZIP for opt-in acceptance"]
    fn protocol_package_external_zip_preserves_all_skills_and_support_files() {
        use std::io::Read;

        let archive_path = PathBuf::from(
            std::env::var("MAIN_SKILLS_ZIP")
                .expect("MAIN_SKILLS_ZIP must name a local skill repository ZIP"),
        );
        let workspace = make_temp_workspace("protocol-external-zip");
        let imported = extract_protocol_package_in_workspace(&workspace, &archive_path).unwrap();
        let installed = workspace.join(&imported.local_path);
        let file = fs::File::open(&archive_path).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let mut expected_entries = Vec::new();
        let mut file_count = 0;
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index).unwrap();
            if entry.is_dir() {
                continue;
            }
            let relative = entry.enclosed_name().unwrap();
            if relative
                .file_name()
                .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("SKILL.md"))
            {
                expected_entries.push(relative.to_string_lossy().replace('\\', "/"));
            }
            let mut expected_bytes = Vec::new();
            entry.read_to_end(&mut expected_bytes).unwrap();
            assert_eq!(
                fs::read(installed.join(&relative)).unwrap(),
                expected_bytes,
                "support file changed: {}",
                relative.display()
            );
            file_count += 1;
        }
        expected_entries.sort();
        let mut actual_entries = imported.entry_points;
        actual_entries.sort();
        assert_eq!(actual_entries, expected_entries);
        println!(
            "Imported {} Skill entries and preserved all {file_count} archive files",
            actual_entries.len()
        );
        for entry in actual_entries {
            println!("  {entry}");
        }
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn workspace_skill_glob_preserves_in_workspace_symlink_aliases() {
        use std::os::unix::fs::symlink;

        let parent = make_temp_workspace("workspace-skill-glob");
        let workspace = parent.join("workspace");
        let root = workspace.join(".agents/skills");
        let internal = workspace.join("vendor/review");
        let outside = parent.join("outside");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(internal.join("references")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(internal.join("SKILL.md"), "# Internal").unwrap();
        fs::write(internal.join("references/check.md"), "# Checklist").unwrap();
        fs::write(outside.join("SKILL.md"), "# Outside").unwrap();
        symlink(&internal, root.join("review")).unwrap();
        symlink(&outside, root.join("outside")).unwrap();

        assert_eq!(
            glob_search_in_workspace(&workspace, ".agents/skills/*/SKILL.md").unwrap(),
            vec![".agents/skills/review/SKILL.md"],
        );
        let supporting =
            glob_search_in_workspace(&workspace, ".agents/skills/review/**/*").unwrap();
        assert!(supporting.contains(&".agents/skills/review/references/check.md".to_string()));
        assert!(
            glob_search_in_workspace(&workspace, ".agents/skills/outside/**/*")
                .unwrap()
                .is_empty()
        );
        fs::remove_dir_all(&parent).unwrap();
    }

    #[test]
    fn personal_agent_skill_discovery_is_contained_and_lists_supporting_files() {
        let workspace = make_temp_workspace("personal-skill-discovery");
        let skill = workspace.join("review");
        fs::create_dir_all(skill.join("agents")).unwrap();
        fs::create_dir_all(skill.join("references")).unwrap();
        fs::write(skill.join("SKILL.md"), "---\nname: review\n---\n# Review").unwrap();
        fs::write(
            skill.join("agents").join("openai.yaml"),
            "policy:\n  allow_implicit_invocation: false\n",
        )
        .unwrap();
        fs::write(skill.join("references").join("checklist.md"), "# Checklist").unwrap();

        let discovered = discover_agent_skills_in_root(&workspace).unwrap();
        assert_eq!(discovered.len(), 1);
        assert!(discovered[0].entry_path.ends_with("review/SKILL.md"));
        assert!(discovered[0]
            .openai_yaml
            .as_deref()
            .unwrap_or_default()
            .contains("allow_implicit_invocation: false"));
        assert_eq!(discovered[0].supporting_files.len(), 1);
        assert!(discovered[0].supporting_files[0].ends_with("references/checklist.md"));
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn personal_agent_skill_discovery_supports_linked_skill_directories() {
        use std::os::unix::fs::symlink;

        let parent = make_temp_workspace("personal-skill-symlink");
        let root = parent.join("root");
        let external = parent.join("external-skill");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&external).unwrap();
        fs::write(
            external.join("SKILL.md"),
            "---\nname: linked\n---\n# Linked",
        )
        .unwrap();
        symlink(&external, root.join("linked")).unwrap();

        let discovered = discover_agent_skills_in_root(&root).unwrap();
        assert_eq!(discovered.len(), 1);
        assert!(discovered[0]
            .entry_path
            .ends_with("external-skill/SKILL.md"));
        fs::remove_dir_all(&parent).unwrap();
    }

    #[test]
    fn workspace_delete_rejects_path_outside_workspace() {
        let parent = make_temp_workspace("delete-outside-parent");
        let workspace = parent.join("workspace");
        let outside = parent.join("outside");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("keep.txt"), "keep").unwrap();
        let workspace = workspace.canonicalize().unwrap();

        let error = delete_path_within_workspace(&outside, &workspace).unwrap_err();

        assert!(error.contains("路径越界"));
        assert!(outside.join("keep.txt").exists());
        fs::remove_dir_all(&parent).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn workspace_delete_rejects_parent_symlink_escape() {
        use std::os::unix::fs::symlink;

        let parent = make_temp_workspace("delete-parent-symlink-escape");
        let workspace = parent.join("workspace");
        let outside = parent.join("outside");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(outside.join("victim")).unwrap();
        fs::write(outside.join("victim").join("keep.txt"), "keep").unwrap();
        symlink(&outside, workspace.join("outside-link")).unwrap();
        let workspace = workspace.canonicalize().unwrap();

        let error = delete_path_within_workspace(
            &workspace.join("outside-link").join("victim"),
            &workspace,
        )
        .unwrap_err();

        assert!(error.contains("路径越界"));
        assert!(outside.join("victim").join("keep.txt").exists());
        fs::remove_dir_all(&parent).unwrap();
    }

    #[test]
    fn workspace_delete_rejects_workspace_root() {
        let workspace = make_temp_workspace("delete-workspace-root");

        let error = delete_path_within_workspace(&workspace, &workspace).unwrap_err();

        assert!(error.contains("工作区根目录"));
        assert!(workspace.exists());
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn pty_input_validates_command_when_enter_is_sent() {
        let workspace = make_temp_workspace("pty-permissions");
        fs::create_dir_all(workspace.join(".MAIN")).unwrap();
        fs::write(
            workspace.join(".MAIN").join("permissions.yaml"),
            "shell:\n  allow:\n    - cargo test\n  deny:\n    - sudo\n",
        )
        .unwrap();
        let mut pending = String::new();

        validate_pty_input(&workspace, &mut pending, "cargo test", None).unwrap();
        assert_eq!(pending, "cargo test");

        validate_pty_input(&workspace, &mut pending, "\r", None).unwrap();
        assert_eq!(pending, "");
    }

    #[test]
    fn pty_shell_availability_tracks_foreground_process_group_ownership() {
        assert!(pty_shell_available(true, Some(100), Some(100)));
        assert!(!pty_shell_available(true, Some(100), Some(200)));
        assert!(!pty_shell_available(false, Some(100), Some(100)));
        assert!(pty_shell_available(true, Some(100), None));
        assert_eq!(pty_foreground_state(true, Some(100), Some(100)), "idle");
        assert_eq!(pty_foreground_state(true, Some(100), Some(200)), "busy");
        assert_eq!(pty_foreground_state(true, Some(100), None), "unknown");
        assert_eq!(pty_foreground_state(false, Some(100), Some(100)), "stopped");
    }

    #[test]
    fn pty_generation_tail_excludes_previous_command_markers() {
        let mut buffer = super::PtyBuffer::default();
        buffer.append(b"Error: old launch failed\nLocal: http://localhost:5173/\n");
        let generation_start = buffer.end_offset();
        buffer.append(b"Starting development server\nLocal: http://localhost:1420/\n");

        let current = read_pty_generation_since(&buffer, 0, Some(2_000), 2, generation_start);
        assert!(!current.text.contains("old launch failed"));
        assert!(!current.text.contains("localhost:5173"));
        assert!(current.text.contains("localhost:1420"));
        assert!(current.truncated);
        assert_eq!(current.foreground_generation, 2);
        assert_eq!(current.foreground_generation_start_offset, generation_start);
    }

    #[test]
    fn pty_legacy_buffer_view_excludes_previous_generation_markers() {
        let mut buffer = super::PtyBuffer::default();
        buffer.append(b"Error: old launch failed\nLocal: http://localhost:5173/\n");
        let generation_start = buffer.end_offset();
        buffer.append(b"Starting development server\nLocal: http://localhost:1420/\n");

        let current = read_pty_current_generation_view(&buffer, None, 2, generation_start);
        assert!(!current.text.contains("old launch failed"));
        assert!(!current.text.contains("localhost:5173"));
        assert!(current.text.contains("localhost:1420"));
        assert!(!current.truncated);
        assert_eq!(current.start_offset, generation_start);
        assert_eq!(current.foreground_generation, 2);
        assert_eq!(current.foreground_generation_start_offset, generation_start);

        let initial = read_pty_current_generation_view(&buffer, None, 0, 0);
        assert!(initial.text.contains("localhost:5173"));
        assert!(initial.text.contains("localhost:1420"));
    }

    #[test]
    fn pty_generation_tail_defaults_to_eight_thousand_characters() {
        let mut buffer = super::PtyBuffer::default();
        buffer.append(b"previous generation\n");
        let generation_start = buffer.end_offset();
        buffer.append("x".repeat(PTY_TAIL_DEFAULT_CHARS + 500).as_bytes());

        let current = read_pty_generation_tail(&buffer, None, 3, generation_start);
        assert_eq!(current.text.chars().count(), PTY_TAIL_DEFAULT_CHARS);
        assert!(current.truncated);
        assert!(!current.text.contains("previous generation"));
        assert_eq!(
            current.end_offset - current.start_offset,
            PTY_TAIL_DEFAULT_CHARS as u64
        );
        assert_eq!(current.foreground_generation, 3);
        assert_eq!(current.foreground_generation_start_offset, generation_start);
    }

    #[test]
    fn long_running_shell_detection_catches_dev_servers_without_blocking_builds() {
        assert!(looks_long_running_shell_command("npm run tauri dev"));
        assert!(looks_long_running_shell_command("pnpm run dev"));
        assert!(looks_long_running_shell_command("vite --host 127.0.0.1"));
        assert!(looks_long_running_shell_command("next dev"));
        assert!(looks_long_running_shell_command(
            "storybook dev --port 6006"
        ));
        assert!(!looks_long_running_shell_command("npm run build"));
        assert!(!looks_long_running_shell_command("vite build"));
        assert!(!looks_long_running_shell_command("next build"));
        assert!(!looks_long_running_shell_command("storybook build"));
    }

    #[test]
    fn browser_evaluate_supervisor_timeout_leaves_cleanup_grace() {
        assert_eq!(
            browser_evaluate_supervisor_timeout(Duration::from_millis(10_000)),
            Duration::from_millis(15_000),
        );
        assert_eq!(
            browser_evaluate_supervisor_timeout(Duration::from_millis(180_000)),
            Duration::from_millis(185_000),
        );
    }

    #[test]
    #[ignore = "requires a staged or built MAIN package"]
    fn browser_evaluate_launches_packaged_runtime_through_native_adapter() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let executable = PathBuf::from(std::env::var_os("MAIN_PACKAGED_BROWSER_TEST_EXE")
            .expect("provide the package executable path"));
        let script = super::runtime_script_path_for("browser_evaluate.mjs", Some(&executable));
        let expected_resources = if cfg!(target_os = "macos") {
            executable.parent().unwrap().parent().unwrap().join("Resources")
        } else {
            executable.parent().unwrap().to_path_buf()
        };
        assert!(script.starts_with(&expected_resources));
        let runtime_dir = expected_resources.join("browser-runtime").join("runtime");
        let manifest: serde_json::Value = serde_json::from_str(&fs::read_to_string(runtime_dir.join("manifest.json")).unwrap()).unwrap();
        let node = super::browser_validation_node(&script).expect("browser validation Node.js");
        if manifest.get("mode").and_then(serde_json::Value::as_str) == Some("on_demand") {
            assert!(runtime_dir.join("playwright-core").join("index.mjs").is_file());
        } else {
            assert!(node.starts_with(&runtime_dir));
        }

        let workspace = tempfile::tempdir().unwrap();
        let site = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", site.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let html = r##"<!doctype html><link rel="icon" href="data:,"><button id="restart">Restart</button><input id="game" aria-label="Game controls"><p id="state">Game over</p><script>const restart=()=>document.querySelector("#state").textContent="Ready";document.querySelector("#restart").onclick=restart;document.querySelector("#game").onkeydown=(event)=>{if(event.key==="Enter")restart()};</script>"##;
            for stream in site.incoming().take(3) {
                let mut connection = stream.unwrap();
                connection.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut request = [0u8; 4096];
                assert!(connection.read(&mut request).unwrap() > 0);
                write!(connection, "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}", html.len()).unwrap();
            }
        });
        let run = |fixture_script: &PathBuf, action: &str, check: &str| super::run_browser_evaluate_process(
            fixture_script.clone(), workspace.path().to_path_buf(), url.clone(), Some(action.to_string()),
            Some(check.to_string()), None, None, Some(false), Some(true), Some(8_000),
        ).unwrap();
        for action in ["click: #restart", "press: #game => Enter"] {
            let result = run(&script, action, "text: Ready");
            assert_eq!(result["ok"], json!(true), "{result}");
            assert_eq!(result["assertions"][0]["beforePassed"], json!(false), "{result}");
            assert_eq!(result["assertions"][0]["causallyLinked"], json!(true), "{result}");
        }
        let negative = run(&script, "click: #restart", "text: Missing result");
        assert_eq!(negative["failureType"], json!("assertion_failed"), "{negative}");
        assert_eq!(negative["navigationCompleted"], json!(true), "{negative}");
        server.join().unwrap();
        let unavailable = run(&script, "click: #restart", "text: Ready");
        assert_eq!(unavailable["failureType"], json!("browser_service_not_ready"), "{unavailable}");
        assert_eq!(unavailable["navigationCompleted"], json!(false), "{unavailable}");

        let incomplete = workspace.path().join("incomplete-resources");
        let fixture_script = incomplete.join("scripts").join("browser_evaluate.mjs");
        fs::create_dir_all(fixture_script.parent().unwrap()).unwrap();
        fs::copy(&script, &fixture_script).unwrap();
        let incomplete_runtime = incomplete.join("browser-runtime").join("runtime");
        fs::create_dir_all(&incomplete_runtime).unwrap();
        fs::write(incomplete_runtime.join("manifest.json"), "{}").unwrap();
        let missing_runtime = run(&fixture_script, "click: #restart", "text: Ready");
        assert_eq!(missing_runtime["failureType"], json!("browser_runtime_unavailable"), "{missing_runtime}");
        assert_eq!(missing_runtime["navigationCompleted"], json!(false), "{missing_runtime}");
    }

    #[test]
    fn pty_input_blocks_denied_command_before_enter_passes() {
        let workspace = make_temp_workspace("pty-deny");
        fs::create_dir_all(workspace.join(".MAIN")).unwrap();
        fs::write(
            workspace.join(".MAIN").join("permissions.yaml"),
            "shell:\n  allow:\n    - cargo test\n  deny:\n    - sudo\n",
        )
        .unwrap();
        let mut pending = "sudo whoami".to_string();

        let error = validate_pty_input(&workspace, &mut pending, "\r", None)
            .expect_err("denied command must not be accepted for execution");

        assert!(error.contains("拒绝"));
        assert_eq!(pending, "sudo whoami");
    }

    #[test]
    fn session_transcript_readers_fall_back_to_legacy_runtime_snapshot() {
        let workspace = make_temp_workspace("legacy-session-runtime");
        let runtime_path = workspace.join("runtime.json");
        let messages_path = workspace.join("messages.jsonl");
        let turns_path = workspace.join("turns.jsonl");
        write_json_atomic(
            &runtime_path,
            &json!({
                "taskFlow": [
                    {"id": 11, "type": "user", "content": "legacy user"},
                    {"id": 12, "type": "agent", "content": "legacy agent"}
                ],
                "conversationTurns": [
                    {"id": "turn-legacy", "blockIds": [11, 12], "createdAt": 1}
                ]
            }),
        )
        .unwrap();

        let transcript = read_session_transcript_with_fallback(
            &messages_path,
            &turns_path,
            &runtime_path,
            "legacy",
        )
        .unwrap();

        assert_eq!(transcript.messages.len(), 2);
        assert_eq!(transcript.messages[0]["content"], "legacy user");
        assert_eq!(transcript.turns.len(), 1);
        assert_eq!(transcript.turns[0]["id"], "turn-legacy");

        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn session_transcript_readers_recover_legacy_runtime_when_v2_jsonl_is_empty() {
        let workspace = make_temp_workspace("v2-session-runtime");
        let runtime_path = workspace.join("runtime.json");
        let messages_path = workspace.join("messages.jsonl");
        let turns_path = workspace.join("turns.jsonl");
        write_json_atomic(
            &runtime_path,
            &json!({
                "taskFlow": [{"id": 11, "type": "user", "content": "legacy user"}],
                "conversationTurns": [{"id": "turn-legacy", "blockIds": [11], "createdAt": 1}]
            }),
        )
        .unwrap();
        write_jsonl_atomic(&messages_path, &[], "test messages").unwrap();
        write_jsonl_atomic(&turns_path, &[], "test turns").unwrap();

        let transcript =
            read_session_transcript_with_fallback(&messages_path, &turns_path, &runtime_path, "v2")
                .unwrap();

        assert_eq!(transcript.messages.len(), 1);
        assert_eq!(transcript.messages[0]["content"], "legacy user");
        assert_eq!(transcript.turns.len(), 1);
        assert_eq!(transcript.turns[0]["id"], "turn-legacy");

        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn session_transcript_readers_recover_from_agent_messages_when_jsonl_and_legacy_runtime_are_empty(
    ) {
        let workspace = make_temp_workspace("agent-message-session-runtime");
        let runtime_path = workspace.join("runtime.json");
        let messages_path = workspace.join("messages.jsonl");
        let turns_path = workspace.join("turns.jsonl");
        write_json_atomic(&runtime_path, &json!({
            "agentMessages": [
                {"role": "system", "content": "hidden instruction"},
                {"role": "user", "content": "recover this user prompt"},
                {"role": "assistant", "content": "recover this assistant reply"},
                {"role": "tool", "tool_call_id": "tool-1", "content": "recover this tool output"}
            ]
        })).unwrap();
        write_jsonl_atomic(&messages_path, &[], "test messages").unwrap();
        write_jsonl_atomic(&turns_path, &[], "test turns").unwrap();

        let transcript = read_session_transcript_with_fallback(
            &messages_path,
            &turns_path,
            &runtime_path,
            "177",
        )
        .unwrap();

        assert!(transcript.recovered_from_agent_messages);
        assert_eq!(transcript.messages.len(), 3);
        assert_eq!(transcript.turns.len(), 1);
        assert_eq!(transcript.messages[0]["type"], "user");
        assert_eq!(transcript.messages[1]["type"], "agent");
        assert_eq!(transcript.messages[2]["type"], "tool");
        assert_eq!(transcript.turns[0]["id"], "recovered-177-0");
        assert_eq!(transcript.turns[0]["blockIds"].as_array().unwrap().len(), 3);

        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn session_transcript_fallback_prefers_existing_jsonl_over_agent_messages() {
        let workspace = make_temp_workspace("jsonl-before-agent-runtime");
        let runtime_path = workspace.join("runtime.json");
        let messages_path = workspace.join("messages.jsonl");
        let turns_path = workspace.join("turns.jsonl");
        write_json_atomic(
            &runtime_path,
            &json!({
                "agentMessages": [
                    {"role": "user", "content": "agent user"},
                    {"role": "assistant", "content": "agent assistant"}
                ]
            }),
        )
        .unwrap();
        write_jsonl_atomic(
            &messages_path,
            &[json!({"id": 9, "turnId": "jsonl-turn", "type": "user", "content": "jsonl user"})],
            "test messages",
        )
        .unwrap();
        write_jsonl_atomic(
            &turns_path,
            &[json!({"id": "jsonl-turn", "blockIds": [9], "createdAt": 1})],
            "test turns",
        )
        .unwrap();

        let transcript = read_session_transcript_with_fallback(
            &messages_path,
            &turns_path,
            &runtime_path,
            "178",
        )
        .unwrap();

        assert!(!transcript.recovered_from_agent_messages);
        assert_eq!(transcript.messages.len(), 1);
        assert_eq!(transcript.messages[0]["content"], "jsonl user");
        assert_eq!(transcript.turns[0]["id"], "jsonl-turn");

        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn resolve_existing_path_allows_nested_workspace_directory() {
        let workspace = make_temp_workspace("nested-dir");
        let nested = workspace.join("gdjrpg-prepare");
        fs::create_dir_all(&nested).unwrap();

        let resolved = resolve_existing_path("gdjrpg-prepare", &workspace).unwrap();
        assert_eq!(resolved, nested.canonicalize().unwrap());

        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn resolve_existing_path_rejects_parent_escape() {
        let parent = make_temp_workspace("parent");
        let workspace = parent.join("workspace");
        let outside = parent.join("outside");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let err =
            resolve_existing_path("../outside", &workspace.canonicalize().unwrap()).unwrap_err();
        assert!(err.contains("路径越界"));

        fs::remove_dir_all(&parent).unwrap();
    }

    #[test]
    fn open_file_external_path_accepts_workspace_file() {
        let workspace = make_temp_workspace("external-open-file");
        let target = workspace.join("notes.md");
        fs::write(&target, "# Notes\n").unwrap();

        let resolved = resolve_open_file_external_path("notes.md", &workspace).unwrap();

        assert_eq!(resolved, target.canonicalize().unwrap());
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn open_file_external_path_rejects_directory_targets() {
        let workspace = make_temp_workspace("external-open-directory");
        fs::create_dir_all(workspace.join("docs")).unwrap();

        let error = resolve_open_file_external_path("docs", &workspace).unwrap_err();

        assert!(error.contains("目标不是文件"));
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn open_file_external_path_rejects_missing_files() {
        let workspace = make_temp_workspace("external-open-missing");

        let error = resolve_open_file_external_path("missing.docx", &workspace).unwrap_err();

        assert!(error.contains("路径不存在") || error.contains("无法访问"));
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn open_file_external_path_rejects_parent_escape() {
        let parent = make_temp_workspace("external-open-parent");
        let workspace = parent.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        fs::write(parent.join("outside.txt"), "outside").unwrap();

        let error =
            resolve_open_file_external_path("../outside.txt", &workspace.canonicalize().unwrap())
                .unwrap_err();

        assert!(error.contains("路径越界"));
        fs::remove_dir_all(&parent).unwrap();
    }

    #[test]
    fn log_files_are_supported_attachments() {
        assert!(is_supported_attachment_path(
            PathBuf::from("main-debug.log").as_path()
        ));
    }

    #[test]
    fn resolve_write_path_keeps_relative_writes_inside_workspace() {
        let workspace = make_temp_workspace("write-path");
        let file_path = resolve_write_path("notes/output.md", &workspace).unwrap();
        assert!(file_path.starts_with(&workspace));
        assert_eq!(file_path, workspace.join("notes").join("output.md"));

        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn resolve_write_path_rejects_parent_components_before_missing_children() {
        let parent = make_temp_workspace("write-parent-escape");
        let workspace = parent.join("workspace");
        fs::create_dir_all(&workspace).unwrap();

        let error = resolve_write_path(
            "newdir/../../outside/file.txt",
            &workspace.canonicalize().unwrap(),
        )
        .unwrap_err();

        assert!(error.contains("越界") || error.contains("escapes"));
        fs::remove_dir_all(&parent).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn resolve_write_path_rejects_symlink_parents_for_existing_and_missing_targets() {
        let parent = make_temp_workspace("write-symlink-parent");
        let workspace = parent.join("workspace");
        let outside = parent.join("outside");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("existing.txt"), "outside").unwrap();
        std::os::unix::fs::symlink(&outside, workspace.join("escape")).unwrap();

        for path in ["escape/existing.txt", "escape/missing.txt"] {
            resolve_write_path(path, &workspace).expect_err(path);
        }

        fs::remove_dir_all(&parent).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn write_revalidation_rejects_parent_symlink_replacement() {
        let parent = make_temp_workspace("write-parent-replacement");
        let workspace = parent.join("workspace");
        let outside = parent.join("outside");
        fs::create_dir_all(workspace.join("safe")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let workspace = workspace.canonicalize().unwrap();
        let planned = resolve_write_path("safe/output.txt", &workspace).unwrap();

        fs::remove_dir(workspace.join("safe")).unwrap();
        std::os::unix::fs::symlink(&outside, workspace.join("safe")).unwrap();

        revalidate_write_path(&planned, &workspace)
            .expect_err("parent replacement must be rejected before the write");
        assert!(!outside.join("output.txt").exists());
        fs::remove_dir_all(&parent).unwrap();
    }

    #[test]
    fn project_init_create_and_refresh_are_compare_and_swap_guarded() {
        let workspace = make_temp_workspace("project-init-cas");
        let initial = inspect_project_init_target_in_workspace(&workspace).unwrap();
        assert!(!initial.exists);
        assert!(initial.content_version.is_none());

        let created = commit_project_init_in_workspace(
            &workspace,
            &initial.target_path,
            None,
            "# Project rules\n".to_string(),
        )
        .unwrap();
        assert!(created.created);
        assert!(!created.unchanged);

        let reviewed = inspect_project_init_target_in_workspace(&workspace).unwrap();
        fs::write(workspace.join("AGENTS.md"), "# Concurrent edit\n").unwrap();
        let error = commit_project_init_in_workspace(
            &workspace,
            &reviewed.target_path,
            reviewed.content_version.as_deref(),
            "# Proposed refresh\n".to_string(),
        )
        .unwrap_err();
        assert!(error.contains("PROJECT_INIT_CONTENT_STALE"));
        assert_eq!(
            fs::read_to_string(workspace.join("AGENTS.md")).unwrap(),
            "# Concurrent edit\n"
        );
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn project_init_same_content_is_a_noop() {
        let workspace = make_temp_workspace("project-init-noop");
        fs::write(workspace.join("AGENTS.md"), "stable\n").unwrap();
        let reviewed = inspect_project_init_target_in_workspace(&workspace).unwrap();
        let result = commit_project_init_in_workspace(
            &workspace,
            &reviewed.target_path,
            reviewed.content_version.as_deref(),
            reviewed.content.clone(),
        )
        .unwrap();
        assert!(result.unchanged);
        assert!(!result.created);
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn project_init_rejects_agents_symlinks() {
        let parent = make_temp_workspace("project-init-symlink");
        let workspace = parent.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let outside = parent.join("outside.md");
        fs::write(&outside, "outside\n").unwrap();
        std::os::unix::fs::symlink(&outside, workspace.join("AGENTS.md")).unwrap();

        let error = inspect_project_init_target_in_workspace(&workspace.canonicalize().unwrap())
            .unwrap_err();
        assert!(error.contains("PROJECT_INIT_TARGET_SYMLINK"));
        assert_eq!(fs::read_to_string(&outside).unwrap(), "outside\n");
        fs::remove_dir_all(&parent).unwrap();
    }

    #[test]
    fn list_directory_hides_common_build_noise_but_keeps_project_metadata() {
        assert!(should_hide_list_directory_entry("target", true));
        assert!(should_hide_list_directory_entry("Library", true));
        assert!(should_hide_list_directory_entry(".DS_Store", false));
        assert!(!should_hide_list_directory_entry("Scripts", true));
        assert!(!should_hide_list_directory_entry(".MAIN", true));
        assert!(!should_hide_list_directory_entry(".protocols", true));
    }

    #[test]
    fn list_directory_worker_preserves_scope_sorting_and_symlink_metadata() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("Scripts")).unwrap();
        fs::create_dir(root.path().join("Library")).unwrap();
        fs::write(root.path().join("README.md"), "project").unwrap();
        fs::write(root.path().join(".DS_Store"), "noise").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.path(), root.path().join("outside-link")).unwrap();
        let workspace = root.path().to_path_buf();
        let caller = std::thread::current().id();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let (worker, nodes) = runtime
            .block_on(run_file_read_io(move || {
                Ok((
                    std::thread::current().id(),
                    super::list_directory_in_workspace(".", &workspace)?,
                ))
            }))
            .unwrap();
        assert_ne!(worker, caller);
        assert_eq!(nodes[0].name, "Scripts");
        assert!(nodes
            .iter()
            .any(|node| node.name == "README.md" && !node.is_dir));
        assert!(!nodes
            .iter()
            .any(|node| node.name == "Library" || node.name == ".DS_Store"));
        assert!(super::list_directory_in_workspace("README.md", root.path()).is_err());
        assert!(super::list_directory_in_workspace("../", root.path()).is_err());
        assert!(super::list_directory_in_workspace(
            &outside.path().display().to_string(),
            root.path()
        )
        .is_err());
        #[cfg(unix)]
        {
            assert!(nodes
                .iter()
                .any(|node| node.name == "outside-link" && node.is_symlink && !node.is_dir));
            assert!(super::list_directory_in_workspace("outside-link", root.path()).is_err());
        }
    }

    #[test]
    fn recursive_search_skips_build_directories() {
        assert!(should_skip_recursive_search_dir("target"));
        assert!(should_skip_recursive_search_dir("PackageCache"));
        assert!(should_skip_recursive_search_dir("coverage"));
        assert!(should_skip_recursive_search_dir("out"));
        assert!(should_skip_recursive_search_dir(".protocols"));
        assert!(!should_skip_recursive_search_dir(".MAIN"));
        assert!(!should_skip_recursive_search_dir("Scripts"));
    }

    #[test]
    fn source_search_skips_generated_subtrees_unless_scoped_explicitly() {
        let directory = tempfile::tempdir().unwrap();
        let workspace = directory.path().canonicalize().unwrap();
        for path in [
            "Script.gd",
            "Game/Source/Player.gd",
            "Game/.godot/Noise.gd",
            "Game/Intermediate/Build.gd",
            "Game/Library/Cache.gd",
        ] {
            let path = workspace.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "engine_fixture_symbol\n").unwrap();
        }
        assert_eq!(
            super::source_glob_search(&workspace, "**/*.gd").unwrap(),
            vec!["Game/Source/Player.gd", "Script.gd"]
        );
        assert_eq!(
            super::source_glob_search(&workspace, "*.gd").unwrap(),
            vec!["Script.gd"]
        );
        assert_eq!(
            super::source_glob_search(&workspace, "Game/Intermediate/*.gd").unwrap(),
            vec!["Game/Intermediate/Build.gd"]
        );
        assert_eq!(
            super::source_glob_search(&workspace, "Game/.godot/Noise.gd").unwrap(),
            vec!["Game/.godot/Noise.gd"]
        );
        assert!(super::source_glob_search(&workspace, "../*.gd").is_err());
        let ordinary =
            super::grep_search_in_workspace(&workspace, "engine_fixture_symbol", ".").unwrap();
        assert!(ordinary.contains("Game/Source/Player.gd"));
        assert!(!ordinary.contains("Game/Intermediate/Build.gd"));
        assert!(super::grep_search_in_workspace(
            &workspace,
            "engine_fixture_symbol",
            "Game/Intermediate"
        )
        .unwrap()
        .contains("Game/Intermediate/Build.gd"));
    }

    #[test]
    fn worktree_absence_observes_only_contained_paths_and_retains_existing_entries() {
        let workspace = tempfile::tempdir().unwrap();
        let root = workspace.path().canonicalize().unwrap();
        fs::create_dir(root.join("Assets")).unwrap();
        fs::write(root.join("Assets/Existing.cs"), "class Existing {}").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("missing-target"), root.join("Assets/BrokenLink.cs")).unwrap();
        let mut paths = vec!["Assets/Removed.cs".into(), "Assets/Existing.cs".into(), "../outside.cs".into()];
        #[cfg(unix)]
        paths.push("Assets/BrokenLink.cs".into());
        paths.push("Assets/Gone/Parser.cs".into());
        let missing = vec![
            ("Assets/Removed.cs".into(), "deleted".into()),
            ("Assets/Gone/Parser.cs".into(), "deleted".into()),
        ];
        assert_eq!(
            super::observe_workspace_versions(&root, &paths, false),
            missing
        );
        let mut expected = missing;
        expected.insert(
            1,
            (
                "Assets/Existing.cs".into(),
                format!(
                    "sha256-{:x}",
                    <sha2::Sha256 as sha2::Digest>::digest(b"class Existing {}")
                ),
            ),
        );
        assert_eq!(
            super::observe_workspace_versions(&root, &paths, true),
            expected
        );
        fs::rename(
            root.join("Assets/Existing.cs"),
            root.join("Assets/Removed.cs"),
        )
        .unwrap();
        let moved = super::observe_workspace_versions(&root, &paths, true);
        assert_eq!(moved[0].1, expected[1].1);
        assert_eq!(moved[1].1, "deleted");
    }

    #[test]
    fn list_directory_sorts_directories_before_files() {
        let mut nodes = vec![
            FileNode {
                name: "Cargo.toml".to_string(),
                path: "/tmp/Cargo.toml".to_string(),
                is_dir: false,
                is_symlink: false,
            },
            FileNode {
                name: "Scripts".to_string(),
                path: "/tmp/Scripts".to_string(),
                is_dir: true,
                is_symlink: false,
            },
            FileNode {
                name: "README.md".to_string(),
                path: "/tmp/README.md".to_string(),
                is_dir: false,
                is_symlink: false,
            },
            FileNode {
                name: "capabilities".to_string(),
                path: "/tmp/capabilities".to_string(),
                is_dir: true,
                is_symlink: false,
            },
        ];

        nodes.sort_by(compare_file_nodes);
        let ordered_names: Vec<&str> = nodes.iter().map(|node| node.name.as_str()).collect();
        assert_eq!(
            ordered_names,
            vec!["Scripts", "capabilities", "Cargo.toml", "README.md"]
        );
    }

    #[test]
    fn parse_git_branch_line_extracts_upstream_and_divergence() {
        let info = parse_git_branch_line("## feature/ui...origin/feature/ui [ahead 2, behind 1]");

        assert_eq!(info.branch.as_deref(), Some("feature/ui"));
        assert_eq!(info.upstream.as_deref(), Some("origin/feature/ui"));
        assert_eq!(info.ahead, 2);
        assert_eq!(info.behind, 1);
    }

    #[test]
    fn parse_git_branch_line_handles_repo_without_head_commit() {
        for line in ["## No commits yet on main", "## Initial commit on master"] {
            let info = parse_git_branch_line(line);
            let expected = if line.ends_with("main") { "main" } else { "master" };
            assert_eq!(info.branch.as_deref(), Some(expected));
            assert_eq!(info.upstream, None);
            assert_eq!(info.ahead, 0);
            assert_eq!(info.behind, 0);
        }
    }

    #[test]
    fn parse_git_porcelain_status_counts_worktree_states() {
        let output = [
            "## main...origin/main [ahead 1]",
            " M src/App.tsx",
            "M  src/lib/ipc.ts",
            "A  src/new.ts",
            "?? notes.md",
            "UU conflicted.txt",
        ]
        .join("\n");

        let (branch, counts) = parse_git_porcelain_status(&output);

        assert_eq!(branch.branch.as_deref(), Some("main"));
        assert_eq!(branch.ahead, 1);
        assert_eq!(counts.changed_files, 5);
        assert_eq!(counts.unstaged_files, 1);
        assert_eq!(counts.staged_files, 2);
        assert_eq!(counts.untracked_files, 1);
        assert_eq!(counts.conflicted_files, 1);
    }

    #[test]
    fn parse_git_numstat_sums_text_changes_and_ignores_binary_rows() {
        let counts = parse_git_numstat("10\t2\tsrc/a.ts\n-\t-\tpublic/logo.png\n3\t0\tsrc/b.ts\n");

        assert_eq!(counts.insertions, 13);
        assert_eq!(counts.deletions, 2);
    }

    #[test]
    fn parse_git_porcelain_entries_filters_status_groups() {
        let output = [
            " M src/modified.ts",
            " M \"src/my file.ts\"",
            "A  src/added.ts",
            "D  src/deleted.ts",
            " D src/unstaged-deleted.ts",
            "R  src/old.ts -> src/new.ts",
            "?? notes.md",
        ]
        .join("\n");

        let changed = parse_git_porcelain_entries(&output, Some("changed"));
        assert_eq!(changed.len(), 3);
        assert_eq!(changed[0].path, "src/modified.ts");
        assert_eq!(changed[1].path, "src/my file.ts");
        assert_eq!(changed[2].path, "src/new.ts");
        assert_eq!(changed[2].original_path.as_deref(), Some("src/old.ts"));

        let added = parse_git_porcelain_entries(&output, Some("added"));
        assert_eq!(added.len(), 2);
        assert_eq!(added[0].status, "A");
        assert_eq!(added[1].status, "U");

        let deleted = parse_git_porcelain_entries(&output, Some("deleted"));
        assert_eq!(deleted.len(), 2);
        assert_eq!(deleted[0].path, "src/deleted.ts");
        assert_eq!(deleted[0].status, "D");
        assert_eq!(deleted[1].path, "src/unstaged-deleted.ts");
        assert_eq!(deleted[1].status, "D");
    }

    #[test]
    fn git_branch_name_validation_rejects_risky_names() {
        assert!(is_valid_git_branch_name("feature/sidebar-git"));
        assert!(is_valid_git_branch_name("release/1.5.1"));
        assert!(!is_valid_git_branch_name(""));
        assert!(!is_valid_git_branch_name("-oops"));
        assert!(!is_valid_git_branch_name("feature bad"));
        assert!(!is_valid_git_branch_name("feature..bad"));
        assert!(!is_valid_git_branch_name("feature/@{bad"));
        assert!(!is_valid_git_branch_name("feature.lock"));
        assert!(!is_valid_git_branch_name("HEAD"));
    }

    #[test]
    fn test_extract_csharp_outline_works() {
        let source = r#"
            using System;
            namespace Test {
                public class MyClass : IDisposable {
                    public int MyProperty { get; set; }
                    private string _field;
                    protected void MyMethod(int x, string y) {
                        // impl
                    }
                }
            }
        "#;
        let outline = super::extract_csharp_outline(source);
        println!("CS OUTLINE:\n{}", outline);
        assert!(outline.contains("public class MyClass : IDisposable"));
        assert!(outline.contains("  public int MyProperty { get; set; }"));
        assert!(outline.contains("  protected void MyMethod(int x, string y)"));
        assert!(!outline.contains("_field"));
    }

    #[test]
    fn test_extract_typescript_outline_works() {
        let source = r#"
            export default class Component extends Base {
                public static isReady = true;
                private _internal = 123;
                async render(element: string) {
                    console.log("hello");
                }
            }
            export interface IService {
                name: string;
                run(): Promise<void>;
            }
        "#;
        let outline = super::extract_generic_outline(source, "ts");
        assert!(outline.contains("export default class Component extends Base"));
        assert!(outline.contains("  public static isReady = true;"));
        assert!(outline.contains("  async render(element: string)"));
        assert!(outline.contains("export interface IService"));
        assert!(outline.contains("  name: string;"));
        assert!(outline.contains("  run(): Promise<void>;"));
        assert!(!outline.contains("_internal"));
    }

    #[test]
    fn test_extract_rust_outline_works() {
        let source = r#"
            pub struct MyStruct {
                pub id: u64,
                secret: String,
            }
            pub enum State {
                Active,
                Inactive,
            }
            impl MyStruct {
                pub fn new(id: u64) -> Self {
                    MyStruct { id, secret: String::new() }
                }
                fn private_helper(&self) {}
            }
        "#;
        let outline = super::extract_generic_outline(source, "rs");
        assert!(outline.contains("pub struct MyStruct"));
        assert!(outline.contains("  pub id: u64,"));
        assert!(outline.contains("pub enum State"));
        assert!(outline.contains("  Active,"));
        assert!(outline.contains("impl MyStruct"));
        assert!(outline.contains("  pub fn new(id: u64) -> Self"));
        assert!(!outline.contains("secret: String"));
        assert!(!outline.contains("private_helper"));
    }

    #[test]
    fn test_extract_python_outline_works() {
        let source = r#"
class MyPythonClass:
    def __init__(self, val):
        self.val = val
    def get_val(self):
        return self.val

def global_function(x):
    return x * 2
"#;
        let outline = super::extract_generic_outline(source, "py");
        assert!(outline.contains("class MyPythonClass:"));
        assert!(outline.contains("    def __init__(self, val):"));
        assert!(outline.contains("    def get_val(self):"));
        assert!(outline.contains("def global_function(x):"));
    }

    #[test]
    fn test_extract_go_outline_works() {
        let source = r#"
            package main
            type Service interface {
                Start() error
            }
            type serviceImpl struct {
                name string
            }
            func NewService(name string) Service {
                return &serviceImpl{name: name}
            }
        "#;
        let outline = super::extract_generic_outline(source, "go");
        assert!(outline.contains("type Service interface"));
        assert!(outline.contains("  Start() error"));
        assert!(outline.contains("type serviceImpl struct"));
        assert!(outline.contains("  name string"));
        assert!(outline.contains("func NewService(name string) Service"));
    }

    #[test]
    fn sqlite_session_projection_is_flat_and_revisioned() {
        let record = crate::session_store::SessionSnapshotRecord {
            workspace: "/workspace/main".to_string(),
            session_id: "42".to_string(),
            revision: 7,
            snapshot: json!({
                "id": 42,
                "title": "SQLite owner",
                "messages": [{"id": 1, "content": "hello"}],
                "runtimeSnapshot": {"conversationTurns": []},
            }),
            updated_at_ms: 9_000,
        };

        let full = super::project_session_snapshot_from_record(record.clone()).unwrap();
        assert_eq!(full["id"], 42);
        assert_eq!(full["storageRevision"], 7);
        assert_eq!(full["storageVersion"], 3);
        assert_eq!(full["storageStatus"], "ok");
        assert!(full.get("snapshot").is_none());

        let listed = super::project_session_list_snapshot(record).unwrap();
        assert_eq!(listed["storageRevision"], 7);
        assert!(listed.get("messages").is_none());
        assert!(listed.get("runtimeSnapshot").is_none());
    }
    fn legacy_copy_fixture() -> (tempfile::TempDir, crate::session_store::SessionStore, crate::session_store::SessionKey, serde_json::Value, std::path::PathBuf) {
        let temp = tempfile::tempdir().unwrap();
        let store = crate::session_store::SessionStore::open(temp.path().join("sessions/session-store.sqlite3")).unwrap();
        let key = crate::session_store::SessionKey { workspace: "/legacy-owner".into(), session_id: "s1".into() };
        let snapshot = json!({"id":"s1","workspaceRoot":"/legacy-owner","messages":[{"type":"user","content":"ordinary retained"}],"runtimeSnapshot":{"conversationTurns":[]}});
        store.compare_and_swap_session_snapshot(crate::session_store::CompareAndSwapSessionSnapshotRequest { key:key.clone(), expected_revision:0, snapshot:snapshot.clone(), updated_at_ms:1 }).unwrap();
        let dir = temp.path().join("sessions/projects").join(super::session_project_id(&key.workspace)).join("sessions/s1");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("messages.jsonl"), snapshot["messages"][0].to_string()+"\n").unwrap();
        fs::write(dir.join("turns.jsonl"), "").unwrap();
        fs::write(dir.join("runtime.json"), snapshot["runtimeSnapshot"].to_string()).unwrap();
        fs::write(dir.join("session.json"), json!({"id":"s1","workspaceRoot":key.workspace}).to_string()).unwrap();
        (temp, store, key, snapshot, dir)
    }

    #[test]
    fn finalized_legacy_copy_is_removed_only_after_exact_native_snapshot_commit() {
        let (temp, store, key, snapshot, dir) = legacy_copy_fixture();
        fs::write(dir.join("user-export.txt"), "preserve unknown file").unwrap();
        assert_eq!(super::finalize_legacy_session_copy(&store,temp.path(),&key,1,&snapshot).unwrap(),4);
        for name in ["session.json","messages.jsonl","turns.jsonl","runtime.json"] { assert!(!dir.join(name).exists()); }
        assert_eq!(fs::read_to_string(dir.join("user-export.txt")).unwrap(),"preserve unknown file");
        assert_eq!(store.get_session_snapshot(&key).unwrap().unwrap().snapshot,snapshot);
        assert_eq!(super::finalize_legacy_session_copy(&store,temp.path(),&key,1,&snapshot).unwrap(),0);
    }

    #[test]
    fn finalized_legacy_copy_conflicts_and_missing_native_owners_preserve_original_bytes() {
        let (temp, store, key, snapshot, dir) = legacy_copy_fixture();
        assert!(super::finalize_legacy_session_copy(&store,temp.path(),&key,2,&snapshot).is_err());
        let wrong_snapshot=json!({"id":"s1","messages":[]});
        assert!(super::finalize_legacy_session_copy(&store,temp.path(),&key,1,&wrong_snapshot).is_err());
        let missing = crate::session_store::SessionKey { workspace:"/other-owner".into(),session_id:"s1".into() };
        assert!(super::finalize_legacy_session_copy(&store,temp.path(),&missing,1,&snapshot).is_err());
        fs::write(dir.join("session.json"),json!({"id":"s1","workspaceRoot":"/wrong-owner"}).to_string()).unwrap();
        assert!(super::finalize_legacy_session_copy(&store,temp.path(),&key,1,&snapshot).unwrap_err().contains("OWNER_MISMATCH"));
        assert!(fs::read_to_string(dir.join("messages.jsonl")).unwrap().contains("ordinary retained"));
    }

    #[cfg(unix)]
    #[test]
    fn finalized_legacy_copy_never_follows_file_or_directory_symlinks() {
        let (temp, store, key, snapshot, dir) = legacy_copy_fixture();
        let outside=tempfile::tempdir().unwrap();
        fs::write(outside.path().join("keep"),"ordinary export").unwrap();
        fs::remove_file(dir.join("runtime.json")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("keep"),dir.join("runtime.json")).unwrap();
        assert!(super::finalize_legacy_session_copy(&store,temp.path(),&key,1,&snapshot).is_err());
        assert!(dir.join("messages.jsonl").exists());
        assert_eq!(fs::read_to_string(outside.path().join("keep")).unwrap(),"ordinary export");
        fs::remove_file(dir.join("runtime.json")).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        std::os::unix::fs::symlink(outside.path(),&dir).unwrap();
        assert!(super::finalize_legacy_session_copy(&store,temp.path(),&key,1,&snapshot).is_err());
        assert!(outside.path().join("keep").exists());
    }

    #[test]
    fn finalized_legacy_copy_keeps_divergent_ordinary_content_in_place() {
        let (temp, store, key, snapshot, dir) = legacy_copy_fixture();
        fs::write(dir.join("messages.jsonl"), "{\"type\":\"user\",\"content\":\"different ordinary history\"}\n").unwrap();
        assert_eq!(super::finalize_legacy_session_copy(&store,temp.path(),&key,1,&snapshot).unwrap(),0);
        assert!(fs::read_to_string(dir.join("messages.jsonl")).unwrap().contains("different ordinary history"));
        assert!(dir.join("session.json").exists());
    }

    #[test]
    fn project_session_store_cache_and_compact_save_response() {
        let temp = tempfile::tempdir().unwrap();
        let db_path = temp.path().join("sessions/session-store.sqlite3");
        let first = super::open_project_session_store_at_path(db_path.clone()).unwrap();
        let second = super::open_project_session_store_at_path(db_path).unwrap();
        assert!(std::sync::Arc::ptr_eq(&first, &second));

        let key = crate::session_store::SessionKey {
            workspace: "/compact-test".into(),
            session_id: "s-compact".into(),
        };
        let snapshot = json!({
            "id": "s-compact",
            "title": "Compact Save",
            "turnCount": 2,
            "messageCount": 3,
            "messages": [{"id": 1, "content": "hi"}],
            "runtimeSnapshot": {"conversationTurns": [{"id": "t1"}, {"id": "t2"}]}
        });
        let saved = first
            .compare_and_swap_session_snapshot_before(
                crate::session_store::CompareAndSwapSessionSnapshotRequest {
                    key: key.clone(),
                    expected_revision: 0,
                    snapshot: snapshot.clone(),
                    updated_at_ms: 42,
                },
                None,
            )
            .unwrap();
        let compact = super::project_session_list_snapshot(saved.snapshot).unwrap();
        assert_eq!(compact["storageRevision"], 1);
        assert_eq!(compact["storageStatus"], "ok");
        assert_eq!(compact["turnCount"], 2);
        assert!(compact.get("messages").is_none());
        assert!(compact.get("runtimeSnapshot").is_none());

        let loaded = super::project_session_snapshot_from_record(
            first.get_session_snapshot(&key).unwrap().unwrap(),
        )
        .unwrap();
        assert_eq!(loaded["messages"], snapshot["messages"]);
        assert_eq!(loaded["runtimeSnapshot"], snapshot["runtimeSnapshot"]);
    }

}
