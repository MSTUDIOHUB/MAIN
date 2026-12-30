use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use futures_util::{SinkExt, StreamExt};
use hkdf::Hkdf;
use qrcode::{render::svg, QrCode};
use rand::{rngs::OsRng, Rng, RngCore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, watch};
use tokio_rustls::rustls::{self, pki_types::ServerName, ClientConfig, RootCertStore};
use tokio_rustls::TlsConnector;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};
use url::Url;
use zeroize::Zeroize;

use crate::network_guard::{
    is_explicit_local_network_url, is_explicit_local_websocket_url, AuthorizedNetworkTarget,
    NetworkGrant,
};
use crate::terminal_credentials;

#[path = "remote_lan_assets.rs"]
mod lan_assets;
use lan_assets::lan_asset;
#[path = "remote_lan.rs"]
pub(crate) mod lan;
#[path = "remote_lan_server.rs"]
mod lan_server;

#[path = "remote_deploy.rs"]
pub(crate) mod deploy;
#[path = "remote_probe.rs"]
pub(crate) mod remote_probe;

pub const REMOTE_PROTOCOL_VERSION: u32 = 1;
pub const REMOTE_MAX_FRAME_BYTES: usize = 128 * 1024;
pub const REMOTE_PAIRING_TTL_MS: u64 = 5 * 60 * 1000;
#[cfg(target_os = "macos")]
const KEYCHAIN_ACCOUNT: &str = "secrets-v1";
const MAX_AUDIT_BYTES: u64 = 2 * 1024 * 1024;
const PING_INTERVAL_SECS: u64 = 25;
const RELAY_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(12);
const PAIRING_REGISTRATION_TIMEOUT: Duration = Duration::from_secs(10);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn random_b64url(len: usize) -> String {
    let mut buf = vec![0u8; len];
    OsRng.fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

fn random_id(prefix: &str, bytes: usize) -> String {
    format!("{prefix}_{}", random_b64url(bytes))
}

fn default_true() -> bool {
    true
}

fn default_room_epoch() -> u64 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePushConfig {
    #[serde(default = "default_true")]
    pub web_push_enabled: bool,
    #[serde(default)]
    pub bark_enabled: bool,
    #[serde(default)]
    pub ntfy_enabled: bool,
    #[serde(default)]
    pub include_tool_name: bool,
}

impl Default for RemotePushConfig {
    fn default() -> Self {
        Self {
            web_push_enabled: true,
            bark_enabled: false,
            ntfy_enabled: false,
            include_tool_name: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairedPhoneMeta {
    pub phone_id: String,
    pub name: String,
    pub platform: String,
    pub paired_at: u64,
    #[serde(default)]
    pub last_seen_at: Option<u64>,
    #[serde(default)]
    pub revoked: bool,
    // Older hosts never received relay receipts. Replay their tombstones once.
    #[serde(default)]
    pub revocation_confirmed: bool,
    #[serde(default)]
    pub relay_url: String,
    #[serde(default)]
    pub lan_direct: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedRemoteState {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    relay_url: String,
    #[serde(default)]
    room_id: String,
    #[serde(default = "default_room_epoch")]
    room_epoch: u64,
    #[serde(default = "default_true")]
    minimize_to_tray: bool,
    #[serde(default = "default_true")]
    keep_awake: bool,
    #[serde(default)]
    push: RemotePushConfig,
    #[serde(default)]
    paired_phones: Vec<PairedPhoneMeta>,
}

impl Default for PersistedRemoteState {
    fn default() -> Self {
        Self {
            enabled: false,
            relay_url: String::new(),
            room_id: String::new(),
            room_epoch: 1,
            minimize_to_tray: true,
            keep_awake: true,
            push: RemotePushConfig::default(),
            paired_phones: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RelayCredentials {
    desktop_token: String,
    invite_code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_deployment: Option<deploy::Pending>,
}

impl Drop for RelayCredentials {
    fn drop(&mut self) {
        self.desktop_token.zeroize();
        self.invite_code.zeroize();
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteSecrets {
    // Unscoped fields are read only when migrating a pre-workbench installation.
    #[serde(default, skip_serializing)]
    desktop_token: String,
    #[serde(default, skip_serializing)]
    invite_code: String,
    #[serde(default)]
    relays: HashMap<String, RelayCredentials>,
    phone_keys: HashMap<String, String>,
    phone_auth_tokens: HashMap<String, String>,
    bark_url: String,
    ntfy_url: String,
    ntfy_token: String,
    #[serde(default)]
    pub(super) cloudflare_api_token: String,
}

impl RemoteSecrets {
    // Called on load before accepting any changes to the active origin. The
    // stored address determines which server owns the legacy credentials.
    fn migrate_relay(&mut self, origin: &str) -> bool {
        if origin.is_empty() || self.relays.contains_key(origin) {
            return false;
        }
        let existing = std::mem::take(&mut self.desktop_token);
        self.relays.insert(
            origin.to_owned(),
            RelayCredentials {
                desktop_token: if existing.trim().is_empty() {
                    random_b64url(32)
                } else {
                    existing
                },
                invite_code: std::mem::take(&mut self.invite_code),
                pending_deployment: None,
            },
        );
        true
    }

    fn configure_relay(
        &mut self,
        origin: &str,
        invite: Option<&str>,
        clear: bool,
    ) -> Result<bool, String> {
        if origin.is_empty() {
            if invite.is_some_and(|value| !value.trim().is_empty()) {
                return Err("请先填写中继地址，再保存邀请码。".into());
            }
            return Ok(false);
        }
        let mut changed = false;
        let credentials = self.relays.entry(origin.to_owned()).or_insert_with(|| {
            changed = true;
            RelayCredentials {
                desktop_token: random_b64url(32),
                invite_code: String::new(),
                pending_deployment: None,
            }
        });
        let replacement = if clear {
            Some("")
        } else {
            invite.map(str::trim).filter(|s| !s.is_empty())
        };
        if let Some(value) = replacement {
            if credentials.invite_code != value {
                credentials.invite_code.zeroize();
                credentials.invite_code = value.to_owned();
                credentials.pending_deployment = None;
                changed = true;
            }
        }
        Ok(changed)
    }
}

impl Drop for RemoteSecrets {
    fn drop(&mut self) {
        self.desktop_token.zeroize();
        self.invite_code.zeroize();
        for value in self.phone_keys.values_mut() {
            value.zeroize();
        }
        self.phone_keys.clear();
        for value in self.phone_auth_tokens.values_mut() {
            value.zeroize();
        }
        self.phone_auth_tokens.clear();
        self.bark_url.zeroize();
        self.ntfy_url.zeroize();
        self.ntfy_token.zeroize();
        self.cloudflare_api_token.zeroize();
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStateView {
    pub lan: Option<lan::LanView>,
    pub enabled: bool,
    pub relay_url: String,
    pub room_id: String,
    pub room_epoch: u64,
    pub connection_status: String,
    pub status_message: String,
    pub pairing_registered: bool,
    pub pairing_error: Option<String>,
    pub online_phone_ids: Vec<String>,
    pub missing_pairing_key_ids: Vec<String>,
    pub minimize_to_tray: bool,
    pub keep_awake: bool,
    pub push: RemotePushConfig,
    pub paired_phones: Vec<PairedPhoneMeta>,
    pub credential_storage_mode: String,
    pub keychain_access_required: bool,
    pub relay_resume_pending: bool,
    pub has_invite_code: bool,
    pub has_bark_url: bool,
    pub has_ntfy_url: bool,
    pub has_ntfy_token: bool,
    pub has_cloudflare_api_token: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteUpdateConfigInput {
    pub enabled: Option<bool>,
    pub relay_url: Option<String>,
    pub invite_code: Option<String>,
    pub clear_invite_code: Option<bool>,
    pub minimize_to_tray: Option<bool>,
    pub keep_awake: Option<bool>,
    pub push: Option<RemotePushConfig>,
    pub bark_url: Option<String>,
    pub clear_bark_url: Option<bool>,
    pub ntfy_url: Option<String>,
    pub clear_ntfy_url: Option<bool>,
    pub ntfy_token: Option<String>,
    pub clear_ntfy_token: Option<bool>,
    pub clear_cloudflare_api_token: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePairingResult {
    pub svg: String,
    pub pairing_url: String,
    pub expires_at: u64,
    pub room_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAuditEntry {
    pub ts: u64,
    pub event: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phone_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phone_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CipherFrame {
    #[serde(rename = "type")]
    pub frame_type: String,
    pub v: u32,
    pub room_id: String,
    pub from_role: String,
    pub phone_id: String,
    pub dir: String,
    pub seq: u64,
    pub epoch: u64,
    pub nonce_b64: String,
    pub ciphertext_b64: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairRequestPlain {
    pairing_token: String,
    phone_name: Option<String>,
    platform: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PairResponsePlain {
    phone_id: String,
    phone_key_b64: String,
    phone_auth_token: String,
    room_id: String,
    room_epoch: u64,
    relay_protocol_version: u32,
}

type PairingReceipt = Result<(), &'static str>;

struct ActivePairing {
    pairing_token: String,
    pairing_key: [u8; 32],
    expires_at: u64,
    registered: bool,
    receipt: Option<oneshot::Sender<PairingReceipt>>,
}

impl ActivePairing {
    fn ready(&self) -> bool {
        self.registered && self.expires_at > now_ms()
    }

    fn registration(&self) -> String {
        json!({
            "type": "register_pairing_token",
            "tokenHash": sha256_hex(&self.pairing_token),
            "expiresAt": self.expires_at,
        })
        .to_string()
    }
}

impl Drop for ActivePairing {
    fn drop(&mut self) {
        self.pairing_token.zeroize();
        self.pairing_key.zeroize();
    }
}

struct PhoneSeqState {
    outbound_prefix: [u8; 4],
    outbound_seq: u64,
    last_inbound_seq: u64,
}

impl PhoneSeqState {
    fn new() -> Self {
        let mut prefix = [0u8; 4];
        OsRng.fill_bytes(&mut prefix);
        Self {
            outbound_prefix: prefix,
            outbound_seq: now_ms().saturating_mul(100),
            last_inbound_seq: 0,
        }
    }

    fn next_outbound(&mut self) -> ([u8; 4], u64) {
        self.outbound_seq = self
            .outbound_seq
            .saturating_add(1)
            .max(now_ms().saturating_mul(100));
        (self.outbound_prefix, self.outbound_seq)
    }
}

// region: E2EE 密码学核心

pub fn build_cipher_aad(
    v: u32,
    room_id: &str,
    from_role: &str,
    phone_id: &str,
    dir: &str,
    seq: u64,
    epoch: u64,
) -> String {
    format!("v{v}|{room_id}|{from_role}|{phone_id}|{dir}|{seq}|{epoch}")
}

pub fn build_hkdf_info(dir: &str, pairing: bool) -> String {
    if pairing {
        format!("main-remote-v1:pair:{dir}")
    } else {
        format!("main-remote-v1:{dir}")
    }
}

pub fn derive_aes256_key(
    secret: &[u8],
    room_id: &str,
    dir: &str,
    pairing: bool,
) -> Result<[u8; 32], String> {
    if secret.len() != 32 {
        return Err("secret must be 32 bytes".to_string());
    }
    let hk = Hkdf::<Sha256>::new(Some(room_id.as_bytes()), secret);
    let mut okm = [0u8; 32];
    hk.expand(build_hkdf_info(dir, pairing).as_bytes(), &mut okm)
        .map_err(|_| "HKDF expansion failed".to_string())?;
    Ok(okm)
}

pub fn build_nonce(prefix: [u8; 4], seq: u64) -> [u8; 12] {
    let mut nonce = [0u8; 12];
    nonce[..4].copy_from_slice(&prefix);
    nonce[4..].copy_from_slice(&seq.to_be_bytes());
    nonce
}

#[allow(clippy::too_many_arguments)]
pub fn encrypt_cipher_frame(
    secret: &[u8; 32],
    room_id: &str,
    from_role: &str,
    phone_id: &str,
    dir: &str,
    seq: u64,
    epoch: u64,
    nonce_prefix: [u8; 4],
    pairing: bool,
    plaintext: &[u8],
) -> Result<CipherFrame, String> {
    let mut key_bytes = derive_aes256_key(secret, room_id, dir, pairing)?;
    let cipher =
        Aes256Gcm::new_from_slice(&key_bytes).map_err(|_| "Invalid AES-256-GCM key".to_string())?;
    key_bytes.zeroize();

    let nonce_bytes = build_nonce(nonce_prefix, seq);
    let aad = build_cipher_aad(
        REMOTE_PROTOCOL_VERSION,
        room_id,
        from_role,
        phone_id,
        dir,
        seq,
        epoch,
    );
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: plaintext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "Encryption failed".to_string())?;

    Ok(CipherFrame {
        frame_type: "cipher".to_string(),
        v: REMOTE_PROTOCOL_VERSION,
        room_id: room_id.to_string(),
        from_role: from_role.to_string(),
        phone_id: phone_id.to_string(),
        dir: dir.to_string(),
        seq,
        epoch,
        nonce_b64: URL_SAFE_NO_PAD.encode(nonce_bytes),
        ciphertext_b64: URL_SAFE_NO_PAD.encode(ciphertext),
    })
}

pub fn decrypt_cipher_frame(
    secret: &[u8; 32],
    expected_room_id: &str,
    expected_from_role: &str,
    expected_phone_id: &str,
    expected_dir: &str,
    min_seq_exclusive: u64,
    pairing: bool,
    frame: &CipherFrame,
) -> Result<Vec<u8>, String> {
    if frame.v != REMOTE_PROTOCOL_VERSION {
        return Err("protocol_version_mismatch".to_string());
    }
    if frame.room_id != expected_room_id
        || frame.from_role != expected_from_role
        || frame.phone_id != expected_phone_id
        || frame.dir != expected_dir
    {
        return Err("cipher_header_mismatch".to_string());
    }
    if frame.seq <= min_seq_exclusive {
        return Err("replay_or_out_of_order".to_string());
    }

    let nonce_bytes = URL_SAFE_NO_PAD
        .decode(&frame.nonce_b64)
        .map_err(|_| "invalid_nonce_encoding".to_string())?;
    if nonce_bytes.len() != 12 {
        return Err("invalid_nonce_length".to_string());
    }
    let ciphertext = URL_SAFE_NO_PAD
        .decode(&frame.ciphertext_b64)
        .map_err(|_| "invalid_ciphertext_encoding".to_string())?;

    let mut key_bytes = derive_aes256_key(secret, expected_room_id, expected_dir, pairing)?;
    let cipher =
        Aes256Gcm::new_from_slice(&key_bytes).map_err(|_| "Invalid AES-256-GCM key".to_string())?;
    key_bytes.zeroize();

    let aad = build_cipher_aad(
        frame.v,
        &frame.room_id,
        &frame.from_role,
        &frame.phone_id,
        &frame.dir,
        frame.seq,
        frame.epoch,
    );
    cipher
        .decrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &ciphertext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "decryption_failed".to_string())
}

// endregion

// region: 凭证安全存储与脱敏审计日志

fn remote_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {e}"))?
        .join("remote-control");
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建远程控制目录: {e}"))?;
    Ok(dir)
}

fn state_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(remote_dir(app)?.join("state.json"))
}

fn audit_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(remote_dir(app)?.join("audit.jsonl"))
}

fn set_owner_only_permissions(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(path) {
            let mut perm = meta.permissions();
            perm.set_mode(0o600);
            let _ = fs::set_permissions(path, perm);
        }
    }
    let _ = path;
}

fn write_atomic_private(path: &Path, content: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "invalid target path".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    let tmp = parent.join(format!(
        ".{}.tmp-{}",
        path.file_name().and_then(|s| s.to_str()).unwrap_or("file"),
        random_b64url(8)
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|e| format!("创建临时文件失败: {e}"))?;
    file.write_all(content)
        .map_err(|e| format!("写入临时文件失败: {e}"))?;
    file.sync_all()
        .map_err(|e| format!("刷盘临时文件失败: {e}"))?;
    set_owner_only_permissions(&tmp);
    fs::rename(&tmp, path).map_err(|e| format!("替换目标文件失败: {e}"))?;
    set_owner_only_permissions(path);
    Ok(())
}

fn read_optional_file(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("读取远程控制配置失败: {err}")),
    }
}

fn load_persisted_state(app: &AppHandle) -> Result<PersistedRemoteState, String> {
    let Some(bytes) = read_optional_file(&state_file_path(app)?)? else {
        return Ok(PersistedRemoteState::default());
    };
    serde_json::from_slice(&bytes).map_err(|_| "远程控制配置读取失败，已保留原文件".to_string())
}

fn save_persisted_state(app: &AppHandle, state: &PersistedRemoteState) -> Result<(), String> {
    let path = state_file_path(app)?;
    let bytes = serde_json::to_vec_pretty(state).map_err(|e| format!("序列化远程状态失败: {e}"))?;
    write_atomic_private(&path, &bytes)
}

pub fn credential_storage_mode() -> &'static str {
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

#[cfg(target_os = "macos")]
fn keychain_service(identifier: &str) -> String {
    // Match the app data directory. A preview with an empty phone list must
    // never prune the production app's paired devices.
    format!("{identifier}.remote-control")
}

#[cfg(target_os = "macos")]
fn load_secrets(app: &AppHandle) -> Result<RemoteSecrets, String> {
    let service = keychain_service(&app.config().identifier);
    match security_framework::passwords::get_generic_password(&service, KEYCHAIN_ACCOUNT) {
        Ok(bytes) => decode_secrets(&bytes),
        Err(err) if err.code() == -25300 => Ok(RemoteSecrets::default()), // errSecItemNotFound
        Err(err) => Err(format!("读取 macOS Keychain 失败: {err}")),
    }
}

#[cfg(target_os = "macos")]
fn load_secrets_silently(app: &AppHandle) -> Result<RemoteSecrets, String> {
    use security_framework::os::macos::keychain::SecKeychain;

    // The login keychain uses legacy ACLs. Scope the interaction guard to
    // this one synchronous read, preserving an already noninteractive caller.
    let _guard = if SecKeychain::user_interaction_allowed().map_err(|e| e.to_string())? {
        Some(SecKeychain::disable_user_interaction().map_err(|e| e.to_string())?)
    } else {
        None
    };
    load_secrets(app)
}

#[cfg(target_os = "macos")]
fn save_secrets(app: &AppHandle, secrets: &RemoteSecrets) -> Result<(), String> {
    let payload = serde_json::to_vec(secrets).map_err(|e| format!("序列化远程密钥失败: {e}"))?;
    security_framework::passwords::set_generic_password(
        &keychain_service(&app.config().identifier),
        KEYCHAIN_ACCOUNT,
        &payload,
    )
    .map_err(|e| format!("写入 macOS Keychain 失败: {e}"))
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

#[cfg(target_os = "windows")]
fn load_secrets(app: &AppHandle) -> Result<RemoteSecrets, String> {
    let Some(enc) = read_optional_file(&remote_dir(app)?.join("secrets.dpapi"))? else {
        return Ok(RemoteSecrets::default());
    };
    decode_secrets(&dpapi_unprotect(&enc)?)
}

#[cfg(target_os = "windows")]
fn save_secrets(app: &AppHandle, secrets: &RemoteSecrets) -> Result<(), String> {
    let path = remote_dir(app)?.join("secrets.dpapi");
    let plain = serde_json::to_vec(secrets).map_err(|e| format!("序列化远程密钥失败: {e}"))?;
    let enc = dpapi_protect(&plain)?;
    write_atomic_private(&path, &enc)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn load_secrets(app: &AppHandle) -> Result<RemoteSecrets, String> {
    let Some(bytes) = read_optional_file(&remote_dir(app)?.join("secrets.json"))? else {
        return Ok(RemoteSecrets::default());
    };
    decode_secrets(&bytes)
}

fn decode_secrets(bytes: &[u8]) -> Result<RemoteSecrets, String> {
    serde_json::from_slice(bytes).map_err(|_| "远程控制凭据读取失败，已保留原记录".to_string())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn save_secrets(app: &AppHandle, secrets: &RemoteSecrets) -> Result<(), String> {
    let path = remote_dir(app)?.join("secrets.json");
    let bytes = serde_json::to_vec(secrets).map_err(|e| format!("序列化远程密钥失败: {e}"))?;
    write_atomic_private(&path, &bytes)
}

pub fn redact_audit_text(input: &str) -> String {
    let stripped_hash = if let Some(idx) = input.find('#') {
        format!("{}#[REDACTED]", &input[..idx])
    } else {
        input.to_string()
    };
    let redacted = terminal_credentials::redact(&stripped_hash).into_owned();
    let mut out = redacted;
    for marker in [
        "pairingToken=",
        "phoneKey=",
        "desktopToken=",
        "inviteCode=",
        "pk=",
        "&t=",
    ] {
        if let Some(pos) = out.find(marker) {
            out.truncate(pos + marker.len());
            out.push_str("[REDACTED]");
        }
    }
    if out.len() > 240 {
        let mut end = 240;
        while !out.is_char_boundary(end) {
            end -= 1;
        }
        out.truncate(end);
    }
    out
}

fn append_audit_entry(app: &AppHandle, mut entry: RemoteAuditEntry) {
    entry.reason = entry.reason.map(|r| redact_audit_text(&r));
    entry.action = entry.action.map(|a| redact_audit_text(&a));
    entry.phone_name = entry.phone_name.map(|n| redact_audit_text(&n));
    let Ok(path) = audit_file_path(app) else {
        return;
    };
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() >= MAX_AUDIT_BYTES {
            let backup = path.with_extension("jsonl.1");
            let _ = fs::rename(&path, backup);
        }
    }
    let Ok(mut line) = serde_json::to_string(&entry) else {
        return;
    };
    line.push('\n');
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = file.write_all(line.as_bytes());
        set_owner_only_permissions(&path);
    }
}

// endregion

// region: 原生防休眠

struct KeepAwakeGuard {
    #[cfg(target_os = "macos")]
    assertion_id: Option<u32>,
    #[cfg(target_os = "windows")]
    active: bool,
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    active: bool,
}

impl Default for KeepAwakeGuard {
    fn default() -> Self {
        Self {
            #[cfg(target_os = "macos")]
            assertion_id: None,
            #[cfg(target_os = "windows")]
            active: false,
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            active: false,
        }
    }
}

#[cfg(target_os = "macos")]
mod macos_power {
    use std::ffi::c_void;
    use std::os::raw::c_char;

    type CFStringRef = *const c_void;
    type CFAllocatorRef = *const c_void;
    type IOPMAssertionID = u32;
    type IOPMAssertionLevel = u32;
    type IOReturn = i32;

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_IOPM_ASSERTION_LEVEL_ON: IOPMAssertionLevel = 255;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithCString(
            alloc: CFAllocatorRef,
            c_str: *const c_char,
            encoding: u32,
        ) -> CFStringRef;
        fn CFRelease(cf: *const c_void);
    }

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOPMAssertionCreateWithName(
            assertion_type: CFStringRef,
            assertion_level: IOPMAssertionLevel,
            assertion_name: CFStringRef,
            assertion_id: *mut IOPMAssertionID,
        ) -> IOReturn;
        fn IOPMAssertionRelease(assertion_id: IOPMAssertionID) -> IOReturn;
    }

    pub fn acquire() -> Option<u32> {
        let typ = std::ffi::CString::new("PreventUserIdleSystemSleep").ok()?;
        let name = std::ffi::CString::new("MAIN Remote Control Active").ok()?;
        unsafe {
            let cf_type = CFStringCreateWithCString(
                std::ptr::null(),
                typ.as_ptr(),
                K_CF_STRING_ENCODING_UTF8,
            );
            let cf_name = CFStringCreateWithCString(
                std::ptr::null(),
                name.as_ptr(),
                K_CF_STRING_ENCODING_UTF8,
            );
            if cf_type.is_null() || cf_name.is_null() {
                if !cf_type.is_null() {
                    CFRelease(cf_type);
                }
                if !cf_name.is_null() {
                    CFRelease(cf_name);
                }
                return None;
            }
            let mut id: IOPMAssertionID = 0;
            let ret =
                IOPMAssertionCreateWithName(cf_type, K_IOPM_ASSERTION_LEVEL_ON, cf_name, &mut id);
            CFRelease(cf_type);
            CFRelease(cf_name);
            if ret == 0 {
                Some(id)
            } else {
                None
            }
        }
    }

    pub fn release(id: u32) {
        unsafe {
            let _ = IOPMAssertionRelease(id);
        }
    }
}

impl KeepAwakeGuard {
    fn set(&mut self, enable: bool) {
        #[cfg(target_os = "macos")]
        {
            if enable && self.assertion_id.is_none() {
                self.assertion_id = macos_power::acquire();
            } else if !enable {
                if let Some(id) = self.assertion_id.take() {
                    macos_power::release(id);
                }
            }
        }
        #[cfg(target_os = "windows")]
        {
            use windows_sys::Win32::System::Power::{
                SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED,
            };
            if enable && !self.active {
                unsafe {
                    SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
                }
                self.active = true;
            } else if !enable && self.active {
                unsafe {
                    SetThreadExecutionState(ES_CONTINUOUS);
                }
                self.active = false;
            }
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            self.active = enable;
        }
    }
}

impl Drop for KeepAwakeGuard {
    fn drop(&mut self) {
        self.set(false);
    }
}

// endregion

// region: 网络校验与 WSS 连接

fn build_ws_url(relay_url: &str, room_id: &str) -> Result<(String, bool), String> {
    let parsed = Url::parse(relay_url.trim())
        .map_err(|e| format!("NETWORK_GUARD_DENIED: invalid relay URL: {e}"))?;
    let ws_scheme = match parsed.scheme() {
        "https" => "wss",
        "http" => "ws",
        "wss" => "wss",
        "ws" => "ws",
        other => {
            return Err(format!(
                "NETWORK_GUARD_DENIED: unsupported relay scheme: {other}"
            ));
        }
    };
    let mut ws_url = parsed.clone();
    ws_url
        .set_scheme(ws_scheme)
        .map_err(|_| "NETWORK_GUARD_DENIED: failed to convert relay scheme".to_string())?;
    ws_url.set_path("/ws");
    ws_url.set_fragment(None);
    ws_url
        .query_pairs_mut()
        .clear()
        .append_pair("roomId", room_id)
        .append_pair("role", "desktop");
    let raw = ws_url.to_string();
    let is_local = is_explicit_local_websocket_url(&raw);
    let grant = if is_local {
        NetworkGrant::for_explicit_local_websocket_origin(&raw, false)
    } else {
        NetworkGrant::for_user_configured_public_websocket_origin(&raw, false)
    }
    .map_err(|e| format!("NETWORK_GUARD_DENIED: {e}"))?;
    let _ = grant
        .authorize_websocket_url(&raw)
        .map_err(|e| format!("NETWORK_GUARD_DENIED: {e}"))?;
    Ok((raw, is_local))
}

fn validate_relay_http_url(relay_url: &str) -> Result<String, String> {
    let trimmed = relay_url.trim();
    let parsed =
        Url::parse(trimmed).map_err(|e| format!("NETWORK_GUARD_DENIED: invalid relay URL: {e}"))?;
    if !matches!(parsed.scheme(), "https" | "http") {
        return Err(
            "NETWORK_GUARD_DENIED: relay URL must start with https:// or http://".to_string(),
        );
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("中继地址不能包含用户名或密码，请只填写可信服务的地址。".into());
    }
    let origin = format!(
        "{}://{}{}",
        parsed.scheme(),
        parsed
            .host_str()
            .ok_or("NETWORK_GUARD_DENIED: missing host")?,
        parsed.port().map(|p| format!(":{p}")).unwrap_or_default()
    );
    // Reuse WS guard to forbid plaintext http:// on non-local public hosts.
    let _ = build_ws_url(&origin, "validation_room_1234")?;
    Ok(origin)
}

fn validate_push_endpoint_url(raw: &str) -> Result<AuthorizedNetworkTarget, String> {
    let grant = if is_explicit_local_network_url(raw) {
        NetworkGrant::for_explicit_local_origin(raw, false)
    } else {
        NetworkGrant::for_user_configured_public_origin(raw, false)
    }
    .map_err(|e| format!("NETWORK_GUARD_DENIED: {e}"))?;
    grant
        .authorize_url(raw)
        .map_err(|e| format!("NETWORK_GUARD_DENIED: {e}"))
}

async fn resolve_and_validate_addrs(
    target: &AuthorizedNetworkTarget,
) -> Result<(String, Vec<SocketAddr>), String> {
    let host = target
        .url
        .host_str()
        .ok_or_else(|| "NETWORK_GUARD_DENIED: missing host".to_string())?
        .to_string();
    let port = target
        .url
        .port_or_known_default()
        .ok_or_else(|| "NETWORK_GUARD_DENIED: missing port".to_string())?;
    let lookup_host = host.clone();
    let addrs = tokio::task::spawn_blocking(move || {
        (lookup_host.as_str(), port)
            .to_socket_addrs()
            .map(|it| it.collect::<Vec<_>>())
            .map_err(|e| format!("DNS resolution failed: {e}"))
    })
    .await
    .map_err(|e| format!("DNS task failed: {e}"))??;
    let ips: Vec<_> = addrs.iter().map(|a| a.ip()).collect();
    target
        .validate_resolved_addresses(&ips)
        .map_err(|e| format!("NETWORK_GUARD_DENIED: {e}"))?;
    Ok((host, addrs))
}

fn install_rustls_provider() {
    static INIT: OnceLock<()> = OnceLock::new();
    INIT.get_or_init(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

enum RelayStream {
    Plain(TcpStream),
    Tls(Box<tokio_rustls::client::TlsStream<TcpStream>>),
}

impl tokio::io::AsyncRead for RelayStream {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => std::pin::Pin::new(s).poll_read(cx, buf),
            Self::Tls(s) => std::pin::Pin::new(s.as_mut()).poll_read(cx, buf),
        }
    }
}

impl tokio::io::AsyncWrite for RelayStream {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        match self.get_mut() {
            Self::Plain(s) => std::pin::Pin::new(s).poll_write(cx, buf),
            Self::Tls(s) => std::pin::Pin::new(s.as_mut()).poll_write(cx, buf),
        }
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => std::pin::Pin::new(s).poll_flush(cx),
            Self::Tls(s) => std::pin::Pin::new(s.as_mut()).poll_flush(cx),
        }
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => std::pin::Pin::new(s).poll_shutdown(cx),
            Self::Tls(s) => std::pin::Pin::new(s.as_mut()).poll_shutdown(cx),
        }
    }
}

fn relay_http_error(status: u16) -> String {
    let action = match status {
        404 => "找不到 /ws。请核对中继域名，并确认该地址已部署 MAIN 中继及 /ws 路由。",
        401 | 403 => "服务器拒绝了 WebSocket 升级。请管理员检查 /ws 的访问策略或代理拦截。",
        200 => "服务器返回了普通网页。请检查 /ws 是否路由到 MAIN 中继并支持 WebSocket 升级。",
        300..=399 => "地址发生跳转。请填写最终的 HTTPS 中继地址，避免登录或跳转页面。",
        429 => "连接过于频繁，请稍后重试。",
        500..=599 => "中继服务异常。请管理员检查 Worker 日志和 RemoteRoom 绑定，再重试。",
        _ => "请核对中继服务器地址及 /ws 路由，并确认服务支持 WebSocket。",
    };
    format!("WebSocket 握手失败（HTTP {status}）。{action}")
}

// These are the only server-provided error codes displayed or logged. The
// arbitrary response text could contain an echoed credential or URL.
fn relay_error_message(code: &str) -> &'static str {
    match code {
        "registration_closed" => {
            "registration_closed：中继未开放注册，请联系管理员配置邀请码或开放注册。"
        }
        "invalid_invite_code" => "invalid_invite_code：请填写或更新此中继的邀请码，再重新连接。",
        "room_owner_mismatch" => {
            "room_owner_mismatch：电脑凭据与中继房间不匹配，请核对中继地址和本机凭据存储。"
        }
        "invalid_credentials" => "invalid_credentials：电脑凭据不可用，请核对本机凭据存储。",
        "protocol_mismatch" => "protocol_mismatch：协议版本不匹配，请更新 MAIN 和中继服务。",
        "rate_limited" => "rate_limited：连接过于频繁，请稍后重试。",
        "frame_too_large" => "frame_too_large：消息超过中继限制，请更新 MAIN 和中继服务。",
        _ => "中继返回异常，请检查中继地址、服务版本和服务器运行日志。",
    }
}

async fn connect_pinned_websocket(
    relay_url: &str,
    room_id: &str,
) -> Result<tokio_tungstenite::WebSocketStream<RelayStream>, String> {
    install_rustls_provider();
    let (ws_raw, is_local) = build_ws_url(relay_url, room_id)?;
    let grant = if is_local {
        NetworkGrant::for_explicit_local_websocket_origin(&ws_raw, false)
    } else {
        NetworkGrant::for_user_configured_public_websocket_origin(&ws_raw, false)
    }
    .map_err(|e| format!("NETWORK_GUARD_DENIED: {e}"))?;
    let target = grant
        .authorize_websocket_url(&ws_raw)
        .map_err(|e| format!("NETWORK_GUARD_DENIED: {e}"))?;
    let (host, addrs) = resolve_and_validate_addrs(&target).await?;

    let mut last_err = String::from("no addresses");
    let mut tcp_opt = None;
    for addr in addrs {
        match tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(addr)).await {
            Ok(Ok(stream)) => {
                let _ = stream.set_nodelay(true);
                tcp_opt = Some(stream);
                break;
            }
            Ok(Err(e)) => last_err = e.to_string(),
            Err(_) => last_err = "TCP connect timeout".to_string(),
        }
    }
    let tcp = tcp_opt.ok_or_else(|| format!("连接中继服务器失败: {last_err}"))?;

    let relay_stream = if target.url.scheme() == "wss" {
        let mut root_store = RootCertStore::empty();
        root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let tls_cfg = ClientConfig::builder()
            .with_root_certificates(root_store)
            .with_no_client_auth();
        let connector = TlsConnector::from(Arc::new(tls_cfg));
        let server_name = ServerName::try_from(host.clone())
            .map_err(|_| "NETWORK_GUARD_DENIED: invalid TLS server name".to_string())?;
        let tls_stream =
            tokio::time::timeout(Duration::from_secs(10), connector.connect(server_name, tcp))
                .await
                .map_err(|_| "TLS handshake timeout".to_string())?
                .map_err(|e| format!("TLS handshake failed: {e}"))?;
        RelayStream::Tls(Box::new(tls_stream))
    } else {
        RelayStream::Plain(tcp)
    };

    let mut request = ws_raw
        .into_client_request()
        .map_err(|e| format!("构建 WebSocket 请求失败: {e}"))?;
    // workers.dev applies Browser Integrity Check to non-browser clients too.
    request.headers_mut().insert(
        "user-agent",
        tokio_tungstenite::tungstenite::http::HeaderValue::from_static(concat!(
            "MAIN-Remote/",
            env!("CARGO_PKG_VERSION")
        )),
    );
    let (ws_stream, _) = tokio::time::timeout(
        RELAY_HANDSHAKE_TIMEOUT,
        tokio_tungstenite::client_async(request, relay_stream),
    )
    .await
    .map_err(|_| "WebSocket 握手超时，请检查网络和中继的 /ws 路由。".to_string())?
    .map_err(|e| match e {
        tokio_tungstenite::tungstenite::Error::Http(response) => {
            relay_http_error(response.status().as_u16())
        }
        _ => "WebSocket 握手失败，请检查网络、中继地址和 /ws 的升级配置。".into(),
    })?;
    Ok(ws_stream)
}

struct HandshakeFailure {
    message: String,
    retry: bool,
}

impl HandshakeFailure {
    fn transient(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retry: true,
        }
    }

    fn validate_hello(frame: Value, room: &str) -> Result<Value, Self> {
        if frame["type"] == "error" {
            let code = frame["code"].as_str().unwrap_or("");
            return Err(Self {
                message: relay_error_message(code).into(),
                retry: frame["fatal"] != true || code == "rate_limited",
            });
        }
        if frame["type"] != "hello_ok"
            || frame["protocolVersion"] != REMOTE_PROTOCOL_VERSION
            || frame["roomId"] != room
        {
            return Err(Self {
                message: "中继未返回匹配的 MAIN 连接确认。请核对地址和服务版本。".into(),
                retry: false,
            });
        }
        Ok(frame)
    }
}

async fn authenticate_desktop(
    socket: &mut tokio_tungstenite::WebSocketStream<RelayStream>,
    room_id: &str,
    desktop_token: &str,
    invite_code: &str,
) -> Result<Value, HandshakeFailure> {
    let hello = json!({
        "type": "desktop_hello",
        "protocolVersion": REMOTE_PROTOCOL_VERSION,
        "roomId": room_id,
        "desktopToken": desktop_token,
        "inviteCode": (!invite_code.trim().is_empty()).then_some(invite_code),
    });
    let interrupted =
        || HandshakeFailure::transient("中继在验证电脑时断开连接，请检查网络和中继服务。");
    tokio::time::timeout(RELAY_HANDSHAKE_TIMEOUT, async {
        socket
            .send(Message::Text(hello.to_string().into()))
            .await
            .map_err(|_| interrupted())?;
        loop {
            match socket.next().await {
                Some(Ok(Message::Text(txt))) if txt.len() <= REMOTE_MAX_FRAME_BYTES => {
                    let frame = serde_json::from_str(txt.as_str()).unwrap_or(Value::Null);
                    return HandshakeFailure::validate_hello(frame, room_id);
                }
                Some(Ok(Message::Ping(data))) => {
                    socket
                        .send(Message::Pong(data))
                        .await
                        .map_err(|_| interrupted())?;
                }
                Some(Ok(Message::Pong(_))) => {}
                _ => return Err(interrupted()),
            }
        }
    })
    .await
    .map_err(|_| {
        HandshakeFailure::transient("中继验证电脑超时，请检查 /ws 是否连接到了 MAIN 中继。")
    })?
}

// endregion

// region: 管理器与生命周期

struct InnerState {
    // Direct listening is opt-in for this process only. The saved relay is never rewritten.
    lan: Option<lan::LanView>,
    lan_stopped: Option<oneshot::Receiver<()>>,
    persisted: PersistedRemoteState,
    secrets: RemoteSecrets,
    loaded: bool,
    connection_status: String,
    status_message: String,
    online_phone_ids: HashSet<String>,
    active_pairing: Option<ActivePairing>,
    pairing_error: Option<String>,
    seq_by_phone: HashMap<String, PhoneSeqState>,
    outbound_tx: Option<mpsc::UnboundedSender<String>>,
    keep_awake: KeepAwakeGuard,
    worker_generation: u64,
    worker_cancel: watch::Sender<()>,
    test_push_receipts: HashMap<String, oneshot::Sender<WebPushAck>>,
}

// The entire worker future is dropped, including its socket, even when no
// outbound messages are queued or a connect/write/heartbeat is blocked.
async fn until_worker_restart<T>(
    mut cancel: watch::Receiver<()>,
    operation: impl std::future::Future<Output = T>,
) -> Option<T> {
    tokio::select! {
        biased;
        _ = cancel.changed() => None,
        result = operation => Some(result),
    }
}

impl Default for InnerState {
    fn default() -> Self {
        Self {
            lan: None,
            lan_stopped: None,
            persisted: PersistedRemoteState::default(),
            secrets: RemoteSecrets::default(),
            loaded: false,
            connection_status: "disconnected".to_string(),
            status_message: String::new(),
            online_phone_ids: HashSet::new(),
            active_pairing: None,
            pairing_error: None,
            seq_by_phone: HashMap::new(),
            outbound_tx: None,
            keep_awake: KeepAwakeGuard::default(),
            worker_generation: 0,
            worker_cancel: watch::channel(()).0,
            test_push_receipts: HashMap::new(),
        }
    }
}

impl InnerState {
    fn enabled(&self) -> bool {
        self.lan.is_some() || self.persisted.enabled
    }

    fn relay_resume_pending(&self) -> bool {
        !self.loaded && self.persisted.enabled && !self.persisted.relay_url.trim().is_empty()
    }

    #[cfg(any(target_os = "macos", test))]
    fn try_resume_relay(&mut self, read: impl FnOnce() -> Result<RemoteSecrets, String>) {
        if !self.relay_resume_pending() || self.persisted.room_id.trim().is_empty() {
            return;
        }
        let Ok(keys) = read() else { return };
        // Startup is read-only. Missing credentials and legacy installations
        // that need migration must go through the explicit access request.
        if !keys.relays.contains_key(&self.persisted.relay_url)
            || self
                .persisted
                .paired_phones
                .iter()
                .any(|p| p.relay_url.is_empty())
        {
            return;
        }
        self.secrets = keys;
        self.prune_unused_credentials();
        self.loaded = true;
    }

    fn active_origin(&self) -> &str {
        self.lan
            .as_ref()
            .map(|lan| lan.origin.as_str())
            .unwrap_or(&self.persisted.relay_url)
    }

    fn disconnect(&mut self) {
        self.outbound_tx = None;
        self.online_phone_ids.clear();
        self.test_push_receipts.clear();
        if let Some(pairing) = &mut self.active_pairing {
            // Cancel a new code that hasn't reached the UI. Already issued
            // codes are offered for registration again on reconnect.
            if pairing.receipt.is_some() || pairing.expires_at <= now_ms() {
                self.active_pairing = None;
            } else {
                pairing.registered = false;
            }
        }
    }

    fn begin_pairing(
        &mut self,
        mut pairing: ActivePairing,
    ) -> Result<oneshot::Receiver<PairingReceipt>, String> {
        if !self.enabled() || self.connection_status != "connected" {
            return Err("请先连接中继，连接成功后再生成配对二维码。".into());
        }
        let Some(tx) = &self.outbound_tx else {
            return Err("中继已断开，请重新连接后生成二维码。".into());
        };
        let (sender, receiver) = oneshot::channel();
        pairing.receipt = Some(sender);
        tx.send(pairing.registration())
            .map_err(|_| "中继已断开，请重新连接后生成二维码。".to_string())?;
        self.pairing_error = None;
        self.active_pairing = Some(pairing);
        Ok(receiver)
    }

    fn confirm_pairing(&mut self, hash: &str, ok: bool, code: Option<&str>) -> bool {
        let enabled = self.enabled();
        let Some(pairing) = &mut self.active_pairing else {
            return false;
        };
        if pairing.registered || sha256_hex(&pairing.pairing_token) != hash {
            return false;
        }
        pairing.registered =
            ok && enabled && self.connection_status == "connected" && pairing.expires_at > now_ms();
        if let Some(receipt) = pairing.receipt.take() {
            let result = if pairing.registered {
                Ok(())
            } else {
                Err(match code {
                    Some("pairing_storage_failed") => {
                        "中继保存二维码失败，请联系管理员检查 RemoteRoom 存储。"
                    }
                    Some("room_unavailable") => "中继房间不可用，请重新连接电脑后再生成二维码。",
                    Some("pairing_token_invalid_or_expired") => {
                        "二维码无效或已过期，请检查电脑时间并重新生成。"
                    }
                    _ => "中继未接受二维码，请重新连接后再试。",
                })
            };
            if receipt.send(result).is_err() {
                pairing.registered = false;
            }
        }
        if !pairing.registered {
            self.active_pairing = None;
        }
        true
    }

    fn cancel_worker(&mut self) {
        self.worker_generation += 1;
        self.worker_cancel.send_replace(());
        self.disconnect();
    }

    fn has_pairing_key(&self, phone_id: &str) -> bool {
        self.secrets
            .phone_keys
            .get(phone_id)
            .is_some_and(|key| !key.is_empty())
    }

    fn paired_here(&self, phone_id: &str) -> bool {
        self.persisted.paired_phones.iter().any(|p| {
            !p.revoked
                && p.phone_id == phone_id
                && p.lan_direct == self.lan.is_some()
                && p.relay_url == self.active_origin()
        })
    }

    fn accepts_phone(&self, phone_id: &str) -> bool {
        self.enabled() && self.has_pairing_key(phone_id) && self.paired_here(phone_id)
    }

    fn update_online_phones(&mut self, frame: &Value) {
        let mut online = HashSet::new();
        for id in frame["onlinePhoneIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if self.accepts_phone(id) {
                online.insert(id.to_owned());
            } else if self.loaded
                && self.persisted.enabled
                && self.lan.is_none()
                && self.paired_here(id)
                && !self.has_pairing_key(id)
            {
                // Relay authentication can outlive a local pairing key. Send
                // only a routing notice; never revoke or silently re-pair.
                if let Some(tx) = &self.outbound_tx {
                    let _ = tx.send(json!({"type":"pairing_required","phoneId":id}).to_string());
                }
            }
        }
        self.online_phone_ids = online;
    }

    fn pending_revocations(&self) -> impl Iterator<Item = &PairedPhoneMeta> {
        self.persisted.paired_phones.iter().filter(|p| {
            p.revoked
                && !p.lan_direct
                && !p.revocation_confirmed
                && p.relay_url == self.active_origin()
        })
    }

    fn retry_revocations(&self) {
        let Some(tx) = &self.outbound_tx else { return };
        for phone in self.pending_revocations() {
            let _ = tx.send(
                json!({
                    "type": "revoke_phone",
                    "phoneId": phone.phone_id,
                    "epoch": self.persisted.room_epoch
                })
                .to_string(),
            );
        }
    }

    fn revoke_local(
        &mut self,
        phone_id: &str,
        save: impl FnOnce(&PersistedRemoteState) -> Result<(), String>,
    ) -> Result<String, String> {
        let mut next = self.persisted.clone();
        let phone = next
            .paired_phones
            .iter_mut()
            .find(|p| p.phone_id == phone_id)
            .ok_or_else(|| "未找到配对设备".to_string())?;
        let name = phone.name.clone();
        let local_device = phone.lan_direct;
        if !phone.revoked {
            // Direct devices have no separate relay-side access list.
            phone.revocation_confirmed = local_device;
            phone.revoked = true;
            next.room_epoch += 1;
            // Write the tombstone before removing credentials. A restart can
            // safely finish cleanup and replay it even if the key store fails.
            save(&next)?;
            self.persisted = next;
        }
        self.prune_unused_credentials();
        self.seq_by_phone.remove(phone_id);
        self.online_phone_ids.remove(phone_id);
        if self.connection_status == "connected" {
            if self.lan.is_some() && local_device {
                if let Some(tx) = &self.outbound_tx {
                    let _ = tx.send(json!({"type":"revoke_phone", "phoneId":phone_id}).to_string());
                }
            } else if self.lan.is_none() {
                self.retry_revocations();
            }
        }
        Ok(name)
    }

    fn acknowledge_revocation(
        &mut self,
        phone_id: &str,
        save: impl FnOnce(&PersistedRemoteState) -> Result<(), String>,
    ) -> Result<bool, String> {
        if !self.pending_revocations().any(|p| p.phone_id == phone_id) {
            return Ok(false);
        }
        let mut next = self.persisted.clone();
        for p in &mut next.paired_phones {
            if p.phone_id == phone_id && p.revoked {
                p.revocation_confirmed = true;
            }
        }
        save(&next)?;
        self.persisted = next;
        Ok(true)
    }

    // Only publish a pairing once both stores are durable. Metadata is the
    // commit point: a crash between writes leaves no usable device record.
    fn commit_config(
        &mut self,
        state: PersistedRemoteState,
        secrets: Option<RemoteSecrets>,
        save_state: impl FnOnce(&PersistedRemoteState) -> Result<(), String>,
        save_keys: impl Fn(&RemoteSecrets) -> Result<(), String>,
    ) -> Result<(), String> {
        if let Some(next) = &secrets {
            save_keys(next)?;
        }
        if let Err(error) = save_state(&state) {
            if secrets.is_some() && save_keys(&self.secrets).is_err() {
                return Err(format!("{error}。凭据回滚失败，请检查系统凭据存储。"));
            }
            return Err(error);
        }
        if let Some(next) = secrets {
            self.secrets = next;
        }
        self.persisted = state;
        Ok(())
    }

    fn prune_unused_credentials(&mut self) -> bool {
        let active = |id: &String| {
            self.persisted
                .paired_phones
                .iter()
                .any(|p| !p.revoked && &p.phone_id == id)
        };
        let mut changed = false;
        for keys in [
            &mut self.secrets.phone_keys,
            &mut self.secrets.phone_auth_tokens,
        ] {
            keys.retain(|id, key| {
                if active(id) {
                    true
                } else {
                    key.zeroize();
                    changed = true;
                    false
                }
            });
        }
        changed
    }
}

#[derive(Default)]
pub struct RemoteControlManager {
    inner: Arc<Mutex<InnerState>>,
    deployment: tokio::sync::Mutex<()>,
    shutting_down: AtomicBool,
}

impl RemoteControlManager {
    // Opening Settings and listening for connection changes need no secrets.
    fn load_status(inner: &mut InnerState, app: &AppHandle) -> Result<(), String> {
        if cfg!(target_os = "macos") && !inner.loaded {
            inner.persisted = load_persisted_state(app)?;
            return Ok(());
        }
        Self::ensure_loaded(inner, app)
    }

    fn ensure_loaded(inner: &mut InnerState, app: &AppHandle) -> Result<(), String> {
        if inner.loaded {
            return Ok(());
        }
        if cfg!(target_os = "macos") {
            return Err("remote_keychain_access_required".into());
        }
        *inner = Self::load_storage(app)?;
        Ok(())
    }

    fn load_storage(app: &AppHandle) -> Result<InnerState, String> {
        let mut inner = InnerState {
            persisted: load_persisted_state(app)?,
            secrets: load_secrets(app)?,
            ..InnerState::default()
        };
        let mut dirty_state = false;
        if inner.persisted.enabled && inner.persisted.relay_url.trim().is_empty() {
            inner.persisted.enabled = false;
            dirty_state = true;
        }
        for phone in &mut inner.persisted.paired_phones {
            if phone.relay_url.is_empty() {
                phone.relay_url = inner.persisted.relay_url.clone();
                dirty_state = true;
            }
        }
        let mut dirty_secrets = inner.prune_unused_credentials();
        if inner.persisted.room_id.trim().is_empty() {
            inner.persisted.room_id = random_id("rm", 16);
            dirty_state = true;
        }
        dirty_secrets |= inner.secrets.migrate_relay(&inner.persisted.relay_url);
        if dirty_state {
            save_persisted_state(app, &inner.persisted)?;
        }
        if dirty_secrets {
            save_secrets(app, &inner.secrets)?;
        }
        inner.loaded = true;
        Ok(inner)
    }

    fn build_view(inner: &InnerState) -> RemoteStateView {
        let mut online: Vec<String> = inner.online_phone_ids.iter().cloned().collect();
        online.sort();
        RemoteStateView {
            lan: inner.lan.clone(),
            enabled: inner.lan.is_some() || (inner.loaded && inner.persisted.enabled),
            relay_url: inner.active_origin().to_owned(),
            room_id: inner.persisted.room_id.clone(),
            room_epoch: inner.persisted.room_epoch,
            connection_status: inner.connection_status.clone(),
            status_message: inner.status_message.clone(),
            pairing_registered: inner
                .active_pairing
                .as_ref()
                .is_some_and(ActivePairing::ready),
            pairing_error: inner.pairing_error.clone(),
            online_phone_ids: online,
            missing_pairing_key_ids: inner
                .persisted
                .paired_phones
                .iter()
                .filter(|phone| {
                    inner.loaded && !phone.revoked && !inner.has_pairing_key(&phone.phone_id)
                })
                .map(|phone| phone.phone_id.clone())
                .collect(),
            minimize_to_tray: inner.persisted.minimize_to_tray,
            keep_awake: inner.persisted.keep_awake,
            push: inner.persisted.push.clone(),
            paired_phones: inner.persisted.paired_phones.clone(),
            credential_storage_mode: credential_storage_mode().to_string(),
            keychain_access_required: cfg!(target_os = "macos") && !inner.loaded,
            relay_resume_pending: inner.relay_resume_pending(),
            has_invite_code: inner
                .secrets
                .relays
                .get(&inner.persisted.relay_url)
                .is_some_and(|keys| !keys.invite_code.trim().is_empty()),
            has_bark_url: !inner.secrets.bark_url.trim().is_empty(),
            has_ntfy_url: !inner.secrets.ntfy_url.trim().is_empty(),
            has_ntfy_token: !inner.secrets.ntfy_token.trim().is_empty(),
            has_cloudflare_api_token: !inner.secrets.cloudflare_api_token.trim().is_empty(),
        }
    }

    fn emit_status(app: &AppHandle, inner: &InnerState) {
        let _ = app.emit("remote-control-status", Self::build_view(inner));
    }

    fn emit_presence(app: &AppHandle, inner: &InnerState) {
        let _ = app.emit(
            "remote-control-presence",
            json!({ "onlinePhoneIds": inner.online_phone_ids }),
        );
    }

    pub fn should_minimize_to_tray(&self) -> bool {
        // The startup command loads remote settings. An early close should
        // never initialize credentials or trigger a keychain prompt.
        let Ok(inner) = self.inner.lock() else {
            return false;
        };
        inner.loaded && inner.enabled() && inner.persisted.minimize_to_tray
    }

    pub fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        if let Ok(mut inner) = self.inner.lock() {
            inner.cancel_worker();
            inner.lan = None;
            inner.active_pairing = None;
            inner.keep_awake.set(false);
            inner.connection_status = "disconnected".to_string();
        }
    }

    fn restart_worker_if_needed(&self, app: AppHandle) {
        let (generation, relay_url, room_id, credentials, cancel) = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            if inner.lan.is_some() {
                return;
            }
            // Callers have already loaded and validated the configuration.
            inner.cancel_worker();
            Self::emit_presence(&app, &inner);
            let run = inner.persisted.enabled && !self.shutting_down.load(Ordering::SeqCst);
            let should_keep_awake = run && inner.persisted.keep_awake;
            inner.keep_awake.set(should_keep_awake);
            if !run {
                inner.connection_status = "disconnected".to_string();
                inner.status_message = String::new();
                Self::emit_status(&app, &inner);
                return;
            }
            let Some(credentials) = inner
                .secrets
                .relays
                .get(&inner.persisted.relay_url)
                .cloned()
            else {
                inner.connection_status = "error".into();
                inner.status_message = "缺少当前中继的电脑凭据，请重新保存中继地址。".into();
                Self::emit_status(&app, &inner);
                return;
            };
            inner.connection_status = "connecting".into();
            inner.status_message = "正在连接中继服务器…".into();
            Self::emit_status(&app, &inner);
            (
                inner.worker_generation,
                inner.persisted.relay_url.clone(),
                inner.persisted.room_id.clone(),
                credentials,
                inner.worker_cancel.subscribe(),
            )
        };

        let inner_arc = Arc::clone(&self.inner);
        tauri::async_runtime::spawn(until_worker_restart(cancel, async move {
            let mut backoff_secs = 1u64;
            loop {
                {
                    let Ok(guard) = inner_arc.lock() else {
                        return;
                    };
                    if guard.worker_generation != generation || !guard.persisted.enabled {
                        return;
                    }
                }

                let connect_result = async {
                    let mut socket = tokio::time::timeout(
                        Duration::from_secs(35),
                        connect_pinned_websocket(&relay_url, &room_id),
                    )
                    .await
                    .map_err(|_| {
                        HandshakeFailure::transient("连接中继超时，请检查网络和中继地址。")
                    })?
                    .map_err(HandshakeFailure::transient)?;
                    let hello = authenticate_desktop(
                        &mut socket,
                        &room_id,
                        &credentials.desktop_token,
                        &credentials.invite_code,
                    )
                    .await?;
                    Ok::<_, HandshakeFailure>((socket, hello))
                }
                .await;
                let (ws_stream, hello) = match connect_result {
                    Ok(s) => {
                        backoff_secs = 1;
                        s
                    }
                    Err(err) => {
                        {
                            let Ok(mut guard) = inner_arc.lock() else {
                                return;
                            };
                            if guard.worker_generation != generation {
                                return;
                            }
                            guard.connection_status = "error".to_string();
                            guard.status_message = redact_audit_text(&err.message);
                            guard.disconnect();
                            Self::emit_presence(&app, &guard);
                            Self::emit_status(&app, &guard);
                        }
                        if !err.retry {
                            audit_relay_failure(&app, &err.message);
                            return;
                        }
                        let jitter_ms = OsRng.gen_range(0..500u64);
                        tokio::time::sleep(
                            Duration::from_secs(backoff_secs) + Duration::from_millis(jitter_ms),
                        )
                        .await;
                        backoff_secs = (backoff_secs * 2).min(30);
                        continue;
                    }
                };

                let (mut sink, mut source) = ws_stream.split();
                let (tx, mut rx) = mpsc::unbounded_channel::<String>();

                // Reset outbound nonce prefixes per connection to avoid reuse across restarts.
                {
                    let Ok(mut guard) = inner_arc.lock() else {
                        return;
                    };
                    if guard.worker_generation != generation {
                        return;
                    }
                    guard.outbound_tx = Some(tx);
                    for seq in guard.seq_by_phone.values_mut() {
                        OsRng.fill_bytes(&mut seq.outbound_prefix);
                    }
                    guard.connection_status = "connected".to_string();
                    guard.status_message = "已安全连接（端到端加密）".to_string();
                    guard.retry_revocations();
                    guard.update_online_phones(&hello);
                    if let Some(pairing) = &guard.active_pairing {
                        if pairing.expires_at > now_ms() {
                            if let Some(tx) = &guard.outbound_tx {
                                let _ = tx.send(pairing.registration());
                            }
                        }
                    }
                    Self::emit_status(&app, &guard);
                    Self::emit_presence(&app, &guard);
                }

                let mut ping_interval =
                    tokio::time::interval(Duration::from_secs(PING_INTERVAL_SECS));
                ping_interval.tick().await;
                let mut fatal_close = false;

                loop {
                    tokio::select! {
                        maybe_out = rx.recv() => {
                            let Some(text) = maybe_out else {
                                break;
                            };
                            if text.len() > REMOTE_MAX_FRAME_BYTES {
                                continue;
                            }
                            if sink.send(Message::Text(text.into())).await.is_err() {
                                break;
                            }
                        }
                        _ = ping_interval.tick() => {
                            if let Ok(guard) = inner_arc.lock() {
                                if guard.worker_generation != generation { return; }
                                if guard.connection_status == "connected" {
                                    guard.retry_revocations();
                                }
                            }
                            if sink.send(Message::Text("ping".into())).await.is_err() {
                                break;
                            }
                        }
                        maybe_in = source.next() => {
                            match maybe_in {
                                Some(Ok(Message::Text(txt))) => {
                                    let s = txt.as_str();
                                    if s == "pong" {
                                        continue;
                                    }
                                    if s.len() > REMOTE_MAX_FRAME_BYTES {
                                        continue;
                                    }
                                    if handle_inbound_relay_message(&app, &inner_arc, generation, s) {
                                        fatal_close = true;
                                        break;
                                    }
                                }
                                Some(Ok(Message::Ping(data))) => {
                                    let _ = sink.send(Message::Pong(data)).await;
                                }
                                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                                    break;
                                }
                                _ => {}
                            }
                        }
                    }
                }

                {
                    let Ok(mut guard) = inner_arc.lock() else {
                        return;
                    };
                    if guard.worker_generation != generation {
                        return;
                    }
                    guard.disconnect();
                    Self::emit_presence(&app, &guard);
                    if fatal_close {
                        guard.connection_status = "error".to_string();
                        Self::emit_status(&app, &guard);
                        return;
                    }
                    guard.connection_status = "reconnecting".to_string();
                    guard.status_message = "连接已断开，正在重连…".to_string();
                    Self::emit_status(&app, &guard);
                }

                let jitter_ms = OsRng.gen_range(0..500u64);
                tokio::time::sleep(
                    Duration::from_secs(backoff_secs) + Duration::from_millis(jitter_ms),
                )
                .await;
                backoff_secs = (backoff_secs * 2).min(30);
            }
        }));
    }
}

