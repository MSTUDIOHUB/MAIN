//! Single-interface HTTPS and WebSocket transport for the paired phone UI.
//! Pairing, authorization and encrypted frames stay in the remote control host.
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{stream::FuturesUnordered, StreamExt};
use rustls::{
    client::{danger::ServerCertVerifier, WebPkiServerVerifier},
    pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer, ServerName, UnixTime},
    CertificateError, RootCertStore, ServerConfig,
};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::{self, Write},
    net::{IpAddr, Ipv4Addr, TcpListener},
    path::Path,
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    sync::mpsc,
    time::timeout,
};
use tokio_rustls::{server::TlsStream, TlsAcceptor};
use tokio_tungstenite::{
    tungstenite::{
        handshake::{
            machine::TryParse,
            server::{create_response, write_response, Request},
        },
        protocol::{Role, WebSocketConfig},
    },
    WebSocketStream,
};
use zeroize::Zeroizing;

pub(super) type Socket = WebSocketStream<TlsStream<TcpStream>>;

const PORT: u16 = 17321;
const MAX_IN_FLIGHT: usize = 16;
const MAX_HEADER: usize = 16 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

pub(super) struct Server {
    pub(super) origin: String,
    pub(super) fingerprint: String,
    listener: TcpListener,
    prefix: u8,
    tls: TlsAcceptor,
}

fn interfaces() -> Result<BTreeMap<Ipv4Addr, u8>, String> {
    let networks = sysinfo::Networks::new_with_refreshed_list();
    if networks.is_empty() {
        return Err("lan_unavailable".into());
    }
    let mut result = BTreeMap::<Ipv4Addr, u8>::new();
    for (_, interface) in &networks {
        for network in interface.ip_networks() {
            if let IpAddr::V4(ip) = network.addr {
                if ip.is_private() && (1..=32).contains(&network.prefix) {
                    result
                        .entry(ip)
                        .and_modify(|p| *p = (*p).max(network.prefix))
                        .or_insert(network.prefix);
                }
            }
        }
    }
    Ok(result)
}

pub(super) fn addresses() -> Result<Vec<String>, String> {
    Ok(interfaces()?.keys().map(ToString::to_string).collect())
}

pub(super) fn bind(ip: &str, dir: &Path) -> Result<Server, String> {
    let ip: Ipv4Addr = ip.parse().map_err(|_| "lan_invalid_address")?;
    if !ip.is_private() {
        return Err("lan_invalid_address".into());
    }
    let prefix = *interfaces()?.get(&ip).ok_or("lan_invalid_address")?;
    listen(ip, PORT, prefix, dir)
}

#[cfg(test)]
pub(super) fn bind_loopback(dir: &Path) -> Result<Server, String> {
    listen(Ipv4Addr::LOCALHOST, 0, 32, dir)
}

fn listen(ip: Ipv4Addr, port: u16, prefix: u8, dir: &Path) -> Result<Server, String> {
    let listener = TcpListener::bind((ip, port)).map_err(|_| "lan_bind_failed")?;
    listener
        .set_nonblocking(true)
        .map_err(|_| "lan_bind_failed")?;
    let addr = listener.local_addr().map_err(|_| "lan_bind_failed")?;
    let (tls, fingerprint) = identity(ip, dir).map_err(|_| "lan_certificate_failed")?;
    Ok(Server {
        origin: format!("https://{addr}"),
        fingerprint,
        listener,
        prefix,
        tls,
    })
}

fn same_network(local: IpAddr, peer: IpAddr, prefix: u8) -> bool {
    let (IpAddr::V4(local), IpAddr::V4(peer)) = (local, peer) else {
        return false;
    };
    #[cfg(test)]
    if local == Ipv4Addr::LOCALHOST {
        return peer == local;
    }
    local.is_private()
        && peer.is_private()
        && (1..=32).contains(&prefix)
        && (u32::from(local) ^ u32::from(peer)).leading_zeros() >= u32::from(prefix)
}

type IdentityResult<T> = Result<T, Box<dyn std::error::Error>>;

