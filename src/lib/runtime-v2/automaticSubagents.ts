import { sha256Hex } from "../sha256";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import type { SubagentCapacityPolicy, SubagentDelegationPreference } from "../subagents";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2SubagentJob } from "./contracts";
import { deriveRuntimeV2ExecutionContract, normalizeContractTarget } from "./executionContract";
import { directInterimCheckMutation } from "./executeEvidence";
import { runtimeV2PendingGuidance } from "./guidance";
import { delegableReadyStepsForAggregate, optionalImplementationScope, optionalImplementationTargets } from "./planSubagentAuthorization";
import { subagentReadCandidates } from "./subagentReadCandidates";
import { areRuntimeV2SubagentWriteScopesDisjoint as separate, runtimeV2SubagentScopeFits, runtimeV2SubagentsForCurrentRun } from "./subagents";
import { projectExecutionTasks, wholeContractTask } from "./turnTaskEvidence";
import { isActiveTurnTask } from "./turnTaskDependencies";
import { latestTurnTaskReceipt, pendingTurnTaskTargets, type RuntimeV2TurnTaskItem } from "./turnTaskReceipt";
import { taskSourceIndex } from "./turnTaskTargets";
import { runtimeV2DeliveredWorkspacePaths } from "./validationReceipt";

/** Registration may run ahead of the transport probe. Explicit provider
 * calls keep their original admission budget, including on checkpoint replay. */
export function subagentDispatchCapacity(
  policy: Pick<SubagentCapacityPolicy, "maxActiveRequests"> & Partial<Pick<SubagentCapacityPolicy, "maxConcurrentChildren">>,
  preference: SubagentDelegationPreference | undefined,
  requirement: TurnAggregateV1["subagentRequirement"],
) {
  return preference === "preferred" && requirement !== "required"
    ? policy.maxConcurrentChildren ?? policy.maxActiveRequests : policy.maxActiveRequests;
}

export function automaticSubagentWindow(state: TurnAggregateV1, capacity: number) {
  if (state.run?.status !== "running" || state.subagentRequirement === "required" ||
      state.pendingToolCalls.length || state.recovery.exhausted || runtimeV2PendingGuidance(state) ||
      state.objective.capabilityRestrictions?.includes("workspace_read") ||
      state.objective.approvalRequiredCapabilities?.includes("workspace_read") ||
      !Number.isSafeInteger(capacity) || capacity <= 0) return;
  const jobs = runtimeV2SubagentsForCurrentRun(state);
  const active = jobs.filter(job => job.status === "running" || job.status === "queued");
  if (active.length < capacity) return { run: state.run.identity, jobs, active };
}

type Work = { id?: string; title: string; paths: string[]; change: boolean; readOnly?: boolean; active?: boolean; expected?: string };
const open = (task: RuntimeV2TurnTaskItem) =>
  ["pending", "in_progress", "partial", "needs_attention"].includes(task.status);
const distinct = (paths: readonly string[]) => [...new Set(paths)].sort();

/** The first request (or an early review) can precede any known edit.
 * Explain how to record independent changes once the parent has sources
 * and an open change. This does not select targets or grant authority. */
export function needsImplementationScopeGuidance(state: TurnAggregateV1, capacity: number) {
  if (state.strategy !== "execute" || state.objective.completionRequirement?.kind !== "workspace_change" ||
      state.workPlan || state.sealedWorkPlan || state.objective.capabilityRestrictions?.includes("workspace_write") ||
      state.objective.approvalRequiredCapabilities?.includes("workspace_write")) return false;
  const window = automaticSubagentWindow(state, capacity);
  if (!window || window.active.length || state.events.some(event => event.type === "command.scheduled" &&
      event.command.kind === "request_model" && event.command.payload.explainImplementationScope === true &&
      isSameCanonicalRunIdentity(event.command.run, window.run))) return false;
  const list = latestTurnTaskReceipt(state);
  return !!list && isSameCanonicalRunIdentity(list.event.run, window.run) &&
    list.tasks.some(task => task.kind === "change" && open(task)) &&
    !deriveRuntimeV2ExecutionContract(state) && !runtimeV2DeliveredWorkspacePaths(state).length &&
    taskSourceIndex(state).currentRunReads.size > 1;
}

