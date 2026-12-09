use serde_json::{json, Value};
use std::{
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStderr, ChildStdin, ChildStdout},
    task::JoinHandle,
};

const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
const MAX_STDERR_BYTES: usize = 4 * 1024;

/// A client for a local MCP process selected by the native connector.
pub(crate) struct StdioMcpClient {
    _child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    next_id: u32,
    strict: bool,
    server_name: Option<String>,
    server_version: Option<String>,
    stderr_tail: Arc<Mutex<String>>,
    stderr_task: Option<JoinHandle<()>>,
}

impl Drop for StdioMcpClient {
    fn drop(&mut self) {
        if let Some(task) = self.stderr_task.take() {
            task.abort();
        }
    }
}

fn append_stderr_tail(stderr_tail: &Mutex<String>, chunk: &str) {
    if let Ok(mut tail) = stderr_tail.lock() {
        tail.push_str(chunk);
        if tail.len() > MAX_STDERR_BYTES {
            let mut cut = tail.len() - MAX_STDERR_BYTES;
            while cut < tail.len() && !tail.is_char_boundary(cut) {
                cut += 1;
            }
            tail.drain(..cut);
        }
    }
}

fn spawn_stderr_reader(mut stderr: ChildStderr, stderr_tail: Arc<Mutex<String>>) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut buf = [0u8; 1024];
        loop {
            match stderr.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let chunk = String::from_utf8_lossy(&buf[..n]);
                    append_stderr_tail(&stderr_tail, &chunk);
                }
            }
        }
    })
}

impl StdioMcpClient {
    pub(crate) async fn connect(command: Command, server_name: &str) -> Result<Self, String> {
        Self::connect_with_options(command, Some(server_name), true, None).await
    }

    pub(crate) async fn connect_generic(
        command: Command,
        expected_server_name: Option<&str>,
    ) -> Result<Self, String> {
        Self::connect_with_options(
            command,
            expected_server_name,
            false,
            Some(Duration::from_secs(30)),
        )
        .await
    }

    pub(crate) async fn connect_generic_with_timeout(
        command: Command,
        expected_server_name: Option<&str>,
        timeout: Duration,
    ) -> Result<Self, String> {
        Self::connect_with_options(command, expected_server_name, false, Some(timeout)).await
    }

    async fn connect_with_options(
        command: Command,
        expected_server_name: Option<&str>,
        strict: bool,
        timeout: Option<Duration>,
    ) -> Result<Self, String> {
        let mut tokio_command = tokio::process::Command::from(command);
        tokio_command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(if strict {
                Stdio::null()
            } else {
                Stdio::piped()
            })
            .kill_on_drop(true);
        let mut child = tokio_command.spawn().map_err(|error| {
            if strict {
                "MCP_STDIO_START_FAILED".to_string()
            } else {
                format!("MCP_STDIO_START_FAILED: {error}")
            }
        })?;
        let input = child.stdin.take().ok_or("MCP_STDIO_NO_STDIN")?;
        let output = BufReader::new(child.stdout.take().ok_or("MCP_STDIO_NO_STDOUT")?);
        let stderr_tail = Arc::new(Mutex::new(String::new()));
        let stderr_task = if strict {
            None
        } else {
            child
                .stderr
                .take()
                .map(|stderr| spawn_stderr_reader(stderr, Arc::clone(&stderr_tail)))
        };
        let mut client = Self {
            _child: child,
            input,
            output,
            next_id: 0,
            strict,
            server_name: None,
            server_version: None,
            stderr_tail,
            stderr_task,
        };
        let init_future = async {
            let handshake = client
                .request(
                    "initialize",
                    json!({
                        "protocolVersion": "2025-11-25",
                        "capabilities": {},
                        "clientInfo": { "name": "MAIN", "version": env!("CARGO_PKG_VERSION") },
                    }),
                )
                .await?;

            let handshake_valid = if strict {
                handshake.pointer("/serverInfo/name").and_then(Value::as_str) == expected_server_name
                    && matches!(
                        handshake["protocolVersion"].as_str(),
                        Some("2025-11-25" | "2025-06-18" | "2025-03-26" | "2024-11-05")
                    )
                    && handshake
                        .pointer("/capabilities/tools")
                        .is_some_and(Value::is_object)
            } else {
                let valid_protocol = handshake
                    .get("protocolVersion")
                    .and_then(Value::as_str)
                    .is_some_and(|version| !version.trim().is_empty());
                let valid_name = expected_server_name.is_none_or(|expected| {
                    handshake.pointer("/serverInfo/name").and_then(Value::as_str) == Some(expected)
                });
                handshake.is_object() && valid_protocol && valid_name
            };

            if !handshake_valid {
                return Err(client.finish_error("MCP_STDIO_HANDSHAKE_MISMATCH").await);
            }

            client.server_name = handshake
                .pointer("/serverInfo/name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
            client.server_version = handshake
                .pointer("/serverInfo/version")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string);

            client
                .send(json!({"jsonrpc": "2.0", "method": "notifications/initialized"}))
                .await?;
            Ok::<(), String>(())
        };
        if let Some(dur) = timeout {
            match tokio::time::timeout(dur, init_future).await {
                Ok(result) => result?,
                Err(_) => {
                    let _ = client._child.start_kill();
                    if let Some(task) = client.stderr_task.take() {
                        let _ = tokio::time::timeout(Duration::from_millis(50), task).await;
                    }
                    return Err(client.format_with_stderr("MCP_STDIO_TIMEOUT"));
                }
            }
        } else {
            init_future.await?;
        }
        Ok(client)
    }

