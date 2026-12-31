import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const port = name => load("src/store/runtime/" + name + ".ts");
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

test("adaptive reasoning honors capability, explicit off and default one-level fallback", () => {
  for (const [effort, ms, lower] of [["auto", 60000], ["low", 45000], ["medium", 60000, "low"], ["high", 90000, "medium"], ["xhigh", 150000, "high"]]) {
    const config = { activeProfile: "local", local: { ...local, reasoningEffort: effort } };
    const settings = deriveStreamSettings(config);
    const policy = adaptiveReasoningPolicy(config, settings);
    assert.deepEqual([policy.enabled, policy.manual, policy.retryEffort], [true, true, lower]);
    assert.equal(timeout({ isLocal: true, effort: policy.effort }), ms);
    assert.equal(adaptiveReasoningPolicy({ ...config, allowReasoningEffortFallback: false }, settings).retryEffort, undefined);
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

for (const mode of ["execute", "validate", "analyze"]) test(mode + " retries xhigh once at the requested strength when fallback is disabled", async t => {
  const f = fixture(t, [timedOut, timedOut, answer]);
  f.config.allowReasoningEffortFallback = false;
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
  f.config.allowReasoningEffortFallback = false;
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

test("output-budget and decode-throughput scaling adapts local reasoning allowance without shrinking tight budgets", () => {
  const baseline = timeout({ isLocal: true, effort: "auto", estimatedInputTokens: 80_000, contextLimit: 131_072 });
  assert.equal(
    timeout({ isLocal: true, effort: "auto", estimatedInputTokens: 80_000, contextLimit: 131_072, outputBudgetTokens: 8_192 }),
    baseline,
    "budgets <= 8192 preserve existing timeout policy",
  );
  // Before any throughput sample, larger authorized output budgets scale smoothly above the 90s ceiling.
  const coldScaled = timeout({
    isLocal: true, effort: "auto", estimatedInputTokens: 80_000, contextLimit: 131_072, outputBudgetTokens: 21_299,
  });
  assert.ok(coldScaled > 150_000 && coldScaled <= 300_000, `expected scaled cold allowance, got ${coldScaled}`);
  // With measured 65 tok/s local decode, ~16k private token budget gets ~246s.
  const measured = timeout({
    isLocal: true, effort: "auto", estimatedInputTokens: 80_000, contextLimit: 131_072,
    outputBudgetTokens: 21_299, observedDecodeTokensPerSec: 65,
  });
  assert.ok(measured >= 230_000 && measured <= 260_000, `expected throughput-derived timeout, got ${measured}`);
  // Very slow hardware stays capped at half the stall window (300s), while fast hardware keeps baseline floor.
  assert.equal(
    timeout({ isLocal: true, effort: "auto", outputBudgetTokens: 21_299, observedDecodeTokensPerSec: 10 }),
    300_000,
  );
  assert.equal(
    timeout({
      isLocal: true, effort: "auto", estimatedInputTokens: 80_000, contextLimit: 131_072,
      outputBudgetTokens: 21_299, observedDecodeTokensPerSec: 500,
    }),
    baseline,
  );
  // Repeated-read pressure and delivery window limits still constrain the adaptive timeout.
  assert.ok(
    timeout({
      isLocal: true, effort: "auto", outputBudgetTokens: 21_299, observedDecodeTokensPerSec: 65,
      readPressure: { repeated: 3, fresh: 1 },
    }) < baseline,
  );
  assert.equal(
    timeout({
      isLocal: true, effort: "auto", outputBudgetTokens: 21_299, observedDecodeTokensPerSec: 65,
      deliveryModelMs: 500_000,
    }),
    100_000,
  );
});

test("validate with mutation tools preserves reasoning and KV prefix on timeout while measuring local decode speed", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const rt = load("src/lib/runtime/index.ts");
  let state = null;
  const append = (type, fields = {}) => {
    const sequence = state?.nextSequence ?? 0;
    state = rt.transition(state, {
      schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, type, sequence, run,
      eventId: "e-" + sequence, at: 1_000 + sequence, ...fields,
    });
  };
  const turn = { turnId: run.turnId, sessionKey: run.sessionKey, sessionEpoch: run.sessionEpoch, workspaceKey: "/fixture", clientSubmissionId: "sub" };
  append("turn.admitted", {
    turn, strategy: "execute", objective: "Fix helpers", constraints: [], acceptanceCriteria: [],
    completionRequirement: { kind: "workspace_change" },
  });
  append("run.started", { phase: "acting" });
  const addMutation = (id, ch) => {
    append("command.scheduled", { command: { kind: "execute_tool", idempotencyKey: id, phase: state.phase, run,
      payload: { toolName: "replace_in_file", toolCallId: id, arguments: { path: "a.ts" } } } });
    append("tool.completed", { idempotencyKey: id, status: "succeeded", effectKind: "workspace_change",
      evidence: [{ id, kind: "mutation", target: "a.ts", version: "sha256-" + ch.repeat(64) }] });
  };
  addMutation("m1", "1");
  append("phase.changed", { phase: "validating", reason: "mutation_committed" });

  const mutationTools = [
    ...tools,
    { type: "function", function: { name: "replace_in_file", description: "Edit", parameters: { type: "object", properties: {} } } },
  ];
  const f = fixture(t, [
    () => {
      t.mock.timers.tick(1_500);
      return { ...timedOut, usage: { outputTokens: 90 }, streamDiagnostics: { reasoningChars: 360 } };
    },
    () => {
      t.mock.timers.tick(1_000);
      return { ...answer, usage: { outputTokens: 80 } };
    },
    () => {
      t.mock.timers.tick(1_000);
      return { content: "", reasoningContent: "loop", toolCalls: [], clientStopReason: "reasoning_repetition", reasoningRepetition: "within_request" };
    },
    answer,
  ]);
  f.config.local = { ...local, reasoningMode: "auto", reasoningEffort: "auto" };
  f.ports.get = () => ({
    config: f.config, agentMessages: [], conversationTurns: [],
    runtimeV2Checkpoints: { [run.turnId]: rt.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt }) },
  });
  f.ports.context.runtimeContextBudget = { contextLimit: 131_072, inputBudget: 109_000, outputBudget: 21_299 };

  await requestRuntimeV2ProviderOnce({
    ports: f.ports, live: f.live, tools: mutationTools, textEnvelope: false, toolChoice: null,
    signal: new AbortController().signal,
    command: { kind: "request_model", phase: "validating", run, idempotencyKey: "cmd-1", payload: { mode: "validate" } },
  });
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls.map(c => c.settings.reasoningRequest), ["auto", "auto"], "timeout in validate+mutation must keep thinking enabled");
  assert.ok(f.calls[0].options.reasoningOnlyTimeoutMs > 100_000, "initial pass scales with output budget and reserves retry share");
  assert.ok(f.calls[1].options.reasoningOnlyTimeoutMs > 0 && f.calls[1].options.reasoningOnlyTimeoutMs < f.calls[0].options.reasoningOnlyTimeoutMs);
  assert.match(JSON.stringify(f.calls[1].messages), /Keep your next thought brief/);
  assert.ok(f.live.observedLocalDecodeTokensPerSec > 50 && f.live.observedLocalDecodeTokensPerSec < 90);

  // Advance the mutation boundary so repetition recovery has a fresh allowance, and verify repetition still toggles off.
  addMutation("m2", "2");
  await requestRuntimeV2ProviderOnce({
    ports: f.ports, live: f.live, tools: mutationTools, textEnvelope: false, toolChoice: null,
    signal: new AbortController().signal,
    command: { kind: "request_model", phase: "validating", run, idempotencyKey: "cmd-2", payload: { mode: "validate" } },
  });
  assert.equal(f.calls.length, 4);
  assert.equal(f.calls[2].settings.reasoningRequest, "auto");
  assert.equal(f.calls[3].settings.reasoningRequest, "off");
});

test("truncationRecoveryOccurrence progressively tightens timeout, steps effort down on cross-attempt recovery, and restores xhigh", async t => {
  const full = timeout({ isLocal: true, effort: "xhigh", outputBudgetTokens: 24_576 });
  assert.equal(timeout({ isLocal: true, effort: "xhigh", outputBudgetTokens: 24_576, truncationRecoveryOccurrence: 0 }), full);
  const first = timeout({ isLocal: true, effort: "xhigh", outputBudgetTokens: 24_576, truncationRecoveryOccurrence: 1 });
  const second = timeout({ isLocal: true, effort: "xhigh", outputBudgetTokens: 24_576, truncationRecoveryOccurrence: 2 });
  assert.ok(first > 0 && first <= 90_000, `expected first recovery <= 90000, got ${first}`);
  assert.ok(second > 0 && second <= 45_000, `expected second recovery <= 45000, got ${second}`);

  const f = fixture(t, [timedOut, answer, answer]);
  f.config.allowReasoningEffortFallback = false;
  await f.parent("execute", {
    command: {
      kind: "request_model", phase: "observing", run, idempotencyKey: "cmd-recover",
      payload: { mode: "execute", recoveryPressure: { schemaVersion: "runtime-v2-provider-recovery.v1", reason: "output_truncated", occurrence: 1, stage: "reconsider" } },
    },
  });
  await f.parent("execute");
  assert.deepEqual(f.calls.map(c => c.settings.localReasoningEffort), ["high", "medium", "xhigh"]);
  assert.ok(f.calls[0].options.reasoningOnlyTimeoutMs <= 90_000);
  assert.equal(f.calls[2].options.reasoningOnlyTimeoutMs, 120_000);
  assert.equal(f.config.local.reasoningEffort, "xhigh");
});

test("executionProviderPort preserves brief-thought guidance after reasoning_only_timeout truncation", async t => {
  const f = fixture(t, [timedOut, timedOut, timedOut]);
  const rt = load("src/lib/runtime/index.ts");
  let state = null;
  const append = (type, fields = {}) => {
    const sequence = state?.nextSequence ?? 0;
    state = rt.transition(state, {
      schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, type, sequence, run,
      eventId: "e-" + sequence, at: 1_000 + sequence, ...fields,
    });
  };
  const turn = { turnId: run.turnId, sessionKey: run.sessionKey, sessionEpoch: run.sessionEpoch, workspaceKey: "/fixture", clientSubmissionId: "sub" };
  append("turn.admitted", {
    turn, strategy: "execute", objective: "Run check", constraints: [], acceptanceCriteria: [],
    completionRequirement: { kind: "requested_operation", channel: "artifact" },
  });
  append("run.started", { phase: "observing" });
  f.ports.get = () => ({
    config: f.config, agentMessages: [], conversationTurns: [],
    runtimeV2Checkpoints: { [run.turnId]: rt.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt }) },
  });
  const provider = port("executionProviderPort").createRuntimeV2ProviderPort(f.ports);
  const command = { kind: "request_model", phase: "observing", run, idempotencyKey: "cmd-port-timeout", payload: { mode: "execute" } };
  await assert.rejects(
    provider.request({ command, signal: new AbortController().signal }),
    error => error.code === "output_truncated",
  );
  const lastMessage = f.live.messages[f.live.messages.length - 1];
  assert.equal(lastMessage?.role, "system");
  assert.match(String(lastMessage?.content || ""), /output_truncated/);
  assert.match(String(lastMessage?.content || ""), /Keep your next thought brief and submit one focused, minimal tool call/);
});

