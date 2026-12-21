import type { TurnAggregateV1 } from "../../lib/runtime-v2";
import { runtimeV2DirectExecuteReadyForConclusion } from "../../lib/runtime-v2/phaseTransition";
import { getShellToolCwd } from "../../lib/toolExecutionContract";
import { normalizeValidationWorkspaceCwd } from "../../lib/validationContract";
import { isAbsoluteWorkspacePath } from "../../lib/workspacePaths";
import { validationDependencyMissing, validationRunnerUnavailable } from "../../lib/runtime-v2/validationRunnerUnavailable";
import { pendingValidationFailures, sameUnavailableValidation } from "../../lib/runtime-v2/validationRetry";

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
  readonly diagnosticSourceHints: readonly {
    readonly target: string;
    readonly line: number;
    readonly startLine: number;
    readonly endLine: number;
  }[];
}

function diagnosticSourceHints(message: string, workspace: string | undefined, cwd: string) {
  const hints: RuntimeV2ValidationCorrectionWindow["diagnosticSourceHints"][number][] = [];
  const seen = new Set<string>();
  const directory = normalizeValidationWorkspaceCwd(cwd, workspace);
  for (const rawLine of message.split(/\r?\n/)) {
    const text = rawLine.trim().replace(/^(?:\[ERROR\]\s*|(?:file|path):\s*|-->\s*|at\s+(?:.*?\s+\()?)/i, "");
    const frame = text.match(/^File\s+["'](.+?)["'],\s+line\s+(\d+)\b/);
    // Roslyn / MSBuild / tsc, Maven, then path:line[:column] formats
    // (including rustc, Go, javac, Clang/GCC and JS stack traces).
    const match = frame ?? text.match(/^(.+?)\((\d+)(?:,\s*\d+){0,3}\)(?:\s*:|\s|$)/)
      ?? text.match(/^(.+?):\[(\d+),\s*\d+\]/)
      ?? text.match(/^(.+?):(\d+)(?::\d+)?(?:[:)\s]|$)/);
    if (!match) continue;
    const path = match[1].trim().replace(/\\/g, "/");
    const line = Number(match[2]);
    if (!path || path.length > 500 || !Number.isSafeInteger(line) || line <= 0 || line > 2_147_483_647 ||
        !/\.[\w+-]+$/u.test(path) || /[<>|*?:"\u0000-\u001f]/.test(path.replace(/^[a-z]:\//i, "/")) ||
        /(?:^|\/)(?:node_modules|\.venv|site-packages|\.git)(?:\/|$)/.test(path)) continue;
    // The tool speaks workspace-relative paths. Some historical events have
    // no workspace key, so retain their absolute display paths as-is.
    const absolute = isAbsoluteWorkspacePath(path);
    if (!absolute && !directory) continue;
    const qualified = absolute || directory === "." ? path : directory + "/" + path;
    const key = absolute && !workspace ? path : normalizeValidationWorkspaceCwd(qualified, workspace);
    if (!key || key === "." || seen.has(key + ":" + line)) continue;
    seen.add(key + ":" + line);
    // Preserve the compiler's filename casing when the normalized Windows
    // identity is lowercase.
    const target = key.startsWith("/") ? key : qualified.split("/").filter(part => part && part !== ".")
      .slice(-key.split("/").length).join("/");
    const hint = { target, line, startLine: Math.max(1, line - 24), endLine: line + 24 };
    // The innermost workspace frame is last in a Python traceback.
    if (frame) hints.unshift(hint);
    else hints.push(hint);
  }
  return hints.slice(0, 12);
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
  const failures = pendingValidationFailures(aggregate);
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
    const unavailable = !!command && validationRunnerUnavailable(message) &&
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
  return {
    active: true,
    failureSequence: selected.failure.sequence,
    repeatedFailedValidations: Math.max(0, failures.length - 1),
    validationCommandUnavailable: selected.unavailable,
    ...(selected.dependency ? { validationDependencyMissing: true } : {}),
    failedValidationCommand: selected.command,
    ...(selected.command && selected.cwd ? { failedValidationCwd: selected.cwd } : {}),
    diagnosticSourceHints: selected.hints,
    ...(selected.automatic && selected.failure.presentation?.message
      ? { automaticDiagnostic: selected.failure.presentation.message.slice(0, 1600) } : {}),
  };
}
