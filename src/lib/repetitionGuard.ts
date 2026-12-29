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

/** A one-shot socket listing can observe the host independently of a
 * workspace command. Do not accept repeat mode, cache options, paths,
 * redirection, multiple stages or arbitrary shell arguments. This is not
 * an approval rule and does not interpret a non-zero process exit. */
export function isSocketInspection(args: Record<string, unknown>): boolean {
  const command = getShellCommandArgument(args);
  if (!command || typeof args.command !== "string" || args.background || args.cmd || args.input ||
      /[\r\n\x60$<>;&|]/.test(command)) return false;
  const [name, ...options] = tokenizeSimpleShellSegment(command) ?? [];
  if (name !== "lsof" && name !== "/usr/sbin/lsof") return false;
  let selected = false;
  for (let index = 0; index < options.length; index++) {
    const option = options[index]!;
    if (/^-[nPat]+$/.test(option) || /^-sTCP:[A-Z_,]+$/.test(option)) continue;
    if (!/^-i/.test(option)) return false;
    const selector = option === "-i" && options[index + 1]?.startsWith(":")
      ? options[++index]! : option.slice(2);
    if (!/^[46]?(?:TCP|UDP)?(?::\d+(?:[-,]\d+)*)?$/i.test(selector)) return false;
    selected = true;
  }
  return selected;
}

export function isReadOnlyShellInspectionToolCall(
  name: string,
  args: Record<string, unknown>,
): boolean {
  if (!READ_ONLY_SHELL_TOOL_NAMES.has(name)) return false;
  if (isSocketInspection(args)) return true;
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

const CURL_VALUE_LONG_FLAGS = new Set([
  "--max-time",
  "--connect-timeout",
  "--header",
  "--write-out",
  "--retry",
  "--retry-delay",
  "--user-agent",
]);
const CURL_VALUE_SHORT_FLAGS = new Set(["-m", "-H", "-w", "-A"]);
const CURL_BOOLEAN_LONG_FLAGS = new Set([
  "--silent",
  "--show-error",
  "--fail",
  "--fail-with-body",
  "--head",
  "--include",
  "--location",
  "--get",
  "--http1.1",
  "--http2",
  "--ipv4",
  "--ipv6",
  "--no-progress-meter",
  "--verbose",
  "--insecure",
]);
const CURL_BOOLEAN_SHORT_FLAG_RE = /^-[sSfLiIvGk46]+$/;
const CURL_READ_ONLY_METHOD_RE = /^(?:GET|HEAD)$/i;

export function tokenizeSimpleShellSegment(segment: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < segment.length; index += 1) {
    const ch = segment[index]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && index + 1 < segment.length) {
        current += segment[index + 1]!;
        index += 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\" && index + 1 < segment.length) {
      current += segment[index + 1]!;
      inToken = true;
      index += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote) return null;
  if (inToken) tokens.push(current);
  return tokens;
}

/** Recognize a single strictly read-only HTTP GET/HEAD curl probe. */
export function isReadOnlyHttpProbeShellCommand(
  name: string,
  args: Record<string, unknown>,
): boolean {
  if (!READ_ONLY_SHELL_TOOL_NAMES.has(name)) return false;
  const command = getShellCommandArgument(args)
    .replace(/(^|\s)(?:[12]>&[12]|[12]?>>?[ \t]*\/dev\/null)(?=\s|[;|&]|$)/g, "$1");
  if (!command || /[\r\n`$<>]/.test(command)) return false;

  const parsed = splitShellSegments(command, "inspection");
  if (parsed.rejectionReason) return false;
  const executableSegments = parsed.segments
    .map(segment => normalizeShellInspectionSegment(segment.command))
    .filter(Boolean)
    .filter((segment) => !/^(?:cd|pushd|popd)\b/i.test(segment));
  if (executableSegments.length !== 1) return false;
  const segment = executableSegments[0]!;
  if (looksDangerousShellCommand(segment)) return false;
  const tokens = tokenizeSimpleShellSegment(segment);
  if (!tokens || tokens.length < 2 || tokens[0]!.toLowerCase() !== "curl") return false;

  let hasHttpUrl = false;
  let afterDoubleDash = false;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (!afterDoubleDash && token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && token.startsWith("-")) {
      if (token === "-X" || token === "--request") {
        const method = tokens[index + 1];
        if (!method || !CURL_READ_ONLY_METHOD_RE.test(method)) return false;
        index += 1;
        continue;
      }
      if (token.startsWith("--request=")) {
        if (!CURL_READ_ONLY_METHOD_RE.test(token.slice("--request=".length))) return false;
        continue;
      }
      if (token.startsWith("-X") && token.length > 2) {
        if (!CURL_READ_ONLY_METHOD_RE.test(token.slice(2))) return false;
        continue;
      }
      if (CURL_VALUE_LONG_FLAGS.has(token) || CURL_VALUE_SHORT_FLAGS.has(token)) {
        if (index + 1 >= tokens.length) return false;
        index += 1;
        continue;
      }
      if (token.startsWith("--")) {
        const eqIndex = token.indexOf("=");
        if (eqIndex > 0) {
          if (!CURL_VALUE_LONG_FLAGS.has(token.slice(0, eqIndex))) return false;
          continue;
        }
        if (!CURL_BOOLEAN_LONG_FLAGS.has(token)) return false;
        continue;
      }
      if (/^-m\d+(?:\.\d+)?$/.test(token)) continue;
      if (CURL_BOOLEAN_SHORT_FLAG_RE.test(token)) continue;
      return false;
    }
    if (token.startsWith("@")) return false;
    if (/^https?:\/\/\S+/i.test(token)) hasHttpUrl = true;
  }
  return hasHttpUrl;
}
