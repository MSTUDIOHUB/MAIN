import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const workspaceRoot = process.cwd();
const transpiledModuleCache = new Map();

function loadTranspiledModuleSync(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (transpiledModuleCache.has(normalizedPath)) {
    return transpiledModuleCache.get(normalizedPath);
  }

  const source = fsSync.readFileSync(normalizedPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
    },
    fileName: normalizedPath,
  }).outputText;

  const module = { exports: {} };
  transpiledModuleCache.set(normalizedPath, module.exports);
  const localRequire = createRequire(normalizedPath);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      const candidates = [
        basePath,
        `${basePath}.ts`,
        `${basePath}.tsx`,
        path.join(basePath, "index.ts"),
      ];
      for (const candidate of candidates) {
        if (!fsSync.existsSync(candidate)) continue;
        if (candidate.endsWith(".ts") || candidate.endsWith(".tsx")) {
          return loadTranspiledModuleSync(candidate);
        }
      }
    }
    return localRequire(specifier);
  };

  const factory = new Function("exports", "module", "require", transpiled);
  factory(module.exports, module, runtimeRequire);
  return module.exports;
}

const { buildTurnTaskProgressModel } = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/chat/turnTaskProgressModel.ts"),
);
const { normalizeStudioHexStatus } = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/components/StudioHexCheckbox.tsx"),
);
const {
  UPDATE_RUNTIME_V2_TASKS_TOOL_NAME,
  executeUpdateTurnTasksReceiptJson,
  validateRuntimeV2TurnTasksSubmission,
  deriveRuntimeV2TurnTasks,
} = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/runtime-v2/turnTasks.ts"),
);
const runtime = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/runtime-v2/index.ts"),
);

test("buildTurnTaskProgressModel maps explicit tasks and returns empty when no tasks exist", () => {
  const empty = buildTurnTaskProgressModel({ tasks: [], turnStatus: "done" });
  assert.equal(empty.totalCount, 0);
  assert.equal(empty.items.length, 0);

  const model = buildTurnTaskProgressModel({
    tasks: [
      { id: "t1", text: "Check `ChatArea.tsx`", status: "completed", validationStatus: "none" },
      { id: "t2", text: "Build **StudioHexCheckbox**", status: "pending", validationStatus: "browser" },
      { id: "t3", text: "Run tests", status: "pending", validationStatus: "user" },
    ],
    currentPlanTaskId: "t2",
    turnStatus: "executing",
    isLive: true,
  });

  assert.equal(model.totalCount, 3);
  assert.equal(model.completedCount, 1);
  assert.equal(model.inProgressCount, 1);
  assert.equal(model.progressPercent, 33);
  assert.equal(model.overallStatus, "in_progress");
  assert.equal(model.items[0].title, "Check ChatArea.tsx");
  assert.equal(model.items[1].status, "in_progress");
  assert.equal(model.items[1].validationStatus, "browser");
});

test("applied Plan changes remain visible without counting as complete on a partial result", () => {
  const task = { id: "step", text: "Implement game behavior", status: "applied" };
  const model = buildTurnTaskProgressModel({ tasks: [task], currentPlanTaskId: task.id, turnStatus: "partial" });
  assert.equal(model.items[0].status, "applied");
  assert.equal(model.completedCount, 0);
  assert.equal(model.appliedCount, 1);
  assert.notEqual(model.overallStatus, "completed");
});

