import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const workspaceRoot = process.cwd();
const moduleCache = new Map();

function loadTs(sourcePath) {
  const normalized = path.resolve(sourcePath);
  if (moduleCache.has(normalized)) return moduleCache.get(normalized);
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
  moduleCache.set(normalized, module.exports);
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
  moduleCache.set(normalized, module.exports);
  return module.exports;
}

const runtime = loadTs(
  path.join(workspaceRoot, "src/lib/runtime-v2/index.ts"),
);
const { createRuntimeV2CheckpointPort } = loadTs(
  path.join(workspaceRoot, "src/store/runtimeV2/checkpointPort.ts"),
);
const { createRuntimeV2ProjectionPort } = loadTs(
  path.join(workspaceRoot, "src/store/runtimeV2/projectionPort.ts"),
);
const { PlanCheckpointTerminalReserveError, PlanLedger } = loadTs(
  path.join(workspaceRoot, "src/store/runtimeV2/planLedger.ts"),
);
const { recoverRuntimeV2PlanCheckpointBoundary, restoreRuntimeV2PlanEmergencyTerminal } = loadTs(
  path.join(workspaceRoot, "src/store/runtimeV2/planCheckpointRecovery.ts"),
);
const {
  settleExecuteCheckpointBoundary,
  restoreRuntimeV2ExecuteEmergencyTerminal,
} = loadTs(
  path.join(workspaceRoot, "src/store/runtimeV2/executeCheckpointRecovery.ts"),
);
const {
  verifyRuntimeV2TerminalProjectionPublished,
} = loadTs(
  path.join(workspaceRoot, "src/store/runtimeV2/terminalViewPublication.ts"),
);
const { runSubmitRuntimeV2Execute } = loadTs(path.join(workspaceRoot, "src/store/runtimeV2/executeRunner.ts"));
const { commitCanceledTurn } = loadTs(path.join(workspaceRoot, "src/store/commitCanceledTurn.ts"));
const { captureCanceledTurnControlPlaneFence } = loadTs(path.join(workspaceRoot, "src/lib/canceledTurnProjection.ts"));
const { beginSessionCancellation } = loadTs(path.join(workspaceRoot, "src/store/sessionCancellationBarrier.ts"));

const owner = {
  workspaceKey: "/fixture",
  sessionKey: "session-emergency",
  sessionEpoch: "epoch-emergency",
  clientSubmissionId: "submission-emergency",
  turnId: "turn-emergency",
};
const run = {
  sessionKey: owner.sessionKey,
  sessionEpoch: owner.sessionEpoch,
  turnId: owner.turnId,
  runId: "run-emergency",
  parentRunId: null,
  attemptId: "run-emergency",
};
let eventOrdinal = 0;

function nextEvent(state, type, fields = {}) {
  return {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence: state ? state.nextSequence : 0,
    eventId: `emergency-event-${++eventOrdinal}`,
    at: state ? state.updatedAt + 1 : 1,
    type,
    ...fields,
  };
}

function activeAggregate(strategy = "execute") {
  let aggregate = runtime.transition(
    null,
    nextEvent(null, "turn.admitted", {
      turn: owner,
      strategy,
      objective: "Repair the fixture",
      constraints: [],
      acceptanceCriteria: ["The fixture works"],
      acceptanceCriterionIds: ["criterion-user-objective"],
      acceptanceEvidenceRequirements: ["behavioral"],
    }),
  );
  aggregate = runtime.transition(
    aggregate,
    nextEvent(aggregate, "run.started", {
      run,
      phase: strategy === "plan" ? "planning" : "observing",
    }),
  );
  return aggregate;
}

function checkpointFor(aggregate) {
  return runtime.createRuntimeV2Checkpoint({
    revision: aggregate.events.length,
    aggregate,
    updatedAt: aggregate.updatedAt,
  });
}

function adapterHarness(input = {}) {
  const scopeKey = owner.workspaceKey;
  const sessionId = 41;
  let state = input.state;
  const persisted = [];
  const logs = [];
  let persistFailure = input.persistFailure || null;
  const port = createRuntimeV2CheckpointPort({
    get: () => state,
    set: () => {},
    scopeKey,
    sessionId,
    getSessionRevisionToken: () => state.sessionRevisionToken,
    sanitizeTaskBlocksForPersist: (blocks) => blocks,
    buildSessionRuntimeSnapshot: (candidate) => ({
      runtimeV2Checkpoints: candidate.runtimeV2Checkpoints,
    }),
    persistSessionRecord: async (_scope, patch) => {
      persisted.push(patch);
      const failure = typeof persistFailure === "function" ? persistFailure(patch) : persistFailure;
      if (failure) throw failure;
      return { ...patch, storageRevision: 2 };
    },
    publishOwnerScopedRuntimeProjection: ({
      projectedState,
      durableState,
    }) => {
      state = durableState || projectedState;
      return { published: true, disposition: "published" };
    },
    logStoreEvent: (event, data) => logs.push({ event, data }),
  });
  return {
    port,
    persisted,
    logs,
    getState: () => state,
    setState: update => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; },
    allowPersistence: () => {
      persistFailure = null;
    },
  };
}

