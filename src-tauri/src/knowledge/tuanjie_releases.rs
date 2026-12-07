use super::manual_releases::{self, ManualRelease};
use super::presets::{tuanjie_preset, tuanjie_version_preset, EngineManualPreset};
use regex::Regex;
use serde::Deserialize;
use std::collections::HashSet;
use std::path::Path;
use url::Url;

pub(crate) const TUANJIE_DOCS_ROOT: &str = "https://docs.unity.cn/cn/tuanjiemanual/";
pub(crate) const TUANJIE_RELEASE_SELECTOR: &str =
    "https://docs.unity.cn/cn/tuanjiemanual/StaticFilesManual/js/TuanjieVersionsInfo.js";
pub(crate) const TUANJIE_CURRENT_REFERENCE: &str =
    "https://docs.unity.cn/cn/tuanjiemanual/ScriptReference/Object.html";
const CACHE_FILE: &str = "tuanjie-releases.json";

pub(super) fn version_parts(value: &str) -> Option<(u8, u8)> {
    let (major, minor) = value.split_once('.')?;
    if major.len() > 2 || minor.len() > 2
        || !major.bytes().chain(minor.bytes()).all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    let major: u8 = major.parse().ok()?;
    let minor: u8 = minor.parse().ok()?;
    (major > 0 && value == format!("{major}.{minor}")).then_some((major, minor))
}

pub(super) fn version_for_preset(id: &str) -> Option<&str> {
    let version = id.strip_prefix("tuanjie-")?;
    version_parts(version).map(|_| version)
}

pub(crate) fn versioned_reference(version: &str) -> String {
    format!("{TUANJIE_DOCS_ROOT}{version}/ScriptReference/Object.html")
}

pub(crate) fn allows_release_url(url: &Url) -> bool {
    if url.scheme() != "https" || url.host_str() != Some("docs.unity.cn")
        || !url.username().is_empty() || url.password().is_some() || url.port().is_some()
        || url.query().is_some() || url.fragment().is_some()
    {
        return false;
    }
    if matches!(url.as_str(), TUANJIE_RELEASE_SELECTOR | TUANJIE_CURRENT_REFERENCE) {
        return true;
    }
    let Some((version, leaf)) = url.path().strip_prefix("/cn/tuanjiemanual/").and_then(|path| path.split_once('/')) else {
        return false;
    };
    version_parts(version).is_some() && leaf == "ScriptReference/Object.html"
}

