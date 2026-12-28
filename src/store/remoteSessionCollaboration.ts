import type { AppState, Session } from "./useAppStore";
import type { RemoteCollaboration, RemoteMemberPreview } from "../lib/remoteControl/protocol";
import { activeCollaboration, planningSessionTurn, remainingChangeTask, unreviewedSessionDrafts } from "../lib/sessionCollaboration";
import { collaborationGroups, latestCollaborationBatches, findAssignment, memberState,
  type SessionWithAssignment } from "./sessionCollaborationView";
import { getCapsuleLiveActivitySnapshot } from "../lib/capsuleLiveActivity";
import { resolveSessionRuntimeKey } from "../lib/sessionTypes";
import { normalizeRuntimeV2Checkpoint } from "../lib/runtime-v2/checkpoint";
import { deriveRuntimeV2TurnTasks } from "../lib/runtime-v2/turnTasks";
import { sanitizeAssistantDisplayContent } from "../lib/sanitize";
import { memberApproval } from "./sessionCollaborationApproval";
import { loadProjectSession } from "../lib/ipc";

function resumeInfo(state: AppState): RemoteCollaboration["resume"] {
  if (state.isGenerating || state.abortController || state.activeActionRequest || state.workspaceTurnQueue?.entries.length) return;
  const turns = state.conversationTurns ?? [];
  const latest = latestCollaborationBatches(turns);
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index]!;
    if (turn.workspaceInstructionSource === "managed_session") continue;
    const batch = turn.collaboration;
    if (batch && latest.get(batch.id) === batch && batch.state !== "active" && batch.state !== "completed") {
      return { turnId: turn.id, checklist: false, drafts: unreviewedSessionDrafts(batch).length,
        state: batch.state, uncertain: batch.uncertain?.length ?? 0,
        remaining: batch.assignments.filter(a => a.phase !== "applied" && !a.stoppedByUser).length,
        applied: batch.assignments.filter(a => a.phase === "applied").length };
    }
  }
  const turn = turns[turns.length - 1];
  if (!turn || turn.collaboration || turn.workspaceInstructionSource === "managed_session") return;
  const raw = state.runtimeV2Checkpoints?.[turn.id];
  if (!raw) return;
  const aggregate = normalizeRuntimeV2Checkpoint(raw, { turnId: turn.id, workspaceKey: state.currentWorkspace,
    sessionKey: state.planLifecycle.sessionKey, sessionEpoch: state.planLifecycle.sessionEpoch })?.aggregate;
  if (aggregate?.strategy !== "execute") return;
  const remaining = deriveRuntimeV2TurnTasks(aggregate, state.config.language).filter(remainingChangeTask).length;
  if (remaining) return { turnId: turn.id, checklist: true, remaining, applied: 0, drafts: 0 };
}

/** Only send navigation metadata with the frequent sidebar deltas. Retrieve
 * the selected member's public history on demand, without switching sessions. */
