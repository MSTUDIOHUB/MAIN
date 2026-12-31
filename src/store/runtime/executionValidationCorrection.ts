import type { TurnAggregateV1 } from "../../lib/runtime";
import { runtimeV2DirectExecuteReadyForConclusion } from "../../lib/runtime/phaseTransition";
import { getShellToolCwd } from "../../lib/toolExecutionContract";
import { normalizeValidationWorkspaceCwd } from "../../lib/validationContract";
import { diagnosticSourceHints, type DiagnosticSourceHint, type ValidationDiagnosticDelta } from "../../lib/runtime/validationDiagnostics";
import { deriveRuntimeV2ValidationDiagnosticDelta } from "../../lib/runtime/validationDiagnosticDelta";
import { validationDependencyMissing, validationRunnerUnavailable } from "../../lib/runtime/validationRunnerUnavailable";
import { validationFailureWindow, sameUnavailableValidation } from "../../lib/runtime/validationRetry";

export interface RuntimeV2ValidationCorrectionWindow {
  readonly active: boolean;
  readonly failureSequence: number | null;
  readonly repeatedFailedValidations: number;
  /** The sealed finite validator itself failed before yielding any exact
   * source diagnostic. Runtime must request a different bounded validator,
   * not invent a source-read loop. */
  readonly validationCommandUnavailable: boolean;
  readonly validationDependencyMissing?: true;
  readonly automaticDiagnostic?: string;
  readonly failedValidationCommand: string | null;
  readonly failedValidationCwd?: string;
  readonly diagnosticSourceHints: readonly DiagnosticSourceHint[];
  readonly diagnosticDelta?: ValidationDiagnosticDelta;
}

/**
 * A real failed acceptance check reopens implementation against the newest
 * mutation boundary. Diagnostic paths and lines are guidance, not a second
 * overlapping read-state machine: ordinary source visibility, mutation
 * preflight, and consecutive no-effect recovery remain the only hard guards.
 */
export function deriveRuntimeV2ValidationCorrectionWindow(
  aggregate: TurnAggregateV1 | null,
): RuntimeV2ValidationCorrectionWindow {
  const inactive: RuntimeV2ValidationCorrectionWindow = {
    active: false,
    failureSequence: null,
    repeatedFailedValidations: 0,
    validationCommandUnavailable: false,
    failedValidationCommand: null,
    diagnosticSourceHints: [],
  };
  if (!aggregate) return inactive;
  const { failures, repeated } = validationFailureWindow(aggregate);
  // A corrected ad hoc assertion may differ from the failed one. Required
  // project checks and contract slots remain outstanding in the kernel.
  if (!failures.length || (aggregate.strategy === "execute" && !aggregate.workPlan &&
      runtimeV2DirectExecuteReadyForConclusion(aggregate))) return inactive;

  const commands = new Map(aggregate.events.flatMap((event) =>
    event.type === "command.scheduled"
      ? [[event.command.idempotencyKey, event.command] as const]
      : []
  ));
  // Prefer a current, actionable source failure over a missing runner.
  // Within each category the newest still-unsatisfied validator wins.
  const candidates = failures.slice().reverse().map(failure => {
    const args = commands.get(failure.idempotencyKey)?.payload.arguments as Record<string, unknown> | undefined;
    const command = String(args?.command || args?.cmd || "").trim() || null;
    const message = String(failure.presentation?.message || "");
    const cwd = normalizeValidationWorkspaceCwd(getShellToolCwd(args ?? {}), aggregate.turn?.workspaceKey);
    const unavailable = !!command && validationRunnerUnavailable(message, command) &&
      sameUnavailableValidation(aggregate, failure, args ?? {});
    const dependency = !unavailable && validationDependencyMissing(message);
    const hints = unavailable ? [] : diagnosticSourceHints(message, aggregate.turn?.workspaceKey, getShellToolCwd(args ?? {}));
    const scheduled = commands.get(failure.idempotencyKey);
    const automatic = scheduled?.kind === "execute_validation" &&
      scheduled.payload.toolName === "run_command" && !scheduled.payload.toolCallId;
    return { failure, command, cwd, unavailable, dependency, hints, automatic };
  });
  const selected = candidates.find(item => item.hints.length && !item.dependency)
    ?? candidates.find(item => !item.unavailable) ?? candidates[0];
  const diagnosticDelta = selected.unavailable
    ? undefined
    : deriveRuntimeV2ValidationDiagnosticDelta(aggregate, selected.failure);
  return {
    active: true,
    failureSequence: selected.failure.sequence,
    repeatedFailedValidations: repeated,
    validationCommandUnavailable: selected.unavailable,
    ...(selected.dependency ? { validationDependencyMissing: true } : {}),
    failedValidationCommand: selected.command,
    ...(selected.command && selected.cwd ? { failedValidationCwd: selected.cwd } : {}),
    diagnosticSourceHints: selected.hints,
    ...(diagnosticDelta ? { diagnosticDelta } : {}),
    ...(selected.automatic && selected.failure.presentation?.message
      ? { automaticDiagnostic: selected.failure.presentation.message.slice(0, 1600) } : {}),
  };
}
