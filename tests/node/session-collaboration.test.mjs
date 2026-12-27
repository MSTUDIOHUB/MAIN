import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const workspace = "/fixture";
const owner = { sessionKey: "/fixture:1", sessionEpoch: "owner", turnId: "main", runId: "a", attemptId: "a.1" };
const member = { sessionId: 2, sessionKey: "/fixture:2", sessionEpoch: "member", turnId: "sub", runId: "b", attemptId: "b.1" };
const task = (id, ...targets) => ({ id, title: id + " work", status: "pending", kind: "change", targets });
const bag = task("bag", "Bag.cs", "SaveData.cs");
const volume = task("volume", "Volume.cs", "savedata.cs");
const source = [bag, volume];
const sim = [];
const load = createTsModuleLoader({
  "../lib/ipc": {}, "./useAppStore": {},
  "../lib/debugLog": {}, "./debugLog": { appendDebugLog: (...data) => sim.push(data) },
  "./executionAggregate": { aggregateForCurrentTurn: ports => ports.get().checkpoint },
  "./executionCapabilityRestrictions": { runtimeV2CapabilityRestrictions: () => [], runtimeV2ApprovalRequiredCapabilities: () => [] },
  "./providerToolSurface": { runtimeV2ProviderToolCallIdentity: c => c.id },
  "./executionSubagentStaging": { probeSubagentDiskAvailability: async () => "absent" },
  "../lib/runtime-v2/checkpoint": { normalizeRuntimeV2Checkpoint: c => c },
  "../../lib/runtime-v2/checkpoint": { normalizeRuntimeV2Checkpoint: c => c },
  "../../lib/runtime-v2/turnTasks": { deriveRuntimeV2TurnTasks: c => c.tasks },
  "../../lib/runtime-v2/planExecution": { deriveRuntimeV2PlanExecutionCoverage: s => s.coverage },
  "../../lib/runtime-v2/guidance": { runtimeV2PendingGuidance: () => false },
  "../../lib/runtime-v2/validationReceipt": { runtimeV2DeliveredWorkspacePaths: c => c.delivered ?? [] },
  "../../lib/runtime-v2/completionRequirement": { isInvestigationOnlyExecute: a => a.readOnly },
});
const lib = load("src/lib/sessionCollaboration.ts");
const { planSessionAssignments: plan, scopeOverlaps, remainingChangeTask } = lib;
const { canCoordinate, memberToolAllowed, sessionCollaborationTools } = load("src/store/runtimeV2/sessionCollaborationTools.ts");
const { collaborationGroups, findAssignment, memberState } = load("src/store/sessionCollaborationView.ts");
const { coordinateSessions, observeAssignment, collaborationInstruction } = load("src/store/runtimeV2/sessionCoordinator.ts");
const { prepareSessionChange, bindSessionDraft, sessionWriteConflict } = load("src/store/runtimeV2/sessionWork.ts");
const { memberApproval } = load("src/store/sessionCollaborationApproval.ts");
const { temporaryDraftCount } = load("src/store/sessionCollaborationExit.ts");
const { createProjectSessionMutationCoordinator } = load("src/lib/projectSessionMutationCoordinator.ts");
const { logCollaboration } = load("src/lib/sessionCollaborationLog.ts");

