//! The browser attaches to the desktop's PTY. Session lookup, PID checks,
//! input reservation and the requested action share the PTY manager lock.
use super::*;
use std::collections::VecDeque;

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Operation {
    Open,
    Read,
    Resize,
    Close,
    Input,
}

#[derive(Deserialize)]
pub(super) struct Action {
    operation: Operation,
    cols: Option<u16>,
    rows: Option<u16>,
    offset: Option<u64>,
    pid: Option<u32>,
    text: Option<String>,
}

#[derive(Serialize)]
pub(super) struct Reply {
    kind: &'static str,
    running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pid: Option<u32>,
    text: String,
    offset: u64,
    reset: bool,
}

fn stopped() -> Reply {
    Reply {
        kind: "terminal",
        running: false,
        pid: None,
        text: String::new(),
        offset: 0,
        reset: true,
    }
}

// An interactive input may include a password. Retain only the id and
// delivery state, independently of the model's foreground generation.
#[derive(Default)]
pub(super) struct RemoteInputs(VecDeque<(String, bool)>);

impl RemoteInputs {
    const CAPACITY: usize = 1024;
    fn reserve(&mut self, id: &str) -> Result<bool, String> {
        if id.is_empty() || id.len() > 1024 {
            return Err("终端输入缺少有效指令编号".into());
        }
        if let Some((_, delivered)) = self.0.iter().find(|(key, _)| key == id) {
            return if *delivered {
                Ok(false)
            } else {
                Err("上次输入结果未知，已阻止重复写入，请检查终端".into())
            };
        }
        if self.0.len() >= Self::CAPACITY {
            self.0.pop_front();
        }
        self.0.push_back((id.to_owned(), false));
        Ok(true)
    }

    fn delivered(&mut self) {
        if let Some((_, delivered)) = self.0.back_mut() {
            *delivered = true;
        }
    }
}

fn read_view(buffer: &PtyBuffer, pid: u32, action: &Action) -> Reply {
    // The reader thread stores raw bytes and can split a Chinese character
    // across two OS reads. Keep its partial suffix for the next poll, and
    // never advance the browser cursor into an unfinished character.
    let complete;
    let suffix = buffer.bytes.len().saturating_sub(4);
    let partial = buffer.bytes[suffix..]
        .iter()
        .rposition(|byte| byte & 0xc0 != 0x80)
        .map(|start| suffix + start)
        .filter(|&start| {
            std::str::from_utf8(&buffer.bytes[start..])
                .is_err_and(|error| error.error_len().is_none())
        });
    let buffer = if let Some(end) = partial {
        complete = PtyBuffer {
            bytes: buffer.bytes[..end].to_vec(),
            start_offset: buffer.start_offset,
            leading_credential_fragment: buffer.leading_credential_fragment,
        };
        &complete
    } else {
        buffer
    };
    let offset = action.offset.filter(|&value| {
        action.pid == Some(pid) && value >= buffer.start_offset && value <= buffer.end_offset()
    });
    if offset == Some(buffer.end_offset()) {
        return Reply {
            kind: "terminal",
            running: true,
            pid: Some(pid),
            text: String::new(),
            offset: buffer.end_offset(),
            reset: false,
        };
    }
    // Read across foreground generations like a human terminal, using the
    // same credential masking as read_pty_buffer. A missing prefix resets
    // the browser emulator instead of silently appending unrelated output.
    let data = buffer.read_since(offset.unwrap_or(buffer.start_offset), Some(48_000));
    Reply {
        kind: "terminal",
        running: true,
        pid: Some(pid),
        text: data.text,
        offset: data.end_offset,
        reset: offset.is_none() || data.truncated,
    }
}

