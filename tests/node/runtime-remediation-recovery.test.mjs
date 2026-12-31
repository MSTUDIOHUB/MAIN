import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const kernel = load("src/lib/runtime/index.ts");
const review = load("src/store/runtime/workPlanAdapter.ts");
const { selectRuntimeV2ProviderToolDefinitions } = load("src/store/runtime/executionProviderTools.ts");
const { runtimeV2ToolDefinitions } = load("src/store/runtime/executionToolDefinitions.ts");
const { buildCompactRuntimeV2ConcludeConversation } = load("src/store/runtime/executionConcludeContext.ts");

const turn = {
  workspaceKey: "/fixture-recovery",
  sessionKey: "session-rec",
  sessionEpoch: "epoch-rec",
  clientSubmissionId: "sub-rec",
  turnId: "turn-rec",
};

const run = {
  sessionKey: turn.sessionKey,
  sessionEpoch: turn.sessionEpoch,
  turnId: turn.turnId,
  runId: "run-rec",
  parentRunId: null,
  attemptId: "attempt-rec",
};

function ev(state, type, fields = {}) {
  return kernel.transition(state, {
    schemaVersion: kernel.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence: state ? state.nextSequence : 0,
    eventId: `rec-ev-${(state?.nextSequence ?? 0) + 1}`,
    at: (state?.updatedAt ?? 0) + 1,
    type,
    ...fields,
  });
}

