import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2SubagentJob } from "./contracts";
import { runtimeV2NaturalConclusionReady, runtimeV2PostValidationActions } from "./completion";
import { uncertainEffects } from "./effectDispatch";
import { hasPendingDirectExecutionWork, latestRuntimeV2DirectExecuteValidationSequence,
  runtimeV2DirectExecuteContractCoverage, runtimeV2DirectExecuteReadyForConclusion } from "./executeEvidence";
import { deriveRuntimeV2ExecutionContract } from "./executionContract";
import { runtimeV2PendingGuidance } from "./guidance";
import { latestRuntimeV2Answer } from "./providerAnswer";
import { deriveRuntimeV2ReviewDispositionLedger } from "./reviewFindings";
import { runtimeV2JobMatchesSchedule } from "./subagents";
import { canReviewStaticUnityChanges, unresolvedUnityEditorCheck } from "./unityCompilation";
import { runtimeV2DeliveredWorkspacePaths } from "./validationReceipt";

/** An outstanding optional investigation must not keep a verified parent
 * requesting more actions. This authorizes a join only. The normal terminal
 * gate re-evaluates the answer and any new handoff after the join. */
export function shouldJoinVerifiedExecuteReads(state: TurnAggregateV1, active: readonly RuntimeV2SubagentJob[]) {
  const run = state.run?.identity;
  if (!run || state.strategy !== "execute" || state.workPlan || state.sealedWorkPlan ||
      (state.phase !== "acting" && state.phase !== "validating") ||
      state.objective.completionRequirement?.kind !== "workspace_change" ||
      state.subagentRequirement === "required" || !active.length || active.some(job =>
        job.accessMode !== "read" || !job.proactiveKey || job.sourceToolCallId || job.scheduleOrigin) ||
      runtimeV2PendingGuidance(state) || uncertainEffects(state).length) return false;

  // Ordinary Execute keeps its tools after an intermediate pass. A contract
  // has its own explicit boundary and needs the readers gone before conclude.
  const contract = deriveRuntimeV2ExecutionContract(state);
  if (!contract && !latestRuntimeV2Answer(state, false, { allowPendingChildJoin: true })) return false;
  if (!runtimeV2DeliveredWorkspacePaths(state).length || hasPendingDirectExecutionWork(state) ||
      unresolvedUnityEditorCheck(state) || canReviewStaticUnityChanges(state) ||
      deriveRuntimeV2ReviewDispositionLedger(state).pendingBlockingCount ||
      !runtimeV2DirectExecuteReadyForConclusion(state) ||
      !(contract ? runtimeV2DirectExecuteContractCoverage(state).complete && runtimeV2PostValidationActions(state).allSettled
        : runtimeV2NaturalConclusionReady(state))) return false;

  // A review launched against the finished work still needs its own turn.
  const verified = latestRuntimeV2DirectExecuteValidationSequence(state);
  return active.every(job => state.events.some(event => event.type === "command.scheduled" &&
    event.sequence < verified && event.command.kind === "schedule_subagents" &&
    (event.command.payload.automaticTaskKey || event.command.payload.automaticReviewKey) &&
    isSameCanonicalRunIdentity(event.command.run, run) && runtimeV2JobMatchesSchedule(job, event.command)));
}
