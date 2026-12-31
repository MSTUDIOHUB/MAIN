import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const kernel = load("src/lib/runtime/index.ts");
const { projectRemoteCapsule: project } = load("src/lib/remoteControl/capsule.ts");
const { formatCapsuleModelLiveLine } = load("src/lib/capsuleModelContext.ts");
const { beginCapsuleModelActivity, beginCapsuleToolActivity, capsuleStreamObserver } = load("src/lib/capsuleLiveActivity.ts");
const { GLOBAL_CHAT_KEY } = load("src/lib/sessionTypes.ts");

function fixture(t, { strategy = "execute", mode = strategy, workspaceKey = "/project", planInterviewMode, planPurpose } = {}) {
  const sessionKey = workspaceKey + ":1", sessionEpoch = "epoch";
  const identity = { workspaceKey, sessionKey, sessionEpoch, turnId: "turn", clientSubmissionId: "submission" };
  const run = { sessionKey, sessionEpoch, turnId: "turn", runId: "run", parentRunId: null, attemptId: "attempt" };
  const phase = strategy === "plan" ? "planning" : strategy === "execute" ? "acting" : "observing";
  let aggregate = null;
  function append(draft) {
    const sequence = aggregate?.nextSequence ?? 0;
    aggregate = kernel.transition(aggregate, {
      schemaVersion: kernel.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence, eventId: "evt-" + sequence, at: sequence + 1, ...draft,
    });
  }
  append({ type: "turn.admitted", turn: identity, strategy, planInterviewMode, planPurpose,
    objective: "Private runtime objective", constraints: [], acceptanceCriteria: [] });
  append({ type: "run.started", run, phase });
  const key = "private-command-key";
  append({ type: "command.scheduled", run, command: { kind: "request_model", phase, run, idempotencyKey: key, payload: { mode } } });
  const checkpoint = kernel.createRuntimeV2Checkpoint({ aggregate, revision: aggregate.nextSequence, updatedAt: aggregate.updatedAt });
  const turn = { id: "turn", mode: strategy === "plan" ? "plan" : "edit", intent: strategy === "chat" ? "respond" : strategy,
    status: strategy === "plan" ? "planning" : "executing", clientSubmissionId: identity.clientSubmissionId };
  const state = {
    currentWorkspace: workspaceKey === GLOBAL_CHAT_KEY ? "" : workspaceKey, currentSessionId: 1, currentTurnId: turn.id,
    planLifecycle: { sessionKey, sessionEpoch }, planStage: strategy === "plan" ? "plan" : "idle", planTasks: [], planArtifacts: [],
    taskFlow: [{ id: 1, type: "user", turnId: "turn", content: "Private prompt" }],
    conversationTurns: [turn], runtimeV2Checkpoints: { turn: checkpoint },
    harnessRunMarker: { sessionKey, turnId: "turn", runId: run.runId, status: "running" }, isGenerating: true, agentStatus: "running",
  };
  const controller = new AbortController();
  const signal = controller.signal;
  t.after(() => controller.abort());
  return { state, key, run, signal, model: () => beginCapsuleModelActivity(run, key, signal) };
}
const update = (id, content, patch = {}) => ({ id, content, type: "agent", turnId: "turn", visibility: "assistant_update", ...patch });

test("remote feedback history includes a held public update without promoting it or exposing replay metadata", t => {
  const { state, run, key } = fixture(t);
  const previous = state.runtimeV2Checkpoints.turn;
  const visibleText = "I checked the available material and will write the summary.";
  const aggregate = kernel.transition(previous.aggregate, {
    schemaVersion: kernel.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: previous.aggregate.nextSequence, eventId: "evt-3", at: 4,
    type: "provider.responded", run, idempotencyKey: key,
    result: { visibleText, toolCalls: [], diagnostics: [], withheldReason: "awaiting_execution_evidence" },
  });
  state.runtimeV2Checkpoints.turn = kernel.createRuntimeV2Checkpoint({ aggregate, revision: aggregate.nextSequence, updatedAt: aggregate.updatedAt });
  const capsule = project(state, "en");
  assert.deepEqual(capsule.history.map(item => [item.content, item.unverified, item.historyOnly]), [[visibleText, true, true]]);
  assert.equal(capsule.feedback, undefined);
  assert.doesNotMatch(JSON.stringify(capsule), /private|idempotencyKey/i);
});

