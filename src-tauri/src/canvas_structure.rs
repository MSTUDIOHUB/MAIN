//! Bounded, read-only C# structure for Canvas. Store declarations and line
//! references, never file bodies, expressions, project settings or provider data.
mod csharp;
pub(crate) mod gdscript;
mod markdown;
pub(crate) mod ts_paths;
mod typescript;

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
const MAX_BROKEN_LINKS: usize = 1_000;
const MAX_TAGS: usize = 16;
const MAX_SNAPSHOT_BYTES: usize = 3 * 1024 * 1024;
pub(crate) const MAX_TEST_VARIANTS: usize = 32;

#[derive(Debug, Copy, Clone, Eq, PartialEq, Hash, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StructureDomain {
    #[default]
    Csharp,
    Gdscript,
    Markdown,
    Typescript,
}

impl StructureDomain {
    pub(crate) fn is_csharp(&self) -> bool {
        matches!(self, Self::Csharp)
    }
}

#[derive(Debug, Copy, Clone, Eq, PartialEq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BrokenLinkReason {
    MissingFile,
    MissingAnchor,
    Ambiguous,
}

#[derive(Debug, Clone, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StructureBrokenLink {
    pub source: usize,
    pub line: usize,
    pub target: String,
    pub reason: BrokenLinkReason,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StructureSnapshot {
    #[serde(default, skip_serializing_if = "StructureDomain::is_csharp")]
    pub domain: StructureDomain,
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub broken_links: Vec<StructureBrokenLink>,
    pub skipped: usize,
    pub ambiguous: usize,
    pub truncated: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}

#[derive(Debug, Copy, Clone, Eq, PartialEq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Relation {
    Inherits,
    Implements,
    Creates,
    Calls,
    Uses,
    Links,
    Embeds,
    References,
}

pub(crate) fn is_typescript_file(path: &str) -> bool {
    ts_paths::is_js_ts_file(path)
}

pub(crate) fn is_valid_label(name: &str) -> bool {
    label(name)
}

pub(super) fn is_markdown_file(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".md") || lower.ends_with(".markdown")
}

