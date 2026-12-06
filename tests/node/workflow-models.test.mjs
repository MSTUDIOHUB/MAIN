import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

import ts from "typescript";

const require = createRequire(import.meta.url);
const workspaceRoot = process.cwd();
const transpiledModuleCache = new Map();

function loadWorkflowModelsModule() {
  return loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/workflowModels.ts"));
}

function loadPlanEvidenceModule() {
  return loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/planEvidence.ts"));
}

function loadPlanControlModule() {
  return loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/planControl.ts"));
}

function loadPlanApprovalIdentityModule() {
  return loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/planApprovalIdentity.ts"));
}

function loadPlanAuthoringContractModule() {
  return loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/planAuthoringContract.ts"));
}

function loadPlanContractModule() {
  return loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/planContract.ts"));
}

function loadPlanLifecycleModule() {
  return loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/planLifecycle.ts"));
}

function loadPlanExecutableValidationModule() {
  return loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/planExecutableValidation.ts"));
}

function loadTurnProgressModule() {
  return loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/turnProgress.ts"));
}

function loadDiffModule() {
  return loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/diff.ts"));
}

function loadTranspiledModuleSync(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (transpiledModuleCache.has(normalizedPath)) {
    return transpiledModuleCache.get(normalizedPath);
  }

  const source = fsSync.readFileSync(normalizedPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: normalizedPath,
  }).outputText;

  const module = { exports: {} };
  transpiledModuleCache.set(normalizedPath, module.exports);
  const localRequire = createRequire(normalizedPath);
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
  buildPlanTaskEvidenceAudit,
  analyzePlanDecisionFork,
  classifyPlanArtifactQualityResult,
  collectChangeEntries,
  detectExplicitLanguageOverride,
  detectResponseLanguageMismatch,
  deriveRuntimePlanTasksFromArtifacts,
  deriveVisibleConversationTurnStatus,
  extractShellCommandsFromText,
  extractPlanTasks,
  findDroppedPlanTasks,
  hasLivePlanWorkspace,
  hasBrowserValidationCapability,
  inferPlanTaskEvidence,
  isPlanTaskAwaitingBrowserValidation,
  isPlanTaskAwaitingExternalValidation,
  isEphemeralPlanArtifactPath,
  isFinitePlanValidationCommand,
  isPlanTaskSourceMutationObligation,
  isPlanTaskTrustedComplete,
  isRuntimeTaskActionableText,
  looksLikeReasoningLeakTitle,
  mergePlanTasks,
  mergeRuntimeValidationTaskRequirements,
  deriveRuntimeValidationTasksFromUserRequest,
  normalizeConversationDisplayTitle,
  normalizeResponseLanguagePolicy,
  planTaskHasUnsatisfiedSourceMutationEvidence,
  projectAgentLoopStatusToConversationTurnRuntimeStatus,
  reconcilePlanTaskCompletion,
  resolvePlanExecutionEvidenceIdentity,
  resolveTurnResponseLanguage,
  resolveActiveConversationTurn,
  resolvePinnedConversationTurn,
  shouldPlanShortcutReplaceTurn,
  summarizeUserPrompt,
  syncPlanTaskCheckboxesFromTrustedTasks,
  validateActionablePlanArtifact,
  validatePlanArtifactContent,
} = loadWorkflowModelsModule();

const {
  appendPlanEvidenceEntry,
  createPlanExecutionEvidenceEntry,
  isPlanEvidenceLedgerTool,
  isPlanExecutionEvidenceTool,
  shouldRecordPlanExecutionFailure,
} = loadPlanEvidenceModule();

const {
  assessPlanExecutableValidation,
  isExecutablePlanValidationTask,
} = loadPlanExecutableValidationModule();

const {
  buildPlanApprovalChoiceHint,
  hasReviewablePlanArtifact,
  hasReviewablePlanContext,
  isTypedReviewablePlanArtifact,
  resolvePlanApprovalQuickReplyAction,
  shouldRouteQuickReplyToPlanApproval,
} = loadPlanControlModule();

const {
  createDraftPlanCandidate,
  hashPlanCandidate,
  sealPlanCandidate,
} = loadPlanContractModule();

const {
  createPlanAuthoringContract,
} = loadPlanAuthoringContractModule();

const {
  buildPlanApprovalIdentity,
  buildTypedPlanApprovalIdentity,
  resolveTypedPlanReviewAuthority,
} = loadPlanApprovalIdentityModule();

function createTypedReviewablePlanArtifact(overrides = {}) {
  const content = overrides.content || "# Plan\n\n- Update `src/main.ts`.\n- Run `npm test`.";
  const authoringContractId = overrides.authoringContractId || "authoring-contract:test";
  const objective = "Update the implementation and validate it.";
  const authoringContract = {
    ...createPlanAuthoringContract({
      objective,
      contextSignals: {
        mentionedFilePaths: ["src/main.ts"],
        attachedFilePaths: [],
        imageParts: 0,
      },
    }),
    contractId: authoringContractId,
  };
  const evidenceBundle = {
    bundleId: "evidence-bundle:test",
    hash: "evidence-bundle:test",
    turnId: "turn:test-plan-approval",
    objective: authoringContract.objective,
    constraints: [],
    facts: [{
      id: "E1",
      tool: "read_file",
      target: "src/main.ts",
      summary: "The scoped implementation is owned by src/main.ts.",
      hash: "evidence:test-src-main",
    }],
    changeTargets: ["src/main.ts"],
    verificationTargets: ["npm test"],
  };
  const draftCandidate = createDraftPlanCandidate({
    content,
    bundle: evidenceBundle,
    authoringContract,
    summary: ["Apply the scoped update."],
    findings: [],
    diagnoses: [],
    changes: [{
      text: "Update `src/main.ts`.",
      targetRef: "src/main.ts",
      evidenceRefs: ["E1"],
    }],
    interfaces: [],
    tests: ["Run `npm test`."],
    assumptions: [],
    blockingChoices: [],
  });
  const generatedCandidate = sealPlanCandidate({
    candidate: draftCandidate,
    content,
    runtimeTasks: [{
      id: "fixture-validation",
      text: "Run `npm test` and require exit status 0.",
      status: "pending",
      executionKind: "validation",
      requirementRef: "G1",
      validation: [{
        kind: "finite_command",
        acceptance: "required",
        command: "npm test",
        capability: "test",
        segments: [{
          command: "npm test",
          connector: "start",
          role: "validator",
          capability: "test",
        }],
      }],
    }],
  });
  const candidate = overrides.candidate || generatedCandidate;
  return {
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    content,
    candidate,
    candidateHash: overrides.candidateHash || hashPlanCandidate(candidate),
    authoringContractId,
    updatedAt: 1,
    ...overrides,
  };
}

const {
  buildClosedActivePlanRuntimePatch,
} = loadPlanLifecycleModule();

const {
  deriveTurnProgressItems,
} = loadTurnProgressModule();

const {
  buildLineDiff,
} = loadDiffModule();

test("response language policy normalizes unknown values to follow-input mode", () => {
  assert.equal(normalizeResponseLanguagePolicy("prefer_system_language_with_explicit_switch"), "prefer_system_language_with_explicit_switch");
  assert.equal(normalizeResponseLanguagePolicy("follow_input_language"), "follow_input_language");
  assert.equal(normalizeResponseLanguagePolicy("unknown"), "follow_input_language");
  assert.equal(normalizeResponseLanguagePolicy(null), "follow_input_language");
});

test("hasLivePlanWorkspace ignores historical turn content and tracks live artifacts, tasks, stage, or preview", () => {
  assert.equal(hasLivePlanWorkspace({ planArtifacts: [], planTasks: [], planStage: "idle" }), false);
  assert.equal(hasLivePlanWorkspace({ planArtifacts: [{ path: ".MAIN/plans/plan.md" }], planTasks: [], planStage: "idle" }), true);
  assert.equal(hasLivePlanWorkspace({ planArtifacts: [], planTasks: [{ id: "1" }], planStage: "idle" }), true);
  assert.equal(hasLivePlanWorkspace({ planArtifacts: [], planTasks: [], planStage: "ready_to_execute" }), true);
  assert.equal(hasLivePlanWorkspace({ planArtifacts: [], planTasks: [], planStage: "idle", fallbackPlanPreview: "# Plan" }), true);
});

test("explicit language override detects English and Chinese directives", () => {
  assert.equal(detectExplicitLanguageOverride("请用英文回复我后续的结果"), "en");
  assert.equal(detectExplicitLanguageOverride("reply in chinese please"), "zh");
  assert.equal(detectExplicitLanguageOverride("我在做本地化，不需要切换回复语言"), null);
});

test("turn response language resolver respects explicit override and policy", () => {
  const explicitOverride = resolveTurnResponseLanguage({
    text: "请用英文回复，然后继续",
    policy: "prefer_system_language_with_explicit_switch",
    systemLanguage: "zh",
    fallbackLanguage: "zh",
  });
  assert.equal(explicitOverride, "en");

  const systemPreferred = resolveTurnResponseLanguage({
    text: "这是中文请求，需要你分析并给出方案。This is only a short note.",
    policy: "prefer_system_language_with_explicit_switch",
    systemLanguage: "en",
    fallbackLanguage: "en",
  });
  assert.equal(systemPreferred, "en");

  const followInput = resolveTurnResponseLanguage({
    text: "这是中文请求，需要你分析并给出方案。This is only a short note.",
    policy: "follow_input_language",
    systemLanguage: "en",
    fallbackLanguage: "en",
  });
  assert.equal(followInput, "zh");

  const chineseWithPath = resolveTurnResponseLanguage({
    text: "请读取外部日志 /tmp/e2e-outside-main-debug.log。",
    policy: "follow_input_language",
    systemLanguage: "en",
    fallbackLanguage: "en",
  });
  assert.equal(chineseWithPath, "zh");
});

test("response language mismatch detection ignores code-heavy text and catches real mismatch", () => {
  const codeLike = detectResponseLanguageMismatch({
    text: "```ts\\nconst value = 1;\\nfunction run() { return value; }\\n```",
    targetLanguage: "zh",
  });
  assert.equal(codeLike.mismatch, false);
  assert.equal(codeLike.hasEnoughSignal, false);

  const mismatch = detectResponseLanguageMismatch({
    text: "Let me summarize the current findings. The root cause is a null pointer in setup.",
    targetLanguage: "zh",
  });
  assert.equal(mismatch.hasEnoughSignal, true);
  assert.equal(mismatch.mismatch, true);

  const aligned = detectResponseLanguageMismatch({
    text: "当前结论：已经定位到根因，下一步修复初始化空引用。",
    targetLanguage: "zh",
  });
  assert.equal(aligned.mismatch, false);

  const mixedCodeTerms = detectResponseLanguageMismatch({
    text: "我读取 `src/components/Dashboard/CourseBarChart.tsx` 确认图表数据。",
    targetLanguage: "zh",
  });
  assert.equal(mixedCodeTerms.mismatch, false);

  const englishWithShortZhTerm = detectResponseLanguageMismatch({
    text: "I reviewed all 23 source files and prepared 整改方案.",
    targetLanguage: "zh",
  });
  assert.equal(englishWithShortZhTerm.mismatch, true);

  const englishCommentaryWithZhTerm = detectResponseLanguageMismatch({
    text: "I'll start by exploring the framework structure to understand 整改方案.",
    targetLanguage: "zh",
  });
  assert.equal(englishCommentaryWithZhTerm.mismatch, true);

  const zhWithPascalCaseSymbols = detectResponseLanguageMismatch({
    text: "定位到 ObjectPoolManager.cs 的 Get<T> 异常。",
    targetLanguage: "zh",
  });
  assert.equal(zhWithPascalCaseSymbols.mismatch, false);
});

test("normalizeConversationDisplayTitle strips speaker timestamps from transcript-style prompts", () => {
  const title = normalizeConversationDisplayTitle("Michael@: 04-23 17:57:52 这个它要建模 是啥意思", 40, "新的任务");
  assert.equal(title, "这个它要建模 是啥意思");
});

test("summarizeUserPrompt turns slash plan CTB request into a stable intent title", () => {
  const title = summarizeUserPrompt(
    "/计划 你是Unity游戏开发工程师，生成一套游戏框架代码包括文件夹，实现《歧路旅人》 CTB回合制战斗逻辑。",
    40,
  );
  assert.equal(title, "实现 CTB 战斗框架");
});

test("plan approval choice hint preserves the selected execution branch", () => {
  assert.equal(
    buildPlanApprovalChoiceHint("批准执行：先运行诊断脚本，再根据结果修复字体加载", "zh"),
    "用户批准并选择：批准执行：先运行诊断脚本，再根据结果修复字体加载\n",
  );
});

test("completed plan lifecycle patch clears active runtime without deleting history inputs", () => {
  assert.deepEqual(buildClosedActivePlanRuntimePatch(), {
    isPlanApproved: false,
    planArtifacts: [],
    planTasks: [],
    planExecutionEvidenceLedger: [],
    planExecutionEvidenceCount: 0,
    planAutoResumeCount: 0,
    planExecutionProgressSnapshot: null,
    planStage: "idle",
    showPlanPanel: false,
  });
});

test("deriveTurnProgressItems prefers explicit jobs and ignores plain numbered prose", () => {
  const explicit = deriveTurnProgressItems([
    {
      id: 1,
      type: "agent",
      content: "<plan>[{\"id\":\"1\",\"subject\":\"准备文件\",\"status\":\"completed\"},{\"id\":\"2\",\"subject\":\"运行验证\",\"status\":\"in_progress\"}]</plan>",
    },
    {
      id: 2,
      type: "tool",
      toolName: "read_file",
      target: "src/App.tsx",
      toolStatus: "executed",
    },
  ], "zh");

  assert.deepEqual(explicit, [
    { id: "1", text: "准备文件", status: "completed" },
    { id: "2", text: "运行验证", status: "in_progress" },
  ]);

  assert.deepEqual(
    deriveTurnProgressItems([
      { id: 3, type: "agent", content: "1. 先分析\n2. 再修改\n3. 最后验证" },
    ], "zh"),
    [],
  );
});

test("deriveTurnProgressItems ignores plain tool activity without explicit ordered progress", () => {
  const steps = deriveTurnProgressItems([
    { id: 1, type: "tool", toolName: "read_file", target: "src/App.tsx", toolStatus: "executed" },
    { id: 2, type: "tool", toolName: "replace_in_file", target: "src/App.tsx", toolStatus: "running" },
    { id: 3, type: "tool", toolName: "run_command", target: "npm test", toolStatus: "failed" },
  ], "zh");

  assert.deepEqual(steps, []);
});

test("buildLineDiff keeps unchanged middle context for small localized edits", () => {
  const diff = buildLineDiff(
    ["alpha", "keep-one", "old", "keep-two", "omega"].join("\n"),
    ["alpha", "keep-one", "new", "keep-two", "omega"].join("\n"),
  );

  assert.deepEqual(diff.map((line) => `${line.type}:${line.text}`), [
    "unchanged:alpha",
    "unchanged:keep-one",
    "removed:old",
    "added:new",
    "unchanged:keep-two",
    "unchanged:omega",
  ]);
});

test("looksLikeReasoningLeakTitle detects leaked chain-of-thought style titles", () => {
  assert.equal(
    looksLikeReasoningLeakTitle("Here's a thinking process: 1. Analyze User Input: inspect the request"),
    true,
  );
  assert.equal(
    looksLikeReasoningLeakTitle(
      "用户说“继续修复”，结合前文语境（虽然这是第一条消息，但系统提示存在前文）",
    ),
    true,
  );
});

test("resolveActiveConversationTurn prefers the latest turn while auto-following the bottom", () => {
  const turns = [
    {
      id: "turn-1",
      userPrompt: "第一轮",
      title: "第一轮",
      mode: "chat",
      status: "done",
      summary: "第一轮已完成",
      blockIds: [],
      collapsed: true,
      createdAt: 1,
    },
    {
      id: "turn-2",
      userPrompt: "第二轮",
      title: "第二轮",
      mode: "chat",
      status: "executing",
      summary: "",
      blockIds: [],
      collapsed: false,
      createdAt: 2,
    },
  ];

  const activeTurn = resolveActiveConversationTurn(turns, "turn-1", true);
  assert.equal(activeTurn?.id, "turn-2");
});

test("resolveActiveConversationTurn keeps following the visible turn when auto-follow is off", () => {
  const turns = [
    {
      id: "turn-1",
      userPrompt: "第一轮",
      title: "第一轮",
      mode: "chat",
      status: "done",
      summary: "第一轮已完成",
      blockIds: [],
      collapsed: true,
      createdAt: 1,
    },
    {
      id: "turn-2",
      userPrompt: "第二轮",
      title: "第二轮",
      mode: "chat",
      status: "executing",
      summary: "",
      blockIds: [],
      collapsed: false,
      createdAt: 2,
    },
  ];

  const activeTurn = resolveActiveConversationTurn(turns, "turn-1", false);
  assert.equal(activeTurn?.id, "turn-1");
});

