import test from 'node:test';
import assert from 'node:assert/strict';
import { createTsModuleLoader } from './tsModuleLoader.mjs';

const load = createTsModuleLoader();
const runtime = load('src/lib/runtime/index.ts');
const { createRuntimeV2CheckpointPort } = load('src/store/runtime/checkpointPort.ts');
const { resolveStoreEventLogLevel, RUNTIME_V2_SLOW_CHECKPOINT_MS } = load('src/lib/storeLogLevel.ts');
const turn = { workspaceKey: '/fixture', sessionKey: 'session', sessionEpoch: 'epoch', clientSubmissionId: 'submission', turnId: 'turn' };
function checkpoint() {
  const aggregate = runtime.transition(null, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, type: 'turn.admitted', sequence: 0,
    eventId: 'admitted', at: 1, turn, strategy: 'plan', objective: 'PRIVATE_PLAN_BODY', acceptanceCriteria: [], constraints: [] });
  return runtime.createRuntimeV2Checkpoint({ aggregate, revision: 1, updatedAt: aggregate.updatedAt });
}
function persisted() { return JSON.parse(JSON.stringify(runtime.serializeRuntimeV2CheckpointMap({ turn: checkpoint() }).turn)); }

test('checkpoint filtering reports exact bounded failure codes without source contents', () => {
  for (const [mutate, code] of [
    [value => { value.aggregateDigest = 'wrong'; }, 'aggregate_digest_mismatch'],
    [value => { value.events[0].sequence = 7; }, 'event_replay_rejected'],
    [value => { value.updatedAt = 0; }, 'updated_at_stale'],
    [value => { value.events = []; }, 'events_missing'],
  ]) {
    const value = persisted(); mutate(value); const diagnostics = [];
    assert.deepEqual(runtime.normalizeRuntimeV2CheckpointMap({ turn: value }, turn, { onRejected: diagnostic => diagnostics.push(diagnostic) }), {});
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].code, code);
    assert.equal(diagnostics[0].turnId, 'turn');
    assert.equal(diagnostics[0].eventCount, value.events.length);
    assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_PLAN_BODY/);
  }
});

test('same-owner invalid ledgers cannot be silently removed from a successful save', () => {
  const value = persisted(); value.aggregateDigest = 'wrong'; const diagnostics = [];
  assert.throws(() => runtime.serializeRuntimeV2CheckpointMap({ turn: value }, turn, { onRejected: diagnostic => diagnostics.push(diagnostic) }),
    error => error.code === 'RUNTIME_V2_CHECKPOINT_WRITE_BOUNDARY' && error.reasonCode === 'checkpoint_persist_failed');
  assert.equal(diagnostics[0].code, 'aggregate_digest_mismatch');
  assert.throws(() => runtime.normalizeRuntimeV2CheckpointMap({ turn: value }, turn, { rejectInvalid: true, onRejected() {} }), /checkpoint_persist_failed/);
});

test('owner fencing still filters unrelated historical ledgers with an explicit diagnostic', () => {
  const value = persisted(); const diagnostics = [];
  assert.deepEqual(runtime.serializeRuntimeV2CheckpointMap({ turn: value }, { sessionEpoch: 'replacement' }, { onRejected: diagnostic => diagnostics.push(diagnostic) }), {});
  assert.equal(diagnostics[0].code, 'owner_mismatch');
});

test('checkpoint filter log identifies the expected owner without recording event contents', (t) => {
  const log = t.mock.method(console, 'warn', () => {});
  const expectedOwner = { workspaceKey: '/other', sessionKey: 'other-session', sessionEpoch: 'replacement' };
  assert.deepEqual(runtime.normalizeRuntimeV2CheckpointMap({ turn: persisted() }, expectedOwner), {});
  assert.equal(log.mock.callCount(), 1);
  const [label, payload] = log.mock.calls[0].arguments;
  assert.equal(label, '[runtime_v2_checkpoint_filtered]');
  const parsed = JSON.parse(payload);
  assert.deepEqual(parsed.expectedOwner, expectedOwner);
  assert.equal(parsed.diagnostics[0].sessionKey, 'session');
  assert.equal(parsed.diagnostics[0].expectedTurnId, 'turn');
  assert.doesNotMatch(payload, /PRIVATE_PLAN_BODY/);
});

