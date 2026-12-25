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
