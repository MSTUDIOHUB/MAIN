import type { CapsuleModelFeedbackItem } from "./capsuleModelFeedback";
import type { TurnAggregateV1 } from "./runtime-v2/aggregate";
import { isSameCanonicalRunIdentity } from "./turnRuntimeContract";
import { publicInterimDraft, runtimeV2PublicProgressCommentary } from "./runtime-v2/projection";

/** Snapshot of committed UI data, not a read receipt. An empty history can
 * be normal while a projection is pending. Never log prose or live deltas. */
export function capsuleFeedbackDiagnostic(
  state: TurnAggregateV1 | null | undefined, history: readonly CapsuleModelFeedbackItem[],
  turnId?: string | null, sessionKey?: string | null,
) {
  const run = state?.run?.identity;
  if (!state || !run || run.turnId !== turnId || run.sessionKey !== sessionKey) return;
  const settled = history.filter(item => !item.streaming);
  const keys = new Set(settled.map(item => item.key));
  const published = new Set<string>();
  const candidates = new Map<string, number>();
  let filtered = 0, drafts = 0;
  for (const event of state.events) {
    if (event.type === "projection.published" && event.audience === "chat_milestone" && event.projection?.dedupeKey) {
      published.add("projection:" + event.projection.dedupeKey);
    }
    if (event.type !== "provider.responded" || !isSameCanonicalRunIdentity(event.run, run)) continue;
    const result = event.result;
    if (!result.visibleText && !result.commentary) continue;
    if (result.toolCalls.length) {
      if (runtimeV2PublicProgressCommentary(result)) {
        candidates.set("projection:" + run.turnId + ":provider-commentary:" + event.idempotencyKey, event.sequence);
      } else filtered++;
    } else if (result.withheldReason) {
      if (publicInterimDraft(result)) drafts++;
      else filtered++;
    }
  }
  if (!filtered && !drafts && !settled.length && !candidates.size) return;
  let retained = 0, unpublished = 0, missingSequence;
  for (const [key, seq] of candidates) {
    if (keys.has(key)) retained++;
    else {
      if (!published.has(key)) unpublished++;
      missingSequence = seq;
    }
  }
  const projectedMissing = candidates.size - retained - unpublished;
  return {
    turnId: run.turnId, runId: run.runId, commentary: candidates.size, retained,
    historyItems: settled.length, historyOnly: settled.filter(item => item.historyOnly).length,
    ...(drafts && { draftCandidates: drafts, draftsRetained: settled.filter(item => item.unverified).length }),
    ...(filtered && { filtered }), ...(unpublished && { unpublished }),
    ...(projectedMissing && { projectedMissing }), ...(missingSequence != null && { missingSequence }),
  };
}
