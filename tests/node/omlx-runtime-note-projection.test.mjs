import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

function testModules(mocks = {}) {
  const cache = new Map();
  function load(source) {
    const file = path.resolve(source);
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const localRequire = createRequire(file);
    const require = (id) => {
      if (id in mocks) return mocks[id];
      if (id === "@tauri-apps/api/core") return { invoke: async () => assert.fail("unexpected IPC") };
      if (id === "@tauri-apps/api/event") return { listen: async () => () => {} };
      if (id.startsWith(".")) {
        const base = path.resolve(path.dirname(file), id);
        const target = [base, `${base}.ts`, path.join(base, "index.ts")].find((candidate) =>
          candidate.endsWith(".ts") && fs.existsSync(candidate));
        if (target) return load(target);
      }
      return localRequire(id);
    };
    const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    new Function("exports", "module", "require", outputText)(module.exports, module, require);
    return module.exports;
  }
  return load;
}

const settings = { baseUrl: "http://fixture.invalid/v1", model: "fixture", provider: "OMLX", apiKey: "" };
const base = { role: "system", content: "Preserve workspace authority." };
const user = { role: "user", content: "Repair the fixture." };
const readTools = [{ type: "function", function: { name: "read_file", description: "Read a source window", parameters: {} } }];

function tokenizeFixture(messages) {
  // oMLX can keep a trailing system note after a tool result in place. A
  // leading-system-only template forces hoisting after ordinary assistant prose.
  const leading = messages.filter((message) => message.role === "system");
  const previous = messages.at(-2);
  const normalized = messages.at(-1)?.role === "system" && previous?.role !== "tool"
    ? [...leading, ...messages.filter((message) => message.role !== "system")]
    : messages;
  return { tokens: [...normalized.map((message) => `${message.role}:${message.content}`).join("\n")].map((char) => char.codePointAt(0)) };
}

test("compatibility probes the ordinary assistant boundary on the loaded model", async () => {
  const compatibility = testModules()("src/lib/omlxOutboundCacheCompatibility.ts");
  const probedMessages = [];
  const supported = await compatibility.ensureOmlxOutboundCacheCompatibility(settings, {
    requestJson: async ({ method, body }) => {
      if (method === "GET") return { models: [{ id: settings.model, loaded: true }] };
      probedMessages.push(body.messages);
      return tokenizeFixture(body.messages);
    },
  });
  assert.equal(supported, true);
  assert.equal(probedMessages.length, 4);
  assert.ok(probedMessages.every((messages) => messages.at(-2)?.role === "assistant" && !messages.at(-2)?.tool_calls));
});

test("unsupported tokenization is cached and an unloaded status never starts a probe", async () => {
  const compatibility = testModules()("src/lib/omlxOutboundCacheCompatibility.ts");
  let loaded = false;
  const calls = [];
  const requestJson = async ({ method, url }) => {
    calls.push([method, url]);
    if (method === "GET") return { models: [{ id: settings.model, loaded }] };
    throw new Error("HTTP 404: Not Found");
  };
  assert.equal(await compatibility.ensureOmlxOutboundCacheCompatibility(settings, { requestJson }), false);
  assert.deepEqual(calls.map(([method]) => method), ["GET"]);
  loaded = true;
  assert.equal(await compatibility.ensureOmlxOutboundCacheCompatibility(settings, { requestJson }), false);
  assert.equal(await compatibility.ensureOmlxOutboundCacheCompatibility(settings, { requestJson }), false);
  assert.equal(calls.filter(([method]) => method === "GET").length, 2);
  assert.equal(calls.filter(([method]) => method === "POST").length, 4);
});

