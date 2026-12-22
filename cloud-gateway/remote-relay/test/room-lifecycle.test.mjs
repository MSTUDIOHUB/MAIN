import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const roomId = "rm_local_room_12345";
const phoneId = "ph_local_phone_12345";
const phoneAuthToken = "test-only-phone-auth-token";
const digest = (value) => createHash("sha256").update(value).digest("hex");

async function localRoom(t, bindings = { ALLOW_OPEN_REGISTRATION: "true" }) {
  const worker = await build({
    entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url))],
    bundle: true,
    write: false,
    format: "esm",
    external: ["cloudflare:workers"],
  });
  const room = new Miniflare(convertV4MiniflareOptions({
    workers: [{
      name: "remote-room-test",
      modules: true,
      script: worker.outputFiles[0].text,
      compatibilityDate: "2026-01-01",
      durableObjects: { REMOTE_ROOM: { className: "RemoteRoom", useSQLite: true } },
      bindings,
      outboundService: () => { throw new Error("External requests forbidden in relay tests"); },
    }],
  }));
  t.after(() => room.dispose());
  return room;
}

async function connect(room, role) {
  const url = `http://localhost/ws?roomId=${roomId}&role=${role}`;
  const response = await room.dispatchFetch(url, { headers: { Upgrade: "websocket" } });
  assert.equal(response.status, 101);
  const socket = response.webSocket;
  const inbox = [];
  const listeners = new Set();
  socket.addEventListener("message", ({ data }) => {
    inbox.push(JSON.parse(data));
    for (const notify of listeners) notify();
  });
  socket.accept();
  return {
    send: (frame) => socket.send(JSON.stringify(frame)),
    close: () => socket.close(1000, "done"),
    wait(type, matches = () => true) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(check);
          reject(new Error(`Missing ${type} on ${role}`));
        }, 3500);
        function check() {
          const i = inbox.findIndex(frame => frame.type === type && matches(frame));
          if (i >= 0) {
            clearTimeout(timer);
            listeners.delete(check);
            resolve(inbox.splice(i, 1)[0]);
          }
        }
        listeners.add(check);
        check();
      });
    },
  };
}

async function desktopHello(room, inviteCode, errorCode) {
  const desktop = await connect(room, "desktop");
  desktop.send({
    type: "desktop_hello", protocolVersion: 1, roomId,
    desktopToken: "test-only-desktop-token", inviteCode,
  });
  if (errorCode) {
    const error = await desktop.wait("error");
    assert.equal(error.code, errorCode);
    assert.equal(error.fatal, true);
    return;
  }
  const hello = await desktop.wait("hello_ok");
  return { desktop, hello };
}

async function register(desktop, pairingToken, options = {}) {
  const tokenHash = digest(pairingToken);
  desktop.send({
    type: "register_pairing_token",
    tokenHash, expiresAt: options.expiresAt ?? Date.now() + 30_000,
  });
  const receipt = await desktop.wait("register_pairing_token_ack");
  assert.deepEqual(receipt, {
    type: "register_pairing_token_ack", tokenHash, ok: !options.error,
    ...(options.error ? { code: options.error } : {}),
  });
}

test("health reports the real registration policy and desktop hello enforces it", async t => {
  for (const [mode, bindings] of [
    ["closed", {}],
    ["closed", { ALLOW_OPEN_REGISTRATION: "false", RELAY_INVITE_CODES: " , " }],
    ["open", { ALLOW_OPEN_REGISTRATION: "true", RELAY_INVITE_CODES: " , " }],
    ["invite", { RELAY_INVITE_CODES: "example-one, example-two" }],
    ["invite", { ALLOW_OPEN_REGISTRATION: "true", RELAY_INVITE_CODES: "example-two" }],
  ]) {
    const room = await localRoom(t, bindings);
    const response = await room.dispatchFetch("http://localhost/health");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), {
      ok: true, service: "main-remote-relay", protocolVersion: 1,
      registrationMode: mode, inviteRequired: mode === "invite",
    });
    if (mode === "closed") {
      await desktopHello(room, undefined, "registration_closed");
    } else if (mode === "invite") {
      await desktopHello(room, undefined, "invalid_invite_code");
      await desktopHello(room, "incorrect", "invalid_invite_code");
      (await desktopHello(room, "example-two")).desktop.close();
    } else {
      (await desktopHello(room)).desktop.close();
    }
  }
});

