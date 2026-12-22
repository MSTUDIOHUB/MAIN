use super::*;
use std::sync::mpsc;

fn fixture(
    observer: impl Fn(u32, Instant) -> Probe + Send + 'static,
) -> (Watch, mpsc::Receiver<Update>) {
    let (tx, rx) = mpsc::channel();
    (
        Watch {
            canceled: Arc::new(AtomicBool::new(false)),
            limit: None,
            observer: Box::new(observer),
            publish: Box::new(move |update| tx.send(update).is_ok()),
            cleanup: None,
        },
        rx,
    )
}

#[test]
fn twelve_minute_prompt_does_not_reset_or_consume_the_active_budget() {
    let (watch, rx) = fixture(|_, start| {
        Box::new(move |now| {
            (4..724)
                .contains(&(now - start).as_secs())
                .then_some(Area::Documents)
        })
    });
    let start = Instant::now();
    let mut clock = Clock::start(Some(&watch), start, 1);
    for (time, left) in [
        (1, 19),
        (4, 16),
        (120, 16),
        (723, 16),
        (724, 16),
        (730, 10),
        (740, 0),
    ] {
        assert_eq!(
            clock.remaining(start + Duration::from_secs(time), Duration::from_secs(20)),
            Duration::from_secs(left)
        );
    }
    let updates: Vec<_> = rx.try_iter().collect();
    assert_eq!(updates[0].waiting_for, Some(Area::Documents));
    assert_eq!(updates.last().unwrap().waiting_for, None);
    assert_eq!(updates.last().unwrap().paused_ms, 720_000);
}

#[test]
fn explicit_deadline_wins_and_late_prompts_cannot_resurrect_a_timeout() {
    let start = Instant::now();
    let (mut watch, _rx) = fixture(|_, _| Box::new(|_| Some(Area::Other)));
    watch.limit = Some(start + Duration::from_secs(9));
    let mut clock = Clock::start(Some(&watch), start, 1);
    assert_eq!(
        clock.remaining(start, Duration::from_secs(4)),
        Duration::from_secs(4)
    );
    assert!(clock
        .remaining(start + Duration::from_secs(10), Duration::from_secs(4))
        .is_zero());
    let (watch, rx) = fixture(|_, _| Box::new(|_| Some(Area::Other)));
    let mut clock = Clock::start(Some(&watch), start, 2);
    assert!(clock
        .remaining(start + Duration::from_secs(5), Duration::from_secs(4))
        .is_zero());
    assert!(rx.try_recv().is_err());
}

#[cfg(unix)]
fn shell(command: &str, watch: &Watch) -> Result<crate::TerminalCommandOutput, String> {
    crate::capture_process_output(
        crate::build_workspace_shell_command(command),
        command,
        None,
        Duration::from_millis(240),
        None,
        crate::COMMAND_OUTPUT_LIMIT_BYTES,
        true,
        Some(watch),
    )
}

#[cfg(unix)]
#[test]
fn the_same_shell_finishes_once_after_an_observed_wait() {
    let (watch, rx) = fixture(|_, start| {
        Box::new(move |now| (now - start < Duration::from_millis(400)).then_some(Area::Desktop))
    });
    let dir = tempfile::tempdir().unwrap();
    let output = dir.path().join("count");
    let command = format!(
        "echo started >> '{}'; sleep 0.48; echo finished",
        output.display()
    );
    let result = shell(&command, &watch).unwrap();
    assert!(result.success);
    assert_eq!(result.stdout.trim(), "finished");
    assert_eq!(std::fs::read_to_string(output).unwrap(), "started\n");
    assert_eq!(rx.recv().unwrap().waiting_for, Some(Area::Desktop));
    assert_eq!(rx.recv().unwrap().waiting_for, None);
}

#[cfg(unix)]
#[test]
fn stop_terminates_a_waiting_group_and_rejects_a_queued_command() {
    let (watch, rx) = fixture(|_, _| Box::new(|_| Some(Area::Downloads)));
    let canceled = watch.canceled.clone();
    let task = std::thread::spawn(move || {
        let result = shell("sleep 3; echo late", &watch);
        assert!(matches!(result, Err(e) if e == "COMMAND_CANCELED"));
        let mutex = std::sync::Mutex::new(());
        assert!(crate::command_deadline::lock_until(
            &mutex,
            Instant::now() + Duration::from_secs(1),
            Some(&watch)
        )
        .is_err());
    });
    let update = rx.recv_timeout(Duration::from_secs(1)).unwrap();
    assert_eq!(update.waiting_for, Some(Area::Downloads));
    canceled.store(true, Ordering::Release);
    task.join().unwrap();
}
