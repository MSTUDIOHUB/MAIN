import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const port = name => load("src/store/runtimeV2/" + name + ".ts");
const { adaptiveReasoningPolicy, deriveRuntimeV2ReasoningOnlyTimeoutMs: timeout } = port("adaptiveReasoning");
const { deriveStreamSettings } = load("src/lib/providerLaneSettings.ts");
const { requestRuntimeV2ProviderOnce } = port("executionProviderRequest");
const { requestRuntimeV2ChildStep } = port("executionSubagentProvider");
const run = { turnId: "turn", runId: "main", sessionKey: "session", sessionEpoch: "e", attemptId: "a", parentRunId: null };
const tools = [{ type: "function", function: { name: "read_file", description: "Read", parameters: { type: "object", properties: {} } } }];
const timedOut = { content: "", reasoningContent: "discarded-private-draft", toolCalls: [], clientStopReason: "reasoning_only_timeout" };
const answer = { content: "Finished", semanticContent: "Finished", toolCalls: [], finishReason: "stop" };
const local = { provider: "OMLX", endpoint: "http://127.0.0.1:8000/v1", model: "fixture",
  toolProtocol: "native", reasoningMode: "on", reasoningEffort: "xhigh" };

test("adaptive reasoning honors capability, explicit off and optional one-level fallback", () => {
  for (const [effort, ms, lower] of [["auto", 60000], ["low", 45000], ["medium", 60000, "low"], ["high", 90000, "medium"], ["xhigh", 150000, "high"]]) {
    const config = { activeProfile: "local", local: { ...local, reasoningEffort: effort } };
    const settings = deriveStreamSettings(config);
    const policy = adaptiveReasoningPolicy(config, settings);
    assert.deepEqual([policy.enabled, policy.manual, policy.retryEffort], [true, true, undefined]);
    assert.equal(timeout({ isLocal: true, effort: policy.effort }), ms);
    assert.equal(adaptiveReasoningPolicy({ ...config, allowReasoningEffortFallback: true }, settings).retryEffort, lower);
    for (const patch of [{ activeProfile: "cloud" }, { adaptiveReasoningRecovery: false }]) {
      assert.equal(adaptiveReasoningPolicy({ ...config, ...patch }, settings).enabled, false);
    }
    for (const patch of [{ reasoningRequest: "off" }, { provider: "Ollama" }, { localReasoningMode: "off" }]) {
      assert.equal(adaptiveReasoningPolicy(config, { ...settings, ...patch }).enabled, false);
    }
  }
  const high = { isLocal: true, effort: "xhigh", estimatedInputTokens: 5000, contextLimit: 10000 };
  assert.equal(timeout(high), 206250);
  assert.equal(timeout({ ...high, activeLaneRequests: 2 }), 309375);
  assert.equal(timeout({ ...high, activeLaneRequests: 8 }), 450000);
  assert.equal(timeout({ ...high, readPressure: { repeated: 2, fresh: 0 } }), 103125);
  assert.equal(timeout({ ...high, remainingDeadlineMs: 90000, reserveRetry: true }), 45000);
  assert.equal(timeout({ ...high, remainingDeadlineMs: 45000 }), 36000);
});

