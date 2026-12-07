import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const root = process.cwd();
const loadTs = createTsModuleLoader();
const cloudProtocol = loadTs(path.join(root, "src/lib/cloudProtocol.ts"));
const streaming = loadTs(path.join(root, "src/lib/streaming.ts"));
const authContext = loadTs(path.join(root, "src/store/runtimeV2/executionAuthorizationContext.ts"));
const providerTools = loadTs(path.join(root, "src/store/runtimeV2/executionProviderTools.ts"));
const toolSearch = loadTs(path.join(root, "src/lib/toolSearch.ts"));
const workspaceReadPolicy = loadTs(path.join(root, "src/lib/runtime-v2/workspaceReadPolicy.ts"));
const contracts = loadTs(path.join(root, "src/lib/runtime-v2/contracts.ts"));
const reducer = loadTs(path.join(root, "src/lib/runtime-v2/reducer.ts"));
const checkpoint = loadTs(path.join(root, "src/lib/runtime-v2/checkpoint.ts"));

const sampleTools = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read workspace source",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
  {
    type: "function",
    function: {
      name: "replace_in_file",
      description: "Replace workspace text",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
];

test("non-leading MAIN runtime notes stay in-place instead of invalidating top-level cloud system prompts", () => {
  const sharedHistory = [
    { role: "system", content: "[MAIN RUNTIME V2]\nStable workspace rules." },
    { role: "user", content: "Fix the bug in src/app.ts." },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"src/app.ts"}' } }],
    },
    { role: "tool", tool_call_id: "call_1", content: "1: export const x = 1;" },
  ];
  const step1 = [...sharedHistory, { role: "system", runtimeSystemOrigin: "main_runtime_v2", content: "[editable_source_v1] step=1" }];
  const step2 = [...sharedHistory, { role: "system", runtimeSystemOrigin: "main_runtime_v2", content: "[editable_source_v1] step=2" }];

  // Anthropic: top-level system remains identical; dynamic runtime note stays at the tail of messages.
  const ant1 = cloudProtocol.buildAnthropicRequestBody({ messages: step1, model: "claude-sonnet-4-5", maxTokens: 1024, stream: true, tools: sampleTools, enablePromptCache: true });
  const ant2 = cloudProtocol.buildAnthropicRequestBody({ messages: step2, model: "claude-sonnet-4-5", maxTokens: 1024, stream: true, tools: sampleTools, enablePromptCache: true });
  assert.deepEqual(ant1.system, ant2.system);
  assert.deepEqual(ant1.system, [{ type: "text", text: "[MAIN RUNTIME V2]\nStable workspace rules.", cache_control: { type: "ephemeral" } }]);
  assert.equal(ant1.tools[ant1.tools.length - 1].cache_control?.type, "ephemeral");
  assert.equal(ant1.tools[0].cache_control, undefined);
  const lastUserBlocks1 = ant1.messages[ant1.messages.length - 1].content;
  assert.equal(lastUserBlocks1[0].type, "tool_result");
  assert.equal(lastUserBlocks1[0].cache_control?.type, "ephemeral", "stable tool_result before trailing runtime note gets cache breakpoint");
  assert.equal(lastUserBlocks1[1].type, "text");
  assert.match(lastUserBlocks1[1].text, /^\[MAIN_RUNTIME_NOTE\]/);
  assert.equal(lastUserBlocks1[1].cache_control, undefined, "ephemeral trailing runtime note must not be marked as cache prefix");

  // OpenAI Responses API: top-level instructions remain identical across steps.
  const resp1 = cloudProtocol.buildOpenAiResponsesRequestCandidates({ messages: step1, model: "gpt-5.4", tools: sampleTools })[1].body;
  const resp2 = cloudProtocol.buildOpenAiResponsesRequestCandidates({ messages: step2, model: "gpt-5.4", tools: sampleTools })[1].body;
  assert.equal(resp1.instructions, "[MAIN RUNTIME V2]\nStable workspace rules.");
  assert.equal(resp1.instructions, resp2.instructions);
  assert.match(JSON.stringify(resp1.input.at(-1)), /\[MAIN_RUNTIME_NOTE\].*step=1/);
  assert.match(JSON.stringify(resp2.input.at(-1)), /\[MAIN_RUNTIME_NOTE\].*step=2/);

  // Gemini: top-level systemInstruction remains identical across steps.
  const gem1 = cloudProtocol.buildGeminiRequestBody({ messages: step1, model: "gemini-2.5-pro", maxTokens: 1024 });
  const gem2 = cloudProtocol.buildGeminiRequestBody({ messages: step2, model: "gemini-2.5-pro", maxTokens: 1024 });
  assert.deepEqual(gem1.systemInstruction, { parts: [{ text: "[MAIN RUNTIME V2]\nStable workspace rules." }] });
  assert.deepEqual(gem1.systemInstruction, gem2.systemInstruction);
  assert.match(gem1.contents.at(-1).parts[0].text, /\[MAIN_RUNTIME_NOTE\].*step=1/s);
  assert.match(gem2.contents.at(-1).parts[0].text, /\[MAIN_RUNTIME_NOTE\].*step=2/s);
});

