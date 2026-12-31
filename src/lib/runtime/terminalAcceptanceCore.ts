import { commandReproductions, type Reproduction } from "./commandReproduction";
import { isolatedTestHistory, type LocalCheck } from "./isolatedTest";
import { sameRuntimeV2File } from "./fileIdentity";
import { currentUnityEditorIssue } from "./unityEditorIssue";
import { canonicalJson } from "../canonicalJson";
import { analyzeValidationCommand } from "../validationContract";
import { unityCommandArguments, unityValidationInvocation } from "../unityValidation";
import type { TurnAggregateV1 } from "./aggregate";
import { verifiedDirectDocumentReadbackSequence } from "./documentReadback";
import { freshRuntimeV2PipelineConsoleSample, isRuntimeV2EditorDiagnosticRepair, sameRuntimeV2ConsoleEditor } from "./editorConsoleEvidence";
import type { RuntimeV2Event } from "./events";
import {
  deriveRuntimeV2ExecutionContract,
  runtimeV2ExecutionContractMutationTargets,
  runtimeV2ExecutionContractSlots,
  scheduledCommandsByKey,
} from "./executionContract";
import { runtimeV2ContractValidationAttempts } from "./executionContractCoverage";
import {
  checkedMutationTargets,
  directOutcomeCoverage,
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
  runtimeV2RequiresUnityCompilerEvidence,
  runtimeV2UnityCompilationValidationFallback,
  unityCompilerLocation,
  unityCompilationMessage,
  type UnityCompilationResult,
  unresolvedUnityEditorCheck,
  verifiedUnityConsoleRepair,
} from "./unityCompilation";
import { runtimeV2DeclaredUnityPlayModeSourceGaps, runtimeV2UnityPlayModeCovered, runtimeV2UnityPlayModeUnavailable } from "./unityPlayMode";
import { isDeniedIsolatedProbe, isRuntimeV2ValidationAttempt } from "./validationAttempt";
import {
  deriveRuntimeV2ValidationBoundary,
  runtimeV2DeliveredWorkspacePaths,
  runtimeV2ValidationBoundaryMatchesCurrent,
  runtimeV2WorkspaceChangeReceipts,
  runtimeV2ValidationHasObservedDrift,
} from "./validationReceipt";

export interface RuntimeV2TerminalUnityCheckFact {
  readonly kind: "csharp" | "shader_import";
  readonly availability?: UnityCompilationResult["availability"];
  readonly missingPackage?: UnityCompilationResult["missingPackage"];
  readonly editorIssue?: ReturnType<typeof currentUnityEditorIssue>;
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
  readonly executed?: { readonly kind: "files" } | {
    readonly kind: "command"; readonly name?: string; readonly exitedZero: boolean;
  };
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
  readonly isolatedTests: readonly LocalCheck[];
  readonly deniedIsolatedProbes?: number;
  readonly automatedValidations: {
    readonly reproductions?: readonly Reproduction[];
    readonly totalCount: number;
    readonly standaloneNonzeroExitCount?: number;
    readonly currentPassedCount: number;
    readonly unscopedPassedCount?: number;
    readonly staticChecksOnly?: readonly ("build" | "typecheck" | "lint" | "check")[];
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
  readonly consoleObservation?: ReturnType<typeof latestUnityConsoleObservation>;
  readonly consoleRepairPending?: boolean;
  readonly behaviorCheckPending?: boolean;
  readonly editorRequired?: boolean;
  readonly commandOperationPending?: boolean;
  readonly playModeStatus: VerificationStatus;
  readonly playModeRequired?: boolean;
  readonly playModeIssue?: string;
  readonly editorExcluded?: boolean;
  readonly contractChecks: readonly RuntimeV2TerminalContractCheckFact[];
  readonly outcomeChecks?: ReturnType<typeof directOutcomeCoverage>;
  readonly frameWithoutRenderCheck?: boolean;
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
    if (!seen.some((item) => sameRuntimeV2File(item, clean))) {
      seen.push(clean);
    }
  }
  return seen;
}

const terminalAcceptanceCoreCache = new WeakMap<TurnAggregateV1, RuntimeV2TerminalAcceptanceCore>();

/** An observation can describe the Console at the time of the check. It has
 * no authority to validate a file revision, a compilation or runtime behavior. */
