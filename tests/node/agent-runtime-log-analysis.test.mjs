import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  analyzeAgentRuntimeEvents,
  analyzeAgentRuntimeLog,
  parseAgentRuntimeLog,
} from "../../scripts/analyze-agent-runtime-log.mjs";

test("context audit joins physical attempts in dispatch order and handles cache cliffs, changes, and missing usage", () => {
  const owner = { schemaVersion: 1, processId: "fixture-process", turnId: "turn", runId: "parent", lane: "main" };
  const event = (suffix, payload) => ({ event: `store.runtime_v2_${suffix}`, timestamp: "1796009980.000", payload });
  const dispatch = (sequence, prefixChanges = [], ownerOverrides = {}) => event("provider_context_audit", {
    ...owner, commandKey: `command-${sequence}`, dispatchSequence: sequence, dispatchedAt: 10000 + sequence,
    previousDispatchSequence: sequence > 1 ? sequence - 1 : null, prefixChanges, estimatedInputTokens: 10000,
    estimates: { workspaceRules: 300, skillCatalog: 1600, skillBody: 400, mcpSchema: 1100 }, ...ownerOverrides,
  });
  const settle = (sequence, inputTokens, cachedInputTokens, ownerOverrides = {}) => event("provider_context_audit_settled", {
    ...owner, dispatchSequence: sequence, inputTokens, cachedInputTokens, outputTokens: 12,
    mcpSchemasWithoutCall: 1, estimatedMcpTokensWithoutCall: 300, ...ownerOverrides,
  });
  const second = dispatch(2, ["tool_order", "message_history"]);
  const report = analyzeAgentRuntimeEvents([
    dispatch(1), second, second, dispatch(3), dispatch(4, ["model", "protocol"]), dispatch(5, ["compaction"]),
    dispatch(6, [], { runId: "child", lane: "child", parentRunId: "parent" }),
    dispatch(7, [], { runId: "plan", lane: "plan" }),
    settle(2, 22000, 0), settle(1, 12000, 11000), settle(3, 23000, 20000), settle(4, 24000, 0),
    settle(6, 4000, null, { runId: "child" }), settle(7, 5000, 0, { runId: "plan" }),
    event("provider_wire_shape", { ...owner, runId: "parent", commandKey: "command-2", inputTokens: 22000, cachedInputTokens: 0 }),
  ]);
  const { contextAudit: audit } = report.runs.find(run => run.runId === "parent");
  assert.equal(audit.requests, 5, "deduplicate dispatch and ignore its old logical response shape");
  assert.equal(audit.reportedInputRequests, 4);
  assert.equal(audit.cachedInputTokens, 31000);
  assert.equal(audit.uncachedInputTokens, 50000);
  assert.deepEqual(audit.peak, { step: 4, inputTokens: 24000 });
  assert.equal(audit.topInputSpikes[0].inputDelta, 10000);
  assert.deepEqual(audit.cacheCliffs, [{ step: 2, lostTokens: 11000, ratioDrop: 11000 / 12000, changes: ["tool_order", "message_history"] }]);
  assert.deepEqual(audit.configurationChanges, [{ step: 4, changes: ["model", "protocol"] }]);
  assert.equal(audit.steps[4].settled, false);
  assert.equal(audit.steps[4].inputTokens, null);
  assert.equal(audit.sections.skillCatalog.estimatedInputShare, 0.16);
  assert.equal(audit.mcpSchemasWithoutCall, 4);
  assert.equal(report.runs.find(run => run.runId === "child").contextAudit.parentRunId, "parent");
  assert.equal(report.runs.find(run => run.runId === "child").contextAudit.cachedInputTokens, null);
  assert.equal(report.runs.find(run => run.runId === "plan").contextAudit.steps[0].lane, "plan");
});

test("legacy review baseline detects the true cold-cache step without inferring a schema change", () => {
  const samples = [[4853, 0, 90], [5213, 4096, 189], [9395, 4254, 229], [16278, 8192, 355], [25789, 14336, 134],
    [27892, 24576, 65], [28211, 26624, 91], [30488, 27784, 91], [32801, 28672, 140], [33712, 30720, 140],
    [34695, 32768, 140], [35643, 33604, 140], [36590, 34816, 140], [37537, 0, 140], [38484, 36864, 3752]];
  const log = samples.flatMap(([inputTokens, cachedInputTokens, outputTokens], index) => {
    const identity = { runId: "baseline", turnId: "review", commandKey: `command-${index}` };
    const streamId = `step-${index}`;
    const at = 1796009980 + index;
    return [
      `[${at}.000] [info] [store.runtime_v2_context_prepared] ${JSON.stringify({ ...identity, allowedToolNames: ["read_file", "grep_search"], approximateToolSchemaChars: 4816, removedDecisionMessages: 0 })}`,
      `[${at}.100] [info] [start_chat_stream] stream_id=${streamId} method=POST url=http://localhost/v1/chat/completions phase_timeout_ms=600000 model=private-model messages_len=2 stream=true`,
      `[${at}.200] [info] [store.runtime_v2_provider_request_timing] ${JSON.stringify({ ...identity, stage: "first_chunk", streamId })}`,
      `[${at}.900] [info] [store.runtime_v2_provider_wire_shape] ${JSON.stringify({ ...identity, inputTokens, cachedInputTokens, outputTokens })}`,
    ];
  }).join("\n");
  const { contextAudit: audit } = analyzeAgentRuntimeLog(log).runs[0];
  assert.equal(audit.requests, 15);
  assert.equal(audit.inputTokens, 397581);
  assert.equal(audit.cachedInputTokens, 307306);
  assert.equal(audit.uncachedInputTokens, 90275);
  assert.deepEqual(audit.peak, { step: 15, inputTokens: 38484 });
  assert.deepEqual(audit.topInputSpikes.map(step => step.inputDelta), [9511, 6883, 4182, 2313, 2277]);
  assert.deepEqual(audit.cacheCliffs, [{ step: 14, lostTokens: 34816, ratioDrop: 34816 / 36590, changes: [] }]);
  assert.ok(audit.steps[14].cacheHitRatio > 0.95);
  assert.equal(audit.sections.skillBody.estimatedInputShare, null);
  assert.doesNotMatch(JSON.stringify(audit), /private-model|localhost/u);
});

test("v2 validation counts require a typed validation command and cancellation comes from one final fact", () => {
  const entries = [
    ["tool_execution_started", { toolName: "run_command" }],
    ["tool_execution_started", { toolName: "run_command", commandKind: "execute_tool" }],
    ["tool_execution_started", { toolName: "run_command", commandKind: "execute_validation" }],
    ...[1, 2].map(() => ["projection_published", { audience: "final", storeDisposition: "projected", resultKind: "canceled", reason: "user_cancelled", finalProjectionId: "same-final" }]),
  ];
  const events = parseAgentRuntimeLog(entries.map(([name, payload], index) =>
    `[1792669700.${index}00] [info] [store.runtime_v2_${name}] ${JSON.stringify({ turnId: "t", runId: "r", ...payload })}`).join("\n"));
  const run = analyzeAgentRuntimeEvents(events).runs[0];
  assert.equal(run.validationToolCalls, 1);
  assert.equal(run.terminalResultKind, "canceled");
  assert.equal(run.projections["final:projected"], 1);
});

test("runtime log analysis groups runs and reports efficiency signals", async (t) => {
  const fixtureDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "main-runtime-log-"));
  const fixturePath = path.join(fixtureDirectory, "main-debug.log");
  t.after(() => fs.rm(fixtureDirectory, { recursive: true, force: true }));

  const fixture = [
    "unparseable prefix",
    '[2026-07-10T08:00:00.000Z] [info] [agent.loop_start] {"workflowMode":"plan","runtimeIntent":"plan","maxIterations":25}',
    '[2026-07-10T08:00:01.000Z] [info] [agent.iteration_start] {"iteration":1}',
    '[2026-07-10T08:00:02.000Z] [info] [agent.tool_calls_detected] {"iteration":1,"count":2,"names":["read_file","read_file"]}',
    '[2026-07-10T08:00:03.000Z] [info] [agent.tool_calls_detected] {"iteration":2,"count":2,"names":["apply_patch","read_file"]}',
    '[2026-07-10T08:00:04.000Z] [info] [agent.tool_calls_detected] {"iteration":3,"count":1,"names":["run_command"]}',
    '[2026-07-10T08:00:05.000Z] [info] [agent.context_pack_built] {"forceManaged":true,"forceReason":"token_budget_threshold","droppedMessageCount":4}',
    '[2026-07-10T08:00:06.000Z] [info] [agent.loop_stop] {"reason":"assistant_text_done","iteration":3}',
    '[2026-07-10T09:00:00.000Z] [info] [agent.loop_start] {"workflowMode":"edit","runtimeIntent":"execute","maxIterations":50}',
    '[2026-07-10T09:00:01.000Z] [warn] [agent.provider_compatibility_retry] {"iteration":1,"reason":"unsupported tools"}',
    '[2026-07-10T09:00:02.000Z] [info] [agent.tool_calls_detected] {"iteration":1,"count":1,"names":["read_file"]}',
    '[2026-07-10T09:00:03.000Z] [info] [agent.tool_calls_detected] {"iteration":2,"count":2,"names":["replace_in_file","execute_command"]}',
    '[2026-07-10T09:00:04.000Z] [info] [agent.context_pack_built] {"forceManaged":true,"forceReason":"tool_message_threshold","droppedMessageCount":0}',
    '[2026-07-10T09:00:04.500Z] [info] [agent.execute_recovery_context_compacted] {"forceReason":"token_budget_threshold","droppedMessageCount":3}',
    '[2026-07-10T09:00:05.000Z] [info] [agent.loop_stop] {"reason":"execution_evidence_required","iteration":2}',
    '[2026-07-10T09:00:05.100Z] [info] [store.non_actionable_stop] {"reason":"no_action","recoveryReason":"execution_evidence_required"}',
    '[2026-07-10T09:00:06.000Z] [info] [app.lifecycle] {"phase":"unrelated"}',
    '[broken] [info] [agent.loop_stop] {not-json}',
  ].join("\n");

  await fs.writeFile(fixturePath, fixture, "utf8");
  const events = parseAgentRuntimeLog(await fs.readFile(fixturePath, "utf8"));
  const report = analyzeAgentRuntimeEvents(events);

  assert.equal(report.runs.length, 2);
  assert.deepEqual(
    report.runs.map((run) => [run.workflowMode, run.runtimeIntent, run.maxIteration]),
    [["plan", "plan", 3], ["edit", "execute", 2]],
  );

  const [planRun, executeRun] = report.runs;
  assert.equal(planRun.readFileCalls, 3);
  assert.equal(planRun.toolCallsByName.read_file, 3);
  assert.equal(planRun.mutationToolCalls, 1);
  assert.equal(planRun.validationToolCalls, 1);
  assert.equal(planRun.firstMutationIteration, 2);
  assert.equal(planRun.forcedContextPacks, 1);
  assert.equal(planRun.forcedContextReasons.token_budget_threshold, 1);
  assert.equal(planRun.actualDroppedMessages, 4);

  assert.equal(executeRun.providerCompatibilityRetries, 1);
  assert.equal(executeRun.noActionStops, 1);
  assert.equal(executeRun.firstMutationIteration, 2);
  assert.equal(executeRun.forcedContextReasons.tool_message_threshold, 1);
  assert.equal(executeRun.forcedContextReasons.token_budget_threshold, 1);
  assert.equal(executeRun.actualDroppedMessages, 3);
  assert.equal(executeRun.endedAt, "2026-07-10T09:00:05.100Z");

  assert.deepEqual(report.aggregate.workflowModes, { plan: 1, edit: 1 });
  assert.equal(report.aggregate.readFileCalls, 4);
  assert.equal(report.aggregate.mutationToolCalls, 2);
  assert.equal(report.aggregate.validationToolCalls, 2);
  assert.equal(report.aggregate.providerCompatibilityRetries, 1);
  assert.equal(report.aggregate.noActionStops, 1);
  assert.equal(report.aggregate.forcedContextPacks, 3);
  assert.equal(report.aggregate.actualDroppedMessages, 7);
});

