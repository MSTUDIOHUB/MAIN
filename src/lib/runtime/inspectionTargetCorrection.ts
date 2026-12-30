import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import { normalizeValidationWorkspaceCwd } from "../validationContract";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2Event } from "./events";
import { runtimeV2ObservationDigest } from "./evidenceVersion";
import { normalizeContractTarget, scheduledCommandsByKey } from "./executionContract";
import { isRuntimeV2UnexecutedToolReceipt, runtimeV2ObservedWorkspaceVersions, runtimeV2ToolMayChangeWorkspace } from "./toolReceipt";
import type { RuntimeV2TurnTaskItem } from "./turnTaskTypes";
import { comparableMutationVersion, isRuntimeV2FileVersion, runtimeV2WorkspaceChangeReceipts } from "./validationReceipt";

type Receipt = Extract<RuntimeV2Event, { type: "tool.completed" }>;
type Checklist = { event: Receipt; tasks: RuntimeV2TurnTaskItem[] };
type Missing = { candidate?: string; version?: string };

const directory = (path: string) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
function stem(path: string) {
  const dot = path.lastIndexOf(".");
  return dot > path.lastIndexOf("/") + 1 && dot < path.length - 1 ? path.slice(0, dot) : undefined;
}
function presentVersion(version?: string | null) {
  return version && isRuntimeV2FileVersion(version) && !version.startsWith("deleted")
    ? comparableMutationVersion(version) : undefined;
}

/** list_directory returns an array, but its model text may be comma joined.
 * Reconstruct only a complete, digest-matching listing. In particular a
 * comma in a filename cannot split it into extra apparent observations. */
function listedFiles(event: Receipt, dir: string, workspace: string) {
  const text: unknown = event.modelContent;
  let entries: unknown = text;
  if (typeof text === "string") {
    try { entries = text.trimStart().startsWith("[") ? JSON.parse(text) : text.split(","); } catch { return []; }
  }
  if (!Array.isArray(entries) || !entries.every(item => typeof item === "string")) return [];
  const digest = runtimeV2ObservationDigest(entries);
  if (!event.evidence.some(item => item.kind === "source" && item.version === digest && item.target &&
      normalizeValidationWorkspaceCwd(item.target, workspace) === dir)) return [];
  const files: string[] = [];
  for (const entry of entries) {
    const path = normalizeValidationWorkspaceCwd(entry, workspace);
    if (!path || directory(path) !== dir || normalizeContractTarget(path) !== path) return [];
    if (!/[\\/]$/.test(entry)) files.push(path);
  }
  return files;
}

const inspect = (task: RuntimeV2TurnTaskItem) => task.kind === "inspect" && !task.command &&
  !["skipped", "failed", "blocked", "canceled"].includes(task.status);

/** Correct the inspection projection only. Never alter the submitted list,
 * execution contract, mutation targets, or the unsuccessful read receipt. */
export function correctedInspectionTasks(state: TurnAggregateV1, list: Checklist): RuntimeV2TurnTaskItem[] {
  const run = state.run?.identity;
  if (!run || !list.event.run || !isSameCanonicalRunIdentity(run, list.event.run) ||
      !list.tasks.some(task => inspect(task) && task.targets?.length) ||
      !state.events.some(e => e.type === "tool.completed" && e.failureReasonCode === "target_not_found")) return list.tasks;
  const workspace = state.turn.workspaceKey;
  const local = (value: unknown) => normalizeValidationWorkspaceCwd(value, workspace);
  const targets = new Set(list.tasks.filter(inspect).flatMap(task => (task.targets ?? []).map(local)));
  if (!targets.size) return list.tasks;
  const pending = new Map<string, Missing>();
  const commands = scheduledCommandsByKey(state);
  const writes = new Set(runtimeV2WorkspaceChangeReceipts(state));
  function observe(target: string, version: string | null, write = false) {
    const path = local(target);
    if (!path || path === ".") return;
    const current = presentVersion(version);
    for (const [original, proof] of pending) {
      if (path === proof.candidate && current) {
        // A committed edit preserves the historical inspection. Current
        // reads and delivery still gate dependencies in projectTaskDependencies.
        if (write && proof.version) proof.version = current;
        else if (proof.version !== current) delete proof.version;
        continue;
      }
      if (stem(original) === stem(path) || original.startsWith(path + "/")) pending.delete(original);
    }
  }
  for (const e of state.events) {
    if (e.type === "observation.recorded" && e.evidence.kind === "source" && isRuntimeV2FileVersion(e.evidence.version)) {
      observe(e.evidence.target, e.evidence.version);
    }
    if (e.type !== "tool.completed" && e.type !== "subagent.completed") continue;
    if (writes.has(e)) for (const item of e.evidence) if (item.kind === "mutation") observe(item.target, item.version, true);
    if (e.type !== "tool.completed" || e.receiptOrigin === "replayed" || isRuntimeV2UnexecutedToolReceipt(e)) continue;
    const cmd = commands.get(e.idempotencyKey);
    if (runtimeV2ToolMayChangeWorkspace(cmd, e)) {
      for (const [original, proof] of pending) {
        if (!proof.version || !e.verifiedUnchangedWorkspaceVersions?.some(item =>
          local(item.target) === proof.candidate && comparableMutationVersion(item.version) === proof.version)) pending.delete(original);
      }
    }
    for (const item of runtimeV2ObservedWorkspaceVersions(e)) observe(item.target, item.version);
    if (cmd?.kind !== "execute_tool" || !cmd.run || !e.run || !isSameCanonicalRunIdentity(e.run, run) ||
        !isSameCanonicalRunIdentity(cmd.run, run) || cmd.payload.reusedReadReceiptDigest) continue;
    const { toolName } = cmd.payload;
    const path = local((cmd.payload.arguments as { path?: string } | undefined)?.path);
    if (!path) continue;
    if (toolName === "list_directory" && pending.size) {
      const files = e.status === "succeeded" ? listedFiles(e, path, workspace) : [];
      for (const [original, proof] of pending) {
        if (directory(original) !== path) continue;
        const matches = files.filter(file => stem(file) === stem(original));
        const candidate = matches.length === 1 && !targets.has(matches[0]) ? matches[0] : undefined;
        if (matches.includes(original) || proof.candidate && candidate !== proof.candidate) pending.delete(original);
        else if (candidate) proof.candidate = candidate;
      }
    } else if (toolName === "read_file" && stem(path)) {
      if (targets.has(path) && e.status === "failed" && e.failureReasonCode === "target_not_found" &&
          ![...targets].some(other => other && other !== path && stem(other) === stem(path))) {
        if (!pending.has(path)) pending.set(path, {});
        continue;
      }
      for (const [original, proof] of pending) {
        if (stem(original) !== stem(path)) continue;
        const version = presentVersion(e.evidence.find(item => item.kind === "source" && local(item.target) === path)?.version);
        if (path === proof.candidate && e.status === "succeeded" && version) proof.version = version;
        else if (path === original || path === proof.candidate || e.status === "succeeded") pending.delete(original);
      }
    }
  }
  return list.tasks.map(task => {
    if (!inspect(task) || !task.targets) return task;
    const paths = task.targets.map(path => {
      const proof = pending.get(local(path) || "");
      return proof?.version && proof.candidate || path;
    });
    return new Set(paths).size === paths.length && paths.some((path, i) => path !== task.targets![i])
      ? { ...task, targets: paths } : task;
  });
}
