//! Managed asset vault for canvas nodes that reference files outside the
//! workspace (dropped files, clipboard bytes). Blobs are content-addressed on
//! disk and described by rows in `canvas_assets` inside the canvas SQLite DB.

use crate::canvas_store::{run_storage_io, storage_path, validate_file_path};
use base64::Engine as _;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::AppHandle;

const MAX_IMAGE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_TEXT_BYTES: u64 = 4 * 1024 * 1024;
const MAX_CONTENT_TEXT_BYTES: usize = 512 * 1024;
const PREVIEW_CHARS: usize = 4000;
const MAX_FILE_NAME_CHARS: usize = 120;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CanvasAssetMeta {
    pub asset_id: String,
    pub file_name: String,
    pub mime: String,
    pub asset_kind: String,
    pub size_bytes: u64,
    pub preview_text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CanvasAssetContent {
    pub asset_id: String,
    pub asset_kind: String,
    pub mime: String,
    pub data_url: Option<String>,
    pub text: Option<String>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AssetKind {
    Image,
    Tabular,
    Document,
    Text,
}

impl AssetKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Tabular => "tabular",
            Self::Document => "document",
            Self::Text => "text",
        }
    }

    fn max_bytes(self) -> u64 {
        match self {
            Self::Image => MAX_IMAGE_BYTES,
            _ => MAX_TEXT_BYTES,
        }
    }
}

struct Classified {
    kind: AssetKind,
    mime: &'static str,
    /// Canonical lowercase extension used for the blob file name.
    ext: &'static str,
}

/// Returns true for a 64-character lowercase hexadecimal SHA-256 digest.
pub(crate) fn is_valid_asset_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn asset_error(code: &str, message: impl std::fmt::Display) -> String {
    format!("{code}: {message}")
}

fn detect_image(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(("image/png", "png"))
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some(("image/jpeg", "jpg"))
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some(("image/webp", "webp"))
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(("image/gif", "gif"))
    } else {
        None
    }
}

/// Maps a lowercase extension to a text-like kind, canonical extension and MIME.
fn text_type_for_extension(ext: &str) -> Option<(AssetKind, &'static str, &'static str)> {
    Some(match ext {
        "csv" => (AssetKind::Tabular, "csv", "text/csv"),
        "tsv" => (AssetKind::Tabular, "tsv", "text/tab-separated-values"),
        "md" => (AssetKind::Document, "md", "text/markdown"),
        "markdown" => (AssetKind::Document, "markdown", "text/markdown"),
        "txt" => (AssetKind::Document, "txt", "text/plain"),
        "json" => (AssetKind::Text, "json", "application/json"),
        "yaml" => (AssetKind::Text, "yaml", "application/yaml"),
        "yml" => (AssetKind::Text, "yml", "application/yaml"),
        "xml" => (AssetKind::Text, "xml", "application/xml"),
        "html" => (AssetKind::Text, "html", "text/html"),
        "css" => (AssetKind::Text, "css", "text/css"),
        "js" => (AssetKind::Text, "js", "text/javascript"),
        "jsx" => (AssetKind::Text, "jsx", "text/javascript"),
        "ts" => (AssetKind::Text, "ts", "text/typescript"),
        "tsx" => (AssetKind::Text, "tsx", "text/typescript"),
        "cs" => (AssetKind::Text, "cs", "text/x-csharp"),
        "gd" => (AssetKind::Text, "gd", "text/x-gdscript"),
        "py" => (AssetKind::Text, "py", "text/x-python"),
        "rs" => (AssetKind::Text, "rs", "text/x-rust"),
        "lua" => (AssetKind::Text, "lua", "text/x-lua"),
        "shader" => (AssetKind::Text, "shader", "text/plain"),
        "hlsl" => (AssetKind::Text, "hlsl", "text/plain"),
        "glsl" => (AssetKind::Text, "glsl", "text/plain"),
        "toml" => (AssetKind::Text, "toml", "application/toml"),
        "ini" => (AssetKind::Text, "ini", "text/plain"),
        "cfg" => (AssetKind::Text, "cfg", "text/plain"),
        _ => return None,
    })
}

fn extension_of(file_name: &str) -> Option<String> {
    file_name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .filter(|ext| !ext.is_empty())
}

fn image_extension_matches(ext: &str, canonical: &str) -> bool {
    match canonical {
        "jpg" => matches!(ext, "jpg" | "jpeg"),
        other => ext == other,
    }
}

fn mime_hint_extension(mime: Option<&str>) -> Option<&'static str> {
    let essence = mime?.split(';').next()?.trim().to_ascii_lowercase();
    Some(match essence.as_str() {
        "text/plain" => "txt",
        "text/markdown" => "md",
        "text/csv" => "csv",
        "text/tab-separated-values" => "tsv",
        "application/json" => "json",
        _ => return None,
    })
}

