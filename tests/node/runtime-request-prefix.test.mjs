import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

function loadTs(sourcePath, mocks, cache = new Map()) {
  const filename = path.resolve(sourcePath);
  if (cache.has(filename)) return cache.get(filename);
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  cache.set(filename, module.exports);
  const source = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: filename,
  }).outputText;
  const require = (name) => {
    if (mocks.has(name)) return mocks.get(name);
    if (name.startsWith(".")) {
      const base = path.resolve(path.dirname(filename), name);
      for (const candidate of [base, `${base}.ts`, path.join(base, "index.ts")]) {
        if (candidate.endsWith(".ts") && fs.existsSync(candidate)) return loadTs(candidate, mocks, cache);
      }
    }
    return localRequire(name);
  };
  new Function("exports", "module", "require", source)(module.exports, module, require);
  cache.set(filename, module.exports);
  return module.exports;
}

test("changing decision guidance leaves the canonical conversation as a stable request prefix", async () => {
  const requests = [];
  const { isLocalProfile, isStreamOutputLimited } = loadTs(path.join(process.cwd(), "src/lib/streaming.ts"), new Map());
  const mocks = new Map([
    ["../../lib/modelLaneCoordinator", {
      acquireModelLane: async () => ({ markFirstToken() {}, release() {}, reportFailure() {} }),
      getModelLaneActiveRequestCount: () => 1,
    }],
    ["../../lib/streaming", { isLocalProfile, isStreamOutputLimited, streamChatCompletion: async (messages, _settings, _callbacks, _signal, _tools, _limit, options) => {
      requests.push({ messages: structuredClone(messages), options });
      return { content: "Answer", semanticContent: "Answer", toolCalls: [], finishReason: "stop", protocolViolation: null };
    } }],
  ]);
  const root = process.cwd();
  const { requestRuntimeV2ProviderOnce } = loadTs(path.join(root, "src/store/runtime/executionProviderRequest.ts"), mocks);
  const { createRuntimeV2LiveExecutionState } = loadTs(path.join(root, "src/store/runtime/executionTypes.ts"), mocks);
  const live = createRuntimeV2LiveExecutionState();
  live.messages = [
    { role: "system", content: "[MAIN RUNTIME V2] stable instructions" },
    { role: "user", content: "Explain the project." },
    { role: "system", content: "[runtime-v2 context: workspace-overview]\nStable workspace facts." },
    { role: "assistant", content: "", tool_calls: [{ id: "read", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "README.md" }) } }] },
    { role: "tool", tool_call_id: "read", content: "Stable README receipt." },
  ];
  const ports = {
    get: () => ({ config: { activeProfile: "local", local: { endpoint: "http://fixture.invalid/v1", model: "fixture", provider: "omlx", toolProtocol: "auto", contextLimit: 32768 } }, conversationTurns: [], agentMessages: [] }),
    context: { turnId: "turn", runWorkspace: "/fixture", phaseLanguage: "en", runtimeRunIntent: "summarize", runtimeContextBudget: { contextLimit: 32768, inputBudget: 24576, outputBudget: 8192 } },
    live, logStoreEvent() {},
  };
  const tools = [{ type: "function", function: { name: "read_file", description: "Read source", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } }];
  const command = { kind: "request_model", phase: "observing", run: { runId: "run", turnId: "turn" }, payload: { mode: "analyze" } };
  const input = { live, ports, command, tools, textEnvelope: false, toolChoice: null, signal: new AbortController().signal };
  await requestRuntimeV2ProviderOnce(input);
  await requestRuntimeV2ProviderOnce({ ...input, command: { ...command, payload: { ...command.payload, recoveryPressure: { reason: "non_novel_evidence", occurrence: 1, stage: "reconsider" } } } });
  const prefix = requests[0].messages.slice(0, -1);
  assert.deepEqual(requests[1].messages.slice(0, -1), prefix, "recovery must not invalidate stable user/source bytes before the changing guidance");
  assert.equal(prefix.at(-1).tool_call_id, "read");
  assert.equal(requests[1].messages.at(-1).role, "system");
  assert.notEqual(requests[1].messages.at(-1).content, requests[0].messages.at(-1).content, "the new recovery instruction remains visible at the frontier");
  assert.ok(requests.every((request) => request.options.contextOwnership === "caller"));
  await requestRuntimeV2ProviderOnce({ ...input, textEnvelope: true });
  assert.deepEqual(requests[2].messages.slice(0, -3), prefix, "protocol instructions also belong after stable history");
});

test("queued guidance reaches only the next v2 request and is retained once during protocol retry", async () => {
  const requests = [];
  const runtime = loadTs("src/lib/runtime/index.ts", new Map());
  const { isLocalProfile, isStreamOutputLimited } = loadTs("src/lib/streaming.ts", new Map());
  const mocks = new Map([
    ["../../lib/modelLaneCoordinator", {
      acquireModelLane: async () => ({ markFirstToken() {}, release() {}, reportFailure() {} }),
      getModelLaneActiveRequestCount: () => 1,
    }],
    ["../../lib/streaming", { isLocalProfile, isStreamOutputLimited, streamChatCompletion: async (messages) => {
      requests.push(structuredClone(messages));
      return { content: "Answer", semanticContent: "Answer", toolCalls: [], finishReason: "stop", protocolViolation: null };
    } }],
  ]);
  const { requestRuntimeV2ProviderOnce } = loadTs("src/store/runtime/executionProviderRequest.ts", mocks);
  const { createRuntimeV2LiveExecutionState } = loadTs("src/store/runtime/executionTypes.ts", mocks);
  const turn = { workspaceKey: "/fixture", sessionKey: "/fixture:1", sessionEpoch: "epoch", clientSubmissionId: "submission", turnId: "turn" };
  const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId, runId: "run", parentRunId: null, attemptId: "attempt" };
  let aggregate = null;
  const add = draft => {
    const sequence = aggregate?.nextSequence ?? 0;
    aggregate = runtime.transition(aggregate, { ...draft, schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence, at: sequence + 1, eventId: `event-${sequence}` });
  };
  add({ type: "turn.admitted", turn, strategy: "execute", objective: "Build the scene", constraints: [], acceptanceCriteria: [] });
  add({ type: "run.started", run, phase: "observing" });
  const schedule = idempotencyKey => {
    const command = { kind: "request_model", phase: "observing", run, idempotencyKey, payload: { mode: "execute" } };
    add({ type: "command.scheduled", run, command });
    return command;
  };
  const inFlight = schedule("in-flight");
  const text = "Inspect the Console before continuing.";
  add({ type: "guidance.admitted", run, text, sourceReceiptId: "receipt" });

  const live = createRuntimeV2LiveExecutionState();
  live.messages = [{ role: "system", content: "[MAIN RUNTIME V2] stable" }, { role: "user", content: "Build the scene", runtimeTurnId: turn.turnId }];
  const ports = {
    get: () => ({ config: { activeProfile: "local", local: { endpoint: "http://fixture.invalid/v1", model: "fixture", provider: "omlx", toolProtocol: "auto", contextLimit: 32768 } },
      runtimeV2Checkpoints: { turn: runtime.createRuntimeV2Checkpoint({ aggregate, revision: aggregate.nextSequence, updatedAt: aggregate.updatedAt }) },
      conversationTurns: [], agentMessages: [] }),
    context: { turnId: "turn", runWorkspace: "/fixture", phaseLanguage: "en", runtimeRunIntent: "execute", runtimeContextBudget: { contextLimit: 32768, inputBudget: 24576, outputBudget: 8192 } },
    live, logStoreEvent() {},
  };
  const tools = [{ type: "function", function: { name: "read_file", description: "Read source", parameters: { type: "object", properties: {} } } }];
  const input = { live, ports, tools, toolChoice: null, signal: new AbortController().signal };
  await requestRuntimeV2ProviderOnce({ ...input, command: inFlight, textEnvelope: false });
  assert.equal(requests[0].filter(message => message.content === text).length, 0);

  add({ type: "provider.responded", run, idempotencyKey: inFlight.idempotencyKey, result: { visibleText: "", toolCalls: [], diagnostics: [] } });
  const next = schedule("next");
  await requestRuntimeV2ProviderOnce({ ...input, command: next, textEnvelope: false });
  await requestRuntimeV2ProviderOnce({ ...input, command: next, textEnvelope: true });
  assert.deepEqual(requests.slice(1).map(request => request.filter(message => message.role === "user" && message.content === text).length), [1, 1]);
  assert.equal(live.messages.filter(message => message.content === text).length, 1);
});

test("workspace mutations preserve messages[0] baseline topology and report staleness at the frontier", () => {
  const { providerHistory } = loadTs(path.join(process.cwd(), "src/store/runtime/executionProviderHistory.ts"), new Map());
  const { providerModeInstruction } = loadTs(path.join(process.cwd(), "src/store/runtime/executionProviderInstruction.ts"), new Map());
  const { createRuntimeV2LiveExecutionState } = loadTs(path.join(process.cwd(), "src/store/runtime/executionTypes.ts"), new Map());
  const live = createRuntimeV2LiveExecutionState();
  const ports = {
    get: () => ({ config: {}, conversationTurns: [{ id: "turn", userPrompt: "Update src/app.ts" }], agentMessages: [] }),
    context: {
      turnId: "turn",
      runWorkspace: "/fixture",
      phaseLanguage: "en",
      runtimeRunIntent: "execute",
      projectBaselineContext: {
        kind: "project_baseline_context",
        schemaVersion: 1,
        parserVersion: 1,
        fingerprints: { overall: "fp-1" },
        workspace: { identity: "ws-1", canonicalPath: "/fixture", vcs: null },
        anchors: [],
        facts: { languages: [], packageManagers: [], runtimes: [], packages: [], scripts: [] },
        topology: [{ path: "src/app.ts", kind: "file" }],
        truncated: { anchors: false, topology: false, scripts: false },
        omissions: [],
        diagnostics: [],
      },
    },
    live,
  };
  const before = providerHistory(live, ports, null, false).messages[0].content;
  const after = providerHistory(live, ports, null, true).messages[0].content;
  assert.equal(after, before, "workspaceMayHaveChanged must not mutate messages[0]");
  assert.match(before, /\[SHALLOW TOPOLOGY\]/);
  const frontier = providerModeInstruction(
    { kind: "request_model", payload: { mode: "execute" } },
    "",
    { hasReadFile: true, hasMutation: true, hasSpawnSubagent: false, hasWaitSubagents: false, workspaceChange: "started", hasBaselineTopology: true },
  );
  assert.match(frontier, /Workspace files have changed since the turn-start baseline snapshot/i);
});

test("skipSessionToolUnlock prevents child tool execution from altering parent unlocked tool schemas", async () => {
  const mocks = new Map([
    ["@tauri-apps/api/core", { invoke: async () => "a.ts" }],
  ]);
  const cache = new Map();
  const { executeTool } = loadTs(path.join(process.cwd(), "src/lib/toolExecutor.ts"), mocks, cache);
  const { filterToCoreAndUnlockedTools, clearUnlockedToolsForSession } = loadTs(path.join(process.cwd(), "src/lib/toolSearch.ts"), mocks, cache);
  const sessionKey = "prefix-stability-child-session";
  clearUnlockedToolsForSession(sessionKey);
  const defs = [
    "read_file", "write_file", "replace_in_file", "apply_patch", "grep_search", "glob_search", "run_command", "run_isolated_test", "tool_search", "get_project_skeleton",
  ].map(name => ({ type: "function", function: { name, description: name, parameters: { type: "object", properties: {} } } }));
  const before = filterToCoreAndUnlockedTools(defs, { sessionKey }).map(d => d.function.name);
  assert.ok(!before.includes("get_project_skeleton"));
  await executeTool("get_project_skeleton", {}, "/fixture", sessionKey, { skipSessionToolUnlock: true });
  const afterChild = filterToCoreAndUnlockedTools(defs, { sessionKey }).map(d => d.function.name);
  assert.deepEqual(afterChild, before, "skipSessionToolUnlock must keep parent tool list unchanged");
  await executeTool("get_project_skeleton", {}, "/fixture", sessionKey);
  const afterParent = filterToCoreAndUnlockedTools(defs, { sessionKey }).map(d => d.function.name);
  assert.ok(afterParent.includes("get_project_skeleton"), "parent calls still unlock as before");
  clearUnlockedToolsForSession(sessionKey);
});

