import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { executeRuntimeV2ToolWithDeadline: execute } = load("src/store/runtimeV2/executionToolDeadline.ts");
const { getCapsuleLiveActivitySnapshot: activities } = load("src/lib/capsuleLiveActivity.ts");
const { isRuntimeV2LifecycleDeadlineError } = load("src/lib/runtime-v2/index.ts");

const run = { sessionKey: "project:1", sessionEpoch: "epoch", runId: "run", turnId: "turn", attemptId: "a", parentRunId: null };

test("desktop IPC binds Stop to one Mac channel, removes handlers and preserves the original authority", async t => {
  const pending = [], stops = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const platform = Object.getOwnPropertyDescriptor(navigator, "platform");
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else delete globalThis.window;
    if (platform) Object.defineProperty(navigator, "platform", platform);
    else delete navigator.platform;
  });
  Object.defineProperty(globalThis, "window", { value: { __TAURI_INTERNALS__: {} }, configurable: true });
  Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
  const local = createTsModuleLoader({
    "@tauri-apps/api/core": {
      Channel: class { constructor(fn) { this.id = pending.length + 10; this.onmessage = fn; } },
      invoke(cmd, args) {
        assert.equal(cmd, "run_command");
        const promise = Promise.withResolvers();
        pending.push({ ...promise, ...args });
        return promise.promise;
      },
    },
    "@tauri-apps/api/event": { async emit(name) { stops.push(name); } },
  });
  const { runCommand } = local("src/lib/ipc.ts");
  const start = (controller, update) => runCommand("true", undefined, 60000, "/project", undefined, undefined,
    false, 75000, { signal: controller.signal, lifecycleDeadlineUnixMs: 120000, update });
  const first = new AbortController(), second = new AbortController();
  const messages = [];
  const a = start(first, () => assert.fail("wrong owner"));
  const b = start(second, value => messages.push(value));
  assert.equal(pending[0].deadlineUnixMs, 75000);
  assert.equal(pending[0].permissionWatch.lifecycleDeadlineUnixMs, 120000);
  assert.ok(!("fullAccess" in pending[0]));
  pending[1].permissionWatch.updates.onmessage({ waitingFor: "documents", pausedMs: 0 });
  assert.deepEqual(messages, [{ waitingFor: "documents", pausedMs: 0 }]);
  first.abort();
  assert.deepEqual(stops, ["runtime-shell-stop-10"]);
  pending[0].reject(new Error("COMMAND_CANCELED"));
  await assert.rejects(a, /COMMAND_CANCELED/);
  const receipt = { command: "true", stdout: "", stderr: "", success: true, exitCode: 0 };
  pending[1].resolve(receipt);
  assert.deepEqual(await b, receipt);
  second.abort();
  assert.throws(() => start(second, () => {}), /abort/i);
  Object.defineProperty(navigator, "platform", { value: "Linux", configurable: true });
  const other = new AbortController();
  const c = start(other, () => {});
  assert.equal(pending.length, 3);
  assert.ok(!("permissionWatch" in pending[2]));
  pending[2].resolve(receipt);
  await c;
  other.abort();
  assert.deepEqual(stops, ["runtime-shell-stop-10"]);
});

async function fixture(t, lifecycleMs) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const controller = new AbortController();
  const events = [], timeouts = [];
  const answer = Promise.withResolvers();
  let watch;
  let calls = 0;
  const result = execute({
    toolName: "run_command", activity: { toolName: "run_command", target: "private-command", commandKey: "key",
      run, signal: controller.signal },
    lifecycleDeadlineAt: lifecycleMs ? Date.now() + lifecycleMs : undefined,
    onTimeout: (_, source) => timeouts.push(source),
    logStoreEvent: (event, fields) => events.push({ event, ...fields }),
    async task(deadline, current) {
      calls++;
      watch = current;
      assert.equal(deadline, Date.now() + Math.min(lifecycleMs || Infinity, 120_000));
      return answer.promise;
    },
  });
  await Promise.resolve();
  assert.ok(watch);
  return { events, watch, timeouts, controller, result, calls: () => calls, answer,
    advance: (ms, waitingFor, pausedMs) => {
      t.mock.timers.tick(ms);
      if (waitingFor !== undefined) watch.update({ waitingFor, pausedMs });
    } };
}

