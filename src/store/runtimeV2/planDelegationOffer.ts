import type { TurnAggregateV1 } from "../../lib/runtime-v2/aggregate";
import {
  runtimeV2CanAdvertiseSubagentSpawn,
  runtimeV2VisibleDelegationHints,
  runtimeV2PlanDelegationOfferKey,
} from "../../lib/runtime-v2/collaborationDecision";

/** Show the exact path and evidence fields expected by spawn_subagent. */
export function delegationScopeArguments(hints: ReturnType<typeof runtimeV2VisibleDelegationHints>) {
  return hints.map(hint => ({
    task_kind: hint.taskKind,
    required_paths: hint.primaryEvidence.map(item => item.path).join("\n"),
    evidence_refs: hint.primaryEvidence.map(item => item.id).join("\n"),
    allowed_paths: hint.allowedPaths.join("\n"),
    objective: hint.objective,
    parent_work_paths: hint.parentPaths,
  }));
}

export function planDelegationOffer(
  aggregate: TurnAggregateV1 | null,
  runId: string,
  collaboration: Readonly<Record<string, unknown>>,
) {
  const candidates = runtimeV2VisibleDelegationHints(collaboration.delegationHints);
  const key = candidates.length ? runtimeV2PlanDelegationOfferKey(candidates) : null;
  const rejected = key !== null && !!aggregate?.events.some(event =>
    event.type === "command.scheduled" && event.run.runId === runId &&
    event.command.kind === "schedule_subagents" && event.command.payload.rejectedPlanDelegationOfferKey === key);
  const hints = rejected ? [] : candidates;
  const spawnAllowed = !rejected && runtimeV2CanAdvertiseSubagentSpawn({ ...collaboration, delegationHints: hints });
  const scopes = delegationScopeArguments(hints);
  const guidance = !spawnAllowed ? "" : [
    collaboration.collaborationPreferred === true && collaboration.modelDelegationAllowed === true &&
      !collaboration.schedulingExplained && !collaboration.settledSubagentCount &&
      !(Array.isArray(collaboration.activeSubagents) && collaboration.activeSubagents.length)
      ? "Proactively delegate independent read-only research with spawn_subagent now when useful. Keep the critical planning question local."
      : "",
    scopes.length ? `Optional planning scopes for spawn_subagent: ${JSON.stringify(scopes)}. To select a suggestion, use its task_kind, required_paths and evidence_refs. Give success_criteria and independent parent_work within the listed scope.` : "",
    collaboration.modelDelegationAllowed === true
      ? "You may also propose your own read-only investigation before reading the files yourself. Use narrow workspace-relative required_paths and omit evidence_refs for a fresh investigation."
      : "",
    "State the objective. Wait when a plan decision depends on the result.",
  ].filter(Boolean).join(" ");
  return { hints, rejected, spawnAllowed, guidance };
}
