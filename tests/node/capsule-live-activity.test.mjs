import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const source = fs.readFileSync(new URL("../../src/lib/capsuleLiveActivity.ts", import.meta.url), "utf8");
const module = { exports: {} };
new Function("exports", ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText)(module.exports);
const {
  beginCapsuleModelActivity,
  beginCapsuleToolActivity,
  getCapsuleLiveActivitySnapshot,
  subscribeCapsuleLiveActivity,
} = module.exports;

const run = {
  sessionKey: "workspace:session",
  sessionEpoch: "session-generation",
  turnId: "turn-a",
  runId: "run-a",
  parentRunId: null,
  attemptId: "attempt-a",
};

test("each transport dispatch restarts waiting and only its first decoded output changes the snapshot", (t) => {
  const controller = new AbortController();
  let now = 100;
  t.mock.method(Date, "now", () => now);
  const stages = [];
  const unsubscribe = subscribeCapsuleLiveActivity(() => {
    stages.push(getCapsuleLiveActivitySnapshot()[0]?.stage);
  });
  t.after(() => { controller.abort(); unsubscribe(); });

  const activity = beginCapsuleModelActivity(run, "model-command", controller.signal);
  activity.acquiringLane();
  const firstOutput = activity.requestDispatched();
  const firstWaiting = getCapsuleLiveActivitySnapshot()[0];
  assert.equal(firstWaiting.startedAt, 100);
  now = 500;
  const secondOutput = activity.requestDispatched();
  const waitingSnapshot = getCapsuleLiveActivitySnapshot();
  assert.equal(waitingSnapshot[0].startedAt, 500);
  assert.notEqual(waitingSnapshot[0].key, firstWaiting.key);

  firstOutput();
  assert.equal(getCapsuleLiveActivitySnapshot(), waitingSnapshot);
  secondOutput();
  const receivingSnapshot = getCapsuleLiveActivitySnapshot();
  assert.equal(receivingSnapshot[0].stage, "receiving");
  secondOutput();
  assert.equal(getCapsuleLiveActivitySnapshot(), receivingSnapshot);

  activity.finish();
  assert.deepEqual(stages, ["preparing", "acquiring_lane", "waiting", "waiting", "receiving", undefined]);
});

test("stale finishes and aborts cannot clear the replacement request or another Run's parallel tools", (t) => {
  const originalController = new AbortController();
  const replacementController = new AbortController();
  const unrelatedController = new AbortController();
  const controllers = [originalController, replacementController, unrelatedController];
  t.after(() => controllers.forEach((controller) => controller.abort()));

  const original = beginCapsuleModelActivity(run, "model-command", originalController.signal);
  const staleOutput = original.requestDispatched();
  const replacement = beginCapsuleModelActivity(run, "model-command", replacementController.signal);
  const currentOutput = replacement.requestDispatched();
  const unrelatedRun = { ...run, sessionEpoch: "replacement-session-generation" };
  const firstTool = beginCapsuleToolActivity({
    run: unrelatedRun,
    commandKey: "read-one",
    signal: unrelatedController.signal,
    toolName: "read_file",
    target: "one.ts",
  });
  beginCapsuleToolActivity({
    run: unrelatedRun,
    commandKey: "read-two",
    signal: unrelatedController.signal,
    toolName: "read_file",
    target: "two.ts",
  });

  originalController.abort();
  staleOutput();
  original.finish();
  assert.deepEqual(getCapsuleLiveActivitySnapshot().map(({ commandKey }) => commandKey), [
    "model-command", "read-one", "read-two",
  ]);
  assert.equal(getCapsuleLiveActivitySnapshot()[0].stage, "waiting");
  firstTool();
  replacementController.abort();
  currentOutput();
  assert.deepEqual(getCapsuleLiveActivitySnapshot().map(({ commandKey }) => commandKey), ["read-two"]);
  unrelatedController.abort();
  assert.deepEqual(getCapsuleLiveActivitySnapshot(), []);
});

