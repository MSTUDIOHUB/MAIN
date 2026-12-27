//! User-initiated Canvas checks. Only exact, locally discovered EditMode names
//! enter the batch runner. No program, shell arguments or report path from chat.
use super::{
    attribute, available_time, batch_compile_diagnostics, editor_cancellation,
    editor_cancellations, project_argument, run_batch_editor, ProjectEditor,
};
use crate::{
    canvas_structure::{
        digest_ok, scan_canvas_structure, truncate_utf8, StructureDomain, StructureSnapshot,
        MAX_TEST_VARIANTS,
    },
    harness::permissions::{PermissionGuard, ShellPermissionApproval},
};
use quick_xml::{events::Event, Reader};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::Read,
    path::Path,
    sync::atomic::AtomicBool,
    time::{SystemTime, UNIX_EPOCH},
};

pub(crate) const MAX_TEST_METHODS: usize = 24;
const MAX_SUMMARY_BYTES: usize = 240;
const MAX_SUMMARY_LINES: usize = 3;
const INVALID: &str = "CANVAS_EDITMODE_INVALID";
const STALE: &str = "CANVAS_EDITMODE_CHANGED";
const REPORT: &str = "CANVAS_EDITMODE_REPORT";

pub(crate) fn editor_label(project: &Path) -> Option<String> {
    let editor = ProjectEditor::read(project).ok()??;
    Some(format!("{} {}", editor.name(), editor.version))
}

#[derive(Deserialize, Serialize, Debug, PartialEq, Eq, Copy, Clone)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Outcome {
    Passed,
    Failed,
    Skipped,
    Inconclusive,
}

#[derive(Deserialize, Serialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EditModeReport {
    pub(crate) revision: String,
    pub(crate) finished_at: u64,
    pub(crate) cases: BTreeMap<String, Vec<Outcome>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) summaries: BTreeMap<String, String>,
}

pub(crate) fn sanitize_summary(raw: &str) -> String {
    let redacted = crate::terminal_credentials::redact(raw.trim());
    let lines: Vec<String> = redacted
        .lines()
        .map(|line| {
            line.chars()
                .filter(|c| !c.is_control())
                .collect::<String>()
                .trim()
                .to_owned()
        })
        .filter(|line| !line.is_empty())
        .take(MAX_SUMMARY_LINES)
        .collect();
    let joined = lines.join("\n");
    truncate_utf8(&joined, MAX_SUMMARY_BYTES).trim().to_owned()
}

fn valid_name(name: &str) -> bool {
    name.len() <= 384
        && name.contains('.')
        && name.split('.').all(|part| {
            let mut chars = part.chars();
            chars
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
                && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        })
}

type Declarations = BTreeMap<String, usize>;

fn declared(snapshot: &StructureSnapshot, names: &[String]) -> Option<Declarations> {
    let mut declarations = HashMap::new();
    for t in &snapshot.types {
        let prefix = if t.namespace.is_empty() {
            t.name.clone()
        } else {
            format!("{}.{}", t.namespace, t.name)
        };
        for (index, (method, _)) in t.methods.iter().enumerate() {
            let eligible = t
                .tests
                .binary_search_by_key(&index, |v| v.0)
                .ok()
                .and_then(|i| t.tests[i].1);
            declarations
                .entry(format!("{prefix}.{method}"))
                .and_modify(|v| *v = None)
                .or_insert(eligible);
        }
    }
    names
        .iter()
        .map(|name| Some((name.clone(), declarations.get(name).copied().flatten()?)))
        .collect()
}

