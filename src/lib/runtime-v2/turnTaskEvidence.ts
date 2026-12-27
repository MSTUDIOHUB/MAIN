import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import type { TurnAggregateV1 } from "./aggregate";
import { deriveRuntimeV2ExecutionContract, runtimeV2ExecutionContractMutationTargets } from "./executionContract";
import { deriveRuntimeV2ExecutionContractMutationCoverage } from "./executionContractCoverage";
import { runtimeV2DirectExecuteReadyForConclusion } from "./executeEvidence";
import { deriveUnityCompilation, runtimeV2UnityCompilationValidationFallback, unresolvedUnityEditorCheck } from "./unityCompilation";
import { isRuntimeV2ValidationAttempt } from "./validationAttempt";
import { latestRuntimeV2WorkspaceChange, runtimeV2DeliveredWorkspacePaths } from "./validationReceipt";
import { analyzeValidationCommand } from "../validationContract";
import { unresolvedDirectChecks } from "./validationRetry";
import { normalizeRuntimeV2FileIdentity, sameRuntimeV2File } from "./fileIdentity";
import { taskSourceIndex, inspectionCoverage, verifiedNoChange, type TaskSourceIndex } from "./turnTaskTargets";
import { commandTaskProgress } from "./turnTaskCommands";
import { pendingTurnTaskTargets, taskChangeTargets, type latestTurnTaskReceipt, type RuntimeV2TurnTaskItem, type RuntimeV2TurnTaskStatus } from "./turnTaskReceipt";

type TaskReceipt = NonNullable<ReturnType<typeof latestTurnTaskReceipt>>;

/** A legacy target-free list can still be associated with a unique read batch. */
function readProgress(state: TurnAggregateV1, list: TaskReceipt, { readCalls }: TaskSourceIndex) {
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
      if (latest.commandScope && !latest.commandScope.targets.length) return "needs_attention";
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

export function projectExecutionTasks(state: TurnAggregateV1, list: TaskReceipt, sources = taskSourceIndex(state)): RuntimeV2TurnTaskItem[] {
  const inspected = readProgress(state, list, sources);
  const contract = deriveRuntimeV2ExecutionContract(state);
  const coverage = contract ? deriveRuntimeV2ExecutionContractMutationCoverage(state) : {
    committedTargets: runtimeV2DeliveredWorkspacePaths(state), satisfiedAbsentTargets: [],
    pendingTargets: pendingTurnTaskTargets(state),
    latestMutationSequence: latestRuntimeV2WorkspaceChange(state)?.sequence ?? null,
  };
  const settled = [...coverage.committedTargets, ...coverage.satisfiedAbsentTargets];
  const toSet = (paths: readonly string[]) => new Set(paths.flatMap(path =>
    normalizeRuntimeV2FileIdentity(path, state.turn.workspaceKey) ?? []));
  const delivered = toSet(settled);
  const required = toSet(contract ? runtimeV2ExecutionContractMutationTargets(contract) : []);
  const targets = [...new Set([...settled, ...coverage.pendingTargets])];
  const legacy = list.tasks.map(task => legacyChangeTarget(task, targets));
  const commandStatus = state.run && isSameCanonicalRunIdentity(list.event.run, state.run.identity)
    ? commandTaskProgress(state, list.tasks, list.event.sequence) : undefined;
  const running = state.run?.status === "running";
  const succeeded = state.terminalOutcome?.resultKind === "success";
  let next = -1;
  const rows = list.tasks.map((task, index): RuntimeV2TurnTaskItem => {
    if (task.status === "skipped") return task;
    const reportedIssue = task.status === "failed" || task.status === "blocked";
    if (task.kind === "inspect" && (task.targets?.length || task.directories?.length)) {
      const observed = inspectionCoverage(task, sources);
      if (observed.complete) return { ...task, status: "completed" };
      if (reportedIssue) return task;
      if (observed.inspected) return { ...task, status: "partial" };
      return { ...task, status: task.status === "in_progress" ? "in_progress" : "pending" };
    }
    if (inspected(task)) return { ...task, status: "completed" };
    if (task.evidenceIds && !commandStatus) return { ...task, status: "needs_attention" };
    const result = commandStatus?.(task, index);
    if (result && !taskChangeTargets(task)?.length && !(task.kind === "inspect" && task.targets?.length)) {
      return reportedIssue && result === "pending" ? task : { ...task, status: result };
    }
    const verify = verificationKind(task);
    // A broad turn verdict cannot say which of several checks ran.
    const singleCheck = verify && !list.tasks.some(other => other !== task &&
      other.status !== "skipped" && verificationKind(other) === verify);
    if (singleCheck && (contract || settled.length) && !coverage.pendingTargets.length) {
      return { ...task, status: taskVerificationStatus(state, verify, coverage.latestMutationSequence) };
    }
    if (verify && coverage.pendingTargets.length && task.status === "completed") return { ...task, status: "pending" };
    const target = legacy[index];
    const paths = taskChangeTargets(task) ??
      (target && legacy.indexOf(target) === legacy.lastIndexOf(target) ? [target] : undefined);
    if (!paths?.length) {
      // A free-form statement has no auditable target, operation or read.
      // Keep the submitted status in the original receipt and qualify its projection.
      if (state.objective.completionRequirement?.kind === "workspace_change" && task.status === "completed" && !task.kind) {
        return { ...task, status: "needs_attention", reasonCode: "unverified" };
      }
      if (task.status === "completed" && task.kind) return { ...task, status: "pending" };
      return task;
    }
    if (verifiedNoChange(task, sources, delivered, required)) return task;
    const committed = paths.filter(path => delivered.has(path)).length;
    if (committed === paths.length) return { ...task, status: succeeded ? "completed" : "applied" };
    if (reportedIssue) return task;
    if (committed) return { ...task, status: "partial" };
    if (paths.some(path => sources.sources.has(path)) && (!running || task.status === "completed" || task.status === "no_change")) {
      return { ...task, status: "needs_attention" };
    }
    if (task.status === "no_change" || task.status === "completed") return { ...task, status: "pending" };
    if (next < 0 && paths.some(path => targets.some(t => sameRuntimeV2File(path, t, state.turn.workspaceKey)))) next = index;
    return { ...task, status: task.status === "in_progress" ? "in_progress" : "pending" };
  });
  if (running && next >= 0 && !rows.some(row => row.status === "in_progress")) {
    rows[next] = { ...rows[next]!, status: "in_progress" };
  }
  return rows;
}
