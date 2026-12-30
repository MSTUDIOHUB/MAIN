import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const workspaceRoot = process.cwd();
const cache = new Map();

function loadTs(sourcePath) {
  const normalized = path.resolve(sourcePath);
  if (cache.has(normalized)) return cache.get(normalized);
  const source = fs.readFileSync(normalized, "utf8");
  const localRequire = createRequire(normalized);
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: normalized,
  }).outputText;
  const module = { exports: {} };
  cache.set(normalized, module.exports);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const base = path.resolve(path.dirname(normalized), specifier);
      for (const candidate of [
        base,
        `${base}.ts`,
        path.join(base, "index.ts"),
      ]) {
        if (fs.existsSync(candidate) && candidate.endsWith(".ts")) {
          return loadTs(candidate);
        }
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", output)(
    module.exports,
    module,
    runtimeRequire,
  );
  cache.set(normalized, module.exports);
  return module.exports;
}

const runtime = loadTs(path.join(workspaceRoot, "src/lib/runtime-v2/index.ts"));
const streaming = loadTs(path.join(workspaceRoot, "src/lib/streaming.ts"));
const toolExecutor = loadTs(path.join(workspaceRoot, "src/lib/toolExecutor.ts"));
const readFileWindow = loadTs(path.join(workspaceRoot, "src/lib/readFileWindow.ts"));
const executionTypes = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionTypes.ts"));
const authContext = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionAuthorizationContext.ts"));
const authorization = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionAuthorization.ts"));
const providerPort = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionProviderPort.ts"));
const toolPort = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionToolPort.ts"));
const providerHistory = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionProviderHistory.ts"));
const { pendingCapsuleReply } = loadTs(path.join(workspaceRoot, "src/lib/capsuleModelFeedback.ts"));
const batchBudget = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionBatchReadBudget.ts"));
const providerToolSurface = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/providerToolSurface.ts"));
const contextTrim = loadTs(path.join(workspaceRoot, "src/lib/contextTrim.ts"));

function createTightExecuteFixture(options = {}) {
  const workspace = "/tmp/batch-read-budget-fixture";
  const sessionKey = `${workspace}:1`;
  const turnId = "turn-budget-1";
  const runId = "run-budget-1";
  const turn = {
    workspaceKey: workspace,
    sessionKey,
    sessionEpoch: "epoch-budget-1",
    clientSubmissionId: turnId,
    turnId,
  };
  const run = {
    sessionKey,
    sessionEpoch: turn.sessionEpoch,
    turnId,
    runId,
    parentRunId: null,
    attemptId: runId,
  };

  const objective = options.objective ?? [
    "Refactor the modular Unity framework entrypoints and data config pipeline.",
    ...Array.from({ length: 180 }, (_, idx) => `Requirement item ${idx + 1}: preserve exact namespace contracts across scene, service, loader, and data layers.`),
  ].join("\n");

  const budget = options.budget ?? {
    contextLimit: 32_768,
    inputBudget: 26_215,
    outputBudget: 6_553,
    readWindowChars: 29_491,
    source: "provider_and_memory",
  };

  let state = {
    config: {
      activeProfile: "local",
      language: "en",
      local: {
        provider: "ollama",
        endpoint: "http://127.0.0.1:11434",
        apiKey: "",
        model: "qwen4-fixture",
        contextLimit: budget.contextLimit,
        toolProtocol: "native",
      },
      sessionRecordingEnabled: false,
    },
    currentWorkspace: workspace,
    currentSessionId: 1,
    currentTurnId: turnId,
    autoApproveTools: true,
    skills: [],
    agentMessages: [],
    conversationTurns: [{
      id: turnId,
      clientSubmissionId: turnId,
      userPrompt: objective,
      title: "Tight budget test",
      status: "executing",
      blockIds: [],
    }],
    taskFlow: [],
    runtimeEvents: [],
    runtimeV2Checkpoints: {},
    harnessRunMarker: { sessionKey, turnId, runId, status: "running" },
  };

  const live = executionTypes.createRuntimeV2LiveExecutionState();
  live.authorization = authContext.createRuntimeV2ExecutionAuthorization(state);

  let checkpoint = null;
  let seqId = 0;
  const logs = [];
  const nextId = (scope) => `${scope}-${++seqId}`;

  const ports = {
    get: () => state,
    set: (patch) => {
      state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
    },
    context: {
      turnId,
      uiDisplayTurnId: turnId,
      runScopeKey: workspace,
      runSessionKey: sessionKey,
      runSessionId: 1,
      runSessionEpoch: turn.sessionEpoch,
      runWorkspace: workspace,
      harnessRunId: runId,
      abortCtrl: new AbortController(),
      phaseLanguage: "en",
      effectiveRunIntent: "execute",
      runtimeRunIntent: "execute",
      runtimeContextBudget: budget,
      turnInputContextSignals: {
        imageParts: 0,
        mentionedFilePaths: [],
        attachedFilePaths: [],
        subagentPreference: "allowed",
      },
    },
    live,
    nextId,
    now: () => 1_700_000_000_000 + seqId,
    logStoreEvent: (event, data) => logs.push({ event, data }),
  };

  const controller = new runtime.RuntimeV2Controller(
    {
      checkpoint: {
        load: async () => checkpoint,
        append: async ({ owner, expectedRevision, event }) => {
          const result = runtime.appendRuntimeV2Checkpoint({
            checkpoint,
            owner,
            expectedRevision,
            event,
          });
          if (result.checkpoint) {
            checkpoint = result.checkpoint;
            state = {
              ...state,
              runtimeV2Checkpoints: { ...state.runtimeV2Checkpoints, [turnId]: checkpoint },
            };
          }
          return result;
        },
        commitEmergencyTerminal: async () => ({ disposition: "conflict", envelope: null }),
      },
      provider: providerPort.createRuntimeV2ProviderPort(ports),
      tool: toolPort.createRuntimeV2ToolPort(ports),
      scheduler: { execute: async () => [] },
      projection: { publish: async () => {} },
      clockId: {
        now: ports.now,
        nextId,
        nextIdempotencyKey: ({ run: r, kind }) => `${r.runId}:${kind}:${nextId("idem")}`,
      },
    },
    undefined,
    { abortSignal: ports.context.abortCtrl.signal },
  );

  return {
    turn,
    run,
    objective,
    budget,
    live,
    ports,
    controller,
    logs,
    getState: () => state,
    getCheckpoint: () => checkpoint,
  };
}