test("a QR receipt confirms a usable code, reconnection preserves it and replacing it invalidates the older one", async t => {
  const room = await localRoom(t);
  const first = await desktopHello(room);
  await register(first.desktop, "first");
  const { desktop } = await desktopHello(room);
  await register(desktop, "first");
  desktop.send({ type: "register_pairing_token", tokenHash: "invalid", expiresAt: Date.now() + 30_000 });
  assert.deepEqual(await desktop.wait("register_pairing_token_ack"), {
    type: "register_pairing_token_ack", tokenHash: "", ok: false, code: "invalid_pairing_token",
  });
  const error = "pairing_token_invalid_or_expired";
  await register(desktop, "expired", { expiresAt: Date.now() - 1, error });
  await register(desktop, "second");
  await register(desktop, "first", { error });
  const pair = async pairingToken => {
    const phone = await connect(room, "phone");
    phone.send({ type: "phone_pair", protocolVersion: 1, roomId, pairingToken, pairCipher: {} });
    return phone;
  };
  for (const token of ["first", "expired"]) {
    const phone = await pair(token);
    assert.equal((await phone.wait("pair_rejected")).reason, error);
  }
  const current = await pair("second");
  const { pairReqId } = await desktop.wait("phone_pair");
  desktop.send({ type: "pair_reject", pairReqId, reason: "test_cleanup" });
  await current.wait("pair_rejected");
  await register(desktop, "second", { error });
  desktop.close();
});

async function subscribe(room) {
  const response = await room.dispatchFetch(`http://localhost/api/push/subscribe?roomId=${roomId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      phoneId, phoneAuthToken,
      subscription: {
        endpoint: "https://push.example.invalid/test",
        keys: { p256dh: "test", auth: "test" },
      },
    }),
  });
  return response.status;
}

test("real SQLite room confirms removals, excludes revoked phones, and reports Web Push counts", async t => {
  const room = await localRoom(t);
  const first = await desktopHello(room);
  const pairingToken = "test-only-pairing-token";
  await register(first.desktop, pairingToken);
  const phone = await connect(room, "phone");
  phone.send({ type: "phone_pair", protocolVersion: 1, roomId, pairingToken, pairCipher: {} });
  const pair = await first.desktop.wait("phone_pair");
  first.desktop.send({
    type: "pair_approve", pairReqId: pair.pairReqId, phoneId,
    phoneAuthTokenHash: digest(phoneAuthToken), pairCipher: {},
  });
  await phone.wait("pair_ok");
  assert.equal(await subscribe(room), 200);
  first.desktop.send({ type: "push_notify", event: "test", requestId: "before" });
  // Missing VAPID configuration fails the one local subscription, never calls a provider.
  assert.deepEqual(await first.desktop.wait("push_ack"), {
    type: "push_ack", event: "test", requestId: "before", sent: 0, failed: 1,
  });
  first.desktop.close();
  await phone.wait("peer_presence", frame => !frame.desktopOnline);

  const { desktop, hello } = await desktopHello(room);
  assert.deepEqual(hello.onlinePhoneIds, [phoneId]);
  desktop.send({ type: "revoke_phone", phoneId, epoch: 2 });
  await phone.wait("revoked");
  await desktop.wait("revoke_ack", frame => frame.phoneId === phoneId);
  await desktop.wait("peer_presence", frame => frame.onlinePhoneIds.length === 0);
  // A lost acknowledgement must permit safe replay.
  desktop.send({ type: "revoke_phone", phoneId, epoch: 2 });
  await desktop.wait("revoke_ack", frame => frame.phoneId === phoneId);
  assert.equal(await subscribe(room), 403);
  desktop.send({ type: "push_notify", event: "test", requestId: "after" });
  assert.deepEqual(await desktop.wait("push_ack"), {
    type: "push_ack", event: "test", requestId: "after", sent: 0, failed: 0,
  });
  desktop.send({ type: "push_notify", event: "system_permission", requestId: "mac-wait", seq: 11 });
  assert.deepEqual(await desktop.wait("push_ack"), {
    type: "push_ack", event: "system_permission", requestId: "mac-wait", sent: 0, failed: 0,
  });
  const stale = await connect(room, "phone");
  stale.send({ type: "phone_hello", protocolVersion: 1, roomId, phoneId, phoneAuthToken });
  await stale.wait("revoked");
  const reconnected = await desktopHello(room);
  assert.equal(reconnected.hello.roomEpoch, 2);
  assert.deepEqual(reconnected.hello.onlinePhoneIds, []);
  reconnected.desktop.close();
});

test("desktop storage failure rejects pairing and reconnect cannot revive the consumed QR code", async t => {
  const room = await localRoom(t);
  const { desktop } = await desktopHello(room);
  const pairingToken = "failed-pairing-token";
  const request = { type: "phone_pair", protocolVersion: 1, roomId, pairingToken, pairCipher: {} };
  await register(desktop, pairingToken);
  const phone = await connect(room, "phone");
  phone.send(request);
  const { pairReqId } = await desktop.wait("phone_pair");
  desktop.send({ type: "pair_reject", pairReqId, reason: "desktop_storage_failed" });
  assert.equal((await phone.wait("pair_rejected")).reason, "desktop_storage_failed");
  await register(desktop, pairingToken, { error: "pairing_token_invalid_or_expired" });
  const retry = await connect(room, "phone");
  retry.send(request);
  assert.equal((await retry.wait("pair_rejected")).reason, "pairing_token_invalid_or_expired");
  assert.equal(await subscribe(room), 403);
  desktop.close();
});
