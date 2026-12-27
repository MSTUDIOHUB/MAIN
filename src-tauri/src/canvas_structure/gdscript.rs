//! Bounded, read-only Godot GDScript Project Map extractor.
//! Uses `tree-sitter-gdscript` to index `project.godot` version & `[autoload]` singletons,
//! `class_name` / script declarations, `extends`, `preload`/`load`, typed vars/params,
//! `Class.new()` / `Scene.instantiate()`, cross-script calls, `.tscn` script attachments,
//! function content hashes, and GUT / GdUnit4 test method declarations.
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

pub(super) fn is_gdscript_file(path: &str) -> bool {
    path.len() > 3 && path[path.len() - 3..].eq_ignore_ascii_case(".gd")
}

pub(super) fn is_tscn_file(path: &str) -> bool {
    path.len() > 5 && path[path.len() - 5..].eq_ignore_ascii_case(".tscn")
}

pub(super) fn is_project_godot(path: &str) -> bool {
    path.rsplit_once('/').map_or(path, |(_, n)| n) == "project.godot"
}

pub(super) fn is_godot_entry_file(path: &str) -> bool {
    is_gdscript_file(path) || is_tscn_file(path) || is_project_godot(path)
}

pub(super) fn scan_roots(root: &Path, scope: &str) -> Vec<PathBuf> {
    if !scope.is_empty() {
        return vec![root.join(scope)];
    }
    vec![root.to_owned()]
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
    path.rsplit_once('/')
        .map_or_else(String::new, |(d, _)| d.to_owned())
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
    if node.kind() != "string" {
        return None;
    }
    let raw = node_text(node, source).trim();
    if raw.len() >= 2
        && ((raw.starts_with('"') && raw.ends_with('"'))
            || (raw.starts_with('\'') && raw.ends_with('\'')))
    {
        Some(raw[1..raw.len() - 1].to_owned())
    } else {
        None
    }
}

fn is_builtin_type(name: &str) -> bool {
    matches!(
        name,
        "void"
            | "bool"
            | "int"
            | "float"
            | "String"
            | "StringName"
            | "NodePath"
            | "Vector2"
            | "Vector2i"
            | "Vector3"
            | "Vector3i"
            | "Vector4"
            | "Vector4i"
            | "Color"
            | "Rect2"
            | "Rect2i"
            | "Transform2D"
            | "Transform3D"
            | "Basis"
            | "Quaternion"
            | "AABB"
            | "Plane"
            | "Projection"
            | "Array"
            | "Dictionary"
            | "PackedByteArray"
            | "PackedInt32Array"
            | "PackedInt64Array"
            | "PackedFloat32Array"
            | "PackedFloat64Array"
            | "PackedStringArray"
            | "PackedVector2Array"
            | "PackedVector3Array"
            | "PackedColorArray"
            | "Callable"
            | "Signal"
            | "RID"
            | "Variant"
            | "Object"
            | "RefCounted"
            | "Resource"
            | "PackedScene"
            | "Node"
            | "Node2D"
            | "Node3D"
            | "Control"
            | "CharacterBody2D"
            | "CharacterBody3D"
            | "RigidBody2D"
            | "RigidBody3D"
            | "StaticBody2D"
            | "StaticBody3D"
            | "Area2D"
            | "Area3D"
            | "Sprite2D"
            | "Sprite3D"
            | "AnimatedSprite2D"
            | "Camera2D"
            | "Camera3D"
            | "CollisionShape2D"
            | "CollisionShape3D"
            | "AnimationPlayer"
            | "AnimationTree"
            | "AudioStreamPlayer"
            | "AudioStreamPlayer2D"
            | "AudioStreamPlayer3D"
            | "CanvasLayer"
            | "Timer"
            | "Label"
            | "Button"
            | "Panel"
            | "Container"
            | "HBoxContainer"
            | "VBoxContainer"
            | "GridContainer"
            | "MarginContainer"
            | "TextureRect"
            | "MeshInstance3D"
            | "TileMap"
            | "TileMapLayer"
            | "SceneTree"
            | "Input"
            | "Engine"
            | "OS"
            | "DisplayServer"
            | "RenderingServer"
            | "PhysicsServer2D"
            | "PhysicsServer3D"
            | "AudioServer"
            | "ResourceLoader"
            | "ResourceSaver"
            | "Time"
            | "JSON"
            | "FileAccess"
            | "DirAccess"
            | "Tween"
            | "HttpRequest"
            | "HTTPRequest"
    )
}