function makeLosslessReadPayload(filePath, maxChars, useAstralSource = false) {
  const lines = Array.from({ length: 220 }, (_, idx) => useAstralSource
    ? `// ${"🧪".repeat(80)}\n`
    : `public class Line_${idx + 1} { public int Value_${idx + 1} = ${idx + 1}; }\n`);
  const fullText = lines.join("");
  const contentVersion = `sha256-${crypto.createHash("sha256").update(fullText).digest("hex")}`;
  const totalChars = Array.from(fullText).length;
  const limit = Math.max(1, Math.floor(Number(maxChars) || totalChars));
  // Match the native reader: it counts code points and prefers complete lines.
  let returnedChars = 0;
  let endLine = 0;
  for (const line of lines) {
    const lineChars = Array.from(line).length;
    if (returnedChars + lineChars > limit) break;
    endLine += 1;
    returnedChars += lineChars;
  }
  const characterWindow = endLine === 0;
  const slice = characterWindow
    ? Array.from(lines[0]).slice(0, limit).join("")
    : lines.slice(0, endLine).join("");
  return readFileWindow.formatReadFileWindowPayloadForModel(
    filePath,
    {
      content: slice,
      contentVersion,
      truncated: returnedChars < totalChars,
      totalLines: lines.length,
      totalChars,
      startLine: 1,
      endLine: Math.max(1, endLine),
      returnedChars: characterWindow ? limit : returnedChars,
      ...(characterWindow
        ? { returnedStartChar: 0, returnedEndChar: limit, nextStartChar: limit }
        : endLine < lines.length ? { nextStartLine: endLine + 1 } : {}),
    },
    { path: filePath },
  );
}

test("an Execute draft containing a Canvas diagram stays pending and logs lengths without the reply", async () => {
  const originalStream = streaming.streamChatCompletion;
  const content = [
    "框架关系图", "```present_canvas",
    '{"view":"diagram","title":"模块关系","nodes":[{"id":"a","title":"App"},{"id":"b","title":"Core"}],"edges":[{"from":"a","to":"b"}]}',
    "```",
  ].join("\n");
  streaming.streamChatCompletion = async () => ({
    content, semanticContent: content, visibleText: content, finishReason: "stop", toolCalls: [], diagnostics: [],
  });
  try {
    const f = createTightExecuteFixture({ objective: "Update the implementation and show the module graph in Canvas." });
    await f.controller.admit({
      turn: f.turn, run: f.run, strategy: "execute", objective: f.objective,
      completionRequirement: { kind: "workspace_change" }, constraints: [],
      acceptanceCriteria: ["Update the implementation"], initialPhase: "observing",
    });
    await f.controller.driveOnce();
    const [row] = f.logs.filter(entry => entry.event === "runtime_v2_provider_result");
    assert.equal(row.data.responseChars, content.length);
    assert.equal(row.data.visibleChars, 0);
    assert.equal(row.data.withheldReason, "awaiting_execution_evidence");
    assert.doesNotMatch(JSON.stringify(row.data), /框架关系图|present_canvas/);
    const { aggregate } = f.getCheckpoint();
    assert.deepEqual(pendingCapsuleReply(aggregate, "zh"), {
      commandKey: row.data.commandKey, statusTitle: "回复暂未发布，尚未确认执行结果",
    });
    assert.equal(aggregate.events.some(event => event.type === "turn.completed"), false);
    assert.ok(aggregate.events.some(event => event.type === "soft_signal.observed" && event.signal === "no_tool_call"));
  } finally {
    streaming.streamChatCompletion = originalStream;
  }
});

test("validation logs distinguish pending prose from empty, diagnostic and tool responses", async () => {
  const originalStream = streaming.streamChatCompletion;
  const read = { id: "inspect", type: "function", function: { name: "read_file", arguments: '{"path":"src/example.ts"}' } };
  try {
    for (const [content, extra, expected] of [
      ["PRIVATE_REPORT", {}, "awaiting_verification"],
      ["", {}, undefined],
      ["PRIVATE_REPORT", { protocolViolation: "native_tool_calls_invalid" }, undefined],
      ["PRIVATE_REPORT", { finishReason: "tool_calls", toolCalls: [read] }, undefined],
    ]) {
      streaming.streamChatCompletion = async () => ({
        content, semanticContent: content, finishReason: "stop", toolCalls: [], ...extra,
      });
      const f = createTightExecuteFixture({ objective: "Fix the mapping and test it." });
      await f.controller.admit({
        turn: f.turn, run: f.run, strategy: "execute", objective: f.objective, initialPhase: "validating",
        completionRequirement: { kind: "workspace_change" }, constraints: [], acceptanceCriteria: ["Test the mapping"],
      });
      await f.controller.driveOnce();
      const row = f.logs.find(entry => entry.event === "runtime_v2_provider_result").data;
      assert.equal(row.visibleChars, 0);
      assert.equal(row.withheldReason, expected);
      assert.equal("withheldReason" in row, !!expected);
      assert.doesNotMatch(JSON.stringify(row), /PRIVATE_REPORT/);
      const restored = runtime.normalizeRuntimeV2Checkpoint(JSON.parse(JSON.stringify(f.getCheckpoint())), f.turn);
      const event = restored.aggregate.events.find(item => item.type === "provider.responded");
      assert.equal(event.result.withheldReason, expected);
      assert.deepEqual(pendingCapsuleReply(restored.aggregate, "en"), expected
        ? { commandKey: row.commandKey, statusTitle: "Reply on hold until required checks are complete" }
        : undefined);
    }
  } finally {
    streaming.streamChatCompletion = originalStream;
  }
});

test("accepted prose has no withholding reason", () => {
  const f = createTightExecuteFixture();
  const result = { visibleText: "Verification passed.", toolCalls: [], diagnostics: [] };
  const reason = providerHistory.rememberRuntimeV2ProviderResult(f.ports, result, { payload: { mode: "validate" } }, [], true);
  assert.equal(reason, undefined);
  assert.equal(f.live.latestVisibleText, result.visibleText);
});

const readBatchScenarios = [
  { title: "five large ASCII reads", useAstralSource: false, useSearch: false },
  { title: "five large reads with non-BMP characters", useAstralSource: true, useSearch: false },
  { title: "four large reads and a large grep receipt", useAstralSource: false, useSearch: true },
];