function latestUnityConsoleObservation(
  state: TurnAggregateV1, boundary: number, playMode?: Extract<RuntimeV2Event, { type: "validation.completed" }>,
) {
  const events = state.events;
  const run = state.run?.identity;
  const mutationAt = events[boundary]?.at;
  if (!run || mutationAt === undefined) return;
  const checks = [deriveUnityCompilation(state), deriveUnityShaderImport(state)];
  const receipts = checks.flatMap(check => check?.receipt && check.receipt.sequence > boundary &&
    check.receipt.result.source !== "dotnet_roslyn" ? [check.receipt] : []);
  const last = receipts.sort((a, b) => b.sequence - a.sequence)[0];
  const compiler = last?.result;
  if (checks.some(check => check?.receipt?.result.projectRoot && check.receipt.result.projectRoot !== ".")) return;
  const consoles = events.filter((event): event is Extract<RuntimeV2Event, { type: "tool.completed" }> =>
    event.type === "tool.completed" && event.run.runId === run.runId && event.run.attemptId === run.attemptId &&
    !!event.editorConsole && event.status === "succeeded" && event.receiptOrigin !== "replayed");
  const latest = consoles[consoles.length - 1];
  const before = consoles.reverse().find(event => event.sequence < boundary)?.editorConsole;
  const after = latest && latest.sequence > Math.max(last?.sequence ?? boundary, playMode?.sequence ?? -1)
    ? latest.editorConsole : undefined;
  const tested = playMode && playMode.sequence > (last?.sequence ?? boundary);
  const embedded = !after && compiler?.editor === "connected" && compiler.editorVersion && compiler.editorPid
    ? (tested ? playMode.postPlayModeConsole : compiler.postCompileConsole) : undefined;
  if (!after && !embedded) return;
  const binding = after ?? { instanceId: compiler!.editorInstanceId ?? "", editorPid: compiler!.editorPid!,
    editorVersion: compiler!.editorVersion! };
  if (before && !sameRuntimeV2ConsoleEditor(before, binding) ||
      compiler?.editorPid && (compiler.editorPid !== binding.editorPid || compiler.editorVersion !== binding.editorVersion)) return;
  const pipeline = after?.pipeline;
  const live = freshRuntimeV2PipelineConsoleSample(pipeline?.live ?? embedded);
  const since = after && tested ? playMode.at : (after || tested) && last ? events[last.sequence]?.at ?? mutationAt : mutationAt;
  const cli = after?.instanceId.startsWith("unity-cli:");
  const official = after?.instanceId.startsWith("unity-official-mcp:");
  if (live) {
    if (!binding.editorPid || !Number.isSafeInteger(binding.editorPid) || binding.editorPid <= 0 || !binding.editorVersion ||
        live.sampledAt < since || live.sampledAt <= (before?.pipeline?.live?.sampledAt ?? -1) ||
        !Number.isSafeInteger(live.errors) || live.errors < 0 || typeof live.compilationFailed !== "boolean") return;
  } else if (cli || official || pipeline || !after?.complete) return;
  const retained = pipeline?.retainedErrors;
  const codes = after?.retainedDiagnostics?.flatMap(item => item.code && /^CS\d+$/.test(item.code) ? [item.code] : []);
  return {
    source: cli ? "cli" as const : official ? "official_mcp" as const : after ? "mcp" as const : undefined,
    errors: live?.errors ?? after!.diagnostics.length,
    compilationFailed: live?.compilationFailed,
    retainedErrors: retained && Number.isSafeInteger(retained) && retained > 0 ? retained : undefined,
    retainedCodes: [...new Set(codes)].slice(0, 3),
  };
}

// Describe the scope of current passes using the scheduled validators. The
// number of runs and the model's description cannot establish test coverage.
function staticChecksOnly(
  state: TurnAggregateV1,
  passed: readonly Extract<RuntimeV2Event, { type: "validation.completed" }>[],
) {
  if (!passed.length) return;
  const commands = scheduledCommandsByKey(state);
  const kinds = new Set<"build" | "typecheck" | "lint" | "check">();
  for (const event of passed) {
    const command = commands.get(event.idempotencyKey);
    if (command?.kind !== "execute_validation" || command.payload.toolName !== "run_command") return;
    const text = (command.payload.arguments as { command?: unknown })?.command;
    if (typeof text !== "string") return;
    const { spec } = analyzeValidationCommand(text);
    if (spec?.kind !== "finite_command") return;
    for (const { role, capability } of spec.segments) {
      if (role === "prelude" || role === "optional") continue;
      if (capability !== "build" && capability !== "typecheck" && capability !== "lint" && capability !== "check") return;
      kinds.add(capability);
    }
  }
  return kinds.size ? [...kinds] : undefined;
}

