import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import type { TurnAggregateV1 } from "./aggregate";
import { automaticSubagentWork } from "./automaticSubagents";
import type { RuntimeV2SubagentJob } from "./contracts";
import { deriveRuntimeV2ExecutionContract, runtimeV2ExecutionContractMutationTargets } from "./executionContract";
import { sameRuntimeV2File } from "./fileIdentity";
import { areRuntimeV2SubagentWriteScopesDisjoint, runtimeV2JobMatchesSchedule } from "./subagents";
import { runtimeV2ParentProgressReceipts } from "./subagentProgress";
import { projectExecutionTasks } from "./turnTaskEvidence";
import { latestTurnTaskReceipt, type RuntimeV2TurnTaskItem } from "./turnTaskReceipt";

const open = (task: RuntimeV2TurnTaskItem) => task.status === "pending" || task.status === "in_progress";
const paths = (task: RuntimeV2TurnTaskItem) => [...(task.targets ?? []), ...(task.directories ?? [])];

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
  let dispatched = Infinity;
  for (const event of state.events) {
    if (event.type === "command.scheduled" && isSameCanonicalRunIdentity(event.command.run, run)) {
      if (event.command.kind === "schedule_subagents" && event.command.payload.automaticTaskKey) {
        for (const job of requested) {
          if (runtimeV2JobMatchesSchedule(job, event.command)) automatic.add(job.id);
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
  if (!list || !isSameCanonicalRunIdentity(list.event.run, run)) return;
  const assigned = active.flatMap(job => job.allowedPaths);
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
