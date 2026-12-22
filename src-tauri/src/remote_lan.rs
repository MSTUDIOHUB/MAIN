//! Direct connections use the same pairing receipts, encrypted commands,
//! authorization checks and device store as remote control via the relay.
use super::*;
use futures_util::stream::FuturesUnordered;
use tokio::time::{timeout, Instant};
use tokio_tungstenite::tungstenite::protocol::CloseFrame;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanView {
    pub(super) origin: String,
    pub(super) fingerprint: String,
}

#[tauri::command]
pub fn remote_control_lan_addresses() -> Result<Vec<String>, String> {
    lan_server::addresses()
}

#[tauri::command]
pub fn remote_control_lan_start(
    app: AppHandle,
    manager: State<'_, RemoteControlManager>,
    ip: String,
) -> Result<RemoteStateView, String> {
    let _deployment = manager.deployment.try_lock().map_err(|_| "deploy_busy")?;
    let mut inner = manager.inner.lock().map_err(|_| "lan_unavailable")?;
    RemoteControlManager::ensure_loaded(&mut inner, &app)?;
    if lan_asset("/").is_none() {
        return Err("lan_assets_missing".into());
    }
    if manager.shutting_down.load(Ordering::SeqCst) {
        return Err("lan_unavailable".into());
    }
    if inner.lan.is_some() {
        return Err("lan_already_active".into());
    }
    if inner.persisted.enabled {
        return Err("lan_stop_relay_first".into());
    }
    let server = lan_server::bind(&ip, &remote_dir(&app)?)?;
    let worker = start(&mut inner, manager.inner.clone(), app.clone(), server);
    tauri::async_runtime::spawn(worker);
    app.publish(&inner);
    app.presence(&inner);
    Ok(RemoteControlManager::build_view(&inner))
}

fn start(
    inner: &mut InnerState,
    state: Arc<Mutex<InnerState>>,
    host: impl PhoneHost + 'static,
    server: lan_server::Server,
) -> impl std::future::Future<Output = ()> + Send + 'static {
    inner.cancel_worker();
    inner.active_pairing = None;
    inner.pairing_error = None;
    inner.lan = Some(LanView {
        origin: server.origin.clone(),
        fingerprint: server.fingerprint.clone(),
    });
    inner.connection_status = "connected".into();
    inner.status_message.clear();
    inner.keep_awake.set(inner.persisted.keep_awake);
    let (tx, rx) = mpsc::unbounded_channel();
    inner.outbound_tx = Some(tx);
    let (stopped, receipt) = oneshot::channel();
    inner.lan_stopped = Some(receipt);
    let cancel = inner.worker_cancel.subscribe();
    let generation = inner.worker_generation;
    let room = inner.persisted.room_id.clone();
    async move {
        let router = Router {
            host: &host,
            state: &state,
            generation,
            peers: HashMap::new(),
        };
        let ended = until_worker_restart(cancel, router.run(server, room, rx)).await;
        let _ = stopped.send(());
        if ended.is_some() {
            if let Ok(mut inner) = state.lock() {
                if generation == inner.worker_generation {
                    stop(&mut inner);
                    inner.connection_status = "error".into();
                    inner.status_message = "lan_server_stopped".into();
                    host.publish(&inner);
                    host.presence(&inner);
                }
            }
        }
    }
}

fn stop(inner: &mut InnerState) -> Option<oneshot::Receiver<()>> {
    inner.cancel_worker();
    inner.lan = None;
    inner.active_pairing = None;
    inner.pairing_error = None;
    inner.keep_awake.set(false);
    inner.connection_status = "disconnected".into();
    inner.status_message.clear();
    inner.lan_stopped.take()
}

