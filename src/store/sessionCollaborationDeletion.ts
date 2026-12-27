import { deleteProjectSession, listProjectSessions, loadProjectSession, type SessionDeleteMember } from "../lib/ipc";
import { collaborationGroups, latestCollaborationBatches, findAssignment } from "./sessionCollaborationView";
import { resolveSessionRuntimeKey } from "../lib/sessionTypes";
import { logCollaboration } from "../lib/sessionCollaborationLog";
import { getPendingSessionCancellation } from "./sessionCancellationBarrier";
import { bindWorkspaceSession, useAppStore, type AppState, type Session } from "./useAppStore";

function runtime(state: AppState, workspace: string, record: Session) {
  const key = resolveSessionRuntimeKey(workspace, record.id)!;
  const live = state.getCurrentSessionKey() === key ? state : state.runtimeBySessionKey[key];
  return live?.planLifecycle?.sessionEpoch === record.planLifecycleEpoch ? live : undefined;
}

function selection(state: AppState, workspace: string, parentId?: number) {
  const sessions = state.sessionsByWorkspace[workspace] ?? [];
  const { parents, groups } = collaborationGroups(workspace, sessions);
  const roots = parents.filter(p => parentId === undefined || p.id === parentId);
  const children = roots.flatMap(p => groups.get(p.id) ?? []);
  return { roots, children, groups, all: [...roots, ...children] };
}

export function hasCollaborationGroup(state: AppState, workspace: string, parentId?: number) {
  const { roots, children } = selection(state, workspace, parentId);
  return children.length > 0 || roots.some(p => (runtime(state, workspace, p) ?? p.runtimeSnapshot)
    ?.conversationTurns?.some(t => t.collaboration && t.collaboration.state !== "completed"));
}

function busy(state: AppState, workspace: string, record: Session) {
  const live = runtime(state, workspace, record);
  return !!(getPendingSessionCancellation(resolveSessionRuntimeKey(workspace, record.id)!) ||
    live?.isGenerating || live?.abortController || live?.activeActionRequest?.status === "pending" ||
    live?.pendingRunDecision || live?.workspaceTurnQueue?.entries.length || live?.queuedUserMessage ||
    live?.conversationTurns?.some(t => t.collaboration?.state === "stopping"));
}

function signature(state: AppState, workspace: string, parentId?: number) {
  const { all } = selection(state, workspace, parentId);
  return JSON.stringify(all.map(s => {
    const turns = (runtime(state, workspace, s) ?? s.runtimeSnapshot)?.conversationTurns;
    return [s.id, s.planLifecycleEpoch, s.storageRevision, s.recordingDisabled, busy(state, workspace, s),
      turns?.flatMap<unknown>(t => t.collaboration ? [[t.id, t.collaboration.state,
        t.collaboration.assignments.map(a => [a.phase, a.attempt, a.reportRevision, a.applied, a.drafts?.map(d => d.id)])]]
        : t.sessionWorkReport ? [[t.id, t.sessionWorkReport.revision]] : [])];
  }).sort((a, b) => Number(a[0]) - Number(b[0])));
}

export interface DeletionScope {
  parents: number;
  members: number;
  batches: number;
  running: boolean;
  drafts: string[];
  applied: number;
  uncertain: number;
}

export interface DeletionReview {
  workspace: string;
  parentId?: number;
  scope: DeletionScope;
  memberIds: number[];
  persisted: SessionDeleteMember[];
  current: () => boolean;
}

const changed = () => new Error("collaboration_review_changed");

/** Read through lazy history only on an explicit request to review deletion.
 * Never use a sidebar count as authority to remove a session. */
