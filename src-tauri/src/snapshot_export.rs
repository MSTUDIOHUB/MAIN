//! Save an immutable snapshot. Neither a model nor a message supplies a destination.
use std::{fs, io::Write, path::Path};
use tauri::ipc::{InvokeBody, Request};
use tauri_plugin_dialog::DialogExt;

pub(crate) fn write_selected(path: &Path, format: &str, data: &[u8]) -> Result<(), String> {
    if !path.is_absolute()
        || !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case(format))
    {
        return Err(format!("Choose a file with the .{format} extension."));
    }
    let parent = path.parent().ok_or("Invalid export path")?;
    let exists = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => true,
        Ok(_) => return Err("Choose a regular file, not a directory or symbolic link.".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(e.to_string()),
    };
    // Never truncate a previous export on a short write or a full disk.
    let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    tmp.write_all(data)
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    if exists {
        tmp.persist(path)
    } else {
        tmp.persist_noclobber(path)
    }
    .map(|_| ())
    .map_err(|e| e.error.to_string())
}

pub(crate) fn suggested_stem(encoded: &str) -> String {
    let value = url::form_urlencoded::parse(encoded.as_bytes());
    let mut parts = value.into_owned();
    if let Some((name, rest)) = parts.next() {
        if !name.is_empty()
            && name.chars().count() <= 48
            && rest.is_empty()
            && parts.next().is_none()
            && name
                .chars()
                .all(|c| c.is_alphanumeric() || c == '-' || c == '_')
        {
            return name;
        }
    }
    "model".into()
}

pub(crate) async fn save(
    app: tauri::AppHandle,
    name: String,
    format: &str,
    bytes: &[u8],
) -> Result<Option<String>, String> {
    let default_name = format!("{name}.{format}");
    let (format, data) = (format.to_owned(), bytes.to_vec());
    tauri::async_runtime::spawn_blocking(move || {
        let Some(file) = app
            .dialog()
            .file()
            .add_filter(format.to_uppercase(), &[&format])
            .set_file_name(default_name)
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let path = file.into_path().map_err(|e| e.to_string())?;
        write_selected(&path, &format, &data)?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn valid_snapshot(extension: &str, data: &[u8]) -> bool {
    // PNG attachments use the same size limit as the Canvas vault.
    let limit_mib = if extension == "png" { 16 } else { 8 };
    if data.len() > limit_mib * 1024 * 1024 {
        return false;
    }
    match extension {
        "png" => data.starts_with(b"\x89PNG\r\n\x1a\n") && data.get(12..16) == Some(b"IHDR"),
        "jpg" | "jpeg" => data.starts_with(b"\xff\xd8\xff"),
        "webp" => data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP"),
        "md" | "txt" | "json" | "csv" | "tsv" | "sql" | "svg" => {
            std::str::from_utf8(data).is_ok() && !data.contains(&0)
        }
        _ => false,
    }
}

#[tauri::command]
pub(crate) async fn export_chat_snapshot(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<Option<String>, String> {
    let header = |key: &str| {
        request
            .headers()
            .get(key)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
    };
    let format = header("x-snapshot-format");
    let InvokeBody::Raw(data) = request.body() else {
        return Err("Expected snapshot bytes".into());
    };
    if !valid_snapshot(format, data) {
        return Err("Invalid snapshot type or size (PNG up to 16 MiB, other files up to 8 MiB)".into());
    }
    save(app, suggested_stem(header("x-snapshot-name")), format, data).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn snapshots_only_save_whitelisted_bytes_to_a_selected_file() {
        assert!(!valid_snapshot("png", b"not an image"));
        assert!(!valid_snapshot("app", b"text"));
        assert!(!valid_snapshot("txt", b"x\x00"));
        assert!(valid_snapshot("md", b"hello"));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.md");
        assert!(write_selected(&path, "png", b"bad").is_err());
        write_selected(&path, "md", b"hello").unwrap();
        assert_eq!(fs::read(path).unwrap(), b"hello");
    }
}
