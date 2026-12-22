// Exercise the socket's lifecycle with a deterministic relay and suspended
// browser timers. The real wire codec has its own remote-control-stream suite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { createTsModuleLoader } from "../../tests/node/tsModuleLoader.mjs";

const { RemoteWsClient } = createTsModuleLoader({
  "./crypto": {
    randomPrefix4: () => new Uint8Array(4),
    base64UrlToBytes: () => new Uint8Array(32),
    encryptCipherFrame: async ({ payload }) => payload,
    decryptCipherFrame: async ({ frame }) => frame,
  },
})(fileURLToPath(new URL("../src/wsClient.ts", import.meta.url)));

test("a Mac permission push tells the phone to check the computer without exposing tool details", async () => {
  const handlers = {}, notifications = [];
  runInNewContext(await readFile(new URL("../public/sw.js", import.meta.url), "utf8"), {
    self: {
      addEventListener(name, handler) { handlers[name] = handler; },
      registration: { async showNotification(title, options) { notifications.push({ title, ...options }); } },
    },
  });
  let task;
  handlers.push({
    data: { json: () => ({ event: "system_permission", seq: 9, toolName: "private", command: "private", area: "documents" }) },
    waitUntil(promise) { task = promise; },
  });
  await task;
  assert.equal(notifications.length, 1);
  const [notice] = notifications;
  assert.match(notice.title, /Mac 授权/);
  assert.match(notice.body, /Mac.*自动继续/);
  assert.equal(notice.data.seq, 9);
  assert.doesNotMatch(JSON.stringify(notice), /private|documents|手机端处理/);
});

const credentials = {
  relayOrigin: "https://relay.example.test", roomId: "wake", phoneId: "phone",
  phoneKeyB64: "fixture", phoneAuthToken: "fixture", roomEpoch: 1, pairedAt: 0,
};
const hello = { type: "hello_ok", protocolVersion: 1, desktopOnline: true };

function fixture(t) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const sockets = [], states = [], saved = [];
  class Socket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;
    sent = [];
    constructor() { sockets.push(this); }
    async open() { this.readyState = 1; await this.onopen(); }
    send(value) { this.sent.push(value === "ping" ? value : JSON.parse(value)); }
    async reply(frame) {
      this.onmessage({ data: frame === "pong" ? frame : JSON.stringify(frame) });
      await setImmediate();
    }
    close(code = 1006) { this.readyState = 3; this.onclose({ code }); }
    types() { return this.sent.map(frame => frame.type ?? frame); }
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  Object.defineProperty(globalThis, "WebSocket", { value: Socket, configurable: true });
  const client = new RemoteWsClient({
    onState: state => states.push(state),
    onPaired: async value => { saved.push(value); },
    onAppMessage() {},
  });
  t.after(() => {
    client.dispose();
    if (previous) Object.defineProperty(globalThis, "WebSocket", previous);
    else delete globalThis.WebSocket;
  });
  return { client, sockets, states, saved, tick: ms => t.mock.timers.tick(ms) };
}

test("foreground probes preserve healthy connections, handshake and pending approvals without replaying commands", async t => {
  const { client, sockets, states, tick } = fixture(t);
  client.connectWithCredentials(credentials);
  const [ws] = sockets;
  client.setPageVisible(true);
  await ws.open();
  client.setPageVisible(true);
  assert.deepEqual(ws.types(), ["phone_hello"]);
  await ws.reply(hello);
  await ws.reply({ type: "peer_presence", desktopOnline: true });
  await client.sendCommand({ type: "stop_generation", commandId: "one" });
  client.setPageVisible(false);
  client.setPageVisible(true);
  client.setPageVisible(true);
  assert.deepEqual(ws.types(), ["phone_hello", "request_snapshot", "stop_generation", "ping"]);
  await ws.reply("pong");
  tick(12_000);
  assert.equal(sockets.length, 1);
  assert.deepEqual(states, ["connecting", "connected"]);
  assert.equal(ws.sent.length, 4);
});

test("half-open sockets reconnect only once on wake, using saved credentials and the last applied sequence", async t => {
  const { client, sockets, states, saved, tick } = fixture(t);
  client.connectWithCredentials(credentials);
  const [ws] = sockets;
  await ws.open();
  await ws.reply(hello);
  client.setLastSnapshotSeq(17);
  client.setPageVisible(true);
  client.setPageVisible(false);
  tick(60_000);
  assert.equal(sockets.length, 1);
  client.setPageVisible(true);
  tick(8_000);
  tick(2_000);
  assert.equal(sockets.length, 2);
  assert.equal(ws.readyState, 3);
  assert.deepEqual(states.slice(-2), ["reconnecting", "connecting"]);
  const next = sockets[1];
  await next.open();
  await next.reply(hello);
  assert.deepEqual(next.types(), ["phone_hello", "request_snapshot"]);
  assert.equal(next.sent[0].lastSeq, 17);
  assert.equal(next.sent[1].lastSeq, 17);
  assert.equal(saved.length, 0);
  client.setPageVisible(true);
  await ws.reply("pong");
  tick(8_000);
  tick(2_000);
  assert.equal(sockets.length, 3, "a late response from the old socket must not acknowledge the new socket");
});

test("a takeover while a probe is pending stays paused until the user requests it", async t => {
  const { client, states, sockets, tick } = fixture(t);
  client.connectWithCredentials(credentials);
  const [ws] = sockets;
  await ws.open();
  await ws.reply(hello);
  client.setPageVisible(true);
  ws.close(4001);
  client.setPageVisible(true);
  await setImmediate();
  client.setPageVisible(true);
  tick(90_000);
  assert.equal(sockets.length, 1);
  assert.equal(states.at(-1), "replaced");
  client.reconnectNow(true);
  assert.equal(sockets.length, 2);
});

test("waking during QR exchange cannot resubmit a single-use token or interrupt persistence", async t => {
  const { client, sockets, saved, tick } = fixture(t);
  client.connectWithPairing({ ...credentials, pairingToken: "single", pairingKeyB64: "fixture" });
  const [ws] = sockets;
  await ws.open();
  client.setPageVisible(false);
  client.setPageVisible(true);
  tick(10_000);
  assert.deepEqual(ws.types(), ["phone_pair"]);
  await ws.reply({ type: "pair_ok", phoneId: credentials.phoneId, pairCipher: { ...credentials, relayProtocolVersion: 1 } });
  await ws.reply({ type: "peer_presence", desktopOnline: true });
  assert.deepEqual(ws.types(), ["phone_pair", "request_snapshot"]);
  assert.equal(saved.length, 1);
  tick(25_000);
  assert.equal(ws.sent.at(-1), "ping");
  await ws.reply("pong");
  tick(10_000);
  assert.equal(sockets.length, 1);
});

test("an offline desktop still has a healthy relay, and no socket is revived after revocation", async t => {
  const { client, sockets, states, tick } = fixture(t);
  client.connectWithCredentials(credentials);
  const [ws] = sockets;
  await ws.open();
  await ws.reply({ ...hello, desktopOnline: false });
  client.setPageVisible(true);
  await ws.reply("pong");
  tick(12_000);
  assert.equal(states.at(-1), "desktop_offline");
  assert.deepEqual(ws.types(), ["phone_hello", "ping"]);
  await ws.reply({ type: "peer_presence", desktopOnline: true });
  assert.deepEqual(ws.types(), ["phone_hello", "ping", "request_snapshot"]);
  client.setPageVisible(true);
  await ws.reply({ type: "revoked" });
  client.setPageVisible(true);
  tick(90_000);
  assert.equal(states.at(-1), "revoked");
  assert.equal(sockets.length, 1);
});
