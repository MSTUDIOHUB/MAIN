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
