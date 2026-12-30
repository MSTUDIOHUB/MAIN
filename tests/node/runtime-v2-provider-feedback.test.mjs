import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const runtime = load("src/lib/runtime-v2/index.ts");
const { buildRuntimeV2UnexecutedActionReceipts: receipts, runtimeV2RepeatedActionFeedback, shouldPruneAlternativeRecoveryExamples } = load("src/store/runtimeV2/executionProviderFeedback.ts");
const { providerModeInstruction } = load("src/store/runtimeV2/executionProviderInstruction.ts");
const { runtimeV2ProviderToolCallIdentity: identity, completedRuntimeV2ProviderToolCallIdentities: completed } = load("src/store/runtimeV2/providerReadReceipts.ts");
const { deriveRuntimeV2ProviderEffectFacts } = load("src/store/runtimeV2/executionProviderEffectFacts.ts");
const { boundRuntimeV2ProviderToolCalls: select } = load("src/store/runtimeV2/providerToolSurface.ts");
const { restoreRuntimeV2ExecutionHistory } = load("src/store/runtimeV2/executionProviderHistory.ts");
const { buildRuntimeV2DecisionView } = load("src/store/runtimeV2/executionProviderDecisionView.ts");
const turn = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submit", turnId: "turn" };
const run = { sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", runId: "run", parentRunId: null, attemptId: "attempt" };
const call = { id: "mutation", name: "replace_in_file", arguments: { path: "src/example.ts", search_text: "PRIVATE_OLD_BODY", replace_text: "PRIVATE_NEW_BODY" } };

function fixture() {
  let state = null;
  const append = (type, fields) => {
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, type,
      sequence: state?.nextSequence || 0, eventId: `event-${state?.nextSequence || 0}`, at: state?.nextSequence || 0, ...fields });
  };
  append("turn.admitted", { turn, strategy: "execute", objective: "Repair the mapping and verify it", acceptanceCriteria: [], constraints: [] });
  append("run.started", { run, phase: "acting" });
  const mutation = (candidate, status = "succeeded") => {
    const command = { kind: "execute_tool", idempotencyKey: candidate.id, phase: "acting", run,
      payload: { toolName: candidate.name, arguments: candidate.arguments, toolCallId: candidate.id } };
    append("command.scheduled", { run, command });
    append("tool.completed", { run, idempotencyKey: command.idempotencyKey, status,
      evidence: status === "succeeded" ? [{ id: `${candidate.id}-effect`, kind: "mutation", target: candidate.arguments.path, version: `${candidate.id}-version` }] : [],
      ...(status === "succeeded" ? {} : { failureKind: "source_mismatch", failureReasonCode: "mutation_source_text_mismatch", presentation: { message: "Old source did not match" } }) });
  };
  const reflect = (receipt) => {
    const key = `request-${state.nextSequence}`;
    append("command.scheduled", { run, command: { kind: "request_model", idempotencyKey: key, phase: "acting", run, payload: {} } });
    append("provider.responded", { run, idempotencyKey: key,
      result: { toolCalls: [], diagnostics: [], visibleText: "", actionReceipts: [receipt] } });
  };
  let receiptId = 0;
  const repeated = (aggregate = state, reason = "already_rejected") => receipts({ calls: [call], aggregate,
    completedIdentities: new Set(reason === "already_completed" ? [identity(call)] : []),
    rejectedIdentities: new Set(reason === "already_rejected" ? [identity(call)] : []),
    sourceAlreadyVisibleIdentities: new Set(), workspace: "/fixture", visibleSourceTargets: [],
    observed: new Set([identity(call)]), nextId: () => `rejected-${++receiptId}` })[0];
  return { append, mutation, reflect, repeated, get state() { return state; } };
}

