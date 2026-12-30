import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader({ "../../lib/ipc": {}, "../../lib/toolExecutor": {} });
const { ensureVersionedReadFileResultForModel } = load("src/lib/readFileWindow.ts");
const { sha256Hex } = load("src/lib/sha256.ts");
const { providerModeInstruction } = load("src/store/runtimeV2/executionProviderInstruction.ts");
const { recordLiveRuntimeV2ProviderResult } = load("src/store/runtimeV2/executionProviderHistory.ts");
const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
const { prepareRuntimeV2DecisionInstruction } = load("src/store/runtimeV2/executionNextRequestBudget.ts");
const { buildRuntimeV2MilestoneProjection } = load("src/lib/runtime-v2/projection.ts");
const { isRuntimeV2MilestoneCommentaryDue } = load("src/lib/runtime-v2/progressCommentary.ts");

const run = {
  sessionKey: "/tmp/ws:1",
  sessionEpoch: "e1",
  turnId: "t-comm",
  runId: "r-comm",
  parentRunId: null,
  attemptId: "a1",
};

const readTool = {
  type: "function",
  function: { name: "read_file", description: "read", parameters: { type: "object", properties: {} } },
};
const editTool = {
  type: "function",
  function: { name: "replace_in_file", description: "edit", parameters: { type: "object", properties: {} } },
};
const tasksTool = {
  type: "function",
  function: { name: "update_tasks", description: "tasks", parameters: { type: "object", properties: {} } },
};
const contractTool = {
  type: "function",
  function: { name: "record_execution_contract", description: "contract", parameters: { type: "object", properties: {} } },
};

function makeAggregate(events = [], overrides = {}) {
  return {
    turn: { workspaceKey: "/tmp/ws", sessionKey: run.sessionKey, turnId: run.turnId },
    run: { identity: run, status: "running" },
    strategy: "execute",
    phase: "observing",
    objective: {
      text: "Fix subtitle truncation",
      acceptanceCriteria: ["Subtitle shows the full sentence"],
      completionRequirement: { kind: "workspace_change" },
    },
    events,
    evidence: [],
    subagents: [],
    scheduledCommands: [],
    completedCommands: [],
    pendingToolCalls: [],
    ...overrides,
  };
}

function readEvents(paths) {
  const events = [];
  let seq = 1;
  for (const path of paths) {
    const callId = `call-read-${seq}`;
    const idempotencyKey = `cmd-read-${seq}`;
    const version = `sha256-${sha256Hex(path)}`;
    const body = `export const file = ${JSON.stringify(path)};\n`;
    events.push({
      type: "command.scheduled",
      sequence: seq++,
      run,
      command: {
        kind: "execute_tool",
        phase: "observing",
        idempotencyKey,
        run,
        payload: { toolName: "read_file", toolCallId: callId, arguments: { path } },
      },
    });
    events.push({
      type: "tool.completed",
      sequence: seq++,
      run,
      idempotencyKey,
      status: "succeeded",
      modelContent: ensureVersionedReadFileResultForModel(path, body, version),
      evidence: [{ id: `E${seq}`, kind: "source", target: path, version }],
    });
  }
  return events;
}

function decisionBase(aggregate, overrides = {}) {
  return {
    command: {
      kind: "request_model",
      idempotencyKey: "req-next",
      run,
      phase: "observing",
      payload: { mode: "execute" },
    },
    aggregate,
    tools: [readTool, editTool, tasksTool, contractTool],
    sourceOnlyFrontier: false,
    actionWindow: null,
    preferredValidation: "",
    approvedPlan: null,
    editorInstruction: "",
    editorDiagnosticRepair: false,
    projectValidationReceipt: "",
    executionContract: null,
    executionContractAdvance: { required: false, pendingTargets: [] },
    validationCorrection: { active: false },
    projectValidationCommands: [],
    structuredActionRequired: false,
    phaseLanguage: "zh",
    gameViewInstruction: () => "",
    ...overrides,
  };
}