test("v2 run metadata survives early budget and ledger records without guessing from a handoff", () => {
  const event = (runId, name, payload) => ({ event: `store.runtime_v2_${name}`, payload: { runId, ...payload } });
  const report = analyzeAgentRuntimeEvents([
    event("read", "context_budget_resolved", { profile: "local" }),
    event("mixed", "ledger_committed", { eventType: "run.started", turnId: "turn-mixed" }),
    event("read", "workspace_read_admitted", { turnId: "turn-read", strategy: "analyze" }),
    event("mixed", "context_budget_resolved", { runnerKind: "plan", runtimeIntent: "plan" }),
    event("mixed", "context_prepared", { executePolicy: "mutation_required", mutationToolAvailable: true }),
    event("mixed", "plan_execution_dispatched", { runtimeIntent: "execute" }),
    event("mixed", "context_budget_resolved", { runnerKind: "execute", runtimeIntent: "execute" }),
    event("resumed", "ledger_committed", { eventType: "run.started" }),
    event("resumed", "chat_resumed", { strategy: "chat" }),
    event("scoped", "context_budget_resolved", { runnerKind: "workspace_read", runtimeIntent: "discuss" }),
    event("scoped", "workspace_read_admitted", { strategy: "analyze" }),
    event("runner-only", "context_budget_resolved", { runnerKind: "workspace_read" }),
    event("explicit", "execute_admitted", { strategy: "plan", workflowMode: "edit", runtimeIntent: "execute" }),
    event("legacy", "ledger_committed", { eventType: "run.started" }),
    event("legacy", "plan_provider_request_opened", { commandKey: "plan" }),
    event("legacy", "plan_execution_dispatched", { runtimeIntent: "execute" }),
  ]);
  assert.deepEqual(report.runs.map(run => [run.runId, run.turnId, run.workflowMode, run.runtimeIntent]), [
    ["read", "turn-read", "analyze", "analyze"],
    ["mixed", "turn-mixed", "plan", "plan"],
    ["resumed", null, "chat", "chat"],
    ["scoped", null, "analyze", "discuss"],
    ["runner-only", null, "workspace_read", null],
    ["explicit", null, "edit", "execute"],
    ["legacy", null, null, null],
  ]);
  assert.deepEqual(report.aggregate.workflowModes, { analyze: 2, plan: 1, chat: 1, workspace_read: 1, edit: 1, unknown: 1 });
  assert.equal(report.runs.find(run => run.runId === "mixed").mutationRequestsWithoutLease, 0);
  assert.deepEqual(report.aggregate.runtimeIntents, { analyze: 1, plan: 1, chat: 1, discuss: 1, execute: 1, unknown: 2 });
});

test("v2 counts opened Plan and Execute commands once across transports, dispatches, and retries", () => {
  const event = (name, payload) => ({ event: `store.runtime_v2_${name}`, payload: { runId: "mixed", ...payload } });
  const plan = event("plan_provider_request_opened", { commandKey: "plan", attemptId: "attempt" });
  const report = analyzeAgentRuntimeEvents([
    plan, plan,
    event("plan_provider_response_shape", { commandKey: "plan", dispatchCount: 2 }),
    event("plan_run_summary", { modelRequestCount: 1 }),
    event("provider_request_opened", { commandKey: "execute", transport: "native_tools" }),
    event("provider_request_timing", { commandKey: "execute", stage: "dispatched" }),
    event("provider_request_opened", { commandKey: "execute", transport: "text_envelope" }),
    event("provider_request_timing", { commandKey: "execute", stage: "dispatched", attempt: "reasoning_retry" }),
    event("tool_execution_started", { toolName: "apply_patch" }),
    event("provider_request_opened", {}),
    event("provider_request_opened", {}),
    event("plan_provider_request_opened", { runId: "other", commandKey: "plan" }),
    event("plan_provider_request_opened", { runId: null, commandKey: "unowned" }),
  ]);
  const [mixed, other] = report.runs;
  assert.equal(mixed.firstMutationIteration, 2);
  assert.equal(mixed.providerRequests, 4);
  assert.equal(mixed.maxIteration, 4);
  assert.equal(other.providerRequests, 1);
  assert.equal(report.aggregate.providerRequests, 5);
});

