import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const workspaceRoot = process.cwd();

function loadTsWithMocks(sourcePath, mocks, cache = new Map()) {
  const normalized = path.resolve(sourcePath);
  if (cache.has(normalized)) return cache.get(normalized);
  const source = fs.readFileSync(normalized, "utf8");
  const localRequire = createRequire(normalized);
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: normalized,
  }).outputText;
  const module = { exports: {} };
  cache.set(normalized, module.exports);
  const runtimeRequire = (specifier) => {
    if (mocks.has(specifier)) return mocks.get(specifier);
    if (specifier.startsWith(".")) {
      const base = path.resolve(path.dirname(normalized), specifier);
      for (const candidate of [
        base,
        `${base}.ts`,
        path.join(base, "index.ts"),
      ]) {
        if (fs.existsSync(candidate) && candidate.endsWith(".ts")) {
          return loadTsWithMocks(candidate, mocks, cache);
        }
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", output)(
    module.exports,
    module,
    runtimeRequire,
  );
  cache.set(normalized, module.exports);
  return module.exports;
}

const { isLocalProfile, isStreamOutputLimited } = loadTsWithMocks(
  path.join(workspaceRoot, "src/lib/streaming.ts"), new Map(),
);
const { ModelLaneResourceInterruption } = loadTsWithMocks(
  path.join(workspaceRoot, "src/lib/modelLaneCoordinator.ts"), new Map(),
);
const { estimateMessagesTokens, estimateTokens } = loadTsWithMocks(
  path.join(workspaceRoot, "src/lib/contextTrim.ts"), new Map(),
);
const { boundRuntimeMessageGroupsToInputBudget, boundRuntimeMessagesToContext, computeRuntimeContextBudget } = loadTsWithMocks(
  path.join(workspaceRoot, "src/lib/runtimeContextBudget.ts"), new Map(),
);
const { runtimeV2ContextBoundToolArguments } = loadTsWithMocks(
  path.join(workspaceRoot, "src/store/runtimeV2/executionText.ts"), new Map(),
);

function fixtureChildReportTool(evidenceIds) {
  return {
    type: "function",
    function: {
      name: "submit_runtime_v2_subagent_report",
      description: "Submit the evidence-linked child report.",
      parameters: {
        type: "object",
        properties: {
          summary: { type: "string" },
          findings: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                statement: { type: "string" },
                evidence_ids: {
                  type: "array",
                  minItems: 1,
                  items: { type: "string", enum: [...evidenceIds] },
                },
              },
              required: ["statement", "evidence_ids"],
            },
          },
          unresolved: { type: "array", items: { type: "string" } },
        },
        required: ["summary", "findings", "unresolved"],
      },
    },
  };
}

