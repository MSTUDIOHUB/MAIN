import { DurableObject } from "cloudflare:workers";
import {
  constantTimeEqual,
  isValidPhoneId,
  isValidRoomId,
  isValidSha256Hex,
  registrationPolicy,
  sha256Hex,
  verifyInviteCode,
} from "./crypto";
import type { Env, PushEventKind, PushSubscriptionRecord, SocketAttachment } from "./types";
import {
  buildPushNotificationMetadata,
  isAllowedPushEndpoint,
  sendWebPush,
} from "./webpush";

const MAX_FRAME_BYTES = 128 * 1024;
const PROTOCOL_VERSION = 1;
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_CONNECT_ATTEMPTS_PER_MIN = 60;
const MAX_PAIR_ATTEMPTS_PER_MIN = 20;
const MAX_PAIRING_TTL_MS = 5 * 60_000;
const encoder = new TextEncoder();

export class RemoteRoom extends DurableObject<Env> {
  private initialized = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Zero-wakeup heartbeat auto-response under WebSocket Hibernation API.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private ensureSchema(): void {
    if (this.initialized) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_meta (
        room_id TEXT PRIMARY KEY,
        desktop_token_hash TEXT NOT NULL,
        invite_hash TEXT,
        room_epoch INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS paired_phones (
        phone_id TEXT PRIMARY KEY,
        auth_token_hash TEXT NOT NULL,
        name TEXT NOT NULL,
        platform TEXT NOT NULL DEFAULT 'unknown',
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS pairing_tokens (
        token_hash TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        phone_id TEXT PRIMARY KEY,
        endpoint TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rate_limits (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL,
        window_start INTEGER NOT NULL
      );
    `);
    this.initialized = true;
  }

  private maxPhones(): number {
    const parsed = Number(this.env.MAX_PHONES_PER_ROOM || "5");
    return Number.isFinite(parsed) && parsed >= 1 && parsed <= 20 ? Math.floor(parsed) : 5;
  }

  private checkRateLimit(key: string, maxPerWindow: number): boolean {
    const now = Date.now();
    const rows = this.ctx.storage.sql
      .exec("SELECT count, window_start FROM rate_limits WHERE key = ?", key)
      .toArray() as Array<{ count: number; window_start: number }>;

    if (rows.length === 0 || now - rows[0].window_start > RATE_LIMIT_WINDOW_MS) {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO rate_limits (key, count, window_start) VALUES (?, ?, ?)",
        key,
        1,
        now,
      );
      return true;
    }
    const next = rows[0].count + 1;
    this.ctx.storage.sql.exec(
      "UPDATE rate_limits SET count = ? WHERE key = ?",
      next,
      key,
    );
    return next <= maxPerWindow;
  }

  private getRoomMeta(): {
    room_id: string;
    desktop_token_hash: string;
    invite_hash: string | null;
    room_epoch: number;
  } | null {
    const rows = this.ctx.storage.sql
      .exec("SELECT room_id, desktop_token_hash, invite_hash, room_epoch FROM room_meta LIMIT 1")
      .toArray() as Array<{
      room_id: string;
      desktop_token_hash: string;
      invite_hash: string | null;
      room_epoch: number;
    }>;
    return rows[0] || null;
  }

  private getAttachment(ws: WebSocket): SocketAttachment | null {
    const value = ws.deserializeAttachment();
    if (!value || typeof value !== "object") return null;
    return value as SocketAttachment;
  }

  private setAttachment(ws: WebSocket, attachment: SocketAttachment): void {
    ws.serializeAttachment(attachment);
  }

  private getDesktopSocket(): WebSocket | null {
    for (const ws of this.ctx.getWebSockets("desktop")) {
      const att = this.getAttachment(ws);
      if (att?.role === "desktop" && att.authenticated) return ws;
    }
    return null;
  }

  private getOnlinePhones(): Array<{ phoneId: string; ws: WebSocket }> {
    const out: Array<{ phoneId: string; ws: WebSocket }> = [];
    for (const ws of this.ctx.getWebSockets("phone")) {
      const att = this.getAttachment(ws);
      if (att?.role === "phone" && att.authenticated && att.phoneId) {
        out.push({ phoneId: att.phoneId, ws });
      }
    }
    return out;
  }

  private safeSend(ws: WebSocket, payload: unknown): boolean {
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  private broadcastPresence(): void {
    const desktop = this.getDesktopSocket();
    const phones = this.getOnlinePhones();
    const onlinePhoneIds = Array.from(new Set(phones.map((p) => p.phoneId)));
    const payload = {
      type: "peer_presence",
      desktopOnline: desktop !== null,
      onlinePhoneIds,
    };
    if (desktop) this.safeSend(desktop, payload);
    for (const phone of phones) {
      this.safeSend(phone.ws, {
        type: "peer_presence",
        desktopOnline: desktop !== null,
        onlinePhoneIds: [],
      });
    }
  }

  async fetch(request: Request): Promise<Response> {
    this.ensureSchema();
    const url = new URL(request.url);
    const ip = request.headers.get("CF-Connecting-IP") || "local";

    if (url.pathname === "/api/push/subscribe" && request.method === "POST") {
      return this.handlePushSubscribe(request, ip);
    }

    if (url.pathname === "/ws") {
      const upgradeHeader = request.headers.get("Upgrade");
      if (upgradeHeader !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      const roomId = String(url.searchParams.get("roomId") || "").trim();
      const role = String(url.searchParams.get("role") || "").trim();
      if (!isValidRoomId(roomId)) {
        return new Response("Invalid roomId", { status: 400 });
      }
      if (role !== "desktop" && role !== "phone") {
        return new Response("Invalid role", { status: 400 });
      }
      if (!this.checkRateLimit(`ws:${ip}`, MAX_CONNECT_ATTEMPTS_PER_MIN)) {
        return new Response("Rate limit exceeded", { status: 429 });
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      // Tags are immutable in Hibernation API; mutable auth state lives in attachment.
      this.ctx.acceptWebSocket(server, [role]);
      this.setAttachment(server, {
        role: role === "desktop" ? "desktop" : "phone",
        authenticated: false,
      });
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("Not found", { status: 404 });
  }

  private async handlePushSubscribe(request: Request, ip: string): Promise<Response> {
    if (!this.checkRateLimit(`pushsub:${ip}`, 30)) {
      return Response.json({ ok: false, code: "rate_limited" }, { status: 429 });
    }
    const contentLen = Number(request.headers.get("Content-Length") || "0");
    if (contentLen > 8192) {
      return Response.json({ ok: false, code: "payload_too_large" }, { status: 413 });
    }
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return Response.json({ ok: false, code: "invalid_json" }, { status: 400 });
    }

    const phoneId = String(body.phoneId || "").trim();
    const phoneAuthToken = String(body.phoneAuthToken || "").trim();
    const sub = (body.subscription || null) as Record<string, unknown> | null;
    if (!isValidPhoneId(phoneId) || !phoneAuthToken) {
      return Response.json({ ok: false, code: "unauthorized" }, { status: 401 });
    }

    // Read revocation state after the async token digest. No other event may
    // interleave between this check and the subscription write.
    const tokenHash = await sha256Hex(phoneAuthToken);
    const rows = this.ctx.storage.sql
      .exec("SELECT auth_token_hash, revoked_at FROM paired_phones WHERE phone_id = ?", phoneId)
      .toArray() as Array<{ auth_token_hash: string; revoked_at: number | null }>;
    if (rows.length === 0 || rows[0].revoked_at !== null) {
      return Response.json({ ok: false, code: "revoked" }, { status: 403 });
    }
    if (!constantTimeEqual(tokenHash, rows[0].auth_token_hash)) {
      return Response.json({ ok: false, code: "unauthorized" }, { status: 401 });
    }

    if (body.unsubscribe === true) {
      this.ctx.storage.sql.exec("DELETE FROM push_subscriptions WHERE phone_id = ?", phoneId);
      return Response.json({ ok: true, subscribed: false });
    }

    const endpoint = String(sub?.endpoint || "").trim();
    const keys = (sub?.keys || null) as Record<string, unknown> | null;
    const p256dh = String(keys?.p256dh || "").trim();
    const auth = String(keys?.auth || "").trim();
    if (!isAllowedPushEndpoint(endpoint) || !p256dh || !auth) {
      return Response.json({ ok: false, code: "invalid_subscription" }, { status: 400 });
    }

    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO push_subscriptions (phone_id, endpoint, p256dh, auth, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
      phoneId,
      endpoint,
      p256dh,
      auth,
      Date.now(),
    );
    return Response.json({ ok: true, subscribed: true });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.ensureSchema();
    const rawText =
      typeof message === "string" ? message : new TextDecoder().decode(message);
    if (encoder.encode(rawText).byteLength > MAX_FRAME_BYTES) {
      this.safeSend(ws, {
        type: "error",
        code: "frame_too_large",
        message: `Frame exceeds ${MAX_FRAME_BYTES} bytes`,
        fatal: false,
      });
      return;
    }

    let frame: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Expected object");
      }
      frame = parsed as Record<string, unknown>;
    } catch {
      this.safeSend(ws, {
        type: "error",
        code: "invalid_json",
        message: "Malformed JSON frame",
      });
      return;
    }

    const att = this.getAttachment(ws);
    if (!att) {
      ws.close(4400, "missing_attachment");
      return;
    }

    const type = String(frame.type || "");

    if (!att.authenticated) {
      if (att.role === "desktop" && type === "desktop_hello") {
        await this.handleDesktopHello(ws, frame);
        return;
      }
      if (att.role === "phone" && type === "phone_pair") {
        await this.handlePhonePair(ws, frame);
        return;
      }
      if (att.role === "phone" && type === "phone_hello") {
        await this.handlePhoneHello(ws, frame);
        return;
      }
      this.safeSend(ws, {
        type: "error",
        code: "unauthenticated",
        message: "Authenticate first",
        fatal: true,
      });
      ws.close(4401, "unauthenticated");
      return;
    }

    if (att.role === "desktop") {
      await this.handleDesktopFrame(ws, type, frame);
    } else if (att.role === "phone" && att.phoneId) {
      await this.handlePhoneFrame(ws, att.phoneId, type, frame);
    }
  }

  private async handleDesktopHello(
    ws: WebSocket,
    frame: Record<string, unknown>,
  ): Promise<void> {
    const protocolVersion = Number(frame.protocolVersion);
    if (protocolVersion !== PROTOCOL_VERSION) {
      this.safeSend(ws, {
        type: "error",
        code: "protocol_mismatch",
        message: `Expected protocolVersion ${PROTOCOL_VERSION}`,
        fatal: true,
      });
      ws.close(4400, "protocol_mismatch");
      return;
    }

    const roomId = String(frame.roomId || "").trim();
    const desktopToken = String(frame.desktopToken || "").trim();
    const inviteCode = typeof frame.inviteCode === "string" ? frame.inviteCode : undefined;
    if (!isValidRoomId(roomId) || desktopToken.length < 16) {
      this.safeSend(ws, {
        type: "error",
        code: "invalid_credentials",
        message: "Invalid roomId or desktopToken",
        fatal: true,
      });
      ws.close(4401, "invalid_credentials");
      return;
    }

    const policy = registrationPolicy(this.env);
    if (policy.mode === "closed") {
      this.safeSend(ws, {
        type: "error",
        code: "registration_closed",
        message: "Desktop registration is disabled on this relay",
        fatal: true,
      });
      ws.close(4403, "registration_closed");
      return;
    }
    const inviteCheck = await verifyInviteCode(inviteCode, policy);
    if (!inviteCheck.ok) {
      this.safeSend(ws, {
        type: "error",
        code: "invalid_invite_code",
        message: "Invite code required or invalid",
        fatal: true,
      });
      ws.close(4403, "invalid_invite_code");
      return;
    }

    const tokenHash = await sha256Hex(desktopToken);
    const now = Date.now();
    const existing = this.getRoomMeta();
    let roomEpoch = 1;
    if (!existing) {
      this.ctx.storage.sql.exec(
        `INSERT INTO room_meta (room_id, desktop_token_hash, invite_hash, room_epoch, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
        roomId,
        tokenHash,
        inviteCheck.inviteHash,
        now,
        now,
      );
    } else {
      if (
        existing.room_id !== roomId ||
        !constantTimeEqual(existing.desktop_token_hash, tokenHash)
      ) {
        this.safeSend(ws, {
          type: "error",
          code: "room_owner_mismatch",
          message: "Room credentials do not match",
          fatal: true,
        });
        ws.close(4403, "room_owner_mismatch");
        return;
      }
      roomEpoch = existing.room_epoch;
      this.ctx.storage.sql.exec(
        "UPDATE room_meta SET invite_hash = ?, updated_at = ? WHERE room_id = ?",
        inviteCheck.inviteHash,
        now,
        roomId,
      );
    }

    // Close any prior desktop connection for this room.
    for (const other of this.ctx.getWebSockets("desktop")) {
      if (other !== ws) {
        try {
          this.setAttachment(other, { role: "desktop", authenticated: false });
          other.close(4001, "replaced_by_new_desktop");
        } catch {}
      }
    }

    this.setAttachment(ws, { role: "desktop", authenticated: true });
    const onlinePhoneIds = Array.from(new Set(this.getOnlinePhones().map((p) => p.phoneId)));
    this.safeSend(ws, {
      type: "hello_ok",
      protocolVersion: PROTOCOL_VERSION,
      roomId,
      roomEpoch,
      desktopOnline: true,
      onlinePhoneIds,
    });
    this.broadcastPresence();
  }

  private async handlePhonePair(
    ws: WebSocket,
    frame: Record<string, unknown>,
  ): Promise<void> {
    if (!this.checkRateLimit("pair", MAX_PAIR_ATTEMPTS_PER_MIN)) {
      this.safeSend(ws, { type: "pair_rejected", reason: "rate_limited" });
      ws.close(4429, "rate_limited");
      return;
    }

    const protocolVersion = Number(frame.protocolVersion);
    if (protocolVersion !== PROTOCOL_VERSION) {
      this.safeSend(ws, { type: "pair_rejected", reason: "protocol_mismatch" });
      ws.close(4400, "protocol_mismatch");
      return;
    }

    const roomId = String(frame.roomId || "").trim();
    const pairingToken = String(frame.pairingToken || "").trim();
    const pairCipher = frame.pairCipher;
    const meta = this.getRoomMeta();
    if (!meta || meta.room_id !== roomId || !pairingToken || !pairCipher) {
      this.safeSend(ws, { type: "pair_rejected", reason: "invalid_pairing" });
      ws.close(4403, "invalid_pairing");
      return;
    }

    const tokenHash = await sha256Hex(pairingToken);
    const now = Date.now();
    const rows = this.ctx.storage.sql
      .exec("SELECT expires_at, used_at FROM pairing_tokens WHERE token_hash = ?", tokenHash)
      .toArray() as Array<{ expires_at: number; used_at: number | null }>;
    if (rows.length === 0 || rows[0].used_at !== null || rows[0].expires_at <= now) {
      this.safeSend(ws, { type: "pair_rejected", reason: "pairing_token_invalid_or_expired" });
      ws.close(4403, "pairing_token_invalid");
      return;
    }

    const desktop = this.getDesktopSocket();
    if (!desktop) {
      this.safeSend(ws, { type: "pair_rejected", reason: "desktop_offline" });
      ws.close(4404, "desktop_offline");
      return;
    }

    // Consume single-use token atomically before forwarding.
    this.ctx.storage.sql.exec(
      "UPDATE pairing_tokens SET used_at = ? WHERE token_hash = ?",
      now,
      tokenHash,
    );

    const pairReqId = crypto.randomUUID();
    this.setAttachment(ws, {
      role: "pending_pair",
      pairReqId,
      authenticated: false,
    });
    this.safeSend(desktop, {
      type: "phone_pair",
      pairReqId,
      pairCipher,
    });
  }

  private async handlePhoneHello(
    ws: WebSocket,
    frame: Record<string, unknown>,
  ): Promise<void> {
    const protocolVersion = Number(frame.protocolVersion);
    if (protocolVersion !== PROTOCOL_VERSION) {
      this.safeSend(ws, {
        type: "error",
        code: "protocol_mismatch",
        message: `Expected protocolVersion ${PROTOCOL_VERSION}`,
        fatal: true,
      });
      ws.close(4400, "protocol_mismatch");
      return;
    }

    const roomId = String(frame.roomId || "").trim();
    const phoneId = String(frame.phoneId || "").trim();
    const phoneAuthToken = String(frame.phoneAuthToken || "").trim();
    const meta = this.getRoomMeta();
    if (!meta || meta.room_id !== roomId || !isValidPhoneId(phoneId) || phoneAuthToken.length < 16) {
      this.safeSend(ws, {
        type: "error",
        code: "unauthorized",
        message: "Invalid room or phone credentials",
        fatal: true,
      });
      ws.close(4403, "unauthorized");
      return;
    }

    const tokenHash = await sha256Hex(phoneAuthToken);
    const rows = this.ctx.storage.sql
      .exec("SELECT auth_token_hash, revoked_at FROM paired_phones WHERE phone_id = ?", phoneId)
      .toArray() as Array<{ auth_token_hash: string; revoked_at: number | null }>;
    if (rows.length === 0) {
      this.safeSend(ws, { type: "revoked", phoneId });
      ws.close(4403, "unknown_phone");
      return;
    }
    if (rows[0].revoked_at !== null) {
      this.safeSend(ws, { type: "revoked", phoneId });
      ws.close(4403, "revoked");
      return;
    }

    if (!constantTimeEqual(tokenHash, rows[0].auth_token_hash)) {
      this.safeSend(ws, {
        type: "error",
        code: "unauthorized",
        message: "Phone token mismatch",
        fatal: true,
      });
      ws.close(4403, "unauthorized");
      return;
    }

    // Replace previous socket for same phoneId.
    const existingPhones = this.getOnlinePhones();
    for (const entry of existingPhones) {
      if (entry.phoneId === phoneId && entry.ws !== ws) {
        try {
          this.setAttachment(entry.ws, { role: "phone", authenticated: false });
          entry.ws.close(4001, "replaced_by_reconnect");
        } catch {}
      }
    }
    const distinctOtherPhones = new Set(
      existingPhones.filter((p) => p.phoneId !== phoneId).map((p) => p.phoneId),
    );
    if (distinctOtherPhones.size >= this.maxPhones()) {
      this.safeSend(ws, {
        type: "error",
        code: "room_full",
        message: "Maximum online phones reached",
        fatal: true,
      });
      ws.close(4429, "room_full");
      return;
    }

    this.setAttachment(ws, { role: "phone", phoneId, authenticated: true });
    this.safeSend(ws, {
      type: "hello_ok",
      protocolVersion: PROTOCOL_VERSION,
      roomId,
      roomEpoch: meta.room_epoch,
      desktopOnline: this.getDesktopSocket() !== null,
    });
    this.broadcastPresence();
  }

  private registerPairingToken(ws: WebSocket, frame: Record<string, unknown>): void {
    const hash = typeof frame.tokenHash === "string" ? frame.tokenHash.trim().toLowerCase() : "";
    const tokenHash = isValidSha256Hex(hash) ? hash : "";
    const expiresAt = frame.expiresAt;
    const ack = (code?: string) => this.safeSend(ws, {
      type: "register_pairing_token_ack", tokenHash, ok: !code, ...(code ? { code } : {}),
    });
    const now = Date.now();
    if (!tokenHash || typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) {
      ack("invalid_pairing_token");
      return;
    }
    if (expiresAt <= now) {
      ack("pairing_token_invalid_or_expired");
      return;
    }

    try {
      if (!this.getRoomMeta()) {
        ack("room_unavailable");
        return;
      }
      const sql = this.ctx.storage.sql;
      const accepted = this.ctx.storage.transactionSync(() => {
        const [prior] = sql.exec<{ expires_at: number; used_at: number | null }>(
          "SELECT expires_at, used_at FROM pairing_tokens WHERE token_hash = ?", tokenHash,
        ).toArray();
        // A reconnect may repeat an active registration. Never extend its
        // lifetime or make a consumed or superseded QR code usable again.
        if (prior) return prior.used_at === null && prior.expires_at > now;
        sql.exec("DELETE FROM pairing_tokens WHERE expires_at <= ?", now);
        sql.exec("UPDATE pairing_tokens SET used_at = ? WHERE used_at IS NULL", now);
        sql.exec(
          "INSERT INTO pairing_tokens (token_hash, expires_at, used_at) VALUES (?, ?, NULL)",
          tokenHash,
          Math.min(expiresAt, now + MAX_PAIRING_TTL_MS),
        );
        return true;
      });
      ack(accepted ? undefined : "pairing_token_invalid_or_expired");
    } catch {
      ack("pairing_storage_failed");
    }
  }

  private async handleDesktopFrame(
    ws: WebSocket,
    type: string,
    frame: Record<string, unknown>,
  ): Promise<void> {
    if (type === "register_pairing_token") {
      this.registerPairingToken(ws, frame);
      return;
    }
    const meta = this.getRoomMeta();
    if (!meta) return;

    if (type === "pair_approve") {
      const pairReqId = String(frame.pairReqId || "").trim();
      const phoneId = String(frame.phoneId || "").trim();
      const phoneAuthTokenHash = String(frame.phoneAuthTokenHash || "").trim().toLowerCase();
      const name = String(frame.name || "Phone").trim().slice(0, 64) || "Phone";
      const platform = String(frame.platform || "unknown").trim().slice(0, 32) || "unknown";
      const pairCipher = frame.pairCipher;
      if (!pairReqId || !isValidPhoneId(phoneId) || !isValidSha256Hex(phoneAuthTokenHash)) {
        return;
      }

      const targetSocket = this.findPendingPairSocket(pairReqId);
      if (!targetSocket) return;

      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO paired_phones (phone_id, auth_token_hash, name, platform, created_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, NULL)`,
        phoneId,
        phoneAuthTokenHash,
        name,
        platform,
        Date.now(),
      );
      this.setAttachment(targetSocket, {
        role: "phone",
        phoneId,
        authenticated: true,
      });
      this.safeSend(targetSocket, {
        type: "pair_ok",
        phoneId,
        roomEpoch: meta.room_epoch,
        pairCipher,
      });
      this.broadcastPresence();
      return;
    }

    if (type === "pair_reject") {
      const pairReqId = String(frame.pairReqId || "").trim();
      const reason = String(frame.reason || "rejected").slice(0, 128);
      const targetSocket = this.findPendingPairSocket(pairReqId);
      if (targetSocket) {
        this.safeSend(targetSocket, { type: "pair_rejected", reason });
        targetSocket.close(4403, "pair_rejected");
      }
      return;
    }

    if (type === "revoke_phone") {
      const phoneId = String(frame.phoneId || "").trim();
      if (!isValidPhoneId(phoneId)) return;
      const now = Date.now();
      const epoch = Number(frame.epoch);
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          "UPDATE paired_phones SET revoked_at = ? WHERE phone_id = ? AND revoked_at IS NULL",
          now,
          phoneId,
        );
        this.ctx.storage.sql.exec("DELETE FROM push_subscriptions WHERE phone_id = ?", phoneId);
        if (Number.isSafeInteger(epoch) && epoch > meta.room_epoch) {
          this.ctx.storage.sql.exec(
            "UPDATE room_meta SET room_epoch = ?, updated_at = ? WHERE room_id = ?",
            epoch, now, meta.room_id,
          );
        }
      });
      for (const phone of this.getOnlinePhones()) {
        if (phone.phoneId === phoneId) {
          this.safeSend(phone.ws, { type: "revoked", phoneId });
          try {
            this.setAttachment(phone.ws, { role: "phone", authenticated: false });
            phone.ws.close(4403, "revoked");
          } catch {}
        }
      }
      this.safeSend(ws, { type: "revoke_ack", phoneId });
      this.broadcastPresence();
      return;
    }

    if (type === "pairing_required") {
      // Only the authenticated desktop can report this. Forward a fixed
      // status to that phone without changing authorization or stored data.
      for (const phone of this.getOnlinePhones()) {
        if (phone.phoneId === frame.phoneId) {
          this.safeSend(phone.ws, {
            type: "error", code: "pairing_required", fatal: true,
            message: "电脑缺少这台设备的配对密钥，请在 MAIN 的「手机远程控制」中生成新二维码并扫码。",
          });
        }
      }
      return;
    }

    if (type === "rotate_room_epoch") {
      const epoch = Number(frame.epoch);
      if (Number.isSafeInteger(epoch) && epoch > meta.room_epoch) {
        this.ctx.storage.sql.exec(
          "UPDATE room_meta SET room_epoch = ?, updated_at = ? WHERE room_id = ?",
          epoch,
          Date.now(),
          meta.room_id,
        );
      }
      return;
    }

    if (type === "cipher") {
      const phoneId = String(frame.phoneId || "").trim();
      const dir = String(frame.dir || "");
      const fromRole = String(frame.fromRole || "");
      if (dir !== "d2c" || fromRole !== "desktop" || frame.roomId !== meta.room_id) {
        return;
      }
      for (const phone of this.getOnlinePhones()) {
        if (phone.phoneId === phoneId) {
          this.safeSend(phone.ws, frame);
        }
      }
      return;
    }

    if (type === "push_notify") {
      const event = String(frame.event || "") as PushEventKind;
      const allowedEvents = new Set<PushEventKind>([
        "approval_needed",
        "system_permission",
        "plan_review",
        "user_choice",
        "task_done",
        "task_failed",
        "test",
      ]);
      if (!allowedEvents.has(event)) return;
      const seq = Number(frame.seq || 0);
      const badge = typeof frame.badge === "number" ? frame.badge : undefined;
      const toolName = typeof frame.toolName === "string" ? frame.toolName : undefined;
      const payloadJson = buildPushNotificationMetadata({
        event,
        roomId: meta.room_id,
        seq,
        badge,
        toolName,
      });

      const subs = this.ctx.storage.sql
        .exec(
          `SELECT ps.phone_id, ps.endpoint, ps.p256dh, ps.auth, ps.updated_at
           FROM push_subscriptions ps
           JOIN paired_phones pp ON pp.phone_id = ps.phone_id
           WHERE pp.revoked_at IS NULL`,
        )
        .toArray() as unknown as PushSubscriptionRecord[];

      let sent = 0;
      let failed = 0;
      await Promise.all(
        subs.map(async (sub) => {
          try {
            const res = await sendWebPush(this.env, sub, payloadJson);
            if (res.ok) {
              sent += 1;
            } else {
              failed += 1;
              if (res.gone) {
                this.ctx.storage.sql.exec(
                  "DELETE FROM push_subscriptions WHERE phone_id = ?",
                  sub.phone_id,
                );
              }
            }
          } catch {
            failed += 1;
          }
        }),
      );
      const requestId = typeof frame.requestId === "string" ? frame.requestId.slice(0, 80) : undefined;
      this.safeSend(ws, { type: "push_ack", event, requestId, sent, failed });
    }
  }

  private async handlePhoneFrame(
    ws: WebSocket,
    phoneId: string,
    type: string,
    frame: Record<string, unknown>,
  ): Promise<void> {
    const meta = this.getRoomMeta();
    if (!meta) return;

    // Re-check revocation status from SQLite.
    const rows = this.ctx.storage.sql
      .exec("SELECT revoked_at FROM paired_phones WHERE phone_id = ?", phoneId)
      .toArray() as Array<{ revoked_at: number | null }>;
    if (rows.length === 0 || rows[0].revoked_at !== null) {
      this.safeSend(ws, { type: "revoked", phoneId });
      ws.close(4403, "revoked");
      return;
    }

    if (type !== "cipher") return;
    if (
      frame.dir !== "c2d" ||
      frame.fromRole !== "phone" ||
      frame.phoneId !== phoneId ||
      frame.roomId !== meta.room_id
    ) {
      this.safeSend(ws, {
        type: "error",
        code: "invalid_cipher_route",
        message: "Cipher metadata mismatch",
      });
      return;
    }

    const desktop = this.getDesktopSocket();
    if (!desktop) {
      this.safeSend(ws, {
        type: "error",
        code: "desktop_offline",
        message: "Desktop host is offline",
      });
      return;
    }
    this.safeSend(desktop, frame);
  }

  private findPendingPairSocket(pairReqId: string): WebSocket | null {
    for (const ws of this.ctx.getWebSockets("phone")) {
      const att = this.getAttachment(ws);
      if (att?.role === "pending_pair" && att.pairReqId === pairReqId) {
        return ws;
      }
    }
    return null;
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.ensureSchema();
    const att = this.getAttachment(ws);
    if (att?.authenticated) {
      this.setAttachment(ws, { ...att, authenticated: false });
      this.broadcastPresence();
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.ensureSchema();
    try {
      ws.close(1011, "socket_error");
    } catch {}
    const att = this.getAttachment(ws);
    if (att?.authenticated) {
      this.setAttachment(ws, { ...att, authenticated: false });
      this.broadcastPresence();
    }
  }
}
