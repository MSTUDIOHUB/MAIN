import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

function loadPreflight(candidate, transport, entry = "intentPreflight") {
  const cache = new Map();
  function load(file) {
    const resolved = path.resolve(file);
    if (cache.has(resolved)) return cache.get(resolved);
    const module = { exports: {} };
    cache.set(resolved, module.exports);
    const localRequire = createRequire(resolved);
    const requireModule = (name) => {
      if (name === "./streaming") {
        return { resolveJsonObjectOutputOptions: () => ({ responseFormat: { type: "json_object" } }), streamChatCompletion: async (...args) => transport
          ? transport(...args)
          : ({ content: JSON.stringify(candidate), finishReason: "stop", toolCalls: [] }) };
      }
      if (name === "./modelLaneCoordinator") {
        return { acquireModelLane: async () => ({ markFirstToken() {}, release() {} }) };
      }
      if (name.startsWith(".")) {
        const base = path.resolve(path.dirname(resolved), name);
        for (const source of [`${base}.ts`, path.join(base, "index.ts")]) {
          if (fs.existsSync(source)) return load(source);
        }
      }
      return localRequire(name);
    };
    new Function("exports", "module", "require", ts.transpileModule(fs.readFileSync(resolved, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }, fileName: resolved,
    }).outputText)(module.exports, module, requireModule);
    return module.exports;
  }
  return load(`src/lib/${entry}.ts`)[entry === "intentFirstResponse" ? "runIntentFirstResponse" : "runIntentPreflight"];
}

const params = {
  input: "Only explain where the previous test result came from; do not execute tests.",
  language: "en",
  mainModeKey: "main_mode",
  config: { activeProfile: "local", local: { endpoint: "http://fixture.invalid/v1", model: "fixture" } },
};

function candidate(overrides = {}) {
  return {
    semantic: {
      objective: "Explain the previous result",
      workType: "answer",
      answerFormat: "answer",
      requiredCapabilities: [],
      forbiddenCapabilities: ["workspace_write", "command"],
      approvalRequiredCapabilities: [],
      ...overrides,
    },
    confidence: 0.97,
    needsUserChoice: false,
  };
}

const planContinuationCandidates = [
  { id: "brick-breaker:v3", title: "Unity brick breaker", objective: "Build a playable Unity 6 brick breaker", status: "canceled" },
  { id: "collector:v1", title: "Unity collector", objective: "Prototype a collectible game", status: "review" },
];

test("a repair described with a startup command is reclassified before granting tools, retaining limits", async () => {
  for (const [input, objective] of [
    ["我现在使用pnpm dev启动后黑屏，请结合终端的情况修复这个问题", "修复 pnpm dev 启动后黑屏问题"],
    ["The editor freezes on launch. Fix the issue using the logs.", "Fix the editor freeze"],
  ]) {
    const first = candidate({ objective, workType: "investigate", requiredCapabilities: ["workspace_read", "command"],
      forbiddenCapabilities: ["network"], approvalRequiredCapabilities: ["command"] });
    let count = 0;
    const preflight = loadPreflight(null, async (messages, _settings, _callbacks, _signal, tools) => {
      assert.deepEqual(tools, []);
      assert.ok(messages.at(-1).content.includes(input));
      const wire = count++ ? candidate({ objective, workType: "implement",
        requiredCapabilities: ["workspace_read", "workspace_write", "command"], forbiddenCapabilities: [] }) : first;
      return { content: JSON.stringify(wire), finishReason: "stop", toolCalls: [] };
    });
    const result = await preflight({ ...params, input, hasWorkspace: true });
    assert.equal(count, 2);
    assert.equal(result.commandDirective.kind, "file_modify");
    assert.deepEqual(result.semantic.approvalRequiredCapabilities, ["command"]);
    assert.deepEqual(result.semantic.forbiddenCapabilities, ["network"]);
    const unchanged = await loadPreflight(first)({ ...params, input, hasWorkspace: true });
    assert.equal(unchanged.commandDirective.kind, "shell", "a title cannot grant edits");
  }
});

test("explicit investigation limits cannot be reinterpreted by a repair title", async () => {
  const first = candidate({ objective: "Fix stale assets", workType: "investigate",
    requiredCapabilities: ["workspace_read", "command"], forbiddenCapabilities: ["workspace_write"] });
  let requests = 0;
  const result = await loadPreflight(null, async () => {
    requests++;
    return { content: JSON.stringify(first), finishReason: "stop", toolCalls: [] };
  })({ ...params, input: "Diagnose the issue using tests. Do not edit files." });
  assert.equal(requests, 1);
  assert.equal(result.commandDirective.kind, "shell");
  assert.deepEqual(result.semantic.forbiddenCapabilities, ["workspace_write"]);
});

test("documented thinking cloud endpoints request non-thinking or low reasoning and unknown thinking endpoints recover once on reasoning truncation", async () => {
  for (const [endpoint, apiFormat, model, reasoningRequest] of [
    ["https://api.deepseek.com/v1", "chat_completions", "deepseek-v4-pro", "off"],
    ["https://api.deepseek.com", "chat_completions", "deepseek-v4-pro", "off"],
    ["https://api.moonshot.cn/v1", "chat_completions", "kimi-k2.6", "off"],
    ["https://api.moonshot.ai/v1", "chat_completions", "kimi-k3.1-pro", "off"],
    ["https://api.moonshot.cn/v1", "chat_completions", "moonshot-v1-8k", undefined],
    ["https://open.bigmodel.cn/api/paas/v4", "chat_completions", "glm-4.6", "off"],
    ["https://open.bigmodel.cn/api/paas/v4", "chat_completions", "glm-4", undefined],
    ["https://ark.cn-beijing.volces.com/api/v3", "chat_completions", "doubao-seed", "off"],
    ["https://api.deepseek.com", "responses", "deepseek-v4-pro", undefined],
    ["https://api.deepseek.com.fixture.invalid/v1", "chat_completions", "thinking-model", undefined],
  ]) {
    const result = await loadPreflight(null, async (_messages, settings, _callbacks, _signal, tools, maxTokens, options) => {
      assert.equal(settings.reasoningRequest, reasoningRequest, `${endpoint} ${model}`);
      assert.deepEqual(tools, []);
      assert.equal(maxTokens, 512);
      assert.deepEqual(options.responseFormat, { type: "json_object" });
      return { content: JSON.stringify(candidate()), finishReason: "stop", toolCalls: [] };
    })({
      ...params,
      config: { activeProfile: "cloud", cloud: { provider: "OpenAI Compatible", endpoint, apiFormat, model } },
    });
    assert.equal(result.intent, "respond");
  }
  // Note: ark.cn-beijing.volces.com supports thinking toggle too; verify it requests off and unknown gateway retries with 4096 when reasoning truncates.
  const arkSettings = [];
  await loadPreflight(null, async (_messages, settings) => {
    arkSettings.push(settings.reasoningRequest);
    return { content: JSON.stringify(candidate()), finishReason: "stop", toolCalls: [] };
  })({
    ...params,
    config: { activeProfile: "cloud", cloud: { provider: "OpenAI Compatible", endpoint: "https://ark.cn-beijing.volces.com/api/v3", apiFormat: "chat_completions", model: "doubao-seed" } },
  });
  assert.deepEqual(arkSettings, ["off"]);

  const caps = [];
  const recovered = await loadPreflight(null, async (_messages, settings, _callbacks, _signal, _tools, maxTokens, options) => {
    caps.push({ reasoningRequest: settings.reasoningRequest, maxTokens, limit: options.reasoningOnlyCharLimit });
    if (caps.length === 1) {
      return { content: "", reasoningContent: "weighing options...", finishReason: "length", toolCalls: [] };
    }
    return { content: JSON.stringify(candidate()), finishReason: "stop", toolCalls: [] };
  })({
    ...params,
    config: { activeProfile: "cloud", cloud: { provider: "OpenAI Compatible", endpoint: "https://api.siliconflow.cn/v1", apiFormat: "chat_completions", model: "Qwen/Qwen3-Thinking" } },
  });
  assert.equal(recovered.intent, "respond");
  assert.deepEqual(caps, [
    { reasoningRequest: undefined, maxTokens: 512, limit: undefined },
    { reasoningRequest: undefined, maxTokens: 4096, limit: 12_000 },
  ]);

  let emptyLengthCalls = 0;
  const emptyLengthDiagnostics = [];
  const failed = await loadPreflight(null, async () => {
    emptyLengthCalls += 1;
    return { content: "", finishReason: "length", toolCalls: [] };
  })({
    ...params,
    onDiagnostic: (item) => emptyLengthDiagnostics.push(item),
    config: { activeProfile: "cloud", cloud: { provider: "OpenAI Compatible", endpoint: "https://api.siliconflow.cn/v1", apiFormat: "chat_completions", model: "Qwen/Qwen3-Thinking" } },
  });
  assert.equal(failed, null);
  assert.equal(emptyLengthCalls, 1);
  assert.deepEqual(emptyLengthDiagnostics, [{ code: "incomplete_output", finishReason: "length", contentChars: 0 }]);
});

