import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { encodeSkillDraft } = load("src/lib/skillMentions.ts");
const {
  buildSemanticMetadataContextLines,
  buildSubagentDelegationGuidance,
  buildTurnIntakeContextBlock,
  extractPrimaryUserRequestText,
  extractTurnInputContextSignalsFromMessages,
  hasTurnProvidedContext,
  resolveEffectiveSubagentDelegationPreference,
  resolveEffectiveSubagentRequirement,
  resolveSubagentDelegationPreference,
  resolveSubagentRequirement,
} = load("src/lib/turnIntake.ts");

test("a selected Skill does not change delegation preferences or requirements", () => {
  for (const text of ["Review this", "请使用子智能体检查", "Do not use subagents"]) {
    const input = encodeSkillDraft(text, [{ name: "parallel-subagents", reference: "s:12345678" }]);
    assert.equal(resolveSubagentDelegationPreference(input), resolveSubagentDelegationPreference(text));
    assert.equal(resolveSubagentRequirement(input), resolveSubagentRequirement(text));
  }
});

test("turn intake block makes screenshots and files first-class context", () => {
  const block = buildTurnIntakeContextBlock({
    rawUserInput: "查看截图，确认批准按钮为什么没有反应。",
    signals: {
      imageParts: 2,
      mentionedFilePaths: ["src/App.tsx"],
      attachedFilePaths: ["main-debug.log"],
    },
    language: "zh",
    workflowMode: "plan",
  });

  assert.match(block, /\[turn_intake\]/);
  assert.match(block, /imageParts: 2/);
  assert.match(block, /@file: src\/App\.tsx/);
  assert.match(block, /attachment: main-debug\.log/);
  assert.match(block, /图片、附件、@ 文件都是一等证据/);
  assert.equal(extractPrimaryUserRequestText(block), "查看截图，确认批准按钮为什么没有反应。");
});

test("turn intake signals can be recovered from multimodal messages", () => {
  const block = buildTurnIntakeContextBlock({
    rawUserInput: "根据截图修复选项流程。",
    signals: {
      imageParts: 1,
      mentionedFilePaths: ["src/lib/replyOptions.ts"],
      attachedFilePaths: ["main-debug.log"],
    },
    language: "zh",
    workflowMode: "plan",
  });
  const signals = extractTurnInputContextSignalsFromMessages([
    {
      role: "user",
      content: [
        { type: "image_url", image_url: { url: "data:image/png;base64,abc" } },
        { type: "text", text: block },
      ],
    },
  ]);

  assert.equal(signals.imageParts, 1);
  assert.deepEqual(signals.mentionedFilePaths, ["src/lib/replyOptions.ts"]);
  assert.deepEqual(signals.attachedFilePaths, ["main-debug.log"]);
  assert.equal(signals.subagentPreference, "unspecified");
  assert.equal(hasTurnProvidedContext(signals), true);
});

test("semantic metadata context lines include visual and file hints for local models", () => {
  const lines = buildSemanticMetadataContextLines({
    signals: {
      imageParts: 2,
      mentionedFilePaths: ["src/store/useAppStore.ts"],
      attachedFilePaths: ["main-debug.log"],
    },
    language: "zh",
  });

  assert.ok(lines.includes("Image parts: 2"));
  assert.ok(lines.includes("- @ src/store/useAppStore.ts"));
  assert.ok(lines.includes("- attachment main-debug.log"));
  assert.match(lines.join("\n"), /标题\/摘要必须体现用户真实任务/);
});

test("primary request extraction keeps original plan target for continue turns", () => {
  const block = [
    "[turn_intake]",
    "[user_request]",
    "继续",
    "[/user_request]",
    "[/turn_intake]",
    "",
    "上一轮计划请求：修复 MAIN 的计划审批按钮无响应问题",
    "现在必须产生实际规划进展。",
    "用户最新消息：继续",
  ].join("\n");

  assert.equal(
    extractPrimaryUserRequestText(block),
    "修复 MAIN 的计划审批按钮无响应问题\n继续",
  );
});

test("turn intake distinguishes preferred, allowed, and forbidden subagent delegation", () => {
  assert.equal(
    resolveSubagentDelegationPreference("可以开启多个subagent协同工作"),
    "preferred",
  );
  assert.equal(
    resolveSubagentDelegationPreference("可以使用一个 subagent 帮忙检查"),
    "allowed",
  );
  assert.equal(
    resolveSubagentDelegationPreference("这次不要使用子智能体"),
    "forbidden",
  );
  assert.equal(
    resolveSubagentDelegationPreference(
      "必须先连续调用 spawn_subagent 三次；主体不要重读子智能体租约路径。",
    ),
    "preferred",
  );
  assert.equal(
    resolveSubagentDelegationPreference(
      "可以开启多个子智能体并行分析，但子智能体不要修改文件。",
    ),
    "preferred",
  );
  assert.equal(
    resolveSubagentDelegationPreference(
      "Use several subagents, but no subagents may modify files.",
    ),
    "preferred",
  );
  assert.equal(
    resolveSubagentDelegationPreference(
      "Please spawn three subagents, but do not reread subagent leased paths.",
    ),
    "preferred",
  );
  assert.equal(
    resolveSubagentDelegationPreference(
      "必须先使用三个子智能体分析；但本轮不要使用子智能体。",
    ),
    "forbidden",
  );
  assert.equal(
    resolveSubagentDelegationPreference("修复启动白屏"),
    "unspecified",
  );
});