test("resolvePinnedConversationTurn stays on the current executing turn while browsing older content", () => {
  const turns = [
    {
      id: "turn-1",
      userPrompt: "第一轮",
      title: "第一轮",
      mode: "chat",
      status: "done",
      summary: "第一轮已完成",
      blockIds: [],
      collapsed: true,
      createdAt: 1,
    },
    {
      id: "turn-2",
      userPrompt: "执行计划",
      title: "执行计划",
      mode: "plan",
      status: "executing",
      summary: "",
      blockIds: [],
      collapsed: false,
      createdAt: 2,
    },
  ];

  const pinnedTurn = resolvePinnedConversationTurn(turns, "turn-2");
  assert.equal(pinnedTurn?.id, "turn-2");
  assert.equal(pinnedTurn?.mode, "plan");
});

test("deriveVisibleConversationTurnStatus shows paused when approved plan execution is no longer actively running", () => {
  const visibleStatus = deriveVisibleConversationTurnStatus({
    baseStatus: "executing",
    workflowMode: "plan",
    isPinnedPlanTurnVisible: true,
    isPlanApproved: true,
    planStage: "executing",
    agentStatus: "idle",
    hasIncompletePlanTasks: true,
    hasTasksArtifact: true,
  });

  assert.equal(visibleStatus, "paused");
});

test("deriveVisibleConversationTurnStatus never lets Plan globals reopen a terminal runtime outcome", () => {
  const base = {
    baseStatus: "executing",
    workflowMode: "plan",
    isPinnedPlanTurnVisible: true,
    isPlanApproved: true,
    planStage: "executing",
    agentStatus: "idle",
    hasIncompletePlanTasks: true,
    hasTasksArtifact: true,
  };

  for (const resultKind of ["success", "partial", "blocked", "error", "canceled"]) {
    const visibleStatus = deriveVisibleConversationTurnStatus({
      ...base,
      runtimeOutcome: {
        status: "completed",
        reason: `terminal_${resultKind}`,
        resultKind,
        runId: `run-${resultKind}`,
        parentRunId: null,
        updatedAt: 10,
      },
    });
    assert.equal(visibleStatus, resultKind);
  }

  assert.equal(deriveVisibleConversationTurnStatus({
    ...base,
    runtimeOutcome: {
      status: "aborted",
      reason: "user_cancelled",
      resultKind: "canceled",
      runId: "run-canceled",
      parentRunId: null,
      updatedAt: 11,
    },
  }), "canceled");
});

test("deriveVisibleConversationTurnStatus keeps awaiting approval visible before plan execution starts", () => {
  const visibleStatus = deriveVisibleConversationTurnStatus({
    baseStatus: "planning",
    workflowMode: "plan",
    isPinnedPlanTurnVisible: true,
    isPlanApproved: false,
    planStage: "ready_to_execute",
    agentStatus: "pending_review",
    hasIncompletePlanTasks: false,
    hasTasksArtifact: false,
  });

  assert.equal(visibleStatus, "awaiting_approval");
});

test("deriveVisibleConversationTurnStatus leaves non-pinned historical turns unchanged", () => {
  const visibleStatus = deriveVisibleConversationTurnStatus({
    baseStatus: "done",
    workflowMode: "plan",
    isPinnedPlanTurnVisible: false,
    isPlanApproved: true,
    planStage: "executing",
    agentStatus: "idle",
    hasIncompletePlanTasks: true,
    hasTasksArtifact: true,
  });

  assert.equal(visibleStatus, "done");
});

test("extractPlanTasks uses stable ids across task reordering", () => {
  const first = extractPlanTasks("- [ ] 任务1：完善 BattleUnit.cs\n- [ ] 任务2：更新 BattleManager.cs");
  const reordered = extractPlanTasks("- [ ] 任务2：更新 BattleManager.cs\n- [ ] 任务1：完善 BattleUnit.cs");

  assert.equal(first.find((task) => task.text.includes("BattleUnit"))?.id, reordered.find((task) => task.text.includes("BattleUnit"))?.id);
  assert.equal(first.find((task) => task.text.includes("BattleManager"))?.id, reordered.find((task) => task.text.includes("BattleManager"))?.id);
});

test("extractPlanTasks parses checkbox completion as a claim and extracts evidence tags", () => {
  const [task] = extractPlanTasks("- [x] 实现 snake.py — 食物生成与碰撞检测 — 证据: file:snake.py, cmd:python3 -m py_compile snake.py");

  assert.equal(task.status, "pending");
  assert.equal(task.claimedStatus, "completed");
  assert.deepEqual(task.evidence.map((item) => `${item.kind}:${item.value}`), [
    "file:snake.py",
    "cmd:python3 -m py_compile snake.py",
  ]);
});

test("mergePlanTasks preserves claimed task history without trusting unchecked evidence", () => {
  const previous = extractPlanTasks("- [x] 任务1：完善 BattleUnit.cs\n- [ ] 任务2：更新 BattleManager.cs");
  const latest = extractPlanTasks("- [ ] 任务2：更新 BattleManager.cs");
  const merged = mergePlanTasks(previous, latest, true);

  assert.equal(merged.length, 2);
  assert.equal(merged.find((task) => task.text.includes("BattleUnit"))?.status, "pending");
  assert.equal(merged.find((task) => task.text.includes("BattleUnit"))?.claimedStatus, "completed");
  assert.equal(merged.find((task) => task.text.includes("BattleUnit"))?.retained, true);
  assert.equal(merged.find((task) => task.text.includes("BattleManager"))?.retained, false);
});

test("mergePlanTasks treats completion suffixes as the same claimed task identity", () => {
  const previous = extractPlanTasks("- [ ] 保存方案供用户留档\n- [ ] 批准执行并完成最终收尾");
  const latest = extractPlanTasks("- [x] 保存方案供用户留档（已完成）\n- [ ] 批准执行并完成最终收尾");
  const merged = mergePlanTasks(previous, latest, true);

  assert.equal(merged.length, 2);
  assert.equal(merged[0].text, "保存方案供用户留档（已完成）");
  assert.equal(merged[0].status, "pending");
  assert.equal(merged[0].claimedStatus, "completed");
  assert.equal(merged[0].retained, false);
});

test("reconcilePlanTaskCompletion only completes tasks with matching execution evidence", () => {
  const parsed = extractPlanTasks("- [x] 实现 snake.py — 食物生成与碰撞检测 — 证据: file:snake.py\n- [x] 创建 README.md — 证据: file:README.md");
  const reconciled = reconcilePlanTaskCompletion([], parsed, [{
    id: "evidence-1",
    kind: "file",
    value: "snake.py",
    target: "snake.py",
    sourceTool: "write_file",
    createdAt: 1,
  }]);

  const snakeTask = reconciled.find((task) => task.text.includes("snake.py"));
  const readmeTask = reconciled.find((task) => task.text.includes("README"));
  assert.ok(snakeTask);
  assert.ok(readmeTask);
  assert.equal(isPlanTaskTrustedComplete(snakeTask), true);
  assert.equal(snakeTask.status, "completed");
  assert.equal(readmeTask.status, "in_progress");
  assert.equal(readmeTask.evidenceStatus, "missing");
});

test("a failed partial file mutation cannot complete its Plan task until a verified mutation follows", () => {
  const [task] = extractPlanTasks(
    "- [ ] 修复 src/App.tsx 的状态投影 — 证据: file:src/App.tsx",
  );
  const partialMutation = {
    id: "evidence-partial",
    kind: "file",
    value: "src/App.tsx",
    target: "src/App.tsx",
    sourceTool: "replace_in_file",
    observationStatus: "failed",
    createdAt: 1,
  };
  const afterPartial = reconcilePlanTaskCompletion([], [task], [partialMutation]);

  assert.equal(isPlanTaskTrustedComplete(afterPartial[0]), false);
  assert.notEqual(afterPartial[0].status, "completed");

  const verifiedMutation = {
    ...partialMutation,
    id: "evidence-verified",
    observationStatus: undefined,
    createdAt: 2,
  };
  const afterVerified = reconcilePlanTaskCompletion(
    afterPartial,
    [task],
    [partialMutation, verifiedMutation],
  );

  assert.equal(isPlanTaskTrustedComplete(afterVerified[0]), true);
  assert.equal(afterVerified[0].status, "completed");
});

test("runtime plan task derivation creates executable tasks without tasks.md", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([
    {
      kind: "design",
      path: ".MAIN/plans/plan.md",
      title: "Plan",
      updatedAt: 1,
      content: [
        "# Plan",
        "",
        "## 执行顺序",
        "- 更新 src/lib/runtimeTools.ts，让批准后的 runtime 任务清单可以解锁执行。",
        "- 调整 src/store/useAppStore.ts，在批准时派生 runtime 任务。",
        "- 运行 `node --test tests/node/runtime-tools-events-envelope.test.mjs` 验证闸门。",
      ].join("\n"),
    },
  ], { language: "zh" });

  assert.ok(tasks.length >= 3);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "file" && item.value === "src/lib/runtimeTools.ts")), true);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "cmd" && item.value.includes("runtime-tools-events-envelope"))), true);
});

test("runtime plan task derivation binds prose change sections with a labeled file", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Proposed Plan: 修复 CSV creator 字段映射",
      "",
      "## 改动",
      "**文件**: `src/hooks/useCsvParser.ts`",
      "",
      "修改 `normalizeCsvOrder` 函数，将 CSV 的 creator 字段映射到 creatorName。",
      "",
      "```typescript",
      "return { creatorName: row.creator || '' };",
      "```",
      "",
      "## 验证",
      "1. 运行聚焦测试，确认 creatorName 已赋值。",
    ].join("\n"),
  }], { language: "zh" });

  const sourceTask = tasks.find((task) =>
    task.evidence?.some((evidence) =>
      evidence.kind === "file" && evidence.value === "src/hooks/useCsvParser.ts"
    )
  );
  assert.ok(sourceTask, JSON.stringify(tasks));
  assert.match(sourceTask.text, /修改.*useCsvParser\.ts.*normalizeCsvOrder/);
});

test("a bulleted target-file owner binds nested mutation details", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# creatorName 修复计划",
      "",
      "## 关键实现改动",
      "### 1. 修复 CSV 归一化逻辑",
      "- **目标文件**：`src/hooks/useCsvParser.ts`",
      "- **改动内容**：",
      "  - 在 `normalizeCsvOrder` 中增加 `creatorName` 映射。",
      "",
      "## 验证方案",
      "- 运行 `npm test`。",
    ].join("\n"),
  }], { language: "zh" });

  const mutation = tasks.find((task) => task.executionKind === "mutation");
  assert.ok(mutation, JSON.stringify(tasks, null, 2));
  assert.equal(mutation.evidence?.[0]?.kind, "file");
  assert.equal(mutation.evidence?.[0]?.value, "src/hooks/useCsvParser.ts");
  assert.match(mutation.text, /normalizeCsvOrder.*creatorName/);
});

test("file heading owns mutation prose while referenced contract files remain evidence only", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Proposed Plan: 修复 MD Viewer 按钮绑定",
      "",
      "## 关键实现改动",
      "### 文件：`src/main.js`",
      "将 `initToolbar` 函数中 `actions` 对象的键从 `new-btn`、`open-btn`、`save-btn` 改为 `btn-new`、`btn-open`、`btn-save`，与 `toolbar.js` 渲染的 ID 保持一致。",
      "",
      "## 验证方案",
      "1. 运行 `npm run build` 确认构建成功。",
      "2. 运行 `npm run dev` 启动开发服务器，确认 `http://localhost:1420/` 就绪。",
      "3. 用浏览器打开页面，点击 New、Open、Save 按钮。",
    ].join("\n"),
  }], { language: "zh" });

  const mutationTasks = tasks.filter((task) => task.executionKind === "mutation");
  assert.equal(mutationTasks.length, 1, JSON.stringify(tasks));
  assert.equal(mutationTasks[0].evidence?.[0]?.value, "src/main.js");
  assert.match(mutationTasks[0].text, /btn-new/);
  assert.equal(
    tasks.some((task) => task.evidence?.some((item) => item.kind === "file" && item.value === "toolbar.js")),
    false,
    JSON.stringify(tasks),
  );
});

test("nested browser acceptance rows inherit their explicit parent interaction", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Proposed Plan",
      "",
      "## 改动范围",
      "- 修改 `src/main.js`，接入工具栏事件。",
      "",
      "## 验证方案",
      "1. 运行 `npm run build`。",
      "2. 依次点击 New、Open、Save 按钮，验证：",
      "   - New：编辑器清空，状态栏显示 new。",
      "   - Open：对话框出现，状态栏显示 open。",
      "   - Save：页面显示保存完成。",
    ].join("\n"),
  }], { language: "zh", maxTasks: 12 });

  const interactions = tasks.filter((task) =>
    task.evidence?.some((evidence) =>
      evidence.kind === "browser_dom" && evidence.requiresInteraction === true
    )
  );
  assert.equal(interactions.length, 3, JSON.stringify(tasks, null, 2));
  assert.deepEqual(
    interactions.map((task) => task.text),
    [
      "点击 New → 编辑器清空，状态栏显示 new。",
      "点击 Open → 对话框出现，状态栏显示 open。",
      "点击 Save → 页面显示保存完成。",
    ],
  );

  const required = deriveRuntimeValidationTasksFromUserRequest(
    "再通过浏览器实际点击 New 验证状态变化。",
    { language: "zh" },
  );
  const merged = mergeRuntimeValidationTaskRequirements(tasks, required);
  assert.equal(
    merged.filter((task) =>
      task.evidence?.some((evidence) => evidence.requiresInteraction === true && /New/i.test(evidence.value))
    ).length,
    1,
    JSON.stringify(merged, null, 2),
  );
  assert.equal(merged.some((task) => /^USER-VALIDATION-/.test(task.requirementRef || "")), false);
});

test("an isolated validation row cannot invent a browser click without a matching parent", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Proposed Plan",
      "",
      "## 改动范围",
      "- 修改 `src/main.js`，接入工具栏事件。",
      "",
      "## 验证方案",
      "- New：状态栏显示 new。",
      "- 点击 Open 按钮，验证：",
      "  - Save：状态栏显示 save。",
    ].join("\n"),
  }], { language: "zh", maxTasks: 12 });

  assert.equal(
    tasks.some((task) =>
      task.evidence?.some((evidence) => evidence.requiresInteraction === true) &&
      /New|Save/.test(task.text)
    ),
    false,
    JSON.stringify(tasks, null, 2),
  );
});

test("mutation heading keeps comparison files as references instead of write owners", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# 修复 MD Viewer 按钮绑定",
      "",
      "## 关键实现改动",
      "### 修改 `src/main.js` 以匹配 `src/components/toolbar.js`",
      "将 initToolbar 的按钮 ID 调整为 toolbar 渲染的 btn-new、btn-open、btn-save。",
      "",
      "## 验证方案",
      "- 运行 `npm run build`。",
    ].join("\n"),
  }], { language: "zh" });

  const mutationTasks = tasks.filter((task) => task.executionKind === "mutation");
  assert.equal(mutationTasks.length, 1, JSON.stringify(tasks));
  assert.equal(mutationTasks[0].evidence?.[0]?.value, "src/main.js");
  assert.equal(
    mutationTasks.some((task) => task.evidence?.some((item) =>
      item.kind === "file" && item.value === "src/components/toolbar.js"
    )),
    false,
    JSON.stringify(tasks),
  );
});

test("runtime plan task derivation carries an affected-file bullet into a nested concrete-change section", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Proposed Plan",
      "",
      "## 关键实现改动",
      "### 受影响文件",
      "- `src/hooks/useCsvParser.ts`",
      "",
      "### 具体改动",
      "1. **修改 `normalizeCsvOrder` 函数的返回值**：",
      "   - 将 `creator` 改为 `creatorName`。",
      "",
      "## 测试方案",
      "- 验证返回对象包含 `creatorName`。",
    ].join("\n"),
  }], { language: "zh" });

  const sourceTask = tasks.find((task) =>
    task.executionKind === "mutation" &&
    task.evidence?.some((evidence) =>
      evidence.kind === "file" && evidence.value === "src/hooks/useCsvParser.ts"
    )
  );
  assert.ok(sourceTask, JSON.stringify(tasks));
  assert.match(sourceTask.text, /normalizeCsvOrder/);
});

test("runtime plan task derivation inherits implementation context for nested file headings", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Proposed Plan",
      "",
      "## 实现改动",
      "### 文件: `src/hooks/useCsvParser.ts`",
      "**当前代码:** 返回对象只有 `creator`。",
      "**修改后:** 添加 `creatorName` 并保留现有 CSV 取值逻辑。",
      "",
      "## 验证方式",
      "1. 修改后返回对象包含 `creatorName`。",
    ].join("\n"),
  }], { language: "zh" });

  assert.equal(
    tasks.some((task) => task.evidence?.some((evidence) =>
      evidence.kind === "file" && evidence.value === "src/hooks/useCsvParser.ts"
    )),
    true,
    JSON.stringify(tasks),
  );
  assert.equal(
    tasks.some((task) => task.evidence?.some((evidence) => evidence.kind === "cmd")),
    false,
    JSON.stringify(tasks),
  );
});