test('durable checkpoint telemetry retains slow projections, tool fences, and terminal receipts', async (t) => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const logs = [];
  const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId,
    runId: 'run', parentRunId: null, attemptId: 'attempt' };
  let state = { runtimeV2Checkpoints: { turn: checkpoint() },
    sessionsByWorkspace: { '/fixture': [{ id: 1 }] }, config: { sessionRecordingEnabled: true } };
  let persistCount = 0;
  let lastPersistedSnapshot = null;
  let persistElapsedMs = 0;
  const port = createRuntimeV2CheckpointPort({
    get: () => state, set() {}, scopeKey: '/fixture', sessionId: 1,
    getSessionRevisionToken: () => state, sanitizeTaskBlocksForPersist: blocks => blocks,
    buildSessionRuntimeSnapshot: candidate => candidate.runtimeV2Checkpoints,
    persistSessionRecord: async (_scope, session) => {
      persistCount += 1;
      lastPersistedSnapshot = session.runtimeSnapshot;
      now += persistElapsedMs;
    },
    publishOwnerScopedRuntimeProjection: ({ projectedState }) => {
      state = projectedState;
      return { published: true };
    },
    logStoreEvent: (name, data) => logs.push({ name, data, level: resolveStoreEventLogLevel(name, data) }),
  });
  async function append(type, fields) {
    const base = state.runtimeV2Checkpoints.turn;
    const event = { type, run, schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: base.aggregate.nextSequence, eventId: `event-${base.revision}`, at: ++now, ...fields };
    const result = await port.append({ owner: turn, expectedRevision: base.revision, event });
    assert.equal(result.disposition, 'committed');
    assert.equal(state.runtimeV2Checkpoints.turn.events.at(-1).eventId, event.eventId);
  }
  function publish(audience, id, kind) {
    return append('projection.published', { audience, projectionId: id,
      projection: { id, audience, kind, dedupeKey: id, markdown: 'PRIVATE_PLAN_BODY' } });
  }

  await append('run.started', { phase: 'planning' });
  await append('subagents.scheduled', {
    maxActiveSubagents: 1,
    jobs: [{
      id: 'child-1',
      parentRunId: run.runId,
      run: { ...run, runId: 'child-run-1', parentRunId: run.runId, attemptId: 'child-attempt-1' },
      scopeKey: 'child-scope',
      taskKind: 'investigate',
      accessMode: 'read',
      objective: 'Inspect fixture',
      allowedPaths: ['src/index.ts'],
      status: 'queued',
      firstTokenAt: null,
      closedAt: null,
      summary: null,
      createdAt: now,
    }],
  });
  const persistsAfterStart = persistCount;
  await append('subagent.telemetry', { telemetry: { jobId: 'child-1', phase: 'request_opened', at: now } });
  assert.equal(persistCount, persistsAfterStart, 'subagent.telemetry must skip synchronous disk flush');
  await publish('capsule_live', 'capsule', 'live_action');
  assert.equal(logs.length, 3);
  assert.equal(persistCount, persistsAfterStart, 'non-final capsule_live projection must skip synchronous disk flush');
  persistElapsedMs = RUNTIME_V2_SLOW_CHECKPOINT_MS;
  await publish('timeline', 'timeline-1', 'timeline');
  assert.equal(persistCount, persistsAfterStart, 'non-final timeline projection must skip synchronous disk flush');
  assert.equal(logs.length, 3);
  persistElapsedMs = 0;
  await append('command.scheduled', { command: { kind: 'execute_tool', run, phase: 'planning',
    idempotencyKey: 'read', payload: { toolName: 'read_file', toolCallId: 'read-1' } } });
  assert.equal(persistCount, persistsAfterStart + 1, 'side-effect fence must flush immediately including buffered projections');
  assert.ok(lastPersistedSnapshot.turn.events.some(event => event.projectionId === 'timeline-1'));
  assert.ok(lastPersistedSnapshot.turn.events.some(event => event.type === 'subagent.telemetry'));
  assert.equal(logs.at(-1).data.sideEffectFence, true);
  assert.equal(logs.at(-1).data.commandKind, 'execute_tool');
  await append('tool.completed', { status: 'succeeded', evidence: [], idempotencyKey: 'read' });
  const outcome = { resultKind: 'partial', reason: 'fixture', completedAt: now, finalProjectionId: 'final' };
  await append('run.completed', { outcome });
  persistElapsedMs = RUNTIME_V2_SLOW_CHECKPOINT_MS;
  await publish('final', 'final', 'final');
  assert.equal(logs.at(-1).data.eventType, 'projection.published');
  assert.equal(logs.at(-1).level, 'warn');
  persistElapsedMs = 0;
  await append('turn.completed', { turn, runId: run.runId, outcome });
  assert.deepEqual(logs.map(entry => entry.data.eventType), ['run.started', 'subagents.scheduled', 'subagent.telemetry',
    'command.scheduled', 'tool.completed', 'run.completed', 'projection.published', 'turn.completed']);
  assert.equal(logs.at(-1).data.runId, run.runId);
  assert.equal(logs.at(-1).data.resultKind, 'partial');
  assert.doesNotMatch(JSON.stringify(logs), /PRIVATE_PLAN_BODY/);
});

test('a same-session ledger under the wrong Turn key is a save error, not unrelated history', () => {
  const value = persisted();
  assert.throws(() => runtime.serializeRuntimeV2CheckpointMap({ wrong: value }, turn, { onRejected() {} }), /checkpoint_persist_failed/);
});

test('valid checkpoint save preserves the exact ledger and cold restore digest', () => {
  const value = checkpoint(); const diagnostics = [];
  const saved = runtime.serializeRuntimeV2CheckpointMap({ turn: value }, turn, { onRejected: diagnostic => diagnostics.push(diagnostic) }).turn;
  assert.strictEqual(saved.events, value.events);
  assert.equal(saved.engineVersion, 'v2');
  assert.equal(saved.schemaVersion, 'turn-runtime-checkpoint.v5');
  assert.equal(saved.events[0].schemaVersion, 'runtime-v2-event.v1');
  assert.equal(saved.aggregateDigest, 'runtime-v2-aggregate-sha256-a2f83a41e49c8b8ba37dfd107a0300698144a4755f6a5b05100b485ff258400d', 'already JSON-stable ledgers retain their previous digest');
  assert.equal(saved.aggregateDigest, value.aggregateDigest);
  assert.equal(saved.events.length, value.events.length);
  assert.equal('aggregate' in saved, false);
  assert.deepEqual(runtime.normalizeRuntimeV2Checkpoint(JSON.parse(JSON.stringify(saved)), turn).aggregate, value.aggregate);
  assert.deepEqual(diagnostics, []);
});

test('a release label cannot replace the persisted admission marker', () => {
  const { resolveRuntimeEngineVersion } = load('src/lib/runtimeEngineSelection.ts');
  const saved = persisted();
  assert.equal(resolveRuntimeEngineVersion(saved.engineVersion), 'v2');
  for (const engineVersion of ['v3', 'runtime', undefined]) {
    assert.equal(resolveRuntimeEngineVersion(engineVersion), 'legacy');
    const rejected = [];
    const restored = runtime.normalizeRuntimeV2Checkpoint({ ...saved, engineVersion }, turn, item => rejected.push(item.code));
    assert.equal(restored, null);
    assert.deepEqual(rejected, ['unsupported_engine']);
  }
});