readBatchScenarios.forEach(({ title, useAstralSource, useSearch }) => test(
  `tight inputBudget caps ${title} and dispatches the next request_model`, async () => {
  const originalStream = streaming.streamChatCompletion;
  const originalExecute = toolExecutor.executeTool;
  const originalAuthorize = authorization.authorizeToolForCurrentTurn;

  const dispatches = [];
  const readExecutions = [];
  const files = [
    "Assets/MFramework/Scene/SceneManager.cs",
    "Assets/MFramework/Core/ServiceBase.cs",
    "Assets/MFramework/Scene/SceneTransition.cs",
    "Assets/MFramework/Scene/AddressableLoader.cs",
    "Assets/MFramework/Data/DataConfigManager.cs",
  ];

  streaming.streamChatCompletion = async (messages, _settings, _onChunk, _signal, streamOptions) => {
    dispatches.push({
      messages: structuredClone(messages),
      toolNames: (streamOptions?.tools || []).map((tool) => tool.function.name),
    });
    if (dispatches.length === 1) {
      return {
        content: "",
        semanticContent: "",
        visibleText: "",
        finishReason: "tool_calls",
        toolCalls: files.map((filePath, idx) => ({
          id: `wire-read-${idx + 1}`,
          type: "function",
          function: useSearch && idx === files.length - 1
            ? { name: "grep_search", arguments: JSON.stringify({ path: ".", query: "class" }) }
            : { name: "read_file", arguments: JSON.stringify({ path: filePath }) },
        })),
        reasoning: null,
        usage: { prompt_tokens: 16_000, completion_tokens: 120 },
        diagnostics: [],
      };
    }
    return {
      content: "Analyzed the requested framework files within budget.",
      semanticContent: "Analyzed the requested framework files within budget.",
      visibleText: "Analyzed the requested framework files within budget.",
      finishReason: "stop",
      toolCalls: [],
      reasoning: null,
      usage: { prompt_tokens: 21_000, completion_tokens: 60 },
      diagnostics: [],
    };
  };

  authorization.authorizeToolForCurrentTurn = async () => ({ allowed: true, reason: null });
  toolExecutor.executeTool = async (name, args) => {
    if (name === "read_file") {
      if (args.__raw !== true) readExecutions.push({ path: args.path, max_chars: args.max_chars });
      return makeLosslessReadPayload(args.path, args.__raw === true ? undefined : args.max_chars, useAstralSource);
    }
    if (name === "grep_search") return "Assets/Generated.cs:100:public class Matched { }\n".repeat(500);
    throw new Error(`Unexpected tool ${name}`);
  };

  try {
    // 1A: Tight enough that static readWindowChars / 5 (5,898 chars * 5) would blow inputBudget,
    // so dynamic next-request allocation caps each call below static readWindowChars / 5.
    const f = createTightExecuteFixture({
      objective: [
        "Inspect all five framework files before planning edits.",
        ...Array.from({ length: 216 }, (_, idx) => `Constraint ${idx + 1}: keep MFramework assembly boundaries and scene transition state deterministic.`),
      ].join("\n"),
    });

    await f.controller.admit({
      turn: f.turn,
      run: f.run,
      strategy: "execute",
      objective: f.objective,
      constraints: [],
      acceptanceCriteria: ["Inspect framework sources"],
      initialPhase: "observing",
    });

    assert.equal(await f.controller.driveOnce({ subagentPreference: "allowed", subagentCapacity: 1 }), true);
    assert.equal(dispatches.length, 1);

    const pending = f.getCheckpoint().aggregate.pendingToolCalls;
    assert.equal(pending.length, 5);
    const staticShare = Math.floor(f.budget.readWindowChars / 5);
    for (const call of pending) {
      assert.ok(
        Number.isInteger(call.admittedReadWindowChars) && call.admittedReadWindowChars > 0 && call.admittedReadWindowChars < staticShare,
        `expected dynamic quota (${call.admittedReadWindowChars}) < staticShare (${staticShare})`,
      );
    }

    for (let i = 0; i < pending.length && f.getCheckpoint().aggregate.pendingToolCalls.length; i += 1) {
      assert.equal(await f.controller.driveOnce({ subagentPreference: "allowed", subagentCapacity: 1 }), true);
    }
    const pendingReads = pending.filter((call) => call.name === "read_file");
    assert.equal(readExecutions.length, useSearch ? 4 : 5);
    for (let i = 0; i < pendingReads.length; i += 1) {
      assert.equal(readExecutions[i].max_chars, pendingReads[i].admittedReadWindowChars);
    }

    const cappedToolMessages = f.live.messages.filter(
      (msg) =>
        msg.role === "tool" &&
        typeof msg.content === "string" &&
        msg.content.includes(readFileWindow.READ_FILE_RESULT_MARKER),
    );
    assert.equal(cappedToolMessages.length, pendingReads.length);
    for (const msg of cappedToolMessages) {
      const meta = readFileWindow.extractReadFileWindowMetadata(msg.content);
      assert.ok(meta?.contentVersion?.startsWith("sha256-"), "Test 1A preserves exact contentVersion");
      assert.equal(meta?.truncated, true);
      assert.ok((meta?.nextStartLine ?? 0) > 1 || (meta?.nextStartChar ?? 0) > 0, "Test 1A preserves continuation cursor");
    }
    if (useAstralSource) {
      assert.ok(cappedToolMessages.every((message) => message.content.includes("🧪")));
    }
    if (useSearch) {
      const searchCall = pending.find((call) => call.name === "grep_search");
      const searchReceipt = f.live.messages.find((message) => message.tool_call_id === searchCall.id);
      assert.ok(searchReceipt.content.includes("truncated"));
      assert.ok(searchReceipt.content.length <= searchCall.admittedReadWindowChars);
    }

    assert.equal(
      await f.controller.driveOnce({
        subagentPreference: "allowed",
        subagentCapacity: 1,
        proactiveCollaboration: { available: true, mode: "parallel", candidates: files },
      }),
      true,
    );
    assert.equal(dispatches.length, 2, "next request_model actually reached streamChatCompletion");
    assert.equal(
      f.logs.some((entry) => entry.event === "runtime_v2_provider_context_budget_exceeded"),
      false,
    );
  } finally {
    streaming.streamChatCompletion = originalStream;
    toolExecutor.executeTool = originalExecute;
    authorization.authorizeToolForCurrentTurn = originalAuthorize;
  }
}));

