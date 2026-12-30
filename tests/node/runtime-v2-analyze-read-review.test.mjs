import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader({ "../../lib/ipc": {}, "../../lib/toolExecutor": {} });
const runtime = load("src/lib/runtime-v2/index.ts");
const { deriveProactiveCollaboration } = load("src/store/runtimeV2/proactiveSubagents.ts");
const { ensureVersionedReadFileResultForModel } = load("src/lib/readFileWindow.ts");
const { sha256Hex } = load("src/lib/sha256.ts");
const turn = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", clientSubmissionId: "submit" };
const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId,
  runId: "run", parentRunId: null, attemptId: "attempt" };
const policy = { preference: "preferred", capacity: 4, requestMode: "parallel", workspace: turn.workspaceKey };
const inspect = id => ({ id, title: "Inspect " + id, kind: "inspect", status: "in_progress", targets: ["src/" + id + ".ts"] });
const parent = inspect("core"), child = inspect("pool");
const paths = [parent.targets[0], child.targets[0]];
const body = path => "export const source = " + JSON.stringify(path);
const versions = paths.map(path => ({ path, version: "sha256-" + sha256Hex(body(path)) }));
const opportunity = (state, checkingSchedule) => deriveProactiveCollaboration({
  ...policy, state, now: state.updatedAt, checkingSchedule,
});
const decide = state => runtime.decideNextCommands(state, {
  subagentCapacity: policy.capacity, subagentRequestMode: policy.requestMode, subagentPreference: policy.preference,
  proactiveCollaboration: opportunity(state),
})[0];

// Analyze can receive the checklist and the two reads in one provider batch.
function fixture(tasks = [parent, child, { id: "report", title: "Verify both findings", kind: "verify",
  status: "pending", depends_on: [parent.id, child.id] }]) {
  let state = null;
  const emit = draft => {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence, eventId: "event-" + sequence, at: sequence + 1, ...(state && { run }), ...draft });
  };
  const schedule = command => emit({ type: "command.scheduled", command });
  emit({ type: "turn.admitted", turn, strategy: "analyze", objective: "Review the two modules",
    subagentRequirement: "optional", constraints: [], acceptanceCriteria: [] });
  emit({ type: "run.started", phase: "observing" });
  const request = decide(state);
  schedule(request);
  const toolCalls = [{ id: "list", name: "update_tasks", arguments: { tasks } },
    ...paths.map((path, i) => ({ id: "read-" + i, name: "read_file", arguments: { path } }))];
  emit({ type: "provider.responded", idempotencyKey: request.idempotencyKey, result: { diagnostics: [], toolCalls } });
  for (const [i, call] of toolCalls.entries()) {
    const command = decide(state);
    assert.equal(command.payload.toolName, call.name);
    schedule(command);
    const file = versions[i - 1];
    emit({ type: "tool.completed", idempotencyKey: command.idempotencyKey, status: "succeeded", effectKind: "observation",
      evidence: file ? [{ kind: "source", id: "E" + i, target: file.path, version: file.version }] : [],
      ...(file && { modelContent: ensureVersionedReadFileResultForModel(file.path, body(file.path), file.version) }) });
  }
  return { get state() { return state; }, emit, schedule };
}

