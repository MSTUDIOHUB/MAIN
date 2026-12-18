import type { TurnAggregateV1 } from "./aggregate";
import { unresolvedDirectChecks } from "./validationRetry";
import { requiresUnityCorrection, verifiedDirectUnityBuild, verifiedUnityConsoleRepair } from "./unityCompilation";
import { isRuntimeV2EditorDiagnosticRepair } from "./editorConsoleEvidence";
import { runtimeV2UnityPlayModeCovered } from "./unityPlayMode";
import type {
  RuntimeV2AcceptanceEvidenceRequirementSlot,
} from "./contracts";
import type { RuntimeV2Event } from "./events";
import {
  deriveRuntimeV2ExecutionContractCoverage,
  deriveRuntimeV2ExecutionContractMutationCoverage,
  runtimeV2ContractValidationAttempts,
} from "./executionContractCoverage";
import { deriveRuntimeV2ExecutionContract, RUNTIME_V2_FILE_ASSERTION_TOOL_NAME, scheduledCommandsByKey } from "./executionContract";
import { getShellToolCwd } from "../toolExecutionContract";
import { analyzeValidationCommand, checkedSourceFiles, unityValidationInvocations } from "../validationContract";
import { isRuntimeV2ValidationAttempt } from "./validationAttempt";
import { isRuntimeV2UnexecutedToolReceipt } from "./toolReceipt";
import { hasPendingRuntimeV2ImplementationTasks, pendingTurnTaskTargets } from "./turnTaskReceipt";
import { deriveRuntimeV2PlanExecutionCoverage } from "./planExecution";
import { approvedRuntimeV2PlanContinuation } from "./planContinuationBaseline";
import { workspacePathsReferToSameFile } from "../workspacePaths";
import { canonicalJson } from "../canonicalJson";
import {
  deriveRuntimeV2ValidationBoundary,
  isRuntimeV2FileVersion,
  runtimeV2DirectExecuteAuthorityDigest,
  runtimeV2DirectExecuteCriterionIds,
  runtimeV2DirectExecuteMutationTargets,
  runtimeV2WorkspaceChangeReceipts,
  latestRuntimeV2WorkspaceChange,
  runtimeV2ValidationBoundaryMatchesCurrent,
} from "./validationReceipt";

export interface RuntimeV2ExecutePhaseTransition {
  readonly from: "observing" | "acting" | "validating";
  readonly to: "acting" | "validating";
  readonly reason:
    | "pending_mutation_call"
    | "pending_validation_call"
    | "mutation_committed"
    | "unvalidated_mutation_pending"
    | "validation_failed"
    | "delegated_mutation_active"
    | "delegated_mutation_committed"
    | "contract_targets_pending";
}

export function hasPendingDirectExecutionContractTargets(
  state: TurnAggregateV1,
): boolean {
  return state.strategy === "execute" &&
    !state.workPlan &&
    Boolean(deriveRuntimeV2ExecutionContract(state)) &&
    deriveRuntimeV2ExecutionContractMutationCoverage(state).pendingTargets.length > 0;
}

export function hasPendingDirectExecutionWork(state: TurnAggregateV1): boolean {
  return hasPendingDirectExecutionContractTargets(state) || hasPendingRuntimeV2ImplementationTasks(state);
}

export interface RuntimeV2ExecutePhaseTransitionInput {
  /**
   * Tool capability classification belongs to the adapter. The Runtime core
   * consumes only this provider-neutral predicate and never branches on a
   * provider, model, natural-language response, or hard-coded tool list.
   */
  readonly isMutationToolName: (toolName: string) => boolean;
}

export function hasCompletedRuntimeV2InitialObservation(
  state: TurnAggregateV1,
): boolean {
  let boundaryIndex = -1;
  for (let index = state.events.length - 1; index >= 0; index -= 1) {
    const event = state.events[index]!;
    if (
      event.type === "work_plan.approved" ||
      event.type === "run.started"
    ) {
      boundaryIndex = index;
      break;
    }
  }
  const scheduled = new Set(
    state.events
      .slice(boundaryIndex + 1)
      .filter((event): event is Extract<RuntimeV2Event, { type: "command.scheduled" }> =>
        event.type === "command.scheduled" &&
        event.command.kind === "collect_observation"
      )
      .map((event) => event.command.idempotencyKey),
  );
  return state.events.slice(boundaryIndex + 1).some((event) =>
    event.type === "command.completed" &&
    event.status === "succeeded" &&
    scheduled.has(event.idempotencyKey)
  );
}

