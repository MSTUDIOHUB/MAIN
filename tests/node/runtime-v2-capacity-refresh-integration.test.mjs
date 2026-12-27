import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

function localConfig() {
  return {
    activeProfile: "local",
    language: "en",
    local: {
      provider: "OMLX",
      endpoint: "http://127.0.0.1:8000/v1",
      model: "fixture-model",
      toolProtocol: "native",
      reasoningMode: "auto",
      contextLimit: 131_072,
    },
    cloud: {},
    cloudServers: [],
    activeCloudServerId: "",
    sessionRecordingEnabled: false,
  };
}

test("executeRunner refreshes stale local memory before deciding subagentCapacity so spawn_subagent avoids slots_in_use", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "main-capacity-refresh-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "src/a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(workspace, "src/b.ts"), "export const b = 2;\n");

  const config = localConfig();
  const gib = 1024 ** 3;
  let fakeNow = 100_000;
  let memoryReads = 0;
  const events = [];
  const abort = new AbortController();
  let state;
  let id = 0;
  let providerCalls = 0;
  let readsAtFirstContextPrepared = null;
  let firstRemainingCapacity = null;

  const load = createTsModuleLoader({
    "./ipc": {
      getFileMetadata: async (target) => {
        const full = path.join(workspace, target);
        return { path: target, sizeBytes: fs.statSync(full).size };
      },
      readFile: async (target) => fs.readFileSync(path.join(workspace, target), "utf8"),
    },
    "../../lib/toolExecutor": {
      executeTool: async (_name, args) =>
        fs.readFileSync(path.join(workspace, String(args.path || "src/b.ts")), "utf8"),
    },
    "../../lib/streaming": {
      isLocalProfile: (settings) => settings.provider === "OMLX",
      isStreamOutputLimited: () => false,
      streamChatCompletion: async (_messages, _settings, _callbacks, _signal, tools) => {
        providerCalls += 1;
        if (providerCalls === 1) {
          assert.ok(
            tools.some((tool) => tool.function.name === "spawn_subagent"),
            "parent should still see spawn_subagent with refreshed capacity",
          );
          return {
            content: "",
            toolCalls: [
              {
                id: "spawn-second",
                name: "spawn_subagent",
                arguments: JSON.stringify({
                  name: "InspectB",
                  role: "code reader",
                  task_kind: "explore",
                  access_mode: "read",
                  required_paths: "src/b.ts",
                  objective: "Inspect src/b.ts exports",
                }),
              },
            ],
            finishReason: "tool_calls",
            usage: {},
          };
        }
        abort.abort("integration_test_complete");
        return {
          content: "Done.",
          toolCalls: [],
          finishReason: "stop",
          usage: {},
        };
      },
    },
  });

  const lanes = load("src/lib/modelLaneCoordinator.ts");
  t.after(() => lanes.resetModelLaneCoordinatorForTests());
  lanes.resetModelLaneCoordinatorForTests();
  lanes.setModelLaneStaggerMsForTests(0);
  lanes.setModelLaneClockForTests(() => fakeNow);
  lanes.setModelLaneMemoryReaderForTests(async () => {
    memoryReads += 1;
    return {
      total_bytes: 64 * gib,
      available_bytes: 21 * gib,
      pressure_level: "normal",
    };
  });

  // Warm-confirm 1 overlapping child so fresh 64GB normal-pressure capacity is 7 total (6 subagents).
  const warmParent = await lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    requestTokenBudget: 10_000,
    agentKind: "parent",
    parentRunId: "warm-run",
  });
  warmParent.markFirstToken();
  const warmChild = await lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    requestTokenBudget: 10_000,
    agentKind: "subagent",
    subagentId: "warm-child",
    parentRunId: "warm-run",
  });
  warmChild.markFirstToken();
  assert.equal(lanes.getModelLaneCapacityObservation(config).maxActiveSubagents, 6);
  warmChild.release();
  warmParent.release();
  await new Promise((resolve) => setImmediate(resolve));

  // Expire the memory snapshot past MEMORY_SNAPSHOT_TTL_MS (15s) -> sync fallback drops to maxActiveSubagents = 1.
  fakeNow += 15_001;
  assert.equal(lanes.getModelLaneCapacityObservation(config).maxActiveRequests, 2);
  assert.equal(lanes.getModelLaneCapacityObservation(config).maxActiveSubagents, 1);
  const readsBefore = memoryReads;

  const runtime = load("src/lib/runtime-v2/index.ts");
  const { runSubmitRuntimeV2Execute } = load("src/store/runtimeV2/executeRunner.ts");
  const sessionKey = `${workspace}:1`;
  const turn = {
    workspaceKey: workspace,
    sessionKey,
    sessionEpoch: "epoch-cap",
    clientSubmissionId: "turn-cap",
    turnId: "turn-cap",
  };
  const run = {
    sessionKey,
    sessionEpoch: "epoch-cap",
    turnId: "turn-cap",
    runId: "run-cap",
    parentRunId: null,
    attemptId: "run-cap",
  };
  const childRun = {
    ...run,
    runId: "child-run-existing",
    parentRunId: run.runId,
    attemptId: "child-run-existing",
  };

  let aggregate = runtime.transition(null, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "turn.admitted",
    sequence: 0,
    eventId: "admit",
    at: fakeNow,
    turn,
    strategy: "execute",
    objective: "Inspect src/a.ts and src/b.ts",
    acceptanceCriteria: [],
    constraints: [],
  });
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "run.started",
    sequence: 1,
    eventId: "start",
    at: fakeNow,
    run,
    phase: "observing",
  });
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "subagents.scheduled",
    sequence: 2,
    eventId: "existing-child",
    at: fakeNow,
    run,
    maxActiveSubagents: 6,
    jobs: [
      {
        id: "job-existing",
        run: childRun,
        parentRunId: run.runId,
        scopeKey: "inspect-a",
        taskKind: "explore",
        accessMode: "read",
        objective: "Inspect src/a.ts",
        allowedPaths: ["src/a.ts"],
        status: "queued",
        requestedAt: fakeNow,
        firstTokenAt: null,
        closedAt: null,
        summary: null,
      },
    ],
  });
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "subagent.telemetry",
    sequence: 3,
    eventId: "existing-child-opened",
    at: fakeNow,
    run,
    telemetry: { jobId: "job-existing", phase: "request_opened", at: fakeNow },
  });

  state = {
    config,
    currentWorkspace: workspace,
    currentSessionId: 1,
    sessionsByWorkspace: {
      [workspace]: [{ id: 1, planLifecycleEpoch: "epoch-cap", recordingDisabled: true, messages: [] }],
    },
    conversationTurns: [
      {
        id: "turn-cap",
        title: "Inspect modules",
        userPrompt: "Inspect src/a.ts and src/b.ts",
        status: "executing",
        blockIds: [],
      },
    ],
    runtimeV2Checkpoints: {
      "turn-cap": runtime.createRuntimeV2Checkpoint({
        aggregate,
        revision: 4,
        updatedAt: fakeNow,
      }),
    },
    currentTurnId: "turn-cap",
    taskFlow: [],
    runtimeEvents: [],
    agentMessages: [],
    _nextTaskId: () => ++id,
    harnessRunMarker: { sessionKey, turnId: "turn-cap", runId: "run-cap", status: "running" },
    currentTurnExecutionConsent: { turnId: "turn-cap", granted: false },
    autoApproveTools: false,
    skills: [],
  };

  const context = {
    turnId: "turn-cap",
    uiDisplayTurnId: "turn-cap",
    runWorkspace: workspace,
    runScopeKey: workspace,
    runSessionKey: sessionKey,
    runSessionEpoch: "epoch-cap",
    runSessionId: 1,
    harnessRunId: "run-cap",
    abortCtrl: abort,
    runtimeRunIntent: "execute",
    effectiveRunIntent: "execute",
    phaseLanguage: "en",
    turnInputContextSignals: {
      imageParts: 0,
      mentionedFilePaths: [],
      attachedFilePaths: [],
      subagentPreference: "allowed",
    },
    runtimeContextBudget: {
      contextLimit: 131_072,
      inputBudget: 120_000,
      outputBudget: 8_192,
      readWindowChars: 18_000,
    },
  };

  await runSubmitRuntimeV2Execute({
    get: () => state,
    set: (patch) => {
      state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
    },
    context,
    getSessionRevisionToken: () => state,
    sanitizeTaskBlocksForPersist: (blocks) => blocks,
    buildSessionRuntimeSnapshot: (current) => ({ runtimeV2Checkpoints: current.runtimeV2Checkpoints }),
    persistSessionRecord: async () => {
      throw new Error("Recording disabled");
    },
    publishOwnerScopedRuntimeProjection: ({ projectedState }) => {
      state = projectedState;
      return { published: true, disposition: "published" };
    },
    logStoreEvent: (event, data = {}) => {
      events.push({ event, data });
      if (event === "runtime_v2_context_prepared" && readsAtFirstContextPrepared === null) {
        readsAtFirstContextPrepared = memoryReads;
        firstRemainingCapacity = data.remainingSubagentCapacity;
      }
      if (event === "runtime_v2_subagent_batch_starting") {
        abort.abort("second_subagent_scheduled");
      }
    },
  });

  assert.ok(
    readsAtFirstContextPrepared !== null && readsAtFirstContextPrepared > readsBefore,
    `expected executeRunner to refresh stale memory before first context preparation (before=${readsBefore}, atPrepared=${readsAtFirstContextPrepared})`,
  );
  assert.equal(
    firstRemainingCapacity,
    6,
    "64GB normal-pressure host should advertise 6 total subagent slots (not stale fallback 1)",
  );
  assert.equal(
    events.some((entry) => entry.event === "runtime_v2_subagent_schedule_rejected"),
    false,
    `spawn_subagent must not be rejected with slots_in_use: ${JSON.stringify(events.filter((e) => e.event === "runtime_v2_subagent_schedule_rejected"))}`,
  );
  const finalAggregate = state.runtimeV2Checkpoints["turn-cap"].aggregate;
  const scheduledSecond = finalAggregate.events.find(
    (entry) =>
      entry.type === "subagents.scheduled" &&
      entry.jobs.some((job) => job.allowedPaths.includes("src/b.ts")),
  );
  assert.ok(scheduledSecond, "second subagent should be durably scheduled");
  assert.equal(scheduledSecond.maxActiveSubagents, 6);
});

