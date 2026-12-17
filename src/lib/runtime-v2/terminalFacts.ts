import { workspacePathsReferToSameFile } from "../workspacePaths";
import { canonicalJson } from "../canonicalJson";
import { describeWorkspaceToolFailure } from "../workspaceToolFailure";
import { unityCommandArguments, unityValidationInvocation } from "../unityValidation";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2ResultKind } from "./contracts";
import type { RuntimeV2Event } from "./events";
import {
  deriveRuntimeV2ExecutionContract,
  runtimeV2ExecutionContractMutationTargets,
  runtimeV2ExecutionContractSlots,
  scheduledCommandsByKey,
} from "./executionContract";
import { runtimeV2ContractValidationAttempts } from "./executionContractCoverage";
import {
  runtimeV2DirectExecuteContractCoverage,
  runtimeV2DirectExecuteReadyForConclusion,
} from "./phaseTransition";
import { approvedRuntimeV2PlanContinuation } from "./planContinuationBaseline";
import { deriveRuntimeV2PlanExecutionCoverage } from "./planExecution";
import {
  deriveRuntimeV2ReviewDispositionLedger,
  type RuntimeV2ReviewDispositionLedger,
} from "./reviewFindings";
import {
  deriveUnityCompilation,
  deriveUnityShaderImport,
  latestScopedUnityValidation,
  runtimeV2UnityCompilationValidationFallback,
  unityCompilerLocation,
  unityCompilationMessage,
  unityValidationHasObservedDrift,
  type UnityCompilationResult,
  unresolvedUnityEditorCheck,
} from "./unityCompilation";
import { runtimeV2UnityPlayModeCovered } from "./unityPlayMode";
import { isRuntimeV2ValidationAttempt } from "./validationAttempt";
import {
  deriveRuntimeV2ValidationBoundary,
  runtimeV2DeliveredWorkspacePaths,
  runtimeV2ValidationBoundaryMatchesCurrent,
  runtimeV2WorkspaceChangeReceipts,
} from "./validationReceipt";

export interface RuntimeV2TerminalUnityCheckFact {
  readonly kind: "csharp" | "shader_import";
  readonly source?: UnityCompilationResult["source"];
  readonly compilerChecks?: {
    readonly dotnet: VerificationStatus;
    readonly editor: VerificationStatus;
    readonly location: string;
    readonly origin?: "new" | "preexisting" | "unknown";
  };
  readonly status: UnityCompilationResult["status"] | "pending";
  readonly errorCount: number | null;
  readonly targets: readonly string[];
  readonly message?: string;
  readonly verifiedByUnityValidation?: true;
}

type VerificationStatus = "passed" | "failed" | "unverified" | "not_run";

export interface RuntimeV2TerminalManualCheckFact {
  readonly command: string;
  readonly expectedOutcome: string;
}

interface RuntimeV2TerminalContractCheckFact {
  readonly expectedOutcome: string;
  readonly status: "passed" | "failed" | "not_executed" | "unverified";
  readonly reasonCode?: string;
  readonly detail?: string;
}

export interface RuntimeV2TerminalAcceptanceFacts {
  readonly hasApprovedWorkPlan: boolean;
  readonly hasExecutionContract: boolean;
  readonly isManualVerification: boolean;
  readonly deliveredFiles: readonly string[];
  readonly plannedTargets: readonly string[];
  readonly missingTargets: readonly string[];
  readonly completedStepCount: number;
  readonly totalExecutableStepCount: number;
  readonly automatedValidations: {
    readonly totalCount: number;
    readonly currentPassedCount: number;
    readonly currentFailedCount: number;
    readonly requiredCount: number;
    readonly passedRequiredCount: number;
    readonly missingRequiredCount: number;
    readonly allRequiredPassed: boolean;
    readonly passedTargets: readonly string[];
    readonly failedTargets: readonly string[];
    readonly unexecutedReasons: readonly string[];
  };
  readonly unityChecks: readonly RuntimeV2TerminalUnityCheckFact[];
  readonly playModeStatus: VerificationStatus;
  readonly contractChecks: readonly RuntimeV2TerminalContractCheckFact[];
  readonly manualChecklist: readonly RuntimeV2TerminalManualCheckFact[];
  readonly reviewLedger: RuntimeV2ReviewDispositionLedger;
  readonly hasPostApprovalGuidance: boolean;
  readonly latestMutationSequence: number;
  readonly allDeliveredAndVerified: boolean;
}