function currentPhaseEvents(state: TurnAggregateV1): readonly RuntimeV2Event[] {
  for (let index = state.events.length - 1; index >= 0; index -= 1) {
    const event = state.events[index]!;
    if (
      (event.type === "phase.changed" && event.phase === state.phase) ||
      (event.type === "run.started" && event.phase === state.phase)
    ) {
      return state.events.slice(index + 1);
    }
  }
  return [];
}

export function isRuntimeV2ValidationToolCall(
  call: Pick<
    TurnAggregateV1["pendingToolCalls"][number],
    "name" | "arguments"
  >,
): boolean {
  if (call.name === "run_command") {
    const command = String(
      call.arguments.command || call.arguments.cmd || "",
    ).trim();
    return analyzeValidationCommand(command).spec?.kind ===
      "finite_command";
  }
  return call.name === "browser_evaluate" ||
    call.name === "computer_use";
}

function latestSequence(values: readonly number[]): number {
  return values.length > 0 ? Math.max(...values) : -1;
}

export interface RuntimeV2ExecuteEvidenceSummary {
  readonly mutationCount: number;
  readonly passedValidationCount: number;
  readonly failedValidationCount: number;
  readonly stalledValidationCount: number;
  readonly failedOperationCount: number;
  readonly failedProviderRequestCount: number;
}

/** Three identical acceptance failures across mutation boundaries prove that
 * edits are not changing the observed defect. This is a semantic no-progress
 * boundary, not a wall-clock or total-step limit: any materially different
 * validation result resets the consecutive count. */
export const RUNTIME_V2_STALLED_VALIDATION_FAILURE_LIMIT = 3;

function validationSupportsRequirement(
  event: Extract<RuntimeV2Event, { type: "validation.completed" }>,
  requirement: RuntimeV2AcceptanceEvidenceRequirementSlot | undefined,
): boolean {
  if (!event.passed) return false;
  const toolName = event.presentation?.toolName || "";
  if (toolName === RUNTIME_V2_FILE_ASSERTION_TOOL_NAME) return !requirement || requirement === "static";
  const interaction =
    toolName === "browser_evaluate" || toolName === "computer_use" ||
    (event.authority?.kind === "direct_execute" && !!event.authority.contractSlot &&
      event.authority.useProjectEditor === true && !!event.authority.expectedTestCaseNames?.length);
  const finite = toolName === "run_command"
    ? analyzeValidationCommand(event.presentation?.target || "").spec
    : null;
  const behavioral =
    interaction ||
    (
      finite?.kind === "finite_command" &&
      (
        finite.capability === "test" ||
        finite.capability === "inline_assertion"
      )
    );
  if (requirement === "static") {
    return interaction || finite?.kind === "finite_command";
  }
  if (requirement === "interaction") return interaction;
  if (requirement === "behavioral") return behavioral;
  // Direct Execute admission preserves the user's objective but does not
  // invent a semantic class from prose. Any real finite validator may cover
  // an absent or durably null unclassified criterion; typed Goal and WorkPlan
  // criteria retain their explicit stronger requirement.
  return interaction || finite?.kind === "finite_command";
}