test("independent native workspace reads overlap but enter history and the checkpoint in provider order", { timeout: 12_000 }, async () => {
  const paths = ["src/alpha.ts", "src/beta.ts", "src/gamma.ts"];
  const f = createTightExecuteFixture({ objective: "Inspect the three modules." });
  const originalStream = streaming.streamChatCompletion;
  const originalExecute = toolExecutor.executeTool;
  const originalAuthorize = authorization.authorizeToolForCurrentTurn;
  const started = [], finished = [];
  let release;
  const together = new Promise(resolve => { release = resolve; });
  streaming.streamChatCompletion = async () => ({
    content: "", semanticContent: "", visibleText: "", finishReason: "tool_calls",
    toolCalls: paths.map((file, i) => ({ id: "request-" + i, type: "function",
      function: { name: "read_file", arguments: JSON.stringify({ path: file }) } })),
    diagnostics: [],
  });
  const checks = new Set();
  authorization.authorizeToolForCurrentTurn = async (_input, _name, args) => {
    if (f.getCheckpoint().aggregate.scheduledCommands.length) checks.add(args.path);
    return { allowed: true, reason: null };
  };
  toolExecutor.executeTool = async (name, args) => {
    if (!args.__raw) {
      assert.equal(name, "read_file");
      assert.equal(f.getCheckpoint().aggregate.scheduledCommands.length, 3);
      started.push(args.path);
      if (args.path === paths.at(-1)) release();
      else await together;
      finished.push(args.path);
    }
    return makeLosslessReadPayload(args.path, args.max_chars);
  };
  try {
    await f.controller.admit({ turn: f.turn, run: f.run, strategy: "execute", objective: f.objective,
      constraints: [], acceptanceCriteria: [], initialPhase: "observing" });
    await f.controller.driveOnce();
    const pending = f.getCheckpoint().aggregate.pendingToolCalls;
    assert.deepEqual(pending.map(call => call.arguments.path), paths);
    await f.controller.driveOnce();
    assert.deepEqual(started, paths);
    assert.equal(finished[0], paths.at(-1));
    assert.deepEqual([...checks].sort(), [...paths].sort());
    const ids = pending.map(call => call.id);
    const history = f.live.messages.filter(message => message.role === "tool");
    assert.deepEqual(history.map(message => message.tool_call_id), ids);
    const { aggregate } = f.getCheckpoint();
    const calls = new Map(aggregate.events.filter(e => e.type === "command.scheduled")
      .map(e => [e.command.idempotencyKey, e.command.payload.toolCallId]));
    const results = aggregate.events.filter(e => e.type === "tool.completed");
    assert.deepEqual(results.map(e => calls.get(e.idempotencyKey)), ids);
    assert.deepEqual(results.map(e => e.modelContent), history.map(message => message.content));
    assert.ok(results.every(e => e.status === "succeeded"));
    assert.deepEqual(runtime.replayRuntimeV2Events(aggregate.events), aggregate);
  } finally {
    release();
    streaming.streamChatCompletion = originalStream;
    toolExecutor.executeTool = originalExecute;
    authorization.authorizeToolForCurrentTurn = originalAuthorize;
  }
});

test("a budget cut defers the shell command together with its dependent observation", () => {
  const calls = [
    { id: "read", name: "read_file", arguments: { path: "config.txt" } },
    { id: "command", name: "run_command", arguments: { command: "node scripts/generate-config.mjs" } },
    { id: "search", name: "grep_search", arguments: { query: "GENERATED", path: "config.txt" } },
  ];
  const batch = providerToolSurface.boundRuntimeV2ProviderToolCalls(
    calls, new Set(), new Set(), { allowSequentialEffects: true },
  );
  assert.equal(batch.selection, "sequential_shell_batch");
  const allocation = batchBudget.allocateRuntimeV2BatchReadBudget({
    selectedCalls: batch.accepted,
    discardedCalls: batch.discarded,
    freshReadCalls: new Set(batch.freshReadCalls),
    coveredReadReceipts: new Map(),
    providerResult: {},
    nextRequestReadBudget: {
      inputBudget: 1_100,
      staticReadWindowChars: 2_048,
      protectedAnchorMessages: [],
      measureMessages: contextTrim.estimateMessagesTokens,
      measureNextFixedTokens: () => 0,
    },
    staticReadWindowChars: 2_048,
  });
  assert.deepEqual(allocation.selectedCalls.map(({ id }) => id), ["read"]);
  assert.deepEqual(allocation.discardedCalls.map(({ id }) => id), ["command", "search"]);
});

test("a read that cannot fit its metadata and smallest source window fails before execution", () => {
  const call = { id: "read", name: "read_file", arguments: { path: "Assets/Main.cs" } };
  const input = {
    selectedCalls: [call],
    discardedCalls: [],
    freshReadCalls: new Set(),
    coveredReadReceipts: new Map(),
    providerResult: {},
    nextRequestReadBudget: {
      inputBudget: 580,
      staticReadWindowChars: 2_048,
      protectedAnchorMessages: [],
      measureMessages: contextTrim.estimateMessagesTokens,
      measureNextFixedTokens: () => 0,
    },
    staticReadWindowChars: 2_048,
  };
  assert.equal(batchBudget.allocateRuntimeV2BatchReadBudget({ ...input, estimateOnly: true }).admittedReadWindowChars, 0);
  assert.throws(() => batchBudget.allocateRuntimeV2BatchReadBudget(input), {
    code: "runtime_context_budget_exceeded",
  });
});