test("mentioning agents or their appearance does not ask MAIN to delegate", () => {
  for (const rawUserInput of [
    "增加多预设，但可以调整细节，类似很多agent的主体配色。",
    "做几种主题，可以参考很多 Agent 的配色。",
    "对比多个智能体和子智能体的区别，解释多Agent功能。",
    "这里可以调整多智能体界面的按钮位置。",
    "请使用多 Agent 的配色作为参考。",
    "不要使用子智能体的图标。",
    "Please use subagentStatus in the view.",
    "Compare multiple agents. Please use agentColors for the theme.",
    "Explain the difference between multiple agents and subagents.",
    "We can compare multi-agent interfaces and their colors.",
    "Update the subagentStatus label and multiAgency icon.",
  ]) {
    assert.equal(resolveSubagentDelegationPreference(rawUserInput), "unspecified", rawUserInput);
    assert.equal(resolveSubagentRequirement(rawUserInput), "optional", rawUserInput);
    for (const defaultPreference of ["preferred", "forbidden", "unspecified"]) {
      assert.equal(resolveEffectiveSubagentDelegationPreference({ rawUserInput, defaultPreference }), defaultPreference);
    }
  }
  for (const text of ["可以用多Agent检查这两个模块", "You may use a subagent to inspect the code.", "可以让子智能体复核"]) {
    assert.equal(resolveSubagentDelegationPreference(text), "allowed", text);
  }
  assert.equal(resolveSubagentDelegationPreference("类似很多agent的配色。可以使用多个子智能体并行检查。"), "preferred");
  assert.equal(resolveSubagentDelegationPreference("可以用两个子智能体复核"), "preferred");
  assert.equal(resolveSubagentRequirement("请使用两个子智能体检查实现。"), "required");
});

test("rendering an admitted intake never reinterprets the original request as delegation instructions", () => {
  const rawUserInput = "请使用子智能体检查这两个模块。";
  const block = buildTurnIntakeContextBlock({ rawUserInput, language: "zh", workflowMode: "edit",
    signals: { subagentPreference: "unspecified", subagentRequirement: "optional", imageParts: 1,
      mentionedFilePaths: ["src/theme.ts"], attachedFilePaths: ["sample.txt"] } });
  assert.equal(extractPrimaryUserRequestText(block), rawUserInput);
  assert.doesNotMatch(block, /subagentPreference:|subagentRequirement:|delegation:|required_paths|spawn_subagent/);
  const recovered = extractTurnInputContextSignalsFromMessages([{ role: "user", content: block }]);
  assert.deepEqual(recovered, { imageParts: 1, mentionedFilePaths: ["src/theme.ts"],
    attachedFilePaths: ["sample.txt"], subagentPreference: "unspecified", subagentRequirement: "optional" });
});

test("turn intake separates explicit subagent requirements from collaboration preference", () => {
  assert.equal(
    resolveSubagentRequirement("必须使用一个子智能体检查测试设计。"),
    "required",
  );
  assert.equal(
    resolveSubagentRequirement("请把测试策略调查交给只读子 Agent。"),
    "required",
  );
  assert.equal(
    resolveSubagentRequirement("请使用或启动子agent检查计划。"),
    "required",
  );
  assert.equal(
    resolveSubagentRequirement("可以开启多个 subagent 并行分析。"),
    "optional",
  );
  assert.equal(resolveEffectiveSubagentRequirement({
    rawUserInput: "检查这两个模块",
    defaultRequirement: "required",
  }), "required");
  assert.equal(resolveEffectiveSubagentRequirement({
    rawUserInput: "这次不要使用子智能体",
    defaultRequirement: "required",
  }), "optional");
  assert.equal(resolveEffectiveSubagentRequirement({
    rawUserInput: "这次不要使用子 Agent",
    defaultRequirement: "required",
  }), "optional");
});

test("child mutation restrictions do not disable delegation", () => {
  assert.equal(
    resolveSubagentDelegationPreference("可以开启多个子智能体，但禁止子智能体修改文件。"),
    "preferred",
  );
  assert.equal(
    resolveSubagentDelegationPreference("本轮禁止子智能体参与。"),
    "forbidden",
  );
});