pub(crate) fn published_version(html: &str) -> Option<&str> {
    let marker = Regex::new(r#"(?is)<div\b[^>]*\bid=["']VersionNumber["'][^>]*>\s*Version:\s*<b>\s*([0-9]+(?:\.[0-9]+){1,2})\s*</b>"#).unwrap();
    marker.captures(html)?.get(1).map(|version| version.as_str())
}

pub(crate) fn published_release(html: &str) -> Option<&str> {
    let version = published_version(html)?;
    let family_end = version.match_indices('.').nth(1).map_or(version.len(), |(index, _)| index);
    let family = &version[..family_end];
    version_parts(family).map(|_| family)
}

pub(crate) fn exact_release_from_url(url: &str) -> Option<&str> {
    let (version, _) = url.strip_prefix(TUANJIE_DOCS_ROOT)?.split_once('/')?;
    version_parts(version).map(|_| version)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PublisherVersions {
    supported: Vec<PublisherVersion>,
    #[serde(default)]
    not_supported: Vec<PublisherVersion>,
}

#[derive(Deserialize)]
struct PublisherVersion {
    major: String,
}

pub(crate) fn parse_release_selector(source: &str) -> Result<Vec<ManualRelease>, String> {
    // This publisher asset is a JavaScript assignment to a JSON object. Parse
    // the object as data and reject any trailing executable content.
    let source = source.trim_start_matches('\u{feff}').trim();
    let (name, payload) = source.split_once('=').ok_or("KNOWLEDGE_TUANJIE_SELECTOR_INVALID")?;
    if name.trim() != "TuanjieVersionsInfo" {
        return Err("KNOWLEDGE_TUANJIE_SELECTOR_INVALID".into());
    }
    let payload = payload.trim().strip_suffix(';').unwrap_or(payload.trim());
    let publisher: PublisherVersions = serde_json::from_str(payload)
        .map_err(|_| "KNOWLEDGE_TUANJIE_SELECTOR_INVALID".to_string())?;
    let mut seen = HashSet::new();
    let releases = publisher.supported.into_iter().map(|item| (item, "Supported"))
        .chain(publisher.not_supported.into_iter().map(|item| (item, "Legacy")))
        .filter_map(|(item, channel)| {
            version_parts(&item.major)?;
            seen.insert(item.major.clone()).then_some(ManualRelease {
                version: item.major,
                channel: Some(channel.into()),
            })
        }).collect::<Vec<_>>();
    if releases.is_empty() {
        return Err("KNOWLEDGE_TUANJIE_SELECTOR_EMPTY".into());
    }
    Ok(releases)
}

pub(crate) fn mark_current(releases: &mut Vec<ManualRelease>, version: &str) {
    if let Some(release) = releases.iter_mut().find(|release| release.version == version) {
        release.channel = Some("Current".into());
    } else {
        releases.push(ManualRelease { version: version.into(), channel: Some("Current".into()) });
    }
}

pub(crate) fn cache_releases(app_data_dir: &Path, releases: &[ManualRelease]) -> Result<(), String> {
    manual_releases::write_cache(app_data_dir, CACHE_FILE, releases)
}

pub(crate) fn list_presets(app_data_dir: &Path) -> Result<Vec<EngineManualPreset>, String> {
    let mut releases = manual_releases::read_cache(app_data_dir, CACHE_FILE).unwrap_or_default();
    let mut seen = HashSet::new();
    releases.retain(|release| {
        version_parts(&release.version).is_some()
            && matches!(release.channel.as_deref(), None | Some("Supported" | "Legacy" | "Current"))
            && seen.insert(release.version.clone())
    });
    manual_releases::retain_installed(app_data_dir, &mut releases, version_for_preset)?;
    releases.sort_by_key(|release| std::cmp::Reverse(version_parts(&release.version)));
    let mut presets = vec![tuanjie_preset()];
    presets.extend(releases.into_iter().map(|release| tuanjie_version_preset(&release.version, release.channel)));
    Ok(presets)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_official_assignment_with_supported_and_legacy_releases() {
        let source = r#"TuanjieVersionsInfo = {
            "supported": [{"major":"1.10","minor":0},{"major":"1.0"},{"major":"1.01"}],
            "notSupported": [{"major":"1.9"},{"major":"1.0"}]
        };"#;
        let mut releases = parse_release_selector(source).unwrap();
        let new_reference = r#"<div class="toggle version-number" id="VersionNumber">Version: <b>1.11 </b></div>"#;
        mark_current(&mut releases, published_release(new_reference).unwrap());
        let compact: Vec<_> = releases.iter().map(|release| (release.version.as_str(), release.channel.as_deref())).collect();
        assert_eq!(compact, [
            ("1.10", Some("Supported")), ("1.0", Some("Supported")),
            ("1.9", Some("Legacy")), ("1.11", Some("Current")),
        ]);
        assert!(parse_release_selector(&format!("{source} runSomething();")).is_err());
    }

    #[test]
    fn preserves_an_installed_version_when_it_leaves_the_selector() {
        let data = tempfile::tempdir().unwrap();
        let path = data.path();
        let prior = tuanjie_version_preset("1.9", None);
        let base = super::super::ensure_preset_knowledge_base(path, &prior).unwrap();
        assert_eq!(base.preset_id.as_deref(), Some("tuanjie-1.9"));
        cache_releases(path, &[ManualRelease { version: "1.11".into(), channel: Some("Current".into()) }]).unwrap();
        let ids: Vec<_> = list_presets(path).unwrap().into_iter().map(|preset| preset.preset_id).collect();
        assert_eq!(ids, ["tuanjie", "tuanjie-1.11", "tuanjie-1.9"]);
    }

    #[test]
    fn release_fetches_stay_on_the_official_selector_and_exact_reference_pages() {
        for accepted in [TUANJIE_RELEASE_SELECTOR, TUANJIE_CURRENT_REFERENCE, "https://docs.unity.cn/cn/tuanjiemanual/1.11/ScriptReference/Object.html"] {
            assert!(allows_release_url(&Url::parse(accepted).unwrap()));
        }
        for rejected in [
            "https://docs.unity.cn/cn/tuanjiemanual/1.11/Manual/Object.html",
            "https://docs.unity.cn/cn/tuanjiemanual/1.011/ScriptReference/Object.html",
            "https://unity.cn/cn/tuanjiemanual/1.11/ScriptReference/Object.html",
            "https://docs.unity.cn/cn/tuanjiemanual/1.11/ScriptReference/Object.html?redirect=1",
        ] {
            assert!(!allows_release_url(&Url::parse(rejected).unwrap()));
        }
    }
}
