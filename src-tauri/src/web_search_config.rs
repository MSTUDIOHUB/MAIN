use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};
use url::Url;

#[cfg(target_os = "macos")]
const KEYCHAIN_SERVICE: &str = "com.mstudio.main.web-search";
#[cfg(target_os = "macos")]
const KEYCHAIN_ACCOUNT: &str = "api-credentials";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSecrets {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    brave_api_key: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchServiceMetadata {
    #[serde(default)]
    pub brave_configured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brave_binding_revision: Option<String>,
    #[serde(default)]
    pub searxng_base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub searxng_binding_revision: Option<String>,
    #[serde(default)]
    pub revision_counter: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedSearxngEndpoint {
    pub base_url: String,
    pub search_url_base: String,
    pub origin_scheme: String,
    pub origin_host: String,
    pub origin_port: u16,
    pub search_path: String,
    pub is_explicit_local: bool,
}

impl NormalizedSearxngEndpoint {
    pub fn scope_label(&self) -> &'static str {
        if self.is_explicit_local {
            "explicit_local"
        } else {
            "public_https"
        }
    }

    pub fn allows_search_url(&self, candidate: &Url) -> bool {
        let Ok(origin) = crate::network_guard::NetworkOrigin::from_url(candidate) else {
            return false;
        };
        origin.scheme == self.origin_scheme
            && origin.host == self.origin_host
            && origin.port == self.origin_port
            && candidate.path() == self.search_path
            && candidate.username().is_empty()
            && candidate.password().is_none()
            && candidate.fragment().is_none()
    }
}

pub fn normalize_searxng_base_url(raw: &str) -> Result<NormalizedSearxngEndpoint, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("SearXNG instance URL is required".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "SearXNG instance URL is invalid".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("SearXNG instance URL must use http or https".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("SearXNG instance URL must not contain embedded credentials".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("SearXNG instance URL must not contain a query string or fragment".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("SearXNG instance URL must include a host".to_string());
    }

    let is_explicit_local = crate::network_guard::is_explicit_local_network_url(parsed.as_str());
    if !is_explicit_local {
        if parsed.scheme() != "https" {
            return Err("Public SearXNG instances must use HTTPS".to_string());
        }
        crate::network_guard::validate_network_url(parsed.as_str())
            .map_err(|err| format!("NETWORK_GUARD_DENIED: {err}"))?;
    } else {
        // Re-validate against explicit local policy (still forbids metadata/link-local/unspecified).
        crate::network_guard::NetworkGrant::for_explicit_local_origin(parsed.as_str(), false)
            .map_err(|err| format!("NETWORK_GUARD_DENIED: {err}"))?;
    }

    let origin = crate::network_guard::NetworkOrigin::from_url(&parsed)
        .map_err(|err| format!("NETWORK_GUARD_DENIED: {err}"))?;
    let mut path = parsed.path().trim_end_matches('/').to_string();
    if path == "/" {
        path.clear();
    }
    let (base_path, search_path) = if path == "/search" || path.ends_with("/search") {
        let base = path.strip_suffix("/search").unwrap_or("").to_string();
        (base, path)
    } else {
        let search = format!("{path}/search");
        (path, search)
    };
    let origin_str = {
        let default_port = (origin.scheme == "http" && origin.port == 80)
            || (origin.scheme == "https" && origin.port == 443);
        let formatted_host = if origin.host.contains(':') && !origin.host.starts_with('[') {
            format!("[{}]", origin.host)
        } else {
            origin.host.clone()
        };
        if default_port {
            format!("{}://{}", origin.scheme, formatted_host)
        } else {
            format!("{}://{}:{}", origin.scheme, formatted_host, origin.port)
        }
    };
    let base_url = format!("{origin_str}{base_path}");
    let search_url_base = format!("{origin_str}{search_path}");

    Ok(NormalizedSearxngEndpoint {
        base_url,
        search_url_base,
        origin_scheme: origin.scheme,
        origin_host: origin.host,
        origin_port: origin.port,
        search_path,
        is_explicit_local,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchServiceConfigView {
    pub brave_configured: bool,
    pub brave_binding_revision: Option<String>,
    pub brave_storage_mode: String,
    pub searxng_configured: bool,
    pub searxng_base_url: String,
    pub searxng_binding_revision: Option<String>,
    pub searxng_scope: String,
    pub secure_storage_available: bool,
    pub loaded: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveWebSearchServiceConfigRequest {
    /// "keep" | "replace" | "clear"
    pub brave_action: String,
    #[serde(default)]
    pub brave_api_key: Option<String>,
    #[serde(default)]
    pub memory_only_brave: Option<bool>,
    /// "keep" | "replace" | "clear"
    pub searxng_action: String,
    #[serde(default)]
    pub searxng_base_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearWebSearchServiceConfigRequest {
    /// "brave" | "searxng" | "all"
    pub target: String,
}

pub trait SecretBackend: Send + Sync {
    fn mode(&self) -> &'static str;
    fn secure_storage_available(&self) -> bool;
    fn load_brave_key(&self, config_dir: &Path) -> Result<Option<String>, String>;
    fn save_brave_key(&self, config_dir: &Path, key: &str) -> Result<(), String>;
    fn clear_brave_key(&self, config_dir: &Path) -> Result<(), String>;
}

pub struct PlatformSecretBackend;

impl SecretBackend for PlatformSecretBackend {
    fn mode(&self) -> &'static str {
        #[cfg(target_os = "macos")]
        {
            "keychain"
        }
        #[cfg(target_os = "windows")]
        {
            "dpapi"
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            "restricted_file"
        }
    }

    fn secure_storage_available(&self) -> bool {
        cfg!(any(target_os = "macos", target_os = "windows"))
    }

    fn load_brave_key(&self, config_dir: &Path) -> Result<Option<String>, String> {
        #[cfg(target_os = "macos")]
        {
            let _ = config_dir;
            match security_framework::passwords::get_generic_password(
                KEYCHAIN_SERVICE,
                KEYCHAIN_ACCOUNT,
            ) {
                Ok(bytes) => {
                    let secrets: StoredSecrets = serde_json::from_slice(&bytes)
                        .map_err(|_| "Failed to read web search credentials from Keychain".to_string())?;
                    Ok(secrets.brave_api_key.filter(|k| !k.trim().is_empty()))
                }
                Err(err) if err.code() == -25300 => Ok(None),
                Err(_) => Err("Failed to read web search credentials from macOS Keychain".to_string()),
            }
        }
        #[cfg(target_os = "windows")]
        {
            let path = config_dir.join("secrets.dpapi");
            let Some(enc) = read_optional_file(&path)? else {
                return Ok(None);
            };
            let plain = dpapi_unprotect(&enc)?;
            let secrets: StoredSecrets = serde_json::from_slice(&plain)
                .map_err(|_| "Failed to decode web search credentials".to_string())?;
            Ok(secrets.brave_api_key.filter(|k| !k.trim().is_empty()))
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let path = config_dir.join("secrets.json");
            let Some(bytes) = read_optional_file(&path)? else {
                return Ok(None);
            };
            let secrets: StoredSecrets = serde_json::from_slice(&bytes)
                .map_err(|_| "Failed to decode web search credentials".to_string())?;
            Ok(secrets.brave_api_key.filter(|k| !k.trim().is_empty()))
        }
    }

    fn save_brave_key(&self, config_dir: &Path, key: &str) -> Result<(), String> {
        let payload = serde_json::to_vec(&StoredSecrets {
            brave_api_key: Some(key.to_string()),
        })
        .map_err(|_| "Failed to serialize web search credentials".to_string())?;
        #[cfg(target_os = "macos")]
        {
            let _ = config_dir;
            security_framework::passwords::set_generic_password(
                KEYCHAIN_SERVICE,
                KEYCHAIN_ACCOUNT,
                &payload,
            )
            .map_err(|_| "Failed to store Brave API key in macOS Keychain".to_string())
        }
        #[cfg(target_os = "windows")]
        {
            let path = config_dir.join("secrets.dpapi");
            let enc = dpapi_protect(&payload)?;
            write_atomic_private(&path, &enc)
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let path = config_dir.join("secrets.json");
            write_atomic_private(&path, &payload)
        }
    }

    fn clear_brave_key(&self, config_dir: &Path) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            let _ = config_dir;
            match security_framework::passwords::delete_generic_password(
                KEYCHAIN_SERVICE,
                KEYCHAIN_ACCOUNT,
            ) {
                Ok(()) => Ok(()),
                Err(err) if err.code() == -25300 => Ok(()),
                Err(_) => Err("Failed to remove Brave API key from macOS Keychain".to_string()),
            }
        }
        #[cfg(target_os = "windows")]
        {
            remove_if_exists(&config_dir.join("secrets.dpapi"))
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            remove_if_exists(&config_dir.join("secrets.json"))
        }
    }
}

#[cfg(target_os = "windows")]
fn dpapi_protect(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: plaintext.len() as u32,
        pbData: plaintext.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptProtectData(
            &input,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 {
        return Err("Windows DPAPI CryptProtectData failed".to_string());
    }
    let slice = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) };
    let protected = slice.to_vec();
    unsafe {
        LocalFree(output.pbData as _);
    }
    Ok(protected)
}

#[cfg(target_os = "windows")]
fn dpapi_unprotect(ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: ciphertext.len() as u32,
        pbData: ciphertext.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 {
        return Err("Windows DPAPI CryptUnprotectData failed".to_string());
    }
    let slice = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) };
    let plaintext = slice.to_vec();
    unsafe {
        LocalFree(output.pbData as _);
    }
    Ok(plaintext)
}

fn read_optional_file(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("Failed to read web search configuration file".to_string()),
    }
}

#[cfg(not(target_os = "macos"))]
fn remove_if_exists(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("Failed to remove web search credential file".to_string()),
    }
}

