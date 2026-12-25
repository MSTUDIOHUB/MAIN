import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const rt = load("src/lib/runtime-v2/index.ts");
const streaming = load("src/lib/streaming.ts");
const executionTypes = load("src/store/runtimeV2/executionTypes.ts");
const providerRequest = load("src/store/runtimeV2/executionProviderRequest.ts");
const { rejectRuntimeV2UnexpectedProviderTool } = load("src/store/runtimeV2/executionProviderSurfaceRejection.ts");

const turn = {
  workspaceKey: "/repo",
  sessionKey: "session-conclude",
  sessionEpoch: "epoch-conclude",
  turnId: "turn-conclude",
  clientSubmissionId: "sub-conclude",
};
const run = {
  ...turn,
  runId: "run-conclude",
  attemptId: "attempt-conclude",
  parentRunId: null,
};

function toolDef(name) {
  return {
    type: "function",
    function: {
      name,
      description: `Tool ${name}`,
      parameters: { type: "object", properties: { path: { type: "string" } } },
    },
  };
}

function makeAggregate() {
  let state = null;
  let seq = 0;
  const apply = (draft) => {
    state = rt.transition(state, {
      schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: seq,
      eventId: `ev-${seq}`,
      at: 1_000 + seq,
      ...draft,
    });
    seq += 1;
    return state;
  };
  apply({
    type: "turn.admitted",
    turn,
    strategy: "execute",
    objective: "Edit file and verify",
    constraints: [],
    acceptanceCriteria: [],
  });
  apply({ type: "run.started", run, phase: "acting" });
  const editCmd = {
    idempotencyKey: "edit-1",
    run,
    kind: "execute_tool",
    phase: "acting",
    payload: { toolCallId: "edit-1", toolName: "replace_in_file", arguments: { path: "src/app.ts" } },
  };
  apply({ type: "command.scheduled", run, command: editCmd });
  apply({
    type: "tool.completed",
    run,
    idempotencyKey: editCmd.idempotencyKey,
    status: "succeeded",
    effectKind: "workspace_change",
    mutationRequests: [{ operation: "modify", target: "src/app.ts" }],
    evidence: [{
      id: "ev-mut",
      kind: "mutation",
      target: "src/app.ts",
      previousVersion: `sha256-${"1".repeat(64)}`,
      version: `sha256-${"2".repeat(64)}`,
    }],
    presentation: { toolName: "replace_in_file", target: "src/app.ts" },
  });
  apply({ type: "phase.changed", run, phase: "validating", reason: "Check result" });
  const valCmd = {
    idempotencyKey: "val-1",
    run,
    kind: "execute_validation",
    phase: "validating",
    payload: { toolCallId: "val-1", toolName: "run_command", arguments: { command: "pnpm test", cwd: "." } },
  };
  apply({ type: "command.scheduled", run, command: valCmd });
  apply({
    type: "validation.completed",
    run,
    idempotencyKey: valCmd.idempotencyKey,
    passed: true,
    evidence: [{ id: "ev-val", kind: "validation", target: "pnpm test", version: `sha256-${"3".repeat(64)}` }],
    presentation: { toolName: "run_command", target: "pnpm test" },
  });
  return state;
}

function makePorts(live, aggregate, contextBudget = null) {
  const checkpoint = aggregate
    ? rt.createRuntimeV2Checkpoint({ aggregate, revision: aggregate.nextSequence, updatedAt: 1_000 })
    : null;
  return {
    get: () => ({
      agentMessages: [],
      conversationTurns: [],
      runtimeV2Checkpoints: checkpoint ? { [turn.turnId]: checkpoint } : {},
      config: {
        activeProfile: "cloud",
        cloud: {
          endpoint: "https://api.example.invalid/v1",
          apiKey: "test",
          model: "test-model",
          contextLimit: 64_000,
          provider: "openai",
          toolProtocol: "native",
        },
        cloudServers: [],
      },
    }),
    context: {
      turnId: turn.turnId,
      runSessionKey: turn.sessionKey,
      runSessionEpoch: turn.sessionEpoch,
      runWorkspace: "/repo",
      phaseLanguage: "en",
      runtimeContextBudget: contextBudget,
    },
    live,
    nextId: (scope) => `${scope}-1`,
    logStoreEvent: () => {},
  };
}

