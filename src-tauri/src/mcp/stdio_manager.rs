use super::stdio::StdioMcpClient;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    ffi::OsString,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tokio::sync::Mutex as AsyncMutex;

const DIRECT_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const PACKAGE_RUNNER_CONNECT_TIMEOUT: Duration = Duration::from_secs(90);
const LIST_TOOLS_TIMEOUT: Duration = Duration::from_secs(20);
const CALL_TOOL_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_LIST_PAGES: usize = 8;
const MAX_LIST_TOOLS: usize = 512;

/// Configuration required to spawn and pool a local Stdio MCP server.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StdioMcpServerConfig {
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub cwd: Option<String>,
}

/// Response returned by `mcp_stdio_list_tools` and `mcp_stdio_test_server`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StdioMcpListResponse {
    pub server_name: Option<String>,
    pub server_version: Option<String>,
    pub tools: Vec<Value>,
}

/// Read-only executable probe result returned by `mcp_probe_executables`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StdioMcpProbeResult {
    pub executable: String,
    pub found: bool,
    pub resolved_path: Option<String>,
}

struct ManagedStdioServer {
    fingerprint: String,
    client: Option<StdioMcpClient>,
}

type StdioServerPool = HashMap<String, Arc<AsyncMutex<ManagedStdioServer>>>;

fn server_pool() -> &'static Mutex<StdioServerPool> {
    static POOL: OnceLock<Mutex<StdioServerPool>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

fn get_or_create_pool_entry(name: &str) -> Result<Arc<AsyncMutex<ManagedStdioServer>>, String> {
    let mut pool = server_pool()
        .lock()
        .map_err(|_| "MCP_STDIO_POOL_LOCKED: Failed to acquire Stdio MCP server pool lock.")?;
    Ok(pool
        .entry(name.to_string())
        .or_insert_with(|| {
            Arc::new(AsyncMutex::new(ManagedStdioServer {
                fingerprint: String::new(),
                client: None,
            }))
        })
        .clone())
}

fn validate_approval(approved: bool) -> Result<(), String> {
    if !approved {
        return Err(
            "MCP_STDIO_APPROVAL_REQUIRED: Explicit user approval is required to launch a local Stdio MCP server."
                .into(),
        );
    }
    Ok(())
}

fn validate_config(config: &StdioMcpServerConfig) -> Result<(String, Option<PathBuf>), String> {
    let trimmed_name = config.name.trim();
    if trimmed_name.is_empty() || config.name.chars().any(char::is_control) {
        return Err(
            "MCP_STDIO_INVALID_CONFIG: Server name is required and cannot contain control characters."
                .into(),
        );
    }
    let trimmed_command = config.command.trim();
    if trimmed_command.is_empty() || config.command.chars().any(char::is_control) {
        return Err(
            "MCP_STDIO_INVALID_CONFIG: Command is required and cannot contain control characters."
                .into(),
        );
    }
    if config.args.iter().any(|arg| arg.chars().any(char::is_control)) {
        return Err(
            "MCP_STDIO_INVALID_CONFIG: Command arguments cannot contain NUL or control characters."
                .into(),
        );
    }
    for (key, value) in &config.env {
        if key.trim().is_empty()
            || key.contains('=')
            || key.chars().any(char::is_control)
            || value.chars().any(char::is_control)
        {
            return Err(
                "MCP_STDIO_INVALID_CONFIG: Environment variables must have valid names and no control characters."
                    .into(),
            );
        }
    }
    let cwd = match config.cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            if raw.chars().any(char::is_control) {
                return Err(
                    "MCP_STDIO_INVALID_CWD: Working directory cannot contain control characters."
                        .into(),
                );
            }
            let path = PathBuf::from(raw);
            if !path.is_dir() {
                return Err(format!(
                    "MCP_STDIO_INVALID_CWD: Working directory does not exist or is not a directory: {raw}"
                ));
            }
            Some(path)
        }
        None => None,
    };
    Ok((trimmed_name.to_string(), cwd))
}