/// Sanitizes a client-provided file name down to a single safe path segment.
fn sanitize_file_name(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base
        .chars()
        .filter(|ch| !ch.is_control())
        .map(|ch| {
            if matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*') {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let trimmed = cleaned
        .trim_matches(|ch: char| ch == '.' || ch.is_whitespace())
        .to_string();
    if trimmed.is_empty() {
        return "asset".into();
    }
    let total = trimmed.chars().count();
    if total <= MAX_FILE_NAME_CHARS {
        return trimmed;
    }
    // Keep the extension when shortening.
    match trimmed.rsplit_once('.') {
        Some((stem, ext)) if ext.chars().count() <= 16 => {
            let keep = MAX_FILE_NAME_CHARS - ext.chars().count() - 1;
            format!("{}.{ext}", stem.chars().take(keep).collect::<String>())
        }
        _ => trimmed.chars().take(MAX_FILE_NAME_CHARS).collect(),
    }
}

fn validate_text(bytes: &[u8]) -> Result<&str, String> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| asset_error("CANVAS_ASSET_UNSUPPORTED", "Text assets must be valid UTF-8."))?;
    if text.contains('\0') {
        return Err(asset_error(
            "CANVAS_ASSET_UNSUPPORTED",
            "Text assets cannot contain NUL bytes.",
        ));
    }
    Ok(text)
}

/// Classifies content from its (sanitized) file name, bytes and optional MIME
/// hint. Returns the possibly-adjusted file name alongside the classification.
fn classify(
    file_name: &str,
    mime_hint: Option<&str>,
    bytes: &[u8],
) -> Result<(String, Classified), String> {
    if bytes.is_empty() {
        return Err(asset_error("CANVAS_ASSET_EMPTY", "The file is empty."));
    }
    let ext = extension_of(file_name);
    let image = detect_image(bytes);

    // Explicit image extension: the magic bytes must agree.
    if let Some(ext_value) = ext.as_deref() {
        if matches!(ext_value, "png" | "jpg" | "jpeg" | "webp" | "gif") {
            let Some((mime, canonical)) = image.filter(|(_, c)| image_extension_matches(ext_value, c))
            else {
                return Err(asset_error(
                    "CANVAS_ASSET_UNSUPPORTED",
                    "The image contents do not match its file type.",
                ));
            };
            return finish_classification(
                file_name.to_string(),
                Classified {
                    kind: AssetKind::Image,
                    mime,
                    ext: canonical,
                },
                bytes,
            );
        }
        if let Some((kind, canonical, mime)) = text_type_for_extension(ext_value) {
            return finish_classification(
                file_name.to_string(),
                Classified {
                    kind,
                    mime,
                    ext: canonical,
                },
                bytes,
            );
        }
    }

    // No usable extension: fall back to magic bytes (e.g. clipboard PNG), then
    // to a textual MIME hint.
    if let Some((mime, canonical)) = image {
        let name = format!("{file_name}.{canonical}");
        return finish_classification(
            name,
            Classified {
                kind: AssetKind::Image,
                mime,
                ext: canonical,
            },
            bytes,
        );
    }
    if let Some(hint_ext) = mime_hint_extension(mime_hint) {
        if let Some((kind, canonical, mime)) = text_type_for_extension(hint_ext) {
            return finish_classification(
                format!("{file_name}.{canonical}"),
                Classified {
                    kind,
                    mime,
                    ext: canonical,
                },
                bytes,
            );
        }
    }
    Err(asset_error(
        "CANVAS_ASSET_UNSUPPORTED",
        "This file type is not supported on the canvas.",
    ))
}

fn finish_classification(
    file_name: String,
    classified: Classified,
    bytes: &[u8],
) -> Result<(String, Classified), String> {
    if bytes.len() as u64 > classified.kind.max_bytes() {
        let limit = classified.kind.max_bytes() / (1024 * 1024);
        return Err(asset_error(
            "CANVAS_ASSET_TOO_LARGE",
            format!("{} assets are limited to {limit} MiB.", classified.kind.as_str()),
        ));
    }
    if classified.kind != AssetKind::Image {
        validate_text(bytes)?;
    }
    Ok((file_name, classified))
}

fn hex_digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn io_error(error: std::io::Error) -> String {
    asset_error("CANVAS_ASSET_IO", error)
}

fn database_error(error: rusqlite::Error) -> String {
    asset_error("CANVAS_STORAGE", error)
}

struct AssetRow {
    meta: CanvasAssetMeta,
    rel_blob_path: String,
}

struct AssetVault {
    canvas_dir: PathBuf,
}

impl AssetVault {
    fn new(canvas_dir: PathBuf) -> Self {
        Self { canvas_dir }
    }

    fn assets_dir(&self) -> PathBuf {
        self.canvas_dir.join("assets")
    }

