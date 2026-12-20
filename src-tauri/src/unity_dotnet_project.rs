//! Read the literal subset of generated Unity project files used by Roslyn.
//! Never evaluate MSBuild, import targets, expand properties or load analyzers.
#[path = "unity_dotnet_packages.rs"]
mod packages;
use super::super::{
    attribute, available_time, editor_install_candidates, is_unity_asset_path, ProjectEditor,
};
use super::{compiler_path, matches_target};
use crate::{portable_relative_path, unity_assembly_dependencies::compiler_sources};
use quick_xml::{events::Event, Reader};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
    time::SystemTime,
};
use walkdir::WalkDir;

const INVALID: &str = "DOTNET_PROJECT_INVALID: unsupported or ambiguous Unity project metadata.";
const MISSING: &str =
    "DOTNET_PROJECT_UNAVAILABLE: no matching generated Unity C# project was found.";
const LIMIT: &str = "DOTNET_PROJECT_LIMIT: the offline compiler input exceeds the supported size.";
const MISSING_REF: &str = "DOTNET_REFERENCE_UNAVAILABLE: a required assembly is missing or outside trusted reference roots.";

#[derive(Debug)]
pub(super) enum InputError {
    Other(String),
    MissingPackage {
        message: String,
        assembly: String,
        package: String,
        reference: String,
    },
}

impl From<&str> for InputError {
    fn from(value: &str) -> Self {
        Self::Other(value.to_owned())
    }
}

impl From<String> for InputError {
    fn from(value: String) -> Self {
        Self::Other(value)
    }
}

impl From<InputError> for String {
    fn from(value: InputError) -> Self {
        match value {
            InputError::Other(message) | InputError::MissingPackage { message, .. } => message,
        }
    }
}

#[derive(Default, PartialEq)]
pub(super) struct Assembly {
    pub name: String,
    pub lang_version: String,
    pub defines: String,
    pub allow_unsafe: bool,
    pub sources: BTreeSet<String>,
    pub declared: BTreeSet<String>,
    pub dependencies: BTreeSet<String>,
    pub references: BTreeMap<PathBuf, (u64, SystemTime)>,
    // The selected UPM identity and DLL contents must survive the second snapshot.
    rebound: BTreeMap<String, packages::Binding>,
}

