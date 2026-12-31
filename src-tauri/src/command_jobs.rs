use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::harness::permissions::{PermissionGuard, ShellPermissionApproval};
use crate::trusted_execution::{
    prepare_shell_execution_with_access_and_roots, terminate_process_group, FileSystemAccess,
};
use crate::{build_workspace_shell_command, looks_long_running_shell_command, now_millis, terminal_credentials};

pub(crate) const MAX_ACTIVE_JOBS_PER_SESSION: usize = 4;
pub(crate) const MAX_ACTIVE_JOBS_GLOBAL: usize = 16;
const MAX_RETAINED_FINISHED_JOBS: usize = 32;
const JOB_STREAM_RING_LIMIT_BYTES: usize = 256 * 1024;
const JOB_MAX_LIFETIME_MS: u64 = 30 * 60 * 1_000;
const DEFAULT_INITIAL_WAIT_MS: u64 = 5_000;
const DEFAULT_WAIT_MS: u64 = 60_000;
const DEFAULT_STALL_TIMEOUT_MS: u64 = 45_000;
const MAX_DELTA_BYTES: usize = 16 * 1024;
const MAX_TAIL_BYTES: usize = 8 * 1024;
const POLL_TICK_MS: u64 = 200;
const MONITOR_TICK_MS: u64 = 100;