test("runtime log analysis reconstructs Runtime tools, children, projections, and terminal truth", () => {
  const events = parseAgentRuntimeLog([
    '[1785135799.722] [info] [store.runtime_v2_execute_admitted] {"turnId":"turn-v2","runId":"run-v2","strategy":"execute"}',
    '[1785135800.000] [info] [store.runtime_v2_provider_request_opened] {"turnId":"turn-v2","runId":"run-v2","phase":"acting"}',
    '[1785135800.050] [warn] [store.runtime_v2_provider_protocol_failed] {"turnId":"turn-v2","runId":"run-v2","protocolCode":"tool_surface_rejected"}',
    '[1785135800.060] [warn] [store.runtime_v2_provider_protocol_failed] {"turnId":"turn-v2","runId":"run-v2","protocolCode":"tool_arguments_rejected"}',
    '[1785135800.065] [info] [store.runtime_v2_validation_fallback_selected] {"turnId":"turn-v2","runId":"run-v2","command":"npm run build"}',
    '[1785135800.062] [warn] [store.runtime_v2_provider_transport_failed] {"turnId":"turn-v2","runId":"run-v2","timedOut":true,"timeoutMs":90000}',
    '[1785135800.064] [warn] [store.runtime_v2_tool_deadline_exceeded] {"turnId":"turn-v2","runId":"run-v2","toolName":"read_file","timeoutMs":45000}',
    '[1785135800.068] [info] [store.runtime_v2_failure_read_window_selected] {"turnId":"turn-v2","runId":"run-v2","path":"src/main.js","failureLine":405,"failureLabel":"replace_in_file"}',
    '[1785135800.069] [info] [store.runtime_v2_source_refresh_fallback_selected] {"turnId":"turn-v2","runId":"run-v2","path":"src/main.js","startLine":381,"endLine":485}',
    '[1785135800.070] [info] [store.runtime_v2_provider_tool_batch_normalized] {"turnId":"turn-v2","runId":"run-v2","originalToolCount":3,"discardedToolNames":["read_file","read_file"]}',
    '[1785135800.075] [info] [store.runtime_v2_context_prepared] {"turnId":"turn-v2","runId":"run-v2","mode":"execute","executePolicy":"mutation_required","mutationToolAvailable":true,"sourceReadAvailable":false,"providerActionWindow":"corrective_mutation","mutationLeaseAuthority":"acceptance_failure","excludedMutationTool":"apply_patch","availableContextEntries":16,"droppedEvidenceEntries":4,"contextSources":{"workspace":1,"tool":12,"subagent":2,"provider":1,"plan":0},"retainedContextSources":{"workspace":1,"tool":3,"subagent":2,"provider":1,"plan":0}}',
    '[1785135800.076] [warn] [store.runtime_v2_context_prepared] {"turnId":"turn-v2","runId":"run-v2","mode":"observe","mutationToolAvailable":true}',
    '[1785135800.077] [warn] [store.runtime_v2_context_prepared] {"turnId":"turn-v2","runId":"run-v2","mode":"execute","executePolicy":"source_gap_allowed","mutationToolAvailable":true}',
    '[1785135800.078] [warn] [store.runtime_v2_context_prepared] {"turnId":"turn-v2","runId":"run-v2","mode":"execute","executePolicy":"mutation_required","mutationToolAvailable":true}',
    '[1785135800.100] [info] [store.runtime_v2_tool_execution_started] {"turnId":"turn-v2","runId":"run-v2","toolName":"read_file","target":"src/main.js"}',
    '[1785135800.150] [info] [store.runtime_v2_subagent_context_handoff] {"turnId":"turn-v2","runId":"run-v2","jobId":"child-a","inheritedContext":true,"parentContextChars":2400}',
    '[1785135800.200] [info] [store.runtime_v2_subagent_request_opened] {"turnId":"turn-v2","runId":"run-v2","jobId":"child-a"}',
    '[1785135800.250] [info] [store.runtime_v2_subagent_auto_join] {"turnId":"turn-v2","runId":"run-v2","jobIds":["child-a"],"reason":"parent_closed_action_while_children_active"}',
    '[1785135800.275] [info] [store.runtime_v2_subagent_closed_observation_loop] {"turnId":"turn-v2","runId":"run-v2","jobId":"child-a","evidenceCount":1}',
    '[1785135800.300] [info] [store.runtime_v2_subagent_joined] {"turnId":"turn-v2","runId":"run-v2","jobId":"child-a","status":"completed","structuredReport":false}',
    '[1785135800.400] [info] [store.runtime_v2_phase_transition] {"turnId":"turn-v2","runId":"run-v2","from":"observing","to":"acting"}',
    '[1785135800.500] [info] [store.runtime_v2_projection_published] {"turnId":"turn-v2","runId":"run-v2","audience":"capsule_live","storeDisposition":"projected"}',
    '[1785135800.600] [info] [store.runtime_v2_tool_execution_started] {"turnId":"turn-v2","runId":"run-v2","toolName":"apply_patch","target":"src/main.js"}',
    '[1785135800.650] [info] [store.runtime_v2_mutation_preflight_rejected] {"turnId":"turn-v2","runId":"run-v2","toolName":"apply_patch","target":"src/main.js","reason":"oversized_change"}',
    '[1785135800.660] [info] [store.runtime_v2_mutation_preflight_rejected] {"turnId":"turn-v2","runId":"run-v2","toolName":"write_file","target":"/tmp/outside.js","reason":"outside_workspace"}',
    '[1785135800.700] [info] [store.runtime_v2_ledger_committed] {"turnId":"turn-v2","runId":"run-v2","eventType":"soft_signal.observed"}',
    '[1785135800.710] [info] [store.runtime_v2_ledger_committed] {"turnId":"turn-v2","runId":"run-v2","eventType":"soft_signal.observed","signal":"protocol_drift"}',
    '[1785135800.715] [warn] [store.runtime_v2_ledger_committed] {"turnId":"turn-v2","runId":"run-v2","eventType":"recovery.exhausted","recoveryScope":"diagnostic"}',
    '[1785135800.725] [info] [store.runtime_v2_tool_execution_blocked] {"turnId":"turn-v2","runId":"run-v2","commandKind":"execute_validation","toolName":"run_command","reason":"finite_validation_contract_required"}',
    '[1785135800.730] [info] [store.runtime_v2_tool_execution_blocked] {"turnId":"turn-v2","runId":"run-v2","commandKind":"execute_tool","toolName":"replace_in_file","reason":"mutation_target_lease_mismatch"}',
    '[1785135800.735] [info] [store.runtime_v2_tool_execution_blocked] {"turnId":"turn-v2","runId":"run-v2","commandKind":"execute_tool","toolName":"replace_in_file","reason":"mutation_source_text_mismatch"}',
    '[1785135800.750] [info] [store.runtime_v2_tool_execution_completed] {"turnId":"turn-v2","runId":"run-v2","commandKind":"execute_validation","toolName":"run_command","validationPassed":true}',
    '[1785135800.800] [info] [store.runtime_v2_execute_terminal] {"turnId":"turn-v2","runId":"run-v2","resultKind":"success","reason":"validated","mutations":1,"verificationComplete":true,"staticOnlyBehavioralCriterionIds":["criterion-visible-behavior"]}',
  ].join("\n"));

  const report = analyzeAgentRuntimeEvents(events);
  assert.equal(report.schemaVersion, 2);
  assert.equal(report.runs.length, 1);
  assert.equal(report.runs[0].runtimeVersion, "v2");
  assert.equal(report.runs[0].providerRequests, 1);
  assert.equal(report.runs[0].providerProtocolFailures, 2);
  assert.equal(report.runs[0].providerRequestTimeouts, 1);
  assert.equal(report.runs[0].toolDeadlineExceeded, 1);
  assert.equal(report.runs[0].readFileCalls, 1);
  assert.equal(report.runs[0].mutationToolCalls, 1);
  assert.equal(report.runs[0].subagentRequests, 1);
  assert.equal(report.runs[0].subagentContextHandoffs, 1);
  assert.equal(report.runs[0].subagentAutoJoins, 1);
  assert.equal(report.runs[0].subagentClosedObservationLoops, 1);
  assert.equal(report.runs[0].providerActionWindows, 1);
  assert.equal(report.runs[0].correctiveMutationActionWindows, 1);
  assert.equal(report.runs[0].closedRecoveryActionWindows, 0);
  assert.equal(report.runs[0].subagentsJoined, 1);
  assert.equal(report.runs[0].completedSubagentsWithoutReport, 1);
  assert.equal(report.runs[0].softSignals, 2);
  assert.equal(report.runs[0].protocolDriftSignals, 1);
  assert.equal(report.runs[0].recoveryExhaustions, 1);
  assert.equal(report.runs[0].actionRecoveryExhaustions, 1);
  assert.equal(report.runs[0].validationPasses, 1);
  assert.equal(report.runs[0].invalidValidationAttempts, 2);
  assert.equal(report.runs[0].validationFallbacks, 1);
  assert.equal(report.runs[0].failureReadWindows, 1);
  assert.equal(report.runs[0].sourceMismatchRefreshes, 1);
  assert.equal(report.runs[0].runtimeOwnedSourceRefreshes, 1);
  assert.equal(report.runs[0].normalizedToolBatches, 1);
  assert.equal(report.runs[0].discardedToolCalls, 2);
  assert.equal(report.runs[0].mutationPreflightRejections, 2);
  assert.equal(report.runs[0].oversizedMutationRejections, 1);
  assert.equal(report.runs[0].outsideWorkspaceMutationRejections, 1);
  assert.equal(report.runs[0].correctiveTargetRejections, 1);
  assert.equal(report.runs[0].mutationSourceTextMismatches, 1);
  assert.equal(report.runs[0].investigationMutationSurfaceViolations, 1);
  assert.equal(report.runs[0].sourceGapMutationSurfaceViolations, 1);
  assert.equal(report.runs[0].mutationRequestsWithoutLease, 1);
  assert.equal(report.runs[0].mutationEditorFallbacks, 1);
  assert.deepEqual(report.runs[0].executePolicies, {
    mutation_required: 2,
    source_gap_allowed: 1,
  });
  assert.deepEqual(report.runs[0].mutationLeaseAuthorities, {
    acceptance_failure: 1,
  });
  assert.equal(report.runs[0].maxAvailableContextEntries, 16);
  assert.equal(report.runs[0].maxDroppedContextEntries, 4);
  assert.equal(report.runs[0].contextAnchorLosses, 0);
  assert.equal(report.runs[0].terminalResultKind, "success");
  assert.deepEqual(report.runs[0].warnings, [
    "completed_subagent_without_structured_report",
    "protocol_drift_caused_action_terminal",
    "static_validation_claims_behavior_coverage",
    "safe_read_batch_discarded",
  ]);
  assert.deepEqual(report.runs[0].phaseTransitions, { "observing->acting": 1 });
  assert.deepEqual(report.runs[0].projections, { "capsule_live:projected": 1 });
  assert.deepEqual(report.aggregate.runtimeVersions, { v2: 1 });
  assert.equal(report.aggregate.validationFallbacks, 1);
  assert.equal(report.aggregate.failureReadWindows, 1);
  assert.equal(report.aggregate.providerRequestTimeouts, 1);
  assert.equal(report.aggregate.toolDeadlineExceeded, 1);
  assert.equal(report.aggregate.sourceMismatchRefreshes, 1);
  assert.equal(report.aggregate.runtimeOwnedSourceRefreshes, 1);
  assert.equal(report.aggregate.discardedToolCalls, 2);
  assert.equal(report.aggregate.oversizedMutationRejections, 1);
  assert.equal(report.aggregate.outsideWorkspaceMutationRejections, 1);
  assert.equal(report.aggregate.correctiveTargetRejections, 1);
  assert.equal(report.aggregate.mutationSourceTextMismatches, 1);
  assert.equal(report.aggregate.subagentAutoJoins, 1);
  assert.equal(report.aggregate.subagentClosedObservationLoops, 1);
  assert.equal(report.aggregate.providerActionWindows, 1);
  assert.equal(report.aggregate.correctiveMutationActionWindows, 1);
  assert.equal(report.aggregate.closedRecoveryActionWindows, 0);
  assert.equal(report.aggregate.investigationMutationSurfaceViolations, 1);
  assert.equal(report.aggregate.sourceGapMutationSurfaceViolations, 1);
  assert.equal(report.aggregate.mutationRequestsWithoutLease, 1);
  assert.equal(report.aggregate.mutationEditorFallbacks, 1);
  assert.equal(report.aggregate.totalWarnings, 4);
  assert.deepEqual(report.aggregate.warningCounts, {
    completed_subagent_without_structured_report: 1,
    protocol_drift_caused_action_terminal: 1,
    static_validation_claims_behavior_coverage: 1,
    safe_read_batch_discarded: 1,
  });
});

