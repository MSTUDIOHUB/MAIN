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
  transpiledModuleCache.set(normalizedPath, module.exports);
  return module.exports;
}

const runtimeTools = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/runtimeTools.ts"));
const turnEvents = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/turnEvents.ts"));
const toolFeedbackEnvelope = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/toolFeedbackEnvelope.ts"));

const {
  planRuntimeToolCall,
  initialLifecycleStateForPlanAction,
} = runtimeTools;
const {
  MAIN_THREAD_EVENT_SCHEMA_VERSION,
  withEventSchema,
  appendRuntimeEvent,
  appendRuntimeEventWithResult,
  isRunBoundaryEvent,
  isRunTerminalEvent,
  isTerminalTurnEvent,
  normalizePersistedMainThreadEvent,
} = turnEvents;
const {
  TOOL_FEEDBACK_ENVELOPE_PREFIX,
  formatToolFeedbackEnvelope,
  parseToolFeedbackEnvelope,
} = toolFeedbackEnvelope;

const defaultToolPolicy = {
  autoExecuteRiskLevels: ["read_only", "external_read"],
  approvalRequiredRiskLevels: [
    "local_file_read",
    "workspace_write",
    "shell",
    "external_write",
    "browser_control",
    "destructive",
  ],
  disabledRiskLevels: [],
};

function createPlanInput(overrides = {}) {
  return {
    toolCall: { id: "call-default", name: "read_file", arguments: JSON.stringify({ path: "src/App.tsx" }) },
    workspace: "/Users/michael/Documents/GitHub/MAIN",
    availableToolNames: new Set(["read_file", "write_file"]),
    capabilityRegistry: { tools: {}, policy: defaultToolPolicy },
    toolPermissionPolicy: defaultToolPolicy,
    approvedLocalFileReadPaths: [],
    workflowMode: "edit",
    runtimeIntent: "execute",
    isPlanApproved: false,
    planTaskCount: 0,
    getToolTarget: (_name, args) => String(args.path || args.command || ""),
    isPreApprovalPlanDraftWrite: (name, args) =>
      name === "write_file" && String(args.path || "").replace(/\\/g, "/").toLowerCase().includes(".main/plans/plan.md"),
    isExecutionPlanArtifactWrite: (name, args) =>
      name === "write_file" && String(args.path || "").replace(/\\/g, "/").toLowerCase().includes(".main/plans/tasks.md"),
    isTasksPlanWrite: (name, args) =>
      name === "write_file" && String(args.path || "").replace(/\\/g, "/").toLowerCase().endsWith("/tasks.md"),
    ...overrides,
  };
}

