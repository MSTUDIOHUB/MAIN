import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const workspaceRoot = process.cwd();
const moduleCache = new Map();

function loadTranspiledModuleSync(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (moduleCache.has(normalizedPath)) return moduleCache.get(normalizedPath);
  const source = fsSync.readFileSync(normalizedPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: normalizedPath,
  }).outputText;
  const module = { exports: {} };
  moduleCache.set(normalizedPath, module.exports);
  const localRequire = createRequire(normalizedPath);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      for (const candidate of [basePath, `${basePath}.ts`, `${basePath}.tsx`, path.join(basePath, "index.ts")]) {
        if (!fsSync.existsSync(candidate)) continue;
        if (candidate.endsWith(".ts") || candidate.endsWith(".tsx")) return loadTranspiledModuleSync(candidate);
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", transpiled)(module.exports, module, runtimeRequire);
  moduleCache.set(normalizedPath, module.exports);
  return module.exports;
}

const {
  isWorkPlanMilestoneBlock,
  isTurnInterimFeedbackBlock,
  normalizeCapsuleFeedbackMarkdown,
  shouldStreamCommentaryInCapsule,
  collectTurnModelFeedbackHistory,
  buildCapsuleDisplayProjection,
  capsuleReceiptStatus,
  capsuleToolResultStatus,
  pendingCapsuleReply,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/capsuleModelFeedback.ts"));
const { collectCapsuleExecutionHistory } = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/capsuleExecutionHistory.ts"));

test("identifies work-plan milestones separately from interim model feedback blocks", () => {
  const workPlanBlock = {
    id: 1,
    turnId: "turn-1",
    type: "agent",
    visibility: "assistant_update",
    runtimeProjectionKey: "work-plan:plan-1:1:abc:def",
    content: "### 实施计划已准备好",
  };
  const turnScopedWorkPlan = {
    ...workPlanBlock,
    id: 2,
    runtimeProjectionKey: "turn-1:work-plan:plan-1:1",
  };
  const legacyHeadingWorkPlan = {
    id: 5,
    turnId: "turn-1",
    type: "agent",
    visibility: "assistant_update",
    content: "### 实施计划已准备好\n\n已绑定可信证据。",
  };
  const legacyEnglishWorkPlan = {
    id: 6,
    turnId: "turn-1",
    type: "agent",
    visibility: "assistant_update",
    content: "### Implementation Plan Ready\n\nEvidence bound.",
  };
  const interimFeedback = {
    id: 3,
    turnId: "turn-1",
    type: "agent",
    visibility: "assistant_update",
    runtimeProjectionKey: "turn-1:provider-commentary:cmd-1",
    content: "我要先读取一下文件搜集现有问题。",
  };
  const questionBlock = {
    ...interimFeedback,
    id: 4,
    options: [{ label: "继续", value: "continue" }],
    choiceRequest: { requestId: "req-1" },
  };

  assert.equal(isWorkPlanMilestoneBlock(workPlanBlock), true);
  assert.equal(isWorkPlanMilestoneBlock(turnScopedWorkPlan), true);
  assert.equal(isWorkPlanMilestoneBlock(legacyHeadingWorkPlan), true);
  assert.equal(isWorkPlanMilestoneBlock(legacyEnglishWorkPlan), true);
  assert.equal(isWorkPlanMilestoneBlock(interimFeedback), false);

  assert.equal(isTurnInterimFeedbackBlock(workPlanBlock, "turn-1"), false);
  assert.equal(isTurnInterimFeedbackBlock(turnScopedWorkPlan, "turn-1"), false);
  assert.equal(isTurnInterimFeedbackBlock(legacyHeadingWorkPlan, "turn-1"), false);
  assert.equal(isTurnInterimFeedbackBlock(legacyEnglishWorkPlan, "turn-1"), false);
  assert.equal(isTurnInterimFeedbackBlock(questionBlock, "turn-1"), false);
  assert.equal(isTurnInterimFeedbackBlock({ ...interimFeedback, hiddenProcess: true }, "turn-1"), false);
  assert.equal(isTurnInterimFeedbackBlock({ ...interimFeedback, archivedProposal: true }, "turn-1"), false);
  assert.equal(isTurnInterimFeedbackBlock({ ...interimFeedback, audience: "internal" }, "turn-1"), false);
  assert.equal(isTurnInterimFeedbackBlock(interimFeedback, "turn-2"), false);
  assert.equal(isTurnInterimFeedbackBlock(interimFeedback, "turn-1"), true);
});

test("normalizes legacy single-bullet checkpoint lines while preserving multi-line markdown", () => {
  assert.equal(
    normalizeCapsuleFeedbackMarkdown("- 已确认问题所在，继续排查 **ChatArea.tsx**。", true),
    "已确认问题所在，继续排查 **ChatArea.tsx**。",
  );
  assert.equal(
    normalizeCapsuleFeedbackMarkdown("- 保留本轮模型输出的 Markdown 列表"),
    "- 保留本轮模型输出的 Markdown 列表",
  );
  assert.equal(
    normalizeCapsuleFeedbackMarkdown("- 第一条发现\n- 第二条发现"),
    "- 第一条发现\n- 第二条发现",
  );
});

test("collects chronological current-turn model feedback with aggregate timestamps and seamless live dedupe", () => {
  const aggregate = {
    events: [
      {
        type: "projection.published",
        audience: "chat_milestone",
        at: 1000,
        projection: { dedupeKey: "turn-1:provider-commentary:cmd-1" },
      },
      {
        type: "projection.published",
        audience: "chat_milestone",
        at: 2000,
        projection: { dedupeKey: "turn-1:provider-commentary:cmd-2" },
      },
    ],
  };

  const blocks = [
    {
      id: 1,
      turnId: "turn-0",
      type: "agent",
      visibility: "assistant_update",
      content: "上一轮的反馈不应出现。",
    },
    {
      id: 2,
      turnId: "turn-1",
      type: "agent",
      visibility: "assistant_update",
      runtimeProjectionKey: "turn-1:provider-commentary:cmd-1",
      content: "我要先读取一下文件搜集现有问题。",
    },
    {
      id: 3,
      turnId: "turn-1",
      type: "agent",
      visibility: "assistant_update",
      runtimeProjectionKey: "work-plan:plan-1:1",
      content: "### 实施计划已准备好",
    },
    {
      id: 4,
      turnId: "turn-1",
      type: "agent",
      visibility: "assistant_update",
      runtimeProjectionKey: "turn-1:provider-commentary:cmd-2",
      content: "已读取入口文件，接下来继续分析状态更新链路。",
    },
  ];

  // When live commentary matches already-settled cmd-2, it is deduplicated cleanly.
  const settledHistory = collectTurnModelFeedbackHistory({
    blocks,
    displayTurnId: "turn-1",
    logicalTurnId: "turn-1",
    aggregate,
    liveCommentary: "已读取入口文件，接下来继续分析状态更新链路。",
    liveCommandKey: "cmd-2",
    liveStartedAt: 2500,
  });
  assert.deepEqual(settledHistory, [
    {
      key: "projection:turn-1:provider-commentary:cmd-1",
      at: 1000,
      content: "我要先读取一下文件搜集现有问题。",
    },
    {
      key: "projection:turn-1:provider-commentary:cmd-2",
      at: 2000,
      content: "已读取入口文件，接下来继续分析状态更新链路。",
    },
  ]);

  // When a new streaming command cmd-3 arrives, it is appended at the tail with streaming: true.
  const liveHistory = collectTurnModelFeedbackHistory({
    blocks,
    displayTurnId: "turn-1",
    logicalTurnId: "turn-1",
    aggregate,
    liveCommentary: "正在整理修复步骤。",
    liveCommandKey: "cmd-3",
    liveStartedAt: 3000,
  });
  assert.deepEqual(liveHistory.map((item) => ({ content: item.content, at: item.at, streaming: !!item.streaming })), [
    { content: "我要先读取一下文件搜集现有问题。", at: 1000, streaming: false },
    { content: "已读取入口文件，接下来继续分析状态更新链路。", at: 2000, streaming: false },
    { content: "正在整理修复步骤。", at: 3000, streaming: true },
  ]);
  const publishingHistory = collectTurnModelFeedbackHistory({
    blocks: blocks.slice(0, -1),
    displayTurnId: "turn-1",
    logicalTurnId: "turn-1",
    aggregate,
    liveCommentary: blocks[3].content,
    liveCommandKey: "cmd-2",
  });
  assert.equal(publishingHistory[1].streaming, true);
  assert.equal(publishingHistory[1].key, settledHistory[1].key);
});

test("routes interim streaming commentary to Capsule while keeping final answers in ChatArea", () => {
  assert.equal(shouldStreamCommentaryInCapsule({ strategy: "plan", text: "我要先读取一下文件。" }), true);
  assert.equal(shouldStreamCommentaryInCapsule({ strategy: "plan", mode: "conclude", text: "最终计划。" }), false);
  assert.equal(shouldStreamCommentaryInCapsule({ strategy: "execute", mode: "conclude", text: "已完成所有修改。" }), false);
  assert.equal(shouldStreamCommentaryInCapsule({ strategy: "analyze", conclusionKind: "read_only", text: "分析结论如下" }), false);
  assert.equal(shouldStreamCommentaryInCapsule({ strategy: "analyze", mode: "analyze", allowedToolNames: [], text: "直接回答" }), false);
  assert.equal(shouldStreamCommentaryInCapsule({ strategy: "analyze", mode: "analyze", canCallTools: false, text: "直接回答" }), false);
  assert.equal(shouldStreamCommentaryInCapsule({ strategy: "analyze", mode: "analyze", text: "我先查看相关文件。" }), true);
  assert.equal(shouldStreamCommentaryInCapsule({ strategy: "analyze", mode: "analyze", text: "# 完整分析报告\n\n细节如下" }), false);
  assert.equal(shouldStreamCommentaryInCapsule({ strategy: "execute", mode: "execute", canConcludeWithProse: true, text: "# 验证结果\n\n细节如下" }), false);
});

test("projects primary feedback row above live file/progress secondary row", () => {
  const feedbackHistory = [
    { key: "1", at: 100, content: "我要先读取一下文件搜集现有问题。" },
  ];

  // Tool running: Row 1 is model feedback, Row 2 is tool activity.
  const toolDisplay = buildCapsuleDisplayProjection({
    feedbackHistory,
    hasActionKind: false,
    hasRunningTool: true,
    baseActivityLine: { title: "正在读取", target: "AudioManager.cs", count: 1 },
    statusLabel: "执行中",
  });
  assert.equal(toolDisplay.primaryFeedback?.content, "我要先读取一下文件搜集现有问题。");
  assert.deepEqual(toolDisplay.activityLine, { title: "正在读取", target: "AudioManager.cs", count: 1 });

  // Model waiting with context evidence: Row 1 is model feedback, Row 2 is context/token progress.
  const modelDisplay = buildCapsuleDisplayProjection({
    feedbackHistory,
    hasActionKind: false,
    hasRunningTool: false,
    baseActivityLine: {
      title: "正在接收模型输出",
      detail: "正在分析 AudioManager.cs、SaveManager.cs 等 8 项代码证据（约 48.8k tok）",
    },
    statusLabel: "执行中",
  });
  assert.equal(modelDisplay.primaryFeedback?.content, "我要先读取一下文件搜集现有问题。");
  assert.deepEqual(modelDisplay.activityLine, {
    title: "正在分析 AudioManager.cs、SaveManager.cs 等 8 项代码证据（约 48.8k tok）",
  });

  // Action required or no feedback: falls back to baseActivityLine without primaryFeedback.
  const actionDisplay = buildCapsuleDisplayProjection({
    feedbackHistory,
    hasActionKind: true,
    hasRunningTool: false,
    baseActivityLine: { title: "等待确认" },
    statusLabel: "等待确认",
  });
  assert.equal(actionDisplay.primaryFeedback, undefined);
  assert.deepEqual(actionDisplay.activityLine, { title: "等待确认" });

  const toolBeforeFeedback = buildCapsuleDisplayProjection({
    feedbackHistory: [],
    hasActionKind: false,
    hasRunningTool: true,
    baseActivityLine: { title: "正在读取", target: "AudioManager.cs" },
    statusLabel: "正在执行",
  });
  assert.equal(toolBeforeFeedback.primaryFeedback, undefined);
  assert.deepEqual(toolBeforeFeedback.activityLine, {
    statusTitle: "正在执行",
    title: "正在读取",
    target: "AudioManager.cs",
  });
  const matchingToolStatus = buildCapsuleDisplayProjection({
    feedbackHistory: [], hasActionKind: false, hasRunningTool: true,
    baseActivityLine: { title: "正在执行" }, statusLabel: "正在执行",
  });
  assert.deepEqual(matchingToolStatus.activityLine, { title: "正在执行" });
});

test("a newer tool decision without public text moves the old preamble to history until fresh feedback arrives", () => {
  const run = { sessionKey: "s", sessionEpoch: "e", turnId: "turn-1", runId: "r", parentRunId: null, attemptId: "a" };
  const decision = (idempotencyKey, owner = run) => ({
    type: "provider.responded", run: owner, idempotencyKey, result: { toolCalls: [{ name: "read_file" }] },
  });
  const runtimeProjectionKey = "turn-1:provider-commentary:cmd-1";
  const content = "我先检查入口。";
  const events = [
    decision("cmd-1"),
    { type: "projection.published", audience: "chat_milestone", at: 100, projection: { dedupeKey: runtimeProjectionKey } },
    { type: "command.scheduled" },
    decision("child", { ...run, runId: "child", parentRunId: run.runId }),
  ];
  const history = (liveCommentary) => collectTurnModelFeedbackHistory({
    blocks: [{ id: 1, type: "agent", turnId: run.turnId, visibility: "assistant_update", content, runtimeProjectionKey }],
    displayTurnId: run.turnId, logicalTurnId: run.turnId, aggregate: { run: { identity: run }, events },
    liveCommentary, liveCommandKey: "cmd-3",
  });
  const project = (feedbackHistory, baseActivityLine, hasRunningTool = true) => buildCapsuleDisplayProjection({
    feedbackHistory, baseActivityLine, hasRunningTool, hasActionKind: false, statusLabel: "正在执行",
  });
  const reading = { title: "正在读取", target: "entry.ts" };
  const waiting = { title: "等待模型响应", detail: "正在分析 2 项代码证据", waitingSince: 200 };
  assert.equal(project(history(), reading).primaryFeedback.content, content);
  assert.equal(project(history(), waiting, false).primaryFeedback.content, content);

  events.push(decision("cmd-2"));
  const settled = history();
  assert.deepEqual(settled.map(item => item.content), [content]);
  const lookup = { title: "正在搜索知识库" };
  assert.deepEqual(project(settled, lookup), { activityLine: lookup });
  assert.deepEqual(project(settled, waiting, false), { activityLine: waiting });
  const fresh = history("入口已确认。");
  assert.deepEqual(fresh.map(item => item.content), [content, "入口已确认。"]);
  assert.equal(project(fresh, waiting, false).primaryFeedback.content, "入口已确认。");
});

test("Capsule retains a short public progress draft once without publishing a milestone or a final", () => {
  const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
  const content = "已核对素材，接下来按每段的时间要求撰写并保存。";
  const held = (at, visibleText = content, overrides = {}) => ({ type: "provider.responded", run, at,
    idempotencyKey: "draft-" + at, result: { toolCalls: [], diagnostics: [], withheldReason: "awaiting_execution_evidence", visibleText, ...overrides } });
  const events = [held(2), held(3), held(4, " <think>private</think>"), held(5, "<tool_call>raw</tool_call>"),
    held(6, "truncated", { diagnostics: [{ code: "output_truncated" }] }), held(7, "draft ".repeat(100)),
    { ...held(8, "foreign"), run: { ...run, attemptId: "other" } }, held(9, "!!!".repeat(100)),
    held(10, "not held", { withheldReason: undefined }), held(11), held(12, "!!!!!!!!!!!")];
  const aggregate = { run: { status: "running", identity: run }, events };
  const input = { blocks: [], displayTurnId: "t", logicalTurnId: "t", sessionKey: "s", aggregate, language: "zh" };
  const feedbackHistory = collectTurnModelFeedbackHistory(JSON.parse(JSON.stringify(input)));
  assert.deepEqual(feedbackHistory.map(row => [row.at, row.content, row.historyOnly, row.unverified]), [[2, content, true, true]]);
  assert.equal(collectTurnModelFeedbackHistory({ ...input, liveCommentary: content, liveCommandKey: "draft-11" }).length, 1);
  assert.deepEqual(collectTurnModelFeedbackHistory({ ...input, liveCommentary: "！".repeat(42) }), feedbackHistory);
  assert.deepEqual(collectTurnModelFeedbackHistory({ ...input, sessionKey: "other" }), []);
  assert.deepEqual(collectTurnModelFeedbackHistory({ ...input, logicalTurnId: "other" }), []);
  const pendingReplyStatus = pendingCapsuleReply(aggregate, "zh").statusTitle;
  const display = buildCapsuleDisplayProjection({ feedbackHistory, pendingReplyStatus, hasActionKind: false,
    hasRunningTool: false, baseActivityLine: { title: "等待" }, statusLabel: "执行" });
  assert.equal(display.primaryFeedback, undefined);
  assert.equal(display.activityLine.statusTitle, pendingReplyStatus);
  assert.equal(events.some(e => e.type === "projection.published"), false);
});

test("a held reply explains only the active Run's next wait and yields to subsequent facts", () => {
  const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
  const held = { type: "provider.responded", run, idempotencyKey: "draft", result: { withheldReason: "awaiting_verification" } };
  const next = { type: "command.scheduled", run, command: { kind: "request_model", payload: { mode: "validate" } } };
  const aggregate = { run: { status: "running", identity: run }, events: [
    held, { type: "soft_signal.observed", run }, { type: "projection.published", run, audience: "capsule_live" }, next,
  ] };
  assert.deepEqual(pendingCapsuleReply(aggregate, "zh"), {
    commandKey: "draft", statusTitle: "回复暂未发布，仍需完成必要验证",
  });
  for (const status of ["paused", "reviewing", "completed"]) {
    assert.equal(pendingCapsuleReply({ ...aggregate, run: { identity: run, status } }, "en"), undefined);
  }
  for (const field of Object.keys(run)) {
    const identity = { ...run, [field]: "other" };
    assert.equal(pendingCapsuleReply({ ...aggregate, run: { ...aggregate.run, identity } }, "en"), undefined, field);
  }
  for (const event of [
    { type: "provider.responded", result: { visibleText: "Accepted reply" } },
    { type: "provider.responded", result: { diagnostics: [{ code: "rejected" }] } },
    { type: "command.completed", status: "failed" },
    { type: "projection.published", audience: "final" },
    { type: "command.scheduled", command: { kind: "request_model", payload: { mode: "conclude" } } },
    { type: "command.scheduled", command: { kind: "execute_tool" } },
    ...["run.paused", "run.resumed", "guidance.admitted", "observation.recorded", "tool.completed",
      "validation.completed", "subagent.completed", "phase.changed", "turn.completed"].map(type => ({ type })),
  ]) {
    const updated = { ...aggregate, events: [...aggregate.events, { run, ...event }] };
    assert.equal(pendingCapsuleReply(updated, "zh"), undefined, event.type);
  }
});

test("a hold replaces stale feedback without claiming a model message or outranking a tool or approval", () => {
  const pendingReplyStatus = "Reply on hold until required checks are complete";
  const feedbackHistory = [{ key: "previous", at: 1, content: "Earlier update" }];
  const baseActivityLine = { title: "Waiting", detail: "Checking files", waitingSince: 2 };
  const input = { pendingReplyStatus, feedbackHistory, baseActivityLine,
    hasActionKind: false, hasRunningTool: false, statusLabel: "Awaiting permission" };
  assert.deepEqual(buildCapsuleDisplayProjection(input), { activityLine: { ...baseActivityLine, statusTitle: pendingReplyStatus } });
  assert.equal(buildCapsuleDisplayProjection({ ...input, hasActionKind: true }).activityLine.title, input.statusLabel);
  const tool = { title: "Reading", target: "index.ts" };
  assert.deepEqual(buildCapsuleDisplayProjection({ ...input, hasRunningTool: true, baseActivityLine: tool }).activityLine, tool);
  assert.deepEqual(feedbackHistory.map(item => item.content), ["Earlier update"]);
});

test("a held verification reply survives only its own child acknowledgements", () => {
  const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
  const response = { type: "provider.responded", eventId: "answer", run, idempotencyKey: "draft",
    result: { visibleText: "Held draft", withheldReason: "awaiting_verification", toolCalls: [], diagnostics: [] } };
  const receipt = { type: "subagent.handoff_applied", run, source: "provider_result", sourceEventId: "answer" };
  const next = { type: "command.scheduled", run, command: { kind: "request_model", payload: { mode: "validate" } } };
  const value = (...events) => pendingCapsuleReply({ run: { identity: run, status: "running" },
    events: [response, ...events, { run, type: "soft_signal.observed" }, next] }, "en");
  assert.equal(value(receipt, { ...receipt }).commandKey, "draft");
  for (const other of [{ sourceEventId: "other" }, { source: "user" }, { type: "subagent.completed" },
    { run: { ...run, attemptId: "earlier" } }]) assert.equal(value(receipt, { ...receipt, ...other }), undefined);
});

test("silent progress uses settled tool facts and yields to actual feedback without inventing a history entry", () => {
  const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
  const blocked = { type: "tool.completed", run, status: "blocked", modelContent: "private",
    presentation: { toolName: "run_command", target: "private", message: "private" } };
  const status = (...events) => capsuleToolResultStatus({ run: { identity: run, status: "running" },
    events: [...events, { type: "phase.changed", run }, { type: "command.scheduled", run,
      command: { kind: "request_model", payload: { mode: "execute" } } }] }, "en");
  assert.equal(status(blocked), "Run command · blocked");
  assert.equal(status(blocked, { type: "recovery.recorded", run, scope: "action" }), "Run command · blocked");
  assert.equal(status({ ...blocked, receiptOrigin: "replayed" }), undefined);
  assert.equal(status({ ...blocked, run: { ...run, attemptId: "stale" } }), undefined);
  assert.equal(status(blocked, { run, type: "provider.responded" }), undefined);
  assert.equal(status(blocked, { run, type: "guidance.admitted" }), undefined);
  assert.equal(status(blocked, { run, type: "validation.completed", passed: false, failureKind: "not_executed" }), "This check did not run");
  const check = { type: "tool.completed", run, status: "succeeded", presentation: { toolName: "run_isolated_test" },
    isolatedTest: { sourcesCurrent: true, outcome: "exited_zero", cleanup: { verified: true } } };
  assert.equal(status(check), "Local check · exited successfully without a verified assertion");
  const compilerFailure = { ...check, status: "failed", isolatedTest: { ...check.isolatedTest,
    outcome: "process_failed", exitCode: 1, diagnostic: { kind: "compiler", code: "CS1061", origin: "temporary", path: "test/Probe.cs", line: 12 } } };
  assert.equal(status(check, compilerFailure), "Local check #2 · Test file Probe.cs:12 CS1061");
  assert.doesNotMatch(status(check, compilerFailure), /directory removed|private/);
  const uncertain = { ...check, isolatedTest: { sourcesCurrent: false, outcome: "output_matched",
    cleanup: { verified: false, error: "private" } } };
  assert.match(status(uncertain), /source versions changed.*output matched.*cleanup unconfirmed/);
  assert.doesNotMatch(status(uncertain), /private/);
  assert.equal(status({ ...uncertain, receiptOrigin: "replayed" }), undefined);
  const input = { toolResultStatus: status(blocked), hasRunningTool: false, hasActionKind: false, feedbackHistory: [],
    baseActivityLine: { title: "Waiting" }, statusLabel: "Approval" };
  assert.deepEqual(buildCapsuleDisplayProjection(input), { activityLine: { title: "Waiting", statusTitle: status(blocked) } });
  assert.deepEqual(input.feedbackHistory, []);
  const current = { key: "update", content: "Actual commentary" };
  assert.equal(buildCapsuleDisplayProjection({ ...input, feedbackHistory: [current] }).primaryFeedback, current);
  assert.equal(buildCapsuleDisplayProjection({ ...input, hasActionKind: true }).activityLine.title, "Approval");
  assert.notEqual(buildCapsuleDisplayProjection({ ...input, hasRunningTool: true }).activityLine.statusTitle, status(blocked));
});

test("shows current approved Plan execution activity with earlier feedback kept in history", () => {
  const feedbackHistory = [{ key: "plan", at: 100, content: "我会先核对源码，再制定修复计划。" }];
  const executionActivities = [
    { title: "正在修改", target: "AudioManager.cs" },
    { title: "等待模型响应", detail: "正在分析修改后的检查结果", waitingSince: 200 },
    { title: "正在验证" },
  ];
  for (const baseActivityLine of executionActivities) {
    const display = buildCapsuleDisplayProjection({
      feedbackHistory,
      hasActionKind: false,
      hasRunningTool: Boolean(baseActivityLine.target),
      showActivityAsPrimary: true,
      baseActivityLine,
      statusLabel: "正在执行",
    });
    assert.deepEqual(display, { activityLine: baseActivityLine });
  }
  assert.deepEqual(feedbackHistory, [{ key: "plan", at: 100, content: "我会先核对源码，再制定修复计划。" }]);
});

test("pendingCapsuleReply and executionBlocker distinguish unsettled follow-up actions from missing verification", () => {
  const runtime = loadTranspiledModuleSync("src/lib/runtime/index.ts");
  const { createRuntimeV2ExecutionBlockerView, finishPendingExecutionVerification } = loadTranspiledModuleSync("src/store/runtime/executionBlocker.ts");
  const hash = (c) => `sha256-${c.repeat(64)}`;
  const turn = { workspaceKey: "/repo", sessionKey: "s", sessionEpoch: "e", turnId: "t", clientSubmissionId: "sub" };
  const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
  const buildState = ({ withValidation = true, withTrailingBlock = true } = {}) => {
    let state = runtime.transition(null, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: 0, eventId: "e0", at: 1,
      type: "turn.admitted", turn, strategy: "execute", objective: "Fix alignment",
      constraints: [], acceptanceCriteria: ["Fix alignment"], acceptanceCriterionIds: ["c1"],
    });
    state = runtime.transition(state, {
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: 1, eventId: "e1", at: 2,
      type: "run.started", run, phase: "acting",
    });
    const editCmd = { run, kind: "execute_tool", idempotencyKey: "edit", phase: "acting",
      payload: { toolCallId: "edit", toolName: "replace_in_file", arguments: { path: "app.py" } } };
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: 2, eventId: "e2", at: 3, type: "command.scheduled", run, command: editCmd });
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: 3, eventId: "e3", at: 4, type: "tool.completed", run, idempotencyKey: "edit", status: "succeeded", effectKind: "workspace_change",
      evidence: [{ id: "m1", kind: "mutation", target: "app.py", version: hash("a") }] });
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: 4, eventId: "e4", at: 5, type: "phase.changed", run, phase: "validating", reason: "mutation_committed" });
    if (withValidation) {
      const authority = runtime.resolveRuntimeV2DirectExecuteValidationAuthority({ aggregate: state, objective: state.objective, turnId: turn.turnId, validationId: "v1" });
      const valCmd = { run, kind: "execute_validation", idempotencyKey: "val", phase: "validating",
        payload: { toolName: "run_command", arguments: { command: "python3 -m py_compile app.py", cwd: "." }, validationAuthority: authority } };
      state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: state.nextSequence, eventId: "ev1", at: 6, type: "command.scheduled", run, command: valCmd });
      state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: state.nextSequence, eventId: "ev2", at: 7, type: "validation.completed", run, idempotencyKey: "val", passed: true,
        authority, ...runtime.deriveRuntimeV2ValidationBoundary(state, authority.targetPaths),
        presentation: { toolName: "run_command", target: "python3 -m py_compile app.py" },
        evidence: [{ id: "val1", kind: "validation", target: "python3 -m py_compile app.py", version: hash("b") }] });
    }
    if (withTrailingBlock) {
      const blockedCmd = { run, kind: "execute_tool", idempotencyKey: "blk", phase: "validating",
        payload: { toolCallId: "blk", toolName: "run_command", arguments: { command: "cat ../../outside" } } };
      state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: state.nextSequence, eventId: "eb1", at: 8, type: "command.scheduled", run, command: blockedCmd });
      state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: state.nextSequence, eventId: "eb2", at: 9, type: "tool.completed", run, idempotencyKey: "blk", status: "blocked",
        failureKind: "protocol_invalid", failureReasonCode: "shell_workspace_path_escape",
        presentation: { toolName: "run_command", target: "cat ../../outside" }, evidence: [] });
    }
    return state;
  };

  const withUnsettled = buildState({ withValidation: true, withTrailingBlock: true });
  const draftReq = { run, kind: "request_model", idempotencyKey: "draft", phase: "validating", payload: { mode: "validate" } };
  const heldRunning = runtime.transition(
    runtime.transition(withUnsettled, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: withUnsettled.nextSequence, eventId: "dr1", at: 10, type: "command.scheduled", run, command: draftReq }),
    { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: withUnsettled.nextSequence + 1, eventId: "dr2", at: 11, type: "provider.responded", run, idempotencyKey: "draft", result: { visibleText: "Report", toolCalls: [], diagnostics: [], withheldReason: "awaiting_verification" } },
  );
  assert.equal(pendingCapsuleReply(heldRunning, "zh")?.statusTitle, "回复暂未发布，仍需处理未结算的后续操作");
  assert.equal(pendingCapsuleReply(heldRunning, "en")?.statusTitle, "Reply on hold until the unsettled follow-up action is resolved");

  const pausedWithUnsettled = runtime.transition(withUnsettled, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: withUnsettled.nextSequence, eventId: "pause", at: 12,
    type: "run.paused", run,
    blocker: { requestId: "req-1", reasonCode: "recovery_stalled", evidenceSequence: withUnsettled.nextSequence - 1, message: "stalled", options: ["recheck", "continue", "stop"], independentWork: ["report_pending_validation"] },
  });
  const viewZh = createRuntimeV2ExecutionBlockerView(pausedWithUnsettled, "zh", 1);
  assert.doesNotMatch(viewZh.block.content, /当前修改仍缺与任务目标对应的自动验收结果/);
  assert.match(viewZh.block.content, /最新修改已通过自动检查，但后续操作/);
  const continued = runtime.transition(pausedWithUnsettled, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: pausedWithUnsettled.nextSequence, eventId: "dec", at: 13,
    type: "run.decision_recorded", run, requestId: "req-1", choice: "continue",
  });
  const finishZh = finishPendingExecutionVerification(continued, "zh");
  assert.doesNotMatch(finishZh.resultReason, /当前修改仍缺与任务目标对应的自动验收结果/);
  assert.match(finishZh.resultReason, /最新修改已通过自动检查，但后续操作/);

  const missingCheck = buildState({ withValidation: false, withTrailingBlock: false });
  const pausedMissing = runtime.transition(missingCheck, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: missingCheck.nextSequence, eventId: "pause2", at: 12,
    type: "run.paused", run,
    blocker: { requestId: "req-2", reasonCode: "recovery_stalled", evidenceSequence: missingCheck.nextSequence - 1, message: "stalled", options: ["recheck", "continue", "stop"], independentWork: ["report_pending_validation"] },
  });
  assert.match(createRuntimeV2ExecutionBlockerView(pausedMissing, "zh", 2).block.content, /当前修改仍缺与任务目标对应的自动验收结果/);
});

