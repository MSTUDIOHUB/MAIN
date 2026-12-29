import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const cache = new Map();
function loadTs(sourcePath) {
  const normalized = path.resolve(sourcePath);
  if (cache.has(normalized)) return cache.get(normalized);
  const localRequire = createRequire(normalized);
  const output = ts.transpileModule(fs.readFileSync(normalized, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: normalized,
  }).outputText;
  const module = { exports: {} };
  cache.set(normalized, module.exports);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const base = path.resolve(path.dirname(normalized), specifier);
      for (const candidate of [base, `${base}.ts`, path.join(base, "index.ts")]) {
        if (fs.existsSync(candidate) && candidate.endsWith(".ts")) return loadTs(candidate);
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", output)(module.exports, module, runtimeRequire);
  return module.exports;
}

const request = loadTs("src/store/runtimeV2/executionProviderRequest.ts");
const history = loadTs("src/store/runtimeV2/executionProviderHistory.ts");
const types = loadTs("src/store/runtimeV2/executionTypes.ts");
const emptySurface = loadTs("src/store/runtimeV2/executionProviderEmptySurface.ts");
const streaming = loadTs("src/lib/streaming.ts");
const lanes = loadTs("src/lib/modelLaneCoordinator.ts");
const runtime = loadTs("src/lib/runtime-v2/index.ts");
const actionWindows = loadTs("src/store/runtimeV2/executionProviderActionWindow.ts");
const requestPolicy = loadTs("src/store/runtimeV2/executionProviderRequestPolicy.ts");
const admission = loadTs("src/store/runtimeV2/executionProviderSurfaceRejection.ts");
const outcome = loadTs("src/store/runtimeV2/executionOutcome.ts");
const { getCapsuleLiveActivitySnapshot } = loadTs("src/lib/capsuleLiveActivity.ts");

for (const name of ["run_command", "write_file"]) test(`a failed ${name} cannot be filtered away to release a later effect`, () => {
  const p = ports(); let id = 0; p.nextId = prefix => `${prefix}-${++id}`;
  const calls = ["failed", "dependent"].map(id => ({ id, name,
    arguments: name === "run_command" ? { command: id } : { path: id + ".txt", content: id } }));
  const { runtimeV2ProviderToolCallIdentity } = loadTs("src/store/runtimeV2/providerToolSurface.ts");
  const rejected = admission.rejectRuntimeV2FailedPredecessor({ ports: p, accepted: [], command: command("execute"), result: { toolCalls: calls, diagnostics: [] },
    rejectedIdentities: new Set([runtimeV2ProviderToolCallIdentity(calls[0])]) });
  assert.equal(rejected.toolCalls.length, 0);
  assert.deepEqual(rejected.actionReceipts.map(item => item.status), ["rejected", "not_executed"]);
  assert.equal(rejected.actionReceipts[1].reasonCode, "provider_batch_predecessor_failed");
});

test("unknown-tool batches durably close every call without executing or poisoning skipped siblings", () => {
  const p = ports(); let id = 0; p.nextId = prefix => `${prefix}-${++id}`;
  const result = { toolCalls: [1, 2, 3].map(index => ({ id: `bad-${index}`, name: "read_skill", arguments: { section: `L${index}` } })).concat({ id: "shell", name: "run_command", arguments: { command: "unity status" } }), diagnostics: [] };
  const rejected = admission.rejectRuntimeV2UnexpectedProviderTool({ ports: p, command: command("execute"), tools: [{ function: { name: "load_skill" } }, { function: { name: "run_command" } }], result });
  assert.equal(rejected.toolCalls.length, 0);
  assert.equal(rejected.actionReceipts.length, 4);
  assert.deepEqual(rejected.actionReceipts.map(item => item.status), ["rejected", "rejected", "rejected", "not_executed"]);
  const restored = types.createRuntimeV2LiveExecutionState();
  history.restoreRuntimeV2ExecutionHistory(restored, { events: [{ type: "provider.responded", result: rejected }], evidence: [] });
  assert.equal(restored.messages.filter(message => message.role === "tool").length, 4);
  assert.match(restored.messages.at(-1).content, /provider_batch_predecessor_failed/);
});

test("semantic action failures leave ordinary reasoning and a no-tool blocker reply available", () => {
  for (const reason of ["repeated_action_rejected", "tool_execution_failed", "non_actionable_response"]) {
    assert.equal(requestPolicy.runtimeV2RecoveryRequiresStructuredAction({ reason }), false);
    assert.equal(requestPolicy.runtimeV2ExecutionReasoningRequest({ configured: "auto", providerSupportsReasoningToggle: true, recoveringFromRejectedAction: true }), "auto");
  }
});

function command(mode = "conclude", extra = {}) {
  return {
    kind: "request_model", phase: "finalizing",
    run: { turnId: "turn", runId: "run" },
    payload: { mode, ...extra },
  };
}

function ports(provider = "omlx") {
  const live = types.createRuntimeV2LiveExecutionState();
  live.messages.push(
    { role: "system", content: "[MAIN RUNTIME V2] instructions" },
    { role: "user", content: "Answer from the cited source." },
    { role: "assistant", content: "", tool_calls: [{ id: "source", type: "function", function: { name: "web_fetch", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "source", content: "SOURCE_RECEIPT: a cloned value is independent of the original." },
  );
  return {
    live,
    get: () => ({ agentMessages: [], conversationTurns: [], config: {
      activeProfile: "local",
      local: { provider, endpoint: "http://fixture.invalid", model: "fixture", contextLimit: 32768, toolProtocol: "native" },
    } }),
    context: { turnId: "turn", runtimeRunIntent: "respond", runWorkspace: null, phaseLanguage: "en",
      runtimeContextBudget: { contextLimit: 32768, outputBudget: 8192, inputBudget: 24576, preserveAssistantReasoning: true },
    },
    nextId: (prefix) => `${prefix}-fixture`,
    logStoreEvent: () => {},
  };
}

const truncatedResult = () => ({
  visibleText: "##", toolCalls: [], usage: null,
  diagnostics: [{ code: "output_truncated", message: "The provider output limit prevented a complete conclusion.", retryable: true }],
});

test("conclusion output respects the Run allocation instead of the action recovery cap", () => {
  assert.equal(request.runtimeV2ExecutionProviderOutputTokenLimit(command(), false, { outputBudget: 8192 }), 8192);
  assert.equal(request.runtimeV2ExecutionProviderOutputTokenLimit(command(), false, { outputBudget: 1024 }), 1024);
  assert.equal(request.runtimeV2ExecutionProviderOutputTokenLimit(command(), false, { outputBudget: 32768 }), 32768);
  assert.equal(request.runtimeV2ExecutionProviderOutputTokenLimit(command("conclude", { recoveryPressure: { reason: "output_truncated" } }), false, { outputBudget: 8192 }), 8192);
  assert.equal(request.runtimeV2ExecutionProviderOutputTokenLimit(command("execute"), false, { outputBudget: 32768 }), requestPolicy.RUNTIME_V2_EXECUTION_ACTION_MAX_OUTPUT_TOKENS);
  assert.equal(request.runtimeV2ExecutionProviderOutputTokenLimit(command("execute", { recoveryPressure: { reason: "output_truncated" } }), false, { outputBudget: 32768 }), requestPolicy.RUNTIME_V2_EXECUTION_ACTION_MAX_OUTPUT_TOKENS);
  assert.equal(request.runtimeV2ExecutionProviderOutputTokenLimit(command("execute", { recoveryPressure: { reason: "empty_response" } }), false, { outputBudget: 32768 }), requestPolicy.RUNTIME_V2_EXECUTION_RECOVERY_MAX_OUTPUT_TOKENS);
  for (const mode of ["execute", "validate", "conclude"]) {
    for (const outputBudget of [1, 512, 32_768]) {
      const limit = request.runtimeV2ExecutionProviderOutputTokenLimit(command(mode), false, { outputBudget });
      assert.ok(limit > 0 && limit <= outputBudget && limit <= requestPolicy.RUNTIME_V2_EXECUTION_PROVIDER_MAX_OUTPUT_TOKENS, `${mode} must honor both the Run budget and parent-request ceiling`);
    }
  }
  assert.ok(requestPolicy.RUNTIME_V2_EXECUTION_RECOVERY_MAX_OUTPUT_TOKENS < requestPolicy.RUNTIME_V2_EXECUTION_ACTION_MAX_OUTPUT_TOKENS);

});

test("Chat and analyze recovery retain their answer budget while keeping tools available", () => {
  for (const mode of ["chat", "analyze"]) {
    assert.equal(request.runtimeV2ExecutionProviderOutputTokenLimit(command(mode, { recoveryPressure: { reason: "output_truncated" } }), false, { outputBudget: 8192 }), 8192);
    assert.equal(request.runtimeV2ExecutionProviderOutputTokenLimit(command(mode, { recoveryPressure: { reason: "output_truncated" } }), false, { outputBudget: 1024 }), 1024);
  }
});

test("reasoning-only truncation can recover a no-tool conclusion through adapter capability", () => {
  const input = { finishReason: "length", reasoningChars: 8097, actionChars: 2, toolCallCount: 0, availableToolCount: 0, reasoningRequest: "auto", providerSupportsReasoningToggle: true };
  assert.equal(request.shouldRetryRuntimeV2WithoutReasoning(input), true);
  assert.equal(request.shouldRetryRuntimeV2WithoutReasoning({ ...input, providerSupportsReasoningToggle: false }), false);
  assert.equal(request.shouldRetryRuntimeV2WithoutReasoning({ ...input, reasoningChars: 0 }), false);
  const guard = { ...input, finishReason: null, reasoningChars: 0, clientStopReason: "reasoning_only_timeout" };
  assert.equal(request.shouldRetryRuntimeV2WithoutReasoning(guard), true);
  assert.equal(request.shouldRetryRuntimeV2WithoutReasoning({ ...guard, reasoningRequest: "off" }), true);
  assert.equal(request.shouldRetryRuntimeV2WithoutReasoning({ ...guard, toolCallCount: 1 }), false);
  assert.equal(request.shouldRetryRuntimeV2WithoutReasoning({ ...input, finishReason: "stop" }), false);
});

test("a truncated no-tool draft remains causal feedback and never becomes the accepted visible answer", () => {
  const fixture = ports();
  history.rememberRuntimeV2ProviderResult(fixture, truncatedResult(), command(), []);
  assert.equal(fixture.live.latestVisibleText, "");
  assert.deepEqual(fixture.live.messages.slice(-2).map((message) => message.role), ["assistant", "system"]);
  assert.equal(fixture.live.messages.at(-2).content, "##");
  assert.match(fixture.live.messages.at(-1).content, /output_truncated/);
  assert.match(fixture.live.messages.at(-1).content, /complete conclusion/);
  const before = fixture.live.messages.length;
  history.rememberRuntimeV2ProviderResult(fixture, truncatedResult(), command(), []);
  assert.equal(fixture.live.messages.length, before, "only identical draft/feedback pairs coalesce");
});

async function withStreamFixture(provider, responseFactory, task) {
  const originalStream = streaming.streamChatCompletion;
  const originalLane = lanes.acquireModelLane;
  const calls = [];
  streaming.streamChatCompletion = async (messages, settings, callbacks, _signal, tools, maxOutputTokens, options) => {
    calls.push({ messages, settings, tools, maxOutputTokens, options });
    return responseFactory(calls.length, callbacks);
  };
  lanes.acquireModelLane = async () => ({ markFirstToken() {}, reportFailure() {}, release() {} });
  try { await task(ports(provider), calls); }
  finally { streaming.streamChatCompletion = originalStream; lanes.acquireModelLane = originalLane; }
}

const truncatedStream = () => ({ content: "##", semanticContent: "##", finishReason: "length", toolCalls: [], reasoningContent: "r".repeat(8097), usage: null });
const completedStream = () => ({ content: "A complete answer from SOURCE_RECEIPT.", semanticContent: "A complete answer from SOURCE_RECEIPT.", finishReason: "stop", toolCalls: [], usage: null });

test("requests without an action or conclusion surface keep drafts internal", async () => {
  for (const mode of ["execute", "validate", "chat", "conclude"]) {
    const canStream = mode === "chat" || mode === "conclude";
    await withStreamFixture("omlx", (_attempt, callbacks) => {
      callbacks.onRequestDispatched?.();
      assert.equal(getCapsuleLiveActivitySnapshot()[0]?.canCallTools, false, mode);
      assert.equal(getCapsuleLiveActivitySnapshot()[0]?.canConcludeWithProse, canStream, mode);
      assert.equal(typeof callbacks.onPublicText === "function", canStream, mode);
      callbacks.onPublicText?.("A complete answer from the source receipt.");
      return completedStream();
    }, async (fixture) => {
      const timings = [];
      fixture.logStoreEvent = (event, data) => { if (event === "runtime_v2_provider_request_timing") timings.push(data.stage); };
      const result = await request.requestRuntimeV2ProviderOnce({
        live: fixture.live, ports: fixture, command: command(mode), tools: [], textEnvelope: false,
        toolChoice: null, signal: new AbortController().signal,
      });
      assert.equal(timings.includes("first_public_text"), canStream);
      assert.equal(result.visibleText, completedStream().content, "durable intent and action handling still receive the provider response");
    });
  }
});

test("an Execute or Validate draft stays live until admission and cannot survive abort or cleanup", async () => {
  for (const mode of ["execute", "validate"]) {
    const draft = completedStream();
    await withStreamFixture("omlx", (_attempt, callbacks) => {
      callbacks.onRequestDispatched?.()?.();
      callbacks.onPublicText?.(draft.content);
      return draft;
    }, async fixture => {
      const controller = new AbortController();
      let cleanup;
      try {
        const result = await request.requestRuntimeV2ProviderOnce({
          live: fixture.live, ports: fixture, command: { ...command(mode), idempotencyKey: mode },
          tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
          textEnvelope: false, toolChoice: null, signal: controller.signal,
          deferPresentationCleanup: finish => { cleanup = finish; },
        });
        assert.equal(result.canConcludeWithProse, false);
        assert.equal(result.withheldReason, undefined, "admission has not happened yet");
        assert.equal(getCapsuleLiveActivitySnapshot()[0]?.publicCommentary, draft.content);
        assert.equal(typeof cleanup, "function");
        if (mode === "validate") controller.abort();
        else cleanup();
        assert.deepEqual(getCapsuleLiveActivitySnapshot(), []);
        cleanup();
        assert.deepEqual(getCapsuleLiveActivitySnapshot(), []);
      } finally {
        controller.abort();
      }
    });
  }
});

test("native tool commentary survives transport completion until the command settles", async () => {
  const commentary = "I will inspect the entry point before making changes.";
  await withStreamFixture("omlx", (_attempt, callbacks) => {
    callbacks.onRequestDispatched?.()?.();
    callbacks.onPublicText?.("<runtime-v2-tools");
    assert.equal(getCapsuleLiveActivitySnapshot()[0]?.publicCommentary, undefined);
    callbacks.onPublicText?.(commentary);
    assert.equal(getCapsuleLiveActivitySnapshot()[0]?.canCallTools, true);
    assert.equal(getCapsuleLiveActivitySnapshot()[0]?.canConcludeWithProse, false);
    assert.equal(getCapsuleLiveActivitySnapshot()[0]?.publicCommentary, commentary);
    callbacks.onPublicText?.("");
    assert.equal(getCapsuleLiveActivitySnapshot()[0]?.publicCommentary, "");
    callbacks.onPublicText?.(commentary);
    return {
      content: commentary,
      semanticContent: commentary,
      finishReason: "tool_calls",
      toolCalls: [{ id: "read", name: "read_file", arguments: '{"path":"src/main.ts"}' }],
      usage: null,
    };
  }, async (fixture) => {
    let cleanup;
    const controller = new AbortController();
    try {
      const result = await request.requestRuntimeV2ProviderOnce({
        live: fixture.live,
        ports: fixture,
        command: { ...command("execute"), idempotencyKey: "native-action" },
        tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
        textEnvelope: false,
        toolChoice: null,
        signal: controller.signal,
        deferPresentationCleanup: (finish) => { cleanup = finish; },
      });
      assert.equal(result.toolCalls[0]?.name, "read_file");
      assert.equal(getCapsuleLiveActivitySnapshot()[0]?.publicCommentary, commentary);
      assert.equal(typeof cleanup, "function");
      cleanup();
      assert.deepEqual(getCapsuleLiveActivitySnapshot(), []);
    } finally {
      controller.abort();
    }
  });
});

function assertOutboundRecoveryPair(messages, draft) {
  const drafts = messages.filter((message) => message.role === "assistant" && message.content === draft);
  assert.equal(drafts.length, draft === "" ? 0 : 1,
    draft === "" ? "an empty UI ownership boundary carries no outbound protocol data"
      : "the exact nonempty failed draft remains once in wire history");
  const feedbackIndices = messages.flatMap((message, index) =>
    message.role === "system" && message.content.startsWith("[runtime-v2 provider feedback: output_truncated]") ? [index] : []);
  assert.equal(feedbackIndices.length, 1, "one causal feedback entry owns the failed draft");
  const index = feedbackIndices[0];
  if (draft !== "") {
    assert.equal(messages[index - 1], drafts[0], "feedback immediately follows its original assistant draft");
  }
  const authority = messages.slice(index + 1).filter((message) => message.role === "system" && message.content.includes("CURRENT_TOOL_SURFACE:"));
  assert.equal(authority.length, 1, "current phase authority follows the preserved recovery pair");
  return { feedback: messages[index], authority: authority[0] };
}

test("source evidence does not promote a write over further reads on the wire", async () => {
  await withStreamFixture("omlx", completedStream, async (fixture, calls) => {
    fixture.context.runtimeRunIntent = "execute";
    fixture.context.runWorkspace = "/fixture";
    fixture.live.latestProviderRequestSourceCoverage = [{ target: "index.ts", version: "v", complete: true, windows: [] }];
    const tools = ["read_file", "write_file", "grep_search"].map(name => ({
      type: "function", function: { name, description: name, parameters: { type: "object", properties: {} } },
    }));
    await request.requestRuntimeV2ProviderOnce({ live: fixture.live, ports: fixture,
      command: command("execute", { effectPressure: { reason: "source_only_frontier" } }),
      tools, textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
    assert.deepEqual(calls[0].tools.map(t => t.function.name), ["read_file", "write_file", "grep_search"]);
  });
});

test("a requested translation survives the default UI language without spending another model call", async () => {
  const translation = "Please submit the report by Friday.";
  await withStreamFixture("omlx", () => ({ ...completedStream(), content: translation, semanticContent: translation }), async (fixture, calls) => {
    fixture.context.phaseLanguage = "zh";
    fixture.live.messages = [];
    const state = { ...fixture.get(), conversationTurns: [{ id: "turn", userPrompt: "翻译成英文，只给译文。请在周五之前提交报告。" }] };
    fixture.get = () => state;
    const answer = await request.requestRuntimeV2ProviderOnce({ live: fixture.live, ports: fixture, command: command("chat"),
      tools: [], textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
    assert.equal(calls.length, 1);
    assert.equal(answer.visibleText, translation);
    assert.match(calls[0].messages[0].content, /默认.*简体中文.*用户/);
  });
});

for (const surface of ["Chat", "workspace"]) {
test(`${surface} advertises inline previews on the wire and reserves full Canvas schemas for selected delivery`, async () => {
  for (const answerFormat of ["answer", "canvas"]) {
    await withStreamFixture("omlx", completedStream, async (fixture, calls) => {
      fixture.live.messages = [];
      fixture.context.semanticIntent = { answerFormat };
      fixture.context.runtimeRunIntent = surface === "Chat" ? "respond" : "analyze";
      fixture.context.runWorkspace = surface === "Chat" ? null : "/fixture";
      await request.requestRuntimeV2ProviderOnce({ live: fixture.live, ports: fixture, command: command(surface === "Chat" ? "chat" : "analyze"),
        tools: [], textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
      const prompt = calls[0].messages[0].content;
      assert.ok(prompt.includes("present_visual"));
      assert.equal(prompt.includes("[MAIN CANVAS"), answerFormat === "canvas");
      assert.equal(prompt.includes('"view":"structure"'), answerFormat === "canvas");
    });
  }
});

test(`${surface} cold requests preserve decision provenance and carry the shared continuity contract on the wire`, async () => {
  await withStreamFixture("omlx", completedStream, async (fixture, calls) => {
    const conversation = [
      { role: "user", content: "I choose PDF; the budget is undecided." },
      { role: "assistant", content: "I recommend HTML and suggest a $500 budget." },
      { role: "user", content: "Change my format choice to Markdown. The budget remains undecided." },
      { role: "assistant", content: "I will regard $500 as confirmed unless you object." },
      { role: "user", content: "Recall my current choices and continue the discussion.", runtimeTurnId: "turn" },
    ];
    const state = { ...fixture.get(), agentMessages: conversation, conversationTurns: [] };
    fixture.get = () => state;
    fixture.live.messages = [];
    fixture.context.runtimeRunIntent = surface === "Chat" ? "respond" : "analyze";
    fixture.context.runWorkspace = surface === "Chat" ? null : "/fixture";
    const tools = surface === "Chat" ? [] : [{ type: "function", function: { name: "read_file", description: "read", parameters: { type: "object", properties: {} } } }];
    await request.requestRuntimeV2ProviderOnce({ live: fixture.live, ports: fixture, command: command(surface === "Chat" ? "chat" : "analyze"), tools, textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
    const wire = calls[0].messages;
    const contract = wire.find((message) => message.role === "system" && message.content.startsWith("[MAIN RUNTIME V2]"))?.content || "";
    assert.match(contract, /\[CONVERSATION CONTINUITY\]/, "the live system contract must own decision attribution");
    assert.match(contract, /user.*selects.*accepts.*delegates/i);
    assert.match(contract, /suggestions.*assumptions.*inferences/i);
    assert.match(contract, /undecided.*deferred.*pending/i);
    assert.match(contract, /silence.*(?:not|never).*consent/i);
    assert.match(contract, /later user changes.*supersed/i);
    assert.match(contract, /summaries cite the user.*correct mistaken attributions/i);
    assert.equal(wire.filter((message) => typeof message.content === "string" && message.content.includes("[CONVERSATION CONTINUITY]")).length, 1);
    for (const original of conversation) {
      const exact = wire.filter((message) => message.content === original.content);
      assert.equal(exact.length, 1);
      assert.equal(exact[0].role, original.role, "suggestions and false assistant confirmation must not become user decisions");
    }
    assert.equal(calls[0].options.toolChoice, undefined);
  });
});
}

test("closed tool surfaces carry the same reply decision into the live state, ledger and log", async () => {
  for (const [mode, extra, expected] of [
    ["execute", {}, "awaiting_execution_evidence"],
    ["validate", {}, "awaiting_verification"],
    ["execute", { conclusionKind: "read_only" }, undefined],
    ["conclude", {}, undefined],
  ]) {
    await withStreamFixture("ollama", completedStream, async fixture => {
      const logs = [];
      fixture.logStoreEvent = (event, data) => { if (event === "runtime_v2_provider_result") logs.push(data); };
      const result = await emptySurface.requestRuntimeV2ProviderWithEmptySurface({
        ports: fixture, command: command(mode, extra), signal: new AbortController().signal,
      });
      assert.equal(result.withheldReason, expected);
      assert.equal("canConcludeWithProse" in result, false);
      assert.equal("canReportPartial" in result, false);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].withheldReason, expected);
      assert.equal(logs[0].responseChars, completedStream().content.length);
      assert.equal(fixture.live.latestVisibleText, expected ? "" : completedStream().content);
    });
  }
});

test("empty-surface live request retries as a complete answer and includes the failed draft", async () => {
  await withStreamFixture("omlx", (attempt) => attempt === 1 ? truncatedStream() : completedStream(), async (fixture, calls) => {
    const result = await emptySurface.requestRuntimeV2ProviderWithEmptySurface({ ports: fixture, command: command(), signal: new AbortController().signal });
    assert.equal(Object.hasOwn(result, "nextRequestReadBudget"), false, "live estimators and a copy of the prompt cannot enter the ledger");
    assert.equal(Object.hasOwn(result, "reasoningActionScope"), false);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].settings.reasoningRequest, "auto");
    assert.equal(calls[1].settings.reasoningRequest, "off");
    assert.equal(calls[1].maxOutputTokens, 8192);
    assert.deepEqual(calls[1].tools, []);
    const { feedback, authority } = assertOutboundRecoveryPair(calls[1].messages, "##");
    assert.match(feedback.content, /complete.*answer/i);
    assert.doesNotMatch(feedback.content, /Submit exactly one.*tool/);
    assert.match(authority.content, /CURRENT_TOOL_SURFACE: this decision exposes no tools/);
    assert.equal(calls[1].messages.at(-1).role, "user");
    assert.match(calls[1].messages.at(-1).content, /^Tools are closed\. Answer from the available evidence/);
    assert.doesNotMatch(JSON.stringify(calls[1].messages), /rrrrrrrr/);
    assert.equal(result.diagnostics.length, 0);
    assert.equal(fixture.live.latestVisibleText, completedStream().content);
    assert.match(JSON.stringify(fixture.live.messages), /output_truncated/);
  });
});

test("unsupported reasoning controls retain a truncated result and expose feedback to the next request", async () => {
  await withStreamFixture("ollama", truncatedStream, async (fixture, calls) => {
    const input = { ports: fixture, command: command(), signal: new AbortController().signal };
    const result = await emptySurface.requestRuntimeV2ProviderWithEmptySurface(input);
    assert.equal(calls.length, 1, "a provider without a documented toggle must not get an invented recovery control");
    assert.equal(result.diagnostics[0].code, "output_truncated");
    assert.equal(fixture.live.latestVisibleText, "");
    await emptySurface.requestRuntimeV2ProviderWithEmptySurface(input);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].settings.reasoningRequest, "auto");
    assert.match(JSON.stringify(calls[1].messages), /provider feedback: output_truncated/);
    assert.ok(calls[1].messages.some((message) => message.role === "assistant" && message.content === "##"));
  });
});

test("Execute action recovery still submits an advertised tool after a reasoning-only draft", async () => {
  const tool = { type: "function", function: { name: "read_file", description: "read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } };
  await withStreamFixture("omlx", (attempt) => attempt === 1 ? truncatedStream() : { content: "", semanticContent: "", finishReason: "tool_calls", toolCalls: [{ id: "read", name: "read_file", arguments: { path: "src/main.ts" } }], usage: null }, async (fixture, calls) => {
    fixture.context.runtimeRunIntent = "execute";
    const result = await request.requestRuntimeV2ProviderOnce({ live: fixture.live, ports: fixture, command: command("execute"), tools: [tool], textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].options.reasoningOnlyCharLimit, null);
    assert.equal(calls[1].options.reasoningOnlyCharLimit, null, "the same ordinary request recovery must also bypass the adapter default character guard");
    const { feedback, authority } = assertOutboundRecoveryPair(calls[1].messages, "##");
    assert.match(feedback.content, /Submit the next required structured tool call\(s\) now/);
    assert.equal(calls[1].messages.at(-1), authority, "the actual tool surface is the final phase instruction");
    assert.match(authority.content, /CURRENT_TOOL_SURFACE: this decision exposes exactly 1 tool: read_file/);
    assert.equal(calls[1].maxOutputTokens, Math.min(fixture.context.runtimeContextBudget.outputBudget, requestPolicy.RUNTIME_V2_EXECUTION_ACTION_MAX_OUTPUT_TOKENS));
    assert.deepEqual(calls[1].tools, [tool]);
    assert.equal(result.toolCalls[0].name, "read_file");
  });
});

for (const reasoningContent of ["private", undefined]) test(`a direct Execute can recover a reasoning timeout with ${reasoningContent ? "present" : "elided"} reasoning`, async () => {
  const tool = { type: "function", function: { name: "read_file", description: "read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } };
  await withStreamFixture("omlx", attempt => attempt === 1
    ? { content: "", reasoningContent, clientStopReason: "reasoning_only_timeout", toolCalls: [] }
    : { content: "", finishReason: "tool_calls", toolCalls: [{ id: "r", name: "read_file", arguments: { path: "a.ts" } }] },
  async (fixture, calls) => {
    fixture.context.runtimeRunIntent = "execute";
    const input = { live: fixture.live, ports: fixture, tools: [tool], textEnvelope: false, signal: new AbortController().signal };
    const result = await request.requestRuntimeV2ProviderOnce({ ...input, command: command("execute") });
    assert.equal(calls[0].options.reasoningOnlyTimeoutMs, 60_000);
    assert.equal(calls[1].settings.reasoningRequest, "off");
    assert.equal(calls[1].options.reasoningOnlyTimeoutMs, undefined);
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.reasoningActionScope, undefined, "a direct action cannot pin decoding on future tool calls");
    await request.requestRuntimeV2ProviderOnce({ ...input, command: command("execute") });
    await request.requestRuntimeV2ProviderOnce({ ...input, command: command("validate") });
    assert.deepEqual(calls.map(c => c.settings.reasoningRequest), ["auto", "off", "auto", "auto"]);
    assert.deepEqual(calls.slice(2).map(c => c.options.reasoningOnlyTimeoutMs), [60_000, 60_000]);
  });
});

test("ordinary request modes delegate active reasoning to the provider output budget", async () => {
  for (const mode of ["execute", "validate", "chat", "analyze", "conclude"]) {
    await withStreamFixture("omlx", completedStream, async (fixture, calls) => {
      await request.requestRuntimeV2ProviderOnce({ live: fixture.live, ports: fixture, command: command(mode), tools: [], textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
      assert.equal(calls[0].settings.reasoningRequest, "auto");
      assert.equal(calls[0].options.reasoningOnlyCharLimit, null, mode);
      assert.equal(calls[0].options.reasoningOnlyTimeoutMs, undefined, mode);
    });
  }
});

test("client action guards retain canonical recovery and accurately distinguish provider limits", async () => {
  const tool = { type: "function", function: { name: "read_file", description: "read", parameters: { type: "object", properties: {} } } };
  for (const clientStopReason of ["reasoning_char_limit", "action_char_limit"]) {
    await withStreamFixture("omlx", (attempt) => attempt === 1
      ? { content: "", semanticContent: "", finishReason: null, clientStopReason, toolCalls: [], reasoningContent: "r".repeat(4_012), usage: null }
      : { content: "", semanticContent: "", finishReason: "tool_calls", toolCalls: [{ id: "read", name: "read_file", arguments: { path: "a.ts" } }], usage: null }, async (fixture, calls) => {
      fixture.live.messages[2].content = "Inspect the existing source.";
      const canonical = structuredClone(fixture.live.messages);
      const events = [];
      fixture.logStoreEvent = (name, data) => events.push({ name, data });
      const result = await request.requestRuntimeV2ProviderOnce({ live: fixture.live, ports: fixture, command: command("execute", { recoveryPressure: { reason: "empty_response" } }), tools: [tool], textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
      assert.equal(calls.length, 2);
      assert.equal(calls[1].settings.reasoningRequest, "off");
      assert.equal(calls[0].options.reasoningOnlyCharLimit, requestPolicy.RUNTIME_V2_EXECUTION_REASONING_ONLY_CHAR_LIMIT);
      assert.equal(calls[1].options.reasoningOnlyCharLimit, requestPolicy.RUNTIME_V2_EXECUTION_REASONING_ONLY_CHAR_LIMIT);
      assert.deepEqual(calls[1].messages.slice(0, canonical.length), canonical);
      const { feedback } = assertOutboundRecoveryPair(calls[1].messages, "");
      assert.match(feedback.content, /CLIENT_OUTPUT_GUARD_REACHED/);
      assert.match(feedback.content, new RegExp(clientStopReason));
      assert.doesNotMatch(feedback.content, /BUDGET_EXHAUSTED|reached.*token limit/i);
      const event = events.find((item) => item.name === "runtime_v2_provider_reasoning_truncated")?.data;
      assert.equal(event.stopSource, "client_guard");
      assert.equal(event.finishReason, null);
      assert.equal(event.clientStopReason, clientStopReason);
      assert.equal(result.toolCalls[0].name, "read_file");
      assert.deepEqual(result.diagnostics, []);
      assert.deepEqual(fixture.live.messages, [...canonical,
        { role: "assistant", content: "" },
        { role: "system", runtimeSystemOrigin: "main_runtime_v2", content: feedback.content },
      ], "the client guard retains its empty ownership boundary and exact feedback canonically");
    });
  }
});

test("Execute outbound recovery preserves canonical history and the adjacent latest draft/feedback pair", async () => {
  await withStreamFixture("ollama", truncatedStream, async (fixture, calls) => {
    fixture.context.runtimeRunIntent = "execute";
    fixture.live.messages.push({ role: "assistant", content: "OLD_DRAFT_WITHOUT_CURRENT_FEEDBACK" });
    const input = { live: fixture.live, ports: fixture, command: command("execute"), tools: [], textEnvelope: false, toolChoice: null, signal: new AbortController().signal };
    const failed = await request.requestRuntimeV2ProviderOnce(input);
    history.rememberRuntimeV2ProviderResult(fixture, failed, input.command, []);
    const canonical = structuredClone(fixture.live.messages);
    await request.requestRuntimeV2ProviderOnce({ ...input, command: command("execute", { recoveryPressure: { reason: "output_truncated" } }) });
    assert.equal(calls.length, 2);
    const next = calls[1].messages;
    const feedbackIndex = next.findIndex((message) => message.role === "system" && message.content.startsWith("[runtime-v2 provider feedback:"));
    assert.ok(feedbackIndex > 0);
    assert.equal(next[feedbackIndex - 1].role, "assistant");
    assert.equal(next[feedbackIndex - 1].content, "##");
    assert.deepEqual(next.slice(0, canonical.length), canonical, "a roomy recovery request preserves the original transcript");
    assert.equal(next.filter((message) => message.content === "OLD_DRAFT_WITHOUT_CURRENT_FEEDBACK").length, 1, "older history is retained once, without rebinding the latest feedback");
  });
});

test("Chat reasoning recovery permits a complete answer and preserves its web tools", async () => {
  const tool = { type: "function", function: { name: "web_fetch", description: "fetch", parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } } };
  await withStreamFixture("omlx", (attempt) => attempt === 1 ? truncatedStream() : completedStream(), async (fixture, calls) => {
    const result = await request.requestRuntimeV2ProviderOnce({ live: fixture.live, ports: fixture, command: command("chat", { recoveryPressure: { reason: "output_truncated" } }), tools: [tool], textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].settings.reasoningRequest, "off");
    assert.deepEqual(calls[1].tools, [tool]);
    assert.equal(calls[1].maxOutputTokens, 8192);
    assert.match(calls[1].messages.at(-1).content, /complete concise answer/);
    assert.match(calls[1].messages.at(-1).content, /tools remain available/);
    assert.doesNotMatch(calls[1].messages.at(-1).content, /Submit exactly one/);
    assert.equal(result.toolCalls.length, 0);
    assert.equal(result.diagnostics.length, 0);
  });
});

test("visible required-action recovery preserves settings for an adapter without a reasoning toggle", async () => {
  const tool = { type: "function", function: { name: "read_file", description: "read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } };
  await withStreamFixture("ollama", (attempt) => attempt === 1
    ? { content: "visible incomplete action draft", semanticContent: "visible incomplete action draft", finishReason: "length", toolCalls: [], reasoningContent: "", usage: null }
    : { content: "", semanticContent: "", finishReason: "tool_calls", toolCalls: [{ id: "read", name: "read_file", arguments: { path: "src/main.ts" } }], usage: null }, async (fixture, calls) => {
    const result = await request.requestRuntimeV2ProviderOnce({ live: fixture.live, ports: fixture, command: command("execute", { recoveryPressure: { reason: "output_truncated" } }), tools: [tool], textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].settings.reasoningRequest, "auto");
    const { feedback, authority } = assertOutboundRecoveryPair(calls[1].messages, "visible incomplete action draft");
    assert.match(feedback.content, /Submit the next required structured tool call\(s\) now/);
    assert.equal(calls[1].messages.at(-1), authority, "required-action authority follows the causal draft/feedback pair");
    assert.match(authority.content, /exactly 1 tool: read_file.*requires a structured tool call/);
    assert.doesNotMatch(authority.content, /exactly one structured action/);
    assert.equal(calls[1].maxOutputTokens, Math.min(fixture.context.runtimeContextBudget.outputBudget, requestPolicy.RUNTIME_V2_EXECUTION_ACTION_MAX_OUTPUT_TOKENS));
    assert.equal(result.toolCalls[0].name, "read_file");
  });
});

test("ordinary compiler repair reuses its decoding fallback until the compiler findings change", async () => {
  const unity = loadTs("src/lib/runtime-v2/unityRepairLoop.ts");
  const originalDecision = unity.runtimeV2UnityCompilerDecision;
  const tool = { type: "function", function: { name: "read_file", description: "read", parameters: { type: "object", properties: {} } } };
  let compiler = { key: "first-verified-finding", repeated: false };
  unity.runtimeV2UnityCompilerDecision = () => compiler;
  try {
    await withStreamFixture("omlx", (attempt) => attempt === 1 ? truncatedStream() : completedStream(), async (fixture, calls) => {
      const input = { live: fixture.live, ports: fixture, command: command("execute"), tools: [tool], textEnvelope: false, toolChoice: null, signal: new AbortController().signal };
      await request.requestRuntimeV2ProviderOnce(input);
      compiler = { ...compiler, repeated: true };
      await request.requestRuntimeV2ProviderOnce(input);
      compiler = { key: "new-verified-finding", repeated: false };
      await request.requestRuntimeV2ProviderOnce(input);
      assert.deepEqual(calls.map(call => call.settings.reasoningRequest), ["auto", "off", "off", "auto"]);
      assert.ok(calls[2].messages.some(message => message.content.includes("reported the same findings")));
      assert.ok(calls.every(call => call.tools.some(({ function: definition }) => definition.name === "read_file")), "decoding recovery leaves the ordinary tools available");
    });
  } finally {
    unity.runtimeV2UnityCompilerDecision = originalDecision;
  }
});

function executeReplyAggregate(result, phase = "observing") {
  const turn = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submission", turnId: "turn" };
  const run = { sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", runId: "run", parentRunId: null, attemptId: "attempt" };
  const event = (state, type, fields) => ({ schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: state?.nextSequence || 0, eventId: `event-${state?.nextSequence || 0}`, at: (state?.updatedAt || 0) + 1, type, ...fields });
  let state = runtime.transition(null, event(null, "turn.admitted", { turn, strategy: "execute", objective: "The current user request", constraints: [], acceptanceCriteria: ["The authorized effect is verified"], acceptanceCriterionIds: ["criterion-user-objective"], acceptanceEvidenceRequirements: ["behavioral"] }));
  state = runtime.transition(state, event(state, "run.started", { run, phase }));
  const next = runtime.decideNextCommands(state)[0];
  state = runtime.transition(state, event(state, "command.scheduled", { run, command: next }));
  return runtime.transition(state, event(state, "provider.responded", { run, idempotencyKey: next.idempotencyKey, result: { visibleText: "", toolCalls: [], diagnostics: [], ...result } }));
}

function rejectedShellBatch() {
  const toolCalls = [
    { id: "shell", name: "run_command", arguments: { command: "cat > fixture.json << 'EOF'\n{}\nEOF", description: "Create fixture" } },
    { id: "read", name: "read_file", arguments: { path: "view.tsx" } },
  ];
  let state = executeReplyAggregate({ toolCalls });
  const run = state.run.identity;
  const emit = (type, fields) => {
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: state.nextSequence,
      eventId: "event-" + state.nextSequence, at: state.updatedAt + 1, run, type, ...fields });
  };
  for (const call of toolCalls) {
    const next = runtime.decideNextCommands(state)[0];
    assert.equal(next.payload.toolName, call.name);
    emit("command.scheduled", { command: next });
    emit("tool.completed", { idempotencyKey: next.idempotencyKey, status: "blocked", evidence: [],
      failureKind: call.id === "shell" ? "protocol_invalid" : "execution_failed",
      failureReasonCode: call.id === "shell" ? "shell_multiline_command" : "provider_batch_predecessor_failed" });
  }
  const next = runtime.decideNextCommands(state)[0];
  assert.equal(next.kind, "request_model");
  emit("command.scheduled", { command: next });
  return { state, next };
}

test("only an immediate preflight syntax correction qualifies, even with skipped siblings", () => {
  const { immediateShellCorrection } = loadTs("src/store/runtimeV2/executionRecoveryContext.ts");
  const { state, next } = rejectedShellBatch();
  const check = (change = {}, tail = []) => immediateShellCorrection({ ...state,
    events: [...state.events.map(e => e.failureReasonCode === "shell_multiline_command" ? { ...e, ...change } : e), ...tail] }, next);
  for (const failureReasonCode of ["shell_multiline_command", "shell_pathname_expansion", "shell_bracket_test",
    "shell_variable_expansion", "shell_working_directory_change"]) assert.equal(check({ failureReasonCode }), failureReasonCode);
  for (const failureReasonCode of ["shell_workspace_path_escape", "trusted_execution_rejected", "command_exit_nonzero", "command_timed_out"])
    assert.equal(check({ failureReasonCode }), undefined);
  for (const change of [{ failureKind: "not_authorized" }, { receiptOrigin: "replayed" },
    { status: "failed" }, { run: { ...next.run, attemptId: "old" } }]) assert.equal(check(change), undefined);
  for (const type of ["guidance.admitted", "provider.responded", "validation.completed", "tool.completed"])
    assert.equal(check({}, [{ type, run: next.run, status: "succeeded" }]), undefined);
  assert.equal(immediateShellCorrection(state, { ...next, payload: { ...next.payload, mode: "validate" } }), undefined);
});

test("a local auto request immediately corrects a shell syntax error once and retains its native tool history", async () => {
  const { state, next } = rejectedShellBatch();
  const cp = runtime.createRuntimeV2Checkpoint({ revision: state.events.length, aggregate: state, updatedAt: state.updatedAt });
  const tools = loadTs("src/lib/toolSchemas.ts").TOOL_DEFINITIONS.filter(t => ["write_file", "run_command", "read_file"].includes(t.function.name));
  await withStreamFixture("omlx", () => ({ content: "", finishReason: "tool_calls",
    toolCalls: [{ id: "fix", name: "write_file", arguments: { path: "fixture.json", content: "{}" } }] }), async (fixture, calls) => {
    const config = { ...fixture.get(), runtimeV2Checkpoints: runtime.serializeRuntimeV2CheckpointMap({ turn: cp }) };
    fixture.get = () => config;
    fixture.context.runtimeRunIntent = "execute";
    fixture.context.runWorkspace = "/fixture";
    const prepared = [];
    fixture.logStoreEvent = (event, data) => { if (event === "runtime_v2_context_prepared") prepared.push(data); };
    const invoke = cmd => request.requestRuntimeV2ProviderOnce({ live: fixture.live, ports: fixture, command: cmd,
      tools, textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
    const result = await invoke(next);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].settings.reasoningRequest, "off");
    assert.equal(calls[0].settings.preserveAssistantReasoning, true);
    assert.equal(calls[0].options.reasoningOnlyTimeoutMs, undefined);
    assert.equal(calls[0].options.toolChoice, undefined);
    assert.equal(prepared[0].shellInputCorrection, "shell_multiline_command");
    assert.ok(calls[0].messages.some(m => m.role === "system" && m.content.includes("write_file(path, content)")));
    assert.equal(result.toolCalls[0].name, "write_file");
    assert.equal(result.reasoningActionScope, undefined);
    await invoke({ ...next, payload: { mode: "execute" } });
    assert.equal(calls[1].settings.reasoningRequest, "auto");
    assert.ok(calls[1].options.reasoningOnlyTimeoutMs >= 60_000);
    assert.deepEqual(calls[1].tools, calls[0].tools);
    config.config.local.reasoningMode = "on";
    await invoke(next);
    assert.equal(calls[2].settings.localReasoningMode, "on");
    assert.equal(calls[2].settings.reasoningRequest, "auto");
    assert.equal(prepared[2].shellInputCorrection, undefined);
  });
});

test("a cold Execute checkpoint restores its current reply and feedback before the actual request", async () => {
  const reply = "COLD_CANONICAL_REPLY: which core game idea should we discuss first?";
  let aggregate = executeReplyAggregate({ visibleText: reply });
  const next = runtime.decideNextCommands(aggregate)[0];
  aggregate = runtime.transition(aggregate, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: aggregate.nextSequence, eventId: "cold-next-request", at: aggregate.updatedAt + 1, type: "command.scheduled", run: next.run, command: next });
  const checkpoint = runtime.createRuntimeV2Checkpoint({ revision: aggregate.events.length, aggregate, updatedAt: aggregate.updatedAt });
  const tools = [{ type: "function", function: { name: "read_file", description: "read", parameters: { type: "object", properties: {} } } }];
  await withStreamFixture("omlx", completedStream, async (fixture, calls) => {
    const state = { ...fixture.get(), runtimeV2Checkpoints: runtime.serializeRuntimeV2CheckpointMap({ turn: checkpoint }) };
    fixture.get = () => state;
    fixture.context.runtimeRunIntent = "execute";
    fixture.context.runWorkspace = "/fixture";
    fixture.live.messages = [];
    const input = { live: fixture.live, ports: fixture, command: next, tools, textEnvelope: false, toolChoice: null, signal: new AbortController().signal };
    await request.requestRuntimeV2ProviderOnce(input);
    await request.requestRuntimeV2ProviderOnce(input);
    for (const call of calls) {
      const index = call.messages.findIndex((message) => message.role === "system" && message.content.startsWith("[runtime-v2 provider feedback: non_actionable_response]"));
      assert.ok(index > 0, "the persisted latest reply needs its accurate feedback on the first restored wire request");
      assert.equal(call.messages[index - 1].content, reply);
      assert.equal(call.messages.filter((message) => message.role === "assistant" && message.content === reply).length, 1);
      assert.equal(call.options.toolChoice, undefined);
    }
    assert.equal(fixture.live.latestVisibleText, "", "restoration does not accept Execute completion");
  });
});

test("canonical reply restoration cannot cross later work, a different Run, or a request mode boundary", () => {
  const aggregate = executeReplyAggregate({ visibleText: "SUPERSEDED_CANONICAL_REPLY" });
  const next = runtime.decideNextCommands(aggregate)[0];
  const event = (type, fields = {}) => ({ schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: aggregate.nextSequence, eventId: `new-${type}`, at: aggregate.updatedAt + 1, run: next.run, type, ...fields });
  const barriers = [
    event("tool.completed", { status: "failed", evidence: [] }),
    event("validation.completed", { passed: false, evidence: [] }),
    event("observation.recorded", { evidence: { id: "new-source", kind: "source", target: "README.md", version: "v2" } }),
    event("subagent.completed", { status: "failed", jobId: "child", summary: "failed", evidence: [] }),
    event("subagent.handoff_delivered", { jobId: "child", contextEntryId: "context", evidenceIds: [] }),
    event("subagent.handoff_applied", { jobId: "child", evidenceIds: [], source: "provider_result", sourceEventId: "new-answer" }),
    event("command.completed", { status: "failed", idempotencyKey: next.idempotencyKey }),
    event("command.scheduled", { command: { ...next, idempotencyKey: "new-work", kind: "execute_tool" } }),
    event("provider.responded", { idempotencyKey: next.idempotencyKey, result: { visibleText: "", toolCalls: [], diagnostics: [] } }),
    event("phase.changed", { phase: "validating", reason: "new phase" }),
  ];
  for (const barrier of barriers) {
    const fixture = ports();
    fixture.live.messages = [];
    history.restoreRuntimeV2ProviderRecoveryHistory(fixture, { ...aggregate, events: [...aggregate.events, barrier] }, next);
    assert.deepEqual(fixture.live.messages, [], `${barrier.type} must supersede the old reply even with a stale recovery hint`);
  }
  for (const changedCommand of [
    { ...next, run: { ...next.run, runId: "different-run" } },
    { ...next, run: { ...next.run, turnId: "different-turn" } },
    { ...next, payload: { ...next.payload, mode: "validate" } },
  ]) {
    const fixture = ports();
    fixture.live.messages = [];
    history.restoreRuntimeV2ProviderRecoveryHistory(fixture, aggregate, changedCommand);
    assert.deepEqual(fixture.live.messages, []);
  }
});

test("Execute recovery distinguishes a complete no-action reply from empty and rejected protocol output", () => {
  const cases = [
    [{ visibleText: "What is the core game idea you would like to discuss?" }, "non_actionable_response"],
    [{ visibleText: "" }, "empty_response"],
    [{ visibleText: "I will inspect it.", diagnostics: [{ code: "native_tool_calls_invalid", message: "Invalid native arguments", retryable: true }] }, "provider_response_rejected"],
  ];
  for (const phase of ["observing", "validating"]) {
    for (const [result, reason] of cases) {
      const state = executeReplyAggregate(result, phase);
      const next = runtime.decideNextCommands(state)[0];
      assert.equal(next.kind, "request_model");
      assert.equal(next.payload.mode, phase === "validating" ? "validate" : "execute");
      assert.equal(next.payload.recoveryPressure.reason, reason);
      assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), false, "provider prose cannot discharge effect or validation debt");
      assert.equal(state.terminalOutcome, null);
    }
  }
});

for (const mode of ["execute", "validate"]) {
test(`complete ${mode} replies retain causal feedback on the actual wire without forcing a new action`, async () => {
  const tools = ["read_file", "apply_patch"].map((name) => ({ type: "function", function: { name, description: name, parameters: { type: "object", properties: {} } } }));
  const reply = "我有一些设计问题想和你讨论：你最初的核心玩法想法是什么？";
  await withStreamFixture("omlx", completedStream, async (fixture, calls) => {
    fixture.context.runtimeRunIntent = "execute";
    fixture.context.runWorkspace = "/fixture";
    fixture.live.messages = [
      { role: "system", content: "[MAIN RUNTIME V2] instructions" },
      { role: "user", content: "Discuss the game idea before deciding whether to create a document.", runtimeTurnId: "turn" },
      { role: "assistant", content: "", tool_calls: [{ id: "read", type: "function", function: { name: "read_file", arguments: '{"path":"README.md"}' } }] },
      { role: "tool", tool_call_id: "read", content: "READ_FILE_RESULT\npath: README.md\ncontentVersion: source-v1\ntruncated: false\ntotalLines: 1\nreturnedLines: 1-1\n---CONTENT START---\n# Game design workspace\n---CONTENT END---" },
    ];
    const result = { visibleText: reply, toolCalls: [], diagnostics: [] };
    history.rememberRuntimeV2ProviderResult(fixture, result, command(mode), tools);
    assert.equal(fixture.live.latestVisibleText, "", "an incomplete Execute effect cannot be accepted as a final answer");
    assert.equal(fixture.live.messages.at(-2).content, reply);
    assert.match(fixture.live.messages.at(-1).content, /non_actionable_response/);
    const count = fixture.live.messages.length;
    history.rememberRuntimeV2ProviderResult(fixture, result, command(mode), tools);
    assert.equal(fixture.live.messages.length, count, "identical causal pairs coalesce");
    await request.requestRuntimeV2ProviderOnce({ live: fixture.live, ports: fixture, command: command(mode, { recoveryPressure: { schemaVersion: "runtime-v2-provider-recovery.v1", reason: "non_actionable_response", occurrence: 1, stage: "reconsider" }, effectPressure: { reason: "source_only_frontier" } }), tools, textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.toolChoice, undefined, "a complete no-action reply is a soft strategy signal");
    assert.equal(calls[0].maxOutputTokens, Math.min(fixture.context.runtimeContextBudget.outputBudget, requestPolicy.RUNTIME_V2_EXECUTION_ACTION_MAX_OUTPUT_TOKENS));
    assert.equal(requestPolicy.runtimeV2ExecutionProviderOutputTokenLimit(command("validate"), false), requestPolicy.RUNTIME_V2_EXECUTION_VALIDATION_MAX_OUTPUT_TOKENS);
    assert.deepEqual(new Set(calls[0].tools.map((tool) => tool.function.name)), new Set(["read_file", "apply_patch"]));
    const feedbackIndex = calls[0].messages.findIndex((message) => message.role === "system" && message.content.startsWith("[runtime-v2 provider feedback: non_actionable_response]"));
    assert.ok(feedbackIndex > 0);
    assert.equal(calls[0].messages[feedbackIndex - 1].content, reply);
    assert.match(calls[0].messages[feedbackIndex].content, /not empty/i);
    assert.match(calls[0].messages[feedbackIndex].content, /source.*(?:does not|not).*mutation|source.*not.*obligation/i);
    assert.doesNotMatch(JSON.stringify(calls[0].messages), /requires a structured tool call|exactly one structured action|submit the mutation now/i);
  });
});
}

test("direct validation recovery points to finite commands from the admitted project", async () => {
  const { buildProjectBaselineContext } = loadTs("src/lib/projectBaseline.ts");
  const baseline = await buildProjectBaselineContext({ workspace: "/fixture", io: {
    canonicalizeWorkspace: async workspace => workspace,
    listDirectory: async () => [],
    readFile: async ({ path }) => {
      if (path !== "package.json") throw new Error("Missing fixture file");
      return JSON.stringify({ packageManager: "npm@11.0.0", scripts: { test: "node --test", dev: "vite" } });
    },
  } });
  const runCommand = { type: "function", function: { name: "run_command", description: "Run a command", parameters: { type: "object", properties: {} } } };
  await withStreamFixture("omlx", completedStream, async (fixture, calls) => {
    fixture.context.runtimeRunIntent = "execute";
    fixture.context.runWorkspace = "/fixture";
    fixture.context.projectBaselineContext = baseline;
    const next = command("validate", { recoveryPressure: { reason: "non_actionable_response" } });
    const input = { live: fixture.live, ports: fixture, command: next, tools: [runCommand], textEnvelope: false,
      toolChoice: null, signal: new AbortController().signal };
    await request.requestRuntimeV2ProviderOnce(input);
    fixture.context.runWorkspace = "/other-project";
    await request.requestRuntimeV2ProviderOnce(input);
    const guidance = calls[0].messages.at(-1).content;
    assert.match(guidance, /Project validation commands from package\.json: "npm run test"/);
    assert.doesNotMatch(guidance, /npm run dev/);
    assert.equal(calls[0].options.toolChoice, undefined);
    assert.doesNotMatch(calls[1].messages.at(-1).content, /Project validation commands/);

    // An actual compiler receipt and an outstanding validation let the
    // scheduler recover using the workspace's exact, versioned test entry.
    let aggregate = executeReplyAggregate({}, "validating");
    const run = aggregate.run.identity;
    const append = (type, fields) => { aggregate = runtime.transition(aggregate, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, type, run,
      eventId: `validation-${aggregate.nextSequence}`, sequence: aggregate.nextSequence, at: aggregate.updatedAt + 1, ...fields,
    }); };
    const target = "Assets/Fixture.cs";
    const version = `sha256-${"e".repeat(64)}`;
    append("command.scheduled", { command: { run, kind: "execute_tool", phase: "validating", idempotencyKey: "repair-source",
      payload: { toolName: "replace_in_file", arguments: { path: target } } } });
    const mutationSequence = aggregate.nextSequence;
    append("tool.completed", { idempotencyKey: "repair-source", status: "succeeded",
      evidence: [{ id: "repair-version", kind: "mutation", target, version }] });
    append("command.scheduled", { command: { run, kind: "execute_tool", phase: "validating", idempotencyKey: "editor-check",
      payload: { toolName: "unity_compile_project", runtimeOwnedUnityCompile: true, mutationSequence } } });
    append("tool.completed", { idempotencyKey: "editor-check", status: "succeeded", evidence: [],
      modelContent: JSON.stringify({ status: "passed", kind: "csharp", editor: "connected", editorPid: 42, targets: [{ path: target, version }] }) });
    const ordinaryDecision = runtime.decideNextCommands(aggregate)[0];
    append("command.scheduled", { command: ordinaryDecision });
    append("provider.responded", { idempotencyKey: ordinaryDecision.idempotencyKey,
      result: { visibleText: "The compiler passed.", toolCalls: [], diagnostics: [] } });
    fixture.context.runWorkspace = "/fixture";
    const { projectFiniteValidationCommands, projectValidationRecoveryReceipt } = loadTs("src/store/runtimeV2/executionProviderContext.ts");
    const [option] = projectFiniteValidationCommands(fixture);
    const recovered = runtime.decideNextCommands(aggregate, { projectValidationRecovery: option })[0];
    assert.equal(recovered.kind, "execute_validation");
    assert.equal(recovered.payload.toolName, "run_command");
    assert.equal(recovered.payload.arguments.command, "npm run test");
    assert.equal(recovered.payload.projectValidationManifestVersion, option.manifestVersion);
    assert.deepEqual(recovered.payload.validationAuthority.targetPaths, [target]);
    append("command.scheduled", { command: recovered });
    append("validation.completed", { idempotencyKey: recovered.idempotencyKey, passed: false, evidence: [],
      failureKind: "not_executed", failureReasonCode: "not_authorized", mutationBoundarySequence: mutationSequence,
      presentation: { target: "npm run test" } });
    assert.match(projectValidationRecoveryReceipt(aggregate), /not executed \(not_authorized\)/);
    assert.equal(runtime.decideNextCommands(aggregate, { projectValidationRecovery: option })[0].kind, "request_model");
  });
});

test("empty or malformed action recovery keeps its explicit protocol feedback and required tool decoding", () => {
  assert.equal(request.runtimeV2RecoveryRequiresStructuredAction({ reason: "empty_response" }), true);
  assert.equal(request.runtimeV2RecoveryRequiresStructuredAction({ reason: "provider_response_rejected" }), true);
  assert.equal(request.runtimeV2RecoveryRequiresStructuredAction({ reason: "non_actionable_response" }), false);
});

test("a complete Validate reply cannot close inspection solely from recovery occurrence", () => {
  const input = { command: command("validate", { recoveryPressure: { reason: "non_actionable_response", occurrence: 3 } }), effects: {}, sourceCoverage: [] };
  assert.equal(actionWindows.runtimeV2ProviderActionWindowFor(input), null);
  assert.equal(actionWindows.runtimeV2ProviderActionWindowFor({ ...input, command: command("validate", { recoveryPressure: { reason: "empty_response", occurrence: 1 } }) }), null);
  assert.equal(actionWindows.runtimeV2ProviderActionWindowFor({ ...input, effects: { replayedSourceReceiptCountSinceMutation: 1 } }), null, "replay evidence cannot independently revoke safe reads");
});

test("empty protocol feedback preserves canonical ownership while omitting the blank wire boundary", async () => {
  const tools = [{ type: "function", function: { name: "read_file", description: "read", parameters: { type: "object", properties: {} } } }];
  await withStreamFixture("ollama", completedStream, async (fixture, calls) => {
    fixture.context.runtimeRunIntent = "execute";
    fixture.live.messages.push({ role: "assistant", content: "OLDER_UNRELATED_REPLY" });
    const rejected = { visibleText: "", toolCalls: [], diagnostics: [{ code: "native_tool_calls_invalid", message: "Invalid native call arguments; no action executed.", retryable: true }] };
    history.rememberRuntimeV2ProviderResult(fixture, rejected, command("execute"), tools);
    assert.equal(fixture.live.messages.at(-2).role, "assistant");
    assert.equal(fixture.live.messages.at(-2).content, "", "the newest empty response owns this feedback");
    const size = fixture.live.messages.length;
    history.rememberRuntimeV2ProviderResult(fixture, rejected, command("execute"), tools);
    assert.equal(fixture.live.messages.length, size);
    const canonical = structuredClone(fixture.live.messages);
    await request.requestRuntimeV2ProviderOnce({ live: fixture.live, ports: fixture, command: command("execute", { recoveryPressure: { reason: "provider_response_rejected", occurrence: 1, stage: "reconsider" } }), tools, textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
    assert.equal(calls[0].options.toolChoice, "required");
    const index = calls[0].messages.findIndex((message) => message.role === "system" && message.content.startsWith("[runtime-v2 provider feedback: native_tool_calls_invalid]"));
    assert.ok(index > 0);
    const projectedCanonical = [...canonical.slice(0, -2), canonical.at(-1)];
    assert.deepEqual(calls[0].messages.slice(0, projectedCanonical.length), projectedCanonical,
      "only this known empty UI boundary is omitted from the outbound copy");
    assert.equal(calls[0].messages.filter((message) => message.role === "system" && message.content === canonical.at(-1).content).length, 1);
    assert.ok(calls[0].messages.slice(index + 1).some((message) => message.role === "system" && message.content.includes("CURRENT_TOOL_SURFACE:")));
    assert.equal(calls[0].messages.filter((message) => message.content === "OLDER_UNRELATED_REPLY").length, 1, "retain earlier history once while the empty newest response owns its feedback");
    assert.deepEqual(fixture.live.messages, canonical, "the original empty response still owns canonical feedback");
  });
});

test("provider feedback only coalesces an identical response and feedback pair", () => {
  const live = types.createRuntimeV2LiveExecutionState();
  for (const pair of [{ visibleText: "first reply", feedback: "first feedback" }, { visibleText: "second reply", feedback: "first feedback" }, { visibleText: "second reply", feedback: "different feedback" }]) {
    history.appendRuntimeV2ProviderFeedbackHistory(live, { code: "non_actionable_response", ...pair });
  }
  assert.equal(live.messages.length, 6);
  history.appendRuntimeV2ProviderFeedbackHistory(live, { code: "non_actionable_response", visibleText: "second reply", feedback: "different feedback" });
  assert.equal(live.messages.length, 6);
});

test("the outbound transcript omits superseded no-action drafts with identical feedback", async () => {
  await withStreamFixture("omlx", completedStream, async (fixture, calls) => {
    fixture.context.runtimeRunIntent = "execute";
    for (const visibleText of ["Obsolete first summary", "Obsolete second summary", "Latest summary"]) {
      history.rememberRuntimeV2ProviderResult(fixture, {
        visibleText, toolCalls: [], diagnostics: [],
      }, command("validate"));
    }
    const canonical = structuredClone(fixture.live.messages);
    await request.requestRuntimeV2ProviderOnce({
      live: fixture.live, ports: fixture, command: command("validate"), tools: [],
      textEnvelope: false, toolChoice: null, signal: new AbortController().signal,
    });
    const wire = calls[0].messages;
    assert.equal(wire.some(message => String(message.content).startsWith("Obsolete ")), false);
    assert.equal(wire.filter(message => message.content === "Latest summary").length, 1);
    assert.deepEqual(fixture.live.messages, canonical);
  });
});

test("a truly empty Execute reply retains its own feedback and required decoding on the actual wire", async () => {
  const tools = [{ type: "function", function: { name: "read_file", description: "read", parameters: { type: "object", properties: {} } } }];
  await withStreamFixture("ollama", completedStream, async (fixture, calls) => {
    fixture.context.runtimeRunIntent = "execute";
    history.rememberRuntimeV2ProviderResult(fixture, { visibleText: "", toolCalls: [], diagnostics: [] }, command("execute"), tools);
    assert.equal(fixture.live.messages.at(-2).content, "");
    assert.match(fixture.live.messages.at(-1).content, /empty_response/);
    const canonical = structuredClone(fixture.live.messages);
    await request.requestRuntimeV2ProviderOnce({ live: fixture.live, ports: fixture, command: command("execute", { recoveryPressure: { reason: "empty_response", occurrence: 1, stage: "reconsider" } }), tools, textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
    assert.equal(calls[0].options.toolChoice, "required");
    const index = calls[0].messages.findIndex((message) => message.role === "system" && message.content.startsWith("[runtime-v2 provider feedback: empty_response]"));
    assert.ok(index > 0);
    const projectedCanonical = [...canonical.slice(0, -2), canonical.at(-1)];
    assert.deepEqual(calls[0].messages.slice(0, projectedCanonical.length), projectedCanonical);
    assert.equal(calls[0].messages.filter((message) => message.role === "system" && message.content === canonical.at(-1).content).length, 1);
    assert.ok(calls[0].messages.slice(index + 1).some((message) => message.role === "system" && message.content.includes("CURRENT_TOOL_SURFACE:")));
    assert.match(calls[0].messages[index].content, /no visible reply and no structured tool action/);
    assert.deepEqual(fixture.live.messages, canonical, "canonical empty ownership remains intact");
  });
});

test("repeated complete no-action replies keep the canonical recovery lease and never create acceptance", () => {
  let state = executeReplyAggregate({ visibleText: "An essential user decision is still missing." });
  const first = runtime.deriveRuntimeV2ProviderRecoveryWindow(state);
  for (let attempt = 2; attempt <= 3; attempt += 1) {
    const next = runtime.decideNextCommands(state)[0];
    const event = (type, fields) => ({ schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: state.nextSequence, eventId: `repeat-${state.nextSequence}`, at: state.updatedAt + 1, type, ...fields });
    state = runtime.transition(state, event("command.scheduled", { run: next.run, command: next }));
    state = runtime.transition(state, event("provider.responded", { run: next.run, idempotencyKey: next.idempotencyKey, result: { visibleText: "An essential user decision is still missing.", toolCalls: [], diagnostics: [] } }));
  }
  const window = runtime.deriveRuntimeV2ProviderRecoveryWindow(state);
  assert.equal(window.pressure.reason, "non_actionable_response");
  assert.equal(window.pressure.occurrence, 3);
  assert.equal(window.startedAt, first.startedAt, "complete prose does not restart the no-progress lease");
  assert.equal(state.terminalOutcome, null, "no fixed repetition count accepts or terminates the Run");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), false);
  const lease = runtime.advanceRuntimeV2ProviderRecoveryStallLease({ current: null, pressure: window.pressure, startedAt: window.startedAt, now: window.startedAt });
  assert.equal(runtime.runtimeV2ProviderRecoveryStallExpired(lease, window.startedAt + runtime.RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS), true, "the existing stall boundary still prevents indefinite no-progress recovery");
});

test("the final validation recovery hands off a verified source-only project once", () => {
  const version = "sha256-" + "a".repeat(64);
  const target = "Assets/MFramework/Core/ServiceBase.cs";
  let state = executeReplyAggregate({
    toolCalls: [{ id: "edit", name: "replace_in_file", arguments: { path: target } }],
  }, "acting");
  const run = state.run.identity;
  const append = (type, fields) => {
    state = runtime.transition(state, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: state.nextSequence, eventId: `fragment-${state.nextSequence}`,
      at: state.updatedAt + 1, run, type, ...fields,
    });
  };
  const schedule = (options = {}) => {
    const next = runtime.decideNextCommands(state, options)[0];
    append("command.scheduled", { command: next });
    return next;
  };
  const edit = schedule();
  append("tool.completed", { idempotencyKey: edit.idempotencyKey, status: "succeeded",
    evidence: [{ id: "edit-evidence", kind: "mutation", target, version, previousVersion: "absent" }],
  });
  append("phase.changed", { phase: "validating", reason: "mutation_committed" });
  const compile = schedule({ checkUnityCompilation: true });
  append("tool.completed", { idempotencyKey: compile.idempotencyKey, status: "blocked",
    modelContent: JSON.stringify({ status: "project_fragment", kind: "csharp" }), evidence: [],
  });
  assert.equal(outcome.runtimeV2ValidationRecoveryDecision({ aggregate: state, hasProjectValidation: false }), null);
  const summarize = () => {
    const request = schedule();
    assert.equal(request.payload.mode, "validate");
    append("provider.responded", { idempotencyKey: request.idempotencyKey,
      result: { visibleText: "P0 完成。", toolCalls: [], diagnostics: [] },
    });
  };
  summarize();
  const decision = outcome.runtimeV2ValidationRecoveryDecision({ aggregate: state, hasProjectValidation: false });
  assert.equal(decision.resultKind, "partial");
  assert.match(decision.resultReason, /完整工程/);
  assert.equal(outcome.runtimeV2ValidationRecoveryDecision({ aggregate: state, hasProjectValidation: true }), null);
  // If a project validation method exists, its presence does not grant an
  // acceptance receipt or allow the final equivalent retry to run forever.
  summarize();
  summarize();
  summarize();
  assert.match(outcome.runtimeV2ValidationRecoveryDecision({ aggregate: state, hasProjectValidation: true }).pauseMessage, /可核验/);
  append("observation.recorded", { evidence: { id: "new-source", kind: "source", target, version } });
  assert.equal(outcome.runtimeV2ValidationRecoveryDecision({ aggregate: state, hasProjectValidation: true }), null);
});

test("project_fragment validation recovery preserves model finalMarkdown and renders acceptance facts", () => {
  const version = `sha256-${"3".repeat(64)}`;
  const target = "Assets/MFramework/Pool/ObjectPoolManager.cs";
  let state = executeReplyAggregate({
    toolCalls: [{ id: "edit", name: "replace_in_file", arguments: { path: target } }],
  }, "acting");
  const run = state.run.identity;
  const append = (type, fields) => {
    state = runtime.transition(state, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: state.nextSequence, eventId: `pf-${state.nextSequence}`,
      at: state.updatedAt + 1, run, type, ...fields,
    });
  };
  const edit = runtime.decideNextCommands(state)[0];
  append("command.scheduled", { command: edit });
  append("tool.completed", {
    idempotencyKey: edit.idempotencyKey, status: "succeeded", effectKind: "workspace_change",
    evidence: [{ id: "edit-pf", kind: "mutation", target, version, previousVersion: "absent" }],
  });
  append("phase.changed", { phase: "validating", reason: "mutation_committed" });
  const compile = runtime.decideNextCommands(state, { checkUnityCompilation: true })[0];
  append("command.scheduled", { command: compile });
  append("tool.completed", {
    idempotencyKey: compile.idempotencyKey, status: "blocked", failureKind: "target_invalid", failureReasonCode: "unity_project_fragment",
    modelContent: JSON.stringify({ status: "project_fragment", kind: "csharp" }), evidence: [],
  });
  const req = runtime.decideNextCommands(state)[0];
  append("command.scheduled", { command: req });
  append("provider.responded", {
    idempotencyKey: req.idempotencyKey,
    result: { visibleText: "## 修复总结\n已完成 ObjectPoolManager 修复，源码核对一致。", toolCalls: [], diagnostics: [] },
  });
  const decision = outcome.runtimeV2ValidationRecoveryDecision({ aggregate: state, hasProjectValidation: false, language: "zh" });
  assert.equal(decision.resultKind, "partial");
  assert.match(decision.finalMarkdown || "", /已完成 ObjectPoolManager 修复/);
  const projectionMod = loadTs("src/lib/runtime-v2/projection.ts");
  const finalProj = projectionMod.buildRuntimeV2FinalProjection(state, "final-pf", decision.resultKind, decision.resultReason, decision.finalMarkdown, "zh");
  assert.match(finalProj.markdown, /已完成 ObjectPoolManager 修复/);
  assert.match(finalProj.markdown, /验收与交付事实/);
});

test("consecutive reasoning_without_action truncations auto-downgrade reasoning and raise output limit within budget", () => {
  assert.equal(
    requestPolicy.runtimeV2ExecutionProviderOutputTokenLimit(
      command("validate"),
      false,
      { outputBudget: 32_768 },
      null,
      { reasoningActive: true },
    ),
    requestPolicy.RUNTIME_V2_EXECUTION_REASONING_MAX_OUTPUT_TOKENS,
  );
  assert.equal(
    requestPolicy.runtimeV2ExecutionReasoningRequest({
      configured: "auto",
      providerSupportsReasoningToggle: true,
      consecutiveReasoningTruncations: 1,
    }),
    "auto",
  );
  assert.equal(
    requestPolicy.runtimeV2ExecutionReasoningRequest({
      configured: "auto",
      providerSupportsReasoningToggle: true,
      consecutiveReasoningTruncations: 2,
    }),
    "off",
  );
});

test("Editor tasks receive the workspace CLI route without naming a tool, loading every command or requiring MCP", async () => {
  for (const textEnvelope of [false, true]) {
    await withStreamFixture("omlx", completedStream, async (fixture, calls) => {
      fixture.context.runtimeRunIntent = "execute";
      fixture.context.runWorkspace = "/game";
      fixture.context.workspaceMcpSnapshot = {
        workspace: "/game", unityGameViewSupported: true, unityOfficialMcpIssue: "disabled",
        unityCliCatalog: { editorPid: 7812, editorVersion: "6000.7.0f1",
          commands: [{ name: "canvas layout", description: "FULL_EDITOR_CATALOG_ENTRY" }] },
      };
      fixture.live.messages.splice(1, 3, { role: "user", content: "调整开始菜单的按钮间距，在游戏中检查。" });
      const tools = ["run_command", "tool_search"].map(name => ({
        type: "function", function: { name, description: name, parameters: { type: "object", properties: {} } },
      }));
      const input = { live: fixture.live, ports: fixture, command: command("execute"),
        tools, textEnvelope, toolChoice: null, signal: new AbortController().signal };
      await request.requestRuntimeV2ProviderOnce(input);
      const wire = JSON.stringify(calls[0].messages);
      assert.match(wire, /Unity CLI is the primary Editor interface/);
      assert.match(wire, /--project-path \. --pid 7812/);
      assert.match(wire, /tool_search can filter/);
      assert.doesNotMatch(wire, /FULL_EDITOR_CATALOG_ENTRY/);
      await request.requestRuntimeV2ProviderOnce({ ...input, tools: tools.slice(1) });
      assert.doesNotMatch(JSON.stringify(calls[1].messages), /--pid 7812/);
    });
  }
});

test("non_actionable_response recovery suppresses live public prose streaming when prose cannot conclude the turn", async () => {
  await withStreamFixture("omlx", (_count, callbacks) => {
    callbacks.onPublicText?.("Repeated unaccepted report that should not flash in UI");
    return completedStream();
  }, async (fixture) => {
    const tools = [{ type: "function", function: { name: "run_command", description: "run", parameters: { type: "object", properties: {} } } }];
    const cmd = command("validate", {
      recoveryPressure: { schemaVersion: "runtime-v2-provider-recovery.v1", reason: "non_actionable_response", occurrence: 2, stage: "alternative" },
    });
    const publicTexts = [];
    const originalStream = streaming.streamChatCompletion;
    streaming.streamChatCompletion = async (_messages, _settings, callbacks) => {
      publicTexts.push(typeof callbacks.onPublicText === "function");
      callbacks.onPublicText?.("Should not be emitted");
      return completedStream();
    };
    try {
      await request.requestRuntimeV2ProviderOnce({
        live: fixture.live, ports: fixture, command: cmd, tools, textEnvelope: false, toolChoice: null, signal: new AbortController().signal,
      });
      assert.deepEqual(publicTexts, [false]);
    } finally {
      streaming.streamChatCompletion = originalStream;
    }
  });
});

test("output_truncated carries failureReasonCode and pauses after the first failed alternative attempt", () => {
  const err = requestPolicy.runtimeV2ProviderProtocolError({
    ports: ports(),
    command: command("execute"),
    code: "output_truncated",
    requestedToolNames: [],
    allowedToolNames: [],
  });
  assert.equal(err.code, "output_truncated");
  assert.equal(err.failureReasonCode, "output_truncated");

  const runtime = loadTs("src/lib/runtime-v2/index.ts");
  const owner = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submit", turnId: "trunc-turn" };
  const run = { sessionKey: owner.sessionKey, sessionEpoch: owner.sessionEpoch, turnId: owner.turnId, runId: "trunc-run", parentRunId: null, attemptId: "attempt" };
  let state = null;
  const apply = (draft) => {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence, eventId: `tr-${sequence}`, at: (sequence + 1) * 1000, ...draft });
  };
  apply({ type: "turn.admitted", turn: owner, strategy: "execute", objective: "Repair file", constraints: [], acceptanceCriteria: ["Done"] });
  apply({ type: "run.started", run, phase: "acting" });

  const failAttempt = (index, stage) => {
    const idempotencyKey = `req-${index}`;
    apply({ type: "command.scheduled", run, command: { idempotencyKey, run, kind: "request_model", phase: "acting",
      payload: { mode: "execute", ...(stage ? { recoveryPressure: { schemaVersion: "runtime-v2-provider-recovery.v1", reason: "output_truncated", occurrence: index - 1, stage } } : {}) } } });
    apply({ type: "command.completed", run, idempotencyKey, status: "failed", failureReasonCode: "output_truncated" });
  };

  failAttempt(1);
  failAttempt(2, "reconsider");
  failAttempt(3, "reframe");
  const p3 = runtime.deriveRuntimeV2ProviderRecoveryPressure(state);
  assert.equal(p3.reason, "output_truncated");
  assert.equal(p3.stage, "alternative");
  assert.equal(outcome.isPostAlternativeRepetitionStall(state, p3), false);

  failAttempt(4, "alternative");
  const p4 = runtime.deriveRuntimeV2ProviderRecoveryPressure(state);
  assert.equal(p4.reason, "output_truncated");
  assert.equal(p4.stage, "alternative");
  assert.equal(outcome.isPostAlternativeRepetitionStall(state, p4), true, "first failed alternative output_truncated stops immediately");

  const blocker = outcome.runtimeV2ExecutionRecoveryBlocker({
    aggregate: state, pressure: p4, lease: { startedAt: 1000, reason: "output_truncated", latestOccurrence: 4 },
    now: 20_000, language: "zh",
  });
  assert.equal(blocker?.reason, "output_truncated");
  assert.match(blocker?.blocker.message || "", /输出上限/);
});

test("local analyze with tools enables reasoningOnlyTimeoutMs=60000 while no-tool analyze and cloud stay unbounded", async () => {
  const tool = { type: "function", function: { name: "read_file", description: "read", parameters: { type: "object", properties: {} } } };
  await withStreamFixture("omlx", completedStream, async (fixture, calls) => {
    await request.requestRuntimeV2ProviderOnce({
      live: fixture.live, ports: fixture, command: command("analyze"), tools: [tool], textEnvelope: false, toolChoice: null, signal: new AbortController().signal,
    });
    await request.requestRuntimeV2ProviderOnce({
      live: fixture.live, ports: fixture, command: command("analyze"), tools: [], textEnvelope: false, toolChoice: null, signal: new AbortController().signal,
    });
    assert.equal(calls[0].options.reasoningOnlyTimeoutMs, 60_000);
    assert.equal(calls[1].options.reasoningOnlyTimeoutMs, undefined);
  });
  await withStreamFixture("openai", completedStream, async (fixture, calls) => {
    const cloudPorts = {
      ...fixture,
      get: () => ({ agentMessages: [], conversationTurns: [], config: {
        activeProfile: "cloud",
        cloud: { provider: "OpenAI", endpoint: "https://api.openai.com/v1", model: "gpt-5", toolProtocol: "native" },
      } }),
    };
    await request.requestRuntimeV2ProviderOnce({
      live: fixture.live, ports: cloudPorts, command: command("analyze"), tools: [tool], textEnvelope: false, toolChoice: null, signal: new AbortController().signal,
    });
    assert.equal(calls[0].options.reasoningOnlyTimeoutMs, undefined);
  });
});

test("repeated reasoning stalls can carry an admitted tool recovery only within the matching action scope", async () => {
  const tool = { type: "function", function: { name: "read_file", description: "read", parameters: { type: "object", properties: {} } } };
  await withStreamFixture("omlx", attempt => attempt === 1 || attempt === 3
    ? { content: "", clientStopReason: "reasoning_only_timeout", toolCalls: [] }
    : { content: "", finishReason: "tool_calls", toolCalls: [{ id: "r" + attempt, name: "read_file", arguments: { path: "x.ts" } }] },
  async (fixture, calls) => {
    fixture.context.runtimeRunIntent = "execute";
    const input = { live: fixture.live, ports: fixture, tools: [tool], textEnvelope: false, signal: new AbortController().signal };
    const execute = phase => request.requestRuntimeV2ProviderOnce({ ...input, command: { ...command("execute"), phase } });
    const single = await execute("observing");
    assert.equal(single.retry?.reason, "reasoning_only_timeout");
    assert.ok(single.retry.at > 0 && single.retry.elapsedMs >= 0);
    assert.equal(calls[1].settings.preserveAssistantReasoning, calls[0].settings.preserveAssistantReasoning);
    assert.equal(single.reasoningActionScope, undefined);
    const repeated = await execute("observing");
    assert.ok(repeated.reasoningActionScope);
    fixture.live.actionReasoningScope = repeated.reasoningActionScope; // only after actual admission
    const continued = await execute("observing");
    assert.equal(continued.reasoningActionScope, repeated.reasoningActionScope);
    fixture.live.actionReasoningScope = continued.reasoningActionScope;
    await execute("acting");
    assert.deepEqual(calls.map(c => c.settings.reasoningRequest), ["auto", "off", "auto", "off", "off", "auto"]);
  });
  assert.equal(requestPolicy.runtimeV2ExecutionReasoningRequest({ configured: "explicit", providerSupportsReasoningToggle: true,
    consecutiveReasoningTruncations: 2 }), "explicit");
  const live = { consecutiveReasoningTruncations: 0 };
  const original = { live, run: command("execute").run, mode: "execute", directPhase: "acting", eligible: true,
    textEnvelope: false, settings: { model: "current", reasoningRequest: "auto" } };
  for (const patch of [{ guidanceSequence: 14 }, { run: { ...original.run, attemptId: "another" } },
    { settings: { ...original.settings, model: "another" } }, { mode: "validate" }, { textEnvelope: true },
    { settings: { ...original.settings, reasoningRequest: "explicit" } }, { directPhase: undefined }]) {
    requestPolicy.beginRuntimeV2ActionReasoningScope(original);
    live.consecutiveReasoningTruncations = 2;
    live.actionReasoningScope = live.reasoningObservationScope;
    assert.equal(requestPolicy.beginRuntimeV2ActionReasoningScope({ ...original, ...patch }).reuseReasoningFallback, false);
    assert.equal(live.consecutiveReasoningTruncations, 0);
  }
});