async function runChildFixture({ finalKind = "cited", readSource = true, sourceToolName = "read_file", sourceFails = false,
  scheduledJob, schedulerLive, readResult, onFirstRequest, parentSignal, overrideStep, contextBudgetRefresh,
  reasoningToggle = true, paths = ["src/main.js"], taskKind = "explore",
  childScopeAllows = () => true, useRealToolCallDedup = false, maxRounds } = {}) {
  const runtime = loadTsWithMocks(
    path.join(workspaceRoot, "src/lib/runtime-v2/index.ts"),
    new Map(),
  );
  const requestedOutputBudgets = [];
  const requestedTools = [];
  const requestedMessages = [];
  const settingsHistory = [];
  const laneRequests = [];
  const toolArguments = [];
  let handoffBudget;
  const logs = [];
  let executedTools = 0;
  let modelProgressMarks = 0;
  let providerRound = 0;
  let reportedEvidenceId = "";
  const reasoningTokensBeforeAction = 6_000;
  const minimumActionAndReportTokens = 1_024;
  const streamChatCompletion = async (
    messages,
    settings,
    callbacks,
    _signal,
    tools,
    maxOutputTokens,
    options,
  ) => {
    providerRound += 1;
    settingsHistory.push({ ...settings, usageOwner: options.usageOwner });
    requestedOutputBudgets.push(maxOutputTokens);
    requestedTools.push(tools.map((tool) => tool.function.name));
    requestedMessages.push(messages.map((message) => ({ ...message })));
    if (providerRound > (maxRounds ?? (overrideStep ? 5 : 3))) throw new Error("Unexpected extra report repair attempt");
    callbacks.onLifecycle?.({
      phase: "model_progress",
      chunkCount: 1,
      byteCount: 1,
    });
    if (providerRound === 1) await onFirstRequest?.();
    const step = await overrideStep?.(providerRound, messages);
    if (step) return step;
    if (
      maxOutputTokens <
        reasoningTokensBeforeAction + minimumActionAndReportTokens
    ) {
      return {
        content: "",
        semanticContent: "",
        actionableContent: "",
        reasoningContent: "reasoning stopped before the action",
        toolCalls: [],
        finishReason: "length",
        usage: { completion_tokens: maxOutputTokens },
        protocolViolation: null,
      };
    }
    if (providerRound === 1 && readSource) {
      return {
        content: "",
        semanticContent: "",
        actionableContent: "",
        reasoningContent: "reasoning completed before the source read",
        toolCalls: paths.map((path, index) => ({
          index,
          id: `qwen-read-${index}`,
          name: sourceToolName,
          arguments: JSON.stringify({ path }),
        })),
        finishReason: "tool_calls",
        usage: {
          completion_tokens:
            reasoningTokensBeforeAction + minimumActionAndReportTokens,
        },
        protocolViolation: null,
      };
    }
    reportedEvidenceId = messages
      .map((message) => String(message.content || ""))
      .join("\n")
      .match(/child:[^\s,]+:E1/)?.[0] || "";
    if (readSource && !sourceFails) assert.match(reportedEvidenceId, /^child:[0-9a-f]{32}:E1$/);
    const content = finalKind === "uncited"
      ? "The save behavior appears ready; this is an advisory without a source citation."
      : finalKind.endsWith("path")
        ? `${finalKind === "long_path" ? "Project overview. ".repeat(350) : ""}The save path is confirmed by src/main.js.`
        : `The save path is confirmed by ${reportedEvidenceId}.`;
    return {
      content,
      semanticContent: content,
      actionableContent: content,
      reasoningContent: "reasoning completed before the evidence report",
      toolCalls: finalKind === "truncated_action" ? [{ id: "partial-call", name: "read_file", arguments: '{"path":' }] : [],
      finishReason: finalKind.startsWith("truncated") ? "length" : "stop",
      usage: {
        completion_tokens:
          reasoningTokensBeforeAction + minimumActionAndReportTokens,
      },
      protocolViolation: null,
    };
  };
  const mocks = new Map([
    ["../../lib/providerLaneSettings", {
      deriveBudgetedStreamSettings: (_config, budget) => ({
        reasoningRequest: "auto", preserveAssistantReasoning: true, contextLimit: budget?.contextLimit,
      }),
      deriveProviderAdapterCapabilities: () => ({ reasoningToggle }),
    }],
    ["../../lib/runtimeContextBudget", { boundRuntimeMessageGroupsToInputBudget, boundRuntimeMessagesToContext }],
    ["../../lib/modelLaneCoordinator", {
      ModelLaneResourceInterruption,
      acquireModelLane: async request => {
        laneRequests.push(request);
        return {
          markFirstToken() { modelProgressMarks += 1; },
          reportFailure() {},
          release() {},
          setPressureHandler() {},
        };
      },
    }],
    ["../../lib/sanitize", {
      sanitizeAssistantDisplayContent: (value) => String(value || ""),
    }],
    ["../../lib/streaming", { streamChatCompletion, isLocalProfile, isStreamOutputLimited }],
    ["../../lib/toolSchemas", {
      TOOL_DEFINITIONS: [{
        type: "function",
        function: {
          name: sourceToolName,
          description: "Read one source file.",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      }],
    }],
    ["../../lib/toolExecutor", {
      executeTool: async (_tool, args) => {
        toolArguments.push(args);
        executedTools += 1;
        if (sourceFails) throw new Error("source read failed");
        return typeof readResult === "function" ? readResult(args, executedTools) : (readResult ?? "export const saveReady = true;");
      },
    }],
    ["../../lib/toolTarget", {
      getToolTarget: (_name, args) => String(args.path || ""),
    }],
    ["../../lib/runtime-v2", runtime],
    ["../../lib/validationContract", {
      analyzeValidationCommand: () => ({ spec: null }),
    }],
    ["./executionContext", {
      authorizationFor: () => ({ toolCatalog: {} }),
      authorizeToolForCurrentTurn: async () => ({ allowed: true }),
      baseProviderProfile: () => ({
        schemaVersion: "provider-lane.v1",
        nativeTools: true,
        requiredToolChoice: true,
        streaming: true,
        textToolEnvelope: true,
        reasoning: true,
        imageInput: false,
        toolResultRole: "tool",
      }),
      boundedRuntimeV2ToolContent: (_name, value) => String(value),
      childScopeAllows,
      compactTextEnvelopeCatalog: () => "",
      containsProviderTextEnvelopePrompt: () => "",
      runtimeV2ContextBoundToolArguments,
      runtimeV2ParallelReadCount: (calls) => calls.length,
    }],
    ["./executionAggregate", {
      aggregateForCurrentTurn: () => null,
    }],
    ["./executionEvidence", {
      isRuntimeV2ValidationPassed: () => true,
      runtimeV2ValidationEvidenceVersion: () => "validation-version",
    }],
    ["./executionSubagentContext", {
      buildRuntimeV2SubagentContextCapsule: ({ contextBudget }) => {
        handoffBudget = contextBudget;
        return { context: "", inheritedEvidence: [], sourceTargets: [] };
      },
    }],
    ...(!useRealToolCallDedup ? [[
      "./providerToolSurface",
      {
        boundRuntimeV2ProviderToolCalls: (calls) => ({
          accepted: [...calls],
          discarded: [],
          selection: calls.length > 0 ? "first" : "empty",
        }),
        completedRuntimeV2ProviderToolCallIdentities: () => new Set(),
        scopeRuntimeV2ProviderToolCallIds: (calls, allocateId) =>
          calls.map((call) => ({ ...call, id: allocateId() })),
      },
    ]] : []),
  ]);
  const runner = loadTsWithMocks(
    path.join(
      workspaceRoot,
      "src/store/runtimeV2/executionSubagentRunner.ts",
    ),
    mocks,
  );
  let nextId = 0;
  const live = schedulerLive ?? {
    childAbortControllers: new Map(),
    childTelemetry: new Map([[
      "child-qwen",
      { firstTokenAt: null, closedAt: null },
    ]]),
    provenStructuredToolTransports: new Set(),
  };
  const result = await runner.startRuntimeV2ReadOnlyChild({
    get: () => ({ config: { activeProfile: "local" } }),
    context: {
      phaseLanguage: "en",
      runWorkspace: "/fixture",
      runSessionKey: "session",
      contextBudgetRefresh,
      runtimeContextBudget: {
        contextLimit: 32_768,
        outputBudget: 16_384,
        inputBudget: 16_384,
        readWindowChars: 18_000,
        source: "configured",
        providerContextLimit: null,
        providerOutputLimit: null,
        preserveAssistantReasoning: true,
        availableMemoryBytes: null,
      },
      workspaceInstructionContext: "",
    },
    live,
    nextId: () => `child-call-${++nextId}`,
    now: () => Date.now(),
    lifecycleDeadlineAt: Date.now() + 30_000,
    logStoreEvent: (eventName, data) => logs.push({ eventName, data }),
  }, scheduledJob ?? {
    id: "child-qwen",
    run: {
      sessionKey: "session",
      sessionEpoch: "epoch",
      turnId: "turn",
      runId: "child-run",
      parentRunId: "parent-run",
      attemptId: "attempt",
    },
    parentRunId: "parent-run",
    scopeKey: "src/main.js",
    taskKind,
    name: "Save path reviewer",
    role: "reviewer",
    objective: "Confirm the save path.",
    successCriteria: "Return cited source evidence.",
    expectedOutput: "One cited finding.",
    allowedPaths: paths,
    status: "running",
    requestedAt: Date.now(),
    firstTokenAt: null,
    closedAt: null,
    summary: null,
  }, parentSignal ?? new AbortController().signal);

  return {
    result, requestedOutputBudgets, requestedTools, requestedMessages, settingsHistory, executedTools, logs,
    modelProgressMarks, reportedEvidenceId, reasoningTokensBeforeAction, minimumActionAndReportTokens,
    laneRequests, toolArguments, handoffBudget,
  };
}

test("a child step is bounded to the parent request ceiling and still reports cited evidence", async () => {
  const { result, requestedOutputBudgets, reportedEvidenceId, modelProgressMarks, reasoningTokensBeforeAction, minimumActionAndReportTokens } = await runChildFixture();

  assert.equal(result.status, "completed");
  assert.equal(result.evidence.length, 1);
  assert.deepEqual(
    result.report?.findings[0]?.evidenceIds,
    [reportedEvidenceId],
  );
  assert.deepEqual(requestedOutputBudgets, [16_384, 16_384]);
  assert.equal(modelProgressMarks, 2);
  assert.ok(
    requestedOutputBudgets.every((budget) =>
      budget > reasoningTokensBeforeAction + minimumActionAndReportTokens
    ),
  );
});

test("an uncited child final returns retained evidence without a forced report-tool phase", async () => {
  for (const readSource of [true, false]) {
    const { result, requestedTools, logs } = await runChildFixture({ finalKind: "uncited", readSource });
    assert.equal(result.status, readSource ? "degraded" : "failed");
    assert.equal(result.report, null);
    assert.equal(result.evidence.length, readSource ? 1 : 0);
    assert.equal(requestedTools.length, readSource ? 3 : 1);
    assert.equal(
      logs.filter((entry) => entry.eventName === "runtime_v2_subagent_report_repair_requested").length,
      readSource ? 1 : 0,
    );
    assert.ok(requestedTools.every((names) => names.includes("read_file")));
    assert.ok(requestedTools.every((names) => !names.includes("submit_runtime_v2_subagent_report")));
  }
});

test("a child receives expected output and can cite the exact successfully read file path", async () => {
  for (const finalKind of ["path", "long_path"]) {
    const { result, requestedMessages, requestedTools, reportedEvidenceId } = await runChildFixture({ finalKind });
    assert.equal(result.status, "completed");
    assert.deepEqual(result.report.findings[0].evidenceIds, [reportedEvidenceId]);
    assert.equal(result.summary, result.report.findings[0].statement);
    assert.ok(result.summary.endsWith("The save path is confirmed by src/main.js."));
    if (finalKind === "long_path") assert.ok(result.summary.length > 4_000);
    assert.match(requestedMessages[0][0].content, /Expected output: One cited finding\./);
    assert.equal(requestedTools.length, 2);
    assert.ok(requestedTools.every((names) => names.includes("read_file")));
  }
});

test("directory and search observations cannot acquire source provenance from their target path", async () => {
  for (const sourceToolName of ["list_directory", "grep_search"]) {
    const { result, requestedTools, logs } = await runChildFixture({ finalKind: "path", sourceToolName });
    assert.equal(result.status, "degraded");
    assert.equal(result.report, null);
    assert.equal(result.evidence.length, 1);
    assert.equal(requestedTools.length, 3);
    assert.equal(
      logs.filter((entry) => entry.eventName === "runtime_v2_subagent_report_repair_requested").length,
      1,
    );
  }
});

test("a failed source read cannot complete a path-cited child report", async () => {
  const { result } = await runChildFixture({ finalKind: "path", sourceFails: true });
  assert.equal(result.status, "failed");
  assert.equal(result.report, null);
  assert.deepEqual(result.evidence, []);
});

test("a truncated child final or partial call is capacity evidence, never an accepted report or protocol fallback", async () => {
  for (const finalKind of ["truncated", "truncated_action", "truncated_path"]) {
    for (const readSource of [true, false]) {
      const { result, requestedTools, logs, executedTools } = await runChildFixture({ finalKind, readSource });
      assert.equal(result.status, readSource ? "degraded" : "failed");
      assert.equal(result.report, null);
      assert.equal(result.evidence.length, readSource ? 1 : 0);
      assert.equal(executedTools, readSource ? 1 : 0, "only the preceding complete source call executes");
      const retry = readSource && finalKind !== "truncated_action";
      assert.equal(requestedTools.length, (readSource ? 2 : 1) + Number(retry), "only clean prose with prior evidence can retry once");
      assert.equal(logs.filter(entry => entry.eventName === "runtime_v2_subagent_reasoning_retry").length, Number(retry));
      assert.ok(requestedTools.every((names) => names.includes("read_file")));
      const truncated = logs.find((entry) => entry.eventName === "runtime_v2_subagent_output_truncated");
      assert.equal(truncated?.data?.finishReason, "length");
      assert.equal(truncated?.data?.maxOutputTokens, 16_384);
      assert.ok(truncated?.data?.visibleTextChars > 0);
      assert.equal(logs.some((entry) => entry.eventName === "runtime_v2_subagent_protocol_drift"), false);
    }
  }
});

const reasoningLimit = {
  content: "", semanticContent: "", actionableContent: "", reasoningContent: "private unfinished analysis",
  finishReason: "length", toolCalls: [], usage: { outputTokens: 8_192 },
};

test("a child pins the shared budget through reasoning retries and tool receipts, then adopts it on the next decision", async () => {
  const budget = modelLoaded => computeRuntimeContextBudget({
    configuredContextLimit: 20_480, providerContextLimit: 49_152, modelLoaded,
    availableMemoryBytes: 8 * 1024 ** 3,
  });
  const cold = budget(false);
  const warm = budget(true);
  let shared = cold;
  const snapshots = [];
  const read = path => ({
    content: "", finishReason: "tool_calls",
    toolCalls: [{ id: path, index: 0, name: "read_file", arguments: JSON.stringify({ path }) }],
  });
  const { result, laneRequests, settingsHistory, requestedOutputBudgets, handoffBudget, toolArguments } = await runChildFixture({
    paths: ["src/main.js", "src/next.js", "src/last.js"],
    contextBudgetRefresh: {
      snapshot() {
        snapshots.push(shared);
        return shared;
      },
    },
    overrideStep(round) {
      if (round === 1) return read("src/main.js");
      if (round === 2) {
        shared = warm;
        return reasoningLimit;
      }
      if (round === 3) return read("src/next.js");
      if (round === 4) return read("src/last.js");
    },
  });
  assert.equal(result.status, "completed");
  assert.equal(handoffBudget, cold);
  assert.deepEqual(snapshots, [cold, cold, warm, warm]);
  assert.deepEqual(requestedOutputBudgets, [4_096, 4_096, 4_096, warm.outputBudget, warm.outputBudget]);
  assert.deepEqual(settingsHistory.map(s => s.contextLimit), [20_480, 20_480, 20_480, 49_152, 49_152]);
  assert.deepEqual(laneRequests.map(r => r.contextLimit), settingsHistory.map(s => s.contextLimit));
  assert.deepEqual(toolArguments.map(args => args.max_chars), [cold.readWindowChars, cold.readWindowChars, warm.readWindowChars]);
});

test("a child cannot dispatch when its native schemas alone push the request beyond the admitted input", async () => {
  const { requestedMessages } = await runChildFixture();
  const inputBudget = estimateMessagesTokens(requestedMessages[0]);
  const { result, laneRequests, logs } = await runChildFixture({
    contextBudgetRefresh: { snapshot: () => ({
      contextLimit: inputBudget + 8_192, inputBudget, outputBudget: 8_192, readWindowChars: 4_000,
    }) },
  });
  assert.equal(result.status, "failed");
  assert.equal(laneRequests.length, 0);
  assert.ok(logs.some(entry => entry.eventName === "runtime_v2_subagent_context_budget_exceeded"));
});

test("an oversized child summary can yield to the exact latest call and receipt within the same budget", async () => {
  const paths = ["src/main.js", "src/next.js"];
  const options = {
    paths,
    readResult: "本次校验的源码。".repeat(25),
    overrideStep(round) {
      if (round <= paths.length) return {
        content: "", finishReason: "tool_calls",
        toolCalls: [{ id: "read", index: 0, name: "read_file", arguments: JSON.stringify({ path: paths[round - 1] }) }],
      };
      const content = "The entry point is in src/next.js.";
      return { content, semanticContent: content, finishReason: "stop", toolCalls: [] };
    },
  };
  const baseline = await runChildFixture(options);
  const contextLimit = baseline.laneRequests[1].requestTokenBudget;
  assert.ok(baseline.laneRequests[2].requestTokenBudget > contextLimit);
  const { result, requestedMessages, laneRequests } = await runChildFixture({
    ...options,
    contextBudgetRefresh: { snapshot: () => ({
      contextLimit, inputBudget: contextLimit - 16_384, outputBudget: 16_384, readWindowChars: 4_000,
    }) },
  });
  assert.equal(result.status, "completed");
  assert.ok(laneRequests.every(request => request.requestTokenBudget <= contextLimit));
  const retained = requestedMessages[2].filter(message => message.role === "tool" || message.tool_calls);
  assert.equal(retained.length, 2);
  assert.equal(retained[0].tool_calls[0].id, retained[1].tool_call_id);
  assert.match(retained[1].content, /src\/next\.js/);
  assert.ok(retained[1].content.endsWith(options.readResult));
});

test("a review that has read all six sources gets a fresh cited decision after reasoning-only exhaustion", async () => {
  const paths = Array.from({ length: 6 }, (_, i) => `src/file${i}.js`);
  const { result, logs, executedTools, requestedTools, requestedOutputBudgets, requestedMessages, settingsHistory } =
    await runChildFixture({
      taskKind: "review", paths, overrideStep: (round) => round === 2 ? reasoningLimit : undefined,
    });
  assert.equal(result.status, "completed");
  assert.equal(executedTools, 6);
  assert.equal(result.evidence.length, 6);
  assert.deepEqual(result.report.findings[0].evidenceIds, [result.evidence[0].id]);
  assert.deepEqual(requestedOutputBudgets, [16_384, 16_384, 16_384]);
  assert.deepEqual(settingsHistory.map(s => s.reasoningRequest), ["auto", "auto", "off"]);
  assert.equal(settingsHistory[2].preserveAssistantReasoning, false);
  assert.ok(settingsHistory.every(s => s.usageOwner === result.job.run));
  assert.deepEqual(requestedTools[2], ["read_file"]);
  assert.ok(requestedMessages[2].some(m => m.content?.includes("CHILD_OUTPUT_LIMIT")));
  assert.equal(requestedMessages[2].filter(m => m.role === "tool").length, 6);
  assert.doesNotMatch(JSON.stringify([requestedMessages, logs]), /private unfinished analysis/);
  assert.equal(logs.filter(e => e.eventName === "runtime_v2_subagent_reasoning_retry").length, 1);
  assert.equal(logs.some(e => e.eventName === "runtime_v2_subagent_protocol_drift"), false);
});

test("citation correction after recovery still requires a fresh report with per-finding evidence", async () => {
  const incomplete = "[ADVISORY] src/main.js:2 Save is ready.\n[BLOCKING] A different claim without a source.";
  const { result, logs, settingsHistory, executedTools } = await runChildFixture({
    taskKind: "review",
    overrideStep: round => round === 2 ? reasoningLimit : round === 3
      ? { content: incomplete, semanticContent: incomplete, finishReason: "stop", toolCalls: [] }
      : undefined,
  });
  assert.deepEqual(settingsHistory.map(s => s.reasoningRequest), ["auto", "auto", "off", "off"]);
  assert.equal(executedTools, 1);
  assert.equal(logs.filter(e => e.eventName === "runtime_v2_subagent_report_repair_requested").length, 1);
  assert.equal(result.status, "completed");
  assert.doesNotMatch(result.summary, /different claim/);
  assert.deepEqual(result.report.findings[0].evidenceIds, [result.evidence[0].id]);
});

test("a second truncation retains evidence and the actual cause without a retry loop", async () => {
  const { result, requestedTools, logs } = await runChildFixture({
    overrideStep: round => round >= 2 ? reasoningLimit : undefined,
  });
  assert.equal(requestedTools.length, 3);
  assert.equal(result.status, "degraded");
  assert.equal(result.reasonCode, "output_truncated");
  assert.match(result.summary, /output limit/i);
  assert.equal(result.report, null);
  assert.equal(result.evidence.length, 1);
  assert.equal(logs.filter(e => e.eventName === "runtime_v2_subagent_output_truncated").length, 2);
});

test("a recovered child may request a missing fact while cancellation stops recovery", async () => {
  const read = { id: "verify", index: 0, name: "read_file", arguments: JSON.stringify({ path: "src/main.js", start_line: 12 }) };
  const recovered = await runChildFixture({
    readResult: (_args, callNumber) => callNumber > 1 ? "export const line12Fact = true;" : "export const saveReady = true;",
    overrideStep: round => round === 2 ? reasoningLimit : round === 3
      ? { content: "", toolCalls: [read], finishReason: "tool_calls" } : undefined,
  });
  assert.equal(recovered.executedTools, 2);
  assert.equal(recovered.result.evidence.length, 2);
  assert.deepEqual(recovered.settingsHistory.map(s => s.reasoningRequest), ["auto", "auto", "off", "auto"]);
  assert.equal(recovered.result.status, "completed");
  const controller = new AbortController();
  const stopped = await runChildFixture({
    parentSignal: controller.signal,
    overrideStep(round) {
      if (round !== 2) return;
      controller.abort();
      return reasoningLimit;
    },
  });
  assert.equal(stopped.requestedTools.length, 2);
  assert.equal(stopped.result.status, "canceled");
  assert.equal(stopped.result.reasonCode, undefined);
  assert.equal(stopped.logs.some(e => e.eventName === "runtime_v2_subagent_reasoning_retry"), false);
});

test("truncation recovery guards block partial actions, non-reasoning limits, and zero-evidence prose", async () => {
  for (const [label, options, fields] of [
    ["firstToolElapsedMs", {}, { streamDiagnostics: { firstToolElapsedMs: 0 } }],
    ["partial tool call", {}, { toolCalls: [{ id: "partial", name: "read_file", arguments: '{"path":' }] }],
    ["tool_call markup", {}, { actionableContent: "<tool_call>" }],
    ["action_char_limit", {}, { clientStopReason: "action_char_limit", finishReason: null }],
    ["empty reasoningContent", {}, { reasoningContent: "" }],
    ["zero-evidence prose truncation", { readSource: false }, {
      content: "Partial prose without evidence",
      semanticContent: "Partial prose without evidence",
      actionableContent: "Partial prose without evidence",
    }],
  ]) {
    const source = options.readSource !== false;
    const { result, executedTools, requestedTools, logs } = await runChildFixture({
      ...options, overrideStep: round => round === (source ? 2 : 1) ? { ...reasoningLimit, ...fields } : undefined,
    });
    assert.equal(result.status, source ? "degraded" : "failed", label);
    assert.equal(result.reasonCode, "output_truncated", label);
    assert.equal(requestedTools.length, source ? 2 : 1, label);
    assert.equal(executedTools, source ? 1 : 0, label);
    assert.equal(logs.some(e => e.eventName === "runtime_v2_subagent_reasoning_retry"), false, label);
    if (!source) {
      const truncation = logs.find(e => e.eventName === "runtime_v2_subagent_output_truncated");
      assert.equal(truncation?.data?.reviewTextTruncated, true, label);
      assert.equal(truncation?.data?.reasoningOnly, false, label);
    }
  }
});

test("zero-evidence step-1 reasoning-only truncation recovers once with action-first prompt and fails cleanly without looping on repeat", async () => {
  const readMain = {
    content: "", semanticContent: "", actionableContent: "", finishReason: "tool_calls",
    toolCalls: [{ id: "step2-read", index: 0, name: "read_file", arguments: JSON.stringify({ path: "src/main.js" }) }],
  };
  const cases = [
    {
      label: "reasoning_only_timeout",
      truncation: {
        content: "", semanticContent: "", actionableContent: "", reasoningContent: "",
        finishReason: null, clientStopReason: "reasoning_only_timeout", toolCalls: [], usage: { outputTokens: 0 },
      },
      expectedTruncationReason: "reasoning_only_timeout",
      expectedReasonCode: "reasoning_timeout",
      expectedSummaryPattern: /timed out during internal reasoning.*No evidence was retained/i,
    },
    {
      label: "length",
      truncation: reasoningLimit,
      expectedTruncationReason: "output_limit",
      expectedReasonCode: "output_truncated",
      expectedSummaryPattern: /output limit.*No evidence was retained/i,
    },
  ];

  for (const scenario of cases) {
    const recovered = await runChildFixture({
      readSource: false,
      overrideStep: round => round === 1 ? scenario.truncation : round === 2 ? readMain : undefined,
    });
    assert.equal(recovered.result.status, "completed", scenario.label);
    assert.equal(recovered.executedTools, 1, scenario.label);
    assert.equal(recovered.result.evidence.length, 1, scenario.label);
    assert.deepEqual(recovered.result.report?.findings[0]?.evidenceIds, [recovered.result.evidence[0].id], scenario.label);
    assert.deepEqual(recovered.settingsHistory.map(s => s.reasoningRequest), ["auto", "off", "auto"], scenario.label);
    assert.equal(recovered.settingsHistory[1].preserveAssistantReasoning, false, scenario.label);
    const retryPrompt = recovered.requestedMessages[1].find(
      m => m.role === "user" && String(m.content || "").includes("CHILD_OUTPUT_LIMIT"),
    );
    assert.ok(retryPrompt, `${scenario.label}: retry prompt must include CHILD_OUTPUT_LIMIT`);
    assert.match(retryPrompt.content, /No observation has been retained yet.*take the first allowed action now/i, scenario.label);
    assert.doesNotMatch(retryPrompt.content, /Use the retained observations directly/i, scenario.label);
    const retryLogs = recovered.logs.filter(e => e.eventName === "runtime_v2_subagent_reasoning_retry");
    assert.equal(retryLogs.length, 1, scenario.label);
    assert.equal(retryLogs[0].data.evidenceCount, 0, scenario.label);
    assert.equal(retryLogs[0].data.recoveryMode, "disable_reasoning", scenario.label);
    assert.equal(retryLogs[0].data.truncationReason, scenario.expectedTruncationReason, scenario.label);

    const failed = await runChildFixture({
      readSource: false,
      overrideStep: () => scenario.truncation,
    });
    assert.equal(failed.result.status, "failed", scenario.label);
    assert.equal(failed.result.report, null, scenario.label);
    assert.equal(failed.result.evidence.length, 0, scenario.label);
    assert.equal(failed.result.reasonCode, scenario.expectedReasonCode, scenario.label);
    assert.match(failed.result.summary, scenario.expectedSummaryPattern, scenario.label);
    assert.equal(failed.requestedTools.length, 2, scenario.label);
    assert.equal(failed.executedTools, 0, scenario.label);
    assert.deepEqual(failed.settingsHistory.map(s => s.reasoningRequest), ["auto", "off"], scenario.label);
    assert.equal(failed.logs.filter(e => e.eventName === "runtime_v2_subagent_reasoning_retry").length, 1, scenario.label);
    assert.equal(failed.logs.filter(e => e.eventName === "runtime_v2_subagent_output_truncated").length, 2, scenario.label);
  }
});

test("non-toggle providers use bounded_feedback recovery without mutating reasoningRequest and never loop", async () => {
  const readMain = {
    content: "", semanticContent: "", actionableContent: "", finishReason: "tool_calls",
    toolCalls: [{ id: "cloud-read", index: 0, name: "read_file", arguments: JSON.stringify({ path: "src/main.js" }) }],
  };
  const partialReviewText = "[ADVISORY] src/main.js:4 Discard this truncated cloud finding";
  const truncatedReview = {
    ...reasoningLimit,
    content: partialReviewText,
    semanticContent: partialReviewText,
    actionableContent: partialReviewText,
  };

  const zeroEvidence = await runChildFixture({
    reasoningToggle: false,
    readSource: false,
    overrideStep: round => round === 1 ? reasoningLimit : round === 2 ? readMain : undefined,
  });
  assert.equal(zeroEvidence.result.status, "completed");
  assert.equal(zeroEvidence.executedTools, 1);
  assert.deepEqual(zeroEvidence.settingsHistory.map(s => s.reasoningRequest), ["auto", "auto", "auto"]);
  assert.ok(zeroEvidence.settingsHistory.every(s => s.preserveAssistantReasoning === true));
  assert.ok(zeroEvidence.requestedMessages[1].some(m => m.role === "user" && String(m.content || "").includes("CHILD_OUTPUT_LIMIT")));
  const zeroRetryLogs = zeroEvidence.logs.filter(e => e.eventName === "runtime_v2_subagent_reasoning_retry");
  assert.equal(zeroRetryLogs.length, 1);
  assert.equal(zeroRetryLogs[0].data.recoveryMode, "bounded_feedback");
  assert.equal(zeroRetryLogs[0].data.evidenceCount, 0);

  const withEvidence = await runChildFixture({
    reasoningToggle: false,
    overrideStep: round => round === 2 ? reasoningLimit : undefined,
  });
  assert.equal(withEvidence.result.status, "completed");
  assert.equal(withEvidence.executedTools, 1);
  assert.deepEqual(withEvidence.settingsHistory.map(s => s.reasoningRequest), ["auto", "auto", "auto"]);
  assert.ok(withEvidence.settingsHistory.every(s => s.preserveAssistantReasoning === true));
  assert.ok(withEvidence.requestedMessages[2].some(m => m.role === "user" && String(m.content || "").includes("Use the retained observations directly")));
  const evidenceRetryLogs = withEvidence.logs.filter(e => e.eventName === "runtime_v2_subagent_reasoning_retry");
  assert.equal(evidenceRetryLogs.length, 1);
  assert.equal(evidenceRetryLogs[0].data.recoveryMode, "bounded_feedback");
  assert.equal(evidenceRetryLogs[0].data.evidenceCount, 1);

  const reviewTruncated = await runChildFixture({
    reasoningToggle: false,
    taskKind: "review",
    overrideStep: round => round === 2 ? truncatedReview : undefined,
  });
  assert.equal(reviewTruncated.result.status, "completed");
  assert.equal(reviewTruncated.executedTools, 1);
  assert.deepEqual(reviewTruncated.settingsHistory.map(s => s.reasoningRequest), ["auto", "auto", "auto"]);
  assert.ok(reviewTruncated.settingsHistory.every(s => s.preserveAssistantReasoning === true));
  assert.doesNotMatch(JSON.stringify([reviewTruncated.requestedMessages, reviewTruncated.result]), /Discard this truncated cloud finding/);
  const reviewTruncationLog = reviewTruncated.logs.find(e => e.eventName === "runtime_v2_subagent_output_truncated");
  assert.equal(reviewTruncationLog?.data?.reviewTextTruncated, true);
  assert.equal(reviewTruncationLog?.data?.reasoningOnly, false);
  const reviewRetryLogs = reviewTruncated.logs.filter(e => e.eventName === "runtime_v2_subagent_reasoning_retry");
  assert.equal(reviewRetryLogs.length, 1);
  assert.equal(reviewRetryLogs[0].data.recoveryMode, "bounded_feedback");
  assert.equal(reviewRetryLogs[0].data.evidenceCount, 1);

  const zeroLoopGuard = await runChildFixture({
    reasoningToggle: false,
    readSource: false,
    overrideStep: () => reasoningLimit,
  });
  assert.equal(zeroLoopGuard.result.status, "failed");
  assert.equal(zeroLoopGuard.result.reasonCode, "output_truncated");
  assert.equal(zeroLoopGuard.requestedTools.length, 2);
  assert.deepEqual(zeroLoopGuard.settingsHistory.map(s => s.reasoningRequest), ["auto", "auto"]);
  assert.equal(zeroLoopGuard.logs.filter(e => e.eventName === "runtime_v2_subagent_reasoning_retry").length, 1);
  assert.equal(zeroLoopGuard.logs.filter(e => e.eventName === "runtime_v2_subagent_output_truncated").length, 2);

  const evidenceLoopGuard = await runChildFixture({
    reasoningToggle: false,
    overrideStep: round => round >= 2 ? reasoningLimit : undefined,
  });
  assert.equal(evidenceLoopGuard.result.status, "degraded");
  assert.equal(evidenceLoopGuard.result.reasonCode, "output_truncated");
  assert.equal(evidenceLoopGuard.result.evidence.length, 1);
  assert.equal(evidenceLoopGuard.requestedTools.length, 3);
  assert.deepEqual(evidenceLoopGuard.settingsHistory.map(s => s.reasoningRequest), ["auto", "auto", "auto"]);
  assert.equal(evidenceLoopGuard.logs.filter(e => e.eventName === "runtime_v2_subagent_reasoning_retry").length, 1);
  assert.equal(evidenceLoopGuard.logs.filter(e => e.eventName === "runtime_v2_subagent_output_truncated").length, 2);
});

test("truncation recovery stays sticky across non-progressing tool steps until real progress restores auto and retry budget", async () => {
  const readCall = (id, file) => ({
    content: "", semanticContent: "", actionableContent: "", finishReason: "tool_calls",
    toolCalls: [{ id, index: 0, name: "read_file", arguments: JSON.stringify({ path: file }) }],
  });

  const blocked = await runChildFixture({
    readSource: false,
    paths: ["src/main.js"],
    childScopeAllows: (job, args) => job.allowedPaths.includes(args.path),
    overrideStep: round => {
      if (round === 1) return reasoningLimit;
      if (round === 2) return readCall("blocked-read", "src/outside.js");
      if (round === 3) return readCall("allowed-read", "src/main.js");
      if (round === 4) return reasoningLimit;
      return undefined;
    },
  });
  assert.equal(blocked.result.status, "completed");
  assert.equal(blocked.executedTools, 1);
  assert.equal(blocked.result.evidence.length, 1);
  assert.deepEqual(blocked.settingsHistory.map(s => s.reasoningRequest), ["auto", "off", "off", "auto", "off"]);
  assert.ok(blocked.requestedMessages[2].some(m => m.role === "tool" && String(m.content || "").includes("TOOL_BLOCKED")));
  assert.equal(blocked.logs.filter(e => e.eventName === "runtime_v2_subagent_reasoning_retry").length, 2);

  const repeated = await runChildFixture({
    paths: ["src/main.js", "src/next.js"],
    useRealToolCallDedup: true,
    maxRounds: 6,
    overrideStep: round => {
      if (round === 1) return readCall("read-main-1", "src/main.js");
      if (round === 2) return reasoningLimit;
      if (round === 3) return readCall("read-main-dup", "src/main.js");
      if (round === 4) return readCall("read-next", "src/next.js");
      if (round === 5) return reasoningLimit;
      return undefined;
    },
  });
  assert.equal(repeated.result.status, "completed");
  assert.equal(repeated.executedTools, 2);
  assert.equal(repeated.result.evidence.length, 2);
  assert.deepEqual(repeated.settingsHistory.map(s => s.reasoningRequest), ["auto", "auto", "off", "off", "auto", "off"]);
  assert.ok(repeated.requestedMessages[3].some(m => m.role === "tool" && String(m.content || "").includes("REPEATED_ACTION_REJECTED")));
  assert.equal(repeated.logs.filter(e => e.eventName === "runtime_v2_subagent_reasoning_retry").length, 2);

  const noLoopBeforeProgress = await runChildFixture({
    readSource: false,
    paths: ["src/main.js"],
    childScopeAllows: (job, args) => job.allowedPaths.includes(args.path),
    overrideStep: round => {
      if (round === 1) return reasoningLimit;
      if (round === 2) return readCall("blocked-read", "src/outside.js");
      return reasoningLimit;
    },
  });
  assert.equal(noLoopBeforeProgress.result.status, "failed");
  assert.equal(noLoopBeforeProgress.result.reasonCode, "output_truncated");
  assert.equal(noLoopBeforeProgress.requestedTools.length, 3);
  assert.deepEqual(noLoopBeforeProgress.settingsHistory.map(s => s.reasoningRequest), ["auto", "off", "off"]);
  assert.equal(noLoopBeforeProgress.logs.filter(e => e.eventName === "runtime_v2_subagent_reasoning_retry").length, 1);
});

test("child evidence ids bind the complete child Run identity", () => {
  const runtime = loadTsWithMocks(
    path.join(workspaceRoot, "src/lib/runtime-v2/index.ts"),
    new Map(),
  );
  const job = {
    id: "scope:shared-millisecond:1",
    run: {
      sessionKey: "session",
      sessionEpoch: "epoch",
      turnId: "turn-a",
      runId: "child-run-a",
      parentRunId: "parent-run-a",
      attemptId: "attempt",
    },
    parentRunId: "parent-run-a",
  };
  const first = runtime.runtimeV2ChildEvidenceId(job, 1);
  assert.match(first, /^child:[0-9a-f]{32}:E1$/);
  assert.equal(runtime.runtimeV2ChildEvidenceId(structuredClone(job), 1), first);
  assert.notEqual(
    runtime.runtimeV2ChildEvidenceId({
      ...job,
      run: {
        ...job.run,
        turnId: "turn-b",
        runId: "child-run-b",
        parentRunId: "parent-run-b",
      },
      parentRunId: "parent-run-b",
    }, 1),
    first,
  );
  assert.throws(
    () => runtime.runtimeV2ChildEvidenceId(job, 0),
    /CHILD_EVIDENCE_ORDINAL_INVALID/,
  );
});

test("a legacy report request uses the admitted child budget and preserves length instead of changing protocol", async () => {
  const runtime = loadTsWithMocks(
    path.join(workspaceRoot, "src/lib/runtime-v2/index.ts"),
    new Map(),
  );
  const evidenceId =
    "child:0123456789abcdef0123456789abcdef:E1";
  const reportTool = fixtureChildReportTool([evidenceId]);
  let wireMessages = [];
  let wireTools = null;
  let wireOptions = null;
  let wireMaxOutputTokens = null;
  let outputWasTruncated = false;
  let clientStopReason;
  let providerRequests = 0;
  const logs = [];
  const provenStructuredToolTransports = new Set();
  const provider = loadTsWithMocks(
    path.join(
      workspaceRoot,
      "src/store/runtimeV2/executionSubagentProvider.ts",
    ),
    new Map([
      ["../../lib/modelLaneCoordinator", {
        ModelLaneResourceInterruption,
        acquireModelLane: async () => ({
          markFirstToken() {},
          reportFailure() {},
          setPressureHandler() {},
          release() {},
        }),
      }],
      ["../../lib/providerLaneSettings", {
        deriveBudgetedStreamSettings: () => ({}),
      }],
      ["../../lib/runtimeContextBudget", {
        boundRuntimeMessagesToContext: (messages) => [...messages],
      }],
      ["../../lib/sanitize", {
        sanitizeAssistantDisplayContent: (value) => String(value || ""),
      }],
      ["../../lib/streaming", {
        isLocalProfile,
        isStreamOutputLimited,
        streamChatCompletion: async (
          messages,
          _settings,
          callbacks,
          _signal,
          tools,
          maxOutputTokens,
          options,
        ) => {
          providerRequests += 1;
          wireMessages = [...messages];
          wireTools = [...tools];
          wireOptions = { ...options };
          wireMaxOutputTokens = maxOutputTokens;
          callbacks.onLifecycle?.({ phase: "first_chunk" });
          const reportArguments = {
            summary: "The retained source evidence supports the finding.",
            findings: [{
              statement: "The source has a bounded test seam.",
              evidence_ids: [evidenceId],
            }],
            unresolved: [],
          };
          return {
            content: JSON.stringify(reportArguments),
            semanticContent: JSON.stringify(reportArguments),
            actionableContent: JSON.stringify(reportArguments),
            toolCalls: [],
            finishReason: clientStopReason ? null : outputWasTruncated ? "length" : "stop",
            ...(clientStopReason ? { clientStopReason } : {}),
            usage: {},
            protocolViolation: null,
          };
        },
      }],
      ["../../lib/runtime-v2", runtime],
      ["./executionContext", {
        baseProviderProfile: () => ({
          schemaVersion: "provider-lane.v1",
          nativeTools: true,
          requiredToolChoice: false,
          streaming: true,
          textToolEnvelope: true,
          reasoning: true,
          imageInput: false,
          toolResultRole: "tool",
        }),
        compactTextEnvelopeCatalog: () => "TEXT_ENVELOPE_CATALOG_MARKER",
        containsProviderTextEnvelopePrompt: () => "TEXT_ENVELOPE_PROMPT_MARKER",
      }],
      ["./executionSubagentPolicy", {
        normalizeRuntimeV2ChildToolCalls: (calls) => calls,
        runtimeV2ChildOutputTokenLimit: () => 8_192,
      }],
      ["./providerToolSurface", {
        scopeRuntimeV2ProviderToolCallIds: (calls) => calls,
      }],
    ]),
  );
  const startedAt = Date.now();
  const input = {
    job: {
      id: "child-report-repair",
      run: {
        sessionKey: "session",
        sessionEpoch: "epoch",
        turnId: "turn",
        runId: "child-run",
        parentRunId: "parent-run",
        attemptId: "attempt",
      },
      parentRunId: "parent-run",
      scopeKey: "report",
      taskKind: "review",
      accessMode: "read",
      objective: "Conclude from retained evidence.",
      allowedPaths: ["snake.py"],
      status: "running",
      requestedAt: startedAt,
      firstTokenAt: null,
      closedAt: null,
      summary: null,
    },
    ports: {
      get: () => ({ config: {} }),
      context: {
        phaseLanguage: "en",
        runWorkspace: "/fixture",
        runSessionKey: "session",
        workspaceInstructionContext: "",
      },
      live: {
        childTelemetry: new Map(),
        provenStructuredToolTransports,
      },
      nextId: () => "child-call",
      now: Date.now,
      logStoreEvent: (eventName, data) => logs.push({ eventName, data }),
    },
    messages: [{
      role: "system",
      content:
        `CHILD_REPORT_REJECTED. Available exact evidence IDs: ${evidenceId}.`,
    }],
    tools: [reportTool],
    responseMode: "report_required",
    signal: new AbortController().signal,
    deadlineAt: startedAt + 2_000,
    recoveryOccurrence: 1,
  };
  const result = await provider.requestRuntimeV2ChildStep(input);

  assert.deepEqual(
    result.toolCalls.map((call) => call.name),
    ["submit_runtime_v2_subagent_report"],
  );
  assert.deepEqual(
    wireTools.map((tool) => tool.function.name),
    ["submit_runtime_v2_subagent_report"],
  );
  assert.deepEqual(
    wireTools[0].function.parameters.properties.findings.items.properties
      .evidence_ids.items.enum,
    [evidenceId],
  );
  assert.equal(wireOptions.toolChoice, "required");
  assert.equal(wireMaxOutputTokens, 8_192, "report formatting cannot silently reduce an admitted output allocation");
  const transcript = wireMessages
    .map((message) => String(message.content || ""))
    .join("\n");
  assert.doesNotMatch(transcript, /CHILD_RECOVERY_PIVOT/);
  assert.doesNotMatch(transcript, /TEXT_ENVELOPE_(?:PROMPT|CATALOG)_MARKER/);
  assert.equal(
    logs.find((entry) =>
      entry.eventName === "runtime_v2_subagent_provider_result"
    )?.data?.transport,
    "native_required",
  );
  assert.deepEqual(
    [...provenStructuredToolTransports],
    [],
    "schema-valid JSON adapted through requiredSingleTool is not raw native tool-call proof",
  );
  outputWasTruncated = true;
  const truncated = await provider.requestRuntimeV2ChildStep(input);
  assert.equal(providerRequests, 2, "one provider request per step; length is not transport incompatibility");
  assert.deepEqual(truncated.toolCalls, []);
  assert.ok(truncated.diagnostics.some((item) => item.code === "output_truncated"));
  assert.equal(logs.some((entry) => entry.eventName === "runtime_v2_subagent_protocol_drift"), false);
  outputWasTruncated = false;
  for (const cause of ["reasoning_char_limit", "action_char_limit"]) {
    clientStopReason = cause;
    const limited = await provider.requestRuntimeV2ChildStep(input);
    assert.deepEqual(limited.toolCalls, [], "client-limited report text cannot become an accepted report action");
    const diagnostic = limited.diagnostics.find((item) => item.code === "output_truncated");
    assert.ok(diagnostic, `${cause} must retain the incomplete-output diagnostic`);
    assert.match(diagnostic.message, new RegExp(cause));
    const event = logs.filter((entry) => entry.eventName === "runtime_v2_subagent_output_truncated").at(-1);
    assert.equal(event.data.finishReason, null);
    assert.equal(event.data.clientStopReason, cause);
    assert.equal(event.data.stopSource, "client_guard");
    const providerEvent = logs.filter((entry) => entry.eventName === "runtime_v2_subagent_provider_result").at(-1);
    assert.equal(providerEvent.data.concluded, false);
    assert.equal(providerEvent.data.clientStopReason, cause);
  }
  assert.equal(providerRequests, 4, "local limits do not trigger transport fallback");
  assert.equal(logs.some((entry) => entry.eventName === "runtime_v2_subagent_protocol_drift"), false);
});

test("the child report text-envelope catalog preserves the exact nested evidence enum", () => {
  const firstEvidenceId =
    "child:0123456789abcdef0123456789abcdef:E1";
  const secondEvidenceId =
    "child:0123456789abcdef0123456789abcdef:E2";
  const reportTool = {
    type: "function",
    function: {
      name: "submit_subagent_report",
      description: "Submit grounded findings.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          findings: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                statement: { type: "string" },
                evidence_ids: {
                  type: "array",
                  minItems: 1,
                  items: { type: "string", enum: [firstEvidenceId, secondEvidenceId] },
                },
              },
              required: ["statement", "evidence_ids"],
            },
          },
        },
        required: ["findings"],
      },
    },
  };

  const schema = loadTsWithMocks(
    path.join(
      workspaceRoot,
      "src/store/runtimeV2/executionProviderToolSchema.ts",
    ),
    new Map(),
  );
  const catalog = schema.buildRuntimeV2TextEnvelopeCatalog([reportTool]);
  const entries = JSON.parse(catalog.split("\n").slice(1).join("\n"));
  assert.deepEqual(
    entries[0].properties.findings.items.properties.evidence_ids.items.enum,
    [firstEvidenceId, secondEvidenceId],
  );
  assert.equal(entries[0].properties.findings.minItems, 1);
  assert.deepEqual(
    entries[0].properties.findings.items.required,
    ["statement", "evidence_ids"],
  );
});