test("validateRuntimeV2TurnTasksSubmission validates bounds, normalizes aliases, and rejects empty payloads", () => {
  const invalid = validateRuntimeV2TurnTasksSubmission({ tasks: [] });
  assert.equal(invalid.ok, false);

  const valid = validateRuntimeV2TurnTasksSubmission({
    tasks: [
      { id: "task-1", title: "Fix **hex** icon", status: "done" },
      { title: "Wire `update_tasks`", status: "running" },
    ],
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.tasks.length, 2);
  assert.equal(valid.tasks[0].title, "Fix hex icon");
  assert.equal(valid.tasks[0].status, "completed");
  assert.equal(valid.tasks[1].id, "task-2");
  assert.equal(valid.tasks[1].status, "in_progress");
});

test("deriveRuntimeV2TurnTasks replays update_tasks receipts and does not manufacture evidence on terminal success", () => {
  let ordinal = 0;
  let aggregate = null;
  const turn = {
    workspaceKey: "/fixture",
    sessionKey: "/fixture:1",
    sessionEpoch: "epoch-1",
    turnId: "exec-turn-1",
    clientSubmissionId: "sub-1",
  };
  const run = { ...turn, runId: "exec-run-1", parentRunId: null, attemptId: "attempt-1" };
  const append = (draft) => {
    aggregate = runtime.transition(aggregate, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: aggregate?.nextSequence || 0,
      eventId: `evt-${++ordinal}`,
      at: 1000 + ordinal,
      ...draft,
    });
  };

  append({
    type: "turn.admitted",
    turn,
    strategy: "execute",
    objective: "Update UI task list and verify",
    constraints: [],
    acceptanceCriteria: [],
  });
  append({ type: "run.started", run, phase: "acting" });
  const taskPayload = {
    tasks: [
      { id: "task-1", title: "更新六边形图标组件", status: "completed" },
      { id: "task-2", title: "接入模型任务工具", status: "in_progress" },
      { id: "task-3", title: "运行回归测试", status: "pending" },
    ],
  };
  append({
    type: "command.scheduled",
    run,
    command: {
      kind: "execute_tool",
      phase: "acting",
      run,
      idempotencyKey: "cmd-tasks-1",
      payload: {
        toolName: UPDATE_RUNTIME_V2_TASKS_TOOL_NAME,
        toolCallId: "call-tasks-1",
        arguments: taskPayload,
      },
    },
  });
  append({
    type: "tool.completed",
    run,
    idempotencyKey: "cmd-tasks-1",
    status: "succeeded",
    effectKind: "observation",
    modelContent: executeUpdateTurnTasksReceiptJson(taskPayload),
    evidence: [],
  });

  const liveTasks = deriveRuntimeV2TurnTasks(aggregate, "zh");
  assert.equal(liveTasks.length, 3);
  assert.equal(liveTasks[0].status, "completed");
  assert.equal(liveTasks[1].status, "in_progress");
  assert.equal(liveTasks[2].status, "pending");

  append({
    type: "phase.changed",
    run,
    phase: "finalizing",
    reason: "Ready to finalize",
  });
  const outcome = {
    resultKind: "success",
    reason: "Done",
    completedAt: 1099,
    finalProjectionId: "proj-final-1",
  };
  append({
    type: "run.completed",
    run,
    outcome,
  });
  append({
    type: "projection.published",
    run,
    audience: "final",
    projectionId: "proj-final-1",
    projection: {
      id: "proj-final-1",
      audience: "final",
      markdown: "Done",
      kind: "final",
      dedupeKey: "final-1",
    },
  });
  append({
    type: "turn.completed",
    turn,
    runId: run.runId,
    outcome,
  });

  const finishedTasks = deriveRuntimeV2TurnTasks(aggregate, "zh");
  assert.deepEqual(finishedTasks.map((t) => t.status), ["completed", "needs_attention", "needs_attention"]);
});

test("a model's assigned tasks are visible without a second checklist and cannot authorize or complete parent work", () => {
  const job = { id: "first", parentRunId: "parent", sourceToolCallId: "proposal", objective: "Review initialization in src/main.ts. Check exports.", status: "running" };
  const aggregate = {
    strategy: "analyze", events: [], run: { identity: { runId: "parent" }, status: "running" },
    subagents: [job, { ...job, id: "second", status: "degraded", objective: "Review disposal" },
      { ...job, id: "old", parentRunId: "previous" }, { ...job, id: "automatic", sourceToolCallId: undefined }],
  };
  const visible = deriveRuntimeV2TurnTasks(aggregate, "en");
  assert.deepEqual(visible.map(item => item.status), ["in_progress", "blocked"]);
  assert.match(visible[0].title, /Review initialization in src\/main\.ts$/);
  assert.match(visible[1].title, /Review disposal/);
  assert.equal(runtime.formatRuntimeV2TurnTasksAnchor(aggregate), "");
  assert.equal(runtime.deriveExplicitRuntimeV2TurnTasks(aggregate), null);
  const args = { tasks: [{ title: "Full review", status: "in_progress" }] };
  aggregate.events = [
    { type: "command.scheduled", command: { kind: "execute_tool", idempotencyKey: "t", payload: { toolName: "update_tasks", arguments: args } } },
    { type: "tool.completed", idempotencyKey: "t", status: "succeeded", modelContent: executeUpdateTurnTasksReceiptJson(args) },
  ];
  assert.deepEqual(deriveRuntimeV2TurnTasks(aggregate).map(task => task.title), ["Full review"]);
});

