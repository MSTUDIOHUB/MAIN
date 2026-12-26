import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { projectSubagentRuns } = load("src/lib/subagents.ts");
const { reconcileRuntimeV2SubagentEvents } = load("src/store/runtimeV2/subagentProjection.ts");

const parent = { sessionKey: "thread", sessionEpoch: "epoch", turnId: "turn", runId: "parent", parentRunId: null, attemptId: "1" };
const job = {
  id: "child", run: { ...parent, runId: "reader", parentRunId: "parent" }, parentRunId: "parent",
  scopeKey: "inspect", objective: "Review source", allowedPaths: ["src", "README", "unused.ts"],
  taskKind: "review", proactiveKey: "optional", sourceToolCallId: "spawn",
  requestedAt: 1, status: "completed", closedAt: 4,
};
const statement = "完整发现".repeat(2000) + "END_OF_OBSERVATION";
const report = {
  schemaVersion: "runtime-v2-subagent-report.v1", summary: "Two findings", unresolved: [],
  findings: [
    { statement: "Inherited only", evidenceIds: ["parent-only"] },
    { statement, severity: "blocking", evidenceIds: ["one", "two", "one-again", "parent-only"] },
    { statement: "Second finding", evidenceIds: ["one"] },
  ],
};
const evidence = [
  { id: "one", kind: "subagent", target: "src/owner.ts", version: "sha256-1" },
  { id: "two", kind: "source", target: "README", version: "sha256-2" },
  { id: "one-again", kind: "subagent", target: "./src\\owner.ts", version: "sha256-3" },
  { id: "other", kind: "subagent", target: "src/other file.ts", version: "sha256-4" },
  { id: "staged", kind: "subagent", target: "src/edit.ts", version: "staged:version" },
  ...["src", "src/../outside.js", "outside.js", "npm run test src/test.ts", '{"path":"src/file.ts"}']
    .map((target, i) => ({ id: "ignored" + i, kind: "subagent", target, version: "sha256-ignored" })),
];
const ids = ["one", "two", "one-again"];

function fixture({ legacy = false, delivered = true } = {}) {
  const events = [
    { type: "subagents.scheduled", jobs: [{ ...job, status: "queued" }] },
    { type: "subagent.completed", status: "completed", report, summary: report.summary, evidence,
      inheritedEvidence: [{ id: "parent-only", kind: "source", target: "src/inherited.ts", version: "sha256-parent" }] },
    ...(delivered ? [
      { type: "subagent.handoff_delivered", contextEntryId: "child:child", evidenceIds: ids, ...(legacy ? {} : { citationPrefix: "A" }) },
      { type: "subagent.handoff_applied", evidenceIds: ["one"], sourceEventId: "parent-action", ...(legacy ? {} : { findingRefs: ["A.F3"] }) },
    ] : []),
  ].map((event, index) => ({ ...event, eventId: "e" + index, jobId: job.id, run: parent, at: index + 2 }));
  const aggregate = { run: { identity: parent }, events, subagents: [job] };
  const runtimeEvents = reconcileRuntimeV2SubagentEvents([], aggregate, {}, "en");
  const checkpoint = { owner: { sessionKey: "thread", sessionEpoch: "epoch", turnId: "turn" }, aggregate, events };
  return { runtimeEvents, checkpoint };
}

test("panel records preserve the scheduled task and access independently of the role name", () => {
  const scheduled = { ...job, status: "queued", role: "Helper", accessMode: "read" };
  const aggregate = { run: { identity: parent }, subagents: [scheduled],
    events: [{ type: "subagents.scheduled", run: parent, jobs: [scheduled] }] };
  const [record] = projectSubagentRuns(reconcileRuntimeV2SubagentEvents([], aggregate, {}, "en"));
  assert.equal(record.role, "Helper");
  assert.equal(record.taskKind, "review");
  assert.equal(record.accessMode, "read");
});

