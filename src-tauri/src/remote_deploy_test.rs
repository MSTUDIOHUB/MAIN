use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const ORIGIN: &str = "https://main.alice.workers.dev";
const ACCOUNT: &str = "1234567890abcdef1234567890abcdef";
const WORKER: &str = "1234567890abcdef1234567890abcdec";
const VERSION: &str = "12345678-1234-1234-1234-1234567890ab";
const TOKEN: &str = "fixture-token-only";

fn ok(result: Value) -> (u16, Value) {
    (200, json!({"success":true,"result":result}))
}

fn account() -> (u16, Value) {
    ok(json!([{"id":ACCOUNT}]))
}

fn domain() -> (u16, Value) {
    ok(json!({"subdomain":"alice"}))
}

fn worker() -> (u16, Value) {
    ok(
        json!({"id":WORKER,"name":"main","tags":["app-ticket"],"subdomain":{"enabled":true,"url":ORIGIN}}),
    )
}

#[derive(Default)]
struct Record {
    requests: Vec<String>,
    saved: Option<(Pending, String)>,
    stages: Vec<&'static str>,
}

async fn exercise(
    replies: Vec<(u16, Value)>,
    resume: bool,
    can_save: bool,
) -> (ResultCode<()>, Record) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let api = Cloudflare::new(&base, Zeroizing::new(TOKEN.to_owned())).unwrap();
    let bundle: Bundle = serde_json::from_value(json!({
        "worker":"export default {}",
        "assets":{
            "/index.html":{"hash":"aa","content":"PGgxPg==","mime":"text/html","size":4},
            "/sw.js":{"hash":"bb","content":"eA==","mime":"text/javascript","size":1}
        }
    }))
    .unwrap();
    let saved = std::sync::Mutex::new(None);
    let stages = std::sync::Mutex::new(Vec::new());
    let requests = std::sync::Mutex::new(Vec::new());
    let target = target(ORIGIN).unwrap();
    let retry = resume.then(|| {
        (
            Pending {
                id: WORKER.to_owned(),
                tag: "app-ticket".into(),
            },
            Zeroizing::new("invite".into()),
        )
    });
    let provision = api.provision(
        &target,
        &bundle,
        retry,
        |ticket, invite| {
            if !can_save {
                return Err("deploy_storage");
            }
            *saved.lock().unwrap() = Some((ticket.clone(), invite.to_owned()));
            Ok(())
        },
        |stage| stages.lock().unwrap().push(stage),
    );
    let server = async {
        for (status, value) in replies {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut bytes = Vec::new();
            loop {
                let mut chunk = [0u8; 8192];
                let len = stream.read(&mut chunk).await.unwrap();
                assert!(len > 0);
                bytes.extend_from_slice(&chunk[..len]);
                let Some(end) = bytes.windows(4).position(|b| b == b"\r\n\r\n") else {
                    continue;
                };
                let header = String::from_utf8_lossy(&bytes[..end]).to_lowercase();
                let length = header
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length: "))
                    .map(|s| s.parse::<usize>().unwrap())
                    .unwrap_or_default();
                if bytes.len() >= end + 4 + length {
                    break;
                }
            }
            requests
                .lock()
                .unwrap()
                .push(String::from_utf8(bytes).unwrap());
            let body = value.to_string();
            let reply = format!("HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\nLocation: {base}/never-follow\r\n\r\n{body}", body.len());
            stream.write_all(reply.as_bytes()).await.unwrap();
        }
        drop(listener);
    };
    let (result, _) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(provision, server)
    })
    .await
    .unwrap();
    (
        result,
        Record {
            requests: requests.into_inner().unwrap(),
            saved: saved.into_inner().unwrap(),
            stages: stages.into_inner().unwrap(),
        },
    )
}

#[test]
fn accepts_only_canonical_workers_dev_origins() {
    let valid = target(ORIGIN).unwrap();
    assert_eq!(valid.name, "main");
    assert_eq!(valid.subdomain, "alice");
    for bad in [
        "http://main.alice.workers.dev",
        "https://alice.workers.dev",
        "https://main.alice.workers.dev.bad",
        "https://x@main.alice.workers.dev",
        "https://-main.alice.workers.dev",
        "https://main.alice.workers.dev/",
        "https://main.alice.workers.dev?token",
        "https://main.alice.workers.dev:444",
        "https://main.alice.workers.dev#key",
        "https://a/b.alice.workers.dev",
    ] {
        assert!(target(bad).is_err());
    }
}

