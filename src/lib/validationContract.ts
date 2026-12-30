import { getShellToolCwd, looksLongRunningShellCommand } from "./toolExecutionContract";
import { isAbsoluteWorkspacePath } from "./workspacePaths";
import { unityCommandArguments, unityValidationInvocation } from "./unityValidation";

export const MAX_COMMAND_SCREENSHOT_CANDIDATES = 6;

/** Give a reviewed command and its execution receipt the same workspace-local
 * directory identity. The executor still resolves the real path and symlinks. */
export function normalizeValidationWorkspaceCwd(value: unknown, workspace?: string): string | null {
  const path = typeof value === "string" ? value.trim().replace(/\\/g, "/") : "";
  const workspacePath = String(workspace || "").trim().replace(/\\/g, "/");
  const root = workspacePath.replace(/\/+$/, "");
  const windows = /^(?:[a-z]:\/|\/\/)/i.test(workspacePath);
  const pathKey = windows ? path.toLowerCase() : path;
  const rootKey = windows ? root.toLowerCase() : root;
  let relative = path;
  if (isAbsoluteWorkspacePath(path)) {
    if (!isAbsoluteWorkspacePath(workspace || "")) return null;
    if (pathKey === rootKey) return ".";
    if (!pathKey.startsWith(`${rootKey}/`)) return null;
    relative = path.slice(root.length + 1);
  }
  const parts = relative.split("/").filter(part => part !== "" && part !== ".");
  if (parts.includes("..") || /[\u0000-\u001f]/.test(relative) || /^[a-z]:/i.test(relative)) return null;
  return (windows ? parts.join("/").toLowerCase() : parts.join("/")) || ".";
}

/** Identity of a recorded path only. Permission and workspace-only contracts
 * are checked separately, before a command can run. */
export function normalizeValidationReceiptPath(value: string, workspace?: string): string | null {
  const relative = normalizeValidationWorkspaceCwd(value, workspace);
  if (relative !== null) return relative;
  const path = value.trim().replace(/\\/g, "/");
  const prefix = path.match(/^(?:[A-Za-z]:\/|\/\/|\/)/)?.[0];
  if (!prefix || /[\u0000-\u001f]/.test(path)) return null;
  const parts = path.slice(prefix.length).split("/").filter(part => part && part !== ".");
  return parts.includes("..") ? null : prefix + parts.join("/");
}

/**
 * Provider-neutral validation primitives.  These records describe runtime
 * work; they are not a second evidence ledger and never own task completion.
 */
export type ValidationAcceptance = "required" | "advisory";

export type FiniteValidationCommandCapability =
  | "test"
  | "build"
  | "lint"
  | "typecheck"
  | "check"
  | "inline_assertion";

export type ValidationPrimitiveClass =
  | "finite_command"
  | "service_observation"
  | "interaction"
  | "assertion";

export type ValidationShellConnector = "start" | "and" | "or" | "sequence";

export interface ValidationCommandSegment {
  command: string;
  connector: ValidationShellConnector;
  role: "prelude" | "validator" | "optional" | "service" | "unknown";
  capability?: FiniteValidationCommandCapability;
}

interface ValidationSpecBase {
  id?: string;
  acceptance: ValidationAcceptance;
  description?: string;
}

export interface FiniteCommandValidationSpec extends ValidationSpecBase {
  kind: "finite_command";
  acceptance: "required";
  command: string;
  cwd?: string;
  timeoutMs?: number;
  capability: FiniteValidationCommandCapability;
  segments: ValidationCommandSegment[];
}

export interface ServiceReadinessSpec {
  kind: "process_status" | "output_pattern" | "port" | "custom";
  expected: string | number | boolean;
  target?: string;
}

export interface ServiceObservationValidationSpec extends ValidationSpecBase {
  kind: "service_observation";
  /** A service observation can be a prerequisite, but never closes acceptance. */
  acceptance: "advisory";
  launchCommand: string;
  cwd?: string;
  ownerKey: string;
  readiness: ServiceReadinessSpec;
  segments: ValidationCommandSegment[];
}

export interface ValidationInteractionActionSpec {
  id?: string;
  kind: string;
  target: string;
}

export interface ValidationInteractionAssertionSpec {
  kind: string;
  target: string;
  afterActionId?: string;
  expected?: string | number | boolean | null;
}

interface InteractionValidationSpecBase extends ValidationSpecBase {
  actions: ValidationInteractionActionSpec[];
  assertions: ValidationInteractionAssertionSpec[];
  /** Actions must cause at least one post-action assertion when true. */
  requireCausalAssertion?: boolean;
}

export interface BrowserInteractionValidationSpec extends InteractionValidationSpecBase {
  kind: "browser_interaction";
}

export interface DesktopInteractionValidationSpec extends InteractionValidationSpecBase {
  kind: "desktop_interaction";
}

export type AssertionMatcher =
  | "equals"
  | "not_equals"
  | "contains"
  | "matches"
  | "exists"
  | "not_exists"
  | "runtime_result";

/** Declared observation source for a non-blocking standalone assertion. */
export type AssertionResultProducer =
  | "runtime_evidence_ledger"
  | "workspace_file_state"
  | "artifact_store";

export interface AssertionValidationSpec extends ValidationSpecBase {
  kind: "assertion";
  /** Standalone assertions have no trusted runtime producer and cannot close acceptance. */
  acceptance: "advisory";
  target: string;
  matcher: AssertionMatcher;
  producer?: AssertionResultProducer;
  expected?: string | number | boolean | null;
}

export interface AdvisoryValidationSpec extends ValidationSpecBase {
  kind: "advisory";
  acceptance: "advisory";
  note: string;
  owner?: "user" | "external" | "runtime";
}