test("providerModeInstruction appends language anchor to progress prompts when phaseLanguage is set", () => {
  const baseSurface = {
    hasReadFile: true,
    hasMutation: true,
    hasSpawnSubagent: false,
    hasWaitSubagents: false,
  };
  const zhSurface = { ...baseSurface, phaseLanguage: "zh" };
  const execCmd = { kind: "request_model", payload: { mode: "execute" } };
  const analyzeCmd = { kind: "request_model", payload: { mode: "analyze" } };

  // Opening, milestone, blocker, and analyze opening keep English bases and append Simplified Chinese hint.
  const execOpening = providerModeInstruction(execCmd, "", { ...zhSurface, openingProgressDue: true });
  assert.match(execOpening, /At the start of execution, briefly state in 1-2 sentences/);
  assert.match(execOpening, /进展说明默认使用简体中文。/);

  const milestone = providerModeInstruction(execCmd, "", { ...zhSurface, milestoneProgressDue: true });
  assert.match(milestone, /At this phase transition or milestone, briefly state in 1-2 sentences/);
  assert.match(milestone, /进展说明默认使用简体中文。/);

  const blocker = providerModeInstruction(execCmd, "", { ...zhSurface, priorActionBlocked: true });
  assert.match(blocker, /For a significant blocker or change of approach/);
  assert.match(blocker, /进展说明默认使用简体中文。/);

  const analyzeOpening = providerModeInstruction(analyzeCmd, "", { ...zhSurface, openingProgressDue: true });
  assert.match(analyzeOpening, /If you need read-only tools before answering/);
  assert.match(analyzeOpening, /进展说明默认使用简体中文。/);

  // Without phaseLanguage, existing guidance text remains unchanged.
  const withoutLang = providerModeInstruction(execCmd, "", { ...baseSurface, openingProgressDue: true });
  assert.doesNotMatch(withoutLang, /进展说明默认使用简体中文。|Default to English for progress updates\./);
});

test("recordLiveRuntimeV2ProviderResult suppresses mismatched commentary before assistant(tool_calls), preserves native replay, and keeps milestone due", () => {
  const live = createRuntimeV2LiveExecutionState();
  live.messages.push({ role: "user", content: "修复预览字幕截断问题" });
  const logs = [];
  const ports = {
    live,
    context: { phaseLanguage: "zh", runWorkspace: "/tmp/ws" },
    logStoreEvent: (name, data) => logs.push({ name, data }),
  };
  const command = {
    kind: "request_model",
    phase: "observing",
    idempotencyKey: "req-drift",
    run,
    payload: { mode: "execute" },
  };
  const englishText = "The root cause of the issue has been confirmed in sentence-to-display.ts because commas split Chinese long sentences clause by clause.";
  const nativeReplay = {
    content: englishText,
    toolCalls: [{ id: "tc-1", name: "replace_in_file", arguments: "{\"path\":\"a.ts\"}" }],
  };
  const rawResult = {
    visibleText: englishText,
    commentary: englishText,
    toolCalls: [{ id: "tc-1", name: "replace_in_file", arguments: { path: "a.ts" } }],
    diagnostics: [],
    providerAssistantReplay: nativeReplay,
  };

  const recorded = recordLiveRuntimeV2ProviderResult(ports, command, rawResult, [editTool], "native_auto", false);

  // Suppressed from ledgerResult while preserving toolCalls & replay.
  assert.equal(recorded.visibleText, "");
  assert.equal(recorded.commentary, "");
  assert.equal(recorded.toolCalls.length, 1);
  assert.equal(recorded.providerAssistantReplay, rawResult.providerAssistantReplay);

  // Telemetry logged language suppression and filtered route.
  const suppressedLog = logs.find(entry => entry.name === "runtime_v2_commentary_language_suppressed");
  assert.ok(suppressedLog);
  assert.equal(suppressedLog.data.targetLanguage, "zh");
  assert.equal(suppressedLog.data.detectedLanguage, "en");
  const resultLog = logs.find(entry => entry.name === "runtime_v2_provider_result");
  assert.equal(resultLog.data.commentaryChars, undefined);
  assert.equal(resultLog.data.feedbackRoute, "filtered");

  // Context anchor MUST precede assistant(tool_calls) — tail must be assistant(tool_calls)!
  assert.equal(live.messages.length, 3);
  assert.equal(live.messages[1].role, "system");
  assert.equal(
    live.messages[1].content,
    "[runtime-v2 context: language-contract]\n进展说明默认使用简体中文。",
  );
  assert.equal(live.messages[2].role, "assistant");
  assert.ok(live.messages[2].tool_calls?.length === 1);

  // Milestone projection returns null so isRuntimeV2MilestoneCommentaryDue stays true.
  const respondedEvt = {
    type: "provider.responded",
    sequence: 10,
    run,
    idempotencyKey: command.idempotencyKey,
    result: recorded,
  };
  const aggregate = makeAggregate([
    { type: "phase.changed", sequence: 9, run, phase: "acting", reason: "pending_mutation_call" },
    respondedEvt,
  ]);
  assert.equal(buildRuntimeV2MilestoneProjection(aggregate, respondedEvt, "m-1"), null);
  assert.equal(isRuntimeV2MilestoneCommentaryDue(aggregate), true);

  // Next turn trailing recency reminder carries the language anchor when commentaryLanguageReminder is true.
  const nextMsg = prepareRuntimeV2DecisionInstruction(
    decisionBase(aggregate, { commentaryLanguageReminder: true }),
  )([]);
  assert.match(nextMsg.content, /进展说明默认使用简体中文。/);
});

