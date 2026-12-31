import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const workspaceRoot = process.cwd();
const cache = new Map();

function loadTs(sourcePath) {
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
    if (specifier.startsWith(".")) {
      const base = path.resolve(path.dirname(normalized), specifier);
      for (const candidate of [
        base,
        `${base}.ts`,
        path.join(base, "index.ts"),
      ]) {
        if (fs.existsSync(candidate) && candidate.endsWith(".ts")) {
          return loadTs(candidate);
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

const runtime = loadTs(
  path.join(workspaceRoot, "src/lib/runtime/index.ts"),
);

const baseTurn = {
  workspaceKey: "/fixture",
  sessionKey: "session-a",
  sessionEpoch: "epoch-a",
  clientSubmissionId: "submission-a",
  turnId: "turn-a",
};

const baseRun = {
  sessionKey: "session-a",
  sessionEpoch: "epoch-a",
  turnId: "turn-a",
  runId: "run-a",
  parentRunId: null,
  attemptId: "attempt-a",
};

test("display sanitization cannot turn an unexecuted XML action into a final answer", () => {
  const { sanitizeAssistantDisplayContent } = loadTs(path.join(workspaceRoot, "src/lib/sanitize.ts"));
  for (const tag of ["tool_call", "function_call"]) {
    const content = `Let me fetch the source.\n<${tag}>{"name":"web_fetch","arguments":{"url":"https://example.com"}}</${tag}>`;
    const normalized = runtime.normalizeProviderResponseV1({ content, visibleText: sanitizeAssistantDisplayContent(content) });
    assert.equal(normalized.toolCalls[0]?.name, "web_fetch");
  }
  for (const content of [
    'Let me fetch it.\n<tool_call>{"name":"web_fetch",',
    'Let me fetch it.\n<tool_use><tool>web_fetch</tool></tool_use>',
    'Let me fetch it.\n<runtime-v2-tools>{',
  ]) {
    const normalized = runtime.normalizeProviderResponseV1({ content, visibleText: sanitizeAssistantDisplayContent(content) });
    assert.ok(normalized.diagnostics.some((item) => item.retryable), content);
  }
  assert.equal(runtime.normalizeProviderResponseV1({ content: 'Example:\n```xml\n<tool_call>{"name":"web_fetch","arguments":{}}</tool_call>\n```' }).toolCalls.length, 0);
});

test("invalid native calls cannot silently leave a successful prose response", () => {
  const result = runtime.normalizeProviderResponseV1({ visibleText: "I will read the file.", toolCalls: [{ id: "broken", function: { name: "read_file", arguments: '{"path":' } }] });
  assert.ok(result.diagnostics.some((item) => item.retryable));
});

test("ordinary JSON answers are not tool attempts and partial explicit batches stay unexecuted", () => {
  for (const content of ['{"name":"Alice","age":30}', '{"ok":true}', '```json\n{"count":2}\n```']) {
    const result = runtime.normalizeProviderResponseV1({ content });
    assert.deepEqual(result.diagnostics, []);
    assert.equal(result.visibleText, content);
  }
  const result = runtime.normalizeProviderResponseV1({ content: '<runtime-v2-tools>{"toolCalls":[{"name":"web_fetch","arguments":{"url":"https://example.com"}},{"name":"web_fetch","arguments":"broken"}]}</runtime-v2-tools>' });
  assert.deepEqual(result.toolCalls, []);
  assert.ok(result.diagnostics.some((item) => item.retryable));
});

test("completion only accepts the latest settled report from the current Run", () => {
  let state = aggregateWithValidation("npm test");
  state = providerResult(state, { visibleText: "The change and its test are complete.", toolCalls: [], diagnostics: [] });
  assert.equal(runtime.latestRuntimeV2ProviderConclusionText(state), "The change and its test are complete.");
  state = providerResult(state, { visibleText: "", toolCalls: [], diagnostics: [{ code: "output_truncated", message: "cut off", retryable: true }] });
  assert.equal(runtime.latestRuntimeV2ProviderConclusionText(state), "", "a newer failed report invalidates the old report");
});

test("provider normalization accepts tool_call blocks with markdown code fences inside", () => {
  const normalized = runtime.normalizeProviderResponseV1({
    content: [
      "<tool_call>",
      "```json",
      '{"name": "web_fetch", "arguments": {"url": "https://example.com"}}',
      "```",
      "</tool_call>",
    ].join("\n"),
  });
  assert.equal(normalized.toolCalls.length, 1);
  assert.equal(normalized.toolCalls[0].name, "web_fetch");
  assert.deepEqual(normalized.toolCalls[0].arguments, { url: "https://example.com" });
  assert.deepEqual(normalized.diagnostics, []);
});

test("provider answer accepts visibleText in conclude mode by stripping residue tool markup", () => {
  let state = aggregateWithValidation("npm test");
  const command = runtime.decideNextCommands(state)[0];
  state = schedule(state, command);
  const residueEvent = event(state, "provider.responded", {
    run: baseRun,
    idempotencyKey: command.idempotencyKey,
    result: {
      visibleText: "汇添富上证科创板芯片ETF联接C净值总结：最新净值为1.2345元。<tool_call>\n```json\n{}\n```\n</tool_call>",
      toolCalls: [],
      diagnostics: [{ code: "explicit_tool_envelope_invalid_json", message: "invalid", retryable: true }],
    },
  });
  const answer = runtime.runtimeV2ProviderAnswerText(state, residueEvent, true);
  assert.equal(answer, "汇添富上证科创板芯片ETF联接C净值总结：最新净值为1.2345元。");
});

test("rememberRuntimeV2ProviderResult retains cleaned no-tool drafts with their exact failure feedback", () => {
  const { rememberRuntimeV2ProviderResult } = loadTs(path.join(workspaceRoot, "src/store/runtime/executionProviderHistory.ts"));
  const { createRuntimeV2LiveExecutionState } = loadTs(path.join(workspaceRoot, "src/store/runtime/executionTypes.ts"));
  const ports = {
    live: createRuntimeV2LiveExecutionState(),
    get: () => ({}),
    context: { runtimeRunIntent: "respond" },
    nextId: (scope) => `${scope}-1`,
    now: () => 100,
    logStoreEvent: () => {},
  };

  const resultWithDiagnostic = {
    visibleText: "总结内容<tool_call>\n```json\n{}\n```\n</tool_call>",
    toolCalls: [],
    diagnostics: [{ code: "explicit_tool_envelope_invalid_json", message: "Unconsumed tool markup is not a final answer.", retryable: true }],
  };

  // A closed tool surface still retains the failed attempt and correction.
  rememberRuntimeV2ProviderResult(ports, resultWithDiagnostic, { payload: { mode: "conclude" } });
  assert.equal(ports.live.messages.length, 2);
  assert.equal(ports.live.messages[0].role, "assistant");
  assert.equal(ports.live.messages[0].content, "总结内容");
  assert.equal(ports.live.messages[1].role, "system");
  assert.match(ports.live.messages[1].content, /provider feedback: explicit_tool_envelope_invalid_json/);
  assert.match(ports.live.messages[1].content, /Unconsumed tool markup is not a final answer/);
  assert.equal(ports.live.latestVisibleText, "");
  assert.doesNotMatch(JSON.stringify(ports.live.messages), /<tool_call>/);
  rememberRuntimeV2ProviderResult(ports, resultWithDiagnostic, { payload: { mode: "conclude" } });
  assert.equal(ports.live.messages.length, 2, "an identical draft/feedback pair coalesces");

  // When model wraps analysis inside tool_call with intro text, the inner analysis is salvaged
  const salvagePorts = {
    live: createRuntimeV2LiveExecutionState(),
    get: () => ({}),
    context: { runtimeRunIntent: "respond" },
    nextId: (scope) => `${scope}-1`,
    now: () => 100,
    logStoreEvent: () => {},
  };
  const resultWithAnalysisInTag = {
    visibleText: "分析总结：\n<tool_call>\n1. 行业基本面改善。\n2. 资金面趋向积极。\n</tool_call>",
    toolCalls: [],
    diagnostics: [{ code: "explicit_tool_envelope_invalid_json", message: "invalid", retryable: true }],
  };
  rememberRuntimeV2ProviderResult(salvagePorts, resultWithAnalysisInTag, { payload: { mode: "conclude" } });
  assert.equal(salvagePorts.live.messages.length, 2);
  assert.equal(salvagePorts.live.messages[0].content, "分析总结：\n\n1. 行业基本面改善。\n2. 资金面趋向积极。");
  assert.equal(salvagePorts.live.messages[1].role, "system");
  assert.match(salvagePorts.live.messages[1].content, /provider feedback: explicit_tool_envelope_invalid_json/);
  assert.match(salvagePorts.live.messages[1].content, /invalid/);
  assert.equal(salvagePorts.live.latestVisibleText, "");

  // When mode is open (e.g. execute with tools), feedback IS appended
  const openPorts = {
    live: createRuntimeV2LiveExecutionState(),
    get: () => ({}),
    context: { runtimeRunIntent: "respond" },
    nextId: (scope) => `${scope}-1`,
    now: () => 100,
    logStoreEvent: () => {},
  };
  rememberRuntimeV2ProviderResult(openPorts, resultWithDiagnostic, { payload: { mode: "execute", allowedToolNames: ["web_search"] } }, [{ function: { name: "web_search" } }]);
  assert.ok(openPorts.live.messages.some((m) => m.content.includes("runtime-v2 provider feedback")));
  assert.equal(openPorts.live.latestVisibleText, "");
});

test("stripResidueToolMarkup preserves markdown code blocks and inline code while stripping residue tags", () => {
  const input = [
    "Here is how to call a tool:",
    "```xml",
    "<tool_call>",
    '{"name": "web_search", "arguments": {"query": "fund"}}',
    "</tool_call>",
    "```",
    "You can also use `<tool_call>` directly.",
    "<tool_call>",
    '{"name": "unwanted_trailing_call"',
  ].join("\n");
  const cleaned = runtime.stripResidueToolMarkup(input);
  assert.ok(cleaned.includes("```xml\n<tool_call>\n"), "code block preserved");
  assert.ok(cleaned.includes("`<tool_call>`"), "inline code preserved");
  assert.ok(!cleaned.includes("unwanted_trailing_call"), "trailing unclosed call stripped");
});

test("stripResidueToolMarkup does not wipe text following a stray closing tag", () => {
  const input = "汇添富基金最新净值总结如下。</tool_call>投资有风险，入市需谨慎。";
  const cleaned = runtime.stripResidueToolMarkup(input);
  assert.equal(cleaned, "汇添富基金最新净值总结如下。投资有风险，入市需谨慎。");
});

test("stripResidueToolMarkup salvages non-JSON analysis text inside tool tags in concludeMode", () => {
  const analysis = "结合相关的利好利空新闻分析未来走向：\n1. 利好因素：政策支持，资金流入。\n2. 利空因素：估值偏高，海外波动。";
  for (const tag of ["tool_call", "function_call", "tool_use", "tool_code", "runtime-v2-tools"]) {
    const input = `<${tag}>\n${analysis}\n</${tag}>`;
    const cleaned = runtime.stripResidueToolMarkup(input, { concludeMode: true });
    assert.equal(cleaned, analysis);
  }

  // Without concludeMode, it is completely erased
  const erased = runtime.stripResidueToolMarkup(`<tool_call>\n${analysis}\n</tool_call>`);
  assert.equal(erased, "");

  // With concludeMode, valid JSON tool call is still erased
  const jsonCall = '<tool_call>{"name": "web_search", "arguments": {"query": "fund"}}</tool_call>';
  const jsonCleaned = runtime.stripResidueToolMarkup(jsonCall, { concludeMode: true });
  assert.equal(jsonCleaned, "");

  // With concludeMode, nested tool tags around JSON are still erased
  const nestedJsonCall = '<tool_call><tool_code>{"name": "web_search", "arguments": {"query": "fund"}}</tool_code></tool_call>';
  assert.equal(runtime.stripResidueToolMarkup(nestedJsonCall, { concludeMode: true }), "");

  // Mixed intro/outro text with tool_call analysis is salvaged completely
  const mixedInput = '市场走势总结：\n<tool_call>\n1. 芯片板块持续走强。\n2. 周期板块震荡整理。\n</tool_call>\n以上为最新分析。';
  const mixedCleaned = runtime.stripResidueToolMarkup(mixedInput, { concludeMode: true });
  assert.equal(mixedCleaned, '市场走势总结：\n\n1. 芯片板块持续走强。\n2. 周期板块震荡整理。\n\n以上为最新分析。');
});

test("provider answer accepts visibleText wrapped in tool tags in conclude mode when JSON parsing fails", () => {
  let state = aggregateWithValidation("npm test");
  const command = runtime.decideNextCommands(state)[0];
  state = schedule(state, command);
  const residueEvent = event(state, "provider.responded", {
    run: baseRun,
    idempotencyKey: command.idempotencyKey,
    result: {
      visibleText: "<tool_call>\n结合相关的利好利空新闻分析未来走向：\n1. 利好因素：经济复苏。\n2. 利空因素：通胀压力。\n</tool_call>",
      toolCalls: [],
      diagnostics: [{ code: "explicit_tool_envelope_invalid_json", message: "invalid", retryable: true }],
    },
  });
  const answer = runtime.runtimeV2ProviderAnswerText(state, residueEvent, true);
  assert.equal(answer, "结合相关的利好利空新闻分析未来走向：\n1. 利好因素：经济复苏。\n2. 利空因素：通胀压力。");
});

test("provider normalization accepts tool_use, tool_code, and JSON array tool calls", () => {
  const toolUse = runtime.normalizeProviderResponseV1({
    content: '<tool_use>{"name": "web_search", "arguments": {"query": "020629"}}</tool_use>',
  });
  assert.equal(toolUse.toolCalls.length, 1);
  assert.equal(toolUse.toolCalls[0].name, "web_search");
  assert.deepEqual(toolUse.toolCalls[0].arguments, { query: "020629" });
  assert.deepEqual(toolUse.diagnostics, []);

  const arrayCalls = runtime.normalizeProviderResponseV1({
    content: '<tool_call>[{"name": "web_search", "arguments": {"query": "020629"}}]</tool_call>',
  });
  assert.equal(arrayCalls.toolCalls.length, 1);
  assert.equal(arrayCalls.toolCalls[0].name, "web_search");
  assert.deepEqual(arrayCalls.toolCalls[0].arguments, { query: "020629" });
  assert.deepEqual(arrayCalls.diagnostics, []);
});

test("deriveRuntimeV2ProviderRecoveryWindow treats conclude responses with residue diagnostics as actionable", () => {
  let state = aggregateWithValidation("npm test");
  const command = commandFor(state, "request_model", "conclude-req", { mode: "conclude", conclusionKind: "read_only" });
  state = schedule(state, command);
  state = runtime.transition(state, event(state, "provider.responded", {
    run: baseRun,
    idempotencyKey: command.idempotencyKey,
    result: {
      visibleText: "净值分析已完成。<tool_call>broken</tool_call>",
      toolCalls: [],
      diagnostics: [{ code: "explicit_tool_envelope_invalid_json", message: "invalid", retryable: true }],
    },
  }));
  const recovery = runtime.deriveRuntimeV2ProviderRecoveryWindow(state);
  assert.equal(recovery, null, "a valid conclude answer with residue diagnostic settles the recovery pressure");
});

test("native automatic transport omits the optional tool_choice field", () => {
  const attempt = runtime.selectNextProviderTransportAttempt({
    schemaVersion: "provider-lane.v1",
    nativeTools: true,
    requiredToolChoice: false,
    streaming: true,
    textToolEnvelope: true,
    reasoning: true,
    imageInput: false,
    toolResultRole: "tool",
  }, {
    actionKey: "execute",
    attempted: [],
  });

  assert.equal(attempt.variant, "native_auto");
  assert.equal(attempt.toolChoice, null);
});

test("provider normalization accepts explicit compatibility tool markers only", () => {
  const explicit = runtime.normalizeProviderResponseV1({
    content: [
      "<|tool_call>call:replace_in_file{",
      "target: 'src/main.js',",
      "old_content: 'const before = true;',",
      "new_content: 'const after = true;'",
      "}",
    ].join("\n"),
    toolCalls: [],
  });
  assert.equal(explicit.toolCalls.length, 1);
  assert.equal(explicit.toolCalls[0].name, "replace_in_file");
  assert.deepEqual(explicit.toolCalls[0].arguments, {
    target: "src/main.js",
    old_content: "const before = true;",
    new_content: "const after = true;",
  });

  const prose = runtime.normalizeProviderResponseV1({
    content:
      "I would call replace_in_file on src/main.js after reviewing it.",
    toolCalls: [],
  });
  assert.deepEqual(prose.toolCalls, []);
});

test("a sole named required tool recovers only exact schema-complete JSON arguments", () => {
  const requiredSingleTool = {
    type: "function",
    function: {
      name: "record_fixture_contract",
      description: "Record a fixture contract.",
      parameters: {
        type: "object",
        properties: {
          summary: { type: "string" },
          changes: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                target: { type: "string" },
                operation: {
                  type: "string",
                  enum: ["modify", "preserve"],
                },
              },
              required: ["target", "operation"],
            },
          },
        },
        required: ["summary", "changes"],
      },
    },
  };
  const exact = runtime.normalizeProviderResponseV1({
    content: JSON.stringify({
      summary: "Repair the proved owner.",
      changes: [{ target: "src/main.js", operation: "modify" }],
    }),
    toolCalls: [],
    requiredSingleTool,
  });
  assert.equal(exact.toolCalls.length, 1);
  assert.equal(exact.toolCalls[0].name, "record_fixture_contract");
  assert.deepEqual(exact.toolCalls[0].arguments, {
    summary: "Repair the proved owner.",
    changes: [{ target: "src/main.js", operation: "modify" }],
  });
  assert.equal(exact.visibleText, undefined);
  assert.equal(
    exact.diagnostics[0]?.code,
    "required_single_tool_json_normalized",
  );

  for (const content of [
    'Here is the contract: {"summary":"x","changes":[]}',
    '{"summary":"x","changes":[]}',
    '{"summary":"x","changes":[{"target":"src/main.js","operation":"delete"}]}',
    '{"summary":"x","changes":[{"target":"src/main.js","operation":"modify","extra":true}]}',
  ]) {
    const rejected = runtime.normalizeProviderResponseV1({
      content,
      toolCalls: [],
      requiredSingleTool,
    });
    assert.deepEqual(rejected.toolCalls, [], content);
  }
});

test("required-tool exact JSON recovery supports integer schema leaves", () => {
  const requiredSingleTool = {
    type: "function",
    function: {
      name: "record_step_edges",
      description: "Record typed step edges.",
      parameters: {
        type: "object",
        properties: {
          stepIndexes: {
            type: "array",
            items: { type: "integer" },
          },
        },
        required: ["stepIndexes"],
      },
    },
  };
  const exact = runtime.normalizeProviderResponseV1({
    content: JSON.stringify({ stepIndexes: [0, 2] }),
    toolCalls: [],
    requiredSingleTool,
  });
  assert.deepEqual(exact.toolCalls[0]?.arguments, { stepIndexes: [0, 2] });

  for (const stepIndexes of [[0, 1.5], ["0"]]) {
    const rejected = runtime.normalizeProviderResponseV1({
      content: JSON.stringify({ stepIndexes }),
      toolCalls: [],
      requiredSingleTool,
    });
    assert.deepEqual(rejected.toolCalls, [], JSON.stringify(stepIndexes));
  }
});

let eventCounter = 0;
function event(state, type, fields = {}) {
  return {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence: state ? state.nextSequence : 0,
    eventId: `minimal-event-${++eventCounter}`,
    at: state ? state.updatedAt + 1 : 1,
    type,
    ...fields,
  };
}

function executeAggregate(
  phase = "observing",
  acceptanceEvidenceRequirements = ["behavioral"],
  completionRequirement,
  objective = "Repair the fixture behavior",
) {
  let state = runtime.transition(null, event(null, "turn.admitted", {
    turn: baseTurn,
    strategy: "execute",
    objective,
    constraints: [],
    acceptanceCriteria: ["The repaired behavior works"],
    acceptanceCriterionIds: ["criterion-user-objective"],
    ...(completionRequirement ? { completionRequirement } : {}),
    ...(acceptanceEvidenceRequirements
      ? { acceptanceEvidenceRequirements }
      : {}),
  }));
  state = runtime.transition(state, event(state, "run.started", {
    run: baseRun,
    phase,
  }));
  return state;
}

test("execution blockers survive ledger replay and require an exact durable decision before same-Run resume", () => {
  let state = executeAggregate();
  const blocker = { requestId: "blocker-1", reasonCode: "rejected_action_cycle", evidenceSequence: 1, message: "The exact action was rejected after feedback.", options: ["recheck", "stop"] };
  state = runtime.transition(state, event(state, "run.paused", { run: baseRun, blocker }));
  assert.equal(state.run.status, "paused");
  assert.deepEqual(runtime.decideNextCommands(state), [], "paused Run cannot issue another model request");
  assert.equal(runtime.tryTransition(state, event(state, "run.resumed", { run: baseRun, requestId: "blocker-1" })).disposition, "rejected");
  assert.equal(runtime.tryTransition(state, event(state, "run.decision_recorded", { run: baseRun, requestId: "stale", choice: "recheck" })).disposition, "rejected");
  state = runtime.transition(state, event(state, "run.decision_recorded", { run: baseRun, requestId: "blocker-1", choice: "recheck" }));
  const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
  const persisted = runtime.serializeRuntimeV2CheckpointMap({ [baseTurn.turnId]: checkpoint });
  state = runtime.normalizeRuntimeV2Checkpoint(persisted[baseTurn.turnId]).aggregate;
  assert.equal(state.run.blocker.decision, "recheck");
  state = runtime.transition(state, event(state, "run.resumed", { run: baseRun, requestId: "blocker-1" }));
  assert.equal(state.run.status, "running");
  assert.equal(state.events.filter(e => e.type === "run.started").length, 1);
  assert.equal(state.terminalOutcome, null);
});

test("the final Session IPC snapshot strips live checkpoint caches even after partial merging", () => {
  const { prepareProjectSessionSnapshotForSave } = loadTs("src/lib/ipc.ts");
  const state = executeAggregate();
  const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
  for (const partial of [false, true]) {
    const session = prepareProjectSessionSnapshotForSave({ id: 1, transcriptPartial: partial, runtimeSnapshot: { runtimeV2Checkpoints: { [baseTurn.turnId]: checkpoint } } }, { id: 1, messages: [{ id: 1, type: "user" }], runtimeSnapshot: { conversationTurns: [{ id: baseTurn.turnId }] } });
    const persisted = session.runtimeSnapshot.runtimeV2Checkpoints[baseTurn.turnId];
    assert.equal(persisted.aggregate, undefined);
    assert.equal(persisted.scheduledCommands, undefined);
    assert.deepEqual(runtime.normalizeRuntimeV2Checkpoint(persisted).aggregate, state);
    assert.ok(checkpoint.aggregate, "the live checkpoint stays materialized");
  }
});

function commandFor(state, kind, key, payload = {}) {
  return {
    idempotencyKey: key,
    kind,
    run: baseRun,
    phase: state.phase,
    payload: {
      actionFingerprint: `${kind}:${key}`,
      attempt: 1,
      ...payload,
    },
  };
}

function schedule(state, command) {
  return runtime.transition(state, event(state, "command.scheduled", {
    run: baseRun,
    command,
  }));
}

function providerResult(state, result) {
  const command = runtime.decideNextCommands(state)[0];
  assert.equal(command.kind, "request_model");
  state = schedule(state, command);
  return runtime.transition(state, event(state, "provider.responded", {
    run: baseRun,
    idempotencyKey: command.idempotencyKey,
    result: {
      visibleText: result.visibleText || "",
      toolCalls: result.toolCalls || [],
      diagnostics: result.diagnostics || [],
    },
  }));
}

function executePendingTool(state, completion) {
  const command = runtime.decideNextCommands(state)[0];
  assert.ok(
    command.kind === "execute_tool" ||
      command.kind === "execute_validation",
  );
  state = schedule(state, command);
  const authority = command.payload.validationAuthority;
  const validationBoundary =
    completion.type === "validation.completed" && authority
      ? runtime.deriveRuntimeV2ValidationBoundary(
          state,
          authority.targetPaths,
        )
      : null;
  return runtime.transition(state, event(state, completion.type, {
    run: baseRun,
    idempotencyKey: command.idempotencyKey,
    ...(authority ? { authority } : {}),
    ...(validationBoundary || {}),
    ...completion,
  }));
}

test("minimal Execute loops through inspect, edit, behavioral validation, and conclusion", () => {
  let state = executeAggregate();
  let next = runtime.decideNextCommands(state, {
    subagentPreference: "preferred",
  })[0];
  assert.equal(next.kind, "request_model");
  assert.equal(next.payload.mode, "execute");
  assert.equal(
    next.payload.toolExpectation,
    undefined,
    "an unfinished Execute may choose the next safe action without a Runtime-forced tool",
  );

  state = providerResult(state, {
    toolCalls: [{
      id: "read-main",
      name: "read_file",
      arguments: { path: "src/main.js" },
    }],
  });
  state = executePendingTool(state, {
    type: "tool.completed",
    status: "succeeded",
    evidence: [{
      id: "source-main-v1",
      kind: "source",
      target: "src/main.js",
      version: "sha-main-v1",
    }],
  });

  state = providerResult(state, {
    toolCalls: [{
      id: "patch-main",
      name: "apply_patch",
      arguments: {
        patch:
          "*** Begin Patch\n*** Update File: src/main.js\n@@\n-old\n+new\n*** End Patch",
      },
    }],
  });
  assert.deepEqual(runtime.decideRuntimeV2ExecutePhaseTransition(state, {
    isMutationToolName: (name) => name === "apply_patch",
  }), {
    from: "observing",
    to: "acting",
    reason: "pending_mutation_call",
  });
  state = runtime.transition(state, event(state, "phase.changed", {
    run: baseRun,
    phase: "acting",
    reason: "pending mutation",
  }));
  state = executePendingTool(state, {
    type: "tool.completed",
    status: "succeeded",
    evidence: [{
      id: "mutation-main-v2",
      kind: "mutation",
      target: "src/main.js",
      version: "sha-main-v2",
    }],
    presentation: {
      toolName: "apply_patch",
      target: "src/main.js",
    },
  });
  assert.deepEqual(runtime.decideRuntimeV2ExecutePhaseTransition(state, {
    isMutationToolName: (name) => name === "apply_patch",
  }), {
    from: "acting",
    to: "validating",
    reason: "mutation_committed",
  });
  state = runtime.transition(state, event(state, "phase.changed", {
    run: baseRun,
    phase: "validating",
    reason: "mutation committed",
  }));
  next = runtime.decideNextCommands(state)[0];
  assert.equal(next.kind, "request_model");
  assert.equal(next.payload.mode, "validate");
  assert.equal(next.payload.toolExpectation, undefined);

  state = providerResult(state, {
    toolCalls: [{
      id: "test-main",
      name: "run_command",
      arguments: {
        command: "npm test",
        cwd: ".",
      },
    }],
  });
  const linkedValidation = runtime.decideNextCommands(state)[0];
  assert.equal(
    linkedValidation.payload.validationAuthority?.kind,
    "direct_execute",
  );
  assert.deepEqual(
    linkedValidation.payload.validationAuthority?.criterionIds,
    ["criterion-user-objective"],
  );
  assert.deepEqual(
    linkedValidation.payload.validationAuthority?.targetPaths,
    ["src/main.js"],
  );
  assert.equal(
    Object.hasOwn(linkedValidation.payload.arguments, "criterion_ids"),
    false,
    "runtime-owned linkage must not be forwarded to the tool executor",
  );
  state = executePendingTool(state, {
    type: "validation.completed",
    passed: true,
    evidence: [{
      id: "validation-main-v2",
      kind: "validation",
      target: "npm test",
      version: "test-pass-v1",
    }],
    presentation: {
      toolName: "run_command",
      target: "npm test",
    },
  });
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), true);

  next = runtime.decideNextCommands(state)[0];
  assert.equal(next.kind, "request_model");
  assert.equal(next.payload.mode, "validate");
  assert.equal(next.payload.toolExpectation, undefined);
  state = schedule(state, next);
  state = runtime.transition(state, event(state, "provider.responded", {
    run: baseRun,
    idempotencyKey: next.idempotencyKey,
    result: {
      visibleText: "Updated src/main.js and verified the repaired behavior.",
      toolCalls: [],
      diagnostics: [],
    },
  }));
  assert.equal(
    runtime.latestRuntimeV2ProviderConclusionText(state),
    "Updated src/main.js and verified the repaired behavior.",
    "a clean natural final may conclude once the latest mutation has matching validation",
  );
  const evidence = runtime.summarizeRuntimeV2ExecuteEvidence(state, {
    isMutationToolName: (name) => name === "apply_patch",
  });
  assert.deepEqual(runtime.decideRuntimeV2TerminalOutcome(state, {
    canceled: false,
    mutationCount: evidence.mutationCount,
    passedValidationCount: evidence.passedValidationCount,
    hasAcceptanceValidation:
      runtime.runtimeV2DirectExecuteReadyForConclusion(state),
    failedValidationCount: evidence.failedValidationCount,
    stalledValidationCount: evidence.stalledValidationCount,
    hasProviderConclusion: true,
  }), {
    resultKind: "success",
    resultReason:
      "最新工作区效果已由后续有限验证确认，并已生成基于实际证据的完成报告。",
  });
});

