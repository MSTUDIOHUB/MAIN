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
  const routine = { ...owner, stage: "first_model_progress", elapsedMs: 42, apiKey: "hidden" };
  const count = calls.length;
  appendDebugLog("info", "store.runtime_v2_provider_request_timing", routine);
  assert.equal(calls.length, count);
  appendDebugLog("info", "store.runtime_v2_provider_request_timing", routine, { detailed: true });
  assert.equal(calls.length, count + 1);
  assert.equal(JSON.parse(calls.at(-1).data.message).apiKey, "[REDACTED]");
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

function captureDebugLog(t) {
  const calls = [];
  const fake = createTsModuleLoader({
    "@tauri-apps/api/core": { invoke: async (name, data) => { if (name === "append_debug_log") calls.push(data); } },
    "@tauri-apps/api/event": {},
  });
  const previous = globalThis.window;
  globalThis.window = { localStorage: { getItem: () => null, setItem() {} } };
  t.after(() => { if (previous) globalThis.window = previous; else delete globalThis.window; });
  const { appendDebugLog } = fake("src/lib/debugLog.ts");
  return {
    calls,
    emit(level, source, data) {
      const before = calls.length;
      appendDebugLog(level, source, data);
      return calls.length > before ? calls.at(-1) : null;
    },
  };
}