// Discovery, a compiler pass, or a successful unrelated shell command cannot
// attest Play Mode. Only use executed checks from the current version boundary.
function isPlayModeInvocation(text: string) {
  const invocation = unityValidationInvocation(text);
  if (!invocation || invocation.kind === "recompile") return false;
  const args = unityCommandArguments(text);
  return invocation.kind === "live_playmode" || !!args?.some((arg, i) =>
    /^(--mode|-testplatform)$/i.test(arg) && args[i + 1]?.toLowerCase() === "playmode");
}

function currentPlayModeAttempts(
  state: TurnAggregateV1,
  current: readonly Extract<RuntimeV2Event, { type: "validation.completed" }>[],
) {
  if (!current.length) return [];
  const commands = scheduledCommandsByKey(state);
  const suites = new Set<string>();
  return [...current].reverse().filter(event => {
    const command = commands.get(event.idempotencyKey);
    if (!event.authority || event.run.runId !== state.run?.identity.runId ||
        command?.kind !== "execute_validation" || command.payload.toolName !== "run_command") return false;
    const text = String((command.payload.arguments as { command?: string })?.command || "");
    if (!isPlayModeInvocation(text) ||
        canonicalJson(command.payload.validationAuthority) !== canonicalJson(event.authority)) return false;
    const key = canonicalJson([command.payload.arguments, event.authority.contractSlot]);
    if (suites.has(key)) return false;
    suites.add(key);
    return true;
  });
}

