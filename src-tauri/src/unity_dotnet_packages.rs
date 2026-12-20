//! Resolve stale Unity-generated package references without evaluating the
//! project or loading a managed assembly. Only the cache slot may change.
use super::{compiler_path, InputError, ProjectEditor};
use crate::unity_assembly_dependencies::{package_metadata, valid_package_id};
use cildec::{tables::AssemblyRow, PeImage};
use serde_json::Value;
use std::{
    cell::OnceCell,
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, PartialEq)]
pub(super) struct Binding {
    pub path: PathBuf,
    package_version: String,
    fingerprint: String,
    dll_version: String,
}

struct Index {
    resolution: Value,
    lock: Value,
    manifest: Option<Value>,
}

pub(super) struct PackageReferences<'a> {
    root: &'a Path,
    editor: &'a ProjectEditor,
    index: OnceCell<Index>,
    // A package may be referenced by several affected assemblies.
    checked: BTreeMap<PathBuf, (String, String)>,
}

fn same_path(path: &Path, expected: &Path) -> bool {
    super::super::super::same_lexical_path(compiler_path(path), compiler_path(expected))
}

impl<'a> PackageReferences<'a> {
    pub(super) fn new(root: &'a Path, editor: &'a ProjectEditor) -> Self {
        Self {
            root,
            editor,
            index: OnceCell::new(),
            checked: BTreeMap::new(),
        }
    }

