import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader({ "../../lib/ipc": {}, "../../lib/toolExecutor": {} });
const runtime = load("src/lib/runtime-v2/index.ts");
const { deriveProactiveCollaboration } = load("src/store/runtimeV2/proactiveSubagents.ts");
const { providerModeInstruction } = load("src/store/runtimeV2/executionProviderInstruction.ts");
const { ensureVersionedReadFileResultForModel } = load("src/lib/readFileWindow.ts");
const { sha256Hex } = load("src/lib/sha256.ts");
const { childAssignmentInstructions } = load("src/store/runtimeV2/executionSubagentInstruction.ts");
const { recordRuntimeV2JoinedChildAnchor } = load("src/store/runtimeV2/executionSubagentHandoff.ts");
const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
const { projectSubagentRuns } = load("src/lib/subagents.ts");
const { reconcileRuntimeV2SubagentEvents } = load("src/store/runtimeV2/subagentProjection.ts");
const { runtimeV2ExecuteTerminalDecision } = load("src/store/runtimeV2/executionOutcome.ts");
const { parseRuntimeV2ExecutionContractArguments, RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION: contractSchema } =
  load("src/lib/runtime-v2/executionContract.ts");

const turn = {
  workspaceKey: "/fixture",
  sessionKey: "session",
  sessionEpoch: "epoch",
  turnId: "turn",
  clientSubmissionId: "request",
};
const run = {
  sessionKey: "session",
  sessionEpoch: "epoch",
  turnId: "turn",
  runId: "run",
  parentRunId: null,
  attemptId: "attempt",
};

const hashFor = label => `sha256-${sha256Hex(label)}`;

function createHarness() {
  let state = null;
  const apply = draft => {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      eventId: `event-${sequence}`,
      sequence,
      at: sequence + 1,
      ...(state ? { run } : {}),
      ...draft,
    });
    assert.equal(state.events.at(-1)?.sequence, sequence, draft.type);
    return state;
  };
  const schedule = command => apply({ type: "command.scheduled", command });
  const collabFor = (capacity = 2, checkingSchedule) => deriveProactiveCollaboration({
    state,
    preference: "preferred",
    capacity,
    requestMode: "parallel",
    workspace: turn.workspaceKey,
    now: state.updatedAt,
    ...(checkingSchedule ? { checkingSchedule } : {}),
  });
  const decide = (capacity = 2, overrides = {}) => runtime.decideNextCommands(state, {
    subagentCapacity: capacity,
    subagentRequestMode: "parallel",
    subagentPreference: "preferred",
    proactiveCollaboration: collabFor(capacity),
    ...overrides,
  })[0];
  const requestModelAndReply = (toolCalls, { capacity = 2, visibleText = "" } = {}) => {
    const req = decide(capacity);
    assert.equal(req.kind, "request_model");
    schedule(req);
    apply({
      type: "provider.responded",
      idempotencyKey: req.idempotencyKey,
      result: {
        visibleText,
        diagnostics: [],
        toolCalls: toolCalls.map(([name, args], idx) => ({
          id: `call-${state.nextSequence}-${idx}`,
          name,
          arguments: args,
        })),
      },
    });
    return req;
  };
  const runTool = (name, args, result = {}, capacity = 2) => {
    const req = requestModelAndReply([[name, args]], { capacity });
    const exec = decide(capacity);
    assert.equal(exec.kind, "execute_tool");
    assert.equal(exec.payload.toolName, name);
    schedule(exec);
    apply({
      type: "tool.completed",
      idempotencyKey: exec.idempotencyKey,
      status: "succeeded",
      evidence: [],
      ...result,
    });
    return { req, exec };
  };
  const readSource = (path, versionLabel = path, capacity = 2) => {
    const body = `export const content = ${JSON.stringify(versionLabel)};\n`;
    const version = hashFor(versionLabel);
    const evId = `E${state.nextSequence}`;
    runTool("read_file", { path }, {
      modelContent: ensureVersionedReadFileResultForModel(path, body, version),
      evidence: [{ id: evId, kind: "source", target: path, version }],
    }, capacity);
    return version;
  };
  const editFile = (path, prevVersion, nextLabel, capacity = 2) => {
    const nextVersion = hashFor(nextLabel);
    runTool("replace_in_file", { path, search_text: "old", replace_text: "new" }, {
      effectKind: "workspace_change",
      evidence: [{ id: `M${state.nextSequence}`, kind: "mutation", target: path, previousVersion: prevVersion, version: nextVersion }],
    }, capacity);
    return nextVersion;
  };
  const runValidation = (command, passed, capacity = 2) => {
    requestModelAndReply([["run_command", { command, cwd: "." }]], { capacity });
    const exec = decide(capacity);
    assert.equal(exec.kind, "execute_validation");
    schedule(exec);
    const authority = exec.payload.validationAuthority;
    apply({
      type: "validation.completed",
      idempotencyKey: exec.idempotencyKey,
      passed,
      ...(passed ? {} : {
        failureKind: "execution_failed",
        failureReasonCode: "command_exit_nonzero",
      }),
      authority,
      ...runtime.deriveRuntimeV2ValidationBoundary(state, authority.targetPaths),
      evidence: [{ id: `V${state.nextSequence}`, kind: "validation", target: command, version: passed ? "passed" : "failed" }],
      presentation: { toolName: "run_command", target: command, message: passed ? "ok" : "exitCode: 1" },
    });
  };
  apply({
    type: "turn.admitted",
    turn,
    strategy: "execute",
    objective: "Implement fix and verify it cleanly",
    constraints: [],
    acceptanceCriteria: ["Checks pass"],
    acceptanceCriterionIds: ["goal"],
    acceptanceEvidenceRequirements: [null],
    completionRequirement: { kind: "workspace_change" },
    subagentRequirement: "optional",
  });
  apply({ type: "run.started", phase: "observing" });
  return {
    get state() { return state; },
    setState(next) { state = next; },
    apply,
    schedule,
    collabFor,
    decide,
    requestModelAndReply,
    runTool,
    readSource,
    editFile,
    runValidation,
  };
}

