//! Best effort on systems that expose attributable TCC events. Never query
//! TCC.db, request privileges, or treat a slow command as a permission dialog.
use super::{Area, Probe};
use serde::Deserialize;
use std::process::Command;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

extern "C" {
    fn getpgid(pid: i32) -> i32;
    fn mach_absolute_time() -> u64;
}

pub(super) fn timestamp() -> u64 {
    unsafe { mach_absolute_time() }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    #[serde(rename = "processID")]
    daemon: u32,
    #[serde(rename = "machTimestamp")]
    stamp: u64,
    process_image_path: String,
    event_message: String,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Request {
    daemon: u32,
    sender: u32,
    sequence: u64,
    accessor: i32,
    area: Area,
    stamp: u64,
}

fn message_id(value: &str) -> Option<(u32, u64)> {
    let (pid, seq) = value.split_once(", ")?.0.split_once('.')?;
    Some((pid.parse().ok()?, seq.parse().ok()?))
}

fn pid(value: &str) -> Option<i32> {
    value
        .split_once(", pid=")?
        .1
        .split_once(',')?
        .0
        .parse()
        .ok()
}

fn area(service: &str) -> Option<Area> {
    Some(match service.strip_prefix("kTCCService")? {
        "SystemPolicyDocumentsFolder" => Area::Documents,
        "SystemPolicyDesktopFolder" => Area::Desktop,
        "SystemPolicyDownloadsFolder" => Area::Downloads,
        "SystemPolicyNetworkVolumes" | "SystemPolicyRemovableVolumes" => Area::Volumes,
        "AppleEvents" => Area::Automation,
        _ => Area::Other,
    })
}

fn entries(data: &str, after: u64) -> impl Iterator<Item = Entry> + '_ {
    data.lines()
        .filter_map(|line| serde_json::from_str::<Entry>(line).ok())
        .filter(move |e| {
            e.stamp > after
                && e.process_image_path.starts_with("/System/Library/")
                && e.process_image_path.ends_with("/tccd")
        })
}

// The app owns many sessions. A prompt identifying only MAIN is insufficient.
// Pair the daemon/request IDs and check the live accessor's process group.
fn candidate(data: &str, host: i32, after: u64, belongs: impl Fn(i32) -> bool) -> Option<Request> {
    let mut attributions = std::collections::HashMap::new();
    for entry in entries(data, after) {
        let text = &entry.event_message;
        if let Some(value) = text.strip_prefix("AUTHREQ_ATTRIBUTION: msgID=") {
            let Some(id) = message_id(value) else {
                continue;
            };
            let Some((_, responsible)) = value.split_once("responsible={") else {
                continue;
            };
            let Some((owner, accessing)) = responsible.split_once("}, accessing={") else {
                continue;
            };
            let Some(accessor) = accessing
                .split_once('}')
                .and_then(|(record, _)| pid(record))
            else {
                continue;
            };
            if pid(owner) == Some(host) && accessor > 0 && accessor != host && belongs(accessor) {
                attributions.insert((entry.daemon, id), accessor);
            }
        } else if let Some(value) = text.strip_prefix("AUTHREQ_PROMPTING: msgID=") {
            let Some(id) = message_id(value) else {
                continue;
            };
            let Some(&accessor) = attributions.get(&(entry.daemon, id)) else {
                continue;
            };
            let Some((_, subject)) = value.split_once("Resp:{") else {
                continue;
            };
            if pid(subject) != Some(host) {
                continue;
            }
            let Some(service) = value
                .split_once(", service=")
                .and_then(|(_, rest)| rest.split_once(','))
            else {
                continue;
            };
            let Some(area) = area(service.0) else {
                continue;
            };
            return Some(Request {
                daemon: entry.daemon,
                sender: id.0,
                sequence: id.1,
                accessor,
                area,
                stamp: entry.stamp,
            });
        }
    }
    None
}

fn resolved(data: &str, request: Request) -> bool {
    entries(data, request.stamp).any(|e| {
        e.daemon == request.daemon
            && e.event_message
                .strip_prefix("AUTHREQ_RESULT: msgID=")
                .and_then(message_id)
                == Some((request.sender, request.sequence))
    })
}