test("provider public commentary is temporary and scoped to the current Run and transport", (t) => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const activity = beginCapsuleModelActivity(run, "public-output", controller.signal);
  activity.reportPublicCommentary("before dispatch");
  assert.equal(getCapsuleLiveActivitySnapshot()[0].publicCommentary, undefined);
  const receiving = activity.requestDispatched();
  receiving();
  activity.reportPublicCommentary("I will verify the save flow.");
  assert.equal(getCapsuleLiveActivitySnapshot()[0].publicCommentary, "I will verify the save flow.");
  activity.requestDispatched();
  assert.equal(getCapsuleLiveActivitySnapshot()[0].publicCommentary, undefined);
  controller.abort();
  activity.reportPublicCommentary("late output");
  assert.deepEqual(getCapsuleLiveActivitySnapshot(), []);
});

test("reasoning is coalesced, stops on action, and the local preview is bound to one live dispatch", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const { capsuleStreamObserver, getLocalReasoningPreview } = module.exports;
  const controller = new AbortController();
  t.after(() => controller.abort());
  const activity = beginCapsuleModelActivity(run, "reasoning", controller.signal);
  const current = () => getCapsuleLiveActivitySnapshot()[0];
  let enabled = false;
  let reads = 0;
  const observer = capsuleStreamObserver(activity, () => enabled);
  observer.onRequestDispatched();
  observer.onLocalReasoningSource(() => { reads++; return "LOCAL_FIXTURE"; });
  const counts = (reasoningChars, answerChars = 0) => observer.onOutputCounts({ reasoningChars, answerChars });
  counts(1);
  const first = current();
  assert.equal(first.stage, "receiving");
  assert.equal(first.reasoning.startedAt, 1_000);
  assert.equal(getLocalReasoningPreview(first), "");
  assert.equal(reads, 0);
  enabled = true;
  assert.equal(getLocalReasoningPreview(first), "LOCAL_FIXTURE");
  assert.doesNotMatch(JSON.stringify(first), /LOCAL_FIXTURE/);
  assert.equal(getLocalReasoningPreview({ ...first }), "");
  t.mock.timers.tick(50);
  counts(2);
  counts(12);
  assert.equal(current(), first);
  t.mock.timers.tick(150);
  assert.deepEqual(current().reasoning, { chars: 12, startedAt: 1_000, lastAt: 1_050 });
  assert.equal(getLocalReasoningPreview(first), "");
  counts(13);
  observer.onToolStarted();
  const finished = current();
  assert.equal(finished.reasoning.chars, 13);
  assert.equal(finished.reasoning.finishedAt, 1_200);
  counts(99);
  t.mock.timers.tick(300);
  assert.equal(current(), finished);
  enabled = false;
  assert.equal(getLocalReasoningPreview(finished), "");
  enabled = true;
  const retry = capsuleStreamObserver(activity, () => enabled);
  retry.onRequestDispatched();
  assert.equal(getLocalReasoningPreview(finished), "");
  assert.equal(getLocalReasoningPreview(current()), "");
  assert.equal(current().reasoning, undefined);
  observer.onLocalReasoningSource(() => "stale");
  counts(234);
  retry.onLocalReasoningSource(() => "A😀" + "x".repeat(63_999));
  retry.onOutputCounts({ reasoningChars: 64_002, answerChars: 1 });
  assert.equal(current().reasoning.finishedAt, 1_500);
  assert.equal(getLocalReasoningPreview(current()), "x".repeat(63_999));
  const previous = current();
  controller.abort();
  assert.equal(getLocalReasoningPreview(previous), "");
  t.mock.timers.tick(10_000);
  assert.equal(current(), undefined);
});