function validationAuthorityWasAdmitted(
  state: TurnAggregateV1,
  event: Extract<RuntimeV2Event, { type: "validation.completed" }>,
): boolean {
  const authority = event.authority;
  if (!authority) return false;
  const scheduled = state.events.find((candidate) =>
    candidate.type === "command.scheduled" &&
    candidate.command.kind === "execute_validation" &&
    candidate.command.idempotencyKey === event.idempotencyKey
  );
  const admitted = scheduled?.type === "command.scheduled"
    ? scheduled.command.payload.validationAuthority
    : null;
  if (
    !admitted ||
    typeof admitted !== "object" ||
    Array.isArray(admitted)
  ) {
    return false;
  }
  const value = admitted as Record<string, unknown>;
  const admittedCriterionIds = Array.isArray(value.criterionIds)
    ? value.criterionIds as unknown[]
    : [];
  const admittedTargetPaths = Array.isArray(value.targetPaths)
    ? value.targetPaths as unknown[]
    : [];
  return value.kind === authority.kind &&
    value.id === authority.id &&
    value.revision === authority.revision &&
    value.digest === authority.digest &&
    value.validationId === authority.validationId &&
    canonicalJson(value.contractSlot ?? null) === canonicalJson(authority.contractSlot ?? null) &&
    canonicalJson(value.expectedTestCaseNames ?? null) === canonicalJson(authority.expectedTestCaseNames ?? null) &&
    value.expectedTestCases === authority.expectedTestCases &&
    value.useProjectEditor === authority.useProjectEditor &&
    admittedCriterionIds.length === authority.criterionIds.length &&
    authority.criterionIds.every((id) =>
      admittedCriterionIds.includes(id)
    ) &&
    admittedTargetPaths.length === authority.targetPaths.length &&
    authority.targetPaths.every((target) =>
      admittedTargetPaths.some((candidate) =>
        workspacePathsReferToSameFile(String(candidate), target)
      )
    );
}

function currentDirectExecuteValidationPasses(
  state: TurnAggregateV1,
): Extract<RuntimeV2Event, { type: "validation.completed" }>[] {
  const mutationTargets = runtimeV2DirectExecuteMutationTargets(state);
  const latestMutationSequence = latestRuntimeV2WorkspaceChange(state)?.sequence ?? -1;
  if (latestMutationSequence < 0) return [];
  const criterionIds = runtimeV2DirectExecuteCriterionIds(state.objective);
  if (criterionIds.length === 0 || mutationTargets.length === 0) return [];
  if (state.objective.completionRequirement?.kind === "workspace_change" &&
      deriveRuntimeV2ValidationBoundary(state, mutationTargets).validatedMutationVersions.some(item => !isRuntimeV2FileVersion(item.version))) return [];
  const expectedDigest = runtimeV2DirectExecuteAuthorityDigest({
    turnId: state.turn.turnId,
    objective: state.objective,
  });
  const validations = state.events.filter((
    event,
  ): event is Extract<RuntimeV2Event, { type: "validation.completed" }> =>
    isRuntimeV2ValidationAttempt(event) &&
    event.sequence > latestMutationSequence
  );
  const validPasses = validations.filter((event) => {
    const authority = event.authority;
    return event.passed &&
      authority?.kind === "direct_execute" &&
      authority.id === state.turn.turnId &&
      authority.revision === 1 &&
      authority.digest === expectedDigest &&
      authority.validationId.length > 0 &&
      authority.criterionIds.length > 0 &&
      authority.criterionIds.every((id) => criterionIds.includes(id)) &&
      authority.targetPaths.length > 0 &&
      authority.targetPaths.every((target) =>
        mutationTargets.some((mutationTarget) =>
          workspacePathsReferToSameFile(mutationTarget, target)
        )
      ) &&
      validationAuthorityWasAdmitted(state, event) &&
      event.evidence.some((evidence) => evidence.kind === "validation") &&
      runtimeV2ValidationBoundaryMatchesCurrent({
        aggregate: state,
        targetPaths: authority.targetPaths,
        mutationBoundarySequence: event.mutationBoundarySequence,
        validatedMutationVersions: event.validatedMutationVersions,
      });
  });
  if (validPasses.length === 0 || deriveRuntimeV2ExecutionContract(state)) return validPasses;
  const latestPassSequence = Math.max(
    ...validPasses.map((event) => event.sequence),
  );
  if (
    validations.some((event) =>
      event.sequence > latestPassSequence && !event.passed
    )
  ) {
    return [];
  }
  return validPasses;
}

export function runtimeV2DirectExecuteContractCoverage(state: TurnAggregateV1) {
  return deriveRuntimeV2ExecutionContractCoverage(state, currentDirectExecuteValidationPasses(state));
}