test("boundRuntimeV2ProviderConversation keeps invalidated post-write source under budget and strips it on compaction", () => {
  const { boundRuntimeV2ProviderConversation } = loadTs(path.join(process.cwd(), "src/store/runtime/executionProviderDecisionView.ts"), new Map());
  const { materializedRuntimeV2SourceCoverage } = loadTs(path.join(process.cwd(), "src/store/runtime/executionProviderSourceCoverage.ts"), new Map());
  const postWrite = "Updated file.\nREAD_FILE_RESULT\npath: src/a.ts\ncontentVersion: v1\ntruncated: false\ntotalLines: 1\ntotalChars: 5\nreturnedLines: 1-1\nreturnedChars: 5\n---CONTENT START---\nhello\n---CONTENT END---";
  const messages = [
    { role: "system", content: "[MAIN RUNTIME V2]" },
    { role: "user", content: "Edit src/a.ts" },
    { role: "assistant", content: "", tool_calls: [{ id: "m1", type: "function", function: { name: "replace_in_file", arguments: JSON.stringify({ path: "src/a.ts" }) } }] },
    { role: "tool", tool_call_id: "m1", content: postWrite },
  ];
  const effects = {
    committedMutationTargetsByToolCallId: new Map([["m1", "src/a.ts"]]),
    replayedToolCallIds: new Set(),
    sourceReadVersionsByToolCallId: new Map([["m1", { target: "src/a.ts", version: "v1" }]]),
    invalidatedSourceReadToolCallIds: new Set(["m1"]),
    failedValidationToolCallIds: new Set(),
    rejectedActionIdentities: new Set(),
  };
  const underBudget = boundRuntimeV2ProviderConversation(messages, {
    contextLimit: 32768,
    reservedOutputTokens: 4096,
    inputBudget: 10000,
    measureMessages: (list) => list.reduce((sum, m) => sum + String(m.content || "").length, 0),
  }, effects);
  assert.equal(underBudget[3].content, postWrite, "under-budget fast path keeps cached bytes untouched");
  assert.deepEqual(materializedRuntimeV2SourceCoverage(underBudget, "/fixture", effects), [], "invalidated source still grants no edit coverage");
  const compacted = boundRuntimeV2ProviderConversation(messages, {
    contextLimit: 32768,
    reservedOutputTokens: 4096,
    inputBudget: 120,
    measureMessages: (list) => list.reduce((sum, m) => sum + String(m.content || "").length, 0),
  }, effects);
  assert.doesNotMatch(String(compacted.find(m => m.tool_call_id === "m1")?.content || ""), /READ_FILE_RESULT/);
});

function readWindowResult(target, version, body) {
  const lines = body.split("\n").length;
  return [
    "READ_FILE_RESULT",
    `path: ${target}`,
    `contentVersion: ${version}`,
    "truncated: false",
    `totalLines: ${lines}`,
    `totalChars: ${body.length}`,
    `returnedLines: 1-${lines}`,
    `returnedChars: ${body.length}`,
    "---CONTENT START---",
    body,
    "---CONTENT END---",
  ].join("\n");
}

function charMeasure(list) {
  return list.reduce((sum, m) => {
    const contentLen = typeof m.content === "string" ? m.content.length : JSON.stringify(m.content || "").length;
    const callLen = m.tool_calls ? JSON.stringify(m.tool_calls).length : 0;
    return sum + contentLen + callLen;
  }, 0);
}

test("boundRuntimeV2ProviderConversation with stickyState compacts with hysteresis and preserves prefix until runway fills", () => {
  const { boundRuntimeV2ProviderConversation, createExecuteHistoryCompactionState } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderDecisionView.ts"),
    new Map(),
  );
  const stickyState = createExecuteHistoryCompactionState();
  const makePair = (id, ch, size = 1_500) => [
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id, type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: `echo ${id}` }) } }],
    },
    { role: "tool", tool_call_id: id, content: `[${id}] ${ch.repeat(size)}` },
  ];
  const messages = [
    { role: "system", content: "[MAIN RUNTIME V2] stable" },
    { role: "user", runtimeTurnId: "t1", content: "Complete the task." },
  ];
  for (let i = 1; i <= 8; i += 1) messages.push(...makePair(`c${i}`, String.fromCharCode(64 + i)));
  const inputBudget = 10_000;
  const first = boundRuntimeV2ProviderConversation(messages, {
    contextLimit: 20_000,
    reservedOutputTokens: 4_000,
    inputBudget,
    stickyState,
    measureMessages: charMeasure,
  });
  assert.ok(charMeasure(first) <= Math.floor(inputBudget * 0.72), `expected hysteresis compaction <= 7200, got ${charMeasure(first)}`);
  assert.ok(stickyState.canonicalLength === messages.length);
  const firstPrefixLen = first.length;

  // Appending new exchanges within the runway must keep the compacted prefix byte-for-byte identical.
  messages.push(...makePair("c9", "I", 1_000));
  const second = boundRuntimeV2ProviderConversation(messages, {
    contextLimit: 20_000,
    reservedOutputTokens: 4_000,
    inputBudget,
    stickyState,
    measureMessages: charMeasure,
  });
  assert.equal(second.length, firstPrefixLen + 2);
  assert.deepEqual(second.slice(0, firstPrefixLen), first);

  messages.push(...makePair("c10", "J", 1_000));
  const third = boundRuntimeV2ProviderConversation(messages, {
    contextLimit: 20_000,
    reservedOutputTokens: 4_000,
    inputBudget,
    stickyState,
    measureMessages: charMeasure,
  });
  assert.equal(third.length, firstPrefixLen + 4);
  assert.deepEqual(third.slice(0, firstPrefixLen), first);

  // Pushing past inputBudget triggers one fresh hysteresis compaction down to <= 72%.
  messages.push(...makePair("c11", "K", 6_500));
  const fourth = boundRuntimeV2ProviderConversation(messages, {
    contextLimit: 20_000,
    reservedOutputTokens: 4_000,
    inputBudget,
    stickyState,
    measureMessages: charMeasure,
  });
  assert.ok(charMeasure(fourth) <= Math.floor(inputBudget * 0.72), `expected second compaction <= 7200, got ${charMeasure(fourth)}`);
  assert.equal(stickyState.canonicalLength, messages.length);
});