fn write_atomic_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Invalid web search configuration path".to_string())?;
    std::fs::create_dir_all(parent)
        .map_err(|_| "Failed to create web search configuration directory".to_string())?;
    let tmp = parent.join(format!(".tmp-{}-{}", std::process::id(), rand_hex(8)));
    let write_res = (|| -> Result<(), std::io::Error> {
        use std::io::Write;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err("Failed to write web search configuration".to_string());
    }
    std::fs::rename(&tmp, path).map_err(|_| {
        let _ = std::fs::remove_file(&tmp);
        "Failed to finalize web search configuration".to_string()
    })
}

fn rand_hex(byte_len: usize) -> String {
    let mut buf = vec![0u8; byte_len];
    rand::thread_rng().fill_bytes(&mut buf);
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn next_binding_revision(counter: &mut u64) -> String {
    *counter = counter.saturating_add(1);
    format!("wsrev-{}-{}", *counter, rand_hex(8))
}

fn service_config_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("web-search")
}

fn metadata_path(config_dir: &Path) -> PathBuf {
    config_dir.join("config.json")
}

fn load_metadata(config_dir: &Path) -> Result<WebSearchServiceMetadata, String> {
    let Some(bytes) = read_optional_file(&metadata_path(config_dir))? else {
        return Ok(WebSearchServiceMetadata::default());
    };
    serde_json::from_slice(&bytes)
        .map_err(|_| "Failed to parse web search service metadata".to_string())
}