pub(super) fn truncate_utf8(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

pub(super) fn include_component(name: &str) -> bool {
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
            let Some((a, b, kind, _, caller, callee)) = self.links.get(i) else {
                return Err(invalid.into());
            };
            match self.domain {
                StructureDomain::Csharp | StructureDomain::Gdscript | StructureDomain::Typescript => {
                    if *kind != Relation::Calls
                        || Some(*b) != at
                        || caller.is_empty()
                        || callee.is_empty()
                        || name.is_some_and(|m| m != callee)
                    {
                        return Err(invalid.into());
                    }
                    at = Some(*a);
                    name = Some(caller);
                }
                StructureDomain::Markdown => {
                    if !matches!(
                        kind,
                        Relation::Links | Relation::Embeds | Relation::References
                    ) || Some(*b) != at
                        || name.is_some_and(|m| !callee.is_empty() && m != callee)
                    {
                        return Err(invalid.into());
                    }
                    at = Some(*a);
                    name = (!caller.is_empty()).then_some(caller.as_str());
                }
            }
        }
        Ok(())
    }

    pub fn validate(&self, entry: &str) -> Result<(), String> {
        let invalid = match self.domain {
            StructureDomain::Csharp => "CANVAS_INVALID_BOARD: Invalid code structure.",
            StructureDomain::Gdscript => "CANVAS_INVALID_BOARD: Invalid GDScript structure.",
            StructureDomain::Markdown => "CANVAS_INVALID_BOARD: Invalid document map.",
            StructureDomain::Typescript => "CANVAS_INVALID_BOARD: Invalid TS/JS code structure.",
        };
        if !valid_entry(entry)
            || !valid_entry(&self.scope)
            || self.captured_at > 8_640_000_000_000_000
            || (!self.revision.is_empty() && !digest_ok(&self.revision))
            || self.files.is_empty()
            || self.files.len() > MAX_FILES
            || self.types.is_empty()
            || self.types.len() > MAX_TYPES
            || self.links.len() > MAX_LINKS
        {
            return Err(invalid.into());
        }
        let mut paths = HashSet::new();
        let mut methods = 0;
        match self.domain {
            StructureDomain::Csharp => {
                if self.editor.as_ref().is_some_and(|s| !label(s))
                    || self.assemblies.len() > 1024
                    || !self.broken_links.is_empty()
                {
                    return Err(invalid.into());
                }
                let in_scope = |p: &str| {
                    valid_entry(p) && (self.scope.is_empty() || Path::new(p).starts_with(&self.scope))
                };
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
                        || !(self.revision.is_empty() && asm.digest.is_empty()
                            || digest_ok(&asm.digest))
                        || asm.references.iter().any(|&i| i >= self.assemblies.len())
                    {
                        return Err(invalid.into());
                    }
                }
                if !entry.is_empty() && entry != self.scope && !paths.contains(entry) {
                    return Err(invalid.into());
                }
                for t in &self.types {
                    methods += t.methods.len();
                    if !line_ok(t.line)
                        || t.file >= self.files.len()
                        || !label(&t.name)
                        || t.arity > 128
                        || !t.tags.is_empty()
                        || (!t.namespace.is_empty() && !label(&t.namespace))
                        || !matches!(
                            t.kind.as_str(),
                            "class" | "interface" | "struct" | "enum" | "record" | "delegate"
                        )
                        || methods > MAX_MEMBERS
                        || (!(self.revision.is_empty() && t.method_hashes.is_empty())
                            && (t.method_hashes.len() != t.methods.len()
                                || t.method_hashes.iter().any(|h| !digest_ok(h))))
                        || t.tests.iter().any(|(i, n)| {
                            *i >= t.methods.len() || n.is_some_and(|n| n > MAX_TEST_VARIANTS)
                        })
                        || t.tests.windows(2).any(|p| p[0].0 >= p[1].0)
                        || t.methods
                            .iter()
                            .any(|(name, line)| !label(name) || !line_ok(*line))
                    {
                        return Err(invalid.into());
                    }
                }
                if self.links.iter().any(|(a, b, kind, line, source, target)| {
                    a == b
                        || *a >= self.types.len()
                        || *b >= self.types.len()
                        || !matches!(
                            kind,
                            Relation::Inherits
                                | Relation::Implements
                                | Relation::Creates
                                | Relation::Calls
                                | Relation::Uses
                        )
                        || !line_ok(*line)
                        || (!source.is_empty() && !label(source))
                        || (!target.is_empty() && !label(target))
                }) {
                    return Err(invalid.into());
                }
            }
            StructureDomain::Gdscript => {
                if self.editor.as_ref().is_some_and(|s| !label(s))
                    || !self.assemblies.is_empty()
                    || !self.broken_links.is_empty()
                {
                    return Err(invalid.into());
                }
                let in_scope = |p: &str| {
                    valid_entry(p) && (self.scope.is_empty() || Path::new(p).starts_with(&self.scope))
                };
                for f in &self.files {
                    if !in_scope(&f.path)
                        || !(gdscript::is_gdscript_file(&f.path) || gdscript::is_tscn_file(&f.path))
                        || !(self.revision.is_empty() && f.digest.is_empty() || digest_ok(&f.digest))
                        || !paths.insert(f.path.as_str())
                        || f.assembly.is_some()
                    {
                        return Err(invalid.into());
                    }
                }
                if !entry.is_empty()
                    && entry != self.scope
                    && !gdscript::is_project_godot(entry)
                    && !paths.contains(entry)
                {
                    return Err(invalid.into());
                }
                for t in &self.types {
                    methods += t.methods.len();
                    if !line_ok(t.line)
                        || t.file >= self.files.len()
                        || !label(&t.name)
                        || t.arity != 0
                        || !t.tags.is_empty()
                        || (!t.namespace.is_empty() && !label(&t.namespace))
                        || !matches!(t.kind.as_str(), "class" | "script" | "autoload" | "scene")
                        || methods > MAX_MEMBERS
                        || (!(self.revision.is_empty() && t.method_hashes.is_empty())
                            && (t.method_hashes.len() != t.methods.len()
                                || t.method_hashes.iter().any(|h| !digest_ok(h))))
                        || t.tests.iter().any(|(i, n)| {
                            *i >= t.methods.len() || n.is_some_and(|n| n > MAX_TEST_VARIANTS)
                        })
                        || t.tests.windows(2).any(|p| p[0].0 >= p[1].0)
                        || t.methods
                            .iter()
                            .any(|(name, line)| !label(name) || !line_ok(*line))
                    {
                        return Err(invalid.into());
                    }
                }
                if self.links.iter().any(|(a, b, kind, line, source, target)| {
                    a == b
                        || *a >= self.types.len()
                        || *b >= self.types.len()
                        || !matches!(
                            kind,
                            Relation::Inherits | Relation::Creates | Relation::Calls | Relation::Uses
                        )
                        || !line_ok(*line)
                        || (!source.is_empty() && !label(source))
                        || (!target.is_empty() && !label(target))
                }) {
                    return Err(invalid.into());
                }
            }
            StructureDomain::Typescript => {
                if self
                    .editor
                    .as_deref()
                    .is_some_and(|r| !matches!(r, "vitest" | "jest" | "node:test"))
                    || !self.assemblies.is_empty()
                    || !self.broken_links.is_empty()
                {
                    return Err(invalid.into());
                }
                let in_scope = |p: &str| {
                    valid_entry(p) && (self.scope.is_empty() || Path::new(p).starts_with(&self.scope))
                };
                for f in &self.files {
                    if !in_scope(&f.path)
                        || !is_typescript_file(&f.path)
                        || !(self.revision.is_empty() && f.digest.is_empty() || digest_ok(&f.digest))
                        || !paths.insert(f.path.as_str())
                        || f.assembly.is_some()
                    {
                        return Err(invalid.into());
                    }
                }
                if !entry.is_empty() && entry != self.scope && !paths.contains(entry) {
                    return Err(invalid.into());
                }
                for t in &self.types {
                    methods += t.methods.len();
                    if !line_ok(t.line)
                        || t.file >= self.files.len()
                        || !label(&t.name)
                        || t.arity > 128
                        || !t.tags.is_empty()
                        || (!t.namespace.is_empty() && !label(&t.namespace))
                        || !matches!(t.kind.as_str(), "module" | "class" | "interface")
                        || methods > MAX_MEMBERS
                        || (!(self.revision.is_empty() && t.method_hashes.is_empty())
                            && (t.method_hashes.len() != t.methods.len()
                                || t.method_hashes.iter().any(|h| !digest_ok(h))))
                        || t.tests.iter().any(|(i, n)| {
                            *i >= t.methods.len() || n.is_some_and(|n| n > MAX_TEST_VARIANTS)
                        })
                        || t.tests.windows(2).any(|p| p[0].0 >= p[1].0)
                        || t.methods
                            .iter()
                            .any(|(name, line)| !label(name) || !line_ok(*line))
                    {
                        return Err(invalid.into());
                    }
                }
                if self.links.iter().any(|(a, b, kind, line, source, target)| {
                    a == b
                        || *a >= self.types.len()
                        || *b >= self.types.len()
                        || !matches!(
                            kind,
                            Relation::Inherits
                                | Relation::Implements
                                | Relation::Creates
                                | Relation::Calls
                                | Relation::Uses
                        )
                        || !line_ok(*line)
                        || (!source.is_empty() && !label(source))
                        || (!target.is_empty() && !label(target))
                }) {
                    return Err(invalid.into());
                }
            }
            StructureDomain::Markdown => {
                if self.editor.is_some()
                    || !self.assemblies.is_empty()
                    || self.broken_links.len() > MAX_BROKEN_LINKS
                {
                    return Err(invalid.into());
                }
                for f in &self.files {
                    if !valid_entry(&f.path)
                        || !(self.revision.is_empty() && f.digest.is_empty() || digest_ok(&f.digest))
                        || !paths.insert(f.path.as_str())
                        || f.assembly.is_some()
                    {
                        return Err(invalid.into());
                    }
                }
                if !entry.is_empty() && entry != self.scope && !paths.contains(entry) {
                    return Err(invalid.into());
                }
                for t in &self.types {
                    methods += t.methods.len();
                    if !line_ok(t.line)
                        || t.file >= self.files.len()
                        || !label(&t.name)
                        || t.arity != 0
                        || !t.namespace.is_empty()
                        || !matches!(t.kind.as_str(), "doc" | "code")
                        || !t.tests.is_empty()
                        || t.tags.len() > MAX_TAGS
                        || t.tags.iter().any(|tag| !label(tag))
                        || methods > MAX_MEMBERS
                        || (!(self.revision.is_empty() && t.method_hashes.is_empty())
                            && (t.method_hashes.len() != t.methods.len()
                                || t.method_hashes.iter().any(|h| !digest_ok(h))))
                        || t.methods
                            .iter()
                            .any(|(name, line)| !label(name) || !line_ok(*line))
                    {
                        return Err(invalid.into());
                    }
                }
                if self.links.iter().any(|(a, b, kind, line, source, target)| {
                    a == b
                        || *a >= self.types.len()
                        || *b >= self.types.len()
                        || !matches!(
                            kind,
                            Relation::Links | Relation::Embeds | Relation::References
                        )
                        || !line_ok(*line)
                        || (!source.is_empty() && !label(source))
                        || (!target.is_empty() && !label(target))
                }) {
                    return Err(invalid.into());
                }
                if self.broken_links.iter().any(|broken| {
                    broken.source >= self.types.len()
                        || !line_ok(broken.line)
                        || !label(&broken.target)
                }) {
                    return Err(invalid.into());
                }
            }
        }
        Ok(())
    }
}