function planBoundaryHarness({ checkpoint = checkpointFor(activeAggregate("plan")), persistFailure, language = "zh", markerRun = run, abortCtrl = new AbortController(), envelope } = {}) {
  const initial = recordedState(checkpoint);
  initial.config = { ...initial.config, activeProfile: "local", local: { provider: "fixture", model: "fixture" } };
  initial.harnessRunMarker = { ...markerRun, status: "running" };
  initial.runtimeEvents = [];
  initial.conversationTurns = [];
  initial.isGenerating = true;
  initial.agentStatus = "running";
  if (envelope) initial.runtimeV2EmergencyTerminalEnvelopes[owner.turnId] = envelope;
  const harness = adapterHarness({ state: initial, persistFailure });
  let taskId = 0;
  const runner = {
    get: harness.getState,
    context: { phaseLanguage: language, abortCtrl, runSessionKey: owner.sessionKey, turnId: owner.turnId, harnessRunId: run.runId },
    logStoreEvent: (event, data) => harness.logs.push({ event, data }),
  };
  const projection = createRuntimeV2ProjectionPort({
    get: harness.getState, set: harness.setState,
    language, nextTaskId: () => ++taskId, logStoreEvent: runner.logStoreEvent,
  });
  const ledger = new PlanLedger(owner, harness.port, projection, checkpoint, runner.logStoreEvent);
  return { ...harness, runner, ledger, run };
}

function assertOnePlanFinal(harness, resultKind, reason) {
  const state = harness.getState();
  const finals = state.taskFlow.filter(block => block.visibility === "assistant_final" && block.turnId === owner.turnId);
  assert.equal(finals.length, 1, JSON.stringify(harness.logs));
  assert.match(finals[0].content, reason);
  assert.equal(state.isGenerating, false);
  assert.equal(state.harnessRunMarker.terminalResultKind, resultKind);
  assert.equal(state.runtimeEvents.filter(event => event.type === "run.completed" && event.runId === run.runId).length, 1);
  assert.equal(state.runtimeEvents.filter(event => event.type === "turn.completed" && event.turnId === owner.turnId).length, 1);
}

test("Plan event saturation closes through the exact envelope once and resumes without ledger writes", async () => {
  let aggregate = activeAggregate("plan");
  while (aggregate.events.length < runtime.MAX_RUNTIME_V2_CHECKPOINT_EVENTS) {
    const id = `plan-fill-${aggregate.nextSequence}`;
    aggregate = runtime.transition(aggregate, nextEvent(aggregate, "projection.published", { run, audience: "timeline", projectionId: id,
      projection: { id, audience: "timeline", markdown: id, kind: "timeline", dedupeKey: id } }));
  }
  const checkpoint = checkpointFor(aggregate);
  const harness = planBoundaryHarness({ checkpoint });
  const error = await harness.ledger.append({ type: "soft_signal.observed", run, signal: "protocol_drift" }).then(
    () => assert.fail("A saturated checkpoint must reject an append"), error => error,
  );
  assert.equal(error.reasonCode, "checkpoint_event_budget_exceeded");
  const settlement = await recoverRuntimeV2PlanCheckpointBoundary({ ...harness, error });
  assert.equal(settlement.disposition, "projected", JSON.stringify(harness.logs));
  assert.equal(settlement.outcome.resultKind, "error");
  assert.equal(harness.persisted.length, 1);
  assert.deepEqual(Object.keys(harness.persisted[0].runtimeSnapshot), ["runtimeV2EmergencyTerminalEnvelopes"]);
  const envelope = harness.getState().runtimeV2EmergencyTerminalEnvelopes[owner.turnId];
  assert.equal(envelope.lastRevision, checkpoint.revision);
  assert.equal(envelope.hasMutation, false);
  assert.deepEqual(runtime.normalizeRuntimeV2EmergencyTerminalEnvelope(JSON.parse(JSON.stringify(envelope)), owner), envelope);
  assertOnePlanFinal(harness, "error", /已达到安全容量边界.*未生成可交付的计划/u);
  await restoreRuntimeV2PlanEmergencyTerminal(harness);
  assert.equal(harness.persisted.length, 1);
  assertOnePlanFinal(harness, "error", /未生成可交付的计划/u);
  const restored = planBoundaryHarness({ checkpoint, envelope: JSON.parse(JSON.stringify(envelope)) });
  await restoreRuntimeV2PlanEmergencyTerminal(restored);
  assert.equal(restored.persisted.length, 0);
  assertOnePlanFinal(restored, "error", /未生成可交付的计划/u);
});