fn perform(
    state: &PtyManager,
    workspace: &str,
    session_key: &str,
    command_id: &str,
    action: Action,
    create: impl FnOnce(String, PathBuf, u16, u16) -> Result<PtySession, String>,
) -> Result<Reply, String> {
    let (scope, id) = session_key.rsplit_once(':').ok_or("终端会话无效")?;
    if scope != workspace || !Path::new(scope).is_absolute() || id.parse::<u64>().unwrap_or(0) == 0
    {
        return Err("终端不属于该工作区或会话".into());
    }
    let root = canonicalize_workspace_dir(workspace)?;
    let mut guard = state.sessions.lock().map_err(|_| "无法获取 PTY 会话锁")?;
    let key = normalize_pty_session_key(Some(session_key.to_owned()));
    let running = match guard.get_mut(&key) {
        Some(session) => {
            // The historical desktop key sanitizes path separators and
            // non-ASCII names. Never accept just that key as proof of ownership.
            if session.owner_session_key.as_deref() != Some(session_key)
                || session.workspace != root
            {
                return Err("终端不属于该工作区或会话".into());
            }
            session
                .child
                .try_wait()
                .map_err(|e| format!("无法检查终端进程: {e}"))?
                .is_none()
        }
        None => false,
    };
    let cols = action.cols.unwrap_or(80).clamp(20, 400);
    let rows = action.rows.unwrap_or(24).clamp(4, 150);
    let changed = "终端进程已变化，请重新连接";
    if !running {
        match action.operation {
            Operation::Read => return Ok(stopped()),
            Operation::Open => {
                let session = create(key.clone(), root, cols, rows)?;
                guard.insert(key.clone(), session);
            }
            _ => return Err(changed.into()),
        }
    }

    let session = guard.get_mut(&key).ok_or(changed)?;
    let pid = session
        .child
        .process_id()
        .filter(|pid| *pid > 0)
        .ok_or(changed)?;
    match action.operation {
        Operation::Read | Operation::Open => {}
        _ if action.pid != Some(pid) => return Err(changed.into()),
        Operation::Close => {
            let mut session = guard.remove(&key).ok_or(changed)?;
            drop(guard);
            session.shutdown()?;
            return Ok(stopped());
        }
        Operation::Resize => {
            session
                .master
                .resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| format!("调整 PTY 尺寸失败: {e}"))?;
        }
        Operation::Input => {
            let text = action
                .text
                .as_deref()
                .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 8192)
                .ok_or("输入无效或过长")?;
            if session.remote_inputs.reserve(command_id)? {
                // Same explicit user-terminal path as RightPanel. This neither
                // creates an agent approval nor bypasses the model's checks.
                write_pty_to_session(
                    session,
                    text.to_owned(),
                    None,
                    None,
                    Some(true),
                    None,
                    None,
                    None,
                    None,
                )
                .map_err(|_| "终端输入结果未知，请检查终端，勿重复输入")?;
                session.remote_inputs.delivered();
            }
        }
    }
    let buffer = session
        .buffer
        .lock()
        .map_err(|_| "无法读取终端，请检查终端后再操作")?;
    Ok(read_view(&buffer, pid, &action))
}

