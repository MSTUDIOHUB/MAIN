//! Bounded, read-only TypeScript / JavaScript symbol-level Project Map extractor.
//! Uses `tree-sitter-typescript` / `tree-sitter-javascript` and shared `tsconfig.json`
//! path alias resolution (`ts_paths`) to index modules, classes, interfaces, functions,
//! cross-file calls/creations/inheritance/JSX usages, content hashes, and JS/TS tests.
use super::{
    include_component, read_source, truncate_utf8, ts_paths, valid_entry, Relation,
    StructureFile, StructureSnapshot, StructureType, MAX_BYTES, MAX_ENTRIES, MAX_FILES,
    MAX_LINKS, MAX_MEMBERS, MAX_TYPES,
};
use ignore::WalkBuilder;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tree_sitter::{Node, Parser};

const MAX_LABEL_BYTES: usize = 192;

pub(super) fn scan_roots(root: &Path, scope: &str) -> Vec<PathBuf> {
    if !scope.is_empty() {
        return vec![root.join(scope)];
    }
    vec![root.to_owned()]
}

pub(super) fn is_test_file(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower
        .split('/')
        .any(|seg| matches!(seg, "test" | "tests" | "__tests__"))
        || [".test.", ".spec."]
            .iter()
            .any(|marker| lower.rsplit_once('/').map_or(lower.as_str(), |(_, f)| f).contains(marker))
}

fn is_ignored_bundle_or_dts(path: &str, entry: &str) -> bool {
    if path == entry {
        return false;
    }
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".d.ts")
        || lower.ends_with(".d.mts")
        || lower.ends_with(".d.cts")
        || lower.ends_with(".min.js")
        || lower.ends_with(".min.mjs")
        || lower.ends_with(".min.cjs")
}

fn clean_label(raw: &str) -> String {
    let normalized: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    truncate_utf8(normalized.trim(), MAX_LABEL_BYTES)
        .trim()
        .to_owned()
}

fn parent_dir(path: &str) -> String {
    path.rsplit_once('/').map_or_else(String::new, |(d, _)| d.to_owned())
}

fn file_stem(path: &str) -> String {
    let name = path.rsplit_once('/').map_or(path, |(_, n)| n);
    let stem = name.rsplit_once('.').map_or(name, |(s, _)| s);
    let cleaned = clean_label(stem);
    if cleaned.is_empty() {
        clean_label(name)
    } else {
        cleaned
    }
}

fn node_text<'a>(node: Node<'_>, source: &'a [u8]) -> &'a str {
    node.utf8_text(source).unwrap_or_default()
}

fn string_literal_value(node: Node<'_>, source: &[u8]) -> Option<String> {
    match node.kind() {
        "string" => {
            let raw = node_text(node, source);
            if raw.len() >= 2 && raw.starts_with(['\'', '"']) && raw.as_bytes().first() == raw.as_bytes().last() {
                Some(raw[1..raw.len() - 1].to_owned())
            } else {
                None
            }
        }
        "template_string" => {
            // Only static template literals with no interpolation expressions.
            for i in 0..node.named_child_count() {
                if node.named_child(i as u32).is_some_and(|c| c.kind() == "template_substitution") {
                    return None;
                }
            }
            let raw = node_text(node, source);
            raw.strip_prefix('`').and_then(|s| s.strip_suffix('`')).map(str::to_owned)
        }
        _ => None,
    }
}

fn has_local_bin(root: &Path, name: &str) -> bool {
    let bin_dir = root.join("node_modules/.bin");
    bin_dir.join(name).exists() || bin_dir.join(format!("{name}.cmd")).exists()
}

fn detect_runner(
    root: &Path,
    has_node_test_import: bool,
    config_digests: &mut Vec<(String, String)>,
) -> Option<String> {
    let mut pkg_text = String::new();
    if let Some(bytes) = read_source(root, "package.json") {
        config_digests.push(("package.json".into(), format!("{:x}", Sha256::digest(&bytes))));
        if let Ok(text) = std::str::from_utf8(&bytes) {
            pkg_text = text.to_owned();
        }
    }
    if has_local_bin(root, "vitest") && pkg_text.contains("\"vitest\"") {
        return Some("vitest".into());
    }
    if has_local_bin(root, "jest") && pkg_text.contains("\"jest\"") {
        return Some("jest".into());
    }
    if has_node_test_import {
        return Some("node:test".into());
    }
    None
}