    fn open_db(&self) -> Result<Connection, String> {
        fs::create_dir_all(&self.canvas_dir).map_err(|error| asset_error("CANVAS_STORAGE", error))?;
        let connection = Connection::open(self.canvas_dir.join("canvas-store.sqlite3"))
            .map_err(database_error)?;
        connection
            .busy_timeout(Duration::from_secs(5))
            .map_err(database_error)?;
        connection
            .execute(
                "CREATE TABLE IF NOT EXISTS canvas_assets (
                    asset_id TEXT PRIMARY KEY NOT NULL,
                    file_name TEXT NOT NULL,
                    mime TEXT NOT NULL,
                    asset_kind TEXT NOT NULL,
                    size_bytes INTEGER NOT NULL,
                    rel_blob_path TEXT NOT NULL,
                    preview_text TEXT,
                    created_at_ms INTEGER NOT NULL
                )",
                [],
            )
            .map_err(database_error)?;
        Ok(connection)
    }

    fn find_row(connection: &Connection, asset_id: &str) -> Result<Option<AssetRow>, String> {
        connection
            .query_row(
                "SELECT file_name, mime, asset_kind, size_bytes, rel_blob_path, preview_text
                 FROM canvas_assets WHERE asset_id = ?1",
                [asset_id],
                |row| {
                    Ok(AssetRow {
                        meta: CanvasAssetMeta {
                            asset_id: asset_id.to_string(),
                            file_name: row.get(0)?,
                            mime: row.get(1)?,
                            asset_kind: row.get(2)?,
                            size_bytes: row.get::<_, i64>(3)?.max(0) as u64,
                            preview_text: row.get(5)?,
                        },
                        rel_blob_path: row.get(4)?,
                    })
                },
            )
            .optional()
            .map_err(database_error)
    }

    fn ingest_bytes(
        &self,
        file_name: &str,
        mime_hint: Option<&str>,
        bytes: &[u8],
    ) -> Result<CanvasAssetMeta, String> {
        if bytes.len() as u64 > MAX_IMAGE_BYTES {
            return Err(asset_error(
                "CANVAS_ASSET_TOO_LARGE",
                "Assets are limited to 16 MiB.",
            ));
        }
        let sanitized = sanitize_file_name(file_name);
        let (file_name, classified) = classify(&sanitized, mime_hint, bytes)?;
        let asset_id = hex_digest(bytes);
        let connection = self.open_db()?;
        if let Some(existing) = Self::find_row(&connection, &asset_id)? {
            // Repair a missing blob (e.g. manual cleanup) without touching metadata.
            let blob = self.blob_path(&existing.rel_blob_path);
            if blob.is_err() || !blob.as_ref().is_ok_and(|path| path.is_file()) {
                self.write_blob(&asset_id, classified.ext, bytes)?;
            }
            return Ok(existing.meta);
        }
        let rel_blob_path = format!("{}/{asset_id}.{}", &asset_id[..2], classified.ext);
        self.write_blob(&asset_id, classified.ext, bytes)?;
        let preview_text: Option<String> = if classified.kind == AssetKind::Image {
            None
        } else {
            Some(validate_text(bytes)?.chars().take(PREVIEW_CHARS).collect())
        };
        connection
            .execute(
                "INSERT OR IGNORE INTO canvas_assets
                 (asset_id, file_name, mime, asset_kind, size_bytes, rel_blob_path, preview_text, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    asset_id,
                    file_name,
                    classified.mime,
                    classified.kind.as_str(),
                    bytes.len() as i64,
                    rel_blob_path,
                    preview_text,
                    now_ms()
                ],
            )
            .map_err(database_error)?;
        Self::find_row(&connection, &asset_id)?
            .map(|row| row.meta)
            .ok_or_else(|| asset_error("CANVAS_STORAGE", "Asset row was not persisted."))
    }

    fn write_blob(&self, asset_id: &str, ext: &str, bytes: &[u8]) -> Result<(), String> {
        let shard = self.assets_dir().join(&asset_id[..2]);
        fs::create_dir_all(&shard).map_err(io_error)?;
        let target = shard.join(format!("{asset_id}.{ext}"));
        if target.symlink_metadata().is_ok_and(|meta| meta.is_file()) {
            return Ok(());
        }
        let temp = shard.join(format!(".tmp-{}-{}", std::process::id(), now_ms()));
        let result = (|| {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temp)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            fs::rename(&temp, &target)
        })();
        if let Err(error) = result {
            let _ = fs::remove_file(&temp);
            return Err(io_error(error));
        }
        Ok(())
    }

    fn ingest_file(&self, source_path: &str) -> Result<CanvasAssetMeta, String> {
        if source_path.trim().is_empty() || source_path.contains('\0') {
            return Err(asset_error("CANVAS_ASSET_SOURCE", "A source file path is required."));
        }
        let path = Path::new(source_path);
        let link_meta = fs::symlink_metadata(path)
            .map_err(|error| asset_error("CANVAS_ASSET_SOURCE", error))?;
        if link_meta.file_type().is_symlink() {
            // Follow only links that resolve (not broken) and stay in the
            // directory that contains the link.
            let resolved = fs::canonicalize(path).map_err(|_| {
                asset_error("CANVAS_ASSET_SYMLINK", "The symbolic link is broken.")
            })?;
            let parent = path
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new("."));
            let parent = fs::canonicalize(parent)
                .map_err(|error| asset_error("CANVAS_ASSET_SOURCE", error))?;
            if !resolved.starts_with(&parent) {
                return Err(asset_error(
                    "CANVAS_ASSET_SYMLINK",
                    "The symbolic link points outside its folder.",
                ));
            }
        }
        let file_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| asset_error("CANVAS_ASSET_SOURCE", "The file name is not valid UTF-8."))?;
        let mut file =
            File::open(path).map_err(|error| asset_error("CANVAS_ASSET_SOURCE", error))?;
        let metadata = file
            .metadata()
            .map_err(|error| asset_error("CANVAS_ASSET_SOURCE", error))?;
        if !metadata.is_file() {
            return Err(asset_error(
                "CANVAS_ASSET_SOURCE",
                "Only regular files can be imported.",
            ));
        }
        if metadata.len() == 0 {
            return Err(asset_error("CANVAS_ASSET_EMPTY", "The file is empty."));
        }
        if metadata.len() > MAX_IMAGE_BYTES {
            return Err(asset_error(
                "CANVAS_ASSET_TOO_LARGE",
                "Assets are limited to 16 MiB.",
            ));
        }
        let mut bytes = Vec::with_capacity(metadata.len() as usize);
        (&mut file)
            .take(MAX_IMAGE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(io_error)?;
        self.ingest_bytes(file_name, None, &bytes)
    }

    /// Resolves a stored relative blob path, guaranteeing it is a regular file
    /// that lives under the assets directory.
    fn blob_path(&self, rel_blob_path: &str) -> Result<PathBuf, String> {
        let invalid = || asset_error("CANVAS_ASSET_INVALID", "The stored asset path is invalid.");
        let rel = Path::new(rel_blob_path);
        if rel_blob_path.is_empty()
            || rel_blob_path.contains('\\')
            || !rel
                .components()
                .all(|component| matches!(component, Component::Normal(_)))
        {
            return Err(invalid());
        }
        let root = fs::canonicalize(self.assets_dir()).map_err(|_| invalid())?;
        let candidate = self.assets_dir().join(rel);
        let meta = fs::symlink_metadata(&candidate).map_err(|_| invalid())?;
        if !meta.is_file() {
            return Err(invalid());
        }
        let resolved = fs::canonicalize(&candidate).map_err(|_| invalid())?;
        if !resolved.starts_with(&root) {
            return Err(invalid());
        }
        Ok(resolved)
    }

    fn require_row(&self, asset_id: &str) -> Result<AssetRow, String> {
        if !is_valid_asset_id(asset_id) {
            return Err(asset_error("CANVAS_ASSET_INVALID", "Invalid asset id."));
        }
        let connection = self.open_db()?;
        Self::find_row(&connection, asset_id)?
            .ok_or_else(|| asset_error("CANVAS_ASSET_NOT_FOUND", "The asset does not exist."))
    }

    fn read_content(&self, asset_id: &str) -> Result<CanvasAssetContent, String> {
        let row = self.require_row(asset_id)?;
        let blob = self.blob_path(&row.rel_blob_path)?;
        let is_image = row.meta.asset_kind == "image";
        let limit = if is_image {
            MAX_IMAGE_BYTES
        } else {
            (MAX_CONTENT_TEXT_BYTES + 1) as u64
        };
        let mut bytes = Vec::new();
        File::open(&blob)
            .map_err(io_error)?
            .take(limit + 1)
            .read_to_end(&mut bytes)
            .map_err(io_error)?;
        if is_image {
            if bytes.len() as u64 > MAX_IMAGE_BYTES {
                return Err(asset_error("CANVAS_ASSET_TOO_LARGE", "Image exceeds 16 MiB."));
            }
            let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
            return Ok(CanvasAssetContent {
                asset_id: row.meta.asset_id,
                asset_kind: row.meta.asset_kind,
                data_url: Some(format!("data:{};base64,{encoded}", row.meta.mime)),
                mime: row.meta.mime,
                text: None,
                truncated: false,
            });
        }
        let truncated = bytes.len() > MAX_CONTENT_TEXT_BYTES;
        let slice = &bytes[..bytes.len().min(MAX_CONTENT_TEXT_BYTES)];
        let text = match std::str::from_utf8(slice) {
            Ok(text) => text,
            // Only a multi-byte character cut by the cap can fail here.
            Err(error) if truncated => std::str::from_utf8(&slice[..error.valid_up_to()])
                .map_err(|_| asset_error("CANVAS_ASSET_INVALID", "Stored text is not UTF-8."))?,
            Err(_) => {
                return Err(asset_error("CANVAS_ASSET_INVALID", "Stored text is not UTF-8."))
            }
        };
        Ok(CanvasAssetContent {
            asset_id: row.meta.asset_id,
            asset_kind: row.meta.asset_kind,
            mime: row.meta.mime,
            data_url: None,
            text: Some(text.to_string()),
            truncated,
        })
    }

    fn promote(
        &self,
        asset_id: &str,
        workspace: &Path,
        relative_path: &str,
        overwrite: bool,
    ) -> Result<String, String> {
        validate_file_path(relative_path)?;
        let parts: Vec<&str> = relative_path.split(['/', '\\']).collect();
        let normalized = parts.join("/");
        let row = self.require_row(asset_id)?;
        let blob = self.blob_path(&row.rel_blob_path)?;
        let mut bytes = Vec::new();
        File::open(&blob)
            .map_err(io_error)?
            .take(MAX_IMAGE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(io_error)?;

        if bytes.len() as u64 != row.meta.size_bytes || hex_digest(&bytes) != asset_id {
            return Err(asset_error("CANVAS_ASSET_INVALID", "Asset bytes have changed."));
        }
        let workspace = fs::canonicalize(workspace)
            .map_err(|error| asset_error("CANVAS_ASSET_TARGET", error))?;
        let escape = || {
            asset_error(
                "CANVAS_ASSET_TARGET",
                "The target path escapes the workspace.",
            )
        };
        let target = parts
            .iter()
            .fold(workspace.clone(), |path, part| path.join(part));
        let parent = target.parent().ok_or_else(escape)?.to_path_buf();

        // Deepest existing ancestor must resolve inside the workspace and be a directory.
        let mut existing = parent.as_path();
        while fs::symlink_metadata(existing).is_err() {
            existing = existing.parent().ok_or_else(escape)?;
        }
        let resolved = fs::canonicalize(existing).map_err(|_| escape())?;
        if !resolved.starts_with(&workspace) || !resolved.is_dir() {
            return Err(escape());
        }
        fs::create_dir_all(&parent).map_err(io_error)?;
        let parent_resolved = fs::canonicalize(&parent).map_err(|_| escape())?;
        if !parent_resolved.starts_with(&workspace) {
            return Err(escape());
        }
        let target = parent_resolved.join(parts.last().copied().ok_or_else(escape)?);

        match fs::symlink_metadata(&target) {
            Ok(meta) => {
                if !overwrite {
                    return Err(asset_error(
                        "CANVAS_ASSET_EXISTS",
                        format!("{normalized} already exists."),
                    ));
                }
                if meta.is_dir() {
                    return Err(asset_error(
                        "CANVAS_ASSET_TARGET",
                        "The target path is a directory.",
                    ));
                }
                // Replace atomically; a symlink is replaced itself, never written through.
                let temp = parent_resolved.join(format!(".canvas-asset-{}.tmp", now_ms()));
                let result = (|| {
                    let mut file = OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .open(&temp)?;
                    file.write_all(&bytes)?;
                    file.sync_all()?;
                    fs::rename(&temp, &target)
                })();
                if let Err(error) = result {
                    let _ = fs::remove_file(&temp);
                    return Err(io_error(error));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let mut file = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&target)
                    .map_err(|error| {
                        if error.kind() == std::io::ErrorKind::AlreadyExists {
                            asset_error(
                                "CANVAS_ASSET_EXISTS",
                                format!("{normalized} already exists."),
                            )
                        } else {
                            io_error(error)
                        }
                    })?;
                file.write_all(&bytes).map_err(io_error)?;
            }
            Err(error) => return Err(io_error(error)),
        }
        Ok(normalized)
    }
}

