import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader({ "../../lib/ipc": {}, "../../lib/toolExecutor": {} });
const rt = load("src/lib/runtime-v2/index.ts");
const { deriveProactiveCollaboration } = load("src/store/runtimeV2/proactiveSubagents.ts");
const { ensureVersionedReadFileResultForModel } = load("src/lib/readFileWindow.ts");
const { sha256Hex } = load("src/lib/sha256.ts");
const { providerModeInstruction } = load("src/store/runtimeV2/executionProviderInstruction.ts");
const turn = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", clientSubmissionId: "request" };
const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId,
  runId: "run", parentRunId: null, attemptId: "attempt" };
const parent = "apps/desktop/src/components/PreviewInspector.tsx";
const store = "apps/desktop/src/store/useProjectStore.ts";
const template = "packages/video-template/src/index.tsx";
const policy = { subagentPreference: "preferred", subagentRequestMode: "parallel", subagentCapacity: 2 };
const prompt = command => providerModeInstruction(command, "", { hasWaitSubagents: true, hasReadFile: true,
  hasMutation: true, hasContractTool: true, workspaceChange: "pending" });
const next = (state, overrides) => rt.decideNextCommands(state, { ...policy, ...overrides })[0];

// Use the real review candidate and admission identities. No checklist or
// contract has been supplied when work first fans out in this session.
function fixture({ conditionalTargets = [parent, store, template], autoStart = true } = {}) {
  let state = null;
  const emit = body => {
    const sequence = state?.nextSequence ?? 0;
    state = rt.transition(state, { schemaVersion: rt.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence,
      eventId: "e-" + sequence, at: sequence + 1, ...(state && { run }), ...body });
    assert.equal(state.events.at(-1).sequence, sequence, body.type);
  };
  const schedule = command => emit({ type: "command.scheduled", command });
  const respondBatch = calls => {
    const command = next(state);
    assert.equal(command.kind, "request_model");
    schedule(command);
    emit({ type: "provider.responded", idempotencyKey: command.idempotencyKey,
      result: { visibleText: "", diagnostics: [], toolCalls: calls.map(([name, args], i) => ({
        id: "tool-" + state.nextSequence + "-" + i, name, arguments: args,
      })) } });
    return next(state);
  };
  const respond = (name, args) => respondBatch([[name, args]]);
  const finishRead = path => {
    const command = next(state);
    assert.equal(command.payload.arguments.path, path);
    schedule(command);
    const body = "export const source = " + JSON.stringify(path);
    const version = "sha256-" + sha256Hex(body);
    emit({ type: "tool.completed", idempotencyKey: command.idempotencyKey, status: "succeeded",
      modelContent: ensureVersionedReadFileResultForModel(path, body, version),
      evidence: [{ id: "E" + state.nextSequence, kind: "source", target: path, version }] });
  };
  const read = path => {
    respond("read_file", { path });
    finishRead(path);
  };
  emit({ type: "turn.admitted", turn, strategy: "execute", subagentRequirement: "optional",
    objective: conditionalTargets.length
      ? "逐个确认以下文件是否含旧版画幅逻辑，仅在存在时修改对应文件 " + conditionalTargets.join(", ")
      : "移除预设的这3个主题和相关的逻辑", constraints: [], acceptanceCriteria: [],
    completionRequirement: { kind: "workspace_change", ...(conditionalTargets.length && { conditionalTargets }) } });
  emit({ type: "run.started", phase: "observing" });
  if (autoStart) {
    const paths = [parent, store, template];
    respondBatch(paths.map(path => ["read_file", { path }]));
    paths.forEach(finishRead);
  }
  for (const path of autoStart ? [store, template] : []) {
    const opportunity = deriveProactiveCollaboration({ state, preference: "preferred", capacity: 2,
      requestMode: "parallel", workspace: turn.workspaceKey, now: state.updatedAt });
    const command = next(state, { proactiveCollaboration: opportunity });
    assert.equal(command.kind, "schedule_subagents");
    assert.deepEqual(command.payload.parentPaths, [parent]);
    assert.equal(command.payload.arguments.required_paths, path);
    schedule(command);
    const { jobs } = rt.scheduleRuntimeV2Subagents({ parentRun: run, candidates: [opportunity.candidate],
      maxActiveJobs: 2, existingJobs: state.subagents, nextId: () => "child-" + state.nextSequence, requestedAt: state.updatedAt });
    assert.ok(rt.runtimeV2JobMatchesSchedule(jobs[0], command));
    emit({ type: "subagents.scheduled", jobs, maxActiveSubagents: 2 });
    emit({ type: "command.completed", idempotencyKey: command.idempotencyKey, status: "succeeded" });
    emit({ type: "subagent.telemetry", telemetry: { jobId: jobs[0].id, phase: "request_opened", at: state.updatedAt + 1 } });
  }
  return { get state() { return state; }, emit, schedule, respond, read,
    replay() { state = rt.replayRuntimeV2Events(structuredClone(state.events)); },
    wait(overrides = {}) { return respond("wait_subagents", { subagent_ids: state.subagents[0].id,
      dependency: "Need the reviewed store interface", ...overrides }); } };
}

