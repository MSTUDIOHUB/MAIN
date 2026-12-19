import { isRuntimeV2TurnTerminallyClosed, type RuntimeV2CheckpointMap } from "../../lib/runtime-v2";
import type { ConversationTurn } from "../../lib/workflowModels";
import type { TaskBlock } from "../../lib/taskTypes";
import type { SessionRuntimeSnapshot } from "../useAppStore";
import { restoredExecutionTimeline } from "./projectionPort";

/** A stale full transcript can predate the canonical terminal checkpoint.
 * Repair only the missing tail of an existing, fully loaded workspace
 * transcript. Never hydrate paged-out, returned, child or unfinished work. */
export function restoreCompletedTranscriptTail(
  snapshot: Partial<SessionRuntimeSnapshot>,
  checkpoints: RuntimeV2CheckpointMap,
  language: "zh" | "en",
  allocate: (blocks: TaskBlock[], turns: ConversationTurn[], reserved: number[]) => number,
) {
  const prior = snapshot.conversationTurns;
  if (snapshot.transcriptPartial !== false || !prior?.length || !snapshot.taskFlow?.length ||
      Number(snapshot.transcriptTotalTurns) > prior.length || snapshot.activeActionRequest ||
      snapshot.workspaceTurnQueue?.entries?.length || prior.some(turn => turn.status === "executing" || turn.status === "planning")) return;
  const turns = [...prior];
  const blocks = [...snapshot.taskFlow];
  const ledger = Array.isArray(snapshot.workspaceInstructionLedger) ? snapshot.workspaceInstructionLedger : [];
  const reserved = ledger.map(entry => entry?.receipt?.userBlockId);
  const oldestAllowed = prior.reduce((time, turn) => Math.max(time, turn.createdAt || 0), 0);
  const candidates = Object.values(checkpoints).filter(({ aggregate, owner }) =>
    aggregate.strategy === "execute" && !aggregate.workPlan && aggregate.run?.identity.parentRunId === null &&
    aggregate.objective.completionRequirement?.kind === "workspace_change" &&
    aggregate.events[0]?.at > oldestAllowed && isRuntimeV2TurnTerminallyClosed(aggregate) &&
    !prior.some(turn => turn.id === owner.turnId || turn.clientSubmissionId === owner.clientSubmissionId))
    .sort((a, b) => a.events[0].at - b.events[0].at);
  for (const { aggregate, owner } of candidates) {
    const { turnId, clientSubmissionId } = owner;
    if (!clientSubmissionId || clientSubmissionId === turnId ||
        candidates.some(other => other.owner.turnId !== turnId && other.owner.clientSubmissionId === clientSubmissionId) ||
        blocks.some(block => block.turnId === turnId) ||
        ledger.some(entry => entry?.clientSubmissionId === clientSubmissionId || entry?.receipt?.turnId === turnId) ||
        snapshot.runtimeEvents?.some(event => "turnId" in event && event.turnId === turnId)) continue;
    const admission = aggregate.events[0];
    if (admission.type !== "turn.admitted" || !admission.objective?.trim() ||
        !aggregate.events.some(event => event.type === "projection.published" && event.audience === "final" &&
          event.projectionId === aggregate.finalProjectionId && event.projection?.markdown?.trim())) continue;
    const ids: number[] = [];
    const nextId = () => {
      const id = allocate(blocks, turns, reserved);
      reserved.push(id);
      ids.push(id);
      return id;
    };
    // An admission objective may differ from the raw draft. Identify it as
    // recovered history and never recreate an admission receipt from it.
    const objective = admission.objective.trim();
    const label = language === "zh" ? "已恢复的任务目标" : "Recovered task objective";
    blocks.push({ id: nextId(), turnId, type: "user", content: label + " · " + objective });
    blocks.push(...restoredExecutionTimeline(aggregate, language, nextId));
    turns.push({ id: turnId, clientSubmissionId, userPrompt: objective, title: objective.slice(0, 80),
      runtimeEngineVersion: "v2", mode: "edit", createdAt: admission.at, blockIds: ids,
      collapsed: false, summary: aggregate.terminalOutcome!.reason, status: "done" });
  }
  if (turns.length === prior.length) return;
  return { conversationTurns: turns, taskFlow: blocks, currentTurnId: turns[turns.length - 1].id,
    transcriptLoadedTurns: turns.length, transcriptTotalTurns: turns.length };
}