fn audit_relay_failure(app: &AppHandle, message: &str) {
    append_audit_entry(
        app,
        RemoteAuditEntry {
            ts: now_ms(),
            event: "relay_error".to_string(),
            phone_id: None,
            phone_name: None,
            action: None,
            session_key: None,
            turn_id: None,
            run_id: None,
            request_id: None,
            ok: false,
            reason: Some(message.to_string()),
        },
    );
}

fn handle_inbound_relay_message(
    app: &AppHandle,
    inner_arc: &Arc<Mutex<InnerState>>,
    generation: u64,
    raw: &str,
) -> bool {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return false;
    };
    let msg_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");

    match msg_type {
        "register_pairing_token_ack" => {
            let (Some(hash), Some(ok)) = (val["tokenHash"].as_str(), val["ok"].as_bool()) else {
                return false;
            };
            let Ok(mut guard) = inner_arc.lock() else {
                return false;
            };
            if guard.worker_generation == generation
                && guard.confirm_pairing(hash, ok, val["code"].as_str())
            {
                RemoteControlManager::emit_status(app, &guard);
            }
            false
        }
        "peer_presence" => {
            let Ok(mut guard) = inner_arc.lock() else {
                return false;
            };
            if guard.worker_generation != generation {
                return false;
            }
            guard.update_online_phones(&val);
            RemoteControlManager::emit_status(app, &guard);
            RemoteControlManager::emit_presence(app, &guard);
            false
        }
        "revoke_ack" => {
            let Some(id) = val["phoneId"].as_str() else {
                return false;
            };
            let Ok(mut guard) = inner_arc.lock() else {
                return false;
            };
            if guard.worker_generation != generation {
                return false;
            }
            match guard.acknowledge_revocation(id, |s| save_persisted_state(app, s)) {
                Ok(false) => return false,
                Ok(true) => append_audit_entry(
                    app,
                    RemoteAuditEntry {
                        ts: now_ms(),
                        event: "phone_revoked".into(),
                        phone_id: Some(id.into()),
                        phone_name: None,
                        action: None,
                        session_key: None,
                        turn_id: None,
                        run_id: None,
                        request_id: None,
                        ok: true,
                        reason: None,
                    },
                ),
                Err(_) => guard.status_message = "保存撤销回执失败，将自动重试".into(),
            }
            RemoteControlManager::emit_status(app, &guard);
            false
        }
        "push_ack" => {
            let Ok(mut guard) = inner_arc.lock() else {
                return false;
            };
            if guard.worker_generation == generation && val["event"] == "test" {
                if let Ok(ack) = serde_json::from_value::<WebPushAck>(val) {
                    if let Some(waiter) = guard.test_push_receipts.remove(&ack.request_id) {
                        let _ = waiter.send(ack);
                    }
                }
            }
            false
        }
        "phone_pair" => {
            handle_pair_request(app, inner_arc, generation, &val);
            false
        }
        "cipher" => {
            handle_inbound_cipher(app, inner_arc, generation, &val);
            false
        }
        "error" => {
            let fatal = val.get("fatal").and_then(|v| v.as_bool()).unwrap_or(false);
            let code = val
                .get("code")
                .and_then(|v| v.as_str())
                .unwrap_or("relay_error");
            let message = relay_error_message(code);
            let Ok(mut guard) = inner_arc.lock() else {
                return fatal;
            };
            if guard.worker_generation != generation {
                return false;
            }
            guard.status_message = message.to_owned();
            if fatal {
                guard.connection_status = "error".to_string();
            }
            RemoteControlManager::emit_status(app, &guard);
            drop(guard);
            audit_relay_failure(app, message);
            fatal
        }
        _ => false,
    }
}