    pub(super) fn resolve(
        &mut self,
        hint: &Path,
        include: &str,
        assembly: &str,
    ) -> Result<Option<Binding>, InputError> {
        let cache = self.root.join("Library/PackageCache");
        let Ok(relative) = compiler_path(hint).strip_prefix(compiler_path(&cache)) else {
            return Ok(None);
        };
        let mut components = relative.components();
        let Some((id, slot)) = components
            .next()
            .and_then(|part| part.as_os_str().to_str())
            .and_then(|folder| folder.split_once('@'))
        else {
            return Ok(None);
        };
        let tail = components.as_path();
        let file = tail
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        if !valid_package_id(id)
            || slot.is_empty()
            || tail.as_os_str().is_empty()
            || relative.to_string_lossy().contains(':')
        {
            return Err(super::MISSING_REF.into());
        }
        let label: String = file.chars().filter(|c| !c.is_control()).take(100).collect();
        let message = |reason: &str| {
            format!(
            "DOTNET_REFERENCE_UNAVAILABLE: {label} ({id}) {reason} Regenerate Unity project files after resolving packages."
        )
        };
        let fail = |reason: &str| InputError::Other(message(reason));
        let literal = cache.join(relative);
        let present = match literal.canonicalize() {
            Ok(path) if path == literal => true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
            _ => return Err(fail("The package reference is not a direct cache path.")),
        };
        let index = self.index.get_or_init(|| Index {
            resolution: package_metadata(
                &self
                    .root
                    .join("Library/PackageManager/projectResolution.json"),
            )
            .unwrap_or_default(),
            lock: package_metadata(&self.root.join("Packages/packages-lock.json"))
                .unwrap_or_default(),
            manifest: {
                let path = self.root.join("Packages/manifest.json");
                match path.try_exists() {
                    Ok(false) => None,
                    _ => Some(package_metadata(&path).unwrap_or_default()),
                }
            },
        });
        let outputs = index.resolution["outputs"].as_object();
        let dependencies = index.lock["dependencies"].as_object();
        // Older Unity versions may not publish resolution metadata. Existing
        // literal references still follow the original trusted-root checks.
        if present && (outputs.is_none() || dependencies.is_none()) {
            return Ok(None);
        }
        let mismatch = || fail("Cannot confirm a unique current package and version.");
        let lock = dependencies.ok_or_else(mismatch)?.get(id).ok_or_else(|| {
            InputError::MissingPackage {
                message: message(
                    "The generated reference points to a package absent from packages-lock.json.",
                ),
                assembly: assembly.to_owned(),
                package: id.to_owned(),
                reference: label.clone(),
            }
        })?;
        let version = lock["version"].as_str().ok_or_else(mismatch)?;
        let mut records = outputs
            .ok_or_else(mismatch)?
            .iter()
            .filter(|(_, value)| value["name"] == id);
        let (key, record) = records.next().ok_or_else(mismatch)?;
        let path = Path::new(record["resolvedPath"].as_str().ok_or_else(mismatch)?);
        if records.next().is_some() {
            return Err(mismatch());
        }
        if present && same_path(&literal, &path.join(tail)) {
            return Ok(None);
        }

        // A removed or repinned direct dependency may still have entries in
        // both generated indexes until the next Package Manager refresh.
        if let Some(manifest) = &index.manifest {
            let declared = manifest["dependencies"]
                .as_object()
                .ok_or_else(mismatch)?
                .get(id);
            if (lock["depth"] == 0 && declared.is_none())
                || declared.is_some_and(|value| value != version)
            {
                return Err(fail(
                    "The package manifest and resolved dependency disagree.",
                ));
            }
        }
        let context = &index.resolution["context"];
        let project = Path::new(context["projectPath"].as_str().ok_or_else(mismatch)?);
        if !same_path(project, &self.root.join("Packages"))
            || context["unityVersion"] != self.editor.version
            || *key != format!("{id}@{version}")
            || record["version"] != version
            || lock["source"].as_str().is_none()
            || lock["source"] != record["source"]
        {
            return Err(mismatch());
        }
        // Reconstruct from one directory component, never follow a path
        // supplied by projectResolution.json outside this project's cache.
        let folder = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(mismatch)?;
        let suffix = folder
            .split_once('@')
            .filter(|(name, _)| *name == id)
            .map(|(_, suffix)| suffix)
            .ok_or_else(mismatch)?;
        let fingerprint = record["fingerprint"].as_str().unwrap_or_default();
        let package = cache.join(folder);
        if suffix.is_empty()
            || (suffix != version && !fingerprint.starts_with(suffix))
            || !same_path(path, &package)
            || self.root.join("Packages").join(id).exists()
        {
            return Err(mismatch());
        }
        let manifest = package_metadata(&package.join("package.json")).ok_or_else(mismatch)?;
        if manifest["name"] != id || manifest["version"] != version {
            return Err(mismatch());
        }
        let candidate = package.join(tail);
        if candidate.canonicalize().ok().as_ref() != Some(&candidate) || !candidate.is_file() {
            return Err(fail(
                "The exact DLL path is missing or redirected in the current package.",
            ));
        }
        if !self.checked.contains_key(&candidate) {
            let identity = assembly_identity(&candidate)
                .ok_or_else(|| fail("Cannot verify the managed assembly identity."))?;
            self.checked.insert(candidate.clone(), identity);
        }
        let (name, dll_version) = &self.checked[&candidate];
        // Unity emits simple names. A qualified reference carries extra
        // constraints we cannot discard when redirecting a stale hint.
        if name.is_empty() || name != include || tail.file_stem() != Some(name.as_ref()) {
            return Err(fail(
                "The DLL identity does not match the generated reference.",
            ));
        }
        Ok(Some(Binding {
            path: candidate,
            package_version: version.to_owned(),
            fingerprint: fingerprint.to_owned(),
            dll_version: dll_version.clone(),
        }))
    }
}

fn assembly_identity(path: &Path) -> Option<(String, String)> {
    // Metadata parsing needs contiguous PE bytes. Bound the read by the
    // observed file and available memory, including sparse or growing inputs.
    let size = fs::metadata(path).ok()?.len();
    let mut system = sysinfo::System::new();
    system.refresh_memory();
    if size == 0 || (system.available_memory() != 0 && size >= system.available_memory()) {
        return None;
    }
    let bytes = super::read_file(path, size).ok()?;
    if bytes.len() as u64 != size {
        return None;
    }
    let image = PeImage::parse(&bytes).ok()?;
    let metadata = image.metadata().ok()?;
    let mut rows = metadata.tables().iter::<AssemblyRow>();
    let (_, row) = rows.next()?;
    let name = metadata.strings().str_opt(row.ok()?.name)?;
    rows.next()
        .is_none()
        .then(|| (name.to_owned(), super::super::version(&bytes)))
}