test("deriveRuntimeV2TurnTasks returns empty array for plain chat or simple turns without tasks", () => {
  let aggregate = null;
  const turn = {
    workspaceKey: "/fixture",
    sessionKey: "/fixture:1",
    sessionEpoch: "epoch-1",
    turnId: "chat-turn-1",
    clientSubmissionId: "sub-2",
  };
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence: 0,
    eventId: "evt-1",
    at: 1000,
    type: "turn.admitted",
    turn,
    strategy: "chat",
    objective: "What does StudioHexCheckbox do?",
    constraints: [],
    acceptanceCriteria: [],
  });
  assert.deepEqual(deriveRuntimeV2TurnTasks(aggregate, "zh"), []);
  assert.deepEqual(deriveRuntimeV2TurnTasks(null, "zh"), []);
});

test("advisory implementation items survive an interim check and release on a no-tool answer", () => {
  const {
    hasPendingRuntimeV2ImplementationTasks,
    decideRuntimeV2ExecutePhaseTransition,
    decideNextCommands,
  } = runtime;
  let ordinal = 0;
  let aggregate = null;
  const turn = {
    workspaceKey: "/fixture",
    sessionKey: "/fixture:1",
    sessionEpoch: "epoch-1",
    turnId: "exec-turn-tasks",
    clientSubmissionId: "sub-tasks",
  };
  const run = { ...turn, runId: "exec-run-tasks", parentRunId: null, attemptId: "attempt-1" };
  const append = (draft) => {
    aggregate = runtime.transition(aggregate, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: aggregate?.nextSequence || 0,
      eventId: `evt-t-${++ordinal}`,
      at: 2000 + ordinal,
      ...draft,
    });
  };
  append({
    type: "turn.admitted",
    turn,
    strategy: "execute",
    objective: "修复全部 8 个问题",
    constraints: [],
    acceptanceCriteria: [],
  });
  append({ type: "run.started", run, phase: "acting" });

  const initialTasks = {
    tasks: [
      { id: "task-1", title: "核对 8 个已修改文件的当前状态", status: "completed" },
      { id: "task-2", title: "修复 ObjectPoolManager 的 ObjectPoolBase 空壳问题", status: "in_progress" },
      { id: "task-3", title: "修复 AddressableLoader 的忙等死循环", status: "pending" },
      { id: "task-4", title: "运行回归测试", status: "pending" },
    ],
  };
  append({
    type: "command.scheduled",
    run,
    command: {
      kind: "execute_tool",
      phase: "acting",
      run,
      idempotencyKey: "cmd-tasks-init",
      payload: { toolName: UPDATE_RUNTIME_V2_TASKS_TOOL_NAME, toolCallId: "call-tasks-init", arguments: initialTasks },
    },
  });
  append({
    type: "tool.completed",
    run,
    idempotencyKey: "cmd-tasks-init",
    status: "succeeded",
    effectKind: "observation",
    modelContent: executeUpdateTurnTasksReceiptJson(initialTasks),
    evidence: [],
  });

  const policy = { isMutationToolName: (name) => name === "replace_in_file" };
  assert.equal(hasPendingRuntimeV2ImplementationTasks(aggregate), true);
  assert.equal(decideRuntimeV2ExecutePhaseTransition(aggregate, policy), null);
  assert.equal(decideNextCommands(aggregate)[0].payload.mode, "execute");

  // The first durable edit is checkable, even while the checklist is open.
  append({
    type: "command.scheduled",
    run,
    command: {
      kind: "execute_tool",
      phase: "acting",
      run,
      idempotencyKey: "cmd-edit-1",
      payload: { toolName: "replace_in_file", toolCallId: "call-edit-1", arguments: { path: "Assets/A.cs" } },
    },
  });
  append({
    type: "tool.completed",
    run,
    idempotencyKey: "cmd-edit-1",
    status: "succeeded",
    effectKind: "workspace_change",
    evidence: [{ id: "M1", kind: "mutation", target: "Assets/A.cs", version: `sha256-${"a".repeat(64)}`, previousVersion: `sha256-${"0".repeat(64)}` }],
  });

  assert.equal(hasPendingRuntimeV2ImplementationTasks(aggregate), true);
  const interim = decideRuntimeV2ExecutePhaseTransition(aggregate, policy);
  assert.deepEqual(interim, { from: "acting", to: "validating", reason: "mutation_committed" });
  const checking = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: aggregate.nextSequence,
    eventId: "interim-check", at: 2001 + ordinal, type: "phase.changed", run, phase: interim.to, reason: interim.reason,
  });
  assert.equal(decideNextCommands(checking)[0].payload.mode, "validate");
  assert.equal(hasPendingRuntimeV2ImplementationTasks(checking), true);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(checking), false);

  // Mark all implementation tasks completed, leaving only verification task-4 pending -> transitions to validating!
  const doneImplTasks = {
    tasks: [
      { id: "task-1", title: "核对 8 个已修改文件的当前状态", status: "completed" },
      { id: "task-2", title: "修复 ObjectPoolManager 的 ObjectPoolBase 空壳问题", status: "completed" },
      { id: "task-3", title: "修复 AddressableLoader 的忙等死循环", status: "completed" },
      { id: "task-4", title: "运行回归测试", status: "pending" },
    ],
  };
  append({
    type: "command.scheduled",
    run,
    command: {
      kind: "execute_tool",
      phase: "acting",
      run,
      idempotencyKey: "cmd-tasks-done",
      payload: { toolName: UPDATE_RUNTIME_V2_TASKS_TOOL_NAME, toolCallId: "call-tasks-done", arguments: doneImplTasks },
    },
  });
  append({
    type: "tool.completed",
    run,
    idempotencyKey: "cmd-tasks-done",
    status: "succeeded",
    effectKind: "observation",
    modelContent: executeUpdateTurnTasksReceiptJson(doneImplTasks),
    evidence: [],
  });

  assert.equal(hasPendingRuntimeV2ImplementationTasks(aggregate), false);
  assert.deepEqual(
    decideRuntimeV2ExecutePhaseTransition(aggregate, { isMutationToolName: (name) => name === "replace_in_file" }),
    { from: "acting", to: "validating", reason: "mutation_committed" },
  );

  // Re-open task-3 as in_progress, then simulate no_tool_call -> safety escape releases hold
  append({
    type: "command.scheduled",
    run,
    command: {
      kind: "execute_tool",
      phase: "acting",
      run,
      idempotencyKey: "cmd-tasks-reopen",
      payload: { toolName: UPDATE_RUNTIME_V2_TASKS_TOOL_NAME, toolCallId: "call-tasks-reopen", arguments: initialTasks },
    },
  });
  append({
    type: "tool.completed",
    run,
    idempotencyKey: "cmd-tasks-reopen",
    status: "succeeded",
    effectKind: "observation",
    modelContent: executeUpdateTurnTasksReceiptJson(initialTasks),
    evidence: [],
  });
  const noToolReq = decideNextCommands(aggregate)[0];
  append({ type: "command.scheduled", run, command: noToolReq });
  append({
    type: "provider.responded",
    run,
    idempotencyKey: noToolReq.idempotencyKey,
    result: { visibleText: "已完成可执行的修复。", toolCalls: [], diagnostics: [] },
  });
  assert.equal(hasPendingRuntimeV2ImplementationTasks(aggregate), false);
  const observation = decideNextCommands(aggregate)[0];
  append({ type: "command.scheduled", run, command: observation });
  append({ type: "provider.responded", run, idempotencyKey: observation.idempotencyKey,
    result: { visibleText: "", toolCalls: [{ id: "check", name: "read_file", arguments: { path: "Assets/A.cs" } }], diagnostics: [] } });
  assert.equal(hasPendingRuntimeV2ImplementationTasks(aggregate), false, "an observation cannot reopen released advisory tasks");
});

