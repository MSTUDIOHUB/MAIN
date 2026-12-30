//! Narrow read path for the media controls in the file panel.
use std::{io::Read, path::Path};

fn read(path: &str, root: &Path) -> Result<Vec<u8>, String> {
    const LIMIT: u64 = 24 * 1024 * 1024;
    let mut bytes = vec![];
    crate::open_regular_workspace_file(path, root)?
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > LIMIT {
        return Err("Media preview limit: 24 MiB".into());
    }
    let valid = match crate::attachment_extension(Path::new(path)).as_str() {
        "wav" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WAVE"),
        "mp3" => {
            bytes.starts_with(b"ID3")
                || (bytes.first() == Some(&0xff) && bytes.get(1).is_some_and(|v| v & 0xe0 == 0xe0))
        }
        "mp4" | "m4a" | "mov" => bytes.get(4..8) == Some(b"ftyp"),
        "ogg" => bytes.starts_with(b"OggS"),
        "flac" => bytes.starts_with(b"fLaC"),
        "webm" => bytes.starts_with(b"\x1a\x45\xdf\xa3"),
        _ => false,
    };
    if !valid {
        return Err("Unsupported or mismatched media".into());
    }
    Ok(bytes)
}

#[tauri::command]
pub(crate) async fn read_workspace_media(
    state: tauri::State<'_, crate::WorkspaceState>,
    workspace: String,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let root = crate::resolve_workspace_root(&state, Some(workspace))?;
    crate::run_file_read_io(move || read(&path, &root))
        .await
        .map(tauri::ipc::Response::new)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn media_requires_regular_in_root_file_and_valid_signature() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let data = b"RIFF0000WAVE";
        std::fs::write(root.join("a.wav"), data).unwrap();
        std::fs::write(root.join("bad.mp4"), data).unwrap();
        assert_eq!(read("a.wav", &root).unwrap(), data);
        assert!(read("bad.mp4", &root).is_err());
        let other = tempfile::tempdir().unwrap();
        let path = other.path().join("a.wav");
        std::fs::write(&path, data).unwrap();
        assert!(read(path.to_str().unwrap(), &root).is_err());
    }
}