test("non-local observers receive numeric stats only and a retry clears pending updates", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100 });
  const { capsuleStreamObserver, getLocalReasoningPreview } = module.exports;
  const controller = new AbortController();
  t.after(() => controller.abort());
  const activity = beginCapsuleModelActivity(run, "retry", controller.signal);
  const first = activity.requestDispatched(() => true);
  first.readFrom(() => "stale");
  first.counts({ reasoningChars: 1, answerChars: 0 });
  first.counts({ reasoningChars: 2, answerChars: 0 });
  const observer = capsuleStreamObserver(activity);
  assert.equal(observer.onLocalReasoningSource, undefined);
  observer.onRequestDispatched();
  first.counts({ reasoningChars: 3, answerChars: 0 });
  observer.onOutputCounts({ reasoningChars: 15, answerChars: 0 });
  t.mock.timers.tick(500);
  const [latest] = getCapsuleLiveActivitySnapshot();
  assert.equal(latest.reasoning.chars, 15);
  assert.equal(getLocalReasoningPreview(latest), "");
  observer.onRequestDispatched();
  observer.onToolStarted();
  observer.onOutputCounts({ reasoningChars: 3, answerChars: 0 });
  assert.equal(getCapsuleLiveActivitySnapshot()[0].reasoning, undefined);
});

test("transport activity distinguishes active stream vs no-progress without false positives and clears on real progress", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const { capsuleStreamObserver } = module.exports;
  const controller = new AbortController();
  t.after(() => controller.abort());
  const activity = beginCapsuleModelActivity(run, "transport-progress", controller.signal);
  const observer = capsuleStreamObserver(activity);
  const current = () => getCapsuleLiveActivitySnapshot()[0];

  // Transport events before any active dispatch are ignored.
  activity.reportTransportActivity("first_chunk");
  activity.reportTransportActivity("chunk_progress");
  activity.reportTransportActivity("no_chunk_progress_warning");
  assert.equal(current().transportActive, undefined);
  assert.equal(current().transportActiveNoProgress, undefined);
  assert.equal(current().lastProgressAt, undefined);

  activity.acquiringLane();
  activity.reportTransportActivity("chunk_progress");
  assert.equal(current().stage, "acquiring_lane");
  assert.equal(current().transportActive, undefined);

  observer.onRequestDispatched();
  assert.equal(current().stage, "waiting");

  // first_chunk marks transportActive without claiming no-progress.
  activity.reportTransportActivity("first_chunk");
  assert.equal(current().transportActive, true);
  assert.equal(current().transportActiveNoProgress, undefined);

  // chunk_progress while still waiting with no promptProgress/toolCallStreaming marks no-progress.
  activity.reportTransportActivity("chunk_progress");
  assert.equal(current().transportActive, true);
  assert.equal(current().transportActiveNoProgress, true);

  // Real prompt_progress clears no-progress and guards against false chunk_progress warnings.
  t.mock.timers.tick(50);
  activity.reportPromptProgress({ processedTokens: 400, totalTokens: 1_000 });
  assert.equal(current().transportActiveNoProgress, false);
  assert.equal(current().lastProgressAt, 1_050);
  activity.reportTransportActivity("chunk_progress");
  assert.equal(current().transportActiveNoProgress, false);

  // no_chunk_progress_warning marks no-progress during waiting.
  t.mock.timers.tick(50);
  activity.reportTransportActivity("no_chunk_progress_warning");
  assert.equal(current().transportActiveNoProgress, true);
  assert.equal(current().lastProgressAt, 1_050);

  // Increasing reasoningChars transitions to receiving and clears no-progress immediately.
  t.mock.timers.tick(50);
  observer.onOutputCounts({ reasoningChars: 5, answerChars: 0 });
  assert.equal(current().stage, "receiving");
  assert.equal(current().promptProgress, undefined);
  assert.equal(current().transportActiveNoProgress, false);
  assert.equal(current().lastProgressAt, 1_150);

  // Warning during receiving is cleared immediately by increasing reasoningChars even inside 200ms window.
  t.mock.timers.tick(50);
  activity.reportTransportActivity("no_chunk_progress_warning");
  assert.equal(current().transportActiveNoProgress, true);
  t.mock.timers.tick(50);
  observer.onOutputCounts({ reasoningChars: 12, answerChars: 0 });
  assert.equal(current().transportActiveNoProgress, false);
  assert.equal(current().lastProgressAt, 1_250);

  // Empty/whitespace public commentary does not clear warning; non-empty commentary does.
  t.mock.timers.tick(50);
  activity.reportTransportActivity("no_chunk_progress_warning");
  activity.reportPublicCommentary("   ");
  assert.equal(current().transportActiveNoProgress, true);
  assert.equal(current().lastProgressAt, 1_250);
  activity.reportPublicCommentary("Inspecting the configuration.");
  assert.equal(current().transportActiveNoProgress, false);
  assert.equal(current().lastProgressAt, 1_300);

  // answerChars > 0 clears warning, ends reasoning, and later answer growth continues clearing warnings.
  t.mock.timers.tick(50);
  activity.reportTransportActivity("no_chunk_progress_warning");
  assert.equal(current().transportActiveNoProgress, true);
  t.mock.timers.tick(50);
  observer.onOutputCounts({ reasoningChars: 12, answerChars: 4 });
  assert.equal(current().transportActiveNoProgress, false);
  assert.equal(current().lastProgressAt, 1_400);
  assert.equal(current().reasoning.finishedAt, 1_400);

  t.mock.timers.tick(50);
  activity.reportTransportActivity("no_chunk_progress_warning");
  assert.equal(current().transportActiveNoProgress, true);
  t.mock.timers.tick(50);
  observer.onOutputCounts({ reasoningChars: 12, answerChars: 10 });
  assert.equal(current().transportActiveNoProgress, false);
  assert.equal(current().lastProgressAt, 1_500);
});