fn vault_for(app: &AppHandle) -> Result<AssetVault, String> {
    let database = storage_path(app)?;
    let canvas_dir = database
        .parent()
        .ok_or_else(|| asset_error("CANVAS_STORAGE", "Invalid storage path."))?
        .to_path_buf();
    Ok(AssetVault::new(canvas_dir))
}

#[tauri::command]
pub(crate) async fn ingest_canvas_asset_file(
    app: AppHandle,
    source_path: String,
) -> Result<CanvasAssetMeta, String> {
    let vault = vault_for(&app)?;
    run_storage_io(move || vault.ingest_file(&source_path)).await
}

#[tauri::command]
pub(crate) async fn ingest_canvas_asset_bytes(
    app: AppHandle,
    file_name: String,
    mime: Option<String>,
    bytes: Vec<u8>,
) -> Result<CanvasAssetMeta, String> {
    let vault = vault_for(&app)?;
    run_storage_io(move || vault.ingest_bytes(&file_name, mime.as_deref(), &bytes)).await
}

#[tauri::command]
pub(crate) async fn ingest_canvas_image_png(
    app: AppHandle,
    file_name: String,
    data_url: String,
) -> Result<CanvasAssetMeta, String> {
    let vault = vault_for(&app)?;
    run_storage_io(move || {
        let bytes = crate::canvas_image::decode_canvas_png(&data_url)?;
        vault.ingest_bytes(&file_name, Some("image/png"), &bytes)
    })
    .await
}

