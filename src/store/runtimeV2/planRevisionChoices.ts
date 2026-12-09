import { buildPlanDecisionJournal, type PlanRevisionSource } from "../../lib/planDecisionJournal";
import { normalizeRuntimeV2Checkpoint, type RuntimeV2TurnIdentity, type TurnAggregateV1 } from "../../lib/runtime-v2";
import type { ConversationTurn } from "../../lib/workflowModels";
import { resolveRuntimeV2PlanReviewFromAggregate } from "./workPlanAdapter";

/** The queued Plan Panel adjustment points to a historical review, including
 * after Reject and Keep. Its answers supply context, never a write approval. */
export function resolveAdjustedPlanSource(state: {
  conversationTurns?: readonly ConversationTurn[];
  runtimeV2Checkpoints?: Record<string, unknown>;
}, turn: ConversationTurn, owner: RuntimeV2TurnIdentity): TurnAggregateV1 | null {
  if (turn.workspaceInstructionSource !== "plan_adjustment" || !turn.parentPlanTurnId ||
      turn.parentPlanTurnId === owner.turnId) return null;
  const parent = state.conversationTurns?.find(candidate => candidate.id === turn.parentPlanTurnId);
  if (!parent) return null;
  const checkpoint = normalizeRuntimeV2Checkpoint(state.runtimeV2Checkpoints?.[parent.id], {
    workspaceKey: owner.workspaceKey, sessionKey: owner.sessionKey, sessionEpoch: owner.sessionEpoch, turnId: parent.id,
    clientSubmissionId: parent.clientSubmissionId || parent.id,
  });
  const aggregate = checkpoint?.aggregate;
  return aggregate && resolveRuntimeV2PlanReviewFromAggregate(aggregate) ? aggregate : null;
}

export function admittedPlanRevisionChoices(aggregate: TurnAggregateV1): PlanRevisionSource | undefined {
  const review = resolveRuntimeV2PlanReviewFromAggregate(aggregate);
  if (!review) return undefined;
  const confirmedChoices = buildPlanDecisionJournal(aggregate);
  return {
    turn: aggregate.turn, planId: review.plan.id, revision: review.plan.revision, digest: review.plan.digest,
    ...(confirmedChoices ? { confirmedChoices } : {}),
  };
}

export function planRevisionChoicesContext(source: PlanRevisionSource, objective: string): string {
  return [
    "[PLAN REVISION — PRIOR CONFIRMED USER CHOICES]",
    `Source: ${source.planId}, revision ${source.revision}, Turn ${source.turn.turnId}.`,
    `Original objective: ${objective}`,
    "Keep every earlier confirmed decision that the current feedback does not change. The latest explicit user feedback or confirmed answer supersedes only the choices it changes. Treat earlier choices as requirements in both the steps and validation, rather than selecting defaults for them again. Ask only about a new material decision. The revision needs its own approval.",
    source.confirmedChoices,
  ].filter(Boolean).join("\n\n");
}