fn config_fingerprint(config: &StdioMcpServerConfig) -> String {
    let sorted_env: BTreeMap<&str, &str> = config
        .env
        .iter()
        .map(|(key, value)| (key.as_str(), value.as_str()))
        .collect();
    let normalized_cwd = config
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let payload = json!({
        "command": config.command.trim(),
        "args": &config.args,
        "env": sorted_env,
        "cwd": normalized_cwd,
    });
    let mut hasher = Sha256::new();
    hasher.update(serde_json::to_vec(&payload).unwrap_or_default());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

fn extra_bin_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    #[cfg(unix)]
    {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
    }
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        let home_dir = PathBuf::from(home);
        dirs.push(home_dir.join(".local").join("bin"));
        dirs.push(home_dir.join(".cargo").join("bin"));
        dirs.push(home_dir.join(".bun").join("bin"));
    }
    dirs
}

fn macos_app_binary_candidates(name: &str) -> Vec<PathBuf> {
    let relative = match name.to_ascii_lowercase().as_str() {
        "blender" => Some("Blender.app/Contents/MacOS/Blender"),
        "aseprite" => Some("Aseprite.app/Contents/MacOS/aseprite"),
        "tiled" => Some("Tiled.app/Contents/MacOS/Tiled"),
        "godot" => Some("Godot.app/Contents/MacOS/Godot"),
        _ => None,
    };
    let Some(relative) = relative else {
        return Vec::new();
    };
    let mut candidates = vec![PathBuf::from("/Applications").join(relative)];
    if let Some(home) = std::env::var_os("HOME") {
        candidates.push(PathBuf::from(home).join("Applications").join(relative));
    }
    candidates
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (metadata.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn resolve_executable(executable: &str) -> Option<PathBuf> {
    let trimmed = executable.trim();
    if trimmed.is_empty() || executable.chars().any(char::is_control) {
        return None;
    }
    if trimmed.contains('/') || trimmed.contains('\\') {
        let candidate = PathBuf::from(trimmed);
        return is_executable_file(&candidate).then_some(candidate);
    }

    let mut search_dirs = Vec::new();
    if let Some(path_var) = std::env::var_os("PATH") {
        search_dirs.extend(std::env::split_paths(&path_var));
    }
    search_dirs.extend(extra_bin_dirs());

    let mut seen = HashSet::new();
    for dir in search_dirs {
        if !seen.insert(dir.clone()) {
            continue;
        }
        let candidate = dir.join(trimmed);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
        #[cfg(windows)]
        if Path::new(trimmed).extension().is_none() {
            for ext in ["exe", "cmd", "bat"] {
                let with_ext = dir.join(format!("{trimmed}.{ext}"));
                if is_executable_file(&with_ext) {
                    return Some(with_ext);
                }
            }
        }
    }

    macos_app_binary_candidates(trimmed)
        .into_iter()
        .find(|candidate| is_executable_file(candidate))
}

fn augmented_path_env() -> Option<OsString> {
    let mut dirs = Vec::new();
    if let Some(existing) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&existing));
    }
    for dir in extra_bin_dirs() {
        if dir.is_dir() && !dirs.iter().any(|existing| existing == &dir) {
            dirs.push(dir);
        }
    }
    std::env::join_paths(dirs).ok()
}

