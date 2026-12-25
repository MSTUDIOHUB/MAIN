import type { TurnAggregateV1 } from "./aggregate";
import { deriveRuntimeV2ExecutionContract, runtimeV2ExecutionContractMutationTargets, scheduledCommandsByKey } from "./executionContract";
import { deriveRuntimeV2ExecutionContractMutationCoverage } from "./executionContractCoverage";
import { runtimeV2DirectExecuteReadyForConclusion } from "./executeEvidence";
import { deriveUnityCompilation, runtimeV2UnityCompilationValidationFallback, unresolvedUnityEditorCheck } from "./unityCompilation";
import { isRuntimeV2ValidationAttempt } from "./validationAttempt";
import { isRuntimeV2FileVersion, latestRuntimeV2WorkspaceChange, runtimeV2DeliveredWorkspacePaths } from "./validationReceipt";
import { analyzeValidationCommand } from "../validationContract";
import { unresolvedDirectChecks } from "./validationRetry";
import { sameRuntimeV2File } from "./fileIdentity";
import { commandTaskProgress } from "./turnTaskCommands";
import { pendingTurnTaskTargets, taskChangeTargets, type latestTurnTaskReceipt, type RuntimeV2TurnTaskItem, type RuntimeV2TurnTaskStatus } from "./turnTaskReceipt";

type TaskReceipt = NonNullable<ReturnType<typeof latestTurnTaskReceipt>>;

export function readSourcePaths(state: TurnAggregateV1): string[] {
  const commands = scheduledCommandsByKey(state);
  const sources: string[] = [];
  for (const event of state.events) {
    if (event.type !== "tool.completed" || event.status !== "succeeded") continue;
    const command = commands.get(event.idempotencyKey);
    if (command?.payload.toolName !== "read_file") continue;
    const path = (command.payload.arguments as { path?: string } | undefined)?.path;
    if (!path || !event.evidence.some(item => item.kind === "source" && item.version && isRuntimeV2FileVersion(item.version) &&
        sameRuntimeV2File(item.target, path, state.turn.workspaceKey))) continue;
    sources.push(path);
  }
  return sources;
}

export function latestRuntimeV2ContractSequence(state: TurnAggregateV1): number | null {
  const runId = state.run?.identity.runId;
  const commands = scheduledCommandsByKey(state);
  for (let i = state.events.length - 1; i >= 0; i -= 1) {
    const event = state.events[i];
    if (event.type !== "tool.completed" || event.status !== "succeeded") continue;
    if (runId && event.run.runId !== runId) continue;
    const command = commands.get(event.idempotencyKey);
    if (
      command?.payload.toolName === "record_execution_contract" ||
      Boolean(event.executionContractReceipt)
    ) {
      return event.sequence;
    }
  }
  return null;
}

export function contractSupersededChangeTargets(input: {
  readonly state: TurnAggregateV1;
  readonly list: TaskReceipt;
  readonly paths: readonly string[];
  readonly settled: readonly string[];
  readonly sources: readonly string[];
}): readonly string[] {
  const { state, list, paths, settled, sources } = input;
  const contract = deriveRuntimeV2ExecutionContract(state);
  if (!contract) return [];
  const contractSeq = latestRuntimeV2ContractSequence(state);
  if (contractSeq === null || contractSeq <= list.event.sequence) return [];
  const contractMutationTargets = runtimeV2ExecutionContractMutationTargets(contract);
  const preservedTargets = contract.changes
    .filter(change => change.operation === "preserve")
    .flatMap(change => change.targets);
  return paths.filter(path =>
    !settled.some(item => sameRuntimeV2File(path, item, state.turn.workspaceKey)) &&
    !contractMutationTargets.some(item => sameRuntimeV2File(path, item, state.turn.workspaceKey)) &&
    (preservedTargets.some(item => sameRuntimeV2File(path, item, state.turn.workspaceKey)) ||
      sources.some(item => sameRuntimeV2File(path, item, state.turn.workspaceKey))),
  );
}

/** Display only. The controller still uses the admitted contract, never the
 * checklist, its prose, or these associations, to authorize and settle work. */