impl EditModeReport {
    pub(crate) fn valid(&self, data: &StructureSnapshot) -> bool {
        if data.domain == StructureDomain::Markdown {
            return false;
        }
        if data.domain == StructureDomain::Gdscript
            && !crate::canvas_godot_tests::is_runnable_godot_editor(data.editor.as_deref())
        {
            return false;
        }
        let names_valid = self.cases.iter().all(|(name, v)| {
            let ok_name = match data.domain {
                StructureDomain::Csharp => valid_name(name),
                StructureDomain::Typescript => crate::canvas_js_tests::valid_js_test_name(name),
                StructureDomain::Gdscript => crate::canvas_godot_tests::valid_godot_test_name(name),
                StructureDomain::Markdown => false,
            };
            ok_name && (1..=MAX_TEST_VARIANTS).contains(&v.len())
        });
        let declared_ok = self.revision != data.revision || {
            let keys: Vec<_> = self.cases.keys().cloned().collect();
            let found = match data.domain {
                StructureDomain::Csharp => declared(data, &keys),
                StructureDomain::Typescript => {
                    crate::canvas_js_tests::declared_js_tests(data, &keys)
                }
                StructureDomain::Gdscript => {
                    crate::canvas_godot_tests::declared_godot_tests(data, &keys)
                }
                StructureDomain::Markdown => None,
            };
            found.is_some_and(|d| all_present(&d, &self.cases))
        };
        let summaries_ok = self.summaries.len() <= MAX_TEST_METHODS
            && self.summaries.iter().all(|(name, text)| {
                self.cases
                    .get(name)
                    .is_some_and(|outcomes| outcomes.contains(&Outcome::Failed))
                    && !text.trim().is_empty()
                    && text.len() <= MAX_SUMMARY_BYTES
                    && text.lines().count() <= MAX_SUMMARY_LINES
                    && !text.chars().any(|c| c.is_control() && c != '\n')
            });
        digest_ok(&self.revision)
            && self.finished_at > 0
            && self.finished_at <= 8_640_000_000_000_000
            && (1..=MAX_TEST_METHODS).contains(&self.cases.len())
            && names_valid
            && declared_ok
            && summaries_ok
    }
}

// Never save editor logs or assertion text into the board or quote it to the model.
// A short diagnostic is available only in the view that dispatched the run.
#[derive(Debug, Default)]
struct Results {
    cases: BTreeMap<String, Vec<Outcome>>,
    details: BTreeMap<String, String>,
}

fn all_present(declared: &Declarations, cases: &BTreeMap<String, Vec<Outcome>>) -> bool {
    cases.len() == declared.len()
        && declared
            .iter()
            .all(|(name, &n)| cases.get(name).is_some_and(|v| v.len() == n.max(1)))
}