function fixture() {
  const batch = lib.newSessionCollaboration("main", 10);
  const assignment = { ...plan(source, ["bag"], []).assignments[0], owner, phase: "running", member };
  batch.assignments.push(assignment);
  const link = { parent: owner, batchId: batch.id, taskId: "bag", targets: bag.targets, position: 0, startedAt: 10, attempt: 1 };
  const child = { id: member.sessionId, planLifecycleEpoch: member.sessionEpoch, collaborationMember: link,
    managedDispatch: { turnId: member.turnId, operationId: "sub-1" }, recordingDisabled: true };
  const draft = { id: "edit_1", baseVersion: "v1", path: "Bag.cs", search: "before", content: "after" };
  const report = { run: member, message: "report", revision: 1, drafts: [draft] };
  const runtime = (run, turn) => ({
    planLifecycle: { sessionKey: run.sessionKey, sessionEpoch: run.sessionEpoch },
    currentTurnId: run.turnId, conversationTurns: [{ id: run.turnId, ...turn }],
    runtimeV2Checkpoints: { [run.turnId]: { aggregate: { run: { identity: run, status: "running" } } } },
    checkpoint: { tasks: source, strategy: "execute", objective: {}, run: { identity: run, status: "running" } },
    getCurrentSessionKey: () => run.sessionKey,
  });
  const parent = runtime(owner, { collaboration: batch });
  const worker = runtime(member, { sessionWorkReport: report });
  const records = [{ id: 1, planLifecycleEpoch: owner.sessionEpoch }, child];
  const shared = { currentWorkspace: workspace, sessionsByWorkspace: { [workspace]: records },
    runtimeBySessionKey: { [member.sessionKey]: worker, [owner.sessionKey]: parent } };
  Object.assign(parent, shared);
  Object.assign(worker, shared);
  const ports = (state, run, id) => ({
    get: () => state,
    set: patch => Object.assign(state, patch(state)),
    context: { runScopeKey: workspace, runWorkspace: workspace, runSessionKey: run.sessionKey, runSessionEpoch: run.sessionEpoch,
      runSessionId: id, phaseLanguage: "zh", turnId: run.turnId },
    live: { latestProviderRequestSourceCoverage: [{ target: "/fixture/Bag.cs", version: "v1", windows: [{ content: "before" }] }] },
  });
  return { batch, assignment, link, worker, parent, child, report, draft, records,
    main: ports(parent, owner, 1), sub: ports(worker, member, 2) };
}

test("inspect, verify, command, completed, duplicate, synthetic and pathless changes cannot be delegated", () => {
  for (const edit of [{kind:"inspect"}, {kind:"verify"}, {kind:"compile"}, {status:"applied"}, {status:"canceled"},
    {status:"completed"}, {command:"build"}, {targets:[]}, {targets:["/abs"]}, {targets:["../invalid"]}, {targets:["*.cs"]}]) {
    assert.equal(plan([{ ...bag, ...edit }], ["bag"], []).ok, false);
  }
  assert.equal(plan(source, ["unknown"], []).ok, false);
  assert.equal(plan(source, ["bag", "bag"], []).ok, false);
  assert.equal(plan(source, [{task_id:"bag", targets:["Volume.cs"]}], []).ok, false);
  assert.equal(remainingChangeTask({...bag, status:"canceled"}), false);
  assert.equal(remainingChangeTask({...bag, status:"canceled", interrupted:true}), true);
  assert.equal(remainingChangeTask({...bag, kind:"inspect", interrupted:true}), false);
});

test("shared files stay with the coordinator and held scope cannot be double-booked", () => {
  const split = plan(source, ["bag", "volume"], []);
  assert.deepEqual(split.assignments.map(a => a.targets), [["Bag.cs"], ["Volume.cs"]]);
  assert.deepEqual(split.shared, ["SaveData.cs", "savedata.cs"]);
  assert.equal(scopeOverlaps("dir\\cafe\u0301", "DIR/café/sub.cs"), true);
  assert.equal(scopeOverlaps("src", "src2/File.cs"), false);
  const held = plan(source, ["bag"], []).assignments;
  assert.equal(plan(source, ["volume"], held).ok, false);
  assert.equal(plan(source, [{task_id:"volume",targets:["Volume.cs"]}], held).ok, true);
  assert.equal(plan(source, ["bag"], [], bag.targets).ok, false);
  assert.deepEqual(plan(source, ["bag"], [], ["Bag.cs"]).assignments[0].targets, ["SaveData.cs"]);
});

function assignmentOptions(ports) {
  const line = collaborationInstruction(ports).split("\n").find(s => s.startsWith("Checklist: "));
  return JSON.parse(line.slice("Checklist: ".length));
}

