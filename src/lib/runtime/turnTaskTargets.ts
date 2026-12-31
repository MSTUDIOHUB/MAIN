import type { TurnAggregateV1 } from "./aggregate";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import { scheduledCommandsByKey } from "./executionContract";
import { normalizeRuntimeV2FileIdentity as identity } from "./fileIdentity";
import type { RuntimeV2TurnTaskItem } from "./turnTaskTypes";
import { comparableMutationVersion, isRuntimeV2FileVersion, runtimeV2WorkspaceChangeReceipts } from "./validationReceipt";
import { isRuntimeV2UnexecutedToolReceipt, runtimeV2ObservedWorkspaceVersions, runtimeV2ToolMayChangeWorkspace } from "./toolReceipt";

const byState = new WeakMap<TurnAggregateV1, ReturnType<typeof buildSourceIndex>>();
export function taskSourceIndex(state: TurnAggregateV1) {
  const existing = byState.get(state);
  if (existing) return existing;
  const index = buildSourceIndex(state);
  byState.set(state, index);
  return index;
}

/** Only a versioned, successful source receipt is a file read. Listing a
 * directory proves that it exists, never that all of its contents were read. */
function buildSourceIndex(state: TurnAggregateV1) {
  const workspace = state.turn.workspaceKey;
  const sources = new Set<string>();
  const directories = new Map<string, number>();
  const readCalls = new Map<string, number>();
  const commands = scheduledCommandsByKey(state);
  // Historical inspection remains true after an edit, but an unchanged
  // decision is valid only for the latest observed version of that file.
  const currentReads = new Map<string, string>();
  // Narrower than historical inspection coverage. Only the current attempt's
  // own, still current file reads can supply evidence for a subagent.
  const currentRunReads = new Set<string>();
  // A handed-off, versioned file window counts towards a named inspection.
  // Keep it out of parent source coverage, no_change, leases and redispatch.
  const reportedReads = new Map<string, string>();
  const deliveries = new Map<string, readonly string[]>();
  if (state.run && state.subagents?.length) {
    for (const event of state.events) {
      if (event.type === "subagent.handoff_delivered" && isSameCanonicalRunIdentity(event.run, state.run.identity)) {
        deliveries.set(event.jobId, event.evidenceIds);
      }
    }
  }
  const writes = new Set(runtimeV2WorkspaceChangeReceipts(state));
  const observe = (target: string, version: string | null) => {
    const path = identity(target, workspace);
    if (path && reportedReads.get(path) !== comparableMutationVersion(version)) reportedReads.delete(path);
    if (path && currentReads.get(path) !== comparableMutationVersion(version)) {
      currentReads.delete(path);
      currentRunReads.delete(path);
    }
  };
  for (const event of state.events) {
    if (event.type === "subagent.completed" && event.status === "completed" && state.run &&
        isSameCanonicalRunIdentity(event.run, state.run.identity) && deliveries.has(event.jobId)) {
      const ids = deliveries.get(event.jobId)!;
      for (const item of event.evidence) {
        if (item.kind !== "subagent" || !ids.includes(item.id) || !isRuntimeV2FileVersion(item.childReadVersion ?? null)) continue;
        const path = identity(item.target, workspace);
        const version = comparableMutationVersion(item.childReadVersion);
        if (path && version && version !== "deleted") reportedReads.set(path, version);
      }
    }
    if (event.type === "observation.recorded" && event.evidence.kind === "source" &&
        isRuntimeV2FileVersion(event.evidence.version)) observe(event.evidence.target, event.evidence.version);
    if ((event.type === "tool.completed" || event.type === "subagent.completed") && writes.has(event)) {
      for (const item of event.evidence) if (item.kind === "mutation") observe(item.target, item.version);
    }
    if (event.type !== "tool.completed" || event.receiptOrigin === "replayed" || isRuntimeV2UnexecutedToolReceipt(event)) continue;
    const command = commands.get(event.idempotencyKey);
    if (currentRunReads.size && runtimeV2ToolMayChangeWorkspace(command, event)) {
      const unchanged = new Map(event.verifiedUnchangedWorkspaceVersions?.map(item =>
        [identity(item.target, workspace), comparableMutationVersion(item.version)]));
      for (const path of currentRunReads) {
        if (unchanged.get(path) !== currentReads.get(path)) currentRunReads.delete(path);
      }
    }
    for (const item of runtimeV2ObservedWorkspaceVersions(event)) observe(item.target, item.version);
    if (event.status !== "succeeded") continue;
    const payload = command?.payload;
    if (payload?.toolName !== "read_file" && payload?.toolName !== "list_directory") continue;
    const path = identity((payload.arguments as { path?: string } | undefined)?.path, workspace);
    if (!path) continue;
    if (payload.toolName === "list_directory") {
      if (!directories.has(path)) directories.set(path, 0);
      continue;
    }
    const read = event.evidence.find(item => item.kind === "source" && isRuntimeV2FileVersion(item.version) &&
      identity(item.target, workspace) === path);
    const version = comparableMutationVersion(read?.version);
    if (!version) continue;
    observe(path, version);
    if (version === "deleted") continue;
    currentReads.set(path, version);
    if (state.run && command?.run && isSameCanonicalRunIdentity(event.run, state.run.identity) &&
        isSameCanonicalRunIdentity(command.run, event.run) && typeof payload.toolCallId === "string") {
      readCalls.set(payload.toolCallId, event.sequence);
      if (command.kind === "execute_tool") currentRunReads.add(path);
    }
    if (sources.has(path)) continue;
    sources.add(path);
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      const prefix = path.slice(0, i);
      directories.set(prefix, (directories.get(prefix) || 0) + 1);
    }
  }
  return { sources, currentReads, currentRunReads, reportedReads, directories, readCalls };
}

export type TaskSourceIndex = ReturnType<typeof taskSourceIndex>;
export function inspectionCoverage(task: RuntimeV2TurnTaskItem, index: TaskSourceIndex) {
  const fileTargets = new Set<string>();
  const scopes = new Set(task.directories);
  for (const path of task.targets ?? []) {
    if (index.directories.has(path) && !index.sources.has(path)) scopes.add(path);
    else fileTargets.add(path);
  }
  const inspected = (path: string) => index.sources.has(path) || index.reportedReads.has(path);
  const unread = [...fileTargets].filter(path => !inspected(path));
  const openScopes: string[] = [];
  const inspectedFiles = new Set([...fileTargets].filter(inspected));
  for (const path of scopes) {
    const prefix = path + "/";
    // A finite scope is the named files in that directory. An open scope
    // cannot be proved complete by an edit, a directory listing or a sample.
    if (![...fileTargets].some(file => file.startsWith(prefix))) openScopes.push(path);
    if (index.directories.get(path)) {
      for (const file of index.sources) if (file.startsWith(prefix)) inspectedFiles.add(file);
    }
  }
  return {
    fileTargets, unread, openScopes, inspected: inspectedFiles.size,
    complete: !!fileTargets.size && !unread.length && !openScopes.length,
  };
}

/** A reason can explain a decision but cannot excuse a missing required
 * mutation. This result only retires the advisory checklist item. */
export function verifiedNoChange(task: RuntimeV2TurnTaskItem, index: TaskSourceIndex,
  delivered: ReadonlySet<string>, required: ReadonlySet<string>) {
  return task.status === "no_change" && !!task.reason && task.kind === "change" &&
    !!task.targets?.length && task.targets.every(path => index.currentReads.has(path) && !delivered.has(path) && !required.has(path));
}
