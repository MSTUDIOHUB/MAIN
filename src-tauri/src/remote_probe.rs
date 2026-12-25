//! Discovery never includes the room, account credentials, cookies or an invitation.
//! Only the desktop's explicit connect action can save the chosen origin.
use super::*;

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RelayStatus {
    origin: String,
    registration_mode: String,
}

fn read_status(origin: String, body: &[u8]) -> Result<RelayStatus, String> {
    let info: Value = serde_json::from_slice(body).map_err(|_| "not_main_relay")?;
    if info["ok"] != true {
        return Err("not_main_relay".into());
    }
    if info["service"] != "main-remote-relay" {
        if info["inviteRequired"].is_boolean() && info["protocolVersion"].is_number() {
            return Err("upgrade_relay".into());
        }
        return Err("not_main_relay".into());
    }
    if info["protocolVersion"] != REMOTE_PROTOCOL_VERSION {
        return Err("upgrade_relay".into());
    }
    match info["registrationMode"].as_str() {
        Some(mode @ ("invite" | "open" | "closed")) => Ok(RelayStatus {
            origin,
            registration_mode: mode.into(),
        }),
        _ => Err("upgrade_relay".into()),
    }
}

async fn fetch_health(raw: &str) -> Result<(String, Vec<u8>), String> {
    let url = Url::parse(raw.trim()).map_err(|_| "invalid_relay_url")?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.query().is_some()
        || !matches!(url.path(), "/" | "/health" | "/health/")
    {
        return Err("invalid_relay_url".into());
    }
    let origin = validate_relay_http_url(raw).map_err(|_| "invalid_relay_url")?;
    let target =
        validate_push_endpoint_url(&format!("{origin}/health")).map_err(|_| "invalid_relay_url")?;
    let (host, addrs) = resolve_and_validate_addrs(&target)
        .await
        .map_err(|_| "relay_dns")?;
    install_rustls_provider();
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .resolve_to_addrs(&host, &addrs)
        .user_agent(concat!("MAIN-Remote/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| "relay_network")?;
    let mut response = client
        .get(target.url)
        .header("Accept", "application/json")
        .header("Cache-Control", "no-cache")
        .send()
        .await
        .map_err(|_| "relay_network")?;
    let status = response.status().as_u16();
    if status != 200 {
        return Err(format!("relay_http_{status}"));
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "relay_network")? {
        if data.len() + chunk.len() > 8192 {
            return Err("not_main_relay".into());
        }
        data.extend_from_slice(&chunk);
    }
    Ok((origin, data))
}

async fn probe(raw: &str) -> Result<RelayStatus, String> {
    let (origin, data) = fetch_health(raw).await?;
    read_status(origin, &data)
}

pub(super) async fn verify_main_relay(raw: &str) -> Result<String, &'static str> {
    let (origin, data) = fetch_health(raw).await.map_err(|code| match code.as_str() {
        "relay_http_404" => "deploy_not_found",
        "not_main_relay" => "deploy_not_main_relay",
        "invalid_relay_url" => "deploy_address",
        _ => "deploy_network",
    })?;
    let info: Value = serde_json::from_slice(&data).map_err(|_| "deploy_not_main_relay")?;
    if info["ok"] != true || info["service"] != "main-remote-relay" {
        return Err("deploy_not_main_relay");
    }
    Ok(origin)
}

#[tauri::command]
pub async fn remote_control_probe_relay(relay_url: String) -> Result<RelayStatus, String> {
    tokio::time::timeout(Duration::from_secs(12), probe(&relay_url))
        .await
        .map_err(|_| "relay_timeout".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn remote_probe_rejects_pages_and_ambiguous_legacy_health() {
        for body in [
            b"<html/>".as_slice(),
            br#"{"ok":true}"#,
            br#"{"ok":true,"inviteRequired":false,"protocolVersion":1}"#,
        ] {
            assert!(read_status(String::new(), body).is_err());
        }
        for mode in ["open", "invite", "closed"] {
            let body = json!({"ok":true, "service":"main-remote-relay", "registrationMode":mode, "protocolVersion":1});
            assert_eq!(
                read_status(String::new(), body.to_string().as_bytes())
                    .unwrap()
                    .registration_mode,
                mode
            );
        }
    }

    #[tokio::test]
    async fn remote_probe_rejects_pairing_links_and_plaintext_public_urls() {
        for raw in [
            "https://test.invalid/#pk=example",
            "https://test.invalid?key=example",
            "https://user:pass@test.invalid",
            "http://test.invalid",
            "https://test.invalid/ws",
        ] {
            assert_eq!(probe(raw).await.unwrap_err(), "invalid_relay_url");
        }
    }

    #[tokio::test]
    async fn remote_probe_checks_only_health_and_never_follows_redirects() {
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", server.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (mut stream, _) = server.accept().await.unwrap();
            let mut buf = [0; 4096];
            let count = stream.read(&mut buf).await.unwrap();
            let headers = String::from_utf8_lossy(&buf[..count]).to_lowercase();
            assert!(headers.starts_with("get /health http/1.1"));
            for key in ["authorization", "roomid", "cookie", "invite"] {
                assert!(!headers.contains(key));
            }
            stream
                .write_all(
                    b"HTTP/1.1 302 Found\r\nLocation: /unexpected\r\nContent-Length: 0\r\n\r\n",
                )
                .await
                .unwrap();
        });
        assert_eq!(
            remote_control_probe_relay(origin).await.unwrap_err(),
            "relay_http_302"
        );
        task.await.unwrap();
    }
}