test("resolveLocalThinkingBudgetTokens scales with effort, decode speed, timeout, and compact retry caps", () => {
  const { resolveLocalThinkingBudgetTokens, LOCAL_REASONING_TOKEN_BUDGETS, stepUpLocalReasoningEffort } = port("adaptiveReasoning");
  assert.equal(stepUpLocalReasoningEffort("low", "xhigh"), "medium");
  assert.equal(stepUpLocalReasoningEffort("high", "xhigh"), "xhigh");
  assert.equal(stepUpLocalReasoningEffort("xhigh", "high"), "high");

  assert.equal(
    resolveLocalThinkingBudgetTokens({ effort: "xhigh", maxOutputTokens: 32_768 }),
    LOCAL_REASONING_TOKEN_BUDGETS.xhigh,
  );
  assert.equal(
    resolveLocalThinkingBudgetTokens({ effort: "xhigh", maxOutputTokens: 16_384, timeoutMs: 240_000, observedDecodeTokensPerSec: 50 }),
    Math.floor(50 * 240 * 0.72),
  );
  assert.equal(
    resolveLocalThinkingBudgetTokens({ effort: "high", maxOutputTokens: 16_384, timeoutMs: 60_000, observedDecodeTokensPerSec: 50, isRetry: true }),
    2_048,
  );
  assert.equal(
    resolveLocalThinkingBudgetTokens({ effort: "high", maxOutputTokens: 16_384, timeoutMs: 60_000, observedDecodeTokensPerSec: 25, isRetry: true, truncationRecoveryOccurrence: 1 }),
    Math.floor(25 * 60 * 0.72),
  );
});