test("a missing native child report falls back to a required text envelope", async () => {
  const runtime = loadTsWithMocks(
    path.join(workspaceRoot, "src/lib/runtime-v2/index.ts"),
    new Map(),
  );
  const evidenceId =
    "child:0123456789abcdef0123456789abcdef:E1";
  const reportTool = fixtureChildReportTool([evidenceId]);
  const attempts = [];
  const laneTokenBudgets = [];
  const logs = [];
  const provider = loadTsWithMocks(
    path.join(
      workspaceRoot,
      "src/store/runtimeV2/executionSubagentProvider.ts",
    ),
    new Map([
      ["../../lib/modelLaneCoordinator", {
        ModelLaneResourceInterruption,
        acquireModelLane: async request => {
          laneTokenBudgets.push(request.requestTokenBudget);
          return {
            markFirstToken() {},
            reportFailure() {},
            setPressureHandler() {},
            release() {},
          };
        },
      }],
      ["../../lib/providerLaneSettings", {
        deriveBudgetedStreamSettings: () => ({}),
      }],
      ["../../lib/runtimeContextBudget", {
        boundRuntimeMessagesToContext: (messages) => [...messages],
      }],
      ["../../lib/sanitize", {
        sanitizeAssistantDisplayContent: (value) => String(value || ""),
      }],
      ["../../lib/streaming", {
        isLocalProfile,
        isStreamOutputLimited,
        streamChatCompletion: async (
          messages,
          _settings,
          callbacks,
          _signal,
          tools,
          _maxOutputTokens,
          options,
        ) => {
          attempts.push({
            messages: [...messages],
            tools: [...tools],
            options: { ...options },
          });
          callbacks.onLifecycle?.({ phase: "first_chunk" });
          if (tools.length > 0) {
            return {
              content: "I have enough evidence to report.",
              semanticContent: "I have enough evidence to report.",
              actionableContent: "I have enough evidence to report.",
              toolCalls: [],
              usage: {},
              protocolViolation: null,
            };
          }
          const envelope = [
            "<runtime-v2-tools>",
            JSON.stringify({
              toolCalls: [{
                id: "report-envelope-call",
                name: "submit_runtime_v2_subagent_report",
                arguments: {
                  summary: "The retained source supports the finding.",
                  findings: [{
                    statement: "The source has a bounded test seam.",
                    evidence_ids: [evidenceId],
                  }],
                  unresolved: [],
                },
              }],
            }),
            "</runtime-v2-tools>",
          ].join("");
          return {
            content: envelope,
            semanticContent: envelope,
            actionableContent: envelope,
            toolCalls: [],
            usage: {},
            protocolViolation: null,
          };
        },
      }],
      ["../../lib/runtime-v2", runtime],
      ["./executionContext", {
        baseProviderProfile: () => ({
          schemaVersion: "provider-lane.v1",
          nativeTools: true,
          requiredToolChoice: false,
          streaming: true,
          textToolEnvelope: true,
          reasoning: true,
          imageInput: false,
          toolResultRole: "tool",
        }),
        compactTextEnvelopeCatalog: () =>
          "TEXT_ENVELOPE_CATALOG_WITH_NESTED_EVIDENCE_ENUM",
        containsProviderTextEnvelopePrompt: (_language, required) =>
          required
            ? "TEXT_ENVELOPE_REQUIRED_PROMPT"
            : "TEXT_ENVELOPE_OPTIONAL_PROMPT",
      }],
      ["./executionSubagentPolicy", {
        normalizeRuntimeV2ChildToolCalls: (calls) => calls,
        runtimeV2ChildOutputTokenLimit: () => 4_096,
      }],
      ["./providerToolSurface", {
        scopeRuntimeV2ProviderToolCallIds: (calls) => calls,
      }],
    ]),
  );
  const startedAt = Date.now();
  const result = await provider.requestRuntimeV2ChildStep({
    job: {
      id: "child-report-fallback",
      run: {
        sessionKey: "session",
        sessionEpoch: "epoch",
        turnId: "turn",
        runId: "child-run",
        parentRunId: "parent-run",
        attemptId: "attempt",
      },
      parentRunId: "parent-run",
      scopeKey: "report",
      taskKind: "review",
      accessMode: "read",
      objective: "Submit the retained report.",
      allowedPaths: ["snake.py"],
      status: "running",
      requestedAt: startedAt,
      firstTokenAt: null,
      closedAt: null,
      summary: null,
    },
    ports: {
      get: () => ({ config: {} }),
      context: {
        phaseLanguage: "en",
        runWorkspace: "/fixture",
        runSessionKey: "session",
        workspaceInstructionContext: "",
      },
      live: {
        childTelemetry: new Map(),
        provenStructuredToolTransports: new Set(),
      },
      nextId: () => "child-call",
      now: Date.now,
      logStoreEvent: (eventName, data) => logs.push({ eventName, data }),
    },
    messages: [{
      role: "system",
      content: `CHILD_REPORT_REJECTED. Available exact evidence IDs: ${evidenceId}.`,
    }],
    tools: [reportTool],
    responseMode: "report_required",
    signal: new AbortController().signal,
    deadlineAt: startedAt + 5_000,
    recoveryOccurrence: 1,
  });

  assert.equal(attempts.length, 2);
  assert.deepEqual(laneTokenBudgets, [
    estimateMessagesTokens(attempts[0].messages) + estimateTokens(JSON.stringify([reportTool])) + 4_096,
    estimateMessagesTokens(attempts[1].messages) + 4_096,
  ]);
  assert.deepEqual(
    attempts[0].tools.map((tool) => tool.function.name),
    ["submit_runtime_v2_subagent_report"],
  );
  assert.equal(attempts[0].options.toolChoice, "required");
  assert.deepEqual(attempts[1].tools, []);
  assert.equal("toolChoice" in attempts[1].options, false);
  const fallbackTranscript = attempts[1].messages
    .map((message) => String(message.content || ""))
    .join("\n");
  assert.match(fallbackTranscript, /TEXT_ENVELOPE_REQUIRED_PROMPT/);
  assert.doesNotMatch(fallbackTranscript, /TEXT_ENVELOPE_OPTIONAL_PROMPT/);
  assert.match(
    fallbackTranscript,
    /TEXT_ENVELOPE_CATALOG_WITH_NESTED_EVIDENCE_ENUM/,
  );
  assert.deepEqual(
    result.toolCalls.map((call) => call.name),
    ["submit_runtime_v2_subagent_report"],
  );
  assert.equal(
    logs.find((entry) =>
      entry.eventName === "runtime_v2_subagent_protocol_drift"
    )?.data?.transportFallbackAllowed,
    true,
  );
  assert.equal(
    logs.find((entry) =>
      entry.eventName === "runtime_v2_subagent_provider_result"
    )?.data?.transport,
    "text_envelope",
  );
});

test("a required tool_choice compatibility rejection falls directly back to the text envelope", async () => {
  const runtime = loadTsWithMocks(
    path.join(workspaceRoot, "src/lib/runtime-v2/index.ts"),
    new Map(),
  );
  const evidenceId =
    "child:0123456789abcdef0123456789abcdef:E1";
  const reportTool = fixtureChildReportTool([evidenceId]);
  const attempts = [];
  const logs = [];
  const provider = loadTsWithMocks(
    path.join(
      workspaceRoot,
      "src/store/runtimeV2/executionSubagentProvider.ts",
    ),
    new Map([
      ["../../lib/modelLaneCoordinator", {
        ModelLaneResourceInterruption,
        acquireModelLane: async () => ({
          markFirstToken() {},
          reportFailure() {},
          setPressureHandler() {},
          release() {},
        }),
      }],
      ["../../lib/providerLaneSettings", {
        deriveBudgetedStreamSettings: () => ({}),
      }],
      ["../../lib/runtimeContextBudget", {
        boundRuntimeMessagesToContext: (messages) => [...messages],
      }],
      ["../../lib/sanitize", {
        sanitizeAssistantDisplayContent: (value) => String(value || ""),
      }],
      ["../../lib/streaming", {
        isLocalProfile,
        isStreamOutputLimited,
        streamChatCompletion: async (
          messages,
          _settings,
          callbacks,
          _signal,
          tools,
          _maxOutputTokens,
          options,
        ) => {
          attempts.push({
            messages: [...messages],
            tools: [...tools],
            options: { ...options },
          });
          callbacks.onLifecycle?.({ phase: "first_chunk" });
          if (tools.length > 0) {
            throw new Error(
              "HTTP 400: invalid tool_choice 'required'; only supports auto",
            );
          }
          const envelope = [
            "<runtime-v2-tools>",
            JSON.stringify({
              toolCalls: [{
                id: "report-envelope-call",
                name: "submit_runtime_v2_subagent_report",
                arguments: {
                  summary: "The retained source supports the finding.",
                  findings: [{
                    statement: "The source has a bounded test seam.",
                    evidence_ids: [evidenceId],
                  }],
                  unresolved: [],
                },
              }],
            }),
            "</runtime-v2-tools>",
          ].join("");
          return {
            content: envelope,
            semanticContent: envelope,
            actionableContent: envelope,
            toolCalls: [],
            usage: {},
            protocolViolation: null,
          };
        },
      }],
      ["../../lib/runtime-v2", runtime],
      ["./executionContext", {
        baseProviderProfile: () => ({
          schemaVersion: "provider-lane.v1",
          nativeTools: true,
          requiredToolChoice: false,
          streaming: true,
          textToolEnvelope: true,
          reasoning: true,
          imageInput: false,
          toolResultRole: "tool",
        }),
        compactTextEnvelopeCatalog: () => "TEXT_ENVELOPE_CATALOG",
        containsProviderTextEnvelopePrompt: () =>
          "TEXT_ENVELOPE_REQUIRED_PROMPT",
      }],
      ["./executionSubagentPolicy", {
        normalizeRuntimeV2ChildToolCalls: (calls) => calls,
        runtimeV2ChildOutputTokenLimit: () => 4_096,
      }],
      ["./providerToolSurface", {
        scopeRuntimeV2ProviderToolCallIds: (calls) => calls,
      }],
    ]),
  );
  const startedAt = Date.now();
  const result = await provider.requestRuntimeV2ChildStep({
    job: {
      id: "child-required-tool-choice-fallback",
      run: {
        sessionKey: "session",
        sessionEpoch: "epoch",
        turnId: "turn",
        runId: "child-run",
        parentRunId: "parent-run",
        attemptId: "attempt",
      },
      parentRunId: "parent-run",
      scopeKey: "report",
      taskKind: "review",
      accessMode: "read",
      objective: "Submit the retained report.",
      allowedPaths: ["snake.py"],
      status: "running",
      requestedAt: startedAt,
      firstTokenAt: null,
      closedAt: null,
      summary: null,
    },
    ports: {
      get: () => ({ config: {} }),
      context: {
        phaseLanguage: "en",
        runWorkspace: "/fixture",
        runSessionKey: "session",
        workspaceInstructionContext: "",
      },
      live: {
        childTelemetry: new Map(),
        provenStructuredToolTransports: new Set(),
      },
      nextId: () => "child-call",
      now: Date.now,
      logStoreEvent: (eventName, data) => logs.push({ eventName, data }),
    },
    messages: [{
      role: "system",
      content: `CHILD_REPORT_REJECTED. Available exact evidence IDs: ${evidenceId}.`,
    }],
    tools: [reportTool],
    responseMode: "report_required",
    signal: new AbortController().signal,
    deadlineAt: startedAt + 5_000,
    recoveryOccurrence: 1,
  });

  assert.equal(attempts.length, 2);
  assert.deepEqual(
    attempts.map((attempt) => ({
      tools: attempt.tools.map((tool) => tool.function.name),
      toolChoice: attempt.options.toolChoice ?? null,
    })),
    [{
      tools: ["submit_runtime_v2_subagent_report"],
      toolChoice: "required",
    }, {
      tools: [],
      toolChoice: null,
    }],
  );
  assert.match(
    attempts[1].messages
      .map((message) => String(message.content || ""))
      .join("\n"),
    /TEXT_ENVELOPE_REQUIRED_PROMPT/,
  );
  assert.deepEqual(
    result.toolCalls.map((call) => call.name),
    ["submit_runtime_v2_subagent_report"],
  );
  const compatibilityLog = logs.find((entry) =>
    entry.eventName === "runtime_v2_subagent_protocol_drift"
  );
  assert.equal(compatibilityLog?.data?.transport, "native_required");
  assert.equal(compatibilityLog?.data?.transportFallbackAllowed, true);
  assert.equal(
    logs.some((entry) =>
      entry.data?.transport === "native_auto"
    ),
    false,
  );
});