test("onToolStarted transitions from waiting or receiving into toolCallStreaming and resets cleanly on retry", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 2_000 });
  const { capsuleStreamObserver, getLocalReasoningPreview } = module.exports;
  const controller = new AbortController();
  t.after(() => controller.abort());
  const activity = beginCapsuleModelActivity(run, "tool-streaming", controller.signal);
  const observer = capsuleStreamObserver(activity, () => true);
  const current = () => getCapsuleLiveActivitySnapshot()[0];

  // Case 1: tool call starts directly from waiting (after chunk_progress warning).
  const firstOutput = observer.onRequestDispatched();
  activity.reportTransportActivity("chunk_progress");
  assert.equal(current().stage, "waiting");
  assert.equal(current().transportActiveNoProgress, true);

  t.mock.timers.tick(100);
  observer.onToolStarted();
  assert.equal(current().stage, "receiving");
  assert.equal(current().toolCallStreaming, true);
  assert.equal(current().transportActiveNoProgress, false);
  assert.equal(current().lastProgressAt, 2_100);
  assert.equal(current().reasoning, undefined);

  // Subsequent late receive() is a no-op and chunk_progress does not mark no-progress during toolCallStreaming.
  t.mock.timers.tick(50);
  firstOutput();
  activity.reportTransportActivity("chunk_progress");
  assert.equal(current().startedAt, 2_100);
  assert.equal(current().transportActiveNoProgress, false);

  // Explicit no_chunk_progress_warning can still flag a stalled tool call stream.
  t.mock.timers.tick(50);
  activity.reportTransportActivity("no_chunk_progress_warning");
  assert.equal(current().transportActiveNoProgress, true);
  assert.equal(current().lastProgressAt, 2_100);

  // Retry via requestDispatched resets all streaming/transport fields and invalidates stale dispatch hooks.
  t.mock.timers.tick(100);
  const secondOutput = observer.onRequestDispatched();
  assert.equal(current().stage, "waiting");
  assert.equal(current().startedAt, 2_300);
  assert.equal(current().toolCallStreaming, undefined);
  assert.equal(current().transportActive, undefined);
  assert.equal(current().transportActiveNoProgress, undefined);
  assert.equal(current().lastProgressAt, undefined);
  assert.equal(current().reasoning, undefined);

  // Stale handle callbacks from first dispatch cannot mutate the replacement dispatch.
  firstOutput();
  firstOutput.startToolCall();
  firstOutput.counts({ reasoningChars: 10, answerChars: 5 });
  assert.equal(current().stage, "waiting");
  assert.equal(current().toolCallStreaming, undefined);

  // Case 2: receiving reasoning -> tool call started stops reasoning, hides raw reasoning, and sets toolCallStreaming.
  observer.onLocalReasoningSource(() => "SECRET_PRIVATE_REASONING");
  observer.onOutputCounts({ reasoningChars: 24, answerChars: 0 });
  assert.equal(current().stage, "receiving");
  assert.equal(getLocalReasoningPreview(current()), "SECRET_PRIVATE_REASONING");
  assert.doesNotMatch(JSON.stringify(getCapsuleLiveActivitySnapshot()), /SECRET_PRIVATE_REASONING/);

  t.mock.timers.tick(80);
  activity.reportTransportActivity("no_chunk_progress_warning");
  assert.equal(current().transportActiveNoProgress, true);
  t.mock.timers.tick(20);
  observer.onToolStarted();
  assert.equal(current().toolCallStreaming, true);
  assert.equal(current().transportActiveNoProgress, false);
  assert.equal(current().lastProgressAt, 2_400);
  assert.equal(current().reasoning.finishedAt, 2_400);
  assert.doesNotMatch(JSON.stringify(getCapsuleLiveActivitySnapshot()), /SECRET_PRIVATE_REASONING/);
  secondOutput();
});

