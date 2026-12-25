import type { TaskBlock } from "../taskTypes";
import type { IntentPreflightDiagnostic } from "../intentPreflight";
import type { AttachedFile } from "../attachments";
import type { FeishuRemoteContext } from "../remoteContextTypes";
import {
  GLOBAL_CHAT_KEY,
  resolveSessionRuntimeKey,
  resolveSessionWorkspaceKey,
} from "../sessionTypes";
import type { HarnessRunMarker } from "../harnessCrashTelemetry";
import {
  isTerminalTurnEvent,
  type MainThreadEvent,
} from "../turnEvents";
import {
  isExactUserChoiceResolutionIdentity,
  isMatchingUserChoiceResolution,
  type UserChoiceResolutionIdentity,
} from "../actionRequest";
import {
  normalizeTurnInputContextSignals,
  type TurnInputContextLike,
  type TurnInputContextSignals,
} from "../turnIntake";
import {
  shouldSeedSessionTitle,
  shouldRequestSemanticTurnMetadataForTurn,
  type SessionTitleSeedState,
} from "../intentTitlePolicy";
import type { MainModeKey } from "../mainModes";
import {
  isMainIntentShortcutAllowedInMainMode,
  isPurePlanResumeMetaRequest,
  isResumablePreviousTurnStatus,
  looksLikeExistingPlanExecutionRequest,
  looksLikePlanContinuationOrApprovalInput,
  looksLikePreviousTurnContinuationInput,
  parseMainDebugShortcut,
  parseMainIntentShortcutForMode,
  resolveConversationTurnIntent,
  shouldContinuePreviousTurnFromInput,
  shouldUseBlockingIntentPreflight,
  createPendingDecisionCopy,
  getIntentPolicy,
  inferCommandDirective,
  type CommandDirective,
  type IntentPreflightResult,
  type LegacyWorkflowMode,
  type MainIntentShortcut,
  type PendingRunDecision,
  type PendingRunDecisionChoice,
  type PendingRunDecisionOption,
  type PlanContinuationCandidate,
  type PlanContinuationDecision,
  type ResolvedRunIntent,
  type ResolvedUserIntent,
  type RunIntentResolution,
  type SemanticTaskIntent,
} from "../runIntent";
import { shouldReuseLogicalTurnForSubmission } from "../runIdentity";
import {
  resolvePlanStateHydrationReason,
  type PlanStateHydrationReason,
} from "../planStateHydration";
import {
  isConversationTurnRuntimeClosed,
  isGenericConversationTitle,
  normalizeConversationDisplayTitle,
  resolveTurnResponseLanguage,
  summarizeUserPrompt,
  type ResponseLanguagePolicy,
} from "../workflowModels";
import type {
  ConversationTurn,
  ConversationTurnStatus,
  NormalizedStreamState,
  PendingOperationProposal,
  PlanStage,
  ReplyOption,
} from "../workflowModels";
import { selectRuntimeEngineVersionForNewTurn } from "../runtimeEngineSelection";
import { createPlanLifecycleSessionEpoch } from "../planLifecycle";

const RUN_INTENT_LABELS: Record<ResolvedRunIntent, { zh: string; en: string }> = {
  respond: { zh: "回复", en: "Respond" },
  discuss: { zh: "回复", en: "Respond" },
  plan: { zh: "计划", en: "Plan" },
  execute: { zh: "直接执行", en: "Execute" },
  analyze: { zh: "分析", en: "Analyze" },
  summarize: { zh: "总结", en: "Summarize" },
  report: { zh: "报告", en: "Report" },
};

const PLAN_CONTINUATION_STATUS_GUIDANCE: Record<Exclude<PlanContinuationCandidate["status"], "canceled">, { zh: string; en: string }> = {
  review: {
    zh: "这份计划正在等待审批。请在计划面板查看计划，通过审批后即可执行。",
    en: "This plan is waiting for approval. Review and approve it in the Plan panel to proceed.",
  },
  paused: {
    zh: "这份计划的执行已暂停。请回到原任务，处理待回答的问题或前置条件后继续。",
    en: "This run is paused. Resolve its pending choice or prerequisite to continue.",
  },
  draft: {
    zh: "这份计划仍是草稿。请打开该草稿继续规划，再提交审批。",
    en: "This plan is still a draft. Open the draft to continue planning and submit it for review.",
  },
  completed: {
    zh: "这份计划没有可续跑的剩余工作。如果需要追加任务，请描述新工作。",
    en: "This plan has no remaining work to resume. Describe any new work you want to add.",
  },
};

const RESOLVED_USER_INTENT_KEYS = new Set<ResolvedUserIntent>([
  "respond",
  "discuss",
  "plan",
  "execute",
  "analyze",
  "summarize",
  "report",


]);

export function isResolvedUserIntentChoice(choice: PendingRunDecisionChoice): choice is ResolvedUserIntent {
  return RESOLVED_USER_INTENT_KEYS.has(choice as ResolvedUserIntent);
}

export function buildSubmitInputEnvelope(params: {
  text: string;
  options?: SubmitInputEnvelopeOptions;
  state: SubmitInputEnvelopeState;
  cache: SubmitInputEnvelopeCache;
}): SubmitInputEnvelope {
  const { text, state } = params;
  const options = params.options || {};
  const isHidden = options.hidden === true;
  const createVisibleTurnForHiddenMessage =
    isHidden && options.createVisibleTurnForHiddenMessage === true;
  const hasTurn = (turnId: string | undefined): turnId is string =>
    !!turnId && state.conversationTurns.some((turn) => turn.id === turnId);
  const parentPlanTurnId = hasTurn(options.parentPlanTurnId)
    ? options.parentPlanTurnId
    : null;
  const requestedUiParentTurnId = options.uiParentTurnId || null;
  const uiParentTurnId = hasTurn(options.uiParentTurnId)
    ? options.uiParentTurnId
    : null;
  const mentionSnapshot = options.contextMentionsSnapshot ?? state.contextMentions;
  const attachedFilesSnapshot = options.attachedFilesSnapshot ?? state.attachedFiles;
  const knowledgeReferencesSnapshot = options.knowledgeReferencesSnapshot || [];
  const remoteFeishu = options.remoteFeishu || (
    state.feishuLinkedSessionId === state.currentSessionId && state.feishuLinkedContext
      ? state.feishuLinkedContext
      : undefined
  );
  const currentMainModeKey = state.selectedMainModeKey;
  const languageResolutionInput = text;
  const systemLanguage = state.config.language === "en" ? "en" : "zh";
  const preferredLanguage = isHidden
    ? state.preferredResponseLanguage
    : resolveTurnResponseLanguage({
        text: languageResolutionInput,
        policy: state.config.responseLanguagePolicy,
        systemLanguage,
        fallbackLanguage: systemLanguage,
      });

  return {
    isHidden,
    createVisibleTurnForHiddenMessage,
    parentPlanTurnId,
    requestedUiParentTurnId,
    uiParentTurnId,
    mentionSnapshot,
    attachedFilesSnapshot,
    knowledgeReferencesSnapshot,
    remoteFeishu,
    hasSupplementalInput: mentionSnapshot.length > 0 || attachedFilesSnapshot.length > 0 || knowledgeReferencesSnapshot.length > 0,
    currentMainModeKey,
    languageResolutionInput,
    preferredLanguage,
  };
}

export function buildSubmitIntentConfirmationPendingDecision(params: {
  text: string;
  images?: string[];
  preferredLanguage: "zh" | "en";
  source?: PendingRunDecision["source"];
  decision: Pick<RunIntentResolution, "riskLevel" | "reason"> &
    Partial<Pick<RunIntentResolution, "suggestedIntent" | "decisionOptions">>;
  suggestedIntentFallback?: ResolvedUserIntent;
  titleOverride?: string;
  reasonOverride?: string;
  optionsOverride?: PendingRunDecisionOption[];
}): PendingRunDecision {
  const suggestedIntent =
    params.decision.suggestedIntent ?? params.suggestedIntentFallback ?? "plan";
  const pendingCopy = createPendingDecisionCopy(
    {
      suggestedIntent,
      decisionOptions: params.decision.decisionOptions,
      riskLevel: params.decision.riskLevel,
      reason: params.decision.reason,
    },
    params.preferredLanguage,
  );
  return {
    kind: "intent_confirmation",
    source: params.source ?? "pre_submit",
    originalInput: params.text,
    originalImages: params.images || [],
    suggestedIntent,
    reason: params.reasonOverride ?? pendingCopy.reason,
    title: params.titleOverride ?? pendingCopy.title,
    options: params.optionsOverride?.length ? params.optionsOverride : pendingCopy.options,
  };
}

export function normalizeIntentSummary(summary: string): string {
  return summary.replace(/\s+/g, " ").trim();
}

export function buildRunIntentSummary(params: {
  input: string;
  intent: ResolvedRunIntent;
  language: "zh" | "en";
  preflightSummary?: string | null;
  reason?: string | null;
}): string {
  const fromPreflight = normalizeIntentSummary(params.preflightSummary || "");
  if (fromPreflight) return fromPreflight.length <= 72 ? fromPreflight : `${fromPreflight.slice(0, 72).trim()}...`;

  const label = RUN_INTENT_LABELS[params.intent]?.[params.language] || params.intent;
  const subject = summarizeUserPrompt(params.input, params.language === "zh" ? 34 : 42);
  if (subject && subject !== "新的任务") {
    return params.language === "zh" ? `${label}：${subject}` : `${label}: ${subject}`;
  }

  const reason = normalizeIntentSummary(params.reason || "");
  return reason || (params.language === "zh" ? `${label}：新的任务` : `${label}: New task`);
}

export function buildMainDebugPrompt(feedback: string): string {
  const trimmedFeedback = feedback.trim();
  const feedbackBlock = trimmedFeedback || "未提供反馈正文。请先向用户索取完整反馈内容，再生成 bugfix 计划。";
  return [
    "[MDEBUG: USER FEEDBACK SELF-REPAIR]",
    "以下是来自 MAIN Beta 用户反馈的修复请求。请在当前 MAIN 源码工作区中处理。",
    "",
    "工作流程：",
    "1. 先只读定位相关源码、日志入口、复现路径和可能根因。",
    "2. 基于反馈生成精简的 `.MAIN/plans/bugfix.md`，内容包含：现象、根因假设、影响范围、修复方案、验证方式。",
    "3. 输出审批 Proposal，等待用户批准。",
    "4. 批准前不要修改源码，不要生成 `.MAIN/plans/tasks.md`，不要绕过计划审批。",
    "",
    "用户反馈：",
    feedbackBlock,
  ].join("\n");
}

export interface SubmitPipelineOptions {
  /** Independent user submission from a message bubble, never a continuation grant. */
  fromHistory?: true;
  editedTurnId?: string;
  preparedChatAnswer?: import("../submissionRuntimeContracts").RuntimeV2PreparedChatAnswer;
  preparedWorkspaceRead?: import("../submissionRuntimeContracts").RuntimeV2PreparedWorkspaceRead;
  sourceInvestigationTurnId?: string;
  workspaceInstructionClaim?: import("../workspaceInstruction").WorkspaceInstructionDispatchClaim;
  hidden?: boolean;
  reuseCurrentTurn?: boolean;
  /**
   * Internal durable-admission handoff. Unlike reuseCurrentTurn, this adopts a
   * Turn and user block that must already exist with the exact supplied ids.
   */
  adoptExistingTurn?: boolean;
  /** Exact user block created by durable workspace-instruction admission. */
  admittedUserBlockId?: number;
  turnIdOverride?: string;
  preservePlanState?: boolean;
  resolvedIntent?: ResolvedRunIntent;
  /** Immutable user-selected mode; natural task restrictions still need interpretation. */
  explicitIntent?: ResolvedUserIntent;
  /** Validated task semantics; capability needs never carry approval. */
  semanticIntent?: SemanticTaskIntent;
  /** Semantic selection passed only to the store's exact-plan dispatch check. */
  planContinuation?: PlanContinuationDecision;
  commandDirective?: CommandDirective | null;
  intentSummary?: string;
  turnTitle?: string;
  skipIntentResolution?: boolean;
  skipAutoPlanHydration?: boolean;
  executionConsentGranted?: boolean;
  createVisibleTurnForHiddenMessage?: boolean;
  replyOptionSourceTurnId?: string;
  selectedReplyOptionText?: string;
  replyOptionRequestIdentity?: UserChoiceResolutionIdentity;
  replyOptionIsCustom?: boolean;
  parentRunIdOverride?: string;
  /** Internal identity for replaying the exact durable queued submission. */
  queuedUserMessageId?: string;
  /**
   * Session/workspace identity captured when the user submitted the message.
   * Async continuations must still match it before they can mutate another
   * session. This is a stale-work guard, not an intent authorization.
   */
  submissionOriginSessionKey?: string;
  /** @deprecated Untrusted compatibility field. Store requires a one-shot continuation envelope. */


}

export interface SubmitPipelineSnapshot {
  agentStatus: string;
  currentTurnId: string | null;
  currentSessionKey?: string | null;
  runtimeEvents?: MainThreadEvent[];
  conversationTurns: ConversationTurn[];
  taskFlow: TaskBlock[];
  selectedMainModeKey: MainModeKey;
  currentWorkspace?: string | null;
  contextMentions?: string[];
  attachedFilesCount?: number;
  planArtifactsCount: number;
  planTasksCount?: number;
  planStage: PlanStage;
  isPlanApproved: boolean;
  pendingRunDecision?: PendingRunDecision | null;
  lockedComposerIntent?: MainIntentShortcut | null;
}

export interface SubmitPipelineInput {
  text: string;
  images?: string[];
  options?: SubmitPipelineOptions;
  /** One-shot authorization consumed from the exact visible UI submission envelope. */