test("a child provider request hard-stops when the transport ignores abort", async () => {
  const runtime = loadTsWithMocks(
    path.join(workspaceRoot, "src/lib/runtime-v2/index.ts"),
    new Map(),
  );
  let released = 0;
  let observedAbort = false;
  const provider = loadTsWithMocks(
    path.join(
      workspaceRoot,
      "src/store/runtimeV2/executionSubagentProvider.ts",
    ),
    new Map([
      ["../../lib/modelLaneCoordinator", {
        ModelLaneResourceInterruption,
        acquireModelLane: async ({ signal }) => ({
          markFirstToken() {},
          reportFailure() {},
          setPressureHandler() {},
          release() { released += 1; },
          signal,
        }),
      }],
      ["../../lib/providerLaneSettings", {
        deriveBudgetedStreamSettings: () => ({}),
      }],
      ["../../lib/runtimeContextBudget", {
        boundRuntimeMessagesToContext: (messages) => [...messages],
      }],
      ["../../lib/sanitize", {
        sanitizeAssistantDisplayContent: (value) => String(value || ""),
      }],
      ["../../lib/streaming", {
        isLocalProfile,
        isStreamOutputLimited,
        streamChatCompletion: async (
          _messages,
          _settings,
          _callbacks,
          signal,
        ) => {
          signal.addEventListener("abort", () => {
            observedAbort = true;
          }, { once: true });
          return await new Promise(() => undefined);
        },
      }],
      ["../../lib/runtime-v2", runtime],
      ["./executionContext", {
        baseProviderProfile: () => ({
          schemaVersion: "provider-lane.v1",
          nativeTools: true,
          requiredToolChoice: false,
          streaming: true,
          textToolEnvelope: true,
          reasoning: true,
          imageInput: false,
          toolResultRole: "tool",
        }),
        compactTextEnvelopeCatalog: () => "",
        containsProviderTextEnvelopePrompt: () => "",
      }],
      ["./executionSubagentPolicy", {
        normalizeRuntimeV2ChildToolCalls: (calls) => calls,
        runtimeV2ChildOutputTokenLimit: () => 2_048,
      }],
      ["./providerToolSurface", {
        scopeRuntimeV2ProviderToolCallIds: (calls) => calls,
      }],
    ]),
  );
  const startedAt = Date.now();
  await assert.rejects(
    provider.requestRuntimeV2ChildStep({
      job: {
        id: "child-hard-deadline",
        run: {
          sessionKey: "session",
          sessionEpoch: "epoch",
          turnId: "turn",
          runId: "child-run",
          parentRunId: "parent-run",
          attemptId: "attempt",
        },
        parentRunId: "parent-run",
        scopeKey: "deadline",
        taskKind: "explore",
        accessMode: "read",
        objective: "Observe the hard deadline.",
        allowedPaths: ["snake.py"],
        status: "running",
        requestedAt: startedAt,
        firstTokenAt: null,
        closedAt: null,
        summary: null,
      },
      ports: {
        get: () => ({ config: {} }),
        context: {
          phaseLanguage: "en",
          runWorkspace: "/fixture",
          runSessionKey: "session",
          workspaceInstructionContext: "",
        },
        live: {
          childTelemetry: new Map(),
          provenStructuredToolTransports: new Set(),
        },
        nextId: () => "child-call",
        now: Date.now,
        logStoreEvent() {},
      },
      messages: [{ role: "user", content: "test" }],
      tools: [],
      signal: new AbortController().signal,
      deadlineAt: startedAt + 40,
      recoveryOccurrence: 0,
      responseMode: "action_or_final",
    }),
    /RUNTIME_V2_SUBAGENT_PROVIDER_REQUEST_TIMEOUT/,
  );
  assert.ok(Date.now() - startedAt < 500);
  assert.equal(observedAbort, true);
  assert.equal(released, 1);
});

for (const [strategy, preference] of [
  ["plan", "preferred"], ["revision", "preferred"], ["execute", "preferred"],
  ["plan", "allowed"], ["revision", "allowed"],
]) test(`${preference} ${strategy} honors evidence and delegation permissions during discovery`, async () => {
  const automatic = preference === "preferred";
  const revision = strategy === "revision";
  const direct = strategy === "execute";
  const owner = {
    workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch",
    clientSubmissionId: "submission", turnId: "turn",
  };
  const run = {
    sessionKey: owner.sessionKey, sessionEpoch: owner.sessionEpoch, turnId: owner.turnId,
    runId: "run", parentRunId: null, attemptId: "attempt",
  };
  const runtime = loadTsWithMocks("src/lib/runtime-v2/index.ts", new Map());
  const { deriveProactiveCollaboration } = loadTsWithMocks("src/store/runtimeV2/proactiveSubagents.ts", new Map());
  const { ensureVersionedReadFileResultForModel } = loadTsWithMocks("src/lib/readFileWindow.ts", new Map());
  let state = null;
  const apply = (draft) => {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence, eventId: `event-${sequence}`, at: sequence + 1, ...draft });
  };
  apply({ type: "turn.admitted", turn: owner, subagentRequirement: "optional", strategy: direct ? "execute" : "plan", objective: direct ? "修复console窗口里的报错" : "Build a new scene and verify it",
    ...(direct ? { completionRequirement: { kind: "workspace_change", editorDiagnostics: true } } : {}),
    constraints: [], acceptanceCriteria: ["Run behavior checks"], ...(revision ? {} : { acceptanceEvidenceRequirements: ["behavioral"] }) });
  apply({ type: "run.started", run, phase: direct ? "observing" : "planning" });
  const target = revision ? "Assets/Scripts/Breakout/Ball.cs" : "Packages/manifest.json";
  const versionPath = "ProjectSettings/ProjectVersion.txt";
  const lockPath = "Packages/packages-lock.json";
  const reads = revision ? [target] : direct ? ["Assets/Scripts/Breakout/Ball.cs", target, lockPath, versionPath] : [target, "Assets/Scenes/Existing.unity"];
  const delegated = [target];
  const receipt = (toolName, path, id, version, modelContent) => {
    apply({ type: "command.scheduled", run, command: { idempotencyKey: id, run, kind: "execute_tool", phase: state.phase,
      payload: { toolName, arguments: { path } } } });
    apply({ type: "tool.completed", run, idempotencyKey: id, status: "succeeded", modelContent,
      evidence: [{ id: `${id}-evidence`, kind: "source", target: path, version }] });
  };
  for (const [index, path] of reads.entries()) {
    const version = `sha256-${String(index + 1).repeat(64)}`;
    receipt("read_file", path, `read-${index}`, version,
      ensureVersionedReadFileResultForModel(path, `// ${index}`, version));
  }
  const baseline = revision ? null : { kind: "project_baseline_context", workspace: { canonicalPath: "/fixture" },
    anchors: direct ? [
      { kind: "config", path: versionPath, contentHash: "editor-hash", provenance: "workspace_file" },
      { kind: "lockfile", path: lockPath, contentHash: "lock-hash", provenance: "workspace_file" },
      { kind: "config", path: ".gitignore", contentHash: "ignore-hash", provenance: "workspace_file" },
    ] : [{ kind: "manifest", path: target }],
    facts: { runtimes: [{ name: "tuanjie", version: "1.10.4", provenance: { path: versionPath, contentHash: "editor-hash" } }],
      packages: [{ name: "com.unity.render-pipelines.universal", version: "14.2.0-t1", provenance: { path: lockPath, contentHash: "lock-hash" } }],
      packageManagers: [], scripts: [] } };
  const facts = { state, preference, capacity: 1, requestMode: "parallel", baseline, workspace: "/fixture", now: 5,
    ...(revision ? { revisionTargetPaths: [target, "Assets/Scripts/Breakout/Missing.cs"] } : {}) };
  assert.equal(deriveProactiveCollaboration({ ...facts, preference: "unspecified" }), undefined);
  assert.deepEqual(deriveProactiveCollaboration({ ...facts, requestMode: "serialized" }), { reason: "no_parallel_capacity" });
  const noReadReceipts = { ...state, events: state.events.filter(event => event.type !== "tool.completed") };
  assert.deepEqual(deriveProactiveCollaboration({ ...facts, state: noReadReceipts }), { reason: "no_independent_scope" });
  if (direct) assert.deepEqual(deriveProactiveCollaboration({ ...facts, baseline: { ...baseline, workspace: { canonicalPath: "/foreign" } } }), { reason: "no_independent_scope" });
  if (revision) assert.deepEqual(deriveProactiveCollaboration({ ...facts, revisionTargetPaths: [] }), { reason: "no_independent_scope" });
  assert.deepEqual(deriveProactiveCollaboration({ ...facts, lifecycleDeadlineAt: 1000 }), { reason: "insufficient_runway" });
  for (const key of ["capabilityRestrictions", "approvalRequiredCapabilities"]) {
    const restricted = { ...state, objective: { ...state.objective, [key]: ["workspace_read"] } };
    assert.deepEqual(deriveProactiveCollaboration({ ...facts, state: restricted }), { reason: "workspace_read_restricted" });
  }
  assert.equal(deriveProactiveCollaboration({ ...facts, state: { ...state, run: { ...state.run, status: "completed" } } }), undefined);
  const decision = { subagentPreference: preference, subagentCapacity: 1, subagentRequestMode: "parallel",
    proactiveCollaboration: deriveProactiveCollaboration(facts) };
  const [request] = runtime.decideNextCommands(state, decision);
  if (direct) {
    assert.equal(request.kind, "request_model", "search metadata alone does not prove separate compiler failures");
    for (const [index, result] of ["Tests.csproj matches", ""].entries()) {
      receipt("grep_search", versionPath, `query-${index}`, `sha256-${String(index + 5).repeat(64)}`, result);
      assert.deepEqual(deriveProactiveCollaboration({ ...facts, state }), { reason: "no_independent_scope" });
    }
    return;
  }
  const hint = decision.proactiveCollaboration.candidate;
  let command = request;
  if (automatic) {
    assert.equal(request.payload.automaticReviewKey, hint.scopeKey);
    assert.equal(request.payload.toolCallId, undefined);
    assert.equal(runtime.runtimeV2CanAdvertiseSubagentSpawn(runtime.runtimeV2CollaborationPayload(state, decision)), false);
    const [rules] = runtime.decideNextCommands({ ...state, planPurpose: "rules" }, decision);
    assert.notEqual(rules.kind, "schedule_subagents", "a stale offer cannot start a rules-plan review");
  } else {
    assert.equal(request.kind, "request_model");
    assert.deepEqual(request.payload.delegationHints[0].primaryEvidence.map(item => item.path), delegated);
    apply({ type: "command.scheduled", run, command: request });
    apply({ type: "provider.responded", run, idempotencyKey: request.idempotencyKey,
      result: { visibleText: "", diagnostics: [], toolCalls: [{ id: "provider-spawn", name: "spawn_subagent", arguments: {
        task_kind: hint.taskKind, objective: hint.objective, required_paths: target, evidence_refs: hint.primaryEvidence[0].id,
        success_criteria: "Return the verified entry point or compatibility concern with exact evidence.", parent_work: "Continue drafting the remaining change and acceptance checks.",
      } }] } });
    [command] = runtime.decideNextCommands(state, decision);
    assert.equal(command.payload.toolCallId, "provider-spawn");
    assert.equal(command.payload.arguments.task_kind, revision ? "review" : "explore");
  }
  assert.equal(command.kind, "schedule_subagents");
  assert.equal(command.payload.arguments.required_paths, delegated.join("\n"));
  assert.equal(command.payload.proactiveKey, hint.proactiveKey);

  const started = [];
  const { createRuntimeV2SchedulerPort } = loadTsWithMocks("src/store/runtimeV2/executionSchedulerPort.ts", new Map([
    ["./executionAggregate", { aggregateForCurrentTurn: () => state }],
    ["./sessionSourceCarryover", { defaultReadWorkspaceFileVersion: async path => path === target ? "sha256-" + "1".repeat(64) : null }],
    ["../../lib/subagents", { resolveSubagentCapacityPolicy: () => ({ maxActiveRequests: 1, modelRequestMode: "parallel" }) }],
    ["./executionSubagentRunner", {
      startRuntimeV2Child(_ports, job) {
        assert.ok(state.subagents.some(entry => entry.id === job.id), "job is durable before dispatch");
        started.push(job.id);
        return new Promise(() => {});
      },
    }],
  ]));
  const origins = [];
  const live = { messages: automatic ? [] : [{ role: "assistant", content: "", tool_calls: [
    { id: "provider-spawn", type: "function", function: { name: "spawn_subagent", arguments: "{}" } },
  ] }], childRuns: new Map(), childTelemetry: new Map() };
  const scheduler = createRuntimeV2SchedulerPort({ live, get: () => ({ config: {} }),
    context: { runWorkspace: owner.workspaceKey, projectBaselineContext: baseline,
      turnInputContextSignals: { subagentPreference: preference } },
    planningReview: { revisionTargetPaths: facts.revisionTargetPaths, planningHasExecutableChoice: false },
    nextId: () => "child", now: () => 7, logStoreEvent(name, event) {
      if (name === "runtime_v2_subagent_batch_starting" || name === "runtime_v2_subagent_request_opened") origins.push(event.scheduleOrigin);
    } });
  apply({ type: "command.scheduled", run, command });
  const events = await runtime.executeRuntimeV2SchedulerLifecycle({ command, scheduler, signal: new AbortController().signal,
    getScheduledSubagents: () => state.subagents, commitPrepared: async (draft) => apply(draft) });
  events.forEach(apply);
  assert.deepEqual(started, ["child"]);
  assert.deepEqual(origins, automatic ? ["scheduler", "scheduler"] : ["provider", "provider"]);
  assert.equal(state.subagents[0].accessMode, "read");
  assert.equal(state.subagents[0].taskKind, revision ? "review" : "explore");
  let subagent_ids = state.subagents[0].id;
  let access = "read";
  if (automatic) {
    assert.equal(live.messages.some(message => message.role === "tool"), false, "no synthetic provider tool receipt");
  } else {
    const startedReceipt = live.messages.find(message => message.role === "tool" && message.tool_call_id === "provider-spawn");
    const [status, payload] = startedReceipt.content.split("\n");
    assert.equal(status, "SUBAGENT_STARTED");
    ({ subagent_ids, access } = JSON.parse(payload));
    assert.equal(subagent_ids, "child");
    assert.match(access, /read-only report.*parent handles file changes/i);
  }
  const resolve = reference => runtime.resolveRuntimeV2SubagentReferences({
    jobs: state.subagents, requested: reference.split(","),
  });
  assert.deepEqual(resolve(subagent_ids), { jobIds: ["child"], unresolved: [] });
  assert.deepEqual(resolve(state.subagents[0].scopeKey).jobIds, ["child"], "persisted handles remain usable");
  assert.deepEqual(resolve(subagent_ids + ": " + access).jobIds, [], "description is not part of an ID");
  assert.deepEqual(state.subagents[0].allowedPaths, delegated);
  assert.equal(state.subagents[0].sourceToolCallId, automatic ? undefined : "provider-spawn");
  assert.equal(state.subagents[0].proactiveKey, command.payload.proactiveKey);
  const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
  const persisted = JSON.parse(JSON.stringify(runtime.serializeRuntimeV2CheckpointMap({ [owner.turnId]: checkpoint })));
  const restored = runtime.normalizeRuntimeV2Checkpoint(persisted[owner.turnId], owner).aggregate;
  assert.equal(runtime.runtimeV2ProactiveSchedulesToRestore(restored)[0].idempotencyKey, command.idempotencyKey);
  assert.equal(runtime.runtimeV2JobMatchesSchedule(state.subagents[0], { ...command, payload: { proactiveKey: "other" } }), false);
  await scheduler.execute({ command, run, scheduledSubagents: state.subagents, signal: new AbortController().signal });
  assert.deepEqual(started, ["child"], "retry with the same live owner does not launch twice");
  const nextDecision = { ...decision, proactiveCollaboration: deriveProactiveCollaboration({ ...facts, state }) };
  const [parent] = runtime.decideNextCommands(state, nextDecision);
  assert.equal(parent.kind, "request_model");
  assert.equal(parent.payload.proactiveSkipReason, "slots_in_use");
  assert.equal(parent.payload.activeSubagents[0].id, subagent_ids);
  const completed = { ...state, subagents: state.subagents.map(job => ({ ...job, status: "completed" })) };
  assert.deepEqual(deriveProactiveCollaboration({ ...facts, state: completed }), { reason: "no_independent_scope" });
});