pub(super) fn read_file(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    if !path.is_file() || path.canonicalize().ok().as_deref() != Some(path) {
        return Err(INVALID.into());
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .and_then(|file| file.take(limit + 1).read_to_end(&mut bytes))
        .map_err(|_| INVALID)?;
    if bytes.len() as u64 > limit {
        return Err(LIMIT.into());
    }
    Ok(bytes)
}

#[derive(Default)]
struct Project {
    assembly: Assembly,
    version: String,
    hints: Vec<(String, String)>,
}

fn project_name(filename: &str) -> Result<&str, String> {
    let name = filename
        .strip_prefix("./")
        .unwrap_or(filename)
        .strip_suffix(".csproj")
        .ok_or(INVALID)?;
    if name.is_empty()
        || name.len() > 160
        || !name
            .chars()
            .all(|c| c.is_alphanumeric() || "._- ".contains(c))
    {
        return Err(INVALID.into());
    }
    Ok(name)
}

fn parse(file: &Path, solution: bool) -> Result<Project, String> {
    let xml = read_file(file, 4 * 1024 * 1024)?;
    let mut reader = Reader::from_reader(xml.as_slice());
    let mut project = Project::default();
    let assembly = &mut project.assembly;
    let mut stack = Vec::new();
    let mut reference = None;
    loop {
        let event = reader.read_event().map_err(|_| INVALID)?;
        match &event {
            Event::Start(tag) | Event::Empty(tag) => {
                let name = tag.local_name();
                let direct = stack.last().map(Vec::as_slice);
                let attr = |key: &[u8]| {
                    attribute(tag, key)
                        .map(|s| s.replace('\\', "/"))
                        .ok_or(INVALID)
                };
                if solution && name.as_ref() == b"Project" {
                    let path = attr(b"Path")?;
                    if path.ends_with(".csproj") {
                        assembly
                            .dependencies
                            .insert(project_name(&path)?.to_owned());
                    }
                } else if direct == Some(b"ItemGroup") && stack.len() == 2 {
                    match name.as_ref() {
                        b"Reference" => {
                            if matches!(event, Event::Empty(_)) {
                                return Err(MISSING_REF.into());
                            }
                            reference = Some(attr(b"Include")?);
                        }
                        b"Compile" => {
                            let path = attr(b"Include")?;
                            let path = Path::new(&path);
                            if is_unity_asset_path(path) {
                                assembly
                                    .declared
                                    .insert(portable_relative_path(path).ok_or(INVALID)?);
                            }
                        }
                        b"ProjectReference" => {
                            assembly
                                .dependencies
                                .insert(project_name(&attr(b"Include")?)?.to_owned());
                        }
                        b"PackageReference" => return Err(MISSING_REF.into()),
                        _ => {}
                    }
                }
                if matches!(event, Event::Start(_)) {
                    if stack.len() > 32 {
                        return Err(INVALID.into());
                    }
                    stack.push(name.as_ref().to_owned());
                }
            }
            Event::Text(text) => {
                let content = text.decode().map_err(|_| INVALID)?;
                let text = content.trim();
                if text.is_empty() {
                    continue;
                }
                if stack.len() == 3 && stack[1] == b"PropertyGroup" {
                    match stack[2].as_slice() {
                        b"AssemblyName" => assembly.name = text.to_string(),
                        b"LangVersion" => assembly.lang_version = text.to_string(),
                        b"DefineConstants" => assembly.defines = text.to_string(),
                        b"AllowUnsafeBlocks" => {
                            assembly.allow_unsafe = text.eq_ignore_ascii_case("true")
                        }
                        b"UnityVersion" => project.version = text.to_string(),
                        _ => {}
                    }
                } else if stack.len() == 4
                    && stack[1] == b"ItemGroup"
                    && stack[2] == b"Reference"
                    && stack[3] == b"HintPath"
                {
                    project.hints.push((
                        reference.take().ok_or(MISSING_REF)?,
                        text.replace('\\', "/"),
                    ));
                }
            }
            Event::Eof => break,
            Event::End(_) => {
                if stack.len() == 3 && stack[2] == b"Reference" && reference.is_some() {
                    return Err(MISSING_REF.into());
                }
                stack.pop();
            }
            Event::DocType(_) | Event::GeneralRef(_) | Event::CData(_) => {
                return Err(INVALID.into())
            }
            _ => {}
        }
    }
    if !stack.is_empty()
        || !assembly
            .lang_version
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.')
        || !assembly
            .defines
            .chars()
            .all(|c| c.is_alphanumeric() || "_;,".contains(c))
    {
        return Err(INVALID.into());
    }
    Ok(project)
}

fn assemblies(root: &Path) -> Result<BTreeMap<String, Project>, String> {
    let mut names = BTreeSet::new();
    let mut solution = None;
    for entry in fs::read_dir(root).map_err(|_| INVALID)? {
        let path = entry.map_err(|_| INVALID)?.path();
        match path.extension().and_then(|s| s.to_str()) {
            Some("csproj") => {
                names.insert(
                    project_name(path.file_name().and_then(|s| s.to_str()).ok_or(INVALID)?)?
                        .to_owned(),
                );
            }
            Some("slnx") if solution.is_none() => solution = Some(path),
            Some("slnx") => return Err(INVALID.into()),
            _ => {}
        }
    }
    if names.is_empty() {
        return Err(MISSING.into());
    }
    if let Some(file) = solution {
        let listed = parse(&file, true)?.assembly.dependencies;
        if listed.is_empty() || !listed.is_subset(&names) {
            return Err(MISSING.into());
        }
        names = listed;
    }
    if names.len() > 256 {
        return Err(LIMIT.into());
    }
    let mut projects = BTreeMap::new();
    for name in names {
        let mut project = parse(&root.join(format!("{name}.csproj")), false)?;
        if !project.assembly.name.is_empty() && project.assembly.name != name {
            return Err(INVALID.into());
        }
        project.assembly.name = name.clone();
        projects.insert(name, project);
    }
    Ok(projects)
}

// Predefined Unity assemblies only apply outside asmdef/asmref boundaries.
fn predefined(source: &str) -> Option<&'static str> {
    let mut parts = source.split('/');
    if parts.next() != Some("Assets") {
        return None;
    }
    let firstpass = matches!(
        parts.clone().next(),
        Some("Plugins" | "Standard Assets" | "Pro Standard Assets")
    );
    match (firstpass, parts.any(|s| s.eq_ignore_ascii_case("Editor"))) {
        (false, false) => Some("Assembly-CSharp"),
        (false, true) => Some("Assembly-CSharp-Editor"),
        (true, false) => Some("Assembly-CSharp-firstpass"),
        (true, true) => Some("Assembly-CSharp-Editor-firstpass"),
    }
}