test("very tight inputBudget splits 5 parallel large read_file calls with provider_batch_deferred and dispatches the next request_model", async () => {
  const originalStream = streaming.streamChatCompletion;
  const originalExecute = toolExecutor.executeTool;
  const originalAuthorize = authorization.authorizeToolForCurrentTurn;

  const dispatches = [];
  const readExecutions = [];
  const files = [
    "Assets/MFramework/Scene/SceneManager.cs",
    "Assets/MFramework/Core/ServiceBase.cs",
    "Assets/MFramework/Scene/SceneTransition.cs",
    "Assets/MFramework/Scene/AddressableLoader.cs",
    "Assets/MFramework/Data/DataConfigManager.cs",
  ];

  streaming.streamChatCompletion = async (messages, _settings, _onChunk, _signal, streamOptions) => {
    dispatches.push({
      messages: structuredClone(messages),
      toolNames: (streamOptions?.tools || []).map((tool) => tool.function.name),
    });
    if (dispatches.length === 1) {
      return {
        content: "",
        semanticContent: "",
        visibleText: "",
        finishReason: "tool_calls",
        toolCalls: files.map((filePath, idx) => ({
          id: `wire-read-${idx + 1}`,
          type: "function",
          function: {
            name: "read_file",
            arguments: JSON.stringify({ path: filePath }),
          },
        })),
        reasoning: null,
        usage: { prompt_tokens: 19_000, completion_tokens: 120 },
        diagnostics: [],
      };
    }
    return {
      content: "Analyzed the split batch within budget.",
      semanticContent: "Analyzed the split batch within budget.",
      visibleText: "Analyzed the split batch within budget.",
      finishReason: "stop",
      toolCalls: [],
      reasoning: null,
      usage: { prompt_tokens: 23_000, completion_tokens: 60 },
      diagnostics: [],
    };
  };

  authorization.authorizeToolForCurrentTurn = async () => ({ allowed: true, reason: null });
  toolExecutor.executeTool = async (name, args) => {
    if (name === "read_file") {
      if (args.__raw !== true) readExecutions.push({ path: args.path, max_chars: args.max_chars });
      return makeLosslessReadPayload(args.path, args.__raw === true ? undefined : args.max_chars);
    }
    throw new Error(`Unexpected tool ${name}`);
  };

  try {
    // Keep the input tight even without the optional Canvas and contract schemas.
    const f = createTightExecuteFixture({
      budget: { contextLimit: 26_624, inputBudget: 20_071, outputBudget: 6_553, readWindowChars: 29_491, source: "provider_and_memory" },
      objective: [
        "Inspect all five framework files before planning edits.",
        ...Array.from({ length: 280 }, (_, idx) => `Constraint ${idx + 1}: keep MFramework assembly boundaries and scene transition state deterministic.`),
      ].join("\n"),
    });

    await f.controller.admit({
      turn: f.turn,
      run: f.run,
      strategy: "execute",
      objective: f.objective,
      constraints: [],
      acceptanceCriteria: ["Inspect framework sources"],
      initialPhase: "observing",
    });

    // Step 1: Dispatch 1 (request_model -> returns 5 parallel read_file calls)
    assert.equal(await f.controller.driveOnce({ subagentPreference: "allowed", subagentCapacity: 1 }), true);
    assert.equal(dispatches.length, 1);

    const pending = f.getCheckpoint().aggregate.pendingToolCalls;
    assert.ok(pending.length >= 1 && pending.length < 5, `expected batch split under tight budget, got ${pending.length} logs=${JSON.stringify(f.logs)}`);
    for (const call of pending) {
      assert.ok(
        Number.isInteger(call.admittedReadWindowChars) && call.admittedReadWindowChars >= 750,
        `each admitted call persists valid admittedReadWindowChars (${call.admittedReadWindowChars})`,
      );
    }
    const providerEvent = f.getCheckpoint().aggregate.events.find((e) => e.type === "provider.responded");
    const deferredReceipts = providerEvent.result.actionReceipts || [];
    assert.equal(deferredReceipts.length, 5 - pending.length);
    assert.ok(deferredReceipts.every((r) => r.reasonCode === "provider_batch_deferred"));

    // Step 2: Execute every admitted read_file call
    for (let i = 0; i < pending.length && f.getCheckpoint().aggregate.pendingToolCalls.length; i += 1) {
      assert.equal(await f.controller.driveOnce({ subagentPreference: "allowed", subagentCapacity: 1 }), true);
    }
    assert.equal(readExecutions.length, pending.length);
    for (let i = 0; i < pending.length; i += 1) {
      assert.equal(readExecutions[i].max_chars, pending[i].admittedReadWindowChars);
    }

    // Verify lossless READ_FILE_RESULT window with version-consistent continuation cursors in live history
    const toolMessages = f.live.messages.filter(
      (msg) =>
        msg.role === "tool" &&
        typeof msg.content === "string" &&
        msg.content.includes(readFileWindow.READ_FILE_RESULT_MARKER),
    );
    assert.equal(toolMessages.length, pending.length);
    for (const msg of toolMessages) {
      const meta = readFileWindow.extractReadFileWindowMetadata(msg.content);
      assert.ok(meta?.contentVersion?.startsWith("sha256-"), "preserves exact contentVersion");
      assert.equal(meta?.truncated, true);
      assert.ok((meta?.nextStartLine ?? 0) > 1 || (meta?.nextStartChar ?? 0) > 0, "preserves continuation cursor");
    }

    // Step 3: Next request_model MUST assemble without RUNTIME_CONTEXT_BUDGET_EXCEEDED and actually dispatch!
    assert.equal(
      await f.controller.driveOnce({
        subagentPreference: "allowed",
        subagentCapacity: 1,
        proactiveCollaboration: {
          available: true,
          mode: "parallel",
          candidates: files,
        },
      }),
      true,
    );
    assert.equal(dispatches.length, 2, "next request_model actually reached streamChatCompletion");
    assert.equal(
      f.logs.some((entry) => entry.event === "runtime_v2_provider_context_budget_exceeded"),
      false,
    );
  } finally {
    streaming.streamChatCompletion = originalStream;
    toolExecutor.executeTool = originalExecute;
    authorization.authorizeToolForCurrentTurn = originalAuthorize;
  }
});