function instructionFor(command, overrides = {}) {
  return providerModeInstruction(command, "", {
    hasContractTool: true,
    hasChecklistTool: true,
    hasMutation: true,
    hasReadFile: true,
    workspaceChange: "pending",
    ...overrides,
  });
}

function contractArgs(targetsList, command = "pnpm test") {
  return {
    summary: "Fix independent modules",
    root_causes: ["Root cause confirmed"],
    changes: targetsList.map(targets => ({
      operation: "modify",
      targets: Array.isArray(targets) ? targets : [targets],
      change: `Update ${targets}`,
      expected_outcome: `Fixed ${targets}`,
    })),
    validations: [{ kind: "finite_command", command, expected_outcome: "Passes" }],
  };
}

// ============================================================================
// Blind Spot 1: Contract rejection recovery & parallel write retention
// ============================================================================

test("multi-scope invalid contract with read targets emits one-shot contract_retry then stops on repeat across replay", () => {
  const h = createHarness();
  h.readSource("src/a.ts", "a-v1");
  h.readSource("src/b.ts", "b-v1");
  h.runTool("update_tasks", {
    tasks: [
      { id: "t1", title: "Fix A", kind: "change", status: "pending", targets: ["src/a.ts"] },
      { id: "t2", title: "Fix B", kind: "change", status: "pending", targets: ["src/b.ts"] },
    ],
  });

  // 1st rejection (non-finite command, all targets read)
  h.runTool("record_execution_contract", contractArgs(["src/a.ts", "src/b.ts"], "node scripts/repro.mjs"), {
    status: "blocked",
    failureKind: "protocol_invalid",
    failureReasonCode: "execution_contract_invalid",
    modelContent: "TOOL_BLOCKED: EXECUTION_CONTRACT_REJECTED: unbounded_command_segment",
  });

  const retryReq = h.decide(2);
  assert.equal(retryReq.kind, "request_model");
  assert.equal(retryReq.payload.explainImplementationScope, true);
  assert.equal(retryReq.payload.implementationScopeStage, "contract_retry");
  assert.equal(retryReq.payload.contractRejectionRepair, "fix_and_resubmit");
  const prompt = instructionFor(retryReq);
  assert.match(prompt, /resubmit record_execution_contract before editing so MAIN can schedule parallel writers/i);
  assert.doesNotMatch(prompt, /try a different approach or smaller edit/i);

  // Schedule & fail a 2nd contract attempt -> must NOT re-arm contract_retry
  h.schedule(retryReq);
  h.apply({
    type: "provider.responded",
    idempotencyKey: retryReq.idempotencyKey,
    result: {
      visibleText: "",
      diagnostics: [],
      toolCalls: [{ id: "c2", name: "record_execution_contract", arguments: contractArgs(["src/a.ts", "src/b.ts"], "cat file") }],
    },
  });
  const exec2 = h.decide(2);
  h.schedule(exec2);
  h.apply({
    type: "tool.completed",
    idempotencyKey: exec2.idempotencyKey,
    status: "blocked",
    failureKind: "protocol_invalid",
    failureReasonCode: "execution_contract_invalid",
    evidence: [],
    modelContent: "TOOL_BLOCKED: EXECUTION_CONTRACT_REJECTED: read_only_check",
  });

  h.setState(runtime.replayRuntimeV2Events(structuredClone(h.state.events)));
  const afterSecondFail = h.decide(2);
  assert.equal(afterSecondFail.kind, "request_model");
  assert.equal(afterSecondFail.payload.implementationScopeStage, undefined);
  assert.equal(afterSecondFail.payload.explainImplementationScope, undefined);
  assert.equal(afterSecondFail.payload.contractRejectionRepair, undefined);
});