test("allowed Execute and Analyze bind explicit optional proposals to exact source evidence", async () => {
  const runtime = loadTsWithMocks("src/lib/runtime-v2/index.ts", new Map());
  const { deriveProactiveCollaboration } = loadTsWithMocks("src/store/runtimeV2/proactiveSubagents.ts", new Map());
  const { ensureVersionedReadFileResultForModel, formatReadFileWindowPayloadForModel } = loadTsWithMocks("src/lib/readFileWindow.ts", new Map());
  const { sha256Hex } = loadTsWithMocks("src/lib/sha256.ts", new Map());
  const owner = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submit", turnId: "turn" };
  const run = { sessionKey: owner.sessionKey, sessionEpoch: owner.sessionEpoch, turnId: owner.turnId, runId: "run", parentRunId: null, attemptId: "attempt" };
  const files = [
    ["Audio.cs", "namespace Mixer.Audio; class Audio { Mixer mixer; }"],
    ["Renderer.cs", "namespace Mixer.Renderer;\nclass Renderer { Mixer mixer; }"],
    ["Mixer.cs", "namespace Mixer.Core; class Mixer {}"],
    ["Input.gd", "extends Node\nfunc _ready():\n\tpass"],
    ["Storage.cs", "class Storage {}"],
    ["Clock.h", "class GAME_API GameClock {};"],
    ["Utility.cs", "class Utility {}"],
    ...Array.from({ length: 33 }, (_, i) => [`Module${i}.cs`, `class Module${i} {}`]),
  ];
  for (const strategy of ["execute", "analyze"]) {
    let state = null;
    const apply = (draft) => {
      const sequence = state?.nextSequence ?? 0;
      state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
        sequence, eventId: `source-event-${sequence}`, at: sequence + 1, ...draft });
    };
    apply({ type: "turn.admitted", turn: owner, strategy, subagentRequirement: "optional", objective: "Review the current source.",
      constraints: [], acceptanceCriteria: ["Check each requested source component."] });
    apply({ type: "run.started", run, phase: "observing" });
    const request = runtime.decideNextCommands(state)[0];
    apply({ type: "command.scheduled", run, command: request });
    apply({ type: "provider.responded", run, idempotencyKey: request.idempotencyKey,
      result: { visibleText: "", diagnostics: [], toolCalls: files.map(([file]) => ({ id: file, name: "read_file", arguments: {
        path: `scripts/${file}`, ...(file === "Renderer.cs" ? { symbol: "Renderer" } : {}),
      } })) } });
    for (const [file, source] of files) {
      const path = `scripts/${file}`;
      const command = runtime.decideNextCommands(state)[0];
      assert.equal(command.kind, "execute_tool");
      assert.equal(command.payload.toolCallId, file);
      const version = `sha256-${sha256Hex(source)}`;
      apply({ type: "command.scheduled", run, command });
      apply({ type: "tool.completed", run, idempotencyKey: command.idempotencyKey, status: "succeeded",
        modelContent: file === "Renderer.cs" ? formatReadFileWindowPayloadForModel(path, {
          content: "class Renderer { Mixer mixer; }", contentVersion: version,
          startLine: 2, endLine: 2, totalLines: 2, totalChars: source.length, truncated: true,
        }) : ensureVersionedReadFileResultForModel(path, source, version),
        evidence: [{ id: `source:${file}`, target: path, kind: "source", version }] });
    }
    const policy = { preference: "allowed", requestMode: "parallel", workspace: owner.workspaceKey, now: 100 };
    assert.deepEqual(deriveProactiveCollaboration({ ...policy, state, capacity: 0 }), { reason: "no_parallel_capacity" });
    const noSourceProof = { ...state, events: state.events.filter(event => event.type !== "tool.completed") };
    assert.deepEqual(deriveProactiveCollaboration({ ...policy, state: noSourceProof, capacity: 3 }), { reason: "no_independent_scope" });
    const noSourceReads = { ...state, events: state.events.map(event => event.type === "command.scheduled" && event.command.kind === "execute_tool"
      ? { ...event, command: { ...event.command, payload: { ...event.command.payload, toolName: "code_ast_query" } } }
      : event) };
    assert.deepEqual(deriveProactiveCollaboration({ ...policy, state: noSourceReads, capacity: 3 }), { reason: "no_independent_scope" }, "navigation cannot stand in for source reads");
    const opportunity = deriveProactiveCollaboration({ ...policy, state, capacity: 3 });
    assert.deepEqual(opportunity.sourceTargets.map(({ path }) => path), files.map(([file]) => `scripts/${file}`));

    // The preferred switch consumes the ledger directly. Only the explicit
    // optional path below exposes source choices to a provider.
    const review = deriveProactiveCollaboration({ ...policy, preference: "preferred", state, capacity: 3 });
    const preferred = { subagentPreference: "preferred", subagentRequestMode: "parallel", subagentCapacity: 3,
      proactiveCollaboration: review };
    const automatic = runtime.decideNextCommands(state, preferred)[0];
    assert.equal(automatic.kind, "schedule_subagents");
    assert.equal(automatic.payload.automaticReviewKey, review.candidate.scopeKey);
    assert.equal(automatic.payload.toolCallId, undefined);
    assert.deepEqual(automatic.payload.reviewVersions.map(item => item.path),
      [...review.candidate.allowedPaths, ...review.candidate.parentPaths]);
    const hidden = runtime.runtimeV2CollaborationPayload(state, preferred);
    assert.equal(runtime.runtimeV2CanAdvertiseSubagentSpawn(hidden), false);
    assert.equal(hidden.delegationSourceTargets, undefined);
    assert.deepEqual(hidden.delegationHints, []);

    {
      const prior = state;
      const [request] = runtime.decideNextCommands(state, {
        ...preferred, proactiveCollaboration: { reason: "no_independent_scope" },
      });
      assert.equal(request.payload.automaticDelegation, true);
      const branch = review.candidate;
      apply({ type: "command.scheduled", run, command: request });
      apply({ type: "provider.responded", run, idempotencyKey: request.idempotencyKey,
        result: { visibleText: "", diagnostics: [], toolCalls: [{ id: "stale-schema", name: "spawn_subagent", arguments: {
          task_kind: branch.taskKind, objective: branch.objective, success_criteria: branch.successCriteria,
          parent_work: "Review " + branch.parentPaths[0], required_paths: branch.primaryEvidence.map(item => item.path).join(","),
          evidence_refs: branch.primaryEvidence.map(item => item.id).join(","),
        } }] } });
      const [rejected] = runtime.decideNextCommands(state, preferred);
      assert.equal(rejected.payload.optionalDelegationRejected, "automatic_delegation_only",
        "even exact citations cannot turn a stale schema into a second scheduling path");
      state = prior;
    }

    const rendererScope = {
      task_kind: "review", objective: "Review the renderer lifecycle and how it consumes the mixer.",
      required_paths: "scripts/Renderer.cs", allowed_paths: "scripts/Renderer.cs,scripts/Mixer.cs",
      evidence_refs: "source:Renderer.cs", parent_paths: "scripts/Audio.cs,scripts/Mixer.cs",
      parent_work: "Review audio ownership and the shared mixer API.",
      success_criteria: "Return a concrete issue or confirmed behavior with an exact source reference.",
    };
    const propose = (overrides) => runtime.runtimeV2OptionalDelegationProposal({
      state, collaboration: opportunity, arguments: { ...rendererScope, ...overrides },
    });
    for (const [overrides, reason] of [
      [{ parent_paths: "" }, "incomplete_proposal"],
      [{ parent_paths: "scripts/Renderer.cs" }, "overlapping_parent_scope"],
      [{ parent_paths: "scripts/not-observed.cs" }, "source_evidence_mismatch"],
      [{ evidence_refs: "source:Audio.cs" }, "source_evidence_mismatch"],
      [{ allowed_paths: "scripts/Renderer.cs,scripts/pending.cs" }, "source_evidence_mismatch"],
      [{ access_mode: "write" }, "optional_requires_read_scope"],
    ]) assert.equal(propose(overrides).optionalDelegationRejected, reason);
    assert.ok(propose({}).proactiveKey, "shared read-only support does not make distinct review questions sequential");
    assert.equal(propose({
      required_paths: JSON.stringify(["scripts/Renderer.cs"]), allowed_paths: ["scripts/Renderer.cs", "scripts/Mixer.cs"],
      evidence_refs: JSON.stringify(["source:Renderer.cs"]), parent_paths: ["scripts/Audio.cs", "scripts/Mixer.cs"],
    }).proactiveKey, propose({}).proactiveKey, "list encoding cannot change a versioned review's identity");

    const beforePendingProposal = state;
    {
      const all = opportunity.sourceTargets.map(({ path }) => path);
      const scope = all.slice(0, -1);
      const decision = { subagentPreference: "allowed", subagentRequestMode: "parallel", subagentCapacity: 3,
        proactiveCollaboration: opportunity };
      const request = runtime.decideNextCommands(state, decision)[0];
      assert.deepEqual(request.payload.delegationSourceTargets.map(item => item.path).reverse(), all);
      apply({ type: "command.scheduled", run, command: request });
      apply({ type: "provider.responded", run, idempotencyKey: request.idempotencyKey,
        result: { visibleText: "", diagnostics: [], toolCalls: [{ id: "wide-spawn", name: "spawn_subagent", arguments: {
          objective: "Compare the public interfaces in these files", required_paths: scope.join("\n"),
        } }] } });
      state = runtime.replayRuntimeV2Events(JSON.parse(JSON.stringify(state.events)));
      const command = runtime.decideNextCommands(state, decision)[0];
      assert.equal(command.kind, "schedule_subagents");
      assert.deepEqual(command.payload.optionalSourceVersions.map(item => item.path).sort(), scope.slice().sort());
      apply({ type: "command.scheduled", run, command });
      const versions = new Map(opportunity.sourceTargets.map(item => [item.path, item.version]));
      const checked = new Set();
      const { createRuntimeV2SchedulerPort } = loadTsWithMocks("src/store/runtimeV2/executionSchedulerPort.ts", new Map([
        ["./executionAggregate", { aggregateForCurrentTurn: () => state }],
        ["./sessionSourceCarryover", { async defaultReadWorkspaceFileVersion(target) {
          checked.add(target);
          return versions.get(target);
        } }],
      ]));
      const scheduler = createRuntimeV2SchedulerPort({
        live: { messages: [], childRuns: new Map(), childTelemetry: new Map() },
        nextId: () => "wide-child", now: () => state.updatedAt, logStoreEvent() {},
      });
      const { jobs } = await scheduler.prepareSchedule({ command });
      assert.deepEqual(jobs.map(job => job.allowedPaths), [scope]);
      assert.deepEqual(checked, new Set(scope));
      versions.set(scope.at(-1), "sha256-" + "0".repeat(64));
      await assert.rejects(scheduler.prepareSchedule({ command }), /current primary evidence/);
      state = beforePendingProposal;
    }
    const { parent_paths: _parentPaths, ...oldArgs } = rendererScope;
    for (const oldRequest of [true, false]) {
      const decision = { subagentPreference: "allowed", subagentRequestMode: "parallel", subagentCapacity: 3,
        proactiveCollaboration: opportunity };
      const request = runtime.decideNextCommands(state, oldRequest ? { ...decision, proactiveCollaboration: { candidate: {
        taskKind: "review", objective: "Review renderer", primaryEvidence: [{ path: "scripts/Renderer.cs", id: "source:Renderer.cs" }],
        allowedPaths: ["scripts/Renderer.cs", "scripts/Mixer.cs"], parentPaths: ["scripts/Audio.cs"],
      } } } : decision)[0];
      apply({ type: "command.scheduled", run, command: request });
      apply({ type: "provider.responded", run, idempotencyKey: request.idempotencyKey,
        result: { visibleText: "", diagnostics: [], toolCalls: [{ id: "pending-spawn", name: "spawn_subagent", arguments: {
          ...oldArgs, evidence_refs: "scripts/Renderer.cs", parent_work: "Review scripts/Audio.cs directly.",
        } }] } });
      const restoredCheckpoint = runtime.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
      const restored = runtime.normalizeRuntimeV2Checkpoint(JSON.parse(JSON.stringify(restoredCheckpoint)), owner).aggregate;
      const pending = runtime.decideNextCommands(restored, decision)[0];
      assert.equal(pending.kind, "schedule_subagents");
      if (oldRequest) {
        assert.equal(pending.payload.arguments.parent_paths, "scripts/Audio.cs");
        assert.equal(pending.payload.arguments.evidence_refs, "source:Renderer.cs");
        assert.equal(pending.payload.optionalSourceVersions.length, 3);
      } else {
        assert.equal(pending.payload.optionalDelegationRejected, "source_evidence_mismatch",
          "a path is not an explicit evidence ID on current requests");
      }
      state = beforePendingProposal;
    }

    const sourceJobIds = [];
    const scopedFiles = ["Renderer.cs", "Input.gd", "Storage.cs"];
    for (const [index, file] of scopedFiles.entries()) {
      const capacity = index + 1;
      const collaboration = deriveProactiveCollaboration({ ...policy, state, capacity });
      assert.ok(collaboration?.sourceTargets.some(target => target.path === `scripts/${file}`));
      const decision = { subagentPreference: "allowed", subagentRequestMode: "parallel", subagentCapacity: capacity, proactiveCollaboration: collaboration };
      const nextRequest = runtime.decideNextCommands(state, decision)[0];
      assert.equal(nextRequest.kind, "request_model");
      assert.equal(runtime.runtimeV2CanAdvertiseSubagentSpawn(nextRequest.payload), true);
      apply({ type: "command.scheduled", run, command: nextRequest });
      const spawnId = `spawn-${capacity}`;
      const args = index === 0 ? rendererScope : {
        task_kind: "review", objective: `Review ${file} behavior.`,
        required_paths: `scripts/${file}`, evidence_refs: `source:${file}`,
        success_criteria: "Find line-level evidence for remaining lifecycle concerns.",
        parent_paths: "scripts/Audio.cs", parent_work: "Review audio ownership.",
      };
      apply({ type: "provider.responded", run, idempotencyKey: nextRequest.idempotencyKey,
        result: { visibleText: "", diagnostics: [], toolCalls: [{ id: spawnId, name: "spawn_subagent", arguments: args }] } });
      const command = runtime.decideNextCommands(state, decision)[0];
      assert.equal(command.kind, "schedule_subagents");
      assert.equal(command.payload.toolCallId, spawnId);
      const { evidence_refs, task_kind, success_criteria, parent_work, ...pathsOnly } = args;
      const fromPaths = runtime.runtimeV2OptionalDelegationProposal({
        state, collaboration, toolCallId: spawnId, arguments: pathsOnly,
      });
      assert.equal(fromPaths.optionalDelegationRejected, undefined);
      assert.equal(fromPaths.arguments.evidence_refs, evidence_refs);
      assert.deepEqual(fromPaths.optionalSourceVersions, command.payload.optionalSourceVersions);
      assert.equal(fromPaths.proactiveKey, command.payload.proactiveKey);
      const compact = { objective: args.objective, required_paths: args.required_paths };
      const byTarget = runtime.runtimeV2OptionalDelegationProposal({
        state, collaboration, toolCallId: spawnId, arguments: compact,
      });
      assert.equal(byTarget.optionalDelegationRejected, undefined);
      assert.equal(byTarget.proactiveKey, command.payload.proactiveKey);
      assert.equal(byTarget.arguments.access_mode, "read");
      assert.equal(byTarget.arguments.task_kind, "explore", "matching a version preserves optional investigation");
      assert.equal(command.payload.arguments.task_kind, "review", "explicit review remains a review");
      assert.deepEqual(byTarget.optionalSourceVersions, command.payload.optionalSourceVersions.filter(item =>
        args.required_paths.split(",").includes(item.path)));
      const changed = { sourceTargets: collaboration.sourceTargets.map(x => ({ ...x, id: "different:" + x.id })) };
      assert.equal(runtime.runtimeV2OptionalDelegationProposal({
        state, collaboration: changed, toolCallId: spawnId, arguments: pathsOnly,
      }).optionalDelegationRejected, "source_evidence_mismatch");
      assert.equal(runtime.runtimeV2OptionalDelegationProposal({
        state, collaboration, toolCallId: spawnId, arguments: { ...args, evidence_refs: "" },
      }).optionalDelegationRejected, "source_evidence_mismatch", "removing references cannot bypass source-version checks");
      assert.match(command.payload.proactiveKey, /^[a-f0-9]{64}$/);
      assert.equal(command.payload.optionalSourceVersions.length, index === 0 ? 3 : 2);
      assert.equal(command.payload.maxActiveSubagents, capacity);
      apply({ type: "command.scheduled", run, command });
      let readCurrentVersions = false;
      let staleFile = index === 0 ? "scripts/Audio.cs" : null;
      const log = [];
      const mocks = new Map([
        ["./executionAggregate", { aggregateForCurrentTurn: () => state }],
        ["./executionSubagentRunner", { startRuntimeV2Child: () => assert.fail("do not launch while the scope is stale") }],
        ["./sessionSourceCarryover", { async defaultReadWorkspaceFileVersion(target) {
          readCurrentVersions = true;
          if (target === staleFile) return `sha256-${"0".repeat(64)}`;
          return command.payload.optionalSourceVersions.find(entry => entry.path === target)?.version;
        } }],
      ]);
      const { createRuntimeV2SchedulerPort } = loadTsWithMocks("src/store/runtimeV2/executionSchedulerPort.ts", mocks);
      const ports = { live: { messages: [], childRuns: new Map(), childTelemetry: new Map() },
        nextId: () => `child-${capacity}`, now: () => state.updatedAt, logStoreEvent: (...event) => log.push(event) };
      const scheduler = createRuntimeV2SchedulerPort(ports);
      if (staleFile) {
        const wide = runtime.runtimeV2OptionalDelegationProposal({
          state, collaboration, toolCallId: spawnId,
          arguments: { objective: "Compare interfaces", required_paths: Array.from({ length: 20 }, (_, i) => "src/" + "a".repeat(200) + i + ".ts").join(",") },
        });
        assert.equal(wide.optionalDelegationRejected, "subagent_path_limit_exceeded");
        await assert.rejects(scheduler.prepareSchedule({ command: {
          ...command, payload: { ...command.payload, ...wide },
        } }), /at most 4000 characters/);
        assert.equal(readCurrentVersions, false, "an oversized proposal never reaches the filesystem");

        const mixed = { objective: "Compare a caller with its helper", required_paths: "scripts/Audio.cs,scripts/New.cs" };
        const previous = state;
        state = { ...state, events: state.events.map(event => event.type === "provider.responded" &&
          event.idempotencyKey === nextRequest.idempotencyKey ? { ...event, result: { ...event.result,
            toolCalls: [{ id: spawnId, name: "spawn_subagent", arguments: mixed }] } } : event) };
        const proposeMixed = targets => runtime.runtimeV2OptionalDelegationProposal({
          state, collaboration: { sourceTargets: targets }, toolCallId: spawnId, arguments: mixed,
        });
        const proposal = proposeMixed(collaboration.sourceTargets);
        assert.equal(proposal.optionalDelegationRejected, undefined);
        assert.equal(proposal.arguments.access_mode, "read");
        assert.equal(proposal.arguments.allowed_paths, "scripts/Audio.cs\nscripts/New.cs");
        assert.deepEqual(proposal.optionalSourceVersions.map(item => item.path), ["scripts/Audio.cs"]);
        assert.equal(proposeMixed(changed.sourceTargets).optionalDelegationRejected, "source_evidence_mismatch");
        const together = { ...command, payload: { ...command.payload, ...proposal } };
        await assert.rejects(scheduler.prepareSchedule({ command: together }), /current primary evidence/);
        assert.equal(readCurrentVersions, true, "mixed requests must recheck known versions on disk");
        staleFile = null;
        const scheduledMixed = await scheduler.prepareSchedule({ command: together });
        assert.deepEqual(scheduledMixed.jobs.map(job => job.allowedPaths), [["scripts/Audio.cs", "scripts/New.cs"]]);
        const widened = { ...together, payload: { ...together.payload, arguments: { ...proposal.arguments,
          allowed_paths: "scripts/Audio.cs\nscripts/Other.cs" } } };
        await assert.rejects(scheduler.prepareSchedule({ command: widened }), /current primary evidence/);
        state = previous;
        staleFile = "scripts/Audio.cs";
        await assert.rejects(scheduler.prepareSchedule({ command }), /current primary evidence/);
        assert.equal(log.at(-1)[1].reason, "stale_source_evidence");
        staleFile = null;
      }
      const scheduled = await scheduler.prepareSchedule({ command });
      assert.equal(readCurrentVersions, true);
      sourceJobIds.push(scheduled.jobs[0].id);
      apply(scheduled);
      apply({ type: "command.completed", run, idempotencyKey: command.idempotencyKey, status: "succeeded" });
      if (index === 0) {
        const restoredScheduler = createRuntimeV2SchedulerPort(ports);
        staleFile = "scripts/Mixer.cs";
        const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
        const restored = runtime.normalizeRuntimeV2Checkpoint(JSON.parse(JSON.stringify(checkpoint)), owner).aggregate;
        const restoredCommand = runtime.runtimeV2ProactiveSchedulesToRestore(restored)[0];
        const rejected = await restoredScheduler.execute({ command: restoredCommand, run, scheduledSubagents: restored.subagents, signal: new AbortController().signal });
        assert.equal(rejected[0].status, "canceled", "restored work rechecks the exact scope before a provider child can launch");
      }
      const disposition = deriveProactiveCollaboration({ ...policy, state, capacity });
      assert.deepEqual(disposition, { reason: "slots_in_use" });
      const parent = runtime.decideNextCommands(state, { ...decision, proactiveCollaboration: disposition })[0];
      assert.equal(parent.kind, "request_model");
      assert.equal(parent.payload.proactiveSkipReason, "slots_in_use");
      assert.equal(runtime.latestRuntimeV2ProactiveSkipReason(state), undefined, "a fresh scheduled child clears obsolete skip text");
      if (capacity === 3) {
        const staleDecision = runtime.decideNextCommands(state, decision)[0];
        assert.equal(staleDecision.kind, "request_model", "a stale candidate cannot exceed occupied slots");
      }
    }
    assert.deepEqual(state.subagents.map(job => job.allowedPaths), [["scripts/Renderer.cs", "scripts/Mixer.cs"], ["scripts/Input.gd"], ["scripts/Storage.cs"]]);
    const restored = JSON.parse(JSON.stringify(runtime.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt })));
    assert.deepEqual(runtime.runtimeV2ProactiveSchedulesToRestore(runtime.normalizeRuntimeV2Checkpoint(restored, owner).aggregate).map(command =>
      state.subagents.find(job => job.proactiveKey === command.payload.proactiveKey).id), sourceJobIds);
    const reopened = { ...state, subagents: state.subagents.map(job => ({ ...job, status: "completed" })) };
    for (const taskKind of ["explore", "validate", "review"]) {
      const assigned = { ...reopened, subagents: reopened.subagents.map(job => ({ ...job, taskKind })) };
      const unassigned = deriveProactiveCollaboration({ ...policy, state: assigned, capacity: 3 });
      assert.deepEqual(unassigned.sourceTargets.filter(target => target.parentOnly).map(target => target.path).sort(),
        scopedFiles.map(file => `scripts/${file}`).sort(), "same-version primary files stay assigned across read-only task kinds");
      assert.equal(runtime.runtimeV2OptionalDelegationProposal({
        state: assigned, collaboration: unassigned, arguments: rendererScope,
      }).optionalDelegationRejected, "already_delegated");
    }
    assert.equal(runtime.runtimeV2OptionalDelegationProposal({
      state: reopened, collaboration: { reason: "no_independent_scope" }, toolCallId: "spawn-1",
      arguments: { ...rendererScope, required_paths: "scripts", allowed_paths: "", parent_paths: "other", evidence_refs: "" },
    }).optionalDelegationRejected, "already_delegated", "a wider path cannot reopen a completed review as fresh investigation");
  }
});