#[tauri::command]
pub(crate) async fn read_canvas_asset_content(
    app: AppHandle,
    asset_id: String,
) -> Result<CanvasAssetContent, String> {
    let vault = vault_for(&app)?;
    run_storage_io(move || vault.read_content(&asset_id)).await
}

#[tauri::command]
pub(crate) async fn promote_canvas_asset_to_workspace(
    app: AppHandle,
    asset_id: String,
    workspace: String,
    relative_path: String,
    overwrite: Option<bool>,
) -> Result<String, String> {
    let vault = vault_for(&app)?;
    run_storage_io(move || {
        let workspace = crate::canonicalize_workspace_dir(&workspace)?;
        vault.promote(&asset_id, &workspace, &relative_path, overwrite.unwrap_or(false))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";

    fn vault() -> (tempfile::TempDir, AssetVault) {
        let temp = tempfile::tempdir().unwrap();
        let vault = AssetVault::new(temp.path().join("canvas"));
        (temp, vault)
    }

    #[test]
    fn validates_image_magic_bytes() {
        let (_temp, vault) = vault();
        let webp = b"RIFF\x24\0\0\0WEBPVP8 ";
        for (name, bytes, mime) in [
            ("a.png", PNG, "image/png"),
            ("a.jpeg", &b"\xff\xd8\xff\xe0data"[..], "image/jpeg"),
            ("a.JPG", &b"\xff\xd8\xff\xe0data"[..], "image/jpeg"),
            ("a.webp", &webp[..], "image/webp"),
            ("a.gif", &b"GIF89a\x01\0"[..], "image/gif"),
            ("b.gif", &b"GIF87a\x01\0"[..], "image/gif"),
        ] {
            let meta = vault.ingest_bytes(name, None, bytes).unwrap();
            assert_eq!(meta.asset_kind, "image", "{name}");
            assert_eq!(meta.mime, mime, "{name}");
            assert!(meta.preview_text.is_none());
            assert!(is_valid_asset_id(&meta.asset_id));
        }
        // Wrong signature for extension, RIFF that is not WEBP, plain text as png.
        assert!(vault.ingest_bytes("x.png", None, b"\xff\xd8\xff\xe0").is_err());
        assert!(vault.ingest_bytes("x.webp", None, b"RIFF\x24\0\0\0WAVEfmt ").is_err());
        assert!(vault.ingest_bytes("x.png", None, b"plain text").is_err());
        assert!(vault.ingest_bytes("x.gif", None, b"GIF90a").is_err());
    }

    #[test]
    fn detects_clipboard_png_without_extension() {
        let (_temp, vault) = vault();
        let meta = vault
            .ingest_bytes("image", Some("image/png"), PNG)
            .unwrap();
        assert_eq!(meta.asset_kind, "image");
        assert_eq!(meta.mime, "image/png");
        assert_eq!(meta.file_name, "image.png");
        assert!(vault.ingest_bytes("noext", None, b"hello").is_err());
        let text = vault
            .ingest_bytes("pasted", Some("text/plain; charset=utf-8"), b"hello")
            .unwrap();
        assert_eq!(text.asset_kind, "document");
        assert_eq!(text.file_name, "pasted.txt");
    }

    #[test]
    fn ingests_text_and_csv_and_dedupes_by_hash() {
        let (_temp, vault) = vault();
        let csv = vault.ingest_bytes("../../data.CSV", None, b"a,b\n1,2\n").unwrap();
        assert_eq!(csv.asset_kind, "tabular");
        assert_eq!(csv.mime, "text/csv");
        assert_eq!(csv.file_name, "data.CSV");
        assert_eq!(csv.preview_text.as_deref(), Some("a,b\n1,2\n"));
        let again = vault.ingest_bytes("renamed.csv", None, b"a,b\n1,2\n").unwrap();
        assert_eq!(again.asset_id, csv.asset_id);
        assert_eq!(again.file_name, "data.CSV");
        let connection = vault.open_db().unwrap();
        let count: i64 = connection
            .query_row("SELECT COUNT(*) FROM canvas_assets", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1);
        let blob = vault
            .assets_dir()
            .join(&csv.asset_id[..2])
            .join(format!("{}.csv", csv.asset_id));
        assert!(blob.is_file());

        let long = "x".repeat(5000);
        let doc = vault.ingest_bytes("notes.md", None, long.as_bytes()).unwrap();
        assert_eq!(doc.asset_kind, "document");
        assert_eq!(doc.preview_text.unwrap().chars().count(), 4000);
        let code = vault.ingest_bytes("main.RS", None, b"fn main() {}").unwrap();
        assert_eq!(code.asset_kind, "text");
        // Same bytes as the first csv but with a different kind of name -> same asset.
        assert_eq!(
            vault.ingest_bytes("data.tsv", None, b"a,b\n1,2\n").unwrap().asset_id,
            csv.asset_id
        );
    }

    #[test]
    fn rejects_empty_non_utf8_unsupported_and_oversize() {
        let (_temp, vault) = vault();
        assert!(vault.ingest_bytes("a.txt", None, b"").is_err());
        assert!(vault.ingest_bytes("a.txt", None, b"\xff\xfe\xfa").is_err());
        assert!(vault.ingest_bytes("a.txt", None, b"a\0b").is_err());
        assert!(vault.ingest_bytes("a.exe", None, b"MZ").is_err());
        let big_text = vec![b'a'; (MAX_TEXT_BYTES + 1) as usize];
        let error = vault.ingest_bytes("big.csv", None, &big_text).unwrap_err();
        assert!(error.starts_with("CANVAS_ASSET_TOO_LARGE"), "{error}");
        assert!(vault
            .ingest_bytes("ok.csv", None, &big_text[..MAX_TEXT_BYTES as usize])
            .is_ok());
        let mut big_image = PNG.to_vec();
        big_image.resize((MAX_IMAGE_BYTES + 1) as usize, 0);
        let error = vault.ingest_bytes("big.png", None, &big_image).unwrap_err();
        assert!(error.starts_with("CANVAS_ASSET_TOO_LARGE"), "{error}");
        big_image.truncate(MAX_IMAGE_BYTES as usize);
        assert!(vault.ingest_bytes("big.png", None, &big_image).is_ok());
    }

    #[test]
    fn ingests_files_and_rejects_non_regular_sources() {
        let (temp, vault) = vault();
        let source = temp.path().join("source");
        fs::create_dir_all(source.join("folder.csv")).unwrap();
        fs::write(source.join("a.json"), b"{\"a\":1}").unwrap();
        fs::write(source.join("empty.txt"), b"").unwrap();
        let meta = vault.ingest_file(source.join("a.json").to_str().unwrap()).unwrap();
        assert_eq!(meta.asset_kind, "text");
        assert_eq!(meta.file_name, "a.json");
        assert!(vault.ingest_file(source.join("folder.csv").to_str().unwrap()).is_err());
        assert!(vault.ingest_file(source.join("empty.txt").to_str().unwrap()).is_err());
        assert!(vault.ingest_file(source.join("missing.txt").to_str().unwrap()).is_err());
        assert!(vault.ingest_file("").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_broken_and_escaping_symlinks() {
        let (temp, vault) = vault();
        let source = temp.path().join("source");
        let outside = temp.path().join("outside");
        fs::create_dir_all(&source).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.txt"), b"secret").unwrap();
        fs::write(source.join("real.txt"), b"real").unwrap();
        std::os::unix::fs::symlink(outside.join("secret.txt"), source.join("escape.txt")).unwrap();
        std::os::unix::fs::symlink(source.join("nowhere.txt"), source.join("broken.txt")).unwrap();
        std::os::unix::fs::symlink(source.join("real.txt"), source.join("alias.txt")).unwrap();
        assert!(vault.ingest_file(source.join("escape.txt").to_str().unwrap()).is_err());
        assert!(vault.ingest_file(source.join("broken.txt").to_str().unwrap()).is_err());
        assert!(vault.ingest_file(source.join("alias.txt").to_str().unwrap()).is_ok());
    }

    #[test]
    fn reads_content_for_images_and_capped_text() {
        let (_temp, vault) = vault();
        let image = vault.ingest_bytes("p.png", None, PNG).unwrap();
        let content = vault.read_content(&image.asset_id).unwrap();
        assert!(content
            .data_url
            .unwrap()
            .starts_with("data:image/png;base64,"));
        assert!(content.text.is_none() && !content.truncated);

        let small = vault.ingest_bytes("s.md", None, "héllo".as_bytes()).unwrap();
        let content = vault.read_content(&small.asset_id).unwrap();
        assert_eq!(content.text.as_deref(), Some("héllo"));
        assert!(!content.truncated && content.data_url.is_none());

        // Cap lands in the middle of a multi-byte char.
        let mut large = "a".repeat(MAX_CONTENT_TEXT_BYTES - 1);
        large.push_str("éé");
        let big = vault.ingest_bytes("big.txt", None, large.as_bytes()).unwrap();
        let content = vault.read_content(&big.asset_id).unwrap();
        assert!(content.truncated);
        assert_eq!(content.text.unwrap().len(), MAX_CONTENT_TEXT_BYTES - 1);

        assert!(vault.read_content("not-an-id").is_err());
        assert!(vault.read_content(&"0".repeat(64)).is_err());
        assert!(vault.read_content(&"A".repeat(64)).is_err());
    }

    #[test]
    fn rejects_blob_paths_that_escape_the_vault() {
        let (temp, vault) = vault();
        let meta = vault.ingest_bytes("a.txt", None, b"hello").unwrap();
        fs::write(temp.path().join("outside.txt"), b"outside").unwrap();
        let connection = vault.open_db().unwrap();
        for bad in ["../../outside.txt", "/etc/hosts", "..\\x"] {
            connection
                .execute(
                    "UPDATE canvas_assets SET rel_blob_path = ?1 WHERE asset_id = ?2",
                    params![bad, meta.asset_id],
                )
                .unwrap();
            assert!(vault.read_content(&meta.asset_id).is_err(), "{bad}");
        }
    }

    #[test]
    fn project_export_rejects_changed_asset_bytes() {
        let (temp, vault) = vault();
        let image = vault.ingest_bytes("art.png", None, PNG).unwrap();
        let row = vault.require_row(&image.asset_id).unwrap();
        let mut changed = PNG.to_vec();
        changed[0] ^= 1;
        fs::write(vault.blob_path(&row.rel_blob_path).unwrap(), changed).unwrap();
        assert!(vault.promote(&image.asset_id, temp.path(), "out.png", false).is_err());
        assert!(!temp.path().join("out.png").exists());
    }

    #[test]
    fn promotes_to_workspace_with_overwrite_guard() {
        let (temp, vault) = vault();
        let workspace = temp.path().join("project");
        fs::create_dir_all(&workspace).unwrap();
        let first = vault.ingest_bytes("a.md", None, b"first").unwrap();
        let second = vault.ingest_bytes("b.md", None, b"second").unwrap();

        let rel = vault
            .promote(&first.asset_id, &workspace, "docs\\notes/a.md", false)
            .unwrap();
        assert_eq!(rel, "docs/notes/a.md");
        assert_eq!(fs::read(workspace.join("docs/notes/a.md")).unwrap(), b"first");

        let error = vault
            .promote(&second.asset_id, &workspace, "docs/notes/a.md", false)
            .unwrap_err();
        assert!(error.starts_with("CANVAS_ASSET_EXISTS:"), "{error}");
        assert_eq!(fs::read(workspace.join("docs/notes/a.md")).unwrap(), b"first");

        vault
            .promote(&second.asset_id, &workspace, "docs/notes/a.md", true)
            .unwrap();
        assert_eq!(fs::read(workspace.join("docs/notes/a.md")).unwrap(), b"second");

        let image = vault.ingest_bytes("p.png", None, PNG).unwrap();
        vault.promote(&image.asset_id, &workspace, "p.png", false).unwrap();
        assert_eq!(fs::read(workspace.join("p.png")).unwrap(), PNG);
        assert!(vault
            .promote(&"f".repeat(64), &workspace, "x.md", false)
            .is_err());
    }

    #[test]
    fn rejects_promote_traversal_and_bad_paths() {
        let (temp, vault) = vault();
        let workspace = temp.path().join("project");
        fs::create_dir_all(&workspace).unwrap();
        fs::write(workspace.join("file.txt"), b"x").unwrap();
        let meta = vault.ingest_bytes("a.md", None, b"hello").unwrap();
        for bad in [
            "../escape.md",
            "a/../../escape.md",
            "/abs.md",
            "C:\\abs.md",
            "c:/abs.md",
            "bad\0name.md",
            "bad\nname.md",
            "",
            "dir/",
            "./a.md",
            "file.txt/child.md",
        ] {
            assert!(
                vault.promote(&meta.asset_id, &workspace, bad, true).is_err(),
                "{bad:?}"
            );
        }
        assert!(!temp.path().join("escape.md").exists());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_promote_symlink_escapes() {
        let (temp, vault) = vault();
        let workspace = temp.path().join("project");
        let outside = temp.path().join("outside");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, workspace.join("linked")).unwrap();
        let meta = vault.ingest_bytes("a.md", None, b"hello").unwrap();
        assert!(vault
            .promote(&meta.asset_id, &workspace, "linked/a.md", true)
            .is_err());
        assert!(vault
            .promote(&meta.asset_id, &workspace, "linked/new/a.md", true)
            .is_err());
        assert!(!outside.join("a.md").exists());

        // A symlinked target file is replaced itself, never written through.
        fs::write(outside.join("victim.md"), b"victim").unwrap();
        std::os::unix::fs::symlink(outside.join("victim.md"), workspace.join("t.md")).unwrap();
        assert!(vault
            .promote(&meta.asset_id, &workspace, "t.md", false)
            .unwrap_err()
            .starts_with("CANVAS_ASSET_EXISTS:"));
        vault.promote(&meta.asset_id, &workspace, "t.md", true).unwrap();
        assert_eq!(fs::read(outside.join("victim.md")).unwrap(), b"victim");
        assert_eq!(fs::read(workspace.join("t.md")).unwrap(), b"hello");
    }

    #[test]
    fn sanitizes_file_names() {
        assert_eq!(sanitize_file_name("a/b\\c.png"), "c.png");
        assert_eq!(sanitize_file_name("  ..hidden. "), "hidden");
        assert_eq!(sanitize_file_name("we<ir>d:na\"me?.txt"), "we_ir_d_na_me_.txt");
        assert_eq!(sanitize_file_name("../.."), "asset");
        assert_eq!(sanitize_file_name("tab\tname.md"), "tabname.md");
        let long = format!("{}.csv", "x".repeat(300));
        let cleaned = sanitize_file_name(&long);
        assert_eq!(cleaned.chars().count(), MAX_FILE_NAME_CHARS);
        assert!(cleaned.ends_with(".csv"));
    }
}