test("Plan persistence failure uses bounded text and preserves a user abort as canceled", async () => {
  const abortCtrl = new AbortController();
  abortCtrl.abort();
  const harness = planBoundaryHarness({ language: "en", abortCtrl, persistFailure: patch =>
    Object.hasOwn(patch.runtimeSnapshot || {}, "runtimeV2EmergencyTerminalEnvelopes") ? null : new Error("PRIVATE_SOURCE_TEXT") });
  const error = await harness.ledger.append({ type: "soft_signal.observed", run, signal: "protocol_drift" }).then(
    () => assert.fail("The ordinary write must fail"), error => error,
  );
  assert.equal(error.reasonCode, "checkpoint_persist_failed");
  const settlement = await recoverRuntimeV2PlanCheckpointBoundary({ ...harness, error });
  assert.equal(settlement.outcome.status, "aborted");
  assertOnePlanFinal(harness, "canceled", /could not be persisted.*user stopped plan generation/u);
  const terminalEvent = harness.logs.find(entry => entry.event === "runtime_v2_plan_checkpoint_terminal");
  assert.doesNotMatch(JSON.stringify(terminalEvent), /PRIVATE_SOURCE_TEXT/u);
  assert.equal(terminalEvent.data.checkpointEventCount, 2);
  const runtimeTypes = harness.getState().runtimeEvents.map(event => event.type);
  assert.ok(runtimeTypes.indexOf("run.aborted") < runtimeTypes.indexOf("run.completed"));
});

test("Plan checkpoint recovery defers to an in-flight Stop terminal transaction", async () => {
  const abortCtrl = new AbortController();
  const harness = planBoundaryHarness({ abortCtrl });
  abortCtrl.abort();
  const message = "Stop committed the original cancellation.";
  const { cancellation } = beginSessionCancellation(owner.sessionKey, owner.turnId, async () => {
    await harness.ledger.finishTerminal({ run, resultKind: "canceled", reason: message, finalMarkdown: message });
    return { terminalSettled: true, queueDisposition: "dispatch", disposition: "committed" };
  });
  const settlement = await recoverRuntimeV2PlanCheckpointBoundary({
    ...harness, error: new runtime.RuntimeV2CheckpointWriteBoundaryError("checkpoint_persist_failed"),
  });
  await cancellation.promise;
  assert.equal(settlement.reason, message);
  assert.equal(settlement.outcome.status, "aborted");
  assertOnePlanFinal(harness, "canceled", /Stop committed/u);
  assert.deepEqual(harness.getState().runtimeV2EmergencyTerminalEnvelopes, {});
});

test("Plan emergency recovery presents an already committed canonical result after a later write fails", async () => {
  const harness = planBoundaryHarness({ persistFailure: patch => {
    const checkpoint = patch.runtimeSnapshot?.runtimeV2Checkpoints?.[owner.turnId];
    return checkpoint?.events.some(event => event.type === "projection.published" && event.audience === "final")
      ? new Error("later checkpoint write failure")
      : null;
  } });
  const originalFinal = "The saved plan document is ready.";
  const error = await harness.ledger.finishTerminal({ run, resultKind: "success", reason: originalFinal, finalMarkdown: originalFinal }).then(
    () => assert.fail("The final acknowledgment write must fail"), error => error,
  );
  assert.equal(error.reasonCode, "checkpoint_persist_failed");
  assert.equal(harness.getState().runtimeV2Checkpoints[owner.turnId].aggregate.terminalOutcome.resultKind, "success");
  const settlement = await recoverRuntimeV2PlanCheckpointBoundary({ ...harness, error });
  assert.equal(settlement.outcome.resultKind, "success");
  assertOnePlanFinal(harness, "success", /saved plan document is ready/u);
  assert.deepEqual(harness.getState().runtimeV2EmergencyTerminalEnvelopes, {});
});

test("a Plan checkpoint fence never closes a newer harness owner", async () => {
  const harness = planBoundaryHarness({ markerRun: { ...run, runId: "newer-run" } });
  const settlement = await recoverRuntimeV2PlanCheckpointBoundary({
    ...harness, error: new runtime.RuntimeV2CheckpointWriteBoundaryError("checkpoint_persist_failed"),
  });
  assert.equal(settlement.disposition, "superseded");
  assert.equal(settlement.currentOwner.harnessRunId, "newer-run");
  assert.equal(harness.getState().isGenerating, true);
  assert.equal(harness.getState().taskFlow.length, 0);
  assert.equal(harness.persisted.length, 0);
});

test("Plan reports projection failure if both ordinary and emergency storage remain unavailable", async () => {
  const harness = planBoundaryHarness({ persistFailure: new Error("DISK_ERROR_DETAILS") });
  const settlement = await recoverRuntimeV2PlanCheckpointBoundary({
    ...harness, error: new runtime.RuntimeV2CheckpointWriteBoundaryError("checkpoint_persist_failed"),
  });
  assert.equal(settlement.disposition, "projection_failed");
  assert.equal(harness.getState().taskFlow.length, 0);
  assert.deepEqual(harness.getState().runtimeV2EmergencyTerminalEnvelopes, {});
  assert.equal(harness.persisted.length, 2);
  const diagnostic = harness.logs.find(entry => entry.event === "runtime_v2_plan_checkpoint_terminal_failed");
  assert.equal(diagnostic.data.checkpointEventCount, 2);
  assert.doesNotMatch(JSON.stringify(diagnostic), /DISK_ERROR_DETAILS/u);
});

test("Plan checkpoint reservation closes canonically and keeps the emergency slot unused", async () => {
  const harness = planBoundaryHarness();
  const settlement = await recoverRuntimeV2PlanCheckpointBoundary({
    ...harness, canUseReservedTerminal: true, error: new PlanCheckpointTerminalReserveError(),
  });
  assert.equal(settlement.disposition, "projected");
  assertOnePlanFinal(harness, "error", /接近容量上限/u);
  assert.equal(runtime.isRuntimeV2TurnTerminallyClosed(harness.getState().runtimeV2Checkpoints[owner.turnId].aggregate), true);
  assert.deepEqual(harness.getState().runtimeV2EmergencyTerminalEnvelopes, {});
});