#[tauri::command]
pub async fn remote_control_lan_stop(
    app: AppHandle,
    manager: State<'_, RemoteControlManager>,
) -> Result<RemoteStateView, String> {
    let receipt = {
        let mut inner = manager.inner.lock().map_err(|_| "lan_unavailable")?;
        RemoteControlManager::ensure_loaded(&mut inner, &app)?;
        if inner.lan.is_none() {
            return Ok(RemoteControlManager::build_view(&inner));
        }
        let receipt = stop(&mut inner);
        app.publish(&inner);
        app.presence(&inner);
        receipt
    };
    // A caller may immediately rebind the same interface after stop returns.
    if let Some(stopped) = receipt {
        let _ = stopped.await;
    }
    let inner = manager.inner.lock().map_err(|_| "lan_unavailable")?;
    Ok(RemoteControlManager::build_view(&inner))
}

enum Phase {
    New,
    Pairing,
    Online(String),
}
struct Peer {
    phase: Phase,
    tx: mpsc::Sender<Message>,
    finish: oneshot::Sender<Option<Message>>,
}

impl Peer {
    fn new() -> (
        Self,
        mpsc::Receiver<Message>,
        oneshot::Receiver<Option<Message>>,
    ) {
        let (tx, rx) = mpsc::channel(32);
        let (finish, finished) = oneshot::channel();
        (
            Self {
                tx,
                finish,
                phase: Phase::New,
            },
            rx,
            finished,
        )
    }
}

struct Router<'a, H> {
    host: &'a H,
    state: &'a Arc<Mutex<InnerState>>,
    generation: u64,
    peers: HashMap<u64, Peer>,
}