test("multi-scope invalid contract with unread target prompts reading first without consuming contract_retry, then re-arms contract_retry and dispatches parallel writer", () => {
  const h = createHarness();
  h.readSource("src/a.ts", "a-v1");
  h.readSource("src/notes.md", "notes-v1"); // >1 source so sources guidance already ran cleanly

  // Contract references src/b.ts which is NOT read yet -> rejected as unreadTargets
  h.runTool("record_execution_contract", contractArgs(["src/a.ts", "src/b.ts"], "pnpm test"), {
    status: "blocked",
    failureKind: "protocol_invalid",
    failureReasonCode: "execution_contract_invalid",
    modelContent: "TOOL_BLOCKED: EXECUTION_CONTRACT_REJECTED: Unread targets: src/b.ts",
  });

  const readFirstReq = h.decide(2);
  assert.equal(readFirstReq.kind, "request_model");
  assert.equal(readFirstReq.payload.explainImplementationScope, undefined);
  assert.equal(readFirstReq.payload.implementationScopeStage, undefined);
  assert.equal(readFirstReq.payload.contractRejectionRepair, "read_unread_then_retry");
  const readFirstPrompt = instructionFor(readFirstReq);
  assert.match(readFirstPrompt, /Read the missing target files first, then resubmit record_execution_contract/i);

  // Now read missing target src/b.ts -> contract_retry becomes ready without recoveryPressure!
  h.readSource("src/b.ts", "b-v1");
  const retryAfterRead = h.decide(2);
  assert.equal(retryAfterRead.kind, "request_model");
  assert.equal(retryAfterRead.payload.explainImplementationScope, true);
  assert.equal(retryAfterRead.payload.implementationScopeStage, "contract_retry");
  assert.equal(retryAfterRead.payload.recoveryPressure, undefined);

  // Resubmit valid contract -> parallel writer is automatically scheduled!
  const validArgs = contractArgs(["src/a.ts", "src/b.ts"], "pnpm test");
  h.schedule(retryAfterRead);
  h.apply({
    type: "provider.responded",
    idempotencyKey: retryAfterRead.idempotencyKey,
    result: {
      visibleText: "",
      diagnostics: [],
      toolCalls: [{ id: "contract-ok", name: "record_execution_contract", arguments: validArgs }],
    },
  });
  const contractCmd = h.decide(2);
  h.schedule(contractCmd);
  h.apply({
    type: "tool.completed",
    idempotencyKey: contractCmd.idempotencyKey,
    status: "succeeded",
    evidence: [],
    executionContractReceipt: {
      schemaVersion: contractSchema,
      revision: 1,
      contract: parseRuntimeV2ExecutionContractArguments(validArgs),
    },
  });

  const writeDispatch = h.decide(2);
  assert.equal(writeDispatch.kind, "schedule_subagents");
  assert.equal(writeDispatch.payload.arguments.task_kind, "implement");
  assert.equal(writeDispatch.payload.arguments.access_mode, "write");
  assert.equal(writeDispatch.payload.arguments.required_paths, "src/b.ts");
});