// Keep phone pairing, key storage and command admission identical across transports.
trait PhoneHost: Send + Sync {
    fn save_state(&self, state: &PersistedRemoteState) -> Result<(), String>;
    fn save_keys(&self, keys: &RemoteSecrets) -> Result<(), String>;
    fn audit(&self, entry: RemoteAuditEntry);
    fn publish(&self, inner: &InnerState);
    fn presence(&self, inner: &InnerState);
    fn command(&self, phone_id: &str, payload: Value);
}

impl PhoneHost for AppHandle {
    fn save_state(&self, state: &PersistedRemoteState) -> Result<(), String> {
        save_persisted_state(self, state)
    }
    fn save_keys(&self, keys: &RemoteSecrets) -> Result<(), String> {
        save_secrets(self, keys)
    }
    fn audit(&self, entry: RemoteAuditEntry) {
        append_audit_entry(self, entry);
    }
    fn publish(&self, inner: &InnerState) {
        RemoteControlManager::emit_status(self, inner);
    }
    fn presence(&self, inner: &InnerState) {
        RemoteControlManager::emit_presence(self, inner);
    }
    fn command(&self, phone_id: &str, payload: Value) {
        let _ = self.emit(
            "remote-control-command",
            json!({ "phoneId": phone_id, "payload": payload }),
        );
    }
}