test("runtime plan task derivation does not promote integration validation references to source mutations", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Proposed Plan",
      "",
      "## 实现方案",
      "修改 `src/hooks/useCsvParser.ts`：",
      "1. 更新 `CsvOrder` 接口，将 `creator` 字段重命名为 `creatorName`。",
      "2. 更新 `normalizeCsvOrder`，将返回值中的 `creator` 改为 `creatorName`。",
      "",
      "## 验证方案",
      "1. **静态检查**：确认返回对象包含 `creatorName` 字段。",
      "2. **逻辑验证**：确认 `creatorName` 来源于 CSV 的 `creator` 列。",
      "3. **集成验证**：确保 `src/store/dashboardStore.ts` 通过 `creatorField` 访问时能获取 creator 名称。",
    ].join("\n"),
  }], { language: "zh" });

  assert.equal(
    tasks.some((task) => task.evidence?.some((evidence) =>
      evidence.kind === "file" && evidence.value === "src/store/dashboardStore.ts"
    )),
    false,
    JSON.stringify(tasks),
  );
  assert.equal(
    tasks.some((task) => task.evidence?.some((evidence) =>
      evidence.kind === "file" && evidence.value === "src/hooks/useCsvParser.ts"
    )),
    true,
    JSON.stringify(tasks),
  );
  assert.equal(
    tasks.some((task) => /集成验证/.test(task.text) && task.evidence?.some((evidence) => evidence.kind === "cmd")),
    false,
  );
});

test("runtime plan task derivation turns outcome bullets under validation headings into executable checks", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Proposed Plan",
      "",
      "## 具体实现",
      "- 修改 `src/hooks/useCsvParser.ts`，增加 `creatorName` 映射。",
      "",
      "## 验证方式",
      "1. 修改后 `normalizeCsvOrder` 返回的对象同时包含 `creator` 和 `creatorName`。",
      "2. `creatorName` 的值与 CSV `creator` 列保持一致。",
    ].join("\n"),
  }], { language: "zh" });

  assert.equal(
    tasks.some((task) => task.evidence?.some((evidence) =>
      evidence.kind === "file" && evidence.value === "src/hooks/useCsvParser.ts"
    )),
    true,
    JSON.stringify(tasks),
  );
  assert.equal(
    tasks.some((task) => /验证：修改后/.test(task.text) && task.evidence?.some((evidence) => evidence.kind === "cmd")),
    false,
    JSON.stringify(tasks),
  );
});

test("runtime plan task derivation excludes files explicitly marked as unchanged", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Proposed Plan",
      "",
      "## 关键实现改动",
      "- 修改 `src/hooks/useCsvParser.ts`，添加 `creatorName` 映射。",
      "- `src/types/order.ts`：无需修改，接口已包含 `creatorName`。",
      "- `src/store/dashboardStore.ts`: no changes are required.",
      "- Do not modify `src/components/Dashboard/CourseBarChart.tsx`; leave it unchanged.",
      "",
      "## 验证方式",
      "- 验证返回对象包含 `creatorName`。",
    ].join("\n"),
  }], { language: "zh" });

  const mutationFiles = tasks.flatMap((task) => task.evidence || [])
    .filter((evidence) => evidence.kind === "file")
    .map((evidence) => evidence.value);
  assert.deepEqual(mutationFiles, ["src/hooks/useCsvParser.ts"], JSON.stringify(tasks));
});

test("runtime plan projection does not promote unchanged headings or output filenames to write targets", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Proposed Plan",
      "",
      "## 改动范围",
      "### 1. `src/components/toolbar.js` — 无改动",
      "按钮 ID 保持不变。",
      "",
      "### 2. `src/main.js` — 核心修改",
      "- 修复按钮 ID 并实现保存功能。",
      "- 创建临时 `<a>` 元素触发下载，文件名默认为 `document.md`。",
      "",
      "## 验证方案",
      "- 运行 `npm run build`。",
    ].join("\n"),
  }], { language: "zh" });

  const mutationFiles = tasks
    .filter((task) => task.executionKind === "mutation")
    .flatMap((task) => task.evidence || [])
    .filter((evidence) => evidence.kind === "file")
    .map((evidence) => evidence.value);
  assert.deepEqual(mutationFiles, ["src/main.js", "src/main.js"], JSON.stringify(tasks));
  assert.equal(
    new Set(tasks.filter((task) => task.executionKind === "mutation").map((task) => task.id)).size,
    2,
  );
  assert.equal(mutationFiles.includes("src/components/toolbar.js"), false);
  assert.equal(mutationFiles.includes("document.md"), false);
});

test("mutation evidence requires a direct file owner in equivalent English prose", () => {
  const directOwner = inferPlanTaskEvidence("Modify the source file `src/main.js` to bind the toolbar actions.");
  const outputLiteral = inferPlanTaskEvidence(
    "Create a temporary anchor to trigger a download, using `document.md` as the default output filename.",
  );

  assert.equal(
    directOwner.some((evidence) => evidence.kind === "file" && evidence.value === "src/main.js"),
    true,
  );
  assert.equal(outputLiteral.some((evidence) => evidence.kind === "file"), false);
});

test("runtime plan task derivation ignores status findings and tech-stack bullets", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([
    {
      kind: "design",
      path: ".MAIN/plans/plan.md",
      title: "Plan",
      updatedAt: 1,
      content: [
        "# Plan",
        "",
        "## 当前状态发现",
        "- 项目基于 Tauri + React + TypeScript + Ant Plan + ECharts。",
        "- ExecutionCapsule 当前显示任务 7/8，但实际还在修复 1.1。",
        "",
        "## 执行顺序",
        "- 修改 src/components/ExecutionCapsule.tsx 的任务进度来源。",
      ].join("\n"),
    },
  ], { language: "zh" });

  assert.equal(tasks.some((task) => /项目基于/.test(task.text)), false);
  assert.equal(tasks.some((task) => /ExecutionCapsule 当前显示任务/.test(task.text)), false);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].evidence?.[0]?.value, "src/components/ExecutionCapsule.tsx");
});

test("runtime plan task derivation skips approved-plan diagnostic read loops", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([
    {
      kind: "design",
      path: ".MAIN/plans/plan.md",
      title: "Plan",
      updatedAt: 1,
      content: [
        "# Plan",
        "",
        "## 执行顺序",
        "- 数据解析/映射错误：`src/hooks/useCsvParser.ts` 解析出的字段名与 Store/组件预期的字段名不匹配。",
        "- 深度检查解析逻辑：读取 `src/hooks/useCsvParser.ts` 和 `src/store/dashboardStore.ts` 相关文件，确认字段映射关系。",
        "- 修复 `src/hooks/useCsvParser.ts` 的字段映射，并同步更新 `src/types/order.ts`。",
        "- 运行 `npm run build` 验证修复。",
      ].join("\n"),
    },
  ], { language: "zh" });

  assert.equal(tasks.some((task) => /深度检查|读取/.test(task.text)), false);
  assert.equal(tasks.some((task) => /负责|字段名与 Store/.test(task.text)), false);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "file" && item.value === "src/hooks/useCsvParser.ts")), true);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "cmd" && item.value.includes("npm run build"))), true);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.value === "src/store/dashboardStore.ts")), false);
});

test("runtime plan task derivation does not treat '完整实现' in a read sentence as a mutation task", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([
    {
      kind: "plan",
      path: ".MAIN/plans/plan.md",
      title: "Plan",
      updatedAt: 1,
      content: [
        "# 计划",
        "",
        "## 关键改动",
        "- 修改 `src-tauri/src/main.rs`，接入文件打开事件。",
        "",
        "## 测试方案",
        "- 需要读取 `src/main.js` 中 `openFile` 函数的完整实现以确认 dialog 调用细节。",
        "- 运行 `cargo check` 验证 Rust 编译。",
      ].join("\n"),
    },
  ], { language: "zh" });

  assert.equal(tasks.some((task) => /需要读取|完整实现/.test(task.text)), false);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.value === "src-tauri/src/main.rs")), true);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "cmd" && item.value === "cargo check")), true);
});

test("runtime plan task derivation does not turn code identifiers into shell command tasks", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([
    {
      kind: "plan",
      path: ".MAIN/plans/plan.md",
      title: "Plan",
      updatedAt: 1,
      content: [
        "# Plan",
        "",
        "## Public APIs / Interfaces / Types",
        "- `tauri::command]`",
        "- `tauri::Window, path: String`",
        "- `tauri::Builder::default(`",
        "- `tauri::generate_handler![`",
        "- `tauri::webview::WebviewWindowBuilder::new(`",
        "- `tauri::WebviewUrl::App(`",
        "",
        "## 执行步骤",
        "- 修改 src-tauri/src/main.rs，修复 Tauri window path 处理。",
        "- 运行 `cargo check` 验证 Rust 编译。",
      ].join("\n"),
    },
  ], { language: "zh" });

  const commandTasks = tasks.filter((task) => task.evidence?.some((item) => item.kind === "cmd"));
  assert.deepEqual(commandTasks.map((task) => task.commands?.[0]), ["cargo check"]);
  assert.equal(tasks.some((task) => /tauri::/.test(task.text)), false);
});

test("runtime task inference treats source mutations with render wording as file evidence", () => {
  const parsed = extractPlanTasks(
    "- [ ] Store 安全更新：在 `dashboardStore` 中增加数据写入前的校验逻辑，防止非法数据进入状态池导致后续渲染崩溃。",
  );

  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].evidence?.[0]?.kind, "file");
  assert.equal(parsed[0].evidence?.[0]?.value, "src/store/dashboardStore.ts");
  assert.notEqual(parsed[0].evidenceStatus, "requires_browser_validation");

  const reconciled = reconcilePlanTaskCompletion([], parsed, []);
  assert.equal(reconciled[0].evidenceStatus, "missing");
  assert.equal(isPlanTaskAwaitingBrowserValidation(reconciled[0]), false);
});

test("runtime task derivation keeps browser evidence for real UI validation tasks", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([
    {
      kind: "plan",
      path: ".MAIN/plans/plan.md",
      title: "Plan",
      updatedAt: 1,
      content: [
        "# Proposed Plan",
        "",
        "## 关键实现改动",
        "- **Store 安全更新**：在 `dashboardStore` 中增加数据写入前的校验逻辑，防止非法数据进入状态池导致后续渲染崩溃。",
        "",
        "## 测试方案",
        "- **数据同步闭环验证**：验证导入 → Store 更新 → 面板 UI 刷新 → 数据内容正确性的全链路。",
        "- **视觉回归测试**：在深色/浅色模式下分别对比所有面板组件的背景色、文字颜色是否符合预期。",
      ].join("\n"),
    },
  ], { language: "zh" });
  const storeTask = tasks.find((task) => /Store 安全更新/.test(task.text));
  const syncTask = tasks.find((task) => /数据同步闭环验证/.test(task.text));
  const visualTask = tasks.find((task) => /视觉回归测试/.test(task.text));

  assert.equal(storeTask?.evidence?.[0]?.kind, "file");
  assert.equal(storeTask?.evidence?.[0]?.value, "src/store/dashboardStore.ts");
  assert.equal(syncTask?.evidence?.[0]?.kind, "browser_dom");
  assert.equal(visualTask?.evidence?.[0]?.kind, "browser_dom");
});

test("interactive control outcomes use browser evidence instead of a synthetic command", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Proposed Plan",
      "",
      "## 测试方案",
      "- 验证：点击 \"New\" 按钮，底部状态区域应显示 \"new\"。",
      "- Verify: click the Open button and the status should display open.",
    ].join("\n"),
  }], { language: "zh" });

  assert.equal(tasks.length, 2, JSON.stringify(tasks));
  for (const task of tasks) {
    assert.equal(task.evidence?.some((item) => item.kind === "browser_dom"), true, JSON.stringify(task));
    assert.equal(task.evidence?.some((item) => item.requiresInteraction === true), true, JSON.stringify(task));
    assert.equal(task.evidence?.some((item) => item.kind === "cmd"), false, JSON.stringify(task));
  }
});

test("named UI actions with observable post-state infer browser interaction without selectors or control nouns", () => {
  const assertions = [
    inferPlanTaskEvidence("实际点击 New 并检查编辑器内容清空、状态栏变为 new。"),
    inferPlanTaskEvidence("Click New, then assert the editor content is empty and status changes to new."),
    inferPlanTaskEvidence("切换 Theme → 页面主题更新为 dark。"),
  ];

  for (const [index, evidence] of assertions.entries()) {
    const browser = evidence.find((item) => item.kind === "browser_dom");
    assert.ok(browser, `${index}:${JSON.stringify(evidence)}`);
    assert.equal(browser.requiresInteraction, true, `${index}:${JSON.stringify(evidence)}`);
    assert.equal(evidence.some((item) => item.kind === "cmd"), false, `${index}:${JSON.stringify(evidence)}`);
  }
});

test("runtime Plan projection preserves a selector-free click and state assertion as browser validation", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Proposed Plan",
      "",
      "## 关键实现改动",
      "- 修改 `src/main.js`，修复工具栏事件绑定。",
      "",
      "## 验证方案",
      "1. 运行 `npm run build`。",
      "2. 运行 `npm run dev`。",
      "3. 实际点击 New 并检查编辑器内容清空、状态栏变为 new。",
    ].join("\n"),
  }], { language: "zh" });

  const clickTask = tasks.find((task) => /点击 New/.test(task.text));
  assert.ok(clickTask, JSON.stringify(tasks));
  assert.equal(clickTask.validationCapability, "browser_dom", JSON.stringify(clickTask));
  assert.equal(clickTask.evidence?.some((item) =>
    item.kind === "browser_dom" && item.requiresInteraction === true
  ), true, JSON.stringify(clickTask));
  assert.equal(clickTask.evidence?.some((item) => item.kind === "cmd"), false, JSON.stringify(clickTask));
});

test("explicit user-owned and native-dialog interactions remain external review", () => {
  const manual = inferPlanTaskEvidence(
    "请用户手动点击 Save 并确认状态变化。",
  );
  const nativeDialog = inferPlanTaskEvidence(
    "请用户手动点击 Open 并确认系统文件对话框出现。",
  );

  assert.deepEqual(manual.map((item) => item.kind), ["manual_user_validation"]);
  assert.equal(nativeDialog.some((item) => item.kind === "manual_user_validation"), true);
  assert.equal(nativeDialog.some((item) => item.kind === "tauri_required"), true);
  assert.equal(nativeDialog.some((item) => item.kind === "browser_dom"), false);
});

test("terminal keypress assertions do not become browser interactions", () => {
  const evidence = inferPlanTaskEvidence(
    "在终端按下 Enter 并检查命令退出码是否为 0。",
  );

  assert.equal(evidence.some((item) => item.kind === "browser_dom"), false);
  assert.equal(evidence.some((item) => item.kind === "cmd"), false);
});

test("explicit DOM selectors infer browser evidence in both languages", () => {
  const assertions = [
    inferPlanTaskEvidence("验证 `#status` 区域分别显示 `new`、`open`、`save`。"),
    inferPlanTaskEvidence("Verify that `#status` displays `new`, `open`, and `save` respectively."),
    inferPlanTaskEvidence("检查 `document.getElementById('status')` 显示当前操作结果。"),
    inferPlanTaskEvidence("Check that `document.querySelector('[data-status]')` displays the current result."),
  ];

  for (const [index, evidence] of assertions.entries()) {
    assert.equal(evidence.some((item) => item.kind === "browser_dom"), true, `${index}:${JSON.stringify(evidence)}`);
    assert.equal(evidence.some((item) => item.kind === "cmd"), false, `${index}:${JSON.stringify(evidence)}`);
  }
  assert.match(assertions[0][0]?.value || "", /#status/);
  assert.match(assertions[1][0]?.value || "", /#status/);
});

test("selector assertions retain existing interaction requirements", () => {
  const zh = inferPlanTaskEvidence(
    "点击各工具栏按钮后，验证 `#status` 的 `textContent` 显示对应状态。",
  );
  const en = inferPlanTaskEvidence(
    "Click each toolbar button, then verify that `#status` textContent displays the corresponding state.",
  );

  for (const evidence of [zh, en]) {
    const browser = evidence.find((item) => item.kind === "browser_dom");
    assert.ok(browser, JSON.stringify(evidence));
    assert.equal(browser.requiresInteraction, true, JSON.stringify(evidence));
  }
});

test("explicit build and test commands remain command evidence when DOM inference is available", () => {
  const build = inferPlanTaskEvidence("运行 `npm run build` 并检查构建结果。", ["npm run build"]);
  const testCommand = inferPlanTaskEvidence(
    "Run `node --test tests/node/workflow-models.test.mjs` and check the exit code.",
    ["node --test tests/node/workflow-models.test.mjs"],
  );

  assert.deepEqual(build, [{ kind: "cmd", value: "npm run build", inferred: true }]);
  assert.deepEqual(testCommand, [{
    kind: "cmd",
    value: "node --test tests/node/workflow-models.test.mjs",
    inferred: true,
  }]);
});

test("runtime task derivation inherits nested mutation headings and excludes themed diagnosis descendants", () => {
  const plan = [
    "# 修复白屏问题计划",
    "",
    "## 白屏问题诊断",
    "",
    "### 观察到的现象",
    "1. `src/main.js` 第 24 行：`document.addEventListener('DOMContentLoaded', () => {` — 这是唯一入口点",
    "2. `src/main.js` 的 `init()` 内部没有 try-catch。",
    "",
    "### 根因分析",
    "- 任意初始化错误都会导致白屏。",
    "",
    "## 改动方案",
    "",
    "### 1. 修改 `src/main.js` — 添加错误处理",
    "- 在 DOMContentLoaded 回调内部包裹 try-catch。",
    "- 在初始化失败时显示清晰错误信息。",
    "",
    "### 2. 验证步骤",
    "1. 运行 `npm run dev` 启动开发服务器。",
    "2. 访问 `http://localhost:1420` 检查页面是否正常渲染。",
  ].join("\n");

  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: plan,
  }], { language: "zh" });

  const mutationTasks = tasks.filter(isPlanTaskSourceMutationObligation);
  assert.equal(mutationTasks.length, 1, JSON.stringify(tasks));
  assert.equal(mutationTasks[0].evidence?.[0]?.value, "src/main.js");
  assert.match(mutationTasks[0].text, /修改 src\/main\.js/);
  assert.equal(tasks.some((task) => /唯一入口点|观察到的现象/.test(task.text)), false);
  assert.equal(
    isRuntimeTaskActionableText("`document.addEventListener('DOMContentLoaded', handler)` 是唯一入口点"),
    false,
  );
  assert.equal(
    isRuntimeTaskActionableText("`updateState` is the current state handler"),
    false,
  );
});

