import { normalizeValidationWorkspaceCwd } from "../validationContract";
import { isAbsoluteWorkspacePath } from "../workspacePaths";

export interface DiagnosticSourceHint {
  readonly target: string;
  readonly line: number;
  readonly startLine: number;
  readonly endLine: number;
}

/** Package runners can identify a nested working directory in the script
 * header or multiplex output with a per-line package prefix. These hints
 * never change the actual invocation, validation scope or read authority. */
function* diagnosticLines(message: string, workspace: string | undefined, cwd: string) {
  const base = normalizeValidationWorkspaceCwd(cwd, workspace);
  let directory = base;
  let nested = false;
  for (const raw of message.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^>\s+\S+@\S+\s+\S+\s+((?:[A-Za-z]:)?[\\/].+)$/.exec(line);
    if (header) {
      directory = base && normalizeValidationWorkspaceCwd(header[1], workspace);
      nested = true;
      continue;
    }
    const group = /^((?:[\w@.+-]+[\\/])+[\w@.+-]+)\s+[\w.:-]+:\s+(.+)$/.exec(line);
    if (group) {
      const root = base && normalizeValidationWorkspaceCwd(base + "/" + group[1], workspace);
      if (root) yield { line: group[2], directory: root, nested: true };
    } else {
      yield { line, directory, nested };
    }
  }
}

export function diagnosticSourceHints(message: string, workspace: string | undefined, cwd: string) {
  const hints: DiagnosticSourceHint[] = [];
  const seen = new Set<string>();
  for (const {line: rawLine, directory, nested} of diagnosticLines(message, workspace, cwd)) {
    const text = rawLine.replace(/^(?:\[ERROR\]\s*|(?:file|path):\s*|-->\s*|at\s+(?:.*?\s+\()?)/i, "");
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
    let qualified = absolute || directory === "." ? path : directory + "/" + path;
    // Sibling packages are commonly reported relative to the package root.
    // Resolve leading parents only inside a known workspace. Never relax the
    // canonical command/path validator for raw user or provider arguments.
    if (nested && directory && directory !== "." && path.startsWith("../")) {
      const parts = directory.split("/");
      const relative = path.split("/");
      while (parts.length && relative[0] === "..") { parts.pop(); relative.shift(); }
      if (!relative[0] || relative[0] === "..") continue;
      qualified = [...parts, ...relative].join("/");
    }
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
