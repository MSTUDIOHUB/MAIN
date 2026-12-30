import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const path = name => fileURLToPath(new URL("../../" + name, import.meta.url));
const desktop = createTsModuleLoader();
const browser = createTsModuleLoader();
const { RemoteStream } = desktop(path("src/lib/remoteControl/stream.ts"));
const { RemoteFrameAssembler, splitRemotePayload } = desktop(path("src/lib/remoteControl/framing.ts"));
const { RemoteNotifications } = desktop(path("src/lib/remoteControl/notifications.ts"));
const { extractDiffDetailForTask } = desktop(path("src/lib/remoteControl/projector.ts"));
const { REMOTE_MAX_FRAME_BYTES, REMOTE_PROTOCOL_VERSION } = desktop(path("src/lib/remoteControl/protocol.ts"));
const { RemoteWsClient } = browser(path("remote-web/src/wsClient.ts"));
const { encryptCipherFrame, decryptCipherFrame, bytesToBase64Url, randomPrefix4 } = browser(path("remote-web/src/crypto.ts"));

const target = { workspaceKey: "/work", sessionKey: "/work:1", sessionEpoch: "epoch-1" };
const longReplies = ["甲", "乙", "丙"].map((value, i) => ({
  id: i + 1, type: "agent", content: value.repeat(12_000),
}));
const request = {
  kind: "tool_permission", title: "Write", sessionKey: target.sessionKey,
  requestId: "request", taskId: 10, turnId: "turn", runId: "run", status: "pending",
  toolName: "write_file", target: "index.ts", risk: "write",
};