test("completed mutation provenance survives rejection reflections and cold restore at the same boundary", () => {
  const f = fixture();
  f.mutation(call);
  const first = f.repeated(f.state, "already_completed");
  f.reflect(first);
  const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate: f.state, revision: f.state.nextSequence, updatedAt: f.state.updatedAt });
  const cold = runtime.normalizeRuntimeV2Checkpoint(runtime.serializeRuntimeV2CheckpointMap({ turn: checkpoint }).turn).aggregate;
  for (const aggregate of [f.state, cold]) {
    const before = JSON.stringify(aggregate);
    const receipt = f.repeated(aggregate);
    assert.equal(receipt.status, "rejected", "the duplicate still has no executable effect");
    assert.equal(receipt.reasonCode, "already_completed");
    assert.equal(receipt.priorFeedbackObserved, true);
    assert.match(receipt.feedback, /already completed/);
    assert.match(receipt.feedback, /committed result/i);
    assert.match(receipt.feedback, /validation/i);
    assert.doesNotMatch(receipt.feedback, /read_file|derive a materially different mutation|PRIVATE_OLD_BODY|PRIVATE_NEW_BODY|Original failure/);
    assert.equal(JSON.stringify(aggregate), before, "feedback cannot manufacture validation or conclusion evidence");
  }
});

test("an original failed mutation keeps its source recovery guidance", () => {
  const f = fixture();
  f.mutation(call, "failed");
  const receipt = f.repeated();
  assert.equal(receipt.reasonCode, "already_rejected");
  assert.match(receipt.feedback, /Original failure: failed: mutation_source_text_mismatch/);
  assert.match(receipt.feedback, /call read_file/);
});

test("new parent and child mutation boundaries do not inherit an older completed action", () => {
  for (const child of [false, true]) {
    const f = fixture();
    f.mutation(call);
    f.reflect(f.repeated(f.state, "already_completed"));
    if (child) {
      const scheduled = runtime.scheduleRuntimeV2Subagents({ parentRun: run, maxActiveJobs: 1, requestedAt: f.state.nextSequence, nextId: () => "child",
        candidates: [{ scopeKey: "other", taskKind: "implement", accessMode: "write", implementationOperation: "modify", implementationPlan: "Modify the independent source from its current content", objective: "Update independent source", allowedPaths: ["src/other.ts"] }] });
      f.append("subagents.scheduled", { run, maxActiveSubagents: 1, jobs: scheduled.jobs });
      const evidence = [{ id: "child-effect", kind: "mutation", target: "src/other.ts", version: "child-version" }];
      const report = runtime.compileRuntimeV2SubagentReport({ draft: { summary: "Updated independent source", findings: [{ statement: "The source changed", evidence_ids: ["child-effect"] }], unresolved: [] }, evidence });
      for (const phase of ["request_opened", "closed"]) f.append("subagent.telemetry", { run, telemetry: { jobId: "child", phase, at: f.state.nextSequence } });
      f.append("subagent.completed", { run, jobId: "child", status: "completed", summary: report.summary, report, evidence });
    }
    else f.mutation({ ...call, id: "other", arguments: { ...call.arguments, path: "src/other.ts" } });
    const receipt = f.repeated();
    assert.equal(receipt.reasonCode, "already_rejected");
    assert.doesNotMatch(receipt.feedback, /already completed/);
  }
});

test("a reflection alone cannot prove a completed mutation or override a real failure", () => {
  const f = fixture();
  f.mutation(call, "failed");
  f.reflect({ call, actionIdentity: identity(call), status: "rejected", reasonCode: "already_completed", feedback: "An old reflection claimed completion" });
  assert.equal(f.repeated().reasonCode, "already_rejected");
});

test("a current successful mutation supersedes its earlier failed attempt in feedback only", () => {
  const f = fixture();
  f.mutation({ ...call, id: "failed-first" }, "failed");
  f.mutation(call);
  const receipt = f.repeated();
  assert.equal(receipt.reasonCode, "already_completed");
  assert.doesNotMatch(receipt.feedback, /Original failure|Old source did not match|call read_file/);
  assert.equal(f.state.events.filter(event => event.type === "tool.completed").length, 2);
});