test("run_command becomes validation only when its command is a finite validator", () => {
  let setupState = executeAggregate();
  setupState = providerResult(setupState, {
    toolCalls: [{
      id: "install-dependencies",
      name: "run_command",
      arguments: {
        command: "npm install 2>&1 | tail -5",
      },
    }],
  });
  assert.equal(
    runtime.decideNextCommands(setupState)[0].kind,
    "execute_tool",
    "environment setup is an ordinary effect, not acceptance evidence",
  );
  assert.equal(
    runtime.decideRuntimeV2ExecutePhaseTransition(setupState, {
      isMutationToolName: (name) => name === "apply_patch",
    }),
    null,
  );

  let validationState = executeAggregate();
  validationState = providerResult(validationState, {
    toolCalls: [{
      id: "run-tests",
      name: "run_command",
      arguments: { command: "npm test" },
    }],
  });
  assert.equal(
    runtime.decideNextCommands(validationState)[0].kind,
    "execute_validation",
  );
  assert.deepEqual(
    runtime.decideRuntimeV2ExecutePhaseTransition(validationState, {
      isMutationToolName: (name) => name === "apply_patch",
    }),
    {
      from: "observing",
      to: "validating",
      reason: "pending_validation_call",
    },
  );
  validationState = runtime.transition(
    validationState,
    event(validationState, "phase.changed", {
      run: baseRun,
      phase: "validating",
      reason: "finite validation requested",
    }),
  );
  assert.equal(validationState.phase, "validating");
});

test("repeated same-version reads remain executable and rely on soft strategy pressure", () => {
  let state = executeAggregate();
  for (const id of ["read-main-1", "read-main-2"]) {
    state = providerResult(state, {
      toolCalls: [{
        id,
        name: "read_file",
        arguments: {
          path: "src/main.js",
          start_line: 180,
          end_line: 250,
        },
      }],
    });
    state = executePendingTool(state, {
      type: "tool.completed",
      status: "succeeded",
      evidence: [{
        id: `${id}-evidence`,
        kind: "source",
        target: "src/main.js",
        version: "sha-main-v1",
      }],
    });
  }

  state = providerResult(state, {
    toolCalls: [{
      id: "read-main-3",
      name: "read_file",
      arguments: {
        path: "src/main.js",
        start_line: 180,
        end_line: 250,
      },
    }],
  });
  const next = runtime.decideNextCommands(state)[0];

  assert.equal(next.kind, "execute_tool");
  assert.equal(state.terminalOutcome, null);
});

test("repeated successful searches remain executable and rely on soft strategy pressure", () => {
  let state = executeAggregate();
  for (const id of ["grep-save-1", "grep-save-2"]) {
    state = providerResult(state, {
      toolCalls: [{
        id,
        name: "grep_search",
        arguments: {
          path: "src",
          query: "handleSaveFile",
        },
      }],
    });
    state = executePendingTool(state, {
      type: "tool.completed",
      status: "succeeded",
      evidence: [{
        id: `${id}-evidence`,
        kind: "source",
        target: "src",
        version: "sha-search-v1",
      }],
    });
  }

  state = providerResult(state, {
    toolCalls: [{
      id: "grep-save-3",
      name: "grep_search",
      arguments: {
        path: "src",
        query: "handleSaveFile",
      },
    }],
  });
  const next = runtime.decideNextCommands(state)[0];

  assert.equal(next.kind, "execute_tool");
  assert.equal(state.terminalOutcome, null);
});

test("repeated validators remain executable until evidence or an explicit hard boundary resolves the Turn", () => {
  let state = executeAggregate();
  for (const id of ["build-1", "build-2"]) {
    state = providerResult(state, {
      toolCalls: [{
        id,
        name: "run_command",
        arguments: {
          command: "npm run build",
        },
      }],
    });
    state = executePendingTool(state, {
      type: "validation.completed",
      passed: false,
      failureKind: "assertion_failed",
      evidence: [{
        id: `${id}-evidence`,
        kind: "validation",
        target: "npm run build",
        version: "build-does-not-cover-behavior",
      }],
    });
  }

  state = providerResult(state, {
    toolCalls: [{
      id: "build-3",
      name: "run_command",
      arguments: {
        command: "npm run build",
      },
    }],
  });
  const next = runtime.decideNextCommands(state)[0];

  assert.equal(next.kind, "execute_validation");
  assert.equal(state.terminalOutcome, null);
});

test("a committed mutation reopens an exact validator at the new source boundary", () => {
  let state = executeAggregate();
  for (const id of ["build-before-edit-1", "build-before-edit-2"]) {
    state = providerResult(state, {
      toolCalls: [{
        id,
        name: "run_command",
        arguments: { command: "npm run build" },
      }],
    });
    state = executePendingTool(state, {
      type: "validation.completed",
      passed: false,
      failureKind: "assertion_failed",
      evidence: [],
    });
  }

  state = providerResult(state, {
    toolCalls: [{
      id: "repair-after-build",
      name: "apply_patch",
      arguments: { patch: "fixture" },
    }],
  });
  state = executePendingTool(state, {
    type: "tool.completed",
    status: "succeeded",
    evidence: [{
      id: "repair-after-build-evidence",
      kind: "mutation",
      target: "src/main.js",
      version: "sha-main-v2",
    }],
  });
  state = providerResult(state, {
    toolCalls: [{
      id: "build-after-edit",
      name: "run_command",
      arguments: { command: "npm run build" },
    }],
  });

  const next = runtime.decideNextCommands(state)[0];
  assert.equal(next.kind, "execute_validation");
});

function aggregateWithValidation(
  command,
  passed = true,
  acceptanceEvidenceRequirements = ["behavioral"],
  contract,
) {
  let state = executeAggregate(
    "acting",
    acceptanceEvidenceRequirements,
  );
  if (contract) {
    const record = commandFor(state, "execute_tool", "contract", { toolCallId: "contract-call", toolName: "record_execution_contract", arguments: contract });
    state = schedule(state, record);
    state = runtime.transition(state, event(state, "tool.completed", { run: baseRun, idempotencyKey: record.idempotencyKey, status: "succeeded", evidence: [] }));
  }
  const mutation = commandFor(state, "execute_tool", "mutation", {
    toolCallId: "mutation-call",
    toolName: "apply_patch",
    arguments: { patch: "fixture" },
  });
  state = schedule(state, mutation);
  state = runtime.transition(state, event(state, "tool.completed", {
    run: baseRun,
    idempotencyKey: mutation.idempotencyKey,
    status: "succeeded",
    evidence: [{
      id: "mutation-evidence",
      kind: "mutation",
      target: "src/main.js",
      version: "v2",
    }],
  }));
  state = runtime.transition(state, event(state, "phase.changed", {
    run: baseRun,
    phase: "validating",
    reason: "mutation committed",
  }));
  const validation = commandFor(
    state,
    "execute_validation",
    "validation",
    {
      toolCallId: "validation-call",
      toolName: "run_command",
      arguments: { command, cwd: "." },
      validationAuthority:
        runtime.resolveRuntimeV2DirectExecuteValidationAuthority({
          aggregate: state,
          turnId: baseTurn.turnId,
          objective: state.objective,
          validationId: "validation-call",
        }),
    },
  );
  const validationAuthority = validation.payload.validationAuthority;
  assert.ok(validationAuthority);
  state = schedule(state, validation);
  const validationBoundary = runtime.deriveRuntimeV2ValidationBoundary(
    state,
    validationAuthority.targetPaths,
  );
  return runtime.transition(state, event(state, "validation.completed", {
    run: baseRun,
    idempotencyKey: validation.idempotencyKey,
    passed,
    evidence: [{
      id: "validation-evidence",
      kind: "validation",
      target: command,
      version: passed ? "passed" : "failed",
    }],
    presentation: { toolName: "run_command", target: command },
    authority: validationAuthority,
    ...validationBoundary,
    ...(!passed ? { failureKind: "assertion_failed" } : {}),
  }));
}

test("a static build cannot prove a behavioral Execute objective", () => {
  const state = aggregateWithValidation("npm run build");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), false);
  assert.deepEqual(runtime.decideRuntimeV2TerminalOutcome(state, {
    canceled: false,
    mutationCount: 1,
    passedValidationCount: 1,
    hasAcceptanceValidation: false,
    failedValidationCount: 0,
    stalledValidationCount: 0,
    hasProviderConclusion: true,
  }), {
    resultKind: "partial",
    resultReason:
      "模型已结束本轮，但最新修改尚未获得与用户目标匹配的完整验收证据。",
  });
});

test("a durable unclassified direct Execute criterion accepts a finite static check", () => {
  const state = aggregateWithValidation("npm run build", true, [null]);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), true);
});

test("a final-boundary behavioral validation can satisfy the runtime-owned scope", () => {
  const state = aggregateWithValidation("npm test");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), true);
});

test("direct Execute completion covers every contracted target and validation", () => {
  const contract = {
    summary: "Repair two owners and verify both checks", root_causes: ["Missing integration"],
    changes: [{ operation: "modify", targets: ["src/main.js", "src/toolbar.js"], change: "repair", expected_outcome: "both work" }],
    validations: [{ kind: "finite_command", command: "npm test", expected_outcome: "behavior passes" }, { kind: "finite_command", command: "npm run build", expected_outcome: "build passes" }],
  };
  const missingTarget = aggregateWithValidation("npm test", true, ["behavioral"], contract);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(missingTarget), false, "an unmodified contracted owner remains outstanding");
  const missingCheck = aggregateWithValidation("npm test", true, ["behavioral"], { ...contract, changes: [{ ...contract.changes[0], targets: ["src/main.js"] }] });
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(missingCheck), false, "a declared build cannot be silently skipped");
  const complete = aggregateWithValidation("npm test", true, ["behavioral"], { ...contract, changes: [{ ...contract.changes[0], targets: ["src/main.js"] }], validations: [contract.validations[0]] });
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(complete), true);
  assert.deepEqual(runtime.decideNextCommands(missingCheck)[0].payload.arguments, { command: "npm run build", cwd: "." });
  let bothChecks = missingCheck;
  bothChecks = executePendingTool(bothChecks, { type: "validation.completed", passed: true, evidence: [{ id: "build-evidence", kind: "validation", target: "npm run build", version: "passed" }], presentation: { toolName: "run_command", target: "npm run build" } });
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(bothChecks), true, "all declared checks may conclude");
  bothChecks = providerResult(bothChecks, { toolCalls: [{ id: "later-edit", name: "apply_patch", arguments: { patch: "fixture" } }] });
  bothChecks = executePendingTool(bothChecks, { type: "tool.completed", status: "succeeded", evidence: [{ id: "newer-edit", kind: "mutation", target: "src/main.js", version: "v3" }] });
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(bothChecks), false, "a later edit invalidates both earlier checks");
  let failedCheck = aggregateWithValidation("npm test", false, ["behavioral"], { ...contract, changes: [{ ...contract.changes[0], targets: ["src/main.js"] }] });
  failedCheck = executePendingTool(failedCheck, { type: "validation.completed", passed: true, evidence: [{ id: "other-build", kind: "validation", target: "npm run build", version: "passed" }], presentation: { toolName: "run_command", target: "npm run build" } });
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(failedCheck), false, "passing a different check cannot revive an older pass for a now-failing obligation");
});

test("Execute contract revisions retain current file effects and require the revised checks", () => {
  const target = "src/main.js";
  const pendingTarget = "src/toolbar.js";
  const version = `sha256-${"a".repeat(64)}`;
  const olderVersion = `sha256-${"b".repeat(64)}`;
  const { runtimeV2DirectExecuteContractCoverage } = loadTs("src/lib/runtime/phaseTransition.ts");
  const { deriveRuntimeV2ExecutionContractAdvance } = loadTs("src/store/runtime/executionContractAdvance.ts");
  const change = (operation, path = target) => ({
    operation, targets: [path], change: "Apply the repair", expected_outcome: "Works",
  });
  const record = (state, key, changes, commands) => {
    const contract = commandFor(state, "execute_tool", key, {
      toolName: "record_execution_contract",
      arguments: {
        summary: "Repair and verify the behavior",
        changes,
        validations: commands.map(command => ({ kind: "finite_command", command, expected_outcome: "Passes" })),
      },
    });
    state = schedule(state, contract);
    return runtime.transition(state, event(state, "tool.completed", {
      run: baseRun, idempotencyKey: key, status: "succeeded", evidence: [],
    }));
  };
  const validate = (state, id, command) => {
    assert.equal(runtime.decideNextCommands(state)[0].payload.arguments.command, command);
    return executePendingTool(state, {
      type: "validation.completed", passed: true,
      evidence: [{ id, kind: "validation", target: command, version: "passed" }],
      presentation: { toolName: "run_command", target: command },
    });
  };

  let state = record(executeAggregate("acting"), "initial-contract", [change("modify")], ["npm test"]);
  state = providerResult(state, { toolCalls: [{ id: "edit-main", name: "replace_in_file", arguments: { path: target } }] });
  state = executePendingTool(state, {
    type: "tool.completed", status: "succeeded", effectKind: "workspace_change",
    evidence: [{ id: "edit-receipt", kind: "mutation", target, version, previousVersion: olderVersion }],
  });
  state = runtime.transition(state, event(state, "phase.changed", {
    run: baseRun, phase: "validating", reason: "mutation committed",
  }));
  const original = validate(state, "original-test", "npm test");
  const checks = ["npm test", "npm run build"];
  const revisedChange = { ...change("modify"), expected_outcome: "Works with the corrected test tolerance" };
  const revised = record(original, "revised-contract", [revisedChange], checks);
  assert.deepEqual(runtimeV2DirectExecuteContractCoverage(revised), {
    complete: false, pendingTargets: [], missingValidationIndexes: [0, 1],
  });
  assert.deepEqual(deriveRuntimeV2ExecutionContractAdvance(revised).committedTargets, [target]);
  assert.deepEqual(deriveRuntimeV2ExecutionContractAdvance(revised).pendingTargets, []);
  const rechecked = validate(revised, "revised-test", "npm test");
  assert.equal(runtime.decideNextCommands(rechecked)[0].payload.arguments.command, "npm run build");
  const finished = validate(rechecked, "revised-build", "npm run build");
  assert.equal(runtime.decideNextCommands(finished)[0].payload.mode, "conclude");

  const expanded = record(original, "expanded-contract", [revisedChange, change("create", pendingTarget)], checks);
  assert.deepEqual(runtimeV2DirectExecuteContractCoverage(expanded).pendingTargets, [pendingTarget]);
  const changedOperation = record(original, "delete-contract", [change("delete")], checks);
  assert.deepEqual(runtimeV2DirectExecuteContractCoverage(changedOperation).pendingTargets, [target]);
  const reintroduced = record(changedOperation, "modify-again-contract", [revisedChange], checks);
  assert.deepEqual(runtimeV2DirectExecuteContractCoverage(reintroduced).pendingTargets, [target]);
  const drifted = runtime.transition(finished, event(finished, "observation.recorded", {
    run: baseRun, evidence: { id: "drifted-file", kind: "source", target, version: olderVersion },
  }));
  assert.deepEqual(runtimeV2DirectExecuteContractCoverage(drifted).pendingTargets, [target]);
  assert.equal(runtime.decideNextCommands(drifted)[0].payload.mode, "validate");
});

test("retroactive rev-1 contract retains verified pre-contract edits and same-Turn create-then-modify refinements", () => {
  const createdTarget = "src/new.rs";
  const modifiedTarget = "src/existing.tsx";
  const v1 = `sha256-${"1".repeat(64)}`;
  const v2 = `sha256-${"2".repeat(64)}`;
  const v3 = `sha256-${"3".repeat(64)}`;
  const v4 = `sha256-${"4".repeat(64)}`;
  const { runtimeV2DirectExecuteContractCoverage, decideRuntimeV2ExecutePhaseTransition } = loadTs("src/lib/runtime/phaseTransition.ts");
  const { deriveRuntimeV2ExecutionContractMutationCoverage } = loadTs("src/lib/runtime/executionContractCoverage.ts");
  const { directMutationScopeRejection } = loadTs("src/store/runtime/executionDirectMutationScope.ts");

  const recordContract = (state, key, changes, validations) => {
    const cmd = commandFor(state, "execute_tool", key, {
      toolName: "record_execution_contract",
      arguments: {
        summary: "Cover created and modified targets",
        root_causes: ["Missing module and button wiring"],
        changes,
        validations: validations.map(command => ({ kind: "finite_command", command, expected_outcome: "Passes" })),
      },
    });
    state = schedule(state, cmd);
    return runtime.transition(state, event(state, "tool.completed", {
      run: baseRun, idempotencyKey: key, status: "succeeded", evidence: [],
    }));
  };
  const runValidation = (state, command, passed = true, failureKind) => {
    const cmd = commandFor(state, "execute_validation", `val-${state.nextSequence}`, {
      toolCallId: `val-call-${state.nextSequence}`,
      toolName: "run_command",
      arguments: { command, cwd: "." },
      validationAuthority: runtime.resolveRuntimeV2DirectExecuteValidationAuthority({
        aggregate: state, turnId: baseTurn.turnId, objective: state.objective, validationId: `val-call-${state.nextSequence}`,
      }),
    });
    state = schedule(state, cmd);
    return runtime.transition(state, event(state, "validation.completed", {
      run: baseRun, idempotencyKey: cmd.idempotencyKey, passed,
      evidence: [{ id: `val-ev-${state.nextSequence}`, kind: "validation", target: command, version: passed ? "passed" : "failed" }],
      presentation: { toolName: "run_command", target: command },
      authority: cmd.payload.validationAuthority,
      ...runtime.deriveRuntimeV2ValidationBoundary(state, cmd.payload.validationAuthority.targetPaths),
      ...(failureKind ? { failureKind } : {}),
    }));
  };
  const commitMutation = (state, id, toolName, args, target, version, previousVersion, mutationRequests) => {
    state = providerResult(state, { toolCalls: [{ id, name: toolName, arguments: args }] });
    return executePendingTool(state, {
      type: "tool.completed", status: "succeeded", effectKind: "workspace_change",
      ...(mutationRequests ? { mutationRequests } : {}),
      evidence: [{ id: `mut-${id}`, kind: "mutation", target, version, previousVersion }],
    });
  };

  // (a) Retroactive rev-1 after create -> modify refinement on file A and modify on file B.
  let retro = executeAggregate("acting", [null]);
  retro = commitMutation(retro, "create-a", "write_file", { path: createdTarget, content: "pub fn a() {}\n" }, createdTarget, v1, "deleted", [{ operation: "create", target: createdTarget }]);
  retro = commitMutation(retro, "refine-a", "replace_in_file", { path: createdTarget, search_text: "a", replace_text: "b" }, createdTarget, v2, v1);
  retro = commitMutation(retro, "modify-b", "apply_patch", { patch: `*** Begin Patch\n*** Update File: ${modifiedTarget}\n@@\n-old\n+new\n*** End Patch` }, modifiedTarget, v4, v3);
  retro = runtime.transition(retro, event(retro, "phase.changed", { run: baseRun, phase: "validating", reason: "mutation committed" }));
  retro = runValidation(retro, "cargo check", true);
  retro = recordContract(retro, "retro-contract", [
    { operation: "create", targets: [createdTarget], change: "Create module", expected_outcome: "Compiles" },
    { operation: "modify", targets: [modifiedTarget], change: "Wire button", expected_outcome: "Typechecks" },
  ], ["cargo test", "pnpm typecheck"]);
  assert.deepEqual(deriveRuntimeV2ExecutionContractMutationCoverage(retro).committedTargets, [createdTarget, modifiedTarget]);
  assert.deepEqual(deriveRuntimeV2ExecutionContractMutationCoverage(retro).pendingTargets, []);
  assert.equal(decideRuntimeV2ExecutePhaseTransition(retro, { isMutationToolName: name => ["write_file", "replace_in_file", "apply_patch", "delete_workspace_path"].includes(name) }), null);
  assert.deepEqual(runtimeV2DirectExecuteContractCoverage(retro).missingValidationIndexes, [0, 1]);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(retro), false);
  retro = runValidation(retro, "cargo test", true);
  retro = runValidation(retro, "pnpm typecheck", true);
  assert.deepEqual(runtimeV2DirectExecuteContractCoverage(retro), { complete: true, pendingTargets: [], missingValidationIndexes: [] });
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(retro), true);
  assert.equal(runtime.decideNextCommands(retro)[0].payload.mode, "conclude");

  // (b) Negative: unresolved pre-contract validation failure keeps target pending on rev-1.
  let failedRetro = executeAggregate("acting", [null]);
  failedRetro = commitMutation(failedRetro, "modify-b-fail", "apply_patch", { patch: "*** Begin Patch" }, modifiedTarget, v4, v3);
  failedRetro = runValidation(failedRetro, "pnpm typecheck", false, "assertion_failed");
  failedRetro = recordContract(failedRetro, "retro-after-fail", [
    { operation: "modify", targets: [modifiedTarget], change: "Wire button", expected_outcome: "Typechecks" },
  ], ["pnpm typecheck"]);
  assert.deepEqual(deriveRuntimeV2ExecutionContractMutationCoverage(failedRetro).committedTargets, []);
  assert.deepEqual(deriveRuntimeV2ExecutionContractMutationCoverage(failedRetro).pendingTargets, [modifiedTarget]);

  // (c) Normal create contract permits refining same-Turn created file, rejects delete and pre-existing modify under create.
  let normalCreate = executeAggregate("acting", [null]);
  normalCreate = recordContract(normalCreate, "create-contract", [
    { operation: "create", targets: [createdTarget], change: "Create module", expected_outcome: "Works" },
    { operation: "create", targets: [modifiedTarget], change: "Invalid create on existing", expected_outcome: "Blocked" },
  ], ["cargo test"]);
  normalCreate = commitMutation(normalCreate, "create-new", "write_file", { path: createdTarget, content: "pub fn a() {}\n" }, createdTarget, v1, "deleted", [{ operation: "create", target: createdTarget }]);
  assert.equal(directMutationScopeRejection(normalCreate, {
    toolName: "replace_in_file", args: { path: createdTarget, search_text: "a", replace_text: "b" }, target: createdTarget,
  }, baseTurn.workspaceKey), null);
  assert.equal(directMutationScopeRejection(normalCreate, {
    toolName: "write_file", args: { path: createdTarget, content: "pub fn b() {}\n" }, target: createdTarget,
    writeFileTarget: { exists: true, version: v1 },
  }, baseTurn.workspaceKey), null);
  assert.equal(directMutationScopeRejection(normalCreate, {
    toolName: "delete_workspace_path", args: { path: createdTarget }, target: createdTarget,
  }, baseTurn.workspaceKey)?.reasonCode, "execution_contract_mutation_scope");
  assert.equal(directMutationScopeRejection(normalCreate, {
    toolName: "replace_in_file", args: { path: modifiedTarget, search_text: "x", replace_text: "y" }, target: modifiedTarget,
  }, baseTurn.workspaceKey)?.reasonCode, "execution_contract_mutation_scope");
  normalCreate = commitMutation(normalCreate, "refine-new", "replace_in_file", { path: createdTarget, search_text: "a", replace_text: "b" }, createdTarget, v2, v1);
  assert.deepEqual(deriveRuntimeV2ExecutionContractMutationCoverage(normalCreate).committedTargets, [createdTarget]);
  assert.deepEqual(deriveRuntimeV2ExecutionContractMutationCoverage(normalCreate).pendingTargets, [modifiedTarget]);
});

async function assertSingleAcceptanceConclusion(state, decision) {
  const fixture = providerRecoveryFixture(async () => assert.fail("acceptance is settled"), undefined,
    runtime.replayRuntimeV2Events(state.events));
  await fixture.controller.driveOnce(decision);
  await fixture.restart().resumeTerminalProjection();
  const completed = fixture.restart().snapshot().aggregate;
  assert.equal(completed.terminalOutcome.resultKind, decision.resultKind);
  assert.equal(completed.events.filter(item => item.type === "run.completed").length, 1);
  assert.equal(completed.events.filter(item => item.type === "turn.completed").length, 1);
  assert.equal(completed.events.filter(item => item.type === "projection.published" && item.audience === "final").length, 1);
  const finals = fixture.projections.filter(item => item.projection.audience === "final");
  assert.equal(new Set(finals.map(item => item.projection.id)).size, 1);
}

test("an unrequested legacy desktop check cannot erase static passes or keep an edited Turn active", async () => {
  const contract = {
    changes: [{ operation: "modify", targets: ["src/main.js"], change: "repair", expected_outcome: "works" }],
    validations: [
      { kind: "finite_command", command: "npm run build", expected_outcome: "compiles" },
      { kind: "finite_command", command: "npm test", expected_outcome: "test suite passes" },
      { kind: "desktop", expected_outcome: "actual desktop restart remains unverified" },
    ],
  };
  let state = aggregateWithValidation("npm run build", true, [null], contract);
  const coverage = loadTs("src/lib/runtime/phaseTransition.ts").runtimeV2DirectExecuteContractCoverage;
  const end = loadTs("src/store/runtime/executionOutcome.ts").runtimeV2ExecuteTerminalDecision;
  assert.equal(end({ aggregate: state, signal: new AbortController().signal }), null);
  assert.equal(runtime.decideNextCommands(state)[0].payload.arguments.command, "npm test");
  state = executePendingTool(state, { type: "validation.completed", passed: true,
    evidence: [{ id: "test-evidence", kind: "validation", target: "npm test", version: "pass" }],
    presentation: { toolName: "run_command", target: "npm test" } });
  state = providerResult(state, { toolCalls: [{ id: "legacy-desktop", name: "computer_use", arguments: { app_name: "Fixture", actions: "press: Enter" } }] });
  state = executePendingTool(state, { type: "validation.completed", passed: false, failureKind: "assertion_failed",
    evidence: [{ id: "desktop-evidence", kind: "validation", target: "Fixture", version: "fail" }],
    presentation: { toolName: "computer_use", target: "Fixture" } });
  assert.deepEqual(coverage(state).missingValidationIndexes, [2]);
  const terminal = end({ aggregate: state, signal: new AbortController().signal, language: "en" });
  assert.equal(terminal.resultKind, "partial");
  const final = runtime.buildRuntimeV2FinalProjection(state, "final", terminal.resultKind, terminal.resultReason, terminal.finalMarkdown, "en");
  assert.match(final.markdown, /desktop restart remains unverified · Not run · Real desktop validation was not requested/);
  assert.equal(runtime.decideNextCommands(state, terminal)[0].kind, "finalize_turn");
  await assertSingleAcceptanceConclusion(state, terminal);
});

test("a browser pass settles only its declared action and assertion slot", async () => {
  const first = { kind: "browser", url: "http://127.0.0.1:4173", actions: "click: #restart", checks: "text: Ready", expected_outcome: "mouse" };
  const second = { ...first, actions: "press: Enter", expected_outcome: "keyboard" };
  let state = aggregateWithValidation("npm run build", true, ["interaction"], {
    changes: [{ operation: "modify", targets: ["src/main.js"], change: "repair", expected_outcome: "works" }],
    validations: [{ kind: "finite_command", command: "npm run build", expected_outcome: "compiles" }, first, second],
  });
  const coverage = loadTs("src/lib/runtime/phaseTransition.ts").runtimeV2DirectExecuteContractCoverage;
  const validate = (name, pass) => executePendingTool(state, { type: "validation.completed", passed: pass,
    ...(!pass ? { failureKind: "assertion_failed" } : {}),
    evidence: [{ id: name, kind: "validation", target: first.url, version: pass ? "pass" : "fail" }],
    presentation: { toolName: "browser_evaluate", target: first.url } });
  const firstCommand = runtime.decideNextCommands(state)[0];
  assert.equal(firstCommand.payload.arguments.actions, first.actions);
  state = validate("mouse-evidence", true);
  assert.deepEqual(coverage(state).missingValidationIndexes, [2]);
  const secondCommand = runtime.decideNextCommands(state)[0];
  assert.equal(secondCommand.payload.arguments.actions, second.actions);
  assert.notEqual(secondCommand.payload.validationAuthority.contractSlot.slotId, firstCommand.payload.validationAuthority.contractSlot.slotId);
  state = validate("keyboard-evidence", true);
  assert.equal(runtime.decideNextCommands(state)[0].payload.mode, "conclude");
  state = providerResult(state, { visibleText: "The mouse and keyboard checks both passed." });
  const end = loadTs("src/store/runtime/executionOutcome.ts").runtimeV2ExecuteTerminalDecision;
  const terminal = end({ aggregate: state, signal: new AbortController().signal });
  assert.equal(terminal?.resultKind, "success");
  await assertSingleAcceptanceConclusion(state, terminal);
});

test("replayed tool commentary in Execute conclusion remains under the recovery lease", () => {
  let state = aggregateWithValidation("npm test");
  state = providerResult(state, { visibleText: "I will verify the result.", toolCalls: [{ id: "check-again", name: "run_command", arguments: { command: "npm test" } }] });
  state = executePendingTool(state, { type: "validation.completed", passed: true, evidence: [{ id: "check-again-evidence", kind: "validation", target: "npm test", version: "passed" }], presentation: { toolName: "run_command", target: "npm test" } });
  const duplicate = runtime.deriveRuntimeV2ProviderRecoveryWindow(state);
  assert.equal(duplicate?.pressure.reason, "non_novel_evidence");
  assert.equal(duplicate.pressure.occurrence, 1);
  state = providerResult(state, { visibleText: "I will verify the result." });
  assert.equal(runtime.latestRuntimeV2ProviderConclusionText(state), "");
  const repeated = runtime.deriveRuntimeV2ProviderRecoveryWindow(state);
  assert.equal(repeated?.startedAt, duplicate.startedAt);
  assert.equal(repeated.pressure.occurrence, 2);
});

