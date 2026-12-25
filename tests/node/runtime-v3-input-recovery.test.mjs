import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { explicitProviderInputOverflow, classifyProviderRequestFailure, createProviderHttpError } =
  load("src/lib/providerRequestFailure.ts");
const { isRuntimeContextBudgetExceededError } = load("src/lib/runtimeContextBudgetError.ts");
const { requestRuntimeV2ProviderOnce } = load("src/store/runtimeV2/executionProviderRequest.ts");
const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
const streaming = load("src/lib/streaming.ts");
const facts = load("src/store/runtimeV2/executionProviderEffectFacts.ts");
const { formatReadFileWindowForModel } = load("src/lib/readFileWindow.ts");
const { sha256Hex } = load("src/lib/sha256.ts");
const denied = (message = "Prompt too long: 32,015 tokens exceeds max context window of 16,384 tokens", code = 400) =>
  createProviderHttpError(code, "rejected", message, "4");

test("only an explicit input rejection qualifies, and a transient status takes precedence", () => {
  for (const message of [
    'HTTP 400: {"error":{"code":"context_length_exceeded"}}',
    "HTTP 422: Input is too long", "HTTP 413: Prompt too long",
    "HTTP 400: This model's maximum context length is 8192 tokens. However, you requested 21000 tokens.",
    "HTTP 400: The number of tokens to keep from the initial prompt is greater than the context length.",
    "CONTEXT_LENGTH_EXCEEDED: input too long",
  ]) assert.ok(explicitProviderInputOverflow(new Error(message)), message);
  for (const message of [
    "token limit", "Token limit exceeded", "prefill memory guard", "maximum context length is 3000 tokens",
    "max_tokens must be smaller than 500", "output token limit exceeded", "empty completion",
    "request body too large", "context window available", "input token usage: 500",
  ]) {
    assert.equal(explicitProviderInputOverflow(denied(message)), null, message);
    assert.equal(classifyProviderRequestFailure(denied(message)).kind, "rejected");
  }
  for (const status of [408, 429, 502, 503]) {
    const error = denied("context_length_exceeded", status);
    assert.equal(explicitProviderInputOverflow(error), null);
    assert.equal(classifyProviderRequestFailure(error).kind, "transient");
    assert.equal(classifyProviderRequestFailure(error).retryAfterMs, 4000);
  }
  assert.equal(explicitProviderInputOverflow(new Error("failed to fetch: prompt too long")), null);
});

function exchange(id, name, args, content) {
  return [{ role: "assistant", content: "", tool_calls: [{ id, type: "function",
    function: { name, arguments: JSON.stringify(args) } }] }, { role: "tool", content, tool_call_id: id }];
}

function fixture(t, options = {}) {
  const live = createRuntimeV2LiveExecutionState();
  const file = "src/old.ts";
  const source = "const old = 1;\n".repeat(2000);
  const fixed = facts.deriveRuntimeV2ProviderEffectFacts(null);
  fixed.failedValidationToolCallIds.add("validation");
  fixed.sourceReadVersionsByToolCallId.set("source", { target: file, version: "sha256-" + sha256Hex(source) });
  t.mock.method(facts, "deriveRuntimeV2ProviderEffectFacts", () => fixed);
  live.messages = [
    { role: "system", content: "[MAIN RUNTIME V2] Keep work in this workspace." },
    { role: "user", runtimeTurnId: "t1", content: "Fix the importer and keep the contract." },
    ...(options.small ? [] : [
      ...exchange("source", "read_file", { path: file }, formatReadFileWindowForModel(file, source, { max_chars: 64000 })),
      ...exchange("old", "run_command", { command: "example --version" }, "exitCode: 0\n" + "irrelevant detail\n".repeat(1800)),
    ]),
    ...exchange("validation", "run_command", { command: "npm test" }, "exitCode: 2\nsrc/import.ts:45: error missing type"),
    { role: "user", runtimeGuidanceId: "g1", content: "Keep the CSV source field." },
  ];
  const original = structuredClone(live.messages);
  const config = { activeProfile: options.cloud ? "cloud" : "local",
    cloudServers: [], cloud: { model: "offline", endpoint: "https://offline.invalid/v1", protocol: "openai", apiFormat: "chat_completions", toolProtocol: "native" },
    local: { provider: "omlx", endpoint: "http://127.0.0.1:11434/v1", model: "offline", toolProtocol: "native", contextLimit: 122880 } };
  const events = [], sent = [], abort = new AbortController();
  const ports = { live, get: () => ({ config, agentMessages: [], conversationTurns: [] }),
    context: { turnId: "t1", runWorkspace: "/fixture", phaseLanguage: "en",
      runtimeContextBudget: options.cloud ? null : { contextLimit: 122880, outputBudget: 12288, inputBudget: 110592, readWindowChars: 64000 } },
    logStoreEvent: (name, data) => events.push({ name, data }) };
  const command = { kind: "request_model", phase: "acting", run: { turnId: "t1", runId: "r1" },
    idempotencyKey: "request-1", payload: { mode: options.mode || "execute" } };
  const tools = ["run_command", "read_file"].map(name => ({ type: "function", function: { name, description: name,
    parameters: { type: "object", properties: {} } } }));
  t.mock.method(streaming, "streamChatCompletion", async (messages, settings, callbacks, signal, surface, limit, transport) => {
    sent.push({ messages, model: settings.model, tools: surface, limit, transport, coverage: live.latestProviderRequestSourceCoverage });
    assert.equal(transport.contextOwnership, "caller");
    assert.equal(signal, abort.signal);
    if (sent.length === 1) {
      if (options.cancel) abort.abort(new Error("stop now"));
      if (options.partial) callbacks.onLifecycle({ phase: "first_chunk", elapsedMs: 4 });
      if (options.modelChange) config.local.model = "switched";
      throw options.error || denied();
    }
    if (options.rejectAgain) throw denied();
    return { content: "Answer", semanticContent: "Answer", visibleText: "Answer", toolCalls: [], reasoningContent: "",
      finishReason: "stop", usage: null, diagnostics: [] };
  });
  const request = () => requestRuntimeV2ProviderOnce({ ports, live, command, tools, textEnvelope: false,
    allowInputRebuild: !options.afterFallback, signal: abort.signal, toolChoice: null });
  return { request, sent, events, live, original, ports };
}

