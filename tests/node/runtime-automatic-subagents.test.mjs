import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader({ "../../lib/ipc": {}, "../../lib/toolExecutor": {} });
const runtime = load("src/lib/runtime/index.ts");
const { deriveProactiveCollaboration } = load("src/store/runtime/proactiveSubagents.ts");
const { runtimeV2ModelSelectedSubagentCandidate } = load("src/store/runtime/executionSubagentCandidate.ts");
const { automaticSubagentWork, nextAutomaticSubagent } = load("src/lib/runtime/automaticSubagents.ts");
const { inspectionBranches } = load("tests/fixtures/inspectionBranches.ts");
const { validateRuntimeV2TurnTasksSubmission } = load("src/lib/runtime/turnTaskReceipt.ts");
const turn = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", clientSubmissionId: "request" };
const run = { sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", runId: "run", parentRunId: null, attemptId: "attempt" };
const task = (id, ...targets) => ({ id, title: id+" work", kind:"change", status:"pending", targets });

function fixture(tasks, admission = {}) {
  let state = null;
  const apply = draft => {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      eventId: "event-"+sequence, sequence, at: sequence + 1, ...draft });
    assert.equal(state.events.at(-1)?.sequence, sequence, draft.type);
  };
  const schedule = command => apply({type:"command.scheduled", run, command});
  const decide = (capacity, overrides={}) => runtime.decideNextCommands(state, {
    subagentCapacity: capacity, subagentRequestMode: "parallel", subagentPreference:"preferred",
    proactiveCollaboration: deriveProactiveCollaboration({state, preference:"preferred",
      capacity, requestMode:"parallel", workspace:turn.workspaceKey, now:state.updatedAt}), ...overrides })[0];
  const tool = (name, args, receipt={}) => batch(0, [name, args, receipt]);
  function batch(capacity, ...items) {
    const request = decide(capacity);
    assert.equal(request.kind,"request_model");
    schedule(request);
    const toolCalls = items.map(([name, args], index) => ({id:"call-"+state.nextSequence+"-"+index,name,arguments:args}));
    apply({type:"provider.responded", run, idempotencyKey: request.idempotencyKey,
      result:{visibleText:"", diagnostics:[], toolCalls}});
    for (const [name, , receipt] of items) {
      const command = decide(capacity);
      assert.equal(command.kind, "execute_tool");
      assert.equal(command.payload.toolName, name);
      schedule(command);
      apply({type:"tool.completed",run,idempotencyKey:command.idempotencyKey,status:"succeeded",evidence:[],...receipt});
    }
    return request;
  }
  const register = (capacity, reject=false) => {
    const command=decide(capacity);
    assert.equal(command.kind, "schedule_subagents");
    assert.equal(command.payload.toolCallId, undefined);
    schedule(command);
    let candidate;
    if (command.payload.automaticReviewKey) {
      const review = deriveProactiveCollaboration({ state, preference: "preferred", capacity,
        requestMode: "parallel", workspace: turn.workspaceKey, now: state.updatedAt, checkingSchedule: command });
      candidate = [review.candidate, ...review.alternatives ?? []].find(item =>
        item?.scopeKey === command.payload.automaticReviewKey && item.proactiveKey === command.payload.proactiveKey);
      assert.deepEqual(candidate?.reviewVersions, command.payload.reviewVersions);
    } else {
      assert.equal(nextAutomaticSubagent(state, capacity, command.idempotencyKey)?.automaticTaskKey,
        command.payload.automaticTaskKey, "a dispatch recheck must recognize its own pending admission");
      candidate = runtimeV2ModelSelectedSubagentCandidate(command);
    }
    if (!reject) {
      const {jobs} = runtime.scheduleRuntimeV2Subagents({parentRun:run, candidates:[candidate], existingJobs:state.subagents,
        maxActiveJobs:capacity,requestedAt:state.updatedAt,nextId:()=>"job-"+state.nextSequence});
      assert.equal(jobs.length,1);
      assert.equal(runtime.runtimeV2JobMatchesSchedule(jobs[0], command),true);
      assert.ok(state.subagents.every(job=>!runtime.runtimeV2JobMatchesSchedule(job,command)));
      apply({type:"subagents.scheduled",run,maxActiveSubagents:capacity,jobs});
    }
    apply({type:"command.completed",run,idempotencyKey:command.idempotencyKey,status:reject?"failed":"succeeded"});
    return command;
  };
  apply({type:"turn.admitted",turn,strategy:"execute",objective:"Implement independent fixes",subagentRequirement:"optional",
    constraints:[],acceptanceCriteria:[],completionRequirement:{kind:"workspace_change"},...admission});
  apply({type:"run.started",run,phase:"observing"});
  if (tasks) tool("update_tasks",{tasks});
  return {state:()=>state, decide, register, tool, batch, apply, schedule};
}

test("preferred gives the first real decision a scoped model choice, then the checklist cannot duplicate that child", () => {
  const f = fixture();
  const prepared = f.decide(2);
  f.schedule(prepared);
  f.apply({ type: "provider.responded", run, idempotencyKey: prepared.idempotencyKey, result: {
    preparedWorkspaceRead: true, visibleText: "", diagnostics: [],
    toolCalls: [{ id: "intake", name: "list_directory", arguments: { path: "src" } }],
  } });
  const list = f.decide(2);
  f.schedule(list);
  f.apply({ type: "tool.completed", run, idempotencyKey: list.idempotencyKey, status: "succeeded", evidence: [] });
  const first = f.decide(2);
  assert.equal(first.payload.schedulingExplained, false);
  assert.equal(first.payload.modelDelegationAllowed, true);
  assert.equal(runtime.runtimeV2CanAdvertiseSubagentSpawn(first.payload), true);
  f.schedule(first);
  const args = { objective: "Check the consumer contract", required_paths: "src/view.ts" };
  f.apply({ type: "provider.responded", run, idempotencyKey: first.idempotencyKey, result: {
    visibleText: "", diagnostics: [], toolCalls: [{ id: "child", name: "spawn_subagent", arguments: args }],
  } });
  const proposal = f.decide(2);
  assert.equal(proposal.kind, "schedule_subagents");
  assert.equal(proposal.payload.toolCallId, "child");
  assert.equal(proposal.payload.arguments.access_mode, "read");
  assert.ok(proposal.payload.proactiveKey);
  assert.equal(f.decide(0).payload.optionalDelegationRejected, "no_parallel_capacity");
  f.schedule(proposal);
  const { jobs } = runtime.scheduleRuntimeV2Subagents({ parentRun: run, maxActiveJobs: 2,
    requestedAt: f.state().updatedAt, nextId: () => "child-1", existingJobs: [],
    candidates: [runtimeV2ModelSelectedSubagentCandidate(proposal)] });
  assert.equal(jobs.length, 1);
  f.apply({ type: "subagents.scheduled", run, maxActiveSubagents: 2, jobs });
  f.apply({ type: "command.completed", run, idempotencyKey: proposal.idempotencyKey, status: "succeeded" });
  assert.equal(f.decide(2).payload.schedulingExplained, true);
  f.batch(2, ["update_tasks", { tasks: [task("parser", "src/parser.ts"), task("view", "src/view.ts")] }]);
  assert.equal(f.decide(2).kind, "request_model");
  assert.equal(nextAutomaticSubagent(runtime.replayRuntimeV2Events(f.state().events), 2), undefined);
});

test("a delivered child read can settle a mixed inspection, never a write lease or an explicit change", () => {
  const { taskSourceIndex } = load("src/lib/runtime/turnTaskTargets.ts");
  const f = fixture();
  const parser = "src/parser.ts", view = "src/view.ts", tests = "tests/order.mjs";
  const request = f.decide(2);
  f.schedule(request);
  f.apply({ type: "provider.responded", run, idempotencyKey: request.idempotencyKey, result: {
    visibleText: "", diagnostics: [], toolCalls: [{ id: "child", name: "spawn_subagent", arguments: {
      objective: "Check consumer compatibility", required_paths: view,
    } }],
  } });
  const proposal = f.decide(2);
  f.schedule(proposal);
  const { jobs } = runtime.scheduleRuntimeV2Subagents({ parentRun: run, maxActiveJobs: 2,
    requestedAt: f.state().updatedAt, nextId: () => "child-1", existingJobs: [],
    candidates: [runtimeV2ModelSelectedSubagentCandidate(proposal)] });
  f.apply({ type: "subagents.scheduled", run, maxActiveSubagents: 2, jobs });
  f.apply({ type: "command.completed", run, idempotencyKey: proposal.idempotencyKey, status: "succeeded" });
  const childReadVersion = "sha256-" + "c".repeat(64);
  childLifecycle(f).telemetry(jobs[0], "request_opened");
  childLifecycle(f).collect(jobs, target => ({ kind: "subagent", target, version: "sha256-" + "d".repeat(64), childReadVersion }));
  const delivered = f.state().events.findIndex(e => e.type === "subagent.handoff_delivered");
  assert.ok(delivered > 0);
  assert.equal(taskSourceIndex(runtime.replayRuntimeV2Events(f.state().events.slice(0, delivered))).reportedReads.size, 0);
  read(f, tests, "E1");
  f.tool("write_file", { path: parser }, { effectKind: "workspace_change", evidence: [
    { id: "E2", kind: "mutation", target: parser, previousVersion: "deleted", version: "sha256-" + "a".repeat(64) },
  ] });
  const tasks = [
    { id: "fix", title: "Fix mapping", status: "completed", targets: [parser] },
    { id: "check", title: "Check consumers", status: "completed", targets: [view, tests] },
  ];
  f.tool("update_tasks", { tasks });
  for (const state of [f.state(), runtime.replayRuntimeV2Events(f.state().events)]) {
    const index = taskSourceIndex(state);
    assert.ok(index.reportedReads.has(view));
    assert.ok(!index.currentReads.has(view) && !index.currentRunReads.has(view));
    assert.equal(runtime.deriveExplicitRuntimeV2TurnTasks(state)[1].kind, "inspect");
    assert.equal(runtime.deriveRuntimeV2TurnTasks(state)[1].status, "completed");
    assert.deepEqual(runtime.pendingTurnTaskTargets(state), []);
  }
  f.tool("update_tasks", { tasks: [tasks[0], { ...tasks[1], kind: "change" }] });
  assert.ok(runtime.pendingTurnTaskTargets(f.state()).includes(view));
  f.tool("update_tasks", { tasks: [tasks[0], { ...tasks[1], kind: "change", status: "no_change", reason: "See child report" }] });
  assert.ok(runtime.pendingTurnTaskTargets(f.state()).includes(view));
  read(f, view, "E3");
  assert.equal(taskSourceIndex(f.state()).reportedReads.has(view), false);
});