function readProgress(state: TurnAggregateV1, list: TaskReceipt, sources: readonly string[]) {
  const commands = scheduledCommandsByKey(state);
  const readCalls = new Set<string>();
  for (const event of state.events) {
    if (event.type !== "tool.completed" || event.status !== "succeeded") continue;
    const command = commands.get(event.idempotencyKey);
    if (command?.payload.toolName !== "read_file") continue;
    const path = (command.payload.arguments as { path?: string } | undefined)?.path;
    if (!path || !event.evidence.some(item => item.kind === "source" && item.version && isRuntimeV2FileVersion(item.version) &&
        sameRuntimeV2File(item.target, path, state.turn.workspaceKey))) continue;
    if (event.run.runId === list.event.run.runId && typeof command.payload.toolCallId === "string") {
      readCalls.add(command.payload.toolCallId);
    }
  }
  // Older lists had no target metadata. A single active read in the same
  // provider batch can advance only once every companion read has succeeded.
  const active = list.tasks.filter(task => task.status === "in_progress");
  const batch = typeof list.toolCallId === "string" && state.events.find(event =>
    event.type === "provider.responded" && event.sequence < list.event.sequence &&
    event.run.runId === list.event.run.runId && event.result.toolCalls.some(call => call.id === list.toolCallId));
  const calls = batch && batch.type === "provider.responded"
    ? batch.result.toolCalls.filter(call => call.id !== list.toolCallId) : [];
  const batchComplete = calls.length > 0 && calls.every(call => call.name === "read_file" && readCalls.has(call.id));
  return (task: RuntimeV2TurnTaskItem) => {
    if (task.kind === "inspect" && task.targets?.length) {
      const read = (path: string) => sources.some(source => sameRuntimeV2File(source, path, state.turn.workspaceKey));
      return task.targets.every(path => {
        if (read(path)) return true;
        // A task may be declared before discovery, with module directories.
        // Count it only when all delivered files in each module were read.
        const files = runtimeV2DeliveredWorkspacePaths(state).filter(file => file.startsWith(path + "/"));
        return files.length > 0 && files.every(read);
      });
    }
    return active.length === 1 && task === active[0] && batchComplete &&
      (task.kind === "inspect" || (!task.kind && /^(?:read\b|inspect\b|review\b|读取|查看|检查|审阅)/i.test(task.title)));
  };
}

function verificationKind(task: RuntimeV2TurnTaskItem) {
  if (task.kind) return task.kind === "compile" || task.kind === "verify" ? task.kind : undefined;
  if (/^(?:编译|compile\b|recompile\b)/i.test(task.title)) return "compile";
  if (/^(?:验证|运行测试|运行验证|verify\b|validate\b|run tests\b)/i.test(task.title)) return "verify";
}

