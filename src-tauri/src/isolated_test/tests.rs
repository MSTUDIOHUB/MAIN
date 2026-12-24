use super::*;
use serde_json::json;
use std::path::PathBuf;
use tempfile::TempDir;

const SOURCE: &str = "src/data.txt";
const CONTENT: &str = "alpha\nbeta\n";

struct Example {
    _tmp: TempDir,
    workspace: PathBuf,
    cache: PathBuf,
}

impl Example {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let workspace = root.join("project");
        fs::create_dir_all(workspace.join("src")).unwrap();
        fs::write(workspace.join(SOURCE), CONTENT).unwrap();
        Self {
            _tmp: tmp,
            workspace,
            cache: root.join("cache"),
        }
    }

    fn request(&self, command: &str) -> Request {
        serde_json::from_value(json!({
            "command": command,
            "description": "Verify the copied data",
            "sources": [{"path":SOURCE, "version":format!("sha256-{:x}", Sha256::digest(CONTENT))}],
            "files": [{"path":"checks/test.txt", "content":"expected"}],
        }))
        .unwrap()
    }

    fn approval(&self, request: &Request) -> Approval {
        let result = inspect(&self.workspace, request).unwrap();
        assert_eq!(result.decision.decision, PermissionDecisionKind::Ask);
        assert!(result.decision.requires_approval);
        serde_json::from_value(json!({
            "command": request.command, "scope":"once", "requestDigest":result.request_digest,
        }))
        .unwrap()
    }

    fn run(&self, request: Request) -> Result<Receipt, String> {
        let approval = self.approval(&request);
        execute(
            &self.workspace,
            &self.cache,
            request,
            Some(approval),
            &AtomicBool::new(false),
        )
    }

    fn assert_clean(&self) {
        assert_eq!(
            fs::read_dir(self.cache.join("isolated-tests"))
                .unwrap()
                .count(),
            0
        );
        assert!(!self.workspace.join("checks").exists());
        assert!(!self.workspace.join("bin").exists());
    }
}

#[test]
fn approval_covers_workspace_sources_fixtures_context_and_command_even_for_native_allow() {
    let example = Example::new();
    let command = "echo checked";
    let request = example.request(command);
    let approval = example.approval(&request);
    assert!(authorize(&example.workspace, &request, None).is_err());
    assert!(authorize(&example.workspace, &request, Some(&approval)).is_ok());
    let other = Example::new();
    assert!(authorize(&other.workspace, &request, Some(&approval)).is_err());
    for change in [
        |r: &mut Request| r.files[0].content.push('!'),
        |r: &mut Request| r.files[0].path.push('2'),
        |r: &mut Request| r.sources[0].path.push('2'),
        |r: &mut Request| r.sources[0].version = format!("sha256-{}", "a".repeat(64)),
        |r: &mut Request| r.timeout_ms = Some(1000),
        |r: &mut Request| r.command = "echo changed".into(),
        |r: &mut Request| r.description = Some("other purpose".into()),
        |r: &mut Request| r.expected_stdout = Some("other output".into()),
    ] {
        let mut altered = request.clone();
        change(&mut altered);
        assert!(authorize(&example.workspace, &altered, Some(&approval)).is_err());
    }
    let mut session = approval;
    session.shell.scope = Some("session".into());
    session.shell.rules = vec![command.into()];
    assert!(authorize(&example.workspace, &request, Some(&session)).is_err());
    assert!(!example.cache.exists());
}

#[test]
fn preflight_rejects_path_aliases_conflicts_and_ordinary_shell_escapes() {
    let example = Example::new();
    for path in [
        "",
        ".",
        "./a",
        "../b",
        "a/./b",
        "a/../b",
        "a//b",
        "a/",
        "/tmp/test",
        "C:/outside",
        r"..\probe",
        SOURCE,
        "src",
        "src/data.txt/test",
    ] {
        let mut request = example.request("echo ok");
        request.files[0].path = path.to_string();
        assert!(inspect(&example.workspace, &request).is_err(), "{path}");
    }
    for command in [
        "cd ..",
        "echo ok > /tmp/external",
        "cat /tmp/test",
        "cat ../data",
        "sh -c 'echo hi'",
        "sudo ls",
        "sudo pwd && rm generated",
    ] {
        if let Ok(check) = inspect(&example.workspace, &example.request(command)) {
            assert_eq!(
                check.decision.decision,
                PermissionDecisionKind::Deny,
                "{command}"
            );
        }
    }
    let request = example.request("echo test");
    let approved = example.approval(&request);
    fs::create_dir(example.workspace.join(".MAIN")).unwrap();
    fs::write(
        example.workspace.join(".MAIN/permissions.yaml"),
        "shell:\n  deny:\n    - echo\n",
    )
    .unwrap();
    assert!(authorize(&example.workspace, &request, Some(&approved)).is_err());
    assert!(!example.cache.exists());
}

