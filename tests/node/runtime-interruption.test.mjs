import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import os from "node:os";
import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const runtime = load("src/lib/runtime/index.ts");
const { EFFECT_OUTCOME_UNKNOWN, uncertainEffects, repeatsUncertainEffect } = load("src/lib/runtime/effectDispatch.ts");
const { restoreRuntimeV2ExecutionHistory } = load("src/store/runtime/executionProviderHistory.ts");
const { createRuntimeV2LiveExecutionState } = load("src/store/runtime/executionTypes.ts");

function fixture(t, cut) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "runtime-v3-dispatch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, ["tests/node/fixtures/runtime-interrupt.mjs", dir, cut], { encoding: "utf8" });
  assert.equal(result.status, 73, result.stderr);
  let checkpoint = runtime.normalizeRuntimeV2Checkpoint(JSON.parse(fs.readFileSync(join(dir, "ledger.json"), "utf8")).turn);
  assert.ok(checkpoint);
  const run = checkpoint.aggregate.run.identity;
  const original = checkpoint;
  const controller = (options = {}, tool = null) => new runtime.RuntimeV2Controller({
    checkpoint: {
      load: async () => checkpoint,
      append: async input => {
        const receipt = runtime.appendRuntimeV2Checkpoint({ checkpoint, ...input });
        if (receipt.disposition === "committed") checkpoint = receipt.checkpoint;
        return receipt;
      },
    },
    tool: { execute: tool || (async ({ command }) => {
      fs.appendFileSync(join(dir, "effects.txt"), "saved\n");
      return { type: "tool.completed", run, idempotencyKey: command.idempotencyKey, status: "succeeded",
        evidence: [{ id: "E2", target: "npm test", kind: "tool", version: "verified" }], modelContent: "exitCode: 0" };
    }) },
    projection: { publish: async () => {} },
    clockId: { now: Date.now, nextId: scope => scope + "-" + ++ordinal },
  }, checkpoint, options);
  let ordinal = 100;
  return { run, controller, original, current: () => checkpoint,
    replace(events) {
      const aggregate = runtime.replayRuntimeV2Events(events);
      checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate, updatedAt: aggregate.updatedAt, revision: events.length });
    },
    writes: () => fs.existsSync(join(dir, "effects.txt")) ? fs.readFileSync(join(dir, "effects.txt"), "utf8") : "",
  };
}

for (const cut of ["scheduled", "written", "committed"]) test("cold resume after " + cut + " leaves exactly one file effect", async t => {
  const f = fixture(t, cut);
  const restored = f.controller();
  assert.equal(await restored.resumeScheduled(), cut !== "committed");
  assert.equal(await restored.resumeScheduled(), false);
  assert.equal(f.writes(), "saved\n");
  const aggregate = f.current().aggregate;
  assert.equal(aggregate.scheduledCommands.length, 0);
  assert.equal(aggregate.completedCommands.filter(command => command.idempotencyKey === "write").length, 1);
  assert.deepEqual(runtime.replayRuntimeV2Events(aggregate.events), aggregate);
  const live = createRuntimeV2LiveExecutionState();
  restoreRuntimeV2ExecutionHistory(live, aggregate);
  assert.equal(live.messages.at(-1).tool_call_id, "write-call");
  if (cut !== "written") {
    assert.equal(uncertainEffects(aggregate).length, 0);
    assert.equal(live.messages.at(-1).content, "exitCode: 0");
    return;
  }
  assert.equal(uncertainEffects(aggregate).length, 1);
  assert.equal(aggregate.evidence.length, 0);
  assert.match(live.messages.at(-1).content, /may already have run/);
  assert.equal(aggregate.events.at(-1).failureReasonCode, EFFECT_OUTCOME_UNKNOWN);
  const replay = { ...f.original.aggregate.scheduledCommands[0], idempotencyKey: "next",
    payload: { toolName: "run_command", arguments: { command: " npm test ", workdir: "./", description: "retry", timeout_ms: 1000 } } };
  assert.equal(repeatsUncertainEffect(aggregate, replay), true);
  await restored.schedule(replay);
  await restored.resumeScheduled();
  assert.equal(f.current().events.at(-1).failureReasonCode, "effect_replay_blocked");
  assert.equal(f.writes(), "saved\n");
  const independent = { ...replay, idempotencyKey: "another", payload: { toolName: "read_file", arguments: { path: "other.ts" } } };
  let calls = 0;
  const other = f.controller({}, async ({ command }) => {
    calls++;
    return { type: "tool.completed", run: f.run, idempotencyKey: command.idempotencyKey,
      status: "succeeded", evidence: [], effectKind: "observation" };
  });
  await other.schedule(independent);
  await other.resumeScheduled();
  assert.equal(calls, 1);
  const stale = runtime.appendRuntimeV2Checkpoint({ checkpoint: f.current(), owner: aggregate.turn,
    expectedRevision: f.original.revision, event: { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "tool.completed",
      at: Date.now(), sequence: f.original.aggregate.nextSequence, eventId: "late", run: f.run, idempotencyKey: "write", status: "succeeded", evidence: [] } });
  assert.equal(stale.disposition, "conflict");
  await other.finishTerminal("success", "Everything succeeded", "Everything succeeded");
  assert.equal(f.current().aggregate.terminalOutcome.resultKind, "blocked");
  assert.doesNotMatch(JSON.stringify(f.current().aggregate.terminalOutcome), /Everything succeeded/);
  assert.equal(f.current().events.filter(event => event.type === "turn.completed").length, 1);
});

