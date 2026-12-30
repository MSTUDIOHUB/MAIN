import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import type { TurnAggregateV1 } from "./aggregate";
import { deriveRuntimeV2ExecutionContract, runtimeV2ExecutionContractMutationTargets, type RuntimeV2ExecutionContract } from "./executionContract";
import { deriveRuntimeV2ExecutionContractMutationCoverage } from "./executionContractCoverage";
import { runtimeV2DirectExecuteReadyForConclusion } from "./executeEvidence";
import { deriveUnityCompilation, runtimeV2UnityCompilationValidationFallback, unresolvedUnityEditorCheck } from "./unityCompilation";
import { isRuntimeV2ValidationAttempt } from "./validationAttempt";
import { latestRuntimeV2WorkspaceChange, runtimeV2DeliveredWorkspacePaths } from "./validationReceipt";
import { analyzeValidationCommand } from "../validationContract";
import { unresolvedDirectChecks } from "./validationRetry";
import { normalizeRuntimeV2FileIdentity, sameRuntimeV2File } from "./fileIdentity";
import { taskSourceIndex, inspectionCoverage, verifiedNoChange, type TaskSourceIndex } from "./turnTaskTargets";
import { commandTaskProgress, legacyTaskNamesCommand } from "./turnTaskCommands";
import { projectTaskDependencies, isActiveTurnTask, readySharedInspections } from "./turnTaskDependencies";
import { subagentReadCandidates } from "./subagentReadCandidates";
import {
  pendingTurnTaskTargets, taskChangeTargets, turnTaskReceipts, UPDATE_RUNTIME_V2_TASKS_TOOL_NAME,
  type latestTurnTaskReceipt, type RuntimeV2TurnTaskItem, type RuntimeV2TurnTaskStatus,
} from "./turnTaskReceipt";

type TaskReceipt = NonNullable<ReturnType<typeof latestTurnTaskReceipt>>;

/** A unique, unscoped implementation step can describe the whole contract.
 * Never distribute contract files by title, task order or guessed ownership. */
export function wholeContractTask(tasks: TaskReceipt["tasks"]) {
  const changes = tasks.filter(task => task.kind === "change" || !task.kind);
  const only = changes.length === 1 ? changes[0] : undefined;
  return only?.kind === "change" && !only.command && !only.evidenceIds && !only.targets?.length &&
    !only.directories?.length ? only.id : undefined;
}

/** An unscoped checklist can be restated verbatim in the contract. Only
 * credit the group as a whole after every required mutation is proven.
 * Never infer individual paths or decide authorization from prose. */
function sameContractGoals(tasks: TaskReceipt["tasks"], contract: RuntimeV2ExecutionContract) {
  const changes = contract.changes.filter(change => change.operation !== "preserve");
  if (tasks.length < 2 || tasks.length !== changes.length) return false;
  const goals = new Set(changes.map(change => change.change));
  return goals.size === changes.length && tasks.every(task => goals.delete(task.title));
}

/** Only one active inspection can own a batch of successful companion reads.
 * A later checklist may retain that evidence but cannot create it. */
function readProgress(state: TurnAggregateV1, list: TaskReceipt, { readCalls }: TaskSourceIndex) {
  const ownsBatch = (receipt: TaskReceipt, task: RuntimeV2TurnTaskItem, before: number) => {
    if (task.status !== "in_progress" || receipt.tasks.some(row => row !== task && row.status === "in_progress") ||
        typeof receipt.toolCallId !== "string" || !state.run || !isSameCanonicalRunIdentity(receipt.event.run, state.run.identity)) return false;
    const batch = state.events.find(event => event.type === "provider.responded" &&
      event.sequence < receipt.event.sequence && isSameCanonicalRunIdentity(event.run, receipt.event.run) &&
      event.result.toolCalls.some(call => call.id === receipt.toolCallId && call.name === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME));
    if (batch?.type !== "provider.responded") return false;
    const calls = batch.result.toolCalls.filter(call => call.id !== receipt.toolCallId);
    return calls.length > 0 && calls.every(call => {
      const sequence = readCalls.get(call.id);
      return call.name === "read_file" && sequence !== undefined && sequence > batch.sequence && sequence < before;
    });
  };
  const unbound = (task: RuntimeV2TurnTaskItem) =>
    !task.targets?.length && !task.directories?.length && !task.command && !task.evidenceIds;
  return (task: RuntimeV2TurnTaskItem) => {
    if (!unbound(task)) return false;
    if (task.status === "in_progress") {
      return (task.kind === "inspect" || (!task.kind && /^(?:read\b|inspect\b|review\b|读取|查看|检查|审阅)/i.test(task.title))) &&
        ownsBatch(list, task, Infinity);
    }
    if (task.kind !== "inspect" || task.status !== "completed") return false;
    let before = list.event.sequence;
    for (const prior of turnTaskReceipts(state, before)) {
      if (!isSameCanonicalRunIdentity(prior.event.run, list.event.run)) break;
      const row = prior.tasks.find(item => item.id === task.id);
      if (!row || row.title !== task.title || row.kind !== task.kind || !unbound(row)) break;
      if (row.status !== "completed") return ownsBatch(prior, row, before);
      before = prior.event.sequence;
    }
    return false;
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
    const outstanding = unresolvedDirectChecks(state).filter(item => isBuild(item.command));
    if (outstanding.length) return outstanding.some(item => !item.needsCoverage) ? "failed" : "needs_attention";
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
    const outstanding = unresolvedDirectChecks(state);
    if (outstanding.length) return outstanding.some(item => !item.needsCoverage) ? "failed" : "needs_attention";
    const lastCheck = [...state.events].reverse().find(event => isRuntimeV2ValidationAttempt(event) &&
      event.sequence > (latestMutation ?? -1));
    if (lastCheck?.type === "validation.completed" && !lastCheck.passed) return "failed";
  }
  return running ? "in_progress" : "pending";
}