fn inventory(
    root: &Path,
    deadline: u64,
    canceled: &AtomicBool,
) -> Result<(BTreeSet<String>, Vec<String>), String> {
    let mut sources = BTreeSet::new();
    let mut metadata = Vec::new();
    for folder in ["Assets", "Packages"] {
        let dir = root.join(folder);
        if !dir.exists() {
            continue;
        }
        for (i, entry) in WalkDir::new(dir)
            .follow_root_links(false)
            .into_iter()
            .filter_entry(|e| {
                !e.file_name().to_string_lossy().starts_with('.')
                    && !e.file_name().to_string_lossy().ends_with('~')
            })
            .enumerate()
        {
            if i > 100_000 || sources.len() > 10_000 {
                return Err(LIMIT.into());
            }
            if i % 128 == 0 {
                available_time(deadline, canceled, 1)?;
            }
            let entry = entry.map_err(|_| INVALID)?;
            if entry.file_type().is_symlink() {
                return Err(INVALID.into());
            }
            if !entry.file_type().is_file() {
                continue;
            }
            let path = entry.path();
            let relative =
                || portable_relative_path(path.strip_prefix(root).ok()?).filter(|s| s.len() <= 512);
            match path.extension().and_then(|e| e.to_str()) {
                Some("asmref" | "asmdef") => metadata.push(relative().ok_or(INVALID)?),
                Some(ext) if ext.eq_ignore_ascii_case("cs") => {
                    sources.insert(relative().ok_or(INVALID)?);
                }
                _ => {}
            }
        }
    }
    Ok((sources, metadata))
}

fn bind_references(
    root: &Path,
    editor: &ProjectEditor,
    project: &mut Project,
    packages: &mut packages::PackageReferences,
) -> Result<(), InputError> {
    let trusted: Vec<_> = editor_install_candidates(editor)
        .into_iter()
        .filter_map(|binary| {
            // PlaybackEngines may sit alongside the application bundle.
            binary
                .ancestors()
                .find(|dir| {
                    dir.file_name()
                        .is_some_and(|name| name == editor.version.as_str())
                })?
                .canonicalize()
                .ok()
        })
        .collect();
    if project.hints.is_empty() || project.hints.len() > 2048 {
        return Err(MISSING_REF.into());
    }
    for (include, hint) in &project.hints {
        let path = root.join(hint);
        let under = |base: &Path| path.starts_with(base) || path.starts_with(compiler_path(base));
        let trusted_root = under(root) || trusted.iter().any(|install| under(install));
        if !trusted_root
            || path
                .extension()
                .is_none_or(|s| !s.eq_ignore_ascii_case("dll"))
            || path
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return Err(MISSING_REF.into());
        }
        let path =
            if let Some(binding) = packages.resolve(&path, include, &project.assembly.name)? {
                let current = binding.path.clone();
                project.assembly.rebound.insert(hint.clone(), binding);
                current
            } else {
                path
            };
        let resolved = path.canonicalize().map_err(|_| {
            format!(
                "{MISSING_REF} {}",
                path.file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .chars()
                    .take(100)
                    .collect::<String>()
            )
        })?;
        if !resolved.starts_with(root)
            && !trusted.iter().any(|install| resolved.starts_with(install))
        {
            return Err(MISSING_REF.into());
        }
        let metadata = fs::metadata(&resolved).map_err(|_| MISSING_REF)?;
        if !metadata.is_file() || metadata.len() == 0 {
            return Err(MISSING_REF.into());
        }
        project.assembly.references.insert(
            resolved,
            (
                metadata.len(),
                metadata.modified().map_err(|_| MISSING_REF)?,
            ),
        );
    }
    Ok(())
}