fn inventory(root: &Path, data: &mut StructureSnapshot, entry: &str) -> Result<(), String> {
    let mut remaining = MAX_ENTRIES;
    'roots: for dir in scan_roots(root, &data.scope) {
        let walk = WalkBuilder::new(dir)
            .standard_filters(false)
            .parents(false)
            .require_git(false)
            .git_ignore(true)
            .follow_links(false)
            .sort_by_file_name(|a, b| a.cmp(b))
            .max_depth(Some(40))
            .filter_entry(|e| {
                e.depth() == 0
                    || e.file_type().is_some_and(|ty| {
                        !ty.is_symlink() && e.file_name().to_str().is_some_and(include_component)
                    })
            })
            .build();
        for item in walk {
            if remaining == 0 {
                data.truncated = true;
                break 'roots;
            }
            remaining -= 1;
            let Ok(item) = item else {
                data.skipped += 1;
                continue;
            };
            if item.error().is_some() {
                data.skipped += 1;
            }
            if !item.file_type().is_some_and(|ty| ty.is_file()) {
                data.truncated |= item.depth() == 40;
                continue;
            }
            let Some(name) = item.file_name().to_str() else {
                continue;
            };
            if !ts_paths::is_js_ts_file(name) {
                continue;
            }
            let Some(path) = item
                .path()
                .strip_prefix(root)
                .ok()
                .and_then(crate::portable_relative_path)
                .filter(|p| valid_entry(p))
            else {
                data.skipped += 1;
                continue;
            };
            if is_ignored_bundle_or_dts(&path, entry) {
                continue;
            }
            if data.files.len() >= MAX_FILES {
                data.truncated = true;
                continue;
            }
            data.files.push(StructureFile {
                path,
                assembly: None,
                digest: String::new(),
            });
        }
    }
    if data.files.is_empty() {
        return Err("CANVAS_STRUCTURE_EMPTY".into());
    }
    data.files.sort_by_key(|f| f.path != entry);
    if ts_paths::is_js_ts_file(entry) && !data.files.iter().any(|f| f.path == entry) {
        return Err("CANVAS_STRUCTURE_NOT_FOUND".into());
    }
    Ok(())
}

#[derive(Clone)]
struct ImportBinding {
    target_file: usize,
    exported_name: String, // "*" for namespace import, "default" for default import
}

struct PendingRef {
    source_type: usize,
    caller: String,
    kind: Relation,
    line: usize,
    local_name: String,
    member_name: Option<String>, // for `ns.foo()`
}

struct FileInfo {
    module_type: usize,
    imports: HashMap<String, ImportBinding>,
    resolved_imports: Vec<(usize, usize)>, // (target_file, line)
    exports: HashMap<String, (usize, String)>, // export_name -> (type_idx, member_name)
    reexports: Vec<(String, usize, String)>, // (exported_name, target_file, target_export_name)
    star_reexports: Vec<usize>,
    local_types: HashMap<String, usize>, // class/interface name -> type_idx in this file
    refs: Vec<PendingRef>,
}

fn resolve_any_spec(
    source_path: &str,
    spec: &str,
    file_map: &HashMap<&str, usize>,
    ts_config: &ts_paths::TsPathConfig,
    allow_root_direct: bool,
) -> Option<usize> {
    if let Some(id) = ts_paths::resolve_ts_specifier(source_path, spec, file_map, ts_config) {
        return Some(id);
    }
    if allow_root_direct {
        let stripped = spec.trim().trim_start_matches("./").trim_start_matches('/');
        if let Some(&id) = file_map.get(stripped) {
            return Some(id);
        }
    }
    None
}

fn collect_import_statement(
    node: Node<'_>,
    bytes: &[u8],
    source_path: &str,
    file_map: &HashMap<&str, usize>,
    ts_config: &ts_paths::TsPathConfig,
    info: &mut FileInfo,
    has_node_test: &mut bool,
) {
    let Some(src_node) = node.child_by_field_name("source") else {
        return;
    };
    let Some(spec) = string_literal_value(src_node, bytes) else {
        return;
    };
    if spec == "node:test" {
        *has_node_test = true;
        return;
    }
    let Some(target_file) = resolve_any_spec(source_path, &spec, file_map, ts_config, false) else {
        return;
    };
    let line = node.start_position().row + 1;
    info.resolved_imports.push((target_file, line));

    for i in 0..node.named_child_count() {
        let Some(child) = node.named_child(i as u32) else { continue };
        if child.kind() != "import_clause" {
            continue;
        }
        for j in 0..child.named_child_count() {
            let Some(part) = child.named_child(j as u32) else { continue };
            match part.kind() {
                "identifier" => {
                    let local = node_text(part, bytes).to_owned();
                    info.imports.insert(
                        local,
                        ImportBinding {
                            target_file,
                            exported_name: "default".into(),
                        },
                    );
                }
                "namespace_import" => {
                    if let Some(id) = part.named_child(0) {
                        let local = node_text(id, bytes).to_owned();
                        info.imports.insert(
                            local,
                            ImportBinding {
                                target_file,
                                exported_name: "*".into(),
                            },
                        );
                    }
                }
                "named_imports" => {
                    for k in 0..part.named_child_count() {
                        let Some(spec_node) = part.named_child(k as u32) else { continue };
                        if spec_node.kind() != "import_specifier" {
                            continue;
                        }
                        let Some(name_node) = spec_node.child_by_field_name("name") else {
                            continue;
                        };
                        let exported = node_text(name_node, bytes).to_owned();
                        let local = spec_node
                            .child_by_field_name("alias")
                            .map_or_else(|| exported.clone(), |a| node_text(a, bytes).to_owned());
                        info.imports.insert(
                            local,
                            ImportBinding {
                                target_file,
                                exported_name: exported,
                            },
                        );
                    }
                }
                _ => {}
            }
        }
    }
}