test("combined diagnosis and fix headings retain mutation descendants without leaking diagnostic tables", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# 修复计划",
      "",
      "## 问题诊断与修复方案",
      "### 诊断证据",
      "| 文件 | 操作 | 说明 |",
      "| --- | --- | --- |",
      "| `src/diagnostic.js` | 修改 | 添加 listener 是当前行为，不是待执行任务 |",
      "",
      "### 修改 `src/main.js`",
      "- 添加初始化错误处理。",
      "",
      "## 测试方案",
      "- 运行 `npm test`。",
    ].join("\n"),
  }], { language: "zh" });

  assert.equal(tasks.some((task) =>
    task.executionKind === "mutation" &&
    task.evidence?.some((entry) => entry.kind === "file" && entry.value === "src/main.js")
  ), true, JSON.stringify(tasks));
  assert.equal(tasks.some((task) =>
    task.evidence?.some((entry) => entry.value === "src/diagnostic.js")
  ), false, JSON.stringify(tasks));
  assert.equal(tasks.some((task) =>
    task.executionKind === "validation" &&
    task.evidence?.some((entry) => entry.kind === "cmd" && entry.value === "npm test")
  ), true, JSON.stringify(tasks));
});

test("validation provenance cannot activate source-edit-first from mutation words in check text", () => {
  assert.equal(isPlanTaskSourceMutationObligation({
    id: "validate-fix",
    text: "运行 npm test 验证 src/main.js 修复",
    status: "pending",
    commands: ["npm test"],
    evidence: [
      { kind: "cmd", value: "npm test" },
      { kind: "file", value: "src/main.js" },
    ],
  }), false);
  assert.equal(isPlanTaskSourceMutationObligation({
    id: "typed-validation",
    text: "检查 src/main.js 修复结果",
    status: "pending",
    executionKind: "validation",
    evidence: [{ kind: "file", value: "src/main.js" }],
  }), false);
});

test("a composite source edit and validation step keeps its mutation obligation", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Fix plan",
      "",
      "## Key Changes",
      "- Modify `src/main.js` to catch initialization failures, then run `npm test`.",
    ].join("\n"),
  }], { language: "en" });

  const mutationTask = tasks.find(isPlanTaskSourceMutationObligation);
  const validationTask = tasks.find((task) => task.executionKind === "validation");
  assert.ok(mutationTask, JSON.stringify(tasks));
  assert.ok(validationTask, JSON.stringify(tasks));
  assert.ok(mutationTask.evidence?.some((entry) =>
    entry.kind === "file" && entry.value === "src/main.js"
  ), JSON.stringify(tasks));
  assert.ok(validationTask.evidence?.some((entry) =>
    entry.kind === "cmd" && entry.value === "npm test"
  ), JSON.stringify(tasks));

  assert.equal(isPlanTaskSourceMutationObligation({
    id: "legacy-composite",
    text: "Modify src/main.js, then run npm test",
    status: "pending",
    commands: ["npm test"],
    evidence: [
      { kind: "file", value: "src/main.js" },
      { kind: "cmd", value: "npm test" },
    ],
  }), true);

  const compositeTask = {
    id: "composite-progress",
    text: "Modify src/main.js, then run npm test",
    status: "in_progress",
    executionKind: "mutation",
    commands: ["npm test"],
    evidence: [
      { kind: "file", value: "src/main.js" },
      { kind: "cmd", value: "npm test" },
    ],
  };
  assert.equal(planTaskHasUnsatisfiedSourceMutationEvidence(compositeTask, []), true);
  assert.equal(planTaskHasUnsatisfiedSourceMutationEvidence(compositeTask, [{
    id: "source-write",
    kind: "file",
    value: "src/main.js",
    target: "src/main.js",
    sourceTool: "apply_patch",
    createdAt: 1,
  }]), false);
});

test("descriptive data-flow sections do not become phantom mutation tasks", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# State review",
      "",
      "## Data Flow",
      "- `src/store/dashboardStore.ts` updates state after import and the component reads the new snapshot.",
      "",
      "## Validation",
      "- Run `npm test`.",
    ].join("\n"),
  }], { language: "en" });

  assert.equal(tasks.some((task) =>
    task.evidence?.some((entry) => entry.value === "src/store/dashboardStore.ts")
  ), false, JSON.stringify(tasks));
  assert.equal(tasks.some(isPlanTaskSourceMutationObligation), false, JSON.stringify(tasks));
});

test("runtime plan task derivation recognizes actionable architecture-change sections", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Offline draft sync",
      "",
      "## Architecture Changes",
      "- Update `src/store/drafts.ts` to queue offline drafts for ordered replay.",
      "",
      "## Acceptance",
      "- Verify two offline drafts sync once after reconnecting.",
    ].join("\n"),
  }], { language: "en" });

  assert.equal(tasks.some((task) =>
    task.executionKind === "mutation" &&
    task.evidence?.some((evidence) => evidence.kind === "file" && evidence.value === "src/store/drafts.ts")
  ), true);
});

test("English Diagnosis sections remain evidence context instead of mutation tasks", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Proposed Plan",
      "",
      "## Problem Diagnosis",
      "- `src/store/dashboardStore.ts` exports `creatorField`; confirm Dashboard reads `creatorName`.",
      "",
      "## Implementation Changes",
      "**File to change:** `src/hooks/useCsvParser.ts`",
      "",
      "Add `creatorName` to the normalized order object.",
      "",
      "## Validation",
      "- Verify that Dashboard displays `creatorName`.",
    ].join("\n"),
  }], { language: "en" });

  assert.deepEqual(
    Array.from(new Set(tasks.flatMap((task) =>
      (task.evidence || []).filter((item) => item.kind === "file").map((item) => item.value)
    ))),
    ["src/hooks/useCsvParser.ts"],
  );
});

test("runtime plan task derivation accepts Qwen-style file change tables", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([
    {
      kind: "plan",
      path: ".MAIN/plans/plan.md",
      title: "Plan",
      updatedAt: 1,
      content: [
        "# 修复计划：CSV 导入数据不显示、深色模式、导入界面消失",
        "",
        "## 关键实现改动",
        "### 改动 1：修复所有 ECharts 图表组件的 CSS 变量解析",
        "**涉及文件（5 个）：**",
        "- `src/components/Dashboard/TrendLineChart.tsx`",
        "- `src/components/Dashboard/CourseBarChart.tsx`",
        "- `src/components/Dashboard/MonthlyCompareChart.tsx`",
        "- `src/components/Dashboard/StatusPieChart.tsx`",
        "- `src/components/Dashboard/TimeHeatmap.tsx`",
        "",
        "**改动内容：**",
        "1. 在每个图表组件的 `useEffect` 中调用 `resolveEChartsTheme(option)`。",
        "2. 在主题切换时重新解析并更新图表。",
        "",
        "## 测试方案",
        "- 浏览器验证 CSV 导入后数据正常显示。",
        "- 浏览器验证主题切换正常。",
        "",
        "## 文件变更清单",
        "| 文件 | 改动类型 | 说明 |",
        "|------|----------|------|",
        "| `src/components/Dashboard/TrendLineChart.tsx` | 修改 | 集成 `resolveEChartsTheme`，添加主题监听 |",
        "| `src/components/Dashboard/CourseBarChart.tsx` | 修改 | 集成 `resolveEChartsTheme`，添加主题监听 |",
        "| `src/components/Dashboard/MonthlyCompareChart.tsx` | 修改 | 集成 `resolveEChartsTheme`，添加主题监听 |",
        "| `src/components/Dashboard/StatusPieChart.tsx` | 修改 | 集成 `resolveEChartsTheme`，修复饼图边框深色适配，添加主题监听 |",
        "| `src/components/Dashboard/TimeHeatmap.tsx` | 修改 | 集成 `resolveEChartsTheme`，修复热力图颜色深色适配，添加主题监听 |",
        "| `src/utils/colorUtils.ts` | 可选增强 | 如果现有 `resolveEChartsTheme()` 覆盖不足，补充更多属性匹配规则 |",
      ].join("\n"),
    },
  ], { language: "zh", maxTasks: 10 });

  for (const expectedPath of [
    "src/components/Dashboard/TrendLineChart.tsx",
    "src/components/Dashboard/CourseBarChart.tsx",
    "src/components/Dashboard/MonthlyCompareChart.tsx",
    "src/components/Dashboard/StatusPieChart.tsx",
    "src/components/Dashboard/TimeHeatmap.tsx",
  ]) {
    assert.equal(
      tasks.some((task) => task.evidence?.some((item) => item.kind === "file" && item.value === expectedPath)),
      true,
      expectedPath,
    );
  }
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.value === "src/utils/colorUtils.ts")), false);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "browser_dom")), true);
});

test("tasks artifact parsing inherits file evidence from file section headings", () => {
  const markdown = [
    "# 任务清单",
    "",
    "## 1. 修改 TrendLineChart.tsx",
    "- [ ] 集成 `resolveEChartsTheme` 解析 CSS 变量",
    "- [ ] 添加主题切换监听",
    "",
    "## 2. 启动开发服务器并浏览器验证",
    "- [ ] 启动开发服务器",
    "- [ ] 浏览器验证 CSV 导入后数据正常显示",
  ].join("\n");
  const parsed = extractPlanTasks(markdown);

  assert.equal(validatePlanArtifactContent(markdown, "tasks").ok, true);
  assert.equal(parsed.length, 4);
  assert.equal(parsed[0].evidence?.[0]?.kind, "file");
  assert.equal(parsed[0].evidence?.[0]?.value, "TrendLineChart.tsx");
  assert.equal(parsed[1].evidence?.[0]?.kind, "file");
  assert.equal(parsed[2].evidence?.[0]?.kind, "dev_server_url");
  assert.equal(parsed[3].evidence?.[0]?.kind, "browser_dom");
});

test("runtime plan task derivation parses change headings and keeps validation commands", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([
    {
      kind: "plan",
      path: ".MAIN/plans/plan.md",
      title: "Plan",
      updatedAt: 1,
      content: [
        "# Markdown Viewer 修复计划",
        "",
        "## 已确认发现",
        "- `src/diagnostics/read-only.rs` 只是本轮读取到的诊断证据，不需要修改。",
        "",
        "## 关键实现改动",
        "### 改动 1：`src-tauri/src/main.rs` — 移除 debug 条件编译",
        "**依据**：当前 release 构建会隐藏控制台，调试反馈不足。",
        "**改动**：移除 `cfg_attr` 条件编译并保留现有 Tauri 初始化。",
        "",
        "### 改动 2：`src/main.js` — 修复 `openFile()` 使用正确 dialog API",
        "**依据**：已读取到前端打开文件链路。",
        "**改动**：替换旧的 `openFile` 调用并传递用户选择的路径。",
        "",
        "### 改动 3：`src/main.js` — 替换 `fs.readFile` 为 Tauri 命令",
        "**改动**：改用后端命令读取文件内容。",
        "",
        "### 改动 4：`src-tauri/src/main.rs` — 添加 `read_file_content` 命令",
        "**改动**：新增命令并注册到 invoke handler。",
        "",
        "## 影响文件清单",
        "| 文件 | 操作 | 修改内容 |",
        "|------|------|----------|",
        "| `src-tauri/src/main.rs` | 修改 | 注册文件读取命令 |",
        "| `src/main.js` | 修改 | 调用新的后端命令 |",
        "",
        "## 测试方案",
        "| 场景 | 验证步骤 | 预期结果 |",
        "|------|----------|----------|",
        "| Debug 模式 | `npm run tauri dev` | 功能与 release 一致 |",
      ].join("\n"),
    },
  ], { language: "zh", maxTasks: 8 });

  const rustTasks = tasks.filter((task) => task.evidence?.some((item) => item.kind === "file" && item.value === "src-tauri/src/main.rs"));
  const jsTasks = tasks.filter((task) => task.evidence?.some((item) => item.kind === "file" && item.value === "src/main.js"));
  const commandTask = tasks.find((task) => task.evidence?.some((item) => item.kind === "cmd" && item.value === "npm run tauri dev"));

  assert.equal(rustTasks.length, 2, JSON.stringify(tasks, null, 2));
  assert.equal(jsTasks.length, 2, JSON.stringify(tasks, null, 2));
  assert.equal(new Set(rustTasks.map((task) => task.id)).size, 2);
  assert.equal(new Set(jsTasks.map((task) => task.id)).size, 2);
  assert.ok(commandTask);
  assert.equal(rustTasks.some((task) => /移除.*cfg_attr/u.test(task.text)), true);
  assert.equal(rustTasks.some((task) => /新增命令/u.test(task.text)), true);
  assert.equal(jsTasks.some((task) => /替换旧的/u.test(task.text)), true);
  assert.equal(jsTasks.some((task) => /改用后端命令/u.test(task.text)), true);
  assert.equal(tasks.some((task) => /依据|read-only\.rs/.test(task.text)), false);
  assert.deepEqual(
    tasks
      .flatMap((task) => task.evidence || [])
      .filter((item) => item.kind === "file")
      .map((item) => item.value)
      .sort(),
    [
      "src-tauri/src/main.rs",
      "src-tauri/src/main.rs",
      "src/main.js",
      "src/main.js",
    ].sort(),
  );
  assert.equal(tasks.length, 5, JSON.stringify(tasks, null, 2));
});

test("MD Viewer change blocks derive three mutations without promoting rationale or an empty container", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# 修复计划：打开文件功能 + 初始标签页",
      "",
      "## 关键实现改动",
      "",
      "### 改动1：修复 `handleOpenFile()` — `src/main.js`（第232-252行）",
      "**根因**：当前实现混用了后端命令与前端 dialog 插件。",
      "**修改为**：使用已导入的 `openDialog`，并沿用已有文件加载入口。",
      "",
      "### 改动2：修复初始标签页 — `src/main.js`（第126-131行）",
      "**根因**：初始化时创建 `title: '新文档'` 的标签页，编辑后会附加脏标记。",
      "**修改为**：",
      "",
      "### 改动3：清理 Rust 后端冗余代码 — `src-tauri/src/main.rs`",
      "- 移除不再使用的文件对话框命令注册。",
      "- 保留文件读取与保存命令。",
      "",
      "## 测试方案",
      "- 运行 `npm run tauri dev` 并验证桌面窗口启动成功。",
    ].join("\n"),
  }], { language: "zh" });

  const mutations = tasks.filter((task) => task.executionKind === "mutation");
  const mutationPaths = mutations.map((task) =>
    task.evidence?.find((item) => item.kind === "file")?.value
  );
  assert.deepEqual(mutationPaths, [
    "src/main.js",
    "src/main.js",
    "src-tauri/src/main.rs",
  ], JSON.stringify(tasks, null, 2));
  assert.equal(new Set(mutations.map((task) => task.id)).size, 3);
  assert.equal(mutations.filter((task) => /handleOpenFile/.test(task.text)).length, 1);
  assert.equal(mutations.filter((task) => /初始标签页/.test(task.text)).length, 1);
  assert.match(
    mutations.find((task) => task.evidence?.some((item) =>
      item.kind === "file" && item.value === "src-tauri/src/main.rs"
    ))?.text || "",
    /移除不再使用的文件对话框命令注册/,
  );
  assert.equal(mutations.some((task) => /修改为\s*[:：]\s*$/.test(task.text)), false);
});

