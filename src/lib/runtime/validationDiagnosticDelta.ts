import { getShellToolCwd } from "../toolExecutionContract";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2Event } from "./events";
import { scheduledCommandsByKey } from "./executionContract";
import { hasRuntimeV2ValidationVerdict } from "./validationAttempt";
import {
  computeValidationDiagnosticDelta,
  extractValidationDiagnostics,
  type ValidationDiagnosticDelta,
} from "./validationDiagnostics";
import { validationKey } from "./validationRetry";
import { validationRunnerUnavailable } from "./validationRunnerUnavailable";

type ValidationCompletedEvent = Extract<RuntimeV2Event, { type: "validation.completed" }>;

function validationEventCwd(
  commands: ReturnType<typeof scheduledCommandsByKey>,
  event: ValidationCompletedEvent,
): string {
  const args = commands.get(event.idempotencyKey)?.payload.arguments as Record<string, unknown> | undefined;
  return getShellToolCwd(args ?? {});
}

function isComparableValidationEvent(event: RuntimeV2Event): event is ValidationCompletedEvent {
  if (event.type !== "validation.completed") return false;
  if (!hasRuntimeV2ValidationVerdict(event)) return false;
  if (!event.passed && validationRunnerUnavailable(String(event.presentation?.message || ""))) {
    return false;
  }
  return true;
}

export function deriveRuntimeV2ValidationDiagnosticDelta(
  aggregate: TurnAggregateV1 | null | undefined,
  targetEvent: ValidationCompletedEvent | null | undefined,
): ValidationDiagnosticDelta | undefined {
  if (!aggregate || !targetEvent || !isComparableValidationEvent(targetEvent)) {
    return undefined;
  }
  const workspace = aggregate.turn?.workspaceKey;
  const commands = scheduledCommandsByKey(aggregate);
  const targetKey = validationKey(aggregate, targetEvent, commands);
  const current = targetEvent.passed
    ? []
    : extractValidationDiagnostics(
        String(targetEvent.presentation?.message || ""),
        workspace,
        validationEventCwd(commands, targetEvent),
      );

  let previousEvent: ValidationCompletedEvent | undefined;
  const targetIndex = aggregate.events.indexOf(targetEvent);
  const startIndex = targetIndex >= 0 ? targetIndex - 1 : aggregate.events.length - 1;
  for (let index = startIndex; index >= 0; index -= 1) {
    const candidate = aggregate.events[index]!;
    if (targetIndex < 0 && candidate.sequence >= targetEvent.sequence) continue;
    if (!isComparableValidationEvent(candidate)) continue;
    if (!candidate.run || !targetEvent.run || !isSameCanonicalRunIdentity(candidate.run, targetEvent.run)) {
      continue;
    }
    if (validationKey(aggregate, candidate, commands) !== targetKey) continue;
    previousEvent = candidate;
    break;
  }

  const previous = previousEvent && !previousEvent.passed
    ? extractValidationDiagnostics(
        String(previousEvent.presentation?.message || ""),
        workspace,
        validationEventCwd(commands, previousEvent),
      )
    : [];

  if (targetEvent.passed) {
    if (previous.length === 0) return undefined;
    return computeValidationDiagnosticDelta(previous, [], {
      hasPrevious: true,
      previousSequence: previousEvent!.sequence,
      currentSequence: targetEvent.sequence,
    });
  }

  if (current.length === 0) return undefined;

  const hasPrevious = Boolean(previousEvent && (previousEvent.passed || previous.length > 0));
  return computeValidationDiagnosticDelta(
    hasPrevious ? previous : [],
    current,
    {
      hasPrevious,
      ...(hasPrevious ? { previousSequence: previousEvent!.sequence } : {}),
      currentSequence: targetEvent.sequence,
    },
  );
}

export function formatValidationDiagnosticDelta(
  delta: ValidationDiagnosticDelta | null | undefined,
  language: "zh" | "en",
): string | undefined {
  if (!delta || !delta.hasPrevious) return undefined;
  const zh = language === "zh";
  if (delta.remainingCount > 0) {
    return zh
      ? `剩余 ${delta.remainingCount} 项（已修复 ${delta.fixedCount}，新增 ${delta.newCount}）`
      : `${delta.remainingCount} remaining (${delta.fixedCount} fixed, ${delta.newCount} new)`;
  }
  if (delta.fixedCount > 0) {
    return zh
      ? `已修复 ${delta.fixedCount} 项，剩余 0 项`
      : `${delta.fixedCount} fixed, 0 remaining`;
  }
  return undefined;
}