test("two sibling investigations may share optional reads but never their targets or a writer", () => {
  const f = fixture();
  const request = f.decide(3);
  f.schedule(request);
  const parser = "src/hooks/useCsvParser.ts";
  const types = "src/types/order.ts";
  const consumer = "src/hooks/useChartData.ts";
  const tests = "tests/creator-mapping.test.mjs";
  const calls = [consumer, tests].map((target, i) => ({
    id: "inspect-" + i, name: "spawn_subagent", arguments: {
      task_kind: "explore", objective: "Check " + target, required_paths: target,
      allowed_paths: [target, parser, types].join(","),
    },
  }));
  f.apply({ type: "provider.responded", run, idempotencyKey: request.idempotencyKey, result: {
    visibleText: "", diagnostics: [], toolCalls: calls,
  } });
  const first = f.decide(3);
  f.schedule(first);
  const { jobs } = runtime.scheduleRuntimeV2Subagents({
    parentRun: run, maxActiveJobs: 3, existingJobs: [], requestedAt: f.state().updatedAt,
    nextId: () => "consumer", candidates: [runtimeV2ModelSelectedSubagentCandidate(first)],
  });
  assert.equal(jobs.length, 1);
  f.apply({ type: "subagents.scheduled", run, maxActiveSubagents: 3, jobs });
  f.apply({ type: "command.completed", run, idempotencyKey: first.idempotencyKey, status: "succeeded" });
  const second = f.decide(3);
  assert.equal(second.kind, "schedule_subagents");
  assert.equal(second.payload.optionalDelegationRejected, undefined);
  const candidate = runtimeV2ModelSelectedSubagentCandidate(second);
  assert.deepEqual(candidate.allowedPaths, [tests, parser, types]);
  assert.equal(candidate.accessMode, "read");
  assert.notEqual(first.payload.proactiveKey, second.payload.proactiveKey);
  const reject = (args, job = jobs[0]) => runtime.runtimeV2OptionalDelegationProposal({
    state: { ...f.state(), subagents: [job] }, collaboration: { reason: "no_independent_scope" },
    toolCallId: calls[1].id, arguments: { ...calls[1].arguments, ...args },
  }).optionalDelegationRejected;
  assert.equal(reject({ required_paths: types }), "overlapping_scope");
  assert.equal(reject({ allowed_paths: [tests, consumer].join(",") }), "overlapping_scope");
  assert.equal(reject({ allowed_paths: [tests, "src/types"].join(",") }), "overlapping_scope");
  assert.equal(reject({}, { ...jobs[0], accessMode: "write" }), "overlapping_scope");
  assert.equal(reject({}, { ...jobs[0], sourceToolCallId: undefined }), "overlapping_scope");
  assert.equal(reject({ required_paths: consumer, allowed_paths: consumer }), "already_delegated");
});

test("a request whose tool filter removed spawn does not consume the first active offer", () => {
  const f = fixture();
  const first = f.decide(2);
  f.schedule(first);
  f.apply({ type: "provider.responded", run, idempotencyKey: first.idempotencyKey, result: {
    delegationToolOffered: false, visibleText: "", diagnostics: [],
    toolCalls: [{ id: "inspect", name: "list_directory", arguments: { path: "src" } }],
  } });
  const list = f.decide(2);
  f.schedule(list);
  f.apply({ type: "tool.completed", run, idempotencyKey: list.idempotencyKey, status: "succeeded", evidence: [] });
  assert.equal(f.decide(2).payload.schedulingExplained, false);
});

test("post-edit reads, denied commands and replayed receipts are not fresh reasons for advisory review", () => {
  const path = "src/main.ts";
  const f = fixture();
  read(f, path, "E1");
  f.tool("replace_in_file", { path, search_text: "true", replace_text: "false" }, {
    effectKind: "workspace_change",
    evidence: [{ id: "E2", kind: "mutation", target: path, previousVersion: f.state().evidence[0].version,
      version: "sha256-" + "b".repeat(64) }],
  });
  f.apply({ type: "phase.changed", run, phase: "validating", reason: "Check the edited source" });
  for (const args of [
    ["list_directory", { path: "src" }],
    sourceRead("README.md", "E3"),
    ["run_command", { command: "cat README.md" }],
    ["run_command", { command: "node repro.mjs" }, { status: "blocked", failureKind: "not_authorized" }],
    ["run_command", { command: "node repro.mjs" }, { receiptOrigin: "replayed" }],
  ]) {
    f.tool(...args);
    assert.equal(f.decide(2).kind, "request_model", JSON.stringify(args));
  }
  f.tool("run_command", { command: "node repro.mjs" });
  assert.equal(f.decide(2).kind, "schedule_subagents");
});

test("Execute never reports an explicitly required missing handoff as success, including after restore", async () => {
  for (const requirement of ["optional", "required"]) {
    const f = fixture(undefined, { subagentRequirement: requirement });
    const final = f.decide(2, { resultKind: "success", resultReason: "verified", finalMarkdown: "Parent result" });
    f.schedule(final);
    let checkpoint = runtime.createRuntimeV2Checkpoint({
      aggregate: f.state(), revision: f.state().nextSequence, updatedAt: f.state().updatedAt,
    });
    let n = 0;
    const controller = new runtime.RuntimeV2Controller({
      checkpoint: { load: async () => checkpoint, append: async input => {
        const result = runtime.appendRuntimeV2Checkpoint({ checkpoint, ...input });
        assert.equal(result.disposition, "committed");
        checkpoint = result.checkpoint;
        return result;
      } },
      clockId: { now: () => 100 + n, nextId: name => name + (++n) },
      projection: { publish: async () => {} },
    }, checkpoint);
    await controller.resumeScheduled();
    const restored = runtime.replayRuntimeV2Events(checkpoint.aggregate.events);
    assert.equal(restored.terminalOutcome.resultKind, requirement === "required" ? "partial" : "success");
    if (requirement === "required") assert.match(restored.terminalOutcome.reason, /子智能体/);
    assert.equal(restored.events.filter(e => e.type === "turn.completed").length, 1);
  }
});

test("the scheduler fills the available slots on the first checklist, leaves the parent work and never duplicates after replay",()=>{
  for(const capacity of [0,1,2,3,8]) {
    const tasks=["a","b","c","d"].map(id=>task(id,id+".ts"));
    const f=fixture(tasks);
    const expected=Math.min(tasks.length-1,capacity);
    for(let i=0;i<expected;i++)f.register(capacity);
    const next=f.decide(capacity);
    assert.equal(next.kind,"request_model");
    assert.equal(next.payload.modelDelegationAllowed,capacity > expected);
    assert.equal(next.payload.activeSubagents.length,expected);
    assert.deepEqual(f.state().subagents.map(j=>j.allowedPaths),tasks.slice(1,1+expected).map(t=>t.targets));
    assert.ok(f.state().subagents.every(j=>j.accessMode==="read"&&runtime.runtimeV2SubagentHandoffRequiresChildCitations(j)));
    const replay=runtime.replayRuntimeV2Events(f.state().events);
    assert.equal(nextAutomaticSubagent(replay,capacity),undefined);
    if(capacity===1) {
      f.register(3);
      f.register(3);
      assert.equal(f.decide(3).kind,"request_model");
    }
  }
});

test("only a confirmed prerequisite unlocks the next split; shared files stay with the parent",()=>{
  const tasks=[task("schema","schema.ts"), ...["renderer","panel","storage"].map(id=>({
    ...task(id,id+".ts","shared.ts"),depends_on:["schema"]}))];
  const f=fixture(tasks);
  assert.equal(f.decide(4).kind,"request_model");
  f.tool("write_file",{path:"schema.ts"}, {effectKind:"workspace_change",
    evidence:[{id:"E1",kind:"mutation",target:"schema.ts",previousVersion:"sha256-"+"0".repeat(64),version:"sha256-"+"1".repeat(64)}]});
  f.register(4); f.register(4);
  assert.deepEqual(f.state().subagents.map(j=>j.allowedPaths),[["panel.ts"],["storage.ts"]]);
  assert.equal(f.decide(4).kind,"request_model");
  assert.equal(validateRuntimeV2TurnTasksSubmission({tasks:[{...tasks[0],depends_on:["panel"]},tasks[1]]}).ok,false);
});

test("failed admission, repeated reads and checklist churn do not re-arm the same scope",()=>{
  const tasks=[task("owner","owner.ts"),task("edit","view.ts","style.ts")];
  const f=fixture(tasks);
  f.register(2,true);
  f.tool("update_tasks",{tasks:[tasks[0],task("reworded","style.ts","view.ts")]});
  for(let i=0;i<3;i++) {
    f.tool("read_file",{path:"view.ts",start_line:i+1},{evidence:[
      {id:"E"+(i+1),kind:"source",target:"view.ts",version:"sha256-"+"a".repeat(64)}]});
    assert.equal(f.decide(2).kind,"request_model");
  }
});

