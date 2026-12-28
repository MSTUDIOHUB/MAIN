import { shouldRenderPermissionCapsule } from "../actionRequest";
import { streamingAnswerText } from "../canvasAnswerMarkdown";
import { getCapsuleLiveActivitySnapshot, type CapsuleLiveActivity } from "../capsuleLiveActivity";
import { systemPermissionCopy } from "../systemPermission";
import { formatCapsuleModelDetailWithProgress } from "../capsuleModelContext";
import {
  buildCapsuleDisplayProjection, capsuleToolResultStatus, collectTurnModelFeedbackHistory,
  isTurnInterimFeedbackBlock, pendingCapsuleReply, shouldStreamCommentaryInCapsule,
  type CapsuleActivityLine, type CapsuleModelFeedbackItem,
} from "../capsuleModelFeedback";
import { describeCapsuleToolActivity } from "../capsuleToolActivity";
import { getHarnessActionRunId } from "../harnessCrashTelemetry";
import { resolveConversationTurnIntent } from "../runIntent";
import type { TurnAggregateV1 } from "../runtime-v2/aggregate";
import { normalizeRuntimeV2Checkpoint } from "../runtime-v2/checkpoint";
import { buildInterimCommentaryHistory, trimRepeatedInterimCommentary } from "../runtime-v2/interimCommentary";
import { parseExplicitTextToolEnvelope } from "../runtime-v2/providerLane";
import { hasRuntimeV2UnityProjectFragment } from "../runtime-v2/unityCompilation";
import { sanitizeAssistantDisplayContent } from "../sanitize";
import { resolveSessionRuntimeKey, resolveSessionWorkspaceKey } from "../sessionTypes";
import type { TaskBlock } from "../taskTypes";
import { buildCapsuleStatusProjection, buildPlanExecutionCapsuleProjection, buildTurnPresentationModel } from "../turnPresentation";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import {
  buildPlanTaskEvidenceAudit, deriveVisibleConversationTurnStatus, isConversationTurnRuntimeClosed, isPlanConversationTurn,
} from "../workflowModels";
import type { RemoteCapsule } from "./protocol";
import type { RemoteCapsuleState } from "./turnState";

type Language = "zh" | "en";
type ModelActivity = Extract<CapsuleLiveActivity, { kind: "model" }>;
const modelLabels = {
  preparing: { zh: "正在准备模型请求", en: "Preparing the model request" },
  acquiring_lane: { zh: "正在等待可用模型通道", en: "Waiting for an available model slot" },
  waiting: { zh: "等待模型响应", en: "Waiting for the model" },
  receiving: { zh: "正在接收模型输出", en: "Receiving model output" },
};

function publicText(value: string) {
  // Do this before display sanitization: an unfinished tool call may have
  // its opening tag stripped while its private arguments remain visible.
  const boundary = value.search(/<(?:\|?\/?tool_call|tool_use|function_call|tool_response|tool_result|tool_code|tool|runtime-v2-tools|plan|jobList)(?![\w-])/i);
  const text = streamingAnswerText(sanitizeAssistantDisplayContent(boundary < 0 ? value : value.slice(0, boundary))).trim();
  return parseExplicitTextToolEnvelope(text).length ? "" : text;
}

function modelLine(model: ModelActivity, language: Language): CapsuleActivityLine {
  const processing = model.stage === "waiting" && model.promptProgress;
  const detail = formatCapsuleModelDetailWithProgress(model.context, model.promptProgress, language);
  return {
    title: processing ? (language === "zh" ? "正在处理上下文" : "Processing context") : modelLabels[model.stage][language],
    ...(detail ? { detail: publicText(detail).slice(0, 400) } : {}),
    ...(model.stage === "waiting" ? { waitingSince: model.startedAt } : {}),
  };
}