test("MD Viewer labeled prose excludes observed behavior and root cause from runtime mutations", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "design",
    path: ".MAIN/plans/design.md",
    title: "Design",
    updatedAt: 1,
    content: [
      "# MD Viewer 问题修复计划",
      "",
      "## 关键实现改动",
      "",
      "### 问题1：标签页显示优化",
      "**文件**: `src/main.js`",
      "**位置**: `createTab()` 和 `updateTabTitle()`",
      "**当前行为**: 标签页显示 `文件名 *`（`*` 表示未保存）",
      "**修改方案**:",
      "- 保留 `*` 标记逻辑（这是合理的未保存状态指示）",
      "- 但确保初始打开的文件 `isDirty=false`，不显示 `*`",
      "**根因分析**: 标签页可能被重复渲染，需检查调用方。",
      "",
      "### 问题2：保存文件对话框错误",
      "**文件**: `src/main.js`",
      "**位置**: `saveAsFile()`",
      "**当前行为**: `openDialog` 被用于另存为，并读取 `selected.path`。",
      "**根本原因**:",
      "1. `openDialog` 是打开文件对话框，不是保存文件对话框",
      "2. `selected.path` 为 undefined，导致保存命令收到空路径",
      "**修改方案**:",
      "1. 导入 `@tauri-apps/plugin-dialog` 的 `save` 方法（而非 `open`）",
      "2. 修改 `saveAsFile()` 使用 `save` 对话框",
      "3. 正确处理 Tauri v2 返回的路径字符串",
      "",
      "## 测试方案",
      "1. 打开本地文件并确认标签页无 `*` 标记。",
      "2. 新建文件后保存并确认不再出现保存失败对话框。",
    ].join("\n"),
  }], { language: "zh" });

  const mutations = tasks.filter((task) => task.executionKind === "mutation");
  assert.equal(
    tasks.some((task) => /当前行为|根本原因|根因分析|openDialog.*不是保存|selected\.path.*undefined|修改方案\s*[:：]?\s*$/.test(task.text)),
    false,
    JSON.stringify(tasks, null, 2),
  );
  assert.equal(
    mutations.some((task) => /保留.*未保存状态指示/.test(task.text)),
    false,
    JSON.stringify(tasks, null, 2),
  );
  assert.equal(mutations.some((task) => /save.*方法/.test(task.text)), true, JSON.stringify(tasks, null, 2));
  assert.equal(mutations.some((task) => /saveAsFile.*save.*对话框/.test(task.text)), true, JSON.stringify(tasks, null, 2));
});

test("English inline diagnosis labels do not inherit a source file owner", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Save dialog repair",
      "",
      "## Key Implementation Changes",
      "### File: `src/main.ts`",
      "**Current behavior**: `saveFile` reuses the open dialog.",
      "**Root cause**:",
      "1. The open-dialog result is read as a save path.",
      "**Implementation plan**:",
      "- Modify `saveFile` to call `saveDialog` and persist the returned path.",
      "",
      "## Testing",
      "- Run `npm test`.",
    ].join("\n"),
  }], { language: "en" });

  const mutations = tasks.filter((task) => task.executionKind === "mutation");
  assert.equal(mutations.length, 1, JSON.stringify(tasks, null, 2));
  assert.match(mutations[0].text, /saveFile.*saveDialog/);
  assert.equal(tasks.some((task) => /Current behavior|Root cause|open-dialog result/.test(task.text)), false);
});

test("plan quality rejects an implementation label that owns no concrete body", () => {
  const result = validateActionablePlanArtifact([
    "# 修复启动状态",
    "## 摘要",
    "- 目标：修复 `src/main.ts` 的初始标题。",
    "## 已确认证据",
    "- `src/main.ts` 当前创建了错误的初始状态。",
    "## 关键改动",
    "### 改动1：修复初始状态 — `src/main.ts`",
    "**根因**：初始化分支使用了错误的默认值。",
    "**修改为**：",
    "## 测试方案",
    "- 运行 `npm test` 并检查退出码。",
    "## 验收标准",
    "- 启动后标题为“欢迎”。",
  ].join("\n"));

  assert.equal(result.ok, false);
  assert.equal(result.reason, "empty_plan_implementation_detail");
  assert.equal(result.failureStage, "markdown_container");
  assert.equal(result.failurePreview, "修改为：");
});

test("plan quality accepts nested owner behavior and dependency bullets as concrete implementation detail", () => {
  const content = [
    "# Plan: CSV creatorName 数据链路整改",
    "",
    "## Summary",
    "- 统一 CSV 解析、Order 类型和图表消费端的创建者字段。",
    "",
    "## Confirmed Evidence",
    "- `src/types/order.ts` 要求 creatorName，而 CSV 只有 creator。",
    "- `src/hooks/useCsvParser.ts` 当前没有把 creator 映射到 creatorName。",
    "",
    "## Key Changes",
    "### 1. 移除 creatorName 类型约束",
    "- **文件**: `src/types/order.ts`",
    "- **行为**: 从 Order 接口中移除 creatorName，保留 creator 作为唯一标识符。",
    "- **上游/下游**: 上游解析器只需提供 creator；下游图表改为消费 creator。",
    "### 2. 简化 CSV 解析器",
    "- **文件**: `src/hooks/useCsvParser.ts`",
    "- **行为**: 从 CsvOrder 中移除 creatorName，并保持 normalizeCsvOrder 对 creator 的现有映射。",
    "- **上游/下游**: CSV 数据源不变；下游统一依赖 creator。",
    "",
    "## Public APIs/Interfaces/Types",
    "- **Order 接口** (`src/types/order.ts`):",
    "  - 修改前: `{ creatorName: string; amount: number; }`",
    "  - 修改后: `{ creator: string; amount: number; }`",
    "",
    "## Test Plan",
    "- 运行 `npx tsc --noEmit` 并断言退出码为 0。",
    "- 加载 `cn_tutorial_orders_by_creator_20260512.csv`，断言图表显示 alice 且无 creatorName 访问错误。",
    "",
    "## Assumptions/Defaults",
    "- creator 和 creatorName 在当前业务中指代同一实体。",
  ].join("\n");
  const result = validateActionablePlanArtifact(content);
  const derivedTasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "CSV creatorName 数据链路整改",
    content,
    updatedAt: 0,
  }]);

  assert.equal(result.ok, true, result.reason || "");
  const mutationTasks = derivedTasks.filter((task) => task.executionKind === "mutation");
  assert.equal(mutationTasks.length, 2, JSON.stringify(derivedTasks, null, 2));
  assert.ok(mutationTasks.every((task) => /移除/.test(task.text)), JSON.stringify(mutationTasks, null, 2));
});

test("plan quality rejects only explicit conflicting values for the same acceptance subject", () => {
  const fixtures = [[
    "# 修复启动状态",
    "## 摘要",
    "- 目标：修复 `src/main.ts` 的初始标题。",
    "## 已确认证据",
    "- `src/main.ts` 当前创建了错误的初始状态。",
    "## 关键改动",
    "- 修改 `src/main.ts`，统一初始化标题。",
    "## 测试方案",
    "- 运行 `npm test` 并检查退出码。",
    "## 验收标准",
    "- 启动后标签页标题为“欢迎”。",
    "- 启动后标签页标题为“未命名文档”。",
  ], [
    "# Repair startup state",
    "## Summary",
    "- Goal: repair the initial title in `src/main.ts`.",
    "## Confirmed Evidence",
    "- `src/main.ts` currently creates the wrong initial state.",
    "## Key Changes",
    "- Modify `src/main.ts` to use one startup title.",
    "## Test Plan",
    "- Run `npm test` and check the exit status.",
    "## Acceptance Criteria",
    "- On startup, the tab title is \"Welcome\".",
    "- On startup, the tab title is \"Untitled\".",
  ]];

  for (const lines of fixtures) {
    const result = validateActionablePlanArtifact(lines.join("\n"));
    assert.equal(result.ok, false);
    assert.equal(result.reason, "conflicting_plan_acceptance_assertions");
  }

  const distinctScenarios = validateActionablePlanArtifact([
    "# 修复标签页状态",
    "## 摘要",
    "- 目标：修复 `src/main.ts` 的标签页标题。",
    "## 已确认证据",
    "- `src/main.ts` 同时管理启动页和新建页。",
    "## 关键改动",
    "- 修改 `src/main.ts`，分别设置两个场景的标题。",
    "## 测试方案",
    "- 运行 `npm test` 并检查退出码。",
    "## 验收标准",
    "- 启动后的标签页标题为“欢迎”。",
    "- 点击新建后的标签页标题为“未命名文档”。",
  ].join("\n"));
  assert.notEqual(distinctScenarios.reason, "conflicting_plan_acceptance_assertions");
});

test("only explicit build commands become command evidence", () => {
  const explicit = inferPlanTaskEvidence(
    "运行 `npm run build` 并检查退出码与输出。",
    ["npm run build"],
  );
  const inferred = inferPlanTaskEvidence("检查 build 输出是否成功。", []);

  assert.deepEqual(explicit, [{ kind: "cmd", value: "npm run build", inferred: true }]);
  assert.equal(inferred.some((evidence) => evidence.kind === "browser_dom"), false);
  assert.equal(inferred.some((evidence) => evidence.kind === "cmd"), false);
});

test("runtime plan projection does not duplicate an explicit build validation as browser work", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# CSV creator mapping",
      "",
      "## 目标",
      "- 修复 `src/hooks/useCsvParser.ts`，让 creator 正确映射为 creatorName。",
      "",
      "## 关键改动",
      "- 修改 `src/hooks/useCsvParser.ts`，补齐 creatorName 映射。",
      "",
      "## 测试方案",
      "- 运行 `npm run build` 并检查退出码与输出。",
    ].join("\n"),
  }], { language: "zh" });

  assert.equal(tasks.length, 2);
  assert.equal(tasks.filter((task) => task.executionKind === "mutation").length, 1);
  assert.equal(tasks.filter((task) => task.executionKind === "validation").length, 1);
  assert.equal(tasks.some((task) => task.evidence?.some((evidence) => evidence.kind === "browser_dom")), false);
  assert.equal(tasks.some((task) => task.evidence?.some((evidence) =>
    evidence.kind === "cmd" && evidence.value === "npm run build"
  )), true);
});

test("build-output follow-up bullets reuse finite command evidence instead of requiring a browser", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# CSV creator mapping",
      "",
      "## 关键改动",
      "- 修改 `src/hooks/useCsvParser.ts`，补齐 creatorName 映射。",
      "",
      "## 测试方案",
      "- 运行 `npm run build`。",
      "- 确认构建输出显示成功。",
    ].join("\n"),
  }], { language: "zh" });
  const ledger = [
    {
      id: "source-edit",
      kind: "file",
      value: "src/hooks/useCsvParser.ts",
      target: "src/hooks/useCsvParser.ts",
      sourceTool: "replace_in_file",
      createdAt: 1,
      diff: "@@ -1 +1 @@\n-old\n+creatorName: creator",
      changedIdentifiers: ["creatorName"],
    },
    {
      id: "build-success",
      kind: "cmd",
      value: "npm run build",
      target: "npm run build",
      sourceTool: "run_command",
      createdAt: 2,
      outcome: "succeeded",
    },
  ];
  const audit = buildPlanTaskEvidenceAudit({ tasks, evidenceLedger: ledger });

  assert.equal(tasks.some((task) => task.evidence?.some((evidence) => evidence.kind === "browser_dom")), false);
  assert.equal(audit.allTrustedComplete, true);
});

test("shell command extraction covers common validation runners", () => {
  assert.deepEqual(
    extractShellCommandsFromText("运行 `pytest -q`、`mvn test`、`swift test`、`./gradlew test` 和 `corepack pnpm test`。"),
    ["pytest -q", "mvn test", "swift test", "./gradlew test", "corepack pnpm test"],
  );
});

test("runtime plan task derivation accepts affected-file tables without promoting read-only rows", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([
    {
      kind: "plan",
      path: ".MAIN/plans/plan.md",
      title: "Plan",
      updatedAt: 1,
      content: [
        "# 修复计划",
        "",
        "## 影响文件清单",
        "| 文件 | 操作 | 修改内容 |",
        "|------|------|----------|",
        "| `src-tauri/src/main.rs` | 修改 | 添加 `read_file_content` 命令 |",
        "| `src/main.js` | 修改 | 替换文件读取调用 |",
        "| `src/diagnostics/read-only.rs` | 读取 | 修复前的诊断证据，不执行修改 |",
        "",
        "## 验证标准",
        "- 运行 `npm run tauri dev`。",
      ].join("\n"),
    },
  ], { language: "zh", maxTasks: 4 });

  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "file" && item.value === "src-tauri/src/main.rs")), true);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "file" && item.value === "src/main.js")), true);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.value === "src/diagnostics/read-only.rs")), false);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "cmd" && item.value === "npm run tauri dev")), true);
});

test("runtime plan task derivation accepts Codex-style key changes", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([
    {
      kind: "plan",
      path: ".MAIN/plans/plan.md",
      title: "Plan",
      updatedAt: 1,
      content: [
        "# 计划",
        "",
        "## 摘要",
        "- 用户目标：修复批准后执行回合过早完成的问题。",
        "",
        "## 关键改动",
        "- 更新 `src/lib/orchestrator.ts`，让 read-only strategy switch 追加恢复提示后继续下一轮执行。",
        "- 更新 `src/lib/workflowModels.ts`，让 Plan.md 质量门接受 Codex-style 章节。",
        "",
        "## 公共 API / 接口 / 类型",
        "- 无公共 API、接口或类型变化。",
        "",
        "## 测试方案",
        "- 运行 `node --test tests/node/workflow-models.test.mjs`。",
        "",
        "## 假设与默认值",
        "- 默认不修改 ChatArea 新样式。",
      ].join("\n"),
    },
  ], { language: "zh" });

  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "file" && item.value === "src/lib/orchestrator.ts")), true);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "file" && item.value === "src/lib/workflowModels.ts")), true);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "cmd" && item.value.includes("workflow-models"))), true);
});

test("runtime plan task derivation skips goals and diagnosis from OMLX plan prose", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([
    {
      kind: "plan",
      path: ".MAIN/plans/plan.md",
      title: "Plan",
      updatedAt: 1,
      content: [
        "# Proposed Plan",
        "",
        "## 用户目标",
        "- 请修复 src/hooks/useCsvParser.ts，让 CSV creator 字段正确映射为 Dashboard 使用的 creatorName。先生成可审批计划，批准后真实修改并验证。",
        "",
        "## 问题分析",
        "- 数据源差异：`src/hooks/useCsvParser.ts` 中的 `normalizeCsvOrder` 函数目前仅将 CSV 中的 `creator` 字段映射到了 `creator` 属性上。",
        "",
        "## 关键实现改动",
        "- 修改 `src/hooks/useCsvParser.ts`:",
        "  - 更新 `normalizeCsvOrder` 函数。",
        "  - 在返回的 `CsvOrder` 对象中，将 `creator` 的值同步赋值给 `creatorName`。",
        "",
        "## 测试方案",
        "- 运行 `node --test tests/node/workflow-models.test.mjs`。",
      ].join("\n"),
    },
  ], { language: "zh" });

  assert.equal(tasks.some((task) => /请修复|用户目标|数据源差异|目前仅将/.test(task.text)), false);
  assert.equal(tasks.some((task) => /修改.*useCsvParser\.ts/.test(task.text)), true);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "file" && item.value === "src/hooks/useCsvParser.ts")), true);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "cmd" && item.value.includes("workflow-models"))), true);
});

test("runtime plan task derivation does not promote an evidence preamble into a second mutation", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "根据证据，问题根因是 normalizeCsvOrder 返回了 creator 字段。",
      "",
      "**证据归因：**",
      "- `src/types/order.ts` 定义 `Order` 接口使用 `creatorName: string`",
      "- `src/store/dashboardStore.ts` 导出 `creatorField = 'creatorName'`，Dashboard 按此字段聚合",
      "- `src/hooks/useCsvParser.ts` 的 `normalizeCsvOrder` 返回 `{ creator: ... }`，字段名不匹配",
      "",
      "# Proposed Plan",
      "",
      "## 改动范围",
      "**唯一修改文件：** `src/hooks/useCsvParser.ts`",
      "",
      "### 具体改动",
      "- 修改 `normalizeCsvOrder`，让返回对象写入 `creatorName`。",
      "",
      "## 验证方式",
      "1. 修改后 TypeScript 编译通过（无类型错误）",
      "2. 确认 Dashboard 聚合逻辑能正确读取该字段",
    ].join("\n"),
  }], { language: "zh" });

  const mutationTasks = tasks.filter((task) => task.executionKind === "mutation");
  assert.equal(mutationTasks.length, 1, JSON.stringify(tasks));
  assert.equal(mutationTasks[0].evidence?.some((item) =>
    item.kind === "file" && item.value === "src/hooks/useCsvParser.ts"
  ), true);
  assert.equal(tasks.some((task) => task.executionKind === "mutation" && task.evidence?.some((item) =>
    item.kind === "file" && item.value === "src/store/dashboardStore.ts"
  )), false);
});

test("runtime plan projection ignores rejected alternatives before the canonical plan", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "## 修复方案",
      "1. 修改 `src/components/toolbar.js` 与现有监听器对齐。",
      "2. 修改 `src/main.js` 与现有按钮对齐。",
      "推荐方案 1。",
      "",
      "# Proposed Plan",
      "",
      "## 关键实现改动",
      "### 1. 修改 `src/components/toolbar.js`",
      "统一 New、Open、Save 的按钮 ID。",
      "",
      "### 2. 无需修改 `src/main.js`",
      "现有事件绑定保持不变。",
      "",
      "## 测试方案",
      "- 运行 `npm run build`。",
    ].join("\n"),
  }], { language: "zh" });

  const mutationFiles = tasks
    .filter((task) => task.executionKind === "mutation")
    .flatMap((task) => task.evidence || [])
    .filter((item) => item.kind === "file")
    .map((item) => item.value);
  assert.deepEqual(mutationFiles, ["src/components/toolbar.js"], JSON.stringify(tasks));
});