test("preferred subagent collaboration serves the requested outcome without maximizing child count", () => {
  const block = buildTurnIntakeContextBlock({
    rawUserInput: "修复启动白屏，可以开启多个subagent协同工作",
    signals: {},
    language: "zh",
    workflowMode: "edit",
  });

  assert.match(block, /subagentPreference: preferred/);
  assert.match(block, /用户已开启协作.*能并行.*spawn_subagent.*未读文件/);
  assert.match(block, /用户要求的交付范围与深度/);
  assert.match(block, /简单或线性任务直接执行/);
  assert.doesNotMatch(block, /尽可能多|至少两个|本轮必须启动|可选子任务只读/);
  assert.match(block, /父线程继续推进独立工作.*依赖子任务结果时再等待.*汇合和验证/);
  assert.match(block, /独立目标和准确路径/);
  assert.match(block, /提供 implement 时.*实施契约.*已批准计划.*独立文件/);
});

test("child assignments match their files and leave external verification to the parent", () => {
  for (const scope of ["read_only", "execution", undefined]) {
    const prompt = language => buildSubagentDelegationGuidance({ preference: "preferred", language, scope });
    assert.match(prompt("en"), /one.*assigned files.*parent.*external documentation.*version/i);
    assert.match(prompt("zh"), /一个.*指定文件.*父线程.*外部文档.*版本/);
  }
});

test("an explicit delegation requirement stays distinct from a collaboration preference", () => {
  for (const language of ["zh", "en"]) {
    const preferred = buildSubagentDelegationGuidance({ preference: "preferred", language });
    const required = buildSubagentDelegationGuidance({ preference: "preferred", requirement: "required", language });
    assert.match(required, language === "zh" ? /明确要求.*委派/ : /explicitly requires.*delegation/i);
    assert.doesNotMatch(preferred, language === "zh" ? /明确要求.*委派/ : /explicitly requires.*delegation/i);
    assert.match(required, language === "zh" ? /交付范围与深度/ : /requested deliverable and depth/i);
    assert.match(required, language === "zh" ? /父线程已形成证据化方案/ : /evidence-backed solution/);
    assert.match(required, language === "zh" ? /每个精确且互不重叠的文件目标/ : /every exact non-overlapping file target/);
    assert.match(required, language === "zh" ? /不能只授权目录/ : /Do not grant a directory/);
    assert.match(required, language === "zh" ? /汇合时重新校验并提交/ : /revalidates staged changes at join/);
  }
});

test("session collaboration switch stays preferred unless user explicitly forbids delegation", () => {
  assert.equal(resolveEffectiveSubagentDelegationPreference({
    rawUserInput: "检查这两个模块",
    defaultPreference: "preferred",
  }), "preferred");
  assert.equal(resolveEffectiveSubagentDelegationPreference({
    rawUserInput: "这次不要使用子智能体",
    defaultPreference: "preferred",
  }), "forbidden");
  assert.equal(resolveEffectiveSubagentDelegationPreference({
    rawUserInput: "可以使用一个 subagent 帮忙检查",
    defaultPreference: "preferred",
  }), "preferred");
  assert.equal(resolveEffectiveSubagentDelegationPreference({
    rawUserInput: "找到这些问题的根本原因并修复，可以启动子智能体协作。",
    defaultPreference: "preferred",
  }), "preferred");
});

test("turn intake persists a session-supplied subagent preference for runtime recovery", () => {
  const block = buildTurnIntakeContextBlock({
    rawUserInput: "检查 src/main.js 的启动流程",
    signals: { subagentPreference: "preferred" },
    language: "zh",
    workflowMode: "edit",
  });
  const signals = extractTurnInputContextSignalsFromMessages([
    { role: "user", content: block },
  ]);

  assert.match(block, /subagentPreference: preferred/);
  assert.equal(signals.subagentPreference, "preferred");
});

test("turn intake round-trips explicit subagent requirement authority", () => {
  const block = buildTurnIntakeContextBlock({
    rawUserInput: "请使用一个子智能体独立检查测试策略。",
    signals: { subagentRequirement: "required" },
    language: "zh",
    workflowMode: "plan",
  });
  const signals = extractTurnInputContextSignalsFromMessages([
    { role: "user", content: block },
  ]);

  assert.match(block, /subagentRequirement: required/);
  assert.equal(signals.subagentRequirement, "required");
});

test("turn intake treats the user's multi-Agent imperative as required", () => {
  const userRequest = "过程中也使用多Agent功能看看MAIN的多Agent是否合理并运行正常";
  assert.equal(resolveSubagentRequirement(userRequest), "required");
  assert.equal(resolveEffectiveSubagentRequirement({
    rawUserInput: userRequest,
  }), "required");
  assert.equal(resolveSubagentDelegationPreference(userRequest), "preferred");
});

test("turn intake round-trips explicit diagnosis outcome authority", () => {
  const block = buildTurnIntakeContextBlock({
    rawUserInput: "Identifique la causa raíz y repare el flujo.",
    signals: { diagnosisRequirement: "required" },
    language: "en",
    workflowMode: "plan",
  });
  const signals = extractTurnInputContextSignalsFromMessages([
    { role: "user", content: block },
  ]);

  assert.match(block, /diagnosisRequirement: required/);
  assert.equal(signals.diagnosisRequirement, "required");
});