test("standalone interviews show clarification until a real decision or action takes priority", t => {
  const { state } = fixture(t, { strategy: "plan", planInterviewMode: "grill" });
  assert.equal(project(state, "en").status, "clarifying");
  assert.equal(project(state, "zh").line.title, "正在澄清需求");
  const legacy = fixture(t, { strategy: "plan", planInterviewMode: "grill", planPurpose: "plan" });
  assert.equal(project(legacy.state, "en").status, "planning");
});

test("remote Capsule follows dispatch, context processing, safe commentary and its settled projection", t => {
  const { state, model, key } = fixture(t);
  const activity = model();
  assert.equal(project(state, "en").line.title, "Preparing the model request");
  activity.acquiringLane();
  assert.equal(project(state, "zh").line.title, "正在等待可用模型通道");
  const receive = activity.requestDispatched();
  activity.reportPromptProgress({ processedTokens: 1500, totalTokens: 2000 });
  const waiting = project(state, "en");
  assert.equal(waiting.line.title, "Processing context");
  assert.match(waiting.line.detail, /75%/);
  assert.ok(waiting.line.waitingSince > 0);
  receive();
  activity.reportPublicCommentary("<thinking>Private note</thinking>Inspecting the button.\n\n```present_canvas\nPrivate data");
  const live = project(state, "en");
  assert.equal(live.line.title, "Receiving model output");
  assert.equal(live.line.waitingSince, undefined);
  assert.equal(live.feedback.content, "Inspecting the button.");
  assert.equal(live.feedback.streaming, true);
  assert.doesNotMatch(JSON.stringify(live), /private/i);
  state.taskFlow.push(update(2, "Inspecting the button.", { runtimeProjectionKey: "turn:provider-commentary:" + key }));
  const settled = project(state, "en");
  assert.equal(settled.history.length, 1);
  assert.equal(settled.feedback.streaming, undefined);
  assert.doesNotMatch(JSON.stringify(settled), /private/i);
});

test("remote Capsule picks the newest running tool belonging to the exact attempt, without shell input or URL secrets", t => {
  const { state, run, signal } = fixture(t);
  const start = (commandKey, toolName, target, patch = {}) =>
    beginCapsuleToolActivity({ run: { ...run, ...patch }, signal, commandKey, toolName, target });
  const close = start("read", "read_file", "/project/src/main.ts");
  for (const patch of [{ sessionKey: "/project:2" }, { sessionEpoch: "other" }, { turnId: "other" }, { runId: "other" },
    { parentRunId: "other" }, { attemptId: "other" }]) start("private", "read_file", "Private.txt", patch);
  const shell = start("shell", "run_command", "echo private");
  const web = start("web", "web_fetch", "https://private:password@example.org/private?a=private");
  let value = project(state, "en");
  assert.equal(value.line.count, 3);
  assert.equal(value.line.target, "example.org");
  assert.doesNotMatch(JSON.stringify(value), /private|password/i);
  web();
  value = project(state, "en");
  assert.equal(value.line.title, "Running command");
  assert.equal(value.line.count, 2);
  assert.doesNotMatch(JSON.stringify(value), /private/i);
  shell();
  assert.equal(project(state, "en").line.target, "src/main.ts");
  close();
  assert.equal(project(state, "en").line.count, undefined);
});