function markdownCode(value: string): string {
  const clean = value.trim().replace(/`/g, "");
  return clean ? `\`${clean}\`` : "";
}

function workspaceRelativeTarget(value: string, workspaceKey: string): string {
  const raw = value.trim();
  if (!raw) return "";
  const normalized = raw.replace(/\\/g, "/");
  const workspace = workspaceKey.replace(/\\/g, "/").replace(/\/+$/, "");
  if (workspace && normalized.startsWith(`${workspace}/`)) {
    return normalized.slice(workspace.length + 1);
  }
  return raw;
}

function approvedSequence(aggregate: TurnAggregateV1): number {
  for (let index = aggregate.events.length - 1; index >= 0; index -= 1) {
    const event = aggregate.events[index];
    if (event?.type === "work_plan.approved") return event.sequence;
  }
  return -1;
}

function uniqueOrderedPaths(paths: readonly string[]): readonly string[] {
  const seen: string[] = [];
  for (const candidate of paths) {
    const clean = candidate.trim();
    if (!clean) continue;
    if (!seen.some((item) => workspacePathsReferToSameFile(item, clean))) {
      seen.push(clean);
    }
  }
  return seen;
}

const terminalFactsCache = new WeakMap<TurnAggregateV1, RuntimeV2TerminalAcceptanceFacts>();

// Discovery, a compiler pass, or a successful unrelated shell command cannot
// attest Play Mode. Only use executed checks from the current version boundary.
function playModeVerdict(
  state: TurnAggregateV1,
  current: readonly Extract<RuntimeV2Event, { type: "validation.completed" }>[],
  declared: readonly RuntimeV2TerminalContractCheckFact[],
): VerificationStatus {
  if (!current.length) return "not_run";
  const commands = scheduledCommandsByKey(state);
  const suites = new Set<string>();
  const attempts = [...current].reverse().filter(event => {
    const command = commands.get(event.idempotencyKey);
    if (!event.authority || event.run.runId !== state.run?.identity.runId ||
        command?.kind !== "execute_validation" || command.payload.toolName !== "run_command") return false;
    const text = String((command.payload.arguments as { command?: string })?.command || "");
    const invocation = unityValidationInvocation(text);
    if (!invocation || invocation.kind === "recompile" ||
        canonicalJson(command.payload.validationAuthority) !== canonicalJson(event.authority)) return false;
    const args = unityCommandArguments(text);
    if (invocation.kind === "batch" && !args?.some((arg, i) =>
      /^(--mode|-testplatform)$/i.test(arg) && args[i + 1]?.toLowerCase() === "playmode")) return false;
    const key = canonicalJson([command.payload.arguments, event.authority.contractSlot]);
    if (suites.has(key)) return false;
    suites.add(key);
    return true;
  });
  if (!attempts.length) return "not_run";
  if (declared.length ? declared.some(check => check.status === "failed") : attempts.some(event => !event.passed)) return "failed";
  if (declared.some(check => check.status !== "passed") || !runtimeV2UnityPlayModeCovered(state)) return "unverified";
  return attempts.every(event => event.passed && !event.failureKind && event.evidence.some(item => item.kind === "validation") &&
    !unityValidationHasObservedDrift(state, event.validatedMutationVersions ?? [])) ? "passed" : "unverified";
}

export function deriveRuntimeV2TerminalAcceptanceFacts(
  aggregate: TurnAggregateV1,
): RuntimeV2TerminalAcceptanceFacts {
  const cached = terminalFactsCache.get(aggregate);
  if (cached) return cached;

  const plan = aggregate.sealedWorkPlan;
  const hasApprovedWorkPlan =
    aggregate.strategy === "plan" &&
    aggregate.workPlan?.status === "approved" &&
    !!plan;
  const approvedSeq = approvedSequence(aggregate);
  const continuation = approvedRuntimeV2PlanContinuation(aggregate.events);
  const coverage = hasApprovedWorkPlan
    ? deriveRuntimeV2PlanExecutionCoverage(aggregate)
    : null;
  const executionContract = !hasApprovedWorkPlan && aggregate.strategy === "execute"
    ? deriveRuntimeV2ExecutionContract(aggregate)
    : null;
  const hasExecutionContract = Boolean(executionContract);
  const contractCoverage = executionContract
    ? runtimeV2DirectExecuteContractCoverage(aggregate)
    : null;

  const rawMutationReceipts = runtimeV2WorkspaceChangeReceipts(aggregate);
  const relevantMutations = hasApprovedWorkPlan && approvedSeq >= 0
    ? rawMutationReceipts.filter((event) => event.sequence > approvedSeq)
    : rawMutationReceipts;
  const latestMutationSequence = relevantMutations.reduce(
    (max, event) => Math.max(max, event.sequence),
    hasApprovedWorkPlan ? Math.max(0, approvedSeq) : 0,
  );

  const deliveredFiles = uniqueOrderedPaths([
    ...runtimeV2DeliveredWorkspacePaths(aggregate, hasApprovedWorkPlan ? approvedSeq : -1),
    ...(continuation?.continuation.carriedTargets.map((item) =>
      workspaceRelativeTarget(item.target, aggregate.turn.workspaceKey),
    ) || []),
  ]);

  const plannedTargets = coverage
    ? coverage.plannedMutationTargets.map((target) =>
        workspaceRelativeTarget(target, aggregate.turn.workspaceKey),
      )
    : executionContract
      ? uniqueOrderedPaths(
          runtimeV2ExecutionContractMutationTargets(executionContract).map((target) =>
            workspaceRelativeTarget(target, aggregate.turn.workspaceKey),
          ),
        )
      : [];
  const missingTargets = coverage
    ? coverage.missingMutationTargets.map((target) =>
        workspaceRelativeTarget(target, aggregate.turn.workspaceKey),
      )
    : contractCoverage
      ? uniqueOrderedPaths(
          contractCoverage.pendingTargets.map((target) =>
            workspaceRelativeTarget(target, aggregate.turn.workspaceKey),
          ),
        )
      : [];

  const executableSteps = hasApprovedWorkPlan && plan
    ? plan.draft.steps.filter((step) => step.operation !== "preserve")
    : [];
  const totalExecutableStepCount = executableSteps.length;
  const completedStepCount = hasApprovedWorkPlan && coverage
    ? plan!.draft.steps.filter(
        (step, index) => step.operation !== "preserve" && coverage.completedStepIndexes.includes(index),
      ).length
    : 0;

  const allValidationAttempts = aggregate.events.filter(
    (event): event is Extract<RuntimeV2Event, { type: "validation.completed" }> =>
      isRuntimeV2ValidationAttempt(event) && (!hasApprovedWorkPlan || event.sequence > approvedSeq),
  );
  const currentValidations = allValidationAttempts.filter((event) =>
    event.sequence > latestMutationSequence &&
    runtimeV2ValidationBoundaryMatchesCurrent({
      aggregate,
      targetPaths: event.authority?.targetPaths || deliveredFiles,
      mutationBoundarySequence: event.mutationBoundarySequence,
      validatedMutationVersions: event.validatedMutationVersions,
    }),
  );
  const currentPassed = currentValidations.filter((event) => event.passed);
  const currentFailed = currentValidations.filter((event) => !event.passed);
  const passedTargets = [...new Set(
    currentPassed.map((event) => event.presentation?.target?.trim() || "").filter(Boolean),
  )];
  const failedTargets = [...new Set(
    currentFailed.map((event) => event.presentation?.target?.trim() || "").filter(Boolean),
  )];

  const attempts = executionContract ? runtimeV2ContractValidationAttempts(aggregate, executionContract) : undefined;
  const contractChecks = executionContract && contractCoverage
    ? runtimeV2ExecutionContractSlots(executionContract).map(({ index, check, slotId }): RuntimeV2TerminalContractCheckFact => {
        const attempt = attempts?.get(slotId);
        const desktopNotRequested = check.kind === "desktop" && !aggregate.objective.desktopValidationRequested;
        const status = desktopNotRequested ? "not_executed"
          : !contractCoverage.missingValidationIndexes.includes(index) ? "passed"
          : attempt && isRuntimeV2ValidationAttempt(attempt) ? (attempt.passed ? "unverified" : "failed")
          : "not_executed";
        return {
          expectedOutcome: check.expectedOutcome,
          status,
          ...(status !== "passed" && {
            reasonCode: desktopNotRequested ? "desktop_validation_not_requested" : attempt?.failureReasonCode,
            detail: attempt?.passed ? undefined : attempt?.presentation?.observationSummary,
          }),
        };
      })
    : [];

  const unityChecks: RuntimeV2TerminalUnityCheckFact[] = [];
  const compilationFallback = runtimeV2UnityCompilationValidationFallback(aggregate);
  for (const check of [deriveUnityCompilation(aggregate), deriveUnityShaderImport(aggregate)]) {
    if (!check) continue;
    const result = check.receipt?.result;
    const drifted = (result?.status === "passed" || result?.status === "failed") && unityValidationHasObservedDrift(aggregate,
      deriveRuntimeV2ValidationBoundary(aggregate, check.targets).validatedMutationVersions);
    const status = drifted ? "pending" : result?.status ?? "pending";
    let compilerChecks: RuntimeV2TerminalUnityCheckFact["compilerChecks"];
    if (check.kind === "csharp" && result?.source === "dotnet_roslyn") {
      const editor = compilationFallback ?? latestScopedUnityValidation(aggregate, true);
      compilerChecks = {
        dotnet: status === "project_fragment" ? "not_run" : status === "passed" || status === "failed" ? status : "unverified",
        editor: !editor ? "not_run" : !editor.passed ? "failed"
          : !editor.failureKind && editor.evidence.some(item => item.kind === "validation") ? "passed" : "unverified",
        location: status === "failed" ? unityCompilerLocation(result) : "",
        origin: result.diagnostics?.[0]?.origin,
      };
    }
    if (check.kind === "csharp" && compilationFallback) {
      unityChecks.push({ kind: check.kind, status: "passed", errorCount: null, targets: [...check.targets],
        verifiedByUnityValidation: true, compilerChecks });
      continue;
    }
    unityChecks.push({
      kind: check.kind,
      source: result?.source,
      compilerChecks,
      status,
      errorCount: result?.status === "passed" ? result.errorCount ?? 0 :
        result?.status === "failed" ? result.errorCount ?? null : null,
      targets: [...check.targets],
      ...(result?.status === "failed"
        ? { message: unityCompilationMessage(result) }
        : result?.message
          ? { message: result.message }
          : {}),
    });
  }

  const manualChecklist: RuntimeV2TerminalManualCheckFact[] = hasApprovedWorkPlan && plan
    ? plan.draft.validations
        .filter((validation) => !validation.required)
        .map((validation) => ({
          command: validation.command || "manual_verification",
          expectedOutcome: validation.expectedOutcome || validation.command || "manual_verification",
        }))
    : [];

  const requiredCount = coverage?.requiredValidationIndexes.length ?? executionContract?.validations.length ?? 0;
  const missingRequiredCount = coverage?.missingRequiredValidationIndexes.length ?? contractCoverage?.missingValidationIndexes.length ?? 0;
  const passedRequiredCount = coverage?.passedRequiredValidationIndexes.length ?? requiredCount - missingRequiredCount;
  // Attempt counts are historical. A re-run can resolve a failure, and
  // a successful file check can still leave another delivered file unchecked.
  const directVerdict = !hasExecutionContract && aggregate.strategy === "execute" && deliveredFiles.length > 0 &&
    aggregate.objective.completionRequirement?.kind === "workspace_change"
    ? runtimeV2DirectExecuteReadyForConclusion(aggregate) : undefined;
  const allRequiredPassed = directVerdict ?? coverage?.allRequiredValidationsPassed ??
    (missingRequiredCount === 0 && currentFailed.length === 0);
  const unexecutedReasons: string[] = [];
  if ((hasApprovedWorkPlan || hasExecutionContract) && requiredCount > 0 && passedRequiredCount < requiredCount && allValidationAttempts.length === 0) {
    if (missingTargets.length > 0) {
      unexecutedReasons.push("pending_contract_targets");
    } else if (aggregate.terminalOutcome?.resultKind === "canceled" ||
               aggregate.events.some(event => event.type === "run.aborted" && event.run.runId === aggregate.run?.identity.runId)) {
      unexecutedReasons.push("canceled_before_validation");
    } else {
      unexecutedReasons.push("validation_not_run");
    }
  }
  const isManualVerification =
    hasApprovedWorkPlan &&
    requiredCount === 0 &&
    manualChecklist.length > 0;

  const reviewLedger = deriveRuntimeV2ReviewDispositionLedger(aggregate);
  const hasPostApprovalGuidance = hasApprovedWorkPlan &&
    (aggregate.events || []).some(
      (event) => event.type === "guidance.admitted" && event.sequence > approvedSeq,
    );

  const hasUnresolvedUnity = Boolean(unresolvedUnityEditorCheck(aggregate));
  const hasActiveSubagent = (aggregate.subagents || []).some(
    (job) => job.status === "queued" || job.status === "running",
  );
  const allDeliveredAndVerified = hasApprovedWorkPlan
    ? Boolean(
        coverage?.allMutationTargetsCovered &&
          coverage.allRequiredValidationsPassed &&
          currentFailed.length === 0 &&
          !hasUnresolvedUnity &&
          !hasActiveSubagent &&
          reviewLedger.pendingBlockingCount === 0 &&
          !reviewLedger.breaksAcceptance,
      )
    : hasExecutionContract
      ? runtimeV2DirectExecuteReadyForConclusion(aggregate) &&
        deliveredFiles.length > 0 &&
        currentFailed.length === 0 &&
        !hasUnresolvedUnity &&
        !hasActiveSubagent &&
        reviewLedger.pendingBlockingCount === 0 &&
        !reviewLedger.breaksAcceptance
      : deliveredFiles.length > 0 &&
        allRequiredPassed &&
        !hasUnresolvedUnity &&
        !hasActiveSubagent &&
        reviewLedger.pendingBlockingCount === 0 &&
        !reviewLedger.breaksAcceptance;

  const facts: RuntimeV2TerminalAcceptanceFacts = {
    hasApprovedWorkPlan,
    hasExecutionContract,
    isManualVerification,
    deliveredFiles,
    plannedTargets,
    missingTargets,
    completedStepCount,
    totalExecutableStepCount,
    automatedValidations: {
      totalCount: allValidationAttempts.length,
      currentPassedCount: currentPassed.length,
      currentFailedCount: currentFailed.length,
      requiredCount,
      passedRequiredCount,
      missingRequiredCount,
      allRequiredPassed,
      passedTargets,
      failedTargets,
      unexecutedReasons,
    },
    unityChecks,
    playModeStatus: playModeVerdict(aggregate, currentValidations,
      contractChecks.filter((_, index) => executionContract?.validations[index]?.kind === "unity_playmode")),
    contractChecks,
    manualChecklist,
    reviewLedger,
    hasPostApprovalGuidance,
    latestMutationSequence,
    allDeliveredAndVerified,
  };
  terminalFactsCache.set(aggregate, facts);
  return facts;
}

export function runtimeV2UnityVerificationStages(facts: RuntimeV2TerminalAcceptanceFacts, language: "zh" | "en") {
  const compile = facts.unityChecks.find(check => check.kind === "csharp" && check.status !== "not_unity_project");
  const checks = compile?.compilerChecks;
  if (!compile && facts.playModeStatus === "not_run") return [];
  const zh = language === "zh";
  const compilation = !compile || ["project_fragment", "deferred_closed", "pending"].includes(compile.status)
    ? "not_run" : compile.status === "passed" || compile.status === "failed" ? compile.status : "unverified";
  const labels = zh
    ? { passed: "通过", failed: "失败", unverified: "未确认", not_run: "未执行" }
    : { passed: "passed", failed: "failed", unverified: "unverified", not_run: "not run" };
  const origin = checks?.origin === "new" ? (zh ? "本轮新增" : "New in this turn")
    : checks?.origin === "preexisting" ? (zh ? "修改前已有" : "Pre-existing") : "";
  const stage = (id: string, name: string, status: VerificationStatus, detail = "") =>
    ({ id, name, status, label: labels[status], detail });
  return [
    stage("dotnet", zh ? ".NET C# 静态编译" : ".NET C# static compilation", checks?.dotnet ?? "not_run",
      checks?.location ? [checks.location, origin].filter(Boolean).join(" · ") : ""),
    stage("editor", zh ? "Unity Editor 验证" : "Unity Editor verification", checks?.editor ?? compilation),
    stage("playmode", "Play Mode", facts.playModeStatus),
  ];
}

function formatUnityCheckLine(
  check: RuntimeV2TerminalUnityCheckFact,
  language: "zh" | "en",
): string {
  const zh = language === "zh";
  if (check.kind === "csharp") {
    if (check.verifiedByUnityValidation) {
      return zh
        ? "- Unity 编译检查：当前文件版本已通过 Unity 项目验证。"
        : "- Unity compilation check: Unity project validation passed for the current file revisions.";
    }
    switch (check.status) {
      case "not_unity_project":
        return zh
          ? "- Unity 编译检查：当前目录不适用 Unity 编译检查。"
          : "- Unity compilation check: Unity compilation check not applicable to this directory.";
      case "project_fragment":
        return zh
          ? "- Unity 编译检查：工作区包含 Unity 源码，缺少完整 Unity 项目，编译未执行。"
          : "- Unity compilation check: the workspace contains Unity source and lacks a complete project. Compilation did not run.";
      case "passed":
        return zh
          ? "- Unity 编译检查：C# 编译通过。"
          : "- Unity compilation check: C# compilation passed.";
      case "failed":
        return zh
          ? `- Unity 编译检查：C# 编译存在错误${check.errorCount ? `（${check.errorCount} 个）` : ""}${check.message ? `（${check.message}）` : ""}。`
          : `- Unity compilation check: C# compilation failed${check.errorCount ? ` (${check.errorCount} error(s))` : ""}${check.message ? ` (${check.message})` : ""}.`;
      case "unavailable":
      case "deferred_closed":
      case "pending":
        return zh
          ? "- Unity 编译检查：待 Unity Editor 或编译器验证。"
          : "- Unity compilation check: pending Unity Editor or compiler verification.";
    }
  }
  switch (check.status) {
    case "not_unity_project":
      return zh
        ? "- Unity Shader 导入检查：当前目录不适用 Unity 编译检查。"
        : "- Unity shader import check: Unity compilation check not applicable to this directory.";
    case "project_fragment":
      return zh
        ? "- Unity Shader 导入检查：缺少完整 Unity 项目，导入未执行。"
        : "- Unity shader import check: the workspace lacks a complete project. Import did not run.";
    case "passed":
      return zh
        ? "- Unity Shader 导入检查：Shader 导入通过。"
        : "- Unity shader import check: passed.";
    case "failed":
      return zh
        ? `- Unity Shader 导入检查：存在错误${check.message ? `（${check.message}）` : ""}。`
        : `- Unity shader import check: failed${check.message ? ` (${check.message})` : ""}.`;
    case "unavailable":
    case "deferred_closed":
    case "pending":
      return zh
        ? "- Unity Shader 导入检查：待 Unity Editor 验证。"
        : "- Unity shader import check: pending Unity Editor verification.";
  }
}

export function renderRuntimeV2AcceptanceSection(
  facts: RuntimeV2TerminalAcceptanceFacts,
  language: "zh" | "en" = "zh",
  reason?: string,
): string {
  const zh = language === "zh";
  const lines: string[] = [];

  if (facts.deliveredFiles.length > 0) {
    const fileList = facts.deliveredFiles.map(markdownCode).filter(Boolean).join(zh ? "、" : ", ");
    lines.push(
      zh
        ? `- 实际交付文件（${facts.deliveredFiles.length} 个）：${fileList}`
        : `- Delivered files (${facts.deliveredFiles.length}): ${fileList}`,
    );
  } else {
    lines.push(
      zh
        ? "- 实际交付文件：本轮没有已提交的文件修改。"
        : "- Delivered files: no committed file changes in this turn.",
    );
  }

  if (facts.missingTargets.length > 0) {
    const missingList = facts.missingTargets.map(markdownCode).filter(Boolean).join(zh ? "、" : ", ");
    const contractMissing = facts.hasExecutionContract && !facts.hasApprovedWorkPlan;
    lines.push(
      zh
        ? `- ${contractMissing ? "尚未交付的契约目标" : "尚未交付的计划目标"}（${facts.missingTargets.length} 个）：${missingList}`
        : `- ${contractMissing ? "Remaining contract targets" : "Missing planned targets"} (${facts.missingTargets.length}): ${missingList}`,
    );
  }

  const auto = facts.automatedValidations;
  const formatUnexecutedReason = (code: string) => {
    if (code === "pending_contract_targets") {
      return zh
        ? `仍有 ${facts.missingTargets.length} 个契约目标未完成，在进入自动验收前已结束/取消`
        : `${facts.missingTargets.length} contract target(s) remained pending before automatic validation`;
    }
    if (code === "canceled_before_validation") {
      return zh ? "用户已在验收执行前取消" : "canceled by user before validation ran";
    }
    return zh ? "必需验收未执行" : "required validation did not run";
  };
  if (auto.totalCount > 0) {
    if (auto.requiredCount > 0) {
      lines.push(
        zh
          ? `- 最新修改后的自动验证：必选检查 ${auto.passedRequiredCount}/${auto.requiredCount} 通过（当前边界通过 ${auto.currentPassedCount} 次，未通过 ${auto.currentFailedCount} 次，累计执行 ${auto.totalCount} 次）。`
          : `- Automated checks after latest change: ${auto.passedRequiredCount}/${auto.requiredCount} required passed (${auto.currentPassedCount} passed, ${auto.currentFailedCount} failed at current boundary; ${auto.totalCount} total runs).`,
      );
    } else {
      lines.push(
        zh
          ? `- 最新修改后的自动验证：当前边界通过 ${auto.currentPassedCount} 次，未通过 ${auto.currentFailedCount} 次（累计执行 ${auto.totalCount} 次）。`
          : `- Automated checks after latest change: ${auto.currentPassedCount} passed, ${auto.currentFailedCount} failed at current boundary (${auto.totalCount} total runs).`,
      );
    }
  } else if (facts.isManualVerification) {
    lines.push(
      zh
        ? "- 自动测试：未运行（最新修改后的自动验证 0 次通过；已确认采用人工 / 外部验证，文件交付完成，人工验收待办）。"
        : "- Automated checks after latest change: 0 passed (manual / external verification confirmed; file delivery complete, manual acceptance pending).",
    );
  } else if ((facts.hasApprovedWorkPlan || facts.hasExecutionContract) && auto.requiredCount > 0) {
    const reasonText = auto.unexecutedReasons.map(formatUnexecutedReason).filter(Boolean).join(zh ? "；" : "; ");
    lines.push(
      zh
        ? `- 最新修改后的自动验证：0 次通过（必选检查 0/${auto.requiredCount} 完成${reasonText ? `；未运行原因：${reasonText}` : ""}）。`
        : `- Automated checks after latest change: 0 passed (0/${auto.requiredCount} required completed${reasonText ? `; reason: ${reasonText}` : ""}).`,
    );
  } else {
    lines.push(
      zh
        ? "- 最新修改后的自动验证：0 次通过。"
        : "- Automated checks after latest change: 0 passed.",
    );
  }

  if (facts.contractChecks.length) {
    const statuses = zh
      ? { passed: "通过", failed: "执行失败", not_executed: "未执行", unverified: "缺少当前版本的有效回执" }
      : { passed: "Passed", failed: "Failed", not_executed: "Not run", unverified: "Missing a valid current receipt" };
    const checks = facts.contractChecks.map(check => {
      const reason = check.reasonCode === "desktop_validation_not_requested"
        ? (zh ? "本轮未要求真实桌面验证" : "Real desktop validation was not requested")
        : describeWorkspaceToolFailure(check.reasonCode, language)?.cardMessage || check.detail;
      const detail = reason?.trim().replace(/\s+/g, " ").slice(0, 400);
      return `  - ${check.expectedOutcome.replace(/\s+/g, " ")} · ${statuses[check.status]}${detail ? ` · ${detail}` : ""}`;
    });
    lines.push(`${zh ? "- 当前契约验收清单" : "- Current contract checks"}\n${checks.join("\n")}`);
  }

  for (const unity of facts.unityChecks) {
    if (unity.compilerChecks && unity.status !== "project_fragment" && unity.status !== "not_unity_project") {
      const stages = runtimeV2UnityVerificationStages(facts, language);
      const summary = stages.map(stage => `${stage.name} ${stage.label}`).join(" · ");
      lines.push(`- ${summary}`);
      for (const stage of stages) if (stage.detail) lines.push(`  - ${markdownCode(stage.detail)}`);
    } else {
      lines.push(formatUnityCheckLine(unity, language));
    }
  }

  if (facts.manualChecklist.length > 0) {
    lines.push(
      zh
        ? `- 待你人工验收清单：\n${facts.manualChecklist.map((item) => `  - ${item.expectedOutcome}`).join("\n")}`
        : `- Manual verification checklist:\n${facts.manualChecklist.map((item) => `  - ${item.expectedOutcome}`).join("\n")}`,
    );
  }

  const review = facts.reviewLedger;
  if (review.reviewJobCount > 0 || review.findings.length > 0) {
    lines.push(
      zh
        ? `- 审查处置账本：送达 ${review.reviewDeliveredCount} 份，采纳 ${review.reviewAdoptedCount} 份，已修复 ${review.repairedFindings.length} 项，已证伪 ${review.falsifiedFindings.length} 项，待处理/遗留 ${review.unresolvedFindings.length} 项。`
        : `- Review ledger: ${review.reviewDeliveredCount} delivered, ${review.reviewAdoptedCount} adopted, ${review.repairedFindings.length} repaired, ${review.falsifiedFindings.length} falsified, ${review.unresolvedFindings.length} unresolved.`,
    );
    if (review.unresolvedFindings.length > 0) {
      lines.push(
        zh
          ? `- 未解决审查发现：\n${review.unresolvedFindings.map((item) => `  - [${item.findingId}] ${item.statement}${item.dispositionSummary ? `（${item.dispositionSummary}）` : ""}`).join("\n")}`
          : `- Unresolved review findings:\n${review.unresolvedFindings.map((item) => `  - [${item.findingId}] ${item.statement}${item.dispositionSummary ? ` (${item.dispositionSummary})` : ""}`).join("\n")}`,
      );
    }
  }

  if (reason && !/^[a-z][a-z0-9_:-]*$/.test(reason)) {
    lines.push(`- ${reason}`);
  }
  return lines.join("\n");
}

function deterministicHeader(
  facts: RuntimeV2TerminalAcceptanceFacts,
  resultKind: RuntimeV2ResultKind,
  language: "zh" | "en",
): string {
  const zh = language === "zh";
  if (resultKind === "success" && facts.isManualVerification) {
    return zh ? "### 文件交付完成，人工验收待办" : "### File delivery complete, manual acceptance pending";
  }
  if (resultKind === "success") {
    return zh ? "### 已完成" : "### Completed";
  }
  if (resultKind === "partial") {
    return zh ? "### 部分完成" : "### Partially completed";
  }
  if (resultKind === "blocked") {
    return zh ? "### 已阻塞" : "### Blocked";
  }
  if (resultKind === "canceled") {
    return zh ? "### 已取消" : "### Canceled";
  }
  return zh ? "### 执行失败" : "### Failed";
}

export function buildRuntimeV2DeterministicPlanSummary(
  aggregate: TurnAggregateV1,
  facts: RuntimeV2TerminalAcceptanceFacts,
  resultKind: RuntimeV2ResultKind,
  reason: string,
  language: "zh" | "en" = "zh",
): string {
  const zh = language === "zh";
  const planTitle = aggregate.sealedWorkPlan?.draft.objective?.trim();
  const titleLine = deterministicHeader(facts, resultKind, language);
  const introLine = planTitle
    ? zh
      ? `计划「${planTitle}」已完成执行汇总（计划步 ${facts.completedStepCount}/${facts.totalExecutableStepCount || facts.completedStepCount}）。`
      : `Execution summary for plan "${planTitle}" (${facts.completedStepCount}/${facts.totalExecutableStepCount || facts.completedStepCount} steps).`
    : "";
  const sectionTitle = zh ? "#### 验收与交付事实" : "#### Delivery & Acceptance Facts";
  const body = renderRuntimeV2AcceptanceSection(facts, language, reason);
  return [titleLine, introLine, sectionTitle, body].filter(Boolean).join("\n\n");
}

/** Skip the redundant `conclude` LLM request only for standard approved WorkPlan
 * execution when every target, validation, subagent, Unity check, and blocking
 * review finding is settled and no post-approval guidance requires model prose. */
export function canFinalizeApprovedWorkPlanWithoutModel(
  aggregate: TurnAggregateV1 | null | undefined,
): boolean {
  if (!aggregate || aggregate.strategy !== "plan" || !aggregate.sealedWorkPlan) {
    return false;
  }
  if (aggregate.workPlan?.status !== "approved" || !aggregate.planReviewCommit) {
    return false;
  }
  if ((aggregate.subagents || []).some((job) => job.status === "queued" || job.status === "running")) {
    return false;
  }
  const facts = deriveRuntimeV2TerminalAcceptanceFacts(aggregate);
  if (facts.hasPostApprovalGuidance) return false;
  if (facts.reviewLedger.pendingBlockingCount > 0) return false;
  if (aggregate.objective.completionRequirement?.kind === "requested_operation") return false;
  if (facts.reviewLedger.breaksAcceptance) return true;
  return facts.allDeliveredAndVerified;
}
