import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader({ "../../lib/ipc": {}, "../../lib/toolExecutor": {} });
const runtime = load("src/lib/runtime-v2/index.ts");
const { runtimeV2ModelSelectedSubagentCandidate } = load("src/store/runtimeV2/executionSubagentCandidate.ts");
const { runtimeV2ExecuteTerminalDecision } = load("src/store/runtimeV2/executionOutcome.ts");
const { RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION: schemaVersion } = load("src/lib/runtime-v2/executionContract.ts");
const turn = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", clientSubmissionId: "submission" };
const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId,
  runId: "run", parentRunId: null, attemptId: "attempt" };
const target = "src/view.ts";
const check = "npm test";
const version = char => "sha256-" + char.repeat(64);
const next = (state, options) => runtime.decideNextCommands(state, { subagentPreference: "preferred", subagentCapacity: 1,
  subagentRequestMode: "parallel", proactiveCollaboration: { reason: "no_independent_scope" }, ...options })[0];

function fixture({ contract = false, extraTarget = false } = {}) {
  let state = null;
  function emit(type, fields) {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      eventId: "e-" + sequence, sequence, at: sequence + 1, ...(state && { run }), type, ...fields });
    assert.equal(state.events.at(-1)?.type, type);
  }
  function tool(toolName, args, result = {}) {
    const idempotencyKey = toolName + state.nextSequence;
    emit("command.scheduled", { command: { kind: "execute_tool", run, phase: state.phase, idempotencyKey,
      payload: { toolName, arguments: args, toolCallId: idempotencyKey } } });
    emit("tool.completed", { idempotencyKey, status: "succeeded", evidence: [], ...result });
  }
  emit("turn.admitted", { turn, strategy: "execute", objective: "Correct the view", constraints: [],
    acceptanceCriteria: ["Checks pass"], completionRequirement: { kind: "workspace_change" }, subagentRequirement: "optional" });
  emit("run.started", { phase: "acting" });
  tool("update_tasks", { tasks: [
    { id: "view", title: "Correct the view", status: "in_progress", kind: "change",
      targets: extraTarget ? [target, "src/extra.ts"] : [target] },
    { id: "notes", title: "Inspect display defaults", status: "pending", kind: "inspect", targets: ["src/defaults.ts"] },
  ] });
  const command = next(state);
  assert.equal(command.kind, "schedule_subagents");
  emit("command.scheduled", { command });
  const { jobs } = runtime.scheduleRuntimeV2Subagents({ parentRun: run,
    candidates: [runtimeV2ModelSelectedSubagentCandidate(command)], existingJobs: [], maxActiveJobs: 1,
    requestedAt: state.updatedAt, nextId: () => "child" });
  const [job] = jobs;
  assert.equal(job.accessMode, "read");
  emit("subagents.scheduled", { jobs, maxActiveSubagents: 1 });
  emit("command.completed", { idempotencyKey: command.idempotencyKey, status: "succeeded" });
  emit("subagent.telemetry", { telemetry: { jobId: job.id, phase: "request_opened", at: state.updatedAt + 1 } });
  if (contract) tool("record_execution_contract", {}, { executionContractReceipt: { schemaVersion, revision: 1,
    contract: { summary: "Correct the view", rootCauses: [], revisionReason: null,
      changes: [{ operation: "modify", targets: [target], change: "Fix display", expectedOutcome: "Correct display" }],
      validations: [{ kind: "finite_command", command: check, expectedOutcome: "Checks pass" }] } } });
  function edit(before, after) {
    tool("replace_in_file", { path: target }, { effectKind: "workspace_change",
      evidence: [{ id: "mutation-" + after, kind: "mutation", target, previousVersion: version(before), version: version(after) }] });
  }
  edit("a", "b");
  emit("phase.changed", { phase: "validating", reason: "verify edits" });
  return {
    get state() { return state; }, job, emit, edit,
    verify(passed = true) {
      const authority = runtime.resolveRuntimeV2DirectExecuteValidationAuthority({
        aggregate: state, objective: state.objective, turnId: turn.turnId, validationId: "validation" });
      const validation = contract ? next(state) : { kind: "execute_validation", run, phase: state.phase,
        idempotencyKey: "validate", payload: { toolName: "run_command", arguments: { command: check }, validationAuthority: authority } };
      assert.equal(validation.kind, "execute_validation");
      emit("command.scheduled", { command: validation });
      const bound = validation.payload.validationAuthority;
      emit("validation.completed", { idempotencyKey: validation.idempotencyKey, passed, authority: bound,
        ...runtime.deriveRuntimeV2ValidationBoundary(state, bound.targetPaths),
        evidence: [{ id: "validation", kind: "validation", target: check, version: passed ? "passed" : "failed" }],
        presentation: { toolName: "run_command", target: check } });
    },
    answer(overrides = {}) {
      const request = next(state);
      assert.equal(request.kind, "request_model");
      emit("command.scheduled", { command: request });
      emit("provider.responded", { idempotencyKey: request.idempotencyKey,
        result: { visibleText: "Display corrected and checked.", toolCalls: [], diagnostics: [], ...overrides } });
    },
    terminal: () => runtimeV2ExecuteTerminalDecision({ aggregate: state, signal: new AbortController().signal }),
  };
}