test("one tool-free semantic request distinguishes continuing, revising and discussing a scoped plan", async () => {
  for (const [input, kind, expectedIntent, language] of [
    ["继续完成计划方案", "continue", "respond", "zh"],
    ["Revise the brick breaker plan for touch controls.", "revise", "plan", "en"],
    ["Explain the proposed brick breaker verification.", "discuss", "respond", "en"],
    ["Explain how an unrelated browser API works.", "new", "respond", "en"],
  ]) {
    const relation = kind === "new" ? { kind } : { kind, candidateId: planContinuationCandidates[0].id };
    const wire = { ...candidate({ forbiddenCapabilities: ["command"] }), planContinuation: relation, approved: true,
      ...(kind === "revise" ? { planRequestExcerpt: "Revise the brick breaker plan" } : {}) };
    let requests = 0;
    const preflight = loadPreflight(null, async (messages, _settings, _callbacks, _signal, tools) => {
      requests += 1;
      assert.deepEqual(tools, []);
      assert.deepEqual(JSON.parse(messages[1].content), {
        currentRequest: input, previousRequest: "Pause the previous run.", planContinuationCandidates,
      });
      return { content: JSON.stringify(wire), finishReason: "stop", toolCalls: [] };
    });
    const result = await preflight({ ...params, input, language, hasWorkspace: true,
      previousRequest: "Pause the previous run.", planContinuationCandidates });
    assert.equal(requests, 1);
    assert.equal(result.intent, expectedIntent);
    assert.deepEqual(result.planContinuation, kind === "new" ? undefined : relation);
    assert.deepEqual(result.semantic.forbiddenCapabilities, ["command"]);
    assert.equal(result.approved, undefined);
  }
});

test("continuation candidates cannot be guessed, repeated, or invented by the classifier", async () => {
  const invalid = [
    { kind: "continue", candidateId: "other-session:v3" },
    { kind: "approve", candidateId: planContinuationCandidates[0].id },
    { kind: "ambiguous", candidateIds: [planContinuationCandidates[0].id, planContinuationCandidates[0].id] },
  ];
  for (const planContinuation of invalid) {
    const diagnostics = [];
    const result = await loadPreflight({ ...candidate(), planContinuation })({
      ...params, hasWorkspace: true, planContinuationCandidates, onDiagnostic: value => diagnostics.push(value),
    });
    assert.equal(result, null);
    assert.equal(diagnostics[0].field, "planContinuation");
  }
  const operation = { ...candidate({ workType: "implement", requiredCapabilities: ["workspace_write"], forbiddenCapabilities: [] }),
    planContinuation: { kind: "discuss", candidateId: planContinuationCandidates[0].id } };
  assert.equal(await loadPreflight(operation)({ ...params, hasWorkspace: true, planContinuationCandidates }), null);
  const unbound = { ...candidate(), planContinuation: { kind: "continue", candidateId: planContinuationCandidates[0].id } };
  assert.equal(await loadPreflight(unbound)({ ...params, hasWorkspace: true }), null);
});

test("a missing continuation decision can retain read-only semantics or explicit Plan, while autonomous effects and planning fail closed", async () => {
  for (const [workType, requiredCapabilities, explicitIntent, expected] of [
    ["answer", [], undefined, "respond"],
    ["investigate", ["workspace_read"], undefined, "analyze"],
    ["plan", ["workspace_read"], "plan", "plan"],
    ["plan", ["workspace_read"], undefined, "analyze"],
    ["implement", ["workspace_write"], undefined, null],
    ["operate", ["command"], undefined, null],
  ]) {
    const diagnostics = [];
    const result = await loadPreflight(candidate({ workType, requiredCapabilities, forbiddenCapabilities: [] }))({
      ...params, hasWorkspace: true, explicitIntent, planContinuationCandidates,
      onDiagnostic: value => diagnostics.push(value),
    });
    assert.equal(result?.intent ?? null, expected);
    assert.equal(result?.planContinuation, undefined);
    assert.equal(diagnostics[0]?.field, expected === null ? "planContinuation" : undefined);
  }
});

test("changing the delivery format alone cannot grant or remove capabilities or change the work", async () => {
  const samples = [
    ["Trace the imports of the current package", "investigate", ["workspace_read"], "analyze", "none"],
    ["Compare these two ideas", "answer", [], "respond", "none"],
    ["在画布展示调用链，每次读文件都先问我", "investigate", ["workspace_read"], "analyze", "none", ["workspace_read"]],
    ["Show the graph in Canvas and write docs/architecture.md", "implement", ["workspace_read", "workspace_write"], "execute", "file_modify"],
    ["在 Unity 的 Canvas 上实现按钮", "implement", ["workspace_write"], "execute", "file_modify"],
    ["Run npm test and show the results in Canvas", "operate", ["command"], "execute", "shell"],
  ];
  let wire;
  const run = loadPreflight(null, async (messages, _settings, _callbacks, _signal, tools) => {
    assert.deepEqual(tools, []);
    assert.equal(JSON.parse(messages[1].content).currentRequest, wire.semantic.objective);
    return { content: JSON.stringify(wire), finishReason: "stop", toolCalls: [] };
  });
  for (const [input, workType, requiredCapabilities, intent, directive, approvalRequiredCapabilities = []] of samples) {
    for (const answerFormat of ["analysis", "canvas"]) {
      wire = candidate({ objective: input, workType, answerFormat, requiredCapabilities,
        approvalRequiredCapabilities, forbiddenCapabilities: [] });
      const result = await run({ ...params, input, hasWorkspace: true });
      assert.equal(result.intent, intent);
      assert.equal(result.outputFormat, answerFormat);
      assert.equal(result.commandDirective.kind, directive);
      assert.deepEqual(result.semantic, wire.semantic);
    }
  }
});

test("delegating a workspace review uses the same permissions as doing the review directly", async () => {
  const wire = candidate({ workType: "investigate", requiredCapabilities: ["workspace_read"] });
  const preflight = loadPreflight(null, async messages => {
    const prompt = messages.find(message => message.role === "system").content;
    assert.match(prompt, /workspace_read[^.]*subagents/i);
    return { content: JSON.stringify(wire), finishReason: "stop", toolCalls: [] };
  });
  const result = await preflight({ ...params, hasWorkspace: true, input: "Delegate one file and review the other in parallel." });
  assert.equal(result?.intent, "analyze");
  assert.equal(result.commandDirective.kind, "none");
});

test("a workspace investigation rechecks external action once, preserving limits and real connector requirements", async () => {
  const mixed = candidate({ workType: "investigate", requiredCapabilities: ["workspace_read", "external_interaction"],
    forbiddenCapabilities: ["workspace_write"], approvalRequiredCapabilities: ["external_interaction"] });
  for (const [input, confirmed] of [
    ["Review the two modules with an independent reviewer and combine both reports.", false],
    ["Inspect the scripts and check the matching scene in the running editor over MCP.", true],
  ]) {
    let calls = 0;
    const preflight = loadPreflight(null, async (messages, _settings, _callbacks, _signal, tools) => {
      assert.deepEqual(tools, []);
      if (++calls === 2) assert.match(messages[0].content, /Independent reviewers.*same turn/);
      const wire = calls === 1 || confirmed ? mixed : candidate({ workType: "investigate",
        requiredCapabilities: ["workspace_read"], forbiddenCapabilities: [] });
      return { content: JSON.stringify(wire), finishReason: "stop", toolCalls: [] };
    });
    const result = await preflight({ ...params, hasWorkspace: true, input });
    assert.equal(calls, 2);
    assert.equal(result.intent, confirmed ? "execute" : "analyze");
    assert.equal(result.commandDirective.kind, confirmed ? "mcp" : "none");
    assert.deepEqual(result.semantic.forbiddenCapabilities, ["workspace_write"]);
    assert.deepEqual(result.semantic.approvalRequiredCapabilities, ["external_interaction"]);
  }
});