test("turn preference, serialized lanes, duplicate and ambiguous targets cannot create automatic work",()=>{
  const f=fixture([task("a","a.ts"),task("b","b.ts")]);
  for(const options of [{subagentPreference:"forbidden"},{subagentPreference:"unspecified"},
    {subagentRequestMode:"serialized"},{proactiveCollaboration:{reason:"workspace_read_restricted"}}]) {
    assert.equal(f.decide(3,options).kind,"request_model");
  }
  for(const tasks of [[task("a","a.ts"),task("b","a.ts")],[task("a","a.ts"), task("x"),task("y")]]) {
    const empty=fixture(tasks);
    empty.tool("read_file",{path:"z.ts"},{evidence:[{id:"E1",kind:"source",target:"z.ts",version:"sha256-"+"a".repeat(64)}]});
    assert.equal(empty.decide(3).kind,"request_model");
  }
});

test("a rejected group cannot be retried as overlapping fragments", () => {
  const parent = task("owner", "owner.ts");
  const f = fixture([parent, task("editor", "one.ts", "two.ts")]);
  f.register(3, true);
  f.tool("update_tasks", { tasks: [parent, task("new-id", "one.ts"), task("other", "two.ts")] });
  assert.equal(f.decide(3).kind, "request_model");
});

function read(f, path, id, receiptOrigin) {
  f.tool(...sourceRead(path, id, receiptOrigin));
}
function sourceRead(path, id, receiptOrigin) {
  const { ensureVersionedReadFileResultForModel } = load("src/lib/readFileWindow.ts");
  const { sha256Hex } = load("src/lib/sha256.ts");
  const body = "export const value = true;";
  const version = "sha256-" + sha256Hex(body);
  return ["read_file", { path }, {
    modelContent: ensureVersionedReadFileResultForModel(path, body, version),
    evidence: [{ id, target: path, kind: "source", version }],
    ...(receiptOrigin ? { receiptOrigin } : {}),
  }];
}

test("an open inspection stays partial while only the evidenced branches fan out, then edits unlock the next layer", () => {
  const { tasks, batches, files, shared, type, sentence } = inspectionBranches();
  const f = fixture(tasks);
  const progress = () => runtime.deriveRuntimeV2TurnTasks(f.state()).map(t => t.status);
  const work = () => automaticSubagentWork(f.state(), f.state().subagents);
  let sequence = 0;
  const batch = paths => paths.forEach(path => read(f, path, "E" + ++sequence));
  batch(batches[0]);
  assert.deepEqual(progress(), ["partial", "pending", "pending", "in_progress", "pending", "pending", "pending"]);
  assert.equal(f.decide(3).kind, "request_model");
  batch(batches[1]);
  assert.deepEqual(work().independent.map(w => w.id), ["types"]);
  batch(batches[2]);
  assert.deepEqual(work().independent.map(w => w.id), ["colors", "punctuation", "types"]);
  assert.equal(work().parent.id, "colors");
  assert.equal(f.decide(0).kind, "request_model");
  assert.equal(f.decide(3, {subagentPreference: "forbidden"}).kind, "request_model");
  // No extra parent request, checklist rewrite, or full directory scan.
  const first = f.register(3), second = f.register(3);
  assert.deepEqual([first,second].map(c => c.payload.arguments.required_paths), [sentence, type]);
  assert.ok(f.state().subagents.every(j => j.accessMode === "read" && !j.allowedPaths.includes(shared)));
  const request = f.decide(3);
  assert.equal(request.kind, "request_model");
  assert.equal(request.payload.parentTask.id, "colors");
  const { providerModeInstruction } = load("src/store/runtime/executionProviderInstruction.ts");
  const instruction = providerModeInstruction(request);
  assert.match(instruction, /修复配色/);
  assert.doesNotMatch(instruction, /wait_subagents|no_independent_work/);
  assert.doesNotMatch(runtime.formatRuntimeV2TurnTasksAnchor(f.state()), /dependencyState/);
  for (const paths of batches.slice(3)) batch(paths);
  assert.equal(files.length, 13);
  assert.equal(progress()[0], "partial");
  assert.deepEqual(progress().slice(4), ["pending", "pending", "pending"]);
  assert.equal(f.decide(3).kind, "request_model");
  assert.equal(nextAutomaticSubagent(runtime.replayRuntimeV2Events(f.state().events), 3), undefined);
  f.tool("write_file", {path: type}, {effectKind: "workspace_change", evidence: [
    {id: "E" + ++sequence, kind: "mutation", target: type, version: "sha256-" + "b".repeat(64)},
  ]});
  assert.equal(progress()[3], "applied");
  assert.deepEqual(work().independent.map(w => w.id).slice(-2), ["layout", "panel"]);
  assert.equal(progress().at(-1), "pending");
  const checking = { ...f.state(), phase: "validating" };
  assert.ok(nextAutomaticSubagent(checking, 3));
  assert.equal(nextAutomaticSubagent({...checking, phase:"finalizing"}, 3), undefined);
});

test("the same dependencies gate displayed work and admission, including a model-reported active dependent", () => {
  const tasks = [task("base", "base.ts"), {...task("later","later.ts"), depends_on:["base"], status:"in_progress"},
    task("independent", "independent.ts")];
  const f = fixture(tasks);
  read(f, "later.ts", "E1");
  assert.deepEqual(runtime.deriveRuntimeV2TurnTasks(f.state()).map(t=>t.status),
    ["in_progress","pending","pending"]);
  assert.equal(f.register(2).payload.arguments.required_paths, "independent.ts");
});

test("an observed intermediate file does not cancel an unmet transitive dependency", () => {
  const tasks = [task("schema", "schema.go"), {
    id: "review", kind: "inspect", title: "Read adapter", status: "pending", targets: ["bridge.go"], depends_on: ["schema"],
  }, { ...task("feature", "handler.go"), depends_on: ["review"] }, task("other", "other.go")];
  const f = fixture(tasks);
  read(f, "bridge.go", "E1");
  const rows = runtime.deriveRuntimeV2TurnTasks(f.state());
  assert.equal(rows[1].status, "completed");
  assert.equal(rows[2].dependencyState, "blocked");
  assert.equal(f.register(2).payload.arguments.required_paths, "other.go");
});

const survey = { id: "scan", title: "Trace input", kind: "inspect", directories: ["src"], status: "in_progress" };
const consumer = (id, ...targets) => ({ ...task(id, ...targets), depends_on: [survey.id] });

const sharedTasks = targets => [
  { ...survey, directories: undefined, targets }, consumer("first"), consumer("second"),
  { id: "verify", title: "Check outcomes", kind: "verify", status: "pending", depends_on: ["first", "second"] },
];

test("shared evidence yields disjoint, versioned reviews with a live parent and no assumed edit ownership", () => {
  const files = ["src/host/app.rs", "src/host/util.rs", "src/data/db.rs", "src/io/in.rs", "src/net/out.rs"];
  const f = fixture(sharedTasks(files));
  read(f, "unrelated.rs", "E1");
  files.slice(0, -1).forEach((file, i) => read(f, file, "E" + (i + 2)));
  assert.equal(f.decide(3).payload.explainImplementationScope, undefined);
  assert.equal(nextAutomaticSubagent(f.state(), 3), undefined);
  read(f, files.at(-1), "E6");
  assert.equal(f.decide(3, {subagentRequestMode:"serialized"}).kind, "request_model");
  assert.equal(f.decide(3, {subagentPreference:"forbidden"}).kind, "request_model");
  const commands = files.slice(2).map(() => f.register(3));
  assert.deepEqual(commands.map(c => c.payload.arguments.required_paths), files.slice(2));
  for (const {payload} of commands) {
    assert.equal(payload.arguments.access_mode, "read");
    assert.deepEqual(payload.reviewVersions.map(entry => entry.path), [payload.arguments.required_paths]);
    assert.equal(payload.optionalImplementation, undefined);
  }
  const parent = f.decide(3);
  assert.equal(parent.kind, "request_model");
  assert.equal(parent.payload.parentTask.id, files[0]);
  assert.equal(parent.payload.explainImplementationScope, true);
  const { providerModeInstruction } = load("src/store/runtime/executionProviderInstruction.ts");
  const instruction = providerModeInstruction(parent, "", { hasContractTool: true, hasMutation: true, workspaceChange: "pending" });
  assert.match(instruction, /record_execution_contract/);
  assert.match(instruction, /Reuse existing evidence/);
  assert.ok(runtime.deriveRuntimeV2TurnTasks(f.state()).filter(t => t.kind === "change")
    .every(t => !t.targets && t.status === "pending"));
  assert.equal(nextAutomaticSubagent(runtime.replayRuntimeV2Events(f.state().events), 8), undefined);
});

test("read availability and edit approval are independent for confirmed shared inspections", () => {
  const paths = ["ui/menu.ts", "shared/options.ts"];
  for (const gate of ["capabilityRestrictions", "approvalRequiredCapabilities"]) {
    for (const capability of ["workspace_read", "workspace_write"]) {
      const f = fixture(sharedTasks(paths), { [gate]: [capability] });
      paths.forEach((path, i) => read(f, path, "E" + (i + 1)));
      if (capability === "workspace_write") assert.equal(f.register(1).payload.arguments.access_mode, "read");
      const parent = f.decide(1);
      assert.equal(parent.kind, "request_model");
      assert.equal(parent.payload.explainImplementationScope, undefined);
      assert.ok(f.state().subagents.every(job => job.accessMode === "read"));
    }
  }
});

