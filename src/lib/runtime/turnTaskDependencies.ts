import type { inspectionCoverage, TaskSourceIndex } from "./turnTaskTargets";
import type { RuntimeV2TurnTaskItem as Task } from "./turnTaskTypes";

const stopped = (task: Task) => ["blocked", "failed", "skipped", "canceled"].includes(task.status);
const settled = (task: Task) => ["completed", "applied", "no_change"].includes(task.status);

export function isActiveTurnTask(task: Task) {
  return task.dependencyState !== "blocked" &&
    (task.status === "in_progress" || task.kind === "change" && task.status === "partial");
}

/** A common inspection can unlock independent contract assignments, but
 * cannot prove which change owns which file. Keep explicit stops intact. */
export function readySharedInspections(submitted: readonly Task[], projected: readonly Task[]) {
  const changes = projected.filter(task => task.kind === "change");
  const ids = new Set(changes[0]?.depends_on);
  if (changes.length < 2 || !ids.size) return;
  const unbound = (task: Task) =>
    (task.status === "pending" || task.status === "in_progress") &&
    !task.command && !task.evidenceIds && !task.targets?.length && !task.directories?.length;
  if (submitted.some(task => !task.kind || task.kind === "change" && !unbound(task)) ||
      changes.some(task => !unbound(task) || task.dependencyState ||
        task.depends_on?.length !== ids.size || !task.depends_on.every(id => ids.has(id)))) return;
  const inputs = projected.filter(task => ids.has(task.id));
  if (inputs.length !== ids.size || inputs.some(task => task.kind !== "inspect" ||
      task.status !== "completed" || task.command || task.evidenceIds || !task.targets?.length)) return;
  return inputs;
}

interface Evidence {
  sources: TaskSourceIndex;
  delivered: ReadonlySet<string>;
  inspections: ReadonlyMap<string, ReturnType<typeof inspectionCoverage>>;
  inferred: ReadonlyMap<string, readonly string[]>;
}

/** An open directory has no finite completion proof. A dependent investigation
 * can still be bounded by current source receipts for its own files. */
function taskDependencyState(task: Task, prior: ReadonlyMap<string, Task>, evidence: Evidence): Task["dependencyState"] {
  const { sources, inspections, delivered, inferred } = evidence;
  const targets = (task.targets ?? inferred.get(task.id) ?? []).filter(path => !delivered.has(path));
  const scopes: string[] = [];
  const files = new Set<string>();
  for (const id of task.depends_on ?? []) {
    const dependency = prior.get(id);
    if (!dependency || stopped(dependency) || dependency.dependencyState === "blocked") return "blocked";
    const inspection = inspections.get(id);
    if (!inspection) {
      if (!settled(dependency)) return "blocked";
      continue;
    }
    // A real edit settles this branch even though the pre-edit source is
    // now stale. It cannot settle a different required edit or check.
    if (task.kind === "change" && settled(task)) continue;
    for (const path of inspection.fileTargets) {
      if (!sources.currentRunReads.has(path) && !delivered.has(path)) return "blocked";
      files.add(path);
    }
    if (settled(dependency)) continue;
    const { openScopes } = inspection;
    if (dependency.status !== "partial" || dependency.command || inspection.unread.length ||
        !targets.some(path => openScopes.some(scope => path.startsWith(scope + "/")))) return "blocked";
    scopes.push(...openScopes);
  }
  if (!scopes.length) return;
  if (task.kind !== "change" || task.command || !targets.length ||
      !targets.every(path => sources.currentRunReads.has(path) &&
        (files.has(path) || scopes.some(scope => path.startsWith(scope + "/"))))) return "blocked";
  return "read_only";
}

/** The receipt parser admits earlier IDs only. Carry unsatisfied edges and
 * explicit stops through that order without rewriting factual completions. */
export function projectTaskDependencies(rows: Task[], submitted: readonly Task[], evidence: Evidence) {
  const prior = new Map<string, Task>();
  for (const [index, row] of rows.entries()) {
    const original = submitted[index]!;
    const dependencyState = row.depends_on?.length ? taskDependencyState(row, prior, evidence) : undefined;
    // A baseline diagnostic can match the title of a future check. Its exit
    // belongs to the command ledger, not to a step whose inputs do not exist
    // yet. Keep explicit stops and receipts bound by command or evidence ID.
    if (!stopped(original) && (row.kind === "verify" || row.kind === "compile") &&
        !row.command && !row.evidenceIds && dependencyState === "blocked") {
      const waiting = { ...row, status: "pending", dependencyState: "blocked" } as const;
      rows[index] = waiting;
      prior.set(row.id, waiting);
      continue;
    }
    if (stopped(original) || stopped(row)) {
      prior.set(row.id, stopped(original) ? original : row);
      continue;
    }
    const projected: Task = dependencyState ? {
      ...row, dependencyState,
      status: dependencyState === "blocked" && row.status === "in_progress" ? "pending" : row.status,
    } : row;
    prior.set(row.id, projected);
    if (!settled(row)) rows[index] = projected;
  }
}
