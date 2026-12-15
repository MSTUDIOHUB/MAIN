//! Bounded, read-only C# structure for Canvas. Store declarations and line
//! references, never file bodies, expressions, project settings or provider data.
mod csharp;

use crate::{canvas_store::validate_file_path, run_file_read_io};
use ignore::WalkBuilder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    io::Read,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_ENTRIES: usize = 60_000;
const MAX_FILES: usize = 2_000;
const MAX_FILE_BYTES: usize = 1024 * 1024;
const MAX_BYTES: usize = 32 * MAX_FILE_BYTES;
const MAX_TYPES: usize = 5_000;
const MAX_MEMBERS: usize = 18_000;
const MAX_LINKS: usize = 18_000;
const MAX_SNAPSHOT_BYTES: usize = 3 * 1024 * 1024;
pub(crate) const MAX_TEST_VARIANTS: usize = 32;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StructureSnapshot {
    pub scope: String,
    pub captured_at: u64,
    // Absent on snapshots created before change review was added.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub editor: Option<String>,
    pub files: Vec<StructureFile>,
    pub assemblies: Vec<StructureAssembly>,
    pub types: Vec<StructureType>,
    /// Declaring type, referenced type, relationship, 1-based source line,
    /// enclosing member, target method. Last two names can be absent.
    pub links: Vec<(usize, usize, Relation, usize, String, String)>,
    pub skipped: usize,
    pub ambiguous: usize,
    pub truncated: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct StructureFile {
    pub path: String,
    pub assembly: Option<usize>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub digest: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct StructureAssembly {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub digest: String,
    pub name: String,
    pub path: String,
    pub references: Vec<usize>,
    pub external: usize,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct StructureType {
    pub file: usize,
    pub line: usize,
    pub namespace: String,
    pub name: String,
    pub arity: usize,
    pub kind: String,
    /// Method / constructor declarations on this type, excluding nested types.
    pub methods: Vec<(String, usize)>,
    #[serde(
        default,
        rename = "methodHashes",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub method_hashes: Vec<String>,
    /// Method index and number of explicit TestCase variants (zero for a plain test,
    /// None for a declaration outside the supported EditMode subset).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tests: Vec<(usize, Option<usize>)>,
}

#[derive(Debug, Copy, Clone, Eq, PartialEq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Relation {
    Inherits,
    Implements,
    Creates,
    Calls,
    Uses,
}

fn include_component(name: &str) -> bool {
    !name.starts_with('.')
        && !name.ends_with('~')
        && !crate::should_skip_source_search_dir(name)
        && !matches!(name, "vendor" | "test-results" | "build")
}

pub(crate) fn valid_entry(path: &str) -> bool {
    path.is_empty()
        || (path.len() <= 512
            && validate_file_path(path).is_ok()
            && !path.contains(['\\', ':'])
            && path.split('/').all(include_component))
}

fn label(name: &str) -> bool {
    !name.trim().is_empty() && name.len() <= 192 && !name.chars().any(char::is_control)
}

fn line_ok(line: usize) -> bool {
    (1..=MAX_FILE_BYTES + 1).contains(&line)
}

pub(crate) fn digest_ok(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit())
}

impl StructureSnapshot {
    pub(crate) fn validate_trail(
        &self,
        trail: &[usize],
        focus: Option<usize>,
        method: Option<&str>,
    ) -> Result<(), String> {
        let invalid = "CANVAS_INVALID_BOARD: Invalid structure call path.";
        if trail.len() > 8 {
            return Err(invalid.into());
        }
        let mut at = focus;
        let mut name = method;
        for &i in trail.iter().rev() {
            let Some((a, b, Relation::Calls, _, caller, callee)) = self.links.get(i) else {
                return Err(invalid.into());
            };
            if Some(*b) != at
                || caller.is_empty()
                || callee.is_empty()
                || name.is_some_and(|m| m != callee)
            {
                return Err(invalid.into());
            }
            at = Some(*a);
            name = Some(caller);
        }
        Ok(())
    }

    pub fn validate(&self, entry: &str) -> Result<(), String> {
        let invalid = "CANVAS_INVALID_BOARD: Invalid code structure.";
        if !valid_entry(entry)
            || !valid_entry(&self.scope)
            || self.captured_at > 8_640_000_000_000_000
            || (!self.revision.is_empty() && !digest_ok(&self.revision))
            || self.editor.as_ref().is_some_and(|s| !label(s))
            || self.files.is_empty()
            || self.files.len() > MAX_FILES
            || self.assemblies.len() > 1024
            || self.types.is_empty()
            || self.types.len() > MAX_TYPES
            || self.links.len() > MAX_LINKS
        {
            return Err(invalid.into());
        }
        let in_scope = |p: &str| {
            valid_entry(p) && (self.scope.is_empty() || Path::new(p).starts_with(&self.scope))
        };
        let mut paths = HashSet::new();
        for f in &self.files {
            if !in_scope(&f.path)
                || !f.path.ends_with(".cs")
                || !(self.revision.is_empty() && f.digest.is_empty() || digest_ok(&f.digest))
                || !paths.insert(f.path.as_str())
                || f.assembly
                    .is_some_and(|index| index >= self.assemblies.len())
            {
                return Err(invalid.into());
            }
        }
        for asm in &self.assemblies {
            if !in_scope(&asm.path)
                || !asm.path.ends_with(".asmdef")
                || !paths.insert(asm.path.as_str())
                || !label(&asm.name)
                || !(self.revision.is_empty() && asm.digest.is_empty() || digest_ok(&asm.digest))
                || asm.references.iter().any(|&i| i >= self.assemblies.len())
            {
                return Err(invalid.into());
            }
        }
        if !entry.is_empty() && entry != self.scope && !paths.contains(entry) {
            return Err(invalid.into());
        }
        let mut methods = 0;
        for t in &self.types {
            methods += t.methods.len();
            if !line_ok(t.line)
                || t.file >= self.files.len()
                || !label(&t.name)
                || t.arity > 128
                || (!t.namespace.is_empty() && !label(&t.namespace))
                || !matches!(
                    t.kind.as_str(),
                    "class" | "interface" | "struct" | "enum" | "record" | "delegate"
                )
                || methods > MAX_MEMBERS
                || (!(self.revision.is_empty() && t.method_hashes.is_empty())
                    && (t.method_hashes.len() != t.methods.len()
                        || t.method_hashes.iter().any(|h| !digest_ok(h))))
                || t.tests
                    .iter()
                    .any(|(i, n)| *i >= t.methods.len() || n.is_some_and(|n| n > MAX_TEST_VARIANTS))
                || t.tests.windows(2).any(|p| p[0].0 >= p[1].0)
                || t.methods
                    .iter()
                    .any(|(name, line)| !label(name) || !line_ok(*line))
            {
                return Err(invalid.into());
            }
        }
        if self.links.iter().any(|(a, b, _, line, source, target)| {
            a == b
                || *a >= self.types.len()
                || *b >= self.types.len()
                || !line_ok(*line)
                || (!source.is_empty() && !label(source))
                || (!target.is_empty() && !label(target))
        }) {
            return Err(invalid.into());
        }
        Ok(())
    }
}

fn scan_scope(root: &Path, entry: &str) -> Result<String, String> {
    if !valid_entry(entry) {
        return Err("CANVAS_STRUCTURE_INVALID_PATH".into());
    }
    if entry.is_empty() {
        return Ok(String::new());
    }
    let target = root.join(entry);
    if target.canonicalize().ok().as_deref() != Some(&target) {
        return Err("CANVAS_STRUCTURE_NOT_FOUND".into());
    }
    if target.is_dir() {
        return Ok(entry.into());
    }
    if !target.is_file() || !(entry.ends_with(".cs") || entry.ends_with(".asmdef")) {
        return Err("CANVAS_STRUCTURE_INVALID_PATH".into());
    }
    // A file chooses the initial focus, not a one-file graph.
    let mut parts = entry.split('/');
    if parts.next() == Some("Packages") {
        if let Some(id) = parts.next().filter(|_| entry.matches('/').count() >= 2) {
            return Ok(format!("Packages/{id}"));
        }
    }
    Ok(String::new())
}

fn scan_roots(root: &Path, scope: &str) -> Vec<PathBuf> {
    if !scope.is_empty() {
        return vec![root.join(scope)];
    }
    let subdirs: &[&str] = if root.join("Assets").is_dir() {
        &["Assets", "Packages"]
    } else if root.join("package.json").is_file() && root.join("Runtime").is_dir() {
        &["Runtime", "Editor", "Tests"]
    } else {
        return vec![root.to_owned()];
    };
    subdirs
        .iter()
        .map(|s| root.join(s))
        .filter(|p| p.is_dir() && p.canonicalize().ok().as_ref() == Some(p))
        .collect()
}

fn inventory(root: &Path, data: &mut StructureSnapshot, entry: &str) -> Result<(), String> {
    let mut metadata = Vec::new();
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
            if !name.ends_with(".cs") && !name.ends_with(".asmdef") && !name.ends_with(".asmref") {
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
            if path.ends_with(".cs") {
                if data.files.len() >= MAX_FILES {
                    data.truncated = true;
                    continue;
                }
                data.files.push(StructureFile {
                    path,
                    assembly: None,
                    digest: String::new(),
                });
            } else if metadata.len() < 2048 {
                metadata.push(path);
            } else {
                data.truncated = true;
            }
        }
    }
    if data.files.is_empty() {
        return Err("CANVAS_STRUCTURE_EMPTY".into());
    }
    data.files.sort_by_key(|f| f.path != entry);
    crate::unity_assembly_dependencies::structure_assemblies(root, &metadata, data);
    if entry.ends_with(".cs") && !data.files.iter().any(|f| f.path == entry)
        || entry.ends_with(".asmdef") && !data.assemblies.iter().any(|a| a.path == entry)
    {
        return Err("CANVAS_STRUCTURE_NOT_FOUND".into());
    }
    Ok(())
}