test("executionSubagentProvider passes live-contention-scaled reasoningOnlyTimeoutMs after acquireModelLane", async (t) => {
  const config = localConfig();
  const gib = 1024 ** 3;
  const captured = [];
  let streamCallIndex = 0;
  const load = createTsModuleLoader({
    "../../lib/streaming": {
      isLocalProfile: (settings) => settings.provider === "OMLX",
      isStreamOutputLimited: () => false,
      streamChatCompletion: async (_messages, _settings, callbacks, _signal, _tools, _maxOut, options) => {
        const callIndex = streamCallIndex++;
        const entry = {
          reasoningOnlyTimeoutMs: options?.reasoningOnlyTimeoutMs,
          hasResolver: typeof options?.resolveReasoningOnlyTimeoutMs === "function",
          resolvedAtStart: options?.resolveReasoningOnlyTimeoutMs?.(),
          activeCountDuringStream: lanes.getModelLaneActiveRequestCount(config),
          timeoutMs: options?.timeoutMs,
          activeCountWithLateSibling: null,
          resolvedWithLateSibling: null,
          resolvedAfterLateSiblingRelease: null,
        };
        if (callIndex === 0) {
          // Simulate reasoning progress marking first token, then a sibling acquiring
          // the same model lane AFTER streamChatCompletion has already started.
          callbacks?.onLifecycle?.({ phase: "model_progress" });
          const lateSibling = await lanes.acquireModelLane({
            config,
            contextLimit: 131_072,
            requestTokenBudget: 10_000,
            agentKind: "subagent",
            subagentId: "late-sibling",
            parentRunId: "parent-run",
          });
          try {
            entry.activeCountWithLateSibling = lanes.getModelLaneActiveRequestCount(config);
            entry.resolvedWithLateSibling = options?.resolveReasoningOnlyTimeoutMs?.();
          } finally {
            lateSibling.release();
          }
          entry.resolvedAfterLateSiblingRelease = options?.resolveReasoningOnlyTimeoutMs?.();
        }
        captured.push(entry);
        return {
          content: "Child finished.",
          toolCalls: [],
          finishReason: "stop",
          usage: {},
        };
      },
    },
  });

  const lanes = load("src/lib/modelLaneCoordinator.ts");
  t.after(() => lanes.resetModelLaneCoordinatorForTests());
  lanes.resetModelLaneCoordinatorForTests();
  lanes.setModelLaneStaggerMsForTests(0);
  lanes.setModelLaneMemoryReaderForTests(async () => ({
    total_bytes: 64 * gib,
    available_bytes: 24 * gib,
    pressure_level: "normal",
  }));

  const { requestRuntimeV2ChildStep } = load("src/store/runtimeV2/executionSubagentProvider.ts");
  const { deriveRuntimeV2ReasoningOnlyTimeoutMs } = load(
    "src/store/runtimeV2/executionProviderRequestPolicy.ts",
  );
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");

  const run = {
    sessionKey: "session-timeout",
    sessionEpoch: "epoch-timeout",
    turnId: "turn-timeout",
    runId: "child-run",
    parentRunId: "parent-run",
    attemptId: "child-run",
  };
  const job = {
    id: "child-timeout",
    run,
    parentRunId: "parent-run",
    scopeKey: "inspect-timeout",
    taskKind: "explore",
    accessMode: "read",
    objective: "Inspect timeout scaling",
    allowedPaths: ["src/a.ts"],
    status: "running",
    requestedAt: 1,
    firstTokenAt: null,
    closedAt: null,
    summary: null,
  };
  let seq = 0;
  const ports = {
    get: () => ({ config }),
    live: createRuntimeV2LiveExecutionState(),
    context: {
      turnId: run.turnId,
      runWorkspace: "/fixture",
      runSessionKey: run.sessionKey,
      phaseLanguage: "en",
      runtimeContextBudget: {
        contextLimit: 131_072,
        inputBudget: 120_000,
        outputBudget: 8_192,
        readWindowChars: 18_000,
      },
    },
    now: Date.now,
    nextId: (scope) => `${scope}-${++seq}`,
    logStoreEvent() {},
  };

  // Case 1: solo child (activeLaneRequests === 1 after acquireModelLane), joined mid-stream by a sibling.
  await requestRuntimeV2ChildStep({
    job,
    ports,
    messages: [{ role: "user", content: "Inspect src/a.ts." }],
    tools: [],
    responseMode: "action_or_final",
    signal: new AbortController().signal,
    deadlineAt: Date.now() + 300_000,
    recoveryOccurrence: 0,
  });

  // Case 2: concurrent parent holding a warm lane (activeLaneRequests === 2 after child acquires).
  const parent = await lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    requestTokenBudget: 10_000,
    agentKind: "parent",
    parentRunId: "parent-run",
  });
  parent.markFirstToken();
  try {
    await requestRuntimeV2ChildStep({
      job,
      ports,
      messages: [{ role: "user", content: "Inspect src/a.ts." }],
      tools: [],
      responseMode: "action_or_final",
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 300_000,
      recoveryOccurrence: 0,
    });
  } finally {
    parent.release();
  }

  assert.equal(captured.length, 2);
  assert.equal(captured[0].hasResolver, true);
  assert.equal(captured[1].hasResolver, true);
  assert.equal(captured[0].activeCountDuringStream, 1);
  assert.equal(captured[0].resolvedAtStart, captured[0].reasoningOnlyTimeoutMs);
  assert.equal(captured[0].activeCountWithLateSibling, 2);
  assert.equal(captured[1].activeCountDuringStream, 2);
  assert.ok(
    captured[0].resolvedWithLateSibling > captured[0].reasoningOnlyTimeoutMs,
    `expected mid-stream sibling timeout (${captured[0].resolvedWithLateSibling}) to exceed solo start timeout (${captured[0].reasoningOnlyTimeoutMs})`,
  );
  assert.equal(
    captured[0].resolvedWithLateSibling,
    captured[1].reasoningOnlyTimeoutMs,
    "mid-stream live resolver should match contention-scaled timeout once a second request joins the lane",
  );
  assert.equal(
    captured[0].resolvedAfterLateSiblingRelease,
    captured[0].resolvedAtStart,
    "live resolver should return to solo timeout after the late sibling releases its lane",
  );
  assert.ok(
    captured[1].reasoningOnlyTimeoutMs > captured[0].reasoningOnlyTimeoutMs,
    `expected concurrent child timeout (${captured[1].reasoningOnlyTimeoutMs}) to exceed solo child timeout (${captured[0].reasoningOnlyTimeoutMs})`,
  );
  // 1.5x contention scaling on a tiny prompt should exceed the unscaled 90s base.
  const expectedContendedFloor = deriveRuntimeV2ReasoningOnlyTimeoutMs({
    baseTimeoutMs: 90_000,
    isLocal: true,
    activeLaneRequests: 2,
    estimatedInputTokens: 0,
    contextLimit: 131_072,
    remainingDeadlineMs: captured[1].timeoutMs,
  });
  assert.ok(
    captured[1].reasoningOnlyTimeoutMs >= expectedContendedFloor,
    `expected timeout (${captured[1].reasoningOnlyTimeoutMs}) >= ${expectedContendedFloor}`,
  );
  assert.equal(lanes.getModelLaneActiveRequestCount(config), 0);
});