test("sticky execute prefix invalidates on workspace command invalidation, corrective failure, unmaterialized replay, and pruning flip", () => {
  const { boundRuntimeV2ProviderConversation, createExecuteHistoryCompactionState } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderDecisionView.ts"),
    new Map(),
  );
  const inputBudget = 10_000;
  const baseOpts = (stickyState, extra = {}) => ({
    contextLimit: 20_000,
    reservedOutputTokens: 4_000,
    inputBudget,
    stickyState,
    measureMessages: charMeasure,
    ...extra,
  });
  const emptyEffects = () => ({
    committedMutationTargetsByToolCallId: new Map(),
    replayedToolCallIds: new Set(),
    sourceReadVersionsByToolCallId: new Map(),
    invalidatedSourceReadToolCallIds: new Set(),
    failedValidationToolCallIds: new Set(),
    correctiveMutationFailureToolCallIds: new Set(),
    correctiveReplayTargetsByToolCallId: new Map(),
    rejectedActionIdentities: new Set(),
  });

  // 1. latestWorkspaceCommand invalidating post-write READ_FILE_RESULT in prefix
  {
    const stickyState = createExecuteHistoryCompactionState();
    const postWriteBody = `Updated file.\n${readWindowResult("src/a.ts", "v1", "export const a = 1;")}`;
    const messages = [
      { role: "system", content: "[MAIN RUNTIME V2] stable" },
      { role: "user", runtimeTurnId: "t1", content: "Edit a.ts" },
      { role: "assistant", content: "", tool_calls: [{ id: "old1", type: "function", function: { name: "run_command", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "old1", content: "x".repeat(10_500) },
      { role: "assistant", content: "", tool_calls: [{ id: "m1", type: "function", function: { name: "replace_in_file", arguments: '{"path":"src/a.ts"}' } }] },
      { role: "tool", tool_call_id: "m1", content: postWriteBody },
    ];
    const effects = emptyEffects();
    effects.committedMutationTargetsByToolCallId.set("m1", ["src/a.ts"]);
    effects.sourceReadVersionsByToolCallId.set("m1", { target: "src/a.ts", version: "v1" });
    const first = boundRuntimeV2ProviderConversation(messages, baseOpts(stickyState), effects);
    assert.ok(first.some((m) => m.tool_call_id === "m1" && String(m.content).includes("READ_FILE_RESULT")));
    assert.deepEqual(stickyState.postWriteSourceCallIdsInPrefix, ["m1"]);

    // Now a workspace command invalidates m1's post-write source body.
    messages.push(
      { role: "assistant", content: "", tool_calls: [{ id: "cmd1", type: "function", function: { name: "run_command", arguments: '{"command":"touch src/a.ts"}' } }] },
      { role: "tool", tool_call_id: "cmd1", content: "exitCode: 0" },
    );
    effects.invalidatedSourceReadToolCallIds.add("m1");
    effects.latestWorkspaceCommand = { id: "cmd1", observed: [{ target: "src/a.ts", version: "v2" }] };
    const second = boundRuntimeV2ProviderConversation(messages, baseOpts(stickyState), effects);
    const m1 = second.find((m) => m.tool_call_id === "m1");
    assert.ok(m1 && !String(m1.content).includes("READ_FILE_RESULT"), "stale post-write body must be stripped after re-compaction");
  }

  // 2. new correctiveMutationFailureToolCallIds triggers re-compaction to restore evicted target source
  {
    const stickyState = createExecuteHistoryCompactionState();
    const targetSource = readWindowResult("src/target.ts", "tv1", `export const target = "${"t".repeat(1_000)}";`);
    const messages = [
      { role: "system", content: "[MAIN RUNTIME V2] stable" },
      { role: "user", runtimeTurnId: "t1", content: "Edit target.ts" },
      { role: "assistant", content: "", tool_calls: [{ id: "r-target", type: "function", function: { name: "read_file", arguments: '{"path":"src/target.ts"}' } }] },
      { role: "tool", tool_call_id: "r-target", content: targetSource },
      { role: "assistant", content: "", tool_calls: [{ id: "noise", type: "function", function: { name: "run_command", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "noise", content: "z".repeat(10_500) },
      { role: "assistant", content: "", tool_calls: [{ id: "r-other", type: "function", function: { name: "read_file", arguments: '{"path":"src/other.ts"}' } }] },
      { role: "tool", tool_call_id: "r-other", content: readWindowResult("src/other.ts", "ov1", `export const other = "${"o".repeat(6_500)}";`) },
    ];
    const effects = emptyEffects();
    effects.sourceReadVersionsByToolCallId.set("r-target", { target: "src/target.ts", version: "tv1" });
    effects.sourceReadVersionsByToolCallId.set("r-other", { target: "src/other.ts", version: "ov1" });
    const first = boundRuntimeV2ProviderConversation(messages, baseOpts(stickyState), effects);
    assert.ok(!first.some((m) => m.tool_call_id === "r-target"), "unrelated evicted source starts outside sticky prefix");

    messages.push(
      { role: "assistant", content: "", tool_calls: [{ id: "bad-edit", type: "function", function: { name: "replace_in_file", arguments: '{"path":"src/target.ts"}' } }] },
      { role: "tool", tool_call_id: "bad-edit", content: "ACTION_NOT_EXECUTED: source lease missing" },
    );
    effects.correctiveMutationFailureToolCallIds.add("bad-edit");
    effects.correctiveReplayTargetsByToolCallId.set("bad-edit", ["src/target.ts"]);
    const second = boundRuntimeV2ProviderConversation(messages, baseOpts(stickyState), effects);
    assert.ok(second.some((m) => m.tool_call_id === "r-target" && m.content === targetSource), "re-compaction must restore evicted target source");
  }

  // 3. cached replayedToolCallIds read in tail whose original receipt is missing from prefix triggers re-compaction
  {
    const stickyState = createExecuteHistoryCompactionState();
    const targetSource = readWindowResult("src/replay.ts", "rv1", `export const replay = "${"r".repeat(1_000)}";`);
    const messages = [
      { role: "system", content: "[MAIN RUNTIME V2] stable" },
      { role: "user", runtimeTurnId: "t1", content: "Check replay.ts" },
      { role: "assistant", content: "", tool_calls: [{ id: "r-orig", type: "function", function: { name: "read_file", arguments: '{"path":"src/replay.ts"}' } }] },
      { role: "tool", tool_call_id: "r-orig", content: targetSource },
      { role: "assistant", content: "", tool_calls: [{ id: "noise", type: "function", function: { name: "run_command", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "noise", content: "q".repeat(10_500) },
      { role: "assistant", content: "", tool_calls: [{ id: "r-other", type: "function", function: { name: "read_file", arguments: '{"path":"src/other.ts"}' } }] },
      { role: "tool", tool_call_id: "r-other", content: readWindowResult("src/other.ts", "ov1", `export const other = "${"o".repeat(6_500)}";`) },
    ];
    const effects = emptyEffects();
    effects.sourceReadVersionsByToolCallId.set("r-orig", { target: "src/replay.ts", version: "rv1" });
    effects.sourceReadVersionsByToolCallId.set("r-other", { target: "src/other.ts", version: "ov1" });
    const first = boundRuntimeV2ProviderConversation(messages, baseOpts(stickyState), effects);
    assert.ok(!first.some((m) => m.tool_call_id === "r-orig"));

    messages.push(
      { role: "assistant", content: "", tool_calls: [{ id: "r-replay", type: "function", function: { name: "read_file", arguments: '{"path":"src/replay.ts"}' } }] },
      { role: "tool", tool_call_id: "r-replay", content: "SOURCE_ALREADY_MATERIALIZED: replay.ts" },
    );
    effects.replayedToolCallIds.add("r-replay");
    effects.sourceReadVersionsByToolCallId.set("r-replay", { target: "src/replay.ts", version: "rv1" });
    const second = boundRuntimeV2ProviderConversation(messages, baseOpts(stickyState), effects);
    assert.ok(second.some((m) => m.tool_call_id === "r-orig" && m.content === targetSource), "re-compaction must restore original receipt for replay");
  }

  // 4. flipping pruneStaleExamplesForAlternativeRecovery triggers re-compaction
  {
    const stickyState = createExecuteHistoryCompactionState();
    const messages = [
      { role: "system", content: "[MAIN RUNTIME V2] stable" },
      { role: "user", content: "Old question" },
      { role: "assistant", content: "Note:\n```ts\nconst staleExample = 1;\n```\nKeep finding." },
      { role: "user", runtimeTurnId: "t2", content: "Fix it." },
      { role: "assistant", content: "", tool_calls: [{ id: "old-noise", type: "function", function: { name: "run_command", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "old-noise", content: "w".repeat(10_500) },
      { role: "assistant", content: "", tool_calls: [{ id: "latest-cmd", type: "function", function: { name: "run_command", arguments: '{"command":"status"}' } }] },
      { role: "tool", tool_call_id: "latest-cmd", content: "ok" },
    ];
    const first = boundRuntimeV2ProviderConversation(messages, baseOpts(stickyState, { pruneStaleExamplesForAlternativeRecovery: false }));
    assert.match(JSON.stringify(first), /staleExample/);
    const second = boundRuntimeV2ProviderConversation(messages, baseOpts(stickyState, { pruneStaleExamplesForAlternativeRecovery: true }));
    assert.doesNotMatch(JSON.stringify(second), /staleExample/);
    assert.equal(stickyState.prunedStaleExamples, true);
  }
});

test("pendingTargetPaths preserves earlier untouched read_file receipts over stale writes with intact coverage", () => {
  const { boundRuntimeV2ProviderConversation } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderDecisionView.ts"),
    new Map(),
  );
  const { materializedRuntimeV2SourceCoverage } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderSourceCoverage.ts"),
    new Map(),
  );
  const pendingSource = readWindowResult("src/pending.ts", "sha256-pending-v1", "export function pending() { return 1; }");
  const otherSource = readWindowResult("src/other.ts", "sha256-other-v1", "export function other() { return 2; }");
  const messages = [
    { role: "system", content: "[MAIN RUNTIME V2] stable" },
    { role: "user", runtimeTurnId: "t1", content: "Update done files and pending.ts" },
    { role: "assistant", content: "", tool_calls: [{ id: "r-pending", type: "function", function: { name: "read_file", arguments: '{"path":"src/pending.ts"}' } }] },
    { role: "tool", tool_call_id: "r-pending", content: pendingSource },
    { role: "assistant", content: "", tool_calls: [{ id: "w-done1", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "src/done1.ts", content: "d".repeat(2_000) }) } }] },
    { role: "tool", tool_call_id: "w-done1", content: "Wrote src/done1.ts" },
    { role: "assistant", content: "", tool_calls: [{ id: "w-done2", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "src/done2.ts", content: "e".repeat(2_000) }) } }] },
    { role: "tool", tool_call_id: "w-done2", content: "Wrote src/done2.ts" },
    { role: "assistant", content: "", tool_calls: [{ id: "r-other", type: "function", function: { name: "read_file", arguments: '{"path":"src/other.ts"}' } }] },
    { role: "tool", tool_call_id: "r-other", content: otherSource },
  ];
  const effects = {
    committedMutationTargetsByToolCallId: new Map([
      ["w-done1", ["src/done1.ts"]],
      ["w-done2", ["src/done2.ts"]],
    ]),
    replayedToolCallIds: new Set(),
    sourceReadVersionsByToolCallId: new Map([
      ["r-pending", { target: "src/pending.ts", version: "sha256-pending-v1" }],
      ["r-other", { target: "src/other.ts", version: "sha256-other-v1" }],
    ]),
    invalidatedSourceReadToolCallIds: new Set(),
    failedValidationToolCallIds: new Set(),
    correctiveMutationFailureToolCallIds: new Set(),
    rejectedActionIdentities: new Set(),
  };
  const bounded = boundRuntimeV2ProviderConversation(messages, {
    contextLimit: 20_000,
    reservedOutputTokens: 4_000,
    inputBudget: 2_500,
    pendingTargetPaths: ["src/pending.ts"],
    measureMessages: charMeasure,
  }, effects);
  const retainedPending = bounded.find((m) => m.tool_call_id === "r-pending");
  assert.ok(retainedPending, "pending target read_file receipt must beat stale write_file diffs");
  assert.equal(retainedPending.content, pendingSource, "pending target must keep raw READ_FILE_RESULT instead of SOURCE_ALREADY_MATERIALIZED");
  assert.ok(!bounded.some((m) => m.tool_call_id === "w-done1"), "stale write_file diff should be evicted first");
  const coverage = materializedRuntimeV2SourceCoverage(bounded, "/fixture", effects);
  assert.ok(coverage.some((entry) => entry.target === "src/pending.ts" && entry.version === "sha256-pending-v1"));
});

test("requestRuntimeV2ProviderOnce shares compacted sticky prefix across Execute turns, reasoning retry, and conclude", async () => {
  const requests = [];
  let forceTimeoutOnce = false;
  const { isLocalProfile, isStreamOutputLimited } = loadTs(path.join(process.cwd(), "src/lib/streaming.ts"), new Map());
  const mocks = new Map([
    ["../../lib/modelLaneCoordinator", {
      acquireModelLane: async () => ({ markFirstToken() {}, release() {}, reportFailure() {} }),
      getModelLaneActiveRequestCount: () => 1,
    }],
    ["../../lib/streaming", {
      isLocalProfile,
      isStreamOutputLimited,
      streamChatCompletion: async (messages, _settings, _callbacks, _signal, tools) => {
        requests.push({ messages: structuredClone(messages), tools: structuredClone(tools) });
        if (forceTimeoutOnce) {
          forceTimeoutOnce = false;
          return {
            content: "",
            semanticContent: "",
            reasoningContent: "private draft",
            toolCalls: [],
            finishReason: "length",
            clientStopReason: "reasoning_only_timeout",
            protocolViolation: null,
          };
        }
        return { content: "Done.", semanticContent: "Done.", toolCalls: [], finishReason: "stop", protocolViolation: null };
      },
    }],
  ]);
  const root = process.cwd();
  const { requestRuntimeV2ProviderOnce } = loadTs(path.join(root, "src/store/runtime/executionProviderRequest.ts"), mocks);
  const { createRuntimeV2LiveExecutionState } = loadTs(path.join(root, "src/store/runtime/executionTypes.ts"), mocks);
  const live = createRuntimeV2LiveExecutionState();
  live.messages = [
    { role: "system", content: "[MAIN RUNTIME V2] stable instructions" },
    { role: "user", runtimeTurnId: "turn", content: "Inspect and fix the project." },
  ];
  for (let i = 1; i <= 10; i += 1) {
    live.messages.push(
      { role: "assistant", content: "", tool_calls: [{ id: `cmd-${i}`, type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: `echo ${i}` }) } }] },
      { role: "tool", tool_call_id: `cmd-${i}`, content: `output-${i} ${"x".repeat(4_000)}` },
    );
  }
  const ports = {
    get: () => ({
      config: {
        activeProfile: "local",
        local: {
          endpoint: "http://fixture.invalid/v1",
          model: "fixture",
          provider: "omlx",
          toolProtocol: "auto",
          reasoningRequest: "auto",
          contextLimit: 20_000,
        },
      },
      conversationTurns: [],
      agentMessages: [],
    }),
    context: {
      turnId: "turn",
      runWorkspace: "/fixture",
      phaseLanguage: "en",
      runtimeRunIntent: "execute",
      runtimeContextBudget: { contextLimit: 20_000, inputBudget: 12_000, outputBudget: 4_000 },
    },
    live,
    logStoreEvent() {},
  };
  const tools = [
    { type: "function", function: { name: "read_file", description: "Read source", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
    { type: "function", function: { name: "run_command", description: "Run command", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } },
  ];
  const command = { idempotencyKey: "req-1", kind: "request_model", phase: "acting", run: { sessionKey: "s", sessionEpoch: "e", turnId: "turn", runId: "run", attemptId: "a", parentRunId: null }, payload: { mode: "execute" } };
  const input = { live, ports, command, tools, textEnvelope: false, toolChoice: null, signal: new AbortController().signal };

  // Turn 1 triggers hysteresis compaction down to <= 72% of inputBudget.
  await requestRuntimeV2ProviderOnce(input);
  assert.ok(live.executeCompaction?.canonicalLength > 0);
  const compactedConversation = requests[0].messages.slice(0, -1);

  // Turn 2 appends a small tool exchange inside the runway -> shares exact compacted prefix.
  live.messages.push(
    { role: "assistant", content: "", tool_calls: [{ id: "cmd-11", type: "function", function: { name: "run_command", arguments: '{"command":"echo 11"}' } }] },
    { role: "tool", tool_call_id: "cmd-11", content: "ok-11" },
  );
  await requestRuntimeV2ProviderOnce({ ...input, command: { ...command, idempotencyKey: "req-2" } });
  const turn2Prefix = requests[1].messages.slice(0, -1);
  assert.deepEqual(turn2Prefix.slice(0, compactedConversation.length), compactedConversation);

  // Turn 3 hits reasoning_only_timeout and retries -> retry shares the exact Turn 2 prefix.
  forceTimeoutOnce = true;
  await requestRuntimeV2ProviderOnce({ ...input, command: { ...command, idempotencyKey: "req-3" } });
  const req3Initial = requests[2].messages.slice(0, -1);
  const req3Retry = requests[3].messages.slice(0, -1);
  assert.deepEqual(req3Initial, turn2Prefix);
  assert.deepEqual(req3Retry.slice(0, turn2Prefix.length), turn2Prefix);

  // Final conclude shares the exact compacted prefix (before trailing decision/conclude notes).
  await requestRuntimeV2ProviderOnce({
    ...input,
    tools: [],
    command: { ...command, idempotencyKey: "req-4", phase: "validating", payload: { mode: "conclude" } },
  });
  const concludeReq = requests[4].messages;
  assert.deepEqual(concludeReq.slice(0, turn2Prefix.length), turn2Prefix);
});

function sha256Version(text) {
  const crypto = createRequire(import.meta.url)("node:crypto");
  return `sha256-${crypto.createHash("sha256").update(text).digest("hex")}`;
}

test("an approved Plan read supplies the same exact receipt to history, replay and draft review", () => {
  const cache = new Map();
  const load = name => loadTs("src/store/runtime/" + name + ".ts", new Map(), cache);
  const { restoreRuntimeV2ExecutionHistory, materializedRuntimeV2SourceCoverage } = load("executionProviderHistory");
  const { deriveRuntimeV2ProviderEffectFacts } = load("executionProviderEffectFacts");
  const run = { sessionKey: "/fixture:1", sessionEpoch: "e1", turnId: "turn", runId: "r", attemptId: "a", parentRunId: null };
  const target = "src/index.js";
  const body = "export const enabled = false;";
  const version = sha256Version(body);
  const read = readWindowResult(target, version, body);
  const labeled = "[E2] " + target + "\n" + read;
  const call = { id: "read", name: "read_file", arguments: { path: target } };
  const plan = { id: "plan", revision: 1, digest: "digest", draft: { steps: [{ basis: ["E2"], targets: [target] }] } };
  const command = { kind: "execute_tool", run, idempotencyKey: "read-cmd",
    payload: { toolName: call.name, toolCallId: call.id, arguments: call.arguments } };
  const receipt = { type: "tool.completed", run, sequence: 3, idempotencyKey: command.idempotencyKey,
    status: "succeeded", receiptOrigin: "executed", modelContent: labeled, evidence: [{ id: "E2", kind: "source", target, version }] };
  function restore(changes = {}) {
    const aggregate = {
      turn: { workspaceKey: "/fixture" }, run: { identity: run }, strategy: "plan",
      workPlan: { ...plan, status: "approved" }, sealedWorkPlan: plan, evidence: receipt.evidence, events: [
        { type: "provider.responded", run, sequence: 1, result: { toolCalls: [call] } },
        { type: "command.scheduled", run, sequence: 2, command },
        { ...receipt, ...changes },
        { type: "work_plan.approved", run, sequence: 4, workPlan: plan },
      ],
    };
    const live = load("executionTypes").createRuntimeV2LiveExecutionState();
    restoreRuntimeV2ExecutionHistory(live, aggregate);
    const facts = deriveRuntimeV2ProviderEffectFacts(aggregate);
    const coverage = messages => materializedRuntimeV2SourceCoverage(messages, "/fixture", facts);
    return { messages: live.messages, facts, coverage, original: aggregate.events[2].modelContent };
  }
  const { messages, facts, coverage, original } = restore();
  assert.equal(original, labeled);
  assert.equal(messages.at(-1).content, read);
  assert.equal(facts.sourceReadVersionsByToolCallId.get(call.id).receipt, read);
  assert.equal(coverage(messages)[0].windows[0].content, body);
  const altered = read.replace("= false;", "= true ;");
  assert.deepEqual(coverage([...messages.slice(0, -1), { ...messages.at(-1), content: altered }]), []);
  for (const changes of [
    { modelContent: labeled.replace("[E2]", "[E3]") }, { modelContent: labeled.replace("path: src/", "path: lib/") },
    { modelContent: labeled.replace(version, sha256Version("different")) }, { modelContent: labeled.replace(read, altered) },
    { receiptOrigin: "replayed", evidence: [] }, { run: { ...run, attemptId: "old" } },
  ]) {
    const rejected = restore(changes);
    assert.deepEqual(rejected.coverage(rejected.messages), [], JSON.stringify(changes));
  }
});

test("complete version-verified READ_FILE_RESULT replay preserves sticky prefix and coverage while keeping replayed anti-loop ledger semantics", () => {
  const { boundRuntimeV2ProviderConversation, createExecuteHistoryCompactionState } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderDecisionView.ts"),
    new Map(),
  );
  const { materializedRuntimeV2SourceCoverage, isVerifiedMaterializedReplayWindow } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderSourceCoverage.ts"),
    new Map(),
  );
  const { collectTranscriptToolGroups } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderSourceTranscript.ts"),
    new Map(),
  );
  const { deriveRuntimeV2ProviderEffectFacts } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderEffectFacts.ts"),
    new Map(),
  );
  const runtime = loadTs(path.join(process.cwd(), "src/lib/runtime/index.ts"), new Map());

  const body = `export const replayValue = "${"r".repeat(1_000)}";`;
  const version = sha256Version(body);
  const replayEnvelope = readWindowResult("src/replay.ts", version, body);
  const otherBody = `export const otherValue = "${"o".repeat(6_500)}";`;
  const otherVersion = sha256Version(otherBody);

  // Build real runtime-v2 aggregate matching executionToolPort.ts:
  // r-orig carries source evidence; r-replay carries receiptOrigin: "replayed" and evidence: [].
  const turn = { workspaceKey: "/fixture", sessionKey: "/fixture:1", sessionEpoch: "e1", clientSubmissionId: "sub1", turnId: "t1" };
  const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId, runId: "run1", parentRunId: null, attemptId: "a1" };
  let aggregate = null;
  const add = (draft) => {
    const sequence = aggregate?.nextSequence ?? 0;
    aggregate = runtime.transition(aggregate, {
      ...draft,
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence,
      at: sequence + 1,
      eventId: `ev-${sequence}`,
    });
  };
  add({ type: "turn.admitted", turn, strategy: "execute", objective: "Inspect replay.ts", constraints: [], acceptanceCriteria: [] });
  add({ type: "run.started", run, phase: "acting" });
  const recordRead = (idempotencyKey, toolCallId, target, readVersion, opts = {}) => {
    add({
      type: "command.scheduled",
      run,
      command: { kind: "execute_tool", phase: "acting", run, idempotencyKey, payload: { toolName: "read_file", toolCallId, arguments: { path: target } } },
    });
    add({
      type: "tool.completed",
      run,
      idempotencyKey,
      status: "succeeded",
      receiptOrigin: opts.replayed ? "replayed" : "executed",
      evidence: opts.replayed ? [] : [{ id: `src-${toolCallId}`, kind: "source", target, version: readVersion }],
    });
  };
  recordRead("cmd-orig", "r-orig", "src/replay.ts", version);
  recordRead("cmd-other", "r-other", "src/other.ts", otherVersion);

  const messages = [
    { role: "system", content: "[MAIN RUNTIME V2] stable" },
    { role: "user", runtimeTurnId: "t1", content: "Check replay.ts" },
    { role: "assistant", content: "", tool_calls: [{ id: "r-orig", type: "function", function: { name: "read_file", arguments: '{"path":"src/replay.ts"}' } }] },
    { role: "tool", tool_call_id: "r-orig", content: replayEnvelope },
    { role: "assistant", content: "", tool_calls: [{ id: "noise", type: "function", function: { name: "run_command", arguments: '{"command":"echo noise"}' } }] },
    { role: "tool", tool_call_id: "noise", content: "exitCode: 0\n" + "q".repeat(10_500) },
    { role: "assistant", content: "", tool_calls: [{ id: "r-other", type: "function", function: { name: "read_file", arguments: '{"path":"src/other.ts"}' } }] },
    { role: "tool", tool_call_id: "r-other", content: readWindowResult("src/other.ts", otherVersion, otherBody) },
  ];

  const stickyState = createExecuteHistoryCompactionState();
  const baseOpts = {
    contextLimit: 20_000,
    reservedOutputTokens: 4_000,
    inputBudget: 10_000,
    workspace: "/fixture",
    stickyState,
    measureMessages: charMeasure,
  };
  const firstEffects = deriveRuntimeV2ProviderEffectFacts(aggregate);
  const first = boundRuntimeV2ProviderConversation(messages, baseOpts, firstEffects);
  assert.equal(stickyState.lastDisposition, "compacted_budget");
  assert.ok(!first.some((m) => m.tool_call_id === "r-orig"), "original receipt evicted from initial compacted prefix");

  // Replay emits full READ_FILE_RESULT in rawTail while ledger keeps receiptOrigin: "replayed" and evidence: [].
  recordRead("cmd-replay", "r-replay", "src/replay.ts", version, { replayed: true });
  const replayEvent = aggregate.events.find((e) => e.idempotencyKey === "cmd-replay" && e.type === "tool.completed");
  assert.equal(replayEvent.receiptOrigin, "replayed");
  assert.deepEqual(replayEvent.evidence, []);
  messages.push(
    { role: "assistant", content: "", tool_calls: [{ id: "r-replay", type: "function", function: { name: "read_file", arguments: '{"path":"src/replay.ts"}' } }] },
    { role: "tool", tool_call_id: "r-replay", content: replayEnvelope },
  );

  const replayEffects = deriveRuntimeV2ProviderEffectFacts(aggregate);
  assert.ok(replayEffects.replayedToolCallIds.has("r-replay"));
  assert.equal(replayEffects.sourceReadVersionsByToolCallId.has("r-replay"), false);
  assert.equal(replayEffects.replayedSourceReceiptCountSinceMutation, 1);

  const second = boundRuntimeV2ProviderConversation(messages, baseOpts, replayEffects);
  assert.equal(stickyState.lastDisposition, "reused", "complete version-verified replay must preserve sticky prefix");
  assert.equal(second.length, first.length + 2);
  assert.deepEqual(second.slice(0, first.length), first);

  const replayGroups = collectTranscriptToolGroups(second.slice(-2));
  assert.equal(replayGroups.length, 1);
  assert.equal(
    isVerifiedMaterializedReplayWindow(replayGroups[0], replayGroups[0].calls[0], replayEffects, "/fixture"),
    true,
    "isVerifiedMaterializedReplayWindow must recognize complete version-verified replay envelope",
  );
  // Verified same-boundary replay restores visible write coverage matching
  // isVerifiedMaterializedReplayWindow while keeping ledger anti-loop semantics.
  const replayCoverage = materializedRuntimeV2SourceCoverage(second.slice(-2), "/fixture", replayEffects);
  assert.equal(replayCoverage.length, 1);
  assert.equal(replayCoverage[0].target, "src/replay.ts");
  assert.equal(replayCoverage[0].version, version);
  assert.equal(replayCoverage[0].complete, true);
  const fullCoverage = materializedRuntimeV2SourceCoverage(second, "/fixture", replayEffects);
  assert.equal(fullCoverage.some((entry) => entry.target === "src/replay.ts" && entry.version === version && entry.complete), true);

  // A subsequent direct mutation of src/replay.ts invalidates both r-orig and r-replay.
  add({
    type: "command.scheduled",
    run,
    command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "cmd-write", payload: { toolName: "write_file", toolCallId: "w-1", arguments: { path: "src/replay.ts" } } },
  });
  const nextVersion = sha256Version("export const replayValue = 2;");
  add({
    type: "tool.completed",
    run,
    idempotencyKey: "cmd-write",
    status: "succeeded",
    receiptOrigin: "executed",
    evidence: [{ id: "mut-1", kind: "mutation", target: "src/replay.ts", version: nextVersion }],
  });
  const afterMutationEffects = deriveRuntimeV2ProviderEffectFacts(aggregate);
  assert.ok(afterMutationEffects.invalidatedSourceReadToolCallIds.has("r-replay"));
  assert.equal(
    isVerifiedMaterializedReplayWindow(replayGroups[0], replayGroups[0].calls[0], afterMutationEffects, "/fixture"),
    false,
  );
  assert.deepEqual(
    materializedRuntimeV2SourceCoverage(second.slice(-2), "/fixture", afterMutationEffects),
    [],
    "mutation must revoke replay write coverage immediately",
  );
  boundRuntimeV2ProviderConversation(messages, baseOpts, afterMutationEffects);
  assert.equal(stickyState.lastDisposition, "compacted_invalidated:unmaterialized_replay");
});