test("12 minutes of prompt heartbeats permit one successful receipt with no repeated command", async t => {
  const f = await fixture(t);
  f.advance(5_000, "documents", 0);
  assert.equal(activities()[0].systemPermission, "documents");
  for (let i = 1; i <= 180; i++) f.advance(4_000, "documents", i * 4_000);
  assert.equal(f.events.length, 1);
  assert.equal(f.calls(), 1);
  assert.equal(f.watch.signal.aborted, false);
  f.advance(0, null, 720_000);
  assert.equal(activities()[0].systemPermission, undefined);
  f.advance(114_000);
  f.answer.resolve("receipt");
  assert.equal(await f.result, "receipt");
  assert.deepEqual(f.events.map(e => e.state), ["waiting", "ended"]);
  assert.equal(f.events.at(-1).pausedMs, 720_000);
  assert.doesNotMatch(JSON.stringify(f.events), /private-command/);
  assert.deepEqual(f.timeouts, []);
  assert.equal(activities().length, 0);
  f.advance(0, "automation", 720_000);
  assert.equal(f.events.length, 2);
});

test("permission response leaves the original remaining tool budget, not a new full one", async t => {
  const f = await fixture(t);
  const rejected = assert.rejects(f.result, /RUNTIME_V2_TOOL_TIMEOUT/);
  f.advance(100_000, "desktop", 0);
  for (let i = 1; i <= 5; i++) f.advance(4_000, "desktop", i * 4_000);
  f.advance(2_000, null, 22_000);
  f.advance(19_999);
  assert.deepEqual(f.timeouts, []);
  f.advance(1);
  await rejected;
  assert.deepEqual(f.timeouts, ["tool"]);
  assert.ok(f.watch.signal.aborted);
});

test("an explicit Run deadline still wins when the command clock has been paused", async t => {
  const f = await fixture(t, 122_000);
  const rejected = assert.rejects(f.result, isRuntimeV2LifecycleDeadlineError);
  f.advance(115_000, "volumes", 0);
  f.advance(4_000, "volumes", 4_000);
  f.advance(3_000);
  await rejected;
  assert.deepEqual(f.timeouts, ["lifecycle"]);
  assert.equal(activities().length, 0);
});

test("slow tools, invalid observations and a disconnected observer cannot wait indefinitely", async t => {
  const f = await fixture(t);
  const rejected = assert.rejects(f.result, /TOOL_TIMEOUT/);
  f.advance(5_000, "not-a-permission", 0);
  f.advance(0, "documents", 1_000_000);
  assert.equal(f.events.length, 0);
  f.advance(50_000, "other", 0);
  f.advance(12_000);
  assert.equal(activities()[0].systemPermission, undefined);
  assert.deepEqual(f.events.map(e => e.state), ["waiting", "ended"]);
  assert.deepEqual(f.timeouts, []);
  f.advance(65_001);
  await rejected;
  assert.equal(f.timeouts.length, 1);
  assert.equal(f.calls(), 1);
});

test("Stop removes the prompt immediately and late updates never restart a tool", async t => {
  const f = await fixture(t);
  f.advance(4_000, "automation", 0);
  f.controller.abort();
  assert.ok(f.watch.signal.aborted);
  assert.equal(activities().length, 0);
  f.advance(1_000, "desktop", 1_000);
  f.answer.reject(new Error("COMMAND_CANCELED"));
  await assert.rejects(f.result, /COMMAND_CANCELED/);
  assert.deepEqual(f.events.map(e => e.state), ["waiting", "ended"]);
  assert.equal(f.calls(), 1);
});

test("a denial is preserved as a single real failure and never triggers an automatic replay", async t => {
  const f = await fixture(t);
  f.advance(4_000, "downloads", 0);
  const failure = { exitCode: 1, success: false, stderr: "Operation not permitted" };
  f.answer.resolve(failure);
  assert.equal(await f.result, failure);
  f.advance(120_000, null, 1);
  assert.equal(f.calls(), 1);
  assert.equal(activities().length, 0);
  assert.deepEqual(f.events.map(e => e.state), ["waiting", "ended"]);
});