test("capsule validation status formats diagnostic deltas while preserving single-attempt compatibility", () => {
  const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
  const cmd = (idempotencyKey, command = "npm run typecheck", cwd = ".") => ({
    type: "command.scheduled", run,
    command: { run, kind: "execute_validation", idempotencyKey, payload: { toolName: "run_command", arguments: { command, cwd } } },
  });
  const val = (idempotencyKey, sequence, passed, message) => ({
    type: "validation.completed", run, idempotencyKey, sequence, at: sequence * 100,
    eventId: `ev-${sequence}`, passed,
    ...(passed ? { evidence: [{ id: `v-${sequence}`, kind: "validation", target: "npm run typecheck", version: "ok" }] }
      : { failureKind: "execution_failed", evidence: [] }),
    presentation: { toolName: "run_command", target: "npm run typecheck", message },
  });

  // Single-attempt receipt strings stay unchanged.
  const singleFail = val("v1", 2, false, "src/a.ts(1,1): error TS2304: Cannot find name 'a'.");
  const singlePass = val("v1", 2, true, "OK");
  assert.equal(capsuleReceiptStatus(singleFail, "zh"), "本次验证未通过");
  assert.equal(capsuleReceiptStatus(singleFail, "en"), "This check failed");
  assert.equal(capsuleReceiptStatus(singlePass, "zh"), "本次检查通过");
  assert.equal(capsuleReceiptStatus(singlePass, "en"), "This check passed");
  assert.equal(capsuleReceiptStatus(singleFail, "zh", 1, {
    hasPrevious: false, previousSequence: null, currentSequence: 2,
    previousCount: 0, currentCount: 1, fixedCount: 0, newCount: 1, persistedCount: 0, remainingCount: 1,
  }), "本次验证未通过");

  // Explicit deltas format both zh and en cleanly.
  const failDelta = {
    hasPrevious: true, previousSequence: 2, currentSequence: 4,
    previousCount: 6, currentCount: 3, fixedCount: 4, newCount: 1, persistedCount: 2, remainingCount: 3,
  };
  const passDelta = {
    hasPrevious: true, previousSequence: 4, currentSequence: 6,
    previousCount: 3, currentCount: 0, fixedCount: 3, newCount: 0, persistedCount: 0, remainingCount: 0,
  };
  assert.equal(capsuleReceiptStatus(singleFail, "zh", 1, failDelta), "本次验证未通过 · 剩余 3 项（已修复 4，新增 1）");
  assert.equal(capsuleReceiptStatus(singleFail, "en", 1, failDelta), "This check failed · 3 remaining (4 fixed, 1 new)");
  assert.equal(capsuleReceiptStatus(singlePass, "zh", 1, passDelta), "本次检查通过 · 已修复 3 项，剩余 0 项");
  assert.equal(capsuleReceiptStatus(singlePass, "en", 1, passDelta), "This check passed · 3 fixed, 0 remaining");

  // End-to-end capsuleToolResultStatus & collectCapsuleExecutionHistory wiring.
  const msg1 = [
    "src/a.ts(10,5): error TS2304: Cannot find name 'a'.",
    "src/a.ts(20,5): error TS2304: Cannot find name 'b'.",
    "src/b.ts(30,1): error TS2322: Type mismatch.",
  ].join("\n");
  const msg2 = [
    "src/a.ts(14,5): error TS2304: Cannot find name 'a'.",
    "src/c.ts(5,1): error TS2304: Cannot find name 'c'.",
  ].join("\n");
  const aggregate = {
    turn: { workspaceKey: "/repo" },
    run: { identity: run, status: "running" },
    events: [
      { ...cmd("k1"), sequence: 1 },
      val("k1", 2, false, msg1),
      { ...cmd("k2", "npm run lint"), sequence: 3 },
      { ...val("k2", 4, false, "src/lint.ts:1:1: lint issue"), presentation: { toolName: "run_command", target: "npm run lint", message: "src/lint.ts:1:1: lint issue" } },
      { ...cmd("k3"), sequence: 5 },
      val("k3", 6, false, msg2),
    ],
  };

  assert.equal(capsuleToolResultStatus(aggregate, "en"), "This check failed · 2 remaining (2 fixed, 1 new)");
  assert.equal(capsuleToolResultStatus(aggregate, "zh"), "本次验证未通过 · 剩余 2 项（已修复 2，新增 1）");

  const passedAggregate = {
    ...aggregate,
    events: [...aggregate.events, { ...cmd("k4"), sequence: 7 }, val("k4", 8, true, "OK")],
  };
  assert.equal(capsuleToolResultStatus(passedAggregate, "en"), "This check passed · 2 fixed, 0 remaining");
  assert.equal(capsuleToolResultStatus(passedAggregate, "zh"), "本次检查通过 · 已修复 2 项，剩余 0 项");

  const historyItems = collectCapsuleExecutionHistory(passedAggregate, "zh");
  assert.deepEqual(historyItems.map(item => item.title), [
    "本次验证未通过",
    "本次验证未通过",
    "本次验证未通过 · 剩余 2 项（已修复 2，新增 1）",
    "本次检查通过 · 已修复 2 项，剩余 0 项",
  ]);
  assert.doesNotMatch(JSON.stringify(historyItems), /src\/a\.ts|TS2304|lint issue/);
});

