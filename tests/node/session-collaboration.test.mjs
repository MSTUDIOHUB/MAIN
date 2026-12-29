import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const workspace = "/fixture";
const owner = { sessionKey: "/fixture:1", sessionEpoch: "owner", turnId: "main", runId: "a", attemptId: "a.1" };
const member = { sessionId: 2, sessionKey: "/fixture:2", sessionEpoch: "member", turnId: "sub", runId: "b", attemptId: "b.1" };
// Pre-migration sessions must remain readable and safe to delete.
const sim = [];
const load = createTsModuleLoader({
  "../lib/ipc": {}, "./useAppStore": {},
  "./debugLog": { appendDebugLog: (...data) => sim.push(data) },
});
const { collaborationGroups, findAssignment, memberState } = load("src/store/sessionCollaborationView.ts");
const { temporaryDraftCount } = load("src/store/sessionCollaborationExit.ts");
const { createProjectSessionMutationCoordinator } = load("src/lib/projectSessionMutationCoordinator.ts");
const { logCollaboration } = load("src/lib/sessionCollaborationLog.ts");

function fixture() {
  const batch = { id: "main", state: "active", assignments: [] };
  const assignment = { taskId: "bag", targets: ["Bag.cs"], attempt: 1, owner, phase: "running", member };
  batch.assignments.push(assignment);
  const link = { parent: owner, batchId: batch.id, taskId: "bag", targets: assignment.targets, position: 0, startedAt: 10, attempt: 1 };
  const child = { id: member.sessionId, planLifecycleEpoch: member.sessionEpoch, collaborationMember: link,
    managedDispatch: { turnId: member.turnId, operationId: "sub-1" }, recordingDisabled: true };
  const draft = { id: "edit_1", baseVersion: "v1", path: "Bag.cs", search: "before", content: "after" };
  const report = { run: member, message: "report", revision: 1, drafts: [draft] };
  const runtime = (run, turn) => ({
    planLifecycle: { sessionKey: run.sessionKey, sessionEpoch: run.sessionEpoch },
    currentTurnId: run.turnId, conversationTurns: [{ id: run.turnId, ...turn }],
    runtimeV2Checkpoints: { [run.turnId]: { aggregate: { run: { identity: run, status: "running" } } } },
    checkpoint: { tasks: [], strategy: "execute", objective: {}, turn: { workspaceKey: workspace }, events: [],
      run: { identity: run, status: "running" } },
    getCurrentSessionKey: () => run.sessionKey,
  });
  const parent = runtime(owner, { collaboration: batch });
  const worker = runtime(member, { sessionWorkReport: report });
  const records = [{ id: 1, planLifecycleEpoch: owner.sessionEpoch }, child];
  const shared = { currentWorkspace: workspace, sessionsByWorkspace: { [workspace]: records },
    runtimeBySessionKey: { [member.sessionKey]: worker, [owner.sessionKey]: parent } };
  Object.assign(parent, shared);
  Object.assign(worker, shared);
  return {parent, child, records, worker, batch, assignment, draft, link};
}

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
  const {batch, assignment, draft, link} = fixture();
  assignment.drafts = [draft];
  const key = "DO NOT LOG ME /fixture/private.cs";
  assignment.message = key;
  logCollaboration("preview", {batch,link,sessionId:2,drafts:1,reason:key,origin:"desktop",warning:true});
  const [level,source,fields] = sim.at(-1);
  assert.equal(source,"session.collaboration");
  assert.equal(level,"warn");
  assert.equal(fields.batchId,"main");
  assert.equal(fields.taskId,"bag");
  assert.equal(fields.member,2);
  assert.equal(fields.drafts,1);
  assert.doesNotMatch(JSON.stringify(fields),/DO NOT|fixture|\.cs|before|after/);
});
