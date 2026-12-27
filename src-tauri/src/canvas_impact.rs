//! Workspace-local static dependencies. No source text crosses the Canvas bridge.
use crate::{canvas_store::validate_file_path, open_regular_workspace_file, run_file_read_io};
use ignore::WalkBuilder;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    io::Read,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
use tree_sitter::{Node, Parser};

const MAX_FILES: usize = 2500;
const MAX_LINKS: usize = 24000;
const MAX_ENTRIES: usize = 60_000;
const MAX_CODE_BYTES: usize = 48 * 1024 * 1024;
const MAX_FILE_BYTES: usize = 1024 * 1024;
const EXTENSIONS: &[&str] = &["ts", "tsx", "js", "jsx", "mts", "cts", "mjs", "cjs"];

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImpactSnapshot {
    pub kind: String,
    pub root: usize,
    pub paths: Vec<String>,
    /// Importer, imported file, 1-based source line (0 for assembly references), type-only.
    pub links: Vec<(usize, usize, usize, bool)>,
    pub unresolved: usize,
    pub skipped: usize,
    pub truncated: bool,
    pub captured_at: u64,
}

impl ImpactSnapshot {
    pub fn new(kind: &str) -> Self {
        Self {
            kind: kind.to_owned(),
            root: 0,
            paths: Vec::new(),
            links: Vec::new(),
            unresolved: 0,
            skipped: 0,
            truncated: false,
            captured_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
        }
    }

    pub fn add_link(&mut self, link: (usize, usize, usize, bool)) {
        if self.links.len() < MAX_LINKS {
            self.links.push(link);
        } else {
            self.truncated = true;
        }
    }

    pub fn validate(&self, path: &str) -> Result<(), String> {
        let invalid = "CANVAS_INVALID_BOARD: Invalid dependency snapshot.";
        let root = self.paths.get(self.root).ok_or(invalid)?;
        let kind = self.kind.as_str();
        let valid_kind = match kind {
            "modules" => root == path && is_module(path),
            "gdscript" => root == path && is_gdscript_impact(path),
            "markdown" => root == path && is_markdown_impact(path),
            "assemblies" => !is_module(path) && !is_gdscript_impact(path) && !is_markdown_impact(path),
            _ => false,
        };
        if !valid_kind
            || (path.ends_with(".asmdef") && path != root)
            || self.paths.len() > MAX_FILES
            || self.links.len() > MAX_LINKS
            || self.captured_at > 8_640_000_000_000_000
        {
            return Err(invalid.into());
        }
        let mut seen = HashSet::new();
        for file in &self.paths {
            let valid_file = match kind {
                "modules" => is_module(file),
                "gdscript" => is_gdscript_impact(file),
                "markdown" => true,
                "assemblies" => file.ends_with(".asmdef"),
                _ => false,
            };
            if file.len() > 512
                || !seen.insert(file)
                || file.contains('\\')
                || !valid_file
            {
                return Err(invalid.into());
            }
            validate_file_path(file)?;
        }
        let mut pairs = HashSet::new();
        if self.links.iter().any(|&(a, b, line, types)| {
            a >= self.paths.len()
                || b >= self.paths.len()
                || !pairs.insert((a, b))
                || match kind {
                    "modules" => line == 0 || line > MAX_FILE_BYTES + 1,
                    "gdscript" | "markdown" => line == 0 || line > MAX_FILE_BYTES + 1 || types,
                    _ => line != 0 || types,
                }
        }) {
            return Err(invalid.into());
        }
        Ok(())
    }
}

fn is_module(path: &str) -> bool {
    path.rsplit_once('.')
        .is_some_and(|(_, ext)| EXTENSIONS.contains(&ext))
}

fn is_gdscript_impact(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".gd") || lower.ends_with(".tscn")
}

fn is_markdown_impact(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".md") || lower.ends_with(".markdown")
}