pub(super) fn snapshot(
    root: &Path,
    editor: &ProjectEditor,
    targets: &[Value],
    deadline: u64,
    canceled: &AtomicBool,
) -> Result<Vec<Assembly>, InputError> {
    let mut projects = assemblies(root)?;
    let (mut sources, metadata) = inventory(root, deadline, canceled)?;
    // Both a pre-create baseline and a deletion may have no file on disk.
    // Resolve their current owner as for any other source path.
    let mut absent = BTreeSet::new();
    for target in targets {
        let path = target["path"].as_str().ok_or(INVALID)?;
        if target["version"].is_null() {
            sources.insert(path.to_owned());
            absent.insert(path.to_owned());
        } else if !sources.contains(path)
            && !(cfg!(windows) && sources.iter().any(|source| matches_target(target, source)))
        {
            return Err(MISSING.into());
        }
    }
    let bindings = compiler_sources(root, &metadata, &sources).ok_or(INVALID)?;
    let mut selected = BTreeSet::new();
    for source in sources {
        let mut declared = projects
            .values()
            .filter(|p| p.assembly.declared.contains(&source));
        let literal = declared.next().map(|p| p.assembly.name.as_str());
        let owner = bindings
            .owners
            .get(&source)
            .map(String::as_str)
            .or(literal)
            .or_else(|| predefined(&source));
        if declared.next().is_some() || literal.is_some() && literal != owner {
            return Err(INVALID.into());
        }
        let target = targets.iter().any(|t| matches_target(t, &source));
        let Some(project) = owner
            .map(str::to_owned)
            .and_then(|name| projects.get_mut(&name))
        else {
            if target {
                return Err(MISSING.into());
            }
            continue;
        };
        if target || targets.is_empty() {
            selected.insert(project.assembly.name.clone());
        }
        if !absent.contains(&source) {
            project.assembly.sources.insert(source);
        }
    }
    if selected.is_empty() {
        return Err(MISSING.into());
    }
    // Cached script DLLs for local projects cannot validate changes to the
    // corresponding source. Use this check's own outputs for project edges.
    projects.retain(|_, p| !p.assembly.sources.is_empty());
    let local: BTreeSet<_> = projects.keys().cloned().collect();
    for (name, project) in &mut projects {
        let deps = &mut project.assembly.dependencies;
        let mut linked = BTreeSet::new();
        project.hints.retain(|(_, hint)| {
            let path = Path::new(hint);
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                return true;
            };
            if local.contains(stem)
                && path
                    .parent()
                    .is_some_and(|parent| parent.ends_with("Library/ScriptAssemblies"))
            {
                deps.insert(stem.to_owned());
                false
            } else {
                linked.insert(stem.to_owned());
                true
            }
        });
        if bindings.references.get(name).is_some_and(|required| {
            required
                .iter()
                .any(|dep| !linked.contains(dep) && !deps.contains(dep))
        }) {
            return Err(MISSING_REF.into());
        }
    }
    // A public API change can break a consumer without breaking the edited
    // assembly. Include transitive consumers, then compile prerequisites first.
    loop {
        let count = selected.len();
        for (name, project) in &projects {
            if !project.assembly.dependencies.is_disjoint(&selected) {
                selected.insert(name.clone());
            }
        }
        if count == selected.len() {
            break;
        }
    }
    let mut pending: Vec<_> = selected.into_iter().collect();
    let mut required = BTreeSet::new();
    while let Some(name) = pending.pop() {
        if required.insert(name.clone()) {
            pending.extend(
                projects
                    .get(&name)
                    .ok_or(MISSING)?
                    .assembly
                    .dependencies
                    .iter()
                    .cloned(),
            );
        }
    }
    if required.len() > 48 {
        return Err(LIMIT.into());
    }
    let mut assemblies = Vec::new();
    let mut packages = packages::PackageReferences::new(root, editor);
    while !required.is_empty() {
        available_time(deadline, canceled, 1)?;
        let name = required
            .iter()
            .find(|name| projects[*name].assembly.dependencies.is_disjoint(&required))
            .cloned()
            .ok_or(INVALID)?;
        let mut project = projects.remove(&name).ok_or(MISSING)?;
        if !project.version.is_empty() && project.version != editor.version {
            return Err(INVALID.into());
        }
        bind_references(root, editor, &mut project, &mut packages)?;
        required.remove(&name);
        assemblies.push(project.assembly);
    }
    Ok(assemblies)
}
