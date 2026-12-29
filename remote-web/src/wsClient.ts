import { base64UrlToBytes, decryptCipherFrame, encryptCipherFrame, randomPrefix4 } from "./crypto";
import {
  REMOTE_PROTOCOL_VERSION,
  type RemoteAppDesktopToPhone,
  type RemoteAppPhoneToDesktop,
  type RemoteCipherFrame,
} from "./protocol";
import { RemoteFrameAssembler, splitRemotePayload } from "../../src/lib/remoteControl/framing";
import type { PairedCredentials } from "./storage";

export type ConnectionState =
  | "unpaired"
  | "pairing"
  | "connecting"
  | "connected"
  | "desktop_offline"
  | "reconnecting"
  | "replaced"
  | "pair_retry"
  | "rescan"
  | "revoked"
  | "error";

export interface PairingHashParams {
  relayOrigin: string;
  roomId: string;
  pairingToken: string;
  pairingKeyB64: string;
}

export function extractAndClearPairingHash(): PairingHashParams | null {
  const hash = window.location.hash;
  if (!hash || hash.length < 2) return null;
  const params = new URLSearchParams(hash.slice(1));
  const roomId = (params.get("r") || "").trim();
  const pairingToken = (params.get("t") || "").trim();
  const pairingKeyB64 = (params.get("pk") || "").trim();
  if (!roomId || !pairingToken || !pairingKeyB64) return null;

  // Clear fragment immediately so pairing secrets never linger in history/screenshots.
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  return {
    relayOrigin: window.location.origin,
    roomId,
    pairingToken,
    pairingKeyB64,
  };
}

export function toWsUrl(relayOrigin: string, roomId: string): string {
  const parsed = new URL(relayOrigin);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  parsed.pathname = "/ws";
  parsed.search = "";
  parsed.hash = "";
  parsed.searchParams.set("roomId", roomId);
  parsed.searchParams.set("role", "phone");
  return parsed.toString();
}

export function detectMobilePlatform(): string {
  const ua = navigator.userAgent || "";
  if (/iPhone|iPad|iPod/i.test(ua)) return "iOS";
  if (/Android/i.test(ua)) return "Android";
  if (/Mac/i.test(ua)) return "macOS";
  if (/Win/i.test(ua)) return "Windows";
  return "Web";
}

export function isIosSafariWithoutStandalone(): boolean {
  const ua = navigator.userAgent || "";
  const isIos = /iPhone|iPad|iPod/i.test(ua);
  const standalone =
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true ||
    window.matchMedia("(display-mode: standalone)").matches;
  return isIos && !standalone;
}