pub(crate) fn supported(path: &str) -> bool {
    path.len() <= 512
        && !path.contains(['\\', ':'])
        && !path.split('/').any(|segment| segment.starts_with('.'))
        && (is_module(path)
            || is_gdscript_impact(path)
            || is_markdown_impact(path)
            || (path.starts_with("Assets/") || path.starts_with("Packages/"))
                && (path.ends_with(".cs")
                    || path.ends_with(".asmdef")
                    || path.ends_with(".asmref")))
}

fn type_only(statement: Node<'_>) -> bool {
    // Includes “import type …” and “import { type A, type B } …”.
    if statement.child(1).is_some_and(|n| n.kind() == "type") {
        return true;
    }
    let Some(mut clause) = statement.named_child(0) else {
        return false;
    };
    if clause.kind() == "import_clause" {
        if clause.named_child_count() != 1 {
            return false;
        }
        let Some(child) = clause.named_child(0) else {
            return false;
        };
        clause = child;
    }
    matches!(clause.kind(), "named_imports" | "export_clause")
        && clause.named_child_count() > 0
        && (0..clause.named_child_count()).all(|i| {
            clause
                .named_child(i as u32)
                .and_then(|s| s.child(0))
                .is_some_and(|n| n.kind() == "type")
        })
}

/// The TS grammar represents both dynamic imports and import types as calls.
/// A member access may intervene before the annotation (e.g. import("./x").T).
fn in_type_context(mut call: Node<'_>) -> bool {
    while let Some(parent) = call.parent() {
        match parent.kind() {
            // Some grammar versions recover import("./m").T["key"] under
            // an ERROR inside the enclosing annotation.
            "member_expression" | "subscript_expression" | "ERROR" => call = parent,
            "type_annotation"
            | "type_alias_declaration"
            | "type_arguments"
            | "type_query"
            | "type_predicate"
            | "constraint"
            | "default_type"
            | "type_assertion"
            | "extends_type_clause"
            | "implements_clause" => return true,
            "as_expression" | "satisfies_expression" => return parent.named_child(0) != Some(call),
            kind => return kind.ends_with("_type") && !matches!(kind, "object_type"),
        }
    }
    false
}

fn module_literal<'tree>(node: Node<'tree>, text: &[u8]) -> Option<(Node<'tree>, bool)> {
    match node.kind() {
        "import_statement" | "export_statement" => {
            Some((node.child_by_field_name("source")?, type_only(node)))
        }
        "import_require_clause" => Some((
            node.child_by_field_name("source")?,
            node.parent().is_some_and(type_only),
        )),
        "call_expression" => {
            let callee = node.child_by_field_name("function")?;
            if !matches!(callee.kind(), "identifier" | "import")
                || !matches!(callee.utf8_text(text).ok()?, "require" | "import")
            {
                return None;
            }
            Some((
                node.child_by_field_name("arguments")?.named_child(0)?,
                in_type_context(node),
            ))
        }
        _ => None,
    }
}

