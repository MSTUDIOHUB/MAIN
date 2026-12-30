import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

import ts from "typescript";

const require = createRequire(import.meta.url);
const workspaceRoot = process.cwd();
const transpiledModuleCache = new Map();

function loadTranspiledModuleSync(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (transpiledModuleCache.has(normalizedPath)) {
    return transpiledModuleCache.get(normalizedPath);
  }

  const source = fsSync.readFileSync(normalizedPath, "utf8");
  const localRequire = createRequire(normalizedPath);
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: normalizedPath,
  }).outputText;

  const module = { exports: {} };
  transpiledModuleCache.set(normalizedPath, module.exports);

  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      const candidates = [
        basePath,
        `${basePath}.ts`,
        `${basePath}.tsx`,
        path.join(basePath, "index.ts"),
      ];

      for (const candidate of candidates) {
        if (!fsSync.existsSync(candidate)) continue;
        if (candidate.endsWith(".ts") || candidate.endsWith(".tsx")) {
          return loadTranspiledModuleSync(candidate);
        }
      }
    }

    return localRequire(specifier);
  };

  const factory = new Function("exports", "module", "require", transpiled);
  factory(module.exports, module, runtimeRequire);
  transpiledModuleCache.set(normalizedPath, module.exports);
  return module.exports;
}

