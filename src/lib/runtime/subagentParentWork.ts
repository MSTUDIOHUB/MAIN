import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import type { TurnAggregateV1 } from "./aggregate";
import { automaticSubagentWork } from "./automaticSubagents";
import type { RuntimeV2Command, RuntimeV2SubagentJob } from "./contracts";
import { deriveRuntimeV2ExecutionContract, runtimeV2ExecutionContractMutationTargets } from "./executionContract";
import { sameRuntimeV2File } from "./fileIdentity";
import { areRuntimeV2SubagentWriteScopesDisjoint, runtimeV2JobMatchesSchedule } from "./subagents";
import { runtimeV2ParentProgressReceipts } from "./subagentProgress";
import { projectExecutionTasks } from "./turnTaskEvidence";
import { latestTurnTaskReceipt, type RuntimeV2TurnTaskItem } from "./turnTaskReceipt";
import { taskSourceIndex } from "./turnTaskTargets";

const open = (task: RuntimeV2TurnTaskItem) => task.status === "pending" || task.status === "in_progress";
const paths = (task: RuntimeV2TurnTaskItem) => [...(task.targets ?? []), ...(task.directories ?? [])];

/** Without a checklist, keep the independent source chosen at review
 * admission. Re-evaluate it against current reads before suggesting it or
 * deferring a wait. Neither a path nor the review grants edit permission. */
function reviewParentTask(
  state: TurnAggregateV1, schedules: ReadonlyMap<RuntimeV2SubagentJob, RuntimeV2Command>,
  assigned: readonly string[],
) {
  if (state.workPlan || state.sealedWorkPlan || deriveRuntimeV2ExecutionContract(state) ||
      (state.phase !== "observing" && state.phase !== "acting")) return;
  const { currentRunReads, currentReads } = taskSourceIndex(state);
  let owner: string | undefined;
  for (const [job, command] of schedules) {
    const { parentPaths, reviewVersions } = command.payload;
    if (!Array.isArray(parentPaths) || !parentPaths.length || !Array.isArray(reviewVersions)) return;
    const current = (path: unknown): path is string =>
      typeof path === "string" && currentRunReads.has(path) &&
      reviewVersions.some(item => item?.path === path && item.version === currentReads.get(path));
    if (!job.allowedPaths.every(current) || !parentPaths.every(current) ||
        !areRuntimeV2SubagentWriteScopesDisjoint(parentPaths, assigned)) return;
    owner ??= parentPaths[0];
    if (!parentPaths.includes(owner)) return;
  }
  if (owner) return { id: owner, title: state.strategy === "execute"
    ? "Advance the requested change using the available evidence"
    : "Assess the evidence for the requested answer" };
}

/** Handoffs already have their own evidence anchors. Point to newly
 * delivered reports once when other reviews are still running. */
export function newReviewPaths(state: TurnAggregateV1, jobs: readonly RuntimeV2SubagentJob[]) {
  const run = state.run?.identity;
  if (!run) return [];
  const delivered = new Set<string>();
  for (let i = state.events.length - 1; i >= 0; i--) {
    const event = state.events[i]!;
    if (event.type === "command.scheduled" && event.command.kind === "request_model" &&
        isSameCanonicalRunIdentity(event.command.run, run)) break;
    if (event.type !== "subagent.handoff_delivered" || !isSameCanonicalRunIdentity(event.run, run)) continue;
    const job = jobs.find(item => item.id === event.jobId);
    if (job?.status === "completed" && job.accessMode === "read" && job.proactiveKey && !job.sourceToolCallId) {
      for (const path of job.allowedPaths) delivered.add(path);
    }
  }
  return [...delivered];
}

/** A checklist is a source of suggestions only. Never turn it into an edit
 * grant, a mandatory read, or a condition for accepting the next wait. */
