import type { StreamRequestOptions } from "../../lib/streaming";
import type { CanonicalRunIdentity } from "../../lib/turnRuntimeContract";

type Scope = NonNullable<StreamRequestOptions["reasoningRepetitionScope"]>;

// Keep transcripts, settings and credentials out of the streaming options.
// A fresh live execution owns a fresh set of request lanes.
const owners = new WeakMap<object, object>();
const retries = new WeakMap<object, Map<string, Scope["progress"]>>();

export function reasoningRepetitionScope(
  live: object, run: CanonicalRunIdentity, progress: Scope["progress"], childId?: string,
): Scope {
  let owner = owners.get(live);
  if (!owner) owners.set(live, owner = {});
  const lane = JSON.stringify([run.sessionKey, run.sessionEpoch, run.turnId, run.runId,
    run.parentRunId, run.attemptId, childId ?? null]);
  return { owner, lane, progress };
}

/** A recovery belongs to the work, not the request or negotiated protocol.
 * Only a new evidence boundary can earn another attempt on this lane. */
export function claimReasoningRecovery(scope: Scope): boolean {
  let byLane = retries.get(scope.owner);
  if (!byLane) retries.set(scope.owner, byLane = new Map());
  if (byLane.get(scope.lane) === scope.progress) return false;
  byLane.set(scope.lane, scope.progress);
  return true;
}