test("isRoutineDebugEntry filters routine Runtime v2 noise while preserving slow, error, analyzer, and replay events", (t) => {
  const log = captureDebugLog(t);

  // Model scheduling
  assert.equal(log.emit("info", "store.runtime_v2_model_schedule_committed", owner), null);
  assert.ok(log.emit("warn", "store.runtime_v2_model_schedule_committed", owner));
  assert.equal(log.emit("info", "store.runtime_v2_model_schedule_projection_returned", { ...owner, elapsedMs: 0 }), null);
  assert.equal(log.emit("info", "store.runtime_v2_model_schedule_projection_returned", { ...owner, elapsedMs: 100 }), null);
  assert.ok(log.emit("info", "store.runtime_v2_model_schedule_projection_returned", { ...owner, elapsedMs: 101 }));
  assert.ok(log.emit("info", "store.runtime_v2_model_schedule_projection_returned", owner));
  assert.ok(log.emit("error", "store.runtime_v2_model_schedule_projection_returned", { ...owner, elapsedMs: 5 }));

  // Ledger commits
  for (const eventType of ["command.scheduled", "tool.completed", "provider.responded", "observation.recorded"]) {
    assert.equal(log.emit("info", "store.runtime_v2_ledger_committed", { ...owner, eventType, elapsedMs: 199 }), null);
  }
  assert.ok(log.emit("info", "store.runtime_v2_ledger_committed", { ...owner, eventType: "command.scheduled", elapsedMs: 200 }));
  assert.ok(log.emit("info", "store.runtime_v2_ledger_committed", { ...owner, eventType: "command.scheduled" }));
  assert.ok(log.emit("info", "store.runtime_v2_ledger_committed", { ...owner, eventType: "tool.completed", elapsedMs: 10, executionContractRevision: 1 }));
  assert.ok(log.emit("info", "store.runtime_v2_ledger_committed", { ...owner, eventType: "command.scheduled", elapsedMs: 10, rebasedConcurrentRuntime: true }));
  assert.ok(log.emit("info", "store.runtime_v2_ledger_committed", { ...owner, eventType: "tool.completed", elapsedMs: 10, status: "failed" }));
  for (const eventType of ["turn.admitted", "run.started", "phase.changed", "soft_signal.observed", "recovery.recorded", "recovery.exhausted", "validation.completed", "run.completed", "turn.completed", "subagent.completed", "work_plan.sealed", "guidance.admitted"]) {
    assert.ok(log.emit("info", "store.runtime_v2_ledger_committed", { ...owner, eventType, elapsedMs: 5 }), eventType);
  }
  assert.ok(log.emit("warn", "store.runtime_v2_ledger_committed", { ...owner, eventType: "command.scheduled", elapsedMs: 5 }));

  // Provider request timing
  assert.ok(log.emit("info", "store.runtime_v2_provider_request_timing", { ...owner, stage: "dispatched", attempt: "initial", dispatchCount: 1 }));
  for (const stage of ["provider_entered", "lane_requested", "first_model_progress", "first_public_text"]) {
    assert.equal(log.emit("info", "store.runtime_v2_provider_request_timing", { ...owner, stage, elapsedMs: 5000 }), null, stage);
  }
  assert.equal(log.emit("info", "store.runtime_v2_provider_request_timing", { ...owner, stage: "lane_acquired", elapsedMs: 99 }), null);
  assert.ok(log.emit("info", "store.runtime_v2_provider_request_timing", { ...owner, stage: "lane_acquired", elapsedMs: 100 }));
  assert.ok(log.emit("info", "store.runtime_v2_provider_request_timing", { ...owner, stage: "lane_acquired" }));
  assert.equal(log.emit("info", "store.runtime_v2_provider_request_timing", { ...owner, stage: "first_chunk", elapsedMs: 164 }), null);
  assert.ok(log.emit("info", "store.runtime_v2_provider_request_timing", { ...owner, stage: "first_chunk", elapsedMs: 500 }));
  assert.ok(log.emit("warn", "store.runtime_v2_provider_request_timing", { ...owner, stage: "provider_entered" }));
  assert.ok(log.emit("info", "store.runtime_v2_provider_request_timing", { ...owner, stage: "unknown_stage" }));

  // Projections
  assert.equal(log.emit("info", "store.runtime_v2_projection_published", { ...owner, audience: "timeline", storeDisposition: "projected" }), null);
  assert.ok(log.emit("info", "store.runtime_v2_projection_published", { ...owner, audience: "final", storeDisposition: "projected" }));
  assert.ok(log.emit("info", "store.runtime_v2_projection_published", { ...owner, audience: "chat_milestone", storeDisposition: "projected" }));
  assert.ok(log.emit("info", "store.runtime_v2_projection_published", { ...owner, audience: "timeline", storeDisposition: "deduped" }));
  assert.ok(log.emit("info", "store.runtime_v2_projection_published", { ...owner, audience: "timeline", storeDisposition: "projected", fallback: true }));
  assert.ok(log.emit("info", "store.runtime_v2_projection_published", { ...owner, audience: "timeline", storeDisposition: "projected", error: "failed" }));
  assert.ok(log.emit("info", "store.runtime_v2_projection_published", { ...owner, audience: "timeline", storeDisposition: "projected", executionContractRevision: 2 }));

  // Normalized shape
  assert.equal(log.emit("info", "store.runtime_v2_provider_normalized_shape", { ...owner, diagnosticCodes: [], explicitActionMarkers: [] }), null);
  assert.ok(log.emit("info", "store.runtime_v2_provider_normalized_shape", { ...owner, diagnosticCodes: ["output_truncated"], explicitActionMarkers: [] }));

  // Optional startup rule probes vs real misses
  for (const [source, target] of [
    ["read_file.finish", "CLAUDE.md"],
    ["read_file.finish", "./AGENT.md"],
    ["read_file.finish", ".github/copilot-instructions.md"],
    ["read_file.finish", ".cursorrules"],
    ["list_directory.finish", ".MAIN/steering"],
    ["list_directory.finish", ".MAIN/rules"],
  ]) {
    assert.equal(log.emit("info", source, { errorCode: "READ_TARGET_NOT_FOUND", path: target, result: "error" }), null, `${source}:${target}`);
  }
  assert.ok(log.emit("info", "read_file.finish", { errorCode: "READ_TARGET_NOT_FOUND", path: "src/missing.ts", result: "error" }));
  assert.ok(log.emit("info", "read_file.finish", { errorCode: "PERMISSION_DENIED", path: "CLAUDE.md", result: "error" }));
  assert.ok(log.emit("warn", "read_file.finish", { errorCode: "READ_TARGET_NOT_FOUND", path: "CLAUDE.md", result: "error" }));

  // High-signal events always kept
  for (const source of [
    "store.runtime_v2_source_receipt_replayed",
    "store.runtime_v2_provider_wire_shape",
    "store.runtime_v2_provider_reasoning_truncated",
    "store.runtime_v2_provider_context_audit",
    "store.runtime_v2_provider_context_audit_settled",
  ]) {
    assert.ok(log.emit("info", source, owner), source);
  }
  // Truncated entries are never dropped even if source is normally routine.
  assert.ok(log.emit("info", "store.runtime_v2_ledger_committed", { ...owner, eventType: "command.scheduled", elapsedMs: 1, logTruncated: true }));
});