test("executionProviderStream and planProviderStream wire transport lifecycle phases onto capsuleLiveActivity", async (t) => {
  const load = createTsModuleLoader();
  const {
    beginCapsuleModelActivity: loadBeginActivity,
    getCapsuleLiveActivitySnapshot: loadSnapshot,
  } = load("src/lib/capsuleLiveActivity.ts");
  const { createRuntimeV2WireCallbacks } = load("src/store/runtime/executionProviderStream.ts");

  const controller = new AbortController();
  t.after(() => controller.abort());
  const activity = loadBeginActivity(run, "wire-callbacks", controller.signal);
  const current = () => loadSnapshot().find((item) => item.commandKey === "wire-callbacks");
  let firstTokenMarks = 0;
  let responseStarts = 0;
  const timings = [];
  const callbacks = createRuntimeV2WireCallbacks({
    lane: { markFirstToken: () => { firstTokenMarks += 1; } },
    activity,
    logRequestTiming: (stage) => timings.push(stage),
    appendStreamedText: () => {},
    onResponseStarted: () => { responseStarts += 1; },
  })("initial");

  callbacks.onRequestDispatched?.({}, "http://localhost/v1/chat/completions", "stream-1");
  assert.equal(current()?.stage, "waiting");

  callbacks.onLifecycle?.({ phase: "first_chunk", streamId: "stream-1", elapsedMs: 12 });
  assert.equal(current()?.transportActive, true);
  assert.equal(current()?.transportActiveNoProgress, undefined);
  assert.equal(responseStarts, 1);
  assert.ok(timings.includes("first_chunk"));

  callbacks.onLifecycle?.({ phase: "chunk_progress", streamId: "stream-1", elapsedMs: 5_000 });
  assert.equal(current()?.transportActiveNoProgress, true);

  callbacks.onLifecycle?.({ phase: "prompt_progress", processedTokens: 50, totalTokens: 100 });
  assert.equal(current()?.transportActiveNoProgress, false);
  assert.equal(firstTokenMarks, 0);

  callbacks.onLifecycle?.({ phase: "no_chunk_progress_warning", streamId: "stream-1", elapsedMs: 50_000 });
  assert.equal(current()?.transportActiveNoProgress, true);

  callbacks.onToolStarted?.();
  assert.equal(current()?.stage, "receiving");
  assert.equal(current()?.toolCallStreaming, true);
  assert.equal(current()?.transportActiveNoProgress, false);
  activity.finish();

  const observedPlanSnapshots = [];
  const planController = new AbortController();
  t.after(() => planController.abort());
  const planActivity = loadBeginActivity(run, "plan-stream", planController.signal);
  const currentPlan = () => loadSnapshot().find((item) => item.commandKey === "plan-stream");
  const loadPlan = createTsModuleLoader({
    "../../lib/modelLaneCoordinator": {
      acquireModelLane: async () => ({
        markFirstToken() {},
        reportFailure() {},
        release() {},
        setPressureHandler() {},
      }),
    },
    "../../lib/streaming": {
      streamChatCompletion: async (_msgs, _settings, streamCallbacks) => {
        streamCallbacks.onRequestDispatched?.({}, "http://localhost/v1/chat/completions", "plan-stream-1");
        streamCallbacks.onLifecycle?.({ phase: "first_chunk", streamId: "plan-stream-1", elapsedMs: 5 });
        observedPlanSnapshots.push({ ...currentPlan() });
        streamCallbacks.onLifecycle?.({ phase: "chunk_progress", streamId: "plan-stream-1", elapsedMs: 5_005 });
        observedPlanSnapshots.push({ ...currentPlan() });
        streamCallbacks.onLifecycle?.({ phase: "prompt_progress", processedTokens: 40, totalTokens: 100, percent: 40 });
        observedPlanSnapshots.push({ ...currentPlan() });
        streamCallbacks.onLifecycle?.({ phase: "no_chunk_progress_warning", streamId: "plan-stream-1", elapsedMs: 50_005 });
        observedPlanSnapshots.push({ ...currentPlan() });
        streamCallbacks.onToolStarted?.();
        observedPlanSnapshots.push({ ...currentPlan() });
        return { content: "", toolCalls: [], usage: {}, protocolViolation: null };
      },
    },
  });
  const { executePlanProviderStream } = loadPlan("src/store/runtime/planProviderStream.ts");
  await executePlanProviderStream({
    config: { activeProfile: "cloud" },
    requestTokenBudget: 2_048,
    parentRunId: run.runId,
    runId: run.runId,
    turnId: run.turnId,
    sessionKey: run.sessionKey,
    requestId: "req-plan-stream",
    requestTrace: {},
    deadlineAt: Date.now() + 30_000,
    requestTimeoutMs: 10_000,
    requestAbort: planController,
    activity: planActivity,
    requestMessages: [{ role: "user", content: "Plan" }],
    requestSettings: {
      baseUrl: "http://localhost/v1",
      apiKey: "fixture",
      model: "fixture",
      provider: "OpenAI Compatible",
      apiProtocol: "openai",
      apiFormat: "chat_completions",
      toolProtocol: "native",
      useRustProxy: false,
    },
    offeredTools: [],
    transport: "tool_calls",
    allowPublicText: false,
    logStoreEvent() {},
  });
  assert.deepEqual(observedPlanSnapshots.map((snap) => ({
    stage: snap.stage,
    transportActive: snap.transportActive,
    transportActiveNoProgress: snap.transportActiveNoProgress,
    toolCallStreaming: snap.toolCallStreaming,
  })), [
    { stage: "waiting", transportActive: true, transportActiveNoProgress: undefined, toolCallStreaming: undefined },
    { stage: "waiting", transportActive: true, transportActiveNoProgress: true, toolCallStreaming: undefined },
    { stage: "waiting", transportActive: true, transportActiveNoProgress: false, toolCallStreaming: undefined },
    { stage: "waiting", transportActive: true, transportActiveNoProgress: true, toolCallStreaming: undefined },
    { stage: "receiving", transportActive: true, transportActiveNoProgress: false, toolCallStreaming: true },
  ]);
  planActivity.finish();
});