test("a provider cannot omit direct Execute criteria or mutation targets", () => {
  let state = runtime.transition(null, event(null, "turn.admitted", {
    turn: baseTurn,
    strategy: "execute",
    objective: "Repair both independently accepted behaviors",
    constraints: [],
    acceptanceCriteria: [
      "The main behavior works",
      "The toolbar behavior works",
    ],
    acceptanceCriterionIds: ["criterion-main", "criterion-toolbar"],
    acceptanceEvidenceRequirements: ["behavioral", "behavioral"],
  }));
  state = runtime.transition(state, event(state, "run.started", {
    run: baseRun,
    phase: "acting",
  }));
  const mutation = commandFor(state, "execute_tool", "two-target-mutation", {
    toolCallId: "two-target-mutation-call",
    toolName: "apply_patch",
    arguments: { patch: "fixture" },
  });
  state = schedule(state, mutation);
  state = runtime.transition(state, event(state, "tool.completed", {
    run: baseRun,
    idempotencyKey: mutation.idempotencyKey,
    status: "succeeded",
    evidence: [{
      id: "mutation-main",
      kind: "mutation",
      target: "src/main.js",
      version: "main-v2",
    }, {
      id: "mutation-toolbar",
      kind: "mutation",
      target: "src/toolbar.js",
      version: "toolbar-v2",
    }],
  }));
  state = runtime.transition(state, event(state, "phase.changed", {
    run: baseRun,
    phase: "validating",
    reason: "mutation committed",
  }));
  state = providerResult(state, {
    toolCalls: [{
      id: "provider-selected-validation",
      name: "run_command",
      arguments: {
        command: "npm test",
        cwd: ".",
        criterion_ids: "criterion-main",
        target_paths: "src/main.js",
      },
    }],
  });
  const validation = runtime.decideNextCommands(state)[0];
  const validationAuthority = validation.payload.validationAuthority;
  assert.equal(validation.kind, "execute_validation");
  assert.deepEqual(validationAuthority?.criterionIds, [
    "criterion-main",
    "criterion-toolbar",
  ]);
  assert.deepEqual(validationAuthority?.targetPaths, [
    "src/main.js",
    "src/toolbar.js",
  ]);
  assert.equal(
    Object.hasOwn(validation.payload.arguments, "criterion_ids"),
    false,
  );
  assert.equal(
    Object.hasOwn(validation.payload.arguments, "target_paths"),
    false,
  );
  state = executePendingTool(state, {
    type: "validation.completed",
    passed: true,
    evidence: [{
      id: "validation-all",
      kind: "validation",
      target: "npm test",
      version: "passed",
    }],
    presentation: { toolName: "run_command", target: "npm test" },
  });

  assert.equal(
    runtime.runtimeV2DirectExecuteReadyForConclusion(state),
    true,
  );
});

test("a report without an executed effect leaves Execute open for recovery", () => {
  const state = executeAggregate();
  assert.deepEqual(runtime.decideRuntimeV2TerminalOutcome(state, {
    canceled: false,
    mutationCount: 0,
    passedValidationCount: 0,
    hasAcceptanceValidation: false,
    failedValidationCount: 0,
    stalledValidationCount: 0,
    hasProviderConclusion: true,
  }), null);
});

const executionOutcome = loadTs(path.join(
  workspaceRoot,
  "src/store/runtime/executionOutcome.ts",
));

function commandOnlyOutcome(state) {
  return executionOutcome.runtimeV2ExecuteTerminalDecision({
    aggregate: state,
    signal: new AbortController().signal,
  });
}

const commandRequirement = { kind: "requested_operation", channel: "command" };

function operationReceipt(state, command, options = {}) {
  state = providerResult(state, {
    toolCalls: [{
      id: `operation-${++eventCounter}`,
      name: options.name || "run_command",
      arguments: options.arguments || { command, cwd: "." },
    }],
  });
  return executePendingTool(state, {
    type: "tool.completed",
    status: options.status || "succeeded",
    evidence: options.evidence ?? [{
      id: `operation-evidence-${eventCounter}`,
      kind: "tool",
      target: command,
      version: "exit-0",
    }],
    ...(options.failureReasonCode
      ? { failureReasonCode: options.failureReasonCode }
      : {}),
    ...(options.receiptOrigin ? { receiptOrigin: options.receiptOrigin } : {}),
    ...(options.effectKind ? { effectKind: options.effectKind } : {}),
    ...(options.operationName ? { operationName: options.operationName } : {}),
    ...(options.modelContent ? { modelContent: options.modelContent } : {}),
    ...(options.editorConsole ? { editorConsole: options.editorConsole } : {}),
  });
}

test("an exact shell operation excluded by the current restrictions closes honestly without a tool loop", () => {
  const admitted = executeAggregate("observing", [null], { ...commandRequirement, exactCommand: "pwd" }, "Run pwd offline.");
  assert.equal(commandOnlyOutcome(admitted), null);
  const restricted = runtime.replayRuntimeV2Events(admitted.events.map(item => item.type === "turn.admitted"
    ? { ...item, capabilityRestrictions: ["network"] } : item));
  const outcome = commandOnlyOutcome(restricted);
  assert.equal(outcome?.resultKind, "blocked");
  assert.match(outcome.finalMarkdown, /未执行/);
  assert.equal(executionOutcome.runtimeV2ExecuteTerminalDecision({
    aggregate: restricted, signal: AbortSignal.abort(),
  })?.resultKind, "canceled");
  const outcomeFor = (requirement, capabilityRestrictions = ["workspace_write"]) => commandOnlyOutcome(
    runtime.replayRuntimeV2Events(admitted.events.map(item => item.type === "turn.admitted"
      ? { ...item, completionRequirement: requirement, capabilityRestrictions, approvalRequiredCapabilities: ["command"] }
      : item)));
  assert.equal(outcomeFor(commandRequirement)?.resultKind, "blocked");
  assert.equal(outcomeFor(commandRequirement, []), null);
  for (const action of ["git:status", "git:diff"]) {
    const git = { ...commandRequirement, action };
    assert.equal(outcomeFor(git), null);
    assert.equal(outcomeFor(git, ["network"]), null);
    assert.equal(outcomeFor(git, ["workspace_read"])?.resultKind, "blocked");
    assert.equal(outcomeFor({ ...git, exactCommand: "git status" })?.resultKind, "blocked");
  }
});

test("conditional edits can end after current target inspection without fabricating a change", () => {
  const text = "If debug is enabled in config.json turn it off, otherwise leave it unchanged.";
  const requirement = { kind: "workspace_change", conditionalTargets: ["config.json"] };
  const answer = { visibleText: "config.json already has debug set to false. No files changed." };
  const checked = (requirement, options = {}, acceptance = [null]) => operationReceipt(
    executeAggregate("observing", acceptance, requirement, text), "read_file", {
      name: "read_file", arguments: { path: "config.json" }, effectKind: "observation",
      modelContent: '{"debug":false}', evidence: [{ id: "source", kind: "source", target: "config.json", version: "file-v1" }],
      ...options,
    });
  const inspected = checked(requirement);
  assert.equal(commandOnlyOutcome(inspected), null, "the model still decides whether to make a change");
  const done = providerResult(inspected, answer);
  const outcome = commandOnlyOutcome(done);
  assert.equal(outcome?.resultKind, "success");
  assert.equal(outcome.finalMarkdown, answer.visibleText);
  assert.deepEqual(commandOnlyOutcome(runtime.replayRuntimeV2Events(done.events)), outcome);
  assert.deepEqual(runtime.runtimeV2DeliveredWorkspacePaths(done), []);
  for (const state of [
    executeAggregate("observing", [null], requirement, text),
    checked({ kind: "workspace_change" }),
    checked({ ...requirement, conditionalTargets: ["config.json", "other.json"] }),
    checked(requirement, { name: "grep_search", arguments: { query: "debug" } }),
    checked(requirement, { evidence: [] }),
    checked(requirement, { evidence: [{ id: "other", kind: "source", target: "README.md", version: "other-v1" }] }),
    checked(requirement, { receiptOrigin: "replayed" }),
    checked(requirement, {}, ["behavioral"]),
    operationReceipt(checked(requirement), "test", { status: "failed", evidence: [] }),
  ]) assert.equal(commandOnlyOutcome(providerResult(state, answer)), null);
  assert.equal(commandOnlyOutcome(providerResult(inspected, { ...answer,
    diagnostics: [{ code: "output_truncated", message: "truncated", retryable: true }] })), null);
});

test("a Console investigation and a no-tool reply cannot conclude an admitted repair", () => {
  for (const requirement of [{ kind: "workspace_change" }, { kind: "unspecified" }, undefined]) {
    let state = operationReceipt(executeAggregate("observing", [null], requirement, "修复console窗口里的报错"), "read_console", {
      name: "read_console", arguments: { action: "get" },
      evidence: [{ id: "old-incident-receipt", kind: "mutation", target: "read_console", version: null }],
    });
    state = operationReceipt(state, "Assets/Scripts/Runtime/InstancedMeshDrawer.cs", {
      name: "read_file", arguments: { path: "Assets/Scripts/Runtime/InstancedMeshDrawer.cs" },
      evidence: [{ id: "source", kind: "source", target: "Assets/Scripts/Runtime/InstancedMeshDrawer.cs", version: "v1" }],
    });
    state = providerResult(state, { visibleText: "现在继续读取出错的文件。" });
    state = runtime.replayRuntimeV2Events(state.events);
    assert.equal(commandOnlyOutcome(state), null);
    assert.equal(runtime.decideNextCommands(state)[0]?.payload.recoveryPressure?.reason, "non_actionable_response");
    const report = runtime.buildRuntimeV2FinalProjection(state, "fixture-final", "error", "not_repaired");
    assert.doesNotMatch(report.markdown, /已修改.*read_console/);
  }
});

test("an explicitly requested project root check cannot be settled by a passing child command", () => {
  const { resolveRuntimeV2ObjectiveAdmission: admit } = loadTs("src/store/runtime/submissionContext.ts");
  const context = { runtimeRunIntent: "execute", requiredCapabilities: ["command"] };
  const expected = { kind: "requested_operation", channel: "command", exactCommand: "npm test", exactCwd: "." };
  for (const task of ["请在项目根目录运行 `npm test`", "Run `npm test` from the project root.", "From the workspace root, run npm test"]) {
    assert.deepEqual(admit(context, task).completionRequirement, expected);
  }
  assert.equal(admit(context, "Run `echo from the project root`").completionRequirement.exactCwd, undefined);
  assert.equal(admit(context, "Run `npm test`").completionRequirement.exactCwd, undefined);
  for (const [cwd, ok] of [["packages/web", false], ["/other", false], ["/fixture", true], ["./", true]]) {
    const request = providerResult(executeAggregate("observing", [null], expected), {
      toolCalls: [{ id: `check-${++eventCounter}`, name: "run_command", arguments: { command: "npm test", cwd } }],
    });
    const state = executePendingTool(request, { type: "validation.completed", passed: true,
      evidence: [{ id: "test-result", kind: "validation", target: "npm test", version: "exit-0" }] });
    assert.equal(commandOnlyOutcome(providerResult(state, { visibleText: "Checked." }))?.resultKind === "success", ok, cwd);
  }
});

test("an admitted exact command requires its own executed result", () => {
  const requirement = { kind: "requested_operation", channel: "command", exactCommand: "git status" };
  let state = operationReceipt(executeAggregate("observing", [null], requirement), "pwd");
  state = providerResult(state, { visibleText: "Done." });
  assert.equal(commandOnlyOutcome(state), null);
  state = operationReceipt(state, "git status");
  state = providerResult(state, { visibleText: "git status completed." });
  assert.equal(commandOnlyOutcome(state)?.resultKind, "success");
});

test("Pipeline history does not authorize diagnostic targets or replace a fresh same-Editor repair verdict", () => {
  const { runtimeV2EditorConsoleEvidence, runtimeV2EditorDiagnosticScope } = loadTs("src/lib/runtime/editorConsoleEvidence.ts");
  const { verifiedUnityConsoleRepair } = loadTs("src/lib/runtime/unityCompilation.ts");
  const { ensureVersionedReadFileResultForModel } = loadTs("src/lib/readFileWindow.ts");
  const { runtimeV2ToolPreExecutionReceipt } = loadTs("src/store/runtime/executionToolGateReceipt.ts");
  const path = "Assets/Tests/BreakoutTests.cs";
  const asmdef = "Assets/Tests/Tests.asmdef";
  const binding = { instanceId: "unity-official-mcp:21", editorPid: 21, editorVersion: "6000.6.5f1" };
  const initialSampleAt = Date.parse("2026-11-27T07:01:01.000Z");
  const initial = runtimeV2EditorConsoleEvidence({ workspace: baseTurn.workspaceKey, binding, args: {}, result: {
    success: true, data: {
      items: Array.from({ length: 10 }, (_, idx) => ({ type: "Error", message: `${path}(${idx + 1},5): error CS0246: Missing type.` })),
      total: 10, cursor: 0, truncated: false,
      consoleEvidence: { rowSource: "retained", retainedErrors: 10, retainedWarnings: 0, retainedWindowComplete: true },
      groundTruth: { ageMs: 60, sampledUtc: new Date(initialSampleAt).toISOString(), consoleErrors: 2, consoleWarnings: 0, compiling: false, compilationFailed: true },
    },
  } });
  assert.deepEqual(initial.diagnostics, []);
  assert.equal(initial.retainedDiagnostics.length, 10);
  assert.equal(initial.pipeline.live.errors, 2);
  assert.equal(initial.complete, false);
  const console = (state, evidence) => operationReceipt(state, "unity_official_mcp_console", {
    name: "unity_official_mcp_console", arguments: {}, effectKind: "observation", evidence: [], editorConsole: evidence,
  });
  let state = console(executeAggregate("observing", [null], { kind: "workspace_change", editorDiagnostics: true }), initial);
  assert.deepEqual(runtimeV2EditorDiagnosticScope(state).diagnostics, []);
  const hash = char => `sha256-${char.repeat(64)}`;
  const read = (previous, char) => operationReceipt(previous, path, { name: "read_file", arguments: { path },
    modelContent: ensureVersionedReadFileResultForModel(path, "class BreakoutTests {}", hash(char)),
    evidence: [{ id: `exact-tests-source-${char}`, kind: "source", target: path, version: hash(char) }],
  });
  const source = read(state, "a");
  const write = (previous, char) => operationReceipt(previous, asmdef, {
    name: "write_file", arguments: { path: asmdef, content: "fixed references" }, effectKind: "workspace_change",
    evidence: [{ id: `asmdef-${char}`, kind: "mutation", target: asmdef, version: hash(char) }],
  });
  const check = (previous, char, change) => {
    const command = runtime.decideNextCommands(previous, { checkUnityCompilation: true })[0];
    assert.equal(command.payload.target, asmdef, "retained paths cannot widen the compiler check");
    previous = schedule(previous, command);
    return runtime.transition(previous, event(previous, "tool.completed", { run: baseRun, idempotencyKey: command.idempotencyKey,
      status: change.status === "failed" ? "failed" : "succeeded", evidence: [], modelContent: JSON.stringify({
        status: "passed", projectRoot: ".", editor: "connected", editorPid: binding.editorPid, editorVersion: binding.editorVersion,
        kind: "csharp", targets: [{ path: asmdef, version: hash(char) }], ...change,
      }),
    }));
  };
  const compiled = write(source, "b");
  const closed = { ...initial.pipeline.live, errors: 0, compilationFailed: false, sampledAt: initialSampleAt + 5_000 };
  assert.equal(verifiedUnityConsoleRepair(check(compiled, "b", {})), null);
  assert.equal(verifiedUnityConsoleRepair(check(compiled, "b", { postCompileConsole: { ...closed, ageMs: 2_001 } })), null);
  assert.equal(verifiedUnityConsoleRepair(check(compiled, "b", { postCompileConsole: closed, editorPid: 23 })), null);
  assert.equal(verifiedUnityConsoleRepair(check(compiled, "c", { postCompileConsole: closed })), null);
  const noSource = check(write(state, "b"), "b", { postCompileConsole: closed });
  assert.equal(verifiedUnityConsoleRepair(noSource), null);
  const { runtimeV2ExecutionEditorGuidance } = loadTs("src/store/runtime/executionEditorGuidance.ts");
  assert.match(runtimeV2ExecutionEditorGuidance(noSource, new Set(["unity_cli_console"])).instruction, /before the edit/);
  const search = operationReceipt(state, path, { name: "grep_search", arguments: { pattern: "BreakoutTests" },
    modelContent: ensureVersionedReadFileResultForModel(path, "class BreakoutTests {}", hash("a")),
    evidence: [{ id: "grep-hit", kind: "source", target: path, version: hash("a") }],
  });
  assert.equal(verifiedUnityConsoleRepair(check(write(search, "b"), "b", { postCompileConsole: closed })), null);
  const failed = check(compiled, "b", { status: "failed", postCompileConsole: closed });
  assert.equal(verifiedUnityConsoleRepair(failed), null);
  const shellGate = (aggregate, commandLine) => {
    const checkpoint = runtime.createRuntimeV2Checkpoint({ revision: aggregate.nextSequence, aggregate, updatedAt: aggregate.updatedAt });
    const args = { command: commandLine };
    return runtimeV2ToolPreExecutionReceipt({
      ports: { get: () => ({ runtimeV2Checkpoints: { [baseTurn.turnId]: checkpoint } }),
        context: { turnId: baseTurn.turnId, runWorkspace: baseTurn.workspaceKey }, live: { messages: [] }, logStoreEvent() {} },
      command: { run: baseRun, kind: "execute_tool", phase: "acting", idempotencyKey: "unity-state-check",
        payload: { toolName: "run_command", arguments: args } }, toolName: "run_command", args, target: commandLine,
    });
  };
  assert.equal(shellGate(state, "ps aux | grep Unity")?.failureReasonCode, "unity_editor_status_requires_bound_probe");
  assert.equal(shellGate(failed, "sleep 15 && stat Tests.csproj")?.failureReasonCode, "unity_compilation_already_failed");
  assert.equal(shellGate(failed, "unity --version"), null);
  const verified = check(compiled, "b", { postCompileConsole: closed });
  assert.equal(verifiedUnityConsoleRepair(runtime.replayRuntimeV2Events(verified.events))?.receipts.length, 1);
  const cached = runtime.replayRuntimeV2Events(verified.events.map(item =>
    item.sequence === verified.nextSequence - 1 ? { ...item, receiptOrigin: "replayed" } : item));
  assert.equal(verifiedUnityConsoleRepair(cached), null);
  const outdated = runtime.replayRuntimeV2Events(verified.events.map(item =>
    item.sequence >= compiled.nextSequence - 1 ? { ...item, at: item.at + closed.sampledAt } : item));
  assert.equal(verifiedUnityConsoleRepair(outdated), null, "a cached clean sample before the write cannot verify it");
  const restarted = console(verified, { ...initial, instanceId: "unity-cli:23", editorPid: 23,
    pipeline: { ...initial.pipeline, live: closed } });
  assert.equal(verifiedUnityConsoleRepair(restarted), null);
  assert.equal(runtimeV2EditorDiagnosticScope(restarted).editorPid, 23);
  assert.equal(runtime.decideNextCommands(restarted, { checkUnityCompilation: true })[0]?.payload.toolName, "unity_compile_project");
  const newFailure = console(restarted, { ...initial, instanceId: "unity-cli:23", editorPid: 23,
    pipeline: { ...initial.pipeline, live: { ...initial.pipeline.live, sampledAt: closed.sampledAt + 1_000 } } });
  const corrected = write(read(newFailure, "d"), "e");
  assert.equal(verifiedUnityConsoleRepair(check(corrected, "e", { postCompileConsole: closed })), null);
  const correctedCheck = check(corrected, "e", { editorPid: 23, postCompileConsole: { ...closed, sampledAt: closed.sampledAt + 2_000 } });
  assert.equal(verifiedUnityConsoleRepair(correctedCheck)?.receipts.length, 1);
  const later = console(check(compiled, "b", {}), { ...initial, instanceId: "unity-cli:21",
    pipeline: { ...initial.pipeline, live: closed } });
  assert.equal(verifiedUnityConsoleRepair(later)?.receipts.length, 1);

  const { runtimeV2OfficialConsoleEvidence } = loadTs("src/lib/runtime/editorConsoleEvidence.ts");
  const { hasPendingDirectExecutionWork } = loadTs("src/lib/runtime/executeEvidence.ts");
  const observed = (entries, sample, session = "same-session") => runtimeV2OfficialConsoleEvidence(
    baseTurn.workspaceKey, binding, { entries, session, counts: { error: 1, warn: 0 }, reset: false, dropped: false,
      groundTruth: { ageMs: sample.ageMs, sampledUtc: new Date(sample.sampledAt).toISOString(),
        consoleErrors: sample.errors, consoleWarnings: 0, compiling: sample.compiling, compilationFailed: sample.compilationFailed } });
  const rows = [{ level: "error", message: `${path}(8,3): error CS1002: missing token.` }];
  const notes = (prior, targets) => operationReceipt(prior, "update_tasks", { name: "update_tasks", effectKind: "observation",
    evidence: [], arguments: { tasks: [{ id: "repair", title: "Correct declarations", kind: "change",
      status: "in_progress", ...(targets ? { targets } : {}) }] } });
  // A versioned source read can precede a status-only observation. A
  // later get carries hints, and the other adapter observes the same PID.
  const prior = read(executeAggregate("acting", [null], { kind: "workspace_change", editorDiagnostics: true }), "a");
  const status = console(prior, observed([], initial.pipeline.live));
  const diagnosed = console(status, observed(rows, initial.pipeline.live));
  const before = check(write(notes(diagnosed), "b"), "b", {});
  assert.equal(verifiedUnityConsoleRepair(before), null);
  assert.equal(hasPendingDirectExecutionWork(before), true);
  const current = observed(rows, closed);
  const verifiedRepair = runtime.replayRuntimeV2Events(console(before, { ...current, instanceId: "unity-cli:21" }).events);
  assert.equal(verifiedUnityConsoleRepair(verifiedRepair)?.receipts.length, 1);
  assert.equal(hasPendingDirectExecutionWork(verifiedRepair), false);
  assert.equal(runtime.decideRuntimeV2ExecutePhaseTransition(verifiedRepair, { isMutationToolName: () => false }), null);
  assert.equal(commandOnlyOutcome(providerResult(verifiedRepair, { visibleText: "The current Editor check passed." }))?.resultKind, "success");
  assert.equal(verifiedUnityConsoleRepair(console(before, observed(rows, closed, "replacement-session"))), null);
  assert.equal(verifiedUnityConsoleRepair(console(before, observed(rows, { ...closed, compiling: true }))), null);
  assert.equal(verifiedUnityConsoleRepair(console(before, observed(rows, { ...closed, errors: 1 }))), null);
  assert.equal(verifiedUnityConsoleRepair(console(before, observed(rows, { ...closed, sampledAt: initialSampleAt }))), null);
  assert.equal(verifiedUnityConsoleRepair(operationReceipt(before, "unity_cli_console", { name: "unity_cli_console",
    arguments: {}, effectKind: "observation", evidence: [], receiptOrigin: "replayed", editorConsole: current })), null);
  const extraTarget = console(check(write(notes(diagnosed, ["Assets/Other.cs"]), "b"), "b", {}), current);
  assert.equal(hasPendingDirectExecutionWork(extraTarget), true);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(extraTarget), false);
  assert.equal(hasPendingDirectExecutionWork(notes(verifiedRepair)), true, "a revised list can request more work");
  assert.equal(verifiedUnityConsoleRepair(write(verifiedRepair, "c")), null);

  const { runtimeV2UnityPlayModeBindingForCommand, runtimeV2UnityPlayModeUnavailable } = loadTs("src/lib/runtime/unityPlayMode.ts");
  const filter = "Example.Acceptance.ArenaFixture";
  const cases = [`${filter}.Spawn`, `${filter}.Reset`];
  const discovery = { status: "discovered", suites: [{ filter, cases }] };
  const needsTest = console(check(write(notes(diagnosed), "b"), "b", { playMode: discovery }), current);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(needsTest), false);
  assert.equal(runtime.decideRuntimeV2ExecutePhaseTransition(needsTest, { isMutationToolName: () => false })?.to, "validating",
    "an Editor pass must still allow separately required tests to run");
  const validate = current => runtime.transition(current, event(current, "phase.changed", {
    run: baseRun, phase: "validating", reason: "mutation_committed",
  }));
  const testing = validate(check(compiled, "b", { postCompileConsole: closed, playMode: discovery }));
  const checkCase = runtime.decideNextCommands(runtime.replayRuntimeV2Events(testing.events))[0];
  assert.equal(checkCase.kind, "execute_validation");
  assert.equal(checkCase.payload.arguments.command, `unity test . --mode PlayMode --filter ${filter}`);
  assert.deepEqual(checkCase.payload.validationAuthority.expectedTestCaseNames, cases);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(testing), false);
  assert.equal(runtimeV2UnityPlayModeBindingForCommand(testing, checkCase), undefined, "requires a scheduled check");
  const checking = schedule(testing, checkCase);
  assert.deepEqual(runtimeV2UnityPlayModeBindingForCommand(checking, checkCase)?.expectedVersions, { [asmdef]: hash("b") });
  const authority = checkCase.payload.validationAuthority;
  const settleTest = (passed, failure = {}) => runtime.transition(checking, event(checking, "validation.completed", {
    run: baseRun, idempotencyKey: checkCase.idempotencyKey, passed, authority,
    ...runtime.deriveRuntimeV2ValidationBoundary(checking, authority.targetPaths),
    evidence: [{ id: "Editor runner verdict", kind: "validation", target: checkCase.payload.arguments.command, version: "verified" }],
    presentation: { toolName: "run_command", target: checkCase.payload.arguments.command }, ...failure,
  }));
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(settleTest(false)), false);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(settleTest(true)), false, "tests alone cannot replace the fresh post-test Console");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(settleTest(true, { postPlayModeConsole: { ...closed, errors: 1 } })), false);
  const settled = settleTest(true, { postPlayModeConsole: closed });
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(runtime.replayRuntimeV2Events(settled.events)), true);
  const restartedAfterTests = console(settled, { ...initial, instanceId: "unity-cli:23", editorPid: 23,
    pipeline: { ...initial.pipeline, live: { ...closed, sampledAt: closed.sampledAt + 1_000 } } });
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(restartedAfterTests), false, "a different Editor cannot reuse the original test receipt");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(check(write(settled, "d"), "d", {
    postCompileConsole: closed, playMode: discovery,
  })), false, "the old test pass cannot verify newly compiled bytes");
  const unavailable = settleTest(false, { failureKind: "not_executed", evidence: [] });
  const blockedAt = runtimeV2UnityPlayModeUnavailable(unavailable)?.sequence;
  assert.ok(blockedAt && blockedAt < unavailable.events.at(-1).sequence);
  const requestId = "retry-playmode";
  const paused = runtime.transition(unavailable, event(unavailable, "run.paused", { run: baseRun, blocker: {
    requestId, reasonCode: "unity_editor_verification_pending", evidenceSequence: blockedAt, options: ["recheck", "stop"], message: "Verify tests again",
  } }));
  const choice = runtime.transition(paused, event(paused, "run.decision_recorded", { run: baseRun, requestId, choice: "recheck" }));
  const resumed = runtime.transition(choice, event(choice, "run.resumed", { run: baseRun, requestId }));
  assert.equal(runtime.decideNextCommands(resumed, { checkUnityCompilation: true })[0].payload.target, asmdef, "recheck refreshes the compilation and test discovery");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(check(compiled, "b", { postCompileConsole: closed, playMode: {
    status: "discovered", suites: [],
  } })), true, "compile-only remains valid when the Editor identifies no applicable PlayMode tests");
});

