import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";
import { compareRuntimeLogs } from "../../scripts/replay-runtime-diagnostics.mjs";
import { analyzeAgentRuntimeEvents, parseAgentRuntimeLog } from "../../scripts/analyze-agent-runtime-log.mjs";
import fields from "../../src/lib/runtimeDebugLogFields.json" with { type: "json" };

const load = createTsModuleLoader();
const { createRuntimeDebugLogFilter } = load("src/lib/runtimeDebugLog.ts");
const { beginProviderContextAudit } = load("src/lib/providerContextAudit.ts");
const owner = { runId: "r", turnId: "t", commandKey: "one" };
const prep = "runtime_v2_context_prepared";
const opened = "runtime_v2_provider_request_opened";
const wire = "runtime_v2_provider_wire_shape";
const audit = "runtime_v2_provider_context_audit";
const settled = audit + "_settled";
const config = Object.freeze({ ...owner, allowedToolNames: ["x", "y"], inputBudget: 1000,
  maxOutputTokens: 100, approximateToolSchemaChars: 600, projectBaselineFingerprint: "test", allowedToolCount: 2 });
const usage = { inputTokens: 132, outputTokens: 34, cachedInputTokens: 120, uncachedInputTokens: 12 };
const dispatch = { ...owner, processId: "p", dispatchSequence: 8, schemaVersion: 1 };
const response = { ...dispatch, ...usage, responseObserved: true };
const shape = { ...owner, ...usage, finishReason: "tool_calls", ...fields.wire };

test("stable fields are scoped, reset periodically and on detail changes, never removing budget or mutating callers", () => {
  const filter = createRuntimeDebugLogFilter();
  assert.deepEqual(filter(prep, config), config);
  const second = filter(prep, { ...config, commandKey: "two" });
  assert.equal(second.allowedToolNames, undefined);
  assert.equal(second.projectBaselineFingerprint, undefined);
  assert.equal(second.approximateToolSchemaChars, 600);
  assert.equal(second.inputBudget, 1000);
  assert.equal(second.maxOutputTokens, 100);
  assert.equal(second.commandKey, "two");
  assert.equal(filter(opened, { ...config, commandKey: "two" }).allowedToolNames, undefined);
  assert.equal(filter(opened, { ...config, commandKey: "three" }).allowedToolNames, undefined);
  assert.ok(filter(opened, { ...config, commandKey: "three", allowedToolNames: ["x"] }).allowedToolNames);
  assert.ok(filter(prep, { ...config, turnId: "other" }).allowedToolNames);
  assert.ok(filter(prep, { ...config, runId: "other" }).allowedToolNames);
  assert.ok(filter(prep, { ...config, allowedToolNames: ["y", "x"] }).allowedToolNames);
  assert.deepEqual(filter(prep, config, true), config);
  assert.deepEqual(filter(prep, config), config);
  for (let i = 1; i < 32; i++) assert.equal(filter(prep, config).allowedToolNames, undefined);
  assert.deepEqual(filter(prep, config), config);
  assert.equal(filter(prep, config).allowedToolNames, undefined);
  assert.ok(filter(prep, { ...config, logTruncated: true }).allowedToolNames);
  assert.deepEqual(filter(prep, config), config);
});

test("wire counters require one matching observed settlement and abnormal shapes stay whole", () => {
  for (const override of [{ processId: "other" }, { dispatchSequence: 1 }, { outputTokens: 30 },
    { responseObserved: false }, { runId: "other" }, { cachedInputTokens: null }, { logTruncated: true }]) {
    const filter = createRuntimeDebugLogFilter();
    filter(audit, dispatch);
    filter(settled, { ...response, ...override });
    assert.equal(filter(wire, shape).inputTokens, 132);
  }
  const filter = createRuntimeDebugLogFilter();
  filter(audit, dispatch);
  filter(settled, response);
  assert.deepEqual(filter(wire, shape), { ...owner, finishReason: "tool_calls", wireDefaults: 1, usageFromAudit: true });
  assert.equal(filter(wire, shape).inputTokens, 132);
  for (const override of [{ protocolViolation: "error" }, { finishReason: "length" }, { clientStopReason: "timeout" },
    { textEnvelope: true }, { errorCode: "parse" }]) {
    const abnormal = { ...shape, ...override };
    filter(audit, dispatch);
    filter(settled, response);
    assert.deepEqual(filter(wire, abnormal), abnormal);
  }
  assert.deepEqual(filter(wire, shape, true), shape);
  assert.ok(filter(wire, { ...shape, semanticContentChars: 4 }).semanticContentChars);
});

