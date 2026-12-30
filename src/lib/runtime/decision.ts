import { runtimeV2PendingGuidance } from "./guidance";
import { pendingVisualRepair } from "./visualRepair";
export type { RuntimeV2ProviderRecoveryPressure, RuntimeV2ProviderRecoveryWindow } from "./providerRecovery";
import { deriveRuntimeV2ProviderRecoveryPressure } from "./providerRecoveryWindow";
export { deriveRuntimeV2ProviderRecoveryPressure, deriveRuntimeV2ProviderRecoveryWindow } from "./providerRecoveryWindow";
import type { TurnAggregateV1 } from "./aggregate";
import { runtimeV2DelegationHints, runtimeV2DelegationRequiresProposal, runtimeV2OptionalDelegationProposal, type RuntimeV2ProactiveCollaboration } from "./collaborationDecision";
import { canReviewStaticUnityChanges, directUnityFailureForReport, nextUnityEditorCheck, requiresCurrentUnityCompilation, requiresUnityCorrection, unresolvedUnityEditorCheck, UNITY_COMPILE_PROJECT_TOOL } from "./unityCompilation";
import { repeatsUncertainEffect } from "./effectDispatch";
import { nextDirectValidationRetry } from "./validationRetry";
import { nextCSharpBaseline } from "./csharpCompilation";
import { nextRuntimeV2UnityRepairStep } from "./unityRepairLoop";
import { isRuntimeV2EditorDiagnosticRepair } from "./editorConsoleEvidence";
import { nextRuntimeV2UnityPlayModeValidation } from "./unityPlayMode";
import { analyzeValidationCommand } from "../validationContract";
import { deriveReadOnlyRecoveryWindow } from "./readOnlyProgress";
import { exhaustedRuntimeV2ResultKind, runtimeV2NaturalConclusionReady, unresolvedRuntimeV2WebAnswer } from "./completion";
import { RUNTIME_V2_PROVIDER_VISIBLE_TEXT_LIMIT, type RuntimeV2Command, type RuntimeV2ExecutionValidationAuthority, type RuntimeV2ResultKind } from "./contracts";
import { boundedCommand, makeCommand } from "./decisionCommand";
import { isRuntimeV2ValidationAttempt } from "./validationAttempt";
import { deriveRuntimeV2ExecutionContract } from "./executionContract";
import { optionalImplementationTargets } from "./planSubagentAuthorization";
import { directContractValidationAuthority, nextDirectContractValidation } from "./executionContractScheduling";
import { resolveRuntimeV2SubagentReferences, runtimeV2SubagentModelHandle, runtimeV2SubagentsForCurrentRun } from "./subagents";
import {
  implementationScopeGuidance,
  latestRejectedExecutionContract,
  nextAutomaticSubagent,
} from "./automaticSubagents";
import { nextAutomaticReview } from "./automaticReview";
import { shouldJoinVerifiedExecuteReads } from "./verifiedExecuteJoin";
import { exhaustedReasoningStop } from "./executionDeliveryProgress";
import { independentParentTask, newReviewPaths } from "./subagentParentWork";
import { deriveRuntimeV2PlanExecutionCoverage, resolveRuntimeV2PlanValidationScope, runtimeV2PlanValidationAuthority } from "./planExecution";
import { deriveRuntimeV2ReviewDispositionLedger } from "./reviewFindings";
import { hasPendingDirectExecutionWork, isRuntimeV2ValidationToolCall, runtimeV2DirectExecuteReadyForConclusion } from "./phaseTransition";
import { deriveRuntimeV2ValidationBoundary, latestRuntimeV2WorkspaceChange, resolveRuntimeV2DirectExecuteValidationAuthority } from "./validationReceipt";
import { PROVIDER_REQUEST_REJECTED } from "../providerRequestFailure";
import { PREPARED_WORKSPACE_READ_TOOLS } from "./workspaceReadPolicy";

export interface RuntimeV2DecisionInput {
  /**
   * This is supplied only by the store-side evidence gate. Provider prose is
   * never converted into this field inside the Runtime core.
   */
  readonly resultKind?: RuntimeV2ResultKind;
  readonly resultReason?: string;
  /** User-visible, provider-authored conclusion after the adapter has already
   * checked the structured evidence gate. It is presentation data only. */
  readonly finalMarkdown?: string;
  /** Admission-time collaboration policy, independent of a hard requirement. */
  readonly subagentPreference?:
    | "unspecified"
    | "forbidden"
    | "allowed"
    | "preferred";
  /** Provider-lane capacity after reserving one request for the parent. */
  readonly subagentCapacity?: number;
  readonly subagentCapacityReason?: import("../subagents").SubagentCapacityPolicy["subagentCapacityReason"];
  /** Whether the admitted parent/child provider requests can really overlap. */
  readonly subagentRequestMode?: "parallel" | "serialized";
  readonly proactiveCollaboration?: RuntimeV2ProactiveCollaboration;
  readonly settledSubagentJobIds?: readonly string[];
  readonly settledProactiveJobIds?: readonly string[];
  readonly checkUnityCompilation?: boolean;
  readonly unityProjectDetected?: boolean;
  readonly joinBeforeUserInput?: boolean;
  readonly projectValidationRecovery?: { readonly command: string; readonly manifestVersion: string; readonly manifestPath?: string };
  /** Supplied by the runner when verified work stalls only on checklist bookkeeping. */
  readonly forceConclude?: boolean;
}