fn parse_report(bytes: &[u8], declared: &Declarations, exit: i32) -> Option<Results> {
    let total = declared.values().map(|&n| n.max(1)).sum::<usize>();
    let mut seen = HashSet::new();
    let mut reader = Reader::from_reader(bytes);
    reader.config_mut().expand_empty_elements = true;
    let mut result = Results::default();
    let mut root = None;
    let mut counts = [0usize; 4];
    let mut depth = 0usize;
    let mut current: Option<String> = None;
    let mut in_failure = false;
    let mut message = None;
    loop {
        match reader.read_event().ok()? {
            Event::DocType(_) => return None,
            Event::Start(s) => {
                depth += 1;
                if depth > 96 {
                    return None;
                }
                match s.name().as_ref() {
                    b"test-run" if depth == 1 && root.is_none() => {
                        if total == 0 || attribute(&s, b"total")?.parse::<usize>().ok()? != total {
                            return None;
                        }
                        let mut expected = [0; 4];
                        for (i, key) in
                            [b"passed".as_slice(), b"failed", b"skipped", b"inconclusive"]
                                .into_iter()
                                .enumerate()
                        {
                            expected[i] = attribute(&s, key)?.parse::<usize>().ok()?;
                        }
                        root = Some((attribute(&s, b"result")?, expected));
                    }
                    b"test-run" => return None,
                    _ if depth == 1 => return None,
                    b"test-case" => {
                        let full = attribute(&s, b"fullname")?;
                        if current.is_some() || full.len() > 4096 || !seen.insert(full.clone()) {
                            return None;
                        }
                        let name = if let Some((method, _)) = full.split_once('(') {
                            if !full.ends_with(')') || *declared.get(method)? == 0 {
                                return None;
                            }
                            method.to_owned()
                        } else {
                            if *declared.get(&full)? != 0 {
                                return None;
                            }
                            full
                        };
                        let (index, status) = match attribute(&s, b"result")?.as_str() {
                            "Passed" => (0, Outcome::Passed),
                            "Failed" | "Failed(Error)" => (1, Outcome::Failed),
                            "Skipped" | "Skipped(Ignored)" | "Skipped(Explicit)" => {
                                (2, Outcome::Skipped)
                            }
                            "Inconclusive" => (3, Outcome::Inconclusive),
                            _ => return None,
                        };
                        result.cases.entry(name.clone()).or_default().push(status);
                        current = Some(name);
                        counts[index] += 1;
                    }
                    b"failure" => {
                        if let Some(name) = &current {
                            if result.cases.get(name)?.last() != Some(&Outcome::Failed) {
                                return None;
                            }
                            in_failure = true;
                        } else if root.as_ref()?.1[1] == 0 {
                            return None;
                        }
                    }
                    b"message" if in_failure => message = Some(String::new()),
                    _ => {}
                }
            }
            Event::CData(text) if message.is_some() => message
                .as_mut()?
                .extend(text.decode().ok()?.chars().take(1024)),
            Event::Text(text) if message.is_some() => message
                .as_mut()?
                .extend(text.decode().ok()?.chars().take(1024)),
            Event::Text(text) if depth == 0 && !text.iter().all(u8::is_ascii_whitespace) => {
                return None
            }
            Event::End(e) => {
                match e.name().as_ref() {
                    b"test-case" => current = None,
                    b"failure" => in_failure = false,
                    b"message" if in_failure => {
                        let text = message.take()?;
                        let excerpt = crate::terminal_credentials::redact(text.trim())
                            .chars()
                            .filter(|c| !c.is_control() || *c == '\n')
                            .take(500)
                            .collect::<String>();
                        if !excerpt.is_empty() {
                            result.details.insert(current.clone()?, excerpt);
                        }
                    }
                    _ => {}
                }
                depth = depth.checked_sub(1)?;
            }
            Event::Eof => break,
            _ => {}
        }
    }
    let (status, expected) = root?;
    if depth != 0 || !all_present(declared, &result.cases) || counts != expected {
        return None;
    }
    let valid = if counts[1] > 0 {
        matches!(status.as_str(), "Failed" | "Failed(Child)") && matches!(exit, 0 | 2)
    } else if counts[0] == total {
        status == "Passed" && exit == 0
    } else {
        matches!(status.as_str(), "Passed" | "Skipped" | "Inconclusive") && exit == 0
    };
    valid.then_some(result)
}

fn check_snapshot(
    project: &Path,
    path: &str,
    revision: &str,
    names: &[String],
) -> Result<Declarations, String> {
    let snapshot = scan_canvas_structure(project, path).map_err(|_| STALE)?;
    if snapshot.revision != revision || snapshot.truncated || snapshot.skipped != 0 {
        return Err(STALE.into());
    }
    declared(&snapshot, names).ok_or_else(|| INVALID.into())
}