export function projectExecutionTasks(
  state: TurnAggregateV1, list: TaskReceipt, sources = taskSourceIndex(state), inferred = subagentReadCandidates(state, list),
): RuntimeV2TurnTaskItem[] {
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
  const currentContract = contract && state.run && isSameCanonicalRunIdentity(list.event.run, state.run.identity);
  const whole = currentContract ? wholeContractTask(list.tasks) : undefined;
  // A single general check of the whole change cannot be discharged by
  // matching one word in its title against one of the required checks.
  const changes = list.tasks.filter(task => task.kind === "change" && task.status !== "skipped");
  const finalChecks = currentContract && contract.validations.length && changes.length ? list.tasks.filter(task =>
    task.kind === "verify" && task.status !== "skipped" &&
    changes.every(change => task.depends_on?.includes(change.id))) : [];
  const groupApplied = currentContract && required.size > 0 && !coverage.pendingTargets.length &&
    finalChecks.length === 1 && sameContractGoals(changes, contract);
  const legacy = list.tasks.map(task => legacyChangeTarget(task, targets));
  const commandStatus = state.run && isSameCanonicalRunIdentity(list.event.run, state.run.identity)
    ? commandTaskProgress(state, list.tasks, list.event.sequence) : undefined;
  const running = state.run?.status === "running";
  const succeeded = state.terminalOutcome?.resultKind === "success";
  const candidates: number[] = [];
  const inspections = new Map<string, ReturnType<typeof inspectionCoverage>>();
  const rows = list.tasks.map((task, index): RuntimeV2TurnTaskItem => {
    if (task.status === "skipped") return task;
    const reportedIssue = task.status === "failed" || task.status === "blocked";
    if (task.kind === "inspect" && (task.targets?.length || task.directories?.length)) {
      const observed = inspectionCoverage(task, sources);
      inspections.set(task.id, observed);
      if (observed.complete) return { ...task, status: "completed" };
      if (reportedIssue) return task;
      if (observed.inspected) return { ...task, status: "partial" };
      return { ...task, status: task.status === "in_progress" ? "in_progress" : "pending" };
    }
    if (inspected(task)) return { ...task, status: "completed" };
    if (task.evidenceIds && !commandStatus) return { ...task, status: "needs_attention" };
    if (finalChecks.length === 1 && task === finalChecks[0] && !task.command && !task.evidenceIds &&
        !task.targets?.length && !legacyTaskNamesCommand(task.title) && !reportedIssue && task.status !== "canceled") {
      return { ...task, status: coverage.pendingTargets.length ? "pending" :
        taskVerificationStatus(state, "verify", coverage.latestMutationSequence) };
    }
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
    const paths = task.id === whole && required.size ? [...required] : taskChangeTargets(task) ??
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
    if (paths.some(path => targets.some(t => sameRuntimeV2File(path, t, state.turn.workspaceKey)))) candidates.push(index);
    return { ...task, status: task.status === "in_progress" ? "in_progress" : "pending" };
  });
  const evidence = { sources, delivered, inspections, inferred };
  if (groupApplied) {
    // Check the original prerequisite graph before crediting the group.
    // The final projection also updates checks that depend on that group.
    const prior = rows.slice();
    projectTaskDependencies(prior, list.tasks, evidence);
    if (readySharedInspections(list.tasks, prior)) {
      for (const [i, row] of rows.entries()) {
        if (row.kind === "change") rows[i] = { ...row, status: succeeded ? "completed" : "applied" };
      }
    }
  }
  projectTaskDependencies(rows, list.tasks, evidence);
  // Keep a started edit with its owner. Promoting the next untouched row
  // during this batch would hand the parent's remaining files to a child.
  if (running && !rows.some(isActiveTurnTask)) {
    const next = candidates.find(index => rows[index]!.dependencyState !== "blocked");
    if (next !== undefined) rows[next] = { ...rows[next]!, status: "in_progress" };
  }
  return rows;
}
