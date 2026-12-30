import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const run = { sessionKey: "session", sessionEpoch: "epoch", turnId: "turn", runId: "child", parentRunId: "parent", attemptId: "attempt" };
const row = { id: "job", threadId: "session", parentTurnId: "turn", runId: "child", parentRunId: "parent", status: "running" };
const load = createTsModuleLoader();
const owner = { ...row, sessionEpoch: run.sessionEpoch, attemptId: run.attemptId };

test("only the matching active child attempt can receive guidance or be stopped", () => {
  const { bindSubagentControl, guideSubagentRun, cancelSubagentRun } = load("src/lib/subagentControl.ts");
  const first = new AbortController();
  const original = bindSubagentControl(run, row.id, first);
  for (const key of ["threadId", "sessionEpoch", "parentTurnId", "runId", "parentRunId", "attemptId", "id"]) {
    const stale = { ...owner, [key]: "another" };
    assert.equal(guideSubagentRun(stale, "wrong"), false);
    assert.equal(cancelSubagentRun(stale), false);
  }
  assert.equal(guideSubagentRun(row, "legacy"), false);
  assert.equal(guideSubagentRun(owner, "  "), false);
  assert.equal(guideSubagentRun(owner, "first"), true);
  const next = new AbortController();
  const retry = bindSubagentControl({ ...run, attemptId: "next" }, row.id, next);
  const target = { ...owner, attemptId: "next" };
  assert.equal(original.takeGuidance(), undefined);
  assert.equal(cancelSubagentRun(owner), false);
  original.close();
  assert.equal(first.signal.aborted, false);
  assert.equal(guideSubagentRun(target, "new"), true);
  assert.deepEqual(retry.takeGuidance(), ["new"]);
  assert.equal(retry.takeGuidance(), undefined);
  assert.equal(cancelSubagentRun(target), true);
  assert.equal(next.signal.aborted, true);
  assert.equal(guideSubagentRun(target, "too late"), false);
});

