import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const defaultLoad = createTsModuleLoader();
const defaultKernel = defaultLoad("src/lib/runtime/index.ts");
const { providerModeInstruction } = defaultLoad(
  "src/store/runtime/executionProviderInstruction.ts",
);

function makeOwners(workspace = "/fixture") {
  const turn = {
    workspaceKey: workspace,
    sessionKey: "session-auto-join",
    sessionEpoch: "epoch-auto-join",
    turnId: "turn-auto-join",
    clientSubmissionId: "submission-auto-join",
  };
  const run = {
    sessionKey: turn.sessionKey,
    sessionEpoch: turn.sessionEpoch,
    turnId: turn.turnId,
    runId: "run-auto-join",
    parentRunId: null,
    attemptId: "attempt-auto-join",
  };
  return { turn, run };
}

function makeApply(kernel) {
  let state = null;
  const apply = (draft) => {
    const sequence = state?.nextSequence ?? 0;
    state = kernel.transition(state, {
      schemaVersion: kernel.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence,
      eventId: `event-${sequence}`,
      at: sequence + 1,
      ...draft,
    });
    return state;
  };
  return {
    getState: () => state,
    apply,
  };
}

function createWriterFixture(t) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "main-settled-join-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const writes = [];
  const load = createTsModuleLoader({
    "../../lib/ipc": {
      async getFileMetadata(target) {
        if (!fs.existsSync(path.join(workspace, target))) {
          throw new Error("FILE_METADATA_NOT_FOUND: missing");
        }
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
        fs.writeFileSync(file, args.content, { flag: "wx" });
        return JSON.stringify({ success: true });
      },
    },
  });
  const kernel = load("src/lib/runtime/index.ts");
  const { recordAdmittedRuntimeV2Contract } = load(
    "src/store/runtime/executionContract.ts",
  );
  const { createRuntimeV2SchedulerPort } = load(
    "src/store/runtime/executionSchedulerPort.ts",
  );
  const { createRuntimeV2LiveExecutionState } = load(
    "src/store/runtime/executionTypes.ts",
  );
  const { turn, run } = makeOwners(workspace);
  const { getState, apply } = makeApply(kernel);

  const args = {
    summary: "Create module feature.js",
    changes: [
      {
        operation: "create",
        targets: ["feature.js"],
        change: "Create feature.js",
        expectedOutcome: "feature.js exports value",
      },
    ],
    validations: [
      {
        kind: "finite_command",
        command: "node --check feature.js",
        expectedOutcome: "Syntax is valid",
      },
    ],
  };

  apply({
    type: "turn.admitted",
    turn,
    strategy: "execute",
    objective: args.summary,
    constraints: [],
    acceptanceCriteria: [],
  });
  apply({ type: "run.started", run, phase: "acting" });
  apply({
    type: "command.scheduled",
    run,
    command: {
      kind: "execute_tool",
      run,
      phase: "acting",
      idempotencyKey: "contract",
      payload: { toolName: "record_execution_contract", arguments: args },
    },
  });
  apply({
    type: "tool.completed",
    run,
    idempotencyKey: "contract",
    status: "succeeded",
    evidence: [],
    executionContractReceipt: recordAdmittedRuntimeV2Contract(getState(), args).receipt,
  });

  const { jobs } = kernel.scheduleRuntimeV2Subagents({
    parentRun: run,
    maxActiveJobs: 1,
    requestedAt: getState().updatedAt,
    nextId: () => "writer-1",
    candidates: [
      {
        scopeKey: "impl-feature",
        taskKind: "implement",
        accessMode: "write",
        objective: "Create feature.js",
        implementationOperation: "create",
        implementationPlan: "Write export const ok = true;",
        successCriteria: "feature.js exports ok",
        allowedPaths: ["feature.js"],
      },
    ],
  });
  const child = jobs[0];
  apply({ type: "subagents.scheduled", run, maxActiveSubagents: 1, jobs });
  apply({
    type: "subagent.telemetry",
    run,
    telemetry: { jobId: child.id, phase: "request_opened", at: getState().updatedAt + 1 },
  });

  const live = createRuntimeV2LiveExecutionState();
  const evidenceId = "stage-writer-1";
  const evidence = [
    { id: evidenceId, kind: "subagent", target: "feature.js", version: "staged:pending" },
  ];
  const summary = `Staged feature.js [${evidenceId}].`;
  live.childTelemetry.set(child.id, { firstTokenAt: 10, closedAt: 20 });
  live.childWriteScopes.set(child.id, ["feature.js"]);
  live.childRuns.set(
    child.id,
    Promise.resolve({
      job: child,
      status: "completed",
      evidence,
      inheritedEvidence: [],
      summary,
      report: kernel.compileRuntimeV2SubagentTextReport({ summary, evidence }),
      stagedMutations: [
        {
          schemaVersion: "runtime-v2-staged-child-mutation.v1",
          id: child.id,
          evidenceId,
          targets: ["feature.js"],
          baseVersions: { "feature.js": null },
          toolName: "write_file",
          arguments: { path: "feature.js", content: "export const ok = true;\n" },
        },
      ],
    }),
  );

  const logs = [];
  const scheduler = createRuntimeV2SchedulerPort({
    live,
    context: {
      turnId: turn.turnId,
      runWorkspace: workspace,
      runSessionKey: turn.sessionKey,
      phaseLanguage: "en",
    },
    get: () => ({
      config: {},
      currentTurnExecutionConsent: { turnId: turn.turnId, granted: true },
      runtimeV2Checkpoints: {
        [turn.turnId]: kernel.createRuntimeV2Checkpoint({
          aggregate: getState(),
          revision: getState().nextSequence,
          updatedAt: getState().updatedAt,
        }),
      },
    }),
    now: () => 25,
    logStoreEvent: (name, payload) => logs.push({ name, payload }),
  });

  return { kernel, workspace, writes, turn, run, child, live, logs, scheduler, getState, apply };
}