test("Tier 2 no-thinking fallback recovers after Tier 1 timeout without persisting off, and Run memory steps down after 2 timeouts", async t => {
  const f = fixture(t, [timedOut, timedOut, answer, answer]);
  f.config.allowReasoningEffortFallback = true;
  const recovered = await f.parent("execute");
  assert.equal(recovered.diagnostics.length, 0);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.calls.slice(0, 3).map(c => c.settings.reasoningRequest), ["auto", "auto", "off"]);
  assert.deepEqual(f.calls.slice(0, 3).map(c => c.settings.localReasoningEffort), ["xhigh", "high", undefined]);
  assert.ok(f.calls[0].settings.thinkingBudgetTokens > 0);
  assert.ok(f.calls[1].settings.thinkingBudgetTokens > 0 && f.calls[1].settings.thinkingBudgetTokens <= 2_048);
  assert.equal(f.calls[2].settings.thinkingBudgetTokens, undefined);
  assert.ok(f.events.some(e => e.event === "runtime_v2_provider_reasoning_truncated" && e.data.recovery === "tier2_reasoning_off_fallback"));

  // Next request still uses user's thinking mode (Tier 2 is one-shot only).
  await f.parent("execute");
  assert.equal(f.calls[3].settings.reasoningRequest, "auto");
  assert.equal(f.calls[3].settings.localReasoningEffort, "xhigh");

  // Run-scoped adaptive effort memory: 1 timeout keeps xhigh, 2nd timeout steps down to high, 3 clean steps restore xhigh.
  const m = fixture(t, [timedOut, answer, timedOut, answer, answer, answer, answer, answer]);
  m.config.allowReasoningEffortFallback = true;
  await m.parent("execute"); // timeout #1 -> retry high -> answer (count = 1)
  await m.parent("execute"); // starts xhigh -> timeout #2 -> retry high -> answer (count = 2 -> adaptive = high)
  await m.parent("execute"); // clean #1 at high
  await m.parent("execute"); // clean #2 at high
  await m.parent("execute"); // clean #3 at high -> restores xhigh
  await m.parent("execute"); // starts xhigh again
  assert.deepEqual(m.calls.map(c => c.settings.localReasoningEffort), [
    "xhigh", "high",
    "xhigh", "high",
    "high", "high", "high",
    "xhigh",
  ]);
});