test("a stall after passing checks names the rejected checklist and does not claim verification is pending", () => {
  const runtime = loadTranspiledModuleSync("src/lib/runtime/index.ts");
  const { createRuntimeV2ExecutionBlockerView } = loadTranspiledModuleSync("src/store/runtime/executionBlocker.ts");
  const hash = (c) => `sha256-${c.repeat(64)}`;
  const turn = { workspaceKey: "/repo", sessionKey: "s", sessionEpoch: "e", turnId: "t", clientSubmissionId: "sub" };
  const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
  let state = null;
  const emit = (type, fields) => {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence, eventId: `e${sequence}`, at: sequence + 1,
      type, ...(state ? { run } : {}), ...fields });
  };
  emit("turn.admitted", { turn, strategy: "execute", objective: "Fix alignment", constraints: [], acceptanceCriteria: ["Fix alignment"], acceptanceCriterionIds: ["c1"] });
  emit("run.started", { phase: "acting" });
  emit("command.scheduled", { command: { run, kind: "execute_tool", idempotencyKey: "edit", phase: "acting",
    payload: { toolCallId: "edit", toolName: "replace_in_file", arguments: { path: "app.py" } } } });
  emit("tool.completed", { idempotencyKey: "edit", status: "succeeded", effectKind: "workspace_change",
    evidence: [{ id: "m1", kind: "mutation", target: "app.py", version: hash("a") }] });
  emit("phase.changed", { phase: "validating", reason: "mutation_committed" });
  const authority = runtime.resolveRuntimeV2DirectExecuteValidationAuthority({ aggregate: state, objective: state.objective, turnId: turn.turnId, validationId: "v1" });
  emit("command.scheduled", { command: { run, kind: "execute_validation", idempotencyKey: "val", phase: "validating",
    payload: { toolName: "run_command", arguments: { command: "python3 -m py_compile app.py", cwd: "." }, validationAuthority: authority } } });
  emit("validation.completed", { idempotencyKey: "val", passed: true, authority, ...runtime.deriveRuntimeV2ValidationBoundary(state, authority.targetPaths),
    presentation: { toolName: "run_command", target: "python3 -m py_compile app.py" },
    evidence: [{ id: "val1", kind: "validation", target: "python3 -m py_compile app.py", version: hash("b") }] });
  emit("command.scheduled", { command: { run, kind: "request_model", idempotencyKey: "ask", phase: "validating", payload: { mode: "validate" } } });
  emit("provider.responded", { idempotencyKey: "ask", result: { toolCalls: [], diagnostics: [{ code: "repeated_action_rejected", message: "already_rejected:update_tasks", retryable: true }],
    actionReceipts: [{ call: { id: "c1", name: "update_tasks", arguments: { tasks: [] } }, actionIdentity: "same", status: "rejected", reasonCode: "already_rejected", feedback: "not executed" }] } });
  emit("run.paused", { blocker: { requestId: "req-1", reasonCode: "recovery_stalled", evidenceSequence: state.nextSequence - 1, message: "stalled",
    options: ["recheck", "continue", "stop"], independentWork: ["report_pending_validation"] } });
  const zh = createRuntimeV2ExecutionBlockerView(state, "zh", 1);
  assert.equal(zh.request.title, "自动检查已通过，收尾停滞");
  assert.match(zh.block.content, /update_tasks/);
  assert.doesNotMatch(zh.block.content, /当前修改仍缺与任务目标对应的自动验收结果/);
  assert.equal(createRuntimeV2ExecutionBlockerView(state, "en", 1).request.title, "Checks passed; follow-up stalled");
});
