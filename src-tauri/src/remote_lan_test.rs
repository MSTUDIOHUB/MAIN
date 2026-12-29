use super::*;

struct TestHost(mpsc::UnboundedSender<(String, Value)>);
impl PhoneHost for TestHost {
    fn save_state(&self, _: &PersistedRemoteState) -> Result<(), String> {
        Ok(())
    }
    fn save_keys(&self, _: &RemoteSecrets) -> Result<(), String> {
        Ok(())
    }
    fn audit(&self, _: RemoteAuditEntry) {}
    fn publish(&self, _: &InnerState) {}
    fn presence(&self, _: &InnerState) {}
    fn command(&self, id: &str, payload: Value) {
        self.0.send((id.to_owned(), payload)).unwrap();
    }
}

fn test_state() -> Arc<Mutex<InnerState>> {
    let mut inner = InnerState::default();
    inner.persisted.keep_awake = false;
    inner.persisted.room_id = "rm_lan_test".to_owned();
    inner.persisted.relay_url = "https://saved.example".into();
    Arc::new(Mutex::new(inner))
}

#[tokio::test]
async fn lan_stop_closes_listener_and_invalidates_pairing_without_replacing_cloud() {
    let temp = tempfile::tempdir().unwrap();
    let state = test_state();
    let server = lan_server::bind_loopback(temp.path()).unwrap();
    let origin = server.origin.clone();
    let (commands, _) = mpsc::unbounded_channel();
    let task = tokio::spawn(start(
        &mut state.lock().unwrap(),
        state.clone(),
        TestHost(commands),
        server,
    ));
    let link = prepare_pairing(&mut state.lock().unwrap()).unwrap();
    assert!(link
        .pairing_url
        .starts_with(&format!("{origin}/#r=rm_lan_test&")));
    await_registration(link.receipt).await.unwrap();
    let receipt = {
        let mut inner = state.lock().unwrap();
        let view = RemoteControlManager::build_view(&inner);
        assert!(view.enabled && view.pairing_registered && view.lan.is_some());
        assert!(!inner.persisted.enabled);
        stop(&mut inner).unwrap()
    };
    timeout(Duration::from_secs(3), receipt)
        .await
        .unwrap()
        .unwrap();
    task.await.unwrap();
    assert!(TcpStream::connect(origin.trim_start_matches("https://"))
        .await
        .is_err());
    let inner = state.lock().unwrap();
    let view = RemoteControlManager::build_view(&inner);
    assert!(!view.enabled && !view.pairing_registered && view.lan.is_none());
    assert_eq!(view.relay_url, "https://saved.example");
}

#[tokio::test]
#[ignore = "requires npm run build:lan and Playwright Chromium"]
async fn lan_browser_roundtrip() {
    let temp = tempfile::tempdir().unwrap();
    let server = lan_server::bind_loopback(temp.path()).unwrap();
    let fingerprint = server.fingerprint.clone();
    assert!(lan_asset("/").is_some(), "run npm run build:lan first");
    let state = test_state();
    let (commands, mut events) = mpsc::unbounded_channel();
    let task = tokio::spawn(start(
        &mut state.lock().unwrap(),
        state.clone(),
        TestHost(commands),
        server,
    ));
    let link = prepare_pairing(&mut state.lock().unwrap()).unwrap();
    await_registration(link.receipt).await.unwrap();
    let mut browser = tokio::process::Command::new("node")
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .arg("../remote-web/tests/lan-browser.mjs")
        .env("MAIN_TEST_LAN_LINK", link.pairing_url)
        .env("MAIN_TEST_LAN_CERT", temp.path().join("lan-127.0.0.1.pem"))
        .env("MAIN_TEST_LAN_FINGERPRINT", fingerprint)
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut snapshots = 0;
    let mut revoked = false;
    let status = timeout(Duration::from_secs(45),async {
        loop {
            tokio::select! {
                status = browser.wait() => break status.unwrap(),
                Some((phone,payload)) = events.recv() => {
                    let mut inner = state.lock().unwrap();
                    assert!(inner.accepts_phone(&phone));
                    assert_eq!(inner.persisted.paired_phones.len(),1);
                    assert!(inner.persisted.paired_phones[0].lan_direct);
                    assert_eq!(inner.online_phone_ids.len(),1);
                    match payload["type"].as_str().unwrap() {
                        "request_snapshot" => {
                            snapshots += 1;
                            let snapshot = json!({"type":"snapshot","protocolVersion":1,"seq":snapshots,
                                "workspace":{"path":"/demo","name":"LAN-DEMO","available":true},
                                "workspaces":[],"models":[],"sessionTarget":null,"stopTarget":null,"sessions":[],
                                "activeSessionId":null,"activeSessionKey":null,"agentStatus":"idle","isGenerating":false,
                                "canGuide":false,"guidanceTarget":null,"activeActionRequest":null,
                                "blocks":[{"id":1,"type":"agent","visibility":"assistant_final",
                                    "content":"```present_visual\n<button id=\"go\">Test</button><output id=\"total\">1</output><script>document.getElementById('go').addEventListener('click',()=>{document.getElementById('total').textContent='2'})</script>\n```"}],
                                "planArtifacts":[],"reasoningVisible":false,"pendingWarning":null,"language":"zh"});
                            assert_eq!(send_phone_payload(&mut inner,snapshot,Some(phone)).unwrap(),1);
                        }
                        "create_session" => {
                            assert_eq!(payload["workspaceKey"],"/demo");
                            inner.revoke_local(&phone, |_| Ok(())).unwrap();
                            assert!(!inner.accepts_phone(&phone));
                            assert!(inner.persisted.paired_phones[0].revocation_confirmed);
                            revoked = true;
                        }
                        command => panic!("unexpected phone command {command}"),
                    }
                }
            }
        }
    }).await.unwrap();
    stop(&mut state.lock().unwrap());
    task.await.unwrap();
    assert!(status.success());
    assert!(snapshots >= 3 && revoked);
}

