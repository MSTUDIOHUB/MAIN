use super::presets::{
    unity_version_for_preset, unity_version_parts, unity_version_preset,
    EngineManualPreset,
};
use super::manual_releases::{read_cache, write_cache, retain_installed, ManualRelease as UnityRelease};
use regex::Regex;
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashSet;
use std::path::Path;

pub(crate) const UNITY_RELEASE_SELECTOR: &str = "https://docs.unity.com/en-us/engine";
const CACHE_FILENAME: &str = "unity-releases.json";

pub(crate) fn allows_selector_url(url: &url::Url) -> bool {
    if url.scheme() != "https" || url.host_str() != Some("docs.unity.com")
        || url.port().is_some() || !url.username().is_empty() || url.password().is_some()
    {
        return false;
    }
    let Some(mut path) = url.path_segments() else { return false };
    if !path.next().is_some_and(|locale| locale.eq_ignore_ascii_case("en-us"))
        || path.next() != Some("engine")
    {
        return false;
    }
    match path.next() {
        None | Some("") => path.next().is_none(),
        Some(version) if unity_version_parts(version).is_some() => {
            matches!(path.next(), None | Some("" | "script-reference")) && path.next().is_none()
        }
        _ => false,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PublisherVersion {
    version_number: String,
    status: String,
    #[serde(default)]
    tags: Vec<String>,
}

fn valid_channel(channel: &str) -> bool {
    !channel.is_empty() && channel.len() <= 32
        && channel.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b' ' | b'-'))
}

fn selector_versions(value: &Value) -> Option<&Value> {
    match value {
        Value::Object(fields) if value["title"] == "Unity Engine" && value["quickAccess"].is_array() => {
            fields.get("versions")
        }
        Value::Array(items) => items.iter().find_map(selector_versions),
        Value::Object(fields) => fields.values().find_map(selector_versions),
        _ => None,
    }
}

pub(crate) fn parse_release_selector(html: &str) -> Result<Vec<UnityRelease>, String> {
    // The Unity Docs selector publishes structured version props inside the page's Next.js records.
    let records = Regex::new(r"(?s)<script\b[^>]*>\s*self\.__next_f\.push\((.*?)\)\s*;?\s*</script>").unwrap();
    let mut payload = String::new();
    for capture in records.captures_iter(html) {
        let Ok((1, Value::String(record))) = serde_json::from_str::<(u8, Value)>(&capture[1]) else {
            continue;
        };
        payload.push_str(&record);
    }
    let records = payload.lines().filter_map(|record| record.split_once(':'));
    for (_, record) in records {
        let Ok(data) = serde_json::from_str::<Value>(record) else { continue };
        let Some(versions) = selector_versions(&data) else { continue };
        let Ok(versions) = serde_json::from_value::<Vec<PublisherVersion>>(versions.clone()) else { continue };
        let mut seen = HashSet::new();
        let releases: Vec<_> = versions.into_iter().filter_map(|item| {
            if unity_version_parts(&item.version_number).is_none() {
                return None;
            }
            let channel = match item.status.as_str() {
                "supported" => item.tags.into_iter().find(|tag| valid_channel(tag)),
                "unsupported" => Some("Legacy".into()),
                _ => return None,
            };
            seen.insert(item.version_number.clone()).then_some(UnityRelease {
                version: item.version_number,
                channel,
            })
        }).collect();
        if !releases.is_empty() {
            return Ok(releases);
        }
    }
    Err("KNOWLEDGE_UNITY_RELEASE_SELECTOR_UNAVAILABLE".into())
}

fn build_presets(mut releases: Vec<UnityRelease>) -> Vec<EngineManualPreset> {
    if !releases.iter().any(|release| release.version == "6000.0") {
        releases.push(UnityRelease { version: "6000.0".into(), channel: None });
    }
    releases.sort_by_key(|release| std::cmp::Reverse(unity_version_parts(&release.version)));
    releases.into_iter()
        .map(|release| unity_version_preset(&release.version, release.channel))
        .collect()
}