  /** Authorization restored only after matching the current queued message id. */

  snapshot: SubmitPipelineSnapshot;
  preferredLanguage?: "zh" | "en";
}

export interface SubmitInputEnvelopeOptions {
  hidden?: boolean;
  createVisibleTurnForHiddenMessage?: boolean;
  parentPlanTurnId?: string;
  uiParentTurnId?: string;
  contextMentionsSnapshot?: string[];
  attachedFilesSnapshot?: Array<AttachedFile | string>;
  knowledgeReferencesSnapshot?: readonly import("../knowledgeReferences").KnowledgeReference[];
  remoteFeishu?: FeishuRemoteContext;
}

export interface SubmitInputEnvelopeState {
  selectedMainModeKey: MainModeKey;
  conversationTurns: Array<Pick<ConversationTurn, "id">>;
  contextMentions: string[];
  attachedFiles: Array<AttachedFile | string>;
  currentWorkspace?: string | null;
  currentSessionId?: number | null;
  feishuLinkedSessionId?: number | null;
  feishuLinkedContext?: FeishuRemoteContext | null;
  preferredResponseLanguage: "zh" | "en";
  workspaceContentVersion: number;
  config: {
    language: string;
    responseLanguagePolicy: ResponseLanguagePolicy;
  };
}

export interface SubmitInputEnvelopeCache {}

export interface SubmitInputEnvelope {
  isHidden: boolean;
  createVisibleTurnForHiddenMessage: boolean;
  parentPlanTurnId: string | null;
  requestedUiParentTurnId: string | null;
  uiParentTurnId: string | null;
  mentionSnapshot: string[];
  attachedFilesSnapshot: Array<AttachedFile | string>;
  knowledgeReferencesSnapshot: readonly import("../knowledgeReferences").KnowledgeReference[];
  remoteFeishu?: FeishuRemoteContext;
  hasSupplementalInput: boolean;
  currentMainModeKey: MainModeKey;
  languageResolutionInput: string;
  preferredLanguage: "zh" | "en";
}

export interface SubmitPendingReviewDecision {
  selectedReplyOption: ReplyOption | null;
  isApprovalBypass: boolean;
  shouldAbortAndStartNewTurn: boolean;
}

export interface SubmitTurnReuseDecision {
  currentTurn: ConversationTurn | null;
  currentTurnReplyOptionBlocks: Array<Extract<TaskBlock, { type: "agent" }>>;
  currentTurnHasReplyOptions: boolean;
  currentTurnIntent: ResolvedRunIntent;
  hasPlanArtifacts: boolean;
  hasApprovedOrExecutingPlanState: boolean;
  planExecutionResumeContinuationTarget: ConversationTurn | null;
  shouldRouteContinuationToPlanResume: boolean;
  shouldContinuePlanIntent: boolean;
  shouldAllowPreviousTurnContinuation: boolean;
  previousTurnContinuationTarget: ConversationTurn | null;
  shouldContinuePreviousTurnIntent: boolean;
  previousTurnContinuationIntent: ResolvedRunIntent | null;
  selectedAwaitingReplyOption: ReplyOption | null;
  shouldAutoResumeChoiceTurn: boolean;
  shouldExplicitlyReuseCurrentTurn: boolean;
  reusableTurnId: string | null;
  reuseCurrentTurn: boolean;
  isInternalTurn: boolean;
  shouldReuseExistingTurnIntent: boolean;
  shouldExecuteOnceFromReplyOption: boolean;
  operationProposalChoiceAction?: ReplyOption["action"];
  preservePlanState: boolean;
}

export interface SubmitPlanHydrationDecision {
  shouldAttempt: boolean;
  reason: PlanStateHydrationReason | null;
}

export interface SubmitShortcutDecision {
  mainDebugShortcut: ReturnType<typeof parseMainDebugShortcut> | null;
  mainIntentShortcut: ReturnType<typeof parseMainIntentShortcutForMode> | null;
  lockedComposerIntent: MainIntentShortcut | null;


  textAfterIntentShortcut: string;
}

export function isExactQueuedMessageReplay(input: {
  queuedMessageId?: string | null;
  replayMessageId?: string | null;
  queuedText?: string | null;
  replayText?: string | null;
  queuedSessionKey?: string | null;
  replaySessionKey?: string | null;
}): boolean {
  const queuedMessageId = String(input.queuedMessageId || "").trim();
  const replayMessageId = String(input.replayMessageId || "").trim();
  const queuedSessionKey = String(input.queuedSessionKey || "").trim();
  const replaySessionKey = String(input.replaySessionKey || "").trim();
  return !(
    !queuedMessageId ||
    queuedMessageId !== replayMessageId ||
    !queuedSessionKey ||
    queuedSessionKey !== replaySessionKey ||
    String(input.queuedText ?? "") !== String(input.replayText ?? "")
  );
}

export type SubmitPipelineRouteKind =
  | "plan_hydration"
  | "agent_loop";

export interface SubmitPipelineEffects {
  abortPendingReview?: SubmitPendingReviewDecision;
  setPendingDecision?: PendingRunDecision;
  startAutoPlanHydration?: PlanStateHydrationReason;
  launchAgentLoop?: boolean;
}

export interface SubmitPipelineDecision {
  routeKind: SubmitPipelineRouteKind;
  text: string;
  originalText: string;
  isHidden: boolean;
  hasSupplementalInput: boolean;
  turnReuse: SubmitTurnReuseDecision;
  pendingReview: SubmitPendingReviewDecision;
  planHydration: SubmitPlanHydrationDecision;
  shortcuts: SubmitShortcutDecision;
  effects: SubmitPipelineEffects;
}

export interface SubmitEffectiveIntentInput {
  text: string;
  preferredLanguage: "zh" | "en";
  options?: SubmitPipelineOptions;
  currentMainModeKey: MainModeKey;
  isHidden: boolean;
  autoApproveTools: boolean;
  fallbackRunIntent: ResolvedRunIntent;
  mainDebugShortcut: ReturnType<typeof parseMainDebugShortcut> | null;
  mainIntentShortcut: ReturnType<typeof parseMainIntentShortcutForMode> | null;
  lockedComposerIntent: MainIntentShortcut | null;


  currentTurn: Pick<ConversationTurn, "userPrompt"> | null;
  currentTurnIntent: ResolvedRunIntent;
  shouldContinuePlanIntent: boolean;
  shouldContinuePreviousTurnIntent: boolean;
  previousTurnContinuationTarget: Pick<ConversationTurn, "userPrompt"> | null;
  previousTurnContinuationIntent: ResolvedRunIntent | null;
  shouldReuseExistingTurnIntent: boolean;
  shouldExecuteOnceFromReplyOption: boolean;
}

export interface SubmitEffectiveIntentDecision {
  effectiveRunIntent: ResolvedRunIntent;
  effectiveIntentSummary: string;
  effectiveCommandDirective: CommandDirective | null;
}

export type SubmitPreflightResultDecisionKind =
  | "ask_user_choice"
  | "ask_execution_confirmation"
  | "resume_with_preflight";

export interface SubmitPreflightResultDecision {
  kind: SubmitPreflightResultDecisionKind;
  pendingRunDecision: PendingRunDecision | null;
  resolvedIntent: ResolvedRunIntent;
  commandDirective: CommandDirective;
  turnTitle?: string;
  intentSummary: string;
  preflightSuggestsOperation: boolean;
  semanticIntent?: SemanticTaskIntent;
  planContinuation?: PlanContinuationDecision;
}

export interface SubmitPreflightStalenessDecision {
  stale: boolean;
  latestInput: string;
  latestChars: number;
  selectedMainModeKey: MainModeKey;
  hasLockedComposerIntent: boolean;
  hasExplicitShortcut: boolean;
}

export interface SubmitPreflightResumeOptions extends SubmitPipelineOptions {
  skipIntentResolution: true;
  resolvedIntent: ResolvedRunIntent;
  commandDirective: CommandDirective;
  turnTitle?: string;
  intentSummary: string;
}

export interface SubmitBlockingPreflightEffect<
  TConfig extends object,
  TOptions extends SubmitPipelineOptions = SubmitPipelineOptions,
> {
  request: {
    input: string;
    language: "zh" | "en";
    mainModeKey: MainModeKey;
    hasWorkspace?: boolean;
    explicitIntent?: ResolvedUserIntent;
    previousRequest?: string;
    planContinuationCandidates?: readonly PlanContinuationCandidate[];
    signal?: AbortSignal;
    isCurrent?: () => boolean;
    onDiagnostic?: (diagnostic: IntentPreflightDiagnostic) => void;
    config: TConfig;
  };
  originalText: string;
  originalComposerInput?: string;
  originalImages?: string[];
  originalOptions?: TOptions;
  originalMainModeKey: MainModeKey;
  preferredLanguage: "zh" | "en";
  resolution: RunIntentResolution;
  sendOriginSessionKey: string | null;
}

export type SubmitPreflightEffectAction<
  TOptions extends SubmitPipelineOptions = SubmitPipelineOptions,
> =
  | {
      kind: "stale_discard";
      log: {
        originalChars: number;
        latestChars: number;
        selectedMainModeKey: MainModeKey;
        hasLockedComposerIntent: boolean;
        hasExplicitShortcut: boolean;
      };
    }
  | {
      kind: "set_pending_decision";
      pendingRunDecision: PendingRunDecision;
    }
  | {
      kind: "skip_inactive_session";
      phase: "intent_preflight";
      sessionKey: string;
    }
  | {
      kind: "conclude_without_execution";
      resultKind: "error" | "blocked";
      summary: string;
    }
  | {
      kind: "resume";
      text: string;
      images?: string[];
      options: TOptions & SubmitPreflightResumeOptions;
    };

export interface SubmitExecutionApprovalDecision {
  locallyRequiresExecutionApproval: boolean;
  pendingRunDecision: PendingRunDecision | null;
}

export interface SubmitRuntimeDecision {
  effectiveWorkflowMode: LegacyWorkflowMode;
  runtimeRunIntent: ResolvedRunIntent;
  effectiveDisplayIntent: ResolvedRunIntent;
  shouldGrantExecutionConsentForTurn: boolean;
  initialTurnStatus: ConversationTurnStatus;
  shouldResetPlanState: boolean;
}

export interface SubmitRunStatePatchInput<TConfig extends object> {
  turnId: string;
  isHidden: boolean;
  currentInput: string;
  preferredLanguage: "zh" | "en";
  shouldArchiveChoiceFeedback: boolean;
  currentNormalizedStreamState: NormalizedStreamState;
  effectiveWorkflowMode: LegacyWorkflowMode;
  preserveComposerMode?: boolean;
  preserveComposerDraft?: boolean;
  preservePlanState: boolean;
  shouldGrantExecutionConsentForTurn: boolean;
  /** Plan execution authority is consumed only after Harness admission. */
  requiresPlanExecutionAdmission?: boolean;
  currentConfig: TConfig;
}

export type SubmitRunStatePatch<TConfig extends object> = {
  currentTurnId: string;
  input: string;
  preferredResponseLanguage: "zh" | "en";
  lockedComposerIntent?: null;
  pendingRunDecision: null;
  activeActionRequest: null;
  isGenerating: true;
  config?: TConfig & { workflowMode: LegacyWorkflowMode };
  elapsedTime: 0;
  normalizedStreamState?: NormalizedStreamState;
  isPlanApproved?: false;
  planApprovalChoice?: null;
  pendingPlanApprovalHandoff?: null;
  planApprovalExecutionStartedForTurnId?: string | null;
  clearedPlanTurnId?: null;
  planAutoResumeCount?: 0;
  planExecutionProgressSnapshot?: null;
  currentTurnExecutionConsent?: { turnId: string; granted: true };
};

export interface SubmitHarnessRunMarkerDraftInput {
  runId: string;
  instanceId: string;
  runSessionKey: string;
  runWorkspace?: string | null;
  runSessionId?: number | null;
  turnId: string;
  effectiveRunIntent: ResolvedRunIntent;
  runtimeRunIntent: ResolvedRunIntent;
  planStage: PlanStage;
  isPlanApproved: boolean;
  messagesLen: number;
  startedAtMs: number;
}

export type SubmitSendGateQueueReason =
  | "generation_in_progress"
  | "agent_running_or_pending_review";

export type SubmitSendGateAllowedBusyReason =
  | "generation_in_progress"
  | "agent_running";

export type SubmitSendGateAction =
  | { kind: "continue" }
  | { kind: "block_empty"; reason: "empty_text_no_images_no_context" }
  | { kind: "queue"; reason: SubmitSendGateQueueReason; agentStatus?: string }
  | { kind: "approve_pending_review" }
  | {
      kind: "reset_stuck_state";
      previousStatus: string;
    };

export interface SubmitSendGateDecision {
  allowHiddenExecutionWhileBusy: boolean;
  allowedBusyReasons: SubmitSendGateAllowedBusyReason[];
  action: SubmitSendGateAction;
}

export interface SubmitSessionBootstrapSession {
  id: number;
  planLifecycleEpoch: string;
  title: string;
  titleSource: "default";
  date: string;
  updatedAt: string;
  updatedAtMs: number;
  active: true;
  storageStatus: "temporary";
  recordingDisabled: boolean;
  messages: [];
}

export interface SubmitSessionBootstrapDecision {
  sessionScopeKey: string;
  ensuredSessionId: number;
  hasValidCurrentSession: boolean;
  autoSession: SubmitSessionBootstrapSession | null;
  runWorkspace: string;
  runScopeKey: string;
  runSessionId: number;
  runSessionKey: string;
  commandIssuedAtMs: number;
  commandIssuedAtIso: string;
}