test("child truncations and retry attempts count once under the parent, independently of join status", () => {
  const child = (runId, suffix, payload) => ({
    event: `store.runtime_v2_subagent_${suffix}`, payload: { runId, ...payload },
  });
  const legacy = { stopSource: "provider", visibleTextChars: 0, reasoningChars: 27088, partialToolCalls: 0 };
  const report = analyzeAgentRuntimeEvents([
    child("p:child:a", "output_truncated", legacy),
    child("p:child:a", "provider_result", { diagnosticCodes: ["output_truncated"] }),
    child("p:child:a", "incomplete_response", { diagnosticCodes: ["output_truncated"] }),
    child("q", "request_opened", { jobId: "x" }),
    child("p", "joined", { jobId: "a", status: "degraded" }),
    child("p:child:b", "output_truncated", { ...legacy, reasoningChars: 21278 }),
    child("p", "joined", { jobId: "b", status: "degraded" }),
    child("q:child:x", "output_truncated", { reasoningOnly: true }),
    child("q:child:x", "reasoning_retry", {}),
    child("q:child:x", "output_truncated", { ...legacy, reasoningOnly: false }),
    child("q", "joined", { jobId: "x", status: "failed", evidenceTargets: ["x"] }),
    child("separate", "output_truncated", { parentRunId: "q", ...legacy, partialToolCalls: 1 }),
    child("q:child:y", "output_truncated", { ...legacy, visibleTextChars: 12 }),
    child("q:child:y", "output_truncated", { ...legacy, stopSource: "client_guard" }),
    child("q:child:y", "output_truncated", { stopSource: "provider", reasoningChars: 10 }),
    child("q", "joined", { jobId: "y", status: "completed", structuredReport: true }),
  ]);
  const counts = run => [run.degradedSubagents, run.subagentOutputTruncations,
    run.subagentReasoningOnlyTruncations, run.subagentReasoningRetries];
  const parent = id => report.runs.find(run => run.runId === id);
  assert.deepEqual(counts(parent("p")), [2, 2, 2, 0]);
  assert.deepEqual(counts(parent("q")), [0, 6, 1, 1]);
  assert.deepEqual(counts(parent("p:child:a")), [0, 0, 0, 0]);
  assert.deepEqual(counts(report.aggregate), [2, 8, 3, 1]);
});

test("latest child handoff incident detects discarded work and false transport exhaustion", () => {
  const runId = "run-child-handoff";
  const childRunId =
    `${runId}:child:runtime-v2-child:ms47dtia:82`;
  const turnId = "turn-child-handoff";
  const report = analyzeAgentRuntimeEvents(parseAgentRuntimeLog([
    `[1785215721.000] [info] [store.runtime_v2_execute_admitted] {"turnId":"${turnId}","runId":"${runId}","strategy":"execute"}`,
    `[1785215722.000] [info] [store.runtime_v2_provider_request_opened] {"turnId":"${turnId}","runId":"${runId}","phase":"observing"}`,
    `[1785215723.000] [info] [store.runtime_v2_subagent_request_opened] {"turnId":"${turnId}","runId":"${runId}","jobId":"runtime-v2-child:ms47dtia:82"}`,
    `[1785215724.000] [info] [store.runtime_v2_subagent_provider_result] {"turnId":"${turnId}","runId":"${childRunId}","jobId":"runtime-v2-child:ms47dtia:82","toolName":"read_file"}`,
    `[1785215725.000] [info] [store.runtime_v2_subagent_provider_result] {"turnId":"${turnId}","runId":"${childRunId}","jobId":"runtime-v2-child:ms47dtia:82","toolName":"grep_search"}`,
    `[1785215726.000] [info] [store.runtime_v2_subagent_joined] {"turnId":"${turnId}","runId":"${runId}","jobId":"runtime-v2-child:ms47dtia:82","status":"failed","structuredReport":false,"evidenceTargets":[]}`,
    `[1785215727.000] [info] [store.runtime_v2_ledger_committed] {"turnId":"${turnId}","runId":"${runId}","eventType":"recovery.exhausted","recoveryScope":"transport"}`,
    `[1785215728.000] [info] [store.runtime_v2_execute_terminal] {"turnId":"${turnId}","runId":"${runId}","resultKind":"error","reason":"provider_transport_exhausted","mutations":0,"verificationComplete":false}`,
  ].join("\n")));
  const parent = report.runs.find((run) => run.runId === runId);

  assert.equal(parent.subagentProviderActions, 2);
  assert.equal(parent.failedSubagentsWithoutEvidence, 1);
  assert.equal(parent.providerRequestsAfterFailedSubagentJoin, 0);
  assert.deepEqual(parent.warnings, [
    "subagent_started_without_parent_context_handoff",
    "failed_subagent_discarded_tool_evidence",
    "parent_did_not_resume_after_subagent_failure",
    "non_provider_failure_marked_transport_exhaustion",
  ]);
});

test("latest no-mutation replay identifies discarded safe reads and provider livelock", () => {
  const turnId = "turn-latest-no-mutation";
  const runId = "run-latest-no-mutation";
  const lines = [
    `[1785314679.000] [info] [store.runtime_v2_execute_admitted] {"turnId":"${turnId}","runId":"${runId}","strategy":"execute"}`,
    `[1785314680.000] [info] [store.runtime_v2_provider_request_opened] {"turnId":"${turnId}","runId":"${runId}","transport":"native_required"}`,
    `[1785314681.000] [info] [store.runtime_v2_provider_tool_batch_normalized] {"turnId":"${turnId}","runId":"${runId}","acceptedToolName":"read_file","discardedToolNames":["read_file","get_file_outline"]}`,
    `[1785314682.000] [info] [store.runtime_v2_context_prepared] {"turnId":"${turnId}","runId":"${runId}","approximateMessageChars":105000}`,
  ];
  for (let index = 0; index < 4; index += 1) {
    lines.push(
      `[17853146${83 + index}.000] [info] [store.runtime_v2_provider_request_opened] {"turnId":"${turnId}","runId":"${runId}","transport":"native_required"}`,
      `[17853146${83 + index}.500] [info] [store.runtime_v2_provider_action_rejected] {"turnId":"${turnId}","runId":"${runId}","toolName":"replace_in_file","reason":"already_rejected"}`,
      `[17853146${83 + index}.700] [info] [store.runtime_v2_context_prepared] {"turnId":"${turnId}","runId":"${runId}","approximateMessageChars":105000}`,
    );
  }
  lines.push(
    `[1785314688.000] [info] [store.runtime_v2_tool_execution_started] {"turnId":"${turnId}","runId":"${runId}","toolName":"replace_in_file","target":"src/main.js"}`,
    `[1785314689.000] [info] [store.runtime_v2_tool_execution_started] {"turnId":"${turnId}","runId":"${runId}","toolName":"apply_patch","target":"src/main.js"}`,
    `[1785314690.000] [warn] [store.runtime_v2_provider_transport_failed] {"turnId":"${turnId}","runId":"${runId}","error":"RUNTIME_V2_EXECUTION_PROVIDER_REQUEST_TIMEOUT"}`,
    `[1785314691.000] [info] [store.runtime_v2_execute_terminal] {"turnId":"${turnId}","runId":"${runId}","resultKind":"error","mutations":0,"verificationComplete":false}`,
  );

  const report = analyzeAgentRuntimeEvents(
    parseAgentRuntimeLog(lines.join("\n")),
  );
  const run = report.runs[0];

  assert.equal(run.providerRequestTimeouts, 1);
  assert.equal(run.providerActionRejections, 4);
  assert.equal(run.mutationToolCalls, 2);
  assert.equal(run.committedMutations, 0);
  assert.equal(run.maxStrategyPivotRevision, 0);
  assert.deepEqual(run.warnings, [
    "safe_read_batch_discarded",
    "provider_livelock_without_strategy_pivot",
    "provider_repeated_actions_without_effect",
  ]);
});

test("provider recovery stall is diagnosed without treating ordinary Execute time as a deadline", () => {
  const turnId = "turn-provider-recovery-stall";
  const runId = "run-provider-recovery-stall";
  const report = analyzeAgentRuntimeEvents(parseAgentRuntimeLog([
    `[1785411088.000] [info] [store.runtime_v2_execute_admitted] {"turnId":"${turnId}","runId":"${runId}","strategy":"execute"}`,
    `[1785411101.000] [info] [store.runtime_v2_provider_request_opened] {"turnId":"${turnId}","runId":"${runId}","phase":"observing"}`,
    `[1785411101.100] [info] [store.runtime_v2_context_prepared] {"turnId":"${turnId}","runId":"${runId}","mode":"execute","sourceOnlyFrontier":true,"mutationToolAvailable":true}`,
    `[1785411102.000] [info] [store.runtime_v2_tool_execution_started] {"turnId":"${turnId}","runId":"${runId}","toolName":"read_file","target":"src/main.js"}`,
    `[1785411165.000] [info] [store.runtime_v2_provider_request_opened] {"turnId":"${turnId}","runId":"${runId}","phase":"observing"}`,
    `[1785411165.100] [info] [store.runtime_v2_context_prepared] {"turnId":"${turnId}","runId":"${runId}","mode":"execute","sourceOnlyFrontier":true,"mutationToolAvailable":true}`,
    `[1785411166.000] [info] [store.runtime_v2_tool_execution_started] {"turnId":"${turnId}","runId":"${runId}","toolName":"grep_search","target":"writeFile"}`,
    `[1785411167.000] [info] [store.runtime_v2_provider_action_rejected] {"turnId":"${turnId}","runId":"${runId}","toolName":"replace_in_file","reason":"already_rejected"}`,
    `[1785411168.000] [info] [store.runtime_v2_context_prepared] {"turnId":"${turnId}","runId":"${runId}","mode":"execute","recoveryStage":"reconsider","recoveryOccurrence":1}`,
    `[1785411169.000] [info] [store.runtime_v2_provider_action_rejected] {"turnId":"${turnId}","runId":"${runId}","toolName":"replace_in_file","reason":"already_rejected"}`,
    `[1785411170.000] [info] [store.runtime_v2_context_prepared] {"turnId":"${turnId}","runId":"${runId}","mode":"execute","recoveryStage":"reframe","recoveryOccurrence":2}`,
    `[1785411688.000] [info] [store.runtime_v2_provider_recovery_stall_reached] {"turnId":"${turnId}","runId":"${runId}","phase":"observing","reason":"repeated_action_rejected","occurrence":2}`,
    `[1785411690.000] [info] [store.runtime_v2_execute_terminal] {"turnId":"${turnId}","runId":"${runId}","resultKind":"error","reason":"模型恢复已连续停滞。","mutations":0,"verificationComplete":false}`,
  ].join("\n")));
  const run = report.runs[0];

  assert.equal(run.providerProtocolFailures, 0);
  assert.equal(run.providerTransportFailures, 0);
  assert.equal(run.sourceOnlyFrontierContexts, 2);
  assert.equal(run.lifecycleDeadlineClosures, 0);
  assert.equal(run.providerRecoveryStallClosures, 1);
  assert.equal(run.maxProviderRecoveryOccurrence, 2);
  assert.deepEqual(run.warnings, [
    "source_only_frontier_ended_without_effect",
  ]);
});