export function projectRemoteSessionList(store: AppState, workspace: string, selected: AppState | null) {
  const records = (store.sessionsByWorkspace[workspace] ?? []).filter(r => r.storageStatus !== "missing");
  const { parents, groups } = collaborationGroups(workspace, records);
  return parents.map(parent => {
    const members = groups.get(parent.id) ?? [];
    const foreground = selected?.currentSessionId === parent.id ? selected : null;
    if (!members.length && !foreground) return parent;
    const key = resolveSessionRuntimeKey(workspace, parent.id)!;
    const owner = foreground ?? store.runtimeBySessionKey[key] ?? parent.runtimeSnapshot;
    const batches = latestCollaborationBatches(owner?.conversationTurns);
    const current = foreground ? activeCollaboration(foreground, foreground.currentTurnId ?? undefined) : undefined;
    const approvals: NonNullable<RemoteCollaboration["approvals"]> = [];
    if (foreground && current) for (const order of current.assignments) {
      const req = memberApproval(foreground, order, current.id);
      if (req && order.member) approvals.push({ memberId: order.member.sessionId, requestId: req.requestId,
        tool: req.toolName, target: req.target });
    }
    const collaboration: RemoteCollaboration = {
      ...(foreground && { active: !!current, temporary: !!parent.recordingDisabled || !store.config.sessionRecordingEnabled,
        ...((foreground.isGenerating || foreground.agentStatus === "running" || foreground.activeActionRequest) &&
          planningSessionTurn(foreground, foreground.currentTurnId) && { planning: true }),
        resume: resumeInfo(foreground), approvals }),
      members: members.map(member => {
        const link = member.collaborationMember;
        const childKey = resolveSessionRuntimeKey(workspace, member.id)!;
        const runtime = store.runtimeBySessionKey[childKey] ?? member.runtimeSnapshot;
        const batch = batches.get(link.batchId);
        const order = findAssignment(member, batch);
        const waiting = getCapsuleLiveActivitySnapshot().some(a => a.kind === "model" && a.stage === "acquiring_lane" &&
          a.run.sessionKey === childKey && a.run.sessionEpoch === member.planLifecycleEpoch && a.run.turnId === member.managedDispatch?.turnId);
        return { id: member.id, epoch: member.planLifecycleEpoch!, batchId: link.batchId, startedAt: link.startedAt,
          title: (order?.title || member.title).slice(0, 200), state: memberState(member, order, runtime, batch, waiting),
          revision: order?.reportRevision ?? member.storageRevision };
      }),
    };
    return { ...parent, collaboration };
  });
}

export async function remoteMemberPreview(state: AppState, workspace: string, member: SessionWithAssignment,
    full: boolean): Promise<RemoteMemberPreview | undefined> {
  const key = resolveSessionRuntimeKey(workspace, member.id)!;
  const link = member.collaborationMember;
  let snapshot: Session["runtimeSnapshot"] = state.runtimeBySessionKey[key] ?? member.runtimeSnapshot;
  if (!snapshot?.conversationTurns?.length && !member.recordingDisabled) {
    const stored: Session = await loadProjectSession(workspace, member.id);
    if (stored?.planLifecycleEpoch !== member.planLifecycleEpoch ||
        stored?.managedDispatch?.operationId !== member.managedDispatch?.operationId) return;
    snapshot = stored.runtimeSnapshot;
  }
  const id = member.managedDispatch?.turnId;
  const turn = snapshot?.conversationTurns?.find(t => t.id === id);
  const report = turn?.sessionWorkReport;
  const rows = (snapshot?.taskFlow ?? member.messages ?? []).filter(b => b.turnId === id &&
    (b.type === "tool" || (b.type === "user" && b.runtimeGuidance) ||
      (b.type === "agent" && !b.hiddenProcess && b.visibility !== "hidden_process" && b.content)));
  let truncated = full && rows.length > 100;
  let budget = full ? 80000 : 10000;
  const bound = (text: string, max: number) => {
    const output = text.slice(0, Math.min(max, budget));
    budget -= output.length;
    if (output.length === text.length) return output;
    truncated = true;
    return output + "…";
  };
  const activity: RemoteMemberPreview["activity"] = [];
  const note = report?.message ? bound(sanitizeAssistantDisplayContent(report.message), 4000) : undefined;
  for (const b of rows.slice(full ? -100 : -5).reverse()) {
    if (!budget) { truncated = true; break; }
    if (b.type === "tool") activity.unshift({ kind: "tool", text: bound([b.toolName, b.target].filter(Boolean).join(" "), 400) });
    else if (b.type === "user" || b.type === "agent") activity.unshift({ kind: b.type,
      text: bound(sanitizeAssistantDisplayContent(b.content ?? ""), 6000) });
  }
  const drafts = (report?.drafts ?? []).filter(d => link.targets.includes(d.path)).map(d => ({
    path: d.path, before: d.search && bound(d.search, 12000), after: bound(d.content, 16000),
  }));
  const previousReports = [];
  if (full) for (const entry of (report?.history ?? []).slice(0, -1).reverse()) {
    if (!budget) { truncated = true; break; }
    previousReports.unshift({message:bound(sanitizeAssistantDisplayContent(entry.message), 2000), blocked:entry.blocked});
  }
  return { title: member.title, targets: link.targets, report: note, previousReports, activity, drafts, truncated };
}
