//! The test owns its process tree. Shell success does not imply that its
//! descendants exited, released their output handles, or stopped writing.
use super::{io_error, storage::Scratch};
use crate::{trusted_execution, TerminalCommandOutput, COMMAND_OUTPUT_LIMIT_BYTES};
use std::{
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use tokio::time::timeout;

pub(super) const POLL_INTERVAL: Duration = Duration::from_millis(10);

pub(super) fn capture(
    mut process: Command,
    scratch: &Scratch,
    command: &str,
    limit: Duration,
    canceled: &AtomicBool,
) -> Result<TerminalCommandOutput, String> {
    if canceled.load(Ordering::Acquire) {
        return Err("COMMAND_CANCELED".into());
    }
    #[cfg(unix)]
    scratch.inherit_activity(&mut process).map_err(io_error)?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = scratch;
        // No child may execute before it is part of our kill-on-close job.
        process.creation_flags(windows_sys::Win32::System::Threading::CREATE_SUSPENDED);
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(io_error)?;
    runtime.block_on(async move {
        let start = Instant::now();
        let mut child = tokio::process::Command::from(process)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(io_error)?;
        #[cfg(windows)]
        let job = windows_job(&child).map_err(io_error)?;
        let group = child.id();
        let stdout = tokio::spawn(trusted_execution::capture_bounded_output(
            child.stdout.take().ok_or("ISOLATED_TEST_NO_STDOUT")?,
            COMMAND_OUTPUT_LIMIT_BYTES,
            "stdout",
        ));
        let stderr = tokio::spawn(trusted_execution::capture_bounded_output(
            child.stderr.take().ok_or("ISOLATED_TEST_NO_STDERR")?,
            COMMAND_OUTPUT_LIMIT_BYTES,
            "stderr",
        ));
        let (status, canceled, timed_out) = loop {
            if canceled.load(Ordering::Acquire) {
                break (None, true, false);
            }
            let remaining = limit.saturating_sub(start.elapsed());
            if remaining.is_zero() {
                break (None, false, true);
            }
            if let Ok(status) = timeout(remaining.min(POLL_INTERVAL), child.wait()).await {
                break (Some(status), false, false);
            }
        };
        // Always close the entire tree *before* draining the pipes. Waiting
        // synchronously for EOF can otherwise bypass both timeout and cancel.
        trusted_execution::terminate_process_group(group);
        #[cfg(windows)]
        drop(job);
        let status = match status {
            Some(status) => status,
            None => {
                let _ = child.start_kill();
                timeout(trusted_execution::PIPE_DRAIN_TIMEOUT, child.wait())
                    .await
                    .map_err(|_| "ISOLATED_TEST_CHILD_NOT_REAPED")?
            }
        }
        .map_err(io_error)?;
        let ((stdout, stdout_truncated), (stderr, stderr_truncated)) =
            trusted_execution::finish_bounded_captures(stdout, stderr, None)
                .await
                .map_err(|e| e.to_string())?;
        if canceled {
            return Err("COMMAND_CANCELED".into());
        }
        Ok(TerminalCommandOutput {
            command: command.into(),
            stdout,
            stderr,
            exit_code: status.code().unwrap_or(if timed_out { -1 } else { 1 }),
            timed_out,
            duration_ms: start.elapsed().as_millis(),
            success: status.success() && !timed_out,
            stdout_truncated,
            stderr_truncated,
            unity_test_reports: None,
        })
    })
}

#[cfg(windows)]
fn windows_job(
    child: &tokio::process::Child,
) -> std::io::Result<std::os::windows::io::OwnedHandle> {
    use std::{
        io,
        mem::size_of,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        ptr::null,
    };
    use windows_sys::Win32::{
        Foundation::{HANDLE, INVALID_HANDLE_VALUE},
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD,
                THREADENTRY32,
            },
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
                SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            },
            Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME},
        },
    };
    fn owned(handle: HANDLE) -> io::Result<OwnedHandle> {
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        // All callers pass a fresh handle from a create/open API.
        Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
    }
    let pid = child
        .id()
        .ok_or_else(|| io::Error::other("test process exited"))?;
    let handle = child
        .raw_handle()
        .ok_or_else(|| io::Error::other("missing process handle"))?;
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // Keep an owned, non-inheritable job handle in MAIN. Closing it also
    // handles abnormal desktop exit while a test is still running.
    unsafe {
        let job = owned(CreateJobObjectW(null(), null()))?;
        if SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
            || AssignProcessToJobObject(job.as_raw_handle(), handle) == 0
        {
            return Err(io::Error::last_os_error());
        }
        // std::process exposes only the process handle, so find the single
        // primary thread of this still-suspended child.
        let snapshot = owned(CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0))?;
        let mut thread = THREADENTRY32 {
            dwSize: size_of::<THREADENTRY32>() as u32,
            ..Default::default()
        };
        let mut has_thread = Thread32First(snapshot.as_raw_handle(), &mut thread);
        while has_thread != 0 {
            if thread.th32OwnerProcessID == pid {
                let thread = owned(OpenThread(THREAD_SUSPEND_RESUME, 0, thread.th32ThreadID))?;
                if ResumeThread(thread.as_raw_handle()) == u32::MAX {
                    return Err(io::Error::last_os_error());
                }
                return Ok(job);
            }
            has_thread = Thread32Next(snapshot.as_raw_handle(), &mut thread);
        }
        Err(io::Error::other("cannot resume isolated test process"))
    }
}