fn command_stem_lower(executable: &str) -> String {
    Path::new(executable.trim())
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn is_package_runner_command(executable: &str) -> bool {
    matches!(
        command_stem_lower(executable).as_str(),
        "uvx" | "npx" | "bunx" | "pnpx" | "pipx" | "uv"
    )
}

fn connect_timeout_for_command(executable: &str) -> Duration {
    if is_package_runner_command(executable) {
        PACKAGE_RUNNER_CONNECT_TIMEOUT
    } else {
        DIRECT_CONNECT_TIMEOUT
    }
}

fn is_aseprite_mcp_config(config: &StdioMcpServerConfig) -> bool {
    config.name.trim().eq_ignore_ascii_case("aseprite-mcp")
        || config
            .args
            .iter()
            .any(|arg| arg.to_ascii_lowercase().contains("aseprite-mcp"))
}

fn build_command(config: &StdioMcpServerConfig, cwd: Option<&Path>) -> Command {
    let trimmed_command = config.command.trim();
    let executable = if trimmed_command.contains('/') || trimmed_command.contains('\\') {
        PathBuf::from(trimmed_command)
    } else {
        resolve_executable(trimmed_command).unwrap_or_else(|| PathBuf::from(trimmed_command))
    };

    let mut command = Command::new(executable);
    command.args(&config.args);
    if !config.env.contains_key("PATH") {
        if let Some(path_env) = augmented_path_env() {
            command.env("PATH", path_env);
        }
    }
    if !config.env.contains_key("PYTHONUNBUFFERED") {
        command.env("PYTHONUNBUFFERED", "1");
    }
    let stem = command_stem_lower(trimmed_command);
    if matches!(stem.as_str(), "uvx" | "uv") && !config.env.contains_key("UV_NO_PROGRESS") {
        command.env("UV_NO_PROGRESS", "1");
    }
    if is_aseprite_mcp_config(config) {
        // aseprite-mcp 0.6+ defaults to a shared loopback daemon/proxy that closes
        // immediately on non-TTY stdio pipes unless ASEPRITE_MCP_TOOL_PROFILE=cli.
        if !config.env.contains_key("ASEPRITE_MCP_TOOL_PROFILE") {
            command.env("ASEPRITE_MCP_TOOL_PROFILE", "cli");
        }
        let has_aseprite_path = config
            .env
            .get("ASEPRITE_PATH")
            .is_some_and(|v| !v.trim().is_empty());
        if !has_aseprite_path {
            if let Some(aseprite_bin) = resolve_executable("aseprite") {
                command.env("ASEPRITE_PATH", aseprite_bin);
            }
        }
    }
    command.envs(&config.env);
    if let Some(dir) = cwd {
        command.current_dir(dir);
    }
    command
}

async fn connect_client(
    config: &StdioMcpServerConfig,
    cwd: Option<&Path>,
) -> Result<StdioMcpClient, String> {
    let command = build_command(config, cwd);
    let label = config.name.trim();
    let timeout = connect_timeout_for_command(&config.command);
    match StdioMcpClient::connect_generic_with_timeout(command, None, timeout).await {
        Ok(client) => Ok(client),
        Err(err) if err.starts_with("MCP_STDIO_TIMEOUT") => {
            let detail = err
                .strip_prefix("MCP_STDIO_TIMEOUT:")
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let secs = timeout.as_secs();
            let runner_hint = if is_package_runner_command(&config.command) {
                " First-time package download or network delay may still be running."
            } else {
                ""
            };
            Err(match detail {
                Some(stderr_detail) => format!(
                    "MCP_STDIO_TIMEOUT: Timed out connecting to Stdio MCP server '{label}' after {secs}s ({stderr_detail}).{runner_hint}"
                ),
                None => format!(
                    "MCP_STDIO_TIMEOUT: Timed out connecting to Stdio MCP server '{label}' after {secs}s.{runner_hint}"
                ),
            })
        }
        Err(err) => Err(err),
    }
}

async fn list_tools_from_client(client: &mut StdioMcpClient) -> Result<StdioMcpListResponse, String> {
    let (server_name, server_version) = client.server_info();
    let tools: Vec<Value> = tokio::time::timeout(LIST_TOOLS_TIMEOUT, async {
        let mut tools = Vec::new();
        let mut params = json!({});
        for _ in 0..MAX_LIST_PAGES {
            let page = client.request("tools/list", params).await?;
            let items = page["tools"]
                .as_array()
                .ok_or("MCP_STDIO_LIST_INVALID: tools/list response missing 'tools' array.")?;
            if tools.len() + items.len() > MAX_LIST_TOOLS {
                return Err::<Vec<Value>, String>(
                    "MCP_STDIO_LIST_TOO_LARGE: Tool count exceeds maximum allowed limit."
                        .to_string(),
                );
            }
            tools.extend(items.iter().cloned());
            match page["nextCursor"].as_str() {
                Some(cursor) if !cursor.is_empty() => params = json!({ "cursor": cursor }),
                _ => return Ok(tools),
            }
        }
        Err("MCP_STDIO_LIST_TOO_LARGE: tools/list pagination exceeded maximum page limit.".into())
    })
    .await
    .map_err(|_| "MCP_STDIO_TIMEOUT: Timed out listing tools from Stdio MCP server.".to_string())??;

    Ok(StdioMcpListResponse {
        server_name,
        server_version,
        tools,
    })
}

async fn call_tool_on_client(
    client: &mut StdioMcpClient,
    tool_name: &str,
    arguments: Value,
) -> Result<Value, String> {
    tokio::time::timeout(
        CALL_TOOL_TIMEOUT,
        client.request(
            "tools/call",
            json!({
                "name": tool_name,
                "arguments": arguments,
            }),
        ),
    )
    .await
    .map_err(|_| {
        format!("MCP_STDIO_TIMEOUT: Timed out executing Stdio MCP tool '{tool_name}'.")
    })?
}

fn is_reconnectable_error(error: &str) -> bool {
    error.starts_with("MCP_STDIO_CLOSED") || error.starts_with("MCP_STDIO_WRITE_FAILED")
}

fn should_drop_client_on_error(error: &str) -> bool {
    is_reconnectable_error(error)
        || error.starts_with("MCP_STDIO_TIMEOUT")
        || error.starts_with("MCP_STDIO_READ_FAILED")
        || error.starts_with("MCP_STDIO_FRAME_")
        || error.starts_with("MCP_STDIO_RESULT_MISSING")
}

async fn ensure_pooled_client<'a>(
    entry: &'a mut ManagedStdioServer,
    config: &StdioMcpServerConfig,
    cwd: Option<&Path>,
    fingerprint: &str,
) -> Result<(&'a mut StdioMcpClient, bool), String> {
    let mut reused = true;
    if entry.fingerprint != fingerprint || entry.client.is_none() {
        entry.client = None;
        entry.fingerprint = fingerprint.to_string();
        reused = false;
        entry.client = Some(connect_client(config, cwd).await?);
    }
    let client = entry
        .client
        .as_mut()
        .ok_or_else(|| "MCP_STDIO_START_FAILED: Missing pooled Stdio MCP client.".to_string())?;
    Ok((client, reused))
}

