import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2Event } from "./events";
import { runtimeV2NovelExecutionObservationSequences } from "./executionObservationProgress";
import { isRuntimeV2ValidationAttempt } from "./validationAttempt";

/** Only the exact response whose wait was deferred is neutral for recovery.
 * Never reset a previous stall or hide another failed tool in a mixed batch. */
export function deferredWaitResponses(events: readonly RuntimeV2Event[]): ReadonlySet<number> {
  const neutral = new Set<number>();
  let response: Extract<RuntimeV2Event, { type: "provider.responded" }> | undefined;
  let key: string | undefined;
  for (const event of events) {
    if (event.type === "provider.responded") {
      key = undefined;
      response = event.result.toolCalls.length === 1 && event.result.toolCalls[0]?.name === "wait_subagents" &&
        !event.result.diagnostics.length && !event.result.actionReceipts?.length ? event : undefined;
    } else if (response && event.type === "command.scheduled" && event.command.kind === "join_subagents" &&
      event.command.payload.deferredJobIds && event.command.payload.toolCallId === response.result.toolCalls[0]?.id) {
      key = event.command.idempotencyKey;
    } else if (response && key && event.type === "command.completed" &&
      event.idempotencyKey === key && event.status === "succeeded") {
      neutral.add(response.sequence);
    }
  }
  return neutral;
}

function eventEvidence(
  event: RuntimeV2Event,
): readonly { readonly id: string }[] {
  if (event.type === "validation.completed" && !isRuntimeV2ValidationAttempt(event)) return [];
  if (
    event.type === "observation.recorded" ||
    event.type === "tool.completed" ||
    event.type === "validation.completed" ||
    event.type === "subagent.completed"
  ) {
    return event.type === "observation.recorded"
      ? [event.evidence]
      : event.evidence;
  }
  return [];
}

/** Only an effect-boundary receipt with a previously unseen evidence id is
 * parent progress. Model requests, scheduler calls, replayed reads, rejected
 * tools, and failed validations remain observable lifecycle facts but cannot
 * manufacture useful work. */
export function* runtimeV2ParentProgressReceipts(aggregate: TurnAggregateV1) {
  // A new ID alone cannot turn a duplicate source window into progress.
  const novel = aggregate.run && runtimeV2NovelExecutionObservationSequences(aggregate);
  const scheduledByKey = new Map(
    aggregate.events.flatMap((event) =>
      event.type === "command.scheduled"
        ? [[event.command.idempotencyKey, event] as const]
        : []
    ),
  );
  const seenEvidenceIds = new Set<string>();
  for (const event of aggregate.events) {
    const evidence = eventEvidence(event);
    const hasNovelEvidence = evidence.some((entry) =>
      !!entry.id && !seenEvidenceIds.has(entry.id)
    );
    const successfulTool = event.type === "tool.completed" &&
      event.status === "succeeded" &&
      event.receiptOrigin !== "replayed";
    const successfulValidation = isRuntimeV2ValidationAttempt(event) &&
      event.passed;
    if (hasNovelEvidence && (successfulTool || successfulValidation) && (!novel || novel.has(event.sequence))) {
      const scheduled = scheduledByKey.get(event.idempotencyKey);
      if (
        scheduled &&
        (
          scheduled.command.kind === "execute_tool" ||
          scheduled.command.kind === "execute_validation"
        ) &&
        event.at >= scheduled.at
      ) {
        yield { scheduled, completed: event };
      }
    }
    for (const entry of evidence) {
      if (entry.id) seenEvidenceIds.add(entry.id);
    }
  }
}
