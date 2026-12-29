import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const turn = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", clientSubmissionId: "request" };
const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId, runId: "run", parentRunId: null, attemptId: "a" };
const file = "src/menu.ts";
const source = { id: "E2", kind: "source", version: "sha256-" + "a".repeat(64), target: file };
const other = { ...source, id: "E3", target: "src/outside.ts" };
const key = "b".repeat(64);
const scopeKey = "proactive-v2:review:" + "c".repeat(64);

test("a scheduler review delivers scoped parent-only advice without creating evidence or a blocking finding, also on replay", async () => {
  let state = null;
  const load = createTsModuleLoader({
    "./executionAggregate": { aggregateForCurrentTurn: () => state },
    "./sessionSourceCarryover": { defaultReadWorkspaceFileVersion: async path => path === file ? source.version : null },
    "../../lib/ipc": {}, "../../lib/toolExecutor": {},
  });
  const kernel = load("src/lib/runtime-v2/index.ts");
  const { createRuntimeV2SchedulerPort } = load("src/store/runtimeV2/executionSchedulerPort.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
  const { runtimeV2ChildHistoryRestorer } = load("src/store/runtimeV2/executionSubagentHandoff.ts");
  const apply = draft => {
    const sequence = state?.nextSequence ?? 0;
    state = kernel.transition(state, { sequence, at: sequence + 1, eventId: "e" + sequence,
      schemaVersion: kernel.RUNTIME_V2_EVENT_SCHEMA_VERSION, ...draft });
    assert.equal(state.events.at(-1)?.sequence, sequence, draft.type);
  };
  const schedule = (kind, idempotencyKey, payload) => {
    const command = { kind, run, phase: "observing", payload, idempotencyKey };
    apply({ type: "command.scheduled", run, command });
    return command;
  };
  apply({ type: "turn.admitted", turn, strategy: "analyze", objective: "Review menu", constraints: [], acceptanceCriteria: [] });
  apply({ type: "run.started", run, phase: "observing" });
  for (const item of [source, other]) {
    const read = schedule("execute_tool", item.id, { toolName: "read_file", toolCallId: "read-" + item.id, arguments: { path: item.target } });
    apply({ type: "tool.completed", run, idempotencyKey: read.idempotencyKey, status: "succeeded", evidence: [item] });
  }
  const command = schedule("schedule_subagents", "check", { automaticReviewKey: scopeKey, proactiveKey: key,
    reviewVersions: [{ path: file, version: source.version }] });
  const { jobs } = kernel.scheduleRuntimeV2Subagents({ parentRun: run, maxActiveJobs: 1, nextId: () => "review",
    candidates: [{ scopeKey, taskKind: "review", accessMode: "read", proactiveKey: key, objective: "Check menu", allowedPaths: [file] }],
    requestedAt: state.updatedAt });
  const [job] = jobs;
  apply({ type: "subagents.scheduled", run, jobs, maxActiveSubagents: 1 });
  apply({ type: "command.completed", run, idempotencyKey: command.idempotencyKey, status: "succeeded" });
  apply({ type: "subagent.telemetry", run, telemetry: { jobId: job.id, phase: "request_opened", at: state.updatedAt + 1 } });
  const result = (receipt, summary) => ({
    job, status: "completed", summary, evidence: [], inheritedEvidence: [receipt],
    report: kernel.compileRuntimeV2SubagentTextReport({ summary, evidence: [], inheritedEvidence: [receipt] }),
  });
  const valid = result(source, "[BLOCKING] Menu may open twice [parent:E2].");
  const advice = (patch = {}, aggregate = state, owner = job) =>
    kernel.runtimeV2InheritedSubagentAdvice(aggregate, owner, { ...valid, ...patch });
  assert.deepEqual(advice(), [{ index: 0, statement: "[ADVISORY] Menu may open twice [parent:E2].", evidenceIds: ["E2"] }]);
  assert.deepEqual(advice(result(other, "Out of scope [parent:E3].")), []);
  assert.deepEqual(advice({ inheritedEvidence: [] }), []);
  assert.deepEqual(advice({ inheritedEvidence: [{ ...source, version: other.id }] }), []);
  assert.deepEqual(advice({ run: { ...run, attemptId: "other" } }), []);
  assert.deepEqual(advice({}, state, { ...job, allowedPaths: [other.target] }), []);
  assert.deepEqual(advice({}, { ...state, evidence: [] }), []);
  assert.deepEqual(advice({ report: { ...valid.report, findings: [{ statement: "Not cited.", evidenceIds: [source.id] }] } }), []);
  assert.deepEqual(advice({ evidence: [source] }), []);
  const live = createRuntimeV2LiveExecutionState();
  live.childRuns.set(job.id, Promise.resolve(valid));
  const scheduler = createRuntimeV2SchedulerPort({ live, now: Date.now, logStoreEvent() {},
    context: { runWorkspace: turn.workspaceKey, readOnlyStrategy: "analyze" } });
  const join = schedule("join_subagents", "join", { jobIds: [job.id], automaticJoinReason: "child_settled" });
  const events = await kernel.executeRuntimeV2SchedulerLifecycle({ command: join, scheduler, signal: new AbortController().signal,
    getScheduledSubagents: () => state.subagents, commitPrepared: async event => apply(event) });
  events.forEach(apply);
  const handoff = state.events.find(e => e.type === "subagent.handoff_delivered");
  assert.deepEqual(handoff.evidenceIds, []);
  assert.equal(handoff.citationPrefix, undefined);
  assert.deepEqual(state.evidence, [source, other]);
  assert.equal(kernel.deriveRuntimeV2ReviewDispositionLedger(state).pendingBlockingCount, 0);
  const anchor = live.messages.find(m => m.content.includes("Menu may open twice"));
  assert.match(anchor.content, /Advisory only.*existing parent evidence/);
  assert.match(anchor.content, /\[parent:E2\]/);
  assert.doesNotMatch(anchor.content, /BLOCKING|finding_id=|\[A1\]/);
  const saved = kernel.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
  state = kernel.normalizeRuntimeV2Checkpoint(JSON.parse(JSON.stringify(saved)), turn).aggregate;
  const resumed = createRuntimeV2LiveExecutionState();
  state.events.forEach(runtimeV2ChildHistoryRestorer(resumed, state));
  assert.deepEqual(resumed.messages, [anchor]);
});