test("resolveLocalThinkingBudgetTokens scales finishable budget down under lane concurrency", () => {
  const { resolveLocalThinkingBudgetTokens } = port("adaptiveReasoning");
  const single = resolveLocalThinkingBudgetTokens({
    effort: "xhigh", maxOutputTokens: 32_768, timeoutMs: 120_000, observedDecodeTokensPerSec: 60,
  });
  const explicitOne = resolveLocalThinkingBudgetTokens({
    effort: "xhigh", maxOutputTokens: 32_768, timeoutMs: 120_000, observedDecodeTokensPerSec: 60,
    activeLaneRequests: 1,
  });
  const concurrentTwo = resolveLocalThinkingBudgetTokens({
    effort: "xhigh", maxOutputTokens: 32_768, timeoutMs: 120_000, observedDecodeTokensPerSec: 60,
    activeLaneRequests: 2,
  });
  assert.equal(explicitOne, single);
  assert.equal(single, Math.floor(60 * 120 * 0.72));
  assert.equal(concurrentTwo, Math.floor(30 * 120 * 0.72));
});

test("subagent on oMLX sends thinkingBudgetTokens, inherits adaptive effort, and protects lower-effort retry floor", async t => {
  const f = fixture(t, [timedOut, timedOut, answer]);
  f.config.allowReasoningEffortFallback = true;
  f.live.adaptiveLocalReasoningEffort = "high";
  const first = await f.child();
  assert.equal(first.outputRecoveryMode, "lower_reasoning_effort");
  assert.equal(f.calls[0].settings.localReasoningEffort, "high");
  assert.ok(f.calls[0].settings.thinkingBudgetTokens > 0);
  // Starved residual budget (8,747 ms) lifts to 20,000 ms floor under lower_reasoning_effort.
  const second = await f.child({
    retryWithoutReasoning: first.retryWithoutReasoning,
    outputRecoveryMode: first.outputRecoveryMode,
    reasoningRecoveryLimitMs: 8_747,
  });
  assert.equal(f.calls[1].settings.localReasoningEffort, "medium");
  assert.ok(f.calls[1].settings.thinkingBudgetTokens > 0 && f.calls[1].settings.thinkingBudgetTokens <= 2_048);
  assert.equal(f.calls[1].options.reasoningOnlyTimeoutMs, 20_000);
  assert.ok(second.tier2ReasoningOffFallback, "double timeout at lower effort should expose Tier 2 fallback");

  // With allowReasoningEffortFallback = false, the existing tight residual budget stays untouched (11,000 ms).
  const fNoFallback = fixture(t, [timedOut, timedOut]);
  fNoFallback.config.allowReasoningEffortFallback = false;
  const firstNoFallback = await fNoFallback.child();
  await fNoFallback.child({
    retryWithoutReasoning: firstNoFallback.retryWithoutReasoning,
    outputRecoveryMode: firstNoFallback.outputRecoveryMode,
    reasoningRecoveryLimitMs: 11_000,
  });
  assert.equal(fNoFallback.calls[1].options.reasoningOnlyTimeoutMs, 11_000);
  assert.equal(fNoFallback.calls[1].settings.localReasoningEffort, "xhigh");
});