/** The latest admitted real pass at the current mutation boundary. Earlier
 * failed attempts may be superseded by this final workspace validation. */
export function latestRuntimeV2DirectExecuteValidationSequence(state: TurnAggregateV1): number {
  const editor = verifiedUnityConsoleRepair(state);
  return Math.max(verifiedDirectUnityBuild(state)?.sequence ?? -1,
    latestSequence([...currentDirectExecuteValidationPasses(state), ...(editor?.receipts ?? [])].map(event => event.sequence)));
}

export function runtimeV2DirectExecuteReadyForConclusion(state: TurnAggregateV1): boolean {
  if (unresolvedDirectChecks(state).length || requiresUnityCorrection(state)) return false;
  const requirements = state.objective.acceptanceEvidenceRequirements || [];
  const contract = deriveRuntimeV2ExecutionContract(state);
  if (!contract && state.strategy === "execute" && pendingTurnTaskTargets(state).length) return false;
  const editorRepair = isRuntimeV2EditorDiagnosticRepair(state);
  const editor = editorRepair ? verifiedUnityConsoleRepair(state) : null;
  if (editorRepair && !editor) return false;
  if (editor && !runtimeV2UnityPlayModeCovered(state)) return false;
  if (editor && !editor.requiresBehavioralValidation && !requirements.some(item => item === "behavioral" || item === "interaction") &&
      !contract) return true;
  if (verifiedDirectUnityBuild(state)) return true;
  const passes = currentDirectExecuteValidationPasses(state);
  const currentSlots = contract ? new Set(runtimeV2ContractValidationAttempts(state, contract).values()) : null;
  const validPasses = passes.filter(event => (!currentSlots || currentSlots.has(event)) && (!editor?.requiresBehavioralValidation ||
    validationSupportsRequirement(event, "behavioral") && unityValidationInvocations(event.presentation?.target || "").length > 0));
  if (!validPasses.length) return false;
  const criterionIds = runtimeV2DirectExecuteCriterionIds(state.objective);
  const mutationTargets = runtimeV2DirectExecuteMutationTargets(state);
  const allCriteriaCovered = criterionIds.every((criterionId, index) =>
    validPasses.some((event) =>
      event.authority!.criterionIds.includes(criterionId) &&
      validationSupportsRequirement(event, requirements[index])
    )
  );
  const scheduled = scheduledCommandsByKey(state);
  const coveredTargets = validPasses.flatMap(event => {
    const payload = scheduled.get(event.idempotencyKey)?.payload;
    const args = payload?.arguments as Record<string, unknown> | undefined;
    const files = !contract && payload?.toolName === "run_command" && typeof args?.command === "string"
      ? checkedSourceFiles(args.command, getShellToolCwd(args), state.turn.workspaceKey) : undefined;
    return event.authority!.targetPaths.filter(path => !files || files.some(file => workspacePathsReferToSameFile(file, path)));
  });
  const allMutationTargetsCovered = mutationTargets.every(path =>
    coveredTargets.some(target => workspacePathsReferToSameFile(path, target)));
  return allCriteriaCovered && allMutationTargetsCovered &&
    deriveRuntimeV2ExecutionContractCoverage(state, validPasses).complete;
}

function validationFailureFingerprint(
  event: Extract<RuntimeV2Event, { type: "validation.completed" }>,
): string {
  return [
    event.failureKind || "validation_failed",
    ...event.evidence
      .filter((evidence) => evidence.kind === "validation")
      .map((evidence) =>
        `${evidence.target}:${evidence.version || "unversioned"}`
      )
      .sort(),
  ].join("|");
}

function failedValidationSummarySinceLastPass(
  events: readonly RuntimeV2Event[],
): { total: number; stalled: number } {
  let count = 0;
  let stalled = 0;
  let latestFingerprint = "";
  let countingStalled = true;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (!isRuntimeV2ValidationAttempt(event)) continue;
    if (event.passed) break;
    count += 1;
    const fingerprint = validationFailureFingerprint(event);
    if (!latestFingerprint) latestFingerprint = fingerprint;
    if (countingStalled && fingerprint === latestFingerprint) {
      stalled += 1;
    } else {
      countingStalled = false;
    }
  }
  return { total: count, stalled };
}