test("checkpoint restore preserves pending blocking review findings, conditional tool surface, and terminal finality without duplicate concludes", () => {
  const plan = kernel.sealWorkPlanV1({
    createdAt: 1,
    evidence: [],
    draft: {
      schemaVersion: kernel.WORK_PLAN_V1_SCHEMA_VERSION,
      objective: "Build and verify MFramework Pool",
      summary: "Pool implementation",
      findings: [],
      risks: [],
      assumptions: [],
      blockingQuestions: [],
      sameTurnDefectCorrection: "authorized",
      steps: [
        { title: "Create Pool", operation: "create", targets: ["Assets/Pool.cs"], basis: [], change: "Add Pool", expectedOutcome: "Pool created", dependsOn: [] },
      ],
      validations: [{ kind: "advisory", stepIndexes: [0], command: "manual_verification", expectedOutcome: "Manual Unity verification", required: false }],
    },
  });
  const commit = review.createRuntimeV2PlanReviewCommit({ plan, turn, run, requestId: "req-rec", createdAt: 1 });
  let state = ev(null, "turn.admitted", { turn, strategy: "plan", objective: plan.draft.objective, constraints: [], acceptanceCriteria: ["Pool works"] });
  state = ev(state, "run.started", { run, phase: "planning" });
  state = ev(state, "work_plan.sealed", { run, workPlan: review.toRuntimeV2WorkPlanReference(plan), sealedPlan: plan, reviewCommit: commit });
  state = ev(state, "work_plan.approved", { run, workPlan: review.toRuntimeV2WorkPlanReference(plan, "approved") });
  state = ev(state, "phase.changed", { run, phase: "acting", reason: "Executing" });
  state = ev(state, "command.scheduled", {
    run, command: { idempotencyKey: "mut-pool", kind: "execute_tool", run, phase: "acting", payload: { toolName: "write_file", arguments: { path: "Assets/Pool.cs", content: "// pool" } } },
  });
  state = ev(state, "tool.completed", {
    run, idempotencyKey: "mut-pool", status: "succeeded", effectKind: "workspace_change",
    mutationRequests: [{ target: "Assets/Pool.cs", operation: "create" }],
    evidence: [{ id: "m-pool", kind: "mutation", target: "Assets/Pool.cs", version: "sha256-" + "1".repeat(64) }],
  });

  const allDefs = runtimeV2ToolDefinitions();
  const cmdBeforeReview = { idempotencyKey: "c1", kind: "request_model", run, phase: "acting", payload: { mode: "execute", collaborationAllowed: true } };
  const toolsBefore = selectRuntimeV2ProviderToolDefinitions({
    ports: {
      context: { turnId: turn.turnId, runWorkspace: turn.workspaceKey, runSessionKey: turn.sessionKey },
      live: { childWriteScopes: new Map() },
      get: () => ({
        currentTurnId: turn.turnId,
        conversationTurns: [{ id: turn.turnId }],
        runtimeV2Checkpoints: { [turn.turnId]: kernel.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt }) },
      }),
    },
    command: cmdBeforeReview,
    available: allDefs,
  });
  assert.equal(toolsBefore.some((t) => t.function.name === "resolve_review_finding"), false, "KV cache prefix stays unchanged when no review completed");

  // Schedule & complete review with [BLOCKING] finding, then checkpoint-roundtrip!
  state = ev(state, "subagents.scheduled", {
    run,
    maxActiveSubagents: 2,
    jobs: [{
      id: "rev-1",
      run: { ...run, runId: "c-rev-1", parentRunId: run.runId },
      parentRunId: run.runId,
      scopeKey: "pool-audit",
      taskKind: "review",
      accessMode: "read",
      objective: "Audit Pool.cs",
      allowedPaths: ["Assets/Pool.cs"],
      status: "queued",
      requestedAt: 5,
      firstTokenAt: null,
      closedAt: null,
      summary: null,
    }],
  });
  const poolMutationEv = { id: "m-pool", kind: "mutation", target: "Assets/Pool.cs", version: "sha256-" + "1".repeat(64) };
  const report = kernel.compileRuntimeV2SubagentTextReport({
    summary: "[BLOCKING] Assets/Pool.cs: Missing type base (parent:m-pool).",
    evidence: [{ id: "rev-1-ev", kind: "subagent", target: "Assets/Pool.cs", version: "sha256-" + "1".repeat(64) }],
    inheritedEvidence: [poolMutationEv],
  });
  state = ev(state, "subagent.telemetry", { run, telemetry: { jobId: "rev-1", phase: "request_opened", at: 6 } });
  state = ev(state, "subagent.telemetry", { run, telemetry: { jobId: "rev-1", phase: "closed", at: 7 } });
  state = ev(state, "subagent.completed", {
    run, jobId: "rev-1", status: "completed", summary: report.summary,
    evidence: [{ id: "rev-1-ev", kind: "subagent", target: "Assets/Pool.cs", version: "sha256-" + "1".repeat(64) }],
    inheritedEvidence: [poolMutationEv],
    report,
  });
  state = ev(state, "subagent.handoff_delivered", { run, jobId: "rev-1", contextEntryId: "child:rev-1", evidenceIds: ["rev-1-ev"] });

  const cp1 = kernel.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
  const raw1 = JSON.parse(JSON.stringify(kernel.serializeRuntimeV2CheckpointMap({ [turn.turnId]: cp1 })));
  const restored1 = kernel.normalizeRuntimeV2Checkpoint(raw1[turn.turnId], turn).aggregate;

  const restoredLedger = kernel.deriveRuntimeV2ReviewDispositionLedger(restored1);
  assert.equal(restoredLedger.pendingBlockingCount, 1);
  assert.equal(restoredLedger.pendingBlockingFindings[0].findingId, "rev-1:f1");

  const toolsAfter = selectRuntimeV2ProviderToolDefinitions({
    ports: {
      context: { turnId: turn.turnId, runWorkspace: turn.workspaceKey, runSessionKey: turn.sessionKey },
      live: { childWriteScopes: new Map() },
      get: () => ({ currentTurnId: turn.turnId, conversationTurns: [{ id: turn.turnId }], runtimeV2Checkpoints: { [turn.turnId]: raw1[turn.turnId] } }),
    },
    command: cmdBeforeReview,
    available: allDefs,
  });
  assert.equal(toolsAfter.some((t) => t.function.name === "resolve_review_finding"), true, "restored blocking review exposes resolve_review_finding");

  // Resolve finding + finalize cleanly + restore terminal checkpoint
  const resolveArgs = { finding_id: "rev-1:f1", disposition: "falsified", summary: "Base class confirmed.", verification_evidence_ids: ["m-pool"] };
  // Use current source evidence to falsify cleanly
  let settled = ev(restored1, "observation.recorded", { run, evidence: { id: "src-pool", kind: "source", target: "Assets/Pool.cs", version: "sha256-" + "1".repeat(64) } });
  const argsWithSrc = { ...resolveArgs, verification_evidence_ids: ["src-pool"] };
  settled = ev(settled, "command.scheduled", { run, command: { idempotencyKey: "res-1", kind: "execute_tool", run, phase: "acting", payload: { toolName: "resolve_review_finding", arguments: argsWithSrc } } });
  settled = ev(settled, "tool.completed", { run, idempotencyKey: "res-1", status: "succeeded", operationName: "resolve_review_finding", effectKind: "observation", evidence: [], modelContent: JSON.stringify(argsWithSrc) });

  assert.equal(kernel.canFinalizeApprovedWorkPlanWithoutModel(settled), true);
  const { runtimeV2ExecuteTerminalDecision } = load("src/store/runtime/executionOutcome.ts");
  const terminal = aggregate => runtimeV2ExecuteTerminalDecision({ aggregate, signal: new AbortController().signal });
  const read = { id: "pending-read", name: "read_file", arguments: { path: "Assets/Pool.cs" } };
  const pending = { ...settled, pendingToolCalls: [read] };
  assert.equal(kernel.canFinalizeApprovedWorkPlanWithoutModel(pending), false);
  assert.equal(terminal(pending), null, "a covered plan still has an accepted action to execute");
  const command = kernel.decideNextCommands(pending)[0];
  assert.equal(command.payload.toolName, read.name);
  const running = ev(pending, "command.scheduled", { run, command });
  assert.equal(terminal(running), null);
  assert.equal(terminal(settled).resultKind, "success");
  settled = ev(settled, "phase.changed", { run, phase: "validating", reason: "Validate implementation" });
  settled = ev(settled, "phase.changed", { run, phase: "finalizing", reason: "Zero-LLM finalize" });
  const finalProj = kernel.buildRuntimeV2FinalProjection(settled, "final-rec", "success", "已批准 WorkPlan 完成", undefined, "zh");
  const outcome = { resultKind: "success", reason: "已批准 WorkPlan 完成", completedAt: settled.updatedAt + 1, finalProjectionId: finalProj.id };
  settled = ev(settled, "run.completed", { run, outcome, finalProjection: finalProj });
  settled = ev(settled, "projection.published", { run, audience: "final", projectionId: finalProj.id, projection: finalProj });
  settled = ev(settled, "turn.completed", { turn, runId: run.runId, outcome });

  const cp2 = kernel.createRuntimeV2Checkpoint({ aggregate: settled, revision: settled.nextSequence, updatedAt: settled.updatedAt });
  const raw2 = JSON.parse(JSON.stringify(kernel.serializeRuntimeV2CheckpointMap({ [turn.turnId]: cp2 })));
  const restoredFinal = kernel.normalizeRuntimeV2Checkpoint(raw2[turn.turnId], turn).aggregate;
  assert.equal(kernel.decideNextCommands(restoredFinal).length, 0, "restored terminal checkpoint schedules no extra commands or concludes");

  // Post-approval user guidance disables zero-LLM skip, compacts conclude history cleanly, and preserves both reply and ledger
  let guided = ev(restored1, "guidance.admitted", { run, text: "请解释为什么 Pool 设计成单继承" });
  const guideSrcArgs = { finding_id: "rev-1:f1", disposition: "falsified", summary: "ok", verification_evidence_ids: ["src-pool"] };
  guided = ev(guided, "observation.recorded", { run, evidence: { id: "src-pool", kind: "source", target: "Assets/Pool.cs", version: "sha256-" + "1".repeat(64) } });
  guided = ev(guided, "command.scheduled", { run, command: { idempotencyKey: "res-g", kind: "execute_tool", run, phase: "acting", payload: { toolName: "resolve_review_finding", arguments: guideSrcArgs } } });
  guided = ev(guided, "tool.completed", { run, idempotencyKey: "res-g", status: "succeeded", operationName: "resolve_review_finding", effectKind: "observation", evidence: [], modelContent: JSON.stringify(guideSrcArgs) });

  assert.equal(kernel.canFinalizeApprovedWorkPlanWithoutModel(guided), false, "post-approval guidance disables zero-LLM finalization skip");

  const hugeCode = "public class Pool {}\n".repeat(120);
  const replayStub = {
    model: "thinking-model",
    content: "",
    reasoningContent: "Need to write Pool.cs. ".repeat(20),
    toolCalls: [{ id: "raw-tc1", name: "write_file", arguments: JSON.stringify({ path: "Assets/Pool.cs", content: hugeCode }) }],
  };
  const origMessages = [
    { role: "system", content: "Approved plan anchor" },
    { role: "user", content: "Implement Pool" },
    { role: "assistant", content: "", providerAssistantReplay: replayStub, tool_calls: [{ id: "tc1", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "Assets/Pool.cs", content: hugeCode }) } }] },
    { role: "tool", tool_call_id: "tc1", content: "OK: written\n" + hugeCode },
    { role: "user", content: "请解释为什么 Pool 设计成单继承", runtimeGuidanceId: "g-1" },
  ];
  const compacted = buildCompactRuntimeV2ConcludeConversation({ messages: origMessages, aggregate: guided, language: "zh" });
  assert.equal(origMessages[3].content.length > 600, true, "original canonical messages remain unmutated");
  assert.match(compacted[3].content, /Compacted for conclude/);
  assert.ok(JSON.parse(compacted[2].tool_calls[0].function.arguments).compactedFromChars > 600);
  assert.equal(compacted[2].providerAssistantReplay, undefined, "compacting arguments clears stale providerAssistantReplay");
  assert.equal(compacted[4].content, "请解释为什么 Pool 设计成单继承");
  const current = compacted.at(-1);
  assert.equal(current.runtimeSystemOrigin, "main_runtime_v2");
  assert.match(current.content, /本轮最新执行回执/);
  assert.match(current.content, /Pool\.cs/);
  for (const [file, method] of [["src/lib/cloudProtocol.ts", "projectCloudNonLeadingRuntimeNotes"],
    ["src/lib/omlxOutboundCacheCompatibility.ts", "projectOmlxOutboundMessages"]]) {
    const projected = load(file)[method](compacted);
    assert.equal(projected.at(-1).role, "user");
    assert.ok(projected.at(-1).content.endsWith(current.content));
    assert.equal(current.role, "system");
  }

  const { buildRuntimeV2DecisionView } = load("src/store/runtime/executionProviderDecisionView.ts");
  const { estimateMessagesTokens } = load("src/lib/contextTrim.ts");
  const rejectedMutationMessages = [
    { role: "system", content: "[MAIN RUNTIME V2]" },
    { role: "user", content: "Update Pool.cs" },
    { role: "assistant", content: "", providerAssistantReplay: replayStub, tool_calls: [{ id: "tc-fail", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "Assets/Pool.cs", content: hugeCode }) } }] },
    { role: "tool", tool_call_id: "tc-fail", content: "patch_mismatch: line 1" },
  ];
  const baseTokens = estimateMessagesTokens([{ role: "assistant", content: "" }]);
  const replayTokens = estimateMessagesTokens([{ role: "assistant", content: "", providerAssistantReplay: replayStub }]);
  assert.ok(replayTokens > baseTokens, "estimateMessagesTokens counts providerAssistantReplay.reasoningContent");
  const { deriveRuntimeV2ProviderEffectFacts } = load("src/store/runtime/executionProviderEffectFacts.ts");
  const decisionView = buildRuntimeV2DecisionView(rejectedMutationMessages, {
    ...deriveRuntimeV2ProviderEffectFacts(null),
    correctiveMutationFailureToolCallIds: new Set(["tc-fail"]),
  });
  const compactedAssistant = decisionView.find((m) => m.role === "assistant" && m.tool_calls?.length);
  assert.equal(compactedAssistant.providerAssistantReplay, undefined, "redacting corrective failure clears providerAssistantReplay");

  const guidedFinal = kernel.buildRuntimeV2FinalProjection(guided, "final-guided", "success", "ok", "Pool 采用单继承是因为接口职责清晰。", "zh");
  assert.match(guidedFinal.markdown, /Pool 采用单继承是因为接口职责清晰/);
  assert.match(guidedFinal.markdown, /#### 验收与交付事实/);
  assert.match(guidedFinal.markdown, /Assets\/Pool\.cs/);

  const { createProviderHttpError, classifyProviderRequestFailure } = load("src/lib/providerRequestFailure.ts");
  const { classifyAndRecordRuntimeV2ProviderAttemptError } = load("src/store/runtime/executionProviderErrorClassification.ts");
  for (const status of [429, 503]) {
    const err = createProviderHttpError(
      status,
      "Rate Limited",
      '{"error":{"type":"rate_limit_error","message":"Request limit for tools was exceeded; wait before retrying."}}',
      "30",
    );
    const classified = classifyAndRecordRuntimeV2ProviderAttemptError({
      error: err,
      textEnvelope: false,
      attemptVariant: "native_tools",
      command: { kind: "request_model", idempotencyKey: "k-rate", run },
      live: { messages: [], provenStructuredToolTransports: new Set() },
      logStoreEvent() {},
    });
    assert.equal(classified.protocolFallbackAllowed, false, `status ${status} must not swap transports`);
    assert.equal(classified.lastError, err, `status ${status} must retain original HTTP failure`);
    assert.deepEqual(classifyProviderRequestFailure(classified.lastError), {
      kind: "transient", status, code: "rate_limit_error", retryAfterMs: 30_000,
    });
  }
});

