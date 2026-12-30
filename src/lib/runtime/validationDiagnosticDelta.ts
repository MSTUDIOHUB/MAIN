import { getShellToolCwd, shellCommandIdentity } from "../toolExecutionContract";
import { normalizeValidationReceiptPath } from "../validationContract";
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
import { validationRunnerUnavailable } from "./validationRunnerUnavailable";

type ValidationCompletedEvent = Extract<RuntimeV2Event, { type: "validation.completed" }>;

function validationEventCommand(
  commands: ReturnType<typeof scheduledCommandsByKey>,
  event: ValidationCompletedEvent,
): string {
  const args = commands.get(event.idempotencyKey)?.payload.arguments as Record<string, unknown> | undefined;
  return String(args?.command || args?.cmd || "").trim();
}

function validationEventCwd(
  commands: ReturnType<typeof scheduledCommandsByKey>,
  event: ValidationCompletedEvent,
): string {
  const args = commands.get(event.idempotencyKey)?.payload.arguments as Record<string, unknown> | undefined;
  return getShellToolCwd(args ?? {});
}

/** Diagnostic tracking follows the actual command and directory across
 * execution-contract revisions. Formal acceptance keys remain in validationRetry.ts. */
function diagnosticComparisonKey(
  state: TurnAggregateV1,
  attempt: ValidationCompletedEvent,
  commands: ReturnType<typeof scheduledCommandsByKey>,
): string {
  const scheduled = commands.get(attempt.idempotencyKey);
  const args = scheduled?.payload.arguments as Record<string, unknown> | undefined;
  const cwd = normalizeValidationReceiptPath(getShellToolCwd(args ?? {}), state.turn?.workspaceKey ?? "");
  const rawCommand = String(args?.command || args?.cmd || "").trim();
  return JSON.stringify([
    scheduled?.payload.toolName ?? attempt.presentation?.toolName,
    cwd,
    rawCommand ? shellCommandIdentity(rawCommand) : attempt.presentation?.target ?? "",
  ]);
}

function isComparableValidationEvent(
  event: RuntimeV2Event,
  commands: ReturnType<typeof scheduledCommandsByKey>,
): event is ValidationCompletedEvent {
  if (event.type !== "validation.completed") return false;
  if (!hasRuntimeV2ValidationVerdict(event)) return false;
  if (!event.passed && validationRunnerUnavailable(String(event.presentation?.message || ""), validationEventCommand(commands, event))) {
    return false;
  }
  return true;
}

export function deriveRuntimeV2ValidationDiagnosticDelta(
  aggregate: TurnAggregateV1 | null | undefined,
  targetEvent: ValidationCompletedEvent | null | undefined,
): ValidationDiagnosticDelta | undefined {
  if (!aggregate || !targetEvent) return undefined;
  const commands = scheduledCommandsByKey(aggregate);
  if (!isComparableValidationEvent(targetEvent, commands)) {
    return undefined;
  }
  const workspace = aggregate.turn?.workspaceKey;
  const targetKey = diagnosticComparisonKey(aggregate, targetEvent, commands);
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
    if (!isComparableValidationEvent(candidate, commands)) continue;
    if (!candidate.run || !targetEvent.run || !isSameCanonicalRunIdentity(candidate.run, targetEvent.run)) {
      continue;
    }
    if (diagnosticComparisonKey(aggregate, candidate, commands) !== targetKey) continue;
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