test("Unity compiler collaboration needs disjoint transitive assembly evidence and exact source versions", async () => {
  const runtime = loadTsWithMocks("src/lib/runtime-v2/index.ts", new Map());
  const { deriveProactiveCollaboration } = loadTsWithMocks("src/store/runtimeV2/proactiveSubagents.ts", new Map());
  const { ensureVersionedReadFileResultForModel } = loadTsWithMocks("src/lib/readFileWindow.ts", new Map());
  const { sha256Hex } = loadTsWithMocks("src/lib/sha256.ts", new Map());
  const owner = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submit", turnId: "compiler-turn" };
  const run = { sessionKey: owner.sessionKey, sessionEpoch: owner.sessionEpoch, turnId: owner.turnId, runId: "compiler-run", parentRunId: null, attemptId: "attempt" };
  const binding = { editorPid: 42, editorVersion: "6000.6.5f1" };
  const hash = text => `sha256-${sha256Hex(text)}`;
  const files = ["Movement", "Lighting", "Audio"].map((name, index) => ({
    name, path: `Assets/${name}/Logic.cs`, asmdef: `Assets/${name}/${name}.asmdef`, content: `class ${name} {}`, message: `The name 'Member${index}' does not exist.`,
  }));
  const policy = { preference: "preferred", requestMode: "parallel", workspace: owner.workspaceKey, capacity: 2, now: 100 };
  let state = null;
  const apply = draft => {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence, eventId: `compiler-${sequence}`, at: sequence + 1, ...draft });
  };
  const observe = (toolName, path, facts) => {
    const idempotencyKey = `${toolName}-${state.nextSequence}`;
    apply({ type: "command.scheduled", run, command: { idempotencyKey, run, phase: state.phase, kind: "execute_tool",
      payload: { toolName, arguments: { path } } } });
    apply({ type: "tool.completed", run, idempotencyKey, status: "succeeded", evidence: [], ...facts });
  };
  const settle = (command, data) => {
    apply({ type: "command.scheduled", run, command });
    apply({ type: "tool.completed", run, idempotencyKey: command.idempotencyKey, status: "succeeded", modelContent: JSON.stringify(data), evidence: [] });
  };
  const read = (path, content) => observe("read_file", path, { modelContent: ensureVersionedReadFileResultForModel(path, content, hash(content)),
    evidence: [{ id: `read:${path}`, target: path, version: hash(content), kind: "source" }] });
  const derive = () => deriveProactiveCollaboration({ ...policy, state });
  const skip = { reason: "no_independent_scope" };

  apply({ type: "turn.admitted", turn: owner, strategy: "execute", objective: "Repair the editor diagnostics.", constraints: [], acceptanceCriteria: [],
    completionRequirement: { kind: "workspace_change", editorDiagnostics: true } });
  apply({ type: "run.started", run, phase: "observing" });
  observe("unity_official_mcp_console", "Console", { editorConsole: {
    ...binding, instanceId: "editor-binding", complete: false, diagnostics: [], retainedDiagnostics: [],
    pipeline: { retainedWindowComplete: false, live: { ageMs: 10, sampledAt: 100, compiling: false, compilationFailed: true, errors: files.length, warnings: 0 } },
  } });
  const baseline = runtime.decideNextCommands(state, { checkUnityCompilation: true })[0];
  assert.equal(baseline.payload.runtimeOwnedUnityBaselineCompile, true);
  const compiler = { ...binding, kind: "csharp", status: "failed", projectRoot: ".", editor: "connected", targets: [], errorCount: files.length,
    diagnostics: files.map(({ path, message }) => ({ file: path, line: 2, column: 1, code: "CS0103", message })) };
  settle(baseline, compiler);
  const inspection = runtime.decideNextCommands(state, { checkUnityCompilation: true })[0];
  assert.equal(inspection.payload.runtimeOwnedUnityAssemblyDiagnosis, true);
  assert.deepEqual(inspection.payload.sourcePaths, files.map(file => file.path).sort());
  for (const { path, content } of files) read(path, content);
  assert.deepEqual(derive(), skip, "versioned reads alone do not prove assembly separation");

  const report = { complete: true, sources: files.map(({ name, path, asmdef, content }) => ({ path, sourceVersion: hash(content),
    assembly: { name, path: asmdef, version: hash(asmdef), predefined: false, references: [], dependencyClosure: [{ path: asmdef, version: hash(asmdef) }] } })) };
  const beforeReport = state;
  settle(inspection, report);
  const independentlyProved = state;
  const available = derive();
  assert.deepEqual([available.candidate, ...available.alternatives].map(branch => branch.primaryEvidence[0].path), [files[1].path, files[2].path]);
  assert.deepEqual(available.candidate.allowedPaths, [files[1].path, files[1].asmdef].sort());
  assert.ok(available.candidate.parentPaths.includes(files[0].path));
  const collaboration = () => ({ subagentPreference: "preferred", subagentRequestMode: "parallel",
    subagentCapacity: 2, proactiveCollaboration: derive() });
  const occupied = { ...state, subagents: [{
    id: "other", parentRunId: run.runId, status: "running", allowedPaths: [files[1].path],
  }] };
  const alternate = runtime.decideNextCommands(occupied, collaboration())[0];
  assert.equal(alternate.payload.automaticReviewKey, available.alternatives[0].scopeKey,
    "the first branch is occupied so the runtime selects the independent alternative");
  assert.equal(runtime.runtimeV2CanAdvertiseSubagentSpawn(runtime.runtimeV2CollaborationPayload(state, collaboration())), false);
  const versions = new Map(files.flatMap(file => [[file.path, hash(file.content)], [file.asmdef, hash(file.asmdef)]]));

  const started = [];
  const { createRuntimeV2SchedulerPort } = loadTsWithMocks("src/store/runtimeV2/executionSchedulerPort.ts", new Map([
    ["./executionAggregate", { aggregateForCurrentTurn: () => state }],
    ["./sessionSourceCarryover", { defaultReadWorkspaceFileVersion: async path => versions.get(path) }],
    ["../../lib/subagents", { resolveSubagentCapacityPolicy: () => ({ maxActiveRequests: policy.capacity, modelRequestMode: "parallel" }) }],
    ["./executionSubagentRunner", { startRuntimeV2Child(_ports, job) {
      assert.ok(state.subagents.some(entry => entry.id === job.id));
      started.push(job.id);
      return new Promise(() => {});
    } }],
  ]));
  const live = { messages: [], childRuns: new Map(), childTelemetry: new Map() };
  let child = 0;
  const scheduler = createRuntimeV2SchedulerPort({ live, get: () => ({ config: {} }),
    context: { runWorkspace: owner.workspaceKey, turnInputContextSignals: { subagentPreference: "preferred" } }, nextId: () => `compiler-child-${++child}`, now: () => 100, logStoreEvent() {} });
  const { signal } = new AbortController();
  for (const branch of [available.candidate, ...available.alternatives]) {
    const [command] = runtime.decideNextCommands(state, collaboration());
    assert.equal(command.kind, "schedule_subagents");
    assert.equal(command.payload.automaticReviewKey, branch.scopeKey);
    assert.equal(command.payload.toolCallId, undefined);
    assert.equal(command.payload.proactiveKey, branch.proactiveKey);
    assert.deepEqual(new Map(command.payload.reviewVersions.map(item => [item.path, item.version])),
      new Map([...branch.allowedPaths, ...branch.parentPaths].map(path => [path, versions.get(path)])));
    apply({ type: "command.scheduled", run, command });
    const events = await runtime.executeRuntimeV2SchedulerLifecycle({ command, scheduler, signal,
      getScheduledSubagents: () => state.subagents, commitPrepared: async draft => apply(draft) });
    events.forEach(apply);
  }
  assert.equal(started.length, 2);
  const [parentWhileChildrenRun] = runtime.decideNextCommands(state, collaboration());
  assert.equal(parentWhileChildrenRun.kind, "request_model");
  assert.equal(parentWhileChildrenRun.payload.activeSubagents.length, 2);

  assert.ok(state.subagents.every(job => job.accessMode === "read" && job.taskKind === "review"));
  const [first] = runtime.runtimeV2ProactiveSchedulesToRestore(state);
  const job = state.subagents[0];
  assert.equal(runtime.runtimeV2JobMatchesSchedule({ ...job, run: { ...job.run, attemptId: "different" } }, first), false);
  assert.equal(runtime.runtimeV2JobMatchesSchedule({ ...job, scopeKey: "another" }, first), false);
  assert.equal(runtime.runtimeV2JobMatchesSchedule({ ...job, accessMode: "write" }, first), false);
  const beforeRestore = state;
  state = independentlyProved;
  const changed = runtime.decideNextCommands(state, collaboration())[0];
  apply({ type: "command.scheduled", run, command: changed });
  await assert.rejects(scheduler.prepareSchedule({ command: {
    ...changed, payload: { ...changed.payload, reviewVersions: [] },
  } }), /review no longer has a current independent scope/);
  versions.set(files[1].asmdef, hash("changed"));
  const stale = await runtime.executeRuntimeV2SchedulerLifecycle({ command: changed, scheduler, signal,
    getScheduledSubagents: () => state.subagents, commitPrepared: async draft => apply(draft) });
  stale.forEach(apply);
  assert.equal(state.subagents.at(-1).status, "canceled", "an assembly dependency changed before launch");
  assert.equal(started.length, 2);
  assert.equal(runtime.decideNextCommands(state, { ...collaboration(), proactiveCollaboration: available })[0]
    .payload.automaticReviewKey, available.alternatives[0].scopeKey, "a rejected review does not loop");
  versions.set(files[1].asmdef, hash(files[1].asmdef));
  state = beforeRestore;

  const shared = { path: "Assets/Common/Common.asmdef", version: hash("common") };
  state = beforeReport;
  const connectedReport = { ...report, sources: report.sources.map((source, index) => index === 2 ? source :
    { ...source, assembly: { ...source.assembly, dependencyClosure: [...source.assembly.dependencyClosure, shared] } }) };
  settle(inspection, connectedReport);
  assert.deepEqual(derive().candidate.primaryEvidence.map(item => item.path), [files[2].path]);

  for (const incomplete of [
    { ...report, complete: false },
    { ...report, sources: report.sources.slice(0, 1) },
    { ...report, sources: report.sources.map((source, index) => index ? source : { ...source, sourceVersion: hash("stale") }) },
  ]) {
    state = beforeReport;
    settle(inspection, incomplete);
    assert.deepEqual(derive(), skip);
  }
  state = independentlyProved;
  read(files[2].path, `${files[2].content}\n// newer bytes`);
  assert.deepEqual(derive(), skip, "a new version without a current ownership proof keeps compiler faults together");
});

test("explicit optional delegation and planning accept bounded reads before parent file reads", async () => {
  const cache = new Map();
  const load = file => loadTsWithMocks(file, new Map(), cache);
  const runtime = load("src/lib/runtime-v2/index.ts");
  const { deriveProactiveCollaboration } = load("src/store/runtimeV2/proactiveSubagents.ts");
  const { planDelegationOffer } = load("src/store/runtimeV2/planDelegationOffer.ts");
  const owner = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submit", turnId: "turn" };
  const run = { sessionKey: owner.sessionKey, sessionEpoch: owner.sessionEpoch, turnId: owner.turnId, runId: "run", parentRunId: null, attemptId: "attempt" };
  for (const strategy of ["analyze", "execute", "plan"]) {
    let state = null;
    const apply = (draft) => {
      const sequence = state?.nextSequence ?? 0;
      state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
        sequence, eventId: `model-choice-${sequence}`, at: sequence + 1, ...draft });
    };
    apply({ type: "turn.admitted", turn: owner, strategy, subagentRequirement: "optional",
      objective: "Compare src/audio and src/input", constraints: [], acceptanceCriteria: [] });
    apply({ type: "run.started", run, phase: strategy === "plan" ? "planning" : "observing" });
    const facts = { state, preference: "allowed", capacity: 2, requestMode: "parallel", workspace: owner.workspaceKey, now: 20 };
    const decide = overrides => {
      const input = { ...facts, ...overrides };
      return { subagentPreference: input.preference, subagentCapacity: input.capacity, subagentRequestMode: input.requestMode,
        proactiveCollaboration: deriveProactiveCollaboration(input) };
    };
    const preferred = runtime.decideNextCommands(state, decide({ preference: "preferred" }))[0];
    assert.equal(preferred.kind, "request_model", "without a scope there is no runtime assignment");
    assert.equal(runtime.runtimeV2CanAdvertiseSubagentSpawn(preferred.payload), true, strategy);
    const [request] = runtime.decideNextCommands(state, decide());
    assert.equal(request.kind, "request_model");
    assert.deepEqual(request.payload.delegationHints, []);
    assert.equal(runtime.runtimeV2CanAdvertiseSubagentSpawn(request.payload), true, strategy);
    assert.equal(request.payload.proactiveSkipReason, undefined);
    assert.equal(planDelegationOffer(state, run.runId, request.payload).spawnAllowed, true);
    for (const override of [
      { preference: "forbidden" }, { preference: "unspecified" }, { requestMode: "serialized" }, { capacity: 0 },
      { workspace: "" }, { workspace: "/different-workspace" },
      { lifecycleDeadlineAt: 100 }, { state: { ...state, planPurpose: "rules" } },
      ...["capabilityRestrictions", "approvalRequiredCapabilities"].map(key =>
        ({ state: { ...state, objective: { ...state.objective, [key]: ["workspace_read"] } } })),
    ]) {
      const payload = runtime.runtimeV2CollaborationPayload(override.state || state, decide(override));
      assert.equal(runtime.runtimeV2CanAdvertiseSubagentSpawn(payload), false);
    }
    const args = { objective: "Identify input owners with source citations", required_paths: "src/input" };
    apply({ type: "command.scheduled", run, command: request });
    apply({ type: "provider.responded", run, idempotencyKey: request.idempotencyKey,
      result: { visibleText: "", diagnostics: [], toolCalls: [{ id: "split", name: "spawn_subagent", arguments: args }] } });
    const propose = (changes = {}, snapshot = state, toolCallId = "split") => runtime.runtimeV2OptionalDelegationProposal({
      state: snapshot, collaboration: decide().proactiveCollaboration, toolCallId, arguments: { ...args, ...changes },
    });
    for (const invalid of [
      { required_paths: "." }, { required_paths: "*" }, { required_paths: "/fixture/src" }, { required_paths: "../outside" },
      { required_paths: Array.from({ length: 20 }, (_, i) => "src/" + "a".repeat(200) + i + ".ts").join(",") }, { allowed_paths: "src/audio" }, { parent_paths: "src/INPUT/file.ts" },
      { parent_paths: ".." }, { objective: "" }, { evidence_refs: "invented" },
      { access_mode: "write" }, { task_kind: "implement" },
    ]) assert.ok(propose(invalid).optionalDelegationRejected, JSON.stringify(invalid));
    const exact = Array.from({ length: 64 }, (_, i) => "src/" + i + ".ts");
    assert.equal(propose({ required_paths: exact.join(",") }).arguments?.allowed_paths, exact.join("\n"));
    assert.ok(propose({}, state, "other-request").optionalDelegationRejected);
    assert.equal(propose({ task_kind: "explore", success_criteria: "List entry points", parent_work: "Trace audio" }).proactiveKey,
      propose().proactiveKey, "optional details never widen the read grant");
    const list = { required_paths: '["src/hooks/useCsvParser.ts","src/types/order.ts"]' };
    const split = propose(list);
    assert.equal(split.arguments?.required_paths, "src/hooks/useCsvParser.ts\nsrc/types/order.ts");
    assert.equal(split.proactiveKey, propose({ required_paths: ["src/hooks/useCsvParser.ts", "src/types/order.ts"] }).proactiveKey);
    for (const value of ['["src",42]', ["src","../bad"], '["src,other"]', '[{"path":"bad"}]', '["src",""]', '["bad"']) {
      assert.ok(propose({ required_paths: value }).optionalDelegationRejected);
    }
    const [schedule] = runtime.decideNextCommands(state, decide());
    assert.equal(schedule.kind, "schedule_subagents");
    assert.ok(schedule.payload.proactiveKey);
    assert.equal(schedule.payload.toolCallId, "split");
    const { createRuntimeV2SchedulerPort } = loadTsWithMocks("src/store/runtimeV2/executionSchedulerPort.ts", new Map([
      ["./executionAggregate", { aggregateForCurrentTurn: () => state }],
      ["./executionSubagentRunner", { startRuntimeV2Child() { assert.fail("no dispatch during schedule preparation"); } }],
    ]));
    const scheduler = createRuntimeV2SchedulerPort({ live: {}, nextId: () => "child", now: () => 8, logStoreEvent() {} });
    apply({ type: "command.scheduled", run, command: schedule });
    const prepared = await scheduler.prepareSchedule({ command: schedule, run, signal: new AbortController().signal });
    apply(prepared);
    assert.equal(state.subagents[0].accessMode, "read");
    assert.deepEqual(state.subagents[0].allowedPaths, ["src/input"]);
    assert.equal(propose({ objective: "Renamed", task_key: "new-id", allowed_paths: "src/input,src/support" }).optionalDelegationRejected, "already_delegated");
    assert.equal(propose({ required_paths: "src/input/other" }).optionalDelegationRejected, "overlapping_scope");
    if (strategy === "execute") {
      const { ensureVersionedReadFileResultForModel } = load("src/lib/readFileWindow.ts");
      const { sha256Hex } = load("src/lib/sha256.ts");
      const target = "src/input";
      const job = state.subagents[0];
      const id = load("src/lib/runtime-v2/subagentEvidence.ts").runtimeV2ChildEvidenceId(job, 1);
      for (const phase of ["request_opened", "first_token", "closed"]) {
        apply({ type: "subagent.telemetry", run, telemetry: { jobId: job.id, phase, at: 20 + state.nextSequence } });
      }
      apply({ type: "subagent.completed", run, jobId: job.id, status: "completed", summary: "Reviewed.",
        evidence: [{ id, kind: "subagent", target, version: "sha256-" + sha256Hex("a tool response") }],
        report: { schemaVersion: "runtime-v2-subagent-report.v1", summary: "Reviewed.", unresolved: [],
          findings: [{ statement: "Input is read from a file.", evidenceIds: [id] }] } });
      function receipt(toolName, path, source, previousVersion) {
        const idempotencyKey = "operation-" + state.nextSequence;
        const version = "sha256-" + sha256Hex(source);
        const write = toolName === "write_file";
        apply({ type: "command.scheduled", run, command: { idempotencyKey, run, kind: "execute_tool", phase: state.phase,
          payload: { toolName, arguments: { path } } } });
        apply({ type: "tool.completed", run, idempotencyKey, status: "succeeded",
          ...(write ? { effectKind: "workspace_change" } : { modelContent: ensureVersionedReadFileResultForModel(path, source, version) }),
          evidence: [{ id: "e-" + idempotencyKey, kind: write ? "mutation" : "source", target: path, version, previousVersion }] });
        return version;
      }
      const source = () => deriveProactiveCollaboration({ ...facts, state }).sourceTargets?.find(item => item.path === target);
      receipt("read_file", "src/control", "control");
      const old = receipt("read_file", target, "first");
      assert.equal(source()?.parentOnly, true, "a tool digest is not proof of changed file bytes");
      receipt("write_file", target, "second", old);
      assert.equal(source(), undefined, "committed bytes alone provide no fresh source read");
      const latest = receipt("read_file", target, "second");
      assert.equal(source()?.version, latest);
      assert.equal(source()?.parentOnly, undefined, "a genuinely new version can be investigated again");
      apply({ type: "command.scheduled", run, command: { idempotencyKey: "shell-change", run, kind: "execute_tool",
        phase: state.phase, payload: { toolName: "run_command", arguments: { command: "mv src/input src/output" } } } });
      apply({ type: "tool.completed", run, idempotencyKey: "shell-change", status: "succeeded", evidence: [],
        presentation: { toolName: "run_command", target: "move" },
        observedWorkspaceVersions: [{ target, previousVersion: latest, version: "deleted" }] });
      assert.equal(source(), undefined, "superseded evidence is not offered for delegation");
    }
  }
});

