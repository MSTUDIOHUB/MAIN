//! Offline C# verification. Only the installed SDK's compiler is executed.
//! No workspace project, MSBuild task, analyzer, generator or output DLL runs.
#[path = "unity_dotnet_project.rs"]
mod project;
use super::{
    available_time, compile_diagnostic, inspect_editor_check_permission_in_roots, ProjectEditor,
    EDITOR_CHECK_FILE_BYTES,
};
use crate::{capture_command_output_with_cancel, isolate_process_group, terminal_env_overrides};
use project::{read_file, snapshot, Assembly};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::atomic::AtomicBool,
};

const SDK_MISSING: &str =
    "DOTNET_SDK_UNAVAILABLE: install a .NET SDK including Roslyn on the login PATH.";
const STAGING: &str = "DOTNET_STAGING_UNAVAILABLE: cannot prepare isolated compiler inputs.";
const CHANGED: &str = "DOTNET_INPUT_CHANGED: compilation inputs changed during the check.";
const NO_VERDICT: &str =
    "DOTNET_COMPILER_UNAVAILABLE: check the SDK and generated assembly references.";
const OPERATION: &str = "dotnet exec csc.dll";

struct Sdk {
    host: PathBuf,
    compiler: PathBuf,
    version: semver::Version,
}

fn sdk(workspace: &Path) -> Result<Sdk, String> {
    let path = terminal_env_overrides()
        .get("PATH")
        .cloned()
        .or_else(|| std::env::var("PATH").ok())
        .unwrap_or_default();
    for dir in std::env::split_paths(&path).filter(|p| p.is_absolute()) {
        let Ok(host) = dir
            .join(if cfg!(windows) {
                "dotnet.exe"
            } else {
                "dotnet"
            })
            .canonicalize()
        else {
            continue;
        };
        if !host.is_file() || host.starts_with(workspace) {
            continue;
        }
        let Some(root) = host.parent() else { continue };
        let Ok(entries) = fs::read_dir(root.join("sdk")) else {
            continue;
        };
        let best = entries
            .flatten()
            .filter_map(|entry| {
                let version = semver::Version::parse(entry.file_name().to_str()?).ok()?;
                let compiler = entry
                    .path()
                    .join("Roslyn/bincore/csc.dll")
                    .canonicalize()
                    .ok()?;
                (compiler.starts_with(root)
                    && !compiler.starts_with(workspace)
                    && compiler.is_file())
                .then_some((version, compiler))
            })
            .max_by(|left, right| left.0.cmp(&right.0));
        if let Some((version, compiler)) = best {
            return Ok(Sdk {
                host,
                compiler,
                version,
            });
        }
    }
    Err(SDK_MISSING.into())
}

// IDE HintPath, command-line arguments and SARIF use ordinary drive paths,
// while canonical Windows workspace paths use the verbatim drive prefix.
fn compiler_path(path: &Path) -> &Path {
    if cfg!(windows) {
        if let Some(text) = path.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
            let drive = Path::new(text);
            if drive.is_absolute() {
                return drive;
            }
        }
    }
    path
}

fn matches_target(target: &Value, path: &str) -> bool {
    target["path"].as_str().is_some_and(|expected| {
        path == expected || cfg!(windows) && path.to_lowercase() == expected.to_lowercase()
    })
}

fn quoted(path: &Path) -> Result<String, String> {
    let text = compiler_path(path).to_str().ok_or(STAGING)?;
    if text.chars().any(char::is_control) || text.contains(['"', ',', ';']) {
        return Err(STAGING.into());
    }
    Ok(format!("\"{text}\""))
}

fn version(bytes: &[u8]) -> String {
    format!("sha256-{:x}", Sha256::digest(bytes))
}

struct Source {
    path: String,
    version: String,
    can_locate: bool,
}