fn generate_leaf(ip: Ipv4Addr, path: &Path) -> IdentityResult<()> {
    use rcgen::{CertificateParams, DnType, ExtendedKeyUsagePurpose, KeyPair, KeyUsagePurpose};
    let mut params = CertificateParams::new(vec![ip.to_string()])?;
    let now = time::OffsetDateTime::now_utc();
    params.not_before = now - time::Duration::hours(1);
    params.not_after = now + time::Duration::days(365);
    params
        .distinguished_name
        .push(DnType::CommonName, format!("MAIN LAN {ip}"));
    params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    let key = KeyPair::generate()?;
    let cert = params.self_signed(&key)?;
    // NamedTempFile is owner-only from creation on Unix. Publish cert and
    // key as one unit so an interrupted renewal cannot leave a mixed pair.
    let dir = path.parent().ok_or("missing identity directory")?;
    fs::create_dir_all(dir)?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    file.write_all(cert.pem().as_bytes())?;
    file.write_all(Zeroizing::new(key.serialize_pem()).as_bytes())?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    Ok(())
}

fn identity(ip: Ipv4Addr, dir: &Path) -> IdentityResult<(TlsAcceptor, String)> {
    let path = dir.join(format!("lan-{ip}.pem"));
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    // Only renew on expiry. Corrupt, moved or mismatched identities must
    // not silently change the fingerprint already shown to the user.
    for attempt in 0..2 {
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => generate_leaf(ip, &path)?,
            Err(e) => return Err(e.into()),
            Ok(meta) => {
                if !meta.is_file() || meta.len() > 16 * 1024 {
                    return Err("invalid identity".into());
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if meta.permissions().mode() & 0o077 != 0 {
                        return Err("insecure identity permissions".into());
                    }
                }
            }
        }
        let pem = Zeroizing::new(fs::read(&path)?);
        let cert = CertificateDer::from_pem_slice(&pem)?;
        let key = PrivateKeyDer::from_pem_slice(&pem)?;
        let mut roots = RootCertStore::empty();
        roots.add(cert.clone())?;
        let verifier =
            WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider.clone())
                .build()?;
        let name = ServerName::from(IpAddr::V4(ip));
        match verifier.verify_server_cert(&cert, &[], &name, &[], UnixTime::now()) {
            Err(rustls::Error::InvalidCertificate(
                CertificateError::Expired | CertificateError::ExpiredContext { .. },
            )) if attempt == 0 => {
                generate_leaf(ip, &path)?;
                continue;
            }
            result => {
                result?;
            }
        }
        let fingerprint = Sha256::digest(cert.as_ref())
            .iter()
            .map(|b| format!("{b:02X}"))
            .collect::<Vec<_>>()
            .join(":");
        let config = ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_single_cert(vec![cert], key)?;
        return Ok((TlsAcceptor::from(Arc::new(config)), fingerprint));
    }
    Err("expired identity".into())
}

struct Endpoint {
    host: String,
    origin: String,
    websocket: String,
}

// OS listeners can survive an address being removed. Stop and invalidate
// the QR rather than silently following a laptop onto another interface.
async fn wait_for_network_change(
    ip: Ipv4Addr,
    prefix: u8,
    current: impl Fn() -> Result<BTreeMap<Ipv4Addr, u8>, String>,
) {
    loop {
        tokio::time::sleep(Duration::from_secs(15)).await;
        if !current().is_ok_and(|map| map.get(&ip) == Some(&prefix)) {
            return;
        }
    }
}