test("a larger shared inspection only schedules fresh scope, including after rejected pre-checklist reviews", () => {
  const [owner, old, extra] = ["lib/a.py", "api/a.py", "api/b.py"];
  for (const early of [false, true]) {
    const f = fixture(early ? undefined : sharedTasks([owner, old]), early ? {
      completionRequirement: {kind:"workspace_change",conditionalTargets:[owner, old]},
    } : {});
    read(f, owner, "E1");
    read(f, old, "E2");
    const rejected = f.register(2, true);
    assert.equal(!!rejected.payload.automaticReviewKey, early);
    assert.equal(rejected.payload.arguments.required_paths, old);
    f.tool("update_tasks", { tasks: sharedTasks([owner, old, extra]) });
    assert.equal(f.decide(2).kind, "request_model");
    read(f, extra, "E3");
    assert.equal(f.register(2, true).payload.arguments.required_paths, extra);
    f.tool("update_tasks", { tasks: sharedTasks([owner, extra, old]) });
    read(f, old, "E4");
    assert.equal(f.decide(2).kind, "request_model");
    assert.equal(nextAutomaticSubagent(runtime.replayRuntimeV2Events(f.state().events), 4), undefined);
  }
});

test("a contract cannot bypass a stopped sibling, a stale read or an additional unmet dependency", () => {
  const { RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION: schemaVersion } =
    load("src/lib/runtime/executionContract.ts");
  const paths = ["service.go", "handler.go"];
  for (const reason of ["blocked", "skipped", "stale", "extra"]) {
    const tasks = sharedTasks(paths);
    if (reason === "extra") tasks[2].depends_on.push(tasks[1].id);
    else if (reason !== "stale") tasks[2].status = reason;
    const f = fixture(tasks);
    paths.forEach((path, i) => read(f, path, "E" + (i + 1)));
    if (reason === "stale") f.apply({ type: "observation.recorded", run,
      evidence: { id: "E3", kind: "source", target: paths[1], version: "a".repeat(64) } });
    const changes = paths.map(path => ({ operation: "modify", targets: [path], change: path, expectedOutcome: "Pass" }));
    f.tool("record_execution_contract", {}, {executionContractReceipt: {schemaVersion, revision:1,
      contract: {summary:"Implement changes", rootCauses:[], revisionReason:null, changes, validations:[]} }});
    assert.equal(nextAutomaticSubagent(f.state(), 3), undefined, reason);
  }
});

test("unscoped progress needs the complete, unambiguous set of delivered goals, independent of order", () => {
  const { RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION: schemaVersion } =
    load("src/lib/runtime/executionContract.ts");
  const { sha256Hex } = load("src/lib/sha256.ts");
  const paths = ["ui/input.ts", "api/query.ts"];
  for (const variant of ["reordered", "different", "ambiguous", "blocked"]) {
    const tasks = sharedTasks(paths);
    if (variant === "ambiguous") tasks[2].title = tasks[1].title;
    if (variant === "blocked") tasks[0].status = "blocked";
    const f = fixture(tasks);
    paths.forEach((path, i) => read(f, path, "E" + (i + 1)));
    const changes = paths.map((path, i) => ({
      operation: "modify", targets: [path], expectedOutcome: "Pass",
      change: variant === "different" && i === 0 ? "An unrelated goal" : tasks[2 - i].title,
    }));
    f.tool("record_execution_contract", {}, {executionContractReceipt: {schemaVersion, revision:1,
      contract: {summary:"Update modules", rootCauses:[], revisionReason:null, changes,
        validations:[{kind:"finite_command", command:"npm test", expectedOutcome:"Pass"}]} }});
    for (const [i, target] of paths.entries()) {
      const previousVersion = f.state().evidence.find(e => e.target === target).version;
      f.tool("replace_in_file", {path:target, search_text:"old", replace_text:"new"}, {
        effectKind:"workspace_change", evidence:[{id:"E"+(i+3), kind:"mutation", target, previousVersion,
          version:"sha256-"+sha256Hex("changed:"+target)}],
      });
      const rows = runtime.deriveRuntimeV2TurnTasks(f.state());
      assert.ok(rows.slice(1, 3).every(row => !row.targets));
      const applied = variant === "reordered" && i === paths.length - 1;
      assert.equal(rows.filter(row => row.status === "applied").length, applied ? changes.length : 0, variant);
      assert.equal(rows.at(-1).dependencyState === "blocked", !applied, variant);
    }
  }
});

test("read hints follow explicit inspection edges, never manufacture review completion or resolve ambiguity by order", () => {
  const another = { ...survey, id: "extra", directories: ["tests"], status: "pending" };
  const items = [survey, another, task("parent", "main.py"), consumer("parse"),
    {...task("assert"), depends_on: [another.id]}];
  const f = fixture(items);
  read(f, "src/parser.py", "E1");
  read(f, "tests/check.py", "E2");
  read(f, "vendor/unclaimed.py", "E3");
  for (const path of ["src/parser.py", "tests/check.py"]) {
    const command = f.register(3);
    assert.equal(command.payload.arguments.required_paths, path);
    assert.equal(command.payload.arguments.access_mode, "read");
  }
  const projected = runtime.deriveRuntimeV2TurnTasks(f.state());
  assert.deepEqual(projected.slice(0,2).map(row => row.status), ["partial","partial"]);
  assert.ok(projected.slice(-2).every(row => !row.targets && row.dependencyState === "read_only"));
  assert.deepEqual(runtime.pendingTurnTaskTargets(f.state()), ["main.py"]);
  const ambiguous = fixture([...items, consumer("other")]);
  read(ambiguous, "src/parser.py", "E1");
  assert.equal(ambiguous.decide(3).kind, "request_model");
});

test("dependency readiness requires exact, current reads, never a listing, sample, claim or replay", () => {
  const left = task("own", "own.lua"), right = consumer("child", "src/a.lua", "src/b.lua");
  const tasks = [{ ...survey, status: "completed" }, left, right];
  const f = fixture(tasks);
  const status = () => runtime.deriveRuntimeV2TurnTasks(f.state()).at(-1).dependencyState;
  const b = right.targets[1];
  f.tool("list_directory", {path: "src"});
  f.tool("grep_search", {path: "src"}, { evidence: [{ id: "E1", kind: "source", target: b, version: "a".repeat(64) }] });
  read(f, right.targets[0], "E2");
  read(f, "src-secondary/b.lua", "E3");
  read(f, b, "E4", "replayed");
  assert.equal(status(), "blocked");
  assert.equal(f.decide(2).kind, "request_model");
  read(f, b, "E5");
  assert.equal(status(), "read_only");
  const state = f.state();
  const oldReads = state.events.map(event => event.type === "tool.completed" && event.evidence.length ?
    { ...event, run: {...run, attemptId: "previous"} } : event);
  assert.equal(nextAutomaticSubagent({ ...state, events: oldReads }, 2), undefined);
  const proposal = nextAutomaticSubagent(state, 2);
  assert.deepEqual(proposal.reviewVersions.map(entry => entry.path), right.targets);
  const changed = { type:"observation.recorded", evidence: {id:"E6", kind:"source", target:b, version:"b".repeat(64)} };
  assert.equal(nextAutomaticSubagent({ ...state, events: [...state.events, changed] }, 2), undefined);
  f.register(2, true);
  read(f, b, "E7");
  assert.equal(f.decide(2).kind, "request_model");
});

test("a scoped read cannot bypass another dependency, an explicit stop, a missing named file, or a directory boundary", () => {
  const owner = task("owner", "owner.ts");
  for (const prerequisite of [
    ...["blocked", "failed", "skipped"].map(status => ({...survey, status})),
    {...survey, targets: ["required.ts"]},
    {...survey, directories:["src/other"]},
  ]) {
    const f = fixture([prerequisite, owner, consumer("ready", "src/a.ts")]);
    read(f, "src/a.ts", "E1");
    read(f, "src/other/sample.ts", "E2");
    assert.equal(runtime.deriveRuntimeV2TurnTasks(f.state()).at(-1).dependencyState, "blocked");
    assert.ok(!automaticSubagentWork(f.state(), []).independent.some(w => w.id === "ready"));
  }
  const f = fixture([survey, owner,
    {...consumer("both", "src/a.ts"), depends_on: ["scan", "owner"]},
    consumer("outside", "src/b.ts", "src2/b.ts"),
    {...task("verify"), kind:"verify", depends_on:["scan"], status: "in_progress"}]);
  for (const [i,path] of ["src/a.ts", "src/b.ts", "src2/b.ts"].entries()) read(f, path, "E" + (i+1));
  assert.deepEqual(runtime.deriveRuntimeV2TurnTasks(f.state()).slice(2).map(task=>task.dependencyState),
    ["blocked","blocked","blocked"]);
  assert.equal(f.decide(3).kind, "request_model");
});

test("an early sibling cannot take a shared file, and inspection readiness never upgrades a contract to a write", () => {
  const { RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION: schemaVersion } =
    load("src/lib/runtime/executionContract.ts");
  const parent = task("parent", "main.cs");
  const slow = consumer("slow", "src/common.cs", "src/slow.cs");
  const fast = consumer("fast", "src/common.cs", "src/fast.cs");
  const tasks = [survey, parent, slow, fast];
  const f = fixture(tasks);
  const changes = [...new Set(tasks.flatMap(t => t.targets ?? []))].map(path => ({
    operation: "modify", targets: [path], change: "Change " + path, expectedOutcome: "Tests pass",
  }));
  f.tool("record_execution_contract", {}, { executionContractReceipt: {schemaVersion, revision: 1,
    contract: { summary: "Modify independent services", rootCauses: [], revisionReason: null, validations: [], changes },
  } });
  read(f, "src/common.cs", "E1");
  read(f, "src/fast.cs", "E2");
  assert.ok(automaticSubagentWork(f.state(), []).writable.some(item => item.target === "src/fast.cs"));
  const first = f.register(3);
  assert.equal(first.payload.arguments.required_paths, "src/fast.cs");
  assert.equal(first.payload.arguments.access_mode, "read");
  read(f, "src/slow.cs", "E3");
  const second = f.register(3);
  assert.equal(second.payload.arguments.required_paths, "src/slow.cs");
  assert.equal(second.payload.arguments.access_mode, "read");
  assert.equal(f.decide(3).kind, "request_model");
});

