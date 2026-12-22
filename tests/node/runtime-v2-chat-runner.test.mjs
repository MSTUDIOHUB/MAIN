import test from "node:test";
import assert from "node:assert/strict";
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
  cache.set(normalized, module.exports);
  return module.exports;
}

const { runRuntimeV2ReadOnlyLoop: runRuntimeV2ChatLoop } = loadTs(
  path.join(workspaceRoot, "src/lib/runtime-v2/readOnly.ts"),
);
const { buildRuntimeV2ChatIdentities } = loadTs(
  path.join(workspaceRoot, "src/store/runtimeV2/chatRunner.ts"),
);
const runtime = loadTs(path.join(workspaceRoot, "src/lib/runtime-v2/index.ts"));

const turn = {
  workspaceKey: "/fixture",
  sessionKey: "session-chat",
  sessionEpoch: "epoch-chat",
  clientSubmissionId: "submission-chat",
  turnId: "turn-chat",
};
const run = {
  sessionKey: "session-chat",
  sessionEpoch: "epoch-chat",
  turnId: "turn-chat",
  runId: "run-chat",
  parentRunId: null,
  attemptId: "run-chat",
};

test("global Chat uses the canonical session scope as checkpoint workspace owner", () => {
  const globalScope = "__MAIN_GLOBAL_CHAT__";
  const globalSessionKey = `${globalScope}:42`;
  const identity = buildRuntimeV2ChatIdentities(
    { planLifecycle: null },
    {
      runWorkspace: "",
      runScopeKey: globalScope,
      runSessionKey: globalSessionKey,
      turnId: "turn-global-chat",
      harnessRunId: "run-global-chat",
    },
    {
      id: "turn-global-chat",
      clientSubmissionId: "submission-global-chat",
    },
  );

  assert.equal(identity.turn.workspaceKey, globalScope);
  assert.equal(identity.turn.sessionKey, globalSessionKey);
  assert.equal(identity.run.sessionKey, globalSessionKey);
  assert.equal(identity.run.sessionEpoch, identity.turn.sessionEpoch);

  const admitted = runtime.transition(null, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence: 0,
    eventId: "event-global-chat-admitted",
    at: 100,
    type: "turn.admitted",
    turn: identity.turn,
    strategy: "chat",
    objective: "普通全局聊天",
    constraints: [],
    acceptanceCriteria: [],
  });
  const persisted = runtime.serializeRuntimeV2CheckpointMap(
    {
      [identity.turn.turnId]: runtime.createRuntimeV2Checkpoint({
        revision: 1,
        aggregate: admitted,
        updatedAt: admitted.updatedAt,
      }),
    },
    {
      workspaceKey: globalScope,
      sessionKey: globalSessionKey,
      sessionEpoch: identity.turn.sessionEpoch,
    },
  );

  assert.ok(persisted[identity.turn.turnId]);
});

function harness(providerResults, options = {}) {
  let revision = 0;
  let clock = options.clock ?? 100;
  let ordinal = 0;
  let aggregate = null;
  const projections = [];
  let toolCalls = 0;
  let schedulerCalls = 0;
  let providerCalls = 0;
  const abort = options.abort || new AbortController();
  const ports = {
    checkpoint: {
      async load() { return null; },
      async append({ event }) {
        aggregate = runtime.transition(aggregate, event);
        revision += 1;
        return {
          disposition: "committed",
          checkpoint: {
            schemaVersion: runtime.RUNTIME_V2_CHECKPOINT_SCHEMA_VERSION,
            revision,
            aggregate,
            updatedAt: clock,
          },
        };
      },
    },
    provider: {
      async request() {
        providerCalls += 1;
        const value = providerResults.shift();
        if (value instanceof Error) throw value;
        if (typeof value === "function") return value({ abort, advance: (ms) => { clock += ms; } });
        return value || { visibleText: "", toolCalls: [], diagnostics: [] };
      },
    },
    tool: {
      async execute(input) {
        toolCalls += 1;
        if (options.toolExecute) return options.toolExecute(input);
        throw new Error("tool port must be unreachable");
      },
    },
    scheduler: {
      async execute() {
        schedulerCalls += 1;
        throw new Error("scheduler port must be unreachable");
      },
    },
    projection: {
      async publish(value) { projections.push(value); },
    },
    clockId: {
      now: () => clock,
      nextId: (scope) => `${scope}-${++ordinal}`,
      nextIdempotencyKey: ({ run: owner, kind }) => `${owner.runId}:${kind}:${++ordinal}`,
    },
  };
  return {
    abort,
    ports,
    projections,
    read: () => ({ aggregate, providerCalls, toolCalls, schedulerCalls }),
    now: () => clock,
  };
}