fn collect_object_pattern_imports(
    pattern: Node<'_>,
    bytes: &[u8],
    target_file: usize,
    imports: &mut HashMap<String, ImportBinding>,
) {
    for i in 0..pattern.named_child_count() {
        let Some(child) = pattern.named_child(i as u32) else { continue };
        match child.kind() {
            "shorthand_property_identifier_pattern" => {
                let name = node_text(child, bytes).to_owned();
                imports.insert(
                    name.clone(),
                    ImportBinding {
                        target_file,
                        exported_name: name,
                    },
                );
            }
            "pair_pattern" => {
                if let (Some(key), Some(val)) = (
                    child.child_by_field_name("key"),
                    child.child_by_field_name("value"),
                ) {
                    if val.kind() == "identifier" {
                        let exported = node_text(key, bytes).to_owned();
                        let local = node_text(val, bytes).to_owned();
                        imports.insert(
                            local,
                            ImportBinding {
                                target_file,
                                exported_name: exported,
                            },
                        );
                    }
                }
            }
            _ => {}
        }
    }
}

fn is_function_like(node: Node<'_>) -> bool {
    match node.kind() {
        "arrow_function" | "function_expression" | "function" | "generator_function" => true,
        "call_expression" => node
            .child_by_field_name("arguments")
            .and_then(|args| {
                for i in 0..args.named_child_count() {
                    if let Some(arg) = args.named_child(i as u32) {
                        if matches!(
                            arg.kind(),
                            "arrow_function" | "function_expression" | "function" | "generator_function"
                        ) {
                            return Some(arg);
                        }
                    }
                }
                None
            })
            .is_some(),
        _ => false,
    }
}