fn save_metadata(config_dir: &Path, metadata: &WebSearchServiceMetadata) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(metadata)
        .map_err(|_| "Failed to serialize web search service metadata".to_string())?;
    write_atomic_private(&metadata_path(config_dir), &bytes)
}

#[derive(Default)]
struct ServiceInner {
    loaded: bool,
    metadata: WebSearchServiceMetadata,
    memory_only_brave_key: Option<String>,
    brave_storage_mode: Option<&'static str>,
}

#[derive(Default)]
pub struct WebSearchServiceManager {
    inner: Mutex<ServiceInner>,
}

impl WebSearchServiceManager {
    fn ensure_loaded(
        &self,
        config_dir: &Path,
        backend: &dyn SecretBackend,
    ) -> Result<std::sync::MutexGuard<'_, ServiceInner>, String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "Web search configuration lock poisoned".to_string())?;
        if !inner.loaded {
            let metadata = load_metadata(config_dir)?;
            let persisted_has_key = if metadata.brave_configured {
                backend.load_brave_key(config_dir)?.is_some()
            } else {
                false
            };
            inner.metadata = metadata;
            if persisted_has_key {
                inner.brave_storage_mode = Some(backend.mode());
            } else if inner.memory_only_brave_key.is_some() {
                inner.brave_storage_mode = Some("memory_only");
            } else {
                inner.brave_storage_mode = None;
            }
            inner.loaded = true;
        }
        Ok(inner)
    }

    fn build_view(inner: &ServiceInner, backend: &dyn SecretBackend) -> WebSearchServiceConfigView {
        let brave_configured = inner.memory_only_brave_key.is_some()
            || (inner.metadata.brave_configured && inner.metadata.brave_binding_revision.is_some());
        let searxng_parsed = if inner.metadata.searxng_base_url.is_empty() {
            None
        } else {
            normalize_searxng_base_url(&inner.metadata.searxng_base_url).ok()
        };
        let searxng_configured = searxng_parsed.is_some()
            && inner.metadata.searxng_binding_revision.is_some();
        WebSearchServiceConfigView {
            brave_configured,
            brave_binding_revision: if brave_configured {
                inner.metadata.brave_binding_revision.clone()
            } else {
                None
            },
            brave_storage_mode: if brave_configured {
                inner.brave_storage_mode.unwrap_or(backend.mode()).to_string()
            } else {
                "none".to_string()
            },
            searxng_configured,
            searxng_base_url: searxng_parsed
                .as_ref()
                .map(|ep| ep.base_url.clone())
                .unwrap_or_default(),
            searxng_binding_revision: if searxng_configured {
                inner.metadata.searxng_binding_revision.clone()
            } else {
                None
            },
            searxng_scope: searxng_parsed
                .as_ref()
                .map(|ep| ep.scope_label())
                .unwrap_or("none")
                .to_string(),
            secure_storage_available: backend.secure_storage_available(),
            loaded: true,
        }
    }

    pub fn get_view_with_backend(
        &self,
        config_dir: &Path,
        backend: &dyn SecretBackend,
    ) -> Result<WebSearchServiceConfigView, String> {
        let inner = self.ensure_loaded(config_dir, backend)?;
        Ok(Self::build_view(&inner, backend))
    }

    pub fn save_with_backend(
        &self,
        config_dir: &Path,
        backend: &dyn SecretBackend,
        req: SaveWebSearchServiceConfigRequest,
    ) -> Result<WebSearchServiceConfigView, String> {
        let mut inner = self.ensure_loaded(config_dir, backend)?;
        let mut next_meta = inner.metadata.clone();
        let mut next_mem_brave = inner.memory_only_brave_key.clone();
        let mut next_brave_mode = inner.brave_storage_mode;
        let mut persist_meta = false;

        // Validate all inputs before mutating secret storage or metadata.
        enum ValidatedBraveOp {
            Keep,
            ReplaceMemoryOnly(String),
            ReplacePersisted(String),
            Clear,
        }
        enum ValidatedSearxngOp {
            Keep,
            Replace(NormalizedSearxngEndpoint),
            Clear,
        }

        let brave_op = match req.brave_action.as_str() {
            "keep" => ValidatedBraveOp::Keep,
            "replace" => {
                let raw_key = req.brave_api_key.as_deref().unwrap_or("").trim();
                if raw_key.is_empty() {
                    return Err("Brave API key cannot be empty".to_string());
                }
                if raw_key.contains('\n') || raw_key.contains('\r') {
                    return Err("Brave API key contains invalid characters".to_string());
                }
                if req.memory_only_brave == Some(true) {
                    ValidatedBraveOp::ReplaceMemoryOnly(raw_key.to_string())
                } else {
                    ValidatedBraveOp::ReplacePersisted(raw_key.to_string())
                }
            }
            "clear" => ValidatedBraveOp::Clear,
            _ => return Err("Unsupported braveAction".to_string()),
        };

        let searxng_op = match req.searxng_action.as_str() {
            "keep" => ValidatedSearxngOp::Keep,
            "replace" => {
                let raw_url = req.searxng_base_url.as_deref().unwrap_or("");
                let normalized = normalize_searxng_base_url(raw_url)?;
                ValidatedSearxngOp::Replace(normalized)
            }
            "clear" => ValidatedSearxngOp::Clear,
            _ => return Err("Unsupported searxngAction".to_string()),
        };

        match brave_op {
            ValidatedBraveOp::Keep => {}
            ValidatedBraveOp::ReplaceMemoryOnly(raw_key) => {
                // Revoke persisted credential if switching to memory-only.
                let _ = backend.clear_brave_key(config_dir);
                next_mem_brave = Some(raw_key);
                next_meta.brave_configured = false;
                next_meta.brave_binding_revision = Some(next_binding_revision(&mut next_meta.revision_counter));
                next_brave_mode = Some("memory_only");
                persist_meta = true;
            }
            ValidatedBraveOp::ReplacePersisted(raw_key) => {
                backend.save_brave_key(config_dir, &raw_key)?;
                next_mem_brave = None;
                next_meta.brave_configured = true;
                next_meta.brave_binding_revision = Some(next_binding_revision(&mut next_meta.revision_counter));
                next_brave_mode = Some(backend.mode());
                persist_meta = true;
            }
            ValidatedBraveOp::Clear => {
                backend.clear_brave_key(config_dir)?;
                next_mem_brave = None;
                next_meta.brave_configured = false;
                next_meta.brave_binding_revision = None;
                let _ = next_binding_revision(&mut next_meta.revision_counter);
                next_brave_mode = None;
                persist_meta = true;
            }
        }

        match searxng_op {
            ValidatedSearxngOp::Keep => {}
            ValidatedSearxngOp::Replace(normalized) => {
                next_meta.searxng_base_url = normalized.base_url;
                next_meta.searxng_binding_revision = Some(next_binding_revision(&mut next_meta.revision_counter));
                persist_meta = true;
            }
            ValidatedSearxngOp::Clear => {
                next_meta.searxng_base_url.clear();
                next_meta.searxng_binding_revision = None;
                let _ = next_binding_revision(&mut next_meta.revision_counter);
                persist_meta = true;
            }
        }

        if persist_meta {
            let mut disk_meta = next_meta.clone();
            if next_mem_brave.is_some() {
                // Memory-only key binding is never written as a configured persisted key.
                disk_meta.brave_configured = false;
                disk_meta.brave_binding_revision = None;
            }
            save_metadata(config_dir, &disk_meta)?;
        }

        inner.metadata = next_meta;
        inner.memory_only_brave_key = next_mem_brave;
        inner.brave_storage_mode = next_brave_mode;
        Ok(Self::build_view(&inner, backend))
    }

    pub fn clear_with_backend(
        &self,
        config_dir: &Path,
        backend: &dyn SecretBackend,
        target: &str,
    ) -> Result<WebSearchServiceConfigView, String> {
        let (brave_action, searxng_action) = match target {
            "brave" => ("clear", "keep"),
            "searxng" => ("keep", "clear"),
            "all" => ("clear", "clear"),
            _ => return Err("Unsupported clear target".to_string()),
        };
        self.save_with_backend(
            config_dir,
            backend,
            SaveWebSearchServiceConfigRequest {
                brave_action: brave_action.to_string(),
                brave_api_key: None,
                memory_only_brave: None,
                searxng_action: searxng_action.to_string(),
                searxng_base_url: None,
            },
        )
    }

    pub fn resolve_brave_credentials_with_backend(
        &self,
        config_dir: &Path,
        backend: &dyn SecretBackend,
        expected_revision: &str,
    ) -> Result<String, (String, String)> {
        let inner = self
            .ensure_loaded(config_dir, backend)
            .map_err(|_| ("provider_unavailable".to_string(), "Failed to load Brave configuration".to_string()))?;
        let current_rev = inner.metadata.brave_binding_revision.as_deref();
        let has_key = inner.memory_only_brave_key.is_some() || inner.metadata.brave_configured;
        if !has_key || current_rev.is_none() {
            return Err(("missing_key".to_string(), "Brave API key is not configured".to_string()));
        }
        if current_rev != Some(expected_revision) {
            return Err((
                "configuration_changed".to_string(),
                "Brave API key configuration changed; re-select Brave Search to continue".to_string(),
            ));
        }
        if let Some(mem_key) = inner.memory_only_brave_key.as_ref() {
            return Ok(mem_key.clone());
        }
        backend
            .load_brave_key(config_dir)
            .map_err(|_| ("provider_unavailable".to_string(), "Failed to read Brave API key".to_string()))?
            .ok_or_else(|| ("missing_key".to_string(), "Brave API key is not configured".to_string()))
    }

    pub fn resolve_searxng_endpoint_with_backend(
        &self,
        config_dir: &Path,
        backend: &dyn SecretBackend,
        expected_revision: &str,
    ) -> Result<NormalizedSearxngEndpoint, (String, String)> {
        let inner = self
            .ensure_loaded(config_dir, backend)
            .map_err(|_| ("provider_unavailable".to_string(), "Failed to load SearXNG configuration".to_string()))?;
        let current_rev = inner.metadata.searxng_binding_revision.as_deref();
        if inner.metadata.searxng_base_url.trim().is_empty() || current_rev.is_none() {
            return Err(("missing_endpoint".to_string(), "SearXNG instance URL is not configured".to_string()));
        }
        if current_rev != Some(expected_revision) {
            return Err((
                "configuration_changed".to_string(),
                "SearXNG instance configuration changed; re-select SearXNG to continue".to_string(),
            ));
        }
        normalize_searxng_base_url(&inner.metadata.searxng_base_url)
            .map_err(|msg| ("invalid_policy".to_string(), msg))
    }

    pub fn resolve_saved_brave_key_for_test(
        &self,
        config_dir: &Path,
        backend: &dyn SecretBackend,
    ) -> Result<String, (String, String)> {
        let inner = self
            .ensure_loaded(config_dir, backend)
            .map_err(|_| ("provider_unavailable".to_string(), "Failed to load Brave configuration".to_string()))?;
        if let Some(mem_key) = inner.memory_only_brave_key.as_ref() {
            return Ok(mem_key.clone());
        }
        if !inner.metadata.brave_configured {
            return Err(("missing_key".to_string(), "Brave API key is not configured".to_string()));
        }
        backend
            .load_brave_key(config_dir)
            .map_err(|_| ("provider_unavailable".to_string(), "Failed to read Brave API key".to_string()))?
            .ok_or_else(|| ("missing_key".to_string(), "Brave API key is not configured".to_string()))
    }

    pub fn resolve_saved_searxng_for_test(
        &self,
        config_dir: &Path,
        backend: &dyn SecretBackend,
    ) -> Result<NormalizedSearxngEndpoint, (String, String)> {
        let inner = self
            .ensure_loaded(config_dir, backend)
            .map_err(|_| ("provider_unavailable".to_string(), "Failed to load SearXNG configuration".to_string()))?;
        if inner.metadata.searxng_base_url.trim().is_empty() {
            return Err(("missing_endpoint".to_string(), "SearXNG instance URL is not configured".to_string()));
        }
        normalize_searxng_base_url(&inner.metadata.searxng_base_url)
            .map_err(|msg| ("invalid_policy".to_string(), msg))
    }
}