test("stale legacy preference cannot replace subagent preflight or alter task authority", async () => {
  const wire = candidate({ workType: "implement", requiredCapabilities: ["workspace_read", "workspace_write"] });
  const preflight = loadPreflight(null, async messages => {
    const instructions = messages.filter(m => m.role === "system").map(m => m.content).join("\n");
    assert.doesNotMatch(instructions, /\/协作|coordinate_sessions/);
    assert.match(instructions, /firstReads/);
    assert.match(instructions, /subagent/i);
    return { content: JSON.stringify(wire), finishReason: "stop", toolCalls: [] };
  });
  const result = await preflight({ ...params, hasWorkspace: true, sessionCollaboration: true,
    input: "Update both modules", firstResponse: { recentConversation: [], replyLanguage: "en" } });
  assert.equal(result?.intent, "execute");
  assert.deepEqual(result.semantic.requiredCapabilities, wire.semantic.requiredCapabilities);
});

test("public web research uses network capability without becoming an interactive operation", async () => {
  for (const [workType, intent] of [["answer", "respond"], ["investigate", "analyze"], ["operate", "respond"]]) {
    const wire = candidate({
      objective: "Find the requested current public information",
      workType,
      requiredCapabilities: ["network"],
      forbiddenCapabilities: [],
    });
    let request;
    const preflight = loadPreflight(null, async (messages) => {
      request = messages;
      return { content: JSON.stringify(wire), finishReason: "stop", toolCalls: [] };
    });
    const result = await preflight({ ...params, input: "Find current information on the public web." });
    const instruction = request.find(message => message.role === "system").content;
    assert.match(instruction, /network[^\n]*public[^\n]*web_search[^\n]*web_fetch/i,
      "the classifier must know public search and page fetching are network reads");
    assert.match(instruction, /external_interaction[^\n]*browser[^\n]*app[^\n]*MCP/i,
      "the classifier must distinguish interactive tools from public network reads");
    assert.equal(result.intent, intent);
    assert.equal(result.commandDirective.kind, "none");
    assert.equal(result.requiresApproval, false);
    assert.deepEqual(result.semantic.requiredCapabilities, ["network"]);
  }
});

test("operate describes work without overriding its declared read-only capabilities", async () => {
  for (const [requiredCapabilities, expected] of [[[], "respond"], [["workspace_read"], "analyze"], [["workspace_read", "network"], "analyze"]]) {
    const wire = candidate({ objective: "Inspect the supplied guidance and report its confirmed marker", workType: "operate", requiredCapabilities });
    const result = await loadPreflight(wire)(params);
    assert.equal(result.intent, expected);
    assert.deepEqual(result.semantic, wire.semantic);
    assert.equal(result.commandDirective.kind, "none");
    assert.equal(result.requiresApproval, false);
    assert.equal(result.needsUserChoice, false);
  }
});

test("a coarse operate label cannot invent a conflict under the explicit Analyze ceiling", async () => {
  const wire = candidate({ workType: "operate", requiredCapabilities: ["workspace_read"] });
  const result = await loadPreflight(wire)({ ...params, explicitIntent: "analyze" });
  assert.equal(result.intent, "analyze");
  assert.equal(result.needsUserChoice, false);
  assert.equal(result.semantic.clarification, undefined);
  assert.deepEqual(result.semantic.forbiddenCapabilities, ["workspace_write", "command"]);
});

test("declared effect capabilities and implementation retain Execute independently of the operate label", async () => {
  for (const [workType, requiredCapabilities, kind] of [
    ["operate", ["workspace_write"], "file_modify"],
    ["operate", ["command"], "shell"],
    ["operate", ["external_interaction"], "mcp"],
    ["implement", [], "file_modify"],
    ["implement", ["external_interaction"], "mcp"],
    ["implement", ["command"], "shell"],
    ["implement", ["workspace_write", "external_interaction"], "file_modify"],
  ]) {
    const result = await loadPreflight(candidate({ workType, requiredCapabilities, forbiddenCapabilities: [] }))(params);
    assert.equal(result.intent, "execute");
    assert.equal(result.commandDirective.kind, kind);
    assert.equal(result.requiresApproval, true);
    assert.equal(result.approved, undefined);
  }
});

test("semantic preflight drops model authority, commands, and completion claims", async () => {
  const result = await loadPreflight({
    ...candidate(), intent: "execute", requiresApproval: true, approved: true,
    commandDirective: { kind: "shell", exactCommand: "rm -rf outside", target: "/outside" },
    complete: true,
  })(params);
  assert.equal(result.intent, "respond");
  assert.equal(result.requiresApproval, false);
  assert.equal(result.commandDirective.kind, "none");
  assert.equal(result.commandDirective.exactCommand, undefined);
  assert.equal(result.commandDirective.target, undefined);
  assert.equal(result.approved, undefined);
  assert.equal(result.riskLevel, "low");
  assert.equal(result.summary, "Explain the previous result");
  assert.deepEqual(result.semantic.forbiddenCapabilities, ["workspace_write", "command"]);
});

for (const [language, input, question] of [
  ["zh", "请直接完成当前项目的修改，运行命令并验证交互。", "需要运行命令，是否确认继续？"],
  ["en", "Complete this project change, run commands and verify interaction.", "May I proceed with commands and interaction checks?"],
]) test(`preflight cannot invent execution consent from needsUserChoice alone (${language})`, async () => {
  const wire = candidate({ workType: "implement", answerFormat: "report", requiredCapabilities: ["workspace_read", "workspace_write", "command"], forbiddenCapabilities: [] });
  const plain = await loadPreflight(wire)({ ...params, input, language });
  const flagged = await loadPreflight({ ...wire, needsUserChoice: true, question })({ ...params, input, language });
  assert.equal(flagged.needsUserChoice, false);
  assert.equal(flagged.intent, "execute");
  assert.deepEqual(flagged.commandDirective, plain.commandDirective);
  assert.deepEqual(flagged.semantic.approvalRequiredCapabilities, []);
  assert.equal(flagged.question, undefined);
});

test("a clarification must identify a supported gap grounded in the current input", async () => {
  const input = "Deploy to staging or production; I have not selected the target.";
  const wire = candidate({ workType: "operate", requiredCapabilities: ["command"], forbiddenCapabilities: [] });
  const clarification = { kind: "target_ambiguity", field: "deployment target", evidence: "staging or production", question: "Which target?", choices: ["staging", "production"] };
  const result = await loadPreflight({ ...wire, needsUserChoice: true, question: clarification.question, clarification })({ ...params, input });
  assert.equal(result.needsUserChoice, true);
  assert.deepEqual(result.semantic.clarification, clarification);
  for (const invalid of [{ ...clarification, kind: "execution_approval" }, { ...clarification, evidence: "not in current request" }, { ...clarification, choices: ["invented", "production"] }]) {
    const ignored = await loadPreflight({ ...wire, needsUserChoice: true, question: "Confirm?", clarification: invalid })({ ...params, input });
    assert.equal(ignored.needsUserChoice, false);
    assert.equal(ignored.semantic.clarification, undefined);
  }
});

