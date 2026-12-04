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

test("deriveRuntimeV2TurnTasks replays update_tasks receipts and settles active tasks on terminal success", () => {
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
  assert.deepEqual(finishedTasks.map((t) => t.status), ["completed", "completed", "completed"]);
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