function review(state, preference = "preferred") {
  return deriveProactiveCollaboration({ state, preference, capacity: 4, requestMode: "parallel",
    workspace: turn.workspaceKey, now: state.updatedAt });
}

test("reading theme, types, panel, renderer, manifests and instructions does not manufacture independent reviews", () => {
  const f = fixture({ conditionalTargets: [], autoStart: false });
  const paths = ["packages/video-template/src/theme.ts", "packages/shared-types/src/index.ts", parent, template,
    "package.json", "docs/开发技术规范.md", "AGENTS.md", "docs/M5-推进计划.md"];
  for (const path of paths) {
    f.read(path);
    const opportunity = review(f.state);
    assert.deepEqual(opportunity, { reason: "no_independent_scope" });
    assert.equal(next(f.state, { proactiveCollaboration: opportunity }).kind, "request_model");
  }
  f.replay();
  assert.deepEqual(review(f.state), { reason: "no_independent_scope" });
  const guidance = f.state.events.filter(event => event.type === "command.scheduled" &&
    event.command.payload.explainImplementationScope);
  assert.deepEqual(guidance.map(event => event.command.payload.implementationScopeStage), ["sources"]);
  assert.match(prompt(guidance[0].command), /update_tasks.*record_execution_contract/);
  assert.deepEqual(review(f.state, "allowed").sourceTargets.map(item => item.path), paths,
    "explicit optional proposals still get the versioned catalog");
  assert.deepEqual(rt.optionalImplementationTargets(f.state), []);
});

test("only the current conditional decisions define the review scope, regardless of file type", () => {
  const parentPath = "schema/entry", reviewPath = "specs/交互说明.md";
  const f = fixture({ conditionalTargets: [parentPath, reviewPath], autoStart: false });
  f.read("src/unrelated.ts");
  f.read(parentPath);
  assert.deepEqual(review(f.state), { reason: "no_independent_scope" });
  f.read(reviewPath);
  f.read("app/server.go");
  const { candidate, alternatives } = review(f.state);
  assert.deepEqual(candidate.parentPaths, [parentPath]);
  assert.deepEqual(candidate.allowedPaths, [reviewPath]);
  assert.match(candidate.objective, /condition for changing/);
  assert.deepEqual(alternatives, []);
  f.emit({ type: "observation.recorded", evidence: { id: "external", kind: "source",
    target: reviewPath, version: "a".repeat(64) } });
  assert.deepEqual(review(f.state), { reason: "no_independent_scope" });
});