test("Unity repair observes the current compiler, diagnoses assembly references and verifies the newest edit", () => {
  const { runtimeV2UnityCompilerDecision, runtimeV2UnityRepairContext, runtimeV2UnityRepairPayloadForCommand } = loadTs("src/lib/runtime/unityRepairLoop.ts");
  const { verifiedUnityConsoleRepair } = loadTs("src/lib/runtime/unityCompilation.ts");
  const { runtimeV2EvidenceVersion } = loadTs("src/lib/runtime/evidenceVersion.ts");
  const binding = { instanceId: "unity-official-mcp:21", editorVersion: "6000.6.5f1", editorPid: 21 };
  const path = "Assets/Scripts/Paddle.cs";
  const historical = "Assets/Tests/History.cs";
  const nextPath = "Assets/Tests/BreakoutTests.cs";
  const asmdef = "Assets/Scripts/Breakout.asmdef";
  const hash = value => `sha256-${value.repeat(64)}`;
  const sample = { ageMs: 10, sampledAt: 1000, compiling: false, compilationFailed: true, errors: 2, warnings: 0 };
  const observe = (previous, owner, live = sample) => operationReceipt(previous, "Console", {
    name: "unity_official_mcp_console", arguments: {}, effectKind: "observation", evidence: [],
    editorConsole: { ...owner, complete: false, diagnostics: [],
      retainedDiagnostics: [{ kind: "csharp", path: historical, code: "CS0246" }],
      pipeline: { retainedWindowComplete: false, live } },
  });
  const command = previous => runtime.decideNextCommands(previous, { checkUnityCompilation: true })[0];
  const settle = (previous, dispatched, result, status = "succeeded") => {
    const queued = schedule(previous, dispatched);
    return runtime.transition(queued, event(queued, "tool.completed", { run: baseRun, idempotencyKey: dispatched.idempotencyKey,
      status, evidence: [], modelContent: JSON.stringify(result) }));
  };
  const compilerResult = (targets, diagnostics = [], extra = {}) => ({ kind: "csharp", projectRoot: ".", editor: "connected",
    editorPid: 21, editorVersion: binding.editorVersion, status: diagnostics.length ? "failed" : "passed", targets, diagnostics, ...extra });
  const diagnostic = (file, code) => ({ file, code, line: 2, column: 19, message: "Assembly reference unavailable." });
  const write = (previous, version) => operationReceipt(previous, asmdef, { name: "replace_in_file", arguments: { path: asmdef },
    effectKind: "workspace_change", evidence: [{ id: `edit-${version}`, kind: "mutation", target: asmdef, version: hash(version) }] });

  let state = observe(executeAggregate("observing", [null], { kind: "workspace_change", editorDiagnostics: true }), binding);
  const baseline = command(state);
  assert.equal(baseline.payload.runtimeOwnedUnityBaselineCompile, true);
  assert.deepEqual(baseline.payload.sourcePaths, [historical]);
  assert.equal(runtimeV2UnityRepairPayloadForCommand(state, baseline), undefined, "must be durably scheduled before executing");
  assert.equal(runtimeV2UnityRepairPayloadForCommand(schedule(state, baseline), baseline).editorPid, binding.editorPid);
  assert.equal(runtimeV2UnityRepairPayloadForCommand(schedule(state, baseline), { ...baseline,
    payload: { ...baseline.payload, sourcePaths: [path] } }), undefined, "cannot mutate a queued command's exact scope");
  state = settle(state, baseline, compilerResult([{ path: historical, version: hash("a") }], [diagnostic(path, "CS0234")]));
  const originalDecision = runtimeV2UnityCompilerDecision(state);
  assert.ok(originalDecision?.key);
  assert.equal(originalDecision.repeated, false);
  assert.equal(verifiedUnityConsoleRepair(state), null, "a baseline diagnosis does not verify a repair");
  const assembly = command(state);
  assert.equal(assembly.payload.toolName, "unity_inspect_assemblies");
  assert.deepEqual(assembly.payload.sourcePaths, [path], "the live compiler, not its retained Console hint, selects the scope");
  const report = { complete: true, sources: [{ path, assembly: { name: "Breakout", path: asmdef, predefined: false,
    references: [{ reference: "UnityEngine.InputSystem", status: "missing", candidate: { name: "Unity.InputSystem" } }] } }] };
  state = settle(state, assembly, report);
  assert.deepEqual(runtimeV2UnityRepairContext(runtime.replayRuntimeV2Events(state.events)).assemblyReport.report, report);
  state = observe(state, binding, { ...sample, sampledAt: 2000 });
  assert.equal(command(state), undefined, "an unchanged sample cannot repeat either operation");

  for (const pattern of ["**/InputSystem.dll", "Packages/com.unity.inputsystem/**"]) {
    state = providerResult(state, { toolCalls: [{ id: `glob-${pattern}`, name: "glob_search", arguments: { pattern } }] });
    state = executePendingTool(state, { type: "tool.completed", status: "succeeded", effectKind: "observation",
      evidence: [{ id: `empty-${pattern}`, kind: "source", target: pattern, version: runtimeV2EvidenceVersion([]) }],
      presentation: { toolName: "glob_search", target: pattern }, modelContent: "TOOL_RESULT_EMPTY" });
  }
  assert.ok(runtime.deriveRuntimeV2ProviderRecoveryPressure(state)?.occurrence >= 2, "empty searches cannot renew the recovery lease");
  assert.equal(command(state), undefined);

  state = write(state, "b");
  const firstCheck = command(state);
  assert.equal(firstCheck.payload.runtimeOwnedUnityCompile, true);
  assert.equal(runtimeV2UnityRepairContext(state).assemblyReport, undefined, "a new mutation invalidates previous diagnosis");
  const sameFault = settle(state, firstCheck, compilerResult([{ path: asmdef, version: hash("b") }], [
    { ...diagnostic(path, "CS0234"), line: 5, column: 12 },
  ]), "failed");
  assert.deepEqual(runtimeV2UnityCompilerDecision(runtime.replayRuntimeV2Events(sameFault.events)), {
    key: originalDecision.key, repeated: true,
  }, "moving the source line or rechecking newer bytes does not change the actual failed finding");
  let repeatedDiscovery = settle(sameFault, command(sameFault), report);
  for (const [pattern, line] of [["first declaration query", 5], ["equivalent declaration query", 5], ["new candidate query", 12]]) {
    repeatedDiscovery = providerResult(repeatedDiscovery, { toolCalls: [{ id: pattern, name: "grep_search", arguments: { query: pattern } }] });
    repeatedDiscovery = executePendingTool(repeatedDiscovery, { type: "tool.completed", status: "succeeded", effectKind: "observation",
      evidence: [{ id: pattern, kind: "source", target: pattern, version: runtimeV2EvidenceVersion([{ path, line }]) }],
      presentation: { toolName: "grep_search", target: pattern }, modelContent: `query: ${pattern}\n${path}:${line}` });
  }
  assert.ok(runtime.deriveRuntimeV2ProviderRecoveryPressure(repeatedDiscovery)?.occurrence >= 2,
    "equivalent searches and further uninspected candidates do not renew progress");
  assert.equal(runtime.deriveRuntimeV2ProviderRecoveryPressure(repeatedDiscovery)?.reason, "non_novel_evidence",
    "a successful discovery that does not renew the clock is still a successful tool");
  const unavailable = settle(state, firstCheck, { status: "unavailable", kind: "csharp" }, "failed");
  assert.equal(command(unavailable), undefined, "interruption keeps the committed edit pending verification");
  assert.equal(runtimeV2UnityRepairContext(unavailable).diagnostic, undefined, "interruption is not a compiler diagnostic");
  const pending = { requestId: "verify-committed-edit", reasonCode: "unity_editor_verification_pending",
    evidenceSequence: unavailable.events.at(-1).sequence, message: "Editor not ready.", options: ["recheck", "stop"] };
  const paused = runtime.transition(unavailable, event(unavailable, "run.paused", { run: baseRun, blocker: pending }));
  const recorded = runtime.transition(paused, event(paused, "run.decision_recorded", { run: baseRun,
    requestId: pending.requestId, choice: "recheck" }));
  const resumed = runtime.transition(recorded, event(recorded, "run.resumed", { run: baseRun, requestId: pending.requestId }));
  assert.equal(command(resumed).payload.mutationSequence, firstCheck.payload.mutationSequence, "resume verifies the existing edit without applying it twice");
  const newerEditor = observe(unavailable, { ...binding, instanceId: "unity-cli:23", editorPid: 23 });
  assert.equal(command(newerEditor).payload.mutationSequence, firstCheck.payload.mutationSequence,
    "a verified replacement Editor reopens the pending compile at the same edit");
  const stopped = runtime.transition(paused, event(paused, "run.decision_recorded", { run: baseRun,
    requestId: pending.requestId, choice: "stop" }));
  assert.equal(runtime.tryTransition(stopped, event(stopped, "run.resumed", { run: baseRun, requestId: pending.requestId })).disposition, "rejected");
  assert.equal(command(stopped), undefined, "manual stop cannot schedule a retry");
  state = settle(state, firstCheck, compilerResult([{ path: asmdef, version: hash("b") }], [diagnostic(nextPath, "CS0246")]), "failed");
  assert.notEqual(runtimeV2UnityCompilerDecision(state).key, originalDecision.key);
  assert.equal(runtimeV2UnityCompilerDecision(state).repeated, false);
  assert.equal(verifiedUnityConsoleRepair(state), null);
  assert.deepEqual(command(state).payload.sourcePaths, [nextPath], "the new compiler errors drive the next diagnosis");
  state = settle(state, command(state), { complete: false, sources: [] });
  state = write(state, "c");
  state = settle(state, command(state), compilerResult([{ path: asmdef, version: hash("c") }], [], {
    postCompileConsole: { ...sample, sampledAt: 3000, errors: 0, compilationFailed: false },
  }));
  assert.equal(command(state), undefined);
  assert.equal(verifiedUnityConsoleRepair(runtime.replayRuntimeV2Events(state.events))?.receipts.length, 1);

  let interrupted = observe(executeAggregate("observing", [null], { kind: "workspace_change", editorDiagnostics: true }), binding);
  interrupted = settle(interrupted, command(interrupted), { status: "unavailable", kind: "csharp" }, "failed");
  assert.equal(command(interrupted), undefined, "an unavailable result does not loop automatically");
  const recheck = "unity-baseline-recheck";
  interrupted = runtime.transition(interrupted, event(interrupted, "run.paused", { run: baseRun,
    blocker: { requestId: recheck, reasonCode: "recovery_stalled", evidenceSequence: interrupted.events.at(-1).sequence,
      message: "Check the Editor connection.", options: ["recheck", "stop"] } }));
  assert.equal(command(interrupted), undefined);
  interrupted = runtime.transition(interrupted, event(interrupted, "run.decision_recorded", { run: baseRun, requestId: recheck, choice: "recheck" }));
  interrupted = runtime.transition(interrupted, event(interrupted, "run.resumed", { run: baseRun, requestId: recheck }));
  assert.equal(command(interrupted).payload.runtimeOwnedUnityBaselineCompile, true);
  const reconnected = observe(interrupted, { ...binding, instanceId: "unity-cli:23", editorPid: 23 });
  assert.equal(command(reconnected).payload.editorPid, 23, "a new bound Editor opens a new diagnostic boundary");

  const toolOnly = write(executeAggregate("observing", [null], { kind: "workspace_change" }), "d");
  const toolCheck = command(toolOnly);
  const afterWrongVersion = settle(toolOnly, toolCheck,
    compilerResult([{ path: asmdef, version: hash("e") }], [diagnostic(path, "CS0234")]), "failed");
  assert.equal(command(afterWrongVersion), undefined, "a failed result for other file bytes cannot trigger inspection");
  const afterNativeFailure = settle(toolOnly, toolCheck,
    compilerResult([{ path: asmdef, version: hash("d") }], [diagnostic(path, "CS0234")]), "failed");
  assert.deepEqual(command(afterNativeFailure).payload.sourcePaths, [path], "an exact post-write compiler result needs no Console prerequisite");
});

test("Console repairs need verified C# and Shader results for the original targets and final versions", () => {
  const { runtimeV2EditorConsoleEvidence } = loadTs("src/lib/runtime/editorConsoleEvidence.ts");
  const { verifiedUnityConsoleRepair } = loadTs("src/lib/runtime/unityCompilation.ts");
  const script = "Assets/Draw.cs", shader = "Assets/Facet.shader";
  const instanceId = "fixture@editor", editorVersion = "2022.3.62t16";
  const entries = [`${script}(12,5): error CS1002: ; expected`, `Shader error in 'Custom/Facet': missing include at ${shader}(4)`];
  const scope = runtimeV2EditorConsoleEvidence({ workspace: baseTurn.workspaceKey, binding: { instanceId, editorVersion },
    args: { action: "get", page_size: 100 }, result: { success: true, data: { truncated: false, total: 2, items: entries } } });
  assert.deepEqual(scope.diagnostics.map(item => [item.kind, item.path]), [["csharp", script], ["shader_import", shader]]);
  let state = operationReceipt(executeAggregate("observing", [null], { kind: "workspace_change", editorDiagnostics: true }, "修复console窗口里的报错"),
    "unity_mcp_console", { name: "unity_mcp_console", arguments: {}, effectKind: "observation", editorConsole: scope });
  const write = (current, target, hash) => operationReceipt(current, target, {
    name: "write_file", arguments: { path: target, content: "fixed" }, effectKind: "workspace_change",
    evidence: [{ id: `${target}-${hash}`, kind: "mutation", target, version: `sha256-${hash.repeat(64)}` }],
  });
  const check = (current, kind, target, hash, override = {}) => {
    const command = runtime.decideNextCommands(current, { checkUnityCompilation: true })[0];
    assert.equal(command.payload.editorCheckKind, kind);
    current = schedule(current, command);
    return runtime.transition(current, event(current, "tool.completed", { run: baseRun, idempotencyKey: command.idempotencyKey,
      status: "succeeded", evidence: [], modelContent: JSON.stringify({ status: "passed", editor: "connected", editorInstanceId: instanceId,
        editorVersion, kind, targets: [{ path: target, version: `sha256-${hash.repeat(64)}` }], ...override }) }));
  };
  state = check(write(state, script, "a"), "csharp", script, "a");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), false);
  const include = "Assets/Facet.hlsl";
  const { ensureVersionedReadFileResultForModel } = loadTs("src/lib/readFileWindow.ts");
  const withInclude = write(state, include, "d");
  assert.equal(runtime.decideNextCommands(withInclude, { checkUnityCompilation: true })[0].payload.shaderImportTargets, undefined);
  const shaderHash = `sha256-${"e".repeat(64)}`;
  const ownerRead = operationReceipt(withInclude, shader, { name: "read_file", arguments: { path: shader },
    modelContent: ensureVersionedReadFileResultForModel(shader, 'Shader "Custom/Facet" {\n#include "Facet.hlsl"\n}', shaderHash),
    evidence: [{ id: "exact-shader-include-owner", kind: "source", target: shader, version: shaderHash }],
  });
  assert.deepEqual(runtime.decideNextCommands(ownerRead, { checkUnityCompilation: true })[0].payload.shaderImportTargets, [shader]);
  const includePass = check(ownerRead, "shader_import", shader, "e", { importedPaths: [shader],
    targets: [{ path: include, version: `sha256-${"d".repeat(64)}` }, { path: shader, version: shaderHash }] });
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(includePass), true);
  const shaderWrite = write(state, shader, "b");
  const wrong = check(shaderWrite, "shader_import", shader, "b", { editorVersion: "6000.0.0f1" });
  assert.equal(verifiedUnityConsoleRepair(wrong), null);
  const stale = check(shaderWrite, "shader_import", shader, "a");
  assert.equal(verifiedUnityConsoleRepair(stale), null);
  state = check(shaderWrite, "shader_import", shader, "b");
  assert.equal(verifiedUnityConsoleRepair(state).receipts.length, 2);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), true);
  const finished = providerResult(state, { visibleText: "两类报错已修复，编译和导入均通过。" });
  assert.equal(commandOnlyOutcome(finished)?.resultKind, "success");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(write(state, shader, "c")), false);
  const report = runtime.buildRuntimeV2FinalProjection(finished, "fixture-final", "success", "verified");
  assert.match(report.markdown, /C# 编译通过/);
  assert.match(report.markdown, /Shader 导入通过/);
});

test("ordinary Execute delegates two separate versioned diagnostic branches while the parent keeps C#", () => {
  const { deriveProactiveCollaboration } = loadTs("src/store/runtime/proactiveSubagents.ts");
  const { formatReadFileWindowForModel, ensureVersionedReadFileResultForModel } = loadTs("src/lib/readFileWindow.ts");
  const script = "Assets/Draw.cs", first = "Assets/Sky.shader", second = "Assets/Water.shader";
  const scope = { instanceId: "fixture@editor", editorVersion: "2022.3.62t16", complete: true,
    diagnostics: [{ kind: "csharp", path: script }, { kind: "shader_import", path: first }, { kind: "shader_import", path: second }] };
  let state = operationReceipt(executeAggregate("observing", [null], { kind: "workspace_change", editorDiagnostics: true }), "unity_mcp_console", {
    name: "unity_mcp_console", arguments: {}, effectKind: "observation", editorConsole: scope,
  });
  for (const [path, include, hash] of [[first, "Sky.hlsl", "1"], [second, "Water.hlsl", "2"]]) {
    const version = `sha256-${hash.repeat(64)}`;
    const content = `Shader "Custom/${hash}" {\n#include "${include}"\n}\n`;
    state = operationReceipt(state, path, { name: "read_file", arguments: { path },
      modelContent: ensureVersionedReadFileResultForModel(path, formatReadFileWindowForModel(path, content), version),
      evidence: [{ id: hash, kind: "source", target: path, version }],
    });
  }
  const policy = { preference: "preferred", capacity: 2, requestMode: "parallel", workspace: baseTurn.workspaceKey, now: 1 };
  for (const path of [first, second]) {
    const collaboration = deriveProactiveCollaboration({ ...policy, state });
    assert.ok(collaboration?.candidate, `${path}: ${JSON.stringify(collaboration)}`);
    const candidate = collaboration.candidate;
    assert.deepEqual(candidate.allowedPaths, [path]);
    const spawnId = `propose-${path}`;
    state = providerResult(state, { toolCalls: [{ id: spawnId, name: "spawn_subagent", arguments: {
      task_kind: "review", objective: "Trace this shader's exact diagnostic and suggest a minimal fix.",
      required_paths: path, evidence_refs: candidate.primaryEvidence[0].id,
      success_criteria: "Return a cause and exact source evidence.", parent_work: `Fix the C# error in ${script}.`,
    } }] });
    const command = runtime.decideNextCommands(state, { subagentPreference: "preferred", subagentCapacity: 2,
      subagentRequestMode: "parallel", proactiveCollaboration: collaboration })[0];
    assert.equal(command.kind, "schedule_subagents");
    assert.equal(command.payload.toolCallId, spawnId);
    state = schedule(state, command);
    const { jobs } = runtime.scheduleRuntimeV2Subagents({ parentRun: baseRun, candidates: [{ ...candidate, sourceToolCallId: spawnId }],
      existingJobs: state.subagents, maxActiveJobs: 2, requestedAt: state.updatedAt, nextId: () => path });
    state = runtime.transition(state, event(state, "subagents.scheduled", { run: baseRun, jobs, maxActiveSubagents: 2 }));
    state = runtime.transition(state, event(state, "command.completed", { run: baseRun, idempotencyKey: command.idempotencyKey, status: "succeeded" }));
  }
  assert.equal(deriveProactiveCollaboration({ ...policy, state }).reason, "slots_in_use");
  const next = runtime.decideNextCommands(state, { subagentPreference: "preferred", subagentCapacity: 2, subagentRequestMode: "parallel" })[0];
  assert.equal(next.kind, "request_model");
  assert.equal(next.payload.activeSubagents.length, 2);
  const tryWait = (args) => runtime.decideNextCommands(providerResult(state, { toolCalls: [{
    id: `wait-${++eventCounter}`, name: "wait_subagents", arguments: args,
  }] }))[0];
  const handle = state.subagents[0].scopeKey;
  assert.equal(tryWait({ subagent_ids: handle }).payload.optionalJoinRejected, true);
  assert.deepEqual(tryWait({ subagent_ids: handle, dependency: "The affected Shader include must be identified before editing it." }).payload.jobIds, [first]);
  const { recordRuntimeV2JoinedChildAnchor } = loadTs("src/store/runtime/executionSubagentJoin.ts");
  const live = { messages: [] };
  const used = [];
  for (const original of state.subagents) {
    const job = { ...original, status: "completed" };
    for (const phase of ["request_opened", "first_token", "closed"]) {
      state = runtime.transition(state, event(state, "subagent.telemetry", { run: baseRun, telemetry: { jobId: job.id, phase, at: state.updatedAt + 1 } }));
    }
    const cited = { id: `child-proof-${used.length}`, kind: "subagent", target: job.allowedPaths[0], version: `sha256-${"b".repeat(64)}` };
    const uncited = { ...cited, id: `auxiliary-child-proof-${used.length}` };
    const evidence = [cited, uncited];
    const summary = `Found the independent shader cause (${cited.id}).`;
    const report = runtime.compileRuntimeV2SubagentTextReport({ summary, evidence });
    const handoff = recordRuntimeV2JoinedChildAnchor(live, { job, status: "completed", evidence, inheritedEvidence: [], report, summary });
    assert.deepEqual(handoff.evidenceIds, [cited.id]);
    assert.equal(handoff.delivered, true);
    assert.doesNotMatch(live.messages.at(-1).content, /auxiliary-child-proof/);
    state = runtime.transition(state, event(state, "subagent.completed", { run: baseRun, jobId: job.id, status: "completed", evidence, report, summary }));
    state = runtime.transition(state, event(state, "subagent.handoff_delivered", {
      run: baseRun, jobId: job.id, contextEntryId: handoff.contextEntryId, evidenceIds: handoff.evidenceIds,
      citationPrefix: runtime.runtimeV2SubagentCitationPrefix(state.subagents, job),
    }));
    used.push(cited.id);
  }
  const joined = state;
  state = providerResult(state, { visibleText: `I will apply the two independent shader diagnoses (${used.join(", ")}) and verify both imports.` });
  const sourceEvent = state.events.at(-1);
  const applied = runtime.runtimeV2SubagentHandoffApplicationDrafts({ state, sourceEvent });
  assert.deepEqual(applied.flatMap(item => item.evidenceIds), used);
  let cited = providerResult(joined, { visibleText: "Use [B.F1] and [A.F1] for the two imports." });
  const response = cited.events.at(-1);
  const drafts = runtime.runtimeV2SubagentHandoffApplicationDrafts({ state: cited, sourceEvent: response });
  assert.deepEqual(drafts.flatMap(item => item.findingRefs), ["A.F1", "B.F1"]);
  assert.deepEqual(drafts.flatMap(item => item.evidenceIds), used);
  for (const draft of drafts) cited = runtime.transition(cited, event(cited, draft.type, draft));
  const restored = runtime.replayRuntimeV2Events(JSON.parse(JSON.stringify(cited.events)));
  assert.deepEqual(restored.events.slice(-2), cited.events.slice(-2));
  assert.deepEqual(runtime.runtimeV2SubagentHandoffApplicationDrafts({ state: restored, sourceEvent: response }), []);
});

test("a runtime-only Console repair needs a corresponding Editor test after the scene change", () => {
  const path = "Assets/RuntimeFixture.unity";
  let state = operationReceipt(executeAggregate("observing", [null], { kind: "workspace_change", editorDiagnostics: true }), "unity_mcp_console", {
    name: "unity_mcp_console", arguments: {}, effectKind: "observation", editorConsole: { complete: true,
      instanceId: "fixture@editor", editorVersion: "2022.3.62t16", diagnostics: [{ kind: "runtime", path }] },
  });
  state = operationReceipt(state, path, { name: "write_file", arguments: { path, content: "verified fixture" }, effectKind: "workspace_change",
    evidence: [{ id: "scene-changed", kind: "mutation", target: path, version: `sha256-${"f".repeat(64)}` }] });
  const projectTest = "unity test . --mode PlayMode --filter RuntimeRepairTests";
  for (const command of ["npm test", projectTest]) {
    let current = providerResult(state, { toolCalls: [{ id: "runtime-repro", name: "run_command", arguments: { command } }] });
    current = executePendingTool(current, { type: "validation.completed", passed: true,
      evidence: [{ id: "validated-scene", kind: "validation", target: command, version: "passed" }],
      presentation: { toolName: "run_command", target: command } });
    assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(current), command === projectTest);
  }
});

test("command-only Execute keeps tools available through four CLI queries and concludes once on a natural final", async () => {
  let state = executeAggregate("observing", [null], commandRequirement);
  state = providerResult(state, {
    toolCalls: ["--version", "status", "projects list", "editor info"].map(
      (command, index) => ({
        id: `cli-query-${index}`,
        name: "run_command",
        arguments: { command: `editor-tool ${command}`, cwd: "." },
      }),
    ),
  });
  for (let index = 0; index < 4; index += 1) {
    state = executePendingTool(state, {
      type: "tool.completed",
      status: "succeeded",
      evidence: [{ id: `cli-evidence-${index}`, kind: "tool", target: "editor-tool", version: "exit-0" }],
    });
    assert.equal(commandOnlyOutcome(state), null, "a receipt alone cannot end the task");
  }
  const next = runtime.decideNextCommands(state)[0];
  assert.equal(next.kind, "request_model");
  assert.equal(next.payload.mode, "execute");
  assert.notDeepEqual(next.payload.allowedToolNames, [], "normal Execute capabilities remain available");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), false);

  const finalMarkdown = "All four requested CLI queries succeeded; the editor and project are ready.";
  state = providerResult(state, { visibleText: finalMarkdown });
  const outcome = commandOnlyOutcome(state);
  assert.equal(outcome?.resultKind, "success");
  assert.equal(outcome?.finalMarkdown, finalMarkdown);

  let checkpoint = runtime.createRuntimeV2Checkpoint({ revision: 1, aggregate: state, updatedAt: state.updatedAt });
  assert.deepEqual(commandOnlyOutcome(runtime.replayRuntimeV2Events(state.events)), outcome);
  let clock = state.updatedAt;
  let id = 0;
  const finals = [];
  const controller = new runtime.RuntimeV2Controller({
    checkpoint: {
      async load() { return checkpoint; },
      async append(input) {
        const result = runtime.appendRuntimeV2Checkpoint({ checkpoint, ...input });
        if (result.checkpoint) checkpoint = result.checkpoint;
        return result;
      },
    },
    provider: { async request() { throw new Error("finalization must not request another response"); } },
    tool: { async execute() { throw new Error("finalization must not execute another tool"); } },
    scheduler: { async execute() { throw new Error("no child task is needed"); } },
    projection: { async publish(input) { if (input.projection.audience === "final") finals.push(input.projection); } },
    clockId: {
      now: () => ++clock,
      nextId: (scope) => `${scope}-${++id}`,
      nextIdempotencyKey: ({ kind }) => `${kind}-${++id}`,
    },
  }, { aggregate: state, revision: checkpoint.revision });
  await controller.driveOnce(outcome);
  await controller.resumeTerminalProjection();
  const completed = controller.snapshot().aggregate;
  assert.equal(completed.events.filter((item) => item.type === "run.completed").length, 1);
  assert.equal(completed.events.filter((item) => item.type === "turn.completed").length, 1);
  assert.equal(new Set(finals.map((projection) => projection.id)).size, 1);
});

test("command-only Execute can continue with another tool after one successful command", () => {
  let state = operationReceipt(executeAggregate("observing", [null], commandRequirement), "editor-tool status");
  assert.equal(runtime.decideNextCommands(state)[0].payload.mode, "execute");
  state = providerResult(state, {
    toolCalls: [{ id: "continue-development", name: "write_file", arguments: { path: "Assets/Game.cs", content: "class Game {}" } }],
  });
  assert.equal(commandOnlyOutcome(state), null);
  assert.equal(runtime.decideNextCommands(state)[0].payload.toolName, "write_file");
});

test("source, skill, replay, or control-plane receipts cannot supply command-only completion evidence", () => {
  for (const name of ["read_file", "get_project_skeleton", "load_skill", "web_fetch"]) {
    let state = operationReceipt(executeAggregate("observing", [null], commandRequirement), name, { name,
      ...(name === "web_fetch" ? { evidence: [] } : {}),
    });
    state = providerResult(state, { visibleText: "Done." });
    assert.equal(commandOnlyOutcome(state), null, name);
  }
  let state = executeAggregate("observing", [null], commandRequirement);
  const command = commandFor(state, "execute_tool", "control-only", {
    toolName: "run_command", toolCallId: "control-only", arguments: { command: "editor-tool status" },
  });
  state = schedule(state, command);
  state = runtime.transition(state, event(state, "command.completed", { run: baseRun, idempotencyKey: command.idempotencyKey, status: "succeeded" }));
  state = providerResult(state, { visibleText: "Done." });
  assert.equal(commandOnlyOutcome(state), null);
  state = operationReceipt(executeAggregate("observing", [null], commandRequirement), "editor-tool status", { receiptOrigin: "replayed" });
  state = providerResult(state, { visibleText: "Done." });
  assert.equal(commandOnlyOutcome(state), null, "a replay is not a new executed operation");
});

test("command-only completion retains file mutation and explicit acceptance debts", () => {
  for (const requirement of ["static", "behavioral", "interaction"]) {
    let state = operationReceipt(executeAggregate("observing", [requirement], commandRequirement), "editor-tool status");
    state = providerResult(state, { visibleText: "Done." });
    assert.equal(commandOnlyOutcome(state), null, requirement);
  }
  let state = operationReceipt(executeAggregate("observing", [null], commandRequirement), "editor-tool status");
  state = operationReceipt(state, "write", {
    name: "write_file",
    arguments: { path: "Assets/Game.cs", content: "class Game {}" },
    evidence: [{ id: "actual-file-mutation", kind: "mutation", target: "Assets/Game.cs", version: "v2" }],
  });
  state = providerResult(state, { visibleText: "Game code is done." });
  assert.equal(commandOnlyOutcome(state), null);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), false);

  state = operationReceipt(executeAggregate("observing", [null], commandRequirement), "contract", {
    name: "record_execution_contract",
    arguments: {
      summary: "Implement the requested game",
      changes: [{ operation: "create", targets: ["Assets/Game.cs"], change: "Create game logic", expected_outcome: "Game is playable" }],
      validations: [{ kind: "finite_command", command: "npm test", expected_outcome: "Tests pass" }],
    },
  });
  state = operationReceipt(state, "editor-tool status");
  state = providerResult(state, { visibleText: "Done." });
  assert.equal(commandOnlyOutcome(state), null, "an implementation contract retains artifact and validation coverage");
});

