export const SHELL_EXECUTION_TOOLS = new Set(["run_command", "run_isolated_test", "execute_command"]);

/** Shared by command fields that pass through the native Shell parser. */
export const RESTRICTED_SHELL_SYNTAX =
  "用单行命令和字面参数。模式中的 * ? [ 必须加引号。不要使用 cd、for/if、[ ]、$变量、$?、$()、heredoc、嵌套 Shell 或后台 &。";

export const FINITE_CHECK_GUIDANCE =
  "直接运行构建、测试、lint、类型检查或失败时非零退出的断言，勿接管道。安装依赖、启动服务、生成产物和查看输出另作步骤。";

/** Collapse separator whitespace only in plain commands. Do not rewrite
 * spaces inside quoted paths, shell expressions, or inline programs. */
export function shellCommandIdentity(value: string) {
  const command = value.trim();
  return /^[\p{L}\p{M}\p{N}_./:@+= \t-]+$/u.test(command) ? command.replace(/[ \t]+/g, " ") : command;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeRelativeCwd(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+/g, "/").trim();
}

export function getShellToolCwd(args: Record<string, unknown>): string {
  const raw = asNonEmptyString(args.cwd) ?? asNonEmptyString(args.workdir) ?? asNonEmptyString(args.Cwd);
  return raw ? normalizeRelativeCwd(raw) : ".";
}

export function validateShellToolCwd(cwd: string | null): string | null {
  if (!cwd) return null;

  if (cwd.startsWith("/") || /^[A-Za-z]:\//.test(cwd)) {
    return "Shell tool `cwd` must be workspace-relative. Use `.` for the workspace root or a relative subdirectory.";
  }

  const parts = cwd.split("/").filter(Boolean);
  if (parts.some((part) => part === "..")) {
    return "Shell tool `cwd` must stay inside the workspace and cannot contain `..` segments.";
  }

  return null;
}

export const FINITE_SHELL_ONLY = "Tool 'run_command' is for finite commands. This looks like a persistent server or watcher. If a one-shot check meets the goal, use the project's non-watch test or build. Otherwise use an available authorized service tool or report the missing capability.";

export function validateShellToolContract(name: string, args: Record<string, unknown>): string | null {
  if (!SHELL_EXECUTION_TOOLS.has(name)) return null;

  if (!asNonEmptyString(args.description)) {
    return `Tool '${name}' is missing required execution metadata: description. Add a short purpose summary for approval, logs, and recovery diagnostics.`;
  }

  const cwdError = validateShellToolCwd(getShellToolCwd(args));
  if (cwdError) {
    const toolSpecificHint = name === "execute_command"
      ? " If this is a finite one-shot command, prefer `run_command`; otherwise add `cwd` (use `.` for the workspace root)."
      : " Add `cwd` (use `.` for the workspace root).";
    return `Tool '${name}' is missing required execution metadata: cwd. ${cwdError}${toolSpecificHint}`;
  }

  if (name === "run_command" && looksLongRunningShellCommand(args.command)) {
    return FINITE_SHELL_ONLY;
  }

  return null;
}

const DANGEROUS_SHELL_PATTERNS = [
  // Direct removal and moving a file both remove the source path. Neither
  // should inherit the generic shell auto-review scope.
  /\b(?:rm|mv)(?:\s|$)/i,
  // Commands commonly used for inspection can mutate when particular
  // arguments are present.  Classify the call from the full command, not
  // only from its executable prefix.
  /\bfind\b[^\n;&|]*\s-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)(?=\s|$)/i,
  /\bgit\s+diff\b[^\n;&|]*\s--(?:output(?:=|\s)|ext-diff(?=\s|$))/i,
  /\bsort\b[^\n;&|]*\s(?:-o(?=\s|=|\S)|--output(?=\s|=|$))/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[^\n;&|]*[df][^\n;&|]*[df]?\b/i,
  /\bgit\s+checkout\s+(?:--|\.)\b/i,
  /\bgit\s+restore\b.*(?:\s--staged\b|\s\.\s*$|\s\*\s*$)/i,
  /\bdd\s+if=/i,
  /\bmkfs(?:\.[a-z0-9]+)?\b/i,
  /\bchmod\s+-R\s+777\b/i,
  />\s*\/dev\/(?:sd|disk|nvme|rdisk)/i,
  /:\s*\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/,
];

export function looksDangerousShellCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  const normalized = command.trim();
  if (!normalized) return false;
  return DANGEROUS_SHELL_PATTERNS.some((pattern) => pattern.test(normalized));
}

const LONG_RUNNING_SHELL_PATTERNS = [
  /\b(?:npm|pnpm|yarn|bun)\s+run\s+tauri\s+dev\b/i,
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?dev\b/i,
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:start|serve|watch|preview|storybook)\b/i,
  /\b(?:cargo\s+)?tauri\s+dev\b/i,
  /\bvite(?:\s+(?:dev|serve|preview)\b|\s+--|$)/i,
  /\bnext\s+(?:dev|start)\b/i,
  /\b(?:nuxt|nuxi)\s+(?:dev|start|preview)\b/i,
  /\bastro\s+(?:dev|preview)\b/i,
  /\bwebpack-dev-server\b/i,
  /\bstorybook(?:\s+dev\b|\s+--|$)/i,
];

export function looksLongRunningShellCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  const normalized = command.trim();
  if (!normalized) return false;
  return LONG_RUNNING_SHELL_PATTERNS.some((pattern) => pattern.test(normalized));
}