fn walk_body_refs(
    node: Node<'_>,
    bytes: &[u8],
    source_type: usize,
    caller: &str,
    out: &mut Vec<PendingRef>,
    depth: usize,
) {
    if depth > 64 {
        return;
    }
    match node.kind() {
        "call_expression" => {
            if let Some(func) = node.child_by_field_name("function") {
                let line = node.start_position().row + 1;
                match func.kind() {
                    "identifier" => {
                        let name = node_text(func, bytes);
                        out.push(PendingRef {
                            source_type,
                            caller: caller.to_owned(),
                            kind: Relation::Calls,
                            line,
                            local_name: name.to_owned(),
                            member_name: None,
                        });
                    }
                    "member_expression" => {
                        if let (Some(obj), Some(prop)) = (
                            func.child_by_field_name("object"),
                            func.child_by_field_name("property"),
                        ) {
                            if obj.kind() == "identifier" {
                                out.push(PendingRef {
                                    source_type,
                                    caller: caller.to_owned(),
                                    kind: Relation::Calls,
                                    line,
                                    local_name: node_text(obj, bytes).to_owned(),
                                    member_name: Some(node_text(prop, bytes).to_owned()),
                                });
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        "new_expression" => {
            if let Some(ctor) = node.child_by_field_name("constructor") {
                if ctor.kind() == "identifier" {
                    out.push(PendingRef {
                        source_type,
                        caller: caller.to_owned(),
                        kind: Relation::Creates,
                        line: node.start_position().row + 1,
                        local_name: node_text(ctor, bytes).to_owned(),
                        member_name: None,
                    });
                }
            }
        }
        "jsx_opening_element" | "jsx_self_closing_element" => {
            if let Some(name_node) = node.child_by_field_name("name") {
                let line = node.start_position().row + 1;
                if name_node.kind() == "identifier" {
                    let raw = node_text(name_node, bytes);
                    if raw.bytes().next().is_some_and(|b| b.is_ascii_uppercase()) {
                        out.push(PendingRef {
                            source_type,
                            caller: caller.to_owned(),
                            kind: Relation::Calls,
                            line,
                            local_name: raw.to_owned(),
                            member_name: None,
                        });
                    }
                } else if name_node.kind() == "member_expression" {
                    if let (Some(obj), Some(prop)) = (
                        name_node.child_by_field_name("object"),
                        name_node.child_by_field_name("property"),
                    ) {
                        if obj.kind() == "identifier" {
                            out.push(PendingRef {
                                source_type,
                                caller: caller.to_owned(),
                                kind: Relation::Calls,
                                line,
                                local_name: node_text(obj, bytes).to_owned(),
                                member_name: Some(node_text(prop, bytes).to_owned()),
                            });
                        }
                    }
                }
            }
        }
        _ => {}
    }
    for i in 0..node.named_child_count() {
        if let Some(child) = node.named_child(i as u32) {
            walk_body_refs(child, bytes, source_type, caller, out, depth + 1);
        }
    }
}

fn collect_heritage(
    decl_node: Node<'_>,
    bytes: &[u8],
    source_type: usize,
    out: &mut Vec<PendingRef>,
) {
    for i in 0..decl_node.named_child_count() {
        let Some(child) = decl_node.named_child(i as u32) else { continue };
        match child.kind() {
            "class_heritage" => {
                for j in 0..child.named_child_count() {
                    let Some(clause) = child.named_child(j as u32) else { continue };
                    let rel = match clause.kind() {
                        "extends_clause" => Relation::Inherits,
                        "implements_clause" => Relation::Implements,
                        _ => continue,
                    };
                    collect_heritage_ids(clause, bytes, source_type, rel, out);
                }
            }
            "extends_type_clause" => {
                collect_heritage_ids(child, bytes, source_type, Relation::Inherits, out);
            }
            _ => {}
        }
    }
}

fn collect_heritage_ids(
    clause: Node<'_>,
    bytes: &[u8],
    source_type: usize,
    rel: Relation,
    out: &mut Vec<PendingRef>,
) {
    for i in 0..clause.named_child_count() {
        let Some(item) = clause.named_child(i as u32) else { continue };
        let target_node = match item.kind() {
            "identifier" | "type_identifier" => Some(item),
            "generic_type" => item.child_by_field_name("name"),
            "expression_with_type_arguments" => item.named_child(0),
            _ => None,
        };
        if let Some(id) = target_node {
            if matches!(id.kind(), "identifier" | "type_identifier") {
                out.push(PendingRef {
                    source_type,
                    caller: String::new(),
                    kind: rel,
                    line: id.start_position().row + 1,
                    local_name: node_text(id, bytes).to_owned(),
                    member_name: None,
                });
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn scan_test_calls(
    node: Node<'_>,
    bytes: &[u8],
    file_path: &str,
    runner_hint_node_test: bool,
    suite_stack: &mut Vec<String>,
    module_decl: &mut StructureType,
    module_type_idx: usize,
    members_count: &mut usize,
    truncated: &mut bool,
    refs: &mut Vec<PendingRef>,
    depth: usize,
) {
    if depth > 12 {
        return;
    }
    let call = match node.kind() {
        "expression_statement" => node.named_child(0).filter(|c| c.kind() == "call_expression"),
        "call_expression" => Some(node),
        _ => None,
    };
    if let Some(call) = call {
        if let Some(func) = call.child_by_field_name("function") {
            let (base_name, modified) = match func.kind() {
                "identifier" => (node_text(func, bytes), false),
                "member_expression" => {
                    let obj = func.child_by_field_name("object").map_or("", |n| node_text(n, bytes));
                    (obj, true)
                }
                _ => ("", false),
            };
            if matches!(base_name, "describe" | "test" | "it") {
                if let Some(args) = call.child_by_field_name("arguments") {
                    let arg_count = args.named_child_count();
                    let title_opt = args
                        .named_child(0)
                        .and_then(|n| string_literal_value(n, bytes));
                    let callback_opt = if arg_count >= 2 {
                        args.named_child((arg_count - 1) as u32).filter(|n| {
                            matches!(n.kind(), "arrow_function" | "function_expression" | "function")
                        })
                    } else {
                        None
                    };
                    if let (Some(raw_title), Some(callback)) = (title_opt, callback_opt) {
                        let cleaned_title = clean_label(&raw_title);
                        if !cleaned_title.is_empty() {
                            if base_name == "describe" {
                                suite_stack.push(cleaned_title);
                                if let Some(body) = callback.child_by_field_name("body") {
                                    for i in 0..body.named_child_count() {
                                        if let Some(stmt) = body.named_child(i as u32) {
                                            scan_test_calls(
                                                stmt,
                                                bytes,
                                                file_path,
                                                runner_hint_node_test,
                                                suite_stack,
                                                module_decl,
                                                module_type_idx,
                                                members_count,
                                                truncated,
                                                refs,
                                                depth + 1,
                                            );
                                        }
                                    }
                                }
                                suite_stack.pop();
                                return;
                            } else {
                                let full_title = if suite_stack.is_empty() {
                                    cleaned_title
                                } else {
                                    clean_label(&format!("{} > {}", suite_stack.join(" > "), cleaned_title))
                                };
                                if !full_title.is_empty() && !full_title.contains("::") {
                                    if *members_count < MAX_MEMBERS {
                                        let has_options = arg_count > 2;
                                        let node_ext_ok = !runner_hint_node_test
                                            || matches!(
                                                file_path.rsplit('.').next(),
                                                Some("mjs" | "js" | "cjs")
                                            );
                                        let eligible = !modified && !has_options && node_ext_ok;
                                        let method_idx = module_decl.methods.len();
                                        module_decl
                                            .methods
                                            .push((full_title.clone(), call.start_position().row + 1));
                                        module_decl.method_hashes.push(format!(
                                            "{:x}",
                                            Sha256::digest(&bytes[call.byte_range()])
                                        ));
                                        module_decl
                                            .tests
                                            .push((method_idx, eligible.then_some(0)));
                                        *members_count += 1;
                                        if let Some(body) = callback.child_by_field_name("body") {
                                            walk_body_refs(
                                                body,
                                                bytes,
                                                module_type_idx,
                                                &full_title,
                                                refs,
                                                0,
                                            );
                                        }
                                    } else {
                                        *truncated = true;
                                    }
                                }
                                return;
                            }
                        }
                    }
                }
            }
        }
    }
}

fn resolve_export(
    file_infos: &[FileInfo],
    file_idx: usize,
    export_name: &str,
    hops_left: usize,
) -> Option<(usize, String)> {
    let info = file_infos.get(file_idx)?;
    if let Some(found) = info.exports.get(export_name) {
        return Some(found.clone());
    }
    if hops_left == 0 {
        return None;
    }
    for (exported, target_file, target_export) in &info.reexports {
        if exported == export_name {
            if let Some(found) = resolve_export(file_infos, *target_file, target_export, hops_left - 1) {
                return Some(found);
            }
        }
    }
    for &target_file in &info.star_reexports {
        if let Some(found) = resolve_export(file_infos, target_file, export_name, hops_left - 1) {
            return Some(found);
        }
    }
    None
}

pub(super) fn extract(
    root: &Path,
    entry: &str,
    view: &mut StructureSnapshot,
) -> Result<Vec<(String, String)>, String> {
    inventory(root, view, entry)?;
    let ts_config = ts_paths::TsPathConfig::load(root);
    let mut config_digests = ts_config.config_digests.clone();

    let raw_files = std::mem::take(&mut view.files);
    let mut loaded_files: Vec<(StructureFile, Vec<u8>)> = Vec::new();
    let mut budget = MAX_BYTES;
    let start = Instant::now();
    for mut f in raw_files {
        let Some(bytes) = read_source(root, &f.path) else {
            if f.path == entry {
                return Err("CANVAS_STRUCTURE_NOT_FOUND".into());
            }
            view.skipped += 1;
            continue;
        };
        if bytes.len() > budget || start.elapsed() > Duration::from_secs(15) {
            view.truncated = true;
            break;
        }
        budget -= bytes.len();
        f.digest = format!("{:x}", Sha256::digest(&bytes));
        loaded_files.push((f, bytes));
    }
    if loaded_files.is_empty() {
        return Err("CANVAS_STRUCTURE_EMPTY".into());
    }
    if ts_paths::is_js_ts_file(entry) && !loaded_files.iter().any(|(f, _)| f.path == entry) {
        return Err("CANVAS_STRUCTURE_NOT_FOUND".into());
    }

    let file_map: HashMap<&str, usize> = loaded_files
        .iter()
        .enumerate()
        .map(|(i, (f, _))| (f.path.as_str(), i))
        .collect();

    // Quick pre-scan for `node:test` import so test eligibility matches detected runner.
    let mut has_node_test_import = false;
    for (f, bytes) in &loaded_files {
        if is_test_file(&f.path)
            && std::str::from_utf8(bytes)
                .is_ok_and(|s| s.contains("\"node:test\"") || s.contains("'node:test'"))
        {
            has_node_test_import = true;
            break;
        }
    }
    let runner = detect_runner(root, has_node_test_import, &mut config_digests);
    let runner_is_node_test = runner.as_deref() == Some("node:test");
    view.editor = runner;

    let mut parser = Parser::new();
    let mut file_infos: Vec<FileInfo> = Vec::with_capacity(loaded_files.len());
    let mut members_count = 0usize;

    for (file_idx, (f, bytes)) in loaded_files.iter().enumerate() {
        if view.types.len() >= MAX_TYPES || start.elapsed() > Duration::from_secs(15) {
            view.truncated = true;
            break;
        }
        let lang = match f.path.rsplit('.').next() {
            Some("ts" | "mts" | "cts") => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Some("tsx") => tree_sitter_typescript::LANGUAGE_TSX.into(),
            _ => tree_sitter_javascript::LANGUAGE.into(),
        };
        if parser.set_language(&lang).is_err() {
            if f.path == entry {
                return Err("CANVAS_STRUCTURE_PARSER".into());
            }
            view.skipped += 1;
            continue;
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        let Some(tree) = parser.parse_with_options(
            &mut |i, _| bytes.get(i..).unwrap_or_default(),
            None,
            Some(tree_sitter::ParseOptions::new().progress_callback(
                &mut |_: &tree_sitter::ParseState| {
                    if Instant::now() > deadline {
                        std::ops::ControlFlow::Break(())
                    } else {
                        std::ops::ControlFlow::Continue(())
                    }
                },
            )),
        ) else {
            parser.reset();
            if f.path == entry {
                return Err("CANVAS_STRUCTURE_PARSER".into());
            }
            view.skipped += 1;
            continue;
        };
        if tree.root_node().has_error() {
            view.skipped += 1;
        }

        let stored_file_idx = view.files.len();
        let file_path = f.path.clone();
        let namespace = clean_label(&parent_dir(&file_path));
        let mod_name = file_stem(&file_path);
        view.files.push(f.clone());

        let module_type_idx = view.types.len();
        let mut module_decl = StructureType {
            file: stored_file_idx,
            line: 1,
            namespace: namespace.clone(),
            name: mod_name,
            arity: 0,
            kind: "module".into(),
            methods: Vec::new(),
            method_hashes: Vec::new(),
            tests: Vec::new(),
            tags: Vec::new(),
        };
        let mut info = FileInfo {
            module_type: module_type_idx,
            imports: HashMap::new(),
            resolved_imports: Vec::new(),
            exports: HashMap::new(),
            reexports: Vec::new(),
            star_reexports: Vec::new(),
            local_types: HashMap::new(),
            refs: Vec::new(),
        };
        let mut extra_types: Vec<StructureType> = Vec::new();
        let is_test = is_test_file(&file_path);
        let root_node = tree.root_node();

        // Sub-pass A: collect imports first so local references resolve regardless of statement order.
        for i in 0..root_node.named_child_count() {
            let Some(stmt) = root_node.named_child(i as u32) else { continue };
            match stmt.kind() {
                "import_statement" => {
                    collect_import_statement(
                        stmt,
                        bytes,
                        &file_path,
                        &file_map,
                        &ts_config,
                        &mut info,
                        &mut has_node_test_import,
                    );
                }
                "lexical_declaration" | "variable_declaration" => {
                    for j in 0..stmt.named_child_count() {
                        let Some(declarator) = stmt.named_child(j as u32) else { continue };
                        if declarator.kind() != "variable_declarator" {
                            continue;
                        }
                        let (Some(name_node), Some(value_node)) = (
                            declarator.child_by_field_name("name"),
                            declarator.child_by_field_name("value"),
                        ) else {
                            continue;
                        };
                        if value_node.kind() != "call_expression" {
                            continue;
                        }
                        let Some(callee) = value_node.child_by_field_name("function") else {
                            continue;
                        };
                        let callee_name = node_text(callee, bytes);
                        let is_require = callee.kind() == "identifier" && callee_name == "require";
                        if !is_require && !is_test {
                            continue;
                        }
                        let Some(args) = value_node.child_by_field_name("arguments") else {
                            continue;
                        };
                        if args.named_child_count() != 1 {
                            continue;
                        }
                        let Some(spec) = args
                            .named_child(0)
                            .and_then(|n| string_literal_value(n, bytes))
                        else {
                            continue;
                        };
                        if spec == "node:test" {
                            has_node_test_import = true;
                            continue;
                        }
                        let Some(target_file) =
                            resolve_any_spec(&file_path, &spec, &file_map, &ts_config, is_test && !is_require)
                        else {
                            continue;
                        };
                        info.resolved_imports
                            .push((target_file, stmt.start_position().row + 1));
                        match name_node.kind() {
                            "identifier" => {
                                info.imports.insert(
                                    node_text(name_node, bytes).to_owned(),
                                    ImportBinding {
                                        target_file,
                                        exported_name: "*".into(),
                                    },
                                );
                            }
                            "object_pattern" => {
                                collect_object_pattern_imports(
                                    name_node,
                                    bytes,
                                    target_file,
                                    &mut info.imports,
                                );
                            }
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }

        // Sub-pass B: collect declarations, exports, re-exports, class/interface types, tests & refs.
        let mut next_type_idx = module_type_idx + 1;
        for i in 0..root_node.named_child_count() {
            let Some(stmt) = root_node.named_child(i as u32) else { continue };
            let (is_exported, is_default, decl) = if stmt.kind() == "export_statement" {
                if let Some(src_node) = stmt.child_by_field_name("source") {
                    if let Some(spec) = string_literal_value(src_node, bytes) {
                        if let Some(target_file) =
                            resolve_any_spec(&file_path, &spec, &file_map, &ts_config, false)
                        {
                            info.resolved_imports
                                .push((target_file, stmt.start_position().row + 1));
                            let mut found_clause = false;
                            for j in 0..stmt.named_child_count() {
                                let Some(child) = stmt.named_child(j as u32) else { continue };
                                if child.kind() == "export_clause" {
                                    found_clause = true;
                                    for k in 0..child.named_child_count() {
                                        let Some(sp) = child.named_child(k as u32) else { continue };
                                        if sp.kind() != "export_specifier" {
                                            continue;
                                        }
                                        let Some(name_n) = sp.child_by_field_name("name") else {
                                            continue;
                                        };
                                        let orig = node_text(name_n, bytes).to_owned();
                                        let exp = sp
                                            .child_by_field_name("alias")
                                            .map_or_else(|| orig.clone(), |a| node_text(a, bytes).to_owned());
                                        info.reexports.push((exp, target_file, orig));
                                    }
                                }
                            }
                            if !found_clause {
                                info.star_reexports.push(target_file);
                            }
                        }
                    }
                    continue;
                }
                let default_kw = node_text(stmt, bytes).starts_with("export default");
                if let Some(inner) = stmt.child_by_field_name("declaration") {
                    (true, default_kw, inner)
                } else {
                    for j in 0..stmt.named_child_count() {
                        let Some(child) = stmt.named_child(j as u32) else { continue };
                        if child.kind() == "export_clause" {
                            for k in 0..child.named_child_count() {
                                let Some(sp) = child.named_child(k as u32) else { continue };
                                if sp.kind() != "export_specifier" {
                                    continue;
                                }
                                let Some(name_n) = sp.child_by_field_name("name") else { continue };
                                let local = node_text(name_n, bytes);
                                let exp = sp
                                    .child_by_field_name("alias")
                                    .map_or_else(|| local.to_owned(), |a| node_text(a, bytes).to_owned());
                                if let Some(&class_id) = info.local_types.get(local) {
                                    info.exports.insert(exp, (class_id, String::new()));
                                } else if module_decl.methods.iter().any(|(m, _)| m == local) {
                                    info.exports.insert(exp, (module_type_idx, local.to_owned()));
                                }
                            }
                        } else if default_kw && child.kind() == "identifier" {
                            let local = node_text(child, bytes);
                            if let Some(&class_id) = info.local_types.get(local) {
                                info.exports.insert("default".into(), (class_id, String::new()));
                            } else if module_decl.methods.iter().any(|(m, _)| m == local) {
                                info.exports.insert("default".into(), (module_type_idx, local.to_owned()));
                            }
                        }
                    }
                    continue;
                }
            } else {
                (false, false, stmt)
            };

            match decl.kind() {
                "function_declaration" | "generator_function_declaration" => {
                    let name = decl
                        .child_by_field_name("name")
                        .map(|n| clean_label(node_text(n, bytes)))
                        .filter(|s| !s.is_empty())
                        .or_else(|| is_default.then(|| mod_name_clone(&module_decl.name)));
                    if let Some(fn_name) = name {
                        if members_count < MAX_MEMBERS {
                            module_decl
                                .methods
                                .push((fn_name.clone(), decl.start_position().row + 1));
                            module_decl.method_hashes.push(format!(
                                "{:x}",
                                Sha256::digest(&bytes[decl.byte_range()])
                            ));
                            members_count += 1;
                            if is_exported {
                                info.exports
                                    .insert(fn_name.clone(), (module_type_idx, fn_name.clone()));
                            }
                            if is_default {
                                info.exports
                                    .insert("default".into(), (module_type_idx, fn_name.clone()));
                            }
                            if let Some(body) = decl.child_by_field_name("body") {
                                walk_body_refs(body, bytes, module_type_idx, &fn_name, &mut info.refs, 0);
                            }
                        } else {
                            view.truncated = true;
                        }
                    }
                }
                "lexical_declaration" | "variable_declaration" => {
                    for j in 0..decl.named_child_count() {
                        let Some(declarator) = decl.named_child(j as u32) else { continue };
                        if declarator.kind() != "variable_declarator" {
                            continue;
                        }
                        let (Some(name_n), Some(val_n)) = (
                            declarator.child_by_field_name("name"),
                            declarator.child_by_field_name("value"),
                        ) else {
                            continue;
                        };
                        if name_n.kind() != "identifier" || !is_function_like(val_n) {
                            continue;
                        }
                        // Skip top-level `const x = require(...)` / test loader calls.
                        if val_n.kind() == "call_expression"
                            && val_n
                                .child_by_field_name("function")
                                .is_some_and(|c| node_text(c, bytes) == "require")
                        {
                            continue;
                        }
                        let var_name = clean_label(node_text(name_n, bytes));
                        if var_name.is_empty() {
                            continue;
                        }
                        if members_count < MAX_MEMBERS {
                            module_decl
                                .methods
                                .push((var_name.clone(), name_n.start_position().row + 1));
                            module_decl.method_hashes.push(format!(
                                "{:x}",
                                Sha256::digest(&bytes[declarator.byte_range()])
                            ));
                            members_count += 1;
                            if is_exported {
                                info.exports
                                    .insert(var_name.clone(), (module_type_idx, var_name.clone()));
                            }
                            if is_default {
                                info.exports
                                    .insert("default".into(), (module_type_idx, var_name.clone()));
                            }
                            walk_body_refs(val_n, bytes, module_type_idx, &var_name, &mut info.refs, 0);
                        } else {
                            view.truncated = true;
                        }
                    }
                }
                "class_declaration" | "abstract_class_declaration" | "interface_declaration" => {
                    if view.types.len() + 1 + extra_types.len() >= MAX_TYPES {
                        view.truncated = true;
                        continue;
                    }
                    let Some(name_n) = decl.child_by_field_name("name") else { continue };
                    let t_name = clean_label(node_text(name_n, bytes));
                    if t_name.is_empty() {
                        continue;
                    }
                    let type_idx = next_type_idx;
                    next_type_idx += 1;
                    let kind = if decl.kind() == "interface_declaration" {
                        "interface"
                    } else {
                        "class"
                    };
                    let mut t_decl = StructureType {
                        file: stored_file_idx,
                        line: name_n.start_position().row + 1,
                        namespace: namespace.clone(),
                        name: t_name.clone(),
                        arity: 0,
                        kind: kind.into(),
                        methods: Vec::new(),
                        method_hashes: Vec::new(),
                        tests: Vec::new(),
                        tags: Vec::new(),
                    };
                    collect_heritage(decl, bytes, type_idx, &mut info.refs);
                    if let Some(body) = decl.child_by_field_name("body") {
                        for k in 0..body.named_child_count() {
                            let Some(member) = body.named_child(k as u32) else { continue };
                            if !matches!(member.kind(), "method_definition" | "method_signature") {
                                continue;
                            }
                            let Some(m_name_n) = member.child_by_field_name("name") else {
                                continue;
                            };
                            let m_name = clean_label(node_text(m_name_n, bytes));
                            if m_name.is_empty() {
                                continue;
                            }
                            if members_count < MAX_MEMBERS {
                                t_decl
                                    .methods
                                    .push((m_name.clone(), m_name_n.start_position().row + 1));
                                t_decl.method_hashes.push(format!(
                                    "{:x}",
                                    Sha256::digest(&bytes[member.byte_range()])
                                ));
                                members_count += 1;
                                if let Some(m_body) = member.child_by_field_name("body") {
                                    walk_body_refs(m_body, bytes, type_idx, &m_name, &mut info.refs, 0);
                                }
                            } else {
                                view.truncated = true;
                            }
                        }
                    }
                    info.local_types.insert(t_name.clone(), type_idx);
                    if is_exported {
                        info.exports.insert(t_name.clone(), (type_idx, String::new()));
                    }
                    if is_default {
                        info.exports.insert("default".into(), (type_idx, String::new()));
                    }
                    extra_types.push(t_decl);
                }
                "expression_statement" if is_test => {
                    let mut suite_stack = Vec::new();
                    scan_test_calls(
                        decl,
                        bytes,
                        &file_path,
                        runner_is_node_test,
                        &mut suite_stack,
                        &mut module_decl,
                        module_type_idx,
                        &mut members_count,
                        &mut view.truncated,
                        &mut info.refs,
                        0,
                    );
                }
                _ => {
                    // Module-level side-effect calls / JSX.
                    walk_body_refs(decl, bytes, module_type_idx, "", &mut info.refs, 0);
                }
            }
        }

        // Preserve exact index ordering matching `module_type_idx` and `next_type_idx`.
        view.types.push(module_decl);
        view.types.extend(extra_types);
        let _ = file_idx;
        file_infos.push(info);
    }

    // Pass 2: resolve cross-file calls, creations, heritage, and import-level `uses`.
    let mut seen_links: HashSet<(usize, usize, Relation, usize, String, String)> = HashSet::new();
    let mut direct_module_edges: HashSet<(usize, usize)> = HashSet::new();

    for (src_file_idx, info) in file_infos.iter().enumerate() {
        for r in &info.refs {
            let resolved_target = if let Some(binding) = info.imports.get(&r.local_name) {
                if binding.exported_name == "*" {
                    if let Some(member) = r.member_name.as_deref() {
                        resolve_export(&file_infos, binding.target_file, member, 3)
                    } else {
                        file_infos
                            .get(binding.target_file)
                            .map(|t| (t.module_type, String::new()))
                    }
                } else {
                    resolve_export(&file_infos, binding.target_file, &binding.exported_name, 3)
                }
            } else if matches!(r.kind, Relation::Inherits | Relation::Implements) {
                info.local_types
                    .get(&r.local_name)
                    .map(|&id| (id, String::new()))
            } else {
                None
            };
            let Some((target_type, target_member)) = resolved_target else {
                continue;
            };
            if r.source_type == target_type || view.links.len() >= MAX_LINKS {
                if view.links.len() >= MAX_LINKS {
                    view.truncated = true;
                }
                continue;
            }
            let src_file = view.types[r.source_type].file;
            let dst_file = view.types[target_type].file;
            if src_file != dst_file {
                direct_module_edges.insert((src_file, dst_file));
            }
            let key = (
                r.source_type,
                target_type,
                r.kind,
                r.line,
                r.caller.clone(),
                target_member.clone(),
            );
            if seen_links.insert(key.clone()) {
                view.links.push((key.0, key.1, key.2, key.3, key.4, key.5));
            }
        }
        // Fallback `uses` link when a file imports another file without a direct call/heritage edge.
        for &(target_file, line) in &info.resolved_imports {
            if src_file_idx == target_file || view.links.len() >= MAX_LINKS {
                continue;
            }
            let Some(dst_info) = file_infos.get(target_file) else {
                continue;
            };
            let src_stored = view.types[info.module_type].file;
            let dst_stored = view.types[dst_info.module_type].file;
            if direct_module_edges.contains(&(src_stored, dst_stored)) {
                continue;
            }
            if info.module_type == dst_info.module_type {
                continue;
            }
            let key = (
                info.module_type,
                dst_info.module_type,
                Relation::Uses,
                line,
                String::new(),
                String::new(),
            );
            if seen_links.insert(key.clone()) {
                view.links.push((key.0, key.1, key.2, key.3, key.4, key.5));
            }
        }
    }

    config_digests.sort();
    config_digests.dedup();
    Ok(config_digests)
}

fn mod_name_clone(name: &str) -> String {
    name.to_owned()
}