export async function reviewCollaborationDeletion(workspace: string, parentId?: number): Promise<DeletionReview> {
  const state = useAppStore.getState();
  const { roots, groups, children, all } = selection(state, workspace, parentId);
  if (!roots.length || (parentId !== undefined && roots.length !== 1)) throw changed();
  const version = signature(state, workspace, parentId);
  const current = () => version === signature(useAppStore.getState(), workspace, parentId);
  const scope: DeletionScope = { parents: roots.length, members: children.length,
    running: all.some(s => busy(state, workspace, s)), batches: new Set(children.map(c => c.collaborationMember.batchId)).size,
    drafts: [], applied: 0, uncertain: 0 };
  const review: DeletionReview = { workspace, parentId, current, scope, persisted: [], memberIds: children.map(c => c.id) };
  if (scope.running) return review;
  const stored: Session[] = parentId === undefined || all.some(s => !s.recordingDisabled || s.storageRevision)
    ? await listProjectSessions(workspace) : [];
  const disk = new Map(stored.map(s => [Number(s.id), s]));
  const keys = new Set(all.map(s => s.id));
  for (const row of stored) {
    if (parentId !== undefined && !keys.has(Number(row.id))) continue;
    if (!row.storageRevision) throw changed();
    review.persisted.push({ sessionId: String(row.id), revision: row.storageRevision, epoch: row.planLifecycleEpoch ?? "" });
  }
  if (parentId === undefined && stored.some(s => s.collaborationMember && !keys.has(Number(s.id)))) throw changed();
  const history = async (record: Session) => {
    const saved = disk.get(record.id);
    const local = (runtime(state, workspace, record) ?? record.runtimeSnapshot)?.conversationTurns ?? [];
    if (!saved) {
      if (!record.recordingDisabled && record.storageRevision) throw changed();
      return local;
    }
    if (saved.planLifecycleEpoch !== record.planLifecycleEpoch) throw changed();
    const detail: Session = await loadProjectSession(workspace, record.id);
    if (!detail || detail.planLifecycleEpoch !== saved.planLifecycleEpoch || detail.storageRevision !== saved.storageRevision) throw changed();
    const turns = new Map((detail.runtimeSnapshot?.conversationTurns ?? []).map(t => [t.id, t]));
    for (const turn of local) if (turn.collaboration || turn.sessionWorkReport) turns.set(turn.id, turn);
    return [...turns.values()];
  };
  for (const root of roots) {
    const members = groups.get(root.id) ?? [];
    if (!members.length && !hasCollaborationGroup(state, workspace, root.id)) continue;
    const batches = latestCollaborationBatches(await history(root));
    for (const batch of batches.values()) {
      scope.uncertain += batch.uncertain?.length ?? 0;
      for (const assignment of batch.assignments) {
        scope.applied += assignment.applied?.length ?? 0;
        for (const draft of assignment.drafts ?? []) {
          if (!assignment.applied?.includes(draft.path)) scope.drafts.push(draft.path);
        }
      }
    }
    // A crash can leave the last report in the child only.
    for (const member of members) {
      const batch = batches.get(member.collaborationMember.batchId);
      const order = findAssignment(member, batch);
      if (order && (order.drafts?.length || order.phase === "applied" || order.phase === "returned" || order.stoppedByUser)) continue;
      if (batch && !order) continue; // superseded attempt
      const report = (await history(member)).find(t => t.id === member.managedDispatch?.turnId)?.sessionWorkReport;
      if (report?.run.sessionEpoch !== member.planLifecycleEpoch || !report) continue;
      for (const draft of report.drafts) {
        if (!order?.applied?.includes(draft.path)) scope.drafts.push(draft.path);
      }
    }
  }
  if (!current()) throw changed();
  logCollaboration("deletion_review", { members: scope.members, drafts: scope.drafts.length,
    applied: scope.applied, uncertain: scope.uncertain });
  return review;
}

export async function stopForDeletion(review: DeletionReview) {
  if (!review.current()) throw changed();
  const state = useAppStore.getState();
  const { workspace, parentId } = review;
  const { roots } = selection(state, workspace, parentId);
  await Promise.all(roots.filter(p => busy(state, workspace, p)).map(async parent => {
    const key = resolveSessionRuntimeKey(workspace, parent.id)!;
    const owner = parent.planLifecycleEpoch && bindWorkspaceSession(key, parent.planLifecycleEpoch);
    if (!owner) throw changed();
    const stopping = owner.conversationTurns.find(t => t.collaboration?.state === "stopping");
    if (!getPendingSessionCancellation(key)) {
      if (stopping) await owner.recheckCollaborationStop(stopping.id);
      else owner.stopGeneration();
    }
    await getPendingSessionCancellation(key)?.promise;
  }));
}

export async function deleteReviewedGroup(review: DeletionReview, discard: boolean, valid: () => boolean = () => true) {
  const { parentId, scope, persisted, workspace } = review;
  const isCurrent = () => review.current() && valid();
  if (!parentId || !isCurrent() || scope.running || (scope.drafts.length && !discard)) throw changed();
  const parent = persisted.find(row => row.sessionId === String(parentId));
  if (parent) {
    await deleteProjectSession(workspace, parentId, { expectedRevision: parent.revision, expectedEpoch: parent.epoch,
      expectedMembers: persisted.filter(r => r !== parent), isCurrent });
  } else if (persisted.length) throw changed();
  logCollaboration("deleted", { members: scope.members, drafts: scope.drafts.length, applied: scope.applied });
}