test("coordinator sees the same assignable unfinished tasks as dispatch, including the next in-progress task", () => {
  const { main, batch, parent } = fixture();
  batch.assignments = [];
  const schema = sessionCollaborationTools.find(t => t.function.name === "coordinate_sessions");
  assert.doesNotMatch(schema.function.parameters.properties.tasks.description, /pending change/i);
  const before = JSON.stringify(schema);
  for (const status of ["pending", "in_progress", "partial", "blocked", "failed", "needs_attention", "completed", "canceled", "applied", "no_change", "skipped"]) {
    parent.checkpoint.tasks = [
      { ...task("done", "first.ts"), status: "applied" },
      { ...task("next", "next.ts"), status }, task("unscoped"),
    ];
    const rows = assignmentOptions(main);
    const [done, next, unscoped] = rows;
    assert.equal(done.assignable_targets, undefined);
    assert.match(unscoped.unavailable, /update_tasks/);
    assert.equal(unscoped.assignable_targets, undefined);
    assert.equal(!!next.assignable_targets, plan(parent.checkpoint.tasks, ["next"], []).ok, status);
    if (next.assignable_targets) assert.deepEqual(next.assignable_targets, ["next.ts"]);
    assert.deepEqual(batch.assignments, [], "offering work never creates a member");
  }
  assert.equal(JSON.stringify(schema), before, "eligibility stays in the current instruction");
});

test("the offer omits delivered and held paths and preserves the explicit narrowing requirement", () => {
  const { main, parent, batch, assignment } = fixture();
  parent.checkpoint.tasks = [bag, { ...task("rest", "SaveData.cs", "done.cs", "prior.cs", "free.cs"), status: "partial" }];
  parent.checkpoint.delivered = ["done.cs"];
  batch.delivered = ["prior.cs"];
  const [owned, rest] = assignmentOptions(main);
  assert.ok(owned.unavailable);
  assert.deepEqual(rest.assignable_targets, ["free.cs"]);
  assert.equal(rest.specify_targets, true);
  const delivered = [...parent.checkpoint.delivered, ...batch.delivered];
  assert.equal(plan(parent.checkpoint.tasks, ["rest"], batch.assignments, delivered).ok, false);
  assert.equal(plan(parent.checkpoint.tasks, [{ task_id: "rest", targets: rest.assignable_targets }], batch.assignments, delivered).ok, true);
  assignment.phase = "failed";
  assignment.stoppedByUser = true;
  assert.ok(assignmentOptions(main)[0].unavailable);
  assignment.stoppedByUser = false;
  assignment.drafts = [{ id: "still-reviewing" }];
  assert.ok(assignmentOptions(main)[0].unavailable);
  assignment.drafts = [];
  assignment.applied = ["Bag.cs"];
  assert.deepEqual(assignmentOptions(main)[0].assignable_targets, ["SaveData.cs"]);
});

test("only a technical failure can be reassigned once outstanding drafts and completed targets are removed", () => {
  const failed = { ...fixture().assignment, phase:"failed", applied:["Bag.cs"] };
  assert.equal(plan(source, ["bag"], [{...failed, stoppedByUser:true}]).ok, false);
  assert.equal(plan(source, ["bag"], [{...failed, drafts:[{}]}]).ok, false);
  const replacement = plan(source, ["bag"], [failed]).assignments[0];
  assert.equal(replacement.attempt, 2);
  assert.deepEqual(replacement.targets, ["SaveData.cs"]);
  assert.equal(replacement.member, undefined);
});

test("the member has a source and draft surface only, the parent respects read-only and unapproved plans", () => {
  const {main, sub, parent} = fixture();
  assert.equal(canCoordinate(main), true);
  for (const tool of ["read_file", "prepare_session_change"]) assert.equal(memberToolAllowed(tool), true);
  for (const tool of ["spawn_subagent","coordinate_sessions","write_file","replace_in_file","run_command",
    "unity_apply","main_control","delete_file","send_session_message"]) assert.equal(memberToolAllowed(tool), false);
  assert.equal(canCoordinate(sub), false);
  parent.checkpoint.readOnly = true;
  assert.equal(canCoordinate(main), false);
  parent.checkpoint.readOnly = false;
  parent.checkpoint.objective.capabilityRestrictions = ["workspace_write"];
  assert.equal(canCoordinate(main), false);
  parent.checkpoint.objective = {};
  parent.checkpoint.strategy = "plan";
  assert.equal(canCoordinate(main), false);
});