test("a single failing check or stack does not fan out, distinct current failures can be reviewed", () => {
  const f = fixture({ conditionalTargets: [], autoStart: false });
  const a = "lib/reader.rs", b = "ui/widget.ts";
  [parent, a, b].forEach(f.read);
  const check = (command, message, passed = false) => {
    const idempotencyKey = "check-" + f.state.nextSequence;
    f.schedule({ kind: "execute_validation", phase: f.state.phase, run, idempotencyKey,
      payload: { toolName: "run_command", arguments: { command, cwd: "." } } });
    f.emit({ type: "validation.completed", idempotencyKey, passed, evidence: [],
      presentation: { toolName: "run_command", target: command, message },
      ...(!passed && { failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero" }) });
  };
  check("pnpm test", a + ":1: error\n" + b + ":1: error");
  assert.deepEqual(review(f.state), { reason: "no_independent_scope" });
  check("pnpm test", b + ":1: error");
  check("pnpm test", b + ":1: error");
  check("pnpm build", "missing script: build\n" + a + ":1: error");
  check("pnpm run lint", a + ":1: Cannot find module 'fixture'");
  assert.deepEqual(review(f.state), { reason: "no_independent_scope" });
  check("cargo test", a + ":1: error");
  f.replay();
  assert.deepEqual(review(f.state).candidate.parentPaths, [a]);
  assert.deepEqual(review(f.state).candidate.allowedPaths, [b]);
  assert.match(review(f.state).candidate.objective, /failure reported at line 1/);
  check("pnpm test", "ok", true);
  assert.deepEqual(review(f.state), { reason: "no_independent_scope" });
});

test("the parent keeps its versioned work, continues once and can confirm a dependency across restore", () => {
  const f = fixture();
  f.replay();
  const first = next(f.state);
  assert.equal(first.payload.parentTask.id, parent);
  assert.equal(first.payload.explainImplementationScope, true);
  assert.match(prompt(first), /If independent edits are confirmed.*record_execution_contract/);
  assert.match(prompt(first), /Avoid parallel investigation.*missing or stale/);
  assert.equal(first.payload.modelDelegationAllowed, false);
  assert.ok(f.state.subagents.every(job => job.accessMode === "read"));
  assert.deepEqual(rt.optionalImplementationTargets(f.state), []);
  const wait = f.wait();
  assert.deepEqual(wait.payload.deferredJobIds, [f.state.subagents[0].id]);
  assert.equal(wait.payload.parentTask.id, parent);
  f.schedule(wait);
  f.emit({ type: "command.completed", idempotencyKey: wait.idempotencyKey, status: "succeeded" });
  f.replay();
  assert.equal(next(f.state).payload.parentTask, undefined);
  assert.equal(next(f.state).payload.explainImplementationScope, undefined);
  assert.deepEqual(f.wait().payload.jobIds, [f.state.subagents[0].id]);
  const g = fixture();
  assert.deepEqual(g.wait({ no_independent_work: true }).payload.jobIds, [g.state.subagents[0].id]);
});

test("a repeated reasoning stop joins outstanding readers without launching another model request", () => {
  const f = fixture();
  const request = next(f.state);
  f.schedule(request);
  f.emit({ type: "command.completed", idempotencyKey: request.idempotencyKey,
    status: "failed", failureReasonCode: "reasoning_repetition" });
  f.replay();
  const join = next(f.state);
  assert.equal(join.kind, "join_subagents");
  assert.equal(join.payload.automaticJoinReason, "reasoning_recovery");
  assert.deepEqual(join.payload.jobIds, f.state.subagents.map(job => job.id));
  assert.ok(!join.payload.finalJoin);
});

test("stale or absent ownership cannot create an assignment, and real progress permits a direct wait", () => {
  for (const target of [parent, store]) {
    const f = fixture();
    f.emit({ type: "observation.recorded", evidence: { id: "E100", kind: "source", target, version: "a".repeat(64) } });
    assert.equal(next(f.state).payload.parentTask, undefined);
    assert.deepEqual(f.wait().payload.jobIds, [f.state.subagents[0].id]);
  }
  const f = fixture();
  for (const parentPaths of [undefined, [store], ["other.ts"]]) {
    const events = f.state.events.map(e => e.type === "command.scheduled" && e.command.payload.automaticReviewKey
      ? { ...e, command: { ...e.command, payload: { ...e.command.payload, parentPaths } } } : e);
    assert.equal(next({ ...f.state, events }).payload.parentTask, undefined);
  }
  assert.equal(next(f.state, { subagentRequestMode: "serialized" }).payload.parentTask, undefined);
  f.read("apps/desktop/src/App.tsx");
  assert.equal(next(f.state).payload.parentTask, undefined);
  assert.deepEqual(f.wait().payload.jobIds, [f.state.subagents[0].id]);
});

test("a delivered report is surfaced once while another review continues, without inventing evidence", async () => {
  const f = fixture();
  f.read("apps/desktop/src/App.tsx");
  const job = f.state.subagents[1];
  const source = f.state.evidence.find(e => e.target === template);
  const inheritedEvidence = [source], evidence = [];
  const summary = "Template size is configurable [parent:" + source.id + "].";
  const mock = createTsModuleLoader({ "./executionAggregate": { aggregateForCurrentTurn: () => f.state },
    "./sessionSourceCarryover": { defaultReadWorkspaceFileVersion: async path => path === template ? source.version : null },
    "../../lib/ipc": {}, "../../lib/toolExecutor": {} });
  const live = mock("src/store/runtimeV2/executionTypes.ts").createRuntimeV2LiveExecutionState();
  live.childRuns.set(job.id, Promise.resolve({ job, status: "completed", summary, inheritedEvidence, evidence,
    report: rt.compileRuntimeV2SubagentTextReport({ summary, evidence, inheritedEvidence }) }));
  const scheduler = mock("src/store/runtimeV2/executionSchedulerPort.ts").createRuntimeV2SchedulerPort({
    live, now: Date.now, logStoreEvent() {}, context: { runWorkspace: turn.workspaceKey } });
  const before = f.state.evidence;
  const join = next(f.state, { settledSubagentJobIds: [job.id] });
  assert.equal(join.payload.automaticJoinReason, "child_settled");
  f.schedule(join);
  const events = await rt.executeRuntimeV2SchedulerLifecycle({ command: join, scheduler, signal: new AbortController().signal,
    getScheduledSubagents: () => f.state.subagents, commitPrepared: async draft => f.emit(draft) });
  events.forEach(f.emit);
  f.replay();
  assert.equal(f.state.subagents[0].status, "running");
  assert.deepEqual(f.state.evidence, before);
  const request = next(f.state);
  assert.deepEqual(request.payload.deliveredReviewPaths, [template]);
  assert.match(prompt(request), /New review handoff/);
  assert.doesNotMatch(prompt(request), /Template size is configurable/);
  f.read("packages/video-template/src/theme.ts");
  assert.equal(next(f.state).payload.deliveredReviewPaths, undefined);
});
