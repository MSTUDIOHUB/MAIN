use super::*;

fn entry(text: &str, stamp: u64, daemon: u32) -> String {
    serde_json::json!({
        "processImagePath":"/System/Library/PrivateFrameworks/TCC.framework/Support/tccd",
        "processID":daemon, "machTimestamp":stamp, "eventMessage":text
    })
    .to_string()
    .replace('/', "\\/")
}

fn events() -> String {
    [
        entry("AUTHREQ_ATTRIBUTION: msgID=50.30, attribution={responsible={TCCDProcess: identifier=com.example, pid=42, auid=501}, accessing={TCCDProcess: identifier=a.out, pid=47, auid=501}, requesting={TCCDProcess: identifier=com.apple.sandboxd, pid=50, auid=0}, },", 20, 11),
        entry("AUTHREQ_PROMPTING: msgID=50.30, service=kTCCServiceSystemPolicyDocumentsFolder, subject=Sub:{com.example}Resp:{TCCDProcess: identifier=com.example, pid=42, auid=501},", 30, 11),
    ].join("\n")
}

#[test]
fn own_prompt_requires_a_paired_current_process_group() {
    let data = events();
    let group = |pid| pid == 47;
    let request = candidate(&data, 42, 10, group).unwrap();
    assert_eq!(request.area, Area::Documents);
    assert_eq!(request.accessor, 47);
    assert_eq!(candidate(&data, 4, 10, group), None);
    assert_eq!(candidate(&data, 42, 10, |_| false), None);
    assert_eq!(candidate(&data, 42, 30, group), None);
    for stale in [
        data.replacen("50.30", "50.301", 1),
        data.replacen("pid=42", "pid=420", 1),
        data.replacen("pid=47", "pid=42", 1),
        data.replace("AUTHREQ_PROMPTING", "AUTHREQ_CTX"),
        data.replace("TCC.framework", "other")
            .replace("tccd", "tool"),
        data.replacen("\"processID\":11", "\"processID\":12", 1),
        data.replace("50.30", "not-a-number"),
        data.replace("pid=47", "<private>"),
        String::new(),
    ] {
        assert_eq!(candidate(&stale, 42, 10, group), None);
    }
}

#[test]
fn only_the_exact_later_response_ends_the_wait_and_neither_response_grants_a_tool() {
    let request = candidate(&events(), 42, 10, |_| true).unwrap();
    let result = "AUTHREQ_RESULT: msgID=50.30, authValue=2, authReason=2, error=(null)";
    assert!(resolved(&entry(result, 31, 11), request));
    assert!(resolved(
        &entry(&result.replace("authValue=2", "authValue=0"), 31, 11),
        request
    ));
    assert!(!resolved(&entry(result, 31, 12), request));
    assert!(!resolved(&entry(result, 29, 11), request));
    assert!(!resolved(
        &entry(&result.replace("50.30", "50.304"), 31, 11),
        request
    ));
    assert!(!resolved("truncated", request));
}

#[test]
fn a_late_observation_cannot_reopen_a_disconnected_or_finished_prompt() {
    let start = Instant::now();
    let request = candidate(&events(), 42, 10, |_| true).unwrap();
    let mut state = PromptState {
        after: 10,
        pending: None,
        last_success: start,
    };
    let event = || Some(Observation::Pending(request));
    state.advance(start, event(), |_| true);
    state.advance(start + Duration::from_secs(10), None, |_| true);
    assert_eq!(state.pending, Some(request));
    let gap = start + Duration::from_secs(16);
    state.advance(gap, event(), |_| true);
    assert_eq!(state.pending, None);
    let second = Request {
        stamp: request.stamp + 10,
        sequence: request.sequence + 1,
        ..request
    };
    state.advance(gap, Some(Observation::Pending(second)), |_| true);
    assert_eq!(state.pending, Some(second));
    state.advance(gap, None, |_| false);
    state.advance(gap, Some(Observation::Pending(second)), |_| true);
    assert!(state.pending.is_none());
}