test("recordLiveRuntimeV2ProviderResult preserves Chinese commentary without inserting language-contract anchor", () => {
  const live = createRuntimeV2LiveExecutionState();
  live.messages.push({ role: "user", content: "修复预览字幕截断问题" });
  const logs = [];
  const ports = {
    live,
    context: { phaseLanguage: "zh", runWorkspace: "/tmp/ws" },
    logStoreEvent: (name, data) => logs.push({ name, data }),
  };
  const command = {
    kind: "request_model",
    phase: "observing",
    idempotencyKey: "req-zh",
    run,
    payload: { mode: "execute" },
  };
  const zhText = "根因已确认：逗号被当作断句边界，导致长句被截断。下一步改为按整句边界分页。";
  const recorded = recordLiveRuntimeV2ProviderResult(
    ports,
    command,
    {
      visibleText: zhText,
      commentary: zhText,
      toolCalls: [{ id: "tc-zh", name: "replace_in_file", arguments: { path: "a.ts" } }],
      diagnostics: [],
    },
    [editTool],
    "native_auto",
    false,
  );
  assert.equal(recorded.visibleText, zhText);
  assert.equal(logs.some(entry => entry.name === "runtime_v2_commentary_language_suppressed"), false);
  assert.equal(
    live.messages.some(msg => typeof msg.content === "string" && msg.content.includes("[runtime-v2 context: language-contract]")),
    false,
  );
  const respondedEvt = {
    type: "provider.responded",
    sequence: 10,
    run,
    idempotencyKey: command.idempotencyKey,
    result: recorded,
  };
  const milestone = buildRuntimeV2MilestoneProjection(makeAggregate([respondedEvt]), respondedEvt, "m-zh");
  assert.ok(milestone);
  assert.equal(milestone.audience, "chat_milestone");
  assert.equal(milestone.markdown, zhText);
});

