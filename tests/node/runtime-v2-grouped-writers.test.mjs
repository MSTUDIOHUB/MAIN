import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const turn = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "e1", clientSubmissionId: "submit", turnId: "t" };
const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId,
  runId: "r", parentRunId: null, attemptId: "a" };
const files = ["lib/first.ts", "lib/second.ts"];
const parentPath = "app.ts";
const args = {
  task_kind: "implement", access_mode: "write", required_paths: files.join(","),
  implementation_operation: "create", implementation_plan: "Implement both exports",
  objective: "Create the library", success_criteria: "Both exports exist",
  parent_work: "Wire the app", parent_paths: parentPath,
};

function fixture() {
  let state = null;
  const disk = new Map();
  const load = createTsModuleLoader({
    "./executionAggregate": { aggregateForCurrentTurn: () => state, approvedPlanForCurrentTurn: () => null },
    "./executionAuthorization": { authorizationFor: () => ({ toolCatalog: {} }) },
    "../../lib/ipc": { getFileMetadata: async path => {
      if (!disk.has(path)) throw new Error("FILE_METADATA_NOT_FOUND: " + path);
      return { path };
    } },
    "../../lib/toolExecutor": { executeTool: async (name, { path, content }) => {
      if (name === "read_file") return disk.get(path);
      assert.equal(name, "write_file");
      disk.set(path, content);
    } },
  });
  const kernel = load("src/lib/runtime-v2/index.ts");
  const { runtimeV2ModelSelectedSubagentCandidate: candidate } = load("src/store/runtimeV2/executionSubagentCandidate.ts");
  const apply = draft => {
    const sequence = state?.nextSequence ?? 0;
    state = kernel.transition(state, { sequence, at: sequence + 1, eventId: "e" + sequence,
      schemaVersion: kernel.RUNTIME_V2_EVENT_SCHEMA_VERSION, ...draft });
  };
  const schedule = (kind, idempotencyKey, payload) => {
    const command = { kind, idempotencyKey, run, phase: "acting", payload };
    apply({ type: "command.scheduled", run, command });
    return command;
  };
  apply({ type: "turn.admitted", turn, strategy: "execute", objective: args.objective, constraints: [], acceptanceCriteria: [] });
  apply({ type: "run.started", run, phase: "acting" });
  schedule("execute_tool", "contract", { toolName: "record_execution_contract", arguments: {} });
  apply({ type: "tool.completed", run, idempotencyKey: "contract", status: "succeeded", evidence: [],
    executionContractReceipt: { schemaVersion: "runtime-v2-execution-contract-receipt.v2", revision: 1, contract: {
      summary: args.objective, rootCauses: [], revisionReason: null, validations: [],
      changes: [
        { operation: "create", targets: files, change: args.implementation_plan, expectedOutcome: args.success_criteria },
        { operation: "modify", targets: [parentPath], change: "Wire app", expectedOutcome: "App wired" },
      ],
    } } });
  const makeJob = command => kernel.scheduleRuntimeV2Subagents({
    parentRun: run, maxActiveJobs: 2, nextId: () => command.idempotencyKey + "-job",
    candidates: [candidate(command)], existingJobs: state.subagents, requestedAt: 10,
  }).jobs[0];
  const replay = () => {
    const checkpoint = kernel.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
    const restored = kernel.normalizeRuntimeV2Checkpoint(JSON.parse(JSON.stringify(checkpoint)), turn,
      diagnostic => assert.fail(diagnostic.code));
    state = restored.aggregate;
  };
  return { kernel, load, get state() { return state; }, apply, schedule, disk, makeJob, replay };
}