test('durable JSON omits optional request fields without invalidating the checkpoint digest', () => {
  const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId,
    runId: 'run', parentRunId: null, attemptId: 'attempt' };
  let live = checkpoint();
  const append = (event) => {
    const result = runtime.appendRuntimeV2Checkpoint({ checkpoint: live, owner: turn, expectedRevision: live.revision, event: {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: live.aggregate.nextSequence,
      eventId: `event-${live.aggregate.nextSequence}`, at: live.updatedAt + 1, run, ...event,
    } });
    assert.equal(result.disposition, 'committed');
    live = result.checkpoint;
  };
  append({ type: 'run.started', phase: 'planning' });
  append({ type: 'command.scheduled', command: { kind: 'request_model', idempotencyKey: 'request', phase: 'planning', run,
    payload: { stage: 'discovery', audit: { optional: undefined, checks: [undefined, , { tool: 'inspect', optional: undefined }] } },
  } });

  const raw = JSON.parse(JSON.stringify(runtime.serializeRuntimeV2CheckpointMap({ turn: live }, turn).turn));
  assert.deepEqual(raw.events.at(-1).command.payload.audit, { checks: [null, null, { tool: 'inspect' }] });
  const diagnostics = [];
  const restored = runtime.normalizeRuntimeV2Checkpoint(raw, turn, diagnostic => diagnostics.push(diagnostic));
  assert.ok(restored, 'a valid ledger must replay after the same JSON encoding used by SQLite');
  assert.equal(restored.aggregateDigest, live.aggregateDigest);
  assert.deepEqual(restored.scheduledCommands[0].payload.audit, { checks: [null, null, { tool: 'inspect' }] });
  assert.deepEqual(diagnostics, []);

  const corrupted = structuredClone(raw);
  corrupted.events.at(-1).command.payload.audit.checks[2].tool = 'write';
  assert.equal(runtime.normalizeRuntimeV2Checkpoint(corrupted, turn, diagnostic => diagnostics.push(diagnostic)), null);
  assert.equal(diagnostics[0].code, 'aggregate_digest_mismatch');
});

test('v5 restores an old empty-surface answer only when its original live budget digest matches', () => {
  const run = { ...turn, runId: 'run', attemptId: 'attempt', parentRunId: null };
  let state = checkpoint().aggregate;
  const append = (type, fields) => {
    const sequence = state.nextSequence;
    state = runtime.transition(state, { type, run, schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence,
      eventId: 'event-' + sequence, at: 1 + sequence, ...fields });
  };
  append('run.started', { phase: 'planning' });
  const command = { kind: 'request_model', idempotencyKey: 'answer', phase: 'planning', run, payload: { mode: 'conclude' } };
  append('command.scheduled', { command });
  append('provider.responded', { idempotencyKey: command.idempotencyKey, result: {
    visibleText: 'Delivered', diagnostics: [], toolCalls: [], nextRequestReadBudget: {
      inputBudget: 8000, staticReadWindowChars: 1024, protectedAnchorMessages: [{ role: 'system', content: 'private context' }],
      measureMessages() { return 0; }, measureNextFixedTokens() { return 0; },
    },
  } });
  const raw = JSON.parse(JSON.stringify({ ...persisted(), events: state.events, revision: state.nextSequence,
    updatedAt: state.updatedAt, aggregateDigest: runtime.runtimeV2AggregateDigest(state) }));
  const restored = runtime.normalizeRuntimeV2Checkpoint(raw, turn);
  assert.ok(restored);
  assert.deepEqual(restored.events.at(-1).result, { visibleText: 'Delivered', diagnostics: [], toolCalls: [] });
  assert.equal(restored.aggregateDigest, runtime.runtimeV2AggregateDigest(restored.aggregate));
  const saved = JSON.parse(JSON.stringify(runtime.serializeRuntimeV2CheckpointMap({ turn: restored }))).turn;
  assert.doesNotMatch(JSON.stringify(saved), /nextRequestReadBudget|private context/);
  assert.equal(runtime.normalizeRuntimeV2Checkpoint(saved, turn).aggregateDigest, restored.aggregateDigest);
  for (const alter of [
    value => { value.events.at(-1).result.visibleText = 'changed'; },
    value => { value.events.at(-1).result.nextRequestReadBudget.inputBudget++; },
    value => { value.events.at(-1).result.nextRequestReadBudget.measureMessages = null; },
    value => { value.events[0].objective = 'changed'; },
    value => { value.aggregateDigest = 'wrong'; },
  ]) {
    const tampered = structuredClone(raw);
    alter(tampered);
    assert.equal(runtime.normalizeRuntimeV2Checkpoint(tampered, turn), null);
  }
});

test('async live appends preserve the replay digest and reject stale writes', async () => {
  const { createAsyncRuntimeV2CheckpointAppender } = load('src/lib/runtime/checkpoint.ts');
  const appendLive = createAsyncRuntimeV2CheckpointAppender();
  const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId,
    runId: 'run', parentRunId: null, attemptId: 'attempt' };
  let base = checkpoint();
  const makeEvent = (type, fields) => ({ type, run, schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence: base.aggregate.nextSequence, eventId: `async-${base.revision}`, at: base.updatedAt + 1, ...fields });
  for (let index = 0; index < 10; index++) {
    const event = index === 0 ? makeEvent('run.started', { phase: 'planning' }) : makeEvent('observation.recorded', {
      evidence: { id: `E${index}`, kind: 'tool', target: `Assets/代码-${index}.cs`, version: null },
      modelContent: 'Structured compiler data 🧪\n'.repeat(300),
    });
    const args = { checkpoint: base, owner: turn, expectedRevision: base.revision, event };
    const expected = runtime.appendRuntimeV2Checkpoint(args);
    const live = await appendLive(args);
    assert.equal(live.disposition, 'committed');
    assert.equal(live.checkpoint.aggregateDigest, expected.checkpoint.aggregateDigest);
    assert.equal((await appendLive({ ...args, checkpoint: live.checkpoint })).disposition, 'idempotent');
    assert.equal((await appendLive({ ...args, checkpoint: live.checkpoint, event: { ...event, eventId: 'other-writer' } })).disposition, 'conflict');
    base = live.checkpoint;
  }
  const encoded = runtime.serializeRuntimeV2CheckpointMap({ turn: base }).turn;
  assert.equal(runtime.normalizeRuntimeV2Checkpoint(JSON.parse(JSON.stringify(encoded)), turn).aggregateDigest, base.aggregateDigest);
  const encodedAgain = runtime.serializeRuntimeV2CheckpointMap({ turn: base }).turn;
  assert.strictEqual(encodedAgain, encoded, "unchanged immutable checkpoints reuse the cached serialized entry");
  assert.deepEqual(encodedAgain, encoded);
});