static NEXT_JOB_ID: AtomicU64 = AtomicU64::new(1);
static REGISTRY: OnceLock<Mutex<CommandJobRegistry>> = OnceLock::new();

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommandJobOwner {
    pub session_key: String,
    pub turn_id: String,
    pub run_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommandJobSnapshot {
    pub job_id: String,
    pub command: String,
    pub status: String,
    pub wake_reason: String,
    pub exit_code: Option<i32>,
    pub success: Option<bool>,
    pub pid: Option<u32>,
    pub elapsed_ms: u128,
    pub idle_ms: u128,
    pub stdout_delta: String,
    pub stderr_delta: String,
    pub stdout_tail: String,
    pub stderr_tail: String,
    pub total_output_bytes: u64,
    pub bytes_delta: u64,
    pub truncated: bool,
}

struct JobStreamBuffer {
    data: Vec<u8>,
    base_offset: u64,
    total_bytes: u64,
    last_read_offset: u64,
    last_output_at: Instant,
}

impl JobStreamBuffer {
    fn new(now: Instant) -> Self {
        Self {
            data: Vec::new(),
            base_offset: 0,
            total_bytes: 0,
            last_read_offset: 0,
            last_output_at: now,
        }
    }

    fn push(&mut self, chunk: &[u8], now: Instant) {
        if chunk.is_empty() {
            return;
        }
        self.total_bytes = self.total_bytes.saturating_add(chunk.len() as u64);
        self.last_output_at = now;
        self.data.extend_from_slice(chunk);
        if self.data.len() > JOB_STREAM_RING_LIMIT_BYTES {
            let overflow = self.data.len() - JOB_STREAM_RING_LIMIT_BYTES;
            self.data.drain(0..overflow);
            self.base_offset = self.base_offset.saturating_add(overflow as u64);
        }
    }

    fn take_delta_and_tail(&mut self, max_delta: usize, max_tail: usize) -> (String, String, u64, bool) {
        let bytes_delta = self.total_bytes.saturating_sub(self.last_read_offset);
        let mut truncated = false;
        let delta_start_abs = if self.last_read_offset < self.base_offset {
            truncated = true;
            self.base_offset
        } else {
            self.last_read_offset
        };
        let delta_rel = (delta_start_abs.saturating_sub(self.base_offset) as usize).min(self.data.len());
        let delta_slice = &self.data[delta_rel..];
        let delta_trimmed = delta_slice.len() > max_delta;
        let delta_bytes = if delta_trimmed {
            truncated = true;
            &delta_slice[delta_slice.len() - max_delta..]
        } else {
            delta_slice
        };
        let tail_trimmed = self.data.len() > max_tail;
        let tail_bytes = if tail_trimmed {
            truncated = true;
            &self.data[self.data.len() - max_tail..]
        } else {
            &self.data[..]
        };
        self.last_read_offset = self.total_bytes;
        (
            utf8_tail_lossy(delta_bytes, delta_trimmed || delta_start_abs > 0),
            utf8_tail_lossy(tail_bytes, tail_trimmed || self.base_offset > 0),
            bytes_delta,
            truncated,
        )
    }
}

fn utf8_tail_lossy(bytes: &[u8], sliced: bool) -> String {
    let mut start = 0;
    if sliced {
        while start < bytes.len() && (bytes[start] & 0b1100_0000) == 0b1000_0000 {
            start += 1;
        }
    }
    String::from_utf8_lossy(&bytes[start..]).into_owned()
}

struct JobState {
    job_id: String,
    command: String,
    pid: Option<u32>,
    started_at: Instant,
    finished_at: Option<Instant>,
    status: String,
    exit_code: Option<i32>,
    success: Option<bool>,
    stdout: JobStreamBuffer,
    stderr: JobStreamBuffer,
    cancel_requested: bool,
    terminated: bool,
}

impl JobState {
    fn last_output_at(&self) -> Instant {
        self.stdout.last_output_at.max(self.stderr.last_output_at)
    }

    fn is_running(&self) -> bool {
        self.status == "running"
    }

    fn snapshot(&mut self, wake_reason: &str) -> CommandJobSnapshot {
        let now = Instant::now();
        let elapsed_ms = self.finished_at.unwrap_or(now).duration_since(self.started_at).as_millis();
        let idle_ms = self.finished_at.unwrap_or(now).saturating_duration_since(self.last_output_at()).as_millis();
        let (stdout_delta, stdout_tail, stdout_bytes_delta, stdout_trunc) =
            self.stdout.take_delta_and_tail(MAX_DELTA_BYTES, MAX_TAIL_BYTES);
        let (stderr_delta, stderr_tail, stderr_bytes_delta, stderr_trunc) =
            self.stderr.take_delta_and_tail(MAX_DELTA_BYTES, MAX_TAIL_BYTES);
        let total_output_bytes = self.stdout.total_bytes.saturating_add(self.stderr.total_bytes);
        CommandJobSnapshot {
            job_id: self.job_id.clone(),
            command: terminal_credentials::redact_command(&self.command),
            status: self.status.clone(),
            wake_reason: wake_reason.to_string(),
            exit_code: self.exit_code,
            success: self.success,
            pid: self.pid,
            elapsed_ms,
            idle_ms,
            stdout_delta: terminal_credentials::redact(&stdout_delta).into_owned(),
            stderr_delta: terminal_credentials::redact(&stderr_delta).into_owned(),
            stdout_tail: terminal_credentials::redact(&stdout_tail).into_owned(),
            stderr_tail: terminal_credentials::redact(&stderr_tail).into_owned(),
            total_output_bytes,
            bytes_delta: stdout_bytes_delta.saturating_add(stderr_bytes_delta),
            truncated: stdout_trunc || stderr_trunc,
        }
    }
}

struct JobEntry {
    state: Arc<Mutex<JobState>>,
    cancel_flag: Arc<AtomicBool>,
    owner: CommandJobOwner,
}

#[derive(Default)]
struct CommandJobRegistry {
    jobs: HashMap<String, JobEntry>,
}

impl CommandJobRegistry {
    fn reap(&mut self) {
        let mut finished: Vec<(String, Instant)> = Vec::new();
        for (id, entry) in &self.jobs {
            if let Ok(state) = entry.state.lock() {
                if let Some(finished_at) = state.finished_at {
                    finished.push((id.clone(), finished_at));
                }
            }
        }
        if finished.len() > MAX_RETAINED_FINISHED_JOBS {
            finished.sort_by_key(|(_, finished_at)| *finished_at);
            let remove_count = finished.len() - MAX_RETAINED_FINISHED_JOBS;
            for (id, _) in finished.into_iter().take(remove_count) {
                self.jobs.remove(&id);
            }
        }
    }

    fn active_counts(&self, session_key: &str) -> (usize, usize) {
        let mut session_active = 0usize;
        let mut global_active = 0usize;
        for entry in self.jobs.values() {
            if let Ok(state) = entry.state.lock() {
                if state.is_running() {
                    global_active += 1;
                    if entry.owner.session_key == session_key {
                        session_active += 1;
                    }
                }
            }
        }
        (session_active, global_active)
    }
}

fn registry() -> &'static Mutex<CommandJobRegistry> {
    REGISTRY.get_or_init(|| Mutex::new(CommandJobRegistry::default()))
}