test("a writer must independently qualify for each file and operation of its group", () => {
  const f = fixture();
  const { kernel, schedule, apply } = f;
  schedule("request_model", "request", { mode: "execute", collaborationAllowed: true, modelDelegationAllowed: true,
    modelImplementationAllowed: true, collaborationPreferred: true, collaborationRequiresProposal: true });
  apply({ type: "provider.responded", run, idempotencyKey: "request", result: { diagnostics: [], toolCalls: [
    { name: "spawn_subagent", id: "author", arguments: args },
  ] } });
  const propose = patch => kernel.runtimeV2OptionalDelegationProposal({ state: f.state,
    toolCallId: "author", collaboration: { reason: "no_independent_scope" }, arguments: { ...args, ...patch } });
  const group = propose({});
  assert.equal(group.optionalImplementation, true);
  assert.equal(group.arguments.required_paths, files.join("\n"));
  assert.equal(propose({ required_paths: [...files].reverse().join(",") }).arguments.task_key, group.arguments.task_key);
  assert.equal(propose({ success_criteria: undefined }).optionalDelegationRejected, "incomplete_proposal");
  assert.equal(propose({ parent_paths: files[1] }).optionalDelegationRejected, "overlapping_parent_scope");
  for (const patch of [
    { allowed_paths: files[0] },
    { allowed_paths: [...files, "extra.ts"].join(",") },
    { required_paths: [files[0], "unapproved.ts"].join(",") },
    { required_paths: [files[0], parentPath].join(",") },
    { implementation_operation: "delete" },
  ]) assert.equal(propose(patch).optionalDelegationRejected, "invalid_implementation_scope");
  for (const alias of ["lib/First.ts", "lib/first.ts/subfile", "lib"]) {
    assert.equal(kernel.runtimeV2DistinctWriteTargets([files[0], alias]), false);
  }
  assert.equal(kernel.runtimeV2DistinctWriteTargets(["café.ts", "cafe\u0301.ts"]), false);
  const check = paths => kernel.authorizeRuntimeV2WriteDelegation({
    aggregate: f.state, workspace: turn.workspaceKey, optionalImplementation: true,
    taskKind: "implement", accessMode: "write", implementationOperation: "create", allowedPaths: paths,
    directExecuteScope: { hasContract: true, targetsAllowed: true, validationCorrectionActive: true },
  });
  assert.equal(check(files).allowed, true);
  assert.equal(check([...files, parentPath]).allowed, false);
});

test("runtime-generated siblings resume only their own durable schedule and keep citation requirements", () => {
  const { kernel, schedule, makeJob } = fixture();
  const writerKey = "a".repeat(64);
  const readerKey = "b".repeat(64);
  const writer = schedule("schedule_subagents", "write", { automaticTaskKey: writerKey, optionalImplementation: true,
    arguments: { ...args, task_key: writerKey } });
  const reader = schedule("schedule_subagents", "read", { automaticTaskKey: readerKey, proactiveKey: readerKey,
    arguments: { task_key: readerKey, objective: "Read app", required_paths: parentPath } });
  const a = makeJob(writer);
  const b = makeJob(reader);
  assert.equal(kernel.runtimeV2JobMatchesSchedule(a, writer), true);
  assert.equal(kernel.runtimeV2JobMatchesSchedule(b, reader), true);
  assert.equal(kernel.runtimeV2SubagentHandoffRequiresChildCitations(b), true);
  for (const taskKind of ["review", "explore", "validate"]) {
    const versioned = { ...b, taskKind, scopeKey: "proactive-v2:" + taskKind + ":" + readerKey };
    assert.equal(kernel.runtimeV2SubagentHandoffRequiresChildCitations(versioned), true);
    assert.equal(kernel.runtimeV2SubagentHandoffRequiresChildCitations({ ...versioned, scopeKey: "proactive:" + taskKind }), false);
  }
  assert.equal(kernel.runtimeV2JobMatchesSchedule(a, reader), false);
  assert.equal(kernel.runtimeV2JobMatchesSchedule(b, writer), false);
  assert.equal(kernel.runtimeV2JobMatchesSchedule(a, { ...writer, run: { ...run, attemptId: "stale" } }), false);
  assert.equal(kernel.runtimeV2JobMatchesSchedule(a, { ...writer, run: { ...run, sessionEpoch: "stale" } }), false);
  assert.equal(kernel.runtimeV2JobMatchesSchedule(a, { ...writer, payload: { ...writer.payload, automaticTaskKey: readerKey } }), false);
  assert.throws(() => makeJob({ ...reader, payload: { ...reader.payload, proactiveKey: writerKey } }));
  assert.throws(() => makeJob({ ...writer, payload: { ...writer.payload, optionalImplementation: false } }));
});

