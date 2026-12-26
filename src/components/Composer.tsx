// @ts-nocheck
import { isQueuedChatGuidanceEligible, isQueuedWorkspaceGuidanceEligible } from "../store/workspaceGuidance";
import { parseCollaborationCommand, resolveComposerSubmissionText } from "../store/workspaceComposerIntentAdmission";
import { activeCollaboration } from "../lib/sessionCollaboration";
import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo, useSyncExternalStore } from "react";
import { IconAt, IconBook, IconFile, IconClose, IconArrowUp, IconPlus, IconCode, IconSearch, IconStop, IconZap, IconGlobe, IconSubagent, IconGauge, IconCircleHelp } from "./Icons";
import ComposerEngineManual from "./ComposerEngineManual";
import ComposerPermissions from "./ComposerPermissions";
import ComposerReasoningMenu from "./ComposerReasoningMenu";
import ComposerSkillPicker, { skillPickerListId, skillPickerOptionId } from "./ComposerSkillPicker";
import MainOnboardingPanel from "./MainOnboardingPanel";
import OmlxSsdCacheSection from "./OmlxSsdCacheSection";
import "./ComposerUsagePopover.css";
import ProjectInitReviewModal from "./ProjectInitReviewModal";
import { isOmlxLocalProvider } from "../lib/omlxSsdCache";
import KnowledgePicker from "./KnowledgePicker";
import { getKnowledgePickerSession, applyKnowledgePickerSelection } from "../lib/knowledgePicker";
import { knowledgeReferenceIdentity, type KnowledgeReference } from "../lib/knowledgeReferences";
import { GLOBAL_CHAT_KEY, resolveSessionRuntimeKey, resolveSessionWorkspaceKey } from "../lib/sessionTypes";
import { getLiveTurnProviderUsage, selectUsageTurnId, subscribeTurnProviderUsage, summarizeTurnProviderUsage } from "../lib/providerTokenUsage";
import ToggleSwitch from "./ToggleSwitch";
import type { ProjectInitReviewPhase } from "./ProjectInitReviewModal";
import { getAllWorkspaceFiles, fuzzyFilterFiles } from "../utils/fsUtils";
import { compressImage, getImageFilesFromClipboard, processImageFile } from "../utils/imageUtils";
import { estimateAgentMessagesTokens, estimateDraftTokens } from "../lib/tokenEstimation";
import { ingestAttachmentBytes } from "../lib/ipc";
import { useAppStore } from "../store/useAppStore";
import { getPendingSessionCancellation } from "../store/sessionCancellationBarrier";
import { useEffectiveThemeMode } from "./useThemePalette";
import { createWorkspaceFileIndexController } from "../lib/workspaceFileIndex";
import {
  DEFAULT_BUILTIN_AGGREGATE_ENGINES,
  ENABLED_EXTERNAL_WEB_SEARCH_ADAPTERS,
  FOLLOW_DEFAULT_WEB_SEARCH_SELECTION,
  formatWebSearchProviderName,
  normalizeWebSearchAppConfig,
  resolveSessionWebSearchPreview,
} from "../lib/networkRead";
import { getIntentPolicy, getMainIntentShortcuts, getRunIntentCategoryLabel, getRunIntentLabel, parseMainDebugShortcut, parseMainIntentShortcutForMode, resolveComposerIntentSuggestion } from "../lib/runIntent";import {
  classifyAttachment,
  createAttachedFileDescriptor,
  attachmentIdentity,
  getNativeFilePath,
  mergeAttachedFiles,
  normalizeAttachedFile,
} from "../lib/attachments";
import type { CanonicalRunIdentity } from "../lib/turnRuntimeContract";
import type { TurnIngressMode } from "../lib/turnIngress";
import {
  commitProjectInitPreview,
  parseProjectInitCommand,
  buildProjectRulesPreview,
  updateProjectRulesPreview,
} from "../lib/projectInit";
import { GRILL_ME_COMMAND, GRILL_ME_COMMAND_ALIASES, parseGrillMeCommand } from "../lib/grillMe";
import type { ProjectInitPreview } from "../lib/projectInit";
import { projectInitIpcIo } from "../lib/projectInitIpc";
import {
  filterSkillPickerCandidates,
  getSkillPickerSession,
  loadSkillPickerCandidates,
  removeSkillPickerToken,
  type SkillPickerCandidate,
} from "../lib/skillPicker";
import { decodeSkillDraft, displaySkillMentions, encodeSkillDraft } from "../lib/skillMentions";
import type { CanvasDraftRequest } from "../lib/canvasBoard";
import { CANVAS_FILE_REFERENCE_ID_PREFIX } from "../lib/canvasFileReference";
import { resolveWorkspaceFileDrag, WORKSPACE_FILE_MIME } from "../lib/workspaceFileDrag";
import { readCanvasImage } from "../lib/canvasStorage";
import { MAX_TURN_IMAGE_PARTS } from "../lib/visualContext";

export const COMPOSER_BOTTOM_EXTENSION_PX = 6;

// ── ContextRing SVG Component ──────────────────────────────────────────

function ContextRing({ percentage, themeMode }: { percentage: number; themeMode: "light" | "dark" | "black" }) {
  const r = 6;
  const circumference = 2 * Math.PI * r;
  const offset = circumference * (1 - Math.min(percentage, 100) / 100);
  const isLightTheme = themeMode === "light";
  const isBlackTheme = themeMode === "black";

  let stroke = isLightTheme ? "var(--accent)" : isBlackTheme ? "#c4c4cc" : "#a1a1aa";
  if (percentage > 90) stroke = isLightTheme ? "#dc2626" : "#ef4444";
  else if (percentage >= 75) stroke = isLightTheme ? "#b45309" : "#eab308";

  return (
    <svg viewBox="0 0 16 16" className="h-4 w-4" aria-hidden="true">
      <circle cx="8" cy="8" r={r} stroke="var(--surface-text-subtle)" strokeOpacity="0.85" strokeWidth="2" fill="none" />
      <circle
        cx="8" cy="8" r={r}
        stroke={stroke}
        strokeWidth="2"
        fill="none"
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        strokeLinecap="round"
        transform="rotate(-90 8 8)"
        className="transition-all duration-300"
      />
    </svg>
  );
}

function getSlashSession(value: string, cursorPos: number): { anchor: number; query: string } | null {
  const beforeCursor = value.slice(0, cursorPos);
  const slashIndex = beforeCursor.lastIndexOf("/");
  if (slashIndex < 0) return null;

  const charBefore = slashIndex > 0 ? beforeCursor[slashIndex - 1] : " ";
  if (!/[\s\n]/.test(charBefore)) return null;

  const query = beforeCursor.slice(slashIndex + 1);
  if (/[\s\n]/.test(query)) return null;
  return { anchor: slashIndex, query };
}

function removeSlashSessionToken(value: string, anchor: number, query: string): string {
  if (anchor < 0 || value[anchor] !== "/") return value;
  return value.slice(0, anchor) + value.slice(anchor + 1 + query.length);
}

const workspaceFileIndexController = createWorkspaceFileIndexController(
  (workspacePath: string) => getAllWorkspaceFiles(workspacePath),
  { maxEntries: 8 },
);