test("Anthropic prompt cache caps breakpoints at 4 and downgrades transparently on HTTP 400 cache_control rejection", async () => {
  const longHistory = [
    { role: "system", content: "Static system" },
    { role: "user", content: "Turn 1" },
    { role: "assistant", content: "Reply 1" },
    { role: "user", content: "Turn 2" },
    { role: "assistant", content: "Reply 2" },
    { role: "user", content: "Turn 3" },
  ];
  const body = cloudProtocol.buildAnthropicRequestBody({
    messages: longHistory,
    model: "claude-sonnet-4-5",
    maxTokens: 1024,
    stream: true,
    tools: sampleTools,
    enablePromptCache: true,
  });
  let cacheMarkers = 0;
  for (const tool of body.tools) if (tool.cache_control) cacheMarkers += 1;
  for (const block of body.system) if (block.cache_control) cacheMarkers += 1;
  for (const msg of body.messages) {
    for (const block of msg.content) if (block.cache_control) cacheMarkers += 1;
  }
  assert.equal(cacheMarkers, 4, "must stay within Anthropic's 4-breakpoint maximum");

  const capturedBodies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const parsed = JSON.parse(init.body);
    capturedBodies.push(parsed);
    if (capturedBodies.length === 1) {
      return new Response(
        JSON.stringify({ error: { type: "invalid_request_error", message: "Unknown field: cache_control" } }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}\n\n' +
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n' +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };
  try {
    const downgraded = [];
    const result = await streaming.streamChatCompletion(
      [{ role: "system", content: "Static" }, { role: "user", content: "Hi" }],
      {
        baseUrl: "https://api.anthropic.com",
        apiKey: "test-key",
        model: "claude-sonnet-4-5",
        provider: "Anthropic",
        apiProtocol: "anthropic",
        useRustProxy: false,
      },
      {
        onToken() {},
        onDone() {},
        onError(error) { throw error; },
        onLifecycle(event) { if (event.phase === "optional_field_downgraded") downgraded.push(event.status); },
      },
      undefined,
      sampleTools,
    );
    assert.equal(result.content, "OK");
    assert.equal(capturedBodies.length, 2);
    assert.ok(Array.isArray(capturedBodies[0].system), "first attempt sends cache_control blocks");
    assert.equal(typeof capturedBodies[1].system, "string", "retry downgrades to plain string system");
    assert.equal(capturedBodies[1].tools[1].cache_control, undefined);
    assert.deepEqual(downgraded, ["anthropic_prompt_cache"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("idle MCP tools defer to tool_search until matched or unlocked, and cloud preserves tool order on source_only_frontier", () => {
  const sessionKey = "session-cloud-cache-closure";
  toolSearch.clearUnlockedToolsForSession(sessionKey);
  const mcpTools = Array.from({ length: 6 }, (_, i) => ({
    name: `linear_issue_${i}`,
    description: `Manage Linear issue workflow item ${i}`,
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    _mainMcpOrigin: { serverName: "Linear", serverUrl: "http://linear.example/mcp", remoteName: `linear_issue_${i}` },
  }));
  const state = {
    config: {
      activeProfile: "cloud",
      mcpRouting: { enabled: true, threshold: 24, fallbackToFullList: true, disabledToolKeys: [] },
    },
    mcpServers: [{ name: "Linear", type: "http", url: "http://linear.example/mcp", enabled: true }],
    mcpDiscoveredTools: mcpTools,
    mcpToolServerMap: Object.fromEntries(mcpTools.map((t) => [t.name, "http://linear.example/mcp"])),
    webSearchEnabled: false,
  };
  const auth = authContext.createRuntimeV2ExecutionAuthorization(state, null, undefined, "/repo");

  // Unrelated coding prompt should NOT inject all 6 idle Linear MCP schemas.
  const unrelatedSurface = authContext.runtimeV2ProviderToolDefinitionsForPrompt(auth, "Fix the TypeScript button hover color in CSS.", sessionKey);
  const unrelatedMcp = unrelatedSurface.filter((def) => auth.toolCatalog.lookup(def.function.name).entry?.source === "mcp");
  assert.equal(unrelatedMcp.length, 0, "idle MCP schemas should stay deferred behind tool_search");

  // Prompt referencing Linear exposes matching MCP tools, and unlocking via tool_search exposes them too.
  const linearSurface = authContext.runtimeV2ProviderToolDefinitionsForPrompt(auth, "Check linear_issue_3 status.", sessionKey);
  assert.ok(linearSurface.some((def) => auth.toolCatalog.lookup(def.function.name).entry?.executionName === "linear_issue_3"));

  const firstEntry = auth.toolCatalog.entries.find((e) => e.source === "mcp" && e.executionName === "linear_issue_0");
  toolSearch.unlockToolsForSession(sessionKey, [firstEntry.exposedName]);
  const unlockedSurface = authContext.runtimeV2ProviderToolDefinitionsForPrompt(auth, "Fix CSS", sessionKey);
  assert.ok(unlockedSurface.some((def) => def.function.name === firstEntry.exposedName));
  toolSearch.clearUnlockedToolsForSession(sessionKey);

  // Cloud profile preserves canonical tool order even under source_only_frontier pressure.
  const pressured = {
    kind: "request_model",
    idempotencyKey: "req-1",
    phase: "acting",
    run: { sessionKey, sessionEpoch: "e1", turnId: "t1", runId: "r1", parentRunId: null, attemptId: "a1" },
    payload: { mode: "execute", effectPressure: { schemaVersion: "runtime-v2-effect-pressure.v1", reason: "source_only_frontier" } },
  };
  const cloudOrdered = providerTools.prioritizeRuntimeV2ProviderToolDefinitions({
    command: pressured,
    tools: sampleTools,
    hasMaterializedSourceEvidence: true,
    preserveOrderForPrefixCache: true,
  });
  assert.deepEqual(cloudOrdered.map((t) => t.function.name), ["read_file", "replace_in_file"]);
});

test("absorbed engineering guardrails and multi-failure VALIDATION_CORRECTION notes preserve cloud prefix caching across steps", () => {
  const staticLeadingSystem =
    "[MAIN RUNTIME V2]\n" +
    "Before a final answer, use evidence from actual tool results. Carry out the user's authorized task and verify its observable result (tests must check real behavior without mock-only tautologies or test-only production hooks). For bugs or code-review/user feedback, verify claims and trace the root cause against current source or a reproduction before editing—refute false positives with evidence rather than agreeing blindly, make the smallest justified change at the origin, and validate after modification.";
  const sharedHistory = [
    { role: "system", content: staticLeadingSystem },
    { role: "user", content: "Fix the failing test and re-run." },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "call_val", type: "function", function: { name: "replace_in_file", arguments: '{"path":"src/app.ts"}' } }],
    },
    { role: "tool", tool_call_id: "call_val", content: "updated src/app.ts" },
  ];
  const normalStep = [
    ...sharedHistory,
    { role: "system", runtimeSystemOrigin: "main_runtime_v2", content: "[VALIDATION_CORRECTION] step=1" },
  ];
  const escalatedStep = [
    ...sharedHistory,
    {
      role: "system",
      runtimeSystemOrigin: "main_runtime_v2",
      content: "[VALIDATION_CORRECTION] Multiple consecutive fix attempts failed validation: stop patching surface symptoms, trace the bad value or state upstream to its origin, and re-check caller/architecture contracts before the next minimal fix.",
    },
  ];

  // Top-level system / instructions / systemInstruction remain byte-identical across normal and escalated steps.
  const antNormal = cloudProtocol.buildAnthropicRequestBody({ messages: normalStep, model: "claude-sonnet-4-5", maxTokens: 1024, stream: true, tools: sampleTools, enablePromptCache: true });
  const antEscalated = cloudProtocol.buildAnthropicRequestBody({ messages: escalatedStep, model: "claude-sonnet-4-5", maxTokens: 1024, stream: true, tools: sampleTools, enablePromptCache: true });
  assert.deepEqual(antNormal.system, antEscalated.system);
  assert.deepEqual(antNormal.tools, antEscalated.tools);
  assert.match(antEscalated.messages.at(-1).content.at(-1).text, /stop patching surface symptoms/);

  const openaiNormal = cloudProtocol.buildOpenAiResponsesRequestCandidates({ messages: normalStep, model: "gpt-5.4", tools: sampleTools })[1].body;
  const openaiEscalated = cloudProtocol.buildOpenAiResponsesRequestCandidates({ messages: escalatedStep, model: "gpt-5.4", tools: sampleTools })[1].body;
  assert.equal(openaiNormal.instructions, staticLeadingSystem);
  assert.equal(openaiNormal.instructions, openaiEscalated.instructions);
  assert.match(JSON.stringify(openaiEscalated.input.at(-1)), /stop patching surface symptoms/);

  const geminiNormal = cloudProtocol.buildGeminiRequestBody({ messages: normalStep, model: "gemini-2.5-pro", maxTokens: 1024 });
  const geminiEscalated = cloudProtocol.buildGeminiRequestBody({ messages: escalatedStep, model: "gemini-2.5-pro", maxTokens: 1024 });
  assert.deepEqual(geminiNormal.systemInstruction, geminiEscalated.systemInstruction);
  assert.match(geminiEscalated.contents.at(-1).parts[0].text, /stop patching surface symptoms/);
});

test("self-control tools stay deferred behind tool_search on ordinary cloud coding prompts", () => {
  const sessionKey = "session-self-control-tokless";
  toolSearch.clearUnlockedToolsForSession(sessionKey);
  const state = {
    config: {
      activeProfile: "cloud",
      mcpRouting: { enabled: true, threshold: 24, fallbackToFullList: false, disabledToolKeys: [] },
    },
    mcpServers: [],
    mcpDiscoveredTools: [],
    mcpToolServerMap: {},
    webSearchEnabled: false,
  };
  const auth = authContext.createRuntimeV2ExecutionAuthorization(state, null, undefined, "/repo");
  const prompt = "Read src/app.ts and fix the null check";
  const promptAvailable = authContext.runtimeV2ProviderToolDefinitionsForPrompt(auth, prompt, sessionKey);
  const turn = { workspaceKey: "/repo", sessionKey, sessionEpoch: "e1", clientSubmissionId: "sub-1", turnId: "turn-tokless" };
  let agg = reducer.transition(null, {
    schemaVersion: contracts.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence: 0,
    eventId: "ev-0",
    at: 1,
    type: "turn.admitted",
    turn,
    strategy: "execute",
    objective: prompt,
    constraints: [],
    acceptanceCriteria: [],
  });
  agg = reducer.transition(agg, {
    schemaVersion: contracts.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence: 1,
    eventId: "ev-1",
    at: 2,
    type: "run.started",
    run: { sessionKey, sessionEpoch: "e1", turnId: "turn-tokless", runId: "r1", parentRunId: null, attemptId: "a1" },
    phase: "acting",
  });
  const ports = {
    get: () => ({
      ...state,
      runtimeV2Checkpoints: {
        "turn-tokless": checkpoint.createRuntimeV2Checkpoint({
          revision: agg.nextSequence,
          aggregate: agg,
          updatedAt: agg.updatedAt,
        }),
      },
    }),
    context: { runWorkspace: "/repo", runSessionKey: sessionKey, turnId: "turn-tokless", runtimeRunIntent: "execute", effectiveRunIntent: "execute", phaseLanguage: "en" },
    live: { messages: [] },
  };
  const command = {
    kind: "request_model",
    idempotencyKey: "req-tokless",
    phase: "acting",
    run: { sessionKey, sessionEpoch: "e1", turnId: "turn-tokless", runId: "r1", parentRunId: null, attemptId: "a1" },
    payload: { mode: "execute" },
  };
  const selected = providerTools.selectRuntimeV2ProviderToolDefinitions({
    ports,
    command,
    available: promptAvailable,
    capabilityRegistry: auth.capabilityRegistry,
  });
  const leaked = selected.filter((def) => workspaceReadPolicy.isMainSelfControlToolName(def.function.name));
  assert.equal(leaked.length, 0, "unrelated coding prompt must expose zero self-control tools in cloud schema");
  toolSearch.clearUnlockedToolsForSession(sessionKey);
});