test("a source changing before startup or handoff retires the advice without another dispatch", async () => {
  const path = "src/queue.rs";
  const f = fixture([survey, task("owned", "api.rs"), consumer("queue", path)]);
  read(f, path, "E1");
  const command = f.register(3);
  const [job] = f.state().subagents;
  const probes = [];
  let version = command.payload.reviewVersions[0].version;
  const scoped = createTsModuleLoader({
    "./executionAggregate": {aggregateForCurrentTurn: f.state},
    "./sessionSourceCarryover": {defaultReadWorkspaceFileVersion: async target => {
      probes.push(target);
      return version;
    }},
    "../../lib/ipc": {}, "../../lib/toolExecutor": {},
  });
  const {reviewDispatchFailure, verifyAutomaticReviewResult} = scoped("src/store/runtime/executionAutomaticReview.ts");
  const input = {context: {runWorkspace: turn.workspaceKey}, logStoreEvent() {}};
  const result = {job, status:"completed", report:{findings:[]}, evidence:[], inheritedEvidence:[]};
  assert.equal(await reviewDispatchFailure(input, command, [job]), null);
  assert.equal(await verifyAutomaticReviewResult(input, result), result);
  version = "sha256-" + "b".repeat(64);
  assert.equal(await reviewDispatchFailure(input, command, [job]), "stale_source_evidence");
  const stale = await verifyAutomaticReviewResult(input, result);
  assert.equal(stale.status, "canceled");
  assert.equal(stale.report, null);
  const forged = {...command, payload: {...command.payload, reviewVersions:[{path:"external.rs",version}]}};
  assert.equal(await reviewDispatchFailure(input, forged, [job]), "stale_source_evidence");
  assert.deepEqual([...new Set(probes)], [path]);
  const recovered = runtime.replayRuntimeV2Events(f.state().events);
  assert.equal(nextAutomaticSubagent({...recovered, subagents:[{...job,status:"canceled"}]}, 3), undefined);
});

test("only a current source can scope an unassigned change, without granting edit authority", () => {
  const f = fixture([task("owner", "owner.ts"), task("pending")]);
  read(f, "ignored.ts", "e0", "replayed");
  assert.equal(f.decide(2).kind, "request_model");
  read(f, "view.ts", "e1");
  const command = f.register(2);
  assert.equal(command.payload.arguments.access_mode, "read");
  assert.equal(command.payload.arguments.required_paths, "view.ts");
  const stale = fixture([task("owner", "owner.ts"), task("pending")]);
  read(stale, "view.ts", "e1");
  stale.tool("write_file", { path: "view.ts" }, { effectKind: "workspace_change", evidence: [
    { id: "e2", kind: "mutation", target: "view.ts", version: "sha256-" + "b".repeat(64) },
  ] });
  assert.equal(stale.decide(2).kind, "request_model");
});

test("independent user conditions support bounded reviews before a checklist exists", () => {
  const f = fixture(undefined, {completionRequirement:{
    kind:"workspace_change", conditionalTargets:["main.ts","panel.ts"],
  }});
  read(f, "main.ts", "e1");
  assert.equal(f.decide(2).kind, "request_model");
  read(f, "panel.ts", "e2");
  read(f, "data.ts", "e3");
  const command = f.decide(2);
  assert.equal(command.kind, "schedule_subagents");
  assert.equal(command.payload.toolCallId, undefined);
  assert.ok(command.payload.automaticReviewKey);
  assert.equal(command.payload.optionalImplementation, undefined);
  assert.deepEqual(command.payload.reviewVersions.map(item => item.path).sort(), ["main.ts", "panel.ts"]);
  assert.equal(command.payload.arguments.required_paths, "panel.ts");
});

test("an untyped checklist with concrete paths only admits a read-only investigation", () => {
  const f = fixture([
    { id: "a", title: "Inspect the entry point", targets: ["entry.ts"], status: "in_progress" },
    { id: "b", title: "Check the renderer", targets: ["view.ts"], status: "pending" },
  ]);
  const command = f.register(3);
  assert.equal(command.payload.arguments.access_mode, "read");
  assert.equal(command.payload.arguments.required_paths, "view.ts");
});

test("the initial developer batch uses registration capacity, independent of the transport warm-up probe", () => {
  const { subagentDispatchCapacity } = load("src/lib/runtime/automaticSubagents.ts");
  const { RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION: schemaVersion } =
    load("src/lib/runtime/executionContract.ts");
  const changes = ["shell", "parser", "audio", "render", "storage", "input"].map(name => ({
    operation: "create", targets: [name + ".ts"], change: "Create the " + name + " module",
    expectedOutcome: "Export the " + name + " entry point",
  }));
  for (const slots of [0, 1, 2, 4, 7]) {
    const f = fixture();
    f.tool("record_execution_contract", {}, { executionContractReceipt: { schemaVersion, revision: 1,
      contract: { summary: "Independent modules", rootCauses: [], revisionReason: null, validations: [], changes },
    } });
    const capacity = subagentDispatchCapacity({ maxActiveRequests: Math.min(1, slots), maxConcurrentChildren: slots },
      "preferred", "optional");
    const expected = changes.slice(1, 1 + slots);
    for (const change of expected) {
      const schedule = f.register(capacity);
      assert.equal(schedule.payload.optionalImplementation, true);
      assert.equal(schedule.payload.arguments.task_kind, "implement");
      assert.equal(schedule.payload.arguments.required_paths, change.targets[0]);
    }
    assert.equal(f.state().subagents.length, expected.length);
    assert.ok(f.state().subagents.every(job => job.accessMode === "write" && !job.sourceToolCallId));
    assert.equal(f.decide(capacity).kind, "request_model");
    const events = f.state().events.filter(event => event.type === "command.scheduled");
    assert.equal(events.filter(event => event.command.kind === "request_model").length, 1);
  }
});

test("an unscoped progress checklist keeps the contract usable but a blocked branch never falls through", () => {
  const { RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION: schemaVersion } =
    load("src/lib/runtime/executionContract.ts");
  for (const status of ["pending", "blocked"]) {
    const f = fixture([{ id: "work", title: "Prepare modules", kind: "change", status }]);
    const changes = ["host.ts", "child.ts"].map(path => ({
      operation: "create", targets: [path], change: "Create " + path, expectedOutcome: "Export a function",
    }));
    f.tool("record_execution_contract", {}, { executionContractReceipt: { schemaVersion, revision: 1,
      contract: { summary: "Two independent changes", rootCauses: [], revisionReason: null, validations: [], changes },
    } });
    if (status === "blocked") {
      assert.equal(f.decide(2).kind, "request_model");
    } else {
      assert.equal(f.register(2).payload.arguments.access_mode, "write");
    }
  }
});

test("repeated search, replay and catalog discovery share a stall window until new project evidence", () => {
  const f = fixture();
  const { deriveRuntimeV2ProviderRecoveryPressure: pressure } = load("src/lib/runtime/providerRecoveryWindow.ts");
  const { runtimeV2NovelExecutionObservationSequences: novel } = load("src/lib/runtime/executionObservationProgress.ts");
  const search = (path, query) => f.tool("grep_search", { path, query }, {
    presentation: { toolName: "grep_search" }, modelContent: "src/view.ts:12 useWidget()",
    evidence: [{ kind: "source", target: path, version: "obs:same", id: "E"+f.state().nextSequence }],
  });
  search("src", "useWidget");
  read(f, "src/view.ts", "E11");
  const last = f.state().events.at(-1).sequence;
  search(".", "Widget");
  read(f, "src/view.ts", "E12", "replayed");
  const before = pressure(f.state()).occurrence;
  for (const query of ["edit file write replace", "different tools"]) {
    f.tool("tool_search", { query }, {
      modelContent: JSON.stringify({ query, newlyUnlocked: ["get_file_outline"] }),
      evidence: [{ kind: "tool", target: "tool_search", version: query, id: "E"+f.state().nextSequence }],
    });
  }
  const restored = runtime.replayRuntimeV2Events(structuredClone(f.state().events));
  assert.equal([...novel(restored)].at(-1), last);
  assert.equal(pressure(restored).occurrence, before + 2);
  read(f, "src/store.ts", "E20");
  assert.equal(pressure(f.state()), null);
});

test("explaining staged edits requires current evidence and an open change, once per run even across restore", () => {
  const { providerModeInstruction } = load("src/store/runtime/executionProviderInstruction.ts");
  const tasks = [{ id: "edit", kind: "change", title: "Resolve the issue", status: "pending" }];
  const f = fixture(tasks);
  const request = (capacity = 2, overrides = {}) => f.decide(capacity, { proactiveCollaboration: undefined, ...overrides });
  read(f, "src/core.rs", "E1");
  assert.equal(request().payload.explainImplementationScope, undefined);
  read(f, "src/main.rs", "E2");
  assert.equal(request(0).payload.explainImplementationScope, undefined);
  assert.equal(request(2, { subagentRequestMode: "serialized" }).payload.explainImplementationScope, undefined);
  const cmd = request();
  assert.equal(cmd.kind, "request_model");
  assert.equal(cmd.payload.explainImplementationScope, true);
  const guidance = overrides => providerModeInstruction({
    ...cmd, payload: { ...cmd.payload, allSubagentsSettled: true, schedulingExplained: true },
  }, "", { hasContractTool: true, hasMutation: true, workspaceChange: "pending", ...overrides });
  assert.match(guidance({}), /record_execution_contract/);
  assert.doesNotMatch(guidance({ hasContractTool: false }), /record_execution_contract/);
  assert.doesNotMatch(guidance({ investigationOnly: true }), /record_execution_contract/);
  f.schedule(cmd);
  f.apply({ type: "provider.responded", run, idempotencyKey: cmd.idempotencyKey,
    result: { visibleText: "", diagnostics: [], toolCalls: [{ id: "tasks", name: "update_tasks", arguments: { tasks } }] } });
  const update = request();
  f.schedule(update);
  f.apply({ type: "tool.completed", run, idempotencyKey: update.idempotencyKey, status: "succeeded", evidence: [] });
  read(f, "src/extra.rs", "E3");
  const restored = runtime.replayRuntimeV2Events(structuredClone(f.state().events));
  const [next] = runtime.decideNextCommands(restored, { subagentCapacity: 2, subagentPreference: "preferred", subagentRequestMode: "parallel" });
  assert.equal(next.kind, "request_model");
  assert.equal(next.payload.explainImplementationScope, undefined);
  for (const admission of [{ capabilityRestrictions: ["workspace_write"] }, { approvalRequiredCapabilities: ["workspace_write"] },
    { completionRequirement: { kind: "requested_operation", channel: "command", investigationOnly: true } }]) {
    const restricted = fixture(tasks, admission);
    read(restricted, "tools/scan.py", "E1");
    read(restricted, "tools/test.py", "E2");
    assert.equal(restricted.decide(2, { proactiveCollaboration: undefined }).payload.explainImplementationScope, undefined);
  }
});