// SARIF locations respect #line directives. Require a location belonging to an
// actual, uniquely named staged input. Never grant a mapped path edit authority.
fn diagnostics(
    root: &Path,
    log: &Path,
    sources: &BTreeMap<PathBuf, Source>,
) -> Result<Vec<Value>, String> {
    let content = read_file(log, 4 * 1024 * 1024).map_err(|_| NO_VERDICT)?;
    let report: Value = serde_json::from_slice(&content).map_err(|_| NO_VERDICT)?;
    let items = report["runs"][0]["results"].as_array().ok_or(NO_VERDICT)?;
    let mut errors = Vec::new();
    for item in items.iter().filter(|r| r["level"] == "error") {
        let code = item["ruleId"].as_str().ok_or(NO_VERDICT)?;
        let message = item["message"]["text"].as_str().ok_or(NO_VERDICT)?;
        let location = &item["locations"][0]["physicalLocation"];
        let source = location["artifactLocation"]["uri"]
            .as_str()
            .and_then(|s| url::Url::parse(s).ok())
            .and_then(|url| url.to_file_path().ok())
            .and_then(|path| sources.get(&path))
            .filter(|source| source.can_locate);
        let region = &location["region"];
        let mut diagnostic = compile_diagnostic(
            root,
            source.map_or("", |s| &s.path),
            region["startLine"].as_u64().unwrap_or(0),
            region["startColumn"].as_u64().unwrap_or(0),
            code,
            message,
        );
        if let Some(source) = source {
            diagnostic["version"] = json!(source.version);
        } else {
            diagnostic["file"] = Value::Null;
        }
        errors.push(diagnostic);
    }
    Ok(errors)
}

struct Check<'a> {
    workspace: &'a Path,
    root: &'a Path,
    temp: &'a Path,
    sdk: Sdk,
    deadline: u64,
    canceled: &'a AtomicBool,
    sources: BTreeMap<PathBuf, Source>,
}

impl Check<'_> {
    fn compile(&mut self, assembly: &Assembly) -> Result<Vec<Value>, String> {
        let mut rsp = String::from(concat!(
            "-target:library\n-nologo\n-nostdlib+\n-fullpaths\n",
            "-preferreduilang:en-US\n-warn:0\n-errorlog:errors.sarif,version=2.1\n",
        ));
        let dll = |name: &str| self.temp.join(format!("{name}.dll"));
        let output = dll(&assembly.name);
        rsp.push_str(&format!("-out:{}\n", quoted(&output)?));
        if !assembly.lang_version.is_empty() {
            rsp.push_str(&format!("-langversion:{}\n", assembly.lang_version));
        }
        if !assembly.defines.is_empty() {
            rsp.push_str(&format!("-define:{}\n", assembly.defines));
        }
        if assembly.allow_unsafe {
            rsp.push_str("-unsafe+\n");
        }
        for path in assembly.references.keys() {
            rsp.push_str(&format!("-reference:{}\n", quoted(path)?));
        }
        for name in &assembly.dependencies {
            rsp.push_str(&format!("-reference:{}\n", quoted(&dll(name))?));
        }
        for path in &assembly.sources {
            available_time(self.deadline, self.canceled, 1)?;
            let bytes = read_file(&self.root.join(path), EDITOR_CHECK_FILE_BYTES)?;
            let staged = self
                .temp
                .join(format!("{:032x}.cs", rand::random::<u128>()));
            fs::write(&staged, &bytes).map_err(|_| STAGING)?;
            rsp.push_str(&quoted(&staged)?);
            rsp.push('\n');
            // Suppress automatic scope expansion for remapped lines and non-UTF8 input.
            let can_locate = std::str::from_utf8(&bytes).is_ok_and(|text| {
                !text.lines().any(|line| {
                    line.split_once('#')
                        .is_some_and(|(_, body)| body.trim_start().starts_with("line"))
                })
            });
            self.sources.insert(
                compiler_path(&staged).to_owned(),
                Source {
                    path: path.clone(),
                    version: version(&bytes),
                    can_locate,
                },
            );
        }
        let log = self.temp.join("errors.sarif");
        if log.exists() {
            fs::remove_file(&log).map_err(|_| STAGING)?;
        }
        fs::write(self.temp.join("compile.rsp"), rsp).map_err(|_| STAGING)?;
        let mut command = Command::new(&self.sdk.host);
        command.current_dir(self.temp).env_clear();
        for name in ["SystemRoot", "WINDIR", "LANG", "LC_ALL"] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        for name in ["HOME", "TMPDIR", "TEMP", "TMP", "DOTNET_CLI_HOME"] {
            command.env(name, self.temp);
        }
        command
            .env("DOTNET_CLI_TELEMETRY_OPTOUT", "1")
            .env("DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE", "1")
            .arg("exec")
            .arg(&self.sdk.compiler)
            .args(["-noconfig", "@compile.rsp"]);
        isolate_process_group(&mut command);
        inspect_editor_check_permission_in_roots(self.workspace, self.root, OPERATION)?;
        let result = capture_command_output_with_cancel(
            command,
            OPERATION,
            None,
            available_time(self.deadline, self.canceled, 60)?,
            Some(self.canceled),
        )?;
        available_time(self.deadline, self.canceled, 1)?;
        if result.timed_out {
            return Err("DOTNET_TIMEOUT: offline C# compilation timed out.".into());
        }
        let errors = diagnostics(self.root, &log, &self.sources)?;
        if result.success {
            if !errors.is_empty() || !output.is_file() {
                return Err(NO_VERDICT.into());
            }
        } else if result.exit_code != 1
            || !errors
                .iter()
                .any(|d| d["line"].as_u64().is_some_and(|line| line > 0))
        {
            return Err(NO_VERDICT.into());
        }
        Ok(errors)
    }
}