/** A checklist can describe a question but cannot authorize a write. Keep
 * shared files with the parent and use only the approved execution frontier. */
function branches(state: TurnAggregateV1, writable: ReturnType<typeof optionalImplementationTargets>): Work[] {
  const list = latestTurnTaskReceipt(state);
  const delivered = runtimeV2DeliveredWorkspacePaths(state);
  const scope = (paths: readonly string[]) => distinct(paths.filter(path =>
    normalizeContractTarget(path) === path && !/[,`'"\r\n]/.test(path) &&
    !delivered.some(done => !separate([path], [done]))));
  if (state.strategy === "plan") {
    // A later dependent step may modify the same path with the same operation.
    // Only the step currently on the approved frontier supplies instructions.
    return delegableReadyStepsForAggregate(state).flatMap(ready => {
      const step = state.sealedWorkPlan!.draft.steps[ready.stepIndex]!;
      const paths = scope(ready.targets.filter(path => writable.some(item =>
        item.target === path && item.operation === ready.operation)));
      return paths.length ? [{ title: step.change, paths, expected: step.expectedOutcome, change: true }] : [];
    });
  }
  const contract = deriveRuntimeV2ExecutionContract(state);
  const contractWork = () => (contract?.changes ?? []).flatMap(change => {
    if (change.operation === "preserve") return [];
    const paths = scope(change.targets);
    return paths.length ? [{ title: change.change, expected: change.expectedOutcome, paths, change: true }] : [];
  });
  // A progress-only checklist must not hide independent, authorized changes.
  // Once the checklist expresses a scope, prerequisite or stop, respect it.
  if (list && state.run && isSameCanonicalRunIdentity(list.event.run, state.run.identity) &&
      (!contract || list.tasks.some(task => !open(task) || task.depends_on?.length ||
        task.targets?.length || task.directories?.length || task.command || task.evidenceIds))) {
    const sources = taskSourceIndex(state);
    const inferred = subagentReadCandidates(state, list);
    const tasks = projectExecutionTasks(state, list, sources, inferred);
    const whole = contract && wholeContractTask(list.tasks);
    const items = tasks.flatMap((task, index): Work[] => {
      if (!open(task) || !open(list.tasks[index]!) || task.command || task.evidenceIds ||
          task.dependencyState === "blocked") return [];
      const change = task.kind === "change" && state.strategy === "execute";
      if (!change && task.kind && task.kind !== "inspect") return [];
      // An early checklist can predate the actual repair targets. Once the
      // prerequisites settle, retain each independent contract assignment,
      // including its operation and expected outcome. Partial inspections
      // remain read-only and cannot unlock the contract.
      if (change && task.id === whole && !task.dependencyState) {
        return contractWork().map(item => ({ ...item, id: task.id, active: isActiveTurnTask(task) }));
      }
      const paths = scope(task.targets ?? inferred.get(task.id) ?? []).filter(path => {
        if (task.kind === "inspect") return !sources.currentRunReads.has(path) && !sources.directories.has(path);
        // A sibling's unresolved dependency must not make a shared file
        // temporarily look exclusive to the first branch to become ready.
        return !change || !tasks.some(other => other !== task && other.kind === "change" &&
          other.status !== "skipped" && other.targets?.length && !separate([path], other.targets));
      });
      return paths.length ? [{ id: task.id, title: task.title, change, paths,
        active: isActiveTurnTask(task), readOnly: task.dependencyState === "read_only" || inferred.has(task.id) }] : [];
    });
    // A preliminary inspection of the same files isn't a second branch.
    const edits = items.filter(item => item.change).flatMap(item => item.paths);
    return items.map(item => item.change ? item : {
      ...item, paths: item.paths.filter(path => !edits.length || separate([path], edits)),
    }).filter(item => item.paths.length);
  }
  return contractWork();
}

/** Recompute the same independent parent assignment at dispatch and wait. */
export function automaticSubagentWork(state: TurnAggregateV1, active: readonly RuntimeV2SubagentJob[]) {
  const writable = optionalImplementationTargets(state);
  const work = branches(state, writable).filter(item => state.phase !== "validating" || item.change);
  const independent = work.map(item => ({
    ...item, paths: item.paths.filter(path => work.every(other => other === item ||
      separate([path], other.paths)) && active.every(job => separate([path], job.allowedPaths))),
  })).filter(item => item.paths.length);
  const parent = independent.find(item => item.active) ?? independent[0];
  return { writable, independent, parent };
}

/** Select the next job at the scheduler boundary. Each committed admission
 * changes occupancy, so a single decision loop fills as many independent
 * slots as are usable without a provider round trip between admissions. */
export function nextAutomaticSubagent(state: TurnAggregateV1, capacity: number, excludeCommand?: string) {
  const interim = state.phase === "validating" && !!directInterimCheckMutation(state) && pendingTurnTaskTargets(state).length > 0;
  if (!(state.phase === "observing" || state.phase === "acting" || interim) ||
      !(state.strategy === "analyze" || state.strategy === "execute" ||
        state.strategy === "plan" && state.workPlan?.status === "approved")) return;
  const window = automaticSubagentWindow(state, capacity);
  if (!window) return;
  const { run, jobs, active } = window;
  const attempts = state.events.flatMap(e => e.type === "command.scheduled" &&
    e.command.kind === "schedule_subagents" && e.command.idempotencyKey !== excludeCommand &&
    isSameCanonicalRunIdentity(e.command.run, run) && typeof e.command.payload.automaticTaskKey === "string"
    ? [e.command.payload] : []);
  const { writable, independent, parent } = automaticSubagentWork(state, active);
  if (!parent) return;
  const { currentRunReads, currentReads } = taskSourceIndex(state);
  for (const item of independent) {
    if (item === parent) continue;
    const paths = item.paths;
    const operation = writable.find(entry => entry.target === paths[0])?.operation;
    // Use contract / approved step data even if the checklist was rewritten.
    const assignment = operation && item.change && !item.readOnly && optionalImplementationScope(state, paths, operation);
    const write = !!assignment && (state.strategy === "plan" ||
      operation === "create" || paths.every(path => currentRunReads.has(path)));
    if (!runtimeV2SubagentScopeFits(paths, write) ||
        jobs.some(job => (!write || job.accessMode === "write" || job.status === "canceled") &&
          !separate(job.allowedPaths, paths))) continue;
    const key = sha256Hex(JSON.stringify([run.runId, run.attemptId, write ? operation : "read", paths]));
    // A rejected registration has no job. Remember the attempted paths as
    // well as the exact key, so splitting or reordering a checklist cannot
    // repeatedly launch the same operation. A later authorized edit remains
    // distinct from a preliminary read.
    if (attempts.some(attempt => {
      if (attempt.automaticTaskKey === key) return true;
      const args = attempt.arguments as Record<string, unknown> | undefined;
      return typeof args?.required_paths === "string" && args.access_mode === (write ? "write" : "read") &&
        !separate(args.required_paths.split("\n"), paths);
    })) continue;
    const criteria = assignment && assignment.map(entry => entry.assignment?.expectedOutcome).filter(Boolean).join("\n");
    return {
      automaticTaskKey: key,
      ...(item.readOnly ? { reviewVersions: paths.map(path => ({ path, version: currentReads.get(path)! })) } : {}),
      ...(write ? { optionalImplementation: true } : { proactiveKey: key }),
      arguments: {
        task_key: key, name: item.title, required_paths: paths.join("\n"),
        parent_work: parent.title,
        ...(write ? {
          task_kind: "implement", access_mode: "write", implementation_operation: operation,
          objective: item.title, implementation_plan: item.title,
          success_criteria: criteria || item.expected || item.title,
        } : {
          task_kind: "explore", access_mode: "read",
          objective: item.change ? "Investigate the required changes and risks for: " + item.title : item.title,
          success_criteria: "Report concrete findings with source citations for your scope. Leave edits and verification to the parent.",
        }),
      },
    };
  }
}