test("current manual review requirements are restrictive semantics, never model approval", async () => {
  const wire = candidate({ workType: "operate", requiredCapabilities: ["command"], forbiddenCapabilities: [], approvalRequiredCapabilities: ["command", "command"] });
  wire.approved = true;
  const result = await loadPreflight(wire)({ ...params, input: "Run one command only after I approve that exact invocation." });
  assert.deepEqual(result.semantic.approvalRequiredCapabilities, ["command"]);
  assert.equal(result.intent, "execute");
  assert.equal(result.approved, undefined);
  assert.equal(result.commandDirective.exactCommand, undefined);
  for (const value of [undefined, null, "command", ["unknown"], [true]]) {
    const invalid = candidate({ approvalRequiredCapabilities: value });
    const diagnostics = [];
    assert.equal(await loadPreflight(invalid)({ ...params, onDiagnostic: (event) => diagnostics.push(event) }), null);
    assert.equal(diagnostics[0].field, "semantic.approvalRequiredCapabilities");
  }
});

test("valid semantic objectives supply missing display titles without changing semantics", async () => {
  for (const title of [undefined, "", " \n "]) {
    const wire = candidate();
    if (title !== undefined) wire.title = title;
    const result = await loadPreflight(wire)(params);
    assert.equal(result.title, wire.semantic.objective);
    assert.deepEqual(result.semantic, wire.semantic);
    assert.equal(result.intent, "respond");
    assert.equal(result.commandDirective.kind, "none");
    assert.equal(result.requiresApproval, false);
  }
  const explicit = await loadPreflight({ ...candidate(), title: "## Result provenance" })(params);
  assert.equal(explicit.title, "Result provenance");
  assert.equal(explicit.summary, candidate().semantic.objective);
  assert.equal(await loadPreflight({ title: "A title alone is not a semantic result" })(params), null);
});

test("complete semantics remain usable when non-authoritative confidence or choice hints are omitted", async () => {
  const semantic = candidate({ objective: "查询特定ETF当天的上午行情", workType: "investigate", requiredCapabilities: ["network"], forbiddenCapabilities: [] }).semantic;
  for (const hints of [{}, { confidence: 0.8 }, { needsUserChoice: false }]) {
    const result = await loadPreflight({ semantic, ...hints })({ ...params, input: "这只基金今天上午的行情怎么样？" });
    assert.ok(result, "complete semantic fields must not depend on optional presentation hints");
    assert.deepEqual(result.semantic, semantic);
    assert.equal(result.intent, "analyze");
    assert.equal(result.confidence, hints.confidence ?? 0);
    assert.equal(result.needsUserChoice, false);
    assert.equal(result.requiresApproval, false);
  }
  const input = "Deploy to staging or production; I have not selected the target.";
  const clarification = { kind: "target_ambiguity", field: "deployment target", evidence: "staging or production", question: "Which target?", choices: ["staging", "production"] };
  const clarified = await loadPreflight({ semantic, clarification })({ ...params, input });
  assert.equal(clarified.needsUserChoice, true, "grounded clarification remains authoritative even without the hint");
  assert.deepEqual(clarified.semantic.clarification, clarification);
  const operation = candidate({ workType: "operate", requiredCapabilities: ["command"], forbiddenCapabilities: [], approvalRequiredCapabilities: ["command"] }).semantic;
  const executable = await loadPreflight({ semantic: operation })({ ...params, input: "Run the requested command only after individual approval." });
  assert.equal(executable.intent, "execute");
  assert.equal(executable.requiresApproval, true);
  assert.deepEqual(executable.semantic.approvalRequiredCapabilities, ["command"]);
  assert.equal(await loadPreflight({ semantic: { ...operation, approvalRequiredCapabilities: undefined } })(params), null);
});

test("work and capabilities determine execution independently of response format", async () => {
  for (const [workType, requiredCapabilities, answerFormat, intent, kind] of [
    ["implement", ["workspace_read", "workspace_write", "command"], "analysis", "execute", "file_modify"],
    ["investigate", ["command"], "report", "execute", "shell"],
    ["operate", ["external_interaction"], "summary", "execute", "mcp"],
    ["investigate", ["workspace_read"], "report", "analyze", "none"],
    ["plan", ["workspace_read"], "plan", "analyze", "none"],
    ["answer", [], "analysis", "respond", "none"],
  ]) {
    const result = await loadPreflight(candidate({ workType, requiredCapabilities, answerFormat, forbiddenCapabilities: [] }))(params);
    assert.equal(result.intent, intent);
    assert.equal(result.outputFormat, answerFormat);
    assert.equal(result.commandDirective.kind, kind);
    assert.equal(result.commandDirective.exactCommand, undefined);
    assert.equal(result.requiresApproval, kind !== "none");
    assert.equal(result.needsUserChoice, false);
  }
});

for (const [language, input, objective] of [
  ["zh", "请帮我完善项目设计，跟我讨论并记录我的选择，以后再生成 README.md。", "协助完善项目设计，记录用户决策，为后续生成 README.md 做准备"],
  ["en", "Help refine this project, discuss and record my choices, and generate README.md later.", "Discuss project design and record choices for a future README"],
]) test(`a capability-free natural plan is a discussion while explicit Plan remains structured (${language})`, async () => {
  const wire = { semantic: { objective, workType: "plan", answerFormat: "plan", requiredCapabilities: [], forbiddenCapabilities: [], approvalRequiredCapabilities: [] } };
  const result = await loadPreflight(wire)({ ...params, input, language, hasWorkspace: true });
  assert.equal(result.intent, "respond");
  assert.deepEqual(result.semantic, wire.semantic, "presentation semantics must remain intact");
  assert.equal(result.outputFormat, "plan");
  assert.equal(result.commandDirective.kind, "none");
  assert.equal(result.requiresApproval, false);
  const explicit = await loadPreflight(wire)({ ...params, input, language, hasWorkspace: true, explicitIntent: "plan" });
  assert.equal(explicit.intent, "plan", "a user-selected Plan still owns its artifact contract");
  assert.deepEqual(explicit.semantic, wire.semantic);
  for (const requiredCapabilities of [["workspace_read"], ["workspace_read", "workspace_write", "command"]]) {
    const operational = await loadPreflight({ semantic: { ...wire.semantic, requiredCapabilities } })({ ...params, input, language, hasWorkspace: true });
    assert.equal(operational.intent, "analyze", "capability requirements alone do not request a reviewable plan");
  }
});

test("a literal request to receive a plan enters Plan while unsupported planning hints stay read-only", async () => {
  const wire = candidate({ workType: "plan", answerFormat: "plan", requiredCapabilities: ["workspace_read"], forbiddenCapabilities: [] });
  const input = "Inspect the files, then give me a plan before making changes.";
  assert.equal((await loadPreflight({ ...wire, planRequestExcerpt: "give me a plan" })({ ...params, input, hasWorkspace: true })).intent, "plan");
  assert.equal((await loadPreflight({ ...wire, planRequestExcerpt: "draft a WorkPlan" })({ ...params, input, hasWorkspace: true })).intent, "analyze");
});

test("a short repair may refer only to the captured prior investigation, never a provider-supplied turn identity", async () => {
  const wire = { ...candidate({ workType: "implement", requiredCapabilities: ["workspace_read", "workspace_write"], forbiddenCapabilities: [] }),
    continueInvestigation: true, sourceInvestigationTurnId: "wrong-session" };
  const input = { ...params, input: "修复", language: "zh", hasWorkspace: true };
  assert.equal((await loadPreflight(wire)(input)).sourceInvestigationTurnId, undefined);
  const result = await loadPreflight(wire)({ ...input, previousInvestigation: { turnId: "current-session-review", request: "检查代码", findings: "AudioManager.cs:130" } });
  assert.equal(result.intent, "execute");
  assert.equal(result.sourceInvestigationTurnId, "current-session-review");
});

test("a bare admitted repair reuses the immediate investigation when the model omits the optional link", async () => {
  const wire = candidate({ workType: "implement", requiredCapabilities: ["workspace_read", "workspace_write"], forbiddenCapabilities: [] });
  const review = { turnId: "current-session-review", request: "Inspect the sources", findings: "AudioManager.cs:130" };
  for (const [input, language] of [["修复。", "zh"], ["Fix it!", "en"]]) {
    const request = { ...params, input, language, hasWorkspace: true, previousInvestigation: review };
    const result = await loadPreflight(wire)(request);
    assert.equal(result.intent, "execute");
    assert.equal(result.sourceInvestigationTurnId, review.turnId);
    assert.equal((await loadPreflight({ ...wire, continueInvestigation: false })(request)).sourceInvestigationTurnId, undefined);
    const readOnly = candidate({ workType: "investigate", requiredCapabilities: ["workspace_read"], forbiddenCapabilities: ["workspace_write"] });
    assert.equal((await loadPreflight(readOnly)(request)).sourceInvestigationTurnId, undefined);
  }
  const unrelated = await loadPreflight(wire)({ ...params, input: "修复菜单布局。", language: "zh", hasWorkspace: true, previousInvestigation: review });
  assert.equal(unrelated.sourceInvestigationTurnId, undefined);
});

