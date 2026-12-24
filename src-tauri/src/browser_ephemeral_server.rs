use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use url::Url;

use crate::harness::permissions::{PermissionGuard, ShellPermissionApproval};
use crate::trusted_execution::{
    prepare_shell_execution_with_access, terminate_process_group, FileSystemAccess,
};
use crate::{build_workspace_shell_command, read_limited_pipe, terminal_credentials, CapturedPipe};

const SERVER_PIPE_LIMIT_BYTES: usize = 32 * 1024;
const SERVER_POLL_INTERVAL: Duration = Duration::from_millis(100);
const SERVER_CONNECT_TIMEOUT: Duration = Duration::from_millis(150);
const SERVER_SETTLE_GRACE: Duration = Duration::from_millis(150);
const SERVER_TAIL_MAX_CHARS: usize = 2_000;
pub(crate) const DEFAULT_READY_TIMEOUT_MS: u64 = 20_000;
pub(crate) const MIN_READY_TIMEOUT_MS: u64 = 1_000;
pub(crate) const MAX_READY_TIMEOUT_MS: u64 = 60_000;

pub(crate) struct EphemeralServerConfig {
    pub command: String,
    pub working_directory: PathBuf,
    pub target_url: String,
    pub ready_timeout: Duration,
    pub permission_approval: Option<ShellPermissionApproval>,
}

pub(crate) struct EphemeralLocalServerGuard {
    child: Option<Child>,
    pid: u32,
    stdout_handle: Option<JoinHandle<CapturedPipe>>,
    stderr_handle: Option<JoinHandle<CapturedPipe>>,
}

impl EphemeralLocalServerGuard {
    fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        match self.child.as_mut() {
            Some(child) => child.try_wait(),
            None => Ok(None),
        }
    }

    fn terminate_and_wait(&mut self) {
        terminate_process_group(Some(self.pid));
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    fn stop_and_collect(mut self) -> (String, String) {
        self.terminate_and_wait();
        let stdout = self
            .stdout_handle
            .take()
            .and_then(|handle| handle.join().ok())
            .map(|pipe| tail_redacted(&pipe.text))
            .unwrap_or_default();
        let stderr = self
            .stderr_handle
            .take()
            .and_then(|handle| handle.join().ok())
            .map(|pipe| tail_redacted(&pipe.text))
            .unwrap_or_default();
        (stdout, stderr)
    }
}

impl Drop for EphemeralLocalServerGuard {
    fn drop(&mut self) {
        self.terminate_and_wait();
        let _ = self.stdout_handle.take();
        let _ = self.stderr_handle.take();
    }
}

fn tail_redacted(text: &str) -> String {
    let redacted = terminal_credentials::redact(text.trim());
    let chars: Vec<char> = redacted.chars().collect();
    if chars.len() <= SERVER_TAIL_MAX_CHARS {
        return redacted.into_owned();
    }
    chars[chars.len() - SERVER_TAIL_MAX_CHARS..]
        .iter()
        .collect()
}

pub(crate) fn parse_loopback_socket_targets(raw_url: &str) -> Result<Vec<SocketAddr>, String> {
    let parsed = Url::parse(raw_url.trim())
        .map_err(|error| format!("Invalid target URL for managed local server: {error}"))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(
            "Managed start_command only supports http:// or https:// loopback URLs.".to_string(),
        );
    }
    let port = parsed
        .port_or_known_default()
        .filter(|value| *value > 0)
        .ok_or_else(|| "Target URL does not contain a valid TCP port.".to_string())?;
    let host = parsed
        .host_str()
        .ok_or_else(|| "Target URL is missing a host.".to_string())?
        .trim_matches(|ch| ch == '[' || ch == ']')
        .to_ascii_lowercase();

    if host == "localhost" || host.ends_with(".localhost") {
        Ok(vec![
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port),
            SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port),
        ])
    } else if host == "127.0.0.1" || host == "0.0.0.0" {
        Ok(vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port)])
    } else if host == "::1" {
        Ok(vec![SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port)])
    } else {
        Err(format!(
            "Managed start_command is restricted to loopback hosts (localhost, 127.0.0.1, ::1), got '{host}'."
        ))
    }
}

fn browser_service_start_failed_json(
    summary: &str,
    exit_code: Option<i32>,
    timed_out: bool,
    stdout_tail: String,
    stderr_tail: String,
) -> Value {
    json!({
        "ok": false,
        "failureType": "browser_service_start_failed",
        "failureReasons": ["browser_service_start_failed"],
        "failureSummary": summary,
        "error": summary,
        "navigationCompleted": false,
        "prerequisiteFailure": "browser_service_start_failed",
        "actions": [],
        "assertions": [],
        "serverStartup": {
            "started": false,
            "exitCode": exit_code,
            "timedOut": timed_out,
            "stdoutTail": stdout_tail,
            "stderrTail": stderr_tail,
        },
    })
}