function recordTool(f, tool, result) {
  const key = `request-${tool.id}`;
  f.append("command.scheduled", { run, command: { kind: "request_model", idempotencyKey: key, phase: "acting", run, payload: { mode: "execute" } } });
  f.append("provider.responded", { run, idempotencyKey: key, result: { toolCalls: [tool], diagnostics: [], visibleText: "" } });
  f.append("command.scheduled", { run, command: { kind: "execute_tool", idempotencyKey: tool.id, phase: "acting", run,
    payload: { toolName: tool.name, arguments: tool.arguments, toolCallId: tool.id } } });
  f.append("tool.completed", { run, idempotencyKey: tool.id, status: "succeeded", evidence: [], effectKind: "observation", ...result });
}

function checklist(id, status) {
  return { id, name: "update_tasks", arguments: { tasks: [
    { title: "Fix the mapping", kind: "change", targets: [call.arguments.path], status: "completed" },
    { title: "Check the result", kind: "verify", status },
    { title: "Optional cleanup", status: "skipped" },
  ] } };
}

function recordedEdit() {
  const f = fixture();
  recordTool(f, call, { effectKind: "workspace_change", modelContent: "Changed", evidence: [
    { id: "edit", kind: "mutation", target: call.arguments.path, version: "sha256-" + "a".repeat(64) },
  ] });
  return f;
}

function restoredView(state) {
  const aggregate = runtime.replayRuntimeV2Events(state.events);
  const effects = deriveRuntimeV2ProviderEffectFacts(aggregate);
  const live = { messages: [] };
  restoreRuntimeV2ExecutionHistory(live, aggregate);
  return {
    ids: buildRuntimeV2DecisionView(live.messages, effects).filter(m => m.role === "tool").map(m => m.tool_call_id),
    attempted: completed(live.messages, effects),
  };
}

test("a finished submission keeps evidence-based progress without requesting the same checklist again", () => {
  const f = recordedEdit();
  const done = checklist("complete", "completed");
  recordTool(f, done, { modelContent: runtime.executeUpdateTurnTasksReceiptJson(done.arguments) });
  f.append("phase.changed", { run, phase: "validating", reason: "mutation_committed" });
  const anchor = runtime.formatRuntimeV2TurnTasksAnchor(f.state);
  assert.deepEqual(runtime.deriveRuntimeV2TurnTasks(f.state).map(task => task.status), ["applied", "in_progress", "skipped"]);
  assert.match(anchor, /applied/);
  assert.match(anchor, /in_progress/);
  assert.match(anchor, /Do not call update_tasks again unless/);
  assert.doesNotMatch(anchor, /revise the list|1\/3 done/);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(f.state), false);
});

test("a replacement checklist can reopen an earlier state without reopening completed edits", () => {
  const f = recordedEdit();
  const open = checklist("open", "in_progress");
  const done = checklist("done", "completed");
  const reopen = checklist("reopen", "in_progress");
  for (const list of [open, done]) recordTool(f, list, { modelContent: runtime.executeUpdateTurnTasksReceiptJson(list.arguments) });
  const { attempted } = restoredView(f.state);
  const echoed = { ...done, id: "echoed", arguments: { tasks: runtime.deriveExplicitRuntimeV2TurnTasks(f.state) } };
  assert.deepEqual(select([echoed], attempted).accepted, [], "generated IDs from the receipt do not make a new list");
  assert.deepEqual(select([reopen], attempted).accepted, [reopen]);
  assert.deepEqual(select([done], attempted).accepted, []);
  assert.deepEqual(select([call], attempted).accepted, []);
  recordTool(f, reopen, { modelContent: runtime.executeUpdateTurnTasksReceiptJson(reopen.arguments) });
  const after = restoredView(f.state);
  assert.deepEqual(select([open], after.attempted).accepted, []);
  assert.deepEqual(select([done], after.attempted).accepted, [done]);
  assert.deepEqual(after.ids, [call.id, reopen.id]);
});