test("preferred Direct Execute reviews the committed version automatically and preserves explicit optional writes", async () => {
  const runtime = loadTsWithMocks("src/lib/runtime-v2/index.ts", new Map());
  const { ensureVersionedReadFileResultForModel } = loadTsWithMocks("src/lib/readFileWindow.ts", new Map());
  const { sha256Hex } = loadTsWithMocks("src/lib/sha256.ts", new Map());
  const owner = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submit", turnId: "turn" };
  const run = { sessionKey: owner.sessionKey, sessionEpoch: owner.sessionEpoch, turnId: owner.turnId, runId: "run", parentRunId: null, attemptId: "attempt" };
  const decision = { subagentPreference: "preferred", subagentCapacity: 1, subagentRequestMode: "parallel" };
  const reviewed = "src/main.js";
  const remaining = "src/settings.js";
  const source = "export const saveReady = true;";
  const version = `sha256-${sha256Hex(source)}`;
  const beforeVersion = `sha256-${"a".repeat(64)}`;
  const signal = new AbortController().signal;
  let state = null;
  const apply = (draft) => {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence, eventId: `direct-review-${sequence}`, at: Date.now(), ...draft });
  };
  const persist = () => JSON.parse(JSON.stringify(runtime.createRuntimeV2Checkpoint({
    aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt,
  })));
  const restore = (checkpoint) => { state = runtime.normalizeRuntimeV2Checkpoint(checkpoint, owner).aggregate; };
  apply({ type: "turn.admitted", turn: owner, strategy: "execute", subagentRequirement: "optional", objective: "Repair save and settings independently",
    constraints: [], acceptanceCriteria: ["The changed modules pass the project test."] });
  apply({ type: "run.started", run, phase: "acting" });
  const record = { idempotencyKey: "record-contract", run, kind: "execute_tool", phase: "acting", payload: {
    toolName: "record_execution_contract", arguments: {},
  } };
  apply({ type: "command.scheduled", run, command: record });
  apply({ type: "tool.completed", run, idempotencyKey: record.idempotencyKey, status: "succeeded", evidence: [], executionContractReceipt: {
    schemaVersion: "runtime-v2-execution-contract-receipt.v2", revision: 1, contract: {
      summary: "Repair save and settings", rootCauses: [], revisionReason: null,
      changes: [
        { operation: "modify", targets: [reviewed], change: "Make save ready", expectedOutcome: "Exports a true saveReady flag" },
        { operation: "modify", targets: [remaining], change: "Remove redundant settings", expectedOutcome: "Exports final settings" },
      ],
      validations: [{ kind: "finite_command", command: "npm test", expectedOutcome: "All tests pass" }],
    },
  } });
  assert.equal(runtime.decideNextCommands(state, decision)[0].kind, "request_model", "a contract alone cannot manufacture a review");
  const withRoom = { ...decision, subagentPreference: "allowed", proactiveCollaboration: { reason: "no_independent_scope" } };
  const preferred = { ...withRoom, subagentPreference: "preferred" };
  const early = runtime.decideNextCommands(state, preferred)[0];
  assert.equal(early.kind, "schedule_subagents");
  assert.equal(early.payload.arguments.access_mode, "read", "an unread modify target does not authorize an automatic writer");
  assert.equal(early.payload.arguments.required_paths, remaining);
  assert.equal(runtime.runtimeV2CanAdvertiseSubagentSpawn(runtime.runtimeV2CollaborationPayload(state, preferred)), true);
  const [writeOffer] = runtime.decideNextCommands(state, withRoom);
  assert.equal(writeOffer.payload.modelImplementationAllowed, true, "a recorded contract enables an independent implementation");
  const held = runtime.runtimeV2CollaborationPayload(state, { ...withRoom, subagentCapacity: 0,
    subagentCapacityReason: "memory_pressure_warning" });
  assert.equal(held.subagentCapacityReason, "memory_pressure_warning");
  assert.ok(!held.modelImplementationAllowed);
  for (const key of ["capabilityRestrictions", "approvalRequiredCapabilities"]) {
    const restricted = { ...state, objective: { ...state.objective, [key]: ["workspace_write"] } };
    const payload = runtime.runtimeV2CollaborationPayload(restricted, withRoom);
    assert.equal(payload.modelDelegationAllowed, true);
    assert.ok(!payload.modelImplementationAllowed);
  }
  const beforeProposal = state;
  apply({ type: "command.scheduled", run, command: writeOffer });
  const args = { task_kind: "implement", access_mode: "write", implementation_operation: "modify",
    implementation_plan: "Set saveReady to true", required_paths: reviewed, objective: "Repair save",
    success_criteria: "saveReady is true", parent_work: "Fix settings", parent_paths: remaining };
  apply({ type: "provider.responded", run, idempotencyKey: writeOffer.idempotencyKey, result: {
    visibleText: "", diagnostics: [], toolCalls: [{ id: "implement-save", name: "spawn_subagent", arguments: args }],
  } });
  const proposal = (overrides, snapshot = state) => runtime.runtimeV2OptionalDelegationProposal({
    state: snapshot, collaboration: withRoom.proactiveCollaboration, toolCallId: "implement-save", arguments: { ...args, ...overrides },
  });
  assert.equal(proposal({}).arguments?.access_mode, "write");
  assert.equal(proposal({ success_criteria: undefined }).arguments?.success_criteria, "Exports a true saveReady flag");
  assert.equal(proposal({ success_criteria: undefined, implementation_operation: undefined }).optionalDelegationRejected,
    "missing_implementation_operation");
  assert.ok(proposal({ success_criteria: undefined, access_mode: undefined }).optionalDelegationRejected);
  assert.equal(proposal({}).proactiveKey, undefined, "accepted implementation must join even when the parent has a final");
  for (const bad of [
    { required_paths: "src" }, { required_paths: "other.js" }, { allowed_paths: "src" }, { parent_paths: reviewed },
    { implementation_operation: "delete" }, { implementation_plan: "" }, { parent_work: "" }, { task_kind: "review" },
    { required_paths: [reviewed, remaining], parent_paths: "" },
  ]) assert.ok(proposal(bad).optionalDelegationRejected, JSON.stringify(bad));
  assert.ok(proposal({}, beforeProposal).optionalDelegationRejected, "cannot invent a provider request");
  state = beforeProposal;
  const firstWrite = { idempotencyKey: "first-write", run, kind: "execute_tool", phase: "acting", payload: {
    toolName: "replace_in_file", arguments: { path: reviewed },
  } };
  apply({ type: "command.scheduled", run, command: firstWrite });
  apply({ type: "tool.completed", run, idempotencyKey: firstWrite.idempotencyKey, status: "succeeded", effectKind: "workspace_change",
    evidence: [{ id: "committed-save", kind: "mutation", target: reviewed, version, previousVersion: beforeVersion }] });

  const { deriveProactiveCollaboration } = loadTsWithMocks("src/store/runtimeV2/proactiveSubagents.ts", new Map());
  decision.proactiveCollaboration = deriveProactiveCollaboration({
    state, preference: "preferred", capacity: 1, requestMode: "parallel", workspace: owner.workspaceKey, now: Date.now(),
  });
  const [schedule] = runtime.decideNextCommands(state, decision);
  assert.equal(schedule.kind, "schedule_subagents", "the review requires no provider turn or proposal");
  assert.deepEqual(decision.proactiveCollaboration.candidate.primaryEvidence, [{ path: reviewed, id: "committed-save" }]);
  for (const policy of [{ subagentPreference: "forbidden" }, { subagentRequestMode: "serialized" }, { subagentCapacity: 0 }]) {
    assert.equal(runtime.decideNextCommands(state, { ...decision, ...policy })[0].kind, "request_model");
  }
  const restricted = { ...state, objective: { ...state.objective, capabilityRestrictions: ["workspace_read"] } };
  assert.equal(runtime.decideNextCommands(restricted, decision)[0].kind, "request_model");
  const pending = { ...state, pendingToolCalls: [{ name: "read_file", id: "parent-read", arguments: { path: remaining } }] };
  assert.equal(runtime.decideNextCommands(pending, decision)[0].payload.toolCallId, "parent-read");
  assert.equal(schedule.payload.scheduleOrigin, runtime.RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN);
  assert.equal(schedule.payload.toolCallId, undefined);
  const legacy = runtime.decideNextCommands(state, { ...decision, subagentPreference: "allowed" })[0];
  assert.equal(legacy.kind, "request_model");
  const saved = state;
  apply({ type: "command.scheduled", run, command: legacy });
  const argsForReview = { task_kind: "review", required_paths: reviewed, objective: "Inspect save readiness",
    evidence_refs: "committed-save", success_criteria: "Show evidence for save readiness", parent_work: "Continue changes in " + remaining };
  apply({ type: "provider.responded", run, idempotencyKey: legacy.idempotencyKey, result: { visibleText: "", diagnostics: [],
    toolCalls: [{ id: "opt-in", name: "spawn_subagent", arguments: argsForReview }] } });
  assert.equal(runtime.runtimeV2OptionalDelegationProposal({
    state, collaboration: decision.proactiveCollaboration, toolCallId: "opt-in",
    arguments: { ...argsForReview, evidence_refs: "" },
  }).optionalDelegationRejected, "source_evidence_mismatch");
  state = saved;
  assert.deepEqual(schedule.payload.directContractReview, {
    contractRevision: 1, target: reviewed, version, evidenceId: "committed-save", parentTarget: remaining,
  });

  const newLive = () => ({ messages: [], childRuns: new Map(), childTelemetry: new Map(), childAbortControllers: new Map(),
    childWriteScopes: new Map(), provenStructuredToolTransports: new Set() });
  const live = newLive();
  const trace = [];
  const started = [];
  let finishRequest;
  let startRequest;
  const firstRequest = new Promise(resolve => { startRequest = resolve; });
  const allowReply = new Promise(resolve => { finishRequest = resolve; });
  let currentVersion = version;
  let nextId = 0;
  let checkedChild;
  const { createRuntimeV2SchedulerPort } = loadTsWithMocks("src/store/runtimeV2/executionSchedulerPort.ts", new Map([
    ["./executionAggregate", { aggregateForCurrentTurn: () => state }],
    ["./sessionSourceCarryover", { defaultReadWorkspaceFileVersion: async path => path === reviewed ? currentVersion : null }],
    ["../../lib/subagents", { resolveSubagentCapacityPolicy: () => ({ maxActiveRequests: 1, modelRequestMode: "parallel" }) }],
    ["./executionSubagentRunner", {
      startRuntimeV2Child(ports, job, parentSignal) {
        assert.ok(state.subagents.some(entry => entry.id === job.id), "child identity is durable before provider dispatch");
        started.push(job.id);
        checkedChild = runChildFixture({ scheduledJob: job, schedulerLive: ports.live, parentSignal,
          readResult: ensureVersionedReadFileResultForModel(reviewed, source, version),
          async onFirstRequest() { startRequest(); await allowReply; },
        });
        return checkedChild.then(fixture => fixture.result);
      },
    }],
  ]));
  const schedulerFor = state => createRuntimeV2SchedulerPort({
    live: state, get: () => ({ config: {} }), now: Date.now, nextId: () => `reviewer-${++nextId}`,
    context: { runWorkspace: owner.workspaceKey, turnInputContextSignals: { subagentPreference: "preferred" } },
    logStoreEvent: (name, data) => trace.push({ name, data }),
  });
  const scheduler = schedulerFor(live);
  apply({ type: "command.scheduled", run, command: schedule });
  restore(persist());
  const prepared = await scheduler.prepareSchedule({ command: schedule, run, signal });
  assert.ok(prepared);
  apply(prepared);
  const beforeDispatch = persist();
  const driveScheduler = async (command, port = scheduler) => {
    const events = await runtime.executeRuntimeV2SchedulerLifecycle({ command, scheduler: port, signal,
      getScheduledSubagents: () => state.subagents, commitPrepared: async draft => apply(draft) });
    events.forEach(apply);
  };
  currentVersion = beforeVersion;
  await driveScheduler(schedule);
  assert.equal(state.subagents[0].status, "canceled");
  assert.deepEqual(started, [], "a changed file cannot open a child provider request");
  assert.equal(runtime.decideNextCommands(state, decision)[0].kind, "request_model");

  currentVersion = version;
  restore(beforeDispatch);
  await driveScheduler(schedule);
  const child = state.subagents[0];
  assert.equal(child.id, prepared.jobs[0].id, "cold dispatch uses the saved identity");
  assert.equal(nextId, 1);
  assert.deepEqual(child.allowedPaths, [reviewed]);
  assert.equal(child.accessMode, "read");
  const savedRunning = persist();
  assert.equal(runtime.runtimeV2ProactiveSchedulesToRestore(state)[0].idempotencyKey, schedule.idempotencyKey);
  await scheduler.execute({ command: schedule, run, signal, scheduledSubagents: state.subagents });
  assert.deepEqual(started, [child.id], "replay under the same live owner cannot dispatch a second request");
  assert.ok(savedRunning.events.some(event => event.type === "subagent.telemetry"));

  await Promise.race([firstRequest, checkedChild.then(fixture => {
    assert.fail(`child finished without reaching the provider: ${fixture.result.summary}`);
  })]);
  try {
    const [parent] = runtime.decideNextCommands(state, decision);
    assert.equal(parent.kind, "request_model");
    apply({ type: "command.scheduled", run, command: parent });
    apply({ type: "provider.responded", run, idempotencyKey: parent.idempotencyKey, result: { visibleText: "", diagnostics: [], toolCalls: [
      { id: "parent-write", name: "replace_in_file", arguments: { path: remaining } },
    ] } });
    const [parentWrite] = runtime.decideNextCommands(state, decision);
    apply({ type: "command.scheduled", run, command: parentWrite });
    assert.equal(live.childTelemetry.get(child.id).closedAt, null, "the child request remains in flight while the parent writes");
    await new Promise(resolve => setTimeout(resolve, 5));
    apply({ type: "tool.completed", run, idempotencyKey: parentWrite.idempotencyKey, status: "succeeded", effectKind: "workspace_change",
      evidence: [{ id: "committed-settings", kind: "mutation", target: remaining, version: `sha256-${"c".repeat(64)}`, previousVersion: beforeVersion }] });
  } finally {
    finishRequest();
  }
  const checked = await checkedChild;
  assert.equal(checked.modelProgressMarks, 2);
  assert.equal(checked.result.evidence[0].version, version);
  const [join] = runtime.decideNextCommands(state, { ...decision, settledProactiveJobIds: [child.id] });
  assert.equal(join.kind, "join_subagents");
  apply({ type: "command.scheduled", run, command: join });
  await driveScheduler(join);
  assert.equal(state.subagents[0].status, "completed");
  assert.ok(state.events.some(event => event.type === "subagent.handoff_delivered" && event.jobId === child.id));
  assert.ok(trace.some(entry => entry.name === "runtime_v2_subagent_batch_joined" && entry.data.parentEvidenceProgressOverlap));
  assert.equal(runtime.deriveRuntimeV2ReviewDispositionLedger(state).pendingBlockingCount, 0);
  apply({ type: "phase.changed", run, phase: "validating", reason: "Parent changes are committed." });
  assert.equal(runtime.decideNextCommands(state, decision)[0].kind, "execute_validation");

  restore(savedRunning);
  const resumedScheduler = schedulerFor(newLive());
  await runtime.restoreRuntimeV2ProactiveSchedules({ state, scheduler: resumedScheduler, signal, commit: async draft => apply(draft) });
  await checkedChild;
  assert.deepEqual(started, [child.id, child.id], "a cold restart reopens the same read-only identity");
  assert.equal(nextId, 1);
  currentVersion = beforeVersion;
  const [resumedJoin] = runtime.decideNextCommands(state, { ...decision, settledProactiveJobIds: [child.id] });
  apply({ type: "command.scheduled", run, command: resumedJoin });
  await driveScheduler(resumedJoin, resumedScheduler);
  assert.equal(state.subagents[0].status, "canceled");
  assert.ok(!state.events.some(event => event.type === "subagent.handoff_delivered"));
});

test("restore cancels an old automatic queued job without opening a provider request", async () => {
  const runtime = loadTsWithMocks("src/lib/runtime-v2/index.ts", new Map());
  const owner = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submit", turnId: "turn" };
  const run = { sessionKey: owner.sessionKey, sessionEpoch: owner.sessionEpoch, turnId: owner.turnId, runId: "run", parentRunId: null, attemptId: "attempt" };
  let state = null;
  const apply = (draft) => {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence, eventId: `retired-event-${sequence}`, at: sequence + 1, ...draft });
  };
  apply({ type: "turn.admitted", turn: owner, strategy: "execute", objective: "Repair Console errors", constraints: [], acceptanceCriteria: [] });
  apply({ type: "run.started", run, phase: "observing" });
  const proactiveKey = "a".repeat(64);
  const command = { idempotencyKey: "old-schedule", run, kind: "schedule_subagents", phase: "observing", payload: { proactiveKey } };
  apply({ type: "command.scheduled", run, command });
  const { jobs } = runtime.scheduleRuntimeV2Subagents({ parentRun: run, maxActiveJobs: 1, requestedAt: 2, nextId: () => "old-job",
    candidates: [{ scopeKey: "proactive:explore:old-scope", proactiveKey, taskKind: "explore", accessMode: "read",
      objective: "Confirm known package versions", allowedPaths: ["Packages/manifest.json"] }] });
  apply({ type: "subagents.scheduled", run, maxActiveSubagents: 1, jobs });
  apply({ type: "command.completed", run, idempotencyKey: command.idempotencyKey, status: "succeeded" });
  const { createRuntimeV2SchedulerPort } = loadTsWithMocks("src/store/runtimeV2/executionSchedulerPort.ts", new Map([
    ["./executionSubagentRunner", { startRuntimeV2Child() { assert.fail("legacy automatic job must not start"); } }],
  ]));
  const live = { messages: [], childRuns: new Map(), childAbortControllers: new Map() };
  const scheduler = createRuntimeV2SchedulerPort({ live, now: () => 7, logStoreEvent() {} });
  await runtime.restoreRuntimeV2ProactiveSchedules({ state, scheduler, signal: new AbortController().signal, commit: async draft => apply(draft) });
  assert.equal(state.subagents[0].status, "canceled");
  assert.equal(state.events.filter(event => event.type === "subagent.telemetry").length, 0);
  assert.equal(runtime.deriveRuntimeV2SubagentConcurrency(state.subagents).peakInFlight, 0);
  assert.equal(runtime.runtimeV2ProactiveSchedulesToRestore(state).length, 0);
});

test("resolveSubagentCapacityPolicy scales up to 7 subagents on high memory and responds to configSlice override clearing", async () => {
  const lanes = loadTsWithMocks(
    path.join(workspaceRoot, "src/lib/modelLaneCoordinator.ts"),
    new Map(),
  );
  const subagents = loadTsWithMocks(
    path.join(workspaceRoot, "src/lib/subagents.ts"),
    new Map([
      ["./modelLaneCoordinator", lanes],
    ]),
  );
  const configSlice = loadTsWithMocks(
    path.join(workspaceRoot, "src/store/slices/configSlice.ts"),
    new Map(),
  );
  const gib = 1024 ** 3;
  lanes.resetModelLaneCoordinatorForTests();
  lanes.setModelLaneStaggerMsForTests(0);
  lanes.primeModelLaneMemorySnapshot({
    total_gb: 64,
    available_gb: 21,
    total_bytes: 64 * gib,
    available_bytes: 21 * gib,
  });
  lanes.setModelLaneMemoryReaderForTests(async () => ({
    total_gb: 64,
    available_gb: 21,
    total_bytes: 64 * gib,
    available_bytes: 21 * gib,
  }));
  const config = {
    activeProfile: "local",
    local: configSlice.normalizeLocalConfig({
      provider: "OMLX",
      endpoint: "http://127.0.0.1:8000/v1",
      model: "qwen3-coder",
      contextLimit: 131_072,
    }),
    cloud: {},
    cloudServers: [],
    activeCloudServerId: "",
  };

  const initialPolicy = subagents.resolveSubagentCapacityPolicy(config);
  assert.equal(initialPolicy.maxTotalRequests, 2);
  assert.equal(initialPolicy.maxActiveRequests, 1);
  assert.equal(initialPolicy.capacitySource, "probing");

  const parent = await lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    agentKind: "parent",
  });
  parent.markFirstToken();
  const child = await lanes.acquireModelLane({
    config,
    contextLimit: 131_072,
    agentKind: "subagent",
    subagentId: "budget-probe",
  });
  child.markFirstToken();

  const confirmedPolicy = subagents.resolveSubagentCapacityPolicy(config);
  assert.equal(confirmedPolicy.maxTotalRequests, 7);
  assert.equal(confirmedPolicy.maxActiveRequests, 6);
  assert.equal(confirmedPolicy.capacitySource, "observed");
  assert.equal(confirmedPolicy.modelRequestMode, "parallel");

  const configuredConfig = {
    ...config,
    local: configSlice.normalizeLocalConfig(
      { ...config.local, maxActiveRequests: 1 },
      config.local,
    ),
  };
  assert.equal("maxActiveRequests" in configuredConfig.local, false);
  const configuredPolicy = subagents.resolveSubagentCapacityPolicy(configuredConfig);
  assert.equal(configuredPolicy.maxTotalRequests, 7);
  assert.equal(configuredPolicy.maxActiveRequests, 6);
  assert.equal(configuredPolicy.capacitySource, "observed");
  assert.equal(configuredPolicy.modelRequestMode, "parallel");

  const clearedConfig = {
    ...configuredConfig,
    local: configSlice.normalizeLocalConfig(
      { ...configuredConfig.local, maxActiveRequests: undefined },
      { ...configuredConfig.local, maxActiveRequests: 1 },
    ),
  };
  assert.equal("maxActiveRequests" in clearedConfig.local, false);
  const revertedPolicy = subagents.resolveSubagentCapacityPolicy(clearedConfig);
  assert.equal(revertedPolicy.maxTotalRequests, 7);
  assert.equal(revertedPolicy.maxActiveRequests, 6);
  assert.equal(revertedPolicy.capacitySource, "observed");

  child.release();
  parent.release();
  lanes.resetModelLaneCoordinatorForTests();
});