#[tokio::test]
async fn publishes_one_private_sqlite_worker_with_scoped_upload_tokens() {
    let (result, record) = exercise(
        vec![
            account(),
            domain(),
            worker(),
            ok(json!({"jwt":"asset-ticket","buckets":[["aa"], ["bb"]]})),
            (202, json!({"success":true,"result":{}})),
            (
                201,
                json!({"success":true,"result":{"jwt":"completion-ticket"}}),
            ),
            ok(json!({"id":VERSION})),
            ok(json!({"id":VERSION})),
        ],
        false,
        true,
    )
    .await;
    result.unwrap();
    assert_eq!(
        record.stages,
        ["account", "worker", "assets", "version", "publish"]
    );
    let requests = record.requests;
    let (ticket, invite) = record.saved.unwrap();
    assert_eq!(ticket.id, WORKER);
    assert!(invite.len() >= 40);
    let base = format!("/accounts/{ACCOUNT}/workers");
    let script = format!("{base}/scripts/main");
    for (idx, route) in [
        "GET /accounts?per_page=2".to_owned(),
        format!("GET {base}/subdomain"),
        format!("POST {base}/workers"),
        format!("POST {script}/assets-upload-session"),
        format!("POST {base}/assets/upload?base64=true"),
        format!("POST {base}/assets/upload?base64=true"),
        format!("POST {base}/workers/{WORKER}/versions"),
        format!("POST {script}/deployments"),
    ]
    .iter()
    .enumerate()
    {
        let request = &requests[idx];
        assert!(request.starts_with(&format!("{route} HTTP/1.1")));
        assert_eq!(request.contains(&invite), idx == 6);
        if idx == 4 || idx == 5 {
            assert!(!request.contains(TOKEN));
            assert!(request.contains("Bearer asset-ticket"));
            assert!(request.contains("multipart/form-data"));
        } else {
            assert!(request.contains(&format!("Bearer {TOKEN}")));
            assert!(!request.contains("asset-ticket"));
        }
    }
    let body = |idx: usize| -> Value {
        serde_json::from_str(requests[idx].split_once("\r\n\r\n").unwrap().1).unwrap()
    };
    assert_eq!(
        body(2)["subdomain"],
        json!({"enabled":true,"previews_enabled":false})
    );
    assert_eq!(body(2)["tags"][0], ticket.tag);
    assert_eq!(
        body(3)["manifest"]["/index.html"],
        json!({"hash":"aa","size":4})
    );
    assert!(requests[4].contains("name=\"aa\"") && requests[4].contains("PGgxPg=="));
    assert!(requests[5].contains("name=\"bb\"") && requests[5].contains("text/javascript"));
    let version = body(6);
    assert_eq!(version["annotations"]["workers/tag"], ticket.tag);
    assert_eq!(version["assets"]["jwt"], "completion-ticket");
    assert_eq!(
        version["assets"]["config"]["run_worker_first"],
        json!(["/ws", "/health", "/api/*"])
    );
    assert_eq!(
        version["modules"][0]["content_base64"],
        STANDARD.encode("export default {}")
    );
    assert_eq!(
        version["migrations"]["new_sqlite_classes"],
        json!(["RemoteRoom"])
    );
    assert_eq!(
        version["bindings"][2],
        json!({"name":"RELAY_INVITE_CODES","type":"secret_text","text":invite})
    );
    assert_eq!(version["bindings"][3]["text"], "false");
    assert_eq!(
        body(7)["versions"],
        json!([{"version_id":VERSION,"percentage":100}])
    );
}