test("draft creation validates read windows and exact assignment ownership again when saving", async () => {
  const {sub, worker, batch, assignment} = fixture();
  const args = { message: "ready", path:"Bag.cs", search_text:"before", content:"after" };
  const send = data => prepareSessionChange(sub, {run:member,idempotencyKey:"c"}, data, new AbortController().signal);
  assert.equal((await send({...args, path:"Volume.cs"})).ok, false);
  assert.equal((await send({...args, search_text:"not read"})).ok, false);
  assert.equal((await send(args)).ok, true);
  const old = worker.conversationTurns[0].sessionWorkReport;
  assert.equal(old.revision, 2);
  const delayed = send({message:"new",path:"SaveData.cs",content:"delayed"});
  batch.assignments[0] = {...assignment, attempt:2};
  assert.equal((await delayed).ok, false);
  assert.equal(worker.conversationTurns[0].sessionWorkReport, old);
  batch.assignments[0] = assignment;
  batch.state = "stopping";
  assert.equal((await send(args)).ok, false);
});

test("only exact terminal reports enter review and a parent cannot apply a stale base or write into active scope", () => {
  const {main, parent, worker, batch, assignment, child, draft} = fixture();
  assert.equal(sessionWriteConflict(main, ["/fixture/Bag.cs"]), assignment);
  assert.equal(sessionWriteConflict(main, ["/other/Bag.cs"]), undefined);
  const aggregate = worker.runtimeV2Checkpoints.sub.aggregate;
  aggregate.terminalOutcome = {resultKind:"success"};
  const valid = observeAssignment(parent, workspace, batch, assignment);
  assert.equal(valid.phase, "review");
  child.planLifecycleEpoch = "new-epoch";
  assert.equal(observeAssignment(parent, workspace, batch, assignment).phase, "failed");
  child.planLifecycleEpoch = member.sessionEpoch;
  aggregate.run.identity = {...member,attemptId:"later"};
  assert.equal(observeAssignment(parent, workspace, batch, assignment).phase, "failed");
  batch.assignments = [valid];
  const apply = {name:"coordinate_sessions",id:"call",arguments:{action:"apply",draft_id:draft.id}};
  const bound = new Map();
  main.live.latestProviderRequestSourceCoverage[0].version = "v2";
  assert.equal(bindSessionDraft(main, apply, bound), apply);
  assert.equal(bound.size, 0);
  main.live.latestProviderRequestSourceCoverage[0].version = "v1";
  assert.equal(bindSessionDraft(main, apply, bound).name, "replace_in_file");
  assert.equal(bound.get("call"), draft);
  batch.state = "stopped";
  assert.equal(bindSessionDraft(main, apply, new Map()), apply);
});

test("wait hands off the committed member answer before the Turn view settles, without treating prose as a draft", async () => {
  for (const published of [false, true]) {
    const {main, parent, worker, batch, assignment} = fixture();
    const answer = "The requested change needs the missing schema. " + "x".repeat(2100);
    const outcome = {resultKind:"success", finalProjectionId:"member-final"};
    const projection = {id:outcome.finalProjectionId, audience:"final", kind:"final", markdown:answer};
    const turn = worker.conversationTurns[0] = {id:member.turnId, status:"executing", summary:"Earlier progress"};
    const aggregate = worker.runtimeV2Checkpoints.sub.aggregate;
    aggregate.run.status = "completed";
    aggregate.terminalOutcome = outcome;
    aggregate.events = [{type:"run.completed", run:member, outcome, finalProjection:projection}];
    if (published) aggregate.events.push({type:"projection.published", run:member, audience:"final",
      projectionId:projection.id, projection});
    const send = action => coordinateSessions(main, {run:owner}, {action, task_id:assignment.taskId}, new AbortController().signal);
    const first = (await send("wait")).assignments[0];
    assert.equal(first.phase, "blocked");
    assert.equal(first.message, answer.slice(0, 2000));
    assert.equal(first.drafts, undefined);
    Object.assign(turn, {status:"done", runtimeOutcome:{...outcome, runId:member.runId},
      durableContext:{finalAssistantAnswer:answer}});
    assert.deepEqual((await send("status")).assignments[0], first);
    assert.equal(observeAssignment(parent, workspace, batch, assignment).message, first.message);
    assert.equal(lib.hasOutstandingSessionWork(parent.conversationTurns[0].collaboration), true);
    assert.equal((await send("take_over")).assignments[0].phase, "returned");
    assert.equal(lib.hasOutstandingSessionWork(parent.conversationTurns[0].collaboration), false);
  }
});

