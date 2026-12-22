//! One budget covers the worker queue, the workspace lock and the process.
//! Convert the runtime's absolute deadline to a monotonic clock at IPC entry.
use std::sync::{Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

const NOT_STARTED: &str = "RUN_COMMAND_NOT_STARTED: command expired before launch";

pub(super) fn from_request(timeout_ms: Option<u64>, deadline_unix_ms: Option<u64>) -> Instant {
    let now = Instant::now();
    let requested = timeout_ms.unwrap_or(60_000).clamp(100, 600_000);
    let budget = deadline_unix_ms.map_or(requested, |deadline| {
        let remaining = deadline.saturating_sub(crate::now_millis());
        // Leave time to terminate the process group, drain and return the
        // real timeout receipt before the outer runtime gives up waiting.
        requested.min(remaining - (remaining / 4).min(1_000))
    });
    now + Duration::from_millis(budget)
}

pub(super) fn remaining(deadline: Instant) -> Result<Duration, String> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|duration| !duration.is_zero())
        .ok_or_else(|| NOT_STARTED.to_owned())
}

pub(super) fn lock_until<'a>(
    lock: &'a Mutex<()>,
    deadline: Instant,
    watch: Option<&crate::command_permission::Watch>,
) -> Result<MutexGuard<'a, ()>, String> {
    loop {
        if watch.is_some_and(crate::command_permission::Watch::canceled) {
            return Err("COMMAND_CANCELED".into());
        }
        let left = remaining(deadline)?;
        match lock.try_lock() {
            Ok(guard) => return Ok(guard),
            Err(TryLockError::WouldBlock) => {
                std::thread::sleep(left.min(Duration::from_millis(10)))
            }
            Err(TryLockError::Poisoned(_)) => {
                return Err(
                    "RUN_COMMAND_LOCK_POISONED: workspace command lock is unavailable".into(),
                );
            }
        }
    }
}

pub(super) fn wait_for_io(timeout: Duration, drained: impl Fn() -> bool) -> bool {
    let start = Instant::now();
    while !drained() {
        let left = timeout.saturating_sub(start.elapsed());
        if left.is_zero() {
            return false;
        }
        std::thread::sleep(left.min(Duration::from_millis(2)));
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use crate::{
        build_workspace_shell_command, capture_process_output, COMMAND_OUTPUT_LIMIT_BYTES,
    };

    #[test]
    fn the_outer_deadline_caps_long_requests_but_never_extends_short_ones() {
        let start = Instant::now();
        let outer = crate::now_millis() + 120_000;
        let long = from_request(Some(600_000), Some(outer));
        assert!((118..=119).contains(&long.duration_since(start).as_secs()));
        assert!(
            remaining(from_request(Some(20_000), Some(outer))).unwrap() <= Duration::from_secs(20)
        );
        assert!(remaining(from_request(None, Some(1))).is_err());
        assert!(remaining(from_request(None, None)).unwrap() <= Duration::from_secs(60));
    }

    #[test]
    fn an_expired_waiter_never_starts_after_the_lock_becomes_available() {
        let mutex = Mutex::new(());
        let guard = mutex.lock().unwrap();
        let expired = Instant::now() + Duration::from_millis(35);
        assert_eq!(lock_until(&mutex, expired, None).unwrap_err(), NOT_STARTED);
        drop(guard);
        assert_eq!(lock_until(&mutex, expired, None).unwrap_err(), NOT_STARTED);
        let fresh = from_request(Some(1000), None);
        let _guard = lock_until(&mutex, fresh, None).unwrap();
    }

    #[cfg(unix)]
    fn check_bounded_io(command: &str, input: Option<String>) {
        let start = Instant::now();
        let output = capture_process_output(
            build_workspace_shell_command(command),
            command,
            input,
            Duration::from_millis(120),
            None,
            COMMAND_OUTPUT_LIMIT_BYTES,
            true,
            None,
        )
        .unwrap();
        assert!(
            start.elapsed() < Duration::from_secs(1),
            "{:?}",
            start.elapsed()
        );
        assert!(output.timed_out && !output.success);
    }

    #[cfg(unix)]
    #[test]
    fn a_long_native_request_releases_the_lock_for_the_next_shell() {
        let mutex = Mutex::new(());
        let run = |command: &str, deadline: Instant| {
            let _guard = lock_until(&mutex, deadline, None)?;
            capture_process_output(
                build_workspace_shell_command(command),
                command,
                None,
                remaining(deadline)?,
                None,
                COMMAND_OUTPUT_LIMIT_BYTES,
                true,
                None,
            )
        };
        let start = Instant::now();
        let cutoff = crate::now_millis() + 1_800;
        let first = run("sleep 3", from_request(Some(600_000), Some(cutoff))).unwrap();
        assert!(first.timed_out && !first.success);
        let second = run("echo ok", from_request(Some(20_000), None)).unwrap();
        assert!(second.success);
        assert_eq!(second.stdout.trim(), "ok");
        assert!(start.elapsed() < Duration::from_millis(2_500));
    }

    #[cfg(unix)]
    #[test]
    fn a_child_holding_the_output_pipe_cannot_bypass_the_deadline() {
        check_bounded_io("sleep 1.8 & exit 0", None);
    }

    #[cfg(unix)]
    #[test]
    fn an_unread_stdin_cannot_bypass_the_deadline() {
        check_bounded_io(
            "sleep 1.8 && cat >/dev/null",
            Some("x".repeat(2 * 1024 * 1024)),
        );
    }
}