impl Server {
    pub(super) async fn serve(
        self,
        room_id: String,
        incoming: mpsc::Sender<Socket>,
    ) -> Result<(), String> {
        let local = self.listener.local_addr().map_err(|_| "lan_bind_failed")?;
        let listener =
            tokio::net::TcpListener::from_std(self.listener).map_err(|_| "lan_bind_failed")?;
        let endpoint = Endpoint {
            host: local.to_string(),
            origin: self.origin,
            websocket: format!("/ws?roomId={room_id}&role=phone"),
        };
        // No detached tasks. Dropping this future closes the listener and every
        // unfinished TLS/HTTP connection. Upgraded sockets belong to the host.
        let IpAddr::V4(ip) = local.ip() else {
            return Err("lan_invalid_address".into());
        };
        let network_changed = wait_for_network_change(ip, self.prefix, interfaces);
        tokio::pin!(network_changed);
        let mut active = FuturesUnordered::new();
        loop {
            tokio::select! {
                _ = incoming.closed() => return Ok(()),
                _ = &mut network_changed, if !ip.is_loopback() => return Err("lan_server_stopped".into()),
                _ = active.next(), if !active.is_empty() => {},
                conn = listener.accept(), if active.len() < MAX_IN_FLIGHT => {
                    let (stream, peer) = conn.map_err(|_| "lan_unavailable")?;
                    if same_network(local.ip(), peer.ip(), self.prefix) {
                        active.push(timeout(REQUEST_TIMEOUT, endpoint.handle(&self.tls, stream, &incoming)));
                    }
                }
            }
        }
    }
}

impl Endpoint {
    async fn handle(
        &self,
        tls: &TlsAcceptor,
        stream: TcpStream,
        incoming: &mpsc::Sender<Socket>,
    ) -> io::Result<()> {
        let mut stream = tls.accept(stream).await?;
        let mut buffer = vec![0; MAX_HEADER];
        let mut end: usize = 0;
        let request = loop {
            let scan = end.saturating_sub(3);
            let count = stream.read(&mut buffer[end..]).await?;
            if count == 0 {
                return Ok(());
            }
            end += count;
            // Scan only new bytes plus a possible split delimiter. Parse
            // once, even if a peer sends one header byte per TLS record.
            if !buffer[scan..end].windows(4).any(|part| part == b"\r\n\r\n") {
                if end == MAX_HEADER {
                    return deny(stream).await;
                }
                continue;
            }
            match Request::try_parse(&buffer[..end]) {
                Ok(Some((size, request))) if size == end => break request,
                _ => return deny(stream).await,
            }
        };
        let headers = request.headers();
        let uri = request.uri();
        let has_origin = headers.contains_key("origin");
        let websocket = uri.path() == "/ws";
        // A direct page navigation normally has no Origin. A browser opening
        // a WebSocket must identify this exact HTTPS origin, including port.
        if !single_header(&request, "host", &self.host)
            || ((has_origin || websocket) && !single_header(&request, "origin", &self.origin))
            || uri.scheme().is_some()
            || uri.authority().is_some()
            || headers.contains_key("transfer-encoding")
            || headers.contains_key("content-length")
        {
            return deny(stream).await;
        }
        if websocket {
            if uri.path_and_query().map(|value| value.as_str()) != Some(self.websocket.as_str())
                || [
                    "upgrade",
                    "connection",
                    "sec-websocket-version",
                    "sec-websocket-key",
                ]
                .iter()
                .any(|name| headers.get_all(*name).iter().count() != 1)
                || !headers.get("sec-websocket-key").is_some_and(|key| {
                    STANDARD
                        .decode(key.as_bytes())
                        .is_ok_and(|bytes| bytes.len() == 16)
                })
            {
                return deny(stream).await;
            }
            let (Ok(response), Ok(slot)) = (create_response(&request), incoming.try_reserve())
            else {
                return deny(stream).await;
            };
            let mut bytes = Vec::new();
            write_response(&mut bytes, &response).map_err(io::Error::other)?;
            stream.write_all(&bytes).await?;
            stream.flush().await?;
            let config = WebSocketConfig::default()
                .read_buffer_size(8 * 1024)
                .write_buffer_size(0)
                .max_write_buffer_size(2 * super::REMOTE_MAX_FRAME_BYTES)
                .max_frame_size(Some(super::REMOTE_MAX_FRAME_BYTES))
                .max_message_size(Some(super::REMOTE_MAX_FRAME_BYTES));
            slot.send(Socket::from_raw_socket(stream, Role::Server, Some(config)).await);
            return Ok(());
        }
        if uri.query().is_some() || headers.contains_key("upgrade") {
            return deny(stream).await;
        }
        let Some((mime, asset)) = super::lan_asset(uri.path()) else {
            return deny(stream).await;
        };
        let scripts = lan_script_policy(uri.path(), mime, &self.host);
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\n\
             Connection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n\
             X-Content-Type-Options: nosniff\r\nCross-Origin-Resource-Policy: same-origin\r\n\
             Content-Security-Policy: default-src 'self'; {scripts}; style-src 'self' 'unsafe-inline'; \
             img-src 'self' data: blob:; object-src 'none'; \
             base-uri 'none'; frame-ancestors 'none'; form-action 'none'\r\n\r\n",
            asset.len(),
        );
        stream.write_all(response.as_bytes()).await?;
        stream.write_all(asset).await?;
        stream.shutdown().await
    }
}