export interface SubmitSessionBootstrapPatchInput<
  TSession extends { id: number; active?: boolean },
  TAutoApproveScope,
  TWebSearchProvider,
> {
  decision: SubmitSessionBootstrapDecision;
  sessionsByWorkspace: Record<string, TSession[]>;
  activeSessionByWorkspace: Record<string, number | null>;
  autoApproveTools: boolean;
  autoApproveToolScopes: TAutoApproveScope[];
  preferSubagents: boolean;
  webSearchEnabled: boolean;
  webSearchProvider: TWebSearchProvider;
  webSearchSelection?: unknown;
}

export type SubmitSessionBootstrapPatch<
  TSession extends { id: number; active?: boolean },
  TAutoApproveScope,
  TWebSearchProvider,
> = {
  sessionsByWorkspace: Record<string, Array<TSession | SubmitSessionBootstrapSession>>;
  currentSessionId: number;
  activeSessionByWorkspace: Record<string, number | null>;
  autoApproveTools: boolean;
  autoApproveToolScopes: TAutoApproveScope[];
  preferSubagents: boolean;
  webSearchEnabled: boolean;
  webSearchProvider: TWebSearchProvider;
  webSearchSelection?: unknown;
  approvedLocalFileReadPaths: [];
  approvedShellPermissionRules: [];
  readOnlyAutoApproveForSession: false;
};

export interface SubmitTurnTitleDecision {
  turnInputContextSignals: TurnInputContextSignals;
  existingTitle: string;
  optionTitle: string;
  localTurnTitle: string;
  turnTitle: string;
  titleIntentSignature: string;
  shouldSeedSessionTitleForTurn: boolean;
  seededSessionTitleCandidate: string;
}

export interface SubmitSemanticMetadataDecision<TConfig extends object> {
  expectedTurnId: string;
  expectedTurnPrompt: string;
  expectedSessionId: number | null;
  sessionScopeKey: string;
  titleIntentSignature: string;
  seededSessionTitleCandidate: string;
  request: {
    input: string;
    intent: ResolvedRunIntent;
    language: "zh" | "en";
    config: TConfig;
    contextSignals: TurnInputContextSignals;
    priorTurnContext?: {
      userPrompt: string;
      title: string;
      summary: string;
    };
  };
}

export interface SubmitVisibleTurnPatchInput {
  networkRead?: import("../networkRead").NetworkReadPolicy;
  taskFlow: TaskBlock[];
  conversationTurns: ConversationTurn[];
  text: string;
  turnId: string;
  userBlockId: number | null;
  userContextItems?: Extract<TaskBlock, { type: "user" }>["contextItems"];
  images?: string[];
  isHidden: boolean;
  reuseCurrentTurn: boolean;
  adoptExistingTurn?: boolean;
  admittedUserBlockId?: number;
  uiParentTurnId?: string;
  parentPlanTurnId?: string;
  parentPlanTurnDoneSummary: string;
  isInternalTurn: boolean;
  shouldExplicitlyReuseCurrentTurn: boolean;
  shouldAutoResumeChoiceTurn: boolean;
  currentTurnHasReplyOptions: boolean;
  explicitReplyOptionSourceTurnId?: string;
  selectedReplyOptionText?: string;
  submittedChoiceIdentity?: UserChoiceResolutionIdentity;
  effectiveRunIntent: ResolvedRunIntent;
  effectiveDisplayIntent: ResolvedRunIntent;
  effectiveIntentSummary: string;
  effectiveCommandDirective: CommandDirective | null;
  effectiveWorkflowMode: LegacyWorkflowMode;
  initialTurnStatus: ConversationTurnStatus;
  operationProposalChoiceAction?: ReplyOption["action"];
  turnTitle: string;
  createdAtMs: number;
}

export interface SubmitVisibleTurnPatch {
  taskFlow: TaskBlock[];
  conversationTurns: ConversationTurn[];
  userBlock: Extract<TaskBlock, { type: "user" }> | null;
  adoptionDecision: SubmitExistingTurnAdoptionDecision;
  replyOptionArchiveTurnId?: string;
  shouldArchiveChoiceFeedback: boolean;
  selectedChoiceText: string;
  archiveSummary: {
    optionBlocks: number;
    archivedOptionBlocks: number;
    selectedFallbackBlocks: number;
    matchMode: "turn" | "selected_fallback" | "none";
  };
}

export type SubmitExistingTurnAdoptionRejectionReason =
  | "conflicting_turn_ownership"
  | "visible_turn_required"
  | "turn_id_required"
  | "turn_not_found"
  | "turn_identity_not_exact"
  | "turn_closed"
  | "user_block_id_required"
  | "user_block_not_linked"
  | "user_block_not_found"
  | "user_block_identity_not_exact"
  | "user_block_mismatch";

export type SubmitExistingTurnAdoptionDecision =
  | { kind: "not_requested" }
  | { kind: "adopted"; turnId: string; userBlockId: number }
  | {
      kind: "rejected";
      reason: SubmitExistingTurnAdoptionRejectionReason;
      turnId: string | null;
      userBlockId: number | null;
    };

const CLOSED_SUBMIT_ADOPTION_TURN_STATUSES = new Set<ConversationTurnStatus>([
  "completed_with_changes",
  "stopped_no_action",
  "stopped_no_output",
  "done",
  "error",
]);

function rejectSubmitExistingTurnAdoption(params: {
  reason: SubmitExistingTurnAdoptionRejectionReason;
  turnId?: string | null;
  userBlockId?: number | null;
}): SubmitExistingTurnAdoptionDecision {
  return {
    kind: "rejected",
    reason: params.reason,
    turnId: params.turnId || null,
    userBlockId: params.userBlockId ?? null,
  };
}

/**
 * Validates the exact durable Turn/user-block identity before execution may
 * adopt it. `taskFlow` is optional during draft preparation and required by
 * the visible-patch boundary, where the concrete user block is revalidated.
 */
export function resolveSubmitExistingTurnAdoptionDecision(params: {
  adoptExistingTurn?: boolean;
  reuseCurrentTurn?: boolean;
  isHidden?: boolean;
  turnIdOverride?: string;
  admittedUserBlockId?: number;
  conversationTurns: ConversationTurn[];
  taskFlow?: TaskBlock[];
}): SubmitExistingTurnAdoptionDecision {
  if (params.adoptExistingTurn !== true) return { kind: "not_requested" };

  const turnId = String(params.turnIdOverride || "").trim();
  const userBlockId = Number.isSafeInteger(params.admittedUserBlockId)
    ? params.admittedUserBlockId!
    : null;
  if (params.reuseCurrentTurn === true) {
    return rejectSubmitExistingTurnAdoption({
      reason: "conflicting_turn_ownership",
      turnId,
      userBlockId,
    });
  }
  if (params.isHidden === true) {
    return rejectSubmitExistingTurnAdoption({
      reason: "visible_turn_required",
      turnId,
      userBlockId,
    });
  }
  if (!turnId) {
    return rejectSubmitExistingTurnAdoption({
      reason: "turn_id_required",
      userBlockId,
    });
  }

  const matchingTurns = params.conversationTurns.filter((turn) => turn.id === turnId);
  if (matchingTurns.length === 0) {
    return rejectSubmitExistingTurnAdoption({
      reason: "turn_not_found",
      turnId,
      userBlockId,
    });
  }
  if (matchingTurns.length !== 1) {
    return rejectSubmitExistingTurnAdoption({
      reason: "turn_identity_not_exact",
      turnId,
      userBlockId,
    });
  }

  const matchingTurn = matchingTurns[0];
  if (
    CLOSED_SUBMIT_ADOPTION_TURN_STATUSES.has(matchingTurn.status) ||
    isConversationTurnRuntimeClosed(matchingTurn.runtimeOutcome)
  ) {
    return rejectSubmitExistingTurnAdoption({
      reason: "turn_closed",
      turnId,
      userBlockId,
    });
  }
  if (userBlockId == null) {
    return rejectSubmitExistingTurnAdoption({
      reason: "user_block_id_required",
      turnId,
    });
  }
  if (!matchingTurn.blockIds.includes(userBlockId)) {
    return rejectSubmitExistingTurnAdoption({
      reason: "user_block_not_linked",
      turnId,
      userBlockId,
    });
  }

  if (params.taskFlow) {
    const matchingBlocks = params.taskFlow.filter((block) => block.id === userBlockId);
    if (matchingBlocks.length === 0) {
      return rejectSubmitExistingTurnAdoption({
        reason: "user_block_not_found",
        turnId,
        userBlockId,
      });
    }
    if (matchingBlocks.length !== 1) {
      return rejectSubmitExistingTurnAdoption({
        reason: "user_block_identity_not_exact",
        turnId,
        userBlockId,
      });
    }
    const matchingBlock = matchingBlocks[0];
    if (matchingBlock.type !== "user" || matchingBlock.turnId !== turnId) {
      return rejectSubmitExistingTurnAdoption({
        reason: "user_block_mismatch",
        turnId,
        userBlockId,
      });
    }
  }

  return { kind: "adopted", turnId, userBlockId };
}

export function resolveSubmitEffectiveIntentDecision(
  input: SubmitEffectiveIntentInput,
): SubmitEffectiveIntentDecision {
  const {
    text,
    preferredLanguage,
    options,
    fallbackRunIntent,
    mainDebugShortcut,
    mainIntentShortcut,
    lockedComposerIntent,
    currentTurn,
    currentTurnIntent,
    shouldContinuePlanIntent,
    shouldContinuePreviousTurnIntent,
    previousTurnContinuationTarget,
    previousTurnContinuationIntent,
    shouldReuseExistingTurnIntent,
    shouldExecuteOnceFromReplyOption,
  } = input;

  let effectiveRunIntent: ResolvedRunIntent =
    mainDebugShortcut ? "plan" :
    options?.resolvedIntent ||
    lockedComposerIntent ||
    (shouldContinuePlanIntent ? "plan" : null) ||
    (shouldContinuePreviousTurnIntent && previousTurnContinuationIntent ? previousTurnContinuationIntent : null) ||
    (shouldReuseExistingTurnIntent ? currentTurnIntent : fallbackRunIntent);

  let effectiveIntentSummary = normalizeIntentSummary(options?.intentSummary || "");
  let effectiveCommandDirective: CommandDirective | null = options?.commandDirective ?? null;

  if (
    shouldExecuteOnceFromReplyOption &&
    effectiveRunIntent !== "execute"
  ) {
    effectiveRunIntent = "execute";
    effectiveCommandDirective = effectiveCommandDirective || inferCommandDirective(text, effectiveRunIntent, {
      source: "continuation",
    });
    effectiveIntentSummary = effectiveIntentSummary || buildRunIntentSummary({
      input: text,
      intent: effectiveRunIntent,
      language: preferredLanguage,
      reason: preferredLanguage === "en"
        ? "The user selected an execution reply option, so this turn resumes with execute runtime tools."
        : "用户选择了执行型回复选项，本轮使用执行运行能力继续。",
    });
  }


  if (mainDebugShortcut && !effectiveIntentSummary) {
    effectiveIntentSummary = "MDEBUG：用户反馈自修复";
    effectiveCommandDirective = effectiveCommandDirective || inferCommandDirective(text, "plan", { source: "debug" });
  }

  if (shouldContinuePlanIntent && !effectiveIntentSummary) {
    effectiveIntentSummary = buildRunIntentSummary({
      input: currentTurn?.userPrompt || text,
      intent: "plan",
      language: preferredLanguage,
      reason: preferredLanguage === "en"
        ? "Continue the previous planning turn until the plan is produced."
        : "继续上一轮计划目标，直到生成计划结果。",
    });
    effectiveCommandDirective = effectiveCommandDirective || inferCommandDirective(text, "plan", { source: "continuation" });
  }

  if (shouldContinuePreviousTurnIntent && previousTurnContinuationTarget && !effectiveIntentSummary) {
    effectiveIntentSummary = buildRunIntentSummary({
      input: previousTurnContinuationTarget.userPrompt || text,
      intent: previousTurnContinuationIntent || effectiveRunIntent,
      language: preferredLanguage,
      reason: preferredLanguage === "en"
        ? "Continue the previous unfinished turn and complete the remaining work."
        : "继续上一轮未完成内容并完成剩余操作。",
    });
    effectiveCommandDirective = effectiveCommandDirective || inferCommandDirective(
      previousTurnContinuationTarget.userPrompt || text,
      previousTurnContinuationIntent || effectiveRunIntent,
      { source: "continuation" },
    );
  }

  if (lockedComposerIntent && !effectiveIntentSummary) {
    effectiveIntentSummary = buildRunIntentSummary({
      input: text,
      intent: lockedComposerIntent,
      language: preferredLanguage,
      reason: preferredLanguage === "en"
        ? "The user confirmed this composer intent before sending."
        : "用户已在发送前确认本轮胶囊意图。",
    });
    effectiveCommandDirective = effectiveCommandDirective || inferCommandDirective(text, lockedComposerIntent, {
      source: mainIntentShortcut ? "main_shortcut" : "natural_language",
    });
  }

  return {
    effectiveRunIntent,
    effectiveIntentSummary,
    effectiveCommandDirective,
  };
}

function commandDirectiveLooksOperational(commandDirective: CommandDirective): boolean {
  return (
    commandDirective.requiresApproval === true ||
    commandDirective.kind === "file_modify" ||
    commandDirective.kind === "shell" ||
    commandDirective.kind === "git" ||
    commandDirective.kind === "unity" ||
    commandDirective.kind === "mcp"
  );
}

