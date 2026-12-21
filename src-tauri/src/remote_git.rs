//! Complete, reviewable Git snapshots for the remote workbench. The desktop
//! diff preview is deliberately bounded and cannot serve as a write token.
use super::*;
use std::collections::BTreeMap;

const STALE: &str = "分支、文件或推送目标已改变，请刷新后重新核对";
const INCOMPLETE: &str = "无法完整核对 Git 变更，请在电脑上检查";
const READ_TIMEOUT: Duration = Duration::from_secs(15);
const WRITE_TIMEOUT: Duration = Duration::from_secs(120);

fn git(root: &Path, args: &[&str], timeout: Duration) -> Result<GitProcessOutput, String> {
    let mut process = ProcessCommand::new("git");
    process
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_LITERAL_PATHSPECS", "1");
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_PREFIX",
    ] {
        process.env_remove(key);
    }
    run_git_command(process, root, args, timeout)
}

fn read(root: &Path, args: &[&str]) -> Result<String, String> {
    let out = git(root, args, READ_TIMEOUT)?;
    // Do not hash a lossy or truncated list, or forward stderr (which
    // can contain credentials from a remote URL or a Git hook).
    if !out.success
        || out.truncated
        || !out.stderr.trim().is_empty()
        || out.stdout.contains('\u{fffd}')
    {
        return Err(INCOMPLETE.into());
    }
    Ok(out.stdout)
}

fn root_for(workspace: &str) -> Result<PathBuf, String> {
    if !Path::new(workspace).is_absolute() {
        return Err("请授权仓库的完整目录".into());
    }
    let root = canonicalize_workspace_dir(workspace)?;
    let top =
        read(&root, &["rev-parse", "--show-toplevel"]).map_err(|_| "该项目没有可用的 Git 仓库")?;
    if canonicalize_workspace_dir(top.trim_end_matches(['\r', '\n']))? != root {
        return Err("请在桌面授权并打开仓库根目录，不能访问项目之外的改动".into());
    }
    Ok(root)
}

#[derive(Serialize)]
pub(super) struct Snapshot {
    status: GitStatus,
    files: Vec<GitFileEntry>,
    version: String,
    #[serde(skip)]
    head: String,
    #[serde(skip)]
    to_stage: Vec<String>,
    #[serde(skip)]
    replacements: HashSet<String>,
    #[serde(skip)]
    contents: [u8; 32],
    #[serde(skip)]
    push: Option<PushTarget>,
}

struct PushTarget {
    remote: String,
    destination: String,
    set_upstream: bool,
}

fn push_target(
    root: &Path,
    status: &mut GitStatus,
    version: &mut Sha256,
) -> Result<Option<PushTarget>, String> {
    let Ok(branch) = current_git_branch(status) else {
        return Ok(None);
    };
    if !is_valid_git_branch_name(&branch) {
        return Ok(None);
    }
    let local = format!("refs/heads/{branch}");
    let upstream = read(
        root,
        &[
            "for-each-ref",
            "--format=%(upstream:remotename)%00%(upstream:remoteref)",
            &local,
        ],
    )?;
    let (remote, destination) = upstream
        .trim_end_matches(['\n', '\r'])
        .split_once('\0')
        .unwrap_or_default();
    let set_upstream = remote.is_empty();
    let (remote, destination) = if set_upstream {
        if status.upstream.is_some() {
            return Ok(None);
        }
        ("origin", local.as_str())
    } else {
        (remote, destination)
    };
    if remote.starts_with('-') || remote == "." || !destination.starts_with("refs/heads/") {
        return Ok(None);
    }
    let url = git(
        root,
        &["remote", "get-url", "--push", "--all", remote],
        READ_TIMEOUT,
    )?;
    if !url.success
        || url.truncated
        || url.stdout.lines().count() != 1
        || url.stdout.trim().is_empty()
        || url.stdout.contains('\u{fffd}')
    {
        return Ok(None);
    }
    status.has_origin = remote == "origin";
    version.update(remote.as_bytes());
    version.update([0]);
    version.update(destination.as_bytes());
    version.update([0]);
    version.update(url.stdout.as_bytes());
    Ok(Some(PushTarget {
        remote: remote.into(),
        destination: destination.into(),
        set_upstream,
    }))
}