test("startup repair: baseline diagnostics, actual prerequisites, parallel edits, automatic join and verified conclusion", async () => {
  const { resolveRuntimeV2ObjectiveAdmission } = load("src/store/runtime/submissionContext.ts");
  const { runtimeV2ExecuteTerminalDecision } = load("src/store/runtime/executionOutcome.ts");
  const { RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION: schemaVersion } = load("src/lib/runtime/executionContract.ts");
  const objective = "我现在使用pnpm dev启动后黑屏，请结合终端的情况修复这个问题";
  const admission = resolveRuntimeV2ObjectiveAdmission({ runtimeRunIntent: "execute",
    semanticIntent: { workType: "implement", requiredCapabilities: ["workspace_read", "workspace_write", "command"] } }, objective);
  assert.equal(admission.completionRequirement.kind, "workspace_change");
  const entries = ["index.html", "src/main.tsx", "src/App.tsx", "src-tauri/tauri.conf.json"].map(p => "apps/desktop/" + p);
  const tasks = [
    { id: "inspect", title: "排查前端入口与 Tauri 配置", kind: "inspect", status: "in_progress", targets: entries },
    { id: "repro", title: "复现 pnpm dev 并捕获终端输出", kind: "verify", status: "pending", depends_on: ["inspect"] },
    { id: "repair", title: "修复黑屏根因", kind: "change", status: "pending", depends_on: ["repro"] },
    { id: "test", title: "验证修复（typecheck + 启动）", kind: "verify", status: "pending", depends_on: ["repair"] },
  ];
  const f = fixture(undefined, { objective, completionRequirement: admission.completionRequirement,
    acceptanceCriteria: [objective], acceptanceCriterionIds: ["goal"], acceptanceEvidenceRequirements: [null] });
  const signal = new AbortController().signal;
  const terminal = () => runtimeV2ExecuteTerminalDecision({aggregate: f.state(), signal, language: "zh"});
  const progress = () => runtime.deriveRuntimeV2TurnTasks(f.state());
  const {telemetry, collect} = childLifecycle(f);
  const configs = ["package.json", "apps/desktop/package.json", "apps/desktop/vite.config.ts"];
  configs.forEach((target, i) => read(f, target, "E" + (i + 10)));
  assert.equal(f.decide(3).kind, "request_model", "navigation through configuration files does not warrant separate reviews");
  assert.equal(f.decide(3).payload.implementationScopeStage, "sources");
  assert.equal(terminal(), null);
  f.tool("update_tasks", { tasks });
  entries.forEach((target, i) => read(f, target, "E" + (i + 1)));
  const afterReviews = f.decide(3);
  assert.equal(afterReviews.kind, "request_model");
  assert.equal(f.state().subagents.length, 0);
  assert.equal(afterReviews.payload.explainImplementationScope, undefined,
    "do not spend the edit guidance while reproduction still blocks the change");
  const checks = ["pnpm run typecheck", "pnpm --filter @podcraft/desktop typecheck"];
  for (const command of checks) {
    const key = "base-" + f.state().nextSequence;
    f.schedule({ kind: "execute_validation", phase: f.state().phase, run, idempotencyKey: key,
      payload: { toolName: "run_command", arguments: { command } } });
    f.apply({ type: "validation.completed", run, idempotencyKey: key, passed: false,
      failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero",
      evidence: [{ id: "E"+f.state().nextSequence, kind: "validation", target: command, version: "failed" }],
      presentation: { toolName: "run_command", target: command, message: "exitCode: 2" } });
  }
  f.tool("run_command", { command: "lsof -nP -i :1420" }, {status:"failed", failureKind: "execution_failed",
    failureReasonCode: "command_exit_nonzero", modelContent: "exitCode: 1",
    verifiedUnchangedWorkspaceVersions: f.state().evidence.filter(e => e.kind === "source") });
  assert.equal(f.state().events.filter(e=>e.failureReasonCode === "command_exit_nonzero").length, 3);
  assert.deepEqual(progress().map(t => t.status), ["completed", "pending", "pending", "pending"]);
  assert.equal(progress()[3].dependencyState, "blocked");
  assert.equal(terminal(), null);
  const targets = ["main.tsx", "components/PreviewInspector.tsx", "useProjectStore.ts"].map(p=>"apps/desktop/src/"+p);
  targets.slice(1).forEach((target,i) => read(f, target, "E"+(40+i)));
  const changes = targets.map(path => ({ operation:"modify", targets:[path], change:"Correct "+path, expectedOutcome:"Startup succeeds" }));
  // Use a finite startup assertion. A running development server is not a
  // passing behavior check, even when both type checks have passed.
  const requiredChecks = [...checks, "pnpm run test:startup"];
  const validations = requiredChecks.map(command => ({ kind:"finite_command", command, expectedOutcome:"Passes" }));
  f.tool("record_execution_contract", {}, {executionContractReceipt: { schemaVersion, revision:1,
    contract: {summary: objective, rootCauses: [], revisionReason:null, changes, validations} }});
  assert.equal(f.decide(3).kind, "request_model", "the contract does not replace reproduction evidence");
  // Model supplies an explicit receipt binding once the actual operation is known.
  f.tool("run_command", {command:"pnpm dev"}, { evidence:[{id:"E60", kind:"tool", target:"pnpm dev", version:"observed"}],
    verifiedUnchangedWorkspaceVersions: f.state().evidence.filter(e=>e.kind==="source") });
  f.tool("update_tasks", {tasks: tasks.map(t => t.id === "repro" ? {...t, command:"pnpm dev"} : t)});
  assert.equal(progress()[1].status, "completed");
  for(const target of targets.slice(1)) {
    const cmd = f.register(3);
    assert.equal(cmd.payload.arguments.access_mode,"write");
    assert.equal(cmd.payload.arguments.required_paths,target);
  }
  const jobs = f.state().subagents.filter(job => job.accessMode === "write");
  assert.equal(jobs.length,2);
  assert.equal(jobs.every(job => job.taskKind === "implement"), true);
  jobs.forEach(job => telemetry(job, "request_opened"));
  assert.equal(f.decide(3).kind,"request_model");
  const mutation = target => ({ id:"E"+f.state().nextSequence, kind:"mutation", target,
    previousVersion:f.state().evidence.find(e=>e.kind==="source" && e.target===target).version,
    version:"sha256-"+load("src/lib/sha256.ts").sha256Hex("changed:"+target) });
  f.tool("replace_in_file",{path:targets[0], search_text:"old", replace_text:"new"},
    {effectKind:"workspace_change", evidence:[mutation(targets[0])]});
  assert.equal(terminal(), null);
  collect(jobs, mutation);
  assert.equal(f.state().events.filter(e => e.type === "subagent.handoff_delivered").length, jobs.length);
  assert.equal(progress()[2].status,"applied");
  assert.equal(terminal(),null);
  const phase = runtime.decideRuntimeV2ExecutePhaseTransition(f.state(), {isMutationToolName: n=>n==="replace_in_file"});
  assert.equal(phase?.to, "validating");
  f.apply({type:"phase.changed",run,phase:phase.to,reason:phase.reason});
  for (const check of requiredChecks) {
    assert.equal(terminal(), null);
    assert.notEqual(progress()[3].status, "completed", "final verification still lacks " + check);
    const cmd = f.decide(3);
    assert.equal(cmd.kind,"execute_validation");
    assert.equal(cmd.payload.arguments.command,check);
    f.schedule(cmd);
    const authority = cmd.payload.validationAuthority;
    f.apply({ type:"validation.completed",run,idempotencyKey:cmd.idempotencyKey,passed:true,
      evidence:[{id:"E"+f.state().nextSequence,kind:"validation",target:check,version:"passed"}],
      presentation:{toolName:"run_command",target:check},authority,
      ...runtime.deriveRuntimeV2ValidationBoundary(f.state(),authority.targetPaths) });
  }
  assert.equal(progress()[3].status, "completed");
  await verifyTerminal(f, terminal);
});


function childLifecycle(f) {
  const telemetry = (job, phase) => f.apply({ type: "subagent.telemetry", run,
    telemetry: { jobId: job.id, phase, at: f.state().updatedAt + 1 } });
  function collect(jobs, report) {
    const join = f.decide(3, { settledSubagentJobIds: jobs.map(j => j.id) });
    assert.equal(join.kind, "join_subagents");
    assert.equal(join.payload.automaticJoinReason, "child_settled");
    f.schedule(join);
    f.apply({ type: "command.completed", run, idempotencyKey: join.idempotencyKey, status: "succeeded" });
    for (const job of jobs) {
      telemetry(job, "first_token");
      telemetry(job, "closed");
      const evidence = job.allowedPaths.map((path, index) => ({
        ...report(path), id: runtime.runtimeV2ChildEvidenceId(job, index+1),
      }));
      const summary = evidence.map(e => "Checked " + e.target + " [" + e.id + "].").join("\n");
      f.apply({ type: "subagent.completed", run, jobId: job.id, status: "completed", summary, evidence,
        report: runtime.compileRuntimeV2SubagentTextReport({ summary, evidence }) });
      f.apply({ type: "subagent.handoff_delivered", run, jobId: job.id, contextEntryId: "child:" + job.id, evidenceIds: evidence.map(e => e.id) });
    }
  }
  return { telemetry, collect };
}