impl<H: PhoneHost> Router<'_, H> {
    async fn run(
        mut self,
        server: lan_server::Server,
        room: String,
        mut outbound: mpsc::UnboundedReceiver<String>,
    ) {
        let (accepted, mut sockets) = mpsc::channel(8);
        let (events, mut inbound) = mpsc::channel(32);
        let mut sessions = FuturesUnordered::new();
        let listener = server.serve(room.clone(), accepted);
        tokio::pin!(listener);
        let mut next = 0;
        // Socket futures are owned by this worker. Stop drops the listener,
        // pending handshakes, established sessions and all queued messages.
        loop {
            tokio::select! {
                _ = &mut listener => break,
                socket = sockets.recv() => {
                    let Some(socket) = socket else { break };
                    if sessions.len() >= 16 { continue; }
                    next += 1;
                    let (peer, rx, finished) = Peer::new();
                    self.peers.insert(next, peer);
                    sessions.push(pump(next, socket, events.clone(), rx, finished));
                }
                Some(id) = sessions.next(), if !sessions.is_empty() => self.remove(id,None),
                Some((id,frame)) = inbound.recv() => self.phone_frame(id, &frame, &room),
                raw = outbound.recv() => {
                    let Some(raw) = raw else { break };
                    if let Ok(frame) = serde_json::from_str(&raw) {
                        self.host_frame(&frame);
                    }
                }
            }
        }
    }

    fn online(&self, phone: &str) -> Option<u64> {
        self.peers.iter().find_map(|(id, p)| match &p.phase {
            Phase::Online(owner) if owner == phone => Some(*id),
            _ => None,
        })
    }

    fn remove(&mut self, id: u64, last: Option<Message>) {
        let Some(peer) = self.peers.remove(&id) else {
            return;
        };
        let _ = peer.finish.send(last);
        if let Phase::Online(phone) = peer.phase {
            if let Ok(mut inner) = self.state.lock() {
                if inner.worker_generation == self.generation
                    && inner.online_phone_ids.remove(&phone)
                {
                    self.host.presence(&inner);
                    self.host.publish(&inner);
                }
            }
        }
    }

    fn login(&mut self, id: u64, phone: &str, response: Value) {
        let Ok(mut inner) = self.state.lock() else {
            return;
        };
        if inner.worker_generation != self.generation || !inner.accepts_phone(phone) {
            return;
        }
        let previous = self.online(phone);
        let Some(peer) = self.peers.get_mut(&id) else {
            return;
        };
        if peer.tx.try_send(text_frame(response)).is_err() {
            return;
        }
        peer.phase = Phase::Online(phone.to_owned());
        if let Some(old) = previous.and_then(|old| self.peers.remove(&old)) {
            let _ = old.finish.send(Some(close(4001)));
        }
        inner.online_phone_ids.insert(phone.to_owned());
        self.host.presence(&inner);
        self.host.publish(&inner);
    }

    // A phone cannot issue desktop control frames or choose another socket's
    // pairing request ID. Only authenticated devices can submit ciphertext.
    fn phone_frame(&mut self, id: u64, frame: &Value, room: &str) {
        let Some(peer) = self.peers.get(&id) else {
            return;
        };
        let kind = frame["type"].as_str().unwrap_or_default();
        if frame["roomId"] != room {
            self.remove(id, None);
            return;
        }
        match &peer.phase {
            Phase::Online(phone) => {
                if kind == "cipher"
                    && frame["phoneId"] == *phone
                    && frame["fromRole"] == "phone"
                    && frame["dir"] == "c2d"
                    && frame["v"] == REMOTE_PROTOCOL_VERSION
                {
                    handle_inbound_cipher(self.host, self.state, self.generation, frame);
                } else {
                    self.remove(id, None);
                }
                return;
            }
            Phase::Pairing => return,
            Phase::New => {}
        }
        if frame["protocolVersion"] != REMOTE_PROTOCOL_VERSION {
            self.remove(
                id,
                Some(text_frame(
                    json!({"type":"error","code":"protocol_mismatch","fatal":true,"message":"协议版本不匹配，请刷新页面或更新 MAIN。"}),
                )),
            );
            return;
        }
        let Ok(inner) = self.state.lock() else { return };
        if inner.worker_generation != self.generation || inner.lan.is_none() {
            return;
        }
        let epoch = inner.persisted.room_epoch;
        match kind {
            "phone_pair" => {
                let valid = inner.active_pairing.as_ref().is_some_and(|pairing| {
                    pairing.ready()
                        && frame["pairingToken"]
                            .as_str()
                            .is_some_and(|t| sha256_hex(t) == sha256_hex(&pairing.pairing_token))
                });
                drop(inner);
                if !valid {
                    self.remove(
                        id,
                        Some(text_frame(
                            json!({"type":"pair_rejected","reason":"二维码已失效"}),
                        )),
                    );
                    return;
                }
                if let Some(peer) = self.peers.get_mut(&id) {
                    peer.phase = Phase::Pairing;
                }
                handle_pair_request(
                    self.host,
                    self.state,
                    self.generation,
                    &json!({"pairReqId":id.to_string(),"pairCipher":frame["pairCipher"]}),
                );
            }
            "phone_hello" => {
                let phone = frame["phoneId"].as_str().unwrap_or_default();
                let valid = inner.accepts_phone(phone)
                    && inner
                        .secrets
                        .phone_auth_tokens
                        .get(phone)
                        .zip(frame["phoneAuthToken"].as_str())
                        .is_some_and(|(secret, token)| {
                            !secret.is_empty() && sha256_hex(secret) == sha256_hex(token)
                        });
                drop(inner);
                if !valid {
                    self.remove(id, Some(close(4403)));
                    return;
                }
                self.login(
                    id,
                    phone,
                    json!({"type":"hello_ok","protocolVersion":REMOTE_PROTOCOL_VERSION,
                    "roomId":room,"roomEpoch":epoch,"desktopOnline":true}),
                );
            }
            _ => {
                drop(inner);
                self.remove(id, None);
            }
        }
    }

    fn host_frame(&mut self, frame: &Value) {
        let phone = frame["phoneId"].as_str().unwrap_or_default();
        match frame["type"].as_str() {
            Some("register_pairing_token") => {
                let Ok(mut inner) = self.state.lock() else {
                    return;
                };
                if inner.worker_generation == self.generation
                    && inner.confirm_pairing(
                        frame["tokenHash"].as_str().unwrap_or_default(),
                        true,
                        None,
                    )
                {
                    self.host.publish(&inner);
                }
            }
            Some("pair_approve" | "pair_reject") => {
                let Some(id) = frame["pairReqId"].as_str().and_then(|s| s.parse().ok()) else {
                    return;
                };
                if !matches!(self.peers.get(&id).map(|p| &p.phase), Some(Phase::Pairing)) {
                    return;
                }
                if frame["type"] == "pair_reject" {
                    self.remove(
                        id,
                        Some(text_frame(
                            json!({"type":"pair_rejected","reason":frame["reason"]}),
                        )),
                    );
                } else {
                    self.login(
                        id,
                        phone,
                        json!({"type":"pair_ok","phoneId":phone,"pairCipher":frame["pairCipher"]}),
                    );
                }
            }
            Some("revoke_phone") => {
                if let Some(id) = self.online(phone) {
                    self.remove(id, Some(close(4403)));
                }
            }
            Some("cipher") => {
                if let Some(id) = self.online(phone) {
                    // State may have changed after send_phone_payload queued this frame.
                    let allowed = {
                        let Ok(inner) = self.state.lock() else { return };
                        if inner.worker_generation != self.generation {
                            // Stopping the service does not revoke the device.
                            return;
                        }
                        inner.accepts_phone(phone)
                    };
                    if !allowed {
                        self.remove(id, Some(close(4403)));
                    } else if self.peers[&id]
                        .tx
                        .try_send(Message::Text(frame.to_string().into()))
                        .is_err()
                    {
                        // A slow phone must resync, never silently lose a frame.
                        self.remove(id, None);
                    }
                }
            }
            _ => {}
        }
    }
}