test("advisory-only review findings do not inject resolve_review_finding into tool schema; blocking findings admit it monotonically", () => {
  let state = ev(null, "turn.admitted", {
    turn, strategy: "execute", objective: "Edit and review Pool.cs", constraints: [], acceptanceCriteria: ["Pool works"],
  });
  state = ev(state, "run.started", { run, phase: "acting" });
  state = ev(state, "command.scheduled", {
    run, command: { idempotencyKey: "mut-1", kind: "execute_tool", run, phase: "acting",
      payload: { toolName: "write_file", arguments: { path: "Assets/Pool.cs", content: "// pool" } } },
  });
  state = ev(state, "tool.completed", {
    run, idempotencyKey: "mut-1", status: "succeeded", effectKind: "workspace_change",
    mutationRequests: [{ target: "Assets/Pool.cs", operation: "create" }],
    evidence: [{ id: "m-1", kind: "mutation", target: "Assets/Pool.cs", version: "sha256-" + "1".repeat(64) }],
  });
  state = ev(state, "subagents.scheduled", {
    run, maxActiveSubagents: 2, jobs: [{
      id: "rev-adv", run: { ...run, runId: "c-adv", parentRunId: run.runId }, parentRunId: run.runId,
      scopeKey: "adv-review", taskKind: "review", accessMode: "read", objective: "Review Pool.cs",
      allowedPaths: ["Assets/Pool.cs"], status: "queued", requestedAt: 5, firstTokenAt: null, closedAt: null, summary: null,
    }],
  });
  const advReport = kernel.compileRuntimeV2SubagentTextReport({
    summary: "[ADVISORY] Assets/Pool.cs: consider adding XML doc comment (rev-ev-1).",
    evidence: [{ id: "rev-ev-1", kind: "source", target: "Assets/Pool.cs", version: "sha256-" + "1".repeat(64) }],
  });
  state = ev(state, "subagent.telemetry", { run, telemetry: { jobId: "rev-adv", phase: "request_opened", at: 6 } });
  state = ev(state, "subagent.telemetry", { run, telemetry: { jobId: "rev-adv", phase: "closed", at: 7 } });
  state = ev(state, "subagent.completed", {
    run, jobId: "rev-adv", status: "completed", summary: advReport.summary,
    evidence: [{ id: "rev-ev-1", kind: "source", target: "Assets/Pool.cs", version: "sha256-" + "1".repeat(64) }],
    report: advReport,
  });

  const allDefs = runtimeV2ToolDefinitions();
  const live = { childWriteScopes: new Map(), admittedDynamicToolNames: new Set() };
  const cmd = { idempotencyKey: "req-1", kind: "request_model", run, phase: "acting", payload: { mode: "execute", collaborationAllowed: true } };
  const select = (agg) => selectRuntimeV2ProviderToolDefinitions({
    ports: {
      context: { turnId: turn.turnId, runWorkspace: turn.workspaceKey, runSessionKey: turn.sessionKey },
      live,
      get: () => ({
        currentTurnId: turn.turnId,
        conversationTurns: [{ id: turn.turnId }],
        runtimeV2Checkpoints: { [turn.turnId]: kernel.createRuntimeV2Checkpoint({ aggregate: agg, revision: agg.nextSequence, updatedAt: agg.updatedAt }) },
      }),
    },
    command: cmd,
    available: allDefs,
  }).map((t) => t.function.name);

  const afterAdvisory = select(state);
  assert.equal(afterAdvisory.includes("resolve_review_finding"), false, "advisory-only review must not churn tool schema");

  // Once a blocking finding arrives, resolve_review_finding appends at the tail and stays monotonically present after resolution.
  state = ev(state, "subagents.scheduled", {
    run, maxActiveSubagents: 2, jobs: [{
      id: "rev-blk", run: { ...run, runId: "c-blk", parentRunId: run.runId }, parentRunId: run.runId,
      scopeKey: "blk-review", taskKind: "review", accessMode: "read", objective: "Review Pool.cs again",
      allowedPaths: ["Assets/Pool.cs"], status: "queued", requestedAt: 8, firstTokenAt: null, closedAt: null, summary: null,
    }],
  });
  const blkReport = kernel.compileRuntimeV2SubagentTextReport({
    summary: "[BLOCKING] Assets/Pool.cs: missing null guard (rev-ev-2).",
    evidence: [{ id: "rev-ev-2", kind: "source", target: "Assets/Pool.cs", version: "sha256-" + "1".repeat(64) }],
  });
  state = ev(state, "subagent.telemetry", { run, telemetry: { jobId: "rev-blk", phase: "request_opened", at: 9 } });
  state = ev(state, "subagent.telemetry", { run, telemetry: { jobId: "rev-blk", phase: "closed", at: 10 } });
  state = ev(state, "subagent.completed", {
    run, jobId: "rev-blk", status: "completed", summary: blkReport.summary,
    evidence: [{ id: "rev-ev-2", kind: "source", target: "Assets/Pool.cs", version: "sha256-" + "1".repeat(64) }],
    report: blkReport,
  });

  const afterBlocking = select(state);
  assert.equal(afterBlocking.includes("resolve_review_finding"), true);
  assert.deepEqual(afterBlocking.slice(0, afterAdvisory.length), afterAdvisory, "blocking tool must append at the tail");

  // Resolving the blocking finding keeps resolve_review_finding stably present for the rest of the run.
  state = ev(state, "observation.recorded", {
    run, evidence: { id: "src-1", kind: "source", target: "Assets/Pool.cs", version: "sha256-" + "1".repeat(64) },
  });
  const resolveArgs = { finding_id: "rev-blk:f1", disposition: "falsified", summary: "Checked", verification_evidence_ids: ["src-1"] };
  state = ev(state, "command.scheduled", {
    run, command: { idempotencyKey: "res-1", kind: "execute_tool", run, phase: "acting", payload: { toolName: "resolve_review_finding", arguments: resolveArgs } },
  });
  state = ev(state, "tool.completed", {
    run, idempotencyKey: "res-1", status: "succeeded", operationName: "resolve_review_finding", effectKind: "observation", evidence: [], modelContent: JSON.stringify(resolveArgs),
  });
  assert.deepEqual(select(state), afterBlocking, "admitted resolve_review_finding must stay monotonically in wire schema");
});