for (const cloud of [false, true]) test((cloud ? "offline cloud" : "local") + " rebuilds once and renews only retained source coverage", async t => {
  const f = fixture(t, { cloud });
  await f.request();
  assert.equal(f.sent.length, 2);
  const [before, after] = f.sent;
  assert.ok(JSON.stringify(before.messages).length > JSON.stringify(after.messages).length);
  assert.deepEqual(before.tools, after.tools);
  if (cloud) {
    assert.ok(after.limit > 0 && after.limit <= before.limit && after.limit < 16384);
  } else {
    assert.equal(before.limit, after.limit);
  }
  assert.ok(after.messages.some(message => message.runtimeGuidanceId === "g1"));
  assert.ok(after.messages.some(message => message.runtimeTurnId === "t1"));
  assert.ok(after.messages.some(message => message.tool_call_id === "validation" && message.content.includes("missing type")));
  assert.ok(!after.messages.some(message => message.tool_call_id === "old"));
  const calls = after.messages.flatMap(message => message.tool_calls?.map(call => call.id) ?? []);
  assert.deepEqual(calls, after.messages.filter(message => message.role === "tool").map(message => message.tool_call_id));
  assert.equal(before.coverage.length, 1);
  const source = after.messages.find(message => message.tool_call_id === "source");
  if (!cloud) assert.equal(source, undefined, "the local output reservation leaves no room for the old read");
  assert.equal(after.coverage.length, source ? 1 : 0);
  if (source) {
    assert.equal(after.coverage[0].target, "src/old.ts");
    assert.ok(source.content.includes(after.coverage[0].windows[0].content));
  }
  assert.deepEqual(f.live.messages, f.original);
  assert.equal(f.events.filter(event => event.name === "runtime_v2_provider_input_rebuilt").length, 1);
  assert.equal(f.live.parentDecisionBudget.contextLimit, 16384);
  assert.equal(f.live.parentDecisionBudget.inputBudget + after.limit, 16384);
  assert.equal(f.ports.context.runtimeContextBudget?.contextLimit ?? null, cloud ? null : 122880);
});

for (const [label, options, sends] of [
  ["second input refusal", { rejectAgain: true }, 2],
  ["irreducible input", { small: true }, 1],
  ["output reservation exceeds reported window", { error: denied("Prompt too long: maximum context length is 2048 tokens") }, 1],
  ["earlier transport fallback", { afterFallback: true }, 1],
  ["received provider bytes", { partial: true }, 1],
  ["model switch", { modelChange: true }, 1],
]) test(label + " stops without resending unchanged content or retaining rejected edit authority", async t => {
  const f = fixture(t, options);
  await assert.rejects(f.request(), isRuntimeContextBudgetExceededError);
  assert.equal(f.sent.length, sends);
  assert.deepEqual(f.live.latestProviderRequestSourceCoverage, []);
});
test("cancel during the first rejection wins over any retry", async t => {
  const f = fixture(t, { cancel: true });
  await assert.rejects(f.request(), /stop now/);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.live.latestProviderRequestSourceCoverage, []);
});
test("rate limits preserve their transport policy and never reassemble", async t => {
  const error = denied("token limit exceeded", 429);
  const f = fixture(t, { error });
  await assert.rejects(f.request(), candidate => candidate === error);
  assert.equal(f.sent.length, 1);
});
