import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const workspaceRoot = process.cwd();

function loadTranspiledModuleSync(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  const source = fsSync.readFileSync(normalizedPath, "utf8");
  const localRequire = createRequire(normalizedPath);
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: normalizedPath,
  }).outputText;
  const module = { exports: {} };
  new Function("exports", "module", "require", transpiled)(module.exports, module, localRequire);
  return module.exports;
}

const {
  completedAgentLoopOutcome,
  normalizeAgentLoopOutcome,
  pausedAgentLoopOutcome,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/runOutcome.ts"));

test("canonical outcomes separate terminal closure from result quality", () => {
  assert.deepEqual(completedAgentLoopOutcome("done"), {
    status: "completed",
    reason: "done",
    resultKind: "success",
  });
  assert.deepEqual(completedAgentLoopOutcome("provider request failed", "error"), {
    status: "completed",
    reason: "provider request failed",
    resultKind: "error",
  });
  assert.deepEqual(pausedAgentLoopOutcome("awaiting_user_choice", "action_required"), {
    status: "paused",
    reason: "awaiting_user_choice",
    pauseKind: "action_required",
  });
});

test("legacy no-action and no-output stops close the application turn", () => {
  assert.deepEqual(normalizeAgentLoopOutcome({
    status: "stopped_no_action",
    reason: "execution_evidence_required",
  }), {
    status: "completed",
    reason: "execution_evidence_required",
    resultKind: "blocked",
  });
  assert.deepEqual(normalizeAgentLoopOutcome({
    status: "stopped_no_output",
    reason: "no_output",
  }), {
    status: "completed",
    reason: "no_output",
    resultKind: "error",
  });
});

test("legacy paused no-action and no-output values cannot reopen a closed turn", () => {
  assert.deepEqual(normalizeAgentLoopOutcome({
    status: "paused",
    reason: "execution_evidence_required",
    pauseKind: "no_action",
  }), {
    status: "completed",
    reason: "execution_evidence_required",
    resultKind: "blocked",
  });
  assert.deepEqual(normalizeAgentLoopOutcome({
    status: "paused",
    reason: "no_output",
    pauseKind: "no_output",
  }), {
    status: "completed",
    reason: "no_output",
    resultKind: "error",
  });
});

test("legacy errors and failures close as explicit error conclusions", () => {
  for (const status of ["error", "failed"]) {
    assert.deepEqual(normalizeAgentLoopOutcome({ status, reason: "transport_error" }), {
      status: "completed",
      reason: "transport_error",
      resultKind: "error",
    });
  }
  assert.deepEqual(normalizeAgentLoopOutcome({ status: "unexpected_terminal" }), {
    status: "completed",
    reason: "agent_loop_unknown_outcome:unexpected_terminal",
    resultKind: "error",
  });
});

test("canonical completed values and genuine pause leases survive normalization", () => {
  assert.deepEqual(normalizeAgentLoopOutcome({
    status: "completed",
    reason: "scope is externally blocked",
    resultKind: "blocked",
  }), {
    status: "completed",
    reason: "scope is externally blocked",
    resultKind: "blocked",
  });
  assert.deepEqual(normalizeAgentLoopOutcome({
    status: "paused",
    reason: "approved_plan_same_turn_execution_pending",
    pauseKind: "recoverable",
  }), {
    status: "paused",
    reason: "approved_plan_same_turn_execution_pending",
    pauseKind: "recoverable",
  });
  assert.deepEqual(normalizeAgentLoopOutcome({
    status: "paused",
    reason: "tool_permission_required",
    pauseKind: "action_required",
  }), {
    status: "paused",
    reason: "tool_permission_required",
    pauseKind: "action_required",
  });
});

test("finishPendingExecutionVerification preserves model handoff past trailing rejected duplicates and validation recovery pauses after alternative stage", async () => {
  const { createTsModuleLoader } = await import("./tsModuleLoader.mjs");
  const load = createTsModuleLoader();
  const runtime = load("src/lib/runtime-v2/index.ts");
  const { finishPendingExecutionVerification } = load("src/store/runtimeV2/executionBlocker.ts");
  const { runtimeV2ValidationRecoveryDecision } = load("src/store/runtimeV2/executionOutcome.ts");

  const turn = { workspaceKey: "/fixture", sessionKey: "s", sessionEpoch: "e", clientSubmissionId: "c", turnId: "t" };
  const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
  let state = null;
  const emit = (type, fields) => {
    state = runtime.transition(state, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      type,
      sequence: state?.nextSequence || 0,
      eventId: `ev-${state?.nextSequence || 0}`,
      at: (state?.updatedAt || 0) + 1,
      ...fields,
    });
  };
  emit("turn.admitted", { turn, strategy: "execute", objective: "Update config and confirm", acceptanceCriteria: [], constraints: [] });
  emit("run.started", { run, phase: "acting" });
  const editCmd = { kind: "execute_tool", idempotencyKey: "edit-1", phase: "acting", run,
    payload: { toolName: "write_file", arguments: { path: "config.txt", content: "ok" }, toolCallId: "edit-1" } };
  emit("command.scheduled", { run, command: editCmd });
  emit("tool.completed", {
    run, idempotencyKey: "edit-1", status: "succeeded", effectKind: "workspace_change",
    evidence: [{ id: "M1", kind: "mutation", target: "config.txt", version: `sha256-${"1".repeat(64)}`, previousVersion: "deleted" }],
  });
  emit("phase.changed", { run, phase: "validating", reason: "mutation_committed" });

  // First response in validating produces a full answer, then a trailing repeated_action_rejected at alternative stage.
  emit("command.scheduled", { run, command: { kind: "request_model", idempotencyKey: "req-1", phase: "validating", run, payload: { mode: "validate" } } });
  emit("provider.responded", { run, idempotencyKey: "req-1", result: { toolCalls: [], diagnostics: [], visibleText: "Updated config.txt and verified state manually." } });
  emit("command.scheduled", { run, command: {
    kind: "request_model", idempotencyKey: "req-2", phase: "validating", run,
    payload: { mode: "validate", recoveryPressure: { reason: "repeated_action_rejected", occurrence: 3, stage: "alternative" } },
  } });
  emit("provider.responded", { run, idempotencyKey: "req-2", result: {
    toolCalls: [], diagnostics: [{ code: "repeated_action_rejected", message: "already_completed", retryable: true }], visibleText: "",
    actionReceipts: [{ call: { id: "dup", name: "update_tasks", arguments: {} }, actionIdentity: "dup-id", status: "rejected", reasonCode: "already_completed", feedback: "done", priorFeedbackObserved: true }],
  } });
  // Follow with non_actionable_response whose scheduling request carried repeated_action_rejected@alternative.
  emit("command.scheduled", { run, command: {
    kind: "request_model", idempotencyKey: "req-3", phase: "validating", run,
    payload: { mode: "validate", recoveryPressure: { reason: "repeated_action_rejected", occurrence: 2, stage: "alternative" } },
  } });
  emit("provider.responded", { run, idempotencyKey: "req-3", result: { toolCalls: [], diagnostics: [], visibleText: "Final handoff summary from model." } });
  const recovery = runtimeV2ValidationRecoveryDecision({ aggregate: state, language: "zh", hasProjectValidation: false });
  assert.ok(recovery && "pauseMessage" in recovery, "must pause after alternative stage even when prior reason was repeated_action_rejected");

  // Also test finishPendingExecutionVerification walking back past trailing actionReceipts-only responses.
  emit("command.scheduled", { run, command: { kind: "request_model", idempotencyKey: "req-4", phase: "validating", run, payload: { mode: "validate" } } });
  emit("provider.responded", { run, idempotencyKey: "req-4", result: {
    toolCalls: [], diagnostics: [{ code: "repeated_action_rejected", message: "already_completed", retryable: true }], visibleText: "",
    actionReceipts: [{ call: { id: "dup2", name: "update_tasks", arguments: {} }, actionIdentity: "dup-id", status: "rejected", reasonCode: "already_completed", feedback: "done", priorFeedbackObserved: true }],
  } });
  emit("run.paused", { run, blocker: {
    requestId: "choice-1", reasonCode: "recovery_stalled", evidenceSequence: state.nextSequence - 1,
    message: "stalled", options: ["recheck", "continue", "stop"], independentWork: ["report_pending_validation"],
  } });
  emit("run.decision_recorded", { run, requestId: "choice-1", choice: "continue" });
  const finished = finishPendingExecutionVerification(state, "zh");
  assert.equal(finished?.resultKind, "partial");
  assert.match(finished?.finalMarkdown || "", /模型交接（未经自动验收）/);
  assert.match(finished?.finalMarkdown || "", /Final handoff summary from model\./);
});