test("external lookups can finish with a fresh connector receipt, without a mutation or a repeated answer", () => {
  const lookup = { kind: "requested_operation", channel: "external", toolName: "docs_search" };
  const complete = (options = {}, requirement = lookup) => {
    const result = operationReceipt(executeAggregate("observing", [null], requirement), "lookup", {
      name: "docs_search", arguments: { query: "release" }, effectKind: "observation", operationName: "docs_search",
      modelContent: "Current version is 3.", ...options,
    });
    return commandOnlyOutcome(providerResult(result, { visibleText: "3" }));
  };
  assert.equal(complete()?.resultKind, "success");
  assert.equal(complete({}, { kind: "requested_operation", channel: "external" })?.finalMarkdown, "3");
  assert.equal(complete({}, { ...lookup, toolName: "create_issue" }), null);
  for (const attempt of [{ status: "failed" }, { receiptOrigin: "replayed" }, { evidence: [] },
    { modelContent: "" }, { operationName: undefined }, { operationName: "create_skill" },
    { name: "tool_search", operationName: undefined },
    { name: "load_skill", operationName: undefined }]) {
    assert.equal(complete(attempt, { kind: "requested_operation", channel: "external" }), null);
  }
});

test("command-only completion accepts a real external operation without manufacturing a file mutation", () => {
  const requirement = { kind: "requested_operation", channel: "external", toolName: "external_create_object" };
  let state = operationReceipt(executeAggregate("observing", [null], requirement), "other-target", {
    name: "external_create_folder", effectKind: "external_operation",
  });
  state = providerResult(state, { visibleText: "Folder created." });
  assert.equal(commandOnlyOutcome(state), null);
  state = operationReceipt(state, "external-object", {
    name: "external_create_object",
    arguments: { object: "GameObject" },
    effectKind: "external_operation",
    evidence: [{ id: "external-effect", kind: "tool", target: "external-object", version: "created" }],
  });
  assert.equal(runtime.summarizeRuntimeV2ExecuteEvidence(state, { isMutationToolName: (name) => name === "write_file" }).mutationCount, 0);
  state = providerResult(state, { visibleText: "The external object was created." });
  assert.equal(commandOnlyOutcome(state)?.resultKind, "success");
});

test("ordinary Execute keeps actions after an intermediate validation and requires a fresh pass after the next mutation", () => {
  let state = aggregateWithValidation("npm test");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), true);
  const next = runtime.decideNextCommands(state)[0];
  assert.equal(next.payload.mode, "validate", "an intermediate pass cannot force a report-only request");
  const providerTools = loadTs(path.join(workspaceRoot, "src/store/runtime/executionProviderTools.ts"));
  const available = ["read_file", "write_file", "apply_patch", "run_command"].map((name) => ({ type: "function", function: { name, description: name, parameters: { type: "object", properties: {}, required: [] } } }));
  const selected = providerTools.selectRuntimeV2ProviderToolDefinitions({ ports: { get: () => ({}), live: {}, context: { turnId: baseTurn.turnId, runWorkspace: baseTurn.workspaceKey } }, command: next, available });
  assert.deepEqual(selected.map((tool) => tool.function.name), available.map((tool) => tool.function.name));

  state = commitMutation(state, "next-game-step", "src/main.js");
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), false, "a later mutation makes the intermediate pass stale");
  state = providerResult(state, { visibleText: "The remaining game work is complete." });
  assert.equal(commandOnlyOutcome(state), null, "natural final cannot replace a fresh validation");
  state = providerResult(state, { toolCalls: [{ id: "validate-last-game-step", name: "run_command", arguments: { command: "npm test" } }] });
  state = executePendingTool(state, { type: "validation.completed", passed: true, evidence: [{ id: "last-game-step-pass", kind: "validation", target: "npm test", version: "passed" }], presentation: { toolName: "run_command", target: "npm test" } });
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), true);
  assert.equal(runtime.decideNextCommands(state)[0].payload.mode, "validate");
  state = providerResult(state, { visibleText: "All requested steps are complete and the latest change passed its check." });
  assert.equal(commandOnlyOutcome(state)?.resultKind, "success");
});

test("ordinary Execute cannot let an earlier pass hide a later real failure or treat a skipped optional action as attempted", () => {
  let state = aggregateWithValidation("npm test");
  state = operationReceipt(state, "editor-tool inspect", { status: "failed", evidence: [] });
  state = operationReceipt(state, "editor-tool optional-query", { status: "blocked", failureReasonCode: "provider_batch_predecessor_failed", evidence: [] });
  state = providerResult(state, { visibleText: "Done." });
  assert.equal(commandOnlyOutcome(state), null, "the real predecessor failure remains unresolved");
  state = operationReceipt(state, "editor-tool inspect");
  state = providerResult(state, { visibleText: "The failed check now succeeded; the optional query was not needed." });
  assert.equal(commandOnlyOutcome(state)?.resultKind, "success", "an unexecuted optional sibling creates no independent failure debt");
});

test("a final current-mutation validation supersedes earlier corrected CLI failures but not failures after that pass", () => {
  let state = aggregateWithValidation("npm test");
  state = operationReceipt(state, "editor-tool inspect --obsolete", { status: "failed", evidence: [] });
  state = operationReceipt(state, "editor-tool inspect --format json");
  state = providerResult(state, { toolCalls: [{ id: "final-acceptance-after-cli-repair", name: "run_command", arguments: { command: "npm test" } }] });
  state = executePendingTool(state, { type: "validation.completed", passed: true, evidence: [{ id: "final-current-mutation-pass", kind: "validation", target: "npm test", version: "passed" }], presentation: { toolName: "run_command", target: "npm test" } });
  state = providerResult(state, { visibleText: "The corrected command and the final current-workspace validation succeeded." });
  assert.equal(commandOnlyOutcome(state)?.resultKind, "success", "a rejected earlier command spelling is not permanent failure debt after final validation");
  state = operationReceipt(state, "editor-tool inspect --new-bad-option", { status: "failed", evidence: [] });
  state = providerResult(state, { visibleText: "Done." });
  assert.equal(commandOnlyOutcome(state), null, "a new real failure after the current validation remains unresolved");
});

test("a later validation cannot conceal a scheduled action whose actual effect receipt is missing", () => {
  let state = aggregateWithValidation("npm test");
  const unfinished = commandFor(state, "execute_tool", "missing-actual-effect", { toolName: "run_command", arguments: { command: "editor-tool prepare" } });
  state = schedule(state, unfinished);
  state = runtime.transition(state, event(state, "command.completed", { run: baseRun, idempotencyKey: unfinished.idempotencyKey, status: "succeeded" }));
  state = providerResult(state, { toolCalls: [{ id: "validation-after-missing-effect", name: "run_command", arguments: { command: "npm test" } }] });
  state = executePendingTool(state, { type: "validation.completed", passed: true, evidence: [{ id: "pass-after-missing-effect", kind: "validation", target: "npm test", version: "passed" }], presentation: { toolName: "run_command", target: "npm test" } });
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), true);
  state = providerResult(state, { visibleText: "Done." });
  assert.equal(commandOnlyOutcome(state), null, "an actual effect receipt is required even if its control-plane command settled before the latest pass");
});

test("an explicit implementation contract retains its declared coverage and conclusion behavior", () => {
  const contract = { summary: "Implement the requested change", root_causes: ["fixture"], changes: [{ operation: "modify", targets: ["src/main.js"], change: "Repair behavior", expected_outcome: "Works" }], validations: [{ kind: "finite_command", command: "npm test", expected_outcome: "Passes" }] };
  const state = aggregateWithValidation("npm test", true, ["behavioral"], contract);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), true);
  assert.equal(runtime.decideNextCommands(state)[0].payload.mode, "conclude");
  const missingTarget = aggregateWithValidation("npm test", true, ["behavioral"], { ...contract, changes: [{ ...contract.changes[0], targets: ["src/main.js", "src/scene.js"] }] });
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(missingTarget), false);
  assert.notEqual(runtime.decideNextCommands(missingTarget)[0].payload.mode, "conclude");
});

test("command-only completion rejects real failures until that exact action succeeds", () => {
  for (const status of ["failed", "blocked"]) {
      let state = operationReceipt(executeAggregate("observing", [null], commandRequirement), "editor-tool inspect", { status, evidence: [] });
      state = operationReceipt(state, "editor-tool status");
      state = providerResult(state, { visibleText: "Done." });
      assert.equal(commandOnlyOutcome(state), null, status);
      state = operationReceipt(state, "editor-tool inspect", { arguments: { cwd: ".", command: "editor-tool inspect" } });
      state = providerResult(state, { visibleText: "Both commands now succeeded." });
      assert.equal(commandOnlyOutcome(state)?.resultKind, "success", status);
  }
});

test("command-only completion excludes a diagnostic or truncated natural final", () => {
  for (const code of ["output_truncated", "protocol_invalid"]) {
    let state = operationReceipt(executeAggregate("observing", [null], commandRequirement), "editor-tool status");
    state = providerResult(state, { visibleText: "Done.", diagnostics: [{ code, message: code, retryable: true }] });
    assert.equal(commandOnlyOutcome(state), null, code);
  }
});

test("command-only completion requires an executed validation even if a skipped receipt claims passed", () => {
  let state = executeAggregate("observing", [null], commandRequirement);
  state = providerResult(state, {
    toolCalls: [{ id: "unexecuted-validation", name: "run_command", arguments: { command: "npm test", cwd: "." } }],
  });
  state = executePendingTool(state, {
    type: "validation.completed",
    passed: true,
    failureKind: "not_executed",
    failureReasonCode: "provider_batch_predecessor_failed",
    evidence: [{ id: "invalid-validation-proof", kind: "validation", target: "npm test", version: "passed" }],
  });
  state = providerResult(state, { visibleText: "Done." });
  assert.equal(commandOnlyOutcome(state), null, "a skipped fake pass is not execution proof");

  state = providerResult(state, {
    toolCalls: [{ id: "executed-validation", name: "run_command", arguments: { cwd: ".", command: "npm test" } }],
  });
  state = executePendingTool(state, {
    type: "validation.completed",
    passed: true,
    evidence: [{ id: "executed-validation-proof", kind: "validation", target: "npm test", version: "passed" }],
  });
  state = providerResult(state, { visibleText: "Both actions actually succeeded." });
  assert.equal(commandOnlyOutcome(state)?.resultKind, "success");
  const final = runtime.buildRuntimeV2FinalProjection(state, "final", "success", "requested_operation_completed",
    commandOnlyOutcome(state).finalMarkdown);
  assert.equal(final.markdown, "Both actions actually succeeded.", "a successful standalone test run has no post-edit report");
});

test("failed acceptance remains loop evidence and returns validation to acting", () => {
  const state = aggregateWithValidation("npm test", false);
  assert.equal(runtime.runtimeV2DirectExecuteReadyForConclusion(state), false);
  assert.deepEqual(runtime.decideRuntimeV2ExecutePhaseTransition(state, {
    isMutationToolName: (name) => name === "apply_patch",
  }), {
    from: "validating",
    to: "acting",
    reason: "validation_failed",
  });
});

test("identical acceptance failures remain stalled across successful mutations", () => {
  const classifier = {
    isMutationToolName: (name) => name === "apply_patch",
  };
  let state = aggregateWithValidation("npm test", false);

  const appendFailedCycle = (attempt) => {
    state = runtime.transition(state, event(state, "phase.changed", {
      run: baseRun,
      phase: "acting",
      reason: "validation failed",
    }));
    state = commitMutation(
      state,
      `stalled-mutation-${attempt}`,
      "src/main.js",
    );
    state = runtime.transition(state, event(state, "phase.changed", {
      run: baseRun,
      phase: "validating",
      reason: "mutation committed",
    }));
    const validation = commandFor(
      state,
      "execute_validation",
      `stalled-validation-${attempt}`,
      {
        toolCallId: `stalled-validation-call-${attempt}`,
        toolName: "run_command",
        arguments: { command: "npm test", cwd: "." },
      },
    );
    state = schedule(state, validation);
    state = runtime.transition(state, event(state, "validation.completed", {
      run: baseRun,
      idempotencyKey: validation.idempotencyKey,
      passed: false,
      failureKind: "assertion_failed",
      evidence: [{
        id: `stalled-validation-evidence-${attempt}`,
        kind: "validation",
        target: "npm test",
        version: "failed",
      }],
      presentation: { toolName: "run_command", target: "npm test" },
    }));
  };

  appendFailedCycle(2);
  appendFailedCycle(3);
  const stalled = runtime.summarizeRuntimeV2ExecuteEvidence(
    state,
    classifier,
  );
  assert.equal(stalled.failedValidationCount, 3);
  assert.equal(stalled.stalledValidationCount, 3);
  assert.equal(runtime.RUNTIME_V2_STALLED_VALIDATION_FAILURE_LIMIT, 3);

  state = runtime.transition(state, event(state, "phase.changed", {
    run: baseRun,
    phase: "acting",
    reason: "validation failed",
  }));
  state = commitMutation(state, "progress-mutation", "src/main.js");
  state = runtime.transition(state, event(state, "phase.changed", {
    run: baseRun,
    phase: "validating",
    reason: "mutation committed",
  }));
  const changedValidation = commandFor(
    state,
    "execute_validation",
    "changed-validation",
    {
      toolCallId: "changed-validation-call",
      toolName: "run_command",
      arguments: { command: "npm test", cwd: "." },
    },
  );
  state = schedule(state, changedValidation);
  state = runtime.transition(state, event(state, "validation.completed", {
    run: baseRun,
    idempotencyKey: changedValidation.idempotencyKey,
    passed: false,
    failureKind: "assertion_failed",
    evidence: [{
      id: "changed-validation-evidence",
      kind: "validation",
      target: "npm test",
      version: "different-failure",
    }],
    presentation: { toolName: "run_command", target: "npm test" },
  }));
  assert.equal(
    runtime.summarizeRuntimeV2ExecuteEvidence(state, classifier)
      .stalledValidationCount,
    1,
    "a materially changed validation result resets the consecutive stall count",
  );
});

test("a rejected corrective mutation truthfully returns to an earlier unvalidated mutation boundary", () => {
  const classifier = {
    isMutationToolName: (name) => name === "apply_patch",
  };
  let state = executeAggregate("acting");
  state = commitMutation(state, "initial-mutation", "src/main.js");
  state = runtime.transition(state, event(state, "phase.changed", {
    run: baseRun,
    phase: "validating",
    reason: "initial mutation awaits validation",
  }));

  state = providerResult(state, {
    toolCalls: [{
      id: "rejected-correction-call",
      name: "apply_patch",
      arguments: { patch: "src/toolbar.js" },
    }],
  });
  assert.deepEqual(
    runtime.decideRuntimeV2ExecutePhaseTransition(state, classifier),
    {
      from: "validating",
      to: "acting",
      reason: "pending_mutation_call",
    },
  );
  state = runtime.transition(state, event(state, "phase.changed", {
    run: baseRun,
    phase: "acting",
    reason: "corrective mutation requested",
  }));
  state = executePendingTool(state, {
    type: "tool.completed",
    status: "failed",
    evidence: [],
    failureKind: "mutation_rejected",
  });

  assert.deepEqual(
    runtime.decideRuntimeV2ExecutePhaseTransition(state, classifier),
    {
      from: "acting",
      to: "validating",
      reason: "unvalidated_mutation_pending",
    },
  );
});

function approvedTwoTargetPlanAggregate() {
  const sealed = runtime.sealWorkPlanV1({
    draft: {
      schemaVersion: runtime.WORK_PLAN_V1_SCHEMA_VERSION,
      objective: "Repair two related files",
      summary: "Apply both reviewed changes.",
      findings: [],
      steps: [{
        title: "Repair main",
        operation: "modify",
        targets: ["src/main.js"],
        basis: ["E-main"],
        change: "Repair main.",
        expectedOutcome: "Main is repaired.",
        dependsOn: [],
      }, {
        title: "Repair editor",
        operation: "modify",
        targets: ["src/editor.js"],
        basis: ["E-editor"],
        change: "Repair editor.",
        expectedOutcome: "Editor is repaired.",
        dependsOn: [0],
      }],
      validations: [{
        stepIndexes: [0, 1],
        kind: "finite_command",
        command: "npm test",
        cwd: ".",
        expectedOutcome: "Tests pass.",
        required: true,
      }],
      risks: [],
      assumptions: [],
      blockingQuestions: [],
    },
    evidence: [{
      id: "E-main",
      target: "src/main.js",
      version: "main-reviewed",
      statement: "Reviewed main.",
    }, {
      id: "E-editor",
      target: "src/editor.js",
      version: "editor-reviewed",
      statement: "Reviewed editor.",
    }],
    id: "WP-two-targets",
    revision: 1,
    createdAt: 20,
  });
  return {
    ...executeAggregate("acting"),
    strategy: "plan",
    workPlan: {
      id: sealed.id,
      revision: sealed.revision,
      digest: sealed.digest,
      projectionHash: sealed.projectionHash,
      status: "approved",
    },
    sealedWorkPlan: sealed,
  };
}

function commitMutation(state, key, target) {
  const planStep = state.sealedWorkPlan?.draft.steps.find((step) =>
    step.targets.includes(target)
  );
  const planToolName = planStep?.operation === "modify"
    ? "replace_in_file"
    : planStep?.operation === "delete"
      ? "delete_workspace_path"
      : planStep?.operation === "create"
        ? "write_file"
        : "apply_patch";
  const planArguments = planToolName === "replace_in_file"
    ? { path: target, old_content: "before", new_content: "after" }
    : planToolName === "delete_workspace_path"
      ? { path: target }
      : planToolName === "write_file"
        ? { path: target, content: "created" }
        : { patch: target };
  const command = commandFor(state, "execute_tool", key, {
    toolCallId: `${key}-call`,
    toolName: planToolName,
    arguments: planArguments,
  });
  state = schedule(state, command);
  return runtime.transition(state, event(state, "tool.completed", {
    run: baseRun,
    idempotencyKey: command.idempotencyKey,
    status: "succeeded",
    evidence: [{
      id: `${key}-evidence`,
      kind: "mutation",
      target,
      version: "changed",
    }],
  }));
}

test("approved WorkPlan keeps sealed multi-target and validation authority", () => {
  const classifier = {
    isMutationToolName: (name) =>
      ["apply_patch", "replace_in_file", "write_file", "delete_workspace_path"]
        .includes(name),
  };
  let state = approvedTwoTargetPlanAggregate();
  state = commitMutation(state, "main-mutation", "src/main.js");
  assert.equal(
    runtime.decideRuntimeV2ExecutePhaseTransition(state, classifier),
    null,
  );
  state = commitMutation(state, "editor-mutation", "src/editor.js");
  assert.deepEqual(
    runtime.decideRuntimeV2ExecutePhaseTransition(state, classifier),
    {
      from: "acting",
      to: "validating",
      reason: "mutation_committed",
    },
  );
  assert.equal(runtime.resolveRuntimeV2PlanValidationScope({
    plan: state.sealedWorkPlan,
    toolName: "run_command",
    args: { command: "npm test", cwd: "." },
  }).allowed, true);
  assert.equal(runtime.resolveRuntimeV2PlanValidationScope({
    plan: state.sealedWorkPlan,
    toolName: "run_command",
    args: { command: "npm run build", cwd: "." },
  }).allowed, false);
});

test("a tool-free Execute report remains recovery input for an incomplete approved WorkPlan", () => {
  let state = approvedTwoTargetPlanAggregate();
  state = commitMutation(state, "main-only-mutation", "src/main.js");
  state = providerResult(state, {
    visibleText:
      "Updated src/main.js, but the remaining target and required validation are incomplete.",
  });

  assert.equal(
    runtime.latestRuntimeV2ProviderConclusionText(state),
    "",
  );
  assert.equal(runtime.decideRuntimeV2TerminalOutcome(state, {
    canceled: false,
    mutationCount: 1,
    passedValidationCount: 0,
    hasAcceptanceValidation: false,
    failedValidationCount: 0,
    stalledValidationCount: 0,
    hasProviderConclusion: false,
  }), null);
  const next = runtime.decideNextCommands(state)[0];
  assert.equal(next.kind, "request_model");
  assert.equal(next.payload.mode, "execute");
  assert.deepEqual(next.payload.recoveryPressure, {
    schemaVersion: "runtime-v2-provider-recovery.v1",
    reason: "non_actionable_response",
    occurrence: 1,
    stage: "reconsider",
  });
});

test("a duplicate-action adapter diagnostic is not a provider conclusion", () => {
  let state = approvedTwoTargetPlanAggregate();
  state = providerResult(state, {
    visibleText: "This text belongs to a rejected duplicate.",
    diagnostics: [{
      code: "repeated_action_rejected",
      message: "already_completed:run_command:opaque",
      retryable: true,
    }],
  });

  assert.equal(runtime.latestRuntimeV2ProviderConclusionText(state), "");
});

test("subagent joins resolve only complete and unambiguous live handles", () => {
  const id = "runtime-v2-child:turn:12";
  const scopeKey = "model-read:" + "a".repeat(64);
  const active = { id, scopeKey, status: "running" };
  const resolve = (requested, jobs = [active]) =>
    runtime.resolveRuntimeV2SubagentReferences({ jobs, requested });
  assert.equal(runtime.runtimeV2SubagentModelHandle(active), id);
  assert.deepEqual(resolve([id, scopeKey]), { jobIds: [id], unresolved: [] });
  const partial = ["runtime-v2-child", "turn", "12", id + ": read-only report"];
  assert.deepEqual(resolve(partial), { jobIds: [], unresolved: partial });
  assert.deepEqual(resolve([id], [active, { id: "other", scopeKey: id, status: "queued" }]),
    { jobIds: [], unresolved: [id] });
  assert.deepEqual(resolve([scopeKey], [{ ...active, status: "completed" }]),
    { jobIds: [], unresolved: [scopeKey] });
});

test("a rejected parent repeat keeps the parent recovery action on its own lane", () => {
  let state = executeAggregate();
  const child = {
    id: "child-active-during-parent-repeat",
    run: {
      ...baseRun,
      runId: "child-active-during-parent-repeat-run",
      parentRunId: baseRun.runId,
    },
    parentRunId: baseRun.runId,
    scopeKey: "inspect-toolbar",
    taskKind: "review",
    objective: "Inspect the toolbar failure.",
    allowedPaths: ["src/components/toolbar.js"],
    status: "queued",
    requestedAt: state.updatedAt + 1,
    firstTokenAt: null,
    closedAt: null,
    summary: null,
    report: null,
  };
  state = runtime.transition(state, event(state, "subagents.scheduled", {
    run: baseRun,
    maxActiveSubagents: 1,
    jobs: [child],
  }));
  state = providerResult(state, {
    diagnostics: [{
      code: "repeated_action_rejected",
      message: "already_completed:read_file:closed-parent-action",
      retryable: true,
    }],
  });

  const next = runtime.decideNextCommands(state)[0];
  assert.equal(next.kind, "request_model");
  assert.equal(next.payload.mode, "execute");
  assert.equal(
    next.payload.recoveryPressure.reason,
    "repeated_action_rejected",
  );
  assert.deepEqual(
    next.payload.activeSubagents.map((entry) => entry.id),
    ["child-active-during-parent-repeat"],
  );
  assert.equal(next.payload.remainingSubagentCapacity, 0);
});

test("collaboration admission and budgets ignore children from a previous parent Run", () => {
  let state = executeAggregate();
  const previousRun = {
    ...baseRun,
    runId: "run-previous",
    attemptId: "attempt-previous",
  };
  const previousChild = {
    id: "child-from-previous-run",
    run: {
      ...previousRun,
      runId: "child-from-previous-run-id",
      parentRunId: previousRun.runId,
    },
    parentRunId: previousRun.runId,
    scopeKey: "previous-review",
    taskKind: "review",
    objective: "Review the previous Run.",
    allowedPaths: ["src/previous.js"],
    status: "completed",
    requestedAt: 1,
    firstTokenAt: 2,
    closedAt: 3,
    summary: "Previous Run finished.",
    report: null,
  };
  const previousRequest = {
    ...commandFor(state, "request_model", "previous-request", {
      mode: "execute",
      maxChildRuns: 0,
    }),
    run: previousRun,
  };
  state = {
    ...state,
    subagents: [previousChild],
    events: [...state.events, {
      ...event(state, "command.scheduled", {
        run: previousRun,
        command: previousRequest,
      }),
    }],
  };

  const next = runtime.decideNextCommands(state, {
    subagentPreference: "preferred",
    subagentCapacity: 2,
  })[0];
  assert.equal(next.kind, "request_model");
  assert.equal(next.payload.maxChildRuns, 2);
  assert.equal(next.payload.collaborationAction, "optional");
  assert.deepEqual(next.payload.activeSubagents, []);
  assert.deepEqual(next.payload.failedSubagents, []);
  assert.equal(next.payload.remainingSubagentCapacity, 2);

  const currentChild = {
    ...previousChild,
    id: "child-from-current-run",
    run: {
      ...baseRun,
      runId: "child-from-current-run-id",
      parentRunId: baseRun.runId,
    },
    parentRunId: baseRun.runId,
    scopeKey: "current-review",
    objective: "Review the current Run.",
    status: "queued",
    requestedAt: state.updatedAt + 1,
    firstTokenAt: null,
    closedAt: null,
    summary: null,
  };
  const scheduled = runtime.tryTransition(
    state,
    event(state, "subagents.scheduled", {
      run: baseRun,
      maxActiveSubagents: 1,
      jobs: [currentChild],
    }),
  );
  assert.equal(scheduled.disposition, "applied");
});

test("preferred collaboration remains available after a failed child", () => {
  let state = executeAggregate();
  let next = runtime.decideNextCommands(state, {
    subagentPreference: "preferred",
    subagentCapacity: 2,
  })[0];
  assert.equal(next.kind, "request_model");

  const failedJob = {
    id: "child-failed",
    run: { ...baseRun, runId: "child-run", parentRunId: baseRun.runId },
    parentRunId: baseRun.runId,
    scopeKey: "review-main",
    objective: "Review main.",
    allowedPaths: ["src/main.js"],
    status: "failed",
    requestedAt: 2,
    firstTokenAt: 3,
    closedAt: 4,
    summary: "Child transport failed.",
    report: null,
  };
  state = {
    ...state,
    subagents: [failedJob],
    events: [...state.events, {
      ...event(state, "subagent.completed", {
        run: baseRun,
        jobId: failedJob.id,
        status: "failed",
        summary: failedJob.summary,
        evidence: [],
      }),
    }],
  };
  next = runtime.decideNextCommands(state, {
    subagentPreference: "preferred",
    subagentCapacity: 2,
  })[0];
  assert.equal(next.kind, "request_model");
  assert.equal(next.payload.collaborationAction, "optional");
  assert.equal(next.payload.remainingSubagentCapacity, 2);
  assert.equal(next.payload.failedSubagents[0].id, "child-failed");

  state = {
    ...state,
    subagents: [...state.subagents, {
      ...failedJob,
      id: "child-failed-second",
      run: {
        ...failedJob.run,
        runId: "child-run-second",
      },
      scopeKey: "review-toolbar",
      name: "review-toolbar",
    }],
  };
  next = runtime.decideNextCommands(state, {
    subagentPreference: "preferred",
    subagentCapacity: 2,
  })[0];
  assert.equal(next.payload.remainingSubagentCapacity, 2);
});

test("enabled collaboration never gates the first mutation", () => {
  let state = executeAggregate();
  const request = runtime.decideNextCommands(state, {
    subagentPreference: "preferred",
    subagentCapacity: 2,
  })[0];
  assert.equal(request.kind, "request_model");
  assert.equal(
    request.payload.collaborationAction,
    "optional",
  );
  state = schedule(state, request);
  state = runtime.transition(state, event(state, "provider.responded", {
    run: baseRun,
    idempotencyKey: request.idempotencyKey,
    result: {
      visibleText: "",
      toolCalls: [{
        id: "patch-before-child",
        name: "apply_patch",
        arguments: {
          patch:
            "*** Begin Patch\n*** Update File: src/main.js\n@@\n-old\n+new\n*** End Patch",
        },
      }],
      diagnostics: [],
    },
  }));

  const mutation = runtime.decideNextCommands(state, {
    subagentPreference: "preferred",
    subagentCapacity: 2,
  })[0];
  assert.equal(mutation.kind, "execute_tool");
  assert.equal(mutation.payload.collaborationPreferred, true);
  assert.equal(mutation.payload.maxActiveSubagents, 2);
});

test("a Run reports growing request capacity without deriving a total task quota", () => {
  let state = executeAggregate();
  const firstRequest = runtime.decideNextCommands(state, {
    subagentPreference: "preferred",
    subagentCapacity: 1,
  })[0];
  assert.equal(firstRequest.payload.maxChildRuns, 1);
  state = schedule(state, firstRequest);
  state = runtime.transition(state, event(state, "provider.responded", {
    run: baseRun,
    idempotencyKey: firstRequest.idempotencyKey,
    result: {
      visibleText: "",
      toolCalls: [{
        id: "read-before-capacity-growth",
        name: "read_file",
        arguments: { path: "src/main.js" },
      }],
      diagnostics: [],
    },
  }));
  const readCommand = runtime.decideNextCommands(state, {
    subagentPreference: "preferred",
    subagentCapacity: 3,
  })[0];
  state = schedule(state, readCommand);
  state = runtime.transition(state, event(state, "tool.completed", {
    run: baseRun,
    idempotencyKey: readCommand.idempotencyKey,
    status: "succeeded",
    evidence: [{
      id: "source-after-capacity-growth",
      kind: "source",
      target: "src/main.js",
      version: "sha-main",
    }],
  }));

  const nextRequest = runtime.decideNextCommands(state, {
    subagentPreference: "preferred",
    subagentCapacity: 3,
  })[0];
  assert.equal(nextRequest.kind, "request_model");
  assert.equal(nextRequest.payload.maxChildRuns, 3);
  assert.equal(nextRequest.payload.maxActiveSubagents, 3);
  assert.equal(nextRequest.payload.remainingSubagentCapacity, 3);
});