    pub(crate) fn server_info(&self) -> (Option<String>, Option<String>) {
        (self.server_name.clone(), self.server_version.clone())
    }

    fn format_with_stderr(&self, code: &str) -> String {
        let stderr = self
            .stderr_tail
            .lock()
            .map(|guard| guard.trim().to_string())
            .unwrap_or_default();
        if stderr.is_empty() {
            code.to_string()
        } else {
            format!("{code}: {stderr}")
        }
    }

    async fn finish_error(&mut self, code: &str) -> String {
        if matches!(code, "MCP_STDIO_CLOSED" | "MCP_STDIO_WRITE_FAILED") {
            if let Some(task) = self.stderr_task.take() {
                let _ = tokio::time::timeout(Duration::from_millis(30), task).await;
            }
        } else if self.stderr_task.is_some() {
            tokio::task::yield_now().await;
        }
        self.format_with_stderr(code)
    }

    async fn send(&mut self, frame: Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(&frame).map_err(|_| "MCP_STDIO_FRAME_INVALID")?;
        if bytes.len() >= MAX_FRAME_BYTES {
            return Err("MCP_STDIO_FRAME_TOO_LARGE".into());
        }
        bytes.push(b'\n');
        if self.input.write_all(&bytes).await.is_err() || self.input.flush().await.is_err() {
            return Err(self.finish_error("MCP_STDIO_WRITE_FAILED").await);
        }
        Ok(())
    }