#[test]
fn stage_reads_only_after_approval_and_never_executes_a_changed_source() {
    let example = Example::new();
    let mut request = example.request("echo ok");
    request.sources[0].version = "not-a-digest".into();
    assert!(inspect(&example.workspace, &request).is_err());
    let request = example.request("echo ok");
    fs::remove_file(example.workspace.join(SOURCE)).unwrap();
    assert!(example
        .run(request.clone())
        .err()
        .unwrap()
        .contains("SOURCE_UNAVAILABLE"));
    example.assert_clean();
    fs::write(example.workspace.join(SOURCE), "changed").unwrap();
    assert!(example
        .run(request)
        .err()
        .unwrap()
        .contains("SOURCE_CHANGED"));
    example.assert_clean();
}

#[test]
fn only_matched_inactive_leases_are_reclaimed_after_a_crash() {
    let example = Example::new();
    let mut active = storage::Scratch::create(&example.cache, &example.workspace).unwrap();
    let stale = storage::Scratch::create(&example.cache, &example.workspace).unwrap();
    let payload = stale.path.clone();
    let root = example.cache.join("isolated-tests");
    let unrelated = root.join("a".repeat(32));
    fs::create_dir(&unrelated).unwrap();
    fs::write(unrelated.join("keep"), "not managed").unwrap();
    fs::write(unrelated.with_extension("lease"), "not a lease").unwrap();
    fs::create_dir_all(payload.join("work/obj")).unwrap();
    fs::write(payload.join("work/obj/build.bin"), "generated").unwrap();
    stale.simulate_crash();
    recover(&example.cache);
    assert!(!payload.exists());
    assert!(unrelated.join("keep").exists());
    assert!(active.path.exists());
    active.cleanup().unwrap();
    assert_eq!(fs::read_dir(root).unwrap().count(), 2);
}

#[test]
fn mismatched_owners_and_replaced_directories_are_preserved() {
    let example = Example::new();
    let mut original = storage::Scratch::create(&example.cache, &example.workspace).unwrap();
    let owned = original.path.clone();
    let displaced = owned.with_file_name("displaced");
    fs::rename(&owned, &displaced).unwrap();
    fs::create_dir(&owned).unwrap();
    fs::write(owned.join("keep"), "unrelated").unwrap();
    assert!(original.cleanup().is_err());
    drop(original);
    recover(&example.cache);
    assert!(owned.join("keep").exists());
    let mut changed = storage::Scratch::create(&example.cache, &example.workspace).unwrap();
    fs::write(changed.path.with_file_name(".owner"), "edited").unwrap();
    assert!(changed.cleanup().is_err());
    assert!(changed.path.exists());
    assert!(
        storage::Scratch::create(&example.workspace.join("cache"), &example.workspace).is_err()
    );
    assert!(!example.workspace.join("cache").exists());
}

#[cfg(unix)]
#[test]
fn source_store_and_payload_links_cannot_redirect_writes_or_cleanup() {
    use std::os::unix::fs::symlink;
    let example = Example::new();
    let target = example.workspace.join(SOURCE);
    symlink(&target, example.workspace.join("link")).unwrap();
    let mut request = example.request("echo ok");
    request.sources[0].path = "link".into();
    assert!(example
        .run(request)
        .err()
        .unwrap()
        .contains("SOURCE_UNAVAILABLE"));
    let mut nested = storage::Scratch::create(&example.cache, &example.workspace).unwrap();
    symlink(&example.workspace, nested.path.join("link")).unwrap();
    nested.cleanup().unwrap();
    let payload = storage::Scratch::create(&example.cache, &example.workspace).unwrap();
    let path = payload.path.clone();
    fs::remove_dir(&path).unwrap();
    symlink(&example.workspace, &path).unwrap();
    payload.simulate_crash();
    recover(&example.cache);
    assert!(path.is_symlink());
    let linked_cache = example.workspace.with_file_name("cache-link");
    symlink(&example.cache, &linked_cache).unwrap();
    assert!(storage::Scratch::create(&linked_cache, &example.workspace).is_err());
    assert_eq!(fs::read_to_string(target).unwrap(), CONTENT);
}