test("a rejected or failed update cannot displace the last successful checklist in a compacted decision", () => {
  const f = fixture();
  const done = checklist("done", "completed");
  recordTool(f, done, { modelContent: runtime.executeUpdateTurnTasksReceiptJson(done.arguments) });
  const duplicate = receipts({ calls: [done], aggregate: f.state, completedIdentities: restoredView(f.state).attempted,
    sourceAlreadyVisibleIdentities: new Set(), workspace: "/fixture", nextId: () => "duplicate" })[0];
  f.reflect(duplicate);
  assert.deepEqual(restoredView(f.state).ids, [done.id, duplicate.call.id]);
  recordTool(f, checklist("failed", "in_progress"), { status: "failed", failureKind: "execution_failed", modelContent: "Tool failed" });
  recordTool(f, { id: "inspect", name: "glob_search", arguments: { pattern: "src/*" } }, { modelContent: "src/example.ts" });
  const { ids, attempted } = restoredView(f.state);
  assert.deepEqual(ids, [done.id, "inspect"]);
  assert.ok(attempted.has(identity(done)));
  assert.ok(!attempted.has(identity(checklist("failed", "in_progress"))));
});

test("already_completed update_tasks stays already_completed across reflections, stops nudging when all done, and trips post-alternative stall", () => {
  const { formatRuntimeV2TurnTasksAnchor } = load("src/lib/runtime-v2/turnTasks.ts");
  const { isPostAlternativeRepetitionStall } = load("src/store/runtimeV2/executionOutcome.ts");
  const tasksCall = {
    id: "tasks-call",
    name: "update_tasks",
    arguments: { tasks: [{ id: "t1", title: "Init repo", status: "completed" }] },
  };
  const f = fixture();
  const cmd = { kind: "execute_tool", idempotencyKey: "k-tasks", phase: "acting", run,
    payload: { toolName: "update_tasks", arguments: tasksCall.arguments, toolCallId: tasksCall.id } };
  f.append("command.scheduled", { run, command: cmd });
  f.append("tool.completed", {
    run, idempotencyKey: cmd.idempotencyKey, status: "succeeded", effectKind: "observation",
    evidence: [], modelContent: JSON.stringify({ tasks: tasksCall.arguments.tasks }),
  });

  const anchor = formatRuntimeV2TurnTasksAnchor(f.state);
  assert.match(anchor, /All checklist items are already marked done/);
  assert.match(anchor, /Do not call update_tasks again/);

  const firstReceipt = receipts({
    calls: [tasksCall], aggregate: f.state,
    completedIdentities: new Set([identity(tasksCall)]),
    rejectedIdentities: new Set(),
    sourceAlreadyVisibleIdentities: new Set(),
    workspace: "/fixture", visibleSourceTargets: [],
    observed: new Set(), nextId: () => "tasks-rej-1",
  })[0];
  assert.equal(firstReceipt.reasonCode, "already_completed");
  assert.match(firstReceipt.feedback, /checklist already matches/i);
  f.reflect(firstReceipt);

  const effects = deriveRuntimeV2ProviderEffectFacts(f.state);
  assert.equal(effects.rejectedActionIdentities.has(identity(tasksCall)), false);

  f.append("phase.changed", { run, phase: "validating", reason: "validation_pending" });
  const secondKey = "req-alt-1";
  f.append("command.scheduled", { run, command: {
    kind: "request_model", idempotencyKey: secondKey, phase: "validating", run,
    payload: { recoveryPressure: { reason: "repeated_action_rejected", occurrence: 3, stage: "alternative" } },
  } });
  const secondReceipt = receipts({
    calls: [tasksCall], aggregate: f.state,
    completedIdentities: new Set([identity(tasksCall)]),
    rejectedIdentities: effects.rejectedActionIdentities,
    sourceAlreadyVisibleIdentities: new Set(),
    workspace: "/fixture", visibleSourceTargets: [],
    observed: new Set([identity(tasksCall)]), nextId: () => "tasks-rej-2",
  })[0];
  assert.equal(secondReceipt.reasonCode, "already_completed");
  f.append("provider.responded", { run, idempotencyKey: secondKey,
    result: { toolCalls: [], diagnostics: [], visibleText: "", actionReceipts: [secondReceipt] } });

  const thirdKey = "req-alt-2";
  f.append("command.scheduled", { run, command: {
    kind: "request_model", idempotencyKey: thirdKey, phase: "validating", run,
    payload: { recoveryPressure: { reason: "repeated_action_rejected", occurrence: 4, stage: "alternative" } },
  } });
  const thirdReceipt = { ...secondReceipt, call: { ...secondReceipt.call, id: "tasks-rej-3" }, priorFeedbackObserved: true };
  f.append("provider.responded", { run, idempotencyKey: thirdKey,
    result: { toolCalls: [], diagnostics: [], visibleText: "", actionReceipts: [thirdReceipt] } });

  assert.equal(
    isPostAlternativeRepetitionStall(f.state, { reason: "repeated_action_rejected", occurrence: 4, stage: "alternative" }),
    true,
  );
});