test("verified Execute with a current answer joins an optional reader once, then requires a fresh conclusion", async () => {
  const f = fixture();
  f.verify();
  assert.equal(next(f.state).kind, "request_model", "an intermediate pass is not the end of ordinary Execute");
  f.answer();
  assert.equal(f.terminal(), null);
  const join = next(f.state);
  assert.equal(join.kind, "join_subagents");
  assert.equal(join.payload.finalJoin, true);
  assert.deepEqual(join.payload.jobIds, [f.job.id]);
  assert.deepEqual(next(runtime.replayRuntimeV2Events(structuredClone(f.state.events))), join);
  f.emit("command.scheduled", { command: join });
  const { createRuntimeV2SchedulerPort } = load("src/store/runtimeV2/executionSchedulerPort.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
  const live = createRuntimeV2LiveExecutionState();
  const reader = new AbortController();
  live.childAbortControllers.set(f.job.id, reader);
  live.childRuns.set(f.job.id, new Promise(resolve => reader.signal.addEventListener("abort", () => resolve({
    job: f.job, status: "canceled", summary: "No longer needed", report: null, evidence: [], inheritedEvidence: [],
  }))));
  const scheduler = createRuntimeV2SchedulerPort({ live, now: () => f.state.updatedAt + 1, logStoreEvent() {},
    context: { runWorkspace: turn.workspaceKey, turnId: turn.turnId },
    get: () => ({ runtimeV2Checkpoints: { [turn.turnId]: runtime.createRuntimeV2Checkpoint({
      aggregate: f.state, revision: f.state.nextSequence, updatedAt: f.state.updatedAt }) } }) });
  const apply = event => f.emit(event.type, event);
  const events = await runtime.executeRuntimeV2SchedulerLifecycle({ command: join, scheduler, signal: new AbortController().signal,
    getScheduledSubagents: () => f.state.subagents, commitPrepared: async event => apply(event) });
  events.forEach(apply);
  assert.equal(f.state.subagents[0].status, "canceled");
  assert.equal(live.childRuns.size, 0);
  assert.ok(!f.state.events.some(event => event.type === "subagent.handoff_delivered"));
  assert.equal(f.terminal(), null);
  f.answer();
  const terminal = f.terminal();
  assert.equal(terminal?.resultKind, "success");
  assert.equal(next(f.state, terminal).kind, "finalize_turn");
});

test("a fully checked contract joins before asking for the dedicated conclusion", () => {
  const f = fixture({ contract: true });
  f.verify();
  const join = next(f.state);
  assert.equal(join.kind, "join_subagents");
  assert.equal(join.payload.finalJoin, true);
  assert.equal(f.terminal(), null);
});

test("no early join on missing, stale or incomplete evidence, and settled work always hands off first", () => {
  const f = fixture();
  f.verify();
  f.answer({ diagnostics: [{ code: "output_truncated" }] });
  assert.notEqual(next(f.state).kind, "join_subagents");
  f.answer();
  const ready = next(f.state, { settledSubagentJobIds: [f.job.id] });
  assert.equal(ready.payload.automaticJoinReason, "child_settled");
  assert.equal(ready.payload.finalJoin, undefined);
  for (const patch of [{ subagentRequirement: "required" }, ...[
    { accessMode: "write" }, { sourceToolCallId: "manual" }, { proactiveKey: undefined }, { scheduleOrigin: "contract" },
  ].map(change => ({ subagents: [{ ...f.state.subagents[0], ...change }] }))]) {
    assert.notEqual(next({ ...f.state, ...patch }).kind, "join_subagents");
  }
  f.edit("b", "c");
  f.answer();
  assert.notEqual(next(f.state).kind, "join_subagents");
  const other = fixture({ extraTarget: true });
  other.verify();
  other.answer();
  assert.notEqual(next(other.state).kind, "join_subagents");
});

test("pending guidance, a failed check, or an unconfirmed effect keep the parent in control", () => {
  const f = fixture();
  f.verify();
  f.answer();
  f.emit("guidance.admitted", { text: "Also check the other view." });
  assert.equal(next(f.state).kind, "request_model");
  const failed = fixture({ contract: true });
  failed.verify(false);
  assert.notEqual(next(failed.state).kind, "join_subagents");
  const uncertain = fixture({ contract: true });
  const idempotencyKey = "outstanding-effect";
  uncertain.emit("command.scheduled", { command: { kind: "execute_tool", run, phase: uncertain.state.phase,
    idempotencyKey, payload: { toolName: "run_command", arguments: { command: "npm run prepare" } } } });
  uncertain.emit("command.completed", { idempotencyKey, status: "failed", failureReasonCode: "effect_outcome_unknown" });
  uncertain.verify();
  assert.notEqual(next(uncertain.state).kind, "join_subagents");
});