test("an automatic grouped writer validates the entire batch before writing and preserves other leases", async () => {
  const { load, schedule, makeJob, apply, disk } = fixture();
  const { commitRuntimeV2StagedBatch } = load("src/store/runtimeV2/executionSubagentStaging.ts");
  const key = "a".repeat(64);
  const command = schedule("schedule_subagents", "write", { automaticTaskKey: key, optionalImplementation: true,
    arguments: { ...args, task_key: key } });
  const job = makeJob(command);
  apply({ type: "subagents.scheduled", run, maxActiveSubagents: 2, jobs: [job] });
  assert.deepEqual(job.allowedPaths, files);
  const { activeRuntimeV2ChildWriteConflict, activeRuntimeV2SubagentJobWriteConflict, runtimeV2JobOwnsMutationTargets } =
    load("src/store/runtimeV2/executionSubagentWriteScope.ts");
  const aliases = { targets: [files[0].toUpperCase()] };
  assert.equal(activeRuntimeV2ChildWriteConflict({ ...aliases, live: { childWriteScopes: new Map([[job.id, files]]) } }).jobId, job.id);
  assert.equal(activeRuntimeV2SubagentJobWriteConflict({ ...aliases, jobs: [job] }).jobId, job.id);
  assert.equal(runtimeV2JobOwnsMutationTargets({ ...aliases, job }), false);
  const coverage = [...files, parentPath].map(target => ({ target, version: "v" }));
  const live = { latestProviderRequestSourceCoverage: coverage,
    mutationSourceCoverageByToolCallId: new Map([["pending", coverage]]) };
  const staged = files.map((path, i) => ({ id: "call" + i, evidenceId: "ev" + i,
    targets: [path], toolName: "write_file", arguments: { path, content: "export {};" }, baseVersions: { [path]: null } }));
  const commit = (stagedList, blocked, onAuthorize) => commitRuntimeV2StagedBatch({
    ports: { context: { runWorkspace: turn.workspaceKey }, live, logStoreEvent() {} },
    job, stagedList, parentCommand: { run, kind: "join_subagents", idempotencyKey: "join" },
    authorizeStaged: async ({ staged }) => {
      onAuthorize?.(staged.targets[0]);
      return { allowed: staged.targets[0] !== blocked, message: "rejected" };
    },
    runPreflight: async () => ({ ok: true }),
  });
  assert.equal((await commit(staged, files[1])).committed, false);
  assert.equal((await commit([staged[0], { ...staged[1], arguments: { path: parentPath, content: "unsafe" } }])).committed, false);
  assert.equal(disk.size, 0);
  const interrupted = await commit(staged, undefined, path => {
    if (path === files[1]) disk.set(files[0], "changed during permission");
  });
  assert.equal(interrupted.committed, false);
  assert.deepEqual([...disk], [[files[0], "changed during permission"]]);
  disk.clear();
  assert.deepEqual(live.latestProviderRequestSourceCoverage, coverage);
  const result = await commit(staged);
  assert.equal(result.committed, true, result.message);
  assert.deepEqual([...disk.keys()], files);
  assert.deepEqual(result.evidence.map(e => e.target), files);
  assert.deepEqual(live.latestProviderRequestSourceCoverage, coverage.slice(-1));
  assert.deepEqual(live.mutationSourceCoverageByToolCallId.get("pending"), coverage.slice(-1));
});