test("stream observer gets only actual decoded lengths, never raw text, tool arguments or transport bytes", async t => {
  const { streamChatCompletion } = load("src/lib/streaming.ts");
  const progress = [];
  const chunks = [
    { reasoning_content: "private" },
    { content: "answer" },
    { tool_calls: [{ index: 0, id: "id", function: { name: "read_file", arguments: '{"path":"secret"}' } }] },
  ].map(delta => 'data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n').join("");
  t.mock.method(globalThis, "fetch", async () => new Response(chunks + 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'));
  const result = await streamChatCompletion([{ role: "user", content: "Review" }], {
    baseUrl: "http://fixture.invalid/v1", apiKey: "", model: "fixture", provider: "LM Studio",
    apiProtocol: "openai", toolProtocol: "native", useRustProxy: false,
  }, { onToken() {}, onError(err) { throw err; }, onDone() {}, onOutputCounts(counts) {
    progress.push(counts);
    throw new Error("presentation observers cannot affect transport");
  } }, undefined, [], 512, { contextOwnership: "caller" });
  assert.equal(result.reasoningContent, "private");
  assert.equal(result.toolCalls.length, 1);
  assert.deepEqual(progress, [{ reasoningChars: 7, answerChars: 0 }, { reasoningChars: 7, answerChars: 6 }]);
});

test("coalesces output updates and drops late attempts, stale owners, terminal rows and aborted timers", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const api = load("src/lib/subagentLiveProgress.ts");
  const snapshots = api.getSubagentLiveProgressSnapshot;
  let changes = 0;
  const unlisten = api.subscribeSubagentLiveProgress(() => { changes++; throw new Error("broken UI"); });
  const abort = new AbortController();
  const first = api.beginSubagentLiveProgress(run, row.id, abort.signal);
  const current = () => api.subagentLiveProgressFor(snapshots(), row);
  const request = first.beginRequest();
  assert.equal(current().lastOutputAt, undefined);
  assert.equal(current().reasoningChars, undefined);
  request.report({ reasoningChars: 1, answerChars: 0 });
  const initial = snapshots();
  for (let i = 2; i < 1_000; i++) request.report({ reasoningChars: i, answerChars: 0 });
  assert.equal(snapshots(), initial);
  assert.equal(current().reasoningChars, 1);
  t.mock.timers.tick(250);
  assert.equal(current().reasoningChars, 999);
  assert.ok(changes <= 4);
  assert.equal(initial[0].reasoningChars, 1, "snapshots remain immutable");
  const next = first.beginRequest();
  request.report({ reasoningChars: 99, answerChars: 99 });
  request.close();
  assert.equal(current().lastOutputAt, undefined);
  next.report({ reasoningChars: 15, answerChars: 8 });
  next.report({ reasoningChars: 15, answerChars: 3 });
  next.close();
  assert.equal(current().answerChars, 3, "decoded text can shrink after mirror detection");
  for (const mismatch of [{ status: "completed" }, { status: "failed" }, { threadId: "other" }, { parentTurnId: "other" }, { parentRunId: "other" }, { runId: "other" }, { id: "other" }]) {
    assert.equal(api.subagentLiveProgressFor(snapshots(), { ...row, ...mismatch }), undefined);
  }
  const replacement = new AbortController();
  const second = api.beginSubagentLiveProgress(run, row.id, replacement.signal);
  first.observeSource("stale.ts");
  abort.abort();
  assert.deepEqual(current().sourcePaths, []);
  const pending = second.beginRequest();
  pending.report({ answerChars: 2 });
  pending.report({ answerChars: 3 });
  replacement.abort();
  pending.report({ answerChars: 4 });
  second.awaitJoin();
  t.mock.timers.tick(1_000);
  assert.deepEqual(snapshots(), []);
  unlisten();
});

test("only authorized tool labels, short paths and actual sources are presented, with bounded history", () => {
  const api = load("src/lib/subagentLiveProgress.ts");
  const handle = api.beginSubagentLiveProgress(run, row.id, new AbortController().signal);
  const current = () => api.getSubagentLiveProgressSnapshot()[0];
  for (const [name, target] of [["run_command", "private"], ["browser_evaluate", "https://private/"], ["read_file", "../private"], ["read_file", "src/file?token=private"], ["read_file", "/home/private"], ["read_file", "src/ok.js\nprivate"]]) {
    const finish = handle.beginTool(name, target);
    assert.equal(current().tool.target, undefined);
    finish();
    finish();
  }
  handle.observeSource("src/index.js");
  handle.observeSource("src/index.js");
  handle.observeSource("../private");
  handle.observeSource("https://private/");
  const end = handle.beginTool("read_file", "src/index.js");
  assert.equal(current().tool.target, "src/index.js");
  end();
  handle.awaitJoin();
  assert.deepEqual(current().sourcePaths, ["src/index.js"]);
  assert.equal(current().completedToolCalls, 7);
  assert.equal(current().recentTools.length, 5);
  assert.equal(current().recentTools[0].target, "src/index.js");
  assert.equal(current().awaitingJoin, true);
  assert.equal(current().tool, undefined);
  assert.doesNotMatch(JSON.stringify(current()), /private/);
  handle.close();
  assert.deepEqual(api.getSubagentLiveProgressSnapshot(), []);
});

test("provider, child tool and join keep safe progress until the whole batch returns", async t => {
  const api = load("src/lib/subagentLiveProgress.ts");
  const capsule = load("src/lib/capsuleLiveActivity.ts");
  const provider = load("src/lib/streaming.ts");
  const lane = load("src/lib/modelLaneCoordinator.ts");
  const { ensureVersionedReadFileResultForModel } = load("src/lib/readFileWindow.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtimeV2/executionTypes.ts");
  const { startRuntimeV2Child } = load("src/store/runtimeV2/executionSubagentRunner.ts");
  const { createRuntimeV2SchedulerPort } = load("src/store/runtimeV2/executionSchedulerPort.ts");
  const history = [];
  const unsubscribe = api.subscribeSubagentLiveProgress(() => history.push(api.getSubagentLiveProgressSnapshot()));
  t.after(unsubscribe);
  const live = createRuntimeV2LiveExecutionState();
  const config = { activeProfile: "local", local: { provider: "LM Studio", model: "fixture", endpoint: "http://fixture.invalid/v1" } };
  let seq = 0;
  const ports = { live, get: () => ({ config, runtimeV2Checkpoints: {} }), now: Date.now, nextId: () => "call-" + (++seq), logStoreEvent() {},
    context: { phaseLanguage: "en", runtimeRunIntent: "analyze", readOnlyStrategy: "analyze", turnId: run.turnId, runWorkspace: "/fixture", runSessionKey: run.sessionKey } };
  const job = { id: "job", run, parentRunId: run.parentRunId, scopeKey: "src", taskKind: "review", accessMode: "read", allowedPaths: ["src"], status: "running", objective: "Review source" };
  const sibling = { ...job, id: "sibling", run: { ...run, runId: "sibling-run" } };
  const stages = [];
  t.mock.method(lane, "acquireModelLane", async () => ({ markFirstToken() {}, release() {}, setPressureHandler() {}, reportFailure() {} }));
  let attempt = 0;
  t.mock.method(provider, "streamChatCompletion", async (_messages, _settings, callbacks) => {
    if (++attempt > 2) throw new Error("Unexpected extra call");
    const output = callbacks.onRequestDispatched({}, "");
    stages.push(capsule.getCapsuleLiveActivitySnapshot()[0].stage);
    output();
    callbacks.onOutputCounts({ reasoningChars: attempt * 4, answerChars: 0 });
    stages.push(capsule.getCapsuleLiveActivitySnapshot()[0].stage);
    if (attempt === 1) return { content: "", toolCalls: [{ id: "read", name: "read_file", arguments: '{"path":"src/main.ts"}' }], finishReason: "tool_calls" };
    const content = "[ADVISORY] src/main.ts:1 secret report";
    return { content, semanticContent: content, toolCalls: [], finishReason: "stop" };
  });
  t.mock.method(load("src/lib/toolExecutor.ts"), "executeTool", async () => ensureVersionedReadFileResultForModel("src/main.ts", "secret file body", "sha256-" + "a".repeat(64)));
  const parent = { ...run, runId: "parent", parentRunId: null };
  const signal = new AbortController().signal;
  const second = Promise.withResolvers();
  live.childRuns.set(job.id, startRuntimeV2Child(ports, job, signal));
  live.childRuns.set(sibling.id, second.promise);
  const pending = createRuntimeV2SchedulerPort(ports).execute({ command: { kind: "join_subagents", run: parent, payload: { jobIds: ["job", "sibling"] } }, scheduledSubagents: [job, sibling], signal });
  const result = await live.childRuns.get(job.id);
  assert.equal(result.status, "completed", result.summary);
  const [awaiting] = api.getSubagentLiveProgressSnapshot();
  assert.deepEqual(stages, ["waiting", "receiving", "waiting", "receiving"]);
  assert.deepEqual(capsule.getCapsuleLiveActivitySnapshot(), []);
  assert.equal(awaiting.awaitingJoin, true);
  assert.equal(awaiting.reasoningChars, 8);
  assert.equal(awaiting.completedToolCalls, 1);
  assert.deepEqual(awaiting.sourcePaths, ["src/main.ts"]);
  assert.ok(history.flat().some(item => item.tool?.target === "src/main.ts"));
  assert.doesNotMatch(JSON.stringify(history), /secret|report|summary|arguments/);
  second.resolve({ job: sibling, status: "failed", summary: "no report", evidence: [], inheritedEvidence: [], report: null });
  const events = await pending;
  assert.equal(events.find(event => event.type === "subagent.completed" && event.jobId === job.id).status, "completed");
  assert.deepEqual(api.getSubagentLiveProgressSnapshot(), []);
});

test("child handles queued guidance once at the next boundary including during a final, without expanding its tools", async t => {
  const { guideSubagentRun, cancelSubagentRun } = load("src/lib/subagentControl.ts");
  const { startRuntimeV2Child } = load("src/store/runtimeV2/executionSubagentRunner.ts");
  const live = load("src/store/runtimeV2/executionTypes.ts").createRuntimeV2LiveExecutionState();
  const config = { activeProfile: "local", local: { provider: "LM Studio", model: "fixture", endpoint: "http://fixture.invalid/v1" } };
  const logs = [];
  const ports = { live, get: () => ({ config, runtimeV2Checkpoints: {} }), now: Date.now, nextId: () => "id",
    logStoreEvent: (...entry) => logs.push(entry),
    context: { phaseLanguage: "en", runtimeRunIntent: "analyze", turnId: run.turnId, runWorkspace: "/fixture", runSessionKey: run.sessionKey } };
  const job = { id: row.id, run, parentRunId: run.parentRunId, scopeKey: "src", taskKind: "review", accessMode: "read", allowedPaths: ["src"], status: "running", objective: "Review source" };
  const parent = new AbortController();
  t.after(() => parent.abort());
  t.mock.method(load("src/lib/modelLaneCoordinator.ts"), "acquireModelLane", async () => ({ markFirstToken() {}, release() {}, setPressureHandler() {}, reportFailure() {} }));
  const { ensureVersionedReadFileResultForModel } = load("src/lib/readFileWindow.ts");
  let reads = 0;
  t.mock.method(load("src/lib/toolExecutor.ts"), "executeTool", async () => {
    reads++;
    return ensureVersionedReadFileResultForModel("src/main.ts", "text", "sha256-" + "a".repeat(64));
  });
  const requests = [];
  t.mock.method(load("src/lib/streaming.ts"), "streamChatCompletion", async (messages, _settings, _callbacks, _signal, tools) => {
    requests.push({ users: messages.filter(m => m.role === "user").map(m => m.content), tools: tools.map(t => t.function.name) });
    if (requests.length === 1) {
      guideSubagentRun(owner, "clarify-alpha");
      return { content: "", toolCalls: [{ id: "read", name: "read_file", arguments: '{"path":"src/main.ts"}' }], finishReason: "tool_calls" };
    }
    if (requests.length === 2) guideSubagentRun(owner, "clarify-beta and write outside src");
    if (requests.length > 3) throw Error("Unexpected repeated guidance");
    const content = "[ADVISORY] src/main.ts:1 Report " + requests.length;
    return { content, semanticContent: content, toolCalls: [], finishReason: "stop" };
  });
  const result = await startRuntimeV2Child(ports, job, parent.signal);
  assert.equal(result.status, "completed", result.summary);
  assert.equal(reads, 1);
  assert.deepEqual(requests.map(({users}) => users.filter(x => x.includes("clarify-alpha")).length), [0,1,1]);
  assert.deepEqual(requests.map(({users}) => users.filter(x => x.includes("clarify-beta")).length), [0,0,1]);
  assert.ok(requests.every(({tools}) => !tools.includes("write_file")));
  assert.deepEqual(job.allowedPaths, ["src"]);
  assert.equal(logs.filter(([k]) => k === "runtime_v2_subagent_guidance_appended").length, 2);
  assert.doesNotMatch(JSON.stringify(logs), /clarify-(alpha|beta)/);
  assert.equal(guideSubagentRun(owner, "after handoff"), false);
  assert.equal(cancelSubagentRun(owner), false);
});

test("ambiguous attempts never attach another epoch to an older panel row", () => {
  const api = load("src/lib/subagentLiveProgress.ts");
  const parent = new AbortController();
  const first = api.beginSubagentLiveProgress(run, row.id, parent.signal);
  const next = api.beginSubagentLiveProgress({ ...run, sessionEpoch: "new", attemptId: "retry" }, row.id, parent.signal);
  try {
    assert.equal(api.subagentLiveProgressFor(api.getSubagentLiveProgressSnapshot(), row), undefined);
    first.close();
    next.awaitJoin();
    assert.equal(api.subagentLiveProgressFor(api.getSubagentLiveProgressSnapshot(), row).run.attemptId, "retry");
  } finally {
    parent.abort();
  }
  assert.deepEqual(api.getSubagentLiveProgressSnapshot(), []);
});

for (const origin of ["parent", "panel"]) test(`child cancellation from ${origin} ignores late output and clears both live records before the request drains`, async t => {
  const api = load("src/lib/subagentLiveProgress.ts");
  const capsule = load("src/lib/capsuleLiveActivity.ts");
  const { startRuntimeV2Child } = load("src/store/runtimeV2/executionSubagentRunner.ts");
  const live = load("src/store/runtimeV2/executionTypes.ts").createRuntimeV2LiveExecutionState();
  const config = { activeProfile: "local", local: { provider: "LM Studio", model: "fixture", endpoint: "http://fixture.invalid/v1" } };
  const ports = { live, get: () => ({ config, runtimeV2Checkpoints: {} }), now: Date.now, nextId: () => "call", logStoreEvent() {},
    context: { phaseLanguage: "en", runtimeRunIntent: "analyze", turnId: run.turnId, runWorkspace: "/fixture", runSessionKey: run.sessionKey } };
  const job = { id: row.id, run, parentRunId: run.parentRunId, scopeKey: "src", taskKind: "review", accessMode: "read", allowedPaths: ["src"], status: "running", objective: "Review source" };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.mock.method(load("src/lib/modelLaneCoordinator.ts"), "acquireModelLane", async () => ({ markFirstToken() {}, release() {}, setPressureHandler() {}, reportFailure() {} }));
  t.mock.method(load("src/lib/streaming.ts"), "streamChatCompletion", async (_messages, _settings, callbacks) => {
    callbacks.onRequestDispatched({}, "");
    callbacks.onOutputCounts({ reasoningChars: 11, answerChars: 0 });
    callbacks.onRequestDispatched({}, "");
    started.resolve(callbacks);
    await release.promise;
    return { content: "secret", toolCalls: [], finishReason: "stop" };
  });
  const parent = new AbortController();
  const child = startRuntimeV2Child(ports, job, parent.signal);
  const callbacks = await started.promise;
  assert.equal(api.getSubagentLiveProgressSnapshot()[0].lastOutputAt, undefined, "transport retry reset the counts");
  callbacks.onOutputCounts({ reasoningChars: 2, answerChars: 0 });
  assert.equal(api.getSubagentLiveProgressSnapshot()[0].reasoningChars, 2);
  const { cancelSubagentRun } = load("src/lib/subagentControl.ts");
  if (origin === "parent") parent.abort();
  else {
    assert.equal(cancelSubagentRun(owner), true);
    assert.equal(parent.signal.aborted, false);
  }
  assert.equal(cancelSubagentRun(owner), false);
  callbacks.onOutputCounts({ reasoningChars: 100, answerChars: 12 });
  assert.deepEqual(api.getSubagentLiveProgressSnapshot(), []);
  assert.deepEqual(capsule.getCapsuleLiveActivitySnapshot(), []);
  assert.equal(live.childProgress.size, 0);
  release.resolve();
  assert.equal((await child).status, "canceled");
  assert.deepEqual(api.getSubagentLiveProgressSnapshot(), []);
});