test("deriveRuntimeV2TurnTasks and buildTurnTaskProgressModel settle lingering in_progress tasks on partial, canceled, and error turns", () => {
  for (const [resultKind, expectedActiveStatus] of [["partial", "needs_attention"], ["canceled", "canceled"], ["error", "failed"]]) {
    let ordinal = 0;
    let aggregate = null;
    const turn = {
      workspaceKey: "/fixture",
      sessionKey: "/fixture:1",
      sessionEpoch: "epoch-1",
      turnId: `term-${resultKind}`,
      clientSubmissionId: `sub-${resultKind}`,
    };
    const run = { ...turn, runId: `run-${resultKind}`, parentRunId: null, attemptId: "attempt-1" };
    const append = (draft) => {
      aggregate = runtime.transition(aggregate, {
        schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
        sequence: aggregate?.nextSequence || 0,
        eventId: `evt-${resultKind}-${++ordinal}`,
        at: 3000 + ordinal,
        ...draft,
      });
    };
    append({ type: "turn.admitted", turn, strategy: "execute", objective: "Fix", constraints: [], acceptanceCriteria: [] });
    append({ type: "run.started", run, phase: "acting" });
    const tasksPayload = {
      tasks: [
        { id: "task-1", title: "Step 1", status: "completed" },
        { id: "task-2", title: "Step 2", status: "in_progress" },
      ],
    };
    append({
      type: "command.scheduled",
      run,
      command: {
        kind: "execute_tool",
        phase: "acting",
        run,
        idempotencyKey: "cmd-t",
        payload: { toolName: UPDATE_RUNTIME_V2_TASKS_TOOL_NAME, toolCallId: "call-t", arguments: tasksPayload },
      },
    });
    append({
      type: "tool.completed",
      run,
      idempotencyKey: "cmd-t",
      status: "succeeded",
      effectKind: "observation",
      modelContent: executeUpdateTurnTasksReceiptJson(tasksPayload),
      evidence: [],
    });
    if (resultKind === "canceled") {
      append({ type: "run.aborted", run, reason: "user_cancelled" });
    } else {
      append({ type: "phase.changed", run, phase: "finalizing", reason: "done" });
    }
    const outcome = { resultKind, reason: resultKind, completedAt: 3100, finalProjectionId: `final-${resultKind}` };
    append({ type: "run.completed", run, outcome });
    append({
      type: "projection.published",
      run,
      audience: "final",
      projectionId: `final-${resultKind}`,
      projection: { id: `final-${resultKind}`, audience: "final", markdown: resultKind, kind: "final", dedupeKey: `final-${resultKind}` },
    });
    append({ type: "turn.completed", turn, runId: run.runId, outcome });

    const settled = deriveRuntimeV2TurnTasks(aggregate, "zh");
    assert.deepEqual(settled.map((item) => item.status), ["completed", expectedActiveStatus]);
  }

  const cardModel = buildTurnTaskProgressModel({
    tasks: [
      { id: "task-1", text: "Step 1", status: "completed", statusReason: "Should be omitted" },
      { id: "task-2", text: "Step 2", status: "in_progress", statusReason: "Turn stopped before this task ran" },
      { id: "task-3", text: "Step 3", status: "failed", statusReason: "Command failed: npm test" },
      { id: "task-4", text: "Step 4", status: "blocked", statusReason: "Verification check is blocked or unavailable" },
      { id: "task-5", text: "Step 5", status: "applied", statusReason: "Changes applied, awaiting final verification" },
    ],
    turnStatus: "done",
    isLive: false,
  });
  assert.notEqual(cardModel.overallStatus, "in_progress");
  assert.equal(cardModel.items[0].statusReason, undefined);
  assert.equal(cardModel.items[1].status, "needs_attention");
  assert.equal(cardModel.items[1].statusReason, "Turn stopped before this task ran");
  assert.equal(cardModel.items[2].statusReason, "Command failed: npm test");
  assert.equal(cardModel.items[3].statusReason, "Verification check is blocked or unavailable");
  assert.equal(cardModel.items[4].statusReason, "Changes applied, awaiting final verification");

  // Also check localized terminal reasons for canceled / partial / error turns in deriveRuntimeV2TurnTasks.
  for (const [resultKind, expectedZh, expectedEn] of [
    ["canceled", "本轮已停止，未继续执行", "Turn stopped before this task finished"],
    ["partial", "本轮部分交付结束，此项尚未完成", "Turn ended with partial delivery"],
    ["error", "本轮执行出错中断", "Turn stopped due to an execution error"],
  ]) {
    let ordinal = 0;
    let aggregate = null;
    const turn = { workspaceKey: "/fixture", sessionKey: "/fixture:1", sessionEpoch: "e", turnId: `t-${resultKind}`, clientSubmissionId: `s-${resultKind}` };
    const run = { ...turn, runId: `r-${resultKind}`, parentRunId: null, attemptId: "a" };
    const append = (draft) => {
      aggregate = runtime.transition(aggregate, {
        schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
        sequence: aggregate?.nextSequence || 0,
        eventId: `ev-${resultKind}-${++ordinal}`,
        at: 5000 + ordinal,
        ...draft,
      });
    };
    append({ type: "turn.admitted", turn, strategy: "execute", objective: "Fix", constraints: [], acceptanceCriteria: [] });
    append({ type: "run.started", run, phase: "acting" });
    const payload = { tasks: [{ id: "step-1", title: "Finish work", status: "in_progress" }] };
    append({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "cmd", payload: { toolName: UPDATE_RUNTIME_V2_TASKS_TOOL_NAME, toolCallId: "tc", arguments: payload } } });
    append({ type: "tool.completed", run, idempotencyKey: "cmd", status: "succeeded", effectKind: "observation", modelContent: executeUpdateTurnTasksReceiptJson(payload), evidence: [] });
    if (resultKind === "canceled") append({ type: "run.aborted", run, reason: "user_cancelled" });
    else append({ type: "phase.changed", run, phase: "finalizing", reason: "done" });
    const outcome = { resultKind, reason: resultKind, completedAt: 5100, finalProjectionId: `p-${resultKind}` };
    append({ type: "run.completed", run, outcome });
    append({ type: "projection.published", run, audience: "final", projectionId: `p-${resultKind}`, projection: { id: `p-${resultKind}`, audience: "final", markdown: resultKind, kind: "final", dedupeKey: `p-${resultKind}` } });
    append({ type: "turn.completed", turn, runId: run.runId, outcome });
    assert.equal(deriveRuntimeV2TurnTasks(aggregate, "zh")[0].statusReason, expectedZh);
    assert.equal(deriveRuntimeV2TurnTasks(aggregate, "en")[0].statusReason, expectedEn);
  }
});