test("startRuntimeV2Child uses one-shot Tier 2 reasoning-off fallback and restores auto on the next step", async t => {
  const readCall = {
    content: "", finishReason: "tool_calls",
    toolCalls: [{ id: "read-1", name: "read_file", arguments: { path: "a.ts" } }],
  };
  const citedAnswer = () => {
    const evId = f.calls[3]?.messages.map(m => String(m.content || "")).join("\n").match(/child:[^\s,]+:E1/)?.[0] ?? "";
    const text = `Confirmed ok in a.ts (${evId}).`;
    return { content: text, semanticContent: text, toolCalls: [], finishReason: "stop" };
  };
  const f = fixture(t, [timedOut, timedOut, readCall, citedAnswer]);
  f.config.allowReasoningEffortFallback = true;
  const controller = new AbortController();
  t.after(() => controller.abort());
  t.mock.method(port("executionSubagentAuthorization"), "childToolAllowed", async () => true);
  t.mock.method(load("src/lib/toolExecutor.ts"), "executeTool", async () =>
    "FILE: a.ts\nCONTENT_VERSION: sha256-" + "a".repeat(64) + "\n1: export const ok = true;\n",
  );
  const result = await port("executionSubagentRunner").startRuntimeV2Child(f.ports, f.job, controller.signal);
  assert.equal(result.status, "completed");
  assert.equal(f.calls.length, 4);
  assert.deepEqual(f.calls.map(c => c.settings.reasoningRequest), ["auto", "auto", "off", "auto"]);
  assert.deepEqual(f.calls.map(c => c.settings.localReasoningEffort), ["xhigh", "high", undefined, "xhigh"]);
  assert.ok(f.calls[0].settings.thinkingBudgetTokens > 0);
  assert.ok(f.calls[1].settings.thinkingBudgetTokens > 0 && f.calls[1].settings.thinkingBudgetTokens <= 2_048);
  assert.equal(f.calls[2].settings.thinkingBudgetTokens, undefined);
  assert.ok(f.calls[3].settings.thinkingBudgetTokens > 0);
  const retries = f.events.filter(e => e.event === "runtime_v2_subagent_reasoning_retry");
  assert.deepEqual(retries.map(e => e.data.recoveryMode), ["lower_reasoning_effort", "tier2_reasoning_off_fallback"]);
});