test("read-only Chat publishes one final and never reaches effect ports", async () => {
  const testHarness = harness([{
    visibleText: "这是完整的只读回答。",
    toolCalls: [],
    diagnostics: [],
  }]);
  const result = await runRuntimeV2ChatLoop({
    ports: testHarness.ports,
    turn,
    run,
    objective: "解释这个概念",
    signal: testHarness.abort.signal,
    now: testHarness.now,
    deadlineMs: 1_000,
  });
  const state = testHarness.read();
  assert.equal(result.resultKind, "success");
  assert.equal(state.providerCalls, 1);
  assert.equal(state.toolCalls, 0);
  assert.equal(state.schedulerCalls, 0);
  const modelCommand = result.aggregate.events.find((event) =>
    event.type === "command.scheduled" && event.command.kind === "request_model"
  );
  assert.equal(modelCommand?.command.payload.mode, "chat");
  assert.equal(result.aggregate.events.filter((event) => event.type === "run.completed").length, 1);
  assert.equal(result.aggregate.events.filter((event) => event.type === "turn.completed").length, 1);
  assert.equal(
    result.aggregate.events.filter((event) =>
      event.type === "projection.published" && event.audience === "final"
    ).length,
    1,
  );
  const finalProjection = testHarness.projections.find((entry) => entry.audience === "final");
  assert.equal(finalProjection.projection.markdown, "这是完整的只读回答。");
  const liveChatProjection = testHarness.projections.find((entry) =>
    entry.audience === "capsule_live" &&
    entry.projection.markdown === "正在准备模型请求。"
  );
  assert.ok(liveChatProjection);
  const milestones = testHarness.projections.filter((entry) => entry.audience === "chat_milestone");
  assert.equal(milestones.length, 0);
});