#[tokio::test]
async fn refuses_ambiguous_accounts_wrong_domains_existing_workers_and_unsafe_replies() {
    for (expected, responses) in [
        (
            "deploy_scope",
            vec![ok(json!([{"id":ACCOUNT},{"id":ACCOUNT}]))],
        ),
        (
            "deploy_domain",
            vec![account(), ok(json!({"subdomain":"bob"}))],
        ),
        (
            "deploy_token",
            vec![(403, json!({"errors":[{"message":TOKEN}]}))],
        ),
        ("deploy_network", vec![(302, json!({"redirect":TOKEN}))]),
        (
            "deploy_conflict",
            vec![
                account(),
                domain(),
                (409, json!({"errors":[{"message":TOKEN}]})),
            ],
        ),
        (
            "deploy_create",
            vec![
                account(),
                domain(),
                (200, json!({"success":false,"result":{},"message":TOKEN})),
            ],
        ),
        ("deploy_response", vec![ok(json!([{"id":"../wrong-id"}]))]),
        ("deploy_storage", vec![account(), domain(), worker()]),
    ] {
        let (err, record) = exercise(responses, false, false).await;
        assert_eq!(err, Err(expected));
        assert!(record.saved.is_none());
        assert!(record
            .requests
            .iter()
            .all(|request| !request.contains("assets-upload-session")));
    }
}

#[tokio::test]
async fn fails_closed_on_unknown_asset_hash_and_missing_completion_token() {
    let session = |hash: &str| ok(json!({"jwt":"asset-ticket","buckets":[[hash]]}));
    for replies in [
        vec![account(), domain(), worker(), session("bad")],
        vec![account(), domain(), worker(), session("aa"), ok(json!({}))],
    ] {
        let (result, record) = exercise(replies, false, true).await;
        assert_eq!(result, Err("deploy_assets"));
        assert!(record.saved.is_some());
        assert!(!record.stages.contains(&"version"));
    }
}

#[tokio::test]
async fn retry_only_resumes_its_own_worker_and_never_repeats_an_acknowledged_release() {
    let versions = |tag: &str, migration: Option<&str>| {
        ok(json!([
            {"id":VERSION,"annotations":{"workers/tag":tag},"migration_tag":migration}
        ]))
    };
    let (done, record) = exercise(
        vec![
            account(),
            domain(),
            worker(),
            versions("app-ticket", Some("v1")),
        ],
        true,
        false,
    )
    .await;
    done.unwrap();
    assert!(record.requests.iter().all(|req| req.starts_with("GET ")));
    let (mismatch, _) = exercise(
        vec![
            account(),
            domain(),
            worker(),
            versions("somebody-else", None),
        ],
        true,
        false,
    )
    .await;
    assert_eq!(mismatch, Err("deploy_conflict"));
    let (resumed, record) = exercise(
        vec![
            account(),
            domain(),
            worker(),
            versions("app-ticket", None),
            ok(json!({"id":VERSION})),
        ],
        true,
        false,
    )
    .await;
    resumed.unwrap();
    assert_eq!(record.stages, ["account", "worker", "publish"]);
    assert!(record.saved.is_none());
    let (cached, record) = exercise(
        vec![
            account(),
            domain(),
            worker(),
            ok(json!([])),
            ok(json!({"jwt":"cached","buckets":[]})),
            ok(json!({"id":VERSION})),
            ok(json!({"id":VERSION})),
        ],
        true,
        false,
    )
    .await;
    cached.unwrap();
    assert!(record.requests.iter().all(|req| !req.contains("multipart")));
    assert!(record.requests[5].contains("cached"));
    assert!(record.requests[5].contains("\"text\":\"invite\""));
}

async fn exercise_update(replies: Vec<(u16, Value)>) -> (ResultCode<()>, Record) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let api = Cloudflare::new(&base, Zeroizing::new(TOKEN.to_owned())).unwrap();
    let bundle: Bundle = serde_json::from_value(json!({
        "worker":"export default {}",
        "assets":{
            "/index.html":{"hash":"aa","content":"PGgxPg==","mime":"text/html","size":4}
        }
    }))
    .unwrap();
    let stages = std::sync::Mutex::new(Vec::new());
    let requests = std::sync::Mutex::new(Vec::new());
    let target = target(ORIGIN).unwrap();
    let update = api.update_existing(&target, &bundle, |stage| stages.lock().unwrap().push(stage));
    let server = async {
        for (status, value) in replies {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut bytes = Vec::new();
            loop {
                let mut chunk = [0u8; 8192];
                let len = stream.read(&mut chunk).await.unwrap();
                assert!(len > 0);
                bytes.extend_from_slice(&chunk[..len]);
                let Some(end) = bytes.windows(4).position(|b| b == b"\r\n\r\n") else {
                    continue;
                };
                let header = String::from_utf8_lossy(&bytes[..end]).to_lowercase();
                let length = header
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length: "))
                    .map(|s| s.parse::<usize>().unwrap())
                    .unwrap_or_default();
                if bytes.len() >= end + 4 + length {
                    break;
                }
            }
            requests
                .lock()
                .unwrap()
                .push(String::from_utf8(bytes).unwrap());
            let body = value.to_string();
            let reply = format!(
                "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(reply.as_bytes()).await.unwrap();
        }
        drop(listener);
    };
    let (result, _) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(update, server)
    })
    .await
    .unwrap();
    (
        result,
        Record {
            requests: requests.into_inner().unwrap(),
            saved: None,
            stages: stages.into_inner().unwrap(),
        },
    )
}