test("settled implement/write child auto-joins, commits staged mutation, frees slot, and delivers handoff anchor", async (t) => {
  const { kernel, workspace, writes, run, child, live, logs, scheduler, getState, apply } =
    createWriterFixture(t);

  const beforePayload = kernel.runtimeV2CollaborationPayload(getState(), {
    subagentPreference: "allowed",
    subagentCapacity: 1,
    subagentRequestMode: "parallel",
    settledSubagentJobIds: [child.id],
  });
  assert.equal(beforePayload.activeSubagents.length, 1);
  assert.equal(beforePayload.activeSubagents[0].readyToCollect, true);
  assert.equal(beforePayload.allSubagentsSettled, false);

  const [joinCommand] = kernel.decideNextCommands(getState(), {
    subagentPreference: "allowed",
    subagentCapacity: 1,
    subagentRequestMode: "parallel",
    settledSubagentJobIds: [child.id],
  });
  assert.equal(joinCommand.kind, "join_subagents");
  assert.deepEqual(joinCommand.payload.jobIds, [child.id]);
  assert.equal(joinCommand.payload.automaticJoinReason, "child_settled");
  assert.equal(joinCommand.payload.toolCallId, undefined);

  apply({ type: "command.scheduled", run, command: joinCommand });
  const events = await kernel.executeRuntimeV2SchedulerLifecycle({
    command: joinCommand,
    scheduler,
    signal: new AbortController().signal,
    getScheduledSubagents: () => getState().subagents,
    commitPrepared: async (draft) => apply(draft),
  });
  events.forEach(apply);

  assert.deepEqual(writes, ["feature.js"]);
  assert.equal(fs.readFileSync(path.join(workspace, "feature.js"), "utf8"), "export const ok = true;\n");
  assert.equal(getState().subagents[0].status, "completed");
  assert.equal(live.childRuns.size, 0);
  assert.equal(live.childWriteScopes.size, 0);
  assert.ok(
    getState().events.some(
      (event) => event.type === "subagent.handoff_delivered" && event.jobId === child.id,
    ),
  );
  assert.ok(
    logs.some(
      (entry) =>
        entry.name === "runtime_v2_subagent_auto_join" &&
        entry.payload.reason === "child_settled" &&
        entry.payload.jobIds.includes(child.id),
    ),
  );

  const systemAnchors = live.messages
    .filter((message) => message.role === "system")
    .map((message) => String(message.content));
  assert.ok(
    systemAnchors.some((text) => text.includes(`child:${child.id}`) && text.includes("feature.js")),
    "joined child anchor must be delivered",
  );
  assert.ok(
    systemAnchors.some(
      (text) => text.includes("subagent-batch-settled") && text.includes("do NOT call wait_subagents again"),
    ),
    "settled batch anchor must be written when all children settle via auto-join",
  );

  const afterPayload = kernel.runtimeV2CollaborationPayload(getState(), {
    subagentPreference: "allowed",
    subagentCapacity: 1,
    subagentRequestMode: "parallel",
    settledSubagentJobIds: [child.id],
  });
  assert.deepEqual(afterPayload.activeSubagents, []);
  assert.equal(afterPayload.allSubagentsSettled, true);
  assert.equal(afterPayload.settledSubagentCount, 1);
});

