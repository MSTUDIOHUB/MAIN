import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const runtime = load("src/lib/runtime-v2/index.ts");
const { deriveRuntimeV2ProviderEffectFacts: effects } = load("src/store/runtimeV2/executionProviderEffectFacts.ts");
const { boundRuntimeV2ProviderConversation: bound } = load("src/store/runtimeV2/executionProviderDecisionView.ts");
const { restoreRuntimeV2ExecutionHistory: restore } = load("src/store/runtimeV2/executionProviderHistory.ts");
const { createRuntimeV2ExecuteRequestAssembler: assemble } = load("src/store/runtimeV2/executionProviderRequestContext.ts");
const { boundKnowledgeToolResult } = load("src/lib/knowledgeReferences.ts");
const turn = { workspaceKey: "/repo", sessionKey: "s", sessionEpoch: "epoch", clientSubmissionId: "sub", turnId: "turn" };
const run = { ...turn, runId: "run", parentRunId: null, attemptId: "attempt" };
const reference = { kind: "base", kbId: "manual", indexRevision: "1", activationMode: "workspace_active", presetId: "manual" };
const packet = { state: "standby", references: [reference], hits: [], query: "", note: "" };
const hit = (chunkId, text, citation = {}) => ({ text, citation: {
  kbId: "manual", sourceId: "api", sourceRevision: "v1", indexRevision: "1", chunkId, ...citation,
} });
const search = (id, query, hits, fields = {}) => ({ id, name: "knowledge_search", arguments: { query },
  modelContent: JSON.stringify({ query, hits }), ...fields });
const excerpt = (id, chunkId, text) => ({ id, name: "knowledge_get_excerpt",
  arguments: { source_id: "api", chunk_id: chunkId }, modelContent: JSON.stringify(hit(chunkId, text)) });
const inspect = { id: "last", name: "glob_search", arguments: { pattern: "*.ts" }, modelContent: "index.ts" };
const ids = messages => messages.filter(m => m.role === "tool").map(m => m.tool_call_id);
const measure = messages => JSON.stringify(messages).length;
const options = inputBudget => ({ contextLimit: inputBudget + 500, inputBudget, reservedOutputTokens: 500, measureMessages: measure });

function fixture(...batches) {
  let state = null;
  const append = (type, fields) => {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, { type, sequence, eventId: String(sequence), at: sequence,
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, ...(state && { run }), ...fields });
  };
  append("turn.admitted", { turn, strategy: "execute", objective: "Check documentation and update the library",
    knowledgeContext: packet, constraints: [], acceptanceCriteria: [] });
  append("run.started", { phase: "acting" });
  for (const batch of batches) {
    const calls = [batch].flat();
    const key = "req-" + state.nextSequence;
    append("command.scheduled", { command: { kind: "request_model", idempotencyKey: key, phase: "acting", run, payload: { mode: "execute" } } });
    append("provider.responded", { idempotencyKey: key, result: {
      toolCalls: calls.map(({ id, name, arguments: args }) => ({ id, name, arguments: args })), diagnostics: [], visibleText: "",
    } });
    for (const { id, name, arguments: args, ...result } of calls) {
      append("command.scheduled", { command: { kind: "execute_tool", idempotencyKey: id, phase: "acting", run,
        payload: { toolCallId: id, toolName: name, arguments: args } } });
      append("tool.completed", { idempotencyKey: id, status: "succeeded", effectKind: "observation",
        evidence: [{ id: "e-" + id, kind: "tool", target: name, version: "v1" }], ...result });
    }
  }
  const aggregate = runtime.replayRuntimeV2Events(state.events);
  const live = { messages: [{ role: "system", content: "[MAIN RUNTIME V2]" }, { role: "user", content: aggregate.objective.text, runtimeTurnId: turn.turnId }] };
  restore(live, aggregate);
  return { aggregate, messages: live.messages, facts: effects(aggregate) };
}