function closedReadChildAggregate(state, id) {
  const child = {
    id,
    run: {
      ...baseRun,
      runId: `${id}-run`,
      parentRunId: baseRun.runId,
    },
    parentRunId: baseRun.runId,
    scopeKey: `${id}-scope`,
    taskKind: "review",
    objective: "Review one bounded source fact.",
    allowedPaths: ["src/main.js"],
    status: "queued",
    requestedAt: state.updatedAt + 1,
    firstTokenAt: null,
    closedAt: null,
    summary: null,
    report: null,
  };
  state = runtime.transition(state, event(state, "subagents.scheduled", {
    run: baseRun,
    maxActiveSubagents: 2,
    jobs: [child],
  }));
  state = runtime.transition(state, event(state, "subagent.telemetry", {
    run: baseRun,
    telemetry: {
      jobId: child.id,
      phase: "request_opened",
      at: state.updatedAt + 1,
    },
  }));
  state = runtime.transition(state, event(state, "subagent.telemetry", {
    run: baseRun,
    telemetry: {
      jobId: child.id,
      phase: "closed",
      at: state.updatedAt + 1,
    },
  }));
  return { state, child };
}

test("a completed child report replays and normalizes after Rust-style sorted JSON serialization", () => {
  const prepared = closedReadChildAggregate(executeAggregate(), "sorted-report-child");
  const evidence = [{ id: "child:sorted:E1", kind: "subagent", target: "src/main.js", version: "v1" }];
  const report = runtime.compileRuntimeV2SubagentTextReport({ summary: "Confirmed (child:sorted:E1).", evidence });
  const aggregate = runtime.transition(prepared.state, event(prepared.state, "subagent.completed", {
    run: baseRun, jobId: prepared.child.id, status: "completed", summary: report.summary, report, evidence,
  }));
  const checkpoint = runtime.createRuntimeV2Checkpoint({ revision: aggregate.events.length, aggregate, updatedAt: aggregate.updatedAt });
  const persisted = runtime.serializeRuntimeV2CheckpointMap({ [baseTurn.turnId]: checkpoint });
  const sorted = JSON.parse(JSON.stringify(persisted[baseTurn.turnId]), (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : 1))
      : value
  );
  const replayed = runtime.replayRuntimeV2Events(sorted.events);
  assert.ok(replayed, "object key order cannot invalidate an otherwise unchanged completion");
  const normalized = runtime.normalizeRuntimeV2Checkpoint(sorted, baseTurn);
  assert.ok(normalized);
  assert.equal(normalized.aggregate.subagents[0].status, "completed");
  assert.deepEqual(normalized.aggregate.subagents[0].report, report);
  assert.equal(normalized.aggregateDigest, checkpoint.aggregateDigest);
});

test("subagent completion rejects duplicate evidence IDs within one event", () => {
  const prepared = closedReadChildAggregate(
    executeAggregate(),
    "child-duplicate-evidence",
  );
  const duplicate = {
    id: "child-shared-evidence",
    kind: "subagent",
    target: "src/main.js",
    version: "sha-main",
  };
  const result = runtime.tryTransition(
    prepared.state,
    event(prepared.state, "subagent.completed", {
      run: baseRun,
      jobId: prepared.child.id,
      status: "degraded",
      summary: "The duplicate receipt must not enter the canonical ledger.",
      evidence: [duplicate, { ...duplicate }],
    }),
  );

  assert.equal(result.disposition, "rejected");
  assert.equal(result.reason, "subagent_invalid");
});

test("subagent completion rejects an evidence ID already bound to another fact", () => {
  let state = executeAggregate();
  state = runtime.transition(state, event(state, "observation.recorded", {
    run: baseRun,
    evidence: {
      id: "shared-evidence-id",
      kind: "source",
      target: "src/main.js",
      version: "sha-parent",
    },
  }));
  const prepared = closedReadChildAggregate(
    state,
    "child-conflicting-evidence",
  );
  for (const conflictingEvidence of [{
    id: "shared-evidence-id",
    kind: "subagent",
    target: "src/main.js",
    version: "sha-parent",
  }, {
    id: "shared-evidence-id",
    kind: "source",
    target: "src/other.js",
    version: "sha-parent",
  }, {
    id: "shared-evidence-id",
    kind: "source",
    target: "src/main.js",
    version: "sha-child",
  }]) {
    const result = runtime.tryTransition(
      prepared.state,
      event(prepared.state, "subagent.completed", {
        run: baseRun,
        jobId: prepared.child.id,
        status: "degraded",
        summary: "A colliding child fact must not replace parent evidence.",
        evidence: [conflictingEvidence],
      }),
    );

    assert.equal(result.disposition, "rejected");
    assert.equal(result.reason, "subagent_invalid");
  }
});

test("a child with evidence but no report degrades without disabling later delegation", () => {
  let state = executeAggregate();
  const child = {
    id: "child-degraded",
    run: { ...baseRun, runId: "child-degraded-run", parentRunId: baseRun.runId },
    parentRunId: baseRun.runId,
    scopeKey: "review-main",
    taskKind: "review",
    objective: "Review main.",
    allowedPaths: ["src/main.js"],
    status: "queued",
    requestedAt: state.updatedAt + 1,
    firstTokenAt: null,
    closedAt: null,
    summary: null,
    report: null,
  };
  state = runtime.transition(state, event(state, "subagents.scheduled", {
    run: baseRun,
    maxActiveSubagents: 2,
    jobs: [child],
  }));
  state = runtime.transition(state, event(state, "subagent.telemetry", {
    run: baseRun,
    telemetry: {
      jobId: child.id,
      phase: "request_opened",
      at: state.updatedAt + 1,
    },
  }));
  state = runtime.transition(state, event(state, "subagent.telemetry", {
    run: baseRun,
    telemetry: {
      jobId: child.id,
      phase: "closed",
      at: state.updatedAt + 1,
    },
  }));
  state = runtime.transition(state, event(state, "subagent.completed", {
    run: baseRun,
    jobId: child.id,
    status: "degraded",
    summary: "Evidence was preserved; the parent must finish the review.",
    evidence: [{
      id: "child-degraded-evidence",
      kind: "subagent",
      target: "src/main.js",
      version: "sha-main",
    }],
  }));

  assert.equal(state.subagents[0].status, "degraded");
  const next = runtime.decideNextCommands(state, {
    subagentPreference: "preferred",
    subagentCapacity: 2,
  })[0];
  assert.equal(next.kind, "request_model");
  assert.equal(next.payload.collaborationAction, "optional");
  assert.equal(next.payload.remainingSubagentCapacity, 2);
  assert.equal(next.payload.failedSubagents[0].id, "child-degraded");

  state = runtime.transition(state, event(
    state,
    "subagent.handoff_delivered",
    {
      run: baseRun,
      jobId: child.id,
      contextEntryId: `child:${child.id}`,
      evidenceIds: ["child-degraded-evidence"],
    },
  ));
  const noReferenceCommand = commandFor(
    state,
    "request_model",
    "provider-without-child-reference",
    { mode: "execute" },
  );
  state = schedule(state, noReferenceCommand);
  const noReferenceResponse = event(state, "provider.responded", {
    run: baseRun,
    idempotencyKey: noReferenceCommand.idempotencyKey,
    result: {
      visibleText: "Continue from the parent source evidence.",
      toolCalls: [],
      diagnostics: [],
    },
  });
  state = runtime.transition(state, noReferenceResponse);
  const ungroundedApplication = runtime.tryTransition(
    state,
    event(state, "subagent.handoff_applied", {
      run: baseRun,
      jobId: child.id,
      evidenceIds: ["child-degraded-evidence"],
      sourceEventId: noReferenceResponse.eventId,
      source: "provider_result",
    }),
  );
  assert.equal(ungroundedApplication.disposition, "rejected");
  assert.equal(ungroundedApplication.reason, "subagent_handoff_invalid");

  const referencingCommand = commandFor(
    state,
    "request_model",
    "provider-with-child-reference",
    { mode: "execute" },
  );
  state = schedule(state, referencingCommand);
  const referencingResponse = event(state, "provider.responded", {
    run: baseRun,
    idempotencyKey: referencingCommand.idempotencyKey,
    result: {
      visibleText:
        "Use child-degraded-evidence as the source for this parent decision.",
      toolCalls: [],
      diagnostics: [],
    },
  });
  state = runtime.transition(state, referencingResponse);
  state = runtime.transition(state, event(
    state,
    "subagent.handoff_applied",
    {
      run: baseRun,
      jobId: child.id,
      evidenceIds: ["child-degraded-evidence"],
      sourceEventId: referencingResponse.eventId,
      source: "provider_result",
    },
  ));
  assert.equal(
    state.events.filter((candidate) =>
      candidate.type === "subagent.handoff_delivered"
    ).length,
    1,
  );
  assert.equal(
    state.events.filter((candidate) =>
      candidate.type === "subagent.handoff_applied"
    ).length,
    1,
  );
  const duplicateApplication = runtime.tryTransition(
    state,
    event(state, "subagent.handoff_applied", {
      run: baseRun,
      jobId: child.id,
      evidenceIds: ["child-degraded-evidence"],
      sourceEventId: referencingResponse.eventId,
      source: "provider_result",
    }),
  );
  assert.equal(duplicateApplication.disposition, "rejected");
  assert.equal(duplicateApplication.reason, "subagent_handoff_invalid");
});

test("the controller records adoption only from a later durable parent provider reference", async () => {
  let aggregate = executeAggregate();
  const child = {
    id: "child-controller-review",
    run: {
      ...baseRun,
      runId: "child-controller-run",
      parentRunId: baseRun.runId,
    },
    parentRunId: baseRun.runId,
    scopeKey: "controller-review",
    taskKind: "review",
    objective: "Review controller behavior.",
    allowedPaths: ["src/main.js"],
    status: "queued",
    requestedAt: aggregate.updatedAt + 1,
    firstTokenAt: null,
    closedAt: null,
    summary: null,
    report: null,
  };
  aggregate = runtime.transition(aggregate, event(
    aggregate,
    "subagents.scheduled",
    { run: baseRun, maxActiveSubagents: 2, jobs: [child] },
  ));
  aggregate = runtime.transition(aggregate, event(
    aggregate,
    "subagent.telemetry",
    {
      run: baseRun,
      telemetry: {
        jobId: child.id,
        phase: "request_opened",
        at: aggregate.updatedAt + 1,
      },
    },
  ));
  aggregate = runtime.transition(aggregate, event(
    aggregate,
    "subagent.telemetry",
    {
      run: baseRun,
      telemetry: {
        jobId: child.id,
        phase: "closed",
        at: aggregate.updatedAt + 1,
      },
    },
  ));
  aggregate = runtime.transition(aggregate, event(
    aggregate,
    "subagent.completed",
    {
      run: baseRun,
      jobId: child.id,
      status: "degraded",
      summary: "One child evidence item is ready for parent review.",
      evidence: [{
        id: "child-controller-evidence",
        kind: "subagent",
        target: "src/main.js",
        version: "sha-controller",
      }],
    },
  ));
  aggregate = runtime.transition(aggregate, event(
    aggregate,
    "subagent.handoff_delivered",
    {
      run: baseRun,
      jobId: child.id,
      contextEntryId: `child:${child.id}`,
      evidenceIds: ["child-controller-evidence"],
    },
  ));

  let checkpoint = runtime.createRuntimeV2Checkpoint({
    revision: 7,
    aggregate,
    updatedAt: aggregate.updatedAt,
  });
  let clock = aggregate.updatedAt;
  let id = 0;
  const controller = new runtime.RuntimeV2Controller({
    checkpoint: {
      async load() {
        return checkpoint;
      },
      async append(input) {
        const appended = runtime.appendRuntimeV2Checkpoint({
          checkpoint,
          owner: input.owner,
          expectedRevision: input.expectedRevision,
          event: input.event,
        });
        if (appended.checkpoint) checkpoint = appended.checkpoint;
        return appended;
      },
    },
    provider: {
      async request() {
        return {
          visibleText:
            "Use child-controller-evidence to choose the next parent read.",
          commentary: "",
          toolCalls: [{
            id: "read-after-child",
            name: "read_file",
            arguments: { path: "src/main.js" },
          }],
          usage: {},
          diagnostics: [],
        };
      },
    },
    tool: {
      async execute() {
        throw new Error("tool execution is outside this one-step test");
      },
    },
    scheduler: {
      async execute() {
        throw new Error("child scheduling is outside this one-step test");
      },
    },
    projection: {
      async publish() {},
    },
    clockId: {
      now: () => ++clock,
      nextId: (scope) => `${scope}-${++id}`,
      nextIdempotencyKey: ({ kind }) => `${kind}-${++id}`,
    },
  }, {
    aggregate,
    revision: checkpoint.revision,
  });

  assert.equal(await controller.driveOnce(), true);
  const applied = controller.snapshot().aggregate.events.filter((candidate) =>
    candidate.type === "subagent.handoff_applied"
  );
  assert.equal(applied.length, 1);
  assert.deepEqual(applied[0].evidenceIds, ["child-controller-evidence"]);
  assert.equal(applied[0].source, "provider_result");
});

test("the controller propagates a scheduling conflict before the command is durable", async () => {
  const aggregate = executeAggregate();
  const checkpoint = runtime.createRuntimeV2Checkpoint({
    revision: 9,
    aggregate,
    updatedAt: aggregate.updatedAt,
  });
  let clock = aggregate.updatedAt;
  let id = 0;
  let providerRequests = 0;
  let appendsAfterConflict = 0;
  const controller = new runtime.RuntimeV2Controller({
    checkpoint: {
      async load() {
        return checkpoint;
      },
      async append(input) {
        if (input.event.type === "command.scheduled") {
          return { disposition: "conflict", checkpoint: null };
        }
        appendsAfterConflict += 1;
        return runtime.appendRuntimeV2Checkpoint({
          checkpoint,
          owner: input.owner,
          expectedRevision: input.expectedRevision,
          event: input.event,
        });
      },
    },
    provider: {
      async request() {
        providerRequests += 1;
        throw new Error("provider must not run before durable scheduling");
      },
    },
    tool: {
      async execute() {
        throw new Error("tool must not run before durable scheduling");
      },
    },
    scheduler: {
      async execute() {
        throw new Error("scheduler must not run before durable scheduling");
      },
    },
    projection: {
      async publish() {},
    },
    clockId: {
      now: () => ++clock,
      nextId: (scope) => `${scope}-${++id}`,
      nextIdempotencyKey: ({ kind }) => `${kind}-${++id}`,
    },
  }, {
    aggregate,
    revision: checkpoint.revision,
  });

  await assert.rejects(
    () => controller.driveOnce(),
    /checkpoint ownership or revision conflict/,
  );
  assert.equal(providerRequests, 0);
  assert.equal(
    appendsAfterConflict,
    0,
    "an unscheduled command cannot manufacture recovery or projection events",
  );
  assert.equal(controller.snapshot().aggregate.events.length, aggregate.events.length);
});