// An absent path (deletion), symlink text and regular bytes are distinct.
// Neither the version nor Git's untracked preview follows a symlink target.
fn fingerprint(root: &Path, path: &str, digest: &mut Sha256) -> Result<(), String> {
    if path.is_empty()
        || path.contains(['\\', ':'])
        || path.chars().any(char::is_control)
        || path.split('/').any(|part| matches!(part, "" | "." | ".."))
    {
        return Err(INCOMPLETE.into());
    }
    let mut full = root.to_owned();
    let mut parts = path.split('/').peekable();
    digest.update(path.as_bytes());
    digest.update([0]);
    while let Some(part) = parts.next() {
        full.push(part);
        let meta = match fs::symlink_metadata(&full) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                digest.update(b"D");
                return Ok(());
            }
            Err(_) => return Err(INCOMPLETE.into()),
        };
        if parts.peek().is_some() {
            if !meta.is_dir() {
                return Err(INCOMPLETE.into());
            }
            continue;
        }
        if meta.is_symlink() {
            let target = fs::read_link(&full).map_err(|_| INCOMPLETE)?;
            digest.update(b"L");
            digest.update(Sha256::digest(target.as_os_str().as_encoded_bytes()));
        } else if meta.is_file() {
            digest.update(b"F");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                digest.update((meta.permissions().mode() & 0o111).to_be_bytes());
            }
            let mut file =
                File::open(resolve_existing_path(path, root)?).map_err(|_| INCOMPLETE)?;
            let mut hash = Sha256::new();
            let mut block = [0_u8; 65536];
            loop {
                let count = file.read(&mut block).map_err(|_| INCOMPLETE)?;
                if count == 0 {
                    break;
                }
                hash.update(&block[..count]);
            }
            digest.update(hash.finalize());
        } else {
            return Err(INCOMPLETE.into());
        }
    }
    Ok(())
}

fn fingerprint_files(root: &Path, files: &[GitFileEntry]) -> Result<[u8; 32], String> {
    let mut digest = Sha256::new();
    for file in files {
        fingerprint(root, &file.path, &mut digest)?;
    }
    Ok(digest.finalize().into())
}

fn snapshot(root: &Path) -> Result<Snapshot, String> {
    // Porcelain v2 includes HEAD, index object IDs, file modes and XY state.
    // Disable rename folding so both sides are visible and explicitly staged.
    let raw = read(
        root,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "--ahead-behind",
            "--no-renames",
            "--untracked-files=all",
            "--ignore-submodules=none",
            "-z",
        ],
    )?;
    if !raw.ends_with('\0') {
        return Err(INCOMPLETE.into());
    }
    let mut status = GitStatus {
        git_available: true,
        is_repo: true,
        repo_root: Some(root.to_string_lossy().into_owned()),
        ..Default::default()
    };
    let mut head = String::new();
    let mut files = BTreeMap::new();
    let mut to_stage = Vec::new();
    let mut replacements = HashSet::new();
    for record in raw.split_terminator('\0') {
        if let Some(value) = record.strip_prefix("# branch.oid ") {
            head = value.to_owned();
        } else if let Some(value) = record.strip_prefix("# branch.head ") {
            if value != "(detached)" {
                status.branch = Some(value.into());
            }
        } else if let Some(value) = record.strip_prefix("# branch.upstream ") {
            status.upstream = Some(value.into());
        } else if let Some(value) = record.strip_prefix("# branch.ab +") {
            let (ahead, behind) = value.split_once(" -").ok_or(INCOMPLETE)?;
            status.ahead = ahead.parse().map_err(|_| INCOMPLETE)?;
            status.behind = behind.parse().map_err(|_| INCOMPLETE)?;
        } else if let Some(path) = record.strip_prefix("? ") {
            status.untracked_files += 1;
            to_stage.push(path.to_owned());
            // A staged deletion plus a new version at the same path is one
            // HEAD-to-worktree modification.
            files
                .entry(path)
                .and_modify(|state| {
                    *state = "M";
                    replacements.insert(path.to_owned());
                })
                .or_insert("U");
        } else if record.starts_with("1 ") || record.starts_with("u ") {
            let conflict = record.starts_with("u ");
            let count = if conflict { 11 } else { 9 };
            let fields: Vec<_> = record.splitn(count, ' ').collect();
            if fields.len() != count || fields[2] != "N..." || fields[1].len() != 2 {
                return Err(INCOMPLETE.into());
            }
            let path = fields[count - 1];
            let xy = fields[1].as_bytes();
            if conflict {
                status.conflicted_files += 1;
            } else {
                status.staged_files += usize::from(xy[0] != b'.');
                status.unstaged_files += usize::from(xy[1] != b'.');
                if xy[1] != b'.' {
                    to_stage.push(path.to_owned());
                }
            }
            let state = if conflict {
                "!"
            } else if xy.contains(&b'D') {
                "D"
            } else if xy.contains(&b'A') {
                "A"
            } else {
                "M"
            };
            files.insert(path, state);
        } else if !record.starts_with("# ") {
            return Err(INCOMPLETE.into());
        }
    }
    if head.is_empty() {
        return Err(INCOMPLETE.into());
    }
    let files: Vec<_> = files
        .into_iter()
        .map(|(path, state)| GitFileEntry {
            path: path.into(),
            status: state.into(),
        })
        .collect();
    status.changed_files = files.len();
    status.clean = files.is_empty();
    let contents = fingerprint_files(root, &files)?;
    let mut digest = Sha256::new();
    digest.update(root.as_os_str().as_encoded_bytes());
    digest.update([0]);
    digest.update(raw.as_bytes());
    digest.update(contents);
    let push = push_target(root, &mut status, &mut digest)?;
    let version = format!("{:x}", digest.finalize());
    Ok(Snapshot {
        status,
        files,
        version,
        head,
        to_stage,
        replacements,
        contents,
        push,
    })
}