test("runtime plan task derivation resolves a unique short path to the reviewed mutation", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Proposed Plan",
      "",
      "## 关键实现改动",
      "",
      "### 1. 修改 `src/components/toolbar.js`",
      "将按钮 ID 与事件监听器保持一致。",
      "",
      "### 2. 无需修改 `src/main.js`",
      "`main.js` 中的事件已正确定义，只需修正 `toolbar.js` 的 ID 即可。",
      "",
      "## 测试方案",
      "- 运行 `npm run build`。",
    ].join("\n"),
  }], { language: "zh" });

  const mutationTasks = tasks.filter((task) => task.executionKind === "mutation");
  assert.equal(mutationTasks.length, 1, JSON.stringify(tasks));
  assert.equal(mutationTasks[0].evidence?.some((item) =>
    item.kind === "file" && item.value === "src/components/toolbar.js"
  ), true);
});

test("runtime plan projection canonicalizes short execution targets from qualified affected files", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Proposed Plan",
      "",
      "## Execution Steps",
      "1. 修改 `toolbar.js`：统一按钮 ID。",
      "2. 修改 `main.js`：完善事件处理。",
      "3. 运行 `npm run build`。",
      "",
      "## Affected Files",
      "- `src/components/toolbar.js`：修改按钮 ID",
      "- `src/main.js`：完善按钮事件处理逻辑",
    ].join("\n"),
  }], { language: "zh" });

  const mutationPaths = tasks
    .filter((task) => task.executionKind === "mutation")
    .flatMap((task) => task.evidence || [])
    .filter((item) => item.kind === "file")
    .map((item) => item.value);
  assert.deepEqual(new Set(mutationPaths), new Set([
    "src/components/toolbar.js",
    "src/main.js",
  ]), JSON.stringify(tasks));
  assert.equal(mutationPaths.includes("toolbar.js"), false);
  assert.equal(mutationPaths.includes("main.js"), false);
});

test("runtime plan task derivation does not collapse an ambiguous basename", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# Proposed Plan",
      "",
      "## Key Changes",
      "",
      "### Modify `src/client/config.ts`",
      "Update the browser defaults.",
      "",
      "### Modify `src/server/config.ts`",
      "Update the server defaults.",
      "",
      "- Modify `config.ts` after confirming which runtime owns the fallback.",
    ].join("\n"),
  }], { language: "en" });

  const mutationFiles = tasks
    .filter((task) => task.executionKind === "mutation")
    .flatMap((task) => task.evidence || [])
    .filter((item) => item.kind === "file")
    .map((item) => item.value);
  assert.equal(mutationFiles.includes("src/client/config.ts"), true, JSON.stringify(tasks));
  assert.equal(mutationFiles.includes("src/server/config.ts"), true, JSON.stringify(tasks));
  assert.equal(mutationFiles.includes("config.ts"), true, JSON.stringify(tasks));
});

test("runtime plan task derivation skips malformed markdown table rows", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([
    {
      kind: "plan",
      path: ".MAIN/plans/plan.md",
      title: "Plan",
      updatedAt: 1,
      content: [
        "# 计划",
        "",
        "## 关键改动",
        "- | 取舍点 | 选择 | 理由 |",
        "- |--------|------|------|",
        "- | 深色模式方案 | 使用 CSS 变量 + 主题切换 | 可维护性好，支持动态切换 |",
        "- | 数据修复范围 | 先修复数据绑定，再优化 UI | 核心问题是数据不显示 |",
        "- 更新 `src/store/dashboardStore.ts`，修复导入数据后的统计来源。",
        "- 更新 `src/App.tsx`，补齐深色模式 token。",
        "",
        "## 测试方案",
        "- 运行 `npm run build`。",
      ].join("\n"),
    },
  ], { language: "zh" });

  assert.equal(tasks.some((task) => /数据修复范围|深色模式方案|取舍点/.test(task.text)), false);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "file" && item.value === "src/store/dashboardStore.ts")), true);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "file" && item.value === "src/App.tsx")), true);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "cmd" && item.value.includes("npm run build"))), true);
});

test("runtime plan task derivation requires concrete evidence instead of synthetic tool fallback", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([
    {
      kind: "design",
      path: ".MAIN/plans/plan.md",
      title: "Plan",
      updatedAt: 1,
      content: "# Plan\n\n## 执行顺序\n- 完成核心功能实现。\n- 验证实现结果是否可用。",
    },
  ], { language: "zh" });

  assert.deepEqual(tasks, []);
});

test("runtime plan task derivation does not create generic tasks from file references only", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([
    {
      kind: "plan",
      path: ".MAIN/plans/plan.md",
      title: "Plan",
      updatedAt: 1,
      content: [
        "# 计划",
        "",
        "## 摘要",
        "- 用户目标：修复 CSV 导入。",
        "- 定向证据已覆盖：`src/hooks/useCsvParser.ts`、`cn_tutorial_orders_by_creator_20260512.csv`。",
        "",
        "## 已读证据",
        "- `src/hooks/useCsvParser.ts` 负责解析。",
        "- `cn_tutorial_orders_by_creator_20260512.csv` 是样例数据。",
      ].join("\n"),
    },
  ], { language: "zh" });

  assert.deepEqual(tasks, []);
});

test("plan audit rejects completion claims when trusted evidence is incomplete", () => {
  const parsed = extractPlanTasks([
    "- [x] 修改 src/App.tsx 空状态 — 证据: file:src/App.tsx",
    "- [x] 新增 src/lib/e2e.ts 场景 — 证据: file:src/lib/e2e.ts",
    "- [x] 运行 `npx tsc --noEmit` — 证据: cmd:npx tsc --noEmit",
  ].join("\n"));
  const audit = buildPlanTaskEvidenceAudit({
    tasks: parsed,
    evidenceLedger: [{
      id: "evidence-app",
      kind: "file",
      value: "src/App.tsx",
      target: "src/App.tsx",
      sourceTool: "replace_in_file",
      createdAt: 1,
    }],
    highlightNext: true,
  });

  assert.equal(audit.completedCount, 1);
  assert.equal(audit.totalCount, 3);
  assert.equal(audit.acceptedCompletion, false);
  assert.equal(audit.remainingTasks.length, 2);
  assert.match(audit.blockedReasons.join("\n"), /src\/lib\/e2e\.ts/);
});

function browserInteractionTask(name) {
  return {
    id: `browser-${name.toLowerCase()}`,
    text: `Control ${name} expects state ${name.toLowerCase()}`,
    status: "pending",
    executionKind: "validation",
    evidence: [{
      kind: "browser_dom",
      value: "browser DOM validation",
      requiresInteraction: true,
    }],
  };
}

function browserInteractionResult(names) {
  return JSON.stringify({
    ok: true,
    actions: names.map((name, index) => ({
      id: `action-${index + 1}`,
      kind: "click",
      value: `#${name.toLowerCase()}-trigger`,
      ok: true,
      stateChanged: true,
      effectStateChanged: true,
      effectChangedFields: ["bodyText", "externalDomFingerprint"],
    })),
    assertions: names.map((name, index) => ({
      kind: "text",
      value: `[data-state="${name.toLowerCase()}"]`,
      passed: true,
      beforePassed: false,
      changedAfterAction: true,
      causallyLinked: true,
      afterActionId: `action-${index + 1}`,
    })),
    pageErrors: [],
    consoleErrors: [],
  });
}

test("a reviewed browser interaction subsumes the same durable user-request obligation", () => {
  const reviewed = extractPlanTasks(
    "- [ ] 使用浏览器工具实际点击 `#new-btn`，随后检查状态栏变为 new。",
  );
  const durable = deriveRuntimeValidationTasksFromUserRequest(
    "通过浏览器实际点击 New，并检查状态栏变为 new。",
    { language: "zh" },
  );
  const merged = mergeRuntimeValidationTaskRequirements(reviewed, durable);

  assert.equal(reviewed.length, 1);
  assert.equal(durable.length, 1);
  assert.equal(merged.length, 1, JSON.stringify(merged, null, 2));
  assert.equal(/^USER-VALIDATION-/.test(merged[0].requirementRef || ""), false);
});

test("punctuation-separated action and post-state form a structured browser contract", () => {
  const [task] = extractPlanTasks(
    '- [ ] 验证：点击 New 按钮，状态栏显示 "new"。',
  );

  assert.equal(task.evidence?.[0]?.requiresInteraction, true);
  assert.match(task.evidence?.[0]?.value || "", /^browser interaction:\s*New 按钮$/i);
});

test("browser requirement coalescing keeps different controls and literal outcomes distinct", () => {
  const reviewedOpen = extractPlanTasks(
    '- [ ] 点击 Open 按钮，状态栏显示 "open"。',
  );
  const requiredNew = deriveRuntimeValidationTasksFromUserRequest(
    '实际点击 New，并检查状态栏变为 "new"。',
    { language: "zh" },
  );
  const mergedControls = mergeRuntimeValidationTaskRequirements(reviewedOpen, requiredNew);
  assert.equal(mergedControls.length, 2);

  const reviewedWrongOutcome = extractPlanTasks(
    '- [ ] 点击 New 按钮，状态栏显示 "draft"。',
  );
  const mergedOutcomes = mergeRuntimeValidationTaskRequirements(reviewedWrongOutcome, requiredNew);
  assert.equal(mergedOutcomes.length, 2);

  const reviewedDifferentSubject = extractPlanTasks(
    '- [ ] 点击 New 按钮，状态栏显示 "new"。',
  );
  const requiredEditorClear = deriveRuntimeValidationTasksFromUserRequest(
    "实际点击 New，并检查编辑器内容清空。",
    { language: "zh" },
  );
  assert.equal(
    mergeRuntimeValidationTaskRequirements(reviewedDifferentSubject, requiredEditorClear).length,
    2,
  );
});

test("English coordinated action and post-state coalesce into one browser obligation", () => {
  const reviewed = extractPlanTasks(
    "- [ ] Verify: click the Open button and the status should display open.",
  );
  const required = deriveRuntimeValidationTasksFromUserRequest(
    "Actually click Open and verify the status displays open.",
    { language: "en" },
  );

  assert.match(reviewed[0].evidence?.[0]?.value || "", /^browser interaction:\s*the Open button$/i);
  assert.equal(mergeRuntimeValidationTaskRequirements(reviewed, required).length, 1);
});

test("negated validation alternatives are not materialized as shell commands", () => {
  const text = "此项保留待 Tauri 运行时确认，不能用 cargo check、构建或 curl 代替。";
  assert.deepEqual(extractShellCommandsFromText(text), []);

  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    updatedAt: 1,
    content: [
      "# 计划",
      "## 验证",
      `- ${text} （证据：tauri_required:desktop runtime interaction）`,
    ].join("\n"),
  }], { language: "zh" });
  assert.equal(tasks.some((task) => task.commands?.some((command) => /cargo check/.test(command))), false);
  assert.equal(tasks.some((task) => task.evidence?.some((item) => item.kind === "tauri_required")), true);
});

test("finite Plan validation classification is provider-neutral and excludes resident modes", () => {
  const finiteCommands = [
    "npm test",
    "pnpm run test:unit",
    "yarn run build",
    "bun run lint",
    "npx tsc --noEmit",
    "npx playwright test",
    "cargo test",
    "cargo check",
    "python -m pytest",
    "go test ./...",
    "swift test",
    "dotnet test",
    "./mvnw verify",
    "./gradlew check",
    "cmake --build build",
    "bundle exec rspec",
    "cd frontend && npm test",
  ];
  for (const command of finiteCommands) {
    assert.equal(isFinitePlanValidationCommand(command), true, command);
  }

  const residentCommands = [
    "npm run dev",
    "pnpm run serve",
    "yarn watch",
    "bun run preview",
    "npm run tauri dev",
    "cargo watch -x test",
    "npx vitest --watch",
    "npx cypress open",
    "npm test && node server.js",
    "node -e \"setInterval(() => {}, 1000)\"",
    "python3 -c \"while True: pass\"",
  ];
  for (const command of residentCommands) {
    assert.equal(isFinitePlanValidationCommand(command), false, command);
  }
});

test("tauri dev plus manual checks and a vague Playwright alternative cannot satisfy executable validation", () => {
  const content = [
    "# MD Viewer repair plan",
    "## Key Changes",
    "- Modify `src/main.js` to correct file-open state transitions.",
    "## Test Plan",
    "1. Start the app with `npm run tauri dev`.",
    "2. Manually click Open, choose a Markdown file, and confirm no save dialog appears.",
    "3. Or use Playwright or a similar tool for automated testing.",
  ].join("\n");
  const artifact = {
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    content,
    updatedAt: 1,
  };
  const tasks = deriveRuntimePlanTasksFromArtifacts([artifact], { language: "en" });
  const assessment = assessPlanExecutableValidation({
    planArtifacts: [artifact],
    executionPlanTasks: tasks,
  });

  assert.equal(tasks.some((task) => task.commands?.includes("npm run tauri dev")), true);
  assert.equal(tasks.some(isExecutablePlanValidationTask), false, JSON.stringify(tasks, null, 2));
  assert.equal(assessment.requiresExecutableValidation, true);
  assert.equal(assessment.executableValidationTaskCount, 0);
  assert.equal(assessment.missing, true);
  assert.equal(assessment.reason, "executable_validation_task_missing");
});

test("a concrete manual-only scenario remains advisory and cannot close Plan acceptance", () => {
  const artifact = {
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    content: [
      "# Plan",
      "## Key Changes",
      "- Modify `src/main.ts` to keep the opened document clean.",
      "## Test Plan",
      "- Manually click Open, choose `sample.md`, and confirm the save dialog stays closed.",
    ].join("\n"),
    updatedAt: 1,
  };
  const tasks = deriveRuntimePlanTasksFromArtifacts([artifact], { language: "en" });
  const assessment = assessPlanExecutableValidation({
    planArtifacts: [artifact],
    executionPlanTasks: tasks,
  });

  assert.equal(tasks.some(isExecutablePlanValidationTask), false, JSON.stringify(tasks, null, 2));
  assert.equal(assessment.missing, true);
  assert.equal(assessment.executableValidationTaskCount, 0);
});

test("plain Markdown assertions remain advisory and cannot close Plan acceptance", () => {
  const parsed = extractPlanTasks(
    "- [ ] Assertion: debug.log contains no save-dialog error after opening sample.md.",
  );
  const primitives = parsed.flatMap((task) => task.validation || []);

  assert.equal(primitives.length, 1, JSON.stringify(parsed, null, 2));
  assert.equal(primitives[0].kind, "assertion");
  assert.equal(primitives[0].acceptance, "advisory");
  assert.equal(parsed.some(isExecutablePlanValidationTask), false);
});

test("finite commands and concrete browser assertions satisfy executable validation", () => {
  const finitePlan = {
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    content: [
      "# Plan",
      "## Key Changes",
      "- Modify `src/main.ts` to preserve the parsed field.",
      "## Test Plan",
      "- Run `npm run build` and require exit code 0.",
    ].join("\n"),
    updatedAt: 1,
  };
  const browserPlan = {
    ...finitePlan,
    content: [
      "# Plan",
      "## Key Changes",
      "- Modify `src/main.ts` to preserve the dialog state.",
      "## Test Plan",
      "- Use Playwright to click `#open-button`, then assert `#save-dialog` remains not visible.",
    ].join("\n"),
  };

  for (const artifact of [finitePlan, browserPlan]) {
    const tasks = deriveRuntimePlanTasksFromArtifacts([artifact], { language: "en" });
    const assessment = assessPlanExecutableValidation({
      planArtifacts: [artifact],
      executionPlanTasks: tasks,
    });
    assert.equal(assessment.missing, false, JSON.stringify({ tasks, assessment }, null, 2));
    assert.ok(assessment.executableValidationTaskCount > 0);
  }
});

test("semantic confirmation prose is not executable and explicit manual review stays advisory", () => {
  const parsed = extractPlanTasks(
    "- [ ] 代码审查：确认 normalizeCsvOrder 返回对象包含正确的 creatorName。",
  );

  assert.equal(parsed.some((task) => task.evidence?.some((item) => item.kind === "cmd")), false);

  const technicallyAutomatableManualLabel = extractPlanTasks(
    "- [ ] 手动验证：`normalizeCsvOrder({ creator: 'alice' })` 返回 `{ creatorName: 'alice' }`。",
  );
  assert.equal(technicallyAutomatableManualLabel[0].evidence?.[0]?.kind, "manual_user_validation");
  assert.equal(isPlanTaskAwaitingExternalValidation(technicallyAutomatableManualLabel[0]), true);

  const manual = extractPlanTasks(
    "- [ ] 用户手动确认结果正确。",
  );
  assert.equal(manual[0].evidence?.[0]?.kind, "manual_user_validation");
  assert.equal(isPlanTaskAwaitingExternalValidation(manual[0]), true);
});

test("browser location in an explicit user review remains advisory, not browser acceptance", () => {
  const manualOnly = extractPlanTasks(
    "- [ ] 请用户在浏览器中手动验证页面按钮和主题切换是否正常。",
  );
  assert.deepEqual(manualOnly[0].evidence?.map((item) => item.kind), [
    "manual_user_validation",
  ]);

  const automaticThenManual = extractPlanTasks(
    "- [ ] 使用浏览器工具自动验证页面按钮，再请用户手动确认视觉效果。",
  );
  assert.deepEqual(automaticThenManual[0].evidence?.map((item) => item.kind), [
    "browser_dom",
    "manual_user_validation",
  ]);
});