export function resolveSubmitExecutionApprovalDecision(params: {
  text: string;
  images?: string[];
  preferredLanguage: "zh" | "en";
  resolution: RunIntentResolution;
  effectiveCommandDirective: CommandDirective | null;
}): SubmitExecutionApprovalDecision {
  const {
    text,
    images,
    preferredLanguage,
    resolution,
    effectiveCommandDirective,
  } = params;
  const locallyRequiresExecutionApproval =
    resolution.requiresApproval === true ||
    (effectiveCommandDirective ? commandDirectiveLooksOperational(effectiveCommandDirective) : false);

  if (
    resolution.intent === "execute" &&
    locallyRequiresExecutionApproval
  ) {
    return {
      locallyRequiresExecutionApproval,
      pendingRunDecision: buildSubmitIntentConfirmationPendingDecision({
        text,
        images,
        preferredLanguage,
        decision: {
          suggestedIntent: "execute",
          decisionOptions: ["execute", "respond"],
          riskLevel: resolution.riskLevel,
          reason: resolution.reason,
        },
      }),
    };
  }

  return {
    locallyRequiresExecutionApproval,
    pendingRunDecision: null,
  };
}

export function resolveSubmitRuntimeDecision(params: {
  effectiveRunIntent: ResolvedRunIntent;
  runtimeIntentOverride?: ResolvedRunIntent;
  currentMainModeKey: MainModeKey;
  isPlanApproved: boolean;
  autoApproveTools: boolean;
  executionConsentGranted?: boolean;
  shouldExecuteOnceFromReplyOption: boolean;
  preservePlanState: boolean;


  /** A reserved Plan attempt must not inherit generic auto-approval. */
  requiresPlanExecutionAdmission?: boolean;
}): SubmitRuntimeDecision {
  const requestedRuntimeRunIntent = params.runtimeIntentOverride ||
    (params.shouldExecuteOnceFromReplyOption && params.effectiveRunIntent !== "plan"
      ? "execute"
      : params.effectiveRunIntent);
  const runtimeRunIntent = requestedRuntimeRunIntent;
  const effectiveDisplayIntent: ResolvedRunIntent =
    params.effectiveRunIntent === "plan" && runtimeRunIntent === "execute"
      ? "execute"
      : params.effectiveRunIntent;

  return {
    effectiveWorkflowMode: getIntentPolicy(params.effectiveRunIntent).workflowMode,
    runtimeRunIntent,
    effectiveDisplayIntent,
    shouldGrantExecutionConsentForTurn:
      params.requiresPlanExecutionAdmission !== true && (
        // The admitted user request authorizes this Execute Turn. Individual
        // shell, external and destructive actions still pass tool approval;
        // auto-approval controls those reviews, not whether Execute can act.
        (params.effectiveRunIntent === "execute" && runtimeRunIntent === "execute") ||
        params.executionConsentGranted === true ||
        params.shouldExecuteOnceFromReplyOption ||
        params.autoApproveTools === true
      ),
    initialTurnStatus:
      params.effectiveRunIntent === "plan" && !params.isPlanApproved
        ? "planning"
        : "executing",
    shouldResetPlanState: !params.preservePlanState,
  };
}

export function buildSubmitSessionBootstrapDecision(params: {
  currentWorkspace: string | null | undefined;
  currentSessionId: number | null | undefined;
  sessionsByWorkspace: Record<string, Array<{ id: number }>>;
  language: "zh" | "en";
  sessionRecordingEnabled: boolean;
  autoSessionNowMs: number;
  commandIssuedAtMs: number;
}): SubmitSessionBootstrapDecision {
  const sessionScopeKey = resolveSessionWorkspaceKey(params.currentWorkspace);
  const workspaceSessions = params.sessionsByWorkspace[sessionScopeKey] || [];
  const hasValidCurrentSession =
    params.currentSessionId != null &&
    workspaceSessions.some((session) => session.id === params.currentSessionId);
  const ensuredSessionId = hasValidCurrentSession
    ? params.currentSessionId!
    : params.autoSessionNowMs;
  const autoSessionDate = new Date(params.autoSessionNowMs).toISOString();
  const commandIssuedAtIso = new Date(params.commandIssuedAtMs).toISOString();
  const autoSessionTitle = String(params.currentWorkspace || "").trim()
    ? (params.language === "en" ? "New Conversation" : "新会话")
    : (params.language === "en" ? "New Chat" : "新聊天");
  const runWorkspace = String(params.currentWorkspace || "");
  const runScopeKey = sessionScopeKey;
  const runSessionId = ensuredSessionId;
  const runSessionKey = resolveSessionRuntimeKey(runScopeKey, runSessionId)!;

  return {
    sessionScopeKey,
    ensuredSessionId,
    hasValidCurrentSession,
    autoSession: hasValidCurrentSession
      ? null
      : {
          id: ensuredSessionId,
          planLifecycleEpoch: createPlanLifecycleSessionEpoch(params.autoSessionNowMs),
          title: autoSessionTitle,
          titleSource: "default",
          date: autoSessionDate,
          updatedAt: autoSessionDate,
          updatedAtMs: params.autoSessionNowMs,
          active: true,
          storageStatus: "temporary",
          recordingDisabled: !params.sessionRecordingEnabled,
          messages: [],
        },
    runWorkspace,
    runScopeKey,
    runSessionId,
    runSessionKey,
    commandIssuedAtMs: params.commandIssuedAtMs,
    commandIssuedAtIso,
  };
}

export function buildSubmitSessionBootstrapPatch<
  TSession extends { id: number; active?: boolean },
  TAutoApproveScope,
  TWebSearchProvider,
>(
  params: SubmitSessionBootstrapPatchInput<TSession, TAutoApproveScope, TWebSearchProvider>,
): SubmitSessionBootstrapPatch<TSession, TAutoApproveScope, TWebSearchProvider> | null {
  const { decision } = params;
  if (!decision.autoSession) return null;

  return {
    sessionsByWorkspace: {
      ...params.sessionsByWorkspace,
      [decision.sessionScopeKey]: [
        decision.autoSession,
        ...(params.sessionsByWorkspace[decision.sessionScopeKey] || []).map((session) => ({
          ...session,
          active: false,
        })),
      ],
    },
    currentSessionId: decision.ensuredSessionId,
    activeSessionByWorkspace: {
      ...params.activeSessionByWorkspace,
      [decision.sessionScopeKey]: decision.ensuredSessionId,
    },
    autoApproveTools: params.autoApproveTools,
    autoApproveToolScopes: params.autoApproveToolScopes,
    preferSubagents: params.preferSubagents,
    webSearchEnabled: params.webSearchEnabled,
    webSearchProvider: params.webSearchProvider,
    ...(params.webSearchSelection !== undefined ? { webSearchSelection: params.webSearchSelection } : {}),
    approvedLocalFileReadPaths: [],
    approvedShellPermissionRules: [],
    readOnlyAutoApproveForSession: false,
  };
}

export function buildLocalTurnTitle(
  input: string,
  intent: ResolvedRunIntent,
  language: "zh" | "en",
  contextSignals?: TurnInputContextLike,
): string {
  const lowerInput = input.toLowerCase();
  const context = normalizeTurnInputContextSignals(contextSignals);
  if (/(?:codex|plan mode|计划模式|\.main\/plans\/plan\.md|plan\.md|plan_candidate|proposed_plan)/i.test(input)) {
    return language === "en" ? "Codex-style planning flow" : "重构 Codex 式计划流程";
  }
  if (/(?:sidebar|侧边栏|会话).*(?:标题|title)|(?:标题|title).*(?:sidebar|侧边栏|会话)/i.test(input)) {
    return language === "en" ? "Fix semantic session titles" : "修复会话语义标题";
  }
  if (context.imageParts > 0) {
    if (intent === "plan") return language === "en" ? "Plan screenshot-based fix" : "基于截图制定修复方案";
    if (intent === "analyze") return language === "en" ? "Analyze screenshot issue" : "分析截图中的问题";
    return language === "en" ? "Review screenshot context" : "分析截图上下文";
  }
  if (context.mentionedFilePaths.length > 0 || context.attachedFilePaths.length > 0) {
    const fileName = [...context.mentionedFilePaths, ...context.attachedFilePaths][0]?.split(/[\\/]/).pop() || "";
    if (fileName) return language === "en" ? `Analyze ${fileName}` : `分析 ${fileName}`;
    return language === "en" ? "Analyze provided files" : "分析提供的文件";
  }
  const dataKeywords = /表格|excel|xlsx|csv|数据|用户画像|ltv|rfm|k-means|聚类|付费|注册|评论/i;
  if (dataKeywords.test(lowerInput)) {
    return language === "en" ? "Analyze user data" : "分析用户行为数据";
  }
  const cleanedInput = summarizeUserPrompt(input, language === "en" ? 52 : 40);
  if (cleanedInput) return cleanedInput;
  if (intent === "plan") return language === "en" ? "Create analysis plan" : "制定分析计划";
  if (intent === "report") return language === "en" ? "Generate report" : "生成分析报告";
  if (intent === "summarize") return language === "en" ? "Summarize materials" : "总结资料内容";
  if (intent === "analyze") return language === "en" ? "Analyze materials" : "分析资料内容";
  return language === "en" ? "New task" : "新的任务";
}

export function buildTitleIntentSignature(
  input: string,
  intent: ResolvedRunIntent,
  contextSignals?: TurnInputContextLike,
): string {
  const context = normalizeTurnInputContextSignals(contextSignals);
  return [
    intent,
    String(input || "").replace(/\s+/g, " ").trim().slice(0, 160),
    `images:${context.imageParts}`,
    `mentions:${context.mentionedFilePaths.slice(0, 3).join(",")}`,
    `attachments:${context.attachedFilePaths.slice(0, 3).join(",")}`,
  ].join("|");
}

export function resolveSubmitTurnTitleDecision(params: {
  text: string;
  effectiveRunIntent: ResolvedRunIntent;
  preferredLanguage: "zh" | "en";
  isMainDebugShortcut?: boolean;
  contextSignals?: TurnInputContextLike;
  existingTurnTitle?: string | null;
  optionTurnTitle?: string | null;
  activeSession?: SessionTitleSeedState | null;
}): SubmitTurnTitleDecision {
  const turnInputContextSignals = normalizeTurnInputContextSignals(params.contextSignals);
  const existingTitle =
    params.existingTurnTitle && !isGenericConversationTitle(params.existingTurnTitle)
      ? params.existingTurnTitle
      : "";
  const optionTitle =
    params.optionTurnTitle && !isGenericConversationTitle(params.optionTurnTitle)
      ? params.optionTurnTitle
      : "";
  const localTurnTitle = params.isMainDebugShortcut
    ? "MDEBUG：用户反馈自修复"
    : buildLocalTurnTitle(
        params.text,
        params.effectiveRunIntent,
        params.preferredLanguage,
        turnInputContextSignals,
      );
  const turnTitle = normalizeConversationDisplayTitle(
    existingTitle || optionTitle || localTurnTitle,
    params.preferredLanguage === "en" ? 48 : 40,
    localTurnTitle,
  );
  const titleIntentSignature = buildTitleIntentSignature(
    params.text,
    params.effectiveRunIntent,
    turnInputContextSignals,
  );
  const shouldSeedSessionTitleForTurn = shouldSeedSessionTitle(params.activeSession);

  return {
    turnInputContextSignals,
    existingTitle,
    optionTitle,
    localTurnTitle,
    turnTitle,
    titleIntentSignature,
    shouldSeedSessionTitleForTurn,
    seededSessionTitleCandidate: shouldSeedSessionTitleForTurn ? turnTitle : "",
  };
}

export function resolveSubmitSemanticMetadataDecision<TConfig extends object>(params: {
  text: string;
  isHidden: boolean;
  reuseCurrentTurn: boolean;
  optionTurnTitle?: string | null;
  currentMainModeKey: MainModeKey;
  turnId: string;
  ensuredSessionId: number | null | undefined;
  sessionScopeKey: string;
  effectiveRunIntent: ResolvedRunIntent;
  preferredLanguage: "zh" | "en";
  currentConfig: TConfig;
  contextSignals?: TurnInputContextLike;
  priorTurnContext?: {
    userPrompt?: string | null;
    title?: string | null;
    summary?: string | null;
  } | null;
  titleIntentSignature: string;
  seededSessionTitleCandidate: string;
}): SubmitSemanticMetadataDecision<TConfig> | null {
  if (!shouldRequestSemanticTurnMetadataForTurn({
    input: params.text,
    hidden: params.isHidden,
    reuseCurrentTurn: params.reuseCurrentTurn,
    turnTitle: params.optionTurnTitle,
    mainModeKey: params.currentMainModeKey,
  })) {
    return null;
  }

  return {
    expectedTurnId: params.turnId,
    expectedTurnPrompt: params.text.trim(),
    expectedSessionId: params.ensuredSessionId ?? null,
    sessionScopeKey: params.sessionScopeKey,
    titleIntentSignature: params.titleIntentSignature,
    seededSessionTitleCandidate: params.seededSessionTitleCandidate,
    request: {
      input: params.text,
      intent: params.effectiveRunIntent,
      language: params.preferredLanguage,
      config: params.currentConfig,
      contextSignals: normalizeTurnInputContextSignals(params.contextSignals),
      ...(params.priorTurnContext
        ? {
            priorTurnContext: {
              userPrompt: String(
                params.priorTurnContext.userPrompt || "",
              ).trim().slice(0, 800),
              title: String(params.priorTurnContext.title || "")
                .trim().slice(0, 160),
              summary: String(params.priorTurnContext.summary || "")
                .trim().slice(0, 1_200),
            },
          }
        : {}),
    },
  };
}

