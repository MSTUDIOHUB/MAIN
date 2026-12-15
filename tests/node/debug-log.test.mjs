import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";
import { parseAgentRuntimeLogLine } from "../../scripts/analyze-agent-runtime-log.mjs";

const load = createTsModuleLoader();
const { selectStoreLogData, resolveStoreEventLogLevel, RUNTIME_V2_SLOW_CHECKPOINT_MS } = load("src/lib/storeLogLevel.ts");
const owner = { turnId: "t", runId: "r", commandKey: "request-1" };

test("routine model scheduling is available on demand, while slow returns and durable evidence stay visible", () => {
  const start = "runtime_v2_model_schedule_committed";
  const end = "runtime_v2_model_schedule_projection_returned";
  const fast = { ...owner, elapsedMs: RUNTIME_V2_SLOW_CHECKPOINT_MS - 1 };
  const slow = { ...owner, elapsedMs: RUNTIME_V2_SLOW_CHECKPOINT_MS };
  assert.equal(selectStoreLogData(start, owner, false), null);
  assert.equal(selectStoreLogData(end, fast, false), null);
  assert.equal(selectStoreLogData(start, owner, true), owner);
  assert.equal(selectStoreLogData(end, fast, true), fast);
  assert.equal(selectStoreLogData(end, slow, false), slow);
  assert.equal(resolveStoreEventLogLevel(end, slow), "warn");
  assert.equal(selectStoreLogData(end, owner, false), owner, "missing timing is not proof of a fast return");
  for (const name of ["runtime_v2_ledger_committed", "runtime_v2_provider_request_timing",
    "runtime_v2_tool_execution_completed", "runtime_v2_projection_skipped", "runtime_v2_execute_infrastructure_failure"]) {
    assert.equal(selectStoreLogData(name, owner, false), owner);
  }
});

test("routine timeline diagnostics omit repeated keys without mutating the receipt or hiding child and final counts", () => {
  const name = "runtime_v2_projection_published";
  const data = { ...owner, audience: "timeline", storeDisposition: "projected", projectionId: "p",
    dedupeKey: "repeated-key", dedupeKeyChars: 12, timelineRecordCount: 4, subagentRecordCount: 1 };
  const { dedupeKey, dedupeKeyChars, ...compact } = data;
  assert.deepEqual(selectStoreLogData(name, Object.freeze(data), false), compact);
  assert.equal(selectStoreLogData(name, data, true), data);
  for (const receipt of [{ ...data, audience: "final" }, { ...data, storeDisposition: "deduped" }]) {
    assert.equal(selectStoreLogData(name, receipt, false), receipt);
  }
});

test("oversized structured diagnostics remain parseable after the native UTF-8 byte limit", async t => {
  const calls = [];
  const fake = createTsModuleLoader({
    "@tauri-apps/api/core": { invoke: async (name, data) => calls.push({name, data}) },
    "@tauri-apps/api/event": {},
  });
  const previous = globalThis.window;
  globalThis.window = { localStorage: { getItem: () => null, setItem() {} } };
  t.after(() => { if (previous) globalThis.window = previous; else delete globalThis.window; });
  const { appendDebugLog, getLocalDebugLogText } = fake("src/lib/debugLog.ts");
  const event = "store.runtime_v2_projection_published";
  for (const [value, count] of [["界", 4], ["x", 12]]) {
    appendDebugLog("info", event, {
      ...Object.fromEntries(Array.from({ length: count }, (_, i) => ["large" + i, value.repeat(900)])),
      ...owner, audience: "final", projectionId: "p", storeDisposition: "projected",
      resultKind: "partial", apiKey: "private-sentinel", reason: "missing validation",
    });
    const { name, data } = calls.at(-1);
    assert.equal(name, "append_debug_log");
    assert.ok(Buffer.byteLength(data.message) <= 8000);
    assert.doesNotMatch(data.message, /private-sentinel/);
    const parsed = parseAgentRuntimeLogLine("[100.00] [info] [" + event + "] " + data.message);
    assert.ok(parsed);
    assert.deepEqual([parsed.payload.turnId, parsed.payload.runId, parsed.payload.commandKey,
      parsed.payload.audience, parsed.payload.resultKind, parsed.payload.reason, parsed.payload.logTruncated],
      ["t", "r", "request-1", "final", "partial", "missing validation", true]);
  }
  appendDebugLog("info", event, { ...owner, token: "secret-sentinel", elapsedMs: 3 });
  assert.deepEqual(JSON.parse(calls.at(-1).data.message), { ...owner, token: "[REDACTED]", elapsedMs: 3 });
  assert.doesNotMatch(getLocalDebugLogText(), /private-sentinel|secret-sentinel/);
});