fn is_test_script_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    let name = lower.rsplit_once('/').map_or(lower.as_str(), |(_, n)| n);
    lower
        .split('/')
        .any(|seg| matches!(seg, "test" | "tests"))
        || name.starts_with("test_")
        || name.ends_with("_test.gd")
}

/// Locate the nearest `project.godot` at or above `scope` (never escaping `root`).
fn find_project_godot(root: &Path, scope: &str) -> Option<String> {
    let mut current = if scope.is_empty() {
        String::new()
    } else {
        scope.to_owned()
    };
    loop {
        let candidate = if current.is_empty() {
            "project.godot".to_owned()
        } else {
            format!("{current}/project.godot")
        };
        if valid_entry(&candidate) {
            let abs = root.join(&candidate);
            if abs.is_file() && abs.canonicalize().ok().as_deref() == Some(&abs) {
                return Some(candidate);
            }
        }
        if current.is_empty() {
            return None;
        }
        current = parent_dir(&current);
    }
}

pub(crate) fn find_godot_root_rel(root: &Path, scope: &str) -> String {
    find_project_godot(root, scope)
        .as_deref()
        .map_or_else(String::new, parent_dir)
}

pub(crate) fn detect_godot_test_runner(
    root: &Path,
    godot_root_rel: &str,
) -> Option<(&'static str, String)> {
    let candidates = [
        ("GUT", "addons/gut/gut_cmdln.gd"),
        ("GdUnit4", "addons/gdUnit4/runtest.gd"),
    ];
    for (label, rel_entry) in candidates {
        let rel = if godot_root_rel.is_empty() {
            rel_entry.to_owned()
        } else {
            format!("{godot_root_rel}/{rel_entry}")
        };
        if valid_entry(&rel) {
            let abs = root.join(&rel);
            if abs.is_file() && abs.canonicalize().ok().as_deref() == Some(&abs) {
                return Some((label, rel));
            }
        }
    }
    None
}

fn resolve_res_path(godot_root_rel: &str, raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let inner = trimmed.strip_prefix("res://")?;
    let normalized = ts_paths::normalize_segments(godot_root_rel, inner)?;
    valid_entry(&normalized).then_some(normalized)
}

fn parse_godot_version(contents: &str) -> Option<String> {
    contents.lines().find_map(|line| {
        let (key, value) = line.split_once('=')?;
        if key.trim() != "config/features" {
            return None;
        }
        let entries = value
            .trim()
            .strip_prefix("PackedStringArray(")?
            .strip_suffix(')')?;
        entries.split(',').find_map(|entry| {
            let s = entry.trim().trim_matches('"');
            let first = s.split('.').next()?;
            (first.chars().all(|c| c.is_ascii_digit()) && !first.is_empty()).then(|| s.to_owned())
        })
    })
}

fn parse_project_godot(
    root: &Path,
    project_godot_rel: &str,
    godot_root_rel: &str,
) -> (Option<String>, HashMap<String, String>, Option<(String, String)>) {
    let Some(bytes) = read_source(root, project_godot_rel) else {
        return (Some("Godot".into()), HashMap::new(), None);
    };
    let digest = format!("{:x}", Sha256::digest(&bytes));
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return (Some("Godot".into()), HashMap::new(), Some((project_godot_rel.to_owned(), digest)));
    };
    let label = match parse_godot_version(text) {
        Some(ver) => format!("Godot {ver}"),
        None => "Godot".into(),
    };
    let mut autoloads = HashMap::new();
    let mut in_autoload = false;
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_autoload = line.eq_ignore_ascii_case("[autoload]");
            continue;
        }
        if !in_autoload {
            continue;
        }
        if let Some((name, val)) = line.split_once('=') {
            let singleton = clean_label(name);
            let cleaned_val = val.trim().trim_matches('"').trim_start_matches('*');
            if !singleton.is_empty() {
                if let Some(rel) = resolve_res_path(godot_root_rel, cleaned_val) {
                    autoloads.insert(singleton, rel);
                }
            }
        }
    }
    (Some(label), autoloads, Some((project_godot_rel.to_owned(), digest)))
}