/// Connect (or reuse a pooled connection) and list available tools for a local Stdio MCP server.
#[tauri::command]
pub(crate) async fn mcp_stdio_list_tools(
    config: StdioMcpServerConfig,
    approved: bool,
) -> Result<StdioMcpListResponse, String> {
    validate_approval(approved)?;
    let (name, cwd) = validate_config(&config)?;
    let fingerprint = config_fingerprint(&config);
    let entry_arc = get_or_create_pool_entry(&name)?;
    let mut entry = entry_arc.lock().await;

    let (client, reused) =
        ensure_pooled_client(&mut entry, &config, cwd.as_deref(), &fingerprint).await?;
    match list_tools_from_client(client).await {
        Ok(response) => Ok(response),
        Err(error) if reused && is_reconnectable_error(&error) => {
            entry.client = None;
            let client = connect_client(&config, cwd.as_deref()).await?;
            entry.client = Some(client);
            let client = entry.client.as_mut().ok_or_else(|| {
                "MCP_STDIO_START_FAILED: Missing reconnected Stdio MCP client.".to_string()
            })?;
            let retry = list_tools_from_client(client).await;
            if let Err(ref retry_err) = retry {
                if should_drop_client_on_error(retry_err) {
                    entry.client = None;
                }
            }
            retry
        }
        Err(error) => {
            if should_drop_client_on_error(&error) {
                entry.client = None;
            }
            Err(error)
        }
    }
}

