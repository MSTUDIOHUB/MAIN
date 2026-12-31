import { normalizeValidationWorkspaceCwd } from "../validationContract";
import { isAbsoluteWorkspacePath } from "../workspacePaths";

export interface DiagnosticSourceHint {
  readonly target: string;
  readonly line: number;
  readonly startLine: number;
  readonly endLine: number;
}

export interface ValidationDiagnosticEntry {
  readonly target: string;
  readonly line: number;
  readonly code?: string;
  readonly summary: string;
  readonly signature: string;
}

export interface ValidationDiagnosticDelta {
  readonly hasPrevious: boolean;
  readonly previousSequence: number | null;
  readonly currentSequence: number | null;
  readonly previousCount: number;
  readonly currentCount: number;
  readonly fixedCount: number;
  readonly newCount: number;
  readonly persistedCount: number;
  readonly remainingCount: number;
}

export interface ValidationDiagnosticDeltaMeta {
  readonly hasPrevious?: boolean;
  readonly previousSequence?: number | null;
  readonly currentSequence?: number | null;
}

interface ParsedDiagnosticLocation {
  readonly target: string;
  readonly key: string;
  readonly line: number;
  readonly tail: string;
  readonly isFrame: boolean;
  readonly isArrow: boolean;
  readonly stackFunction?: string;
}

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const SEVERITY_WORDS = new Set(["error", "warn", "warning", "info", "note", "fatal", "fatal error"]);

/** Package runners can identify a nested working directory in the script
 * header or multiplex output with a per-line package prefix. These hints
 * never change the actual invocation, validation scope or read authority. */