test("decoding restores whole records and a rotated tail never invents configuration or usage", () => {
  const filter = createRuntimeDebugLogFilter();
  const emit = (name, payload) => "[100] [info] [store." + name + "] " + JSON.stringify(filter(name, payload));
  const baseline = emit(prep, config);
  const delta = emit(prep, { ...config, commandKey: "two", inputBudget: 950 });
  const changed = { ...config, allowedToolNames: ["y"], allowedToolCount: 1, commandKey: "three" };
  delete changed.projectBaselineFingerprint;
  const reset = emit(prep, changed);
  const sent = emit(audit, dispatch), received = emit(settled, response), completion = emit(wire, shape);
  const decode = (...lines) => parseAgentRuntimeLog(lines.join("\n")).map(e => e.payload);
  assert.deepEqual(decode(baseline, delta, reset, sent, received, completion),
    [config, { ...config, commandKey: "two", inputBudget: 950 }, changed, dispatch, response, shape]);
  const [incomplete, restored, partial] = decode(delta, reset, completion);
  assert.equal(incomplete.allowedToolNames, undefined);
  assert.equal(incomplete.configDelta, 1);
  assert.deepEqual(restored, changed);
  assert.equal(partial.inputTokens, undefined);
  assert.equal(partial.usageFromAudit, true);
  assert.equal(partial.rawContentChars, 0);
  assert.equal(decode(sent, completion, received)[1].inputTokens, undefined);
});

test("prefix history and compaction are independent and the audit never exposes wire text", () => {
  const rows = [];
  const send = (values, disposition, attemptId = "a") => {
    const input = { ...owner, attemptId, disposition, compacted: disposition === "compacted_budget",
      lane: "main", log: (event, payload) => rows.push({ event: "store." + event, payload }) };
    beginProviderContextAudit(input, { messages: values.map(content => ({ role: "user", content })) },
      "private-model", "https://private.invalid/api", "openai_chat")(usage, { toolCalls: [] },
        { firstModelMs: 5, stopReason: "private-error", raw: "private-body" });
  };
  send(["private"], "under_budget");
  send(["private", "tail"], "reused");
  send(["private"], "reused");
  send(["changed"], "compacted_budget");
  send(["changed"], "under_budget", "b");
  const { contextAudit: { steps } } = analyzeAgentRuntimeEvents(rows).runs[0];
  assert.deepEqual(steps.map(s => s.historyChange), ["initial", "append", "trim", "rewrite", "initial"]);
  assert.deepEqual(steps.map(s => s.firstChangedMessageIndex), [null, null, 1, 0, null]);
  assert.deepEqual(steps.map(s => s.prefixChanges.includes("compaction")), [false, false, false, true, false]);
  assert.equal(steps[0].firstModelMs, 5);
  assert.doesNotMatch(JSON.stringify(rows), /private|tail|changed/);
});

test("legacy statistics join preparations to one physical attempt and replay survives noisy, interleaved logs", () => {
  const event = (name, payload, level = "info") => "[100.123] [" + level + "] [store." + name + "] " + JSON.stringify(payload) + "\r\n";
  const raw = "native line\n" + event(prep, { ...config, stickyCompactionStatus: "reused" }) +
    event(opened, config) + event(audit, { ...dispatch, prefixChanges: ["compaction", "message_history"] }) +
    event(settled, response) + event(wire, shape) +
    event(prep, { ...config, commandKey: "two", stickyCompactionStatus: "compacted_invalidated:options_changed" }) +
    event(audit, { ...dispatch, commandKey: "two", dispatchSequence: 9, previousDispatchSequence: 8, prefixChanges: ["compaction"] }) +
    event(audit, { ...dispatch, commandKey: "two", dispatchSequence: 10, previousDispatchSequence: 9, prefixChanges: ["compaction"] }) +
    event(prep, { ...config, runId: "other" }) + event(wire, shape, "warn");
  const { metrics } = compareRuntimeLogs(raw, "r", load);
  assert.ok(metrics.savedBytes > 0);
  assert.equal(metrics.analysisEqual, true);
  assert.equal(metrics.unchangedWarnings, 1);
  assert.deepEqual(metrics.compaction, { originalMarkers: 3, correctedMarkers: 1, budget: 0, invalidated: 1,
    reused: 1, underBudget: 0, retryWithoutDisposition: 1 });
});