test("settled non-proactive read child auto-joins via settledSubagentJobIds and proactive child remains backward-compatible", () => {
  const { turn, run } = makeOwners();
  const { getState, apply } = makeApply(defaultKernel);
  apply({
    type: "turn.admitted",
    turn,
    strategy: "execute",
    objective: "Investigate modules",
    constraints: [],
    acceptanceCriteria: [],
  });
  apply({ type: "run.started", run, phase: "observing" });
  const proactiveKey = "b".repeat(64);
  apply({
    type: "command.scheduled",
    run,
    command: {
      idempotencyKey: "schedule-proactive-b",
      kind: "schedule_subagents",
      run,
      phase: "observing",
      payload: { proactiveKey },
    },
  });
  const { jobs } = defaultKernel.scheduleRuntimeV2Subagents({
    parentRun: run,
    maxActiveJobs: 2,
    requestedAt: 2,
    nextId: (() => {
      let i = 0;
      return () => `child-${++i}`;
    })(),
    candidates: [
      {
        scopeKey: "explore-a",
        taskKind: "explore",
        accessMode: "read",
        objective: "Inspect a.ts",
        allowedPaths: ["a.ts"],
      },
      {
        scopeKey: "proactive-b",
        proactiveKey,
        taskKind: "review",
        accessMode: "read",
        objective: "Review b.ts",
        allowedPaths: ["b.ts"],
      },
    ],
  });
  apply({ type: "subagents.scheduled", run, maxActiveSubagents: 2, jobs });
  apply({
    type: "command.completed",
    run,
    idempotencyKey: "schedule-proactive-b",
    status: "succeeded",
  });

  // Only proactive jobs respond to settledProactiveJobIds.
  const proactiveOnlyPayload = defaultKernel.runtimeV2CollaborationPayload(getState(), {
    subagentPreference: "allowed",
    subagentCapacity: 2,
    subagentRequestMode: "parallel",
    settledProactiveJobIds: [jobs[0].id, jobs[1].id],
  });
  assert.equal(proactiveOnlyPayload.activeSubagents[0].readyToCollect, undefined);
  assert.equal(proactiveOnlyPayload.activeSubagents[1].readyToCollect, true);

  const [proactiveJoin] = defaultKernel.decideNextCommands(getState(), {
    settledProactiveJobIds: [jobs[0].id, jobs[1].id],
  });
  assert.equal(proactiveJoin.kind, "join_subagents");
  assert.deepEqual(proactiveJoin.payload.jobIds, [jobs[1].id]);
  assert.equal(proactiveJoin.payload.automaticJoinReason, "child_settled");

  // settledSubagentJobIds covers both non-proactive and proactive children.
  const [bothJoin] = defaultKernel.decideNextCommands(getState(), {
    settledSubagentJobIds: [jobs[0].id],
    settledProactiveJobIds: [jobs[1].id],
  });
  assert.equal(bothJoin.kind, "join_subagents");
  assert.deepEqual(bothJoin.payload.jobIds, [jobs[0].id, jobs[1].id]);
  assert.equal(bothJoin.payload.automaticJoinReason, "child_settled");
});