test("stub, incomplete, mismatched, or invalidated replays still invalidate sticky prefix with unmaterialized_replay", () => {
  const { boundRuntimeV2ProviderConversation, createExecuteHistoryCompactionState } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderDecisionView.ts"),
    new Map(),
  );
  const { materializedRuntimeV2SourceCoverage, isVerifiedMaterializedReplayWindow } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderSourceCoverage.ts"),
    new Map(),
  );
  const { collectTranscriptToolGroups } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderSourceTranscript.ts"),
    new Map(),
  );
  const emptyEffects = () => ({
    committedMutationTargetsByToolCallId: new Map(),
    replayedToolCallIds: new Set(),
    sourceReadVersionsByToolCallId: new Map(),
    invalidatedSourceReadToolCallIds: new Set(),
    failedValidationToolCallIds: new Set(),
    correctiveMutationFailureToolCallIds: new Set(),
    correctiveReplayTargetsByToolCallId: new Map(),
    rejectedActionIdentities: new Set(),
  });
  const body = `export const replay = "${"r".repeat(1_000)}";`;
  const v1 = sha256Version(body);
  const v2 = sha256Version(body + " // edited");
  const fullV1 = readWindowResult("src/replay.ts", v1, body);
  const fullV2 = readWindowResult("src/replay.ts", v2, body + " // edited");
  const incompleteEnvelope = fullV1.replace("\n---CONTENT END---", "");
  const truncatedNonEmptyEnvelope = fullV1.replace(body, body.slice(0, 20));
  const missingVersionEnvelope = fullV1.replace(`contentVersion: ${v1}\n`, "");

  const cases = [
    { name: "stub body", content: "SOURCE_ALREADY_MATERIALIZED: replay.ts", invalidateOrig: false, invalidateReplay: false },
    { name: "incomplete READ_FILE_RESULT", content: incompleteEnvelope, invalidateOrig: false, invalidateReplay: false },
    { name: "truncated non-empty READ_FILE_RESULT body", content: truncatedNonEmptyEnvelope, invalidateOrig: false, invalidateReplay: false },
    { name: "missing contentVersion", content: missingVersionEnvelope, invalidateOrig: false, invalidateReplay: false },
    { name: "version mismatch", content: fullV2, invalidateOrig: false, invalidateReplay: false },
    { name: "invalidated original fact", content: fullV1, invalidateOrig: true, invalidateReplay: false },
    { name: "invalidated replay call", content: fullV1, invalidateOrig: false, invalidateReplay: true },
  ];

  for (const tc of cases) {
    const stickyState = createExecuteHistoryCompactionState();
    const otherBody = `export const other = "${"o".repeat(6_500)}";`;
    const otherVersion = sha256Version(otherBody);
    const messages = [
      { role: "system", content: "[MAIN RUNTIME V2] stable" },
      { role: "user", runtimeTurnId: "t1", content: "Check replay.ts" },
      { role: "assistant", content: "", tool_calls: [{ id: "r-orig", type: "function", function: { name: "read_file", arguments: '{"path":"src/replay.ts"}' } }] },
      { role: "tool", tool_call_id: "r-orig", content: fullV1 },
      { role: "assistant", content: "", tool_calls: [{ id: "noise", type: "function", function: { name: "run_command", arguments: '{"command":"echo noise"}' } }] },
      { role: "tool", tool_call_id: "noise", content: "exitCode: 0\n" + "q".repeat(10_500) },
      { role: "assistant", content: "", tool_calls: [{ id: "r-other", type: "function", function: { name: "read_file", arguments: '{"path":"src/other.ts"}' } }] },
      { role: "tool", tool_call_id: "r-other", content: readWindowResult("src/other.ts", otherVersion, otherBody) },
    ];
    const effects = emptyEffects();
    effects.sourceReadVersionsByToolCallId.set("r-orig", { target: "src/replay.ts", version: v1 });
    effects.sourceReadVersionsByToolCallId.set("r-other", { target: "src/other.ts", version: otherVersion });
    const opts = {
      contextLimit: 20_000,
      reservedOutputTokens: 4_000,
      inputBudget: 10_000,
      workspace: "/fixture",
      stickyState,
      measureMessages: charMeasure,
    };
    const first = boundRuntimeV2ProviderConversation(messages, opts, effects);
    assert.equal(stickyState.lastDisposition, "compacted_budget", tc.name);
    assert.ok(!first.some((m) => m.tool_call_id === "r-orig"), `${tc.name}: r-orig must start evicted`);

    messages.push(
      { role: "assistant", content: "", tool_calls: [{ id: "r-replay", type: "function", function: { name: "read_file", arguments: '{"path":"src/replay.ts"}' } }] },
      { role: "tool", tool_call_id: "r-replay", content: tc.content },
    );
    effects.replayedToolCallIds.add("r-replay");
    if (tc.invalidateOrig) effects.invalidatedSourceReadToolCallIds.add("r-orig");
    if (tc.invalidateReplay) effects.invalidatedSourceReadToolCallIds.add("r-replay");

    const replayGroups = collectTranscriptToolGroups(messages.slice(-2));
    assert.equal(
      isVerifiedMaterializedReplayWindow(replayGroups[0], replayGroups[0].calls[0], effects, "/fixture"),
      false,
      `${tc.name}: invalid replay must fail verification`,
    );
    const replayOnlyCoverage = materializedRuntimeV2SourceCoverage(messages.slice(-2), "/fixture", effects);
    assert.deepEqual(replayOnlyCoverage, [], `${tc.name}: invalid replay must not grant source coverage`);

    boundRuntimeV2ProviderConversation(messages, opts, effects);
    assert.equal(stickyState.lastDisposition, "compacted_invalidated:unmaterialized_replay", tc.name);
  }
});

