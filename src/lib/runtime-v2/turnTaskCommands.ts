import { getShellToolCwd } from "../toolExecutionContract";
import { analyzeValidationCommand, normalizeValidationWorkspaceCwd, splitShellSegments } from "../validationContract";
import type { TurnAggregateV1 } from "./aggregate";
import { normalizeContractTarget, scheduledCommandsByKey } from "./executionContract";
import { isRuntimeV2UnexecutedToolReceipt } from "./toolReceipt";
import type { RuntimeV2TurnTaskItem, RuntimeV2TurnTaskStatus } from "./turnTaskReceipt";
import { hasRuntimeV2ValidationVerdict } from "./validationAttempt";
import { latestRuntimeV2WorkspaceChange, runtimeV2ValidationBoundaryMatchesCurrent } from "./validationReceipt";

interface CommandResult {
  command: string;
  cwd: string;
  status: RuntimeV2TurnTaskStatus;
  validation: boolean;
  output?: string;
}

function invocation(args: Record<string, unknown> | undefined, workspace: string) {
  const command = typeof args?.command === "string" ? args.command.trim() : "";
  const cwd = args && normalizeValidationWorkspaceCwd(getShellToolCwd(args), workspace);
  return command && cwd ? { command, cwd } : undefined;
}

/** A shell step may be a normal operation or a finite check. Display the
 * result of that exact invocation. The checklist cannot schedule it, supply
 * validation evidence or change the Turn's completion requirement. */
export function runtimeV2CommandResults(state: TurnAggregateV1) {
  const latestMutation = latestRuntimeV2WorkspaceChange(state)?.sequence;
  const commands = scheduledCommandsByKey(state);
  const results = new Map<string, CommandResult>();
  for (const event of state.events) {
    if (event.type !== "tool.completed" && event.type !== "validation.completed") continue;
    if (event.run.runId !== state.run?.identity.runId) continue;
    const scheduled = commands.get(event.idempotencyKey);
    if (scheduled?.payload.toolName !== "run_command" || scheduled.run.runId !== event.run.runId) continue;
    const call = invocation(scheduled.payload.arguments as Record<string, unknown> | undefined, state.turn.workspaceKey);
    if (!call) continue;
    let status: RuntimeV2TurnTaskStatus;
    if (event.type === "validation.completed") {
      if (!hasRuntimeV2ValidationVerdict(event)) continue;
      const current = event.sequence > (latestMutation ?? -1) && (latestMutation === undefined ||
        !!event.authority && runtimeV2ValidationBoundaryMatchesCurrent({
          aggregate: state, targetPaths: event.authority.targetPaths,
          mutationBoundarySequence: event.mutationBoundarySequence,
          validatedMutationVersions: event.validatedMutationVersions,
        }));
      status = !current ? "pending" : !event.passed ? "failed" :
        event.evidence.some(entry => entry.kind === "validation") ? "completed" : "pending";
    } else {
      if (event.receiptOrigin === "replayed" || isRuntimeV2UnexecutedToolReceipt(event)) continue;
      status = event.status !== "succeeded" ? event.status :
        event.evidence.some(entry => entry.kind === "tool") ? "completed" : "pending";
    }
    results.set(JSON.stringify(call), { ...call, status, validation: event.type === "validation.completed",
      output: event.type === "tool.completed" && status === "completed" ? event.modelContent : undefined });
  }
  return [...results.values()];
}

function gitAction(command: string, action: string) {
  if (!command.startsWith(action + " ") || /(?:^|\s)--dry-run\b/.test(command)) return false;
  const parsed = splitShellSegments(command);
  return !parsed.rejectionReason && parsed.segments.length === 1;
}

export function legacyTaskNamesCommand(title: string) {
  // A title can also contain a description of the check after its name.
  // Reserve exact matching for standalone invocations.
  return /^git [a-z-]+$/.test(title) ||
    /^[\w.-]+(?: (?:run )?[\w.:-]+)?$/.test(title) && analyzeValidationCommand(title).spec?.kind === "finite_command";
}