fn handle_pair_request(
    app: &impl PhoneHost,
    inner_arc: &Arc<Mutex<InnerState>>,
    generation: u64,
    val: &Value,
) {
    let pair_req_id = match val.get("pairReqId").and_then(|v| v.as_str()) {
        Some(id) if !id.is_empty() => id.to_string(),
        _ => return,
    };
    let cipher_frame: CipherFrame = match val
        .get("pairCipher")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
    {
        Some(f) => f,
        None => return,
    };

    let (room_id, room_epoch, tx_opt, pairing_key, expected_token) = {
        let Ok(guard) = inner_arc.lock() else {
            return;
        };
        if guard.worker_generation != generation {
            return;
        }
        let Some(pairing) = &guard.active_pairing else {
            return;
        };
        if !pairing.ready() {
            return;
        }
        (
            guard.persisted.room_id.clone(),
            guard.persisted.room_epoch,
            guard.outbound_tx.clone(),
            pairing.pairing_key,
            pairing.pairing_token.clone(),
        )
    };

    let plain = match decrypt_cipher_frame(
        &pairing_key,
        &room_id,
        "phone",
        "pairing",
        "c2d",
        0,
        true,
        &cipher_frame,
    ) {
        Ok(p) => p,
        Err(reason) => {
            if let Some(tx) = tx_opt {
                let _ = tx.send(
                    json!({
                        "type": "pair_reject",
                        "pairReqId": pair_req_id,
                        "reason": reason,
                    })
                    .to_string(),
                );
            }
            return;
        }
    };

    let req: PairRequestPlain = match serde_json::from_slice(&plain) {
        Ok(r) => r,
        Err(_) => return,
    };
    if sha256_hex(&req.pairing_token) != sha256_hex(&expected_token) {
        if let Some(tx) = tx_opt {
            let _ = tx.send(
                json!({
                    "type": "pair_reject",
                    "pairReqId": pair_req_id,
                    "reason": "pairing_token_mismatch",
                })
                .to_string(),
            );
        }
        return;
    }

    let phone_id = random_id("ph", 12);
    let mut phone_key = [0u8; 32];
    OsRng.fill_bytes(&mut phone_key);
    let phone_key_b64 = URL_SAFE_NO_PAD.encode(phone_key);
    let phone_auth_token = random_b64url(32);
    let phone_auth_token_hash = sha256_hex(&phone_auth_token);
    let phone_name = req
        .phone_name
        .unwrap_or_else(|| "Mobile Browser".to_string())
        .trim()
        .chars()
        .take(64)
        .collect::<String>();
    let platform = req
        .platform
        .unwrap_or_else(|| "unknown".to_string())
        .trim()
        .chars()
        .take(32)
        .collect::<String>();

    let response_plain = PairResponsePlain {
        phone_id: phone_id.clone(),
        phone_key_b64: phone_key_b64.clone(),
        phone_auth_token: phone_auth_token.clone(),
        room_id: room_id.clone(),
        room_epoch,
        relay_protocol_version: REMOTE_PROTOCOL_VERSION,
    };
    let response_bytes = match serde_json::to_vec(&response_plain) {
        Ok(b) => b,
        Err(_) => {
            phone_key.zeroize();
            return;
        }
    };
    let mut resp_prefix = [0u8; 4];
    OsRng.fill_bytes(&mut resp_prefix);
    let resp_cipher = match encrypt_cipher_frame(
        &pairing_key,
        &room_id,
        "desktop",
        "pairing",
        "d2c",
        1,
        0,
        resp_prefix,
        true,
        &response_bytes,
    ) {
        Ok(c) => c,
        Err(_) => {
            phone_key.zeroize();
            return;
        }
    };
    phone_key.zeroize();

    {
        let Ok(mut guard) = inner_arc.lock() else {
            return;
        };
        if guard.worker_generation != generation || !guard.enabled() {
            return;
        }
        if !guard
            .active_pairing
            .as_ref()
            .is_some_and(|pairing| pairing.ready() && pairing.pairing_token == expected_token)
        {
            if let Some(tx) = &tx_opt {
                let _ = tx.send(
                    json!({
                        "type": "pair_reject", "pairReqId": pair_req_id, "reason": "pairing_expired"
                    })
                    .to_string(),
                );
            }
            return;
        }
        guard.active_pairing = None;
        let mut next = guard.persisted.clone();
        let mut secrets = guard.secrets.clone();
        next.paired_phones.push(PairedPhoneMeta {
            phone_id: phone_id.clone(),
            name: phone_name.clone(),
            platform: platform.clone(),
            paired_at: now_ms(),
            last_seen_at: Some(now_ms()),
            revoked: false,
            revocation_confirmed: false,
            relay_url: guard.active_origin().to_owned(),
            lan_direct: guard.lan.is_some(),
        });
        secrets.phone_keys.insert(phone_id.clone(), phone_key_b64);
        secrets
            .phone_auth_tokens
            .insert(phone_id.clone(), phone_auth_token);
        if let Err(error) = guard.commit_config(
            next,
            Some(secrets),
            |next| app.save_state(next),
            |keys| app.save_keys(keys),
        ) {
            guard.pairing_error = Some(error);
            if let Some(tx) = &tx_opt {
                let _ = tx.send(
                    json!({
                        "type": "pair_reject", "pairReqId": pair_req_id,
                        "reason": "desktop_storage_failed"
                    })
                    .to_string(),
                );
            }
            app.publish(&guard);
            app.audit(RemoteAuditEntry {
                ts: now_ms(),
                event: "phone_pairing_failed".into(),
                phone_id: None,
                phone_name: None,
                action: None,
                session_key: None,
                turn_id: None,
                run_id: None,
                request_id: Some(pair_req_id),
                ok: false,
                reason: Some("desktop_storage_failed".into()),
            });
            return;
        }
        guard.pairing_error = None;
        guard
            .seq_by_phone
            .insert(phone_id.clone(), PhoneSeqState::new());
        app.publish(&guard);
    }

    if let Some(tx) = tx_opt {
        let _ = tx.send(
            json!({
                "type": "pair_approve",
                "pairReqId": pair_req_id,
                "phoneId": phone_id,
                "phoneAuthTokenHash": phone_auth_token_hash,
                "name": phone_name,
                "platform": platform,
                "pairCipher": resp_cipher,
            })
            .to_string(),
        );
    }

    app.audit(RemoteAuditEntry {
        ts: now_ms(),
        event: "phone_paired".to_string(),
        phone_id: Some(phone_id),
        phone_name: Some(phone_name),
        action: Some(platform),
        session_key: None,
        turn_id: None,
        run_id: None,
        request_id: None,
        ok: true,
        reason: None,
    });
}