#[cfg(unix)]
#[test]
fn finite_commands_return_actual_exit_output_and_remove_generated_artifacts() {
    let example = Example::new();
    let result =
        example
            .run(example.request(
                "cat src/data.txt checks/test.txt && mkdir bin && echo output > bin/check",
            ))
            .unwrap();
    assert!(result.output.success && result.sources_current && result.cleanup.verified);
    assert_eq!(result.output.stdout, format!("{CONTENT}expected"));
    assert_eq!(result.sources[0].path, SOURCE);
    assert_eq!(result.output.exit_code, 0);
    assert_eq!(
        fs::read_to_string(example.workspace.join(SOURCE)).unwrap(),
        CONTENT
    );
    example.assert_clean();
    let result = example
        .run(example.request("echo failure >&2 && exit 7"))
        .unwrap();
    assert!(!result.output.success && result.cleanup.verified);
    assert_eq!(result.output.exit_code, 7);
    assert!(result.output.stderr.contains("failure"));
    example.assert_clean();
}

#[cfg(unix)]
fn wait_for_process(cache: &Path) {
    let start = Instant::now();
    loop {
        if let Ok(entries) = fs::read_dir(cache.join("isolated-tests")) {
            if entries
                .flatten()
                .any(|e| e.path().join("payload/work/ready").is_file())
            {
                return;
            }
        }
        assert!(
            start.elapsed() < Duration::from_secs(15),
            "process never signaled readiness"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[cfg(unix)]
#[test]
fn timeout_running_cancel_and_early_cancel_all_confirm_cleanup() {
    let example = Example::new();
    let mut request = example.request("sleep 10");
    request.timeout_ms = Some(100);
    let result = example.run(request).unwrap();
    assert!(result.output.timed_out && !result.canceled && result.cleanup.verified);
    example.assert_clean();

    for before_start in [true, false] {
        let id = format!("00000000-0000-0000-0000-{:012x}", rand::random::<u32>());
        if before_start {
            cancel_isolated_test(id.clone()).unwrap();
        }
        let lease = begin(id.clone()).unwrap();
        assert!(begin(id.clone()).is_err());
        let request = example.request("echo yes > ready && sleep 10");
        let approval = example.approval(&request);
        let result = std::thread::scope(|scope| {
            if !before_start {
                scope.spawn(|| {
                    wait_for_process(&example.cache);
                    cancel_isolated_test(id.clone()).unwrap();
                });
            }
            execute(
                &example.workspace,
                &example.cache,
                request,
                Some(approval),
                &lease.1,
            )
        })
        .unwrap();
        assert!(result.canceled && !result.output.success && result.cleanup.verified);
        assert!(result.launch_error.is_none());
        example.assert_clean();
    }
}

#[cfg(unix)]
#[test]
fn source_changes_during_execution_invalidate_a_zero_exit() {
    let example = Example::new();
    let result = std::thread::scope(|scope| {
        scope.spawn(|| {
            wait_for_process(&example.cache);
            fs::write(example.workspace.join(SOURCE), "new version").unwrap();
        });
        example.run(example.request("echo yes > ready && sleep 1"))
    })
    .unwrap();
    assert_eq!(result.output.exit_code, 0);
    assert!(!result.sources_current && !result.output.success && result.cleanup.verified);
    example.assert_clean();
}

#[test]
#[ignore = "requires a local .NET SDK"]
fn dotnet_runs_a_synthetic_project_against_pinned_source_without_workspace_output() {
    let example = Example::new();
    let mut probe = std::process::Command::new("dotnet");
    crate::apply_process_terminal_env(&mut probe);
    let sdk = probe
        .current_dir(&example.workspace)
        .arg("--list-sdks")
        .output()
        .unwrap();
    let major = String::from_utf8(sdk.stdout)
        .unwrap()
        .lines()
        .filter_map(|line| line.split('.').next()?.parse::<u32>().ok())
        .max()
        .unwrap();
    let code = "public static class Maths { public static int Double(int x) => x + x; }";
    fs::write(example.workspace.join("src/Maths.cs"), code).unwrap();
    let project = format!(
        r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net{major}.0</TargetFramework></PropertyGroup></Project>"#
    );
    let request: Request = serde_json::from_value(json!({
        "command":"dotnet run --project Probe.csproj -v q --nologo",
        "sources":[{"path":"src/Maths.cs", "version":format!("sha256-{:x}", Sha256::digest(code))}],
        "files":[
            {"path":"Probe.csproj","content":project},
            {"path":"NuGet.Config","content":"<configuration><packageSources><clear/></packageSources></configuration>"},
            {"path":"Program.cs","content":"System.Console.WriteLine(Maths.Double(21)); return Maths.Double(21) == 42 ? 0 : 1;"}
        ]
    })).unwrap();
    let result = example.run(request).unwrap();
    assert!(
        result.output.success && result.cleanup.verified && result.sources_current,
        "stdout={} stderr={}",
        result.output.stdout,
        result.output.stderr
    );
    assert!(result.output.stdout.lines().any(|s| s.trim() == "42"));
    assert!(!example.workspace.join("obj").exists());
    example.assert_clean();
}

#[cfg(unix)]
#[test]
fn crash_recovery_does_not_remove_a_live_childs_scratch_directory() {
    let example = Example::new();
    let scratch = storage::Scratch::create(&example.cache, &example.workspace).unwrap();
    let payload = scratch.path.clone();
    let mut process = std::process::Command::new("sleep");
    process.arg("10").current_dir(&payload);
    scratch.inherit_activity(&mut process).unwrap();
    let mut child = process.spawn().unwrap();
    drop(process);
    scratch.simulate_crash();
    recover(&example.cache);
    let preserved = payload.exists();
    let _ = child.kill();
    child.wait().unwrap();
    assert!(preserved);
    recover(&example.cache);
    example.assert_clean();
}

#[cfg(unix)]
#[test]
#[ignore = "requires python3 with fork"]
fn inherited_pipes_do_not_keep_the_test_open_after_its_leader_exits() {
    let example = Example::new();
    let mut request = example.request("python3 checks/fork.py");
    request.files = vec![Fixture {
        path: "checks/fork.py".into(),
        content:
            "import os, time\nif os.fork() == 0:\n    time.sleep(15)\nelse:\n    print('done')\n"
                .into(),
    }];
    request.timeout_ms = Some(3000);
    let result = example.run(request).unwrap();
    assert!(
        result.output.success && result.cleanup.verified,
        "{}",
        result.output.stderr
    );
    assert_eq!(result.output.stdout.trim(), "done");
    assert!(result.output.duration_ms < 3000);
    example.assert_clean();
}

#[cfg(unix)]
#[test]
fn cleanup_failure_is_reported_even_when_the_command_succeeds() {
    let example = Example::new();
    let result = std::thread::scope(|scope| {
        scope.spawn(|| {
            wait_for_process(&example.cache);
            for entry in fs::read_dir(example.cache.join("isolated-tests"))
                .unwrap()
                .flatten()
            {
                let marker = entry.path().join(".owner");
                if marker.exists() {
                    fs::write(marker, "unexpected").unwrap();
                }
            }
        });
        example.run(example.request("echo yes > ready && sleep 1"))
    })
    .unwrap();
    assert_eq!(result.output.exit_code, 0);
    assert!(!result.output.success && !result.cleanup.verified);
    assert!(result.cleanup.error.is_some());
}

#[cfg(unix)]
#[test]
fn concurrent_tests_share_no_directory_or_cancellation_state() {
    let example = Example::new();
    let id = format!("20000000-0000-0000-0000-{:012x}", rand::random::<u32>());
    let lease = begin(id.clone()).unwrap();
    let request = example.request("echo yes > ready && sleep 10");
    let approval = example.approval(&request);
    let (first, second) = std::thread::scope(|scope| {
        let first = scope.spawn(|| {
            execute(
                &example.workspace,
                &example.cache,
                request,
                Some(approval),
                &lease.1,
            )
        });
        wait_for_process(&example.cache);
        let second = example.run(example.request("test ! -f ready && echo independent"));
        cancel_isolated_test(id).unwrap();
        (first.join().unwrap().unwrap(), second.unwrap())
    });
    assert!(first.canceled && first.cleanup.verified);
    assert!(second.output.success && second.cleanup.verified);
    assert_eq!(second.output.stdout.trim(), "independent");
    example.assert_clean();
}

#[test]
fn validate_layout_distinguishes_invalid_path_duplicate_and_source_overlap() {
    let example = Example::new();
    let mut overlap = example.request("echo ok");
    overlap.files[0].path = SOURCE.to_string();
    let err = inspect(&example.workspace, &overlap).err().unwrap();
    assert!(err.starts_with("ISOLATED_TEST_INVALID_PATH:"), "{err}");
    assert!(err.contains(SOURCE) && err.contains("overlaps workspace source"), "{err}");

    let mut invalid = example.request("echo ok");
    invalid.files[0].path = "../escape".to_string();
    let err = inspect(&example.workspace, &invalid).err().unwrap();
    assert!(err.starts_with("ISOLATED_TEST_INVALID_PATH:"), "{err}");
    assert!(err.contains("invalid relative path"), "{err}");
}