fn module_graph(workspace: &Path, entry: &str) -> Result<ImpactSnapshot, String> {
    let mut result = ImpactSnapshot::new("modules");
    let ts_config = crate::canvas_structure::ts_paths::TsPathConfig::load(workspace);
    let mut paths = Vec::new();
    // Use only ignore rules in this workspace, independent of the user's global Git config.
    let walk = WalkBuilder::new(workspace)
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
                    !ty.is_symlink()
                        && e.file_name().to_str().is_some_and(|name| {
                            !name.starts_with('.')
                                && (!ty.is_dir()
                                    || (!crate::should_skip_source_search_dir(name)
                                        && !matches!(name, "vendor" | "test-results" | "build")))
                        })
                })
        })
        .build();
    for (i, item) in walk.enumerate() {
        if i >= MAX_ENTRIES || paths.len() >= MAX_FILES - 1 {
            result.truncated = true;
            break;
        }
        let Ok(item) = item else {
            result.skipped += 1;
            continue;
        };
        if item.error().is_some() {
            result.skipped += 1;
        }
        if !item.file_type().is_some_and(|ty| ty.is_file()) {
            if item.depth() == 40 {
                result.truncated = true;
            }
            continue;
        }
        let Some(path) = item
            .path()
            .strip_prefix(workspace)
            .ok()
            .and_then(crate::portable_relative_path)
        else {
            result.skipped += 1;
            continue;
        };
        if is_module(&path) && path != entry {
            if !supported(&path) || validate_file_path(&path).is_err() {
                result.skipped += 1;
            } else {
                paths.push(path);
            }
        }
    }
    // Always parse the requested module, even on a partial project scan.
    paths.insert(0, entry.to_owned());
    let files: HashMap<&str, usize> = paths
        .iter()
        .enumerate()
        .map(|(i, p)| (p.as_str(), i))
        .collect();
    // Limit both memory and parallelism. Assign large files first to keep workers balanced.
    let mut modules = Vec::new();
    let mut remaining = MAX_CODE_BYTES;
    for (from, file) in paths.iter().enumerate() {
        let bytes = open_regular_workspace_file(file, workspace)
            .ok()
            .and_then(|file| {
                let size = file.metadata().ok()?.len();
                if size > MAX_FILE_BYTES as u64 {
                    return None;
                }
                let mut bytes = Vec::new();
                file.take(MAX_FILE_BYTES as u64 + 1)
                    .read_to_end(&mut bytes)
                    .ok()?;
                (bytes.len() <= MAX_FILE_BYTES
                    && std::str::from_utf8(&bytes).is_ok()
                    && !bytes.contains(&0))
                .then_some(bytes)
            });
        let Some(bytes) = bytes else {
            if from == 0 {
                return Err("CANVAS_IMPACT_ENTRY_UNREADABLE".into());
            }
            result.skipped += 1;
            continue;
        };
        if bytes.len() > remaining {
            result.truncated = true;
            result.skipped += paths.len() - from;
            break;
        }
        remaining -= bytes.len();
        if std::str::from_utf8(&bytes).is_ok_and(|code| {
            code.contains("import") || code.contains("export") || code.contains("require")
        }) {
            modules.push((from, bytes));
        }
    }
    let workers = std::thread::available_parallelism()
        .map_or(1, usize::from)
        .clamp(1, 4)
        .min(modules.len().max(1));
    modules.sort_unstable_by_key(|(id, data)| (std::cmp::Reverse(data.len()), *id));
    let results = std::thread::scope(|scope| {
        let mut handles = Vec::new();
        let files = &files;
        let paths = &paths;
        let ts_config = &ts_config;
        for start in 0..workers {
            let group = modules.iter().skip(start).step_by(workers);
            handles.push(scope.spawn(move || parse_modules(group, paths, files, ts_config)));
        }
        handles
            .into_iter()
            .map(|handle| handle.join().map_err(|_| "CANVAS_IMPACT_PARSER")?)
            .collect::<Result<Vec<_>, String>>()
    })?;
    for worker in results {
        result.skipped += worker.skipped;
        result.unresolved += worker.unresolved;
        result.truncated |= worker.truncated;
        result.links.extend(worker.links);
    }
    result.links.sort_unstable();
    if result.links.len() > MAX_LINKS {
        result.truncated = true;
        result.links.truncate(MAX_LINKS);
    }
    result.paths = paths;
    Ok(result)
}