#[doc(hidden)]
pub fn run_canvas_editmode(
    project: &Path,
    path: &str,
    revision: &str,
    names: &[String],
    approval: &ShellPermissionApproval,
    deadline: u64,
    canceled: &AtomicBool,
) -> Result<Value, String> {
    if !digest_ok(revision)
        || !(1..=MAX_TEST_METHODS).contains(&names.len())
        || names.iter().collect::<HashSet<_>>().len() != names.len()
        || names.iter().any(|n| !valid_name(n))
    {
        return Err(INVALID.into());
    }
    let command = format!(
        "unity test . --mode EditMode --filter '{}'",
        names.join(";")
    );
    if approval.command != command || approval.scope.as_deref() != Some("once") {
        return Err("CANVAS_EDITMODE_APPROVAL".into());
    }
    // A retryable busy signal must not hide a policy denial. On the
    // dispatch path the same lock still covers authorization and execution.
    let lock = crate::get_workspace_write_lock().try_lock();
    PermissionGuard::from_workspace(project)
        .and_then(|g| g.validate_with_approval(&command, Some(approval)))
        .map_err(|_| "CANVAS_EDITMODE_DENIED")?;
    let _lock = lock.map_err(|_| "CANVAS_EDITMODE_BUSY")?;
    available_time(deadline, canceled, 300)?;
    let editor = ProjectEditor::read(project)?.ok_or("UNITY_PROJECT_REQUIRED")?;
    let methods = check_snapshot(project, path, revision, names)?;
    let temp = tempfile::tempdir().map_err(|_| REPORT)?;
    let log = temp.path().join("editor.log");
    let xml = temp.path().join("results.xml");
    let filter = names
        .iter()
        .map(|name| {
            let variants = if methods[name] > 0 { r"\(.*\)" } else { "" };
            format!("^{}{variants}$", regex::escape(name))
        })
        .collect::<Vec<_>>()
        .join(";");
    let output = run_batch_editor(
        project,
        &editor,
        &log,
        &[
            "-nographics",
            "-runTests",
            "-testPlatform",
            "EditMode",
            "-testFilter",
            &filter,
            "-testResults",
            &project_argument(&xml),
        ],
        deadline,
        canceled,
    )?;
    available_time(deadline, canceled, 300)?;
    if output.timed_out {
        return Err("UNITY_OPERATION_TIMEOUT".into());
    }
    if fs::File::open(&log)
        .ok()
        .is_some_and(|f| !batch_compile_diagnostics(project, f).is_empty())
    {
        return Err("UNITY_COMPILE_FAILED".into());
    }
    const LIMIT: u64 = 4 * 1024 * 1024;
    if !fs::symlink_metadata(&xml).is_ok_and(|m| m.is_file() && m.len() <= LIMIT) {
        return Err(REPORT.into());
    }
    let mut bytes = Vec::new();
    fs::File::open(&xml)
        .and_then(|f| f.take(LIMIT + 1).read_to_end(&mut bytes))
        .map_err(|_| REPORT)?;
    if bytes.len() as u64 > LIMIT {
        return Err(REPORT.into());
    }
    let results = parse_report(&bytes, &methods, output.exit_code).ok_or(REPORT)?;
    check_snapshot(project, path, revision, names)?;
    available_time(deadline, canceled, 300)?;
    let mut summaries = BTreeMap::new();
    for (name, outcomes) in &results.cases {
        if outcomes.contains(&Outcome::Failed) {
            if let Some(detail) = results.details.get(name) {
                let summary = sanitize_summary(detail);
                if !summary.is_empty() {
                    summaries.insert(name.clone(), summary);
                }
            }
        }
    }
    let report = EditModeReport {
        revision: revision.to_owned(),
        finished_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
        cases: results.cases,
        summaries,
    };
    Ok(json!({"report":report,"details":results.details}))
}