test("transient command failures never create a recovery-count terminal", () => {
  const state = executeAggregate();
  const command = commandFor(state, "execute_tool", "read-failed", {
    toolName: "read_file",
    arguments: { path: "src/main.js" },
  });
  const action = runtime.decideRuntimeV2CommandFailureRecovery({
    aggregate: state,
    command,
    error: new Error("read failed"),
  });
  assert.notEqual(action.kind, "exhaust");

  const provider = commandFor(state, "request_model", "provider-failed", {
    mode: "execute",
  });
  let recovery = state.recovery;
  const fingerprint =
    `transport:${runtime.runtimeV2ActionFingerprint(provider)}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    recovery = runtime.recordRuntimeV2Recovery({
      budget: recovery,
      scope: "transport",
      fingerprint,
      at: state.updatedAt + attempt,
    });
  }
  const saturated = runtime.decideRuntimeV2CommandFailureRecovery({
    aggregate: { ...state, recovery },
    command: provider,
    error: new Error("RUNTIME_V2_EXECUTION_PROVIDER_REQUEST_TIMEOUT"),
  });
  assert.equal(saturated.kind, "continue");
  assert.equal(saturated.publish, true);
  assert.equal(
    runtime.decideNextCommands({ ...state, recovery })[0].kind,
    "request_model",
    "a retry counter cannot own terminal timing",
  );
});

test("an adapter-confirmed provider transport boundary is a hard stop without a retry counter", () => {
  const state = executeAggregate();
  const provider = commandFor(state, "request_model", "provider-unavailable", {
    mode: "execute",
  });
  const decision = runtime.decideRuntimeV2CommandFailureRecovery({
    aggregate: state,
    command: provider,
    error: new runtime.RuntimeV2ProviderTransportsUnavailableError(),
  });
  assert.deepEqual(decision, {
    kind: "hard_stop",
    scope: "transport",
    fingerprint:
      `transport:${runtime.runtimeV2ActionFingerprint(provider)}`,
    reason: "provider_transports_unavailable",
    publish: true,
  });
});

function providerRecoveryFixture(request, options, aggregate = executeAggregate(), tool) {
  let checkpoint = runtime.createRuntimeV2Checkpoint({
    revision: aggregate.events.length,
    aggregate,
    updatedAt: aggregate.updatedAt,
  });
  let clock = aggregate.updatedAt;
  let id = 0;
  const projections = [];
  const ports = {
    checkpoint: {
      async load() { return checkpoint; },
      async append(input) {
        const appended = runtime.appendRuntimeV2Checkpoint({ ...input, checkpoint });
        assert.equal(appended.disposition, "committed");
        checkpoint = appended.checkpoint;
        return appended;
      },
    },
    provider: { request },
    tool: tool ?? { async execute() { assert.fail("no tool should execute in the recovery fixture"); } },
    scheduler: { async execute() { assert.fail("no child should execute in the recovery fixture"); } },
    projection: { async publish(entry) { projections.push(entry); } },
    clockId: {
      now: () => clock,
      nextId: (scope) => `${scope}-${++id}`,
      nextIdempotencyKey: ({ kind }) => `${kind}-${++id}`,
    },
  };
  return {
    controller: new runtime.RuntimeV2Controller(ports, checkpoint, options),
    restart(newOptions = options) {
      const wire = runtime.serializeRuntimeV2CheckpointMap({ [baseTurn.turnId]: checkpoint });
      checkpoint = runtime.normalizeRuntimeV2Checkpoint(wire[baseTurn.turnId]);
      return new runtime.RuntimeV2Controller(ports, checkpoint, newOptions);
    },
    advance(ms) { clock += ms; },
    projections,
  };
}

test("live actions use committed commands and receipts without extra checkpoint writes", async () => {
  const before = executeAggregate();
  const files = ["src/one.ts", "src/two.ts"];
  const fixture = providerRecoveryFixture(async () => ({
    toolCalls: files.map(path => ({ id: path, name: "read_file", arguments: { path } })), diagnostics: [],
  }), {}, before, {
    async execute({ command }) {
      const path = command.payload.arguments.path;
      return { run: command.run, type: "tool.completed", status: "succeeded", idempotencyKey: command.idempotencyKey,
        effectKind: "observation", evidence: [{ kind: "source", id: path, target: path, version: "a".repeat(64) }] };
    },
  });
  await fixture.controller.driveOnce();
  await fixture.controller.driveOnce();
  const resumed = fixture.restart();
  await resumed.driveOnce();
  const events = resumed.snapshot().aggregate.events.slice(before.events.length);
  assert.deepEqual(events.map(event => event.type === "projection.published" ? event.audience : event.type), [
    "command.scheduled", "provider.responded",
    "command.scheduled", "timeline", "tool.completed",
    "command.scheduled", "timeline", "tool.completed",
  ]);
  const live = fixture.projections.filter(entry => entry.audience === "capsule_live");
  assert.deepEqual(live.map(entry => entry.event.type), [
    "command.scheduled", "provider.responded", "command.scheduled", "tool.completed", "command.scheduled", "tool.completed",
  ]);
  assert.deepEqual(live.filter(entry => entry.event.type === "tool.completed").map(entry => entry.event.evidence[0].target), files);
});

test("provider presentation cleanup waits for the matching durable tool commentary", async () => {
  const commentary = "I will inspect the entry point before making changes.";
  let cleanupCount = 0;
  const fixture = providerRecoveryFixture(async ({ deferPresentationCleanup }) => {
    deferPresentationCleanup(() => {
      assert.equal(fixture.projections.find(entry => entry.audience === "chat_milestone")?.projection.markdown, commentary);
      cleanupCount += 1;
    });
    return {
      visibleText: commentary,
      toolCalls: [{ id: "read", name: "read_file", arguments: { path: "src/main.ts" } }],
      diagnostics: [],
    };
  });
  await fixture.controller.driveOnce();
  assert.equal(cleanupCount, 1);
});

test("cancelling a model request immediately releases retained provider presentation", async () => {
  const controller = new AbortController();
  let cleanupCount = 0;
  const fixture = providerRecoveryFixture(async ({ deferPresentationCleanup }) => {
    deferPresentationCleanup(() => { cleanupCount += 1; });
    controller.abort();
    assert.equal(cleanupCount, 1);
    controller.signal.throwIfAborted();
  }, { abortSignal: controller.signal });
  await fixture.controller.driveOnce();
  assert.equal(cleanupCount, 1);
});

test("deterministic provider rejection persists its terminal boundary in the failed request receipt", async () => {
  const { PROVIDER_REQUEST_REJECTED } = loadTs("src/lib/providerRequestFailure.ts");
  let requests = 0;
  const fixture = providerRecoveryFixture(async () => {
    requests += 1;
    throw new Error('HTTP 400 Bad Request: {"error":{"message":"The `reasoning_content` in the thinking mode must be passed back to the API.","type":"invalid_request_error"}}');
  });
  await fixture.controller.driveOnce();
  const stopped = fixture.controller.snapshot().aggregate;
  assert.equal(stopped.events.findLast(event => event.type === "command.completed").failureReasonCode, PROVIDER_REQUEST_REJECTED);
  assert.equal(stopped.terminalOutcome, null, "simulate restart after the failed request is committed");
  const resumed = fixture.restart();
  await resumed.driveOnce();
  const finished = resumed.snapshot().aggregate;
  assert.equal(requests, 1);
  assert.equal(finished.terminalOutcome.resultKind, "error");
  assert.equal(finished.terminalOutcome.reason, PROVIDER_REQUEST_REJECTED);
  assert.equal(finished.events.filter(event => event.type === "run.completed").length, 1);
  assert.equal(finished.events.filter(event => event.type === "turn.completed").length, 1);
  assert.equal(fixture.projections.filter(entry => entry.projection.audience === "final").length, 1);
});

test("transient provider Retry-After persists and remains abortable after a checkpoint restart", async () => {
  const { createProviderHttpError, PROVIDER_REQUEST_TRANSIENT } = loadTs("src/lib/providerRequestFailure.ts");
  let requests = 0;
  const fixture = providerRecoveryFixture(async () => {
    requests += 1;
    throw createProviderHttpError(429, "Too Many Requests", '{"error":{"code":"rate_limit_exceeded"}}', "7");
  });
  await fixture.controller.driveOnce();
  const failed = fixture.controller.snapshot().aggregate.events.findLast(event => event.type === "command.completed");
  assert.equal(failed.failureReasonCode, PROVIDER_REQUEST_TRANSIENT);
  assert.equal(failed.providerRetryAt, failed.at + 7_000);

  fixture.advance(1_000);
  const cancel = new AbortController();
  const waits = [];
  const resumed = fixture.restart({
    abortSignal: cancel.signal,
    logEvent(event, data) {
      if (event !== "runtime_v2_provider_retry_wait") return;
      waits.push(data.delayMs);
      queueMicrotask(() => cancel.abort());
    },
  });
  await resumed.driveOnce();
  assert.deepEqual(waits, [6_000]);
  assert.equal(requests, 1);
  assert.equal(resumed.snapshot().aggregate.terminalOutcome.resultKind, "canceled");
});

test("a transient provider rejection can recover when its next dispatch becomes due", async () => {
  const { createProviderHttpError } = loadTs("src/lib/providerRequestFailure.ts");
  let requests = 0;
  const fixture = providerRecoveryFixture(async () => {
    if (++requests === 1) throw createProviderHttpError(503, "Service Unavailable", "", "2");
    return { visibleText: "Provider recovered.", toolCalls: [], diagnostics: [] };
  });
  await fixture.controller.driveOnce();
  fixture.advance(2_000);
  const resumed = fixture.restart();
  await resumed.driveOnce();
  assert.equal(requests, 2);
  const restored = resumed.snapshot().aggregate;
  assert.equal(restored.events.findLast(event => event.type === "provider.responded").result.visibleText, "Provider recovered.");
  assert.equal(restored.recovery.exhausted, null);
});

test("provider request failure classification preserves context recovery and reads Rust proxy Retry-After", () => {
  const { classifyProviderRequestFailure } = loadTs("src/lib/providerRequestFailure.ts");
  assert.equal(classifyProviderRequestFailure(new Error('HTTP 400: {"error":{"code":"context_length_exceeded"}}')), null);
  assert.equal(classifyProviderRequestFailure(new Error('HTTP 429: {"error":{"code":"insufficient_quota"}}')).kind, "rejected");
  assert.equal(classifyProviderRequestFailure(new Error("请求失败: MODEL_NETWORK_TRANSIENT: error sending request")).kind, "transient");
  assert.equal(classifyProviderRequestFailure(new Error('HTTP 529: {"error":{"type":"overloaded_error"}}')).kind, "transient");
  assert.equal(classifyProviderRequestFailure(new Error('HTTP 400: {"error":{"code":400,"status":"INVALID_ARGUMENT"}}')).code, "INVALID_ARGUMENT");
  assert.deepEqual(
    classifyProviderRequestFailure(new Error('HTTP 503 Service Unavailable: {"error":{"type":"server_error"}}\nRetry-After: 12')),
    { kind: "transient", status: 503, code: "server_error", retryAfterMs: 12_000 },
  );
});

test("the shared lifecycle deadline is a boundary, not a transport recovery", async () => {
  const aggregate = executeAggregate();
  let checkpoint = runtime.createRuntimeV2Checkpoint({
    revision: aggregate.events.length,
    aggregate,
    updatedAt: aggregate.updatedAt,
  });
  let clock = aggregate.updatedAt;
  let id = 0;
  const controller = new runtime.RuntimeV2Controller({
    checkpoint: {
      async load() {
        return checkpoint;
      },
      async append(input) {
        const appended = runtime.appendRuntimeV2Checkpoint({
          checkpoint,
          owner: input.owner,
          expectedRevision: input.expectedRevision,
          event: input.event,
        });
        if (appended.checkpoint) checkpoint = appended.checkpoint;
        return appended;
      },
    },
    provider: {
      async request() {
        throw new runtime.RuntimeV2LifecycleDeadlineError();
      },
    },
    tool: {
      async execute() {
        throw new Error("tool execution is outside this deadline test");
      },
    },
    scheduler: {
      async execute() {
        throw new Error("child scheduling is outside this deadline test");
      },
    },
    projection: {
      async publish() {},
    },
    clockId: {
      now: () => ++clock,
      nextId: (scope) => `${scope}-${++id}`,
      nextIdempotencyKey: ({ kind }) => `${kind}-${++id}`,
    },
  }, {
    aggregate,
    revision: checkpoint.revision,
  });

  assert.equal(await controller.driveOnce(), true);
  const after = controller.snapshot().aggregate;
  const completion = after.events.findLast((candidate) =>
    candidate.type === "command.completed"
  );
  assert.equal(completion.status, "canceled");
  assert.equal(
    after.events.some((candidate) =>
      candidate.type === "recovery.recorded" ||
      candidate.type === "recovery.exhausted"
    ),
    false,
  );
  assert.equal(
    runtime.summarizeRuntimeV2ExecuteEvidence(after, {
      isMutationToolName: (name) => name === "apply_patch",
    }).failedProviderRequestCount,
    0,
  );
});

test("presentation counts repeated source receipts as one evidence fact without rewriting the ledger", () => {
  let state = executeAggregate();
  for (const [id, target, version] of [
    ["source-main-first", "src/main.js", "sha-main"],
    ["source-main-repeat", "src/main.js", "sha-main"],
    ["source-toolbar", "src/toolbar.js", "sha-toolbar"],
  ]) {
    state = runtime.transition(state, event(state, "observation.recorded", {
      run: baseRun,
      evidence: {
        id,
        kind: "source",
        target,
        version,
      },
    }));
  }

  assert.equal(state.evidence.length, 3);
  assert.equal(runtime.countDistinctRuntimeV2EvidenceFacts(state.evidence), 2);
  const finalProjection = runtime.buildRuntimeV2FinalProjection(
    state,
    "final-evidence-count",
    "error",
    "lifecycle deadline",
  );
  assert.doesNotMatch(finalProjection.markdown, /已保留 \d+ 条证据/);
  assert.match(finalProjection.markdown, /### 执行遇到错误/);
  assert.equal(runtime.countDistinctRuntimeV2EvidenceFacts([
    {
      id: "grep-first",
      kind: "tool",
      target: "src",
      version: null,
    },
    {
      id: "grep-second",
      kind: "tool",
      target: "src",
      version: null,
    },
    {
      id: "source-unversioned-first",
      kind: "source",
      target: "workspace",
      version: null,
    },
    {
      id: "source-unversioned-second",
      kind: "source",
      target: "workspace",
      version: null,
    },
  ]), 4);
});

test("nullish provider rejections stay on the recoverable request path", () => {
  const state = executeAggregate();
  const provider = commandFor(state, "request_model", "provider-nullish", {
    mode: "execute",
  });
  for (const rejection of [null, undefined]) {
    const failure = runtime.runtimeV2ProviderAttemptFailure(rejection);
    assert.equal(
      runtime.isRuntimeV2ProviderTransportsUnavailableError(failure),
      false,
    );
    const decision = runtime.decideRuntimeV2CommandFailureRecovery({
      aggregate: state,
      command: provider,
      error: failure,
    });
    assert.equal(decision.kind, "record");
    assert.equal(decision.scope, "transport");
  }
});

test("failed provider requests stay durable on the shared request path", () => {
  let state = executeAggregate();
  const first = runtime.decideNextCommands(state)[0];
  assert.equal(first.kind, "request_model");
  state = schedule(state, first);
  state = runtime.transition(state, event(state, "command.completed", {
    run: baseRun,
    idempotencyKey: first.idempotencyKey,
    status: "failed",
  }));

  const second = runtime.decideNextCommands(state)[0];
  assert.equal(second.kind, "request_model");
  assert.equal(
    second.payload.actionFingerprint,
    first.payload.actionFingerprint,
    "a failed provider attempt does not change the semantic request identity",
  );

  state = schedule(state, second);
  state = runtime.transition(state, event(state, "command.completed", {
    run: baseRun,
    idempotencyKey: second.idempotencyKey,
    status: "failed",
  }));
  const third = runtime.decideNextCommands(state)[0];
  assert.equal(
    third.payload.actionFingerprint,
    first.payload.actionFingerprint,
  );
  assert.equal(
    runtime.summarizeRuntimeV2ExecuteEvidence(state, {
      isMutationToolName: (name) => name === "apply_patch",
    }).failedProviderRequestCount,
    2,
  );

  state = runtime.transition(state, event(state, "observation.recorded", {
    run: baseRun,
    evidence: {
      id: "source-after-pivot",
      kind: "source",
      target: "src/main.js",
      version: "sha-after-pivot",
    },
  }));
  const afterProgress = runtime.decideNextCommands(state)[0];
  assert.equal(afterProgress.kind, "request_model");
});

test("provider request identity and diagnostics survive the 256 receipt window", () => {
  let state = executeAggregate();
  let latest = null;
  for (let attempt = 1; attempt <= 257; attempt += 1) {
    const command = runtime.decideNextCommands(state)[0];
    assert.equal(command.kind, "request_model");
    assert.equal(command.payload.attempt, attempt);
    if (latest) assert.notEqual(command.idempotencyKey, latest.idempotencyKey);
    latest = command;
    state = schedule(state, command);
    state = runtime.transition(state, event(state, "command.completed", {
      run: baseRun,
      idempotencyKey: command.idempotencyKey,
      status: "failed",
    }));
  }

  assert.equal(state.completedCommands.length, 256);
  const next = runtime.decideNextCommands(state)[0];
  assert.equal(next.kind, "request_model");
  assert.equal(next.payload.attempt, 258);
  assert.notEqual(next.idempotencyKey, latest.idempotencyKey);
  assert.equal(
    runtime.summarizeRuntimeV2ExecuteEvidence(state, {
      isMutationToolName: (name) => name === "apply_patch",
    }).failedProviderRequestCount,
    257,
  );
});

test("new source reads preserve effect pressure until a mutation commits", () => {
  let state = executeAggregate();
  state = providerResult(state, {
    toolCalls: [{
      id: "read-main-for-effect",
      name: "read_file",
      arguments: { path: "src/main.js" },
    }],
  });
  state = executePendingTool(state, {
    type: "tool.completed",
    status: "succeeded",
    evidence: [{
      id: "source-main-for-effect",
      kind: "source",
      target: "src/main.js",
      version: "sha-main-for-effect",
    }],
  });

  const afterFirstSource = runtime.decideNextCommands(state)[0];
  assert.deepEqual(afterFirstSource.payload.effectPressure, {
    schemaVersion: "runtime-v2-effect-pressure.v1",
    reason: "source_only_frontier",
    mutationBoundarySequence: 0,
    sourceBoundarySequence: state.events.at(-1).sequence,
    latestSourceEvidenceId: "source-main-for-effect",
  });

  state = providerResult(state, {
    toolCalls: [{
      id: "read-toolbar-for-effect",
      name: "read_file",
      arguments: { path: "src/components/toolbar.js" },
    }],
  });
  state = executePendingTool(state, {
    type: "tool.completed",
    status: "succeeded",
    evidence: [{
      id: "source-toolbar-for-effect",
      kind: "source",
      target: "src/components/toolbar.js",
      version: "sha-toolbar-for-effect",
    }],
  });

  const afterSecondSource = runtime.decideNextCommands(state)[0];
  assert.equal(
    afterSecondSource.payload.effectPressure.reason,
    "source_only_frontier",
  );
  assert.equal(
    afterSecondSource.payload.effectPressure.latestSourceEvidenceId,
    "source-toolbar-for-effect",
  );
  assert.equal(
    runtime.runtimeV2ActionFingerprint({
      ...afterFirstSource,
      payload: {
        ...afterFirstSource.payload,
        effectPressure: afterSecondSource.payload.effectPressure,
      },
    }),
    afterFirstSource.payload.actionFingerprint,
    "effect pressure changes request guidance without changing action identity",
  );

  state = providerResult(state, {
    toolCalls: [{
      id: "patch-main-for-effect",
      name: "apply_patch",
      arguments: {
        patch:
          "*** Begin Patch\n*** Update File: src/main.js\n@@\n-old\n+new\n*** End Patch",
      },
    }],
  });
  state = executePendingTool(state, {
    type: "tool.completed",
    status: "succeeded",
    evidence: [{
      id: "mutation-main-for-effect",
      kind: "mutation",
      target: "src/main.js",
      version: "sha-main-after-effect",
    }],
  });

  assert.equal(runtime.deriveRuntimeV2EffectPressure(state), null);
});

test("a cached source receipt closes the tool pair without creating evidence or recovery state", () => {
  let state = executeAggregate();
  const failedRequest = runtime.decideNextCommands(state)[0];
  state = schedule(state, failedRequest);
  state = runtime.transition(state, event(state, "command.completed", {
    run: baseRun,
    idempotencyKey: failedRequest.idempotencyKey,
    status: "failed",
  }));

  state = providerResult(state, {
    toolCalls: [{
      id: "replay-main",
      name: "read_file",
      arguments: { path: "src/main.js" },
    }],
  });
  state = executePendingTool(state, {
    type: "tool.completed",
    status: "succeeded",
    receiptOrigin: "replayed",
    evidence: [],
  });

  const next = runtime.decideNextCommands(state)[0];
  assert.equal(next.kind, "request_model");
  assert.equal(state.evidence.length, 0);
});

test("1000 unchanged safe-read replays coalesce to one non-terminal soft signal per mutation boundary", () => {
  let state = executeAggregate();
  state = providerResult(state, {
    toolCalls: [{
      id: "replay-main-stress",
      name: "read_file",
      arguments: { path: "src/main.js" },
    }],
  });
  state = executePendingTool(state, {
    type: "tool.completed",
    status: "succeeded",
    receiptOrigin: "replayed",
    evidence: [],
  });

  let recordedRepeatCount = 0;
  for (let replay = 0; replay < 1_000; replay += 1) {
    const shouldRecord = runtime.shouldRecordRuntimeV2SoftSignal({
      aggregate: state,
      signal: "repeat",
    });
    if (!shouldRecord) continue;
    recordedRepeatCount += 1;
    state = runtime.transition(state, event(state, "soft_signal.observed", {
      run: baseRun,
      signal: "repeat",
    }));
  }

  assert.equal(recordedRepeatCount, 1);
  assert.equal(
    state.events.filter((candidate) =>
      candidate.type === "soft_signal.observed" &&
      candidate.signal === "repeat"
    ).length,
    1,
  );
  const next = runtime.decideNextCommands(state)[0];
  assert.equal(next.kind, "request_model");
  assert.equal(state.terminalOutcome, null);
  assert.equal(
    state.events.some((candidate) =>
      candidate.type === "run.completed" ||
      candidate.type === "turn.completed"
    ),
    false,
  );

  state = providerResult(state, {
    toolCalls: [{
      id: "mutation-after-replay-pressure",
      name: "apply_patch",
      arguments: {
        patch:
          "*** Begin Patch\n*** Update File: src/main.js\n@@\n-old\n+new\n*** End Patch",
      },
    }],
  });
  state = executePendingTool(state, {
    type: "tool.completed",
    status: "succeeded",
    evidence: [{
      id: "mutation-after-replay-pressure",
      kind: "mutation",
      target: "src/main.js",
      version: "sha-main-after-replay-pressure",
    }],
  });
  assert.equal(
    runtime.shouldRecordRuntimeV2SoftSignal({
      aggregate: state,
      signal: "repeat",
    }),
    true,
    "a committed mutation opens a new read/modify/verify boundary",
  );
  state = runtime.transition(state, event(state, "soft_signal.observed", {
    run: baseRun,
    signal: "repeat",
  }));
  assert.equal(
    runtime.shouldRecordRuntimeV2SoftSignal({
      aggregate: state,
      signal: "repeat",
    }),
    false,
  );
  assert.equal(state.terminalOutcome, null);
});

test("an unchanged source replay keeps one soft repeat signal until progress", () => {
  let state = executeAggregate();
  const recordRepeatIfNeeded = () => {
    assert.equal(
      runtime.shouldRecordRuntimeV2SoftSignal({
        aggregate: state,
        signal: "repeat",
      }),
      state.events.every((candidate) =>
        candidate.type !== "soft_signal.observed" ||
        candidate.signal !== "repeat"
      ),
    );
    if (
      runtime.shouldRecordRuntimeV2SoftSignal({
        aggregate: state,
        signal: "repeat",
      })
    ) {
      state = runtime.transition(state, event(state, "soft_signal.observed", {
        run: baseRun,
        signal: "repeat",
      }));
    }
  };
  const completeRead = (id) => {
    state = providerResult(state, {
      toolCalls: [{
        id,
        name: "read_file",
        arguments: {
          path: "src/main.js",
          start_line: 220,
          end_line: 350,
          max_lines: 100,
        },
      }],
    });
    state = executePendingTool(state, {
      type: "tool.completed",
      status: "succeeded",
      evidence: [{
        id: `${id}-evidence`,
        kind: "source",
        target: "src/main.js",
        version: "sha-main-v1",
      }],
    });
  };

  completeRead("read-initial");
  for (let replay = 1; replay <= 2; replay += 1) {
    completeRead(`read-repeat-${replay}`);
    recordRepeatIfNeeded();
    const next = runtime.decideNextCommands(state)[0];
    assert.equal(next.kind, "request_model");
    assert.equal(state.terminalOutcome, null);
  }
});

test("legacy replay pressure remains non-terminal without entering the provider request", () => {
  const state = executeAggregate();
  const legacyReplayEvents = Array.from({ length: 1_000 }, (_, index) => ({
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    sequence: state.nextSequence + index,
    eventId: `legacy-repeat-${index}`,
    at: state.updatedAt + index + 1,
    type: "soft_signal.observed",
    run: baseRun,
    signal: "repeat",
  }));
  const legacyState = {
    ...state,
    events: [...state.events, ...legacyReplayEvents],
  };

  const next = runtime.decideNextCommands(legacyState)[0];
  assert.equal(next.kind, "request_model");
  assert.equal(legacyState.terminalOutcome, null);
});

test("a provider admission rejection stays non-executable and drives soft recovery", () => {
  let state = executeAggregate();
  state = providerResult(state, {
    toolCalls: [],
    diagnostics: [{
      code: "repeated_action_rejected",
      message: "already_rejected:read_file:opaque-action-id",
      retryable: true,
    }],
  });
  const firstRecoveryAt = state.updatedAt;

  let next = runtime.decideNextCommands(state)[0];
  assert.equal(next.kind, "request_model");
  assert.deepEqual(next.payload.recoveryPressure, {
    schemaVersion: "runtime-v2-provider-recovery.v1",
    reason: "repeated_action_rejected",
    occurrence: 1,
    stage: "reconsider",
  });
  assert.equal(state.pendingToolCalls.length, 0);
  assert.equal(state.terminalOutcome, null);

  state = providerResult(state, {
    toolCalls: [],
    diagnostics: [{
      code: "repeated_action_rejected",
      message: "already_rejected:read_file:opaque-action-id",
      retryable: true,
    }],
  });
  next = runtime.decideNextCommands(state)[0];
  assert.deepEqual(next.payload.recoveryPressure, {
    schemaVersion: "runtime-v2-provider-recovery.v1",
    reason: "repeated_action_rejected",
    occurrence: 2,
    stage: "reframe",
  });
  assert.equal(
    runtime.deriveRuntimeV2ProviderRecoveryWindow(state)?.startedAt,
    firstRecoveryAt,
    "the recovery-stall lease must resume from canonical ledger time after an app restart",
  );
  assert.equal(
    runtime.summarizeRuntimeV2ExecuteEvidence(state, {
      isMutationToolName: (name) => name === "apply_patch",
    }).failedProviderRequestCount,
    2,
    "adapter-level non-actionable decisions must be counted even when the HTTP streams succeeded",
  );

  let lease = runtime.advanceRuntimeV2ProviderRecoveryStallLease({
    current: null,
    pressure: next.payload.recoveryPressure,
    now: 1_000,
  });
  assert.equal(lease?.startedAt, 1_000);
  assert.equal(
    runtime.runtimeV2ProviderRecoveryStallExpired(
      lease,
      1_000 + runtime.RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS - 1,
    ),
    false,
  );
  assert.equal(
    runtime.runtimeV2ProviderRecoveryStallExpired(
      lease,
      1_000 + runtime.RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS,
    ),
    true,
  );
  lease = runtime.advanceRuntimeV2ProviderRecoveryStallLease({
    current: lease,
    pressure: null,
    now: 1_000 + runtime.RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS,
  });
  assert.equal(
    lease,
    null,
    "a new actionable decision/evidence boundary clears the stall lease instead of imposing a total task duration",
  );
});

test("failed tool effects remain consecutive provider no-progress decisions", () => {
  let state = executeAggregate();
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    state = providerResult(state, {
      toolCalls: [{
        id: `failed-read-${attempt}`,
        name: "read_file",
        arguments: {
          path: "src/main.js",
          start_line: attempt,
          end_line: attempt + 20,
        },
      }],
    });
    state = executePendingTool(state, {
      type: "tool.completed",
      status: "failed",
      failureKind: "not_authorized",
      evidence: [],
    });
    const pressure = runtime.deriveRuntimeV2ProviderRecoveryPressure(state);
    assert.equal(pressure?.occurrence, attempt);
    assert.equal(pressure?.reason, "tool_execution_failed");
    assert.equal(
      pressure?.stage,
      attempt === 1 ? "reconsider" : attempt === 2 ? "reframe" : "alternative",
    );
  }
  assert.equal(
    runtime.deriveRuntimeV2ProviderRecoveryPressure(state)?.occurrence,
    3,
    "the count remains a strategy signal but cannot conclude the parent Run",
  );
});

test("a macOS wait cannot exhaust the recovery budget or reset failed action pressure", () => {
  let state = providerResult(executeAggregate(), { toolCalls: [], diagnostics: [] });
  const original = runtime.deriveRuntimeV2ProviderRecoveryWindow(state).startedAt;
  state = providerResult(state, { diagnostics: [], toolCalls: [
    { id: "probe", name: "run_command", arguments: { command: "tool status" } },
  ] });
  const pause = 1_511_998;
  state = executePendingTool(state, { type: "tool.completed", status: "failed", failureKind: "execution_failed",
    failureReasonCode: "command_exit_nonzero", evidence: [], systemPermissionWaitMs: pause, at: state.updatedAt + pause + 100 });
  const restored = runtime.replayRuntimeV2Events(state.events);
  const window = runtime.deriveRuntimeV2ProviderRecoveryWindow(restored);
  assert.equal(window.startedAt, original + pause);
  assert.equal(window.pressure.occurrence, 2);
  assert.equal(runtime.runtimeV2ProviderRecoveryStallExpired(window, restored.updatedAt), false);
});

test("approval waiting is subtracted from recovery time and survives cold replay", () => {
  let state = providerResult(executeAggregate(), { toolCalls: [], diagnostics: [] });
  const original = runtime.deriveRuntimeV2ProviderRecoveryWindow(state).startedAt;
  state = runtime.transition(state, event(state, "run.wait_started", { run: baseRun, commandKey: "effect", requestId: "approval", at: original + 100 }));
  state = runtime.transition(state, event(state, "run.wait_ended", { run: baseRun, commandKey: "effect", requestId: "approval", at: original + 10_100 }));
  const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
  const restored = runtime.normalizeRuntimeV2Checkpoint(runtime.serializeRuntimeV2CheckpointMap({ [baseTurn.turnId]: checkpoint })[baseTurn.turnId]).aggregate;
  assert.equal(runtime.deriveRuntimeV2ProviderRecoveryWindow(restored).startedAt, original + 10_000);
  const lease = runtime.advanceRuntimeV2ProviderRecoveryStallLease({ current: { startedAt: original },
    pressure: runtime.deriveRuntimeV2ProviderRecoveryPressure(restored), startedAt: original + 10_000, now: original + 10_100 });
  assert.equal(lease.startedAt, original + 10_000);
});

test("replayed and unchanged source results cannot renew a recovery lease", () => {
  let state = providerResult(executeAggregate(), { toolCalls: [{ id: "read-1", name: "read_file", arguments: { path: "a.ts" } }] });
  state = executePendingTool(state, { type: "tool.completed", status: "succeeded", modelContent: "same source",
    evidence: [{ id: "E1", kind: "read", target: "a.ts", version: "v1", summary: "Source" }] });
  state = providerResult(state, { toolCalls: [], diagnostics: [] });
  const original = runtime.deriveRuntimeV2ProviderRecoveryWindow(state).startedAt;
  for (const [index, origin] of [[2, "replayed"], [3, "executed"]]) {
    state = providerResult(state, { toolCalls: [{ id: `read-${index}`, name: "read_file", arguments: { path: "a.ts" } }] });
    state = executePendingTool(state, { type: "tool.completed", status: "succeeded", receiptOrigin: origin, modelContent: "same source",
      evidence: [{ id: `E${index}`, kind: "read", target: "a.ts", version: "v1", summary: "Source" }] });
    assert.equal(runtime.deriveRuntimeV2ProviderRecoveryWindow(state).startedAt, original);
  }
  state = providerResult(state, { toolCalls: [{ id: "new-source", name: "read_file", arguments: { path: "a.ts" } }] });
  state = executePendingTool(state, { type: "tool.completed", status: "succeeded", modelContent: "changed source",
    evidence: [{ id: "E4", kind: "read", target: "a.ts", version: "v2", summary: "New source" }] });
  assert.equal(runtime.deriveRuntimeV2ProviderRecoveryWindow(state), null);
});

test("prose without a tool is non-actionable while execute or validate debt remains", () => {
  for (const phase of ["observing", "validating"]) {
    let state = {
      ...executeAggregate(),
      phase,
    };
    state = providerResult(state, {
      visibleText:
        "I have reviewed the implementation and would continue fixing it.",
    });
    const next = runtime.decideNextCommands(state)[0];
    assert.equal(next.kind, "request_model");
    assert.deepEqual(next.payload.recoveryPressure, {
      schemaVersion: "runtime-v2-provider-recovery.v1",
      reason: "non_actionable_response",
      occurrence: 1,
      stage: "reconsider",
    });
    assert.equal(
      next.payload.mode,
      phase === "validating" ? "validate" : "execute",
    );
  }
});

test("action fingerprints stay fixed-size regardless of tool payload size", () => {
  const small = runtime.runtimeV2ActionFingerprint(commandFor(
    executeAggregate(),
    "execute_tool",
    "small-fingerprint",
    {
      toolName: "replace_in_file",
      arguments: {
        path: "src/main.js",
        search_text: "old",
        replace_text: "new",
      },
    },
  ));
  const large = runtime.runtimeV2ActionFingerprint(commandFor(
    executeAggregate(),
    "execute_tool",
    "large-fingerprint",
    {
      toolName: "replace_in_file",
      arguments: {
        path: "src/main.js",
        search_text: "old".repeat(100_000),
        replace_text: "new".repeat(100_000),
      },
    },
  ));

  assert.match(small, /^runtime-v2-action-sha256-[0-9a-f]{64}$/);
  assert.match(large, /^runtime-v2-action-sha256-[0-9a-f]{64}$/);
  assert.equal(small.length, large.length);
  assert.notEqual(small, large);
});

test("persisted Runtime checkpoints contain one canonical event ledger", () => {
  const aggregate = executeAggregate();
  const checkpoint = runtime.createRuntimeV2Checkpoint({
    revision: 2,
    aggregate,
    updatedAt: aggregate.updatedAt,
  });
  const persisted = runtime.serializeRuntimeV2CheckpointMap({
    [baseTurn.turnId]: checkpoint,
  });
  const encoded = JSON.stringify(persisted);
  const envelope = persisted[baseTurn.turnId];

  assert.equal(envelope.schemaVersion, "turn-runtime-checkpoint.v5");
  assert.equal(Object.hasOwn(envelope, "aggregate"), false);
  assert.equal(Object.hasOwn(envelope, "scheduledCommands"), false);
  assert.equal(envelope.events.length, aggregate.events.length);
  assert.ok(encoded.length < JSON.stringify({
    [baseTurn.turnId]: checkpoint,
  }).length);

  const restored = runtime.normalizeRuntimeV2CheckpointMap(persisted, baseTurn);
  assert.deepEqual(
    restored[baseTurn.turnId].aggregate.events,
    aggregate.events,
  );
});

test("an unclassified acceptance slot survives checkpoint JSON", () => {
  const aggregate = executeAggregate("observing", [null]);
  const checkpoint = runtime.createRuntimeV2Checkpoint({
    revision: 1,
    aggregate,
    updatedAt: aggregate.updatedAt,
  });
  const wire = JSON.parse(JSON.stringify(
    runtime.serializeRuntimeV2CheckpointMap({
      [baseTurn.turnId]: checkpoint,
    }),
  ));
  const restored = runtime.normalizeRuntimeV2CheckpointMap(wire, baseTurn);

  assert.deepEqual(
    restored[baseTurn.turnId].aggregate.objective
      .acceptanceEvidenceRequirements,
    [null],
  );
});

test("Runtime checkpoints retain the typed subagent requirement", () => {
  const aggregate = runtime.transition(null, event(null, "turn.admitted", {
    turn: baseTurn,
    strategy: "plan",
    subagentRequirement: "required",
    objective: "Prepare a reviewed change with one planning child.",
    constraints: [],
    acceptanceCriteria: [],
  }));
  const checkpoint = runtime.createRuntimeV2Checkpoint({
    revision: 1,
    aggregate,
    updatedAt: aggregate.updatedAt,
  });
  const restored = runtime.normalizeRuntimeV2CheckpointMap(
    runtime.serializeRuntimeV2CheckpointMap({
      [baseTurn.turnId]: checkpoint,
    }),
    baseTurn,
  );

  assert.equal(
    restored[baseTurn.turnId].aggregate.subagentRequirement,
    "required",
  );
});

test("one thousand bounded events persist and replay below the checkpoint size budget", () => {
  let aggregate = executeAggregate();
  for (let index = 0; index < 998; index += 1) {
    const projection = {
      id: `stress-projection-${index}`,
      audience: "timeline",
      markdown: `Bounded progress ${index}`,
      kind: "timeline",
      dedupeKey: `stress-${index}`,
    };
    aggregate = runtime.transition(
      aggregate,
      event(aggregate, "projection.published", {
        run: baseRun,
        audience: projection.audience,
        projectionId: projection.id,
        projection,
      }),
    );
  }
  const persisted = runtime.serializeRuntimeV2CheckpointMap({
    [baseTurn.turnId]: runtime.createRuntimeV2Checkpoint({
      revision: aggregate.events.length,
      aggregate,
      updatedAt: aggregate.updatedAt,
    }),
  });
  const encoded = JSON.stringify(persisted);
  const restored = runtime.normalizeRuntimeV2CheckpointMap(
    JSON.parse(encoded),
    baseTurn,
  );

  assert.equal(persisted[baseTurn.turnId].events.length, 1_000);
  assert.ok(encoded.length < 2_000_000, `encoded checkpoint was ${encoded.length} chars`);
  assert.equal(restored[baseTurn.turnId].aggregate.events.length, 1_000);
});

test("emergency terminal envelope is a strict localized whitelist and ignores recursive Store state", () => {
  const envelope = runtime.createRuntimeV2EmergencyTerminalEnvelope({
    owner: baseTurn,
    run: baseRun,
    resultKind: "partial",
    reasonCode: "checkpoint_persist_failed",
    language: "zh",
    at: 1_800_000_000_000,
    lastRevision: 2,
    hasMutation: true,
  });
  const contaminated = {
    ...envelope,
    events: [{ modelText: "must-not-persist" }],
    modelText: "must-not-persist",
  };
  contaminated.store = contaminated;

  const normalized =
    runtime.normalizeRuntimeV2EmergencyTerminalEnvelope(
      contaminated,
      baseTurn,
    );
  assert.ok(normalized);
  assert.deepEqual(Object.keys(normalized).sort(), [
    "at",
    "hasMutation",
    "lastRevision",
    "owner",
    "reason",
    "reasonCode",
    "resultKind",
    "run",
    "schemaVersion",
  ]);
  assert.equal(JSON.stringify(normalized).includes("must-not-persist"), false);
  assert.equal(
    runtime.normalizeRuntimeV2EmergencyTerminalEnvelope({
      ...envelope,
      reason: "{\"backend\":\"raw failure\"}",
    }, baseTurn),
    null,
    "raw backend errors must not become user-visible durable reasons",
  );
});

test("emergency terminal CAS rejects owner or revision drift and seals an exact active run", () => {
  const aggregate = executeAggregate();
  const checkpoint = runtime.createRuntimeV2Checkpoint({
    revision: aggregate.events.length,
    aggregate,
    updatedAt: aggregate.updatedAt,
  });
  const envelope = runtime.createRuntimeV2EmergencyTerminalEnvelope({
    owner: baseTurn,
    run: baseRun,
    resultKind: "error",
    reasonCode: "checkpoint_event_budget_exceeded",
    language: "en",
    at: 1_800_000_000_000,
    lastRevision: checkpoint.revision,
    hasMutation: false,
  });
  const exact = runtime.commitRuntimeV2EmergencyTerminalEnvelope({
    checkpoint,
    currentEnvelope: null,
    owner: baseTurn,
    run: baseRun,
    expectedRevision: checkpoint.revision,
    envelope,
  });
  assert.equal(exact.disposition, "committed");
  assert.equal(
    runtime.commitRuntimeV2EmergencyTerminalEnvelope({
      checkpoint,
      currentEnvelope: envelope,
      owner: baseTurn,
      run: baseRun,
      expectedRevision: checkpoint.revision,
      envelope,
    }).disposition,
    "idempotent",
  );
  assert.equal(
    runtime.commitRuntimeV2EmergencyTerminalEnvelope({
      checkpoint,
      currentEnvelope: null,
      owner: baseTurn,
      run: baseRun,
      expectedRevision: checkpoint.revision + 1,
      envelope,
    }).disposition,
    "conflict",
  );
  assert.equal(
    runtime.commitRuntimeV2EmergencyTerminalEnvelope({
      checkpoint,
      currentEnvelope: null,
      owner: { ...baseTurn, workspaceKey: "/other" },
      run: baseRun,
      expectedRevision: checkpoint.revision,
      envelope,
    }).disposition,
    "conflict",
  );
});

test("checkpoint pressure stays bounded at 2048 events and 8 MiB", () => {
  assert.equal(runtime.MAX_RUNTIME_V2_CHECKPOINT_EVENTS, 2_048);
  assert.equal(runtime.MAX_RUNTIME_V2_CHECKPOINT_CHARS, 8_388_608);
  const aggregate = executeAggregate();
  const overEventBudget = {
    ...aggregate,
    events: Array.from(
      { length: runtime.MAX_RUNTIME_V2_CHECKPOINT_EVENTS + 1 },
      (_, index) => ({
        ...aggregate.events[index % aggregate.events.length],
        eventId: `over-budget-${index}`,
        sequence: index,
      }),
    ),
  };
  assert.throws(
    () => runtime.createRuntimeV2Checkpoint({
      revision: overEventBudget.events.length,
      aggregate: overEventBudget,
      updatedAt: aggregate.updatedAt,
    }),
    (error) =>
      error?.reasonCode === "checkpoint_event_budget_exceeded",
  );

  const checkpoint = runtime.createRuntimeV2Checkpoint({
    revision: aggregate.events.length,
    aggregate,
    updatedAt: aggregate.updatedAt,
  });
  assert.throws(
    () => runtime.assertRuntimeV2CheckpointPersistable({
      ...checkpoint,
      events: [{
        giantUnknownPayload:
          "x".repeat(runtime.MAX_RUNTIME_V2_CHECKPOINT_CHARS + 1_024),
      }],
    }),
    (error) =>
      error?.reasonCode === "checkpoint_size_budget_exceeded",
  );
});

test("terminal v3 and v4 checkpoints remain read-only compatible", () => {
  let aggregate = executeAggregate("finalizing");
  const outcome = {
    resultKind: "error",
    reason: "legacy terminal",
    completedAt: aggregate.updatedAt + 1,
    finalProjectionId: "legacy-final",
  };
  aggregate = runtime.transition(
    aggregate,
    event(aggregate, "run.completed", {
      run: baseRun,
      outcome,
    }),
  );
  aggregate = runtime.transition(
    aggregate,
    event(aggregate, "projection.published", {
      run: baseRun,
      audience: "final",
      projectionId: outcome.finalProjectionId,
      projection: {
        id: outcome.finalProjectionId,
        audience: "final",
        markdown: "legacy terminal",
        kind: "final",
        dedupeKey: "legacy-final",
      },
    }),
  );
  aggregate = runtime.transition(
    aggregate,
    event(aggregate, "turn.completed", {
      turn: baseTurn,
      runId: baseRun.runId,
      outcome,
    }),
  );
  for (const schemaVersion of [
    "turn-runtime-checkpoint.v3",
    "turn-runtime-checkpoint.v4",
  ]) {
    const legacy = {
      schemaVersion,
      engineVersion: runtime.RUNTIME_V2_ENGINE_VERSION,
      revision: aggregate.events.length,
      owner: baseTurn,
      aggregate,
      events: aggregate.events,
      scheduledCommands: aggregate.scheduledCommands,
      aggregateDigest: runtime.runtimeV2AggregateDigest(aggregate),
      updatedAt: aggregate.updatedAt,
    };
    const restored = runtime.normalizeRuntimeV2Checkpoint(
      legacy,
      baseTurn,
    );
    assert.ok(restored, `${schemaVersion} should remain readable`);
    assert.equal(restored.migratedFrom, schemaVersion);
    assert.equal(restored.migrationDisposition, "terminal_read_only");
    assert.equal(restored.aggregate.terminalOutcome.resultKind, "error");
  }
});

test("both runtime context budget checks emit RuntimeContextBudgetExceededError and classify as context hard_stop", () => {
  const {
    boundRuntimeMessageGroupsToInputBudget,
    RuntimeContextBudgetExceededError,
    RUNTIME_CONTEXT_BUDGET_EXCEEDED,
    isRuntimeContextBudgetExceededError,
  } = loadTs("src/lib/runtimeContextBudget.ts");
  const { createRuntimeV2ExecuteRequestAssembler } = loadTs(
    "src/store/runtime/executionProviderRequestContext.ts",
  );
  const { deriveRuntimeV2ProviderEffectFacts } = loadTs(
    "src/store/runtime/executionProviderEffectFacts.ts",
  );

  let err1 = null;
  try {
    boundRuntimeMessageGroupsToInputBudget(
      [
        { role: "system", content: "S".repeat(400) },
        { role: "user", content: "U".repeat(800) },
      ],
      20,
    );
  } catch (error) {
    err1 = error;
  }
  assert.ok(err1 instanceof RuntimeContextBudgetExceededError);
  assert.equal(isRuntimeContextBudgetExceededError(err1), true);
  assert.equal(err1.code, RUNTIME_CONTEXT_BUDGET_EXCEEDED);
  assert.equal(
    runtime.runtimeV2RecoveryScopeForCommandFailure({ kind: "request_model" }, err1),
    "context",
  );

  const assembler = createRuntimeV2ExecuteRequestAssembler({
    workspace: "/fixture",
    contextLimit: 4096,
    inputBudget: 200,
    maxOutputTokens: 512,
    toolSchemaTokens: 30,
    providerEffectFacts: deriveRuntimeV2ProviderEffectFacts(null),
    preferWorkset: false,
    pruneStaleExamplesForAlternativeRecovery: false,
    decisionInstructionFor: () => ({ role: "system", content: "Decision note" }),
    protocolInstructions: [],
    visualMessages: [],
    projectHistory: (messages) => [
      ...messages,
      { role: "system", content: "Projected content ".repeat(20) },
    ],
    measureMessages: (msgs) =>
      msgs.reduce((sum, m) => sum + (typeof m.content === "string" ? m.content.length : 100), 0),
    clearCoverage: () => {},
  });

  let err2 = null;
  try {
    assembler([{ role: "user", content: "Short objective" }]);
  } catch (error) {
    err2 = error;
  }
  assert.ok(err2, "complete request assembler throws when final assembled tokens exceed inputBudget");
  assert.match(err2.message, /complete provider request exceeds the Run input budget/);
  assert.equal(isRuntimeContextBudgetExceededError(err2), true);
  assert.equal(runtime.isRuntimeContextBudgetExceededError(err2), true);
  assert.equal(err2.code, RUNTIME_CONTEXT_BUDGET_EXCEEDED);
  assert.equal(
    runtime.runtimeV2RecoveryScopeForCommandFailure({ kind: "request_model" }, err2),
    "context",
  );

  const state = executeAggregate();
  const cmd = commandFor(state, "request_model", "req-over-budget", { mode: "execute" });
  const recoveryDecision = runtime.decideRuntimeV2CommandFailureRecovery({
    aggregate: state,
    command: cmd,
    error: err2,
  });
  assert.deepEqual(recoveryDecision, {
    kind: "hard_stop",
    scope: "context",
    fingerprint: `context:${runtime.runtimeV2ActionFingerprint(cmd)}`,
    reason: RUNTIME_CONTEXT_BUDGET_EXCEEDED,
    publish: true,
  });
});

test("runtime_context_budget_exceeded atomically derives context exhaustion from failed command.completed across crash restart", async () => {
  const { RuntimeContextBudgetExceededError, RUNTIME_CONTEXT_BUDGET_EXCEEDED } = loadTs(
    "src/lib/runtimeContextBudgetError.ts",
  );
  const { localizedRuntimeV2FinalProjection } = loadTs(
    "src/store/runtime/projectionTerminal.ts",
  );

  // Case A: No net workspace edits -> concludes as "error" after single failed event + crash/restart
  let errorRequests = 0;
  const errorFixture = providerRecoveryFixture(async () => {
    errorRequests += 1;
    throw new RuntimeContextBudgetExceededError(
      "RUNTIME_CONTEXT_BUDGET_EXCEEDED: complete provider request exceeds the Run input budget",
    );
  });
  await errorFixture.controller.driveOnce();
  const stoppedError = errorFixture.controller.snapshot().aggregate;
  assert.equal(errorRequests, 1, "must not retry into 2048-event ledger exhaustion");
  const failedCompleted = stoppedError.events.findLast((e) => e.type === "command.completed");
  assert.equal(failedCompleted?.failureReasonCode, RUNTIME_CONTEXT_BUDGET_EXCEEDED);
  assert.equal(
    stoppedError.events.some((e) => e.type === "recovery.exhausted"),
    false,
    "stop decision is derived atomically from command.completed without a second recovery.exhausted event",
  );
  assert.equal(stoppedError.terminalOutcome, null, "simulate process exit before finalize_turn");

  const replayedError = runtime.replayRuntimeV2Events(stoppedError.events);
  assert.equal(replayedError.recovery.exhausted?.scope, "context");
  assert.equal(replayedError.recovery.exhausted?.reason, RUNTIME_CONTEXT_BUDGET_EXCEEDED);
  assert.equal(runtime.decideNextCommands(replayedError)[0]?.kind, "finalize_turn");
  assert.equal(runtime.decideNextCommands(replayedError)[0]?.payload?.resultKind, "error");

  const resumedError = errorFixture.restart();
  await resumedError.driveOnce();
  const finishedError = resumedError.snapshot().aggregate;
  assert.equal(errorRequests, 1);
  assert.equal(finishedError.terminalOutcome?.resultKind, "error");
  assert.equal(finishedError.terminalOutcome?.reason, RUNTIME_CONTEXT_BUDGET_EXCEEDED);

  const zhErrorProj = localizedRuntimeV2FinalProjection(
    finishedError,
    finishedError.events.findLast((e) => e.type === "projection.published" && e.audience === "final").projection,
    "zh",
  );
  const enErrorProj = localizedRuntimeV2FinalProjection(
    finishedError,
    finishedError.events.findLast((e) => e.type === "projection.published" && e.audience === "final").projection,
    "en",
  );
  assert.match(zhErrorProj.markdown, /当前请求超过输入预算/);
  assert.match(enErrorProj.markdown, /The current request exceeds the input budget/);

  // Case B: Verified net workspace mutation exists -> concludes as "partial" after single failed event + crash/restart
  const beforeVersion = `sha256-${"b".repeat(64)}`;
  const afterVersion = `sha256-${"a".repeat(64)}`;
  let mutatedState = executeAggregate("observing");
  mutatedState = providerResult(mutatedState, {
    toolCalls: [{ id: "read-main", name: "read_file", arguments: { path: "src/main.js" } }],
  });
  mutatedState = executePendingTool(mutatedState, {
    type: "tool.completed",
    status: "succeeded",
    effectKind: "observation",
    evidence: [{ id: "source-main-v1", kind: "source", target: "src/main.js", version: beforeVersion }],
  });
  mutatedState = providerResult(mutatedState, {
    toolCalls: [{
      id: "patch-main",
      name: "apply_patch",
      arguments: { patch: "*** Begin Patch\n*** Update File: src/main.js\n@@\n-old\n+new\n*** End Patch" },
    }],
  });
  mutatedState = runtime.transition(mutatedState, event(mutatedState, "phase.changed", {
    run: baseRun,
    phase: "acting",
    reason: "pending mutation",
  }));
  mutatedState = executePendingTool(mutatedState, {
    type: "tool.completed",
    status: "succeeded",
    effectKind: "workspace_change",
    evidence: [{
      id: "mutation-main-v2",
      kind: "mutation",
      target: "src/main.js",
      version: afterVersion,
      previousVersion: beforeVersion,
    }],
    presentation: { toolName: "apply_patch", target: "src/main.js" },
  });

  let partialRequests = 0;
  const partialFixture = providerRecoveryFixture(async () => {
    partialRequests += 1;
    throw new RuntimeContextBudgetExceededError(
      "RUNTIME_CONTEXT_BUDGET_EXCEEDED: complete provider request exceeds the Run input budget",
    );
  }, undefined, mutatedState);
  await partialFixture.controller.driveOnce();
  const stoppedPartial = partialFixture.controller.snapshot().aggregate;
  assert.equal(partialRequests, 1);
  assert.equal(
    stoppedPartial.events.findLast((e) => e.type === "command.completed")?.failureReasonCode,
    RUNTIME_CONTEXT_BUDGET_EXCEEDED,
  );
  assert.equal(stoppedPartial.events.some((e) => e.type === "recovery.exhausted"), false);

  const replayedPartial = runtime.replayRuntimeV2Events(stoppedPartial.events);
  assert.equal(replayedPartial.recovery.exhausted?.scope, "context");
  assert.equal(runtime.decideNextCommands(replayedPartial)[0]?.payload?.resultKind, "partial");

  const resumedPartial = partialFixture.restart();
  await resumedPartial.driveOnce();
  const finishedPartial = resumedPartial.snapshot().aggregate;
  assert.equal(partialRequests, 1);
  assert.equal(finishedPartial.terminalOutcome?.resultKind, "partial");
  assert.equal(finishedPartial.terminalOutcome?.reason, RUNTIME_CONTEXT_BUDGET_EXCEEDED);
  const zhPartialProj = localizedRuntimeV2FinalProjection(
    finishedPartial,
    finishedPartial.events.findLast((e) => e.type === "projection.published" && e.audience === "final").projection,
    "zh",
  );
  assert.match(zhPartialProj.markdown, /已部分完成/);
  assert.match(zhPartialProj.markdown, /当前请求超过输入预算/);
});

test("runtime_memory_budget_insufficient atomically stops with low-memory projection and telemetry", async () => {
  const {
    RuntimeContextBudgetExceededError,
    RuntimeMemoryBudgetInsufficientError,
    RUNTIME_MEMORY_BUDGET_INSUFFICIENT,
  } = loadTs("src/lib/runtimeContextBudgetError.ts");
  const { computeRuntimeContextBudget } = loadTs("src/lib/runtimeContextBudget.ts");
  const { localizedRuntimeV2FinalProjection } = loadTs(
    "src/store/runtime/projectionTerminal.ts",
  );
  const { classifyAndRecordRuntimeV2ProviderAttemptError } = loadTs(
    "src/store/runtime/executionProviderErrorClassification.ts",
  );

  const memErr = new RuntimeMemoryBudgetInsufficientError();
  assert.equal(
    runtime.runtimeV2RecoveryScopeForCommandFailure({ kind: "request_model" }, memErr),
    "context",
  );
  const state = executeAggregate();
  const cmd = commandFor(state, "request_model", "req-low-mem", { mode: "execute" });
  assert.deepEqual(
    runtime.decideRuntimeV2CommandFailureRecovery({
      aggregate: state,
      command: cmd,
      error: memErr,
    }),
    {
      kind: "hard_stop",
      scope: "context",
      fingerprint: `context:${runtime.runtimeV2ActionFingerprint(cmd)}`,
      reason: RUNTIME_MEMORY_BUDGET_INSUFFICIENT,
      publish: true,
    },
  );

  const logs = [];
  const constrainedBudget = computeRuntimeContextBudget({
    configuredContextLimit: 32_768,
    providerContextLimit: 131_072,
    modelLoaded: true,
    availableMemoryBytes: 0,
    totalMemoryBytes: 64 * 1024 ** 3,
    memoryPressureLevel: "critical",
  });
  const classified = classifyAndRecordRuntimeV2ProviderAttemptError({
    error: new RuntimeContextBudgetExceededError(),
    textEnvelope: false,
    attemptVariant: "native_auto",
    command: cmd,
    live: { messages: [] },
    budget: constrainedBudget,
    logStoreEvent: (eventName, payload) => logs.push({ eventName, payload }),
  });
  assert.ok(classified.lastError instanceof RuntimeMemoryBudgetInsufficientError);
  assert.equal(classified.protocolFallbackAllowed, false);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].eventName, "runtime_v2_provider_memory_budget_insufficient");
  assert.equal(logs[0].payload.contextLimit, 4_096);
  assert.equal(logs[0].payload.capabilityContextLimit, 131_072);
  assert.equal(logs[0].payload.inputBudget, 3_072);
  assert.equal(logs[0].payload.availableMemoryBytes, 0);
  assert.equal(logs[0].payload.totalMemoryBytes, 64 * 1024 ** 3);
  assert.equal(logs[0].payload.memoryPressureLevel, "critical");

  let requests = 0;
  const fixture = providerRecoveryFixture(async () => {
    requests += 1;
    throw classified.lastError;
  });
  await fixture.controller.driveOnce();
  const stopped = fixture.controller.snapshot().aggregate;
  assert.equal(requests, 1);
  assert.equal(
    stopped.events.findLast((e) => e.type === "command.completed")?.failureReasonCode,
    RUNTIME_MEMORY_BUDGET_INSUFFICIENT,
  );
  assert.equal(stopped.events.some((e) => e.type === "recovery.exhausted"), false);

  const replayed = runtime.replayRuntimeV2Events(stopped.events);
  assert.equal(replayed.recovery.exhausted?.scope, "context");
  assert.equal(replayed.recovery.exhausted?.reason, RUNTIME_MEMORY_BUDGET_INSUFFICIENT);

  const resumed = fixture.restart();
  await resumed.driveOnce();
  const finished = resumed.snapshot().aggregate;
  assert.equal(requests, 1);
  assert.equal(finished.terminalOutcome?.resultKind, "error");
  assert.equal(finished.terminalOutcome?.reason, RUNTIME_MEMORY_BUDGET_INSUFFICIENT);

  const finalProjection = finished.events.findLast(
    (e) => e.type === "projection.published" && e.audience === "final",
  ).projection;
  const zhProj = localizedRuntimeV2FinalProjection(finished, finalProjection, "zh");
  const enProj = localizedRuntimeV2FinalProjection(finished, finalProjection, "en");
  assert.match(zhProj.markdown, /当前本机可用内存不足/);
  assert.match(enProj.markdown, /Available system memory is currently too low/);
});

test("adopted outcomes follow actual fresh checks through correction and replay, independently of screenshot count", () => {
  const { resolveRuntimeV2ObjectiveAdmission } = loadTs("src/store/runtime/submissionContext.ts");
  const { directOutcomeCoverage, runtimeV2DirectExecuteReadyForConclusion: ready } = loadTs("src/lib/runtime/executeEvidence.ts");
  const { turnValidationSummary: summary } = loadTs("src/lib/chat/turnValidationSummary.ts");
  const { deriveRuntimeV2TerminalAcceptanceFacts: facts, renderRuntimeV2AcceptanceSection: render } = loadTs("src/lib/runtime/terminalFacts.ts");
  const request = "按建议修复，并保证预览可见";
  const context = { runtimeRunIntent: "execute", runWorkspace: baseTurn.workspaceKey, sourceInvestigationTurnId: "review",
    semanticIntent: { workType: "implement", requiredCapabilities: ["workspace_write"], acceptanceChecks: [
      { source: "previousInvestigation", excerpt: "切换主题后预览同步", evidence: "interaction" },
      { source: "currentRequest", excerpt: "预览可见", evidence: "visual" },
    ] } };
  const admission = resolveRuntimeV2ObjectiveAdmission(context, request);
  const [root, action, frame] = admission.acceptanceCriteria.map(item => item.id);
  assert.equal(admission.acceptanceCriteria[0].text, request);
  assert.equal(resolveRuntimeV2ObjectiveAdmission({ ...context, sourceInvestigationTurnId: undefined }, request).acceptanceCriteria.length, 2);
  assert.deepEqual([root, action, frame], ["criterion-user-objective", "direct-outcome-1", "direct-outcome-2"]);
  let state = runtime.transition(null, event(null, "turn.admitted", {
    turn: baseTurn, strategy: "execute", objective: request, constraints: [], completionRequirement: admission.completionRequirement,
    acceptanceCriteria: admission.acceptanceCriteria.map(item => item.text),
    acceptanceCriterionIds: [root, action, frame], acceptanceEvidenceRequirements: [null, "interaction", "visual"],
  }));
  state = runtime.transition(state, event(state, "run.started", { run: baseRun, phase: "acting" }));
  const edit = (before, after) => {
    const id = "edit-" + after;
    state = schedule(state, commandFor(state, "execute_tool", id, {
      toolCallId: id, toolName: "apply_patch", arguments: { patch: "fixture" },
    }));
    state = runtime.transition(state, event(state, "tool.completed", {
      run: baseRun, idempotencyKey: id, status: "succeeded", effectKind: "workspace_change",
      mutationRequests: [{ operation: "modify", target: "src/panel.js" }],
      evidence: [{ id, kind: "mutation", target: "src/panel.js", previousVersion: "sha256-" + before.repeat(64), version: "sha256-" + after.repeat(64) }],
    }));
  };
  edit("a", "b");
  state = runtime.transition(state, event(state, "phase.changed", { run: baseRun, phase: "validating", reason: "edited" }));
  function validate(id, ids, observations, command, passed = true) {
    const name = command ? "run_command" : "browser_evaluate";
    const target = command || "http://localhost/" + id;
    const args = command ? { command, cwd: "." } : { url: target };
    state = providerResult(state, { toolCalls: [{ id, name, arguments: { ...args, criterion_ids: ids } }] });
    const scheduled = runtime.decideNextCommands(state)[0];
    assert.equal(scheduled.kind, "execute_validation");
    assert.equal(Object.hasOwn(scheduled.payload.arguments, "criterion_ids"), false);
    assert.deepEqual(scheduled.payload.validationAuthority.criterionIds, [root, action, frame]);
    assert.deepEqual(scheduled.payload.validationAuthority.checkedCriterionIds ?? [], [action, frame].filter(key => ids.includes(key)));
    state = executePendingTool(state, {
      type: "validation.completed", passed, ...(passed ? {} : { failureKind: "assertion_failed" }),
      observations, presentation: { toolName: name, target }, evidence: [{ id, kind: "validation", target, version: passed ? "passed" : "failed" }],
    });
  }
  const checked = () => directOutcomeCoverage(state).map(item => item.evidenceId);
  validate("other-tests", [], {}, "node --test other.test.mjs");
  validate("screenshot", [action, frame, "unknown"], { captured: true }, "npm test");
  assert.equal(ready(state), false);
  assert.deepEqual(checked(), [undefined, undefined]);
  validate("unlinked", [], { rendered: true, postAction: true });
  validate("initial", [action, frame], { rendered: true });
  assert.deepEqual(checked(), [undefined, "initial"]);
  assert.equal(facts(state).automatedValidations.allRequiredPassed, false);
  assert.equal(summary(state, "zh").level, "pending");
  assert.match(summary(state, "zh").label, /已验证 1\/2/);
  assert.match(render(facts(state)), /切换主题后预览同步.*尚未验证/);
  assert.match(render(facts(state)), /预览可见.*已验证/);
  validate("switch", [action], { postAction: true });
  assert.equal(ready(state), true);
  assert.deepEqual(checked(), ["switch", "initial"]);
  const cp = runtime.createRuntimeV2Checkpoint({ aggregate: state, revision: state.nextSequence, updatedAt: state.updatedAt });
  state = runtime.normalizeRuntimeV2Checkpoint(runtime.serializeRuntimeV2CheckpointMap({ [baseTurn.turnId]: cp })[baseTurn.turnId]).aggregate;
  assert.equal(ready(state), true);
  validate("failed-switch", [action], {}, null, false);
  assert.deepEqual(checked(), [undefined, "initial"]);
  assert.match(render(facts(state)), /切换主题后预览同步.*检查未通过/);
  validate("other-check", [], {}, "npm run build");
  assert.deepEqual(checked(), [undefined, "initial"]);
  assert.equal(ready(state), false);
  validate("retry", [action, frame], { rendered: true, postAction: true });
  assert.deepEqual(checked(), ["retry", "retry"]);
  assert.equal(ready(state), true);
  state = runtime.transition(state, event(state, "phase.changed", { run: baseRun, phase: "acting", reason: "follow-up" }));
  edit("b", "c");
  assert.deepEqual(checked(), [undefined, undefined]);
  assert.equal(ready(state), false);

  // One invocation shared by two declared outcomes runs once. A true exit
  // with no UI assertions leaves the model free to add a different check.
  const contract = { summary: "Preview", root_causes: ["stale preview"],
    changes: [{ operation: "modify", targets: ["src/panel.js"], change: "update", expected_outcome: "synchronized" }],
    validations: [action, frame].map(id => ({ kind: "finite_command", command: "npm test",
      expected_outcome: "panel tests pass", criterion_ids: [id] })),
  };
  state = schedule(state, commandFor(state, "execute_tool", "contract", {
    toolName: "record_execution_contract", toolCallId: "plan", arguments: contract,
  }));
  state = runtime.transition(state, event(state, "tool.completed", { run: baseRun, idempotencyKey: "contract", status: "succeeded", evidence: [] }));
  state = runtime.transition(state, event(state, "phase.changed", { run: baseRun, phase: "validating", reason: "contract" }));
  const auto = runtime.decideNextCommands(state)[0];
  assert.equal(auto.kind, "execute_validation", JSON.stringify(runtime.runtimeV2DirectExecuteContractCoverage(state)));
  assert.deepEqual(auto.payload.validationAuthority.checkedCriterionIds, [action, frame]);
  state = executePendingTool(state, { type: "validation.completed", passed: true, observations: { captured: true },
    evidence: [{ id: "suite", kind: "validation", target: "npm test", version: "passed" }],
    presentation: { toolName: "run_command", target: "npm test" } });
  assert.equal(facts(state).automatedValidations.missingRequiredCount, 0);
  assert.equal(facts(state).automatedValidations.allRequiredPassed, false);
  assert.equal(summary(state, "zh").level, "pending");
  assert.equal(ready(state), false);
  validate("alternative", [action, frame], { rendered: true, postAction: true });
  assert.equal(ready(state), true);
  assert.equal(summary(state, "zh").level, "passed");
});

test("withSubmitSessionAppendOwner enforces caller ownership and runSubmitRuntime preserves appendCheckpointEvent alongside persistSessionRecord", async () => {
  const { createTsModuleLoader } = await import("./tsModuleLoader.mjs");
  const { withSubmitSessionAppendOwner } = createTsModuleLoader()("src/store/persistSubmitRuntimeProjection.ts");
  let ownerCurrent = true;
  let seenIsCurrent = null;
  const wrapped = withSubmitSessionAppendOwner(
    async (_ws, _sid, _input, options) => {
      seenIsCurrent = options?.isCurrent?.();
      return { fallbackRequired: false, storageRevision: 2 };
    },
    () => ownerCurrent,
  );
  await wrapped("/repo", 1, { turnId: "t", expectedSessionRevision: 1, expectedCheckpointRevision: 1, event: {}, updatedAtMs: 1 }, { isCurrent: () => true });
  assert.equal(seenIsCurrent, true);
  ownerCurrent = false;
  await wrapped("/repo", 1, { turnId: "t", expectedSessionRevision: 1, expectedCheckpointRevision: 1, event: {}, updatedAtMs: 2 }, { isCurrent: () => true });
  assert.equal(seenIsCurrent, false);

  let receivedAppend = null;
  const customAppend = async () => ({ fallbackRequired: false, storageRevision: 3 });
  const runnerLoader = createTsModuleLoader({
    "../../lib/ipc": { appendProjectSessionCheckpointEvent: async () => ({ fallbackRequired: true, storageRevision: 1 }), saveProjectSession: async () => ({}), knowledgeListBases: async () => [], knowledgeSearch: async () => [] },
    "./runtime/executeRunner": { runSubmitRuntimeV2Execute: async (args) => { receivedAppend = args.appendCheckpointEvent; return { disposition: "projected" }; } },
    "./runtime/intentClarification": { handleRuntimeV2IntentClarification: async () => null },
  });
  await runnerLoader("src/store/submitRuntimeRunner.ts").runSubmitRuntime({
    get: () => ({ config: { activeProfile: "local" }, conversationTurns: [{ id: "t1", runtimeEngineVersion: "v2" }] }),
    set: () => {},
    context: { turnId: "t1", runWorkspace: "/repo", runtimeRunIntent: "execute", effectiveRunIntent: "execute", abortCtrl: new AbortController(), turnInputContextSignals: { attachedFilePaths: [] } },
    sanitizeTaskBlocksForPersist: (b) => b,
    buildSessionRuntimeSnapshot: () => ({}),
    getSessionRevisionToken: () => ({}),
    publishOwnerScopedRuntimeProjection: () => ({ published: true }),
    logStoreEvent: () => {},
    persistSessionRecord: async () => ({}),
    appendCheckpointEvent: customAppend,
  });
  assert.equal(receivedAppend, customAppend);
});

test("runContinuityCache preserves pinned budget and skillCatalog on resume while honoring memory shrink", async () => {
  const { createTsModuleLoader } = await import("./tsModuleLoader.mjs");
  const { clearRunContinuity, getRunContinuity, rememberRunContinuity } = createTsModuleLoader()("src/store/runtime/runContinuityCache.ts");
  clearRunContinuity();
  const catalog = { entries: [{ id: "s1", name: "codeart2d" }], explicitSkillIds: [], warnings: [], loadedAt: 1 };
  const pinnedBudget = {
    contextLimit: 102_400, inputBudget: 81_920, outputBudget: 20_480, readWindowChars: 64_000,
    source: "provider_and_memory", capabilityContextLimit: 1_048_576, providerContextLimit: 1_048_576,
    providerOutputLimit: null, preserveAssistantReasoning: null, availableMemoryBytes: 16 * 1024 ** 3,
  };
  rememberRunContinuity("run-resume-1", { workspace: "/repo", skillCatalog: catalog });
  assert.equal(getRunContinuity("run-resume-1")?.skillCatalog, catalog);

  let seenBudget = null;
  let nextBudget = { ...pinnedBudget, contextLimit: 110_592, inputBudget: 88_474, outputBudget: 22_118 };
  const runnerLoader = createTsModuleLoader({
    "../lib/runtimeContextBudget": {
      resolveRuntimeContextBudget: async () => nextBudget,
      computeRuntimeContextBudget: () => nextBudget,
    },
    "./runtime/executeRunner": {
      runSubmitRuntimeV2Execute: async (args) => {
        seenBudget = args.context.runtimeContextBudget;
        return { disposition: "projected" };
      },
    },
    "./runtime/intentClarification": { handleRuntimeV2IntentClarification: async () => null },
  });
  const runner = runnerLoader("src/store/submitRuntimeRunner.ts").runSubmitRuntime;
  const baseInput = () => ({
    get: () => ({ config: { activeProfile: "local", local: { provider: "OMLX", endpoint: "http://127.0.0.1:8000/v1", model: "qwen", contextLimit: 32_768 } }, conversationTurns: [{ id: "t1", runtimeEngineVersion: "v2" }] }),
    set: () => {},
    context: {
      turnId: "t1", harnessRunId: "run-resume-1", runWorkspace: "/repo", runtimeRunIntent: "execute",
      effectiveRunIntent: "execute", options: { executionResumeRequestId: "req-1" }, abortCtrl: new AbortController(),
      turnInputContextSignals: { attachedFilePaths: [] },
    },
    sanitizeTaskBlocksForPersist: (b) => b,
    buildSessionRuntimeSnapshot: () => ({}),
    getSessionRevisionToken: () => ({}),
    publishOwnerScopedRuntimeProjection: () => ({ published: true }),
    logStoreEvent: () => {},
    persistSessionRecord: async () => ({}),
  });
  // First resume seeds cache with 110592.
  await runner(baseInput());
  assert.equal(seenBudget.contextLimit, 110_592);
  // Upward drift on resume keeps pinned 110592.
  nextBudget = { ...pinnedBudget, contextLimit: 147_456, inputBudget: 117_965, outputBudget: 29_491 };
  await runner(baseInput());
  assert.equal(seenBudget.contextLimit, 110_592);
  // Genuine memory pressure shrink is honored.
  nextBudget = { ...pinnedBudget, contextLimit: 65_536, inputBudget: 52_429, outputBudget: 13_107 };
  await runner(baseInput());
  assert.equal(seenBudget.contextLimit, 65_536);
  clearRunContinuity();
});