test("Chat and analyze terminal logs retain real context removal metrics", () => {
  for (const strategy of ["chat", "workspace_read"]) {
    const fixture = [
      `[1788490224.000] [info] [store.runtime_v2_${strategy}_admitted] {"turnId":"read-only","runId":"run-read-only","strategy":"${strategy}"}`,
      '[1788490230.000] [info] [store.runtime_v2_context_prepared] {"turnId":"read-only","runId":"run-read-only","mode":"chat","canonicalConversationMessages":36,"removedDecisionMessages":29,"recoveryOccurrence":2}',
      `[1788490231.000] [info] [store.runtime_v2_${strategy}_terminal] {"turnId":"read-only","runId":"run-read-only","resultKind":"error","reason":"no answer"}`,
    ].join("\n");
    const report = analyzeAgentRuntimeEvents(parseAgentRuntimeLog(fixture));
    assert.equal(report.runs.length, 1);
    assert.equal(report.runs[0].terminalResultKind, "error");
    assert.equal(report.runs[0].maxAvailableContextEntries, 36);
    assert.equal(report.runs[0].maxDroppedContextEntries, 29);
  }
});

test("canceled contracted runs count deduplicated committed writes, unique files, contract state, replayed reads, repetition aborts, and single final projection", () => {
  const turnId = "turn-canceled-contract";
  const runId = "run-canceled-contract";
  const files = [
    "Assets/A.cs", "Assets/B.cs", "Assets/C.cs", "Assets/D.cs",
    "Assets/E.cs", "Assets/F.cs", "Assets/G.cs", "Assets/H.cs", "Assets/A.cs",
  ];
  const lines = [
    `[1796091426.000] [info] [store.runtime_v2_execute_admitted] {"turnId":"${turnId}","runId":"${runId}","strategy":"execute"}`,
    `[1796091430.000] [info] [store.runtime_v2_source_receipt_replayed] {"turnId":"${turnId}","runId":"${runId}","toolName":"read_file","target":"Assets/A.cs"}`,
    `[1796091431.000] [info] [store.runtime_v2_provider_protocol_failed] {"turnId":"${turnId}","runId":"${runId}","error":"STREAM_VISIBLE_TEXT_REPETITION: loop","repetitionAborted":true}`,
    ...files.flatMap((file, idx) => {
      const cmdKey = `${runId}:acting:execute_tool:attempt-${idx + 1}:k${idx}`;
      const line = `[179609144${idx}.000] [info] [store.runtime_v2_tool_execution_completed] {"turnId":"${turnId}","runId":"${runId}","commandKind":"execute_tool","toolName":"replace_in_file","commandKey":"${cmdKey}","target":"${file}","status":"succeeded","effectKind":"workspace_change","mutationCommitted":true,"evidenceVersions":[{"kind":"mutation","target":"${file}","version":"sha256-${String(idx).repeat(64).slice(0, 64)}"}]}`;
      // Simulate duplicate log replay for write 0 with same commandKey
      return idx === 0 ? [line, line] : [line];
    }),
    `[1796096626.000] [info] [store.runtime_v2_context_prepared] {"turnId":"${turnId}","runId":"${runId}","mode":"validate","preferredValidationAvailable":true,"executionContractRevision":1,"executionContractCommittedTargets":["Assets/A.cs","Assets/B.cs","Assets/C.cs","Assets/D.cs","Assets/E.cs","Assets/F.cs","Assets/G.cs","Assets/H.cs"],"executionContractPendingTargets":{"count":9}}`,
    `[1796096676.000] [info] [store.runtime_v2_projection_published] {"audience":"final","projectionId":"final-1","turnId":"${turnId}","runId":"${runId}","storeDisposition":"projected","projectionKind":"final","resultKind":"canceled","reason":"user_cancelled"}`,
    `[1796096676.100] [warn] [store.runtime_v2_projection_skipped] {"audience":"final","projectionId":"final-1","turnId":"${turnId}","runId":"${runId}","storeDisposition":"deduped","projectionKind":"final","resultKind":"canceled","reason":"user_cancelled"}`,
  ];
  const report = analyzeAgentRuntimeEvents(parseAgentRuntimeLog(lines.join("\n")));
  const run = report.runs[0];
  assert.equal(run.committedMutations, 9);
  assert.equal(run.committedMutationFileCount, 8);
  assert.equal(run.replayedReadFileCalls, 1);
  assert.equal(run.repetitionAborts, 1);
  assert.equal(run.executionContractPendingTargetCount, 9);
  assert.equal(run.validationPassRatio, "0/?", "this legacy run did not log its admitted slot count");
  assert.equal(run.unityCompilationExecuted, false);
  assert.equal(run.unityCompilationStatus, "not_executed");
  assert.equal(run.finalProjectionCount, 1);
});

test("contract coverage follows the current revision and mutation boundary through compact logs and a canceled final", () => {
  const ev = (name, payload) => ({ event: "store.runtime_v2_" + name, timestamp: "100", payload: { turnId: "t", runId: "r", ...payload } });
  const legacy = ev("context_prepared", { executionContractRevision: 1,
    executionContractCommittedTargets: { count: 10, head: ["a"], tail: ["z"] }, executionContractPendingTargets: ["x", "y"] });
  const snapshot = (seq, revision, boundary, passed) => ({
    executionContractRevision: revision, executionContractCoverageSequence: seq,
    executionContractMutationBoundary: boundary, executionContractCommittedTargetCount: 10,
    executionContractPendingTargetCount: 2, requiredValidationCount: 3, passedRequiredValidationCount: passed,
  });
  const check = ev("tool_execution_completed", { commandKind: "execute_validation", validationPassed: true, commandKey: "old-check" });
  const old = ev("context_prepared", snapshot(12, 1, 8, 2));
  const newer = ev("ledger_committed", { eventType: "tool.completed", ...snapshot(16, 2, 16, 0) });
  const final = ev("projection_published", { audience: "final", projectionId: "final", storeDisposition: "projected", resultKind: "canceled", ...snapshot(20, 2, 16, 1) });
  const { runs: [legacyOnly] } = analyzeAgentRuntimeEvents([legacy, check, check]);
  assert.equal(legacyOnly.executionContractCommittedTargetCount, 10);
  assert.equal(legacyOnly.executionContractPendingTargetCount, 2);
  assert.equal(legacyOnly.validationPassRatio, "?/?");
  assert.equal(legacyOnly.validationPasses, 1, "duplicate command logs count as a single attempt");
  const { runs: [current], aggregate } = analyzeAgentRuntimeEvents([legacy, check, check, old, newer, final, old, final]);
  assert.equal(current.executionContractRevision, 2);
  assert.equal(current.validationPassRatio, "1/3");
  assert.equal(aggregate.validationPassRatio, "1/3");
  assert.equal(current.finalProjectionCount, 1);
});

test("a fragment and a shader check do not count as a C# compiler run", () => {
  const events = ["project_fragment", "passed", "failed"].map((status, index) => ({
    event: "store.runtime_v2_unity_compilation_completed", timestamp: "100",
    payload: { turnId: "t", runId: "r", checkKind: index === 1 ? "shader_import" : "csharp", status, mutationSequence: index + 1 },
  }));
  const fragment = analyzeAgentRuntimeEvents(events.slice(0, 2)).runs[0];
  assert.equal(fragment.unityCompilationExecuted, false);
  assert.equal(fragment.unityCompilationStatus, "project_fragment");
  const compiled = analyzeAgentRuntimeEvents(events).runs[0];
  assert.equal(compiled.unityCompilationExecuted, true);
  assert.equal(compiled.unityCompilationStatus, "failed");
});

test("isolated test diagnostics and cleanups count once per command, separately from project checks", () => {
  const step = (name, payload) => ({ event: "store.runtime_v2_" + name, timestamp: "1796009980.000",
    payload: { turnId: "turn", runId: "r", commandKey: "a", ...payload } });
  const failed = step("isolated_test_finished", { outcome: "process_failed", cleanupVerified: true,
    diagnosticKind: "compiler", diagnosticCode: "CS1002", diagnosticOrigin: "temporary" });
  const { runs, aggregate } = analyzeAgentRuntimeEvents([
    step("tool_execution_started", { commandKind: "execute_tool", toolName: "run_isolated_test" }),
    failed, failed, step("tool_execution_completed", { commandKind: "execute_tool", status: "failed", toolName: "run_isolated_test" }),
    step("isolated_test_finished", { commandKey: "b", outcome: "exited_zero", cleanupVerified: false, reusedInputs: true }),
    step("isolated_test_finished", { runId: "r2", commandKey: "a", outcome: "output_matched", cleanupVerified: true }),
  ]);
  assert.equal(runs.find(run => run.runId === "r").isolatedTests.attempts, 2);
  assert.deepEqual(aggregate.isolatedTests, { attempts: 3, reusedInputs: 1, cleanupVerified: 2, cleanupUnconfirmed: 1,
    outcomes: { process_failed: 1, exited_zero: 1, output_matched: 1 }, diagnostics: { "compiler.temporary.CS1002": 1 } });
  assert.equal(aggregate.validationPasses, 0);
  assert.equal(aggregate.validationFailures, 0);
  assert.equal(aggregate.validationToolCalls, 0);
});