pub(crate) fn list_presets(app_data_dir: &Path) -> Result<Vec<EngineManualPreset>, String> {
    let mut releases = read_cache(app_data_dir, CACHE_FILENAME).unwrap_or_default();
    let mut seen = HashSet::new();
    releases.retain(|release| unity_version_parts(&release.version).is_some()
        && release.channel.as_deref().is_none_or(valid_channel)
        && seen.insert(release.version.clone()));
    if releases.is_empty() {
        retain_installed(app_data_dir, &mut releases, unity_version_for_preset)?;
    }
    Ok(build_presets(releases))
}

pub(crate) fn cache_releases(
    app_data_dir: &Path,
    mut releases: Vec<UnityRelease>,
) -> Result<(), String> {
    retain_installed(app_data_dir, &mut releases, unity_version_for_preset)?;
    write_cache(app_data_dir, CACHE_FILENAME, &releases)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_publisher_selector_and_deduplicates_archived_aliases() {
        let data = serde_json::json!([
            ["$", "$L52", null, {
                "quickAccess": [{"title": "Script Reference", "href": "/engine/6000.0/script-reference"}],
                "versions": [
                    {"versionNumber": "7000.0", "status": "supported", "tags": ["Alpha"]},
                    {"versionNumber": "6000.7", "status": "supported", "tags": ["Beta"]},
                    {"versionNumber": "6000.3", "status": "supported", "tags": ["LTS"]},
                    {"versionNumber": "6000.0", "status": "supported", "tags": ["LTS"]},
                    {"versionNumber": "6000.1", "status": "unsupported"},
                    {"versionNumber": "6000.0", "status": "archived"},
                    {"versionNumber": "2022.3", "status": "archived"},
                    {"versionNumber": "6000.00", "status": "supported", "tags": ["Current"]}
                ],
                "title": "Unity Engine"
            }]
        ]);
        let record = format!("38:{data}\n");
        let (prefix, suffix) = record.split_at(65);
        let html = [prefix, suffix].into_iter().map(|fragment| {
            format!("<script>self.__next_f.push({})</script>", serde_json::json!([1, fragment]))
        }).collect::<String>();
        let presets = build_presets(parse_release_selector(&html).unwrap());
        let versions: Vec<_> = presets.iter().filter(|preset| preset.engine_family == "unity6")
            .map(|preset| (preset.preset_id.as_str(), preset.release_channel.as_deref()))
            .collect();
        assert_eq!(versions, [
            ("unity-7000.0", Some("Alpha")),
            ("unity-6000.7", Some("Beta")),
            ("unity-6000.3", Some("LTS")),
            ("unity-6000.1", Some("Legacy")),
            ("unity6", Some("LTS")),
        ]);
        assert!(parse_release_selector("<script>self.__next_f.push([0])</script>").is_err());
    }

    #[test]
    fn cached_choices_remember_installed_release_across_selector_update() {
        let data = tempfile::tempdir().unwrap();
        let path = data.path();
        let release = |version: &str| UnityRelease { version: version.into(), channel: Some("Current".into()) };
        cache_releases(path, vec![release("6000.3"), release("6000.4")]).unwrap();
        let base = super::super::ensure_preset_knowledge_base(path, &unity_version_preset("6000.3", None)).unwrap();
        assert_eq!(base.id, "kb_preset_unity-6000_3");
        assert_eq!(base.preset_id.as_deref(), Some("unity-6000.3"));
        let legacy = super::super::ensure_preset_knowledge_base(path, &unity_version_preset("6000.0", None)).unwrap();
        assert_eq!(legacy.id, "kb_preset_unity6");
        cache_releases(path, vec![release("6000.7")]).unwrap();
        let presets = list_presets(path).unwrap();
        assert!(presets.iter().any(|preset| preset.preset_id == "unity-6000.3" && preset.release_channel.is_none()));
        assert!(presets.iter().any(|preset| preset.preset_id == "unity-6000.7"));
        assert!(!presets.iter().any(|preset| preset.preset_id == "unity-6000.4"));
        std::fs::remove_file(super::super::knowledge_root(path).join(CACHE_FILENAME)).unwrap();
        assert!(list_presets(path).unwrap().iter().any(|preset| preset.preset_id == "unity-6000.3"));
    }
}