test("normalizeStudioHexStatus preserves applied state for step-by-step checkmarks before terminal completion", () => {
  assert.equal(normalizeStudioHexStatus("applied"), "applied");
  assert.equal(normalizeStudioHexStatus("completed"), "completed");
  assert.equal(normalizeStudioHexStatus("in_progress"), "in_progress");
  assert.equal(normalizeStudioHexStatus("pending"), "pending");
});

test("stale pre-edit advisory update_tasks releases once provider submits post-mutation verification, while explicit unedited targets stay pending", () => {
  const {
    hasPendingRuntimeV2ImplementationTasks,
    decideRuntimeV2ExecutePhaseTransition,
  } = runtime;
  let ordinal = 0;
  let aggregate = null;
  const turn = {
    workspaceKey: "/fixture",
    sessionKey: "/fixture:1",
    sessionEpoch: "epoch-1",
    turnId: "exec-turn-stale-checklist",
    clientSubmissionId: "sub-stale",
  };
  const run = { ...turn, runId: "exec-run-stale-checklist", parentRunId: null, attemptId: "attempt-1" };
  const append = (draft) => {
    aggregate = runtime.transition(aggregate, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: aggregate?.nextSequence || 0,
      eventId: `evt-s-${++ordinal}`,
      at: 4000 + ordinal,
      ...draft,
    });
  };
  append({
    type: "turn.admitted",
    turn,
    strategy: "execute",
    objective: "Implement feature",
    constraints: [],
    acceptanceCriteria: [],
  });
  append({ type: "run.started", run, phase: "acting" });
  const advisoryTasks = {
    tasks: [
      { id: "t1", title: "Implement worker", kind: "change", status: "in_progress" },
      { id: "t2", title: "Verify build", kind: "verify", status: "pending" },
    ],
  };
  append({
    type: "command.scheduled",
    run,
    command: {
      kind: "execute_tool",
      phase: "acting",
      run,
      idempotencyKey: "cmd-adv-tasks",
      payload: { toolName: UPDATE_RUNTIME_V2_TASKS_TOOL_NAME, toolCallId: "call-adv-tasks", arguments: advisoryTasks },
    },
  });
  append({
    type: "tool.completed",
    run,
    idempotencyKey: "cmd-adv-tasks",
    status: "succeeded",
    effectKind: "observation",
    modelContent: executeUpdateTurnTasksReceiptJson(advisoryTasks),
    evidence: [],
  });
  append({
    type: "command.scheduled",
    run,
    command: {
      kind: "execute_tool",
      phase: "acting",
      run,
      idempotencyKey: "cmd-mut",
      payload: { toolName: "write_file", toolCallId: "call-mut", arguments: { path: "src/worker.py" } },
    },
  });
  append({
    type: "tool.completed",
    run,
    idempotencyKey: "cmd-mut",
    status: "succeeded",
    effectKind: "workspace_change",
    evidence: [{ id: "M1", kind: "mutation", target: "src/worker.py", version: `sha256-${"b".repeat(64)}` }],
  });
  assert.equal(hasPendingRuntimeV2ImplementationTasks(aggregate), true);

  append({
    type: "command.scheduled",
    run,
    command: { kind: "request_model", phase: "acting", run, idempotencyKey: "req-verify", payload: { mode: "execute" } },
  });
  append({
    type: "provider.responded",
    run,
    idempotencyKey: "req-verify",
    result: {
      visibleText: "",
      toolCalls: [{ id: "call-check", name: "run_command", arguments: { command: "cargo check 2>&1 | tail -20" } }],
      diagnostics: [],
    },
  });
  append({
    type: "command.scheduled",
    run,
    command: {
      kind: "execute_tool",
      phase: "acting",
      run,
      idempotencyKey: "cmd-check",
      payload: { toolName: "run_command", toolCallId: "call-check", arguments: { command: "cargo check 2>&1 | tail -20" } },
    },
  });
  append({
    type: "tool.completed",
    run,
    idempotencyKey: "cmd-check",
    status: "succeeded",
    evidence: [{ id: "T1", kind: "tool", target: "cargo check 2>&1 | tail -20", version: `sha256-${"d".repeat(64)}` }],
  });
  assert.equal(hasPendingRuntimeV2ImplementationTasks(aggregate), false);
  assert.deepEqual(
    decideRuntimeV2ExecutePhaseTransition(aggregate, { isMutationToolName: (name) => name === "write_file" }),
    { from: "acting", to: "validating", reason: "mutation_committed" },
  );

  // Explicit unedited target stays pending even after provider proposes a check.
  const targetedTasks = {
    tasks: [
      { id: "t1", title: "Update UI", kind: "change", targets: ["src/missing.tsx"], status: "pending" },
    ],
  };
  append({
    type: "command.scheduled",
    run,
    command: {
      kind: "execute_tool",
      phase: "acting",
      run,
      idempotencyKey: "cmd-tgt-tasks",
      payload: { toolName: UPDATE_RUNTIME_V2_TASKS_TOOL_NAME, toolCallId: "call-tgt-tasks", arguments: targetedTasks },
    },
  });
  append({
    type: "tool.completed",
    run,
    idempotencyKey: "cmd-tgt-tasks",
    status: "succeeded",
    effectKind: "observation",
    modelContent: executeUpdateTurnTasksReceiptJson(targetedTasks),
    evidence: [],
  });
  append({
    type: "command.scheduled",
    run,
    command: {
      kind: "execute_tool",
      phase: "acting",
      run,
      idempotencyKey: "cmd-mut-2",
      payload: { toolName: "write_file", toolCallId: "call-mut-2", arguments: { path: "src/worker.py" } },
    },
  });
  append({
    type: "tool.completed",
    run,
    idempotencyKey: "cmd-mut-2",
    status: "succeeded",
    effectKind: "workspace_change",
    evidence: [{ id: "M2", kind: "mutation", target: "src/worker.py", version: `sha256-${"c".repeat(64)}` }],
  });
  append({
    type: "command.scheduled",
    run,
    command: { kind: "request_model", phase: "acting", run, idempotencyKey: "req-verify-2", payload: { mode: "execute" } },
  });
  append({
    type: "provider.responded",
    run,
    idempotencyKey: "req-verify-2",
    result: {
      visibleText: "",
      toolCalls: [{ id: "call-check-2", name: "run_command", arguments: { command: "cargo check" } }],
      diagnostics: [],
    },
  });
  assert.equal(hasPendingRuntimeV2ImplementationTasks(aggregate), true);
});

