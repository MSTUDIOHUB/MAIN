import { normalizeRuntimeV2Checkpoint } from "../../lib/runtime-v2/checkpoint";
import { toUserChoiceResolutionIdentity } from "../../lib/actionRequest";

/** A committed choice survives a crash between persistence and dispatch. */
export function installRuntimeV2ExecutionDecisionReplay(store: {
  getState: () => any;
  subscribe: (listener: () => void) => () => void;
}): () => void {
  const scheduled = new Set<string>();
  const replay = () => {
    const state = store.getState();
    const marker = state.harnessRunMarker;
    if (state.isGenerating || marker?.status !== "paused" || state.currentTurnId !== marker.turnId) return;
    const request = state.activeActionRequest;
    const checkpoint = normalizeRuntimeV2Checkpoint(state.runtimeV2Checkpoints?.[marker.turnId]);
    if (!checkpoint) return;
    const run = checkpoint.aggregate.run;
    const blocker = run?.blocker;
    if (run?.status !== "paused" || !blocker?.decision || run.identity.runId !== marker.runId || checkpoint.owner.sessionKey !== marker.sessionKey) return;
    const executionQuestion = blocker.questionnaire?.purpose === "execution_clarification";
    if (!executionQuestion && (request?.kind !== "user_choice" || !request.executionBlocker ||
        blocker.requestId !== request.requestId || checkpoint.owner.sessionEpoch !== request.executionBlocker.sessionEpoch ||
        marker.turnId !== request.turnId || marker.runId !== request.runId)) return;
    const key = `${checkpoint.owner.sessionKey}:${checkpoint.owner.sessionEpoch}:${blocker.requestId}:${checkpoint.revision}`;
    if (scheduled.has(key)) return;
    scheduled.add(key);
    queueMicrotask(() => {
      const current = store.getState();
      if (current.activeActionRequest !== request || current.isGenerating || current.harnessRunMarker !== marker ||
          normalizeRuntimeV2Checkpoint(current.runtimeV2Checkpoints?.[marker.turnId])?.revision !== checkpoint.revision) {
        scheduled.delete(key);
        return;
      }
      if (executionQuestion) {
        const ownerSession = (current.sessionsByWorkspace?.[checkpoint.owner.workspaceKey] || [])
          .find((session: { id: number | string }) => session.id === current.currentSessionId);
        const turn = current.conversationTurns.find((candidate: { id: string; userPrompt: string }) => candidate.id === marker.turnId);
        if (!turn || current.getCurrentSessionKey() !== checkpoint.owner.sessionKey || ownerSession?.planLifecycleEpoch !== checkpoint.owner.sessionEpoch) {
          scheduled.delete(key);
          return;
        }
        if (blocker.decision === "stop") {
          current.closeTurnAsCanceled(marker.turnId, { reason: "user_cancelled", message: "用户停止了暂停的任务。", returnQueuedMessages: true });
          return;
        }
        const dispatched = current.sendMessage(turn.userPrompt, undefined, { hidden: true, reuseCurrentTurn: true,
          turnIdOverride: marker.turnId, runIdOverride: marker.runId, executionResumeRequestId: blocker.requestId,
          resolvedIntent: "execute", runtimeIntentOverride: "execute", skipIntentResolution: true, submissionOriginSessionKey: marker.sessionKey });
        if (!dispatched) scheduled.delete(key);
        return;
      }
      const reply = blocker.decisionReply || blocker.decision;
      current.sendMessage(reply, undefined, { hidden: true, selectedReplyOptionText: reply,
        replyOptionRequestIdentity: toUserChoiceResolutionIdentity(request) });
    });
  };
  const unsubscribe = store.subscribe(replay);
  replay();
  return unsubscribe;
}