test("thread event helpers stamp schema, detect terminal events, and keep ring buffer", () => {
  const started = withEventSchema({
    type: "turn.started",
    threadId: "thread-1",
    turnId: "turn-1",
    timestampMs: 1,
  });
  assert.equal(started.schemaVersion, MAIN_THREAD_EVENT_SCHEMA_VERSION);
  assert.equal(isTerminalTurnEvent(started), false);

  const completed = withEventSchema({
    type: "turn.completed",
    threadId: "thread-1",
    turnId: "turn-1",
    timestampMs: 2,
  });
  assert.equal(isTerminalTurnEvent(completed), true);

  const normalizedLegacyFailure = normalizePersistedMainThreadEvent({
    schemaVersion: 1,
    type: "turn.failed",
    threadId: "thread-1",
    turnId: "turn-2",
    timestampMs: 3,
    error: { message: "boom" },
  });
  assert.equal(normalizedLegacyFailure.type, "turn.completed");
  assert.equal(normalizedLegacyFailure.schemaVersion, MAIN_THREAD_EVENT_SCHEMA_VERSION);
  assert.equal(normalizedLegacyFailure.resultKind, "error");
  assert.equal(isTerminalTurnEvent(normalizedLegacyFailure), true);
  assert.throws(
    () => withEventSchema({
      type: "turn.failed",
      threadId: "thread-1",
      turnId: "turn-rejected",
      timestampMs: 3,
      error: { message: "live failure events are forbidden" },
    }),
    /legacy persisted event/,
  );

  const buffered = appendRuntimeEvent(
    appendRuntimeEvent(
      appendRuntimeEvent([], started, 2),
      completed,
      2,
    ),
    normalizedLegacyFailure,
    2,
  );
  assert.equal(buffered.length, 2);
  assert.deepEqual(
    buffered.map((event) => event.type),
    ["turn.completed", "turn.completed"],
  );

  const threadStarted = withEventSchema({
    type: "thread.started",
    threadId: "thread-1",
    timestampMs: 0,
  });
  const preservedThread = [started, completed, normalizedLegacyFailure].reduce(
    (events, event) => appendRuntimeEvent(events, event, 2),
    appendRuntimeEvent([], threadStarted, 2),
  );
  assert.deepEqual(preservedThread.map((event) => event.type), ["thread.started", "turn.completed"]);
  assert.equal(appendRuntimeEvent(preservedThread, threadStarted, 2), preservedThread);

  const slash = withEventSchema({
    type: "slash.command.started",
    threadId: "thread-1",
    turnId: "turn-1",
    timestampMs: 4,
    command: "/help",
    executionMode: "local_fast",
  });
  assert.equal(slash.type, "slash.command.started");

  const alias = withEventSchema({
    type: "path_alias_hit",
    threadId: "thread-1",
    turnId: "turn-1",
    timestampMs: 5,
    tool: "read_file",
    field: "path",
    from: ".claude/rules/project.md",
    to: ".MAIN/rules/project.md",
    rule: "docs",
  });
  assert.equal(alias.type, "path_alias_hit");
});

test("runtime event reducer allows a paused run to conclude and keeps one conclusion per turn", () => {
  const paused = withEventSchema({
    type: "run.paused",
    threadId: "thread-1",
    turnId: "turn-1",
    runId: "run-1",
    parentRunId: null,
    timestampMs: 1,
    reason: "awaiting_input",
    message: "choose",
  });
  const completedSameRun = withEventSchema({
    type: "run.completed",
    threadId: "thread-1",
    turnId: "turn-1",
    runId: "run-1",
    parentRunId: null,
    timestampMs: 2,
  });
  const completedTurn = withEventSchema({
    type: "turn.completed",
    threadId: "thread-1",
    turnId: "turn-1",
    timestampMs: 3,
  });
  const failedSameTurn = normalizePersistedMainThreadEvent({
    type: "turn.failed",
    threadId: "thread-1",
    turnId: "turn-1",
    timestampMs: 4,
    error: { message: "late failure" },
  });
  const events = [completedSameRun, completedTurn, failedSameTurn].reduce(
    (current, event) => appendRuntimeEvent(current, event),
    appendRuntimeEvent([], paused),
  );
  assert.deepEqual(events.map((event) => event.type), ["run.paused", "run.completed", "turn.completed"]);
});

