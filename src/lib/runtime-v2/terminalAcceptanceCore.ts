import { workspacePathsReferToSameFile } from "../workspacePaths";
import { canonicalJson } from "../canonicalJson";
import { unityCommandArguments, unityValidationInvocation } from "../unityValidation";
import type { TurnAggregateV1 } from "./aggregate";
import { verifiedDirectDocumentReadbackSequence } from "./documentReadback";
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
} from "./executeEvidence";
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
  runtimeV2ValidationHasObservedDrift,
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

export type VerificationStatus = "passed" | "failed" | "unverified" | "not_run";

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
  readonly documentReadbackVerified: boolean;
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
  readonly commandOperationVerified: boolean;
  readonly allDeliveredAndVerified: boolean;
}

export type RuntimeV2TerminalAcceptanceCore = Omit<
  RuntimeV2TerminalAcceptanceFacts,
  "commandOperationVerified"
>;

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

const terminalAcceptanceCoreCache = new WeakMap<TurnAggregateV1, RuntimeV2TerminalAcceptanceCore>();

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
    !runtimeV2ValidationHasObservedDrift(state, event.validatedMutationVersions ?? [])) ? "passed" : "unverified";
}

export function deriveRuntimeV2TerminalAcceptanceCore(
  aggregate: TurnAggregateV1,
): RuntimeV2TerminalAcceptanceCore {
  const cached = terminalAcceptanceCoreCache.get(aggregate);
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
        const desktopNotRequested = check.kind === "desktop" && !aggregate.objective?.desktopValidationRequested;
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
    const drifted = (result?.status === "passed" || result?.status === "failed") && runtimeV2ValidationHasObservedDrift(aggregate,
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
    aggregate.objective?.completionRequirement?.kind === "workspace_change"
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

  const core: RuntimeV2TerminalAcceptanceCore = {
    documentReadbackVerified: verifiedDirectDocumentReadbackSequence(aggregate) >= 0,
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
  terminalAcceptanceCoreCache.set(aggregate, core);
  return core;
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
  if (aggregate.pendingToolCalls.length || aggregate.scheduledCommands.length ||
      aggregate.objective?.completionRequirement?.kind === "requested_operation") return false;
  const facts = deriveRuntimeV2TerminalAcceptanceCore(aggregate);
  if (facts.hasPostApprovalGuidance) return false;
  return facts.allDeliveredAndVerified;
}
