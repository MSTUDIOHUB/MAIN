import type { Session, SessionRuntimeSnapshot, SessionRuntimeState } from "./useAppStore";
import { isSessionMemberOf, type SessionAssignment, type SessionCollaboration, type SessionMember } from "../lib/sessionCollaboration";
import { parseSessionRuntimeKey, resolveSessionRuntimeKey } from "../lib/sessionTypes";

export type SessionWithAssignment = Session & { collaborationMember: SessionMember };
export type MemberSelection = { workspace: string; sessionId: number; epoch: string };

export function collaborationGroups(workspace: string, sessions: Session[]) {
  const parents = sessions.filter(s => !s.collaborationMember);
  const byId = new Map(parents.map(s => [s.id, s]));
  const groups = new Map<number, SessionWithAssignment[]>();
  for (const record of sessions) {
    const link = record.collaborationMember;
    if (!link?.parent || !link.batchId || !record.planLifecycleEpoch || !Array.isArray(link.targets)) continue;
    const id = parseSessionRuntimeKey(link.parent.sessionKey)?.sessionId;
    const owner = id && byId.get(id);
    if (!owner || !isSessionMemberOf(link, workspace, owner.id, owner.planLifecycleEpoch)) continue;
    const group = groups.get(owner.id) ?? [];
    group.push(record as SessionWithAssignment);
    groups.set(owner.id, group);
  }
  for (const group of groups.values()) group.sort((a, b) => {
    const first = a.collaborationMember;
    const second = b.collaborationMember;
    return second.startedAt - first.startedAt || second.batchId.localeCompare(first.batchId) ||
      first.position - second.position || first.attempt - second.attempt || a.id - b.id;
  });
  return { parents, groups };
}

/** One entry per original batch, including continuations in a new turn. */
export function latestCollaborationBatches(turns?: SessionRuntimeSnapshot["conversationTurns"]) {
  const batches = new Map<string, SessionCollaboration>();
  for (const turn of turns ?? []) if (turn.collaboration) batches.set(turn.collaboration.id, turn.collaboration);
  return batches;
}

export function findAssignment(member: SessionWithAssignment, batch?: SessionCollaboration) {
  const link = member.collaborationMember;
  return batch?.id === link.batchId ? batch.assignments.find(a =>
    a.taskId === link.taskId && a.attempt === link.attempt && (!a.member ||
      (a.member.sessionId === member.id && a.member.sessionEpoch === member.planLifecycleEpoch &&
        a.member.turnId === member.managedDispatch?.turnId))) : undefined;
}

export function resolveMemberSelection(records: Session[], selection: MemberSelection) {
  const child = records.find(r => r.id === selection.sessionId && r.planLifecycleEpoch === selection.epoch);
  const link = child?.collaborationMember;
  if (!child || !link?.parent) return;
  const parent = records.find(s => !s.collaborationMember && isSessionMemberOf(link, selection.workspace, s.id, s.planLifecycleEpoch));
  const key = resolveSessionRuntimeKey(selection.workspace, child.id);
  if (parent && key) return { member: child as SessionWithAssignment, key, parent };
}

export function memberState(member: SessionWithAssignment, order: SessionAssignment | undefined,
    runtime: SessionRuntimeState | SessionRuntimeSnapshot | undefined,
    batch: SessionCollaboration | undefined, waitingForModel: boolean) {
  const turn = runtime?.conversationTurns?.find(t => t.id === member.managedDispatch?.turnId);
  if (order?.phase === "applied") return "applied";
  if (order?.phase === "returned") return "returned";
  if (order?.phase === "canceled" || turn?.runtimeOutcome?.resultKind === "canceled") return "stopped";
  if (batch?.state === "stopping" && (order?.phase === "running" || order?.phase === "queued")) return "stopping";
  if (order?.phase === "review") return "review";
  if (order?.phase === "failed") return "failed";
  if (order?.phase === "blocked") return "blocked";
  if (runtime?.activeActionRequest?.status === "pending") return "approval";
  if (batch?.state === "paused" && order) return "paused";
  if (turn?.sessionWorkReport?.blocked) return "blocked";
  if (waitingForModel) return "waiting";
  if (runtime && "isGenerating" in runtime && runtime.isGenerating) return "running";
  if (turn?.runtimeOutcome?.resultKind === "error") return "failed";
  if (turn?.runtimeOutcome?.resultKind === "blocked") return "blocked";
  if (turn?.runtimeOutcome?.resultKind === "success") return "reported";
  if (order?.phase === "running") return "running";
  if (order?.phase === "queued") return "queued";
  return "history";
}

export { memberLabels } from "../lib/sessionCollaborationUI";