fn csharp_file_scope(entry: &str) -> String {
    // A file chooses the initial focus, not a one-file graph.
    let mut parts = entry.split('/');
    if parts.next() == Some("Packages") {
        if let Some(id) = parts.next().filter(|_| entry.matches('/').count() >= 2) {
            return format!("Packages/{id}");
        }
    }
    String::new()
}

fn has_file_matching(roots: &[PathBuf], predicate: impl Fn(&str) -> bool) -> bool {
    let mut remaining = 10_000usize;
    for dir in roots {
        let walk = WalkBuilder::new(dir)
            .standard_filters(false)
            .parents(false)
            .require_git(false)
            .git_ignore(true)
            .follow_links(false)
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
                return false;
            }
            remaining -= 1;
            let Ok(item) = item else { continue };
            if item.file_type().is_some_and(|ty| ty.is_file())
                && item.file_name().to_str().is_some_and(&predicate)
            {
                return true;
            }
        }
    }
    false
}

fn resolve_domain_and_scope(
    root: &Path,
    entry: &str,
    requested: Option<StructureDomain>,
) -> Result<(StructureDomain, String), String> {
    if !valid_entry(entry) {
        return Err("CANVAS_STRUCTURE_INVALID_PATH".into());
    }
    let scope = if entry.is_empty() {
        String::new()
    } else {
        let target = root.join(entry);
        if target.canonicalize().ok().as_deref() != Some(&target) {
            return Err("CANVAS_STRUCTURE_NOT_FOUND".into());
        }
        if target.is_file() {
            if gdscript::is_godot_entry_file(entry) {
                if requested.is_some_and(|d| d != StructureDomain::Gdscript) {
                    return Err("CANVAS_STRUCTURE_INVALID_PATH".into());
                }
                let gd_scope = if gdscript::is_project_godot(entry) {
                    entry.rsplit_once('/').map_or_else(String::new, |(d, _)| d.to_owned())
                } else {
                    String::new()
                };
                return Ok((StructureDomain::Gdscript, gd_scope));
            }
            if is_typescript_file(entry) {
                if requested.is_some_and(|d| d != StructureDomain::Typescript) {
                    return Err("CANVAS_STRUCTURE_INVALID_PATH".into());
                }
                return Ok((StructureDomain::Typescript, String::new()));
            }
            if is_markdown_file(entry) {
                if requested.is_some_and(|d| d != StructureDomain::Markdown) {
                    return Err("CANVAS_STRUCTURE_INVALID_PATH".into());
                }
                return Ok((StructureDomain::Markdown, String::new()));
            }
            if entry.ends_with(".cs") || entry.ends_with(".asmdef") {
                if requested.is_some_and(|d| d != StructureDomain::Csharp) {
                    return Err("CANVAS_STRUCTURE_INVALID_PATH".into());
                }
                return Ok((StructureDomain::Csharp, csharp_file_scope(entry)));
            }
            return Err("CANVAS_STRUCTURE_INVALID_PATH".into());
        }
        if !target.is_dir() {
            return Err("CANVAS_STRUCTURE_NOT_FOUND".into());
        }
        entry.into()
    };
    if let Some(domain) = requested {
        return Ok((domain, scope));
    }
    let has_gd = has_file_matching(&gdscript::scan_roots(root, &scope), gdscript::is_gdscript_file);
    let has_cs = has_file_matching(&scan_roots(root, &scope), |name| name.ends_with(".cs"));
    let has_ts = has_file_matching(&typescript::scan_roots(root, &scope), is_typescript_file);
    let scope_dir = if scope.is_empty() {
        root.to_owned()
    } else {
        root.join(&scope)
    };
    let is_godot_project = has_gd && (scope_dir.join("project.godot").is_file() || (!has_cs && !has_ts));
    if is_godot_project {
        return Ok((StructureDomain::Gdscript, scope));
    }
    let is_csharp_project = has_cs
        && (!has_ts
            || root.join("Assets").is_dir()
            || has_file_matching(&scan_roots(root, &scope), |name| {
                name.ends_with(".asmdef") || name.ends_with(".csproj") || name.ends_with(".sln")
            }));
    if is_csharp_project {
        return Ok((StructureDomain::Csharp, scope));
    }
    if has_gd {
        return Ok((StructureDomain::Gdscript, scope));
    }
    if has_ts {
        return Ok((StructureDomain::Typescript, scope));
    }
    if has_cs {
        return Ok((StructureDomain::Csharp, scope));
    }
    if has_file_matching(&markdown::scan_roots(root, &scope), is_markdown_file) {
        return Ok((StructureDomain::Markdown, scope));
    }
    Err("CANVAS_STRUCTURE_EMPTY".into())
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

pub(super) fn read_source(root: &Path, path: &str) -> Option<Vec<u8>> {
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
    scan_canvas_structure_with_domain(root, entry, None)
}

pub fn scan_canvas_structure_with_domain(
    root: &Path,
    entry: &str,
    requested: Option<StructureDomain>,
) -> Result<StructureSnapshot, String> {
    let (domain, scope) = resolve_domain_and_scope(root, entry, requested)?;
    let mut data = StructureSnapshot {
        domain,
        scope,
        revision: String::new(),
        editor: if domain == StructureDomain::Csharp {
            crate::unity_editor::canvas_editmode::editor_label(root)
        } else {
            None
        },
        captured_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
        assemblies: vec![],
        files: vec![],
        types: vec![],
        links: vec![],
        broken_links: vec![],
        skipped: 0,
        ambiguous: 0,
        truncated: false,
    };
    let mut hash = Sha256::new();
    match domain {
        StructureDomain::Csharp => {
            inventory(root, &mut data, entry)?;
            csharp::extract(root, entry, &mut data)?;
            if data.types.is_empty() {
                return Err("CANVAS_STRUCTURE_EMPTY".into());
            }
            // Timestamp and live UI selection are not part of the scanned code identity.
            // Include assemblies and the Unity dependency manifests, never their contents in the board.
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
        }
        StructureDomain::Gdscript => {
            let config_digests = gdscript::extract(root, entry, &mut data)?;
            if data.types.is_empty() {
                return Err("CANVAS_STRUCTURE_EMPTY".into());
            }
            hash.update(
                serde_json::to_vec(&(
                    &data.domain,
                    &data.scope,
                    &data.editor,
                    &data.files,
                    &config_digests,
                ))
                .map_err(|_| "CANVAS_STRUCTURE_LIMIT")?,
            );
        }
        StructureDomain::Typescript => {
            let config_digests = typescript::extract(root, entry, &mut data)?;
            if data.types.is_empty() {
                return Err("CANVAS_STRUCTURE_EMPTY".into());
            }
            hash.update(
                serde_json::to_vec(&(
                    &data.domain,
                    &data.scope,
                    &data.editor,
                    &data.files,
                    &config_digests,
                ))
                .map_err(|_| "CANVAS_STRUCTURE_LIMIT")?,
            );
        }
        StructureDomain::Markdown => {
            markdown::extract(root, entry, &mut data)?;
            if data.types.is_empty() {
                return Err("CANVAS_STRUCTURE_EMPTY".into());
            }
            hash.update(
                serde_json::to_vec(&(&data.domain, &data.scope, &data.files))
                    .map_err(|_| "CANVAS_STRUCTURE_LIMIT")?,
            );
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
    domain: Option<StructureDomain>,
) -> Result<StructureSnapshot, String> {
    static ACTIVE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    run_file_read_io(move || {
        let _guard = ACTIVE.try_lock().map_err(|_| "CANVAS_STRUCTURE_BUSY")?;
        scan_canvas_structure_with_domain(
            &crate::canonicalize_workspace_dir(&workspace)?,
            &path,
            domain,
        )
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

    #[test]
    fn markdown_map_indexes_frontmatter_wikilinks_code_refs_and_broken_links() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        put(
            &root,
            "docs/guide.md",
            concat!(
                "---\n",
                "title: \"Architecture Guide\"\n",
                "tags: [core, #design]\n",
                "aliases:\n",
                "  - ArchGuide\n",
                "---\n",
                "# Overview\n",
                "See [[spec#Details|Spec details]] and ![[snippet]].\n",
                "Also check [code](../src/app.ts#L2-L5), [dir](../src), [missing](./nope.md), and [bad anchor](./spec.md#nonexistent).\n",
                "Ambiguous: [[dup]].\n",
                "```md\n",
                "[[ignored-in-code]] [ignored](./ignored.md)\n",
                "```\n",
                "Inline `[[ignored-inline]]`.\n",
                "## Details\n",
                "Updated content.\n",
            ),
        );
        put(
            &root,
            "docs/spec.md",
            "# Spec\n## Details\nSee [[ArchGuide#Overview]] and [self](#details).\n",
        );
        put(&root, "docs/snippet.md", "# Snippet\nReusable note.\n");
        put(&root, "docs/a/dup.md", "# Dup A\n");
        put(&root, "docs/b/dup.md", "# Dup B\n");
        put(&root, "docs/orphan.md", "# Orphan\nUnlinked note.\n");
        put(&root, "src/app.ts", "export const x = 1;\nexport const y = 2;\n");

        // Auto-detect picks Markdown when scanning pure docs; mixed root with src/app.ts picks Typescript.
        assert_eq!(
            scan_canvas_structure(&root, "").unwrap().domain,
            StructureDomain::Typescript
        );
        let data = scan_canvas_structure_with_domain(&root, "", Some(StructureDomain::Markdown))
            .unwrap();
        assert_eq!(data.domain, StructureDomain::Markdown);
        assert!(data.assemblies.is_empty());
        assert!(data.editor.is_none());

        let guide_idx = data
            .types
            .iter()
            .position(|t| t.name == "Architecture Guide")
            .unwrap();
        let guide = &data.types[guide_idx];
        assert_eq!(guide.kind, "doc");
        assert_eq!(guide.tags, vec!["core", "design"]);
        assert_eq!(guide.line, 7);
        assert_eq!(guide.methods.len(), 2);
        assert_eq!(guide.methods[0], ("Overview".into(), 7));
        assert_eq!(guide.methods[1], ("Details".into(), 15));
        assert_eq!(guide.method_hashes.len(), 2);

        let has_link = |src_name, dst_name, rel, line| {
            data.links.iter().any(|(a, b, k, l, _, _)| {
                data.types[*a].name == src_name
                    && data.types[*b].name == dst_name
                    && *k == rel
                    && *l == line
            })
        };
        assert!(has_link("Architecture Guide", "Spec", Relation::Links, 8));
        assert!(has_link("Architecture Guide", "Snippet", Relation::Embeds, 8));
        assert!(has_link("Architecture Guide", "app.ts", Relation::References, 9));
        assert!(has_link("Spec", "Architecture Guide", Relation::Links, 3));

        // Verify broken links exclude code blocks, inline code, directories, and valid self-anchors.
        let broken: Vec<_> = data
            .broken_links
            .iter()
            .map(|b| (b.target.as_str(), b.reason))
            .collect();
        assert!(broken.contains(&("./nope.md", BrokenLinkReason::MissingFile)));
        assert!(broken.contains(&("./spec.md#nonexistent", BrokenLinkReason::MissingAnchor)));
        assert!(broken.contains(&("dup", BrokenLinkReason::Ambiguous)));
        assert!(!broken.iter().any(|(t, _)| t.contains("ignored")));
        assert!(!broken.iter().any(|(t, _)| t.contains("../src")));
        assert!(data.ambiguous >= 1);

        // Cross-scope doc scan resolves ../src/app.ts and passes validation.
        let scoped = scan_canvas_structure(&root, "docs").unwrap();
        assert_eq!(scoped.domain, StructureDomain::Markdown);
        assert_eq!(scoped.scope, "docs");
        assert!(scoped.files.iter().any(|f| f.path == "src/app.ts"));
        assert!(scoped.validate("docs").is_ok());

        // Single .md entry scans workspace root so backlinks remain discoverable.
        let focused = scan_canvas_structure(&root, "docs/spec.md").unwrap();
        assert_eq!(focused.domain, StructureDomain::Markdown);
        assert_eq!(focused.scope, "");
        assert_eq!(focused.files[0].path, "docs/spec.md");

        // Explicit C# request on a .md file is rejected.
        assert!(scan_canvas_structure_with_domain(
            &root,
            "docs/spec.md",
            Some(StructureDomain::Csharp)
        )
        .is_err());

        // Mixed project defaults to C# and honors explicit Markdown domain override.
        put(&root, "Assets/Game.cs", "class Game {}");
        assert_eq!(
            scan_canvas_structure(&root, "").unwrap().domain,
            StructureDomain::Csharp
        );
        assert_eq!(
            scan_canvas_structure_with_domain(&root, "", Some(StructureDomain::Markdown))
                .unwrap()
                .domain,
            StructureDomain::Markdown
        );

        // Trail validation accepts Markdown links and optional headings.
        let link_idx = data
            .links
            .iter()
            .position(|(a, _, k, ..)| *a == guide_idx && *k == Relation::Links)
            .unwrap();
        let target = data.links[link_idx].1;
        assert!(data
            .validate_trail(&[link_idx], Some(target), Some("Details"))
            .is_ok());
        assert!(data
            .validate_trail(&[link_idx], Some(target), None)
            .is_ok());
        assert!(data
            .validate_trail(&[link_idx], Some(target), Some("Wrong"))
            .is_err());
    }

    #[test]
    fn markdown_map_rejects_symlinks_and_parent_traversal() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        put(&root, "docs/index.md", "# Index\n[escape](../outside.md)\n");
        let data = scan_canvas_structure(&root, "").unwrap();
        assert_eq!(data.domain, StructureDomain::Markdown);
        assert!(data.links.is_empty());
        assert!(data
            .broken_links
            .iter()
            .any(|b| b.target == "../outside.md" && b.reason == BrokenLinkReason::MissingFile));
        #[cfg(unix)]
        {
            put(&root, "LocalOnly~/secret.md", "# Secret\n");
            std::os::unix::fs::symlink(
                root.join("LocalOnly~/secret.md"),
                root.join("docs/link.md"),
            )
            .unwrap();
            assert!(scan_canvas_structure(&root, "docs/link.md").is_err());
        }
    }

    #[test]
    fn gdscript_map_indexes_godot_autoloads_typed_calls_scenes_and_tests() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        put(
            &root,
            "project.godot",
            concat!(
                "; Engine configuration file.\n",
                "[application]\n",
                "config/features=PackedStringArray(\"4.3\", \"Forward Plus\")\n",
                "[autoload]\n",
                "GameBus=\"*res://scripts/game_bus.gd\"\n",
            ),
        );
        put(
            &root,
            "scripts/game_bus.gd",
            "extends Node\n\nfunc emit_hit(amount: int) -> void:\n\tpass\n",
        );
        put(
            &root,
            "scripts/actor.gd",
            "class_name Actor\nextends CharacterBody2D\n\nfunc take_damage(amount: int) -> void:\n\tpass\n",
        );
        put(
            &root,
            "scripts/enemy.gd",
            "class_name Enemy\nextends Actor\n",
        );
        put(
            &root,
            "scripts/player.gd",
            concat!(
                "class_name Player\n",
                "extends Actor\n",
                "\n",
                "const EnemyScene = preload(\"res://scenes/enemy.tscn\")\n",
                "@export var target: Enemy\n",
                "\n",
                "func attack(other: Enemy) -> void:\n",
                "\tother.take_damage(10)\n",
                "\tGameBus.emit_hit(10)\n",
                "\tvar spawned := EnemyScene.instantiate()\n",
                "\tvar fresh := Enemy.new()\n",
                "\tpass\n",
            ),
        );
        put(
            &root,
            "scenes/enemy.tscn",
            "[gd_scene format=3]\n[ext_resource type=\"Script\" path=\"res://scripts/enemy.gd\" id=\"1\"]\n",
        );
        put(
            &root,
            "tests/test_player.gd",
            concat!(
                "extends GutTest\n",
                "\n",
                "func test_attack_hits_enemy() -> void:\n",
                "\tvar p := Player.new()\n",
                "\tvar e := Enemy.new()\n",
                "\tp.attack(e)\n",
            ),
        );
        // Mixed repo with stray .ts file still auto-detects Godot because of project.godot.
        put(&root, "tools/helper.ts", "export const h = 1;\n");

        let data = scan_canvas_structure(&root, "").unwrap();
        assert_eq!(data.domain, StructureDomain::Gdscript);
        assert_eq!(data.editor.as_deref(), Some("Godot 4.3"));
        assert!(data.assemblies.is_empty());

        let has_type = |name, kind| {
            data.types
                .iter()
                .any(|t| t.name == name && t.kind == kind)
        };
        assert!(has_type("GameBus", "autoload"));
        assert!(has_type("Actor", "class"));
        assert!(has_type("Enemy", "class"));
        assert!(has_type("Player", "class"));
        assert!(has_type("enemy", "scene"));

        let has_link = |src, dst, rel, caller, callee| {
            data.links.iter().any(|(a, b, k, _, c_from, c_to)| {
                data.types[*a].name == src
                    && data.types[*b].name == dst
                    && *k == rel
                    && c_from == caller
                    && c_to == callee
            })
        };
        assert!(has_link("Player", "Actor", Relation::Inherits, "", ""));
        assert!(has_link("Player", "Enemy", Relation::Calls, "attack", "take_damage"));
        assert!(has_link("Player", "GameBus", Relation::Calls, "attack", "emit_hit"));
        assert!(has_link("Player", "enemy", Relation::Creates, "attack", ""));
        assert!(has_link("Player", "Enemy", Relation::Creates, "attack", ""));
        assert!(has_link("enemy", "Enemy", Relation::Uses, "", ""));
        assert!(has_link("test_player", "Player", Relation::Calls, "test_attack_hits_enemy", "attack"));

        let test_type = data.types.iter().find(|t| t.name == "test_player").unwrap();
        assert_eq!(test_type.tests, vec![(0, None)]);

        // Line shift leaves method_hash unchanged.
        let player_hash_before = data
            .types
            .iter()
            .find(|t| t.name == "Player")
            .unwrap()
            .method_hashes[0]
            .clone();
        put(
            &root,
            "scripts/player.gd",
            concat!(
                "\n\n# shifted down\n",
                "class_name Player\n",
                "extends Actor\n",
                "\n",
                "const EnemyScene = preload(\"res://scenes/enemy.tscn\")\n",
                "@export var target: Enemy\n",
                "\n",
                "func attack(other: Enemy) -> void:\n",
                "\tother.take_damage(10)\n",
                "\tGameBus.emit_hit(10)\n",
                "\tvar spawned := EnemyScene.instantiate()\n",
                "\tvar fresh := Enemy.new()\n",
                "\tpass\n",
            ),
        );
        let shifted = scan_canvas_structure(&root, "").unwrap();
        let player_hash_after = shifted
            .types
            .iter()
            .find(|t| t.name == "Player")
            .unwrap()
            .method_hashes[0]
            .clone();
        assert_eq!(player_hash_before, player_hash_after);
        assert!(shifted.validate("").is_ok());

        // Nested project.godot scoping works.
        put(
            &root,
            "Games/Demo/project.godot",
            "[application]\nconfig/features=PackedStringArray(\"4.4\")\n",
        );
        put(&root, "Games/Demo/main.gd", "extends Node\nfunc _ready() -> void:\n\tpass\n");
        let nested = scan_canvas_structure(&root, "Games/Demo/project.godot").unwrap();
        assert_eq!(nested.domain, StructureDomain::Gdscript);
        assert_eq!(nested.scope, "Games/Demo");
        assert_eq!(nested.editor.as_deref(), Some("Godot 4.4"));
    }

    #[test]
    fn typescript_map_indexes_aliases_classes_jsx_and_node_tests() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        put(
            &root,
            "tsconfig.json",
            r#"{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}"#,
        );
        put(
            &root,
            "src/base.ts",
            "export interface IWorker { run(): void; }\nexport class BaseWorker implements IWorker { run() {} }\n",
        );
        put(
            &root,
            "src/math.ts",
            "export function add(a: number, b: number) { return a + b; }\n",
        );
        put(
            &root,
            "src/Badge.tsx",
            "export const Badge = () => <span>ok</span>;\n",
        );
        put(
            &root,
            "src/App.tsx",
            "import { add } from '@/math';\nimport { Badge } from '@/Badge';\nimport { BaseWorker } from '@/base';\nexport function App() { const w = new BaseWorker(); return <div>{add(1, 2)}<Badge />{w ? '' : ''}</div>; }\n",
        );
        put(
            &root,
            "tests/math.test.mjs",
            "import test from 'node:test';\nimport { add } from '../src/math.ts';\ntest('adds numbers', () => { add(1, 2); });\n",
        );
        let data = scan_canvas_structure(&root, "").unwrap();
        assert_eq!(data.domain, StructureDomain::Typescript);
        assert_eq!(data.editor.as_deref(), Some("node:test"));
        assert!(data
            .links
            .iter()
            .any(|(a, b, k, _, cf, ct)| data.types[*a].name == "App"
                && data.types[*b].name == "math"
                && *k == Relation::Calls
                && cf == "App"
                && ct == "add"));
        assert!(data
            .links
            .iter()
            .any(|(a, b, k, _, _, ct)| data.types[*a].name == "App"
                && data.types[*b].name == "Badge"
                && *k == Relation::Calls
                && ct == "Badge"));
        assert!(data
            .links
            .iter()
            .any(|(a, b, k, ..)| data.types[*a].name == "App"
                && data.types[*b].name == "BaseWorker"
                && *k == Relation::Creates));
        let test_mod = data.types.iter().find(|t| t.name == "math.test").unwrap();
        assert_eq!(test_mod.tests, vec![(0, Some(0))]);
    }
}