const firstResponseParams = { ...params, config: { ...params.config, local: { ...params.config.local, provider: "OMLX", toolProtocol: "native" } },
  hasWorkspace: true, replyLanguage: "en", recentConversation: [], onOutcome() {} };

test("first response adopts validated Chat before stream completion and never displays the routing header", async () => {
  const header = `MAIN_INTENT ${JSON.stringify(candidate())}\n`;
  let finish;
  const pause = new Promise(resolve => { finish = resolve; });
  let requests = 0;
  const run = loadPreflight(null, async (_messages, _settings, callbacks, _signal, tools) => {
    requests += 1;
    assert.deepEqual(tools, []);
    callbacks.onPublicText(header.slice(0, 8));
    callbacks.onPublicText(`${header}The result`);
    await pause;
    const content = `${header}The result is recorded.`;
    callbacks.onPublicText(content);
    return { content, finishReason: "stop", toolCalls: [] };
  }, "intentFirstResponse");
  const result = await run(firstResponseParams);
  const deltas = [];
  const handoff = result.preparedChatAnswer.read({ signal: new AbortController().signal, onText: delta => deltas.push(delta) });
  assert.deepEqual(deltas, ["The result"]);
  finish();
  assert.equal((await handoff).visibleText, "The result is recorded.");
  assert.equal(deltas.join(""), "The result is recorded.");
  assert.equal(requests, 1);
  assert.equal(await result.preparedChatAnswer.read({ signal: new AbortController().signal, onText() {} }), null);
});

test("first response carries only validated read proposals and falls back before adopting malformed routing", async () => {
  const decision = candidate({ workType: "investigate", requiredCapabilities: ["workspace_read"] });
  const tool = { name: "read_file", arguments: { path: "Assets/AudioManager.cs" } };
  const valid = { ...decision, firstReads: [tool] };
  const visual = { ...valid, semantic: { ...valid.semantic, answerFormat: "canvas" } };
  for (const [content, expected] of [
    [`MAIN_INTENT ${JSON.stringify(valid)}\n`, true],
    [`MAIN_INTENT ${JSON.stringify(visual)}\n`, true],
    [`\`\`\`json\n${JSON.stringify(valid, null, 2)}\n\`\`\`\n`, true],
    ["plaintext", false],
    [JSON.stringify({ ...decision, firstReads: [{ ...tool, name: "write_file" }] }), false],
  ]) {
    const run = loadPreflight(null, async (_messages, _settings, callbacks, _signal, tools) => {
      assert.deepEqual(tools, []);
      callbacks.onPublicText(content);
      return { content, finishReason: "stop", toolCalls: [] };
    }, "intentFirstResponse");
    const result = await run({ ...firstResponseParams, offerWorkspaceReads: true });
    if (expected) assert.deepEqual(result.preparedWorkspaceRead.toolCalls, [
      { index: 0, id: "first-read-0", name: tool.name, arguments: JSON.stringify(tool.arguments) },
    ]);
    else assert.equal(result, null);
  }
});

test("current restrictions and explicit mode conflict cannot elevate authority", async () => {
  const execute = candidate({ workType: "implement", requiredCapabilities: ["workspace_write"], forbiddenCapabilities: [] });
  const clipped = await loadPreflight(execute)({ ...params, explicitIntent: "analyze" });
  assert.equal(clipped.intent, "analyze");
  assert.equal(clipped.needsUserChoice, true);
  assert.equal(clipped.requiresApproval, false);
  assert.equal(clipped.commandDirective.kind, "none");
  const contradictory = await loadPreflight(candidate({ workType: "operate", requiredCapabilities: ["command"] }))(params);
  assert.equal(contradictory.needsUserChoice, true);
  assert.equal(contradictory.commandDirective.kind, "none");
  const restricted = await loadPreflight(candidate({ workType: "investigate", requiredCapabilities: ["workspace_read"] }))({ ...params, explicitIntent: "execute" });
  assert.equal(restricted.intent, "analyze");
  assert.deepEqual(restricted.semantic.forbiddenCapabilities, ["workspace_write", "command"]);
  assert.equal(restricted.commandDirective.kind, "none");
  const explanation = await loadPreflight(candidate())({ ...params, explicitIntent: "execute" });
  assert.equal(explanation.intent, "respond");
  assert.equal(explanation.commandDirective.kind, "none");
  assert.equal(explanation.requiresApproval, false);
  assert.equal(explanation.needsUserChoice, false);
});

test("the same first decision may answer a short chat or propose reads on local and cloud", async () => {
  const text = "Please submit the report by Friday.";
  for (const config of [params.config, { activeProfile: "cloud", cloud: { provider: "DeepSeek", endpoint: "https://api.deepseek.com/v1", model: "fixture" } }]) {
    let calls = 0;
    const run = loadPreflight(null, async (messages, _, _callbacks, _signal, tools) => {
      calls++;
      assert.deepEqual(tools, []);
      assert.match(messages[0].content, /directAnswer/);
      return { content: JSON.stringify({ ...candidate(), directAnswer: text }), finishReason: "stop", toolCalls: [] };
    });
    const input = { ...params, input: "翻译成英文，只给译文。请在周五之前提交报告。", config, firstResponse: { replyLanguage: "zh" } };
    const result = await run(input);
    const read = { signal: new AbortController().signal, onText() {} };
    assert.equal((await result.preparedChatAnswer.read(read)).visibleText, text);
    assert.equal(await result.preparedChatAnswer.read(read), null);
    assert.equal(calls, 1);
    const proposal = { name: "read_file", arguments: { path: "src/test.ts" } };
    const response = { ...candidate({ workType: "investigate", requiredCapabilities: ["workspace_read"] }), firstReads: [proposal], directAnswer: text };
    const investigation = await loadPreflight(response)({ ...input, hasWorkspace: true });
    assert.equal(investigation.preparedChatAnswer, undefined);
    assert.equal(investigation.preparedWorkspaceRead.toolCalls[0].name, "read_file");
    response.firstReads = [{ name: "read_file", arguments: { path: "art/source.PNG" } }];
    assert.equal((await loadPreflight(response)({ ...input, hasWorkspace: true })).preparedWorkspaceRead, undefined);
    response.firstReads.push(proposal);
    const mixedReads = (await loadPreflight(response)({ ...input, hasWorkspace: true })).preparedWorkspaceRead;
    assert.deepEqual(mixedReads.toolCalls.map(item => JSON.parse(item.arguments).path), ["src/test.ts"]);
    response.firstReads = [{ name: "run_command", arguments: { command: "pwd" } }];
    assert.equal((await loadPreflight(response)({ ...input, hasWorkspace: true })).preparedWorkspaceRead, undefined);
    for (const semantic of [{ answerFormat: "canvas" }, { workType: "implement", requiredCapabilities: ["workspace_write"] },
      { requiredCapabilities: ["network"] }, { workType: "plan" }]) {
      const guarded = await loadPreflight({ ...candidate(semantic), directAnswer: text })(input);
      assert.equal(guarded.preparedChatAnswer, undefined);
    }
  }
});

test("conditional target hints are scoped to the request and cannot replace other required work", async () => {
  for (const [conditionalTargets, other, accepted, workType = "implement"] of [
    [["config.json"], [], true], [["config.json"], [], true, "operate"], [["unrelated.json"], [], false],
    [["config.json"], ["command"], false], [["config.json", "unknown"], [], false],
    [[], [], false], [undefined, [], false], ["config.json", [], false], [[null], [], false], [[""], [], false],
  ]) {
    const result = await loadPreflight({ conditionalTargets, ...candidate({ workType,
      requiredCapabilities: ["workspace_read", "workspace_write", ...other], forbiddenCapabilities: [] }) })({
      ...params, input: "If debug is true in config.json, disable it. Otherwise leave the file alone.",
    });
    assert.deepEqual(result.semantic.conditionalTargets, accepted ? ["config.json"] : undefined);
  }
});