export type ValidationPrimitiveSpec =
  | FiniteCommandValidationSpec
  | ServiceObservationValidationSpec
  | BrowserInteractionValidationSpec
  | DesktopInteractionValidationSpec
  | AssertionValidationSpec
  | AdvisoryValidationSpec;

export interface ValidationInteractionActionResult {
  id?: string;
  kind: string;
  target: string;
  succeeded: boolean;
}

export interface ValidationInteractionAssertionResult {
  kind: string;
  target: string;
  passed: boolean;
  afterActionId?: string;
  beforePassed?: boolean;
  changedAfterAction?: boolean;
  causallyLinked?: boolean;
  actual?: unknown;
}

export type ValidationEvidence =
  | {
      kind: "finite_command_result";
      evidenceId?: string;
      command: string;
      cwd?: string;
      completed: boolean;
      exitCode?: number | null;
      timedOut?: boolean;
    }
  | {
      kind: "service_observation_result";
      evidenceId?: string;
      ownerKey: string;
      status: "pending" | "unknown" | "running" | "ready" | "failed" | "stopped";
    }
  | {
      kind: "browser_interaction_result" | "desktop_interaction_result";
      evidenceId?: string;
      actions: ValidationInteractionActionResult[];
      assertions: ValidationInteractionAssertionResult[];
      pageErrors?: string[];
      consoleErrors?: string[];
    }
  | {
      kind: "assertion_result";
      evidenceId?: string;
      target: string;
      producer?: AssertionResultProducer;
      passed: boolean;
      actual?: unknown;
    };

export type ValidationEvaluationStatus =
  | "pending"
  | "satisfied"
  | "failed"
  | "observed"
  | "advisory"
  | "invalid";

export interface ValidationEvaluation {
  status: ValidationEvaluationStatus;
  acceptanceSatisfied: boolean;
  canSatisfyAcceptance: boolean;
  reason: string;
  evidenceIds: string[];
}

export type ValidationCommandRejectionReason =
  | "empty_command"
  | "unsafe_shell_syntax"
  | "background_process"
  | "pipeline_exit_status_ambiguous"
  | "non_fail_fast_connector"
  | "mixed_service_and_acceptance"
  | "unbounded_command_segment"
  | "inline_assertion_missing_failure_semantics"
  | "inline_check_unscoped"
  | "no_validation_segment";

export interface CommandValidationScope {
  readonly targets: readonly string[];
  readonly reason?: "optional_script" | "unverified_script" | "scope_changed" | "unrelated_targets";
  readonly manifestVersion?: string;
}

export interface ValidationCommandAnalysis {
  command: string;
  segments: ValidationCommandSegment[];
  spec: FiniteCommandValidationSpec | ServiceObservationValidationSpec | null;
  rejectionReason: ValidationCommandRejectionReason | null;
}

interface SplitShellSegment {
  command: string;
  connector: ValidationShellConnector;
}

interface SplitShellResult {
  segments: SplitShellSegment[];
  rejectionReason: ValidationCommandRejectionReason | null;
}

export function splitShellSegments(value: string, mode: "validation" | "inspection" = "validation"): SplitShellResult {
  const segments: SplitShellSegment[] = [];
  let current = "";
  let quote = "";
  let escaped = false;
  let nextConnector: ValidationShellConnector = "start";

  const push = (connector: ValidationShellConnector) => {
    const command = current.trim();
    current = "";
    if (!command) {
      if (connector !== "sequence") nextConnector = connector;
      return;
    }
    segments.push({ command, connector: nextConnector });
    nextConnector = connector;
  };

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] || "";
    const next = value[index + 1] || "";
    const previous = value[index - 1] || "";
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (quote) {
      current += char;
      if (char === "\\" && quote !== "'") escaped = true;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "\\") {
      current += char;
      escaped = true;
      continue;
    }
    // Subshells and process substitution can hide an unbounded child process.
    if (char === "`" || (char === "$" && next === "(") || (/[<>]/.test(char) && next === "(")) {
      return { segments, rejectionReason: "unsafe_shell_syntax" };
    }
    if (char === "&") {
      // File-descriptor redirection (`2>&1`, `>&2`, `&>file`) is not a
      // background-process operator. Preserve it in the command so a later
      // pipeline, if present, is rejected for its real exit-status ambiguity.
      if (previous === ">" || previous === "<" || next === ">") {
        current += char;
        continue;
      }
      if (next !== "&") {
        return { segments, rejectionReason: "background_process" };
      }
      push("and");
      index += 1;
      continue;
    }
    if (char === "|") {
      if (next !== "|") {
        push("start");
        // Inspection considers every stage. Validation still requires a
        // reliable exit status for the whole command.
        if (mode === "inspection") continue;
        return { segments, rejectionReason: "pipeline_exit_status_ambiguous" };
      }
      push("or");
      index += 1;
      continue;
    }
    if (char === ";" || char === "\n") {
      push("sequence");
      continue;
    }
    current += char;
  }

  if (quote || escaped) {
    return { segments, rejectionReason: "unsafe_shell_syntax" };
  }
  push("start");
  return { segments, rejectionReason: null };
}

function stripShellDecorators(value: string): string {
  let command = String(value || "")
    .replace(/^\(+\s*|\s*\)+$/g, "")
    .trim();
  command = command.replace(/^(?:command\s+|env\s+)+/i, "").trim();
  command = command.replace(/^(?:(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/i, "").trim();
  command = command.replace(/(?:\s+[012]?>&\d+)+$/, "").trim();
  return command;
}

function isPureLiteralStatusOutput(raw: string): boolean {
  const command = stripShellDecorators(raw);
  if (!command || /[\r\n]/.test(command) || !/^(?:echo|printf)(?:\s+[\s\S]*)?$/i.test(command)) {
    return false;
  }
  let quote = "";
  let escaped = false;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] || "";
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (char === "'") quote = "";
      continue;
    }
    if (quote === '"') {
      if (char === "\\") escaped = true;
      else if (char === '"') quote = "";
      else if (char === "$" || char === "`") return false;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (/[><;|&()$]/.test(char) || char === "`") return false;
  }
  return !quote && !escaped;
}