test('dispatchCommandKey timeline projections flush durably before tool execution and block duplicate replay on crash recovery', async () => {
  const { mayHaveDispatched, uncertainEffects } = load('src/lib/runtime/effectDispatch.ts');
  const { serializeRuntimeV2CheckpointMap, normalizeRuntimeV2Checkpoint } = runtime;
  const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId,
    runId: 'run-effect-fence', parentRunId: null, attemptId: 'attempt-effect-fence' };

  function createDurableHarness(options = {}) {
    let persistedJson = null;
    let crashed = false;
    let seq = 0;
    let toolExecutions = 0;
    const logs = [];
    let state = {
      runtimeV2Checkpoints: {},
      sessionsByWorkspace: { '/fixture': [{ id: 1 }] },
      config: { sessionRecordingEnabled: true },
    };

    const makePort = () => createRuntimeV2CheckpointPort({
      get: () => state,
      set() {},
      scopeKey: '/fixture',
      sessionId: 1,
      getSessionRevisionToken: () => state,
      sanitizeTaskBlocksForPersist: blocks => blocks,
      buildSessionRuntimeSnapshot: candidate =>
        JSON.parse(JSON.stringify(serializeRuntimeV2CheckpointMap(candidate.runtimeV2Checkpoints, turn))),
      persistSessionRecord: async (_scope, session) => {
        const snapshotEvents = session.runtimeSnapshot?.turn?.events || [];
        const hasDispatchFence = snapshotEvents.some(event => event.type === 'projection.published' && event.dispatchCommandKey);
        if (options.failOnDispatchFencePersist && hasDispatchFence && !options.allowAfterFail?.()) {
          throw new Error('simulated_disk_write_failure');
        }
        if (crashed) throw new Error('simulated_post_effect_crash');
        persistedJson = JSON.stringify(session.runtimeSnapshot);
      },
      publishOwnerScopedRuntimeProjection: ({ projectedState }) => {
        state = projectedState;
        return { published: true };
      },
      logStoreEvent: (name, data) => logs.push({ name, data }),
    });

    const makeController = (snapshot, toolImpl) => new runtime.RuntimeV2Controller({
      checkpoint: makePort(),
      tool: {
        execute: async input => {
          toolExecutions += 1;
          return toolImpl(input);
        },
      },
      projection: { publish: async () => {} },
      clockId: { now: () => 1_000 + seq, nextId: scope => `${scope}-${++seq}` },
    }, snapshot);

    const coldReloadController = (toolImpl) => {
      crashed = false;
      const rawMap = persistedJson ? JSON.parse(persistedJson) : {};
      const restored = normalizeRuntimeV2Checkpoint(rawMap.turn, turn);
      assert.ok(restored, 'persisted snapshot must deserialize cleanly on cold recovery');
      state = {
        runtimeV2Checkpoints: { turn: restored },
        sessionsByWorkspace: { '/fixture': [{ id: 1 }] },
        config: { sessionRecordingEnabled: true },
      };
      return { controller: makeController(restored, toolImpl), checkpoint: restored };
    };

    const effectCommand = {
      kind: 'execute_tool',
      phase: 'acting',
      run,
      idempotencyKey: 'write-cmd-1',
      requiresDispatchCommit: true,
      payload: {
        toolName: 'write_file',
        toolCallId: 'call-write-1',
        target: 'src/demo.ts',
        arguments: { path: 'src/demo.ts', content: 'export const x = 1;\n' },
      },
    };

    return {
      logs,
      effectCommand,
      get toolExecutions() { return toolExecutions; },
      get persistedSnapshot() { return persistedJson ? JSON.parse(persistedJson) : null; },
      crash() { crashed = true; },
      makeController,
      coldReloadController,
      async admitAndSchedule() {
        const ctrl = makeController(undefined, async () => {
          throw new Error('unexpected immediate execution');
        });
        await ctrl.admit({ turn, run, initialPhase: 'acting', strategy: 'execute', objective: 'Write file', acceptanceCriteria: [], constraints: [] });
        await ctrl.schedule(effectCommand);
        return ctrl;
      },
    };
  }

  // 1. Crash after command.scheduled, before dispatch: cold resume executes once.
  {
    const h = createDurableHarness();
    await h.admitAndSchedule();
    assert.equal(h.persistedSnapshot.turn.events.some(e => e.dispatchCommandKey === 'write-cmd-1'), false);
    const { controller: recovered } = h.coldReloadController(async ({ command }) => ({
      type: 'tool.completed', run, idempotencyKey: command.idempotencyKey, status: 'succeeded', evidence: [],
    }));
    assert.equal(await recovered.resumeScheduled(), true);
    assert.equal(h.toolExecutions, 1);
  }

  // 2. Crash AFTER tool side-effect occurs and BEFORE tool.completed receipt is persisted:
  //    dispatchCommandKey MUST already be in persistedSnapshot so cold recovery refuses replay.
  {
    const h = createDurableHarness();
    const ctrl = await h.admitAndSchedule();
    await assert.rejects(
      h.makeController(ctrl.snapshot(), async () => {
        h.crash();
        throw new Error('process_died_before_receipt_save');
      }).resumeScheduled(),
      /checkpoint_persist_failed|process_died_before_receipt_save/,
    );
    assert.equal(h.toolExecutions, 1);
    assert.ok(
      h.persistedSnapshot.turn.events.some(
        e => e.type === 'projection.published' && e.dispatchCommandKey === 'write-cmd-1',
      ),
      'dispatchCommandKey timeline projection must be flushed synchronously to disk before tool execution',
    );
    const fenceLog = h.logs.find(
      entry => entry.name === 'runtime_v2_ledger_committed' && entry.data.dispatchCommandKey === 'write-cmd-1',
    );
    assert.ok(fenceLog);
    assert.equal(fenceLog.data.sideEffectFence, true);
    assert.equal(fenceLog.data.commandKey, 'write-cmd-1');

    const { controller: recovered, checkpoint: reloaded } = h.coldReloadController(async ({ command }) => ({
      type: 'tool.completed', run, idempotencyKey: command.idempotencyKey, status: 'succeeded', evidence: [],
    }));
    assert.equal(mayHaveDispatched(reloaded.aggregate, h.effectCommand), true);
    assert.equal(await recovered.resumeScheduled(), true);
    assert.equal(h.toolExecutions, 1, 'cold recovery must not replay an effect whose dispatch fence persisted');
    assert.equal(uncertainEffects(recovered.snapshot().aggregate).length, 1);
  }

  // 3. Crash AFTER tool.completed receipt is persisted: cold recovery is a no-op (still 1 execution).
  {
    const h = createDurableHarness();
    const ctrl = await h.admitAndSchedule();
    await h.makeController(ctrl.snapshot(), async ({ command }) => ({
      type: 'tool.completed', run, idempotencyKey: command.idempotencyKey, status: 'succeeded', evidence: [],
    })).resumeScheduled();
    const { controller: recovered } = h.coldReloadController(async () => {
      throw new Error('must not re-execute completed command');
    });
    assert.equal(await recovered.resumeScheduled(), false);
    assert.equal(h.toolExecutions, 1);
  }

  // 4. Failure to persist the dispatchCommandKey projection must abort dispatch BEFORE tool.execute runs.
  {
    const h = createDurableHarness({ failOnDispatchFencePersist: true });
    const ctrl = await h.admitAndSchedule();
    await ctrl.resumeScheduled();
    assert.equal(h.toolExecutions, 0, 'tool.execute must never run when persisting dispatchCommandKey fails');
    assert.ok(
      h.logs.some(entry => entry.name === 'runtime_v2_checkpoint_persist_failed'),
      'checkpoint persistence failure must be logged',
    );
    const completed = ctrl.snapshot().aggregate.events.find(e => e.type === 'command.completed');
    assert.equal(completed?.status, 'failed');
    assert.equal(uncertainEffects(ctrl.snapshot().aggregate).length, 0);
  }

  // 5. Pre-fix checkpoint carrying requiresDispatchCommit without dispatchFenceDurable
  //    and without a persisted dispatchCommandKey must be treated as effect_outcome_unknown
  //    (0 duplicate replays on cold recovery).
  {
    const h = createDurableHarness();
    const ctrl = await h.admitAndSchedule();
    const rawMap = h.persistedSnapshot;
    const strippedEvents = rawMap.turn.events.map(event => {
      if (event.type !== 'command.scheduled' || event.command?.idempotencyKey !== 'write-cmd-1') return event;
      assert.equal(event.requiresDispatchCommit, true);
      assert.equal(event.dispatchFenceDurable, true);
      const { dispatchFenceDurable: _removed, ...legacyScheduled } = event;
      return legacyScheduled;
    });
    const legacyCheckpoint = runtime.createRuntimeV2Checkpoint({
      revision: ctrl.snapshot().revision,
      aggregate: runtime.replayRuntimeV2Events(strippedEvents),
      updatedAt: Date.now(),
    });
    const serializedLegacy = serializeRuntimeV2CheckpointMap({ turn: legacyCheckpoint }, turn);
    const reloaded = normalizeRuntimeV2Checkpoint(serializedLegacy.turn, turn);
    assert.ok(reloaded);
    assert.equal(mayHaveDispatched(reloaded.aggregate, h.effectCommand), true);
    const recovered = h.makeController(reloaded, async () => {
      throw new Error('must not replay pre-fix checkpoint effect');
    });
    assert.equal(await recovered.resumeScheduled(), true);
    assert.equal(h.toolExecutions, 0, 'pre-fix checkpoint without dispatchFenceDurable must not replay');
    assert.equal(uncertainEffects(recovered.snapshot().aggregate).length, 1);
  }
});