test("retry latency is paired by command and excludes missing usage and incomplete intervals", () => {
  const event = (name, time, key, fields = {}) => ({ event: "store.runtime_v2_" + name, timestamp: String(time),
    payload: { runId: "main", turnId: "turn", commandKey: key, ...fields } });
  const dispatch = (time, key, attempt = "initial") =>
    event("provider_request_timing", time, key, { stage: "dispatched", attempt, dispatchCount: 1 });
  const stopped = (time, key) => event("provider_reasoning_truncated", time, key,
    { clientStopReason: "reasoning_only_timeout", inputTokens: null, outputTokens: null });
  const { aggregate, runs } = analyzeAgentRuntimeEvents([
    event("provider_request_opened", 1, "a"), dispatch(1.001, "a"), dispatch(1.001, "a"),
    event("provider_request_opened", 2, "b"), dispatch(2, "b"), stopped(3, "b"),
    dispatch(3.01, "b", "reasoning_retry"), stopped(5.004, "a"),
    dispatch(5.005, "a", "reasoning_retry"),
    event("provider_wire_shape", 6.012, "b"), event("provider_wire_shape", 6.012, "b"),
    event("provider_wire_shape", 7.005, "a"), stopped(8, "missing"),
    event("context_prepared", 10, "c", { reuseReasoningFallback: true }),
  ]);
  for (const row of [aggregate, runs[0]]) {
    assert.equal(row.providerRequests, 2);
    assert.equal(row.providerDispatches, 4);
    assert.equal(row.reasoningOnlyTimeouts, 3);
    assert.equal(row.reasoningTimeoutsWithoutUsage, 3);
    assert.equal(row.timedReasoningOnlyTimeouts, 2);
    assert.equal(row.reasoningOnlyTimeoutMs, 5003);
    assert.equal(row.reasoningRetryDispatches, 2);
    assert.equal(row.timedReasoningRetries, 2);
    assert.equal(row.reasoningRetryMs, 5002);
    assert.equal(row.reasoningFallbackReuses, 1);
  }
});

test("pruned Runtime logs with compacted payloads and command diagnostics remain analyzable", () => {
  const turnId = "turn-pruned";
  const runId = "run-pruned";
  const cmdKey = `${runId}:validating:request_model:attempt-1:k1`;
  const lines = [
    `[1798000001.000] [info] [store.runtime_v2_ledger_committed] ${JSON.stringify({ turnId, runId, eventType: "run.started", elapsedMs: 42 })}`,
    `[1798000001.050] [info] [store.runtime_v2_execute_admitted] ${JSON.stringify({ turnId, runId, strategy: "execute" })}`,
    `[1798000001.100] [info] [store.runtime_v2_provider_request_opened] ${JSON.stringify({ turnId, runId, commandKey: cmdKey, phase: "validating" })}`,
    `[1798000001.110] [info] [store.runtime_v2_context_prepared] ${JSON.stringify({ turnId, runId, commandKey: cmdKey, phase: "validating", mode: "execute", estimatedInputTokens: 12000, approximateToolSchemaChars: 4000, allowedToolNames: ["read_file", "run_command"], structuredActionRequired: false, effectPressureActionDecoding: false, decisionViewApplied: false, visibleSkillGuidanceWindows: 0, removedDecisionMessages: 0, stickyCompactionStatus: "reused" })}`,
    `[1798000001.120] [info] [store.runtime_v2_provider_request_timing] ${JSON.stringify({ turnId, runId, commandKey: cmdKey, stage: "dispatched", attempt: "initial", dispatchCount: 1 })}`,
    `[1798000001.500] [info] [store.runtime_v2_provider_context_audit] ${JSON.stringify({ schemaVersion: 1, processId: "proc-1", dispatchSequence: 1, turnId, runId, commandKey: cmdKey, lane: "main", dispatchedAt: 1798000001120, previousDispatchSequence: null, prefixChanges: [], estimatedInputTokens: 12000, estimates: { workspaceRules: 1000, skillCatalog: 500, skillBody: 0, mcpSchema: 0 }, messageCount: 4, toolCount: 2, mcpSchemaCount: 0 })}`,
    `[1798000002.000] [info] [store.runtime_v2_provider_context_audit_settled] ${JSON.stringify({ schemaVersion: 1, processId: "proc-1", dispatchSequence: 1, turnId, runId, inputTokens: 11000, cachedInputTokens: 8000, outputTokens: 120, elapsedMs: 880, mcpSchemasWithoutCall: 0, estimatedMcpTokensWithoutCall: 0 })}`,
    `[1798000002.010] [info] [store.runtime_v2_provider_wire_shape] ${JSON.stringify({ turnId, runId, commandKey: cmdKey, inputTokens: 11000, cachedInputTokens: 8000, outputTokens: 120 })}`,
    `[1798000002.100] [info] [store.runtime_v2_tool_execution_started] ${JSON.stringify({ turnId, runId, commandKind: "execute_validation", toolName: "run_command" })}`,
    `[1798000002.300] [info] [store.runtime_v2_tool_execution_completed] ${JSON.stringify({ turnId, runId, commandKind: "execute_validation", toolName: "run_command", commandKey: "val-1", status: "failed", ioElapsedMs: 200, exitCode: 1, cwd: "packages/app", errorExcerpt: "assertion failed", validationPassed: false })}`,
    `[1798000002.400] [info] [store.runtime_v2_ledger_committed] ${JSON.stringify({ turnId, runId, eventType: "soft_signal.observed", signal: "repeat", elapsedMs: 25 })}`,
    `[1798000002.500] [info] [store.runtime_v2_projection_published] ${JSON.stringify({ turnId, runId, audience: "final", projectionId: "final-1", storeDisposition: "projected", resultKind: "partial", reason: "validation_failed" })}`,
  ];
  const report = analyzeAgentRuntimeLog(lines.join("\n"));
  assert.equal(report.runs.length, 1);
  const run = report.runs[0];
  assert.equal(run.workflowMode, "execute");
  assert.equal(run.providerRequests, 1);
  assert.equal(run.providerDispatches, 1);
  assert.equal(run.validationToolCalls, 1);
  assert.equal(run.validationFailures, 1);
  assert.equal(run.committedMutations, 0);
  assert.equal(run.softSignals, 1);
  assert.equal(run.finalProjectionCount, 1);
  assert.equal(run.terminalResultKind, "partial");
  assert.equal(run.contextAudit.requests, 1);
  assert.equal(run.contextAudit.cachedInputTokens, 8000);
});