test("explicit wait_subagents closes gracefully for already-settled handles and still throws for unknown handles", async (t) => {
  const { kernel, run, child, live, logs, scheduler, getState, apply } =
    createWriterFixture(t);

  // Add a second active child so we can verify mixed requests too.
  const { jobs: extraJobs } = kernel.scheduleRuntimeV2Subagents({
    parentRun: run,
    existingJobs: getState().subagents,
    maxActiveJobs: 2,
    requestedAt: getState().updatedAt + 1,
    nextId: () => "reader-2",
    candidates: [
      {
        scopeKey: "explore-notes",
        taskKind: "explore",
        accessMode: "read",
        objective: "Inspect notes.md",
        allowedPaths: ["notes.md"],
      },
    ],
  });
  const activeSibling = extraJobs[0];
  apply({ type: "subagents.scheduled", run, maxActiveSubagents: 2, jobs: extraJobs });
  apply({
    type: "subagent.telemetry",
    run,
    telemetry: { jobId: activeSibling.id, phase: "request_opened", at: getState().updatedAt + 1 },
  });

  // Settle `child` via auto-join first.
  const [autoJoin] = kernel.decideNextCommands(getState(), {
    settledSubagentJobIds: [child.id],
  });
  assert.equal(autoJoin.kind, "join_subagents");
  apply({ type: "command.scheduled", run, command: autoJoin });
  const autoEvents = await kernel.executeRuntimeV2SchedulerLifecycle({
    command: autoJoin,
    scheduler,
    signal: new AbortController().signal,
    getScheduledSubagents: () => getState().subagents,
    commitPrepared: async (draft) => apply(draft),
  });
  autoEvents.forEach(apply);
  assert.equal(getState().subagents.find((job) => job.id === child.id).status, "completed");

  const scheduleProviderWait = (toolCallId, subagentIds) => {
    const reqKey = `req-${toolCallId}`;
    apply({
      type: "command.scheduled",
      run,
      command: {
        idempotencyKey: reqKey,
        kind: "request_model",
        run,
        phase: "acting",
        payload: { mode: "execute" },
      },
    });
    apply({
      type: "provider.responded",
      run,
      idempotencyKey: reqKey,
      result: {
        visibleText: "",
        diagnostics: [],
        toolCalls: [
          {
            id: toolCallId,
            name: "wait_subagents",
            arguments: { subagent_ids: subagentIds },
          },
        ],
      },
    });
    live.messages.push({
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: toolCallId,
          type: "function",
          function: { name: "wait_subagents", arguments: JSON.stringify({ subagent_ids: subagentIds }) },
        },
      ],
    });
    const [waitCommand] = kernel.decideNextCommands(getState(), {
      settledSubagentJobIds: [child.id],
    });
    return waitCommand;
  };

  // 1) Explicit wait referencing only the already-settled handle (by id and by scopeKey).
  const settledWait = scheduleProviderWait("wait-settled-id", `${child.id}, ${child.scopeKey}`);
  assert.equal(settledWait.kind, "join_subagents");
  assert.deepEqual(settledWait.payload.jobIds, []);
  assert.deepEqual(settledWait.payload.alreadySettledJobIds, [child.id]);
  assert.deepEqual(settledWait.payload.unresolvedJobIds, []);
  assert.equal(settledWait.payload.optionalJoinRejected, false);

  apply({ type: "command.scheduled", run, command: settledWait });
  const settledEvents = await scheduler.execute({
    command: settledWait,
    run,
    signal: new AbortController().signal,
    scheduledSubagents: getState().subagents,
  });
  assert.deepEqual(settledEvents, []);
  const settledReceipt = live.messages.find(
    (message) => message.role === "tool" && message.tool_call_id === "wait-settled-id",
  );
  assert.ok(settledReceipt);
  assert.match(String(settledReceipt.content), /SUBAGENT_WAIT_ALREADY_SETTLED/);
  assert.ok(String(settledReceipt.content).includes(`${child.id} (completed)`));
  assert.match(String(settledReceipt.content), /Do not call wait_subagents again/);
  assert.ok(logs.some((entry) => entry.name === "runtime_v2_subagent_wait_already_settled"));
  apply({
    type: "command.completed",
    run,
    idempotencyKey: settledWait.idempotencyKey,
    status: "succeeded",
  });

  // 2) Mixed settled + truly unknown handle still throws subagent_wait_handle_not_found.
  const mixedUnknownWait = scheduleProviderWait("wait-mixed-unknown", `${child.id}, nonexistent-handle`);
  assert.deepEqual(mixedUnknownWait.payload.alreadySettledJobIds, [child.id]);
  assert.deepEqual(mixedUnknownWait.payload.unresolvedJobIds, ["nonexistent-handle"]);
  apply({ type: "command.scheduled", run, command: mixedUnknownWait });
  await assert.rejects(
    () =>
      scheduler.execute({
        command: mixedUnknownWait,
        run,
        signal: new AbortController().signal,
        scheduledSubagents: getState().subagents,
      }),
    (error) => error?.failureReasonCode === "subagent_wait_handle_not_found",
  );
  apply({
    type: "command.completed",
    run,
    idempotencyKey: mixedUnknownWait.idempotencyKey,
    status: "failed",
    failureReasonCode: "subagent_wait_handle_not_found",
  });

  // 3) Mixed settled + still-active sibling waits on the active sibling without throwing.
  const mixedActiveWait = scheduleProviderWait("wait-mixed-active", `${child.id}, ${activeSibling.id}`);
  assert.deepEqual(mixedActiveWait.payload.alreadySettledJobIds, [child.id]);
  assert.deepEqual(mixedActiveWait.payload.unresolvedJobIds, []);
  assert.deepEqual(mixedActiveWait.payload.jobIds, [activeSibling.id]);
});