test("single-scope invalid contract skips contract_retry and marks contractRejectionRepair single_scope_optional", () => {
  const h = createHarness();
  h.readSource("src/only.ts", "only-v1");
  h.runTool("update_tasks", {
    tasks: [
      { id: "t1", title: "Fix only file", kind: "change", status: "in_progress", targets: ["src/only.ts"] },
    ],
  });
  h.runTool("record_execution_contract", contractArgs(["src/only.ts"], "node artifacts/_repro.mjs"), {
    status: "blocked",
    failureKind: "protocol_invalid",
    failureReasonCode: "execution_contract_invalid",
    modelContent: "TOOL_BLOCKED: EXECUTION_CONTRACT_REJECTED: unbounded_command_segment",
  });

  const req = h.decide(2);
  assert.equal(req.kind, "request_model");
  assert.equal(req.payload.explainImplementationScope, undefined);
  assert.equal(req.payload.implementationScopeStage, undefined);
  assert.equal(req.payload.contractRejectionRepair, "single_scope_optional");
  const prompt = instructionFor(req);
  assert.match(prompt, /For one indivisible edit target, you may fix the contract or proceed directly to editing/i);
});

// ============================================================================
// Blind Spot 2: Direct Execute post-mutation advisory review
// ============================================================================

test("trivial one-shot edit in validating does not launch an advisory review", () => {
  const h = createHarness();
  const v1 = h.readSource("src/helpers.ts", "helpers-v1");
  h.editFile("src/helpers.ts", v1, "helpers-v2");
  h.apply({ type: "phase.changed", phase: "validating", reason: "Check edit" });

  assert.deepEqual(h.collabFor(2), { reason: "no_independent_scope" });
  const cmd = h.decide(2);
  assert.equal(cmd.kind, "request_model");
  assert.equal(cmd.payload.mode, "validate");
});

