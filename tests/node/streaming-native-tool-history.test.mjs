import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

function loadModule(entry, invoke, listen) {
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file);
    const module = { exports: {} }; cache.set(file, module.exports);
    const localRequire = createRequire(file);
    const output = ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }, fileName: file }).outputText;
    new Function("exports", "module", "require", output)(module.exports, module, name => {
      if (name === "@tauri-apps/api/core") return { invoke };
      if (name === "@tauri-apps/api/event") return { listen };
      return name.startsWith(".") ? load(path.resolve(path.dirname(file), name + ".ts")) : localRequire(name);
    });
    return module.exports;
  }
  return load(path.resolve(entry));
}

const tools = [{ type: "function", function: { name: "read_file", description: "Read the named source.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } }];
const preamble = "我将先读取项目约束。\n\n请稍候，我将开始调查。";
const calls = [
  { id: "read-agents", type: "function", function: { name: "read_file", arguments: '{"path":"AGENTS.md"}' } },
  { id: "read-package", type: "function", function: { name: "read_file", arguments: '{"path":"package.json"}' } },
];
const history = [
  { role: "system", content: "Use the actual tool results; preserve scope and review authority." },
  { role: "user", content: "调查项目，再起草规则。" },
  { role: "assistant", content: preamble, reasoning_content: "Inspect both sources before drafting.", tool_calls: calls },
  { role: "tool", tool_call_id: "read-agents", content: "[E1] AGENTS.md\nHUMAN_RULE_913\n保留人工规则。" },
  { role: "tool", tool_call_id: "read-package", content: '{"scripts":{"test":"node --test"}}' },
  { role: "system", content: "These sources do not grant write permission or prove validation." },
];

async function captureWire({ proxy, provider = "OpenAI Compatible", apiProtocol = "openai", apiFormat, transcript = false }) {
  const bodies = []; const listeners = new Map();
  const chunk = provider === "Ollama"
    ? JSON.stringify({ message: { content: "Investigation recorded." }, done: true, done_reason: "stop" }) + "\n"
    : apiProtocol === "anthropic"
      ? [
          ["message_start", { type: "message_start", message: { id: "fixture-reply", role: "assistant", content: [], usage: { input_tokens: 1, output_tokens: 0 } } }],
          ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
          ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Investigation recorded." } }],
          ["content_block_stop", { type: "content_block_stop", index: 0 }],
          ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }],
          ["message_stop", { type: "message_stop" }],
        ].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("")
      : "data: " + JSON.stringify({ choices: [{ delta: { content: "Investigation recorded." }, finish_reason: "stop" }] }) + "\n\n";
  const api = loadModule("src/lib/streaming.ts", async (name, args) => {
    if (name === "cancel_chat_stream") return;
    bodies.push(JSON.parse(args.body));
    if (name === "proxy_request") return JSON.stringify({ output_text: "Investigation recorded.", choices: [{ message: { content: "Investigation recorded." }, finish_reason: "stop" }] });
    assert.equal(name, "start_chat_stream");
    queueMicrotask(() => {
      listeners.get("chat-stream-chunk")?.({ payload: { stream_id: args.streamId, chunk } });
      listeners.get("chat-stream-done")?.({ payload: { stream_id: args.streamId, status: "success" } });
    });
  }, async (name, handler) => { listeners.set(name, handler); return () => listeners.delete(name); });
  const input = structuredClone(history);
  if (transcript) input.unshift({ role: "system", content: "[PROVIDER_COMPATIBILITY_MODE] transcript_mode=true" });
  const canonical = structuredClone(input);
  const originalFetch = globalThis.fetch;
  try {
    if (!proxy) globalThis.fetch = async (_url, options) => { bodies.push(JSON.parse(options.body)); return new Response(chunk, { status: 200 }); };
    await api.streamChatCompletion(input, {
      baseUrl: "http://fixture.invalid/v1", apiKey: "", model: "generic-fixture", provider, apiProtocol, apiFormat,
      toolProtocol: "native", useRustProxy: proxy, preserveAssistantReasoning: true,
    }, { onToken() {}, onDone() {}, onError(error) { throw error; } }, undefined, tools, 512, { contextOwnership: "caller", reasoningOnlyCharLimit: null });
    assert.deepEqual(input, canonical, "serialization never changes canonical messages, reasoning or tool IDs");
    return bodies[0];
  } finally { globalThis.fetch = originalFetch; }
}

function assertPreambleBeforeTools(body, offset = 0) {
  const messages = body.messages.slice(offset);
  assert.equal(messages.length, history.length + 1, "one native assistant preamble becomes two chronological protocol messages");
  assert.deepEqual(messages[2], { role: "assistant", content: preamble });
  assert.deepEqual(messages[3], { role: "assistant", content: "", reasoning_content: history[2].reasoning_content, tool_calls: calls });
  assert.deepEqual(messages.slice(4, 6), history.slice(3, 5), "each real tool result stays adjacent to its original call ID");
  assert.deepEqual(messages[6], history[5], "the trailing runtime authority remains after the actual results");
  assert.equal(messages.filter(message => message.content === preamble).length, 1, "never duplicate or discard the preamble");
  assert.equal(JSON.stringify(messages).match(/Inspect both sources before drafting\./g)?.length, 1, "reasoning stays on the original tool-call assistant only");
  assert.equal(body.max_tokens, 512);
  assert.equal(body.tools[0].function.name, "read_file");
}

test("OpenAI-compatible Rust wire separates the native tool preamble before its call and results", async () => {
  assertPreambleBeforeTools(await captureWire({ proxy: true }));
});

test("OpenAI-compatible frontend wire uses the same provider-neutral chronological tool history", async () => {
  assertPreambleBeforeTools(await captureWire({ proxy: false, provider: "LM Studio" }));
});

test("OpenAI-compatible non-streaming Chat compatibility serializes preambles without changing result-role fallback", async () => {
  const body = await captureWire({ proxy: true, transcript: true });
  assert.equal(body.stream, false);
  assert.deepEqual(body.messages[3], { role: "assistant", content: preamble });
  assert.deepEqual(body.messages[4], { role: "assistant", content: "", reasoning_content: history[2].reasoning_content, tool_calls: calls });
  assert.deepEqual(body.messages.slice(5, 7), history.slice(3, 5).map(message => ({ role: "user", content: message.content })));
});

test("wire normalizer retains opaque metadata, content parts and empty/non-tool messages without mutation", () => {
  const { normalizeOpenAiNativeToolPreambles } = loadModule("src/lib/providerCompatibility.ts");
  const parts = [{ type: "text", text: preamble }, { type: "refusal", refusal: "Keep human rules." }];
  const signed = { role: "assistant", content: parts, tool_calls: calls, reasoning: "tool reasoning", provider_signature: { opaque: "state" } };
  const unchanged = [{ role: "assistant", content: "ordinary response" }, { role: "assistant", content: "", tool_calls: calls }, { role: "assistant", content: "text", tool_calls: [] }, ...history.slice(3)];
  const input = [signed, ...unchanged]; const canonical = structuredClone(input);
  const output = normalizeOpenAiNativeToolPreambles(input);
  assert.deepEqual(output, [{ role: "assistant", content: parts }, { ...signed, content: "" }, ...unchanged]);
  assert.deepEqual(normalizeOpenAiNativeToolPreambles(output), output, "normalization is idempotent");
  assert.deepEqual(input, canonical);
});

test("Responses, Anthropic and native Ollama retain their own transcript mappings", async () => {
  const responses = await captureWire({ proxy: true, apiFormat: "responses" });
  assert.equal(responses.messages, undefined);
  assert.deepEqual(responses.input, history.filter(message => message.role !== "system").map(message => ({
    type: "message", role: message.role === "tool" ? "user" : message.role, content: message.content,
  })), "do not alter the existing Responses compatibility mapping as part of Chat serialization");
  const anthropic = await captureWire({ proxy: true, apiProtocol: "anthropic", provider: "Anthropic" });
  const assistant = anthropic.messages.find(message => message.role === "assistant");
  assert.equal(assistant.content[0].type, "text");
  assert.equal(assistant.content[0].text, preamble);
  assert.equal(assistant.content.filter(part => part.type === "tool_use").length, 2);
  assert.equal(anthropic.messages.filter(message => message.role === "assistant").length, 1);
  const ollama = await captureWire({ proxy: true, provider: "Ollama" });
  assert.equal(ollama.messages.length, history.length);
  assert.deepEqual(ollama.messages[2], history[2], "native /api/chat keeps its existing combined assistant format");
});

const cloudThinkingSettings = {
  baseUrl: "https://api.deepseek.com/v1",
  apiKey: "",
  model: "deepseek-v4-pro",
  provider: "OpenAI Compatible",
  apiProtocol: "openai",
  apiFormat: "chat_completions",
  toolProtocol: "native",
};

function cloudThinkingFixture(proxy, responses, settingsOverrides = {}) {
  const bodies = [];
  const listeners = new Map();
  const sse = (choices) => choices.map((choice) =>
    `data: ${JSON.stringify({ choices: [choice] })}\n\n`,
  ).join("") + "data: [DONE]\n\n";
  const api = loadModule("src/lib/streaming.ts", async (name, args) => {
    if (name === "cancel_chat_stream") return;
    assert.equal(name, "start_chat_stream");
    bodies.push(JSON.parse(args.body));
    const chunk = sse(responses.shift());
    queueMicrotask(() => {
      listeners.get("chat-stream-chunk")?.({ payload: { stream_id: args.streamId, chunk } });
      listeners.get("chat-stream-done")?.({ payload: { stream_id: args.streamId, status: "success" } });
    });
  }, async (name, handler) => { listeners.set(name, handler); return () => listeners.delete(name); });

  return {
    bodies,
    async request(messages, { settings = {}, offered = tools, toolChoice } = {}) {
      const fetchBefore = globalThis.fetch;
      if (!proxy) globalThis.fetch = async (_url, options) => {
        bodies.push(JSON.parse(options.body));
        return new Response(sse(responses.shift()));
      };
      try {
        return await api.streamChatCompletion(messages, { ...cloudThinkingSettings, ...settingsOverrides, useRustProxy: proxy, ...settings },
          { onToken() {}, onDone() {}, onError() {} }, undefined, offered, 512,
          { contextOwnership: "caller", toolChoice, reasoningOnlyCharLimit: null });
      } finally {
        globalThis.fetch = fetchBefore;
      }
    },
  };
}

test("OpenAI-compatible thinking clouds preserve complete assistant messages, reasoning fields, and parallel results", async () => {
  const reasoning = " \nLook for source evidence.\n ";
  const reply = " I will read both files.\n";
  const argumentText = '  { "path" : "Assets/Ball.cs" } ';
  const earlierReply = "I found the source.";
  const earlierReasoning = "\nSource evidence is sufficient. ";
  const receiptOne = "  line 5\nline 6\n";
  const receiptTwo = "  line 10\nline 11\n";
  const initial = [
    { role: "assistant", content: "A reply from a model with no provider continuation metadata." },
    { role: "user", content: "Find the scripts." },
  ];
  const toolMessage = (index, id) => ({ index, id, type: "function", function: { name: "read_file" } });
  const argumentsDelta = (index, args) => ({ index, function: { arguments: args } });
  const expectedCalls = [
    { id: "ds-a", type: "function", function: { name: "read_file", arguments: argumentText } },
    { id: "ds-b", type: "function", function: { name: "read_file", arguments: "{}" } },
  ];
  for (const [proxy, endpointOverrides, reasoningField] of [
    [true, { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-v4-pro" }, "reasoning_content"],
    [false, { baseUrl: "https://api.moonshot.cn/v1", model: "kimi-k2.6" }, "reasoning_content"],
    [true, { baseUrl: "https://api.siliconflow.cn/v1", model: "Qwen/Qwen3-235B-A22B-Thinking-2507" }, "reasoning"],
  ]) {
    const fixture = cloudThinkingFixture(proxy, [
      [
        { delta: { role: "assistant", content: null, [reasoningField]: reasoning.slice(0, 9) } },
        { delta: { [reasoningField]: reasoning.slice(9) } },
        { delta: { content: reply, tool_calls: [toolMessage(0, "ds-a"), toolMessage(1, "ds-b")] } },
        { delta: { tool_calls: [argumentsDelta(0, argumentText.slice(0, 12)), argumentsDelta(1, "{}")] } },
        { delta: { tool_calls: [argumentsDelta(0, argumentText.slice(12))] } },
        { delta: {}, finish_reason: "tool_calls" },
      ],
      [{ delta: { content: earlierReply, [reasoningField]: earlierReasoning }, finish_reason: "stop" }],
      [{ delta: { content: "Done." }, finish_reason: "stop" }],
      [{ delta: { content: "Concluded." }, finish_reason: "stop" }],
      [{ delta: { content: "Tool-free replay." }, finish_reason: "stop" }],
    ], endpointOverrides);
    const first = await fixture.request(initial, { toolChoice: "required" });
    if (endpointOverrides.baseUrl.includes("siliconflow")) {
      assert.equal(fixture.bodies[0].tool_choice, "required");
    } else {
      assert.equal(fixture.bodies[0].tool_choice, undefined);
    }
    assert.equal(fixture.bodies[0].tools[0].function.name, "read_file");
    assert.equal(first.toolCalls[0].arguments, argumentText);
    assert.equal(first.providerAssistantReplay.reasoningContent, reasoning);
    assert.equal(first.providerAssistantReplay.reasoningField, reasoningField);
    assert.equal(first.providerAssistantReplay.content, reply);

    const continued = [
      ...initial,
      { role: "assistant", content: reply.trim(), providerAssistantReplay: first.providerAssistantReplay,
        tool_calls: expectedCalls.map((call, index) => ({ ...call, id: `runtime-${index}` })) },
      { role: "tool", tool_call_id: "runtime-1", providerToolCallId: "ds-b", content: receiptTwo },
      { role: "tool", tool_call_id: "runtime-0", providerToolCallId: "ds-a", content: receiptOne },
    ];
    const original = structuredClone(continued);
    const second = await fixture.request(continued, { toolChoice: { type: "function", function: { name: "read_file" } } });
    if (!endpointOverrides.baseUrl.includes("siliconflow")) {
      assert.equal(fixture.bodies[1].tool_choice, undefined);
    }
    assert.deepEqual(fixture.bodies[1].messages.slice(2), [
      { role: "assistant", content: reply, [reasoningField]: reasoning, tool_calls: expectedCalls },
      { role: "tool", tool_call_id: "ds-a", content: receiptOne },
      { role: "tool", tool_call_id: "ds-b", content: receiptTwo },
    ]);
    if (endpointOverrides.baseUrl.includes("siliconflow")) {
      assert.equal(fixture.bodies[1].messages[0].role, "assistant");
    } else {
      assert.equal(fixture.bodies[1].messages[0].role, "user");
      assert.match(fixture.bodies[1].messages[0].content, /^\[Historical assistant reply\./);
    }
    assert.deepEqual(continued, original);

    await fixture.request([
      ...continued,
      { role: "assistant", content: earlierReply, providerAssistantReplay: second.providerAssistantReplay },
      { role: "user", content: "Read the settings next." },
    ], { toolChoice: "auto" });
    assert.equal(fixture.bodies[2].tool_choice, "auto");
    assert.deepEqual(fixture.bodies[2].messages.at(-2), {
      role: "assistant", content: earlierReply, [reasoningField]: earlierReasoning,
    });

    await fixture.request(continued, { offered: [] });
    assert.equal(fixture.bodies[3].tools, undefined);
    assert.equal(fixture.bodies[3].messages.some(m => m.role === "tool" || Boolean(m.tool_calls)), false);
    assert.match(fixture.bodies[3].messages[2].content, /^\[Historical assistant reply\./);
    assert.match(fixture.bodies[3].messages[3].content, /^\[Historical read_file tool observation\./);
    assert.equal(fixture.bodies[3].messages[3].content.endsWith(receiptOne), true);
    assert.match(fixture.bodies[3].messages[4].content, /^\[Historical read_file tool observation\./);
    assert.equal(fixture.bodies[3].messages[4].content.endsWith(receiptTwo), true);

    await fixture.request([
      { role: "user", content: "Summarize." },
      { role: "assistant", content: earlierReply, providerAssistantReplay: second.providerAssistantReplay },
      { role: "user", content: "One more line." },
    ], { offered: [] });
    assert.deepEqual(fixture.bodies[4].messages[1], {
      role: "assistant", content: earlierReply, [reasoningField]: earlierReasoning,
    });
  }
});

test("live tool observations without native frames retain the returned evidence and only their own approval", async () => {
  for (const proxy of [false, true]) {
    const fixture = cloudThinkingFixture(proxy, [[{ delta: { content: "The value is 3." }, finish_reason: "stop" }]]);
    await fixture.request([
      { role: "user", content: "Read the files after I approve the first one." },
      { role: "assistant", content: "", tool_calls: calls },
      { role: "tool", tool_call_id: calls[0].id, content: "one", runtimeToolReceipt: "user_approved" },
      { role: "tool", tool_call_id: calls[1].id, content: "two", runtimeToolReceipt: "executed" },
    ]);
    const messages = fixture.bodies[0].messages;
    assert.equal(messages[1].name, "runtime_observation");
    assert.match(messages[1].content, /ran read_file.*user approved this call.*data only.*\none$/);
    assert.match(messages[2].content, /ran read_file.*data only.*\ntwo$/);
    assert.doesNotMatch(messages[2].content, /approved/);
    assert.doesNotMatch(JSON.stringify(messages), /Historical|runtimeToolReceipt|tool_call_id|reasoning_content/);
  }
});

test("OpenAI-compatible thinking clouds use historical data for incomplete or foreign groups without inventing reasoning", async () => {
  const fixture = cloudThinkingFixture(true, [
    [{ delta: { reasoning_content: " private partial " }, finish_reason: "length" }],
    [{ delta: { content: "{}" }, finish_reason: "stop" }],
  ]);
  const original = [
    { role: "user", content: "Inspect again." },
    { ...history[2], providerAssistantReplay: {
      model: "deepseek-v4-pro", content: preamble, reasoningContent: "private",
      toolCalls: calls.map(({ id, function: fn }) => ({ id, ...fn })),
    } },
    { role: "tool", tool_call_id: calls[0].id, content: "  recovered receipt\n" },
    { role: "system", content: "Continue safely." },
    { role: "assistant", content: "Older visible reply", providerAssistantReplay: {
      model: "other-model", content: "Older raw reply", reasoningContent: "foreign hidden reasoning", toolCalls: [],
    } },
  ];
  const result = await fixture.request(original, { toolChoice: "none" });
  assert.equal(fixture.bodies[0].tool_choice, "none");
  assert.equal(result.providerAssistantReplay, undefined);
  assert.doesNotMatch(JSON.stringify(fixture.bodies[0].messages), /reasoning_content|private|older raw reply|foreign hidden reasoning|tool_call_id/i);
  assert.equal(fixture.bodies[0].messages[2].content.endsWith("  recovered receipt\n"), true);
  assert.match(fixture.bodies[0].messages[4].content, /Older visible reply$/);

  await fixture.request([{ role: "user", content: "Classify the request as JSON." }], {
    settings: { reasoningRequest: "off" }, offered: [],
  });
  assert.deepEqual(fixture.bodies[1].thinking, { type: "disabled" });
  assert.equal(fixture.bodies[1].tools, undefined);
});

test("streamChatCompletion downgrades unsupported thinking controls, replayed reasoning fields, and forced tool_choice pre-output", async () => {
  const scenarios = [
    {
      name: "unsupported thinking field",
      settings: { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-v4-pro", reasoningRequest: "off" },
      messages: [{ role: "user", content: "Classify" }],
      offered: [],
      error: { http_status: 400, error: 'HTTP 400: {"error":{"message":"Unsupported parameter: thinking"}}' },
      assertBodies(bodies) {
        assert.deepEqual(bodies[0].thinking, { type: "disabled" });
        assert.equal(bodies[1].thinking, undefined);
      },
    },
    {
      name: "unsupported replayed reasoning_content",
      settings: { baseUrl: "https://api.siliconflow.cn/v1", model: "thinking-model" },
      messages: [
        { role: "user", content: "Hi" },
        {
          role: "assistant",
          content: "Step 1",
          providerAssistantReplay: {
            connectionIdentity: loadModule("src/lib/openAiChatReplay.ts").resolveOpenAiChatConnectionIdentity({
              baseUrl: "https://api.siliconflow.cn/v1", apiKey: "", apiProtocol: "openai", apiFormat: "chat_completions", provider: "OpenAI Compatible",
            }),
            model: "thinking-model",
            content: "Step 1",
            reasoningContent: "thought",
            toolCalls: [],
          },
        },
        { role: "user", content: "Next" },
      ],
      offered: [],
      error: { http_status: 400, error: 'HTTP 400: {"error":{"message":"Extra inputs are not permitted for messages[1].reasoning_content"}}' },
      assertBodies(bodies) {
        assert.equal(bodies[0].messages[1].reasoning_content, "thought");
        assert.equal(bodies[1].messages[1].reasoning_content, undefined);
      },
    },
    {
      name: "thinking mode rejects forced tool_choice",
      settings: { baseUrl: "https://api.siliconflow.cn/v1", model: "thinking-model" },
      messages: [{ role: "user", content: "Read" }],
      offered: tools,
      toolChoice: "required",
      error: { http_status: 400, error: 'HTTP 400: {"error":{"message":"The tool_choice parameter does not support being set to required or object in thinking mode"}}' },
      assertBodies(bodies) {
        assert.equal(bodies[0].tool_choice, "required");
        assert.equal(bodies[1].tool_choice, "auto");
      },
    },
  ];
  for (const scenario of scenarios) {
    const bodies = [];
    const listeners = new Map();
    const api = loadModule("src/lib/streaming.ts", async (name, args) => {
      if (name === "cancel_chat_stream") return;
      bodies.push(JSON.parse(args.body));
      queueMicrotask(() => {
        if (bodies.length === 1) {
          listeners.get("chat-stream-done")?.({ payload: { stream_id: args.streamId, status: "error", ...scenario.error } });
          return;
        }
        listeners.get("chat-stream-chunk")?.({ payload: { stream_id: args.streamId, chunk: `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n` } });
        listeners.get("chat-stream-done")?.({ payload: { stream_id: args.streamId, status: "success" } });
      });
    }, async (name, handler) => { listeners.set(name, handler); return () => listeners.delete(name); });
    const result = await api.streamChatCompletion(
      scenario.messages,
      { ...cloudThinkingSettings, useRustProxy: true, ...scenario.settings },
      { onToken() {}, onDone() {}, onError(err) { throw err; } },
      undefined,
      scenario.offered,
      512,
      { contextOwnership: "caller", toolChoice: scenario.toolChoice },
    );
    assert.equal(result.content, "ok", scenario.name);
    assert.equal(bodies.length, 2, scenario.name);
    scenario.assertBodies(bodies);
  }
});

test("Rust and frontend stream HTTP failures retain Retry-After and provider error details", async () => {
  const errorBody = JSON.stringify({ error: { type: "rate_limit_error", message: "Retry later." } });
  for (const proxy of [true, false]) {
    const listeners = new Map();
    const api = loadModule("src/lib/streaming.ts", async (name, args) => {
      assert.equal(name, "start_chat_stream");
      queueMicrotask(() => listeners.get("chat-stream-done")?.({ payload: {
        stream_id: args.streamId, status: "error", error: `HTTP 429 Too Many Requests: ${errorBody}`,
        http_status: 429, retry_after: "2",
      } }));
    }, async (name, handler) => { listeners.set(name, handler); return () => listeners.delete(name); });
    const fetchBefore = globalThis.fetch;
    if (!proxy) globalThis.fetch = async () => new Response(errorBody, {
      status: 429, statusText: "Too Many Requests", headers: { "Retry-After": "2" },
    });
    try {
      let observedError;
      await assert.rejects(api.streamChatCompletion(
        [{ role: "user", content: "Find the scripts." }],
        { ...cloudThinkingSettings, useRustProxy: proxy },
        { onToken() {}, onDone() {}, onError(error) { observedError = error; } },
      ), (error) => {
        assert.equal(error, observedError);
        assert.deepEqual(error.httpFailure, { status: 429, body: errorBody, retryAfterMs: 2_000 });
        return true;
      });
    } finally {
      globalThis.fetch = fetchBefore;
    }
  }
});

test("replay isolates connections, credentials, equivalent URLs, and legacy unbound records cleanly", async () => {
  const { resolveOpenAiChatConnectionIdentity } = loadModule("src/lib/openAiChatReplay.ts");
  const deepSeekA = {
    baseUrl: "https://api.deepseek.com", apiKey: "secret-key-a", model: "deepseek-v4-pro",
    provider: "OpenAI Compatible", apiProtocol: "openai", apiFormat: "chat_completions", toolProtocol: "native", useRustProxy: false,
  };
  const deepSeekAEquivalent = { ...deepSeekA, baseUrl: "https://api.deepseek.com/v1/" };
  const deepSeekOtherKey = { ...deepSeekA, apiKey: "secret-key-b" };
  const otherGateway = { ...deepSeekA, baseUrl: "https://other-gateway.invalid/v1" };

  const idA = resolveOpenAiChatConnectionIdentity(deepSeekA);
  assert.ok(idA);
  assert.equal(idA.includes("secret-key-a"), false, "connectionIdentity never leaks raw credentials");
  assert.equal(idA, resolveOpenAiChatConnectionIdentity(deepSeekAEquivalent), "equivalent wire paths share identity");
  assert.notEqual(idA, resolveOpenAiChatConnectionIdentity(deepSeekOtherKey));
  assert.notEqual(idA, resolveOpenAiChatConnectionIdentity(otherGateway));

  const bodies = [];
  const tool = { type: "function", function: { name: "read_file", description: "Read fixture.", parameters: { type: "object" } } };
  const delta = (value, finish_reason) => "data: " + JSON.stringify({ choices: [{ delta: value, finish_reason }] }) + "\n\n";
  const api = loadModule("src/lib/streaming.ts");
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    bodies.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(bodies.length === 1
      ? delta({ content: "Mock assistant.", reasoning_content: "SYNTHETIC_PRIVATE_REASONING", tool_calls: [{ index: 0, id: "raw-call", type: "function", function: { name: "read_file", arguments: '{"path":"PRIVATE_ARGS.txt"}' } }] }, "tool_calls")
      : delta({ content: "Done." }, "stop"),
    { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    const callbacks = { onToken() {}, onDone() {}, onError(err) { throw err; } };
    const initial = [{ role: "user", content: "Inspect." }];
    const first = await api.streamChatCompletion(initial, deepSeekA, callbacks, undefined, [tool], 512, { contextOwnership: "caller" });
    assert.equal(first.providerAssistantReplay.connectionIdentity, idA);

    const historyStep = [
      ...initial,
      { role: "assistant", content: "Projected assistant.", providerAssistantReplay: first.providerAssistantReplay,
        tool_calls: [{ id: "rt-1", type: "function", function: { name: "read_file", arguments: '{"path":"projected.txt"}' } }] },
      { role: "tool", tool_call_id: "rt-1", providerToolCallId: "raw-call", content: "retained fixture result" },
    ];

    for (const targetSettings of [otherGateway, deepSeekOtherKey]) {
      bodies.length = 1;
      await api.streamChatCompletion(historyStep, targetSettings, callbacks, undefined, [tool], 512, { contextOwnership: "caller" });
      const sent = JSON.stringify(bodies[1].body.messages);
      assert.doesNotMatch(sent, /SYNTHETIC_PRIVATE_REASONING|PRIVATE_ARGS|raw-call|"tool_calls"|tool_call_id/);
      assert.match(sent, /Projected assistant\./);
      assert.match(sent, /Historical read_file tool observation/);
      assert.match(sent, /retained fixture result/);
    }

    // Legacy unbound replay (no connectionIdentity) degrades safely on same endpoint
    bodies.length = 1;
    const legacyStep = [
      ...initial,
      { role: "assistant", content: "Legacy projected assistant.",
        providerAssistantReplay: { ...first.providerAssistantReplay, connectionIdentity: undefined },
        tool_calls: [{ id: "rt-1", type: "function", function: { name: "read_file", arguments: '{"path":"projected.txt"}' } }] },
      { role: "tool", tool_call_id: "rt-1", providerToolCallId: "raw-call", content: "retained fixture result" },
    ];
    await api.streamChatCompletion(legacyStep, deepSeekA, callbacks, undefined, [tool], 512, { contextOwnership: "caller" });
    const legacySent = JSON.stringify(bodies[1].body.messages);
    assert.doesNotMatch(legacySent, /SYNTHETIC_PRIVATE_REASONING|PRIVATE_ARGS|raw-call|"tool_calls"|tool_call_id/);
    assert.match(legacySent, /Legacy projected assistant\./);
    assert.match(legacySent, /Historical read_file tool observation/);

    // Equivalent URL path preserves replay cleanly
    bodies.length = 1;
    await api.streamChatCompletion(historyStep, deepSeekAEquivalent, callbacks, undefined, [tool], 512, { contextOwnership: "caller" });
    const sameConnAssistant = bodies[1].body.messages.find(m => m.role === "assistant");
    assert.equal(sameConnAssistant.reasoning_content, "SYNTHETIC_PRIVATE_REASONING");
    assert.equal(sameConnAssistant.tool_calls[0].id, "raw-call");
  } finally {
    globalThis.fetch = fetchBefore;
  }
});

test("streamChatCompletion avoids duplicate identical requests when reasoning_content was never sent and honors 429 HTTP header status", async () => {
  const api = loadModule("src/lib/streaming.ts");
  const fetchBefore = globalThis.fetch;

  const bodies = [];
  globalThis.fetch = async (_url, init) => {
    bodies.push(init.body);
    return new Response(JSON.stringify({ error: { message: "unsupported parameter: reasoning_content", type: "invalid_request_error" } }), {
      status: 400, headers: { "content-type": "application/json" },
    });
  };
  try {
    await assert.rejects(api.streamChatCompletion(
      [{ role: "user", content: "Only current user message." }],
      { ...cloudThinkingSettings, useRustProxy: false },
      { onToken() {}, onDone() {}, onError() {} },
      undefined, [], 512, { contextOwnership: "caller" },
    ));
    assert.equal(bodies.length, 1, "must not resend an identical request when no reasoning_content was serialized");

    const rateLimitBodies = [];
    globalThis.fetch = async (_url, init) => {
      rateLimitBodies.push(JSON.parse(init.body));
      return new Response("HTTP 400: unsupported parameter response_format", {
        status: 429, statusText: "Too Many Requests", headers: { "Retry-After": "30" },
      });
    };
    await assert.rejects(api.streamChatCompletion(
      [{ role: "user", content: "Reply with JSON." }],
      { baseUrl: "https://fixture.invalid/v1", apiKey: "", apiProtocol: "openai", provider: "Fixture", model: "fixture", useRustProxy: false },
      { onToken() {}, onDone() {}, onError() {} },
      undefined, [], 512, { responseFormat: { type: "json_object" }, contextOwnership: "caller" },
    ), (error) => {
      assert.equal(error.httpFailure?.status, 429);
      assert.equal(error.httpFailure?.retryAfterMs, 30_000);
      assert.match(error.message, /^HTTP 429:/);
      return true;
    });
    assert.equal(rateLimitBodies.length, 1, "HTTP 429 must never strip response_format and immediately repost");
  } finally {
    globalThis.fetch = fetchBefore;
  }
});

test("Kimi endpoints select model-specific thinking, reasoning_effort, and tool_choice capabilities", async () => {
  const api = loadModule("src/lib/streaming.ts");
  const fetchBefore = globalThis.fetch;
  const captured = [];
  const tool = { type: "function", function: { name: "read_file", description: "Read fixture.", parameters: { type: "object" } } };
  globalThis.fetch = async (_url, init) => {
    captured.push(JSON.parse(init.body));
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, {
      status: 200, headers: { "content-type": "text/event-stream" },
    });
  };
  try {
    const runCase = async (settingsOverrides, options = {}) => {
      captured.length = 0;
      await api.streamChatCompletion(
        [{ role: "user", content: "Hi" }],
        {
          baseUrl: "https://api.moonshot.ai/v1", apiKey: "k", provider: "OpenAI Compatible",
          apiProtocol: "openai", apiFormat: "chat_completions", toolProtocol: "native", useRustProxy: false,
          ...settingsOverrides,
        },
        { onToken() {}, onDone() {}, onError(e) { throw e; } },
        undefined, [tool], 512, { contextOwnership: "caller", ...options },
      );
      return captured[0];
    };

    const k3Required = await runCase({ model: "kimi-k3", reasoningEffort: "high" }, { toolChoice: "required" });
    assert.equal(k3Required.thinking, undefined);
    assert.equal(k3Required.reasoning_effort, "high");
    assert.equal(k3Required.tool_choice, "required", "Kimi K3 supports tool_choice=required");

    const k3Named = await runCase({ model: "kimi-k3.1-pro", reasoningEffort: "xhigh" }, { toolChoice: { type: "function", function: { name: "read_file" } } });
    assert.equal(k3Named.thinking, undefined);
    assert.equal(k3Named.reasoning_effort, "max");
    assert.equal(k3Named.tool_choice, undefined, "named function tool_choice stays omitted while thinking is active");

    const k3Low = await runCase({ model: "kimi-k3", reasoningRequest: "off", reasoningEffort: "high" }, {});
    assert.equal(k3Low.thinking, undefined);
    assert.equal(k3Low.reasoning_effort, "low");

    const k26Off = await runCase({ model: "kimi-k2.6", reasoningRequest: "off" }, { toolChoice: "required" });
    assert.deepEqual(k26Off.thinking, { type: "disabled" });
    assert.equal(k26Off.reasoning_effort, undefined);
    assert.equal(k26Off.tool_choice, "required", "Kimi K2.6 allows required once thinking is disabled");

    const k26On = await runCase({ model: "kimi-k2.6" }, { toolChoice: "required" });
    assert.equal(k26On.tool_choice, undefined, "Kimi K2.6 omits tool_choice=required while thinking is active");

    const legacy = await runCase({ model: "moonshot-v1-8k", reasoningRequest: "off" }, { toolChoice: "required" });
    assert.equal(legacy.thinking, undefined);
    assert.equal(legacy.reasoning_effort, undefined);
    assert.equal(legacy.tool_choice, "required");
  } finally {
    globalThis.fetch = fetchBefore;
  }
});

test("non-strict OpenAI-compatible endpoints preserve native tool history across occasional reasoning turns", async () => {
  const fixture = cloudThinkingFixture(
    true,
    [
      [{ delta: { content: "Checking.", tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }] }, finish_reason: "tool_calls" }],
      [{ delta: { reasoning_content: "Brief thought.", content: "Checking b.", tool_calls: [{ index: 0, id: "call-2", type: "function", function: { name: "read_file", arguments: '{"path":"b.ts"}' } }] }, finish_reason: "tool_calls" }],
      [{ delta: { content: "Checking c.", tool_calls: [{ index: 0, id: "call-3", type: "function", function: { name: "read_file", arguments: '{"path":"c.ts"}' } }] }, finish_reason: "tool_calls" }],
      [{ delta: { content: "All checked." }, finish_reason: "stop" }],
    ],
    { baseUrl: "https://api.example-openai-compat.invalid/v1", model: "gpt-compat-test" },
  );
  const transcript = [{ role: "user", content: "Inspect a, b, c." }];
  const r1 = await fixture.request(transcript);
  assert.equal(r1.providerAssistantReplay, undefined);
  transcript.push(
    { role: "assistant", content: "Checking.", tool_calls: [{ id: "rt-1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }] },
    { role: "tool", tool_call_id: "rt-1", content: "content-a" },
  );
  const r2 = await fixture.request(transcript);
  assert.equal(r2.providerAssistantReplay?.reasoningContent, "Brief thought.");
  transcript.push(
    { role: "assistant", content: "Checking b.", providerAssistantReplay: r2.providerAssistantReplay, tool_calls: [{ id: "rt-2", type: "function", function: { name: "read_file", arguments: '{"path":"b.ts"}' } }] },
    { role: "tool", tool_call_id: "rt-2", providerToolCallId: "call-2", content: "content-b" },
  );
  const r3 = await fixture.request(transcript);
  assert.equal(r3.providerAssistantReplay, undefined);
  transcript.push(
    { role: "assistant", content: "Checking c.", tool_calls: [{ id: "rt-3", type: "function", function: { name: "read_file", arguments: '{"path":"c.ts"}' } }] },
    { role: "tool", tool_call_id: "rt-3", content: "content-c" },
  );
  await fixture.request(transcript);

  const wire = fixture.bodies[3].messages;
  assert.equal(wire.some((m) => typeof m.content === "string" && m.content.includes("[Historical")), false, "must not rewrite native tool frames into historical text");
  assert.equal(wire.filter((m) => m.role === "tool").length, 3, "all three tool receipts must stay native");
  const replayAssistant = wire.find((m) => m.reasoning_content === "Brief thought.");
  assert.ok(replayAssistant, "reasoning turn keeps its exact replay field");
});

test("streamViaRustProxy multiplexes concurrent streams on a single listener per event name", async () => {
  const listenCounts = new Map();
  const unlistenCounts = new Map();
  const listeners = new Map();
  const started = [];
  const api = loadModule(
    "src/lib/streaming.ts",
    async (cmd, args) => {
      if (cmd === "start_chat_stream") started.push(args.streamId);
      return null;
    },
    async (name, handler) => {
      listenCounts.set(name, (listenCounts.get(name) || 0) + 1);
      listeners.set(name, handler);
      return () => {
        unlistenCounts.set(name, (unlistenCounts.get(name) || 0) + 1);
        listeners.delete(name);
      };
    },
  );
  const settings = {
    baseUrl: "https://api.example-openai-compat.invalid/v1",
    apiKey: "k",
    model: "m",
    provider: "OpenAI Compatible",
    apiProtocol: "openai",
    apiFormat: "chat_completions",
    toolProtocol: "native",
    useRustProxy: true,
  };
  let textA = "";
  let textB = "";
  const pA = api.streamChatCompletion(
    [{ role: "user", content: "A" }],
    settings,
    { onToken(t) { textA += t; }, onDone() {}, onError(e) { throw e; } },
    undefined, [], 64, { contextOwnership: "caller" },
  );
  const pB = api.streamChatCompletion(
    [{ role: "user", content: "B" }],
    settings,
    { onToken(t) { textB += t; }, onDone() {}, onError(e) { throw e; } },
    undefined, [], 64, { contextOwnership: "caller" },
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(started.length, 2);
  assert.equal(listenCounts.get("chat-stream-chunk"), 1);
  assert.equal(listenCounts.get("chat-stream-done"), 1);

  const [idA, idB] = started;
  const emit = (ev, payload) => listeners.get(ev)?.({ payload });
  emit("chat-stream-chunk", { stream_id: idA, chunk: 'data: {"choices":[{"delta":{"content":"alpha"},"finish_reason":"stop"}]}\n\n' });
  emit("chat-stream-done", { stream_id: idA, status: "success" });
  assert.equal(unlistenCounts.get("chat-stream-chunk") || 0, 0, "must not unlisten while sibling stream B is active");
  assert.equal(unlistenCounts.get("chat-stream-done") || 0, 0, "must not unlisten while sibling stream B is active");
  emit("chat-stream-chunk", { stream_id: idB, chunk: 'data: {"choices":[{"delta":{"content":"beta"},"finish_reason":"stop"}]}\n\n' });
  emit("chat-stream-done", { stream_id: idB, status: "success" });

  const [resA, resB] = await Promise.all([pA, pB]);
  assert.equal(resA.content, "alpha");
  assert.equal(resB.content, "beta");
  assert.equal(textA, "alpha");
  assert.equal(textB, "beta");
  assert.equal(unlistenCounts.get("chat-stream-chunk"), 1, "should unlisten once after the last stream finishes");
  assert.equal(unlistenCounts.get("chat-stream-done"), 1, "should unlisten once after the last stream finishes");
});