fn spawn_stream_reader<R: Read + Send + 'static>(
    mut reader: R,
    state: Arc<Mutex<JobState>>,
    is_stdout: bool,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if let Ok(mut guard) = state.lock() {
                        let now = Instant::now();
                        if is_stdout {
                            guard.stdout.push(&buf[..n], now);
                        } else {
                            guard.stderr.push(&buf[..n], now);
                        }
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
    })
}

fn wait_for_readers(
    stdout_handle: Option<thread::JoinHandle<()>>,
    stderr_handle: Option<thread::JoinHandle<()>>,
    budget: Duration,
) {
    let start = Instant::now();
    while start.elapsed() < budget {
        let done = stdout_handle.as_ref().is_none_or(thread::JoinHandle::is_finished)
            && stderr_handle.as_ref().is_none_or(thread::JoinHandle::is_finished);
        if done {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    if let Some(handle) = stdout_handle.filter(thread::JoinHandle::is_finished) {
        let _ = handle.join();
    }
    if let Some(handle) = stderr_handle.filter(thread::JoinHandle::is_finished) {
        let _ = handle.join();
    }
}

pub(crate) fn start_job(
    workspace: &Path,
    working_directory: &Path,
    command: String,
    input: Option<String>,
    initial_wait_ms: Option<u64>,
    permission_approval: Option<ShellPermissionApproval>,
    access: FileSystemAccess,
    owner: CommandJobOwner,
) -> Result<CommandJobSnapshot, String> {
    start_job_with_roots(
        workspace,
        working_directory,
        command,
        input,
        initial_wait_ms,
        permission_approval,
        access,
        owner,
        &[],
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn start_job_with_roots(
    workspace: &Path,
    working_directory: &Path,
    command: String,
    input: Option<String>,
    initial_wait_ms: Option<u64>,
    permission_approval: Option<ShellPermissionApproval>,
    access: FileSystemAccess,
    owner: CommandJobOwner,
    extra_read_roots: &[std::path::PathBuf],
    local_models: Option<&crate::local_models::LocalModels>,
) -> Result<CommandJobSnapshot, String> {
    start_job_with_lifetime(
        workspace,
        working_directory,
        command,
        input,
        initial_wait_ms,
        permission_approval,
        access,
        owner,
        extra_read_roots,
        local_models,
        Duration::from_millis(JOB_MAX_LIFETIME_MS),
    )
}

#[allow(clippy::too_many_arguments)]
fn start_job_with_lifetime(
    workspace: &Path,
    working_directory: &Path,
    command: String,
    input: Option<String>,
    initial_wait_ms: Option<u64>,
    permission_approval: Option<ShellPermissionApproval>,
    access: FileSystemAccess,
    owner: CommandJobOwner,
    extra_read_roots: &[std::path::PathBuf],
    local_models: Option<&crate::local_models::LocalModels>,
    max_lifetime: Duration,
) -> Result<CommandJobSnapshot, String> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err("命令不能为空".to_string());
    }
    if looks_long_running_shell_command(trimmed) {
        return Err(
            "run_command 只适合会自行结束的命令。检测到长驻服务或 watch 命令。若一次性验证能满足目标，可用项目已有的非监听测试或构建。"
                .to_string(),
        );
    }
    PermissionGuard::for_run_command(workspace, access)
        .map(|guard| {
            guard
                .with_working_directory(Some(working_directory.to_path_buf()))
                .with_extra_read_roots(extra_read_roots.to_vec())
        })
        .and_then(|guard| guard.validate_with_approval(trimmed, permission_approval.as_ref()))
        .map_err(|error| terminal_credentials::redact(&error.to_string()).into_owned())?;
    let prepared = prepare_shell_execution_with_access_and_roots(
        workspace,
        working_directory,
        trimmed,
        access,
        extra_read_roots,
    )
    .map_err(|error| {
        terminal_credentials::redact(&format!("TRUSTED_EXECUTION_REJECTED: {error}")).into_owned()
    })?;

    let seq = NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed);
    let job_id = format!("job-{}-{seq}", now_millis());

    let state = {
        let mut reg = registry()
            .lock()
            .map_err(|_| "COMMAND_JOB_REGISTRY_POISONED".to_string())?;
        reg.reap();
        let (session_active, global_active) = reg.active_counts(&owner.session_key);
        if session_active >= MAX_ACTIVE_JOBS_PER_SESSION {
            return Err(format!(
                "COMMAND_JOB_LIMIT_REACHED: session already has {session_active} active background jobs (max {MAX_ACTIVE_JOBS_PER_SESSION}). Wait for or cancel an existing job first."
            ));
        }
        if global_active >= MAX_ACTIVE_JOBS_GLOBAL {
            return Err(format!(
                "COMMAND_JOB_LIMIT_REACHED: runtime already has {global_active} active background jobs (max {MAX_ACTIVE_JOBS_GLOBAL}). Wait for or cancel an existing job first."
            ));
        }

        let mut process = build_workspace_shell_command(trimmed);
        crate::local_models::apply(&mut process, local_models)?;
        process
            .current_dir(prepared.working_directory())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = process
            .spawn()
            .map_err(|error| format!("启动后台命令失败: {error}"))?;
        let pid = child.id();
        let now = Instant::now();
        if let Some(mut stdin) = child.stdin.take() {
            if let Some(payload) = input {
                thread::spawn(move || {
                    let _ = stdin.write_all(payload.as_bytes());
                });
            }
        }
        let job_state = Arc::new(Mutex::new(JobState {
            job_id: job_id.clone(),
            command: trimmed.to_string(),
            pid: Some(pid),
            started_at: now,
            finished_at: None,
            status: "running".to_string(),
            exit_code: None,
            success: None,
            stdout: JobStreamBuffer::new(now),
            stderr: JobStreamBuffer::new(now),
            cancel_requested: false,
            terminated: false,
        }));
        let cancel_flag = Arc::new(AtomicBool::new(false));
        let stdout_handle = child
            .stdout
            .take()
            .map(|stdout| spawn_stream_reader(stdout, Arc::clone(&job_state), true));
        let stderr_handle = child
            .stderr
            .take()
            .map(|stderr| spawn_stream_reader(stderr, Arc::clone(&job_state), false));

        let monitor_state = Arc::clone(&job_state);
        let monitor_cancel = Arc::clone(&cancel_flag);
        thread::spawn(move || {
            let mut forced_reason: Option<&'static str> = None;
            let status = loop {
                match child.try_wait() {
                    Ok(Some(exit_status)) => break Some(exit_status),
                    Ok(None) => {
                        if forced_reason.is_none() {
                            if monitor_cancel.load(Ordering::Acquire) {
                                forced_reason = Some("canceled");
                                terminate_process_group(Some(pid));
                                #[cfg(not(unix))]
                                let _ = child.kill();
                            } else if now.elapsed() >= max_lifetime {
                                forced_reason = Some("expired");
                                terminate_process_group(Some(pid));
                                #[cfg(not(unix))]
                                let _ = child.kill();
                            }
                        }
                        thread::sleep(Duration::from_millis(MONITOR_TICK_MS));
                    }
                    Err(_) => break None,
                }
            };
            wait_for_readers(stdout_handle, stderr_handle, Duration::from_millis(400));
            if let Ok(mut guard) = monitor_state.lock() {
                let final_status = forced_reason.unwrap_or_else(|| {
                    if guard.cancel_requested {
                        "canceled"
                    } else {
                        "exited"
                    }
                });
                guard.status = final_status.to_string();
                guard.finished_at = Some(Instant::now());
                guard.terminated = true;
                match status {
                    Some(exit_status) => {
                        guard.exit_code = if final_status == "exited" {
                            exit_status.code()
                        } else {
                            Some(-1)
                        };
                        guard.success = Some(final_status == "exited" && exit_status.success());
                    }
                    None => {
                        guard.exit_code = Some(-1);
                        guard.success = Some(false);
                    }
                }
            }
        });

        reg.jobs.insert(
            job_id.clone(),
            JobEntry {
                state: Arc::clone(&job_state),
                cancel_flag,
                owner,
            },
        );
        job_state
    };

    let wait_budget = Duration::from_millis(
        initial_wait_ms
            .unwrap_or(DEFAULT_INITIAL_WAIT_MS)
            .clamp(500, 30_000),
    );
    let wait_started = Instant::now();
    loop {
        {
            let mut guard = state
                .lock()
                .map_err(|_| "COMMAND_JOB_STATE_POISONED".to_string())?;
            if !guard.is_running() {
                let reason = guard.status.clone();
                return Ok(guard.snapshot(&reason));
            }
            if wait_started.elapsed() >= wait_budget {
                return Ok(guard.snapshot("started"));
            }
        }
        thread::sleep(Duration::from_millis(POLL_TICK_MS.min(50)));
    }
}

pub(crate) fn wait_job(
    job_id: &str,
    owner: &CommandJobOwner,
    wait_ms: Option<u64>,
    stall_timeout_ms: Option<u64>,
    action: Option<&str>,
) -> Result<CommandJobSnapshot, String> {
    let (state, cancel_flag) = {
        let mut reg = registry()
            .lock()
            .map_err(|_| "COMMAND_JOB_REGISTRY_POISONED".to_string())?;
        reg.reap();
        let Some(entry) = reg.jobs.get(job_id) else {
            return Err("COMMAND_JOB_NOT_FOUND: background command job does not exist or has expired.".to_string());
        };
        if &entry.owner != owner {
            return Err("COMMAND_JOB_NOT_FOUND: background command job does not exist or has expired.".to_string());
        }
        (Arc::clone(&entry.state), Arc::clone(&entry.cancel_flag))
    };

    if matches!(action.map(str::trim), Some("cancel")) {
        let pid = {
            let mut guard = state
                .lock()
                .map_err(|_| "COMMAND_JOB_STATE_POISONED".to_string())?;
            if !guard.is_running() {
                let reason = guard.status.clone();
                return Ok(guard.snapshot(&reason));
            }
            guard.cancel_requested = true;
            cancel_flag.store(true, Ordering::Release);
            guard.pid
        };
        terminate_process_group(pid);
        let cancel_started = Instant::now();
        loop {
            {
                let mut guard = state
                    .lock()
                    .map_err(|_| "COMMAND_JOB_STATE_POISONED".to_string())?;
                if !guard.is_running() || cancel_started.elapsed() >= Duration::from_secs(1) {
                    if guard.is_running() {
                        guard.status = "canceled".to_string();
                        guard.exit_code = Some(-1);
                        guard.success = Some(false);
                        guard.finished_at = Some(Instant::now());
                    }
                    return Ok(guard.snapshot("canceled"));
                }
            }
            thread::sleep(Duration::from_millis(50));
        }
    }

    let wait_budget = Duration::from_millis(wait_ms.unwrap_or(DEFAULT_WAIT_MS).clamp(1_000, 300_000));
    let stall_budget = Duration::from_millis(
        stall_timeout_ms
            .unwrap_or(DEFAULT_STALL_TIMEOUT_MS)
            .clamp(5_000, 180_000),
    );
    let wait_started = Instant::now();
    loop {
        {
            let mut guard = state
                .lock()
                .map_err(|_| "COMMAND_JOB_STATE_POISONED".to_string())?;
            if !guard.is_running() {
                let reason = guard.status.clone();
                return Ok(guard.snapshot(&reason));
            }
            let elapsed_wait = wait_started.elapsed();
            if elapsed_wait >= stall_budget && guard.last_output_at().elapsed() >= stall_budget {
                return Ok(guard.snapshot("stalled"));
            }
            if elapsed_wait >= wait_budget {
                return Ok(guard.snapshot("wait_elapsed"));
            }
        }
        thread::sleep(Duration::from_millis(POLL_TICK_MS));
    }
}

pub(crate) fn cancel_owner_jobs(owner: &CommandJobOwner) -> usize {
    let targets: Vec<(Arc<Mutex<JobState>>, Arc<AtomicBool>)> = {
        let Ok(reg) = registry().lock() else {
            return 0;
        };
        reg.jobs
            .values()
            .filter(|entry| &entry.owner == owner)
            .map(|entry| (Arc::clone(&entry.state), Arc::clone(&entry.cancel_flag)))
            .collect()
    };
    let mut canceled = 0usize;
    for (state, cancel_flag) in targets {
        let pid = {
            let Ok(mut guard) = state.lock() else {
                continue;
            };
            if !guard.is_running() {
                continue;
            }
            guard.cancel_requested = true;
            cancel_flag.store(true, Ordering::Release);
            canceled += 1;
            guard.pid
        };
        terminate_process_group(pid);
    }
    canceled
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_owner(tag: &str) -> CommandJobOwner {
        CommandJobOwner {
            session_key: format!("test-session-{tag}-{}", now_millis()),
            turn_id: format!("turn-{tag}"),
            run_id: format!("run-{tag}"),
        }
    }

    fn temp_workspace() -> tempfile::TempDir {
        tempfile::tempdir().expect("create temp workspace")
    }

    #[cfg(unix)]
    #[test]
    fn fast_command_exits_within_initial_wait() {
        let ws = temp_workspace();
        let owner = test_owner("fast");
        let snap = start_job(
            ws.path(),
            ws.path(),
            "echo hello-fast".to_string(),
            None,
            Some(2_000),
            None,
            FileSystemAccess::Workspace,
            owner.clone(),
        )
        .expect("start fast job");
        assert_eq!(snap.status, "exited");
        assert_eq!(snap.wake_reason, "exited");
        assert_eq!(snap.exit_code, Some(0));
        assert_eq!(snap.success, Some(true));
        assert!(snap.stdout_delta.contains("hello-fast"));
    }

    #[cfg(unix)]
    #[test]
    fn background_job_streams_incremental_deltas_and_wakes_on_exit() {
        let ws = temp_workspace();
        let owner = test_owner("delta");
        let command = "echo part-1 && sleep 1.4 && echo part-2".to_string();
        let snap = start_job(
            ws.path(),
            ws.path(),
            command.clone(),
            None,
            Some(500),
            Some(ShellPermissionApproval {
                command,
                approved_at_ms: Some(1),
                scope: Some("once".to_string()),
                rules: Vec::new(),
                risk_level: None,
            }),
            FileSystemAccess::Workspace,
            owner.clone(),
        )
        .expect("start delta job");
        assert_eq!(snap.status, "running");
        assert_eq!(snap.wake_reason, "started");
        assert!(snap.stdout_delta.contains("part-1"));

        let done = wait_job(&snap.job_id, &owner, Some(5_000), Some(10_000), Some("wait"))
            .expect("wait delta job");
        assert_eq!(done.status, "exited");
        assert_eq!(done.wake_reason, "exited");
        assert_eq!(done.exit_code, Some(0));
        assert!(done.stdout_delta.contains("part-2"));
        assert!(!done.stdout_delta.contains("part-1"));
        assert!(done.stdout_tail.contains("part-1"));
        assert!(done.stdout_tail.contains("part-2"));
    }

    #[cfg(unix)]
    #[test]
    fn silent_job_wakes_early_on_stall_timeout() {
        let ws = temp_workspace();
        let owner = test_owner("stall");
        let command = "sleep 30".to_string();
        let snap = start_job(
            ws.path(),
            ws.path(),
            command.clone(),
            None,
            Some(500),
            Some(ShellPermissionApproval {
                command,
                approved_at_ms: Some(1),
                scope: Some("once".to_string()),
                rules: Vec::new(),
                risk_level: None,
            }),
            FileSystemAccess::Workspace,
            owner.clone(),
        )
        .expect("start silent job");
        assert_eq!(snap.status, "running");

        let start = Instant::now();
        let stalled = wait_job(&snap.job_id, &owner, Some(20_000), Some(5_000), Some("wait"))
            .expect("wait for stall");
        assert_eq!(stalled.status, "running");
        assert_eq!(stalled.wake_reason, "stalled");
        assert!(start.elapsed() < Duration::from_secs(10));

        let canceled = wait_job(&snap.job_id, &owner, None, None, Some("cancel"))
            .expect("cancel stalled job");
        assert_eq!(canceled.status, "canceled");
        assert_eq!(canceled.wake_reason, "canceled");
    }

    #[cfg(unix)]
    #[test]
    fn foreign_owner_cannot_wait_or_cancel_and_owner_cleanup_cancels_all() {
        let ws = temp_workspace();
        let owner = test_owner("own");
        let foreign = CommandJobOwner {
            turn_id: "other-turn".to_string(),
            ..owner.clone()
        };
        let command = "sleep 30".to_string();
        let snap = start_job(
            ws.path(),
            ws.path(),
            command.clone(),
            None,
            Some(500),
            Some(ShellPermissionApproval {
                command,
                approved_at_ms: Some(1),
                scope: Some("once".to_string()),
                rules: Vec::new(),
                risk_level: None,
            }),
            FileSystemAccess::Workspace,
            owner.clone(),
        )
        .expect("start owned job");
        assert!(wait_job(&snap.job_id, &foreign, Some(1_000), Some(5_000), Some("wait")).is_err());
        assert!(wait_job(&snap.job_id, &foreign, None, None, Some("cancel")).is_err());
        assert_eq!(cancel_owner_jobs(&foreign), 0);
        assert_eq!(cancel_owner_jobs(&owner), 1);

        let after = wait_job(&snap.job_id, &owner, Some(2_000), Some(5_000), Some("wait"))
            .expect("inspect canceled job");
        assert_eq!(after.status, "canceled");
    }
}