test("full compaction emits one bounded evicted command summary note disclaiming authority and stays within budget", () => {
  const { boundRuntimeV2ProviderConversation, createExecuteHistoryCompactionState } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderDecisionView.ts"),
    new Map(),
  );
  const stickyState = createExecuteHistoryCompactionState();
  const messages = [
    { role: "system", content: "[MAIN RUNTIME V2] stable" },
    { role: "user", runtimeTurnId: "t1", content: "Prepare fixtures and verify." },
  ];
  // 14 distinct completed commands; older ones will be evicted during compaction.
  for (let i = 1; i <= 14; i += 1) {
    const exit = i === 3 ? 1 : 0;
    const args = {
      command: i === 2
        ? `python3 scripts/make_fixtures.py --label=${"x".repeat(200)}`
        : `echo step-${i} && ffprobe media-${i}.mp4`,
      ...(i % 2 === 0 ? { cwd: "apps/desktop" } : {}),
    };
    messages.push(
      { role: "assistant", content: "", tool_calls: [{ id: `cmd-${i}`, type: "function", function: { name: "run_command", arguments: JSON.stringify(args) } }] },
      { role: "tool", tool_call_id: `cmd-${i}`, content: `exitCode: ${exit}\n${"z".repeat(1_200)}` },
    );
  }
  // Blocked / preflight-unexecuted commands must NOT appear in historical completed summary
  // even when effects.failedToolCallIds records them as non-succeeded.
  messages.push(
    { role: "assistant", content: "", tool_calls: [{ id: "cmd-blocked", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: "rm -rf /nope" }) } }] },
    { role: "tool", tool_call_id: "cmd-blocked", content: "ACTION_NOT_EXECUTED: blocked by policy" },
    { role: "assistant", content: "", tool_calls: [{ id: "cmd-tool-blocked", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: "echo $? # blocked-var" }) } }] },
    { role: "tool", tool_call_id: "cmd-tool-blocked", content: "TOOL_BLOCKED: shell_variable_expansion" },
    { role: "assistant", content: "", tool_calls: [{ id: "cmd-not-executed", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: "node render.mjs --props ../../outside.json" }) } }] },
    { role: "tool", tool_call_id: "cmd-not-executed", content: "TOOL_NOT_EXECUTED: shell_workspace_path_escape" },
  );
  // One committed mutation after cmd-1..cmd-14 marks evicted pre-edit commands.
  messages.push(
    { role: "assistant", content: "", tool_calls: [{ id: "mut-1", type: "function", function: { name: "write_file", arguments: '{"path":"src/a.ts","content":"x"}' } }] },
    { role: "tool", tool_call_id: "mut-1", content: "Wrote src/a.ts" },
  );
  // Latest workspace command must NOT be duplicated into evicted summary.
  messages.push(
    { role: "assistant", content: "", tool_calls: [{ id: "cmd-latest", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: "node render.mjs --final" }) } }] },
    { role: "tool", tool_call_id: "cmd-latest", content: "exitCode: 0\nok" },
  );

  const effects = {
    committedMutationTargetsByToolCallId: new Map([["mut-1", ["src/a.ts"]]]),
    replayedToolCallIds: new Set(),
    sourceReadVersionsByToolCallId: new Map(),
    invalidatedSourceReadToolCallIds: new Set(),
    failedToolCallIds: new Set(["cmd-3", "cmd-tool-blocked", "cmd-not-executed"]),
    failedValidationToolCallIds: new Set(),
    unexecutedToolCallIds: new Set(),
    latestWorkspaceCommand: { id: "cmd-latest", observed: [] },
    correctiveMutationFailureToolCallIds: new Set(),
    correctiveReplayTargetsByToolCallId: new Map(),
    rejectedActionIdentities: new Set(),
  };

  const inputBudget = 10_000;
  const reclaimBudget = Math.floor(inputBudget * 0.72);
  const compacted = boundRuntimeV2ProviderConversation(messages, {
    contextLimit: 20_000,
    reservedOutputTokens: 4_000,
    inputBudget,
    stickyState,
    measureMessages: charMeasure,
  }, effects);

  assert.equal(stickyState.lastDisposition, "compacted_budget");
  assert.ok(charMeasure(compacted) <= reclaimBudget, `expected <= ${reclaimBudget}, got ${charMeasure(compacted)}`);
  const notes = compacted.filter((m) =>
    m.role === "system" && String(m.content).includes("[runtime-v2 historical command summary")
  );
  assert.equal(notes.length, 1, "must emit exactly one bounded historical summary note");
  assert.equal(compacted.at(-1), notes[0], "summary note must sit at end of compacted prefix");
  const noteText = String(notes[0].content);
  assert.ok(noteText.length <= 1_500, `note must be <= 1500 chars, got ${noteText.length}`);
  assert.match(noteText, /NOT source authority/);
  assert.match(noteText, /NOT re-verification proof after subsequent edits/);
  assert.match(noteText, /pre-edit/);
  assert.match(noteText, /cwd=apps\/desktop/);
  assert.match(noteText, /exit=0/);
  assert.doesNotMatch(noteText, /ACTION_NOT_EXECUTED|rm -rf \/nope|TOOL_BLOCKED|blocked-var|TOOL_NOT_EXECUTED|outside\.json/);
  assert.doesNotMatch(noteText, /node render\.mjs --final/);
  const bulletCount = noteText.split("\n").filter((line) => line.startsWith("- ")).length;
  assert.ok(bulletCount >= 1 && bulletCount <= 10, `expected 1..10 bullets, got ${bulletCount}`);

  // Sticky reuse keeps the exact summary note byte-for-byte stable.
  messages.push(
    { role: "assistant", content: "", tool_calls: [{ id: "cmd-next", type: "function", function: { name: "run_command", arguments: '{"command":"echo after"}' } }] },
    { role: "tool", tool_call_id: "cmd-next", content: "exitCode: 0\nafter" },
  );
  const reused = boundRuntimeV2ProviderConversation(messages, {
    contextLimit: 20_000,
    reservedOutputTokens: 4_000,
    inputBudget,
    stickyState,
    measureMessages: charMeasure,
  }, effects);
  assert.equal(stickyState.lastDisposition, "reused");
  assert.deepEqual(reused.slice(0, compacted.length), compacted);

  // Tight budget: summary note is safely omitted rather than exceeding inputBudget.
  const tightSticky = createExecuteHistoryCompactionState();
  const tightBudget = 300;
  const tight = boundRuntimeV2ProviderConversation(messages, {
    contextLimit: 2_000,
    reservedOutputTokens: 500,
    inputBudget: tightBudget,
    stickyState: tightSticky,
    measureMessages: charMeasure,
  }, effects);
  assert.equal(
    tight.some((m) => String(m.content || "").includes("[runtime-v2 historical command summary")),
    false,
    "tight budget must omit historical summary note instead of exceeding budget",
  );
});

