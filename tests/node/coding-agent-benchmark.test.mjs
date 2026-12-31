import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  classifyBenchmarkFirstResponse, prepareTwinnyBenchmarkFixture, readChatCompletionUsage, summarizeMainBenchmark,
  summarizeTaskEvaluation, summarizeTwinnyBenchmark,
} from "../../scripts/coding-agent-benchmark.mjs";

test("Twinny correlation counts cached and uncached tokens without treating editor diagnostics as builds", () => {
  const log = [
    "2026-11-26 10:23:00.000 [info] Chat → test-model (oMLX) · 2 messages, 123 chars",
    "2026-11-26 10:23:00.000 [info] Chat tools · request 1 (native) · 50 chars, about 20 tokens",
    "2026-11-26 10:23:01.100 [info] Chat tools · read `Code.cs:1–16`",
    "2026-11-26 10:23:01.200 [info] Chat tools · request 2 (native) · 80 chars, about 40 tokens",
    "2026-11-26 10:23:02.400 [info] Chat edited Code.cs:4",
    "2026-11-26 10:23:02.600 [info] Chat tools · edit_file failed · Code.cs: no match",
    "2026-11-26 10:23:02.800 [info] Chat tools · checked `Code.cs` · clean",
    "2026-11-26 10:23:03.000 [info] Chat ← 3s · 1807 chars",
  ].join("\n");
  const server = [
    "2026-11-26 10:23:01,000 - Chat completion: model=test-model, 20 tokens in 1.00s (20 tok/s), prompt: 40, stream_visible_ttft=0.32s",
    "2026-11-26 10:23:01,300 - Prefix cache restore for test: source=paged cached=40 suffix=20",
    "2026-11-26 10:23:02,300 - Chat completion: model=test-model, 30 tokens in 1.10s (30 tok/s), prompt: 60",
  ].join("\n");
  const [report] = summarizeTwinnyBenchmark(log, server);
  assert.equal(report.strategy, "execute");
  assert.equal(report.timingOrigin, "generation_start");
  assert.equal(report.firstFileReadMs, 1100);
  assert.equal(report.firstMutationMs, 2400);
  assert.equal(report.firstProviderVisibleMs, 320);
  assert.equal(report.firstVisibleMs, null);
  assert.equal(report.providerRequests, 2);
  assert.deepEqual(report.usage, { inputTokens: 100, cachedInputTokens: 40, outputTokens: 50,
    maxInputTokens: 60, uncachedInputTokens: 60 });
  assert.deepEqual(report.tools, { read: 1, edit: 1, failedRead: 0, failedEdit: 1, ideDiagnostics: 1 });
  const [ambiguous] = summarizeTwinnyBenchmark(log,
    server + "\n2026-11-26 10:23:02,050 - Chat completion: model=other, 3 tokens in 0.1s (30 tok/s), prompt: 10");
  assert.equal(ambiguous.usage.inputTokens, null);
});

test("Chat Completions report reads final numeric usage without treating missing cache details as a miss", () => {
  const chunk = JSON.stringify({ usage: { prompt_tokens: 55, completion_tokens: 9 } });
  assert.deepEqual(readChatCompletionUsage(`data: {broken}\n\ndata: ${chunk}\n\ndata: [DONE]\n\n`),
    { inputTokens: 55, outputTokens: 9, cachedInputTokens: null });
  assert.equal(readChatCompletionUsage("data: {}\n\ndata: [DONE]"), null);
});