pub fn app_config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|_| "Failed to resolve application data directory".to_string())?;
    Ok(service_config_dir(&root))
}

#[tauri::command]
pub fn get_web_search_service_config(
    app: AppHandle,
    manager: State<'_, WebSearchServiceManager>,
) -> Result<WebSearchServiceConfigView, String> {
    let dir = app_config_dir(&app)?;
    manager.get_view_with_backend(&dir, &PlatformSecretBackend)
}

#[tauri::command]
pub fn save_web_search_service_config(
    app: AppHandle,
    manager: State<'_, WebSearchServiceManager>,
    request: SaveWebSearchServiceConfigRequest,
) -> Result<WebSearchServiceConfigView, String> {
    let dir = app_config_dir(&app)?;
    manager.save_with_backend(&dir, &PlatformSecretBackend, request)
}

#[tauri::command]
pub fn clear_web_search_service_config(
    app: AppHandle,
    manager: State<'_, WebSearchServiceManager>,
    request: ClearWebSearchServiceConfigRequest,
) -> Result<WebSearchServiceConfigView, String> {
    let dir = app_config_dir(&app)?;
    manager.clear_with_backend(&dir, &PlatformSecretBackend, &request.target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    struct FakeSecretBackend {
        key: Mutex<Option<String>>,
        fail_save: Mutex<bool>,
    }

    impl SecretBackend for FakeSecretBackend {
        fn mode(&self) -> &'static str {
            "keychain"
        }
        fn secure_storage_available(&self) -> bool {
            true
        }
        fn load_brave_key(&self, _config_dir: &Path) -> Result<Option<String>, String> {
            Ok(self.key.lock().unwrap().clone())
        }
        fn save_brave_key(&self, _config_dir: &Path, key: &str) -> Result<(), String> {
            if *self.fail_save.lock().unwrap() {
                return Err("Keychain unavailable".to_string());
            }
            *self.key.lock().unwrap() = Some(key.to_string());
            Ok(())
        }
        fn clear_brave_key(&self, _config_dir: &Path) -> Result<(), String> {
            *self.key.lock().unwrap() = None;
            Ok(())
        }
    }

    #[test]
    fn normalizes_searxng_subpaths_and_rejects_unsafe_urls() {
        let local = normalize_searxng_base_url("http://127.0.0.1:8888/searx/").unwrap();
        assert_eq!(local.base_url, "http://127.0.0.1:8888/searx");
        assert_eq!(local.search_url_base, "http://127.0.0.1:8888/searx/search");
        assert!(local.is_explicit_local);
        assert!(local.allows_search_url(&Url::parse("http://127.0.0.1:8888/searx/search?q=hi&format=json").unwrap()));
        assert!(!local.allows_search_url(&Url::parse("http://127.0.0.1:9999/searx/search?q=hi&format=json").unwrap()));
        assert!(!local.allows_search_url(&Url::parse("http://127.0.0.1:8888/other/search?q=hi").unwrap()));

        let already = normalize_searxng_base_url("https://search.example.org/sub/search/").unwrap();
        assert_eq!(already.search_url_base, "https://search.example.org/sub/search");
        assert!(!already.is_explicit_local);

        for bad in [
            "http://search.example.org/searx",
            "https://user:pass@search.example.org",
            "https://search.example.org?token=abc",
            "https://search.example.org#frag",
            "http://169.254.169.254/latest/meta-data",
            "ftp://127.0.0.1:8888",
        ] {
            assert!(normalize_searxng_base_url(bad).is_err(), "expected reject for {bad}");
        }
    }

    #[test]
    fn save_failure_preserves_old_revision_and_clear_never_reuses_revoked_revision() {
        let dir = tempfile::tempdir().unwrap();
        let backend = FakeSecretBackend::default();
        let mgr = WebSearchServiceManager::default();

        let v1 = mgr
            .save_with_backend(
                dir.path(),
                &backend,
                SaveWebSearchServiceConfigRequest {
                    brave_action: "replace".into(),
                    brave_api_key: Some("SENTINEL_KEY_ONE".into()),
                    memory_only_brave: Some(false),
                    searxng_action: "replace".into(),
                    searxng_base_url: Some("http://127.0.0.1:8888/searx".into()),
                },
            )
            .unwrap();
        assert!(v1.brave_configured);
        assert!(v1.searxng_configured);
        let rev1 = v1.brave_binding_revision.clone().unwrap();
        assert!(!serde_json::to_string(&v1).unwrap().contains("SENTINEL_KEY_ONE"));
        assert!(!std::fs::read_to_string(metadata_path(dir.path()))
            .unwrap()
            .contains("SENTINEL_KEY_ONE"));

        // Failed replace keeps old revision and key intact
        *backend.fail_save.lock().unwrap() = true;
        assert!(mgr
            .save_with_backend(
                dir.path(),
                &backend,
                SaveWebSearchServiceConfigRequest {
                    brave_action: "replace".into(),
                    brave_api_key: Some("SENTINEL_KEY_TWO".into()),
                    memory_only_brave: Some(false),
                    searxng_action: "keep".into(),
                    searxng_base_url: None,
                },
            )
            .is_err());
        assert_eq!(
            mgr.resolve_brave_credentials_with_backend(dir.path(), &backend, &rev1)
                .unwrap(),
            "SENTINEL_KEY_ONE"
        );

        // Clear then simulate restart + re-add -> revision must be different
        *backend.fail_save.lock().unwrap() = false;
        let cleared = mgr
            .clear_with_backend(dir.path(), &backend, "brave")
            .unwrap();
        assert!(!cleared.brave_configured);
        assert!(cleared.brave_binding_revision.is_none());

        let mgr_restarted = WebSearchServiceManager::default();
        let v2 = mgr_restarted
            .save_with_backend(
                dir.path(),
                &backend,
                SaveWebSearchServiceConfigRequest {
                    brave_action: "replace".into(),
                    brave_api_key: Some("SENTINEL_KEY_THREE".into()),
                    memory_only_brave: Some(false),
                    searxng_action: "keep".into(),
                    searxng_base_url: None,
                },
            )
            .unwrap();
        let rev2 = v2.brave_binding_revision.unwrap();
        assert_ne!(rev1, rev2);
        let err = mgr_restarted
            .resolve_brave_credentials_with_backend(dir.path(), &backend, &rev1)
            .unwrap_err();
        assert_eq!(err.0, "configuration_changed");
    }

    #[test]
    fn memory_only_brave_is_never_persisted_across_restart() {
        let dir = tempfile::tempdir().unwrap();
        let backend = FakeSecretBackend::default();
        let mgr = WebSearchServiceManager::default();
        let view = mgr
            .save_with_backend(
                dir.path(),
                &backend,
                SaveWebSearchServiceConfigRequest {
                    brave_action: "replace".into(),
                    brave_api_key: Some("MEMORY_ONLY_KEY".into()),
                    memory_only_brave: Some(true),
                    searxng_action: "keep".into(),
                    searxng_base_url: None,
                },
            )
            .unwrap();
        assert_eq!(view.brave_storage_mode, "memory_only");
        assert!(backend.load_brave_key(dir.path()).unwrap().is_none());

        let restarted = WebSearchServiceManager::default();
        let after = restarted.get_view_with_backend(dir.path(), &backend).unwrap();
        assert!(!after.brave_configured);
        assert!(after.brave_binding_revision.is_none());
    }

    #[test]
    fn invalid_searxng_url_never_mutates_existing_brave_secret_or_revision() {
        let dir = tempfile::tempdir().unwrap();
        let backend = FakeSecretBackend::default();
        let mgr = WebSearchServiceManager::default();

        let initial = mgr
            .save_with_backend(
                dir.path(),
                &backend,
                SaveWebSearchServiceConfigRequest {
                    brave_action: "replace".into(),
                    brave_api_key: Some("INITIAL_BRAVE_KEY".into()),
                    memory_only_brave: Some(false),
                    searxng_action: "keep".into(),
                    searxng_base_url: None,
                },
            )
            .unwrap();
        let initial_rev = initial.brave_binding_revision.unwrap();

        let err = mgr.save_with_backend(
            dir.path(),
            &backend,
            SaveWebSearchServiceConfigRequest {
                brave_action: "replace".into(),
                brave_api_key: Some("NEW_BRAVE_KEY_SHOULD_NOT_SAVE".into()),
                memory_only_brave: Some(false),
                searxng_action: "replace".into(),
                searxng_base_url: Some("http://public.example.com/searx".into()),
            },
        );
        assert!(err.is_err());
        assert_eq!(
            mgr.resolve_brave_credentials_with_backend(dir.path(), &backend, &initial_rev)
                .unwrap(),
            "INITIAL_BRAVE_KEY"
        );
        assert_eq!(
            backend.load_brave_key(dir.path()).unwrap().as_deref(),
            Some("INITIAL_BRAVE_KEY")
        );
    }
}