/** For legacy shell-generated artifacts with no file mutation receipt, require
 * independent confirmation of the same path in a successful commit. This is
 * only for displaying a closed turn, never a source of delivery or authority. */
function confirmedGeneratedFiles(state: TurnAggregateV1, results: CommandResult[]) {
  const added = new Set<string>();
  if (state.terminalOutcome?.resultKind !== "success") return [];
  for (const result of results) {
    if (!result.output || result.cwd !== "." || !gitAction(result.command, "git commit")) continue;
    for (const match of result.output.matchAll(/^ create mode 100(?:644|755) (.+)$/gm)) {
      const path = normalizeContractTarget(match[1]);
      if (path) added.add(path);
    }
  }
  const paths = [...added];
  return paths.filter(path => {
    const suffix = path.slice(path.lastIndexOf("."));
    return paths.filter(other => other.endsWith(suffix)).length === 1 &&
      results.some(result => !result.command.startsWith("git ") && result.output?.split(/\r?\n/).some(line =>
        line.trimEnd().endsWith(state.turn.workspaceKey + "/" + path)));
  });
}

type TaskValidationCapability = "typecheck" | "build" | "lint" | "test";

const TASK_VALIDATION_CAPABILITIES = new Set<TaskValidationCapability>(["typecheck", "build", "lint", "test"]);

function titleValidationCapabilities(title: string): TaskValidationCapability[] {
  const caps: TaskValidationCapability[] = [];
  if (/\btype[- ]?check\b|类型检查/i.test(title)) caps.push("typecheck");
  if (/\bbuild\b|构建/i.test(title)) caps.push("build");
  if (/\blint\b/i.test(title)) caps.push("lint");
  if (/\btests?\b|测试/i.test(title)) caps.push("test");
  return caps;
}

function commandValidationCapabilities(command: string): Set<TaskValidationCapability> {
  const spec = analyzeValidationCommand(command).spec;
  const caps = new Set<TaskValidationCapability>();
  if (spec?.kind !== "finite_command") return caps;
  for (const segment of spec.segments) {
    if (TASK_VALIDATION_CAPABILITIES.has(segment.capability as TaskValidationCapability)) {
      caps.add(segment.capability as TaskValidationCapability);
    }
  }
  return caps;
}

function resultValidationCapabilities(result: CommandResult): Set<TaskValidationCapability> {
  return result.validation ? commandValidationCapabilities(result.command) : new Set();
}

// Older lists can identify an invocation by its literal command, or a check
// by named capabilities. Keep literal matching strict and separate from
// multi-capability validation matching. Do not pair by order or tool descriptions.
function legacyLiteralCommandMatch(task: RuntimeV2TurnTaskItem, result: CommandResult, exact: boolean) {
  const title = task.title;
  const command = result.command;
  if (title === command) return true;
  if (/^git [a-z-]+$/.test(title)) return gitAction(command, title);
  if (exact) return false;
  return command.includes(" ") && (" " + title + " ").includes(" " + command + " ");
}