test("a burst of routine diagnostics reads the browser ring once and flushes in order", t => {
  let reads = 0;
  const writes = [];
  const previous = globalThis.window;
  globalThis.window = { localStorage: {
    getItem() { reads++; return writes.at(-1) ?? null; },
    setItem(_, value) { writes.push(value); },
  } };
  t.after(() => { if (previous) globalThis.window = previous; else delete globalThis.window; });
  const { appendDebugLog, getLocalDebugLogText } = createTsModuleLoader({
    "@tauri-apps/api/core": {}, "@tauri-apps/api/event": {},
  })("src/lib/debugLog.ts");
  for (let i = 0; i < 160; i++) appendDebugLog("info", "sample", { i }, { persistToRust: false });
  assert.equal(getLocalDebugLogText().split("\n").length, 160);
  assert.equal(reads, 1);
  assert.equal(writes.length, 1);
  appendDebugLog("warn", "slow", { elapsedMs: 300 }, { persistToRust: false });
  assert.equal(writes.length, 2, "warnings remain immediately available");
  const ring = JSON.parse(writes.at(-1));
  assert.equal(ring.length, 160);
  assert.equal(JSON.parse(ring[0].message).i, 1);
  assert.equal(ring.at(-1).source, "slow");
});

test("Plan and Execute measure publication time separately from the scheduling receipt", async t => {
  const runtime = load("src/lib/runtime-v2/index.ts");
  const { PlanLedger } = load("src/store/runtimeV2/planLedger.ts");
  let clock = 1000;
  t.mock.method(Date, "now", () => clock);
  const turn = { turnId: "turn", sessionKey: "/fixture:1", sessionEpoch: "epoch", workspaceKey: "/fixture", clientSubmissionId: "input" };
  const run = { turnId: "turn", runId: "run", sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, attemptId: "attempt", parentRunId: null };
  for (const strategy of ["plan", "execute"]) {
    const aggregate = runtime.replayRuntimeV2Events([
      { type: "turn.admitted", turn, strategy, objective: "Test scheduling", constraints: [], acceptanceCriteria: [] },
      { type: "run.started", run, phase: strategy === "plan" ? "planning" : "observing" },
    ].map((event, sequence) => ({ ...event, sequence, schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      eventId: "e" + sequence, at: sequence + 1 })));
    let snapshot = runtime.createRuntimeV2Checkpoint({ aggregate, revision: 2, updatedAt: 2 });
    const checkpoint = { async append(request) {
      const result = runtime.appendRuntimeV2Checkpoint({ ...request, checkpoint: snapshot });
      snapshot = result.checkpoint;
      if (request.event.type === "command.scheduled") clock += 100;
      return result;
    } };
    const projection = { async publish({ audience }) {
      if (audience === "capsule_live") clock += 310;
    } };
    let serial = 0;
    const clockId = { now: () => clock, nextId: () => "next-" + (++serial) };
    const logs = [];
    const logEvent = (event, data) => logs.push({ event, data });
    const command = strategy === "plan"
      ? await new PlanLedger(turn, checkpoint, projection, snapshot, logEvent).schedule(run, "request_model", { mode: "plan" })
      : runtime.decideNextCommands(aggregate)[0];
    if (strategy === "execute") {
      await new runtime.RuntimeV2Controller({ checkpoint, projection, clockId }, snapshot, { logEvent }).schedule(command);
    }
    const recorded = logs.find(({event}) => event === "runtime_v2_model_schedule_projection_returned");
    assert.deepEqual(recorded?.data, { turnId: "turn", runId: "run", commandKey: command.idempotencyKey, elapsedMs: 310 });
  }
});