function projection(taskFlow, overrides = {}) {
  return {
    currentWorkspace: target.workspaceKey,
    currentSessionId: 1, currentSessionKey: target.sessionKey, sessionTarget: target,
    sessionsByWorkspace: { "/work": [{ id: 1, title: "Work" }] },
    workspaces: [], models: [], taskFlow,
    activeActionRequest: null, planMarkdown: null, planArtifacts: [],
    canGuide: false, guidanceTarget: null, stopTarget: null,
    isGenerating: false, agentStatus: "idle", reasoningDisplay: "hidden",
    language: "zh", hasPersistingEntry: false, ...overrides,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test("128 KiB wire limit preserves three long Chinese replies, pending approval, single-line Diff and phone commands",
  { timeout: 10_000 }, async t => {
    // Use both real application endpoints with the browser wire codec in place
    // of the native Tauri transport. Check the fully serialized envelopes.
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const roomId = "r".repeat(96);
    const phoneId = "p".repeat(96);
    const received = [];
    const ready = deferred();
    const complete = deferred();
    const commands = [];
    let socket;
    const original = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
    class Loopback {
      static OPEN = 1;
      readyState = 1;
      constructor() { socket = this; }
      send(data) {
        const frame = JSON.parse(data);
        if (frame.type === "phone_hello") {
          this.onmessage({ data: JSON.stringify({
            type: "hello_ok", protocolVersion: REMOTE_PROTOCOL_VERSION,
            desktopOnline: true, roomEpoch: 1,
          }) });
        } else if (frame.type === "cipher") {
          commands.push(data);
          ready.resolve();
        }
      }
      close() { this.readyState = 3; }
    }
    Object.defineProperty(globalThis, "WebSocket", { value: Loopback, configurable: true });
    const phone = new RemoteWsClient({
      onState() {},
      onAppMessage(message) {
        received.push(message);
        if (message.type === "command_ack") complete.resolve();
      },
    });
    t.after(() => {
      phone.dispose();
      if (original) Object.defineProperty(globalThis, "WebSocket", original);
      else delete globalThis.WebSocket;
    });
    phone.connectWithCredentials({
      relayOrigin: "https://relay.example.test", roomId, phoneId, roomEpoch: 1,
      phoneKeyB64: bytesToBase64Url(secret), phoneAuthToken: "fixture-only", pairedAt: 0,
    });
    await socket.onopen();
    await ready.promise;
    const prefix = randomPrefix4();
    let seq = Date.now() * 100;
    let chunks = 0;
    const stream = new RemoteStream(async payload => {
      if (payload.type === "chunk") chunks++;
      const data = JSON.stringify(await encryptCipherFrame({
        secret, roomId, phoneId, fromRole: "desktop", dir: "d2c", seq: ++seq,
        epoch: 1, noncePrefix: prefix, pairing: false, payload,
      }));
      assert.ok(Buffer.byteLength(data) <= REMOTE_MAX_FRAME_BYTES);
      socket.onmessage({ data });
      return 1;
    });
    const longLine = "折叠📱".repeat(24_000);
    const diff = extractDiffDetailForTask([{
      type: "tool", id: 4, diff: { path: "a.ts", old: "before", new: longLine },
    }], 4);
    const writes = await Promise.all([
      stream.publish(() => projection(longReplies, { activeActionRequest: request })),
      stream.send({ type: "diff_detail", target, taskId: 4, ok: true, diff }),
      stream.send({ type: "command_ack", commandId: "barrier", ok: true }),
    ]);
    assert.deepEqual(writes, [true, true, true]);
    await complete.promise;
    assert.ok(chunks >= 4);
    assert.deepEqual(received.map(m => m.type), ["snapshot", "diff_detail", "command_ack"]);
    assert.deepEqual(received[0].blocks.map(b => b.content), longReplies.map(b => b.content));
    assert.equal(received[0].activeActionRequest.identity.requestId, request.requestId);
    assert.equal(received[1].diff.lines.find(line => line.type === "added").text, longLine);

    const big = {
      type: "send_instruction", target, commandId: "big", clientSubmissionId: "input",
      text: "验证", images: ["data:image/png;base64," + "A".repeat(192_000)],
    };
    const small = { type: "request_diff", target, taskId: 4 };
    assert.deepEqual(await Promise.all([phone.sendCommand(big), phone.sendCommand(small)]), [true, true]);
    const assembler = new RemoteFrameAssembler();
    const accepted = [];
    let lastSeq = 0;
    assert.ok(commands.length > 3);
    for (const wire of commands) {
      assert.ok(Buffer.byteLength(wire) <= REMOTE_MAX_FRAME_BYTES);
      const frame = JSON.parse(wire);
      const part = await decryptCipherFrame({
        secret, expectedRoomId: roomId, expectedPhoneId: phoneId, expectedFromRole: "phone",
        expectedDir: "c2d", minSeqExclusive: lastSeq, pairing: false, frame,
      });
      lastSeq = frame.seq;
      const message = assembler.accept(part);
      if (message) accepted.push(message);
    }
    assert.deepEqual(accepted, [{ type: "request_snapshot", lastSeq: 0 }, big, small]);
  });

test("a revoked grant stops an in-progress snapshot and the next delivery starts from a safe baseline", async () => {
  const frames = [];
  let allowed = true;
  const stream = new RemoteStream(async frame => {
    frames.push(frame);
    allowed = false;
    return 1;
  });
  assert.equal(await stream.publish(() => projection(longReplies), false, () => allowed), false);
  assert.equal(await stream.publish(() => projection([], { sessionTarget: null, currentSessionKey: null })), true);
  assert.deepEqual(frames.map(f => f.type), ["chunk", "snapshot"]);
  assert.deepEqual(frames[1].blocks, []);
  assert.equal(frames[1].seq, 1);
});

test("changes in workspace grants and transcript order propagate even without new content", async () => {
  const frames = [];
  const stream = new RemoteStream(async frame => { frames.push(frame); return 1; });
  const blocks = [{ type: "agent", content: "answer", id: 5 }, { type: "user", content: "question", id: 8 }];
  await stream.publish(() => projection(blocks, { capabilities: ["files"] }));
  await stream.publish(() => projection(blocks.toReversed(), { capabilities: [] }));
  assert.deepEqual(frames[1].blockOrder, [8, 5]);
  assert.deepEqual(frames[1].capabilities, []);
  assert.equal(frames[1].upsertBlocks, undefined);
});

test("missing, foreign, malformed and expired partial frames cannot dispatch a command", t => {
  const command = { type: "send_instruction", commandId: "cmd", target, text: "好".repeat(58_000) };
  const chunks = splitRemotePayload(command);
  assert.ok(chunks.length >= 3);
  const assembler = new RemoteFrameAssembler();
  for (const bad of [
    chunks[2], { ...chunks[1], id: "another" }, { ...chunks[1], count: 10_000 },
    { ...chunks[1], data: "?" }, { ...chunks[1], index: 1.5 },
  ]) {
    assert.equal(assembler.accept(chunks[0]), null);
    assert.throws(() => assembler.accept(bad));
    assert.throws(() => assembler.accept(chunks[1]), "a rejected transfer must discard its buffer");
  }
  assert.equal(assembler.accept(chunks[0]), null);
  assembler.reset();
  assert.throws(() => assembler.accept(chunks[1]));
  assert.equal(assembler.accept(chunks[0]), null);
  const future = Date.now() + 121_000;
  const clock = t.mock.method(Date, "now", () => future);
  assert.throws(() => assembler.accept(chunks[1]));
  clock.mock.restore();
  const output = chunks.map(chunk => assembler.accept(chunk)).filter(Boolean);
  assert.deepEqual(output, [command]);
});

test("a zero delivery or failed mid-stream send leaves the peer's successful sequence untouched", async () => {
  const assembled = new RemoteFrameAssembler();
  const accepted = [];
  let fail = true;
  const stream = new RemoteStream(async frame => {
    if (fail && frame.index === 1) return 0;
    const message = assembled.accept(frame);
    if (message) accepted.push(message);
    return 1;
  });
  const read = () => projection(longReplies);
  assert.equal(await stream.publish(read), false);
  assert.equal(accepted.length, 0);
  fail = false;
  assert.equal(await stream.publish(read), true);
  assert.equal(accepted[0].seq, 1);
  const updated = () => projection(longReplies.map(b => ({ ...b, content: "新".repeat(12_000) })));
  fail = true;
  assert.equal(await stream.publish(updated), false);
  assert.equal(accepted.length, 1);
  fail = false;
  assert.equal(await stream.publish(updated), true);
  assert.equal(accepted[1].baseSeq, 1);
  assert.equal(accepted[1].seq, 2);
  assert.equal(accepted[1].upsertBlocks.length, 3);
  assert.equal(await stream.publish(updated), true);
  assert.equal(accepted.length, 2);
});

test("invalidation drops a pending old-session transfer and queue before publishing the new session", async () => {
  const started = deferred();
  const gate = deferred();
  const frames = [];
  const stream = new RemoteStream(async frame => {
    frames.push(frame);
    if (frames.length === 1) {
      started.resolve();
      await gate.promise;
    }
    return 1;
  });
  const first = stream.publish(() => projection(longReplies));
  const stale = stream.send({ type: "command_ack", commandId: "old", ok: true });
  await started.promise;
  stream.invalidate();
  const fresh = stream.publish(() => projection([]));
  gate.resolve();
  assert.deepEqual(await Promise.all([first, stale, fresh]), [false, false, true]);
  assert.deepEqual(frames.map(frame => frame.type), ["chunk", "snapshot"]);
  assert.equal(frames[1].seq, 1);
  await stream.publish(() => projection([], { sessionTarget: { ...target, sessionEpoch: "epoch-2" } }));
  assert.equal(frames[2].type, "snapshot");
  assert.equal(frames[2].sessionTarget.sessionEpoch, "epoch-2");
});

test("targeted full refresh and delayed publication cannot consume another phone's final delta or approval", async () => {
  const messagesA = [];
  const messagesB = [];
  const started = deferred();
  const gate = deferred();
  const a = new RemoteStream(async frame => {
    if (frame.seq === 2) {
      started.resolve();
      await gate.promise;
    }
    messagesA.push(frame);
    return 1;
  });
  const b = new RemoteStream(async frame => { messagesB.push(frame); return 1; });
  let current = projection([{ type: "agent", id: 1, content: "partial" }]);
  const read = () => current;
  await Promise.all([a.publish(read), b.publish(read)]);
  const refreshA = a.publish(read, true);
  await started.promise;
  current = projection([{ type: "agent", id: 1, content: "FINAL" }], { activeActionRequest: request });
  await b.publish(read, true);
  const publishA = a.publish(read);
  gate.resolve();
  await Promise.all([refreshA, publishA, b.publish(read)]);
  assert.deepEqual(messagesA.map(m => m.type), ["snapshot", "snapshot", "delta"]);
  assert.deepEqual(messagesB.map(m => m.type), ["snapshot", "snapshot"]);
  assert.equal(messagesA[2].baseSeq, messagesA[1].seq);
  assert.equal(messagesA[2].upsertBlocks[0].content, "FINAL");
  assert.equal(messagesB[1].blocks[0].content, "FINAL");
  for (const messages of [messagesA, messagesB]) {
    assert.equal(messages.at(-1).activeActionRequest.requestId, request.requestId);
  }
  current = projection([{ type: "agent", id: 1, content: "FINAL" }]);
  await Promise.all([a.publish(read), b.publish(read)]);
  assert.equal(messagesA.at(-1).baseSeq, 3);
  assert.equal(messagesB.at(-1).baseSeq, 2);
  assert.equal(messagesB.at(-1).activeActionRequest, null);
});

test("desktop controller retries zero deliveries automatically and a reconnecting peer cannot suppress the final reply", async t => {
  const listeners = new Map();
  const sent = { a: [], b: [] };
  let state = projection([{ type: "agent", id: 1, content: "partial" }]);
  let notify;
  let attemptsA = 0;
  const load = createTsModuleLoader({
    "@tauri-apps/api/event": {
      async listen(name, callback) {
        listeners.set(name, callback);
        return () => listeners.delete(name);
      },
    },
    "@tauri-apps/api/core": {
      async invoke(name, args) {
        if (name === "remote_control_get_state") return { enabled: true, onlinePhoneIds: ["a", "b"] };
        if (name !== "remote_control_send_payload") return;
        const { targetPhoneId, payload } = args;
        if (targetPhoneId === "a" && ++attemptsA === 1) return 0;
        sent[targetPhoneId].push(payload);
        return 1;
      },
    },
    "./useAppStore": { useAppStore: {
      subscribe(callback) { notify = callback; return () => {}; },
      getState: () => ({ getCurrentSessionKey: () => null, runtimeBySessionKey: {} }),
    } },
    "./remoteAccess": { subscribeRemoteAccess: () => () => {}, isRemoteWorkspaceAllowed: () => true,
      remoteAccessRevision: () => 0, clearRemoteGrants() {} },
    "./remoteSessionHost": { readProjectableState: () => state, createRemoteSessionHost: () => ({}) },
    "./remoteWorkbench": {},
  });
  const { mountRemoteControlController } = load(path("src/store/remoteControlController.ts"));
  const previous = globalThis.window;
  globalThis.window = { __TAURI_INTERNALS__: {} };
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const dispose = mountRemoteControlController({});
  t.after(dispose);
  await tick(0);
  const online = (...onlinePhoneIds) => listeners.get("remote-control-presence")({ payload: { onlinePhoneIds } });
  // An existing host may already have published presence before JS mounted.
  await tick(0);
  assert.equal(attemptsA, 1);
  assert.equal(sent.a.length, 0);
  assert.equal(sent.b[0].blocks[0].content, "partial");
  await tick(1000);
  assert.equal(attemptsA, 2);
  assert.equal(sent.a[0].seq, 1);
  assert.equal(sent.b.length, 1);
  online("b");
  state = projection([{ type: "agent", id: 1, content: "FINAL" }], { activeActionRequest: request });
  notify();
  await tick(0);
  online("a", "b");
  await tick(0);
  assert.equal(sent.a.at(-1).blocks[0].content, "FINAL");
  await tick(1000);
  assert.equal(sent.b.at(-1).upsertBlocks[0].content, "FINAL");
  assert.equal(sent.b.at(-1).baseSeq, sent.b[0].seq);
  for (const frames of Object.values(sent)) {
    assert.equal(frames.at(-1).activeActionRequest.requestId, request.requestId);
  }
  const count = sent.b.length;
  listeners.get("remote-control-status")({ payload: { enabled: false } });
  state = projection([]);
  notify();
  online("b");
  await tick(1000);
  assert.equal(sent.b.length, count);
  listeners.get("remote-control-status")({ payload: { enabled: true, onlinePhoneIds: ["b"] } });
  await tick(0);
  assert.equal(sent.b.at(-1).type, "snapshot");
  assert.deepEqual(sent.b.at(-1).blocks, []);
});

function marker(status, terminalResultKind, runId = "run") {
  return {
    currentTurnId: "turn", conversationTurns: [{ id: "turn" }],
    harnessRunMarker: { sessionKey: target.sessionKey, turnId: "turn", runId, status, terminalResultKind },
    isGenerating: status === "running",
  };
}

test("disabling the connection clears in-flight run observations before it is reenabled", () => {
  const events = [];
  const tracker = new RemoteNotifications(event => events.push(event));
  tracker.observe(target.sessionKey, marker("running"));
  tracker.reset();
  tracker.observe(target.sessionKey, marker("completed", "success"));
  assert.deepEqual(events, []);
});

test("only matching, observed success and failure notify, never cancellation, partial, blocked, replay or switching", () => {
  for (const kind of ["success", "error", "canceled", "partial", "blocked"]) {
    const events = [];
    const tracker = new RemoteNotifications((event, owner) => events.push([event, owner]));
    const start = marker("running");
    const end = marker("completed", kind);
    tracker.observe(target.sessionKey, end);
    tracker.observe(target.sessionKey, start);
    tracker.observe("/work:2", { currentTurnId: null, conversationTurns: [], isGenerating: false });
    tracker.observe(target.sessionKey, marker("paused"));
    assert.equal(events.length, 0);
    tracker.observe(target.sessionKey, end);
    tracker.observe(target.sessionKey, start);
    tracker.observe(target.sessionKey, end);
    const event = { success: "task_done", error: "task_failed" }[kind];
    assert.deepEqual(events, event ? [[event, target.sessionKey]] : [], kind);
  }
});

test("outcome-only runs respect cancellation and do not turn an idle transition into success", () => {
  for (const kind of ["success", "error", "canceled", "partial", "blocked", "aborted"]) {
    const events = [];
    const tracker = new RemoteNotifications(event => events.push(event));
    const activity = { isGenerating: true, currentTurnId: "turn", conversationTurns: [{ id: "turn" }] };
    tracker.observe(target.sessionKey, activity);
    tracker.observe(target.sessionKey, { ...activity, isGenerating: false });
    assert.deepEqual(events, []);
    tracker.observe(target.sessionKey, {
      ...activity, isGenerating: false,
      conversationTurns: [{ id: "turn", runtimeOutcome: {
        runId: "run", status: kind === "aborted" ? "aborted" : "completed", resultKind: kind,
      } }],
    });
    const event = { success: "task_done", error: "task_failed" }[kind];
    assert.deepEqual(events, event ? [event] : [], kind);
  }
});

test("an explicit error marker is a failed run even without a projected outcome", () => {
  const events = [];
  const tracker = new RemoteNotifications(event => events.push(event));
  tracker.observe(target.sessionKey, marker("running"));
  tracker.observe(target.sessionKey, marker("error", "error"));
  tracker.observe(target.sessionKey, marker("error", "error"));
  assert.deepEqual(events, ["task_failed"]);
});

test("a late terminal marker from the previous run cannot consume the current run's notification", () => {
  const events = [];
  const tracker = new RemoteNotifications(event => events.push(event));
  tracker.observe(target.sessionKey, marker("running", null, "new"));
  tracker.observe(target.sessionKey, marker("completed", "success", "old"));
  assert.deepEqual(events, []);
  tracker.observe(target.sessionKey, marker("completed", "success", "new"));
  assert.deepEqual(events, ["task_done"]);
});

test("a pending decision notifies its session once even if both views replay it", () => {
  const events = [];
  const tracker = new RemoteNotifications((...event) => events.push(event));
  const runtime = { ...marker("paused"), activeActionRequest: request };
  tracker.observe("/work:2", runtime);
  tracker.observe(target.sessionKey, runtime);
  tracker.observe(target.sessionKey, runtime);
  tracker.observe(target.sessionKey, { ...runtime, activeActionRequest: { ...request, status: "resolved" } });
  tracker.observe(target.sessionKey, { ...runtime, activeActionRequest: { ...request, requestId: "next" } });
  assert.deepEqual(events, [
    ["approval_needed", target.sessionKey, request.toolName],
    ["approval_needed", target.sessionKey, request.toolName],
  ]);
});

test("manual changes reach the phone without store writes and a catalog query cannot block stop", async t => {
  const listeners = new Map();
  const sent = [];
  const catalog = deferred();
  const stopped = [];
  const run = { sessionKey: target.sessionKey, sessionEpoch: target.sessionEpoch,
    turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
  const store = { currentWorkspace: target.workspaceKey, planLifecycle: target, getCurrentSessionKey: () => null, runtimeBySessionKey: {} };
  let selected = null;
  let notify;
  const read = () => projection([], { engineManual: { selected, paused: null }, stopTarget: run });
  const load = createTsModuleLoader({
    "@tauri-apps/api/event": { async listen(name, fn) { listeners.set(name, fn); return () => listeners.delete(name); } },
    "@tauri-apps/api/core": { async invoke(name, input) {
      if (name !== "remote_control_send_payload") return;
      sent.push(input.payload);
      return 1;
    } },
    "../lib/engineManualBinding": { subscribeWorkspaceEngineManual(fn) { notify = fn; return () => { notify = null; }; } },
    "./useAppStore": { useAppStore: { subscribe: () => () => {}, getState: () => store } },
    "./remoteAccess": { subscribeRemoteAccess: () => () => {}, isRemoteWorkspaceAllowed: () => true, remoteAccessRevision: () => 0 },
    "./remoteSessionHost": {
      readProjectableState: read, readRemoteSessionState: () => store,
      createRemoteSessionHost: () => ({ getState: read, stopGeneration: () => stopped.push("run") }),
    },
    "./remoteWorkbench": { runRemoteWorkbench: () => catalog.promise, checkWorkbenchAccess() {}, isWorkbenchMutation: () => false },
  });
  const before = globalThis.window;
  globalThis.window = { __TAURI_INTERNALS__: {} };
  t.after(() => { if (before === undefined) delete globalThis.window; else globalThis.window = before; });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tick = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); };
  const dispose = load(path("src/store/remoteControlController.ts")).mountRemoteControlController({});
  t.after(dispose);
  await tick(0);
  listeners.get("remote-control-presence")({ payload: { onlinePhoneIds: ["a"] } });
  await tick(0);
  assert.equal(sent.at(-1).engineManual.selected, null);
  selected = "unity6";
  notify();
  await tick(0);
  await tick(1000);
  assert.equal(sent.at(-1).type, "delta");
  assert.equal(sent.at(-1).engineManual.selected, "unity6");
  const send = payload => listeners.get("remote-control-command")({ payload: { phoneId: "a", payload } });
  send({ type: "workbench", target, action: { kind: "engineManual" }, commandId: "query" });
  send({ type: "stop_generation", target: run, commandId: "stop" });
  await tick(0);
  assert.deepEqual(stopped, ["run"]);
  assert.equal(sent.at(-1).commandId, "stop");
  catalog.resolve({ kind: "engineManual", selected, paused: null, presets: [] });
  await tick(0);
  assert.equal(sent.at(-1).commandId, "query");
  assert.equal(sent.at(-1).result.selected, selected);
});