function fixture(t, responses) {
  const calls = [], events = [];
  const config = { activeProfile: "local", local: { ...local } };
  const live = port("executionTypes").createRuntimeV2LiveExecutionState();
  live.messages.push({ role: "user", content: "Inspect the project." });
  const ports = {
    live, get: () => ({ config, agentMessages: [], conversationTurns: [] }),
    context: { turnId: run.turnId, runtimeRunIntent: "execute", runWorkspace: "/fixture", phaseLanguage: "en" },
    nextId: prefix => prefix + "-id", now: Date.now,
    logStoreEvent: (event, data) => events.push({ event, data }),
  };
  const lanes = load("src/lib/modelLaneCoordinator.ts");
  t.mock.method(lanes, "acquireModelLane", async () => ({
    markFirstToken() {}, reportFailure() {}, release() {}, setPressureHandler() {},
  }));
  t.mock.method(lanes, "getModelLaneActiveRequestCount", () => 1);
  t.mock.method(load("src/lib/streaming.ts"), "streamChatCompletion", async (messages, settings, callbacks, signal, surface, maxTokens, options) => {
    signal.throwIfAborted();
    callbacks.onRequestDispatched?.();
    calls.push({ messages, settings, tools: surface, maxTokens, options });
    const response = responses.shift();
    assert.ok(response, "unexpected additional attempt");
    return typeof response === "function" ? response(options) : response;
  });
  const common = { ports, tools, signal: new AbortController().signal };
  const parent = (mode, extra) => requestRuntimeV2ProviderOnce({
    ...common, live, command: { kind: "request_model", phase: "acting", run, idempotencyKey: "command", payload: { mode } },
    textEnvelope: false, toolChoice: null, ...extra,
  });
  const job = { id: "child", run: { ...run, runId: "child", parentRunId: run.runId }, parentRunId: run.runId,
    taskKind: "explore", accessMode: "read", objective: "Inspect", allowedPaths: ["a.ts"], status: "running" };
  const child = (extra) => requestRuntimeV2ChildStep({
    ...common, job,
    messages: live.messages, responseMode: "action_or_final", deadlineAt: Date.now() + 900000, recoveryOccurrence: 0, ...extra,
  });
  return { calls, events, config, parent, child, live, job, ports };
}

for (const mode of ["execute", "validate", "analyze"]) test(mode + " retries xhigh once at the requested strength with no learned downgrade", async t => {
  const f = fixture(t, [timedOut, timedOut, answer]);
  const result = await f.parent(mode);
  assert.equal(result.retry.reason, "reasoning_only_timeout");
  assert.equal(result.diagnostics[0].code, "output_truncated");
  assert.equal(f.calls.length, 2);
  assert.equal(f.live.reasoningObservationScope, undefined);
  await f.parent(mode);
  assert.deepEqual(f.calls.map(c => c.settings.localReasoningEffort), ["xhigh", "xhigh", "xhigh"]);
  assert.deepEqual(f.calls.map(c => c.options.reasoningOnlyTimeoutMs), [120000, 30000, 120000]);
  assert.equal(f.calls[1].options.resolveReasoningOnlyTimeoutMs(), 30000);
  assert.deepEqual(f.calls[0].tools, f.calls[1].tools);
  assert.equal(f.calls[0].options.toolChoice, f.calls[1].options.toolChoice);
  assert.equal(f.calls[0].maxTokens, f.calls[1].maxTokens);
  const prepared = f.events.find(e => e.event === "runtime_v2_context_prepared").data;
  assert.deepEqual([prepared.reasoningRequest, prepared.localReasoningMode, prepared.localReasoningEffort],
    ["auto", "on", "xhigh"]);
  assert.match(JSON.stringify(f.calls[1].messages), /reasoning_only_timeout/);
  assert.doesNotMatch(JSON.stringify([f.events, f.calls[1].messages]), /discarded-private-draft/);
});

test("the retry shares the remaining request deadline and a canceled attempt never retries", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const controller = new AbortController();
  const f = fixture(t, [() => { t.mock.timers.tick(50000); return timedOut; }, answer,
    () => { controller.abort(); return timedOut; }]);
  await f.parent("execute", { timeoutMs: 100000 });
  assert.deepEqual(f.calls.map(c => c.options.reasoningOnlyTimeoutMs), [50000, 30000]);
  assert.equal(f.calls[1].options.timeoutMs, 50000);
  await assert.rejects(f.parent("execute", { signal: controller.signal }), { name: "AbortError" });
  assert.equal(f.calls.length, 3);
});

test("opt-in reduces only this timeout retry and does not rewrite reasoning, history or subsequent requests", async t => {
  const f = fixture(t, [timedOut, answer, { ...timedOut, clientStopReason: "reasoning_char_limit" }, answer, answer]);
  f.config.allowReasoningEffortFallback = true;
  await f.parent("execute");
  await f.parent("execute");
  f.config.adaptiveReasoningRecovery = false;
  await f.parent("execute");
  assert.deepEqual(f.calls.map(c => c.settings.localReasoningEffort), ["xhigh", "high", "xhigh", "xhigh", "xhigh"]);
  assert.deepEqual(f.calls.map(c => c.options.reasoningOnlyTimeoutMs), [120000, 30000, 120000, 30000, undefined]);
  assert.ok(f.calls.every(c => c.settings.localReasoningMode === "on" && c.settings.reasoningRequest === "auto"));
  assert.equal(f.config.local.reasoningEffort, "xhigh");
});

