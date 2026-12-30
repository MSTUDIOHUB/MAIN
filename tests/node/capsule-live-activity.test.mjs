import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";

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