test("post-mutation convergence pressure triggers versioned advisory review with fresh-read & advisory enforcement", async () => {
  const file = "src/helpers.ts";
  const bodyV2 = "export const helpers = 'v2';\n";
  const versionV2 = `sha256-${sha256Hex(bodyV2)}`;
  const bodyV3 = "export const helpers = 'v3';\n";
  const versionV3 = `sha256-${sha256Hex(bodyV3)}`;
  let diskVersion = versionV2;

  const mocked = createTsModuleLoader({
    "./executionAggregate": { aggregateForCurrentTurn: () => h.state },
    "./sessionSourceCarryover": { defaultReadWorkspaceFileVersion: async target => target === file ? diskVersion : null },
    "../../lib/subagents": { resolveSubagentCapacityPolicy: () => ({ maxActiveRequests: 4, modelRequestMode: "parallel" }) },
    "../../lib/ipc": {},
    "../../lib/toolExecutor": {},
  });
  const { automaticReviewAdmission, verifyAutomaticReviewResult } = mocked("src/store/runtimeV2/executionAutomaticReview.ts");

  // Scenario 1: unverified post-mutation tool in validating (e.g. repro script) triggers advisory review
  const h = createHarness();
  const v1 = h.readSource(file, "v1");
  h.editFile(file, v1, bodyV2);
  // Overwrite version hash in state to exact bodyV2 digest for realistic version check
  const mutEv = h.state.events.findLast(e => e.type === "tool.completed");
  mutEv.evidence[0].version = versionV2;
  h.apply({ type: "phase.changed", phase: "validating", reason: "Verify" });
  assert.deepEqual(h.collabFor(2), { reason: "no_independent_scope" });

  // Run an unverified tool (plain command, not an admitted validation)
  h.runTool("run_command", { command: "node _repro.mjs" }, { modelContent: "Shell result only" });
  const collab = h.collabFor(2);
  assert.ok(collab && "candidate" in collab, "unverified post-mutation attempt should trigger advisory review");
  assert.ok(collab.candidate.scopeKey.startsWith(runtime.RUNTIME_V2_ADVISORY_REVIEW_SCOPE_PREFIX));
  assert.deepEqual(collab.candidate.reviewVersions, [{ path: file, version: versionV2 }]);

  const schedCmd = h.decide(2);
  assert.equal(schedCmd.kind, "schedule_subagents");
  assert.equal(schedCmd.payload.automaticReviewKey, collab.candidate.scopeKey);
  assert.equal(schedCmd.payload.scheduleOrigin, undefined);

  // Verify scheduler admission succeeds when checking the scheduled command
  h.schedule(schedCmd);
  const admitted = automaticReviewAdmission({
    get: () => ({ config: {} }),
    now: () => h.state.updatedAt,
    context: { runWorkspace: turn.workspaceKey, turnInputContextSignals: { subagentPreference: "preferred" } },
  }, schedCmd);
  assert.ok(admitted);
  assert.equal(admitted.candidate.scopeKey, collab.candidate.scopeKey);

  const { jobs } = runtime.scheduleRuntimeV2Subagents({
    parentRun: run,
    candidates: [admitted.candidate],
    existingJobs: h.state.subagents,
    maxActiveJobs: 2,
    requestedAt: h.state.updatedAt,
    nextId: () => "adv-1",
  });
  const [job] = jobs;
  assert.equal(runtime.isRuntimeV2AdvisoryDirectReviewJob(job), true);
  assert.match(childAssignmentInstructions(job, false).join("\n"), /Read the assigned source file yourself/);
  h.apply({ type: "subagents.scheduled", jobs, maxActiveSubagents: 2 });
  h.apply({ type: "command.completed", idempotencyKey: schedCmd.idempotencyKey, status: "succeeded" });
  h.apply({ type: "subagent.telemetry", telemetry: { jobId: jobs[0].id, phase: "request_opened", at: h.state.updatedAt + 1 } });

  // Grounded fresh child read passes verifyAutomaticReviewResult; ungrounded or stale is canceled
  const traces = [];
  const reviewPorts = {
    get: () => ({ config: {} }),
    now: () => h.state.updatedAt,
    context: { runWorkspace: turn.workspaceKey, turnInputContextSignals: { subagentPreference: "preferred" } },
    logStoreEvent: (name, data) => traces.push({ name, data }),
  };
  const validResult = await verifyAutomaticReviewResult(reviewPorts, {
    job,
    status: "completed",
    summary: "Index mismatch at line 10 [BLOCKING]",
    inheritedEvidence: [],
    evidence: [{ id: "C1", kind: "source", target: file, version: versionV2 }],
    report: {
      schemaVersion: "runtime-v2-subagent-report.v1",
      summary: "Index mismatch",
      unresolved: [],
      findings: [{ id: "f1", severity: "blocking", statement: "[BLOCKING] Off-by-one bug", evidenceIds: ["C1"] }],
    },
  });
  assert.equal(validResult.status, "completed");
  assert.equal(validResult.report.findings.length, 1);

  const ungrounded = await verifyAutomaticReviewResult(reviewPorts, {
    job,
    status: "completed",
    summary: "Claim without reading",
    inheritedEvidence: [{ id: "E1", kind: "source", target: file, version: v1 }],
    evidence: [],
    report: {
      schemaVersion: "runtime-v2-subagent-report.v1",
      summary: "Claim",
      unresolved: [],
      findings: [{ id: "f2", severity: "blocking", statement: "Guessed", evidenceIds: ["parent:E1"] }],
    },
  });
  assert.equal(ungrounded.status, "canceled");
  assert.equal(traces.at(-1).data.reason, "current_child_citation_missing");

  diskVersion = versionV3;
  const stale = await verifyAutomaticReviewResult(reviewPorts, validResult);
  assert.equal(stale.status, "canceled");
  assert.equal(traces.at(-1).data.reason, "source_version_unconfirmed");

  // Commit validResult and confirm findings are forced to advisory across all consumers
  h.apply({ type: "subagent.telemetry", telemetry: { jobId: job.id, phase: "closed", at: h.state.updatedAt + 1 } });
  h.apply({
    type: "subagent.completed",
    jobId: job.id,
    status: "completed",
    summary: validResult.summary,
    evidence: validResult.evidence,
    report: validResult.report,
  });
  assert.equal(runtime.deriveRuntimeV2ReviewDispositionLedger(h.state).pendingBlockingCount, 0);

  const live = createRuntimeV2LiveExecutionState();
  const handoff = recordRuntimeV2JoinedChildAnchor(live, validResult, false, "A", h.state);
  const anchorText = live.messages.at(-1)?.content || "";
  assert.match(anchorText, /\[ADVISORY\]/);
  assert.doesNotMatch(anchorText, /Action required:/);
  h.apply({
    type: "subagent.handoff_delivered",
    jobId: job.id,
    contextEntryId: handoff.contextEntryId,
    evidenceIds: handoff.evidenceIds,
    ...(handoff.citationPrefix ? { citationPrefix: handoff.citationPrefix } : {}),
  });
  const checkpoint = runtime.createRuntimeV2Checkpoint({
    aggregate: h.state,
    revision: h.state.nextSequence,
    updatedAt: h.state.updatedAt,
  });
  const [panelRecord] = projectSubagentRuns(
    reconcileRuntimeV2SubagentEvents([], h.state, {}, "zh"),
    { turn: checkpoint },
  );
  assert.equal(panelRecord.findings[0].severity, "advisory");

  // Another edit WITHOUT a newer validation failure after the completed advisory review must NOT re-trigger
  h.apply({ type: "phase.changed", phase: "acting", reason: "Fix" });
  h.editFile(file, versionV2, bodyV3);
  h.state.events.findLast(e => e.type === "tool.completed").evidence[0].version = versionV3;
  h.apply({ type: "phase.changed", phase: "validating", reason: "Re-verify" });
  assert.deepEqual(h.collabFor(2), { reason: "no_independent_scope" });

  // Now fail validation AFTER the first review, then edit again -> re-triggers for the newer edit
  h.runValidation("pnpm test", false);
  h.apply({ type: "phase.changed", phase: "acting", reason: "Retry fix" });
  h.editFile(file, versionV3, "helpers-v4");
  h.apply({ type: "phase.changed", phase: "validating", reason: "Re-verify 2" });
  const secondReview = h.collabFor(2);
  assert.ok(secondReview && "candidate" in secondReview, "new failure after prior review allows fresh review on new edit");
  assert.ok(secondReview.candidate.scopeKey.startsWith(runtime.RUNTIME_V2_ADVISORY_REVIEW_SCOPE_PREFIX));
  assert.notEqual(secondReview.candidate.scopeKey, job.scopeKey);
});