// A live answer can be either public commentary or the actual chat reply.
// Only commentary belongs in the Capsule, never the model's raw output.
function liveCommentary(aggregate: TurnAggregateV1, model: ModelActivity) {
  if (!model.publicCommentary) return;
  const text = publicText(model.publicCommentary);
  const request = aggregate.events.find(event => event.type === "command.scheduled" &&
    event.command.kind === "request_model" && event.command.idempotencyKey === model.commandKey &&
    isSameCanonicalRunIdentity(event.run, model.run));
  const payload = request?.type === "command.scheduled" ? request.command.payload : undefined;
  if (!shouldStreamCommentaryInCapsule({
    text, strategy: aggregate.strategy,
    mode: typeof payload?.mode === "string" ? payload.mode : undefined,
    conclusionKind: typeof payload?.conclusionKind === "string" ? payload.conclusionKind : undefined,
    allowedToolNames: Array.isArray(payload?.allowedToolNames)
      ? payload.allowedToolNames.filter((item): item is string => typeof item === "string") : undefined,
    canCallTools: model.canCallTools, canConcludeWithProse: model.canConcludeWithProse,
  })) return;
  const history = buildInterimCommentaryHistory(aggregate.events, model.run, model.commandKey);
  if (!history.publishedCurrent) return trimRepeatedInterimCommentary(text, history, true);
}

const MAX_HISTORY = 24;
function publicHistory(items: readonly CapsuleModelFeedbackItem[]) {
  const result: CapsuleModelFeedbackItem[] = [];
  let remaining = 12_000;
  for (let i = items.length - 1; i >= 0 && remaining > 0 && result.length < MAX_HISTORY; i--) {
    const item = items[i];
    const limit = Math.min(remaining, 2_000);
    const text = item.unverified ? publicText(item.content) : item.content;
    const content = text.length > limit ? text.slice(0, limit - 1) + "…" : text;
    if (!content || result[result.length - 1]?.content === content) continue;
    // The desktop dedupe key can include internal provider command identifiers.
    result.push({ key: "feedback-" + i, at: item.at, content,
      ...(item.unverified ? { unverified: true } : {}),
      ...(item.streaming ? { streaming: true } : {}), ...(item.historyOnly ? { historyOnly: true } : {}) });
    remaining -= content.length;
  }
  return result.reverse();
}

