import { areRuntimeV2SubagentWriteScopesDisjoint } from "./subagents";
import { deriveRuntimeV2ExecutionContract, normalizeContractTarget } from "./executionContract";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import type { TurnAggregateV1 } from "./aggregate";
import { sameRuntimeV2File } from "./fileIdentity";
import { latestTurnTaskReceipt, type RuntimeV2TurnTaskItem } from "./turnTaskReceipt";
import { taskSourceIndex, type TaskSourceIndex } from "./turnTaskTargets";
import { userWriteDirectoryRejection } from "./userWriteDirectory";

/** Only named, current source files can be reviewed. Keep the first
 * branch local and split at the first differing path component. */
export function sharedInspectionGroups(inputs: readonly RuntimeV2TurnTaskItem[], sources: TaskSourceIndex) {
  const paths = [...new Set(inputs.flatMap(task => task.targets ?? []))]
    .filter(path => sources.currentRunReads.has(path));
  const parts = paths.map(path => path.split("/"));
  const depth = parts[0]?.findIndex((name, index) => parts.some(part => part[index] !== name));
  if (depth === undefined || depth < 0) return [];
  const groups = new Map<string, string[]>();
  for (const [i, path] of paths.entries()) {
    const root = parts[i]!.slice(0, depth + 1).join("/");
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root)!.push(path);
  }
  const goal = inputs.map(task => task.title).join(", ");
  return [...groups].map(([root, files]) => ({ title: `Review ${root} for ${goal}`, files }));
}

/** A local inspection can narrow the choices for the following change. It
 * never proves that any of its files need editing. */
function inspectionScope(tasks: readonly RuntimeV2TurnTaskItem[], index: number) {
  const prerequisites = tasks[index]?.depends_on;
  if (prerequisites?.length) {
    return tasks.filter(item => prerequisites.includes(item.id) && item.kind === "inspect" && item.status !== "skipped")
      .flatMap(({ targets = [], directories = [] }) => [...targets, ...directories]);
  }
  const paths: string[] = [];
  for (let i = index - 1; i >= 0 && tasks[i].kind === "inspect"; i--) {
    const { status, targets = [], directories = [] } = tasks[i];
    if (status !== "skipped") paths.push(...targets, ...directories);
  }
  return paths;
}

/** Read-only hints for unscoped checklist items. Never create write authority. */
export function subagentReadCandidates(state: TurnAggregateV1, list = latestTurnTaskReceipt(state)) {
  const candidates = new Map<string, string[]>();
  if (state.strategy !== "execute" || state.run?.status !== "running") return candidates;
  if (!list || !isSameCanonicalRunIdentity(list.event.run, state.run.identity)) return candidates;
  const missing = list.tasks.flatMap((task, index) =>
    task.kind === "change" && !task.command && !task.targets?.length &&
    (task.status === "pending" || task.status === "in_progress")
      ? [{ id: task.id, scope: inspectionScope(list.tasks, index) }] : []);
  if (!missing.length) return candidates;

  const { currentRunReads } = taskSourceIndex(state);
  const claimed = list.tasks.flatMap(t => t.kind === "inspect" ? [] : t.targets ?? []);
  const contract = deriveRuntimeV2ExecutionContract(state);
  for (const path of currentRunReads) {
    if (normalizeContractTarget(path) !== path || claimed.some(target => !areRuntimeV2SubagentWriteScopesDisjoint([target], [path])) ||
        userWriteDirectoryRejection(state, [path])) continue;
    if (contract && !contract.changes.some(change => change.operation === "modify" &&
        change.targets.some(target => sameRuntimeV2File(target, path, state.turn.workspaceKey)))) continue;
    // Do not guess between multiple unrelated tasks. Explicit targets in a
    // later checklist always take priority over these suggestions.
    const matches = missing.length === 1 && !missing[0].scope.length ? missing :
      missing.filter(item => item.scope.some(target => !areRuntimeV2SubagentWriteScopesDisjoint([target], [path])));
    if (matches.length !== 1) continue;
    const { id } = matches[0];
    if (!candidates.has(id)) candidates.set(id, []);
    candidates.get(id)!.push(path);
  }
  return candidates;
}