test("Mac waits follow the live attempt, suppress command details and expire without granting remote access", t => {
  const { state, run, signal } = fixture(t);
  const shell = (patch = {}) => beginCapsuleToolActivity({ run: { ...run, ...patch }, signal,
    commandKey: "private-id", toolName: "run_command", target: "private-command" });
  state.fullAccess = true;
  for (const patch of [{ attemptId: "old" }, { sessionEpoch: "old" }, { runId: "other" }, { sessionKey: "elsewhere" }]) {
    const stale = shell(patch);
    stale.systemPermission("documents");
    assert.equal(project(state, "en").systemPermission, undefined);
    stale();
  }
  const first = shell();
  first.systemPermission("documents");
  const late = shell({ attemptId: "retired" });
  late.systemPermission("documents");
  const { getCapsuleLiveActivitySnapshot } = load("src/lib/capsuleLiveActivity.ts");
  const waiting = getCapsuleLiveActivitySnapshot().filter(item => item.systemPermission);
  assert.equal(waiting.length, 2);
  for (const activity of waiting) {
    assert.equal(Boolean(project(state, "en", activity.key)), activity.run.attemptId === run.attemptId);
  }
  late();
  const value = project(state, "en");
  assert.equal(value.systemPermission, "documents");
  assert.match(value.line.title, /Documents/);
  assert.doesNotMatch(JSON.stringify(value), /private|command|approve/i);
  assert.match(project(state, "zh").line.detail, /自动继续/);
  const second = shell();
  first.systemPermission("desktop");
  assert.equal(project(state, "zh").systemPermission, undefined);
  second.systemPermission("downloads");
  first();
  assert.equal(project(state, "zh").systemPermission, "downloads");
  second.systemPermission(null);
  assert.equal(project(state, "zh").systemPermission, undefined);
  second();
  second.systemPermission("desktop");
  assert.equal(project(state, "zh").systemPermission, undefined);
});

test("blocking decisions replace live activity while stale requests do not", t => {
  const { state, run, model } = fixture(t);
  const activity = model();
  activity.requestDispatched();
  activity.reportPublicCommentary("Inspecting.");
  state.pendingReviewTaskId = 11;
  state.activeActionRequest = {
    kind: "tool_permission", status: "pending", sessionKey: run.sessionKey, turnId: run.turnId, runId: run.runId,
    requestId: "private", taskId: 11, target: "Private command",
  };
  const pending = project(state, "en");
  assert.equal(pending.status, "awaiting_permission");
  assert.equal(pending.line.title, "Awaiting permission");
  assert.equal(pending.feedback, undefined);
  assert.doesNotMatch(JSON.stringify(pending), /private|Inspecting/i);
  state.pendingReviewTaskId = 12;
  assert.equal(project(state, "en").status, "executing");
  state.isGenerating = false;
  state.agentStatus = "idle";
  state.harnessRunMarker.status = "paused";
  state.conversationTurns[0].status = "awaiting_input";
  state.activeActionRequest.kind = "user_choice";
  assert.equal(project(state, "en").status, "awaiting_choice");
  state.activeActionRequest.runId = "other";
  assert.equal(project(state, "en"), null);
});

test("global chat and final responses remain replies while unapproved planning stays compact", t => {
  for (const options of [{ strategy: "chat", workspaceKey: GLOBAL_CHAT_KEY }, { mode: "conclude" }, { strategy: "plan" }]) {
    const { state, model } = fixture(t, options);
    const activity = model();
    activity.requestDispatched();
    if (options.strategy === "plan") {
      activity.reportPromptProgress({ percent: 50 });
      const value = project(state, "en");
      assert.equal(value.compact, true);
      assert.equal(value.status, "planning");
      assert.ok(value.line.waitingSince > 0);
      assert.match(value.line.detail, /50%/);
    } else {
      activity.reportPublicCommentary("Final reply.");
      const value = project(state, "en");
      assert.equal(value.line.title, "Waiting for the model");
      assert.equal(value.feedback, undefined);
      assert.deepEqual(value.history, []);
    }
    activity.finish();
  }
});