test("iterative mutation count >= 2 triggers advisory review in validating and still-running review joins cleanly on passing validation", () => {
  const h = createHarness();
  const v1 = h.readSource("src/algo.ts", "algo-v1");
  const v2 = h.editFile("src/algo.ts", v1, "algo-v2");
  h.editFile("src/algo.ts", v2, "algo-v3");
  h.apply({ type: "phase.changed", phase: "validating", reason: "Check iterative edit" });

  const collab = h.collabFor(2);
  assert.ok(collab && "candidate" in collab);
  const schedCmd = h.decide(2);
  assert.equal(schedCmd.kind, "schedule_subagents");
  h.schedule(schedCmd);
  const { jobs } = runtime.scheduleRuntimeV2Subagents({
    parentRun: run,
    candidates: [collab.candidate],
    existingJobs: h.state.subagents,
    maxActiveJobs: 2,
    requestedAt: h.state.updatedAt,
    nextId: () => "adv-live",
  });
  h.apply({ type: "subagents.scheduled", jobs, maxActiveSubagents: 2 });
  h.apply({ type: "command.completed", idempotencyKey: schedCmd.idempotencyKey, status: "succeeded" });
  h.apply({ type: "subagent.telemetry", telemetry: { jobId: jobs[0].id, phase: "request_opened", at: h.state.updatedAt + 1 } });

  // Parent runs finite validation and passes while advisory review is still running
  h.runValidation("pnpm test", true);
  assert.equal(runtimeV2ExecuteTerminalDecision({ aggregate: h.state, signal: new AbortController().signal }), null);
  h.requestModelAndReply([], { visibleText: "All checks passed." });

  // shouldJoinVerifiedExecuteReads triggers finalJoin to cancel the unneeded active review
  const join = h.decide(2);
  assert.equal(join.kind, "join_subagents");
  assert.equal(join.payload.finalJoin, true);
  assert.deepEqual(join.payload.jobIds, [jobs[0].id]);
});