export function commandTaskProgress(
  state: TurnAggregateV1,
  tasks: readonly RuntimeV2TurnTaskItem[],
) {
  const results = runtimeV2CommandResults(state);
  const active = state.run?.status === "running" && state.scheduledCommands.find(call =>
    call.run.runId === state.run?.identity.runId && call.payload.toolName === "run_command");
  const running = active && invocation(active.payload.arguments as Record<string, unknown>, state.turn.workspaceKey);
  const runningCaps = running ? commandValidationCapabilities(running.command) : new Set<TaskValidationCapability>();
  const resultCaps = new Map<CommandResult, Set<TaskValidationCapability>>(
    results.map(result => [result, resultValidationCapabilities(result)]),
  );
  const generated = confirmedGeneratedFiles(state, results);
  const artifacts = tasks.map(task => {
    if (task.kind !== "change" || task.targets?.length || task.command) return [];
    const words = new Set(task.title.toLowerCase().split(/[^\p{L}\p{N}_$.-]+/u));
    return generated.filter(path => {
      const name = path.split("/").pop()!.toLowerCase();
      const suffix = /\.([a-z0-9]{3,})$/.exec(name)?.[1];
      return words.has(name) || suffix && words.has(suffix);
    });
  });
  const named = tasks.map(task => !task.command && !task.targets?.length && task.kind !== "change" &&
    task.kind !== "inspect" && legacyTaskNamesCommand(task.title));
  const literalMatches = tasks.map((task, index) => {
    if (task.command) {
      const cwd = normalizeValidationWorkspaceCwd(task.cwd, state.turn.workspaceKey);
      return results.filter(result => result.command === task.command && result.cwd === cwd);
    }
    if (task.targets?.length || task.kind === "inspect" || task.kind === "change") return [];
    return results.filter(result => legacyLiteralCommandMatch(task, result, named[index]!));
  });
  const capabilityLists = tasks.map((task, index) => {
    if (task.command || named[index] || task.targets?.length || task.kind === "inspect" || task.kind === "change" ||
        literalMatches[index]!.length) {
      return [];
    }
    return titleValidationCapabilities(task.title);
  });
  return (task: RuntimeV2TurnTaskItem, index: number): RuntimeV2TurnTaskStatus | undefined => {
    const files = artifacts[index]!;
    if (files.length === 1 && !artifacts.some((items, i) => i !== index && items.includes(files[0]!))) return "completed";
    if (task.command && running && running.command === task.command &&
        running.cwd === normalizeValidationWorkspaceCwd(task.cwd, state.turn.workspaceKey)) return "in_progress";
    const candidates = literalMatches[index]!;
    if (task.command || (named[index] && !candidates.length)) {
      return candidates[0]?.status ?? (task.status === "in_progress" ? "in_progress" : "pending");
    }
    if (candidates.length > 0) {
      const match = candidates[0]!;
      if (candidates.length !== 1 || literalMatches.some((items, i) => i !== index && tasks[i]?.status !== "skipped" && items.includes(match))) {
        return "pending";
      }
      return match.status;
    }
    const caps = capabilityLists[index]!;
    if (!caps.length) return;
    const claimedByOtherLiteral = (result: CommandResult) =>
      literalMatches.some((items, i) => i !== index && tasks[i]?.status !== "skipped" && items.includes(result));
    const capReceiptsByCap = caps.map(cap =>
      results.filter(result => resultCaps.get(result)!.has(cap) && !claimedByOtherLiteral(result)),
    );
    if (!capReceiptsByCap.some(items => items.length > 0)) {
      if (state.run?.status === "running" && caps.some(cap => runningCaps.has(cap))) return "in_progress";
      return;
    }
    const capStatuses = caps.map((cap, capIndex): "failed" | "completed" | "pending" | "missing" | "ambiguous" => {
      if (capabilityLists.some((otherCaps, i) => i !== index && tasks[i]?.status !== "skipped" && otherCaps.includes(cap))) {
        return "ambiguous";
      }
      const capReceipts = capReceiptsByCap[capIndex]!;
      if (capReceipts.some(result => result.status === "failed")) return "failed";
      if (!capReceipts.length) return "missing";
      const cwds = new Set(capReceipts.map(result => result.cwd));
      if (cwds.size > 1 && !capReceipts.some(result => result.cwd === "." && result.status === "completed")) {
        return "ambiguous";
      }
      if (capReceipts.some(result => result.status === "completed")) return "completed";
      return "pending";
    });
    if (capStatuses.includes("failed")) return "failed";
    if (capStatuses.every(status => status === "completed")) return "completed";
    if (state.run?.status === "running" && caps.some((cap, capIndex) =>
        (capStatuses[capIndex] === "missing" || capStatuses[capIndex] === "pending") && runningCaps.has(cap))) {
      return "in_progress";
    }
    return "pending";
  };
}