test("subagent staged vs committed mutations, Plan dispatches, and whole-task rollup are accurately tracked", () => {
  const turnId = "turn-task";
  const parentRunId = "run-parent";
  const childRunId1 = `${parentRunId}:child:job-1`;
  const childRunId2 = `${parentRunId}:child:job-2`;
  const events = [
    { event: "store.runtime_v2_execute_admitted", timestamp: "1000.000", payload: { turnId, runId: parentRunId, strategy: "execute" } },
    { event: "store.runtime_v2_provider_request_opened", timestamp: "1001.000", payload: { turnId, runId: parentRunId, commandKey: "p1" } },
    { event: "store.runtime_v2_provider_request_timing", timestamp: "1001.010", payload: { turnId, runId: parentRunId, commandKey: "p1", stage: "dispatched", attempt: "initial", dispatchCount: 1 } },
    { event: "store.runtime_v2_provider_context_audit", timestamp: "1001.010", payload: { schemaVersion: 1, processId: "proc", dispatchSequence: 1, turnId, runId: parentRunId, commandKey: "p1", lane: "main", dispatchedAt: 1001010, previousDispatchSequence: null, prefixChanges: [], estimatedInputTokens: 1000, messageCount: 2, toolCount: 4 } },
    { event: "store.runtime_v2_provider_context_audit_settled", timestamp: "1002.000", payload: { schemaVersion: 1, processId: "proc", dispatchSequence: 1, turnId, runId: parentRunId, inputTokens: 1000, cachedInputTokens: 700, outputTokens: 100, elapsedMs: 990 } },
    // Child 1 stages two edits and parent commits them (with one duplicate log entry to verify deduplication).
    { event: "store.runtime_v2_provider_context_audit", timestamp: "1003.000", payload: { schemaVersion: 1, processId: "proc", dispatchSequence: 2, turnId, runId: childRunId1, parentRunId, commandKey: "c1-1", lane: "child", dispatchedAt: 1003000, previousDispatchSequence: null, prefixChanges: [], estimatedInputTokens: 500, messageCount: 2, toolCount: 2 } },
    { event: "store.runtime_v2_provider_context_audit_settled", timestamp: "1004.000", payload: { schemaVersion: 1, processId: "proc", dispatchSequence: 2, turnId, runId: childRunId1, inputTokens: 500, cachedInputTokens: 400, outputTokens: 50, elapsedMs: 1000 } },
    { event: "store.runtime_v2_subagent_mutation_staged", timestamp: "1004.100", payload: { turnId, runId: childRunId1, jobId: "job-1", evidenceId: "E-stage-1", toolName: "write_file", targets: ["src/a.ts"] } },
    { event: "store.runtime_v2_subagent_mutation_staged", timestamp: "1004.100", payload: { turnId, runId: childRunId1, jobId: "job-1", evidenceId: "E-stage-1", toolName: "write_file", targets: ["src/a.ts"] } },
    { event: "store.runtime_v2_subagent_mutation_staged", timestamp: "1004.200", payload: { turnId, runId: childRunId1, jobId: "job-1", evidenceId: "E-stage-2", toolName: "replace_in_file", targets: ["src/b.ts"] } },
    // Child 2 runs 2 model requests and stages without commit.
    { event: "store.runtime_v2_provider_context_audit", timestamp: "1005.000", payload: { schemaVersion: 1, processId: "proc", dispatchSequence: 3, turnId, runId: childRunId2, parentRunId, commandKey: "c2-1", lane: "child", dispatchedAt: 1005000, previousDispatchSequence: null, prefixChanges: [], estimatedInputTokens: 600, messageCount: 2, toolCount: 2 } },
    { event: "store.runtime_v2_provider_context_audit_settled", timestamp: "1005.500", payload: { schemaVersion: 1, processId: "proc", dispatchSequence: 3, turnId, runId: childRunId2, inputTokens: 600, cachedInputTokens: 500, outputTokens: 60, elapsedMs: 500 } },
    { event: "store.runtime_v2_provider_context_audit", timestamp: "1006.000", payload: { schemaVersion: 1, processId: "proc", dispatchSequence: 4, turnId, runId: childRunId2, parentRunId, commandKey: "c2-2", lane: "child", dispatchedAt: 1006000, previousDispatchSequence: 3, prefixChanges: [], estimatedInputTokens: 700, messageCount: 4, toolCount: 2 } },
    { event: "store.runtime_v2_provider_context_audit_settled", timestamp: "1006.500", payload: { schemaVersion: 1, processId: "proc", dispatchSequence: 4, turnId, runId: childRunId2, inputTokens: 700, cachedInputTokens: 600, outputTokens: 70, elapsedMs: 500 } },
    { event: "store.runtime_v2_subagent_mutation_staged", timestamp: "1006.600", payload: { turnId, runId: childRunId2, jobId: "job-2", evidenceId: "E-stage-3", toolName: "write_file", targets: ["src/c.ts"] } },
    // Parent commits child-1's two targets.
    { event: "store.runtime_v2_subagent_mutation_committed", timestamp: "1100.000", payload: { turnId, runId: parentRunId, childRunId: childRunId1, jobId: "job-1", toolName: "write_file", targets: ["src/a.ts"], evidenceIds: ["E-stage-1"] } },
    { event: "store.runtime_v2_subagent_mutation_committed", timestamp: "1100.000", payload: { turnId, runId: parentRunId, childRunId: childRunId1, jobId: "job-1", toolName: "write_file", targets: ["src/a.ts"], evidenceIds: ["E-stage-1"] } },
    { event: "store.runtime_v2_subagent_mutation_committed", timestamp: "1101.000", payload: { turnId, runId: parentRunId, childRunId: childRunId1, jobId: "job-1", toolName: "replace_in_file", targets: ["./src/b.ts"], evidenceIds: ["E-stage-1", "E-stage-2"] } },
  ];
  const report = analyzeAgentRuntimeEvents(events);
  const parentRun = report.runs.find((r) => r.runId === parentRunId);
  assert.equal(parentRun.directCommittedMutations, 0);
  assert.equal(parentRun.subagentCommittedMutations, 2);
  assert.equal(parentRun.committedMutations, 2);
  assert.deepEqual(parentRun.committedMutationFiles, ["src/a.ts", "src/b.ts"]);
  assert.equal(parentRun.committedMutationFileCount, 2);
  assert.equal(parentRun.firstMutationElapsedMs, 100_000);

  assert.equal(report.tasks.length, 1);
  const task = report.tasks[0];
  assert.equal(task.taskRunId, parentRunId);
  assert.equal(task.childRunCount, 2);
  assert.equal(task.parentProviderRequests, 1);
  assert.equal(task.subagentProviderRequests, 3);
  assert.equal(task.totalProviderRequests, 4);
  assert.equal(task.stagedSubagentMutations, 3);
  assert.equal(task.subagentCommittedMutations, 2);
  assert.equal(task.committedMutations, 2);
  assert.deepEqual(task.committedMutationFiles, ["src/a.ts", "src/b.ts"]);
  assert.equal(task.firstMutationElapsedMs, 100_000);
  assert.equal(task.usage.inputTokens, 2800);
  assert.equal(task.usage.cachedInputTokens, 2200);
  assert.equal(task.usage.uncachedInputTokens, 600);
  assert.equal(task.usage.outputTokens, 280);

  // Plan runs backfill dispatches from contextAudit when timing(stage="dispatched") is absent, without double-counting when present.
  const planEvents = [
    { event: "store.runtime_v2_plan_admitted", timestamp: "2000.000", payload: { turnId: "t-plan", runId: "plan-legacy", strategy: "plan" } },
    { event: "store.runtime_v2_plan_provider_request_opened", timestamp: "2001.000", payload: { turnId: "t-plan", runId: "plan-legacy", commandKey: "pl-1" } },
    { event: "store.runtime_v2_provider_context_audit", timestamp: "2001.010", payload: { schemaVersion: 1, processId: "proc", dispatchSequence: 10, turnId: "t-plan", runId: "plan-legacy", commandKey: "pl-1", lane: "main", dispatchedAt: 2001010, previousDispatchSequence: null, prefixChanges: [], estimatedInputTokens: 900, messageCount: 2, toolCount: 2 } },
    { event: "store.runtime_v2_plan_provider_request_opened", timestamp: "2002.000", payload: { turnId: "t-plan", runId: "plan-legacy", commandKey: "pl-2" } },
    { event: "store.runtime_v2_provider_context_audit", timestamp: "2002.010", payload: { schemaVersion: 1, processId: "proc", dispatchSequence: 11, turnId: "t-plan", runId: "plan-legacy", commandKey: "pl-2", lane: "main", dispatchedAt: 2002010, previousDispatchSequence: 10, prefixChanges: [], estimatedInputTokens: 1100, messageCount: 4, toolCount: 2 } },
    // Modern plan run WITH stage="dispatched" must NOT double-count.
    { event: "store.runtime_v2_plan_admitted", timestamp: "2100.000", payload: { turnId: "t-plan-2", runId: "plan-modern", strategy: "plan" } },
    { event: "store.runtime_v2_plan_provider_request_opened", timestamp: "2101.000", payload: { turnId: "t-plan-2", runId: "plan-modern", commandKey: "pm-1" } },
    { event: "store.runtime_v2_provider_request_timing", timestamp: "2101.005", payload: { turnId: "t-plan-2", runId: "plan-modern", commandKey: "pm-1", stage: "dispatched", attempt: "initial", dispatchCount: 1 } },
    { event: "store.runtime_v2_provider_context_audit", timestamp: "2101.010", payload: { schemaVersion: 1, processId: "proc", dispatchSequence: 12, turnId: "t-plan-2", runId: "plan-modern", commandKey: "pm-1", lane: "main", dispatchedAt: 2101010, previousDispatchSequence: null, prefixChanges: [], estimatedInputTokens: 900, messageCount: 2, toolCount: 2 } },
  ];
  const planReport = analyzeAgentRuntimeEvents(planEvents);
  const legacyPlan = planReport.runs.find((r) => r.runId === "plan-legacy");
  const modernPlan = planReport.runs.find((r) => r.runId === "plan-modern");
  assert.equal(legacyPlan.providerRequests, 2);
  assert.equal(legacyPlan.providerDispatches, 2);
  assert.equal(modernPlan.providerRequests, 1);
  assert.equal(modernPlan.providerDispatches, 1);
});