test("one safe format correction keeps the current request and cannot grant tools", async () => {
  for (const bad of ["invalid PRIVATE_DATA", JSON.stringify({ semantic: { objective: "PRIVATE_DATA" } })]) {
    const calls = [];
    const run = loadPreflight(null, async (messages, _settings, _callbacks, _signal, tools) => {
      assert.deepEqual(tools, []);
      calls.push(structuredClone(messages));
      return { content: calls.length === 1 ? bad : JSON.stringify(candidate()), finishReason: "stop", toolCalls: [] };
    });
    const result = await run(params);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].at(-1).content, calls[1].at(-1).content);
    assert.doesNotMatch(JSON.stringify(calls[1]), /PRIVATE_DATA/);
    assert.equal(result.intent, "respond");
    assert.equal(result.requiresApproval, false);
  }
});

test("semantic schema is mandatory and never falls back to lexical command inference", async () => {
  for (const invalid of [
    { intent: "execute", confidence: 1 },
    candidate({ objective: "" }), candidate({ workType: "execute" }),
    candidate({ answerFormat: "execution" }), candidate({ requiredCapabilities: ["approve"] }),
    candidate({ forbiddenCapabilities: ["unknown"] }), candidate({ requiredCapabilities: "command" }),
    { ...candidate(), confidence: NaN }, { ...candidate(), confidence: 1.01 },
    { ...candidate(), needsUserChoice: "false" },
  ]) assert.equal(await loadPreflight(invalid)({ ...params, input: "npm test" }), null);
});

test("preflight sends full current request and one relevant original without tools", async () => {
  const input = "Historical reference: read-only baseline. Now implement the fix and validate it.";
  const previousRequest = "Create two files separately, preserve the original requirement.";
  const result = await loadPreflight(null, async (messages, settings, callbacks, signal, tools, maxTokens) => {
    assert.equal(messages.length, 2);
    assert.ok(messages[1].content.includes(input));
    assert.ok(messages[1].content.includes(previousRequest));
    assert.ok(messages[0].content.includes("execute"));
    assert.match(messages[0].content, /historical|reference/i);
    assert.equal(settings.reasoningRequest, "off");
    assert.deepEqual(tools, []);
    assert.equal(maxTokens, 512);
    return { content: JSON.stringify(candidate({ workType: "implement", requiredCapabilities: ["workspace_write", "command"], forbiddenCapabilities: [] })), finishReason: "stop", toolCalls: [] };
  })({ ...params, input, previousRequest, explicitIntent: "execute" });
  assert.equal(result.intent, "execute");
  assert.deepEqual(result.semantic.forbiddenCapabilities, []);
});

test("truncated, canceled, erroneous, or non-strict JSON streams never yield semantic authority", async () => {
  const content = JSON.stringify(candidate());
  for (const result of [
    { content, finishReason: "length" }, { content, finishReason: null },
    { content, finishReason: "stop", clientStopReason: "reasoning_char_limit" },
    { content, finishReason: "stop", protocolViolation: "fixture" },
    { content, finishReason: "tool_calls", toolCalls: [{ id: "x" }] },
    { content: `prefix ${content}`, finishReason: "stop" },
    { content: `\`\`\`json\n${content}\n\`\`\``, finishReason: "stop" },
  ]) assert.equal(await loadPreflight(null, async () => result)(params), null);
  assert.equal(await loadPreflight(null, async (_messages, _settings, callbacks) => {
    callbacks.onToken(content);
    throw new Error("transport failed after a complete JSON fragment");
  })(params), null);
  assert.equal(await loadPreflight(null, async (_messages, _settings, callbacks) => {
    callbacks.onError(new Error("stream error"));
    return { content, finishReason: "stop" };
  })(params), null);
  const controller = new AbortController();
  assert.equal(await loadPreflight(null, async () => {
    controller.abort();
    return { content, finishReason: "stop" };
  })({ ...params, signal: controller.signal }), null);
});

// Exact completed content from the controlled replay, not the historical native response.
const capturedCompleteAnalysisProse = "I need to interpret the user's request. The user is asking to run `pwd` in the terminal in the current workspace, and explicitly states to wait for separate approval before executing.\n\nLet me analyze:\n- Objective: Run `pwd` command in the current workspace terminal\n- Work type: operate (executing a command)\n- Answer format: answer (the output of the command)\n- Required capabilities: command (to run pwd), workspace_read (pwd reads current directory)\n- Forbidden capabilities: None explicitly stated as forbidden in the current request. The user is asking to run a command, so command is needed.\n- The user explicitly says to wait for approval before executing - this is a procedural note, not a capability restriction. It means the system should not auto-execute but wait for approval. This doesn't forbid the command capability itself.\n\nThe request is clear and unambiguous.";


test("preflight requests adapter-owned JSON output without changing the bounded semantic request", async () => {
  let captured;
  const input = "Run pwd once in the workspace after separate command approval.\n" + "CURRENT_REQUEST_SOURCE ".repeat(300);
  const result = await loadPreflight(null, async (messages, settings, callbacks, signal, tools, maxTokens, options) => {
    captured = { messages, settings, tools, maxTokens, options };
    return { content: JSON.stringify(candidate({ workType: "operate", requiredCapabilities: ["command"], forbiddenCapabilities: [] })), finishReason: "stop", toolCalls: [] };
  })({ ...params, input, hasWorkspace: true });
  assert.deepEqual(captured.options, { responseFormat: { type: "json_object" }, contextOwnership: "caller" });
  assert.equal(captured.settings.reasoningRequest, "off");
  assert.equal(captured.maxTokens, 512);
  assert.deepEqual(captured.tools, []);
  assert.equal(JSON.parse(captured.messages[1].content).currentRequest, input);
  assert.equal(result.intent, "execute");
  assert.equal(result.requiresApproval, true);
  assert.equal(result.commandDirective.exactCommand, undefined);
});

test("completed analysis prose is rejected with a safe JSON diagnostic rather than semantic authority", async () => {
  assert.equal(capturedCompleteAnalysisProse.length, 878);
  assert.equal(createHash("sha256").update(capturedCompleteAnalysisProse).digest("hex"), "99befa663c7cc3a343490b39d704515ca588c18c3e097e4058baba55dae34dee");
  const diagnostics = [];
  const result = await loadPreflight(null, async () => ({ content: capturedCompleteAnalysisProse, finishReason: "stop", toolCalls: [] }))({
    ...params, onDiagnostic: (item) => diagnostics.push(item),
  });
  assert.equal(result, null);
  assert.deepEqual(diagnostics, [{ code: "invalid_json", finishReason: "stop", contentChars: 878 }]);
  assert.doesNotMatch(JSON.stringify(diagnostics), /pwd|interpret|separate approval/);
});

