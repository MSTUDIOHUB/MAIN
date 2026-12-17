import type { TurnAggregateV1 } from "../../lib/runtime-v2";
import { getShellToolCwd } from "../../lib/toolExecutionContract";
import { normalizeValidationWorkspaceCwd } from "../../lib/validationContract";
import { isAbsoluteWorkspacePath } from "../../lib/workspacePaths";
import { validationDependencyMissing, validationRunnerUnavailable } from "../../lib/runtime-v2/validationRunnerUnavailable";
import { pendingValidationFailures } from "../../lib/runtime-v2/validationRetry";
import { isRuntimeV2ValidationAttempt } from "../../lib/runtime-v2/validationAttempt";

export interface RuntimeV2ValidationCorrectionWindow {
  readonly active: boolean;
  readonly failureSequence: number | null;
  readonly repeatedFailedValidations: number;
  readonly consecutiveFailedValidations: number;
  /** The sealed finite validator itself failed before yielding any exact
   * source diagnostic. Runtime must request a different bounded validator,
   * not invent a source-read loop. */
  readonly validationCommandUnavailable: boolean;
  readonly validationDependencyMissing?: true;
  readonly failedValidationCommand: string | null;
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

function realFailedValidation(
  event: TurnAggregateV1["events"][number],
): event is Extract<
  TurnAggregateV1["events"][number],
  { type: "validation.completed" }
> {
  return isRuntimeV2ValidationAttempt(event) &&
    !event.passed &&
    (
      event.failureKind === "assertion_failed" ||
      event.failureKind === "execution_failed"
    );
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
    consecutiveFailedValidations: 0,
    validationCommandUnavailable: false,
    failedValidationCommand: null,
    diagnosticSourceHints: [],
  };
  if (!aggregate) return inactive;
  const failures = pendingValidationFailures(aggregate);
  if (!failures.length) return inactive;

  let consecutiveFailedValidations = 0;
  for (let index = aggregate.events.length - 1; index >= 0; index -= 1) {
    const event = aggregate.events[index]!;
    if (!isRuntimeV2ValidationAttempt(event)) continue;
    if (event.passed) break;
    if (realFailedValidation(event)) consecutiveFailedValidations += 1;
  }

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
    const unavailable = !!command && failure.failureKind === "execution_failed" && validationRunnerUnavailable(message);
    const dependency = !unavailable && validationDependencyMissing(message);
    const hints = unavailable ? [] : diagnosticSourceHints(message, aggregate.turn?.workspaceKey, getShellToolCwd(args ?? {}));
    return { failure, command, unavailable, dependency, hints };
  });
  const selected = candidates.find(item => item.hints.length && !item.dependency)
    ?? candidates.find(item => !item.unavailable) ?? candidates[0];
  return {
    active: true,
    failureSequence: selected.failure.sequence,
    repeatedFailedValidations: Math.max(0, failures.length - 1),
    consecutiveFailedValidations: Math.max(1, consecutiveFailedValidations),
    validationCommandUnavailable: selected.unavailable,
    ...(selected.dependency ? { validationDependencyMissing: true } : {}),
    failedValidationCommand: selected.command,
    diagnosticSourceHints: selected.hints,
  };
}