test("buildRuntimeV2ContextPreparedEvent compacts defaults while keeping test-required and caller-added keys", (t) => {
  const { buildRuntimeV2ContextPreparedEvent } = load("src/store/runtimeV2/executionProviderRequestTelemetry.ts");
  const tools = [{ type: "function", function: { name: "read_file", description: "read", parameters: { type: "object", properties: {} } } }];
  const userMsg = { role: "user", content: "hi" };
  const baseInput = {
    command: {
      idempotencyKey: "cmd-1",
      kind: "request_model",
      phase: "observing",
      run: { turnId: "t", runId: "r", sessionKey: "/fixture:1", sessionEpoch: "e", attemptId: "a", parentRunId: null },
      payload: { mode: "execute" },
    },
    ports: { context: {} },
    live: { latestProviderRequestSkillGuidanceWindows: [] },
    aggregate: { evidence: [] },
    messages: [userMsg],
    standardConversation: [userMsg],
    canonicalDecisionConversation: [userMsg],
    historyMessagesCount: 1,
    historyTotalMessages: 1,
    priorConversationTurns: 0,
    providerTools: tools,
    wireTools: tools,
    toolNames: new Set(["read_file"]),
    hasMutationTool: false,
    approximateMessageChars: 20,
    preferredValidation: "",
    effectiveToolChoice: null,
    sourceOnlyFrontier: false,
    actionWindow: null,
    executionContract: null,
    executionContractAdvance: {
      required: false,
      committedTargets: [],
      pendingTargets: [],
      sourceReviewAvailable: false,
      sourceReviewTargets: [],
      sourceReviewReceiptCount: 0,
    },
    validationCorrection: {
      active: false,
      repeatedFailedValidations: 0,
      validationCommandUnavailable: false,
      failedValidationCommand: null,
    },
    structuredActionRequired: false,
    forceStructuredAction: false,
    actionOnlyCharLimit: undefined,
    maxOutputTokens: 4096,
    inputBudget: 32000,
    estimatedInputTokens: 500,
    requestSettings: { reasoningRequest: "auto" },
    settings: { reasoningRequest: "auto" },
    reasoningRequest: "auto",
    preAcquireReasoningOnlyTimeoutMs: undefined,
    reuseReasoningFallback: false,
    compilerDiagnosticsRepeated: null,
    recoveryPressure: null,
    readOnly: false,
    removedDecisionMessages: 0,
  };
  const compact = buildRuntimeV2ContextPreparedEvent(baseInput);
  for (const omitted of [
    "guidanceIds", "editorObservationTools", "projectBaselineFingerprint", "toolChoice",
    "collaborationAllowed", "collaborationPreferred", "spawnSubagentAvailable",
    "collaborationRequestMode", "remainingSubagentCapacity", "sourceOnlyFrontier",
    "providerActionWindow", "executionContractRevision", "executionContractAdvanceRequired",
    "validationCorrectionActive", "forceStructuredAction", "actionOnlyCharLimit",
    "reasoningOnlyTimeoutMs", "reuseReasoningFallback", "compilerDiagnosticsRepeated",
    "recoveryStage", "recoveryOccurrence", "recoveryReasoningEscalated",
    "visibleSkillGuidanceDocuments", "unboundedConversationHistoryMessages", "nativeToolCount",
    "mutationToolAvailable", "sourceEvidenceCount", "priorConversationTurns",
  ]) {
    assert.equal(Object.hasOwn(compact, omitted), false, `${omitted} should be omitted when default`);
  }
  assert.equal(compact.removedDecisionMessages, 0);
  assert.equal(compact.visibleSkillGuidanceWindows, 0);
  assert.equal(compact.structuredActionRequired, false);
  assert.equal(compact.effectPressureActionDecoding, false);
  assert.equal(compact.decisionViewApplied, false);

  const active = buildRuntimeV2ContextPreparedEvent({
    ...baseInput,
    command: { ...baseInput.command, payload: { mode: "execute", collaborationAllowed: true, collaborationRequestMode: "parallel", remainingSubagentCapacity: 2 } },
    executionContract: { revision: 2 },
    executionContractAdvance: { ...baseInput.executionContractAdvance, required: true, pendingTargets: ["a.ts"] },
    validationCorrection: { active: true, repeatedFailedValidations: 1, validationCommandUnavailable: false, failedValidationCommand: "npm test" },
    effectiveToolChoice: "required",
    recoveryPressure: { stage: "reconsider", occurrence: 2 },
  });
  assert.equal(active.collaborationAllowed, true);
  assert.equal(active.collaborationRequestMode, "parallel");
  assert.equal(active.remainingSubagentCapacity, 2);
  assert.equal(active.executionContractRevision, 2);
  assert.equal(active.executionContractAdvanceRequired, true);
  assert.deepEqual(active.executionContractPendingTargets, ["a.ts"]);
  assert.equal(active.validationCorrectionActive, true);
  assert.equal(active.validationCorrectionRepeatedFailures, 1);
  assert.equal(active.failedValidationCommand, "npm test");
  assert.equal(active.toolChoice, "required");
  assert.equal(active.recoveryStage, "reconsider");
  assert.equal(active.recoveryOccurrence, 2);

  // Caller-added fields (such as stickyCompactionStatus) pass through appendDebugLog unchanged.
  const log = captureDebugLog(t);
  const entry = log.emit("info", "store.runtime_v2_context_prepared", { ...compact, stickyCompactionStatus: "reused" });
  assert.ok(entry);
  assert.equal(JSON.parse(entry.message).stickyCompactionStatus, "reused");
});