test("Analyze keeps one open inspection with the parent and dispatches one version-bound read-only review", async () => {
  const f = fixture();
  const command = decide(f.state);
  assert.equal(command.kind, "schedule_subagents");
  assert.ok(command.payload.automaticReviewKey);
  assert.equal(command.payload.arguments.required_paths, paths[1]);
  assert.deepEqual(command.payload.parentPaths, [paths[0]]);
  assert.deepEqual(command.payload.reviewVersions.toSorted((a, b) => a.path.localeCompare(b.path)), versions);
  f.schedule(command);
  const { candidate } = opportunity(f.state, command);
  assert.equal(candidate.scopeKey, command.payload.automaticReviewKey);
  assert.equal(candidate.taskKind, "review");
  assert.equal(candidate.accessMode, "read");
  assert.deepEqual(candidate.parentPaths, [paths[0]]);
  assert.deepEqual(candidate.allowedPaths, [paths[1]]);
  const { jobs } = runtime.scheduleRuntimeV2Subagents({ parentRun: run, candidates: [candidate], existingJobs: [],
    maxActiveJobs: policy.capacity, requestedAt: f.state.updatedAt, nextId: () => "review" });
  assert.equal(jobs.length, 1);
  assert.ok(runtime.runtimeV2JobMatchesSchedule(jobs[0], command));
  f.emit({ type: "subagents.scheduled", jobs, maxActiveSubagents: policy.capacity });
  const disk = new Map(versions.map(({ path, version }) => [path, version]));
  const { reviewDispatchFailure } = createTsModuleLoader({
    "../../lib/ipc": {}, "../../lib/toolExecutor": {},
    "../../lib/subagents": { resolveSubagentCapacityPolicy: () => ({
      modelRequestMode: policy.requestMode, maxConcurrentChildren: policy.capacity,
    }) },
    "./executionAggregate": { aggregateForCurrentTurn: () => f.state },
    "./sessionSourceCarryover": { defaultReadWorkspaceFileVersion: async path => disk.get(path) },
  })("src/store/runtimeV2/executionAutomaticReview.ts");
  const ports = { now: () => f.state.updatedAt, get: () => ({}),
    context: { runWorkspace: policy.workspace, turnInputContextSignals: { subagentPreference: policy.preference } } };
  assert.equal(await reviewDispatchFailure(ports, command, jobs), null);
  const substitute = parentPaths => ({ ...command, payload: { ...command.payload, parentPaths } });
  assert.equal(await reviewDispatchFailure(ports, substitute([paths[1]]), jobs), "automatic_review_unavailable");
  assert.equal(await reviewDispatchFailure(ports, substitute(["unknown.ts"]), jobs), "automatic_review_unavailable");
  assert.equal(await reviewDispatchFailure(ports, substitute(undefined), jobs), null, "older commands can still be collected");
  for (const { path, version } of versions) {
    disk.delete(path);
    assert.equal(await reviewDispatchFailure(ports, command, jobs), "stale_source_evidence");
    disk.set(path, version);
  }
  f.emit({ type: "command.completed", idempotencyKey: command.idempotencyKey, status: "succeeded" });
  assert.equal(decide(f.state).kind, "request_model");
  f.emit({ type: "subagent.completed", jobId: jobs[0].id, status: "canceled", summary: "Canceled", evidence: [] });
  assert.equal(decide(runtime.replayRuntimeV2Events(f.state.events)).kind, "request_model");
});

test("Analyze respects dependencies, closed or blocked inspections and single or ambiguous scopes", () => {
  for (const tasks of [
    [parent, { ...child, depends_on: [parent.id] }],
    [parent, { ...child, status: "blocked" }],
    [parent, { ...child, status: "completed" }],
    [parent], [parent, { ...child, targets: parent.targets }],
    [parent, { ...child, targets: paths }],
  ]) {
    const { state } = fixture(tasks);
    assert.equal(opportunity(state).reason, "no_independent_scope");
    assert.equal(decide(state).kind, "request_model");
  }
});

test("Analyze requires both current reads and a checklist owned by this run", () => {
  for (const target of paths) {
    const f = fixture();
    f.emit({ type: "observation.recorded", evidence: { id: "E3", kind: "source", target,
      version: "sha256-" + sha256Hex("new revision") } });
    assert.equal(opportunity(f.state).reason, "no_independent_scope");
  }
  const { state } = fixture();
  for (const previous of [{ ...run, runId: "previous" }, { ...run, attemptId: "previous" }]) {
    const events = state.events.map(event => event.type === "tool.completed" && event.evidence.length === 0
      ? { ...event, run: previous } : event);
    assert.equal(opportunity({ ...state, events }).reason, "no_independent_scope");
  }
});