export default function Composer({
  contextMentions,
  setContextMentions,
  attachedFiles,
  setAttachedFiles,
  onAttachFile,
  currentWorkspace,
  t,
  activeDiffTask,
  handleAcceptInline,
  handleRejectInline,
  setShowDiff,
  onSendMessage,
  isStreaming = false,
  isRunActive,
  turnIngressMode,
  guidanceTarget,
  runtimeV2Guidance = false,
  guidancePending = false,
  restoreDraftRef,
  onStopGeneration,
  autoApproveTools,
  onToggleAutoApprove,
  preferSubagents,
  onTogglePreferSubagents,
  composerShellRef,
  activeSessionKey,
  chatFontSize,
  onOpenSkills,
  canvasDraft,
}) {
  // ── Mention (file search) state ──
  const [showMentionMenu, setShowMentionMenu] = useState(false);
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionResults, setMentionResults] = useState<string[]>([]);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [showSlashMenu, setShowSlashMenu] = useState(false);
  const [slashQuery, setSlashQuery] = useState("");
  const [highlightedSlashIndex, setHighlightedSlashIndex] = useState(0);
  const [showSkillMenu, setShowSkillMenu] = useState(false);
  const [knowledgeSession, setKnowledgeSession] = useState(null);
  const [knowledgeReferences, setKnowledgeReferences] = useState<readonly KnowledgeReference[]>([]);
  const knowledgePickerRef = useRef(null);
  const knowledgeSessionEpoch = useAppStore(state => state.sessionsByWorkspace[resolveSessionWorkspaceKey(currentWorkspace)]
    ?.find(session => session.id === state.currentSessionId)?.planLifecycleEpoch ||
    (state.planLifecycle?.sessionKey === activeSessionKey ? state.planLifecycle.sessionEpoch : "draft"));
  const knowledgeOwnerKey = `${currentWorkspace || "global"}:${activeSessionKey || "draft"}:${knowledgeSessionEpoch}`;
  const knowledgeOwnerRef = useRef(knowledgeOwnerKey);
  knowledgeOwnerRef.current = knowledgeOwnerKey;
  useEffect(() => {
    setKnowledgeSession(null); setKnowledgeReferences([]);
    projectInitRequestIdRef.current++;
    setProjectInitReview(null);
  }, [knowledgeOwnerKey]);
  const [skillSession, setSkillSession] = useState<{ anchor: number; query: string } | null>(null);
  const [skillCandidates, setSkillCandidates] = useState<SkillPickerCandidate[]>([]);
  const [highlightedSkillIndex, setHighlightedSkillIndex] = useState(0);
  const [isSkillsLoading, setIsSkillsLoading] = useState(false);
  const [skillPickerError, setSkillPickerError] = useState(false);
  const [showMainOnboarding, setShowMainOnboarding] = useState(false);
  const [showReasoningMenu, setShowReasoningMenu] = useState(false);
  const [projectInitReview, setProjectInitReview] = useState<{
    phase: ProjectInitReviewPhase;
    preview: ProjectInitPreview | null;
    errorMessage: string | null;
    commandText: string;
    workspace: string;
    documentRef?: import("../lib/planDocuments").PlanDocumentRef;
  } | null>(null);
  const [showWebSearchPanel, setShowWebSearchPanel] = useState(false);
  const [isUsageHovered, setIsUsageHovered] = useState(false);
  const [isUsageFocused, setIsUsageFocused] = useState(false);
  const [isUsagePinned, setIsUsagePinned] = useState(false);
  const [usageDismissed, setUsageDismissed] = useState(false);
  const [usageOwnerProfile, setUsageOwnerProfile] = useState<"local" | "cloud">("local");
  const [isOmlxCacheConfirming, setIsOmlxCacheConfirming] = useState(false);
  const [isOmlxCacheClearing, setIsOmlxCacheClearing] = useState(false);
  const [allFiles, setAllFiles] = useState<string[]>([]);
  const [isFilesLoading, setIsFilesLoading] = useState(false);
  const [isSubmitPending, setIsSubmitPending] = useState(false);
  const [dismissedSuggestedIntentKey, setDismissedSuggestedIntentKey] = useState<string | null>(null);

  // Tracks the position of the @ that triggered the current mention session
  const mentionAnchorRef = useRef(-1);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const mentionDropRef = useRef<HTMLDivElement>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const skillMenuRef = useRef<HTMLDivElement>(null);
  const skillMenuOpenRef = useRef(false);
  const skillLoadRequestIdRef = useRef(0);
  const skillLoadOwnerRef = useRef(null);
  const webSearchPanelRef = useRef<HTMLDivElement>(null);
  const webSearchToggleRef = useRef<HTMLButtonElement>(null);
  const usageRef = useRef<HTMLDivElement>(null);
  const usageTriggerRef = useRef<HTMLButtonElement>(null);
  const suppressNextUsageFocusRef = useRef(false);
  const omlxClearButtonRef = useRef<HTMLButtonElement>(null);
  const omlxFocusTransitionRef = useRef(false);
  const beginOmlxFocusTransition = useCallback(() => {
    omlxFocusTransitionRef.current = true;
    requestAnimationFrame(() => {
      omlxFocusTransitionRef.current = false;
    });
  }, []);
  const helpButtonRef = useRef<HTMLButtonElement>(null);
  const slashAnchorRef = useRef(-1);
  const slashSelectionCaretRef = useRef<number | null>(null);
  const submitPendingRef = useRef(false);
  const isComposingRef = useRef(false);
  const compositionEndedAtRef = useRef(0);
  const mentionLoadRequestIdRef = useRef(0);
  const projectInitRequestIdRef = useRef(0);
  const projectInitCommitPendingRef = useRef(false);

  // ── Image paste/drop state (local to avoid large base64 in global store) ──
  const [pendingImages, setPendingImages] = useState<string[]>([]);
  const appliedCanvasDraft = useRef<string | null>(null);
  const canvasPrompt = useRef("");
  const canvasImageRefs = useRef<string[]>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);

  // ── Context usage estimation ──
  const agentMessages = useAppStore((s) => s.agentMessages);
  const activeProfile = useAppStore((s) => s.config.activeProfile);
  const themeMode = useEffectiveThemeMode();
  const contextLimit = useAppStore((s) => s.config.local.contextLimit);
  const localProvider = useAppStore((s) => s.config.local.provider);
  const localEndpoint = useAppStore((s) => s.config.local.endpoint);
  const localApiKey = useAppStore((s) => s.config.local.apiKey);
  const language = useAppStore((s) => s.config.language);
  const usageSessionKey = useAppStore((s) => resolveSessionRuntimeKey(s.currentWorkspace, s.currentSessionId));
  const usageTurnId = useAppStore(selectUsageTurnId);
  const usageCheckpoint = useAppStore((s) => usageTurnId ? s.runtimeV2Checkpoints[usageTurnId] : undefined);
  const usageOwner = useMemo(() => usageSessionKey && usageTurnId
    ? { sessionKey: usageSessionKey, turnId: usageTurnId } : null, [usageSessionKey, usageTurnId]);
  const getUsageSnapshot = useCallback(() => getLiveTurnProviderUsage(usageOwner), [usageOwner]);
  const liveUsage = useSyncExternalStore(subscribeTurnProviderUsage, getUsageSnapshot);
  const apiUsage = useMemo(() => summarizeTurnProviderUsage(usageOwner, liveUsage, usageCheckpoint),
    [usageOwner, liveUsage, usageCheckpoint]);
  const storeInput = useAppStore((s) => s.input);
  const setStoreInput = useAppStore((s) => s.setInput);
  const workspaceContentVersion = useAppStore((s) => s.workspaceContentVersion);
  const bumpWorkspaceContentVersion = useAppStore((s) => s.bumpWorkspaceContentVersion);
  const refreshInstructionAndHookState = useAppStore((s) => s.refreshInstructionAndHookState);
  const skills = useAppStore((s) => s.skills);
  const externalSkillSelections = useAppStore((s) => s.externalSkillSelections);
  const externalSkillSources = useAppStore((s) => s.externalSkillSources);
  const isPlanApproved = useAppStore((s) => s.isPlanApproved);
  const planTasks = useAppStore((s) => s.planTasks);
  const planStage = useAppStore((s) => s.planStage);
  const queuedUserMessage = useAppStore((s) => s.queuedUserMessage);
  const activeGuidance = useAppStore((s) => s.activeGuidance);
  const rulesDraftReview = useAppStore((s) => s.rulesDraftReview);
  const workspaceTurnQueue = useAppStore((s) => s.workspaceTurnQueue);
  const clearActiveGuidance = useAppStore((s) => s.clearActiveGuidance);
  const lockedComposerIntent = useAppStore((s) => s.lockedComposerIntent);
  const setLockedComposerIntent = useAppStore((s) => s.setLockedComposerIntent);
  const selectedCommand = useAppStore((s) => s.lockedComposerCommand);
  const setLockedComposerCommand = useAppStore((s) => s.setLockedComposerCommand);
  const webSearchEnabled = useAppStore((s) => s.webSearchEnabled);
  const webSearchProvider = useAppStore((s) => s.webSearchProvider);
  const webSearchSelection = useAppStore((s) => s.webSearchSelection);
  const webSearchServiceStatus = useAppStore((s) => s.webSearchServiceStatus);
  const webSearchAppConfig = useAppStore((s) => s.config?.webSearch);
  const setWebSearchEnabled = useAppStore((s) => s.setWebSearchEnabled);
  const setWebSearchProvider = useAppStore((s) => s.setWebSearchProvider);
  const setWebSearchSelection = useAppStore((s) => s.setWebSearchSelection);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const setIsSettingsOpen = useAppStore((s) => s.setIsSettingsOpen);
  const [encodedDraft, setEncodedDraft] = useState(storeInput || "");
  const { text: draftInput, skills: draftSkills } = useMemo(() => decodeSkillDraft(encodedDraft || ""), [encodedDraft]);
  const setDraftInput = useCallback((update) => setEncodedDraft((current) => {
    const draft = decodeSkillDraft(current || "");
    return encodeSkillDraft(typeof update === "function" ? update(draft.text) : update, draft.skills);
  }), []);
  useLayoutEffect(() => {
    const caret = slashSelectionCaretRef.current;
    if (caret === null) return;
    slashSelectionCaretRef.current = null;
    const textarea = textareaRef.current;
    textarea?.focus();
    textarea?.setSelectionRange(caret, caret);
  }, [draftInput]);
  const [draftOwnerKey, setDraftOwnerKey] = useState(knowledgeOwnerKey);
  const skillChips = draftOwnerKey === knowledgeOwnerKey ? draftSkills : [];
  const lastSyncedStoreInput = useRef(storeInput);
  const [debouncedInput, setDebouncedInput] = useState(draftInput);
  const mainIntentShortcuts = useMemo(
    () => getMainIntentShortcuts(language === "en" ? "en" : "zh", { mainModeKey: "main_mode" }),
    [language],
  );
  const isLightTheme = themeMode === "light";
  const isChatComposer = resolveSessionWorkspaceKey(currentWorkspace) === GLOBAL_CHAT_KEY;
  const composerCanStop = typeof isRunActive === "boolean" ? isRunActive : isStreaming;
  const resolvedTurnIngressMode: TurnIngressMode = turnIngressMode || (
    composerCanStop ? "guidance_or_queue" : "submit"
  );
  // An open owner includes a paused review owner. Only composerCanStop means
  // that a live process can be canceled from this surface.
  const composerRunActive = resolvedTurnIngressMode !== "submit";
  const currentCollaboration = useAppStore(s => activeCollaboration(s, s.currentTurnId ?? undefined));
  const collaborationRunning = !!currentCollaboration && composerRunActive && !isChatComposer;
  const collaborationSelected = !isChatComposer && (selectedCommand?.mode === "collaborate" ||
    parseCollaborationCommand(draftInput) !== null);
  const composerGuidanceAvailable = resolvedTurnIngressMode === "guidance_or_queue" &&
    !!(guidanceTarget as CanonicalRunIdentity | null | undefined);
  const isComposerSubmitting = isSubmitPending;
  const resolvedComposerFontSize = Math.min(20, Math.max(10, Number(chatFontSize ?? useAppStore.getState().config.chatFontSize) || 13));
  const mainIntentSearchLabel = slashQuery
    ? (language === "en" ? `Shortcut: ${slashQuery}` : `快捷入口：${slashQuery}`)
    : (language === "en" ? "Use /plan or /rules; select reference material with #" : "使用 /计划、/规则；输入 # 选择参考资料");
  const mainIntentEmptyLabel = language === "en" ? "No matching commands" : "没有匹配的命令";
  const mainIntentHint = language === "en"
    ? "Use natural language for direct execution; shortcuts are optional."
    : "直接用自然语言下达执行任务；快捷入口是可选的。";
  const mentionSearchLabel = mentionQuery
    ? (language === "en" ? `Search: ${mentionQuery}` : `搜索：${mentionQuery}`)
    : (language === "en" ? "Type to search files..." : "输入关键词搜索文件...");
  const filesLoadingLabel = language === "en" ? "Loading..." : "加载中...";
  const fileCountLabel = language === "en" ? `${allFiles.length} files` : `${allFiles.length} 文件`;
  const noWorkspaceLabel = language === "en" ? "Select a workspace first" : "请先选择工作区";
  const noMatchLabel = mentionQuery
    ? (language === "en" ? "No matching files" : "无匹配文件")
    : (language === "en" ? "Start typing to search..." : "开始输入以搜索...");
  const mentionHintUpDown = language === "en" ? "↑↓ Navigate" : "↑↓ 导航";
  const mentionHintEnter = language === "en" ? "↵ Select" : "↵ 选择";
  const mentionHintEsc = language === "en" ? "Esc Close" : "Esc 关闭";
  const concurrentSubmitButtonTitle = isChatComposer
    ? (language === "en"
      ? "Enter queues this message for after the current turn. Chat keeps the most recent queued message."
      : "回车默认排队，当前回合正常结束后发送。聊天队列保留最近一条消息。")
    : (language === "en"
      ? "Enter queues this message. Queued messages start in order after normal completion and return to the composer when you stop the current turn."
      : "回车默认排队。当前回合正常结束后按顺序发送，手动停止时退回输入框。");
  const subagentPreferenceTitle = language === "en"
    ? preferSubagents
      ? "Subagents enabled. MAIN can delegate independent research, reviews and authorized edits in this session."
      : "Enable subagents for independent research, reviews and authorized edits in this session."
    : preferSubagents
      ? "已开启子智能体。独立调查、复核和已授权的独立修改优先分工，主智能体负责整合与验证。简单任务可以单独完成。"
      : "开启子智能体。当前会话中的独立调查、复核与获准的独立代码修改可并行分工。";
  const subagentPreferenceLockedTitle = language === "en"
    ? "Subagent collaboration is captured for the current run and can be changed after it stops."
    : "本轮已捕获子智能体协作设置，执行停止后才能更改。";
  const hasDraftPayload =
    draftInput.trim().length > 0 ||
    skillChips.length > 0 ||
    selectedCommand !== null ||
    knowledgeReferences.length > 0 ||
    contextMentions.length > 0 ||
    attachedFiles.length > 0 ||
    pendingImages.length > 0;
  const workspaceQueueEntries = workspaceTurnQueue?.sessionKey === activeSessionKey
    ? workspaceTurnQueue?.entries || []
    : [];
  const workspaceDraftsReady = workspaceTurnQueue?.sessionKey === activeSessionKey &&
    Boolean(workspaceTurnQueue?.returnedDrafts?.length);
  // The idle head passes through durable admission before it starts. Only
  // entries waiting behind another turn belong in the visible queue.
  const queuedWorkspaceEntries = workspaceQueueEntries.filter((entry, index) =>
    (entry.status === "persisting" || entry.status === "queued") &&
    (index > 0 || composerRunActive)
  );
  const queuedChatMessage = isChatComposer && activeSessionKey &&
    (!queuedUserMessage?.sessionKey || queuedUserMessage.sessionKey === activeSessionKey)
    ? queuedUserMessage : null;
  const queuedTurnCount = queuedWorkspaceEntries.length + (queuedChatMessage ? 1 : 0);
  const queuedGuidanceAvailable = composerGuidanceAvailable && runtimeV2Guidance && !guidancePending && !activeGuidance;
  const queuedRows = queuedWorkspaceEntries.map(entry => ({
    id: entry.receipt.receiptId,
    text: entry.instruction.payload.text,
    guidanceSource: isQueuedWorkspaceGuidanceEligible(entry) ? { receiptId: entry.receipt.receiptId } : null,
  }));
  if (queuedChatMessage) queuedRows.push({
    id: queuedChatMessage.id,
    text: queuedChatMessage.text,
    guidanceSource: queuedChatMessage.sessionKey === activeSessionKey &&
      (!queuedChatMessage.afterTurnId || queuedChatMessage.afterTurnId === guidanceTarget?.turnId) &&
      isQueuedChatGuidanceEligible(queuedChatMessage) ? { queuedMessageId: queuedChatMessage.id } : null,
  });
  const activeGuidancePreview = String(activeGuidance?.text || "").trim();
  const hasGuidanceUnsupportedPayload =
    contextMentions.length > 0 || attachedFiles.length > 0 || pendingImages.length > 0 || skillChips.length > 0;
  const draftHasExplicitTurnIntent = Boolean(
    parseProjectInitCommand(draftInput) ||
    parseGrillMeCommand(draftInput) ||
    selectedCommand ||
    lockedComposerIntent ||
    parseMainDebugShortcut(draftInput) ||
    parseMainIntentShortcutForMode(draftInput, "main_mode"),
  );
  const guidanceEligible = Boolean(
    composerGuidanceAvailable &&
    draftInput.trim() &&
    !hasGuidanceUnsupportedPayload &&
    knowledgeReferences.length === 0 &&
    !draftHasExplicitTurnIntent &&
    !activeGuidance &&
    !guidancePending,
  );
  const guidanceButtonTitle = language === "en"
    ? activeGuidance
      ? "Guidance is already waiting for the next model iteration. Undo it or wait until it is consumed."
      : hasGuidanceUnsupportedPayload
        ? "Guidance is text-only. Queue this input to preserve files, attachments, and images."
        : draftHasExplicitTurnIntent
          ? "Plan and other explicit intents must be queued as their own Turn."
          : "Guide the current run at its next model iteration without creating a new Turn."
    : activeGuidance
      ? "已有一条引导等待下一次模型迭代；请先撤销或等待它被消费。"
      : hasGuidanceUnsupportedPayload
        ? "引导仅支持文本；请排队以保留文件、附件和图片。"
        : draftHasExplicitTurnIntent
          ? "计划等显式意图必须排队为独立回合。"
          : "在下一次模型迭代引导当前执行，不创建新回合。";
  const subagentPreferenceToggleDisabled = Boolean(composerRunActive || collaborationSelected);
  const subagentPreferenceButtonTitle = collaborationSelected || collaborationRunning
    ? (language === "en" ? "Subagents are paused for this batch. Your preference is saved." : "本批多会话协作期间暂停子智能体，结束后恢复原设置。")
    : subagentPreferenceToggleDisabled
    ? subagentPreferenceLockedTitle
    : subagentPreferenceTitle;
  const normalizedWebSearchConfig = useMemo(
    () => normalizeWebSearchAppConfig(webSearchAppConfig),
    [webSearchAppConfig],
  );
  const defaultPreview = useMemo(
    () => resolveSessionWebSearchPreview({
      webSearchSelection: FOLLOW_DEFAULT_WEB_SEARCH_SELECTION,
      webSearchConfig: normalizedWebSearchConfig,
      webSearchServiceStatus,
    }),
    [normalizedWebSearchConfig, webSearchServiceStatus],
  );
  const effectiveWebSearch = useMemo(
    () => resolveSessionWebSearchPreview({
      webSearchSelection,
      webSearchProvider,
      webSearchConfig: normalizedWebSearchConfig,
      webSearchServiceStatus,
    }),
    [normalizedWebSearchConfig, webSearchProvider, webSearchSelection, webSearchServiceStatus],
  );
  const formatEffectiveSummary = useCallback((preview) => {
    const langKey = language === "en" ? "en" : "zh";
    if (preview.provider === "aggregate" || preview.provider === "aggregate_custom") {
      const names = preview.engines.map((id) => formatWebSearchProviderName(id, langKey)).join(" / ");
      return `${formatWebSearchProviderName(preview.provider, langKey)} · ${names}`;
    }
    return formatWebSearchProviderName(preview.provider, langKey);
  }, [language]);
  const webSearchReasonLabel = useCallback((reason) => {
    const isEn = language === "en";
    switch (reason) {
      case "missing_key": return isEn ? "Missing API key" : "缺少 API 密钥";
      case "missing_endpoint": return isEn ? "Missing instance URL" : "缺少实例地址";
      case "configuration_changed": return isEn ? "Service configuration changed" : "服务配置已变更，请重新选择";
      case "empty_engines": return isEn ? "No engines selected" : "未选择聚合引擎";
      case "adapter_disabled": return isEn ? "Adapter disabled" : "当前版本未启用该服务";
      default: return isEn ? "Invalid configuration" : "配置不可用";
    }
  }, [language]);
  const webSearchProviderOptions = useMemo(
    () => [
      {
        id: "yahoo",
        label: "Yahoo",
        detail: language === "en" ? "Web results" : "网页结果",
      },
      {
        id: "quark",
        label: language === "en" ? "Quark" : "夸克",
        detail: language === "en" ? "Compatible web source" : "网页兼容源",
      },
      {
        id: "duckduckgo",
        label: "DuckDuckGo",
        detail: language === "en" ? "Web results" : "网页结果",
      },
      {
        id: "bing",
        label: "Bing",
        detail: language === "en" ? "Compatible web source" : "网页兼容源",
      },
      {
        id: "baidu",
        label: language === "en" ? "Baidu" : "百度",
        detail: language === "en" ? "Chinese web source" : "中文网页兼容源",
      },
    ],
    [language],
  );
  const webSearchQuickOptions = useMemo(() => {
    const isEn = language === "en";
    const langKey = isEn ? "en" : "zh";
    const builtInNames = DEFAULT_BUILTIN_AGGREGATE_ENGINES.map((id) => formatWebSearchProviderName(id, langKey)).join(" / ");
    const customNames = normalizedWebSearchConfig.customEngines.map((id) => formatWebSearchProviderName(id, langKey)).join(" / ");
    const items = [
      {
        key: "follow_default",
        label: isEn ? "Follow default" : "跟随默认",
        detail: defaultPreview.valid
          ? formatEffectiveSummary(defaultPreview)
          : webSearchReasonLabel(defaultPreview.reason),
        selected: effectiveWebSearch.mode === "follow_default",
        selection: FOLLOW_DEFAULT_WEB_SEARCH_SELECTION,
        disabled: false,
      },
      {
        key: "aggregate",
        label: isEn ? "Built-in Aggregate" : "内置聚合",
        detail: builtInNames,
        selected: effectiveWebSearch.mode === "pinned" && effectiveWebSearch.provider === "aggregate",
        selection: { mode: "pinned", provider: "aggregate", engines: [...DEFAULT_BUILTIN_AGGREGATE_ENGINES] },
        disabled: false,
      },
      {
        key: "aggregate_custom",
        label: isEn ? "Custom Aggregate" : "自定义聚合",
        detail: customNames,
        selected: effectiveWebSearch.mode === "pinned" && effectiveWebSearch.provider === "aggregate_custom",
        selection: { mode: "pinned", provider: "aggregate_custom", engines: [...normalizedWebSearchConfig.customEngines] },
        disabled: normalizedWebSearchConfig.customEngines.length === 0,
      },
    ];
    if (ENABLED_EXTERNAL_WEB_SEARCH_ADAPTERS.brave && webSearchServiceStatus?.braveConfigured && webSearchServiceStatus.braveBindingRevision) {
      items.push({
        key: "brave",
        label: "Brave Search",
        detail: isEn ? "Configured API" : "已配置的 API 服务",
        selected: effectiveWebSearch.mode === "pinned" && effectiveWebSearch.provider === "brave",
        selection: { mode: "pinned", provider: "brave", bindingRevision: webSearchServiceStatus.braveBindingRevision },
        disabled: false,
      });
    }
    if (ENABLED_EXTERNAL_WEB_SEARCH_ADAPTERS.searxng && webSearchServiceStatus?.searxngConfigured && webSearchServiceStatus.searxngBindingRevision) {
      items.push({
        key: "searxng",
        label: "SearXNG",
        detail: isEn ? "Configured instance" : "已配置的自托管实例",
        selected: effectiveWebSearch.mode === "pinned" && effectiveWebSearch.provider === "searxng",
        selection: { mode: "pinned", provider: "searxng", bindingRevision: webSearchServiceStatus.searxngBindingRevision },
        disabled: false,
      });
    }
    for (const option of webSearchProviderOptions) {
      items.push({
        key: option.id,
        label: option.label,
        detail: option.detail,
        selected: effectiveWebSearch.mode === "pinned" && effectiveWebSearch.provider === option.id,
        selection: { mode: "pinned", provider: option.id, engines: [option.id] },
        disabled: false,
      });
    }
    return items;
  }, [
    defaultPreview,
    effectiveWebSearch.mode,
    effectiveWebSearch.provider,
    formatEffectiveSummary,
    language,
    normalizedWebSearchConfig.customEngines,
    webSearchProviderOptions,
    webSearchReasonLabel,
    webSearchServiceStatus,
  ]);
  const activeWebSearchSummaryLabel = formatEffectiveSummary(effectiveWebSearch);
  const webSearchButtonTitle = !effectiveWebSearch.valid && webSearchEnabled
    ? `${language === "en" ? "Web search unavailable" : "网络搜索不可用"}: ${webSearchReasonLabel(effectiveWebSearch.reason)}`
    : webSearchEnabled
      ? (language === "en"
          ? `Web search enabled: ${activeWebSearchSummaryLabel} (max ${effectiveWebSearch.maxResults})`
          : `网络搜索已开启: ${activeWebSearchSummaryLabel}（最多 ${effectiveWebSearch.maxResults} 条）`)
      : (language === "en" ? "Enable web search" : "开启后允许模型在网络上搜索答案");
  const composerIntentSuggestion = useMemo(() => {
    if (selectedCommand) return null;
    return resolveComposerIntentSuggestion({
      input: draftInput,
      language: language === "en" ? "en" : "zh",
      mainModeKey: "main_mode",
      lockedComposerIntent,
      dismissedSuggestedIntentKey,
      hasPlanArtifacts: planTasks.length > 0 || planStage !== "idle",
      planStage,
      isPlanApproved,
    });
  }, [dismissedSuggestedIntentKey, draftInput, isPlanApproved, language, lockedComposerIntent, planStage, planTasks.length, selectedCommand]);
  const suggestedComposerIntent = composerIntentSuggestion?.intent ?? null;
  const explicitComposerIntent = composerIntentSuggestion?.explicitIntent ?? null;
  const composerIntentSuggestionKind = composerIntentSuggestion?.kind ?? null;
  const suggestedComposerIntentLabel = suggestedComposerIntent
    ? getRunIntentLabel(suggestedComposerIntent, language === "en" ? "en" : "zh")
    : null;
  const explicitComposerIntentLabel = explicitComposerIntent
    ? getRunIntentLabel(explicitComposerIntent, language === "en" ? "en" : "zh")
    : null;
  const suggestedComposerIntentIsOutputStyle = suggestedComposerIntent
    ? getIntentPolicy(suggestedComposerIntent).uiCategory === "output_style"
    : false;
  const lockedComposerIntentLabel = lockedComposerIntent
    ? getRunIntentLabel(lockedComposerIntent, language === "en" ? "en" : "zh")
    : null;
  const composerModeChips = [
    lockedComposerIntentLabel && {
      id: lockedComposerIntent,
      label: lockedComposerIntentLabel,
      remove: () => setLockedComposerIntent(null),
    },
    selectedCommand && {
      id: selectedCommand.mode,
      label: selectedCommand.mode === "collaborate" ? (language === "en" ? "Collaborate" : "协作") : selectedCommand.mode === "grill"
        ? (language === "en" ? "Ask" : "询问")
        : (language === "en" ? "Rules" : "规则"),
      remove: () => setLockedComposerCommand(null),
    },
  ].filter(Boolean);
  // Debounce input for token estimation (300ms)
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedInput(draftInput), 300);
    return () => clearTimeout(timer);
  }, [draftInput]);

  const mergeRestoredDraftContext = useCallback(({ images, knowledgeReferences: references }) => {
    if (images?.length) setPendingImages(current => [...new Set([...current, ...images])]);
    if (references?.length) setKnowledgeReferences(current => [...new Map(
      [...current, ...references].map(reference => [knowledgeReferenceIdentity(reference), reference]),
    ).values()]);
  }, []);

  useEffect(() => {
    const ownerChanged = draftOwnerKey !== knowledgeOwnerKey;
    if (ownerChanged) {
      setDraftOwnerKey(knowledgeOwnerKey);
      canvasPrompt.current = "";
      canvasImageRefs.current = [];
      setPendingImages([]);
    } else {
      if (composerRunActive || queuedChatMessage || workspaceDraftsReady) return;
      if (lastSyncedStoreInput.current === storeInput) return;
    }
    lastSyncedStoreInput.current = storeInput;
    setEncodedDraft(storeInput || "");
  }, [composerRunActive, draftOwnerKey, knowledgeOwnerKey, queuedChatMessage, storeInput, workspaceDraftsReady]);

  useEffect(() => {
    const request = canvasDraft as CanvasDraftRequest | null | undefined;
    if (!request || appliedCanvasDraft.current === request.id || draftOwnerKey !== knowledgeOwnerKey || isSubmitPending) return;
    const state = useAppStore.getState();
    if (state.currentWorkspace !== request.workspace || state.currentSessionId !== request.sessionId) return;
    appliedCanvasDraft.current = request.id;

    const draft = decodeSkillDraft(encodedDraft);
    const retainedImages = pendingImages.filter(image => !canvasImageRefs.current.includes(image));
    const slots = Math.max(0, MAX_TURN_IMAGE_PARTS - retainedImages.length);
    const availableImages = request.images.slice(0, slots);
    const unavailable = [...request.unavailable, ...request.images.slice(slots).map(image => image.path)];
    const missingList = unavailable.length
      ? [language === "en" ? "Unavailable references for this draft" : "本次无法加入的引用",
        ...unavailable.map(path => `- ${path}`)].join("\n")
      : "";
    const prompt = [request.prompt, missingList].filter(Boolean).join("\n\n");
    const previousPrompt = request.append ? "" : canvasPrompt.current;
    const base = previousPrompt && draft.text.endsWith(previousPrompt)
      ? draft.text.slice(0, -previousPrompt.length).trimEnd()
      : draft.text;
    canvasPrompt.current = request.append ? "" : prompt;
    const text = [base, prompt].filter(Boolean).join("\n\n");
    const next = encodeSkillDraft(text, draft.skills);
    lastSyncedStoreInput.current = next;
    setEncodedDraft(next);
    setStoreInput(next, { preserveLockedComposerIntent: true });

    if (request.append) {
      if (availableImages.length > 0) {
        const nextImages = [...pendingImages];
        for (const image of availableImages) {
          if (nextImages.length >= MAX_TURN_IMAGE_PARTS) break;
          if (!nextImages.includes(image.dataUrl)) nextImages.push(image.dataUrl);
        }
        setPendingImages(nextImages);
      }
      if (unavailable.length > 0) {
        setAttachmentNotice(
          (language === "en" ? "Unavailable references: " : "无法加入的引用：") + unavailable.join(", "),
        );
      }
      textareaRef.current?.focus();
      return;
    }
    // Replace references from the previous canvas task and keep other attachments.
    const marked = state.attachedFiles.filter(file => !normalizeAttachedFile(file).id.startsWith(CANVAS_FILE_REFERENCE_ID_PREFIX));
    setAttachedFiles(mergeAttachedFiles(request.files, marked));
    canvasImageRefs.current = availableImages.map(image => image.dataUrl);
    setPendingImages([...retainedImages, ...canvasImageRefs.current]);
    setAttachmentNotice(unavailable.length
      ? (language === "en" ? "Unavailable references: " : "无法加入的引用：") + unavailable.join(", ")
      : null);
    textareaRef.current?.focus();
  }, [canvasDraft, draftOwnerKey, encodedDraft, isSubmitPending, knowledgeOwnerKey, language, pendingImages, setAttachedFiles, setStoreInput]);

  useEffect(() => {
    if (!workspaceDraftsReady || !workspaceTurnQueue || isSubmitPending || draftOwnerKey !== knowledgeOwnerKey) return;
    const restored = useAppStore.getState().restoreReturnedWorkspaceDrafts(workspaceTurnQueue, encodedDraft, hasDraftPayload);
    if (!restored) return;
    setEncodedDraft(restored.text);
    if (restored.lockedComposerGrill || restored.lockedComposerRules) {
      setLockedComposerCommand(restored.lockedComposerRules ? "rules" : "grill");
    }
    mergeRestoredDraftContext(restored);
  }, [encodedDraft, draftOwnerKey, hasDraftPayload, isSubmitPending, knowledgeOwnerKey, mergeRestoredDraftContext, setLockedComposerCommand,
    workspaceDraftsReady, workspaceTurnQueue]);

  useEffect(() => {
    if (composerRunActive || !queuedChatMessage || !activeSessionKey || draftOwnerKey !== knowledgeOwnerKey) return;
    let active = true;
    const readOwnedQueue = () => {
      const state = useAppStore.getState();
      return active && state.getCurrentSessionKey() === activeSessionKey && state.queuedUserMessage === queuedChatMessage
        ? state : null;
    };
    const settleQueuedChatMessage = async () => {
      const cancellation = getPendingSessionCancellation(activeSessionKey);
      if (cancellation) await cancellation.promise.catch(() => {});
      const state = readOwnedQueue();
      if (!state || state.isGenerating || !["idle", "error"].includes(state.agentStatus)) return;
      const outcome = state.conversationTurns.find(turn => turn.id === queuedChatMessage.afterTurnId)?.runtimeOutcome;
      const canReplay = queuedChatMessage.sessionKey === activeSessionKey && queuedChatMessage.afterTurnId === state.currentTurnId &&
        outcome?.status === "completed" && outcome.resultKind && outcome.resultKind !== "canceled";
      if (canReplay) {
        try {
          const replayed = await onSendMessage(queuedChatMessage.text, queuedChatMessage.images, {
            queuedUserMessageId: queuedChatMessage.id,
          });
          if (replayed) return;
        } catch (error) {
          console.error("Failed to dispatch queued Chat message:", error);
        }
      }

      const latest = readOwnedQueue();
      if (!latest || latest.isGenerating || !["idle", "error"].includes(latest.agentStatus)) return;
      if (!latest.clearQueuedUserMessage({ expectedId: queuedChatMessage.id, disposition: "restored" })) return;
      const { text, contextMentions: mentions, attachedFiles: files } = queuedChatMessage;
      const restoredDraft = [encodedDraft, text].filter(Boolean).join("\n\n");
      setEncodedDraft(restoredDraft);
      setStoreInput(restoredDraft, { preserveLockedComposerIntent: true });
      if (!draftInput.trim() && !latest.lockedComposerCommand && queuedChatMessage.planInterviewMode) {
        setLockedComposerCommand("grill");
      }
      if (!draftInput.trim() && !latest.lockedComposerIntent && queuedChatMessage.runtimeIntentOverride === "plan") {
        setLockedComposerIntent("plan");
      }
      if (mentions?.length) setContextMentions([...new Set([...latest.contextMentions, ...mentions])]);
      if (files?.length) setAttachedFiles(mergeAttachedFiles(latest.attachedFiles, files));
      mergeRestoredDraftContext(queuedChatMessage);
    };
    void settleQueuedChatMessage();
    return () => { active = false; };
  }, [activeSessionKey, composerRunActive, draftInput, encodedDraft, draftOwnerKey, knowledgeOwnerKey, mergeRestoredDraftContext,
    onSendMessage, queuedChatMessage, setAttachedFiles, setContextMentions, setLockedComposerCommand, setLockedComposerIntent, setStoreInput]);

  useEffect(() => {
    if (!restoreDraftRef) return;
    restoreDraftRef.current = (text: string) => {
      if (encodedDraft !== text && !encodedDraft.endsWith(`\n\n${text}`)) {
        const next = [encodedDraft, text].filter(Boolean).join("\n\n");
        setEncodedDraft(next);
        setStoreInput(next, { preserveLockedComposerIntent: true });
      }
      textareaRef.current?.focus();
    };
    return () => { restoreDraftRef.current = null; };
  }, [encodedDraft, restoreDraftRef, setStoreInput]);

  useEffect(() => {
    return () => {
      submitPendingRef.current = false;
    };
  }, []);
  useEffect(() => {
  }, [currentWorkspace, lockedComposerIntent, setLockedComposerIntent]);
  useEffect(() => {
    if (!projectInitReview?.workspace) return;
    if (projectInitReview.workspace === currentWorkspace) return;
    projectInitRequestIdRef.current += 1;
    setProjectInitReview(null);
  }, [currentWorkspace, projectInitReview?.workspace]);

  const currentTokens = useMemo(() => {
    const historyTokens = estimateAgentMessagesTokens(agentMessages);
    return historyTokens + estimateDraftTokens(debouncedInput, pendingImages.length);
  }, [agentMessages, debouncedInput, pendingImages]);

  const isCloudProfile = activeProfile === "cloud";
  const isOmlxLocalProfile = !isCloudProfile && isOmlxLocalProvider(localProvider);
  const showUsageTooltip =
    usageOwnerProfile === activeProfile &&
    !usageDismissed &&
    (isUsageHovered || isUsageFocused || isUsagePinned || isOmlxCacheClearing);
  const usageTooltipId = isCloudProfile ? "composer-cloud-usage-tooltip" : "composer-local-context-tooltip";

  useEffect(() => {
    setUsageOwnerProfile(activeProfile);
    suppressNextUsageFocusRef.current = false;
    setIsUsageHovered(false);
    setIsUsageFocused(false);
    setIsUsagePinned(false);
    setUsageDismissed(false);
    setIsOmlxCacheConfirming(false);
    setShowWebSearchPanel(false);
  }, [activeProfile]);

  useEffect(() => {
    if (!showUsageTooltip || !isOmlxLocalProfile) {
      setIsOmlxCacheConfirming(false);
    }
  }, [showUsageTooltip, isOmlxLocalProfile]);

  // Confirmation and in-flight UI belong only to this connection. Do not
  // place credentials in a React element key, dataset or diagnostic.
  useLayoutEffect(() => {
    setIsOmlxCacheConfirming(false);
    setIsOmlxCacheClearing(false);
  }, [activeProfile, localProvider, localEndpoint, localApiKey]);

  useEffect(() => {
    if (!showUsageTooltip) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (isOmlxCacheClearing) {
          event.stopPropagation();
          return;
        }
        if (isOmlxCacheConfirming) {
          event.stopPropagation();
          beginOmlxFocusTransition();
          setIsOmlxCacheConfirming(false);
          requestAnimationFrame(() => omlxClearButtonRef.current?.focus());
          return;
        }
        event.stopPropagation();
        const shouldRestoreTriggerFocus =
          Boolean(usageRef.current?.contains(document.activeElement)) &&
          document.activeElement !== usageTriggerRef.current;
        setUsageDismissed(true);
        setIsUsagePinned(false);
        if (shouldRestoreTriggerFocus) {
          suppressNextUsageFocusRef.current = true;
          usageTriggerRef.current?.focus();
        }
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [showUsageTooltip, isOmlxCacheClearing, isOmlxCacheConfirming, beginOmlxFocusTransition]);

  useEffect(() => {
    if (!isUsagePinned) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (isOmlxCacheClearing) return;
      if (usageRef.current && !usageRef.current.contains(event.target as Node)) {
        setIsUsagePinned(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [isUsagePinned, isOmlxCacheClearing]);

  const rawUsagePercent = contextLimit > 0 ? (currentTokens / contextLimit) * 100 : 0;
  const usagePercent = Math.min(100, Math.round(rawUsagePercent * 10) / 10);
  const usageEnglish = language === "en";
  const tokenNumber = (count: number) => count.toLocaleString(usageEnglish ? "en-US" : "zh-CN");
  const usageTriggerLabel = isCloudProfile
    ? (usageEnglish ? "Cloud token usage" : "云端 Token 用量")
    : (usageEnglish ? "Local context usage" : "本地上下文用量");
  const contextLabel = usageEnglish ? "Estimated context" : "预估上下文消耗";
  const cloudContextEstimate = `~${tokenNumber(currentTokens)} tokens`;
  const localContextEstimate = `~${tokenNumber(currentTokens)} / ${tokenNumber(contextLimit)} tokens`;
  const apiLabel = usageEnglish ? "Turn API reported" : "本轮 API 已回报";
  const usageWaiting = usageEnglish ? "waiting for usage" : "等待回报";
  const usageMissing = usageEnglish ? "unavailable" : "未提供";
  const usagePartial = usageEnglish ? " (partial)" : "（部分）";
  const apiUsageValue = apiUsage.reported
    ? `${tokenNumber(apiUsage.totalTokens)} tokens${apiUsage.unreported || apiUsage.restored ? usagePartial : ""}`
    : apiUsage.pending ? usageWaiting : usageOwner ? usageMissing : "—";
  const apiDetails = apiUsage.reported ? [
    usageEnglish
      ? `Input ${tokenNumber(apiUsage.inputTokens)} · Output ${tokenNumber(apiUsage.outputTokens)}`
      : `输入 ${tokenNumber(apiUsage.inputTokens)} · 输出 ${tokenNumber(apiUsage.outputTokens)}`,
    ...(apiUsage.cacheReports ? [usageEnglish
      ? `Cached input ${tokenNumber(apiUsage.cachedInputTokens)}${apiUsage.cacheReports !== apiUsage.reported ? usagePartial : ""}`
      : `缓存命中输入 ${tokenNumber(apiUsage.cachedInputTokens)}${apiUsage.cacheReports !== apiUsage.reported ? usagePartial : ""}`] : []),
    ...(apiUsage.cacheReports === apiUsage.reported ? [usageEnglish
      ? `Uncached input ${tokenNumber(apiUsage.inputTokens - apiUsage.cachedInputTokens)}`
      : `缓存未命中输入 ${tokenNumber(apiUsage.inputTokens - apiUsage.cachedInputTokens)}`] : []),
  ] : [];
  const apiExtraLines = [
    ...apiDetails,
    ...(apiUsage.pending ? [usageEnglish ? `${apiUsage.pending} requests pending` : `${apiUsage.pending} 次请求等待回报`] : []),
    ...(apiUsage.unreported ? [usageEnglish ? `${apiUsage.unreported} requests without usage` : `${apiUsage.unreported} 次请求未回报用量`] : []),
    ...(apiUsage.restored ? [usageEnglish ? "Restored usage covers saved model responses" : "恢复的用量覆盖已保存的模型响应"] : []),
  ];

  const ensureWorkspaceFilesLoaded = useCallback(async (options?: { forceRefresh?: boolean }) => {
    if (!currentWorkspace) {
      setAllFiles([]);
      setIsFilesLoading(false);
      return [];
    }

    const cached = !options?.forceRefresh
      ? workspaceFileIndexController.getCachedFiles(currentWorkspace, workspaceContentVersion)
      : null;
    if (cached) {
      setAllFiles(cached);
      setIsFilesLoading(false);
      return cached;
    }

    const requestId = mentionLoadRequestIdRef.current + 1;
    mentionLoadRequestIdRef.current = requestId;
    setIsFilesLoading(true);
    const files = await workspaceFileIndexController.ensureLoaded({
      workspacePath: currentWorkspace,
      contentVersion: workspaceContentVersion,
      forceRefresh: options?.forceRefresh === true,
    });
    if (mentionLoadRequestIdRef.current !== requestId) {
      return files;
    }
    setAllFiles(files);
    setIsFilesLoading(false);
    return files;
  }, [currentWorkspace, workspaceContentVersion]);

  useEffect(() => {
    setAllFiles([]);
    setMentionResults([]);
    setHighlightedIndex(0);
    setIsFilesLoading(false);
    mentionLoadRequestIdRef.current += 1;
  }, [currentWorkspace, workspaceContentVersion]);

  useEffect(() => {
    if (!showMentionMenu) return;
    void ensureWorkspaceFilesLoaded();
  }, [ensureWorkspaceFilesLoaded, showMentionMenu]);

  // ── Fuzzy filter whenever query or allFiles change ──
  useEffect(() => {
    if (!showMentionMenu) return;
    const filtered = fuzzyFilterFiles(allFiles, mentionQuery, 20);
    setMentionResults(filtered);
    setHighlightedIndex(0);
  }, [mentionQuery, allFiles, showMentionMenu]);

  const filteredSlashItems = useMemo(() => {
    const normalizedQuery = slashQuery.trim().toLowerCase();

    return mainIntentShortcuts.filter((item) => {
      if (!normalizedQuery) return true;
      const categoryLabel = getRunIntentCategoryLabel(item.intent, language === "en" ? "en" : "zh");
      const haystacks = [item.label, item.command, item.description, categoryLabel, ...(item.aliases || [])]
        .join(" ")
        .toLowerCase();
      return haystacks.includes(normalizedQuery);
    });
  }, [language, mainIntentShortcuts, slashQuery]);

  const projectInitSlashItems = useMemo(() => {
    const commands = [
      {
        kind: "workspace_command" as const,
        key: "workspace:grill-me",
        optionId: "grill-me",
        command: GRILL_ME_COMMAND[language === "en" ? "en" : "zh"],
        label: language === "en" ? "Grill-Me Interview" : "先澄清需求",
        description: language === "en"
          ? "Clarify decisions in chat. Select Plan too for a reviewable plan."
          : "通过提问澄清需求。需要生成计划时，同时选择“计划”。",
        aliases: [...GRILL_ME_COMMAND_ALIASES, "interview"],
        disabled: false,
      },
      {
        kind: "workspace_command" as const,
        key: "workspace:rules",
        optionId: "rules",
        command: language === "en" ? "/rules" : "/规则",
        label: language === "en" ? "Write project rules" : "编写项目规则",
        description: !currentWorkspace
          ? (language === "en" ? "Open a project to write AGENTS.md rules." : "请先打开项目，再编写 AGENTS.md 规则。")
          : composerRunActive
            ? (language === "en" ? "Available after the current run stops." : "当前执行结束后可用。")
            : (language === "en" ? "Investigate, choose constraints, then review and save AGENTS.md." : "调查项目、确认约束，审阅并保存 AGENTS.md。"),
        aliases: ["rules", "agents", "规则", "约束"],
        disabled: !currentWorkspace || composerRunActive,
      },
      ...(currentWorkspace ? [{
        kind: "workspace_command" as const,
        key: "workspace:collaborate",
        optionId: "collaborate",
        command: language === "en" ? "/collaborate" : "/协作",
        label: language === "en" ? "Parallel sessions" : "多会话协作",
        description: language === "en" ? "This session assigns work, reviews drafts and brings the results together."
          : "由当前会话分配任务，多个会话并行执行，完成后统一汇总。",
        aliases: ["collaborate", "collab", "协作", "多会话"],
        disabled: collaborationRunning,
      }] : []),
    ];
    const query = slashQuery.trim().toLowerCase();
    if (!query) return commands;
    return commands.filter((item) => {
      const haystack = [item.command, item.label, item.description, ...item.aliases]
        .join(" ")
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [composerRunActive, currentWorkspace, language, slashQuery, collaborationRunning]);

  const mainIntentSlashGroups = useMemo(() => {
    if (filteredSlashItems.length === 0) return [];
    const workflowItems = filteredSlashItems.filter((item) => getIntentPolicy(item.intent).uiCategory === "workflow_mode");
    const outputItems = filteredSlashItems.filter((item) => getIntentPolicy(item.intent).uiCategory === "output_style");
    const otherItems = filteredSlashItems.filter((item) => {
      const category = getIntentPolicy(item.intent).uiCategory;
      return category !== "workflow_mode" && category !== "output_style";
    });
    return [
      workflowItems.length > 0 ? [language === "en" ? "Workflow Modes" : "流程模式", workflowItems] : null,
      outputItems.length > 0 ? [language === "en" ? "Output Styles" : "输出方式", outputItems] : null,
      otherItems.length > 0 ? [language === "en" ? "Other" : "其他", otherItems] : null,
    ].filter(Boolean);
  }, [filteredSlashItems, language]);

  const visibleMainIntentSlashItems = useMemo(() => {

    return mainIntentSlashGroups.flatMap(([, items]) => items.map((item) => ({
      kind: "main_intent" as const,
      key: `intent:${item.intent}`,
      item,
      disabled: false,
    })));
  }, [mainIntentSlashGroups]);

  const visibleSlashItems = useMemo(() => [
    ...visibleMainIntentSlashItems,
    ...projectInitSlashItems.map((item) => ({ ...item })),
  ].filter((item) => !item.disabled), [projectInitSlashItems, visibleMainIntentSlashItems]);

  const groupedSlashItems = useMemo(() => {
    const groups = [];
    if (mainIntentSlashGroups.length > 0) {
      groups.push({
        kind: "main_intent",
        heading: language === "en" ? "MAIN Shortcuts" : "MAIN 快捷入口",
        groups: mainIntentSlashGroups.map(([groupName, items]) => [
          groupName,
          items.map((item) => ({
            kind: "main_intent" as const,
            key: `intent:${item.intent}`,
            item,
            disabled: false,
          })),
        ]),
      });
    }
    if (projectInitSlashItems.length > 0) {
      const commandGroup = [
        language === "en" ? "Workspace Commands" : "工作区命令",
        projectInitSlashItems,
      ];
      if (groups.length > 0) {
        groups[0].groups.push(commandGroup);
      } else {
        groups.push({
          kind: "workspace_command",
          heading: language === "en" ? "Workspace Commands" : "工作区命令",
          groups: [commandGroup],
        });
      }
    }
    return groups;
  }, [language, mainIntentSlashGroups, projectInitSlashItems]);

  const closeMentionMenu = useCallback(() => {
    setShowMentionMenu(false);
    setMentionQuery("");
    mentionAnchorRef.current = -1;
  }, []);

  const closeSlashMenu = useCallback(() => {
    setShowSlashMenu(false);
    setHighlightedSlashIndex(0);
    slashAnchorRef.current = -1;
  }, []);

  const closeSkillMenu = useCallback(() => {
    skillMenuOpenRef.current = false;
    skillLoadRequestIdRef.current += 1;
    skillLoadOwnerRef.current = null;
    setShowSkillMenu(false);
    setSkillSession(null);
    setSkillCandidates([]);
    setIsSkillsLoading(false);
    setSkillPickerError(false);
    setHighlightedSkillIndex(0);
  }, []);

  useEffect(() => { closeSkillMenu(); }, [knowledgeOwnerKey, closeSkillMenu]);

  const isCurrentSkillOwner = useCallback((owner) => {
    const state = useAppStore.getState();
    return owner && String(state.currentWorkspace || "").trim() === owner.workspace &&
      state.currentSessionId === owner.sessionId && state.skills === owner.skills &&
      state.externalSkillSelections === owner.externalSkillSelections &&
      state.externalSkillSources === owner.externalSkillSources;
  }, []);
  useEffect(() => {
    if (!showSkillMenu || !skillMenuOpenRef.current) return;
    const requestId = ++skillLoadRequestIdRef.current;
    const owner = {
      workspace: String(currentWorkspace || "").trim(),
      sessionId: useAppStore.getState().currentSessionId,
      skills, externalSkillSelections, externalSkillSources,
    };
    skillLoadOwnerRef.current = owner;
    setSkillCandidates([]);
    setIsSkillsLoading(true);
    setSkillPickerError(false);
    const current = () => skillMenuOpenRef.current && skillLoadRequestIdRef.current === requestId && isCurrentSkillOwner(owner);
    void loadSkillPickerCandidates(owner).then((candidates) => {
      if (!current()) return;
      setSkillCandidates(candidates);
      setIsSkillsLoading(false);
    }).catch((error) => {
      if (!current()) return;
      console.error("Skill picker catalog could not load:", error);
      setSkillPickerError(true);
      setIsSkillsLoading(false);
    });
    return () => { if (skillLoadRequestIdRef.current === requestId) skillLoadRequestIdRef.current += 1; };
  }, [showSkillMenu, currentWorkspace, skills, externalSkillSelections, externalSkillSources, isCurrentSkillOwner]);

  const skillQuery = skillSession?.query ?? "";
  const visibleSkillItems = useMemo(() => filterSkillPickerCandidates(skillCandidates, skillQuery), [skillCandidates, skillQuery]);
  useEffect(() => { setHighlightedSkillIndex(0); }, [skillQuery, skillCandidates]);
  useEffect(() => {
    if (showSkillMenu) skillMenuRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [showSkillMenu, highlightedSkillIndex]);

  // ── Close mention dropdown / slash menu on outside click ──
  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (mentionDropRef.current && !mentionDropRef.current.contains(target)) {
        closeMentionMenu();
      }
      const clickedSlashMenu = !!slashMenuRef.current?.contains(target);
      const clickedComposerShell = !!composerShellRef.current?.contains(target);
      if (slashMenuRef.current && !clickedSlashMenu) {
        closeSlashMenu();
        if (clickedComposerShell) {
          slashAnchorRef.current = -1;
        }
      }
      if (skillMenuRef.current && !skillMenuRef.current.contains(target) && target !== textareaRef.current) closeSkillMenu();
      if (showWebSearchPanel && webSearchPanelRef.current && !webSearchPanelRef.current.contains(target)) {
        setShowWebSearchPanel(false);
      }
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [closeMentionMenu, closeSlashMenu, closeSkillMenu, showWebSearchPanel]);

  useEffect(() => {
    setShowMainOnboarding(false);
  }, [activeSessionKey, currentWorkspace]);
  // ── Image paste handler ──
  const handlePaste = useCallback(async (e: React.ClipboardEvent) => {
    const imageFiles = getImageFilesFromClipboard(e.nativeEvent);
    if (imageFiles.length === 0) return;

    // Prevent default paste (image data, not text)
    e.preventDefault();
    for (const file of imageFiles) {
      try {
        const dataUrl = await processImageFile(file);
        setPendingImages(prev => [...prev, dataUrl]);
      } catch (err) {
        console.error("Failed to process pasted image:", err);
      }
    }
  }, [  ]);

  const buildAttachmentNotice = useCallback((skipped: Array<{ name: string; reason: string }> = []) => {
    if (!skipped.length) return null;
    const reasonLabel = (reason: string) => {
      if (language === "en") {
        if (reason === "directory") return "folders are not supported";
        if (reason === "missing_path") return "the app could not read the local path";
        if (reason === "read_error") return "the file could not be read";
        return "unsupported format";
      }
      if (reason === "directory") return "不支持文件夹";
      if (reason === "missing_path") return "无法获取本地路径";
      if (reason === "read_error") return "文件读取失败";
      return "格式不支持";
    };
    const names = skipped.slice(0, 3).map((item) => `${item.name} (${reasonLabel(item.reason)})`).join(", ");
    const suffix = skipped.length > 3
      ? language === "en" ? ` and ${skipped.length - 3} more` : ` 等 ${skipped.length} 个`
      : "";
    return language === "en"
      ? `Skipped ${skipped.length} item${skipped.length === 1 ? "" : "s"}: ${names}${suffix}`
      : `已跳过 ${skipped.length} 个项目：${names}${suffix}`;
  }, [language]);

  const addAttachmentDescriptors = useCallback((files: any[]) => {
    if (!files.length) return;
    setAttachedFiles(mergeAttachedFiles(attachedFiles, files));
  }, [attachedFiles, setAttachedFiles]);

  const handleAttachButtonClick = useCallback(async () => {

    if (!onAttachFile) return;
    const result = await onAttachFile();
    if (!result) return;

    addAttachmentDescriptors(result.attachments || []);
    if (result.imageDataUrls?.length) {
      for (const dataUrl of result.imageDataUrls) {
        try {
          const compressed = await compressImage(dataUrl);
          setPendingImages((prev) => [...prev, compressed]);
        } catch {
          setPendingImages((prev) => [...prev, dataUrl]);
        }
      }
    }

    setAttachmentNotice(buildAttachmentNotice(result.skipped || []));
  }, [
    addAttachmentDescriptors,
    buildAttachmentNotice,

    onAttachFile,

  ]);

  // ── File drag-and-drop handlers ──
  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (e.dataTransfer.types.includes("Files") || e.dataTransfer.types.includes(WORKSPACE_FILE_MIME)) {

      e.preventDefault();
      e.stopPropagation();
      setIsDragOver(true);
    }
  }, [ ]);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
  }, []);

  const handleDrop = useCallback(async (e: React.DragEvent) => {

    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);

    if (e.dataTransfer.types.includes(WORKSPACE_FILE_MIME)) {
      const owner = useAppStore.getState();
      const isCurrent = () => {
        const state = useAppStore.getState();
        return state.currentWorkspace === currentWorkspace && state.currentSessionId === owner.currentSessionId;
      };
      try {
        const path = await resolveWorkspaceFileDrag(e.dataTransfer, currentWorkspace, language);
        if (!isCurrent()) return;
        if (classifyAttachment(path) === "image") {
          if (pendingImages.length >= MAX_TURN_IMAGE_PARTS) {
            throw new Error(language === "zh" ? "图片数量已达本轮上限。" : "Image limit reached for this turn.");
          }
          const data = await readCanvasImage(currentWorkspace, path);
          if (!data) throw new Error(language === "zh" ? "无法读取图片。" : "Could not load image.");
          const image = await compressImage(data).catch(() => data);
          if (!isCurrent()) return;
          setPendingImages(images => [...images, image].slice(0, MAX_TURN_IMAGE_PARTS));
        } else {
          const file = createAttachedFileDescriptor(path);
          if (!file) throw new Error(language === "zh" ? "本轮不支持该文件类型。" : "Unsupported attachment type.");
          setAttachedFiles(mergeAttachedFiles(useAppStore.getState().attachedFiles, [{
            ...file, id: CANVAS_FILE_REFERENCE_ID_PREFIX + path, workspace: currentWorkspace, readable: true,
          }]));
        }
        setAttachmentNotice(null);
        textareaRef.current?.focus();
      } catch (error) {
        if (isCurrent()) setAttachmentNotice(error instanceof Error ? error.message : String(error));
      }
      return;
    }

    const skipped: Array<{ name: string; reason: string }> = [];
    const directoryNames = new Set<string>();
    if (e.dataTransfer.items) {
      for (const item of Array.from(e.dataTransfer.items)) {
        const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
        if (entry?.isDirectory) {
          directoryNames.add(entry.name);
          skipped.push({ name: entry.name || "folder", reason: "directory" });
        }
      }
    }

    const droppedAttachments = [];
    for (const file of Array.from(e.dataTransfer.files || [])) {
      if (directoryNames.has(file.name)) continue;
      const kind = classifyAttachment(file.name);
      if (kind === "unsupported") {
        skipped.push({ name: file.name || "attachment", reason: "unsupported" });
        continue;
      }
      if (kind === "image") {
        try {
          const dataUrl = await processImageFile(file);
          setPendingImages(prev => [...prev, dataUrl]);
        } catch (err) {
          console.error("Failed to process dropped image:", err);
          skipped.push({ name: file.name || "image", reason: "read_error" });
        }
        continue;
      }

      const nativePath = getNativeFilePath(file);
      if (!nativePath) {
        if (!activeSessionKey) {
          skipped.push({ name: file.name || "attachment", reason: "missing_path" });
          continue;
        }
        try {
          const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
          const ingested = await ingestAttachmentBytes(activeSessionKey, file.name || "attachment", bytes);
          droppedAttachments.push({
            id: `${ingested.workspace}:${ingested.path}`,
            path: ingested.path,
            sourcePath: ingested.originalPath || file.name,
            displayName: ingested.displayName || file.name,
            kind,
            workspace: ingested.workspace,
            readable: true,
          });
        } catch (err) {
          console.error("Failed to ingest dropped attachment:", err);
          skipped.push({ name: file.name || "attachment", reason: "read_error" });
        }
        continue;
      }
      const descriptor = createAttachedFileDescriptor(nativePath);
      if (descriptor) {
        droppedAttachments.push(descriptor);
      } else {
        skipped.push({ name: file.name || "attachment", reason: "unsupported" });
      }
    }

    addAttachmentDescriptors(droppedAttachments);
    setAttachmentNotice(buildAttachmentNotice(skipped));
  }, [
    activeSessionKey, currentWorkspace, language, pendingImages.length, setAttachedFiles,
    addAttachmentDescriptors,
    buildAttachmentNotice,
  ]);

  const dismissMainOnboarding = useCallback(() => {
    setShowMainOnboarding(false);
    requestAnimationFrame(() => helpButtonRef.current?.focus());
  }, []);

  const toggleMainOnboarding = useCallback(() => {
    if (showMainOnboarding) {
      dismissMainOnboarding();
      return;
    }
    closeMentionMenu();
    closeSlashMenu();
    setShowWebSearchPanel(false);
    setShowReasoningMenu(false);
    setIsUsagePinned(false);
    setShowMainOnboarding(true);
  }, [closeMentionMenu, closeSlashMenu, dismissMainOnboarding,  showMainOnboarding]);

  const closeProjectInitReview = useCallback(() => {
    projectInitRequestIdRef.current += 1;
    setProjectInitReview(null);
    const draft = useAppStore.getState().rulesDraftReview;
    if (draft?.documentRef.owner.sessionKey === activeSessionKey && draft.documentRef.documentId === projectInitReview?.documentRef?.documentId) {
      useAppStore.setState({ rulesDraftReview: null });
      useAppStore.getState().saveCurrentRuntimeToSession();
    }
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [activeSessionKey, projectInitReview?.documentRef?.documentId]);

  useEffect(() => {
    if (!rulesDraftReview || composerRunActive || rulesDraftReview.documentRef.owner.sessionKey !== activeSessionKey || rulesDraftReview.documentRef.owner.sessionEpoch !== knowledgeSessionEpoch || !currentWorkspace) return;
    try {
      setProjectInitReview({ phase: "review", preview: buildProjectRulesPreview(rulesDraftReview.inspection, rulesDraftReview.markdown, language === "en" ? "en" : "zh"),
        errorMessage: null, commandText: language === "en" ? "/rules" : "/规则", workspace: currentWorkspace, documentRef: rulesDraftReview.documentRef });
    } catch (error) {
      setProjectInitReview({ phase: "error", preview: null, errorMessage: error instanceof Error ? error.message : String(error), commandText: "/规则", workspace: currentWorkspace });
    }
  }, [rulesDraftReview?.documentRef.documentId, rulesDraftReview?.documentRef.revision, composerRunActive, activeSessionKey, knowledgeSessionEpoch, currentWorkspace, language]);

  const handleRegenerateProjectInit = useCallback(async () => {
    if (composerRunActive || !currentWorkspace) return;
    const accepted = await onSendMessage(language === "en" ? "/rules" : "/规则", undefined, {
      workspaceComposerIntentSnapshot: { mainModeKey: "main_mode", lockedComposerIntent: "plan", subagentPreference: preferSubagents ? "preferred" : "unspecified" },
      workspaceSubmissionPayloadSnapshot: { contextMentions: [], attachedFiles: [], knowledgeReferences: [] },
    });
    if (accepted) closeProjectInitReview();
  }, [composerRunActive, currentWorkspace, onSendMessage, language, preferSubagents, closeProjectInitReview]);

  const handleConfirmProjectInit = useCallback(async () => {
    const review = projectInitReview;
    if (!review?.preview || review.phase !== "review") return;
    if (projectInitCommitPendingRef.current) return;
    if (useAppStore.getState().currentWorkspace !== review.workspace || composerRunActive) {
      setProjectInitReview({
        ...review,
        phase: "error",
        errorMessage: "PROJECT_INIT_WORKSPACE_STALE",
      });
      return;
    }
    projectInitCommitPendingRef.current = true;
    const requestId = projectInitRequestIdRef.current + 1;
    projectInitRequestIdRef.current = requestId;
    setProjectInitReview({ ...review, phase: "committing", errorMessage: null });
    try {
      const result = await commitProjectInitPreview({
        preview: review.preview,
        currentWorkspaceIdentity: review.preview.workspaceIdentity,
        io: projectInitIpcIo,
      });
      if (projectInitRequestIdRef.current !== requestId) return;
      if (result.status === "stale") {
        const code = result.reason === "workspace_identity"
          ? "PROJECT_INIT_WORKSPACE_STALE"
          : result.reason === "target_path"
            ? "PROJECT_INIT_TARGET_STALE"
            : "PROJECT_INIT_CONTENT_STALE";
        setProjectInitReview({ ...review, phase: "error", errorMessage: code });
        return;
      }
      if (result.status === "committed") {
        bumpWorkspaceContentVersion();
      }
      try {
        if (useAppStore.getState().currentWorkspace === review.workspace) {
          await refreshInstructionAndHookState([], {
            workspace: review.workspace,
            projectToUi: true,
          });
        }
      } catch (refreshError) {
        console.error("Project init committed but instruction refresh failed:", refreshError);
        setAttachmentNotice(
          language === "en"
            ? "AGENTS.md was written, but the guide could not refresh. The next turn will reload it."
            : "AGENTS.md 已写入，但界面刷新失败；下一回合会重新加载。",
        );
      }
      if (projectInitRequestIdRef.current !== requestId) return;
      setProjectInitReview({ ...review, phase: "success", errorMessage: null });
      if (useAppStore.getState().rulesDraftReview?.documentRef.documentId === review.documentRef?.documentId) useAppStore.setState({ rulesDraftReview: null });
      useAppStore.getState().saveCurrentRuntimeToSession();
    } catch (error) {
      if (projectInitRequestIdRef.current !== requestId) return;
      setProjectInitReview({
        ...review,
        phase: "error",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    } finally {
      projectInitCommitPendingRef.current = false;
    }
  }, [bumpWorkspaceContentVersion, composerRunActive, language, projectInitReview, refreshInstructionAndHookState]);

  const handleSelectSlashItem = (entry) => {
    if (!entry || entry.disabled) return;
    const slashAnchor = slashAnchorRef.current;
    const nextInput = removeSlashSessionToken(draftInput, slashAnchor, slashQuery);
    if (entry.kind === "workspace_command") {
      if (entry.optionId === "collaborate") {
        const state = useAppStore.getState();
        if (!composerRunActive || !state.enableSessionCollaboration(activeSessionKey, state.currentTurnId)) {
          setLockedComposerCommand("collaborate");
        }
      } else setLockedComposerCommand(entry.optionId === "rules" ? "rules" : "grill");
    } else {
      setLockedComposerIntent(entry.item.intent);
    }
    closeSlashMenu();
    slashSelectionCaretRef.current = slashAnchor >= 0 ? slashAnchor : null;
    setDraftInput(nextInput);
    setStoreInput(encodeSkillDraft(nextInput, skillChips), { preserveLockedComposerIntent: true });
  };

  const handleOpenToolbarPanel = () => {
    closeMentionMenu();
    closeSlashMenu();
    closeSkillMenu();
    setKnowledgeSession(null);
    setShowWebSearchPanel(false);
    setShowMainOnboarding(false);
    setShowReasoningMenu(false);
    setIsUsagePinned(false);
  };

  const handleToggleSubagentPreference = useCallback(() => {
    if (!onTogglePreferSubagents || composerRunActive) return;
    onTogglePreferSubagents(!preferSubagents);
  }, [composerRunActive, onTogglePreferSubagents, preferSubagents]);

  const handleToggleWebSearch = useCallback(() => {
    const nextValue = !webSearchEnabled;
    if (nextValue && !effectiveWebSearch.valid) {
      setWebSearchEnabled(false);
      setIsUsagePinned(false);
      setShowWebSearchPanel(true);
      return;
    }
    setWebSearchEnabled(nextValue);
    setIsUsagePinned(false);
    setShowWebSearchPanel(true);
  }, [effectiveWebSearch.valid, setWebSearchEnabled, webSearchEnabled]);

  const handleSelectWebSearchOption = useCallback((selection) => {
    setWebSearchSelection(selection);
    const preview = resolveSessionWebSearchPreview({
      webSearchSelection: selection,
      webSearchConfig: normalizedWebSearchConfig,
      webSearchServiceStatus,
    });
    if (preview.valid) {
      setWebSearchEnabled(true);
      setShowWebSearchPanel(false);
    } else {
      setWebSearchEnabled(false);
    }
  }, [normalizedWebSearchConfig, setWebSearchEnabled, setWebSearchSelection, webSearchServiceStatus]);

  const handleOpenWebSearchSettings = useCallback(() => {
    setShowWebSearchPanel(false);
    setSettingsTab("general");
    setIsSettingsOpen(true);
    requestAnimationFrame(() => {
      const target = document.getElementById("settings-web-search-section");
      target?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  }, [setIsSettingsOpen, setSettingsTab]);

  const handleSubmitComposerMessage = useCallback(async () => {
    setShowReasoningMenu(false);
    const { input: storeInputAtSubmit, currentSessionId: sessionAtSubmit, currentWorkspace: workspaceAtSubmit } = useAppStore.getState();
    const imagesToSend = [...pendingImages];
    const contextMentionsToSend = [...contextMentions];
    const attachedFilesToSend = attachedFiles.map((file) => normalizeAttachedFile(file));
    const knowledgeToSend = knowledgeReferences.map(reference => ({ ...reference }));
    const knowledgeOwnerToSend = knowledgeOwnerKey;
    const lockedIntentToConsume = lockedComposerIntent;
    const commandToConsume = selectedCommand;
    const request = currentWorkspace ? parseCollaborationCommand(draftInput) : null;
    if (request !== null && (!request || composerRunActive) && !skillChips.length && !imagesToSend.length && !attachedFilesToSend.length &&
        !contextMentionsToSend.length && !knowledgeToSend.length) {
      const live = useAppStore.getState();
      if (composerRunActive && live.enableSessionCollaboration(activeSessionKey, live.currentTurnId)) {
        if (request && (!guidanceTarget || !await live.guideWorkspaceRun({ text: request, target: guidanceTarget }))) {
          setDraftInput(request);
          setStoreInput(request);
          return;
        }
        closeSlashMenu();
        setDraftInput("");
        setStoreInput("", { preserveLockedComposerIntent: true });
        return;
      } else if (!request) {
        setLockedComposerCommand("collaborate");
        closeSlashMenu();
        setDraftInput("");
        setStoreInput("", { preserveLockedComposerIntent: true });
        return;
      }
    }
    const composerIntent = {
      mainModeKey: "main_mode",
      lockedComposerIntent: lockedIntentToConsume,
      ...(commandToConsume?.mode === "grill" ? { lockedComposerGrill: true } : {}),
      ...(commandToConsume?.mode === "rules" ? { lockedComposerRules: true } : {}),
      ...(commandToConsume?.mode === "collaborate" || request !== null ? { sessionCollaboration: true } : {}),
      subagentPreference: preferSubagents ? "preferred" : "unspecified",
    };
    const textToSend = skillChips.length
      ? encodeSkillDraft(resolveComposerSubmissionText(request ?? draftInput, composerIntent, language), skillChips)
      : request ?? draftInput;
    if (composerIntent.sessionCollaboration && !textToSend.trim()) {
      textareaRef.current?.focus();
      return;
    }
    if (!currentWorkspace && (commandToConsume?.mode === "rules" || parseProjectInitCommand(draftInput))) {
      setAttachmentNotice(language === "en" ? "Open a project to write AGENTS.md rules." : "请先打开项目，再编写 AGENTS.md 规则。");
      return;
    }
    const hasPayload =
      textToSend.trim().length > 0 ||
      commandToConsume !== null ||
      knowledgeToSend.length > 0 ||
      contextMentions.length > 0 ||
      attachedFiles.length > 0 ||
      imagesToSend.length > 0;

    if (!hasPayload || submitPendingRef.current || draftOwnerKey !== knowledgeOwnerKey) {
      return;
    }
    submitPendingRef.current = true;
    setIsSubmitPending(true);
    closeSlashMenu();
    closeSkillMenu();
    setKnowledgeSession(null);
    try {
      let acceptedWorkspace: { sessionKey: string; sessionEpoch: string } | undefined;
      const accepted = await Promise.resolve(onSendMessage(textToSend, imagesToSend, {
        onWorkspaceAccepted: (owner) => { acceptedWorkspace = owner; },
        workspaceComposerIntentSnapshot: composerIntent,
        workspaceSubmissionPayloadSnapshot: {
          contextMentions: contextMentionsToSend,
          attachedFiles: attachedFilesToSend,
          knowledgeReferences: knowledgeToSend,
        },
      }));
      if (accepted !== true) {
        return;
      }

      const canCleanDraft = (state) => {
        if (state.currentWorkspace !== workspaceAtSubmit) return false;
        if (state.currentSessionId === sessionAtSubmit) return knowledgeOwnerRef.current === knowledgeOwnerToSend;
        if (sessionAtSubmit !== null || !acceptedWorkspace) return false;
        const scope = resolveSessionWorkspaceKey(state.currentWorkspace);
        return resolveSessionRuntimeKey(scope, state.currentSessionId) === acceptedWorkspace.sessionKey &&
          state.sessionsByWorkspace[scope]?.some((session) => session.id === state.currentSessionId && session.planLifecycleEpoch === acceptedWorkspace.sessionEpoch);
      };
      const submittedReferences = new Set(skillChips.map(({ reference }) => reference));
      const discardSubmittedSkills = (current: string) => {
        if (current === encodedDraft) return "";
        if (!submittedReferences.size) return current;
        const draft = decodeSkillDraft(current);
        return encodeSkillDraft(draft.text === draftInput ? "" : draft.text,
          draft.skills.filter(({ reference }) => !submittedReferences.has(reference)));
      };
      setEncodedDraft((current) => {
        return canCleanDraft(useAppStore.getState()) ? discardSubmittedSkills(current) : current;
      });
      setKnowledgeReferences(current => knowledgeOwnerRef.current === knowledgeOwnerToSend &&
        JSON.stringify(current) === JSON.stringify(knowledgeToSend) ? [] : current);

      const latestState = useAppStore.getState();
      if (canCleanDraft(latestState) && latestState.input) {
        const nextStoreInput = latestState.input === storeInputAtSubmit ? "" : discardSubmittedSkills(latestState.input);
        if (nextStoreInput !== latestState.input) {
          lastSyncedStoreInput.current = nextStoreInput;
          setStoreInput(nextStoreInput, { preserveLockedComposerIntent: true });
        }
      }
      // A locked intent is a one-shot capability owned by this exact accepted
      // submission. Clear it with a value CAS even if a busy Run kept or
      // changed the Store input while durable admission was pending.
      if (
        lockedIntentToConsume &&
        latestState.lockedComposerIntent === lockedIntentToConsume
      ) {
        setLockedComposerIntent(null);
      }
      if (commandToConsume) {
        if (latestState.lockedComposerCommand === commandToConsume) {
          setLockedComposerCommand(null);
        } else if (activeSessionKey && latestState.runtimeBySessionKey[activeSessionKey]?.lockedComposerCommand === commandToConsume) {
          latestState.updateRuntimeForSession(activeSessionKey, { lockedComposerCommand: null });
        }
      }
      setPendingImages((currentImages) => (
        currentImages.length === imagesToSend.length &&
        currentImages.every((image, index) => image === imagesToSend[index])
          ? []
          : currentImages
      ));
      if (
        latestState.contextMentions.length === contextMentionsToSend.length &&
        latestState.contextMentions.every(
          (mention, index) => mention === contextMentionsToSend[index],
        )
      ) {
        setContextMentions([]);
      }
      const latestAttachedFiles = latestState.attachedFiles.map((file) => normalizeAttachedFile(file));
      if (
        latestAttachedFiles.length === attachedFilesToSend.length &&
        latestAttachedFiles.every((file, index) => (
          JSON.stringify(file) === JSON.stringify(attachedFilesToSend[index])
        ))
      ) {
        setAttachedFiles([]);
      }
    } catch (error) {
      console.error("Failed to admit composer submission:", error);
    } finally {
      submitPendingRef.current = false;
      setIsSubmitPending(false);
    }
  }, [activeSessionKey, attachedFiles, closeSlashMenu, closeSkillMenu, composerRunActive, contextMentions, currentWorkspace, draftInput, draftOwnerKey, encodedDraft, guidanceTarget, knowledgeReferences, knowledgeOwnerKey, language, lockedComposerIntent, onSendMessage, pendingImages, preferSubagents, selectedCommand, setLockedComposerCommand, setLockedComposerIntent, setStoreInput, skillChips]);

  const handleGuideCurrentRun = useCallback(async () => {
    const guidanceText = draftInput.trim();
    if (!guidanceEligible || !guidanceText) return;

    const latest = useAppStore.getState();
    if (!guidanceTarget) return;
    const accepted = runtimeV2Guidance
      ? await latest.guideWorkspaceRun({ text: guidanceText, target: guidanceTarget })
      : latest.setActiveGuidance(guidanceText, guidanceTarget);
    if (!accepted) return;
    closeMentionMenu();
    closeSlashMenu();
    setDraftInput((currentDraft) => currentDraft === draftInput ? "" : currentDraft);
    if (useAppStore.getState().input === draftInput) {
      setStoreInput("", { preserveLockedComposerIntent: true });
    }
  }, [closeMentionMenu, closeSlashMenu, draftInput, guidanceEligible, guidanceTarget, runtimeV2Guidance, setStoreInput]);

  // ── Handle textarea change (detect @ typing) ──
  const resizeTextarea = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    // Measure the intrinsic height. CSS owns rows, min-height and the
    // viewport cap, including height-only resizes and zoom changes.
    textarea.style.height = "auto";
    textarea.style.height = `${textarea.scrollHeight}px`;
  }, []);

  useLayoutEffect(() => {
    resizeTextarea();
  }, [activeDiffTask, draftInput, resizeTextarea, resolvedComposerFontSize]);

  useEffect(() => {
    const shell = composerShellRef.current;
    if (!shell) return;
    let width = shell.clientWidth;
    let frame: number | undefined;
    const observer = new ResizeObserver(() => {
      if (width === shell.clientWidth || frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (shell !== composerShellRef.current || width === shell.clientWidth) return;
        width = shell.clientWidth;
        resizeTextarea();
      });
    });
    observer.observe(shell);
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [composerShellRef, resizeTextarea]);

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    setDraftInput(value);

    const cursorPos = e.target.selectionStart ?? value.length;
    const nextKnowledgeSession = getKnowledgePickerSession(value, cursorPos);
    setKnowledgeSession(nextKnowledgeSession);
    if (nextKnowledgeSession) { closeMentionMenu(); closeSlashMenu(); closeSkillMenu(); return; }
    const textBeforeCursor = value.slice(0, cursorPos);
    const nextSkillSession = getSkillPickerSession(value, cursorPos);
    if (nextSkillSession) {
      if (!skillMenuOpenRef.current) {
        setSkillCandidates([]);
        setIsSkillsLoading(true);
        setSkillPickerError(false);
      }
      skillMenuOpenRef.current = true;
      setSkillSession(nextSkillSession);
      setShowSkillMenu(true);
      closeMentionMenu();
      closeSlashMenu();
      return;
    }
    if (showSkillMenu) closeSkillMenu();
    const slashSession = getSlashSession(value, cursorPos);

    if (parseMainDebugShortcut(value)) {
      slashAnchorRef.current = -1;
      closeSlashMenu();
    } else if (slashSession) {
      slashAnchorRef.current = slashSession.anchor;
      setSlashQuery(slashSession.query);
      setShowSlashMenu(true);
    } else if (showSlashMenu) {
      closeSlashMenu();
    }

    // Find the last @ before cursor
    const lastAtIndex = textBeforeCursor.lastIndexOf("@");
    if (lastAtIndex !== -1) {
      const charBefore = lastAtIndex > 0 ? textBeforeCursor[lastAtIndex - 1] : " ";
      const textAfterAt = textBeforeCursor.slice(lastAtIndex + 1);

      // Trigger if @ is at start or preceded by whitespace/newline,
      // and the text after @ contains no spaces (still typing the query)
      if (/[\s\n]/.test(charBefore) && !textAfterAt.includes(" ")) {
        mentionAnchorRef.current = lastAtIndex;
        setMentionQuery(textAfterAt);
        const shouldLoadWorkspaceFiles = !showMentionMenu;
        setShowMentionMenu(true);
        if (shouldLoadWorkspaceFiles) {
          void ensureWorkspaceFilesLoaded();
        }
        if (showSlashMenu) closeSlashMenu();
        return;
      }
    }

    // No active @ mention — close if open
    if (showMentionMenu) closeMentionMenu();
  };

  const handleSelectSkill = (candidate: SkillPickerCandidate) => {
    const textarea = textareaRef.current;
    if (!textarea || isComposingRef.current || Date.now() - compositionEndedAtRef.current < 140 ||
      isSkillsLoading || skillPickerError || !skillMenuOpenRef.current ||
      !isCurrentSkillOwner(skillLoadOwnerRef.current) || draftOwnerKey !== knowledgeOwnerKey ||
      !visibleSkillItems.some((item) => item.id === candidate.id && item.reference === candidate.reference)) return;

    const cursor = textarea.selectionStart;
    if (cursor !== textarea.selectionEnd) return;
    const currentSession = getSkillPickerSession(textarea.value, cursor);
    if (!currentSession || !skillSession || currentSession.anchor !== skillSession.anchor || currentSession.query !== skillSession.query) {
      closeSkillMenu();
      return;
    }
    const selection = removeSkillPickerToken(textarea.value, cursor, currentSession);
    if (!selection) return;
    const selectedSkills = skillChips.some(({ reference }) => reference === candidate.reference)
      ? skillChips : [...skillChips, { reference: candidate.reference, name: candidate.name }];
    const next = encodeSkillDraft(selection.value, selectedSkills);
    setEncodedDraft(next);
    setStoreInput(next, { preserveLockedComposerIntent: true });
    closeSkillMenu();
    textarea.focus();
    requestAnimationFrame(() => {
      if (textareaRef.current === textarea && textarea.value === selection.value) textarea.selectionStart = textarea.selectionEnd = selection.cursor;
    });
  };

  const removeSkillChip = (reference: string) => {
    const next = encodeSkillDraft(draftInput, skillChips.filter((skill) => skill.reference !== reference));
    setEncodedDraft(next);
    setStoreInput(next, { preserveLockedComposerIntent: true });
    textareaRef.current?.focus();
  };

  const handleSkillPickerKey = (event: React.KeyboardEvent): boolean => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      setHighlightedSkillIndex((index) => Math.max(0, Math.min(visibleSkillItems.length - 1, index + direction)));
      return true;
    }
    if ((event.key === "Enter" && !event.altKey && !event.shiftKey) || (event.key === "Tab" && !event.shiftKey)) {
      event.preventDefault();
      const candidate = visibleSkillItems[highlightedSkillIndex];
      if (candidate) handleSelectSkill(candidate);
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      closeSkillMenu();
      return true;
    }
    return false;
  };

  // ── Select a file from the mention menu ──
  const handleSelectMention = (relPath: string) => {
    const absolutePath = currentWorkspace
      ? `${currentWorkspace}/${relPath}`
      : relPath;

    if (!contextMentions.includes(absolutePath)) {
      setContextMentions([...contextMentions, absolutePath]);
    }

    // Remove the "@query" text from the input
    const anchor = mentionAnchorRef.current;
    if (anchor >= 0) {
      const cursorPos = textareaRef.current?.selectionStart ?? draftInput.length;
      const before = draftInput.slice(0, anchor);
      const after = draftInput.slice(cursorPos);
      const nextValue = before + after;
      setDraftInput(nextValue);
      setStoreInput(encodeSkillDraft(nextValue, skillChips), { preserveLockedComposerIntent: true });

      // Move cursor to end of insertion point
      requestAnimationFrame(() => {
        if (textareaRef.current) {
          const newPos = anchor;
          textareaRef.current.selectionStart = textareaRef.current.selectionEnd = newPos;
        }
      });
    }

    closeMentionMenu();
    textareaRef.current?.focus();
  };

  const handleRemoveMention = (filePath: string) => {
    setContextMentions(contextMentions.filter((f: string) => f !== filePath));
  };

  const handleRemoveAttachedFile = (filePath: any) => {
    const targetKey = attachmentIdentity(filePath);
    setAttachedFiles(attachedFiles.filter((f: any) => attachmentIdentity(f) !== targetKey));
  };

  // ── Keyboard navigation inside textarea + mention menu ──
  const handleKeyDown = (e: React.KeyboardEvent) => {
    const nativeEvent = e.nativeEvent as KeyboardEvent & { isComposing?: boolean };
    const justFinishedComposition = Date.now() - compositionEndedAtRef.current < 140;
    const isImeKeyInput = isComposingRef.current || nativeEvent.isComposing || e.keyCode === 229 || justFinishedComposition;
    if (!isImeKeyInput && knowledgePickerRef.current?.handleKeyDown(e)) return;
    if (
      !activeDiffTask &&
      e.key === "Tab" &&
      e.shiftKey &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !isImeKeyInput
    ) {
      e.preventDefault();
      e.stopPropagation();
      closeMentionMenu();
      closeSlashMenu();
      closeSkillMenu();
      setDismissedSuggestedIntentKey(null);
      setLockedComposerIntent(lockedComposerIntent === "plan" ? null : "plan");
      requestAnimationFrame(() => textareaRef.current?.focus());
      return;
    }
    if (
      e.key === "Enter" &&
      isImeKeyInput
    ) {
      return;
    }

    if (showSkillMenu && !isImeKeyInput && handleSkillPickerKey(e)) return;

    if (showMentionMenu) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setHighlightedIndex(prev => Math.min(prev + 1, mentionResults.length - 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setHighlightedIndex(prev => Math.max(prev - 1, 0));
        return;
      }
      if ((e.key === "Enter" && !e.altKey && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        if (mentionResults.length > 0 && highlightedIndex < mentionResults.length) {
          handleSelectMention(mentionResults[highlightedIndex]);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeMentionMenu();
        return;
      }
    }

    if (showSlashMenu) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setHighlightedSlashIndex((prev) => Math.min(prev + 1, Math.max(0, visibleSlashItems.length - 1)));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setHighlightedSlashIndex((prev) => Math.max(prev - 1, 0));
        return;
      }
      if ((e.key === "Enter" && !e.altKey && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        if (visibleSlashItems.length > 0 && highlightedSlashIndex < visibleSlashItems.length) {
          const slashItem = visibleSlashItems[highlightedSlashIndex];
          handleSelectSlashItem(slashItem);
        } else if (e.key === "Enter" && !e.altKey && draftInput.trim().startsWith("/")) {
          handleSubmitComposerMessage();
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeSlashMenu();
        return;
      }
    }

    if (e.key === "Enter" && e.altKey) {
      return;
    }

    // Normal send on Enter (no mention menu open)
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && !showMentionMenu && !showSlashMenu && !showSkillMenu) {
      e.preventDefault();
      handleSubmitComposerMessage();
    }
  };

  // ── Helper: extract display name from path ──
  const displayName = (path: any) => normalizeAttachedFile(path).displayName || String(path).split("/").pop() || String(path);
  const composerPlaceholder = activeDiffTask
    ? "..."
    : language === "en"
          ? "Describe what you need; / for plans or rules, # for references..."
          : "输入需求，/ 选择计划或规则，# 选择资料...";

  return (
    <>
      {projectInitReview && (
        <ProjectInitReviewModal
          language={language === "en" ? "en" : "zh"}
          themeMode={themeMode}
          phase={projectInitReview.phase}
          preview={projectInitReview.preview}
          errorMessage={projectInitReview.errorMessage}
          onConfirm={handleConfirmProjectInit}
          onCancel={closeProjectInitReview}
          onRegenerate={handleRegenerateProjectInit}
          onEditDraft={content => setProjectInitReview(review => {
            if (!review?.preview || review.phase !== "review") return review;
            try { return { ...review, preview: updateProjectRulesPreview(review.preview, content), errorMessage: null }; }
            catch (error) { return { ...review, errorMessage: error instanceof Error ? error.message : String(error) }; }
          })}
        />
      )}
      <div
        className={`absolute chat-overlay-inset ${showUsageTooltip || showSlashMenu ? "z-50" : "z-20 has-[.composer-permissions-panel,.composer-reasoning-panel]:z-50"} pointer-events-none flex justify-center`}
        style={{ bottom: `calc(env(safe-area-inset-bottom, 0px) + 1.5rem - ${COMPOSER_BOTTOM_EXTENSION_PX}px)` }}
      >
        <div
          ref={composerShellRef}
          data-testid="composer-shell"
          className={`chat-content-width flex flex-col relative pointer-events-auto transition-shadow ${isDragOver ? 'ring-2 ring-[var(--accent)] ring-offset-2 ring-offset-[#000000]' : ''}`}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >

        {/* Action Diff Card */}

        {showMainOnboarding && (
          <MainOnboardingPanel
            language={language === "en" ? "en" : "zh"}
            themeMode={themeMode}
            onDismiss={dismissMainOnboarding}
          />
        )}

        {suggestedComposerIntent && suggestedComposerIntentLabel && !activeDiffTask && !composerRunActive && (
          <div className="relative z-30 mb-2 flex justify-center px-3">
            <div className="flex max-w-full items-center justify-between gap-3 rounded-full border border-[#27272a] bg-[#050507] px-3 py-2 text-[11px] text-[#d4d4d8]">
              <span className="truncate">
                {composerIntentSuggestionKind === "explicit_conflict" && explicitComposerIntentLabel
                  ? (
                    <>
                      {language === "en" ? "Explicit " : "已选择 "}
                      <span className="font-semibold" style={{ color: "var(--accent-light)" }}>{explicitComposerIntentLabel}</span>
                      {language === "en" ? "; switch to " : "；内容也像 "}
                      <span className="font-semibold" style={{ color: "var(--accent-light)" }}>{suggestedComposerIntentLabel}</span>
                      {language === "en" ? " instead?" : "，要改用它吗？"}
                    </>
                  )
                  : (
                    <>
                      {language === "en" ? "Use" : "使用"} <span className="font-semibold" style={{ color: "var(--accent-light)" }}>{suggestedComposerIntentLabel}</span>
                      {" "}
                      {suggestedComposerIntentIsOutputStyle
                        ? (language === "en" ? "output style for this turn?" : "输出方式处理本轮请求？")
                        : (language === "en" ? "intent for this turn?" : "按这个意图处理本轮请求？")}
                    </>
                  )}
              </span>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => setLockedComposerIntent(suggestedComposerIntent)}
                  className="rounded-full border px-2.5 py-1 text-[10px] font-semibold transition-colors hover:bg-[#18181b]"
                  style={{ borderColor: "var(--accent-subtle-border)", color: "var(--accent-light)" }}
                >
                  {composerIntentSuggestionKind === "explicit_conflict"
                    ? language === "en" ? "Switch" : "改用"
                    : language === "en" ? "Confirm" : "确认"}
                </button>
                <button
                  type="button"
                  onClick={() => setDismissedSuggestedIntentKey(composerIntentSuggestion?.inputKey || draftInput.trim())}
                  className="rounded-full border border-[#27272a] px-2.5 py-1 text-[10px] text-[#a1a1aa] transition-colors hover:bg-[#18181b]"
                >
                  {language === "en" ? "Ignore" : "忽略"}
                </button>
              </div>
            </div>
          </div>
        )}

        <div
          data-testid="composer-input-shell"
          className={`relative ${showUsageTooltip ? "z-50" : "z-20 has-[.composer-permissions-panel,.composer-reasoning-panel]:z-50"} flex flex-col bg-[var(--surface-2)] ${activeDiffTask ? "rounded-b-xl" : "rounded-xl"}`}
          style={{ paddingBottom: COMPOSER_BOTTOM_EXTENSION_PX }}
        >

          {attachmentNotice && (
            <div className="flex items-center justify-between gap-3 px-4 pt-3 text-[11px] text-[#fbbf24]">
              <span className="min-w-0 truncate">{attachmentNotice}</span>
              <button
                type="button"
                onClick={() => setAttachmentNotice(null)}
                className="shrink-0 text-[#a1a1aa] hover:text-white"
                title={language === "en" ? "Dismiss" : "关闭"}
              >
                <IconClose className="w-3 h-3" />
              </button>
            </div>
          )}

          {/* Attached files tags */}
          {attachedFiles.length > 0 && (
            <div className="flex flex-wrap gap-2 px-4 pt-3">
              {attachedFiles.map((filePath: any) => {
                const file = normalizeAttachedFile(filePath);
                const canvasReference = file.id.startsWith(CANVAS_FILE_REFERENCE_ID_PREFIX);
                const label = canvasReference ? file.path : displayName(filePath);
                return (
                  <div key={attachmentIdentity(filePath)} title={label} data-testid={canvasReference ? "composer-canvas-reference" : undefined} className="flex min-w-0 max-w-full items-center gap-1.5 bg-[#000000] border border-[var(--accent-subtle-border,#27272a)] text-[var(--accent-light,#a855f7)] text-[11px] font-mono px-2 py-1 rounded-md">
                    <IconFile className="w-3.5 h-3.5 shrink-0" /> <span className="truncate">{label}</span>
                    <button type="button" aria-label={language === "en" ? `Remove ${label}` : `移除 ${label}`} onClick={() => handleRemoveAttachedFile(filePath)} className="text-[#a1a1aa] hover:text-white ml-1"><IconClose className="w-3 h-3" /></button>
                  </div>
                );
              })}
            </div>
          )}

          {/* Context mentions (@-mentions) tags */}
          {contextMentions.length > 0 && (
            <div className={`flex flex-wrap gap-2 px-4 ${attachedFiles.length > 0 ? 'pt-2' : 'pt-3'}`}>
              {contextMentions.map((mention: string) => (
                <div key={mention} className="flex items-center gap-1.5 bg-[#000000] border border-[#27272a] text-[#e4e4e7] text-[11px] font-mono px-2 py-1 rounded-md">
                  <IconAt className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} /> {displayName(mention)}
                  <button onClick={() => handleRemoveMention(mention)} className="text-[#a1a1aa] hover:text-white ml-1"><IconClose className="w-3 h-3" /></button>
                </div>
              ))}
            </div>
          )}

          {/* Pending images preview */}
          {pendingImages.length > 0 && (
            <div className={`flex flex-wrap gap-2 px-4 ${attachedFiles.length > 0 || contextMentions.length > 0 ? 'pt-2' : 'pt-3'}`}>
              {pendingImages.map((dataUrl: string, index: number) => (
                <div key={index} className="relative group">
                  <img
                    src={dataUrl}
                    alt={`pasted-${index}`}
                    className="h-16 w-auto rounded-md border border-[#27272a] object-cover"
                  />
                  <button
                    onClick={() => setPendingImages(prev => prev.filter((_, i) => i !== index))}
                    className="absolute -top-1.5 -right-1.5 w-5 h-5 bg-[#27272a] hover:bg-[#3f3f46] rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                  >
                    <IconClose className="w-3 h-3 text-[#e4e4e7]" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {knowledgeReferences.length > 0 && <div className="flex flex-wrap gap-2 px-4 pt-2" data-testid="knowledge-selection-chips">
            {knowledgeReferences.map(reference => <span key={knowledgeReferenceIdentity(reference)} className="inline-flex max-w-full items-center gap-2 rounded-md border px-2 py-1 text-xs" style={{ color: "var(--surface-text)", borderColor: "var(--surface-border)", background: "var(--surface-2)" }}>
              <span className="truncate"># {reference.label || (reference.kind === "base" ? reference.kbId : reference.sourceId)}</span>
              <button type="button" aria-label={language === "en" ? "Remove knowledge source" : "移除知识资料"} onClick={() => setKnowledgeReferences(current => current.filter(item => knowledgeReferenceIdentity(item) !== knowledgeReferenceIdentity(reference)))}><IconClose className="h-3 w-3" /></button>
            </span>)}
          </div>}
          {skillChips.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-4 pt-2.5" data-testid="skill-selection-chips">
              {skillChips.map(({ reference, name }) => (
                <span key={reference} data-testid="skill-selection-chip" title={name}
                  className="inline-flex h-7 max-w-full select-none items-center gap-1.5 rounded-md border border-[var(--accent-subtle-border)] bg-[var(--accent-subtle)] pl-2 pr-1 text-xs font-medium text-[var(--surface-text-strong)]">
                  <IconBook className="h-3.5 w-3.5 shrink-0 text-[var(--accent-hover)]" aria-hidden="true" />
                  <span className="truncate">{name}</span>
                  <button type="button" aria-label={language === "en" ? `Remove Skill ${name}` : `移除技能 ${name}`}
                    className="grid size-5 shrink-0 place-items-center rounded text-[var(--surface-text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--surface-text-strong)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                    onClick={() => removeSkillChip(reference)}>
                    <IconClose className="h-3 w-3" aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
          )}
          <div className="relative">
            <textarea
              ref={textareaRef}
              data-testid="composer-textarea"
              role={showSkillMenu || showSlashMenu ? "combobox" : undefined}
              aria-haspopup={showSkillMenu || showSlashMenu ? "listbox" : undefined}
              aria-controls={showSkillMenu ? skillPickerListId : showSlashMenu ? "main-slash-command-menu" : undefined}
              aria-expanded={showSkillMenu || showSlashMenu}
              aria-activedescendant={
                showSkillMenu && !isSkillsLoading && visibleSkillItems[highlightedSkillIndex]
                  ? skillPickerOptionId(highlightedSkillIndex)
                  : showSlashMenu && visibleSlashItems[highlightedSlashIndex]
                  ? `main-shortcut-option-${visibleSlashItems[highlightedSlashIndex].kind === "workspace_command" ? (visibleSlashItems[highlightedSlashIndex].optionId || "rules") : visibleSlashItems[highlightedSlashIndex].item.intent}`
                  : undefined
              }
              aria-autocomplete={showSkillMenu || showSlashMenu ? "list" : undefined}
              className="block max-h-[36vh] min-h-[3rem] w-full resize-none overflow-x-hidden overflow-y-auto border-none bg-transparent px-4 pb-1.5 pt-2.5 text-[13px] leading-relaxed text-[var(--surface-text)] outline-none placeholder:text-[var(--surface-text-muted)]"
              style={{ fontSize: `${resolvedComposerFontSize}px` }}
              rows={activeDiffTask ? 1 : 2}
              placeholder={composerPlaceholder}
              value={draftInput}
              onChange={handleInputChange}
              onKeyDown={handleKeyDown}
              onSelect={(event) => {
                if (knowledgeSession) {
                  const textarea = event.currentTarget;
                  const current = getKnowledgePickerSession(textarea.value, textarea.selectionStart);
                  if (!current || textarea.selectionStart !== textarea.selectionEnd || current.anchor !== knowledgeSession.anchor) setKnowledgeSession(null);
                  else setKnowledgeSession(current);
                }
                if (!showSkillMenu) return;
                const textarea = event.currentTarget;
                const session = getSkillPickerSession(textarea.value, textarea.selectionStart);
                if (!session || textarea.selectionStart !== textarea.selectionEnd || session.anchor !== skillSession?.anchor) closeSkillMenu();
                else setSkillSession(session);
              }}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
                compositionEndedAtRef.current = Date.now();
              }}
              onPaste={handlePaste}
            />

            <KnowledgePicker ref={knowledgePickerRef} session={knowledgeSession} ownerKey={knowledgeOwnerKey} selected={knowledgeReferences} language={language === "en" ? "en" : "zh"}
              onClose={() => setKnowledgeSession(null)} onComplete={(references, session) => {
                const textarea = textareaRef.current;
                if (!textarea || isComposingRef.current || Date.now() - compositionEndedAtRef.current < 140 || textarea.selectionStart !== textarea.selectionEnd) return;
                const applied = applyKnowledgePickerSelection(textarea.value, textarea.selectionStart, session);
                if (!applied) { setKnowledgeSession(null); return; }
                setKnowledgeReferences(references);
                setDraftInput(applied.value);
                setStoreInput(encodeSkillDraft(applied.value, skillChips), { preserveLockedComposerIntent: true });
                setKnowledgeSession(null);
                textarea.focus();
                requestAnimationFrame(() => { if (textareaRef.current === textarea && textarea.value === applied.value) textarea.selectionStart = textarea.selectionEnd = applied.cursor; });
              }} />

            {showSkillMenu && (
              <ComposerSkillPicker
                popupRef={skillMenuRef}
                language={language === "en" ? "en" : "zh"}
                query={skillQuery}
                items={visibleSkillItems}
                highlighted={highlightedSkillIndex}
                loading={isSkillsLoading}
                loadError={skillPickerError}
                onHighlight={setHighlightedSkillIndex}
                onSelect={handleSelectSkill}
                onManage={onOpenSkills ? () => {
                  closeSkillMenu();
                  textareaRef.current?.focus();
                  onOpenSkills();
                } : undefined}
              />
            )}

            {/* ── @ Mention dropdown ── */}
            {showMentionMenu && (
              <div
                ref={mentionDropRef}
                className="absolute left-4 bottom-full mb-1 w-80 bg-[#09090b] border border-[#27272a] rounded-lg overflow-hidden z-50 flex flex-col"
              >
                {/* Search header */}
                <div className="p-2 border-b border-[#27272a] flex items-center gap-2 text-[#e4e4e7] bg-[#000000]">
                  <IconSearch className="w-3 h-3 text-[#a1a1aa]" />
                  <span className="text-[11px] text-[#a1a1aa] truncate">
                    {mentionSearchLabel}
                  </span>
                  {isFilesLoading && (
                    <span className="text-[10px] text-[#71717a] ml-auto">{filesLoadingLabel}</span>
                  )}
                  {!isFilesLoading && (
                    <span className="text-[10px] text-[#52525b] ml-auto">{fileCountLabel}</span>
                  )}
                </div>

                {/* File list */}
                <div className="max-h-52 overflow-y-auto">
                  {!currentWorkspace ? (
                    <div className="px-3 py-3 text-[11px] text-[#a1a1aa] text-center">{noWorkspaceLabel}</div>
                  ) : mentionResults.length === 0 ? (
                    <div className="px-3 py-3 text-[11px] text-[#a1a1aa] text-center">
                      {noMatchLabel}
                    </div>
                  ) : (
                    mentionResults.map((relPath: string, idx: number) => (
                      <button
                        key={relPath}
                        onClick={() => handleSelectMention(relPath)}
                        className={`w-full flex items-center gap-2 px-3 py-2 text-xs transition-colors ${
                          idx === highlightedIndex
                            ? "bg-[#18181b] text-white"
                            : "text-[#e4e4e7] hover:bg-[#18181b]"
                        }`}
                      >
                        <IconFile className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                        <span className="font-mono truncate">{relPath}</span>
                      </button>
                    ))
                  )}
                </div>

                {/* Keyboard hint */}
                <div className="px-3 py-1.5 border-t border-[#27272a] flex items-center gap-3 text-[10px] text-[#52525b]">
                  <span>{mentionHintUpDown}</span>
                  <span>{mentionHintEnter}</span>
                  <span>{mentionHintEsc}</span>
                </div>
              </div>
            )}

            {showSlashMenu && (
              <div
                id="main-slash-command-menu"
                ref={slashMenuRef}
                role="listbox"
                aria-label={language === "en" ? "MAIN slash commands" : "MAIN 斜杠命令"}
                className={`absolute left-4 bottom-full mb-1 w-[min(34rem,calc(100%-2rem))] max-w-[34rem] rounded-lg border overflow-hidden z-50 flex flex-col ${
                  isLightTheme
                    ? "border-[#d4d4d8] bg-white text-[#111827]"
                    : "border-[#27272a] bg-[#09090b] text-[#e4e4e7]"
                }`}
              >
                <div className={`flex items-center gap-2 border-b p-2 ${
                  isLightTheme ? "border-[#d4d4d8] bg-[#f8fafc]" : "border-[#27272a] bg-[#000000]"
                }`}>
                  <IconCode className="w-3.5 h-3.5" style={{ color: isLightTheme ? "var(--accent-hover)" : "var(--accent-light)" }} />
                  <span className={`truncate text-[11px] ${isLightTheme ? "text-[#52525b]" : "text-[#a1a1aa]"}`}>{mainIntentSearchLabel}</span>
                  <span
                    className="ml-auto shrink-0 text-[10px] font-semibold"
                    style={{ color: isLightTheme ? "var(--accent-hover)" : "var(--accent-light)" }}
                  >
                    {language === "en" ? "MAIN Shortcut" : "MAIN 快捷入口"}
                  </span>
                </div>

                <div className="overflow-visible px-2 py-2">
                  {filteredSlashItems.length === 0 && projectInitSlashItems.length === 0 ? (
                    <div className={`px-3 py-4 text-center text-[11px] ${isLightTheme ? "text-[#71717a]" : "text-[#a1a1aa]"}`}>{mainIntentEmptyLabel}</div>
                  ) : (
                    (groupedSlashItems[0]?.groups || []).map(([groupName, items]) => (
                      <div key={groupName} className="py-1">
                        <div
                          className="px-3 pb-1 pt-1 text-[10px] font-semibold uppercase tracking-[0.16em]"
                          style={{ color: isLightTheme ? "var(--accent-hover)" : "var(--accent-light)" }}
                        >
                          {groupName}
                        </div>
                        {items.map((item) => {
                          const displayItem = item.kind === "main_intent" ? item.item : item;
                          const index = visibleSlashItems.findIndex((candidate) => candidate.key === item.key);
                          const isActive = index === highlightedSlashIndex;
                          const optionId = item.kind === "workspace_command" ? (item.optionId || "rules") : displayItem.intent;
                          return (
                            <button
                              key={item.key}
                              id={`main-shortcut-option-${optionId}`}
                              role="option"
                              aria-selected={isActive}
                              aria-disabled={item.disabled || undefined}
                              disabled={item.disabled}
                              data-testid={`main-shortcut-item-${optionId}`}
                              onClick={() => handleSelectSlashItem(item)}
                              className={`w-full rounded-md px-3 py-2 text-left transition-colors ${item.disabled ? "cursor-not-allowed opacity-55" : ""}`}
                              style={{
                                backgroundColor: isActive
                                  ? "var(--accent-subtle)"
                                  : "transparent",
                              }}
                              onMouseEnter={(event) => {
                                if (!isActive) event.currentTarget.style.backgroundColor = "var(--accent-subtle)";
                              }}
                              onMouseLeave={(event) => {
                                if (!isActive) event.currentTarget.style.backgroundColor = "transparent";
                              }}
                            >
                              <div className="min-w-0">
                                <div
                                  className="truncate text-[12px] font-semibold"
                                  style={{ color: isLightTheme ? "var(--accent-hover)" : "var(--accent-light)" }}
                                >
                                  {displayItem.command}
                                </div>
                                <div className={`mt-0.5 text-[11px] leading-snug ${isLightTheme ? "text-[#52525b]" : "text-[#a1a1aa]"}`}>
                                  {displayItem.description}
                                </div>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    ))
                  )}
                </div>

                <div className={`flex items-center gap-3 border-t px-3 py-1.5 text-[10px] ${
                  isLightTheme ? "border-[#d4d4d8] text-[#71717a]" : "border-[#27272a] text-[#52525b]"
                }`}>
                  <span>{mentionHintUpDown}</span>
                  <span>{mentionHintEnter}</span>
                  <span>{mentionHintEsc}</span>
                  <span className="ml-auto" style={{ color: isLightTheme ? "var(--accent-hover)" : "var(--accent-light)" }}>{mainIntentHint}</span>
                </div>
              </div>
            )}

          </div>

          {(queuedTurnCount > 0 || activeGuidance) && (
            <div className={`border-t px-3 py-2 ${isLightTheme ? "border-[#e4e4e7] bg-[#fafafa]" : "border-[#27272a] bg-[#070709]"}`}>
              {queuedTurnCount > 0 && (
                <div
                  data-testid="composer-queued-message"
                  className={`flex min-h-9 items-center gap-2 rounded-md border px-3 py-2 text-[11px] ${
                    isLightTheme
                      ? "border-blue-200 bg-blue-50 text-blue-950"
                      : "border-[rgba(96,165,250,0.24)] bg-[rgba(37,99,235,0.08)] text-[#dbeafe]"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${isLightTheme ? "text-blue-700" : "text-[#93c5fd]"}`}>
                      {language === "en" ? `Queued · ${queuedTurnCount} turn${queuedTurnCount === 1 ? "" : "s"}` : `已排队 · ${queuedTurnCount} 个回合`}
                    </div>
                    <div className="max-h-28 overflow-y-auto">
                      {queuedRows.map(row => (
                        <div key={row.id} className="mt-0.5 flex items-center gap-2">
                          <div className="min-w-0 flex-1 truncate text-[12px] leading-snug">
                            {displaySkillMentions(row.text).trim() || (language === "en" ? "Turn with attachments or images" : "包含附件或图片的回合")}
                          </div>
                          {queuedGuidanceAvailable && row.guidanceSource && (
                            <button
                              type="button"
                              data-testid="composer-guide-queued-message"
                              onClick={async () => {
                                if (guidanceTarget && !await useAppStore.getState().guideWorkspaceRun({
                                  ...row.guidanceSource, target: guidanceTarget,
                                })) {
                                  setAttachmentNotice(language === "en" ? "Guidance could not be confirmed. Check the current turn and queue." : "引导未能确认，请查看当前回合和队列。");
                                }
                              }}
                              className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-emerald-600/40 px-2 transition-colors hover:bg-emerald-600/10"
                            >
                              <IconZap className="h-3.5 w-3.5" />
                              {language === "en" ? "Guide current turn" : "引导当前回合"}
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}
              {activeGuidance && (
                <div
                  data-testid="composer-active-guidance"
                  className={`${queuedTurnCount > 0 ? "mt-2" : ""} flex min-h-9 items-center gap-2 rounded-md border px-3 py-2 text-[11px] ${
                    isLightTheme
                      ? "border-emerald-200 bg-emerald-50 text-emerald-950"
                      : "border-[rgba(52,211,153,0.24)] bg-[rgba(16,185,129,0.08)] text-[#bbf7d0]"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${isLightTheme ? "text-emerald-700" : "text-[#86efac]"}`}>
                      {language === "en" ? "Guiding current run" : "正在引导当前执行"}
                    </div>
                    <div className="mt-0.5 truncate text-[12px] leading-snug">{activeGuidancePreview}</div>
                  </div>
                  <button
                    type="button"
                    data-testid="composer-guidance-undo-button"
                    onClick={clearActiveGuidance}
                    className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md border transition-colors ${
                      isLightTheme
                        ? "border-emerald-200 bg-white text-emerald-700 hover:bg-emerald-100"
                        : "border-[#34343b] bg-[#050507] text-[#a1a1aa] hover:border-[#52525b] hover:text-white"
                    }`}
                    title={language === "en" ? "Undo guidance before it is consumed" : "在引导被消费前撤销"}
                  >
                    <IconClose className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>
          )}

          <div data-testid="composer-input-toolbar" className="flex items-center justify-between gap-3 px-3 py-1">
            <div className="relative flex min-w-0 flex-wrap items-center gap-2">

              <div
                key={activeProfile}
                ref={usageRef}
                className="relative flex items-center"
                onMouseEnter={() => {
                  setUsageOwnerProfile(activeProfile);
                  setIsUsageHovered(true);
                  setUsageDismissed(false);
                }}
                onMouseLeave={() => {
                  setIsUsageHovered(false);
                  if (!isUsageFocused) setUsageDismissed(false);
                }}
                onBlur={(event) => {
                  if (omlxFocusTransitionRef.current || isOmlxCacheClearing) return;
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setIsUsageFocused(false);
                    setIsUsagePinned(false);
                    if (!isUsageHovered) setUsageDismissed(false);
                  }
                }}
              >
                <button
                  ref={usageTriggerRef}
                  type="button"
                  data-testid={isCloudProfile ? "composer-cloud-usage-trigger" : "composer-local-context-usage"}
                  aria-label={usageTriggerLabel}
                  aria-expanded={showUsageTooltip}
                  aria-controls={isOmlxLocalProfile && showUsageTooltip ? usageTooltipId : undefined}
                  aria-describedby={!isOmlxLocalProfile && showUsageTooltip ? usageTooltipId : undefined}
                  onFocus={() => {
                    if (suppressNextUsageFocusRef.current) {
                      suppressNextUsageFocusRef.current = false;
                      return;
                    }
                    setUsageOwnerProfile(activeProfile);
                    setIsUsageFocused(true);
                    setUsageDismissed(false);
                  }}
                  onClick={() => {
                    setShowWebSearchPanel(false);
                    setShowMainOnboarding(false);
                    setShowReasoningMenu(false);
                    setUsageOwnerProfile(activeProfile);
                    const shouldPin = usageDismissed || !isUsagePinned;
                    setIsUsagePinned(shouldPin);
                    setUsageDismissed(!shouldPin);
                  }}
                  className={`panel-tab-icon-button flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] p-0 transition-all duration-150 ${showUsageTooltip ? "is-active" : ""}`}
                >
                  {isCloudProfile ? (
                    <IconGauge className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <ContextRing percentage={usagePercent} themeMode={themeMode} />
                  )}
                </button>
                {showUsageTooltip && (
                  <div
                    id={usageTooltipId}
                    role={isOmlxLocalProfile ? "region" : "tooltip"}
                    aria-label={isOmlxLocalProfile ? (usageEnglish ? "Local context and oMLX disk cache" : "本地上下文与 oMLX 硬盘缓存") : undefined}
                    data-testid={usageTooltipId}
                    className="absolute bottom-full left-0 z-50 pb-2 select-text"
                  >
                    <div className="composer-usage-card">
                      {isCloudProfile ? (
                        <>
                          <div className="composer-usage-head">
                            <span className="composer-usage-title">{usageTriggerLabel}</span>
                          </div>
                          <div
                            data-testid="composer-context-estimate"
                            className="composer-usage-row is-first"
                          >
                            <span className="composer-usage-label">{contextLabel}</span>
                            <span className="composer-usage-value">{cloudContextEstimate}</span>
                          </div>
                          <div className="composer-usage-divider" />
                          <div
                            data-testid="composer-turn-api-usage"
                            className="composer-usage-row is-first"
                            style={{ marginTop: 0 }}
                          >
                            <span className="composer-usage-label">{apiLabel}</span>
                            <span className="composer-usage-value">{apiUsageValue}</span>
                          </div>
                          {apiExtraLines.length > 0 && (
                            <div
                              data-testid="composer-turn-api-usage-details"
                              className="composer-usage-details"
                            >
                              {apiExtraLines.map((line) => (
                                <div key={line}>{line}</div>
                              ))}
                            </div>
                          )}
                        </>
                      ) : (
                        <>
                          <div className="composer-usage-head">
                            <span className="composer-usage-title">{usageEnglish ? "Context" : "上下文"}</span>
                            <span
                              data-testid="composer-local-context-percent"
                              className={`composer-usage-pill${
                                usagePercent > 90 ? " is-danger" : usagePercent >= 75 ? " is-warn" : ""
                              }`}
                            >
                              {usagePercent.toFixed(1)}%
                            </span>
                          </div>
                          <div className="composer-usage-bar" aria-hidden="true">
                            <div
                              className={`composer-usage-bar__fill${
                                usagePercent > 90 ? " is-danger" : usagePercent >= 75 ? " is-warn" : ""
                              }`}
                              style={{ width: `${usagePercent}%` }}
                            />
                          </div>
                          <div
                            data-testid="composer-context-estimate"
                            className="composer-usage-row"
                          >
                            <span className="composer-usage-label">{contextLabel}</span>
                            <span className="composer-usage-value is-compact">{localContextEstimate}</span>
                          </div>
                          {isOmlxLocalProfile && (
                            <OmlxSsdCacheSection
                              endpoint={localEndpoint}
                              apiKey={localApiKey}
                              language={usageEnglish ? "en" : "zh"}
                              themeMode={themeMode}
                              composerRunActive={composerRunActive}
                              isConfirming={isOmlxCacheConfirming}
                              isClearing={isOmlxCacheClearing}
                              onConfirmingChange={setIsOmlxCacheConfirming}
                              onClearingChange={setIsOmlxCacheClearing}
                              onRequestPin={() => {
                                setIsUsagePinned(true);
                                setUsageDismissed(false);
                              }}
                              onFocusTransitionStart={beginOmlxFocusTransition}
                              clearButtonRef={omlxClearButtonRef}
                            />
                          )}
                        </>
                      )}
                    </div>
                  </div>
                )}
              </div>

              <div className="composer-toolbar-divider h-4 w-px mx-1"></div>

              <button
                onClick={handleAttachButtonClick}
                className="panel-tab-icon-button flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] p-0 transition-all duration-150"
                title={language === "en" ? "Attach file" : "附加文件"}
              >
                <IconPlus className="w-4 h-4" />
              </button>

              {!isCloudProfile && (
                <div
                  className="relative"
                  ref={webSearchPanelRef}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && showWebSearchPanel) {
                      e.stopPropagation();
                      setShowWebSearchPanel(false);
                      requestAnimationFrame(() => webSearchToggleRef.current?.focus());
                    }
                  }}
                >
                  <button
                    ref={webSearchToggleRef}
                    type="button"
                    data-testid="composer-web-search-toggle"
                    onClick={handleToggleWebSearch}
                    className={`panel-tab-icon-button flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] p-0 transition-all duration-150 ${webSearchEnabled ? "is-active" : ""}`}
                    title={webSearchButtonTitle}
                    aria-pressed={webSearchEnabled}
                    aria-expanded={showWebSearchPanel}
                    aria-controls={showWebSearchPanel ? "composer-web-search-panel" : undefined}
                  >
                    <IconGlobe className="h-4 w-4" />
                  </button>
                  {showWebSearchPanel && (
                    <div
                      id="composer-web-search-panel"
                      data-testid="composer-web-search-panel"
                      className="absolute bottom-[calc(100%+10px)] left-0 z-50 w-[272px] max-w-[calc(100vw-24px)] overflow-hidden rounded-xl border border-[var(--surface-border)] bg-[var(--surface-elevated)] text-[var(--surface-text)] shadow-2xl"
                    >
                      <div className="flex items-center justify-between gap-3 border-b border-[var(--surface-border)] px-3 py-2 text-[12px] font-semibold">
                        <span id="composer-web-search-label">{language === "en" ? "Web Search" : "网络搜索"}</span>
                        <ToggleSwitch
                          checked={webSearchEnabled && effectiveWebSearch.valid}
                          disabled={!effectiveWebSearch.valid && !webSearchEnabled}
                          onCheckedChange={(enabled) => {
                            if (enabled && !effectiveWebSearch.valid) {
                              setWebSearchEnabled(false);
                              return;
                            }
                            setWebSearchEnabled(enabled);
                            if (!enabled) setShowWebSearchPanel(false);
                          }}
                          aria-labelledby="composer-web-search-label"
                        />
                      </div>
                      {!effectiveWebSearch.valid && (
                        <div className="border-b border-[var(--surface-border)] bg-[var(--danger,#dc2626)]/10 px-3 py-2 text-[11px] text-[var(--danger,#dc2626)]" data-testid="composer-web-search-invalid">
                          <p>{webSearchReasonLabel(effectiveWebSearch.reason)}</p>
                          <button
                            type="button"
                            onClick={handleOpenWebSearchSettings}
                            className="mt-1 underline"
                          >
                            {language === "en" ? "Fix in settings" : "前往设置修复"}
                          </button>
                        </div>
                      )}
                      <div className="max-h-[260px] overflow-y-auto p-1.5">
                        {webSearchQuickOptions.map((option) => (
                          <button
                            key={option.key}
                            type="button"
                            disabled={option.disabled}
                            onClick={() => handleSelectWebSearchOption(option.selection)}
                            aria-pressed={option.selected}
                            className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left outline-offset-[-2px] transition-colors focus-visible:outline-2 focus-visible:outline-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50 ${
                              option.selected
                                ? "bg-[var(--accent-subtle)] text-[var(--surface-text-strong)]"
                                : "hover:bg-[var(--surface-3)]"
                            }`}
                          >
                            <IconGlobe className="h-4 w-4 shrink-0" aria-hidden="true" />
                            <span className="min-w-0">
                              <span className="block truncate text-[13px] font-semibold">{option.label}</span>
                              <span className="block truncate text-[11px] text-[var(--surface-text-muted)]">{option.detail}</span>
                            </span>
                          </button>
                        ))}
                      </div>
                      <div className="border-t border-[var(--surface-border)] p-1.5">
                        <button
                          type="button"
                          data-testid="composer-manage-web-search-settings"
                          onClick={handleOpenWebSearchSettings}
                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--surface-text-muted)] outline-offset-[-2px] transition-colors hover:bg-[var(--surface-3)] hover:text-[var(--surface-text-strong)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                        >
                          <span>{language === "en" ? "Manage search settings" : "管理搜索设置"}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
              {onTogglePreferSubagents && (
                <button
                  type="button"
                  data-testid="composer-subagent-preference-toggle"
                  onClick={handleToggleSubagentPreference}
                  disabled={subagentPreferenceToggleDisabled}
                  className={`panel-tab-icon-button flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-[7px] transition-all duration-150 disabled:cursor-not-allowed disabled:opacity-70 ${preferSubagents ? "is-active w-auto px-2" : "w-7 p-0"}`}
                  title={subagentPreferenceButtonTitle}
                  aria-label={language === "en" ? "Subagents" : "子智能体"}
                  aria-pressed={!!preferSubagents}
                >
                  <IconSubagent className="h-4 w-4 shrink-0" />
                  {preferSubagents && (
                    <span
                      data-testid="composer-subagent-preference-status"
                      className="text-[9px] font-semibold leading-none"
                    >
                      {language === "en" ? "Subagents" : "子智能体"}
                    </span>
                  )}
                </button>
              )}
              <div className="flex shrink-0 items-center gap-2">
                {onToggleAutoApprove && (
                  <ComposerPermissions
                    key={knowledgeOwnerKey}
                    language={language === "en" ? "en" : "zh"}
                    globalChat={isChatComposer}
                    running={composerRunActive}
                    autoReview={autoApproveTools}
                    onToggleAutoApprove={onToggleAutoApprove}
                    onOpen={handleOpenToolbarPanel}
                  />
                )}
                <ComposerEngineManual
                  key={currentWorkspace || "global"}
                  workspace={currentWorkspace}
                  language={language === "en" ? "en" : "zh"}
                  onOpen={handleOpenToolbarPanel}
                />
                <button
                  ref={helpButtonRef}
                  type="button"
                  data-testid="composer-help-button"
                  onClick={toggleMainOnboarding}
                  className={`panel-tab-icon-button flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] p-0 transition-all duration-150 ${showMainOnboarding ? "is-active" : ""}`}
                  title={language === "en" ? "Open the MAIN quick guide" : "打开 MAIN 使用指南"}
                  aria-label={language === "en" ? "Open the MAIN quick guide" : "打开 MAIN 使用指南"}
                  aria-controls="main-onboarding-panel"
                  aria-expanded={showMainOnboarding}
                >
                  <IconCircleHelp className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {collaborationRunning && <span data-testid="composer-collaboration-active"
                className="inline-flex h-7 items-center whitespace-nowrap rounded-full border border-[var(--accent-subtle-border)] bg-[var(--accent-subtle)] px-2 text-[11px] font-medium text-[var(--accent-light)]">
                {language === "en" ? "Collaborating" : "协作中"}
              </span>}
              {!activeDiffTask && composerModeChips.map(({ id, label, remove }) => (
                <button
                  key={id}
                  type="button"
                  data-testid={`composer-mode-chip-${id}`}
                  onClick={() => {
                    remove();
                    textareaRef.current?.focus();
                  }}
                  className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-full border border-[var(--accent-subtle-border)] bg-[var(--accent-subtle)] px-2 text-[9px] font-semibold leading-none outline-offset-2 transition-colors hover:border-[var(--accent)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                  style={{ color: `color-mix(in srgb, var(${isLightTheme ? "--accent-hover" : "--accent-light"}) 65%, var(--surface-text-strong))` }}
                  aria-label={language === "en" ? `Remove ${label}` : `移除${label}`}
                  title={language === "en" ? `Remove ${label}` : `移除${label}`}
                >
                  {label}
                  <IconClose className="h-2.5 w-2.5" aria-hidden="true" />
                </button>
              ))}

              {/* Reasoning mode & effort menu */}
              {!activeDiffTask && (
                <ComposerReasoningMenu
                  language={language === "en" ? "en" : "zh"}
                  open={showReasoningMenu}
                  disabled={composerRunActive}
                  onOpenChange={(next) => {
                    if (next) handleOpenToolbarPanel();
                    setShowReasoningMenu(next);
                  }}
                  onOpenSettings={(tab) => {
                    setShowReasoningMenu(false);
                    setSettingsTab(tab);
                    setIsSettingsOpen(true);
                  }}
                />
              )}

              {/* Send / Stop button */}
              {!activeDiffTask && (
                composerRunActive ? (
                  <>
                    {hasDraftPayload && composerGuidanceAvailable && (
                      <button
                        type="button"
                        data-testid="composer-guidance-button"
                        disabled={!guidanceEligible}
                        onClick={handleGuideCurrentRun}
                        className={`inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[11px] font-semibold shadow-sm transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                          isLightTheme
                            ? "border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
                            : "border-[rgba(52,211,153,0.30)] bg-[rgba(16,185,129,0.10)] text-[#bbf7d0] hover:bg-[rgba(16,185,129,0.18)]"
                        }`}
                        title={guidanceButtonTitle}
                      >
                        <IconZap className="h-3.5 w-3.5" />
                        {language === "en" ? "Guide" : "引导"}
                      </button>
                    )}
                    {(hasDraftPayload || !composerCanStop) && (
                      <button
                        type="button"
                        data-testid="composer-queue-button"
                        disabled={isSubmitPending || !hasDraftPayload}
                        onClick={handleSubmitComposerMessage}
                        className={`inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[11px] font-semibold shadow-sm transition-colors disabled:opacity-50 ${
                          isLightTheme
                            ? "border-blue-200 bg-blue-50 text-blue-800 hover:bg-blue-100"
                            : "border-[rgba(96,165,250,0.30)] bg-[rgba(37,99,235,0.10)] text-[#bfdbfe] hover:bg-[rgba(37,99,235,0.18)]"
                        }`}
                        title={concurrentSubmitButtonTitle}
                      >
                        <IconArrowUp className="h-3.5 w-3.5" />
                        {language === "en" ? "Queue" : "排队"}
                      </button>
                    )}
                    {composerCanStop && (
                      <button
                        type="button"
                        data-testid="composer-stop-button"
                        onClick={onStopGeneration}
                        className="flex h-8 w-8 items-center justify-center rounded-md border border-[#7f1d1d] bg-[#09090b] text-[#f48771] shadow-sm transition-colors hover:bg-[#7f1d1d] hover:text-white"
                        title={collaborationRunning ? (language === "en" ? "Stop entire batch" : "停止整批协作") :
                          (language === "en" ? "Stop current run" : "停止当前执行")}
                      >
                        <IconStop className="h-4 w-4" />
                      </button>
                    )}
                  </>
                ) : (
                  <button
                    type="button"
                    data-testid="composer-send-button"
                    disabled={isComposerSubmitting || !hasDraftPayload}
                    onClick={handleSubmitComposerMessage}
                    aria-label={language === "en" ? "Send message" : "发送消息"}
                    className="grid size-8 shrink-0 place-items-center rounded-full bg-[var(--accent)] text-[var(--accent-contrast)] outline-offset-2 transition-colors focus-visible:outline-2 focus-visible:outline-[var(--accent)] enabled:cursor-pointer enabled:hover:bg-[var(--accent-hover)] disabled:opacity-45"
                  >
                    <IconArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                )
              )}
            </div>
          </div>
        </div>
        </div>
      </div>

    </>
  );
}