/** Durable execution facts reconstructed from the ledger. Process-local
 * counters cannot be used for completion because they disappear on restore. */
export function summarizeRuntimeV2ExecuteEvidence(
  state: TurnAggregateV1 | null,
  _input: RuntimeV2ExecutePhaseTransitionInput,
): RuntimeV2ExecuteEvidenceSummary {
  if (!state) {
    return {
      mutationCount: 0,
      passedValidationCount: 0,
      failedValidationCount: 0,
      stalledValidationCount: 0,
      failedOperationCount: 0,
      failedProviderRequestCount: 0,
    };
  }
  const mutations = runtimeV2WorkspaceChangeReceipts(state);
  const latestMutationSequence = mutations[mutations.length - 1]?.sequence ?? -1;
  const failedValidations = failedValidationSummarySinceLastPass(
    state.events,
  );
  const editor = verifiedUnityConsoleRepair(state);
  if (editor && failedValidations.total > 0 && latestSequence(editor.receipts.map(item => item.sequence)) >
      latestSequence(state.events.filter(isRuntimeV2ValidationAttempt).map(item => item.sequence))) {
    failedValidations.total = 0;
    failedValidations.stalled = 0;
  }
  const providerRequestKeys = new Set(
    state.events.flatMap((event) =>
      event.type === "command.scheduled" &&
        event.command.kind === "request_model"
        ? [event.command.idempotencyKey]
        : []
    ),
  );
  const failedProviderDecisionKeys = new Set(
    state.events.flatMap((event) => {
      if (
        event.type === "command.completed" &&
        event.status === "failed" &&
        providerRequestKeys.has(event.idempotencyKey)
      ) {
        return [event.idempotencyKey];
      }
      if (
        event.type === "provider.responded" &&
        event.result.toolCalls.length === 0 &&
        (
          event.result.diagnostics.length > 0 ||
          !String(event.result.visibleText || "").trim()
        )
      ) {
        return [event.idempotencyKey];
      }
      return [];
    }),
  );
  return {
    mutationCount: mutations.length,
    passedValidationCount: state.events.filter((event) =>
      isRuntimeV2ValidationAttempt(event) &&
      event.passed &&
      event.sequence > latestMutationSequence
    ).length + (editor?.receipts.length ?? 0) + (verifiedDirectUnityBuild(state) ? 1 : 0),
    failedValidationCount: failedValidations.total,
    stalledValidationCount: failedValidations.stalled,
    failedOperationCount: state.events.filter((event) =>
      (event.type === "tool.completed" && event.status !== "succeeded" && !isRuntimeV2UnexecutedToolReceipt(event)) ||
      (isRuntimeV2ValidationAttempt(event) && !event.passed)
    ).length,
    failedProviderRequestCount: failedProviderDecisionKeys.size,
  };
}

function latestValidation(
  events: readonly RuntimeV2Event[],
): Extract<RuntimeV2Event, { type: "validation.completed" }> | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (isRuntimeV2ValidationAttempt(event)) return event;
  }
  return null;
}

/**
 * Pure Execute phase policy.
 *
 * Phase changes are derived from the durable aggregate only. Provider prose,
 * endpoint identity, model identity, and process-local counters cannot advance
 * the lifecycle. A scheduled effect also fences phase changes until its
 * completion is committed.
 */
