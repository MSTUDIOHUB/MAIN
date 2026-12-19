import type { TurnAggregateV1 } from "./aggregate";
import { requiresUnityCorrection, verifiedDirectUnityBuild } from "./unityCompilation";
import { deriveRuntimeV2ExecutionContract } from "./executionContract";
import { isRuntimeV2ValidationAttempt } from "./validationAttempt";
import { hasPendingRuntimeV2ImplementationTasks } from "./turnTaskReceipt";
import { runtimeV2CommandTaskReadyForConclusion } from "./completion";
import { deriveRuntimeV2PlanExecutionCoverage } from "./planExecution";
import { approvedRuntimeV2PlanContinuation } from "./planContinuationBaseline";
import { latestRuntimeV2WorkspaceChange } from "./validationReceipt";
import {
  currentPhaseEvents,
  hasPendingDirectExecutionContractTargets,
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
      !runtimeV2CommandTaskReadyForConclusion(state) &&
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