#[tauri::command]
pub(crate) async fn canvas_run_editmode(
    workspace: String,
    path: String,
    revision: String,
    names: Vec<String>,
    permission_approval: ShellPermissionApproval,
    operation_id: String,
    deadline_at: u64,
) -> Result<Value, String> {
    if workspace.trim().is_empty() {
        return Err("UNITY_PROJECT_REQUIRED".into());
    }
    let project = crate::canonicalize_workspace_dir(&workspace)?;
    let canceled = editor_cancellation(&operation_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let result = run_canvas_editmode(
            &project,
            &path,
            &revision,
            &names,
            &permission_approval,
            deadline_at,
            &canceled,
        );
        if let Ok(mut active) = editor_cancellations().lock() {
            active.remove(&operation_id);
        }
        result
    })
    .await
    .map_err(|_| "CANVAS_EDITMODE_TASK_FAILED".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIXED: &str = r#"<?xml version="1.0"?>
<test-run total="2" passed="1" failed="1" skipped="0" inconclusive="0" result="Failed(Child)">
  <test-suite><failure><message>suite detail</message></failure>
    <test-case fullname="A.Fixture.First" result="Passed"/>
    <test-case fullname="A.Fixture.Second" result="Failed">
      <failure><message><![CDATA[Expected "stop"]]></message><stack-trace>not shown</stack-trace></failure>
    </test-case>
  </test-suite>
</test-run>"#;

    #[test]
    fn matches_exact_names_counts_and_exit_status_in_a_fresh_nunit_report() {
        let names = ["A.Fixture.First".to_owned(), "A.Fixture.Second".to_owned()];
        let parse_report = |bytes: &[u8], names: &[String], exit| {
            super::parse_report(bytes, &names.iter().map(|n| (n.clone(), 0)).collect(), exit)
        };
        let result = parse_report(MIXED.as_bytes(), &names, 2).unwrap();
        assert_eq!(result.cases[&names[0]], [Outcome::Passed]);
        assert_eq!(result.cases[&names[1]], [Outcome::Failed]);
        assert_eq!(result.details[&names[1]], "Expected \"stop\"");
        assert_eq!(result.details.len(), 1);
        for corrupt in [
            MIXED.replace("Fixture.First", "Fixture.Second"),
            MIXED.replace("Fixture.First", "Fixture.FirstMore"),
            MIXED.replace("failed=\"1\"", "failed=\"0\""),
            MIXED.replace("Passed", "Unknown"),
            MIXED.replace("</test-run>", ""),
            MIXED.replace("<test-run", "<!DOCTYPE foo><test-run"),
            format!("{MIXED}{MIXED}"),
        ] {
            assert!(parse_report(corrupt.as_bytes(), &names, 2).is_none());
        }
        assert!(parse_report(MIXED.as_bytes(), &names[..1], 2).is_none());
        let green = r#"<test-run total="1" passed="1" failed="0" skipped="0" inconclusive="0" result="Passed"><test-case fullname="A.Fixture.First" result="Passed"/></test-run>"#;
        assert!(parse_report(green.as_bytes(), &names[..1], 2).is_none());
        assert!(parse_report(green.as_bytes(), &names, 0).is_none());
        assert_eq!(
            parse_report(green.as_bytes(), &names[..1], 0)
                .unwrap()
                .cases[&names[0]],
            [Outcome::Passed]
        );
        let skipped = green
            .replace("passed=\"1\"", "passed=\"0\"")
            .replace("skipped=\"0\"", "skipped=\"1\"")
            .replace("Passed", "Skipped");
        assert_eq!(
            parse_report(skipped.as_bytes(), &names[..1], 0)
                .unwrap()
                .cases[&names[0]],
            [Outcome::Skipped]
        );
    }

    #[test]
    fn grouped_cases_require_every_variant_once_and_do_not_persist_argument_values() {
        let cases = MIXED
            .replace("A.Fixture.First", "A.Fixture.Check(&quot;one&quot;)")
            .replace("A.Fixture.Second", "A.Fixture.Check(&quot;two&quot;)");
        let declared = Declarations::from([("A.Fixture.Check".to_owned(), 2)]);
        let results = parse_report(cases.as_bytes(), &declared, 2).unwrap();
        assert_eq!(
            results.cases["A.Fixture.Check"],
            [Outcome::Passed, Outcome::Failed]
        );
        let stored = serde_json::to_string(&results.cases).unwrap();
        assert!(!stored.contains("one") && !stored.contains("two"));
        for bad in [
            cases.replace("two", "one"),
            cases.replace("A.Fixture.Check(", "A.Fixture.CheckExtra("),
            cases.replace("A.Fixture.Check(&quot;one&quot;)", "A.Fixture.Check"),
        ] {
            assert!(parse_report(bad.as_bytes(), &declared, 2).is_none());
        }
        let missing = Declarations::from([("A.Fixture.Check".to_owned(), 3)]);
        assert!(parse_report(cases.as_bytes(), &missing, 2).is_none());
        let conflicting = r#"<test-run total="1" passed="1" failed="0" skipped="0" inconclusive="0" result="Passed"><test-case fullname="A.Run" result="Passed"><failure/></test-case></test-run>"#;
        assert!(parse_report(
            conflicting.as_bytes(),
            &Declarations::from([("A.Run".into(), 0)]),
            0
        )
        .is_none());
    }

    #[test]
    fn method_fingerprints_ignore_moved_lines_but_track_body_changes_and_reject_stale_runs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let path = root.join("Runtime.cs");
        fs::write(&path, "class App { public int Start(){return 1;} }").unwrap();
        let tests = root.join("Tests/EditMode");
        fs::create_dir_all(&tests).unwrap();
        fs::write(
            tests.join("Suite.cs"),
            r#"namespace Acme { class Suite {
            [NUnit.Framework.TestAttribute] public void Works(){new App().Start();}
            // [Test]
            public void Plain(){}
            [TestCase(4)] public void Args(int i){}
            [Test] public void Overload(){}
            public void Overload(int i){}
        }}"#,
        )
        .unwrap();
        fs::write(
            root.join("Play.cs"),
            "class Play { [UnityTest] void Other(){} }",
        )
        .unwrap();
        let original = scan_canvas_structure(&root, "").unwrap();
        let names = ["Acme.Suite.Works".to_owned()];
        assert!(declared(&original, &names).is_some());
        assert_eq!(
            declared(&original, &["Acme.Suite.Args".to_owned()]).unwrap()["Acme.Suite.Args"],
            1
        );
        for name in [
            "Acme.Suite.Plain",
            "Acme.Suite.Overload",
            "Play.Other",
            "Acme.Suite.Missing",
        ] {
            assert!(declared(&original, &[name.to_owned()]).is_none());
        }
        assert!(check_snapshot(&root, "", &original.revision, &names).is_ok());
        let method = |s: &StructureSnapshot| {
            s.types
                .iter()
                .find(|t| t.name == "App")
                .unwrap()
                .method_hashes[0]
                .clone()
        };
        fs::write(&path, "\n\nclass App { public int Start(){return 1;} }").unwrap();
        let moved = scan_canvas_structure(&root, "").unwrap();
        assert_ne!(moved.revision, original.revision);
        assert_eq!(method(&moved), method(&original));
        fs::write(&path, "class App { public int Start(){return 2;} }").unwrap();
        let modified = scan_canvas_structure(&root, "").unwrap();
        assert_ne!(method(&modified), method(&original));
        assert_ne!(original.revision, modified.revision);
        assert_eq!(
            check_snapshot(&root, "", &original.revision, &names).unwrap_err(),
            STALE
        );
        let stored = serde_json::to_string(&modified).unwrap();
        assert!(!stored.contains("return 2"));
    }

    #[test]
    fn rejects_extra_arguments_wrong_approval_and_workspace_denials_before_editor_dispatch() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let mut approval: ShellPermissionApproval = serde_json::from_value(json!({
            "command":"unity test . --mode EditMode --filter 'A.Suite.Check'", "scope":"once"
        }))
        .unwrap();
        let check = |names: &[String], approval: &ShellPermissionApproval| {
            run_canvas_editmode(
                &root,
                "",
                &"a".repeat(64),
                names,
                approval,
                u64::MAX,
                &AtomicBool::new(false),
            )
            .unwrap_err()
        };
        for invalid in [
            "A.Suite.Check;B.Test",
            "../suite",
            "A -quit",
            "A.Run(1)",
            "A.*",
            "A..B",
            "NoFixture",
        ] {
            assert_eq!(check(&[invalid.to_owned()], &approval), INVALID);
        }
        let names = ["A.Suite.Check".to_owned()];
        assert_eq!(
            check(&[names[0].clone(), names[0].clone()], &approval),
            INVALID
        );
        assert_eq!(
            check(&["A.Suite.Other".into()], &approval),
            "CANVAS_EDITMODE_APPROVAL"
        );
        approval.scope = Some("session".to_owned());
        assert_eq!(check(&names, &approval), "CANVAS_EDITMODE_APPROVAL");
        approval.scope = Some("once".to_owned());
        fs::create_dir(root.join(".MAIN")).unwrap();
        fs::write(
            root.join(".MAIN/permissions.yaml"),
            "shell:\n  allow: []\n  ask: []\n  deny:\n    - unity test\n",
        )
        .unwrap();
        let _busy = crate::get_workspace_write_lock().lock().unwrap();
        assert_eq!(check(&names, &approval), "CANVAS_EDITMODE_DENIED");
    }
}