test("huge run_command output in a tight batch is bounded at model receipt generation and next request dispatches", async () => {
  const originalStream = streaming.streamChatCompletion;
  const originalExecute = toolExecutor.executeTool;
  const originalAuthorize = authorization.authorizeToolForCurrentTurn;

  const dispatches = [];
  const commandArgsSeen = [];

  streaming.streamChatCompletion = async (messages) => {
    dispatches.push(structuredClone(messages));
    if (dispatches.length === 1) {
      return {
        content: "",
        semanticContent: "",
        visibleText: "",
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "wire-cmd-1",
            type: "function",
            function: {
              name: "run_command",
              arguments: JSON.stringify({ command: "npm test", description: "Run workspace test suite" }),
            },
          },
          {
            id: "wire-read-1",
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ path: "Assets/A.cs" }) },
          },
        ],
        reasoning: null,
        usage: { prompt_tokens: 15_000, completion_tokens: 80 },
        diagnostics: [],
      };
    }
    return {
      content: "Tests and file inspection completed.",
      semanticContent: "Tests and file inspection completed.",
      visibleText: "Tests and file inspection completed.",
      finishReason: "stop",
      toolCalls: [],
      reasoning: null,
      usage: { prompt_tokens: 20_000, completion_tokens: 40 },
      diagnostics: [],
    };
  };

  authorization.authorizeToolForCurrentTurn = async () => ({ allowed: true, reason: null });
  toolExecutor.executeTool = async (name, args) => {
    if (name === "run_command") {
      commandArgsSeen.push(structuredClone(args));
      return {
        exitCode: 1,
        success: false,
        stdout: "FAIL_LINE\n".repeat(6_000),
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    }
    if (name === "read_file") {
      return makeLosslessReadPayload(args.path, args.__raw === true ? undefined : args.max_chars);
    }
    throw new Error(`Unexpected tool ${name}`);
  };

  try {
    const f = createTightExecuteFixture({
      objective: [
        "Run the test suite and inspect Assets/A.cs.",
        ...Array.from({ length: 190 }, (_, idx) => `Context note ${idx + 1}: verify failing test assertion output and preserve file anchors.`),
      ].join("\n"),
    });

    await f.controller.admit({
      turn: f.turn,
      run: f.run,
      strategy: "execute",
      objective: f.objective,
      constraints: [],
      acceptanceCriteria: ["Run command and inspect file"],
      initialPhase: "observing",
    });

    assert.equal(await f.controller.driveOnce(), true);
    const pending = f.getCheckpoint().aggregate.pendingToolCalls;
    assert.ok(pending.length >= 1, JSON.stringify({ logs: f.logs, events: f.getCheckpoint()?.aggregate?.events.map(e => e.type) }));
    const cmdCall = pending.find((c) => c.name === "run_command");
    assert.ok(cmdCall?.admittedReadWindowChars > 0);

    for (let i = 0; i < pending.length && f.getCheckpoint().aggregate.pendingToolCalls.length; i += 1) {
      assert.equal(await f.controller.driveOnce(), true);
    }

    assert.equal(commandArgsSeen.length, 1);
    assert.equal(commandArgsSeen[0].max_chars, undefined, "run_command does not receive args.max_chars");
    const cmdToolMsg = f.live.messages.find(
      (msg) => msg.role === "tool" && typeof msg.content === "string" && msg.content.includes("tool.result_window"),
    );
    assert.ok(cmdToolMsg, "huge run_command output is bounded into tool.result_window at receipt generation");
    const strippedCmdPayload = cmdToolMsg.content.replace(/^\[runtime-v2 failed action: [^\]]+\]\n/, "");
    assert.ok(
      strippedCmdPayload.length <= cmdCall.admittedReadWindowChars,
      `run_command tool.result_window payload (${strippedCmdPayload.length}) must fit admittedReadWindowChars (${cmdCall.admittedReadWindowChars})`,
    );
    assert.ok(
      cmdToolMsg.content.length <= cmdCall.admittedReadWindowChars + 160,
      `total run_command receipt (${cmdToolMsg.content.length}) must fit admittedReadWindowChars + failed-action prefix (${cmdCall.admittedReadWindowChars + 160})`,
    );

    // Next request_model dispatches cleanly!
    assert.equal(await f.controller.driveOnce(), true);
    assert.equal(dispatches.length, 2);
    assert.equal(
      f.logs.some((entry) => entry.event === "runtime_v2_provider_context_budget_exceeded"),
      false,
    );
  } finally {
    streaming.streamChatCompletion = originalStream;
    toolExecutor.executeTool = originalExecute;
    authorization.authorizeToolForCurrentTurn = originalAuthorize;
  }
});

test("checkpoint restore mid-batch preserves persisted admittedReadWindowChars without live map", async () => {
  const originalStream = streaming.streamChatCompletion;
  const originalExecute = toolExecutor.executeTool;
  const originalAuthorize = authorization.authorizeToolForCurrentTurn;

  const maxCharsSeen = [];
  streaming.streamChatCompletion = async () => ({
    content: "",
    semanticContent: "",
    visibleText: "",
    finishReason: "tool_calls",
    toolCalls: [
      { id: "c1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "Assets/1.cs" }) } },
      { id: "c2", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "Assets/2.cs" }) } },
      { id: "c3", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "Assets/3.cs" }) } },
    ],
    reasoning: null,
    usage: { prompt_tokens: 15_000, completion_tokens: 80 },
    diagnostics: [],
  });
  authorization.authorizeToolForCurrentTurn = async () => ({ allowed: true, reason: null });
  toolExecutor.executeTool = async (name, args) => {
    if (name === "read_file") {
      if (args.__raw !== true) maxCharsSeen.push({ path: args.path, max_chars: args.max_chars });
      return makeLosslessReadPayload(args.path, args.__raw === true ? undefined : args.max_chars);
    }
    throw new Error(`Unexpected tool ${name}`);
  };

  try {
    const f = createTightExecuteFixture({
      objective: [
        "Inspect Assets/1.cs, Assets/2.cs, and Assets/3.cs.",
        ...Array.from({ length: 170 }, (_, idx) => `Anchor line ${idx + 1}: keep exact tight budget constraints.`),
      ].join("\n"),
    });

    await f.controller.admit({
      turn: f.turn,
      run: f.run,
      strategy: "execute",
      objective: f.objective,
      constraints: [],
      acceptanceCriteria: ["Inspect three files"],
      initialPhase: "observing",
    });

    // Request 1 commits pendingToolCalls with persisted admittedReadWindowChars
    assert.equal(await f.controller.driveOnce(), true);
    const pendingBefore = f.getCheckpoint().aggregate.pendingToolCalls;
    assert.ok(pendingBefore.length >= 2, `expected at least 2 admitted calls, got ${pendingBefore.length}`);
    const persistedQuota = pendingBefore[0].admittedReadWindowChars;
    assert.ok(persistedQuota > 0 && persistedQuota < f.budget.readWindowChars);

    // An older sequential checkpoint has only the first command in flight.
    await f.controller.schedule(runtime.decideNextCommands(f.getCheckpoint().aggregate)[0]);
    assert.equal(await f.controller.resumeScheduled(), true);
    assert.equal(maxCharsSeen.length, 1);
    assert.equal(maxCharsSeen[0].max_chars, persistedQuota);

    const restoredCheckpoint = JSON.parse(JSON.stringify(f.getCheckpoint()));
    const restored = runtime.normalizeRuntimeV2Checkpoint(restoredCheckpoint, f.turn);
    assert.ok(restored, "checkpoint with admittedReadWindowChars deserializes cleanly");
    assert.equal(restored.aggregate.pendingToolCalls[0].admittedReadWindowChars, persistedQuota);

    // Fresh live state (parallelReadCountByToolCallId is completely empty!)
    const freshLive = executionTypes.createRuntimeV2LiveExecutionState();
    assert.equal(freshLive.parallelReadCountByToolCallId.size, 0);
    providerHistory.restoreRuntimeV2ExecutionHistory(freshLive, restored.aggregate);
    const freshPorts = { ...f.ports, live: freshLive };
    const freshToolPort = toolPort.createRuntimeV2ToolPort(freshPorts);

    const nextCommands = runtime.decideNextCommands(restored.aggregate);
    assert.equal(nextCommands.length, 1);
    assert.equal(nextCommands[0].kind, "execute_tool");
    assert.equal(
      nextCommands[0].payload.admittedReadWindowChars,
      persistedQuota,
      "decision forwards persisted admittedReadWindowChars onto scheduled command",
    );

    const receipt = await freshToolPort.execute({
      command: nextCommands[0],
      signal: new AbortController().signal,
    });
    assert.equal(receipt.status, "succeeded");
    assert.equal(maxCharsSeen.length, 2);
    assert.equal(
      maxCharsSeen[1].max_chars,
      persistedQuota,
      "cold restored ToolPort enforces exact persisted admittedReadWindowChars",
    );
  } finally {
    streaming.streamChatCompletion = originalStream;
    toolExecutor.executeTool = originalExecute;
    authorization.authorizeToolForCurrentTurn = originalAuthorize;
  }
});