test("executionObservationProgress treats obs:-prefixed empty search digests as non-novel", () => {
  const load = createTsModuleLoader();
  const kernel = load("src/lib/runtime-v2/index.ts");
  const { runtimeV2EvidenceVersion, runtimeV2ObservationDigest } = load(
    "src/lib/runtime-v2/evidenceVersion.ts",
  );
  const { runtimeV2NovelExecutionObservationSequences } = load(
    "src/lib/runtime-v2/executionObservationProgress.ts",
  );

  const turn = {
    workspaceKey: "/fixture",
    sessionKey: "session-obs",
    sessionEpoch: "epoch-obs",
    clientSubmissionId: "turn-obs",
    turnId: "turn-obs",
  };
  const run = {
    sessionKey: turn.sessionKey,
    sessionEpoch: turn.sessionEpoch,
    turnId: turn.turnId,
    runId: "run-obs",
    parentRunId: null,
    attemptId: "run-obs",
  };

  let state = null;
  const apply = (draft) => {
    const sequence = state?.nextSequence ?? 0;
    state = kernel.transition(state, {
      schemaVersion: kernel.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence,
      eventId: `event-${sequence}`,
      at: sequence + 1,
      ...draft,
    });
  };
  apply({
    type: "turn.admitted",
    turn,
    strategy: "execute",
    objective: "Search workspace",
    constraints: [],
    acceptanceCriteria: [],
  });
  apply({ type: "run.started", run, phase: "observing" });

  for (const [toolName, version] of [
    ["grep_search", runtimeV2EvidenceVersion([])],
    ["grep_search", runtimeV2ObservationDigest([])],
    ["glob_search", runtimeV2ObservationDigest([])],
    ["grep_search", runtimeV2ObservationDigest(["src/hit.ts:1:export const x = 1;"])],
  ]) {
    const key = `key-${state.nextSequence}`;
    apply({
      type: "command.scheduled",
      run,
      command: {
        kind: "execute_tool",
        phase: "observing",
        run,
        idempotencyKey: key,
        payload: { toolName, toolCallId: `call-${key}`, arguments: {} },
      },
    });
    apply({
      type: "tool.completed",
      run,
      idempotencyKey: key,
      status: "succeeded",
      receiptOrigin: "executed",
      presentation: { toolName },
      evidence: [{ id: `ev-${key}`, kind: "source", target: "src", version }],
    });
  }

  const novel = [...runtimeV2NovelExecutionObservationSequences(state)];
  assert.equal(novel.length, 1, `expected only the non-empty search receipt to be novel, got ${JSON.stringify(novel)}`);
  const hitEvent = state.events.find(
    (event) =>
      event.type === "tool.completed" &&
      event.evidence[0]?.version === runtimeV2ObservationDigest(["src/hit.ts:1:export const x = 1;"]),
  );
  assert.deepEqual(novel, [hitEvent.sequence]);
});