/// Execute a tool once. A broken connection is replaced for the next request.
#[tauri::command]
pub(crate) async fn mcp_stdio_call_tool(
    config: StdioMcpServerConfig,
    approved: bool,
    tool_name: String,
    arguments: Value,
) -> Result<Value, String> {
    validate_approval(approved)?;
    let (name, cwd) = validate_config(&config)?;
    let trimmed_tool = tool_name.trim();
    if trimmed_tool.is_empty() || tool_name.chars().any(char::is_control) {
        return Err(
            "MCP_STDIO_INVALID_TOOL: Tool name is required and cannot contain control characters."
                .into(),
        );
    }
    let normalized_args = if arguments.is_null() {
        json!({})
    } else if arguments.is_object() {
        arguments
    } else {
        return Err("MCP_STDIO_INVALID_ARGUMENTS: Tool arguments must be a JSON object.".into());
    };

    let fingerprint = config_fingerprint(&config);
    let entry_arc = get_or_create_pool_entry(&name)?;
    let mut entry = entry_arc.lock().await;

    let (client, _) =
        ensure_pooled_client(&mut entry, &config, cwd.as_deref(), &fingerprint).await?;
    match call_tool_on_client(client, trimmed_tool, normalized_args).await {
        Err(error) if should_drop_client_on_error(&error) => {
            // A tool can change state before its response is lost.
            entry.client = None;
            Err(format!(
                "MCP_STDIO_CALL_UNCERTAIN: Stdio MCP tool '{trimmed_tool}' did not return a confirmed result. Check its effects before retrying. {error}"
            ))
        }
        result => result,
    }
}

/// Spawn a one-off fresh connection to test handshake and `tools/list` without touching the pool.
#[tauri::command]
pub(crate) async fn mcp_stdio_test_server(
    config: StdioMcpServerConfig,
    approved: bool,
) -> Result<StdioMcpListResponse, String> {
    validate_approval(approved)?;
    let (_, cwd) = validate_config(&config)?;
    let mut client = connect_client(&config, cwd.as_deref()).await?;
    list_tools_from_client(&mut client).await
}

/// Remove and drop a pooled Stdio MCP server child process by server name.
#[tauri::command]
pub(crate) async fn mcp_stdio_stop_server(name: String) -> Result<bool, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }
    let removed = {
        let mut pool = server_pool()
            .lock()
            .map_err(|_| "MCP_STDIO_POOL_LOCKED: Failed to acquire Stdio MCP server pool lock.")?;
        pool.remove(trimmed)
    };
    if let Some(entry_arc) = removed {
        if let Ok(mut entry) = entry_arc.try_lock() {
            entry.client = None;
        }
        Ok(true)
    } else {
        Ok(false)
    }
}