fn parse_modules<'a>(
    group: impl Iterator<Item = &'a (usize, Vec<u8>)>,
    paths: &[String],
    files: &HashMap<&str, usize>,
    ts_config: &crate::canvas_structure::ts_paths::TsPathConfig,
) -> Result<ImpactSnapshot, String> {
    let mut result = ImpactSnapshot::new("modules");
    let mut parser = Parser::new();
    for &(from, ref bytes) in group {
        let language = match paths[from].rsplit('.').next() {
            Some("ts" | "mts" | "cts") => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Some("tsx") => tree_sitter_typescript::LANGUAGE_TSX.into(),
            _ => tree_sitter_javascript::LANGUAGE.into(),
        };
        parser
            .set_language(&language)
            .map_err(|_| "CANVAS_IMPACT_PARSER")?;
        let started = std::time::Instant::now();
        let Some(tree) = parser.parse_with_options(
            &mut |offset, _| bytes.get(offset..).unwrap_or_default(),
            None,
            Some(tree_sitter::ParseOptions::new().progress_callback(
                &mut |_: &tree_sitter::ParseState| {
                    if started.elapsed().as_secs() >= 2 {
                        std::ops::ControlFlow::Break(())
                    } else {
                        std::ops::ControlFlow::Continue(())
                    }
                },
            )),
        ) else {
            parser.reset();
            if from == 0 {
                return Err("CANVAS_IMPACT_PARSER".into());
            }
            result.skipped += 1;
            continue;
        };
        if tree.root_node().has_error() {
            result.skipped += 1;
        }
        let mut edges = BTreeMap::new();
        let mut cursor = tree.walk();
        loop {
            let node = cursor.node();
            if let Some((literal, types)) = module_literal(node, bytes) {
                let raw = literal.utf8_text(bytes).unwrap_or_default();
                if literal.kind() != "string"
                    || raw.len() < 2
                    || !raw.starts_with(['\'', '"'])
                    || raw.as_bytes().first() != raw.as_bytes().last()
                {
                    result.unresolved += 1;
                } else {
                    let spec = &raw[1..raw.len() - 1];
                    let is_relative = spec.starts_with("./") || spec.starts_with("../");
                    let is_alias =
                        crate::canvas_structure::ts_paths::matches_configured_alias(spec, ts_config);
                    if is_relative || is_alias || ts_config.base_url.is_some() {
                        if let Some(to) = crate::canvas_structure::ts_paths::resolve_ts_specifier(
                            &paths[from],
                            spec,
                            files,
                            ts_config,
                        ) {
                            let link = (from, to, node.start_position().row + 1, types);
                            let previous = edges.entry(to).or_insert(link);
                            if previous.3 && !types {
                                *previous = link;
                            }
                        } else if (is_relative || is_alias)
                            && !matches!(
                                spec.rsplit('.').next(),
                                Some("css" | "scss" | "less" | "json" | "svg" | "png" | "jpg")
                            )
                        {
                            result.unresolved += 1;
                        }
                    }
                }
            }
            if cursor.goto_first_child() {
                continue;
            }
            while !cursor.goto_next_sibling() {
                if !cursor.goto_parent() {
                    break;
                }
            }
            if cursor.depth() == 0 {
                break;
            }
        }
        for link in edges.into_values() {
            result.add_link(link);
        }
    }
    Ok(result)
}

fn structure_impact_graph(
    root: &Path,
    entry: &str,
    kind: &'static str,
    domain: crate::canvas_structure::StructureDomain,
) -> Result<ImpactSnapshot, String> {
    let snapshot =
        crate::canvas_structure::scan_canvas_structure_with_domain(root, "", Some(domain))?;
    let mut result = ImpactSnapshot::new(kind);
    let mut path_index: HashMap<String, usize> = HashMap::new();
    for file in &snapshot.files {
        if result.paths.len() >= MAX_FILES {
            result.truncated = true;
            break;
        }
        if !path_index.contains_key(&file.path) {
            let idx = result.paths.len();
            path_index.insert(file.path.clone(), idx);
            result.paths.push(file.path.clone());
        }
    }
    let root_idx = if let Some(&idx) = path_index.get(entry) {
        idx
    } else if result.paths.len() < MAX_FILES {
        let idx = result.paths.len();
        path_index.insert(entry.to_owned(), idx);
        result.paths.push(entry.to_owned());
        idx
    } else {
        return Err("CANVAS_IMPACT_LIMIT".into());
    };
    result.root = root_idx;
    let mut edges: std::collections::BTreeMap<(usize, usize), usize> =
        std::collections::BTreeMap::new();
    for &(a, b, _, line, _, _) in &snapshot.links {
        let Some(fa_path) = snapshot
            .types
            .get(a)
            .and_then(|t| snapshot.files.get(t.file))
            .map(|f| f.path.as_str())
        else {
            continue;
        };
        let Some(fb_path) = snapshot
            .types
            .get(b)
            .and_then(|t| snapshot.files.get(t.file))
            .map(|f| f.path.as_str())
        else {
            continue;
        };
        let (Some(&fa), Some(&fb)) = (path_index.get(fa_path), path_index.get(fb_path)) else {
            continue;
        };
        if fa == fb {
            continue;
        }
        let clamped_line = line.max(1).min(MAX_FILE_BYTES + 1);
        edges
            .entry((fa, fb))
            .and_modify(|prev| {
                if clamped_line < *prev {
                    *prev = clamped_line;
                }
            })
            .or_insert(clamped_line);
    }
    for ((fa, fb), line) in edges {
        result.add_link((fa, fb, line, false));
    }
    result.skipped = snapshot.skipped;
    result.truncated |= snapshot.truncated;
    result.unresolved = snapshot.broken_links.len() + snapshot.ambiguous;
    Ok(result)
}