test("Chat and Analyze deliver in-flight guidance on a second request in the same Turn", async (t) => {
  const { createRuntimeV2CheckpointPort } = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/checkpointPort.ts"));
  const { createRuntimeV2ProviderPort } = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionProviderPort.ts"));
  const { createRuntimeV2LiveExecutionState } = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executionTypes.ts"));
  const streaming = loadTs(path.join(workspaceRoot, "src/lib/streaming.ts"));

  for (const strategy of ["chat", "analyze"]) {
    await t.test(strategy, async () => {
      const workspace = strategy === "chat" ? "" : "/fixture";
      const owner = strategy === "chat"
        ? { ...turn, workspaceKey: "__MAIN_GLOBAL_CHAT__", sessionKey: "__MAIN_GLOBAL_CHAT__:42" }
        : turn;
      const activeRun = { ...run, sessionKey: owner.sessionKey };
      const objective = "Explain the current behavior.";
      const guidance = "Focus the answer on what happens after cancellation.";
      const finalAnswer = "After cancellation, the active run reaches a terminal state.";
      const testHarness = harness([]);
      let state = {
        config: { activeProfile: "local", sessionRecordingEnabled: false,
          local: { provider: "omlx", endpoint: "http://fixture.invalid", model: "fixture", toolProtocol: "native" } },
        conversationTurns: [{ id: owner.turnId, userPrompt: objective }],
      };
      const checkpoint = createRuntimeV2CheckpointPort({
        get: () => state, set() {}, scopeKey: owner.workspaceKey, sessionId: null,
        getSessionRevisionToken: () => state, sanitizeTaskBlocksForPersist: blocks => blocks,
        buildSessionRuntimeSnapshot: () => null, persistSessionRecord: async () => {},
        publishOwnerScopedRuntimeProjection({ projectedState }) {
          state = projectedState;
          return { published: true };
        },
        logStoreEvent() {},
      });
      testHarness.ports.checkpoint = checkpoint;
      testHarness.ports.provider = createRuntimeV2ProviderPort({
        get: () => state, live: createRuntimeV2LiveExecutionState(),
        now: testHarness.now, nextId: testHarness.ports.clockId.nextId, logStoreEvent() {},
        context: { runtimeRunIntent: strategy === "chat" ? "respond" : "analyze", readOnlyStrategy: strategy,
          runWorkspace: workspace, phaseLanguage: "en", turnId: owner.turnId },
      });

      const guidanceCounts = [];
      let admission;
      const originalStream = streaming.streamChatCompletion;
      streaming.streamChatCompletion = async (messages) => {
        guidanceCounts.push(messages.filter(message => message.role === "user" && message.content === guidance).length);
        if (guidanceCounts.length === 1) {
          const current = await checkpoint.load({ owner });
          admission = await checkpoint.append({ owner, expectedRevision: current.revision, event: {
            schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "guidance.admitted",
            eventId: "guide-current-run", sequence: current.aggregate.nextSequence, at: testHarness.now(),
            run: activeRun, text: guidance,
          } });
        }
        const content = guidanceCounts.length === 1 ? "This draft answers the original question." : finalAnswer;
        return { content, semanticContent: content, toolCalls: [], finishReason: "stop" };
      };
      try {
        const result = await runRuntimeV2ChatLoop({
          ports: testHarness.ports, strategy, turn: owner, run: activeRun,
          objective, signal: testHarness.abort.signal, now: testHarness.now,
        });
        assert.equal(admission?.disposition, "committed");
        assert.deepEqual(guidanceCounts, [0, 1]);
        const events = result.aggregate.events;
        assert.deepEqual(events.filter(event => event.type === "command.scheduled" && event.command.kind === "request_model")
          .map(event => event.run), [activeRun, activeRun]);
        assert.equal(events.filter(event => event.type === "turn.admitted").length, 1);
        assert.equal(events.filter(event => event.type === "turn.completed").length, 1);
        assert.equal(result.resultKind, "success");
        assert.deepEqual(testHarness.projections.filter(entry => entry.audience === "final")
          .map(entry => entry.projection.markdown), [finalAnswer]);
      } finally {
        streaming.streamChatCompletion = originalStream;
      }
    });
  }
});

test("a hallucinated tool call concludes error without invoking the tool", async () => {
  const testHarness = harness([{
    visibleText: "准备修改。",
    toolCalls: [{ id: "call-1", name: "apply_patch", arguments: {} }],
    diagnostics: [],
  }]);
  const result = await runRuntimeV2ChatLoop({
    ports: testHarness.ports,
    turn,
    run,
    objective: "只解释，不修改",
    signal: testHarness.abort.signal,
    now: testHarness.now,
    deadlineMs: 1_000,
  });
  assert.equal(result.resultKind, "error");
  assert.equal(testHarness.read().toolCalls, 0);
  assert.equal(testHarness.read().schedulerCalls, 0);
  assert.equal(
    result.aggregate.events.filter((event) =>
      event.type === "command.scheduled" && event.command.kind === "execute_tool"
    ).length,
    0,
  );
});

