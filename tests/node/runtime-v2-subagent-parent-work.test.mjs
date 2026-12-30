import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader({ "../../lib/ipc": {}, "../../lib/toolExecutor": {} });
const kernel = load("src/lib/runtime-v2/index.ts");
const { createRuntimeV2SchedulerPort } = load("src/store/runtimeV2/executionSchedulerPort.ts");
const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
const { providerModeInstruction } = load("src/store/runtimeV2/executionProviderInstruction.ts");
const { restoreReadOnlyHistory } = load("src/store/runtimeV2/readOnlyHistory.ts");
const { restoreRuntimeV2ExecutionHistory } = load("src/store/runtimeV2/executionProviderHistory.ts");
const { deriveRuntimeV2ProviderEffectFacts } = load("src/store/runtimeV2/executionProviderEffectFacts.ts");
const { boundRuntimeV2ProviderToolCalls, completedRuntimeV2ProviderToolCallIdentities } =
  load("src/store/runtimeV2/providerToolSurface.ts");

const turn = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", clientSubmissionId: "request" };
const run = { sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", runId: "run", parentRunId: null, attemptId: "attempt" };
const policy = { subagentPreference: "preferred", subagentRequestMode: "parallel", subagentCapacity: 1 };
const delegated = { id: "cause", title: "Trace the reset", status: "in_progress", kind: "inspect", targets: ["ui/view.ts"] };
const independent = { id: "ux", title: "Evaluate the workflow", status: "pending", kind: "inspect" };
const change = { id: "fix", title: "Change the export", status: "pending", kind: "change", targets: ["api/main.ts"] };
const waitArgs = { subagent_ids: "child", dependency: "Need the cause to choose an approach" };

function fixture({ tasks = [delegated, independent, change], strategy = "analyze", beforeRead, required = false, taskKind = "explore", preference = "preferred" } = {}) {
  const live = createRuntimeV2LiveExecutionState();
  let state = null;
  const logs = [];
  const apply = draft => {
    const sequence = state?.nextSequence ?? 0;
    state = kernel.transition(state, { schemaVersion: kernel.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      eventId: "event-" + sequence, sequence, at: sequence + 1, ...draft });
    assert.equal(state.events.at(-1)?.sequence, sequence, draft.type);
  };
  const schedule = command => apply({ type: "command.scheduled", run, command });
  const decide = overrides => kernel.decideNextCommands(state, { ...policy, ...overrides })[0];
  const respond = (name, args) => {
    const command = decide();
    assert.equal(command.kind, "request_model");
    schedule(command);
    const id = "call-" + state.nextSequence;
    apply({ type: "provider.responded", run, idempotencyKey: command.idempotencyKey,
      result: { visibleText: "", diagnostics: [], toolCalls: [{ id, name, arguments: args }] } });
    live.messages.push({ role: "assistant", content: "", tool_calls: [
      { type: "function", id, function: { name, arguments: JSON.stringify(args) } },
    ] });
    return decide();
  };
  const tool = (name, args, receipt = {}) => {
    const command = respond(name, args);
    schedule(command);
    apply({ type: "tool.completed", run, idempotencyKey: command.idempotencyKey, status: "succeeded", evidence: [], ...receipt });
    live.messages.push({ role: "tool", tool_call_id: command.payload.toolCallId, content: receipt.modelContent ?? "ok" });
  };
  const read = (path, extra = {}) => tool("read_file", { path }, {
    evidence: [{ id: "E" + state.nextSequence, kind: "source", target: path, version: "sha256-" + "1".repeat(64) }],
    modelContent: "source", ...extra,
  });
  apply({ type: "turn.admitted", turn, strategy, objective: "Investigate two independent areas",
    subagentRequirement: required ? "required" : "optional", constraints: [], acceptanceCriteria: [],
    ...(strategy === "execute" ? { completionRequirement: { kind: "workspace_change" } } : {}) });
  apply({ type: "run.started", run, phase: "observing" });
  if (tasks.length) tool("update_tasks", { tasks });
  if (beforeRead) read(beforeRead);

  const proactiveKey = "a".repeat(64);
  const spawn = respond("spawn_subagent", { objective: "Trace the reset", required_paths: "ui/view.ts" });
  schedule({ ...spawn, payload: { ...spawn.payload, proactiveKey } });
  const { jobs } = kernel.scheduleRuntimeV2Subagents({ parentRun: run, maxActiveJobs: 1, requestedAt: state.updatedAt,
    nextId: () => "child", candidates: [{ scopeKey: "check-ui", taskKind, accessMode: "read",
      sourceToolCallId: spawn.payload.toolCallId, proactiveKey, objective: "Trace the reset", allowedPaths: ["ui/view.ts"] }] });
  const job = jobs[0];
  apply({ type: "subagents.scheduled", run, maxActiveSubagents: 1, jobs });
  apply({ type: "command.completed", run, idempotencyKey: spawn.idempotencyKey, status: "succeeded" });
  apply({ type: "subagent.telemetry", run, telemetry: { jobId: job.id, phase: "request_opened", at: state.updatedAt + 1 } });
  live.messages.push({ role: "tool", tool_call_id: spawn.payload.toolCallId, content: "SUBAGENT_STARTED" });
  const telemetry = { firstTokenAt: null, closedAt: null };
  live.childTelemetry.set(job.id, telemetry);
  let finish;
  live.childRuns.set(job.id, new Promise(resolve => {
    finish = () => {
      telemetry.closedAt = state.updatedAt + 1;
      const evidence = [{ id: "E100", kind: "source", target: "ui/view.ts", version: "sha256-" + "2".repeat(64) }];
      const summary = "Reset found [E100].";
      resolve({ job, status: "completed", summary, evidence, inheritedEvidence: [],
        report: kernel.compileRuntimeV2SubagentTextReport({ summary, evidence }) });
    };
  }));
  const scheduler = createRuntimeV2SchedulerPort({
    live, context: { turnId: turn.turnId, runWorkspace: turn.workspaceKey, runSessionKey: turn.sessionKey, readOnlyStrategy: strategy,
      turnInputContextSignals: { subagentPreference: preference } },
    get: () => ({ config: {}, runtimeV2Checkpoints: { [turn.turnId]: kernel.createRuntimeV2Checkpoint({
      aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt,
    }) } }),
    now: () => state.updatedAt + 2, logStoreEvent: (name, data) => logs.push({ name, data }),
  });
  const execute = async command => {
    schedule(command);
    const events = await kernel.executeRuntimeV2SchedulerLifecycle({ command, scheduler, signal: new AbortController().signal,
      getScheduledSubagents: () => state.subagents, commitPrepared: async draft => apply(draft) });
    events.forEach(apply);
  };
  return { live, telemetry, logs, decide, execute, read, tool, finish,
    wait: (args = waitArgs) => respond("wait_subagents", args), state: () => state,
    replay: () => {
      state = kernel.replayRuntimeV2Events(structuredClone(state.events));
      const restored = createRuntimeV2LiveExecutionState();
      (strategy === "analyze" ? restoreReadOnlyHistory : restoreRuntimeV2ExecutionHistory)(restored, state);
      live.messages = restored.messages;
      const results = live.messages.filter(message => message.role === "tool");
      for (const call of live.messages.flatMap(message => message.tool_calls ?? [])) {
        assert.equal(results.filter(item => item.tool_call_id === call.id).length, 1, call.id);
      }
      assert.ok(results.some(item => item.content.startsWith("SUBAGENT_STARTED")));
      assert.equal(results.filter(item => item.content.startsWith("SUBAGENT_WAIT_DEFERRED")).length, 1);
    } };
}

test("one nonblocking wait gives the parent control, then fresh work and a settled report join once", async () => {
  const f = fixture();
  const prompt = providerModeInstruction(f.decide(), "", { hasReadFile: true, hasWaitSubagents: true });
  assert.match(prompt, /Evaluate the workflow/);
  assert.doesNotMatch(prompt, /Change the export/);
  const command = f.wait();
  assert.deepEqual(command.payload.jobIds, []);
  assert.deepEqual(command.payload.deferredJobIds, ["child"]);
  assert.equal(command.payload.runtimeControlPlane, true);
  assert.equal(command.payload.optionalJoinRejected, false);
  assert.equal(command.payload.parentTask.id, "ux");
  assert.match(kernel.runtimeV2StructuredActionMarkdown(command), /独立推进/);
  await f.execute(command); // The child promise is still unresolved.
  assert.equal(f.state().pendingToolCalls.length, 0);
  assert.equal(f.state().subagents[0].status, "running");
  assert.equal(f.live.childRuns.size, 1);
  assert.equal(f.telemetry.dependencyRequired, undefined);
  assert.deepEqual(f.logs.map(item => item.name), ["runtime_v2_subagent_wait_deferred"]);
  assert.equal(f.logs[0].data.taskId, "ux");
  const replies = f.live.messages.filter(item => item.tool_call_id === command.payload.toolCallId);
  assert.equal(replies.length, 1);
  assert.match(replies[0].content, /SUBAGENT_WAIT_DEFERRED/);
  assert.equal(f.decide().kind, "request_model");
  assert.equal(f.decide().payload.parentTask, undefined);
  assert.equal(f.decide().payload.recoveryPressure, undefined);
  f.read("theme/menu.ts");
  f.finish();
  const join = f.decide({ settledSubagentJobIds: ["child"] });
  assert.equal(join.payload.automaticJoinReason, "child_settled");
  await f.execute(join);
  assert.equal(f.state().events.filter(e => e.type === "subagent.handoff_delivered").length, 1);
  assert.equal(f.live.childRuns.size, 0);
  assert.equal(f.decide({ settledSubagentJobIds: ["child"] }).kind, "request_model");
  assert.equal(f.state().events.filter(e => e.type === "command.scheduled" && e.command.payload.toolName === "read_file").length, 1);
  assert.equal(f.logs.find(e => e.name === "runtime_v2_subagent_batch_joined").data.parentEvidenceProgressOverlap, true);
});

test("identical confirmation survives checkpoint replay, provider deduplication and the real join path", async () => {
  const f = fixture();
  const first = f.wait();
  await f.execute(first);
  const receipt = f.live.messages.at(-1);
  f.replay();
  assert.deepEqual(f.live.messages.at(-1), receipt);
  const facts = deriveRuntimeV2ProviderEffectFacts(f.state());
  const attempted = completedRuntimeV2ProviderToolCallIdentities(f.live.messages, facts);
  const same = { id: "confirm", name: "wait_subagents", arguments: waitArgs };
  assert.deepEqual(boundRuntimeV2ProviderToolCalls([same], attempted).accepted, [same]);
  const confirmation = f.wait();
  assert.deepEqual(confirmation.payload.jobIds, ["child"]);
  assert.equal(confirmation.payload.deferredJobIds, undefined);
  f.finish();
  await f.execute(confirmation);
  assert.equal(f.telemetry.dependencyRequired, true);
  assert.equal(f.logs.filter(e => e.name === "runtime_v2_subagent_wait_requested").length, 1);
  assert.equal(f.state().events.filter(e => e.type === "subagent.completed").length, 1);
  assert.equal(f.state().events.some(e => e.type === "command.scheduled" && e.command.payload.toolName === "read_file"), false);
  f.replay();
  assert.equal(f.live.messages.filter(m => m.role === "tool" && m.content.startsWith("SUBAGENT_RESULTS")).length, 1);
  const after = completedRuntimeV2ProviderToolCallIdentities(f.live.messages, deriveRuntimeV2ProviderEffectFacts(f.state()));
  assert.equal(boundRuntimeV2ProviderToolCalls([same], after).accepted.length, 0);
});

test("aliases, rewording and a new checklist cannot re-arm the wait for the same child", async () => {
  const f = fixture({ strategy: "execute", tasks: [delegated, change] });
  const wait = f.wait();
  assert.equal(wait.payload.parentTask?.id, change.id);
  await f.execute(wait);
  f.replay();
  f.tool("update_tasks", { tasks: [delegated, { ...independent, targets: ["docs/guide.md"] }] });
  assert.deepEqual(f.wait({ collaboration_task_ids: "check-ui", dependency: "Need the report" }).payload.jobIds, ["child"]);
});

test("explicit dependency decisions, ready children, required jobs and serialized lanes keep direct joins", () => {
  const f = fixture();
  f.wait();
  for (const overrides of [{ settledSubagentJobIds: ["child"] }, { settledProactiveJobIds: ["child"] },
    { subagentRequestMode: "serialized" }]) assert.deepEqual(f.decide(overrides).payload.jobIds, ["child"]);
  assert.deepEqual(fixture().wait({ ...waitArgs, no_independent_work: true }).payload.jobIds, ["child"]);
  assert.deepEqual(fixture({ required: true }).wait().payload.jobIds, ["child"]);
  assert.equal(fixture().wait({ ...waitArgs, dependency: " ", no_independent_work: true }).payload.optionalJoinRejected, true);
  assert.deepEqual(fixture().wait({ ...waitArgs, subagent_ids: "missing" }).payload.unresolvedJobIds, ["missing"]);
  const final = fixture().decide({ resultKind: "success", resultReason: "ready" });
  assert.equal(final.payload.finalJoin, true);
  assert.deepEqual(final.payload.jobIds, ["child"]);
});

test("no checklist requirement, no assignment by title, no duplicate or out-of-scope work", () => {
  for (const tasks of [[], [independent], [delegated, change], [delegated, { ...independent, status: "blocked" }],
    [delegated, { ...independent, depends_on: [delegated.id] }],
    [delegated, { ...independent, status: "completed" }], [{ ...independent, directories: ["UI"] }],
    [{ ...independent, kind: "verify", command: "npm test" }]]) {
    assert.deepEqual(fixture({ tasks }).wait().payload.jobIds, ["child"], JSON.stringify(tasks));
  }
  const task = { ...independent, targets: ["other/file.ts"] };
  assert.equal(fixture({ tasks: [task] }).wait().payload.parentTask.id, task.id);
  assert.deepEqual(fixture({ tasks: [task], beforeRead: "other/file.ts" }).wait().payload.jobIds, ["child"]);
});

test("only new successful parent evidence counts, including when receipt IDs change", () => {
  const f = fixture();
  f.read("docs/a.md");
  assert.deepEqual(f.wait().payload.jobIds, ["child"]);
  for (const extra of [{ receiptOrigin: "replayed" }, { status: "failed", evidence: [] }, {}]) {
    const g = fixture({ beforeRead: "docs/a.md" });
    g.read("docs/a.md", extra);
    assert.deepEqual(g.wait().payload.deferredJobIds, ["child"]);
  }
});

test("a deferred wait neither hides an earlier failed read nor creates another failure or repeated prompt", async () => {
  for (const strategy of ["analyze", "execute"]) {
    const f = fixture({ strategy, tasks: [delegated, independent] });
    assert.equal(f.decide().payload.parentTask.id, "ux");
    f.read("missing.ts", { status: "failed", evidence: [] });
    assert.equal(f.decide().payload.parentTask, undefined);
    const before = kernel.deriveRuntimeV2ProviderRecoveryWindow(f.state());
    assert.equal(before.pressure.occurrence, 1);
    await f.execute(f.wait());
    assert.deepEqual(kernel.deriveRuntimeV2ProviderRecoveryWindow(f.state()), before);
  }
});

test("a ready Analyze draft waits for a preferred streaming review only while still useful", async () => {
  for (const [strategy, preference, started, outcome, wait] of [
    ["analyze", "preferred", true, "success", true],
    ["analyze", "preferred", false, "success", false],
    ["analyze", "default", true, "success", false],
    ["analyze", "preferred", true, "error", false],
    ["execute", "preferred", true, "success", false],
  ]) {
    const f = fixture({ strategy, preference, taskKind: "review" });
    const abort = new AbortController();
    f.live.childAbortControllers.set("child", abort);
    if (started) f.telemetry.firstTokenAt = f.state().updatedAt;
    const join = f.decide({ resultKind: outcome, resultReason: "finish" });
    const pending = f.execute(join);
    await new Promise(resolve => setImmediate(resolve));
    const aborted = abort.signal.aborted;
    const promoted = f.telemetry.dependencyRequired;
    f.finish();
    await pending;
    assert.equal(aborted, !wait, [strategy, preference, started, outcome].join("/"));
    assert.equal(!!promoted, wait);
    if (wait) {
      assert.equal(f.state().events.filter(e => e.type === "subagent.handoff_delivered").length, 1);
      assert.equal(f.state().terminalOutcome, null);
    }
  }
});