export function resolveSubmitSendGateDecision(params: {
  text: string;
  imagesLength: number;
  hasSupplementalInput: boolean;
  isHidden: boolean;
  executionConsentGranted?: boolean;
  shouldExecuteOnceFromReplyOption: boolean;
  isGenerating: boolean;
  agentStatus: string;
  hasAbortController: boolean;
  hasCurrentTurn: boolean;
}): SubmitSendGateDecision {
  const isEmptyInput =
    !params.text.trim() &&
    params.imagesLength === 0 &&
    !params.hasSupplementalInput;
  if (isEmptyInput) {
    return {
      allowHiddenExecutionWhileBusy: false,
      allowedBusyReasons: [],
      action: { kind: "block_empty", reason: "empty_text_no_images_no_context" },
    };
  }

  // Execution consent authorizes the operation, not a second runtime owner.
  // Hidden resumes must still wait for the active lease to finish.
  const allowHiddenExecutionWhileBusy = false;
  const allowedBusyReasons: SubmitSendGateAllowedBusyReason[] = [];

  // An exact pending-review ActionDecision resolves the existing owner; it is
  // not a second Run. Handle it before the generic generation busy gate so a
  // durable workspace Turn cannot fall into the legacy queued-message slot.
  if (
    params.agentStatus === "pending_review" &&
    params.hasAbortController &&
    (params.executionConsentGranted === true || params.shouldExecuteOnceFromReplyOption)
  ) {
    return {
      allowHiddenExecutionWhileBusy,
      allowedBusyReasons,
      action: { kind: "approve_pending_review" },
    };
  }

  if (params.isGenerating) {
    if (!allowHiddenExecutionWhileBusy) {
      return {
        allowHiddenExecutionWhileBusy,
        allowedBusyReasons,
        action: { kind: "queue", reason: "generation_in_progress" },
      };
    }
    allowedBusyReasons.push("generation_in_progress");
  }

  if (params.agentStatus === "running" || params.agentStatus === "pending_review") {
    if (!allowHiddenExecutionWhileBusy && !params.hasAbortController) {
      return {
        allowHiddenExecutionWhileBusy,
        allowedBusyReasons,
        action: {
          kind: "reset_stuck_state",
          previousStatus: params.agentStatus,
        },
      };
    }

    if (!allowHiddenExecutionWhileBusy) {
      return {
        allowHiddenExecutionWhileBusy,
        allowedBusyReasons,
        action: {
          kind: "queue",
          reason: "agent_running_or_pending_review",
          agentStatus: params.agentStatus,
        },
      };
    }

    allowedBusyReasons.push("agent_running");
  }

  return {
    allowHiddenExecutionWhileBusy,
    allowedBusyReasons,
    action: { kind: "continue" },
  };
}

export function resolveSubmitPreflightResultDecision(params: {
  text: string;
  images?: string[];
  preferredLanguage: "zh" | "en";
  resolution: RunIntentResolution;
  preflight: IntentPreflightResult | null;
}): SubmitPreflightResultDecision {
  const { text, images, preferredLanguage, preflight } = params;
  // This boundary consumes a validated semantic result, never a lexical
  // suggestion. Missing semantics remain a visible recovery decision.
  const resolvedIntent: ResolvedRunIntent = preflight?.intent ?? "respond";
  const commandDirective: CommandDirective = preflight?.commandDirective ?? {
    kind: "none", source: "preflight", requiresApproval: false,
  };
  const preflightSuggestsOperation = preflight?.intent === "execute";
  if (!preflight) {
    const reason = preferredLanguage === "en"
      ? "MAIN could not interpret this request. Retry or choose how to handle it below; no tools have run."
      : "MAIN 未能解析这条请求。请重试或在下方选择处理方式；尚未执行工具。";
    return {
      kind: "ask_user_choice",
      pendingRunDecision: buildSubmitIntentConfirmationPendingDecision({
        text, images, source: "preflight", preferredLanguage,
        decision: { suggestedIntent: "respond", decisionOptions: ["respond", "plan", "execute"], riskLevel: "low", reason },
        titleOverride: reason,
      }),
      resolvedIntent, commandDirective, intentSummary: reason, preflightSuggestsOperation: false,
    };
  }

  if (preflight?.needsUserChoice) {
    const decisionOptions = preflight.options
      ?.map((option) => option.id)
      .filter(isResolvedUserIntentChoice);
    return {
      kind: "ask_user_choice",
      pendingRunDecision: buildSubmitIntentConfirmationPendingDecision({
        text,
        images,
        source: "preflight",
        preferredLanguage,
        decision: {
          suggestedIntent: preflight.intent,
          decisionOptions,
          riskLevel: preflight.riskLevel ?? "low",
          reason: preflight.reason ?? "",
        },
        titleOverride: preflight.question,
        reasonOverride: preflight.reason,
        optionsOverride: preflight.options,
      }),
      resolvedIntent,
      commandDirective,
      turnTitle: preflight.title,
      intentSummary: buildRunIntentSummary({
        input: text,
        intent: resolvedIntent,
        language: preferredLanguage,
        preflightSummary: preflight.summary,
        reason: preflight.reason,
      }),
      preflightSuggestsOperation,
      semanticIntent: preflight.semantic,
    };
  }

  return {
    kind: "resume_with_preflight",
    pendingRunDecision: null,
    resolvedIntent,
    commandDirective,
    turnTitle: preflight?.title,
    intentSummary: buildRunIntentSummary({
      input: text,
      intent: resolvedIntent,
      language: preferredLanguage,
      preflightSummary: preflight?.summary,
      reason: preflight?.reason,
    }),
    preflightSuggestsOperation,
    semanticIntent: preflight.semantic,
    planContinuation: preflight.planContinuation,
  };
}

export function resolveSubmitPreflightStalenessDecision(params: {
  originalText: string;
  latestInput: string;
  originalMainModeKey: MainModeKey;
  latestMainModeKey: MainModeKey;
  lockedComposerIntent?: MainIntentShortcut | null;
  originalExplicitIntent?: ResolvedUserIntent;
}): SubmitPreflightStalenessDecision {
  const latestInput = params.latestInput.trim();
  const hasComparableLatestInput = latestInput.length > 0;
  const hasExplicitShortcut =
    !!parseMainIntentShortcutForMode(latestInput, params.latestMainModeKey) ||
    !!parseMainDebugShortcut(latestInput);
  const hasLockedComposerIntent = !!params.lockedComposerIntent;
  return {
    stale:
      (hasComparableLatestInput && latestInput !== params.originalText.trim()) ||
      params.latestMainModeKey !== params.originalMainModeKey ||
      (hasLockedComposerIntent && params.lockedComposerIntent !== params.originalExplicitIntent),
    latestInput,
    latestChars: latestInput.length,
    selectedMainModeKey: params.latestMainModeKey,
    hasLockedComposerIntent,
    hasExplicitShortcut,
  };
}

export function buildSubmitBlockingPreflightEffect<
  TConfig extends object,
  TOptions extends SubmitPipelineOptions = SubmitPipelineOptions,
>(params: {
  resolution: RunIntentResolution;
  currentMainModeKey: MainModeKey;
  hasWorkspace?: boolean;
  explicitIntent?: ResolvedUserIntent;
  previousRequest?: string;
  planContinuationCandidates?: readonly PlanContinuationCandidate[];
  text: string;
  originalComposerInput?: string;
  images?: string[];
  options?: TOptions;
  preferredLanguage: "zh" | "en";
  currentConfig: TConfig;
  sendOriginSessionKey: string | null;
}): SubmitBlockingPreflightEffect<TConfig, TOptions> | null {
  if (!shouldUseBlockingIntentPreflight(params.resolution, params.currentMainModeKey, params.text, params.hasWorkspace)) {
    return null;
  }

  return {
    request: {
      input: params.text,
      language: params.preferredLanguage,
      mainModeKey: params.currentMainModeKey,
      ...(params.hasWorkspace ? { hasWorkspace: true } : {}),
      ...(params.explicitIntent ? { explicitIntent: params.explicitIntent } : {}),
      ...(params.previousRequest ? { previousRequest: params.previousRequest } : {}),
      ...(params.hasWorkspace && params.planContinuationCandidates?.length
        ? { planContinuationCandidates: params.planContinuationCandidates } : {}),
      config: params.currentConfig,
    },
    originalText: params.text,
    originalComposerInput: params.originalComposerInput,
    originalImages: params.images,
    originalOptions: params.options,
    originalMainModeKey: params.currentMainModeKey,
    preferredLanguage: params.preferredLanguage,
    resolution: params.resolution,
    sendOriginSessionKey: params.sendOriginSessionKey,
  };
}

export function buildSubmitPreflightResumeOptions<
  TOptions extends SubmitPipelineOptions = SubmitPipelineOptions,
>(params: {
  options?: TOptions;
  decision: SubmitPreflightResultDecision;
}): TOptions & SubmitPreflightResumeOptions {
  return {
    ...(params.options || {}),
    resolvedIntent: params.decision.resolvedIntent,
    semanticIntent: params.decision.semanticIntent,
    planContinuation: params.decision.planContinuation,
    commandDirective: params.decision.commandDirective,
    skipIntentResolution: true,
    turnTitle: params.decision.turnTitle,
    intentSummary: params.decision.intentSummary,
  } as TOptions & SubmitPreflightResumeOptions;
}

export function resolveSubmitPreflightEffectAction<
  TConfig extends object,
  TOptions extends SubmitPipelineOptions = SubmitPipelineOptions,
>(params: {
  effect: SubmitBlockingPreflightEffect<TConfig, TOptions>;
  preflight: IntentPreflightResult | null;
  failureCode?: IntentPreflightDiagnostic["code"];
  latestInput: string;
  latestMainModeKey: MainModeKey;
  lockedComposerIntent?: MainIntentShortcut | null;
  isOriginSessionActive: boolean;
  isOriginOwnerCurrent?: boolean;
}): SubmitPreflightEffectAction<TOptions> {
  const staleness = resolveSubmitPreflightStalenessDecision({
    originalText: params.effect.originalComposerInput ?? params.effect.originalText,
    latestInput: params.latestInput,
    originalMainModeKey: params.effect.originalMainModeKey,
    latestMainModeKey: params.latestMainModeKey,
    lockedComposerIntent: params.lockedComposerIntent,
    originalExplicitIntent: params.effect.request.explicitIntent,
  });

  const isQueuedReplay = !!params.effect.originalOptions?.queuedUserMessageId;
  const independentDraft = params.effect.originalOptions?.fromHistory &&
    params.latestMainModeKey === params.effect.originalMainModeKey;
  if (staleness.stale && !isQueuedReplay && !independentDraft) {
    return {
      kind: "stale_discard",
      log: {
        originalChars: params.effect.originalText.trim().length,
        latestChars: staleness.latestChars,
        selectedMainModeKey: staleness.selectedMainModeKey,
        hasLockedComposerIntent: staleness.hasLockedComposerIntent,
        hasExplicitShortcut: staleness.hasExplicitShortcut,
      },
    };
  }

  if (
    (params.effect.sendOriginSessionKey && !params.isOriginSessionActive) ||
    ((params.effect.request.hasWorkspace || isQueuedReplay) && params.isOriginOwnerCurrent !== true)
  ) {
    return {
      kind: "skip_inactive_session",
      phase: "intent_preflight",
      sessionKey: params.effect.sendOriginSessionKey || "",
    };
  }

  if (params.effect.request.hasWorkspace && !params.preflight) {
    const english = params.effect.preferredLanguage === "en";
    const summary = params.failureCode === "network_error"
      ? english
        ? "MAIN could not connect to the model service. Check that the service is running and the endpoint is correct, then retry. No tools ran."
        : "无法连接模型服务。请确认服务已启动、连接地址正确后重试。本轮未执行工具。"
      : english
        ? "MAIN could not interpret this request because semantic routing failed or returned an incomplete result. No tools ran. Please retry."
        : "语义解析请求失败或返回不完整结果，MAIN 未能确定本轮目标，尚未执行工具。请重试。";
    return {
      kind: "conclude_without_execution",
      resultKind: "error",
      summary,
    };
  }
  let planContinuation = params.preflight?.planContinuation;
  if (planContinuation?.kind === "ambiguous") {
    // This choice changes the exact source and potentially the strategy. A
    // generic in-Run reply would resume an unbound Turn, so ask for a new
    // submission before admitting discovery or any effect.
    const ids = new Set(planContinuation.candidateIds);
    const choices = params.effect.request.planContinuationCandidates?.filter(candidate => ids.has(candidate.id))
      .map(candidate => (candidate.title?.trim() || candidate.objective).replace(/\s+/g, " ").slice(0, 160)) || [];
    const question = params.effect.preferredLanguage === "en"
      ? "Which plan do you mean? In your next message, name the plan and what you want to do with it."
      : "你指的是哪一份计划？请在下一条消息里说明计划名称，以及你希望怎样处理。";
    return {
      kind: "conclude_without_execution",
      resultKind: "blocked",
      summary: [question, choices.map(choice => `- ${choice}`).join("\n")].filter(Boolean).join("\n\n"),
    };
  }
  if (planContinuation) {
    const { candidateId, kind } = planContinuation;
    const selected = params.effect.request.planContinuationCandidates?.find(candidate => candidate.id === candidateId);
    const language = params.effect.preferredLanguage;
    if (!selected) {
      return { kind: "conclude_without_execution", resultKind: "blocked", summary: language === "en"
        ? "The selected plan is no longer available in this session. Name an available plan in your next message."
        : "当前会话中已无法找到这份计划。请在下一条消息里说明可用的计划名称。" };
    }
    if (selected.status !== "canceled" && kind !== "discuss") {
      if (kind === "revise" && params.effect.request.explicitIntent === "plan") {
        // An explicit Plan may use the regular review path for a new revision.
        // Do not pass an unavailable execution source to the store.
        planContinuation = undefined;
      } else if (
        kind === "continue" &&
        selected.status === "completed" &&
        !isPurePlanResumeMetaRequest(params.effect.originalText, params.preflight?.semantic)
      ) {
        // The referenced plan has already finished all planned work, and the user
        // described concrete new diagnostic/implementation/operation work rather
        // than a bare "continue the plan" meta-request. Route as a fresh turn.
        planContinuation = undefined;
      } else {
        const summary = kind === "continue" ? PLAN_CONTINUATION_STATUS_GUIDANCE[selected.status][language]
          : language === "en" ? "To revise this plan, select Plan mode and describe the changes."
          : "如需修订这份计划，请选择计划模式并说明要改动的内容。";
        return { kind: "conclude_without_execution", resultKind: "blocked", summary };
      }
    }
  }
  const openWorkspaceFlexiblePromote =
    params.effect.request.hasWorkspace === true &&
    params.effect.originalMainModeKey === "main_mode" &&
    !params.effect.request.explicitIntent &&
    !!params.preflight &&
    !params.preflight.planContinuation &&
    !params.preflight.preparedChatAnswer &&
    !params.preflight.needsUserChoice &&
    params.preflight.intent === "analyze" &&
    !params.preflight.semantic?.forbiddenCapabilities?.includes("workspace_write") &&
    params.preflight.semantic?.answerFormat !== "canvas";
  const effectivePreflight = params.preflight
    ? {
        ...params.preflight,
        ...(openWorkspaceFlexiblePromote ? { intent: "execute" as const } : {}),
        planContinuation,
        ...(params.effect.request.hasWorkspace ? { needsUserChoice: false } : {}),
      }
    : params.preflight;
  const preflightDecision = resolveSubmitPreflightResultDecision({
    text: params.effect.originalText,
    images: params.effect.originalImages,
    preferredLanguage: params.effect.preferredLanguage,
    resolution: params.effect.resolution,
    // Workspace clarifications enter a durable Runtime pause on the admitted
    // Turn. They are neither a new execution approval nor a blocked final.
    preflight: effectivePreflight,
  });

  if (
    preflightDecision.kind === "ask_user_choice" ||
    preflightDecision.kind === "ask_execution_confirmation"
  ) {
    return {
      kind: "set_pending_decision",
      pendingRunDecision: preflightDecision.pendingRunDecision!,
    };
  }

  return {
    kind: "resume",
    text: params.effect.originalText,
    images: params.effect.originalImages,
    options: buildSubmitPreflightResumeOptions({
      options: params.preflight?.preparedChatAnswer || params.preflight?.preparedWorkspaceRead || params.preflight?.sourceInvestigationTurnId
        ? { ...params.effect.originalOptions as TOptions, preparedChatAnswer: params.preflight.preparedChatAnswer,
          preparedWorkspaceRead: params.preflight.preparedWorkspaceRead, sourceInvestigationTurnId: params.preflight.sourceInvestigationTurnId }
        : params.effect.originalOptions,
      decision: preflightDecision,
    }),
  };
}

