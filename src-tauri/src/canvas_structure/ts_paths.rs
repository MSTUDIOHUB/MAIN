//! Shared JSONC `tsconfig.json` / `jsconfig.json` path alias resolver for
//! `canvas_impact` and the TypeScript/JavaScript Project Map extractor.
use super::{truncate_utf8, valid_entry, MAX_FILE_BYTES};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    io::Read,
    path::Path,
};

pub(crate) const JS_TS_EXTENSIONS: &[&str] =
    &["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];
const MAX_EXTENDS_HOPS: usize = 3;

pub(crate) fn is_js_ts_file(path: &str) -> bool {
    path.rsplit_once('.')
        .is_some_and(|(_, ext)| {
            JS_TS_EXTENSIONS
                .iter()
                .any(|known| known.eq_ignore_ascii_case(ext))
        })
}

#[derive(Debug, Default, Clone)]
pub(crate) struct TsPathConfig {
    pub base_url: Option<String>,
    pub paths: Vec<(String, Vec<String>)>,
    pub config_digests: Vec<(String, String)>,
}

fn read_config_bytes(root: &Path, rel_path: &str) -> Option<Vec<u8>> {
    if !valid_entry(rel_path) {
        return None;
    }
    let abs = root.join(rel_path);
    if abs.canonicalize().ok().as_deref() != Some(&abs) {
        return None;
    }
    let file = crate::open_regular_workspace_file(rel_path, root).ok()?;
    if file.metadata().ok()?.len() > MAX_FILE_BYTES as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    file.take((MAX_FILE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() <= MAX_FILE_BYTES && !bytes.contains(&0)).then_some(bytes)
}

/// Strip `//` line comments, `/* ... */` block comments, and trailing commas
/// outside JSON string literals so `tsconfig.json` / `jsconfig.json` parse cleanly.
pub(crate) fn strip_jsonc(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut no_comments = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let mut in_string = false;
    let mut escaped = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            no_comments.push(b);
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' {
            in_string = true;
            no_comments.push(b);
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() {
            if bytes[i + 1] == b'/' {
                i += 2;
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            if bytes[i + 1] == b'*' {
                i += 2;
                while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                    if bytes[i] == b'\n' {
                        no_comments.push(b'\n');
                    }
                    i += 1;
                }
                i = (i + 2).min(bytes.len());
                continue;
            }
        }
        no_comments.push(b);
        i += 1;
    }

    // Remove trailing commas immediately before `}` or `]` outside strings.
    let mut out = Vec::with_capacity(no_comments.len());
    let mut j = 0;
    in_string = false;
    escaped = false;
    while j < no_comments.len() {
        let b = no_comments[j];
        if in_string {
            out.push(b);
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            j += 1;
            continue;
        }
        if b == b'"' {
            in_string = true;
            out.push(b);
            j += 1;
            continue;
        }
        if b == b',' {
            let mut k = j + 1;
            while k < no_comments.len() && no_comments[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < no_comments.len() && matches!(no_comments[k], b'}' | b']') {
                j += 1;
                continue;
            }
        }
        out.push(b);
        j += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub(crate) fn normalize_segments(base_dir: &str, rel: &str) -> Option<String> {
    let cleaned = rel.trim().replace('\\', "/");
    if cleaned.starts_with('/') {
        return None;
    }
    let mut segments: Vec<&str> = if base_dir.is_empty() || base_dir == "." {
        Vec::new()
    } else {
        base_dir.split('/').filter(|s| !s.is_empty() && *s != ".").collect()
    };
    for part in cleaned.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                segments.pop()?;
            }
            seg => segments.push(seg),
        }
    }
    if segments.is_empty() {
        return Some(String::new());
    }
    Some(segments.join("/"))
}

fn parent_dir(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(d, _)| d)
}

fn resolve_extends_path(from_file: &str, raw_extends: &str) -> Option<String> {
    if !raw_extends.starts_with("./") && !raw_extends.starts_with("../") {
        return None;
    }
    let normalized = normalize_segments(parent_dir(from_file), raw_extends)?;
    if normalized.ends_with(".json") {
        Some(normalized)
    } else {
        Some(format!("{normalized}.json"))
    }
}