function recordedState(checkpoint) {
  const state = {
    runtimeV2Checkpoints: {
      [owner.turnId]: checkpoint,
    },
    runtimeV2EmergencyTerminalEnvelopes: {},
    sessionsByWorkspace: {
      [owner.workspaceKey]: [{
        id: 41,
        title: "Emergency fixture",
        storageRevision: 1,
        messages: [],
      }],
    },
    config: { sessionRecordingEnabled: true },
    taskFlow: [],
    sessionRevisionToken: 1,
    providerModelText: "must-not-persist",
  };
  state.recursiveStore = state;
  return state;
}

test("a normal persist failure can close as partial through one minimal independent envelope", async () => {
  const aggregate = {
    ...activeAggregate(),
    evidence: [{
      id: "mutation-effect",
      kind: "mutation",
      target: "src/main.js",
      version: "sha-after",
    }],
  };
  const checkpoint = checkpointFor(aggregate);
  const harness = adapterHarness({
    state: recordedState(checkpoint),
    persistFailure: new Error(
      "{\"backend\":\"recursive snapshot exceeded 64 MiB\"}",
    ),
  });
  const projection = {
    id: "progress-after-mutation",
    audience: "timeline",
    markdown: "Progress",
    kind: "timeline",
    dedupeKey: "progress-after-mutation",
  };
  await assert.rejects(
    harness.port.append({
      owner,
      expectedRevision: checkpoint.revision,
      event: nextEvent(aggregate, "projection.published", {
        run,
        audience: projection.audience,
        projectionId: projection.id,
        projection,
      }),
    }),
    (error) => error?.reasonCode === "checkpoint_persist_failed",
  );

  harness.allowPersistence();
  const envelope = runtime.createRuntimeV2EmergencyTerminalEnvelope({
    owner,
    run,
    resultKind: "partial",
    reasonCode: "checkpoint_persist_failed",
    language: "zh",
    at: 1_800_000_000_000,
    lastRevision: checkpoint.revision,
    hasMutation: true,
  });
  const committed = await harness.port.commitEmergencyTerminal({
    owner,
    run,
    expectedRevision: checkpoint.revision,
    envelope,
  });
  assert.equal(committed.disposition, "committed");

  const emergencyPatch = harness.persisted.at(-1);
  assert.deepEqual(Object.keys(emergencyPatch.runtimeSnapshot), [
    "runtimeV2EmergencyTerminalEnvelopes",
  ]);
  assert.equal(Object.hasOwn(emergencyPatch, "providerModelText"), false);
  assert.equal(Object.hasOwn(emergencyPatch.runtimeSnapshot, "events"), false);
  assert.equal(
    JSON.stringify(emergencyPatch).includes("recursive snapshot"),
    false,
  );
  assert.equal(
    harness.getState().runtimeV2EmergencyTerminalEnvelopes[
      owner.turnId
    ].resultKind,
    "partial",
  );
  await assert.rejects(
    harness.port.load({ owner }),
    /RUNTIME_V2_EMERGENCY_TERMINAL_ENVELOPE_PRESENT/,
  );
  assert.equal(
    (
      await harness.port.append({
        owner,
        expectedRevision: checkpoint.revision,
        event: aggregate.events[0],
      })
    ).disposition,
    "conflict",
    "the old running checkpoint must not resume after the envelope commits",
  );
});

test("a full 2048-event ledger closes as error without raising the boundary", async () => {
  let aggregate = activeAggregate();
  while (
    aggregate.events.length <
      runtime.MAX_RUNTIME_V2_CHECKPOINT_EVENTS
  ) {
    const index = aggregate.events.length;
    const projection = {
      id: `full-ledger-${index}`,
      audience: "timeline",
      markdown: `Progress ${index}`,
      kind: "timeline",
      dedupeKey: `full-ledger-${index}`,
    };
    aggregate = runtime.transition(
      aggregate,
      nextEvent(aggregate, "projection.published", {
        run,
        audience: projection.audience,
        projectionId: projection.id,
        projection,
      }),
    );
  }
  const checkpoint = checkpointFor(aggregate);
  const harness = adapterHarness({
    state: recordedState(checkpoint),
  });
  const overflowProjection = {
    id: "full-ledger-overflow",
    audience: "timeline",
    markdown: "Overflow",
    kind: "timeline",
    dedupeKey: "full-ledger-overflow",
  };
  await assert.rejects(
    harness.port.append({
      owner,
      expectedRevision: checkpoint.revision,
      event: nextEvent(aggregate, "projection.published", {
        run,
        audience: overflowProjection.audience,
        projectionId: overflowProjection.id,
        projection: overflowProjection,
      }),
    }),
    (error) =>
      error?.reasonCode === "checkpoint_event_budget_exceeded",
  );

  const envelope = runtime.createRuntimeV2EmergencyTerminalEnvelope({
    owner,
    run,
    resultKind: "error",
    reasonCode: "checkpoint_event_budget_exceeded",
    language: "en",
    at: 1_800_000_000_001,
    lastRevision: checkpoint.revision,
    hasMutation: false,
  });
  const committed = await harness.port.commitEmergencyTerminal({
    owner,
    run,
    expectedRevision: checkpoint.revision,
    envelope,
  });
  assert.equal(committed.disposition, "committed");
  assert.equal(
    harness.persisted.at(-1).runtimeSnapshot
      .runtimeV2EmergencyTerminalEnvelopes[owner.turnId].resultKind,
    "error",
  );
  assert.equal(
    (
      await harness.port.commitEmergencyTerminal({
        owner,
        run,
        expectedRevision: checkpoint.revision + 1,
        envelope,
      })
    ).disposition,
    "conflict",
  );
});

