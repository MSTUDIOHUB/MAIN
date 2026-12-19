import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const runtime = load("src/lib/runtime-v2/index.ts");
const { runtimeV2NovelExecutionObservationSequences } = load("src/lib/runtime-v2/executionObservationProgress.ts");
const turn = { workspaceKey: "/sandbox", sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submit", turnId: "turn" };
const run = { ...turn, runId: "run", parentRunId: null, attemptId: "attempt" };
const target = "src/report.js";
const version = "sha256-" + "a".repeat(64);

function fixture() {
  let state = null;
  function emit(type, fields, delay = 1) {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      eventId: String(sequence), sequence, at: (state?.updatedAt ?? 0) + delay, type, ...(state ? { run } : {}), ...fields });
  }
  emit("turn.admitted", { turn, strategy: "execute", objective: "Add a report", constraints: [],
    acceptanceCriteria: ["Report works"], completionRequirement: { kind: "workspace_change" } });
  emit("run.started", { phase: "acting" });
  function act(actions, result = {}) {
    const [request] = runtime.decideNextCommands(state);
    assert.equal(request.kind, "request_model");
    emit("command.scheduled", { command: request });
    const toolCalls = actions.map(([name, args], index) => ({ name, arguments: args, id: state.nextSequence + "-" + index }));
    emit("provider.responded", { idempotencyKey: request.idempotencyKey, result: { diagnostics: [], toolCalls, ...result } });
    for (const [name, , receipt] of actions) {
      const [command] = runtime.decideNextCommands(state);
      assert.equal(command.payload.toolName, name);
      emit("command.scheduled", { command });
      emit("tool.completed", { idempotencyKey: command.idempotencyKey, status: "succeeded",
        effectKind: "observation", evidence: [], ...receipt });
    }
  }
  function write() {
    act([["write_file", { path: target, content: "export const report = 1;" }, { effectKind: "workspace_change",
      evidence: [{ id: "edit", kind: "mutation", target, previousVersion: "deleted", version }] }]]);
  }
  return { act, write, emit, get state() { return state; },
    window: () => runtime.deriveRuntimeV2ProviderRecoveryWindow(runtime.replayRuntimeV2Events(state.events)) };
}

function checklist(status, receipt) {
  const args = { tasks: [{ title: "Implement report", kind: "change", targets: [target], status }] };
  return ["update_tasks", args, { modelContent: runtime.executeUpdateTurnTasksReceiptJson(args), ...receipt }];
}

const read = id => ["read_file", { path: target }, { modelContent: "export const report = 1;",
  evidence: [{ id, kind: "source", target, version }] }];

test("an independent progress update after a write adds neither recovery pressure nor evidence", () => {
  const f = fixture();
  f.write();
  const evidence = f.state.evidence;
  f.act([checklist("completed")]);
  f.emit("phase.changed", { phase: "validating", reason: "mutation_committed" });
  assert.equal(f.window(), null);
  assert.deepEqual(f.state.evidence, evidence);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
  const [request] = runtime.decideNextCommands(f.state);
  assert.equal(request.payload.mode, "validate");
  assert.equal(request.payload.recoveryPressure, undefined);
});

test("reporting new evidence keeps the prior failure and its wait-adjusted stall deadline", () => {
  const f = fixture();
  f.act([read("read")]);
  f.act([], { visibleText: "I have inspected the file." });
  const first = f.window();
  assert.equal(first.pressure.reason, "non_actionable_response");
  const wait = { commandKey: "effect", requestId: "approval" };
  f.emit("run.wait_started", wait);
  f.emit("run.wait_ended", wait, 12_000);
  f.act([checklist("in_progress")]);
  const expected = { ...first, startedAt: first.startedAt + 12_000 };
  assert.deepEqual(f.window(), expected);
  f.act([checklist("completed")]);
  assert.equal(f.window().startedAt, expected.startedAt);
  assert.equal(f.window().pressure.occurrence, 2);
  assert.equal(f.window().pressure.reason, "non_novel_evidence");
  f.act([read("duplicate")]);
  f.act([checklist("pending")]);
  assert.equal(f.window().pressure.occurrence, 4);
  f.write();
  f.act([checklist("completed")]);
  assert.equal(f.window(), null);
});

test("checklists cannot manufacture a new recovery boundary or mask failed companion tools", () => {
  const f = fixture();
  for (const status of ["pending", "in_progress", "completed"]) {
    f.act([checklist(status, { evidence: [{ id: status, kind: "tool", target: "update_tasks", version: status }] })]);
  }
  assert.equal(runtimeV2NovelExecutionObservationSequences(f.state).size, 0);
  assert.equal(f.window().pressure.occurrence, 3);
  f.write();
  f.act([checklist("pending"), ["read_file", { path: "absent.js" }, { status: "failed", failureKind: "execution_failed" }]]);
  assert.equal(f.window().pressure.reason, "tool_execution_failed");
  f.act([checklist("completed")]);
  assert.equal(f.window().pressure.occurrence, 2);
});

test("only an executed, successful checklist without rejected actions can be neutral", () => {
  const f = fixture();
  f.write();
  f.act([checklist("completed", { receiptOrigin: "replayed" })]);
  assert.equal(f.window().pressure.reason, "non_novel_evidence");
  f.act([checklist("pending", { status: "failed", failureKind: "execution_failed" })]);
  assert.equal(f.window().pressure.reason, "tool_execution_failed");
  f.act([checklist("in_progress")], {
    actionReceipts: [{ call: { id: "duplicate", name: "write_file", arguments: { path: target } },
      status: "rejected", actionIdentity: "previous-write", reasonCode: "already_completed", feedback: "Already written" }],
  });
  assert.equal(f.window().pressure.occurrence, 3);
});

test("a checklist proposed with a read cannot report its result until the next model decision", () => {
  const f = fixture();
  f.act([read("source"), checklist("pending")]);
  f.act([checklist("in_progress")]);
  assert.equal(f.window(), null);
  f.act([checklist("completed")]);
  assert.equal(f.window().pressure.occurrence, 1);
});