fn merge_config_file(
    root: &Path,
    rel_path: &str,
    hops_left: usize,
    visited: &mut HashSet<String>,
    config: &mut TsPathConfig,
) {
    if !visited.insert(rel_path.to_owned()) {
        return;
    }
    let Some(bytes) = read_config_bytes(root, rel_path) else {
        return;
    };
    let Ok(raw_text) = std::str::from_utf8(&bytes) else {
        return;
    };
    let stripped = strip_jsonc(raw_text);
    let Ok(value) = serde_json::from_str::<Value>(&stripped) else {
        return;
    };
    config
        .config_digests
        .push((rel_path.to_owned(), format!("{:x}", Sha256::digest(&bytes))));

    if hops_left > 0 {
        if let Some(extends) = value.get("extends").and_then(Value::as_str) {
            if let Some(parent_path) = resolve_extends_path(rel_path, extends) {
                merge_config_file(root, &parent_path, hops_left - 1, visited, config);
            }
        }
    }

    let Some(options) = value.get("compilerOptions").and_then(Value::as_object) else {
        return;
    };
    let cfg_dir = parent_dir(rel_path);
    if let Some(base_url) = options.get("baseUrl").and_then(Value::as_str) {
        if let Some(resolved_base) = normalize_segments(cfg_dir, base_url) {
            config.base_url = Some(resolved_base);
        }
    }
    if let Some(paths_obj) = options.get("paths").and_then(Value::as_object) {
        // Resolve replacement targets relative to `baseUrl` when set, otherwise relative to the config file dir.
        let target_base = options
            .get("baseUrl")
            .and_then(Value::as_str)
            .and_then(|b| normalize_segments(cfg_dir, b))
            .or_else(|| config.base_url.clone())
            .unwrap_or_else(|| cfg_dir.to_owned());
        for (pattern, raw_targets) in paths_obj {
            if pattern.is_empty() || pattern.len() > 192 {
                continue;
            }
            let Some(arr) = raw_targets.as_array() else {
                continue;
            };
            let targets: Vec<String> = arr
                .iter()
                .filter_map(Value::as_str)
                .filter(|t| !t.is_empty() && t.len() <= 256)
                .filter_map(|t| {
                    // Preserve wildcard `*` during base normalization.
                    let placeholder = "__MAIN_TS_PATH_WILDCARD__";
                    let replaced = t.replace('*', placeholder);
                    let norm = normalize_segments(&target_base, &replaced)?;
                    Some(norm.replace(placeholder, "*"))
                })
                .collect();
            if targets.is_empty() {
                continue;
            }
            if let Some(existing) = config.paths.iter_mut().find(|(p, _)| p == pattern) {
                existing.1 = targets;
            } else {
                config.paths.push((pattern.clone(), targets));
            }
        }
    }
}

impl TsPathConfig {
    pub(crate) fn load(root: &Path) -> Self {
        let mut config = Self::default();
        let mut visited = HashSet::new();
        for candidate in ["tsconfig.json", "jsconfig.json"] {
            if root.join(candidate).is_file() {
                merge_config_file(root, candidate, MAX_EXTENDS_HOPS, &mut visited, &mut config);
                break;
            }
        }
        config.config_digests.sort();
        config
    }
}

pub(crate) fn matches_configured_alias(specifier: &str, config: &TsPathConfig) -> bool {
    config.paths.iter().any(|(pattern, _)| {
        if let Some((prefix, suffix)) = pattern.split_once('*') {
            specifier.len() >= prefix.len() + suffix.len()
                && specifier.starts_with(prefix)
                && specifier.ends_with(suffix)
        } else {
            specifier == pattern
        }
    })
}

fn lookup_candidate(path: &str, files: &HashMap<&str, usize>) -> Option<usize> {
    if let Some(&id) = files.get(path) {
        return Some(id);
    }
    if let Some((stem, ext)) = path.rsplit_once('.') {
        let replacements: &[&str] = match ext {
            "js" | "jsx" => &["ts", "tsx"],
            "mjs" => &["mts"],
            "cjs" => &["cts"],
            _ => &[],
        };
        for extension in replacements {
            if let Some(&id) = files.get(format!("{stem}.{extension}").as_str()) {
                return Some(id);
            }
        }
    }
    for suffix in ["", "/index"] {
        for extension in JS_TS_EXTENSIONS {
            if let Some(&id) = files.get(format!("{path}{suffix}.{extension}").as_str()) {
                return Some(id);
            }
        }
    }
    None
}

pub(crate) fn resolve_ts_specifier(
    source: &str,
    specifier: &str,
    files: &HashMap<&str, usize>,
    config: &TsPathConfig,
) -> Option<usize> {
    let spec = specifier.trim();
    if spec.is_empty() {
        return None;
    }
    if spec.starts_with("./") || spec.starts_with("../") {
        let normalized = normalize_segments(parent_dir(source), spec)?;
        return lookup_candidate(&normalized, files);
    }
    // Check `paths` aliases (preferring exact matches, then longest prefix wildcard).
    for (pattern, replacements) in &config.paths {
        if !pattern.contains('*') && spec == pattern {
            for replacement in replacements {
                if let Some(id) = lookup_candidate(replacement, files) {
                    return Some(id);
                }
            }
        }
    }
    let mut wildcards: Vec<(&str, &str, &[String])> = config
        .paths
        .iter()
        .filter_map(|(pattern, replacements)| {
            let (prefix, suffix) = pattern.split_once('*')?;
            Some((prefix, suffix, replacements.as_slice()))
        })
        .collect();
    wildcards.sort_by(|a, b| b.0.len().cmp(&a.0.len()).then(b.1.len().cmp(&a.1.len())));
    for (prefix, suffix, replacements) in wildcards {
        if spec.len() >= prefix.len() + suffix.len()
            && spec.starts_with(prefix)
            && spec.ends_with(suffix)
        {
            let matched = &spec[prefix.len()..spec.len() - suffix.len()];
            for replacement in replacements {
                let candidate = replacement.replacen('*', matched, 1);
                if let Some(normalized) = normalize_segments("", &candidate) {
                    if let Some(id) = lookup_candidate(&normalized, files) {
                        return Some(id);
                    }
                }
            }
        }
    }
    if let Some(base) = config.base_url.as_deref() {
        if let Some(normalized) = normalize_segments(base, spec) {
            if let Some(id) = lookup_candidate(&normalized, files) {
                return Some(id);
            }
        }
    }
    None
}

/// Normalize a short label to valid ASCII/UTF-8 text without control characters.
#[allow(dead_code)]
pub(crate) fn clean_symbol_label(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    truncate_utf8(cleaned.trim(), 192).trim().to_owned()
}
