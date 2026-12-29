import type { TurnAggregateV1 } from "../../lib/runtime-v2/aggregate";
import { scheduledCommandsByKey } from "../../lib/runtime-v2/executionContract";
import { runtimeV2NovelExecutionObservationSequences } from "../../lib/runtime-v2/executionObservationProgress";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { pendingTurnTaskTargets } from "../../lib/runtime-v2/turnTaskReceipt";

/** Only emitted for recovery or repeated reads. Use the scheduler's novelty
 * definition and occurrence count. A read batch is the last decision only. */
export function executionProgressDiagnostic(state: TurnAggregateV1, pendingTargets: number | undefined, reason: unknown, now: number) {
  try {
    const run = state.run?.identity;
    if (!run) return {};
    const novel = runtimeV2NovelExecutionObservationSequences(state);
    const commands = scheduledCommandsByKey(state);
    let last, batch = true, fresh = 0, repeated = 0, replayed = 0;
    for (let i = state.events.length - 1; i >= 0; i--) {
      const event = state.events[i];
      if (!("run" in event) || !isSameCanonicalRunIdentity(event.run, run)) continue;
      if (event.type === "run.started" || event.type === "run.resumed") break;
      if (!last && novel.has(event.sequence)) last = event;
      if (event.type === "provider.responded") batch = false;
      if (last && !batch) break;
      if (!batch || event.type !== "tool.completed" || event.status !== "succeeded" ||
          (commands.get(event.idempotencyKey)?.payload.toolName ?? event.presentation?.toolName) !== "read_file") continue;
      if (event.receiptOrigin === "replayed") replayed++;
      else if (novel.has(event.sequence)) fresh++;
      else repeated++;
    }
    return { progress: {
      reason: typeof reason === "string" ? reason : "repeated_reads",
      lastEvidenceSequence: last?.sequence ?? null, sinceEvidenceMs: last ? Math.max(0, now - last.at) : null,
      pendingTargets: pendingTargets ?? pendingTurnTaskTargets(state).length, fresh, repeated, replayed,
    } };
  } catch { return { progress: { unavailable: true } }; }
}