test("cancelled callers start no probes and timed-out Rust requests release their leases", async () => {
  const invocations = [];
  const load = testModules({ "@tauri-apps/api/core": { invoke: async (operation, args) => {
    invocations.push({ operation, args });
    return operation === "proxy_request" ? new Promise(() => {}) : undefined;
  } } });
  const compatibility = load("src/lib/omlxOutboundCacheCompatibility.ts");
  const rust = { ...settings, useRustProxy: true };
  assert.equal(await compatibility.ensureOmlxOutboundCacheCompatibility(rust, { signal: AbortSignal.abort() }), false);
  assert.deepEqual(invocations, []);

  await Promise.all([
    compatibility.ensureOmlxOutboundCacheCompatibility(rust, { timeoutMs: 200 }),
    compatibility.ensureOmlxOutboundCacheCompatibility(rust, { timeoutMs: 200 }),
  ]);
  await compatibility.ensureOmlxOutboundCacheCompatibility(rust, { timeoutMs: 200 });
  assert.deepEqual(invocations.map(({ operation }) => operation), ["proxy_request", "cancel_proxy_request"]);
  assert.match(invocations[0].args.url, /\/models\/status$/);
  assert.equal(invocations[1].args.requestId, invocations[0].args.requestId);
});

test("the outbound compat mapper preserves note provenance across native assistant preambles", async () => {
  const load = testModules();
  const compatibility = load("src/lib/omlxOutboundCacheCompatibility.ts");
  const streaming = load("src/lib/streaming.ts");
  compatibility.setOmlxOutboundCacheCompatibilityForTest(settings.baseUrl, settings.model, { projectDynamicSystemNotesToUser: true });
  const receipt = { role: "tool", tool_call_id: "read", content: "unchanged exact source:    field();\r\n" };
  const messages = [base, user, { role: "assistant", content: "I will inspect.", tool_calls: [
    { id: "read", type: "function", function: { name: "read_file", arguments: '{"path":"fixture.txt"}' } },
  ] }, receipt, { role: "system", content: "[runtime-v2 untyped policy] retain the original role" }, {
    role: "system", runtimeSystemOrigin: "main_runtime_v2", content: "Keep this exact advisory at the decision boundary.",
  }];
  const original = structuredClone(messages);
  let wire;
  const fetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /fixture\.invalid\/v1\/chat\/completions$/);
    wire = JSON.parse(init.body);
    return new Response('data: {"choices":[{"delta":{"content":"Reply"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
  };
  try {
    await streaming.streamChatCompletion(messages, settings, { onToken() {}, onDone() {}, onError(error) { throw error; } }, undefined, readTools);
  } finally {
    globalThis.fetch = fetch;
  }
  assert.deepEqual(messages, original);
  assert.deepEqual(wire.messages.slice(2, 7).map(({ role }) => role), ["assistant", "assistant", "tool", "system", "user"]);
  assert.deepEqual(wire.messages[4], receipt);
  assert.equal(wire.messages[3].tool_calls[0].id, receipt.tool_call_id);
  assert.match(wire.messages[6].content, /^\[MAIN_RUNTIME_NOTE\]/);
  assert.ok(wire.messages.every((message) => !("runtimeSystemOrigin" in message)));
});

