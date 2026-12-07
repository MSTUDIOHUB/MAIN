use super::manual_releases::{read_cache, retain_installed, write_cache, ManualRelease};
use super::presets::{
    godot_version_for_preset, godot_version_minor, godot_version_preset, EngineManualPreset,
    GODOT_DEFAULT_VERSION,
};
use serde::Deserialize;
use std::collections::HashSet;
use std::path::Path;
use url::Url;

pub(crate) const GODOT_RELEASE_SELECTOR: &str =
    "https://app.readthedocs.org/api/v3/projects/godot/versions/?limit=100&format=json";
const CACHE_FILENAME: &str = "godot-releases.json";

pub(crate) fn allows_selector_url(url: &Url) -> bool {
    url.as_str() == GODOT_RELEASE_SELECTOR
}

#[derive(Deserialize)]
struct PublisherVersion {
    slug: String,
    identifier: String,
    active: bool,
    built: bool,
    hidden: bool,
    urls: PublisherUrls,
}

#[derive(Deserialize)]
struct PublisherUrls {
    documentation: Option<String>,
}

#[derive(Deserialize)]
struct PublisherVersions {
    count: usize,
    next: Option<String>,
    results: Vec<PublisherVersion>,
}

pub(crate) fn parse_release_selector(raw: &str) -> Result<Vec<ManualRelease>, String> {
    let page: PublisherVersions = serde_json::from_str(raw)
        .map_err(|error| format!("KNOWLEDGE_GODOT_RELEASE_SELECTOR_INVALID: {error}"))?;
    if page.next.is_some() || page.count != page.results.len() {
        return Err("KNOWLEDGE_GODOT_RELEASE_SELECTOR_INCOMPLETE".into());
    }
    let mut seen = HashSet::new();
    let releases: Vec<_> = page.results.into_iter().filter_map(|item| {
        if !item.active || !item.built || item.hidden
            || item.identifier != item.slug || godot_version_minor(&item.slug).is_none()
            || item.urls.documentation.as_deref() != Some(&format!("https://docs.godotengine.org/en/{}/", item.slug))
            || !seen.insert(item.slug.clone())
        {
            return None;
        }
        Some(ManualRelease { version: item.slug, channel: None })
    }).collect();
    if releases.is_empty() {
        return Err("KNOWLEDGE_GODOT_RELEASE_SELECTOR_EMPTY".into());
    }
    Ok(releases)
}

fn build_presets(mut releases: Vec<ManualRelease>) -> Vec<EngineManualPreset> {
    if !releases.iter().any(|release| release.version == GODOT_DEFAULT_VERSION) {
        releases.push(ManualRelease { version: GODOT_DEFAULT_VERSION.into(), channel: None });
    }
    releases.sort_by_key(|release| std::cmp::Reverse(godot_version_minor(&release.version)));
    releases.into_iter()
        .map(|release| godot_version_preset(&release.version, release.channel))
        .collect()
}

pub(crate) fn list_presets(app_data_dir: &Path) -> Result<Vec<EngineManualPreset>, String> {
    let mut releases = read_cache(app_data_dir, CACHE_FILENAME).unwrap_or_default();
    let mut seen = HashSet::new();
    releases.retain(|release| godot_version_minor(&release.version).is_some()
        && seen.insert(release.version.clone()));
    if releases.is_empty() {
        retain_installed(app_data_dir, &mut releases, godot_version_for_preset)?;
    }
    Ok(build_presets(releases))
}

pub(crate) fn cache_releases(app_data_dir: &Path, mut releases: Vec<ManualRelease>) -> Result<(), String> {
    retain_installed(app_data_dir, &mut releases, godot_version_for_preset)?;
    write_cache(app_data_dir, CACHE_FILENAME, &releases)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_official_built_numeric_godot_4_releases_are_exposed() {
        let fixture = |slug: &str, identifier: &str, built: bool, documentation: &str| serde_json::json!({
            "slug": slug, "identifier": identifier, "built": built, "active": true, "hidden": false,
            "urls": { "documentation": documentation },
        });
        let json = serde_json::json!({
            "count": 6,
            "next": null,
            "results": [
                fixture("4.6", "4.6", true, "https://docs.godotengine.org/en/4.6/"),
                fixture("4.7", "4.7", true, "https://docs.godotengine.org/en/4.7/"),
                fixture("4.8", "4.8", false, "https://docs.godotengine.org/en/4.8/"),
                fixture("4.9", "master", true, "https://docs.godotengine.org/en/latest/"),
                fixture("latest", "master", true, "https://docs.godotengine.org/en/latest/"),
                fixture("3.6", "3.6", true, "https://docs.godotengine.org/en/3.6/"),
            ],
        });
        let presets = build_presets(parse_release_selector(&json.to_string()).unwrap());
        assert_eq!(presets.iter().map(|preset| preset.preset_id.as_str()).collect::<Vec<_>>(),
            ["godot", "godot-4.6"]);
        assert_eq!(presets[1].documentation_version, "Godot 4.6");
        assert!(parse_release_selector(r#"{"count":1,"next":"https://example.invalid","results":[]}"#).is_err());
    }

    #[test]
    fn offline_cache_retains_installed_versions() {
        let root = tempfile::tempdir().unwrap();
        let base = super::super::ensure_preset_knowledge_base(root.path(), &godot_version_preset("4.6", None)).unwrap();
        assert_eq!(base.id, "kb_preset_godot-4_6");
        super::super::unity_releases::cache_releases(root.path(), vec![ManualRelease {
            version: "6000.6".into(),
            channel: Some("Current".into()),
        }]).unwrap();
        cache_releases(root.path(), vec![ManualRelease { version: "4.7".into(), channel: None }]).unwrap();
        let presets = list_presets(root.path()).unwrap();
        assert_eq!(presets.iter().map(|preset| preset.preset_id.as_str()).collect::<Vec<_>>(),
            ["godot", "godot-4.6"]);
        let all = crate::list_engine_manual_presets_in_app_data(root.path()).unwrap();
        for id in ["unity-6000.6", "unity6", "tuanjie", "ue6_verse", "godot", "godot-4.6"] {
            assert_eq!(all.iter().filter(|preset| preset.preset_id == id).count(), 1);
        }
    }
}