#[tauri::command]
pub(super) async fn remote_pty(
    app: AppHandle,
    workspace: String,
    session_key: String,
    command_id: String,
    action: Action,
) -> Result<Reply, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PtyManager>();
        perform(
            &state,
            &workspace,
            &session_key,
            &command_id,
            action,
            |key, root, cols, rows| {
                create_pty_session(
                    app.clone(),
                    key,
                    Some(session_key.clone()),
                    root,
                    cols,
                    rows,
                    true,
                )
            },
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn action(operation: Operation, pid: Option<u32>) -> Action {
        Action {
            operation,
            pid,
            offset: None,
            text: None,
            rows: Some(25),
            cols: Some(120),
        }
    }

    #[test]
    fn cursor_carries_split_utf8_redacts_secrets_and_resets_on_truncation_or_restart() {
        let mut buffer = PtyBuffer::default();
        let mut read = action(Operation::Read, Some(42));
        buffer.append("输出".as_bytes());
        buffer.append(&"中".as_bytes()[..2]);
        let first = read_view(&buffer, 42, &read);
        assert!(first.reset);
        assert_eq!(first.text, "输出");
        read.offset = Some(first.offset);
        assert_eq!(read_view(&buffer, 42, &read).text, "");
        buffer.append(&"中".as_bytes()[2..]);
        buffer.append("文\nUnity -accessToken synthetic.credential\n".as_bytes());
        let second = read_view(&buffer, 42, &read);
        assert!(!second.reset);
        assert_eq!(second.text, "中文\nUnity -accessToken [REDACTED]\n");
        read.offset = Some(second.offset);
        assert!(read_view(&buffer, 43, &read).reset);
        buffer.append(&vec![b'a'; 48_005]);
        let third = read_view(&buffer, 42, &read);
        assert!(third.reset);
        assert_eq!(third.text.len(), 48_000);
        buffer.clear();
        assert!(read_view(&buffer, 42, &read).reset);
    }

    #[test]
    fn input_reservations_are_bounded_and_do_not_replay_unknown_writes() {
        let mut ids = RemoteInputs::default();
        assert!(ids.reserve("uncertain").unwrap());
        assert!(ids.reserve("uncertain").is_err());
        assert!(ids.reserve("ok").unwrap());
        ids.delivered();
        assert!(!ids.reserve("ok").unwrap());
        assert!(ids.reserve("uncertain").is_err());
        for i in 0..RemoteInputs::CAPACITY {
            assert!(ids.reserve(&format!("command-{i}")).unwrap());
        }
        assert_eq!(ids.0.len(), RemoteInputs::CAPACITY);
        assert!(ids.reserve("").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn concurrent_opens_preserve_one_process_and_validate_exact_owner_and_pid_for_each_write() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        #[derive(Clone, Default)]
        struct RecordingWriter(Arc<Mutex<Vec<u8>>>);
        impl Write for RecordingWriter {
            fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(data);
                Ok(data.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let temp = tempfile::tempdir().unwrap();
        let a = temp.path().join("中文");
        let b = temp.path().join("测试");
        fs::create_dir(&a).unwrap();
        fs::create_dir(&b).unwrap();
        let workspace = a.to_str().unwrap();
        let owner = format!("{workspace}:1");
        let other = format!("{}:1", b.display());
        assert_eq!(sanitize_session_key(&owner), sanitize_session_key(&other));
        let state = PtyManager::default();
        let count = AtomicUsize::new(0);
        let writer = RecordingWriter::default();
        let open = || {
            perform(
                &state,
                workspace,
                &owner,
                "open",
                action(Operation::Open, None),
                |_, root, cols, rows| {
                    count.fetch_add(1, Ordering::Relaxed);
                    let pair = native_pty_system()
                        .openpty(PtySize {
                            rows,
                            cols,
                            pixel_height: 0,
                            pixel_width: 0,
                        })
                        .unwrap();
                    // No login shell, startup files, network, or real user input.
                    let child = pair
                        .slave
                        .spawn_command(CommandBuilder::new("/bin/cat"))
                        .unwrap();
                    Ok(PtySession {
                        owner_session_key: Some(owner.clone()),
                        remote_inputs: RemoteInputs::default(),
                        opened_remotely: true,
                        master: pair.master,
                        child,
                        workspace: root,
                        writer: Arc::new(Mutex::new(Box::new(writer.clone()))),
                        pending_command: String::new(),
                        buffer: Arc::new(Mutex::new(PtyBuffer::default())),
                        foreground_generation: 0,
                        foreground_generation_start_offset: 0,
                        delivered_control_ids: HashSet::new(),
                    })
                },
            )
            .unwrap()
        };
        let (first, second) = thread::scope(|scope| {
            let one = scope.spawn(open);
            let two = scope.spawn(open);
            (one.join().unwrap(), two.join().unwrap())
        });
        let pid = first.pid.unwrap();
        assert_eq!(count.load(Ordering::Relaxed), 1);
        assert_eq!(second.pid, Some(pid));
        let call = |operation, expected, id, text: &str| {
            let mut action = action(operation, expected);
            action.text = Some(text.into());
            perform(&state, workspace, &owner, id, action, |_, _, _, _| {
                panic!("unexpected restart")
            })
        };
        assert!(perform(
            &state,
            b.to_str().unwrap(),
            &other,
            "read",
            action(Operation::Read, None),
            |_, _, _, _| panic!("unexpected restart")
        )
        .is_err());
        assert!(perform(
            &state,
            workspace,
            &other,
            "read",
            action(Operation::Read, None),
            |_, _, _, _| panic!("unexpected restart")
        )
        .is_err());
        for op in [Operation::Input, Operation::Resize, Operation::Close] {
            assert!(call(op, Some(pid + 1), "old", "wrong").is_err());
        }
        call(Operation::Resize, Some(pid), "resize", "").unwrap();
        for (id, text) in [("one", "a\r"), ("two", "b\r"), ("one", "a\r")] {
            call(Operation::Input, Some(pid), id, text).unwrap();
        }
        assert_eq!(&*writer.0.lock().unwrap(), b"a\rb\r");
        assert!(
            !call(Operation::Close, Some(pid), "close", "")
                .unwrap()
                .running
        );
        assert!(
            !call(Operation::Read, Some(pid), "read", "")
                .unwrap()
                .running
        );
        assert!(call(Operation::Input, Some(pid), "stale", "c").is_err());
    }
}
