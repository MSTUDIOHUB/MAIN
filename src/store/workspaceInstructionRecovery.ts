import type { ConversationTurn } from "../lib/workflowModels";
import type { SessionRuntimeSnapshot } from "./useAppStore";
import { normalizeWorkspaceInstructionLedger } from "./workspaceTurnQueue";

/** Admission errors before any workflow started have no findings of their own. */
export function isUnexecutedAdmissionError(turn: ConversationTurn): boolean {
  const outcome = turn.runtimeOutcome;
  if (outcome?.status !== "completed" || outcome.resultKind !== "error" || outcome.parentRunId) return false;
  return turn.workspaceInstructionReceiptId
    ? outcome.runId === `run-admission-${turn.workspaceInstructionReceiptId}`
    : turn.id?.startsWith("workspace-recovery-") && outcome.runId === `run-${turn.id}`;
}

/**
 * Older clients could persist both an unstarted placeholder and the completed
 * recovery for its receipt. Retain the recovery, original block owner and
 * idempotency ledger. Never infer a duplicate from repeated prompt text.
 */
export function reconcileRecoveredWorkspacePlaceholders(
  snapshot: Partial<SessionRuntimeSnapshot>,
  sessionKey: string,
  sessionEpoch: string,
): Partial<SessionRuntimeSnapshot> {
  const { conversationTurns: turns, taskFlow: blocks, runtimeEvents: events } = snapshot;
  if (!sessionKey || !sessionEpoch || !Array.isArray(turns) || !Array.isArray(blocks) || !Array.isArray(events) ||
      !turns.some(turn => turn?.id?.startsWith("workspace-recovery-"))) return snapshot;

  const redundant = new Map<string, string>();
  const recoveries = new Map(turns.filter(turn => turn?.id?.startsWith("workspace-recovery-") &&
    isUnexecutedAdmissionError(turn)).map(turn => [turn.id, turn]));
  const ledger = normalizeWorkspaceInstructionLedger(snapshot.workspaceInstructionLedger, sessionKey, sessionEpoch);
  const candidates = ledger.filter(entry => !entry.returnedToComposer).map(({ receipt }) => ({
    turnId: receipt.turnId, receiptId: receipt.receiptId, userBlockId: receipt.userBlockId,
    clientSubmissionId: receipt.clientSubmissionId, acceptedAt: receipt.acceptedAt,
  }));
  // Some stale full caches lost the ledger. Only consider an unambiguous
  // placeholder in a doubly owner-fenced, idle snapshot. This is a display
  // repair only: no receipt, dispatch claim or execution authority is created.
  if (snapshot.transcriptPartial === false && snapshot.workspaceInstructionLedger?.length === 0 &&
      snapshot.planLifecycle?.sessionKey === sessionKey && snapshot.planLifecycle.sessionEpoch === sessionEpoch &&
      snapshot.workspaceTurnQueue?.sessionKey === sessionKey && snapshot.workspaceTurnQueue.sessionEpoch === sessionEpoch &&
      snapshot.workspaceTurnQueue.entries?.length === 0) {
    for (const turn of turns) {
      const receiptId = turn?.workspaceInstructionReceiptId;
      if (!receiptId || !turn.clientSubmissionId || turn.status !== "paused" ||
          !recoveries.has(`workspace-recovery-${receiptId}`) ||
          turns.some(other => other !== turn && (other.workspaceInstructionReceiptId === receiptId ||
            other.clientSubmissionId === turn.clientSubmissionId))) continue;
      candidates.push({ turnId: turn.id, receiptId, userBlockId: turn.blockIds?.[0],
        clientSubmissionId: turn.clientSubmissionId, acceptedAt: turn.createdAt });
    }
  }
  for (const { turnId, receiptId, userBlockId, clientSubmissionId, acceptedAt } of candidates) {
    const recoveryId = `workspace-recovery-${receiptId}`;
    const recovery = recoveries.get(recoveryId);
    if (!recovery || turns.filter(turn => turn.id === recoveryId).length !== 1) continue;
    const source = turns.filter(turn => turn.id === turnId);
    const turn = source[0];
    if (source.length !== 1 || turn.workspaceInstructionReceiptId !== receiptId ||
        turn.clientSubmissionId !== clientSubmissionId || turn.createdAt !== acceptedAt ||
        turn.userPrompt !== recovery.userPrompt || turn.runtimeOutcome ||
        (turn.status !== "planning" && turn.status !== "paused") ||
        turn.blockIds?.length !== 1 || turn.blockIds[0] !== userBlockId ||
        snapshot.workspaceTurnQueue?.entries?.some(entry => entry.receipt.turnId === turnId) ||
        snapshot.runtimeV2Checkpoints?.[turnId] || snapshot.turnRuntimeCheckpoints?.[turnId] ||
        snapshot.harnessRunMarker?.turnId === turnId || snapshot.activeActionRequest?.turnId === turnId ||
        events.some(event => "turnId" in event && event.turnId === turnId)) continue;
    const originals = blocks.filter(block => block.turnId === turnId);
    const placeholder = originals[0];
    if (originals.length !== 1 || placeholder.type !== "user" || placeholder.id !== userBlockId ||
        placeholder.content !== turn.userPrompt || placeholder.contextItems?.length ||
        !blocks.some(block => block.id === userBlockId && block.turnId && block.turnId !== turnId)) continue;
    const [user, final, extra] = blocks.filter(block => block.turnId === recoveryId);
    // Old saves may replace the original reason with the canonical run summary.
    const reason = recovery.runtimeOutcome?.reason;
    if (extra || user?.type !== "user" || user.content !== placeholder.content ||
        JSON.stringify(user.images || []) !== JSON.stringify(placeholder.images || []) ||
        final?.type !== "agent" || final.streaming || final.visibility !== "assistant_final" ||
        (reason !== "user_block_id_collision" && reason !== final.content) ||
        !final.content || recovery.blockIds?.length !== 2 || recovery.blockIds[0] !== user.id || recovery.blockIds[1] !== final.id) continue;
    const lifecycle = events.filter(event => event.threadId === sessionKey && "turnId" in event && event.turnId === recoveryId);
    const [start, end, terminal] = lifecycle;
    if (lifecycle.length !== 3 || start.type !== "run.started" || start.runId !== `run-${recoveryId}` ||
        start.parentRunId !== null || end.type !== "run.completed" || end.parentRunId !== null ||
        end.runId !== start.runId || end.resultKind !== "error" ||
        end.summary !== final.content || terminal.type !== "turn.completed" || terminal.resultKind !== "error") continue;
    redundant.set(turnId, recoveryId);
  }
  if (!redundant.size) return snapshot;
  const conversationTurns = turns.filter(turn => !redundant.has(turn.id));
  return {
    ...snapshot,
    conversationTurns,
    taskFlow: blocks.filter(block => !block.turnId || !redundant.has(block.turnId)),
    currentTurnId: redundant.get(snapshot.currentTurnId || "") ?? snapshot.currentTurnId,
    transcriptLoadedTurns: conversationTurns.length,
    transcriptTotalTurns: Math.max(conversationTurns.length, (snapshot.transcriptTotalTurns || 0) - redundant.size),
  };
}