fn lan_script_policy(path: &str, mime: &str, host: &str) -> String {
    // srcdoc inherits the page's CSP in addition to its own nonce. Permit only
    // the bundled bridge, with the same newline normalization as the HTML parser.
    static PAGE: LazyLock<String> = LazyLock::new(|| {
        let bridge = include_str!("../../src/components/canvas/visualizeBridge.js")
            .replace("\r\n", "\n")
            .replace('\r', "\n");
        let hash = STANDARD.encode(Sha256::digest(bridge.as_bytes()));
        format!("script-src 'self' 'sha256-{hash}'; worker-src 'self'")
    });
    if path.starts_with("/assets/visualizeWorker-") && path.ends_with(".js") {
        // Only the embedded QuickJS worker compiles WASM. No network or nested workers.
        return "script-src 'wasm-unsafe-eval'; connect-src 'none'; worker-src 'none'".into();
    }
    let scripts = if mime.starts_with("text/html") {
        PAGE.as_str()
    } else {
        "script-src 'self'"
    };
    format!("{scripts}; connect-src 'self' wss://{host}")
}

fn single_header(request: &Request, name: &str, exact: &str) -> bool {
    let mut values = request.headers().get_all(name).iter();
    values.next().is_some_and(|value| value == exact) && values.next().is_none()
}