test("a covered pending read restores its budgeted receipt without another file read", async () => {
  const originalStream = streaming.streamChatCompletion;
  const originalExecute = toolExecutor.executeTool;
  const originalAuthorize = authorization.authorizeToolForCurrentTurn;
  const cachedPath = "Assets/old.cs";
  const reads = [];
  let dispatches = 0;

  streaming.streamChatCompletion = async () => {
    const paths = ++dispatches === 1
      ? [cachedPath]
      : [cachedPath, "Assets/1.cs", "Assets/2.cs", "Assets/3.cs", "Assets/4.cs"];
    return {
      content: "", semanticContent: "", visibleText: "", finishReason: "tool_calls",
      toolCalls: paths.map((filePath, index) => ({
        id: `wire-read-${index}`, type: "function",
        function: { name: "read_file", arguments: JSON.stringify({ path: filePath }) },
      })),
      reasoning: null, usage: { prompt_tokens: 20_000, completion_tokens: 50 }, diagnostics: [],
    };
  };
  authorization.authorizeToolForCurrentTurn = async () => ({ allowed: true, reason: null });
  toolExecutor.executeTool = async (name, args) => {
    assert.equal(name, "read_file");
    if (args.__raw !== true) reads.push(args.path);
    return makeLosslessReadPayload(args.path, Math.min(args.max_chars ?? Infinity, 1_300));
  };

  try {
    const f = createTightExecuteFixture();
    await f.controller.admit({
      turn: f.turn, run: f.run, strategy: "execute", objective: f.objective,
      constraints: [], acceptanceCriteria: [], initialPhase: "observing",
    });
    await f.controller.driveOnce();
    await f.controller.driveOnce();
    await f.controller.driveOnce();
    assert.equal(dispatches, 2);

    const restored = runtime.normalizeRuntimeV2Checkpoint(JSON.parse(JSON.stringify(f.getCheckpoint())), f.turn);
    const [pending] = restored.aggregate.pendingToolCalls;
    const expectedReceipt = f.live.coveredReadToolResults.get(pending.id);
    assert.equal(pending.arguments.path, cachedPath);
    assert.ok(expectedReceipt);
    const [command] = runtime.decideNextCommands(restored.aggregate);
    assert.match(command.payload.reusedReadReceiptDigest, /^[0-9a-f]{64}$/);

    const live = executionTypes.createRuntimeV2LiveExecutionState();
    providerHistory.restoreRuntimeV2ExecutionHistory(live, restored.aggregate);
    assert.equal(live.coveredReadToolResults.size, 0);
    const restoredTools = toolPort.createRuntimeV2ToolPort({ ...f.ports, live });
    const signal = new AbortController().signal;
    const receipt = await restoredTools.execute({ command, signal });
    assert.equal(receipt.status, "succeeded");
    assert.equal(receipt.receiptOrigin, "replayed");
    assert.equal(receipt.modelContent, expectedReceipt);
    assert.deepEqual(receipt.evidence, []);

    const missingLive = executionTypes.createRuntimeV2LiveExecutionState();
    const missingTools = toolPort.createRuntimeV2ToolPort({ ...f.ports, live: missingLive });
    const missing = await missingTools.execute({ command, signal });
    assert.equal(missing.status, "blocked");
    assert.equal(missing.failureReasonCode, "reserved_read_receipt_unavailable");
    assert.deepEqual(reads, [cachedPath]);
  } finally {
    streaming.streamChatCompletion = originalStream;
    toolExecutor.executeTool = originalExecute;
    authorization.authorizeToolForCurrentTurn = originalAuthorize;
  }
});