test("preflight failure diagnostics name invalid fields and preserve stream rejection boundaries", async () => {
  for (const [wire, expected] of [
    [{ content: JSON.stringify(candidate({ workType: "execute" })), finishReason: "stop" }, { code: "invalid_result", field: "semantic.workType" }],
    [{ content: JSON.stringify(candidate()), finishReason: "length" }, { code: "incomplete_output" }],
    [{ content: JSON.stringify(candidate()), finishReason: "PRIVATE_FINISH_MARKER" }, { code: "incomplete_output" }],
    [{ content: JSON.stringify(candidate()), finishReason: "stop", clientStopReason: "reasoning_char_limit" }, { code: "client_output_limited" }],
    [{ content: JSON.stringify(candidate()), finishReason: "stop", protocolViolation: "PRIVATE_PROTOCOL_MARKER" }, { code: "protocol_violation" }],
    [{ content: JSON.stringify(candidate()), finishReason: "stop", toolCalls: [{ id: "PRIVATE_TOOL_MARKER" }] }, { code: "unexpected_tool_calls" }],
  ]) {
    const diagnostics = [];
    assert.equal(await loadPreflight(null, async () => wire)({ ...params, onDiagnostic: (item) => diagnostics.push(item) }), null);
    assert.equal(diagnostics.length, 1);
    assert.deepEqual({ code: diagnostics[0].code, ...(diagnostics[0].field ? { field: diagnostics[0].field } : {}) }, expected);
    assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_/);
    if (wire.finishReason === "PRIVATE_FINISH_MARKER") assert.equal(diagnostics[0].finishReason, "unknown");
  }
  const diagnostics = [];
  assert.equal(await loadPreflight(null, async () => { throw new Error("PRIVATE_TRANSPORT_MARKER"); })({ ...params, onDiagnostic: (item) => diagnostics.push(item) }), null);
  assert.deepEqual(diagnostics, [{ code: "transport_error" }]);
  const streamDiagnostics = [];
  assert.equal(await loadPreflight(null, async (_messages, _settings, callbacks) => {
    callbacks.onError(new Error("PRIVATE_STREAM_MARKER"));
    return { content: "PRIVATE_RESPONSE_MARKER", finishReason: "stop", toolCalls: [] };
  })({ ...params, onDiagnostic: (item) => streamDiagnostics.push(item) }), null);
  assert.deepEqual(streamDiagnostics, [{ code: "stream_error", finishReason: "stop", contentChars: 23 }]);
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await loadPreflight(null, async () => { throw new Error("must not call transport"); })({ ...params, signal: aborted.signal, onDiagnostic: () => { throw new Error("Diagnostics cannot alter authority"); } }), null);
});

test("local preflight drops responseFormat on recovery retry after malformed first output", async () => {
  const calls = [];
  const result = await loadPreflight(null, async (_messages, _settings, _callbacks, _signal, _tools, _maxTokens, options) => {
    calls.push(options);
    if (calls.length === 1) {
      return { content: '{"currentRequest":"degenerate"}', finishReason: "stop", toolCalls: [] };
    }
    return { content: JSON.stringify(candidate()), finishReason: "stop", toolCalls: [] };
  })({
    ...params,
    config: { activeProfile: "local", local: { provider: "OMLX", endpoint: "http://127.0.0.1:8000/v1", model: "local-test" } },
  });
  assert.equal(result?.intent, "respond");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].responseFormat, { type: "json_object" });
  assert.equal("responseFormat" in calls[1], false);
});

test("incomplete local decisions use one tool-free schema repair with original authority and no invented task", async () => {
  const attempts = [];
  const input = "In a new chat inspect app.log and tell me the time. Do not edit. Ask before opening the file.";
  const operation = { operation: "new_session", source: "currentRequest", mode: "analyze", waitForResult: true };
  const run = loadPreflight(null, async (messages, _settings, _callbacks, _signal, tools, _maxTokens, options) => {
    assert.deepEqual(tools, []);
    attempts.push({ messages, options });
    const output = attempts.length === 1 ? { mainOperations: [{ ...operation, task: "untrusted proposal" }] } :
      { ...candidate({ workType: "operate", requiredCapabilities: ["external_interaction"],
        forbiddenCapabilities: ["workspace_write"], approvalRequiredCapabilities: ["workspace_read"] }),
        mainOperations: [operation] };
    return { content: JSON.stringify(output), finishReason: "stop", toolCalls: [] };
  });
  const result = await run({ ...params, input });
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].options.responseFormat.type, "json_schema");
  assert.deepEqual(attempts[1].messages[1], attempts[0].messages[1]);
  assert.ok(!JSON.stringify(attempts[1].messages).includes("untrusted proposal"));
  assert.deepEqual(result.semantic.mainOperations, [{ operation: "create_workspace_session",
    mode: "analyze", waitForResult: true, useRequestContext: true, excerpt: input }]);
  assert.deepEqual(result.semantic.forbiddenCapabilities, ["workspace_write"]);
  assert.deepEqual(result.semantic.approvalRequiredCapabilities, ["workspace_read"]);
});

test("a corrected classification cannot convert an explanation into an app command or bypass a conflict", async () => {
  const action = { operation: "show_panel", mode: "none", waitForResult: false, source: "currentRequest" };
  for (const workType of ["answer", "operate"]) {
    const decision = candidate({ workType, forbiddenCapabilities: ["external_interaction"] });
    const result = await loadPreflight({ ...decision, mainOperations: [action] })({ ...params, input: "How can I open Settings? Don't open it." });
    if (workType === "answer") {
      assert.equal(result.intent, "respond");
      assert.equal(result.commandDirective.kind, "none");
      assert.deepEqual(result.semantic.forbiddenCapabilities, ["external_interaction"]);
      assert.equal(result.semantic.mainOperations, undefined);
      assert.equal(result.preparedChatAnswer, undefined);
    } else assert.equal(result.semantic.clarification.kind, "constraint_conflict");
  }
});

test("fixed decision slots cannot start workers during unrelated controls or authorize tools for an answer", async () => {
  const slot = { operation: "rename_session", mode: "empty", source: "currentRequest", waitForResult: false };
  const run = (intent) => {
    let attempt = 0;
    return loadPreflight(null, async () => ({
      content: JSON.stringify(attempt++ ? { ...intent, mainOperations: [slot], directAnswer: "I did it" } : { mainOperations: [slot] }),
      finishReason: "stop", toolCalls: [],
    }))({ ...params, input: "Rename the session", firstResponse: { language: "en", recentConversation: [], onOutcome() {} } });
  };
  const handled = await run(candidate({ workType: "operate", requiredCapabilities: ["external_interaction"] }));
  assert.deepEqual(handled.semantic.mainOperations, [{ operation: "rename_session", excerpt: "Rename the session" }]);
  const answer = await run(candidate());
  assert.equal(answer.intent, "respond");
  assert.equal(answer.preparedChatAnswer, undefined);
  assert.equal(answer.semantic.mainOperations, undefined);
  assert.equal(await run(candidate({ requiredCapabilities: ["command"] })), null);
});

test("bound workers classify their own task and keep explicit limits, never re-running a parent action during repair", async () => {
  const requests = [];
  const interpret = loadPreflight(null, async (messages, _settings, _callbacks, _signal, tools, _maxTokens, options) => {
    requests.push({ messages, tools, options });
    if (requests.length === 1) return { content: '{"semantic":', finishReason: "length", toolCalls: [] };
    return { content: JSON.stringify(candidate({ workType: "operate", requiredCapabilities: ["command"],
      forbiddenCapabilities: ["network"], approvalRequiredCapabilities: ["command"] })), finishReason: "stop", toolCalls: [] };
  });
  const result = await interpret({ ...params, input: "In another session run the check offline, ask before running.",
    delegatedRequest: true, hasWorkspace: true, explicitIntent: "execute" });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].options.responseFormat.type, "json_schema");
  assert.equal(requests[0].options.responseFormat.json_schema.schema.properties.mainOperations, undefined);
  assert.equal(requests[1].options.responseFormat, undefined);
  assert.deepEqual(requests[0].messages[1], requests[1].messages[1]);
  assert.deepEqual(requests[0].tools, []);
  assert.deepEqual(result.semantic.requiredCapabilities, ["command"]);
  assert.deepEqual(result.semantic.approvalRequiredCapabilities, ["command"]);
  assert.deepEqual(result.semantic.forbiddenCapabilities, ["network"]);
});

test("a streamed header and a normal preflight share the bounded effect review and its limits", async () => {
  const initial = candidate({ workType:"investigate",objective:"Repair the startup failure",
    requiredCapabilities:["workspace_read","command"], forbiddenCapabilities:["network"], approvalRequiredCapabilities:["command"] });
  const revised = candidate({ workType:"implement",objective:"Repair the startup failure",
    requiredCapabilities:["workspace_read","workspace_write","command"], forbiddenCapabilities:[] });
  let count = 0;
  const run = loadPreflight(null, async (_messages, _settings, callbacks, _signal, tools) => {
    assert.deepEqual(tools,[]);
    const content = count++ ? JSON.stringify(revised) : "MAIN_INTENT "+JSON.stringify(initial)+"\n";
    if (count===1) callbacks.onPublicText(content);
    return {content,finishReason:"stop",toolCalls:[]};
  },"intentFirstResponse");
  const intent = await run({...firstResponseParams,input:"Repair the startup failure using terminal diagnostics."});
  assert.equal(count,2);
  assert.equal(intent.commandDirective.kind,"file_modify");
  assert.deepEqual(intent.semantic.approvalRequiredCapabilities,["command"]);
  assert.deepEqual(intent.semantic.forbiddenCapabilities,["network"]);
});