pub fn scan_canvas_dependencies(root: &Path, path: &str) -> Result<ImpactSnapshot, String> {
    validate_file_path(path)?;
    if !supported(path) {
        return Err("CANVAS_IMPACT_UNSUPPORTED".into());
    }
    let target = root.join(path);
    if !target.is_file() || target.canonicalize().ok().as_ref() != Some(&target) {
        return Err("CANVAS_IMPACT_ENTRY_UNREADABLE".into());
    }
    let data = if is_module(path) {
        module_graph(root, path)?
    } else if is_gdscript_impact(path) {
        structure_impact_graph(
            root,
            path,
            "gdscript",
            crate::canvas_structure::StructureDomain::Gdscript,
        )?
    } else if is_markdown_impact(path) {
        structure_impact_graph(
            root,
            path,
            "markdown",
            crate::canvas_structure::StructureDomain::Markdown,
        )?
    } else {
        crate::unity_assembly_dependencies::canvas_assembly_graph(root, path)?
    };
    data.validate(path)?;
    Ok(data)
}

#[tauri::command]
pub(crate) async fn canvas_dependency_graph(
    workspace: String,
    path: String,
) -> Result<ImpactSnapshot, String> {
    // Bound expensive all-project scans across tabs.
    static ACTIVE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    run_file_read_io(move || {
        let _guard = ACTIVE.try_lock().map_err(|_| "CANVAS_IMPACT_BUSY")?;
        scan_canvas_dependencies(&crate::canonicalize_workspace_dir(&workspace)?, &path)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn write(root: &Path, path: &str, text: &str) {
        let file = root.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }

    #[test]
    fn uses_syntax_and_relative_resolution_for_evidence() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        write(&root, "src/data.ts", "export interface Data {}");
        write(
            &root,
            "src/app.tsx",
            r#"// import './decoy'
const sample = "require('./decoy')";
import type { Data } from './data';
import './data.js';
export { type Item } from '../folder';
import 'react';
void import('./late.mjs');
require('./missing');
require(dynamic);
import './app.css';"#,
        );
        write(&root, "src/late.mts", "export const late = 1;");
        write(
            &root,
            "folder/index.ts",
            "export type { Data as Item } from '../src/data';",
        );
        write(&root, "src/decoy.ts", "");
        write(&root, "src/.gitignore", "/generated/\n");
        write(&root, "src/generated/vendor.ts", "export * from '../data';");
        write(&root, "other.ts", "import { type Data } from './src/data'");
        write(&root, "module.cjs", "const a = require('./src/data');");
        write(&root, "node_modules/skipped.ts", "import '../src/data'");
        write(&root, ".private/private.ts", "export * from '../src/data'");
        write(&root, "dist/app.js", "import '../src/data'");
        let graph = scan_canvas_dependencies(&root, "src/data.ts").unwrap();
        assert_eq!(graph.paths.len(), 7);
        let id = |path: &str| graph.paths.iter().position(|name| name == path).unwrap();
        let app = id("src/app.tsx");
        assert!(graph.links.contains(&(app, graph.root, 4, false)));
        assert!(graph.links.contains(&(app, id("folder/index.ts"), 5, true)));
        assert!(graph.links.contains(&(app, id("src/late.mts"), 7, false)));
        assert!(graph
            .links
            .contains(&(id("folder/index.ts"), graph.root, 1, true)));
        assert!(graph.links.contains(&(id("other.ts"), graph.root, 1, true)));
        assert!(graph
            .links
            .contains(&(id("module.cjs"), graph.root, 1, false)));
        assert_eq!(graph.links.len(), 6);
        assert_eq!(graph.unresolved, 2);
        assert!(!graph.truncated);
        assert_eq!(graph.skipped, 0);
        assert!(!serde_json::to_string(&graph)
            .unwrap()
            .contains("interface Data"));
    }

    #[test]
    fn inline_import_types_do_not_become_runtime_imports() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        write(&root, "mod.ts", "export interface T {}");
        for (name, expression) in [
            ("a", r#"type Model = import('./mod').T;"#),
            ("b", r#"interface Props { value?: import("./mod").T }"#),
            ("c", r#"type P = Promise<import("./mod").T>;"#),
            ("d", r#"type A = typeof import("./mod");"#),
            ("e", r#"type V = string | import("./mod").T;"#),
            ("f", r#"const lazy = () => import("./mod");"#),
            ("g", r#"import alias = require("./mod");"#),
            ("h", r#"const value = import("./mod") as unknown;"#),
        ] {
            write(&root, &format!("{name}.ts"), expression);
        }
        let indexed = r#"interface S { t?: import("./mod").T["workType"]; }"#;
        write(&root, "i.ts", indexed);
        let graph = scan_canvas_dependencies(&root, "mod.ts").unwrap();
        assert_eq!(graph.links.len(), 9);
        for (id, _, _, ty) in &graph.links {
            assert_eq!(
                *ty,
                !matches!(graph.paths[*id].as_str(), "f.ts" | "g.ts" | "h.ts"),
                "{}",
                graph.paths[*id]
            );
        }
    }

    #[test]
    fn invalid_entries_never_escape_the_workspace_or_read_arbitrary_sources() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        write(&root, "main.ts", "import './bad'");
        write(&root, "bad.ts", "zero\0byte");
        write(&root, "too-large.jsx", &" ".repeat(MAX_FILE_BYTES + 1));
        write(&root, ".hidden/entry.ts", "");
        write(&root, "other.rb", "");
        for path in [
            "",
            "../other.ts",
            "/src/app.ts",
            "C:\\app.js",
            "bad.ts",
            "too-large.jsx",
            "missing.ts",
            ".hidden/entry.ts",
            "other.rb",
            "src/a.cs",
            "assets//invalid.ts",
        ] {
            assert!(scan_canvas_dependencies(&root, path).is_err(), "{path}");
        }
        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            write(outside.path(), "external.ts", "import './main';");
            std::os::unix::fs::symlink(outside.path().join("external.ts"), root.join("link.ts"))
                .unwrap();
            assert!(scan_canvas_dependencies(&root, "link.ts").is_err());
        }
        let graph = scan_canvas_dependencies(&root, "main.ts").unwrap();
        assert_eq!(graph.skipped, 2);
        assert!(!graph
            .paths
            .iter()
            .any(|path| path.starts_with('.') || path.ends_with("link.ts")));
    }

    #[test]
    fn embedded_package_lock_uses_a_file_locator_and_checks_its_local_manifest() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        let entry = "Packages/com.example.engine/Runtime/Entry.cs";
        let manifest = "Packages/com.example.engine/package.json";
        write(
            &root,
            "Packages/packages-lock.json",
            r#"{"dependencies":{"com.example.engine":{"source":"embedded","version":"file:com.example.engine"}}}"#,
        );
        write(
            &root,
            manifest,
            r#"{"name":"com.example.engine","version":"0.1.0"}"#,
        );
        write(&root, entry, "public class Entry {}");
        write(
            &root,
            "Packages/com.example.engine/Runtime/Core.asmdef",
            r#"{"name":"Core"}"#,
        );
        write(
            &root,
            "Assets/Client/Client.asmdef",
            r#"{"name":"Client","references":["Core"]}"#,
        );
        let snapshot = scan_canvas_dependencies(&root, entry).unwrap();
        assert_eq!(
            snapshot.paths[snapshot.root],
            "Packages/com.example.engine/Runtime/Core.asmdef"
        );
        assert_eq!(snapshot.links.len(), 1);
        write(&root, manifest, r#"{"name":"different","version":"0.1.0"}"#);
        assert!(scan_canvas_dependencies(&root, entry).is_err());
        write(
            &root,
            manifest,
            r#"{"name":"com.example.engine","version":"0.1.0"}"#,
        );
        write(
            &root,
            "Packages/packages-lock.json",
            r#"{"dependencies":{"com.example.engine":{"source":"embedded","version":"file:../outside"}}}"#,
        );
        assert!(scan_canvas_dependencies(&root, entry).is_err());
    }

    #[test]
    fn matches_assembly_owner_guid_and_asmref_without_guessing_class_calls() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path().canonicalize().unwrap();
        write(
            &root,
            "Packages/packages-lock.json",
            r#"{"dependencies":{}}"#,
        );
        write(
            &root,
            "Assets/Core/Core.asmdef",
            r#"{"name":"Core","references":[]}"#,
        );
        write(
            &root,
            "Assets/Core/Core.asmdef.meta",
            "guid: 1234567890abcdef1234567890abcdef",
        );
        write(&root, "Assets/Core/State.cs", "class State {}");
        write(
            &root,
            "Assets/App/App.asmdef",
            r#"{"name":"App","references":["GUID:1234567890ABCDEF1234567890ABCDEF","Unknown"]}"#,
        );
        write(
            &root,
            "Assets/View/View.asmdef",
            r#"{"name":"View","references":["App"]}"#,
        );
        write(
            &root,
            "Assets/Extra/Extra.asmref",
            r#"{"reference":"Core"}"#,
        );
        write(&root, "Assets/Extra/Other.cs", "class Other {}");
        write(&root, "Assets/Unowned.cs", "class Unowned {}");
        for entry in [
            "Assets/Core/State.cs",
            "Assets/Core/Core.asmdef",
            "Assets/Extra/Other.cs",
            "Assets/Extra/Extra.asmref",
        ] {
            let snapshot = scan_canvas_dependencies(&root, entry).unwrap();
            assert_eq!(snapshot.kind, "assemblies");
            assert_eq!(snapshot.paths[snapshot.root], "Assets/Core/Core.asmdef");
            assert_eq!(snapshot.paths.len(), 3);
            assert_eq!(snapshot.links.len(), 2);
            assert!(snapshot.links.iter().any(|&(from, to, line, types)| {
                snapshot.paths[from] == "Assets/App/App.asmdef"
                    && to == snapshot.root
                    && line == 0
                    && !types
            }));
            assert_eq!(snapshot.unresolved, 1);
            assert!(!snapshot.truncated);
        }
        assert_eq!(
            scan_canvas_dependencies(&root, "Assets/Unowned.cs").unwrap_err(),
            "CANVAS_IMPACT_NO_ASSEMBLY"
        );
        write(
            &root,
            "Assets/Second/Second.asmdef",
            r#"{"name":"Core","references":[]}"#,
        );
        assert_eq!(
            scan_canvas_dependencies(&root, "Assets/Extra/Other.cs").unwrap_err(),
            "CANVAS_IMPACT_AMBIGUOUS"
        );
    }

    #[test]
    fn resolves_tsconfig_jsonc_paths_aliases_and_counts_broken_alias() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        write(
            &root,
            "tsconfig.json",
            r#"{
              // JSONC line comment with url "https://example.com"
              "compilerOptions": {
                "baseUrl": ".",
                "paths": {
                  "@/*": ["src/*"], /* trailing comma next */
                },
              },
            }"#,
        );
        write(&root, "src/util.ts", "export const sum = (a: number, b: number) => a + b;\n");
        write(
            &root,
            "src/app.ts",
            "import { sum } from '@/util';\nimport { nope } from '@/missing';\nimport React from 'react';\nexport const run = () => sum(1, 2) + (nope ? 0 : 0) + (React ? 0 : 0);\n",
        );
        let snapshot = scan_canvas_dependencies(&root, "src/util.ts").unwrap();
        assert_eq!(snapshot.kind, "modules");
        assert!(snapshot.links.iter().any(|&(from, to, line, types)| {
            snapshot.paths[from] == "src/app.ts"
                && snapshot.paths[to] == "src/util.ts"
                && line == 1
                && !types
        }));
        assert_eq!(snapshot.unresolved, 1, "broken @/missing counts; npm react does not");
    }

    #[test]
    fn gdscript_impact_traces_preload_extends_and_tscn_packed_scenes_including_cycles() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        write(
            &root,
            "project.godot",
            "[application]\nconfig/features=PackedStringArray(\"4.4\")\n",
        );
        write(
            &root,
            "scripts/base.gd",
            "class_name BaseActor\nextends Node\nfunc tick() -> void:\n\tpass\n",
        );
        write(
            &root,
            "scripts/player.gd",
            "class_name Player\nextends BaseActor\nconst HUD := preload(\"res://scenes/hud.tscn\")\n",
        );
        write(
            &root,
            "scenes/hud.tscn",
            "[gd_scene format=3]\n[ext_resource type=\"PackedScene\" path=\"res://scenes/main.tscn\" id=\"1\"]\n",
        );
        write(
            &root,
            "scenes/main.tscn",
            "[gd_scene format=3]\n[ext_resource type=\"Script\" path=\"res://scripts/player.gd\" id=\"1\"]\n",
        );
        let snap = scan_canvas_dependencies(&root, "scripts/player.gd").unwrap();
        assert_eq!(snap.kind, "gdscript");
        assert!(snap.links.iter().any(|&(a, b, _, types)| {
            snap.paths[a] == "scenes/main.tscn"
                && snap.paths[b] == "scripts/player.gd"
                && !types
        }));
        assert!(snap.links.iter().any(|&(a, b, _, _)| {
            snap.paths[a] == "scenes/hud.tscn" && snap.paths[b] == "scenes/main.tscn"
        }));
        assert!(snap.links.iter().any(|&(a, b, _, _)| {
            snap.paths[a] == "scripts/player.gd" && snap.paths[b] == "scripts/base.gd"
        }));
    }

    #[test]
    fn markdown_impact_traces_relative_and_wikilinks_across_docs_and_code() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        write(&root, "src/core.ts", "export const core = 1;\n");
        write(
            &root,
            "docs/spec.md",
            "# Spec\nUses [core](../src/core.ts) and [broken](./nope.md).\n",
        );
        write(&root, "docs/index.md", "# Index\nSee [[spec]].\n");
        let snap = scan_canvas_dependencies(&root, "docs/spec.md").unwrap();
        assert_eq!(snap.kind, "markdown");
        assert!(snap.links.iter().any(|&(a, b, _, _)| {
            snap.paths[a] == "docs/index.md" && snap.paths[b] == "docs/spec.md"
        }));
        assert!(snap.links.iter().any(|&(a, b, _, _)| {
            snap.paths[a] == "docs/spec.md" && snap.paths[b] == "src/core.ts"
        }));
        assert!(snap.unresolved >= 1);
    }
}
