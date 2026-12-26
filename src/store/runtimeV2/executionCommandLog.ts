import { parseResultRecord } from "./executionEvidence";

const MAX_COMMAND_ERROR_EXCERPT_CHARS = 320;
const ANSI_ESCAPE_PATTERN = /\x1b\[[0-9;]*[a-zA-Z]/g;

function workspaceRelativeLogCwd(rawCwd: unknown, workspace: string | undefined): string | undefined {
  if (typeof rawCwd !== "string") return undefined;
  const trimmed = rawCwd.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  const isAbsolute = normalized.startsWith("/") || /^[a-zA-Z]:(?:\/|$)/.test(normalized);
  if (!isAbsolute) {
    return normalized.replace(/^\.\/+/, "") || ".";
  }
  const base = workspace?.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!base) return undefined;
  const cmpCwd = /^[a-zA-Z]:/.test(normalized) ? normalized.toLowerCase() : normalized;
  const cmpBase = /^[a-zA-Z]:/.test(base) ? base.toLowerCase() : base;
  if (cmpCwd === cmpBase) return ".";
  if (cmpCwd.startsWith(`${cmpBase}/`)) {
    return normalized.slice(base.length + 1) || ".";
  }
  return undefined;
}

function sanitizeCommandErrorExcerpt(
  parsedResult: Record<string, unknown> | null,
  rawOutput: unknown,
  workspace: string | undefined,
): string | undefined {
  const candidates = [
    parsedResult?.stderr,
    parsedResult?.stdout,
    parsedResult?.error,
    parsedResult?.message,
    parsedResult ? undefined : rawOutput,
  ];
  const raw = candidates.find((entry) => typeof entry === "string" && entry.trim().length > 0);
  if (typeof raw !== "string") return undefined;
  let cleaned = raw
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  const ws = workspace?.trim().replace(/\/+$/, "");
  if (ws) {
    cleaned = cleaned.split(ws).join(".");
    const wsBackslash = ws.replace(/\//g, "\\");
    if (wsBackslash !== ws) cleaned = cleaned.split(wsBackslash).join(".");
  }
  cleaned = cleaned
    .replace(/Bearer\s+[\w.+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/("(?:authorization|api[-_]?key|x-api-key|token|password|secret)"\s*:\s*)"[^"]*"/gi, "$1\"[REDACTED]\"")
    .replace(/((?:authorization|api[-_]?key|x-api-key|token|password|secret)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]");
  if (cleaned.length > MAX_COMMAND_ERROR_EXCERPT_CHARS) {
    cleaned = `${cleaned.slice(0, MAX_COMMAND_ERROR_EXCERPT_CHARS - 1)}…`;
  }
  return cleaned;
}

export function buildCommandLogDiagnostics(input: {
  readonly commandKind: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly nativeCommand: Record<string, unknown> | null;
  readonly rawOutput: unknown;
  readonly workspace: string | undefined;
  readonly semanticStatus: string;
}): Record<string, unknown> {
  if (input.toolName !== "run_command" && input.commandKind !== "execute_validation") {
    return {};
  }
  const parsed = input.nativeCommand ?? parseResultRecord(input.rawOutput);
  const exitCode = typeof parsed?.exitCode === "number" && Number.isFinite(parsed.exitCode)
    ? parsed.exitCode
    : undefined;
  const cwd = workspaceRelativeLogCwd(input.args.cwd, input.workspace);
  const errorExcerpt = input.semanticStatus === "failed"
    ? sanitizeCommandErrorExcerpt(parsed, input.rawOutput, input.workspace)
    : undefined;
  return {
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(errorExcerpt !== undefined ? { errorExcerpt } : {}),
  };
}