test("the panel derives complete delivered findings without persisting another report or promoting shared citations", () => {
  const { runtimeEvents, checkpoint } = fixture();
  const [record] = projectSubagentRuns(runtimeEvents, { turn: checkpoint });
  assert.deepEqual(record.findings, [
    { ref: "A.F2", statement, severity: "blocking", paths: ["src/owner.ts", "README"] },
    { ref: "A.F3", statement: "Second finding", paths: ["src/owner.ts"] },
  ]);
  assert.deepEqual(record.readPaths, ["src/owner.ts", "README", "src/other file.ts"]);
  assert.deepEqual(record.adoptedFindingRefs, ["A.F3"]);
  assert.equal(record.adoptedFindingCount, 1);
  assert.equal(record.deliveredCount, 1);
  assert.equal(record.status, "completed");
  assert.ok(!JSON.stringify(runtimeEvents).includes("END_OF_OBSERVATION"));
});

test("a legacy report is readable without assigning new numbers or inferring adoption from evidence IDs", () => {
  const { runtimeEvents, checkpoint } = fixture({ legacy: true });
  const [record] = projectSubagentRuns(runtimeEvents, { turn: checkpoint });
  assert.deepEqual(record.findings.map(item => item.statement), [statement, "Second finding"]);
  assert.ok(record.findings.every(item => !item.ref));
  assert.deepEqual(record.adoptedFindingRefs, []);
  assert.equal(record.adoptedCount, 1);
  assert.equal(record.adoptedFindingCount, 0);
});

test("only a matching job and parent checkpoint can contribute delivered report data", () => {
  const { runtimeEvents, checkpoint } = fixture();
  const alien = { ...job, run: { ...job.run, runId: "another-child" } };
  const wrongRun = { ...checkpoint, aggregate: { ...checkpoint.aggregate, subagents: [alien] },
    events: checkpoint.events.map(event => event.jobs ? { ...event, jobs: [alien] } : event) };
  for (const other of [undefined, { aggregate: checkpoint.aggregate }, wrongRun,
    { ...checkpoint, owner: { ...checkpoint.owner, sessionKey: "other" } },
    { ...checkpoint, owner: { ...checkpoint.owner, sessionEpoch: "other-epoch" } }]) {
    const [record] = projectSubagentRuns(runtimeEvents, other ? { turn: other } : undefined);
    assert.deepEqual(record.findings, []);
    assert.deepEqual(record.readPaths, []);
    assert.deepEqual(record.adoptedFindingRefs, ["A.F3"], "existing projection receipts remain available");
    assert.equal(record.status, "completed");
  }
  const pending = fixture({ delivered: false });
  const [returned] = projectSubagentRuns(pending.runtimeEvents, { turn: pending.checkpoint });
  assert.deepEqual(returned.findings, []);
  assert.deepEqual(returned.adoptedFindingRefs, []);
});


test("the adopted filter uses distinct receipt references within this run and ignores text or patch fields", () => {
  const { runtimeEvents, checkpoint } = fixture();
  const receipt = runtimeEvents.find(event => event.type === "subagent.handoff_applied");
  const [record] = projectSubagentRuns([
    ...runtimeEvents.map(event => event.type === "subagent.updated" ? {
      ...event, patch: { ...event.patch, summary: "Parent adopted A.F1", adoptedFindingRefs: ["A.F1"] },
    } : event),
    { ...receipt, receiptId: "next", sourceEventId: "follow-up", findingRefs: ["A.F3", "A.F2"] },
    { ...receipt, receiptId: "foreign", runId: "foreign", findingRefs: ["A.F4"] },
    { ...receipt, receiptId: "empty", evidenceIds: [], findingRefs: ["A.F5"] },
  ], { turn: checkpoint });
  assert.deepEqual(record.adoptedFindingRefs, ["A.F3", "A.F2"]);
  assert.equal(record.adoptedFindingCount, 2);
});
