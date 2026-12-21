import type { ExplicitTurnTaskInput } from "../chat/turnTaskProgressModel";
import { normalizeRuntimeV2Checkpoint } from "../runtime-v2/checkpoint";
import { deriveRuntimeV2TurnTasks } from "../runtime-v2/turnTasks";
import { sanitizeAssistantDisplayContent } from "../sanitize";
import { GLOBAL_CHAT_KEY, resolveSessionRuntimeKey } from "../sessionTypes";
import type { TaskBlock } from "../taskTypes";
import { buildPlanExecutionCapsuleProjection, buildTurnPresentationModel } from "../turnPresentation";
import { deriveTurnProgressItems } from "../turnProgress";
import {
  buildPlanTaskEvidenceAudit, isConversationTurnRuntimeClosed, isPlanConversationTurn,
  isPlanTaskAwaitingBrowserValidation, isPlanTaskAwaitingExternalValidation,
} from "../workflowModels";
import { isRemoteBlockVisible } from "./projector";
import type { RemoteTurnTaskProgress } from "./protocol";
import type { RemoteTurnTaskState } from "./turnState";

type Language = "zh" | "en";

// Checkpoint ownership is checked before looking up the immutable aggregate.
const runtimeTasks = new WeakMap<object, Partial<Record<Language, ExplicitTurnTaskInput[]>>>();

// Old conversations record the entire checklist in a jobList or a completed
// assistant message. Never treat a plan quoted inside hidden reasoning or a
// raw tool call as user-visible tasks.
function legacyTasks(block: TaskBlock, language: Language): ExplicitTurnTaskInput[] {
  if (block.type !== "jobList" && (block.type !== "agent" || block.streaming || !/<plan>/i.test(block.content))) return [];
  const candidate = block.type === "agent"
    ? { type: block.type, content: sanitizeAssistantDisplayContent(block.content) }
    : block;
  return deriveTurnProgressItems([candidate], language).map(step => ({ ...step, validationStatus: "none" }));
}

export function createRemoteTurnTaskResolver(
  state: RemoteTurnTaskState, language: Language, taskFlow = state.taskFlow,
): (page: TaskBlock[]) => Map<number, RemoteTurnTaskProgress> {
  const workspaceKey = state.currentWorkspace;
  const sessionKey = resolveSessionRuntimeKey(workspaceKey, state.currentSessionId);
  const lifecycle = state.planLifecycle;
  const sessionEpoch = lifecycle?.sessionEpoch;
  return page => {
    const result = new Map<number, RemoteTurnTaskProgress>();
    if (!workspaceKey || workspaceKey === GLOBAL_CHAT_KEY || !sessionKey || !sessionEpoch ||
        lifecycle.sessionKey !== sessionKey || !page.length) return result;
    const record = state.sessionsByWorkspace?.[workspaceKey]?.find(item => item.id === state.currentSessionId);
    if (record?.planLifecycleEpoch && record.planLifecycleEpoch !== sessionEpoch) return result;
    const visible = (block: TaskBlock) => isRemoteBlockVisible(block, (state.config?.reasoningDisplay ?? "hidden") !== "hidden");
    const byTurn = new Map<string, TaskBlock[]>();
    for (const block of page) {
      if (!block.turnId || !visible(block)) continue;
      const group = byTurn.get(block.turnId);
      if (group) group.push(block);
      else byTurn.set(block.turnId, [block]);
    }

    // Recent pages normally touch only the last few Turns. Do not replay or
    // normalize the rest of the session on each streamed update.
    let latestVisible: string | undefined;
    for (let i = state.conversationTurns.length - 1; i >= 0 && byTurn.size; i--) {
      const turn = state.conversationTurns[i];
      const turnId = turn.id;
      if (turn.uiVisibility === "internal") {
        byTurn.delete(turnId);
        continue;
      }
      latestVisible ??= turnId;
      const blocks = byTurn.get(turnId);
      if (!blocks) continue;
      byTurn.delete(turnId);
      const anchor = blocks[blocks.length - 1];
      const pinned = turnId === (state.currentTurnId || latestVisible);
      const closed = isConversationTurnRuntimeClosed(turn.runtimeOutcome);
      const plan = isPlanConversationTurn(turn);
      const snapshot = state.planExecutionProgressSnapshot?.turnId === turnId ? state.planExecutionProgressSnapshot : null;
      const owner = lifecycle.execution?.turnId ?? lifecycle.planTurnId ??
        state.planExecutionProgressSnapshot?.turnId ?? state.currentTurnId ?? latestVisible;
      const showPinned = pinned && (state.isPlanApproved || state.planStage === "executing" || state.planStage === "completed");
      const planVisible = (snapshot || blocks.some(block => block.type === "system" && block.planExecutionProgress?.turnId === turnId)) &&
        (state.isPlanApproved || state.planStage === "executing" || turn.status === "executing" ||
          turn.status === "stopped_no_action" || turn.status === "error");
      let currentPlanTaskId: string | null = null;
      let tasks: ExplicitTurnTaskInput[] = [];
      if (plan && owner === turnId && (showPinned || planVisible) && state.planTasks?.length) {
        const audited = buildPlanTaskEvidenceAudit({ tasks: state.planTasks, evidenceLedger: state.planExecutionEvidenceLedger }).tasks;
        tasks = audited.map(task => ({
          id: task.id, text: task.text, status: task.status,
          validationStatus: task.status === "completed" ? "none"
            : isPlanTaskAwaitingBrowserValidation(task) ? "browser"
            : isPlanTaskAwaitingExternalValidation(task) ? "user" : "none",
        }));
        if (showPinned && !closed && state.isPlanApproved && state.planStage !== "completed" && snapshot) {
          currentPlanTaskId = buildPlanExecutionCapsuleProjection({ snapshot, tasks: audited, language })?.currentTaskId || null;
        }
      }
      const raw = state.runtimeV2Checkpoints?.[turnId];
      if (!tasks.length && raw) {
        const aggregate = normalizeRuntimeV2Checkpoint(raw, {
          workspaceKey, sessionKey, sessionEpoch, turnId, clientSubmissionId: turn.clientSubmissionId,
        })?.aggregate;
        if (aggregate) {
          const cached = runtimeTasks.get(aggregate) ?? {};
          tasks = cached[language] ??= deriveRuntimeV2TurnTasks(aggregate, language).map(task => ({
            id: task.id, text: task.title, status: task.status, validationStatus: "none",
          }));
          runtimeTasks.set(aggregate, cached);
        }
      }
      if (!tasks.length && !plan) {
        for (let j = blocks.length - 1; j >= 0 && !tasks.length; j--) tasks = legacyTasks(blocks[j], language);
        // Only the first visible turn can have begun on the preceding page.
        // Look back within that turn until its latest explicit list is found.
        if (!tasks.length && blocks[0] === page[0] && taskFlow.length > page.length) {
          for (let j = taskFlow.lastIndexOf(blocks[0]) - 1; j >= 0 && !tasks.length; j--) {
            const prior = taskFlow[j];
            if (prior.turnId !== turnId) break;
            if (visible(prior)) tasks = legacyTasks(prior, language);
          }
        }
      }
      if (!tasks.length) continue;
      result.set(anchor.id, {
        turnId, tasks, currentPlanTaskId,
        turnStatus: buildTurnPresentationModel({ turn, language }).status,
        isLive: pinned && !closed && (state.isGenerating || state.agentStatus === "running" ||
          state.agentStatus === "pending_review" || turn.status === "executing"),
      });
    }
    return result;
  };
}