test("whole-task rollup aggregates deduplicated approvals, questions, plan approvals, and user resumes", () => {
  const turnId = "turn-interventions";
  const parentRunId = "run-interventions";
  const childRunId = `${parentRunId}:child:job-1`;
  const events = [
    { event: "store.runtime_v2_plan_admitted", timestamp: "1000.000", payload: { turnId, runId: parentRunId, strategy: "plan" } },
    // Question pause events (with duplicate requestId and duplicate ledger run.paused)
    { event: "store.runtime_v2_intent_clarification_paused", timestamp: "1001.000", payload: { turnId, runId: parentRunId, requestId: "q-1", kind: "missing_input" } },
    { event: "store.runtime_v2_ledger_committed", timestamp: "1001.010", payload: { turnId, runId: parentRunId, eventType: "run.paused", requestId: "q-1", blocker: { reasonCode: "intent_clarification", requestId: "q-1" } } },
    { event: "store.runtime_v2_plan_question_paused", timestamp: "1002.000", payload: { turnId, runId: parentRunId, commandKey: "q-cmd-2" } },
    { event: "store.runtime_v2_plan_question_paused", timestamp: "1002.050", payload: { turnId, runId: parentRunId, commandKey: "q-cmd-2" } },
    // Plan approval without runId (matched via planTurnId) + duplicate with same requestId
    { event: "store.runtime_v2_plan_approval_committed", timestamp: "1003.000", payload: { planTurnId: turnId, requestId: "plan-req-1", workPlanId: "wp-1" } },
    { event: "store.runtime_v2_plan_approval_committed", timestamp: "1003.010", payload: { planTurnId: turnId, requestId: "plan-req-1", workPlanId: "wp-1" } },
    // User run resumes (plan_resumed x2 at distinct times, execute_resumed x2 with identical requestId, plus subagent_request_resumed excluded)
    { event: "store.runtime_v2_plan_resumed", timestamp: "1001.500", payload: { turnId, runId: parentRunId } },
    { event: "store.runtime_v2_plan_resumed", timestamp: "1002.500", payload: { turnId, runId: parentRunId } },
    { event: "store.runtime_v2_execute_resumed", timestamp: "1004.000", payload: { turnId, runId: parentRunId, requestId: "resume-exec-1" } },
    { event: "store.runtime_v2_execute_resumed", timestamp: "1004.010", payload: { turnId, runId: parentRunId, requestId: "resume-exec-1" } },
    { event: "store.runtime_v2_subagent_request_resumed", timestamp: "1004.500", payload: { turnId, runId: childRunId, parentRunId, jobId: "job-1" } },
    // Approvals: tool_permission_requested on parent + approval_requested on child + non-approval recovery stall run.paused ignored
    { event: "store.runtime_v2_tool_permission_requested", timestamp: "1005.000", payload: { turnId, runId: parentRunId, requestId: "perm-1", commandIdempotencyKey: "cmd-perm-1", toolName: "run_command" } },
    { event: "store.runtime_v2_approval_requested", timestamp: "1005.010", payload: { turnId, runId: parentRunId, commandKey: "cmd-perm-1" } },
    { event: "store.runtime_v2_action_requested", timestamp: "1006.000", payload: { turnId, runId: childRunId, parentRunId, requestId: "perm-child-1" } },
    { event: "store.runtime_v2_ledger_committed", timestamp: "1007.000", payload: { turnId, runId: parentRunId, eventType: "run.paused", blocker: { reasonCode: "recovery_stalled", requestId: "stall-1" } } },
  ];

  const report = analyzeAgentRuntimeEvents(events);
  assert.equal(report.tasks.length, 1);
  assert.deepEqual(report.tasks[0].interventions, {
    approvals: 2,
    questions: 2,
    planApprovals: 1,
    resumes: 3,
    total: 5,
  });

  // Extra resume beyond (approvals + questions) adds to total.
  const resumeOnlyReport = analyzeAgentRuntimeEvents([
    { event: "store.runtime_v2_chat_admitted", timestamp: "2000.000", payload: { turnId: "t-chat", runId: "r-chat", strategy: "chat" } },
    { event: "store.runtime_v2_chat_resumed", timestamp: "2001.000", payload: { turnId: "t-chat", runId: "r-chat" } },
    { event: "store.runtime_v2_chat_resumed", timestamp: "2002.000", payload: { turnId: "t-chat", runId: "r-chat" } },
  ]);
  assert.deepEqual(resumeOnlyReport.tasks[0].interventions, {
    approvals: 0,
    questions: 0,
    planApprovals: 0,
    resumes: 2,
    total: 2,
  });

  // Ledger run.paused approval vs questionnaire blockers & planId dedupe vs distinct requestId on same planId.
  const ledgerPauseReport = analyzeAgentRuntimeEvents([
    { event: "store.runtime_v2_plan_admitted", timestamp: "3000.000", payload: { turnId: "t-p", runId: "r-p", strategy: "plan" } },
    { event: "store.runtime_v2_ledger_committed", timestamp: "3001.000", payload: { turnId: "t-p", runId: "r-p", eventType: "run.paused", blocker: { reasonCode: "user_questionnaire", requestId: "pq-1" } } },
    { event: "store.runtime_v2_ledger_committed", timestamp: "3001.100", payload: { turnId: "t-p", runId: "r-p", eventType: "run.paused", blocker: { reasonCode: "approval_required", requestId: "pa-1" } } },
    { event: "store.runtime_v2_plan_approval_committed", timestamp: "3002.000", payload: { planTurnId: "t-p", planId: "wp-shared" } },
    { event: "store.runtime_v2_plan_approval_committed", timestamp: "3002.100", payload: { planTurnId: "t-p", planId: "wp-shared" } },
    { event: "store.runtime_v2_plan_approval_committed", timestamp: "3003.000", payload: { planTurnId: "t-p", requestId: "rev-2", planId: "wp-shared" } },
  ]);
  assert.deepEqual(ledgerPauseReport.tasks[0].interventions, {
    approvals: 1,
    questions: 1,
    planApprovals: 2,
    resumes: 0,
    total: 4,
  });

  // C-1: checkpointPort pauseKind/pauseReasonCode/pauseRequestId + resumeRequestId fields count and deduplicate cleanly.
  const ledgerFieldsReport = analyzeAgentRuntimeEvents([
    { event: "store.runtime_v2_plan_admitted", timestamp: "4000.000", payload: { turnId: "t-p2", runId: "r-p2", strategy: "plan" } },
    { event: "store.runtime_v2_ledger_committed", timestamp: "4001.000", payload: { turnId: "t-p2", runId: "r-p2", eventType: "run.paused", pauseRequestId: "q-req-1", pauseReasonCode: "user_questionnaire", pauseKind: "question" } },
    { event: "store.runtime_v2_ledger_committed", timestamp: "4001.500", payload: { turnId: "t-p2", runId: "r-p2", eventType: "run.paused", pauseRequestId: "q-req-1", pauseReasonCode: "user_questionnaire", pauseKind: "question" } },
    { event: "store.runtime_v2_ledger_committed", timestamp: "4002.000", payload: { turnId: "t-p2", runId: "r-p2", eventType: "run.resumed", resumeRequestId: "q-req-1" } },
  ]);
  assert.deepEqual(ledgerFieldsReport.tasks[0].interventions, {
    approvals: 0,
    questions: 1,
    planApprovals: 0,
    resumes: 1,
    total: 1,
  });

  // C-2: partial child cache telemetry marks cachedComplete=false and nulls whole-task cache metrics.
  const partialCacheReport = analyzeAgentRuntimeEvents([
    { event: "store.runtime_v2_execute_admitted", timestamp: "5000.000", payload: { turnId: "t-c", runId: "r-c", strategy: "execute" } },
    { event: "store.runtime_v2_provider_context_audit", timestamp: "5001.000", payload: { schemaVersion: 1, processId: "proc-c", dispatchSequence: 1, turnId: "t-c", runId: "r-c", commandKey: "p1", lane: "main", dispatchedAt: 5001000, previousDispatchSequence: null, prefixChanges: [], estimatedInputTokens: 1000, messageCount: 2, toolCount: 2 } },
    { event: "store.runtime_v2_provider_context_audit_settled", timestamp: "5002.000", payload: { schemaVersion: 1, processId: "proc-c", dispatchSequence: 1, turnId: "t-c", runId: "r-c", inputTokens: 1000, cachedInputTokens: 800, outputTokens: 100, elapsedMs: 1000 } },
    { event: "store.runtime_v2_provider_context_audit", timestamp: "5003.000", payload: { schemaVersion: 1, processId: "proc-c", dispatchSequence: 2, turnId: "t-c", runId: "r-c:child:j1", parentRunId: "r-c", commandKey: "c1", lane: "child", dispatchedAt: 5003000, previousDispatchSequence: null, prefixChanges: [], estimatedInputTokens: 500, messageCount: 2, toolCount: 2 } },
    { event: "store.runtime_v2_provider_context_audit_settled", timestamp: "5004.000", payload: { schemaVersion: 1, processId: "proc-c", dispatchSequence: 2, turnId: "t-c", runId: "r-c:child:j1", parentRunId: "r-c", inputTokens: 500, cachedInputTokens: null, outputTokens: 50, elapsedMs: 1000 } },
  ]);
  assert.equal(partialCacheReport.tasks[0].usageCoverage.totalRuns, 2);
  assert.equal(partialCacheReport.tasks[0].usageCoverage.inputCoveredRuns, 2);
  assert.equal(partialCacheReport.tasks[0].usageCoverage.cachedCoveredRuns, 1);
  assert.equal(partialCacheReport.tasks[0].usageCoverage.cachedComplete, false);
  assert.equal(partialCacheReport.tasks[0].usageCoverage.inputComplete, true);
  assert.equal(partialCacheReport.tasks[0].usage.inputTokens, 1500);
  assert.equal(partialCacheReport.tasks[0].usage.cachedInputTokens, null);
  assert.equal(partialCacheReport.tasks[0].usage.uncachedInputTokens, null);
  assert.equal(partialCacheReport.tasks[0].usage.cacheHitRate, null);

  // D-2: client_stop settled request with null tokens marks outputComplete=false, outputTokens=null, and records stopReason.
  const stoppedReport = analyzeAgentRuntimeEvents([
    { event: "store.runtime_v2_execute_admitted", timestamp: "6000.000", payload: { turnId: "t-d2", runId: "r-d2", strategy: "execute" } },
    { event: "store.runtime_v2_provider_context_audit", timestamp: "6001.000", payload: { schemaVersion: 1, processId: "proc-d2", dispatchSequence: 1, turnId: "t-d2", runId: "r-d2", commandKey: "d2-1", lane: "main", dispatchedAt: 6001000, previousDispatchSequence: null, prefixChanges: [], estimatedInputTokens: 900, messageCount: 2, toolCount: 2 } },
    { event: "store.runtime_v2_provider_context_audit_settled", timestamp: "6002.000", payload: { schemaVersion: 1, processId: "proc-d2", dispatchSequence: 1, turnId: "t-d2", runId: "r-d2", inputTokens: 900, cachedInputTokens: 600, outputTokens: 80, elapsedMs: 1000 } },
    { event: "store.runtime_v2_provider_context_audit", timestamp: "6003.000", payload: { schemaVersion: 1, processId: "proc-d2", dispatchSequence: 2, turnId: "t-d2", runId: "r-d2", commandKey: "d2-2", lane: "main", dispatchedAt: 6003000, previousDispatchSequence: 1, prefixChanges: [], estimatedInputTokens: 950, messageCount: 3, toolCount: 2 } },
    { event: "store.runtime_v2_provider_context_audit_settled", timestamp: "6004.000", payload: { schemaVersion: 1, processId: "proc-d2", dispatchSequence: 2, turnId: "t-d2", runId: "r-d2", inputTokens: null, cachedInputTokens: null, outputTokens: null, stopReason: "reasoning_only_timeout", outcome: "client_stop", elapsedMs: 169000 } },
  ]);
  assert.equal(stoppedReport.tasks[0].usageCoverage.outputComplete, false);
  assert.equal(stoppedReport.tasks[0].usage.outputTokens, null);
  assert.deepEqual(stoppedReport.tasks[0].usageCoverage.incompleteUsageStopReasons, { reasoning_only_timeout: 1 });
});