test("lastDisposition reports exact states and requestRuntimeV2ProviderOnce attaches stickyCompactionStatus without editing telemetry builder", async () => {
  const { boundRuntimeV2ProviderConversation, createExecuteHistoryCompactionState } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderDecisionView.ts"),
    new Map(),
  );
  const emptyEffects = () => ({
    committedMutationTargetsByToolCallId: new Map(),
    replayedToolCallIds: new Set(),
    sourceReadVersionsByToolCallId: new Map(),
    invalidatedSourceReadToolCallIds: new Set(),
    failedValidationToolCallIds: new Set(),
    correctiveMutationFailureToolCallIds: new Set(),
    correctiveReplayTargetsByToolCallId: new Map(),
    rejectedActionIdentities: new Set(),
  });
  const baseOpts = (stickyState, extra = {}) => ({
    contextLimit: 20_000,
    reservedOutputTokens: 4_000,
    inputBudget: 10_000,
    stickyState,
    measureMessages: charMeasure,
    ...extra,
  });

  // under_budget
  const s1 = createExecuteHistoryCompactionState();
  boundRuntimeV2ProviderConversation([{ role: "system", content: "s" }, { role: "user", content: "u" }], baseOpts(s1));
  assert.equal(s1.lastDisposition, "under_budget");

  // compacted_budget -> reused -> boundary_mismatch -> options_changed -> workspace_cmd -> corrective_failure -> alt_feedback
  const makeBigHistory = () => [
    { role: "system", content: "[MAIN RUNTIME V2] stable" },
    { role: "user", runtimeTurnId: "t1", content: "Do work" },
    { role: "assistant", content: "", tool_calls: [{ id: "old1", type: "function", function: { name: "run_command", arguments: '{"command":"echo old"}' } }] },
    { role: "tool", tool_call_id: "old1", content: "exitCode: 0\n" + "x".repeat(10_500) },
    { role: "assistant", content: "", tool_calls: [{ id: "m1", type: "function", function: { name: "replace_in_file", arguments: '{"path":"src/a.ts"}' } }] },
    { role: "tool", tool_call_id: "m1", content: `Updated.\n${readWindowResult("src/a.ts", "v1", "export const a = 1;")}` },
  ];

  // boundary_mismatch (head changed)
  {
    const s = createExecuteHistoryCompactionState();
    const msgs = makeBigHistory();
    boundRuntimeV2ProviderConversation(msgs, baseOpts(s), emptyEffects());
    assert.equal(s.lastDisposition, "compacted_budget");
    msgs.push({ role: "user", content: "continue" });
    boundRuntimeV2ProviderConversation(msgs, baseOpts(s), emptyEffects());
    assert.equal(s.lastDisposition, "reused");
    msgs[0] = { role: "system", content: "[MAIN RUNTIME V2] mutated head" };
    boundRuntimeV2ProviderConversation(msgs, baseOpts(s), emptyEffects());
    assert.equal(s.lastDisposition, "compacted_invalidated:boundary_mismatch");
  }

  // options_changed
  {
    const s = createExecuteHistoryCompactionState();
    const msgs = makeBigHistory();
    boundRuntimeV2ProviderConversation(msgs, baseOpts(s, { preferWorkset: false }), emptyEffects());
    boundRuntimeV2ProviderConversation(msgs, baseOpts(s, { preferWorkset: true }), emptyEffects());
    assert.equal(s.lastDisposition, "compacted_invalidated:options_changed");
  }

  // workspace_cmd
  {
    const s = createExecuteHistoryCompactionState();
    const msgs = makeBigHistory();
    const effects = emptyEffects();
    effects.committedMutationTargetsByToolCallId.set("m1", ["src/a.ts"]);
    effects.sourceReadVersionsByToolCallId.set("m1", { target: "src/a.ts", version: "v1" });
    boundRuntimeV2ProviderConversation(msgs, baseOpts(s), effects);
    msgs.push(
      { role: "assistant", content: "", tool_calls: [{ id: "cmd1", type: "function", function: { name: "run_command", arguments: '{"command":"touch src/a.ts"}' } }] },
      { role: "tool", tool_call_id: "cmd1", content: "exitCode: 0" },
    );
    effects.invalidatedSourceReadToolCallIds.add("m1");
    effects.latestWorkspaceCommand = { id: "cmd1", observed: [{ target: "src/a.ts", version: "v2" }] };
    boundRuntimeV2ProviderConversation(msgs, baseOpts(s), effects);
    assert.equal(s.lastDisposition, "compacted_invalidated:workspace_cmd");
  }

  // corrective_failure
  {
    const s = createExecuteHistoryCompactionState();
    const msgs = makeBigHistory();
    const effects = emptyEffects();
    boundRuntimeV2ProviderConversation(msgs, baseOpts(s), effects);
    msgs.push(
      { role: "assistant", content: "", tool_calls: [{ id: "bad1", type: "function", function: { name: "replace_in_file", arguments: '{"path":"src/a.ts"}' } }] },
      { role: "tool", tool_call_id: "bad1", content: "ACTION_NOT_EXECUTED: source lease missing" },
    );
    effects.correctiveMutationFailureToolCallIds.add("bad1");
    boundRuntimeV2ProviderConversation(msgs, baseOpts(s), effects);
    assert.equal(s.lastDisposition, "compacted_invalidated:corrective_failure");
  }

  // alt_feedback
  {
    const s = createExecuteHistoryCompactionState();
    const msgs = [
      ...makeBigHistory(),
      { role: "system", runtimeSystemOrigin: "main_runtime_v2", content: "[runtime-v2 provider feedback: repetition] first" },
    ];
    boundRuntimeV2ProviderConversation(msgs, baseOpts(s, { pruneStaleExamplesForAlternativeRecovery: true }), emptyEffects());
    assert.equal(s.lastDisposition, "compacted_budget");
    msgs.push({ role: "system", runtimeSystemOrigin: "main_runtime_v2", content: "[runtime-v2 provider feedback: repetition] second" });
    boundRuntimeV2ProviderConversation(msgs, baseOpts(s, { pruneStaleExamplesForAlternativeRecovery: true }), emptyEffects());
    assert.equal(s.lastDisposition, "compacted_invalidated:alt_feedback");
  }

  // Integration check: runtime_v2_context_prepared carries stickyCompactionStatus
  const events = [];
  const { isLocalProfile, isStreamOutputLimited } = loadTs(path.join(process.cwd(), "src/lib/streaming.ts"), new Map());
  const mocks = new Map([
    ["../../lib/modelLaneCoordinator", {
      acquireModelLane: async () => ({ markFirstToken() {}, release() {}, reportFailure() {} }),
      getModelLaneActiveRequestCount: () => 1,
    }],
    ["../../lib/streaming", {
      isLocalProfile,
      isStreamOutputLimited,
      streamChatCompletion: async () => ({ content: "Done.", semanticContent: "Done.", toolCalls: [], finishReason: "stop", protocolViolation: null }),
    }],
  ]);
  const { requestRuntimeV2ProviderOnce } = loadTs(path.join(process.cwd(), "src/store/runtime/executionProviderRequest.ts"), mocks);
  const { createRuntimeV2LiveExecutionState } = loadTs(path.join(process.cwd(), "src/store/runtime/executionTypes.ts"), mocks);
  const live = createRuntimeV2LiveExecutionState();
  live.messages = [
    { role: "system", content: "[MAIN RUNTIME V2] stable instructions" },
    { role: "user", runtimeTurnId: "turn", content: "Inspect and fix." },
  ];
  for (let i = 1; i <= 10; i += 1) {
    live.messages.push(
      { role: "assistant", content: "", tool_calls: [{ id: `c-${i}`, type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: `echo ${i}` }) } }] },
      { role: "tool", tool_call_id: `c-${i}`, content: `exitCode: 0\n${"x".repeat(4_000)}` },
    );
  }
  const ports = {
    get: () => ({
      config: { activeProfile: "local", local: { endpoint: "http://fixture.invalid/v1", model: "fixture", provider: "omlx", toolProtocol: "auto", contextLimit: 20_000 } },
      conversationTurns: [],
      agentMessages: [],
    }),
    context: {
      turnId: "turn",
      runWorkspace: "/fixture",
      phaseLanguage: "en",
      runtimeRunIntent: "execute",
      runtimeContextBudget: { contextLimit: 20_000, inputBudget: 12_000, outputBudget: 4_000 },
    },
    live,
    logStoreEvent: (event, payload) => events.push({ event, payload }),
  };
  const tools = [{ type: "function", function: { name: "run_command", description: "Run", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } }];
  const command = { idempotencyKey: "req-1", kind: "request_model", phase: "acting", run: { sessionKey: "s", sessionEpoch: "e", turnId: "turn", runId: "run", attemptId: "a", parentRunId: null }, payload: { mode: "execute" } };
  await requestRuntimeV2ProviderOnce({ live, ports, command, tools, textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
  live.messages.push(
    { role: "assistant", content: "", tool_calls: [{ id: "c-11", type: "function", function: { name: "run_command", arguments: '{"command":"echo 11"}' } }] },
    { role: "tool", tool_call_id: "c-11", content: "exitCode: 0\nok" },
  );
  await requestRuntimeV2ProviderOnce({ live, ports, command: { ...command, idempotencyKey: "req-2" }, tools, textEnvelope: false, toolChoice: null, signal: new AbortController().signal });
  const prepared = events.filter((entry) => entry.event === "runtime_v2_context_prepared").map((entry) => entry.payload.stickyCompactionStatus);
  assert.deepEqual(prepared, ["compacted_budget", "reused"]);
});

test("frontier replay promotes oldest replayed files over older post-mutation replays and keeps prior assistant anchor", () => {
  const { boundRuntimeV2ProviderConversation, createExecuteHistoryCompactionState } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderDecisionView.ts"),
    new Map(),
  );
  const { materializedRuntimeV2SourceCoverage } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderSourceCoverage.ts"),
    new Map(),
  );
  const { deriveRuntimeV2ProviderEffectFacts } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderEffectFacts.ts"),
    new Map(),
  );
  const runtime = loadTs(path.join(process.cwd(), "src/lib/runtime/index.ts"), new Map());

  const turn = { workspaceKey: "/fixture", sessionKey: "/fixture:1", sessionEpoch: "e1", clientSubmissionId: "sub1", turnId: "t2" };
  const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId, runId: "run2", parentRunId: null, attemptId: "a1" };
  let aggregate = null;
  const add = (draft) => {
    const sequence = aggregate?.nextSequence ?? 0;
    aggregate = runtime.transition(aggregate, {
      ...draft,
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence,
      at: sequence + 1,
      eventId: `ev-${sequence}`,
    });
  };
  add({ type: "turn.admitted", turn, strategy: "execute", objective: "Fix render and llm", constraints: [], acceptanceCriteria: [] });
  add({ type: "run.started", run, phase: "acting" });

  const makeFile = (target, marker, padLen) => {
    const body = `export const ${marker} = "${"x".repeat(padLen)}";`;
    const version = sha256Version(body);
    return { target, version, envelope: readWindowResult(target, version, body) };
  };
  const renderFile = makeFile("src/render.mjs", "renderMjs", 1_600);
  const llmFile = makeFile("src/llm.rs", "llmRs", 900);
  const others = [1, 2, 3, 4, 5, 6].map((idx) => makeFile(`src/other${idx}.ts`, `other${idx}`, 1_700));
  const latestFile = makeFile("src/latest.ts", "latestTs", 800);

  const messages = [
    { role: "system", content: "[MAIN RUNTIME V2] stable" },
    { role: "user", content: "Previous turn question" },
    { role: "assistant", content: "PRIOR_TURN_ANCHOR_FINDINGS" },
    { role: "user", runtimeTurnId: "t2", content: "Fix render and llm" },
  ];
  const recordReadPair = (id, files, replayed = false) => {
    const cmdKey = `cmd-${id}`;
    const calls = files.map((file, i) => ({
      id: files.length === 1 ? id : `${id}-${i}`,
      type: "function",
      function: { name: "read_file", arguments: JSON.stringify({ path: file.target }) },
    }));
    messages.push({ role: "assistant", content: "", tool_calls: calls });
    files.forEach((file, i) => {
      const callId = calls[i].id;
      const key = files.length === 1 ? cmdKey : `${cmdKey}-${i}`;
      add({
        type: "command.scheduled",
        run,
        command: {
          kind: "execute_tool", phase: "acting", run, idempotencyKey: key,
          payload: { toolName: "read_file", toolCallId: callId, arguments: { path: file.target } },
        },
      });
      add({
        type: "tool.completed", run, idempotencyKey: key, status: "succeeded",
        receiptOrigin: replayed ? "replayed" : "executed",
        modelContent: file.envelope,
        evidence: replayed ? [] : [{ id: `src-${callId}`, kind: "source", target: file.target, version: file.version }],
      });
      messages.push({ role: "tool", tool_call_id: callId, content: file.envelope });
    });
  };

  // Oldest post-mutation read batch: render.mjs + llm.rs
  recordReadPair("orig-target", [renderFile, llmFile], false);
  // 6 newer files fill the budget and are later replayed
  for (let i = 0; i < others.length; i += 1) {
    recordReadPair(`orig-other-${i}`, [others[i]], false);
  }
  for (let i = 0; i < others.length; i += 1) {
    recordReadPair(`replay-other-${i}`, [others[i]], true);
  }
  recordReadPair("orig-latest", [latestFile], false);
  // Frontier replays the oldest batch (render.mjs + llm.rs)
  recordReadPair("frontier-replay", [renderFile, llmFile], true);

  const effects = deriveRuntimeV2ProviderEffectFacts(aggregate);
  const stickyState = createExecuteHistoryCompactionState();
  const inputBudget = 11_000;
  const bounded = boundRuntimeV2ProviderConversation(messages, {
    contextLimit: 20_000,
    reservedOutputTokens: 4_000,
    inputBudget,
    workspace: "/fixture",
    stickyState,
    measureMessages: charMeasure,
  }, effects);

  assert.ok(charMeasure(bounded) <= inputBudget);
  const coverage = materializedRuntimeV2SourceCoverage(bounded, "/fixture", effects);
  const coveredTargets = new Set(coverage.map((entry) => entry.target));
  assert.ok(coveredTargets.has("src/render.mjs"), "frontier-replayed oldest file src/render.mjs must survive compaction");
  assert.ok(coveredTargets.has("src/llm.rs"), "frontier-replayed oldest file src/llm.rs must survive compaction");
  assert.ok(
    bounded.some((m) => m.role === "assistant" && String(m.content).includes("PRIOR_TURN_ANCHOR_FINDINGS")),
    "prior-turn assistant anchor must not be evicted by older post-mutation replays",
  );
  // Older non-frontier replays are capped under the reclaim watermark rather than filling the full budget.
  const keptOtherCount = others.filter((file) => coveredTargets.has(file.target)).length;
  assert.ok(keptOtherCount < others.length, "reclaim watermark must evict some older non-frontier replays to keep headroom");
});