export function decideRuntimeV2ExecutePhaseTransition(
  state: TurnAggregateV1 | null,
  input: RuntimeV2ExecutePhaseTransitionInput,
): RuntimeV2ExecutePhaseTransition | null {
  if (
    !state ||
    (
      state.strategy !== "execute" &&
      !(state.strategy === "plan" && state.workPlan?.status === "approved")
    ) ||
    !state.run ||
    state.run.status !== "running" ||
    state.terminalOutcome ||
    state.scheduledCommands.length > 0
  ) {
    return null;
  }
  if (
    state.phase !== "observing" &&
    state.phase !== "acting" &&
    state.phase !== "validating"
  ) {
    return null;
  }
  const approvedPlanCoverage = state.strategy === "plan"
    ? deriveRuntimeV2PlanExecutionCoverage(state)
    : null;
  if (state.strategy === "plan" && !approvedPlanCoverage) return null;
  const contractTargetsPending = hasPendingDirectExecutionContractTargets(state);
  const turnTasksPending = hasPendingRuntimeV2ImplementationTasks(state);
  const implementationPending = contractTargetsPending || turnTasksPending;

  const pendingMutation = state.pendingToolCalls.some((call) =>
    input.isMutationToolName(call.name)
  );
  if (
    pendingMutation &&
    state.phase !== "acting"
  ) {
    return {
      from: state.phase,
      to: "acting",
      reason: "pending_mutation_call",
    };
  }
  const pendingValidation = state.pendingToolCalls.some((call) =>
    isRuntimeV2ValidationToolCall(call)
  );
  if (
    pendingValidation &&
    state.phase !== "validating" &&
    !implementationPending &&
    (
      state.strategy !== "plan" ||
      approvedPlanCoverage?.allMutationTargetsCovered
    )
  ) {
    return {
      from: state.phase,
      to: "validating",
      reason: "pending_validation_call",
    };
  }

  if (state.pendingToolCalls.length > 0) return null;
  if (state.phase === "validating" && implementationPending) {
    return {
      from: "validating",
      to: "acting",
      reason: "contract_targets_pending",
    };
  }
  const activeWriteChild = Boolean(
    state.run &&
    (state.subagents || []).some((job) =>
      job.parentRunId === state.run!.identity.runId &&
      (job.status === "queued" || job.status === "running") &&
      (job.taskKind === "implement" || job.accessMode === "write")
    ),
  );
  if (activeWriteChild && state.phase === "observing") {
    return {
      from: "observing",
      to: "acting",
      reason: "delegated_mutation_active",
    };
  }
  const compilationFailed = requiresUnityCorrection(state);
  if (compilationFailed && state.phase === "validating") {
    return { from: "validating", to: "acting", reason: "validation_failed" };
  }
  if (compilationFailed) return null;
  const phaseEvents = currentPhaseEvents(state);

  const continued = approvedRuntimeV2PlanContinuation(state.events);
  const committedMutation = latestRuntimeV2WorkspaceChange(state);
  if (
    state.phase === "acting" ||
    (state.phase === "observing" && (continued || committedMutation || (state.strategy === "plan" && approvedPlanCoverage?.allMutationTargetsCovered)))
  ) {
    const latestPhaseMutationSequence = committedMutation && phaseEvents.includes(committedMutation) ? committedMutation.sequence : -1;
    const latestMutationSequence = Math.max(continued?.sequence ?? -1, committedMutation?.sequence ?? -1);
    const latestValidationSequence = Math.max(verifiedDirectUnityBuild(state)?.sequence ?? -1, latestSequence(
      state.events
        .filter(isRuntimeV2ValidationAttempt)
        .map((event) => event.sequence),
    ));
    if (
      latestMutationSequence > latestValidationSequence &&
      !implementationPending &&
      (
        state.strategy !== "plan" ||
        approvedPlanCoverage?.allMutationTargetsCovered
      )
    ) {
      return {
        from: state.phase,
        to: "validating",
        reason: latestPhaseMutationSequence >= 0
          ? "mutation_committed"
          : "unvalidated_mutation_pending",
      };
    }
    if (state.phase === "observing" && committedMutation && implementationPending) {
      return {
        from: "observing",
        to: "acting",
        reason: "contract_targets_pending",
      };
    }
    if (state.phase === "observing" && committedMutation && state.strategy === "plan" && !approvedPlanCoverage?.allMutationTargetsCovered) {
      return {
        from: "observing",
        to: "acting",
        reason: "delegated_mutation_committed",
      };
    }
  }

  if (state.phase === "validating") {
    const validation = latestValidation(phaseEvents);
    if (validation && !validation.passed &&
        (validation.failureKind !== "not_executed" || !deriveRuntimeV2ExecutionContract(state))) {
      return {
        from: "validating",
        to: "acting",
        reason: "validation_failed",
      };
    }
  }

  return null;
}