const {
  normalizeMarkdownForDisplay,
  normalizeUserMarkdownForDisplay,
  markdownTableToTsv,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/markdownDisplay.ts"));

const {
  hasQuoteJumpMarker,
  rehypeQuoteJumpAnchors,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/chat/rehypeQuoteJump.ts"));

const {
  classifyChatError,
  getChatFeedbackStatusCopy,
  normalizeChatFeedbackStatus,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/chatFeedback.ts"));

const {
  sanitizeAIOutput,
  sanitizeAssistantDisplayContent,
  sanitizeVisibleAssistantText,
  stripReasoningBlocks,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/sanitize.ts"));

const {
  resolveStreamingAssistantDisplay,
  shouldProjectStreamingAssistantToCapsule,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/streamDisplayPolicy.ts"));

const {
  shouldGroupPlanExecutionTools,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/chat/chatToolSummary.ts"));

const {
  getDisplayAgentContent,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/chat/chatContentPreview.ts"));

const {
  hasGeneratedPlanContent,
  isPlanCandidateBlock,
  isPlanGenerationFailureBlock,
  resolvePlanArtifactOwnerTurnId,
  selectLatestPlanCandidatePreview,
  shouldSuppressSupersededPlanCandidate,
  shouldSuppressAgentToolEcho,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/chat/chatBlockVisibility.ts"));

test("canonical plan artifact suppresses the superseded raw proposal in ChatArea", () => {
  const candidate = {
    id: 7,
    type: "agent",
    content: [
      "<proposed_plan>",
      "# 完整修复计划",
      "## Change",
      "- 修改 src/main.js 的文件打开事件，并修复新建文档标题状态。",
      "## Verification",
      "- 运行构建与文件打开回归测试。",
      "</proposed_plan>",
    ].join("\n"),
    turnPhase: { id: "scope" },
  };
  assert.equal(shouldSuppressSupersededPlanCandidate({
    block: candidate,
    hasReviewableArtifact: true,
    ownsReviewableArtifact: true,
  }), true);
  assert.equal(shouldSuppressSupersededPlanCandidate({
    block: candidate,
    hasReviewableArtifact: false,
    ownsReviewableArtifact: true,
  }), false);
  assert.equal(shouldSuppressSupersededPlanCandidate({
    block: { ...candidate, turnPhase: { id: "review_ready" } },
    hasReviewableArtifact: true,
    ownsReviewableArtifact: true,
  }), false);
});

test("explicit assistant milestones are not hidden as superseded plan drafts", () => {
  const milestone = {
    id: 8,
    type: "agent",
    visibility: "assistant_update",
    content: [
      "### 实施计划已准备好",
      "",
      "**根本原因**：在 `src/main.js` 的 `createTab` 函数中，当创建新标签页时，代码不仅更新标签标题，还调用 `toolbar.setCurrentFile()` 更新工具栏路径。对于未保存文件，`file.path` 为空，但 `file.title` 仍是临时文档名，因此旧的计划草稿识别器也会把这段正式说明识别成计划候选。",
      "",
      "- S1 · 修复 createTab 中工具栏文件路径更新逻辑",
      "- S2 · 修复 openFiles 后错误触发保存窗口的问题",
      "",
      "已绑定 8 条可信证据和 1 项验证；批准前不会修改项目。",
    ].join("\n"),
  };

  assert.equal(isPlanCandidateBlock(milestone), true);
  assert.equal(shouldSuppressSupersededPlanCandidate({
    block: milestone,
    hasReviewableArtifact: true,
    ownsReviewableArtifact: true,
  }), false);
  assert.equal(shouldSuppressSupersededPlanCandidate({
    block: { ...milestone, visibility: undefined },
    hasReviewableArtifact: true,
    ownsReviewableArtifact: true,
  }), true);
});

const {
  buildReadContextEntries,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/chat/chatRenderItems.ts"));

const {
  buildToolExecutionSummary,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/chat/chatToolSummary.ts"));

test("markdown display strips unsafe html and normalizes math and alerts", () => {
  const normalized = normalizeMarkdownForDisplay([
    "第一行",
    "第二行",
    "<script>alert(1)</script>",
    "<iframe src=\"https://example.com\"></iframe>",
    "$$",
    "E = mc^2",
    "$$",
    "内联公式 \\(x^2 + y^2\\)。",
    "> [!WARNING]",
    "> 注意风险",
  ].join("\n"));

  assert.doesNotMatch(normalized, /script|iframe/i);
  assert.match(normalized, /第一行第二行/);
  assert.match(normalized, /```math\nE = mc\^2\n```/);
  assert.match(normalized, /`math:x\^2 \+ y\^2`/);
  assert.match(normalized, /> \*\*WARNING\*\*/);
});

test("markdown math transform does not touch fenced code", () => {
  const normalized = normalizeMarkdownForDisplay([
    "```html",
    "<script>demo()</script>",
    "```",
    "```ts",
    "const price = \"$5\";",
    "const formula = \"\\(x^2\\)\";",
    "```",
  ].join("\n"));

  assert.match(normalized, /<script>demo\(\)<\/script>/);
  assert.match(normalized, /const price = "\$5";/);
  assert.match(normalized, /const formula = "\\\(x\^2\\\)";/);
  assert.doesNotMatch(normalized, /math:/);
});

test("markdown table copies as tsv without separator rows", () => {
  const tsv = markdownTableToTsv([
    "| 文件 | 状态 |",
    "| --- | --- |",
    "| src/App.tsx | 已读 |",
    "| a\\|b | done |",
  ].join("\n"));

  assert.equal(tsv, "文件\t状态\nsrc/App.tsx\t已读\na|b\tdone");
});

test("markdown display preserves regular GFM tables for PlanPanel rendering", () => {
  const normalized = normalizeMarkdownForDisplay([
    "## 验证矩阵",
    "",
    "| 模式 | 期望 |",
    "| --- | --- |",
    "| dark | 表格文字可见 |",
    "| light | 表格边框可见 |",
  ].join("\n"));

  assert.match(normalized, /\| 模式 \| 期望 \|/);
  assert.match(normalized, /\| dark \| 表格文字可见 \|/);
  assert.doesNotMatch(normalized, /- \| 模式/);
});

test("markdown display repairs bullet-prefixed GFM tables", () => {
  const normalized = normalizeMarkdownForDisplay([
    "## 关键改动",
    "- | 取舍点 | 选择 | 理由 |",
    "- |--------|------|------|",
    "- | 深色模式方案 | 使用 CSS 变量 + 主题切换 | 可维护性好 |",
    "- 普通列表项保留为列表。",
  ].join("\n"));

  assert.match(normalized, /\n\| 取舍点 \| 选择 \| 理由 \|/);
  assert.match(normalized, /\n\|--------\|------\|------\|/);
  assert.doesNotMatch(normalized, /- \| 取舍点/);
  assert.match(normalized, /- 普通列表项保留为列表。/);
});

test("chat content preview returns bounded agent text with truncation metadata", () => {
  const preview = getDisplayAgentContent("abcdef", false, 3);

  assert.equal(preview.content, "abc");
  assert.equal(preview.truncated, true);
  assert.equal(preview.hiddenChars, 3);
  assert.deepEqual(getDisplayAgentContent("abcdef", true, 3), {
    content: "abcdef",
    truncated: false,
    hiddenChars: 0,
  });
});

test("chat visibility suppresses thin agent echoes of nearby tool output", () => {
  const blocks = [
    {
      type: "tool",
      toolName: "read_file",
      toolStatus: "executed",
      target: "src/components/ChatArea.tsx",
      observationSummary: "Read complete src/components/ChatArea.tsx for context.",
    },
    {
      type: "agent",
      content: "Read complete src/components/ChatArea.tsx for context.",
    },
  ];

  assert.equal(shouldSuppressAgentToolEcho(blocks, 1), true);
});

test("chat visibility keeps a substantive stage summary that adds meaning to tool output", () => {
  const blocks = [
    {
      type: "tool",
      toolName: "execute_command",
      toolStatus: "executed",
      target: "npm test",
      observationSummary: "TypeError: canvasSize is missing from SnakeData.",
    },
    {
      type: "agent",
      content: [
        "阶段性结论：TypeError: canvasSize is missing from SnakeData.",
        "根因是数据模型没有声明控制器依赖的 canvasSize 字段，而不是测试环境失效。",
        "修复方案是补齐模型字段后重新运行编译验证，并保留失败输出作为证据。",
      ].join("\n\n"),
    },
  ];

  assert.equal(shouldSuppressAgentToolEcho(blocks, 1), false);
});

test("plan presentation selects the latest draft without promoting it to a reviewable artifact", () => {
  const first = "<proposed_plan>\n# First draft\n\n## Change\n\n- Edit component A using the confirmed source contract.\n\n## Verification\n\n- Run focused test A and record its result.\n</proposed_plan>";
  const latest = "<proposed_plan>\n# Latest draft\n\n## Change\n\n- Edit component B using the confirmed source contract.\n\n## Verification\n\n- Run focused test B and record its result.\n</proposed_plan>";
  const blocks = [
    { type: "agent", content: first },
    { type: "agent", content: latest },
  ];

  assert.match(selectLatestPlanCandidatePreview(blocks), /Latest draft/);
  assert.doesNotMatch(selectLatestPlanCandidatePreview(blocks), /First draft/);
  assert.equal(hasGeneratedPlanContent(blocks), false);
  assert.equal(hasGeneratedPlanContent([{ ...blocks[1], archivedProposal: true }]), false);
});

test("plan candidate preview recovers only the latest marked failed attempt from old snapshots", () => {
  const legacyCandidate = [
    "[PROPOSAL START]",
    "# Proposed Plan",
    "",
    "## Change",
    "",
    "- Fix the latest confirmed contract mismatch.",
    "",
    "## Verification",
    "",
    "- Run the focused regression test and record the result.",
    "[PROPOSAL END]",
  ].join("\n");
  const overwritten = {
    type: "agent",
    content: "Plan generation paused.",
    failedAttempts: [
      { content: "An older unmarked diagnostic note." },
      { content: legacyCandidate },
    ],
  };

  assert.match(selectLatestPlanCandidatePreview([overwritten]), /latest confirmed contract mismatch/);
  assert.equal(selectLatestPlanCandidatePreview([{
    ...overwritten,
    failedAttempts: [{ content: "Unmarked structured failure\n\n## Detail\n- A\n- B\n- C" }],
  }]), "");
});

test("a later reviewable artifact belongs only to its current Plan turn", () => {
  const historicalRejectedTurnId = "turn-plan-rejected";
  const laterPlanTurnId = "turn-plan-ready";
  const ownerTurnId = resolvePlanArtifactOwnerTurnId({
    hasReviewableArtifact: true,
    reviewReadyTurnId: laterPlanTurnId,
  });

  assert.equal(ownerTurnId, laterPlanTurnId);
  assert.notEqual(ownerTurnId, historicalRejectedTurnId);
  assert.equal(resolvePlanArtifactOwnerTurnId({
    hasReviewableArtifact: false,
    reviewReadyTurnId: laterPlanTurnId,
  }), null);
  assert.equal(resolvePlanArtifactOwnerTurnId({
    hasReviewableArtifact: true,
  }), null);
});

test("only materialized or review-ready plan evidence counts as generated", () => {
  assert.equal(hasGeneratedPlanContent([{
    type: "tool",
    toolName: "read_file",
    target: ".MAIN/plans/plan.md",
    toolStatus: "executed",
  }]), false);
  assert.equal(hasGeneratedPlanContent([{
    type: "tool",
    toolName: "write_file",
    target: ".MAIN/plans/plan.md",
    toolStatus: "executed",
  }]), false);
  assert.equal(hasGeneratedPlanContent([{
    type: "progress",
    turnPhase: { domain: "plan_runtime", id: "plan_review_ready" },
  }]), true);
});

test("planning quality-gate failures are distinct from execution checkpoints", () => {
  assert.equal(isPlanGenerationFailureBlock({
    type: "system",
    variant: "plan_quality_gate",
    planExecutionProgress: { recoveryReason: "plan_generation_failed" },
  }), true);
  assert.equal(isPlanGenerationFailureBlock({
    type: "system",
    variant: "execution_checkpoint",
    planExecutionProgress: { recoveryReason: "plan_generation_failed" },
  }), true);
  assert.equal(isPlanGenerationFailureBlock({
    type: "system",
    variant: "execution_checkpoint",
    planExecutionProgress: { recoveryReason: "validation_failed" },
  }), false);
});

test("chat render helpers dedupe read context entries and track cached reads", () => {
  const entries = buildReadContextEntries([
    {
      type: "tool",
      toolName: "read_file",
      target: "src/App.tsx",
      observationSummary: "Opened app file",
    },
    {
      type: "tool",
      toolName: "read_file",
      target: "src/App.tsx",
      observationSummary: "FILE_UNCHANGED_STUB",
    },
  ], "en");

  assert.equal(entries.length, 1);
  assert.equal(entries[0].count, 2);
  assert.equal(entries[0].cachedCount, 1);
  assert.equal(entries[0].label, "Read file");
});

test("chat tool summary keeps read edit and failure counts", () => {
  const summary = buildToolExecutionSummary([
    { type: "tool", toolName: "read_file", toolStatus: "executed" },
    { type: "tool", toolName: "write_file", toolStatus: "running" },
    { type: "tool", toolName: "grep_search", toolStatus: "failed" },
  ], "zh");

  assert.match(summary, /读取\/搜索 1 次资料/);
  assert.match(summary, /修改 1 次文件/);
  assert.match(summary, /1 次请求失败/);
});

test("sanitize output removes raw protocols and complete reasoning blocks", () => {
  const raw = [
    "可见正文",
    "<thinking>不要展示这段原始思考</thinking>",
    "<tool_call>{\"name\":\"read_file\",\"arguments\":{\"path\":\"secret\"}}</tool_call>",
    "<tool_use><tool>read_file</tool><parameter name=\"path\">src/App.tsx</parameter></tool_use>",
    "<|endoftext|>",
  ].join("\n");

  const cleaned = sanitizeAIOutput(raw);
  assert.match(cleaned, /可见正文/);
  assert.doesNotMatch(cleaned, /thinking|原始思考|tool_call|tool_use|read_file|secret|endoftext/i);
  assert.equal(stripReasoningBlocks("<thought>hidden</thought>visible"), "visible");
  assert.equal(sanitizeAIOutput("可见\n<thinking>仍在流式思考"), "可见");
});

test("Gemma4 proposal markers and user options are protocol, not chat text", () => {
  const raw = [
    "[PROPOSAL START]",
    "# 修复计划",
    "",
    "| 问题 | 修复 |",
    "| --- | --- |",
    "| 数据不显示 | 增加 CSV 字段映射 |",
    "",
    "<user_options>",
    "<option action=\"approve_operation_once\" value=\"批准执行\">批准执行</option>",
    "</user_options>",
    "<tool_use>",
    "<tool>read_file</tool>",
    "<parameter name=\"path\">src/App.tsx</parameter>",
    "</tool_use>",
    "[PROPOSAL END]",
  ].join("\n");

  const display = sanitizeAssistantDisplayContent(raw);
  const visible = sanitizeVisibleAssistantText(raw);
  for (const cleaned of [display, visible]) {
    assert.match(cleaned, /# 修复计划/);
    assert.match(cleaned, /\| 问题 \| 修复 \|/);
    assert.doesNotMatch(cleaned, /PROPOSAL|user_options|<option|tool_use|<tool>|read_file|src\/App\.tsx/i);
  }
});

test("streaming display policy holds every preapproval Plan candidate outside Capsule", () => {
  const odd = resolveStreamingAssistantDisplay({
    text: "कल",
    language: "zh",
    workflowMode: "plan",
    runIntent: "plan",
  });
  assert.equal(odd.action, "buffer");
  assert.equal(odd.text, "");

  const protocol = resolveStreamingAssistantDisplay({
    text: "<user_options>\n<option>批准</option>",
    language: "zh",
    workflowMode: "plan",
    runIntent: "plan",
  });
  assert.equal(protocol.action, "buffer");
  assert.equal(protocol.text, "");

  const plan = resolveStreamingAssistantDisplay({
    text: "[PROPOSAL START]\n# 修复计划\n\n- 修复 CSV 字段映射。",
    language: "zh",
    workflowMode: "plan",
    runIntent: "plan",
  });
  assert.equal(plan.action, "buffer");
  assert.equal(plan.text, "");
  assert.match(plan.bufferText, /# 修复计划/);
  assert.equal(plan.reason, "plan_candidate_pending_quality_gate");
  assert.equal(shouldProjectStreamingAssistantToCapsule({
    workflowMode: "plan",
    runIntent: "plan",
  }), false);
  assert.equal(shouldProjectStreamingAssistantToCapsule({
    workflowMode: "edit",
    runIntent: "execute",
  }), true);
  assert.equal(shouldProjectStreamingAssistantToCapsule({
    workflowMode: "edit",
    runIntent: "studio_workflow",
  }), false);

  const continuation = resolveStreamingAssistantDisplay({
    text: " world",
    language: "en",
    workflowMode: "chat",
    runIntent: "chat",
    hasVisibleAgentBlock: true,
  });
  assert.equal(continuation.action, "show");
  assert.equal(continuation.text, " world");
});

test("tool grouping treats engine work like ordinary MAIN execution", () => {
  const input = {
    isPlanTurn: false,
    isPlanApproved: false,
    planStage: "idle",
    turnStatus: "executing",
    isPlanExecutionVisible: false,
  };
  assert.equal(shouldGroupPlanExecutionTools({ ...input, turnIntent: "execute" }).enabled, true);
  assert.equal(shouldGroupPlanExecutionTools({ ...input, turnIntent: "studio_workflow" }).enabled, false);
});

test("visual observation metadata never appears in streaming or final assistant text", () => {
  const marker = '<!--MAIN_VISUAL_OBSERVATION {"turnId":"turn-1","imageCount":1,"summary":"A compact toolbar is visible."}-->';
  for (const cleaned of [
    sanitizeAIOutput(`${marker}\nVisible conclusion.`),
    sanitizeAssistantDisplayContent(`${marker}\nVisible conclusion.`),
    sanitizeVisibleAssistantText(`${marker}\nVisible conclusion.`),
  ]) {
    assert.equal(cleaned, "Visible conclusion.");
  }

  const complete = resolveStreamingAssistantDisplay({
    text: `${marker}\nVisible conclusion.`,
    language: "en",
    workflowMode: "chat",
    runIntent: "chat",
    hasVisibleAgentBlock: true,
  });
  assert.equal(complete.action, "show");
  assert.equal(complete.text, "Visible conclusion.");

  const partial = resolveStreamingAssistantDisplay({
    text: '<!--MAIN_VISUAL_OBSERVATION {"turnId":"turn-1"',
    language: "en",
    workflowMode: "chat",
    runIntent: "chat",
    hasVisibleAgentBlock: true,
  });
  assert.equal(partial.action, "buffer");
  assert.equal(partial.text, "");
  assert.equal(
    sanitizeAssistantDisplayContent(
      'Visible preface.\n<!-- MAIN_VISUAL_OBSERVATION {"turnId":"turn-1"',
    ),
    "Visible preface.",
  );
});

test("streaming display policy buffers Plan markdown tables until materialization", () => {
  const decision = resolveStreamingAssistantDisplay({
    text: "| 文件 | 状态 |\n| --- | --- |\n| src/App.tsx | 已读 |",
    language: "zh",
    workflowMode: "plan",
    runIntent: "plan",
  });

  assert.equal(decision.action, "buffer");
  assert.equal(decision.text, "");
  assert.match(decision.bufferText, /\| 文件 \| 状态 \|/);
});

test("chat feedback normalizes statuses and classifies common errors", () => {
  assert.equal(normalizeChatFeedbackStatus("pending"), "pending_approval");
  assert.equal(getChatFeedbackStatusCopy("pending_approval", "zh").label, "待批准");

  const auth = classifyChatError("HTTP 401 invalid_api_key", {
    language: "zh",
    activeProfile: "cloud",
  });
  assert.equal(auth.category, "auth");
  assert.equal(auth.settingsTab, "cloud");
  assert.match(auth.title, /认证/);

  const context = classifyChatError("maximum context length exceeded", { language: "zh" });
  assert.equal(context.category, "context_length");
  assert.equal(context.settingsTab, "local");

  const mcp = classifyChatError("MCP server did not respond", { language: "en" });
  assert.equal(mcp.category, "mcp");
  assert.equal(mcp.settingsTab, "mcp");
});

test("markdown display preserves ordered list newlines after CJK lines while joining plain prose soft breaks", () => {
  const normalized = normalizeMarkdownForDisplay([
    "第一行",
    "第二行",
    "",
    "1. **编译验证**：确保代码通过 Unity 编译（无缺失类型引用）",
    "2. **对象池测试**：验证流程正常工作",
    "3. **计时器测试**：验证行为无泄漏",
    "4. **代码审查**：确认所有 P0/P1 问题已修复",
  ].join("\n"));

  assert.match(normalized, /第一行第二行/);
  assert.match(normalized, /2\. \*\*对象池测试\*\*：验证流程正常工作\n3\. \*\*计时器测试\*\*：验证行为无泄漏\n4\. \*\*代码审查\*\*：确认所有/);
});

test("user markdown display preserves line breaks, dollar variables, literal HTML, tables and alerts", () => {
  const input = [
    "/可视化 绘制界面\r\n引用画布\r\n画面构成\r",
    "保留 $HOME、$unity-pipeline、$a - $b 和 \\(x + 1\\)",
    "保留 <button> 与 <script>alert(1)</script> 字面量",
    "",
    "- | 区域 | 内容 |",
    "- | --- | --- |",
    "- | 顶部 | 标题 |",
    "",
    "> [!WARNING]",
    "> 注意检查",
    "",
    "```text",
    "short line",
    "```",
    "",
    "```md",
    "> [!TIP]",
    "```",
  ].join("\n");

  const normalized = normalizeUserMarkdownForDisplay(input);

  assert.equal(normalizeUserMarkdownForDisplay(""), "");
  assert.match(normalized, /^\/可视化 绘制界面\n引用画布\n画面构成\n/m);
  assert.match(normalized, /保留 \$HOME、\$unity-pipeline、\$a - \$b 和 \\\(x \+ 1\\\)/);
  assert.match(normalized, /<button> 与 <script>alert\(1\)<\/script>/);
  assert.match(normalized, /\n\| 区域 \| 内容 \|\n\| --- \| --- \|\n\| 顶部 \| 标题 \|/);
  assert.match(normalized, /> \*\*WARNING\*\*\n> 注意检查/);
  assert.match(normalized, /```text\nshort line\n```/);
  assert.match(normalized, /```md\n> \[!TIP\]\n```/);
});

test("rehypeQuoteJumpAnchors turns jumpable quote lines into anchors without touching code or unjumpable tags", async () => {
  const { unified } = await import("unified");
  const { default: remarkParse } = await import("remark-parse");
  const { default: remarkGfm } = await import("remark-gfm");
  const { default: remarkRehype } = await import("remark-rehype");

  const compile = (markdown, allowedTags) => {
    const processor = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .use(remarkRehype)
      .use(rehypeQuoteJumpAnchors((tag) => allowedTags.has(tag)));
    return processor.runSync(processor.parse(markdown));
  };

  assert.equal(hasQuoteJumpMarker("请继续\n\n> 引用 · #1234567890\n> 钢"), true);
  assert.equal(hasQuoteJumpMarker("> Quote · #abcdef0123"), true);
  assert.equal(hasQuoteJumpMarker("> 引用 · #12345"), false);

  const allowed = new Set(["1234567890", "abcdef0123"]);

  const singlePara = compile("请继续\n\n> 引用 · #1234567890\n> 钢", allowed);
  const bq1 = singlePara.children.find((n) => n.type === "element" && n.tagName === "blockquote");
  const p1 = bq1.children.find((n) => n.type === "element" && n.tagName === "p");
  assert.equal(p1.children[0].tagName, "a");
  assert.equal(p1.children[0].properties["data-quote-jump-tag"], "1234567890");
  assert.equal(p1.children[1].value, "钢");

  const multiBlock = compile("> Quote · #abcdef0123\n>\n> ## 小节\n> | A | B |\n> | - | - |\n> | 1 | 2 |", allowed);
  const bq2 = multiBlock.children.find((n) => n.type === "element" && n.tagName === "blockquote");
  const firstEl = bq2.children.find((n) => n.type === "element");
  assert.equal(firstEl.tagName, "a");
  assert.equal(firstEl.properties["data-quote-jump-tag"], "abcdef0123");
  assert.ok(bq2.children.some((n) => n.type === "element" && n.tagName === "h2"));
  assert.ok(bq2.children.some((n) => n.type === "element" && n.tagName === "table"));

  const inlineAfter = compile("> 引用 · #1234567890\n> **加粗**和 `code`", allowed);
  const bq3 = inlineAfter.children.find((n) => n.type === "element" && n.tagName === "blockquote");
  const p3 = bq3.children.find((n) => n.type === "element" && n.tagName === "p");
  assert.equal(p3.children[0].tagName, "a");
  assert.equal(p3.children[1].tagName, "strong");

  const unjumpable = compile("> 引用 · #9999999999\n> 钢", allowed);
  const bq4 = unjumpable.children.find((n) => n.type === "element" && n.tagName === "blockquote");
  const p4 = bq4.children.find((n) => n.type === "element" && n.tagName === "p");
  assert.equal(p4.children[0].type, "text");
  assert.match(p4.children[0].value, /引用 · #9999999999/);

  const fenced = compile("```md\n> 引用 · #1234567890\n```", allowed);
  const pre = fenced.children.find((n) => n.type === "element" && n.tagName === "pre");
  assert.equal(pre.children[0].tagName, "code");
  assert.match(pre.children[0].children[0].value, /> 引用 · #1234567890/);
});