test("explicit wait_subagents already in pendingToolCalls runs ahead of auto-join", () => {
  const { turn, run } = makeOwners();
  const { getState, apply } = makeApply(defaultKernel);
  apply({
    type: "turn.admitted",
    turn,
    strategy: "execute",
    objective: "Write and verify",
    constraints: [],
    acceptanceCriteria: [],
  });
  apply({ type: "run.started", run, phase: "acting" });
  const { jobs } = defaultKernel.scheduleRuntimeV2Subagents({
    parentRun: run,
    maxActiveJobs: 1,
    requestedAt: 2,
    nextId: () => "writer-pending",
    candidates: [
      {
        scopeKey: "impl-pending",
        taskKind: "implement",
        accessMode: "write",
        objective: "Update index.ts",
        implementationOperation: "modify",
        implementationPlan: "Adjust export",
        allowedPaths: ["index.ts"],
      },
    ],
  });
  apply({ type: "subagents.scheduled", run, maxActiveSubagents: 1, jobs });
  apply({
    type: "command.scheduled",
    run,
    command: {
      idempotencyKey: "req-1",
      kind: "request_model",
      run,
      phase: "acting",
      payload: { mode: "execute" },
    },
  });
  apply({
    type: "provider.responded",
    run,
    idempotencyKey: "req-1",
    result: {
      visibleText: "",
      diagnostics: [],
      toolCalls: [
        {
          id: "explicit-wait-1",
          name: "wait_subagents",
          arguments: { subagent_ids: jobs[0].id },
        },
      ],
    },
  });

  const [next] = defaultKernel.decideNextCommands(getState(), {
    settledSubagentJobIds: [jobs[0].id],
  });
  assert.equal(next.kind, "join_subagents");
  assert.equal(next.payload.toolCallId, "explicit-wait-1");
  assert.deepEqual(next.payload.jobIds, [jobs[0].id]);
  assert.equal(next.payload.automaticJoinReason, undefined);
});

test("providerModeInstruction distinguishes readyToCollect children from running children", () => {
  const { run } = makeOwners();
  const baseToolSurface = {
    hasReadFile: true,
    hasMutation: true,
    hasSpawnSubagent: true,
    hasWaitSubagents: true,
  };
  const readyEntry = {
    id: "writer-1",
    name: "Feature writer",
    accessMode: "write",
    objective: "Create feature.js",
    allowedPaths: ["feature.js"],
    readyToCollect: true,
  };
  const runningEntry = {
    id: "reader-2",
    name: "Notes reader",
    accessMode: "read",
    objective: "Inspect notes.md",
    allowedPaths: ["notes.md"],
  };

  // Only readyToCollect child: never say it is still active or tell parent to avoid wait_subagents.
  const onlyReady = providerModeInstruction(
    {
      idempotencyKey: "req-ready",
      kind: "request_model",
      run,
      phase: "acting",
      payload: {
        mode: "execute",
        remainingSubagentCapacity: 2,
        activeSubagents: [readyEntry],
        allSubagentsSettled: false,
      },
    },
    "",
    baseToolSurface,
  );
  assert.match(onlyReady, /finished and is awaiting collection/i);
  assert.match(onlyReady, /Call wait_subagents with these subagent_ids/);
  assert.match(onlyReady, /staged edit Feature writer \(writer-1\) \[paths: feature\.js\]: Create feature\.js/);
  assert.doesNotMatch(onlyReady, /Child work is active:/);
  assert.doesNotMatch(onlyReady, /Use wait_subagents only when blocked/);
  assert.match(onlyReady, /1 free child request slot\./);

  // Mixed readyToCollect + running children: distinct sections and both count toward occupied slots.
  const mixed = providerModeInstruction(
    {
      idempotencyKey: "req-mixed",
      kind: "request_model",
      run,
      phase: "acting",
      payload: {
        mode: "execute",
        remainingSubagentCapacity: 2,
        activeSubagents: [readyEntry, runningEntry],
        allSubagentsSettled: false,
      },
    },
    "",
    baseToolSurface,
  );
  assert.match(mixed, /Child work has finished and is awaiting collection:/);
  assert.match(mixed, /Call wait_subagents with these subagent_ids/);
  assert.match(mixed, /Child work is active:/);
  assert.match(mixed, /Use wait_subagents only when blocked on an active child/);
  assert.match(mixed, /0 free child request slots/);

  // Only running child: keeps active guidance without awaiting-collection wording.
  const onlyRunning = providerModeInstruction(
    {
      idempotencyKey: "req-running",
      kind: "request_model",
      run,
      phase: "acting",
      payload: {
        mode: "execute",
        remainingSubagentCapacity: 2,
        activeSubagents: [runningEntry],
        allSubagentsSettled: false,
      },
    },
    "",
    baseToolSurface,
  );
  assert.doesNotMatch(onlyRunning, /finished and is awaiting collection/i);
  assert.match(onlyRunning, /Child work is active:/);
  assert.match(onlyRunning, /1 free child request slot\./);
});

