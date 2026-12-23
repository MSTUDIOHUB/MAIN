import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const workspaceRoot = process.cwd();
const moduleCache = new Map();

function loadTranspiledModuleSync(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (moduleCache.has(normalizedPath)) return moduleCache.get(normalizedPath);
  const source = fsSync.readFileSync(normalizedPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: normalizedPath,
  }).outputText;
  const module = { exports: {} };
  moduleCache.set(normalizedPath, module.exports);
  const localRequire = createRequire(normalizedPath);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      for (const candidate of [
        basePath,
        `${basePath}.ts`,
        `${basePath}.tsx`,
        path.join(basePath, "index.ts"),
      ]) {
        if (!fsSync.existsSync(candidate)) continue;
        if (candidate.endsWith(".ts") || candidate.endsWith(".tsx")) {
          return loadTranspiledModuleSync(candidate);
        }
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", transpiled)(
    module.exports,
    module,
    runtimeRequire,
  );
  moduleCache.set(normalizedPath, module.exports);
  return module.exports;
}

const {
  detectDominantLanguage,
  resolveTurnResponseLanguage,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/workflowModels.ts"));

const {
  providerModeInstruction,
} = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/store/runtimeV2/executionProviderInstruction.ts"),
);

const {
  buildRuntimeV2ConcludePrompt,
} = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/store/runtimeV2/executionProviderRequestPolicy.ts"),
);

const {
  buildRuntimeV2FinalProjection,
  buildRuntimeV2MilestoneProjection,
} = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/runtime-v2/projection.ts"),
);

const {
  buildInterimCommentaryHistory,
  trimRepeatedInterimCommentary,
} = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/runtime-v2/interimCommentary.ts"),
);

const { normalizeProviderResponseV1 } = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/lib/runtime-v2/providerLane.ts"),
);

const {
  runtimeV2ClarificationMessage,
} = loadTranspiledModuleSync(
  path.join(workspaceRoot, "src/store/runtimeV2/clarificationHistory.ts"),
);

test("detectDominantLanguage handles mixed Chinese/English technical prompts without flipping to English", () => {
  const mixedChinesePrompts = [
    "修复 ChatArea.tsx 里的 bug",
    "检查 executionProviderRequest.ts 的 concludePrompt 和 languageRetry",
    "运行 npm run test:workflow-assets 看看结果",
    "分析下 codex app 和 deepseek harness app 的反馈格式",
    "帮我看下 src/components/ChatArea.tsx 中的 TurnChangesCard 与 assistant_update",
    "/plan 修复 runtime-v2-core.test.mjs 里的 buildRuntimeV2FinalProjection 逻辑",
  ];
  for (const prompt of mixedChinesePrompts) {
    assert.equal(
      detectDominantLanguage(prompt, "en"),
      "zh",
      `Expected Chinese for prompt: ${prompt}`,
    );
    assert.equal(
      resolveTurnResponseLanguage({
        text: prompt,
        policy: "follow_input_language",
        systemLanguage: "zh",
        fallbackLanguage: "en",
      }),
      "zh",
      `Expected resolved zh for prompt: ${prompt}`,
    );
  }

  assert.equal(
    detectDominantLanguage("Fix the language detection bug in ChatArea.tsx and verify tests", "zh"),
    "en",
  );
  assert.equal(
    resolveTurnResponseLanguage({
      text: "请用英文回复 ChatArea.tsx 的修改说明",
      policy: "follow_input_language",
      systemLanguage: "zh",
      fallbackLanguage: "zh",
    }),
    "en",
  );
});

test("conclusion guidance lets the user choose the deliverable and language", () => {
  const mode = providerModeInstruction({ payload: { mode: "conclude" } }, "", {
    hasReadFile: false, hasMutation: false, hasSpawnSubagent: false, hasWaitSubagents: false,
  });
  assert.match(mode, /checks actually performed/);
  assert.match(buildRuntimeV2ConcludePrompt("zh"), /工具已关闭.*用户要求的语言和格式/);
  assert.match(buildRuntimeV2ConcludePrompt("en"), /Tools are closed.*requested language and format/);
});