test('checkpointPort emits pauseRequestId/pauseReasonCode/pauseKind and resumeRequestId on ledger commits', async () => {
  const logs = [];
  let state = {
    runtimeV2Checkpoints: {},
    sessionsByWorkspace: { '/fixture': [{ id: 1 }] },
    config: { sessionRecordingEnabled: true },
  };
  const port = createRuntimeV2CheckpointPort({
    get: () => state,
    set() {},
    scopeKey: '/fixture',
    sessionId: 1,
    getSessionRevisionToken: () => state,
    sanitizeTaskBlocksForPersist: blocks => blocks,
    buildSessionRuntimeSnapshot: candidate => candidate.runtimeV2Checkpoints,
    persistSessionRecord: async () => {},
    publishOwnerScopedRuntimeProjection: ({ projectedState }) => {
      state = projectedState;
      return { published: true };
    },
    logStoreEvent: (name, data) => logs.push({ name, data }),
  });
  const run = {
    sessionKey: turn.sessionKey,
    sessionEpoch: turn.sessionEpoch,
    turnId: turn.turnId,
    runId: 'run-pause-log',
    parentRunId: null,
    attemptId: 'attempt-pause-log',
  };
  const ctrl = new runtime.RuntimeV2Controller({
    checkpoint: port,
    tool: { execute: async () => { throw new Error('unused'); } },
    projection: { publish: async () => {} },
    clockId: { now: () => 5_000, nextId: scope => `${scope}-1` },
  });
  await ctrl.admit({ turn, run, initialPhase: 'planning', strategy: 'plan', objective: 'Clarify scope', acceptanceCriteria: [], constraints: [] });
  const questionnaire = {
    revision: 1,
    purpose: 'plan_confirmation',
    title: 'Confirm',
    questions: [
      {
        id: 'choice-1',
        prompt: 'Proceed with change?',
        selectionMode: 'single',
        required: true,
        options: [{ id: 'yes', label: 'Yes' }],
      },
    ],
  };
  const pauseResult = await port.append({
    owner: turn,
    expectedRevision: ctrl.snapshot().revision,
    event: {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: ctrl.snapshot().aggregate.nextSequence,
      eventId: 'ev-pause-1',
      at: 5_001,
      type: 'run.paused',
      run,
      blocker: {
        requestId: 'req-q-1',
        reasonCode: 'user_questionnaire',
        evidenceSequence: 1,
        message: 'Need choice',
        options: ['recheck', 'stop'],
        questionnaire,
      },
    },
  });
  assert.equal(pauseResult.disposition, 'committed');
  const pauseLog = logs.find(entry => entry.name === 'runtime_v2_ledger_committed' && entry.data.eventType === 'run.paused');
  assert.ok(pauseLog, `expected run.paused commit log, got: ${JSON.stringify(logs)}`);
  assert.equal(pauseLog.data.pauseRequestId, 'req-q-1');
  assert.equal(pauseLog.data.pauseReasonCode, 'user_questionnaire');
  assert.equal(pauseLog.data.pauseKind, 'question');

  const afterPause = await port.load({ owner: turn });
  const decisionResult = await port.append({
    owner: turn,
    expectedRevision: afterPause.revision,
    event: {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: afterPause.aggregate.nextSequence,
      eventId: 'ev-decision-1',
      at: 5_002,
      type: 'run.decision_recorded',
      run,
      requestId: 'req-q-1',
      choice: 'recheck',
      answer: {
        requestId: 'req-q-1',
        revision: 1,
        answers: [{ questionId: 'choice-1', selectedValues: ['yes'] }],
      },
    },
  });
  assert.equal(decisionResult.disposition, 'committed');

  const afterDecision = await port.load({ owner: turn });
  const resumeResult = await port.append({
    owner: turn,
    expectedRevision: afterDecision.revision,
    event: {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: afterDecision.aggregate.nextSequence,
      eventId: 'ev-resume-1',
      at: 5_003,
      type: 'run.resumed',
      run,
      requestId: 'req-q-1',
    },
  });
  assert.equal(resumeResult.disposition, 'committed');
  const resumeLog = logs.find(entry => entry.name === 'runtime_v2_ledger_committed' && entry.data.eventType === 'run.resumed');
  assert.ok(resumeLog);
  assert.equal(resumeLog.data.resumeRequestId, 'req-q-1');
});

