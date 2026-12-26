// @ts-nocheck
import { useUnityEditorReconnect } from "./useUnityEditorReconnect";
import { AUTO_CHAT_WIDTH_PERCENT, normalizeChatWidth } from "../lib/chatLayout";
import { runtimeV2GuidanceDelivery } from "../lib/runtime-v2/guidance";
import React, { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { IconArrowUp, IconAt, IconBook, IconCheck, IconChevronDown, IconChevronRight, IconClose, IconCloud, IconCode, IconCanvas, IconCopy, IconDiff, IconFile, IconFileText, IconFolder, IconFork, IconImageIcon, IconInfo, IconLogoM, IconSubagent, IconSubagentClosed, IconTerminal, IconZap } from "./Icons";
import { collectNonForkableTurnIds, isForkableCompletedTurn } from "../lib/sessionFork";
import StudioHexCheckbox from "./StudioHexCheckbox";
import TurnTaskProgressCard from "./TurnTaskProgressCard";
import { SessionCollaborationActions } from "./SessionCollaborationActions";
import { remainingChangeTask } from "../lib/sessionCollaboration";
import { renderCompactMarkdownInline, renderCompactMarkdownText } from "./compactMarkdown";
import { turnTaskStateLabel, type ExplicitTurnTaskInput } from "../lib/chat/turnTaskProgressModel";
import ActionCard from "./ActionCard";
import { renderChatFileReferences } from "./ChatFileLink";
import Composer from "./Composer";
import InterruptedMessage from "./InterruptedMessage";
import { isInterruptedMessage } from "../store/interruptedMessage";
import JobListCard from "./JobListCard";
import MarkdownRenderer from "./MarkdownRenderer";
import StreamingCursor from "./StreamingCursor";
import ExecutionCapsule from "./ExecutionCapsule";
import CanvasAnswerCapsule from "./canvas/CanvasAnswerCapsule";
import ValidationVisualStrip from "./ValidationVisualStrip";
import {
  extractValidationVisualFromBlock,
  extractValidationVisualModelObservation,
  isValidationVisualSystemBlock,
  validationVisualCanvasIdentity,
  type ValidationVisualFrame,
} from "../lib/validationVisual";
import { parseCanvasDocument, streamingAnswerText } from "../lib/canvasAnswerMarkdown";
import KnowledgeEvidence from "./KnowledgeEvidence";
import PlanDocumentCard from "./PlanDocumentCard";
import { continuePlanDraft } from "../store/planDraftContinuation";
import { resolvePlanDocumentFromAggregate, resolvePlanDraftFromAggregate, resolveRulesDraftReviewFromAggregate, resolveSessionPlanDocument } from "../lib/planDocumentRecords";
import { formatSavedPlanDraftForDisplay } from "../lib/planDrafts";
import PlanReviewCapsule from "./PlanReviewCapsule";
import PlanApprovalDialog from "./PlanApprovalDialog";
import { samePlanDocumentRef } from "../lib/planDocuments";
import { isPlanDocumentAvailable, isPlanPreviewAvailable } from "../lib/planFileAvailability";
import { getE2EQuickReplyHandler } from "../lib/e2eHooks";
import { getDistanceFromBottom, resolveAutoScrollState } from "../lib/chatScroll";
import { parseMessageContent } from "../lib/messageParser";
import { decodeSkillDraft, displaySkillMentions, type SkillMention } from "../lib/skillMentions";
import { sanitizeAssistantDisplayContent, sanitizeVisibleAssistantText } from "../lib/sanitize";
import { stripLeakedReasoning } from "../lib/normalizedTurn";
import {
  deriveThoughtDisplay,
  normalizeThoughtSummaryForCompare,
} from "../lib/thoughtDisplay";
import { deriveTurnProgressItems } from "../lib/turnProgress";
import { useAppStore } from "../store/useAppStore";
import { useEffectiveThemeMode } from "./useThemePalette";
import { resolveRuntimeV2PlanReviewFromAggregate } from "../store/runtimeV2/workPlanAdapter";
import { turnValidationSummary as summarizeTurnChecks, type TurnValidationSummary } from "../lib/chat/turnValidationSummary";
import { turnVerificationDraft } from "../lib/chat/turnVerificationDraft";
import { deriveRuntimeV2TurnTasks, normalizeRuntimeV2Checkpoint } from "../lib/runtime-v2";
import { buildInterimCommentaryHistory, trimRepeatedInterimCommentary } from "../lib/runtime-v2/interimCommentary";
import { hasRuntimeV2UnityProjectFragment } from "../lib/runtime-v2/unityCompilation";
import { runtimeV2CompletedTurnElapsedSeconds } from "../lib/runtime-v2/terminal";
import {
  deriveTurnElapsedSeconds,
  resolveTurnRunTimeWindow,
} from "../lib/turnElapsedTime";
import { buildPlanTaskEvidenceAudit, deriveRuntimeOutcomeVisibleStatus, deriveVisibleConversationTurnStatus, hasLivePlanWorkspace, isConversationTurnRuntimeClosed, isGenericConversationTitle, isEphemeralPlanArtifactPath, normalizeConversationDisplayTitle, isPlanConversationTurn, resolveActiveConversationTurn, resolvePinnedConversationTurn, summarizePlanIntent, isPlanTaskAwaitingBrowserValidation, isPlanTaskAwaitingExternalValidation, type ConversationTurn } from "../lib/workflowModels";
import { resolveConversationTurnIntent } from "../lib/runIntent";
import { formatPlanExecutionProgressSnapshot, summarizePlanExecutionProgressSnapshot } from "../lib/planExecutionRecovery";
import { type ChatOperationCluster } from "../lib/toolUiGrouping";
import { buildLiveTurnProcessTimelineModel, buildTurnProcessArchiveModel, summarizeTurnActivityIssues, type TurnArchiveStep } from "../lib/turnProcessArchive";
import { getChatFeedbackStatusCopy, normalizeChatFeedbackStatus } from "../lib/chatFeedback";
import { getMentionPillLabel, type UserContextItem } from "../lib/userContextItems";
import { AGENT_CONTENT_PREVIEW_CHARS, STREAMING_AGENT_CONTENT_PREVIEW_CHARS, formatTokenCount, getDisplayAgentContent } from "../lib/chat/chatContentPreview";
import { shouldRetainStageSummary } from "../lib/modelFeedbackDedupe";
import {
  getAgentVisibleMarkdownText,
  getLastAgentSummaryText,
  hasGeneratedPlanContent,
  hasRenderableAgentBlock,
  isPlanGenerationFailureBlock,
  isTransparentToolNarrationBlock,
  resolvePlanArtifactOwnerTurnId,
  selectLatestPlanCandidatePreview,
  shouldSuppressSupersededPlanCandidate,
  shouldSuppressAgentAsExplanation,
  shouldSuppressAgentToolEcho,
} from "../lib/chat/chatBlockVisibility";
import {
  buildBlockRenderItems,
  buildReadContextEntries,
  collectTurnChangeEntries,
} from "../lib/chat/chatRenderItems";
import {
  TOOL_SUMMARY_GROUPS,
  buildToolExecutionSummary,
  compactToolTarget,
  fullToolTarget,
  getCompletedToolGroupToolLabel,
  getOperationClusterTone,
  isCommandLikeToolName,
  shouldGroupPlanExecutionTools,
} from "../lib/chat/chatToolSummary";
import {
  getPendingToolReviewArgumentDisclosure,
  isExactPendingToolReviewOwner,
  resolveVisiblePendingToolReview,
} from "../lib/pendingToolReview";
import {
  getToolPermissionResolutionIdentity,
  isExactPlanReviewResolutionIdentity,
  isExactToolPermissionResolutionIdentity,
  shouldRenderPermissionCapsule,
  type PlanReviewActionRequest,
} from "../lib/actionRequest";
import {
  buildCapsuleStatusProjection,
  buildPlanExecutionCapsuleProjection,
  buildTurnPresentationModel,
  isPlanReviewCapsulePresentationEligible,
  shouldRenderTurnBoundary,
} from "../lib/turnPresentation";
import { buildTypedPlanApprovalIdentity, resolveTypedPlanReviewAuthority } from "../lib/planApprovalIdentity";
import { isSubagentActiveStatus, projectSubagentRuns } from "../lib/subagents";
import { useSubagentDisposition } from "./useSubagentDisposition";
import { getHarnessActionRunId } from "../lib/harnessCrashTelemetry";
import { getCapsuleLiveActivitySnapshot, subscribeCapsuleLiveActivity } from "../lib/capsuleLiveActivity";
import { SystemPermissionNotice } from "./SystemPermissionNotice";
import { formatCapsuleModelDetailWithProgress } from "../lib/capsuleModelContext";
import {
  buildCapsuleDisplayProjection,
  capsuleToolResultStatus,
  collectTurnModelFeedbackHistory,
  isTurnInterimFeedbackBlock,
  pendingCapsuleReply,
  shouldStreamCommentaryInCapsule,
  type CapsuleActivityLine,
} from "../lib/capsuleModelFeedback";
import { describeCapsuleToolActivity } from "../lib/capsuleToolActivity";
import CapsuleActivityPopover, { CapsuleActivityText } from "./CapsuleActivityPopover";
import { resolveSessionWorkspaceKey } from "../lib/sessionTypes";
import UserQuestionAnswerHistory, { UserQuestionAnswerCard } from "./UserQuestionAnswerHistory";
import { buildUserQuestionHistory, collectPausedQuestionnaireRequestIds } from "../lib/userQuestionHistory";
import {
  resolveTurnStrategyFromIntent,
  selectTurnIngressAvailability,
} from "../lib/turnIngress";

const TURN_STATUS_LABELS: Record<string, string> = {
  planning: "Planning",
  awaiting_approval: "Awaiting Approval",
  awaiting_input: "Awaiting Choice",
  executing: "Executing",
  completed_with_changes: "Changed",
  stopped_no_action: "Stopped",
  stopped_no_output: "No visible reply",
  paused: "Paused",
  success: "Completed",
  partial: "Partially completed",
  blocked: "Blocked",
  canceled: "Canceled",
  done: "Done",
  error: "Error",
};

function resolveTurnProcessFontSize(chatFontSize: number): number {
  const size = Number(chatFontSize) || 13;
  return Math.min(18, Math.max(8, size - 2));
}

const TURN_PROCESS_FONT_REFERENCE_SIZE = 13;
const TURN_PROCESS_FONT_STEPS = [9, 10, 10.5, 11, 12, 12.5, 13] as const;
const EMPTY_CHAT_BLOCKS: any[] = [];
const TRANSCRIPT_COMPOSER_GAP_PX = 32;
const CAPSULE_GAP_PX = 12;
const turnActivityByBlocks = new WeakMap<any[], {
  changes: ReturnType<typeof collectTurnChangeEntries>;
  summaries: Map<"zh" | "en", ReturnType<typeof buildToolExecutionSummary>>;
  models: Map<string, ReturnType<typeof buildTurnProcessArchiveModel>>;
}>();

function turnBlockActivity(blocks: any[]) {
  let activity = turnActivityByBlocks.get(blocks);
  if (!activity) {
    activity = { changes: collectTurnChangeEntries(blocks), summaries: new Map(), models: new Map() };
    turnActivityByBlocks.set(blocks, activity);
  }
  return activity;
}

function getTurnProcessFontStyle(fontSize: number): React.CSSProperties {
  const style = {
    fontSize: `${fontSize}px`,
    "--turn-process-font-size": `${fontSize}px`,
  } as React.CSSProperties;

  TURN_PROCESS_FONT_STEPS.forEach((step) => {
    style[`--turn-process-font-${String(step).replace(".", "-")}px`] =
      `${((fontSize * step) / TURN_PROCESS_FONT_REFERENCE_SIZE).toFixed(2)}px`;
  });

  return style;
}

function UserContextPillRow({
  items,
  skills,
  language,
  onPreviewImage,
}: {
  items?: UserContextItem[];
  skills: readonly SkillMention[];
  language: "zh" | "en";
  onPreviewImage: (item: UserContextItem) => void;
}) {
  const visibleItems = Array.isArray(items) ? items.filter((item) => item?.label) : [];
  if (!skills.length && !visibleItems.length) return null;
  const statusLabels = language === "en"
    ? { missing: "File missing", failed: "Read failed", partial: "Partially read", omitted: "Not included" }
    : { missing: "文件缺失", failed: "读取失败", partial: "部分读取", omitted: "未纳入" };

  return (
    <div
      data-testid="user-context-pill-row"
      className={`mt-2 flex flex-wrap items-center gap-1.5 first:mt-0 ${skills.length ? "justify-start" : "justify-end"}`}
    >
      {skills.map(skill => (
        <span
          key={skill.reference}
          data-testid="user-skill-pill"
          title={`${language === "en" ? "Skill" : "技能"} · ${skill.name}`}
          className="inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-full border border-[var(--accent-subtle-border)] bg-[var(--accent-subtle)] px-2.5 text-xs font-medium text-[var(--surface-text-strong)]"
        >
          <IconBook aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--accent-light)]" />
          <span className="max-w-[200px] truncate">{skill.name}</span>
        </span>
      ))}
      {visibleItems.map((item, index) => {
        const isImage = item.kind === "image";
        const isMention = item.kind === "mention";
        const thumbnailDataUrl = item.thumbnailDataUrl || item.previewDataUrl;
        const fullPreviewDataUrl = item.previewDataUrl || item.thumbnailDataUrl;
        const canPreview = isImage && !!fullPreviewDataUrl;
        const label = item.label || (language === "en" ? `Image ${index + 1}` : `截图 ${index + 1}`);
        const mention = isMention ? getMentionPillLabel(item, visibleItems) : null;
        const readStatus = statusLabels[item.status] ?? "";
        const statusTitle = readStatus ? `${item.path || label} · ${readStatus}` : item.path || label;
        const content = (
          <>
            {isImage && thumbnailDataUrl ? (
              <img
                src={thumbnailDataUrl}
                alt={label}
                data-testid="user-context-image-thumbnail"
                className="h-8 w-10 rounded-md border border-[#3f3f46] object-cover"
              />
            ) : isImage ? (
              <IconImageIcon className="h-3.5 w-3.5" />
            ) : isMention ? (
              <IconAt className="h-3.5 w-3.5" style={{ color: readStatus ? "inherit" : "var(--accent-light)" }} />
            ) : (
              <IconFile className="h-3.5 w-3.5" />
            )}
            {mention ? (
              <>
                <span className="inline-flex min-w-0 max-w-[200px] items-baseline">
                  <span className="truncate">{mention.stem}</span>
                  {mention.extension && <span className="max-w-32 shrink-0 truncate">{mention.extension}</span>}
                </span>
                {mention.directory && (
                  <span className="max-w-[116px] truncate text-[11px] font-normal text-[var(--surface-text-muted)]">
                    · {mention.directory}
                  </span>
                )}
              </>
            ) : (
              <span className="max-w-[180px] truncate">{label}</span>
            )}
            {readStatus && (
              <span className="shrink-0">{readStatus}</span>
            )}
          </>
        );
        const className = [
          "inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border px-2.5 transition-colors",
          isMention ? "h-6 text-xs font-medium" : `${isImage && thumbnailDataUrl ? "h-10" : "h-7"} text-[11px] font-mono`,
          readStatus
            ? "border-[rgba(251,191,36,0.28)] bg-[rgba(251,191,36,0.10)] text-[#fbbf24]"
            : isMention
              ? "border-[var(--surface-border)] bg-[var(--surface-2)] text-[var(--surface-text)]"
              : "border-[#27272a] bg-[#09090b] text-[#d4d4d8]",
          canPreview ? "cursor-pointer hover:border-[#3f3f46] hover:bg-[#18181b] hover:text-white" : "cursor-default",
        ].join(" ");

        return canPreview ? (
          <button
            key={item.id || `${item.kind}-${index}`}
            type="button"
            data-testid="user-context-pill"
            data-context-status={item.status}
            className={className}
            title={statusTitle}
            onClick={() => onPreviewImage(
              item.previewDataUrl ? item : { ...item, previewDataUrl: fullPreviewDataUrl },
            )}
          >
            {content}
          </button>
        ) : (
          <span
            key={item.id || `${item.kind}-${index}`}
            data-testid="user-context-pill"
            data-context-status={item.status}
            className={className}
            title={statusTitle}
          >
            {content}
          </span>
        );
      })}
    </div>
  );
}

function VisualContextDeliveryBadge({
  progress,
  language,
}: {
  progress: any;
  language: "zh" | "en";
}) {
  const status = String(progress?.visualContext?.status || "queued");
  const recognition = String(progress?.visualContext?.recognition || (
    status === "delivered" || status === "queued" ? "pending" : "unverified"
  ));
  const observationSummary = String(progress?.visualContext?.observationSummary || "").trim();
  const terminalWithoutObservation = progress?.visualRunTerminal === true && recognition === "pending";
  const observed = status === "delivered" && recognition === "observed" && observationSummary.length > 0;
  const title = observed
    ? language === "zh" ? "模型已报告截图观察" : "Model reported a screenshot observation"
    : terminalWithoutObservation
    ? language === "zh" ? "未形成明确截图观察" : "No explicit screenshot observation"
    : status === "delivered" || status === "queued"
    ? language === "zh" ? "正在识别截图证据" : "Inspecting screenshot evidence"
    : String(progress?.title || (language === "zh" ? "截图未送达模型" : "Screenshot not delivered to model"));
  const summary = observationSummary || String(progress?.summary || "");
  const tone = observed
    ? "text-[#86efac]"
    : terminalWithoutObservation || status === "provider_unsupported" || status === "not_delivered" || status === "partially_delivered"
    ? "text-[#fbbf24]"
    : "text-[#93c5fd]";
  const dot = observed
    ? "bg-[#34d399]"
    : terminalWithoutObservation || status === "provider_unsupported" || status === "not_delivered" || status === "partially_delivered"
    ? "bg-[#f59e0b]"
    : "bg-[#60a5fa] animate-pulse";
  return (
    <div
      data-testid="visual-context-delivery-status"
      data-status={status}
      data-recognition={terminalWithoutObservation ? "unverified" : recognition}
      aria-live="polite"
      className={`mt-2 flex items-center justify-end gap-1.5 text-[10px] leading-4 ${tone}`}
      title={summary || title}
    >
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} />
      <span className="max-w-[280px] truncate">
        {title}{observed ? ` · ${observationSummary}` : ""}
      </span>
    </div>
  );
}

function UserImagePreviewModal({
  item,
  onClose,
}: {
  item: UserContextItem | null;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!item?.previewDataUrl) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [item?.previewDataUrl, onClose]);

  if (!item?.previewDataUrl || typeof document === "undefined") return null;
  return createPortal(
    <div
      data-testid="user-image-preview-modal"
      className="fixed inset-0 z-[150] flex items-center justify-center bg-[rgba(0,0,0,0.78)] p-6"
      onClick={onClose}
    >
      <div
        className="relative max-h-[90vh] max-w-[92vw] overflow-hidden rounded-2xl border border-[#34343b] bg-[#09090b] p-3 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          className="absolute right-4 top-4 rounded-full border border-[#34343b] bg-[#18181b] p-2 text-[#c4c4cc] transition-colors hover:bg-[#232327] hover:text-white"
          onClick={onClose}
          title="Close"
        >
          <IconClose className="h-4 w-4" />
        </button>
        <img
          data-testid="user-image-preview"
          src={item.previewDataUrl}
          alt={item.label || "preview"}
          className="max-h-[84vh] max-w-[88vw] rounded-xl object-contain"
        />
      </div>
    </div>,
    document.body,
  );
}

function getTurnStatusTone(status: string): string {
  switch (status) {
    case "planning":
      return "theme-plan-pill";
    case "awaiting_approval":
    case "awaiting_input":
      return "border-[rgba(251,191,36,0.25)] bg-[rgba(251,191,36,0.12)] text-[#fbbf24]";
    case "executing":
      return "border-[rgba(96,165,250,0.25)] bg-[rgba(96,165,250,0.12)] text-[#60a5fa]";
    case "completed_with_changes":
    case "success":
      return "border-[rgba(52,211,153,0.25)] bg-[rgba(52,211,153,0.12)] text-[#34d399]";
    case "stopped_no_action":
    case "stopped_no_output":
    case "partial":
    case "blocked":
      return "border-[rgba(251,191,36,0.25)] bg-[rgba(251,191,36,0.12)] text-[#fbbf24]";
    case "paused":
      return "border-[rgba(251,191,36,0.25)] bg-[rgba(251,191,36,0.12)] text-[#fbbf24]";
    case "done":
      return "border-[rgba(52,211,153,0.25)] bg-[rgba(52,211,153,0.12)] text-[#34d399]";
    case "canceled":
      return "border-[rgba(161,161,170,0.28)] bg-[rgba(161,161,170,0.1)] text-[#a1a1aa]";
    case "error":
      return "border-[rgba(251,113,133,0.25)] bg-[rgba(251,113,133,0.12)] text-[#fb7185]";
    default:
      return "border-[#27272a] bg-[#09090b] text-[#a1a1aa]";
  }
}