fn parse_tscn_resource_refs(bytes: &[u8], godot_root_rel: &str) -> Vec<(String, usize)> {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return Vec::new();
    };
    let mut refs = Vec::new();
    for (idx, raw_line) in text.lines().enumerate() {
        let line = raw_line.trim();
        if !line.starts_with("[ext_resource ") {
            continue;
        }
        let Some(pos) = line.find("path=\"") else {
            continue;
        };
        let rest = &line[pos + 6..];
        let Some(end) = rest.find('"') else {
            continue;
        };
        let raw_path = &rest[..end];
        let is_script_attr = line.contains("type=\"Script\"");
        let is_scene_attr = line.contains("type=\"PackedScene\"");
        if is_script_attr
            || is_scene_attr
            || raw_path.to_ascii_lowercase().ends_with(".gd")
            || raw_path.to_ascii_lowercase().ends_with(".tscn")
        {
            if let Some(rel) = resolve_res_path(godot_root_rel, raw_path) {
                if is_gdscript_file(&rel) || is_tscn_file(&rel) {
                    refs.push((rel, idx + 1));
                }
            }
        }
    }
    refs
}

fn inventory(
    root: &Path,
    data: &mut StructureSnapshot,
    entry: &str,
) -> Result<(Vec<String>, Vec<String>), String> {
    let mut gd_paths = Vec::new();
    let mut tscn_paths = Vec::new();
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
            if !is_gdscript_file(name) && !is_tscn_file(name) {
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
            if is_gdscript_file(&path) {
                if gd_paths.len() >= MAX_FILES {
                    data.truncated = true;
                    continue;
                }
                gd_paths.push(path);
            } else if tscn_paths.len() < MAX_FILES {
                tscn_paths.push(path);
            } else {
                data.truncated = true;
            }
        }
    }
    if gd_paths.is_empty() {
        return Err("CANVAS_STRUCTURE_EMPTY".into());
    }
    gd_paths.sort_by_key(|p| p != entry);
    tscn_paths.sort_by_key(|p| p != entry);
    if is_gdscript_file(entry) && !gd_paths.iter().any(|p| p == entry) {
        return Err("CANVAS_STRUCTURE_NOT_FOUND".into());
    }
    if is_tscn_file(entry) && !tscn_paths.iter().any(|p| p == entry) {
        return Err("CANVAS_STRUCTURE_NOT_FOUND".into());
    }
    Ok((gd_paths, tscn_paths))
}

#[derive(Clone)]
enum TypeRef {
    ClassName(String),
    ResPath(String),
}

struct PendingRef {
    source_type: usize,
    caller: String,
    kind: Relation,
    line: usize,
    target: TypeRef,
    callee: String,
}

fn type_identifier(type_node: Node<'_>, bytes: &[u8]) -> Option<String> {
    match type_node.kind() {
        "identifier" | "name" => Some(node_text(type_node, bytes).to_owned()),
        "type" => {
            for i in 0..type_node.named_child_count() {
                if let Some(child) = type_node.named_child(i as u32) {
                    if let Some(id) = type_identifier(child, bytes) {
                        return Some(id);
                    }
                }
            }
            None
        }
        "subscript" | "attribute" => type_node
            .named_child(0)
            .and_then(|c| type_identifier(c, bytes)),
        _ => None,
    }
}

fn extract_preload_path(node: Node<'_>, bytes: &[u8], godot_root_rel: &str) -> Option<String> {
    if node.kind() != "call" {
        return None;
    }
    let callee = node.named_child(0)?;
    if callee.kind() != "identifier" {
        return None;
    }
    let name = node_text(callee, bytes);
    if name != "preload" && name != "load" {
        return None;
    }
    let args = node.child_by_field_name("arguments")?;
    let first = args.named_child(0)?;
    let raw = string_literal_value(first, bytes)?;
    resolve_res_path(godot_root_rel, &raw)
}

fn extract_ctor_or_instantiate(
    node: Node<'_>,
    bytes: &[u8],
    bindings: &HashMap<String, TypeRef>,
) -> Option<TypeRef> {
    if node.kind() != "attribute" {
        return None;
    }
    let count = node.named_child_count();
    if count != 2 {
        return None;
    }
    let recv = node.named_child(0)?;
    let attr_call = node.named_child(1)?;
    if recv.kind() != "identifier" || attr_call.kind() != "attribute_call" {
        return None;
    }
    let method_name = attr_call.named_child(0).map(|n| node_text(n, bytes))?;
    if !matches!(method_name, "new" | "instantiate") {
        return None;
    }
    let recv_name = node_text(recv, bytes);
    if recv_name == "self" || is_builtin_type(recv_name) {
        return None;
    }
    bindings
        .get(recv_name)
        .cloned()
        .or_else(|| (method_name == "new").then(|| TypeRef::ClassName(recv_name.to_owned())))
}