test('checkpointPort incremental append updates split header digest atomically, handles fallback/conflicts, and fences crash recovery', async () => {
  const { mayHaveDispatched, uncertainEffects } = load('src/lib/runtime/effectDispatch.ts');
  const run = {
    sessionKey: turn.sessionKey,
    sessionEpoch: turn.sessionEpoch,
    turnId: turn.turnId,
    runId: 'run-split-append',
    parentRunId: null,
    attemptId: 'attempt-split-append',
  };

  function createSplitDb() {
    let storageRevision = 0;
    const headers = new Map();
    const eventsByTurn = new Map();
    return {
      get storageRevision() { return storageRevision; },
      saveSnapshot(rawMap) {
        storageRevision += 1;
        for (const [turnId, entry] of Object.entries(rawMap)) {
          const cloned = JSON.parse(JSON.stringify(entry));
          const { events, revision, updatedAt, ...header } = cloned;
          headers.set(turnId, { revision, updatedAt, header, eventCount: events.length });
          eventsByTurn.set(turnId, events);
        }
        return storageRevision;
      },
      appendEvent({ turnId, expectedSessionRevision, expectedCheckpointRevision, event, aggregateDigest, owner }) {
        if (expectedSessionRevision !== storageRevision) {
          throw Object.assign(new Error('revision_conflict'), { code: 'revision_conflict' });
        }
        if (!aggregateDigest || !owner) {
          return { fallbackRequired: true, storageRevision };
        }
        const row = headers.get(turnId);
        if (!row) return { fallbackRequired: true, storageRevision };
        if (JSON.stringify(row.header.owner) !== JSON.stringify(owner)) {
          throw Object.assign(new Error('owner_mismatch'), { code: 'invalid_input' });
        }
        if (row.revision > expectedCheckpointRevision) {
          throw Object.assign(new Error('revision_conflict'), { code: 'revision_conflict' });
        }
        if (row.eventCount !== expectedCheckpointRevision) {
          return { fallbackRequired: true, storageRevision };
        }
        if (row.revision !== expectedCheckpointRevision) {
          throw Object.assign(new Error('revision_conflict'), { code: 'revision_conflict' });
        }
        if (event.sequence !== row.eventCount) {
          throw Object.assign(new Error('sequence_mismatch'), { code: 'invalid_input' });
        }
        const events = [...eventsByTurn.get(turnId), JSON.parse(JSON.stringify(event))];
        eventsByTurn.set(turnId, events);
        storageRevision += 1;
        headers.set(turnId, {
          revision: expectedCheckpointRevision + 1,
          updatedAt: Math.max(row.updatedAt, event.at),
          header: { ...row.header, aggregateDigest },
          eventCount: events.length,
        });
        return {
          fallbackRequired: false,
          storageRevision,
          checkpointRevision: expectedCheckpointRevision + 1,
          checkpointUpdatedAt: Math.max(row.updatedAt, event.at),
          updatedAtMs: event.at,
        };
      },
      loadTurn(turnId) {
        const row = headers.get(turnId);
        if (!row) return null;
        return JSON.parse(JSON.stringify({
          ...row.header,
          revision: row.revision,
          updatedAt: row.updatedAt,
          events: eventsByTurn.get(turnId),
        }));
      },
    };
  }

  const db = createSplitDb();
  const logs = [];
  let state = {
    runtimeV2Checkpoints: {},
    sessionsByWorkspace: { '/fixture': [{ id: 1, storageRevision: 0, storageStatus: 'ok', recordingDisabled: false }] },
    config: { sessionRecordingEnabled: true },
  };
  let seq = 0;
  let toolExecutions = 0;
  let crashAfterEffect = false;
  let crashed = false;
  let injectConflictOnce = false;

  const makePort = () => createRuntimeV2CheckpointPort({
    get: () => state,
    set() {},
    scopeKey: '/fixture',
    sessionId: 1,
    getSessionRevisionToken: () => state,
    sanitizeTaskBlocksForPersist: blocks => blocks,
    buildSessionRuntimeSnapshot: candidate =>
      JSON.parse(JSON.stringify(runtime.serializeRuntimeV2CheckpointMap(candidate.runtimeV2Checkpoints, turn))),
    persistSessionRecord: async (_scope, session) => {
      if (crashed) throw new Error('simulated_post_effect_crash');
      const nextRev = db.saveSnapshot(session.runtimeSnapshot);
      return {
        ...session,
        storageRevision: nextRev,
        storageStatus: 'ok',
        recordingDisabled: false,
      };
    },
    appendCheckpointEvent: async (_scope, _sessionId, payload) => {
      if (crashed) throw new Error('simulated_post_effect_crash');
      if (injectConflictOnce) {
        injectConflictOnce = false;
        throw Object.assign(new Error('revision_conflict'), { code: 'revision_conflict' });
      }
      return db.appendEvent(payload);
    },
    publishOwnerScopedRuntimeProjection: ({ projectedState, durableState }) => {
      state = durableState || projectedState;
      return { published: true };
    },
    logStoreEvent: (name, data) => logs.push({ name, data }),
  });

  const makeController = (snapshot, toolImpl) => new runtime.RuntimeV2Controller({
    checkpoint: makePort(),
    tool: {
      execute: async input => {
        toolExecutions += 1;
        return toolImpl(input);
      },
    },
    projection: { publish: async () => {} },
    clockId: { now: () => 2_000 + seq, nextId: scope => `${scope}-${++seq}` },
  }, snapshot);

  // 1. Initial snapshot save, then single + consecutive append commits.
  const ctrl = makeController(undefined, async ({ command }) => {
    if (crashAfterEffect) throw new Error('crash_before_receipt');
    return { type: 'tool.completed', run, idempotencyKey: command.idempotencyKey, status: 'succeeded', evidence: [] };
  });
  await ctrl.admit({ turn, run, initialPhase: 'acting', strategy: 'execute', objective: 'Append test', acceptanceCriteria: [], constraints: [] });
  const revAfterAdmit = state.runtimeV2Checkpoints.turn.revision;
  assert.equal(revAfterAdmit, 2);
  assert.equal(logs.find(entry => entry.data.eventType === 'turn.admitted')?.data.persistMode, 'snapshot');
  assert.equal(logs.find(entry => entry.data.eventType === 'run.started')?.data.persistMode, 'append');
  assert.equal(runtime.normalizeRuntimeV2Checkpoint(db.loadTurn('turn'), turn)?.aggregateDigest, state.runtimeV2Checkpoints.turn.aggregateDigest);

  // Buffered telemetry followed by a flushable command.scheduled forces snapshot fallback and preserves buffered event.
  const port = makePort();
  const baseForTelemetry = state.runtimeV2Checkpoints.turn;
  const telemetryRes = await port.append({
    owner: turn,
    expectedRevision: baseForTelemetry.revision,
    event: {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: baseForTelemetry.aggregate.nextSequence,
      eventId: 'ev-live-buf',
      at: baseForTelemetry.aggregate.updatedAt,
      type: 'projection.published',
      run,
      audience: 'capsule_live',
      projectionId: 'cap-1',
      projection: { id: 'cap-1', audience: 'capsule_live', kind: 'live_action', dedupeKey: 'cap-1', markdown: 'working' },
    },
  });
  assert.equal(telemetryRes.disposition, 'committed');
  assert.equal(db.loadTurn('turn').events.some(e => e.projectionId === 'cap-1'), false, 'buffered projection must not flush to disk immediately');
  assert.equal(logs.at(-1).data.eventType, 'run.started');

  const effectCommand = {
    kind: 'execute_tool',
    phase: 'acting',
    run,
    idempotencyKey: 'append-write-1',
    requiresDispatchCommit: true,
    payload: {
      toolName: 'write_file',
      toolCallId: 'call-append-write-1',
      target: 'src/a.ts',
      arguments: { path: 'src/a.ts', content: 'export const a = 1;\n' },
    },
  };
  const ctrlAfterBuffer = makeController(state.runtimeV2Checkpoints.turn, async ({ command }) => {
    if (crashAfterEffect) {
      crashed = true;
      throw new Error('crash_before_receipt');
    }
    return { type: 'tool.completed', run, idempotencyKey: command.idempotencyKey, status: 'succeeded', evidence: [] };
  });
  await ctrlAfterBuffer.schedule(effectCommand);
  // Buffered event caused db.eventCount != expectedCheckpointRevision -> fell back to snapshot and kept cap-1.
  assert.equal(logs.at(-1).data.persistMode, 'snapshot');
  const afterSchedule = runtime.normalizeRuntimeV2Checkpoint(db.loadTurn('turn'), turn);
  assert.ok(afterSchedule);
  assert.ok(afterSchedule.events.some(e => e.projectionId === 'cap-1'));

  // Next durable commit uses persistMode: "append" (dispatchCommandKey fence!).
  crashAfterEffect = true;
  await assert.rejects(ctrlAfterBuffer.resumeScheduled(), /checkpoint_persist_failed|crash_before_receipt/);
  crashed = false;
  crashAfterEffect = false;
  assert.equal(toolExecutions, 1);
  const fenceCommit = logs.find(entry => entry.name === 'runtime_v2_ledger_committed' && entry.data.dispatchCommandKey === 'append-write-1');
  assert.ok(fenceCommit);
  assert.equal(fenceCommit.data.persistMode, 'append');

  // Cold reload right after append-committed dispatch fence succeeds with NO aggregate_digest_mismatch and blocks replay!
  const reloadedRaw = db.loadTurn('turn');
  const reloaded = runtime.normalizeRuntimeV2Checkpoint(reloadedRaw, turn);
  assert.ok(reloaded, 'append-committed dispatch fence must pass cold replay validation');
  assert.equal(mayHaveDispatched(reloaded.aggregate, effectCommand), true);
  state = {
    runtimeV2Checkpoints: { turn: reloaded },
    sessionsByWorkspace: { '/fixture': [{ id: 1, storageRevision: db.storageRevision, storageStatus: 'ok', recordingDisabled: false }] },
    config: { sessionRecordingEnabled: true },
  };
  const recovered = makeController(reloaded, async () => {
    throw new Error('must not replay side effect after append-committed fence');
  });
  assert.equal(await recovered.resumeScheduled(), true);
  assert.equal(toolExecutions, 1);
  assert.equal(uncertainEffects(recovered.snapshot().aggregate).length, 1);

  // Consecutive direct appends succeed and keep digest valid.
  const consecutivePort = makePort();
  for (let i = 0; i < 2; i += 1) {
    const cur = state.runtimeV2Checkpoints.turn;
    const res = await consecutivePort.append({
      owner: turn,
      expectedRevision: cur.revision,
      event: {
        schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
        sequence: cur.aggregate.nextSequence,
        eventId: `ev-obs-${i}`,
        at: 2_500 + i,
        type: 'observation.recorded',
        run,
        evidence: { id: `obs-${i}`, kind: 'tool', target: `f-${i}.ts`, version: null },
        modelContent: `ok-${i}`,
      },
    });
    assert.equal(res.disposition, 'committed');
    assert.equal(logs.at(-1).data.persistMode, 'append');
  }
  assert.equal(runtime.normalizeRuntimeV2Checkpoint(db.loadTurn('turn'), turn)?.aggregateDigest, state.runtimeV2Checkpoints.turn.aggregateDigest);

  // Wrong owner and corrupted sequence are rejected without mutating DB.
  const snapBeforeReject = db.loadTurn('turn');
  assert.throws(() => db.appendEvent({
    turnId: 'turn',
    expectedSessionRevision: db.storageRevision,
    expectedCheckpointRevision: snapBeforeReject.revision,
    event: { eventId: 'bad-owner', sequence: snapBeforeReject.events.length, at: 3_000, type: 'x' },
    aggregateDigest: 'runtime-v2-aggregate-sha256-bad',
    owner: { ...turn, sessionEpoch: 'other-epoch' },
  }), { code: 'invalid_input' });
  assert.throws(() => db.appendEvent({
    turnId: 'turn',
    expectedSessionRevision: db.storageRevision,
    expectedCheckpointRevision: snapBeforeReject.revision,
    event: { eventId: 'bad-seq', sequence: 999, at: 3_000, type: 'x' },
    aggregateDigest: 'runtime-v2-aggregate-sha256-bad',
    owner: turn,
  }), { code: 'invalid_input' });
  assert.deepEqual(db.loadTurn('turn'), snapBeforeReject);

  // Revision conflict fails closed cleanly.
  injectConflictOnce = true;
  const curBeforeConflict = state.runtimeV2Checkpoints.turn;
  await assert.rejects(
    consecutivePort.append({
      owner: turn,
      expectedRevision: curBeforeConflict.revision,
      event: {
        schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
        sequence: curBeforeConflict.aggregate.nextSequence,
        eventId: 'ev-conflict',
        at: 3_100,
        type: 'observation.recorded',
        run,
        evidence: { id: 'obs-c', kind: 'tool', target: 'c.ts', version: null },
        modelContent: 'conflict',
      },
    }),
    error => error.code === 'RUNTIME_V2_CHECKPOINT_WRITE_BOUNDARY' && error.reasonCode === 'checkpoint_persist_failed',
  );
  assert.deepEqual(db.loadTurn('turn'), snapBeforeReject);
});