test("executionToolPort logs exitCode, workspace-relative cwd, and bounded sanitized errorExcerpt for run_command and execute_validation", async (t) => {
  const executor = load("src/lib/toolExecutor.ts");
  const runtime = load("src/lib/runtime-v2/index.ts");
  const authorization = load("src/store/runtimeV2/executionAuthorization.ts");
  const { createRuntimeV2ToolPort } = load("src/store/runtimeV2/executionToolPort.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");

  const workspace = "/fixture/project";
  const turn = { turnId: "t", sessionKey: `${workspace}:1`, sessionEpoch: "epoch", workspaceKey: workspace, clientSubmissionId: "s" };
  const run = { turnId: "t", runId: "r", sessionKey: turn.sessionKey, sessionEpoch: "epoch", attemptId: "a", parentRunId: null };
  const origAuth = authorization.authorizeToolForCurrentTurn;
  t.mock.method(authorization, "authorizeToolForCurrentTurn", async (input, name, ...rest) =>
    name === "run_command" ? { allowed: true } : origAuth(input, name, ...rest));

  const invoke = async (kind, args, toolResult) => {
    const logs = [];
    const live = createRuntimeV2LiveExecutionState();
    const state = {
      currentWorkspace: workspace,
      currentSessionId: 1,
      sessionsByWorkspace: { [workspace]: [{ id: 1, planLifecycleEpoch: "epoch" }] },
      config: { activeProfile: "local", toolPermissionPolicy: { disabledRiskLevels: [] } },
      runtimeV2Checkpoints: {},
    };
    let aggregate = null;
    let sequence = 0;
    const append = (event) => {
      aggregate = runtime.transition(aggregate, {
        schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
        sequence: sequence++,
        eventId: `event-${sequence}`,
        at: sequence,
        ...event,
      });
      state.runtimeV2Checkpoints.t = runtime.createRuntimeV2Checkpoint({ revision: sequence, aggregate, updatedAt: sequence });
    };
    append({ type: "turn.admitted", turn, strategy: "execute", objective: "Run command", constraints: [], acceptanceCriteria: ["Command passes"], acceptanceCriterionIds: ["c-1"] });
    append({ type: "run.started", run, phase: "validating" });
    const req = { run, kind: "request_model", phase: "validating", idempotencyKey: `model-${kind}`, payload: { mode: "execute" } };
    append({ type: "command.scheduled", run, command: req });
    append({ type: "provider.responded", run, idempotencyKey: req.idempotencyKey, result: { visibleText: "", toolCalls: [{ id: "tc-1", name: "run_command", arguments: args }], diagnostics: [] } });
    live.messages.push({ role: "assistant", content: "", tool_calls: [{ id: "tc-1", type: "function", function: { name: "run_command", arguments: JSON.stringify(args) } }] });
    const command = { idempotencyKey: `cmd-${kind}`, kind, run, phase: "validating", payload: { toolName: "run_command", toolCallId: "tc-1", arguments: args } };
    append({ type: "command.scheduled", run, command });
    const ports = {
      get: () => state,
      set: () => {},
      context: { ...turn, runWorkspace: workspace, runSessionKey: run.sessionKey, runScopeKey: workspace, runSessionId: 1, runSessionEpoch: "epoch", phaseLanguage: "en", runtimeRunIntent: "execute", runtimeContextBudget: { contextLimit: 64000, inputBudget: 48000, outputBudget: 4096, readWindowChars: 12000 } },
      live,
      now: () => 1000,
      nextId: (scope) => scope,
      logStoreEvent: (event, data) => logs.push({ event, data }),
    };
    const mock = t.mock.method(executor, "executeTool", async () => toolResult);
    try {
      const port = createRuntimeV2ToolPort(ports);
      await port.execute({ command, signal: new AbortController().signal });
    } finally {
      mock.mock.restore();
    }
    return logs.find((entry) => entry.event === "runtime_v2_tool_execution_completed")?.data;
  };

  // Failed run_command with absolute workspace cwd, ANSI, secret, workspace path, and >320 chars stderr
  const longStderr = `\x1b[31mError\x1b[0m in ${workspace}/src/app.ts token=supersecret123 ${"x".repeat(400)}`;
  const failed = await invoke(
    "execute_tool",
    { command: "secret-cmd-name", cwd: `${workspace}/packages/app` },
    { success: false, exitCode: 2, durationMs: 42, stdout: "", stderr: longStderr },
  );
  assert.equal(failed.exitCode, 2);
  assert.equal(failed.cwd, "packages/app");
  assert.equal(typeof failed.errorExcerpt, "string");
  assert.ok(failed.errorExcerpt.length <= 320);
  assert.ok(failed.errorExcerpt.endsWith("…"));
  assert.doesNotMatch(failed.errorExcerpt, /\x1b|supersecret123|\/fixture\/project|secret-cmd-name/);
  assert.match(failed.errorExcerpt, /Error in \.\/src\/app\.ts token=\[REDACTED\]/);

  // Outside-workspace absolute cwd is never leaked.
  const outside = await invoke(
    "execute_tool",
    { command: "check", cwd: "/etc/secret" },
    { success: false, exitCode: 1, durationMs: 5, stdout: "boom stdout", stderr: "" },
  );
  assert.equal(outside.exitCode, 1);
  assert.equal(Object.hasOwn(outside, "cwd"), false);
  assert.equal(outside.errorExcerpt, "boom stdout");

  // Succeeded run_command includes exitCode and normalized relative cwd, omits errorExcerpt and empty defaults.
  const passed = await invoke(
    "execute_tool",
    { command: "ok", cwd: "./packages/app/" },
    { success: true, exitCode: 0, durationMs: 9, stdout: "all good", stderr: "" },
  );
  assert.equal(Object.hasOwn(failed, "evidenceVersions"), false);
  assert.equal(passed.exitCode, 0);
  assert.equal(passed.cwd, "packages/app");
  assert.equal(Object.hasOwn(passed, "errorExcerpt"), false);
  assert.equal(Object.hasOwn(passed, "mutationCommitted"), false);
  assert.equal(passed.evidenceVersions.length, 1);

  // Failed execute_validation captures exitCode and stdout fallback excerpt.
  const failedValidation = await invoke(
    "execute_validation",
    { command: "npm test", cwd: workspace },
    { success: false, exitCode: 1, durationMs: 12, stdout: "FAIL assertion mismatch", stderr: "" },
  );
  assert.equal(failedValidation.exitCode, 1);
  assert.equal(failedValidation.cwd, ".");
  assert.equal(failedValidation.errorExcerpt, "FAIL assertion mismatch");
});