test("wait_subagents with wait_mode='any' commits the first ready child early while slower siblings stay running and replays cleanly", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "main-wait-any-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const writes = [];
  const load = createTsModuleLoader({
    "../../lib/ipc": {
      async getFileMetadata(target) {
        if (!fs.existsSync(path.join(workspace, target))) {
          throw new Error("FILE_METADATA_NOT_FOUND: missing");
        }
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
        fs.writeFileSync(file, args.content, { flag: "wx" });
        return JSON.stringify({ success: true });
      },
    },
  });
  const kernel = load("src/lib/runtime/index.ts");
  const { recordAdmittedRuntimeV2Contract } = load("src/store/runtime/executionContract.ts");
  const { createRuntimeV2SchedulerPort } = load("src/store/runtime/executionSchedulerPort.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtime/executionTypes.ts");
  const { restoredSubagentReceipt } = load("src/store/runtime/executionSubagentHandoff.ts");
  const { turn, run } = makeOwners(workspace);
  const { getState, apply } = makeApply(kernel);

  const contractArgs = {
    summary: "Create fast.js and slow.js",
    changes: [
      { operation: "create", targets: ["fast.js"], change: "Create fast.js", expectedOutcome: "fast.js created" },
      { operation: "create", targets: ["slow.js"], change: "Create slow.js", expectedOutcome: "slow.js created" },
    ],
    validations: [{ kind: "finite_command", command: "node --check fast.js slow.js", expectedOutcome: "valid syntax" }],
  };
  apply({ type: "turn.admitted", turn, strategy: "execute", objective: contractArgs.summary, constraints: [], acceptanceCriteria: [] });
  apply({ type: "run.started", run, phase: "acting" });
  apply({
    type: "command.scheduled",
    run,
    command: { kind: "execute_tool", run, phase: "acting", idempotencyKey: "contract",
      payload: { toolName: "record_execution_contract", arguments: contractArgs } },
  });
  apply({
    type: "tool.completed",
    run,
    idempotencyKey: "contract",
    status: "succeeded",
    evidence: [],
    executionContractReceipt: recordAdmittedRuntimeV2Contract(getState(), contractArgs).receipt,
  });

  let nextIdx = 0;
  const { jobs } = kernel.scheduleRuntimeV2Subagents({
    parentRun: run,
    maxActiveJobs: 2,
    requestedAt: getState().updatedAt,
    nextId: () => ["writer-fast", "writer-slow"][nextIdx++],
    candidates: [
      {
        scopeKey: "impl-fast", taskKind: "implement", accessMode: "write",
        objective: "Create fast.js", implementationOperation: "create", implementationPlan: "fast",
        successCriteria: "fast.js exists", allowedPaths: ["fast.js"],
      },
      {
        scopeKey: "impl-slow", taskKind: "implement", accessMode: "write",
        objective: "Create slow.js", implementationOperation: "create", implementationPlan: "slow",
        successCriteria: "slow.js exists", allowedPaths: ["slow.js"],
      },
    ],
  });
  const [fastJob, slowJob] = jobs;
  apply({ type: "subagents.scheduled", run, maxActiveSubagents: 2, jobs });

  const live = createRuntimeV2LiveExecutionState();
  const makeChildResult = (job, file, evId) => ({
    job,
    status: "completed",
    evidence: [{ id: evId, kind: "subagent", target: file, version: "staged:pending" }],
    inheritedEvidence: [],
    summary: `Staged ${file} [${evId}].`,
    report: kernel.compileRuntimeV2SubagentTextReport({
      summary: `Staged ${file} [${evId}].`,
      evidence: [{ id: evId, kind: "subagent", target: file, version: "staged:pending" }],
    }),
    stagedMutations: [{
      schemaVersion: "runtime-v2-staged-child-mutation.v1",
      id: job.id,
      evidenceId: evId,
      targets: [file],
      baseVersions: { [file]: null },
      toolName: "write_file",
      arguments: { path: file, content: `export const file = "${file}";\n` },
    }],
  });

  let releaseSlow;
  const slowPromise = new Promise((resolve) => {
    releaseSlow = () => resolve(makeChildResult(slowJob, "slow.js", "stage-slow"));
  });
  live.childTelemetry.set(fastJob.id, { firstTokenAt: 10, closedAt: 15 });
  live.childTelemetry.set(slowJob.id, { firstTokenAt: 12, closedAt: null });
  live.childWriteScopes.set(fastJob.id, ["fast.js"]);
  live.childWriteScopes.set(slowJob.id, ["slow.js"]);
  live.childRuns.set(fastJob.id, Promise.resolve(makeChildResult(fastJob, "fast.js", "stage-fast")));
  live.childRuns.set(slowJob.id, slowPromise);

  // decision.ts converts wait_mode="any" on wait_subagents into waitMode="any" on join_subagents.
  const pendingState = {
    ...getState(),
    pendingToolCalls: [{ id: "wait-any-1", name: "wait_subagents", arguments: { wait_mode: "any" } }],
  };
  const [joinAnyCmd] = kernel.decideNextCommands(pendingState, {
    subagentPreference: "allowed", subagentCapacity: 2, subagentRequestMode: "parallel",
  });
  assert.equal(joinAnyCmd.kind, "join_subagents");
  assert.equal(joinAnyCmd.payload.waitMode, "any");
  assert.deepEqual(joinAnyCmd.payload.jobIds, [fastJob.id, slowJob.id]);

  // Verify default wait_mode keeps waitMode omitted ("all").
  const defaultState = {
    ...getState(),
    pendingToolCalls: [{ id: "wait-all-1", name: "wait_subagents", arguments: {} }],
  };
  const [joinDefaultCmd] = kernel.decideNextCommands(defaultState, {
    subagentPreference: "allowed", subagentCapacity: 2, subagentRequestMode: "parallel",
  });
  assert.equal(joinDefaultCmd.payload.waitMode, undefined);

  const logs = [];
  const scheduler = createRuntimeV2SchedulerPort({
    live,
    context: { turnId: turn.turnId, runWorkspace: workspace, runSessionKey: turn.sessionKey, phaseLanguage: "en" },
    get: () => ({
      config: {},
      currentTurnExecutionConsent: { turnId: turn.turnId, granted: true },
      runtimeV2Checkpoints: {
        [turn.turnId]: kernel.createRuntimeV2Checkpoint({
          aggregate: getState(), revision: getState().nextSequence, updatedAt: getState().updatedAt,
        }),
      },
    }),
    now: () => 25,
    logStoreEvent: (name, payload) => logs.push({ name, payload }),
  });

  // 1. wait_mode="any" settles immediately when fastJob resolves, without blocking on slowJob.
  live.messages.push({
    role: "assistant",
    content: "",
    tool_calls: [{ id: "wait-any-1", type: "function", function: { name: "wait_subagents", arguments: '{"wait_mode":"any"}' } }],
  });
  apply({ type: "command.scheduled", run, command: joinAnyCmd });
  const anyEvents = await kernel.executeRuntimeV2SchedulerLifecycle({
    command: joinAnyCmd,
    scheduler,
    signal: new AbortController().signal,
    getScheduledSubagents: () => getState().subagents,
    commitPrepared: async (draft) => apply(draft),
  });
  anyEvents.forEach(apply);

  assert.deepEqual(writes, ["fast.js"]);
  assert.equal(fs.existsSync(path.join(workspace, "fast.js")), true);
  assert.equal(fs.existsSync(path.join(workspace, "slow.js")), false);
  assert.equal(live.childRuns.has(fastJob.id), false);
  assert.equal(live.childRuns.has(slowJob.id), true, "slower sibling keeps running in background");
  assert.equal(live.childWriteScopes.has(fastJob.id), false);
  assert.deepEqual(live.childWriteScopes.get(slowJob.id), ["slow.js"]);
  const batchLog = logs.findLast((l) => l.name === "runtime_v2_subagent_batch_joined");
  assert.equal(batchLog.payload.waitMode, "any");
  assert.equal(batchLog.payload.remainingActiveCount, 1);
  const firstToolResult = live.messages.findLast((m) => m.role === "tool" && m.tool_call_id === "wait-any-1");
  assert.match(firstToolResult.content, /SUBAGENT_RESULTS/);
  assert.match(firstToolResult.content, /Still running in background \(1\): .*writer-slow \[slow\.js\]/);

  // Cold replay of wait_mode="any" reconstructs the settled receipt even while slowJob is still running.
  const replayedReceipt = restoredSubagentReceipt(getState(), joinAnyCmd);
  assert.ok(replayedReceipt);
  assert.equal(replayedReceipt[0], "wait-any-1");
  assert.match(replayedReceipt[1], /writer-fast/);

  // 2. Subsequent wait_subagents joins and commits slowJob once it completes.
  releaseSlow();
  const followUpState = {
    ...getState(),
    pendingToolCalls: [{ id: "wait-rest-2", name: "wait_subagents", arguments: {} }],
  };
  const [joinRestCmd] = kernel.decideNextCommands(followUpState, {
    subagentPreference: "allowed", subagentCapacity: 2, subagentRequestMode: "parallel",
  });
  assert.deepEqual(joinRestCmd.payload.jobIds, [slowJob.id]);
  live.messages.push({
    role: "assistant",
    content: "",
    tool_calls: [{ id: "wait-rest-2", type: "function", function: { name: "wait_subagents", arguments: "{}" } }],
  });
  apply({ type: "command.scheduled", run, command: joinRestCmd });
  const restEvents = await kernel.executeRuntimeV2SchedulerLifecycle({
    command: joinRestCmd,
    scheduler,
    signal: new AbortController().signal,
    getScheduledSubagents: () => getState().subagents,
    commitPrepared: async (draft) => apply(draft),
  });
  restEvents.forEach(apply);

  assert.deepEqual(writes, ["fast.js", "slow.js"]);
  assert.equal(fs.existsSync(path.join(workspace, "slow.js")), true);
  assert.equal(live.childRuns.size, 0);
  assert.equal(live.childWriteScopes.size, 0);

  // B-1: Cold replay of the FIRST wait_mode="any" AFTER slowJob also settled must NOT rewrite history.
  const firstCompletedEvent = getState().events.find(
    (event) => event.type === "command.completed" && event.idempotencyKey === joinAnyCmd.idempotencyKey,
  );
  assert.deepEqual(firstCompletedEvent.settledJobIds, [fastJob.id]);
  assert.deepEqual(firstCompletedEvent.remainingActiveJobIds, [slowJob.id]);
  const replayedAfterSlow = restoredSubagentReceipt(getState(), joinAnyCmd, firstCompletedEvent);
  assert.ok(replayedAfterSlow);
  assert.equal(replayedAfterSlow[0], "wait-any-1");
  assert.match(replayedAfterSlow[1], /writer-fast/);
  assert.doesNotMatch(replayedAfterSlow[1], /Handle: .*writer-slow/);
  assert.match(replayedAfterSlow[1], /Still running in background \(1\): .*writer-slow \[slow\.js\]/);

  // Legacy checkpoint without settledJobIds still recovers at the exact event boundary.
  const { settledJobIds: _s, remainingActiveJobIds: _r, ...legacyCompleted } = firstCompletedEvent;
  const legacyEvents = getState().events.map((event) => (event === firstCompletedEvent ? legacyCompleted : event));
  const legacyReplay = restoredSubagentReceipt({ ...getState(), events: legacyEvents }, joinAnyCmd, legacyCompleted);
  assert.ok(legacyReplay);
  assert.match(legacyReplay[1], /writer-fast/);
  assert.doesNotMatch(legacyReplay[1], /Handle: .*writer-slow/);
  assert.match(legacyReplay[1], /Still running in background \(1\): .*writer-slow \[slow\.js\]/);
});