pub(super) fn verify(
    workspace: &Path,
    root: &Path,
    editor: &ProjectEditor,
    targets: &[Value],
    deadline: u64,
    canceled: &AtomicBool,
) -> Result<Value, String> {
    inspect_editor_check_permission_in_roots(workspace, root, OPERATION)?;
    let assemblies = match snapshot(root, editor, targets, deadline, canceled) {
        Ok(assemblies) => assemblies,
        Err(project::InputError::MissingPackage {
            message,
            assembly,
            package,
            reference,
        }) => {
            // A package absent from a readable lock is a configuration fact.
            // Never discard the reference or claim that Roslyn ran.
            return Ok(json!({
                "status": "unavailable", "message": message,
                "missingPackage": { "assembly": assembly, "package": package, "reference": reference }
            }));
        }
        Err(error) => return Err(error.into()),
    };
    let dir = tempfile::tempdir().map_err(|_| STAGING)?;
    let temp = dir.path().canonicalize().map_err(|_| STAGING)?;
    let mut check = Check {
        workspace,
        root,
        temp: &temp,
        sdk: sdk(workspace)?,
        deadline,
        canceled,
        sources: BTreeMap::new(),
    };
    let mut checked = Vec::new();
    let mut added = Vec::new();
    let mut errors = Vec::new();
    for assembly in &assemblies {
        errors = check.compile(assembly)?;
        checked.push(&assembly.name);
        added.extend(assembly.sources.difference(&assembly.declared));
        if !errors.is_empty() {
            break;
        }
    }
    if snapshot(root, editor, targets, deadline, canceled)? != assemblies {
        return Err(CHANGED.into());
    }
    for source in check.sources.values() {
        available_time(deadline, canceled, 1)?;
        if version(&read_file(
            &root.join(&source.path),
            EDITOR_CHECK_FILE_BYTES,
        )?) != source.version
            || targets.iter().any(|target| {
                matches_target(target, &source.path) && target["version"] != source.version
            })
        {
            return Err(CHANGED.into());
        }
    }
    let count = errors.len();
    errors.truncate(12);
    added.truncate(24);
    Ok(json!({
        "status": if count == 0 { "passed" } else { "failed" },
        "diagnostics": errors,
        "errorCount": count,
        "assemblies": checked,
        "addedSources": added,
        "sdkVersion": check.sdk.version.to_string(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::unity_editor::run_unity_compile_project;

    const METADATA: &str = r#"<Project>
        <PropertyGroup><AssemblyName>Weather</AssemblyName><DefineConstants>RAIN;WIND</DefineConstants><LangVersion>9.0</LangVersion></PropertyGroup>
        <ItemGroup>
          <Compile Include="Assets\Sky\Radar.cs"/>
          <Reference Include="System.Private.CoreLib"><HintPath>Library/Core.dll</HintPath></Reference>
          <Analyzer Include="missing.analyzer.dll"/>
        </ItemGroup>
        <Target Name="NeverRun" BeforeTargets="Build"><Error Text="Do not evaluate MSBuild" /></Target>
        </Project>"#;

    fn fixture(root: &Path) {
        for dir in [
            "Assets/Sky/Nested",
            "Assets/Extension",
            "ProjectSettings",
            "Library",
        ] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        for (path, text) in [
            (
                "ProjectSettings/ProjectVersion.txt",
                "m_EditorVersion: 6000.8.1f1",
            ),
            (
                "Game.slnx",
                r#"<Solution><Project Path="Weather.csproj"/></Solution>"#,
            ),
            ("Weather.csproj", METADATA),
            ("Assets/Sky/Weather.asmdef", r#"{"name":"Weather"}"#),
            (
                "Assets/Sky/Nested/Elsewhere.asmdef",
                r#"{"name":"Elsewhere"}"#,
            ),
            ("Assets/Sky/Nested/Excluded.cs", "#error Different assembly"),
            (
                "Assets/Sky/Radar.cs",
                "public class Radar : Sensor { public int Count() => 1; }",
            ),
            (
                "Assets/Extension/Types.asmref",
                r#"{"reference":"Weather"}"#,
            ),
            (
                "Assets/Extension/Sensor.cs",
                "public class Sensor { public int Speed() => \"bad\"; }",
            ),
            ("Library/Core.dll", "placeholder"),
        ] {
            fs::write(root.join(path), text).unwrap();
        }
    }

    #[test]
    fn metadata_reconciliation_obeys_current_boundaries_and_project_references() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fixture(&root);
        let editor = ProjectEditor::read(&root).unwrap().unwrap();
        let prepare = || snapshot(&root, &editor, &[], u64::MAX, &AtomicBool::new(false)).unwrap();
        let list = prepare();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].sources.len(), 2);
        assert!(list[0].sources.contains("Assets/Extension/Sensor.cs"));
        assert_eq!(list[0].declared.len(), 1);
        // Project references use a newly compiled DLL, never a stale Library version.
        fs::write(root.join("Game.slnx"),r#"<Solution><Project Path="Weather.csproj"/><Project Path="Elsewhere.csproj"/></Solution>"#).unwrap();
        fs::write(
            root.join("Elsewhere.csproj"),
            METADATA
                .replace("Weather", "Elsewhere")
                .replace("Assets\\Sky\\Radar.cs", "Assets/Sky/Nested/Excluded.cs"),
        )
        .unwrap();
        fs::write(
            root.join("Weather.csproj"),
            METADATA.replace(
                "<ItemGroup>",
                r#"<ItemGroup><ProjectReference Include="Elsewhere.csproj"/>"#,
            ),
        )
        .unwrap();
        let list = prepare();
        assert_eq!(list[0].name, "Elsewhere");
        assert_eq!(list[1].name, "Weather");
        let affected = snapshot(
            &root,
            &editor,
            &[json!({"path":"Assets/Sky/Nested/Excluded.cs","version":"current"})],
            u64::MAX,
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(
            affected.len(),
            2,
            "a change in the dependency must recheck its consumer"
        );
        let new_file = snapshot(
            &root,
            &editor,
            &[json!({"path":"Assets/Sky/New.cs","version":null})],
            u64::MAX,
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(new_file.len(), 2);
        fs::write(
            root.join("Assets/Sky/Weather.asmdef"),
            r#"{"name":"Weather","references":["Missing.Assembly"]}"#,
        )
        .unwrap();
        assert!(snapshot(&root, &editor, &[], u64::MAX, &AtomicBool::new(false)).is_err());
    }

    #[test]
    fn mismatched_metadata_missing_references_and_unsafe_parameters_are_unavailable() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fixture(&root);
        let editor = ProjectEditor::read(&root).unwrap().unwrap();
        for input in [
            METADATA.replace("RAIN;WIND", "RAIN\n-analyzer:injected.dll"),
            METADATA.replace("9.0", "9.0 -out:elsewhere.dll"),
            METADATA.replace("Library/Core.dll", "../outside.dll"),
            METADATA.replace("Library/Core.dll", "Library/missing.dll"),
            METADATA.replace(
                "<ItemGroup>",
                r#"<ItemGroup><Reference Include="Missing" />"#,
            ),
            METADATA.replace("Assets\\Sky\\Radar.cs", "Assets/Sky/Nested/Excluded.cs"),
            METADATA.replace(
                "<ItemGroup>",
                r#"<ItemGroup><ProjectReference Include="Weather.csproj"/>"#,
            ),
        ] {
            fs::write(root.join("Weather.csproj"), input).unwrap();
            assert!(snapshot(&root, &editor, &[], u64::MAX, &AtomicBool::new(false)).is_err());
        }
        fs::write(root.join("Weather.csproj"), METADATA).unwrap();
        assert!(snapshot(&root, &editor, &[], u64::MAX, &AtomicBool::new(true)).is_err());
        assert!(snapshot(&root, &editor, &[], 0, &AtomicBool::new(false)).is_err());
        #[cfg(unix)]
        {
            let external = tempfile::NamedTempFile::new().unwrap();
            fs::write(external.path(), "untrusted").unwrap();
            fs::remove_file(root.join("Library/Core.dll")).unwrap();
            std::os::unix::fs::symlink(external.path(), root.join("Library/Core.dll")).unwrap();
            assert!(snapshot(&root, &editor, &[], u64::MAX, &AtomicBool::new(false)).is_err());
        }
    }

    const RESOLUTION: &str = "Library/PackageManager/projectResolution.json";
    const LOCK: &str = "Packages/packages-lock.json";
    const PACKAGE: &str = "Library/PackageCache/com.example.sky@ab12cd34ef56";
    const CORE: &str = "Runtime/Managed/System.Private.CoreLib.dll";

    fn package_fixture(root: &Path) -> Value {
        fixture(root);
        let package = root.join(PACKAGE);
        let old = format!("Library/PackageCache/com.example.sky@000000000000/{CORE}");
        fs::write(
            root.join("Weather.csproj"),
            METADATA.replace("Library/Core.dll", &old),
        )
        .unwrap();
        fs::create_dir_all(package.join("Runtime/Managed")).unwrap();
        fs::create_dir_all(root.join("Library/PackageManager")).unwrap();
        fs::create_dir_all(root.join("Packages")).unwrap();
        let resolution = json!({
            "context": {
                "projectPath": compiler_path(&root.join("Packages")),
                "unityVersion": "6000.8.1f1"
            },
            "outputs": {"com.example.sky@1.2.3": {
                "name": "com.example.sky", "version": "1.2.3", "source": "registry",
                "resolvedPath": compiler_path(&package),
                "fingerprint": "ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12"
            }}
        });
        let lock = json!({"dependencies": {"com.example.sky": {
            "version": "1.2.3", "source": "registry", "depth": 0, "dependencies": {}
        }}});
        fs::write(root.join(RESOLUTION), resolution.to_string()).unwrap();
        fs::write(root.join(LOCK), lock.to_string()).unwrap();
        fs::write(
            root.join("Packages/manifest.json"),
            r#"{"dependencies":{"com.example.sky":"1.2.3"}}"#,
        )
        .unwrap();
        fs::write(
            package.join("package.json"),
            r#"{"name":"com.example.sky","version":"1.2.3"}"#,
        )
        .unwrap();
        resolution
    }

    fn package_snapshot(root: &Path) -> Result<Vec<Assembly>, String> {
        let editor = ProjectEditor::read(root).unwrap().unwrap();
        snapshot(root, &editor, &[], u64::MAX, &AtomicBool::new(false)).map_err(Into::into)
    }

    fn assert_reference_unavailable(root: &Path) {
        let message = package_snapshot(root)
            .err()
            .expect("reference must be rejected");
        assert!(
            message.starts_with("DOTNET_REFERENCE_UNAVAILABLE:"),
            "{message}"
        );
    }

    #[test]
    fn removed_package_and_unrelated_cache_files_do_not_supply_a_reference() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let mut resolution = package_fixture(&root);
        fs::write(root.join(PACKAGE).join(CORE), "leftover").unwrap();
        fs::write(root.join(LOCK), r#"{"dependencies":{}}"#).unwrap();
        resolution["outputs"] = json!({});
        fs::write(root.join(RESOLUTION), resolution.to_string()).unwrap();
        let reason = package_snapshot(&root).err().unwrap();
        assert!(reason.starts_with("DOTNET_REFERENCE_UNAVAILABLE:"));
        assert!(reason.contains("com.example.sky"), "{reason}");
        assert!(reason.contains("System.Private.CoreLib.dll"), "{reason}");
        assert!(!reason.contains(root.to_str().unwrap()));
        let editor = ProjectEditor::read(&root).unwrap().unwrap();
        let check = || {
            verify(
                &root,
                &root,
                &editor,
                &[],
                u64::MAX,
                &AtomicBool::new(false),
            )
        };
        let result = check().unwrap();
        assert_eq!(result["status"], "unavailable");
        assert_eq!(
            result["missingPackage"],
            json!({
                "assembly": "Weather",
                "package": "com.example.sky",
                "reference": "System.Private.CoreLib.dll"
            })
        );
        fs::write(root.join(LOCK), "invalid").unwrap();
        assert!(check()
            .unwrap_err()
            .starts_with("DOTNET_REFERENCE_UNAVAILABLE:"));
    }

    #[test]
    #[ignore = "requires a locally installed .NET SDK"]
    fn stale_package_hint_requires_one_consistent_package_resolution() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let resolution = package_fixture(&root);
        fs::copy(installed_core(&root), root.join(PACKAGE).join(CORE)).unwrap();
        package_snapshot(&root).unwrap();

        for (path, from, to) in [
            (root.join("Packages/manifest.json"), "1.2.3", "1.2.4"),
            (
                root.join("Packages/manifest.json"),
                "com.example.sky",
                "com.example.other",
            ),
            (root.join(LOCK), "1.2.3", "2.0.0"),
            (root.join(LOCK), "com.example.sky", "com.example.other"),
            (root.join(LOCK), "registry", "git"),
            (root.join(PACKAGE).join("package.json"), "1.2.3", "2.0.0"),
            (root.join(RESOLUTION), "6000.8.1f1", "6000.7.0f1"),
            (
                root.join(RESOLUTION),
                "ab12cd34ef56ab12",
                "fe65dc43ba21ba12",
            ),
            (
                root.join("Weather.csproj"),
                r#"Include="System.Private.CoreLib""#,
                r#"Include="Other.Assembly""#,
            ),
        ] {
            let original = fs::read_to_string(&path).unwrap();
            fs::write(&path, original.replace(from, to)).unwrap();
            assert_reference_unavailable(&root);
            fs::write(path, original).unwrap();
        }

        let mut conflict = resolution.clone();
        let mut second = resolution["outputs"]["com.example.sky@1.2.3"].clone();
        second["version"] = json!("1.3.0");
        conflict["outputs"]["com.example.sky@1.3.0"] = second;
        fs::write(root.join(RESOLUTION), conflict.to_string()).unwrap();
        assert_reference_unavailable(&root);
        fs::remove_file(root.join(RESOLUTION)).unwrap();
        assert_reference_unavailable(&root);
    }

    #[test]
    #[ignore = "requires a locally installed .NET SDK"]
    fn resolved_package_must_remain_inside_its_project_cache() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().canonicalize().unwrap();
        let root = workspace.join("Project");
        let mut resolution = package_fixture(&root);
        let package = root.join(PACKAGE);
        fs::copy(installed_core(&workspace), package.join(CORE)).unwrap();
        package_snapshot(&root).unwrap();
        let outside = workspace.join(PACKAGE);
        fs::create_dir_all(outside.parent().unwrap()).unwrap();
        fs::rename(&package, &outside).unwrap();
        resolution["outputs"]["com.example.sky@1.2.3"]["resolvedPath"] =
            json!(compiler_path(&outside));
        fs::write(root.join(RESOLUTION), resolution.to_string()).unwrap();
        assert_reference_unavailable(&root);
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, &package).unwrap();
            resolution["outputs"]["com.example.sky@1.2.3"]["resolvedPath"] = json!(&package);
            fs::write(root.join(RESOLUTION), resolution.to_string()).unwrap();
            assert_reference_unavailable(&root);
        }
    }

    #[test]
    #[ignore = "requires a locally installed .NET SDK"]
    fn stale_package_hint_checks_subpath_assembly_identity_and_input_drift() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let mut resolution = package_fixture(&root);
        let core = installed_core(&root);
        let package = root.join(PACKAGE);
        let dll = package.join(CORE);
        fs::copy(&core, &dll).unwrap();
        let before = package_snapshot(&root).unwrap();
        assert_eq!(before[0].references.keys().collect::<Vec<_>>(), [&dll]);

        // Two snapshots of the same path must disagree when the package
        // identity changes, even if the DLL bytes and timestamp match.
        resolution["outputs"]["com.example.sky@1.2.3"]["fingerprint"] =
            json!("ab12cd34ef56ab12cd34ef56ab12cd34ef56ffff");
        fs::write(root.join(RESOLUTION), resolution.to_string()).unwrap();
        let after = package_snapshot(&root).unwrap();
        assert!(before != after);
        assert_eq!(before[0].references, after[0].references);
        // The same filename elsewhere in this package does not satisfy the hint.
        fs::rename(&dll, package.join("System.Private.CoreLib.dll")).unwrap();
        assert_reference_unavailable(&root);
        // Nor does a real managed DLL renamed to match the HintPath.
        fs::copy(core.with_file_name("System.Console.dll"), &dll).unwrap();
        assert_reference_unavailable(&root);
    }

    fn installed_core(workspace: &Path) -> PathBuf {
        let host = sdk(workspace).unwrap().host;
        fs::read_dir(host.parent().unwrap().join("shared/Microsoft.NETCore.App"))
            .unwrap()
            .flatten()
            .map(|entry| entry.path().join("System.Private.CoreLib.dll"))
            .find(|path| path.is_file())
            .unwrap()
    }

    #[test]
    #[ignore = "requires a locally installed .NET SDK"]
    fn offline_roslyn_requires_and_uses_the_current_package_dll() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        package_fixture(&root);
        let project = fs::read(root.join("Weather.csproj")).unwrap();
        let dll = root.join(PACKAGE).join(CORE);
        fs::copy(installed_core(&root), &dll).unwrap();
        let editor = ProjectEditor::read(&root).unwrap().unwrap();
        let check = || {
            verify(
                &root,
                &root,
                &editor,
                &[],
                u64::MAX,
                &AtomicBool::new(false),
            )
        };
        let failed = check().unwrap();
        assert_eq!(failed["status"], "failed", "{failed}");
        assert_eq!(failed["diagnostics"][0]["code"], "CS0029");
        assert_eq!(
            failed["diagnostics"][0]["file"],
            "Assets/Extension/Sensor.cs"
        );
        fs::write(
            root.join("Assets/Extension/Sensor.cs"),
            "public class Sensor {}",
        )
        .unwrap();
        let passed = check().unwrap();
        assert_eq!(passed["status"], "passed", "{passed}");
        assert_eq!(passed["errorCount"], 0);
        assert_eq!(fs::read(root.join("Weather.csproj")).unwrap(), project);
        fs::remove_file(&dll).unwrap();
        assert!(check()
            .unwrap_err()
            .starts_with("DOTNET_REFERENCE_UNAVAILABLE:"));
    }

    #[test]
    #[ignore = "requires a locally installed .NET SDK"]
    fn offline_roslyn_checks_versioned_sources_without_evaluating_the_project() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().canonicalize().unwrap();
        let root = workspace.join("Nested");
        fixture(&root);
        fs::copy(installed_core(&workspace), root.join("Library/Core.dll")).unwrap();
        let target = "Nested/Assets/Sky/Radar.cs";
        let hinted = "Nested/Assets/Extension/Sensor.cs";
        let verify = || {
            run_unity_compile_project(
                &workspace,
                false,
                "dotnet_csharp",
                &[target.to_owned()],
                &[(
                    target.to_owned(),
                    Some(version(&fs::read(workspace.join(target)).unwrap())),
                )]
                .into(),
                None,
                None,
                u64::MAX,
                &AtomicBool::new(false),
            )
            .unwrap()
        };

        let failed = verify();
        assert_eq!(failed["status"], "failed", "{failed}");
        assert_eq!(failed["errorCount"], 1);
        assert_eq!(failed["diagnostics"][0]["code"], "CS0029");
        assert_eq!(failed["diagnostics"][0]["file"], hinted);
        assert_eq!(
            failed["diagnostics"][0]["version"],
            version(&fs::read(workspace.join(hinted)).unwrap())
        );
        assert_eq!(failed["addedSources"], json!([hinted]));
        assert_eq!(failed["projectRoot"], "Nested");
        assert!(failed.get("editor").is_none());

        fs::write(
            workspace.join(hinted),
            format!(
                "#line 20 \"{target}\"\npublic class Sensor {{ public int Speed() => \"bad\"; }}"
            ),
        )
        .unwrap();
        let spoofed = verify();
        assert_eq!(spoofed["status"], "failed");
        assert!(spoofed["diagnostics"][0]["file"].is_null());
        assert!(spoofed["diagnostics"][0].get("version").is_none());

        fs::write(
            workspace.join(hinted),
            "public class Sensor { public int Speed() => 1; }",
        )
        .unwrap();
        let passed = verify();
        assert_eq!(passed["status"], "passed", "{passed}");
        assert_eq!(passed["errorCount"], 0);
        assert_eq!(
            fs::read_to_string(root.join("Weather.csproj")).unwrap(),
            METADATA
        );
        for output in ["bin", "obj", "Weather.dll", "compile.rsp", "errors.sarif"] {
            assert!(!root.join(output).exists());
        }

        fs::create_dir(workspace.join(".MAIN")).unwrap();
        fs::write(
            workspace.join(".MAIN/permissions.yaml"),
            "shell:\n  deny:\n    - dotnet exec csc.dll\n",
        )
        .unwrap();
        let denied = verify();
        assert_eq!(denied["status"], "unavailable");
        assert!(denied["message"]
            .as_str()
            .unwrap()
            .starts_with("UNITY_COMPILE_POLICY_DENIED"));
    }
}