async function verifyTerminal(f, terminal) {
  const conclusion = f.decide(3);
  assert.equal(conclusion.payload.mode,"conclude");
  f.schedule(conclusion);
  f.apply({type:"provider.responded",run,idempotencyKey:conclusion.idempotencyKey,
    result:{visibleText:"Changes applied and all required checks passed.",toolCalls:[],diagnostics:[]}});
  const decision = terminal();
  assert.equal(decision?.resultKind,"success");
  assert.equal(f.decide(3,decision).kind,"finalize_turn");
  let checkpoint = runtime.createRuntimeV2Checkpoint({revision:f.state().nextSequence,aggregate:f.state(),updatedAt:f.state().updatedAt});
  const ports = {
    checkpoint: {async load(){return checkpoint;}, async append(input){
      const appended = runtime.appendRuntimeV2Checkpoint({...input,checkpoint});
      assert.equal(appended.disposition,"committed");
      checkpoint = appended.checkpoint;
      return appended;
    }},
    projection:{async publish(){}},clockId:{now:()=>1000,nextId:scope=>scope+"-"+checkpoint.revision},
  };
  await new runtime.RuntimeV2Controller(ports, checkpoint).driveOnce(decision);
  const reloaded = new runtime.RuntimeV2Controller(ports,runtime.normalizeRuntimeV2Checkpoint(structuredClone(checkpoint)));
  await reloaded.resumeTerminalProjection();
  for (const type of ["run.completed","turn.completed"]) assert.equal(checkpoint.events.filter(e=>e.type===type).length,1);
  assert.equal(checkpoint.events.filter(e=>e.type==="projection.published" && e.audience==="final").length,1);
}

function contractCall(objective, changes, commands) {
  const { RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION: schemaVersion, parseRuntimeV2ExecutionContractArguments } =
    load("src/lib/runtime/executionContract.ts");
  const args = {
    summary: objective, root_causes: ["Dependent consumers must match the changed public contract"],
    changes: changes.map(({ targets, title, operation }) => ({
      operation: operation ?? "modify", targets, change: title, expected_outcome: title,
    })),
    validations: commands.map(command => ({kind:"finite_command", command, expected_outcome:"Assertions pass"})),
  };
  return ["record_execution_contract", args, { executionContractReceipt: {
    schemaVersion, revision:1, contract:parseRuntimeV2ExecutionContractArguments(args),
  } }];
}

test("a ready implementation gets the last slot ahead of an earlier independent investigation", () => {
  const tasks = [
    { ...task("owner","core.rs"), status:"in_progress" },
    { id:"check",title:"Investigate an independent integration",kind:"inspect",targets:["other.rs"],status:"pending" },
    task("client","client.rs"),
  ];
  const f=fixture(tasks);
  read(f,"core.rs","E1");
  read(f,"client.rs","E2");
  f.tool(...contractCall("Fix clients", [tasks[0],tasks[2]], ["cargo test"]));
  const first=f.register(1);
  assert.equal(first.payload.arguments.access_mode,"write");
  assert.equal(first.payload.arguments.required_paths,"client.rs");
  assert.equal(f.decide(1).kind,"request_model");
  const second=f.register(2);
  assert.equal(second.payload.arguments.required_paths,"other.rs");
  assert.equal(second.payload.arguments.access_mode,"read");
  assert.equal(f.decide(3).kind,"request_model");
});

test("remove presets: discovery, unbound inspection, shared prerequisite, parallel UI + docs, verified handoff and one final projection", async () => {
  const objective="移除预设的这3个主题和相关的逻辑";
  const theme="packages/video-template/src/theme.ts", types="packages/shared-types/src/index.ts";
  const template="packages/video-template/src/index.tsx", panel="apps/desktop/src/components/PreviewInspector.tsx";
  const rules="AGENTS.md", spec="docs/开发技术规范.md";
  const tasks=[
    {id:"t1",kind:"inspect",title:"核对主题引用与验证入口",status:"in_progress"},
    {...task("t2",types,theme,template),title:"收窄 ThemeId 契约并删预设定义",depends_on:["t1"]},
    {...task("t3",panel),title:"移除 Inspector 主题预设区块",depends_on:["t2"]},
    {...task("t4",rules,spec),title:"回写 AGENTS 与技术规范契约",depends_on:["t2"]},
    {id:"t5",kind:"verify",title:"typecheck 与残留引用验证",status:"pending",depends_on:["t3","t4"]},
    {id:"t6",kind:"verify",title:"处置阻塞审查发现",status:"pending",depends_on:["t5"]},
  ];
  const f=fixture(undefined,{objective,acceptanceCriteria:[objective],acceptanceCriterionIds:["goal"],acceptanceEvidenceRequirements:[null]});
  const {runtimeV2ExecuteTerminalDecision}=load("src/store/runtime/executionOutcome.ts");
  const signal=new AbortController().signal;
  const terminal=()=>runtimeV2ExecuteTerminalDecision({aggregate:f.state(),signal,language:"zh"});
  const {telemetry,collect}=childLifecycle(f);
  const progress=()=>runtime.deriveRuntimeV2TurnTasks(f.state());
  const names=[theme,types,panel,template,"package.json",spec,rules,"docs/M5-推进计划.md",
    "scripts/verify-design-panel.mjs","packages/video-template/package.json"];
  const reads=paths=>paths.map(path=>sourceRead(path,"E"+(1+names.indexOf(path))));
  f.batch(3,...reads(names.slice(0,2)));
  const first=f.batch(3,...reads(names.slice(2,6)));
  assert.equal(first.payload.implementationScopeStage,"sources");
  const more=f.batch(3,...reads(names.slice(6,8)));
  assert.equal(more.payload.explainImplementationScope,undefined);
  f.batch(3,["update_tasks",{tasks}],...reads(names.slice(8)));
  assert.equal(f.state().subagents.length,0);
  assert.equal(progress()[0].status,"completed");
  assert.equal(progress()[2].dependencyState,"blocked");
  assert.deepEqual(runtime.optionalImplementationTargets(f.state()),[]);
  const checks=["pnpm run typecheck","pnpm run test"];
  const contract=f.batch(3,contractCall(objective,tasks.slice(1,4),checks));
  assert.equal(contract.payload.implementationScopeStage,"checklist");
  assert.equal(f.decide(3).kind,"request_model","writer must not bypass the shared types");
  const mutation=target=>({id:"M"+f.state().nextSequence+":"+names.indexOf(target),kind:"mutation",target,
    previousVersion:f.state().evidence.find(e=>e.kind==="source"&&e.target===target).version,
    version:"sha256-"+load("src/lib/sha256.ts").sha256Hex("changed:"+target)});
  const patch=path=>["replace_in_file",{path,search_text:"old",replace_text:"new"},
    {effectKind:"workspace_change",evidence:[mutation(path)]}];
  f.batch(3,...tasks[1].targets.map(patch));
  assert.equal(progress()[1].status,"applied");
  const writer=f.register(3);
  assert.equal(writer.payload.arguments.task_kind,"implement");
  assert.deepEqual(writer.payload.arguments.required_paths.split("\n").sort(),[rules,spec].sort());
  const [job]=f.state().subagents;
  telemetry(job,"request_opened");
  assert.equal(f.decide(3).payload.parentTask.id,"t3");
  f.batch(3,patch(panel));
  assert.equal(terminal(),null);
  collect([job],mutation);
  assert.equal(f.state().events.filter(e=>e.type==="subagent.handoff_delivered").length,1);
  assert.deepEqual(progress().slice(1,4).map(t=>t.status),["applied","applied","applied"]);
  assert.equal(nextAutomaticSubagent(runtime.replayRuntimeV2Events(f.state().events),3),undefined);
  const phase=runtime.decideRuntimeV2ExecutePhaseTransition(f.state(),{isMutationToolName:n=>n==="replace_in_file"});
  assert.equal(phase?.to,"validating");
  f.apply({type:"phase.changed",run,phase:phase.to,reason:phase.reason});
  for (const check of checks) {
    assert.equal(terminal(),null);
    const cmd=f.decide(3);
    assert.equal(cmd.kind,"execute_validation");
    assert.equal(cmd.payload.arguments.command,check);
    f.schedule(cmd);
    const authority=cmd.payload.validationAuthority;
    f.apply({type:"validation.completed",run,idempotencyKey:cmd.idempotencyKey,passed:true,authority,
      evidence:[{id:"V"+f.state().nextSequence,kind:"validation",target:check,version:"passed"}],
      presentation:{toolName:"run_command",target:check},...runtime.deriveRuntimeV2ValidationBoundary(f.state(),authority.targetPaths)});
  }
  await verifyTerminal(f,terminal);
});