function playModeVerdict(
  state: TurnAggregateV1,
  attempts: ReturnType<typeof currentPlayModeAttempts>,
  declared: readonly RuntimeV2TerminalContractCheckFact[],
): VerificationStatus {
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
  const reproductions = commandReproductions(aggregate);
  const currentPassed = currentValidations.filter((event) => event.passed &&
    (event.authority?.kind !== "direct_execute" || checkedMutationTargets(aggregate, event).length));
  const unscopedPassedCount = currentValidations.filter(event => event.passed).length - currentPassed.length;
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
        // Expected outcomes are authored by the model. Label the actual
        // current receipt separately. Never promote arbitrary arguments,
        // inline code, or stdout into the trusted conclusion summary.
        let executed: RuntimeV2TerminalContractCheckFact["executed"];
        if (status === "passed" && attempt?.passed && isRuntimeV2ValidationAttempt(attempt)) {
          const receipt = attempt.presentation;
          if (check.fileAssertions && receipt?.toolName === "assert_workspace_files") {
            executed = { kind: "files" };
          } else if (check.command && receipt?.toolName === "run_command") {
            const name = receipt.target === check.command &&
              /^(?:[a-z][\w.-]{0,30} )?(?:run )?(?:test|check|lint|typecheck|build)$/i.test(check.command)
              ? check.command : undefined;
            executed = { kind: "command", name, exitedZero: /^exitCode: 0(?:\r?\n|$)/.test(receipt.message || "") };
          }
        }
        return {
          expectedOutcome: check.expectedOutcome,
          ...(executed && { executed }),
          status,
          ...(status !== "passed" && {
            reasonCode: desktopNotRequested ? "desktop_validation_not_requested" : attempt?.failureReasonCode,
            detail: attempt?.passed ? undefined : attempt?.presentation?.observationSummary,
          }),
        };
      })
    : [];

  const unityChecks: RuntimeV2TerminalUnityCheckFact[] = [];
  let unityDrifted = false;
  const compilationFallback = runtimeV2UnityCompilationValidationFallback(aggregate);
  for (const check of [deriveUnityCompilation(aggregate), deriveUnityShaderImport(aggregate)]) {
    if (!check) continue;
    const result = check.receipt?.result;
    const drifted = (result?.status === "passed" || result?.status === "failed") && runtimeV2ValidationHasObservedDrift(aggregate,
      deriveRuntimeV2ValidationBoundary(aggregate, check.targets).validatedMutationVersions);
    const status = drifted ? "pending" : result?.status ?? "pending";
    unityDrifted ||= drifted;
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
        verifiedByUnityValidation: true, compilerChecks, message: result?.message });
      continue;
    }
    unityChecks.push({
      kind: check.kind,
      source: result?.source,
      availability: result?.availability,
      missingPackage: result?.missingPackage,
      editorIssue: result?.projectRoot ? currentUnityEditorIssue(aggregate, result.projectRoot) : undefined,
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
  const outcomeChecks = directOutcomeCoverage(aggregate);
  const allRequiredPassed = outcomeChecks.every(check => !!check.evidenceId) &&
    (directVerdict ?? coverage?.allRequiredValidationsPassed ?? (missingRequiredCount === 0 && currentFailed.length === 0));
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

  const playModeChecks = contractChecks.filter((_, index) => executionContract?.validations[index]?.kind === "unity_playmode");
  const requirement = aggregate.objective?.completionRequirement;
  // A command-only request can have real exits without any file versions
  // to validate. Do not promote them into post-change acceptance evidence.
  const standaloneNonzeroExitCount = requirement?.kind === "requested_operation" && requirement.channel === "command" &&
    !hasApprovedWorkPlan && !hasExecutionContract && !rawMutationReceipts.length
    ? allValidationAttempts.filter(event => !event.passed && event.failureKind === "execution_failed" &&
      event.failureReasonCode === "command_exit_nonzero").length
    : 0;
  const consoleRepair = !!requirement && isRuntimeV2EditorDiagnosticRepair(aggregate);
  const verifiedRepair = consoleRepair ? verifiedUnityConsoleRepair(aggregate) : undefined;
  const playModeAttempts = currentPlayModeAttempts(aggregate, currentValidations);
  const playModeStatus = playModeVerdict(aggregate, playModeAttempts, playModeChecks);
  const unavailable = playModeStatus !== "passed" ? runtimeV2UnityPlayModeUnavailable(aggregate) : undefined;
  const playModeSources = playModeChecks.length && playModeStatus !== "passed"
    ? runtimeV2DeclaredUnityPlayModeSourceGaps(aggregate) : undefined;
  const playModeIssue = playModeChecks.find(check => check.reasonCode)?.reasonCode ??
    playModeAttempts.find(event => event.failureReasonCode)?.failureReasonCode ??
    (unavailable?.reason === "discovery" ? "unity_playmode_cases_unavailable" : unavailable?.reasonCode) ??
    (playModeSources?.changed.length ? "unity_playmode_workspace_changed" :
      playModeSources?.missing.length ? "unity_playmode_sources_unverified" : undefined);
  const core: RuntimeV2TerminalAcceptanceCore = {
    ...(outcomeChecks.length && { outcomeChecks }),
    ...(!outcomeChecks.some(check => check.requirement === "visual") &&
      currentValidations.some(event => event.observations?.captured) &&
      !currentPassed.some(event => event.observations?.rendered) && { frameWithoutRenderCheck: true }),
    documentReadbackVerified: verifiedDirectDocumentReadbackSequence(aggregate) >= 0,
    hasApprovedWorkPlan,
    hasExecutionContract,
    isManualVerification,
    deliveredFiles,
    plannedTargets,
    missingTargets,
    completedStepCount,
    totalExecutableStepCount,
    isolatedTests: isolatedTestHistory(aggregate),
    deniedIsolatedProbes: aggregate.events.filter(event =>
      event.type === "tool.completed" && isDeniedIsolatedProbe(event) && event.run.runId === aggregate.run?.identity.runId &&
      event.run.attemptId === aggregate.run?.identity.attemptId).length,
    automatedValidations: {
      ...(reproductions.length ? { reproductions } : {}),
      ...(unscopedPassedCount ? { unscopedPassedCount } : {}),
      totalCount: allValidationAttempts.length,
      ...(standaloneNonzeroExitCount ? { standaloneNonzeroExitCount } : {}),
      currentPassedCount: currentPassed.length,
      staticChecksOnly: reproductions.length ? undefined : staticChecksOnly(aggregate, currentPassed),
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
    consoleObservation: !unityDrifted && (unityChecks.length || consoleRepair)
      ? latestUnityConsoleObservation(aggregate, latestMutationSequence, playModeAttempts[0]) : undefined,
    consoleRepairPending: consoleRepair && !verifiedRepair,
    behaviorCheckPending: directVerdict === false && !currentPassed.length && !!(verifiedRepair?.requiresBehavioralValidation ||
      unityChecks.length && aggregate.objective?.acceptanceEvidenceRequirements?.some(item => item && item !== "static")),
    editorRequired: !!aggregate.objective && runtimeV2RequiresUnityCompilerEvidence(aggregate) || requirement?.kind === "workspace_change" &&
      !!(requirement.requireUnityEditor || requirement.waitForEditorVerification),
    editorExcluded: aggregate.objective?.completionRequirement?.kind === "workspace_change" &&
      !!aggregate.objective.completionRequirement.avoidUnityEditor,
    playModeRequired: !!unavailable || !runtimeV2UnityPlayModeCovered(aggregate) || !!executionContract?.validations.some(check =>
      check.kind === "unity_playmode" || isPlayModeInvocation(check.command || "")) ||
      !!(hasApprovedWorkPlan && plan?.draft.validations.some(check => check.required && isPlayModeInvocation(check.command || ""))),
    playModeIssue,
    playModeStatus: playModeIssue === "unity_playmode_console_unavailable" ? "unverified" : playModeStatus,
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