test("buildRuntimeV2FinalProjection omits mechanical boilerplate when finalMarkdown exists and localizes empty fallback", () => {
  const aggregate = {
    strategy: "execute",
    turn: { workspaceKey: "/tmp/ws", sessionKey: "/tmp/ws:1", turnId: "t1", clientSubmissionId: "c1" },
    phase: "finalizing",
    evidence: [{ id: "e1", kind: "source", target: "src/App.tsx", version: "v1" }],
    events: [],
    scheduledCommands: [],
    pendingToolCalls: [],
  };

  const finalText = "已完成语言检测修复，中文指令现在稳定输出中文结构化总结。";
  const withModelFinal = buildRuntimeV2FinalProjection(
    aggregate,
    "final-1",
    "success",
    "verified",
    finalText,
    "zh",
  );
  assert.equal(withModelFinal.markdown, finalText);
  assert.doesNotMatch(withModelFinal.markdown, /### 已完成/);
  assert.doesNotMatch(withModelFinal.markdown, /已保留 \d+ 条证据/);

  const emptyZhFallback = buildRuntimeV2FinalProjection(
    aggregate,
    "final-2",
    "partial",
    "validation_incomplete",
    "",
    "zh",
  );
  assert.match(emptyZhFallback.markdown, /### 已部分完成/);
  assert.doesNotMatch(emptyZhFallback.markdown, /已保留 \d+ 条证据/);

  const emptyEnFallback = buildRuntimeV2FinalProjection(
    aggregate,
    "final-3",
    "partial",
    "validation_incomplete",
    "",
    "en",
  );
  assert.match(emptyEnFallback.markdown, /### Partially completed/);
  assert.doesNotMatch(emptyEnFallback.markdown, /已保留/);
});

test("buildRuntimeV2MilestoneProjection preserves full stage commentary and Markdown", () => {
  const aggregate = {
    strategy: "execute",
    turn: { workspaceKey: "/tmp/ws", sessionKey: "/tmp/ws:1", turnId: "t1", clientSubmissionId: "c1" },
  };
  const commentary = [
    "已经确认第一个根因：`detectDominantLanguage` 在剥离技术标识符前会把 `ChatArea.tsx`、`executionProviderRequest.ts` 和 `assistantProgressPresentation.ts` 的大量英文字母计入自然语言权重，导致中文开发指令被误判为英文。",
    "同时确认收尾提示和澄清记录使用了纯英文消息前缀，导致长工具链结束时模型顺着末尾英文指令漂移到英文回复。",
  ].join("");
  assert.ok(commentary.length > 180 && commentary.length <= 420);

  const milestone = buildRuntimeV2MilestoneProjection(
    aggregate,
    {
      type: "provider.responded",
      idempotencyKey: "k1",
      result: {
        commentary,
        visibleText: commentary,
        toolCalls: [{ id: "tc1", name: "read_file", arguments: {} }],
      },
    },
    "m1",
  );
  assert.ok(milestone);
  assert.equal(milestone.markdown, commentary);

  const longCommentary = [
    "第一阶段已经完成：我们排查了 `workflowModels.ts` 中的中英混排检测逻辑，并确认文件名与驼峰符号会显著拉高拉丁字母占比，使中文任务被误判为英文输出。",
    "第二阶段也已定位到关键问题：`executionProviderRequest.ts` 在工具调用关闭后追加了一条纯英文收尾提示，使模型在收尾阶段发生语言漂移并丢失中文结构化总结要求。",
    "第三阶段将会完成界面改版：把 `TurnChangesCard` 收口到最终总结下方，在每条阶段说明保留主智能体标识，并补充完整的单元测试覆盖。",
    "第四阶段将会补充完整的自动化断言：覆盖中英混排检测、本地化尾部指令、语言纠偏单次重试以及最终总结与阶段说明的投影边界，避免后续回退。",
    "第五阶段还会继续校验全部桌面端交互与回归测试，确保中英文输出行为和所有现有自动化检查都保持稳定通过。",
    "第六阶段将在最终构建和全量测试通过后完成验收总结，明确列出所有修改文件、验证命令以及真实运行结果，确保每一步都可追溯。",
    "第七阶段会复查浅色和深色主题下的视觉层次与边框对比度，保证过程摘要条与底部变更文件收口条在不同主题下都清晰易读。",
    "```ts\nconst title = formatStatus(turn.status);\n```",
  ].join("\n\n");
  assert.ok(longCommentary.length > 420);
  const longMilestone = buildRuntimeV2MilestoneProjection(
    aggregate,
    {
      type: "provider.responded",
      idempotencyKey: "k3",
      result: {
        commentary: longCommentary,
        visibleText: longCommentary,
        toolCalls: [{ id: "tc3", name: "read_file", arguments: {} }],
      },
    },
    "m3",
  );
  assert.equal(longMilestone?.markdown, longCommentary);
});

test("buildRuntimeV2MilestoneProjection keeps runtime tool envelopes out of public feedback", () => {
  const aggregate = { turn: { turnId: "t1" } };
  const payload = JSON.stringify({ toolCalls: [{ name: "read_file", arguments: { path: "src/main.ts" } }] });

  for (const content of [
    `<runtime-v2-tools>${payload}</runtime-v2-tools>`,
    payload,
    `\`\`\`json\n${payload}\n\`\`\``,
    `<tool_call>${payload}</tool_call>`,
  ]) {
    const result = normalizeProviderResponseV1({ content });
    assert.equal(result.toolCalls.length, 1);
    assert.equal(buildRuntimeV2MilestoneProjection(aggregate, {
      type: "provider.responded",
      idempotencyKey: "action",
      result,
    }, "milestone"), null);
  }
});

test("Plan milestones recover the longer display copy when it extends normalized commentary", () => {
  const aggregate = { turn: { turnId: "t1" } };
  const commentary = `${"已读取现有实现，并确认状态投影的入口。\n\n".repeat(520)}最后一段反馈也应完整显示。`;
  const toolCalls = [{ id: "read", name: "read_file", arguments: { path: "src/main.ts" } }];
  const build = (visibleText) => buildRuntimeV2MilestoneProjection(aggregate, {
    type: "provider.responded",
    idempotencyKey: "action",
    result: normalizeProviderResponseV1({ visibleText, commentary, toolCalls }),
  }, "milestone");
  const normalized = normalizeProviderResponseV1({ commentary, toolCalls }).commentary.trim();

  assert.ok(commentary.length > normalized.length);
  assert.equal(build(commentary)?.markdown, commentary);
  assert.equal(build(`${commentary}<runtime-v2-tools>{}</runtime-v2-tools>`)?.markdown, normalized);
  assert.equal(build(`内部记录与展示内容不同。\n\n${commentary}`)?.markdown, normalized);

  const publicText = "正在读取 **入口文件**。";
  const unfilteredText = `<analysis>内部推理</analysis>\n\n${publicText}`;
  assert.equal(buildRuntimeV2MilestoneProjection(aggregate, {
    type: "provider.responded",
    idempotencyKey: "action-without-commentary",
    result: normalizeProviderResponseV1({ visibleText: unfilteredText, toolCalls }),
  }, "milestone")?.markdown, publicText);
});

test("Plan commentary keeps changed words and verified sites without replaying the 13:04 opening", () => {
  const run = { sessionKey: "/tmp/ws:1", sessionEpoch: "e1", turnId: "t1", runId: "r1", parentRunId: null, attemptId: "a1" };
  const aggregate = { turn: { turnId: run.turnId }, events: [] };
  const first = "我来评估这个整改方案的可执行性。方案本身对问题的诊断是合理的，但作为可执行的整改计划，它缺少几个关键事实，我需要先验证再提交。\n让我先确认几个关键事实：项目是否有 Unity 版本信息、是否已安装 unity-pipeline skill、以及方案中提到的阻塞加载代码的实际位置。";
  const second = first.replace("验证再提交", "确认再提交");
  const changedSentence = "方案本身对问题的诊断是合理的，但作为可执行的整改计划，它缺少几个关键事实，我需要先确认再提交。";
  const finding = "已确认三处阻塞加载位于 `DataConfigManager.cs:39`、`AddressableLoader.cs:73`、`SceneManager.cs:127`。";

  const settle = (idempotencyKey, commentary, owner = run) => {
    const event = { type: "provider.responded", run: owner, idempotencyKey, result: {
      commentary, visibleText: commentary, toolCalls: [{ id: `tool-${idempotencyKey}`, name: "read_file", arguments: {} }],
    } };
    aggregate.events.push(event);
    const projection = buildRuntimeV2MilestoneProjection(aggregate, event, `p-${idempotencyKey}`);
    if (projection) aggregate.events.push({ type: "projection.published", run: owner, audience: "chat_milestone", projection });
    assert.equal(event.result.visibleText, commentary);
    return projection?.markdown;
  };

  assert.equal(settle("initial", first), first);
  assert.equal(settle("reworded", second), changedSentence);
  assert.equal(settle("exact", second.replace("\n", "\n\n")), undefined);
  assert.equal(settle("with-evidence", `${second}\n${finding}`), finding);
  assert.equal(settle("changed-location", `${second}\n${finding.replace(":39", ":40")}`), finding.replace(":39", ":40"));
  assert.equal(settle("changed-decision", first.replace("它缺少", "它不缺少")), changedSentence.replace("确认再提交", "验证再提交").replace("它缺少", "它不缺少"));
  assert.equal(settle("new-attempt", first, { ...run, attemptId: "a2" }), first);
});

test("runtimeV2ClarificationMessage avoids injecting English prose prefix", () => {
  const message = runtimeV2ClarificationMessage({
    type: "run.decision_recorded",
    answer: { answers: { language: "zh" } },
  });
  assert.ok(message);
  assert.doesNotMatch(message.content, /Confirmed information/);
  assert.match(message.content, /^\[confirmed_user_answers\]/);
});

test("interim commentary deduplication suppresses formatting variants, embedded repeats, and anchor-free paraphrases while preserving new facts", () => {
  const run = { sessionKey: "/tmp/ws:1", sessionEpoch: "e1", turnId: "t1", runId: "r1", parentRunId: null, attemptId: "a1" };
  const makeHistory = (messages, commandKey = "next") => {
    const events = messages.map((markdown, idx) => ({
      type: "projection.published",
      run,
      audience: "chat_milestone",
      projection: { dedupeKey: `${run.turnId}:provider-commentary:prev-${idx}`, markdown },
    }));
    return buildInterimCommentaryHistory(events, run, commandKey);
  };

  // Formatting & punctuation-only repeat.
  const fmtHistory = makeHistory(["已完成 Rust 侧命令封装，接下来切换到前端状态与界面接入。"]);
  assert.equal(trimRepeatedInterimCommentary("- **已完成 Rust 侧命令封装**，接下来切换到前端状态与界面接入：", fmtHistory), "");

  // Trailing unterminated clause ending in `：` stripped when repeated with `。`.
  const colonHistory = makeHistory(["隔离测试的模块路径写错了（源码在 `workers/asr-worker/` 子目录下），修正后重试："]);
  assert.equal(
    trimRepeatedInterimCommentary(
      "隔离测试的模块路径写错了（源码在 `workers/asr-worker/` 子目录下），修正后重试。已改用新入口执行。",
      colonHistory,
    ),
    "已改用新入口执行。",
  );

  // Embedded repeated sentence stripped while keeping surrounding new sentences.
  const embeddedHistory = makeHistory(["已确认配置入口位于 `src/config.ts`。"]);
  assert.equal(
    trimRepeatedInterimCommentary(
      "开始检查序列化逻辑。已确认配置入口位于 `src/config.ts`。准备补充回归测试。",
      embeddedHistory,
    ),
    "开始检查序列化逻辑。\n\n准备补充回归测试。",
  );

  // Streaming partial-prefix suppression ignores formatting/punctuation variance.
  assert.equal(trimRepeatedInterimCommentary("**已完成 Rust 侧命令", fmtHistory, true), "");

  // Anchor-free paraphrases (ZH isolated-test path repeat + EN paraphrase) are suppressed.
  const zhHistory = makeHistory([
    "隔离测试失败原因是源码按工作区相对路径复制，测试脚本在临时目录根而 `main.py` 在 `workers/asr-worker/` 子目录下。修正命令路径后重试：",
  ]);
  assert.equal(
    trimRepeatedInterimCommentary(
      "隔离测试失败原因是临时目录中文件按工作区相对路径复制（`workers/asr-worker/main.py`），而命令从临时目录根执行却引用了 `main.py`。修正路径后重试：",
      zhHistory,
    ),
    "",
  );
  // New technical anchors (`files` / `sources`) survive!
  const withNewAnchors = "隔离测试失败原因：我误用了 `files`（占位内容）而非 `sources`（复制真实工作区文件），且命令路径未对应 `workers/asr-worker/` 子目录。改用 `sources` 并修正路径重跑。";
  assert.equal(trimRepeatedInterimCommentary(withNewAnchors, zhHistory), withNewAnchors);

  const enHistory = makeHistory([
    "Completed wiring the Rust ASR commands, next connecting the frontend store and UI components.",
  ]);
  assert.equal(
    trimRepeatedInterimCommentary(
      "Finished wiring the Rust ASR commands; next I will connect the frontend store and UI components.",
      enHistory,
    ),
    "",
  );

  // Distinct milestones on the same file, changed line numbers, and negation flips survive.
  const milestoneHistory = makeHistory(["已完成 `workers/asr-worker/main.py` 的类型检查与代码审查，接下来运行单元测试验证。"]);
  const nextMilestone = "已完成 `workers/asr-worker/main.py` 的单元测试验证，接下来运行端到端回归检查。";
  assert.equal(trimRepeatedInterimCommentary(nextMilestone, milestoneHistory), nextMilestone);

  const lineHistory = makeHistory(["已确认阻塞调用位于 `src/app.ts:39`。"]);
  assert.equal(trimRepeatedInterimCommentary("已确认阻塞调用位于 `src/app.ts:40`。", lineHistory), "已确认阻塞调用位于 `src/app.ts:40`。");

  const negHistory = makeHistory(["当前实现缺少必要的重试处理逻辑，正在补充。"]);
  assert.equal(trimRepeatedInterimCommentary("当前实现不缺少必要的重试处理逻辑，正在补充。", negHistory), "当前实现不缺少必要的重试处理逻辑，正在补充。");
});