function ContextCompressionNotice({ block, language }: { block: any; language: "zh" | "en" }) {
  const [isExpanded, setIsExpanded] = useState(false);
  const themeMode = useEffectiveThemeMode();
  const isLightTheme = themeMode === "light";
  const isBlackTheme = themeMode === "black";
  const stats = block.contextCompression || {};
  const isReactive = stats.reason === "reactive";
  const isExecuteRecovery = stats.reason === "execute_recovery";
  const droppedMessageCount = Number(stats.droppedMessageCount ?? stats.droppedCount ?? 0);
  const microCompactedCount = Number(stats.microCompactedCount || 0);
  const microKind = String(stats.microCompactionKind || "none");
  const isMicroOnly = !isReactive && droppedMessageCount === 0 && microCompactedCount > 0;
  const topSourceLabel = String(stats.topTokenSource?.label || "").trim();
  const topSourceTokens = Number(stats.topTokenSource?.tokens || 0);
  const title = language === "zh"
    ? isExecuteRecovery ? "执行恢复上下文已收束" : isReactive ? "上下文溢出保护" : isMicroOnly ? "上下文已整理" : "历史上下文已压缩"
    : isExecuteRecovery ? "Execution recovery context compacted" : isReactive ? "Context overflow guard" : isMicroOnly ? "Context organized" : "History context compressed";
  const compactLabel = language === "zh" ? "查看" : "View";
  const toolResultExplanation = language === "zh"
    ? "这不是工具失败。MAIN 在请求模型前整理历史工具结果；原始工具卡片仍保留在对话里，模型侧只接收必要摘要和最新结果。"
    : "This is not a tool failure. MAIN organized historical tool results before the model request; original tool cards remain in the conversation while the model receives the necessary summary and newest results.";
  const defaultBodyText = language === "zh"
    ? microKind === "tool_results"
      ? toolResultExplanation
      : "当前只保存了压缩统计，暂无可展示的压缩摘要。"
    : microKind === "tool_results"
      ? toolResultExplanation
      : "Only compression stats are available for this event.";
  const rawBodyText = String(stats.displaySummary || stats.compressedContext || "").trim();
  const bodyText = rawBodyText
    ? microKind === "tool_results"
      ? `${toolResultExplanation}\n\n${rawBodyText}`
      : rawBodyText
    : defaultBodyText;
  const debugPacket = String(stats.memoryPacket || "").trim();
  const showDebugPacket = !!debugPacket && debugPacket !== bodyText;
  const tone = isLightTheme
    ? {
        pillBorder: "#cbd5e1",
        pillBackground: "#f8fafc",
        titleText: "#1e293b",
        mutedText: "#64748b",
        actionText: "#1d4ed8",
        overlay: "rgba(15,23,42,0.24)",
        modalBorder: "#cbd5e1",
        modalBackground: "#ffffff",
        headerBorder: "#e2e8f0",
        headerBackground: "linear-gradient(90deg, rgba(219,234,254,0.9), rgba(240,249,255,0.72))",
        closeBorder: "#cbd5e1",
        closeBackground: "#f8fafc",
        closeText: "#475569",
        bodyBackground: "#f8fafc",
        preBorder: "#cbd5e1",
        preBackground: "#ffffff",
        preText: "#334155",
      }
    : isBlackTheme
      ? {
        pillBorder: "#202026",
        pillBackground: "#070708",
        titleText: "#dedee3",
        mutedText: "#74747e",
        actionText: "#93c5fd",
        overlay: "rgba(0,0,0,0.78)",
        modalBorder: "#202026",
        modalBackground: "#030304",
        headerBorder: "#141418",
        headerBackground: "linear-gradient(90deg, rgba(37,99,235,0.12), rgba(14,165,233,0.05))",
        closeBorder: "#202026",
        closeBackground: "#070708",
        closeText: "#c4c4cc",
        bodyBackground: "#000000",
        preBorder: "#17171c",
        preBackground: "#030304",
        preText: "#dedee3",
      }
    : {
        pillBorder: "#34343b",
        pillBackground: "#232327",
        titleText: "#d4d4d8",
        mutedText: "#71717a",
        actionText: "#93c5fd",
        overlay: "rgba(0,0,0,0.68)",
        modalBorder: "#34343b",
        modalBackground: "#1d1d20",
        headerBorder: "#2c2c32",
        headerBackground: "linear-gradient(90deg, rgba(37,99,235,0.16), rgba(14,165,233,0.08))",
        closeBorder: "#34343b",
        closeBackground: "#181818",
        closeText: "#c4c4cc",
        bodyBackground: "#181818",
        preBorder: "#2c2c32",
        preBackground: "#111113",
        preText: "#d4d4d8",
      };

  useEffect(() => {
    if (!isExpanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIsExpanded(false);
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isExpanded]);

  return (
    <div key={block.id} className="flex w-full justify-center">
      <button
        onClick={() => setIsExpanded(true)}
        className="inline-flex max-w-[min(720px,90%)] items-center gap-2 rounded-full border border-[#34343b] bg-[#232327] px-4 py-1.5 text-[11px] text-[#a1a1aa] transition-colors hover:border-[#4b5563] hover:text-[#f4f4f5]"
        style={{
          borderColor: tone.pillBorder,
          backgroundColor: tone.pillBackground,
          color: tone.mutedText,
        }}
      >
        <span className="font-medium text-[#d4d4d8]" style={{ color: tone.titleText }}>{title}</span>
        <span className="text-[#71717a]" style={{ color: tone.mutedText }}>{formatTokenCount(stats.tokenCountBefore)} → {formatTokenCount(stats.tokenCountAfter)} tokens</span>
        {topSourceLabel && topSourceTokens > 0 && (
          <span className="hidden max-w-[220px] truncate text-[#71717a] sm:inline" style={{ color: tone.mutedText }}>
            {language === "zh"
              ? `最大来源：${topSourceLabel} ${formatTokenCount(topSourceTokens)}`
              : `Top source: ${topSourceLabel} ${formatTokenCount(topSourceTokens)}`}
          </span>
        )}
        <span className="text-[#93c5fd]" style={{ color: tone.actionText }}>{compactLabel}</span>
      </button>

      {isExpanded && typeof document !== "undefined" && createPortal(
        <div className="fixed inset-0 z-[140] flex items-center justify-center bg-[rgba(0,0,0,0.68)] p-6" style={{ backgroundColor: tone.overlay }} onClick={() => setIsExpanded(false)}>
          <div
            className="flex h-[min(86vh,960px)] w-[min(96vw,1320px)] flex-col overflow-hidden rounded-[28px] border border-[#34343b] bg-[#1d1d20]"
            style={{
              borderColor: tone.modalBorder,
              backgroundColor: tone.modalBackground,
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[#2c2c32] px-5 py-3" style={{ borderColor: tone.headerBorder, background: tone.headerBackground }}>
              <div className="min-w-0">
                <div className="text-[13px] font-semibold text-[#e4e4e7]" style={{ color: tone.titleText }}>{title}</div>
                <div className="mt-1 text-[11px] text-[#a1a1aa]" style={{ color: tone.mutedText }}>
                  {language === "zh"
                    ? `约 ${formatTokenCount(stats.tokenCountBefore)} → ${formatTokenCount(stats.tokenCountAfter)} tokens，释放 ${formatTokenCount(stats.tokenReduction)}，折叠 ${formatTokenCount(stats.droppedCount)} 条历史消息`
                    : `About ${formatTokenCount(stats.tokenCountBefore)} → ${formatTokenCount(stats.tokenCountAfter)} tokens, saved ${formatTokenCount(stats.tokenReduction)}, folded ${formatTokenCount(stats.droppedCount)} history message(s)`}
                  {topSourceLabel && topSourceTokens > 0
                    ? language === "zh"
                      ? `；最大来源：${topSourceLabel} ${formatTokenCount(topSourceTokens)} tokens`
                      : `; top source: ${topSourceLabel} ${formatTokenCount(topSourceTokens)} tokens`
                    : ""}
                </div>
              </div>
              <button
                onClick={() => setIsExpanded(false)}
                className="rounded-full border border-[#34343b] bg-[#181818] p-2 text-[#c4c4cc] transition-colors hover:bg-[#232327] hover:text-[#fafafa]"
                style={{
                  borderColor: tone.closeBorder,
                  backgroundColor: tone.closeBackground,
                  color: tone.closeText,
                }}
                aria-label={language === "zh" ? "关闭压缩背景" : "Close compressed context"}
              >
                <IconClose className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto bg-[#181818] p-5" style={{ backgroundColor: tone.bodyBackground }}>
              <pre
                className="m-0 whitespace-pre-wrap break-words rounded-2xl border border-[#2c2c32] bg-[#111113] p-4 font-mono text-[12px] leading-6 text-[#d4d4d8]"
                style={{
                  borderColor: tone.preBorder,
                  backgroundColor: tone.preBackground,
                  color: tone.preText,
                }}
              >
                {bodyText}
              </pre>
              {showDebugPacket && (
                <details className="mt-4 rounded-2xl border border-[#2c2c32] bg-[#111113] p-3" style={{ borderColor: tone.preBorder, backgroundColor: tone.preBackground }}>
                  <summary className="cursor-pointer select-none text-[11px] font-medium text-[#a1a1aa]">
                    {language === "zh" ? "调试信息（Context Memory Packet）" : "Debug Info (Context Memory Packet)"}
                  </summary>
                  <pre
                    className="mt-3 m-0 whitespace-pre-wrap break-words rounded-xl border border-[#2c2c32] bg-[#0b0b0d] p-3 font-mono text-[11px] leading-6 text-[#a1a1aa]"
                    style={{
                      borderColor: tone.preBorder,
                      backgroundColor: tone.preBackground,
                      color: tone.mutedText,
                    }}
                  >
                    {debugPacket}
                  </pre>
                </details>
              )}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}

function PlanExecutionSystemNotice({ block, language }: { block: any; language: "zh" | "en" }) {
  const isPlanGenerationFailure = isPlanGenerationFailureBlock(block);
  const isPlanCheckpoint = block.variant === "plan_execution_checkpoint";
  const isExecutionCheckpoint = block.variant === "execution_checkpoint";
  const isCheckpoint = isPlanCheckpoint || isExecutionCheckpoint;
  const progress = block.planExecutionProgress || null;
  const progressPhase = String(block.planExecutionProgress?.phase || "");
  const isPaused = progressPhase === "paused" || /已暂停|paused/i.test(String(block.content || ""));
  const title = isPlanGenerationFailure
    ? language === "zh" ? "计划草稿未通过校验" : "Plan Draft Needs Revision"
    : isExecutionCheckpoint
    ? language === "zh" ? "执行结果与恢复点" : "Execution Results & Recovery Point"
    : isCheckpoint
    ? language === "zh" ? "计划执行检查点" : "Plan Execution Checkpoint"
    : isPaused
    ? language === "zh" ? "计划执行已暂停" : "Plan Execution Paused"
    : language === "zh" ? "计划执行进度" : "Plan Execution Progress";
  const details = progress
    ? isPlanGenerationFailure
      ? [
          { label: language === "zh" ? "待补内容" : "Missing", value: progress.nextStep },
        ].filter((item) => String(item.value || "").trim())
      : [
        { label: language === "zh" ? "当前任务" : "Task", value: progress.currentTask },
        { label: language === "zh" ? "当前动作" : "Action", value: progress.currentTool },
        { label: language === "zh" ? "最新证据" : "Evidence", value: progress.latestEvidence },
        { label: language === "zh" ? "下一步" : "Next", value: progress.nextStep },
      ].filter((item) => String(item.value || "").trim())
    : [];
  const repeatedTargets = Array.isArray(progress?.repeatedTargets)
    ? progress.repeatedTargets.filter(Boolean).slice(0, 4)
    : [];
  const recoveryReason = isPlanGenerationFailure ? "" : String(progress?.recoveryReason || "").trim();

  return (
    <div className="flex w-full justify-center">
      <div
        data-testid={block.variant}
        data-plan-generation-failure={isPlanGenerationFailure || undefined}
        className="theme-plan-surface theme-plan-text max-w-[min(760px,92%)] rounded-lg border px-3 py-2 text-left"
      >
        <div className="text-[11px] font-medium uppercase tracking-[0.14em] text-[#a1a1aa]">{title}</div>
        <div className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-[#e4e4e7]">{String(block.content || "")}</div>
        {details.length > 0 && (
          <div className="mt-2 space-y-1 border-t border-[rgba(161,161,170,0.16)] pt-2 text-[11px] leading-4 text-[#a1a1aa]">
            {details.map((item) => (
              <div key={item.label} className="grid grid-cols-[72px_minmax(0,1fr)] gap-2">
                <span className="shrink-0 text-[#71717a]">{item.label}</span>
                <span className="min-w-0 break-words text-[#d4d4d8]">{String(item.value || "")}</span>
              </div>
            ))}
            {(repeatedTargets.length > 0 || recoveryReason) && (
              <div className="grid grid-cols-[72px_minmax(0,1fr)] gap-2">
                <span className="shrink-0 text-[#71717a]">{language === "zh" ? "恢复信息" : "Recovery"}</span>
                <span className="min-w-0 break-words text-[#d4d4d8]">
                  {[recoveryReason, repeatedTargets.length > 0 ? repeatedTargets.join(", ") : ""].filter(Boolean).join(" · ")}
                </span>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function isFinishedTurnStatus(status: string) {
  return status === "done" ||
    status === "completed" ||
    status === "completed_with_changes" ||
    status === "success" ||
    status === "partial" ||
    status === "blocked" ||
    status === "error" ||
    status === "canceled";
}

function getLatestThoughtBlock(blocks: any[]) {
  return [...blocks].reverse().find((block) => block?.type === "thought" && String(block.content || "").trim());
}

function TurnActivityNotice({
  thoughtSummaryText,
  isThinking,
  language,
  chatFontSize,
}: {
  thoughtSummaryText?: string;
  isThinking?: boolean;
  language: "zh" | "en";
  chatFontSize: number;
  text?: string;
}) {
  const resolvedThoughtSummaryText = String(thoughtSummaryText || "").trim();
  if (!resolvedThoughtSummaryText) return null;
  const thoughtTitle = language === "zh"
    ? isThinking ? "正在整理思路" : "思考摘要"
    : isThinking ? "Thinking" : "Thinking summary";
  return (
    <div
      data-testid="turn-activity-notice"
      className="ml-9 rounded-2xl border border-[rgba(96,165,250,0.2)] bg-[rgba(37,99,235,0.08)] px-4 py-3 text-[12px] text-[#bfdbfe]"
    >
      {resolvedThoughtSummaryText && (
        <div data-testid="turn-activity-thought-summary" className="max-h-[42vh] overflow-y-auto pr-1" style={{ fontSize: `${chatFontSize}px` }}>
          <div className="mb-1.5 flex items-center gap-2 font-mono text-[10.5px] text-[#93c5fd]">
            <span className={`h-1.5 w-1.5 rounded-full ${isThinking ? "bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.75)] animate-pulse" : "bg-[#34d399]"}`} />
            <span>{thoughtTitle}</span>
          </div>
          <MarkdownRenderer
            content={resolvedThoughtSummaryText}
            baseFontSize={chatFontSize}
            sourceId="turn-activity-thought-summary"
            linkWorkspaceFiles
          />
        </div>
      )}
    </div>
  );
}

function SubagentActivityNotice({
  runs,
  language,
  onOpen,
}: {
  runs: ReturnType<typeof projectSubagentRuns>;
  language: "zh" | "en";
  onOpen: (id?: string) => void;
}) {
  if (runs.length === 0) return null;
  const activeRuns = runs.filter((run) => isSubagentActiveStatus(run.status));
  const closedRuns = runs.filter((run) => !!run.closedAt);
  const latestRun = runs[runs.length - 1];
  const rows = [
    {
      key: "created",
      icon: IconSubagent,
      text: language === "zh" ? `已创建 ${runs.length} 个智能体` : `Created ${runs.length} subagent${runs.length === 1 ? "" : "s"}`,
      id: latestRun?.id,
      active: false,
    },
    ...(closedRuns.length > 0 ? [{
      key: "closed",
      icon: IconSubagentClosed,
      text: language === "zh" ? `已关闭 ${closedRuns.length} 个智能体` : `Closed ${closedRuns.length} subagent${closedRuns.length === 1 ? "" : "s"}`,
      id: closedRuns[closedRuns.length - 1]?.id,
      active: false,
    }] : []),
    ...activeRuns.slice(-3).map((run) => ({
      key: run.id,
      icon: IconSubagent,
      text: `${run.name} · ${run.progress?.title || (language === "zh" ? "正在执行" : "Running")}${run.progress?.target ? `：${String(run.progress.target).split("/").pop()}` : ""}`,
      id: run.id,
      active: true,
    })),
  ];

  return (
    <div data-testid="subagent-activity-notice" className="ml-9 w-full max-w-[min(760px,calc(100%-2.25rem))] py-1">
      <div className="space-y-0.5">
        {rows.map((row) => {
          const RowIcon = row.icon;
          return (
            <button
              key={row.key}
              type="button"
              data-testid={`subagent-activity-${row.key}`}
              onClick={() => onOpen(row.id)}
              title={language === "zh" ? "查看子智能体执行详情" : "Inspect subagent activity"}
              aria-label={`${row.text}，${language === "zh" ? "打开子智能体面板" : "open subagents panel"}`}
              className="group flex min-h-8 w-full min-w-0 items-center gap-3 rounded-[6px] px-2 py-1 text-left text-[12px] text-[var(--surface-text-muted)] transition-colors hover:bg-[color-mix(in_srgb,var(--accent)_7%,transparent)] hover:text-[var(--surface-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
            >
              <span className="flex h-5 w-5 shrink-0 items-center justify-center text-[var(--surface-text-muted)] group-hover:text-[var(--accent-light)]">
                {row.active
                  ? <span className="h-2 w-2 rounded-full bg-[#60a5fa] shadow-[0_0_7px_rgba(96,165,250,0.75)] animate-pulse" />
                  : <RowIcon className="h-4 w-4" />}
              </span>
              <span className="min-w-0 flex-1 truncate">{row.text}</span>
              <IconChevronRight className="h-3.5 w-3.5 shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
            </button>
          );
        })}
      </div>
    </div>
  );
}

function formatThoughtDuration(duration: unknown, language: "zh" | "en"): string {
  const ms = Number(duration);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const seconds = ms > 600 ? ms / 1000 : ms;
  const formatted = seconds >= 10 ? Math.round(seconds).toString() : seconds.toFixed(1).replace(/\.0$/, "");
  return language === "zh" ? `用时 ${formatted}s` : `${formatted}s`;
}

function ThoughtBlock({
  block,
  language,
  chatFontSize,
  summaryText,
  compact = false,
}: {
  block: any;
  language: "zh" | "en";
  chatFontSize: number;
  summaryText?: string;
  compact?: boolean;
}) {
  const rawContent = String(block.content || "").trim();
  const [isRawOpen, setIsRawOpen] = useState(false);
  const [renderLimit, setRenderLimit] = useState(20000);

  if (!rawContent) return null;
  const computedSummaryText = useMemo(() => {
    const display = deriveThoughtDisplay(rawContent, {
      language,
      density: compact ? "adaptive" : "compact",
      mode: compact ? "latest" : "first",
    });
    return display.summaryText;
  }, [compact, language, rawContent]);
  const resolvedSummaryText = String(summaryText || "").trim() || computedSummaryText;
  if (!resolvedSummaryText) return null;
  const isStreamingThought = !!block.isStreaming;
  const durationLabel = formatThoughtDuration(block.duration, language);
  const title = language === "zh"
    ? isStreamingThought ? "正在整理思路" : "思考摘要"
    : isStreamingThought ? "Thinking" : "Thinking summary";
  const statusLabel = language === "zh"
    ? isStreamingThought ? "摘要会持续更新" : "原始推理已折叠"
    : isStreamingThought ? "Summary updates live" : "Raw reasoning is folded";
  const wrapperClass = compact
    ? "mt-2 flex w-full min-w-0 items-start justify-start gap-3"
    : "mt-4 flex w-full min-w-0 items-start justify-start gap-3";

  const hasMore = rawContent.length > renderLimit;
  const displayContent = hasMore
    ? rawContent.slice(0, renderLimit) + "\n\n...(truncated for performance)..."
    : rawContent;

  return (
    <div data-testid="thought-block" className={wrapperClass}>
      <div className="mt-1 flex-shrink-0">
        <IconLogoM className={`theme-text drop-shadow-[0_0_8px_var(--accent-subtle)] ${compact ? "h-5 w-5" : "h-6 w-6"}`} />
      </div>
      <div
        data-testid="thought-summary-lines"
        className={`${compact ? "my-0" : "my-1"} min-w-0 flex-1 rounded-xl border border-[#27272a] bg-[#07070a] px-3 py-2 text-[#e4e4e7]`}
        style={{ fontSize: `${chatFontSize}px` }}
      >
        <div className="mb-2 flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-[#a1a1aa]">
          <span className="inline-flex items-center gap-1.5 text-[#d4d4d8]">
            <span className={`h-1.5 w-1.5 rounded-full ${isStreamingThought ? "bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.75)] animate-pulse" : "bg-[#34d399]"}`} />
            {title}
          </span>
          <span className="rounded-full border border-[#27272a] bg-[#050507] px-2 py-0.5">{statusLabel}</span>
          {durationLabel && (
            <span className="rounded-full border border-[rgba(96,165,250,0.22)] bg-[rgba(37,99,235,0.08)] px-2 py-0.5 text-[#bfdbfe]">
              {durationLabel}
            </span>
          )}
        </div>
        <MarkdownRenderer
          content={resolvedSummaryText}
          baseFontSize={chatFontSize}
          sourceId={`thought-${block.id ?? "current"}`}
          linkWorkspaceFiles
        />

        {/* Accordion for Raw Reasoning */}
        <div className="mt-3 pt-2 border-t border-[#27272a]/60">
          <button
            type="button"
            onClick={() => setIsRawOpen(prev => !prev)}
            className="flex items-center gap-1 font-mono text-[10px] text-[#a1a1aa] hover:text-[#e4e4e7] transition-colors"
          >
            {isRawOpen ? <IconChevronDown className="h-3.5 w-3.5" /> : <IconChevronRight className="h-3.5 w-3.5" />}
            <span>
              {language === "zh"
                ? `${isRawOpen ? "收起" : "查看"}原始推理 (${formatTokenCount(rawContent.length)} 字符)`
                : `${isRawOpen ? "Hide" : "Show"} Raw Reasoning (${formatTokenCount(rawContent.length)} chars)`}
            </span>
          </button>

          {isRawOpen && (
            <div
              className="mt-2 max-h-[300px] overflow-y-auto rounded-lg border border-[#202023] bg-[#030304] p-2.5 text-[#d4d4d8] scrollbar-thin scrollbar-thumb-zinc-800 scrollbar-track-transparent"
              style={{ contentVisibility: "auto" }}
            >
              <MarkdownRenderer
                content={displayContent}
                baseFontSize={chatFontSize - 1}
                sourceId={`thought-raw-${block.id ?? "current"}`}
              />
              {hasMore && (
                <div className="mt-3 border-t border-[#27272a]/40 pt-2 flex justify-between items-center">
                  <span className="text-[10px] text-[#71717a]">
                    {language === "zh"
                      ? `已加载 ${renderLimit} / ${rawContent.length} 字符`
                      : `Loaded ${renderLimit} / ${rawContent.length} chars`}
                  </span>
                  <button
                    type="button"
                    onClick={() => setRenderLimit(prev => prev + 50000)}
                    className="text-[10.5px] text-[#38bdf8] hover:text-[#7dd3fc] font-medium transition-colors"
                  >
                    {language === "zh" ? "加载更多..." : "Load more..."}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function TurnPhaseDivider({ label }: { label: string }) {
  return (
    <div data-testid="turn-phase-divider" className="ml-9 flex items-center gap-3 py-1">
      <span className="shrink-0 rounded-full border border-[var(--surface-border-soft)] bg-[var(--surface-1)] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--surface-text-muted)]">
        {label}
      </span>
      <span className="h-px min-w-0 flex-1 bg-[color-mix(in_srgb,var(--accent)_32%,transparent)]" />
    </div>
  );
}

function TurnProcessDisclosure({
  collapsed,
  count,
  toolCount,
  changedFileCount,
  elapsedSeconds,
  summary,
  language,
  onToggle,
}: {
  collapsed: boolean;
  count: number;
  toolCount: number;
  changedFileCount: number;
  elapsedSeconds: number;
  summary?: string;
  language: "zh" | "en";
  onToggle: () => void;
}) {
  if (count <= 0) return null;
  const details = [
    language === "zh" ? `${toolCount} 个工具` : `${toolCount} tool${toolCount === 1 ? "" : "s"}`,
    changedFileCount > 0
      ? (language === "zh" ? `${changedFileCount} 个文件` : `${changedFileCount} file${changedFileCount === 1 ? "" : "s"}`)
      : "",
    elapsedSeconds > 0 ? `${Math.round(elapsedSeconds)}s` : "",
  ].filter(Boolean).join(" · ");
  const action = collapsed
    ? language === "zh" ? "展开过程" : "Show process"
    : language === "zh" ? "收起过程" : "Hide process";
  const label = `${action}（${count} · ${details}）`;
  return (
    <button
      type="button"
      data-testid="turn-process-disclosure"
      data-process-collapsed={collapsed ? "true" : "false"}
      onClick={onToggle}
      title={summary || label}
      className="turn-process-disclosure ml-9 inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10.5px] font-medium transition-colors"
      aria-expanded={!collapsed}
    >
      {collapsed ? <IconChevronRight className="h-3 w-3" /> : <IconChevronDown className="h-3 w-3" />}
      <span>{label}</span>
    </button>
  );
}

function TurnVerificationStages({ stages, language }: {
  stages: TurnValidationSummary["stages"];
  language: "zh" | "en";
}) {
  const explanations = stages.filter(stage => stage.reason || stage.manual);
  return (
    <div className="min-w-0 space-y-1.5 text-[11.5px] leading-relaxed text-[var(--surface-text-muted)]">
      <ul
        data-testid="turn-verification-stages"
        aria-label={language === "zh" ? "当前版本验证" : "Current version checks"}
        className="flex min-w-0 flex-wrap gap-x-5 gap-y-1.5"
      >
        {stages.map(stage => (
          <li key={stage.id} data-stage={stage.id} className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5">
            <span className="text-[var(--surface-text)]">{stage.name}</span>
            <span className="inline-flex items-center gap-1">
              {stage.status === "passed" ? <IconCheck aria-hidden="true" className="h-3.5 w-3.5 text-[#10b981]" />
                : stage.status === "failed" ? <IconClose aria-hidden="true" className="h-3.5 w-3.5 text-[#ef4444]" />
                : stage.status === "unverified" ? <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                : <span aria-hidden="true" className="h-px w-2 bg-[var(--surface-text-subtle)]" />}
              {stage.label}
            </span>
            {stage.detail && <span className="break-all">{stage.detail}</span>}
          </li>
        ))}
      </ul>
      {explanations.length > 0 && (
        <details data-testid="turn-verification-guidance" className="min-w-0">
          <summary className="w-fit cursor-pointer rounded-sm hover:text-[var(--surface-text-strong)]">
            {language === "zh" ? "验证说明与手动步骤" : "Check details and manual steps"}
          </summary>
          <dl className="mt-1.5 space-y-1.5 break-words border-l border-[var(--surface-border)] pl-3">
            {explanations.map(stage => (
              <div key={stage.id} data-stage={stage.id}>
                <dt className="font-medium text-[var(--surface-text)]">{stage.name} · {stage.label}</dt>
                <dd>{[stage.reason, stage.manual].filter(Boolean).join(language === "zh" ? "" : " ")}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
    </div>
  );
}

function TurnChangesCard({
  entries,
  totalExecutedEdits,
  language,
  onOpenDiff,
  chatFontSize,
  validationSummary,
}: {
  entries: Array<{
    taskId: number;
    target: string;
    displayTarget: string;
    added: number;
    removed: number;
    editCount: number;
  }>;
  totalExecutedEdits: number;
  language: "zh" | "en";
  onOpenDiff: (taskId: number) => void;
  chatFontSize?: number;
  validationSummary?: TurnValidationSummary | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const stages = validationSummary?.stages;
  const verification = stages?.length ? <TurnVerificationStages stages={stages} language={language} /> : null;
  const showSummary = !verification ||
    (validationSummary?.level === "failed" && !stages?.some(stage => stage.status === "failed")) ||
    (validationSummary?.level === "pending" && !stages?.some(stage => stage.status === "unverified"));
  const font = chatFontSize ? getTurnProcessFontStyle(chatFontSize) : undefined;
  if (entries.length === 0) return verification && (
    <div className="turn-process-font-scope ml-9" style={font}>{verification}</div>
  );

  const headerText = language === "zh"
    ? `变更文件 · ${entries.length} 个文件`
    : `Changed files · ${entries.length} file${entries.length > 1 ? "s" : ""}`;
  const subText = language === "zh"
    ? `${totalExecutedEdits} 次修改`
    : `${totalExecutedEdits} edit${totalExecutedEdits > 1 ? "s" : ""}`;


  return (
    <div
      className="turn-process-font-scope ml-9 rounded-xl border border-[var(--surface-border)] bg-[var(--surface-1)] px-3.5 py-2.5"
      style={font}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="turn-changes-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
            title={subText}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-1.5 py-0.5 text-left text-[12px] font-medium text-[var(--surface-text-strong)] transition-colors hover:bg-[var(--surface-2)]"
          >
            <IconCode className="h-3.5 w-3.5 text-[#60a5fa]" />
            <span>{headerText}</span>
            {expanded
              ? <IconChevronDown className="h-3.5 w-3.5 text-[var(--surface-text-subtle)]" />
              : <IconChevronRight className="h-3.5 w-3.5 text-[var(--surface-text-subtle)]" />}
          </button>
          {!expanded && entries.slice(0, 3).map((entry) => (
            <button
              key={`chip-${entry.target}-${entry.taskId}`}
              type="button"
              onClick={() => onOpenDiff(entry.taskId)}
              title={entry.target}
              className="inline-flex max-w-[220px] items-center gap-1.5 rounded-lg border border-[var(--surface-border-soft)] bg-[var(--surface-2)] px-2 py-0.5 text-[11px] transition-colors hover:border-[var(--surface-border)] hover:bg-[var(--surface-3)]"
            >
              <span className="truncate font-mono text-[var(--surface-text)]">{entry.displayTarget}</span>
              <span className="shrink-0 font-medium text-[#10b981]">+{entry.added}</span>
              <span className="shrink-0 font-medium text-[#f87171]">-{entry.removed}</span>
            </button>
          ))}
          {!expanded && entries.length > 3 && (
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="rounded-lg px-1.5 py-0.5 text-[11px] text-[var(--surface-text-muted)] transition-colors hover:text-[var(--surface-text-strong)]"
            >
              +{entries.length - 3}
            </button>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {validationSummary && showSummary && (
            <span
              data-testid="turn-validation-summary"
              title={validationSummary.label}
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${
                validationSummary.level === "failed"
                  ? "border-[#f87171]/30 bg-[#f87171]/10 text-[#f87171]"
                  : validationSummary.level === "pending" ? "border-amber-500/30 bg-amber-500/10 turn-validation-pending"
                  : "border-[#10b981]/30 bg-[#10b981]/10 text-[#34d399]"
              }`}
            >
              {validationSummary.level === "passed" ? "✓ " : ""}{validationSummary.compact}
            </span>
          )}
          <button
            type="button"
            onClick={() => onOpenDiff(entries[0].taskId)}
            className="rounded-lg px-2 py-0.5 text-[11px] font-medium text-[var(--surface-text-muted)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--surface-text-strong)]"
          >
            {language === "zh" ? "查看 Diff →" : "View Diff →"}
          </button>
        </div>
      </div>
      {verification && <div className="mt-2 border-t border-[var(--surface-border-soft)] px-1.5 pt-2">{verification}</div>}
      {expanded && <div data-testid="turn-changes-details" className="mt-2.5 space-y-1.5 border-t border-[var(--surface-border-soft)] pt-2.5">
        {entries.map((entry) => (
          <button
            key={`${entry.target}-${entry.taskId}`}
            type="button"
            onClick={() => onOpenDiff(entry.taskId)}
            data-testid="turn-change-entry"
            data-target={entry.target}
            className="flex w-full items-center gap-3 rounded-lg border border-[var(--surface-border-soft)] bg-[var(--surface-2)] px-3 py-1.5 text-left transition-colors hover:border-[var(--surface-border)] hover:bg-[var(--surface-3)]"
          >
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[12.5px] font-medium text-[var(--surface-text-strong)]">{entry.displayTarget}</span>
              <span className="block truncate text-[11px] text-[var(--surface-text-subtle)]">{entry.target}</span>
            </span>
            {entry.editCount > 1 && (
              <span className="shrink-0 rounded-full border border-[var(--surface-border)] bg-[var(--surface-1)] px-2 py-0.5 text-[10px] text-[var(--surface-text-muted)]">
                {language === "zh" ? `${entry.editCount} 次编辑` : `${entry.editCount} edits`}
              </span>
            )}
            <span className="shrink-0 text-[11px] font-medium text-[#10b981]">+{entry.added}</span>
            <span className="shrink-0 text-[11px] font-medium text-[#f87171]">-{entry.removed}</span>
          </button>
        ))}
      </div>}
    </div>
  );
}

function ReadContextGroupCard({
  blocks,
  language,
}: {
  blocks: any[];
  language: "zh" | "en";
}) {
  const [expanded, setExpanded] = useState(false);
  const entries = buildReadContextEntries(blocks, language);
  const totalCount = blocks.length;
  const uniqueCount = entries.length;
  const duplicateCount = Math.max(0, totalCount - uniqueCount);
  const cachedCount = entries.reduce((sum, entry) => sum + entry.cachedCount, 0);
  const previewTargets = entries.map((entry) =>
    entry.count > 1 ? `${entry.displayTarget} x${entry.count}` : entry.displayTarget
  ).slice(0, 3).filter(Boolean);
  const hiddenCount = Math.max(0, entries.length - previewTargets.length);
  const previewText = previewTargets.join(language === "zh" ? "、" : ", ");
  const title = duplicateCount > 0
    ? language === "zh"
      ? `已读取 ${uniqueCount} 项有效上下文（共 ${totalCount} 次）`
      : `Read ${uniqueCount} effective context item${uniqueCount > 1 ? "s" : ""} (${totalCount} total)`
    : language === "zh"
    ? `已读取 ${totalCount} 项上下文`
    : `Read ${totalCount} context item${totalCount > 1 ? "s" : ""}`;
  const duplicateText = duplicateCount > 0
    ? language === "zh"
      ? `去重 ${duplicateCount} 次重复读取${cachedCount ? `，其中 ${cachedCount} 次为缓存复用` : ""}`
      : `Deduped ${duplicateCount} repeated read${duplicateCount > 1 ? "s" : ""}${cachedCount ? `, ${cachedCount} cached` : ""}`
    : "";
  const toggleText = expanded
    ? language === "zh" ? "收起" : "Collapse"
    : language === "zh" ? "展开" : "Expand";

  return (
    <div className="ml-9 max-w-[calc(100%-2.25rem)] min-w-0">
      <button
        type="button"
        data-testid="read-context-group"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full min-w-0 flex-wrap items-start gap-2 rounded-xl border border-[#1f2937] bg-[#07070a] px-3 py-2 text-left transition-colors hover:border-[#374151] hover:bg-[#09090b]"
      >
        {expanded ? (
          <IconChevronDown className="h-3.5 w-3.5 shrink-0 text-[#71717a]" />
        ) : (
          <IconChevronRight className="h-3.5 w-3.5 shrink-0 text-[#71717a]" />
        )}
        <IconCheck className="h-3.5 w-3.5 shrink-0 text-[#10b981]" />
        <span className="min-w-0 max-w-full break-words text-[12px] font-medium text-[#d4d4d8]">{title}</span>
        {previewText && (
          <span className="min-w-0 flex-1 truncate text-[11px] text-[#71717a]">
            · {previewText}{hiddenCount > 0 ? ` +${hiddenCount}` : ""}
          </span>
        )}
        {duplicateText && (
          <span data-testid="read-context-group-dedupe" className="max-w-full whitespace-normal break-words rounded-full border border-[rgba(96,165,250,0.22)] bg-[rgba(37,99,235,0.08)] px-2 py-0.5 text-[10px] text-[#93c5fd]">
            {duplicateText}
          </span>
        )}
        <span className="shrink-0 rounded-full border border-[#27272a] bg-[#050507] px-2 py-0.5 text-[10px] text-[#a1a1aa]">
          {toggleText}
        </span>
      </button>

      {expanded && (
        <div
          data-testid="read-context-group-details"
          className="mt-2 space-y-1 rounded-xl border border-[#1f1f23] bg-[#050507] p-2"
        >
          {entries.map((entry) => {
            return (
              <div
                key={entry.key}
                data-testid="read-context-item"
                className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 rounded-lg px-2 py-1.5 text-[11px] text-[#a1a1aa]"
              >
                <IconCheck className="h-3 w-3 text-[#10b981]" />
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0 text-[#71717a]">{entry.label}</span>
                    <span className="min-w-0 truncate font-mono text-[#d4d4d8]" title={entry.target}>
                      {entry.displayTarget}
                    </span>
                    {entry.count > 1 && (
                      <span data-testid="read-context-item-repeat" className="shrink-0 rounded-full border border-[#334155] bg-[#0f172a] px-1.5 py-0.5 text-[9px] text-[#93c5fd]">
                        x{entry.count}{entry.cachedCount ? ` / ${entry.cachedCount} cached` : ""}
                      </span>
                    )}
                  </div>
                  {entry.target !== entry.displayTarget && (
                    <div className="truncate font-mono text-[10px] text-[#52525b]" title={entry.target}>
                      {entry.target}
                    </div>
                  )}
                  {entry.summary && (
                    <div data-testid="read-context-item-summary" className="truncate text-[10.5px] text-[#94a3b8]">
                      {entry.summary}
                    </div>
                  )}
                </div>
                <span className="shrink-0 rounded-full border border-[rgba(52,211,153,0.18)] bg-[rgba(52,211,153,0.08)] px-1.5 py-0.5 text-[9px] text-[#86efac]">
                  {language === "zh" ? "完成" : "Done"}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function CompletedToolGroupCard({
  blocks,
  language,
}: {
  blocks: any[];
  language: "zh" | "en";
}) {
  const [expanded, setExpanded] = useState(false);
  // Only consider tool blocks; thought blocks in the range are transparent.
  const toolBlocks = blocks.filter((block) => block.type === "tool");
  const commandBlocks = toolBlocks.filter((block) => isCommandLikeToolName(String(block.toolName || "")));
  const nonCommandBlocks = toolBlocks.filter((block) => !isCommandLikeToolName(String(block.toolName || "")));
  const previewNames = [
    ...nonCommandBlocks.slice(0, 2).map((block) => compactToolTarget(block.target, String(block.toolName || ""), language)),
    ...commandBlocks.slice(0, 1).map((block) => compactToolTarget(block.target, String(block.toolName || ""), language)),
  ].filter(Boolean);
  const hiddenCount = Math.max(0, toolBlocks.length - previewNames.length);
  const editCount = toolBlocks.filter((block) => TOOL_SUMMARY_GROUPS.edit.has(String(block.toolName || ""))).length;
  const readCount = toolBlocks.filter((block) => TOOL_SUMMARY_GROUPS.read.has(String(block.toolName || ""))).length;
  const tableCount = toolBlocks.filter((block) => TOOL_SUMMARY_GROUPS.table.has(String(block.toolName || ""))).length;
  const commandCount = commandBlocks.length;
  const typeSummaryParts: string[] = [];
  if (language === "zh") {
    if (editCount) typeSummaryParts.push(`修改 ${editCount} 个文件`);
    if (readCount) typeSummaryParts.push(`读取/搜索 ${readCount} 项`);
    if (tableCount) typeSummaryParts.push(`分析 ${tableCount} 次表格`);
    if (commandCount) typeSummaryParts.push(`运行 ${commandCount} 条命令`);
  } else {
    if (editCount) typeSummaryParts.push(`${editCount} file edit${editCount > 1 ? "s" : ""}`);
    if (readCount) typeSummaryParts.push(`${readCount} read/search operation${readCount > 1 ? "s" : ""}`);
    if (tableCount) typeSummaryParts.push(`${tableCount} table operation${tableCount > 1 ? "s" : ""}`);
    if (commandCount) typeSummaryParts.push(`${commandCount} command${commandCount > 1 ? "s" : ""}`);
  }
  const typeSummary = typeSummaryParts.join(language === "zh" ? "，" : ", ");
  const title = language === "zh"
    ? `已完成 ${toolBlocks.length} 次工具调用`
    : `${toolBlocks.length} completed tool call${toolBlocks.length > 1 ? "s" : ""}`;
  const toggleText = expanded
    ? language === "zh" ? "收起" : "Collapse"
    : language === "zh" ? "展开" : "Expand";

  return (
    <div className="ml-9 max-w-[calc(100%-2.25rem)] min-w-0">
      <button
        type="button"
        data-testid="completed-tool-group"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full min-w-0 flex-wrap items-start gap-2 rounded-xl border border-[#1f2937] bg-[#07070a] px-3 py-2 text-left transition-colors hover:border-[#374151] hover:bg-[#09090b]"
      >
        {expanded ? (
          <IconChevronDown className="h-3.5 w-3.5 shrink-0 text-[#71717a]" />
        ) : (
          <IconChevronRight className="h-3.5 w-3.5 shrink-0 text-[#71717a]" />
        )}
        <IconCheck className="h-3.5 w-3.5 shrink-0 text-[#10b981]" />
        <span className="min-w-0 max-w-full break-words text-[12px] font-medium text-[#d4d4d8]">{title}</span>
        {typeSummary && (
          <span data-testid="completed-tool-group-type-summary" className="min-w-0 max-w-full break-words text-[11px] text-[#94a3b8]">
            · {typeSummary}
          </span>
        )}
        {previewNames.length > 0 && (
          <span className="min-w-0 flex-1 truncate text-[11px] text-[#71717a]">
            · {previewNames.join(language === "zh" ? "、" : ", ")}{hiddenCount > 0 ? ` +${hiddenCount}` : ""}
          </span>
        )}
        <span className="shrink-0 rounded-full border border-[#27272a] bg-[#050507] px-2 py-0.5 text-[10px] text-[#a1a1aa]">
          {toggleText}
        </span>
      </button>

      {expanded && (
        <div
          data-testid="completed-tool-group-details"
          className="mt-2 space-y-1 rounded-xl border border-[#1f1f23] bg-[#050507] p-2"
        >
          {toolBlocks.map((block) => {
            const toolName = String(block.toolName || "");
            const label = getCompletedToolGroupToolLabel(toolName, language);
            const displayTarget = compactToolTarget(block.target, toolName, language);
            const target = fullToolTarget(block.target, toolName, language);
            const statusCopy = getChatFeedbackStatusCopy(
              normalizeChatFeedbackStatus(block.toolStatus || "executed"),
              language,
            );

            return (
              <div
                key={block.id}
                data-testid="completed-tool-group-item"
                className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 rounded-lg px-2 py-1.5 text-[11px] text-[#a1a1aa]"
              >
                <IconCheck className="h-3 w-3 text-[#10b981]" />
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0 text-[#71717a]">{label}</span>
                    <span className="min-w-0 truncate font-mono text-[#d4d4d8]" title={target}>
                      {displayTarget}
                    </span>
                  </div>
                  {target !== displayTarget && (
                    <div className="truncate font-mono text-[10px] text-[#52525b]" title={target}>
                      {target}
                    </div>
                  )}
                  {(block.observationSummary || block.intentSummary || block.why) && (
                    <div data-testid="completed-tool-item-summary" className="truncate text-[10.5px] text-[#94a3b8]">
                      {block.observationSummary || block.intentSummary || block.why}
                    </div>
                  )}
                </div>
                <span className="shrink-0 rounded-full border border-[rgba(52,211,153,0.18)] bg-[rgba(52,211,153,0.08)] px-1.5 py-0.5 text-[9px] text-[#86efac]">
                  {statusCopy.shortLabel}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ChatOperationClusterBlock({
  cluster,
  language,
}: {
  cluster: ChatOperationCluster;
  language: "zh" | "en";
}) {
  const [expanded, setExpanded] = useState(false);
  const toneClass = getOperationClusterTone(cluster.kind);
  const toggleText = expanded
    ? language === "zh" ? "收起" : "Collapse"
    : language === "zh" ? "展开" : "Expand";
  const duplicateText = cluster.duplicateCount > 0
    ? language === "zh"
      ? `去重 ${cluster.duplicateCount} 次重复读取${cluster.cachedCount ? `，其中 ${cluster.cachedCount} 次为缓存复用` : ""}`
      : `Deduped ${cluster.duplicateCount} repeated read${cluster.duplicateCount > 1 ? "s" : ""}${cluster.cachedCount ? `, ${cluster.cachedCount} cached` : ""}`
    : "";
  const buttonLegacyTestId = cluster.legacyTestId;
  const detailsLegacyTestId = cluster.legacyTestId === "read-context-group"
    ? "read-context-group-details"
    : cluster.legacyTestId === "completed-tool-group"
    ? "completed-tool-group-details"
    : undefined;
  const itemLegacyTestId = cluster.legacyTestId === "read-context-group"
    ? "read-context-item"
    : cluster.legacyTestId === "completed-tool-group"
    ? "completed-tool-group-item"
    : undefined;

  return (
    <div
      data-testid="chat-operation-cluster"
      data-kind={cluster.kind}
      className="ml-9 max-w-[calc(100%-2.25rem)] min-w-0 overflow-hidden"
    >
      <button
        type="button"
        data-testid={buttonLegacyTestId}
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className="group flex w-full min-w-0 flex-wrap items-start gap-2 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--accent)_6%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-offset-2 focus-visible:ring-offset-transparent"
      >
        {expanded ? (
          <IconChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--surface-text-muted)]" />
        ) : (
          <IconChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--surface-text-muted)]" />
        )}
        <IconCheck className={`h-3.5 w-3.5 shrink-0 ${toneClass}`} />
        <span className="min-w-0 max-w-full break-words text-[13px] font-semibold text-[var(--surface-text)]">{cluster.title}</span>
        {cluster.countSummary && (
          <span data-testid="chat-operation-count-summary" className="min-w-0 max-w-full break-words text-[12px] text-[var(--surface-text-subtle)]">
            · {language === "zh" ? `已探索 ${cluster.countSummary}` : cluster.countSummary}
          </span>
        )}
        {cluster.previewText && (
          <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--surface-text-muted)]">
            · {cluster.previewText}
          </span>
        )}
        {duplicateText && (
          <span data-testid="read-context-group-dedupe" className="max-w-full whitespace-normal break-words rounded-full border border-[rgba(96,165,250,0.22)] bg-[rgba(37,99,235,0.08)] px-2 py-0.5 text-[10px] text-[#93c5fd]">
            {duplicateText}
          </span>
        )}
        <span className="max-w-full whitespace-normal break-words rounded-full border border-[var(--surface-border-soft)] px-2 py-0.5 text-[10px] text-[var(--surface-text-muted)]">
          {toggleText}
        </span>
      </button>

      {expanded && (
        <div
          data-testid="chat-operation-cluster-details"
          className="ml-6 mt-1.5 min-w-0 max-w-full space-y-1 overflow-hidden border-l border-[var(--surface-border-soft)] pl-3"
        >
          {detailsLegacyTestId && (
            <div data-testid={detailsLegacyTestId} className="space-y-1">
              {cluster.items.map((item) => (
                <div
                  key={item.key}
                  data-testid={itemLegacyTestId}
                  data-kind={item.kind}
                  className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 rounded-md px-1.5 py-1 text-[12px] text-[var(--surface-text-subtle)]"
                >
                  <IconCheck className={`h-3 w-3 ${getOperationClusterTone(item.kind)}`} />
                  <div className="min-w-0">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="shrink-0 font-semibold text-[var(--surface-text)]">{item.label}</span>
                      <span className="min-w-0 truncate font-mono text-[var(--surface-text-subtle)]" title={item.target}>
                        {item.displayTarget}
                      </span>
                      {item.count > 1 && (
                        <span data-testid="read-context-item-repeat" className="max-w-full whitespace-normal break-words rounded-full border border-[var(--surface-border-soft)] px-1.5 py-0.5 text-[9px] text-[#93c5fd]">
                          x{item.count}{item.cachedCount ? ` / ${item.cachedCount} cached` : ""}
                        </span>
                      )}
                    </div>
                    {item.target !== item.displayTarget && (
                      <div className="truncate font-mono text-[10px] text-[var(--surface-text-muted)]" title={item.target}>
                        {item.target}
                      </div>
                    )}
                    {item.summary && (
                      <div data-testid={cluster.legacyTestId === "read-context-group" ? "read-context-item-summary" : "completed-tool-item-summary"} className="truncate text-[10.5px] text-[var(--surface-text-muted)]">
                        {item.summary}
                      </div>
                    )}
                  </div>
                  <span className="shrink-0 rounded-full border border-[rgba(52,211,153,0.18)] bg-[rgba(52,211,153,0.08)] px-1.5 py-0.5 text-[9px] text-[#86efac]">
                    {language === "zh" ? "完成" : "Done"}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function getArchiveStepLabel(step: TurnArchiveStep, language: "zh" | "en") {
  if (step.activity?.label) return step.activity.label;
  if (step.phase?.title) return step.phase.title;
  if (language === "en") {
    if (step.kind === "message") return "Model note";
    if (step.kind === "discover") return "Scope";
    if (step.kind === "inspect") return "Context";
    if (step.kind === "edit") return "Edit";
    if (step.kind === "verify") return "Verify";
    if (step.kind === "command") return "Command";
    if (step.kind === "blocked") return step.status === "rejected" ? "Rejected" : "Blocked";
    return "Process";
  }
  if (step.kind === "message") return "模型说明";
  if (step.kind === "discover") return "定位范围";
  if (step.kind === "inspect") return "收集上下文";
  if (step.kind === "edit") return "实施修改";
  if (step.kind === "verify") return "运行验证";
  if (step.kind === "command") return "执行命令";
  if (step.kind === "blocked") return step.status === "rejected" ? "已拒绝" : "受阻";
  return "过程记录";
}

function normalizeProcessTextForCompare(text: string): string {
  return normalizeThoughtSummaryForCompare(text).replace(/\s+/g, "");
}

function processTextsOverlap(left: string, right: string): boolean {
  const a = normalizeProcessTextForCompare(left);
  const b = normalizeProcessTextForCompare(right);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 12 && b.length >= 12 && (a.includes(b) || b.includes(a))) return true;
  return false;
}

function liveTimelineContainsProcessText(model: ReturnType<typeof buildLiveTurnProcessTimelineModel> | null, text: string): boolean {
  const value = String(text || "").trim();
  if (!model || !value) return false;
  return model.steps.some((step) => {
    if (processTextsOverlap(step.intent, value)) return true;
    if (processTextsOverlap(step.note, value)) return true;
    return step.items.some((item: any) => item?.type === "agent" && item?.hiddenProcess && processTextsOverlap(String(item.content || ""), value));
  });
}

function getArchiveStepStatusLabel(step: TurnArchiveStep, language: "zh" | "en") {
  if (step.status === "not_executed") return language === "zh" ? "未执行" : "Not executed";
  if (step.status === "blocked") return language === "zh" ? "被阻止" : "Blocked";
  if (language === "en") {
    if (step.status === "running") return "Running";
    if (step.status === "failed") return "Execution failed";
    if (step.status === "rejected") return "Rejected";
    return "Done";
  }
  if (step.status === "running") return "进行中";
  if (step.status === "failed") return "执行失败";
  if (step.status === "rejected") return "拒绝";
  return "完成";
}

function ArchiveStepIcon({ step }: { step: TurnArchiveStep }) {
  const className = "h-3.5 w-3.5";
  if (step.status === "failed" || step.status === "rejected" || step.kind === "blocked") {
    return <IconClose className={`${className} text-[#f87171]`} />;
  }
  if (step.status === "running") {
    return <span className="h-2 w-2 rounded-full bg-[#60a5fa] shadow-[0_0_8px_rgba(96,165,250,0.8)] animate-pulse" />;
  }
  if (step.kind === "edit") return <IconCode className={`${className} text-[#93c5fd]`} />;
  if (step.kind === "verify" || step.kind === "command") return <IconTerminal className={`${className} text-[#c4b5fd]`} />;
  if (step.kind === "discover") return <IconFolder className={`${className} text-[#fbbf24]`} />;
  if (step.kind === "inspect") return <IconFileText className={`${className} text-[#34d399]`} />;
  return <IconCheck className={`${className} text-[#10b981]`} />;
}

function TurnArchiveStepCard({
  step,
  language,
  renderArchivedItem,
  variant = "archive",
}: {
  step: TurnArchiveStep;
  language: "zh" | "en";
  renderArchivedItem: (item: any) => React.ReactNode;
  variant?: "archive" | "live";
}) {
  const isLive = variant === "live";
  const hasSettledDetailItems = step.items.some((item: any) =>
    item?.status === "done" ||
    item?.status === "error" ||
    item?.status === "failed" ||
    item?.toolStatus === "executed" ||
    item?.toolStatus === "failed"
  );
  const runningWithDetail = isLive && step.status === "running" && hasSettledDetailItems;
  const defaultExpanded = (!isLive && step.expandedByDefault) || runningWithDetail;
  const [expanded, setExpanded] = useState(defaultExpanded);
  useEffect(() => {
    if (runningWithDetail) setExpanded(true);
  }, [runningWithDetail]);
  const detailItems = buildBlockRenderItems(step.items, false, false, language);
  const canExpandDetails = detailItems.length > 0;
  const toggleText = expanded
    ? isLive
      ? language === "zh" ? "收起操作" : "Hide actions"
      : language === "zh" ? "收起证据" : "Hide evidence"
    : isLive
      ? language === "zh" ? "展开操作" : "Show actions"
      : language === "zh" ? "查看证据" : "Show evidence";
  const targetText = step.targets.slice(0, 3).join(language === "zh" ? "、" : ", ");
  const hiddenTargetCount = Math.max(0, step.targets.length - 3);
  const primaryText = step.activity?.title || step.intent;
  const activitySummary = step.activity?.summary || "";
  const shouldShowTargetSummary = targetText && !primaryText.includes(targetText) && !activitySummary.includes(targetText);
  const summaryText = activitySummary || (step.summary
    ? `${step.summary}${shouldShowTargetSummary ? ` · ${targetText}${hiddenTargetCount ? ` +${hiddenTargetCount}` : ""}` : ""}`
    : "");
  const latestEvidenceText = step.activity?.recoveryHint || "";
  const headerContent = (
    <>
      <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center">
        <ArchiveStepIcon step={step} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-[10px] font-medium text-[var(--surface-text-subtle)]">
          <span data-testid="turn-archive-step-label" className="uppercase tracking-[0.12em]">
            {getArchiveStepLabel(step, language)}
          </span>
          <span className="text-[var(--surface-text-subtle)]">·</span>
          <span>
            {getArchiveStepStatusLabel(step, language)}
          </span>
        </span>
        <span data-testid="turn-archive-step-intent" className="mt-1 block whitespace-pre-wrap break-words text-[12.5px] font-medium leading-5 text-[var(--surface-text)]">
          {renderCompactMarkdownText(primaryText)}
        </span>
        {!(step.kind === "message" && canExpandDetails && expanded) && (isLive || step.status === "failed" || step.status === "blocked" || step.status === "not_executed") && summaryText && summaryText !== primaryText && (
          <span className="mt-0.5 block whitespace-pre-wrap break-words text-[11px] leading-4 text-[var(--surface-text-muted)]">
            {renderCompactMarkdownText(summaryText)}
          </span>
        )}
      </span>
      {canExpandDetails && (
        <span className="inline-flex max-w-full items-center gap-1.5 px-1 py-1 text-[10px] text-[var(--surface-text-muted)] transition-colors group-hover:text-[var(--surface-text)]">
          {expanded ? <IconChevronDown className="h-3.5 w-3.5" /> : <IconChevronRight className="h-3.5 w-3.5" />}
          {toggleText}
        </span>
      )}
    </>
  );

  return (
    <div
      data-testid={isLive ? "live-turn-step" : "turn-archive-step"}
      data-kind={step.kind}
      data-status={step.status}
      className="min-w-0 overflow-hidden border-t border-[var(--surface-border-soft)] py-2 first:border-t-0"
    >
      {canExpandDetails ? (
        <button
          type="button"
          data-testid="turn-archive-step-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="group flex w-full min-w-0 flex-wrap items-start gap-3 rounded-lg px-1 py-1 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--accent)_6%,transparent)]"
        >
          {headerContent}
        </button>
      ) : (
        <div className="flex w-full min-w-0 flex-wrap items-start gap-3 rounded-lg px-1 py-1 text-left">
          {headerContent}
        </div>
      )}

      {canExpandDetails && expanded && (
        <div data-testid="turn-archive-step-details" className="mt-2 min-w-0 max-w-full space-y-2 overflow-hidden pl-6 sm:pl-8">
          {detailItems.map((item: any, index: number) => (
            <React.Fragment key={`archived-step-${step.id}-${item.block?.id ?? item.blocks?.[0]?.id ?? index}-${index}`}>
              {renderArchivedItem(item)}
            </React.Fragment>
          ))}
        </div>
      )}
    </div>
  );
}

function TurnActivityDisclosure({
  model,
  variant,
  language,
  chatFontSize,
  renderItem,
  elapsedSeconds = 0,
  changedFileCount = 0,
  validationSummary = null,
  turnStatus,
}: {
  model: ReturnType<typeof buildLiveTurnProcessTimelineModel>;
  variant: "live" | "archive";
  language: "zh" | "en";
  chatFontSize: number;
  renderItem: (item: any) => React.ReactNode;
  elapsedSeconds?: number;
  changedFileCount?: number;
  validationSummary?: TurnValidationSummary | null;
  turnStatus?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const isLive = variant === "live";
  const relevantSteps = model.steps.filter((step) => step.kind !== "thinking");
  const currentStep = isLive
    ? [...relevantSteps].reverse().find((step) => step.status === "running") ?? relevantSteps[relevantSteps.length - 1]
    : null;
  const summary = (currentStep?.activity?.title || currentStep?.intent)?.replace(/\s+/g, " ").trim();
  const { failed: failedCount, blocked: blockedCount, label: issues } = summarizeTurnActivityIssues(relevantSteps, language);
  const roundedElapsed = Math.max(0, Math.round(Number(elapsedSeconds) || 0));
  const elapsedText = roundedElapsed >= 60
    ? `${Math.floor(roundedElapsed / 60)}m ${roundedElapsed % 60}s`
    : roundedElapsed > 0
      ? `${roundedElapsed}s`
      : "";
  const validationText = validationSummary?.label;
  const isRunningState =
    currentStep?.status === "running" ||
    (isLive && (turnStatus === "executing" || turnStatus === "planning"));
  const hasFailedState =
    failedCount > 0 ||
    validationSummary?.level === "failed" ||
    turnStatus === "error" ||
    turnStatus === "failed";
  const hasWarningState =
    validationSummary?.level === "pending" ||
    blockedCount > 0 ||
    turnStatus === "stopped_no_action" ||
    turnStatus === "paused";
  const statusDotClass = isRunningState
    ? "bg-[var(--accent)] animate-pulse"
    : hasFailedState
      ? "bg-[#f87171]"
      : hasWarningState
        ? "bg-[#fbbf24]"
        : "bg-[#10b981]";
  const archiveSummaryParts = [
    language === "zh"
      ? `已执行 ${model.stepCount} 步`
      : `${model.stepCount} step${model.stepCount === 1 ? "" : "s"}`,
    changedFileCount > 0
      ? (language === "zh" ? `修改 ${changedFileCount} 个文件` : `${changedFileCount} file${changedFileCount === 1 ? "" : "s"} changed`)
      : "",
    validationText,
    elapsedText,
  ].filter(Boolean).join(" · ");
  const label = language === "zh" ? "本轮活动" : "Turn activity";

  return (
    <div
      data-testid={isLive ? "live-turn-process-timeline" : "turn-activity-archive"}
      className="turn-process-font-scope ml-9 min-w-0 max-w-[calc(100%-2.25rem)]"
      style={getTurnProcessFontStyle(chatFontSize)}
    >
      <button
        ref={triggerRef}
        type="button"
        data-testid={isLive ? "live-turn-process-toggle" : "turn-process-archive-toggle"}
        aria-expanded={expanded}
        aria-controls={detailsId}
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full min-w-0 items-center gap-2 rounded-xl border border-[var(--surface-border-soft)] bg-[var(--surface-1)] px-3 py-1.5 text-left text-[12px] text-[var(--surface-text-muted)] transition-colors hover:border-[var(--surface-border)] hover:bg-[var(--surface-2)] hover:text-[var(--surface-text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
      >
        {expanded
          ? <IconChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
          : <IconChevronRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />}
        <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusDotClass}`} />
        <span className="shrink-0 font-medium text-[var(--surface-text)]">{label}</span>
        <span className="min-w-0 flex-1 truncate" title={summary || archiveSummaryParts}>
          {isLive && summary
            ? (
                <>
                  {renderCompactMarkdownInline(summary, "turn-activity-summary")}
                  {elapsedText && <span className="text-[var(--surface-text-subtle)]"> · {elapsedText}</span>}
                </>
              )
            : archiveSummaryParts}
        </span>
        {issues && (
          <span className="min-w-0 max-w-[55%] shrink-0 truncate font-medium text-[var(--surface-text-strong)]"
            title={language === "zh" ? `历次尝试累计，含重试前的记录 · ${issues}` : `All attempts, including earlier retries · ${issues}`}>
            <span className="text-[var(--surface-text-muted)]">{language === "zh" ? "累计 " : "All attempts · "}</span>
            <span data-testid="turn-activity-issues">{issues}</span>
          </span>
        )}
      </button>
      <div id={detailsId} hidden={!expanded}>
        {expanded && (
          <div
            data-testid={isLive ? "live-turn-process-details" : "turn-process-archive-details"}
            className="ml-3 mt-1 min-w-0 space-y-1 border-l border-[var(--surface-border-soft)] pl-3"
          >
            {model.steps.filter((step) => step.kind === "thinking").map((step) => (
              <div key={step.id} data-testid="turn-archive-thought-step">
                {buildBlockRenderItems(step.items, false, false, language).map((item: any, index: number) => (
                  <React.Fragment key={`activity-thought-${item.block?.id ?? item.blocks?.[0]?.id ?? index}-${index}`}>
                    {renderItem(item)}
                  </React.Fragment>
                ))}
              </div>
            ))}
            {relevantSteps.length > 0 && (
              <div data-testid={isLive ? undefined : "turn-archive-timeline"} className="space-y-1">
                {relevantSteps.map((step) => (
                  <TurnArchiveStepCard
                    key={step.id}
                    step={step}
                    language={language}
                    renderArchivedItem={renderItem}
                    variant={variant}
                  />
                ))}
              </div>
            )}
            {isLive && (
              <button
                type="button"
                data-testid="live-turn-process-collapse-bottom"
                aria-controls={detailsId}
                onClick={() => {
                  setExpanded(false);
                  triggerRef.current?.focus();
                }}
                className="flex items-center gap-1.5 rounded-md px-2 py-1.5 text-[11px] text-[var(--surface-text-muted)] hover:bg-[var(--surface-2)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
              >
                <IconChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
                {language === "zh" ? "收起活动" : "Collapse activity"}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function canvasReplyDocument(content: string, language: "zh" | "en") {
  // Use only the same public text segments as the transcript, never reasoning, plans or receipts.
  if (!/present_canvas|mermaid|\|/i.test(content)) return null;
  const visible = stripLeakedReasoning(sanitizeAssistantDisplayContent(content));
  const segments = parseMessageContent(visible);
  if (segments.some(segment => segment.type === "plan")) return null;
  const markdown = segments.filter(segment => segment.type === "text")
    .map(segment => sanitizeVisibleAssistantText(segment.content)).filter(Boolean).join("\n\n");
  const document = parseCanvasDocument(markdown, language);
  return document.blocks.length || document.tables?.length ? document : null;
}

function AgentContentBlock({
  block,
  language,
  chatFontSize,
  onSaveToCanvas,
  canvasSource,
  onOpenCanvasAnswer,
  dockedCanvas,
  canvasDocument,
  canvasPage,
  onCanvasPage,
  activeCanvasBlockId,
}: {
  block: any;
  language: "zh" | "en";
  chatFontSize: number;
  onSaveToCanvas?: (markdown: string) => void;
  canvasSource?: import("../lib/canvasBoard").CanvasReplySource;
  onOpenCanvasAnswer?: (target: import("../lib/canvasAnswer").CanvasAnswerTarget) => void;
  dockedCanvas?: boolean;
  canvasDocument?: ReturnType<typeof canvasReplyDocument>;
  canvasPage?: string;
  onCanvasPage?: (blockId: string) => void;
  activeCanvasBlockId?: string;
}) {
  const showReasoningDebug = useAppStore((s) => s.config.reasoningDisplay !== "hidden");
  const lastFailedAttempt = block.failedAttempts && block.failedAttempts.length > 0
    ? block.failedAttempts[block.failedAttempts.length - 1]
    : null;
  const isEscalating = !!block.isEscalating;
  const isDisplayingEscalationSnapshot = isEscalating && !String(block.content || "").trim() && lastFailedAttempt;

  const rawContent = String(isDisplayingEscalationSnapshot ? lastFailedAttempt.content : (block.content || ""));
  const eligible = Boolean(canvasSource && onOpenCanvasAnswer && !isDisplayingEscalationSnapshot);
  const visual = useMemo(() => {
    if (!eligible) return null;
    return canvasDocument === undefined ? canvasReplyDocument(rawContent, language) : canvasDocument;
  }, [eligible, canvasDocument, rawContent, language]);
  const { sessionKey, turnId, messageId } = canvasSource ?? {};
  const openTable = useCallback((answer: import("../lib/canvasAnswer").CanvasAnswerTable) => {
    if (sessionKey && messageId) onOpenCanvasAnswer?.({ source: { sessionKey, turnId, messageId }, answer });
  }, [sessionKey, turnId, messageId, onOpenCanvasAnswer]);
  const displaySourceContent = useMemo(() => visual?.markdown ??
    stripLeakedReasoning(sanitizeAssistantDisplayContent(rawContent)), [rawContent, visual]);
  const previewLimit = block.streaming ? STREAMING_AGENT_CONTENT_PREVIEW_CHARS : AGENT_CONTENT_PREVIEW_CHARS;
  const isLongContent = displaySourceContent.length > previewLimit;
  const [showFullLongContent, setShowFullLongContent] = useState(false);
  const [isArchivedExpanded, setIsArchivedExpanded] = useState(false);
  const displayContent = getDisplayAgentContent(displaySourceContent, isLongContent && showFullLongContent && !block.streaming, previewLimit);
  const streamingText = block.streaming ? streamingAnswerText(sanitizeVisibleAssistantText(displayContent.content)) : "";
  const segments = useMemo(
    () => block.streaming ? [] : parseMessageContent(displayContent.content),
    [block.streaming, displayContent.content],
  );
  const hasVisibleContent =
    isDisplayingEscalationSnapshot || !!visual ||
    (block.streaming && streamingText.length > 0) ||
    segments.some((seg) => (seg.type === "text" ? sanitizeVisibleAssistantText(seg.content).length > 0 : true)) ||
    isLongContent;
  const archivedPreviewText = useMemo(() => segments
      .filter((seg) => seg.type === "text")
      .map((seg) => sanitizeVisibleAssistantText(seg.content))
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim(),
    [segments],
  );
  const isArchivedAfterChoice = block.archivedAfterChoice && !block.streaming;
  const isAssistantUpdate = block.visibility === "assistant_update";
  const blockTestId =
    block.visibility === "assistant_final"
      ? "assistant-final"
      : isAssistantUpdate
        ? "assistant-update"
        : undefined;

  if (!hasVisibleContent) return null;

  const previewCharCount = Math.min(displaySourceContent.length, previewLimit).toLocaleString();
  const totalCharCount = displaySourceContent.length.toLocaleString();
  const isArchivedProposal = !!block.archivedProposal;
  const archivedTitle = isArchivedProposal
    ? language === "zh" ? "已批准方案" : "Approved Proposal"
    : language === "zh" ? "已保留上一步反馈" : "Previous reply kept";
  const archivedAction = language === "zh" ? "展开回看" : "Expand";
  const archivedCollapse = isArchivedProposal
    ? language === "zh" ? "收起方案" : "Collapse Proposal"
    : language === "zh" ? "收起反馈" : "Collapse";
  const selectedOptionText = String(block.selectedOption || "").trim();
  const archivedPreview = archivedPreviewText.length > 150
    ? `${archivedPreviewText.slice(0, 150).trim()}...`
    : archivedPreviewText;

  if (isArchivedAfterChoice && !isArchivedExpanded) {
    return (
      <div className="mt-4 flex w-full min-w-0 items-start justify-start gap-3">
        <div className="mt-1 flex-shrink-0">
          <IconLogoM className="theme-text h-6 w-6 drop-shadow-[0_0_8px_var(--accent-subtle)]" />
        </div>
        <button
          type="button"
          data-testid="archived-choice-feedback"
          onClick={() => setIsArchivedExpanded(true)}
          className="my-2 flex min-w-0 flex-1 items-center gap-3 rounded-2xl border border-[#1f1f23] bg-[#07070a] px-4 py-3 text-left transition-colors hover:border-[#34343b] hover:bg-[#09090b]"
        >
          <IconChevronRight className="h-4 w-4 shrink-0 text-[#71717a]" />
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-2">
              <span className="text-[12px] font-medium text-[#d4d4d8]">{archivedTitle}</span>
              {selectedOptionText && (
                <span className="max-w-full truncate rounded-full border border-[rgba(52,211,153,0.22)] bg-[rgba(52,211,153,0.08)] px-2 py-0.5 text-[10px] text-[#86efac] sm:max-w-[70%]">
                  {language === "zh" ? `已选择：${selectedOptionText}` : `Selected: ${selectedOptionText}`}
                </span>
              )}
            </span>
            {archivedPreview && (
              <span className="mt-1 block truncate text-[12px] leading-5 text-[#71717a]">{archivedPreview}</span>
            )}
          </span>
          <span data-testid="archived-choice-feedback-toggle" className="shrink-0 rounded-full border border-[#27272a] px-3 py-1 text-[11px] text-[#a1a1aa]">
            {archivedAction}
          </span>
        </button>
      </div>
    );
  }

  const innerBody = (
    <>
      {isArchivedAfterChoice && (
        <div data-testid="archived-choice-feedback-expanded" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#27272a] bg-[#050507] px-3 py-2">
          <div className="min-w-0 flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-medium text-[#d4d4d8]">{archivedTitle}</span>
            {selectedOptionText && (
              <span className="max-w-full truncate rounded-full border border-[rgba(52,211,153,0.22)] bg-[rgba(52,211,153,0.08)] px-2 py-0.5 text-[10px] text-[#86efac]">
                {language === "zh" ? `已选择：${selectedOptionText}` : `Selected: ${selectedOptionText}`}
              </span>
            )}
          </div>
          <button
            type="button"
            data-testid="archived-choice-feedback-toggle"
            onClick={() => setIsArchivedExpanded(false)}
            className="rounded-full border border-[#34343b] bg-[#09090b] px-3 py-1 text-[11px] text-[#d4d4d8] transition-colors hover:border-[var(--accent)] hover:text-white"
          >
            {archivedCollapse}
          </button>
        </div>
      )}
      {isEscalating && (
        <div className="mb-3 flex items-center gap-2 rounded-lg border border-[#eab308]/20 bg-[#eab308]/5 px-3 py-2 text-[11.5px] text-[#f59e0b]">
          <svg className="animate-spin h-3.5 w-3.5 text-current shrink-0" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
          </svg>
          <span>
            {block.escalationReason === "escalation"
              ? (language === "zh" ? `已达单次生成上限，正在进行第 ${(block.failedAttempts?.length || 0) + 1} 次扩容重新生成...` : `Output limit reached, escalating and regenerating (Attempt ${(block.failedAttempts?.length || 0) + 1})...`)
              : block.escalationReason === "language_mismatch"
              ? (language === "zh" ? "🔄 检测到输出语言不符，正在自动重试..." : "🔄 Output language mismatch detected, retrying...")
              : block.escalationReason === "missing_tool"
              ? (language === "zh" ? "🔄 模型未返回工具指令，正在重新引导重试..." : "🔄 No tool instructions returned, retrying...")
              : (language === "zh" ? "🔄 正在自动重试并修正输出..." : "🔄 Retrying and correcting output...")
            }
          </span>
        </div>
      )}
      <div className={isDisplayingEscalationSnapshot ? "opacity-45 select-none pointer-events-none" : ""}>
        {block.streaming ? (
          <div className="whitespace-pre-wrap break-words leading-relaxed text-[#e4e4e7]">
            {streamingText}
          </div>
        ) : (
          segments.map((seg, segIdx) => {
            if (seg.type === "thought") {
              return null;
            }
            if (seg.type === "plan") {
              return <JobListCard key={`${block.id}-plan-${segIdx}`} jobs={seg.jobs} />;
            }
            const cleanText = sanitizeVisibleAssistantText(seg.content);
            if (!cleanText) return null;
            return (
              <MarkdownRenderer
                key={`${block.id}-text-${segIdx}`}
                content={cleanText}
                baseFontSize={chatFontSize}
                sourceId={`agent-${block.id}-${segIdx}`}
                presentation={block.visibility === "assistant_update" ? "assistant_update" : "document"}
                linkWorkspaceFiles
                canvasTables={visual?.tables}
                onOpenTable={visual?.tables ? openTable : undefined}
              />
            );
          })
        )}
      </div>
      {isLongContent && !isDisplayingEscalationSnapshot && (
        <div className="mt-4 rounded-md border border-[#27272a] bg-[#050507] px-3 py-2 text-[12px] leading-5 text-[#a1a1aa]">
          <div>
            {language === "zh"
              ? showFullLongContent && !block.streaming
                ? `已展开完整长内容，约 ${totalCharCount} 个字符。`
                : `这条回复很长，聊天区先显示前 ${previewCharCount} 个字符；完整内容已保留，可在输出结束后展开查看，整轮也可以从标题处折叠收起。`
              : showFullLongContent && !block.streaming
              ? `Showing the full long reply, about ${totalCharCount} characters.`
              : `This reply is long, so the chat view is showing the first ${previewCharCount} characters. The full content is kept and can be expanded after streaming finishes; the whole turn can also be collapsed from its header.`}
          </div>
          <button
            type="button"
            onClick={() => setShowFullLongContent((value) => !value)}
            disabled={block.streaming}
            className="mt-2 rounded-full border border-[#34343b] bg-[#09090b] px-3 py-1 text-[11px] text-[#d4d4d8] transition-colors hover:border-[var(--accent)] hover:text-white disabled:cursor-not-allowed disabled:opacity-55"
          >
            {language === "zh"
              ? block.streaming
                ? "输出结束后可展开"
                : showFullLongContent
                ? "收起为预览"
                : "展开完整内容"
              : block.streaming
              ? "Available after streaming"
              : showFullLongContent
              ? "Collapse to preview"
              : "Expand full content"}
          </button>
        </div>
      )}
      {block.streaming && <StreamingCursor />}
      {showReasoningDebug && block.failedAttempts && block.failedAttempts.length > 0 && (
        <div className="mt-4 space-y-2 border-t border-[#1f1f23] pt-3">
          <div className="text-[10px] font-mono text-[#71717a] uppercase tracking-wider">
            {language === "zh" ? "历史尝试记录" : "Failed Attempts History"} ({block.failedAttempts.length})
          </div>
          {block.failedAttempts.map((attempt: any, attIdx: number) => {
            const attemptTitle = attempt.reason === "escalation"
              ? (language === "zh" ? `尝试 ${attIdx + 1} (长度超限扩容)` : `Attempt ${attIdx + 1} (Escalated)`)
              : attempt.reason === "language_mismatch"
              ? (language === "zh" ? `尝试 ${attIdx + 1} (语言不符纠错)` : `Attempt ${attIdx + 1} (Language Mismatch)`)
              : attempt.reason === "missing_tool"
              ? (language === "zh" ? `尝试 ${attIdx + 1} (缺失工具纠错)` : `Attempt ${attIdx + 1} (Missing Tool)`)
              : (language === "zh" ? `尝试 ${attIdx + 1} (${attempt.reason})` : `Attempt ${attIdx + 1} (${attempt.reason})`);

            return (
              <details key={attIdx} className="group rounded-xl border border-[#27272a]/50 bg-[#07070a] px-3 py-2">
                <summary className="flex cursor-pointer items-center justify-between font-mono text-[10.5px] text-[#a1a1aa] hover:text-[#e4e4e7]">
                  <span>{attemptTitle}</span>
                  <span className="text-[10px] text-[#71717a] group-open:hidden">{language === "zh" ? "展开" : "Expand"}</span>
                  <span className="text-[10px] text-[#71717a] hidden group-open:inline">{language === "zh" ? "收起" : "Collapse"}</span>
                </summary>
                <div className="mt-2 text-xs text-[#71717a] leading-relaxed max-h-[300px] overflow-y-auto pr-1 space-y-2">
                  {attempt.reasoning && (
                    <div className="rounded border border-[#1f1f23] bg-[#050507] p-2">
                      <div className="mb-1 font-semibold text-[9.5px] text-amber-500/80 uppercase">{language === "zh" ? "思考过程：" : "Thinking Process:"}</div>
                      <pre className="whitespace-pre-wrap break-all text-[10.5px] font-mono text-[#a1a1aa] leading-normal">{attempt.reasoning}</pre>
                    </div>
                  )}
                  {attempt.content && (
                    <div className="rounded border border-[#1f1f23] bg-[#050507] p-2">
                      <div className="mb-1 font-semibold text-[9.5px] text-blue-400/80 uppercase">{language === "zh" ? "输出文本：" : "Output Content:"}</div>
                      <pre className="whitespace-pre-wrap break-all text-[11px] font-mono text-[#e4e4e7] leading-normal">{attempt.content}</pre>
                    </div>
                  )}
                </div>
              </details>
            );
          })}
        </div>
      )}
    </>
  );

  return (
    <div
      data-testid={blockTestId}
      data-message-id={String(block.id)}
      data-turn-id={block.turnId || undefined}
      className={`${isAssistantUpdate ? "mt-3" : "mt-4"} flex w-full min-w-0 items-start justify-start gap-3`}
    >
      <div className="mt-1 flex w-6 flex-shrink-0 items-center justify-center">
        <IconLogoM
          className={
            isAssistantUpdate
              ? "theme-text h-5 w-5 opacity-85"
              : "theme-text h-6 w-6 drop-shadow-[0_0_8px_var(--accent-subtle)]"
          }
        />
      </div>
      <div
        className={`chat-agent-content min-w-0 flex-1 px-2 ${
          isAssistantUpdate
            ? "my-0.5 py-0.5 text-[var(--surface-text-muted)]"
            : "my-1 py-1 text-[#e4e4e7]"
        }`}
        style={{ fontSize: `${chatFontSize}px` }}
      >
        {innerBody}
        {!!visual?.blocks.length && !dockedCanvas && <CanvasAnswerCapsule
          blocks={visual.blocks} source={canvasSource} language={language} onOpen={onOpenCanvasAnswer}
          currentId={canvasPage} onPage={onCanvasPage} activeId={activeCanvasBlockId}
        />}
        {onSaveToCanvas && !activeCanvasBlockId && displaySourceContent.trim() && <button
          type="button"
          className="canvas-add-reply"
          onClick={() => {
            const markdown = parseMessageContent(displaySourceContent)
              .filter(segment => segment.type === "text")
              .map(segment => sanitizeVisibleAssistantText(segment.content))
              .filter(Boolean)
              .join("\n\n")
              .trim();
            if (markdown) onSaveToCanvas(markdown);
          }}
        >
          {visual ? (language === "en" ? "Save reply text" : "保存回复正文")
            : (language === "en" ? "Add to canvas" : "加入画布")}
        </button>}
      </div>
    </div>
  );
}

function resolveTurnConclusionCopyText(turn: any, finalVisibleAgentBlock: any): string {
  const rawContent = typeof finalVisibleAgentBlock?.content === "string"
    ? finalVisibleAgentBlock.content
    : "";
  if (rawContent.trim()) {
    const visual = parseCanvasDocument(rawContent);
    const source = visual?.text?.trim() ? visual.text : rawContent;
    const cleaned = parseMessageContent(source)
      .filter((segment) => segment.type === "text")
      .map((segment) => sanitizeVisibleAssistantText(segment.content))
      .filter(Boolean)
      .join("\n\n")
      .trim();
    if (cleaned) return cleaned;
    const fallbackVisible = sanitizeVisibleAssistantText(rawContent).trim();
    if (fallbackVisible) return fallbackVisible;
  }
  const durableAnswer = String(turn?.durableContext?.finalAssistantAnswer || "").trim();
  if (durableAnswer) return durableAnswer;
  return String(turn?.summary || "").trim();
}

function legacyExecCopyText(text: string): boolean {
  if (typeof document === "undefined") return false;
  const previousFocus = document.activeElement as HTMLElement | null;
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
  document.body.append(field);
  field.select();
  try {
    return document.execCommand("copy");
  } finally {
    field.remove();
    previousFocus?.focus?.({ preventScroll: true });
  }
}

const TurnCopyConclusionButton = memo(function TurnCopyConclusionButton({
  turnId,
  turnNumber,
  text,
  language,
}: {
  turnId: string;
  turnNumber: number;
  text: string;
  language: "zh" | "en";
}) {
  const [feedback, setFeedback] = useState<"copied" | "failed" | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const timerRef = useRef<number | null>(null);
  const lastAnnouncedRef = useRef("");

  useEffect(() => () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const report = useCallback((ok: boolean) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const baseMessage = ok
      ? (language === "en" ? "Copied" : "已复制")
      : (language === "en" ? "Copy failed" : "复制失败");
    // Append a no-break space when repeating the same announcement so VoiceOver re-announces it.
    const nextMessage = baseMessage === lastAnnouncedRef.current ? `${baseMessage}\u00A0` : baseMessage;
    lastAnnouncedRef.current = nextMessage;
    setFeedback(ok ? "copied" : "failed");
    setStatusMessage("");
    window.requestAnimationFrame(() => setStatusMessage(nextMessage));
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setFeedback(null);
      setStatusMessage("");
    }, 1800);
  }, [language]);

  const handleCopy = useCallback(async () => {
    if (!text) return;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        report(true);
        return;
      }
      report(legacyExecCopyText(text));
    } catch {
      report(legacyExecCopyText(text));
    }
  }, [report, text]);

  const idleLabel = language === "en" ? `Copy conclusion for turn ${turnNumber}` : `复制第 ${turnNumber} 轮结论`;
  const tooltip = feedback === "copied"
    ? (language === "en" ? "Copied" : "已复制")
    : feedback === "failed"
      ? (language === "en" ? "Copy failed" : "复制失败")
      : (language === "en" ? "Copy conclusion" : "复制结论");
  const Icon = feedback === "copied" ? IconCheck : feedback === "failed" ? IconInfo : IconCopy;

  return (
    <span className="inline-flex items-center">
      <button
        type="button"
        data-testid={`turn-copy-${turnId}`}
        data-copied={feedback === "copied" ? "" : undefined}
        data-failed={feedback === "failed" ? "" : undefined}
        title={tooltip}
        aria-label={feedback ? tooltip : idleLabel}
        onClick={() => void handleCopy()}
        className="turn-action-icon-button inline-flex min-h-6 min-w-6 items-center justify-center rounded-md p-1"
      >
        <Icon aria-hidden="true" className="h-3.5 w-3.5" />
      </button>
      <span role="status" className="sr-only">{statusMessage}</span>
    </span>
  );
});

const TurnTimer = memo(function TurnTimer({
  turnId,
  status,
  isStreaming,
  currentTurnId,
  activeSessionKey,
  savedElapsedTime,
  isLightThemeMode,
}: {
  turnId: string;
  status: string;
  isStreaming: boolean;
  currentTurnId: string | null;
  activeSessionKey?: string | null;
  savedElapsedTime?: number;
  isLightThemeMode: boolean;
}) {
  const storeElapsedTime = useAppStore((s) => {
    const sessionElapsed = activeSessionKey
      ? s.runtimeBySessionKey?.[activeSessionKey]?.elapsedTime
      : undefined;
    return Math.max(
      0,
      Number(sessionElapsed ?? s.elapsedTime ?? 0) || 0,
    );
  });
  const turnRuntimeEvents = useAppStore((s) => {
    return activeSessionKey
      ? s.runtimeBySessionKey?.[activeSessionKey]?.runtimeEvents
      : s.runtimeEvents;
  });
  const runTimeWindow = useMemo(
    () => resolveTurnRunTimeWindow({
      events: Array.isArray(turnRuntimeEvents) ? turnRuntimeEvents : [],
      turnId,
    }),
    [turnRuntimeEvents, turnId],
  );
  const isActive = turnId === currentTurnId && (isStreaming || status === "executing" || status === "planning");
  const [currentTime, setCurrentTime] = useState(Date.now());
  useEffect(() => {
    if (!isActive || !runTimeWindow.startedAt) return;
    const update = () => setCurrentTime(Date.now());
    update();
    const timerId = window.setInterval(update, 250);
    return () => window.clearInterval(timerId);
  }, [isActive, runTimeWindow.startedAt]);
  const timeToShow = deriveTurnElapsedSeconds({
    window: runTimeWindow,
    nowMs: currentTime,
    isActive,
    savedElapsedSeconds: savedElapsedTime,
    sessionElapsedSeconds: storeElapsedTime,
  });

  const minutes = Math.floor(timeToShow / 60);
  const seconds = timeToShow % 60;
  const timeString = minutes > 0 ? `${minutes}m${seconds}s` : `${seconds}s`;

  return (
    <span data-testid="turn-elapsed-time" className={`rounded-full border px-2 py-0.5 text-[10px] flex items-center gap-1.5 ${
      isActive
        ? "border-[rgba(251,191,36,0.25)] bg-[rgba(251,191,36,0.12)] text-[#fbbf24]"
        : isLightThemeMode
        ? "border-[#d4d4d8] bg-[#f4f4f5] text-[#71717a]"
        : "border-[#27272a] bg-[#09090b] text-[#a1a1aa]"
    }`}>
      {isActive && <span className="h-1.5 w-1.5 rounded-full bg-[#fbbf24] animate-pulse" />}
      {timeString}
    </span>
  );
});

export default function ChatArea({
  taskFlow,
  t,
  config,
  setSettingsTab,
  setIsSettingsOpen,
  activeDiffTask,
  endOfFlowRef,
  isStreaming,
  activeSessionKey,
  onStopGeneration,
  onLoadOlderSessionHistory,
  allowToolAction,
  rejectToolAction,
  autoApproveTools,
  onToggleAutoApprove,
  preferSubagents,
  onTogglePreferSubagents,
  contextMentions,
  setContextMentions,
  attachedFiles,
  setAttachedFiles,
  onAttachFile,
  currentWorkspace,
  handleAcceptInline,
  handleRejectInline,
  onSendMessage,
  onQuickReply,
  onOpenSkills,
  canvasMode = false,
  canvasDraft,
  onSaveCanvasReply,
  onOpenCanvasAnswer,
  onChatNeedsAttention,
  canvasReturn,
  activeCanvasAnswer,
  forkedFrom = null as import("../lib/sessionTypes").SessionForkLineage | null,
  forkSourceExists = false,
  onNavigateToForkSource = undefined as (() => void) | undefined,
  onForkFromTurn = undefined as ((turnId: string) => void) | undefined,
  isForkingSession = false,
}) {
  const language = config.language === "en" ? "en" : "zh";
  const effectiveThemeMode = useEffectiveThemeMode();
  const isLightThemeMode = effectiveThemeMode === "light";
  const isBlackThemeMode = effectiveThemeMode === "black";
  const resolvedChatFontSize = Math.min(20, Math.max(10, Number(config.chatFontSize) || 13));
  const chatWidth = normalizeChatWidth(config.chatWidth);
  const resolvedTurnProcessFontSize = resolveTurnProcessFontSize(resolvedChatFontSize);
  const copy = useMemo(() => ({
    planLabel: language === "zh" ? "计划" : "Plan",
    stopLabel: language === "zh" ? "停止" : "Stop",
    processingLabel: language === "zh" ? "处理中..." : "Processing...",
    turnDetails: language === "zh" ? "回合详情" : "Turn Details",
    openPlan: language === "zh" ? "打开计划" : "Open Plan",
    summary: language === "zh" ? "总结" : "Summary",
    collapsedSummary: language === "zh" ? "本轮过程已折叠，结论会优先保留在这里。" : "This turn is collapsed. The conclusion is kept here first.",
    expandHistory: (count: number) => language === "zh" ? `展开 ${count} 条过程记录` : `Expand ${count} process item(s)`,
    turnStatusLabels: language === "zh"
      ? { planning: "规划中", awaiting_approval: "待批准", awaiting_input: "待选择", executing: "执行中", completed_with_changes: "已完成并写入", stopped_no_action: "已停止，未执行", stopped_no_output: "未生成可见回复", paused: "已暂停", success: "已完成", partial: "部分完成", blocked: "已受阻", canceled: "已取消", done: "完成", error: "错误" }
      : TURN_STATUS_LABELS,
    describePlan: (prompt: string, maxLength = 40) =>
      summarizePlanIntent(prompt, maxLength, language),
    planGenerating: (prompt: string) =>
      language === "zh"
        ? `正在根据你的需求整理计划：${summarizePlanIntent(prompt, 28)}`
        : `Building the plan for: ${prompt.replace(/\s+/g, " ").trim().slice(0, 28)}`,
    planReady: language === "zh" ? "计划已进入当前回合，可点击查看。" : "The plan is attached to this turn and ready to open.",
    generating: language === "zh" ? "生成中" : "Generating",
    jumpToLatest: language === "zh" ? "返回对话底部" : "Jump to latest message",
    modelUnselected: language === "zh" ? "未选择模型" : "No model selected",
    cloudLabel: language === "zh" ? "云端" : "Cloud",
    taskTracking: language === "zh" ? "任务跟踪" : "Task Tracking",
    noTasks: language === "zh" ? "暂无任务跟踪" : "No tasks to track",
    autoValidation: language === "zh" ? "自动验证" : "Auto validation",
    userValidation: language === "zh" ? "待用户验证" : "User validation",
  }), [language]);
  const activeCloudServer = useMemo(() => {
    const servers = Array.isArray(config.cloudServers) ? config.cloudServers : [];
    return servers.find((server: any) => server.id === config.activeCloudServerId) || servers[0] || null;
  }, [config.activeCloudServerId, config.cloudServers]);
  const activeCloudServerName = typeof activeCloudServer?.name === "string" ? activeCloudServer.name.trim() : "";
  const activeCloudModel = (
    typeof activeCloudServer?.model === "string" && activeCloudServer.model.trim()
      ? activeCloudServer.model
      : config.cloud.model
  ) || "";
  const {
    showDiff,
    showPlanPanel,
    showTerminal,
    showFilePanel,
    rightPanelTab,
    runtimeEvents,
    runtimeV2Checkpoints,
    harnessRunMarker,
    activeActionRequest,
    openRightPanelTab,
    openSubagentsPanel,
    openFileTreePanel,
    openDiffForTask,
    closeRightPanel,
    closeFilePanel,
    setShowDiff,
    setShowTerminal,
    conversationTurns,
    currentTurnId,
    toggleConversationTurnCollapsed,
    planArtifacts,
    planTasks,
    planExecutionEvidenceLedger,
    isPlanApproved,
    planStage,
    clearedPlanTurnId,
    planExecutionProgressSnapshot,
    approvePlan,
    approvePendingReviewOnce,
    approvePendingReviewForSession,
    rejectPlan,
    agentStatus,
    pendingReviewTaskId,
    pendingToolCall,
    pendingRunDecision,
    resolvePendingRunDecision,
    dismissPendingRunDecision,
  } = {
    showDiff: useAppStore((s) => s.showDiff),
    showPlanPanel: useAppStore((s) => s.showPlanPanel),
    showTerminal: useAppStore((s) => s.showTerminal),
    showFilePanel: useAppStore((s) => s.showFilePanel),
    rightPanelTab: useAppStore((s) => s.rightPanelTab),
    runtimeEvents: useAppStore((s) => s.runtimeEvents),
    runtimeV2Checkpoints: useAppStore((s) => s.runtimeV2Checkpoints),
    harnessRunMarker: useAppStore((s) => s.harnessRunMarker),
    activeActionRequest: useAppStore((s) => s.activeActionRequest),
    openRightPanelTab: useAppStore((s) => s.openRightPanelTab),
    openSubagentsPanel: useAppStore((s) => s.openSubagentsPanel),
    openFileTreePanel: useAppStore((s) => s.openFileTreePanel),
    openDiffForTask: useAppStore((s) => s.openDiffForTask),
    closeRightPanel: useAppStore((s) => s.closeRightPanel),
    closeFilePanel: useAppStore((s) => s.closeFilePanel),
    setShowDiff: useAppStore((s) => s.setShowDiff),
    setShowTerminal: useAppStore((s) => s.setShowTerminal),
    conversationTurns: useAppStore((s) => s.conversationTurns),
    currentTurnId: useAppStore((s) => s.currentTurnId),
    toggleConversationTurnCollapsed: useAppStore((s) => s.toggleConversationTurnCollapsed),
    planArtifacts: useAppStore((s) => s.planArtifacts),
    planTasks: useAppStore((s) => s.planTasks),
    planExecutionEvidenceLedger: useAppStore((s) => s.planExecutionEvidenceLedger),
    isPlanApproved: useAppStore((s) => s.isPlanApproved),
    planStage: useAppStore((s) => s.planStage),
    clearedPlanTurnId: useAppStore((s) => s.clearedPlanTurnId),
    planExecutionProgressSnapshot: useAppStore((s) => s.planExecutionProgressSnapshot),
    approvePlan: useAppStore((s) => s.approvePlan),
    approvePendingReviewOnce: useAppStore((s) => s.approvePendingReviewOnce),
    approvePendingReviewForSession: useAppStore((s) => s.approvePendingReviewForSession),
    rejectPlan: useAppStore((s) => s.rejectPlan),
    agentStatus: useAppStore((s) => s.agentStatus),
    pendingReviewTaskId: useAppStore((s) => s.pendingReviewTaskId),
    pendingToolCall: useAppStore((s) => s.pendingToolCall),
    pendingRunDecision: useAppStore((s) => s.pendingRunDecision),
    resolvePendingRunDecision: useAppStore((s) => s.resolvePendingRunDecision),
    dismissPendingRunDecision: useAppStore((s) => s.dismissPendingRunDecision)
  };
  const subagentRuns = useMemo(() => projectSubagentRuns(runtimeEvents), [runtimeEvents]);
  useUnityEditorReconnect();
  const turnRuntimeCheckpoints = useAppStore((s) => s.turnRuntimeCheckpoints);
  const workspaceTurnQueue = useAppStore((s) => s.workspaceTurnQueue);
  const nonForkableTurnIds = useMemo(
    () =>
      collectNonForkableTurnIds({
        isGenerating: isStreaming,
        agentStatus,
        currentTurnId,
        activeActionRequest,
        workspaceTurnQueue,
      }),
    [activeActionRequest, agentStatus, currentTurnId, isStreaming, workspaceTurnQueue],
  );
  const planFileAvailability = useAppStore((s) => s.planFileAvailability);
  const requestPlanRevision = useAppStore((s) => s.requestPlanRevision);
  const rejectPlanAndDeleteFiles = useAppStore((s) => s.rejectPlanAndDeleteFiles);
  const queuedTurnIds = useMemo(() => new Set(workspaceTurnQueue && workspaceTurnQueue.sessionKey === activeSessionKey
    ? workspaceTurnQueue.entries.filter(entry => entry.status === "queued" || entry.status === "persisting").map(entry => entry.receipt.turnId)
    : []), [activeSessionKey, workspaceTurnQueue]);
  const activeSessionEpoch = useAppStore((s) => {
    const workspaceKey = resolveSessionWorkspaceKey(currentWorkspace);
    const session = (s.sessionsByWorkspace[workspaceKey] || []).find(
      (candidate) => candidate.id === s.currentSessionId,
    );
    const persistedEpoch = String(session?.planLifecycleEpoch || "").trim();
    if (persistedEpoch) return persistedEpoch;
    return s.planLifecycle?.sessionKey === activeSessionKey
      ? String(s.planLifecycle.sessionEpoch || "").trim() || null
      : null;
  });
  const subagentDisposition = useSubagentDisposition(
    runtimeV2Checkpoints, currentTurnId || conversationTurns[conversationTurns.length - 1]?.id,
    activeSessionKey, activeSessionEpoch,
  );
  const visualContextProgressByTurnId = useMemo(() => {
    const latestByTurnId = new Map<string, { timestampMs: number; progress: any }>();
    const terminalAtByTurnId = new Map<string, number>();
    for (const event of Array.isArray(runtimeEvents) ? runtimeEvents : []) {
      const turnId = String(event.turnId || "").trim();
      if (!turnId) continue;
      const timestampMs = Number(event.timestampMs) || 0;
      if (
        event?.type === "turn.completed" ||
        event?.type === "run.completed"
      ) {
        terminalAtByTurnId.set(turnId, Math.max(terminalAtByTurnId.get(turnId) || 0, timestampMs));
        continue;
      }
      if (event?.type !== "progress.updated" || event?.progress?.tool !== "visual_context") continue;
      if (!event.progress?.visualContext) continue;
      const previous = latestByTurnId.get(turnId);
      if (!previous || timestampMs >= previous.timestampMs) {
        latestByTurnId.set(turnId, { timestampMs, progress: event.progress });
      }
    }
    return new Map(
      [...latestByTurnId.entries()].map(([turnId, value]) => [
        turnId,
        {
          ...value.progress,
          visualRunTerminal: (terminalAtByTurnId.get(turnId) || 0) >= value.timestampMs,
        },
      ]),
    );
  }, [runtimeEvents]);
  const isGlobalChat = !currentWorkspace;
  const emptyStatePrompts = language === "zh"
    ? [
        "总结这个文件夹里的内容",
        "分析这些表格并生成报告",
        "提炼这批资料的关键结论",
        "先给我一个计划再执行",
      ]
    : [
        "Summarize the contents of this folder",
        "Analyze these tables and generate a report",
        "Extract the key conclusions from these materials",
        "Give me a plan first before execution",
      ];

  const chatAreaRef = useRef<HTMLDivElement>(null);
  const restoreComposerDraft = useRef<((text: string) => void) | null>(null);
  const chatContainerRef = useRef<HTMLDivElement>(null);
  const chatHistoryRef = useRef<HTMLDivElement>(null);
  const liveOutputRef = useRef<HTMLDivElement>(null);
  const composerShellRef = useRef<HTMLDivElement>(null);
  const mainCapsuleRef = useRef<HTMLDivElement>(null);
  const intentDecisionCapsuleRef = useRef<HTMLDivElement>(null);
  const chatViewportSizeRef = useRef<{ width: number; height: number } | null>(null);
  const turnRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const lastScrollTopRef = useRef(0);
  const pauseAutoScrollUntilRef = useRef(0);
  const olderHistoryLoadRef = useRef<{ preservePosition: boolean } | null>(null);
  const previousSessionKeyRef = useRef(activeSessionKey ?? null);
  const previousFirstTurnIdRef = useRef<string | null>(null);
  const [isAutoScroll, setIsAutoScroll] = useState(true);
  const [activeVisibleTurnId, setActiveVisibleTurnId] = useState<string | null>(null);
  const [olderHistoryLoading, setOlderHistoryLoading] = useState(false);
  // region: 输入区上方执行胶囊状态
  const [previewImageItem, setPreviewImageItem] = useState<UserContextItem | null>(null);
  const [approvalDialogRequest, setApprovalDialogRequest] = useState<PlanReviewActionRequest | null>(null);
  const [capsuleFolded, setIsCapsuleCollapsed] = useState(false);
  const [capsulePopover, setCapsulePopover] = useState<"progress" | "tasks" | null>(null);
  const showProgressPopover = capsulePopover === "progress";
  const showTasksPopover = capsulePopover === "tasks";
  const popoverRef = useRef<HTMLDivElement>(null);
  const mButtonRef = useRef<HTMLButtonElement>(null);
  const runStatusCloseButtonRef = useRef<HTMLButtonElement>(null);
  const wasProgressPopoverOpenRef = useRef(false);
  const tasksPopoverRef = useRef<HTMLDivElement>(null);
  const tasksButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!capsulePopover) return;
    const handleDocumentClick = (event: MouseEvent) => {
      const popoverElement = capsulePopover === "progress"
        ? popoverRef.current
        : tasksPopoverRef.current;
      const triggerElement = capsulePopover === "progress"
        ? mButtonRef.current
        : tasksButtonRef.current;
      const eventPath = event.composedPath();
      if (
        (!popoverElement || !eventPath.includes(popoverElement))
        && (!triggerElement || !eventPath.includes(triggerElement))
      ) {
        setCapsulePopover(null);
      }
    };
    const handleDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setCapsulePopover(null);
    };
    document.addEventListener("click", handleDocumentClick);
    document.addEventListener("keydown", handleDocumentKeyDown);
    return () => {
      document.removeEventListener("click", handleDocumentClick);
      document.removeEventListener("keydown", handleDocumentKeyDown);
    };
  }, [capsulePopover]);

  useEffect(() => {
    if (showProgressPopover) {
      wasProgressPopoverOpenRef.current = true;
      const frame = window.requestAnimationFrame(() => {
        runStatusCloseButtonRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(frame);
    }
    if (!wasProgressPopoverOpenRef.current) return;
    wasProgressPopoverOpenRef.current = false;
    const frame = window.requestAnimationFrame(() => {
      mButtonRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [showProgressPopover]);

  useEffect(() => {
    setCapsulePopover(null);
  }, [capsuleFolded, activeSessionKey]);

  // endregion

  const committedBlockGroups = useRef(new Map<string, any[]>());
  const blocksByTurnId = useMemo(() => {
    const next = new Map<string, any[]>();
    const legacyBlocks: any[] = [];
    for (const block of taskFlow) {
      if (block?.audience === "internal") continue;
      const turnId = block?.turnId;
      if (!turnId) {
        legacyBlocks.push(block);
        continue;
      }
      const existing = next.get(turnId);
      if (existing) {
        existing.push(block);
      } else {
        next.set(turnId, [block]);
      }
    }
    for (const [turnId, blocks] of next) {
      const previous = committedBlockGroups.current.get(turnId);
      if (previous?.length === blocks.length && blocks.every((block, index) => block === previous[index])) {
        next.set(turnId, previous);
      }
    }
    return { byTurnId: next, legacyBlocks };
  }, [taskFlow]);
  useLayoutEffect(() => {
    committedBlockGroups.current = blocksByTurnId.byTurnId;
  }, [blocksByTurnId]);
  const visibleConversationTurns = useMemo(
    () => conversationTurns.filter((turn) => turn?.uiVisibility !== "internal"),
    [conversationTurns],
  );

  const groupedTurns = useMemo(() => {
    if (visibleConversationTurns.length === 0) {
      return blocksByTurnId.legacyBlocks.length > 0
        ? [{ turn: null, blocks: blocksByTurnId.legacyBlocks }]
        : [];
    }

    return visibleConversationTurns.map((turn) => ({
      turn,
      blocks: blocksByTurnId.byTurnId.get(turn.id) || EMPTY_CHAT_BLOCKS,
    }));
  }, [blocksByTurnId, visibleConversationTurns]);
  useEffect(() => {
    const nextSessionKey = activeSessionKey ?? null;
    const firstTurnId = visibleConversationTurns[0]?.id ?? null;
    const sessionChanged = previousSessionKeyRef.current !== nextSessionKey;
    const replacedHistory = previousFirstTurnIdRef.current !== firstTurnId;
    previousSessionKeyRef.current = nextSessionKey;
    previousFirstTurnIdRef.current = firstTurnId;
    if (!sessionChanged && (!replacedHistory || olderHistoryLoadRef.current)) return;
    if (sessionChanged) {
      olderHistoryLoadRef.current = null;
      pauseAutoScrollUntilRef.current = 0;
      setOlderHistoryLoading(false);
    }

    setPreviewImageItem(null);
    setIsAutoScroll(true);
    setActiveVisibleTurnId(visibleConversationTurns[visibleConversationTurns.length - 1]?.id ?? null);
    const rafId = window.requestAnimationFrame(() => {
      const el = chatContainerRef.current;
      if (!el) return;
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [activeSessionKey, visibleConversationTurns]);

  const activeTurn = useMemo(() => {
    return resolveActiveConversationTurn(visibleConversationTurns, activeVisibleTurnId, isAutoScroll);
  }, [activeVisibleTurnId, visibleConversationTurns, isAutoScroll]);
  const pinnedTurn = useMemo(() => {
    return resolvePinnedConversationTurn(visibleConversationTurns, currentTurnId);
  }, [visibleConversationTurns, currentTurnId]);
  const pinnedPlanTurn = pinnedTurn && isPlanConversationTurn(pinnedTurn) ? pinnedTurn : null;
  const capsulePlanExecutionSnapshot =
    pinnedPlanTurn &&
    !isConversationTurnRuntimeClosed(pinnedPlanTurn.runtimeOutcome) &&
    planExecutionProgressSnapshot?.turnId === pinnedPlanTurn.id &&
    isPlanApproved &&
    planStage !== "completed"
      ? planExecutionProgressSnapshot
      : null;
  const composerHasLiveTurnOwner = Boolean(
    pinnedTurn &&
    activeSessionKey &&
    activeSessionEpoch &&
    !isConversationTurnRuntimeClosed(pinnedTurn.runtimeOutcome) &&
    (
      (
        harnessRunMarker?.status === "running" &&
        harnessRunMarker.sessionKey === activeSessionKey &&
        harnessRunMarker.turnId === pinnedTurn.id
      ) ||
      (
        agentStatus === "running" &&
        (pinnedTurn.status === "planning" || pinnedTurn.status === "executing")
      )
    )
  );
  // Streaming is still a valid immediate signal. The durable Turn/Run owner
  // covers the gaps between model chunks where isGenerating may briefly drop.
  const composerRunActive = isStreaming || composerHasLiveTurnOwner;
  const composerRuntimeOwnerObserved = composerRunActive ||
    agentStatus === "pending_review" ||
    (
      activeActionRequest?.status === "pending" &&
      activeActionRequest.sessionKey === activeSessionKey &&
      activeActionRequest.turnId === pinnedTurn?.id
    );
  const composerTurnIngress = useMemo(() => selectTurnIngressAvailability({
    checkpoint: pinnedTurn ? turnRuntimeCheckpoints?.[pinnedTurn.id] : null,
    runtimeV2Checkpoint: pinnedTurn ? runtimeV2Checkpoints[pinnedTurn.id] : null,
    expectedOwner: pinnedTurn && !isConversationTurnRuntimeClosed(pinnedTurn.runtimeOutcome) && activeSessionKey && activeSessionEpoch
      ? {
          workspaceKey: resolveSessionWorkspaceKey(currentWorkspace),
          sessionKey: activeSessionKey,
          sessionEpoch: activeSessionEpoch,
          turnId: pinnedTurn.id,
        }
      : null,
    strategy: resolveTurnStrategyFromIntent(pinnedTurn?.intent, pinnedTurn?.mode),
    runtimeOwnerObserved: composerRuntimeOwnerObserved,
  }), [
    activeSessionEpoch,
    activeSessionKey,
    composerRuntimeOwnerObserved,
    currentWorkspace,
    pinnedTurn,
    turnRuntimeCheckpoints,
    runtimeV2Checkpoints,
  ]);
  const shouldKeepExecutionCapsuleResident =
    !!pinnedTurn &&
    !isConversationTurnRuntimeClosed(pinnedTurn.runtimeOutcome) &&
    (
      pinnedTurn.status === "executing" ||
      pinnedTurn.status === "awaiting_input" ||
      pinnedTurn.status === "awaiting_approval" ||
      agentStatus === "pending_review" ||
      agentStatus === "running" ||
      isStreaming ||
      capsulePlanExecutionSnapshot
    );
  const capsuleControlTurn = shouldKeepExecutionCapsuleResident ? pinnedTurn : activeTurn;
  const capsuleControlTurnEntry = useMemo(() => {
    if (!capsuleControlTurn) return null;
    return groupedTurns.find((entry) => entry.turn?.id === capsuleControlTurn.id) || null;
  }, [groupedTurns, capsuleControlTurn]);
  const capsuleControlTurnBlocks = capsuleControlTurnEntry?.blocks || EMPTY_CHAT_BLOCKS;
  const harnessActionRunId = getHarnessActionRunId(harnessRunMarker);
  const planReviewOwnerTurn = activeActionRequest?.kind === "plan_review"
    ? conversationTurns.find((turn) => turn.id === activeActionRequest.turnId) || null
    : null;
  const runtimeV2PlanReview = useMemo(
    () => {
      if (!planReviewOwnerTurn) return null;
      const checkpoint = normalizeRuntimeV2Checkpoint(
        runtimeV2Checkpoints[planReviewOwnerTurn.id],
        { turnId: planReviewOwnerTurn.id },
      );
      return resolveRuntimeV2PlanReviewFromAggregate(checkpoint?.aggregate);
    },
    [planReviewOwnerTurn, runtimeV2Checkpoints],
  );
  const currentPlanApprovalIdentity = useMemo(
    () => runtimeV2PlanReview
      ? {
          revision: runtimeV2PlanReview.commit.authority.revision,
          artifactHash: runtimeV2PlanReview.commit.authority.projectionHash,
          artifactPaths: [runtimeV2PlanReview.commit.artifact.path],
          ...(runtimeV2PlanReview.commit.artifact.documentRef ? { documentRef: runtimeV2PlanReview.commit.artifact.documentRef } : {}),
          artifactCount: 1,
        }
      : buildTypedPlanApprovalIdentity(planArtifacts),
    [planArtifacts, runtimeV2PlanReview],
  );
  const hasReviewablePlanArtifact = !!currentPlanApprovalIdentity;
  const planReviewActionRequest =
    activeActionRequest?.kind === "plan_review" &&
    isPlanConversationTurn(planReviewOwnerTurn) &&
    isPlanDocumentAvailable(planFileAvailability, activeActionRequest.documentRef) &&
    isPlanPreviewAvailable(planFileAvailability, activeSessionKey, activeSessionEpoch, activeActionRequest.turnId) &&
    isPlanReviewCapsulePresentationEligible({
      actionKind: activeActionRequest.kind,
      requestStatus: activeActionRequest.status,
      requestSessionKey: activeActionRequest.sessionKey,
      requestTurnId: activeActionRequest.turnId,
      requestRunId: activeActionRequest.runId,
      requestPlanRevision: activeActionRequest.planRevision,
      requestArtifactHash: activeActionRequest.artifactHash,
      markerStatus: harnessRunMarker?.status,
      markerSessionKey: harnessRunMarker?.sessionKey,
      markerTurnId: harnessRunMarker?.turnId,
      markerRunId: harnessActionRunId,
      expectedSessionKey: activeSessionKey,
      expectedTurnId: currentTurnId,
      currentPlanRevision: currentPlanApprovalIdentity?.revision,
      currentArtifactHash: currentPlanApprovalIdentity?.artifactHash,
    })
      ? activeActionRequest
      : null;
  const reviewDialogBinding = useMemo(() => {
    if (!planReviewActionRequest) return null;
    if (runtimeV2PlanReview) {
      const { commit, pending } = runtimeV2PlanReview;
      if (!pending || planReviewActionRequest.requestId !== commit.review.requestId ||
        planReviewActionRequest.sessionEpoch !== commit.review.sessionEpoch ||
        !samePlanDocumentRef(planReviewActionRequest.documentRef, commit.artifact.documentRef)) return null;
      return { request: planReviewActionRequest, markdown: commit.artifact.content };
    }
    if (planReviewActionRequest.documentRef) return null;
    const legacy = resolveTypedPlanReviewAuthority(planArtifacts);
    return legacy.ok ? { request: planReviewActionRequest, markdown: legacy.artifact.content } : null;
  }, [planArtifacts, planReviewActionRequest, runtimeV2PlanReview]);
  const isApprovalDialogCurrent = !!reviewDialogBinding &&
    isExactPlanReviewResolutionIdentity(reviewDialogBinding.request, approvalDialogRequest);
  useEffect(() => {
    if (approvalDialogRequest && !isApprovalDialogCurrent) setApprovalDialogRequest(null);
  }, [approvalDialogRequest, isApprovalDialogCurrent]);
  const planProgressOwnerTurn = planExecutionProgressSnapshot?.turnId
    ? conversationTurns.find((turn) =>
        turn.id === planExecutionProgressSnapshot.turnId && isPlanConversationTurn(turn)
      ) || null
    : null;
  const reviewReadyPlanTurnId = [...groupedTurns].reverse().find((entry) =>
    isPlanConversationTurn(entry.turn) && hasGeneratedPlanContent(entry.blocks)
  )?.turn?.id || null;
  const planArtifactOwnerTurnId = resolvePlanArtifactOwnerTurnId({
    hasReviewableArtifact: hasReviewablePlanArtifact,
    actionOwnerTurnId: planReviewActionRequest?.turnId,
    progressOwnerTurnId: planProgressOwnerTurn?.id,
    reviewReadyTurnId: reviewReadyPlanTurnId,
  });
  const activePlanFallbackPreview = useMemo(() => {
    if (!pinnedPlanTurn) return "";
    if (!isPlanPreviewAvailable(planFileAvailability, activeSessionKey, activeSessionEpoch, pinnedPlanTurn.id)) return "";
    if (pinnedPlanTurn.id === planArtifactOwnerTurnId) return "";
    if (clearedPlanTurnId && pinnedPlanTurn.id === clearedPlanTurnId) return "";
    const entry = groupedTurns.find((item) => item.turn?.id === pinnedPlanTurn.id);
    if (!entry) return "";
    return selectLatestPlanCandidatePreview(entry.blocks);
  }, [activeSessionEpoch, activeSessionKey, clearedPlanTurnId, groupedTurns, pinnedPlanTurn?.id, planArtifactOwnerTurnId, planFileAvailability]);
  const userChoiceActionRequest =
    activeActionRequest?.kind === "user_choice" &&
    activeActionRequest.status === "pending" &&
    !!activeSessionKey &&
    activeActionRequest.sessionKey === activeSessionKey &&
    activeActionRequest.turnId === currentTurnId &&
    harnessRunMarker?.status === "paused" &&
    harnessRunMarker.sessionKey === activeActionRequest.sessionKey &&
    harnessRunMarker.turnId === activeActionRequest.turnId &&
    harnessActionRunId === activeActionRequest.runId
      ? activeActionRequest
      : null;
  const resolveStructuredUserChoice = useAppStore(s => s.resolveStructuredUserChoice);
  const userChoiceOwnerTurn = userChoiceActionRequest
    ? conversationTurns.find((turn) => turn.id === userChoiceActionRequest.turnId) || null
    : null;
  const userChoiceOwnerBlocks = userChoiceActionRequest
    ? blocksByTurnId.byTurnId.get(userChoiceActionRequest.turnId) || EMPTY_CHAT_BLOCKS
    : EMPTY_CHAT_BLOCKS;
  const userChoiceAgentBlock = userChoiceActionRequest
    ? [...userChoiceOwnerBlocks].reverse().find((block) =>
        block.type === "agent" &&
        block.choiceRequest?.requestId === userChoiceActionRequest.requestId &&
        Array.isArray(block.options)
      ) || null
    : null;
  const userChoiceReplyOptions = userChoiceActionRequest
    ? (() => {
        const blockOptions = Array.isArray(userChoiceAgentBlock?.options)
          ? userChoiceAgentBlock.options
          : [];
        const expectedValues = new Set(userChoiceActionRequest.optionValues.map((value) => String(value).trim()));
        const exactOptions = blockOptions.filter((option) =>
          expectedValues.has(String(option?.value || option?.label || "").trim())
        );
        return exactOptions.length === userChoiceActionRequest.optionValues.length
          ? exactOptions
          : userChoiceActionRequest.optionValues.map((value) => ({ label: value, value }));
      })()
    : [];
  useEffect(() => {
    if (!planReviewActionRequest && !userChoiceActionRequest) return;
    setIsCapsuleCollapsed(false);
    setCapsulePopover(null);
  }, [planReviewActionRequest?.requestId, userChoiceActionRequest?.requestId]);
  const capsuleControlTurnVisibleStatus = useMemo(() => {
    if (!capsuleControlTurn) return null;

    return deriveVisibleConversationTurnStatus({
      baseStatus: capsuleControlTurn.status,
      runtimeOutcome: capsuleControlTurn.runtimeOutcome,
      turnIntent: resolveConversationTurnIntent(capsuleControlTurn),
      isPinnedPlanTurnVisible: !!pinnedPlanTurn && capsuleControlTurn.id === pinnedPlanTurn.id,
      isPlanApproved,
      planStage,
      agentStatus,
      hasIncompletePlanTasks: !buildPlanTaskEvidenceAudit({ tasks: planTasks, evidenceLedger: planExecutionEvidenceLedger }).allTrustedComplete,
      hasTasksArtifact:
        planArtifacts.some((artifact) => artifact.kind === "tasks") ||
        planTasks.length > 0,
    });
  }, [agentStatus, isPlanApproved, pinnedPlanTurn, planArtifacts, planExecutionEvidenceLedger, planStage, planTasks, capsuleControlTurn]);
  const shouldShowPinnedPlanTasks =
    !!pinnedPlanTurn &&
    (isPlanApproved || planStage === "executing" || planStage === "completed");
  const capsuleControlExecutionSteps = useMemo(() => {
    if (!capsuleControlTurn) return [];
    if (isPlanConversationTurn(capsuleControlTurn)) return [];
    const runtimeAggregate = normalizeRuntimeV2Checkpoint(runtimeV2Checkpoints[capsuleControlTurn.id])?.aggregate;
    const runtimeTasks = deriveRuntimeV2TurnTasks(runtimeAggregate, language);
    if (runtimeTasks.length > 0) {
      return runtimeTasks.map((task) => ({
        id: task.id,
        text: task.title,
        status: task.status,
        statusReason: task.statusReason,
      }));
    }
    return deriveTurnProgressItems(capsuleControlTurnBlocks, language);
  }, [language, capsuleControlTurn, capsuleControlTurnBlocks, runtimeV2Checkpoints]);
  const capsuleProgressMode = shouldShowPinnedPlanTasks ? "plan" : "execution";
  const auditedPlanTasks = useMemo(() => buildPlanTaskEvidenceAudit({ tasks: planTasks, evidenceLedger: planExecutionEvidenceLedger }).tasks, [planTasks, planExecutionEvidenceLedger]);
  const capsuleProgressItems = useMemo(() => {
    if (capsuleProgressMode === "plan") {
      return auditedPlanTasks
        .map((task) => ({
          id: task.id,
          text: task.text,
          complete: task.status === "completed" || task.status === "skipped",
          status: task.status,
          validationStatus: task.status === "completed"
            ? "none"
            : isPlanTaskAwaitingBrowserValidation(task, planExecutionEvidenceLedger)
            ? "browser"
            : isPlanTaskAwaitingExternalValidation(task, planExecutionEvidenceLedger)
            ? "user"
            : "none",
        }));
    }
    return (capsuleControlExecutionSteps || []).map((step, idx) => ({
      id: String(step.id || idx),
      text: step.text,
      complete: step.status === "completed",
      status: step.status || "pending",
      statusReason: step.statusReason,
      validationStatus: "none" as const,
    }));
  }, [capsuleProgressMode, auditedPlanTasks, planExecutionEvidenceLedger, capsuleControlExecutionSteps]);
  const capsuleHasTasks = capsuleProgressItems.length > 0;

  const planExecutionCapsuleProjection = useMemo(
    () => buildPlanExecutionCapsuleProjection({
      snapshot: capsulePlanExecutionSnapshot,
      tasks: auditedPlanTasks,
      language,
    }),
    [auditedPlanTasks, capsulePlanExecutionSnapshot, language],
  );
  const currentPlanTaskId = capsuleProgressMode === "plan"
    ? planExecutionCapsuleProjection?.currentTaskId || null
    : null;

  const capsuleBottom = `calc(var(--chat-composer-inset, 0px) + ${CAPSULE_GAP_PX}px)`;
  const capsuleTurn = capsuleControlTurn || activeTurn;
  const capsuleTurnBlocks = capsuleTurn
    ? blocksByTurnId.byTurnId.get(capsuleTurn.id) || EMPTY_CHAT_BLOCKS
    : EMPTY_CHAT_BLOCKS;
  const capsuleIsRunActive =
    !!capsuleTurn &&
    !isConversationTurnRuntimeClosed(capsuleTurn.runtimeOutcome) &&
    (
      isStreaming ||
      agentStatus === "running" ||
      agentStatus === "pending_review" ||
      capsuleTurn.status === "executing"
    );
  const capsuleHarnessRunId =
    capsuleTurn &&
    harnessRunMarker?.status === "running" &&
    harnessRunMarker.sessionKey === activeSessionKey &&
    harnessRunMarker.turnId === capsuleTurn.id
      ? harnessActionRunId
      : null;
  // A child execution checkpoint remains authoritative while a run is paused
  // for recovery or failure, when the harness marker is no longer `running`.
  // The approved child snapshot is installed before the old review lease has
  // fully closed, so it wins over a briefly still-running parent marker.
  const capsuleActiveRunId = capsulePlanExecutionSnapshot?.runId || capsuleHarnessRunId || null;
  const capsuleActiveLogicalTurnId =
    capsulePlanExecutionSnapshot?.runId === capsuleActiveRunId
      ? capsulePlanExecutionSnapshot.turnId
      : capsuleHarnessRunId === capsuleActiveRunId &&
        harnessRunMarker?.sessionKey === activeSessionKey
      ? harnessRunMarker.turnId
      : null;
  const hasLivePlanWorkspaceContent = useMemo(() => !!resolveSessionPlanDocument(conversationTurns, {
    sessionKey: activeSessionKey, sessionEpoch: activeSessionEpoch,
    isDocumentAvailable: (reference) => isPlanDocumentAvailable(planFileAvailability, reference),
  }) || hasLivePlanWorkspace({
    planArtifacts,
    planTasks,
    planStage,
    fallbackPlanPreview: activePlanFallbackPreview,
  }), [activePlanFallbackPreview, activeSessionEpoch, activeSessionKey, conversationTurns, planArtifacts, planFileAvailability, planStage, planTasks]);
  const permissionActionRequest = activeActionRequest?.kind === "tool_permission" &&
    !!activeSessionKey &&
    activeActionRequest.sessionKey === activeSessionKey
    ? activeActionRequest
    : null;
  const permissionResolutionIdentity = permissionActionRequest
    ? getToolPermissionResolutionIdentity(permissionActionRequest)
    : null;
  const permissionRequestHasExactRuntimeOwner = shouldRenderPermissionCapsule({
    request: permissionActionRequest,
    sessionKey: activeSessionKey || "",
    turnId: harnessRunMarker?.status === "running" && harnessRunMarker.sessionKey === activeSessionKey
      ? harnessRunMarker.turnId
      : null,
    runId: harnessRunMarker?.status === "running" && harnessRunMarker.sessionKey === activeSessionKey
      ? harnessActionRunId
      : null,
    requestId: permissionResolutionIdentity?.requestId,
    taskId: pendingReviewTaskId,
  });
  const handleCancelPendingToolReview = useCallback(() => {
    const current = useAppStore.getState();
    const marker = current.harnessRunMarker;
    if (
      !permissionResolutionIdentity ||
      !isExactToolPermissionResolutionIdentity(current.activeActionRequest, permissionResolutionIdentity) ||
      current.currentTurnId !== permissionResolutionIdentity.turnId ||
      marker?.sessionKey !== permissionResolutionIdentity.sessionKey ||
      !shouldRenderPermissionCapsule({
        request: current.activeActionRequest,
        sessionKey: current.getCurrentSessionKey() || "",
        turnId: marker?.status === "running" ? marker.turnId : null,
        runId: marker?.status === "running" ? getHarnessActionRunId(marker) : null,
        requestId: permissionResolutionIdentity.requestId,
        taskId: current.pendingReviewTaskId,
      })
    ) return;
    onStopGeneration();
  }, [onStopGeneration, permissionResolutionIdentity]);
  const capsuleControlTurnStatusKey = capsuleControlTurn?.id === currentTurnId &&
      capsuleControlTurn.status === "planning" && agentStatus === "running" && !planReviewActionRequest
    ? "planning"
    : capsuleControlTurnVisibleStatus || capsuleControlTurn?.status || null;
  const capsuleControlIsRunActive =
    agentStatus === "running" &&
    !!capsuleControlTurn &&
    capsuleControlTurnStatusKey === "executing";
  const pendingToolReviewForExecutionCapsule = useMemo(() => {
    if (
      !permissionRequestHasExactRuntimeOwner ||
      !permissionActionRequest ||
      permissionActionRequest.taskId !== pendingReviewTaskId
    ) {
      return null;
    }
    return resolveVisiblePendingToolReview({
      taskFlow,
      request: permissionActionRequest,
      pendingReviewTaskId,
      pendingToolCall,
      activeDiffTask,
    });
  }, [
    activeDiffTask,
    pendingReviewTaskId,
    pendingToolCall,
    permissionActionRequest,
    permissionRequestHasExactRuntimeOwner,
    taskFlow,
  ]);
  const pendingToolArgumentDisclosure = useMemo(() => {
    if (
      !permissionRequestHasExactRuntimeOwner ||
      !permissionActionRequest?.toolCallId ||
      pendingToolCall?.toolCallId !== permissionActionRequest.toolCallId ||
      pendingToolCall?.name !== permissionActionRequest.toolName
    ) {
      return null;
    }
    return getPendingToolReviewArgumentDisclosure(pendingToolCall);
  }, [
    pendingToolCall,
    permissionActionRequest,
    permissionRequestHasExactRuntimeOwner,
  ]);
  const capsuleControlHasChoiceContext =
    !!pendingToolReviewForExecutionCapsule;
  const shouldShowExecutionCapsuleNormally =
    !!capsuleControlTurn &&
    capsuleControlTurnStatusKey !== "done" &&
    capsuleControlTurnStatusKey !== "completed_with_changes" &&
    capsuleControlHasChoiceContext;
  const shouldShowExecutionCapsule =
    !!capsuleControlTurn &&
    capsuleControlTurn.id === permissionResolutionIdentity?.turnId &&
    !!pendingToolReviewForExecutionCapsule &&
    (capsuleControlHasChoiceContext || shouldShowExecutionCapsuleNormally);
  const hasPlanReviewCapsule = Boolean(reviewDialogBinding);
  const hasUserChoiceCapsule = Boolean(userChoiceActionRequest && userChoiceOwnerTurn);
  const hasExecutionCapsule = Boolean(shouldShowExecutionCapsule && capsuleControlTurn);
  const shouldShowMainCapsule =
    capsuleIsRunActive ||
    hasExecutionCapsule ||
    hasPlanReviewCapsule ||
    hasUserChoiceCapsule ||
    !!planExecutionCapsuleProjection;

  useLayoutEffect(() => {
    onChatNeedsAttention?.(Boolean(shouldShowMainCapsule || pendingRunDecision));
  }, [onChatNeedsAttention, shouldShowMainCapsule, pendingRunDecision]);
  const lastGroup = groupedTurns[groupedTurns.length - 1];
  const canvasFinals = useMemo(() => {
    const finals = new Map();
    if (!onOpenCanvasAnswer || !activeSessionKey) return finals;
    for (const { turn, blocks } of groupedTurns) {
      if (!turn || !["success", "done", "completed_with_changes"].includes(
        deriveRuntimeOutcomeVisibleStatus(turn.runtimeOutcome, turn.status))) continue;
      let final;
      for (let i = blocks.length - 1; i >= 0; i--) {
        const block = blocks[i];
        if (block.type !== "agent" || block.hiddenProcess || !hasRenderableAgentBlock(block)) continue;
        if (block.visibility === "assistant_final") { final = block; break; }
        if (!block.visibility && !final) final = block;
      }
      if (final && !final.streaming && !final.choiceRequest && !final.archivedAfterChoice && !final.options?.length) {
        finals.set(turn.id, final);
      }
    }
    return finals;
  }, [activeSessionKey, groupedTurns, onOpenCanvasAnswer]);
  const lastCanvasBlock = canvasFinals.get(lastGroup?.turn?.id);
  const recentVisual = useMemo(() => lastCanvasBlock
    ? canvasReplyDocument(String(lastCanvasBlock.content || ""), language) : null, [lastCanvasBlock, language]);
  const [dismissedVisual, setDismissedVisual] = useState("");
  const visualKey = lastCanvasBlock && JSON.stringify([activeSessionKey, lastCanvasBlock.turnId, String(lastCanvasBlock.id)]);
  // Preserve the chosen page when the card is opened or moved back to the reply.
  const [visualPage, setVisualPage] = useState<{ key: string; id: string }>();
  const currentVisualId = visualPage?.key === visualKey ? visualPage?.id : undefined;
  const selectVisualPage = useCallback((id: string) => setVisualPage({ key: visualKey, id }), [visualKey]);
  // Keep one card in the transcript flow. Moving it in and out on scroll changes
  // the scroll range and WebKit can clamp the viewport before it reaches the end.
  const dockedCanvas = Boolean(recentVisual?.blocks.length && !canvasMode && !shouldShowMainCapsule && !pendingRunDecision &&
    !isStreaming && dismissedVisual !== visualKey);
  const openVisual = useCallback((target) => {
    setDismissedVisual(JSON.stringify([target.source.sessionKey, target.source.turnId, target.source.messageId]));
    onOpenCanvasAnswer(target);
  }, [onOpenCanvasAnswer]);
  const preparingCanvas = capsuleIsRunActive && !hasPlanReviewCapsule && !hasUserChoiceCapsule && !hasExecutionCapsule &&
    lastGroup?.turn?.id === capsuleTurn?.id && lastGroup?.blocks.some(block => block.type === "agent" &&
      block.streaming && !block.hiddenProcess && streamingAnswerText(block.content || "") !== (block.content || ""));

  useLayoutEffect(() => {
    if (!canvasReturn || canvasReturn.source.sessionKey !== activeSessionKey) return;
    const source = canvasReturn.source;
    const frame = requestAnimationFrame(() => {
      const turn = turnRefs.current[source.turnId];
      const target = Array.from(turn?.querySelectorAll("[data-message-id]") ?? [])
        .find(item => item.dataset.messageId === source.messageId);
      if (!target) return;
      pauseAutoScrollUntilRef.current = performance.now() + 250;
      const table = Array.from(target.querySelectorAll<HTMLButtonElement>("[data-testid=markdown-table-canvas]"))
        .find(button => button.dataset.blockId === canvasReturn.answer.id);
      const trigger = table
        ?? target.querySelector<HTMLButtonElement>("[data-testid=open-canvas-answer]")
        ?? target.querySelector<HTMLButtonElement>("[data-testid=open-validation-visual-canvas]");
      (table ?? target).scrollIntoView({ block: "center" });
      trigger?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [activeSessionKey, canvasReturn]);

  const followingLiveTurn = isAutoScroll && capsuleIsRunActive;
  useLayoutEffect(() => {
    const container = chatContainerRef.current;
    if (!container) return;
    const handleWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.shiftKey) return;
      if (event.deltaY > 0) pauseAutoScrollUntilRef.current = 0;
      if (event.deltaY >= 0 || container.scrollTop <= 1) return;
      if (followingLiveTurn) {
        // An inner editor or scrolling code block owns its own wheel gesture.
        for (let node = event.target; node instanceof Element && node !== container; node = node.parentElement) {
          if (node.matches("input, select, textarea, [contenteditable=true]")) return;
          if (node.scrollHeight > node.clientHeight && /^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) return;
        }
      }
      pauseAutoScrollUntilRef.current = performance.now() + 100;
      if (event.deltaY >= -2) return;
      // WebKit can drop the first native scroll while applying a live tail
      // resize. Hand off pixel scrolling once, before releasing auto-follow.
      if (followingLiveTurn && event.cancelable && event.deltaMode === WheelEvent.DOM_DELTA_PIXEL &&
          Math.abs(event.deltaX) < -event.deltaY) {
        event.preventDefault();
        container.scrollBy({ top: event.deltaY, behavior: "instant" });
      }
      setIsAutoScroll(false);
    };
    // While following live output, WebKit must deliver the wheel event before
    // scrolling so a pending resize cannot undo the first upward gesture.
    container.addEventListener("wheel", handleWheel, { passive: !followingLiveTurn });
    return () => container.removeEventListener("wheel", handleWheel);
  }, [followingLiveTurn]);

  const handleScroll = useCallback(() => {
    const el = chatContainerRef.current;
    if (!el) return;

    const viewport = chatViewportSizeRef.current;
    const clientHeight = el.clientHeight;
    const viewportChanged = viewport && (viewport.width !== el.clientWidth || viewport.height !== clientHeight);
    const wheelPausingFollow = performance.now() < pauseAutoScrollUntilRef.current;
    // Keep following through responsive reflow. The resize observer will realign the tail.
    if (viewportChanged && isAutoScroll && !wheelPausingFollow) return;

    const currentScrollTop = el.scrollTop;
    const atBottom = getDistanceFromBottom(currentScrollTop, el.scrollHeight, clientHeight) <= 1;
    const stillScrollingUp = wheelPausingFollow && currentScrollTop <= lastScrollTopRef.current;
    const nextAutoScroll = !stillScrollingUp && (atBottom || resolveAutoScrollState({
      scrollTop: currentScrollTop,
      previousScrollTop: lastScrollTopRef.current,
      scrollHeight: el.scrollHeight,
      clientHeight,
    }));

    setIsAutoScroll((value) => (value === nextAutoScroll ? value : nextAutoScroll));
    lastScrollTopRef.current = currentScrollTop;

    // Live output keeps the newest turn active. Measuring all previous DOM
    // offsets here would force layout again on every automatic scroll.
    if (nextAutoScroll) return;
    for (let index = visibleConversationTurns.length - 1; index >= 0; index -= 1) {
      const { id } = visibleConversationTurns[index];
      const node = turnRefs.current[id];
      if (node && node.offsetTop <= currentScrollTop + 120) {
        setActiveVisibleTurnId(id);
        return;
      }
    }
    setActiveVisibleTurnId(visibleConversationTurns.at(-1)?.id || null);
  }, [isAutoScroll, visibleConversationTurns]);

  const jumpToLatest = (event?: React.MouseEvent<HTMLButtonElement>) => {
    const el = chatContainerRef.current;
    if (!el) return;

    if (olderHistoryLoadRef.current) olderHistoryLoadRef.current.preservePosition = false;
    pauseAutoScrollUntilRef.current = 0;
    el.scrollTo({ top: el.scrollHeight, behavior: "instant" });
    lastScrollTopRef.current = el.scrollTop;
    setIsAutoScroll(true);
    if (event?.currentTarget.matches(":focus-visible")) el.focus({ preventScroll: true });
  };

  const togglePanelTab = useCallback((tab: "plan" | "diff" | "terminal" | "subagents" | "file") => {
    const isCurrentlyOpen =
      (tab === "plan" && showPlanPanel && rightPanelTab === "plan") ||
      (tab === "diff" && showDiff && rightPanelTab === "diff") ||
      (tab === "terminal" && showTerminal && rightPanelTab === "terminal") ||
      (tab === "subagents" && rightPanelTab === "subagents") ||
      (tab === "file" && showFilePanel);

    if (isCurrentlyOpen) {
      if (tab === "file") {
        closeFilePanel();
        return;
      }
      closeRightPanel();
      return;
    }

    if (tab === "file") {
      if (!currentWorkspace) return;
      if (canvasMode) closeRightPanel();
      openFileTreePanel();
      return;
    }
    if (canvasMode && showFilePanel) closeFilePanel();
    if (tab === "subagents") {
      openSubagentsPanel();
      return;
    }
    openRightPanelTab(tab);
  }, [canvasMode, closeFilePanel, closeRightPanel, currentWorkspace, openFileTreePanel, openRightPanelTab, openSubagentsPanel, rightPanelTab, showDiff, showFilePanel, showPlanPanel, showTerminal]);

  const renderBlock = (
    block,
    index,
    ownerTurn?: ConversationTurn,
    turnValidationVisuals?: {
      readonly entries: readonly { readonly blockIndex: number; readonly frame: ValidationVisualFrame }[];
      readonly lastBlockIndex: number;
      readonly openInCanvas?: (selectedFrameId: string) => void;
    },
  ) => {
    if (block.type === "user") {
      const { text: userText, skills } = decodeSkillDraft(block.content || "");
      const existingContextItems = Array.isArray(block.contextItems) ? block.contextItems : [];
      const blockImages = Array.isArray(block.images)
        ? block.images.filter((dataUrl: unknown): dataUrl is string => typeof dataUrl === "string" && dataUrl.length > 0)
        : [];
      let imageCursor = 0;
      const hydratedContextItems = existingContextItems.map((item: UserContextItem) => {
        if (item.kind !== "image") return item;
        const fallbackPreview = blockImages[imageCursor];
        imageCursor += 1;
        return !item.previewDataUrl && !item.thumbnailDataUrl && fallbackPreview
          ? { ...item, previewDataUrl: fallbackPreview }
          : item;
      });
      const legacyImageItems = blockImages.slice(imageCursor)
        .map((dataUrl: string, relativeIndex: number) => {
          const imgIdx = imageCursor + relativeIndex;
          return {
            id: `legacy-image:${block.id}:${imgIdx}`,
            kind: "image",
            label: language === "en" ? `Image ${imgIdx + 1}` : `截图 ${imgIdx + 1}`,
            status: "ready",
            previewDataUrl: dataUrl,
          };
        });
      const userContextItems = [...hydratedContextItems, ...legacyImageItems];
      const planAggregate = normalizeRuntimeV2Checkpoint(runtimeV2Checkpoints[block.turnId])?.aggregate;
      const savedPlan = resolvePlanDocumentFromAggregate(planAggregate);
      const savedDraft = resolvePlanDraftFromAggregate(planAggregate);
      const showSavedPlan = savedPlan && isPlanDocumentAvailable(planFileAvailability, savedPlan.documentRef) &&
        !(savedPlan.documentRef.kind === "plan" && planReviewActionRequest?.turnId === block.turnId);
      const guidanceDelivery = block.runtimeGuidance?.id
        ? runtimeV2GuidanceDelivery(planAggregate, block.runtimeGuidance.id) : null;
      const hasImageContext = userContextItems.some((item: UserContextItem) => item.kind === "image");
      const visualContextProgress = hasImageContext
        ? visualContextProgressByTurnId.get(String(block.turnId || ""))
        : null;
      const bubble = (
          <div className="theme-subtle-bg theme-subtle-border min-w-0 max-w-[85%] rounded-2xl rounded-tr-sm border p-4">
            {block.runtimeGuidance?.id && (
              <div
                data-testid="runtime-guidance-record"
                data-guidance-id={block.runtimeGuidance.id}
                className="mb-2 flex items-center justify-end gap-1.5 text-[10px] font-semibold"
                style={{ color: "var(--surface-text-muted)" }}
              >
                <IconZap className="h-3 w-3" />
                {(!guidanceDelivery || guidanceDelivery === "waiting")
                  ? (language === "en" ? "Waiting to guide this turn" : "等待引导本回合")
                  : guidanceDelivery === "unapplied"
                    ? (language === "en" ? "Guidance not applied" : "引导未应用")
                    : (language === "en" ? "Guided this Turn" : "已引导本回合")}
                {guidanceDelivery === "unapplied" && block.content && (
                  <button
                    type="button"
                    data-testid="restore-unapplied-guidance"
                    className="ml-2 rounded border px-1.5 py-0.5"
                    style={{ borderColor: "var(--surface-border)", color: "var(--surface-text)" }}
                    onClick={() => restoreComposerDraft.current?.(block.content)}
                  >
                    {language === "en" ? "Restore to composer" : "恢复到输入框"}
                  </button>
                )}
              </div>
            )}
            {userText && (
              <div
                data-testid="user-message-content"
                className="whitespace-pre-wrap break-words leading-relaxed text-[#e4e4e7]"
                style={{
                  fontSize: `${resolvedChatFontSize}px`,
                  lineHeight: `${Math.max(22, Math.round(resolvedChatFontSize * 1.7))}px`,
                }}
              >
                {renderChatFileReferences(displaySkillMentions(userText), currentWorkspace)}
              </div>
            )}
            <UserContextPillRow
              items={userContextItems}
              skills={skills}
              language={language}
              onPreviewImage={setPreviewImageItem}
            />
            <KnowledgeEvidence packet={planAggregate?.knowledgeContext} language={language} />
            {showSavedPlan && <PlanDocumentCard reference={savedPlan.documentRef} draft={savedDraft}
              language={language} continuationDisabled={agentStatus !== "idle" || isStreaming || activeActionRequest?.status === "pending"}
              onCompleteValidation={savedDraft ? async (supplement) => (await continuePlanDraft({ get: useAppStore.getState, record: savedDraft, supplement })).accepted : undefined}
              onReviewRules={() => {
                const aggregate = normalizeRuntimeV2Checkpoint(runtimeV2Checkpoints[block.turnId])?.aggregate;
                const draft = resolveRulesDraftReviewFromAggregate(aggregate);
                if (draft?.documentRef.owner.sessionKey === activeSessionKey) useAppStore.setState({ rulesDraftReview: draft });
              }} />}
            {visualContextProgress && (
              <VisualContextDeliveryBadge
                progress={visualContextProgress}
                language={language}
              />
            )}
          </div>
      );
      if (ownerTurn && activeSessionKey && isInterruptedMessage(ownerTurn, block)) {
        return (
          <InterruptedMessage key={JSON.stringify([activeSessionKey, activeSessionEpoch, ownerTurn.id, block.id])}
            sessionKey={activeSessionKey} sessionEpoch={activeSessionEpoch} turn={ownerTurn} block={block}
            busy={composerRuntimeOwnerObserved || agentStatus === "running" || !!pendingRunDecision ||
              activeActionRequest?.status === "pending" || !!workspaceTurnQueue?.entries.length}
            language={language} fontSize={resolvedChatFontSize} onSendMessage={onSendMessage} onSent={jumpToLatest}>
            {bubble}
          </InterruptedMessage>
        );
      }
      return <div key={`${block.id}-${index}`} className="flex w-full justify-end">{bubble}</div>;
    }

    if (block.type === "system") {
      if (isValidationVisualSystemBlock(block)) {
        if (turnValidationVisuals && turnValidationVisuals.entries.length > 0) {
          if (index !== turnValidationVisuals.lastBlockIndex) return null;
          const frames = turnValidationVisuals.entries.map((entry) => entry.frame);
          const { messageId } = validationVisualCanvasIdentity(block.turnId, frames);
          const activeBlockId =
            activeCanvasAnswer?.source.turnId === block.turnId &&
            activeCanvasAnswer?.source.messageId === messageId
              ? activeCanvasAnswer.answer.id
              : undefined;
          return (
            <ValidationVisualStrip
              key={`validation-visual-${block.turnId || block.id}-${frames.length}`}
              turnId={block.turnId}
              frames={frames}
              language={language}
              workspace={currentWorkspace}
              activeCanvasBlockId={activeBlockId}
              onPreviewImage={(item) => setPreviewImageItem(item)}
              onOpenInCanvas={turnValidationVisuals.openInCanvas}
            />
          );
        }
        const singleFrame = extractValidationVisualFromBlock(block, language, index);
        if (!singleFrame) return null;
        return (
          <ValidationVisualStrip
            key={`validation-visual-${block.id}`}
            turnId={block.turnId}
            frames={[singleFrame]}
            language={language}
            workspace={currentWorkspace}
            onPreviewImage={(item) => setPreviewImageItem(item)}
          />
        );
      }
      if (block.variant === "context_compression") {
        return <ContextCompressionNotice key={`${block.id}-${index}`} block={block} language={language} />;
      }
      if (block.variant === "plan_quality_gate") {
        return <PlanExecutionSystemNotice key={`${block.id}-${index}`} block={block} language={language} />;
      }
      if (block.variant === "plan_execution_progress") {
        return <PlanExecutionSystemNotice key={`${block.id}-${index}`} block={block} language={language} />;
      }
      if (block.variant === "plan_execution_checkpoint") {
        return <PlanExecutionSystemNotice key={`${block.id}-${index}`} block={block} language={language} />;
      }
      if (block.variant === "execution_checkpoint") {
        return <PlanExecutionSystemNotice key={`${block.id}-${index}`} block={block} language={language} />;
      }
      if (block.variant === "game_studio_local_markdown") {
        // Preserve previously persisted local Game Studio output as read-only
        // markdown. It no longer activates a mode or carries live UI state.
        return (
          <div key={`${block.id}-${index}`} className="mt-4 flex w-full min-w-0 items-start justify-start gap-3">
            <div className="mt-1 flex-shrink-0">
              <IconLogoM className="theme-text h-6 w-6 drop-shadow-[0_0_8px_var(--accent-subtle)]" />
            </div>
            <div
              data-testid="game-studio-local-markdown"
              className="min-w-0 flex-1 rounded-lg border border-[#1f1f23] bg-[#09090b] px-4 py-4 text-[#e4e4e7]"
            >
              <MarkdownRenderer
                content={block.content}
                baseFontSize={resolvedChatFontSize}
                sourceId={`system-${block.id}`}
                linkWorkspaceFiles
              />
            </div>
          </div>
        );
      }
      return (
        <div key={`${block.id}-${index}`} className="flex w-full justify-center">
          <div className="rounded-full border border-[#27272a] bg-[#18181b] px-4 py-1.5 text-[11px] text-[#a1a1aa]">{block.content}</div>
        </div>
      );
    }

    if (block.type === "thought") {
      return (
        <ThoughtBlock
          key={`${block.id}-${index}`}
          block={block}
          language={language}
          chatFontSize={resolvedChatFontSize}
        />
      );
    }

    if (block.type === "progress") {
      return null;
    }
    if (block.type === "jobList") {
      return (
        <div key={`${block.id}-${index}`} className="flex w-full justify-start">
          <JobListCard jobs={block.jobs} />
        </div>
      );
    }

    if (block.type === "tool") {
      const shouldHidePendingTool =
        block.toolStatus === "pending" &&
        (block.toolName === "write_file" || block.toolName === "replace_in_file" || block.toolName === "apply_patch");
      if (shouldHidePendingTool) return null;
      if (
        (block.toolName === "write_file" || block.toolName === "replace_in_file" || block.toolName === "apply_patch") &&
        isEphemeralPlanArtifactPath(block.target)
      ) {
        return null;
      }
      const autoCollapse = index < taskFlow.length - 1 && taskFlow.findIndex((t, i) => i > index && t.type === "agent") !== -1;
      const blockPermissionIdentity = permissionRequestHasExactRuntimeOwner &&
        permissionResolutionIdentity &&
        permissionActionRequest &&
        isExactPendingToolReviewOwner(block, {
          taskId: permissionResolutionIdentity.taskId,
          turnIds: [permissionResolutionIdentity.turnId],
          toolCallId: permissionActionRequest.toolCallId,
          toolName: permissionActionRequest.toolName,
          target: permissionActionRequest.target,
        })
        ? permissionResolutionIdentity
        : null;
      return (
        <div key={`${block.id}-${index}`} className="flex w-full justify-start">
          <ActionCard
            blockId={block.id}
            toolName={block.toolName}
            target={block.target}
            toolStatus={block.toolStatus}
            toolOutcome={block.toolOutcome}
            diagnosticDetails={block.diagnosticDetails}
            message={block.message}
            diff={block.diff}
            shellPermissionDecision={block.shellPermissionDecision}
            permissionRisk={blockPermissionIdentity ? permissionActionRequest?.risk : undefined}
            permissionApprovalRequiredCapability={blockPermissionIdentity ? permissionActionRequest?.approvalRequiredCapability : undefined}
            intentSummary={block.intentSummary}
            why={block.why}
            evidence={block.evidence}
            observationSummary={block.observationSummary}
            onAllow={blockPermissionIdentity
              ? () => allowToolAction?.(block.id, blockPermissionIdentity)
              : undefined}
            onAllowForSession={blockPermissionIdentity
              && !permissionActionRequest?.approvalRequiredCapability
              ? () => approvePendingReviewForSession?.(blockPermissionIdentity)
              : undefined}
            onReject={blockPermissionIdentity
              ? () => rejectToolAction?.(block.id, blockPermissionIdentity)
              : undefined}
            autoApproveTools={autoApproveTools}
            onToggleAutoApprove={onToggleAutoApprove}
            autoCollapse={autoCollapse}
          />
        </div>
      );
    }

    if (block.type === "agent") {
      if (block.hiddenProcess && !block.streaming) return null;
      const checkpointAggregate = block.turnId
        ? normalizeRuntimeV2Checkpoint(runtimeV2Checkpoints[block.turnId])?.aggregate
        : null;
      const requestId = String(block.choiceRequest?.requestId || "").trim();
      const isQuestionnaireAnchor = !!requestId && (
        !!block.choiceRequest?.questionnaire ||
        /^plan-questionnaire-\d+:/.test(requestId) ||
        collectPausedQuestionnaireRequestIds(checkpointAggregate).has(requestId)
      );
      if (isQuestionnaireAnchor) {
        const entry = buildUserQuestionHistory(checkpointAggregate).find(item => item.requestId === requestId);
        if (!entry) return null;
        return (
          <div
            key={`${block.id}-${index}`}
            data-testid="user-question-answer-history"
            className="qa-history-group"
            style={{ fontSize: resolvedChatFontSize, lineHeight: 1.6 }}
          >
            <UserQuestionAnswerCard
              entry={entry}
              language={language}
              chatFontSize={resolvedChatFontSize}
            />
          </div>
        );
      }
      const finalDraft = block.visibility === "assistant_final" && !block.streaming
        ? resolvePlanDraftFromAggregate(checkpointAggregate)
        : null;
      const legacyTurn = !block.visibility && onSaveCanvasReply && conversationTurns.find(turn => turn.id === block.turnId);
      const legacyFinal = legacyTurn && !block.streaming && !block.hiddenProcess &&
        (isConversationTurnRuntimeClosed(legacyTurn.runtimeOutcome) || legacyTurn.status === "done" || legacyTurn.status === "completed_with_changes") &&
        [...taskFlow].reverse().find(item => item.turnId === block.turnId && item.type === "agent" &&
          !item.streaming && !item.hiddenProcess && hasRenderableAgentBlock(item)) === block;
      const canSaveCanvasReply = onSaveCanvasReply && activeSessionKey && !block.streaming &&
        (block.visibility === "assistant_final" || legacyFinal) && hasRenderableAgentBlock(block);
      return (
        <AgentContentBlock
          key={`${block.id}-${index}`}
          block={finalDraft ? { ...block, content: formatSavedPlanDraftForDisplay(block.content, finalDraft) } : block}
          language={language}
          chatFontSize={resolvedChatFontSize}
          canvasSource={!finalDraft && canvasFinals.get(block.turnId) === block
            ? { sessionKey: activeSessionKey, turnId: block.turnId, messageId: String(block.id) }
            : undefined}
          onOpenCanvasAnswer={onOpenCanvasAnswer ? openVisual : undefined}
          dockedCanvas={dockedCanvas && block === lastCanvasBlock}
          canvasDocument={block === lastCanvasBlock ? recentVisual : undefined}
          canvasPage={block === lastCanvasBlock ? currentVisualId : undefined}
          onCanvasPage={block === lastCanvasBlock ? selectVisualPage : undefined}
          activeCanvasBlockId={activeCanvasAnswer?.source.turnId === block.turnId &&
            activeCanvasAnswer?.source.messageId === String(block.id) ? activeCanvasAnswer.answer.id : undefined}
          onSaveToCanvas={canSaveCanvasReply ? markdown => onSaveCanvasReply({
            markdown,
            source: { sessionKey: activeSessionKey, turnId: block.turnId, messageId: String(block.id) },
          }) : undefined}
        />
      );
    }

    return null;
  };

  const renderBlockItem = (
    item,
    ownerTurn?: ConversationTurn,
    turnValidationVisuals?: {
      readonly entries: readonly { readonly blockIndex: number; readonly frame: ValidationVisualFrame }[];
      readonly lastBlockIndex: number;
      readonly openInCanvas?: (selectedFrameId: string) => void;
    },
  ) => {
    if (item.kind === "operationCluster") {
      return (
        <ChatOperationClusterBlock
          key={item.cluster.id}
          cluster={item.cluster}
          language={language}
        />
      );
    }
    if (item.kind === "readContextGroup") {
      const firstId = item.blocks[0]?.id ?? item.index;
      const lastId = item.blocks[item.blocks.length - 1]?.id ?? item.index;
      return (
        <ReadContextGroupCard
          key={`read-context-${firstId}-${lastId}`}
          blocks={item.blocks}
          language={language}
        />
      );
    }
    if (item.kind === "completedToolGroup") {
      const firstId = item.blocks[0]?.id ?? item.index;
      const lastId = item.blocks[item.blocks.length - 1]?.id ?? item.index;
      return (
        <CompletedToolGroupCard
          key={`completed-tool-group-${firstId}-${lastId}`}
          blocks={item.blocks}
          language={language}
        />
      );
    }

    return renderBlock(item.block, item.index, ownerTurn, turnValidationVisuals);
  };

  const renderTurn = (entry, index: number) => {
    if (!entry.turn) {
      return (
        <div key={`legacy-${index}`} className="space-y-4">
          {buildBlockRenderItems(entry.blocks, true, false, language).map(renderBlockItem)}
        </div>
      );
    }

    const turn: ConversationTurn = entry.turn;
    const turnIsQueued = queuedTurnIds.has(turn.id);
    const blocks = entry.blocks;
    const turnCheckpointAggregate = normalizeRuntimeV2Checkpoint(runtimeV2Checkpoints[turn.id])?.aggregate;
    const questionHistoryEntries = buildUserQuestionHistory(turnCheckpointAggregate);
    const questionHistoryByRequestId = new Map(questionHistoryEntries.map(item => [item.requestId, item]));
    const pausedQuestionnaireRequestIds = collectPausedQuestionnaireRequestIds(turnCheckpointAggregate);
    const isQuestionnaireAnchor = (block: any): boolean => {
      if (!block || block.type !== "agent") return false;
      const requestId = String(block.choiceRequest?.requestId || "").trim();
      if (!requestId) return false;
      return (
        !!block.choiceRequest?.questionnaire ||
        pausedQuestionnaireRequestIds.has(requestId) ||
        questionHistoryByRequestId.has(requestId) ||
        /^plan-questionnaire-\d+:/.test(requestId)
      );
    };
    const turnIntent = resolveConversationTurnIntent(turn);
    const isChatIntent = turnIntent === "respond" || turnIntent === "discuss";
    const isPlanTurn = turnIntent === "plan";
    const isPlanHeader = isPlanTurn || turn.displayIntent === "plan" || turn.approvedPlanContinuation?.revise === true;
    const turnProgressSnapshot =
      planExecutionProgressSnapshot?.turnId === turn.id
        ? planExecutionProgressSnapshot
        : blocks
            .map((block) => block.type === "system" ? block.planExecutionProgress : null)
            .filter(Boolean)
            .slice(-1)[0] || null;
    const isPlanExecutionVisible =
      isPlanTurn &&
      !!turnProgressSnapshot &&
      (
        isPlanApproved ||
        planStage === "executing" ||
        turn.status === "executing" ||
        turn.status === "stopped_no_action" ||
        turn.status === "error"
      );
    const enableCompletedToolGrouping = shouldGroupPlanExecutionTools({
      turnIntent,
      isPlanTurn,
      isPlanApproved,
      planStage,
      turnStatus: turn.status,
      isPlanExecutionVisible,
    });
    const turnPresentation = buildTurnPresentationModel({
      turn,
      language,
      planContext: turnIsQueued ? undefined : turnCheckpointAggregate,
      statusLabel: turnIsQueued ? (language === "en" ? "Queued" : "已排队") : copy.turnStatusLabels[turn.status] || turn.status,
      // A workspace submission is always a durable Turn. Keep its title,
      // lifecycle, and timer visible even when intent resolution says respond.
      // Only global chat uses the anchorless continuous transcript.
      showStateAnchorOverride: !isGlobalChat,
    });
    // Compatibility: persisted `collapsed` now projects to process-only collapse.
    // The user request and final assistant response remain part of the continuous flow.
    const isTurnExpanded = !turnPresentation.processCollapsed;
    const userBlock = blocks.find((block) => block.type === "user");
    const additionalVisibleUserBlocks = userBlock
      ? blocks
          .map((block, blockIndex) => ({ block, blockIndex }))
          .filter(({ block }) => block.type === "user" && block.id !== userBlock.id)
      : [];
    const hiddenCount = blocks.filter((block) => block.type !== "user").length;
    const activity = turnBlockActivity(blocks);
    const { entries: turnChangeEntries, totalExecutedEdits } = activity.changes;
    const shouldShowTurnChanges = turnChangeEntries.length > 0 || totalExecutedEdits > 0;
    const explicitFinalAgentIndex = [...blocks]
      .map((block, idx) => ({ block, idx }))
      .reverse()
      .find(({ block }) =>
        block.type === "agent" &&
        block.visibility === "assistant_final" &&
        !block.hiddenProcess &&
        hasRenderableAgentBlock(block)
      )?.idx ?? -1;
    const legacyFinalVisibleAgentIndex = [...blocks]
      .map((block, idx) => ({ block, idx }))
      .reverse()
      .find(({ block }) =>
        !isQuestionnaireAnchor(block) &&
        !block.hiddenProcess &&
        block.visibility !== "user_progress" &&
        block.visibility !== "assistant_update" &&
        hasRenderableAgentBlock(block)
      )?.idx ?? -1;
    // New completed turns carry an explicit semantic final. The legacy
    // fallback is retained only for sessions persisted before that contract.
    const finalVisibleAgentIndex = explicitFinalAgentIndex >= 0
      ? explicitFinalAgentIndex
      : legacyFinalVisibleAgentIndex;
    const finalVisibleAgentBlock = finalVisibleAgentIndex >= 0 ? blocks[finalVisibleAgentIndex] : null;
    // A runtime-owned assistant_final makes a recovery pause terminal for
    // presentation purposes without claiming successful completion.
    const isPausedWithFinalConclusion = turnPresentation.lifecycle === "resumable" && explicitFinalAgentIndex >= 0;
    const isFinishedTurn = isFinishedTurnStatus(turnPresentation.status) || isPausedWithFinalConclusion;
    const showReasoningDebug = config.reasoningDisplay !== "hidden";
    const substantiveIntermediateAgentBlockIds = new Set(blocks
      .map((block, idx) => ({ block, idx }))
      .filter(({ block, idx }) => {
        if (idx === finalVisibleAgentIndex) return false;
        if (!block || block.type !== "agent" || block.hiddenProcess || block.streaming) return false;
        if (isQuestionnaireAnchor(block)) return false;
        if (Array.isArray(block.options) && block.options.length > 0) return false;
        // Reviewed Plan text and model-authored assistant updates have an
        // explicit semantic identity. Runtime narration remains process-only;
        // wording heuristics do not decide whether an update is public.
        const isAssistantUpdate = block.visibility === "assistant_update";
        if (
          block.visibility !== "substantive_plan_text" &&
          !isAssistantUpdate &&
          block.visibility !== "stage_summary"
        ) return false;
        const text = getAgentVisibleMarkdownText(block);
        const content = String(text || "").trim();
        if (!content) return false;
        // `stage_summary` is retained only for sessions persisted by the
        // previous lexical classifier. New assistant updates bypass content
        // guessing because their identity was assigned by the model/runtime
        // channel before persistence.
        if (!isAssistantUpdate && !shouldRetainStageSummary(content)) return false;
        if (!isAssistantUpdate && shouldSuppressAgentToolEcho(blocks, idx)) return false;
        return true;
      })
      .map(({ block }) => block.id));
    const hasSubstantiveIntermediateAgentText = substantiveIntermediateAgentBlockIds.size > 0;
    const publicAssistantUpdates = blocks
      .map((block, blockIndex) => ({ block, blockIndex }))
      .filter(({ block }) =>
        block?.type === "agent" &&
        block.visibility === "assistant_update" &&
        substantiveIntermediateAgentBlockIds.has(block.id)
      );
    const hasFoldableProcessBlocks = blocks.some((block, blockIdx) => {
      if (!block || block.type === "user" || block.type === "thought") return false;
      if (block.type === "agent") {
        if (block.hiddenProcess === true) return true;
        return (
          blockIdx !== finalVisibleAgentIndex &&
          explicitFinalAgentIndex >= 0 &&
          (block.visibility === "assistant_update" || block.visibility === "stage_summary")
        );
      }
      if (block.type === "progress" || block.type === "jobList") return true;
      if (block.type === "system") {
        return block.variant !== "context_compression" &&
          block.variant !== "plan_quality_gate" &&
          block.variant !== "plan_execution_checkpoint" &&
          block.variant !== "execution_checkpoint" &&
          !isValidationVisualSystemBlock(block) &&
          block.variant !== "game_studio_local_markdown";
      }
      if (block.type === "tool") {
        const status = String(block.toolStatus || block.status || "").toLowerCase();
        return ["executed", "running", "failed", "error", "rejected"].includes(status);
      }
      return false;
    });
    // A response-style turn can still execute real tools. Process visibility is
    // driven by those durable process blocks, not by the conversational intent
    // label; pure chat without tool/progress blocks remains unaffected.
    // Non-workspace (global) sessions should not display workspace steps cards.
    const shouldRenderLiveProcessTimeline = hasFoldableProcessBlocks && !isGlobalChat;
    const hasSubstantiveFinalConclusion =
      explicitFinalAgentIndex >= 0 ||
      (!!finalVisibleAgentBlock && !isTransparentToolNarrationBlock(finalVisibleAgentBlock));
    const isActiveRunningTurn = capsuleTurn?.id === turn.id && capsuleIsRunActive;
    const isCapsuleActiveForTurn = capsuleTurn?.id === turn.id && shouldShowMainCapsule;
    const shouldKeepContinuousProcessTimeline =
      !turnPresentation.showStateAnchor &&
      !hasSubstantiveIntermediateAgentText;
    // Historical turns may have a public update but no explicit final.
    // A legacy text fallback cannot demote that update to process evidence.
    const shouldArchiveCompletedProcess =
      isFinishedTurn &&
      (explicitFinalAgentIndex >= 0 || publicAssistantUpdates.length === 0) &&
      hasSubstantiveFinalConclusion &&
      !shouldKeepContinuousProcessTimeline &&
      (shouldRenderLiveProcessTimeline || publicAssistantUpdates.some(({ block }) => isTurnInterimFeedbackBlock(block)));
    // Keep public explanations between confirmed questions in their original reading order.
    const questionAnchors = new Map<string, number>();
    if (questionHistoryEntries.length) blocks.forEach((block, index) => {
      const id = block.choiceRequest?.requestId;
      if (isQuestionnaireAnchor(block) && questionHistoryByRequestId.has(id) && !questionAnchors.has(id)) {
        questionAnchors.set(id, index);
      }
    });
    const anchorPositions = [...questionAnchors.values()];
    const shouldFoldUpdate = (block, index: number) => (isCapsuleActiveForTurn || shouldArchiveCompletedProcess) &&
      isTurnInterimFeedbackBlock(block) &&
      !(anchorPositions.length > 1 && index > anchorPositions[0] && index < anchorPositions[anchorPositions.length - 1]);
    const rawTurnValidationVisuals = blocks.flatMap((block, blockIndex) => {
      const frame = extractValidationVisualFromBlock(block, language, blockIndex);
      return frame ? [{ block, blockIndex, frame }] : [];
    });
    const turnValidationVisualEntries = rawTurnValidationVisuals.map((entry, entryIndex) => {
      const nextBlockIndex = rawTurnValidationVisuals[entryIndex + 1]?.blockIndex;
      const modelObservation = extractValidationVisualModelObservation(blocks, entry.blockIndex, nextBlockIndex);
      return {
        blockIndex: entry.blockIndex,
        frame: modelObservation ? { ...entry.frame, modelObservation } : entry.frame,
      };
    });
    const turnValidationVisuals = turnValidationVisualEntries.length > 0
      ? {
          entries: turnValidationVisualEntries,
          lastBlockIndex: turnValidationVisualEntries[turnValidationVisualEntries.length - 1].blockIndex,
          openInCanvas: onOpenCanvasAnswer && activeSessionKey
            ? (selectedFrameId: string) => {
                const frames = turnValidationVisualEntries.map((item) => item.frame);
                const selected = frames.find((item) => item.id === selectedFrameId) ?? frames[frames.length - 1];
                const { messageId, blockId } = validationVisualCanvasIdentity(turn.id, frames);
                openVisual({
                  source: { sessionKey: activeSessionKey, turnId: turn.id, messageId },
                  answer: {
                    id: blockId,
                    view: "validation_visual",
                    title: frames.length > 1
                      ? (language === "zh" ? `验证截图 (${frames.length})` : `Validation Screenshots (${frames.length})`)
                      : selected.evidence.title,
                    summary: selected.evidence.summary,
                    frames: frames.map((item) => ({
                      id: item.id,
                      evidence: item.evidence,
                      ...(item.previewDataUrl ? { previewDataUrl: item.previewDataUrl } : {}),
                      ...(item.thumbnailDataUrl ? { thumbnailDataUrl: item.thumbnailDataUrl } : {}),
                      ...(item.modelObservation ? { modelObservation: item.modelObservation } : {}),
                    })),
                    initialFrameId: selected.id,
                    language,
                  },
                });
              }
            : undefined,
        }
      : undefined;
    const publicTurnUpdates = [
      ...publicAssistantUpdates.filter(({ block, blockIndex }) => !shouldFoldUpdate(block, blockIndex)),
      ...blocks.flatMap((block, blockIndex) => isValidationVisualSystemBlock(block)
        ? [{ block, blockIndex }]
        : []),
    ].sort((left, right) => left.blockIndex - right.blockIndex);
    let processArchive = null;
    if (shouldArchiveCompletedProcess) {
      const key = `archive:${language}:${finalVisibleAgentIndex}`;
      processArchive = activity.models.get(key);
      if (!processArchive) {
        processArchive = buildTurnProcessArchiveModel({ blocks, finalVisibleAgentIndex, language, includeThoughts: false });
        activity.models.set(key, processArchive);
      }
    }
    const collapsedProcessCount = finalVisibleAgentBlock
      ? processArchive?.stepCount ?? blocks.filter((block, idx) => block.type !== "user" && idx !== finalVisibleAgentIndex).length
      : hiddenCount + (shouldShowTurnChanges ? 1 : 0);
    const finalAgentSummaryText = getLastAgentSummaryText(blocks);
    const planProgressSummary = turnProgressSnapshot
      ? summarizePlanExecutionProgressSnapshot(turnProgressSnapshot, language)
      : "";
    const planProgressBody = turnProgressSnapshot
      ? formatPlanExecutionProgressSnapshot(turnProgressSnapshot, language)
      : "";
    const hasInlinePlanProgressBlock = blocks.some((block) =>
      block.type === "system" && block.variant === "plan_execution_progress"
    );
    const livePlanProgressBlock =
      isTurnExpanded && isPlanExecutionVisible && turnProgressSnapshot && planProgressBody && !hasInlinePlanProgressBlock
        ? {
            id: `${turn.id}-live-plan-progress`,
            type: "system",
            variant: "plan_execution_progress",
            content: planProgressBody,
            planExecutionProgress: turnProgressSnapshot,
          }
        : null;
    if (!activity.summaries.has(language)) activity.summaries.set(language, buildToolExecutionSummary(blocks, language));
    const toolExecutionSummary = activity.summaries.get(language);
    const turnToolCount = blocks.filter((block) =>
      block.type === "tool" && ["executed", "running", "failed"].includes(String(block.toolStatus || ""))
    ).length;
    const turnSubagentRuns = subagentRuns.filter((run) => run.parentTurnId === turn.id);
    let liveProcessTimeline = null;
    if (!shouldArchiveCompletedProcess && shouldRenderLiveProcessTimeline) {
      const key = `live:${language}:${showReasoningDebug}`;
      liveProcessTimeline = activity.models.get(key);
      if (!liveProcessTimeline) {
        liveProcessTimeline = buildLiveTurnProcessTimelineModel({
          blocks,
          language,
          includeThoughts: showReasoningDebug,
          includeModelFeedback: false,
        });
        activity.models.set(key, liveProcessTimeline);
      }
    }
    const activityModel = processArchive ?? liveProcessTimeline;
    const liveProcessBlockIds = new Set(
      (liveProcessTimeline?.blocks || [])
        .map((block: any) => block?.id)
        .filter((id: any) => id !== undefined && id !== null),
    );
    const thoughtSummaryCache = new Map<string, string>();
    const getThoughtSummaryText = (thoughtBlock: any) => {
      const cacheKey = String(thoughtBlock?.id ?? "");
      if (thoughtSummaryCache.has(cacheKey)) {
        return thoughtSummaryCache.get(cacheKey) || "";
      }
      const summary = deriveThoughtDisplay(String(thoughtBlock?.content || ""), {
        language,
        mode: "latest",
        density: "adaptive",
      }).summaryText;
      thoughtSummaryCache.set(cacheKey, summary);
      return summary;
    };
    const latestThoughtBlock = getLatestThoughtBlock(blocks);
    const bottomThoughtSummary =
      showReasoningDebug && turnPresentation.lifecycle !== "error" && turnPresentation.lifecycle !== "failed" && latestThoughtBlock
        ? (() => {
            const summary = getThoughtSummaryText(latestThoughtBlock);
            const shouldKeepSummary = latestThoughtBlock.isStreaming || shouldRetainStageSummary(summary);
            if (!shouldKeepSummary) return "";
            if (liveTimelineContainsProcessText(liveProcessTimeline, summary)) return "";
            if (processTextsOverlap(finalAgentSummaryText, summary)) return "";
            return summary;
          })()
        : "";
    const isBottomThoughtStreaming = !!latestThoughtBlock?.isStreaming;
    // The active runtime already projects its status and tool activity into
    // the Capsule and process timeline.
    const shouldSuppressActiveRuntimeNotice = isActiveRunningTurn;
    const shouldShowTurnActivityNotice =
      turnPresentation.lifecycle !== "error" &&
      turnPresentation.lifecycle !== "failed" &&
      !shouldSuppressActiveRuntimeNotice &&
      Boolean(bottomThoughtSummary);
    const isTurnCompletedOrStopped =
      turnPresentation.lifecycle !== "active" ||
      isPausedWithFinalConclusion;
    const projectedTasks = deriveRuntimeV2TurnTasks(turnCheckpointAggregate, language);
    const historicalCollaboration = !turn.collaboration && !isActiveRunningTurn && turn.workspaceInstructionSource !== "managed_session" &&
      turnCheckpointAggregate?.strategy === "execute" && projectedTasks.some(remainingChangeTask);
    const turnTasks: ExplicitTurnTaskInput[] = (() => {
      if (isPlanTurn && (isPlanExecutionVisible || (pinnedPlanTurn?.id === turn.id && shouldShowPinnedPlanTasks)) && auditedPlanTasks.length > 0) {
        return auditedPlanTasks.map((task) => ({
          id: task.id,
          text: task.text,
          status: task.status,
          validationStatus: task.status === "completed"
            ? "none"
            : isPlanTaskAwaitingBrowserValidation(task, planExecutionEvidenceLedger)
              ? "browser"
              : isPlanTaskAwaitingExternalValidation(task, planExecutionEvidenceLedger)
                ? "user"
                : "none",
        }));
      }
      const runtimeTasks = projectedTasks.length ? projectedTasks : turn.collaboration?.sourceTasks ?? [];
      if (runtimeTasks.length > 0) {
        return runtimeTasks.map((task) => ({
          id: task.id,
          text: task.title,
          status: task.status,
          validationStatus: "none",
          ...(task.statusReason ? { statusReason: task.statusReason } : {}),
        }));
      }
      if (!isPlanTurn) {
        return deriveTurnProgressItems(blocks, language).map((step, stepIndex) => ({
          id: String(step.id || stepIndex + 1),
          text: step.text,
          status: step.status,
          validationStatus: "none",
        }));
      }
      return [];
    })();

    const renderTurnBlockItem = (item) => {
      if (item.kind !== "readContextGroup" && item.kind !== "operationCluster" && item.block?.type === "thought") return null;
      if (item.kind === "block") {
        if (isQuestionnaireAnchor(item.block)) return null;
        if (shouldSuppressSupersededPlanCandidate({
          block: item.block,
          hasReviewableArtifact: hasReviewablePlanArtifact,
          ownsReviewableArtifact: turn.id === planArtifactOwnerTurnId,
        })) return null;
        // `user_progress` is runtime/process narration, including legacy
        // persisted model prose that used to be promoted from tool-call text.
        // Its structured tool evidence is rendered by the process timeline and
        // capsule; repeating the prose in ChatArea creates a false checkpoint.
        if (item.block?.type === "agent" && item.block.visibility === "user_progress") return null;
        if (item.block?.type === "agent" && item.block.visibility === "assistant_update") {
          if (shouldFoldUpdate(item.block, item.index)) return null;
          return substantiveIntermediateAgentBlockIds.has(item.block.id)
            ? renderBlockItem(item)
            : null;
        }
        // A completed turn's exact final assistant answer is canonical visible
        // context. Never let process-narration heuristics consume it merely
        // because it mentions the tool result that immediately preceded it.
        if (item.index === finalVisibleAgentIndex && item.block?.type === "agent") {
          return renderBlockItem(item);
        }
        if (
          shouldRenderLiveProcessTimeline &&
          item.block?.type === "agent" &&
          item.index !== finalVisibleAgentIndex &&
          !item.block.archivedProposal &&
          !(Array.isArray(item.block.options) && item.block.options.length > 0)
        ) {
          return null;
        }
        if (isActiveRunningTurn) {
          // Active running turn routes intermediate explanations into the capsule.
          if (!(item.block?.type === "agent" && substantiveIntermediateAgentBlockIds.has(item.block.id))) {
            const isExplanation = shouldSuppressAgentAsExplanation(item.block, item.index, blocks, turnIntent);
            if (isExplanation) return null;
          }
          if (item.block?.type === "tool" && item.block?.toolStatus === "running") return null;
        } else {
          if (
            isTransparentToolNarrationBlock(item.block) &&
            !(item.block?.type === "agent" && substantiveIntermediateAgentBlockIds.has(item.block.id))
          ) return null;
        }

        // Hide only thin/transparent tool narration blocks in completed turns
        if (isTurnCompletedOrStopped && item.block?.type === "agent" && !isChatIntent) {
          if (
            isTransparentToolNarrationBlock(item.block) &&
            !(item.block?.type === "agent" && substantiveIntermediateAgentBlockIds.has(item.block.id))
          ) {
            return null;
          }
        }
      }
      if (item.kind === "block" && shouldSuppressAgentToolEcho(blocks, item.index)) return null;

      return renderBlockItem(item, turn, turnValidationVisuals);
    };
    const renderArchivedBlockItem = (item) => {
      if (item.kind !== "readContextGroup" && item.kind !== "operationCluster" && item.block?.type === "thought") return null;
      if (item.kind === "block") {
        if (
          isTransparentToolNarrationBlock(item.block) &&
          !(item.block?.type === "agent" && substantiveIntermediateAgentBlockIds.has(item.block.id))
        ) return null;

        // Hide only thin/transparent tool narration blocks in completed turns
        if (isTurnCompletedOrStopped && item.block?.type === "agent" && !isChatIntent) {
          if (
            isTransparentToolNarrationBlock(item.block) &&
            !(item.block?.type === "agent" && substantiveIntermediateAgentBlockIds.has(item.block.id))
          ) {
            return null;
          }
        }
      }
      return renderBlockItem(item);
    };
    const isLiveProcessRenderItem = (item) => {
      if (item.kind === "operationCluster") {
        return item.cluster.blocks.every((block: any) => liveProcessBlockIds.has(block?.id));
      }
      if (item.kind === "readContextGroup") {
        return shouldKeepContinuousProcessTimeline &&
          item.blocks.every((block: any) => liveProcessBlockIds.has(block?.id));
      }
      if (item.kind === "completedToolGroup") {
        return item.blocks.every((block: any) => liveProcessBlockIds.has(block?.id));
      }
      return liveProcessBlockIds.has(item.block?.id);
    };
    const renderLiveRemainderItem = (item) => {
      if (isLiveProcessRenderItem(item)) return null;
      return renderTurnBlockItem(item);
    };
    const isExecutionPhaseBlock = (block: any) => {
      if (!block || block.type === "user") return false;
      if (block.type === "agent") {
        return block.hiddenProcess === true ||
          block.visibility === "user_progress" ||
          block.turnPhase?.domain === "tool";
      }
      return block.type === "tool" ||
        block.type === "progress" ||
        block.type === "jobList" ||
        (block.type === "system" &&
          block.variant !== "context_compression" &&
          block.variant !== "plan_quality_gate" &&
          block.variant !== "plan_execution_checkpoint" &&
          block.variant !== "execution_checkpoint" &&
          !isValidationVisualSystemBlock(block) &&
          block.variant !== "game_studio_local_markdown");
    };
    const phaseLabels = {
      analysis: language === "zh" ? "分析与方案" : "Analysis & Proposal",
      approval: language === "zh" ? "用户批准" : "User Approval",
      execution: language === "zh" ? "执行与验证" : "Execution & Validation",
    };
    const proposalBlockIndex = blocks.findIndex((block) => block.type === "agent" && block.archivedProposal);
    const hasProposalCheckpoint = proposalBlockIndex >= 0;
    const approvalBlockIndex = hasProposalCheckpoint
      ? blocks.findIndex((block, blockIndex) => blockIndex > proposalBlockIndex && block.type === "user")
      : -1;
    const executionBlockIndex = hasProposalCheckpoint
      ? blocks.findIndex((block, blockIndex) =>
          blockIndex > Math.max(proposalBlockIndex, approvalBlockIndex) &&
          isExecutionPhaseBlock(block)
        )
      : -1;
    const renderTurnPhaseDividersBeforeItem = (() => {
      const inserted = new Set<string>();
      return (item: any) => {
        if (!hasProposalCheckpoint) return [];
        const indexForPhase = item.kind === "operationCluster"
          ? item.index
          : item.kind === "completedToolGroup" || item.kind === "readContextGroup"
          ? item.index ?? blocks.findIndex((block) => block.id === item.blocks?.[0]?.id)
          : item.index;
        const keys: string[] = [];
        if (!inserted.has("analysis") && indexForPhase >= proposalBlockIndex) keys.push("analysis");
        if (approvalBlockIndex >= 0 && !inserted.has("approval") && indexForPhase >= approvalBlockIndex) keys.push("approval");
        if (executionBlockIndex >= 0 && !inserted.has("execution") && indexForPhase >= executionBlockIndex) keys.push("execution");
        keys.forEach((key) => inserted.add(key));
        return keys.map((key) => (
          <TurnPhaseDivider key={`${turn.id}-phase-${key}`} label={phaseLabels[key]} />
        ));
      };
    })();
    const renderTurnRemainderWithPhases = (item) => {
      if (item.kind === "block" && userBlock && item.block?.id === userBlock.id) return null;
      const rendered = renderLiveRemainderItem(item);
      if (!rendered) return null;
      const dividers = renderTurnPhaseDividersBeforeItem(item);
      if (dividers.length === 0) return rendered;
      const renderedKey = React.isValidElement(rendered)
        ? rendered.key ?? `item-${item.index}`
        : `item-${item.index}`;
      return (
        <React.Fragment key={`phase-wrap-${turn.id}-${renderedKey}`}>
          {dividers}
          {rendered}
        </React.Fragment>
      );
    };
    // A restored turn may contain only some questionnaire anchors. Place each missing
    // entry before the next anchored answer, or before the final if no later anchor exists.
    const renderWithQuestionHistory = (items, renderItem) => {
      if (!questionHistoryEntries.length) return items.map(renderItem);
      let next = finalVisibleAgentIndex < 0 ? blocks.length : finalVisibleAgentIndex;
      const at = new Array<number>(questionHistoryEntries.length);
      for (let i = at.length - 1; i >= 0; i--) {
        next = Math.min(next, questionAnchors.get(questionHistoryEntries[i].requestId) ?? next);
        at[i] = next;
      }
      const result: React.ReactNode[] = [];
      let cursor = 0;
      const insertThrough = (index: number) => {
        const start = cursor;
        while (cursor < at.length && at[cursor] <= index) cursor++;
        if (cursor > start) result.push(<UserQuestionAnswerHistory
          key={`questions-${questionHistoryEntries[start].requestId}`}
          entries={questionHistoryEntries.slice(start, cursor)} language={language} chatFontSize={resolvedChatFontSize}
        />);
      };
      for (const item of items) {
        if (typeof item.index === "number") insertThrough(item.index);
        result.push(renderItem(item));
      }
      insertThrough(blocks.length);
      return result;
    };
    const proposalCheckpointBlock = hasProposalCheckpoint ? blocks[proposalBlockIndex] : null;
    const proposalApprovalBlock = approvalBlockIndex >= 0 ? blocks[approvalBlockIndex] : null;
    const displayTurnTitle = turnPresentation.title;
    const compactTurnHeader = (isChatIntent || !hasFoldableProcessBlocks) && isFinishedTurn && !isPlanHeader && !!userBlock &&
      displayTurnTitle.trim() === String(userBlock.content ?? "").trim();
    const isLightThemeMode = effectiveThemeMode === "light";
    const processItemCount = Math.max(0, collapsedProcessCount);
    const canToggleProcess = processItemCount > 0;
    const turnHeaderClass = "turn-state-anchor flex w-full items-center justify-between gap-4 rounded-xl border px-3 py-2 text-left transition-colors";
    const turnTitleClass = "text-[var(--surface-text-strong)]";
    const turnChevronClass = "text-[var(--surface-text-subtle)]";
    const latestTurnChoiceBlock = [...blocks].reverse().find((block) =>
      block.type === "agent" &&
      block.archivedAfterChoice !== true &&
      Array.isArray(block.options) &&
      block.options.length > 0
    );
    const turnReplyOptions = latestTurnChoiceBlock?.type === "agent"
      ? latestTurnChoiceBlock.options || []
      : [];
    const candidateChoiceRequest = latestTurnChoiceBlock?.type === "agent"
      ? latestTurnChoiceBlock.choiceRequest
      : undefined;
    const turnOptionValues = turnReplyOptions.map((option) => String(option.value || option.label || "").trim()).filter(Boolean);
    // The global Capsule is owned by the one currently active ActionRequest.
    // An older logical turn can still retain its own durable pending choice
    // after an ordinary command starts a newer turn. That checkpoint is
    // intentionally block-owned: the click path revalidates the complete
    // serialized identity and refuses it while another runtime owner is busy.
    const inlineChoiceRequest = candidateChoiceRequest?.status === "pending" &&
      !!candidateChoiceRequest.requestId &&
      !!candidateChoiceRequest.runId &&
      candidateChoiceRequest.sessionKey === activeSessionKey &&
      candidateChoiceRequest.turnId === turn.id &&
      candidateChoiceRequest.optionValues.length === turnOptionValues.length &&
      candidateChoiceRequest.optionValues.every((value) => turnOptionValues.includes(String(value).trim()))
      ? candidateChoiceRequest
      : null;
    const showInlineChoiceCheckpoint =
      turnPresentation.lifecycle === "action_required" &&
      (turnPresentation.status === "awaiting_input" || (turnPresentation.status === "awaiting_approval" && turnIntent !== "plan")) &&
      turnReplyOptions.length > 0 &&
      !!inlineChoiceRequest &&
      inlineChoiceRequest.requestId !== userChoiceActionRequest?.requestId;
    const inlineChoiceTitle = normalizeConversationDisplayTitle(
      !isGenericConversationTitle(turn.title) ? turn.title : turn.intentSummary || turn.userPrompt,
      language === "en" ? 52 : 42,
      language === "en" ? "Turn choice" : "本轮选择",
    );
    const turnValidationSummary = summarizeTurnChecks(turnCheckpointAggregate, language);
    const verificationDraft = !isActiveRunningTurn && !inlineChoiceRequest && activeSessionKey &&
      !(activeActionRequest?.turnId === turn.id && activeActionRequest.status === "pending") &&
      turnVerificationDraft(turnCheckpointAggregate, turn, finalVisibleAgentBlock, activeSessionKey);
    const reportLabel = language === "zh" ? "模型说明" : "Model report";
    const reportNotice = language === "zh"
      ? "模型的验证声明未经独立核实，项目验收状态以上方记录为准。"
      : "Verification claims in this report are unconfirmed. See the project checks above.";
    const turnRunWindow = resolveTurnRunTimeWindow({
      events: Array.isArray(runtimeEvents) ? runtimeEvents : [],
      turnId: turn.id,
    });
    const turnElapsedSeconds = runtimeV2CompletedTurnElapsedSeconds(turnCheckpointAggregate) ?? deriveTurnElapsedSeconds({
      window: turnRunWindow,
      nowMs: Date.now(),
      isActive: turn.id === currentTurnId && (isStreaming || turn.status === "executing" || turn.status === "planning"),
      savedElapsedSeconds: turn.elapsedTime,
      sessionElapsedSeconds: 0,
    });

    return (
      <section
        key={turn.id}
        ref={(node) => {
          turnRefs.current[turn.id] = node;
        }}
        data-turn-id={turn.id}
        data-turn-presentation={turnPresentation.kind}
        className="group/turn py-3"
      >
        {turnPresentation.showStateAnchor && (
          <div
            data-testid="turn-state-anchor"
            data-compact={compactTurnHeader || undefined}
            role={canToggleProcess ? "button" : undefined}
            aria-expanded={canToggleProcess ? isTurnExpanded : undefined}
            tabIndex={canToggleProcess ? 0 : undefined}
            onClick={canToggleProcess ? () => toggleConversationTurnCollapsed(turn.id) : undefined}
            onKeyDown={(event) => {
              if (canToggleProcess && (event.key === "Enter" || event.key === " ")) {
                event.preventDefault();
                toggleConversationTurnCollapsed(turn.id);
              }
            }}
            className={`${turnHeaderClass} ${isPlanHeader ? "!gap-2" : ""}`}
          >
            {isPlanHeader && <span className="shrink-0 text-[11px] font-medium text-[var(--surface-text-muted)]">
              {language === "zh" ? "计划" : "Plan"}
            </span>}
            {isPlanHeader && <span title={displayTurnTitle} className={`min-w-0 flex-1 truncate text-[13px] font-semibold ${turnTitleClass}`}>
              {displayTurnTitle}
            </span>}
            <div className="min-w-0 flex flex-wrap items-center gap-2">
              <span className={`${isPlanHeader ? "whitespace-nowrap text-[var(--surface-text-muted)]" : `rounded-full border px-2 py-0.5 ${getTurnStatusTone(turnPresentation.status)}`} text-[10px]`}>
                {turnPresentation.statusLabel}
              </span>
              {!isPlanHeader && !turnIsQueued && (
                <TurnTimer
                  turnId={turn.id}
                  status={turnPresentation.status}
                  isStreaming={isStreaming}
                  currentTurnId={currentTurnId}
                  activeSessionKey={activeSessionKey}
                  savedElapsedTime={turn.elapsedTime}
                  isLightThemeMode={isLightThemeMode}
                />
              )}
            </div>
            {!isPlanHeader && <div className={compactTurnHeader ? "sr-only" : "ml-auto flex min-w-0 flex-1 items-center justify-end gap-3"}>
              <span className={`min-w-0 flex-1 break-words text-right text-[13px] font-semibold leading-5 ${turnTitleClass}`}>
                {displayTurnTitle}
              </span>
            </div>}
            {canToggleProcess && <span className={`shrink-0 ${turnChevronClass}`} aria-hidden="true">
              {isTurnExpanded ? <IconChevronDown className="h-4 w-4" /> : <IconChevronRight className="h-4 w-4" />}
            </span>}
          </div>
        )}

        <div className={`${turnPresentation.showStateAnchor ? "mt-4 " : ""}space-y-4`}>
          {userBlock ? renderBlock(userBlock, blocks.indexOf(userBlock), turn) : null}
          {!turnPresentation.showStateAnchor && canToggleProcess && (
            <TurnProcessDisclosure
              collapsed={!isTurnExpanded}
              count={processItemCount}
              toolCount={turnToolCount}
              changedFileCount={turnChangeEntries.length}
              elapsedSeconds={Math.max(0, Number(turn.elapsedTime) || 0)}
              summary={toolExecutionSummary}
              language={language}
              onToggle={() => toggleConversationTurnCollapsed(turn.id)}
            />
          )}

          {isTurnExpanded && shouldArchiveCompletedProcess && hasProposalCheckpoint && proposalCheckpointBlock && (
            <>
              <TurnPhaseDivider label={phaseLabels.analysis} />
              <AgentContentBlock
                key={`${proposalCheckpointBlock.id}-${proposalBlockIndex}-archived-proposal`}
                block={{ ...proposalCheckpointBlock, archivedAfterChoice: false }}
                language={language}
                chatFontSize={resolvedChatFontSize}
              />
            </>
          )}
          {isTurnExpanded && shouldArchiveCompletedProcess && hasProposalCheckpoint && proposalApprovalBlock && (
            <>
              <TurnPhaseDivider label={phaseLabels.approval} />
              {renderBlock(proposalApprovalBlock, approvalBlockIndex)}
            </>
          )}
          {isTurnExpanded && activityModel && activityModel.stepCount > 0 && (
            <React.Fragment key="turn-activity">
              {shouldArchiveCompletedProcess && hasProposalCheckpoint && (
                <TurnPhaseDivider label={phaseLabels.execution} />
              )}
              <TurnActivityDisclosure
                key="activity-disclosure"
                model={activityModel}
                variant={shouldArchiveCompletedProcess ? "archive" : "live"}
                language={language}
                chatFontSize={resolvedTurnProcessFontSize}
                renderItem={shouldArchiveCompletedProcess ? renderArchivedBlockItem : renderBlockItem}
                elapsedSeconds={turnElapsedSeconds}
                changedFileCount={turnChangeEntries.length}
                validationSummary={turnValidationSummary}
                turnStatus={turnPresentation.status}
              />
            </React.Fragment>
          )}
          {turnTasks.length > 0 && !isGlobalChat && (
            <TurnTaskProgressCard
              key="turn-task-progress-card"
              tasks={turnTasks}
              collaboration={turn.collaboration}
              currentPlanTaskId={pinnedPlanTurn?.id === turn.id ? currentPlanTaskId : null}
              language={language}
              processFontStyle={getTurnProcessFontStyle(resolvedTurnProcessFontSize)}
              turnStatus={turnPresentation.status}
              isLive={isActiveRunningTurn}
            />
          )}
          {!isGlobalChat && (turn.collaboration || historicalCollaboration) &&
            <SessionCollaborationActions turnId={turn.id} batch={turn.collaboration} zh={language === "zh"}
              historical={historicalCollaboration} />}
          {(!isTurnExpanded || shouldArchiveCompletedProcess) ? (
            <>
              {!isTurnExpanded && additionalVisibleUserBlocks.map(({ block, blockIndex }) => renderBlock(block, blockIndex))}
              {renderWithQuestionHistory(publicTurnUpdates.map(({ block, blockIndex }) => ({ block, index: blockIndex })),
                ({ block, index }) => renderBlock(block, index, turn, turnValidationVisuals))}
              {finalVisibleAgentBlock ? renderBlock(finalVisibleAgentBlock, finalVisibleAgentIndex) : null}
            </>
          ) : renderWithQuestionHistory(
            buildBlockRenderItems(blocks, true, enableCompletedToolGrouping, language), renderTurnRemainderWithPhases,
          )}

          {isActiveRunningTurn && streamedChatReply &&
            !blocks.some((block) => block.type === "agent" && block.streaming && String(block.content || "").trim()) && (
              <div ref={liveOutputRef} data-testid="assistant-live-output">
                <AgentContentBlock
                  key={currentModelRequest?.key}
                  block={{
                    id: `live-output-${currentModelRequest?.key}`,
                    turnId: turn.id,
                    content: streamedChatReply,
                    streaming: true,
                  }}
                  language={language}
                  chatFontSize={resolvedChatFontSize}
                />
              </div>
          )}

          {verificationDraft && (
            <details open
              key="verification-draft"
              data-testid="turn-verification-draft"
              className="ml-9 min-w-0 text-[var(--surface-text-strong)]"
            >
              <summary className="cursor-pointer font-medium" style={{ fontSize: resolvedChatFontSize }}>
                {reportLabel}
              </summary>
              <p className="mt-1 text-[12px] text-[var(--surface-text-muted)]">{reportNotice}</p>
              <div className="mt-2 select-text break-words [overflow-wrap:anywhere]">
                <MarkdownRenderer content={verificationDraft} baseFontSize={resolvedChatFontSize}
                  sourceId={`model-report-${turn.id}`} linkWorkspaceFiles />
              </div>
            </details>
          )}

          {(shouldShowTurnChanges || !!turnValidationSummary?.stages.length) && (
            <TurnChangesCard
              key="turn-changes-card"
              entries={turnChangeEntries}
              totalExecutedEdits={totalExecutedEdits}
              language={language}
              onOpenDiff={openDiffForTask}
              chatFontSize={resolvedTurnProcessFontSize}
              validationSummary={turnValidationSummary}
            />
          )}
          {isTurnExpanded && turnSubagentRuns.length > 0 && (
            <SubagentActivityNotice
              key="subagent-activity-notice"
              runs={turnSubagentRuns}
              language={language}
              onOpen={openSubagentsPanel}
            />
          )}
          {isTurnExpanded && shouldShowTurnActivityNotice && (
            <TurnActivityNotice
              key="turn-activity-notice"
              thoughtSummaryText={bottomThoughtSummary}
              isThinking={isBottomThoughtStreaming}
              language={language}
              chatFontSize={resolvedChatFontSize}
            />
          )}
          {showInlineChoiceCheckpoint && (
            <div
              data-testid="turn-choice-checkpoint"
              data-session-key={inlineChoiceRequest?.sessionKey || undefined}
              data-turn-id={turn.id}
              data-run-id={inlineChoiceRequest?.runId || undefined}
              data-request-id={inlineChoiceRequest?.requestId || undefined}
              className="rounded-xl border border-[var(--surface-border)] bg-[var(--surface-elevated)] p-3"
            >
              <ExecutionCapsule
                isRunActive={false}
                title={inlineChoiceTitle}
                presentation={turnPresentation}
                turnId={turn.id}
                runId={inlineChoiceRequest?.runId}
                requestId={inlineChoiceRequest?.requestId}
                status={turnPresentation.statusLabel}
                statusToneClass={getTurnStatusTone(turnPresentation.status)}
                language={language}
                themeMode={effectiveThemeMode}
                chatFontSize={resolvedChatFontSize}
                planTasks={[]}
                planStage="idle"
                executionSteps={[]}
                progressMode="execution"
                isAwaitingChoice
                replyOptions={turnReplyOptions}
                allowCustomReply={inlineChoiceRequest.allowCustomReply}
                pendingRunDecision={null}
                canApprovePlan={false}
                autoApproveTools={autoApproveTools}
                onSelectReplyOption={(option) => onQuickReply?.(option, turn.id, inlineChoiceRequest)}
                onRequestPlanAdjustment={(text) => onQuickReply?.({ label: text, value: text, action: "adjust_plan", source: "custom_reply" }, turn.id, inlineChoiceRequest)}
                onCancelTurn={turn.id === currentTurnId ? onStopGeneration : undefined}
                onApprovePlan={approvePlan}
                onRejectPlan={rejectPlan}
                onOpenDiff={() => openRightPanelTab("diff")}
              />
            </div>
          )}

        </div>
        {(() => {
          const turnConclusionCopyText = isFinishedTurn && !isActiveRunningTurn
            ? [resolveTurnConclusionCopyText(turn, finalVisibleAgentBlock),
                verificationDraft && [reportLabel, reportNotice, verificationDraft].join("\n\n")].filter(Boolean).join("\n\n")
            : "";
          const canCopyTurn = Boolean(turnConclusionCopyText);
          const canForkTurn = !!onForkFromTurn && isForkableCompletedTurn(turn, nonForkableTurnIds) && !isActiveRunningTurn;
          if (!canCopyTurn && !canForkTurn) return null;
          return (
            <div data-testid={`turn-actions-${turn.id}`} className="turn-footer-actions mt-2 ml-9 flex items-center gap-1">
              {canCopyTurn && (
                <TurnCopyConclusionButton
                  turnId={turn.id}
                  turnNumber={index + 1}
                  text={turnConclusionCopyText}
                  language={language}
                />
              )}
              {canForkTurn && (
                <button
                  type="button"
                  data-testid={`turn-fork-${turn.id}`}
                  disabled={isForkingSession}
                  title={language === "en" ? "Fork from here" : "从此处分叉"}
                  aria-label={language === "en" ? `Fork conversation from turn ${index + 1}` : `从第 ${index + 1} 轮分叉会话`}
                  onClick={() => onForkFromTurn(turn.id)}
                  className="turn-action-icon-button inline-flex min-h-6 min-w-6 items-center justify-center rounded-md p-1 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <IconFork aria-hidden="true" className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          );
        })()}
        {shouldRenderTurnBoundary(index, groupedTurns.length) && (
          <div
            data-testid="turn-boundary-divider"
            data-after-turn-id={turn.id}
            className="turn-boundary-divider mt-4 h-px w-full"
            aria-hidden="true"
          />
        )}
      </section>
    );
  };

  const capsuleTitle = permissionActionRequest?.title || (pendingRunDecision?.kind === "intent_confirmation"
    ? pendingRunDecision.title || (language === "zh" ? "意图待确认" : "Intent Confirmation")
    : normalizeConversationDisplayTitle(
        capsuleControlTurn && !isGenericConversationTitle(capsuleControlTurn.title)
          ? capsuleControlTurn.title
          : capsuleControlTurn?.intentSummary || "",
        language === "en" ? 52 : 42,
        capsuleControlTurn?.userPrompt
          ? normalizeConversationDisplayTitle(
              capsuleControlTurn.userPrompt,
              language === "en" ? 52 : 42,
              language === "en" ? "Turn Decision" : "本轮决策",
            )
          : language === "en" ? "Turn Decision" : "本轮决策",
      ));
  const capsuleStatusLabel = copy.turnStatusLabels[capsuleControlTurnStatusKey || "awaiting_input"] ||
    capsuleControlTurnStatusKey ||
    (language === "zh" ? "待选择" : "Awaiting Choice");
  const capsuleHarnessIdentity =
    capsuleControlTurn && harnessRunMarker?.turnId === capsuleControlTurn.id
      ? harnessRunMarker
      : null;
  const capsulePresentation = buildTurnPresentationModel({
    turn: capsuleControlTurn,
    language,
    fallbackTitle: capsuleTitle,
    statusOverride: capsuleControlTurnStatusKey || "awaiting_input",
    statusLabel: capsuleStatusLabel,
    kindOverride: !capsuleControlTurn && pendingRunDecision ? "awaiting" : undefined,
    runId: permissionActionRequest?.runId || capsuleHarnessIdentity?.runId || undefined,
    requestId: permissionActionRequest?.requestId || undefined,
  });
  const capsuleActionKind = planReviewActionRequest?.kind ||
    userChoiceActionRequest?.kind ||
    (shouldShowExecutionCapsule ? permissionActionRequest?.kind : undefined) ||
    (pendingRunDecision ? "user_choice" : undefined);
  const currentPlanTaskExecutionKind = currentPlanTaskId
    ? auditedPlanTasks.find((task) => task.id === currentPlanTaskId)?.executionKind || null
    : null;
  const capsuleRequest = planReviewActionRequest || userChoiceActionRequest ||
    (shouldShowExecutionCapsule ? permissionActionRequest : null);
  const capsuleActivityTurnId = capsuleRequest?.turnId || capsuleActiveLogicalTurnId || capsuleTurn?.id;
  const capsuleActivityRunId = capsuleRequest?.runId || capsuleActiveRunId ||
    (harnessRunMarker?.sessionKey === activeSessionKey && harnessRunMarker?.turnId === capsuleActivityTurnId
      ? harnessActionRunId
      : null);
  const rawCapsuleCheckpoint = capsuleActivityTurnId ? runtimeV2Checkpoints[capsuleActivityTurnId] : null;
  const capsuleAggregate = useMemo(() => activeSessionKey && capsuleActivityTurnId
    ? normalizeRuntimeV2Checkpoint(rawCapsuleCheckpoint, {
        sessionKey: activeSessionKey,
        turnId: capsuleActivityTurnId,
        ...(activeSessionEpoch ? { sessionEpoch: activeSessionEpoch } : {}),
      })?.aggregate
    : undefined, [rawCapsuleCheckpoint, activeSessionKey, activeSessionEpoch, capsuleActivityTurnId]);
  const runtimeRun = capsuleAggregate?.run;
  const activityOwner = runtimeRun && runtimeRun.identity.runId === capsuleActivityRunId ? runtimeRun.identity : null;
  const approvedPlanExecution = capsuleIsRunActive && !!activityOwner && runtimeRun?.status === "running" &&
    capsuleAggregate?.strategy === "plan" && capsuleAggregate.workPlan?.status === "approved";
  const capsuleStatusProjection = buildCapsuleStatusProjection({
    language,
    presentation: approvedPlanExecution
      ? { ...capsulePresentation, lifecycle: "active", status: "executing" }
      : capsulePresentation,
    actionKind: capsuleActionKind,
    planContext: capsuleAggregate,
    planStage,
    planExecutionPhase: capsulePlanExecutionSnapshot?.phase,
    currentTaskExecutionKind: approvedPlanExecution
      ? runtimeRun?.phase === "validating" ? "validation" : null
      : currentPlanTaskExecutionKind,
    agentStatus,
    isRunActive: capsuleIsRunActive,
  });
  const hasBlockingCapsuleAction = Boolean(capsuleActionKind) ||
    ["awaiting_approval", "awaiting_choice", "awaiting_permission"].includes(capsuleStatusProjection.kind);
  const showUnityFragmentNotice = capsuleIsRunActive && !!activityOwner && hasRuntimeV2UnityProjectFragment(capsuleAggregate);
  const capsuleActivityParentRunId = activityOwner ? activityOwner.parentRunId
    : capsuleRequest ? capsuleRequest.parentRunId
    : harnessRunMarker?.activeRunId === capsuleActivityRunId ? harnessRunMarker?.activeParentRunId ?? null
    : harnessRunMarker?.parentRunId ?? null;
  const capsuleActivities = useSyncExternalStore(subscribeCapsuleLiveActivity, getCapsuleLiveActivitySnapshot, getCapsuleLiveActivitySnapshot);
  const currentActivities = capsuleIsRunActive && !hasBlockingCapsuleAction && activityOwner && runtimeRun?.status === "running"
    ? capsuleActivities.filter(({ run }) =>
        run.sessionKey === activityOwner.sessionKey && run.sessionEpoch === activityOwner.sessionEpoch &&
        run.turnId === activityOwner.turnId && run.runId === activityOwner.runId &&
        run.parentRunId === activityOwner.parentRunId && run.attemptId === activityOwner.attemptId)
    : [];
  // Snapshot order reflects starts, so a completed parallel tool reveals the
  // most recently started tool still in flight.
  const runningTools = currentActivities.filter(activity => activity.kind === "tool");
  const systemPermission = runningTools.find(tool => tool.systemPermission)?.systemPermission;
  const isCapsuleCollapsed = capsuleFolded && !systemPermission;
  useEffect(() => {
    if (systemPermission) setCapsulePopover(null);
  }, [systemPermission]);
  const currentTool = runningTools[runningTools.length - 1];
  const pendingReply = capsuleIsRunActive && activityOwner && !hasBlockingCapsuleAction
    ? pendingCapsuleReply(capsuleAggregate, language) : undefined;
  // Admission and transient activity cleanup can land in different renders.
  // Stop showing that command's draft as soon as the decision is committed.
  const modelActivity = currentActivities.find(activity => activity.kind === "model");
  const currentModelRequest = modelActivity?.commandKey === pendingReply?.commandKey ? undefined : modelActivity;
  const requestStage = currentModelRequest?.stage;
  const modelRun = currentModelRequest?.run;
  const modelCommandKey = currentModelRequest?.commandKey;
  const commentaryPresentation = useMemo(() => {
    if (!modelRun || !modelCommandKey) return null;
    const events = capsuleAggregate?.events || [];
    const request = events.find((event) => event.type === "command.scheduled" &&
      event.command.idempotencyKey === modelCommandKey && event.command.kind === "request_model");
    const payload = request?.command.payload;
    const mode = typeof payload?.mode === "string" ? payload.mode : undefined;
    const conclusionKind = typeof payload?.conclusionKind === "string" ? payload.conclusionKind : undefined;
    const allowedToolNames = Array.isArray(payload?.allowedToolNames)
      ? payload.allowedToolNames.filter((item): item is string => typeof item === "string")
      : undefined;
    return { history: buildInterimCommentaryHistory(events, modelRun, modelCommandKey), mode, conclusionKind, allowedToolNames };
  }, [capsuleAggregate?.events, modelRun, modelCommandKey]);
  const rawCommentary = currentModelRequest?.publicCommentary;
  const publicCommentary = rawCommentary ? streamingAnswerText(rawCommentary) : rawCommentary;
  const streamCommentaryInCapsule = shouldStreamCommentaryInCapsule({
    strategy: capsuleAggregate?.strategy,
    mode: commentaryPresentation?.mode,
    conclusionKind: commentaryPresentation?.conclusionKind,
    canCallTools: currentModelRequest?.canCallTools,
    canConcludeWithProse: currentModelRequest?.canConcludeWithProse,
    allowedToolNames: commentaryPresentation?.allowedToolNames,
    text: publicCommentary,
  });
  const liveAssistantCommentary = publicCommentary && streamCommentaryInCapsule && commentaryPresentation
    ? trimRepeatedInterimCommentary(publicCommentary, commentaryPresentation.history, true)
    : commentaryPresentation?.history.publishedCurrent ? undefined : publicCommentary;
  const streamedChatReply = streamCommentaryInCapsule ? undefined : liveAssistantCommentary;

  const legacyTool = !rawCapsuleCheckpoint && capsuleIsRunActive && !hasBlockingCapsuleAction && capsuleActivityRunId
    ? [...capsuleTurnBlocks].reverse().find(block => block.type === "tool" && block.audience !== "internal" &&
        block.toolStatus === "running" && block.runId === capsuleActivityRunId &&
        (block.parentRunId ?? null) === capsuleActivityParentRunId)
    : null;
  const capsuleActivityKind = hasBlockingCapsuleAction ? "action"
    : currentTool || legacyTool ? "tool"
    : requestStage || (capsuleIsRunActive ? "phase" : "status");
  const modelDetail = currentModelRequest
    ? formatCapsuleModelDetailWithProgress(currentModelRequest.context, currentModelRequest.promptProgress, language)
    : undefined;
  const isProcessingContext = requestStage === "waiting" && Boolean(currentModelRequest?.promptProgress);
  const modelStartedAt = currentModelRequest?.startedAt;
  let capsuleActivityLine: CapsuleActivityLine = { title: capsuleStatusProjection.label };
  if (currentTool || legacyTool) {
    capsuleActivityLine = {
      ...describeCapsuleToolActivity({
        toolName: currentTool?.toolName || legacyTool?.executionName || legacyTool?.toolName || "",
        target: currentTool?.target || legacyTool?.target,
        validation: currentTool?.validation,
        workspaceKey: capsuleAggregate?.turn.workspaceKey || currentWorkspace,
        language,
        live: true,
      }),
      count: runningTools.length,
    };
  } else if (requestStage) {
    const modelStatus = {
      preparing: { zh: "正在准备模型请求", en: "Preparing the model request" },
      acquiring_lane: { zh: "正在等待可用模型通道", en: "Waiting for an available model slot" },
      waiting: { zh: "等待模型响应", en: "Waiting for the model" },
      receiving: { zh: "正在接收模型输出", en: "Receiving model output" },
    };
    capsuleActivityLine = {
      title: isProcessingContext
        ? (language === "zh" ? "正在处理上下文" : "Processing context")
        : modelStatus[requestStage][language],
      ...(modelDetail ? { detail: modelDetail } : {}),
      waitingSince: requestStage === "waiting" ? modelStartedAt : undefined,
    };
  }
  const capsuleGuidanceSource = currentTool || requestStage ? "runtime_v2"
    : legacyTool ? "runtime" : capsuleActivityKind;
  const capsuleFeedbackHistory = useMemo(
    () =>
      collectTurnModelFeedbackHistory({
        blocks: capsuleTurnBlocks,
        displayTurnId: capsuleTurn?.id,
        logicalTurnId: capsuleActivityTurnId,
        sessionKey: activeSessionKey,
        aggregate: capsuleAggregate,
        liveCommentary: streamCommentaryInCapsule ? liveAssistantCommentary : undefined,
        liveCommandKey: modelCommandKey,
        liveStartedAt: modelStartedAt,
        liveKey: currentModelRequest?.key,
      }),
    [
      capsuleTurnBlocks,
      capsuleTurn?.id,
      capsuleActivityTurnId,
      activeSessionKey,
      capsuleAggregate,
      streamCommentaryInCapsule,
      liveAssistantCommentary,
      modelCommandKey,
      modelStartedAt,
      currentModelRequest?.key,
    ],
  );
  const capsuleDisplay = buildCapsuleDisplayProjection({
    feedbackHistory: capsuleFeedbackHistory,
    hasActionKind: hasBlockingCapsuleAction,
    hasRunningTool: Boolean(currentTool || legacyTool),
    showActivityAsPrimary: approvedPlanExecution,
    pendingReplyStatus: liveAssistantCommentary ? undefined : pendingReply?.statusTitle,
    toolResultStatus: capsuleIsRunActive && activityOwner && !liveAssistantCommentary && !pendingReply
      ? capsuleToolResultStatus(capsuleAggregate, language) : undefined,
    baseActivityLine: capsuleActivityLine,
    statusLabel: capsuleStatusProjection.label,
  });
  const compactPlanActivity = (capsuleAggregate?.strategy === "plan" || isPlanConversationTurn(capsuleTurn)) &&
    !isPlanApproved && !approvedPlanExecution && !capsulePlanExecutionSnapshot && !hasBlockingCapsuleAction;
  const inlineCapsuleActivity = compactPlanActivity && requestStage
    ? { ...capsuleDisplay.activityLine, detail: undefined, waitingSince: undefined }
    : capsuleDisplay.activityLine;

  useEffect(() => {
    setIsCapsuleCollapsed(false);
    setCapsulePopover(null);
  }, [capsuleTurn?.id]);

  useEffect(() => {
    if (hasPlanReviewCapsule) setCapsulePopover(null);
  }, [hasPlanReviewCapsule]);

  const planReviewCapsuleControls = reviewDialogBinding ? (
    <PlanReviewCapsule
      key={`${reviewDialogBinding.request.sessionKey}:${reviewDialogBinding.request.requestId}:${reviewDialogBinding.request.artifactHash}`}
      request={reviewDialogBinding.request}
      language={language}
      onOpenReview={() => setApprovalDialogRequest(reviewDialogBinding.request)}
      onRequestRevision={async (text) => getE2EQuickReplyHandler()?.(text, reviewDialogBinding.request.turnId) ||
        requestPlanRevision(reviewDialogBinding.request, text)}
      onReject={() => rejectPlan(reviewDialogBinding.request)}
      onRejectAndDelete={planArtifacts.length || reviewDialogBinding.request.documentRef
        ? () => rejectPlanAndDeleteFiles(reviewDialogBinding.request) : undefined}
    />
  ) : null;

  const userChoiceCapsuleControls = userChoiceActionRequest && userChoiceOwnerTurn ? (
    <ExecutionCapsule
      isRunActive={false}
      title={userChoiceActionRequest.title}
      presentation={buildTurnPresentationModel({
        turn: userChoiceOwnerTurn,
        language,
        statusOverride: "awaiting_input",
        statusLabel: copy.turnStatusLabels.awaiting_input || (language === "zh" ? "待选择" : "Awaiting choice"),
        kindOverride: "awaiting",
        hasActionRequest: true,
        actionKind: "user_choice",
        turnId: userChoiceActionRequest.turnId,
        runId: userChoiceActionRequest.runId,
        requestId: userChoiceActionRequest.requestId,
      })}
      turnId={userChoiceActionRequest.turnId}
      runId={userChoiceActionRequest.runId}
      requestId={userChoiceActionRequest.requestId}
      status={copy.turnStatusLabels.awaiting_input || (language === "zh" ? "待选择" : "Awaiting choice")}
      statusToneClass={getTurnStatusTone("awaiting_input")}
      language={language}
      themeMode={effectiveThemeMode}
      chatFontSize={resolvedChatFontSize}
      planTasks={[]}
      planStage="idle"
      executionSteps={[]}
      progressMode="execution"
      isAwaitingChoice
      replyOptions={userChoiceReplyOptions}
      choiceRequest={userChoiceActionRequest}
      onSubmitChoiceAnswer={resolveStructuredUserChoice}
      allowCustomReply={userChoiceActionRequest.allowCustomReply}
      pendingRunDecision={null}
      canApprovePlan={false}
      autoApproveTools={autoApproveTools}
      onSelectReplyOption={(option) => onQuickReply?.(option, userChoiceActionRequest.turnId, userChoiceActionRequest)}
      onRequestPlanAdjustment={(text) => onQuickReply?.(
        { label: text, value: text, action: "adjust_plan", source: "custom_reply" },
        userChoiceActionRequest.turnId,
        userChoiceActionRequest,
      )}
      onCancelTurn={userChoiceActionRequest.turnId === currentTurnId ? onStopGeneration : undefined}
      onApprovePlan={approvePlan}
      onRejectPlan={rejectPlan}
      onOpenDiff={() => openRightPanelTab("diff")}
    />
  ) : null;

  const executionCapsuleControls = shouldShowExecutionCapsule && capsuleControlTurn ? (
    <ExecutionCapsule
      isRunActive={capsuleControlIsRunActive}
      title={capsuleTitle}
      presentation={capsulePresentation}
      turnId={permissionActionRequest?.turnId || capsuleControlTurn?.id}
      runId={permissionActionRequest?.runId || capsuleHarnessIdentity?.runId || undefined}
      requestId={permissionActionRequest?.requestId || undefined}
      permissionIdentity={permissionResolutionIdentity || undefined}
      permissionRisk={permissionActionRequest?.risk}
      permissionApprovalRequiredCapability={permissionActionRequest?.approvalRequiredCapability}
      permissionShellReviewReason={pendingToolReviewForExecutionCapsule?.shellPermissionDecision?.reviewReason}
      permissionToolName={permissionActionRequest?.toolName}
      permissionTarget={permissionActionRequest?.target}
      permissionArgumentDisclosure={pendingToolArgumentDisclosure}
      status={capsuleStatusLabel}
      statusToneClass={getTurnStatusTone(capsuleControlTurnStatusKey || "awaiting_input")}
      language={language}
      themeMode={effectiveThemeMode}
      chatFontSize={resolvedChatFontSize}
      planTasks={shouldShowPinnedPlanTasks ? planTasks : []}
      planExecutionEvidenceLedger={shouldShowPinnedPlanTasks ? planExecutionEvidenceLedger : []}
      planStage={pinnedPlanTurn ? planStage : "idle"}
      executionSteps={shouldShowPinnedPlanTasks ? [] : capsuleControlExecutionSteps}
      progressMode={shouldShowPinnedPlanTasks ? "plan" : "execution"}
      isAwaitingChoice={false}
      replyOptions={[]}
      pendingRunDecision={null}
      activeDiffTask={pendingToolReviewForExecutionCapsule}
      pendingToolReview={pendingToolReviewForExecutionCapsule}
      canApprovePlan={false}
      autoApproveTools={autoApproveTools}
      onCancelTurn={pendingToolReviewForExecutionCapsule ? handleCancelPendingToolReview : onStopGeneration}
      onApprovePlan={approvePlan}
      onRejectPlan={rejectPlan}
      onRejectDiff={(identity) => rejectToolAction?.(identity.taskId, identity)}
      onApproveDiffOnce={(identity) => approvePendingReviewOnce(identity)}
      onApproveDiffSession={(identity) => approvePendingReviewForSession(identity)}
      onOpenDiff={() => openRightPanelTab("diff")}
    />
  ) : null;
  const intentDecisionControls = pendingRunDecision ? (
    <div
      ref={intentDecisionCapsuleRef}
      data-testid="intent-decision-checkpoint"
      className="pointer-events-auto chat-content-width overflow-y-auto rounded-2xl border border-[var(--surface-border)] bg-[var(--surface-elevated)] p-4 shadow-2xl"
    >
      <ExecutionCapsule
        isRunActive={false}
        title={pendingRunDecision.kind === "intent_confirmation"
          ? pendingRunDecision.title || (language === "zh" ? "意图待确认" : "Intent Confirmation")
          : language === "zh" ? "请选择下一步" : "Choose the next step"}
        status={language === "zh" ? "待选择" : "Awaiting choice"}
        statusToneClass={getTurnStatusTone("awaiting_input")}
        language={language}
        themeMode={effectiveThemeMode}
        chatFontSize={resolvedChatFontSize}
        planTasks={[]}
        planStage="idle"
        executionSteps={[]}
        progressMode="execution"
        isAwaitingChoice
        replyOptions={[]}
        pendingRunDecision={pendingRunDecision}
        canApprovePlan={false}
        autoApproveTools={autoApproveTools}
        onCancelTurn={onStopGeneration}
        onResolvePendingRunDecision={resolvePendingRunDecision}
        onDismissPendingRunDecision={dismissPendingRunDecision}
        onApprovePlan={approvePlan}
        onRejectPlan={rejectPlan}
        onOpenDiff={() => openRightPanelTab("diff")}
      />
    </div>
  ) : null;
  const hasExecutionCapsuleControls = !!executionCapsuleControls;
  const hasTranscript = groupedTurns.length > 0;
  const hasIntentDecisionCapsule = Boolean(intentDecisionControls);
  const showJumpToLatest = hasTranscript && !isAutoScroll;
  const capsuleAvailableHeight = `max(0px, calc(var(--chat-visible-height, 100dvh) - ${capsuleBottom} - 48px))`;

  const readingLiveTurn = !isAutoScroll && capsuleIsRunActive && !hasBlockingCapsuleAction && !currentTool;

  useLayoutEffect(() => {
    const area = chatAreaRef.current;
    const container = chatContainerRef.current;
    const composer = composerShellRef.current;
    if (!area || !container || !composer) return;

    const capsules = [mainCapsuleRef.current, intentDecisionCapsuleRef.current]
      .filter((capsule): capsule is HTMLDivElement => capsule !== null);
    const history = chatHistoryRef.current;
    const followTranscriptTail = (layoutChanged = false) => {
      if (!isAutoScroll || performance.now() < pauseAutoScrollUntilRef.current) return;
      if (getDistanceFromBottom(container.scrollTop, container.scrollHeight, container.clientHeight) <= 1) {
        lastScrollTopRef.current = container.scrollTop;
        return;
      }
      // Wheel and scrollbar input can land before React handles the scroll event.
      if (!layoutChanged && container.scrollTop < lastScrollTopRef.current - 2) return;
      container.scrollTop = container.scrollHeight;
      lastScrollTopRef.current = container.scrollTop;
    };
    const updateLayout = (resetAnchor = false) => {
      const { bottom } = container.getBoundingClientRect();
      const composerTop = composer.getBoundingClientRect().top;
      const viewport = { width: container.clientWidth, height: container.clientHeight };
      const previousViewport = chatViewportSizeRef.current;
      const viewportChanged = viewport.width !== previousViewport?.width || viewport.height !== previousViewport?.height;
      chatViewportSizeRef.current = viewport;
      area.style.setProperty("--chat-visible-height", `${viewport.height}px`);
      const composerInset = Math.max(0, bottom - composerTop);
      area.style.setProperty("--chat-composer-inset", `${composerInset}px`);

      // Capsule positions depend on the updated composer inset.
      const transcriptInset = Math.max(
        composerInset + TRANSCRIPT_COMPOSER_GAP_PX,
        ...capsules.map(capsule => bottom - capsule.getBoundingClientRect().top + CAPSULE_GAP_PX),
      );
      area.style.setProperty("--chat-bottom-inset", `${transcriptInset}px`);
      followTranscriptTail(resetAnchor || viewportChanged);
    };

    // Replacing the live capsule with a final reply can temporarily clamp
    // scrollTop. Re-anchor after measuring the new layout only if still following.
    updateLayout(true);
    let frame = 0;
    let needsLayout = false;
    let retainedHeight = 0;
    const resizeObserver = new ResizeObserver((entries) => {
      // Capture the live height before the final reply replaces the stream.
      // Defer writes so an observed ancestor never changes mid-delivery.
      if (readingLiveTurn && history && liveOutputRef.current) {
        const size = entries.find(entry => entry.target === history);
        if (size) retainedHeight = Math.max(retainedHeight, size.contentRect.height);
      }
      needsLayout ||= entries.some(entry => entry.target !== history);
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        if (history && retainedHeight && history.style.minHeight !== `${retainedHeight}px`) {
          history.style.minHeight = `${retainedHeight}px`;
        }
        if (needsLayout) updateLayout();
        else followTranscriptTail();
        needsLayout = false;
      });
    });
    for (const element of [container, history, composer, ...capsules]) {
      if (element) resizeObserver.observe(element);
    }
    return () => {
      resizeObserver.disconnect();
      if (readingLiveTurn) history?.style.removeProperty("min-height");
      window.cancelAnimationFrame(frame);
    };
  }, [hasIntentDecisionCapsule, hasTranscript, isAutoScroll, shouldShowMainCapsule, dockedCanvas,
    readingLiveTurn, activeSessionKey, capsuleActivityRunId, chatWidth]);

  return (
    <div
      ref={chatAreaRef}
      data-workbench-panel="chat"
      className="relative flex min-w-0 flex-1 flex-col bg-[#000000]"
      style={{ "--chat-content-width": chatWidth === "auto"
        ? `clamp(860px, ${AUTO_CHAT_WIDTH_PERCENT}cqi, 1680px)`
        : `max(560px, ${chatWidth}cqi)` } as React.CSSProperties}
    >
      <div className="main-conversation-header h-[48px] shrink-0 border-b border-[#27272a] bg-[#000000] px-4 flex items-center justify-between select-none" data-tauri-drag-region>
        <button data-testid="model-settings-button"
          title={config.activeProfile === "local" ? config.local.model || copy.modelUnselected : activeCloudModel || copy.modelUnselected}
          onClick={() => {
            setSettingsTab(config.activeProfile === "cloud" ? "cloud" : "local");
            setIsSettingsOpen(true);
          }}
          className="main-model-settings flex h-7 min-w-0 items-center gap-2 rounded-md border border-[#27272a] bg-[#09090b] px-2.5 py-1.5 text-xs font-medium text-[#e4e4e7] transition-colors hover:bg-[#18181b]">
          {config.activeProfile === "local" ? (
            <>
              <span className={`h-1.5 w-1.5 rounded-full ${isStreaming ? "bg-amber-400 shadow-[0_0_5px_#fbbf24] animate-pulse" : "bg-green-500 shadow-[0_0_5px_#22c55e]"}`} />
              <span className="main-model-provider truncate">{config.local.provider}</span>
            </>
          ) : (
            <>
              <IconCloud className="theme-text size-3 shrink-0" />
              <span className="main-model-provider truncate">{activeCloudServerName ? `${copy.cloudLabel} · ${activeCloudServerName}` : copy.cloudLabel}</span>
            </>
          )}
          <span className="max-w-64 truncate font-normal text-[var(--surface-text-muted)]">
            {(config.activeProfile === "local" ? config.local.model : activeCloudModel) || copy.modelUnselected}
          </span>
        </button>

        <div className="main-conversation-tools flex min-w-0 items-center gap-2 overflow-x-auto">

          {hasLivePlanWorkspaceContent && (
            <button
              data-testid="top-plan-panel-button"
              onClick={() => togglePanelTab("plan")}
              className={`flex h-7 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[6px] border border-[#27272a] bg-[#09090b] px-3 text-[10px] font-medium transition-colors ${showPlanPanel && rightPanelTab === "plan" ? "theme-subtle-bg" : "text-[#d4d4d8] hover:bg-[#18181b] hover:text-white"}`}
              title={copy.planLabel}
              aria-label={copy.planLabel}
            >
              <IconFileText className="h-3.5 w-3.5" />
              {copy.planLabel}
              {!showPlanPanel && <span className="theme-bg theme-glow ml-0.5 h-1.5 w-1.5 rounded-full" />}
            </button>
          )}

          {(subagentRuns.length > 0 || subagentDisposition || preferSubagents || rightPanelTab === "subagents") && (
            <button
              data-testid="top-subagents-panel-button"
              onClick={() => togglePanelTab("subagents")}
              className={`panel-tab-icon-button relative flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] transition-all duration-150 ${rightPanelTab === "subagents" ? "is-active" : ""}`}
              title={language === "zh" ? "子智能体" : "Subagents"}
              aria-label={language === "zh" ? "子智能体" : "Subagents"}
            >
              <IconSubagent className="h-3.5 w-3.5" />
              {subagentRuns.some((run) => isSubagentActiveStatus(run.status)) && rightPanelTab !== "subagents" && (
                <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[#60a5fa] shadow-[0_0_6px_rgba(96,165,250,0.8)]" />
              )}
            </button>
          )}

          <div className="flex shrink-0 items-center gap-1">
            <button
              onClick={() => togglePanelTab("terminal")}
              className={`panel-tab-icon-button flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] transition-all duration-150 ${showTerminal && rightPanelTab === "terminal" ? "is-active" : ""}`}
              title={t.terminal}
              aria-label={t.terminal}
            >
              <IconTerminal className="h-3.5 w-3.5" />
            </button>
            <button
              onClick={() => togglePanelTab("file")}
              disabled={!currentWorkspace}
              className={`panel-tab-icon-button flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] transition-all duration-150 disabled:cursor-not-allowed disabled:opacity-40 ${showFilePanel ? "is-active" : ""}`}
              title={language === "zh" ? "文件" : "Files"}
              aria-label={language === "zh" ? "文件" : "Files"}
            >
              <IconFolder className="h-3.5 w-3.5" />
            </button>
            <button
              onClick={() => togglePanelTab("diff")}
              className={`panel-tab-icon-button relative flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] transition-all duration-150 ${showDiff && rightPanelTab === "diff" ? "is-active" : ""}`}
              title={t.diff}
              aria-label={t.diff}
            >
              <IconDiff className="h-3.5 w-3.5" />
              {activeDiffTask && !showDiff && <span className="theme-bg absolute right-1 top-1 h-1.5 w-1.5 rounded-full" />}
            </button>
          </div>
        </div>
      </div>

      <div
        ref={chatContainerRef}
        onScroll={handleScroll}
        tabIndex={-1}
        data-testid="chat-scroll-container"
        className="chat-transcript min-h-0 flex-1 overflow-y-auto pt-5"
      >

        {!hasTranscript ? (
          (
            <div
              data-testid="chat-empty-state"
              className="flex h-full items-center justify-center select-none pointer-events-none"
            >
              <div className="flex items-center gap-[4px] opacity-20">
                <IconLogoM className="w-[72px] h-[72px] theme-text drop-shadow-[0_0_24px_var(--accent-subtle)]" />
                <span className="text-[#e4e4e7] text-[48px] font-black tracking-[0.3em] leading-none" style={{ fontFamily: 'var(--font-sans)' }}>
                  AIN
                </span>
              </div>
            </div>
          )
        ) : (
          <div ref={chatHistoryRef} className="main-conversation-body chat-content-width space-y-5">
            {forkedFrom && (
              <div data-testid="session-fork-banner" className="session-fork-banner">
                <IconFork aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                <span>{language === "en" ? "Forked from" : "分叉自"}</span>
                {forkSourceExists && onNavigateToForkSource ? (
                  <button
                    type="button"
                    data-testid="session-fork-banner-source"
                    onClick={onNavigateToForkSource}
                    className="session-fork-banner-link"
                  >
                    {forkedFrom.sourceTitle}
                  </button>
                ) : (
                  <>
                    <span className="font-medium text-[var(--surface-text)]">{forkedFrom.sourceTitle}</span>
                    <span data-testid="session-fork-banner-deleted" className="opacity-70">
                      {language === "en" ? "(deleted)" : "(已删除)"}
                    </span>
                  </>
                )}
                {forkedFrom.sourceTurnNumber ? (
                  <span>
                    · {language === "en" ? `Turn ${forkedFrom.sourceTurnNumber}` : `第 ${forkedFrom.sourceTurnNumber} 轮`}
                  </span>
                ) : null}
              </div>
            )}
            {onLoadOlderSessionHistory && (
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={() => {
                    if (olderHistoryLoadRef.current) return;
                    const el = chatContainerRef.current;
                    if (!el) return;
                    const previousScrollHeight = el.scrollHeight;
                    const previousScrollTop = el.scrollTop;
                    const load = {
                      preservePosition: getDistanceFromBottom(previousScrollTop, previousScrollHeight, el.clientHeight) > 1,
                    };
                    olderHistoryLoadRef.current = load;
                    if (load.preservePosition) setIsAutoScroll(false);
                    setOlderHistoryLoading(true);
                    Promise.resolve(onLoadOlderSessionHistory()).finally(() => {
                      window.requestAnimationFrame(() => {
                        if (olderHistoryLoadRef.current !== load) return;
                        olderHistoryLoadRef.current = null;
                        if (load.preservePosition && chatContainerRef.current === el) {
                          el.scrollTop = el.scrollHeight - previousScrollHeight + previousScrollTop;
                          lastScrollTopRef.current = el.scrollTop;
                        }
                        setOlderHistoryLoading(false);
                      });
                    });
                  }}
                  className="rounded-full border border-[#27272a] bg-[#09090b] px-3 py-1.5 text-[11px] text-[#a1a1aa] transition-colors hover:border-[var(--accent)] hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={olderHistoryLoading}
                >
                  {olderHistoryLoading
                    ? (language === "zh" ? "加载中..." : "Loading...")
                    : (language === "zh" ? "加载更早历史" : "Load Older History")}
                </button>
              </div>
            )}
            {groupedTurns.map((entry, index) => renderTurn(entry, index))}
            {dockedCanvas && <div
              className="canvas-result-dock" data-testid="agent-explanation-capsule"
              data-capsule-status="canvas" data-turn-id={lastCanvasBlock.turnId} data-session-key={activeSessionKey}
            >
              <CanvasAnswerCapsule key={visualKey} language={language} blocks={recentVisual.blocks}
                source={{ sessionKey: activeSessionKey, turnId: lastCanvasBlock.turnId, messageId: String(lastCanvasBlock.id) }}
                currentId={currentVisualId} onPage={selectVisualPage}
                onOpen={openVisual} onDismiss={() => setDismissedVisual(visualKey)} />
            </div>}
          </div>
        )}
        <div ref={endOfFlowRef} aria-hidden="true" data-testid="chat-transcript-end" />
        {hasTranscript && <div aria-hidden="true" style={{ height: "var(--chat-bottom-inset, 0px)" }} />}
      </div>

      {showJumpToLatest && (
        <button
          type="button"
          data-testid="chat-jump-to-latest"
          aria-label={copy.jumpToLatest}
          title={copy.jumpToLatest}
          onClick={jumpToLatest}
          className="absolute right-3 z-20 grid size-8 cursor-pointer place-items-center rounded-full border border-[var(--surface-border)] bg-[var(--surface-elevated)] text-[var(--surface-text-muted)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--surface-3)] hover:text-[var(--surface-text-strong)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
          style={{ bottom: "min(var(--chat-bottom-inset, 0px), calc(var(--chat-visible-height, 100dvh) - 40px))" }}
        >
          <IconArrowUp aria-hidden="true" className="size-4 rotate-180" />
        </button>
      )}

      {/* Execution capsule */}
      {intentDecisionControls && (
        <div
          className="pointer-events-none absolute chat-overlay-inset z-40 flex justify-center"
          style={{ bottom: capsuleBottom, maxHeight: capsuleAvailableHeight }}
        >
          {intentDecisionControls}
        </div>
      )}
      {shouldShowMainCapsule && (
        <div
          className="pointer-events-none absolute chat-overlay-inset z-30 flex flex-col"
          style={{
            bottom: capsuleBottom,
            "--capsule-available-height": capsuleAvailableHeight,
            maxHeight: "var(--capsule-available-height)",
            alignItems: isCapsuleCollapsed ? "flex-start" : "center",
          } as React.CSSProperties}
        >
          {showProgressPopover && !isCapsuleCollapsed && (
            <CapsuleActivityPopover
              dialogRef={popoverRef}
              closeRef={runStatusCloseButtonRef}
              onClose={() => setCapsulePopover(null)}
              language={language}
              history={capsuleFeedbackHistory}
              activity={compactPlanActivity && requestStage ? capsuleActivityLine : undefined}
            />
          )}
          {showTasksPopover && !isCapsuleCollapsed && (
            <div
              ref={tasksPopoverRef}
              data-testid="tasks-progress-popover"
              className={`pointer-events-auto mb-3 w-full max-w-xl rounded-2xl border p-4 backdrop-blur-md text-left transition-all duration-200 ${
                isLightThemeMode
                  ? "border-[#d4d4d8] bg-white/95 shadow-[0_12px_40px_rgba(0,0,0,0.12)] text-[#18181b]"
                  : isBlackThemeMode
                  ? "border-[#202026] bg-[#030304]/95 shadow-[0_12px_40px_rgba(0,0,0,0.95)] text-[#e7e7ea]"
                  : "border-[var(--accent-subtle-border)] bg-[rgba(9,9,11,0.95)] shadow-[0_12px_40px_rgba(0,0,0,0.85)] text-[#e4e4e7]"
              }`}
              style={{
                fontSize: `${Math.max(11, resolvedChatFontSize - 1)}px`,
              }}
            >
              <div className={`flex items-center justify-between border-b pb-2 mb-2 ${
                isLightThemeMode ? "border-[#e4e4e7]" : "border-[rgba(255,255,255,0.08)]"
              }`}>
                <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--accent-light)] font-semibold">
                  {copy.taskTracking}
                </span>
                <button
                  type="button"
                  onClick={() => setCapsulePopover(null)}
                  className={`rounded p-1 transition-colors ${
                    isLightThemeMode
                      ? "text-[#71717a] hover:bg-[#f4f4f5] hover:text-[#18181b]"
                      : "text-[#71717a] hover:bg-[rgba(255,255,255,0.06)] hover:text-white"
                  }`}
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>

              {!capsuleHasTasks ? (
                <div className="py-6 text-center text-[#71717a] italic">
                  {copy.noTasks}
                </div>
              ) : (
                <div className="max-h-[220px] overflow-y-auto space-y-2 pr-1">
                  {(() => {
                    const taskRowClass = isLightThemeMode
                      ? "border-[rgba(15,23,42,0.10)] bg-[rgba(255,255,255,0.68)]"
                      : isBlackThemeMode
                      ? "border-[#202026] bg-[#030304]"
                      : "border-[#202026] bg-[#09090b]";
                    const currentTaskRowClass = `${taskRowClass} ring-2 ring-inset ring-[color-mix(in_srgb,var(--accent)_72%,transparent)]`;

                    return capsuleProgressItems.map((task, index) => {
                      const isCurrentPlanTask = capsuleProgressMode === "plan" && task.id === currentPlanTaskId && !task.complete;
                      return (
                        <div
                          key={`${task.id}-${index}`}
                          data-task-id={task.id}
                          data-task-status={task.status}
                          data-testid={isCurrentPlanTask ? "execution-capsule-current-plan-task" : undefined}
                          className={`flex items-start gap-3 rounded-xl border px-3 py-2 transition-colors ${
                            isCurrentPlanTask ? currentTaskRowClass : taskRowClass
                          }`}
                        >
                          <StudioHexCheckbox
                            status={task.complete ? "completed" : task.status}
                            size="sm"
                            className="mt-1"
                          />
                          <div className={`min-w-0 flex-1 text-[12px] leading-6 ${isLightThemeMode ? "text-[#18181b]" : "text-[#f5f5f5]"}`}>
                            <div className="flex items-start gap-2">
                              <span className="mt-[2px] shrink-0 text-[12px] font-medium">{index + 1}.</span>
                              <div className="min-w-0 flex-1 [&_.markdown-body]:text-[12px] [&_.markdown-body]:leading-6 [&_.markdown-body_p]:mb-0 [&_.markdown-body_p]:text-inherit [&_.markdown-body_strong]:text-inherit [&_.markdown-body_code]:align-baseline">
                                <MarkdownRenderer content={task.text} baseFontSize={12} linkWorkspaceFiles />
                                {capsuleProgressMode === "execution" && turnTaskStateLabel(task.status, language) && (
                                  <span className="task-state-label text-[11px]">
                                    {turnTaskStateLabel(task.status, language)}
                                  </span>
                                )}
                                {"statusReason" in task && task.statusReason && (
                                  <div className="task-reason text-[11px] leading-4">{task.statusReason}</div>
                                )}
                                {capsuleProgressMode === "plan" && task.validationStatus !== "none" && !task.complete && (
                                  <div className={`mt-1 text-[10px] leading-4 ${
                                    task.validationStatus === "user" ? "text-[#fbbf24]" : "text-[#93c5fd]"
                                  }`}>
                                    {task.validationStatus === "user" ? copy.userValidation : copy.autoValidation}
                                  </div>
                                )}
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    });
                  })()}
                </div>
              )}
            </div>
          )}

          {(() => {
            const hasTypedCapsuleControls = hasExecutionCapsuleControls || !!planReviewCapsuleControls || !!userChoiceCapsuleControls;
            return (
              <div
                ref={mainCapsuleRef}
                data-testid="agent-explanation-capsule"
                data-capsule-status={capsuleStatusProjection.kind}
                data-guidance-source={capsuleGuidanceSource}
                data-guidance-updated-at={(currentTool || currentModelRequest)?.startedAt}
                data-activity-kind={capsuleActivityKind}
                data-action-kind={planReviewActionRequest?.kind || userChoiceActionRequest?.kind || permissionActionRequest?.kind || undefined}
                data-session-key={planReviewActionRequest?.sessionKey || userChoiceActionRequest?.sessionKey || permissionActionRequest?.sessionKey || activeSessionKey || undefined}
                data-turn-id={planReviewActionRequest?.turnId || userChoiceActionRequest?.turnId || permissionActionRequest?.turnId || capsuleTurn?.id || undefined}
                data-run-id={planReviewActionRequest?.runId || userChoiceActionRequest?.runId || permissionActionRequest?.runId || capsuleActiveRunId || undefined}
                data-request-id={planReviewActionRequest?.requestId || userChoiceActionRequest?.requestId || permissionActionRequest?.requestId || undefined}
                data-plan-revision={planReviewActionRequest ? String(planReviewActionRequest.planRevision) : undefined}
                data-artifact-hash={planReviewActionRequest?.artifactHash || undefined}
                className={`agent-explanation-capsule ${isCapsuleCollapsed ? "collapsed-ring cursor-pointer" : `chat-content-width min-h-0 flex flex-col !items-start !justify-start !rounded-2xl ${hasTypedCapsuleControls ? "!p-4" : "!p-5"}`}`}
                style={{
                  fontSize: `${Math.max(11, resolvedChatFontSize - 1)}px`,
                  lineHeight: `${Math.max(16, Math.round((resolvedChatFontSize - 1) * 1.5))}px`,
                  // The inner scroll container is the sole overflow owner.
                  // Keeping a second scrollbar on the Capsule shell produced
                  // the thick right-side rail even for a one-line status.
                  overflow: "hidden",
                }}
                onClick={isCapsuleCollapsed ? () => setIsCapsuleCollapsed(false) : undefined}
                title={isCapsuleCollapsed ? (language === "zh" ? "点击展开" : "Click to expand") : undefined}
              >
                {!planReviewCapsuleControls && <div
                  aria-hidden="true"
                  className="capsule-rotate-beam"
                  data-testid="capsule-rotate-beam"
                />}
                {isCapsuleCollapsed ? (
                  <div
                    className={`flex items-center justify-center w-full h-full ${"animate-pulse"}`}
                  >
                    {<IconLogoM className="h-5 w-5 theme-text pointer-events-none" />}
                  </div>
                ) : (
                  <div className="agent-explanation-scroll-container">
                    <div className="relative z-10 flex w-full flex-col items-start gap-3">
                      {planReviewCapsuleControls || <div className="flex items-start w-full justify-between">
                        <div className="flex items-start min-w-0 flex-1">
                          <button
                            ref={mButtonRef}
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setCapsulePopover(showProgressPopover ? null : "progress");
                            }}
                            aria-expanded={showProgressPopover}
                            aria-haspopup="dialog"
                            aria-controls="run-status-popover"
                            aria-label={language === "zh" ? "查看模型反馈历史" : "View model feedback history"}
                            className="mt-0.5 shrink-0 mr-2.5 flex items-center justify-center h-6 w-6 rounded-full border border-[var(--accent-subtle-border)] bg-[var(--accent-subtle)] group hover:bg-[var(--accent)] hover:border-transparent active:scale-95 transition-all cursor-pointer"
                            title={language === "zh" ? "查看模型反馈历史" : "View model feedback history"}
                          >
                            <IconLogoM className="h-3.5 w-3.5 text-[var(--accent-light)] group-hover:text-[var(--accent-contrast)] pointer-events-none transition-colors" />
                          </button>
                          <div className="min-w-0 flex-1 text-left">
                            <div data-testid={!capsuleDisplay.primaryFeedback && ["action", "status"].includes(capsuleActivityKind) ? "capsule-status-label" : "capsule-guidance-label"}
                              className="min-w-0 text-[var(--surface-text-strong)]">
                              {systemPermission
                                ? <SystemPermissionNotice area={systemPermission} language={language} />
                                : <CapsuleActivityText line={inlineCapsuleActivity} feedback={capsuleDisplay.primaryFeedback} language={language} announce compact={compactPlanActivity} />}
                            </div>
                            {showUnityFragmentNotice && (
                              <p role="status" data-testid="capsule-unity-fragment" className="mt-1 text-[11px] text-[var(--surface-text-muted)]">
                                {language === "zh"
                                  ? "缺少完整 Unity 工程，无法运行 Unity 编译。"
                                  : "Unity compilation is unavailable because this workspace lacks a complete Unity project."}
                              </p>
                            )}
                          </div>
                        </div>

                        {capsuleHasTasks && (
                          <button
                            ref={tasksButtonRef}
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setCapsulePopover(showTasksPopover ? null : "tasks");
                            }}
                            title={language === "zh" ? "任务跟踪" : "Task Tracking"}
                            className="shrink-0 ml-3 flex items-center justify-center p-1.5 rounded-md border border-[var(--accent-subtle-border)] bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] text-[var(--accent-light)] transition-all hover:bg-[var(--accent)] hover:text-[#ffffff] hover:border-transparent active:scale-95 cursor-pointer"
                          >
                            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
                            </svg>
                          </button>
                        )}

                        {!systemPermission && !planReviewActionRequest && !userChoiceActionRequest && (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              setIsCapsuleCollapsed(true);
                            }}
                            title={language === "zh" ? "隐藏" : "Hide"}
                            className="shrink-0 ml-3 flex items-center justify-center p-1.5 rounded-md border border-[var(--accent-subtle-border)] bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] text-[var(--accent-light)] transition-all hover:bg-[var(--accent)] hover:text-[#ffffff] hover:border-transparent active:scale-95 cursor-pointer"
                          >
                            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 01-1.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                            </svg>
                          </button>
                        )}
                      </div>}

                      {(preparingCanvas || (capsuleIsRunActive && publicCommentary !== rawCommentary)) && !hasTypedCapsuleControls && <div className="canvas-live-hint" role="status">
                        <IconCanvas className="size-4" />{language === "zh" ? "正在准备画布…" : "Preparing Canvas…"}
                      </div>}
                      {userChoiceCapsuleControls && (
                        <div className={`w-full border-t pt-3 ${
                          isLightThemeMode ? "border-[#e4e4e7]" : "border-[#27272a]/60"
                        }`}>
                          {userChoiceCapsuleControls}
                        </div>
                      )}

                      {hasExecutionCapsuleControls && (
                        <div className={`w-full border-t pt-3 ${
                          isLightThemeMode ? "border-[#e4e4e7]" : "border-[#27272a]/60"
                        }`}>
                          {executionCapsuleControls}
                        </div>
                      )}

                    </div>
                  </div>
                )}
              </div>
            );
          })()}
        </div>
      )}

      <Composer
        contextMentions={contextMentions}
        setContextMentions={setContextMentions}
        attachedFiles={attachedFiles}
        setAttachedFiles={setAttachedFiles}
        onAttachFile={onAttachFile}

        currentWorkspace={currentWorkspace}
        t={t}
        activeDiffTask={activeDiffTask}
        handleAcceptInline={handleAcceptInline}
        handleRejectInline={handleRejectInline}
        setShowDiff={setShowDiff}
        onSendMessage={onSendMessage}
        onOpenSkills={onOpenSkills}
        isStreaming={isStreaming}
        isRunActive={composerRunActive}
        turnIngressMode={composerTurnIngress.mode}
        guidanceTarget={composerTurnIngress.guidanceTarget}
        runtimeV2Guidance={composerTurnIngress.runtimeV2Guidance}
        restoreDraftRef={restoreComposerDraft}
        guidancePending={composerTurnIngress.guidancePending}
        onStopGeneration={onStopGeneration}
        autoApproveTools={autoApproveTools}
        onToggleAutoApprove={onToggleAutoApprove}
        preferSubagents={preferSubagents}
        onTogglePreferSubagents={onTogglePreferSubagents}
        activeSessionKey={activeSessionKey}
        composerShellRef={composerShellRef}
        chatFontSize={resolvedChatFontSize}
        canvasDraft={canvasDraft}
      />
      <UserImagePreviewModal
        item={previewImageItem}
        onClose={() => setPreviewImageItem(null)}
      />
      {approvalDialogRequest && isApprovalDialogCurrent && reviewDialogBinding && (
        <PlanApprovalDialog request={approvalDialogRequest} markdown={reviewDialogBinding.markdown} language={language}
          key={JSON.stringify([approvalDialogRequest.sessionKey, approvalDialogRequest.turnId, approvalDialogRequest.requestId,
            approvalDialogRequest.planRevision, approvalDialogRequest.artifactHash])}
          initiallyCollaborating={conversationTurns.find(t => t.id === approvalDialogRequest.turnId)?.collaboration?.state === "active"}
          onClose={() => setApprovalDialogRequest(null)}
          onApprove={(request, collaborate) => approvePlan(undefined, request, collaborate)} />
      )}
    </div>
  );
}