test("Execute budgets projected notes before granting leases for the source pairs actually sent", async () => {
  const listeners = new Map();
  const bodies = [];
  const load = testModules({
    "@tauri-apps/api/core": { invoke: async (operation, args) => {
      assert.equal(operation, "start_chat_stream");
      bodies.push(JSON.parse(args.body));
      queueMicrotask(() => {
        listeners.get("chat-stream-chunk")({ payload: { stream_id: args.streamId, chunk:
          'data: {"choices":[{"delta":{"content":"Continue the repair."},"finish_reason":"stop"}]}\n\n' } });
        listeners.get("chat-stream-done")({ payload: { stream_id: args.streamId, status: "success" } });
      });
    } },
    "@tauri-apps/api/event": { listen: async (event, handler) => {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    } },
    "../../lib/modelLaneCoordinator": {
      acquireModelLane: async () => ({
        markFirstToken() {}, release() {}, reportFailure() {},
      }),
      getModelLaneActiveRequestCount: () => 1,
    },
  });
  const { requestRuntimeV2ProviderOnce } = load("src/store/runtimeV2/executionProviderRequest.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
  const { formatReadFileWindowPayloadForModel } = load("src/lib/readFileWindow.ts");
  const { estimateMessagesTokens, estimateTokens } = load("src/lib/contextTrim.ts");
  const compatibility = load("src/lib/omlxOutboundCacheCompatibility.ts");
  const effects = load("src/store/runtimeV2/executionProviderEffectFacts.ts");
  const originalEffects = effects.deriveRuntimeV2ProviderEffectFacts;
  const exactSource = "    internal int Value;\r\n";
  const retainedBody = exactSource.repeat(45);
  const evictableBody = "// Previous exact source fixture.\n".repeat(90);
  const sourcePairs = [
    { id: "previous", path: "Assets/Previous.cs", version: "prev-version", content: evictableBody },
    { id: "current", path: "Assets/Current.cs", version: "current-version", content: retainedBody },
  ];
  effects.deriveRuntimeV2ProviderEffectFacts = (aggregate) => ({
    ...originalEffects(aggregate),
    sourceReadVersionsByToolCallId: new Map(sourcePairs.map((source) => [source.id, { target: source.path, version: source.version }])),
  });
  const messages = [
    { role: "system", content: "[MAIN RUNTIME V2] Preserve the authorized workspace scope." },
    { role: "user", runtimeTurnId: "turn-note", content: "Update Assets/Current.cs." },
    ...sourcePairs.flatMap((source) => {
      const lines = source.content.trimEnd().split("\n").length;
      return [{ role: "assistant", content: "Read the exact source.", tool_calls: [{
        id: source.id, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: source.path }) },
      }] }, { role: "tool", tool_call_id: source.id, content: formatReadFileWindowPayloadForModel(source.path, {
        content: source.content, contentVersion: source.version, startLine: 1, endLine: lines,
        totalLines: lines, totalChars: source.content.length, returnedChars: source.content.length, truncated: false,
      }) }];
    }),
    { role: "assistant", content: "The current window is ready." },
    { role: "system", runtimeSystemOrigin: "main_runtime_v2", content: "[runtime-v2 provider feedback: repeat]\nUse the current exact source." },
  ];
  const run = { runId: "run-note", turnId: "turn-note", sessionKey: "fixture-session", sessionEpoch: "fixture-epoch", attemptId: "attempt" };
  const events = [];
  async function request(inputBudget, projectRuntimeNotes) {
    compatibility.setOmlxOutboundCacheCompatibilityForTest(settings.baseUrl, settings.model, { projectDynamicSystemNotesToUser: projectRuntimeNotes });
    const live = createRuntimeV2LiveExecutionState();
    live.messages.push(...structuredClone(messages));
    await requestRuntimeV2ProviderOnce({
      live,
      ports: {
        get: () => ({ config: { activeProfile: "local", local: { endpoint: settings.baseUrl, model: settings.model,
          provider: "OMLX", toolProtocol: "native", contextLimit: 32768 } } }),
        context: { turnId: run.turnId, runWorkspace: "/fixture", phaseLanguage: "en",
          runtimeContextBudget: { contextLimit: 32768, inputBudget, outputBudget: 8192 } },
        live,
        logStoreEvent: (event, data) => events.push({ event, data }),
      },
      command: { kind: "request_model", phase: "acting", idempotencyKey: `request-${projectRuntimeNotes}`, run, payload: { mode: "execute" } },
      tools: readTools,
      textEnvelope: false,
      toolChoice: null,
      signal: new AbortController().signal,
    });
    return live;
  }
  await request(24576, false);
  const plainBudget = events.find(({ event }) => event === "runtime_v2_context_prepared").data.estimatedInputTokens;
  const plainWire = bodies.at(-1);
  assert.ok(plainWire.messages.some((message) => message.tool_call_id === "previous"));

  const live = await request(plainBudget, true);
  const wire = bodies.at(-1);
  assert.ok(estimateMessagesTokens(wire.messages) + estimateTokens(JSON.stringify(wire.tools)) <= plainBudget);
  assert.ok(wire.messages.some((message) => message.content.startsWith?.("[MAIN_RUNTIME_NOTE]")));
  assert.equal(wire.messages.some((message) => message.tool_call_id === "previous"), false);
  assert.deepEqual(wire.messages.find((message) => message.tool_call_id === "current"),
    plainWire.messages.find((message) => message.tool_call_id === "current"));
  assert.deepEqual(live.latestProviderRequestSourceCoverage.map(({ target, windows }) => [target, windows[0].content]),
    [["Assets/Current.cs", retainedBody]]);
  assert.deepEqual(live.messages, messages);
});