test("provider and tool ports deliver a document readback and keep the complete natural answer", async () => {
  const preflight = loadTs("src/store/runtimeV2/executionMutationPreflight.ts");
  const originalPrepare = preflight.prepareRuntimeV2Mutation;
  const originalStream = streaming.streamChatCompletion;
  const originalExecute = toolExecutor.executeTool;
  const originalAuthorize = authorization.authorizeToolForCurrentTurn;
  const path = "Docs/guide.md";
  const content = "# Usage\nSee the manual 🚀\n";
  const version = "sha256-" + crypto.createHash("sha256").update(content).digest("hex");
  const report = "稿".repeat(1339);
  const prompts = [];
  const actions = [
    ["write_file", { path, content }],
    ["update_tasks", { tasks: [{ title: "Write the guide", status: "completed", kind: "change", targets: [path] },
      { title: "Check the guide", status: "completed", kind: "verify" }] }],
    ["read_file", { path, view: "source" }],
  ];
  streaming.streamChatCompletion = async messages => {
    const action = actions[prompts.length];
    prompts.push(messages.map(item => item.content).join("\n"));
    if (!action) return { content: report, semanticContent: report, finishReason: "stop", toolCalls: [], diagnostics: [] };
    const [name, args] = action;
    return { content: "", semanticContent: "", finishReason: "tool_calls", diagnostics: [],
      toolCalls: [{ id: name + "-1", type: "function", function: { name, arguments: JSON.stringify(args) } }] };
  };
  authorization.authorizeToolForCurrentTurn = async () => ({ allowed: true });
  preflight.prepareRuntimeV2Mutation = async () => ({ allowed: true, writeFileTarget: { path, exists: false } });
  toolExecutor.executeTool = async (name, args) => {
    assert.equal(args.path, path);
    if (name === "write_file") return JSON.stringify({ success: true, changedPaths: [path],
      mutationVersions: [{ path, version, previousVersion: "deleted" }] });
    assert.equal(name, "read_file");
    return readFileWindow.ensureVersionedReadFileResultForModel(path, content, version);
  };
  try {
    const f = createTightExecuteFixture({ objective: "Write a usage guide at " + path });
    await f.controller.admit({ turn: f.turn, run: f.run, strategy: "execute", objective: f.objective,
      completionRequirement: { kind: "workspace_change", documentTargets: [path] }, constraints: [],
      acceptanceCriteria: [f.objective], acceptanceEvidenceRequirements: [null], initialPhase: "acting" });
    for (const [name] of actions) {
      await f.controller.driveOnce();
      assert.equal(f.getCheckpoint().aggregate.pendingToolCalls[0]?.name, name);
      await f.controller.driveOnce();
      const event = f.getCheckpoint().aggregate.events.findLast(item => item.type === "tool.completed");
      assert.equal(event?.status, "succeeded", JSON.stringify(event));
      if (name === "write_file") await f.controller.changePhase("validating", "mutation_committed");
    }
    assert.match(prompts[2], /read_file.*Docs\/guide.md/);
    assert.doesNotMatch(prompts[2], /revise the list with update_tasks/);
    await f.controller.driveOnce();
    const { aggregate } = f.getCheckpoint();
    const row = f.logs.findLast(entry => entry.event === "runtime_v2_provider_result").data;
    assert.equal(row.visibleChars, report.length);
    assert.equal(row.withheldReason, undefined);
    assert.equal(runtime.latestRuntimeV2ProviderConclusionText(aggregate), report);
    assert.equal(runtime.deriveRuntimeV2TerminalAcceptanceFacts(aggregate).documentReadbackVerified, true);
    assert.equal(aggregate.events.some(event => event.type === "validation.completed"), false);
  } finally {
    streaming.streamChatCompletion = originalStream;
    toolExecutor.executeTool = originalExecute;
    authorization.authorizeToolForCurrentTurn = originalAuthorize;
    preflight.prepareRuntimeV2Mutation = originalPrepare;
  }
});

test("a post-load probe changes the next provider request and future reads without resizing the admitted read", async () => {
  const { computeRuntimeContextBudget } = loadTs("src/lib/runtimeContextBudget.ts");
  const { createRuntimeV2BudgetRefresh } = loadTs("src/store/runtimeV2/contextBudgetRefresh.ts");
  const originalStream = streaming.streamChatCompletion;
  const originalExecute = toolExecutor.executeTool;
  const originalAuthorize = authorization.authorizeToolForCurrentTurn;
  const available_bytes = 7.5 * 1024 ** 3;
  const cold = computeRuntimeContextBudget({ configuredContextLimit: 20480, modelLoaded: false, availableMemoryBytes: available_bytes });
  const f = createTightExecuteFixture({ objective: "Inspect both files and compare the two classes.", budget: cold });
  let release;
  const memory = new Promise(resolve => { release = resolve; });
  let probes = 0;
  const config = f.getState().config;
  f.ports.context.contextBudgetRefresh = createRuntimeV2BudgetRefresh({
    config, budget: cold, signal: f.ports.context.abortCtrl.signal, turnId: f.turn.turnId,
    runId: f.run.runId, logStoreEvent: f.ports.logStoreEvent,
  }, {
    getSystemMemory: () => memory,
    requestJson: async () => {
      probes++;
      return { models: [{ name: config.local.model, context_length: 131072 }] };
    },
  });
  const dispatches = [];
  const readCaps = [];
  streaming.streamChatCompletion = async (_messages, settings, _callbacks, _signal, _tools, maxOutputTokens) => {
    dispatches.push([settings.contextLimit, maxOutputTokens]);
    const id = dispatches.length;
    return {
      content: "", semanticContent: "", visibleText: "", finishReason: "tool_calls", diagnostics: [],
      toolCalls: [{ id: "read-" + id, type: "function", function: { name: "read_file",
        arguments: JSON.stringify({ path: "Assets/File" + id + ".cs", view: "source" }) } }],
    };
  };
  authorization.authorizeToolForCurrentTurn = async () => ({ allowed: true, reason: null });
  toolExecutor.executeTool = async (name, args) => {
    assert.equal(name, "read_file");
    if (!args.__raw) readCaps.push(args.max_chars);
    return makeLosslessReadPayload(args.path, args.__raw ? undefined : args.max_chars);
  };
  try {
    await f.controller.admit({
      turn: f.turn, run: f.run, strategy: "execute", objective: f.objective,
      constraints: [], acceptanceCriteria: ["Inspect both classes"], initialPhase: "observing",
    });
    await f.controller.driveOnce();
    const first = f.getCheckpoint().aggregate.pendingToolCalls[0].admittedReadWindowChars;
    assert.equal(probes, 1);
    release({ available_bytes, pressure_level: "normal" });
    await new Promise(resolve => setImmediate(resolve));
    await f.controller.driveOnce();
    assert.deepEqual(readCaps, [first]);
    assert.equal(f.logs.some(row => row.event === "runtime_v2_context_budget_refreshed"), false);
    await f.controller.driveOnce();
    const second = f.getCheckpoint().aggregate.pendingToolCalls[0].admittedReadWindowChars;
    await f.controller.driveOnce();
    assert.deepEqual(dispatches, [[20480, 4096], [49152, 9830]]);
    assert.deepEqual(readCaps, [first, second]);
    assert.ok(second > first);
    assert.equal(f.ports.context.runtimeContextBudget, cold);
    assert.equal(probes, 1);
    assert.equal(f.logs.filter(row => row.event === "runtime_v2_context_budget_refreshed").length, 1);
  } finally {
    streaming.streamChatCompletion = originalStream;
    toolExecutor.executeTool = originalExecute;
    authorization.authorizeToolForCurrentTurn = originalAuthorize;
  }
});
