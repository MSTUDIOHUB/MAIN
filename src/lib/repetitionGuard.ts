import { looksDangerousShellCommand } from "./toolExecutionContract";
import { splitShellSegments } from "./validationContract";

const READ_ONLY_SHELL_TOOL_NAMES = new Set(["run_command", "execute_command"]);
// Keep sed admission intentionally narrow: only the common line-range print
// form is inspection. Broader sed scripts may write through `w` or `-i` and
// therefore remain outside the read-only recovery path.
const READ_ONLY_SHELL_COMMAND_RE = /^(?:(?:pwd|ls|echo|printf)(?:\s|$)|find\s+|cat\s+|grep\b|rg\b|head\b|tail\b|wc\b|cut\b|sort\b|uniq\b|diff\b|stat\b|file\b|strings\b|sed\s+-n\s+['"]?\d+(?:,\d+)?p['"]?(?:\s|$)|git\s+status\b)/i;
const UNSAFE_SHELL_INSPECTION_RE = /(?:^|\s)(?:sudo|rm|mv|cp|chmod|chown|touch|mkdir|rmdir|git\s+(?:add|commit|checkout|switch|reset|clean|push|pull|merge|rebase)|npm|pnpm|yarn|bun|cargo|python|python3|node|sh|bash|zsh)\b/i;
const MUTATING_INSPECTION_ARGUMENT_RE = /(?:^|\s)(?:-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)\b|--(?:output|ext-diff)(?:\s|=|$))/i;

function getShellCommandArgument(args: Record<string, unknown>): string {
  const command = args.command ?? args.cmd ?? args.input;
  return typeof command === "string" ? command.trim() : "";
}

function normalizeShellInspectionSegment(segment: string): string {
  return segment
    .trim()
    .replace(/^\(\s*/, "")
    .replace(/\s*\)$/, "")
    .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, "")
    .trim();
}

export function isReadOnlyShellInspectionToolCall(
  name: string,
  args: Record<string, unknown>,
): boolean {
  if (!READ_ONLY_SHELL_TOOL_NAMES.has(name)) return false;
  // Mirror the native distinction between a file destination and output
  // that is merged or discarded. Check every remaining argument and stage.
  const command = getShellCommandArgument(args)
    .replace(/(^|\s)(?:[12]>&[12]|[12]?>>?[ \t]*\/dev\/null)(?=\s|[;|&]|$)/g, "$1");
  if (!command || /[\r\n`$<>]/.test(command)) return false;

  const parsed = splitShellSegments(command, "inspection");
  if (parsed.rejectionReason) return false;
  const executableSegments = parsed.segments
    .map(segment => normalizeShellInspectionSegment(segment.command))
    .filter(Boolean)
    .filter((segment) => !/^(?:cd|pushd|popd)\b/i.test(segment));

  return executableSegments.length > 0 &&
    executableSegments.every((segment) =>
      !looksDangerousShellCommand(segment) &&
      !UNSAFE_SHELL_INSPECTION_RE.test(segment) &&
      !MUTATING_INSPECTION_ARGUMENT_RE.test(segment) &&
      READ_ONLY_SHELL_COMMAND_RE.test(segment)
    );
}