test("approved plans delegate only a currently ready step, even when later instructions reuse its targets", () => {
  const { kernel, load } = fixture();
  const review = load("src/store/runtimeV2/workPlanAdapter.ts");
  const { nextAutomaticSubagent } = load("src/lib/runtime-v2/automaticSubagents.ts");
  const step = (change, targets, dependsOn = [], operation = "modify") => ({
    title: change, change, operation, targets, dependsOn, basis: [], expectedOutcome: change + " done",
  });
  const plan = kernel.sealWorkPlanV1({
    createdAt: 1, evidence: [],
    draft: {
      schemaVersion: kernel.WORK_PLAN_V1_SCHEMA_VERSION, objective: "Wire application", summary: "Update libraries",
      findings: [], risks: [], assumptions: [], blockingQuestions: [], sameTurnDefectCorrection: "authorized",
      steps: [
        step("Create app", [parentPath], [], "create"),
        step("Update exports", files),
        step("Reconnect libraries", [...files, "blocked.ts"], [0, 1]),
      ],
      validations: [{ kind: "advisory", stepIndexes: [0, 1, 2], expectedOutcome: "Manual check", required: false }],
    },
  });
  const reviewCommit = review.createRuntimeV2PlanReviewCommit({ plan, turn, run, requestId: "req", createdAt: 1 });
  let state = null;
  const apply = draft => {
    const sequence = state?.nextSequence ?? 0;
    state = kernel.transition(state, { sequence, at: sequence + 1, eventId: "e" + sequence,
      schemaVersion: kernel.RUNTIME_V2_EVENT_SCHEMA_VERSION, ...draft });
  };
  apply({ type: "turn.admitted", turn, strategy: "plan", objective: plan.draft.objective, constraints: [], acceptanceCriteria: [] });
  apply({ type: "run.started", run, phase: "planning" });
  apply({ type: "work_plan.sealed", run, workPlan: review.toRuntimeV2WorkPlanReference(plan), sealedPlan: plan, reviewCommit });
  apply({ type: "work_plan.approved", run, workPlan: review.toRuntimeV2WorkPlanReference(plan, "approved") });
  apply({ type: "phase.changed", run, phase: "acting", reason: "Ready" });
  const next = nextAutomaticSubagent(state, 2);
  assert.equal(next.arguments.required_paths, files.join("\n"));
  assert.equal(next.arguments.implementation_plan, "Update exports");
  assert.equal(kernel.optionalImplementationScope(state, [...files, "blocked.ts"], "modify"), undefined);
});