fn any_target_accepting(targets: &[SocketAddr]) -> bool {
    targets
        .iter()
        .any(|addr| TcpStream::connect_timeout(addr, SERVER_CONNECT_TIMEOUT).is_ok())
}

/// Start a workspace-scoped local server for the duration of a single
/// `browser_evaluate` invocation.
///
/// Outer `Err(String)` represents a permission, path, or trusted-execution
/// rejection and must fail hard. Inner `Err(Value)` represents a structured
/// runtime obstacle (`browser_service_start_failed`) so the caller can fall
/// back to user guidance.
pub(crate) fn start_ephemeral_server(
    workspace: &Path,
    config: EphemeralServerConfig,
) -> Result<Result<(EphemeralLocalServerGuard, u64), Value>, String> {
    let trimmed = config.command.trim();
    if trimmed.is_empty() {
        return Err("start_command 不能为空".to_string());
    }

    PermissionGuard::for_run_command(workspace, FileSystemAccess::Workspace)
        .map(|guard| guard.with_working_directory(Some(config.working_directory.clone())))
        .and_then(|guard| guard.validate_with_approval(trimmed, config.permission_approval.as_ref()))
        .map_err(|error| terminal_credentials::redact(&error.to_string()).into_owned())?;

    let prepared = prepare_shell_execution_with_access(
        workspace,
        &config.working_directory,
        trimmed,
        FileSystemAccess::Workspace,
    )
    .map_err(|error| {
        terminal_credentials::redact(&format!("TRUSTED_EXECUTION_REJECTED: {error}")).into_owned()
    })?;

    let targets = match parse_loopback_socket_targets(&config.target_url) {
        Ok(targets) => targets,
        Err(message) => {
            return Ok(Err(browser_service_start_failed_json(
                &message,
                None,
                false,
                String::new(),
                String::new(),
            )));
        }
    };

    let ready_timeout = Duration::from_millis(
        (config.ready_timeout.as_millis() as u64).clamp(MIN_READY_TIMEOUT_MS, MAX_READY_TIMEOUT_MS),
    );

    let mut command = build_workspace_shell_command(trimmed);
    command
        .current_dir(prepared.working_directory())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return Ok(Err(browser_service_start_failed_json(
                &format!("Could not spawn ephemeral local server: {error}"),
                None,
                false,
                String::new(),
                String::new(),
            )));
        }
    };

    let pid = child.id();
    let stdout_handle = child
        .stdout
        .take()
        .map(|stdout| thread::spawn(move || read_limited_pipe(stdout, SERVER_PIPE_LIMIT_BYTES)));
    let stderr_handle = child
        .stderr
        .take()
        .map(|stderr| thread::spawn(move || read_limited_pipe(stderr, SERVER_PIPE_LIMIT_BYTES)));

    let mut guard = EphemeralLocalServerGuard {
        child: Some(child),
        pid,
        stdout_handle,
        stderr_handle,
    };

    let started_at = Instant::now();
    loop {
        match guard.try_wait() {
            Ok(Some(status)) => {
                let (stdout_tail, stderr_tail) = guard.stop_and_collect();
                return Ok(Err(browser_service_start_failed_json(
                    "The ephemeral local server exited before listening on the target URL.",
                    status.code(),
                    false,
                    stdout_tail,
                    stderr_tail,
                )));
            }
            Ok(None) => {}
            Err(error) => {
                let (stdout_tail, stderr_tail) = guard.stop_and_collect();
                return Ok(Err(browser_service_start_failed_json(
                    &format!("Failed while waiting for ephemeral local server: {error}"),
                    None,
                    false,
                    stdout_tail,
                    stderr_tail,
                )));
            }
        }

        if any_target_accepting(&targets) {
            thread::sleep(SERVER_SETTLE_GRACE);
            if let Ok(Some(status)) = guard.try_wait() {
                let (stdout_tail, stderr_tail) = guard.stop_and_collect();
                return Ok(Err(browser_service_start_failed_json(
                    "The ephemeral local server exited immediately after opening its port.",
                    status.code(),
                    false,
                    stdout_tail,
                    stderr_tail,
                )));
            }
            let elapsed_ms = started_at.elapsed().as_millis() as u64;
            return Ok(Ok((guard, elapsed_ms)));
        }

        if started_at.elapsed() >= ready_timeout {
            let (stdout_tail, stderr_tail) = guard.stop_and_collect();
            return Ok(Err(browser_service_start_failed_json(
                "Timed out waiting for the ephemeral local server to accept connections on the target URL.",
                None,
                true,
                stdout_tail,
                stderr_tail,
            )));
        }

        thread::sleep(SERVER_POLL_INTERVAL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::net::TcpListener;

    fn pick_free_port() -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral port");
        listener.local_addr().expect("local addr").port()
    }

    fn allow_node(workspace: &Path) {
        fs::create_dir_all(workspace.join(".MAIN")).unwrap();
        fs::write(
            workspace.join(".MAIN").join("permissions.yaml"),
            "shell:\n  allow:\n    - node\n",
        )
        .unwrap();
    }

    #[test]
    fn parse_loopback_socket_targets_accepts_loopback_and_rejects_remote_or_file() {
        let localhost = parse_loopback_socket_targets("http://localhost:5173/app").unwrap();
        assert_eq!(
            localhost,
            vec![
                SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 5173),
                SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 5173),
            ]
        );
        let ipv4 = parse_loopback_socket_targets("http://127.0.0.1:4123").unwrap();
        assert_eq!(ipv4, vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 4123)]);
        let ipv6 = parse_loopback_socket_targets("http://[::1]:4124").unwrap();
        assert_eq!(ipv6, vec![SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 4124)]);

        assert!(parse_loopback_socket_targets("https://example.com").is_err());
        assert!(parse_loopback_socket_targets("file:///tmp/index.html").is_err());
    }

    #[test]
    fn ephemeral_server_starts_serves_and_terminates_on_drop() {
        let workspace = tempfile::tempdir().unwrap();
        allow_node(workspace.path());
        let port = pick_free_port();
        let url = format!("http://127.0.0.1:{port}/");
        let command = format!(
            "node -e \"require('http').createServer((req,res)=>{{res.end('ok')}}).listen({port},'127.0.0.1')\""
        );
        let started = start_ephemeral_server(
            workspace.path(),
            EphemeralServerConfig {
                command,
                working_directory: workspace.path().to_path_buf(),
                target_url: url.clone(),
                ready_timeout: Duration::from_secs(5),
                permission_approval: None,
            },
        )
        .expect("permission check should pass")
        .expect("server should start");
        let (guard, elapsed_ms) = started;
        assert!(elapsed_ms <= 5_000);
        let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
        assert!(TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok());

        drop(guard);
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if TcpStream::connect_timeout(&addr, Duration::from_millis(100)).is_err() {
                return;
            }
            thread::sleep(Duration::from_millis(50));
        }
        panic!("expected ephemeral server port {port} to close after guard drop");
    }

    #[test]
    fn ephemeral_server_reports_early_exit_with_stderr_tail() {
        let workspace = tempfile::tempdir().unwrap();
        allow_node(workspace.path());
        let port = pick_free_port();
        let result = start_ephemeral_server(
            workspace.path(),
            EphemeralServerConfig {
                command: "node -e \"console.error('boom-exit'); process.exit(7)\"".to_string(),
                working_directory: workspace.path().to_path_buf(),
                target_url: format!("http://127.0.0.1:{port}/"),
                ready_timeout: Duration::from_secs(5),
                permission_approval: None,
            },
        )
        .expect("permission check should pass");

        let failure = match result {
            Ok(_) => panic!("expected early exit failure"),
            Err(value) => value,
        };
        assert_eq!(failure["failureType"], json!("browser_service_start_failed"));
        assert_eq!(failure["navigationCompleted"], json!(false));
        assert_eq!(failure["serverStartup"]["started"], json!(false));
        assert_eq!(failure["serverStartup"]["exitCode"], json!(7));
        assert!(
            failure["serverStartup"]["stderrTail"]
                .as_str()
                .unwrap_or_default()
                .contains("boom-exit"),
            "{failure}"
        );
    }

    #[test]
    fn ephemeral_server_returns_startup_obstacle_for_non_loopback_url() {
        let workspace = tempfile::tempdir().unwrap();
        allow_node(workspace.path());
        let result = start_ephemeral_server(
            workspace.path(),
            EphemeralServerConfig {
                command: "node -e \"console.log('noop')\"".to_string(),
                working_directory: workspace.path().to_path_buf(),
                target_url: "https://example.com/".to_string(),
                ready_timeout: Duration::from_secs(2),
                permission_approval: None,
            },
        )
        .expect("permission check should pass");

        let failure = match result {
            Ok(_) => panic!("expected non-loopback rejection"),
            Err(value) => value,
        };
        assert_eq!(failure["failureType"], json!("browser_service_start_failed"));
        assert_eq!(failure["navigationCompleted"], json!(false));
    }

    #[test]
    fn ephemeral_server_hard_rejects_denied_command_without_spawning() {
        let workspace = tempfile::tempdir().unwrap();
        fs::create_dir_all(workspace.path().join(".MAIN")).unwrap();
        fs::write(
            workspace.path().join(".MAIN").join("permissions.yaml"),
            "shell:\n  deny:\n    - node\n",
        )
        .unwrap();
        let marker = workspace.path().join("should-not-exist");
        let port = pick_free_port();
        let error = start_ephemeral_server(
            workspace.path(),
            EphemeralServerConfig {
                command: format!(
                    "node -e \"require('fs').writeFileSync('{}','bad')\"",
                    marker.display()
                ),
                working_directory: workspace.path().to_path_buf(),
                target_url: format!("http://127.0.0.1:{port}/"),
                ready_timeout: Duration::from_secs(2),
                permission_approval: None,
            },
        )
        .err()
        .expect("denied command must return hard Err");
        assert!(!marker.exists(), "denied command must never spawn: {error}");
    }
}
