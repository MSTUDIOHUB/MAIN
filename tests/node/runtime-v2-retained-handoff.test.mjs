import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const runtime = load("src/lib/runtime-v2/index.ts");
const { finishPendingExecutionVerification } = load("src/store/runtimeV2/executionBlocker.ts");
const turn = { workspaceKey: "/project", sessionKey: "s", sessionEpoch: "e", clientSubmissionId: "c", turnId: "t" };
const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
const path = "Docs/report.md";
const version = `sha256-${"1".repeat(64)}`;
const other = `sha256-${"2".repeat(64)}`;
const report = "Saved the migration report. Its compatibility checks are pending.";
const inspect = { name: "run_command", arguments: { command: `ls -la ${path} && wc -l ${path}`, cwd: "." } };
const read = { name: "read_file", arguments: { path } };
const checklist = { name: "update_tasks", arguments: { tasks: [{ title: "Write report", status: "completed" }] } };
const source = { kind: "source", target: path, version };

function finishAfter(scenario, duringRequest) {
  let state;
  function emit(type, fields) {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state ?? null, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, type, eventId: `ev-${sequence}`, at: sequence + 1,
      sequence, ...(state ? { run } : {}), ...fields,
    });
  }
  function schedule(kind, payload) {
    const idempotencyKey = `cmd-${state.nextSequence}`;
    emit("command.scheduled", { command: { run, kind, idempotencyKey, phase: state.phase, payload } });
    return idempotencyKey;
  }
  function respond(result, inFlight) {
    const idempotencyKey = schedule("request_model", { mode: "validate" });
    inFlight?.(emit);
    emit("provider.responded", { idempotencyKey, result: { diagnostics: [], toolCalls: [], ...result } });
  }
  function invoke(tool, receipt) {
    const call = { ...tool, id: `call-${state.nextSequence}` };
    respond({ toolCalls: [call], visibleText: "Checking again." });
    const idempotencyKey = schedule("execute_tool", { toolName: call.name, toolCallId: call.id, arguments: call.arguments });
    emit("tool.completed", { idempotencyKey, status: "succeeded", evidence: [], ...receipt });
  }
  function duplicate() {
    respond({ diagnostics: [{ code: "repeated_action_rejected", message: "already_completed", retryable: true }],
      actionReceipts: [{ call: { ...checklist, id: `dup-${state.nextSequence}` }, actionIdentity: "duplicate",
        status: "rejected", reasonCode: "already_completed", feedback: "already done" }] });
  }
  emit("turn.admitted", { turn, strategy: "execute", objective: "Write a migration report", constraints: [], acceptanceCriteria: [] });
  emit("run.started", { run, phase: "acting" });
  const write = schedule("execute_tool", { toolName: "write_file", toolCallId: "write", arguments: { path } });
  emit("tool.completed", { idempotencyKey: write, status: "succeeded", effectKind: "workspace_change",
    evidence: [{ id: "change", kind: "mutation", target: path, version, previousVersion: "deleted" }] });
  emit("phase.changed", { phase: "validating", reason: "mutation_committed" });
  respond({ visibleText: report }, duringRequest);
  scenario({ emit, schedule, respond, invoke, duplicate });
  duplicate();
  emit("run.paused", { blocker: { requestId: "retain", reasonCode: "recovery_stalled", evidenceSequence: state.nextSequence - 1,
    message: "Verification missing", options: ["recheck", "continue", "stop"], independentWork: ["report_pending_validation"] } });
  emit("run.decision_recorded", { requestId: "retain", choice: "continue" });
  const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
  state = runtime.normalizeRuntimeV2CheckpointMap(runtime.serializeRuntimeV2CheckpointMap({ t: checkpoint })).t.aggregate;
  emit("run.resumed", { requestId: "retain" });
  const outcome = finishPendingExecutionVerification(state, "en");
  assert.equal(outcome.resultKind, "partial");
  const command = runtime.decideNextCommands(state, outcome)[0];
  assert.equal(command.kind, "finalize_turn");
  const { resultKind, resultReason, finalMarkdown } = command.payload;
  assert.equal(resultKind, "partial");
  const projection = runtime.buildRuntimeV2FinalProjection(state, "final", resultKind, resultReason, finalMarkdown, "en");
  assert.equal(projection.markdown.includes(report), Boolean(outcome.finalMarkdown?.includes(report)));
  return outcome.finalMarkdown;
}