test("runtime task evidence does not classify dotted code properties as files", () => {
  const tasks = deriveRuntimePlanTasksFromArtifacts([{
    kind: "plan",
    path: ".MAIN/plans/plan.md",
    title: "Plan",
    content: [
      "# Plan",
      "## Key Changes",
      "- Fix `src/hooks/useCsvParser.ts` so `row.creator` is assigned to creatorName.",
      "## Test Plan",
      "- Run `npm test`.",
    ].join("\n"),
    updatedAt: Date.now(),
  }], { language: "en" });

  const fileEvidence = tasks.flatMap((task) => task.evidence || []).filter((entry) => entry.kind === "file");
  assert.deepEqual(fileEvidence.map((entry) => entry.value), ["src/hooks/useCsvParser.ts"]);
});

test("browser validation capability detection is tool-name based and provider neutral", () => {
  assert.equal(hasBrowserValidationCapability(["run_command", "read_file"]), false);
  assert.equal(hasBrowserValidationCapability(["browser_navigate", "browser_screenshot"]), true);
  assert.equal(hasBrowserValidationCapability(["playwright_evaluate"]), true);
});

test("findDroppedPlanTasks detects task deletion from rewritten tasks.md", () => {
  const previous = extractPlanTasks("- [x] 任务1：完善 BattleUnit.cs\n- [ ] 任务2：更新 BattleManager.cs");
  const latest = extractPlanTasks("- [ ] 任务2：更新 BattleManager.cs");
  const dropped = findDroppedPlanTasks(previous, latest);

  assert.equal(dropped.length, 1);
  assert.match(dropped[0].text, /BattleUnit/);
});

test("validatePlanArtifactContent rejects fallback/log/thought/code fragments", () => {
  assert.equal(validatePlanArtifactContent("自动生成的兜底草稿：模型已经读取上下文。", "requirements").ok, false);
  assert.equal(validatePlanArtifactContent("Repeated read-only tool call skipped: get project skeleton", "design").ok, false);
  assert.equal(validatePlanArtifactContent("ContextMemoryState v1\nLatest user request: foo", "design").ok, false);
  assert.equal(validatePlanArtifactContent("[MAIN TOOL FEEDBACK V1]{\"tool\":\"read_file\"}", "design").ok, false);
  assert.equal(validatePlanArtifactContent("后台思考已折叠\n让我先分析用户需求。", "design").ok, false);
  assert.equal(validatePlanArtifactContent("using System;\nnamespace Battle.Core { public class BattleUnit {} }", "requirements").ok, false);
});

test("validateActionablePlanArtifact rejects generic fallback design", () => {
  const generic = [
    "# Plan",
    "## 用户目标与约束",
    "- 用户目标：请生成一个方案。",
    "## 当前发现",
    "- 已经获得只读上下文，足以先形成可审批的执行计划。",
    "## 拟定方案",
    "- 围绕用户目标设计最小可用闭环：输入读取、数据校验、核心处理、结果展示或导出。",
    "## 影响文件与接口",
    "- 审批产物：`.MAIN/plans/plan.md`。",
    "## 执行顺序",
    "1. 确认输入结构。",
    "## 验证方式",
    "- 运行检查。",
  ].join("\n");

  assert.equal(validateActionablePlanArtifact(generic).ok, false);
});

test("validateActionablePlanArtifact rejects directory-search grounded generic implementation plan", () => {
  const generic = [
    "# 计划",
    "## 摘要",
    "- 用户目标：修复 CSV 导入后 Dashboard 数据不显示。",
    "- 定向证据已覆盖：`src/hooks/useCsvParser.ts`、`src/store/dashboardStore.ts`。",
    "- 最相关证据：已搜索文件：/ .{ts,tsx,vue}。",
    "## 关键改动",
    "- 在 `src/hooks/useCsvParser.ts` 中实施与“修复 CSV 导入后 Dashboard 数据不显示”直接相关的最小改动；写入前先用证据确认具体字段、状态或接口。依据证据：已搜索文件：/ .{ts,tsx,vue}。",
    "- 在 `src/store/dashboardStore.ts` 中实施与“修复 CSV 导入后 Dashboard 数据不显示”直接相关的最小改动；写入前先用证据确认具体字段、状态或接口。依据证据：已查看目录：src/hooks。",
    "## 公共 API / 接口 / 类型",
    "- 默认不新增公共 API。",
    "## 测试方案",
    "- 运行受影响子系统验证。",
    "## 假设与默认值",
    "- 默认最小变更。",
  ].join("\n");
  const result = validateActionablePlanArtifact(generic);

  assert.equal(result.ok, false);
  assert.equal(result.reason, "generic_fallback_plan");
});

test("validateActionablePlanArtifact rejects file-only smallest-change filler", () => {
  const generic = [
    "# 计划",
    "## 摘要",
    "- 用户目标：修复 CSV 导入后 Dashboard 数据不显示。",
    "- 最相关证据：已读取文件：src/hooks/useCsvParser.ts。",
    "## 关键改动",
    "- 围绕 `src/hooks/useCsvParser.ts` 执行与用户目标直接相关的最小改动。",
    "## 公共 API / 接口 / 类型",
    "- 默认不新增公共 API。",
    "## 测试方案",
    "- 运行受影响子系统验证。",
    "## 假设与默认值",
    "- 默认最小变更。",
  ].join("\n");
  const result = validateActionablePlanArtifact(generic);

  assert.equal(result.ok, false);
  assert.equal(result.reason, "generic_fallback_plan");
});

test("validateActionablePlanArtifact rejects prompt-leaked noisy fallback plan from debug log", () => {
  const bad = [
    "# 计划",
    "",
    "## 摘要",
    "- 用户目标：修复 CSV 导入后 Dashboard 数据不显示，并彻底改善深色模式。",
    "- 定向证据已覆盖：`src/App.tsx`、`src/store/dashboardStore.ts`、`src/components/FileUploader/DragUpload.tsx`。",
    "- 最相关证据：已搜索文本：.；发现：index.html:6: <title 课程销售 Dashboard</title package-lock.json:2: name : sales-dashboard。",
    "",
    "## 关键改动",
    "- 更新 `src/App.tsx` 的深色模式表面、主题 token、图表/容器对比度。依据证据：已读取文件：src/App.tsx；发现：src/App.tsx。",
    "- 修复 `src/store/dashboardStore.ts` 中导入数据进入 Dashboard 状态与统计源的链路。依据证据：已读取文件：src/store/dashboardStore.ts；发现：src/store/dashboardStore.ts。",
    "- 更新 `src/components/FileUploader/DragUpload.tsx` 的深色模式表面、主题 token、图表/容器对比度。依据证据：已读取文件：src/components/FileUploader/DragUpload.tsx；发现：src/components/FileUploader/DragUpload.tsx。",
    "",
    "## 公共 API / 接口 / 类型",
    "- 默认不新增或修改公共 API、接口或类型。",
    "",
    "## 测试方案",
    "- 运行受影响子系统的聚焦测试、构建检查或浏览器/桌面验证，并记录结果。",
    "",
    "## 假设与默认值",
    "- 如果确实缺少关键业务选择，用 提问，不要写泛化模板计划。",
    "- tsx 约束：可见计划必须对齐 Codex app 的交接计划结构。",
    "- 如果 imageParts 0，必须先说明从截图观察到的现象。",
  ].join("\n");

  const result = validateActionablePlanArtifact(bad);
  assert.equal(result.ok, false);
  assert.match(result.reason || "", /prompt_leakage_in_plan|noisy_search_evidence|weak_path_echo_evidence/);
});

test("validateActionablePlanArtifact rejects import-only weak plan from debug log", () => {
  const bad = [
    "# 计划",
    "",
    "## 摘要",
    "- 用户目标：修复手动导入 CSV 后 Dashboard 数据不显示，并彻底改善深色模式。",
    "- 定向证据已覆盖：`src/App.tsx`、`src/components/FileUploader/DragUpload.tsx`。",
    "- 最相关证据：已读取文件：src/App.tsx；发现：L1: import React, { useState, useEffect } from 'react';。",
    "",
    "## 关键改动",
    "- 更新 `src/App.tsx` 的深色模式表面、主题 token、图表/容器对比度。依据证据：已读取文件：src/App.tsx；发现：L1: import React, { useState, useEffect } from 'react';。",
    "- 更新 `src/components/FileUploader/DragUpload.tsx` 的深色模式表面、主题 token、图表/容器对比度。依据证据：已读取文件：src/components/FileUploader/DragUpload.tsx；发现：L1: import { InboxOutlined } from '@ant-design/icons';。",
    "",
    "## 公共 API / 接口 / 类型",
    "- 默认不新增或修改公共 API、接口或类型。",
    "",
    "## 测试方案",
    "- 运行受影响子系统的聚焦测试、构建检查或浏览器/桌面验证，并记录结果。",
    "",
    "## 假设与默认值",
    "- 默认保持现有数据结构不变。",
  ].join("\n");

  const result = validateActionablePlanArtifact(bad);
  assert.equal(result.ok, false);
  assert.match(result.reason || "", /import_only_evidence|generic_theme_token_plan|placeholder_validation_plan/);
});

test("validateActionablePlanArtifact rejects speculative diagnostics presented as confirmed evidence", () => {
  const bad = [
    "# 修复打开文件后的保存弹窗",
    "",
    "## 用户目标",
    "- 修复打开本地 Markdown 文件后意外出现保存窗口的问题。",
    "",
    "## 已确认证据",
    "- `src/main.js` 的 `handleSaveFile` 在某些情况下可能把空路径误判为新文件，因此更可能触发 `saveAsFile()`。",
    "",
    "## 关键改动",
    "- 修改 `src/main.js` 的路径分支，让已有路径直接保存并保持其他行为不变。",
    "",
    "## 公共 API / 接口 / 类型",
    "- 不新增公共 API，保持现有命令签名不变。",
    "",
    "## 测试方案",
    "- 打开一个已有路径的 Markdown 文件并点击保存，预期不会出现另存为窗口。",
    "",
    "## 假设与默认值",
    "- 保持新建文件首次保存时显示保存窗口。",
  ].join("\n");

  const result = validateActionablePlanArtifact(bad);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "unverified_diagnostic_claim_as_confirmed");
  assert.equal(result.recoveryAction, "rewrite");
  assert.equal(result.canAutoRepair, false);
  assert.match(result.failurePreview || "", /handleSaveFile/);
});

test("validateActionablePlanArtifact treats observed conditional control flow as evidence, not speculation", () => {
  const plan = [
    "# 修复打开文件后的保存弹窗",
    "",
    "## 用户目标",
    "- 修复打开本地 Markdown 文件后意外出现保存窗口的问题。",
    "",
    "## 已确认证据",
    "- [E1] `src/main.js` 中，如果 `filePath` 存在，`handleSaveFile` 将该路径传给 `save_file_content`；否则才调用 `saveAsFile()`。",
    "",
    "## 关键改动",
    "- [C1] 修改 `src/main.js`，让程序化加载不再进入用户编辑的自动保存分支，并保持现有路径保存契约。",
    "",
    "## 公共 API / 接口 / 类型",
    "- 不新增公共 API，保持现有命令签名不变。",
    "",
    "## 测试方案",
    "- [V1] 测试场景：打开已有路径的 Markdown 文件，预期不出现保存窗口；输入一个字符后，预期进入未保存状态。",
    "",
    "## 假设与默认值",
    "- 保持新建文件首次保存时显示保存窗口。",
  ].join("\n");

  const result = validateActionablePlanArtifact(plan);
  assert.equal(result.ok, true, result.reason);
});

test("validateActionablePlanArtifact allows diagnostic logs as advisory observations", () => {
  const plan = [
    "# 修复打开文件后的保存弹窗",
    "",
    "## 用户目标",
    "- 修复打开本地 Markdown 文件后意外出现保存窗口的问题。",
    "",
    "## 已确认证据",
    "- [E1] `src/main.js` 的 `setValue` 进入输入监听链，`scheduleAutoSave` 会在脏状态下安排保存。",
    "",
    "## 关键改动",
    "- [C1] 修改 `src/main.js`，区分程序化加载与真实用户输入，并保持现有保存命令签名。",
    "",
    "## 公共 API / 接口 / 类型",
    "- 不新增公共 API，保持现有命令签名不变。",
    "",
    "## 测试方案",
    "- [V1] 运行 `npm test`，要求命令以退出码 0 完成。",
    "- 检查调试日志仅用于定位失败分支；没有错误日志本身不作为通过证据。",
    "",
    "## 假设与默认值",
    "- 保持新建文件首次保存时显示保存窗口。",
  ].join("\n");

  const result = validateActionablePlanArtifact(plan);
  assert.equal(result.ok, true, result.reason);
});

test("diagnostic classification inherits nested section roles", () => {
  const base = [
    "# 修复打开文件后的保存弹窗",
    "",
    "## 用户目标",
    "- 修复打开本地 Markdown 文件后意外出现保存窗口的问题。",
    "",
    "## 已确认证据",
    "### 打开链路",
    "__EVIDENCE_LINE__",
    "",
    "## 关键改动",
    "- [C1] 修改 `src/main.js`，让程序化加载不再进入用户编辑的自动保存分支。",
    "",
    "## 公共 API / 接口 / 类型",
    "- 不新增公共 API，保持现有命令签名不变。",
    "",
    "## 测试方案",
    "- [V1] 测试场景：打开已有路径的 Markdown 文件，预期不出现保存窗口。",
    "",
    "## 假设与默认值",
    "- 保持新建文件首次保存时显示保存窗口。",
  ].join("\n");
  const nestedConfirmed = base.replace(
    "__EVIDENCE_LINE__",
    "- `src/main.js` 的 `setValue` 可能触发输入监听器并导致自动保存。",
  );
  const rejected = validateActionablePlanArtifact(nestedConfirmed);
  assert.equal(rejected.reason, "unverified_diagnostic_claim_as_confirmed");

  const nestedHypothesis = base
    .replace("## 已确认证据\n### 打开链路", "## 未验证假设\n### 根因分析")
    .replace(
      "__EVIDENCE_LINE__",
      "- `src/main.js` 的 `setValue` 可能触发输入监听器并导致自动保存；执行前需验证。",
    );
  const allowed = validateActionablePlanArtifact(nestedHypothesis);
  assert.equal(allowed.ok, true, allowed.reason);
});

test("validateActionablePlanArtifact permits hypotheses only when they are labeled unverified", () => {
  const plan = [
    "# 修复打开文件后的保存弹窗",
    "",
    "## 用户目标",
    "- 修复打开本地 Markdown 文件后意外出现保存窗口的问题。",
    "",
    "## 已确认证据",
    "- `src/main.js` 的 `switchToTab` 调用编辑器的 `setValue`。",
    "",
    "## 关键改动",
    "- 修改 `src/main.js` 和 `src/editor.js`，区分加载赋值与真实用户输入，并保持保存命令签名不变。",
    "",
    "## 公共 API / 接口 / 类型",
    "- 不新增公共 API，保持现有命令签名不变。",
    "",
    "## 测试方案",
    "- 打开已有 Markdown 文件，预期不进入未保存状态；输入一个字符后，预期进入未保存状态。",
    "",
    "## 未验证假设",
    "- 编辑器包装层可能还有其他程序化赋值入口，实施前用引用搜索核对。",
  ].join("\n");

  const result = validateActionablePlanArtifact(plan);
  assert.equal(result.ok, true, result.reason);
});

test("unsupported implementation hypotheses require a model rewrite instead of auto-repair", () => {
  const result = classifyPlanArtifactQualityResult({
    ok: false,
    reason: "unsupported_hypothesis_as_plan",
  });

  assert.equal(result.recoveryAction, "rewrite");
  assert.equal(result.canAutoRepair, false);
});

test("validateActionablePlanArtifact rejects blocking plan forks without user options", () => {
  const plan = [
    "# CSV Dashboard 修复计划",
    "",
    "## 用户目标",
    "- 修复 CSV 导入后 Dashboard 指标没有正确更新的问题。",
    "",
    "## 摘要",
    "- 已读取 `src/App.tsx` 和 `src/store/dashboardStore.ts`，确认导入完成后缺少状态刷新闭环。",
    "",
    "## 已读证据",
    "- `src/App.tsx`：CSV 上传入口负责触发导入流程。",
    "- `src/store/dashboardStore.ts`：Dashboard 指标来自 store 聚合状态。",
    "",
    "## 关键改动",
    "- 方案 A：只修复 `src/App.tsx` 的导入后刷新调用。",
    "- 方案 B：同时重构 `src/store/dashboardStore.ts` 的状态入口。",
    "- 需要用户选择方案 A 或方案 B 后再执行。",
    "",
    "## 影响文件",
    "- `src/App.tsx`",
    "- `src/store/dashboardStore.ts`",
    "",
    "## 执行步骤",
    "1. 根据用户选择的方案更新导入链路。",
    "2. 补充针对 Dashboard 指标刷新的回归测试。",
    "",
    "## 公共 API / 接口 / 类型",
    "- 无公共 API、接口或类型变化。",
    "",
    "## 测试方案",
    "- 运行 `npm run build` 并手动导入 CSV 验证指标更新。",
    "",
    "## 验证标准",
    "- CSV 导入后 Dashboard 指标立即显示最新数据。",
    "",
    "## 假设与默认值",
    "- 保持现有 CSV 文件格式不变。",
  ].join("\n");

  const fork = analyzePlanDecisionFork(plan);
  const result = validateActionablePlanArtifact(plan);

  assert.equal(fork.classification, "blocking");
  assert.equal(fork.requiresUserOptions, true);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "blocking_plan_decision_without_user_options");
});

