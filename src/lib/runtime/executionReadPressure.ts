import type { TurnAggregateV1 } from "./aggregate";
import { scheduledCommandsByKey } from "./executionContract";
import { runtimeV2NovelExecutionObservationSequences } from "./executionObservationProgress";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";

export interface ExecutionReadPressure {
  readonly repeated: number;
  readonly fresh: number;
  readonly batches: number;
}

const cache = new WeakMap<TurnAggregateV1, ExecutionReadPressure | null>();

/** Advisory only. The existing recovery lease still counts genuine new
 * observations (including a targeted visibility repair). A mixed batch or
 * a search between repeated reads need not erase the longer trend. */
export function executionReadPressure(state: TurnAggregateV1 | null | undefined): ExecutionReadPressure | null {
  const run = state?.run?.identity;
  if (!state || !run || state.run?.status !== "running" || state.strategy !== "execute" || state.workPlan || state.sealedWorkPlan ||
      state.objective.completionRequirement?.kind !== "workspace_change") return null;
  if (cache.has(state)) return cache.get(state)!;
  const commands = scheduledCommandsByKey(state);
  let novel: ReadonlySet<number> | undefined;
  let repeated = 0, fresh = 0, batches = 0;
  let inBatch = false;
  for (let i = state.events.length - 1; i >= 0; i--) {
    const event = state.events[i]!;
    if (!("run" in event) || !isSameCanonicalRunIdentity(event.run, run)) continue;
    if (event.type === "run.started" || event.type === "run.resumed" || event.type === "guidance.admitted" ||
        event.type === "subagent.completed" || event.type === "validation.completed") break;
    if (event.type === "provider.responded") {
      if (inBatch) batches++;
      inBatch = false;
      // Stop before unrelated initial exploration. Count all siblings of
      // this decision before deciding whether it mostly replayed old facts.
      if (batches > 1 && repeated >= fresh) break;
      continue;
    }
    if (event.type !== "tool.completed") continue;
    const name = commands.get(event.idempotencyKey)?.payload.toolName ?? event.presentation?.toolName;
    if (name === "update_tasks") continue;
    if (event.status !== "succeeded" || event.effectKind !== "observation") break;
    // Replays deliberately carry no new source evidence.
    if (name !== "read_file" || (event.receiptOrigin !== "replayed" &&
        !event.evidence.some(item => item.kind === "source" && item.version))) continue;
    if (event.receiptOrigin === "replayed" ||
        !(novel ??= runtimeV2NovelExecutionObservationSequences(state)).has(event.sequence)) {
      repeated++;
      inBatch = true;
    } else fresh++;
  }
  const result = batches > 1 && repeated >= fresh ? { repeated, fresh, batches } : null;
  cache.set(state, result);
  return result;
}