test("an outcome code alone cannot seal a successful handoff or reuse a different run's answer", () => {
  const {parent, worker, batch, assignment} = fixture();
  const turn = worker.conversationTurns[0] = {id:member.turnId, status:"executing",
    runtimeOutcome:{runId:"other", resultKind:"success"}, durableContext:{finalAssistantAnswer:"wrong run"}};
  worker.runtimeV2Checkpoints.sub.aggregate.terminalOutcome = {resultKind:"success"};
  const pending = observeAssignment(parent, workspace, batch, assignment);
  assert.equal(pending.phase, "running");
  Object.assign(turn, {status:"done", runtimeOutcome:{runId:member.runId, resultKind:"success"},
    durableContext:{finalAssistantAnswer:"confirmed answer"}});
  assert.equal(observeAssignment(parent, workspace, batch, pending).message, "confirmed answer");
});

test("capacity waits without duplicating or losing the seventh task, a canceled attempt is never redispatched", async () => {
  const {main, parent, batch} = fixture();
  const tasks = Array.from({length:7}, (_,i) => task("t" + i, i + ".cs"));
  batch.assignments = [];
  parent.checkpoint.tasks = tasks;
  const started = new Map();
  let busy = true;
  parent.launchWorkspaceSessionTask = async data => {
    const link = data.collaborationMember;
    if (busy && link.position === 6) return {ok:false,errorCode:"MAX_CONCURRENT_MANAGED_SESSIONS_REACHED"};
    const sessionId = 10 + link.position;
    const run = { sessionKey:workspace + ":" + sessionId, sessionEpoch:"e" + sessionId, sessionId,
      runId:"r" + sessionId, turnId:"m" + sessionId, attemptId:"a1" };
    assert.equal(started.has(data.operationId), false);
    assert.equal(data.mode, "analyze");
    assert.equal(link.parent, owner);
    started.set(data.operationId, run);
    parent.sessionsByWorkspace[workspace].push({ id:sessionId, planLifecycleEpoch:run.sessionEpoch,
      managedDispatch:{turnId:run.turnId}, collaborationMember:link });
    parent.runtimeBySessionKey[run.sessionKey] = {conversationTurns:[{id:run.turnId}],
      runtimeV2Checkpoints:{[run.turnId]:{aggregate:{run:{identity:run,status:"running"}}}}};
    return {ok:true,...run};
  };
  const send = args => coordinateSessions(main, {run:owner}, args, new AbortController().signal);
  const result = await send({action:"assign",tasks:tasks.map(t => ({task_id:t.id}))});
  assert.equal(started.size, 6);
  assert.equal(result.assignments.at(-1).phase,"queued");
  await send({action:"status"});
  assert.equal(started.size, 6);
  const first = parent.runtimeBySessionKey["/fixture:10"];
  first.runtimeV2Checkpoints.m10.aggregate.terminalOutcome = {resultKind:"canceled"};
  busy = false;
  const next = await send({action:"wait"});
  assert.equal(next.assignments[0].phase,"canceled");
  assert.equal(next.assignments.at(-1).phase,"running");
  assert.equal(started.size, 7);
  assert.equal((await send({action:"assign",tasks:[{task_id:"t0"}]})).ok, false);
});