async fn deny(mut stream: TlsStream<TcpStream>) -> io::Result<()> {
    stream.write_all(b"HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n").await?;
    stream.shutdown().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::SinkExt;
    use std::net::SocketAddr;
    use tokio_rustls::TlsConnector;
    use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

    #[test]
    fn only_local_private_ipv4_and_same_subnet_peers() {
        let dir = tempfile::tempdir().unwrap();
        for addr in [
            "0.0.0.0",
            "127.0.0.1",
            "::1",
            "localhost",
            "172.32.0.1",
            "169.254.0.1",
            "100.64.1.2",
            "192.168.1.1:1234",
        ] {
            assert_eq!(
                bind(addr, dir.path()).err().as_deref(),
                Some("lan_invalid_address")
            );
        }
        let addresses = addresses().unwrap_or_default();
        assert!(addresses
            .iter()
            .all(|addr| addr.parse::<Ipv4Addr>().unwrap().is_private()));
        let unassigned = (1..255)
            .map(|i| format!("10.173.222.{i}"))
            .find(|ip| !addresses.contains(ip))
            .unwrap();
        assert!(bind(&unassigned, dir.path()).is_err());
        assert!(fs::read_dir(dir.path()).unwrap().next().is_none());
        let local = "192.168.1.5".parse().unwrap();
        assert!(same_network(local, "192.168.1.30".parse().unwrap(), 27));
        for addr in [
            "192.168.1.32",
            "192.168.2.1",
            "10.0.0.5",
            "127.0.0.1",
            "1.2.3.4",
            "::1",
        ] {
            assert!(!same_network(local, addr.parse().unwrap(), 27));
        }
        assert!(!same_network(local, "192.168.1.6".parse().unwrap(), 0));
    }

    #[tokio::test(start_paused = true)]
    async fn network_watch_ends_on_address_loss_or_subnet_change() {
        let ip = Ipv4Addr::new(192, 168, 1, 20);
        for changed in [BTreeMap::new(), BTreeMap::from([(ip, 16)])] {
            let start = tokio::time::Instant::now();
            wait_for_network_change(ip, 24, || {
                Ok(if start.elapsed() < Duration::from_secs(25) {
                    BTreeMap::from([(ip, 24)])
                } else {
                    changed.clone()
                })
            })
            .await;
            assert_eq!(start.elapsed(), Duration::from_secs(30));
        }
    }

    #[test]
    fn identity_is_private_reused_and_bound_to_the_selected_ip() {
        let dir = tempfile::tempdir().unwrap();
        let first = bind_loopback(dir.path()).unwrap();
        let cert_path = dir.path().join("lan-127.0.0.1.pem");
        let pem = fs::read(&cert_path).unwrap();
        let cert = CertificateDer::from_pem_slice(&pem).unwrap();
        assert_eq!(
            first.fingerprint.replace(':', ""),
            format!("{:X}", Sha256::digest(cert.as_ref()))
        );
        let second = bind_loopback(dir.path()).unwrap();
        assert_eq!(first.fingerprint, second.fingerprint);
        assert_eq!(fs::read(&cert_path).unwrap(), pem);
        let other = dir.path().join("lan-192.168.0.2.pem");
        fs::copy(&cert_path, &other).unwrap();
        assert!(identity(Ipv4Addr::new(192, 168, 0, 2), dir.path()).is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&cert_path).unwrap().permissions().mode() & 0o777,
                0o600
            );
            fs::set_permissions(&cert_path, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(bind_loopback(dir.path()).is_err());
            fs::set_permissions(&cert_path, fs::Permissions::from_mode(0o600)).unwrap();
        }
        fs::write(&cert_path, "bad identity").unwrap();
        assert_eq!(
            bind_loopback(dir.path()).err().as_deref(),
            Some("lan_certificate_failed")
        );
        assert_eq!(fs::read(&cert_path).unwrap(), b"bad identity");
    }

    struct Fixture {
        addr: SocketAddr,
        tls: TlsConnector,
        incoming: mpsc::Receiver<Socket>,
        task: tokio::task::JoinHandle<Result<(), String>>,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let server = bind_loopback(dir.path()).unwrap();
            let addr = server.listener.local_addr().unwrap();
            assert_eq!(server.origin, format!("https://{addr}"));
            let pem = fs::read(dir.path().join("lan-127.0.0.1.pem")).unwrap();
            let mut roots = RootCertStore::empty();
            roots
                .add(CertificateDer::from_pem_slice(&pem).unwrap())
                .unwrap();
            let tls = rustls::ClientConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();
            let (tx, incoming) = mpsc::channel(1);
            let task = tokio::spawn(server.serve("rm_test".into(), tx));
            Self {
                addr,
                tls: TlsConnector::from(Arc::new(tls)),
                incoming,
                task,
            }
        }

        async fn connect(&self) -> tokio_rustls::client::TlsStream<TcpStream> {
            let stream = TcpStream::connect(self.addr).await.unwrap();
            self.tls
                .connect(ServerName::from(self.addr.ip()), stream)
                .await
                .unwrap()
        }

        async fn get(&self, path: &str, headers: &str) -> Vec<u8> {
            let mut stream = self.connect().await;
            stream
                .write_all(
                    format!(
                        "GET {path} HTTP/1.1\r\nHost: {}\r\n{headers}\r\n",
                        self.addr
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            let mut response = vec![];
            timeout(Duration::from_secs(2), stream.read_to_end(&mut response))
                .await
                .unwrap()
                .unwrap();
            response
        }
    }

    #[tokio::test]
    async fn serves_only_embedded_assets_and_rejects_foreign_or_malformed_upgrades() {
        let f = Fixture::new();
        if let Some((_, bytes)) = super::super::lan_asset("/") {
            let page = f.get("/", "").await;
            assert!(page.starts_with(b"HTTP/1.1 200 OK"));
            assert!(page.ends_with(bytes));
            assert!(String::from_utf8_lossy(&page).contains("frame-ancestors 'none'"));
        }
        let path = "/ws?roomId=rm_test&role=phone";
        let origin = format!("Origin: https://{}\r\n", f.addr);
        let upgrade = "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";
        for (target, headers) in [
            ("/", "Host: other.test\r\n".to_string()),
            ("/", "Origin: https://other.test\r\n".to_string()),
            ("/../state.json", String::new()),
            ("/lan-127.0.0.1.pem", String::new()),
            (path, upgrade.to_owned()),
            (path, format!("{origin}{origin}{upgrade}")),
            (path, format!("Origin: https://other.test\r\n{upgrade}")),
            (
                "/ws?roomId=rm_wrong&role=phone",
                format!("{origin}{upgrade}"),
            ),
            (
                "/ws?roomId=rm_test&role=desktop",
                format!("{origin}{upgrade}"),
            ),
            (
                "/ws?roomId=rm_test&role=phone&roomId=rm_wrong",
                format!("{origin}{upgrade}"),
            ),
        ] {
            assert!(
                f.get(target, &headers).await.starts_with(b"HTTP/1.1 404"),
                "{target}"
            );
        }
        assert!(f.incoming.is_empty());
        drop(f.incoming);
        f.task.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn websocket_upgrade_delivers_bounded_frames_to_the_host() {
        let mut f = Fixture::new();
        let mut request = format!("wss://{}/ws?roomId=rm_test&role=phone", f.addr)
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("origin", format!("https://{}", f.addr).parse().unwrap());
        let (mut phone, _) = tokio_tungstenite::client_async(request, f.connect().await)
            .await
            .unwrap();
        let mut host = f.incoming.recv().await.unwrap();
        phone.send(Message::text("hello")).await.unwrap();
        assert_eq!(host.next().await.unwrap().unwrap(), Message::text("hello"));
        let oversized = Message::text("x".repeat(super::super::REMOTE_MAX_FRAME_BYTES + 1));
        let (_, read) = tokio::join!(phone.send(oversized), host.next());
        assert!(matches!(
            read,
            Some(Err(tokio_tungstenite::tungstenite::Error::Capacity(_)))
        ));
        drop(f.incoming);
        f.task.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn rejects_plain_http_and_times_out_partial_requests() {
        let f = Fixture::new();
        let mut plain = TcpStream::connect(f.addr).await.unwrap();
        plain
            .write_all(format!("GET / HTTP/1.1\r\nHost: {}\r\n\r\n", f.addr).as_bytes())
            .await
            .unwrap();
        let mut response = [0u8; 32];
        let _ = timeout(Duration::from_secs(1), plain.read(&mut response))
            .await
            .unwrap();
        assert!(!response.starts_with(b"HTTP/"));
        let mut stream = f.connect().await;
        stream.write_all(b"GET / HTTP/1.1\r\n").await.unwrap();
        tokio::time::pause();
        tokio::time::advance(REQUEST_TIMEOUT + Duration::from_secs(1)).await;
        tokio::time::resume();
        let read = timeout(Duration::from_secs(1), stream.read(&mut [0; 1]))
            .await
            .unwrap();
        assert!(matches!(read, Ok(0) | Err(_)));
        assert!(f.incoming.is_empty());
        drop(f.incoming);
        f.task.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn cancellation_drops_listener_and_partial_handshakes() {
        let f = Fixture::new();
        let mut stream = f.connect().await;
        stream.write_all(b"GET /").await.unwrap();
        f.task.abort();
        assert!(f.task.await.unwrap_err().is_cancelled());
        assert!(TcpStream::connect(f.addr).await.is_err());
        let read = timeout(Duration::from_secs(1), stream.read(&mut [0; 1]))
            .await
            .unwrap();
        assert!(matches!(read, Ok(0) | Err(_)));
    }
}
