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
  buildReadOnlyPermissionContinuationPrompt,
  extractReplyOptions,
  hasExecutableProposalReplyOptions,
  hasOnlyInferredReplyOptions,
  hasOnlyNonBlockingPlanReplyOptions,
  hasOnlyPlanContinuationReplyOptions,
  hasOnlyReadOnlyPermissionReplyOptions,
  inferReplyOptionActionFromText,
  resolveCustomReplyOptionAction,
  simplifyOperationProposalReplyOptions,
  serializeAssistantReplyForHistory,
  shouldAutoContinueReadOnlyPermission,
  shouldPauseForReplyOptions,
  shouldRouteUnapprovedPlanReplyOptionsToArtifact,
  shouldSuppressApprovedPlanExecutionReplyOptions,
  shouldSuppressMutationRuntimeReplyOptions,
  stripReadOnlyPermissionPrompt,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/replyOptions.ts"));

test("operation proposal UI options remove generic adjust and cancel controls", () => {
  const simplified = simplifyOperationProposalReplyOptions([
    { label: "批准执行本轮操作", value: "我批准执行。", action: "approve_operation_once", source: "proposal_follow_up" },
    { label: "继续调整方案", value: "继续调整上面的方案，暂不执行真实操作。", action: "adjust_plan", source: "explicit_user_options" },
    { label: "取消操作", value: "取消上面的执行操作，本轮到此为止。", action: "cancel_operation", source: "explicit_user_options" },
    { label: "先生成正式 Plan", value: "先生成可审阅 Plan，再决定是否执行。", action: "adjust_plan", source: "explicit_user_options" },
    { label: "继续调整方案，不进入执行", value: "继续调整方案，不进入执行", source: "explicit_user_options" },
  ]);

  assert.deepEqual(simplified.map((option) => option.label), ["批准执行本轮操作", "先生成正式 Plan"]);
});

test("operation proposal custom feedback routes to adjustment without overriding explicit approval", () => {
  const proposalOptions = [
    { label: "批准执行本轮操作", value: "我批准执行。", action: "approve_operation_once", source: "proposal_follow_up" },
  ];

  assert.equal(resolveCustomReplyOptionAction("请把验证步骤拆得更具体", proposalOptions), "adjust_plan");
  assert.equal(resolveCustomReplyOptionAction("我批准执行本轮操作", proposalOptions), "approve_operation_once");
  assert.equal(resolveCustomReplyOptionAction("补充一个想法", []), undefined);
});

test("ExecutionCapsule keeps execute_once branch labels distinct instead of flattening them", () => {
  const source = fsSync.readFileSync(path.join(workspaceRoot, "src/components/ExecutionCapsule.tsx"), "utf8");
  assert.match(source, /option\.action === "approve_operation_once"/);
  assert.match(source, /option\.action === "execute_once"/);
  assert.match(source, /return option\.label \|\| option\.value \|\|/);
  const multiSubmitStart = source.indexOf("const handleTabbedSubmit");
  const multiSubmitEnd = source.indexOf("\n  };", multiSubmitStart);
  const multiSubmitBody = source.slice(multiSubmitStart, multiSubmitEnd);
  assert.match(multiSubmitBody, /source:\s*"custom_reply"/);
  assert.doesNotMatch(multiSubmitBody, /action:\s*"execute_once"/);
});

test("shouldRouteUnapprovedPlanReplyOptionsToArtifact suppresses premature implementation branches", () => {
  const visibleText = [
    "我已完成对现有代码库的初步调查。通过分析截图、数据流向及核心逻辑，我发现了导致数据无法显示以及深色模式不彻底的根本原因。",
    "",
    "### 核心问题诊断",
    "- 现象：CSV 已成功加载，但指标和图表为空白。",
    "- 根源分析：状态字段映射和深色模式变量覆盖需要基于证据继续收束。",
    "",
    "# Proposed Plan",
    "### 阶段 1：修复数据链路",
    "### 阶段 2：彻底重构深色模式",
  ].join("\n");
  const replyOptions = [
    { label: "方案 A：优先修复数据问题", value: "方案 A：优先修复数据问题", source: "explicit_user_options" },
    { label: "方案 B：同时进行数据和样式修复", value: "方案 B：同时进行数据和样式修复", source: "explicit_user_options" },
    { label: "方案 C：仅修复深色模式问题", value: "方案 C：仅修复深色模式问题", source: "explicit_user_options" },
  ];

  assert.equal(
    shouldRouteUnapprovedPlanReplyOptionsToArtifact({
      replyOptions,
      workflowMode: "plan",
      isPlanApproved: false,
      hasStructuredProposal: false,
      hasReadyPlanArtifacts: false,
      hasReviewablePlanArtifacts: false,
      sawPlanModeToolActivity: true,
      visibleText,
    }),
    true,
  );

  assert.equal(
    shouldRouteUnapprovedPlanReplyOptionsToArtifact({
      replyOptions,
      workflowMode: "plan",
      isPlanApproved: false,
      hasStructuredProposal: false,
      hasReadyPlanArtifacts: false,
      hasReviewablePlanArtifacts: false,
      sawPlanModeToolActivity: false,
      visibleText,
    }),
    true,
  );
});