test("distinct post-mutation multi-language checks stay in decisionView and already_completed carries committed output", () => {
  const f = recordedEdit();
  const checks = [
    { id: "chk-rust", name: "run_command", arguments: { command: "cargo check 2>&1 | tail -20" }, output: "exitCode: 0\nFinished dev profile" },
    { id: "chk-ts", name: "run_command", arguments: { command: "pnpm typecheck 2>&1 | tail -20" }, output: "exitCode: 0\ntsc ok" },
    { id: "chk-py", name: "run_command", arguments: { command: "python3 -m py_compile app.py && echo PY_OK" }, output: "exitCode: 0\nPY_OK" },
  ];
  for (const check of checks) {
    recordTool(f, { id: check.id, name: check.name, arguments: check.arguments }, {
      effectKind: undefined,
      modelContent: check.output,
      evidence: [{ id: `${check.id}-ev`, kind: "tool", target: check.arguments.command, version: `sha256-${check.id}` }],
    });
  }
  const { ids, attempted } = restoredView(f.state);
  assert.ok(ids.includes("chk-rust"), "cargo check must survive decisionView");
  assert.ok(ids.includes("chk-ts"), "pnpm typecheck must survive decisionView");
  assert.ok(ids.includes("chk-py"), "py_compile must survive decisionView");

  const dup = receipts({
    calls: [{ id: "dup-rust", name: "run_command", arguments: checks[0].arguments }],
    aggregate: f.state,
    completedIdentities: attempted,
    rejectedIdentities: new Set(),
    sourceAlreadyVisibleIdentities: new Set(),
    workspace: "/fixture",
    visibleSourceTargets: [],
    observed: new Set(),
    nextId: () => "dup-rust-rej",
  })[0];
  assert.equal(dup.reasonCode, "already_completed");
  assert.match(dup.feedback, /Committed result: exitCode: 0/);
  assert.match(dup.feedback, /Finished dev profile/);
  assert.match(dup.feedback, /Shell result only \(pipeline_exit_status_ambiguous\)/);
});

test("live workbench observations can be repeated without replaying past session effects", () => {
  const { WORKSPACE_SESSION_READ_TOOL_NAMES, WORKSPACE_SESSION_WRITE_TOOL_NAMES } =
    load("src/lib/runtime-v2/workspaceReadPolicy.ts");
  const { runtimeV2ProviderReusableReadReceipt, runtimeV2ProviderCachedReadCanReplay } =
    load("src/store/runtimeV2/providerReadReceipts.ts");
  for (const name of [...WORKSPACE_SESSION_READ_TOOL_NAMES, ...WORKSPACE_SESSION_WRITE_TOOL_NAMES]) {
    const call = { id: "op", name, arguments: {} };
    const messages = [
      { role: "assistant", tool_calls: [{ id: "op", function: { name, arguments: "{}" } }] },
      { role: "tool", tool_call_id: "op", content: JSON.stringify({ ok: true, sessions: [] }) },
    ];
    assert.equal(completed(messages).has(identity(call)), WORKSPACE_SESSION_WRITE_TOOL_NAMES.has(name), name);
    assert.equal(runtimeV2ProviderCachedReadCanReplay(call), false, name);
    assert.equal(runtimeV2ProviderReusableReadReceipt(call, messages), null, name);
  }
});