function legacyChangeTarget(task: RuntimeV2TurnTaskItem, targets: readonly string[]) {
  if ((task.kind && task.kind !== "change") || verificationKind(task) || /^(?:read\b|inspect\b|review\b|读取|查看|检查|审阅)/i.test(task.title)) return;
  const words = new Set(task.title.split(/[^\p{L}\p{N}_$]+/u));
  const filenames = new Set(task.title.split(/[^\p{L}\p{N}_$.-]+/u));
  const matches = targets.filter(path => {
    const name = path.split("/").pop();
    const stem = name?.replace(/\.[^.]+$/, "");
    return name && filenames.has(name) || stem && words.has(stem);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export function taskVerificationStatus(
  state: TurnAggregateV1, kind: "compile" | "verify", latestMutation: number | null,
): RuntimeV2TurnTaskStatus {
  const running = state.run?.status === "running";
  const check = deriveUnityCompilation(state);
  const unresolved = unresolvedUnityEditorCheck(state);
  if (check && !check.receipt) {
    if (running) return "in_progress";
    return state.terminalOutcome?.resultKind === "canceled" ? "pending" : "blocked";
  }
  if (kind === "compile") {
    const status = check?.receipt?.result.status;
    if (status === "passed" || runtimeV2UnityCompilationValidationFallback(state)) return "completed";
    if (status === "failed") return "failed";
    if (status && status !== "not_unity_project") return "blocked";
    const isBuild = (command: string) => {
      const spec = analyzeValidationCommand(command).spec;
      return spec?.kind === "finite_command" && ["build", "check", "typecheck"].includes(spec.capability);
    };
    if (unresolvedDirectChecks(state).some(item => isBuild(item.command))) return "failed";
    const latest = [...state.events].reverse().find(event => isRuntimeV2ValidationAttempt(event) &&
      event.sequence > (latestMutation ?? -1) && event.presentation?.toolName === "run_command" &&
      isBuild(event.presentation.target));
    if (latest?.type === "validation.completed") {
      if (!latest.passed) return "failed";
      if (latest.evidence.some(item => item.kind === "validation")) return "completed";
    }
  } else {
    if (unresolved) return unresolved.result.status === "failed" ? "failed" : "blocked";
    if (runtimeV2DirectExecuteReadyForConclusion(state)) return "completed";
    if (unresolvedDirectChecks(state).length) return "failed";
    const lastCheck = [...state.events].reverse().find(event => isRuntimeV2ValidationAttempt(event) &&
      event.sequence > (latestMutation ?? -1));
    if (lastCheck?.type === "validation.completed" && !lastCheck.passed) return "failed";
  }
  return running ? "in_progress" : "pending";
}

export function projectExecutionTasks(state: TurnAggregateV1, list: TaskReceipt): RuntimeV2TurnTaskItem[] {
  const sources = readSourcePaths(state);
  const inspected = readProgress(state, list, sources);
  const contract = deriveRuntimeV2ExecutionContract(state);
  const coverage = contract ? deriveRuntimeV2ExecutionContractMutationCoverage(state) : {
    committedTargets: runtimeV2DeliveredWorkspacePaths(state), satisfiedAbsentTargets: [],
    pendingTargets: pendingTurnTaskTargets(state),
    latestMutationSequence: latestRuntimeV2WorkspaceChange(state)?.sequence ?? null,
  };
  const settled = [...coverage.committedTargets, ...coverage.satisfiedAbsentTargets];
  const targets = [...new Set([...settled, ...coverage.pendingTargets])];
  const legacy = list.tasks.map(task => legacyChangeTarget(task, targets));
  const commandStatus = list.event.run.runId === state.run?.identity.runId
    ? commandTaskProgress(state, list.tasks) : undefined;
  const running = state.run?.status === "running";
  const succeeded = state.terminalOutcome?.resultKind === "success";
  let next = -1;
  const rows = list.tasks.map((task, index): RuntimeV2TurnTaskItem => {
    if (task.status === "skipped") return task;
    if (inspected(task)) return { ...task, status: "completed" };
    if (task.kind === "inspect" && task.targets?.length && task.status === "completed") {
      return { ...task, status: "pending" };
    }
    const result = commandStatus?.(task, index);
    if (result && !taskChangeTargets(task)?.length && !(task.kind === "inspect" && task.targets?.length)) {
      return { ...task, status: result };
    }
    const verify = verificationKind(task);
    // A broad turn verdict cannot say which of several checks ran.
    const singleCheck = verify && !list.tasks.some(other => other !== task &&
      other.status !== "skipped" && verificationKind(other) === verify);
    if (singleCheck && (contract || settled.length) && !coverage.pendingTargets.length) {
      return { ...task, status: taskVerificationStatus(state, verify, coverage.latestMutationSequence) };
    }
    if (verify && coverage.pendingTargets.length && task.status === "completed") return { ...task, status: "pending" };
    const explicitPaths = taskChangeTargets(task);
    const superseded = explicitPaths?.length
      ? contractSupersededChangeTargets({ state, list, paths: explicitPaths, settled, sources })
      : [];
    const effectiveExplicitPaths = superseded.length
      ? explicitPaths!.filter(path => !superseded.includes(path))
      : explicitPaths;
    const resolvedExplicitPaths = effectiveExplicitPaths && effectiveExplicitPaths.length > 0
      ? effectiveExplicitPaths
      : explicitPaths;
    const target = legacy[index];
    const paths = resolvedExplicitPaths ??
      (target && legacy.indexOf(target) === legacy.lastIndexOf(target) ? [target] : undefined);
    if (!paths?.length) return task;
    if (!paths.every(path => targets.some(t => sameRuntimeV2File(path, t, state.turn.workspaceKey)))) {
      return task.status === "completed" ? { ...task, status: "pending" } : task;
    }
    if (paths.every(path => settled.some(t => sameRuntimeV2File(t, path, state.turn.workspaceKey)))) {
      return { ...task, status: succeeded ? "completed" : "applied" };
    }
    if (task.status === "failed") return task;
    if (next < 0) next = index;
    return { ...task, status: "pending" };
  });
  if (running && next >= 0 && !rows.some(row => row.status === "in_progress")) {
    rows[next] = { ...rows[next]!, status: "in_progress" };
  }
  return rows;
}