test("compressed Execute keeps distinct versioned manual results across workspace writes, preserving complete pairs", () => {
  const old = search("first", "Engine.Step", [hit("step", "Step(seconds)")]);
  const latest = search("second", "Engine.Step", [hit("step", "Step(seconds)", { admittedIndexRevision: "1", indexRevision: "2" })]);
  const write = { id: "edit", name: "write_file", arguments: { path: "index.ts", content: "step(1)" },
    modelContent: "changed", effectKind: "workspace_change", evidence: [{ id: "edit-file", kind: "mutation", target: "index.ts", version: "sha256-" + "b".repeat(64) }] };
  const f = fixture(old, [latest, excerpt("detail", "flags", "flags: boolean")], write,
    search("hydrated", "Engine.Draw", [hit("draw", "Draw(texture)", { admittedIndexRevision: "1", indexRevision: "2" })]), inspect);
  const before = structuredClone(f.messages);
  assert.deepEqual(bound(f.messages, options(measure(before)), f.facts), before, "preserve fitting history verbatim");
  const projected = bound(f.messages, options(measure(before) - 1), f.facts);
  assert.deepEqual(ids(projected), ["second", "detail", "edit", "hydrated", "last"]);
  assert.deepEqual(projected.flatMap(m => m.tool_calls?.map(c => c.id) ?? []), ids(projected));
  assert.deepEqual(f.messages, before);
  assert.deepEqual([...f.facts.sourceReadVersionsByToolCallId.keys()], ["edit"]);
});

test("old, failed, replayed, mismatched and omitted knowledge cannot reappear as evidence or lookup hints", () => {
  const wrong = hit("wrong", "STALE-CONTENT", { indexRevision: "old" });
  const missing = boundKnowledgeToolResult({ query: "missing", hits: [hit("absent", "x".repeat(800))] }, [reference], 450);
  const f = fixture(search("obsolete", "STALE-QUERY", [wrong]),
    search("mismatch", "BAD-QUERY", [hit("mismatch", "BAD-TEXT")]),
    search("failed", "FAILED-QUERY", [hit("a", "FAILED-TEXT")], { status: "failed", evidence: [], failureKind: "execution_failed" }),
    search("copy", "REPLAY-QUERY", [hit("c", "REPLAY-TEXT")], { receiptOrigin: "replayed" }),
    search("omitted", "missing", [], { modelContent: missing }),
    search("none", "Unmatched", []), search("duplicate-none", "Unmatched", []), inspect);
  const messages = f.messages.map(m => m.tool_call_id === "mismatch" ? { ...m, content: m.content.replace("BAD-TEXT", "FORGED-TEXT") } : m);
  const output = bound(messages, { ...options(8000), preferWorkset: true }, f.facts);
  assert.deepEqual(ids(output), ["last"]);
  assert.doesNotMatch(JSON.stringify(output), /STALE-|BAD-|FAILED-|FORGED-|REPLAY-|missing/);
  assert.equal(JSON.stringify(output).match(/Unmatched/g)?.length, 1, "an empty search has only a query pointer");
});

test("a bounded search requires the exact admitted reference set and the same Run attempt", () => {
  const query = "DrawLine";
  const extra = { kind: "source", kbId: "notes", sourceId: "article", sourceRevision: "v2" };
  const modelContent = boundKnowledgeToolResult({ query, hits: [hit("line", "DrawLine(a, b)"), hit("other", "large".repeat(300))] },
    [reference, extra], 700);
  assert.equal(JSON.parse(modelContent).hits.length, 1);
  const f = fixture(search("window", query, [], { modelContent }), inspect);
  const optionsWithPressure = { ...options(2400), preferWorkset: true };
  const allowed = { ...f.aggregate, knowledgeContext: { ...packet, references: [extra, reference] } };
  assert.deepEqual(ids(bound(f.messages, optionsWithPressure, effects(allowed))), ["window", "last"]);
  for (const aggregate of [f.aggregate, { ...allowed, run: { ...allowed.run, identity: { ...run, attemptId: "other" } } }]) {
    assert.doesNotMatch(JSON.stringify(bound(f.messages, optionsWithPressure, effects(aggregate))), /DrawLine/);
  }
});

test("only admitted source revisions survive projection and inactive references add nothing", () => {
  const f = fixture(search("a", "OnTick", [hit("tick", "OnTick(delta)")]), inspect);
  const source = { kind: "source", kbId: "manual", sourceId: "api", sourceRevision: "v1" };
  for (const [references, state, expected] of [
    [[source], "retrieved", true], [[{ ...source, sourceRevision: "v2" }], "retrieved", false],
    [[reference], "stale", false], [[reference], "error", false], [[], "standby", false],
  ]) {
    const facts = effects({ ...f.aggregate, knowledgeContext: { ...packet, references, state } });
    const output = bound(f.messages, { ...options(8000), preferWorkset: true }, facts);
    assert.equal(JSON.stringify(output).includes("OnTick"), expected);
  }
});