function commaSeparatedValues(value: unknown): string[] {
  return String(value || "")
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function admittedMaxChildRuns(
  state: TurnAggregateV1,
  currentCapacity: number,
): number {
  const currentRunId = state.run?.identity.runId;
  let admittedMaximum = 0;
  let foundAdmission = false;
  for (const event of state.events) {
    if (
      event.type !== "command.scheduled" ||
      event.command.kind !== "request_model" ||
      event.command.run.runId !== currentRunId
    ) {
      continue;
    }
    const admitted = Number(event.command.payload.maxChildRuns);
    if (Number.isSafeInteger(admitted) && admitted >= 0) {
      admittedMaximum = Math.max(admittedMaximum, admitted);
      foundAdmission = true;
    }
  }
  return foundAdmission
    ? Math.max(admittedMaximum, currentCapacity)
    : currentCapacity;
}

function isSubagentSettledForJoin(
  job: { readonly id: string; readonly proactiveKey?: string },
  input: RuntimeV2DecisionInput,
): boolean {
  return Boolean(
    input.settledSubagentJobIds?.includes(job.id) ||
    (job.proactiveKey && input.settledProactiveJobIds?.includes(job.id)),
  );
}

// Before Plan approval the read-only planning protocol owns its investigations.
// Explicit user delegation retains its original requirement and receipt checks.
function automaticDelegation(state: TurnAggregateV1, input: RuntimeV2DecisionInput) {
  return input.subagentPreference === "preferred" && state.subagentRequirement !== "required" &&
    (state.strategy === "execute" || state.strategy === "analyze" ||
      state.strategy === "plan");
}

// An intake read can satisfy a scheduled model command locally. It cannot
// consume the first opportunity to explain delegation to the actual model.
function hasSeenCollaborationOffer(state: TurnAggregateV1): boolean {
  const offered = new Set<string>();
  for (const event of state.events) {
    if (!("run" in event) || event.run.runId !== state.run?.identity.runId ||
        event.run.attemptId !== state.run.identity.attemptId) continue;
    if (event.type === "command.scheduled" && event.command.kind === "request_model" &&
        event.command.payload.modelDelegationAllowed === true &&
        event.command.payload.mode !== "conclude") offered.add(event.command.idempotencyKey);
    if (event.type === "provider.responded" && !event.result.preparedWorkspaceRead &&
        event.result.delegationToolOffered !== false &&
        offered.has(event.idempotencyKey)) return true;
  }
  return false;
}

export function runtimeV2CollaborationPayload(
  state: TurnAggregateV1,
  input: RuntimeV2DecisionInput,
): Readonly<Record<string, unknown>> {
  const collaborationAllowed =
    state.subagentRequirement === "required" || input.subagentPreference === "allowed" ||
    input.subagentPreference === "preferred";
  const currentCapacity = Math.max(
    0,
    Math.floor(Number(input.subagentCapacity) || 0),
  );
  // Keep the legacy capacity observation for persisted-command compatibility.
  // It is not an admitted total task budget: queued jobs acquire the existing
  // model lane before any provider request can start.
  const maxChildRuns = admittedMaxChildRuns(state, currentCapacity);
  const maxActiveSubagents = currentCapacity;
  const runSubagents = runtimeV2SubagentsForCurrentRun(state);
  const activeJobs = runSubagents.filter((job) => job.status === "queued" || job.status === "running");
  const activeSubagents = activeJobs.map((job) => ({
    id: runtimeV2SubagentModelHandle(job),
    name: job.name || job.id,
    accessMode: job.accessMode || "read",
    objective: job.objective,
    allowedPaths: job.allowedPaths,
    ...(isSubagentSettledForJoin(job, input) ? { readyToCollect: true } : {}),
  }));
  const parentTask = activeJobs.length && input.subagentRequestMode === "parallel" && state.pendingToolCalls?.length === 0 &&
    !activeJobs.some(job => isSubagentSettledForJoin(job, input))
    ? independentParentTask(state, activeJobs, activeJobs) : undefined;
  const failedSubagents = runSubagents
    .filter((job) =>
      job.status === "failed" || job.status === "degraded"
    )
    .slice(-8)
    .map((job) => ({
      id: runtimeV2SubagentModelHandle(job),
      name: job.name || job.id,
      accessMode: job.accessMode || "read",
      objective: job.objective,
      status: job.status,
      summary: job.summary || "No structured report was committed.",
    }));
  const settledSubagentCount = runSubagents.filter(
    (job) => job.status !== "queued" && job.status !== "running",
  ).length;
  const allSubagentsSettled =
    runSubagents.length > 0 && activeSubagents.length === 0;
  const requiresProposal = runtimeV2DelegationRequiresProposal(input.subagentPreference, state.subagentRequirement);
  const opportunity = input.proactiveCollaboration;
  // Absence of a recommendation is not a capability denial. Persist the
  // distinction so a restored provider call keeps its original permission.
  const automatic = automaticDelegation(state, input);
  const deliveredReviews = automatic && activeJobs.length && settledSubagentCount && !state.pendingToolCalls?.length
    ? newReviewPaths(state, runSubagents) : [];
  // An automatic assignment and a model proposal share the same scheduler.
  // Keep version-bound automatic offers private, but absence of a runtime
  // candidate is exactly when the model can contribute a better split.
  const modelDelegationAllowed = requiresProposal && !!opportunity &&
    (!automatic || !("candidate" in opportunity)) &&
    currentCapacity > activeSubagents.length && input.subagentRequestMode !== "serialized" &&
    (!("reason" in opportunity) || opportunity.reason === "no_independent_scope");
  return {
    collaborationAllowed,
    collaborationRequired: state.subagentRequirement === "required",
    collaborationRequiresProposal: requiresProposal,
    ...(automatic ? {
      automaticDelegation: true,
      schedulingExplained: hasSeenCollaborationOffer(state),
    } : {}),
    ...(collaborationAllowed && currentCapacity === 0 && input.subagentCapacityReason
      ? { subagentCapacityReason: input.subagentCapacityReason } : {}),
    ...(requiresProposal ? { modelDelegationAllowed } : {}),
    ...(modelDelegationAllowed && optionalImplementationTargets(state).length ? { modelImplementationAllowed: true } : {}),
    collaborationPreferred:
      input.subagentPreference === "preferred",
    collaborationRequestMode:
      input.subagentRequestMode ||
      (currentCapacity > 0 ? "parallel" : "serialized"),
    collaborationAction:
      activeSubagents.length > 0
        ? "children_active"
        : "optional",
    ...((!modelDelegationAllowed && opportunity && "reason" in opportunity)
      ? { proactiveSkipReason: opportunity.reason }
      : {}),
    delegationHints: automatic ? [] : runtimeV2DelegationHints(input.proactiveCollaboration),
    ...(input.proactiveCollaboration && "sourceTargets" in input.proactiveCollaboration
      ? { delegationSourceTargets: [...input.proactiveCollaboration.sourceTargets].reverse()
          .sort((left, right) => Number(Boolean(left.parentOnly)) - Number(Boolean(right.parentOnly)))
          .map(({ path, id, parentOnly }) =>
          ({ path, id, ...(parentOnly ? { parentOnly } : {}) })) }
      : {}),
    activeSubagents,
    ...(parentTask ? { parentTask } : {}),
    ...(deliveredReviews.length ? { deliveredReviewPaths: deliveredReviews } : {}),
    failedSubagents,
    settledSubagentCount,
    allSubagentsSettled,
    maxActiveSubagents,
    maxChildRuns,
    // Explicitly requested jobs can queue. Optional proposals need spare
    // capacity, and the lane admits only as many streams as it can run.
    remainingSubagentCapacity: maxActiveSubagents,
  };
}

function executeReadyForConclusion(state: TurnAggregateV1): boolean {
  if (
    runtimeV2SubagentsForCurrentRun(state).some(
      (job) => job.status === "queued" || job.status === "running",
    )
  ) {
    return false;
  }
  if (deriveRuntimeV2ReviewDispositionLedger(state).pendingBlockingCount > 0) {
    return false;
  }
  const planCoverage = deriveRuntimeV2PlanExecutionCoverage(state);
  if (planCoverage) {
    return planCoverage.allMutationTargetsCovered &&
      planCoverage.allRequiredValidationsPassed;
  }
  // A passing intermediate check does not say that the provider has finished
  // the complete objective. Ordinary Execute keeps its action surface until
  // a natural final; explicit implementation contracts retain their boundary.
  if (state.strategy === "execute" && !deriveRuntimeV2ExecutionContract(state)) return false;
  return runtimeV2DirectExecuteReadyForConclusion(state);
}

/**
 * Source evidence is necessary authority for an edit, but it is not itself a
 * workspace effect. Keep this pressure active across additional reads until a
 * mutation commits. The provider still retains every safe read tool; this
 * durable fact only distinguishes "more evidence" from "objective advanced".
 */
export function deriveRuntimeV2EffectPressure(
  state: TurnAggregateV1,
): {
  readonly schemaVersion: "runtime-v2-effect-pressure.v1";
  readonly reason: "source_only_frontier";
  readonly mutationBoundarySequence: number;
  readonly sourceBoundarySequence: number;
  readonly latestSourceEvidenceId: string;
} | null {
  const mutationBoundarySequence = latestRuntimeV2WorkspaceChange(state)?.sequence ?? 0;
  let sourceBoundarySequence = 0;
  let latestSourceEvidenceId = "";

  for (const event of state.events) {
    if (
      event.sequence <= mutationBoundarySequence ||
      event.type !== "tool.completed" ||
      event.status !== "succeeded"
    ) {
      continue;
    }
    if (event.receiptOrigin === "replayed") continue;
    const source = [...event.evidence].reverse().find((evidence) =>
      evidence.kind === "source" && !!evidence.version
    );
    if (!source) continue;
    sourceBoundarySequence = event.sequence;
    latestSourceEvidenceId = source.id;
  }

  return sourceBoundarySequence > mutationBoundarySequence &&
      !!latestSourceEvidenceId
    ? {
        schemaVersion: "runtime-v2-effect-pressure.v1",
        reason: "source_only_frontier",
        mutationBoundarySequence,
        sourceBoundarySequence,
        latestSourceEvidenceId,
      }
    : null;
}

function executeModelRequest(
  state: TurnAggregateV1,
  input: RuntimeV2DecisionInput,
): RuntimeV2Command {
  const compilation = unresolvedUnityEditorCheck(state);
  const pendingContractTargets = hasPendingDirectExecutionWork(state);
  const contractedFragment = compilation?.result.status === "project_fragment" &&
    state.strategy === "execute" && !state.workPlan && Boolean(deriveRuntimeV2ExecutionContract(state));
  const correction = requiresUnityCorrection(state);
  const ready = !pendingContractTargets && !contractedFragment && !correction &&
    !runtimeV2PendingGuidance(state) && executeReadyForConclusion(state);
  const forcedConclude = input.forceConclude === true && !pendingContractTargets && !contractedFragment &&
    !correction && !runtimeV2PendingGuidance(state) && runtimeV2NaturalConclusionReady(state);
  // Keep the already-authorized tools available for an explicit, still
  // missing assignment while there is useful validation work to delegate.
  const pendingDelegation = state.strategy === "execute" && state.subagentRequirement === "required" &&
    !runtimeV2SubagentsForCurrentRun(state).length && (input.subagentCapacity ?? 0) > 0 &&
    input.subagentRequestMode !== "serialized" && !forcedConclude;
  const mode = (ready || forcedConclude) && !pendingDelegation && !canReviewStaticUnityChanges(state)
    ? "conclude"
    : !ready && state.phase === "validating" && !correction && !directUnityFailureForReport(state)
      ? "validate"
      : "execute";
  const effectPressure = mode === "execute"
    ? deriveRuntimeV2EffectPressure(state)
    : null;
  const recoveryPressure = mode === "execute" || mode === "validate"
    ? deriveRuntimeV2ProviderRecoveryPressure(state)
    : null;
  const web = recoveryPressure?.reason === "non_actionable_response" ? unresolvedRuntimeV2WebAnswer(state) : undefined;
  const autoParallel = automaticDelegation(state, input) &&
    input.subagentRequestMode === "parallel" &&
    (input.subagentCapacity ?? 0) > 0;
  const rejectedContract = mode === "execute" ? latestRejectedExecutionContract(state) : null;
  const candidateScopeStage = mode === "execute" && autoParallel
    ? implementationScopeGuidance(state, input.subagentCapacity ?? 0)
    : undefined;
  const implementationScopeStage = !recoveryPressure
    ? candidateScopeStage
    : recoveryPressure.reason === "tool_execution_failed" &&
        recoveryPressure.occurrence === 1 &&
        rejectedContract?.isImmediateFailure &&
        candidateScopeStage === "contract_retry"
      ? "contract_retry"
      : undefined;
  const contractRejectionRepair =
    mode === "execute" &&
    recoveryPressure?.reason === "tool_execution_failed" &&
    rejectedContract?.isImmediateFailure
      ? autoParallel && rejectedContract.multiScope
        ? rejectedContract.unreadTargets.length > 0
          ? "read_unread_then_retry"
          : implementationScopeStage === "contract_retry"
            ? "fix_and_resubmit"
            : undefined
        : !rejectedContract.multiScope
          ? "single_scope_optional"
          : undefined
      : undefined;
  return boundedCommand(state, "request_model", {
    mode,
    objective: state.objective.text,
    acceptanceCriteria: state.objective.acceptanceCriteria,
    evidenceIds: state.evidence.map((item) => item.id),
    ...(effectPressure ? { effectPressure } : {}),
    ...(web?.needsCorrection ? { webReadGap: web.gap } : {}),
    ...(implementationScopeStage ? { explainImplementationScope: true, implementationScopeStage } : {}),
    ...(contractRejectionRepair ? { contractRejectionRepair } : {}),
    ...(recoveryPressure ? { recoveryPressure } : {}),
    ...runtimeV2CollaborationPayload(state, input),
  });
}

function projectValidationRecoveryCommand(state: TurnAggregateV1, option: RuntimeV2DecisionInput["projectValidationRecovery"]): RuntimeV2Command | undefined {
  if (!option || state.strategy !== "execute" || state.workPlan || state.sealedWorkPlan ||
      deriveRuntimeV2ExecutionContract(state) || runtimeV2PendingGuidance(state) ||
      state.objective.acceptanceEvidenceRequirements?.includes("interaction") ||
      state.objective.capabilityRestrictions?.includes("workspace_read") || state.objective.approvalRequiredCapabilities?.includes("workspace_read") ||
      unresolvedUnityEditorCheck(state) || runtimeV2DirectExecuteReadyForConclusion(state) ||
      deriveRuntimeV2ProviderRecoveryPressure(state)?.reason !== "non_actionable_response") return;
  const spec = analyzeValidationCommand(option.command).spec;
  if (spec?.kind !== "finite_command" || spec.capability === "inline_assertion" ||
      state.objective.acceptanceEvidenceRequirements?.includes("behavioral") && spec.capability !== "test" ||
      !/^sha256-[a-f0-9]{64}$/.test(option.manifestVersion)) return;
  const { mutationBoundarySequence } = deriveRuntimeV2ValidationBoundary(state, []);
  if (!mutationBoundarySequence || state.events.some(event => event.sequence > mutationBoundarySequence &&
    "run" in event && event.run.runId === state.run?.identity.runId &&
    (event.type === "validation.completed" && isRuntimeV2ValidationAttempt(event) ||
      event.type === "command.scheduled" && event.command.payload.projectValidationManifestVersion))) return;
  const validationAuthority = resolveRuntimeV2DirectExecuteValidationAuthority({ aggregate: state,
    turnId: state.turn.turnId, objective: state.objective, validationId: `project-test:${mutationBoundarySequence}` });
  if (!validationAuthority) return;
  return boundedCommand(state, "execute_validation", {
    toolName: "run_command", arguments: { command: spec.command, description: "Run the applicable project check" },
    validationAuthority, projectValidationManifestVersion: option.manifestVersion,
    projectValidationManifestPath: option.manifestPath ?? "package.json",
  });
}

function finalJoinActiveSubagentsCommand(state: TurnAggregateV1, finishActiveReviews = false): RuntimeV2Command | null {
  const activeJobIds = runtimeV2SubagentsForCurrentRun(state)
    .filter((job) => job.status === "queued" || job.status === "running")
    .map((job) => job.id);
  return activeJobIds.length > 0
    ? boundedCommand(state, "join_subagents", { mode: "read_only", jobIds: activeJobIds, finalJoin: true,
        ...(finishActiveReviews && { finishActiveReviews: true }) })
    : null;
}

function runtimeV2UnityEditorCheckCommand(state: TurnAggregateV1, flush = false) {
  const compilation = nextUnityEditorCheck(state, { flush });
  return compilation ? boundedCommand(state, "execute_tool", {
    toolName: UNITY_COMPILE_PROJECT_TOOL,
    runtimeOwnedUnityCompile: true,
    editorCheckKind: compilation.kind,
    ...(compilation.importTargets ? { shaderImportTargets: compilation.importTargets } : {}),
    mutationSequence: compilation.sequence,
    target: compilation.targets.join(", "),
  }) : null;
}

const MAX_PARALLEL_WORKSPACE_READS = 4;

/** Only a contiguous prefix of one provider response is independent.
 * Keep the single-command API for replay, Plan, and sequential ports. */
export function concurrentReadPrefix(
  state: TurnAggregateV1, input: RuntimeV2DecisionInput, first: RuntimeV2Command,
): RuntimeV2Command[] {
  const commands: RuntimeV2Command[] = [];
  if (state.pendingToolCalls.length < 2 || state.recovery.exhausted || runtimeV2PendingGuidance(state) ||
      state.objective.capabilityRestrictions?.includes("workspace_read") ||
      state.objective.approvalRequiredCapabilities?.includes("workspace_read")) return commands;
  const ids = new Set<string>();
  for (const call of state.pendingToolCalls.slice(0, MAX_PARALLEL_WORKSPACE_READS)) {
    if (!PREPARED_WORKSPACE_READ_TOOLS.has(call.name) || !call.id || ids.has(call.id) ||
        call.boundEditorObservation || call.reusedReadReceiptDigest) break;
    const command = commands.length === 0 ? first : decideNextCommands({
      ...state, pendingToolCalls: state.pendingToolCalls.slice(commands.length),
    }, input)[0];
    if (command?.kind !== "execute_tool" || command.payload.toolCallId !== call.id ||
        command.payload.toolName !== call.name ||
        commands.some(other => other.idempotencyKey === command.idempotencyKey)) break;
    commands.push(command);
    ids.add(call.id);
  }
  return commands.length > 1 ? commands : [];
}

/**
 * Pure next-command policy. It never chooses an outcome from model prose and
 * it never hides an Execute tool because the current phase looks inconvenient.
 * A caller supplies a truthful success/error outcome only after its evidence
 * gate; bounded recovery may independently produce a partial conclusion.
 */
export function decideNextCommands(
  state: TurnAggregateV1,
  input: RuntimeV2DecisionInput = {},
): readonly RuntimeV2Command[] {
  let next = nextCommandCandidates(state, input);
  // Only replace a request the controller already needs. Checks, joins,
  // cancellation and newer guidance take precedence over presentation.
  if (next[0]?.kind === "request_model" && !runtimeV2PendingGuidance(state)) {
    const pending = pendingVisualRepair(state);
    if (pending && !pending.issue.retryable) {
      return nextCommandCandidates(state, {
        resultKind: "partial", resultReason: pending.issue.message,
        finalMarkdown: [pending.issue.message, pending.draft].join("\n\n"),
      });
    }
    if (pending) next = [boundedCommand(state, "request_model", {
      mode: state.strategy === "chat" || state.strategy === "analyze" ? state.strategy : "conclude",
      visualRepair: true, allowedToolNames: [], objective: state.objective.text,
      evidenceIds: state.evidence.map(item => item.id),
    })];
  }
  const candidate = next[0];
  // A runtime-owned check has no provider call to close. Give control back
  // instead of rescheduling the same unconfirmed side effect on every tick.
  if (!candidate || candidate.payload.toolCallId || !repeatsUncertainEffect(state, candidate)) return next;
  if (input.checkUnityCompilation) return [];
  if (input.resultKind || state.recovery.exhausted) return [makeCommand(state, "finalize_turn", {
    resultKind: state.evidence.some(item => item.kind === "mutation") ? "partial" : "blocked",
    resultReason: "effect_outcome_unknown",
  })];
  return [executeModelRequest(state, input)];
}

function nextCommandCandidates(
  state: TurnAggregateV1,
  input: RuntimeV2DecisionInput,
): readonly RuntimeV2Command[] {
  if (state.run?.status === "paused") return [];
  if (!state.run || state.run.status === "completed" || state.terminalOutcome) return [];
  if (state.scheduledCommands.length > 0) return [];
  if (input.joinBeforeUserInput) {
    const join = finalJoinActiveSubagentsCommand(state);
    return join ? [join] : [];
  }
  if (input.resultKind && input.resultReason) {
    if ((input.resultKind === "success" || input.resultKind === "partial") &&
      runtimeV2PendingGuidance(state) && !state.recovery.exhausted && !state.pendingToolCalls.length &&
      state.phase !== "finalizing" && state.phase !== "reviewing") {
      if (state.strategy === "execute" || state.workPlan?.status === "approved") return [executeModelRequest(state, input)];
      if (state.strategy === "chat" || state.strategy === "analyze") {
        return [boundedCommand(state, "request_model", {
          mode: state.strategy, toolExpectation: "optional",
          objective: state.objective.text, evidenceIds: state.evidence.map(item => item.id),
        })];
      }
    }
    const finalJoin = finalJoinActiveSubagentsCommand(state, state.strategy === "analyze" && input.resultKind === "success");
    if (finalJoin) return [finalJoin];
    if (input.resultKind === "success" || input.resultKind === "partial") {
      const check = runtimeV2UnityEditorCheckCommand(state, true);
      if (check) return [check];
    }
    return [makeCommand(state, "finalize_turn", {
      resultKind: input.resultKind,
      resultReason: input.resultReason,
      ...(typeof input.finalMarkdown === "string" && input.finalMarkdown.trim()
        ? { finalMarkdown: input.finalMarkdown.trim().slice(0, RUNTIME_V2_PROVIDER_VISIBLE_TEXT_LIMIT) }
        : {}),
    })];
  }
  if (state.recovery.exhausted) {
    const finalJoin = finalJoinActiveSubagentsCommand(state);
    if (finalJoin) return [finalJoin];
    const resultKind = state.recovery.exhausted.scope === "transport" && state.recovery.exhausted.reason !== PROVIDER_REQUEST_REJECTED
      ? "error" : exhaustedRuntimeV2ResultKind(state);
    if (resultKind === "partial") {
      const check = runtimeV2UnityEditorCheckCommand(state, true);
      if (check) return [check];
    }
    return [makeCommand(state, "finalize_turn", {
      resultKind,
      resultReason: state.recovery.exhausted.reason,
    })];
  }
  if (input.checkUnityCompilation) {
    const baseline = nextCSharpBaseline(state, input.unityProjectDetected === true);
    if (baseline) return [boundedCommand(state, "execute_tool", { ...baseline, target: baseline.targets.join(", ") || "." })];
    const check = runtimeV2UnityEditorCheckCommand(state, state.pendingToolCalls.some(isRuntimeV2ValidationToolCall));
    if (check) return [check];
    const repair = nextRuntimeV2UnityRepairStep(state);
    return repair ? [boundedCommand(state, "execute_tool", { ...repair, target: repair.sourcePaths.join(", ") })] : [];
  }
  if (state.pendingToolCalls.length > 0) {
    const toolCall = state.pendingToolCalls[0];
    // Regular validation batches already pass through the dedicated check
    // above. Console repairs need their bound observation before a recheck.
    if (requiresCurrentUnityCompilation(toolCall) && !isRuntimeV2EditorDiagnosticRepair(state)) {
      const check = runtimeV2UnityEditorCheckCommand(state, true);
      if (check) return [check];
    }
    if (toolCall.name === "spawn_subagent") {
      const collaboration = runtimeV2CollaborationPayload(state, input);
      const proposal = runtimeV2DelegationRequiresProposal(input.subagentPreference, state.subagentRequirement)
        ? runtimeV2OptionalDelegationProposal({ state, collaboration: input.proactiveCollaboration,
            toolCallId: toolCall.id, arguments: toolCall.arguments })
        : {};
      return [boundedCommand(state, "schedule_subagents", {
        toolCallId: toolCall.id,
        arguments: toolCall.arguments,
        maxActiveSubagents: collaboration.maxActiveSubagents,
        maxChildRuns: collaboration.maxChildRuns,
        collaborationRequestMode:
          collaboration.collaborationRequestMode,
        ...proposal,
      })];
    }
    if (toolCall.name === "wait_subagents") {
      const requested = [
        ...commaSeparatedValues(toolCall.arguments.subagent_ids),
        ...commaSeparatedValues(toolCall.arguments.collaboration_task_ids),
      ];
      const runSubagents = runtimeV2SubagentsForCurrentRun(state);
      const activeJobs = runSubagents
        .filter((job) => job.status === "queued" || job.status === "running");
      const settledJobs = runSubagents
        .filter((job) => job.status !== "queued" && job.status !== "running");
      const resolution = resolveRuntimeV2SubagentReferences({
        jobs: activeJobs,
        requested,
      });
      const alreadySettledJobIds: string[] = [];
      const unresolvedJobIds: string[] = [];
      for (const reference of resolution.unresolved) {
        const settledMatches = settledJobs.filter(
          (job) => job.id === reference || job.scopeKey === reference,
        );
        if (settledMatches.length === 1) {
          const settledId = settledMatches[0]!.id;
          if (!alreadySettledJobIds.includes(settledId)) {
            alreadySettledJobIds.push(settledId);
          }
        } else {
          unresolvedJobIds.push(reference);
        }
      }
      const dependency = typeof toolCall.arguments.dependency === "string" && toolCall.arguments.dependency.trim();
      const requestedIds = requested.length > 0 ? resolution.jobIds : activeJobs.map(job => job.id);
      const joining = activeJobs.filter(job => requestedIds.includes(job.id) &&
        (!job.proactiveKey || requested.length > 0 && dependency));
      const jobIds = joining.map(job => job.id);
      const parentTask = input.subagentRequestMode === "parallel" && (dependency || joining.some(job => job.accessMode === "write")) &&
        !resolution.unresolved.length && toolCall.arguments.no_independent_work !== true &&
        !joining.some(job => isSubagentSettledForJoin(job, input))
        ? independentParentTask(state, activeJobs, joining) : undefined;
      const waitMode = toolCall.arguments.wait_mode === "any" ? "any" : "all";
      return [boundedCommand(state, "join_subagents", {
        toolCallId: toolCall.id,
        arguments: toolCall.arguments,
        requestedJobIds: requested,
        jobIds: parentTask ? [] : jobIds,
        ...(waitMode === "any" ? { waitMode } : {}),
        ...(parentTask ? { deferredJobIds: jobIds, parentTask, runtimeControlPlane: true } : {}),
        ...(alreadySettledJobIds.length > 0 ? { alreadySettledJobIds } : {}),
        optionalJoinRejected: requestedIds.length > 0 && jobIds.length === 0,
        unresolvedJobIds,
      })];
    }
    const kind = isRuntimeV2ValidationToolCall(toolCall)
      ? "execute_validation"
      : "execute_tool";
    let validationAuthority:
      | RuntimeV2ExecutionValidationAuthority
      | undefined;
    if (
      kind === "execute_validation" &&
      state.workPlan?.status === "approved" &&
      state.sealedWorkPlan
    ) {
      const scope = resolveRuntimeV2PlanValidationScope({
        plan: state.sealedWorkPlan,
        aggregate: state,
        toolName: toolCall.name,
        args: toolCall.arguments,
      });
      const validationIndex = scope.allowed
        ? scope.matchingValidationIndexes[0]
        : undefined;
      const validation = validationIndex === undefined
        ? undefined
        : state.sealedWorkPlan.draft.validations[validationIndex];
      if (validation && validationIndex !== undefined) {
        validationAuthority =
          runtimeV2PlanValidationAuthority({
            plan: state.sealedWorkPlan,
            validationIndex,
          }) || undefined;
      }
    }
    if (
      kind === "execute_validation" &&
      !validationAuthority &&
      state.strategy === "execute"
    ) {
      validationAuthority = directContractValidationAuthority(state, toolCall);
    }
    const executionArguments = kind === "execute_validation"
      ? Object.fromEntries(
          Object.entries(toolCall.arguments).filter(([key]) =>
            key !== "criterion_ids" && key !== "target_paths"
          ),
        )
      : toolCall.arguments;
    const admittedReadWindowChars =
      typeof toolCall.admittedReadWindowChars === "number" &&
      Number.isFinite(toolCall.admittedReadWindowChars) &&
      toolCall.admittedReadWindowChars > 0
        ? Math.floor(toolCall.admittedReadWindowChars)
        : undefined;
    const reusedReadReceiptDigest = toolCall.reusedReadReceiptDigest;
    const collaboration = runtimeV2CollaborationPayload(state, input);
    const command = boundedCommand(state, kind, {
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      arguments: executionArguments,
      collaborationPreferred: collaboration.collaborationPreferred,
      collaborationAction: collaboration.collaborationAction,
      maxActiveSubagents: collaboration.maxActiveSubagents,
      maxChildRuns: collaboration.maxChildRuns,
      ...(admittedReadWindowChars !== undefined ? { admittedReadWindowChars } : {}),
      ...(reusedReadReceiptDigest ? { reusedReadReceiptDigest } : {}),
      ...(validationAuthority ? { validationAuthority } : {}),
    });
    return [command];
  }

  const active = runtimeV2SubagentsForCurrentRun(state).filter(job => job.status === "queued" || job.status === "running");
  const settled = active.filter(job => isSubagentSettledForJoin(job, input));
  if (settled.length) return [boundedCommand(state, "join_subagents", {
    jobIds: settled.map(job => job.id),
    automaticJoinReason: "child_settled",
  })];
  if (shouldJoinVerifiedExecuteReads(state, active)) {
    const join = finalJoinActiveSubagentsCommand(state);
    if (join) return [join];
  }
  // A parent that exhausted its own retry can still use work in flight.
  // Collect it under the original deadlines, including staged writebacks.
  if (exhaustedReasoningStop(state) && !runtimeV2PendingGuidance(state)) {
    // The runner owns the pause. A standalone controller or checkpoint
    // replay must not schedule a replacement request in the meantime.
    if (!active.length) return [];
    return [boundedCommand(state, "join_subagents", {
      jobIds: active.map(job => job.id), automaticJoinReason: "reasoning_recovery",
    })];
  }
  const opportunity = input.proactiveCollaboration;
  if (automaticDelegation(state, input) && input.subagentRequestMode === "parallel" &&
      opportunity && (!("reason" in opportunity) || opportunity.reason === "no_independent_scope")) {
    const capacity = input.subagentCapacity ?? 0;
    const task = nextAutomaticSubagent(state, capacity) ?? nextAutomaticReview(state, capacity, opportunity);
    if (task) return [boundedCommand(state, "schedule_subagents", {
      ...task, maxActiveSubagents: capacity, collaborationRequestMode: input.subagentRequestMode,
    })];
  }
  const unityPlayMode = nextRuntimeV2UnityPlayModeValidation(state);
  if (unityPlayMode) return [boundedCommand(state, "execute_validation", { ...unityPlayMode })];
  const contracted = nextDirectContractValidation(state);
  if (contracted) return [boundedCommand(state, "execute_validation", contracted)];
  if (!runtimeV2PendingGuidance(state) && !unresolvedUnityEditorCheck(state)) {
    const retry = nextDirectValidationRetry(state);
    if (retry) return [boundedCommand(state, "execute_validation", retry)];
  }
  const approvedPlanCoverage = state.strategy === "plan" && state.workPlan?.status === "approved"
    ? deriveRuntimeV2PlanExecutionCoverage(state)
    : null;
  if (
    approvedPlanCoverage?.allMutationTargetsCovered &&
    approvedPlanCoverage.allRequiredValidationsPassed &&
    !runtimeV2PendingGuidance(state)
  ) {
    const remainingJoin = finalJoinActiveSubagentsCommand(state);
    if (remainingJoin) return [remainingJoin];
  }
  switch (state.phase) {
    case "preparing":
      return [boundedCommand(state, "collect_observation", {
        objective: state.objective.text,
        acceptanceCriteria: state.objective.acceptanceCriteria,
      })];
    case "observing": {
      if (state.strategy === "chat" || state.strategy === "analyze") {
        const recovery = deriveReadOnlyRecoveryWindow(state);
        return [boundedCommand(state, "request_model", {
          mode: state.strategy,
          toolExpectation: "optional",
          objective: state.objective.text,
          evidenceIds: state.evidence.map((item) => item.id),
          ...(recovery ? { recoveryPressure: recovery.pressure } : {}),
          ...(state.strategy === "analyze" ? runtimeV2CollaborationPayload(state, input) : {}),
        })];
      }
      return [executeModelRequest(state, input)];
    }
    case "planning":
      return [boundedCommand(state, "request_model", {
        mode: "plan",
        objective: state.objective.text,
        evidenceIds: state.evidence.map((item) => item.id),
        ...runtimeV2CollaborationPayload(state, input),
      })];
    case "reviewing":
      return [];
    case "validating":
      return [projectValidationRecoveryCommand(state, input.projectValidationRecovery) || executeModelRequest(state, input)];
    case "acting":
      return [executeModelRequest(state, input)];
    case "finalizing":
      if (!input.resultKind || !input.resultReason) return [];
      return [makeCommand(state, "finalize_turn", {
        resultKind: input.resultKind,
        resultReason: input.resultReason,
      })];
    case "completed":
      return [];
  }
}