fn diff(root: &Path, path: &str) -> Result<String, String> {
    let view = snapshot(root)?;
    let file = view
        .files
        .iter()
        .find(|file| file.path == path)
        .ok_or(STALE)?;
    let untracked = file.status == "U" || view.head == "(initial)" || file.status == "A";
    let mut text = patch(root, path, &view.head, untracked)?;
    // Git's normal HEAD diff only reports the staged deletion here. Append
    // the untracked addition so both changes that will be committed are shown.
    if view.replacements.contains(path) {
        text.push_str(&patch(root, path, &view.head, true)?);
    }
    Ok(text)
}

fn patch(root: &Path, path: &str, head: &str, untracked: bool) -> Result<String, String> {
    let mut args = vec![
        "-c",
        "core.quotePath=false",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
    ];
    if untracked {
        args.extend(["--no-index", "--", "/dev/null", path]);
    } else {
        args.extend([head, "--", path]);
    }
    let output = git(root, &args, READ_TIMEOUT)?;
    if !output.success && !(untracked && !output.timed_out && output.exit_code == 1) {
        return Err("无法读取该文件的差异，请刷新后核对".into());
    }
    let mut text = output.stdout;
    if output.truncated {
        text.push_str("\n…差异过长，已截断，请在电脑完整核对。");
    }
    Ok(text)
}

fn write(root: &Path, args: &[&str], failure: &str) -> Result<(), String> {
    let result = git(root, args, WRITE_TIMEOUT)?;
    if result.timed_out {
        return Err("Git 操作超时，请先检查电脑上的结果，勿重复执行".into());
    }
    if !result.success {
        return Err(failure.into());
    }
    Ok(())
}

fn commit(root: &Path, view: &Snapshot, message: &str) -> Result<(), String> {
    if message.is_empty() || message.encode_utf16().count() > 8000 || message.contains('\0') {
        return Err("提交信息无效".into());
    }
    if view.status.conflicted_files > 0 {
        return Err("请先在电脑解决冲突".into());
    }
    if view.files.is_empty() {
        return Err("没有可提交的改动".into());
    }
    if !view.to_stage.is_empty() {
        // Literal NUL-delimited paths avoid both pathspec expansion and
        // unintentionally staging new files that appeared since review.
        let mut paths = tempfile::NamedTempFile::new().map_err(|_| INCOMPLETE)?;
        for path in &view.to_stage {
            paths
                .write_all(path.as_bytes())
                .and_then(|_| paths.write_all(&[0]))
                .map_err(|_| INCOMPLETE)?;
        }
        let spec = format!(
            "--pathspec-from-file={}",
            paths.path().to_str().ok_or(INCOMPLETE)?
        );
        write(
            root,
            &["add", "-A", &spec, "--pathspec-file-nul"],
            "暂存变更失败，请检查 Git 状态",
        )?;
    }
    // Editors and independent Git clients do not share MAIN's mutex.
    // Check again after staging, before executing any commit hooks.
    let staged = snapshot(root)?;
    if staged.head != view.head
        || staged.status.branch != view.status.branch
        || staged.status.conflicted_files != 0
        || !staged.to_stage.is_empty()
        || (staged.contents != view.contents
            && (staged.files.len() >= view.files.len()
                || staged.files.iter().any(|s| {
                    view.files
                        .binary_search_by(|v| v.path.cmp(&s.path))
                        .is_err()
                })
                || fingerprint_files(root, &view.files)? != view.contents))
    {
        return Err("暂存时检测到新的变更，未提交，请刷新并检查暂存区".into());
    }
    if staged.files.is_empty() {
        return Err("没有可提交的变更".into());
    }
    write(
        root,
        &["commit", "-m", message],
        "提交失败，请检查电脑上的暂存区和 Git 设置",
    )
}