for (const interrupted of ["dispatch", "running", "joining", "joined-before-close", "joined-before-receipt"]) {
  test("restarting an automatic writer never replays its effects at " + interrupted, async () => {
    const f = fixture();
    const { kernel, apply, schedule, makeJob, load } = f;
    const key = "c".repeat(64);
    const command = schedule("schedule_subagents", "write", { automaticTaskKey: key, optionalImplementation: true,
      arguments: { ...args, task_key: key } });
    const job = makeJob(command);
    apply({ type: "subagents.scheduled", run, maxActiveSubagents: 2, jobs: [job] });
    apply({ type: "command.completed", run, idempotencyKey: command.idempotencyKey, status: "succeeded" });
    if (interrupted !== "dispatch") {
      apply({ type: "subagent.telemetry", run, telemetry: { jobId: job.id, phase: "request_opened", at: 12 } });
    }
    const join = interrupted === "joining" || interrupted.startsWith("joined-")
      ? schedule("join_subagents", "join", { jobIds: [job.id], automaticJoinReason: "child_settled" }) : null;
    if (join) {
      f.disk.set(files[0], "external version");
      if (interrupted.startsWith("joined-")) {
        apply({ type: "command.completed", run, idempotencyKey: join.idempotencyKey, status: "succeeded" });
      }
      if (interrupted === "joined-before-receipt") {
        apply({ type: "subagent.telemetry", run, telemetry: { jobId: job.id, phase: "closed", at: 13 } });
      }
    }
    f.replay();
    const { createRuntimeV2SchedulerPort } = load("src/store/runtimeV2/executionSchedulerPort.ts");
    const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
    const { activeRuntimeV2SubagentJobWriteConflict: conflict } = load("src/store/runtimeV2/executionSubagentWriteScope.ts");
    const live = createRuntimeV2LiveExecutionState();
    const trace = [];
    const scheduler = createRuntimeV2SchedulerPort({
      live, context: { turnId: turn.turnId, runWorkspace: turn.workspaceKey, runSessionKey: turn.sessionKey, phaseLanguage: "en",
        turnInputContextSignals: { subagentPreference: "preferred" } },
      get: () => ({ config: { activeProfile: "cloud", cloudServers: [], cloud: { maxActiveRequests: 3 } } }),
      now: Date.now, nextId: () => assert.fail("unexpected new job"), logStoreEvent: name => trace.push(name),
    });
    assert.equal(conflict({ jobs: f.state.subagents, targets: files }).jobId, job.id);
    const signal = new AbortController().signal;
    const pendingJoin = interrupted === "joining";
    assert.deepEqual(kernel.runtimeV2ProactiveSchedulesToRestore(f.state), pendingJoin ? [] : [command]);
    const restore = () => kernel.restoreRuntimeV2ProactiveSchedules({ state: f.state, scheduler, signal, commit: async event => apply(event) });
    if (join) {
      const coverage = files.map(target => ({ target, version: "before" }));
      live.latestProviderRequestSourceCoverage = coverage;
      live.mutationSourceCoverageByToolCallId.set("old", coverage);
      live.childWriteScopes.set(job.id, files);
    }
    await restore();
    if (pendingJoin) {
      const events = await kernel.executeRuntimeV2SchedulerLifecycle({ command: join, scheduler, signal,
        getScheduledSubagents: () => f.state.subagents, commitPrepared: async event => apply(event) });
      for (const event of events) apply(event);
    }
    if (join) {
      assert.equal(trace.filter(name => name === "runtime_v2_subagent_mutation_unconfirmed").length, 1);
      assert.equal(live.mutationSourceCoverageByToolCallId.size, 0);
      assert.deepEqual(live.latestProviderRequestSourceCoverage, []);
      assert.equal(f.state.events.filter(e => e.type === "command.scheduled" && e.command.kind === "join_subagents").length, 1);
      assert.equal(f.state.events.filter(e => e.type === "subagent.telemetry" && e.telemetry.phase === "closed").length, 1);
      assert.equal(f.state.events.filter(e => e.type === "subagent.completed").length, 1);
      const next = kernel.runtimeV2CollaborationPayload(f.state,
        { subagentPreference: "preferred", subagentRequestMode: "parallel", subagentCapacity: 2 });
      assert.match(next.failedSubagents[0].summary, /could not be confirmed/);
      assert.ok(next.failedSubagents[0].summary.includes(JSON.stringify(files)));
    }
    assert.equal(f.state.subagents[0].status, join ? "failed" : "canceled");
    assert.match(f.state.subagents[0].summary, /check|核对/i);
    assert.equal(conflict({ jobs: f.state.subagents, targets: files }), null);
    assert.deepEqual([...f.disk], join ? [[files[0], "external version"]] : []);
    assert.equal(live.childRuns.size, 0);
    assert.equal(live.childWriteScopes.size, 0);
    assert.equal(f.state.scheduledCommands.length, 0);
    f.replay();
    const settled = f.state;
    await restore();
    assert.equal(f.state, settled);
  });
}