test("a verified running checkpoint can supply a missing marker, never override a conflicting owner", t => {
  const { state, run, signal } = fixture(t);
  beginCapsuleToolActivity({ run, signal, commandKey: "tool", toolName: "read_file", target: "/project/page.ts" });
  const marker = state.harnessRunMarker;
  state.harnessRunMarker = null;
  assert.equal(project(state, "en").line.target, "page.ts");
  state.harnessRunMarker = { ...marker, runId: "other" };
  assert.equal(project(state, "en").line.target, undefined);
  state.harnessRunMarker = null;
  state.runtimeV2Checkpoints = {};
  assert.equal(project(state, "en").line.target, undefined);
});

test("approved Plan child progress wins over the previous harness lease and remains visible while paused", t => {
  const { state, run, signal } = fixture(t, { strategy: "plan" });
  state.harnessRunMarker.runId = "parent";
  state.isPlanApproved = true;
  state.planStage = "executing";
  state.planExecutionProgressSnapshot = { turnId: run.turnId, runId: run.runId, phase: "tool_start", currentTool: "Private args" };
  beginCapsuleToolActivity({ run, signal, commandKey: "tool", toolName: "write_file", target: "/project/view.ts" });
  const child = project(state, "en");
  assert.equal(child.status, "executing");
  assert.equal(child.runId, run.runId);
  assert.equal(child.line.target, "view.ts");
  assert.equal(child.compact, false);
  state.agentStatus = "idle";
  state.isGenerating = false;
  state.conversationTurns[0].status = "paused";
  state.planExecutionProgressSnapshot.phase = "paused";
  state.harnessRunMarker = null;
  const paused = project(state, "en");
  assert.equal(paused.status, "paused");
  assert.equal(paused.line.target, undefined);
  assert.doesNotMatch(JSON.stringify(paused), /private/i);
});

test("remote Capsule excludes stale sessions, closed or private turns and provisional messages", t => {
  const { state } = fixture(t);
  const origin = { kind: "assistant_commentary", sessionKey: "/project:1", turnId: "turn", displayTurnId: "turn", createdAt: 5 };
  state.taskFlow.push(
    update(2, "Private", { audience: "internal" }), update(3, "Private", { hiddenProcess: true }),
    update(4, "Private", { streaming: true }), update(5, "Private", { visibility: "assistant_final" }),
    update(6, "Private", { turnId: "other" }), update(7, "Private", { runtimeProjectionKey: "turn:work-plan:private" }),
    update(8, "Private", { publicProgress: { ...origin, kind: "capsule_activity" } }),
    update(9, "Private", { publicProgress: { ...origin, sessionKey: "/project:2" } }),
    update(10, "<thinking>Private</thinking>Visible<tool_use>Private</tool_use>", { publicProgress: origin }),
    update(11, "<tool_call>Private unfinished arguments"),
    update(12, "<tool_result>Private output</tool_result>"),
    update(13, '<plan>[{"id":"private"'),
    update(14, '{"tool_calls":[{"name":"run_command","arguments":{"command":"Private"}}]}'),
  );
  assert.deepEqual(project(state, "en").history.map(({ content, at }) => [content, at]), [["Visible", 5]]);
  for (const patch of [
    { currentSessionId: 2 }, { currentTurnId: "missing" },
    { planLifecycle: { ...state.planLifecycle, sessionEpoch: "other" } },
    { sessionsByWorkspace: { "/project": [{ id: 1, planLifecycleEpoch: "replaced" }] } },
    { conversationTurns: [{ ...state.conversationTurns[0], uiVisibility: "internal" }] },
    { conversationTurns: [{ ...state.conversationTurns[0], runtimeOutcome: { status: "aborted" } }] },
  ]) assert.equal(project({ ...state, ...patch }, "en"), null);
});