// Only numeric, locally derived identities enter a predicate. Output is
// bounded, discarded in this worker and never sent to the webview or model.
fn query(filter: &str) -> Option<String> {
    let mut process = Command::new("/usr/bin/log");
    process.env_clear().args([
        "show",
        "--style",
        "ndjson",
        "--last",
        "30s",
        "--predicate",
        &format!(r#"process == "tccd" AND subsystem == "com.apple.TCC" AND ({filter})"#),
    ]);
    crate::isolate_process_group(&mut process);
    let output = crate::capture_command_output_with_limit(
        process,
        "permission observation",
        None,
        Duration::from_secs(4),
        None,
        256 * 1024,
    )
    .ok()?;
    if output.success && !output.stdout_truncated {
        Some(output.stdout)
    } else {
        None
    }
}

fn in_group(pid: i32, group: u32) -> bool {
    pid > 0 && unsafe { getpgid(pid) } == group as i32
}

enum Observation {
    Pending(Request),
    Closed(Request),
    None,
}

fn check(group: u32, after: u64, pending: Option<Request>) -> Option<Observation> {
    let request = if let Some(request) = pending {
        request
    } else {
        let host = std::process::id() as i32;
        let rows = query(&format!(
            r#"eventMessage CONTAINS "pid={host}," AND
            (eventMessage BEGINSWITH "AUTHREQ_ATTRIBUTION:" OR eventMessage BEGINSWITH "AUTHREQ_PROMPTING:")"#
        ))?;
        let Some(request) = candidate(&rows, host, after, |pid| in_group(pid, group)) else {
            return Some(Observation::None);
        };
        request
    };
    // The user may already have replied by the time we notice a slow shell.
    let rows = query(&format!(
        r#"processID == {} AND eventMessage BEGINSWITH "AUTHREQ_RESULT: msgID={}.{},""#,
        request.daemon, request.sender, request.sequence
    ))?;
    Some(
        if resolved(&rows, request) || !in_group(request.accessor, group) {
            Observation::Closed(request)
        } else {
            Observation::Pending(request)
        },
    )
}

struct PromptState {
    after: u64,
    pending: Option<Request>,
    last_success: Instant,
}

impl PromptState {
    fn advance(
        &mut self,
        now: Instant,
        observation: Option<Observation>,
        belongs: impl Fn(i32) -> bool,
    ) {
        // A gap could hide the response outside the query window. Retire a
        // stale request before consuming any late result for the same ID.
        if let Some(active) = self.pending {
            if now.duration_since(self.last_success) >= Duration::from_secs(15)
                || !belongs(active.accessor)
            {
                self.after = active.stamp;
                self.pending = None;
            }
        }
        match observation {
            Some(Observation::Pending(request))
                if request.stamp > self.after && belongs(request.accessor) =>
            {
                self.pending = Some(request);
                self.last_success = now;
            }
            Some(Observation::Closed(request)) => {
                self.after = self.after.max(request.stamp);
                self.pending = None;
            }
            Some(Observation::None) => self.pending = None,
            _ => {}
        }
    }
}

pub(super) fn observer(group: u32, started: Instant, after: u64) -> Probe {
    // Fast tools never run an observer. A single bounded query can be in
    // flight. Stop and command completion never wait for a log query.
    let mut next = started + Duration::from_secs(3);
    let mut worker: Option<JoinHandle<Option<Observation>>> = None;
    let mut state = PromptState {
        after,
        pending: None,
        last_success: started,
    };
    Box::new(move |now| {
        let ready = worker.as_ref().is_some_and(JoinHandle::is_finished);
        let observation = if ready {
            worker.take().and_then(|task| task.join().ok()).flatten()
        } else {
            None
        };
        state.advance(now, observation, |pid| in_group(pid, group));
        if ready {
            next = now + Duration::from_secs(if state.pending.is_some() { 2 } else { 8 });
        }
        if now >= next && worker.is_none() {
            let (after, pending) = (state.after, state.pending);
            worker = thread::Builder::new()
                .name("permission-check".into())
                .spawn(move || check(group, after, pending))
                .ok();
            next = now + Duration::from_secs(8);
        }
        state.pending.map(|request| request.area)
    })
}

#[cfg(test)]
mod tests;