for (const allow of [false, true]) test("a child keeps its deadline and transport during a bounded xhigh retry, fallback = " + allow, async t => {
  const f = fixture(t, [timedOut, timedOut, answer]);
  f.config.allowReasoningEffortFallback = allow;
  const first = await f.child();
  assert.equal(first.outputRecoveryMode, allow ? "lower_reasoning_effort" : "bounded_feedback");
  const second = await f.child({ retryWithoutReasoning: first.retryWithoutReasoning,
    outputRecoveryMode: first.outputRecoveryMode, reasoningRecoveryLimitMs: first.reasoningRecoveryLimitMs });
  assert.equal(second.retryWithoutReasoning, undefined);
  await f.child({ deadlineAt: Date.now() + 100000 });
  assert.deepEqual(f.calls.map(c => c.settings.localReasoningEffort), ["xhigh", allow ? "high" : "xhigh", "xhigh"]);
  assert.ok(f.calls.every(c => c.settings.reasoningRequest === "auto"));
  assert.equal(f.calls[0].options.reasoningOnlyTimeoutMs, 180000);
  assert.equal(f.calls[1].options.reasoningOnlyTimeoutMs, 45000);
  assert.ok(f.calls[2].options.reasoningOnlyTimeoutMs > 0 && f.calls[2].options.reasoningOnlyTimeoutMs <= 50000);
  assert.deepEqual(f.calls[0].tools, f.calls[1].tools);
});

test("a blocked child action retains its negotiation but cannot prolong the one-step effort reduction", async t => {
  const f = fixture(t, [timedOut, { content: "", finishReason: "tool_calls",
    toolCalls: [{ id: "r", name: "read_file", arguments: { path: "blocked.ts" } }] }, timedOut]);
  f.config.allowReasoningEffortFallback = true;
  const controller = new AbortController();
  t.after(() => controller.abort());
  t.mock.method(port("executionSubagentAuthorization"), "childToolAllowed", async () => false);
  const result = await port("executionSubagentRunner").startRuntimeV2Child(f.ports, f.job, controller.signal);
  assert.deepEqual(f.calls.map(c => c.settings.localReasoningEffort), ["xhigh", "high", "xhigh"]);
  assert.deepEqual(f.calls.map(c => c.options.reasoningOnlyTimeoutMs), [180000, 45000, 180000]);
  assert.equal(f.events.filter(e => e.event === "runtime_v2_subagent_reasoning_retry").length, 1);
  assert.equal(result.reasonCode, "reasoning_timeout");
});

test("a child carries only the unused part of its original private budget through reacquisition", async t => {
  const f = fixture(t, [
    options => { options.onReasoningOnlyElapsedMs(214000); return timedOut; },
    timedOut,
  ]);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const result = await port("executionSubagentRunner").startRuntimeV2Child(f.ports, f.job, controller.signal);
  assert.equal(result.reasonCode, "reasoning_timeout");
  assert.deepEqual(f.calls.map(c => c.options.reasoningOnlyTimeoutMs), [180000, 11000]);
  assert.ok(f.calls.every(c => c.settings.localReasoningEffort === "xhigh"));
});

test("the retry cannot claim more time when the active lane grows or effort changes", () => {
  const {createReasoningOnlyBudget} = port("adaptiveReasoning");
  let activeLaneRequests = 1;
  const base = () => ({isLocal:true, effort:"xhigh", activeLaneRequests, reserveRetry:true});
  const initial = createReasoningOnlyBudget(base);
  assert.equal(initial.options.reasoningOnlyTimeoutMs, 120000);
  activeLaneRequests = 2;
  assert.equal(initial.options.resolveReasoningOnlyTimeoutMs(), 180000);
  initial.options.onReasoningOnlyElapsedMs(200000);
  const retry = createReasoningOnlyBudget(
    () => ({...base(), reserveRetry:false, effort:"high"}), initial.recoveryMs(),
  );
  activeLaneRequests = 6;
  assert.equal(retry.options.resolveReasoningOnlyTimeoutMs(), 25000);
});
