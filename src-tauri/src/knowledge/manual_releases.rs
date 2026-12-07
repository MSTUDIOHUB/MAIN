use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::io::{Read, Write};
use std::path::Path;

const CACHE_LIMIT: u64 = 128 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct ManualRelease {
    pub version: String,
    pub channel: Option<String>,
}

pub(crate) fn read_cache(app_data_dir: &Path, filename: &str) -> Option<Vec<ManualRelease>> {
    let path = super::knowledge_root(app_data_dir).join(filename);
    if !fs::symlink_metadata(&path).ok()?.is_file() {
        return None;
    }
    let mut content = String::new();
    fs::File::open(path).ok()?.take(CACHE_LIMIT + 1).read_to_string(&mut content).ok()?;
    if content.len() as u64 > CACHE_LIMIT {
        return None;
    }
    serde_json::from_str(&content).ok()
}

pub(crate) fn write_cache(app_data_dir: &Path, filename: &str, releases: &[ManualRelease]) -> Result<(), String> {
    let directory = super::knowledge_root(app_data_dir);
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let mut temp = tempfile::NamedTempFile::new_in(&directory).map_err(|error| error.to_string())?;
    serde_json::to_writer(&mut temp, releases).map_err(|error| error.to_string())?;
    temp.flush().and_then(|_| temp.as_file().sync_all()).map_err(|error| error.to_string())?;
    temp.persist(directory.join(filename)).map_err(|error| error.error.to_string())?;
    Ok(())
}

pub(crate) fn retain_installed(
    app_data_dir: &Path,
    releases: &mut Vec<ManualRelease>,
    version_for_preset: fn(&str) -> Option<&str>,
) -> Result<(), String> {
    let mut found: HashSet<_> = releases.iter().map(|release| release.version.clone()).collect();
    for base in super::list_knowledge_bases(app_data_dir)? {
        let Some(version) = base.preset_id.as_deref().and_then(version_for_preset) else { continue };
        if found.insert(version.to_owned()) {
            releases.push(ManualRelease { version: version.to_owned(), channel: None });
        }
    }
    Ok(())
}