test("pending-change reminder asks for update_tasks (and contract when parallel-eligible) after >= 2 reads without overriding read_unread_then_retry", () => {
  // 0-1 reads: concise default prompt without repeating update_tasks.
  const oneReadAgg = makeAggregate(readEvents(["src/a.ts"]));
  const oneReadMsg = prepareRuntimeV2DecisionInstruction(decisionBase(oneReadAgg))([]);
  assert.match(oneReadMsg.content, /用户要求的修改还未落地。已有信息足以确定下一步改动时，就动手实施并验证。/);
  assert.doesNotMatch(oneReadMsg.content, /先用 update_tasks 列出目标与验收项/);

  // >= 2 reads, prior response consumed checklistGuidance, no update_tasks / executionContract:
  // (a) with automatic parallel capacity + contract tool
  const twoReads = readEvents(["src/a.ts", "src/b.ts"]);
  const multiReadAgg = makeAggregate([
    ...twoReads,
    {
      type: "provider.responded",
      sequence: 20,
      run,
      idempotencyKey: "earlier-req",
      result: { toolCalls: [{ id: "tc-earlier", name: "read_file", arguments: { path: "src/b.ts" } }], diagnostics: [] },
    },
  ]);
  const parallelMsg = prepareRuntimeV2DecisionInstruction(
    decisionBase(multiReadAgg, {
      command: {
        kind: "request_model",
        idempotencyKey: "req-parallel",
        run,
        phase: "observing",
        payload: {
          mode: "execute",
          automaticDelegation: true,
          remainingSubagentCapacity: 3,
          collaborationRequestMode: "parallel",
        },
      },
    }),
  )([]);
  assert.match(parallelMsg.content, /先用 update_tasks 列出目标与验收项（需并行修改多个独立文件时先调用 record_execution_contract）/);

  // (b) without parallel delegation -> update_tasks only
  const serialMsg = prepareRuntimeV2DecisionInstruction(
    decisionBase(multiReadAgg, {
      command: {
        kind: "request_model",
        idempotencyKey: "req-serial",
        run,
        phase: "observing",
        payload: {
          mode: "execute",
          automaticDelegation: true,
          remainingSubagentCapacity: 3,
          collaborationRequestMode: "serialized",
        },
      },
    }),
  )([]);
  assert.match(serialMsg.content, /先用 update_tasks 列出目标与验收项再动手实施并验证/);
  assert.doesNotMatch(serialMsg.content, /先调用 record_execution_contract/);

  // (c) when contractRejectionRepair === "read_unread_then_retry", suppress pending-change implement nudge
  const repairMsg = prepareRuntimeV2DecisionInstruction(
    decisionBase(multiReadAgg, {
      command: {
        kind: "request_model",
        idempotencyKey: "req-repair",
        run,
        phase: "observing",
        payload: {
          mode: "execute",
          automaticDelegation: true,
          remainingSubagentCapacity: 3,
          collaborationRequestMode: "parallel",
          contractRejectionRepair: "read_unread_then_retry",
        },
      },
    }),
  )([]);
  assert.doesNotMatch(repairMsg.content, /用户要求的修改还未落地/);

  // (d) once update_tasks is recorded (turnTasksAnchor exists), revert to concise default prompt
  const withTasksAgg = makeAggregate([
    ...multiReadAgg.events,
    {
      type: "command.scheduled",
      sequence: 21,
      run,
      command: {
        kind: "execute_tool",
        phase: "observing",
        idempotencyKey: "cmd-tasks",
        run,
        payload: {
          toolName: "update_tasks",
          toolCallId: "tc-tasks",
          arguments: { tasks: [{ id: "t1", title: "Fix A", kind: "change", status: "in_progress", targets: ["src/a.ts"] }] },
        },
      },
    },
    {
      type: "tool.completed",
      sequence: 22,
      run,
      idempotencyKey: "cmd-tasks",
      status: "succeeded",
      evidence: [],
      modelContent: JSON.stringify({
        status: "tasks_updated",
        schemaVersion: "runtime-v2-turn-tasks.v1",
        tasks: [{ id: "t1", title: "Fix A", kind: "change", status: "in_progress", targets: ["src/a.ts"] }],
      }),
    },
  ]);
  const withTasksMsg = prepareRuntimeV2DecisionInstruction(
    decisionBase(withTasksAgg, {
      command: {
        kind: "request_model",
        idempotencyKey: "req-after-tasks",
        run,
        phase: "observing",
        payload: {
          mode: "execute",
          automaticDelegation: true,
          remainingSubagentCapacity: 3,
          collaborationRequestMode: "parallel",
        },
      },
    }),
  )([]);
  assert.match(withTasksMsg.content, /用户要求的修改还未落地。已有信息足以确定下一步改动时，就动手实施并验证。/);
  assert.doesNotMatch(withTasksMsg.content, /先用 update_tasks 列出目标与验收项/);
});