test("update_tasks rejections avoid middle-history pruning and provide targeted validation-ready recovery hints", () => {
  const f = fixture();
  const makeRejectedState = (toolName) => {
    const g = fixture();
    const key = `req-${g.state.nextSequence}`;
    g.append("command.scheduled", { run, command: { kind: "request_model", idempotencyKey: key, phase: g.state.phase, run, payload: {} } });
    g.append("provider.responded", {
      run,
      idempotencyKey: key,
      result: {
        toolCalls: [],
        diagnostics: [{ code: "repeated_action_rejected", message: `already_rejected:${toolName}`, retryable: true }],
        visibleText: "",
        actionReceipts: [{
          call: { id: "c-1", name: toolName, arguments: {} },
          actionIdentity: "id-1",
          status: "rejected",
          reasonCode: "already_rejected",
          feedback: "blocked",
          priorFeedbackObserved: true,
        }],
      },
    });
    return g.state;
  };

  assert.equal(shouldPruneAlternativeRecoveryExamples({
    recoveryStage: "alternative",
    aggregate: makeRejectedState("update_tasks"),
    recoveringFromRejectedAction: true,
    trailingRepetitionFeedback: false,
    recoveryReason: "repeated_action_rejected",
    liveMessages: [{ role: "user", content: "Fix bug" }],
  }), false, "update_tasks rejection must not prune earlier history and break KV prefix cache");

  assert.equal(shouldPruneAlternativeRecoveryExamples({
    recoveryStage: "alternative",
    aggregate: makeRejectedState("replace_in_file"),
    recoveringFromRejectedAction: true,
    trailingRepetitionFeedback: false,
    recoveryReason: "repeated_action_rejected",
    liveMessages: [{ role: "user", content: "Fix bug" }],
  }), true, "non-checklist repeated rejections still prune stale examples");

  const feedback = runtimeV2RepeatedActionFeedback({
    call: { id: "u1", name: "update_tasks", arguments: { tasks: [] } },
    reason: "already_rejected",
    workspace: "/fixture",
    failureDetail: "blocked: turn_tasks_invalid",
  });
  assert.match(feedback, /Do not resubmit the same update_tasks payload/);
  assert.match(feedback, /skip update_tasks/);

  const baseCmd = { kind: "request_model", phase: "validating", payload: {} };
  const baseSurface = {
    hasReadFile: true, hasMutation: true, hasCreateFile: true, hasSpawnSubagent: false, hasWaitSubagents: false,
    validationOutcome: "Checks passed.",
  };
  const repeatInstruction = providerModeInstruction(
    { ...baseCmd, payload: { mode: "validate", recoveryPressure: { reason: "repeated_action_rejected", stage: "alternative", occurrence: 3 } } },
    "",
    baseSurface,
  );
  assert.match(repeatInstruction, /Checks already cover the current changes/);
  assert.match(repeatInstruction, /report the verified result directly/);

  const failedInstruction = providerModeInstruction(
    { ...baseCmd, payload: { mode: "validate", recoveryPressure: { reason: "tool_execution_failed", stage: "reframe", occurrence: 2 } } },
    "",
    baseSurface,
  );
  assert.match(failedInstruction, /follow-up tool call failed while checks already cover/i);
  assert.match(failedInstruction, /report the verified result directly/i);
});