#[allow(clippy::too_many_arguments)]
fn walk_gd_body(
    node: Node<'_>,
    bytes: &[u8],
    godot_root_rel: &str,
    source_type: usize,
    caller: &str,
    field_bindings: &HashMap<String, TypeRef>,
    local_bindings: &mut HashMap<String, TypeRef>,
    refs: &mut Vec<PendingRef>,
    depth: usize,
) {
    if depth > 64 {
        return;
    }
    match node.kind() {
        "variable_statement" | "const_statement" => {
            if let Some(name_n) = node.child_by_field_name("name") {
                let var_name = node_text(name_n, bytes).to_owned();
                if let Some(ty_n) = node.child_by_field_name("type") {
                    if let Some(ty_name) = type_identifier(ty_n, bytes) {
                        if !is_builtin_type(&ty_name) {
                            let target = TypeRef::ClassName(ty_name);
                            local_bindings.insert(var_name.clone(), target.clone());
                            refs.push(PendingRef {
                                source_type,
                                caller: caller.to_owned(),
                                kind: Relation::Uses,
                                line: ty_n.start_position().row + 1,
                                target,
                                callee: String::new(),
                            });
                        }
                    }
                }
                if let Some(val_n) = node.child_by_field_name("value") {
                    if let Some(res_path) = extract_preload_path(val_n, bytes, godot_root_rel) {
                        local_bindings.insert(var_name, TypeRef::ResPath(res_path.clone()));
                        refs.push(PendingRef {
                            source_type,
                            caller: caller.to_owned(),
                            kind: Relation::Uses,
                            line: val_n.start_position().row + 1,
                            target: TypeRef::ResPath(res_path),
                            callee: String::new(),
                        });
                        return;
                    }
                    if let Some(inferred) =
                        extract_ctor_or_instantiate(val_n, bytes, local_bindings)
                            .or_else(|| extract_ctor_or_instantiate(val_n, bytes, field_bindings))
                    {
                        local_bindings.insert(var_name, inferred);
                    }
                }
            }
        }
        "call" => {
            if let Some(res_path) = extract_preload_path(node, bytes, godot_root_rel) {
                refs.push(PendingRef {
                    source_type,
                    caller: caller.to_owned(),
                    kind: Relation::Uses,
                    line: node.start_position().row + 1,
                    target: TypeRef::ResPath(res_path),
                    callee: String::new(),
                });
                return;
            }
        }
        "attribute" => {
            let count = node.named_child_count();
            if count == 2 {
                if let (Some(recv), Some(attr_call)) = (node.named_child(0), node.named_child(1)) {
                    if recv.kind() == "identifier" && attr_call.kind() == "attribute_call" {
                        let recv_name = node_text(recv, bytes);
                        if let Some(method_n) = attr_call.named_child(0) {
                            let method_name = node_text(method_n, bytes);
                            let line = method_n.start_position().row + 1;
                            if recv_name != "self" && !is_builtin_type(recv_name) {
                                let binding = local_bindings
                                    .get(recv_name)
                                    .or_else(|| field_bindings.get(recv_name));
                                if method_name == "new" {
                                    let target = binding
                                        .cloned()
                                        .unwrap_or_else(|| TypeRef::ClassName(recv_name.to_owned()));
                                    refs.push(PendingRef {
                                        source_type,
                                        caller: caller.to_owned(),
                                        kind: Relation::Creates,
                                        line,
                                        target,
                                        callee: String::new(),
                                    });
                                } else if method_name == "instantiate" {
                                    if let Some(target) = binding.cloned() {
                                        refs.push(PendingRef {
                                            source_type,
                                            caller: caller.to_owned(),
                                            kind: Relation::Creates,
                                            line,
                                            target,
                                            callee: String::new(),
                                        });
                                    }
                                } else {
                                    let target = binding
                                        .cloned()
                                        .unwrap_or_else(|| TypeRef::ClassName(recv_name.to_owned()));
                                    refs.push(PendingRef {
                                        source_type,
                                        caller: caller.to_owned(),
                                        kind: Relation::Calls,
                                        line,
                                        target,
                                        callee: clean_label(method_name),
                                    });
                                }
                            }
                            if let Some(args) = attr_call.child_by_field_name("arguments") {
                                walk_gd_body(
                                    args,
                                    bytes,
                                    godot_root_rel,
                                    source_type,
                                    caller,
                                    field_bindings,
                                    local_bindings,
                                    refs,
                                    depth + 1,
                                );
                            }
                            return;
                        }
                    }
                }
            }
        }
        "class_definition" => return, // Keep nested inner classes separate from top-level methods.
        _ => {}
    }
    for i in 0..node.named_child_count() {
        if let Some(child) = node.named_child(i as u32) {
            walk_gd_body(
                child,
                bytes,
                godot_root_rel,
                source_type,
                caller,
                field_bindings,
                local_bindings,
                refs,
                depth + 1,
            );
        }
    }
}