test("oversized original read batch falls back to standalone frontier replayed pair instead of vanishing", () => {
  const { boundRuntimeV2ProviderConversation, createExecuteHistoryCompactionState } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderDecisionView.ts"),
    new Map(),
  );
  const { materializedRuntimeV2SourceCoverage } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderSourceCoverage.ts"),
    new Map(),
  );
  const { deriveRuntimeV2ProviderEffectFacts } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderEffectFacts.ts"),
    new Map(),
  );
  const runtime = loadTs(path.join(process.cwd(), "src/lib/runtime/index.ts"), new Map());

  const turn = { workspaceKey: "/fixture", sessionKey: "/fixture:1", sessionEpoch: "e1", clientSubmissionId: "sub1", turnId: "t3" };
  const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId, runId: "run3", parentRunId: null, attemptId: "a1" };
  let aggregate = null;
  const add = (draft) => {
    const sequence = aggregate?.nextSequence ?? 0;
    aggregate = runtime.transition(aggregate, {
      ...draft,
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence,
      at: sequence + 1,
      eventId: `ev-${sequence}`,
    });
  };
  add({ type: "turn.admitted", turn, strategy: "execute", objective: "Inspect small.ts", constraints: [], acceptanceCriteria: [] });
  add({ type: "run.started", run, phase: "acting" });

  const smallBody = `export const SHARED_BRIDGE_SYMBOL = 1;\nexport const small = "${"s".repeat(600)}";`;
  const smallVersion = sha256Version(smallBody);
  const smallEnv = readWindowResult("src/small.ts", smallVersion, smallBody);
  const hugeBody = `export const SHARED_BRIDGE_SYMBOL = 1;\nexport const huge = "${"h".repeat(7_000)}";`;
  const hugeVersion = sha256Version(hugeBody);
  const hugeEnv = readWindowResult("src/huge.ts", hugeVersion, hugeBody);

  const tinyBody = "export const tiny = 1;";
  const tinyVersion = sha256Version(tinyBody);
  const tinyEnv = readWindowResult("src/tiny.ts", tinyVersion, tinyBody);
  add({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "cmd-small", payload: { toolName: "read_file", toolCallId: "orig-small", arguments: { path: "src/small.ts" } } } });
  add({ type: "tool.completed", run, idempotencyKey: "cmd-small", status: "succeeded", receiptOrigin: "executed", modelContent: smallEnv, evidence: [{ id: "e-s", kind: "source", target: "src/small.ts", version: smallVersion }] });
  add({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "cmd-huge", payload: { toolName: "read_file", toolCallId: "orig-huge", arguments: { path: "src/huge.ts" } } } });
  add({ type: "tool.completed", run, idempotencyKey: "cmd-huge", status: "succeeded", receiptOrigin: "executed", modelContent: hugeEnv, evidence: [{ id: "e-h", kind: "source", target: "src/huge.ts", version: hugeVersion }] });
  // Earlier replay puts src/huge.ts into replayRecoveryVersionsByPath so (orig-small, orig-huge)
  // stays bundled together in one group exceeding inputBudget.
  add({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "cmd-replay-huge", payload: { toolName: "read_file", toolCallId: "replay-huge", arguments: { path: "src/huge.ts" } } } });
  add({ type: "tool.completed", run, idempotencyKey: "cmd-replay-huge", status: "succeeded", receiptOrigin: "replayed", modelContent: hugeEnv, evidence: [] });
  add({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "cmd-tiny", payload: { toolName: "read_file", toolCallId: "orig-tiny", arguments: { path: "src/tiny.ts" } } } });
  add({ type: "tool.completed", run, idempotencyKey: "cmd-tiny", status: "succeeded", receiptOrigin: "executed", modelContent: tinyEnv, evidence: [{ id: "e-t", kind: "source", target: "src/tiny.ts", version: tinyVersion }] });
  add({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "cmd-replay-small", payload: { toolName: "read_file", toolCallId: "replay-small", arguments: { path: "src/small.ts" } } } });
  add({ type: "tool.completed", run, idempotencyKey: "cmd-replay-small", status: "succeeded", receiptOrigin: "replayed", modelContent: smallEnv, evidence: [] });

  const messages = [
    { role: "system", content: "[MAIN RUNTIME V2] stable" },
    { role: "user", runtimeTurnId: "t3", content: "Inspect small.ts" },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "orig-small", type: "function", function: { name: "read_file", arguments: '{"path":"src/small.ts"}' } },
        { id: "orig-huge", type: "function", function: { name: "read_file", arguments: '{"path":"src/huge.ts"}' } },
      ],
    },
    { role: "tool", tool_call_id: "orig-small", content: smallEnv },
    { role: "tool", tool_call_id: "orig-huge", content: hugeEnv },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "replay-huge", type: "function", function: { name: "read_file", arguments: '{"path":"src/huge.ts"}' } },
      ],
    },
    { role: "tool", tool_call_id: "replay-huge", content: hugeEnv },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "orig-tiny", type: "function", function: { name: "read_file", arguments: '{"path":"src/tiny.ts"}' } },
      ],
    },
    { role: "tool", tool_call_id: "orig-tiny", content: tinyEnv },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "replay-small", type: "function", function: { name: "read_file", arguments: '{"path":"src/small.ts"}' } },
      ],
    },
    { role: "tool", tool_call_id: "replay-small", content: smallEnv },
  ];

  const effects = deriveRuntimeV2ProviderEffectFacts(aggregate);
  const inputBudget = 4_000; // Fits small.ts + tiny.ts, cannot fit orig-small + orig-huge bundle.
  const bounded = boundRuntimeV2ProviderConversation(messages, {
    contextLimit: 8_192,
    reservedOutputTokens: 1_024,
    inputBudget,
    workspace: "/fixture",
    stickyState: createExecuteHistoryCompactionState(),
    measureMessages: charMeasure,
  }, effects);

  assert.ok(charMeasure(bounded) <= inputBudget);
  const coverage = materializedRuntimeV2SourceCoverage(bounded, "/fixture", effects);
  assert.ok(coverage.some((entry) => entry.target === "src/small.ts"));
  assert.equal(bounded.some((m) => m.tool_call_id === "orig-huge"), false);
  assert.equal(bounded.some((m) => m.tool_call_id === "replay-small"), true);

  // Non-throwing appendFrontierReplayedFallbacks path: a primary update_tasks tool group sits
  // between the oversized (orig-small, orig-huge) bundle and frontier replay-small.
  const tasksPayload = '{"status":"tasks_updated","tasks":[]}';
  add({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "cmd-tasks", payload: { toolName: "update_tasks", toolCallId: "tasks-1", arguments: { tasks: [] } } } });
  add({ type: "tool.completed", run, idempotencyKey: "cmd-tasks", status: "succeeded", receiptOrigin: "executed", modelContent: tasksPayload, evidence: [] });
  const messagesWithPrimaryTask = [
    ...messages.slice(0, -2),
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "tasks-1", type: "function", function: { name: "update_tasks", arguments: '{"tasks":[]}' } }],
    },
    { role: "tool", tool_call_id: "tasks-1", content: tasksPayload },
    ...messages.slice(-2),
  ];
  const taskEffects = deriveRuntimeV2ProviderEffectFacts(aggregate);
  const boundedWithTask = boundRuntimeV2ProviderConversation(messagesWithPrimaryTask, {
    contextLimit: 8_192,
    reservedOutputTokens: 1_024,
    inputBudget,
    workspace: "/fixture",
    stickyState: createExecuteHistoryCompactionState(),
    measureMessages: charMeasure,
  }, taskEffects);
  assert.ok(charMeasure(boundedWithTask) <= inputBudget);
  assert.ok(materializedRuntimeV2SourceCoverage(boundedWithTask, "/fixture", taskEffects).some((entry) => entry.target === "src/small.ts"));
  assert.equal(boundedWithTask.some((m) => m.tool_call_id === "orig-huge"), false);
  assert.equal(boundedWithTask.some((m) => m.tool_call_id === "tasks-1"), true);
  assert.equal(boundedWithTask.some((m) => m.tool_call_id === "replay-small"), true);
});

test("read-only run_command with verifiedUnchangedWorkspaceVersions preserves replayed read and sticky prefix", () => {
  const { boundRuntimeV2ProviderConversation, createExecuteHistoryCompactionState } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderDecisionView.ts"),
    new Map(),
  );
  const { deriveRuntimeV2ProviderEffectFacts } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderEffectFacts.ts"),
    new Map(),
  );
  const runtime = loadTs(path.join(process.cwd(), "src/lib/runtime/index.ts"), new Map());

  const turn = { workspaceKey: "/fixture", sessionKey: "/fixture:1", sessionEpoch: "e1", clientSubmissionId: "sub1", turnId: "t4" };
  const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId, runId: "run4", parentRunId: null, attemptId: "a1" };
  let aggregate = null;
  const add = (draft) => {
    const sequence = aggregate?.nextSequence ?? 0;
    aggregate = runtime.transition(aggregate, {
      ...draft,
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence,
      at: sequence + 1,
      eventId: `ev-${sequence}`,
    });
  };
  add({ type: "turn.admitted", turn, strategy: "execute", objective: "Inspect replay.ts", constraints: [], acceptanceCriteria: [] });
  add({ type: "run.started", run, phase: "acting" });

  const body = `export const replay = "${"r".repeat(1_000)}";`;
  const version = sha256Version(body);
  const envelope = readWindowResult("src/replay.ts", version, body);
  const otherBody = `export const other = "${"o".repeat(6_500)}";`;
  const otherVersion = sha256Version(otherBody);

  add({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "c-orig", payload: { toolName: "read_file", toolCallId: "r-orig", arguments: { path: "src/replay.ts" } } } });
  add({ type: "tool.completed", run, idempotencyKey: "c-orig", status: "succeeded", receiptOrigin: "executed", modelContent: envelope, evidence: [{ id: "e-1", kind: "source", target: "src/replay.ts", version }] });
  add({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "c-other", payload: { toolName: "read_file", toolCallId: "r-other", arguments: { path: "src/other.ts" } } } });
  add({ type: "tool.completed", run, idempotencyKey: "c-other", status: "succeeded", receiptOrigin: "executed", evidence: [{ id: "e-2", kind: "source", target: "src/other.ts", version: otherVersion }] });

  const messages = [
    { role: "system", content: "[MAIN RUNTIME V2] stable" },
    { role: "user", runtimeTurnId: "t4", content: "Check replay.ts" },
    { role: "assistant", content: "", tool_calls: [{ id: "r-orig", type: "function", function: { name: "read_file", arguments: '{"path":"src/replay.ts"}' } }] },
    { role: "tool", tool_call_id: "r-orig", content: envelope },
    { role: "assistant", content: "", tool_calls: [{ id: "noise", type: "function", function: { name: "run_command", arguments: '{"command":"echo noise"}' } }] },
    { role: "tool", tool_call_id: "noise", content: "exitCode: 0\n" + "q".repeat(10_500) },
    { role: "assistant", content: "", tool_calls: [{ id: "r-other", type: "function", function: { name: "read_file", arguments: '{"path":"src/other.ts"}' } }] },
    { role: "tool", tool_call_id: "r-other", content: readWindowResult("src/other.ts", otherVersion, otherBody) },
  ];

  const stickyState = createExecuteHistoryCompactionState();
  const opts = { contextLimit: 20_000, reservedOutputTokens: 4_000, inputBudget: 10_000, workspace: "/fixture", stickyState, measureMessages: charMeasure };
  boundRuntimeV2ProviderConversation(messages, opts, deriveRuntimeV2ProviderEffectFacts(aggregate));
  assert.equal(stickyState.lastDisposition, "compacted_budget");

  add({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "c-replay", payload: { toolName: "read_file", toolCallId: "r-replay", arguments: { path: "src/replay.ts" } } } });
  add({ type: "tool.completed", run, idempotencyKey: "c-replay", status: "succeeded", receiptOrigin: "replayed", modelContent: envelope, evidence: [] });
  messages.push(
    { role: "assistant", content: "", tool_calls: [{ id: "r-replay", type: "function", function: { name: "read_file", arguments: '{"path":"src/replay.ts"}' } }] },
    { role: "tool", tool_call_id: "r-replay", content: envelope },
  );
  boundRuntimeV2ProviderConversation(messages, opts, deriveRuntimeV2ProviderEffectFacts(aggregate));
  assert.equal(stickyState.lastDisposition, "reused");

  // Verified read-only run_command confirms src/replay.ts remained unchanged -> sticky prefix stays reused.
  add({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "c-status", payload: { toolName: "run_command", toolCallId: "cmd-status", arguments: { command: "git status --short" } } } });
  add({
    type: "tool.completed", run, idempotencyKey: "c-status", status: "succeeded", receiptOrigin: "executed",
    evidence: [],
    verifiedUnchangedWorkspaceVersions: [{ target: "src/replay.ts", version }, { target: "src/other.ts", version: otherVersion }],
  });
  messages.push(
    { role: "assistant", content: "", tool_calls: [{ id: "cmd-status", type: "function", function: { name: "run_command", arguments: '{"command":"git status --short"}' } }] },
    { role: "tool", tool_call_id: "cmd-status", content: "exitCode: 0\n" },
  );
  const unchangedEffects = deriveRuntimeV2ProviderEffectFacts(aggregate);
  assert.equal(unchangedEffects.invalidatedSourceReadToolCallIds.has("r-replay"), false);
  boundRuntimeV2ProviderConversation(messages, opts, unchangedEffects);
  assert.equal(stickyState.lastDisposition, "reused");

  // Uncovered run_command must invalidate both original and replayed reads.
  add({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "c-touch", payload: { toolName: "run_command", toolCallId: "cmd-touch", arguments: { command: "node script.mjs" } } } });
  add({ type: "tool.completed", run, idempotencyKey: "c-touch", status: "succeeded", receiptOrigin: "executed", evidence: [] });
  messages.push(
    { role: "assistant", content: "", tool_calls: [{ id: "cmd-touch", type: "function", function: { name: "run_command", arguments: '{"command":"node script.mjs"}' } }] },
    { role: "tool", tool_call_id: "cmd-touch", content: "exitCode: 0\n" },
  );
  const touchedEffects = deriveRuntimeV2ProviderEffectFacts(aggregate);
  assert.equal(touchedEffects.invalidatedSourceReadToolCallIds.has("r-orig"), true);
  assert.equal(touchedEffects.invalidatedSourceReadToolCallIds.has("r-replay"), true);
  boundRuntimeV2ProviderConversation(messages, opts, touchedEffects);
  assert.equal(stickyState.lastDisposition, "compacted_invalidated:unmaterialized_replay");
});