test("execute conclude preserves wire tools and unmutated message prefix while keeping tools logically closed", async () => {
  const aggregate = makeAggregate();
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.lastExecutedProviderTools = [toolDef("read_file"), toolDef("edit_file")];
  const largeFileBody = `export const data = "${"x".repeat(1200)}";`;
  live.messages = [
    { role: "system", content: "[MAIN RUNTIME V2] instructions" },
    { role: "user", content: "Edit file and verify" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "r1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "src/app.ts" }) } }],
    },
    { role: "tool", tool_call_id: "r1", content: largeFileBody },
  ];
  const executeTools = [toolDef("read_file"), toolDef("replace_in_file"), toolDef("run_command")];
  const captured = [];
  const originalStream = streaming.streamChatCompletion;
  streaming.streamChatCompletion = async (messages, _settings, _callbacks, _signal, tools, _maxTokens, options) => {
    captured.push({ messages, tools, options });
    return {
      content: captured.length === 1 ? "" : "All changes verified.",
      semanticContent: captured.length === 1 ? "" : "All changes verified.",
      visibleText: captured.length === 1 ? "" : "All changes verified.",
      finishReason: "stop",
      toolCalls: [],
      reasoning: null,
      usage: null,
      diagnostics: [],
    };
  };

  try {
    const ports = makePorts(live, aggregate);
    await providerRequest.requestRuntimeV2ProviderOnce({
      live,
      ports,
      command: { idempotencyKey: "req-exec", phase: "acting", run, payload: { mode: "execute" } },
      tools: executeTools,
      textEnvelope: false,
      toolChoice: null,
      signal: new AbortController().signal,
    });
    await providerRequest.requestRuntimeV2ProviderOnce({
      live,
      ports,
      command: { idempotencyKey: "req-conclude", phase: "validating", run, payload: { mode: "conclude" } },
      tools: [],
      textEnvelope: false,
      toolChoice: null,
      signal: new AbortController().signal,
    });
    // read_only conclude and recovery retry must still send tools: []
    await providerRequest.requestRuntimeV2ProviderOnce({
      live,
      ports,
      command: { idempotencyKey: "req-conclude-ro", phase: "finalizing", run, payload: { mode: "conclude", conclusionKind: "read_only" } },
      tools: [],
      textEnvelope: false,
      toolChoice: null,
      signal: new AbortController().signal,
    });
    await providerRequest.requestRuntimeV2ProviderOnce({
      live,
      ports,
      command: {
        idempotencyKey: "req-conclude-retry",
        phase: "validating",
        run,
        payload: { mode: "conclude", recoveryPressure: { reason: "empty_response", occurrence: 1, stage: "retry" } },
      },
      tools: [],
      textEnvelope: false,
      toolChoice: null,
      signal: new AbortController().signal,
    });
  } finally {
    streaming.streamChatCompletion = originalStream;
  }

  assert.equal(captured.length, 4);
  const [execReq, concludeReq, readOnlyConcludeReq, retryConcludeReq] = captured;
  assert.deepEqual(concludeReq.tools, executeTools, "execute conclude must keep wire tool schema prefix identical");
  assert.equal(concludeReq.options.toolChoice, undefined, "conclude must not force tool calling");
  assert.deepEqual(readOnlyConcludeReq.tools, [], "read_only conclude must keep tools empty");
  assert.deepEqual(retryConcludeReq.tools, [], "conclude recovery retry must fall back to empty tools");

  // Shared unmutated message prefix (no "[Compacted for conclude ...]" rewriting)
  assert.equal(concludeReq.messages[3].content, execReq.messages[3].content);
  assert.equal(concludeReq.messages[3].content, largeFileBody);
  assert.ok(concludeReq.messages.some((m) => m.role === "system" && String(m.content).includes("[Latest execution receipts for this turn]")));
  assert.equal(concludeReq.messages.at(-1).role, "user");
  assert.match(String(concludeReq.messages.at(-1).content), /Tools are closed/);

  // Stray tool calls during conclude are still rejected (logical tools = [])
  const rejection = rejectRuntimeV2UnexpectedProviderTool({
    ports: makePorts(live, aggregate),
    command: { idempotencyKey: "req-conclude", phase: "validating", run, payload: { mode: "conclude" } },
    tools: [],
    result: {
      visibleText: "",
      diagnostics: [],
      toolCalls: [{ id: "stray-1", name: "run_command", arguments: { command: "rm -rf /" } }],
    },
  });
  assert.ok(rejection, "stray tool call returned during conclude must still be rejected");
  assert.equal(rejection.toolCalls.length, 0);
});

test("execute conclude falls back to compacted conversation when full prefix overflows context budget", async () => {
  const aggregate = makeAggregate();
  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.lastExecutedProviderTools = [toolDef("read_file"), toolDef("edit_file")];
  const hugeBody = `line ${"x".repeat(4_000)}\n`.repeat(3);
  live.messages = [
    { role: "system", content: "[MAIN RUNTIME V2] instructions" },
    { role: "user", content: "Edit file and verify" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "r1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "src/app.ts" }) } }],
    },
    { role: "tool", tool_call_id: "r1", content: hugeBody },
  ];
  let captured = null;
  const originalStream = streaming.streamChatCompletion;
  streaming.streamChatCompletion = async (messages, _settings, _callbacks, _signal, tools) => {
    captured = { messages, tools };
    return {
      content: "Compacted summary.",
      semanticContent: "Compacted summary.",
      visibleText: "Compacted summary.",
      finishReason: "stop",
      toolCalls: [],
      reasoning: null,
      usage: null,
      diagnostics: [],
    };
  };

  try {
    const budget = {
      contextLimit: 2_500,
      inputBudget: 1_800,
      outputBudget: 500,
      preserveAssistantReasoning: false,
    };
    const ports = makePorts(live, aggregate, budget);
    await providerRequest.requestRuntimeV2ProviderOnce({
      live,
      ports,
      command: { idempotencyKey: "req-conclude-overflow", phase: "validating", run, payload: { mode: "conclude" } },
      tools: [],
      textEnvelope: false,
      toolChoice: null,
      signal: new AbortController().signal,
    });
  } finally {
    streaming.streamChatCompletion = originalStream;
  }

  assert.ok(captured, "conclude fallback should complete");
  assert.ok(
    captured.messages.some((m) => typeof m.content === "string" && m.content.includes("[Compacted for conclude")),
    "overflow fallback must compact historical tool payload",
  );
  const receiptCount = captured.messages.filter(
    (m) => m.role === "system" && typeof m.content === "string" && m.content.includes("[Latest execution receipts for this turn]"),
  ).length;
  assert.equal(receiptCount, 1, "conclude acceptance receipt must not be duplicated on fallback");
  assert.deepEqual(captured.tools, [], "overflow fallback must drop wire tools after breaking prefix");
});