test("a focused task cannot erase a blocker or inflate the completion bar", () => {
  const statuses = ["completed", "applied", "blocked", "partial", "failed", "needs_attention", "skipped", "canceled", "no_change"];
  const tasks = statuses.map(status => ({ id: status, text: status, status }));
  for (const currentPlanTaskId of statuses) {
    const model = buildTurnTaskProgressModel({ tasks, currentPlanTaskId, isLive: true });
    assert.deepEqual(model.items.map(item => item.status), statuses);
    assert.equal(model.completedCount, 1);
    assert.equal(model.progressPercent, 11);
    assert.equal(model.skippedCount, 1);
    assert.equal(model.attentionCount, 1);
    assert.equal(normalizeStudioHexStatus(currentPlanTaskId), currentPlanTaskId);
  }
  const allApplied = buildTurnTaskProgressModel({ tasks: [tasks[1]], turnStatus: "partial" });
  assert.equal(allApplied.progressPercent, 0);
  assert.equal(allApplied.overallStatus, "applied");
});

test("validateRuntimeV2TurnTasksSubmission omits clean external absolute paths on non-change steps while keeping change and traversal boundaries strict", () => {
  const mixedInspect = validateRuntimeV2TurnTasksSubmission({
    tasks: [{
      id: "t1",
      title: "Inspect workspace and external timeline",
      kind: "inspect",
      status: "completed",
      targets: ["src/helpers.ts", "/Users/someone/PodCraftProjects/proj/project.timeline.json"],
    }],
  }, { workspaceRoot: "/workspace/repo" });
  assert.equal(mixedInspect.ok, true);
  assert.deepEqual(mixedInspect.tasks[0].targets, ["src/helpers.ts"]);

  const externalOnlyInspect = validateRuntimeV2TurnTasksSubmission({
    tasks: [{
      id: "t1",
      title: "Inspect external artifact",
      kind: "inspect",
      status: "completed",
      targets: ["/Users/someone/PodCraftProjects/proj/project.timeline.json"],
    }],
  }, { workspaceRoot: "/workspace/repo" });
  assert.equal(externalOnlyInspect.ok, true);
  assert.equal(externalOnlyInspect.tasks[0].targets, undefined);

  const inWorkspaceAbs = validateRuntimeV2TurnTasksSubmission({
    tasks: [{
      id: "t1",
      title: "Edit file",
      kind: "change",
      status: "in_progress",
      targets: ["/workspace/repo/src/helpers.ts"],
    }],
  }, { workspaceRoot: "/workspace/repo" });
  assert.equal(inWorkspaceAbs.ok, true);
  assert.deepEqual(inWorkspaceAbs.tasks[0].targets, ["src/helpers.ts"]);

  assert.equal(validateRuntimeV2TurnTasksSubmission({
    tasks: [{
      id: "t1",
      title: "Edit external",
      kind: "change",
      status: "in_progress",
      targets: ["/Users/someone/external.ts"],
    }],
  }, { workspaceRoot: "/workspace/repo" }).ok, false);

  assert.equal(validateRuntimeV2TurnTasksSubmission({
    tasks: [{
      id: "t1",
      title: "Traversal",
      kind: "inspect",
      status: "completed",
      targets: ["/Users/someone/../secret.json"],
    }],
  }, { workspaceRoot: "/workspace/repo" }).ok, false);
});