test("optional lookups use remaining measured input after source, latest results and instructions", () => {
  const read = { id: "source", name: "read_file", arguments: { path: "index.ts" }, modelContent: "export const version = 1;",
    evidence: [{ id: "read", kind: "source", target: "index.ts", version: "sha256-" + "c".repeat(64) }] };
  const f = fixture([search("big", "Render.Frame", [hit("frame", "PRIVATE_API".repeat(700))]),
    excerpt("small", "sync", "Sync()"), read], inspect);
  const request = budget => assemble({
    workspace: "/repo", inputBudget: budget, contextLimit: budget + 500, toolSchemaTokens: 120,
    maxOutputTokens: 500, providerEffectFacts: f.facts, preferWorkset: false, pruneStaleExamplesForAlternativeRecovery: false,
    decisionInstructionFor: coverage => ({ role: "system", content: "verify " + JSON.stringify(coverage) }),
    protocolInstructions: [], visualMessages: [], projectHistory: messages => messages, measureMessages: measure, clearCoverage() {},
  })(f.messages);
  const output = request(2800);
  assert.deepEqual(ids(output.messages), ["small", "source", "last"]);
  assert.deepEqual(output.coverage.map(item => item.target), ["index.ts"]);
  assert.ok(output.tokens <= 2800);
  assert.match(JSON.stringify(output.messages), /Render\.Frame/);
  assert.doesNotMatch(JSON.stringify(output.messages), /PRIVATE_API/);
  const minimal = request(1250);
  assert.deepEqual(ids(minimal.messages), ["source", "last"]);
  assert.ok(minimal.tokens <= 1250);
});

test("a restored Execute request fits the wire budget with multiple batches, repeated results and evicted queries", async () => {
  const { requestRuntimeV2ProviderOnce } = load("src/store/runtimeV2/executionProviderRequest.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
  const streaming = load("src/lib/streaming.ts");
  const original = streaming.streamChatCompletion;
  const { estimateMessagesTokens, estimateTokens } = load("src/lib/contextTrim.ts");
  const batches = Array.from({ length: 12 }, (_, i) => [
    search("search-" + i, "Page-" + i, [hit("page-" + i, "Reference body ".repeat(350))]),
    search("same-" + i, "Repeat", [hit("repeat", "Same excerpt")]),
  ]);
  const { aggregate, messages } = fixture(...batches, inspect);
  const live = createRuntimeV2LiveExecutionState();
  live.messages = messages;
  const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate, revision: aggregate.nextSequence, updatedAt: aggregate.updatedAt });
  const budget = { inputBudget: 6000, contextLimit: 10096, outputBudget: 4096, readWindowChars: 8000 };
  const ports = {
    get: () => ({ config: { activeProfile: "local", local: { endpoint: "http://fixture.invalid", provider: "ollama", model: "test", toolProtocol: "native", contextLimit: budget.contextLimit } },
      runtimeV2Checkpoints: runtime.serializeRuntimeV2CheckpointMap({ turn: checkpoint }), conversationTurns: [], agentMessages: [] }),
    context: { turnId: "turn", runWorkspace: "/repo", phaseLanguage: "en", runtimeRunIntent: "execute", runtimeContextBudget: budget, knowledgeContext: aggregate.knowledgeContext },
    live, logStoreEvent() {},
  };
  const tools = load("src/lib/toolSchemas.ts").buildToolDefinitions([]).filter(tool => tool.function.name.startsWith("knowledge_"));
  let wire;
  streaming.streamChatCompletion = async messages => {
    wire = structuredClone(messages);
    return { content: "Result", semanticContent: "Result", toolCalls: [], finishReason: "stop" };
  };
  try {
    for (const mode of ["execute", "validate"]) {
      const command = { kind: "request_model", idempotencyKey: mode, phase: mode === "execute" ? "acting" : "validating", run, payload: { mode } };
      await requestRuntimeV2ProviderOnce({ live, ports, command, tools, textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
      assert.ok(estimateMessagesTokens(wire) + estimateTokens(JSON.stringify(tools)) <= budget.inputBudget);
      assert.equal(ids(wire).at(-1), "last");
      assert.deepEqual(ids(wire).filter(id => id.startsWith("same-")), ["same-11"]);
      assert.ok(ids(wire).includes("search-11"));
      assert.deepEqual(wire.flatMap(m => m.tool_calls?.map(c => c.id) ?? []), ids(wire));
      assert.ok(wire.some(m => m.role === "system" && m.content.includes("Page-0")));
      assert.deepEqual(live.latestProviderRequestSourceCoverage, []);
      assert.ok(!live.messages.some(m => m.role === "system" && m.content.includes("Page-0")));
    }
  } finally { streaming.streamChatCompletion = original; }
});