test("first-response classification reveals only the protocol shape", () => {
  const withDelta = delta => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n`;
  assert.equal(classifyBenchmarkFirstResponse(withDelta({ content: "{\n" })), "json_without_header");
  assert.equal(classifyBenchmarkFirstResponse(withDelta({ tool_calls: [{}] })), "tool_without_header");
  assert.equal(classifyBenchmarkFirstResponse(withDelta({ content: "MAIN_INTENT {}\nprivate body" })), "header_and_answer");
});

test("MAIN perf report separates user submit, first evidence, mutation, and validation outcome by Run", () => {
  const events = [
    [1001, "execute_admitted", {}],
    [1002, "provider_request_opened", { commandKey: "first" }],
    [1003, "provider_request_timing", { commandKey: "first", stage: "dispatched" }],
    [1004, "provider_wire_shape", { commandKey: "first", firstSemanticVisibleElapsedMs: 500,
      inputTokens: 12, cachedInputTokens: 10, outputTokens: 8 }],
    [1005, "tool_execution_completed", { toolName: "read_file", status: "failed" }],
    [1006, "tool_execution_completed", { toolName: "read_file", status: "succeeded" }],
    [1007, "tool_execution_completed", { toolName: "apply_patch", mutationCommitted: true }],
    [1008, "tool_execution_completed", { toolName: "run_command", validationPassed: false }],
    [1009, "projection_published", { audience: "final", resultKind: "partial" }],
  ].map(([timestamp, event, payload]) => ({
    timestamp: String(timestamp), event: `store.runtime_v2_${event}`, payload: { runId: "run", ...payload },
  }));
  events.push({ ...events[3], timestamp: "1009.1" });
  const [report] = summarizeMainBenchmark(events, { runId: "run", submittedAt: 1_000_000 });
  assert.equal(report.strategy, "execute");
  assert.equal(report.resultKind, "partial");
  assert.equal(report.firstDispatchMs, 3000);
  assert.equal(report.firstProviderTextMs, 3500);
  assert.equal(report.firstVisibleMs, 9000, "the action draft is not public output");
  assert.equal(report.firstUsefulMs, 6000, "the failed read is not evidence");
  assert.equal(report.firstFileReadMs, 6000);
  assert.equal(report.firstMutationMs, 7000);
  assert.equal(report.elapsedMs, 9000);
  assert.deepEqual(report.validation, { passed: 0, failed: 1 });
  assert.equal(report.usage.uncachedInputTokens, 2);
});

test("MAIN reports first actual public stream and durable milestone separately", () => {
  const events = [
    [1000, "workspace_read_admitted", {}],
    [1001, "provider_request_timing", { commandKey: "analyze", stage: "dispatched" }],
    [1002, "provider_request_timing", { commandKey: "analyze", stage: "first_public_text" }],
    [1003, "projection_published", { audience: "chat_milestone", storeDisposition: "ignored" }],
    [1004, "projection_published", { audience: "chat_milestone", storeDisposition: "projected" }],
    [1005, "projection_published", { audience: "final", resultKind: "success" }],
  ].map(([timestamp, event, payload]) => ({
    timestamp: String(timestamp), event: `store.runtime_v2_${event}`, payload: { runId: "read", ...payload },
  }));
  const [report] = summarizeMainBenchmark(events);
  assert.equal(report.firstVisibleMs, 2000);
  assert.equal(report.firstUsefulMs, 4000);
  assert.equal(report.firstProviderTextMs, null, "missing legacy timing remains unknown");
});

test("Twinny archive fixture replays before bytes into a distinct workspace and refuses drift or traversal", async t => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "coding-benchmark-test-"));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const assets = path.join(parent, "Assets");
  const file = path.join(assets, "MFramework", "Code.cs");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "after\n");
  await fs.writeFile(path.join(assets, "untouched.cs"), "keep me\n");
  const archive = { root: assets, files: [{ path: "MFramework/Code.cs", status: "modified", before: "before\n",
    afterHash: createHash("sha256").update("after\n").digest("hex") }] };
  const fixture = await prepareTwinnyBenchmarkFixture(archive, parent);
  assert.equal(fixture.fileCount, 2);
  assert.equal(await fs.readFile(file, "utf8"), "after\n");
  assert.equal(await fs.readFile(path.join(fixture.workspace, "MFramework", "Code.cs"), "utf8"), "before\n");
  assert.equal(await fs.readFile(path.join(fixture.workspace, "untouched.cs"), "utf8"), "keep me\n");
  await assert.rejects(prepareTwinnyBenchmarkFixture({ ...archive,
    files: [{ ...archive.files[0], path: "../outside" }] }, parent), /relative/);
  await fs.writeFile(file, "newer\n");
  await assert.rejects(prepareTwinnyBenchmarkFixture(archive, parent), /changed/);
});

test("MAIN benchmark captures subagent-committed mutations, whole-task usage, and Plan dispatch timing", () => {
  const parentRunId = "run-parent-bench";
  const childRunId = `${parentRunId}:child:job-1`;
  const events = [
    [1000, "execute_admitted", { runId: parentRunId }],
    [1001, "provider_request_opened", { runId: parentRunId, commandKey: "p1" }],
    [1001.1, "provider_request_timing", { runId: parentRunId, commandKey: "p1", stage: "dispatched" }],
    [1002, "provider_context_audit_settled", { runId: parentRunId, commandKey: "p1", inputTokens: 1000, cachedInputTokens: 800, outputTokens: 50 }],
    [1003, "provider_context_audit", { runId: childRunId, parentRunId, commandKey: "c1" }],
    [1004, "provider_context_audit_settled", { runId: childRunId, parentRunId, commandKey: "c1", inputTokens: 500, cachedInputTokens: 400, outputTokens: 30 }],
    [1004.5, "subagent_mutation_staged", { runId: childRunId, parentRunId, jobId: "job-1", evidenceId: "stage-1", toolName: "write_file", targets: ["src/a.ts"] }],
    [1010, "subagent_mutation_committed", { runId: parentRunId, childRunId, jobId: "job-1", toolName: "write_file", targets: ["src/a.ts"], evidenceIds: ["stage-1"] }],
    [1015, "projection_published", { runId: parentRunId, audience: "final", resultKind: "success" }],
  ].map(([timestamp, event, payload]) => ({
    timestamp: String(timestamp), event: `store.runtime_v2_${event}`, payload,
  }));

  const [report] = summarizeMainBenchmark(events, { runId: parentRunId, submittedAt: 1_000_000 });
  assert.equal(report.firstMutationMs, 10_000);
  assert.equal(report.firstUsefulMs, 10_000);
  assert.deepEqual(report.mutations, {
    directCommitted: 0,
    subagentCommitted: 1,
    committedTotal: 1,
    stagedBySubagents: 1,
    files: ["src/a.ts"],
    fileCount: 1,
  });
  assert.deepEqual(report.task, {
    childRunCount: 1,
    parentProviderRequests: 1,
    subagentProviderRequests: 1,
    totalProviderRequests: 2,
    stagedSubagentMutations: 1,
    committedMutations: 1,
    committedMutationFiles: ["src/a.ts"],
    usage: { inputTokens: 1500, cachedInputTokens: 1200, uncachedInputTokens: 300, outputTokens: 80 },
  });

  const planEvents = [
    [2000, "plan_admitted", { runId: "plan-1" }],
    [2002, "plan_provider_request_opened", { runId: "plan-1", commandKey: "pl-1" }],
    [2002.1, "provider_context_audit", { runId: "plan-1", commandKey: "pl-1" }],
    [2005, "projection_published", { runId: "plan-1", audience: "final", resultKind: "success" }],
  ].map(([timestamp, event, payload]) => ({
    timestamp: String(timestamp), event: `store.runtime_v2_${event}`, payload,
  }));
  const [planReport] = summarizeMainBenchmark(planEvents, { runId: "plan-1", submittedAt: 2_000_000 });
  assert.equal(planReport.strategy, "plan");
  assert.equal(planReport.firstDispatchMs, 2100);
  assert.equal(planReport.providerRequests, 1);
  assert.deepEqual(planReport.interventions, {
    total: 0,
    approvals: 0,
    questions: 0,
    planApprovals: 0,
    resumes: 0,
  });
});

test("summarizeMainBenchmark counts deduplicated interventions and summarizeTaskEvaluation produces canonical whole-task verdict", () => {
  const parentRunId = "run-eval";
  const childRunId = `${parentRunId}:child:sub-1`;
  const turnId = "turn-eval";
  const events = [
    [1000, "plan_admitted", { turnId, runId: parentRunId }],
    [1001, "intent_clarification_paused", { turnId, runId: parentRunId, requestId: "clarify-1", kind: "missing_input" }],
    [1002, "plan_resumed", { turnId, runId: parentRunId }],
    [1003, "plan_approval_committed", { planTurnId: turnId, requestId: "plan-app-1", workPlanId: "wp-1" }],
    [1003, "plan_approval_committed", { planTurnId: turnId, requestId: "plan-app-1", workPlanId: "wp-1" }],
    [1004, "tool_permission_requested", { turnId, runId: parentRunId, requestId: "perm-1", commandIdempotencyKey: "cmd-1", toolName: "run_command" }],
    [1004.1, "tool_permission_requested", { turnId, runId: parentRunId, requestId: "perm-1", commandIdempotencyKey: "cmd-1", toolName: "run_command" }],
    [1005, "execute_resumed", { turnId, runId: parentRunId }],
    [1006, "execute_resumed", { turnId, runId: parentRunId }],
    [1006.5, "subagent_request_resumed", { turnId, runId: childRunId, parentRunId, jobId: "sub-1" }],
    [1007, "provider_request_opened", { turnId, runId: parentRunId, commandKey: "p-1" }],
    [1007.5, "provider_context_audit_settled", { turnId, runId: parentRunId, commandKey: "p-1", inputTokens: 1000, cachedInputTokens: 600, outputTokens: 80 }],
    [1008, "provider_context_audit", { turnId, runId: childRunId, parentRunId, commandKey: "c-1" }],
    [1008.5, "provider_context_audit_settled", { turnId, runId: childRunId, parentRunId, commandKey: "c-1", inputTokens: 500, cachedInputTokens: 450, outputTokens: 40 }],
    [1009, "tool_execution_completed", { turnId, runId: parentRunId, commandKey: "edit-1", toolName: "apply_patch", mutationCommitted: true, target: "src/app.ts" }],
    [1010, "tool_execution_completed", { turnId, runId: parentRunId, commandKey: "val-1", toolName: "run_command", validationPassed: true }],
    [1012, "projection_published", { turnId, runId: parentRunId, audience: "final", resultKind: "success" }],
  ].map(([timestamp, event, payload]) => ({
    timestamp: String(timestamp), event: `store.runtime_v2_${event}`, payload,
  }));

  const [report] = summarizeMainBenchmark(events, { runId: parentRunId, submittedAt: 1_000_000 });
  assert.deepEqual(report.interventions, {
    total: 4, // 1 approval + 1 question + 1 planApproval + max(0, 3 resumes - 2)
    approvals: 1,
    questions: 1,
    planApprovals: 1,
    resumes: 3,
  });

  const passed = summarizeTaskEvaluation(report, { label: "main-v3", acceptance: true, scopeOk: true });
  assert.equal(passed.label, "main-v3");
  assert.equal(passed.elapsedMs, 12_000);
  assert.equal(passed.firstMutationMs, 9_000);
  assert.equal(passed.firstUsefulMs, 9_000);
  assert.equal(passed.totalProviderRequests, 2);
  assert.deepEqual(passed.usage, {
    inputTokens: 1500,
    cachedInputTokens: 1050,
    uncachedInputTokens: 450,
    outputTokens: 120,
    cacheHitRate: 0.7,
  });
  assert.equal(passed.resultKind, "success");
  assert.equal(passed.verdict, "passed");

  assert.equal(summarizeTaskEvaluation(report, { label: "unverified" }).verdict, "unverified");
  assert.equal(summarizeTaskEvaluation(report, { acceptance: false, scopeOk: true }).verdict, "incomplete");
  assert.equal(summarizeTaskEvaluation(report, { acceptance: true, scopeOk: false }).verdict, "incomplete");
  assert.equal(summarizeTaskEvaluation(report, { acceptance: true, scopeOk: true, answerAccurate: false }).verdict, "incomplete");
  assert.equal(summarizeTaskEvaluation(report, { acceptance: true, scopeOk: true, timeout: true }).verdict, "timeout");
  assert.equal(summarizeTaskEvaluation(report, { acceptance: true, scopeOk: true, started: false }).verdict, "unverified");
  assert.equal(summarizeTaskEvaluation(report, { acceptance: true, scopeOk: true, visibleFinals: 2 }).verdict, "incomplete");

  // Falls back to report.usage when report.task.usage is absent (e.g., Twinny).
  const twinnyEval = summarizeTaskEvaluation({
    application: "twinny",
    strategy: "execute",
    timingOrigin: "generation_start",
    elapsedMs: 3000,
    firstFileReadMs: 1100,
    firstMutationMs: 2400,
    providerRequests: 2,
    usage: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 50, uncachedInputTokens: 60 },
    tools: { read: 1, edit: 1, failedRead: 0, failedEdit: 1, ideDiagnostics: 1 },
  }, { label: "twinny", acceptance: true, scopeOk: true });
  assert.equal(twinnyEval.verdict, "passed");
  assert.equal(twinnyEval.firstUsefulMs, 1100);
  assert.equal(twinnyEval.usage.cacheHitRate, 0.4);
  assert.equal(twinnyEval.totalProviderRequests, 2);

  // Missing cachedInputTokens keeps cacheHitRate null; analyze-agent-runtime-log task rollup maps cleanly.
  const taskSummaryEval = summarizeTaskEvaluation({
    taskRunId: "r-log",
    workflowMode: "execute",
    terminalResultKind: "success",
    totalProviderRequests: 3,
    parentProviderRequests: 2,
    subagentProviderRequests: 1,
    childRunCount: 1,
    committedMutations: 2,
    directCommittedMutations: 1,
    subagentCommittedMutations: 1,
    stagedSubagentMutations: 1,
    committedMutationFiles: ["a.ts", "b.ts"],
    committedMutationFileCount: 2,
    firstMutationElapsedMs: 1500,
    validationPasses: 1,
    validationFailures: 0,
    finalProjectionCount: 1,
    interventions: { total: 1, approvals: 1, questions: 0, planApprovals: 0, resumes: 1 },
    usage: { inputTokens: 800, cachedInputTokens: null, uncachedInputTokens: null, outputTokens: 50, cacheHitRate: null },
  }, { label: "log-task", acceptance: true, scopeOk: true });
  assert.equal(taskSummaryEval.verdict, "passed");
  assert.equal(taskSummaryEval.firstMutationMs, 1500);
  assert.equal(taskSummaryEval.usage.cacheHitRate, null);
  assert.deepEqual(taskSummaryEval.mutations.files, ["a.ts", "b.ts"]);
  assert.deepEqual(taskSummaryEval.validation, { passed: 1, failed: 0 });

  // C-2: parent has cache data while child misses cachedInputTokens -> whole-task cache metrics null & cachedComplete=false.
  const partialEvents = [
    [2000, "execute_admitted", { turnId: "t-pc", runId: "r-pc" }],
    [2001, "provider_request_opened", { turnId: "t-pc", runId: "r-pc", commandKey: "pp1" }],
    [2002, "provider_context_audit_settled", { turnId: "t-pc", runId: "r-pc", commandKey: "pp1", inputTokens: 1000, cachedInputTokens: 700, outputTokens: 50 }],
    [2003, "provider_context_audit", { turnId: "t-pc", runId: "r-pc:child:c1", parentRunId: "r-pc", commandKey: "cc1" }],
    [2004, "provider_context_audit_settled", { turnId: "t-pc", runId: "r-pc:child:c1", parentRunId: "r-pc", commandKey: "cc1", inputTokens: 400, outputTokens: 20 }],
    [2005, "projection_published", { turnId: "t-pc", runId: "r-pc", audience: "final", resultKind: "success" }],
  ].map(([timestamp, event, payload]) => ({ timestamp: String(timestamp), event: `store.runtime_v2_${event}`, payload }));
  const [partialReport] = summarizeMainBenchmark(partialEvents, { runId: "r-pc", submittedAt: 2_000_000 });
  assert.equal(partialReport.usageCoverage.cachedComplete, false);
  assert.equal(partialReport.usageCoverage.inputComplete, true);
  assert.equal(partialReport.task.usage.inputTokens, 1400);
  assert.equal(partialReport.task.usage.cachedInputTokens, null);
  assert.equal(partialReport.task.usage.uncachedInputTokens, null);
  const partialEval = summarizeTaskEvaluation(partialReport, { label: "partial", acceptance: true, scopeOk: true });
  assert.equal(partialEval.usage.cacheHitRate, null);
  assert.equal(partialEval.usage.cachedInputTokens, null);

  // D-2: client_stop settled audit missing usage reports outputComplete=false and incompleteUsageStopReasons.
  const stoppedEvents = [
    [3000, "execute_admitted", { turnId: "t-d2", runId: "r-d2" }],
    [3001, "provider_request_opened", { turnId: "t-d2", runId: "r-d2", commandKey: "p1" }],
    [3002, "provider_context_audit_settled", { turnId: "t-d2", runId: "r-d2", commandKey: "p1", inputTokens: 800, cachedInputTokens: 500, outputTokens: 40 }],
    [3003, "provider_request_opened", { turnId: "t-d2", runId: "r-d2", commandKey: "p2" }],
    [3004, "provider_context_audit_settled", { turnId: "t-d2", runId: "r-d2", commandKey: "p2", inputTokens: null, cachedInputTokens: null, outputTokens: null, stopReason: "reasoning_only_timeout" }],
    [3005, "projection_published", { turnId: "t-d2", runId: "r-d2", audience: "final", resultKind: "success" }],
  ].map(([timestamp, event, payload]) => ({ timestamp: String(timestamp), event: `store.runtime_v2_${event}`, payload }));
  const [stoppedReport] = summarizeMainBenchmark(stoppedEvents, { runId: "r-d2", submittedAt: 3_000_000 });
  assert.equal(stoppedReport.usageCoverage.outputComplete, false);
  assert.equal(stoppedReport.task.usage.outputTokens, null);
  assert.deepEqual(stoppedReport.usageCoverage.incompleteUsageStopReasons, { reasoning_only_timeout: 1 });
  const stoppedEval = summarizeTaskEvaluation(stoppedReport, { label: "stopped", acceptance: true, scopeOk: true });
  assert.equal(stoppedEval.usage.outputTokens, null);
  assert.deepEqual(stoppedEval.usageCoverage.incompleteUsageStopReasons, { reasoning_only_timeout: 1 });
});

test("summarizeMainBenchmark prefers settled audit usage for reasoning retries and drops stray UI-only phantom runs", () => {
  const events = [
    // Stray capsule delivery from an earlier run must not create a phantom 0-request run when runId is omitted.
    [900, "capsule_delivery", { turnId: "old-turn", runId: "run-stray-ui" }],
    // Active run with a reasoning_retry attempt that settled full usage without emitting wire shape.
    [1000, "workspace_read_admitted", { turnId: "t-rr", runId: "run-rr" }],
    [1001, "provider_request_opened", { turnId: "t-rr", runId: "run-rr", commandKey: "req-1" }],
    [1002, "provider_context_audit_settled", { turnId: "t-rr", runId: "run-rr", commandKey: "req-1", inputTokens: 1200, cachedInputTokens: 1000, outputTokens: 800 }],
    [1003, "provider_request_opened", { turnId: "t-rr", runId: "run-rr", commandKey: "req-2" }],
    [1004, "provider_wire_shape", { turnId: "t-rr", runId: "run-rr", commandKey: "req-2", providerUsage: { inputTokens: 1300, cachedInputTokens: 1100, outputTokens: 100 } }],
    [1005, "provider_context_audit_settled", { turnId: "t-rr", runId: "run-rr", commandKey: "req-2", inputTokens: 1300, cachedInputTokens: 1100, outputTokens: 100 }],
    [1006, "projection_published", { turnId: "t-rr", runId: "run-rr", audience: "final", resultKind: "success" }],
  ].map(([timestamp, event, payload]) => ({ timestamp: String(timestamp), event: `store.runtime_v2_${event}`, payload }));

  const reports = summarizeMainBenchmark(events, { submittedAt: 1_000_000 });
  assert.equal(reports.length, 1);
  assert.equal(reports[0].runId, "run-rr");
  assert.equal(reports[0].usageCoverage.totalRequests, 2);
  assert.equal(reports[0].usageCoverage.inputCoveredRequests, 2);
  assert.equal(reports[0].usageCoverage.cachedCoveredRequests, 2);
  assert.equal(reports[0].usageCoverage.outputCoveredRequests, 2);
  assert.equal(reports[0].usageCoverage.incompleteUsageStopReasons, undefined);
  assert.equal(reports[0].task.usage.inputTokens, 2500);
  assert.equal(reports[0].task.usage.cachedInputTokens, 2100);
  assert.equal(reports[0].task.usage.outputTokens, 900);

  // Explicit runId lookup still finds the stray run if asked directly.
  const explicitStray = summarizeMainBenchmark(events, { runId: "run-stray-ui" });
  assert.equal(explicitStray.length, 1);
  assert.equal(explicitStray[0].runId, "run-stray-ui");
});