/// Read-only executable lookup across PATH, common bin dirs, and macOS app bundles.
#[tauri::command]
pub(crate) async fn mcp_probe_executables(
    executables: Vec<String>,
) -> Result<Vec<StdioMcpProbeResult>, String> {
    Ok(executables
        .into_iter()
        .map(|executable| {
            let resolved = resolve_executable(&executable)
                .map(|path| path.to_string_lossy().into_owned());
            StdioMcpProbeResult {
                executable,
                found: resolved.is_some(),
                resolved_path: resolved,
            }
        })
        .collect())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    fn mock_server_script(log_path: &Path, tag: &str) -> String {
        format!(
            r#"
            printf '%s:%s\n' "{tag}" "$$" >> "{log}"
            while IFS= read -r line; do
                case "$line" in
                    *'"method":"initialize"'*)
                        printf '%s\n' '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":"2025-11-25","serverInfo":{{"name":"MockToolServer","version":"0.4.0"}},"capabilities":{{"tools":{{}}}}}}}}'
                        ;;
                    *'"method":"notifications/initialized"'*)
                        ;;
                    *'"method":"tools/list"'*)
                        id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
                        printf '%s\n' "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"tools\":[{{\"name\":\"echo_{tag}\",\"description\":\"Echo {tag}\"}}]}}}}"
                        ;;
                    *'"method":"tools/call"'*)
                        id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
                        printf '%s\n' "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"content\":[{{\"type\":\"text\",\"text\":\"{tag}:$$\"}},{{\"type\":\"text\",\"text\":\"ok\"}}]}}}}"
                        ;;
                esac
            done
            "#,
            tag = tag,
            log = log_path.display()
        )
    }

    fn sh_config(name: &str, script: String, cwd: Option<String>) -> StdioMcpServerConfig {
        StdioMcpServerConfig {
            name: name.to_string(),
            command: "/bin/sh".to_string(),
            args: vec!["-c".to_string(), script],
            env: HashMap::new(),
            cwd,
        }
    }

    fn script_config(
        dir: &Path,
        file_name: &str,
        name: &str,
        script: String,
        cwd: Option<String>,
    ) -> StdioMcpServerConfig {
        let script_path = dir.join(file_name);
        fs::write(&script_path, script).unwrap();
        StdioMcpServerConfig {
            name: name.to_string(),
            command: "/bin/sh".to_string(),
            args: vec![script_path.to_string_lossy().into_owned()],
            env: HashMap::new(),
            cwd,
        }
    }

    #[test]
    fn rejects_unapproved_and_invalid_configs() {
        tauri::async_runtime::block_on(async {
            let cfg = sh_config("unapproved-test", "exit 0".into(), None);
            let err = mcp_stdio_list_tools(cfg.clone(), false).await.unwrap_err();
            assert!(err.starts_with("MCP_STDIO_APPROVAL_REQUIRED:"), "{err}");

            let err = mcp_stdio_call_tool(cfg.clone(), false, "t".into(), json!({}))
                .await
                .unwrap_err();
            assert!(err.starts_with("MCP_STDIO_APPROVAL_REQUIRED:"), "{err}");

            let err = mcp_stdio_test_server(cfg, false).await.unwrap_err();
            assert!(err.starts_with("MCP_STDIO_APPROVAL_REQUIRED:"), "{err}");

            let mut bad_cmd = sh_config("bad-cmd", "exit 0".into(), None);
            bad_cmd.command = "   ".into();
            assert!(mcp_stdio_list_tools(bad_cmd, true)
                .await
                .unwrap_err()
                .starts_with("MCP_STDIO_INVALID_CONFIG:"));

            for bad in ["a\0b", "a\nb"] {
                let bad_arg = StdioMcpServerConfig {
                    name: "bad-arg".into(),
                    command: "/bin/sh".into(),
                    args: vec![bad.into()],
                    env: HashMap::new(),
                    cwd: None,
                };
                assert!(mcp_stdio_list_tools(bad_arg, true)
                    .await
                    .unwrap_err()
                    .starts_with("MCP_STDIO_INVALID_CONFIG:"));
            }

            let mut bad_env_cfg = sh_config("bad-env", "exit 0".into(), None);
            bad_env_cfg.env.insert("BAD=KEY".into(), "1".into());
            assert!(mcp_stdio_list_tools(bad_env_cfg, true)
                .await
                .unwrap_err()
                .starts_with("MCP_STDIO_INVALID_CONFIG:"));

            let bad_cwd = sh_config(
                "bad-cwd",
                "exit 0".into(),
                Some("/nonexistent/path/for/main/stdio/test".into()),
            );
            assert!(mcp_stdio_list_tools(bad_cwd, true)
                .await
                .unwrap_err()
                .starts_with("MCP_STDIO_INVALID_CWD:"));
        });
    }

    #[test]
    fn lists_calls_reuses_restarts_and_stops_pooled_server() {
        tauri::async_runtime::block_on(async {
            let temp = tempfile::tempdir().unwrap();
            let log_path = temp.path().join("spawns.log");
            let server_name = "stdio-mgr-pool-lifecycle-test";
            let cfg_v1 = script_config(
                temp.path(),
                "mock_v1.sh",
                server_name,
                mock_server_script(&log_path, "v1"),
                Some(temp.path().to_string_lossy().into_owned()),
            );

            let listed = mcp_stdio_list_tools(cfg_v1.clone(), true).await.unwrap();
            assert_eq!(listed.server_name.as_deref(), Some("MockToolServer"));
            assert_eq!(listed.server_version.as_deref(), Some("0.4.0"));
            assert_eq!(listed.tools.len(), 1);
            assert_eq!(listed.tools[0]["name"], "echo_v1");

            // Pool reuse: calling a tool reuses the exact same spawned child PID.
            let call_res = mcp_stdio_call_tool(
                cfg_v1.clone(),
                true,
                "echo_v1".into(),
                json!({"x": 1}),
            )
            .await
            .unwrap();
            let first_pid_tag = call_res["content"][0]["text"].as_str().unwrap().to_string();
            assert!(first_pid_tag.starts_with("v1:"));

            let log_lines: Vec<String> = fs::read_to_string(&log_path)
                .unwrap()
                .lines()
                .map(str::to_string)
                .collect();
            assert_eq!(log_lines.len(), 1);

            // test_server runs a separate fresh spawn without altering the pooled server.
            let cfg_probe_only = script_config(
                temp.path(),
                "mock_probe.sh",
                server_name,
                mock_server_script(&log_path, "probe"),
                None,
            );
            let test_res = mcp_stdio_test_server(cfg_probe_only, true).await.unwrap();
            assert_eq!(test_res.tools[0]["name"], "echo_probe");

            let call_still_v1 = mcp_stdio_call_tool(
                cfg_v1.clone(),
                true,
                "echo_v1".into(),
                json!({}),
            )
            .await
            .unwrap();
            assert_eq!(
                call_still_v1["content"][0]["text"].as_str().unwrap(),
                first_pid_tag
            );

            // Config-change restart replaces the pooled process cleanly.
            let cfg_v2 = script_config(
                temp.path(),
                "mock_v2.sh",
                server_name,
                mock_server_script(&log_path, "v2"),
                Some(temp.path().to_string_lossy().into_owned()),
            );
            let call_v2 = mcp_stdio_call_tool(cfg_v2.clone(), true, "echo_v2".into(), json!({}))
                .await
                .unwrap();
            let second_pid_tag = call_v2["content"][0]["text"].as_str().unwrap().to_string();
            assert!(second_pid_tag.starts_with("v2:"));
            assert_ne!(first_pid_tag, second_pid_tag);

            // Stop server removes & drops pooled child.
            assert!(mcp_stdio_stop_server(server_name.into()).await.unwrap());
            assert!(!mcp_stdio_stop_server(server_name.into()).await.unwrap());

            let listed_again = mcp_stdio_list_tools(cfg_v2, true).await.unwrap();
            assert_eq!(listed_again.tools[0]["name"], "echo_v2");
            let total_spawns = fs::read_to_string(&log_path).unwrap().lines().count();
            assert_eq!(total_spawns, 4);

            assert!(mcp_stdio_stop_server(server_name.into()).await.unwrap());
        });
    }

    #[test]
    fn call_tool_does_not_replay_after_the_server_receives_it_and_closes() {
        tauri::async_runtime::block_on(async {
            let temp = tempfile::tempdir().unwrap();
            let mutations = temp.path().join("mutations.log");
            let script = format!(
                r#"
                while IFS= read -r line; do
                    case "$line" in
                        *'"method":"initialize"'*)
                            printf '%s\n' '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":"2025-11-25","serverInfo":{{"name":"FlakyServer"}},"capabilities":{{}}}}}}'
                            ;;
                        *'"method":"notifications/initialized"'*)
                            ;;
                        *'"method":"tools/call"'*)
                            if [ ! -f "{mutations}" ]; then
                                printf 'first call\n' >> "{mutations}"
                                exit 0
                            fi
                            printf 'next call\n' >> "{mutations}"
                            id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
                            printf '%s\n' "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"content\":[{{\"type\":\"text\",\"text\":\"recovered\"}}]}}}}"
                            ;;
                    esac
                done
                "#,
                mutations = mutations.display()
            );
            let server_name = "stdio-mgr-no-replay-test";
            let cfg = script_config(temp.path(), "flaky.sh", server_name, script, None);
            let error = mcp_stdio_call_tool(cfg.clone(), true, "run".into(), json!({}))
                .await
                .unwrap_err();
            assert!(error.starts_with("MCP_STDIO_CALL_UNCERTAIN:"), "{error}");
            assert_eq!(fs::read_to_string(&mutations).unwrap(), "first call\n");

            let res = mcp_stdio_call_tool(cfg, true, "run".into(), json!({}))
                .await
                .unwrap();
            assert_eq!(res["content"][0]["text"], "recovered");
            assert_eq!(
                fs::read_to_string(mutations).unwrap(),
                "first call\nnext call\n"
            );
            assert!(mcp_stdio_stop_server(server_name.into()).await.unwrap());
        });
    }

    #[test]
    fn probes_executables_without_executing() {
        tauri::async_runtime::block_on(async {
            let temp = tempfile::tempdir().unwrap();
            let exec_path = temp.path().join("mock-tool");
            let non_exec_path = temp.path().join("plain-file");
            fs::write(&exec_path, "#!/bin/sh\nexit 99\n").unwrap();
            fs::set_permissions(&exec_path, fs::Permissions::from_mode(0o755)).unwrap();
            fs::write(&non_exec_path, "not executable").unwrap();
            fs::set_permissions(&non_exec_path, fs::Permissions::from_mode(0o644)).unwrap();

            let results = mcp_probe_executables(vec![
                "sh".into(),
                exec_path.to_string_lossy().into_owned(),
                non_exec_path.to_string_lossy().into_owned(),
                "main_definitely_missing_executable_xyz".into(),
            ])
            .await
            .unwrap();

            assert_eq!(results.len(), 4);
            assert!(results[0].found);
            assert!(results[0].resolved_path.is_some());
            assert!(results[1].found);
            assert_eq!(
                results[1].resolved_path.as_deref(),
                Some(exec_path.to_string_lossy().as_ref())
            );
            assert!(!results[2].found);
            assert!(results[2].resolved_path.is_none());
            assert!(!results[3].found);
            assert!(results[3].resolved_path.is_none());
        });
    }

    #[test]
    fn launcher_timeouts_and_aseprite_env_defaults() {
        assert_eq!(
            connect_timeout_for_command("uvx"),
            Duration::from_secs(90)
        );
        assert_eq!(
            connect_timeout_for_command("/opt/homebrew/bin/npx"),
            Duration::from_secs(90)
        );
        assert_eq!(
            connect_timeout_for_command("/usr/local/bin/my-mcp"),
            Duration::from_secs(30)
        );

        let default_cfg = StdioMcpServerConfig {
            name: "aseprite-mcp".into(),
            command: "uvx".into(),
            args: vec!["aseprite-mcp".into()],
            env: HashMap::new(),
            cwd: None,
        };
        let cmd = build_command(&default_cfg, None);
        let envs: HashMap<String, Option<String>> = cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert_eq!(
            envs.get("ASEPRITE_MCP_TOOL_PROFILE").and_then(|v| v.as_deref()),
            Some("cli")
        );
        assert_eq!(
            envs.get("PYTHONUNBUFFERED").and_then(|v| v.as_deref()),
            Some("1")
        );
        assert_eq!(
            envs.get("UV_NO_PROGRESS").and_then(|v| v.as_deref()),
            Some("1")
        );

        // User override is preserved cleanly.
        let mut custom_env = HashMap::new();
        custom_env.insert("ASEPRITE_MCP_TOOL_PROFILE".into(), "all".into());
        let custom_cfg = StdioMcpServerConfig {
            name: "aseprite-mcp".into(),
            command: "uvx".into(),
            args: vec!["aseprite-mcp".into()],
            env: custom_env,
            cwd: None,
        };
        let custom_cmd = build_command(&custom_cfg, None);
        let custom_envs: HashMap<String, Option<String>> = custom_cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert_eq!(
            custom_envs
                .get("ASEPRITE_MCP_TOOL_PROFILE")
                .and_then(|v| v.as_deref()),
            Some("all")
        );
    }
}