test("an automatic writer leaves independent parent work until a confirmed wait, progress or settlement", () => {
  const f = fixture();
  const { kernel, apply, schedule, makeJob } = f;
  const key = "d".repeat(64);
  const command = schedule("schedule_subagents", "write", { automaticTaskKey: key, optionalImplementation: true,
    arguments: { ...args, task_key: key } });
  const job = makeJob(command);
  apply({ type: "subagents.scheduled", run, maxActiveSubagents: 2, jobs: [job] });
  apply({ type: "command.completed", run, idempotencyKey: command.idempotencyKey, status: "succeeded" });
  apply({ type: "subagent.telemetry", run, telemetry: { jobId: job.id, phase: "request_opened", at: 12 } });
  const next = (state = f.state, overrides = {}) => kernel.decideNextCommands(state, {
    subagentPreference: "preferred", subagentRequestMode: "parallel", subagentCapacity: 2, ...overrides,
  })[0];
  const wait = id => {
    const provider = next();
    assert.equal(provider.kind, "request_model");
    apply({ type: "command.scheduled", run, command: provider });
    apply({ type: "provider.responded", run, idempotencyKey: provider.idempotencyKey, result: {
      diagnostics: [], toolCalls: [{ id, name: "wait_subagents", arguments: {} }],
    } });
  };
  assert.equal(next().payload.parentTask.id, parentPath);
  wait("early");
  const early = next();
  assert.deepEqual(early.payload.deferredJobIds, [job.id]);
  assert.deepEqual(early.payload.jobIds, []);
  assert.equal(early.payload.parentTask.id, parentPath);
  assert.deepEqual(next(f.state, { settledSubagentJobIds: [job.id] }).payload.jobIds, [job.id]);
  assert.deepEqual(next(f.state, { subagentRequestMode: "serialized" }).payload.jobIds, [job.id]);
  const forced = f.state.pendingToolCalls.map(call => ({ ...call, arguments: { no_independent_work: true } }));
  assert.deepEqual(next({ ...f.state, pendingToolCalls: forced }).payload.jobIds, [job.id]);
  apply({ type: "command.scheduled", run, command: early });
  apply({ type: "command.completed", run, idempotencyKey: early.idempotencyKey, status: "succeeded" });
  assert.equal(next().payload.parentTask, undefined);
  wait("confirm");
  assert.deepEqual(next().payload.jobIds, [job.id]);
});

test("partial writer handoff distinguishes confirmed mutations from uncommitted targets on delivery and replay", () => {
  const { load, schedule, makeJob } = fixture();
  const { recordRuntimeV2JoinedChildAnchor, runtimeV2ChildHistoryRestorer } = load("src/store/runtimeV2/executionSubagentHandoff.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
  const key = "e".repeat(64);
  const job = makeJob(schedule("schedule_subagents", "write", { automaticTaskKey: key, optionalImplementation: true,
    arguments: { ...args, task_key: key } }));
  const live = createRuntimeV2LiveExecutionState();
  const result = {
    job, status: "completed", summary: "Created both exports", report: null, inheritedEvidence: [],
    evidence: [
      { id: "mutation", target: files[0], kind: "mutation", version: "a".repeat(64) },
      { id: "source", target: files[1], kind: "source", version: "b".repeat(64) },
    ],
  };
  const handoff = recordRuntimeV2JoinedChildAnchor(live, result);
  assert.equal(handoff.delivered, true);
  for (const content of [handoff.toolContent, live.messages.at(-1).content]) {
    assert.ok(content.includes("Parent verified the workspace change at join (create): " + JSON.stringify([files[0]])));
    assert.ok(content.includes("No child commit for " + JSON.stringify([files[1]])));
  }
  const resumed = createRuntimeV2LiveExecutionState();
  const replay = runtimeV2ChildHistoryRestorer(resumed, { run: { identity: run }, subagents: [job], strategy: "execute" });
  replay({ ...result, run, type: "subagent.completed", jobId: job.id });
  replay({ run, type: "subagent.handoff_delivered", jobId: job.id, evidenceIds: handoff.evidenceIds });
  assert.deepEqual(resumed.messages, live.messages);
  const full = recordRuntimeV2JoinedChildAnchor(createRuntimeV2LiveExecutionState(), {
    ...result, evidence: result.evidence.map(item => ({ ...item, kind: "mutation" })),
  });
  assert.doesNotMatch(full.toolContent, /No child commit/);
});
