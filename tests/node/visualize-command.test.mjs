import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

// Deliberately return a valid plain-text decision to exercise both early-answer paths.
const semantic = {
  objective: "Explain the orbit", workType: "answer", answerFormat: "answer",
  requiredCapabilities: [], forbiddenCapabilities: ["workspace_write"], approvalRequiredCapabilities: [],
};
const load = createTsModuleLoader({
  "./streaming": {
    resolveJsonObjectOutputOptions: () => ({}),
    streamChatCompletion: async (messages, _settings, callbacks, _signal, tools) => {
      assert.deepEqual(tools, []);
      const body = "Short text without the requested visual";
      const content = callbacks.onPublicText
        ? "MAIN_INTENT " + JSON.stringify({ semantic }) + "\n" + body
        : JSON.stringify({ semantic, directAnswer: body });
      callbacks.onPublicText?.(content);
      return { content, finishReason: "stop", toolCalls: [] };
    },
  },
  "./modelLaneCoordinator": { acquireModelLane: async () => ({ markFirstToken() {}, release() {} }) },
});
const { getVisualizePrefix, hasVisualizePrefix, withVisualizePrefix } = load("src/lib/visualizeCommand.ts");
const { buildIntentPreflightPrompt, normalizePreflightResult, runIntentPreflight } = load("src/lib/intentPreflight.ts");
const { runIntentFirstResponse } = load("src/lib/intentFirstResponse.ts");
const local = { activeProfile: "local", local: { provider: "OMLX", endpoint: "http://fixture.invalid/v1", model: "fixture" } };
const cloud = { activeProfile: "cloud", cloud: { provider: "OpenAI Compatible", endpoint: "https://fixture.invalid/v1", model: "fixture" } };

test("visualize is a leading command in either language, never a code fragment, path or substring", () => {
  for (const text of ["/VISUALIZE Orbit", "  /Visualize\nEarth", "/可视化　地球", "/可视化"]) {
    assert.equal(hasVisualizePrefix(text), true, text);
  }
  for (const text of ["Explain /visualize", "See /可视化", "/visualizer", "/visualize/a", "/可视化工具", "`/visualize`"]) {
    assert.equal(hasVisualizePrefix(text), false, text);
  }
});

test("editing a visualize draft keeps the original command and only consumes its separator", () => {
  for (const prefix of ["/可视化 ", "/可视化　", "  /ViSuALiZe\n", "/visualize\r\n"]) {
    const draft = prefix + "  A\n  B";
    assert.equal(getVisualizePrefix(draft), prefix);
    assert.equal(withVisualizePrefix(prefix, "  A\n  B"), draft);
  }
  assert.equal(withVisualizePrefix("/可视化", "画图"), "/可视化 画图");
  assert.equal(withVisualizePrefix("/可视化", " 画图"), "/可视化 画图");
  assert.equal(withVisualizePrefix("/可视化 ", "/visualize A"), "/visualize A");
  assert.equal(withVisualizePrefix("", "解释 /可视化"), "解释 /可视化");
});

test("visualize changes only presentation, retaining read-only ceilings, required work and approvals", () => {
  const resolve = (decision, text, ceiling) => normalizePreflightResult({ semantic: decision }, "en", ceiling, undefined, text);
  for (const [workType, requiredCapabilities, expected] of [
    ["answer", [], "respond"],
    ["investigate", ["workspace_read"], "analyze"],
    ["operate", ["command"], "execute"],
  ]) {
    const decision = { ...semantic, workType, requiredCapabilities, approvalRequiredCapabilities: requiredCapabilities };
    const result = resolve(decision, "/visualize Orbit");
    assert.equal(result.intent, expected);
    assert.equal(result.outputFormat, "canvas");
    assert.deepEqual(result.semantic, { ...decision, answerFormat: "canvas" });
    assert.deepEqual(result.commandDirective, resolve(decision, "Orbit").commandDirective);
  }
  const constrained = resolve({ ...semantic, workType: "operate", requiredCapabilities: ["command"] }, "/可视化 轨道", "analyze");
  assert.equal(constrained.intent, "analyze");
  assert.equal(constrained.semantic.clarification.kind, "constraint_conflict");
  assert.equal(resolve({ ...semantic, forbiddenCapabilities: undefined }, "/visualize Orbit"), null);
});

test("building an inline HTML widget cannot infer a file write from an implement label alone", () => {
  // A local model returned this combination for a self-contained slider.
  const decision = { ...semantic, objective: "敌人数量耗时预算可视化工具", workType: "implement",
    answerFormat: "canvas", forbiddenCapabilities: [] };
  const route = (input, patch = {}) => normalizePreflightResult({ semantic: { ...decision, ...patch } },
    "zh", undefined, undefined, input);
  const prompt = "/可视化 做一个自定义 HTML 小工具，用滑块选择敌人数量";
  const inline = route(prompt);
  assert.equal(inline.intent, "respond");
  assert.equal(inline.semantic.workType, "answer");
  assert.equal(inline.commandDirective.kind, "none");
  assert.equal(inline.needsUserChoice, false);
  const review = route("/visualize Read costs.json and chart the entries", {
    requiredCapabilities: ["workspace_read"], forbiddenCapabilities: ["workspace_write"],
    approvalRequiredCapabilities: ["workspace_read"],
  });
  assert.equal(review.intent, "analyze");
  assert.equal(review.commandDirective.kind, "none");
  assert.deepEqual(review.semantic.approvalRequiredCapabilities, ["workspace_read"]);
  assert.deepEqual(review.semantic.forbiddenCapabilities, ["workspace_write"]);
  const save = route(prompt + "，并保存到 enemy.html", {
    requiredCapabilities: ["workspace_write"], approvalRequiredCapabilities: ["workspace_write"],
  });
  assert.equal(save.intent, "execute");
  assert.equal(save.commandDirective.kind, "file_modify");
  assert.deepEqual(save.semantic.approvalRequiredCapabilities, ["workspace_write"]);
  assert.equal(route("实现项目中的计时功能").commandDirective.kind, "file_modify");
});