test("runtime terminal appends distinguish commit, replay, and semantic conflict", () => {
  const completedWithError = withEventSchema({
    type: "run.completed",
    threadId: "thread-terminal-contract",
    turnId: "turn-terminal-contract",
    runId: "run-terminal-contract",
    parentRunId: null,
    timestampMs: 1,
    resultKind: "error",
    summary: "The task concluded with an execution error.",
  });
  assert.equal(isRunTerminalEvent(completedWithError), true);

  const committed = appendRuntimeEventWithResult([], completedWithError);
  assert.equal(committed.disposition, "committed");
  assert.deepEqual(committed.events, [completedWithError]);

  const replay = appendRuntimeEventWithResult(committed.events, withEventSchema({
    ...completedWithError,
    timestampMs: 2,
    summary: "Equivalent replay with different presentation text.",
  }));
  assert.equal(replay.disposition, "idempotent");
  assert.equal(replay.events, committed.events);
  assert.equal(replay.existingEvent, completedWithError);

  const conflictingResult = appendRuntimeEventWithResult(committed.events, withEventSchema({
    ...completedWithError,
    timestampMs: 3,
    resultKind: "success",
  }));
  assert.equal(conflictingResult.disposition, "conflict");
  assert.equal(conflictingResult.events, committed.events);

  const legacyFailed = normalizePersistedMainThreadEvent({
    type: "run.failed",
    threadId: "thread-legacy",
    turnId: "turn-legacy",
    runId: "run-legacy",
    parentRunId: null,
    timestampMs: 4,
    error: { message: "persisted legacy failure" },
  });
  assert.equal(legacyFailed.type, "run.completed");
  assert.equal(legacyFailed.resultKind, "error");
  assert.equal(isRunTerminalEvent(legacyFailed), true);

  const aborted = withEventSchema({
    type: "run.aborted",
    threadId: "thread-aborted",
    turnId: "turn-aborted",
    runId: "run-aborted",
    parentRunId: null,
    timestampMs: 5,
    reason: "user_cancelled",
  });
  assert.equal(isRunTerminalEvent(aborted), false);
  assert.equal(isRunBoundaryEvent(aborted), true);
  const canceledConclusion = withEventSchema({
    type: "run.completed",
    threadId: "thread-aborted",
    turnId: "turn-aborted",
    runId: "run-aborted",
    parentRunId: null,
    timestampMs: 6,
    resultKind: "canceled",
  });
  const canceledSequence = appendRuntimeEventWithResult(
    appendRuntimeEventWithResult([], aborted).events,
    canceledConclusion,
  );
  assert.equal(canceledSequence.disposition, "committed");
  assert.deepEqual(canceledSequence.events.map((event) => event.type), ["run.aborted", "run.completed"]);

  for (const resultKind of ["success", "partial", "blocked", "error", "canceled"]) {
    const turn = withEventSchema({
      type: "turn.completed",
      threadId: `thread-${resultKind}`,
      turnId: `turn-${resultKind}`,
      timestampMs: 6,
      resultKind,
    });
    assert.equal(turn.resultKind, resultKind);
    assert.equal(isTerminalTurnEvent(turn), true);
  }
});

test("tool feedback envelope v1 supports parse/format roundtrip", () => {
  const formatted = formatToolFeedbackEnvelope({
    status: "cached",
    toolCallId: "call-123",
    tool: "read_file",
    target: "src/App.tsx",
    content: "FILE_UNCHANGED_STUB: reuse prior read",
    summary: "Reused cached read result.",
    hints: ["Open another file range if needed."],
  });
  assert.match(formatted, new RegExp(`^\\${TOOL_FEEDBACK_ENVELOPE_PREFIX}`));

  const parsed = parseToolFeedbackEnvelope(formatted);
  assert.ok(parsed);
  assert.equal(parsed.envelope.version, 1);
  assert.equal(parsed.envelope.status, "cached");
  assert.equal(parsed.envelope.tool_call_id, "call-123");
  assert.equal(parsed.envelope.tool, "read_file");
  assert.equal(parsed.envelope.target, "src/App.tsx");
  assert.equal(parsed.body, "FILE_UNCHANGED_STUB: reuse prior read");

  assert.equal(parseToolFeedbackEnvelope("plain-text"), null);
});

test("tool feedback envelope v1 supports no_effect_mutation status", () => {
  const formatted = formatToolFeedbackEnvelope({
    status: "no_effect_mutation",
    toolCallId: "call-999",
    tool: "apply_text_edits",
    target: "Assets/Scripts/Player.cs",
    content: "NO_EFFECT_MUTATION: apply_text_edits reported success but no file change.",
  });
  const parsed = parseToolFeedbackEnvelope(formatted);
  assert.ok(parsed);
  assert.equal(parsed.envelope.status, "no_effect_mutation");
});