/** Presentation only. Permission controls retain their own exact request identities. */
export function projectRemoteCapsule(state: RemoteCapsuleState, language: Language, permissionKey?: string): RemoteCapsule | null {
  const workspaceKey = resolveSessionWorkspaceKey(state.currentWorkspace);
  const sessionKey = resolveSessionRuntimeKey(workspaceKey, state.currentSessionId);
  const sessionEpoch = state.planLifecycle?.sessionEpoch;
  if (!sessionKey || !sessionEpoch || state.planLifecycle.sessionKey !== sessionKey) return null;
  const record = state.sessionsByWorkspace?.[workspaceKey]?.find(item => item.id === state.currentSessionId);
  if (record?.planLifecycleEpoch && record.planLifecycleEpoch !== sessionEpoch) return null;
  let turn;
  for (let i = state.conversationTurns.length - 1; i >= 0; i--) {
    const candidate = state.conversationTurns[i];
    if (state.currentTurnId ? candidate.id === state.currentTurnId : candidate.uiVisibility !== "internal") {
      turn = candidate;
      break;
    }
  }
  if (!turn || turn.uiVisibility === "internal" || isConversationTurnRuntimeClosed(turn.runtimeOutcome)) return null;
  const turnId = turn.id;
  const plan = isPlanConversationTurn(turn);
  const snapshot = plan && state.isPlanApproved && state.planStage !== "completed" &&
    state.planExecutionProgressSnapshot?.turnId === turnId ? state.planExecutionProgressSnapshot : null;
  const active = state.isGenerating || state.agentStatus === "running" ||
    state.agentStatus === "pending_review" || turn.status === "executing";
  const marker = state.harnessRunMarker;
  const markerRun = marker?.sessionKey === sessionKey && marker.turnId === turnId &&
    (marker.status === "running" || marker.status === "paused") ? getHarnessActionRunId(marker) : null;
  const req = state.activeActionRequest;
  const request = req?.status === "pending" && req.sessionKey === sessionKey && req.turnId === turnId &&
    req.runId === markerRun && (req.kind === "tool_permission"
      ? marker?.status === "running" && shouldRenderPermissionCapsule({
          request: req, sessionKey, turnId, runId: markerRun, taskId: state.pendingReviewTaskId, requestId: req.requestId,
        })
      : marker?.status === "paused" && (req.kind !== "plan_review" || (plan && (!req.sessionEpoch || req.sessionEpoch === sessionEpoch))))
    ? req : null;
  if (!active && !request && !snapshot) return null;
  const actionKind = request?.kind || (state.pendingRunDecision &&
    (!state.pendingRunDecision.turnId || state.pendingRunDecision.turnId === turnId) ? "user_choice" : undefined);
  const raw = state.runtimeV2Checkpoints?.[turnId];
  const aggregate = raw ? normalizeRuntimeV2Checkpoint(raw, {
    workspaceKey, sessionKey, sessionEpoch, turnId, clientSubmissionId: turn.clientSubmissionId,
  })?.aggregate : undefined;
  if (raw && (!aggregate || aggregate.terminalOutcome)) return null;
  const run = aggregate?.run;
  // The execution child can appear before its parent's harness marker closes.
  // A background session restored without a marker can still identify its
  // running attempt by the verified checkpoint, never by a live event alone.
  const runId = request?.runId || snapshot?.runId || markerRun ||
    (!marker && active && state.currentTurnId === turnId && run?.status === "running" ? run.identity.runId : undefined);
  const owner = run && run.identity.runId === runId ? run.identity : null;
  const executingPlan = !!(active && owner && run?.status === "running" &&
    aggregate?.strategy === "plan" && aggregate.workPlan?.status === "approved");
  const audit = plan ? buildPlanTaskEvidenceAudit({
    tasks: state.planTasks, evidenceLedger: state.planExecutionEvidenceLedger,
  }) : null;
  const currentTaskId = snapshot && buildPlanExecutionCapsuleProjection({ snapshot, tasks: audit?.tasks, language })?.currentTaskId;
  const statusOverride = turn.status === "planning" && state.agentStatus === "running" && actionKind !== "plan_review"
    ? "planning" : deriveVisibleConversationTurnStatus({
      baseStatus: turn.status, runtimeOutcome: turn.runtimeOutcome, turnIntent: resolveConversationTurnIntent(turn),
      isPinnedPlanTurnVisible: plan, isPlanApproved: state.isPlanApproved, planStage: state.planStage,
      agentStatus: state.agentStatus, hasIncompletePlanTasks: !audit?.allTrustedComplete,
      hasTasksArtifact: !!(state.planTasks?.length || state.planArtifacts?.some(a => a.kind === "tasks")),
    });
  const presentation = buildTurnPresentationModel({ turn, language, statusOverride });
  const status = buildCapsuleStatusProjection({
    language, actionKind, agentStatus: state.agentStatus, isRunActive: active, planContext: aggregate,
    planStage: state.planStage, planExecutionPhase: snapshot?.phase,
    presentation: executingPlan ? { ...presentation, lifecycle: "active", status: "executing" } : presentation,
    currentTaskExecutionKind: executingPlan ? (run?.phase === "validating" ? "validation" : null)
      : audit?.tasks.find(t => t.id === currentTaskId)?.executionKind,
  });
  const blocked = Boolean(actionKind) || ["awaiting_approval", "awaiting_choice", "awaiting_permission"].includes(status.kind);
  const live = active && !blocked && owner && run?.status === "running"
    ? getCapsuleLiveActivitySnapshot().filter(a => isSameCanonicalRunIdentity(owner, a.run)) : [];
  const tools = live.filter(a => a.kind === "tool");
  const waiting = tools.find(item => item.systemPermission);
  // A push must refer to the very same live dispatch shown to this phone.
  // Never put the dispatch key or a command receipt into the phone snapshot.
  if (permissionKey !== undefined && waiting?.key !== permissionKey) return null;
  const systemPermission = waiting?.systemPermission;
  const tool = tools[tools.length - 1];
  const pending = active && !blocked && owner ? pendingCapsuleReply(aggregate, language) : undefined;
  const model = live.find(a => a.kind === "model" && a.commandKey !== pending?.commandKey);
  const commentary = aggregate && model?.kind === "model" ? liveCommentary(aggregate, model) : undefined;

  const blocks: TaskBlock[] = [];
  let legacyTool: Extract<TaskBlock, { type: "tool" }> | undefined;
  const parent = snapshot?.runId ? snapshot.parentRunId :
    marker?.activeRunId === runId ? marker?.activeParentRunId : marker?.parentRunId;
  for (let i = state.taskFlow.length - 1; i >= 0; i--) {
    const block = state.taskFlow[i];
    if (block.turnId !== turnId || block.audience === "internal") continue;
    if (block.type === "user" && !block.runtimeGuidance) break;
    if (!legacyTool && !raw && active && !blocked && runId && block.type === "tool" &&
        block.toolStatus === "running" && block.runId === runId && (block.parentRunId ?? null) === (parent ?? null)) legacyTool = block;
    if (!isTurnInterimFeedbackBlock(block, turnId, sessionKey)) continue;
    const origin = block.publicProgress;
    if (origin && (origin.kind !== "assistant_commentary" || origin.displayTurnId !== turnId || origin.turnId !== turnId)) continue;
    const content = publicText(block.content);
    if (content) blocks.push({ ...block, content });
    if (blocks.length >= MAX_HISTORY) break;
  }
  const history = publicHistory(collectTurnModelFeedbackHistory({
    blocks: blocks.reverse(), displayTurnId: turnId, logicalTurnId: turnId, sessionKey, aggregate, language,
    liveCommentary: commentary, liveCommandKey: model?.commandKey, liveStartedAt: model?.startedAt, liveKey: model?.key,
  }));
  const baseActivityLine = tool || legacyTool ? {
    ...describeCapsuleToolActivity({
      toolName: tool?.toolName || legacyTool?.executionName || legacyTool?.toolName || "",
      target: tool?.target || legacyTool?.target, validation: tool?.validation, workspaceKey, language, live: true,
    }),
    count: tools.length,
  } : model?.kind === "model" ? modelLine(model, language) : { title: status.label };
  const display = buildCapsuleDisplayProjection({
    feedbackHistory: history, hasActionKind: blocked, hasRunningTool: Boolean(tool || legacyTool),
    showActivityAsPrimary: executingPlan, pendingReplyStatus: commentary ? undefined : pending?.statusTitle,
    toolResultStatus: active && owner && !commentary && !pending ? capsuleToolResultStatus(aggregate, language) : undefined,
    baseActivityLine, statusLabel: status.label,
  });
  const compact = (aggregate?.strategy === "plan" || plan) && !state.isPlanApproved && !executingPlan && !snapshot && !blocked;
  // The compact inline view hides model detail. Keep it for the activity popover.
  const line = compact && model ? baseActivityLine : display.activityLine;
  return {
    turnId, runId, status: status.kind, line, history, feedback: display.primaryFeedback, compact,
    ...(systemPermission ? {
      systemPermission, line: systemPermissionCopy(systemPermission, language), feedback: undefined, compact: false,
    } : {}),
    unityFragment: Boolean(active && owner && hasRuntimeV2UnityProjectFragment(aggregate)),
  };
}