test("manual finish retains an unverified report across settled inspections and duplicate rejections after restore", () => {
  const markdown = finishAfter(({ duplicate, invoke }) => {
    duplicate();
    invoke(inspect, { evidence: [{ id: "shell", kind: "tool", target: "run_command", version: "output" }] });
    invoke(read, { effectKind: "observation", evidence: [{ ...source, id: "read", target: "./Docs/report.md" }] });
    invoke(read, { effectKind: "observation", receiptOrigin: "replayed" });
    invoke(checklist, { effectKind: "observation" });
  });
  assert.match(markdown, /Model handoff \(not automatically verified\)/);
  assert.ok(markdown.endsWith(report));
  assert.doesNotMatch(markdown, /Checking again/);
});

test("manual finish never crosses a superseding fact or a failed action", () => {
  const scenarios = {
    "changed version": ({ invoke }) => invoke(read, { evidence: [{ ...source, id: "read", version: other }] }),
    "observed removal": ({ invoke }) => invoke(inspect, { observedWorkspaceVersions: [{ target: path, previousVersion: version, version: "deleted" }] }),
    "shell writes": ({ invoke }) => invoke({ ...inspect, arguments: { command: "ls -la > output.txt" } }),
    "external operation": ({ invoke }) => invoke(inspect, { effectKind: "external_operation" }),
    "failed inspection": ({ invoke }) => invoke(inspect, { status: "failed", failureKind: "execution_failed" }),
    "failed checklist item": ({ invoke }) => invoke({ ...checklist, arguments: { tasks: [{ title: "Write report", status: "failed" }] } }),
    "fresh write": ({ invoke }) => invoke({ name: "write_file", arguments: { path } }, { effectKind: "workspace_change",
      evidence: [{ id: "changed", kind: "mutation", target: path, version: other, previousVersion: version }] }),
    "new guidance": ({ emit }) => emit("guidance.admitted", { text: "Add the console examples too." }),
    "new observation": ({ emit }) => emit("observation.recorded", { evidence: { id: "new", kind: "tool", target: "project", version: "updated" } }),
    "new child findings": ({ emit }) => {
      const { jobs } = runtime.scheduleRuntimeV2Subagents({ parentRun: run, maxActiveJobs: 1, requestedAt: 1, nextId: () => "child",
        candidates: [{ scopeKey: "docs", objective: "Check report", allowedPaths: [path], taskKind: "review", accessMode: "read" }] });
      emit("subagents.scheduled", { maxActiveSubagents: 1, jobs });
      for (const phase of ["request_opened", "closed"]) emit("subagent.telemetry", { telemetry: { jobId: "child", phase, at: 2 } });
      const evidence = [{ ...source, id: "child-read" }];
      const review = runtime.compileRuntimeV2SubagentReport({ draft: { summary: "Report incomplete.",
        findings: [{ statement: "Missing attribution.", evidence_ids: ["child-read"] }], unresolved: [] }, evidence });
      emit("subagent.completed", { jobId: "child", status: "completed", summary: review.summary, report: review, evidence });
    },
    "later validation": ({ emit, schedule }) => emit("validation.completed", {
      idempotencyKey: schedule("execute_validation", { toolName: "run_command" }), passed: false, evidence: [], failureKind: "execution_failed" }),
    "failed request": ({ emit, schedule }) => emit("command.completed", {
      idempotencyKey: schedule("request_model", { mode: "validate" }), status: "failed" }),
    "truncated response": ({ respond }) => respond({ visibleText: "A new report...", diagnostics: [{ code: "output_truncated", message: "length", retryable: true }] }),
  };
  for (const [name, scenario] of Object.entries(scenarios)) assert.equal(finishAfter(scenario), undefined, name);
  assert.equal(finishAfter(() => {}, emit => emit("guidance.admitted", { text: "Revise the scope." })), undefined);
});