test("implementation outcomes must quote the request or the investigation actually adopted, without granting capabilities", async () => {
  const prior = { source: "previousInvestigation", excerpt: "切换后预览同步", evidence: "interaction" };
  const current = { source: "currentRequest", excerpt: "标题可见", evidence: "visual" };
  const wire = {
    ...candidate({ objective: "修复预览", workType: "implement", requiredCapabilities: ["workspace_write"], forbiddenCapabilities: ["command"] }),
    continueInvestigation: true, acceptanceChecks: [
      prior, current, prior, { ...current, evidence: "guess" }, { ...prior, excerpt: "另一个项目的任务" },
      { ...current, excerpt: prior.excerpt }, { ...prior, excerpt: "" },
    ],
  };
  const run = { ...params, language: "zh", hasWorkspace: true, input: "按建议修复预览，并保证标题可见",
    previousInvestigation: { turnId: "review", request: "检查预览", findings: "需要做到切换后预览同步。" } };
  const linked = await loadPreflight(wire)(run);
  assert.equal(linked.sourceInvestigationTurnId, "review");
  assert.deepEqual(linked.semantic.acceptanceChecks, [prior, current]);
  assert.deepEqual(linked.semantic.requiredCapabilities, ["workspace_write"]);
  assert.deepEqual(linked.semantic.forbiddenCapabilities, ["command"]);
  const unrelated = await loadPreflight({ ...wire, continueInvestigation: false })(run);
  assert.deepEqual(unrelated.semantic.acceptanceChecks, [current]);
  const noSource = await loadPreflight(wire)({ ...run, previousInvestigation: undefined });
  assert.deepEqual(noSource.semantic.acceptanceChecks, [current]);
  const budgets = [];
  const recovered = await loadPreflight(null, async (_messages, _settings, _callbacks, _signal, _tools, tokens) => {
    budgets.push(tokens);
    return budgets.length === 1 ? { content: '{"acceptanceChecks":[', finishReason: "length", toolCalls: [] }
      : { content: JSON.stringify(wire), finishReason: "stop", toolCalls: [] };
  })(run);
  assert.deepEqual(budgets, [512, 1024]);
  assert.deepEqual(recovered.semantic.acceptanceChecks, [prior, current]);
});

test("buildIntentPreflightPrompt omits selectedSkillDescriptions when absent and includes matching descriptions when provided", async () => {
  const { createTsModuleLoader } = await import("./tsModuleLoader.mjs");
  const { buildIntentPreflightPrompt } = createTsModuleLoader()("src/lib/intentPreflight.ts");
  const input = "Generate pixel hero sprites\n\n[$generate2dsprite](main-skill:s:7d3fb319)";
  const base = { input, language: "en", mainModeKey: "main_mode", hasWorkspace: true };
  const withoutDesc = JSON.parse(buildIntentPreflightPrompt(base).userPrompt);
  assert.deepEqual(withoutDesc, {
    currentRequest: "Generate pixel hero sprites",
    selectedSkills: ["generate2dsprite"],
  });
  const longDesc = "Make sprites via route_media.py ".repeat(20);
  const withDesc = JSON.parse(buildIntentPreflightPrompt({
    ...base,
    selectedSkillDescriptions: {
      generate2dsprite: longDesc,
      unrelatedSkill: "should be filtered out",
    },
  }).userPrompt);
  assert.deepEqual(withDesc.selectedSkills, ["generate2dsprite"]);
  assert.deepEqual(Object.keys(withDesc.selectedSkillDescriptions), ["generate2dsprite"]);
  assert.equal(withDesc.selectedSkillDescriptions.generate2dsprite.length, 280);
  assert.match(buildIntentPreflightPrompt(base).systemPrompt, /Do NOT choose answerFormat="artifact" when an explicitly selected Skill/);
});

test("buildIntentPreflightPrompt includes bounded availableScriptSkillDescriptions when provided", async () => {
  const { createTsModuleLoader } = await import("./tsModuleLoader.mjs");
  const { buildIntentPreflightPrompt } = createTsModuleLoader()("src/lib/intentPreflight.ts");
  const base = { input: "Draw a chibi knight sprite", language: "en", mainModeKey: "main_mode", hasWorkspace: true };
  assert.equal(JSON.parse(buildIntentPreflightPrompt(base).userPrompt).availableScriptSkillDescriptions, undefined);

  const descriptions = Object.fromEntries(
    Array.from({ length: 8 }, (_, idx) => [`script-skill-${idx}`, `Desc ${idx} ` + "x".repeat(300)]),
  );
  const built = buildIntentPreflightPrompt({ ...base, availableScriptSkillDescriptions: descriptions });
  const user = JSON.parse(built.userPrompt);
  assert.equal(Object.keys(user.availableScriptSkillDescriptions).length, 6);
  assert.equal(user.availableScriptSkillDescriptions["script-skill-0"].length, 220);
  assert.match(built.systemPrompt, /availableScriptSkillDescriptions/);
});

test("image checks stay grounded across preflight response shapes without deriving an obligation from words or filenames", async () => {
  const task = { ...params, hasWorkspace: true, language: "zh", input: "给两个角色绘制头像，保留手绘颗粒感，并让表情区别明显。" };
  const wire = candidate({ workType: "implement", requiredCapabilities: ["workspace_write"], forbiddenCapabilities: [] });
  const check = { source: "currentRequest", excerpt: "保留手绘颗粒感", evidence: "image" };
  const checks = [check, { ...check, evidence: "step" }, { ...check, excerpt: "从未要求的颜色" }, { ...check, source: "previousInvestigation" }];
  for (const input of [{ ...wire, acceptanceChecks: checks }, { ...wire, semantic: { ...wire.semantic, acceptanceChecks: checks } }]) {
    const intent = await loadPreflight(input)(task);
    assert.deepEqual(intent.semantic.acceptanceChecks, [check]);
    assert.deepEqual(intent.semantic.requiredCapabilities, ["workspace_write"]);
  }
  const unchecked = await loadPreflight(wire)({ ...task, input: "为 sprite.png 添加测试，示例文字为 distinct silhouettes" });
  assert.equal(unchecked.semantic.acceptanceChecks, undefined);
});

test("a proposed attachment can become an authorized workspace delivery without losing image requirements", async () => {
  const { createTsModuleLoader } = await import("./tsModuleLoader.mjs");
  const { resolveRuntimeV2ObjectiveAdmission } = createTsModuleLoader()("src/store/runtime/submissionContext.ts");
  const input = "绘制一组图标，纹理连续";
  const check = { source: "currentRequest", excerpt: "纹理连续", evidence: "image" };
  const wire = { ...candidate({ workType: "implement", answerFormat: "artifact",
    requiredCapabilities: [], forbiddenCapabilities: [] }), acceptanceChecks: [check] };
  const result = await loadPreflight(wire)({ ...params, input, hasWorkspace: true });
  const context = { runtimeRunIntent: "execute", runWorkspace: "/fixture", semanticIntent: result.semantic };
  const chat = resolveRuntimeV2ObjectiveAdmission(context, input);
  assert.equal(chat.completionRequirement.channel, "artifact");
  assert.equal(chat.acceptanceCriteria.length, 1);
  const skillCatalog = { explicitSkillIds: ["draw"], entries: [{ id: "draw", hasExecutableScripts: true }] };
  const project = resolveRuntimeV2ObjectiveAdmission({ ...context, skillCatalog }, input);
  assert.equal(project.completionRequirement.kind, "workspace_change");
  assert.equal(project.acceptanceCriteria[1]?.evidenceRequirement, "image");
  assert.deepEqual(result.semantic.requiredCapabilities, []);
});