#[tokio::test]
async fn updates_existing_main_relay_preserving_secrets_and_omitting_migrations() {
    let existing_bindings = json!([
        { "name": "ASSETS", "type": "assets" },
        { "name": "REMOTE_ROOM", "type": "durable_object_namespace", "class_name": "RemoteRoom" },
        { "name": "ALLOW_OPEN_REGISTRATION", "type": "plain_text", "text": "false" },
        { "name": "MAX_PHONES_PER_ROOM", "type": "plain_text", "text": "7" },
        { "name": "RELAY_INVITE_CODES", "type": "secret_text" },
        { "name": "VAPID_PRIVATE_KEY", "type": "secret_text" },
        { "name": "VAPID_PUBLIC_KEY", "type": "plain_text", "text": "pub-key" },
        { "name": "VAPID_SUBJECT", "type": "plain_text", "text": "mailto:ops@example.com" }
    ]);
    let (result, record) = exercise_update(vec![
        account(),
        domain(),
        worker(),
        ok(json!([{"id": VERSION, "bindings": existing_bindings}])),
        ok(json!({"jwt": "assets-jwt", "buckets": []})),
        ok(json!({"id": VERSION})),
        ok(json!({"id": VERSION})),
    ])
    .await;
    result.unwrap();
    assert_eq!(record.stages, ["account", "worker", "assets", "version", "publish"]);
    assert!(record.requests[2].starts_with(&format!("GET /accounts/{ACCOUNT}/workers/workers/main ")));
    assert!(record.requests[5].starts_with(&format!(
        "POST /accounts/{ACCOUNT}/workers/workers/{WORKER}/versions?bindings_inherit=strict "
    )));
    let body = record.requests[5].split("\r\n\r\n").nth(1).unwrap();
    let payload: Value = serde_json::from_str(body).unwrap();
    assert!(payload.get("migrations").is_none());
    let bindings = payload["bindings"].as_array().unwrap();
    assert!(bindings.iter().any(|b| b["name"] == "RELAY_INVITE_CODES" && b["type"] == "inherit" && b["version_id"] == VERSION));
    assert!(bindings.iter().any(|b| b["name"] == "VAPID_PRIVATE_KEY" && b["type"] == "inherit" && b["version_id"] == VERSION));
    assert!(bindings.iter().any(|b| b["name"] == "VAPID_PUBLIC_KEY" && b["type"] == "plain_text" && b["text"] == "pub-key"));
    assert!(bindings.iter().any(|b| b["name"] == "VAPID_SUBJECT" && b["type"] == "plain_text" && b["text"] == "mailto:ops@example.com"));
    assert!(bindings.iter().any(|b| b["name"] == "MAX_PHONES_PER_ROOM" && b["text"] == "7"));
}

#[tokio::test]
async fn update_refuses_non_main_worker_and_reports_missing_worker() {
    let (non_main, record) = exercise_update(vec![
        account(),
        domain(),
        worker(),
        ok(json!([{"id": VERSION}])),
        ok(json!({"id": VERSION, "bindings": [{"name": "OTHER", "type": "plain_text", "text": "x"}]})),
    ])
    .await;
    assert_eq!(non_main, Err("deploy_not_main_relay"));
    assert!(!record.stages.contains(&"assets"));

    let (missing, _) = exercise_update(vec![
        account(),
        domain(),
        (404, json!({"success": false, "errors": [{"code": 10007}]})),
    ])
    .await;
    assert_eq!(missing, Err("deploy_not_found"));
}