export function hasOperationApprovalReplyOption(replyOptions: ReplyOption[]): boolean {
  return replyOptions.some((option) =>
    option.action === "approve_operation_once" ||
    option.action === "execute_once" ||
    option.source === "proposal_follow_up" ||
    option.source === "operation_approval"
  );
}

export function replyOptionMatchesSelectedText(
  replyOptions: ReplyOption[],
  selectedChoiceText: string,
): boolean {
  const selected = selectedChoiceText.trim();
  if (!selected) return false;
  return replyOptions.some((option) =>
    String(option.value || "").trim() === selected ||
    String(option.label || "").trim() === selected
  );
}

export function findReplyOptionMatchingSelectedText(
  replyOptions: ReplyOption[],
  selectedChoiceText: string,
): ReplyOption | null {
  const selected = selectedChoiceText.trim();
  if (!selected) return null;
  return replyOptions.find((option) =>
    String(option.value || "").trim() === selected ||
    String(option.label || "").trim() === selected
  ) || null;
}

export function archiveReplyOptionBlocksForChoice(
  taskFlow: TaskBlock[],
  turnId: string | undefined,
  selectedChoiceText: string,
  submittedChoiceIdentity?: UserChoiceResolutionIdentity,
): {
  taskFlow: TaskBlock[];
  archivedCount: number;
  exactTurnOptionBlocks: number;
  selectedFallbackBlocks: number;
  matchMode: "turn" | "selected_fallback" | "none";
} {
  const hasSubmittedChoiceIdentity = !!submittedChoiceIdentity;
  const exactTurnOptionBlocks = turnId
    ? taskFlow.filter((block) =>
        block.turnId === turnId &&
        block.type === "agent" &&
        Array.isArray(block.options) &&
        block.options.length > 0 &&
        (hasSubmittedChoiceIdentity
          ? isExactUserChoiceResolutionIdentity(block.choiceRequest, submittedChoiceIdentity)
          : !block.choiceRequest)
      ).length
    : 0;
  const useSelectedFallback =
    !hasSubmittedChoiceIdentity &&
    exactTurnOptionBlocks === 0 &&
    selectedChoiceText.trim().length > 0;
  let archivedCount = 0;
  let selectedFallbackBlocks = 0;
  const nextTaskFlow = taskFlow.map((block) => {
    if (
      block.type !== "agent" ||
      !Array.isArray(block.options) ||
      block.options.length === 0
    ) {
      return block;
    }
    // Structured choices are one-shot capabilities. Only the exact submitted
    // identity may consume them; legacy Turn/text matching is intentionally
    // limited to option blocks that predate choiceRequest identities.
    const matchesTurn = !!turnId && block.turnId === turnId && (
      hasSubmittedChoiceIdentity
        ? isExactUserChoiceResolutionIdentity(block.choiceRequest, submittedChoiceIdentity)
        : !block.choiceRequest
    );
    const matchesFallback =
      useSelectedFallback &&
      !block.choiceRequest &&
      replyOptionMatchesSelectedText(block.options, selectedChoiceText);
    if (!matchesTurn && !matchesFallback) return block;
    archivedCount += 1;
    if (matchesFallback && !matchesTurn) selectedFallbackBlocks += 1;
    return {
      ...block,
      options: undefined,
      choiceRequest: undefined,
      archivedAfterChoice: true,
      ...(hasOperationApprovalReplyOption(block.options) ? { archivedProposal: true } : {}),
      ...(selectedChoiceText.trim() ? { selectedOption: selectedChoiceText.trim() } : {}),
    };
  });

  return {
    taskFlow: nextTaskFlow,
    archivedCount,
    exactTurnOptionBlocks,
    selectedFallbackBlocks,
    matchMode: archivedCount > 0
      ? exactTurnOptionBlocks > 0
        ? "turn"
        : "selected_fallback"
      : "none",
  };
}

export function archiveConsumedReplyOptionsFromTaskFlow(taskFlow: TaskBlock[]): TaskBlock[] {
  let changed = false;
  const selectedUsersByTurn = new Map<string, Array<Extract<TaskBlock, { type: "user" }>>>();
  taskFlow.forEach((block) => {
    if (block.type !== "user" || !block.turnId) return;
    const existing = selectedUsersByTurn.get(block.turnId) || [];
    existing.push(block);
    selectedUsersByTurn.set(block.turnId, existing);
  });
  const nextTaskFlow = taskFlow.map((block, index) => {
    if (
      block.type !== "agent" ||
      !Array.isArray(block.options) ||
      block.options.length === 0 ||
      // There is no submitted request identity in this normalization path.
      // Never infer consumption of a structured permission from Turn/text.
      !!block.choiceRequest
    ) {
      return block;
    }
    const turnUsers = block.turnId ? selectedUsersByTurn.get(block.turnId) || [] : [];
    const selectedUserBlock =
      (
        taskFlow
          .slice(index + 1)
          .find((candidate) =>
            candidate.turnId === block.turnId &&
            candidate.type === "user" &&
            replyOptionMatchesSelectedText(block.options!, String(candidate.content || ""))
          ) as Extract<TaskBlock, { type: "user" }> | undefined
      ) ||
      turnUsers.find((candidate) =>
        replyOptionMatchesSelectedText(block.options!, String(candidate.content || ""))
      );
    if (!selectedUserBlock) return block;
    changed = true;
    const selected = String(selectedUserBlock.content || "").trim();
    return {
      ...block,
      options: undefined,
      choiceRequest: undefined,
      archivedAfterChoice: true,
      ...(hasOperationApprovalReplyOption(block.options) ? { archivedProposal: true } : {}),
      ...(selected ? { selectedOption: selected } : {}),
    };
  });
  return changed ? nextTaskFlow : taskFlow;
}

export function normalizeTaskFlowPatchForConsumedReplyOptions<T extends Record<string, unknown>>(
  patch: T,
): T {
  if (!Array.isArray((patch as any).taskFlow)) return patch;
  const taskFlow = (patch as any).taskFlow as TaskBlock[];
  const normalizedTaskFlow = archiveConsumedReplyOptionsFromTaskFlow(taskFlow);
  return normalizedTaskFlow === taskFlow
    ? patch
    : ({ ...patch, taskFlow: normalizedTaskFlow } as T);
}

export function applyOperationProposalChoice(
  proposal: PendingOperationProposal | undefined,
  action?: ReplyOption["action"],
): PendingOperationProposal | undefined {
  if (!proposal) return proposal;
  if (action === "approve_operation_once" || action === "execute_once") {
    return {
      ...proposal,
      approvalStatus: "approved",
      approvedAt: Date.now(),
    };
  }
  if (action === "adjust_plan") {
    return {
      ...proposal,
      approvalStatus: "adjusting",
    };
  }
  if (action === "cancel_operation") {
    return {
      ...proposal,
      approvalStatus: "cancelled",
    };
  }
  return proposal;
}

