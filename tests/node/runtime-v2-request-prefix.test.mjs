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
  const { requestRuntimeV2ProviderOnce } = loadTs(path.join(root, "src/store/runtimeV2/executionProviderRequest.ts"), mocks);
  const { createRuntimeV2LiveExecutionState } = loadTs(path.join(root, "src/store/runtimeV2/executionTypes.ts"), mocks);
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
  const runtime = loadTs("src/lib/runtime-v2/index.ts", new Map());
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
  const { requestRuntimeV2ProviderOnce } = loadTs("src/store/runtimeV2/executionProviderRequest.ts", mocks);
  const { createRuntimeV2LiveExecutionState } = loadTs("src/store/runtimeV2/executionTypes.ts", mocks);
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
  const { providerHistory } = loadTs(path.join(process.cwd(), "src/store/runtimeV2/executionProviderHistory.ts"), new Map());
  const { providerModeInstruction } = loadTs(path.join(process.cwd(), "src/store/runtimeV2/executionProviderInstruction.ts"), new Map());
  const { createRuntimeV2LiveExecutionState } = loadTs(path.join(process.cwd(), "src/store/runtimeV2/executionTypes.ts"), new Map());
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
    ["@tauri-apps/api/core", { invoke: async () => [{ name: "a.ts", path: "a.ts", is_dir: false }] }],
  ]);
  const cache = new Map();
  const { executeTool } = loadTs(path.join(process.cwd(), "src/lib/toolExecutor.ts"), mocks, cache);
  const { filterToCoreAndUnlockedTools, clearUnlockedToolsForSession } = loadTs(path.join(process.cwd(), "src/lib/toolSearch.ts"), mocks, cache);
  const sessionKey = "prefix-stability-child-session";
  clearUnlockedToolsForSession(sessionKey);
  const defs = [
    "read_file", "write_file", "replace_in_file", "apply_patch", "grep_search", "glob_search", "run_command", "run_isolated_test", "tool_search", "list_directory",
  ].map(name => ({ type: "function", function: { name, description: name, parameters: { type: "object", properties: {} } } }));
  const before = filterToCoreAndUnlockedTools(defs, { sessionKey }).map(d => d.function.name);
  await executeTool("list_directory", { path: "." }, "/fixture", sessionKey, { skipSessionToolUnlock: true });
  const afterChild = filterToCoreAndUnlockedTools(defs, { sessionKey }).map(d => d.function.name);
  assert.deepEqual(afterChild, before, "skipSessionToolUnlock must keep parent tool list unchanged");
  await executeTool("list_directory", { path: "." }, "/fixture", sessionKey);
  const afterParent = filterToCoreAndUnlockedTools(defs, { sessionKey }).map(d => d.function.name);
  assert.ok(afterParent.includes("list_directory"), "parent calls still unlock as before");
  clearUnlockedToolsForSession(sessionKey);
});

test("boundRuntimeV2ProviderConversation keeps invalidated post-write source under budget and strips it on compaction", () => {
  const { boundRuntimeV2ProviderConversation } = loadTs(path.join(process.cwd(), "src/store/runtimeV2/executionProviderDecisionView.ts"), new Map());
  const { materializedRuntimeV2SourceCoverage } = loadTs(path.join(process.cwd(), "src/store/runtimeV2/executionProviderSourceCoverage.ts"), new Map());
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
    path.join(process.cwd(), "src/store/runtimeV2/executionProviderDecisionView.ts"),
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
    path.join(process.cwd(), "src/store/runtimeV2/executionProviderDecisionView.ts"),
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
    path.join(process.cwd(), "src/store/runtimeV2/executionProviderDecisionView.ts"),
    new Map(),
  );
  const { materializedRuntimeV2SourceCoverage } = loadTs(
    path.join(process.cwd(), "src/store/runtimeV2/executionProviderSourceCoverage.ts"),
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
  const { requestRuntimeV2ProviderOnce } = loadTs(path.join(root, "src/store/runtimeV2/executionProviderRequest.ts"), mocks);
  const { createRuntimeV2LiveExecutionState } = loadTs(path.join(root, "src/store/runtimeV2/executionTypes.ts"), mocks);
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
