import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader({ "../../lib/ipc": {}, "../../lib/toolExecutor": {} });
const runtime = load("src/lib/runtime-v2/index.ts");
const { deriveProactiveCollaboration } = load("src/store/runtimeV2/proactiveSubagents.ts");
const { runtimeV2ModelSelectedSubagentCandidate } = load("src/store/runtimeV2/executionSubagentCandidate.ts");
const { automaticSubagentWork, nextAutomaticSubagent } = load("src/lib/runtime-v2/automaticSubagents.ts");
const { inspectionBranches } = load("tests/fixtures/inspectionBranches.ts");
const { validateRuntimeV2TurnTasksSubmission } = load("src/lib/runtime-v2/turnTaskReceipt.ts");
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
  function tool(name, args, receipt={}) {
    const request = decide(0);
    assert.equal(request.kind,"request_model");
    schedule(request);
    apply({type:"provider.responded", run, idempotencyKey: request.idempotencyKey,
      result:{visibleText:"", diagnostics:[], toolCalls:[{id:"call-"+state.nextSequence,name,arguments:args}]}});
    const command = decide(0);
    assert.equal(command.kind, "execute_tool");
    schedule(command);
    apply({type:"tool.completed",run,idempotencyKey:command.idempotencyKey,status:"succeeded",evidence:[],...receipt});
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
  return {state:()=>state, decide, register, tool, apply, schedule};
}

test("the scheduler fills the available slots on the first checklist, leaves the parent work and never duplicates after replay",()=>{
  for(const capacity of [0,1,2,3,8]) {
    const tasks=["a","b","c","d"].map(id=>task(id,id+".ts"));
    const f=fixture(tasks);
    const expected=Math.min(tasks.length-1,capacity);
    for(let i=0;i<expected;i++)f.register(capacity);
    const next=f.decide(capacity);
    assert.equal(next.kind,"request_model");
    assert.equal(next.payload.modelDelegationAllowed,false);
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
  const { ensureVersionedReadFileResultForModel } = load("src/lib/readFileWindow.ts");
  const { sha256Hex } = load("src/lib/sha256.ts");
  const body = "export const value = true;";
  const version = "sha256-" + sha256Hex(body);
  f.tool("read_file", { path }, {
    modelContent: ensureVersionedReadFileResultForModel(path, body, version),
    evidence: [{ id, target: path, kind: "source", version }],
    ...(receiptOrigin ? { receiptOrigin } : {}),
  });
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
  const { providerModeInstruction } = load("src/store/runtimeV2/executionProviderInstruction.ts");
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
    load("src/lib/runtime-v2/executionContract.ts");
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
  const {reviewDispatchFailure, verifyAutomaticReviewResult} = scoped("src/store/runtimeV2/executionAutomaticReview.ts");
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

test("without a checklist, exact source evidence can support bounded independent reviews", () => {
  const f = fixture();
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
  const { subagentDispatchCapacity } = load("src/lib/runtime-v2/automaticSubagents.ts");
  const { RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION: schemaVersion } =
    load("src/lib/runtime-v2/executionContract.ts");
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
    load("src/lib/runtime-v2/executionContract.ts");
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
  const { deriveRuntimeV2ProviderRecoveryPressure: pressure } = load("src/lib/runtime-v2/providerRecoveryWindow.ts");
  const { runtimeV2NovelExecutionObservationSequences: novel } = load("src/lib/runtime-v2/executionObservationProgress.ts");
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
  const { providerModeInstruction } = load("src/store/runtimeV2/executionProviderInstruction.ts");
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
  const { resolveRuntimeV2ObjectiveAdmission } = load("src/store/runtimeV2/submissionContext.ts");
  const { runtimeV2ExecuteTerminalDecision } = load("src/store/runtimeV2/executionOutcome.ts");
  const { RUNTIME_V2_EXECUTION_CONTRACT_RECEIPT_SCHEMA_VERSION: schemaVersion } = load("src/lib/runtime-v2/executionContract.ts");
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
      const evidence = [{ ...report(job.allowedPaths[0]), id: runtime.runtimeV2ChildEvidenceId(job, 1) }];
      const summary = "Checked " + job.allowedPaths[0] + " [" + evidence[0].id + "].";
      f.apply({ type: "subagent.completed", run, jobId: job.id, status: "completed", summary, evidence,
        report: runtime.compileRuntimeV2SubagentTextReport({ summary, evidence }) });
      f.apply({ type: "subagent.handoff_delivered", run, jobId: job.id, contextEntryId: "child:" + job.id, evidenceIds: [evidence[0].id] });
    }
  }
  const configs = ["package.json", "apps/desktop/package.json", "apps/desktop/vite.config.ts"];
  configs.forEach((target, i) => read(f, target, "E" + (i + 10)));
  for (const target of configs.slice(1)) {
    const cmd = f.register(3);
    assert.equal(cmd.payload.arguments.required_paths, target);
    assert.ok(cmd.payload.automaticReviewKey);
  }
  const reviews = f.state().subagents;
  assert.deepEqual(reviews.map(job => job.accessMode), ["read", "read"]);
  reviews.forEach(job => telemetry(job, "request_opened"));
  collect(reviews, target => f.state().evidence.find(item => item.target === target));
  assert.equal(terminal(), null);
  f.tool("update_tasks", { tasks });
  entries.forEach((target, i) => read(f, target, "E" + (i + 1)));
  const afterReviews = f.decide(3);
  assert.equal(afterReviews.kind, "request_model");
  assert.equal(afterReviews.payload.allSubagentsSettled, true);
  assert.equal(afterReviews.payload.explainImplementationScope, true);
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
  assert.equal(f.state().events.filter(e => e.type === "subagent.handoff_delivered").length, reviews.length + jobs.length);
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
});