function fullExecuteAggregate(targetCount = runtime.MAX_RUNTIME_V2_CHECKPOINT_EVENTS) {
  let aggregate = activeAggregate("execute");
  while (aggregate.events.length < targetCount) {
    const id = `exec-fill-${aggregate.nextSequence}`;
    aggregate = runtime.transition(
      aggregate,
      nextEvent(aggregate, "projection.published", {
        run,
        audience: "timeline",
        projectionId: id,
        projection: {
          id,
          audience: "timeline",
          markdown: id,
          kind: "timeline",
          dedupeKey: id,
        },
      }),
    );
  }
  return aggregate;
}

function executeBoundaryHarness({
  checkpoint = checkpointFor(activeAggregate("execute")),
  persistFailure,
  language = "zh",
  markerRun = run,
  abortCtrl = new AbortController(),
  envelope,
  initialTaskFlow = [],
  initialRuntimeEvents = [],
  projectionOverride,
} = {}) {
  const initial = recordedState(checkpoint);
  let taskId = 100;
  initial.config = {
    ...initial.config,
    language,
    activeProfile: "local",
    local: { provider: "fixture", model: "fixture" },
  };
  initial.harnessRunMarker = { ...markerRun, status: "running", instanceId: "fixture-instance", startedAt: 1 };
  initial.currentTurnId = owner.turnId;
  initial._nextTaskId = () => ++taskId;
  initial.runtimeEvents = initialRuntimeEvents;
  initial.conversationTurns = [{
    id: owner.turnId,
    clientSubmissionId: owner.clientSubmissionId,
    userPrompt: "Repair the fixture",
    title: "Emergency execute fixture",
    status: "executing",
    blockIds: initialTaskFlow.map((b) => b.id),
    elapsedTime: 0,
  }];
  initial.taskFlow = initialTaskFlow;
  initial.agentMessages = [];
  initial.isGenerating = true;
  initial.agentStatus = "running";
  initial.abortController = abortCtrl;
  initial.activeActionRequest = null;
  initial.pendingToolCall = null;
  if (envelope) {
    initial.runtimeV2EmergencyTerminalEnvelopes[owner.turnId] = envelope;
  }
  const harness = adapterHarness({ state: initial, persistFailure });
  const runner = {
    get: harness.getState,
    set: harness.setState,
    context: {
      runScopeKey: owner.workspaceKey,
      runSessionId: 41,
      runSessionKey: owner.sessionKey,
      runSessionEpoch: owner.sessionEpoch,
      runWorkspace: "",
      turnId: owner.turnId,
      uiDisplayTurnId: owner.turnId,
      harnessRunId: run.runId,
      phaseLanguage: language,
      abortCtrl,
      turnInputContextSignals: { imageParts: 0, mentionedFilePaths: [], attachedFilePaths: [], subagentPreference: "unspecified" },
    },
    getSessionRevisionToken: () => harness.getState().sessionRevisionToken,
    sanitizeTaskBlocksForPersist: (blocks) => blocks,
    buildSessionRuntimeSnapshot: (candidate) => ({
      runtimeV2Checkpoints: candidate.runtimeV2Checkpoints,
    }),
    publishOwnerScopedRuntimeProjection: ({ projectedState, durableState }) => {
      harness.setState(durableState || projectedState);
      return { published: true, disposition: "published" };
    },
    persistSessionRecord: async (_scope, patch) => {
      harness.persisted.push(patch);
      const failure = typeof persistFailure === "function" ? persistFailure(patch) : persistFailure;
      if (failure) throw failure;
      return { ...patch, storageRevision: 3 };
    },
    logStoreEvent: (event, data) => harness.logs.push({ event, data }),
  };
  const baseProjection = createRuntimeV2ProjectionPort({
    get: harness.getState,
    set: harness.setState,
    language,
    nextTaskId: () => ++taskId,
    logStoreEvent: runner.logStoreEvent,
  });
  const projectionPort = projectionOverride ? projectionOverride(baseProjection, harness) : baseProjection;
  const recoveryInput = {
    runner,
    identity: { turn: owner, run },
    checkpointPort: harness.port,
    projectionPort,
    cancellation: {
      isPending: () => false,
      waitForTerminal: async () => false,
      dispose: () => {},
    },
  };
  return { ...harness, runner, projectionPort, recoveryInput };
}