test('legacy stale-append digest mismatch is diagnosed read-only and recovers only the verified prefix', () => {
  const run = {
    sessionKey: turn.sessionKey,
    sessionEpoch: turn.sessionEpoch,
    turnId: turn.turnId,
    runId: 'run-legacy-stale',
    parentRunId: null,
    attemptId: 'attempt-legacy-stale',
  };
  let agg = runtime.transition(null, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: 'turn.admitted',
    sequence: 0,
    eventId: 'admitted',
    at: 1,
    turn,
    strategy: 'execute',
    objective: 'Old stale append test',
    acceptanceCriteria: [],
    constraints: [],
  });
  const cp1 = runtime.createRuntimeV2Checkpoint({ aggregate: agg, revision: 1, updatedAt: agg.updatedAt });
  agg = runtime.transition(agg, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: 'run.started',
    sequence: 1,
    eventId: 'started',
    at: 2,
    run,
    phase: 'acting',
  });
  agg = runtime.transition(agg, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: 'command.scheduled',
    sequence: 2,
    eventId: 'sched',
    at: 3,
    run,
    command: {
      kind: 'execute_tool',
      phase: 'acting',
      run,
      idempotencyKey: 'cmd-1',
      payload: { toolName: 'write_file', toolCallId: 'c1', arguments: { path: 'a.ts' } },
    },
  });
  const cp3 = runtime.createRuntimeV2Checkpoint({ aggregate: agg, revision: 3, updatedAt: agg.updatedAt });
  const staleRaw = JSON.parse(JSON.stringify(runtime.serializeRuntimeV2CheckpointMap({ turn: cp3 }, turn).turn));
  staleRaw.aggregateDigest = cp1.aggregateDigest;
  const originalSnapshot = structuredClone(staleRaw);

  // Strict normalization MUST continue to reject the mismatched row.
  const rejected = [];
  assert.equal(runtime.normalizeRuntimeV2Checkpoint(staleRaw, turn, d => rejected.push(d.code)), null);
  assert.deepEqual(rejected, ['aggregate_digest_mismatch']);

  const diagnosis = runtime.diagnoseRuntimeV2CheckpointDigestMismatch(staleRaw, turn);
  assert.equal(diagnosis.kind, 'stale_append_digest_candidate');
  assert.equal(diagnosis.verifiedPrefixLength, 1);
  assert.equal(diagnosis.unverifiedTailLength, 2);
  assert.equal(diagnosis.unverifiedTailHasEffects, true);
  assert.deepEqual(staleRaw, originalSnapshot, 'diagnostic must preserve raw evidence untouched');

  const recovered = runtime.recoverVerifiedRuntimeV2CheckpointPrefix(staleRaw, turn);
  assert.ok(recovered);
  assert.equal(recovered.verifiedPrefixCheckpoint.revision, 1);
  assert.equal(recovered.verifiedPrefixCheckpoint.aggregateDigest, cp1.aggregateDigest);
  assert.equal(recovered.unverifiedTailEvents.length, 2);
  assert.equal(recovered.unverifiedTailHasEffects, true);
  assert.deepEqual(recovered.preservedOriginalRaw, originalSnapshot);

  // Tampered prefix event, missing event, or wrong owner MUST NOT be classified as a stale-append candidate.
  const tamperedPrefix = structuredClone(staleRaw);
  tamperedPrefix.events[0].objective = 'tampered';
  assert.equal(runtime.diagnoseRuntimeV2CheckpointDigestMismatch(tamperedPrefix, turn).kind, 'digest_mismatch_unmatched');
  assert.equal(runtime.recoverVerifiedRuntimeV2CheckpointPrefix(tamperedPrefix, turn), null);

  const missingEvent = structuredClone(staleRaw);
  missingEvent.events.splice(1, 1);
  assert.equal(runtime.diagnoseRuntimeV2CheckpointDigestMismatch(missingEvent, turn).kind, 'invalid');

  const wrongOwner = runtime.diagnoseRuntimeV2CheckpointDigestMismatch(staleRaw, { ...turn, sessionEpoch: 'other' });
  assert.equal(wrongOwner.kind, 'invalid');
  assert.equal(wrongOwner.reasonCode, 'owner_mismatch');
});