test("Chat allows canonical load_skill context reads and still denies every external effect", async () => {
  const testHarness = harness([
    {
      visibleText: "",
      toolCalls: [{
        id: "call-skill",
        name: "load_skill",
        arguments: { skill_id: "panel:review" },
      }],
      diagnostics: [],
    },
    {
      visibleText: "已按 Skill 形成只读回答。",
      toolCalls: [],
      diagnostics: [],
    },
  ], {
    toolExecute: async ({ command }) => ({
      type: "tool.completed",
      run: command.run,
      idempotencyKey: command.idempotencyKey,
      status: "succeeded",
      evidence: [{
        id: "skill:1",
        kind: "tool",
        target: "panel:review",
        version: "cafe1234",
      }],
    }),
  });
  const result = await runRuntimeV2ChatLoop({
    ports: testHarness.ports,
    turn,
    run,
    objective: "按 review Skill 回答",
    signal: testHarness.abort.signal,
    now: testHarness.now,
    deadlineMs: 1_000,
    allowSkillLoad: true,
  });

  assert.equal(result.resultKind, "success");
  assert.equal(testHarness.read().providerCalls, 2);
  assert.equal(testHarness.read().toolCalls, 1);
  assert.equal(testHarness.read().schedulerCalls, 0);
  assert.deepEqual(
    result.aggregate.events
      .filter((event) =>
        event.type === "command.scheduled" &&
        event.command.kind === "execute_tool"
      )
      .map((event) => event.command.payload.toolName),
    ["load_skill"],
  );
});

test("transport failures conclude truthfully without publishing partial evidence", async () => {
  const testHarness = harness([
    ({ advance }) => {
      advance(400);
      throw new Error("transport unavailable");
    },
    ({ advance }) => {
      advance(400);
      throw new Error("transport unavailable");
    },
    ({ advance }) => {
      advance(400);
      throw new Error("transport unavailable");
    },
  ]);
  const result = await runRuntimeV2ChatLoop({
    ports: testHarness.ports,
    turn,
    run,
    objective: "回答问题",
    signal: testHarness.abort.signal,
    now: testHarness.now,
    deadlineMs: 1_000,
  });
  assert.equal(result.resultKind, "error");
  assert.match(result.reason, /运行时限|未产生完整/);
  assert.equal(testHarness.read().providerCalls, 3);
  assert.equal(
    result.aggregate.events.filter((event) => event.type === "run.paused").length,
    0,
  );
  assert.equal(result.aggregate.events.filter((event) => event.type === "turn.completed").length, 1);
  assert.equal(result.aggregate.recovery.exhausted, null);
});

test("deadline and cancellation are distinct canonical conclusions", async (t) => {
  await t.test("deadline", async () => {
    const testHarness = harness([
      ({ advance }) => {
        advance(2_000);
        return { visibleText: "", toolCalls: [], diagnostics: [] };
      },
    ]);
    const result = await runRuntimeV2ChatLoop({
      ports: testHarness.ports,
      turn,
      run,
      objective: "回答问题",
      signal: testHarness.abort.signal,
      now: testHarness.now,
      deadlineMs: 1_000,
    });
    assert.equal(result.resultKind, "error");
    assert.match(result.reason, /运行时限|未产生完整/);
  });

  await t.test("canceled", async () => {
    const abort = new AbortController();
    abort.abort("user-stop");
    const testHarness = harness([], { abort });
    const result = await runRuntimeV2ChatLoop({
      ports: testHarness.ports,
      turn,
      run,
      objective: "回答问题",
      signal: abort.signal,
      now: testHarness.now,
      deadlineMs: 1_000,
    });
    assert.equal(result.resultKind, "canceled");
    assert.equal(testHarness.read().providerCalls, 0);
    const ordered = result.aggregate.events
      .filter((event) =>
        event.type === "run.aborted" ||
        event.type === "run.completed" ||
        event.type === "turn.completed"
      )
      .map((event) => event.type);
    assert.deepEqual(ordered, ["run.aborted", "run.completed", "turn.completed"]);
  });
});

test("Chat adapter has no legacy runtime, external tool executor, or prose lifecycle classifier", () => {
  const source = fs.readFileSync(
    path.join(workspaceRoot, "src/store/runtimeV2/chatRunner.ts"),
    "utf8",
  );
  assert.doesNotMatch(source, /orchestrator|workflowEngine|AgentOrchestrator|WorkflowContext/);
  assert.doesNotMatch(source, /streamChatCompletion|CHAT_DEADLINE_MS|setTimeout/);
  assert.match(source, /runSubmitRuntimeV2ReadOnly\(input, "chat"\)/);
});