test("shouldRouteUnapprovedPlanReplyOptionsToArtifact suppresses duplicate approval for a reviewable plan", () => {
  const replyOptions = [
    { label: "批准执行本轮操作", value: "批准执行", action: "approve_operation_once", source: "proposal_follow_up" },
    { label: "继续调整方案", value: "继续调整", action: "adjust_plan", source: "proposal_follow_up" },
    { label: "取消操作", value: "取消", action: "cancel_operation", source: "operation_approval" },
  ];

  assert.equal(
    shouldRouteUnapprovedPlanReplyOptionsToArtifact({
      replyOptions,
      workflowMode: "plan",
      isPlanApproved: false,
      hasStructuredProposal: true,
      hasReadyPlanArtifacts: false,
      hasReviewablePlanArtifacts: false,
      visibleText: "# Proposed Plan\n\n## Summary\nReviewable plan.",
    }),
    true,
  );
});

test("shouldRouteUnapprovedPlanReplyOptionsToArtifact treats combined priority choices as plan content", () => {
  const visibleText = [
    "我已读取关键数据流和主题入口，下面给出实施方案预览。",
    "",
    "### 实施方案预览",
    "- 数据链路：修复 CSV 字段映射、Store 聚合和图表渲染。",
    "- 深色模式：统一主题 token、背景、卡片和图表颜色。",
    "",
    "请选择下一步：",
  ].join("\n");
  const replyOptions = [
    { label: "优先修复数据链路（从解析到 Store 再到组件渲染）", value: "优先修复数据链路（从解析到 Store 再到组件渲染）", source: "explicit_user_options" },
    { label: "优先重构深色模式（从全局样式到组件适配）", value: "优先重构深色模式（从全局样式到组件适配）", source: "explicit_user_options" },
    { label: "两个任务并行推进", value: "两个任务并行推进", source: "explicit_user_options" },
  ];

  assert.equal(
    shouldRouteUnapprovedPlanReplyOptionsToArtifact({
      replyOptions,
      workflowMode: "plan",
      isPlanApproved: false,
      hasStructuredProposal: false,
      hasReadyPlanArtifacts: false,
      hasReviewablePlanArtifacts: false,
      sawPlanModeToolActivity: true,
      visibleText,
    }),
    true,
  );
});

test("shouldRouteUnapprovedPlanReplyOptionsToArtifact keeps genuine blocking plan choices", () => {
  const replyOptions = [
    { label: "方案A：完整框架优先，先搭好全部模块边界", value: "方案A：完整框架优先，先搭好全部模块边界", source: "explicit_user_options" },
    { label: "方案B：战斗系统优先，先验证 CTB 核心循环", value: "方案B：战斗系统优先，先验证 CTB 核心循环", source: "explicit_user_options" },
    { label: "方案C：最小可运行版本，验证后再扩展", value: "方案C：最小可运行版本，验证后再扩展", source: "explicit_user_options" },
  ];

  assert.equal(
    shouldRouteUnapprovedPlanReplyOptionsToArtifact({
      replyOptions,
      workflowMode: "plan",
      isPlanApproved: false,
      sawPlanModeToolActivity: false,
      visibleText: "请选择方案：",
    }),
    false,
  );

  assert.equal(
    shouldRouteUnapprovedPlanReplyOptionsToArtifact({
      replyOptions: [
        { label: "启动时默认显示空白页，由用户手动选择文件", value: "启动时默认显示空白页，由用户手动选择文件", source: "explicit_user_options" },
        { label: "启动时自动恢复上次打开的 Markdown 文件", value: "启动时自动恢复上次打开的 Markdown 文件", source: "explicit_user_options" },
      ],
      workflowMode: "plan",
      isPlanApproved: false,
      hasStructuredProposal: true,
      hasReviewablePlanArtifacts: true,
      sawPlanModeToolActivity: true,
      visibleText: "# Plan\n\n请选择启动时的默认用户体验：显示空白页，还是恢复上次文件？",
    }),
    false,
  );

  assert.equal(
    shouldRouteUnapprovedPlanReplyOptionsToArtifact({
      replyOptions,
      workflowMode: "plan",
      isPlanApproved: false,
      sawPlanModeToolActivity: true,
      visibleText: "真正阻塞问题：必须由用户确认战斗系统范围后才能写 plan.md。请选择方案：",
    }),
    false,
  );

  assert.equal(
    shouldRouteUnapprovedPlanReplyOptionsToArtifact({
      replyOptions,
      workflowMode: "plan",
      isPlanApproved: false,
      hasStructuredProposal: true,
      hasReadyPlanArtifacts: false,
      hasReviewablePlanArtifacts: true,
      sawPlanModeToolActivity: true,
      visibleText: [
        "# Plan",
        "",
        "Blocking decision: the startup UX choice still blocks a decision-complete plan.",
        "The product direction changes user-visible behavior, so I need you to choose before I can finalize the plan.",
      ].join("\n"),
    }),
    false,
  );

  for (const decision of [
    {
      visibleText: "# Plan\n\n请选择默认启动行为：",
      options: ["开启", "关闭"],
    },
    {
      visibleText: "# Plan\n\n请选择技术栈：React 还是 Vue？",
      options: ["React", "Vue"],
    },
  ]) {
    assert.equal(
      shouldRouteUnapprovedPlanReplyOptionsToArtifact({
        replyOptions: decision.options.map((value) => ({ label: value, value, source: "explicit_user_options" })),
        workflowMode: "plan",
        isPlanApproved: false,
        hasStructuredProposal: true,
        hasReviewablePlanArtifacts: true,
        visibleText: decision.visibleText,
      }),
      false,
    );
  }
});