test("B-2: automatic read-only explore skips absent new-file targets while keeping existing reads and writes eligible", async () => {
  const missingPath = "packages/video-template/src/compositions/MinimalDuo/PodcastStage.tsx";
  const f = fixture([
    { id: "t1", kind: "inspect", title: "Inspect references", targets: ["src/index.tsx"], status: "completed" },
    task("t2", "src/owner.ts"),
    { id: "t3", kind: "change", title: "实现 PodcastStage 组件", targets: [missingPath], status: "pending" },
  ]);
  // Ancestor directory evidence (e.g. from glob_search/list_dir) must NOT suppress absent-file probing.
  f.tool("list_dir", { path: "packages/video-template/src" }, {
    evidence: [{ id: "E-dir", kind: "source", target: "packages/video-template/src", version: "sha256-" + "0".repeat(64) }],
  });
  const command = f.decide(3);
  assert.equal(command.kind, "schedule_subagents");
  assert.equal(command.payload.arguments.access_mode, "read");
  assert.equal(command.payload.arguments.required_paths, missingPath);
  f.schedule(command);
  const logs = [];
  const probed = [];
  const scoped = createTsModuleLoader({
    "./sessionSourceCarryover": {
      defaultReadWorkspaceFileVersion: async () => null,
      probeWorkspaceFilePresence: async (target) => {
        probed.push(target);
        return "missing";
      },
    },
    "./executionAggregate": { aggregateForCurrentTurn: f.state, approvedPlanForCurrentTurn: () => null },
    "../../lib/modelLaneCoordinator": {
      ensureFreshModelLaneMemorySnapshot: async () => {},
      getModelLaneMemoryHeadroomHold: () => null,
      promoteModelLaneSubagentDependency: () => {},
    },
  });
  const { createRuntimeV2SchedulerPort } = scoped("src/store/runtime/executionSchedulerPort.ts");
  const scheduler = createRuntimeV2SchedulerPort({
    get: () => ({
      config: {
        activeProfile: "local",
        local: { provider: "omlx", model: "fixture", endpoint: "http://127.0.0.1:8000/v1" },
        preferSubagents: true,
        subagentParallelRequests: 3,
        subagentMaxActive: 3,
      },
    }),
    context: {
      runWorkspace: turn.workspaceKey,
      turnInputContextSignals: { subagentPreference: "preferred" },
    },
    live: { messages: [], childRuns: new Map(), childWriteScopes: new Map(), childTelemetry: new Map(), childAbortControllers: new Map() },
    now: () => 10_000,
    nextId: (scope) => `${scope}:1`,
    logStoreEvent: (name, payload) => logs.push({ name, payload }),
  });
  await assert.rejects(
    scheduler.prepareSchedule({ run, command, signal: new AbortController().signal }),
    /do not exist on disk yet/,
  );
  assert.deepEqual(probed, [missingPath]);
  assert.ok(logs.some((entry) => entry.name === "runtime_v2_subagent_schedule_rejected" && entry.payload.reason === "explore_targets_absent"));
  assert.equal(nextAutomaticSubagent(f.state(), 3), undefined, "skipped key must not be retried");
});

test("B-3: automatic direct review omits full user prompt duplicate and capsule deduplicates matching single criterion", () => {
  const longObjective = "用 Remotion 搭建一个播客视频模板，包含 PodcastStage、SubtitleLayer、LogoOverlay 三个组件。";
  const path = "packages/video-template/src/compositions/MinimalDuo/PodcastStage.tsx";
  const f = fixture(
    [
      { id: "t1", kind: "change", title: "实现 PodcastStage 组件", targets: [path], status: "in_progress" },
    ],
    {
      objective: longObjective,
      acceptanceCriteria: [longObjective],
      acceptanceCriterionIds: ["criterion-user-objective"],
      acceptanceEvidenceRequirements: [null],
    },
  );
  const version = "sha256-" + "1".repeat(64);
  f.tool("write_file", { path }, {
    effectKind: "workspace_change",
    evidence: [{ id: "M1", kind: "mutation", target: path, previousVersion: "deleted", version }],
  });
  f.tool("write_file", { path }, {
    effectKind: "workspace_change",
    evidence: [{ id: "M2", kind: "mutation", target: path, previousVersion: version, version: "sha256-" + "2".repeat(64) }],
  });
  f.apply({ type: "phase.changed", run, phase: "validating", reason: "Check edited source" });
  const { deriveProactiveCollaboration } = load("src/store/runtime/proactiveSubagents.ts");
  const decision = deriveProactiveCollaboration({
    state: f.state(),
    preference: "preferred",
    capacity: 3,
    requestMode: "parallel",
    baseline: null,
    workspace: turn.workspaceKey,
    language: "zh",
    now: 10_000,
  });
  const candidates = [decision?.candidate, ...(decision?.alternatives || [])].filter(Boolean);
  const candidate = candidates.find(item => item.taskKind === "review" && item.allowedPaths.includes(path));
  assert.ok(candidate, "expected direct_post_mutation_review candidate");
  assert.match(candidate.objective, /Task scope for .*PodcastStage\.tsx: 实现 PodcastStage 组件/);
  assert.equal(candidate.objective.includes(longObjective), false, "must not repeat full user objective in job.objective");

  const { buildRuntimeV2SubagentContextCapsule } = load("src/store/runtime/executionSubagentContext.ts");
  const { context } = buildRuntimeV2SubagentContextCapsule({
    aggregate: f.state(),
    job: {
      id: "child-b3",
      parentRunId: run.runId,
      run: { ...run, runId: `${run.runId}:child:child-b3`, parentRunId: run.runId },
      scopeKey: candidate.scopeKey,
      taskKind: "review",
      accessMode: "read",
      allowedPaths: [path],
      objective: candidate.objective,
      status: "queued",
      createdAt: 1,
    },
    messages: [],
    workspace: turn.workspaceKey,
  });
  const parsed = JSON.parse(context);
  assert.equal(parsed.userObjective, longObjective);
  assert.deepEqual(parsed.acceptanceCriteria, [{ id: "criterion-user-objective", sameAsUserObjective: true }]);
});

test("D-3b: scheduler skips optional automatic task cleanly when local memory headroom is constrained", async () => {
  const f = fixture([
    { id: "t1", kind: "inspect", title: "Inspect references", targets: ["src/index.tsx"], status: "completed" },
    task("t2", "src/owner.ts"),
    task("t3", "src/helper.ts"),
  ]);
  const command = f.decide(3);
  assert.equal(command.kind, "schedule_subagents");
  f.schedule(command);
  const logs = [];
  const scoped = createTsModuleLoader({
    "./executionAggregate": { aggregateForCurrentTurn: f.state, approvedPlanForCurrentTurn: () => null },
    "../../lib/modelLaneCoordinator": {
      ensureFreshModelLaneMemorySnapshot: async () => {},
      getModelLaneMemoryHeadroomHold: () => "memory_reserve",
      promoteModelLaneSubagentDependency: () => {},
    },
  });
  const { createRuntimeV2SchedulerPort } = scoped("src/store/runtime/executionSchedulerPort.ts");
  const scheduler = createRuntimeV2SchedulerPort({
    get: () => ({
      config: {
        activeProfile: "local",
        local: { provider: "omlx", model: "fixture", endpoint: "http://127.0.0.1:8000/v1" },
        preferSubagents: true,
        subagentParallelRequests: 3,
        subagentMaxActive: 3,
      },
    }),
    context: {
      runWorkspace: turn.workspaceKey,
      turnInputContextSignals: { subagentPreference: "preferred" },
    },
    live: { messages: [], childRuns: new Map(), childWriteScopes: new Map(), childTelemetry: new Map(), childAbortControllers: new Map() },
    now: () => 10_000,
    nextId: (scope) => `${scope}:1`,
    logStoreEvent: (name, payload) => logs.push({ name, payload }),
  });
  await assert.rejects(
    scheduler.prepareSchedule({ run, command, signal: new AbortController().signal }),
    /memory headroom is constrained/,
  );
  assert.ok(logs.some(entry => entry.name === "runtime_v2_subagent_schedule_rejected" && entry.payload.reason === "memory_pressure_constrained"));
});

test("D-3c: abortStaleAutomaticReviewsForMutations aborts only matching in-flight automatic read-only reviews", () => {
  const { abortStaleAutomaticReviewsForMutations } = load("src/store/runtime/executionToolPort.ts");
  const configAbort = new AbortController();
  const mainAbort = new AbortController();
  const manualAbort = new AbortController();
  const logs = [];
  const f = fixture([]);
  const state = {
    ...f.state(),
    subagents: [
      { id: "rev-config", parentRunId: run.runId, status: "running", taskKind: "review", accessMode: "read", proactiveKey: "pk-1", allowedPaths: ["src/config.ts"] },
      { id: "rev-main", parentRunId: run.runId, status: "running", taskKind: "review", accessMode: "read", proactiveKey: "pk-2", allowedPaths: ["src/Main.tsx"] },
      { id: "rev-manual", parentRunId: run.runId, status: "running", taskKind: "review", accessMode: "read", allowedPaths: ["src/config.ts"] },
    ],
  };
  const aborted = abortStaleAutomaticReviewsForMutations({
    input: {
      get: () => ({
        runtimeV2Checkpoints: {
          [turn.turnId]: runtime.createRuntimeV2Checkpoint({
            revision: state.nextSequence,
            aggregate: state,
            updatedAt: Date.now(),
          }),
        },
      }),
      context: { runWorkspace: turn.workspaceKey, turnId: turn.turnId, currentRunId: run.runId },
      live: {
        childAbortControllers: new Map([
          ["rev-config", configAbort],
          ["rev-main", mainAbort],
          ["rev-manual", manualAbort],
        ]),
      },
      logStoreEvent: (name, payload) => logs.push({ name, payload }),
    },
    parentRunId: run.runId,
    turnId: turn.turnId,
    mutatedPaths: ["src/config.ts"],
  });
  assert.deepEqual(aborted, ["rev-config"]);
  assert.equal(configAbort.signal.aborted, true);
  assert.equal(configAbort.signal.reason, "stale_review_target_mutated");
  assert.equal(mainAbort.signal.aborted, false);
  assert.equal(manualAbort.signal.aborted, false);
  assert.ok(logs.some(entry => entry.name === "runtime_v2_subagent_stale_review_aborted" && entry.payload.jobId === "rev-config"));
});