function stopExecuteHarness(harness) {
  const { runner } = harness;
  const target = { sessionKey: owner.sessionKey, turnId: owner.turnId, runId: run.runId };
  return commitCanceledTurn({
    ...target,
    scopeKey: owner.workspaceKey,
    sessionId: runner.context.runSessionId,
    reason: "user_canceled",
    message: "The user clicked Stop.",
    controlPlaneFence: captureCanceledTurnControlPlaneFence({ ...target, state: runner.get() }),
    nextTaskId: runner.get()._nextTaskId,
    sessionGet: runner.get,
    getSessionRevisionToken: runner.getSessionRevisionToken,
    persistProjection: async (state) => state,
    publishProjection: runner.publishOwnerScopedRuntimeProjection,
  });
}

test("Execute 2048-event ledger saturation commits emergency terminal, publishes and verifies UI as error or partial", async () => {
  // Error case (no verified mutations)
  const errorCheckpoint = checkpointFor(fullExecuteAggregate());
  const errorHarness = executeBoundaryHarness({ checkpoint: errorCheckpoint, language: "en" });
  const errorSettlement = await runSubmitRuntimeV2Execute(errorHarness.runner);
  assert.equal(errorSettlement.disposition, "projected");
  assert.equal(errorSettlement.outcome.status, "completed");
  assert.equal(errorSettlement.outcome.resultKind, "error");
  const errorState = errorHarness.getState();
  assert.equal(
    verifyRuntimeV2TerminalProjectionPublished(errorState, run, { resultKind: "error" }),
    true,
    "UI store invariants must all pass before returning projected",
  );
  assert.equal(errorState.isGenerating, false);
  assert.equal(errorState.agentStatus, "error");
  assert.equal(errorState.abortController, null);
  assert.equal(errorState.harnessRunMarker.status, "completed");
  assert.equal(errorState.harnessRunMarker.terminalResultKind, "error");
  assert.equal(errorState.conversationTurns[0].status, "error");
  assert.equal(errorState.conversationTurns[0].runtimeOutcome.runId, run.runId);
  assert.equal(
    errorState.taskFlow.filter((b) => b.type === "agent" && b.turnId === owner.turnId && b.visibility === "assistant_final").length,
    1,
  );
  assert.equal(errorState.runtimeEvents.filter((e) => e.type === "run.completed" && e.runId === run.runId).length, 1);
  assert.equal(errorState.runtimeEvents.filter((e) => e.type === "turn.completed" && e.turnId === owner.turnId).length, 1);
  assert.equal(errorState.runtimeV2Checkpoints[owner.turnId].events.length, 2048);

  // Partial case (has verified net workspace edits)
  const partialCheckpoint = checkpointFor(fullExecuteAggregate());
  const partialHarness = executeBoundaryHarness({ checkpoint: partialCheckpoint, language: "zh" });
  const partialSettlement = await settleExecuteCheckpointBoundary(partialHarness.recoveryInput, {
    reasonCode: "checkpoint_event_budget_exceeded",
    hasMutation: true,
  });
  assert.equal(partialSettlement.disposition, "projected");
  assert.equal(partialSettlement.outcome.resultKind, "partial");
  assert.equal(
    verifyRuntimeV2TerminalProjectionPublished(partialHarness.getState(), run, { resultKind: "partial" }),
    true,
  );
  assert.equal(partialHarness.getState().conversationTurns[0].status, "done");
});

function interruptedCanonicalCheckpoint(aggregate = activeAggregate("execute")) {
  aggregate = runtime.transition(
    aggregate,
    nextEvent(aggregate, "phase.changed", {
      run,
      phase: "finalizing",
      reason: "canonical verification finished",
    }),
  );
  const outcome = {
    resultKind: "success",
    reason: "Canonical verification passed cleanly.",
    completedAt: aggregate.updatedAt + 1,
    finalProjectionId: "canonical-final-1",
  };
  aggregate = runtime.transition(aggregate, nextEvent(aggregate, "run.completed", { run, outcome }));
  return { checkpoint: checkpointFor(aggregate), outcome };
}

test("Execute resumes the durable canonical terminal transaction when its ledger has room", async () => {
  const { checkpoint, outcome } = interruptedCanonicalCheckpoint();
  const harness = executeBoundaryHarness({ checkpoint, language: "en" });
  const settlement = await runSubmitRuntimeV2Execute(harness.runner);
  assert.equal(settlement.disposition, "projected");
  assert.equal(settlement.outcome.resultKind, "success");
  assert.equal(settlement.reason, "Canonical verification passed cleanly.");
  assert.deepEqual(harness.getState().runtimeV2EmergencyTerminalEnvelopes, {});
  assert.equal(
    verifyRuntimeV2TerminalProjectionPublished(harness.getState(), run, outcome),
    true,
  );
  const ledger = harness.getState().runtimeV2Checkpoints[owner.turnId].events;
  assert.deepEqual(ledger.slice(-3).map((e) => e.type), ["run.completed", "projection.published", "turn.completed"]);
  assert.equal(ledger.at(-2).projectionId, outcome.finalProjectionId);
  assert.equal(ledger.at(-1).outcome.finalProjectionId, outcome.finalProjectionId);
});