export function buildSubmitVisibleTurnPatch(
  params: SubmitVisibleTurnPatchInput,
): SubmitVisibleTurnPatch {
  const adoptionDecision = resolveSubmitExistingTurnAdoptionDecision({
    adoptExistingTurn: params.adoptExistingTurn,
    reuseCurrentTurn: params.reuseCurrentTurn,
    isHidden: params.isHidden,
    turnIdOverride: params.turnId,
    admittedUserBlockId: params.admittedUserBlockId,
    conversationTurns: params.conversationTurns,
    taskFlow: params.taskFlow,
  });
  if (adoptionDecision.kind === "rejected") {
    return {
      taskFlow: params.taskFlow,
      conversationTurns: params.conversationTurns,
      userBlock: null,
      adoptionDecision,
      replyOptionArchiveTurnId: undefined,
      shouldArchiveChoiceFeedback: false,
      selectedChoiceText: "",
      archiveSummary: {
        optionBlocks: 0,
        archivedOptionBlocks: 0,
        selectedFallbackBlocks: 0,
        matchMode: "none",
      },
    };
  }
  if (!params.isHidden && params.userBlockId == null) {
    throw new Error("userBlockId is required for visible submit turns");
  }

  const isAdoptedTurn = adoptionDecision.kind === "adopted";
  const replyOptionArchiveTurnId = params.explicitReplyOptionSourceTurnId ||
    params.submittedChoiceIdentity?.turnId ||
    (isAdoptedTurn
      ? undefined
      :
      ((params.shouldExplicitlyReuseCurrentTurn || params.shouldAutoResumeChoiceTurn) &&
      params.currentTurnHasReplyOptions
        ? params.turnId
        : undefined));
  const shouldArchiveChoiceFeedback = !params.isHidden && !!replyOptionArchiveTurnId;
  const selectedChoiceText = shouldArchiveChoiceFeedback
    ? String(params.selectedReplyOptionText || params.text || "").trim()
    : "";
  const archiveResult = shouldArchiveChoiceFeedback
    ? archiveReplyOptionBlocksForChoice(
        params.taskFlow,
        replyOptionArchiveTurnId,
        selectedChoiceText,
        params.submittedChoiceIdentity,
      )
    : {
        taskFlow: params.taskFlow,
        archivedCount: 0,
        exactTurnOptionBlocks: 0,
        selectedFallbackBlocks: 0,
        matchMode: "none" as const,
      };
  const adoptedUserBlock = isAdoptedTurn
    ? params.taskFlow.find(
        (block): block is Extract<TaskBlock, { type: "user" }> =>
          block.id === adoptionDecision.userBlockId &&
          block.type === "user" &&
          block.turnId === adoptionDecision.turnId,
      ) || null
    : null;
  const userBlock: Extract<TaskBlock, { type: "user" }> | null = isAdoptedTurn
    ? adoptedUserBlock
    : params.isHidden
      ? null
      : {
        id: params.userBlockId!,
        turnId: params.turnId,
        type: "user",
        content: params.text,
        ...(params.userContextItems && params.userContextItems.length > 0
          ? { contextItems: params.userContextItems }
          : {}),
        ...(params.images && params.images.length > 0 ? { images: params.images } : {}),
        };
  const taskFlow = userBlock && !isAdoptedTurn
    ? [...archiveResult.taskFlow, userBlock]
    : archiveResult.taskFlow;

  const autoCollapsePreviousTurnForNewTurn = (turns: ConversationTurn[]): ConversationTurn[] => {
    if (params.isHidden || params.reuseCurrentTurn || isAdoptedTurn || turns.length === 0) return turns;
    const previousTurnIndex = turns.length - 1;
    const previousTurn = turns[previousTurnIndex];
    if (!previousTurn || (previousTurn.processCollapsed ?? previousTurn.collapsed)) return turns;
    return turns.map((turn, index) =>
      index === previousTurnIndex ? { ...turn, processCollapsed: true, collapsed: true } : turn,
    );
  };

  const markParentPlanTurnDoneForExecution = (turns: ConversationTurn[]): ConversationTurn[] => {
    if (!params.parentPlanTurnId) return turns;
    return turns.map((turn) =>
      turn.id === params.parentPlanTurnId
        ? {
            ...turn,
            status: "done" as const,
            summary: params.parentPlanTurnDoneSummary,
          }
        : turn,
    );
  };

  const updateExistingTurn = (turn: ConversationTurn): ConversationTurn =>
    turn.id === params.turnId
      ? (() => {
          const preservePlanIdentity =
            !isAdoptedTurn &&
            turn.intent === "plan" &&
            params.effectiveRunIntent === "execute";
          return {
          ...turn,
          ...(isAdoptedTurn
            ? {
                title: params.turnTitle,
                ...(turn.workspaceInstructionSource === "plan_adjustment" && !turn.parentPlanTurnId &&
                    params.parentPlanTurnId && params.parentPlanTurnId !== turn.id ? { parentPlanTurnId: params.parentPlanTurnId } : {}),
              }
            : {}),
          status: params.initialTurnStatus,
          runtimeEngineVersion: selectRuntimeEngineVersionForNewTurn(
            params.effectiveRunIntent,
          ),
          intent: preservePlanIdentity ? "plan" : params.effectiveRunIntent,
          displayIntent: params.effectiveDisplayIntent,
          intentSummary: isAdoptedTurn
            ? params.effectiveIntentSummary
            : turn.intentSummary || params.effectiveIntentSummary,
          commandDirective: isAdoptedTurn
            ? params.effectiveCommandDirective || undefined
            : turn.commandDirective || params.effectiveCommandDirective || undefined,
          pendingOperationProposal: applyOperationProposalChoice(
            turn.pendingOperationProposal,
            params.operationProposalChoiceAction,
          ),
          mode: preservePlanIdentity ? "plan" : params.effectiveWorkflowMode,
          ...(userBlock && !turn.blockIds.includes(userBlock.id)
            ? { blockIds: [...turn.blockIds, userBlock.id] }
            : {}),
          };
        })()
      : turn;

  if (params.reuseCurrentTurn || isAdoptedTurn) {
    return {
      taskFlow,
      conversationTurns: params.conversationTurns.map(updateExistingTurn),
      userBlock,
      adoptionDecision,
      replyOptionArchiveTurnId,
      shouldArchiveChoiceFeedback,
      selectedChoiceText,
      archiveSummary: {
        optionBlocks: archiveResult.exactTurnOptionBlocks,
        archivedOptionBlocks: archiveResult.archivedCount,
        selectedFallbackBlocks: archiveResult.selectedFallbackBlocks,
        matchMode: archiveResult.matchMode,
      },
    };
  }

  const baseTurns = markParentPlanTurnDoneForExecution(
    autoCollapsePreviousTurnForNewTurn(params.conversationTurns).map((turn) =>
      !userBlock && params.uiParentTurnId && turn.id === params.uiParentTurnId
        ? {
            ...turn,
            status: params.initialTurnStatus,
            intent: turn.intent || params.effectiveRunIntent,
            displayIntent: turn.displayIntent || params.effectiveDisplayIntent,
          }
        : turn,
    ),
  );
  const newTurn: ConversationTurn = userBlock
    ? {
        id: params.turnId,
        networkRead: params.networkRead,
        runtimeEngineVersion: selectRuntimeEngineVersionForNewTurn(params.effectiveRunIntent),
        userPrompt: params.text,
        title: params.turnTitle,
        intentSummary: params.effectiveIntentSummary,
        commandDirective: params.effectiveCommandDirective || undefined,
        mode: params.effectiveWorkflowMode,
        intent: params.effectiveRunIntent,
        displayIntent: params.effectiveDisplayIntent,
        status: params.initialTurnStatus,
        summary: "",
        blockIds: [userBlock.id],
        processCollapsed: false,
        collapsed: false,
        createdAt: params.createdAtMs,
      }
    : {
        id: params.turnId,
        networkRead: params.networkRead,
        runtimeEngineVersion: selectRuntimeEngineVersionForNewTurn(params.effectiveRunIntent),
        userPrompt: params.text,
        title: params.turnTitle,
        intentSummary: params.effectiveIntentSummary,
        commandDirective: params.effectiveCommandDirective || undefined,
        uiVisibility: params.isInternalTurn ? "internal" : "visible",
        ...(params.parentPlanTurnId ? { parentPlanTurnId: params.parentPlanTurnId } : {}),
        mode: params.effectiveWorkflowMode,
        intent: params.effectiveRunIntent,
        displayIntent: params.effectiveDisplayIntent,
        status: params.initialTurnStatus,
        summary: "",
        blockIds: [],
        processCollapsed: false,
        collapsed: false,
        createdAt: params.createdAtMs,
      };

  return {
    taskFlow,
    conversationTurns: [...baseTurns, newTurn],
    userBlock,
    adoptionDecision,
    replyOptionArchiveTurnId,
    shouldArchiveChoiceFeedback,
    selectedChoiceText,
    archiveSummary: {
      optionBlocks: archiveResult.exactTurnOptionBlocks,
      archivedOptionBlocks: archiveResult.archivedCount,
      selectedFallbackBlocks: archiveResult.selectedFallbackBlocks,
      matchMode: archiveResult.matchMode,
    },
  };
}

export function buildSubmitRunStatePatch<TConfig extends object>(
  params: SubmitRunStatePatchInput<TConfig>,
): SubmitRunStatePatch<TConfig> {
  const shouldGrantExecutionConsentForTurn =
    params.shouldGrantExecutionConsentForTurn &&
    params.requiresPlanExecutionAdmission !== true;
  return {
    currentTurnId: params.turnId,
    input: params.isHidden || params.preserveComposerDraft ? params.currentInput : "",
    preferredResponseLanguage: params.preferredLanguage,
    ...(params.shouldArchiveChoiceFeedback
      ? {
          normalizedStreamState: {
            ...params.currentNormalizedStreamState,
            replyOptions: [],
            finishReason: null,
          },
        }
      : {}),
    ...(params.preserveComposerMode ? {} : {
      ...(params.preserveComposerDraft ? {} : { lockedComposerIntent: null }),
      config: { ...params.currentConfig, workflowMode: params.effectiveWorkflowMode },
    }),
    pendingRunDecision: null,
    activeActionRequest: null,
    isGenerating: true,
    ...(params.preservePlanState
      ? {}
      : {
          isPlanApproved: false,
          planApprovalChoice: null,
          pendingPlanApprovalHandoff: null,
          planApprovalExecutionStartedForTurnId: null,
          clearedPlanTurnId: null,
          planAutoResumeCount: 0,
          planExecutionProgressSnapshot: null,
        }),
    ...(shouldGrantExecutionConsentForTurn
      ? { currentTurnExecutionConsent: { turnId: params.turnId, granted: true } as const }
      : {}),
    ...(params.preservePlanState && shouldGrantExecutionConsentForTurn
      ? {
          pendingPlanApprovalHandoff: null,
          planApprovalExecutionStartedForTurnId: params.turnId,
        }
      : {}),
    elapsedTime: 0,
  };
}

export function buildSubmitHarnessRunMarkerDraft(
  params: SubmitHarnessRunMarkerDraftInput,
): HarnessRunMarker {
  return {
    schemaVersion: 1,
    runId: params.runId,
    instanceId: params.instanceId,
    sessionKey: params.runSessionKey,
    workspace: params.runWorkspace || null,
    sessionId: params.runSessionId ?? null,
    turnId: params.turnId,
    status: "running",
    workflowMode: getIntentPolicy(params.effectiveRunIntent).workflowMode,
    runtimeIntent: params.runtimeRunIntent,
    planStage: params.planStage,
    isPlanApproved: params.isPlanApproved,
    iteration: 0,
    maxIterations: 0,
    messagesLen: params.messagesLen,
    toolCount: 0,
    latestTool: null,
    latestToolTarget: null,
    activeStreamId: null,
    streamStatus: "run_started",
    streamChunkCount: 0,
    streamByteCount: 0,
    streamElapsedMs: null,
    streamLifecycleStatus: null,
    lastStreamError: null,
    startedAt: params.startedAtMs,
    updatedAt: params.startedAtMs,
    closedAt: null,
    closeReason: null,
  };
}

function turnHasActivity(turn: ConversationTurn | null, taskFlow: TaskBlock[]): boolean {
  if (!turn) return false;
  if (Array.isArray(turn.blockIds) && turn.blockIds.length > 0) return true;
  return taskFlow.some((block) => block.turnId === turn.id);
}

function turnHasToolBlocks(turnId: string, taskFlow: TaskBlock[]): boolean {
  return taskFlow.some((block) => block.turnId === turnId && block.type === "tool");
}

function isContinuationEchoTurn(turn: ConversationTurn | null, taskFlow: TaskBlock[]): boolean {
  if (!turn) return false;
  if (turn.status !== "done") return false;
  const intent = resolveConversationTurnIntent(turn);
  if (intent !== "respond" && intent !== "discuss") return false;
  if (!looksLikePreviousTurnContinuationInput(turn.userPrompt || "")) return false;
  return !turnHasToolBlocks(turn.id, taskFlow);
}

export function findPreviousTurnContinuationTarget(
  input: string,
  currentTurn: ConversationTurn | null,
  conversationTurns: ConversationTurn[],
  taskFlow: TaskBlock[],
): ConversationTurn | null {
  const canResume = (turn: ConversationTurn | null): boolean =>
    shouldContinuePreviousTurnFromInput(input, {
      currentTurnIntent: resolveConversationTurnIntent(turn),
      currentTurnStatus: turn?.status ?? null,
      hasCurrentTurn: !!turn,
      hasTurnActivity: turnHasActivity(turn, taskFlow),
    });

  if (currentTurn && canResume(currentTurn)) return currentTurn;
  if (!isContinuationEchoTurn(currentTurn, taskFlow)) return null;

  for (let index = conversationTurns.length - 1; index >= 0; index--) {
    const turn = conversationTurns[index];
    if (turn.id === currentTurn?.id) continue;
    if (canResume(turn)) return turn;
  }

  return null;
}

const PLAN_EXECUTION_CONTEXT_RE = /执行已批准计划|计划执行|已批准计划|执行回合|计划执行恢复|剩余任务|未完成任务|可信执行证据|继续执行|resume execution|plan execution|execute approved plan|remaining tasks/i;

function collectPlanResumeContextText(turn: ConversationTurn | null, taskFlow: TaskBlock[]): string {
  if (!turn) return "";
  const parts: string[] = [
    turn.userPrompt || "",
    turn.title || "",
    turn.intentSummary || "",
    turn.summary || "",
  ];
  let collectedChars = parts.reduce((count, part) => count + part.length, 0);

  const appendValue = (value: unknown, depth = 0) => {
    if (value == null || depth > 2 || collectedChars > 12_000) return;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      const text = String(value).replace(/\s+/g, " ").trim();
      if (text) {
        const clipped = text.slice(0, Math.max(0, 12_000 - collectedChars));
        if (clipped) {
          parts.push(clipped);
          collectedChars += clipped.length;
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 8)) appendValue(item, depth + 1);
      return;
    }
    if (typeof value === "object") {
      const record = value as Record<string, unknown>;
      for (const key of [
        "path",
        "sourcePath",
        "displayName",
        "content",
        "message",
        "target",
        "title",
        "summary",
        "intentSummary",
        "evidence",
        "why",
        "next",
        "action",
        "contextItems",
        "attachedFiles",
        "images",
      ]) {
        appendValue(record[key], depth + 1);
      }
    }
  };

  for (const block of taskFlow) {
    if (block.turnId !== turn.id) continue;
    appendValue(block);
  }

  return parts.join("\n");
}

function turnSuggestsPlanExecutionResume(turn: ConversationTurn | null, taskFlow: TaskBlock[]): boolean {
  if (!turn) return false;
  const intent = resolveConversationTurnIntent(turn);
  const contextText = collectPlanResumeContextText(turn, taskFlow);
  if (looksLikeExistingPlanExecutionRequest(contextText)) return true;

  if (intent === "plan") {
    return isResumablePreviousTurnStatus(turn.status) && PLAN_EXECUTION_CONTEXT_RE.test(contextText);
  }

  return false;
}

export function findPlanExecutionResumeContinuationTarget(
  input: string,
  currentTurn: ConversationTurn | null,
  conversationTurns: ConversationTurn[],
  taskFlow: TaskBlock[],
): ConversationTurn | null {
  if (!looksLikePreviousTurnContinuationInput(input)) return null;
  if (currentTurn && turnSuggestsPlanExecutionResume(currentTurn, taskFlow)) return currentTurn;

  let inspected = 0;
  for (let index = conversationTurns.length - 1; index >= 0; index--) {
    const turn = conversationTurns[index];
    if (turn.id === currentTurn?.id) continue;
    inspected += 1;
    if (inspected > 4) break;
    if (turnSuggestsPlanExecutionResume(turn, taskFlow)) return turn;
  }

  return null;
}

export function resolvePendingReviewSubmissionDecision(input: {
  text: string;
  executionConsentGranted?: boolean;
  agentStatus: string;
  currentTurn: ConversationTurn | null;
  taskFlow: TaskBlock[];
}): SubmitPendingReviewDecision {
  const replyOptions = input.currentTurn
    ? input.taskFlow
        .filter((block): block is Extract<TaskBlock, { type: "agent" }> =>
          block.turnId === input.currentTurn!.id &&
          block.type === "agent" &&
          Array.isArray(block.options) &&
          block.options.length > 0,
        )
        .flatMap((block) => block.options || [])
    : [];
  const selectedReplyOption = findReplyOptionMatchingSelectedText(replyOptions, input.text);
  const isApprovalBypass =
    input.executionConsentGranted === true ||
    selectedReplyOption?.action === "execute_once" ||
    selectedReplyOption?.action === "approve_operation_once";
  return {
    selectedReplyOption,
    isApprovalBypass,
    shouldAbortAndStartNewTurn: input.agentStatus === "pending_review" && !isApprovalBypass,
  };
}

