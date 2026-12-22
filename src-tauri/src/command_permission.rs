//! Live, per-dispatch observations. There is no command replay or grant API.
use serde::{Deserialize, Serialize};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};
use tauri::{ipc::JavaScriptChannelId, Listener};

#[cfg(target_os = "macos")]
mod macos;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WatchRequest {
    updates: JavaScriptChannelId,
    lifecycle_deadline_unix_ms: Option<u64>,
}

#[derive(Clone, Copy, Serialize, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
enum Area {
    Documents,
    Desktop,
    Downloads,
    Volumes,
    Automation,
    Other,
}

#[derive(Serialize, Clone, Copy, Debug)]
#[serde(rename_all = "camelCase")]
struct Update {
    waiting_for: Option<Area>,
    paused_ms: u64,
}

pub(super) struct Watch {
    canceled: Arc<AtomicBool>,
    limit: Option<Instant>,
    observer: Box<dyn Fn(u32, Instant) -> Probe + Send>,
    publish: Box<dyn Fn(Update) -> bool + Send>,
    cleanup: Option<Box<dyn FnOnce() + Send>>,
}

impl WatchRequest {
    pub(super) fn connect(self, view: tauri::Webview) -> Watch {
        let channel = self.updates.channel_on::<_, Update>(view.clone());
        let flag = Arc::new(AtomicBool::new(false));
        let canceled = flag.clone();
        #[cfg(target_os = "macos")]
        let after = macos::timestamp();
        // The caller can only stop its own in-flight shell. Never accept a pid
        // or a path from a model, the phone, or the notification payload.
        let listener = view.once(format!("runtime-shell-stop-{}", channel.id()), move |_| {
            flag.store(true, Ordering::Release);
        });
        Watch {
            canceled,
            #[cfg(target_os = "macos")]
            observer: Box::new(move |group, started| macos::observer(group, started, after)),
            #[cfg(not(target_os = "macos"))]
            observer: Box::new(|_, _| Box::new(|_| None)),
            limit: self.lifecycle_deadline_unix_ms.and_then(|ms| {
                Instant::now().checked_add(Duration::from_millis(
                    ms.saturating_sub(crate::now_millis()),
                ))
            }),
            publish: Box::new(move |update| channel.send(update).is_ok()),
            cleanup: Some(Box::new(move || view.unlisten(listener))),
        }
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        if let Some(cleanup) = self.cleanup.take() {
            cleanup();
        }
    }
}

impl Watch {
    pub(super) fn canceled(&self) -> bool {
        self.canceled.load(Ordering::Acquire)
    }
}

type Probe = Box<dyn FnMut(Instant) -> Option<Area> + Send>;

/// Exclude only time backed by a live, attributed OS prompt. A caller's
/// absolute deadline still bounds the whole operation, including waits.
pub(super) struct Clock<'a> {
    owner: Option<&'a Watch>,
    probe: Option<Probe>,
    started: Instant,
    waiting: Option<Area>,
    changed: Instant,
    paused: Duration,
    published: Instant,
}

impl<'a> Clock<'a> {
    pub(super) fn start(owner: Option<&'a Watch>, started: Instant, group: u32) -> Self {
        let probe = owner.map(|watch| (watch.observer)(group, started));
        Self {
            owner,
            probe,
            started,
            waiting: None,
            changed: started,
            paused: Duration::ZERO,
            published: started,
        }
    }

    fn paused_at(&self, now: Instant) -> Duration {
        self.paused
            + if self.waiting.is_some() {
                now.saturating_duration_since(self.changed)
            } else {
                Duration::ZERO
            }
    }

    pub(super) fn remaining(&mut self, now: Instant, timeout: Duration) -> Duration {
        let wall = now.saturating_duration_since(self.started);
        let remaining = timeout.saturating_sub(wall.saturating_sub(self.paused_at(now)));
        let Some(owner) = self.owner else {
            return remaining;
        };
        let remaining = owner.limit.map_or(remaining, |end| {
            remaining.min(end.saturating_duration_since(now))
        });
        if remaining.is_zero() {
            return remaining;
        }
        let next = self.probe.as_mut().and_then(|probe| probe(now));
        if next != self.waiting
            || (next.is_some() && now.duration_since(self.published) >= Duration::from_secs(4))
        {
            self.paused = self.paused_at(now);
            self.changed = now;
            self.published = now;
            self.waiting = next;
            let update = Update {
                waiting_for: next,
                paused_ms: self.paused.as_millis() as u64,
            };
            if !(owner.publish)(update) {
                // A lost webview cannot look after a suspended process.
                owner.canceled.store(true, Ordering::Release);
            }
        }
        remaining
    }
}

#[cfg(test)]
mod tests;