test("Execute projects committed canonical success when a full ledger prevents its terminal acknowledgments", async () => {
  const { checkpoint, outcome } = interruptedCanonicalCheckpoint(fullExecuteAggregate(runtime.MAX_RUNTIME_V2_CHECKPOINT_EVENTS - 2));
  const harness = executeBoundaryHarness({ checkpoint, language: "en" });
  const settlement = await runSubmitRuntimeV2Execute(harness.runner);
  assert.equal(settlement.disposition, "projected");
  assert.equal(settlement.outcome.resultKind, "success");
  assert.equal(settlement.reason, outcome.reason);
  assert.deepEqual(harness.getState().runtimeV2EmergencyTerminalEnvelopes, {});
  assert.equal(verifyRuntimeV2TerminalProjectionPublished(harness.getState(), run, outcome), true);
  assert.equal(harness.getState().runtimeV2Checkpoints[owner.turnId].events.length, 2048);
  const terminalLog = harness.logs.find(
    (entry) => entry.event === "runtime_v2_execute_checkpoint_terminal",
  );
  assert.equal(terminalLog?.data?.canonicalOutcome, true);
  assert.equal(terminalLog?.data?.finalProjectionId, outcome.finalProjectionId);
});

test("Execute returns a scoped projection failure when emergency storage is unavailable", async () => {
  const checkpoint = checkpointFor(fullExecuteAggregate());
  const harness = executeBoundaryHarness({ checkpoint, persistFailure: Error("storage unavailable") });
  const settlement = await runSubmitRuntimeV2Execute(harness.runner);
  assert.equal(settlement.disposition, "projection_failed");
  assert.equal(settlement.identity.runId, run.runId);
  assert.equal(settlement.currentOwner.harnessRunId, run.runId);
  assert.equal(harness.getState().harnessRunMarker.status, "running", "the outer owner must release the UI");
  assert.deepEqual(harness.getState().runtimeV2EmergencyTerminalEnvelopes, {});
  assert.deepEqual(harness.getState().taskFlow, []);
  assert.equal(harness.getState().runtimeV2Checkpoints[owner.turnId].events.length, checkpoint.events.length);
});

test("Execute emergency storage failure does not settle a new owner", async () => {
  const checkpoint = checkpointFor(fullExecuteAggregate());
  const successor = { ...run, runId: "successor", status: "running" };
  const harness = executeBoundaryHarness({
    checkpoint,
    persistFailure: (patch) => {
      if (!patch.runtimeSnapshot?.runtimeV2EmergencyTerminalEnvelopes) return;
      harness.setState({ harnessRunMarker: successor });
      return Error("storage unavailable");
    },
  });
  const settlement = await runSubmitRuntimeV2Execute(harness.runner);
  assert.equal(settlement.disposition, "superseded");
  assert.equal(settlement.currentOwner.harnessRunId, successor.runId);
  assert.equal(harness.getState().harnessRunMarker, successor);
  assert.equal(harness.getState().isGenerating, true);
  assert.deepEqual(harness.getState().taskFlow, []);
  assert.equal(harness.persisted.filter((patch) => patch.runtimeSnapshot?.runtimeV2EmergencyTerminalEnvelopes).length, 1);
});

test("Execute restart restoration publishes and verifies an already-persisted emergency terminal envelope", async () => {
  const checkpoint = checkpointFor(fullExecuteAggregate());
  const envelope = runtime.createRuntimeV2EmergencyTerminalEnvelope({
    owner,
    run,
    resultKind: "partial",
    reasonCode: "checkpoint_event_budget_exceeded",
    language: "zh",
    at: 1_800_000_000_001,
    lastRevision: checkpoint.revision,
    hasMutation: true,
  });
  const harness = executeBoundaryHarness({ checkpoint, envelope, language: "zh" });
  // UI is still unprojected / spinning at restart entry
  assert.equal(harness.getState().isGenerating, true);
  assert.equal(harness.getState().runtimeEvents.length, 0);

  const restored = await restoreRuntimeV2ExecuteEmergencyTerminal(harness.recoveryInput);
  assert.ok(restored);
  assert.equal(restored.disposition, "projected");
  assert.equal(restored.outcome.resultKind, "partial");
  assert.equal(
    harness.logs.some((entry) => entry.event === "runtime_v2_execute_emergency_terminal_restored"),
    true,
  );
  assert.equal(
    verifyRuntimeV2TerminalProjectionPublished(harness.getState(), run, { resultKind: "partial" }),
    true,
  );
  assert.equal(harness.getState().isGenerating, false);
  assert.equal(harness.getState().abortController, null);
});

test("Silent owner_mismatch no-op from projection.publish() returns superseded and never projected", async () => {
  const checkpoint = checkpointFor(fullExecuteAggregate());
  const harness = executeBoundaryHarness({
    checkpoint,
    projectionOverride: (baseProjection, h) => ({
      async publish(entry) {
        // Simulate another run claiming the active UI owner right before publish checks ownership,
        // causing projectionPort.publish() to silently return void without mutating the store.
        h.setState({
          harnessRunMarker: { ...run, runId: "newer-owner-run", status: "running" },
        });
        return baseProjection.publish(entry);
      },
    }),
  });

  const settlement = await settleExecuteCheckpointBoundary(harness.recoveryInput, {
    reasonCode: "checkpoint_event_budget_exceeded",
    hasMutation: false,
  });
  assert.equal(settlement.disposition, "superseded");
  assert.equal(harness.getState().isGenerating, true, "superseded run must not hijack newer UI state");
});