test("legacy schedule without dispatch metadata is unknown, even without a timeline", async t => {
  const f = fixture(t, "scheduled");
  f.replace(f.original.events.map(({ requiresDispatchCommit, ...event }) => event));
  await f.controller().resumeScheduled();
  assert.equal(uncertainEffects(f.current().aggregate).length, 1);
  assert.equal(f.writes(), "");
});

test("pre-fix schedule with requiresDispatchCommit but without dispatchFenceDurable is treated as unknown", async t => {
  const f = fixture(t, "scheduled");
  let sawScheduled = false;
  f.replace(f.original.events.map(event => {
    if (event.type !== "command.scheduled" || event.command?.idempotencyKey !== "write") return event;
    sawScheduled = true;
    assert.equal(event.requiresDispatchCommit, true);
    assert.equal(event.dispatchFenceDurable, true);
    const { dispatchFenceDurable: _removed, ...legacy } = event;
    return legacy;
  }));
  assert.equal(sawScheduled, true);
  await f.controller().resumeScheduled();
  assert.equal(uncertainEffects(f.current().aggregate).length, 1);
  assert.equal(f.writes(), "");
});

test("an aborted owner and an already canceled run never reopen a scheduled effect", async t => {
  const f = fixture(t, "scheduled");
  const signal = AbortSignal.abort();
  assert.equal(await f.controller({ abortSignal: signal }).resumeScheduled(), false);
  assert.equal(await f.controller().resumeScheduled(), false);
  assert.equal(f.current().aggregate.terminalOutcome.resultKind, "canceled");
  assert.equal(f.writes(), "");
});

test("two controllers racing for dispatch can enter the effect port only once", async t => {
  const f = fixture(t, "scheduled");
  const a = f.controller(), b = f.controller();
  const outcomes = await Promise.allSettled([a.resumeScheduled(), b.resumeScheduled()]);
  assert.ok(outcomes.some(item => item.status === "fulfilled" && item.value === true));
  assert.equal(f.writes(), "saved\n");
  assert.equal(f.current().events.filter(event => event.dispatchCommandKey === "write").length, 1);
  assert.equal(f.current().events.filter(event => event.type === "tool.completed").length, 1);
});

test("an adapter dying between its effect and its return does not permit a second attempt", async t => {
  const f = fixture(t, "scheduled");
  let entered = 0;
  const resumed = f.controller({}, async () => { entered++; throw Error("lost connection"); });
  await resumed.resumeScheduled();
  assert.equal(entered, 1);
  assert.equal(uncertainEffects(f.current().aggregate).length, 1);
  assert.equal(await f.controller().resumeScheduled(), false);
  assert.equal(f.writes(), "");
});

test("the legacy migration path preserves a possible dispatch instead of forgetting its effect", async t => {
  const f = fixture(t, "scheduled");
  f.replace(f.original.events.map(({ requiresDispatchCommit, ...event }) => event));
  const controller = f.controller();
  await controller.reobserveAfterLegacyMigration();
  const state = f.current().aggregate;
  assert.equal(state.phase, "observing");
  assert.equal(state.scheduledCommands.length, 0);
  const [prior] = uncertainEffects(state);
  assert.equal(prior.idempotencyKey, "write");
  assert.equal(repeatsUncertainEffect(state, { ...prior, payload: {
    toolName: "run_command", arguments: { command: "npm  test", cwd: state.turn.workspaceKey },
  } }), true);
  assert.equal(repeatsUncertainEffect(state, { ...prior, payload: {
    toolName: "run_command", arguments: { command: "npm test", cwd: "client" },
  } }), false);
  assert.equal(f.writes(), "");
  assert.deepEqual(runtime.replayRuntimeV2Events(state.events), state);
});

test("a new request id and equivalent target spelling cannot replay an interrupted edit", () => {
  const effect = { kind: "execute_tool", idempotencyKey: "lost", payload: {
    toolName: "replace_in_file", arguments: { path: "src/example.ts", search_text: "x", replace_text: "xx" } } };
  const state = { turn: { workspaceKey: "/work" }, events: [
    { type: "command.scheduled", command: effect },
    { type: "command.completed", idempotencyKey: "lost", failureReasonCode: EFFECT_OUTCOME_UNKNOWN },
  ] };
  const attempt = (path, replace_text = "xx") => ({ ...effect, idempotencyKey: "another-id", payload: {
    toolName: effect.payload.toolName, arguments: { file_path: path, search_text: "x", replace_text } } });
  assert.equal(repeatsUncertainEffect(state, attempt("/work/src/example.ts")), true);
  assert.equal(repeatsUncertainEffect(state, attempt("./src/./example.ts")), true);
  assert.equal(repeatsUncertainEffect(state, attempt("src/other.ts")), false);
  assert.equal(repeatsUncertainEffect(state, attempt("src/example.ts", "z")), false);
});