test("reviewers receive same-line citation guidance after reads and on the single correction", async () => {
  const review = await runChildFixture({ taskKind: "review", finalKind: "uncited" });
  assert.equal(review.result.status, "degraded");
  assert.equal(review.requestedMessages.length, 3);
  for (const messages of review.requestedMessages.slice(1)) {
    const prompt = messages.filter(message => message.role === "system").at(-1).content;
    assert.match(prompt, /\[ADVISORY\] full\/relative\/path:line/);
    assert.match(prompt, /every line.*exact evidence ID/);
  }
  const explore = await runChildFixture();
  assert.doesNotMatch(JSON.stringify(explore.requestedMessages), /full\/relative\/path:line/);
});

for (const taskKind of ["review", "explore"]) test(`a read-only ${taskKind} child discards truncated prose and rebuilds once from the receipts`, async () => {
  const text = "[ADVISORY] src/main.js:4 Discard this partial finding";
  const limit = { ...reasoningLimit, content: text, semanticContent: text, actionableContent: text };
  const review = await runChildFixture({ taskKind, overrideStep: round => round === 2 ? limit : undefined });
  assert.equal(review.result.status, "completed");
  assert.equal(review.executedTools, 1);
  assert.deepEqual(review.settingsHistory.map(item => item.reasoningRequest), ["auto", "auto", "off"]);
  assert.doesNotMatch(JSON.stringify([review.requestedMessages, review.logs, review.result]), /Discard this partial|private unfinished analysis/);
  const truncation = review.logs.find(e => e.eventName === "runtime_v2_subagent_output_truncated");
  assert.equal(truncation.data.reasoningOnly, false);
  assert.equal(truncation.data.reviewTextTruncated, true);
  assert.deepEqual(review.result.report.findings[0].evidenceIds, [review.result.evidence[0].id]);
  for (const overrides of [
    { streamDiagnostics: { firstToolElapsedMs: 0 } },
    { toolCalls: [{ id: "partial", name: "read_file", arguments: '{"path":' }] },
    { actionableContent: text + "<tool_call>" },
    { clientStopReason: "action_char_limit" },
    { protocolViolation: "invalid_tool_call" },
  ]) {
    const blocked = await runChildFixture({ taskKind, overrideStep: round => round === 2 ? { ...limit, ...overrides } : undefined });
    assert.equal(blocked.result.status, "degraded");
    assert.equal(blocked.requestedMessages.length, 2);
    assert.equal(blocked.executedTools, 1);
  }
});

test("cross-stage subagent re-dispatch allows write retry and post-mutation reads while blocking active overlap and repeated failures", () => {
  const runtime = loadTsWithMocks("src/lib/runtime-v2/index.ts", new Map());
  const { sha256Hex } = loadTsWithMocks("src/lib/sha256.ts", new Map());
  const owner = { workspaceKey: "/fixture", sessionKey: "session", sessionEpoch: "epoch", clientSubmissionId: "submit", turnId: "redispatch-turn" };
  const run = { sessionKey: owner.sessionKey, sessionEpoch: owner.sessionEpoch, turnId: owner.turnId, runId: "redispatch-run", parentRunId: null, attemptId: "attempt" };
  const target = "src/llm_refine.rs";
  const other = "src/other.rs";
  const v1 = `sha256-${sha256Hex("v1")}`;
  const v2 = `sha256-${sha256Hex("v2")}`;
  let state = null;
  const apply = (draft) => {
    const sequence = state?.nextSequence ?? 0;
    state = runtime.transition(state, { schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence, eventId: `rd-${sequence}`, at: sequence + 1, ...draft });
  };
  apply({ type: "turn.admitted", turn: owner, strategy: "execute", objective: "Repair llm_refine.rs", constraints: [], acceptanceCriteria: ["Done"] });
  apply({ type: "run.started", run, phase: "acting" });
  const contractCmd = { idempotencyKey: "contract", run, kind: "execute_tool", phase: "acting", payload: { toolName: "record_execution_contract", arguments: {} } };
  apply({ type: "command.scheduled", run, command: contractCmd });
  apply({ type: "tool.completed", run, idempotencyKey: "contract", status: "succeeded", evidence: [], executionContractReceipt: {
    schemaVersion: "runtime-v2-execution-contract-receipt.v2", revision: 1, contract: {
      summary: "Repair files", rootCauses: [], revisionReason: null,
      changes: [
        { operation: "modify", targets: [target], change: "Fix refine", expectedOutcome: "Refine works" },
        { operation: "modify", targets: [other], change: "Fix other", expectedOutcome: "Other works" },
      ],
      validations: [],
    },
  } });
  const spawnReq = (key, payload) => {
    const cmd = { idempotencyKey: key, run, kind: "request_model", phase: "acting", payload: {
      mode: "execute", collaborationAllowed: true, modelDelegationAllowed: true, modelImplementationAllowed: true,
      collaborationPreferred: true, collaborationRequiresProposal: true, ...payload,
    } };
    apply({ type: "command.scheduled", run, command: cmd });
    return cmd;
  };
  const writeArgs = {
    access_mode: "write", task_kind: "implement", implementation_operation: "modify",
    required_paths: target, allowed_paths: target, implementation_plan: "Update refine logic",
    objective: "Fix refine", parent_work: `Update ${other}`, success_criteria: "Refine works",
  };
  const r1 = spawnReq("req-1", {});
  apply({ type: "provider.responded", run, idempotencyKey: r1.idempotencyKey, result: { visibleText: "", diagnostics: [], toolCalls: [{ id: "w1", name: "spawn_subagent", arguments: writeArgs }] } });
  const collab = { sourceTargets: [{ path: target, id: "e1", version: v1 }, { path: other, id: "e2", version: v1 }] };
  const p1 = runtime.runtimeV2OptionalDelegationProposal({ state, collaboration: collab, toolCallId: "w1", arguments: writeArgs });
  assert.equal(p1.optionalImplementation, true);
  const wJob1 = runtime.scheduleRuntimeV2Subagents({
    parentRun: run, maxActiveJobs: 2, requestedAt: 10, nextId: () => "write-job-1",
    candidates: [{ scopeKey: p1.arguments.task_key, taskKind: "implement", accessMode: "write",
      implementationOperation: "modify", implementationPlan: writeArgs.implementation_plan,
      objective: writeArgs.objective, successCriteria: writeArgs.success_criteria, allowedPaths: [target] }],
  }).jobs[0];
  assert.ok(wJob1);
  apply({ type: "subagents.scheduled", run, maxActiveSubagents: 2, jobs: [wJob1] });

  // Active write job still blocks overlapping write and read.
  const rActive = spawnReq("req-active", {});
  apply({ type: "provider.responded", run, idempotencyKey: rActive.idempotencyKey, result: { visibleText: "", diagnostics: [], toolCalls: [
    { id: "w-overlap", name: "spawn_subagent", arguments: writeArgs },
    { id: "r-overlap", name: "spawn_subagent", arguments: { required_paths: target, objective: "Read target" } },
  ] } });
  assert.equal(runtime.runtimeV2OptionalDelegationProposal({ state, collaboration: collab, toolCallId: "w-overlap", arguments: writeArgs }).optionalDelegationRejected, "invalid_implementation_scope");
  assert.equal(runtime.runtimeV2OptionalDelegationProposal({ state, collaboration: collab, toolCallId: "r-overlap", arguments: { required_paths: target, objective: "Read target" } }).optionalDelegationRejected, "overlapping_scope");

  const completeJob = (job, status, summary, extra = {}) => {
    for (const phase of ["request_opened", "first_token", "closed"]) {
      apply({ type: "subagent.telemetry", run, telemetry: { jobId: job.id, phase, at: 20 + state.nextSequence } });
    }
    apply({ type: "subagent.completed", run, jobId: job.id, status, summary, evidence: [], ...extra });
  };

  // First write child fails with output_truncated -> retry 2 succeeds with a fresh task_key!
  completeJob(wJob1, "failed", "output_truncated");
  const r2 = spawnReq("req-2", {});
  apply({ type: "provider.responded", run, idempotencyKey: r2.idempotencyKey, result: { visibleText: "", diagnostics: [], toolCalls: [{ id: "w2", name: "spawn_subagent", arguments: writeArgs }] } });
  const p2 = runtime.runtimeV2OptionalDelegationProposal({ state, collaboration: collab, toolCallId: "w2", arguments: writeArgs });
  assert.equal(p2.optionalImplementation, true);
  assert.notEqual(p2.arguments.task_key, p1.arguments.task_key);
  const wJob2 = runtime.scheduleRuntimeV2Subagents({
    parentRun: run, maxActiveJobs: 2, requestedAt: 20, nextId: () => "write-job-2", existingJobs: state.subagents,
    candidates: [{ scopeKey: p2.arguments.task_key, taskKind: "implement", accessMode: "write",
      implementationOperation: "modify", implementationPlan: writeArgs.implementation_plan,
      objective: writeArgs.objective, successCriteria: writeArgs.success_criteria, allowedPaths: [target] }],
  }).jobs[0];
  assert.ok(wJob2, "single retry of failed write job must be admitted");
  apply({ type: "subagents.scheduled", run, maxActiveSubagents: 2, jobs: [wJob2] });

  // Second write child also fails -> 3rd attempt without new mutation is blocked!
  completeJob(wJob2, "failed", "output_truncated");
  const r3 = spawnReq("req-3", {});
  apply({ type: "provider.responded", run, idempotencyKey: r3.idempotencyKey, result: { visibleText: "", diagnostics: [], toolCalls: [{ id: "w3", name: "spawn_subagent", arguments: writeArgs }] } });
  const p3 = runtime.runtimeV2OptionalDelegationProposal({ state, collaboration: collab, toolCallId: "w3", arguments: writeArgs });
  assert.equal(p3.optionalDelegationRejected, "already_delegated");
  const blocked3 = runtime.scheduleRuntimeV2Subagents({
    parentRun: run, maxActiveJobs: 2, requestedAt: 30, nextId: () => "write-job-3", existingJobs: state.subagents,
    candidates: [{ scopeKey: "manual-attempt-3", taskKind: "implement", accessMode: "write",
      implementationOperation: "modify", implementationPlan: writeArgs.implementation_plan,
      objective: writeArgs.objective, successCriteria: writeArgs.success_criteria, allowedPaths: [target] }],
  });
  assert.deepEqual(blocked3.jobs, []);
  assert.deepEqual(blocked3.rejectedScopeKeys, ["manual-attempt-3"]);

  // Closed write jobs do NOT block a subsequent read/review child on the same path.
  const rRead1 = spawnReq("req-read-1", {});
  apply({ type: "provider.responded", run, idempotencyKey: rRead1.idempotencyKey, result: { visibleText: "", diagnostics: [], toolCalls: [{ id: "rd1", name: "spawn_subagent", arguments: { required_paths: target, objective: "Inspect refine" } }] } });
  const readP1 = runtime.runtimeV2OptionalDelegationProposal({ state, collaboration: { reason: "no_independent_scope" }, toolCallId: "rd1", arguments: { required_paths: target, objective: "Inspect refine" } });
  assert.ok(readP1.arguments?.task_key, "closed write jobs must not blacklist read subagents");
  const rJob1 = runtime.scheduleRuntimeV2Subagents({
    parentRun: run, maxActiveJobs: 2, requestedAt: 40, nextId: () => "read-job-1", existingJobs: state.subagents,
    candidates: [{ scopeKey: readP1.arguments.task_key, taskKind: "explore", accessMode: "read", objective: "Inspect refine", allowedPaths: [target] }],
  }).jobs[0];
  apply({ type: "subagents.scheduled", run, maxActiveSubagents: 2, jobs: [rJob1] });
  const rdEvidenceId = loadTsWithMocks("src/lib/runtime-v2/subagentEvidence.ts", new Map()).runtimeV2ChildEvidenceId(rJob1, 1);
  completeJob(rJob1, "completed", "Done reading", {
    evidence: [{ id: rdEvidenceId, kind: "subagent", target, version: v1 }],
    report: { schemaVersion: "runtime-v2-subagent-report.v1", summary: "Done reading", unresolved: [],
      findings: [{ statement: "Refine needs a fix.", evidenceIds: [rdEvidenceId] }] },
  });

  // Without mutation, repeating read is rejected.
  const rReadBlocked = spawnReq("req-read-blocked", {});
  apply({ type: "provider.responded", run, idempotencyKey: rReadBlocked.idempotencyKey, result: { visibleText: "", diagnostics: [], toolCalls: [{ id: "rd-dup", name: "spawn_subagent", arguments: { required_paths: target, objective: "Re-read unchanged" } }] } });
  assert.equal(runtime.runtimeV2OptionalDelegationProposal({ state, collaboration: { reason: "no_independent_scope" }, toolCallId: "rd-dup", arguments: { required_paths: target, objective: "Re-read unchanged" } }).optionalDelegationRejected, "already_delegated");

  // After a confirmed workspace mutation on target, read can be re-dispatched with a fresh scopeKey!
  const writeTool = { idempotencyKey: "mut-1", run, kind: "execute_tool", phase: "acting", payload: { toolName: "replace_in_file", arguments: { path: target } } };
  apply({ type: "command.scheduled", run, command: writeTool });
  apply({ type: "tool.completed", run, idempotencyKey: "mut-1", status: "succeeded", effectKind: "workspace_change",
    evidence: [{ id: "m1", kind: "mutation", target, version: v2, previousVersion: v1 }] });
  const rRead2 = spawnReq("req-read-2", {});
  apply({ type: "provider.responded", run, idempotencyKey: rRead2.idempotencyKey, result: { visibleText: "", diagnostics: [], toolCalls: [{ id: "rd2", name: "spawn_subagent", arguments: { required_paths: target, objective: "Review post-edit refine" } }] } });
  const readP2 = runtime.runtimeV2OptionalDelegationProposal({ state, collaboration: { reason: "no_independent_scope" }, toolCallId: "rd2", arguments: { required_paths: target, objective: "Review post-edit refine" } });
  assert.ok(readP2.arguments?.task_key, "post-mutation read must be allowed");
  assert.notEqual(readP2.arguments.task_key, readP1.arguments.task_key);

  // When a validation check fails after commit, optionalImplementationTargets re-offers committed targets for repair.
  apply({ type: "phase.changed", run, phase: "validating", reason: "Validate edits" });
  const valCmd = { idempotencyKey: "val-1", run, kind: "execute_validation", phase: "validating", payload: { toolName: "run_command", arguments: { command: "cargo test" } } };
  apply({ type: "command.scheduled", run, command: valCmd });
  apply({ type: "validation.completed", run, idempotencyKey: "val-1", passed: false, failureKind: "assertion_failed",
    presentation: { toolName: "run_command", target: "cargo test", message: "test failed" }, evidence: [] });
  const repairTargets = runtime.optionalImplementationTargets(state);
  assert.equal(repairTargets.some(item => item.target === target && item.operation === "modify"), true);
});

test("local subagents enable reasoningOnlyTimeoutMs=90000 and recover elided timeout while cloud subagents stay unbounded", async () => {
  const captured = [];
  let profile = "local";
  let nextWire = { content: "", semanticContent: "", actionableContent: "", reasoningContent: "", finishReason: null, clientStopReason: "reasoning_only_timeout", toolCalls: [] };
  const subagentProvider = loadTsWithMocks(
    path.join(workspaceRoot, "src/store/runtimeV2/executionSubagentProvider.ts"),
    new Map([
      ["../../lib/providerLaneSettings", {
        deriveStreamSettings: () => ({}),
        deriveBudgetedStreamSettings: (_config, budget) => profile === "local"
          ? { provider: "OMLX", baseUrl: "http://127.0.0.1:8000/v1", model: "qwen4", reasoningRequest: "auto", preserveAssistantReasoning: true, contextLimit: budget?.contextLimit }
          : { provider: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-5", reasoningRequest: "auto", preserveAssistantReasoning: true, contextLimit: budget?.contextLimit },
        deriveProviderAdapterCapabilities: () => ({ reasoningToggle: true }),
      }],
      ["../../lib/modelLaneCoordinator", {
        ModelLaneResourceInterruption,
        acquireModelLane: async () => ({ markFirstToken() {}, release() {}, reportFailure() { return false; }, setPressureHandler() {} }),
        getModelLaneActiveRequestCount: () => 1,
      }],
      ["../../lib/streaming", {
        isLocalProfile,
        isStreamOutputLimited,
        streamChatCompletion: async (_m, settings, _cb, _sig, _t, _max, opts) => {
          captured.push({ settings, opts });
          return nextWire;
        },
      }],
      ["./executionSubagentPolicy", {
        normalizeRuntimeV2ChildToolCalls: (calls) => calls,
        runtimeV2ChildOutputTokenLimit: () => 20_480,
      }],
    ]),
  );
  const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "c", parentRunId: "p", attemptId: "a" };
  const ports = {
    get: () => ({ config: { activeProfile: profile } }),
    context: { turnId: "t", runWorkspace: "/fixture", phaseLanguage: "en", runtimeContextBudget: null },
    live: { childTelemetry: new Map(), provenStructuredToolTransports: new Set(), authorization: null },
    now: () => 1000,
    nextId: (prefix) => `${prefix}-1`,
    logStoreEvent: () => {},
  };
  const job = { id: "c1", run, parentRunId: "p", scopeKey: "src/a.ts", taskKind: "explore", accessMode: "read", objective: "Inspect", allowedPaths: ["src/a.ts"], status: "running" };
  const first = await subagentProvider.requestRuntimeV2ChildStep({
    job, ports, messages: [{ role: "user", content: "Inspect" }], tools: [], responseMode: "action_or_final",
    signal: new AbortController().signal, deadlineAt: Date.now() + 180_000, recoveryOccurrence: 0,
  });
  assert.equal(captured[0].opts.reasoningOnlyTimeoutMs, 90_000);
  assert.ok(first.retryWithoutReasoning, "elided reasoning_only_timeout must trigger retryWithoutReasoning");

  nextWire = { content: "done", semanticContent: "done", actionableContent: "done", finishReason: "stop", toolCalls: [] };
  await subagentProvider.requestRuntimeV2ChildStep({
    job, ports, messages: [{ role: "user", content: "Inspect" }], tools: [], responseMode: "action_or_final",
    signal: new AbortController().signal, deadlineAt: Date.now() + 30_000, recoveryOccurrence: 0,
    retryWithoutReasoning: first.retryWithoutReasoning,
  });
  assert.equal(captured[1].opts.reasoningOnlyTimeoutMs, undefined);

  profile = "cloud";
  await subagentProvider.requestRuntimeV2ChildStep({
    job, ports, messages: [{ role: "user", content: "Inspect" }], tools: [], responseMode: "action_or_final",
    signal: new AbortController().signal, deadlineAt: Date.now() + 30_000, recoveryOccurrence: 0,
  });
  assert.equal(captured[2].opts.reasoningOnlyTimeoutMs, undefined);
});
