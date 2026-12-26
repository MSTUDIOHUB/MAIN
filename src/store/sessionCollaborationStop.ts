import { logCollaboration } from "../lib/sessionCollaborationLog";
import { normalizeRuntimeV2Checkpoint } from "../lib/runtime-v2/checkpoint";
import { pendingSessionWork, type SessionAssignment, type SessionCollaboration } from "../lib/sessionCollaboration";
import { resolveSessionRuntimeKey } from "../lib/sessionTypes";
import { sameSessionRun } from "./managedSessionControl";
import type { AppState } from "./useAppStore";
import { withCollaborationEffects } from "./sessionCollaborationRecovery";
import { getPendingSessionCancellation } from "./sessionCancellationBarrier";

/** Install the batch fence synchronously, before the parent aborts. The
 * parent cancellation transaction waits for this result before persisting
 * its conclusion. It must also find a child still registering its run. */
export function stopCollaborationForTurn(
  get: () => AppState,
  set: (patch: (state: AppState) => Partial<AppState>) => void,
  workspace: string, sessionKey: string, turnId: string, recheck = false,
): Promise<void> | undefined {
  const initial = get();
  const batch = initial.conversationTurns?.find(t => t.id === turnId)?.collaboration;
  const epoch = initial.planLifecycle?.sessionEpoch;
  if (!batch || batch.state !== (recheck ? "stopping" : "active") || !epoch || initial.planLifecycle.sessionKey !== sessionKey) return;
  if (recheck && (initial.isGenerating || initial.abortController || initial.activeActionRequest ||
      getPendingSessionCancellation(sessionKey))) return;
  const aggregate = normalizeRuntimeV2Checkpoint(initial.runtimeV2Checkpoints?.[turnId], {
    workspaceKey: workspace, sessionKey, sessionEpoch: epoch, turnId,
  })?.aggregate;
  function update(from: SessionCollaboration["state"], change: (current: SessionCollaboration) => SessionCollaboration) {
    set(state => {
      if (state.planLifecycle.sessionEpoch !== epoch || state.planLifecycle.sessionKey !== sessionKey) return {};
      return { conversationTurns: state.conversationTurns.map(turn =>
        turn.id === turnId && turn.collaboration?.id === batch!.id && turn.collaboration.state === from
          ? { ...turn, collaboration: change(turn.collaboration) } : turn) };
    });
  }
  if (!recheck) update("active", current => ({ ...current, state: "stopping" }));
  const pending = pendingSessionWork(batch);
  logCollaboration("stop_requested", { batch, remaining: pending.length, reason: recheck ? "recheck" : "user" });
  const stop = async (order: SessionAssignment): Promise<SessionAssignment> => {
    const state = get();
    const record = state.sessionsByWorkspace[workspace]?.find(s => {
      const link = s.collaborationMember;
      return link?.batchId === batch.id && link.taskId === order.taskId && link.attempt === order.attempt &&
        link.parent.sessionKey === sessionKey && link.parent.sessionEpoch === epoch && link.parent.turnId === turnId &&
        (!order.owner || sameSessionRun(link.parent, order.owner)) &&
        (!order.member || s.id === order.member.sessionId && s.planLifecycleEpoch === order.member.sessionEpoch);
    });
    if (!record || !record.managedDispatch) {
      return order.member ? { ...order, message: "Member stop unconfirmed" } : { ...order, phase: "canceled" };
    }
    const key = resolveSessionRuntimeKey(workspace, record.id);
    if (!key) return order;
    const childTurn = record.managedDispatch.turnId;
    const runtime = state.runtimeBySessionKey[key] ?? record.runtimeSnapshot;
    const checkpoint = normalizeRuntimeV2Checkpoint(runtime?.runtimeV2Checkpoints?.[childTurn], {
      workspaceKey: workspace, sessionKey: key, sessionEpoch: record.planLifecycleEpoch, turnId: childTurn,
    })?.aggregate;
    const run = checkpoint?.run?.identity;
    if (order.member && (key !== order.member.sessionKey || !sameSessionRun(run, order.member))) return order;
    const live = state.runtimeBySessionKey[key];
    const settled = run && checkpoint?.terminalOutcome && !getPendingSessionCancellation(key) &&
      !live?.isGenerating && !live?.abortController && live?.activeActionRequest?.status !== "pending";
    const result = settled ? { ok: true } : await state.cancelWorkspaceSessionTask({
      workspace, callerSessionKey: sessionKey, callerEpoch: epoch,
      sessionId: record.id, expectedTarget: run, stoppingBatch: batch.id, reason: "collaboration_stopped",
    }).catch(() => null);
    if (!result?.ok) return { ...order, message: "Member stop unconfirmed" };
    const current = get();
    const after = current.runtimeBySessionKey[key] ?? current.sessionsByWorkspace[workspace]
      ?.find(s => s.id === record.id && s.planLifecycleEpoch === record.planLifecycleEpoch)?.runtimeSnapshot;
    const report = after?.conversationTurns?.find(t => t.id === childTurn)?.sessionWorkReport;
    const matching = run && report && report.run.sessionKey === key && sameSessionRun(report.run, run) ? report : undefined;
    return { ...order, phase: "canceled", ...(run && { member: { ...run, sessionId: record.id } }),
      ...(matching && { message: matching.message, drafts: matching.drafts.filter(d => order.targets.includes(d.path)) }) };
  };
  return Promise.all(pending.map(stop)).then(results => {
    const remaining = results.filter(a => a.phase !== "canceled").length;
    update("stopping", current => withCollaborationEffects({ ...current,
      state: remaining ? "stopping" : "stopped",
      assignments: current.assignments.map(order =>
        results.find(a => a.taskId === order.taskId && a.attempt === order.attempt) ?? order),
    }, aggregate));
    const final = get().conversationTurns.find(t => t.id === turnId)?.collaboration;
    logCollaboration(remaining ? "stop_unconfirmed" : "stop_completed", { batch: final ?? batch,
      remaining, warning: remaining > 0, uncertain: final?.uncertain?.length ?? 0,
      applied: final?.assignments.filter(a => a.phase === "applied").length,
      drafts: final?.assignments.reduce((count, a) => count + (a.drafts?.length ?? 0), 0) });
  });
}