test("local, cloud and OMLX preflight cannot consume a visualization as a prepared plain reply", async () => {
  const firstResponse = { recentConversation: [], replyLanguage: "en" };
  const params = { input: "/Visualize orbit", language: "en", mainModeKey: "main_mode", firstResponse };
  for (const config of [local, cloud]) {
    const result = await runIntentPreflight({ ...params, config });
    assert.equal(result.semantic.answerFormat, "canvas");
    assert.equal(result.preparedChatAnswer, undefined);
    const ordinary = await runIntentPreflight({ ...params, config, input: "Explain orbit" });
    assert.ok(ordinary.preparedChatAnswer);
  }
  const result = await runIntentFirstResponse({ ...params, ...firstResponse, config: local, onOutcome() {} });
  assert.equal(result.semantic.answerFormat, "canvas");
  assert.equal(result.preparedChatAnswer, undefined);
});

test("visual decisions remain available after investigation, independently of the slash command or initial format", () => {
  const { providerHistory } = load("src/store/runtime/executionProviderHistory.ts");
  const { AUTO_VISUALIZE_INSTRUCTION } = load("src/lib/visualizeInstruction.ts");
  const { CANVAS_ANSWER_INSTRUCTION } = load("src/lib/canvasAnswerInstruction.ts");
  const turn = { id: "design", userPrompt: "重新设计面板的层级和操作路径，分析切换选项后需要哪些字段。" };
  const preflight = buildIntentPreflightPrompt({ input: turn.userPrompt, language: "zh", hasWorkspace: true, mainModeKey: "main_mode" });
  assert.match(preflight.systemPrompt, /answerFormat="canvas".*interactive preview/);
  assert.ok(!preflight.systemPrompt.includes("present_visual"));
  for (const [runtimeRunIntent, answerFormat] of [["respond","answer"], ["analyze","analysis"], ["execute","report"]]) {
    const ports = {
      get: () => ({ config: {}, conversationTurns: [turn] }),
      context: { turnId: turn.id, runtimeRunIntent, runWorkspace: runtimeRunIntent === "respond" ? "" : "/fixture",
        phaseLanguage: "zh", semanticIntent: { answerFormat } },
    };
    const live = { messages: [] };
    const { messages } = providerHistory(live, ports);
    const system = messages[0].content;
    assert.ok(system.includes(AUTO_VISUALIZE_INSTRUCTION));
    assert.match(system, /present_visual/);
    assert.match(system, /text-only/);
    assert.ok(!system.includes(CANVAS_ANSWER_INSTRUCTION));
    assert.ok(AUTO_VISUALIZE_INSTRUCTION.length < 900);
    assert.equal(messages.at(-1).content, turn.userPrompt);
    assert.equal(ports.context.semanticIntent.answerFormat, answerFormat);
    live.messages.push({ role: "assistant", content: "Checking related controls." });
    assert.equal(providerHistory(live, ports, null, true).messages[0].content, system);
  }
});

test("the current explicit request takes precedence over optional visuals across runtime strategies", () => {
  const { providerHistory } = load("src/store/runtime/executionProviderHistory.ts");
  const { VISUALIZE_INSTRUCTION } = load("src/lib/visualizeInstruction.ts");
  const { CANVAS_ANSWER_INSTRUCTION } = load("src/lib/canvasAnswerInstruction.ts");
  const ordinary = buildIntentPreflightPrompt({ input: "Show this as an interactive chart", language: "en", mainModeKey: "main_mode" });
  assert.match(ordinary.systemPrompt, /answerFormat="canvas"/);
  assert.ok(!ordinary.systemPrompt.includes(VISUALIZE_INSTRUCTION));
  for (const [runtimeRunIntent, runWorkspace] of [["respond", ""], ["analyze", "/fixture"], ["execute", "/fixture"]]) {
    const turn = { id: "current", userPrompt: "/可视化 地月轨道" };
    const ports = {
      get: () => ({ config: {}, conversationTurns: [{ id: "prior", userPrompt: "/visualize Previous" }, turn] }),
      context: { turnId: turn.id, runtimeRunIntent, runWorkspace, phaseLanguage: "zh" },
    };
    const live = { messages: [] };
    const messages = providerHistory(live, ports).messages;
    assert.ok(messages[0].content.includes(VISUALIZE_INSTRUCTION));
    assert.ok(!messages[0].content.includes(CANVAS_ANSWER_INSTRUCTION));
    assert.equal(messages.at(-1).content, turn.userPrompt);
    turn.userPrompt = "Ordinary question";
    assert.deepEqual(providerHistory(live, ports, null, true).messages, messages);
    const plain = providerHistory({ messages: [] }, ports).messages[0].content;
    assert.ok(!plain.includes(VISUALIZE_INSTRUCTION));
    assert.ok(!plain.includes(CANVAS_ANSWER_INSTRUCTION));
    ports.context.semanticIntent = { ...semantic, answerFormat: "canvas" };
    assert.ok(providerHistory({ messages: [] }, ports).messages[0].content.includes(CANVAS_ANSWER_INSTRUCTION));
  }
});
