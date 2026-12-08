import type { TurnAggregateV1 } from "../../lib/runtime-v2/aggregate";
import {
  runtimeV2CanAdvertiseSubagentSpawn,
  runtimeV2PlanDelegationHints,
  runtimeV2PlanDelegationOfferKey,
} from "../../lib/runtime-v2/collaborationDecision";

export function planDelegationOffer(
  aggregate: TurnAggregateV1 | null,
  runId: string,
  collaboration: Readonly<Record<string, unknown>>,
) {
  const candidates = runtimeV2PlanDelegationHints(collaboration.delegationHints);
  const key = candidates.length ? runtimeV2PlanDelegationOfferKey(candidates) : null;
  const rejected = key !== null && !!aggregate?.events.some(event =>
    event.type === "command.scheduled" && event.run.runId === runId &&
    event.command.kind === "schedule_subagents" && event.command.payload.rejectedPlanDelegationOfferKey === key);
  const hints = rejected ? [] : candidates;
  const spawnAllowed = runtimeV2CanAdvertiseSubagentSpawn({ ...collaboration, delegationHints: hints });
  const scopes = hints.map(hint => ({
    task_kind: hint.taskKind,
    required_paths: hint.primaryEvidence.map(item => item.path).join("\n"),
    evidence_refs: hint.primaryEvidence.map(item => item.id).join("\n"),
    allowed_paths: hint.allowedPaths.join("\n"),
    objective: hint.objective,
    parent_work_paths: hint.parentPaths,
  }));
  const guidance = scopes.length
    ? `Optional planning scopes for spawn_subagent: ${JSON.stringify(scopes)}. Copy task_kind, required_paths and evidence_refs from one listed scope together. Keep allowed_paths within the listed paths. Do any other reading yourself. Set success_criteria and describe independent parent_work, naming a listed parent work path when given. Only wait when a specific plan decision depends on the result.`
    : "";
  return { hints, rejected, spawnAllowed, guidance };
}