test("partial length truncation drops replay, emits feedback on next call, steps down effort, and wires bounded buffered timeouts", async t => {
  const { normalizeRuntimeV2ExecutionResponse, buildRuntimeV2TruncationRecoveryFeedback } = port("executionProviderRequestPolicy");
  const normalized = normalizeRuntimeV2ExecutionResponse(
    {
      content: "",
      toolCalls: [{ index: 0, id: "t1", name: "update_tasks", arguments: "{}" }],
      finishReason: "length",
      providerAssistantReplay: { role: "assistant", content: "", tool_calls: [] },
    },
    "",
    "",
    1,
  );
  assert.equal(normalized.providerAssistantReplay, undefined);
  assert.match(
    buildRuntimeV2TruncationRecoveryFeedback({
      recoveryRequiresAction: true,
      toolsClosed: false,
      bufferedToolSilenceTimeout: true,
    }),
    /CLIENT_BUFFERED_TOOL_TIMEOUT/,
  );

  const partialLength = {
    content: "",
    reasoningContent: "r".repeat(25_000),
    finishReason: "length",
    toolCalls: [{ index: 0, id: "tc-1", name: "update_tasks", arguments: "{}" }],
    usage: { inputTokens: 17_470, outputTokens: 32_768, totalTokens: 50_238 },
  };
  const f = fixture(t, [partialLength, partialLength, answer, answer]);
  f.config.allowReasoningEffortFallback = true;

  // Call #1 hits finish_reason=length with a partial tool call.
  await f.parent("execute");
  assert.ok(f.calls[0].options.bufferedToolTimeoutMs > 0 && f.calls[0].options.bufferedToolTimeoutMs < 600_000);
  assert.ok(f.calls[0].options.bufferedToolSilenceTimeoutMs >= 45_000 && f.calls[0].options.bufferedToolSilenceTimeoutMs <= 150_000);
  const prepared0 = f.events.find(e => e.event === "runtime_v2_context_prepared").data;
  assert.ok(prepared0.thinkingBudgetTokens > 0);
  // Pre-acquire telemetry reflects queued contention (+1), while the dispatched call uses post-acquire lane count.
  assert.equal(prepared0.bufferedToolTimeoutMs, prepared0.reasoningOnlyTimeoutMs + prepared0.bufferedToolSilenceTimeoutMs);
  assert.equal(f.calls[0].options.bufferedToolTimeoutMs, f.calls[0].options.reasoningOnlyTimeoutMs + f.calls[0].options.bufferedToolSilenceTimeoutMs);
  assert.ok(prepared0.bufferedToolTimeoutMs >= f.calls[0].options.bufferedToolTimeoutMs);
  assert.equal(f.live.runReasoningCleanStreak, 0);
  assert.equal(f.live.runLengthTruncationCount, 1);

  // Call #2 receives the finish_reason=length warning in its tail instruction, then hits #2 -> steps down to high.
  await f.parent("execute");
  assert.match(JSON.stringify(f.calls[1].messages), /finish_reason=length, 32768 output tokens/);
  assert.equal(f.live.runReasoningCleanStreak, 0);
  assert.equal(f.live.runLengthTruncationCount, 0);
  assert.equal(f.live.adaptiveLocalReasoningEffort, "high");

  // Call #3 starts at stepped-down high effort and receives the warning from Call #2.
  await f.parent("execute");
  assert.equal(f.calls[2].settings.localReasoningEffort, "high");
  assert.match(JSON.stringify(f.calls[2].messages), /finish_reason=length, 32768 output tokens/);

  // Call #4 no longer carries the stale finish_reason=length warning after Call #3 succeeded cleanly.
  await f.parent("execute");
  assert.doesNotMatch(JSON.stringify(f.calls[3].messages), /finish_reason=length/);
  assert.equal(f.live.runReasoningCleanStreak, 2);
});