test("Persistent projection failure returns projection_failed and re-entry replays persisted emergency terminal", async () => {
  const checkpoint = checkpointFor(fullExecuteAggregate());
  // Owner holds lock, emergency envelope commits, but projectionPort.publish() silently fails to update UI store
  const failingHarness = executeBoundaryHarness({
    checkpoint,
    language: "en",
    projectionOverride: () => ({
      async publish() {
        // Silent no-op while store stays unprojected and isGenerating remains true
      },
    }),
  });

  const failedSettlement = await settleExecuteCheckpointBoundary(failingHarness.recoveryInput, {
    reasonCode: "checkpoint_event_budget_exceeded",
    hasMutation: false,
  });
  assert.equal(failedSettlement.disposition, "projection_failed");
  const committedEnvelope = failingHarness.getState().runtimeV2EmergencyTerminalEnvelopes[owner.turnId];
  assert.ok(committedEnvelope, "emergency terminal envelope was durably committed before projection verification failed");

  // On recovery / re-entry with a working projection port, the persisted terminal replays and unlocks UI
  const replayHarness = executeBoundaryHarness({
    checkpoint,
    envelope: JSON.parse(JSON.stringify(committedEnvelope)),
    language: "en",
  });
  const replayed = await restoreRuntimeV2ExecuteEmergencyTerminal(replayHarness.recoveryInput);
  assert.ok(replayed);
  assert.equal(replayed.disposition, "projected");
  assert.equal(replayed.outcome.resultKind, committedEnvelope.resultKind);
  assert.equal(
    verifyRuntimeV2TerminalProjectionPublished(replayHarness.getState(), run, {
      resultKind: committedEnvelope.resultKind,
    }),
    true,
  );
  assert.equal(replayHarness.getState().isGenerating, false);
});

test("Execute Stop race shares terminal builder and leaves a single assistant_final block", async () => {
  const checkpoint = checkpointFor(fullExecuteAggregate());
  const abortCtrl = new AbortController();
  abortCtrl.abort();
  const staleFinalBlock = {
    id: 55,
    turnId: owner.turnId,
    type: "agent",
    content: "Stale partial draft",
    streaming: false,
    hiddenProcess: false,
    visibility: "assistant_final",
    runtimeProjectionKey: "stale-final-key",
  };
  const harness = executeBoundaryHarness({
    checkpoint,
    abortCtrl,
    language: "en",
    initialTaskFlow: [staleFinalBlock],
  });
  const { cancellation } = beginSessionCancellation(owner.sessionKey, owner.turnId, async () => {
    const stop = await stopExecuteHarness(harness);
    assert.equal(stop.disposition, "committed_durable");
    return { terminalSettled: stop.committed, queueDisposition: "dispatch", disposition: stop.disposition };
  });
  harness.recoveryInput.cancellation = {
    isPending: () => true,
    waitForTerminal: () => cancellation.promise.then((res) => res.terminalSettled, () => false),
    dispose: () => {},
  };

  const settlement = await settleExecuteCheckpointBoundary(harness.recoveryInput, {
    reasonCode: "checkpoint_event_budget_exceeded",
    hasMutation: false,
  });
  await cancellation.promise;
  assert.equal(settlement.disposition, "projected");
  assert.equal(settlement.outcome.status, "aborted");
  const state = harness.getState();
  const finalBlocks = state.taskFlow.filter(
    (b) => b.type === "agent" && b.turnId === owner.turnId && b.visibility === "assistant_final",
  );
  assert.equal(finalBlocks.length, 1, "stale assistant_final block must be demoted so only one remains");
  assert.notEqual(finalBlocks[0].id, staleFinalBlock.id);
  const demoted = state.taskFlow.find((b) => b.id === staleFinalBlock.id);
  assert.equal(demoted.visibility, "assistant_update");
  assert.equal(
    verifyRuntimeV2TerminalProjectionPublished(state, run, { resultKind: "canceled" }),
    true,
  );
});

test("late Stop preserves the published projection of a committed Execute error", async () => {
  const checkpoint = checkpointFor(fullExecuteAggregate());
  const harness = executeBoundaryHarness({ checkpoint, language: "en" });
  const settlement = await runSubmitRuntimeV2Execute(harness.runner);
  assert.equal(settlement.disposition, "projected");
  assert.equal(settlement.outcome.resultKind, "error");
  const closed = harness.getState();
  const expectedFinal = closed.taskFlow.find((block) => block.visibility === "assistant_final");
  assert.equal(expectedFinal.content, settlement.reason);

  const stop = await stopExecuteHarness(harness);
  assert.equal(stop.disposition, "already_closed_durable");
  const after = harness.getState();
  assert.deepEqual(after.taskFlow.filter((block) => block.visibility === "assistant_final"), [expectedFinal]);
  assert.equal(after.conversationTurns[0].runtimeOutcome.resultKind, "error");
  assert.equal(after.conversationTurns[0].runtimeOutcome.reason, settlement.reason);
  assert.equal(verifyRuntimeV2TerminalProjectionPublished(after, run, { resultKind: "error" }), true);
});
