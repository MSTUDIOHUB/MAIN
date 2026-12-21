import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

for (const failureAt of ["before", "after"]) {
  test(`an I/O error ${failureAt} writing B keeps only A's confirmed receipt through checkpoint replay`,
    t => checkWriterFailure(t, failureAt));
}

async function checkWriterFailure(t, failureAt) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "main-writer-join-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const writes = [];
  const load = createTsModuleLoader({
    "../../lib/ipc": {
      async getFileMetadata(target) {
        if (!fs.existsSync(path.join(workspace, target))) throw new Error("FILE_METADATA_NOT_FOUND: missing");
        return { path: target };
      },
      checkSourceSyntax: async () => ({ ok: true, diagnostics: [] }),
      findSymbolReferences: async () => ({ references: [] }),
    },
    "../../lib/toolExecutor": {
      async executeTool(name, args) {
        const file = path.join(workspace, args.path);
        if (name === "read_file") return fs.readFileSync(file, "utf8");
        assert.equal(name, "write_file");
        writes.push(args.path);
        if (args.path !== "b.js" || failureAt === "after") fs.writeFileSync(file, args.content, { flag: "wx" });
        if (args.path === "b.js") throw new Error("EIO: private device details");
        return JSON.stringify({ success: true });
      },
    },
  });
  const kernel = load("src/lib/runtime-v2/index.ts");
  const { recordAdmittedRuntimeV2Contract } = load("src/store/runtimeV2/executionContract.ts");
  const { createRuntimeV2SchedulerPort } = load("src/store/runtimeV2/executionSchedulerPort.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
  const turn = { workspaceKey: workspace, sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", clientSubmissionId: "submission" };
  const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId, runId: "run", parentRunId: null, attemptId: "attempt" };
  let state = null;
  const apply = draft => {
    const sequence = state?.nextSequence ?? 0;
    state = kernel.transition(state, { schemaVersion: kernel.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence, eventId: `event-${sequence}`, at: sequence + 1, ...draft });
  };
  const checkpoint = () => kernel.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
  const changes = ["a.js", "b.js"].map(target => ({
    operation: "create", targets: [target], change: `Create ${target}`, expectedOutcome: `${target} exports a value`,
  }));
  const args = { summary: "Create two modules", changes,
    validations: [{ kind: "finite_command", command: "npm test", expectedOutcome: "Both modules pass" }] };
  apply({ type: "turn.admitted", turn, strategy: "execute", objective: args.summary, constraints: [], acceptanceCriteria: [] });
  apply({ type: "run.started", run, phase: "acting" });
  apply({ type: "command.scheduled", run, command: { kind: "execute_tool", run, phase: "acting", idempotencyKey: "contract",
    payload: { toolName: "record_execution_contract", arguments: args } } });
  apply({ type: "tool.completed", run, idempotencyKey: "contract", status: "succeeded", evidence: [],
    executionContractReceipt: recordAdmittedRuntimeV2Contract(state, args).receipt });
  let serial = 0;
  const { jobs } = kernel.scheduleRuntimeV2Subagents({
    parentRun: run, maxActiveJobs: 2, requestedAt: state.updatedAt, nextId: () => `child-${++serial}`,
    candidates: changes.map(change => ({ scopeKey: change.targets[0], taskKind: "implement", accessMode: "write",
      objective: change.change, implementationOperation: "create", implementationPlan: change.change,
      successCriteria: change.expectedOutcome, allowedPaths: change.targets })),
  });
  assert.equal(jobs.length, 2);
  apply({ type: "subagents.scheduled", run, maxActiveSubagents: 2, jobs });
  const live = createRuntimeV2LiveExecutionState();
  for (const job of jobs) {
    const [target] = job.allowedPaths;
    const evidenceId = `stage-${job.id}`;
    const evidence = [{ id: evidenceId, kind: "subagent", target, version: "staged:pending" }];
    const summary = `Staged ${target} [${evidenceId}].`;
    live.childWriteScopes.set(job.id, job.allowedPaths);
    live.childRuns.set(job.id, Promise.resolve({ job, status: "completed", evidence, inheritedEvidence: [], summary,
      report: kernel.compileRuntimeV2SubagentTextReport({ summary, evidence }),
      stagedMutations: [{ schemaVersion: "runtime-v2-staged-child-mutation.v1", id: job.id, evidenceId,
        targets: [target], baseVersions: { [target]: null }, toolName: "write_file",
        arguments: { path: target, content: "export default 1;\n" } }] }));
  }
  const scheduler = createRuntimeV2SchedulerPort({
    live, context: { turnId: turn.turnId, runWorkspace: workspace, runSessionKey: turn.sessionKey, phaseLanguage: "zh" },
    get: () => ({ config: {}, currentTurnExecutionConsent: { turnId: turn.turnId, granted: true },
      runtimeV2Checkpoints: { [turn.turnId]: checkpoint() } }),
    now: Date.now, logStoreEvent() {},
  });
  const command = { idempotencyKey: "join", run, kind: "join_subagents", phase: "acting",
    payload: { jobIds: jobs.map(job => job.id), toolCallId: "wait" } };
  apply({ type: "command.scheduled", run, command });
  const events = await kernel.executeRuntimeV2SchedulerLifecycle({ command, scheduler, signal: new AbortController().signal,
    getScheduledSubagents: () => state.subagents, commitPrepared: async draft => apply(draft) });
  events.forEach(apply);
  const replay = kernel.normalizeRuntimeV2Checkpoint(JSON.parse(JSON.stringify(checkpoint())), { turnId: turn.turnId }).aggregate;
  assert.deepEqual(writes, ["a.js", "b.js"]);
  assert.equal(fs.readFileSync(path.join(workspace, "a.js"), "utf8"), "export default 1;\n");
  assert.equal(fs.existsSync(path.join(workspace, "b.js")), failureAt === "after");
  assert.deepEqual(replay.subagents.map(job => job.status), ["completed", "failed"]);
  assert.deepEqual(kernel.runtimeV2WorkspaceChangeReceipts(replay).map(event => event.jobId), [jobs[0].id]);
  assert.deepEqual(replay.evidence.map(item => [item.kind, item.target]), [["mutation", "a.js"]]);
  assert.equal(replay.subagents[1].report, null);
  assert.match(replay.subagents[1].summary, /复核|核对/);
  assert.doesNotMatch(JSON.stringify([events, live.messages]), /private device details|工作区未因该事务改变/);
  const { runtimeV2ChildHistoryRestorer } = load("src/store/runtimeV2/executionSubagentHandoff.ts");
  const restored = createRuntimeV2LiveExecutionState();
  replay.events.forEach(runtimeV2ChildHistoryRestorer(restored, replay));
  for (const history of [live, restored]) {
    const anchors = history.messages.filter(m => m.role === "system").map(m => m.content).join("\n");
    assert.match(anchors, /Parent verified the workspace change at join.*a\.js/);
    assert.match(anchors, /Child report before join/);
    assert.doesNotMatch(anchors, /Parent verified the workspace change at join.*b\.js/);
  }
  assert.equal(live.childWriteScopes.size, 0);
  assert.equal(live.childRuns.size, 0);
}