export async function registerWebPush(creds: PairedCredentials): Promise<{ ok: boolean; message: string }> {
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    return {
      ok: false,
      message: isIosSafariWithoutStandalone()
        ? "iOS 16.4+ 请先点底部「分享 → 添加到主屏幕」，从主屏幕打开后再开启锁屏通知。"
        : "当前浏览器不支持 Web Push 推送。",
    };
  }
  const keyResp = await fetch(`${creds.relayOrigin}/api/push/vapid-public-key`);
  if (!keyResp.ok) {
    return { ok: false, message: "无法获取中继服务器的推送公钥。" };
  }
  const { publicKey } = (await keyResp.json()) as { publicKey?: string };
  if (!publicKey) {
    return { ok: false, message: "中继服务器尚未配置 VAPID 推送密钥（可先使用 Bark / ntfy）。" };
  }
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    return { ok: false, message: "通知权限未授权。" };
  }
  const reg = await navigator.serviceWorker.ready;
  const sub =
    (await reg.pushManager.getSubscription()) ||
    (await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: (() => {
        const bytes = base64UrlToBytes(publicKey);
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      })(),
    }));
  const subJson = sub.toJSON();
  const postResp = await fetch(
    `${creds.relayOrigin}/api/push/subscribe?roomId=${encodeURIComponent(creds.roomId)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        phoneId: creds.phoneId,
        phoneAuthToken: creds.phoneAuthToken,
        subscription: subJson,
      }),
    },
  );
  if (!postResp.ok) {
    return { ok: false, message: "推送订阅登记失败。" };
  }
  return { ok: true, message: "锁屏推送已开启（仅含状态提醒，不含代码与命令正文）。" };
}

export interface RemoteWsClientCallbacks {
  onState: (state: ConnectionState, message?: string) => void;
  onPaired: (creds: PairedCredentials) => Promise<void>;
  onAppMessage: (msg: RemoteAppDesktopToPhone) => void;
}

export class RemoteWsClient {
  private ws: WebSocket | null = null;
  private creds: PairedCredentials | null = null;
  private pairing: PairingHashParams | null = null;
  private outboundSeq = Date.now() * 100;
  private lastInboundSeq = 0;
  private noncePrefix = randomPrefix4();
  private pingTimer?: ReturnType<typeof setInterval>;
  private probeTimer?: ReturnType<typeof setTimeout>;
  private pageVisible = true;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private handshakeTimer?: ReturnType<typeof setTimeout>;
  private backoffMs = 1000;
  private disposed = false;
  private paused = false;
  private desktopOnline = false;
  private lastKnownSnapshotSeq = 0;
  private notificationSeq?: number;
  private outbound = Promise.resolve();
  private readonly assembler = new RemoteFrameAssembler();

  constructor(private readonly callbacks: RemoteWsClientCallbacks) {}

  setLastSnapshotSeq(seq: number) {
    this.lastKnownSnapshotSeq = seq;
  }

  connectWithPairing(params: PairingHashParams) {
    this.pairing = params;
    this.creds = null;
    this.openSocket();
  }

  connectWithCredentials(creds: PairedCredentials) {
    this.creds = creds;
    this.pairing = null;
    this.openSocket();
  }

  reconnectNow(manual = false) {
    if (this.disposed || (!manual && this.paused) || (!this.creds && !this.pairing)) return;
    if (this.ws?.readyState === WebSocket.OPEN) {
      if (manual && this.creds) this.openSocket();
      else if (this.pingTimer !== undefined) this.ping(this.ws);
      return;
    }
    // Let the close event decide whether a replaced tab can reconnect.
    if (!this.ws || (manual && this.ws.readyState !== WebSocket.CONNECTING)) this.openSocket();
  }

  setPageVisible(visible: boolean) {
    this.pageVisible = visible;
    if (visible) this.reconnectNow();
    else this.clearProbe();
  }

  private clearProbe() {
    clearTimeout(this.probeTimer);
    this.probeTimer = undefined;
  }

  // A mobile browser can report OPEN even after losing the underlying
  // connection. The relay answers ping itself, even when the host is offline.
  // Start only after authentication, never while a QR or hello is in flight.
  private startHeartbeat(ws: WebSocket) {
    this.pingTimer = setInterval(() => this.ping(ws), 25_000);
  }

  private ping(ws: WebSocket) {
    if (this.ws !== ws || ws.readyState !== WebSocket.OPEN || this.probeTimer !== undefined) return;
    if (this.pageVisible) {
      this.probeTimer = setTimeout(() => {
        // A pending close may be 4001 (another tab took over). Its close
        // handler, not a timeout, must decide whether to reconnect.
        if (this.ws === ws && ws.readyState === WebSocket.OPEN) this.interrupted(false);
      }, 8_000);
    }
    try {
      ws.send("ping");
    } catch {
      if (this.pageVisible && this.ws === ws && ws.readyState === WebSocket.OPEN) this.interrupted(false);
    }
  }

  openNotification(seq: number) {
    if (!Number.isSafeInteger(seq) || seq <= 0) return;
    this.notificationSeq = seq;
    if (this.desktopOnline) void this.requestSnapshot();
  }

  async requestSnapshot(lastSeq = 0) {
    const notificationSeq = this.notificationSeq;
    const sent = await this.sendCommand({ type: "request_snapshot", lastSeq, notificationSeq });
    if (sent && this.notificationSeq === notificationSeq) this.notificationSeq = undefined;
    return sent;
  }

  dispose() {
    this.disposed = true;
    this.closeSocket();
    this.creds = null;
    this.pairing = null;
  }

  private closeSocket() {
    const ws = this.ws;
    this.ws = null;
    this.desktopOnline = false;
    clearInterval(this.pingTimer);
    this.pingTimer = undefined;
    this.clearProbe();
    clearTimeout(this.handshakeTimer);
    clearTimeout(this.reconnectTimer);
    this.assembler.reset();
    try { ws?.close(); } catch { /* Already closed */ }
  }

  private pause(state: ConnectionState, message: string) {
    this.paused = true;
    this.closeSocket();
    if (state === "rescan") this.pairing = null;
    this.callbacks.onState(state, message);
  }

  private interrupted(pairSent: boolean) {
    this.closeSocket();
    if (this.disposed) return;
    if (this.pairing) {
      if (pairSent) {
        this.pause("rescan", "未收到配对结果。二维码可能已使用，请在电脑端检查设备并生成新的二维码。");
      } else {
        this.pause("pair_retry", "无法连接，请检查网络和电脑端远程控制状态后重试。");
      }
      return;
    }
    if (!this.creds) return;
    this.callbacks.onState("reconnecting");
    const delay = this.backoffMs + Math.floor(Math.random() * 400);
    this.backoffMs = Math.min(this.backoffMs * 2, 15_000);
    this.reconnectTimer = setTimeout(() => this.openSocket(), delay);
  }

  private async presence(online: boolean) {
    if (this.desktopOnline === online && online) return;
    this.desktopOnline = online;
    this.callbacks.onState(online ? "connected" : "desktop_offline");
    if (online) await this.requestSnapshot(this.lastKnownSnapshotSeq);
    else this.assembler.reset();
  }

  private openSocket() {
    this.closeSocket();
    if (this.disposed) return;
    const auth = this.pairing ?? this.creds;
    if (!auth) return;
    this.paused = false;
    this.noncePrefix = randomPrefix4();
    this.callbacks.onState(this.pairing ? "pairing" : "connecting");

    let ws: WebSocket;
    try {
      ws = new WebSocket(toWsUrl(auth.relayOrigin, auth.roomId));
    } catch {
      this.interrupted(false);
      return;
    }
    this.ws = ws;
    let pairSent = false;
    this.handshakeTimer = setTimeout(() => {
      if (this.ws === ws) this.interrupted(pairSent);
    }, 30_000);
    ws.onopen = async () => {
      if (this.ws !== ws) return;
      try {
        const pairing = this.pairing;
        if (pairing) {
          const pairCipher = await encryptCipherFrame({
            secret: base64UrlToBytes(pairing.pairingKeyB64),
            roomId: pairing.roomId,
            fromRole: "phone",
            phoneId: "pairing",
            dir: "c2d",
            seq: 1,
            epoch: 0,
            noncePrefix: randomPrefix4(),
            pairing: true,
            payload: {
              pairingToken: pairing.pairingToken,
              phoneName: `${detectMobilePlatform()} 浏览器`,
              platform: detectMobilePlatform(),
            },
          });
          if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
          ws.send(JSON.stringify({
            type: "phone_pair",
            protocolVersion: REMOTE_PROTOCOL_VERSION,
            roomId: pairing.roomId,
            pairingToken: pairing.pairingToken,
            pairCipher,
          }));
          pairSent = true;
        } else if (this.creds) {
          ws.send(JSON.stringify({
            type: "phone_hello",
            protocolVersion: REMOTE_PROTOCOL_VERSION,
            roomId: this.creds.roomId,
            phoneId: this.creds.phoneId,
            phoneAuthToken: this.creds.phoneAuthToken,
            lastSeq: this.lastKnownSnapshotSeq,
          }));
        }
      } catch {
        if (this.ws === ws) {
          if (this.pairing) this.pause("rescan", "无法读取配对信息，请重新生成二维码。");
          else this.interrupted(false);
        }
      }
    };

    // Web Crypto resolves asynchronously. Preserve wire order across pairing,
    // presence, multipart messages and the final close event for this socket.
    let inbound = Promise.resolve();
    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      this.clearProbe();
      if (event.data === "pong") return;
      inbound = inbound.then(async () => {
        if (this.ws !== ws) return;
        const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
        await this.receive(ws, frame);
      }).catch(() => {
        if (this.ws !== ws) return;
        if (this.pairing) this.pause("rescan", "配对结果无效，请重新生成二维码。");
        else if (this.desktopOnline) {
          this.assembler.reset();
          void this.requestSnapshot();
        }
      });
    };

    ws.onclose = event => {
      void inbound.then(() => {
        if (this.ws !== ws) return;
        if (event.code === 4001) {
          this.pause("replaced", "此设备在另一个页面连接。接管后，另一个页面会暂停。");
        } else if (event.code === 4403 && this.creds) {
          this.dispose();
          this.callbacks.onState("revoked");
        } else {
          this.interrupted(pairSent);
        }
      });
    };
  }

  private async receive(ws: WebSocket, frame: Record<string, unknown>) {
    if (frame.type === "pair_ok" && this.pairing) {
      const pairing = this.pairing;
      const plain = await decryptCipherFrame<PairedCredentials & { relayProtocolVersion: number }>({
        secret: base64UrlToBytes(pairing.pairingKeyB64),
        expectedRoomId: pairing.roomId,
        expectedFromRole: "desktop",
        expectedPhoneId: "pairing",
        expectedDir: "d2c",
        minSeqExclusive: 0,
        pairing: true,
        frame: frame.pairCipher as RemoteCipherFrame,
      });
      if (this.ws !== ws) return;
      if (plain.relayProtocolVersion !== REMOTE_PROTOCOL_VERSION ||
          plain.roomId !== pairing.roomId || plain.phoneId !== frame.phoneId) {
        this.pause("rescan", "配对信息不匹配，请更新客户端后重新扫码。");
        return;
      }
      clearTimeout(this.handshakeTimer);
      const creds: PairedCredentials = {
        relayOrigin: pairing.relayOrigin,
        roomId: plain.roomId,
        phoneId: plain.phoneId,
        phoneKeyB64: plain.phoneKeyB64,
        phoneAuthToken: plain.phoneAuthToken,
        roomEpoch: plain.roomEpoch,
        pairedAt: Date.now(),
      };
      try {
        await this.callbacks.onPaired(creds);
      } catch {
        if (this.ws === ws) this.pause("rescan", "浏览器无法保存配对信息。请允许网站存储，在电脑移除此设备后重新扫码。");
        return;
      }
      if (this.ws !== ws) return;
      this.creds = creds;
      this.pairing = null;
      this.startHeartbeat(ws);
      this.lastInboundSeq = 0;
      this.backoffMs = 1000;
      await this.presence(true);
      return;
    }

    if (frame.type === "pair_rejected") {
      if (frame.reason === "desktop_storage_failed") {
        this.pause("rescan", "电脑未保存配对信息，请检查桌面端凭据存储及写入权限后重新扫码。");
      } else if (frame.reason === "desktop_offline") {
        this.pause("pair_retry", "电脑端离线，恢复连接后可重试配对。");
      } else {
        this.pause("rescan", `配对被拒绝，请重新扫码（${String(frame.reason || "二维码已失效")}）`);
      }
      return;
    }
    if (frame.type === "revoked") {
      this.dispose();
      this.callbacks.onState("revoked");
      return;
    }
    if (frame.type === "error") {
      if (frame.code === "pairing_required" && this.creds && !this.pairing) {
        // The relay still knows this browser, but the desktop cannot open
        // this pairing. Keep saved credentials until a new pairing succeeds.
        this.pause("rescan", "电脑缺少这台设备的配对密钥，请在 MAIN 的「手机远程控制」中生成新二维码并扫码。");
        return;
      }
      if (frame.fatal === true || this.pairing) {
        this.pause(this.pairing ? "rescan" : "error", String(frame.message || frame.code || "连接错误"));
      }
      return;
    }
    if (!this.creds) return;
    if (frame.type === "hello_ok") {
      if (this.pingTimer !== undefined) return;
      clearTimeout(this.handshakeTimer);
      if (frame.protocolVersion !== REMOTE_PROTOCOL_VERSION) {
        this.pause("error", "协议版本不匹配，请更新手机端或桌面端");
        return;
      }
      this.backoffMs = 1000;
      this.startHeartbeat(ws);
      if (typeof frame.roomEpoch === "number") this.creds.roomEpoch = frame.roomEpoch;
      this.lastInboundSeq = 0;
      await this.presence(frame.desktopOnline === true);
    } else if (frame.type === "peer_presence") {
      await this.presence(frame.desktopOnline === true);
    } else if (frame.type === "cipher") {
      if (!this.desktopOnline) return;
      const payload = await decryptCipherFrame<RemoteAppDesktopToPhone>({
        secret: base64UrlToBytes(this.creds.phoneKeyB64),
        expectedRoomId: this.creds.roomId,
        expectedFromRole: "desktop",
        expectedPhoneId: this.creds.phoneId,
        expectedDir: "d2c",
        minSeqExclusive: this.lastInboundSeq,
        pairing: false,
        frame: frame as unknown as RemoteCipherFrame,
      }).catch(() => null);
      // Invalid or replayed ciphertext is not a synchronization request.
      if (!payload || this.ws !== ws) return;
      this.lastInboundSeq = Number(frame.seq);
      const message = this.assembler.accept(payload);
      if (message) this.callbacks.onAppMessage(message);
    }
  }

  sendCommand(cmd: RemoteAppPhoneToDesktop): Promise<boolean> {
    const { ws, creds } = this;
    if (!creds || !ws || !this.desktopOnline || ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve(false);
    }
    const send = this.outbound.then(async () => {
      const secret = base64UrlToBytes(creds.phoneKeyB64);
      for (const payload of splitRemotePayload(cmd)) {
        if (this.ws !== ws || !this.desktopOnline || ws.readyState !== WebSocket.OPEN) return false;
        this.outboundSeq = Math.max(this.outboundSeq + 1, Date.now() * 100);
        const frame = await encryptCipherFrame({
          secret,
          roomId: creds.roomId,
          fromRole: "phone",
          phoneId: creds.phoneId,
          dir: "c2d",
          seq: this.outboundSeq,
          epoch: creds.roomEpoch,
          noncePrefix: this.noncePrefix,
          pairing: false,
          payload,
        });
        if (this.ws !== ws || !this.desktopOnline || ws.readyState !== WebSocket.OPEN) return false;
        ws.send(JSON.stringify(frame));
      }
      return true;
    }).catch(() => false);
    this.outbound = send.then(() => {});
    return send;
  }
}