function* diagnosticLines(message: string, workspace: string | undefined, cwd: string, stripAnsi = false) {
  const base = normalizeValidationWorkspaceCwd(cwd, workspace);
  let directory = base;
  let nested = false;
  for (const rawInput of message.split(/\r?\n/)) {
    const raw = stripAnsi ? rawInput.replace(ANSI_ESCAPE_RE, "") : rawInput;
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

function parseDiagnosticLocation(
  rawLine: string,
  directory: string | null,
  nested: boolean,
  workspace: string | undefined,
): ParsedDiagnosticLocation | null {
  const isArrow = /^-->\s*/.test(rawLine);
  const stackFunction = /^at\s+([^\s(]+)\s+\(/i.exec(rawLine)?.[1];
  const text = rawLine.replace(/^(?:\[ERROR\]\s*|(?:file|path):\s*|-->\s*|at\s+(?:.*?\s+\()?)/i, "");
  const frame = text.match(/^File\s+["'](.+?)["'],\s+line\s+(\d+)\b/);
  // Roslyn / MSBuild / tsc, Maven, then path:line[:column] formats
  // (including rustc, Go, javac, Clang/GCC and JS stack traces).
  const match = frame ?? text.match(/^(.+?)\((\d+)(?:,\s*\d+){0,3}\)(?:\s*:|\s|$)/)
    ?? text.match(/^(.+?):\[(\d+),\s*\d+\]/)
    ?? text.match(/^(.+?):(\d+)(?::\d+)?(?:[:)\s]|$)/);
  if (!match) return null;
  const path = match[1].trim().replace(/\\/g, "/");
  const line = Number(match[2]);
  if (!path || path.length > 500 || !Number.isSafeInteger(line) || line <= 0 || line > 2_147_483_647 ||
      !/\.[\w+-]+$/u.test(path) || /[<>|*?:"\u0000-\u001f]/.test(path.replace(/^[a-z]:\//i, "/")) ||
      /(?:^|\/)(?:node_modules|\.venv|site-packages|\.git)(?:\/|$)/.test(path)) return null;
  // The tool speaks workspace-relative paths. Some historical events have
  // no workspace key, so retain their absolute display paths as-is.
  const absolute = isAbsoluteWorkspacePath(path);
  if (!absolute && !directory) return null;
  let qualified = absolute || directory === "." ? path : directory + "/" + path;
  // Sibling packages are commonly reported relative to the package root.
  // Resolve leading parents only inside a known workspace. Never relax the
  // canonical command/path validator for raw user or provider arguments.
  if (nested && directory && directory !== "." && path.startsWith("../")) {
    const parts = directory.split("/");
    const relative = path.split("/");
    while (parts.length && relative[0] === "..") { parts.pop(); relative.shift(); }
    if (!relative[0] || relative[0] === "..") return null;
    qualified = [...parts, ...relative].join("/");
  }
  const key = absolute && !workspace ? path : normalizeValidationWorkspaceCwd(qualified, workspace);
  if (!key || key === ".") return null;
  // Preserve the compiler's filename casing when the normalized Windows
  // identity is lowercase.
  const target = key.startsWith("/") ? key : qualified.split("/").filter(part => part && part !== ".")
    .slice(-key.split("/").length).join("/");
  return {
    target,
    key,
    line,
    tail: text.slice(match[0].length),
    isFrame: Boolean(frame),
    isArrow,
    ...(stackFunction ? { stackFunction } : {}),
  };
}

export function diagnosticSourceHints(message: string, workspace: string | undefined, cwd: string) {
  const hints: DiagnosticSourceHint[] = [];
  const seen = new Set<string>();
  for (const { line: rawLine, directory, nested } of diagnosticLines(message, workspace, cwd)) {
    const parsed = parseDiagnosticLocation(rawLine, directory, nested, workspace);
    if (!parsed || seen.has(parsed.key + ":" + parsed.line)) continue;
    seen.add(parsed.key + ":" + parsed.line);
    const hint = {
      target: parsed.target,
      line: parsed.line,
      startLine: Math.max(1, parsed.line - 24),
      endLine: parsed.line + 24,
    };
    // The innermost workspace frame is last in a Python traceback.
    if (parsed.isFrame) hints.unshift(hint);
    else hints.push(hint);
  }
  return hints.slice(0, 12);
}

function normalizeDiagnosticSignatureText(text: string): string {
  return text
    .replace(
      /\b(?:declared\s+at|defined\s+at|previously\s+at|previous\s+definition\s+(?:was\s+)?at|at|on|from)\s+line\s+\d+(?:\s*,\s*(?:col(?:umn)?\s+)?\d+)?\b/gi,
      "at line #",
    )
    .replace(/\s+/g, " ")
    .trim();
}

function parseDiagnosticDetail(
  tail: string,
  fallbackHeader?: string,
  stackFunction?: string,
): { readonly code?: string; readonly summary: string; readonly signature: string } {
  const cleanedTail = tail.replace(ANSI_ESCAPE_RE, "").replace(/\s+/g, " ").trim()
    .replace(/^[\s:,\-–—]+/, "").trim();
  const source = cleanedTail || fallbackHeader || (stackFunction ? `at ${stackFunction}` : "");
  if (!source) return { summary: "", signature: "" };

  let severity = "";
  let code: string | undefined;
  let body = source;

  const bracketPrefix = /^(?:(error|warning|fatal(?:\s+error)?|note|info)\s*)?\[([A-Za-z][A-Za-z0-9_.:-]{1,40})\](?:\s*:\s*|\s+|$)(.*)$/i.exec(source);
  if (bracketPrefix && !SEVERITY_WORDS.has(bracketPrefix[2].toLowerCase())) {
    severity = bracketPrefix[1] ?? "";
    code = bracketPrefix[2];
    body = bracketPrefix[3].trim();
  } else {
    const prefixCode = /^(?:([eE]rror|[wW]arning|[fF]atal(?:\s+[eE]rror)?|[nN]ote|[iI]nfo|ERROR|WARNING|FATAL(?:\s+ERROR)?|NOTE|INFO)\s+)?([A-Z]{1,6}\d{3,6})\b(?:\s*:\s*|\s+|$)(.*)$/.exec(source);
    if (prefixCode) {
      severity = prefixCode[1] ?? "";
      code = prefixCode[2];
      body = prefixCode[3].trim();
    } else {
      const plain = /^(error|warning|fatal(?:\s+error)?|note|info)\s*:\s*(.*)$/i.exec(source);
      if (plain) {
        severity = plain[1];
        body = plain[2].trim();
      }
      const trailingBracket = /^(.*?)(?:\s{2,}\[([a-z][a-z0-9_/-]{1,40})\]|\s+\[(-W[A-Za-z0-9_+-]+|[a-z0-9]+[-_/][a-z0-9_/-]{1,40})\])\s*$/.exec(body);
      const trailingCode = trailingBracket?.[2] ?? trailingBracket?.[3];
      if (trailingBracket && trailingCode && !SEVERITY_WORDS.has(trailingCode.toLowerCase())) {
        code = trailingCode;
        body = trailingBracket[1].trim();
      }
    }
  }

  const summary = body || (code ? (severity ? `${severity} ${code}` : code) : source);
  const normalizedBody = normalizeDiagnosticSignatureText(body);
  const signature = code
    ? `${code}|${normalizedBody}`
    : `${severity ? severity.toLowerCase() + "|" : ""}${normalizedBody || normalizeDiagnosticSignatureText(summary)}`;
  return { ...(code ? { code } : {}), summary, signature };
}

export function extractValidationDiagnostics(
  message: string,
  workspace: string | undefined,
  cwd: string,
  maxEntries = 250,
): ValidationDiagnosticEntry[] {
  const limit = Number.isFinite(maxEntries) ? Math.max(0, Math.floor(maxEntries)) : 250;
  if (!message || limit === 0) return [];
  const entries: ValidationDiagnosticEntry[] = [];
  let pendingHeader: string | undefined;
  for (const { line: rawLine, directory, nested } of diagnosticLines(message, workspace, cwd, true)) {
    const parsed = parseDiagnosticLocation(rawLine, directory, nested, workspace);
    if (!parsed) {
      const header = /^(?:error|warning|fatal(?:\s+error)?)(?:\[[A-Za-z0-9_.:-]+\])?\s*:\s*.+$/i.exec(rawLine);
      pendingHeader = header ? rawLine : undefined;
      continue;
    }
    const detail = parseDiagnosticDetail(
      parsed.tail,
      parsed.isArrow ? pendingHeader : undefined,
      parsed.stackFunction,
    );
    pendingHeader = undefined;
    entries.push({
      target: parsed.target,
      line: parsed.line,
      ...(detail.code ? { code: detail.code } : {}),
      summary: detail.summary,
      signature: detail.signature,
    });
    if (entries.length >= limit) break;
  }
  return entries;
}

function enqueueMatch(buckets: Map<string, number[]>, key: string, index: number) {
  const list = buckets.get(key);
  if (list) list.push(index);
  else buckets.set(key, [index]);
}

function consumeMatch(buckets: Map<string, number[]>, cursors: Map<string, number>, key: string): number | undefined {
  const list = buckets.get(key);
  if (!list) return undefined;
  const pos = cursors.get(key) ?? 0;
  if (pos >= list.length) return undefined;
  cursors.set(key, pos + 1);
  return list[pos];
}

export function computeValidationDiagnosticDelta(
  previous: readonly ValidationDiagnosticEntry[],
  current: readonly ValidationDiagnosticEntry[],
  meta: ValidationDiagnosticDeltaMeta = {},
): ValidationDiagnosticDelta {
  const hasPrevious = meta.hasPrevious ?? (meta.previousSequence != null || previous.length > 0);
  const currentSequence = meta.currentSequence ?? null;
  if (!hasPrevious) {
    const currentCount = current.length;
    return {
      hasPrevious: false,
      previousSequence: null,
      currentSequence,
      previousCount: 0,
      currentCount,
      fixedCount: 0,
      newCount: currentCount,
      persistedCount: 0,
      remainingCount: currentCount,
    };
  }

  const previousCount = previous.length;
  const currentCount = current.length;
  const prevMatched = new Array<boolean>(previousCount).fill(false);
  const currMatched = new Array<boolean>(currentCount).fill(false);
  let persistedCount = 0;

  // Pass 1: exact match on (target, line, signature).
  const exactBuckets = new Map<string, number[]>();
  const exactCursors = new Map<string, number>();
  for (let i = 0; i < previousCount; i += 1) {
    const entry = previous[i]!;
    enqueueMatch(exactBuckets, JSON.stringify([entry.target, entry.line, entry.signature]), i);
  }
  for (let j = 0; j < currentCount; j += 1) {
    const entry = current[j]!;
    const matchIndex = consumeMatch(
      exactBuckets,
      exactCursors,
      JSON.stringify([entry.target, entry.line, entry.signature]),
    );
    if (matchIndex !== undefined) {
      prevMatched[matchIndex] = true;
      currMatched[j] = true;
      persistedCount += 1;
    }
  }

  // Pass 2: line-shifted match on (target, signature).
  const shiftBuckets = new Map<string, number[]>();
  const shiftCursors = new Map<string, number>();
  for (let i = 0; i < previousCount; i += 1) {
    if (prevMatched[i]) continue;
    const entry = previous[i]!;
    enqueueMatch(shiftBuckets, JSON.stringify([entry.target, entry.signature]), i);
  }
  for (let j = 0; j < currentCount; j += 1) {
    if (currMatched[j]) continue;
    const entry = current[j]!;
    const matchIndex = consumeMatch(
      shiftBuckets,
      shiftCursors,
      JSON.stringify([entry.target, entry.signature]),
    );
    if (matchIndex !== undefined) {
      prevMatched[matchIndex] = true;
      currMatched[j] = true;
      persistedCount += 1;
    }
  }

  const fixedCount = previousCount - persistedCount;
  const newCount = currentCount - persistedCount;
  return {
    hasPrevious: true,
    previousSequence: meta.previousSequence ?? null,
    currentSequence,
    previousCount,
    currentCount,
    fixedCount,
    newCount,
    persistedCount,
    remainingCount: currentCount,
  };
}