export function resolveSubmitTurnReuseDecision(input: {
  text: string;
  isHidden: boolean;
  createVisibleTurnForHiddenMessage?: boolean;
  options?: SubmitPipelineOptions;
  currentTurnId: string | null;
  currentSessionKey?: string | null;
  runtimeEvents?: MainThreadEvent[];
  currentTurn: ConversationTurn | null;
  conversationTurns: ConversationTurn[];
  taskFlow: TaskBlock[];
  currentMainModeKey: MainModeKey;
  planArtifactsCount: number;
  planStage: PlanStage;
  isPlanApproved: boolean;
}): SubmitTurnReuseDecision {
  const currentTurnReplyOptionBlocks = input.currentTurn
    ? input.taskFlow.filter((block): block is Extract<TaskBlock, { type: "agent" }> =>
        block.turnId === input.currentTurn!.id &&
        block.type === "agent" &&
        Array.isArray(block.options) &&
        block.options.length > 0,
      )
    : [];
  const currentTurnHasReplyOptions = currentTurnReplyOptionBlocks.length > 0;
  const currentTurnIntent = resolveConversationTurnIntent(input.currentTurn);
  const hasPlanArtifacts = input.planArtifactsCount > 0 || input.planStage !== "idle";
  const hasApprovedOrExecutingPlanState =
    hasPlanArtifacts &&
    (input.isPlanApproved || input.planStage === "executing");
  const planExecutionResumeContinuationTarget =
    !input.isHidden && input.currentMainModeKey === "main_mode"
      ? findPlanExecutionResumeContinuationTarget(
          input.text,
          input.currentTurn,
          input.conversationTurns,
          input.taskFlow,
        )
      : null;
  const shouldRouteContinuationToPlanResume =
    !input.isHidden &&
    !input.options?.skipIntentResolution &&
    !input.options?.resolvedIntent &&
    looksLikePreviousTurnContinuationInput(input.text) &&
    (
      hasApprovedOrExecutingPlanState ||
      !!planExecutionResumeContinuationTarget
    );
  const shouldContinuePlanIntent =
    !input.isHidden &&
    !shouldRouteContinuationToPlanResume &&
    currentTurnIntent === "plan" &&
    looksLikePreviousTurnContinuationInput(input.text) &&
    (input.planStage !== "completed" || input.planArtifactsCount === 0);
  const shouldAllowPreviousTurnContinuation =
    !input.isHidden &&
    !shouldRouteContinuationToPlanResume &&
    !shouldContinuePlanIntent &&
    input.currentMainModeKey === "main_mode";
  const previousTurnContinuationTarget =
    shouldAllowPreviousTurnContinuation
      ? findPreviousTurnContinuationTarget(
          input.text,
          input.currentTurn,
          input.conversationTurns,
          input.taskFlow,
        )
      : null;
  const shouldContinuePreviousTurnIntent = !!previousTurnContinuationTarget;
  const previousTurnContinuationIntent = previousTurnContinuationTarget
    ? resolveConversationTurnIntent(previousTurnContinuationTarget)
    : null;
  const submittedChoiceIdentity = input.options?.replyOptionRequestIdentity;
  const identityOwnedChoiceBlock = submittedChoiceIdentity
    ? currentTurnReplyOptionBlocks.find((block) =>
        isExactUserChoiceResolutionIdentity(block.choiceRequest, submittedChoiceIdentity)
      )
    : null;
  const choiceIdentityMatches = !!identityOwnedChoiceBlock && !!input.currentTurn &&
    isMatchingUserChoiceResolution({
      identity: identityOwnedChoiceBlock.choiceRequest,
      sessionKey: input.currentSessionKey || "",
      turnId: input.currentTurn.id,
      optionValue: input.options?.selectedReplyOptionText || input.text,
      isCustomReply: input.options?.replyOptionIsCustom === true,
    });
  const selectedAwaitingReplyOption = choiceIdentityMatches
    ? findReplyOptionMatchingSelectedText(
        identityOwnedChoiceBlock?.options || [],
        input.options?.selectedReplyOptionText || input.text,
      )
    : null;
  const shouldAutoResumeChoiceTurn =
    !input.isHidden &&
    input.options?.reuseCurrentTurn !== true &&
    !!input.currentTurn &&
    currentTurnHasReplyOptions &&
    choiceIdentityMatches &&
    !!selectedAwaitingReplyOption;
  const isExplicitChoiceSubmission = !!input.options?.replyOptionSourceTurnId || !!submittedChoiceIdentity;
  const shouldExplicitlyReuseCurrentTurn = input.options?.reuseCurrentTurn === true &&
    (!isExplicitChoiceSubmission || choiceIdentityMatches);
  const requestedReuseTurnId = String(input.options?.turnIdOverride || "").trim();
  const requestedReuseTurn = requestedReuseTurnId
    ? input.conversationTurns.find((turn) => turn.id === requestedReuseTurnId) || null
    : input.currentTurn;
  const currentSessionKey = String(input.currentSessionKey || "").trim();
  const requestedTurnHasTerminalEvent = !!requestedReuseTurn && !!currentSessionKey &&
    (input.runtimeEvents || []).some((event) =>
      isTerminalTurnEvent(event) &&
      event.threadId === currentSessionKey &&
      event.turnId === requestedReuseTurn.id
    );
  const requestedTurnIsClosed = requestedTurnHasTerminalEvent ||
    isConversationTurnRuntimeClosed(requestedReuseTurn?.runtimeOutcome);
  const reusableTurnId = requestedReuseTurn && !requestedTurnIsClosed
    ? requestedReuseTurn.id
    : null;
  const reuseCurrentTurn = shouldReuseLogicalTurnForSubmission({
    explicitReuse: shouldExplicitlyReuseCurrentTurn,
    exactChoiceMatch: shouldAutoResumeChoiceTurn,
  }) && !!reusableTurnId;
  const isInternalTurn = input.isHidden && !reuseCurrentTurn && input.createVisibleTurnForHiddenMessage !== true;
  const shouldReuseExistingTurnIntent =
    reuseCurrentTurn &&
    !!input.currentTurn &&
    (input.currentTurn.status === "awaiting_input" || currentTurnHasReplyOptions);
  const shouldExecuteOnceFromReplyOption =
    selectedAwaitingReplyOption?.action === "execute_once" ||
    selectedAwaitingReplyOption?.action === "approve_operation_once";
  const preservePlanState =
    input.options?.preservePlanState === true ||
    shouldContinuePlanIntent ||
    shouldContinuePreviousTurnIntent ||
    (shouldReuseExistingTurnIntent && currentTurnIntent === "plan") ||
    (shouldAutoResumeChoiceTurn && currentTurnIntent === "plan") ||
    looksLikePlanContinuationOrApprovalInput(input.text, {
      hasPlanArtifacts,
      planStage: input.planStage,
      isPlanApproved: input.isPlanApproved,
    });

  return {
    currentTurn: input.currentTurn,
    currentTurnReplyOptionBlocks,
    currentTurnHasReplyOptions,
    currentTurnIntent,
    hasPlanArtifacts,
    hasApprovedOrExecutingPlanState,
    planExecutionResumeContinuationTarget,
    shouldRouteContinuationToPlanResume,
    shouldContinuePlanIntent,
    shouldAllowPreviousTurnContinuation,
    previousTurnContinuationTarget,
    shouldContinuePreviousTurnIntent,
    previousTurnContinuationIntent,
    selectedAwaitingReplyOption,
    shouldAutoResumeChoiceTurn,
    shouldExplicitlyReuseCurrentTurn,
    reusableTurnId,
    reuseCurrentTurn,
    isInternalTurn,
    shouldReuseExistingTurnIntent,
    shouldExecuteOnceFromReplyOption,
    operationProposalChoiceAction: selectedAwaitingReplyOption?.action,
    preservePlanState,
  };
}

export function resolveSubmitPlanHydrationDecision(input: {
  text: string;
  isHidden: boolean;
  skipAutoPlanHydration?: boolean;
  currentWorkspace?: string | null;
  planArtifactsCount: number;
  planTasksCount: number;
  planStage: PlanStage;
  isPlanApproved: boolean;
}): SubmitPlanHydrationDecision {
  const hasRuntimePlanState =
    input.planArtifactsCount > 0 ||
    input.planTasksCount > 0 ||
    input.planStage !== "idle";
  const shouldAttempt =
    !input.isHidden &&
    input.skipAutoPlanHydration !== true &&
    !!String(input.currentWorkspace || "").trim();
  return {
    shouldAttempt,
    reason: shouldAttempt
      ? resolvePlanStateHydrationReason({
          text: input.text,
          hasPlanState: hasRuntimePlanState,
          hasContinuationState: input.isPlanApproved || input.planStage === "executing",
        })
      : null,
  };
}

export function resolveSubmitShortcutDecision(input: {
  text: string;
  isHidden: boolean;
  currentMainModeKey: MainModeKey;
  hasWorkspace?: boolean;
  lockedComposerIntent?: MainIntentShortcut | null;


  isQueuedReplay?: boolean;
}): SubmitShortcutDecision {
  const mainDebugShortcut = !input.isHidden && input.currentMainModeKey === "main_mode"
    ? parseMainDebugShortcut(input.text)
    : null;
  const textAfterDebug = mainDebugShortcut ? input.text : input.text;
  const mainIntentShortcut = !input.isHidden && !mainDebugShortcut
    ? parseMainIntentShortcutForMode(textAfterDebug, input.currentMainModeKey)
    : null;
  const textAfterIntentShortcut = mainIntentShortcut
    ? mainIntentShortcut.rest.trimStart()
    : textAfterDebug;
  const modeScopedLockedComposerIntent =
    !input.isQueuedReplay && input.lockedComposerIntent && isMainIntentShortcutAllowedInMainMode(input.lockedComposerIntent, input.currentMainModeKey)
      ? input.lockedComposerIntent
      : null;
  const directLockedComposerIntent = !input.isHidden && !mainDebugShortcut
    ? modeScopedLockedComposerIntent || mainIntentShortcut?.intent || null
    : null;
  const lockedComposerIntent = directLockedComposerIntent;
  return {
    mainDebugShortcut,
    mainIntentShortcut,
    lockedComposerIntent,

    textAfterIntentShortcut,
  };
}

export function buildSubmitPipelineDecision(input: SubmitPipelineInput): SubmitPipelineDecision {
  const snapshot = input.snapshot;
  const options = input.options || {};
  const originalText = input.text;
  const isHidden = options.hidden === true;
  const createVisibleTurnForHiddenMessage = isHidden && options.createVisibleTurnForHiddenMessage === true;
  const currentTurn = snapshot.currentTurnId
    ? snapshot.conversationTurns.find((turn) => turn.id === snapshot.currentTurnId) || null
    : null;
  const pendingReview = resolvePendingReviewSubmissionDecision({
    text: input.text,
    executionConsentGranted: options.executionConsentGranted,
    agentStatus: snapshot.agentStatus,
    currentTurn,
    taskFlow: snapshot.taskFlow,
  });
  const turnReuse = resolveSubmitTurnReuseDecision({
    text: input.text,
    isHidden,
    createVisibleTurnForHiddenMessage,
    options,
    currentTurnId: snapshot.currentTurnId,
    currentSessionKey: snapshot.currentSessionKey,
    runtimeEvents: snapshot.runtimeEvents || [],
    currentTurn,
    conversationTurns: snapshot.conversationTurns,
    taskFlow: snapshot.taskFlow,
    currentMainModeKey: snapshot.selectedMainModeKey,
    planArtifactsCount: snapshot.planArtifactsCount,
    planStage: snapshot.planStage,
    isPlanApproved: snapshot.isPlanApproved,
  });
  const planHydration = resolveSubmitPlanHydrationDecision({
    text: input.text,
    isHidden,
    skipAutoPlanHydration: options.skipAutoPlanHydration,
    currentWorkspace: snapshot.currentWorkspace,
    planArtifactsCount: snapshot.planArtifactsCount,
    planTasksCount: snapshot.planTasksCount || 0,
    planStage: snapshot.planStage,
    isPlanApproved: snapshot.isPlanApproved,
  });
  const shortcuts = resolveSubmitShortcutDecision({
    text: input.text,
    isHidden,
    currentMainModeKey: snapshot.selectedMainModeKey,
    hasWorkspace:
      resolveSessionWorkspaceKey(snapshot.currentWorkspace) !== GLOBAL_CHAT_KEY,
    lockedComposerIntent: snapshot.lockedComposerIntent,


    isQueuedReplay: !!options.queuedUserMessageId || !!options.fromHistory,
  });
  const hasSupplementalInput =
    (snapshot.contextMentions?.length || 0) > 0 ||
    (snapshot.attachedFilesCount || 0) > 0;
  const routeKind: SubmitPipelineRouteKind =
    planHydration.reason
      ? "plan_hydration"
      : "agent_loop";
  return {
    routeKind,
    text: shortcuts.textAfterIntentShortcut,
    originalText,
    isHidden,
    hasSupplementalInput,
    turnReuse,
    pendingReview,
    planHydration,
    shortcuts,
    effects: {
      ...(pendingReview.shouldAbortAndStartNewTurn ? { abortPendingReview: pendingReview } : {}),
      ...(planHydration.reason ? { startAutoPlanHydration: planHydration.reason } : {}),
      ...(routeKind === "agent_loop" ? { launchAgentLoop: true } : {}),
    },
  };
}