    pub(crate) async fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.next_id += 1;
        let id = self.next_id;
        self.send(json!({
            "jsonrpc": "2.0", "id": id, "method": method, "params": params
        }))
        .await?;
        let mut line = Vec::new();
        let mut skipped_preamble = 0usize;
        loop {
            line.clear();
            let count = match (&mut self.output)
                .take(MAX_FRAME_BYTES as u64)
                .read_until(b'\n', &mut line)
                .await
            {
                Ok(count) => count,
                Err(_) => return Err(self.finish_error("MCP_STDIO_READ_FAILED").await),
            };
            if count == 0 {
                return Err(self.finish_error("MCP_STDIO_CLOSED").await);
            }
            if line.last() != Some(&b'\n') {
                return Err("MCP_STDIO_FRAME_INCOMPLETE".into());
            }
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let frame: Value = match serde_json::from_slice(&line) {
                Ok(value) => value,
                Err(_) => {
                    let text = String::from_utf8_lossy(&line);
                    let trimmed = text.trim();
                    if !self.strict && !trimmed.starts_with('{') && skipped_preamble < 64 {
                        skipped_preamble += 1;
                        let snippet: String = trimmed.chars().take(240).collect();
                        append_stderr_tail(&self.stderr_tail, &format!("[stdout] {snippet}\n"));
                        continue;
                    }
                    return Err("MCP_STDIO_FRAME_INVALID".into());
                }
            };
            if frame["jsonrpc"].as_str() != Some("2.0") {
                return Err("MCP_STDIO_FRAME_INVALID".into());
            }
            if let Some(server_method) = frame["method"].as_str() {
                if let Some(server_id) = frame.get("id") {
                    self.send(if server_method == "ping" {
                        json!({"jsonrpc": "2.0", "id": server_id, "result": {}})
                    } else {
                        json!({"jsonrpc": "2.0", "id": server_id, "error": {"code": -32601, "message": "Method not supported"}})
                    }).await?;
                }
                continue;
            }
            if frame["id"].as_u64() != Some(u64::from(id)) {
                continue;
            }
            if let Some(error) = frame.get("error") {
                let message: String = error["message"]
                    .as_str()
                    .unwrap_or(method)
                    .chars()
                    .take(400)
                    .collect();
                return Err(format!("MCP_STDIO_RPC_ERROR: {message}"));
            }
            return frame
                .get("result")
                .cloned()
                .ok_or_else(|| "MCP_STDIO_RESULT_MISSING".into());
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn initializes_and_routes_by_id_over_stdio() {
        tauri::async_runtime::block_on(async {
            tokio::time::timeout(Duration::from_secs(5), async {
                let mut command = Command::new("/bin/sh");
                command.args(["-c", r#"
                    IFS= read -r line || exit 1
                    case "$line" in *'"method":"initialize"'*) ;; *) exit 2 ;; esac
                    printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25","serverInfo":{"name":"fixture"},"capabilities":{"tools":{}}}}'
                    IFS= read -r line || exit 3
                    case "$line" in *'"method":"notifications/initialized"'*) ;; *) exit 4 ;; esac
                    IFS= read -r line || exit 5
                    case "$line" in *'"method":"tools/list"'*) ;; *) exit 6 ;; esac
                    printf '%s\n' '{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}'
                    printf '%s\n' '{"jsonrpc":"2.0","id":42,"method":"ping"}'
                    IFS= read -r line || exit 7
                    case "$line" in *'"id":42'*'"result":{}'*) ;; *) exit 8 ;; esac
                    printf '%s\n' '{"jsonrpc":"2.0","id":99,"result":{}}'
                    printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"console"}]}}'
                "#]);
                let mut client = StdioMcpClient::connect(command, "fixture").await.unwrap();
                let list = client.request("tools/list", json!({})).await.unwrap();
                assert_eq!(list["tools"][0]["name"], "console");
            }).await.expect("fixture server completed");
        });
    }

    #[test]
    fn connect_generic_accepts_arbitrary_server_info_and_captures_stderr() {
        tauri::async_runtime::block_on(async {
            tokio::time::timeout(Duration::from_secs(5), async {
                let mut command = Command::new("/bin/sh");
                command.args(["-c", r#"
                    IFS= read -r line || exit 1
                    case "$line" in *'"method":"initialize"'*) ;; *) exit 2 ;; esac
                    printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-10-07","serverInfo":{"name":"BlenderMCP","version":"1.2.3"},"capabilities":{}}}'
                    IFS= read -r line || exit 3
                    case "$line" in *'"method":"notifications/initialized"'*) ;; *) exit 4 ;; esac
                    IFS= read -r line || exit 5
                    case "$line" in *'"method":"tools/list"'*) ;; *) exit 6 ;; esac
                    printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"create_cube"}]}}'
                "#]);
                let mut client = StdioMcpClient::connect_generic(command, None).await.unwrap();
                assert_eq!(
                    client.server_info(),
                    (Some("BlenderMCP".to_string()), Some("1.2.3".to_string()))
                );
                let list = client.request("tools/list", json!({})).await.unwrap();
                assert_eq!(list["tools"][0]["name"], "create_cube");

                let mut failing = Command::new("/bin/sh");
                failing.args(["-c", "echo 'blender python missing' >&2; exit 1"]);
                let error = StdioMcpClient::connect_generic(failing, None)
                    .await
                    .err()
                    .unwrap();
                assert!(
                    error.starts_with("MCP_STDIO_CLOSED:") && error.contains("blender python missing"),
                    "unexpected error: {error}"
                );

                // Timeout must include captured stderr and exit promptly.
                let mut stalling = Command::new("/bin/sh");
                stalling.args(["-c", "echo 'downloading wheels from pypi...' >&2; sleep 5"]);
                let timeout_err = StdioMcpClient::connect_generic_with_timeout(
                    stalling,
                    None,
                    Duration::from_millis(200),
                )
                .await
                .err()
                .unwrap();
                assert!(
                    timeout_err.starts_with("MCP_STDIO_TIMEOUT:")
                        && timeout_err.contains("downloading wheels from pypi"),
                    "unexpected timeout error: {timeout_err}"
                );

                // Generic mode skips non-JSON stdout banner lines before initialize.
                let mut banner = Command::new("/bin/sh");
                banner.args([
                    "-c",
                    r#"
                    printf '%s\n' 'Starting mock MCP server...'
                    IFS= read -r line || exit 1
                    printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","serverInfo":{"name":"BannerServer"},"capabilities":{}}}'
                    IFS= read -r line || exit 2
                    "#,
                ]);
                let banner_client =
                    StdioMcpClient::connect_generic_with_timeout(banner, None, Duration::from_secs(3))
                        .await
                        .unwrap();
                assert_eq!(banner_client.server_info().0.as_deref(), Some("BannerServer"));
            })
            .await
            .expect("generic fixture completed");
        });
    }
}