fn mutate(root: &Path, operation: &str, value: &str, version: &str) -> Result<(), String> {
    let _lock = get_workspace_write_lock()
        .lock()
        .map_err(|_| "工作区写锁不可用")?;
    let view = snapshot(root)?;
    if version != view.version {
        return Err(STALE.into());
    }
    match operation {
        "commit" => commit(root, &view, value.trim()),
        "branch" => {
            let branch = value.trim();
            if branch.len() > 255 || !is_valid_git_branch_name(branch) {
                return Err("分支名不合法".into());
            }
            write(
                root,
                &["switch", "-c", branch],
                "新建分支失败，请检查分支名和仓库状态",
            )
        }
        "push" => {
            let branch = current_git_branch(&view.status)?;
            let target = view.push.ok_or("请先在电脑配置单一有效的推送目标")?;
            let spec = format!("refs/heads/{branch}:{}", target.destination);
            let mut args = vec!["push", "--no-follow-tags"];
            if target.set_upstream {
                args.push("--set-upstream");
            }
            args.extend(["--", &target.remote, &spec]);
            write(root, &args, "推送失败，请在电脑核对远端、认证和分支状态")
        }
        _ => Err("不支持的 Git 操作".into()),
    }
}

#[tauri::command]
pub(super) async fn remote_git_snapshot(workspace: String) -> Result<Snapshot, String> {
    tauri::async_runtime::spawn_blocking(move || snapshot(&root_for(&workspace)?))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(super) async fn remote_git_diff(workspace: String, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || diff(&root_for(&workspace)?, &path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(super) async fn remote_git_mutate(
    workspace: String,
    operation: String,
    value: Option<String>,
    version: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        mutate(
            &root_for(&workspace)?,
            &operation,
            value.as_deref().unwrap_or_default(),
            &version,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    // Tests use only disposable local repositories, including the push target.
    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let initialized = git(
            root,
            &["init", "--template=", "-q", "-b", "main"],
            READ_TIMEOUT,
        )
        .unwrap();
        assert!(initialized.success, "git init failed");
        let hooks = root.join(".git/no-hooks");
        for (key, value) in [
            ("user.name", "MAIN Tests"),
            ("user.email", "main-tests@example.invalid"),
            ("commit.gpgsign", "false"),
            ("core.hooksPath", hooks.to_str().unwrap()),
            ("core.autocrlf", "false"),
            ("core.excludesFile", hooks.to_str().unwrap()),
        ] {
            write(
                root,
                &["config", "--local", key, value],
                "git config failed",
            )
            .unwrap();
        }
        dir
    }

    fn change(root: &Path, operation: &str, value: &str) {
        let view = snapshot(root).unwrap();
        mutate(root, operation, value, &view.version).unwrap();
    }

    #[test]
    fn complete_review_includes_nested_untracked_files_and_binary_changes_after_first_hundred() {
        let temp = repo();
        let root = &temp.path().canonicalize().unwrap();
        let nested = root.join("中文 空格");
        fs::create_dir(&nested).unwrap();
        assert!(root_for(nested.to_str().unwrap()).is_err());
        for i in 0..102 {
            fs::write(root.join(format!("x{i:03}.txt")), "hello").unwrap();
        }
        let path = "中文 空格/文件 [1].txt";
        fs::write(root.join(path), "内容\n").unwrap();
        fs::write(nested.join("data.bin"), [0, 1, 2, 255]).unwrap();
        let before = snapshot(root).unwrap();
        assert_eq!(before.status.changed_files, 104);
        assert_eq!(before.files.len(), 104);
        assert!(diff(root, path).unwrap().contains("+内容"));
        assert!(diff(root, "中文 空格/data.bin").unwrap().contains("Binary"));
        assert!(diff(root, "../outside").is_err());
        fs::write(nested.join("data.bin"), [0, 9, 2, 255]).unwrap();
        for (op, value) in [("commit", "stale"), ("branch", "stale"), ("push", "")] {
            assert_eq!(mutate(root, op, value, &before.version).unwrap_err(), STALE);
        }
        assert_eq!(snapshot(root).unwrap().status.staged_files, 0);
        change(root, "commit", "initial");
        assert!(snapshot(root).unwrap().status.clean);
        let names = read(root, &["ls-tree", "-r", "--name-only", "-z", "HEAD"]).unwrap();
        assert_eq!(names.split_terminator('\0').count(), 104);
        assert!(names.split_terminator('\0').any(|name| name == path));
        fs::write(root.join(path), "更新\n").unwrap();
        assert!(diff(root, path).unwrap().contains("+更新"));
    }

    #[test]
    fn changed_index_head_and_branch_invalidate_review_even_when_worktree_text_matches() {
        let temp = repo();
        let root = &temp.path().canonicalize().unwrap();
        fs::write(root.join("target.txt"), "base").unwrap();
        fs::write(root.join("delete.txt"), "remove").unwrap();
        change(root, "commit", "initial");
        let first = snapshot(root).unwrap();
        write(
            root,
            &["commit", "--allow-empty", "-m", "second"],
            "commit failed",
        )
        .unwrap();
        let second = snapshot(root).unwrap();
        assert_ne!(first.version, second.version);
        change(root, "branch", "review");
        let branch = snapshot(root).unwrap();
        assert_eq!(branch.status.branch.as_deref(), Some("review"));
        assert_ne!(branch.version, second.version);
        let path = root.join("target.txt");
        let staged = |bytes: &str| {
            fs::write(&path, bytes).unwrap();
            write(root, &["add", "target.txt"], "add failed").unwrap();
            fs::write(&path, "pending").unwrap();
            snapshot(root).unwrap()
        };
        let first = staged("one");
        let next = staged("two");
        assert_ne!(first.version, next.version);
        fs::remove_file(root.join("delete.txt")).unwrap();
        assert!(diff(root, "delete.txt").unwrap().contains("-remove"));
        change(root, "commit", "update and delete");
        assert_eq!(read(root, &["show", "HEAD:target.txt"]).unwrap(), "pending");
        assert!(snapshot(root).unwrap().status.clean);
        write(root, &["rm", "--cached", "target.txt"], "remove from index").unwrap();
        fs::write(&path, "replacement\n").unwrap();
        let patch = diff(root, "target.txt").unwrap();
        assert!(patch.contains("-pending") && patch.contains("+replacement"));
        change(root, "commit", "replacement at the same path");
        assert_eq!(
            read(root, &["show", "HEAD:target.txt"]).unwrap(),
            "replacement\n"
        );
    }

    #[test]
    fn local_push_binds_current_branch_and_destination() {
        let temp = repo();
        let root = &temp.path().canonicalize().unwrap();
        let mirror = repo();
        let bare = mirror.path().join("mirror.git");
        write(
            mirror.path(),
            &["init", "--bare", "--template=", "-q", "mirror.git"],
            "bare init failed",
        )
        .unwrap();
        fs::write(root.join("test.txt"), "initial").unwrap();
        change(root, "commit", "initial");
        write(
            root,
            &["remote", "add", "origin", bare.to_str().unwrap()],
            "remote failed",
        )
        .unwrap();
        let before = snapshot(root).unwrap();
        let other = mirror.path().join("other.git");
        write(
            root,
            &["remote", "set-url", "origin", other.to_str().unwrap()],
            "remote failed",
        )
        .unwrap();
        assert_eq!(
            mutate(root, "push", "", &before.version).unwrap_err(),
            STALE
        );
        write(
            root,
            &["remote", "set-url", "origin", bare.to_str().unwrap()],
            "remote failed",
        )
        .unwrap();
        change(root, "push", "");
        let tracked = snapshot(root).unwrap();
        assert_eq!(tracked.status.upstream.as_deref(), Some("origin/main"));
        fs::write(root.join("test.txt"), "changed").unwrap();
        change(root, "commit", "updated");
        assert_eq!(snapshot(root).unwrap().status.ahead, 1);
        change(root, "push", "");
        assert_eq!(
            read(&bare, &["show", "refs/heads/main:test.txt"]).unwrap(),
            "changed"
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlink_preview_and_version_track_link_text_only() {
        use std::os::unix::fs::symlink;
        let temp = repo();
        let root = &temp.path().canonicalize().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let target = outside.path().join("target");
        fs::write(&target, "private content").unwrap();
        symlink(&target, root.join("link")).unwrap();
        let before = snapshot(root).unwrap();
        let patch = diff(root, "link").unwrap();
        assert!(!patch.contains("private content"));
        fs::write(&target, "updated private content").unwrap();
        assert_eq!(snapshot(root).unwrap().version, before.version);
        fs::remove_file(root.join("link")).unwrap();
        symlink("another-target", root.join("link")).unwrap();
        assert_ne!(snapshot(root).unwrap().version, before.version);
    }
}