fn read_source(root: &Path, path: &str) -> Option<Vec<u8>> {
    if root.join(path).canonicalize().ok()? != root.join(path) {
        return None;
    }
    let file = crate::open_regular_workspace_file(path, root).ok()?;
    if file.metadata().ok()?.len() > MAX_FILE_BYTES as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    file.take((MAX_FILE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() <= MAX_FILE_BYTES && !bytes.contains(&0) && std::str::from_utf8(&bytes).is_ok())
        .then_some(bytes)
}

pub fn scan_canvas_structure(root: &Path, entry: &str) -> Result<StructureSnapshot, String> {
    let mut data = StructureSnapshot {
        scope: scan_scope(root, entry)?,
        revision: String::new(),
        editor: crate::unity_editor::canvas_editmode::editor_label(root),
        captured_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
        assemblies: vec![],
        files: vec![],
        types: vec![],
        links: vec![],
        skipped: 0,
        ambiguous: 0,
        truncated: false,
    };
    inventory(root, &mut data, entry)?;
    csharp::extract(root, entry, &mut data)?;
    if data.types.is_empty() {
        return Err("CANVAS_STRUCTURE_EMPTY".into());
    }
    // Timestamp and live UI selection are not part of the scanned code identity.
    // Include assemblies and the Unity dependency manifests, never their contents in the board.
    let mut hash = Sha256::new();
    hash.update(
        serde_json::to_vec(&(&data.scope, &data.editor, &data.files, &data.assemblies))
            .map_err(|_| "CANVAS_STRUCTURE_LIMIT")?,
    );
    if data.editor.is_some() {
        for path in ["Packages/manifest.json", "Packages/packages-lock.json"] {
            hash.update(path);
            if let Some(bytes) = read_source(root, path) {
                hash.update(Sha256::digest(bytes));
            }
        }
    }
    data.revision = format!("{:x}", hash.finalize());
    data.validate(entry)?;
    if serde_json::to_vec(&data)
        .map_err(|_| "CANVAS_STRUCTURE_LIMIT")?
        .len()
        > MAX_SNAPSHOT_BYTES
    {
        return Err("CANVAS_STRUCTURE_LIMIT".into());
    }
    Ok(data)
}

#[tauri::command]
pub(crate) async fn canvas_code_structure(
    workspace: String,
    path: String,
) -> Result<StructureSnapshot, String> {
    static ACTIVE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    run_file_read_io(move || {
        let _guard = ACTIVE.try_lock().map_err(|_| "CANVAS_STRUCTURE_BUSY")?;
        scan_canvas_structure(&crate::canonicalize_workspace_dir(&workspace)?, &path)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn put(root: &Path, path: &str, text: &str) {
        let file = root.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }

    #[test]
    fn embedded_framework_indexes_declarations_and_typed_calls_with_real_line_numbers() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::create_dir(root.join("Assets")).unwrap();
        put(
            &root,
            "Packages/pkg/Core/Core.asmdef",
            r#"{"name":"Core","references":["Contracts","External"]}"#,
        );
        put(
            &root,
            "Packages/pkg/Api/Contracts.asmdef",
            r#"{"name":"Contracts","references":[]}"#,
        );
        put(&root, "Packages/pkg/Api/Api.cs", "namespace Api { public interface IModule { void Init(); } public interface ITickable : IModule {} }");
        put(&root, "Packages/pkg/Core/Worker.cs", "using Api;\nnamespace Core;\nclass Worker : ITickable { public void Init() {} class Nested {} }");
        let entry = "Packages/pkg/Core/Entry.cs";
        put(&root, entry, "namespace Core;\nclass Entry {\n Worker App { get; set; }\n void Awake() {\n App = new Worker();\n App?.Init();\n // App.Fail();\n var s = \"DO_NOT_STORE new Entry()\";\n }\n}");
        put(&root, "Assets/Outside.cs", "class Outside {}");
        let data = scan_canvas_structure(&root, entry).unwrap();
        assert_eq!(
            (&*data.scope, data.files.len(), data.types.len()),
            ("Packages/pkg", 3, 4)
        );
        let core = &data.assemblies[data.files[0].assembly.unwrap()];
        assert_eq!(core.name, "Core");
        assert_eq!(core.external, 1);
        assert_eq!(data.assemblies[core.references[0]].name, "Contracts");
        let has = |src, dst, kind, line, caller, method| {
            data.links.iter().any(|(from, to, k, l, a, b)| {
                (
                    data.types[*from].name.as_str(),
                    data.types[*to].name.as_str(),
                    *k,
                    *l,
                    a.as_str(),
                    b.as_str(),
                ) == (src, dst, kind, line, caller, method)
            })
        };
        assert!(has("Entry", "Worker", Relation::Creates, 5, "Awake", ""));
        assert!(has("Entry", "Worker", Relation::Calls, 6, "Awake", "Init"));
        assert!(has("Worker", "ITickable", Relation::Implements, 3, "", ""));
        assert!(has("ITickable", "IModule", Relation::Inherits, 1, "", ""));
        let call = data
            .links
            .iter()
            .position(|r| r.2 == Relation::Calls)
            .unwrap();
        let target = data.links[call].1;
        assert!(data
            .validate_trail(&[call], Some(target), Some("Init"))
            .is_ok());
        assert!(data
            .validate_trail(&[call], Some(target), Some("Other"))
            .is_err());
        assert!(data
            .validate_trail(&[call, call], Some(target), None)
            .is_err());
        let encoded = serde_json::to_string(&data).unwrap();
        assert!(!encoded.contains("DO_NOT_STORE") && !encoded.contains("Fail"));
        assert_eq!(scan_canvas_structure(&root, "").unwrap().types.len(), 5);
    }

    #[test]
    fn binds_unique_names_and_generic_arity_without_guessing_across_namespaces() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        put(
            &root,
            "Types.cs",
            "namespace A { class Base {} class Base<T> {} } namespace B { class Base {} }",
        );
        put(&root, "Calls.cs", "using A; using B; namespace Game { class Unclear : Base {} class Generic : Base<int> {} class Qualified : B.Base {} }");
        let data = scan_canvas_structure(&root, "").unwrap();
        assert!(data.ambiguous > 0);
        let links: Vec<_> = data
            .links
            .iter()
            .map(|(a, b, ..)| {
                let dst = &data.types[*b];
                (
                    data.types[*a].name.as_str(),
                    dst.namespace.as_str(),
                    dst.arity,
                )
            })
            .collect();
        assert_eq!(links, [("Generic", "A", 1), ("Qualified", "B", 0)]);
    }

    #[test]
    fn scope_is_project_relative_and_ignores_generated_private_and_linked_sources() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        put(&root, "Runtime/A.cs", "class A {}");
        put(&root, ".gitignore", "Ignored/\n");
        for dir in [
            "LocalOnly~",
            "Library",
            "bin",
            "obj",
            "Ignored",
            ".MAIN",
            "node_modules",
        ] {
            put(&root, &format!("{dir}/Hidden.cs"), "class Hidden {}");
        }
        put(&root, "Broken.cs", "not\0text");
        put(&root, "Other.txt", "class Text {}");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("LocalOnly~"), root.join("Linked")).unwrap();
            std::os::unix::fs::symlink(root.join("LocalOnly~/Hidden.cs"), root.join("Alias.cs"))
                .unwrap();
            assert!(scan_canvas_structure(&root, "Linked").is_err());
            assert!(scan_canvas_structure(&root, "Alias.cs").is_err());
        }
        for path in [
            "../Runtime",
            "./Runtime",
            "Runtime//A.cs",
            "/etc",
            "C:\\repo",
            ".MAIN",
            "LocalOnly~",
            "Other.txt",
            "Broken.cs",
            "Missing",
        ] {
            assert!(scan_canvas_structure(&root, path).is_err(), "{path}");
        }
        let mut data = scan_canvas_structure(&root, "").unwrap();
        assert_eq!(
            (data.files.len(), data.types.len(), data.skipped),
            (1, 1, 1)
        );
        assert_eq!(data.types[0].name, "A");
        assert!(data.validate("Runtime/Missing.cs").is_err());
        data.files[0].path = "../Sibling/Script.cs".into();
        assert!(data.validate("").is_err());
    }
}
