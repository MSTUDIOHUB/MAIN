import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2ProactiveCollaboration } from "./collaborationDecision";
import { RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN } from "./contracts";
import { automaticSubagentWindow } from "./automaticSubagents";
import { areRuntimeV2SubagentWriteScopesDisjoint as disjoint } from "./subagents";

export function automaticReviewPhase(state: TurnAggregateV1) {
  if (state.strategy === "plan" && state.phase === "planning") return state.planPurpose !== "rules";
  return ["observing", "acting", "validating"].includes(state.phase) &&
    (state.strategy === "execute" || state.strategy === "analyze" ||
      state.strategy === "plan" && state.workPlan?.status === "approved");
}

/** Only the evidence ledger may supply a review. Keep the live parent scope
 * available and never retry an already scheduled version, even on rejection. */
export function nextAutomaticReview(
  state: TurnAggregateV1, capacity: number, opportunity: RuntimeV2ProactiveCollaboration,
) {
  if (!("candidate" in opportunity) || !automaticReviewPhase(state)) return;
  const window = automaticSubagentWindow(state, capacity);
  if (!window) return;
  const { jobs, active } = window;
  const attempts = new Set(state.events.flatMap(event => event.type === "command.scheduled" &&
    event.command.kind === "schedule_subagents" && event.run.runId === state.run?.identity.runId
      ? [event.command.payload.proactiveKey] : []));
  for (const scope of [opportunity.candidate, ...opportunity.alternatives ?? []]) {
    if (!scope.proactiveKey || !scope.scopeKey || scope.accessMode !== "read" || scope.taskKind === "implement" ||
        !scope.primaryEvidence.length || !scope.allowedPaths.length || attempts.has(scope.proactiveKey) ||
        jobs.some(job => job.proactiveKey === scope.proactiveKey || job.scopeKey === scope.scopeKey) ||
        (scope.parentPaths.length && !disjoint(scope.allowedPaths, scope.parentPaths)) ||
        active.some(job => !disjoint(job.allowedPaths, [...scope.allowedPaths, ...scope.parentPaths]))) continue;
    if (scope.directContractReview) {
      return {
        scheduleOrigin: RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN,
        proactiveKey: scope.proactiveKey,
        directContractReview: scope.directContractReview,
      };
    }
    if (!scope.reviewVersions?.length) continue;
    return {
      automaticReviewKey: scope.scopeKey,
      proactiveKey: scope.proactiveKey,
      reviewVersions: scope.reviewVersions,
      // The version list can also include diagnostic dependencies. A parent
      // assignment must come from the candidate, never the leftover files.
      ...(scope.parentPaths.length ? { parentPaths: scope.parentPaths } : {}),
      arguments: { required_paths: scope.primaryEvidence.map(item => item.path).join("\n") },
    };
  }
}
