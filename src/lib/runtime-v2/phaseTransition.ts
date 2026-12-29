import type { TurnAggregateV1 } from "./aggregate";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import { requiresUnityCorrection } from "./unityCompilation";
import { deriveRuntimeV2ExecutionContract } from "./executionContract";
import { deriveRuntimeV2ExecutionContractMutationCoverage } from "./executionContractCoverage";
import { hasRuntimeV2ValidationVerdict, isRuntimeV2ValidationAttempt } from "./validationAttempt";
import { runtimeV2CommandTaskReadyForConclusion } from "./completion";
import { deriveRuntimeV2PlanExecutionCoverage } from "./planExecution";
import { approvedRuntimeV2PlanContinuation } from "./planContinuationBaseline";
import { latestRuntimeV2WorkspaceChange } from "./validationReceipt";
import {
  currentPhaseEvents,
  hasPendingDirectExecutionWork,
  runtimeV2DirectExecuteReadyForConclusion,
  isRuntimeV2ValidationToolCall,
  latestSequence,
  latestValidation,
  type RuntimeV2ExecutePhaseTransition,
  type RuntimeV2ExecutePhaseTransitionInput,
} from "./executeEvidence";

export * from "./executeEvidence";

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
  const contract = state.strategy === "execute" && !state.workPlan
    ? deriveRuntimeV2ExecutionContract(state)
    : null;
  const committedMutation = latestRuntimeV2WorkspaceChange(state);
  // An interim check of delivered files is useful even with open checklist
  // items. It does not settle those targets or grant authority for the next
  // edit. Explicit contracts and approved plans retain their sequencing.
  const interimCheck = state.strategy === "execute" && !state.workPlan && !state.sealedWorkPlan &&
    !contract && !!committedMutation && isSameCanonicalRunIdentity(committedMutation.run, state.run.identity);
  const implementationPending = !interimCheck && hasPendingDirectExecutionWork(state);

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
    // A phase change restarts the decision loop before dispatch. A mixed
    // batch must settle its mutations before a check can change the phase.
    !pendingMutation &&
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
      from: state.phase,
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
      from: state.phase,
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
  const contractMutationCoverage = contract
    ? deriveRuntimeV2ExecutionContractMutationCoverage(state)
    : null;
  const contractBoundarySequence = contract
    ? Math.max(contract.recordedAtSequence, contractMutationCoverage?.latestMutationSequence ?? -1)
    : -1;
  const latestValidationSequence = latestSequence(
    state.events
      .filter(isRuntimeV2ValidationAttempt)
      .map((event) => event.sequence),
  );
  const contractValidationPending = Boolean(
    contract &&
    !implementationPending &&
    contractBoundarySequence > latestValidationSequence &&
    !runtimeV2DirectExecuteReadyForConclusion(state) &&
    !runtimeV2CommandTaskReadyForConclusion(state),
  );
  if (
    state.phase === "acting" ||
    (state.phase === "observing" && (continued || committedMutation || contractValidationPending || (state.strategy === "plan" && approvedPlanCoverage?.allMutationTargetsCovered)))
  ) {
    const latestPhaseMutationSequence = committedMutation && phaseEvents.includes(committedMutation) ? committedMutation.sequence : -1;
    const latestMutationSequence = Math.max(continued?.sequence ?? -1, committedMutation?.sequence ?? -1);
    if (
      latestMutationSequence > latestValidationSequence &&
      !implementationPending &&
      !runtimeV2CommandTaskReadyForConclusion(state) &&
      !(state.strategy === "execute" && !state.workPlan && runtimeV2DirectExecuteReadyForConclusion(state)) &&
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
    if (contractValidationPending) {
      return {
        from: state.phase,
        to: "validating",
        reason: "contract_validation_pending",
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
    if (interimCheck && validation?.passed && hasRuntimeV2ValidationVerdict(validation) &&
        validation.sequence > committedMutation.sequence && hasPendingDirectExecutionWork(state)) {
      return { from: "validating", to: "acting", reason: "checklist_targets_pending" };
    }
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