function isShellPrelude(value: string): boolean {
  const command = String(value || "").replace(/^\(+\s*|\s*\)+$/g, "").trim();
  return /^(?:cd|pushd|popd)\b[^;&|]*$/i.test(command) ||
    /^(?:set\s+-[A-Za-z]+|export\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s*)+$/i.test(command);
}

const INLINE_INVOCATION_RE =
  /^(?:(?:node|bun|deno)\b[^\n]{0,400}\s(?:-e|--eval)(?:\s|=)|python3?\b[^\n]{0,300}\s-c(?:\s|$)|(?:ruby\b[^\n]{0,300}\s-e|php\b[^\n]{0,300}\s-r)(?:\s|$)|npx\s+(?:tsx|ts-node)\b[^\n]{0,400}\s(?:-e|--eval)(?:\s|=))/i;

const UNBOUNDED_INLINE_RE =
  /\bsetInterval\s*\(|\bsetTimeout\s*\(|\.listen\s*\(|\bcreateServer\s*\(|\bserve_forever\s*\(|\bwhile\s*\(\s*(?:true|1)\s*\)|\bfor\s*\(\s*;\s*;\s*\)|\bwhile\s+(?:True|1)\s*:|\bloop\s*\{|\bThread\.sleep\s*\(\s*(?:Float::INFINITY|INFINITY)/i;

// Extract only executable Python tokens. A printed example or comment cannot
// supply a failure branch. Leave compound shell invocations to the shell.
function inlinePythonBody(command: string): string | undefined {
  const source = /^python3?\s+-c\s+(?:"((?:\\.|[^"\\])*)"|'([^']*)')\s*$/s.exec(command);
  if (!source) return;
  const body = source[2] ?? source[1]!.replace(/\\"/g, '"');
  return body.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#[^\n]*/g, " ");
}

// Executable JavaScript tokens only. A printed example, comment or string
// cannot supply a failure branch.
function inlineJsBody(command: string): string | undefined {
  const source = /^(?:node|bun)\s+(?:-e|--eval)\s+(?:"((?:\\.|[^"\\])*)"|'([^']*)')\s*$/s.exec(command);
  if (!source) return;
  const body = source[2] ?? source[1]!.replace(/\\"/g, '"');
  return body.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, " ");
}

function conditionalExitCodes(condition: string, first: string, second: string): boolean {
  const test = condition.trim();
  if (!/[a-z_$]/i.test(test) || /^(?:true|false|null|undefined|NaN)$/i.test(test)) return false;
  const codes = [Number(first), Number(second)];
  return codes.includes(0) && codes.some(code => code > 0 && code <= 255);
}

function hasJsConditionalExit(body: string): boolean {
  const exit = /(?:process|Deno)\.exit\s*\(\s*([^;()]+?)\s*\?\s*(\d+)\s*:\s*(\d+)\s*\)/.exec(body);
  if (exit && conditionalExitCodes(exit[1]!, exit[2]!, exit[3]!)) return true;
  const status = /\bprocess\.exitCode\s*=\s*([^;()]+?)\s*\?\s*(\d+)\s*:\s*(\d+)/.exec(body);
  if (status && conditionalExitCodes(status[1]!, status[2]!, status[3]!)) return true;
  return /\bif\b[\s\S]{1,4096}\bprocess\.exitCode\s*=\s*[1-9]\d{0,2}\b/.test(body);
}

function hasConditionalExit(body: string): boolean {
  // Only claim a conditional status. Even a correct exit convention says
  // nothing about which project files or behavior the condition tested.
  const exit = /(?:^|[;\n])\s*sys\.exit\(\s*(\d+)\s+if\s+([^;\n]+?)\s+else\s+(\d+)\s*\)\s*;?\s*$/.exec(body);
  if (!exit || !/\bimport\s+sys\b/.test(body) || !/[a-z_]/i.test(exit[2]!) ||
      /^(?:True|False|None)$/.test(exit[2]!)) return false;
  const codes = [Number(exit[1]), Number(exit[3])];
  return codes.includes(0) && codes.some(code => code > 0 && code <= 255);
}

function inlineHasDecidableFailureSemantics(command: string): boolean {
  if (!INLINE_INVOCATION_RE.test(command) || UNBOUNDED_INLINE_RE.test(command)) return false;
  const jsBody = inlineJsBody(command);
  command = inlinePythonBody(command) ?? jsBody ?? command;
  if (jsBody && hasJsConditionalExit(jsBody)) return true;

  // Language runtimes disagree on assertion syntax, but each accepted form
  // either invokes a real assertion or conditionally produces a non-zero/fail
  // outcome. Logging or merely printing an expected value is never enough.
  if (/(?:^|[^\w.])assert(?:\s+|\s*\(|\.)/i.test(command)) return true;
  if (/(?:^|[^\w.])expect\s*(?:\(|\.)/i.test(command)) return true;
  if (/\bif\b[\s\S]{1,4096}\b(?:throw|raise|abort)\b/i.test(command)) return true;
  if (/\bif\b[\s\S]{1,4096}\b(?:process|Deno)\.exit\s*\(\s*[1-9]\d*\s*\)/i.test(command)) return true;
  if (/\bif\b[\s\S]{1,4096}\bsys\.exit\s*\(\s*[1-9]\d*\s*\)/i.test(command)) return true;
  if (/\bif\b[\s\S]{1,4096}\bexit\s*(?:\(\s*)?[1-9]\d*/i.test(command)) return true;
  return false;
}

function looksLikeServiceSegment(raw: string): boolean {
  const command = stripShellDecorators(raw);
  return looksLongRunningShellCommand(command) ||
    UNBOUNDED_INLINE_RE.test(command) ||
    /(?:^|\s)(?:--watch(?:all)?|--ui|-w)(?:[=\s]|$)/i.test(command) ||
    /\b(?:vitest|jest|mocha|ava)\s+(?:watch|--watch)|\bcypress\s+open\b|\bcargo\s+watch\b/i.test(command) ||
    /\bnode\s+(?:[^\s]+\/)*(?:server|serve|dev-server)\.(?:[cm]?js|ts)\b/i.test(command) ||
    /\b(?:python3?\s+-m\s+http\.server|uvicorn\b|gunicorn\b|flask\s+run\b|manage\.py\s+runserver\b)/i.test(command) ||
    /\b(?:deno\s+(?:run\s+)?[^\n]*\bserve\b|cargo\s+run\b|electron\s+\.)/i.test(command);
}

/** An editor probe is useful during implementation but cannot stand in for a
 * finite test. Suggest the existing recognized runner without broadening admission. */
export function finiteValidationRepairHint(analysis: ValidationCommandAnalysis): string | undefined {
  if (analysis.rejectionReason !== "unbounded_command_segment" || !analysis.segments.some(segment =>
    segment.role === "unknown" && unityCommandArguments(stripShellDecorators(segment.command))?.[0]?.toLowerCase() === "command")) return;
  return "Unity Editor probes do not supply a verdict. Bind PlayMode tests with a pass/fail result to all relevant implementation and scene steps. Use `unity test . --mode PlayMode` with a fresh NUnit report when the project is closed. For a connected Editor, use `unity command test run --project-path . --caller plugin --skill unity-cli --mode playmode --filter <suite> --async-tests --timeout 90 --format json --non-interactive`.";
}

export function unityValidationInvocations(command: string) {
  return analyzeValidationCommand(command).segments.flatMap(segment => {
    const invocation = unityValidationInvocation(stripShellDecorators(segment.command));
    return segment.role === "validator" && invocation ? [invocation] : [];
  });
}

/** Render one local path as data for known checkers. Never turn a file name
 * into an option, a response file, a substitution or an extra command. */
export function validationPathArgument(relative: string): string | null {
  const path = relative.replace(/^\.\//, "");
  if (!path || path.length > 512 || !/^[\p{L}\p{M}\p{N}_.+ /-]+$/u.test(path) ||
      path.split("/").some(part => !part || part.trim() !== part || part === "." || part === "..")) return null;
  const value = "./" + path;
  return value.includes(" ") ? '"' + value + '"' : value;
}

/** A file checker covers only its explicit inputs. Project builds and
 * test suites are evaluated under their regular validation authority. */
export function checkedSourceFiles(command: string, cwd: string, workspace: string): string[] | undefined {
  const { segments } = analyzeValidationCommand(command);
  // A named file in an external working directory stays scoped to that file.
  // Losing the directory here would turn its check into project-wide evidence.
  const checkedPath = (path: string) => normalizeValidationReceiptPath(path, workspace);
  let base = checkedPath(cwd);
  const paths: string[] = [];
  for (const segment of segments) {
    const text = stripShellDecorators(segment.command);
    const directory = /^cd\s+(.+)$/.exec(text)?.[1];
    const localPath = (value: string) => {
      const path = value.replace(/^(["'])(.+)\1$/, "$2");
      if (isAbsoluteWorkspacePath(path)) return checkedPath(path);
      return base && checkedPath(base === "." ? path : base.replace(/\/$/, "") + "/" + path);
    };
    if (directory) { base = localPath(directory); continue; }
    if (segment.role === "prelude" || segment.role === "optional") continue;
    const python = /^python3?\s+-m\s+py_compile\s+(.+)$/.exec(text)?.[1];
    const single = fileCheckCapability(text) && !text.startsWith("tsc --noEmit --project ") &&
      !text.startsWith("dart analyze") && text !== "tsc --noEmit"
      ? text.replace(/^\S+\s+\S+\s+/, "") : undefined;
    if (!single && !python) return;
    for (const arg of single ? [single] : python!.match(/"[^"]+"|'[^']+'|\S+/g) ?? []) {
      const path = localPath(arg);
      if (path) paths.push(path);
    }
  }
  // Unresolvable explicit paths must not widen a file check to project scope.
  return segments.some(segment => segment.role === "validator") ? paths : undefined;
}

function fileCheckCapability(command: string): FiniteValidationCommandCapability | null {
  if (command === "tsc --noEmit" || command === "dart analyze" || command === "dart analyze .") return "typecheck";
  const match = /^(node (?:--check|-c)|(?:cc|gcc|clang|c\+\+|g\+\+|clang\+\+) -fsyntax-only|swiftc -typecheck|php -l|ruby -c|(?:bash|sh|zsh) -n|tsc --noEmit(?: --project)?|dart analyze) (.+)$/.exec(command);
  if (!match) return null;
  const [, checker, argument] = match;
  const quote = argument!.match(/^(["'])(.+)\1$/);
  const file = quote?.[2] ?? argument!;
  if ((!quote && file.includes(" ")) || file.startsWith("-") || !validationPathArgument(file)) return null;
  if (checker!.endsWith("-fsyntax-only")) return /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|m|mm)$/i.test(file) ? "check" : null;
  if (checker!.startsWith("tsc ")) return (checker!.endsWith("--project") ? /\.json$/i : /\.[cm]?tsx?$/i).test(file) ? "typecheck" : null;
  return checker === "swiftc -typecheck" || checker === "dart analyze" ? "typecheck" : "check";
}

/** A wrapper may delegate to a script whose name has no validator meaning. */
export function optionalPackageScript(value: string): boolean {
  const raw = value.trim();
  return /^(?:npm|pnpm|yarn|bun)(?:\s+[\w.:/@-]+)+$/.test(raw) && /\s--if-present(?:\s|$)/.test(raw);
}

/** Only a separate, mandatory segment in a fail-fast chain can supply a verdict. */
function optionalPackageCheck(value: string): boolean {
  if (!optionalPackageScript(value)) return false;
  const required = value.trim().replace(/\s--if-present(?=\s|$)/g, "");
  return !looksLikeServiceSegment(required) && !!classifyFiniteSegment(required).capability;
}

function classifyFiniteSegment(
  raw: string,
): { capability: FiniteValidationCommandCapability | null; inlineMissingAssertion: boolean } {
  const command = stripShellDecorators(raw);
  if (!command || looksLikeServiceSegment(command)) {
    return { capability: null, inlineMissingAssertion: false };
  }
  const unity = unityValidationInvocation(command);
  if (unity) return { capability: unity.kind === "recompile" ? "typecheck" : "test", inlineMissingAssertion: false };
  const fileCheck = fileCheckCapability(command);
  if (fileCheck) return { capability: fileCheck, inlineMissingAssertion: false };

  // Classify the selected script without rewriting the command used for
  // receipt matching. Restrict filters to literal package names and paths.
  const packageCommand = command.replace(
    /^pnpm(?:\s+(?:-r|--recursive|--fail-if-no-match|(?:--filter(?:=|\s+)|-F\s+)(?:@[\w.-]+\/|\.\/)?[\w][\w.\/-]*))+(?=\s)/,
    "pnpm",
  );
  const packageScript = /(?:^|\s)--if-present(?:\s|$)/.test(packageCommand) ? "" : packageCommand.match(
    /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?((?:test|build|lint|typecheck|type-check|check)(?::[A-Za-z0-9_.-]+)?)(?=\s|$)/i,
  )?.[1]?.toLowerCase() || "";
  if (packageScript.startsWith("test")) return { capability: "test", inlineMissingAssertion: false };
  if (packageScript.startsWith("build")) return { capability: "build", inlineMissingAssertion: false };
  if (packageScript.startsWith("lint")) return { capability: "lint", inlineMissingAssertion: false };
  if (packageScript.startsWith("typecheck") || packageScript.startsWith("type-check")) {
    return { capability: "typecheck", inlineMissingAssertion: false };
  }
  if (packageScript.startsWith("check")) return { capability: "check", inlineMissingAssertion: false };

  if (/^(?:node\s+--test|npx\s+playwright\s+test|npx\s+cypress\s+run|npx\s+vitest(?:\s+run|[^\n;&|]*\s--run(?:\s|$))|npx\s+jest\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest)\b|cargo\s+test\b|go\s+test\b|swift\s+test\b|dotnet\s+test\b|(?:\.\/)?mvnw?\s+(?:test|verify)\b|(?:\.\/)?gradlew?\s+(?:test|check)\b|xcodebuild\b[^\n;&|]*\btest\b|bundle\s+exec\s+rspec\b|rspec\b|phpunit\b|composer\s+(?:run-script\s+)?test\b|make\s+(?:test|check)\b|ctest\b)/i.test(command)) {
    return { capability: "test", inlineMissingAssertion: false };
  }
  if (/^(?:cargo\s+build\b|go\s+build\b|swift\s+build\b|dotnet\s+build\b|(?:\.\/)?mvnw?\s+(?:package|compile)\b|(?:\.\/)?gradlew?\s+build\b|xcodebuild\b[^\n;&|]*\bbuild\b|cmake\s+--build\b|make\s+build\b|(?:(?:npx|bunx|pnpm\s+(?:dlx|exec)|yarn\s+dlx)\s+)?vite\s+build\b|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?tauri\s+build\b|(?:cargo\s+)?tauri\s+build\b)/i.test(command)) {
    return { capability: "build", inlineMissingAssertion: false };
  }
  if (/^(?:cargo\s+clippy\b|eslint\b|biome\s+(?:lint|check)\b|ruff\s+check\b|make\s+lint\b)/i.test(command)) {
    return { capability: "lint", inlineMissingAssertion: false };
  }
  if (/^(?:npx\s+tsc\b|mypy\b|python3?\s+-m\s+mypy\b|dotnet\s+build\b)/i.test(command)) {
    return { capability: "typecheck", inlineMissingAssertion: false };
  }
  if (/^(?:cargo\s+check\b|cargo\s+fmt\b[^\n;&|]*--check\b|go\s+vet\b|python3?\s+-m\s+(?:compileall|py_compile)\b|make\s+check\b)/i.test(command)) {
    return { capability: "check", inlineMissingAssertion: false };
  }
  if (INLINE_INVOCATION_RE.test(command)) {
    return {
      capability: inlineHasDecidableFailureSemantics(command) ? "inline_assertion" : null,
      inlineMissingAssertion: !inlineHasDecidableFailureSemantics(command),
    };
  }
  return { capability: null, inlineMissingAssertion: false };
}

function normalizeCommandIdentity(value: string): string {
  return String(value || "").trim();
}

function serviceOwnerKey(command: string, cwd?: string): string {
  return `${String(cwd || ".").trim() || "."}::${normalizeCommandIdentity(command)}`;
}

export function analyzeValidationCommand(
  value: string,
  options: { cwd?: string; timeoutMs?: number; readiness?: ServiceReadinessSpec; ownerKey?: string } = {},
): ValidationCommandAnalysis {
  const command = normalizeCommandIdentity(value);
  if (!command) {
    return { command, segments: [], spec: null, rejectionReason: "empty_command" };
  }
  const split = splitShellSegments(command);
  if (split.rejectionReason) {
    return { command, segments: [], spec: null, rejectionReason: split.rejectionReason };
  }
  if (split.segments.some((segment) => segment.connector === "or" || segment.connector === "sequence")) {
    return { command, segments: [], spec: null, rejectionReason: "non_fail_fast_connector" };
  }
  const body = split.segments.length === 1 ? inlinePythonBody(stripShellDecorators(command)) : undefined;
  if (body && hasConditionalExit(body) && !UNBOUNDED_INLINE_RE.test(body) && !inlineHasDecidableFailureSemantics(command)) {
    return { command, segments: [{ ...split.segments[0]!, role: "unknown" }], spec: null, rejectionReason: "inline_check_unscoped" };
  }

  let firstCapability: FiniteValidationCommandCapability | null = null;
  let serviceCount = 0;
  let validatorCount = 0;
  let unknownCount = 0;
  let inlineMissingAssertion = false;
  const segments: ValidationCommandSegment[] = split.segments.map((segment) => {
    if (isShellPrelude(segment.command)) {
      return { ...segment, role: "prelude" as const };
    }
    if (looksLikeServiceSegment(segment.command)) {
      serviceCount += 1;
      return { ...segment, role: "service" as const };
    }
    const classified = classifyFiniteSegment(segment.command);
    if (classified.capability) {
      validatorCount += 1;
      firstCapability ||= classified.capability;
      return {
        ...segment,
        role: "validator" as const,
        capability: classified.capability,
      };
    }
    if (segment.connector === "and" && validatorCount > 0 && optionalPackageCheck(segment.command)) {
      return { ...segment, role: "optional" as const };
    }
    if (segment.connector === "and" && validatorCount > 0 && isPureLiteralStatusOutput(segment.command)) {
      return { ...segment, role: "prelude" as const };
    }
    inlineMissingAssertion ||= classified.inlineMissingAssertion;
    unknownCount += 1;
    return { ...segment, role: "unknown" as const };
  });

  if (serviceCount > 0 && validatorCount > 0) {
    return { command, segments, spec: null, rejectionReason: "mixed_service_and_acceptance" };
  }
  if (unknownCount > 0) {
    return {
      command,
      segments,
      spec: null,
      rejectionReason: inlineMissingAssertion
        ? "inline_assertion_missing_failure_semantics"
        : "unbounded_command_segment",
    };
  }
  if (serviceCount > 0) {
    return {
      command,
      segments,
      rejectionReason: null,
      spec: {
        kind: "service_observation",
        acceptance: "advisory",
        launchCommand: command,
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ownerKey: options.ownerKey || serviceOwnerKey(command, options.cwd),
        readiness: options.readiness || { kind: "process_status", expected: "ready" },
        segments,
      },
    };
  }
  if (validatorCount > 0 && firstCapability) {
    return {
      command,
      segments,
      rejectionReason: null,
      spec: {
        kind: "finite_command",
        acceptance: "required",
        command,
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(typeof options.timeoutMs === "number" ? { timeoutMs: options.timeoutMs } : {}),
        capability: firstCapability,
        segments,
      },
    };
  }
  return { command, segments, spec: null, rejectionReason: "no_validation_segment" };
}

export function commandContainsFiniteValidator(value: string): boolean {
  const split = splitShellSegments(normalizeCommandIdentity(value), "inspection");
  return split.segments.some((segment) => classifyFiniteSegment(segment.command).capability !== null);
}

export function createValidationCommandSpec(
  command: string,
  options: { cwd?: string; timeoutMs?: number; readiness?: ServiceReadinessSpec; ownerKey?: string } = {},
): FiniteCommandValidationSpec | ServiceObservationValidationSpec | null {
  return analyzeValidationCommand(command, options).spec;
}

/** True even for a rejected mixed command, so callers still route it to PTY rather than a one-shot executor. */
export function commandContainsServiceProcess(command: string): boolean {
  const split = splitShellSegments(String(command || ""));
  return split.segments.some((segment) => looksLikeServiceSegment(segment.command));
}

/** Inspect the executable of a shell segment without matching its arguments. */
export function commandContainsShellExecutable(command: string, executable: string): boolean {
  const split = splitShellSegments(command);
  return split.segments.some(({ command: segment }) => {
    const program = stripShellDecorators(segment).split(/\s+/, 1)[0];
    return program?.slice(program.lastIndexOf("/") + 1) === executable;
  });
}

/** Identify a live Unity CLI route only when the project is unambiguous.
 * Plain status is an explicit refresh. Batch tests do not need an open Editor. */
export function unityEditorShellRoute(args: Record<string, unknown>, workspace: string) {
  const parsed = splitShellSegments(String(args.command || ""), "inspection");
  if (parsed.rejectionReason || parsed.segments.some(s => s.connector === "or" || s.connector === "sequence")) return;
  for (const { command } of parsed.segments) {
    if (/^(?:which|type|command -v)\s/.test(command)) continue;
    const tokens = unityCommandArguments(stripShellDecorators(command));
    if (!tokens || tokens.some(token => /^(?:--?help|-h|--version)$/.test(token))) return;
    const action = tokens[0];
    if (action !== "status" && action !== "recompile" && !(action === "command" && tokens[1])) return;
    const key = "--project-path";
    const at = tokens.indexOf(key);
    const path = at >= 0 ? tokens[at + 1] : tokens.find(t => t.startsWith(key + "="))?.slice(key.length + 1) ?? ".";
    if (!path || path.startsWith("-") || /[$`*?]/.test(path)) return;
    const projectRoot = normalizeValidationWorkspaceCwd(isAbsoluteWorkspacePath(path) ? path : getShellToolCwd(args) + "/" + path, workspace);
    if (projectRoot) return { projectRoot, refresh: action === "status" && !tokens.includes("--until-ready") };
  }
}

export function validationPrimitiveClass(spec: ValidationPrimitiveSpec): ValidationPrimitiveClass {
  if (spec.kind === "finite_command") return "finite_command";
  if (spec.kind === "service_observation") return "service_observation";
  if (spec.kind === "browser_interaction" || spec.kind === "desktop_interaction") return "interaction";
  return "assertion";
}

export const SUPPORTED_BROWSER_INTERACTION_ACTION_KINDS = [
  "click", "fill", "type", "press", "select", "check", "uncheck",
  "navigate", "hover", "scroll", "drag", "upload", "direct_action",
] as const;
export const SUPPORTED_DESKTOP_INTERACTION_ACTION_KINDS = [
  "click", "fill", "type", "press", "select", "check", "uncheck",
  "open", "hover", "scroll", "drag", "direct_action",
] as const;
export const SUPPORTED_INTERACTION_ASSERTION_KINDS = [
  "visibility", "text", "value", "count", "checked", "url", "dialog",
  "exists", "not_exists", "dom_state", "observable_state",
] as const;

const BROWSER_INTERACTION_ACTION_KIND_SET = new Set<string>(
  SUPPORTED_BROWSER_INTERACTION_ACTION_KINDS,
);
const DESKTOP_INTERACTION_ACTION_KIND_SET = new Set<string>(
  SUPPORTED_DESKTOP_INTERACTION_ACTION_KINDS,
);
const INTERACTION_ASSERTION_KIND_SET = new Set<string>(
  SUPPORTED_INTERACTION_ASSERTION_KINDS,
);

function isSupportedInteractionAction(
  surface: "browser_interaction" | "desktop_interaction",
  action: ValidationInteractionActionSpec,
): boolean {
  const kind = normalizedInteractionToken(action.kind);
  const supported = surface === "browser_interaction"
    ? BROWSER_INTERACTION_ACTION_KIND_SET
    : DESKTOP_INTERACTION_ACTION_KIND_SET;
  return supported.has(kind) && !!action.target.trim();
}

function isSupportedInteractionAssertion(
  assertion: ValidationInteractionAssertionSpec,
): boolean {
  return INTERACTION_ASSERTION_KIND_SET.has(normalizedInteractionToken(assertion.kind)) &&
    !!assertion.target.trim();
}

export function isWellFormedAdvisoryAssertionSpec(spec: AssertionValidationSpec): boolean {
  if (spec.acceptance !== "advisory") return false;
  if (!["equals", "not_equals", "contains", "matches", "exists", "not_exists", "runtime_result"].includes(spec.matcher)) {
    return false;
  }
  const matcherNeedsExpected = ["equals", "not_equals", "contains", "matches"].includes(spec.matcher);
  if (matcherNeedsExpected && spec.expected === undefined) return false;
  const target = spec.target.trim();
  if (spec.producer === "runtime_evidence_ledger") {
    return /^runtime:[A-Za-z0-9_.:/-]+$/.test(target);
  }
  if (spec.producer === "workspace_file_state") {
    return /^workspace:(?!\/|\.\.\/).+/.test(target) &&
      ["equals", "not_equals", "contains", "matches", "exists", "not_exists"].includes(spec.matcher);
  }
  if (spec.producer === "artifact_store") {
    return /^artifact:(?!\/|\.\.\/).+/.test(target) &&
      ["equals", "not_equals", "contains", "matches", "exists", "not_exists"].includes(spec.matcher);
  }
  return false;
}

export function isAcceptanceCapableValidationSpec(spec: ValidationPrimitiveSpec): boolean {
  // A standalone assertion has no trusted producer adapter. Assertions can
  // still close acceptance when they are nested inside browser/desktop
  // interactions, or encoded as a finite inline assertion command.
  if (spec.kind === "assertion") return false;
  if (spec.acceptance !== "required") return false;
  if (spec.kind === "finite_command") {
    return analyzeValidationCommand(spec.command, {
      cwd: spec.cwd,
      timeoutMs: spec.timeoutMs,
    }).spec?.kind === "finite_command";
  }
  if (spec.kind === "browser_interaction" || spec.kind === "desktop_interaction") {
    if (
      spec.assertions.length === 0 ||
      !spec.actions.every((action) => isSupportedInteractionAction(spec.kind, action)) ||
      !spec.assertions.every(isSupportedInteractionAssertion)
    ) return false;
    return true;
  }
  return false;
}

function normalizedInteractionToken(value: string): string {
  return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
}

function actionMatches(
  expected: ValidationInteractionActionSpec,
  actual: ValidationInteractionActionResult,
): boolean {
  if (expected.id && expected.id !== actual.id) return false;
  return normalizedInteractionToken(expected.kind) === normalizedInteractionToken(actual.kind) &&
    normalizedInteractionToken(expected.target) === normalizedInteractionToken(actual.target);
}

function assertionMatches(
  expected: ValidationInteractionAssertionSpec,
  actual: ValidationInteractionAssertionResult,
): boolean {
  if (expected.afterActionId && expected.afterActionId !== actual.afterActionId) {
    return false;
  }
  if (
    normalizedInteractionToken(expected.kind) !== normalizedInteractionToken(actual.kind) ||
    normalizedInteractionToken(expected.target) !== normalizedInteractionToken(actual.target)
  ) return false;
  if (expected.expected === undefined) return true;
  return Object.is(expected.expected, actual.actual);
}

function evidenceIds(evidence: ValidationEvidence[]): string[] {
  return evidence.map((entry) => entry.evidenceId || "").filter(Boolean);
}

function evaluateFiniteCommand(
  spec: FiniteCommandValidationSpec,
  evidence: ValidationEvidence[],
): ValidationEvaluation {
  if (!isAcceptanceCapableValidationSpec(spec)) {
    return {
      status: "invalid",
      acceptanceSatisfied: false,
      canSatisfyAcceptance: false,
      reason: "finite_command_contract_invalid",
      evidenceIds: [],
    };
  }
  const matches = evidence.filter((entry): entry is Extract<ValidationEvidence, { kind: "finite_command_result" }> =>
    entry.kind === "finite_command_result" &&
    normalizeCommandIdentity(entry.command) === normalizeCommandIdentity(spec.command) &&
    (!spec.cwd || entry.cwd === spec.cwd)
  );
  const latest = matches[matches.length - 1];
  if (!latest || !latest.completed) {
    return {
      status: "pending",
      acceptanceSatisfied: false,
      canSatisfyAcceptance: true,
      reason: "finite_command_result_missing",
      evidenceIds: evidenceIds(matches),
    };
  }
  const satisfied = latest.timedOut !== true && latest.exitCode === 0;
  return {
    status: satisfied ? "satisfied" : "failed",
    acceptanceSatisfied: satisfied,
    canSatisfyAcceptance: true,
    reason: satisfied ? "finite_command_exit_zero" : "finite_command_failed",
    evidenceIds: evidenceIds(matches),
  };
}

function evaluateServiceObservation(
  spec: ServiceObservationValidationSpec,
  evidence: ValidationEvidence[],
): ValidationEvaluation {
  const matches = evidence.filter((entry): entry is Extract<ValidationEvidence, { kind: "service_observation_result" }> =>
    entry.kind === "service_observation_result" && entry.ownerKey === spec.ownerKey
  );
  const latest = matches[matches.length - 1];
  const failed = latest?.status === "failed" || latest?.status === "stopped";
  const observed = latest?.status === "ready" || latest?.status === "running";
  return {
    status: failed ? "failed" : observed ? "observed" : "pending",
    acceptanceSatisfied: false,
    canSatisfyAcceptance: false,
    reason: failed
      ? "service_observation_failed"
      : observed
      ? "service_observation_ready_but_not_acceptance"
      : "service_observation_pending",
    evidenceIds: evidenceIds(matches),
  };
}

function evaluateInteraction(
  spec: BrowserInteractionValidationSpec | DesktopInteractionValidationSpec,
  evidence: ValidationEvidence[],
): ValidationEvaluation {
  if (!isAcceptanceCapableValidationSpec(spec)) {
    return {
      status: spec.acceptance === "advisory" ? "advisory" : "invalid",
      acceptanceSatisfied: false,
      canSatisfyAcceptance: false,
      reason: spec.acceptance === "advisory"
        ? "interaction_is_advisory"
        : "interaction_contract_missing_action_or_assertion",
      evidenceIds: [],
    };
  }
  const resultKind = spec.kind === "browser_interaction"
    ? "browser_interaction_result"
    : "desktop_interaction_result";
  const matches = evidence.filter((entry): entry is Extract<ValidationEvidence, { kind: typeof resultKind }> =>
    entry.kind === resultKind
  );
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    const result = matches[index];
    if (!result || (result.pageErrors?.length || 0) > 0 || (result.consoleErrors?.length || 0) > 0) continue;
    const actionsSatisfied = spec.actions.every((expected) =>
      result.actions.some((actual) => actual.succeeded && actionMatches(expected, actual))
    );
    if (!actionsSatisfied) continue;
    const matchedAssertions = spec.assertions.map((expected) =>
      result.assertions.find((actual) => actual.passed && assertionMatches(expected, actual))
    );
    if (matchedAssertions.some((actual) => !actual)) continue;
    const requiresCausality = spec.requireCausalAssertion ?? spec.actions.length > 0;
    if (
      requiresCausality &&
      !matchedAssertions.some((actual) =>
        actual?.causallyLinked === true ||
        (actual?.changedAfterAction === true && actual?.beforePassed === false)
      )
    ) continue;
    return {
      status: "satisfied",
      acceptanceSatisfied: true,
      canSatisfyAcceptance: true,
      reason: "interaction_actions_and_assertions_satisfied",
      evidenceIds: evidenceIds([result]),
    };
  }
  return {
    status: matches.length > 0 ? "failed" : "pending",
    acceptanceSatisfied: false,
    canSatisfyAcceptance: true,
    reason: matches.length > 0
      ? "interaction_result_does_not_satisfy_contract"
      : "interaction_result_missing",
    evidenceIds: evidenceIds(matches),
  };
}

function evaluateAssertion(
  spec: AssertionValidationSpec,
  _evidence: ValidationEvidence[],
): ValidationEvaluation {
  if (!isWellFormedAdvisoryAssertionSpec(spec)) {
    return {
      status: "invalid",
      acceptanceSatisfied: false,
      canSatisfyAcceptance: false,
      reason: "assertion_producer_contract_invalid",
      evidenceIds: [],
    };
  }
  return {
    status: "advisory",
    acceptanceSatisfied: false,
    canSatisfyAcceptance: false,
    reason: "assertion_is_advisory",
    evidenceIds: [],
  };
}

export function evaluateValidationSpec(
  spec: ValidationPrimitiveSpec,
  evidence: ValidationEvidence[] = [],
): ValidationEvaluation {
  if (spec.kind === "finite_command") return evaluateFiniteCommand(spec, evidence);
  if (spec.kind === "service_observation") return evaluateServiceObservation(spec, evidence);
  if (spec.kind === "browser_interaction" || spec.kind === "desktop_interaction") {
    return evaluateInteraction(spec, evidence);
  }
  if (spec.kind === "assertion") return evaluateAssertion(spec, evidence);
  return {
    status: "advisory",
    acceptanceSatisfied: false,
    canSatisfyAcceptance: false,
    reason: "advisory_does_not_satisfy_acceptance",
    evidenceIds: [],
  };
}