export function independentParentTask(
  state: TurnAggregateV1,
  active: readonly RuntimeV2SubagentJob[],
  requested: readonly RuntimeV2SubagentJob[],
): Pick<RuntimeV2TurnTaskItem, "id" | "title"> | undefined {
  const run = state.run?.identity;
  const restrictions = new Set([...(state.objective.capabilityRestrictions ?? []),
    ...(state.objective.approvalRequiredCapabilities ?? [])]);
  if (!run || state.subagentRequirement === "required" ||
    !(state.strategy === "analyze" || state.strategy === "execute" ||
      state.strategy === "plan" && state.workPlan?.status === "approved") ||
    restrictions.has("workspace_read") || !requested.length ||
    requested.some(job => job.scheduleOrigin || job.closedAt != null) ||
    active.some(job => !job.allowedPaths.length)) return;

  // The durable job ID survives handle aliases, rephrased dependencies,
  // checklist changes and checkpoint replay. A confirmed wait always wins.
  const ids = new Set(requested.map(job => job.id));
  const automatic = new Set<string>();
  const reviews = new Map<RuntimeV2SubagentJob, RuntimeV2Command>();
  let dispatched = Infinity;
  for (const event of state.events) {
    if (event.type === "command.scheduled" && isSameCanonicalRunIdentity(event.command.run, run)) {
      if (event.command.kind === "schedule_subagents") {
        for (const job of requested) {
          if (!runtimeV2JobMatchesSchedule(job, event.command)) continue;
          if (event.command.payload.automaticTaskKey) automatic.add(job.id);
          if (event.command.payload.automaticReviewKey) reviews.set(job, event.command);
        }
      }
      const { deferredJobIds, parentTask, activeSubagents } = event.command.payload;
      if (event.command.kind === "join_subagents" && Array.isArray(deferredJobIds) &&
        deferredJobIds.some(id => ids.has(id))) return;
      // A suggestion in a previous request need not be sent on every tick.
      // The explicit wait still gets its own single nonblocking receipt.
      if (!state.pendingToolCalls.length && event.command.kind === "request_model" && parentTask &&
        Array.isArray(activeSubagents) && activeSubagents.some(job => ids.has(job.id))) return;
    }
    if (event.type === "subagents.scheduled" && isSameCanonicalRunIdentity(event.run, run) &&
      event.jobs.some(job => ids.has(job.id))) dispatched = Math.min(dispatched, event.sequence);
  }
  if (!Number.isFinite(dispatched)) return;
  for (const { scheduled } of runtimeV2ParentProgressReceipts(state)) {
    if (scheduled.sequence > dispatched && isSameCanonicalRunIdentity(scheduled.command.run, run)) return;
  }

  if (automatic.size === ids.size) {
    const { parent } = automaticSubagentWork(state, active);
    if (!parent || parent.change && restrictions.has("workspace_write")) return;
    return { id: parent.id ?? parent.paths[0]!, title: parent.title };
  }
  // Existing provider-issued optional read jobs retain checklist guidance.
  // A manual writer may have a different dependency agreement with its owner.
  if (state.strategy === "plan" || requested.some(job =>
    !job.proactiveKey || job.accessMode === "write" || job.taskKind === "implement")) return;
  const list = latestTurnTaskReceipt(state);
  const assigned = active.flatMap(job => job.allowedPaths);
  if (!list && reviews.size === requested.length && (state.strategy === "analyze" ||
      state.objective.completionRequirement?.kind === "workspace_change" && !restrictions.has("workspace_write"))) {
    return reviewParentTask(state, reviews, assigned);
  }
  if (!list || !isSameCanonicalRunIdentity(list.event.run, run)) return;
  const tasks = projectExecutionTasks(state, list).filter((task, i) =>
    open(task) && open(list.tasks[i]!) && !task.command && !task.evidenceIds && task.dependencyState !== "blocked");
  const scoped = tasks.find(task => {
    const scope = paths(task);
    if (!areRuntimeV2SubagentWriteScopesDisjoint(scope, assigned)) return false;
    if (task.kind === "inspect") return true;
    if (task.kind !== "change" || state.strategy !== "execute" ||
      restrictions.has("workspace_write") ||
      state.objective.completionRequirement?.kind !== "workspace_change") return false;
    const contract = deriveRuntimeV2ExecutionContract(state);
    return !contract || scope.every(path => runtimeV2ExecutionContractMutationTargets(contract)
      .some(target => sameRuntimeV2File(path, target, state.turn.workspaceKey)));
  });
  // A pathless inspection can be another question on the same project.
  // Suggest it only when a separate checklist item accounts for each child.
  const candidate = scoped ?? (active.every(job => tasks.some(task =>
    task.kind === "inspect" && paths(task).length &&
    !areRuntimeV2SubagentWriteScopesDisjoint(paths(task), job.allowedPaths)))
    ? tasks.find(task => task.kind === "inspect" && !paths(task).length && task.status === "pending")
    : undefined);
  if (candidate) return { id: candidate.id, title: candidate.title };
}