#[test]
fn lan_router_authenticates_reconnects_and_rejects_foreign_frames() {
    let state = test_state();
    let room = "rm_lan_test";
    {
        let mut inner = state.lock().unwrap();
        let origin = "https://192.168.1.9:17321";
        inner.lan = Some(LanView {
            origin: origin.into(),
            fingerprint: String::new(),
        });
        inner.persisted.paired_phones.push(PairedPhoneMeta {
            phone_id: "device".into(),
            name: "test".into(),
            platform: "test".into(),
            paired_at: 0,
            last_seen_at: None,
            revoked: false,
            revocation_confirmed: false,
            relay_url: origin.into(),
            lan_direct: true,
        });
        inner
            .secrets
            .phone_keys
            .insert("device".into(), "test".into());
        inner
            .secrets
            .phone_auth_tokens
            .insert("device".into(), "token".into());
    }
    let (commands, mut events) = mpsc::unbounded_channel();
    let host = TestHost(commands);
    let mut router = Router {
        host: &host,
        state: &state,
        generation: 0,
        peers: HashMap::new(),
    };
    let hello = json!({"type":"phone_hello","protocolVersion":1,"phoneId":"device","roomId":room,"phoneAuthToken":"token"});
    for (key, value) in [
        ("phoneAuthToken", json!("wrong")),
        ("roomId", json!("other")),
        ("protocolVersion", json!(2)),
        ("type", json!("pair_approve")),
        ("type", json!("revoke_phone")),
    ] {
        let mut invalid = hello.clone();
        invalid[key] = value;
        let (peer, mut rx, _) = Peer::new();
        router.peers.insert(1, peer);
        router.phone_frame(1, &invalid, room);
        assert!(router.peers.is_empty());
        assert!(rx.try_recv().is_err());
        assert!(state.lock().unwrap().online_phone_ids.is_empty());
    }
    let (peer, mut rx, mut finished) = Peer::new();
    router.peers.insert(1, peer);
    router.phone_frame(1, &hello, room);
    assert!(rx
        .try_recv()
        .unwrap()
        .to_text()
        .unwrap()
        .contains("hello_ok"));
    assert_eq!(router.online("device"), Some(1));
    // A full data queue must not prevent takeover or route the old peer's
    // messages into the replacement connection.
    while router.peers[&1]
        .tx
        .try_send(Message::Text("queued".into()))
        .is_ok()
    {}
    let (next, _rx, mut stopped) = Peer::new();
    router.peers.insert(2, next);
    router.phone_frame(2, &hello, room);
    assert_eq!(finished.try_recv().unwrap(), Some(close(4001)));
    router.phone_frame(1, &hello, room);
    assert_eq!(router.online("device"), Some(2));
    router.phone_frame(2,&json!({"type":"cipher","v":1,"roomId":room,"phoneId":"other","fromRole":"phone","dir":"c2d"}),room);
    assert_eq!(stopped.try_recv().unwrap(), None);
    assert!(router.peers.is_empty());
    assert!(state.lock().unwrap().online_phone_ids.is_empty());
    assert!(events.try_recv().is_err());
}