test("member approval is valid only for a live request belonging to this owner and dispatch", () => {
  const {parent, worker, assignment, batch, child} = fixture();
  const request = {kind:"tool_permission",sessionKey:member.sessionKey,turnId:member.turnId,runId:member.runId,
    status:"pending",requestId:"permission1"};
  worker.activeActionRequest = request;
  const get = () => memberApproval(parent, assignment, batch.id);
  assert.equal(get(), request);
  worker.planLifecycle.sessionEpoch = "other";
  assert.equal(get(), undefined);
  worker.planLifecycle.sessionEpoch = member.sessionEpoch;
  child.managedDispatch.turnId = "other";
  assert.equal(get(), undefined);
  child.managedDispatch.turnId = member.turnId;
  worker.activeActionRequest = {...request,runId:"expired"};
  assert.equal(get(), undefined);
  worker.activeActionRequest = request;
  batch.state = "stopped";
  assert.equal(get(), undefined);
});

test("sidebar keeps the latest batch first and refuses to attach a deleted parent's children to its replacement", () => {
  const {batch, child, records, worker, assignment} = fixture();
  const other = { ...child, id:3, collaborationMember:{...child.collaborationMember,batchId:"later",startedAt:20} };
  const unrelated = { id:4, managedByParentSessionKey:owner.sessionKey };
  const data = collaborationGroups(workspace, [...records,other,unrelated]);
  assert.deepEqual(data.parents.map(r=>r.id), [1,4]);
  assert.deepEqual(data.groups.get(1).map(r=>r.id), [3,2]);
  assert.equal(findAssignment(child,batch),assignment);
  assert.equal(findAssignment(other,batch),undefined);
  assert.equal(memberState(child,assignment,worker,batch,true),"waiting");
  records[0].planLifecycleEpoch = "replacement";
  assert.equal(collaborationGroups(workspace,records).groups.size,0);
});

test("temporary exit reports each unwritten path once including drafts the parent has not observed", () => {
  const {parent, assignment, draft} = fixture();
  assert.equal(temporaryDraftCount(parent),1);
  assignment.drafts = [draft];
  assert.equal(temporaryDraftCount(parent),1);
  assignment.applied = ["Bag.cs"];
  assert.equal(temporaryDraftCount(parent),0);
  assignment.applied = [];
  assignment.phase = "applied";
  assert.equal(temporaryDraftCount(parent),0);
});

test("group deletion immediately fences all members, drains writes and releases every fence on CAS failure", async () => {
  const tx = createProjectSessionMutationCoordinator();
  const keys = ["project\0parent","project\0child"];
  let entered;
  let release;
  const granted = new Promise(resolve => {entered = resolve;});
  const wait = new Promise(resolve => {release = resolve;});
  const save = tx.save(keys[1], async () => {entered(); await wait;});
  await granted;
  let deleting = false;
  const deletion = tx.deleteGroup(keys, async () => {deleting = true; throw new Error("version changed");});
  assert.ok(keys.every(key => tx.isDeleteFenced(key)));
  await assert.rejects(tx.save(keys[0], async () => {}), /fenced/);
  assert.equal(deleting,false);
  release();
  await save;
  await assert.rejects(deletion,/version changed/);
  assert.ok(keys.every(key => !tx.isDeleteFenced(key)));
  await tx.save(keys[0],async()=>{});
  await tx.deleteGroup(keys,async()=>{});
  assert.ok(keys.every(key => tx.isDeleteFenced(key)));
});

test("collaboration diagnostics use stable keys, bounded error codes and counts without project content", () => {
  const {batch, assignment, draft} = fixture();
  assignment.drafts = [draft];
  const key = "DO NOT LOG ME /fixture/private.cs";
  assignment.message = key;
  logCollaboration("draft_prepared", {batch,assignment,reason:key,origin:"desktop",warning:true});
  const [level,source,fields] = sim.at(-1);
  assert.equal(source,"session.collaboration");
  assert.equal(level,"warn");
  assert.equal(fields.batchId,"main");
  assert.equal(fields.taskId,"bag");
  assert.equal(fields.member,2);
  assert.equal(fields.drafts,1);
  assert.doesNotMatch(JSON.stringify(fields),/DO NOT|fixture|\.cs|before|after/);
});
