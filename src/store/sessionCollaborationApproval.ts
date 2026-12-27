import { activeCollaboration, type SessionAssignment } from "../lib/sessionCollaboration";
import { logCollaboration } from "../lib/sessionCollaborationLog";
import { sameSessionRun } from "./managedSessionControl";
import { bindWorkspaceSession, type AppState } from "./useAppStore";

/** Resolve only a live, single-use request from this exact parent and attempt.
 * The preview has no control channel. */
export function memberApproval(state: AppState, assignment: SessionAssignment, batchId: string) {
  const { member, owner } = assignment;
  if (!owner || !member || assignment.phase !== "running" || state.planLifecycle.sessionKey !== owner.sessionKey ||
      state.planLifecycle.sessionEpoch !== owner.sessionEpoch) return;
  const batch = activeCollaboration(state, owner.turnId);
  const record = state.sessionsByWorkspace[state.currentWorkspace]?.find(s => s.id === member.sessionId);
  const link = record?.collaborationMember;
  if (!link || record.planLifecycleEpoch !== member.sessionEpoch || record.managedDispatch?.turnId !== member.turnId ||
      !sameSessionRun(link.parent, owner) ||
      link.parent.sessionKey !== owner.sessionKey || link.batchId !== batchId || link.attempt !== assignment.attempt ||
      link.taskId !== assignment.taskId || batch?.id !== batchId || !batch.assignments.some(a =>
        a.phase === "running" && a.member?.sessionKey === member.sessionKey && sameSessionRun(a.member, member))) return;
  const runtime = state.runtimeBySessionKey[member.sessionKey];
  if (runtime?.planLifecycle?.sessionEpoch !== member.sessionEpoch || runtime.planLifecycle.sessionKey !== member.sessionKey) return;
  const request = runtime.activeActionRequest;
  if (request?.kind !== "tool_permission" || request.status !== "pending" || request.sessionKey !== member.sessionKey ||
      request.turnId !== member.turnId || request.runId !== member.runId) return;
  return request;
}

export function respondToMemberApproval(state: AppState, assignment: SessionAssignment, batchId: string,
    requestId: string, allow: boolean) {
  const request = memberApproval(state, assignment, batchId);
  const member = assignment.member;
  if (!member || !request || request.requestId !== requestId) return false;
  const bound = bindWorkspaceSession(member.sessionKey, member.sessionEpoch);
  if (bound?.activeActionRequest?.requestId !== requestId) return false;
  logCollaboration("approval", { assignment, batch: activeCollaboration(state, assignment.owner!.turnId),
    reason: allow ? "allowed_once" : "rejected" });
  if (allow) bound.approvePendingReviewOnce(request);
  else bound.rejectToolAction(request.taskId, request);
  return true;
}