fn text_frame(frame: Value) -> Message {
    Message::Text(frame.to_string().into())
}
fn close(code: u16) -> Message {
    Message::Close(Some(CloseFrame {
        code: code.into(),
        reason: "".into(),
    }))
}

async fn pump(
    id: u64,
    mut socket: lan_server::Socket,
    events: mpsc::Sender<(u64, Value)>,
    outbound: mpsc::Receiver<Message>,
    finished: oneshot::Receiver<Option<Message>>,
) -> u64 {
    // A revoke or takeover must not wait behind queued snapshots. Cancel
    // pending reads and writes, even if the phone stopped reading.
    tokio::select! {
        biased;
        result = finished => {
            if let Ok(Some(frame)) = result {
                let _ = timeout(Duration::from_secs(2), socket.send(frame)).await;
            }
        }
        _ = transfer(id, &mut socket, events, outbound) => {}
    }
    id
}

async fn transfer(
    id: u64,
    socket: &mut lan_server::Socket,
    events: mpsc::Sender<(u64, Value)>,
    mut outbound: mpsc::Receiver<Message>,
) {
    let mut deadline = Instant::now() + Duration::from_secs(15);
    let mut authenticated = false;
    loop {
        let reply = tokio::select! {
            _ = tokio::time::sleep_until(deadline) => break,
            message = outbound.recv() => {
                let Some(message) = message else {break};
                if !authenticated {
                    authenticated = true;
                    deadline = Instant::now() + Duration::from_secs(75);
                }
                message
            }
            incoming = socket.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) if text.len() <= REMOTE_MAX_FRAME_BYTES => {
                        if authenticated {deadline = Instant::now() + Duration::from_secs(75);}
                        if authenticated && text == "ping" {Message::Text("pong".into())}
                        else {
                            let Ok(value) = serde_json::from_str(&text) else {break};
                            if events.send((id,value)).await.is_err() {break;}
                            continue;
                        }
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    _ => break,
                }
            }
        };
        if !matches!(
            timeout(Duration::from_secs(8), socket.send(reply)).await,
            Ok(Ok(()))
        ) {
            break;
        }
    }
}

#[cfg(test)]
#[path = "remote_lan_test.rs"]
mod tests;