test("validateActionablePlanArtifact rejects user-visible decision forks even with a recommendation", () => {
  const plan = [
    "# CSV Dashboard 修复计划",
    "",
    "## 用户目标",
    "- 修复 CSV 导入后 Dashboard 指标没有正确更新的问题。",
    "",
    "## 摘要",
    "- 已读取 `src/App.tsx` 和 `src/store/dashboardStore.ts`，确认导入完成后缺少状态刷新闭环。",
    "",
    "## 已读证据",
    "- `src/App.tsx`：CSV 上传入口负责触发导入流程。",
    "- `src/store/dashboardStore.ts`：Dashboard 指标来自 store 聚合状态。",
    "",
    "## 关键改动",
    "- 方案 A：只修复 `src/App.tsx` 的导入后刷新调用。",
    "- 方案 B：同时重构 `src/store/dashboardStore.ts` 的状态入口。",
    "- 推荐方案 A：先做最小修复，避免扩大状态管理改动范围。",
    "- 但这个取舍会影响最终行为与 UI 体验，需要用户确认。",
    "",
    "## 影响文件",
    "- `src/App.tsx`",
    "- `src/store/dashboardStore.ts`",
    "",
    "## 执行步骤",
    "1. 采用方案 A 更新导入链路。",
    "2. 补充针对 Dashboard 指标刷新的回归测试。",
    "",
    "## 公共 API / 接口 / 类型",
    "- 无公共 API、接口或类型变化。",
    "",
    "## 测试方案",
    "- 运行 `npm run build` 并手动导入 CSV 验证指标更新。",
    "",
    "## 验证标准",
    "- CSV 导入后 Dashboard 指标立即显示最新数据。",
    "",
    "## 假设与默认值",
    "- 保持现有 CSV 文件格式不变。",
  ].join("\n");

  const fork = analyzePlanDecisionFork(plan);
  const result = validateActionablePlanArtifact(plan);

  assert.equal(fork.classification, "blocking");
  assert.equal(fork.requiresUserOptions, true);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "user_visible_decision_fork_without_options");
});

test("validateActionablePlanArtifact accepts a startup UX default when no user decision is explicitly required", () => {
  const plan = [
    "# 计划：修复双击 .md 文件打开时出现空白窗口的问题",
    "",
    "## 用户目标",
    "检查用户通过系统打开 .md 文件时出现空白窗口和文件窗口的问题，并修复启动逻辑。",
    "",
    "## 摘要",
    "- 已确认 Tauri setup 先创建默认窗口，再处理文件打开参数，导致用户看到额外空白窗口。",
    "",
    "## 已读证据",
    "- `src-tauri/src/main.rs`：setup 中默认创建窗口。",
    "- `src/main.js`：前端监听 file-open 事件加载文件。",
    "",
    "## 关键改动",
    "- 方案 A：延迟窗口创建（推荐），有文件参数时只创建文件窗口。",
    "- 方案 B：启动时显示\"开始\"面板，引导用户创建或打开文档。",
    "- 推荐方案 A：先避免右键打开文件时出现额外窗口。",
    "",
    "## 影响文件",
    "- `src-tauri/src/main.rs`",
    "- `src/main.js`",
    "",
    "## 执行步骤",
    "1. 根据确认的启动 UX 方案调整窗口创建时序。",
    "2. 验证右键打开 .md 文件只显示目标文件窗口。",
    "",
    "## 公共 API / 接口 / 类型",
    "- 不新增公共 API；仅调整内部启动路径。",
    "",
    "## 测试方案",
    "- 运行 `npm run build` 并手动通过系统打开 .md 文件验证。",
    "",
    "## 验证标准",
    "- 通过右键菜单打开 .md 文件时，直接显示文件内容，无空白窗口。",
    "- 直接启动应用时，显示空白编辑器或\"开始\"面板。",
    "",
    "## 假设与默认值",
    "- 保持现有文件读取和保存格式不变。",
  ].join("\n");

  const fork = analyzePlanDecisionFork(plan);
  const result = validateActionablePlanArtifact(plan);

  assert.equal(fork.classification, "defaultable");
  assert.equal(fork.requiresUserOptions, false);
  assert.equal(fork.userVisibleDecision, false);
  assert.equal(result.ok, true);
});

test("validateActionablePlanArtifact allows defaulted internal implementation forks", () => {
  const plan = [
    "# CSV Dashboard 修复计划",
    "",
    "## 用户目标",
    "- 修复 CSV 导入后 Dashboard 指标没有正确更新的问题。",
    "",
    "## 摘要",
    "- 已读取 `src/App.tsx` 和 `src/store/dashboardStore.ts`，确认导入完成后缺少状态刷新闭环。",
    "",
    "## 已读证据",
    "- `src/App.tsx`：CSV 上传入口负责触发导入流程。",
    "- `src/store/dashboardStore.ts`：Dashboard 指标来自 store 聚合状态。",
    "",
    "## 关键改动",
    "- 方案 A：把刷新调用抽成一个本地 helper。",
    "- 方案 B：直接在当前回调里补一行刷新。",
    "- 推荐方案 A：便于后续复用，但两者对用户行为没有差异。",
    "",
    "## 影响文件",
    "- `src/App.tsx`",
    "",
    "## 执行步骤",
    "1. 采用方案 A 进行内部重构。",
    "",
    "## 公共 API / 接口 / 类型",
    "- 默认不新增或修改公共 API、接口或类型。",
    "",
    "## 测试方案",
    "- 运行 `npm run build`。",
    "",
    "## 验证标准",
    "- CSV 导入后 Dashboard 指标立即显示最新数据。",
    "",
    "## 假设与默认值",
    "- 保持现有 CSV 文件格式不变。",
  ].join("\n");

  const fork = analyzePlanDecisionFork(plan);
  const result = validateActionablePlanArtifact(plan);

  assert.equal(fork.classification, "defaultable");
  assert.equal(fork.requiresUserOptions, false);
  assert.equal(result.ok, true);
});

test("validateActionablePlanArtifact does not treat a mutation-looking H1 as an execution section", () => {
  const plan = [
    "# Fix initialization error handling",
    "",
    "## Summary",
    "- User goal: Add startup error handling in `src/main.js`.",
    "",
    "## Evidence",
    "- Confirmed `src/main.js` registers the startup listener without an error boundary.",
    "",
    "## Test Plan",
    "- Run `npm test` and verify startup errors are reported.",
    "",
    "## Validation",
    "- Startup failures produce a visible error instead of a blank screen.",
  ].join("\n");

  const result = validateActionablePlanArtifact(plan);
  assert.equal(result.ok, false);
  assert.match(result.reason || "", /missing_plan_required_sections:.*execution_steps/);
});

test("validateActionablePlanArtifact does not treat Data Flow as a mutation section", () => {
  const plan = [
    "# Startup reliability plan",
    "",
    "## Summary",
    "- User goal: Add an initialization error listener in `src/main.js`.",
    "",
    "## Evidence",
    "- Confirmed `src/main.js` owns startup event registration.",
    "",
    "## Data Flow",
    "1. The startup event reaches the existing application bootstrap.",
    "",
    "## Test Plan",
    "- Run `npm test` and verify initialization failures are surfaced.",
    "",
    "## Validation",
    "- The application reports an initialization error without hanging.",
  ].join("\n");

  const result = validateActionablePlanArtifact(plan);
  assert.equal(result.ok, false);
  assert.match(result.reason || "", /missing_plan_required_sections:.*execution_steps/);
});

test("validateActionablePlanArtifact rejects empty goals and approved-goal filler", () => {
  const bad = [
    "# 计划",
    "## 摘要",
    "- 用户目标：",
    "- 定向证据已覆盖：`src/hooks/useCsvParser.ts`。",
    "## 关键改动",
    "- 更新 `src/hooks/useCsvParser.ts` 以落实已批准目标；依据证据：read_file src/hooks/useCsvParser.ts。",
    "## 公共 API / 接口 / 类型",
    "- 无公共 API、接口或类型变化。",
    "## 测试方案",
    "- 运行 `npm run build`。",
    "## 假设与默认值",
    "- 默认保持未点名接口不变。",
  ].join("\n");

  const result = validateActionablePlanArtifact(bad);
  assert.equal(result.ok, false);
  assert.match(result.reason || "", /empty_user_goal|generic_approved_goal_plan/);
});

test("validatePlanArtifactContent accepts real requirements and plan artifacts", () => {
  const requirements = [
    "# 需求规格",
    "## 用户目标",
    "实现 Unity CTB 回合制战斗框架，并保持代码适合教程录制。",
    "## 范围",
    "- 统一战斗单位、行动队列、技能与事件数据。",
    "## 交付物",
    "- 源码文件更新。",
    "- 根目录 Readme.md 总结架构。",
    "## 验收标准",
    "- 生成的代码必须写入真实工作区文件。",
    "- 每个完成步骤都有可见工具调用或文件写入证据。",
  ].join("\n");
  const design = [
    "# 执行计划",
    "## 影响文件",
    "- Scripts/Battle/Core/BattleUnit.cs",
    "- Scripts/Battle/Systems/BattleActionQueue.cs",
    "## 执行顺序",
    "1. 先补齐核心数据结构。",
    "2. 再实现 CT 累积、排序和回合推进。",
    "## 关键数据流",
    "BattleUnit 产生行动状态，BattleActionQueue 负责推进，BattleManager 驱动回合。",
    "## 验证方式",
    "- 编译 Unity 脚本。",
    "- 检查示例场景是否可以进入战斗流程。",
  ].join("\n");

  const planWithCodeBlock = [
    "# 执行计划",
    "## 摘要",
    "重构 C# 战斗系统架构。",
    "## 关键改动",
    "```csharp",
    "using System;",
    "namespace Battle.Core {",
    "    public class BattleUnit {}",
    "}",
    "```",
    "## 公共 API / 接口 / 类型",
    "提供 BattleUnit 公共数据结构。",
    "## 测试方案",
    "- 运行单元测试。",
    "## 假设与默认值",
    "- 遵循 Unity 命名规范。",
  ].join("\n");

  assert.equal(validatePlanArtifactContent(requirements, "requirements").ok, true);
  assert.equal(validatePlanArtifactContent(design, "design").ok, true);
  assert.equal(validatePlanArtifactContent(planWithCodeBlock, "plan").ok, true);
});

test("validatePlanArtifactContent requires inferable task evidence", () => {
  assert.equal(validatePlanArtifactContent("先实现核心逻辑，再运行测试。", "tasks").ok, false);
  assert.equal(validatePlanArtifactContent("- [ ] 调整空状态", "tasks").ok, false);
  assert.equal(validatePlanArtifactContent("- [ ] 调整 src/App.tsx 空状态", "tasks").ok, true);
  assert.equal(validatePlanArtifactContent("- [ ] 运行检查 — 证据: cmd:npx tsc --noEmit", "tasks").ok, true);
  assert.equal(validatePlanArtifactContent("- [ ] 修复组件状态 — 证据: file:src/App.tsx", "tasks").ok, true);
  assert.equal(
    validatePlanArtifactContent([
      "- [ ] 修复组件状态 — 证据: file:src/App.tsx",
      "- [ ] 更新其余未指定目标的逻辑",
    ].join("\n"), "tasks").ok,
    false,
  );

  const bugfixWithoutEvidence = [
    "# Bugfix plan",
    "",
    "## Root cause",
    "The runtime can publish a task checklist before its evidence contract is validated, which can split artifact and execution state.",
    "",
    "## Tasks",
    "- [ ] Repair the runtime state transition",
    "",
    "## Validation",
    "Run the focused state-machine regression tests after the mutation is accepted.",
  ].join("\n");
  const bugfixWithEvidence = bugfixWithoutEvidence.replace(
    "- [ ] Repair the runtime state transition",
    "- [ ] Repair the runtime state transition — Evidence: file:src/store/useAppStore.ts",
  );
  assert.equal(validatePlanArtifactContent(bugfixWithoutEvidence, "bugfix").ok, false);
  assert.equal(validatePlanArtifactContent(bugfixWithEvidence, "bugfix").ok, true);
});

test("collectChangeEntries ignores ephemeral plan files but keeps source and bugfix diffs", () => {
  const stats = (oldText, newText) => ({
    added: newText.split("\n").length,
    removed: oldText.split("\n").length,
  });
  const result = collectChangeEntries([
    {
      id: 1,
      type: "tool",
      toolName: "write_file",
      toolStatus: "executed",
      target: ".MAIN/plans/tasks.md",
      diff: { old: "", new: "- [ ] Task", path: ".MAIN/plans/tasks.md" },
    },
    {
      id: 3,
      type: "tool",
      toolName: "write_file",
      toolStatus: "executed",
      target: ".MAIN/plans/bugfix.md",
      diff: { old: "", new: "# Bugfix", path: ".MAIN/plans/bugfix.md" },
    },
    {
      id: 2,
      type: "tool",
      toolName: "replace_in_file",
      toolStatus: "executed",
      target: "Scripts/Battle/Core/BattleUnit.cs",
      diff: { old: "old", new: "new\nline", path: "Scripts/Battle/Core/BattleUnit.cs" },
    },
  ], stats);

  assert.equal(result.totalExecutedEdits, 2);
  assert.equal(isEphemeralPlanArtifactPath(".MAIN/plans/requirements.md"), true);
  assert.equal(isEphemeralPlanArtifactPath(".MAIN/plans/plan.md"), true);
  assert.equal(isEphemeralPlanArtifactPath(".MAIN/plans/tasks.md"), true);
  assert.equal(isEphemeralPlanArtifactPath(".MAIN/plans/bugfix.md"), false);
  assert.equal(result.entries[0].target, "Scripts/Battle/Core/BattleUnit.cs");
  assert.equal(result.entries[0].isPlanFile, false);
  assert.equal(result.entries[1].target, ".MAIN/plans/bugfix.md");
  assert.equal(result.entries[1].isPlanFile, true);
});

test("collectChangeEntries includes MCP Unity edit diffs", () => {
  const stats = (oldText, newText) => ({
    added: Math.max(0, newText.split("\n").length - oldText.split("\n").length),
    removed: Math.max(0, oldText.split("\n").length - newText.split("\n").length),
  });
  const result = collectChangeEntries([
    {
      id: 41,
      type: "tool",
      toolName: "script_apply_edits",
      toolStatus: "executed",
      target: "Assets/Scripts/Managers/GameManager.cs",
      diff: {
        old: "void Update() {}\n",
        new: "void Update() {}\nvoid StartNewGame() {}\n",
        path: "Assets/Scripts/Managers/GameManager.cs",
        existed: true,
        fullFile: true,
      },
    },
  ], stats);

  assert.equal(result.totalExecutedEdits, 1);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].target, "Assets/Scripts/Managers/GameManager.cs");
  assert.equal(result.entries[0].displayTarget, "GameManager.cs");
  assert.equal(result.entries[0].taskId, 41);
});

test("collectChangeEntries projects canonical success and failed-after-change without inventing no-diff edits", () => {
  const canonicalToolName = "mcp__unity__manage_script__f09a";
  const result = collectChangeEntries([
    {
      id: 51,
      type: "tool",
      toolName: canonicalToolName,
      executionName: "manage_script",
      toolStatus: "executed",
      target: "Assets/Scripts/Player.cs",
      workspaceEffect: "verified",
      diff: {
        old: "class Player {}",
        new: "class Player { void Start() {} }",
        path: "Assets/Scripts/Player.cs",
      },
    },
    {
      id: 52,
      type: "tool",
      toolName: canonicalToolName,
      executionName: "manage_script",
      toolStatus: "failed",
      target: "Assets/Scripts/Enemy.cs",
      workspaceEffect: "partial",
      diff: {
        old: "class Enemy {}",
        new: "class Enemy { void Awake() {} }",
        path: "Assets/Scripts/Enemy.cs",
      },
    },
    {
      id: 53,
      type: "tool",
      toolName: canonicalToolName,
      executionName: "manage_script",
      toolStatus: "failed",
      target: "Assets/Scripts/Untouched.cs",
    },
  ], (oldText, newText) => ({
    added: newText === oldText ? 0 : 1,
    removed: newText === oldText ? 0 : 1,
  }));

  assert.equal(result.totalExecutedEdits, 2);
  assert.deepEqual(
    result.entries.map((entry) => [entry.taskId, entry.target, entry.workspaceEffect]),
    [
      [51, "Assets/Scripts/Player.cs", "verified"],
      [52, "Assets/Scripts/Enemy.cs", "partial"],
    ],
  );
  assert.equal(result.entries.some((entry) => entry.target.endsWith("Untouched.cs")), false);
});