test("invalidated sticky execute prefix re-compacts instead of regressing to under_budget when stripped history fits inputBudget", () => {
  const { boundRuntimeV2ProviderConversation, createExecuteHistoryCompactionState } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderDecisionView.ts"),
    new Map(),
  );
  const inputBudget = 10_000;
  const stickyState = createExecuteHistoryCompactionState();
  const postWriteBody = `Updated file.\n${readWindowResult("src/a.ts", "v1", "export const a = " + JSON.stringify("x".repeat(8_000)) + ";")}`;
  const messages = [
    { role: "system", content: "[MAIN RUNTIME V2] stable" },
    { role: "user", runtimeTurnId: "t1", content: "Edit a.ts and verify" },
    { role: "assistant", content: "", tool_calls: [{ id: "old1", type: "function", function: { name: "run_command", arguments: '{"command":"echo old"}' } }] },
    { role: "tool", tool_call_id: "old1", content: "exitCode: 0\n" + "y".repeat(2_500) },
    { role: "assistant", content: "", tool_calls: [{ id: "m1", type: "function", function: { name: "replace_in_file", arguments: '{"path":"src/a.ts"}' } }] },
    { role: "tool", tool_call_id: "m1", content: postWriteBody },
  ];
  const effects = {
    committedMutationTargetsByToolCallId: new Map([["m1", ["src/a.ts"]]]),
    replayedToolCallIds: new Set(),
    sourceReadVersionsByToolCallId: new Map([["m1", { target: "src/a.ts", version: "v1" }]]),
    invalidatedSourceReadToolCallIds: new Set(),
    failedValidationToolCallIds: new Set(),
    correctiveMutationFailureToolCallIds: new Set(),
    correctiveReplayTargetsByToolCallId: new Map(),
    rejectedActionIdentities: new Set(),
  };
  const opts = { contextLimit: 20_000, reservedOutputTokens: 4_000, inputBudget, stickyState, measureMessages: charMeasure };

  boundRuntimeV2ProviderConversation(messages, opts, effects);
  assert.equal(stickyState.lastDisposition, "compacted_budget");

  // Invalidating m1 strips its 8K post-write source body so fastMessages drops well below inputBudget,
  // but an already-compacted session must re-compact instead of flipping back to under_budget.
  messages.push(
    { role: "assistant", content: "", tool_calls: [{ id: "cmd1", type: "function", function: { name: "run_command", arguments: '{"command":"node check.mjs"}' } }] },
    { role: "tool", tool_call_id: "cmd1", content: "exitCode: 0\nok" },
  );
  effects.invalidatedSourceReadToolCallIds.add("m1");
  effects.latestWorkspaceCommand = { id: "cmd1", observed: [{ target: "src/a.ts", version: "v2" }] };
  const afterCmd = boundRuntimeV2ProviderConversation(messages, opts, effects);
  assert.equal(stickyState.lastDisposition, "compacted_invalidated:workspace_cmd");
  assert.equal(stickyState.canonicalLength, messages.length);
  assert.ok(!afterCmd.some((m) => m.tool_call_id === "old1"), "re-compaction must still trim older non-essential tool pairs");

  // Shrinking canonical history below stickyState.canonicalLength resets cleanly to under_budget when it fits.
  boundRuntimeV2ProviderConversation(messages.slice(0, 2), opts, effects);
  assert.equal(stickyState.lastDisposition, "under_budget");
});

test("replayed read superseded by a committed same-file mutation in rawTail keeps sticky prefix reused until an unbounded command runs", () => {
  const { boundRuntimeV2ProviderConversation, createExecuteHistoryCompactionState } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderDecisionView.ts"),
    new Map(),
  );
  const { deriveRuntimeV2ProviderEffectFacts } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderEffectFacts.ts"),
    new Map(),
  );
  const { materializedRuntimeV2SourceCoverage } = loadTs(
    path.join(process.cwd(), "src/store/runtime/executionProviderSourceCoverage.ts"),
    new Map(),
  );
  const runtime = loadTs(path.join(process.cwd(), "src/lib/runtime/index.ts"), new Map());
  const turn = { workspaceKey: "/fixture", sessionKey: "/fixture:1", sessionEpoch: "e1", clientSubmissionId: "sub1", turnId: "t1" };
  const run = { sessionKey: turn.sessionKey, sessionEpoch: turn.sessionEpoch, turnId: turn.turnId, runId: "r1", parentRunId: null, attemptId: "a1" };
  let aggregate = null;
  const add = (draft) => {
    const sequence = aggregate?.nextSequence ?? 0;
    aggregate = runtime.transition(aggregate, {
      ...draft,
      schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence,
      at: 1000 + sequence,
      eventId: `ev-${sequence}`,
    });
  };
  const body = `export const target = "${"t".repeat(1_000)}";`;
  const v1 = sha256Version(body);
  const v2 = sha256Version(body + " // patched");
  const envelope = readWindowResult("src/replay.ts", v1, body);
  const otherBody = `export const other = "${"o".repeat(6_500)}";`;
  const otherVersion = sha256Version(otherBody);

  add({ type: "turn.admitted", turn, strategy: "execute", objective: "Patch replay.ts", constraints: [], acceptanceCriteria: [] });
  add({ type: "run.started", run, phase: "acting" });
  add({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "c-orig", payload: { toolName: "read_file", toolCallId: "r-orig", arguments: { path: "src/replay.ts" } } } });
  add({ type: "tool.completed", run, idempotencyKey: "c-orig", status: "succeeded", receiptOrigin: "executed", modelContent: envelope, evidence: [{ id: "src-1", kind: "source", target: "src/replay.ts", version: v1 }] });
  add({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "c-other", payload: { toolName: "read_file", toolCallId: "r-other", arguments: { path: "src/other.ts" } } } });
  add({ type: "tool.completed", run, idempotencyKey: "c-other", status: "succeeded", receiptOrigin: "executed", modelContent: readWindowResult("src/other.ts", otherVersion, otherBody), evidence: [{ id: "src-2", kind: "source", target: "src/other.ts", version: otherVersion }] });

  const messages = [
    { role: "system", content: "[MAIN RUNTIME V2] stable" },
    { role: "user", runtimeTurnId: "t1", content: "Patch replay.ts" },
    { role: "assistant", content: "", tool_calls: [{ id: "r-orig", type: "function", function: { name: "read_file", arguments: '{"path":"src/replay.ts"}' } }] },
    { role: "tool", tool_call_id: "r-orig", content: envelope },
    { role: "assistant", content: "", tool_calls: [{ id: "noise", type: "function", function: { name: "run_command", arguments: '{"command":"echo noise"}' } }] },
    { role: "tool", tool_call_id: "noise", content: "exitCode: 0\n" + "q".repeat(10_500) },
    { role: "assistant", content: "", tool_calls: [{ id: "r-other", type: "function", function: { name: "read_file", arguments: '{"path":"src/other.ts"}' } }] },
    { role: "tool", tool_call_id: "r-other", content: readWindowResult("src/other.ts", otherVersion, otherBody) },
  ];
  const stickyState = createExecuteHistoryCompactionState();
  const opts = { contextLimit: 20_000, reservedOutputTokens: 4_000, inputBudget: 10_000, workspace: "/fixture", stickyState, measureMessages: charMeasure };
  boundRuntimeV2ProviderConversation(messages, opts, deriveRuntimeV2ProviderEffectFacts(aggregate));
  assert.equal(stickyState.lastDisposition, "compacted_budget");

  add({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "c-replay", payload: { toolName: "read_file", toolCallId: "r-replay", arguments: { path: "src/replay.ts" } } } });
  add({ type: "tool.completed", run, idempotencyKey: "c-replay", status: "succeeded", receiptOrigin: "replayed", modelContent: envelope, evidence: [] });
  messages.push(
    { role: "assistant", content: "", tool_calls: [{ id: "r-replay", type: "function", function: { name: "read_file", arguments: '{"path":"src/replay.ts"}' } }] },
    { role: "tool", tool_call_id: "r-replay", content: envelope },
  );
  boundRuntimeV2ProviderConversation(messages, opts, deriveRuntimeV2ProviderEffectFacts(aggregate));
  assert.equal(stickyState.lastDisposition, "reused");

  // Same-file apply_patch committed in rawTail supersedes r-replay without forcing a full prefix rewrite.
  add({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "c-patch", payload: { toolName: "apply_patch", toolCallId: "p-1", arguments: { patch: "*** Update File: src/replay.ts\n" } } } });
  add({
    type: "tool.completed",
    run,
    idempotencyKey: "c-patch",
    status: "succeeded",
    receiptOrigin: "executed",
    modelContent: `Patched src/replay.ts.\n${readWindowResult("src/replay.ts", v2, body + " // patched")}`,
    evidence: [{ id: "mut-1", kind: "mutation", target: "src/replay.ts", version: v2 }],
  });
  messages.push(
    { role: "assistant", content: "", tool_calls: [{ id: "p-1", type: "function", function: { name: "apply_patch", arguments: '{"patch":"*** Update File: src/replay.ts"}' } }] },
    { role: "tool", tool_call_id: "p-1", content: `Patched src/replay.ts.\n${readWindowResult("src/replay.ts", v2, body + " // patched")}` },
  );
  const afterPatchEffects = deriveRuntimeV2ProviderEffectFacts(aggregate);
  assert.equal(afterPatchEffects.invalidatedSourceReadToolCallIds.has("r-replay"), true);
  assert.deepEqual(
    materializedRuntimeV2SourceCoverage(messages.slice(-4, -2), "/fixture", afterPatchEffects),
    [],
    "mutation must still revoke v1 write coverage for the replayed read",
  );
  boundRuntimeV2ProviderConversation(messages, opts, afterPatchEffects);
  assert.equal(stickyState.lastDisposition, "reused");

  // A subsequent unbounded run_command still invalidates the sticky prefix.
  add({ type: "command.scheduled", run, command: { kind: "execute_tool", phase: "acting", run, idempotencyKey: "c-touch", payload: { toolName: "run_command", toolCallId: "cmd-touch", arguments: { command: "node script.mjs" } } } });
  add({ type: "tool.completed", run, idempotencyKey: "c-touch", status: "succeeded", receiptOrigin: "executed", evidence: [] });
  messages.push(
    { role: "assistant", content: "", tool_calls: [{ id: "cmd-touch", type: "function", function: { name: "run_command", arguments: '{"command":"node script.mjs"}' } }] },
    { role: "tool", tool_call_id: "cmd-touch", content: "exitCode: 0\n" },
  );
  boundRuntimeV2ProviderConversation(messages, opts, deriveRuntimeV2ProviderEffectFacts(aggregate));
  assert.equal(stickyState.lastDisposition, "compacted_invalidated:unmaterialized_replay");
});