test("Capsule snapshots distinguish candidates, pending projection, history-only and live text without leaking content", () => {
  const { capsuleFeedbackDiagnostic } = load("src/lib/capsuleFeedbackDiagnostic.ts");
  const identity = { ...owner, sessionKey: "s", sessionEpoch: "epoch", attemptId: "a", parentRunId: null };
  const provider = n => ({ run: identity, sequence: n, type: "provider.responded", idempotencyKey: String(n),
    result: { visibleText: "user-visible sentence " + n, toolCalls: [{ name: "sample" }], diagnostics: [] } });
  const state = { run: { identity }, events: [provider(1), provider(2), provider(3),
    { type: "projection.published", audience: "chat_milestone", projection: { dedupeKey: "t:provider-commentary:2" } }] };
  const history = [{ key: "projection:t:provider-commentary:1", content: "user-visible sentence 1", historyOnly: true },
    { key: "projection:t:provider-commentary:3", content: "user-visible", streaming: true }];
  assert.equal(capsuleFeedbackDiagnostic(state, history, "t", "other"), undefined);
  const report = capsuleFeedbackDiagnostic(state, history, "t", "s");
  assert.deepEqual(report, { runId: "r", turnId: "t", commentary: 3, historyItems: 1, historyOnly: 1,
    retained: 1, projectedMissing: 1, unpublished: 1, missingSequence: 3 });
  assert.doesNotMatch(JSON.stringify(report), /user-visible|sample/);
});

test("restored UI status cannot create a new run or extend a terminal timestamp", () => {
  const delivery = { event: "store.runtime_v2_capsule_delivery", timestamp: "102", payload: { ...owner, retained: 1 } };
  assert.deepEqual(analyzeAgentRuntimeEvents([delivery]).runs, []);
  const run = analyzeAgentRuntimeEvents([{ event: "store.runtime_v2_provider_result", timestamp: "100",
    payload: { ...owner, responseChars: 10, visibleChars: 0, feedbackRoute: "tool_commentary" } }, delivery]).runs[0];
  assert.equal(run.endedAt, "100");
  assert.equal(run.feedback.commentary, 1);
  assert.equal(run.feedback.answers, 0);
  assert.equal(run.capsule.retained, 1);
});

test("provider context audit quantifies serialized prefix retention and loss across append, tool addition, and rewrite", () => {
  const audits = [];
  const toolA = { type: "function", function: { name: "read_file", description: "Read source lines.", parameters: { type: "object", properties: { path: { type: "string" } } } } };
  const toolB = { type: "function", function: { name: "resolve_review_finding", description: "Resolve blocking finding.", parameters: { type: "object", properties: { finding_id: { type: "string" } } } } };
  const send = (messages, tools, attemptId = "prefix-measure") => {
    const input = {
      ...owner, runId: "r-prefix-loss", attemptId, lane: "main",
      log: (event, payload) => { if (event === "runtime_v2_provider_context_audit") audits.push(payload); },
    };
    beginProviderContextAudit(input, {
      system: "Stable system rules",
      messages: messages.map((text) => ({ role: "user", content: text })),
      tools,
    }, "qwen-fixture", "https://fixture.invalid/v1", "openai_chat")(usage, { toolCalls: [] });
  };

  // Step 1: initial baseline
  const bigHistory = ["alpha ".repeat(400), "beta ".repeat(400)];
  send(bigHistory, [toolA]);
  assert.equal(audits[0].prefixLossEstimatedTokens, undefined);

  // Step 2: pure message append retains the entire previous serialized prompt prefix (0 loss).
  send([...bigHistory, "gamma ".repeat(50)], [toolA]);
  assert.equal(audits[1].historyChange, "append");
  assert.equal(audits[1].prefixLossEstimatedTokens, 0);
  assert.equal(audits[1].commonPrefixEstimatedTokens, audits[0].estimatedInputTokens);

  // Step 3: adding a tool invalidates the cached message prefix in OpenAI/Qwen templates, exposing high prefix loss.
  send([...bigHistory, "gamma ".repeat(50)], [toolA, toolB]);
  assert.deepEqual(audits[2].prefixChanges, ["tool_schema"]);
  assert.ok(audits[2].prefixLossEstimatedTokens > audits[2].commonPrefixEstimatedTokens);

  // Step 4: rewriting an earlier message loses only the suffix after the shared message prefix.
  send([bigHistory[0], "rewritten beta"], [toolA, toolB]);
  assert.equal(audits[3].historyChange, "rewrite");
  assert.equal(audits[3].commonMessageCount, 1);
  assert.ok(audits[3].commonPrefixEstimatedTokens > audits[2].commonPrefixEstimatedTokens);
  assert.ok(audits[3].prefixLossEstimatedTokens > 0);
});