fn handle_inbound_cipher(
    app: &impl PhoneHost,
    inner_arc: &Arc<Mutex<InnerState>>,
    generation: u64,
    val: &Value,
) {
    let frame: CipherFrame = match serde_json::from_value(val.clone()) {
        Ok(f) => f,
        Err(_) => return,
    };

    let (room_id, phone_key_b64, last_seq, phone_name) = {
        let Ok(guard) = inner_arc.lock() else {
            return;
        };
        if guard.worker_generation != generation || !guard.accepts_phone(&frame.phone_id) {
            return;
        }
        let Some(meta) = guard
            .persisted
            .paired_phones
            .iter()
            .find(|p| p.phone_id == frame.phone_id && !p.revoked)
        else {
            return;
        };
        let Some(key_b64) = guard.secrets.phone_keys.get(&frame.phone_id) else {
            return;
        };
        let last_seq = guard
            .seq_by_phone
            .get(&frame.phone_id)
            .map(|s| s.last_inbound_seq)
            .unwrap_or(0);
        (
            guard.persisted.room_id.clone(),
            key_b64.clone(),
            last_seq,
            meta.name.clone(),
        )
    };

    let Ok(key_vec) = URL_SAFE_NO_PAD.decode(&phone_key_b64) else {
        return;
    };
    let Ok(mut key_arr) = <[u8; 32]>::try_from(key_vec.as_slice()) else {
        return;
    };
    let plaintext = match decrypt_cipher_frame(
        &key_arr,
        &room_id,
        "phone",
        &frame.phone_id,
        "c2d",
        last_seq,
        false,
        &frame,
    ) {
        Ok(p) => p,
        Err(reason) => {
            key_arr.zeroize();
            app.audit(RemoteAuditEntry {
                ts: now_ms(),
                event: "cipher_rejected".to_string(),
                phone_id: Some(frame.phone_id),
                phone_name: Some(phone_name),
                action: None,
                session_key: None,
                turn_id: None,
                run_id: None,
                request_id: None,
                ok: false,
                reason: Some(reason),
            });
            return;
        }
    };
    key_arr.zeroize();

    let payload: Value = match serde_json::from_slice(&plaintext) {
        Ok(v) => v,
        Err(_) => return,
    };

    {
        if let Ok(mut guard) = inner_arc.lock() {
            if guard.worker_generation != generation || !guard.accepts_phone(&frame.phone_id) {
                return;
            }
            let entry = guard
                .seq_by_phone
                .entry(frame.phone_id.clone())
                .or_insert_with(PhoneSeqState::new);
            entry.last_inbound_seq = frame.seq;
            if let Some(p) = guard
                .persisted
                .paired_phones
                .iter_mut()
                .find(|p| p.phone_id == frame.phone_id)
            {
                p.last_seen_at = Some(now_ms());
            }
        }
    }

    let action_type = payload.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if action_type != "request_snapshot" && action_type != "request_diff" {
        let identity = payload.get("identity");
        app.audit(RemoteAuditEntry {
            ts: now_ms(),
            event: "remote_command".to_string(),
            phone_id: Some(frame.phone_id.clone()),
            phone_name: Some(phone_name),
            action: Some(action_type.to_string()),
            session_key: identity
                .and_then(|i| i.get("sessionKey"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            turn_id: identity
                .and_then(|i| i.get("turnId"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            run_id: identity
                .and_then(|i| i.get("runId"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            request_id: identity
                .and_then(|i| i.get("requestId"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            ok: true,
            reason: None,
        });
    }

    // Revocation or a worker restart may have intervened during decryption or audit I/O.
    let Ok(guard) = inner_arc.lock() else { return };
    if guard.worker_generation != generation || !guard.accepts_phone(&frame.phone_id) {
        return;
    }
    app.command(&frame.phone_id, payload);
}

// endregion

// region: 推送通知（Bark / ntfy，经 network_guard 校验，默认零敏感正文）

fn push_event_text(
    event: &str,
    tool_name: Option<&str>,
    include_tool_name: bool,
) -> (&'static str, String) {
    let title = "MAIN 远程控制";
    let body = match event {
        "approval_needed" => {
            if include_tool_name {
                if let Some(tool) = tool_name.filter(|s| !s.trim().is_empty()) {
                    format!("等待工具审批：{}（请打开手机端处理）", tool.trim())
                } else {
                    "有工具操作等待审批，请打开手机端处理".to_string()
                }
            } else {
                "有操作等待审批，请打开手机端处理".to_string()
            }
        }
        "system_permission" => "请在 Mac 上查看系统权限弹窗，允许后任务会自动继续。".to_string(),
        "plan_review" => "实施计划已生成，等待你审阅".to_string(),
        "user_choice" => "任务需要你的回答或确认".to_string(),
        "task_done" => "当前任务已完成".to_string(),
        "task_failed" => "当前任务执行中断或失败".to_string(),
        _ => "来自 MAIN 的测试通知（不含代码与命令正文）".to_string(),
    };
    (title, body)
}

async fn send_guarded_http_post(
    url: &str,
    body_bytes: Vec<u8>,
    content_type: &str,
    bearer_token: Option<&str>,
) -> Result<u16, String> {
    let target = validate_push_endpoint_url(url)?;
    let (host, addrs) = resolve_and_validate_addrs(&target).await?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .resolve_to_addrs(&host, &addrs)
        .build()
        .map_err(|e| format!("构建推送客户端失败: {e}"))?;
    let mut req = client
        .post(target.url.as_str())
        .header("Content-Type", content_type)
        .body(body_bytes);
    if let Some(token) = bearer_token.filter(|t| !t.trim().is_empty()) {
        req = req.header("Authorization", format!("Bearer {}", token.trim()));
    }
    let resp = req.send().await.map_err(|e| format!("发送推送失败: {e}"))?;
    Ok(resp.status().as_u16())
}

// endregion

// region: Tauri 命令

#[tauri::command]
pub fn remote_control_get_state(
    app: AppHandle,
    manager: State<'_, RemoteControlManager>,
) -> Result<RemoteStateView, String> {
    let mut inner = manager
        .inner
        .lock()
        .map_err(|_| "remote control state lock poisoned".to_string())?;
    RemoteControlManager::load_status(&mut inner, &app)?;
    Ok(RemoteControlManager::build_view(&inner))
}

#[tauri::command]
pub async fn remote_control_request_keychain_access(
    app: AppHandle,
    manager: State<'_, RemoteControlManager>,
) -> Result<RemoteStateView, String> {
    if !cfg!(target_os = "macos") {
        return remote_control_get_state(app, manager);
    }
    let _access = manager
        .deployment
        .try_lock()
        .map_err(|_| "remote_keychain_busy")?;
    {
        let inner = manager
            .inner
            .lock()
            .map_err(|_| "remote state unavailable")?;
        if inner.loaded {
            return Ok(RemoteControlManager::build_view(&inner));
        }
    }
    // macOS may wait for the user's login password. Keep the UI thread and
    // the state mutex free, and publish nothing if access is denied.
    let handle = app.clone();
    let next =
        tauri::async_runtime::spawn_blocking(move || RemoteControlManager::load_storage(&handle))
            .await
            .map_err(|_| "remote_keychain_unavailable")??;
    {
        let mut inner = manager
            .inner
            .lock()
            .map_err(|_| "remote state unavailable")?;
        *inner = next;
        if !inner.persisted.enabled {
            RemoteControlManager::emit_status(&app, &inner);
            return Ok(RemoteControlManager::build_view(&inner));
        }
    }
    manager.restart_worker_if_needed(app.clone());
    remote_control_get_state(app, manager.clone())
}

#[tauri::command]
pub fn remote_control_update_config(
    app: AppHandle,
    manager: State<'_, RemoteControlManager>,
    input: RemoteUpdateConfigInput,
) -> Result<RemoteStateView, String> {
    let _deployment = if input.relay_url.is_some()
        || input.enabled == Some(true)
        || input.invite_code.is_some()
        || input.clear_invite_code.is_some()
        || input.clear_cloudflare_api_token.is_some()
    {
        Some(manager.deployment.try_lock().map_err(|_| "deploy_busy")?)
    } else {
        None
    };
    let validated_relay = if let Some(raw) = &input.relay_url {
        Some(validate_relay_http_url(raw)?)
    } else {
        None
    };
    if let Some(bark) = &input.bark_url {
        if !bark.trim().is_empty() {
            let _ = validate_push_endpoint_url(bark.trim())?;
        }
    }
    if let Some(ntfy) = &input.ntfy_url {
        if !ntfy.trim().is_empty() {
            let _ = validate_push_endpoint_url(ntfy.trim())?;
        }
    }

    let (view, needs_restart) = {
        let mut inner = manager
            .inner
            .lock()
            .map_err(|_| "remote control state lock poisoned".to_string())?;
        RemoteControlManager::ensure_loaded(&mut inner, &app)?;

        if inner.lan.is_some()
            && (input.enabled.is_some()
                || input.relay_url.is_some()
                || input.invite_code.is_some()
                || input.clear_invite_code.is_some())
        {
            return Err("lan_already_active".into());
        }
        let mut next = inner.persisted.clone();
        let mut keys = inner.secrets.clone();
        let mut restart = false;
        if let Some(relay) = validated_relay {
            if next.relay_url != relay {
                next.relay_url = relay;
                restart = true;
            }
        }
        if let Some(enabled) = input.enabled {
            if enabled && next.relay_url.trim().is_empty() {
                return Err("请先保存部署后的中继服务器地址".to_string());
            }
            if next.enabled != enabled || (enabled && inner.connection_status == "error") {
                next.enabled = enabled;
                restart = true;
            }
        }
        if let Some(min_tray) = input.minimize_to_tray {
            next.minimize_to_tray = min_tray;
        }
        if let Some(keep_awake) = input.keep_awake {
            next.keep_awake = keep_awake;
        }
        if let Some(push) = input.push {
            next.push = push;
        }

        let mut secret_changed = inner.lan.is_none()
            && keys.configure_relay(
                &next.relay_url,
                input.invite_code.as_deref(),
                input.clear_invite_code == Some(true),
            )?;
        restart |= secret_changed;
        if input.clear_bark_url == Some(true) {
            keys.bark_url.zeroize();
            keys.bark_url.clear();
            secret_changed = true;
        } else if let Some(bark) = input.bark_url {
            let trimmed = bark.trim().to_string();
            if !trimmed.is_empty() {
                keys.bark_url = trimmed;
                secret_changed = true;
            }
        }
        if input.clear_ntfy_url == Some(true) {
            keys.ntfy_url.zeroize();
            keys.ntfy_url.clear();
            secret_changed = true;
        } else if let Some(ntfy) = input.ntfy_url {
            let trimmed = ntfy.trim().to_string();
            if !trimmed.is_empty() {
                keys.ntfy_url = trimmed;
                secret_changed = true;
            }
        }
        if input.clear_ntfy_token == Some(true) {
            keys.ntfy_token.zeroize();
            keys.ntfy_token.clear();
            secret_changed = true;
        } else if let Some(token) = input.ntfy_token {
            let trimmed = token.trim().to_string();
            if !trimmed.is_empty() {
                keys.ntfy_token = trimmed;
                secret_changed = true;
            }
        }
        if input.clear_cloudflare_api_token == Some(true) {
            keys.cloudflare_api_token.zeroize();
            keys.cloudflare_api_token.clear();
            secret_changed = true;
        }

        let clear_pairing =
            inner.lan.is_none() && (!next.enabled || next.relay_url != inner.persisted.relay_url);
        inner.commit_config(
            next,
            secret_changed.then_some(keys),
            |state| save_persisted_state(&app, state),
            |keys| save_secrets(&app, keys),
        )?;
        if clear_pairing {
            inner.active_pairing = None;
            inner.pairing_error = None;
        }
        if restart {
            // Stop the previous worker under the same lock that commits settings.
            inner.cancel_worker();
        }
        let awake = inner.enabled() && inner.persisted.keep_awake;
        inner.keep_awake.set(awake);
        (RemoteControlManager::build_view(&inner), restart)
    };

    if needs_restart {
        manager.restart_worker_if_needed(app.clone());
        return remote_control_get_state(app, manager.clone());
    }
    Ok(view)
}

#[tauri::command]
pub fn remote_control_start_if_enabled(
    app: AppHandle,
    manager: State<'_, RemoteControlManager>,
) -> Result<(), String> {
    let enabled = {
        let mut inner = manager
            .inner
            .lock()
            .map_err(|_| "remote control state lock poisoned".to_string())?;
        RemoteControlManager::load_status(&mut inner, &app)?;
        #[cfg(target_os = "macos")]
        {
            // Do not race a request already running in the settings panel.
            if inner.loaded {
                return Ok(());
            }
            let Ok(_access) = manager.deployment.try_lock() else {
                return Ok(());
            };
            inner.try_resume_relay(|| load_secrets_silently(&app));
        }
        inner.loaded && inner.persisted.enabled
    };
    if enabled {
        manager.restart_worker_if_needed(app);
    }
    Ok(())
}

async fn await_registration(receipt: oneshot::Receiver<PairingReceipt>) -> Result<(), String> {
    match tokio::time::timeout(PAIRING_REGISTRATION_TIMEOUT, receipt).await {
        Ok(Ok(result)) => result.map_err(str::to_owned),
        Ok(Err(_)) => Err("连接已断开或二维码已更换，请重新生成。".into()),
        Err(_) => {
            Err("未收到二维码注册确认，请检查网络，并确认管理员已更新 MAIN 中继服务。".into())
        }
    }
}

struct PairingLink {
    room_id: String,
    pairing_url: String,
    expires_at: u64,
    token_hash: String,
    receipt: oneshot::Receiver<PairingReceipt>,
}

fn prepare_pairing(inner: &mut InnerState) -> Result<PairingLink, String> {
    let origin = match &inner.lan {
        Some(lan) => lan.origin.clone(),
        None => validate_relay_http_url(&inner.persisted.relay_url)?,
    };
    let room_id = inner.persisted.room_id.clone();
    let mut pairing = ActivePairing {
        pairing_token: random_b64url(24),
        pairing_key: [0; 32],
        expires_at: now_ms() + REMOTE_PAIRING_TTL_MS,
        registered: false,
        receipt: None,
    };
    OsRng.fill_bytes(&mut pairing.pairing_key);
    let token_hash = sha256_hex(&pairing.pairing_token);
    let pairing_url = format!(
        "{origin}/#r={room_id}&t={}&pk={}",
        pairing.pairing_token,
        URL_SAFE_NO_PAD.encode(pairing.pairing_key)
    );
    let expires_at = pairing.expires_at;
    let receipt = inner.begin_pairing(pairing)?;
    Ok(PairingLink {
        room_id,
        pairing_url,
        expires_at,
        token_hash,
        receipt,
    })
}

#[tauri::command]
pub async fn remote_control_create_pairing(
    app: AppHandle,
    manager: State<'_, RemoteControlManager>,
) -> Result<RemotePairingResult, String> {
    // Do not hold the manager lock while the worker receives the registration
    // reply. Only the matching registration can publish this one-time URL.
    let PairingLink {
        room_id,
        pairing_url,
        expires_at,
        token_hash,
        receipt,
    } = {
        let mut inner = manager
            .inner
            .lock()
            .map_err(|_| "remote control state lock poisoned".to_string())?;
        RemoteControlManager::ensure_loaded(&mut inner, &app)?;
        let link = prepare_pairing(&mut inner)?;
        RemoteControlManager::emit_status(&app, &inner);
        link
    };

    let confirmation = await_registration(receipt).await;
    {
        let mut inner = manager
            .inner
            .lock()
            .map_err(|_| "remote control state lock poisoned".to_string())?;
        let current = inner
            .active_pairing
            .as_ref()
            .filter(|p| sha256_hex(&p.pairing_token) == token_hash);
        if let Err(error) = confirmation {
            if current.is_some() {
                inner.active_pairing = None;
                RemoteControlManager::emit_status(&app, &inner);
            }
            return Err(error);
        }
        if inner.connection_status != "connected" || !current.is_some_and(ActivePairing::ready) {
            return Err("连接或二维码已变化，请重新生成。".into());
        }
    }
    let code = QrCode::new(pairing_url.as_bytes()).map_err(|e| format!("生成二维码失败: {e}"))?;
    let svg_markup = code
        .render::<svg::Color>()
        .min_dimensions(220, 220)
        .dark_color(svg::Color("#111827"))
        .light_color(svg::Color("#ffffff"))
        .build();

    append_audit_entry(
        &app,
        RemoteAuditEntry {
            ts: now_ms(),
            event: "pairing_created".to_string(),
            phone_id: None,
            phone_name: None,
            action: None,
            session_key: None,
            turn_id: None,
            run_id: None,
            request_id: None,
            ok: true,
            reason: None,
        },
    );

    Ok(RemotePairingResult {
        svg: svg_markup,
        pairing_url,
        expires_at,
        room_id,
    })
}

#[tauri::command]
pub fn remote_control_revoke_phone(
    app: AppHandle,
    manager: State<'_, RemoteControlManager>,
    phone_id: String,
) -> Result<RemoteStateView, String> {
    let mut inner = manager
        .inner
        .lock()
        .map_err(|_| "remote control state lock poisoned".to_string())?;
    RemoteControlManager::ensure_loaded(&mut inner, &app)?;

    let revoked_name = inner.revoke_local(&phone_id, |state| save_persisted_state(&app, state))?;
    let new_epoch = inner.persisted.room_epoch;
    RemoteControlManager::emit_status(&app, &inner);
    RemoteControlManager::emit_presence(&app, &inner);
    let cleanup = save_secrets(&app, &inner.secrets);

    append_audit_entry(
        &app,
        RemoteAuditEntry {
            ts: now_ms(),
            event: "phone_revoked_locally".to_string(),
            phone_id: Some(phone_id),
            phone_name: Some(revoked_name),
            action: Some(format!("epoch:{new_epoch}")),
            session_key: None,
            turn_id: None,
            run_id: None,
            request_id: None,
            ok: true,
            reason: None,
        },
    );

    cleanup.map_err(|_| "本机已禁用此设备，凭据清理失败，重启时将重试。".to_string())?;
    Ok(RemoteControlManager::build_view(&inner))
}

#[tauri::command]
pub fn remote_control_send_payload(
    app: AppHandle,
    manager: State<'_, RemoteControlManager>,
    payload: Value,
    target_phone_id: Option<String>,
) -> Result<usize, String> {
    let mut inner = manager
        .inner
        .lock()
        .map_err(|_| "remote control state lock poisoned".to_string())?;
    RemoteControlManager::ensure_loaded(&mut inner, &app)?;
    send_phone_payload(&mut inner, payload, target_phone_id)
}

fn send_phone_payload(
    inner: &mut InnerState,
    payload: Value,
    target_phone_id: Option<String>,
) -> Result<usize, String> {
    let plain_bytes = serde_json::to_vec(&payload).map_err(|e| format!("序列化载荷失败: {e}"))?;
    let Some(tx) = inner.outbound_tx.clone() else {
        return Ok(0);
    };
    let room_id = inner.persisted.room_id.clone();
    let epoch = inner.persisted.room_epoch;
    let targets: Vec<String> = match target_phone_id {
        Some(id) if inner.online_phone_ids.contains(&id) => vec![id],
        Some(_) => return Ok(0),
        None => inner.online_phone_ids.iter().cloned().collect(),
    };

    let mut sent = 0usize;
    for phone_id in targets {
        if !inner.accepts_phone(&phone_id) {
            continue;
        }
        let Some(key_b64) = inner.secrets.phone_keys.get(&phone_id).cloned() else {
            continue;
        };
        let Ok(key_vec) = URL_SAFE_NO_PAD.decode(&key_b64) else {
            continue;
        };
        let Ok(mut key_arr) = <[u8; 32]>::try_from(key_vec.as_slice()) else {
            continue;
        };
        let (prefix, seq) = inner
            .seq_by_phone
            .entry(phone_id.clone())
            .or_insert_with(PhoneSeqState::new)
            .next_outbound();
        let frame_res = encrypt_cipher_frame(
            &key_arr,
            &room_id,
            "desktop",
            &phone_id,
            "d2c",
            seq,
            epoch,
            prefix,
            false,
            &plain_bytes,
        );
        key_arr.zeroize();
        if let Ok(frame) = frame_res {
            if let Ok(serialized) = serde_json::to_string(&frame) {
                if serialized.len() <= REMOTE_MAX_FRAME_BYTES && tx.send(serialized).is_ok() {
                    sent += 1;
                }
            }
        }
    }
    Ok(sent)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WebPushAck {
    request_id: String,
    sent: u32,
    failed: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushChannelResult {
    channel: &'static str,
    status: &'static str,
    sent: u32,
    failed: u32,
    http_status: Option<u16>,
}

impl PushChannelResult {
    fn new(channel: &'static str, status: &'static str) -> Self {
        Self {
            channel,
            status,
            sent: 0,
            failed: 0,
            http_status: None,
        }
    }

    fn from_web(ack: WebPushAck) -> Self {
        let status = match (ack.sent, ack.failed) {
            (0, 0) => "no_subscription",
            (0, _) => "failed",
            (_, 0) => "accepted",
            _ => "partial",
        };
        Self {
            sent: ack.sent,
            failed: ack.failed,
            ..Self::new("Web Push", status)
        }
    }

    fn from_http(channel: &'static str, response: Result<u16, String>) -> Self {
        // Never send provider errors to the UI. They may contain URLs or keys.
        let http_status = response.ok();
        let accepted = matches!(http_status, Some(200..=299));
        Self {
            sent: accepted as u32,
            failed: (!accepted) as u32,
            http_status,
            ..Self::new(channel, if accepted { "accepted" } else { "failed" })
        }
    }
}

type PendingPushReceipt = (String, oneshot::Receiver<WebPushAck>);

fn enqueue_web_push(
    inner: &mut InnerState,
    event: &str,
    seq: u64,
    tool_name: Option<&str>,
    wait_for_receipt: bool,
) -> Result<Option<PendingPushReceipt>, PushChannelResult> {
    let unavailable = |status| PushChannelResult::new("Web Push", status);
    if !inner.persisted.enabled || inner.connection_status != "connected" {
        return Err(unavailable("offline"));
    }
    if inner.pending_revocations().next().is_some() {
        return Err(unavailable("revocation_pending"));
    }
    let tx = inner
        .outbound_tx
        .as_ref()
        .ok_or_else(|| unavailable("offline"))?;
    let mut msg = json!({ "type": "push_notify", "event": event, "seq": seq });
    if event != "system_permission" && inner.persisted.push.include_tool_name {
        if let Some(tool) = tool_name {
            msg["toolName"] = Value::String(tool.chars().take(64).collect());
        }
    }
    let request_id = random_id("push", 12);
    msg["requestId"] = Value::String(request_id.clone());
    tx.send(msg.to_string())
        .map_err(|_| unavailable("offline"))?;
    if !wait_for_receipt {
        return Ok(None);
    }
    let (sender, receiver) = oneshot::channel();
    inner
        .test_push_receipts
        .retain(|_, waiter| !waiter.is_closed());
    inner.test_push_receipts.insert(request_id.clone(), sender);
    Ok(Some((request_id, receiver)))
}

async fn dispatch_push(
    app: AppHandle,
    manager: State<'_, RemoteControlManager>,
    event: &str,
    seq: u64,
    tool_name: Option<&str>,
    test: bool,
) -> Result<Vec<PushChannelResult>, String> {
    let (cfg, web, bark_url, ntfy_url, ntfy_token, cancel) = {
        let mut inner = manager
            .inner
            .lock()
            .map_err(|_| "remote control state lock poisoned".to_string())?;
        if cfg!(target_os = "macos") && !inner.loaded && !test {
            return Ok(vec![]);
        }
        RemoteControlManager::ensure_loaded(&mut inner, &app)?;
        if !inner.enabled() {
            return if test {
                Err("请先开启手机远程控制".into())
            } else {
                Ok(vec![])
            };
        }
        let cfg = inner.persisted.push.clone();
        let web = (inner.lan.is_none() && cfg.web_push_enabled)
            .then(|| enqueue_web_push(&mut inner, event, seq, tool_name, test));
        (
            cfg,
            web,
            inner.secrets.bark_url.clone(),
            inner.secrets.ntfy_url.clone(),
            inner.secrets.ntfy_token.clone(),
            inner.worker_cancel.subscribe(),
        )
    };
    let (title, body) = push_event_text(event, tool_name, cfg.include_tool_name);
    let web_result = async {
        match web? {
            Err(result) => Some(result),
            Ok(None) => None,
            Ok(Some((id, receipt))) => {
                let response = tokio::time::timeout(Duration::from_secs(12), receipt).await;
                if let Ok(mut guard) = manager.inner.lock() {
                    guard.test_push_receipts.remove(&id);
                }
                Some(match response {
                    Ok(Ok(ack)) => PushChannelResult::from_web(ack),
                    Ok(Err(_)) => PushChannelResult::new("Web Push", "offline"),
                    Err(_) => PushChannelResult::new("Web Push", "unconfirmed"),
                })
            }
        }
    };
    let bark = async {
        if !cfg.bark_enabled {
            return None;
        }
        if bark_url.trim().is_empty() {
            return Some(PushChannelResult::new("Bark", "not_configured"));
        }
        let payload = json!({ "title": title, "body": body, "group": "MAIN" }).to_string();
        let response =
            send_guarded_http_post(&bark_url, payload.into_bytes(), "application/json", None).await;
        Some(PushChannelResult::from_http("Bark", response))
    };
    let ntfy = async {
        if !cfg.ntfy_enabled {
            return None;
        }
        if ntfy_url.trim().is_empty() {
            return Some(PushChannelResult::new("ntfy", "not_configured"));
        }
        let response = send_guarded_http_post(
            &ntfy_url,
            body.as_bytes().to_vec(),
            "text/plain; charset=utf-8",
            Some(&ntfy_token),
        )
        .await;
        Some(PushChannelResult::from_http("ntfy", response))
    };
    let (web, bark, ntfy) =
        until_worker_restart(cancel, async { tokio::join!(web_result, bark, ntfy) })
            .await
            .ok_or_else(|| "远程控制连接已更改，无法确认推送结果".to_string())?;
    Ok([web, bark, ntfy].into_iter().flatten().collect())
}

#[tauri::command]
pub async fn remote_control_trigger_push(
    app: AppHandle,
    manager: State<'_, RemoteControlManager>,
    event: String,
    seq: u64,
    tool_name: Option<String>,
) -> Result<(), String> {
    dispatch_push(app, manager, &event, seq, tool_name.as_deref(), false)
        .await
        .map(|_| ())
}

#[tauri::command]
pub async fn remote_control_test_push(
    app: AppHandle,
    manager: State<'_, RemoteControlManager>,
) -> Result<Vec<PushChannelResult>, String> {
    dispatch_push(app, manager, "test", 0, None, true).await
}

#[tauri::command]
pub fn remote_control_read_audit_log(
    app: AppHandle,
    limit: Option<usize>,
) -> Result<Vec<RemoteAuditEntry>, String> {
    let path = audit_file_path(&app)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let file = fs::File::open(&path).map_err(|e| format!("读取审计日志失败: {e}"))?;
    let max_items = limit.unwrap_or(50).clamp(1, 200);
    let mut entries = Vec::new();
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        if let Ok(entry) = serde_json::from_str::<RemoteAuditEntry>(&line) {
            entries.push(entry);
        }
    }
    if entries.len() > max_items {
        entries.drain(0..entries.len() - max_items);
    }
    entries.reverse();
    Ok(entries)
}

#[tauri::command]
pub fn remote_control_clear_audit_log(app: AppHandle) -> Result<(), String> {
    let path = audit_file_path(&app)?;
    if path.exists() {
        let _ = fs::remove_file(&path);
    }
    let backup = path.with_extension("jsonl.1");
    if backup.exists() {
        let _ = fs::remove_file(&backup);
    }
    Ok(())
}

// endregion

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn production_keeps_its_remote_keychain_and_previews_are_isolated() {
        let service = keychain_service("com.localagent.ide");
        assert_eq!(service, "com.localagent.ide.remote-control");
        assert_ne!(service, keychain_service("com.localagent.ide.preview"));
    }

    #[test]
    fn fresh_and_disabled_hosts_never_read_remote_credentials_on_startup() {
        let mut inner = InnerState::default();
        inner.try_resume_relay(|| panic!("fresh install must not open the keychain"));
        inner.persisted.relay_url = "https://relay.example.test".into();
        inner.persisted.room_id = "saved-room".into();
        inner.try_resume_relay(|| panic!("disabled relay must not open the keychain"));
        let view = RemoteControlManager::build_view(&inner);
        assert!(!view.enabled && !view.relay_resume_pending && !inner.loaded);
        assert_eq!(view.keychain_access_required, cfg!(target_os = "macos"));
    }

    #[test]
    fn relay_that_cannot_resume_silently_stays_off_without_replacing_credentials() {
        let mut inner = InnerState::default();
        inner.persisted.enabled = true;
        inner.persisted.relay_url = "https://relay.example.test".into();
        inner.persisted.room_id = "saved-room".into();
        inner.try_resume_relay(|| Err("interaction required".into()));
        let paused = RemoteControlManager::build_view(&inner);
        assert!(!paused.enabled && paused.relay_resume_pending && !inner.loaded);
        assert!(inner.persisted.enabled);
        inner.try_resume_relay(|| Ok(RemoteSecrets::default()));
        assert!(!inner.loaded && inner.secrets.relays.is_empty());

        let mut saved = RemoteSecrets::default();
        saved
            .configure_relay(&inner.persisted.relay_url, Some("existing"), false)
            .unwrap();
        inner.try_resume_relay(|| Ok(saved));
        let active = RemoteControlManager::build_view(&inner);
        assert!(active.enabled && active.has_invite_code && inner.loaded);
        assert!(!active.keychain_access_required && !active.relay_resume_pending);
        inner.try_resume_relay(|| panic!("an active relay is already loaded"));
    }

    #[test]
    fn minimize_to_tray_requires_loaded_enabled_and_opted_in() {
        let manager = RemoteControlManager::default();
        assert!(!manager.should_minimize_to_tray());
        manager.inner.lock().unwrap().loaded = true;
        assert!(!manager.should_minimize_to_tray());
        manager.inner.lock().unwrap().persisted.enabled = true;
        assert!(manager.should_minimize_to_tray());
        manager.inner.lock().unwrap().persisted.minimize_to_tray = false;
        assert!(!manager.should_minimize_to_tray());
    }

    fn paired_fixture() -> InnerState {
        let mut inner = InnerState::default();
        inner.persisted.enabled = true;
        inner.persisted.relay_url = "https://main-remote-relay.example.workers.dev".into();
        for phone_id in ["ph_device_a", "ph_device_b"] {
            inner.persisted.paired_phones.push(PairedPhoneMeta {
                phone_id: phone_id.to_owned(),
                name: "Test".into(),
                platform: "test".into(),
                paired_at: 0,
                last_seen_at: None,
                revoked: false,
                revocation_confirmed: false,
                relay_url: inner.persisted.relay_url.clone(),
                lan_direct: false,
            });
            inner
                .secrets
                .phone_keys
                .insert(phone_id.to_owned(), "placeholder".into());
            inner
                .secrets
                .phone_auth_tokens
                .insert(phone_id.to_owned(), "placeholder".into());
        }
        inner
    }

    #[test]
    fn cloud_and_lan_devices_are_separate_even_at_the_same_origin() {
        let mut inner = paired_fixture();
        // Devices persisted before direct LAN was introduced default to cloud.
        let mut legacy = serde_json::to_value(&inner.persisted.paired_phones[0]).unwrap();
        legacy.as_object_mut().unwrap().remove("lanDirect");
        inner.persisted.paired_phones[0] = serde_json::from_value(legacy).unwrap();
        inner.persisted.paired_phones[1].lan_direct = true;
        assert!(inner.accepts_phone("ph_device_a"));
        assert!(!inner.accepts_phone("ph_device_b"));

        inner.persisted.enabled = false;
        inner.lan = Some(lan::LanView {
            origin: inner.persisted.relay_url.clone(),
            fingerprint: String::new(),
        });
        assert!(!inner.accepts_phone("ph_device_a"));
        assert!(inner.accepts_phone("ph_device_b"));
        inner.lan.as_mut().unwrap().origin = "https://192.168.1.3:17321".into();
        assert!(!inner.accepts_phone("ph_device_b"));
        inner.lan = None;
        inner.revoke_local("ph_device_b", |_| Ok(())).unwrap();
        inner.persisted.enabled = true;
        assert_eq!(inner.pending_revocations().count(), 0);
        assert!(inner.accepts_phone("ph_device_a"));
        assert!(!inner.secrets.phone_keys.contains_key("ph_device_b"));
    }

    fn pairing_for_test(token: &str) -> ActivePairing {
        ActivePairing {
            pairing_token: token.to_string(),
            pairing_key: [0; 32],
            expires_at: now_ms() + REMOTE_PAIRING_TTL_MS,
            registered: false,
            receipt: None,
        }
    }

    #[tokio::test]
    async fn qr_requires_an_online_host_and_matching_registration_ack() {
        let mut inner = paired_fixture();
        let (tx, mut rx) = mpsc::unbounded_channel();
        inner.outbound_tx = Some(tx);
        for status in ["disconnected", "connecting", "error", "reconnecting"] {
            inner.connection_status = status.into();
            assert!(inner.begin_pairing(pairing_for_test("pending")).is_err());
            assert!(rx.try_recv().is_err());
        }
        inner.connection_status = "connected".into();
        let first = inner.begin_pairing(pairing_for_test("old")).unwrap();
        let _ = rx.try_recv().unwrap();
        let mut pending = inner.begin_pairing(pairing_for_test("current")).unwrap();
        let sent: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
        let hash = sha256_hex("current");
        assert_eq!(sent["type"], "register_pairing_token");
        assert_eq!(sent["tokenHash"], hash);
        assert!(!sent.to_string().contains("current"));
        assert!(await_registration(first).await.is_err());
        assert!(!inner.confirm_pairing(&sha256_hex("old"), true, None));
        assert!(matches!(
            pending.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        assert!(!RemoteControlManager::build_view(&inner).pairing_registered);
        assert!(inner.confirm_pairing(&hash, true, None));
        await_registration(pending).await.unwrap();
        assert!(RemoteControlManager::build_view(&inner).pairing_registered);
        assert!(
            !inner.confirm_pairing(&hash, false, None),
            "an old receipt cannot retire an issued QR"
        );
        inner.disconnect();
        assert!(!RemoteControlManager::build_view(&inner).pairing_registered);
        assert_eq!(
            inner.active_pairing.as_ref().unwrap().registration(),
            sent.to_string()
        );
        inner.outbound_tx = Some(mpsc::unbounded_channel().0);
        assert!(inner.confirm_pairing(&hash, true, None));
        assert!(RemoteControlManager::build_view(&inner).pairing_registered);
    }

    #[tokio::test(start_paused = true)]
    async fn qr_rejects_disconnect_failure_and_missing_ack() {
        let mut inner = paired_fixture();
        inner.connection_status = "connected".into();
        let (tx, rx) = mpsc::unbounded_channel();
        inner.outbound_tx = Some(tx.clone());
        let first = inner.begin_pairing(pairing_for_test("first")).unwrap();
        inner.disconnect();
        assert!(await_registration(first).await.is_err());
        assert!(!inner.confirm_pairing(&sha256_hex("first"), true, None));
        inner.outbound_tx = Some(tx);
        let second = inner.begin_pairing(pairing_for_test("second")).unwrap();
        assert!(inner.confirm_pairing(
            &sha256_hex("second"),
            false,
            Some("pairing_storage_failed")
        ));
        assert!(await_registration(second)
            .await
            .unwrap_err()
            .contains("RemoteRoom"));
        assert!(inner.active_pairing.is_none());
        let timeout = inner.begin_pairing(pairing_for_test("timeout")).unwrap();
        assert!(await_registration(timeout)
            .await
            .unwrap_err()
            .contains("更新 MAIN 中继"));
        inner.confirm_pairing(&sha256_hex("timeout"), true, None);
        assert!(!RemoteControlManager::build_view(&inner).pairing_registered);
        drop(rx);
        assert!(inner.begin_pairing(pairing_for_test("closed")).is_err());
    }

    #[test]
    fn legacy_credentials_migrate_once_and_remain_scoped_to_their_relay() {
        let mut keys = decode_secrets(
            br#"{"desktopToken":"old-token","inviteCode":"old-invite",
            "phoneKeys":{},"phoneAuthTokens":{},"barkUrl":"","ntfyUrl":"","ntfyToken":""}"#,
        )
        .unwrap();
        let a = "https://first.example";
        let b = "https://second.example";
        assert!(keys.migrate_relay(a));
        assert!(!keys.migrate_relay(a));
        assert!(keys.configure_relay(b, None, false).unwrap());
        assert_ne!(keys.relays[b].desktop_token, keys.relays[a].desktop_token);
        assert!(keys.relays[b].invite_code.is_empty());
        assert!(keys
            .configure_relay(b, Some("second-invite"), false)
            .unwrap());
        let mut stored = decode_secrets(&serde_json::to_vec(&keys).unwrap()).unwrap();
        assert!(!stored.configure_relay(a, None, false).unwrap());
        assert_eq!(stored.relays[a].desktop_token, "old-token");
        assert_eq!(stored.relays[a].invite_code, "old-invite");
        assert_eq!(stored.relays[b].invite_code, "second-invite");
        assert!(stored.configure_relay(b, None, true).unwrap());
        assert_eq!(stored.relays[a].invite_code, "old-invite");
        assert!(stored.relays[b].invite_code.is_empty());
        assert!(stored.configure_relay("", Some("unused"), false).is_err());
        assert!(validate_relay_http_url("https://token@first.example").is_err());
    }

    #[test]
    fn cloudflare_api_token_defaults_empty_and_reports_only_presence_in_view() {
        let mut legacy = decode_secrets(
            br#"{"desktopToken":"t","inviteCode":"","phoneKeys":{},"phoneAuthTokens":{},"barkUrl":"","ntfyUrl":"","ntfyToken":""}"#,
        )
        .unwrap();
        assert!(legacy.cloudflare_api_token.is_empty());
        let mut fixture = paired_fixture();
        fixture.secrets.cloudflare_api_token = "cfat_secret_value".into();
        let view = RemoteControlManager::build_view(&fixture);
        assert!(view.has_cloudflare_api_token);
        let serialized = serde_json::to_string(&view).unwrap();
        assert!(!serialized.contains("cfat_secret_value"));
        legacy.cloudflare_api_token = "cfat_roundtrip".into();
        let decoded = decode_secrets(&serde_json::to_vec(&legacy).unwrap()).unwrap();
        assert_eq!(decoded.cloudflare_api_token, "cfat_roundtrip");
    }

    #[tokio::test]
    async fn websocket_upgrade_failures_are_actionable_without_echoing_response_data() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
        for (status, expected) in [
            (404, "域名"),
            (403, "访问策略"),
            (200, "普通网页"),
            (429, "频繁"),
            (500, "绑定"),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut lines = tokio::io::BufReader::new(&mut socket).lines();
                assert_eq!(
                    lines.next_line().await.unwrap().unwrap(),
                    "GET /ws?roomId=rm_test_fixture&role=desktop HTTP/1.1"
                );
                while let Some(line) = lines.next_line().await.unwrap() {
                    if line.is_empty() {
                        break;
                    }
                }
                let response = format!("HTTP/1.1 {status} response\r\nContent-Length: 7\r\nConnection: close\r\n\r\nprivate");
                socket.write_all(response.as_bytes()).await.unwrap();
            });
            let error = connect_pinned_websocket(&origin, "rm_test_fixture")
                .await
                .err()
                .unwrap();
            assert!(error.contains(&format!("HTTP {status}")), "{error}");
            assert!(error.contains(expected));
            assert!(!error.contains("private"));
            server.await.unwrap();
        }
    }

    #[test]
    fn authentication_failure_does_not_expose_arbitrary_server_text() {
        for code in [
            "invalid_invite_code",
            "registration_closed",
            "room_owner_mismatch",
            "protocol_mismatch",
        ] {
            let failure = HandshakeFailure::validate_hello(
                json!({"type": "error", "code": code, "message":"private", "fatal":true}),
                "room",
            )
            .unwrap_err();
            assert!(!failure.retry);
            assert!(failure.message.starts_with(code));
            assert!(!failure.message.contains("private"));
        }
        let frame = json!({"type":"hello_ok", "protocolVersion":REMOTE_PROTOCOL_VERSION, "roomId":"correct"});
        assert!(HandshakeFailure::validate_hello(frame.clone(), "wrong").is_err());
        assert!(HandshakeFailure::validate_hello(frame, "correct").is_ok());
    }

    #[tokio::test]
    async fn desktop_hello_timeout_does_not_leave_an_upgraded_socket_waiting_forever() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = async {
            let (socket, _) = listener.accept().await.unwrap();
            tokio_tungstenite::accept_async(socket).await.unwrap()
        };
        let (client, mut relay) =
            tokio::join!(connect_pinned_websocket(&origin, "rm_test_fixture"), server);
        let mut client = client.ok().unwrap();
        tokio::time::pause();
        let failure =
            authenticate_desktop(&mut client, "rm_test_fixture", "testing-desktop-token", "")
                .await
                .unwrap_err();
        assert!(failure.retry && failure.message.contains("超时"));
        let raw = relay.next().await.unwrap().unwrap().into_text().unwrap();
        let frame: Value = serde_json::from_str(raw.as_str()).unwrap();
        assert_eq!(frame["type"], "desktop_hello");
        assert!(frame["inviteCode"].is_null());
    }

    #[test]
    fn pairing_storage_failure_never_commits_a_ghost_phone() {
        use std::cell::RefCell;
        for fail_keychain in [true, false] {
            let mut inner = paired_fixture();
            let mut next = inner.persisted.clone();
            let mut new_phone = next.paired_phones[0].clone();
            new_phone.phone_id = "ph_new".into();
            next.paired_phones.push(new_phone);
            let mut keys = inner.secrets.clone();
            keys.phone_keys.insert("ph_new".into(), "new".into());
            let saved_keys = RefCell::new(inner.secrets.clone());
            let disk = serde_json::to_vec(&inner.persisted).unwrap();
            let result = inner.commit_config(
                next,
                Some(keys),
                |_| {
                    assert!(
                        !fail_keychain,
                        "failed keychain must stop before writing metadata"
                    );
                    Err("state write failed".to_owned())
                },
                |keys| {
                    if fail_keychain {
                        return Err("keychain write failed".to_owned());
                    }
                    *saved_keys.borrow_mut() = keys.clone();
                    Ok(())
                },
            );
            assert!(result.is_err());
            assert_eq!(inner.persisted.paired_phones.len(), 2);
            assert!(!inner.secrets.phone_keys.contains_key("ph_new"));
            assert!(!saved_keys.borrow().phone_keys.contains_key("ph_new"));
            let restarted = InnerState {
                persisted: serde_json::from_slice(&disk).unwrap(),
                secrets: saved_keys.into_inner(),
                ..InnerState::default()
            };
            assert!(restarted.accepts_phone("ph_device_a"));
            assert!(!restarted.accepts_phone("ph_new"));
        }
    }

    #[test]
    fn relay_login_without_a_pairing_key_requests_rescan_only_for_that_device() {
        let mut inner = paired_fixture();
        inner.secrets.phone_keys.remove("ph_device_a");
        assert!(RemoteControlManager::build_view(&inner)
            .missing_pairing_key_ids
            .is_empty());
        inner.loaded = true;
        let (tx, mut rx) = mpsc::unbounded_channel();
        inner.outbound_tx = Some(tx);
        let presence = json!({"onlinePhoneIds":["ph_device_a", "ph_device_b", "other"]});
        inner.update_online_phones(&presence);
        let view = RemoteControlManager::build_view(&inner);
        assert_eq!(view.missing_pairing_key_ids, ["ph_device_a"]);
        assert_eq!(view.online_phone_ids, ["ph_device_b"]);
        let notice: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
        assert_eq!(
            notice,
            json!({"type":"pairing_required", "phoneId":"ph_device_a"})
        );
        assert!(rx.try_recv().is_err());
        assert!(!inner.accepts_phone("ph_device_a"));
        assert!(inner.accepts_phone("ph_device_b"));
        assert!(!inner.persisted.paired_phones[0].revoked);

        inner.persisted.paired_phones[0].relay_url = "https://other.example".to_string();
        inner.update_online_phones(&presence);
        assert!(rx.try_recv().is_err());
        inner.persisted.paired_phones[0].relay_url = inner.persisted.relay_url.clone();
        inner
            .secrets
            .phone_keys
            .insert("ph_device_a".into(), "restored".into());
        inner.update_online_phones(&presence);
        assert!(RemoteControlManager::build_view(&inner)
            .missing_pairing_key_ids
            .is_empty());
        assert_eq!(inner.online_phone_ids.len(), 2);
    }

    #[test]
    fn interrupted_pairing_write_prunes_orphan_without_affecting_existing_devices() {
        let mut inner = paired_fixture();
        inner
            .secrets
            .phone_keys
            .insert("ph_new".into(), "orphan".into());
        inner
            .secrets
            .phone_auth_tokens
            .insert("ph_new".into(), "orphan".into());
        assert!(!inner.accepts_phone("ph_new"));
        assert!(inner.prune_unused_credentials());
        assert!(!inner.secrets.phone_keys.contains_key("ph_new"));
        assert!(!inner.secrets.phone_auth_tokens.contains_key("ph_new"));
        assert!(inner.accepts_phone("ph_device_a"));
        assert!(!inner.prune_unused_credentials());
        assert!(decode_secrets(b"unreadable").is_err());
    }

    #[test]
    fn offline_revocation_survives_restart_and_waits_for_matching_receipt() {
        let mut inner = paired_fixture();
        let mut disk = Vec::new();
        let old_keys = inner.secrets.clone();
        inner
            .revoke_local("ph_device_a", |state| {
                disk = serde_json::to_vec(state).unwrap();
                Ok(())
            })
            .unwrap();
        assert!(!inner.secrets.phone_keys.contains_key("ph_device_a"));
        assert!(!inner.secrets.phone_auth_tokens.contains_key("ph_device_a"));
        // Simulate an exit between persisting the tombstone and secret cleanup.
        let mut restarted = InnerState {
            persisted: serde_json::from_slice(&disk).unwrap(),
            secrets: old_keys,
            connection_status: "connected".to_owned(),
            ..InnerState::default()
        };
        assert!(!restarted.accepts_phone("ph_device_a"));
        assert!(restarted.prune_unused_credentials());
        let (tx, mut rx) = mpsc::unbounded_channel();
        restarted.outbound_tx = Some(tx);
        restarted.update_online_phones(
            &json!({"onlinePhoneIds":["ph_device_a","ph_device_b","unknown"]}),
        );
        assert_eq!(
            restarted.online_phone_ids,
            HashSet::from(["ph_device_b".to_owned()])
        );
        assert!(matches!(
            enqueue_web_push(&mut restarted, "test", 1, None, true),
            Err(PushChannelResult {
                status: "revocation_pending",
                ..
            })
        ));
        let relay = restarted.persisted.relay_url.clone();
        restarted.persisted.relay_url = "https://other.example".to_owned();
        restarted.retry_revocations();
        assert!(rx.try_recv().is_err());
        assert!(!restarted
            .acknowledge_revocation("ph_device_a", |_| unreachable!())
            .unwrap());
        restarted.persisted.relay_url = relay;
        for _ in 0..2 {
            restarted.retry_revocations();
            let frame: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
            assert_eq!(
                frame,
                json!({"type":"revoke_phone","phoneId":"ph_device_a","epoch":2})
            );
        }
        assert!(!restarted
            .acknowledge_revocation("ph_device_b", |_| unreachable!())
            .unwrap());
        assert!(restarted
            .acknowledge_revocation("ph_device_a", |_| Err("write failed".into()))
            .is_err());
        assert_eq!(restarted.pending_revocations().count(), 1);
        assert!(restarted
            .acknowledge_revocation("ph_device_a", |state| {
                disk = serde_json::to_vec(state).unwrap();
                Ok(())
            })
            .unwrap());
        restarted.persisted = serde_json::from_slice(&disk).unwrap();
        assert!(!restarted
            .acknowledge_revocation("ph_device_a", |_| unreachable!())
            .unwrap());
        restarted.retry_revocations();
        assert!(rx.try_recv().is_err());
        assert!(restarted.accepts_phone("ph_device_b"));
    }

    #[test]
    fn system_permission_alert_excludes_the_command_even_when_tool_names_are_enabled() {
        let mut inner = paired_fixture();
        let (tx, mut rx) = mpsc::unbounded_channel();
        inner.outbound_tx = Some(tx);
        inner.connection_status = "connected".into();
        inner.persisted.push.include_tool_name = true;
        let private = Some("private-command");
        enqueue_web_push(&mut inner, "system_permission", 42, private, false).unwrap();
        let frame: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
        assert_eq!(frame["event"], "system_permission");
        assert!(frame.get("toolName").is_none());
        assert!(!frame.to_string().contains("private-command"));
        let (_, copy) = push_event_text("system_permission", private, true);
        assert!(copy.contains("Mac") && !copy.contains("private-command"));
    }

    #[tokio::test]
    async fn disabling_disconnects_idle_worker_and_cancels_inflight_notifications() {
        let mut inner = paired_fixture();
        let (tx, mut rx) = mpsc::unbounded_channel();
        inner.outbound_tx = Some(tx.clone());
        inner.connection_status = "connected".into();
        inner.online_phone_ids.insert("ph_device_a".into());
        let (_, pending) = enqueue_web_push(&mut inner, "test", 31, None, true)
            .unwrap()
            .unwrap();
        let frame: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
        assert_eq!(frame["seq"], 31);
        let (held, mut dropped) = oneshot::channel::<()>();
        let worker = tokio::spawn(until_worker_restart(
            inner.worker_cancel.subscribe(),
            async move {
                let _keep_open = held;
                rx.recv().await
            },
        ));
        let cancel = inner.worker_cancel.subscribe();
        tokio::task::yield_now().await;
        inner.persisted.enabled = false;
        inner.cancel_worker();
        assert!(tokio::time::timeout(Duration::from_secs(1), worker)
            .await
            .unwrap()
            .unwrap()
            .is_none());
        assert!(matches!(
            dropped.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        assert!(tx.is_closed());
        assert!(pending.await.is_err());
        assert!(inner.online_phone_ids.is_empty());
        assert!(enqueue_web_push(&mut inner, "test", 32, None, true).is_err());
        assert!(!inner.accepts_phone("ph_device_b"));
        assert!(
            until_worker_restart(cancel, async { panic!("stale notification ran") })
                .await
                .is_none()
        );
        inner.persisted.enabled = true;
        assert_eq!(
            until_worker_restart(inner.worker_cancel.subscribe(), async { 42 }).await,
            Some(42)
        );
    }

    #[test]
    fn notification_reports_distinguish_acceptance_no_subscription_and_partial_failure() {
        for (sent, failed, status) in [
            (0, 0, "no_subscription"),
            (0, 1, "failed"),
            (2, 1, "partial"),
            (3, 0, "accepted"),
        ] {
            let ack = WebPushAck {
                request_id: "reply".into(),
                sent,
                failed,
            };
            let report = PushChannelResult::from_web(ack);
            assert_eq!(report.status, status);
            assert_eq!((report.sent, report.failed), (sent, failed));
        }
        for (code, expected) in [
            (202, "accepted"),
            (301, "failed"),
            (403, "failed"),
            (500, "failed"),
        ] {
            let report = PushChannelResult::from_http("ntfy", Ok(code));
            assert_eq!(report.status, expected);
            assert_eq!(report.http_status, Some(code));
        }
        let error = PushChannelResult::from_http("Bark", Err("private-url".into()));
        assert_eq!(error.status, "failed");
        assert!(!serde_json::to_string(&error)
            .unwrap()
            .contains("private-url"));
    }

    #[test]
    fn e2ee_roundtrip_and_aad_replay_protection() {
        let secret = [42u8; 32];
        let prefix = [1u8, 2, 3, 4];
        let room_id = "rm_test_room_123456";
        let phone_id = "ph_test_phone_123";
        let plaintext = br#"{"type":"send_instruction","text":"hello"}"#;

        let frame = encrypt_cipher_frame(
            &secret, room_id, "phone", phone_id, "c2d", 1, 1, prefix, false, plaintext,
        )
        .unwrap();

        let decrypted =
            decrypt_cipher_frame(&secret, room_id, "phone", phone_id, "c2d", 0, false, &frame)
                .unwrap();
        assert_eq!(decrypted, plaintext);

        // Replay rejected
        assert_eq!(
            decrypt_cipher_frame(&secret, room_id, "phone", phone_id, "c2d", 1, false, &frame)
                .unwrap_err(),
            "replay_or_out_of_order"
        );

        // Wrong direction / AAD mismatch rejected
        assert_eq!(
            decrypt_cipher_frame(&secret, room_id, "phone", phone_id, "d2c", 0, false, &frame)
                .unwrap_err(),
            "cipher_header_mismatch"
        );

        // Tampered epoch fails AEAD tag check
        let mut tampered = frame.clone();
        tampered.epoch = 99;
        assert_eq!(
            decrypt_cipher_frame(&secret, room_id, "phone", phone_id, "c2d", 0, false, &tampered)
                .unwrap_err(),
            "decryption_failed"
        );
    }

    #[test]
    fn cross_runtime_known_vector_matches_web_crypto_contract() {
        let mut secret = [0u8; 32];
        for (i, b) in secret.iter_mut().enumerate() {
            *b = i as u8;
        }
        let room_id = "rm_vector_room_0001";
        let key_c2d = derive_aes256_key(&secret, room_id, "c2d", false).unwrap();
        let key_d2c = derive_aes256_key(&secret, room_id, "d2c", false).unwrap();
        assert_ne!(key_c2d, key_d2c);
        assert_eq!(
            build_cipher_aad(1, room_id, "phone", "ph_01", "c2d", 7, 2),
            "v1|rm_vector_room_0001|phone|ph_01|c2d|7|2"
        );
        let frame = encrypt_cipher_frame(
            &secret,
            room_id,
            "phone",
            "ph_01",
            "c2d",
            7,
            2,
            [0x10, 0x20, 0x30, 0x40],
            false,
            br#"{"ok":true}"#,
        )
        .unwrap();
        let out = decrypt_cipher_frame(&secret, room_id, "phone", "ph_01", "c2d", 6, false, &frame)
            .unwrap();
        assert_eq!(out, br#"{"ok":true}"#);
    }

    #[test]
    fn relay_is_unconfigured_until_the_user_provides_an_origin() {
        assert!(PersistedRemoteState::default().relay_url.is_empty());
        let missing: PersistedRemoteState = serde_json::from_str("{}").unwrap();
        assert!(missing.relay_url.is_empty());
        assert!(!missing.enabled);
        let saved: PersistedRemoteState =
            serde_json::from_str(r#"{"relayUrl":"https://relay.example.org"}"#).unwrap();
        assert_eq!(saved.relay_url, "https://relay.example.org");
    }

    #[test]
    fn build_ws_url_validates_public_and_local_endpoints() {
        let (pub_ws, is_local) = build_ws_url(
            "https://main-remote-relay.example.workers.dev",
            "rm_valid_room_1234",
        )
        .unwrap();
        assert!(!is_local);
        assert!(pub_ws.starts_with("wss://main-remote-relay.example.workers.dev/ws?"));

        let (local_ws, is_local) =
            build_ws_url("http://127.0.0.1:8787", "rm_valid_room_1234").unwrap();
        assert!(is_local);
        assert!(local_ws.starts_with("ws://127.0.0.1:8787/ws?"));

        assert!(build_ws_url("http://remote.mstudiohub.com", "rm_valid_room_1234").is_err());
        assert!(build_ws_url("https://169.254.169.254", "rm_valid_room_1234").is_err());
    }

    #[test]
    fn redact_audit_text_strips_fragments_and_tokens() {
        let raw = "https://remote.mstudiohub.com/#r=abc&t=secret&pk=key123";
        let clean = redact_audit_text(raw);
        assert!(!clean.contains("secret"));
        assert!(!clean.contains("key123"));
        assert!(clean.contains("#[REDACTED]"));

        let tok = "connect failed pairingToken=my_secret_value";
        assert!(!redact_audit_text(tok).contains("my_secret_value"));
    }

    #[test]
    fn qr_svg_generation_succeeds_for_pairing_url() {
        let url =
            "https://remote.mstudiohub.com/#r=rm_123456789012&t=tok_1234567890&pk=key_1234567890";
        let code = QrCode::new(url.as_bytes()).unwrap();
        let svg_out = code.render::<svg::Color>().min_dimensions(200, 200).build();
        assert!(svg_out.contains("<svg"));
    }

    #[test]
    fn phone_seq_state_is_strictly_monotonic_across_restarts() {
        let mut first = PhoneSeqState::new();
        let (_, seq1) = first.next_outbound();
        let (_, seq2) = first.next_outbound();
        assert!(seq2 > seq1);

        std::thread::sleep(std::time::Duration::from_millis(2));
        let mut restarted = PhoneSeqState::new();
        let (_, seq3) = restarted.next_outbound();
        assert!(seq3 > seq2);
        assert!(seq3 < (1u64 << 53));

        // Duplicate seq must still be rejected by replay protection.
        let secret = [7u8; 32];
        let frame = encrypt_cipher_frame(
            &secret,
            "rm_seq_test_0001",
            "desktop",
            "ph_01",
            "d2c",
            seq3,
            1,
            [1, 2, 3, 4],
            false,
            br#"{"ok":true}"#,
        )
        .unwrap();
        assert!(decrypt_cipher_frame(
            &secret,
            "rm_seq_test_0001",
            "desktop",
            "ph_01",
            "d2c",
            seq2,
            false,
            &frame
        )
        .is_ok());
        assert_eq!(
            decrypt_cipher_frame(
                &secret,
                "rm_seq_test_0001",
                "desktop",
                "ph_01",
                "d2c",
                seq3,
                false,
                &frame
            )
            .unwrap_err(),
            "replay_or_out_of_order"
        );
    }
}