pub(super) fn extract(
    root: &Path,
    entry: &str,
    view: &mut StructureSnapshot,
) -> Result<Vec<(String, String)>, String> {
    let project_godot_rel = find_project_godot(root, &view.scope);
    let godot_root_rel = project_godot_rel
        .as_deref()
        .map_or_else(String::new, parent_dir);

    let mut config_digests = Vec::new();
    let detected_runner = detect_godot_test_runner(root, &godot_root_rel);
    if let Some((_, ref addon_rel)) = detected_runner {
        if let Some(bytes) = read_source(root, addon_rel) {
            config_digests.push((addon_rel.clone(), format!("{:x}", Sha256::digest(&bytes))));
        }
    }
    let has_test_runner = detected_runner.is_some();
    let autoloads = if let Some(pg) = project_godot_rel.as_deref() {
        let (label, map, digest) = parse_project_godot(root, pg, &godot_root_rel);
        view.editor = match (detected_runner, label) {
            (Some((runner, _)), Some(godot_label)) => Some(format!("{runner} · {godot_label}")),
            (Some((runner, _)), None) => Some(runner.to_owned()),
            (None, godot_label) => godot_label,
        };
        if let Some(d) = digest {
            config_digests.push(d);
        }
        map
    } else {
        if let Some((runner, _)) = detected_runner {
            view.editor = Some(runner.to_owned());
        }
        HashMap::new()
    };
    let autoload_by_path: HashMap<&str, &str> = autoloads
        .iter()
        .map(|(singleton, path)| (path.as_str(), singleton.as_str()))
        .collect();

    let (gd_paths, tscn_paths) = inventory(root, view, entry)?;

    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_gdscript::LANGUAGE.into())
        .map_err(|_| "CANVAS_STRUCTURE_PARSER")?;

    let mut budget = MAX_BYTES;
    let start = Instant::now();
    let mut members_count = 0usize;
    let mut class_name_map: HashMap<String, usize> = HashMap::new();
    let mut path_to_type: HashMap<String, usize> = HashMap::new();
    let mut pending_refs: Vec<PendingRef> = Vec::new();
    let mut referenced_scenes: HashSet<String> = HashSet::new();

    // Pass 1: Parse every `.gd` script.
    for gd_path in gd_paths {
        let Some(bytes) = read_source(root, &gd_path) else {
            if gd_path == entry {
                return Err("CANVAS_STRUCTURE_NOT_FOUND".into());
            }
            view.skipped += 1;
            continue;
        };
        if bytes.len() > budget
            || view.types.len() >= MAX_TYPES
            || start.elapsed() > Duration::from_secs(15)
        {
            view.truncated = true;
            break;
        }
        budget -= bytes.len();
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
            if gd_path == entry {
                return Err("CANVAS_STRUCTURE_PARSER".into());
            }
            view.skipped += 1;
            continue;
        };
        if tree.root_node().has_error() {
            view.skipped += 1;
        }

        let file_idx = view.files.len();
        let type_idx = view.types.len();
        let digest = format!("{:x}", Sha256::digest(&bytes));
        view.files.push(StructureFile {
            path: gd_path.clone(),
            assembly: None,
            digest,
        });
        path_to_type.insert(gd_path.clone(), type_idx);

        let root_node = tree.root_node();
        let mut declared_class_name: Option<String> = None;
        let mut decl_line = 1usize;
        let mut extends_test_base = false;
        let mut field_bindings: HashMap<String, TypeRef> = HashMap::new();
        let mut methods = Vec::new();
        let mut method_hashes = Vec::new();
        let mut func_nodes: Vec<(String, Node<'_>)> = Vec::new();

        // First scan top-level statements for class metadata, extends, vars/consts, and function headers.
        for i in 0..root_node.named_child_count() {
            let Some(stmt) = root_node.named_child(i as u32) else {
                continue;
            };
            match stmt.kind() {
                "class_name_statement" => {
                    if let Some(name_n) = stmt.child_by_field_name("name") {
                        let cname = clean_label(node_text(name_n, &bytes));
                        if !cname.is_empty() {
                            declared_class_name = Some(cname);
                            decl_line = name_n.start_position().row + 1;
                        }
                    }
                    if let Some(ext_n) = stmt.child_by_field_name("extends") {
                        if let Some(raw_str) = string_literal_value(ext_n, &bytes) {
                            if let Some(res) = resolve_res_path(&godot_root_rel, &raw_str) {
                                pending_refs.push(PendingRef {
                                    source_type: type_idx,
                                    caller: String::new(),
                                    kind: Relation::Inherits,
                                    line: ext_n.start_position().row + 1,
                                    target: TypeRef::ResPath(res),
                                    callee: String::new(),
                                });
                            }
                        } else if let Some(base) = type_identifier(ext_n, &bytes) {
                            if matches!(base.as_str(), "GutTest" | "GdUnitTestSuite") {
                                extends_test_base = true;
                            }
                            if !is_builtin_type(&base) {
                                pending_refs.push(PendingRef {
                                    source_type: type_idx,
                                    caller: String::new(),
                                    kind: Relation::Inherits,
                                    line: ext_n.start_position().row + 1,
                                    target: TypeRef::ClassName(base),
                                    callee: String::new(),
                                });
                            }
                        }
                    }
                }
                "extends_statement" => {
                    for j in 0..stmt.named_child_count() {
                        let Some(child) = stmt.named_child(j as u32) else {
                            continue;
                        };
                        if child.kind() == "string" {
                            if let Some(raw_str) = string_literal_value(child, &bytes) {
                                if let Some(res) = resolve_res_path(&godot_root_rel, &raw_str) {
                                    pending_refs.push(PendingRef {
                                        source_type: type_idx,
                                        caller: String::new(),
                                        kind: Relation::Inherits,
                                        line: child.start_position().row + 1,
                                        target: TypeRef::ResPath(res),
                                        callee: String::new(),
                                    });
                                }
                            }
                        } else if let Some(base) = type_identifier(child, &bytes) {
                            if matches!(base.as_str(), "GutTest" | "GdUnitTestSuite") {
                                extends_test_base = true;
                            }
                            if !is_builtin_type(&base) {
                                pending_refs.push(PendingRef {
                                    source_type: type_idx,
                                    caller: String::new(),
                                    kind: Relation::Inherits,
                                    line: child.start_position().row + 1,
                                    target: TypeRef::ClassName(base),
                                    callee: String::new(),
                                });
                            }
                        }
                    }
                }
                "variable_statement"
                | "export_variable_statement"
                | "onready_variable_statement"
                | "const_statement" => {
                    let var_name = stmt
                        .child_by_field_name("name")
                        .map(|n| node_text(n, &bytes).to_owned());
                    if let Some(ty_n) = stmt.child_by_field_name("type") {
                        if let Some(ty_name) = type_identifier(ty_n, &bytes) {
                            if !is_builtin_type(&ty_name) {
                                let target = TypeRef::ClassName(ty_name);
                                if let Some(ref vn) = var_name {
                                    field_bindings.insert(vn.clone(), target.clone());
                                }
                                pending_refs.push(PendingRef {
                                    source_type: type_idx,
                                    caller: String::new(),
                                    kind: Relation::Uses,
                                    line: ty_n.start_position().row + 1,
                                    target,
                                    callee: String::new(),
                                });
                            }
                        }
                    }
                    if let Some(val_n) = stmt.child_by_field_name("value") {
                        if let Some(res_path) = extract_preload_path(val_n, &bytes, &godot_root_rel)
                        {
                            if is_tscn_file(&res_path) {
                                referenced_scenes.insert(res_path.clone());
                            }
                            if let Some(ref vn) = var_name {
                                field_bindings.insert(vn.clone(), TypeRef::ResPath(res_path.clone()));
                            }
                            pending_refs.push(PendingRef {
                                source_type: type_idx,
                                caller: String::new(),
                                kind: Relation::Uses,
                                line: val_n.start_position().row + 1,
                                target: TypeRef::ResPath(res_path),
                                callee: String::new(),
                            });
                        } else if let Some(inferred) =
                            extract_ctor_or_instantiate(val_n, &bytes, &field_bindings)
                        {
                            if let Some(ref vn) = var_name {
                                field_bindings.insert(vn.clone(), inferred);
                            }
                        }
                    }
                }
                "function_definition" | "constructor_definition" => {
                    let (fn_name, line) = if stmt.kind() == "constructor_definition" {
                        ("_init".to_owned(), stmt.start_position().row + 1)
                    } else {
                        let Some(name_n) = stmt.child_by_field_name("name") else {
                            continue;
                        };
                        (
                            clean_label(node_text(name_n, &bytes)),
                            name_n.start_position().row + 1,
                        )
                    };
                    if fn_name.is_empty() {
                        continue;
                    }
                    if members_count < MAX_MEMBERS {
                        methods.push((fn_name.clone(), line));
                        method_hashes.push(format!("{:x}", Sha256::digest(&bytes[stmt.byte_range()])));
                        members_count += 1;
                        func_nodes.push((fn_name, stmt));
                    } else {
                        view.truncated = true;
                    }
                }
                _ => {}
            }
        }

        // Second scan inside each function body with parameter & local type bindings.
        for (fn_name, fn_node) in func_nodes {
            let mut local_bindings = HashMap::new();
            if let Some(params) = fn_node.child_by_field_name("parameters") {
                for j in 0..params.named_child_count() {
                    let Some(param) = params.named_child(j as u32) else {
                        continue;
                    };
                    if matches!(param.kind(), "typed_parameter" | "typed_default_parameter") {
                        let pname = param
                            .named_child(0)
                            .filter(|n| n.kind() == "identifier")
                            .map(|n| node_text(n, &bytes).to_owned());
                        if let Some(ty_n) = param.child_by_field_name("type") {
                            if let Some(ty_name) = type_identifier(ty_n, &bytes) {
                                if !is_builtin_type(&ty_name) {
                                    let target = TypeRef::ClassName(ty_name);
                                    if let Some(pn) = pname {
                                        local_bindings.insert(pn, target.clone());
                                    }
                                    pending_refs.push(PendingRef {
                                        source_type: type_idx,
                                        caller: fn_name.clone(),
                                        kind: Relation::Uses,
                                        line: ty_n.start_position().row + 1,
                                        target,
                                        callee: String::new(),
                                    });
                                }
                            }
                        }
                    }
                }
            }
            if let Some(ret_n) = fn_node.child_by_field_name("return_type") {
                if let Some(ty_name) = type_identifier(ret_n, &bytes) {
                    if !is_builtin_type(&ty_name) {
                        pending_refs.push(PendingRef {
                            source_type: type_idx,
                            caller: fn_name.clone(),
                            kind: Relation::Uses,
                            line: ret_n.start_position().row + 1,
                            target: TypeRef::ClassName(ty_name),
                            callee: String::new(),
                        });
                    }
                }
            }
            if let Some(body) = fn_node.child_by_field_name("body") {
                walk_gd_body(
                    body,
                    &bytes,
                    &godot_root_rel,
                    type_idx,
                    &fn_name,
                    &field_bindings,
                    &mut local_bindings,
                    &mut pending_refs,
                    0,
                );
            }
        }

        let is_test = extends_test_base || is_test_script_path(&gd_path);
        let tests: Vec<(usize, Option<usize>)> = if is_test {
            methods
                .iter()
                .enumerate()
                .filter(|(_, (name, _))| name.starts_with("test_"))
                .map(|(idx, _)| (idx, has_test_runner.then_some(1)))
                .collect()
        } else {
            Vec::new()
        };

        let autoload_name = autoload_by_path.get(gd_path.as_str()).copied();
        let kind = if autoload_name.is_some() {
            "autoload"
        } else if declared_class_name.is_some() {
            "class"
        } else {
            "script"
        };
        let display_name = declared_class_name
            .clone()
            .or_else(|| autoload_name.map(str::to_owned))
            .unwrap_or_else(|| file_stem(&gd_path));

        if let Some(cname) = declared_class_name {
            class_name_map.entry(cname).or_insert(type_idx);
        }
        if let Some(aname) = autoload_name {
            class_name_map.entry(aname.to_owned()).or_insert(type_idx);
        }

        view.types.push(StructureType {
            file: file_idx,
            line: decl_line,
            namespace: clean_label(&parent_dir(&gd_path)),
            name: display_name,
            arity: 0,
            kind: kind.into(),
            methods,
            method_hashes,
            tests,
            tags: Vec::new(),
        });
    }

    if view.types.is_empty() {
        return Err("CANVAS_STRUCTURE_EMPTY".into());
    }

    // Pass 1B: Pre-read `.tscn` scenes so `.tscn -> .tscn` PackedScene refs are order-independent.
    let mut loaded_scenes: Vec<(String, Vec<u8>, Vec<(String, usize)>)> = Vec::new();
    let tscn_set: HashSet<String> = tscn_paths.iter().cloned().collect();
    for tscn_path in tscn_paths {
        let Some(bytes) = read_source(root, &tscn_path) else {
            if tscn_path == entry {
                return Err("CANVAS_STRUCTURE_NOT_FOUND".into());
            }
            continue;
        };
        let refs = parse_tscn_resource_refs(&bytes, &godot_root_rel);
        for (target_rel, _) in &refs {
            if is_tscn_file(target_rel) && tscn_set.contains(target_rel) {
                referenced_scenes.insert(target_rel.clone());
            }
        }
        loaded_scenes.push((tscn_path, bytes, refs));
    }

    for (tscn_path, bytes, all_refs) in loaded_scenes {
        if view.files.len() >= MAX_FILES || view.types.len() >= MAX_TYPES {
            view.truncated = true;
            break;
        }
        let script_refs: Vec<(String, usize)> = all_refs
            .into_iter()
            .filter(|(rel, _)| path_to_type.contains_key(rel) || referenced_scenes.contains(rel))
            .collect();
        let is_autoload_scene = autoload_by_path.contains_key(tscn_path.as_str());
        if script_refs.is_empty()
            && !referenced_scenes.contains(&tscn_path)
            && !is_autoload_scene
            && tscn_path != entry
        {
            continue;
        }
        let file_idx = view.files.len();
        let scene_type_idx = view.types.len();
        let digest = format!("{:x}", Sha256::digest(&bytes));
        view.files.push(StructureFile {
            path: tscn_path.clone(),
            assembly: None,
            digest,
        });
        path_to_type.insert(tscn_path.clone(), scene_type_idx);
        if let Some(aname) = autoload_by_path.get(tscn_path.as_str()) {
            class_name_map.entry((*aname).to_owned()).or_insert(scene_type_idx);
        }
        view.types.push(StructureType {
            file: file_idx,
            line: 1,
            namespace: clean_label(&parent_dir(&tscn_path)),
            name: file_stem(&tscn_path),
            arity: 0,
            kind: "scene".into(),
            methods: Vec::new(),
            method_hashes: Vec::new(),
            tests: Vec::new(),
            tags: Vec::new(),
        });
        for (script_rel, line) in script_refs {
            pending_refs.push(PendingRef {
                source_type: scene_type_idx,
                caller: String::new(),
                kind: Relation::Uses,
                line,
                target: TypeRef::ResPath(script_rel),
                callee: String::new(),
            });
        }
    }

    // Also include global autoload entries pointing to `.tscn` scenes in `referenced_scenes` resolution.
    let mut seen_links: HashSet<(usize, usize, Relation, usize, String, String)> = HashSet::new();
    for r in pending_refs {
        let target_idx = match &r.target {
            TypeRef::ClassName(cname) => class_name_map.get(cname).copied(),
            TypeRef::ResPath(res_rel) => path_to_type.get(res_rel).copied(),
        };
        let Some(target_idx) = target_idx else {
            continue;
        };
        if r.source_type == target_idx {
            continue;
        }
        if view.links.len() >= MAX_LINKS {
            view.truncated = true;
            break;
        }
        let key = (
            r.source_type,
            target_idx,
            r.kind,
            r.line,
            r.caller.clone(),
            r.callee.clone(),
        );
        if seen_links.insert(key.clone()) {
            view.links.push((key.0, key.1, key.2, key.3, key.4, key.5));
        }
    }

    config_digests.sort();
    config_digests.dedup();
    Ok(config_digests)
}