test("legacy tool progress is run-bound and history is chronological, deduplicated and bounded", t => {
  const { state, run } = fixture(t);
  state.runtimeV2Checkpoints = {};
  const tool = { type: "tool", toolName: "read_file", turnId: run.turnId, runId: run.runId, toolStatus: "running" };
  state.taskFlow.push(...Array.from({ length: 30 }, (_, i) => update(2 + i, "Message " + i)),
    update(33, "Message 29"), { ...tool, id: 34, target: "/other/private/name.txt" }, { ...tool, id: 35, target: "Private", runId: "other" });
  const value = project(state, "en");
  assert.equal(value.line.target, "name.txt");
  assert.equal(value.feedback.content, "Message 29");
  assert.equal(value.history.filter(m => m.content === "Message 29").length, 1);
  assert.ok(value.history.length <= 24);
  assert.doesNotMatch(JSON.stringify(value), /private/i);
  state.taskFlow.push(...Array.from({ length: 20 }, (_, i) => update(40 + i, i + "x".repeat(3000))));
  const { history } = project(state, "en");
  assert.ok(history.every(m => m.content.length <= 2000));
  assert.ok(history.reduce((total, item) => total + item.content.length, 0) <= 12000);
});

test("formatCapsuleModelLiveLine and remote Capsule cover all 6 client-confirmable progress states, retries, and privacy", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { state, run, signal, model } = fixture(t);
  const activity = model();
  const observer = capsuleStreamObserver(activity, () => true);

  // 0. Preparing
  assert.deepEqual(formatCapsuleModelLiveLine({
    kind: "model", run, commandKey: "k", key: "1", stage: "preparing", startedAt: 10_000,
  }, "en"), { title: "Preparing the model request", streamPhase: "preparing" });
  assert.equal(project(state, "zh").line.title, "正在准备模型请求");

  // 1. Resource wait (acquiring_lane)
  activity.acquiringLane();
  assert.deepEqual(formatCapsuleModelLiveLine({
    kind: "model", run, commandKey: "k", key: "1", stage: "acquiring_lane", startedAt: 10_000,
  }, "en"), { title: "Waiting for an available model slot", streamPhase: "acquiring_lane" });
  assert.equal(project(state, "en").line.title, "Waiting for an available model slot");
  assert.equal(project(state, "zh").line.title, "正在等待可用模型通道");
  assert.equal(project(state, "en").line.waitingSince, undefined);

  // Waiting default
  const firstDispatch = observer.onRequestDispatched();
  assert.equal(project(state, "en").line.title, "Waiting for the model");
  assert.equal(project(state, "zh").line.title, "等待模型响应");
  assert.equal(project(state, "en").line.waitingSince, 10_000);

  // 6a. Transport active, no progress in waiting (via chunk_progress without promptProgress/toolCall)
  activity.reportTransportActivity("first_chunk");
  assert.equal(project(state, "en").line.title, "Waiting for the model");
  activity.reportTransportActivity("chunk_progress");
  assert.equal(project(state, "en").line.title, "Stream active, awaiting effective progress");
  assert.equal(project(state, "zh").line.title, "传输活跃，暂未观察到新进展");
  assert.equal(project(state, "en").line.waitingSince, 10_000);

  // 2. Prefill / context processing clears no-progress and guards against false chunk_progress
  t.mock.timers.tick(500);
  activity.setContext({
    detailZh: "正在分析 App.tsx<thinking>secret_arg</thinking>",
    detailEn: "Analyzing App.tsx<thinking>secret_arg</thinking>",
    estimatedInputTokens: 2_000,
  });
  activity.reportPromptProgress({ processedTokens: 1_000, totalTokens: 2_000 });
  activity.reportTransportActivity("chunk_progress");
  const prefill = project(state, "en");
  assert.equal(prefill.line.title, "Processing context");
  assert.equal(project(state, "zh").line.title, "正在处理上下文");
  assert.equal(prefill.line.waitingSince, 10_000);
  assert.match(prefill.line.detail, /Analyzing App\.tsx.*50%/);
  assert.doesNotMatch(JSON.stringify(prefill), /secret_arg/);

  // Unfinished tool markup in context detail is also stripped cleanly.
  activity.setContext({
    detailZh: "正在分析 App.tsx<tool_call>secret_arg",
    detailEn: "Analyzing App.tsx<tool_call>secret_arg",
  });
  assert.equal(project(state, "en").line.detail, "Analyzing App.tsx");
  activity.setContext(undefined);

  // 3. Model generating (receiving) with private local reasoning kept strictly hidden
  t.mock.timers.tick(500);
  observer.onLocalReasoningSource(() => "SECRET_RAW_REASONING_TEXT");
  observer.onOutputCounts({ reasoningChars: 12, answerChars: 0 });
  const generating = project(state, "en");
  assert.equal(generating.line.title, "Receiving model output");
  assert.equal(project(state, "zh").line.title, "正在接收模型输出");
  assert.equal(generating.line.waitingSince, undefined);
  assert.doesNotMatch(JSON.stringify(generating), /SECRET_RAW_REASONING_TEXT/);

  // 6b. Transport active / stalled in receiving uses lastProgressAt as waitingSince
  t.mock.timers.tick(1_000);
  activity.reportTransportActivity("no_chunk_progress_warning");
  const stalledReceiving = project(state, "en");
  assert.equal(stalledReceiving.line.title, "Stream active, awaiting effective progress");
  assert.equal(stalledReceiving.line.waitingSince, 11_000);

  // Fallback waitingSince when receiving + transportActiveNoProgress has no lastProgressAt
  assert.deepEqual(formatCapsuleModelLiveLine({
    kind: "model", run, commandKey: "k", key: "1", stage: "receiving", startedAt: 9_000,
    transportActiveNoProgress: true,
  }, "zh"), {
    title: "传输活跃，暂未观察到新进展",
    waitingSince: 9_000,
    streamPhase: "transport_active_no_progress",
  });

  // 4a. Assembling tool call from receiving clears no-progress and clears waitingSince
  t.mock.timers.tick(500);
  observer.onToolStarted();
  const assembling = project(state, "en");
  assert.equal(assembling.line.title, "Waiting for complete tool call");
  assert.equal(project(state, "zh").line.title, "等待完整工具调用");
  assert.equal(assembling.line.waitingSince, undefined);

  // 5. Tool execution remains intact even while model activity exists
  const closeTool = beginCapsuleToolActivity({
    run, signal, commandKey: "tool-1", toolName: "read_file", target: "/project/src/app.ts",
  });
  const toolActive = project(state, "en");
  assert.equal(toolActive.line.title, "Reading file");
  assert.equal(toolActive.line.target, "src/app.ts");
  closeTool();
  assert.equal(project(state, "en").line.title, "Waiting for complete tool call");

  // Retry resets state back to waiting_response; tool call assembly can also start directly from waiting
  t.mock.timers.tick(500);
  const retryDispatch = observer.onRequestDispatched();
  assert.equal(project(state, "en").line.title, "Waiting for the model");
  assert.equal(project(state, "en").line.waitingSince, 13_000);
  firstDispatch();
  assert.equal(project(state, "en").line.title, "Waiting for the model");

  activity.reportTransportActivity("chunk_progress");
  assert.equal(project(state, "en").line.title, "Stream active, awaiting effective progress");
  t.mock.timers.tick(200);
  observer.onToolStarted();
  assert.equal(project(state, "en").line.title, "Waiting for complete tool call");
  assert.equal(project(state, "en").line.waitingSince, undefined);

  // Real answer output after warning during tool streaming/receiving clears no-progress to generating_content
  activity.reportTransportActivity("no_chunk_progress_warning");
  assert.equal(project(state, "en").line.title, "Stream active, awaiting effective progress");
  assert.equal(project(state, "en").line.waitingSince, 13_200);
  t.mock.timers.tick(300);
  observer.onOutputCounts({ reasoningChars: 0, answerChars: 8 });
  assert.equal(formatCapsuleModelLiveLine({
    kind: "model", run, commandKey: "k", key: "1", stage: "receiving", startedAt: 13_200,
    transportActiveNoProgress: false, toolCallStreaming: false,
  }, "en").streamPhase, "generating_content");
  retryDispatch();
});
