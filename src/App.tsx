import { shareSessionStartupMigration, mergeCommittedStartupSessions } from "./lib/retiredFeatureMigration";
import { ensureRetiredFeatureMigration, importLocalStartupSession } from "./lib/retiredFeatureMigrationIpc";
import { createTerminalCredentialProjection } from "./lib/terminalCredentialHistory";
import { resolveSessionModeAffinity, type SessionModeAffinityLike, type SessionModeAffinity } from "./lib/mainModes";
import { lazy, Suspense, useRef, useEffect, useCallback, useMemo, useState, type CSSProperties } from "react";
import { open } from '@tauri-apps/plugin-dialog';
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWebview } from "@tauri-apps/api/webview";

import Sidebar from "./components/Sidebar";
import "./components/Workbench.css";
import ChatArea from "./components/ChatArea";
import FilePanel from "./components/FilePanel";
import RightPanel from "./components/RightPanel";
import SettingsModal from "./components/SettingsModal";
import SkillsModal from "./components/SkillsModal";
import KnowledgeModal from "./components/KnowledgeModal";
import ThemeStyles from "./components/ThemeStyles";
import CanvasDivider, { CANVAS_SURFACE_KEY, readCanvasRatio, storeCanvasRatio } from "./components/canvas/CanvasDivider";
import { useCanvasBoard } from "./components/canvas/useCanvasBoard";
import CanvasLibraryButton from "./components/canvas/CanvasLibraryButton";
import type { CanvasAnswerTarget } from "./lib/canvasAnswer";
import { evaluateCanvas, isLocalNode, localSnapshot } from "./lib/canvasCompute";
import { addCanvasReply, canvasRelativeFilePath, getCanvasNoteFiles, type CanvasAssetMeta, type CanvasDraftRequest, type CanvasReplySource } from "./lib/canvasBoard";
import { CANVAS_FILE_REFERENCE_ID_PREFIX } from "./lib/canvasFileReference";
import { collectUpstreamContext, collectUpstreamNodesInOrder } from "./lib/canvasGraph";
import { ingestCanvasAssetFile, readCanvasAssetContent, readCanvasImage } from "./lib/canvasStorage";
import { tableToJson, tableToMarkdown } from "./lib/canvasTable";
import { MAX_TURN_IMAGE_PARTS } from "./lib/visualContext";
import { compressImage } from "./utils/imageUtils";
import WorkspaceActionDialog, { type WorkspaceDestructiveAction } from "./components/WorkspaceActionDialog";
import {
  useAppStore,
  bindWorkspaceSession,
  translations,
  THEMES,
  GLOBAL_CHAT_KEY,
  buildFeishuApprovalStatusCard,
  type TaskBlock,
  type FeishuPendingApproval,
  resolveSessionWorkspaceKey,
  resolveSessionRuntimeKey,
  sanitizeAgentMessagesForPersist,
  sanitizeTaskBlocksForPersist,
  syncTaskIdCounterFromBlocks,
  normalizeInterruptedConversationTurnsForRestore,
  buildEmptySessionRuntimeSnapshot,
  buildSessionRuntimeSnapshotFromStoreState,
  buildRestoredSessionRuntimePatch,
} from "./store/useAppStore";
import {
  createPlanLifecycleSessionEpoch,
  createPlanLifecycleState,
} from "./lib/planLifecycle";
import {
  getE2EQuickReplyHandler,
  initializeRegisteredE2EScenarios,
} from "./lib/e2eHooks";
import {
  deleteChatSessionTempFiles,
  deleteProjectSession,
  filterReturnedWorkspaceTranscript,
  getFileMetadata,
  listProjectSessions,
  loadProjectSession,
  loadProjectSessionMeta,
  loadProjectSessionPage,
  prepareProjectSessionSnapshotForSave,
  type ProjectSessionPage,
  readAttachmentImageDataUrl,
  rebuildProjectSessionsIndex,
  saveProjectSession,
  setWorkspaceRoot as setWorkspaceRootIpc,
  canonicalizeWorkspacePath,
} from "./lib/ipc";
import {
  buildForkedSessionSnapshot,
  normalizeManualSessionTitle,
} from "./lib/sessionFork";
import { resolveSessionTranscriptPageMetadata } from "./lib/sessionTranscriptPaging";
import { parseSessionRuntimeKey } from "./lib/sessionTypes";
import {
  type AttachmentPickerResult,
  type AttachedFile,
  classifyAttachment,
  createAttachedFileDescriptor,
  getAttachmentDisplayName,
  SUPPORTED_ATTACHMENT_EXTENSIONS,
} from "./lib/attachments";
import { } from "./lib/mainModes";
import {
  resolveConversationTurnIntent,
  resolveWorkspaceAwareWorkflowMode,
} from "./lib/runIntent";
import { resolvePlanApprovalQuickReplyAction } from "./lib/planControl";
import { scheduleRuntimeTask } from "./lib/runtimeScheduling";
import { checkForMainUpdate, installMainUpdate, type MainUpdateInfo, type MainUpdateProgress } from "./lib/updater";
import { normalizeConversationDisplayTitle, type ReplyOption, type RightPanelTab } from "./lib/workflowModels";
import { appendDebugLog } from "./lib/debugLog";
import { applyAppIconVariant } from "./lib/appIcon";
import { safeConfirmAsync } from "./lib/safeConfirm";
import { resolveVisiblePendingToolReview } from "./lib/pendingToolReview";
import {
  isExactUserChoiceResolutionIdentity,
  isMatchingUserChoiceResolution,
  type UserChoiceResolutionIdentity,
} from "./lib/actionRequest";
import { MAIN_THREAD_EVENT_SCHEMA_VERSION } from "./lib/turnEvents";
import { } from "./lib/submit/turnSubmission";
import { deferSubmissionForWorkspaceClear, isWorkspaceClearSubmissionBarrierActive } from "./store/workspaceClearSubmissionBarrier";
import {
  captureSessionRestoreRevisionFence,
  isSessionRestoreRevisionFenceCurrent,
  type SessionRestoreRevisionFence,
} from "./store/sessionRestoreRevisionFence";
import {
  beginSessionAdmissionRestore,
  settleSessionAdmissionRestore,
} from "./store/sessionAdmissionReadiness";
import {
  acceptWorkspaceComposerInstruction,
  resolveComposerSubmissionText,
  type WorkspaceComposerIntentSnapshot,
} from "./store/workspaceComposerIntentAdmission";
import {
  buildFeishuMarkdownCard,
  createFeishuPairedUserFromMessage,
  createFeishuPairingRequest,
  createFeishuRemoteSessionTitle,
  findFeishuPairedUser,
  normalizeImAdaptersConfig,
  parseFeishuTextCommand,
  resolveFeishuRemoteIntentOverride,
  upsertFeishuPairedUser,
  type FeishuAdapterEvent,
  type FeishuCardActionEvent,
  type FeishuInboundMessage,
} from "./lib/imAdapters";
import { mountRemoteControlController } from "./store/remoteControlController";

const CanvasWorkspace = lazy(() => import("./components/canvas/CanvasWorkspace"));
const CANVAS_SIDEBAR_WIDTH = 64;
const MIN_CENTER_WIDTH = 368;
const MIN_SIDEBAR_WIDTH = 220;
const MIN_RIGHT_PANEL_WIDTH = 340;
const MIN_FILE_PANEL_WIDTH = 260;
const RIGHT_DIVIDER_WIDTH = 4;
const DOCKED_PANELS_MIN_WIDTH = 1220;

// Both dragging and window resize must allow the file panel to yield space down to its minimum.
function availableSidePanelWidth(windowWidth: number, filesDocked: boolean, rightDocked: boolean) {
  return windowWidth - MIN_CENTER_WIDTH - (filesDocked ? MIN_FILE_PANEL_WIDTH : 0)
    - (rightDocked ? RIGHT_DIVIDER_WIDTH : 0);
}

function normalizeStoredRightPanelTab(value: unknown): RightPanelTab {
  return value === "diff" || value === "terminal" || value === "plan"
    ? value
    : "plan";
}

function archiveReplyOptionsForTurn(taskFlow: TaskBlock[], turnId: string | undefined, selectedOption?: string): TaskBlock[] {
  if (!turnId) return taskFlow;
  const selected = String(selectedOption || "").trim();
  const hasTurnOptionBlocks = taskFlow.some((block) =>
    block.turnId === turnId &&
    block.type === "agent" &&
    Array.isArray(block.options) &&
    block.options.length > 0
  );
  const matchesSelectedOption = (block: TaskBlock) =>
    selected.length > 0 &&
    block.type === "agent" &&
    Array.isArray(block.options) &&
    block.options.some((option: any) =>
      String(option?.value || "").trim() === selected ||
      String(option?.label || "").trim() === selected
    );
  return taskFlow.map((block) =>
    (block.turnId === turnId || (!hasTurnOptionBlocks && matchesSelectedOption(block))) &&
    block.type === "agent" &&
    Array.isArray(block.options) &&
    block.options.length > 0
      ? {
          ...block,
          options: undefined,
          choiceRequest: undefined,
          archivedAfterChoice: true,
          archivedProposal: block.options.some((option: any) =>
            option?.action === "approve_operation_once" ||
            option?.action === "execute_once" ||
            option?.source === "proposal_follow_up" ||
            option?.source === "operation_approval"
          ) || undefined,
          ...(selected ? { selectedOption: selected } : {}),
        }
      : block,
  );
}

function appendPlanQuickReplyBlockedNotice(sourceTurnId: string | undefined, reason?: string, selectedOption?: string): void {
  const state = useAppStore.getState();
  const language = state.config.language === "en" ? "en" : "zh";
  const turnId = sourceTurnId || state.currentTurnId || undefined;
  const blockId = state._nextTaskId();
  const optionBlocks = turnId
    ? state.taskFlow.filter((block) =>
        block.turnId === turnId &&
        block.type === "agent" &&
        Array.isArray(block.options) &&
        block.options.length > 0
      ).length
    : 0;
  const content = language === "en"
    ? `Plan approval was blocked because MAIN could not find a valid typed .MAIN/plans/plan.md artifact${reason ? ` (${reason})` : ""}. Ask the Plan runtime to update plan.md, then review and approve it again.`
    : `已阻止计划批准：MAIN 没有找到通过类型契约校验的 .MAIN/plans/plan.md${reason ? `（${reason}）` : ""}。请先让 Plan 运行时更新 plan.md，再审阅并批准执行。`;

  appendDebugLog("warn", "ui.quickReply_plan_approval_blocked", {
    sourceTurnId: turnId ?? null,
    reason: reason ?? null,
    archivedOptionBlocks: optionBlocks,
  });

  useAppStore.setState((s) => ({
    input: "",
    contextMentions: [],
    attachedFiles: [],
    currentTurnExecutionConsent: { turnId: null, granted: false },
    taskFlow: [
      ...archiveReplyOptionsForTurn(s.taskFlow, turnId, selectedOption),
      {
        id: blockId,
        ...(turnId ? { turnId } : {}),
        type: "system",
        content,
        variant: "plan_quality_gate",
      },
    ],
    conversationTurns: turnId
      ? s.conversationTurns.map((turn) =>
          turn.id === turnId
            ? {
                ...turn,
                status: "awaiting_input",
                blockIds: turn.blockIds.includes(blockId) ? turn.blockIds : [...turn.blockIds, blockId],
              }
            : turn,
        )
      : s.conversationTurns,
  }));
}

type MainUpdateStatus = "idle" | "checking" | "upToDate" | "available" | "downloading" | "installing" | "error";

type PendingSessionDelete = {
  scopeKey: string;
  id: number;
  title: string;
  workspaceLabel: string;
} | null;

type PendingWorkspaceAction = {
  action: WorkspaceDestructiveAction;
  path: string;
  workspaceName: string;
  busy: boolean;
  error: string;
};

type ModelRuntimeLock = {
  isLocked: boolean;
  activeProfile?: "local" | "cloud";
  activeCloudServerId?: string;
  reason?: string;
};

const MAIN_UPDATE_LAST_CHECK_KEY = "main:lastDesktopUpdateCheckAt";
const MAIN_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MAIN_UPDATE_STARTUP_DELAY_MS = 3000;

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error || "");
}

function summarizeUpdateNotes(notes: string, maxLength = 500) {
  const normalized = notes.replace(/\r/g, "").trim();
  if (!normalized) return "";
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength).trimEnd()}…`;
}

function buildStoredSessionSnapshot(
  state: any,
  scopeKey: string,
  sessionId: number,
  transcriptCache?: Map<string, SessionTranscriptCacheEntry>,
) {
  const session = (state.sessionsByWorkspace[scopeKey] || []).find((item: any) => item.id === sessionId);
  if (!session) return null;
  const sessionKey = resolveSessionRuntimeKey(scopeKey, sessionId);
  const cachedTranscript = sessionKey ? transcriptCache?.get(sessionKey) || null : null;
  const loadedTurnCount = Array.isArray(state.conversationTurns) ? state.conversationTurns.length : 0;
  const transcriptMetadata = resolveSessionTranscriptPageMetadata({
    loadedTurns: loadedTurnCount,
    totalTurns: Math.max(
      Number(cachedTranscript?.totalTurns) || 0,
      Number(state.transcriptTotalTurns) || 0,
      Number(session.transcriptTotalTurns) || 0,
      Number(session.turnCount) || 0,
    ),
    hasMore: cachedTranscript?.hasMore === true || state.transcriptPartial === true,
  });
  const runtimeSnapshot = buildSessionRuntimeSnapshotFromStoreState(state);
  return {
    ...session,
    messages: sanitizeTaskBlocksForPersist(state.taskFlow || []),
    ...transcriptMetadata,
    runtimeSnapshot: {
      ...runtimeSnapshot,
      ...transcriptMetadata,
    },
  };
}

function hasPersistableSessionTranscript(session: any): boolean {
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  const turns = Array.isArray(session?.runtimeSnapshot?.conversationTurns)
    ? session.runtimeSnapshot.conversationTurns
    : [];
  const runtimeTaskFlow = Array.isArray(session?.runtimeSnapshot?.taskFlow)
    ? session.runtimeSnapshot.taskFlow
    : [];
  return messages.length > 0 || turns.length > 0 || runtimeTaskFlow.length > 0;
}

function hasRecoverableSessionTranscript(session: any): boolean {
  if (hasPersistableSessionTranscript(session)) return true;
  const agentMessages = Array.isArray(session?.runtimeSnapshot?.agentMessages)
    ? session.runtimeSnapshot.agentMessages
    : [];
  return agentMessages.some((message: any) => {
    const role = String(message?.role || "").trim();
    const content = String(message?.content ?? message?.text ?? message?.message ?? "").trim();
    return role !== "system" && content.length > 0;
  });
}

function hasStoredSessionDetailPointer(session: any): boolean {
  return (
    session?.storageStatus === "ok" ||
    Number(session?.turnCount || 0) > 0 ||
    Number(session?.messageCount || 0) > 0
  );
}

function hasSessionTranscriptCounts(session: any): boolean {
  return Number(session?.turnCount || 0) > 0 || Number(session?.messageCount || 0) > 0;
}

function isEmptyTemporarySession(session: any): boolean {
  return (
    session?.storageStatus === "temporary" &&
    !hasRecoverableSessionTranscript(session) &&
    !hasSessionTranscriptCounts(session) &&
    !(Array.isArray(session?.messages) && session.messages.length > 0)
  );
}

function isMissingSessionMeta(session: any): boolean {
  if (!session) return false;
  const title = String(session.title || "");
  return (
    session.storageStatus === "missing" ||
    (
      title === "Missing Session" &&
      !String(session.date || "").trim() &&
      !hasRecoverableSessionTranscript(session) &&
      !hasSessionTranscriptCounts(session)
    )
  );
}

function shouldDiscardMissingSession(session: any): boolean {
  return (
    isMissingSessionMeta(session) &&
    !hasRecoverableSessionTranscript(session) &&
    !hasSessionTranscriptCounts(session) &&
    !(Array.isArray(session?.messages) && session.messages.length > 0)
  );
}

function sessionSortTime(session: any): number {
  const candidates = [
    session?.updatedAtMs,
    session?.updatedAt,
    session?.date,
    session?.id,
  ];
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value;
    }
    if (typeof value === "string" && value.trim()) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
      const numeric = Number(value);
      if (Number.isFinite(numeric) && numeric > 0) return numeric;
    }
  }
  return 0;
}

function sortSessionsByRecent(sessions: any[]): any[] {
  return [...(sessions || [])].sort((a, b) => sessionSortTime(b) - sessionSortTime(a));
}

function resolveSessionPlanLifecycleEpoch(session: any): string | null {
  const epoch = String(session?.planLifecycleEpoch || "").trim();
  return epoch || null;
}

function mergeDiskSessionWithLocal(localSession: any, diskSession: any, selectedId: number | null) {
  const diskId = Number(diskSession?.id);
  const active = selectedId != null ? diskId === selectedId : diskSession.active === true;
  const localAffinity = resolveSessionModeAffinity(localSession as SessionModeAffinityLike, "main_mode");
  const diskAffinity = resolveSessionModeAffinity(diskSession as SessionModeAffinityLike, localAffinity);
  const planLifecycleEpoch = resolveSessionPlanLifecycleEpoch(localSession) ||
    resolveSessionPlanLifecycleEpoch(diskSession) ||
    undefined;
  if (shouldDiscardMissingSession(diskSession) && localSession?.storageStatus !== "temporary") {
    return null;
  }
  if (
    localSession?.storageStatus === "temporary" &&
    isMissingSessionMeta(diskSession) &&
    (localSession.active || isEmptyTemporarySession(localSession))
  ) {
    return {
      ...localSession,
      planLifecycleEpoch,
      sessionModeAffinity: localAffinity,
      active: selectedId != null ? localSession.id === selectedId : localSession.active === true,
    };
  }
  return {
    ...diskSession,
    planLifecycleEpoch,
    sessionModeAffinity: diskAffinity,
    runtimeSnapshot: diskSession?.runtimeSnapshot
      ? {
          ...diskSession.runtimeSnapshot,
          sessionModeAffinity: resolveSessionModeAffinity(
            diskSession.runtimeSnapshot as SessionModeAffinityLike,
            diskAffinity,
          ),
        }
      : diskSession?.runtimeSnapshot,
    active,
  };
}

function hasArrayItems(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

function compactTextSignature(value: unknown): string {
  const text = typeof value === "string" ? value : "";
  return `${text.length}:${text.slice(-256)}`;
}

function compactBlockListSignature(blocks: unknown): string {
  if (!Array.isArray(blocks) || blocks.length === 0) return "0";
  const visibleBlocks = blocks.length > 80
    ? [...blocks.slice(0, 20), ...blocks.slice(-60)]
    : blocks;
  return [
    blocks.length,
    visibleBlocks.map((block: any) => [
      block?.id ?? "",
      block?.turnId ?? "",
      block?.type ?? "",
      block?.status ?? "",
      block?.streaming === true ? "1" : "0",
      compactTextSignature(block?.content),
      compactTextSignature(block?.summary),
    ].join("~")).join("|"),
  ].join(":");
}

function compactTurnListSignature(turns: unknown): string {
  if (!Array.isArray(turns) || turns.length === 0) return "0";
  const visibleTurns = turns.length > 80
    ? [...turns.slice(0, 20), ...turns.slice(-60)]
    : turns;
  return [
    turns.length,
    visibleTurns.map((turn: any) => [
      turn?.id ?? "",
      turn?.status ?? "",
      turn?.collapsed === true ? "1" : "0",
      Array.isArray(turn?.blockIds) ? turn.blockIds.join(",") : "",
      compactTextSignature(turn?.title),
      compactTextSignature(turn?.summary),
    ].join("~")).join("|"),
  ].join(":");
}

function compactJsonListSignature(items: unknown): string {
  if (!Array.isArray(items) || items.length === 0) return "0";
  const visibleItems = items.length > 40
    ? [...items.slice(0, 10), ...items.slice(-30)]
    : items;
  return [
    items.length,
    visibleItems.map((item) => compactTextSignature(JSON.stringify(item))).join("|"),
  ].join(":");
}

function stableRuntimeSignature(value: unknown): string {
  const snapshot = (value as any)?.runtimeSnapshot || {};
  return JSON.stringify({
    messages: compactBlockListSignature((value as any)?.messages),
    taskFlow: compactBlockListSignature(snapshot.taskFlow),
    agentMessages: compactBlockListSignature(snapshot.agentMessages),
    contextMemoryState: compactTextSignature(JSON.stringify(snapshot.contextMemoryState || null)),
    conversationTurns: compactTurnListSignature(snapshot.conversationTurns),
    currentTurnId: snapshot.currentTurnId ?? null,
    sessionModeAffinity: resolveSessionModeAffinity({
      sessionModeAffinity: snapshot.sessionModeAffinity ?? snapshot.selectedMainModeKey,
    }, "main_mode"),
    planArtifacts: compactJsonListSignature(snapshot.planArtifacts),
    planTasks: compactJsonListSignature(snapshot.planTasks),
    planExecutionEvidenceLedger: compactJsonListSignature(snapshot.planExecutionEvidenceLedger),
    planExecutionEvidenceCount: snapshot.planExecutionEvidenceCount ?? 0,
    planLifecycle: compactTextSignature(JSON.stringify(snapshot.planLifecycle || null)),
    pendingPlanApprovalHandoff: compactTextSignature(JSON.stringify(snapshot.pendingPlanApprovalHandoff || null)),
    planApprovalExecutionStartedForTurnId: snapshot.planApprovalExecutionStartedForTurnId ?? null,
    planExecutionProgressSnapshot: compactTextSignature(JSON.stringify(snapshot.planExecutionProgressSnapshot || null)),
    planStage: snapshot.planStage ?? null,
    isPlanApproved: snapshot.isPlanApproved === true,
    planApprovalChoice: snapshot.planApprovalChoice ?? null,
    showPlanPanel: snapshot.showPlanPanel === true,
    showDiff: snapshot.showDiff === true,
    showTerminal: snapshot.showTerminal === true,
    showFilePanel: snapshot.showFilePanel === true,
    rightPanelTab: snapshot.rightPanelTab ?? null,
    selectedDiffTaskId: snapshot.selectedDiffTaskId ?? null,
    workspaceTurnQueue: compactTextSignature(JSON.stringify(snapshot.workspaceTurnQueue || null)),
    workspaceInstructionLedger: compactTextSignature(JSON.stringify(snapshot.workspaceInstructionLedger || [])),
    transcriptPartial: (value as any)?.transcriptPartial === true,
    transcriptLoadedTurns: (value as any)?.transcriptLoadedTurns ?? 0,
    transcriptTotalTurns: (value as any)?.transcriptTotalTurns ?? 0,
  });
}

function markOnlySessionActive(scopeKey: string, id: number) {
  useAppStore.setState((state: any) => ({
    sessionsByWorkspace: {
      ...state.sessionsByWorkspace,
      [scopeKey]: (state.sessionsByWorkspace[scopeKey] || []).map((session: any) => ({
        ...session,
        active: session.id === id,
      })),
    },
    activeSessionByWorkspace: {
      ...state.activeSessionByWorkspace,
      [scopeKey]: id,
    },
  }));
}

function markAllSessionsInactive(scopeKey: string) {
  useAppStore.setState((state: any) => ({
    sessionsByWorkspace: {
      ...state.sessionsByWorkspace,
      [scopeKey]: (state.sessionsByWorkspace[scopeKey] || []).map((session: any) => ({
        ...session,
        active: false,
      })),
    },
  }));
}

function chooseSessionAfterDelete(sessions: any[], deletedId: number) {
  const orderedSessions = sortSessionsByRecent(sessions || []);
  const index = orderedSessions.findIndex((session) => session.id === deletedId);
  const remaining = orderedSessions.filter((session) => session.id !== deletedId);
  if (remaining.length === 0) return null;
  if (index <= 0) return remaining[0] || null;
  return remaining[Math.min(index - 1, remaining.length - 1)] || null;
}

function getSessionDeleteTitle(session: any, language: string): string {
  const fallback = language === "en" ? "Untitled session" : "未命名会话";
  return normalizeConversationDisplayTitle(session?.title || "", language === "en" ? 56 : 42, fallback);
}

function getWorkspaceDeleteLabel(scopeKey: string, workspaces: any[], language: string): string {
  if (scopeKey === GLOBAL_CHAT_KEY) return language === "en" ? "Global Chat" : "全局聊天";
  const workspace = (workspaces || []).find((entry: any) => entry.path === scopeKey);
  const name = String(workspace?.name || scopeKey.split(/[\\/]/).filter(Boolean).pop() || scopeKey);
  return language === "en" ? name : name;
}

function mergeSessionsAfterDelete(
  localSessions: any[],
  deletedId: number,
  diskSessions: any[],
  selectedId: number | null,
) {
  const diskById = new Map(diskSessions.map((session) => [String(session.id), session]));
  const merged: any[] = [];
  for (const localSession of localSessions) {
    if (localSession.id === deletedId) continue;
    if (shouldDiscardMissingSession(localSession)) continue;
    const diskSession = diskById.get(String(localSession.id));
    if (diskSession) {
      const mergedSession = mergeDiskSessionWithLocal(localSession, diskSession, selectedId);
      if (mergedSession) merged.push(mergedSession);
      diskById.delete(String(localSession.id));
    } else if (
      localSession.recordingDisabled ||
      localSession.storageStatus === "temporary" ||
      (Array.isArray(localSession.messages) && localSession.messages.length > 0) ||
      hasRecoverableSessionTranscript(localSession)
    ) {
      merged.push({ ...localSession, active: selectedId != null && localSession.id === selectedId });
    }
  }
  for (const diskSession of diskById.values()) {
    if (diskSession.id !== deletedId && !shouldDiscardMissingSession(diskSession)) {
      merged.push({ ...diskSession, active: selectedId != null && diskSession.id === selectedId });
    }
  }
  return merged;
}

const CLOSED_SESSION_PANEL_STATE = {
  showPlanPanel: false,
  showDiff: false,
  showTerminal: false,
  showFilePanel: false,
  rightPanelTab: "plan" as const,
  selectedDiffTaskId: null,
  fileViewerPath: "",
  fileViewerContent: "",
  fileViewerWindow: null,
  fileViewerError: "",
  fileViewerLoading: false,
};

const SESSION_INITIAL_PAGE_TURNS = 30;
const SESSION_CACHE_LIMIT = 40;
const SESSION_RECOVERY_SKIP_SAVE = "session_recovery_skip_save";

type SessionTranscriptCacheEntry = {
  scopeKey: string;
  sessionId: number;
  planLifecycleEpoch: string;
  taskFlow: TaskBlock[];
  conversationTurns: any[];
  runtimeSnapshot?: any;
  runtimeRef?: unknown;
  hasMore: boolean;
  nextBeforeTurnIndex: number | null;
  totalTurns: number;
  lastAccessedAt: number;
};

function mergeSessionPage(
  previous: { taskFlow: TaskBlock[]; conversationTurns: any[] } | null,
  page: ProjectSessionPage,
) {
  // Keep both owners of a legacy ID collision until receipt reconciliation.
  const blockKey = (block: TaskBlock) => JSON.stringify([block.turnId, String(block.id)]);
  const blockMap = new Map<string, TaskBlock>();
  for (const block of previous?.taskFlow || []) {
    blockMap.set(blockKey(block), block);
  }
  for (const block of page.messages || []) {
    blockMap.set(blockKey(block), block as TaskBlock);
  }

  const turnMap = new Map<string, any>();
  for (const turn of previous?.conversationTurns || []) {
    turnMap.set(String(turn.id), turn);
  }
  for (const turn of page.turns || []) {
    turnMap.set(String(turn.id), turn);
  }

  const taskFlow = Array.from(blockMap.values()).sort((a: any, b: any) => (Number(a.id) || 0) - (Number(b.id) || 0));
  const conversationTurns = Array.from(turnMap.values()).sort((a: any, b: any) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));

  return { taskFlow, conversationTurns };
}

function buildPagedRuntimePatch(entry: SessionTranscriptCacheEntry, fallbackState: any) {
  const restoredTaskFlow = sanitizeTaskBlocksForPersist(entry.taskFlow || []);
  const transcriptMetadata = resolveSessionTranscriptPageMetadata({
    loadedTurns: entry.conversationTurns.length,
    totalTurns: entry.totalTurns,
    hasMore: entry.hasMore,
  });
  const expectedSessionKey = resolveSessionRuntimeKey(entry.scopeKey, entry.sessionId);
  const restoredPatch = buildRestoredSessionRuntimePatch({
    snapshot: {
      ...(entry.runtimeSnapshot || {}),
      taskFlow: restoredTaskFlow,
      conversationTurns: entry.conversationTurns || [],
      ...transcriptMetadata,
    },
    fallbackState,
    workspacePath: entry.scopeKey,
    expectedSessionKey,
    expectedSessionEpoch: entry.planLifecycleEpoch,
    taskFlow: restoredTaskFlow,
    conversationTurns: entry.conversationTurns || [],
    currentTurnId:
      entry.runtimeSnapshot?.currentTurnId ??
      entry.conversationTurns[entry.conversationTurns.length - 1]?.id ??
      null,
    resetPanels: true,
  });
  return {
    ...transcriptMetadata,
    ...restoredPatch,
    taskFlow: restoredPatch.taskFlow || restoredTaskFlow,
    conversationTurns: restoredPatch.conversationTurns ||
      normalizeInterruptedConversationTurnsForRestore(
        entry.conversationTurns || [],
        restoredTaskFlow,
        entry.scopeKey !== GLOBAL_CHAT_KEY,
      ),
  };
}

// ==========================================
// MAIN APP COMPONENT
// ==========================================
export default function App() {
  const endOfFlowRef = useRef<HTMLDivElement>(null);

  const sessionsByWorkspace = useAppStore((s) => s.sessionsByWorkspace);
  const workspaces = useAppStore((s) => s.workspaces);
  const workspaceGitStatusVersion = useAppStore((s) => s.workspaceGitStatusVersion);
  const activeSessionByWorkspace = useAppStore((s) => s.activeSessionByWorkspace);
  const currentWorkspace = useAppStore((s) => s.currentWorkspace);
  const currentSessionId = useAppStore((s) => s.currentSessionId);
  const setCurrentWorkspace = useAppStore((s) => s.setCurrentWorkspace);
  const addWorkspaceEntry = useAppStore((s) => s.addWorkspaceEntry);
  const setWorkspacePinned = useAppStore((s) => s.setWorkspacePinned);
  const removeWorkspaceEntry = useAppStore((s) => s.removeWorkspaceEntry);
  const addSession = useAppStore((s) => s.addSession);
  const removeSession = useAppStore((s) => s.removeSession);
  const updateSession = useAppStore((s) => s.updateSession);
  const setCurrentSessionId = useAppStore((s) => s.setCurrentSessionId);
  const allowToolAction = useAppStore((s) => s.allowToolAction);
  const rejectToolAction = useAppStore((s) => s.rejectToolAction);
  const autoApproveTools = useAppStore((s) => s.autoApproveTools);
  const setAutoApproveTools = useAppStore((s) => s.setAutoApproveTools);
  const preferSubagents = useAppStore((s) => s.preferSubagents);
  const setPreferSubagents = useAppStore((s) => s.setPreferSubagents);
  const mcpServers = useAppStore((s) => s.mcpServers);
  const setMcpServers = useAppStore((s) => s.setMcpServers);
  const mcpDiscoveredTools = useAppStore((s) => s.mcpDiscoveredTools);
  const setMcpDiscoveredTools = useAppStore((s) => s.setMcpDiscoveredTools);

  // ── Config ────────────────────────────────────────────────────────────
  const config = useAppStore((s) => s.config);
  const setConfig = useAppStore((s) => s.setConfig);

  const t = translations[config.language] || translations.en;
  const feishuStartingRef = useRef(false);
  const sessionSaveTimerRef = useRef<number | null>(null);
  const sessionTranscriptCacheRef = useRef<Map<string, SessionTranscriptCacheEntry>>(new Map());
  const workspaceSessionReadGenerations = useRef(new Map<string, number>());
  const sessionRecoveryAttemptRef = useRef<string>("");
  const lastSessionRuntimeSignatureRef = useRef<string>("");
  const sessionRestoreTokenRef = useRef(0);
  const autosaveSuspendedForSessionRef = useRef<string>("");
  const forkInFlightRef = useRef(false);
  const sessionStartupMigrationRef = useRef<Promise<void> | null>(null);
  const [sessionMigrationReady, setSessionMigrationReady] = useState(false);
  const [sessionMigrationError, setSessionMigrationError] = useState<string | null>(null);
  const [sessionMigrationAttempt, setSessionMigrationAttempt] = useState(0);
  const [pendingSessionDelete, setPendingSessionDelete] = useState<PendingSessionDelete>(null);
  const [pendingWorkspaceAction, setPendingWorkspaceAction] = useState<PendingWorkspaceAction | null>(null);
  const [isForkingSession, setIsForkingSession] = useState(false);

  // ── Agent State (from store, replaces all inline implementations) ─────
  const taskFlow = useAppStore((s) => s.taskFlow);
  const runtimeEvents = useAppStore((s) => s.runtimeEvents);
  const harnessRunMarker = useAppStore((s) => s.harnessRunMarker);
  const activeActionRequest = useAppStore((s) => s.activeActionRequest);
  const agentMessages = useAppStore((s) => s.agentMessages);
  const contextMemoryState = useAppStore((s) => s.contextMemoryState);
  const conversationTurns = useAppStore((s) => s.conversationTurns);
  const currentTurnId = useAppStore((s) => s.currentTurnId);
  const planArtifacts = useAppStore((s) => s.planArtifacts);
  const planTasks = useAppStore((s) => s.planTasks);
  const planExecutionEvidenceLedger = useAppStore((s) => s.planExecutionEvidenceLedger);
  const planExecutionEvidenceCount = useAppStore((s) => s.planExecutionEvidenceCount);
  const planStage = useAppStore((s) => s.planStage);
  const isPlanApproved = useAppStore((s) => s.isPlanApproved);
  const showPlanPanel = useAppStore((s) => s.showPlanPanel);
  const showDiff = useAppStore((s) => s.showDiff);
  const showTerminal = useAppStore((s) => s.showTerminal);
  const showFilePanel = useAppStore((s) => s.showFilePanel);
  const rightPanelTab = useAppStore((s) => s.rightPanelTab);
  const selectedDiffTaskId = useAppStore((s) => s.selectedDiffTaskId);
  const pendingReviewTaskId = useAppStore((s) => s.pendingReviewTaskId);
  const pendingToolCall = useAppStore((s) => s.pendingToolCall);
  const isStreaming = useAppStore((s) => s.isGenerating);
  const agentStatus = useAppStore((s) => s.agentStatus);
  const runtimeBySessionKey = useAppStore((s) => s.runtimeBySessionKey);
  const workspaceTurnQueueVersion = useAppStore((s) => s.workspaceTurnQueue?.version ?? -1);
  const dispatchNextWorkspaceInstruction = useAppStore((s) => s.dispatchNextWorkspaceInstruction);

  // ── Composer State ────────────────────────────────────────────────────
  const contextMentions = useAppStore((s) => s.contextMentions);
  const setContextMentions = useAppStore((s) => s.setContextMentions);
  const attachedFiles = useAppStore((s) => s.attachedFiles);
  const setAttachedFiles = useAppStore((s) => s.setAttachedFiles);
  const selectedMainModeKey = useAppStore((s) => resolveSessionModeAffinity({
    sessionModeAffinity: s.selectedMainModeKey,
  }, "main_mode"));
  const selectedWorkspace = useAppStore((s) => s.selectedWorkspace);
  const activeSessionScope = resolveSessionWorkspaceKey(currentWorkspace);
  const activeSessionKey = useMemo(
    () => resolveSessionRuntimeKey(activeSessionScope, currentSessionId),
    [activeSessionScope, currentSessionId],
  );
  const canvasLanguage = config.language === "en" ? "en" : "zh";
  const [canvasMode, setCanvasMode] = useState(() => localStorage.getItem(CANVAS_SURFACE_KEY) === "canvas");
  const [canvasChatRatio, setCanvasChatRatio] = useState(readCanvasRatio);
  const [canvasTarget, setCanvasTarget] = useState<CanvasAnswerTarget | null>(null);
  const [canvasReturn, setCanvasReturn] = useState<CanvasAnswerTarget | null>(null);
  const [canvasFocused, setCanvasFocused] = useState(false);
  const [chatNeedsAttention, setChatNeedsAttention] = useState(false);
  const canFocusCanvas = !isStreaming && !pendingToolCall && !chatNeedsAttention;
  const focused = canvasMode && canvasFocused && canFocusCanvas;
  const activeCanvasTarget = canvasTarget?.source.sessionKey === activeSessionKey ? canvasTarget : null;
  const [canvasDraft, setCanvasDraft] = useState<CanvasDraftRequest | null>(null);
  const canvasDraftRequestId = useRef(0);
  const canvas = useCanvasBoard(activeSessionScope, canvasMode && sessionMigrationReady, canvasLanguage, activeCanvasTarget);
  const [canvasLibraryOpen, setCanvasLibraryOpen] = useState(false);
  const canvasScopeName = currentWorkspace
    ? getWorkspaceDeleteLabel(activeSessionScope, workspaces, canvasLanguage)
    : canvasLanguage === "en" ? "Global draft board" : "全局草稿板";
  const selectWorkbenchSurface = useCallback((nextCanvasMode: boolean) => {
    localStorage.setItem(CANVAS_SURFACE_KEY, nextCanvasMode ? "canvas" : "main");
    setCanvasMode(nextCanvasMode);
    setCanvasLibraryOpen(false);
    setCanvasTarget(null);
    setCanvasFocused(false);
  }, []);
  const openCanvasAnswer = useCallback((target: CanvasAnswerTarget) => {
    const owner = useAppStore.getState();
    if (target.source.sessionKey !== resolveSessionRuntimeKey(owner.currentWorkspace, owner.currentSessionId)) return;
    if (owner.showFilePanel) owner.closeFilePanel();
    if (owner.showDiff || owner.showTerminal || owner.showPlanPanel || owner.rightPanelTab === "subagents") owner.closeRightPanel();
    setCanvasReturn(null);
    selectWorkbenchSurface(true);
    setCanvasTarget(target);
  }, [selectWorkbenchSurface]);
  const returnToCanvasReply = useCallback(() => {
    if (!activeCanvasTarget) return;
    setCanvasReturn(activeCanvasTarget);
    selectWorkbenchSurface(false);
  }, [activeCanvasTarget, selectWorkbenchSurface]);
  const draftCanvasAnswer = useCallback((snapshot: string, options?: { images?: Array<{ path: string; dataUrl: string }> }) => {
    const owner = useAppStore.getState();
    if (!activeCanvasTarget || activeCanvasTarget.source.sessionKey !==
        resolveSessionRuntimeKey(owner.currentWorkspace, owner.currentSessionId)) return;
    setCanvasDraft({
      id: String(++canvasDraftRequestId.current), workspace: owner.currentWorkspace, sessionId: owner.currentSessionId,
      prompt: [canvasLanguage === "zh" ? "引用画布" : "Canvas reference", snapshot].join("\n"),
      files: [], images: options?.images ?? [], unavailable: [], append: true,
    });
    setCanvasFocused(false);
  }, [activeCanvasTarget, canvasLanguage]);
  useEffect(() => {
    canvasDraftRequestId.current++;
    setCanvasDraft(null);
    setCanvasReturn(null);
    setCanvasLibraryOpen(false);
    setCanvasTarget(null);
    setCanvasFocused(false);
  }, [activeSessionScope, currentSessionId]);

  const importCanvasFiles = useCallback(async (purpose?: "dependency") => {
    if (!currentWorkspace) return [];
    const selected = await open({
      defaultPath: currentWorkspace,
      multiple: purpose !== "dependency",
      directory: false,
      title: purpose === "dependency" ? (canvasLanguage === "en" ? "Analyze project dependencies" : "分析项目依赖")
        : canvasLanguage === "en" ? "Add project files to canvas" : "添加项目文件到画布",
    });
    const paths = !selected ? [] : Array.isArray(selected) ? selected : [selected];
    const validPaths = await Promise.allSettled(paths.map(async path => {
      const relative = canvasRelativeFilePath(currentWorkspace, path);
      if (!relative) throw new Error(path);
      await getFileMetadata(relative, currentWorkspace);
      return relative;
    }));
    if (useAppStore.getState().currentWorkspace !== currentWorkspace) return [];
    const result = validPaths.flatMap(item => item.status === "fulfilled" ? [item.value] : []);
    if (paths.length && !result.length) {
      throw new Error(canvasLanguage === "en"
        ? "Select readable files inside this project."
        : "请选择此项目内可读取的文件。");
    }
    return [...new Set(result)];
  }, [canvasLanguage, currentWorkspace]);

  const importCanvasExternalAssets = useCallback(async (): Promise<CanvasAssetMeta[]> => {
    const selected = await open({
      defaultPath: currentWorkspace || undefined,
      multiple: true,
      directory: false,
      title: canvasLanguage === "en" ? "Import external assets to canvas" : "导入外部素材到画布",
    });
    const paths = !selected ? [] : Array.isArray(selected) ? selected : [selected];
    if (!paths.length) return [];
    const results = await Promise.allSettled(paths.map(path => ingestCanvasAssetFile(path)));
    const latest = useAppStore.getState();
    if (latest.currentWorkspace !== currentWorkspace || latest.currentSessionId !== currentSessionId) return [];
    const assets: CanvasAssetMeta[] = [];
    const errors: string[] = [];
    for (const item of results) {
      if (item.status === "fulfilled") {
        assets.push(item.value);
      } else {
        const message = item.reason instanceof Error ? item.reason.message : String(item.reason ?? "");
        if (message) errors.push(message);
      }
    }
    if (!assets.length) {
      const detail = errors[0];
      throw new Error(
        detail
          ? (canvasLanguage === "en" ? `Could not import selected assets: ${detail}` : `无法导入所选素材：${detail}`)
          : (canvasLanguage === "en" ? "Could not import any of the selected assets." : "无法导入所选素材。"),
      );
    }
    return Array.from(new Map(assets.map(asset => [asset.assetId, asset])).values());
  }, [canvasLanguage, currentSessionId, currentWorkspace]);

  const previewCanvasFile = useCallback((path: string, line?: number) => {
    const state = useAppStore.getState();
    if (currentWorkspace && state.currentWorkspace === currentWorkspace) {
      state.closeRightPanel();
      const exactPath = path.includes("/") ? path : `./${path}`;
      void state.openFileViewer(exactPath, currentWorkspace, line || undefined);
    }
  }, [currentWorkspace]);

  const draftFromCanvasNote = useCallback(async (nodeId: string) => {
    const board = canvas.board;
    const node = board?.nodes.find(candidate => candidate.id === nodeId);
    if (!board || !node) return;
    const owner = useAppStore.getState();
    if (owner.currentWorkspace !== currentWorkspace || owner.currentSessionId !== currentSessionId) return;
    const requestId = ++canvasDraftRequestId.current;

    if (isLocalNode(node)) {
      const frame = evaluateCanvas(board).get(node.id);
      if (frame) setCanvasDraft({
        id: String(requestId), workspace: currentWorkspace, sessionId: currentSessionId,
        prompt: [canvasLanguage === "zh" ? "引用画布" : "Canvas reference", localSnapshot(frame, canvasLanguage)].join("\n"),
        files: [], images: [], unavailable: [], append: true,
      });
      return;
    }

    const upstreamEntries = collectUpstreamNodesInOrder(board, node.id);
    const isLegacyDirectFileOnlyNote =
      node.kind === "note" &&
      upstreamEntries.every(entry => entry.distance === 1 && entry.node.kind === "file");

    if (isLegacyDirectFileOnlyNote) {
      const files: AttachedFile[] = [];
      const imagePaths: string[] = [];
      const unavailable: string[] = [];
      for (const file of getCanvasNoteFiles(board, node.id)) {
        if (classifyAttachment(file.path) === "image") {
          imagePaths.push(file.path);
          continue;
        }
        const attachment = createAttachedFileDescriptor(file.path);
        if (!attachment) {
          unavailable.push(file.path);
          continue;
        }
        files.push({
          ...attachment,
          id: CANVAS_FILE_REFERENCE_ID_PREFIX + file.path,
          readable: true,
          workspace: currentWorkspace,
        });
      }
      const images: CanvasDraftRequest["images"] = [];
      for (const path of imagePaths) {
        if (canvasDraftRequestId.current !== requestId) return;
        if (images.length >= MAX_TURN_IMAGE_PARTS) {
          unavailable.push(path);
          continue;
        }
        try {
          const dataUrl = await readCanvasImage(currentWorkspace, path);
          images.push({ path, dataUrl: await compressImage(dataUrl).catch(() => dataUrl) });
        } catch {
          unavailable.push(path);
        }
      }
      const latest = useAppStore.getState();
      if (canvasDraftRequestId.current !== requestId ||
          latest.currentWorkspace !== currentWorkspace || latest.currentSessionId !== currentSessionId) return;
      const instruction = canvasLanguage === "en"
        ? `Draft “${node.title}” directly in your reply. Follow the requirements below and use the attached references as sources. Identify any unavailable or partially read reference and any relevant conflict between sources.`
        : `请在回复中起草《${node.title}》。遵循下面的要求，并以本条消息附带的文件为资料。请指出影响结果的资料冲突，以及无法读取或只读到部分内容的引用。`;
      setCanvasDraft({
        id: String(requestId),
        workspace: currentWorkspace,
        sessionId: currentSessionId,
        prompt: [instruction, node.markdown.trim()].filter(Boolean).join("\n\n"),
        files,
        images,
        unavailable,
      });
      return;
    }

    const context = await collectUpstreamContext(board, node.id, {
      workspace: currentWorkspace,
      maxImages: MAX_TURN_IMAGE_PARTS,
    });
    if (canvasDraftRequestId.current !== requestId) return;

    const filesById = new Map<string, AttachedFile>();
    for (const file of context.workspaceFiles) {
      filesById.set(file.id, file);
    }
    const unavailableSet = new Set<string>(context.unavailable);
    const images: CanvasDraftRequest["images"] = [];
    const seenImagePaths = new Set<string>();
    const seenImageDataUrls = new Set<string>();

    const appendImage = async (path: string, rawDataUrl: string) => {
      if (seenImagePaths.has(path) || seenImageDataUrls.has(rawDataUrl)) return;
      if (images.length >= MAX_TURN_IMAGE_PARTS) {
        unavailableSet.add(path);
        return;
      }
      const compressed = await compressImage(rawDataUrl).catch(() => rawDataUrl);
      if (canvasDraftRequestId.current !== requestId) return;
      if (seenImageDataUrls.has(compressed)) return;
      seenImagePaths.add(path);
      seenImageDataUrls.add(rawDataUrl);
      seenImageDataUrls.add(compressed);
      images.push({ path, dataUrl: compressed });
    };

    let instruction = "";
    let targetSection = "";
    switch (node.kind) {
      case "note": {
        instruction = canvasLanguage === "en"
          ? `Draft “${node.title}” directly in your reply. Follow the requirements below and use the upstream references as sources. Identify any unavailable or partially read reference and any relevant conflict between sources.`
          : `请在回复中起草《${node.title}》。遵循下面的要求，并以上游引用资料为依据。请指出影响结果的资料冲突，以及无法读取或只读到部分内容的引用。`;
        targetSection = node.markdown.trim() || node.prompt?.trim() || "";
        break;
      }
      case "table": {
        instruction = canvasLanguage === "en"
          ? `Use the canvas table “${node.title}” and its upstream references below in your reply. Identify any unavailable or partially read reference and any relevant conflict between sources.`
          : `请结合下面的画布表格《${node.title}》及其上游引用资料进行起草或分析。请指出影响结果的资料冲突，以及无法读取或只读到部分内容的引用。`;
        const tableParts = [
          `## ${canvasLanguage === "en" ? "Table" : "当前表格"}: ${node.title}`,
          tableToMarkdown(node),
          "```json\n" + tableToJson(node) + "\n```",
        ];
        if (node.prompt?.trim()) {
          tableParts.push(`${canvasLanguage === "en" ? "Prompt" : "提示词"}: ${node.prompt.trim()}`);
        }
        if (node.binding) {
          tableParts.push(`${canvasLanguage === "en" ? "Bound workspace file" : "绑定项目文件"}: ${node.binding.path} (${node.binding.format})`);
        }
        targetSection = tableParts.filter(Boolean).join("\n\n");
        break;
      }
      case "web": {
        const displayTitle = node.fetchedTitle || node.title;
        instruction = canvasLanguage === "en"
          ? `Use the web reference “${displayTitle}” and any upstream references below in your reply.`
          : `请结合下面的网页资料《${displayTitle}》及其上游引用资料在回复中进行起草或分析。`;
        const webParts = [
          `## ${canvasLanguage === "en" ? "Web reference" : "网页资料"}: ${displayTitle}`,
          `URL: ${node.url}`,
        ];
        if (node.markdown.trim()) {
          webParts.push(node.markdown.trim());
        } else {
          unavailableSet.add(`${node.title}: web page not fetched`);
        }
        targetSection = webParts.join("\n\n");
        break;
      }
      case "asset": {
        instruction = canvasLanguage === "en"
          ? `Use the imported asset “${node.fileName}” and any upstream references below in your reply.`
          : `请结合下面的外部素材《${node.fileName}》及其上游引用资料在回复中进行起草或分析。`;
        try {
          const content = await readCanvasAssetContent(node.assetId);
          if (canvasDraftRequestId.current !== requestId) return;
          if (content.assetKind === "image" && content.dataUrl) {
            await appendImage(`asset:${node.fileName}`, content.dataUrl);
            targetSection = `${canvasLanguage === "en" ? "Image asset" : "图片素材"}: ${node.fileName}`;
          } else if (content.text) {
            targetSection = `## ${canvasLanguage === "en" ? "Asset" : "外部素材"}: ${node.fileName}\n\n${content.text}`;
          } else if (node.previewText) {
            targetSection = `## ${canvasLanguage === "en" ? "Asset" : "外部素材"}: ${node.fileName}\n\n${node.previewText}`;
          } else {
            unavailableSet.add(`${node.fileName}: asset has no readable content`);
          }
        } catch {
          unavailableSet.add(`${node.fileName}: asset unreadable`);
        }
        break;
      }
      case "tool": {
        const displayTitle = node.title || (canvasLanguage === "en" ? "External Tool" : "外部工具");
        instruction = canvasLanguage === "en"
          ? `Use the external tool node “${displayTitle}” and its upstream references below in your reply.`
          : `请结合下面的画布外部工具节点《${displayTitle}》及其上游引用资料在回复中进行起草、分析或继续处理。`;
        const toolParts = [
          `## ${canvasLanguage === "en" ? "External Tool" : "外部工具"}: ${displayTitle}`,
          `${canvasLanguage === "en" ? "Server" : "MCP 服务"}: ${node.serverName?.trim() || (canvasLanguage === "en" ? "(unconfigured)" : "（未配置）")}`,
        ];
        if (node.toolName?.trim()) {
          toolParts.push(`${canvasLanguage === "en" ? "Tool" : "工具"}: ${node.toolName.trim()}`);
        }
        if (node.outputDir?.trim()) {
          toolParts.push(`${canvasLanguage === "en" ? "Output dir" : "输出目录"}: ${node.outputDir.trim()}`);
        }
        if (node.arguments?.trim()) {
          toolParts.push(`${canvasLanguage === "en" ? "Arguments" : "参数"}:\n\`\`\`json\n${node.arguments.trim()}\n\`\`\``);
        }
        if (node.prompt?.trim()) {
          toolParts.push(`${canvasLanguage === "en" ? "Prompt" : "提示词"}: ${node.prompt.trim()}`);
        }
        if (node.lastOutput?.trim()) {
          const trimmedOutput = node.lastOutput.trim();
          const snippet = trimmedOutput.length > 12000 ? `${trimmedOutput.slice(0, 12000)}\n...[truncated]` : trimmedOutput;
          toolParts.push(`${canvasLanguage === "en" ? "Last output" : "最近输出"}:\n\`\`\`\n${snippet}\n\`\`\``);
        }
        targetSection = toolParts.join("\n\n");
        break;
      }
      case "file": {
        instruction = canvasLanguage === "en"
          ? `Use the project file “${node.path}” and any upstream references below in your reply.`
          : `请结合下面的项目文件《${node.path}》及其上游引用资料在回复中进行起草或分析。`;
        if (!currentWorkspace) {
          unavailableSet.add(`${node.path}: no workspace`);
        } else if (classifyAttachment(node.path) === "image") {
          try {
            const dataUrl = await readCanvasImage(currentWorkspace, node.path);
            await appendImage(node.path, dataUrl);
            targetSection = `${canvasLanguage === "en" ? "Image file" : "图片文件"}: ${node.path}`;
          } catch {
            unavailableSet.add(node.path);
          }
        } else {
          const attachment = createAttachedFileDescriptor(node.path);
          if (!attachment) {
            unavailableSet.add(node.path);
          } else {
            const id = CANVAS_FILE_REFERENCE_ID_PREFIX + node.path;
            filesById.set(id, {
              ...attachment,
              id,
              readable: true,
              workspace: currentWorkspace,
            });
            targetSection = `${canvasLanguage === "en" ? "Project file" : "项目文件"}: ${node.path}`;
          }
        }
        break;
      }
    }

    for (const image of context.images) {
      if (canvasDraftRequestId.current !== requestId) return;
      await appendImage(image.path, image.dataUrl);
    }

    const latest = useAppStore.getState();
    if (canvasDraftRequestId.current !== requestId ||
        latest.currentWorkspace !== currentWorkspace || latest.currentSessionId !== currentSessionId) return;
    setCanvasDraft({
      id: String(requestId),
      workspace: currentWorkspace,
      sessionId: currentSessionId,
      prompt: [instruction, targetSection, context.promptSection].filter(Boolean).join("\n\n"),
      files: Array.from(filesById.values()),
      images,
      unavailable: Array.from(unavailableSet),
    });
  }, [canvas.board, canvasLanguage, currentSessionId, currentWorkspace]);

  const saveCanvasReply = useCallback((value: { markdown: string; source: CanvasReplySource }) => {
    const owner = useAppStore.getState();
    if (!activeSessionKey || value.source.sessionKey !== activeSessionKey ||
        owner.currentWorkspace !== currentWorkspace || owner.currentSessionId !== currentSessionId) return;
    const heading = /^#{1,6}\s+(.+)$/m.exec(value.markdown)?.[1]?.trim();
    const title = heading || (canvasLanguage === "en" ? "Model reply" : "模型回复");
    canvas.update(board => addCanvasReply(board, title.slice(0, 160), value.markdown, value.source));
    setCanvasTarget(null);
  }, [activeSessionKey, canvas.update, canvasLanguage, currentSessionId, currentWorkspace]);
  useEffect(() => {
    if (!activeSessionKey || activeSessionScope === GLOBAL_CHAT_KEY) return;
    scheduleRuntimeTask(() => {
      useAppStore.getState().dispatchNextWorkspaceInstruction(activeSessionKey);
    });
  }, [
    activeSessionKey,
    activeSessionScope,
    agentStatus,
    dispatchNextWorkspaceInstruction,
    isStreaming,
    runtimeEvents.length,
    workspaceTurnQueueVersion,
  ]);
  const cacheSessionTranscript = useCallback((
    sessionKey: string,
    entry: Omit<SessionTranscriptCacheEntry, "lastAccessedAt">,
  ) => {
    const cache = sessionTranscriptCacheRef.current;
    cache.set(sessionKey, { ...entry, lastAccessedAt: Date.now() });
    if (cache.size <= SESSION_CACHE_LIMIT) return;

    const protectedKeys = new Set(
      [
        activeSessionKey,
        ...Object.entries(useAppStore.getState().runtimeBySessionKey || {})
          .filter(([, runtime]: any) => runtime?.isGenerating || runtime?.agentStatus === "running" || runtime?.agentStatus === "pending_review")
          .map(([key]) => key),
      ].filter(Boolean) as string[],
    );
    const victims = Array.from(cache.entries())
      .filter(([key]) => !protectedKeys.has(key))
      .sort((a, b) => a[1].lastAccessedAt - b[1].lastAccessedAt);
    while (cache.size > SESSION_CACHE_LIMIT && victims.length > 0) {
      const [victimKey] = victims.shift()!;
      cache.delete(victimKey);
    }
  }, [activeSessionKey]);
  const getCachedSessionTranscript = useCallback((sessionKey: string | null) => {
    if (!sessionKey) return null;
    const entry = sessionTranscriptCacheRef.current.get(sessionKey) || null;
    if (entry) {
      entry.lastAccessedAt = Date.now();
    }
    return entry;
  }, []);
  const globalSessions = sessionsByWorkspace[GLOBAL_CHAT_KEY] || [];
  const activeSessionRecord = useMemo(() => {
    if (!currentSessionId) return null;
    return (sessionsByWorkspace[activeSessionScope] || []).find((session: any) => session.id === currentSessionId) || null;
  }, [activeSessionScope, currentSessionId, sessionsByWorkspace]);
  const activeSessionRecoveryKey = useMemo(() => {
    if (!activeSessionRecord) return "";
    const messageCount = Array.isArray(activeSessionRecord.messages) ? activeSessionRecord.messages.length : 0;
    const runtimeTurnCount = Array.isArray(activeSessionRecord.runtimeSnapshot?.conversationTurns)
      ? activeSessionRecord.runtimeSnapshot.conversationTurns.length
      : 0;
    return [
      activeSessionRecord.id,
      activeSessionRecord.storageStatus || "",
      activeSessionRecord.turnCount || 0,
      activeSessionRecord.messageCount || 0,
      messageCount,
      runtimeTurnCount,
    ].join(":");
  }, [activeSessionRecord]);
  const sidebarWorkspace = selectedWorkspace || currentWorkspace;
  const activeSessionStatus = agentStatus === "idle" && isStreaming ? "running" : agentStatus;
  const sessionStatuses = useMemo(() => {
    const statuses: Record<string, string> = {};
    for (const [sessionKey, runtime] of Object.entries(runtimeBySessionKey || {})) {
      if (sessionKey === activeSessionKey) continue;
      const status = runtime?.agentStatus || "idle";
      if (status !== "idle") statuses[sessionKey] = status;
      else if (runtime?.isGenerating) statuses[sessionKey] = "running";
    }
    if (activeSessionKey && activeSessionStatus !== "idle") statuses[activeSessionKey] = activeSessionStatus;
    return statuses;
  }, [activeSessionKey, activeSessionStatus, runtimeBySessionKey]);
  const workspaceStatuses = useMemo(() => {
    const rank: Record<string, number> = { error: 4, pending_review: 3, running: 2, idle: 1 };
    const next: Record<string, string> = {};
    const promote = (workspacePath: string, status: string) => {
      if (!workspacePath || status === "idle") return;
      const current = next[workspacePath] || "idle";
      if ((rank[status] || 0) > (rank[current] || 0)) next[workspacePath] = status;
    };
    workspaces.forEach((workspace) => {
      const activeSessionId = activeSessionByWorkspace[workspace.path] ?? null;
      const activeKey = resolveSessionRuntimeKey(workspace.path, activeSessionId);
      if (activeKey && sessionStatuses[activeKey]) {
        promote(workspace.path, sessionStatuses[activeKey]);
      }
      const prefix = `${workspace.path}:`;
      Object.entries(sessionStatuses).forEach(([sessionKey, status]) => {
        if (sessionKey.startsWith(prefix)) promote(workspace.path, status);
      });
    });
    promote(currentWorkspace, activeSessionStatus);
    return next;
  }, [activeSessionByWorkspace, activeSessionStatus, currentWorkspace, sessionStatuses, workspaces]);
  const modelRuntimeLock: ModelRuntimeLock = useMemo(() => {
    const hasActiveRun =
      isStreaming ||
      agentStatus === "running" ||
      agentStatus === "pending_review";
    const hasBackgroundRun = Object.values(runtimeBySessionKey || {}).some((runtime: any) =>
      runtime?.isGenerating ||
      runtime?.agentStatus === "running" ||
      runtime?.agentStatus === "pending_review"
    );
    if (!hasActiveRun && !hasBackgroundRun) return { isLocked: false };
    return {
      isLocked: true,
      activeProfile: config.activeProfile,
      activeCloudServerId: config.activeProfile === "cloud" ? config.activeCloudServerId : "",
      reason: config.language === "en"
        ? "A model run is active."
        : "模型正在执行中。",
    };
  }, [agentStatus, config.activeCloudServerId, config.activeProfile, config.language, isStreaming, runtimeBySessionKey]);

  // ── Layout State ──────────────────────────────────────────────────────
  const rightPanelWidth = useAppStore((s) => s.rightPanelWidth);
  const sidebarWidth = useAppStore((s) => s.sidebarWidth);
  const activeSidebarWidth = canvasMode ? CANVAS_SIDEBAR_WIDTH : sidebarWidth;
  const isViewingFile = useAppStore((s) => !!s.fileViewerPath);
  const setRightPanelWidth = useAppStore((s) => s.setRightPanelWidth);
  const setSidebarWidth = useAppStore((s) => s.setSidebarWidth);
  const closeRightPanel = useAppStore((s) => s.closeRightPanel);
  const closeFilePanel = useAppStore((s) => s.closeFilePanel);
  const isRightPanelVisible = showPlanPanel || showDiff || showTerminal || rightPanelTab === "subagents";
  const isFilePanelVisible = showFilePanel;
  const layoutRef = useRef<HTMLDivElement>(null);
  const cancelPanelResizeRef = useRef<(() => void) | null>(null);
  const [isWorkspaceDropActive, setIsWorkspaceDropActive] = useState(false);
  const [mainUpdateStatus, setMainUpdateStatus] = useState<MainUpdateStatus>("idle");
  const [availableMainUpdate, setAvailableMainUpdate] = useState<MainUpdateInfo | null>(null);
  const [mainUpdateError, setMainUpdateError] = useState("");
  const [mainUpdateProgress, setMainUpdateProgress] = useState<MainUpdateProgress | null>(null);
  const [lastMainUpdateCheckedAt, setLastMainUpdateCheckedAt] = useState<number | null>(null);
  const [appVersion, setAppVersion] = useState("");

  // ── Modal State ───────────────────────────────────────────────────────
  const isSettingsOpen = useAppStore((s) => s.isSettingsOpen);
  const settingsTab = useAppStore((s) => s.settingsTab);
  const isSkillsOpen = useAppStore((s) => s.isSkillsOpen);
  const [isKnowledgeOpen, setIsKnowledgeOpen] = useState(false);
  const isAddingSkill = useAppStore((s) => s.isAddingSkill);
  const setIsSettingsOpen = useAppStore((s) => s.setIsSettingsOpen);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const setIsSkillsOpen = useAppStore((s) => s.setIsSkillsOpen);
  const setIsAddingSkill = useAppStore((s) => s.setIsAddingSkill);
  const refreshSessionsForScope = useCallback(async (
    scopeKey: string,
    options: { rebuildIndex?: boolean } = {},
  ) => {
    const generation = workspaceSessionReadGenerations.current.get(scopeKey);
    if (isWorkspaceClearSubmissionBarrierActive(scopeKey)) return [];
    try {
      let diskSessions = options.rebuildIndex
        ? await rebuildProjectSessionsIndex(scopeKey)
        : await listProjectSessions(scopeKey);
      if (generation !== workspaceSessionReadGenerations.current.get(scopeKey) ||
          isWorkspaceClearSubmissionBarrierActive(scopeKey)) {
        return useAppStore.getState().sessionsByWorkspace[scopeKey] || [];
      }
      const existingBeforeMerge = useAppStore.getState().sessionsByWorkspace[scopeKey] || [];
      const existingTemporaryIds = new Set(
        existingBeforeMerge
          .filter((session: any) => session.storageStatus === "temporary")
          .map((session: any) => String(session.id)),
      );
      diskSessions
        .filter((session: any) => shouldDiscardMissingSession(session) && !existingTemporaryIds.has(String(session.id)))
        .forEach((session: any) => {
          void deleteProjectSession(scopeKey, session.id).catch((error) => {
            appendDebugLog("warn", "session.storage", {
              phase: "prune_missing_failed",
              scopeKey,
              sessionId: session.id,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        });
      let mergedSessions = diskSessions;
      useAppStore.setState((state: any) => {
        const existing = state.sessionsByWorkspace[scopeKey] || [];
        const selectedId = scopeKey === resolveSessionWorkspaceKey(state.currentWorkspace)
          ? state.currentSessionId
          : state.activeSessionByWorkspace[scopeKey] ?? null;
        const existingById = new Map(existing.map((session: any) => [String(session.id), session]));
        const diskIds = new Set(diskSessions.map((session: any) => String(session.id)));
        const shouldKeepLocalSession = (session: any) =>
          !shouldDiscardMissingSession(session) && (
          session.active ||
          session.recordingDisabled ||
          session.storageStatus === "temporary" ||
          (Array.isArray(session.messages) && session.messages.length > 0) ||
          !!session.runtimeSnapshot
        );
        const localOnlySessions = existing.filter((session: any) =>
          !diskIds.has(String(session.id)) && shouldKeepLocalSession(session)
        );
        const shouldPreferLocalActive = localOnlySessions.some((session: any) => session.active);
        const normalizedDiskSessions = (shouldPreferLocalActive
          ? diskSessions
              .filter((session: any) => !shouldDiscardMissingSession(session))
              .map((session: any) => ({ ...session, active: false }))
          : diskSessions.map((session: any) => {
              const localSession = existingById.get(String(session.id));
              if (localSession) {
                return mergeDiskSessionWithLocal(
                  localSession,
                  session,
                  selectedId,
                );
              }
              return shouldDiscardMissingSession(session) ? null : session;
            }))
          .filter(Boolean);
        mergedSessions = sortSessionsByRecent([...localOnlySessions, ...normalizedDiskSessions])
          .map((session: any) => ({
            ...session,
            active: selectedId != null ? Number(session.id) === selectedId : session.active === true,
          }));
        return {
          sessionsByWorkspace: {
            ...state.sessionsByWorkspace,
            [scopeKey]: mergedSessions,
          },
        };
      });
      return mergedSessions;
    } catch (error) {
      appendDebugLog("warn", "session.storage", {
        phase: options.rebuildIndex ? "rebuild_failed" : "list_failed",
        scopeKey,
        error: error instanceof Error ? error.message : String(error),
      });
      return useAppStore.getState().sessionsByWorkspace[scopeKey] || [];
    }
  }, []);

  const persistCurrentSessionInBackground = useCallback(() => {
    if (!sessionMigrationReady) return;
    const state = useAppStore.getState();
    if (!state.currentSessionId) return;
    const scopeKey = resolveSessionWorkspaceKey(state.currentWorkspace);
    const sessionKey = resolveSessionRuntimeKey(scopeKey, state.currentSessionId);
    if (sessionKey && autosaveSuspendedForSessionRef.current === sessionKey) {
      return;
    }
    const sessionRecord = (state.sessionsByWorkspace[scopeKey] || [])
      .find((session: any) => session.id === state.currentSessionId);
    const planLifecycleEpoch = resolveSessionPlanLifecycleEpoch(sessionRecord) ||
      createPlanLifecycleSessionEpoch(Number(state.currentSessionId) || Date.now());
    if (!resolveSessionPlanLifecycleEpoch(sessionRecord)) {
      state.updateSession(scopeKey, state.currentSessionId, { planLifecycleEpoch });
    }
    state.saveCurrentRuntimeToSession();
    const savedRuntimeRef = sessionKey
      ? useAppStore.getState().runtimeBySessionKey?.[sessionKey]
      : undefined;
    const storedSnapshot = buildStoredSessionSnapshot(
      state,
      scopeKey,
      state.currentSessionId,
      sessionTranscriptCacheRef.current,
    );
    const snapshot = storedSnapshot
      ? { ...storedSnapshot, planLifecycleEpoch }
      : null;
    if (!snapshot) return;
    const isPointerOnlyEmptySession =
      hasStoredSessionDetailPointer(snapshot) &&
      !hasRecoverableSessionTranscript(snapshot) &&
      (state.taskFlow || []).length === 0 &&
      (state.conversationTurns || []).length === 0;
    if (isPointerOnlyEmptySession) return;
    if (!hasPersistableSessionTranscript(snapshot)) return;

    if (sessionKey) {
      const taskFlowSnapshot = sanitizeTaskBlocksForPersist(state.taskFlow || []);
      const previousCachedTranscript = sessionTranscriptCacheRef.current.get(sessionKey) || null;
      cacheSessionTranscript(sessionKey, {
        scopeKey,
        sessionId: state.currentSessionId,
        planLifecycleEpoch,
        taskFlow: taskFlowSnapshot,
        conversationTurns: snapshot.runtimeSnapshot.conversationTurns || [],
        runtimeSnapshot: snapshot.runtimeSnapshot,
        runtimeRef: savedRuntimeRef,
        hasMore: snapshot.transcriptPartial === true,
        nextBeforeTurnIndex: snapshot.transcriptPartial === true
          ? previousCachedTranscript?.nextBeforeTurnIndex ?? null
          : null,
        totalTurns: snapshot.transcriptTotalTurns,
      });
    }

    state.updateSession(scopeKey, state.currentSessionId, {
      messages: snapshot.messages,
      runtimeSnapshot: snapshot.runtimeSnapshot,
      transcriptPartial: snapshot.transcriptPartial,
      transcriptLoadedTurns: snapshot.transcriptLoadedTurns,
      transcriptTotalTurns: snapshot.transcriptTotalTurns,
    });

    if (!state.config.sessionRecordingEnabled || snapshot.recordingDisabled) return;
    void saveProjectSession(scopeKey, snapshot)
      .then((saved) => {
        useAppStore.getState().updateSession(scopeKey, snapshot.id, {
          ...saved,
          storageStatus: "ok",
          recordingDisabled: false,
        });
      })
      .catch((error) => {
        appendDebugLog("warn", "session.storage", {
          phase: "background_save_failed",
          scopeKey,
          sessionId: snapshot.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }, [cacheSessionTranscript, sessionMigrationReady]);

  // ── Skills ────────────────────────────────────────────────────────────
  const skills = useAppStore((s) => s.skills);
  const toggleSkill = useAppStore((s) => s.toggleSkill);
  const deleteSkill = useAppStore((s) => s.deleteSkill);
  const addSkill = useAppStore((s) => s.addSkill);
  const updateSkill = useAppStore((s) => s.updateSkill);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const syncInit = initializeRegisteredE2EScenarios();
    if (syncInit.handled) {
      return syncInit.cleanup;
    }
    let disposed = false;
    let cleanup: (() => void) | undefined;
    void import("../tests/e2e/harness/e2e").then((mod) => {
      if (disposed) return;
      cleanup = mod.initializeE2EScenarios();
    });
    return () => {
      disposed = true;
      cleanup?.();
    };
  }, []);
  useEffect(() => {
    void useAppStore.getState().migrateLegacySkillPackages();
  }, []);
  useEffect(() => () => {
    if (sessionSaveTimerRef.current !== null) {
      window.clearTimeout(sessionSaveTimerRef.current);
      sessionSaveTimerRef.current = null;
    }
  }, []);
  useEffect(() => {
    appendDebugLog("info", "app.lifecycle", {
      phase: "app_mounted",
      currentWorkspace: currentWorkspace || "global",
      currentSessionId,
      taskFlowBlocks: taskFlow.length,
      agentMessages: agentMessages.length,
      conversationTurns: conversationTurns.length,
    });
  // Log only the initial mount snapshot.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    void applyAppIconVariant(config.appIconVariant).catch((error) => {
      appendDebugLog("warn", "app.icon", {
        phase: "apply_failed",
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }, [config.appIconVariant]);
  useEffect(() => {
    let cancelled = false;
    setSessionMigrationError(null);
    const migration = shareSessionStartupMigration(sessionStartupMigrationRef, async () => {
      const state = useAppStore.getState();
      // Local imports and native CAS/cleanup form one shared transaction chain.
      const pending = Object.entries(state.sessionsByWorkspace).flatMap(([workspace, sessions]) => sessions
        .filter(session => session._retirementMigrationPending === true && !session.recordingDisabled && session.storageStatus !== "temporary")
        .map(session => ({ workspace, session })));
      if (pending.length > 0) {
        // Persist normalized owner identities before writing SQLite. A restart
        // between native commit and browser adoption must use the same epoch.
        useAppStore.setState({ sessionsByWorkspace: state.sessionsByWorkspace });
      }
      for (const { workspace, session } of pending) {
        const { _retirementMigrationPending: _pending, ...record } = session;
        const snapshot = {
          ...record,
          messages: record.messages?.length ? record.messages : record.runtimeSnapshot?.taskFlow || [],
        };
        const saved = await importLocalStartupSession(workspace, snapshot);
        if (!saved) continue;
        // Adopt each durable revision so a later failure can retry from the
        // remaining browser records without re-saving an earlier owner.
        useAppStore.setState(latest => ({
          sessionsByWorkspace: mergeCommittedStartupSessions(latest.sessionsByWorkspace, [{
            workspace, original: session, saved: { ...snapshot, ...saved },
          }]),
        }));
      }
      await ensureRetiredFeatureMigration([...new Set([
        ...Object.keys(state.sessionsByWorkspace || {}),
        ...(state.workspaces || []).map(workspace => workspace.path),
        ...(state.currentWorkspace ? [state.currentWorkspace] : []),
      ])]);
      try { window.localStorage.setItem("main.sessions.appDataMigrated.v4", "1"); } catch {}
    });
    void migration.then(() => {
      if (cancelled) return;
      setSessionMigrationReady(true);
    }, (error) => {
      if (cancelled) return;
      appendDebugLog("error", "session.retirementMigration", { error: error instanceof Error ? error.message : String(error) });
      setSessionMigrationError(error instanceof Error ? error.message : String(error));
    });
    return () => { cancelled = true; };
  }, [sessionMigrationAttempt]);
  useEffect(() => {
    if (!sessionMigrationReady) return;
    void refreshSessionsForScope(activeSessionScope);
  }, [activeSessionScope, refreshSessionsForScope, sessionMigrationReady]);
  useEffect(() => {
    if (!currentWorkspace) return;
    const startedAt = performance.now();
    appendDebugLog("info", "workspace.root", { phase: "set_start", currentWorkspace });
    void setWorkspaceRootIpc(currentWorkspace)
      .catch((error) => {
        appendDebugLog("warn", "workspace.root", {
          phase: "set_failed",
          currentWorkspace,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        appendDebugLog("info", "workspace.root", {
          phase: "set_done",
          currentWorkspace,
          elapsedMs: Math.round(performance.now() - startedAt),
        });
      });
  }, [currentWorkspace]);

  useEffect(() => {
    if (!sessionMigrationReady || !currentSessionId) return;
    const autosaveSessionKey = resolveSessionRuntimeKey(activeSessionScope, currentSessionId);
    if (autosaveSessionKey && autosaveSuspendedForSessionRef.current === autosaveSessionKey) {
      return;
    }

    // Cancel the older debounce before inspecting the new revision. In
    // particular, an admission publishes its `persisting` placeholder before
    // its own durable save starts; an older timer must not survive that render
    // and serialize the placeholder (or later overwrite the accepted Turn).
    if (sessionSaveTimerRef.current !== null) {
      window.clearTimeout(sessionSaveTimerRef.current);
      sessionSaveTimerRef.current = null;
    }
    const admissionQueue = useAppStore.getState().workspaceTurnQueue;
    const admissionPersistencePending = admissionQueue?.sessionKey === autosaveSessionKey &&
      admissionQueue.entries.some((entry) => entry.status === "persisting");
    if (admissionPersistencePending) {
      return;
    }
    // Runtime v2's checkpoint port already owns durable persistence for active runs.
    // Avoid racing its bounded mutation lease with redundant full-snapshot debounced saves.
    if (
      harnessRunMarker?.sessionKey === autosaveSessionKey &&
      harnessRunMarker?.status === "running"
    ) {
      return;
    }

    const messages = sanitizeTaskBlocksForPersist(taskFlow);
    const cachedTranscript = activeSessionKey ? getCachedSessionTranscript(activeSessionKey) : null;
    const loadedTurnCount = Array.isArray(conversationTurns) ? conversationTurns.length : 0;
    const {
      transcriptPartial,
      transcriptTotalTurns,
    } = resolveSessionTranscriptPageMetadata({
      loadedTurns: loadedTurnCount,
      totalTurns: Math.max(
        Number(cachedTranscript?.totalTurns) || 0,
        Number(useAppStore.getState().transcriptTotalTurns) || 0,
      ),
      hasMore: cachedTranscript?.hasMore === true || useAppStore.getState().transcriptPartial === true,
    });
    const runtimeSnapshot = {
      ...buildSessionRuntimeSnapshotFromStoreState(useAppStore.getState()),
      runtimeEventSchemaVersion: MAIN_THREAD_EVENT_SCHEMA_VERSION,
      runtimeEvents,
      harnessRunMarker,
      activeActionRequest,
      taskFlow: messages,
      agentMessages: sanitizeAgentMessagesForPersist(agentMessages),
      contextMemoryState,
      conversationTurns,
      currentTurnId,
      selectedMainModeKey,
      sessionModeAffinity: resolveSessionModeAffinity(
        activeSessionRecord as SessionModeAffinityLike,
        selectedMainModeKey,
      ),
      planArtifacts,
      planTasks,
      planExecutionEvidenceLedger,
      planExecutionEvidenceCount,
      planStage,
      isPlanApproved,
      showPlanPanel,
      showDiff,
      showTerminal,
      showFilePanel,
      rightPanelTab: normalizeStoredRightPanelTab(rightPanelTab),
      selectedDiffTaskId,
      transcriptPartial,
      transcriptLoadedTurns: loadedTurnCount,
      transcriptTotalTurns,
    };

    const shouldSkipDiskSave =
      typeof window !== "undefined" &&
      window.sessionStorage.getItem(`${SESSION_RECOVERY_SKIP_SAVE}:${activeSessionScope}:${currentSessionId}`) === "1" &&
      messages.length === 0 &&
      (!Array.isArray(conversationTurns) || conversationTurns.length === 0);

    if (shouldSkipDiskSave) {
      return;
    }

    if (messages.length === 0 && conversationTurns.length === 0 &&
        (hasStoredSessionDetailPointer(activeSessionRecord) || hasRecoverableSessionTranscript(activeSessionRecord))) {
      return;
    }

    const runtimeSignature = `${activeSessionScope}:${currentSessionId}:${stableRuntimeSignature({
      messages,
      runtimeSnapshot,
      transcriptPartial,
      transcriptLoadedTurns: loadedTurnCount,
      transcriptTotalTurns,
    })}`;
    if (lastSessionRuntimeSignatureRef.current === runtimeSignature) {
      return;
    }
    lastSessionRuntimeSignatureRef.current = runtimeSignature;

    updateSession(activeSessionScope, currentSessionId, {
      messages,
      runtimeSnapshot,
      transcriptPartial,
      transcriptLoadedTurns: loadedTurnCount,
      transcriptTotalTurns,
    });

    if (config.sessionRecordingEnabled) {
      sessionSaveTimerRef.current = window.setTimeout(() => {
        sessionSaveTimerRef.current = null;
        const state = useAppStore.getState();
        const session = (state.sessionsByWorkspace[activeSessionScope] || []).find((item: any) => item.id === currentSessionId);
        if (!session || session.recordingDisabled) return;
        if (!hasPersistableSessionTranscript({ ...session, messages, runtimeSnapshot })) {
          return;
        }
        void saveProjectSession(
          activeSessionScope,
          {
            ...session,
            messages,
            transcriptPartial,
            transcriptLoadedTurns: loadedTurnCount,
            transcriptTotalTurns,
            runtimeSnapshot,
          },
          {
            // The owner mutation coordinator evaluates this fence only when
            // this debounced write reaches the queue head. Therefore a save
            // captured before durable admission can never run after and
            // overwrite that admission with an obsolete snapshot.
            isCurrent: () => {
              const latest = useAppStore.getState();
              if (
                latest.currentSessionId !== currentSessionId ||
                resolveSessionWorkspaceKey(latest.currentWorkspace) !== activeSessionScope
              ) {
                return false;
              }
              const latestSessionKey = resolveSessionRuntimeKey(activeSessionScope, currentSessionId);
              const latestQueue = latest.workspaceTurnQueue;
              if (
                latestQueue?.sessionKey === latestSessionKey &&
                latestQueue.entries.some((entry) => entry.status === "persisting")
              ) {
                return false;
              }
              const latestMessages = sanitizeTaskBlocksForPersist(latest.taskFlow || []);
              const latestRuntimeSnapshot = buildSessionRuntimeSnapshotFromStoreState(latest);
              const latestCachedTranscript = latestSessionKey
                ? getCachedSessionTranscript(latestSessionKey)
                : null;
              const latestLoadedTurnCount = Array.isArray(latest.conversationTurns)
                ? latest.conversationTurns.length
                : 0;
              const latestTranscriptMetadata = resolveSessionTranscriptPageMetadata({
                loadedTurns: latestLoadedTurnCount,
                totalTurns: Math.max(
                  Number(latestCachedTranscript?.totalTurns) || 0,
                  Number(latest.transcriptTotalTurns) || 0,
                ),
                hasMore: latestCachedTranscript?.hasMore === true || latest.transcriptPartial === true,
              });
              const latestSignature = `${activeSessionScope}:${currentSessionId}:${stableRuntimeSignature({
                messages: latestMessages,
                runtimeSnapshot: latestRuntimeSnapshot,
                ...latestTranscriptMetadata,
              })}`;
              return latestSignature === runtimeSignature;
            },
          },
        )
          .then((saved) => {
            useAppStore.getState().updateSession(activeSessionScope, currentSessionId, {
              ...saved,
              storageStatus: "ok",
              recordingDisabled: false,
            });
          })
          .catch((error) => {
            if ((error as { code?: string })?.code === "project_session_stale_write_fenced") {
              appendDebugLog("info", "session.storage", {
                phase: "debounced_save_skipped_stale_revision",
                scopeKey: activeSessionScope,
                sessionId: currentSessionId,
              });
              return;
            }
            appendDebugLog("warn", "session.storage", {
              phase: "debounced_save_failed",
              scopeKey: activeSessionScope,
              sessionId: currentSessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }, 350);
    }
  }, [
    agentMessages,
    activeActionRequest,
    harnessRunMarker,
    activeSessionScope,
    activeSessionKey,
    contextMemoryState,
    conversationTurns,
    config.sessionRecordingEnabled,
    currentSessionId,
    currentTurnId,
    isPlanApproved,
    planArtifacts,
    planExecutionEvidenceLedger,
    planExecutionEvidenceCount,
    planStage,
    planTasks,
    rightPanelTab,
    sessionMigrationReady,
    selectedMainModeKey,
    selectedDiffTaskId,
    showDiff,
    showFilePanel,
    showPlanPanel,
    showTerminal,
    taskFlow,
    runtimeEvents,
    getCachedSessionTranscript,
    updateSession,
  ]);

  const activeDiffTask = useMemo(() => {
    return resolveVisiblePendingToolReview({
      taskFlow,
      request: activeActionRequest?.kind === "tool_permission" &&
        activeActionRequest.sessionKey === activeSessionKey
        ? activeActionRequest
        : null,
      pendingReviewTaskId,
      pendingToolCall,
    });
  }, [activeActionRequest, activeSessionKey, pendingReviewTaskId, pendingToolCall, taskFlow]);

  const handleAttachFile = async (): Promise<AttachmentPickerResult> => {
    const result: AttachmentPickerResult = { attachments: [], imageDataUrls: [], skipped: [] };
    try {
      const selected = await open({
        multiple: true, title: 'Attach files',
        filters: [{ name: 'Supported attachments', extensions: SUPPORTED_ATTACHMENT_EXTENSIONS }],
      });
      if (!selected) return result;

      const paths = Array.isArray(selected) ? selected : [selected];
      for (const path of paths) {
        const kind = classifyAttachment(path);
        if (kind === "unsupported") {
          result.skipped.push({ name: getAttachmentDisplayName(path), reason: "unsupported" });
          continue;
        }
        if (kind === "image") {
          try {
            result.imageDataUrls.push(await readAttachmentImageDataUrl(path));
          } catch {
            result.skipped.push({ name: getAttachmentDisplayName(path), reason: "read_error" });
          }
          continue;
        }
        const attachment = createAttachedFileDescriptor(path);
        if (attachment) {
          result.attachments.push(attachment);
        } else {
          result.skipped.push({ name: getAttachmentDisplayName(path), reason: "unsupported" });
        }
      }
    } catch (error) {
      console.error('Failed to attach file:', error);
    }
    return result;
  };

  const handleAcceptInline = (id: number) => {
    allowToolAction(id);
  };

  const handleRejectInline = (id: number) => {
    rejectToolAction(id);
  };

  // ── Send Message: delegates to store's sendMessage ─────────────────────
  // This replaces the old inline handleSendMessage + runAgentLoop +
  // executeToolCall + parseFullText + SSE parsing monolith.
  const pendingChatReplays = useRef(new Map<string, Promise<boolean>>());
  const handleSendMessage = useCallback(async (
    text: string,
    images?: string[],
    submitOptions?: {
      queuedUserMessageId?: string;
      onWorkspaceAccepted?: (owner: { sessionKey: string; sessionEpoch: string }) => void;
      workspaceComposerIntentSnapshot?: WorkspaceComposerIntentSnapshot;
      workspaceSubmissionPayloadSnapshot?: {
        contextMentions: string[];
        attachedFiles: AttachedFile[];
        knowledgeReferences?: readonly import("./lib/knowledgeReferences").KnowledgeReference[];
      };
    },
  ) => {
    const state = useAppStore.getState();
    const composerIntent = submitOptions?.workspaceComposerIntentSnapshot;
    const language = state.config.language === "en" ? "en" : "zh";
    const isWorkspaceSession = !!String(state.currentWorkspace || "").trim() &&
      resolveSessionWorkspaceKey(state.currentWorkspace) !== GLOBAL_CHAT_KEY;
    if (isWorkspaceSession && !submitOptions?.queuedUserMessageId) {
      const acceptance = await acceptWorkspaceComposerInstruction({
        text,
        images,
        language,
        intentSnapshot: composerIntent,
        payloadSnapshot: {
          contextMentions: submitOptions?.workspaceSubmissionPayloadSnapshot
            ? submitOptions.workspaceSubmissionPayloadSnapshot.contextMentions
            : state.contextMentions,
          attachedFiles: submitOptions?.workspaceSubmissionPayloadSnapshot
            ? submitOptions.workspaceSubmissionPayloadSnapshot.attachedFiles
            : state.attachedFiles,
          knowledgeReferences: submitOptions?.workspaceSubmissionPayloadSnapshot?.knowledgeReferences || [],
        },
        acceptWorkspaceInstruction: state.acceptWorkspaceInstruction,
      });
      appendDebugLog(acceptance.accepted ? "info" : "warn", "ui.workspaceInstruction", {
        phase: acceptance.accepted ? "accepted" : "rejected",
        ...(acceptance.accepted
          ? {
              receiptId: acceptance.receipt.receiptId,
              turnId: acceptance.receipt.turnId,
              queuePosition: acceptance.queuePosition,
              durability: acceptance.durability,
            }
          : { reason: acceptance.reason, retryable: acceptance.retryable }),
        textChars: text.length,
        images: images?.length ?? 0,
      });
      if (acceptance.accepted) submitOptions?.onWorkspaceAccepted?.(acceptance.receipt);
      return acceptance.accepted;
    }
    if (composerIntent?.lockedComposerRules) return false;
    const submissionText = resolveComposerSubmissionText(text, composerIntent, language);
    const visibleSessionKey = resolveSessionRuntimeKey(resolveSessionWorkspaceKey(state.currentWorkspace), state.currentSessionId) || "";
    const queuedReplay = submitOptions?.queuedUserMessageId
      ? state.queuedUserMessage?.id === submitOptions.queuedUserMessageId &&
        state.queuedUserMessage.sessionKey === visibleSessionKey &&
        state.queuedUserMessage.text === text
        ? state.queuedUserMessage
        : null
      : null;
    if (submitOptions?.queuedUserMessageId && !queuedReplay) return false;
    const submissionOriginSessionKey = visibleSessionKey;
    const contextMentionsSnapshot = queuedReplay
      ? [...(queuedReplay.contextMentions || [])]
      : [...(submitOptions?.workspaceSubmissionPayloadSnapshot?.contextMentions ?? state.contextMentions)];
    const attachedFilesSnapshot = queuedReplay
      ? [...(queuedReplay.attachedFiles || [])]
      : [...(submitOptions?.workspaceSubmissionPayloadSnapshot?.attachedFiles ?? state.attachedFiles)];
    const knowledgeReferencesSnapshot = queuedReplay
      ? [...(queuedReplay.knowledgeReferences || [])]
      : [...(submitOptions?.workspaceSubmissionPayloadSnapshot?.knowledgeReferences || [])];
    const lockedIntent = queuedReplay?.runtimeIntentOverride === "plan"
      ? "plan" : composerIntent?.lockedComposerIntent || undefined;
    const planInterviewMode = queuedReplay?.planInterviewMode || (composerIntent?.lockedComposerGrill
      ? lockedIntent === "plan" ? "grill_then_plan" : "grill"
      : undefined);
    const explicitComposerIntent = planInterviewMode ? "plan" : lockedIntent;
    const hasPayload =
      submissionText.trim().length > 0 ||
      knowledgeReferencesSnapshot.length > 0 ||
      contextMentionsSnapshot.length > 0 ||
      attachedFilesSnapshot.length > 0 ||
      (images?.length ?? 0) > 0;

    if (!hasPayload) {
      return false;
    }

    // one-shot capsule as soon as this handler accepts the message, while the
    // normal Store submission starts on the next paint.
    if (state.isGenerating || state.agentStatus === "running" || state.agentStatus === "pending_review") {
      appendDebugLog("warn", "ui.sendMessage", {
        phase: "queued_busy",
        agentStatus: state.agentStatus,
        isGenerating: state.isGenerating,
      });
      if (queuedReplay || composerIntent?.fromHistory) return false;
      return !!state.queueUserMessage(submissionText, images, {
        afterTurnId: state.currentTurnId || undefined,
        contextMentions: contextMentionsSnapshot,
        attachedFiles: attachedFilesSnapshot,
        knowledgeReferences: knowledgeReferencesSnapshot,
        ...(lockedIntent ? { runtimeIntentOverride: lockedIntent } : {}),
        ...(planInterviewMode ? { planInterviewMode } : {}),

      });
    }

    appendDebugLog("info", "ui.sendMessage", {
      phase: "accepted",
      textChars: submissionText.length,
      images: images?.length ?? 0,
      contextMentions: contextMentionsSnapshot.length,
      attachedFiles: attachedFilesSnapshot.length,
      currentTurnId: state.currentTurnId,
      taskFlowBlocks: state.taskFlow.length,
      agentMessages: state.agentMessages.length,
    });

    const dispatch = (onQueuedReplayPreflight?: (settled: Promise<{ kind: string }>) => void) => {
      const remote = queuedReplay?.remoteWeb;
      const latest = remote
        ? bindWorkspaceSession(visibleSessionKey, remote.sessionEpoch, remote.modelId)
        : useAppStore.getState();
      if (!latest) return false;
      return latest.sendMessage(submissionText, images, {
        ...(remote ? { webSearchEnabledOverride: remote.webSearchEnabled } : {}),
        ...(queuedReplay?.networkRead ? { networkReadOverride: queuedReplay.networkRead } : {}),
        ...(composerIntent?.fromHistory ? { fromHistory: true as const, editedTurnId: composerIntent.editedTurnId, onQueuedReplayPreflight } : {}),
        contextMentionsSnapshot,
        attachedFilesSnapshot,
        knowledgeReferencesSnapshot,
        ...(explicitComposerIntent ? { explicitIntent: explicitComposerIntent } : {}),
        ...(planInterviewMode ? { planInterviewMode } : {}),
        ...(composerIntent ? { subagentPreferenceOverride: composerIntent.subagentPreference } : {}),

        submissionOriginSessionKey,
        ...(queuedReplay
          ? {
              queuedUserMessageId: queuedReplay.id,
              runtimeIntentOverride: queuedReplay.runtimeIntentOverride,
              onQueuedReplayPreflight,
            }
          : {}),
      });
    };
    if (queuedReplay) {
      const replays = pendingChatReplays.current;
      const existing = replays.get(queuedReplay.id);
      if (existing) return existing;
      const replay = Promise.resolve().then(async () => {
        const latest = useAppStore.getState();
        if (latest.queuedUserMessage !== queuedReplay || latest.getCurrentSessionKey() !== visibleSessionKey ||
          latest.isGenerating || !["idle", "error"].includes(latest.agentStatus)) return false;
        let preflight: Promise<unknown> | undefined;
        if (!dispatch(settled => { preflight = settled; })) return false;
        await preflight;
        return useAppStore.getState().queuedUserMessage !== queuedReplay;
      }).finally(() => { replays.delete(queuedReplay.id); });
      replays.set(queuedReplay.id, replay);
      return replay;
    }
    if (composerIntent?.fromHistory) {
      const key = "history:" + visibleSessionKey;
      const replays = pendingChatReplays.current;
      if (replays.has(key)) return false;
      let preflight: Promise<{ kind: string }> | undefined;
      if (!dispatch(settled => { preflight = settled; })) return false;
      if (!preflight) return true;
      const replay = preflight.then(action => action.kind === "resume" || action.kind === "set_pending_decision")
        .finally(() => { replays.delete(key); });
      replays.set(key, replay);
      return replay;
    }
    scheduleRuntimeTask(() => dispatch());

    return true;
  }, []);

  const handleQuickReply = useCallback((
    choice: string | ReplyOption,
    sourceTurnId?: string,
    choiceRequest?: UserChoiceResolutionIdentity | null,
  ) => {
    const text = typeof choice === "string" ? choice : choice.value;
    const optionAction = typeof choice === "string" ? undefined : choice.action;
    const isCustomReply = typeof choice !== "string" && choice.source === "custom_reply";
    const state = useAppStore.getState();
    const submissionOriginSessionKey = (resolveSessionRuntimeKey(resolveSessionWorkspaceKey(state.currentWorkspace), state.currentSessionId) || "");
    const sourceTurn = sourceTurnId
      ? state.conversationTurns.find((turn) => turn.id === sourceTurnId) || null
      : null;
    const sessionKey = resolveSessionRuntimeKey(
      resolveSessionWorkspaceKey(state.currentWorkspace),
      state.currentSessionId,
    ) || "";
    const sourceChoiceBlock = sourceTurnId
      ? [...state.taskFlow].reverse().find((block) =>
          block.turnId === sourceTurnId &&
          block.type === "agent" &&
          block.archivedAfterChoice !== true &&
          Array.isArray(block.options) &&
          block.options.length > 0 &&
          block.choiceRequest?.requestId === choiceRequest?.requestId
        )
      : null;
    const liveChoiceIdentity = sourceChoiceBlock?.type === "agent"
      ? sourceChoiceBlock.choiceRequest
      : null;
    const exactChoiceIdentity = isExactUserChoiceResolutionIdentity(liveChoiceIdentity, choiceRequest) &&
      isMatchingUserChoiceResolution({
        identity: liveChoiceIdentity,
        sessionKey,
        turnId: sourceTurnId || "",
        optionValue: text,
        isCustomReply,
      });
    const ownsExecutionBlockerChoice = !!choiceRequest?.executionBlocker &&
      state.activeActionRequest?.kind === "user_choice" &&
      isExactUserChoiceResolutionIdentity(state.activeActionRequest, choiceRequest) &&
      state.harnessRunMarker?.status === "paused" &&
      state.harnessRunMarker.runId === choiceRequest.runId;
    const hasConflictingRuntimeOwner = state.isGenerating ||
      state.agentStatus === "running" ||
      (state.agentStatus === "pending_review" && !ownsExecutionBlockerChoice) ||
      (!!state.activeActionRequest && state.activeActionRequest.requestId !== choiceRequest?.requestId);
    if (!sourceTurn || !exactChoiceIdentity || hasConflictingRuntimeOwner) {
      appendDebugLog("warn", "ui.quickReply_identity_rejected", {
        sourceTurnId: sourceTurnId || null,
        requestId: choiceRequest?.requestId || null,
        runId: choiceRequest?.runId || null,
        sessionKey,
        reason: !sourceTurn
          ? "source_turn_missing"
          : !exactChoiceIdentity
          ? "choice_request_mismatch"
          : "another_runtime_owner_is_active",
      });
      return;
    }

    const e2eQuickReplyHandler = getE2EQuickReplyHandler();
    if (e2eQuickReplyHandler?.(text, sourceTurnId)) return;

    const reuseCurrentTurn = !!sourceTurnId && sourceTurnId === state.currentTurnId;
    const sourceTurnForLog = sourceTurnId
      ? state.conversationTurns.find((turn) => turn.id === sourceTurnId) || null
      : null;
    appendDebugLog("info", "ui.quickReply", {
      text,
      sourceTurnId,
      currentTurnId: state.currentTurnId,
      reuseCurrentTurn,
      sourceTurnFound: !!sourceTurnForLog,
      currentTurnStatus: state.currentTurnId
        ? state.conversationTurns.find((turn) => turn.id === state.currentTurnId)?.status
        : null,
      taskFlowBlocks: state.taskFlow.length,
      agentMessages: state.agentMessages.length,
      optionAction: optionAction ?? null,
    });
    const sourceIntent = resolveConversationTurnIntent(sourceTurn);
    const planApprovalQuickReplyAction = resolvePlanApprovalQuickReplyAction({
      text,
      optionAction,
      sourceIntent,
      isPlanApproved: state.isPlanApproved,
      planArtifacts: state.planArtifacts,
      planStage: state.planStage,
    });

    if (planApprovalQuickReplyAction === "approve_existing_plan") {
      appendDebugLog("info", "ui.quickReply_plan_approval", {
        text,
        sourceTurnId,
        currentTurnId: state.currentTurnId,
        planStage: state.planStage,
        planArtifacts: state.planArtifacts.length,
      });
      useAppStore.setState({
        ...(sourceTurnId ? { currentTurnId: sourceTurnId } : {}),
        input: "",
        contextMentions: [],
        attachedFiles: [],
      });
      scheduleRuntimeTask(() => {
        useAppStore.getState().approvePlan(text);
      });
      return;
    }

    if (planApprovalQuickReplyAction === "block_missing_plan_artifact") {
      appendPlanQuickReplyBlockedNotice(sourceTurnId, "typed_plan_artifact_missing_or_invalid", text);
      return;
    }

    const shouldReuseSourceTurn = !!sourceTurnId && !!sourceTurn && exactChoiceIdentity;
    const shouldExecuteFromQuickReply =
      optionAction === "execute_once" || optionAction === "approve_operation_once";
    const executeQuickReplyIntent = "execute" as const;
    if (optionAction === "cancel_operation") {
      useAppStore.setState((s) => ({
        ...(sourceTurnId ? { currentTurnId: sourceTurnId } : {}),
        input: "",
        contextMentions: [],
        attachedFiles: [],
        conversationTurns: sourceTurnId
          ? s.conversationTurns.map((turn) =>
              turn.id === sourceTurnId && turn.pendingOperationProposal
                ? {
                    ...turn,
                    pendingOperationProposal: {
                      ...turn.pendingOperationProposal,
                      approvalStatus: "cancelled",
                    },
                  }
                : turn,
            )
          : s.conversationTurns,
      }));
      if (sourceTurnId) {
        useAppStore.getState().closeTurnAsCanceled(sourceTurnId, {
          reason: "operation_cancelled",
          message: state.config.language === "en"
            ? "The proposed operation was canceled; this turn is now closed."
            : "用户已取消拟议操作，本回合已完成收口。",
        });
      }
      return;
    }

    const sendOptions = shouldReuseSourceTurn
      ? {
          reuseCurrentTurn: true,
          preservePlanState: sourceIntent === "plan",
          resolvedIntent: shouldExecuteFromQuickReply ? executeQuickReplyIntent : sourceIntent,
          replyOptionSourceTurnId: sourceTurnId,
          selectedReplyOptionText: text,
          replyOptionRequestIdentity: choiceRequest,
          replyOptionIsCustom: isCustomReply,
          parentRunIdOverride: choiceRequest?.runId,
          ...(shouldExecuteFromQuickReply
                      ? {
                          runtimeIntentOverride: executeQuickReplyIntent,
                          executionConsentGranted: true,
                        }
                      : {}),
          skipIntentResolution: true,
        }
      : shouldExecuteFromQuickReply
      ? {
          resolvedIntent: executeQuickReplyIntent,
          runtimeIntentOverride: executeQuickReplyIntent,
          executionConsentGranted: true,
          skipIntentResolution: true,
          replyOptionSourceTurnId: sourceTurnId,
          selectedReplyOptionText: text,
          replyOptionRequestIdentity: choiceRequest,
          replyOptionIsCustom: isCustomReply,
        }
      : undefined;

    if (isCustomReply || optionAction === "adjust_plan") {
      void (async () => {
        const acceptance = await useAppStore.getState().acceptWorkspaceInstruction({
          text,
          source: optionAction === "adjust_plan" ? "plan_adjustment" : "custom_reply",
          dispatchHints: {
            ...(optionAction === "adjust_plan"
              ? { resolvedIntent: "plan" as const, skipIntentResolution: true }
              : {}),
            ...({}),
            replyOptionSourceTurnId: sourceTurnId || "",
            selectedReplyOptionText: text,
            ...(choiceRequest ? { replyOptionRequestIdentity: JSON.parse(JSON.stringify(choiceRequest)) } : {}),
            replyOptionIsCustom: isCustomReply,
            ...(choiceRequest?.runId ? { parentRunIdOverride: choiceRequest.runId } : {}),
          },
        });
        if (!acceptance.accepted) {
          appendDebugLog("warn", "ui.quickReply_workspace_admission_rejected", {
            sourceTurnId: sourceTurnId || null,
            requestId: choiceRequest?.requestId || null,
            reason: acceptance.reason,
          });
          return;
        }
        if (optionAction === "adjust_plan") {
          const latest = useAppStore.getState();
          latest.abortController?.abort();
          useAppStore.setState({
            agentStatus: "idle",
            isGenerating: false,
            abortController: null,
            isPlanApproved: false,
            planApprovalChoice: null,
            planExecutionEvidenceLedger: [],
            planExecutionEvidenceCount: 0,
            planAutoResumeCount: 0,
            planExecutionProgressSnapshot: null,
          });
        }
      })();
      return;
    }

    useAppStore.setState({
      ...(shouldReuseSourceTurn ? { currentTurnId: sourceTurnId } : {}),
      input: "",
      contextMentions: [],
      attachedFiles: [],
      ...(optionAction === "allow_readonly_session" ? { readOnlyAutoApproveForSession: true } : {}),
      ...(shouldExecuteFromQuickReply && sourceTurnId
        ? { currentTurnExecutionConsent: { turnId: sourceTurnId, granted: true } }
        : {}),
    });

    scheduleRuntimeTask(() => {
      useAppStore.getState().sendMessage(text, undefined, {
        ...(sendOptions || {}),
        submissionOriginSessionKey,
      });
    });
  }, []);

  const handleStopGeneration = useCallback(() => {
    useAppStore.getState().stopGeneration();
  }, []);

  const handleLoadOlderSessionHistory = useCallback(async () => {
    const state = useAppStore.getState();
    const scopeKey = resolveSessionWorkspaceKey(state.currentWorkspace);
    const sessionId = state.currentSessionId;
    const sessionKey = resolveSessionRuntimeKey(scopeKey, sessionId);
    if (!sessionKey || !sessionId) return;

    const entry = getCachedSessionTranscript(sessionKey);
    const sessionRecord = (state.sessionsByWorkspace[scopeKey] || [])
      .find((session: any) => session.id === sessionId);
    const expectedSessionEpoch = resolveSessionPlanLifecycleEpoch(sessionRecord);
    if (!expectedSessionEpoch || entry?.planLifecycleEpoch !== expectedSessionEpoch) {
      sessionTranscriptCacheRef.current.delete(sessionKey);
      return;
    }
    if (!entry?.hasMore || !entry.nextBeforeTurnIndex) return;

    const page = await loadProjectSessionPage(scopeKey, sessionId, entry.nextBeforeTurnIndex, SESSION_INITIAL_PAGE_TURNS);
    const latestState = useAppStore.getState();
    const latestSessionRecord = (latestState.sessionsByWorkspace[scopeKey] || [])
      .find((session: any) => session.id === sessionId);
    if (
      resolveSessionRuntimeKey(
        resolveSessionWorkspaceKey(latestState.currentWorkspace),
        latestState.currentSessionId,
      ) !== sessionKey ||
      resolveSessionPlanLifecycleEpoch(latestSessionRecord) !== expectedSessionEpoch
    ) {
      return;
    }
    const hasReturnedDrafts = latestState.workspaceInstructionLedger.some(item => item.returnedToComposer);
    const olderRows = hasReturnedDrafts ? filterReturnedWorkspaceTranscript({
      conversationTurns: page.turns || [],
      taskFlow: page.messages || [],
      ledger: latestState.workspaceInstructionLedger,
      sessionKey,
      sessionEpoch: expectedSessionEpoch,
    }) : null;
    const merged = mergeSessionPage(olderRows ? latestState : entry, olderRows ? {
      ...page, turns: olderRows.conversationTurns, messages: olderRows.taskFlow,
    } : page);
    const nextEntry = {
      ...entry,
      taskFlow: merged.taskFlow,
      conversationTurns: merged.conversationTurns,
      ...(hasReturnedDrafts ? { runtimeSnapshot: buildSessionRuntimeSnapshotFromStoreState(latestState) } : {}),
      hasMore: page.hasMore,
      nextBeforeTurnIndex: page.nextBeforeTurnIndex ?? null,
      totalTurns: page.totalTurns,
    };
    cacheSessionTranscript(sessionKey, nextEntry);
    const patch = buildPagedRuntimePatch(nextEntry, useAppStore.getState());
    useAppStore.setState(patch);
    useAppStore.getState().saveCurrentRuntimeToSession();
    void useAppStore.getState().reconcileCurrentPlanFiles();
    cacheSessionTranscript(sessionKey, {
      ...nextEntry,
      runtimeRef: useAppStore.getState().runtimeBySessionKey?.[sessionKey],
    });
  }, [cacheSessionTranscript, getCachedSessionTranscript]);

  // --- Workspace & Session Management ---
  const restoreSessionState = async (target: any, id: number, scopeKey = activeSessionScope) => {
    if (!sessionMigrationReady) return;
    const restoreToken = ++sessionRestoreTokenRef.current;
    const expectedSessionKey = resolveSessionRuntimeKey(scopeKey, id);
    if (!expectedSessionKey) return;
    const restoreStartState = useAppStore.getState();
    const outerSession = (restoreStartState.sessionsByWorkspace[scopeKey] || [])
      .find((session: any) => session.id === id);
    const existingSessionEpoch = resolveSessionPlanLifecycleEpoch(outerSession) ||
      resolveSessionPlanLifecycleEpoch(target);
    const expectedSessionEpoch = existingSessionEpoch ||
      createPlanLifecycleSessionEpoch(Number(id) || Date.now());
    if (resolveSessionPlanLifecycleEpoch(outerSession) !== expectedSessionEpoch) {
      restoreStartState.updateSession(scopeKey, id, {
        planLifecycleEpoch: expectedSessionEpoch,
      });
    }
    target = {
      ...(target || { id }),
      planLifecycleEpoch: expectedSessionEpoch,
    };
    const admissionRestoreLease = beginSessionAdmissionRestore({
      sessionKey: expectedSessionKey,
      sessionEpoch: expectedSessionEpoch,
    });
    try {
    const liveRuntimeCandidate = expectedSessionKey && existingSessionEpoch
      ? restoreStartState.runtimeBySessionKey?.[expectedSessionKey]
      : null;
    const liveRuntime = liveRuntimeCandidate?.planLifecycle?.sessionKey === expectedSessionKey &&
      liveRuntimeCandidate.planLifecycle.sessionEpoch === expectedSessionEpoch
      ? liveRuntimeCandidate
      : null;
    useAppStore.setState({
      isGenerating: liveRuntime ? liveRuntime.isGenerating === true : false,
      agentStatus: liveRuntime ? liveRuntime.agentStatus || "idle" : "idle",
      abortController: liveRuntime ? liveRuntime.abortController || null : null,
    });
    if (!liveRuntime) {
      resetToEmptyChatView();
    }
    // The bootstrap/reset above is synchronous and intentionally precedes the
    // revision capture. From this point onward a newer runtime publication for
    // this exact Session wins over any cache or IPC result loaded below.
    let restoreRevisionFence: SessionRestoreRevisionFence | null =
      captureSessionRestoreRevisionFence(useAppStore.getState(), expectedSessionKey);
    const isCurrentRestore = () => {
      const state = useAppStore.getState();
      const currentOuterSession = (state.sessionsByWorkspace[scopeKey] || [])
        .find((session: any) => session.id === id);
      return (
        sessionRestoreTokenRef.current === restoreToken &&
        state.currentSessionId === id &&
        resolveSessionWorkspaceKey(state.currentWorkspace) === scopeKey &&
        resolveSessionPlanLifecycleEpoch(currentOuterSession) === expectedSessionEpoch
      );
    };
    let revisionConflictLogged = false;
    const releaseRestoreAutosaveSuspension = () => {
      if (expectedSessionKey && autosaveSuspendedForSessionRef.current === expectedSessionKey) {
        autosaveSuspendedForSessionRef.current = "";
      }
    };
    const canPublishRestore = (phase: string) => {
      if (!isCurrentRestore()) return false;
      if (isSessionRestoreRevisionFenceCurrent(
        restoreRevisionFence,
        useAppStore.getState(),
      )) {
        return true;
      }
      if (!revisionConflictLogged) {
        revisionConflictLogged = true;
        appendDebugLog("info", "session.restore", {
          sessionId: id,
          scopeKey,
          mode: "skipped_revision_conflict",
          phase,
        });
      }
      releaseRestoreAutosaveSuspension();
      lastSessionRuntimeSignatureRef.current = "";
      return false;
    };
    const refreshRestoreRevisionFence = () => {
      restoreRevisionFence = captureSessionRestoreRevisionFence(
        useAppStore.getState(),
        expectedSessionKey,
      );
    };
    const saveRestoredRuntimeToSession = () => {
      useAppStore.getState().saveCurrentRuntimeToSession();
      if (expectedSessionKey) {
        const existingCache = sessionTranscriptCacheRef.current.get(expectedSessionKey);
        if (existingCache) {
          sessionTranscriptCacheRef.current.set(expectedSessionKey, {
            ...existingCache,
            runtimeRef: useAppStore.getState().runtimeBySessionKey?.[expectedSessionKey],
            lastAccessedAt: Date.now(),
          });
        }
      }
      // Advancing after our own synchronous publication preserves the fence
      // for finishRestore without accepting a competing Session revision.
      refreshRestoreRevisionFence();
    };
    const finishRestore = (options?: { readonly needsPersist?: boolean }) => {
      if (!canPublishRestore("finish")) return;
      releaseRestoreAutosaveSuspension();
      if (!options?.needsPersist && target?.storageStatus === "ok") {
        const latest = useAppStore.getState();
        const restoredMessages = sanitizeTaskBlocksForPersist(latest.taskFlow);
        const restoredCachedTranscript = liveSessionKey ? getCachedSessionTranscript(liveSessionKey) : null;
        const restoredLoadedTurnCount = Array.isArray(latest.conversationTurns)
          ? latest.conversationTurns.length
          : 0;
        const restoredTranscriptMeta = resolveSessionTranscriptPageMetadata({
          loadedTurns: restoredLoadedTurnCount,
          totalTurns: Math.max(
            Number(restoredCachedTranscript?.totalTurns) || 0,
            Number(latest.transcriptTotalTurns) || 0,
          ),
          hasMore: restoredCachedTranscript?.hasMore === true || latest.transcriptPartial === true,
        });
        const sessionRecord = (latest.sessionsByWorkspace?.[scopeKey] || []).find(
          (candidate: any) => candidate.id === id,
        );
        const restoredRuntimeSnapshot = {
          ...buildSessionRuntimeSnapshotFromStoreState(latest),
          runtimeEventSchemaVersion: MAIN_THREAD_EVENT_SCHEMA_VERSION,
          runtimeEvents: latest.runtimeEvents,
          harnessRunMarker: latest.harnessRunMarker,
          activeActionRequest: latest.activeActionRequest,
          taskFlow: restoredMessages,
          agentMessages: sanitizeAgentMessagesForPersist(latest.agentMessages),
          contextMemoryState: latest.contextMemoryState,
          conversationTurns: latest.conversationTurns,
          currentTurnId: latest.currentTurnId,
          selectedMainModeKey: latest.selectedMainModeKey,
          sessionModeAffinity: resolveSessionModeAffinity(
            sessionRecord as SessionModeAffinityLike,
            latest.selectedMainModeKey,
          ),
          planArtifacts: latest.planArtifacts,
          planTasks: latest.planTasks,
          planExecutionEvidenceLedger: latest.planExecutionEvidenceLedger,
          planExecutionEvidenceCount: latest.planExecutionEvidenceCount,
          planStage: latest.planStage,
          isPlanApproved: latest.isPlanApproved,
          showPlanPanel: latest.showPlanPanel,
          showDiff: latest.showDiff,
          showTerminal: latest.showTerminal,
          showFilePanel: latest.showFilePanel,
          rightPanelTab: normalizeStoredRightPanelTab(latest.rightPanelTab),
          selectedDiffTaskId: latest.selectedDiffTaskId,
          transcriptPartial: restoredTranscriptMeta.transcriptPartial,
          transcriptLoadedTurns: restoredLoadedTurnCount,
          transcriptTotalTurns: restoredTranscriptMeta.transcriptTotalTurns,
        };
        lastSessionRuntimeSignatureRef.current = `${scopeKey}:${id}:${stableRuntimeSignature({
          messages: restoredMessages,
          runtimeSnapshot: restoredRuntimeSnapshot,
          transcriptPartial: restoredTranscriptMeta.transcriptPartial,
          transcriptLoadedTurns: restoredLoadedTurnCount,
          transcriptTotalTurns: restoredTranscriptMeta.transcriptTotalTurns,
        })}`;
      } else {
        lastSessionRuntimeSignatureRef.current = "";
      }
      if (isCurrentRestore()) {
        useAppStore.getState().markWorkspaceClearSubmissionReplayReady(scopeKey, id);
        void useAppStore.getState().reconcileCurrentPlanFiles();
      }
    };
    const startedAt = performance.now();
    const liveSessionKey = resolveSessionRuntimeKey(scopeKey, id);
    const targetHasPersistedTranscript =
      hasStoredSessionDetailPointer(target) ||
      hasRecoverableSessionTranscript(target);
    if (isEmptyTemporarySession(target)) {
      if (!canPublishRestore("temporary_empty")) return;
      resetToEmptyChatView();
      appendDebugLog("info", "session.restore", {
        sessionId: id,
        scopeKey,
        mode: "temporary_empty",
        elapsedMs: Math.round(performance.now() - startedAt),
      });
      finishRestore();
      return;
    }
    const cachedTranscriptCandidate = getCachedSessionTranscript(liveSessionKey);
    const cachedTranscript = cachedTranscriptCandidate?.planLifecycleEpoch === expectedSessionEpoch
      ? cachedTranscriptCandidate
      : null;
    if (cachedTranscriptCandidate && !cachedTranscript) {
      if (!canPublishRestore("stale_transcript_cache_discard")) return;
      if (liveSessionKey) sessionTranscriptCacheRef.current.delete(liveSessionKey);
      appendDebugLog("warn", "session.restore", {
        sessionId: id,
        scopeKey,
        mode: "stale_transcript_cache_discarded",
      });
    }
    const liveRuntimeAdvancedSinceCache =
      !!liveRuntime &&
      (!cachedTranscript || cachedTranscript.runtimeRef !== liveRuntime);
    // liveRuntime is already resolved at the start of this function
    const shouldUseLiveRuntime =
      !!liveRuntime &&
      (
        !targetHasPersistedTranscript ||
        target?.storageStatus === "temporary" ||
        liveRuntime.isGenerating === true ||
        liveRuntime.agentStatus === "running" ||
        liveRuntime.agentStatus === "pending_review" ||
        liveRuntimeAdvancedSinceCache
      );
    if (shouldUseLiveRuntime && canPublishRestore("live_runtime") && useAppStore.getState().restoreRuntimeForSession(liveSessionKey, {
      resetPanels: true,
      requireTranscript: targetHasPersistedTranscript,
    })) {
      if (liveSessionKey && cachedTranscriptCandidate && cachedTranscriptCandidate.runtimeRef !== liveRuntime) {
        sessionTranscriptCacheRef.current.delete(liveSessionKey);
      }
      appendDebugLog("info", "session.restore", {
        sessionId: id,
        scopeKey,
        mode: "live_runtime",
        elapsedMs: Math.round(performance.now() - startedAt),
      });
      finishRestore({ needsPersist: true });
      return;
    }

    if (cachedTranscript && (cachedTranscript.taskFlow.length > 0 || cachedTranscript.conversationTurns.length > 0 || !targetHasPersistedTranscript)) {
      if (!canPublishRestore("transcript_cache")) return;
      const patch = buildPagedRuntimePatch(cachedTranscript, useAppStore.getState());
      useAppStore.setState(patch);
      appendDebugLog("info", "session.restore", {
        sessionId: id,
        scopeKey,
        mode: "transcript_cache",
        elapsedMs: Math.round(performance.now() - startedAt),
        taskFlowBlocks: patch.taskFlow.length,
        conversationTurns: patch.conversationTurns.length,
      });
      saveRestoredRuntimeToSession();
      finishRestore();
      return;
    }
    let hydratedTarget = target;

    const hydratedHasTranscript = hasRecoverableSessionTranscript(hydratedTarget);
    if (
      hydratedTarget?.storageStatus === "ok" &&
      !hydratedHasTranscript &&
      !(Array.isArray(hydratedTarget?.messages) && hydratedTarget.messages.length > 0) &&
      !hydratedTarget?.recordingDisabled
    ) {
      try {
        const [meta, page] = await Promise.all([
          loadProjectSessionMeta(scopeKey, id),
          loadProjectSessionPage(scopeKey, id, null, SESSION_INITIAL_PAGE_TURNS),
        ]);
        if (!canPublishRestore("paged_load")) return;
        const merged = filterReturnedWorkspaceTranscript({
          ...mergeSessionPage(null, page),
          ledger: meta.runtimeSnapshot?.workspaceInstructionLedger,
          sessionKey: expectedSessionKey,
          sessionEpoch: expectedSessionEpoch,
        });
        const transcriptMetadata = resolveSessionTranscriptPageMetadata({
          loadedTurns: merged.conversationTurns.length,
          totalTurns: page.totalTurns,
          hasMore: page.hasMore,
        });
        const cacheEntry = {
          scopeKey,
          sessionId: id,
          planLifecycleEpoch: expectedSessionEpoch,
          taskFlow: merged.taskFlow,
          conversationTurns: merged.conversationTurns,
          runtimeSnapshot: meta.runtimeSnapshot,
          runtimeRef: useAppStore.getState().runtimeBySessionKey?.[liveSessionKey!],
          hasMore: page.hasMore,
          nextBeforeTurnIndex: page.nextBeforeTurnIndex ?? null,
          totalTurns: page.totalTurns,
        };
        cacheSessionTranscript(liveSessionKey!, cacheEntry);
        if (typeof window !== "undefined") {
          const recoveryKey = `${SESSION_RECOVERY_SKIP_SAVE}:${scopeKey}:${id}`;
          if (merged.taskFlow.length > 0 || merged.conversationTurns.length > 0) {
            window.sessionStorage.removeItem(recoveryKey);
          } else if (target?.storageStatus === "ok") {
            window.sessionStorage.setItem(recoveryKey, "1");
          }
        }
        const shouldIgnoreMissingMetaForLocalTemporary =
          target?.storageStatus === "temporary" &&
          isMissingSessionMeta(meta) &&
          merged.taskFlow.length === 0 &&
          merged.conversationTurns.length === 0;
        const shouldDiscardMissingMeta =
          target?.storageStatus !== "temporary" &&
          shouldDiscardMissingSession(meta) &&
          merged.taskFlow.length === 0 &&
          merged.conversationTurns.length === 0;
        if (shouldDiscardMissingMeta) {
          if (!canPublishRestore("missing_prune")) return;
          const state = useAppStore.getState();
          const sessions = state.sessionsByWorkspace[scopeKey] || [];
          const fallbackSession = chooseSessionAfterDelete(sessions, id);
          removeSession(scopeKey, id, { nextSessionId: fallbackSession?.id ?? null });
          appendDebugLog("warn", "session.restore", {
            sessionId: id,
            scopeKey,
            mode: "missing_pruned",
            elapsedMs: Math.round(performance.now() - startedAt),
          });
          if (fallbackSession) {
            void restoreSessionState(fallbackSession, fallbackSession.id, scopeKey);
          } else {
            releaseRestoreAutosaveSuspension();
            resetToEmptyChatView();
            finishRestore();
          }
          return;
        }
        hydratedTarget = shouldIgnoreMissingMetaForLocalTemporary
          ? {
              ...target,
              planLifecycleEpoch: expectedSessionEpoch,
              messages: [],
              ...transcriptMetadata,
              runtimeSnapshot: {
                ...(target.runtimeSnapshot || {}),
                taskFlow: [],
                conversationTurns: [],
                ...transcriptMetadata,
              },
            }
          : {
              ...target,
              ...meta,
              planLifecycleEpoch: expectedSessionEpoch,
              messages: merged.taskFlow,
              ...transcriptMetadata,
              runtimeSnapshot: {
                ...(meta.runtimeSnapshot || {}),
                taskFlow: merged.taskFlow,
                conversationTurns: merged.conversationTurns,
                ...transcriptMetadata,
              },
            };
        if (!canPublishRestore("paged_hydration")) return;
        if (!shouldIgnoreMissingMetaForLocalTemporary) {
          updateSession(scopeKey, id, hydratedTarget);
        }
      } catch (error) {
        appendDebugLog("warn", "session.restore", {
          sessionId: id,
          scopeKey,
          mode: "paged_load_failed",
          error: error instanceof Error ? error.message : String(error),
        });
        try {
          hydratedTarget = {
            ...(await loadProjectSession(scopeKey, id)),
            planLifecycleEpoch: expectedSessionEpoch,
          };
          if (!canPublishRestore("legacy_load")) return;
          updateSession(scopeKey, id, hydratedTarget);
        } catch (fallbackError) {
          appendDebugLog("warn", "session.restore", {
            sessionId: id,
            scopeKey,
            mode: "load_failed",
            error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
          });
          hydratedTarget = { ...hydratedTarget, storageStatus: "missing" };
        }
      }
    }
    if (!canPublishRestore("hydrated_target")) return;

    if (
      hydratedTarget?.storageStatus === "missing" &&
      !hydratedTarget?.runtimeSnapshot &&
      !(Array.isArray(hydratedTarget?.messages) && hydratedTarget.messages.length > 0)
    ) {
      const state = useAppStore.getState();
      const sessions = state.sessionsByWorkspace[scopeKey] || [];
      const fallbackSession = chooseSessionAfterDelete(sessions, id);
      removeSession(scopeKey, id, { nextSessionId: fallbackSession?.id ?? null });
      appendDebugLog("warn", "session.restore", {
        sessionId: id,
        scopeKey,
        mode: "missing_pruned",
        elapsedMs: Math.round(performance.now() - startedAt),
      });
      if (fallbackSession) {
        void restoreSessionState(fallbackSession, fallbackSession.id, scopeKey);
      } else {
        releaseRestoreAutosaveSuspension();
        resetToEmptyChatView();
        finishRestore();
      }
      return;
    }

    target = {
      ...(hydratedTarget || { id }),
      planLifecycleEpoch: expectedSessionEpoch,
    };
    if (target?.runtimeSnapshot && hasPersistableSessionTranscript(target)) {
      const snapshot = target.runtimeSnapshot;
      const snapshotTaskFlow = hasArrayItems(snapshot.taskFlow) ? snapshot.taskFlow : target.messages;
      const rawSnapshotTurns = hasArrayItems(snapshot.conversationTurns) ? snapshot.conversationTurns : [];
      const restoredTaskFlow = sanitizeTaskBlocksForPersist(snapshotTaskFlow || []);
      const restoredConversationTurns = normalizeInterruptedConversationTurnsForRestore(
        rawSnapshotTurns,
        restoredTaskFlow,
        scopeKey !== GLOBAL_CHAT_KEY,
      );
      const restoreModifiedTranscript =
        restoredConversationTurns.length !== rawSnapshotTurns.length ||
        restoredConversationTurns.some((turn, index) => turn !== rawSnapshotTurns[index]);
      if (!canPublishRestore("runtime_snapshot")) return;
      useAppStore.setState(buildRestoredSessionRuntimePatch({
        snapshot: {
          ...snapshot,
          taskFlow: restoredTaskFlow,
          conversationTurns: restoredConversationTurns,
        },
        fallbackState: useAppStore.getState(),
        workspacePath: scopeKey,
        expectedSessionKey,
        expectedSessionEpoch,
        taskFlow: restoredTaskFlow,
        conversationTurns: restoredConversationTurns,
        currentTurnId: snapshot.currentTurnId ?? null,
        resetPanels: true,
      }));
      appendDebugLog("info", "session.restore", {
        sessionId: id,
        mode: "runtimeSnapshot",
        elapsedMs: Math.round(performance.now() - startedAt),
        taskFlowBlocks: restoredTaskFlow.length,
        agentMessages: (snapshot.agentMessages || []).length,
        conversationTurns: restoredConversationTurns.length,
      });
      saveRestoredRuntimeToSession();
      finishRestore({ needsPersist: restoreModifiedTranscript });
      return;
    }

    if (target?.messages?.length) {
      if (!canPublishRestore("legacy_messages")) return;
      const projectHistory = createTerminalCredentialProjection(target);
      const messages = projectHistory(target.messages as TaskBlock[]);
      const storedTitle = projectHistory(String(target.title || ""));
      syncTaskIdCounterFromBlocks(messages);
      const turnId = `loaded-${id}-${Date.now()}`;
      const restoredMainMode = resolveSessionModeAffinity(target as SessionModeAffinityLike, "main_mode");
      const restoredTitle = normalizeConversationDisplayTitle(
        storedTitle,
        48,
        useAppStore.getState().config.language === "en" ? "New task" : "新的任务",
      );
      useAppStore.setState({
        taskFlow: messages,
        selectedMainModeKey: restoredMainMode,
        selectedDiffTaskId: null,
        planExecutionEvidenceLedger: [],
        planExecutionEvidenceCount: 0,
        conversationTurns: [{
          id: turnId,
          userPrompt: storedTitle,
          title: restoredTitle,
          mode: scopeKey === GLOBAL_CHAT_KEY ? 'chat' as const : 'edit' as const,
          status: 'done' as const,
          summary: restoredTitle,
          blockIds: messages.map(message => message.id),
          collapsed: true,
          createdAt: Date.now(),
        }],
        currentTurnId: turnId,
        currentTurnState: {
          interceptorHandled: false,
          interceptorThought: "",
          lastReportedThought: "",
          lastReportedAssistantText: "",
          capsuleExplanation: null,
          turnId: "",
        },
        showPlanPanel: false,
        showDiff: false,
        showTerminal: false,
        showFilePanel: false,
        fileViewerPath: "",
        fileViewerContent: "",
        fileViewerWindow: null,
        fileViewerError: "",
        fileViewerLoading: false,
        rightPanelTab: 'plan',
      });
      appendDebugLog("info", "session.restore", {
        sessionId: id,
        mode: "messages",
        elapsedMs: Math.round(performance.now() - startedAt),
        taskFlowBlocks: target.messages.length,
      });
      saveRestoredRuntimeToSession();
      finishRestore({ needsPersist: true });
      return;
    }

    const restoredMainMode = resolveSessionModeAffinity(target as SessionModeAffinityLike, "main_mode");
    if (!canPublishRestore("empty")) return;
    useAppStore.setState({
      taskFlow: [],
      selectedMainModeKey: restoredMainMode,
      selectedDiffTaskId: null,
      conversationTurns: [],
      currentTurnId: null,
      currentTurnState: {
        interceptorHandled: false,
        interceptorThought: "",
        lastReportedThought: "",
        lastReportedAssistantText: "",
        capsuleExplanation: null,
        turnId: "",
      },
      agentMessages: [],
      contextMemoryState: null,
      agentStatus: 'idle',
      isGenerating: false,
      abortController: null,
      pendingReviewResolve: null,
      pendingReviewTaskId: null,
      pendingToolCall: null,
      fullAccess: false,
      autoApproveTools: false,
      autoApproveToolScopes: [],
      preferSubagents: false,
      readOnlyAutoApproveForSession: false,
      showPlanPanel: false,
      showDiff: false,
      showTerminal: false,
      showFilePanel: false,
      fileViewerPath: "",
      fileViewerContent: "",
      fileViewerWindow: null,
      fileViewerError: "",
      fileViewerLoading: false,
      rightPanelTab: 'plan',
      planArtifacts: [],
      planTasks: [],
      planExecutionEvidenceLedger: [],
      planExecutionEvidenceCount: 0,
      planStage: 'idle',
      isPlanApproved: false,
      planApprovalChoice: null,
    });
    if (typeof window !== "undefined" && target?.storageStatus === "ok") {
      window.sessionStorage.setItem(`${SESSION_RECOVERY_SKIP_SAVE}:${scopeKey}:${id}`, "1");
    }
    appendDebugLog("info", "session.restore", {
      sessionId: id,
      mode: "empty",
      elapsedMs: Math.round(performance.now() - startedAt),
    });
    if (scopeKey !== GLOBAL_CHAT_KEY) {
      hydrateWorkspacePlanForEmptySession("empty_session_restore");
    }
    if (target?.storageStatus !== "ok") {
      saveRestoredRuntimeToSession();
    }
    finishRestore();
    } finally {
      settleSessionAdmissionRestore(admissionRestoreLease);
    }
  };

  const openSessionScope = (scopeKey: string) => {
    setCurrentWorkspace(scopeKey === GLOBAL_CHAT_KEY ? "" : scopeKey);
  };

  const handleOpenWorkspacePath = async (
    path: string,
    options: { selectFirstSession?: boolean; rebuildIndex?: boolean; existingOnly?: boolean } = {},
  ) => {
    const rawPath = String(path || "").trim();
    if (!rawPath) return;
    try {
      persistCurrentSessionInBackground();
      let stablePath = rawPath;
      try {
        stablePath = await canonicalizeWorkspacePath(rawPath);
      } catch {
        stablePath = await setWorkspaceRootIpc(rawPath);
      }
      const workspaces = useAppStore.getState().workspaces;
      const wasKnownWorkspace = workspaces.some((entry) => entry.path === stablePath);
      if ((options.existingOnly && !wasKnownWorkspace && !workspaces.some((entry) => entry.path === rawPath)) ||
          isWorkspaceClearSubmissionBarrierActive(stablePath)) return;
      const shouldRebuildIndex = options.rebuildIndex ?? !wasKnownWorkspace;
      addWorkspaceEntry(stablePath);
      const rememberedSessionId = useAppStore.getState().activeSessionByWorkspace[stablePath] ?? null;
      const existing = await refreshSessionsForScope(stablePath, { rebuildIndex: shouldRebuildIndex });
      if (!useAppStore.getState().workspaces.some((entry) => entry.path === stablePath) ||
          isWorkspaceClearSubmissionBarrierActive(stablePath)) return;
      const targetSession =
        existing.find((session: any) => rememberedSessionId != null && session.id === rememberedSessionId) ||
        existing.find((session: any) => session.active) ||
        (options.selectFirstSession ? existing[0] : null);
      if (targetSession) {
        void handleSelectSession(stablePath, targetSession.id);
      } else {
        setCurrentWorkspace(stablePath);
        setCurrentSessionId(null);
        resetToEmptyChatView();
        hydrateWorkspacePlanForEmptySession("workspace_open_empty");
        useAppStore.getState().markWorkspaceClearSubmissionReplayReady(stablePath, null);
      }
    } catch (error) {
      console.error("Failed to open workspace path:", error);
    }
  };

  const handleSelectWorkspace = async () => {
    try {
      const selected = await open({ directory: true, multiple: false, title: 'Select Project Workspace' });
      if (selected) {
        const selectedPath = Array.isArray(selected) ? selected[0] : selected;
        await handleOpenWorkspacePath(selectedPath, { selectFirstSession: true });
      }
    } catch (error) { console.error('Failed to select workspace:', error); }
  };

  // ── Shared helper: reset chat runtime state to empty view ──────────────
  const resetToEmptyChatView = useCallback(() => {
    useAppStore.setState((state) => {
      const resetAt = Date.now();
      const activeScopeKey = resolveSessionWorkspaceKey(state.currentWorkspace);
      const activeSession = (state.sessionsByWorkspace[activeScopeKey] || [])
        .find((session: any) => session.id === state.currentSessionId);
      const activeSessionKey = resolveSessionRuntimeKey(activeScopeKey, state.currentSessionId);
      const existingOuterEpoch = resolveSessionPlanLifecycleEpoch(activeSession);
      const activeSessionEpoch = activeSessionKey
        ? existingOuterEpoch || (
            state.planLifecycle.sessionKey === activeSessionKey
              ? state.planLifecycle.sessionEpoch
              : createPlanLifecycleSessionEpoch(resetAt)
          )
        : null;
      const emptyRuntime = buildEmptySessionRuntimeSnapshot(
        state,
        resolveSessionModeAffinity(
          activeSession as SessionModeAffinityLike | undefined,
          state.selectedMainModeKey,
        ),
        {
          sessionKey: activeSessionKey,
          sessionEpoch: activeSessionEpoch,
          createdAt: resetAt,
        },
      );
      const workflowMode = activeScopeKey === GLOBAL_CHAT_KEY
        ? "chat"
        : resolveWorkspaceAwareWorkflowMode(state.config.workflowMode, true);
      return {
        // A new/empty Session is a complete runtime-owner boundary. Reuse the
        // same canonical empty snapshot as persistence instead of manually
        // clearing only visible chat fields and leaking the previous Session's
        // closure ledger, checkpoints, events, queue, or provider lane state.
        ...emptyRuntime,
        lockedComposerCommand: null,
        config: {
          ...state.config,
          workflowMode,
        },
        ...(activeSessionKey && activeSessionEpoch && !existingOuterEpoch
          ? {
              sessionsByWorkspace: {
                ...state.sessionsByWorkspace,
                [activeScopeKey]: (state.sessionsByWorkspace[activeScopeKey] || []).map((session: any) =>
                  session.id === state.currentSessionId
                    ? { ...session, planLifecycleEpoch: activeSessionEpoch }
                    : session
                ),
              },
            }
          : {}),
        currentTurnExecutionConsent: { turnId: null, granted: false },
        agentStatus: "idle",
        isGenerating: false,
        abortController: null,
        pendingReviewResolve: null,
        pendingReviewTaskId: null,
        pendingToolCall: null,
      };
    });
  }, []);

  const hydrateWorkspacePlanForEmptySession = useCallback((reason: string) => {
    const state = useAppStore.getState();
    if (!state.currentWorkspace.trim()) return;
    const hydrationWorkspace = state.currentWorkspace;
    const hydrationSessionKey = state.getCurrentSessionKey();
    void state.ensurePlanArtifactsHydratedForWorkspace({
      reason,
    }).then((hydrated) => {
      const latest = useAppStore.getState();
      if (
        !hydrated ||
        latest.currentWorkspace !== hydrationWorkspace ||
        latest.getCurrentSessionKey() !== hydrationSessionKey
      ) return;
      latest.saveCurrentRuntimeToSession();
    });
  }, []);

  const handleOpenGlobalChat = async () => {
    const state = useAppStore.getState();
    if (!state.currentWorkspace && state.currentSessionId) return;
    persistCurrentSessionInBackground();

    openSessionScope(GLOBAL_CHAT_KEY);
    const existing = await refreshSessionsForScope(GLOBAL_CHAT_KEY);
    if (useAppStore.getState().currentWorkspace) return;
    if (existing.length === 0) {
      setCurrentWorkspace("");
      setCurrentSessionId(null);
      resetToEmptyChatView();
      useAppStore.getState().markWorkspaceClearSubmissionReplayReady(GLOBAL_CHAT_KEY, null);
      return;
    }

    const targetSession = existing.find((session: any) => session.active) || existing[0];
    markOnlySessionActive(GLOBAL_CHAT_KEY, targetSession.id);
    setCurrentSessionId(targetSession.id);
    void restoreSessionState(targetSession, targetSession.id, GLOBAL_CHAT_KEY);
  };

  const handleRemoveWorkspaceEntry = async (path: string) => {
    const state = useAppStore.getState();
    const wasActive = resolveSessionWorkspaceKey(state.currentWorkspace) === path;
    const remainingWorkspaces = state.workspaces.filter((entry) => entry.path !== path);
    if (wasActive) {
      persistCurrentSessionInBackground();
      setCurrentWorkspace("");
      setCurrentSessionId(null);
      resetToEmptyChatView();
    }
    removeWorkspaceEntry(path);

    if (!wasActive) return;
    const nextWorkspace = remainingWorkspaces[0]?.path;
    if (nextWorkspace) {
      await handleOpenWorkspacePath(nextWorkspace, { selectFirstSession: true, existingOnly: true });
    } else {
      await handleOpenGlobalChat();
    }
  };

  const requestWorkspaceAction = (action: WorkspaceDestructiveAction, path: string) => {
    const workspace = useAppStore.getState().workspaces.find((entry) => entry.path === path);
    if (!workspace || isWorkspaceClearSubmissionBarrierActive(path)) return;
    setPendingWorkspaceAction({ action, path, workspaceName: workspace.name, busy: false, error: "" });
  };

  const confirmWorkspaceAction = async () => {
    if (!pendingWorkspaceAction || pendingWorkspaceAction.busy) return;
    const { action, path } = pendingWorkspaceAction;
    const state = useAppStore.getState();
    if (!state.workspaces.some((entry) => entry.path === path)) {
      setPendingWorkspaceAction(null);
      return;
    }
    setPendingWorkspaceAction({ ...pendingWorkspaceAction, busy: true, error: "" });
    try {
      if (action === "remove") {
        await handleRemoveWorkspaceEntry(path);
      } else {
        const generations = workspaceSessionReadGenerations.current;
        generations.set(path, (generations.get(path) ?? 0) + 1);
        await state.clearChatHistory(path);
        for (const key of sessionTranscriptCacheRef.current.keys()) {
          if (parseSessionRuntimeKey(key)?.workspaceKey === path) sessionTranscriptCacheRef.current.delete(key);
        }
        const latest = useAppStore.getState();
        if (latest.currentWorkspace === path && latest.currentSessionId == null) {
          useAppStore.setState({ ...CLOSED_SESSION_PANEL_STATE });
        }
      }
      setPendingWorkspaceAction(null);
    } catch (error) {
      appendDebugLog("warn", "workspace.sidebar", { action, path, error: getErrorMessage(error) });
      setPendingWorkspaceAction({
        ...pendingWorkspaceAction,
        busy: false,
        error: config.language === "en" ? "Unable to complete the action. Try again." : "操作失败，请重试。",
      });
    }
  };

  const handleCreateSessionForScope = async (scopeKey: string) => {
    if (!scopeKey || isWorkspaceClearSubmissionBarrierActive(scopeKey)) return;

    const state = useAppStore.getState();
    const liveScope = resolveSessionWorkspaceKey(state.currentWorkspace);
    const shouldPersistPreviousSession =
      state.currentSessionId &&
      (liveScope !== scopeKey || !isEmptyTemporarySession(
        (state.sessionsByWorkspace[liveScope] || []).find((session: any) => session.id === state.currentSessionId),
      ));
    if (state.currentSessionId) {
      if (shouldPersistPreviousSession) persistCurrentSessionInBackground();
      updateSession(liveScope, state.currentSessionId, {
        messages: sanitizeTaskBlocksForPersist(useAppStore.getState().taskFlow),
        active: false,
      });
    }

    const isGlobalChat = scopeKey === GLOBAL_CHAT_KEY;
    const createdAt = Date.now();
    const createdAtIso = new Date(createdAt).toISOString();
    const planLifecycleEpoch = createPlanLifecycleSessionEpoch(createdAt);
    const newSessionKey = resolveSessionRuntimeKey(scopeKey, createdAt)!;
    const emptyRuntimeSnapshot = buildSessionRuntimeSnapshotFromStoreState({
      taskFlow: [],
      agentMessages: [],
      contextMemoryState: null,
      conversationTurns: [],
      currentTurnId: null,
      selectedMainModeKey: "main_mode",
      sessionModeAffinity: "main_mode",
      planArtifacts: [],
      planTasks: [],
      planExecutionEvidenceLedger: [],
      planExecutionEvidenceCount: 0,
      planLifecycle: createPlanLifecycleState({
        sessionKey: newSessionKey,
        sessionEpoch: planLifecycleEpoch,
        updatedAt: createdAt,
      }),
      planStage: "idle",
      isPlanApproved: false,
      planApprovalChoice: null,
      showPlanPanel: false,
      showDiff: false,
      showTerminal: false,
      showFilePanel: false,
      rightPanelTab: "plan",
      selectedDiffTaskId: null,
    });
    const ns = {
      id: createdAt,
      planLifecycleEpoch,
      title: isGlobalChat
        ? (config.language === "en" ? "New Chat" : "新聊天")
        : (config.language === "en" ? "New Conversation" : "新会话"),
      date: createdAtIso,
      updatedAt: createdAtIso,
      updatedAtMs: createdAt,
      active: true,
      sessionModeAffinity: "main_mode" as SessionModeAffinity,
      storageStatus: "temporary" as const,
      recordingDisabled: !config.sessionRecordingEnabled,
      messages: [] as TaskBlock[],
      runtimeSnapshot: emptyRuntimeSnapshot,
    };
    if (!isGlobalChat) addWorkspaceEntry(scopeKey);
    markAllSessionsInactive(scopeKey);
    openSessionScope(scopeKey);
    addSession(scopeKey, { ...ns, active: true });
    setCurrentSessionId(ns.id);
    sessionRecoveryAttemptRef.current = "";
    lastSessionRuntimeSignatureRef.current = "";
    resetToEmptyChatView();
    useAppStore.getState().setWorkflowMode(isGlobalChat ? "chat" : "edit");
    if (!isGlobalChat) hydrateWorkspacePlanForEmptySession("new_session");
    useAppStore.getState().markWorkspaceClearSubmissionReplayReady(scopeKey, ns.id);
  };

  const handleSelectSession = async (scopeKey: string, id: number) => {
    if (isWorkspaceClearSubmissionBarrierActive(scopeKey)) return;
    const state = useAppStore.getState();
    const currentScopeKey = resolveSessionWorkspaceKey(state.currentWorkspace);
    if (state.currentSessionId && (currentScopeKey !== scopeKey || state.currentSessionId !== id)) {
      persistCurrentSessionInBackground();
    }

    if (scopeKey !== GLOBAL_CHAT_KEY) addWorkspaceEntry(scopeKey);
    openSessionScope(scopeKey);
    markOnlySessionActive(scopeKey, id);
    setCurrentSessionId(id);
    const target = (useAppStore.getState().sessionsByWorkspace[scopeKey] || []).find((s: any) => s.id === id);
    const targetSessionKey = resolveSessionRuntimeKey(scopeKey, id);
    autosaveSuspendedForSessionRef.current = targetSessionKey || "";
    lastSessionRuntimeSignatureRef.current = "";
    useAppStore.setState({ ...CLOSED_SESSION_PANEL_STATE });
    void restoreSessionState(target, id, scopeKey);
  };

  const performDeleteSession = useCallback((scopeKey: string, id: number) => {
    setPendingSessionDelete((current) =>
      current?.scopeKey === scopeKey && current?.id === id ? null : current,
    );
    if (isWorkspaceClearSubmissionBarrierActive(scopeKey)) return;

    const state = useAppStore.getState();
    const generation = workspaceSessionReadGenerations.current.get(scopeKey);
    const wasCurrent = scopeKey === resolveSessionWorkspaceKey(state.currentWorkspace) && id === state.currentSessionId;
    const sessionTempKey = resolveSessionRuntimeKey(scopeKey, id);
    const sessionsBeforeDelete = state.sessionsByWorkspace[scopeKey] || [];
    const nextSession = wasCurrent ? chooseSessionAfterDelete(sessionsBeforeDelete, id) : null;
    const nextSessionId = nextSession?.id ?? null;
    const nextSessionKey = resolveSessionRuntimeKey(scopeKey, nextSessionId);
    if (sessionTempKey) {
      sessionTranscriptCacheRef.current.delete(sessionTempKey);
    }
    if (wasCurrent) {
      sessionRecoveryAttemptRef.current = "";
      lastSessionRuntimeSignatureRef.current = "";
      autosaveSuspendedForSessionRef.current = nextSessionKey || "";
    }
    removeSession(scopeKey, id, { nextSessionId });
    if (wasCurrent) {
      useAppStore.setState({ ...CLOSED_SESSION_PANEL_STATE });
      if (nextSession) {
        void restoreSessionState(nextSession, nextSession.id, scopeKey);
      } else {
        autosaveSuspendedForSessionRef.current = "";
        resetToEmptyChatView();
      }
    }
    void deleteProjectSession(scopeKey, id).then((sessions) => {
      if (generation !== workspaceSessionReadGenerations.current.get(scopeKey) ||
          isWorkspaceClearSubmissionBarrierActive(scopeKey)) return;
      useAppStore.setState((latest: any) => ({
        sessionsByWorkspace: {
          ...latest.sessionsByWorkspace,
          [scopeKey]: mergeSessionsAfterDelete(
            latest.sessionsByWorkspace[scopeKey] || [],
            id,
            sessions,
            scopeKey === resolveSessionWorkspaceKey(latest.currentWorkspace) ? latest.currentSessionId : latest.activeSessionByWorkspace[scopeKey] ?? null,
          ),
        },
      }));
    }).catch((error) => {
      appendDebugLog("warn", "session.storage", {
        phase: "delete_failed",
        scopeKey,
        sessionId: id,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    if (sessionTempKey) {
      void deleteChatSessionTempFiles(sessionTempKey).catch((error) => {
        appendDebugLog("warn", "session.temp", {
          phase: "delete_failed",
          scopeKey,
          sessionId: id,
          sessionTempKey,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }, [removeSession, resetToEmptyChatView, restoreSessionState]);

  const handleDeleteSession = useCallback((scopeKey: string, id: number) => {
    const session = (useAppStore.getState().sessionsByWorkspace[scopeKey] || []).find((item: any) => item.id === id);
    setPendingSessionDelete({
      scopeKey,
      id,
      title: getSessionDeleteTitle(session, config.language),
      workspaceLabel: getWorkspaceDeleteLabel(scopeKey, workspaces, config.language),
    });
  }, [config.language, workspaces]);

  const handleRenameSession = useCallback((scopeKey: string, sessionId: number, rawTitle: string) => {
    const nextTitle = normalizeManualSessionTitle(rawTitle);
    if (!nextTitle || isWorkspaceClearSubmissionBarrierActive(scopeKey)) return;
    const state = useAppStore.getState();
    const target = (state.sessionsByWorkspace[scopeKey] || []).find((item: any) => item.id === sessionId);
    if (!target) return;
    if (String(target.title || "").trim() === nextTitle && target.titleSource === "manual") {
      return;
    }

    const preservedUpdatedAt = target.updatedAt;
    const preservedUpdatedAtMs = target.updatedAtMs;
    updateSession(scopeKey, sessionId, {
      title: nextTitle,
      titleSource: "manual",
      ...(preservedUpdatedAt !== undefined ? { updatedAt: preservedUpdatedAt } : {}),
      ...(preservedUpdatedAtMs !== undefined ? { updatedAtMs: preservedUpdatedAtMs } : {}),
    });

    if (!state.config.sessionRecordingEnabled || target.recordingDisabled || isEmptyTemporarySession(target)) {
      return;
    }

    const isActive =
      resolveSessionWorkspaceKey(state.currentWorkspace) === scopeKey &&
      state.currentSessionId === sessionId;
    let payload: Record<string, any> | null = null;
    if (isActive) {
      const built = buildStoredSessionSnapshot(
        useAppStore.getState(),
        scopeKey,
        sessionId,
        sessionTranscriptCacheRef.current,
      );
      if (built && hasPersistableSessionTranscript(built)) {
        payload = {
          ...built,
          title: nextTitle,
          titleSource: "manual",
          ...(preservedUpdatedAt !== undefined ? { updatedAt: preservedUpdatedAt } : {}),
          ...(preservedUpdatedAtMs !== undefined ? { updatedAtMs: preservedUpdatedAtMs } : {}),
        };
      }
    }
    if (!payload) {
      if (target.storageStatus !== "ok" && !hasPersistableSessionTranscript(target)) {
        return;
      }
      payload = {
        id: target.id,
        title: nextTitle,
        titleSource: "manual",
        ...(target.storageRevision != null ? { storageRevision: target.storageRevision } : {}),
        ...(preservedUpdatedAt !== undefined ? { updatedAt: preservedUpdatedAt } : {}),
        ...(preservedUpdatedAtMs !== undefined ? { updatedAtMs: preservedUpdatedAtMs } : {}),
        ...(target.date !== undefined ? { date: target.date } : {}),
      };
    }

    void saveProjectSession(scopeKey, payload)
      .then((saved) => {
        const latest = useAppStore.getState();
        const latestSession = (latest.sessionsByWorkspace[scopeKey] || []).find((item: any) => item.id === sessionId);
        if (!latestSession) return;
        const keepNewerTitle = latestSession.title !== nextTitle;
        latest.updateSession(scopeKey, sessionId, {
          ...(keepNewerTitle ? {} : { title: nextTitle, titleSource: "manual" as const }),
          ...(saved?.storageRevision != null ? { storageRevision: saved.storageRevision } : {}),
          storageStatus: "ok",
          recordingDisabled: false,
          ...(saved?.projectId ? { projectId: saved.projectId } : {}),
          ...(saved?.workspaceRoot ? { workspaceRoot: saved.workspaceRoot } : {}),
        });
      })
      .catch((error) => {
        appendDebugLog("warn", "session.storage", {
          phase: "rename_save_failed",
          scopeKey,
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }, [updateSession]);

  const handleForkSession = useCallback(async (
    scopeKey: string,
    sourceSessionId: number,
    options?: { targetTurnId?: string },
  ) => {
    if (!scopeKey || isWorkspaceClearSubmissionBarrierActive(scopeKey) || forkInFlightRef.current) {
      return;
    }
    forkInFlightRef.current = true;
    setIsForkingSession(true);
    try {
      const initialState = useAppStore.getState();
      const sourceSession = (initialState.sessionsByWorkspace[scopeKey] || []).find(
        (item: any) => item.id === sourceSessionId,
      );
      if (!sourceSession) return;
      const liveScope = resolveSessionWorkspaceKey(initialState.currentWorkspace);
      const sourceSessionKey = resolveSessionRuntimeKey(scopeKey, sourceSessionId);
      const isSourceCurrent = liveScope === scopeKey && initialState.currentSessionId === sourceSessionId;
      const liveSourceRuntime: Record<string, any> | null = isSourceCurrent
        ? {
            ...buildSessionRuntimeSnapshotFromStoreState(initialState),
            isGenerating: initialState.isGenerating,
            agentStatus: initialState.agentStatus,
            activeActionRequest: initialState.activeActionRequest,
            workspaceTurnQueue: initialState.workspaceTurnQueue,
            currentTurnId: initialState.currentTurnId,
            transcriptPartial: initialState.transcriptPartial,
          }
        : sourceSessionKey && initialState.runtimeBySessionKey?.[sourceSessionKey]
          ? { ...initialState.runtimeBySessionKey[sourceSessionKey] }
          : sourceSession.runtimeSnapshot
            ? { ...sourceSession.runtimeSnapshot }
            : null;

      const cachedTranscript = sourceSessionKey ? getCachedSessionTranscript(sourceSessionKey) : null;
      const liveSourceCandidate = {
        ...sourceSession,
        messages: liveSourceRuntime?.taskFlow ?? sourceSession.messages,
        runtimeSnapshot: liveSourceRuntime ?? sourceSession.runtimeSnapshot,
      };
      const needsDiskHydration =
        sourceSession.storageStatus === "ok" &&
        (
          !hasRecoverableSessionTranscript(liveSourceCandidate) ||
          liveSourceRuntime?.transcriptPartial === true ||
          sourceSession.transcriptPartial === true ||
          cachedTranscript?.hasMore === true
        );

      let effectiveSourceSession = sourceSession;
      let effectiveSourceRuntime: Record<string, any> | null = liveSourceRuntime;
      if (needsDiskHydration) {
        let diskSnapshot: any = null;
        try {
          diskSnapshot = await loadProjectSession(scopeKey, sourceSessionId);
        } catch (error) {
          appendDebugLog("warn", "session.fork", {
            phase: "load_source_failed",
            scopeKey,
            sourceSessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        if (isWorkspaceClearSubmissionBarrierActive(scopeKey)) return;
        const hasDiskTranscript = hasRecoverableSessionTranscript(diskSnapshot);
        if (hasDiskTranscript) {
          const incomingForMerge = hasRecoverableSessionTranscript(liveSourceCandidate)
            ? {
                ...liveSourceCandidate,
                transcriptPartial: true,
                runtimeSnapshot: {
                  ...(liveSourceRuntime || {}),
                  transcriptPartial: true,
                },
              }
            : null;
          const mergedSnapshot = incomingForMerge
            ? prepareProjectSessionSnapshotForSave(incomingForMerge, diskSnapshot, scopeKey)
            : diskSnapshot;
          const mergedEpoch =
            resolveSessionPlanLifecycleEpoch(sourceSession) ||
            resolveSessionPlanLifecycleEpoch(diskSnapshot) ||
            mergedSnapshot?.runtimeSnapshot?.planLifecycle?.sessionEpoch ||
            "";
          const filtered = sourceSessionKey && mergedEpoch
            ? filterReturnedWorkspaceTranscript({
                conversationTurns: mergedSnapshot?.runtimeSnapshot?.conversationTurns || [],
                taskFlow: mergedSnapshot?.messages || mergedSnapshot?.runtimeSnapshot?.taskFlow || [],
                ledger: mergedSnapshot?.runtimeSnapshot?.workspaceInstructionLedger,
                sessionKey: sourceSessionKey,
                sessionEpoch: mergedEpoch,
              })
            : {
                conversationTurns: mergedSnapshot?.runtimeSnapshot?.conversationTurns || [],
                taskFlow: mergedSnapshot?.messages || mergedSnapshot?.runtimeSnapshot?.taskFlow || [],
              };
          effectiveSourceSession = {
            ...diskSnapshot,
            ...sourceSession,
            modelConfig: sourceSession.modelConfig ?? diskSnapshot.modelConfig,
            activeSkills: sourceSession.activeSkills ?? diskSnapshot.activeSkills,
            messages: filtered.taskFlow,
          };
          effectiveSourceRuntime = {
            ...(diskSnapshot.runtimeSnapshot || {}),
            ...(liveSourceRuntime || {}),
            conversationTurns: filtered.conversationTurns,
            taskFlow: filtered.taskFlow,
            isGenerating: liveSourceRuntime?.isGenerating ?? false,
            agentStatus: liveSourceRuntime?.agentStatus ?? "idle",
            activeActionRequest: liveSourceRuntime?.activeActionRequest ?? null,
            workspaceTurnQueue: liveSourceRuntime?.workspaceTurnQueue ?? diskSnapshot?.runtimeSnapshot?.workspaceTurnQueue ?? null,
            currentTurnId: liveSourceRuntime?.currentTurnId ?? diskSnapshot?.runtimeSnapshot?.currentTurnId ?? null,
            transcriptPartial: false,
          };
        }
      }

      const latestBeforeBuild = useAppStore.getState();
      if (isWorkspaceClearSubmissionBarrierActive(scopeKey)) return;
      const latestSource = (latestBeforeBuild.sessionsByWorkspace[scopeKey] || []).find(
        (item: any) => item.id === sourceSessionId,
      );
      if (!latestSource) return;

      const lang = latestBeforeBuild.config.language === "en" ? "en" : "zh";
      const fallbackTitle = lang === "en" ? "New Conversation" : "新会话";
      const sourceDisplayTitle = normalizeConversationDisplayTitle(
        latestSource.title || effectiveSourceSession.title || "",
        48,
        fallbackTitle,
      );

      const forkResult = buildForkedSessionSnapshot({
        scopeKey,
        sourceSession: {
          ...effectiveSourceSession,
          ...latestSource,
          messages: effectiveSourceSession.messages,
        },
        sourceTitle: sourceDisplayTitle,
        sourceRuntime: effectiveSourceRuntime,
        existingSessions: latestBeforeBuild.sessionsByWorkspace[scopeKey] || [],
        language: lang,
        sessionRecordingEnabled: latestBeforeBuild.config.sessionRecordingEnabled,
        targetTurnId: options?.targetTurnId,
        sanitizeTaskBlocks: sanitizeTaskBlocksForPersist,
      });
      if (!forkResult.ok) {
        appendDebugLog("info", "session.fork", {
          phase: "skipped",
          scopeKey,
          sourceSessionId,
          targetTurnId: options?.targetTurnId || null,
          reason: forkResult.reason,
        });
        return;
      }

      // Preserve the outgoing session's live runtime WITHOUT aborting or canceling it.
      if (latestBeforeBuild.currentSessionId) {
        latestBeforeBuild.saveCurrentRuntimeToSession();
        persistCurrentSessionInBackground();
      }

      const { session: forkedSession, sessionKey: forkedSessionKey, keptTurnCount } = forkResult;
      const isGlobalChat = scopeKey === GLOBAL_CHAT_KEY;
      if (!isGlobalChat) addWorkspaceEntry(scopeKey);
      markAllSessionsInactive(scopeKey);
      openSessionScope(scopeKey);
      addSession(scopeKey, forkedSession as any);
      setCurrentSessionId(forkedSession.id);
      autosaveSuspendedForSessionRef.current = forkedSessionKey;
      sessionRecoveryAttemptRef.current = "";
      lastSessionRuntimeSignatureRef.current = "";

      const restoredPatch = buildRestoredSessionRuntimePatch({
        snapshot: forkedSession.runtimeSnapshot,
        fallbackState: {
          ...useAppStore.getState(),
          lockedComposerIntent: null,
        },
        workspacePath: scopeKey,
        expectedSessionKey: forkedSessionKey,
        expectedSessionEpoch: forkedSession.planLifecycleEpoch,
        taskFlow: forkedSession.messages,
        conversationTurns: forkedSession.runtimeSnapshot.conversationTurns,
        currentTurnId: forkedSession.runtimeSnapshot.currentTurnId ?? null,
        resetPanels: true,
      });
      useAppStore.setState(restoredPatch);
      useAppStore.getState().setWorkflowMode(isGlobalChat ? "chat" : "edit");
      useAppStore.getState().saveCurrentRuntimeToSession();

      const hydratedState = useAppStore.getState();
      const hydratedRuntimeRef = hydratedState.runtimeBySessionKey?.[forkedSessionKey];
      const hydratedMessages = sanitizeTaskBlocksForPersist(hydratedState.taskFlow || []);
      const hydratedRuntimeSnapshot = {
        ...buildSessionRuntimeSnapshotFromStoreState(hydratedState),
        runtimeEventSchemaVersion: MAIN_THREAD_EVENT_SCHEMA_VERSION,
        runtimeEvents: hydratedState.runtimeEvents,
        harnessRunMarker: hydratedState.harnessRunMarker,
        activeActionRequest: hydratedState.activeActionRequest,
        taskFlow: hydratedMessages,
        agentMessages: sanitizeAgentMessagesForPersist(hydratedState.agentMessages),
        contextMemoryState: hydratedState.contextMemoryState,
        conversationTurns: hydratedState.conversationTurns,
        currentTurnId: hydratedState.currentTurnId,
        selectedMainModeKey: resolveSessionModeAffinity(
          { sessionModeAffinity: hydratedState.selectedMainModeKey },
          "main_mode",
        ),
        sessionModeAffinity: resolveSessionModeAffinity(
          forkedSession as SessionModeAffinityLike,
          hydratedState.selectedMainModeKey,
        ),
        planArtifacts: hydratedState.planArtifacts,
        planTasks: hydratedState.planTasks,
        planExecutionEvidenceLedger: hydratedState.planExecutionEvidenceLedger,
        planExecutionEvidenceCount: hydratedState.planExecutionEvidenceCount,
        planStage: hydratedState.planStage,
        isPlanApproved: hydratedState.isPlanApproved,
        showPlanPanel: hydratedState.showPlanPanel,
        showDiff: hydratedState.showDiff,
        showTerminal: hydratedState.showTerminal,
        showFilePanel: hydratedState.showFilePanel,
        rightPanelTab: normalizeStoredRightPanelTab(hydratedState.rightPanelTab),
        selectedDiffTaskId: hydratedState.selectedDiffTaskId,
        transcriptPartial: false,
        transcriptLoadedTurns: keptTurnCount,
        transcriptTotalTurns: keptTurnCount,
      };
      cacheSessionTranscript(forkedSessionKey, {
        scopeKey,
        sessionId: forkedSession.id,
        planLifecycleEpoch: forkedSession.planLifecycleEpoch,
        taskFlow: hydratedMessages,
        conversationTurns: hydratedState.conversationTurns,
        runtimeSnapshot: hydratedRuntimeSnapshot,
        runtimeRef: hydratedRuntimeRef,
        hasMore: false,
        nextBeforeTurnIndex: null,
        totalTurns: keptTurnCount,
      });
      lastSessionRuntimeSignatureRef.current = `${scopeKey}:${forkedSession.id}:${stableRuntimeSignature({
        messages: hydratedMessages,
        runtimeSnapshot: hydratedRuntimeSnapshot,
        transcriptPartial: false,
        transcriptLoadedTurns: keptTurnCount,
        transcriptTotalTurns: keptTurnCount,
      })}`;
      autosaveSuspendedForSessionRef.current = "";
      useAppStore.getState().markWorkspaceClearSubmissionReplayReady(scopeKey, forkedSession.id);

      if (hydratedState.config.sessionRecordingEnabled && !forkedSession.recordingDisabled) {
        void saveProjectSession(scopeKey, forkedSession)
          .then((saved) => {
            useAppStore.getState().updateSession(scopeKey, forkedSession.id, {
              ...(saved?.storageRevision != null ? { storageRevision: saved.storageRevision } : {}),
              storageStatus: "ok",
              recordingDisabled: false,
              ...(saved?.projectId ? { projectId: saved.projectId } : {}),
              ...(saved?.workspaceRoot ? { workspaceRoot: saved.workspaceRoot } : {}),
            });
          })
          .catch((error) => {
            appendDebugLog("warn", "session.storage", {
              phase: "fork_save_failed",
              scopeKey,
              sessionId: forkedSession.id,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }
    } finally {
      forkInFlightRef.current = false;
      setIsForkingSession(false);
    }
  }, [
    addSession,
    addWorkspaceEntry,
    cacheSessionTranscript,
    getCachedSessionTranscript,
    markAllSessionsInactive,
    openSessionScope,
    persistCurrentSessionInBackground,
    setCurrentSessionId,
  ]);

  const sendFeishuText = useCallback(async (
    target: string | Pick<FeishuInboundMessage, "chatId" | "userId" | "messageId">,
    text: string,
  ) => {
    const payload = typeof target === "string"
      ? { chatId: target }
      : {
          chatId: target.chatId,
          userId: target.userId,
          openId: target.userId,
          messageId: target.messageId,
        };
    const chatId = payload.chatId;
    if (!chatId || !text.trim()) return;
    try {
      await invoke("send_feishu_message", { ...payload, text });
    } catch (error) {
      appendDebugLog("warn", "feishu.remote", {
        phase: "send_failed",
        chatId,
        hasUserId: typeof target !== "string" && !!target.userId,
        hasMessageId: typeof target !== "string" && !!target.messageId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, []);

  const patchFeishuApprovalCard = useCallback((
    messageId: string | undefined,
    approval: FeishuPendingApproval,
    status: "approved" | "rejected" | "expired",
    resolvedBy?: string,
  ) => {
    const cardMessageId = String(messageId || approval.cardMessageId || "").trim();
    if (!cardMessageId) return;
    const language = useAppStore.getState().config.language === "en" ? "en" : "zh";
    const card = buildFeishuApprovalStatusCard(language, approval, status, resolvedBy);
    void invoke("patch_feishu_card", {
      messageId: cardMessageId,
      card,
    }).catch((error) => {
      appendDebugLog("warn", "feishu.remote", {
        phase: "patch_approval_card_failed",
        approvalId: approval.approvalId,
        messageId: cardMessageId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }, []);

  const updateFeishuPairingConfig = useCallback((message: FeishuInboundMessage) => {
    const pairedUser = createFeishuPairedUserFromMessage(message);
    setConfig((prev: any) => {
      const imAdapters = normalizeImAdaptersConfig(prev.imAdapters);
      return {
        ...prev,
        imAdapters: {
          ...imAdapters,
          feishu: {
            ...imAdapters.feishu,
            pairedUsers: upsertFeishuPairedUser(imAdapters.feishu.pairedUsers, pairedUser),
          },
        },
      };
    });
    useAppStore.getState().removeFeishuPairingRequest(message.userId);
    return pairedUser;
  }, [setConfig]);

  const ensureFeishuRemoteSession = useCallback((message: FeishuInboundMessage) => {
    const state = useAppStore.getState();
    const workspace = state.currentWorkspace;
    if (!workspace) return null;

    const scopeKey = resolveSessionWorkspaceKey(workspace);
    const title = createFeishuRemoteSessionTitle(message);
    const sessions = state.sessionsByWorkspace[scopeKey] || [];
    let target = sessions.find((session: any) => session.title === title) || null;

    if (state.currentSessionId) {
      state.updateSession(resolveSessionWorkspaceKey(state.currentWorkspace), state.currentSessionId, {
        messages: sanitizeTaskBlocksForPersist(state.taskFlow),
        active: false,
      });
    }

    for (const session of sessions) {
      if (session.active) state.updateSession(scopeKey, session.id, { active: false });
    }

    if (!target) {
      const createdAt = Date.now();
      const createdAtIso = new Date(createdAt).toISOString();
      const planLifecycleEpoch = createPlanLifecycleSessionEpoch(createdAt);
      target = {
        id: createdAt,
        planLifecycleEpoch,
        title,
        date: createdAtIso,
        updatedAt: createdAtIso,
        updatedAtMs: createdAt,
        active: true,
        storageStatus: "temporary",
        recordingDisabled: !state.config.sessionRecordingEnabled,
        messages: [] as TaskBlock[],
        runtimeSnapshot: buildSessionRuntimeSnapshotFromStoreState({
          ...state,
          runtimeEvents: [],
          harnessRunMarker: null,
          activeActionRequest: null,
          taskFlow: [],
          agentMessages: [],
          contextMemoryState: null,
          contextMemoryStateByRuntimeKey: {},
          providerCompatibilityByRuntimeKey: {},
          conversationTurns: [],
          currentTurnId: null,
          selectedMainModeKey: "main_mode",
          sessionModeAffinity: "main_mode",
          planArtifacts: [],
          planTasks: [],
          planExecutionEvidenceLedger: [],
          planExecutionEvidenceCount: 0,
          planAutoResumeCount: 0,
          planExecutionProgressSnapshot: null,
          planLifecycle: createPlanLifecycleState({
            sessionKey: resolveSessionRuntimeKey(scopeKey, createdAt)!,
            sessionEpoch: planLifecycleEpoch,
            updatedAt: createdAt,
          }),
          planStage: "idle",
          isPlanApproved: false,
          planApprovalChoice: null,
          pendingPlanApprovalHandoff: null,
          planApprovalExecutionStartedForTurnId: null,
          clearedPlanTurnId: null,
          input: "",
          contextMentions: [],
          attachedFiles: [],
          pendingRunDecision: null,
          pendingRunDecisionResolver: null,
          currentTurnExecutionConsent: { turnId: null, granted: false },
          approvedLocalFileReadPaths: [],
          approvedShellPermissionRules: [],
          queuedUserMessage: null,
          activeGuidance: null,
          isGenerating: false,
          agentStatus: "idle",
          abortController: null,
          pendingReviewResolve: null,
          pendingReviewTaskId: null,
          pendingToolCall: null
        }),
      };
      state.addSession(scopeKey, target);
    } else {
      state.updateSession(scopeKey, target.id, { active: true });
    }

    state.setCurrentSessionId(target.id);
    void restoreSessionState(target, target.id, scopeKey);
    return target.id;
  }, []);

  const runFeishuRemoteMessage = useCallback(async function runFeishuRemoteMessage(
    message: FeishuInboundMessage,
    fromQueue = false,
  ) {
    const state = useAppStore.getState();
    const feishuConfig = normalizeImAdaptersConfig(state.config.imAdapters).feishu;
    const pairedUser = findFeishuPairedUser(feishuConfig, message.userId);
    if (!pairedUser) {
      state.upsertFeishuPairingRequest(createFeishuPairingRequest(message));
      const pairText = state.config.language === "en"
        ? `This Feishu user is not paired yet. Open MAIN Settings > IM Adapters, or reply /pair ${feishuConfig.pairingCode} in this private chat.`
        : `当前飞书用户尚未配对。请在 MAIN 的「系统设置 > 即时通讯适配器」中通过配对请求，或在飞书私聊里回复 /pair ${feishuConfig.pairingCode}。`;
      void sendFeishuText(message, pairText);
      return false;
    }

    if (!state.currentWorkspace) {
      void sendFeishuText(
        message,
        state.config.language === "en"
          ? "MAIN has no workspace open. Please open a project folder in the desktop app first."
          : "MAIN 当前没有打开工作区。请先在桌面端打开项目文件夹。",
      );
      return false;
    }

    const workspaceKey = resolveSessionWorkspaceKey(state.currentWorkspace);
    const linkedSessionId = state.feishuLinkedSessionId;
    const workspaceSessions = state.sessionsByWorkspace[workspaceKey] || [];
    const isLinkedSessionValid = !!linkedSessionId &&
      workspaceSessions.some((session: any) => session.id === linkedSessionId);
    const workspaceClearDeferral = deferSubmissionForWorkspaceClear({
      currentWorkspaceKey: workspaceKey,
      submissionOriginSessionKey: isLinkedSessionValid
        ? resolveSessionRuntimeKey(workspaceKey, linkedSessionId)
        : null,
      submission: {
        id: `workspace-clear-feishu-${message.messageId || Date.now()}`,
        targetSessionKey: isLinkedSessionValid
          ? resolveSessionRuntimeKey(workspaceKey, linkedSessionId)
          : null,
        createdAt: Date.now(),
        replay: () => runFeishuRemoteMessage(message, true),
        onDiscard: (reason) => {
          appendDebugLog("warn", "feishu.workspace_clear_submission_discarded", {
            workspaceKey,
            messageId: message.messageId || null,
            reason,
          });
          if (reason === "replay_failed") {
            void useAppStore.getState().acceptWorkspaceInstruction({
              text: message.text,
              source: "im_adapter",
              clientSubmissionId: `feishu-${message.messageId || `${message.chatId}-${message.timestamp || Date.now()}`}`,
              remoteFeishu: {
                adapter: "feishu",
                chatId: message.chatId,
                userId: message.userId,
                userName: message.userName,
                messageId: message.messageId,
              },
              forceVisibleErrorConclusion: "workspace_clear_replay_exhausted",
            }).then((acceptance) => {
              void sendFeishuText(
                message,
                acceptance.accepted
                  ? useAppStore.getState().config.language === "en"
                    ? `MAIN preserved this task as Turn ${acceptance.receipt.turnId} and closed it with a visible error after replay retries were exhausted.`
                    : `MAIN 已将该任务保留为回合 ${acceptance.receipt.turnId}，并在重放重试耗尽后以可见错误结论收口。`
                  : useAppStore.getState().config.language === "en"
                    ? "MAIN could not preserve this task because its workspace owner changed. Please send it again."
                    : "工作区所有者已变化，MAIN 无法保留该任务；请重新发送。",
              );
            });
            return;
          }
          void sendFeishuText(
            message,
            state.config.language === "en"
              ? `The retained remote task was not run (${reason}). Please send it again.`
              : `保留的远程任务未执行（${reason}），请重新发送。`,
          );
        },
      },
    });
    if (workspaceClearDeferral.deferred) {
      appendDebugLog("info", "feishu.workspace_clear_submission_deferred", {
        workspaceKey,
        disposition: workspaceClearDeferral.disposition,
        queuePosition: workspaceClearDeferral.queuePosition,
        queuePolicy: "strict_fifo",
      });
      if (!fromQueue) {
        void sendFeishuText(
          message,
          state.config.language === "en"
            ? `Workspace history is being cleared. This remote task is held in the current app process at FIFO position ${workspaceClearDeferral.queuePosition}. Keep MAIN open until it runs; if MAIN exits, send it again.`
            : `工作区历史正在清理；这条远程任务当前仅由应用进程保留在 FIFO 第 ${workspaceClearDeferral.queuePosition} 位。请保持 MAIN 运行直到任务开始；若 MAIN 退出，请重新发送。`,
        );
      }
      return true;
    }

    const scopeKey = workspaceKey;
    const sessions = workspaceSessions;

    if (isLinkedSessionValid) {
      if (state.currentSessionId !== linkedSessionId) {
        if (state.currentSessionId) {
          state.updateSession(scopeKey, state.currentSessionId, {
            messages: sanitizeTaskBlocksForPersist(state.taskFlow),
            active: false,
          });
        }
        for (const session of sessions) {
          if (session.active) state.updateSession(scopeKey, session.id, { active: false });
        }
        state.updateSession(scopeKey, linkedSessionId!, { active: true });
        state.setCurrentSessionId(linkedSessionId!);
        const target = sessions.find((s: any) => s.id === linkedSessionId);
        if (target) void restoreSessionState(target, linkedSessionId!, scopeKey);
      }
    } else {
      ensureFeishuRemoteSession(message);
    }
    await new Promise<void>((resolve) => scheduleRuntimeTask(resolve));
    const latest = useAppStore.getState();
    const intentOverride = resolveFeishuRemoteIntentOverride(message.text);
    const acceptance = await latest.acceptWorkspaceInstruction({
      text: message.text,
      source: "im_adapter",
      clientSubmissionId: `feishu-${message.messageId || `${message.chatId}-${message.timestamp || Date.now()}`}`,
      dispatchHints: {
        ...intentOverride,
        ...(intentOverride.resolvedIntent === "analyze"
          ? {
              turnTitle: latest.config.language === "en" ? "Feishu remote analysis" : "飞书远程分析",
              intentSummary: latest.config.language === "en"
                ? "Feishu remote private-chat message defaults to read-only analysis in the current workspace."
                : "飞书私聊远程消息默认按当前工作区的只读分析处理。",
            }
          : {}),
      },
      remoteFeishu: {
        adapter: "feishu",
        chatId: message.chatId,
        userId: message.userId,
        userName: message.userName,
        messageId: message.messageId,
      },
    });
    if (acceptance.accepted) {
      void sendFeishuText(
        message,
        latest.config.language === "en"
          ? `MAIN accepted this as Turn ${acceptance.receipt.turnId} (queue position ${acceptance.queuePosition}).`
          : `MAIN 已将该指令接纳为回合 ${acceptance.receipt.turnId}（队列位置 ${acceptance.queuePosition}）。`,
      );
      return true;
    }
    appendDebugLog("warn", "feishu.workspace_instruction_acceptance_failed", {
      workspaceKey,
      messageId: message.messageId || null,
      reason: acceptance.reason,
      retainedForReplay: fromQueue,
    });
    if (!fromQueue) {
      void sendFeishuText(
        message,
        latest.config.language === "en"
          ? `MAIN could not accept this task (${acceptance.reason}). Please retry.`
          : `MAIN 无法接纳该任务（${acceptance.reason}），请重试。`,
      );
    }
    return false;
  }, [ensureFeishuRemoteSession, sendFeishuText]);

  const handleFeishuCardAction = useCallback((event: FeishuCardActionEvent) => {
    const state = useAppStore.getState();
    const feishuConfig = normalizeImAdaptersConfig(state.config.imAdapters).feishu;
    if (!findFeishuPairedUser(feishuConfig, event.userId)) {
      void sendFeishuText(
        event,
        state.config.language === "en"
          ? "This Feishu user is not paired with MAIN, so the approval was ignored."
          : "当前飞书用户尚未与 MAIN 配对，本次审批已忽略。",
      );
      return;
    }

    const result = state.resolvePendingFeishuApprovalAction({
      userId: event.userId,
      chatId: event.chatId,
      approvalId: event.approvalId,
      nonce: event.nonce,
      action: event.action,
    });

    if (!result.ok) {
      if (result.reason === "expired" && result.approval) {
        patchFeishuApprovalCard(event.messageId, result.approval, "expired", event.userName);
      }
      const message = state.config.language === "en"
        ? result.reason === "expired"
          ? "This approval has expired. Please ask MAIN to request approval again."
          : result.reason === "already_resolved"
          ? "This approval has already been handled."
          : "This approval button is no longer valid."
        : result.reason === "expired"
        ? "这条审批已过期。请让 MAIN 重新发起审批。"
        : result.reason === "already_resolved"
        ? "这条审批已经处理过。"
        : "这个审批按钮已经失效。";
      void sendFeishuText(event, message);
      return;
    }

    useAppStore.getState().setFeishuApprovalCardMessageId(event.approvalId, event.messageId);
    if (event.action === "approve") {
      state.allowToolAction(result.approval.taskId);
      patchFeishuApprovalCard(event.messageId, result.approval, "approved", event.userName);
    } else if (event.action === "approve_session") {
      state.approvePendingReviewForSession();
      patchFeishuApprovalCard(event.messageId, result.approval, "approved", event.userName);
    } else {
      state.rejectToolAction(result.approval.taskId);
      patchFeishuApprovalCard(event.messageId, result.approval, "rejected", event.userName);
    }
  }, [patchFeishuApprovalCard, sendFeishuText]);

  const handleFeishuInboundMessage = useCallback((message: FeishuInboundMessage) => {
    const state = useAppStore.getState();
    const command = parseFeishuTextCommand(message.text);
    const feishuConfig = normalizeImAdaptersConfig(state.config.imAdapters).feishu;

    if (command.kind === "pair") {
      if (command.code === feishuConfig.pairingCode) {
        updateFeishuPairingConfig(message);
        void sendFeishuText(
          message,
          state.config.language === "en"
            ? "Pairing complete. You can now send MAIN tasks from this private chat."
            : "配对完成。现在可以在这个飞书私聊里向 MAIN 发送任务了。",
        );
      } else {
        void sendFeishuText(
          message,
          state.config.language === "en" ? "Pairing code is incorrect." : "配对码不正确。",
        );
      }
      return;
    }

    if (command.kind === "approve" || command.kind === "approve_session" || command.kind === "reject") {
      const approval = state.resolvePendingFeishuApproval(
        message.userId,
        command.code,
        command.kind === "reject" ? "reject" : "approve"
      );
      if (!approval) {
        void sendFeishuText(
          message,
          state.config.language === "en" ? "No matching pending approval was found." : "没有找到匹配的待审批操作。",
        );
        return;
      }
      if (command.kind === "approve") {
        state.allowToolAction(approval.taskId);
        patchFeishuApprovalCard(approval.cardMessageId, approval, "approved", message.userName);
        void sendFeishuText(message, state.config.language === "en" ? "Approved." : "已允许执行。");
      } else if (command.kind === "approve_session") {
        state.approvePendingReviewForSession();
        patchFeishuApprovalCard(approval.cardMessageId, approval, "approved", message.userName);
        void sendFeishuText(message, state.config.language === "en" ? "Always approved." : "已全部批准（允许本会话）。");
      } else {
        state.rejectToolAction(approval.taskId);
        patchFeishuApprovalCard(approval.cardMessageId, approval, "rejected", message.userName);
        void sendFeishuText(message, state.config.language === "en" ? "Rejected." : "已拒绝执行。");
      }
      return;
    }

    if (command.kind === "help") {
      const isEn = state.config.language === "en";
      const helpText = isEn
        ? [
            "📋 **MAIN Feishu Remote Control Commands**",
            "",
            "• `/status` - View current work and adapter status",
            "• `/stop` - Stop current task and clear the remote queue",
            "• `/help` - Show this help message",
            "• `/new` (or `/reset`) - Create a fresh dedicated session and archive history",
            "• `/follow` - Link Feishu remote to the currently active desktop session",
            "• `/approve <code>` - Allow the pending execution once",
            "• `/always_allow <code>` (or `/approve_session <code>`) - Always allow/approve all for this session",
            "• `/reject <code>` - Reject the pending execution",
            "",
            "💡 *Tip: You can send any descriptive task to start remote execution/analysis directly in the current workspace.*",
          ].join("\n")
        : [
            "📋 **MAIN 飞书远程控制命令指南**",
            "",
            "• `/status` - 查看当前 MAIN 的工作状态与适配器连接",
            "• `/stop` - 停止当前生成并清空远程待执行队列",
            "• `/help` - 获取此命令帮助指南",
            "• `/new` (或 `/reset`) - 开辟并激活全新飞书会话，并将旧会话归档",
            "• `/follow` - 关联并锁定当前桌面端的活跃会话，开启离座双向追踪",
            "• `/approve <code>` - 允许本次挂起的工具/脚本执行",
            "• `/always_allow <code>` (或 `/approve_session <code>`) - 全部批准/允许本会话内的所有工具执行",
            "• `/reject <code>` - 拒绝本次挂起的工具执行",
            "",
            "💡 *提示：您可以直接发送任何自然语言任务，机器人将在当前工作区为您启动远程分析或执行。*"
          ].join("\n");
      const title = isEn ? "MAIN Command Guide" : "MAIN 飞书命令指南";
      const card = buildFeishuMarkdownCard(title, helpText, "blue");
      void invoke("send_feishu_card", {
        chatId: message.chatId,
        userId: message.userId,
        openId: message.userId,
        messageId: message.messageId,
        card,
      }).catch(() => {});
      return;
    }

    if (command.kind === "new") {
      const workspace = state.currentWorkspace;
      if (!workspace) {
        void sendFeishuText(
          message,
          state.config.language === "en" ? "No workspace open." : "未打开工作区。",
        );
        return;
      }
      const scopeKey = resolveSessionWorkspaceKey(workspace);
      const title = createFeishuRemoteSessionTitle(message);
      const sessions = state.sessionsByWorkspace[scopeKey] || [];
      const target = sessions.find((session: any) => session.title === title) || null;

      if (target) {
        const timeStr = new Date().toLocaleTimeString(state.config.language === "en" ? "en-US" : "zh-CN", {
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        });
        const dateStr = new Date().toLocaleDateString(state.config.language === "en" ? "en-US" : "zh-CN", {
          month: "2-digit",
          day: "2-digit",
        });
        const archiveSuffix = state.config.language === "en"
          ? ` (Archived ${dateStr} ${timeStr})`
          : ` (归档 ${dateStr} ${timeStr})`;
        state.updateSession(scopeKey, target.id, {
          title: `${title}${archiveSuffix}`,
          active: false,
        });
      }

      state.setFeishuLinkedSession(null, null);

      const responseText = state.config.language === "en"
        ? "Successfully created a fresh remote conversation. Previous history archived."
        : "已成功为您开辟并激活全新飞书会话，接下来的指令将使用干净的上下文运行！";
      void sendFeishuText(message, responseText);
      return;
    }

    if (command.kind === "follow") {
      const currentSessionId = state.currentSessionId;
      if (!currentSessionId || !state.currentWorkspace) {
        void sendFeishuText(
          message,
          state.config.language === "en"
            ? "MAIN has no active session open in the current workspace."
            : "MAIN 当前在工作区中没有打开任何活动会话，无法进行关注。",
        );
        return;
      }

      const scopeKey = resolveSessionWorkspaceKey(state.currentWorkspace);
      const sessions = state.sessionsByWorkspace[scopeKey] || [];
      const currentSession = sessions.find((s: any) => s.id === currentSessionId);
      const sessionTitle = currentSession?.title || "Unknown Session";

      state.setFeishuLinkedSession(currentSessionId, {
        adapter: "feishu",
        chatId: message.chatId,
        userId: message.userId,
        userName: message.userName,
        messageId: message.messageId,
      });

      const successText = state.config.language === "en"
        ? `Successfully linked to desktop active session: 【${sessionTitle}】.\nCommands sent from Feishu will now execute in this session, and any execution updates will be streamed to you in real-time!`
        : `已成功关联当前桌面端活动会话：【${sessionTitle}】。\n您接下来在飞书发送的消息将被直接发送到该会话中执行，且该会话的后续执行状态将实时同步至飞书！`;
      void sendFeishuText(message, successText);
      return;
    }

    if (command.kind === "status") {
      const status = state.feishuAdapterStatus;
      const workspaceLabel = state.currentWorkspace || (state.config.language === "en" ? "No workspace" : "未打开工作区");
      const text = state.config.language === "en"
        ? `Feishu adapter: ${status.status}\nMAIN: ${state.agentStatus}\nWorkspace: ${workspaceLabel}\nQueue: ${state.workspaceTurnQueue?.entries.length || 0}`
        : `飞书适配器：${status.status}\nMAIN 状态：${state.agentStatus}\n工作区：${workspaceLabel}\n队列：${state.workspaceTurnQueue?.entries.length || 0}`;
      void sendFeishuText(message, text);
      return;
    }

    if (command.kind === "stop") {
      state.stopGeneration({ returnQueuedMessages: false });
      void sendFeishuText(message, state.config.language === "en" ? "Stopped the current generation. Admitted Turns remain in the durable queue." : "已停止当前生成；已接纳的回合仍保留在持久化队列中。");
      return;
    }

    if (!findFeishuPairedUser(feishuConfig, message.userId)) {
      state.upsertFeishuPairingRequest(createFeishuPairingRequest(message));
      void sendFeishuText(
        message,
        state.config.language === "en"
          ? `This Feishu user is not paired yet. Reply /pair ${feishuConfig.pairingCode} to pair.`
          : `当前飞书用户尚未配对。请回复 /pair ${feishuConfig.pairingCode} 完成配对。`,
      );
      return;
    }

    runFeishuRemoteMessage({ ...message, text: command.text });
  }, [patchFeishuApprovalCard, runFeishuRemoteMessage, sendFeishuText, updateFeishuPairingConfig]);

  useEffect(() => {
    if (!sessionMigrationReady) return;
    const feishuConfig = normalizeImAdaptersConfig(config.imAdapters).feishu;
    if (!feishuConfig.enabled) {
      void invoke("stop_feishu_adapter").catch(() => {});
      useAppStore.getState().setFeishuAdapterStatus({
        status: "stopped",
        running: false,
        message: config.language === "en" ? "Feishu adapter is disabled." : "飞书适配器未启用。",
      });
      return;
    }
    if (!feishuConfig.appId.trim() || !feishuConfig.appSecret.trim()) {
      useAppStore.getState().setFeishuAdapterStatus({
        status: "idle",
        running: false,
        message: config.language === "en" ? "Waiting for Feishu App ID and App Secret." : "等待填写飞书 App ID 和 App Secret。",
      });
      return;
    }
    if (feishuStartingRef.current) return;
    feishuStartingRef.current = true;
    void invoke("start_feishu_adapter", {
      config: {
        appId: feishuConfig.appId,
        appSecret: feishuConfig.appSecret,
        domain: feishuConfig.domain,
      },
    })
      .then((status: any) => {
        useAppStore.getState().setFeishuAdapterStatus(status);
      })
      .catch((error) => {
        useAppStore.getState().setFeishuAdapterStatus({
          status: "error",
          running: false,
          message: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        feishuStartingRef.current = false;
      });
  }, [
    config.imAdapters?.feishu?.appId,
    config.imAdapters?.feishu?.appSecret,
    config.imAdapters?.feishu?.domain,
    config.imAdapters?.feishu?.enabled,
    config.language,
    sessionMigrationReady,
  ]);

  useEffect(() => {
    if (!sessionMigrationReady) return;
    return mountRemoteControlController({
      refreshSessions: refreshSessionsForScope,
      isRestoring: key => autosaveSuspendedForSessionRef.current === key,
    });
  }, [sessionMigrationReady, refreshSessionsForScope]);

  useEffect(() => {
    if (!sessionMigrationReady) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void listen<FeishuAdapterEvent>("feishu-adapter-event", (event) => {
      const payload = event.payload;
      if (payload.type === "status" || payload.type === "error") {
        useAppStore.getState().setFeishuAdapterStatus({
          status: payload.status || (payload.type === "error" ? "error" : "idle"),
          running: payload.running === true,
          message: payload.message || "",
          pid: payload.pid ?? null,
          updatedAt: payload.timestamp || Date.now(),
        });
        return;
      }
      if (payload.type === "message_sent") {
        if (payload.approvalId && payload.messageId) {
          useAppStore.getState().setFeishuApprovalCardMessageId(payload.approvalId, payload.messageId);
        }
        return;
      }
      if (payload.type === "card_action") {
        handleFeishuCardAction(payload);
        return;
      }
      if (payload.type === "message") {
        handleFeishuInboundMessage(payload);
      }
    }).then((dispose) => {
      if (disposed) dispose();
      else unlisten = dispose;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [handleFeishuCardAction, handleFeishuInboundMessage, sessionMigrationReady]);

  const startPanelResize = useCallback((event: React.MouseEvent, panel: "sidebar" | "files" | "right") => {
    if (event.button !== 0) return;
    const element = layoutRef.current?.querySelector<HTMLElement>(`[data-workbench-panel="${panel}"]`);
    if (!element) return;
    event.preventDefault();
    cancelPanelResizeRef.current?.();

    const state = useAppStore.getState();
    const commit = panel === "sidebar" ? state.setSidebarWidth
      : panel === "right" ? state.setRightPanelWidth
      : isViewingFile ? state.setFileViewerPanelWidth : state.setWorkspaceTreePanelWidth;
    // CSS may have constrained a saved width or chosen a wider initial code preview.
    const startWidth = Math.round(element.getBoundingClientRect().width);
    const docked = !canvasMode && window.innerWidth >= DOCKED_PANELS_MIN_WIDTH;
    const panelSpace = availableSidePanelWidth(window.innerWidth, docked && isFilePanelVisible, docked && isRightPanelVisible);
    const minimum = panel === "sidebar" ? MIN_SIDEBAR_WIDTH
      : panel === "right" ? MIN_RIGHT_PANEL_WIDTH
      : canvasMode && !isViewingFile ? 230 : MIN_FILE_PANEL_WIDTH;
    const maximum = panel === "sidebar" ? Math.min(450, panelSpace - (docked && isRightPanelVisible ? state.rightPanelWidth : 0))
      : panel === "right" ? panelSpace - state.sidebarWidth
      : isViewingFile ? Infinity : 520;
    const startX = event.clientX;
    let pointerX = startX;
    let width = startWidth;
    let frame: number | null = null;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const preview = () => {
      frame = null;
      const delta = (pointerX - startX) * (panel === "sidebar" ? 1 : -1);
      const nextWidth = Math.max(minimum, Math.min(maximum, Math.round(startWidth + delta)));
      if (nextWidth === width) return;
      width = nextWidth;
      element.style.setProperty("--panel-drag-width", `${width}px`);
    };
    const move = (moveEvent: MouseEvent) => {
      pointerX = moveEvent.clientX;
      if (frame === null) frame = window.requestAnimationFrame(preview);
    };
    const cleanup = () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", finish);
      window.removeEventListener("blur", finish);
      element.style.removeProperty("--panel-drag-width");
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      cancelPanelResizeRef.current = null;
    };
    const finish = () => {
      if (frame !== null) {
        window.cancelAnimationFrame(frame);
        preview();
      }
      const renderedWidth = Math.round(element.getBoundingClientRect().width);
      cleanup();
      if (element.isConnected && renderedWidth !== startWidth) commit(renderedWidth);
    };
    cancelPanelResizeRef.current = cleanup;
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", finish);
    window.addEventListener("blur", finish);
  }, [canvasMode, isFilePanelVisible, isRightPanelVisible, isViewingFile]);
  useEffect(() => () => cancelPanelResizeRef.current?.(), [activeSessionKey, canvasMode, isFilePanelVisible, isViewingFile, isRightPanelVisible]);

  const sidebarWidthRef = useRef(activeSidebarWidth);
  const languageRef = useRef(config.language);
  const handleOpenWorkspacePathRef = useRef(handleOpenWorkspacePath);

  useEffect(() => {
    sidebarWidthRef.current = activeSidebarWidth;
  }, [activeSidebarWidth]);

  useEffect(() => {
    languageRef.current = config.language;
  }, [config.language]);

  useEffect(() => {
    handleOpenWorkspacePathRef.current = handleOpenWorkspacePath;
  }, [handleOpenWorkspacePath]);

  useEffect(() => {
    let cancelled = false;
    const storedLastCheckedAt = Number(window.localStorage.getItem(MAIN_UPDATE_LAST_CHECK_KEY) || "0");
    if (Number.isFinite(storedLastCheckedAt) && storedLastCheckedAt > 0) {
      setLastMainUpdateCheckedAt(storedLastCheckedAt);
    }

    void useAppStore.getState().refreshWebSearchServiceStatus();
    void getVersion()
      .then((version) => {
        if (!cancelled) setAppVersion(version);
      })
      .catch((error) => {
        appendDebugLog("warn", "main.update", {
          phase: "version_read_failed",
          error: getErrorMessage(error),
        });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const runMainUpdateCheck = useCallback(async (
    source: "startup" | "manual",
    options: { force?: boolean } = {},
  ) => {
    const now = Date.now();
    const lastCheckedAt = Number(window.localStorage.getItem(MAIN_UPDATE_LAST_CHECK_KEY) || "0");
    const elapsedMs = Number.isFinite(lastCheckedAt) ? now - lastCheckedAt : Number.POSITIVE_INFINITY;

    if (!options.force && Number.isFinite(lastCheckedAt) && elapsedMs < MAIN_UPDATE_CHECK_INTERVAL_MS) {
      if (lastCheckedAt > 0) setLastMainUpdateCheckedAt(lastCheckedAt);
      appendDebugLog("info", "main.update", {
        phase: "check_skipped_throttled",
        source,
        lastCheckedAt,
        elapsedMs,
        nextAllowedAt: lastCheckedAt + MAIN_UPDATE_CHECK_INTERVAL_MS,
      });
      return null;
    }

    window.localStorage.setItem(MAIN_UPDATE_LAST_CHECK_KEY, String(now));
    setLastMainUpdateCheckedAt(now);
    setMainUpdateStatus("checking");
    setMainUpdateError("");
    setMainUpdateProgress(null);
    setAvailableMainUpdate(null);
    appendDebugLog("info", "main.update", {
      phase: "check_start",
      source,
      force: !!options.force,
      currentVersion: appVersion || undefined,
    });

    try {
      const update = await checkForMainUpdate({ ignoreUnavailable: !options.force });
      setAvailableMainUpdate(update);
      setMainUpdateStatus(update ? "available" : "upToDate");

      appendDebugLog("info", "main.update", update
        ? {
            phase: "check_available",
            source,
            currentVersion: update.currentVersion,
            version: update.version,
            date: update.date,
          }
        : {
            phase: "check_up_to_date",
            source,
            currentVersion: appVersion || undefined,
          });

      return update;
    } catch (error) {
      const message = getErrorMessage(error) || "Update check failed.";
      setMainUpdateStatus("error");
      setMainUpdateError(message);
      setMainUpdateProgress(null);
      appendDebugLog("warn", "main.update", {
        phase: "check_failed",
        source,
        error: message,
      });
      return null;
    }
  }, [appVersion]);

  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        if (cancelled) return;
        await runMainUpdateCheck("startup", { force: false });
      })();
    }, MAIN_UPDATE_STARTUP_DELAY_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [runMainUpdateCheck]);

  const handleCheckMainUpdate = useCallback(() => {
    void runMainUpdateCheck("manual", { force: true });
  }, [runMainUpdateCheck]);

  const handleInstallMainUpdate = useCallback(async () => {
    if (!availableMainUpdate || mainUpdateStatus === "downloading" || mainUpdateStatus === "installing") return;

    const language = languageRef.current === "en" ? "en" : "zh";
    const notes = summarizeUpdateNotes(availableMainUpdate.notes);
    const message = language === "en"
      ? [
          `Install MAIN ${availableMainUpdate.version}?`,
          "",
          `Current version: ${availableMainUpdate.currentVersion}`,
          `New version: ${availableMainUpdate.version}`,
          notes ? "" : null,
          notes || null,
        ].filter(Boolean).join("\n")
      : [
          `安装 MAIN ${availableMainUpdate.version}？`,
          "",
          `当前版本：${availableMainUpdate.currentVersion}`,
          `新版本：${availableMainUpdate.version}`,
          notes ? "" : null,
          notes || null,
        ].filter(Boolean).join("\n");

    if (!(await safeConfirmAsync(message, { source: "App", action: "install_main_update" }))) return;

    setMainUpdateStatus("downloading");
    setMainUpdateError("");
    setMainUpdateProgress(null);
    appendDebugLog("info", "main.update", {
      phase: "install_start",
      currentVersion: availableMainUpdate.currentVersion,
      version: availableMainUpdate.version,
    });

    try {
      await installMainUpdate(availableMainUpdate, (progress) => {
        setMainUpdateProgress(progress);
        setMainUpdateStatus(progress.stage);
      });
    } catch (error) {
      const message = getErrorMessage(error) || (language === "en" ? "Update failed." : "更新失败。");
      setMainUpdateStatus("error");
      setMainUpdateError(message);
      setMainUpdateProgress(null);
      appendDebugLog("warn", "main.update", {
        phase: "install_failed",
        currentVersion: availableMainUpdate.currentVersion,
        version: availableMainUpdate.version,
        error: message,
      });
    }
  }, [availableMainUpdate, mainUpdateStatus]);

  useEffect(() => {
    if (canvasMode) return;

    const clampLayout = () => {
      const totalWidth = window.innerWidth;
      if (totalWidth < DOCKED_PANELS_MIN_WIDTH) {
        const nextSidebar = Math.min(sidebarWidth, Math.max(MIN_SIDEBAR_WIDTH, totalWidth - MIN_CENTER_WIDTH));
        if (nextSidebar !== sidebarWidth) setSidebarWidth(nextSidebar);
        return;
      }
      const panelSpace = availableSidePanelWidth(totalWidth, isFilePanelVisible, isRightPanelVisible);
      const nextSidebarMax = Math.max(MIN_SIDEBAR_WIDTH, panelSpace - (isRightPanelVisible ? MIN_RIGHT_PANEL_WIDTH : 0));
      const nextSidebar = Math.min(sidebarWidth, nextSidebarMax);
      if (nextSidebar !== sidebarWidth) {
        setSidebarWidth(nextSidebar);
      }

      const nextRightMax = Math.max(MIN_RIGHT_PANEL_WIDTH, panelSpace - nextSidebar);
      if (isRightPanelVisible && rightPanelWidth > nextRightMax) {
        setRightPanelWidth(nextRightMax);
      }
    };

    clampLayout();
    window.addEventListener("resize", clampLayout);
    return () => window.removeEventListener("resize", clampLayout);
  }, [
    canvasMode,
    isFilePanelVisible,
    isRightPanelVisible,
    rightPanelWidth,
    setRightPanelWidth,
    setSidebarWidth,
    sidebarWidth,
  ]);

  useEffect(() => {
    const preventNativeContextMenu = (event: MouseEvent) => {
      event.preventDefault();
    };
    window.addEventListener("contextmenu", preventNativeContextMenu, true);
    return () => {
      window.removeEventListener("contextmenu", preventNativeContextMenu, true);
    };
  }, []);

  useEffect(() => {
    if (!sessionMigrationReady || !currentSessionId || taskFlow.length > 0) return;
    const target = activeSessionRecord || (useAppStore.getState().sessionsByWorkspace[activeSessionScope] || []).find((s: any) => s.id === currentSessionId);
    if (!target) return;
    const hasTargetDetails =
      hasRecoverableSessionTranscript(target) ||
      hasStoredSessionDetailPointer(target);
    if (hasTargetDetails) {
      const attemptKey = [
        activeSessionScope,
        currentSessionId,
        activeSessionRecoveryKey,
        taskFlow.length,
        conversationTurns.length,
      ].join("|");
      if (sessionRecoveryAttemptRef.current === attemptKey) return;
      sessionRecoveryAttemptRef.current = attemptKey;
      void restoreSessionState(target, currentSessionId, activeSessionScope);
    }
  }, [activeSessionRecoveryKey, activeSessionScope, conversationTurns.length, currentSessionId, sessionMigrationReady, taskFlow.length]);

  useEffect(() => {
    if (!sessionMigrationReady) return;
    let unlisten: (() => void | Promise<void>) | null = null;
    let disposed = false;
    const safelyDispose = (dispose: (() => void | Promise<void>) | null) => {
      if (!dispose) return;
      try {
        const result = dispose();
        if (result && typeof (result as Promise<void>).catch === "function") {
          void (result as Promise<void>).catch(() => {});
        }
      } catch {
        // Listener cleanup can race during hot reload or rapid webview navigation.
      }
    };

    void (async () => {
      try {
        const dispose = await getCurrentWebview().onDragDropEvent((event) => {
          const payload = event.payload;
          if (payload.type === "enter" || payload.type === "over") {
            setIsWorkspaceDropActive(payload.position.x <= sidebarWidthRef.current);
            return;
          }
          if (payload.type === "leave") {
            setIsWorkspaceDropActive(false);
            return;
          }
          if (payload.type !== "drop") return;

          const isSidebarDrop = payload.position.x <= sidebarWidthRef.current;
          setIsWorkspaceDropActive(false);
          if (!isSidebarDrop) return;

          void (async () => {
            const added: Array<{ path: string; rebuildIndex: boolean }> = [];
            let ignoredFiles = 0;
            for (const path of payload.paths || []) {
              try {
                const stablePath = await canonicalizeWorkspacePath(path);
                const wasKnownWorkspace = useAppStore.getState().workspaces.some((entry: any) => entry.path === stablePath);
                addWorkspaceEntry(stablePath);
                added.push({ path: stablePath, rebuildIndex: !wasKnownWorkspace });
              } catch {
                ignoredFiles += 1;
                // Dragging files is intentionally ignored here; only folders become workspaces.
              }
            }
            if (added.length > 0) {
              const [firstWorkspace, ...backgroundWorkspaces] = added;
              await handleOpenWorkspacePathRef.current(firstWorkspace.path, {
                selectFirstSession: true,
                rebuildIndex: firstWorkspace.rebuildIndex,
              });
              backgroundWorkspaces.forEach(({ path, rebuildIndex }) => {
                if (rebuildIndex) void refreshSessionsForScope(path, { rebuildIndex: true });
              });
            } else if (ignoredFiles > 0) {
              window.alert(languageRef.current === "en" ? "Drop folders to add workspaces." : "请拖拽文件夹来加入工作区。");
            }
          })();
        });

        if (disposed) {
          safelyDispose(dispose);
          return;
        }
        unlisten = dispose;
      } catch {
        // Browser/e2e environments without Tauri simply skip native folder drop.
      }
    })();

    return () => {
      disposed = true;
      safelyDispose(unlisten);
    };
  }, [addWorkspaceEntry, refreshSessionsForScope, sessionMigrationReady]);

  if (!sessionMigrationReady) return (
    <div className="flex h-screen items-center justify-center bg-[var(--bg-primary)] p-8 text-[var(--text-primary)]">
      <div role={sessionMigrationError ? "alert" : "status"} className="max-w-lg text-center text-sm leading-6">
        <p>{sessionMigrationError
          ? (config.language === "en" ? "Chat history migration could not finish. Your original data is retained. Retry before continuing." : "聊天记录迁移未能完成，原始数据已保留。请重试后继续。")
          : (config.language === "en" ? "Updating chat history…" : "正在更新聊天记录…")}</p>
        {sessionMigrationError && <button type="button" className="mt-4 rounded border border-[var(--surface-border)] px-4 py-2" onClick={() => setSessionMigrationAttempt(value => value + 1)}>{config.language === "en" ? "Retry" : "重试"}</button>}
      </div>
    </div>
  );
  const activeForkedFrom = activeSessionRecord?.forkedFrom || null;
  const forkSourceExists = !!(
    activeForkedFrom &&
    (sessionsByWorkspace[activeSessionScope] || []).some(
      (session: any) => session.id === activeForkedFrom.sourceSessionId,
    )
  );

  return (
    <div
      ref={layoutRef}
      data-workbench-surface={canvasMode ? "canvas" : "main"}
      data-canvas-focused={focused || undefined}
      className="flex h-screen w-full bg-[#000000] text-[#e4e4e7] font-sans text-sm overflow-hidden md:flex-row flex-col relative"
      style={canvasMode ? {
        "--canvas-chat-ratio": canvasChatRatio,
        "--canvas-sidebar-width": `${activeSidebarWidth}px`,
      } as CSSProperties : undefined}
    >
      <ThemeStyles />
      <Sidebar
        config={{
          ...config,
          onOpenSettings: () => { setSettingsTab('general'); setIsSettingsOpen(true); },
          onOpenSkills: () => setIsSkillsOpen(true),
          onOpenKnowledge: () => setIsKnowledgeOpen(true),
        }}
        t={t}
        currentWorkspace={currentWorkspace}
        selectedWorkspace={sidebarWorkspace}
        workspaces={workspaces}
        sessionsByWorkspace={sessionsByWorkspace}
        globalSessions={globalSessions}
        currentSessionId={currentSessionId}
        activeSessionByWorkspace={activeSessionByWorkspace}
        sidebarWidth={activeSidebarWidth}
        canvasMode={canvasMode}
        canvasLibrary={canvasMode && <CanvasLibraryButton
          key={activeSessionScope} library={canvas.library} language={canvasLanguage}
          workspaceName={canvasScopeName} global={!currentWorkspace}
          open={canvasLibraryOpen} onOpenChange={setCanvasLibraryOpen}
          onSelect={() => setCanvasTarget(null)}
        />}
        onSelectWorkbenchSurface={selectWorkbenchSurface}
        workspaceStatuses={workspaceStatuses}
        workspaceGitStatusVersion={workspaceGitStatusVersion}
        sessionStatuses={sessionStatuses}
        isWorkspaceDropActive={isWorkspaceDropActive}
        updateStatus={mainUpdateStatus}
        availableUpdateVersion={availableMainUpdate?.version || ""}
        updateError={mainUpdateError}
        updateProgressPercent={mainUpdateProgress?.percent ?? null}
        onInstallUpdate={handleInstallMainUpdate}
        onSetSidebarWidth={setSidebarWidth}
        onStartResizing={(event) => startPanelResize(event, "sidebar")}
        onAddWorkspace={handleSelectWorkspace}
        onSelectWorkspace={handleSelectWorkspace}
        onSelectWorkspaceRoot={(path) => void handleOpenWorkspacePath(path, { selectFirstSession: true, existingOnly: true })}
        onOpenGlobalChat={handleOpenGlobalChat}
        onSetWorkspacePinned={setWorkspacePinned}
        onRemoveWorkspaceEntry={(path) => requestWorkspaceAction("remove", path)}
        onClearWorkspaceSessions={(path) => requestWorkspaceAction("clear-sessions", path)}
        onCreateSession={handleCreateSessionForScope}
        onSelectSession={handleSelectSession}
        onDeleteSession={handleDeleteSession}
        onForkSession={(scopeKey, id) => void handleForkSession(scopeKey, id)}
        onRenameSession={handleRenameSession}
        isForkingSession={isForkingSession}
      />
      <ChatArea
        taskFlow={taskFlow}
        t={t}
        config={config}
        setSettingsTab={setSettingsTab}
        setIsSettingsOpen={setIsSettingsOpen}
        activeDiffTask={activeDiffTask}
        endOfFlowRef={endOfFlowRef}
        isStreaming={isStreaming}
        activeSessionKey={activeSessionKey}
        onStopGeneration={handleStopGeneration}
        onLoadOlderSessionHistory={getCachedSessionTranscript(activeSessionKey)?.hasMore ? handleLoadOlderSessionHistory : undefined}
        allowToolAction={allowToolAction}
        rejectToolAction={rejectToolAction}
        autoApproveTools={autoApproveTools}
        onToggleAutoApprove={setAutoApproveTools}
        preferSubagents={preferSubagents}
        onTogglePreferSubagents={setPreferSubagents}
        contextMentions={contextMentions}
        setContextMentions={setContextMentions}
        attachedFiles={attachedFiles}
        setAttachedFiles={setAttachedFiles}
        onAttachFile={handleAttachFile}
        currentWorkspace={currentWorkspace}
        handleAcceptInline={handleAcceptInline}
        handleRejectInline={handleRejectInline}
        onSendMessage={handleSendMessage}
        onQuickReply={handleQuickReply}
        onOpenSkills={() => setIsSkillsOpen(true)}
        canvasMode={canvasMode}
        canvasDraft={canvasDraft}
        onSaveCanvasReply={canvasMode && canvas.board ? saveCanvasReply : undefined}
        onOpenCanvasAnswer={openCanvasAnswer}
        onChatNeedsAttention={setChatNeedsAttention}
        canvasReturn={canvasReturn}
        activeCanvasAnswer={activeCanvasTarget}
        forkedFrom={activeForkedFrom}
        forkSourceExists={forkSourceExists}
        onNavigateToForkSource={
          activeForkedFrom && forkSourceExists
            ? () => void handleSelectSession(activeSessionScope, activeForkedFrom.sourceSessionId)
            : undefined
        }
        onForkFromTurn={
          currentSessionId
            ? (turnId: string) => void handleForkSession(activeSessionScope, currentSessionId, { targetTurnId: turnId })
            : undefined
        }
        isForkingSession={isForkingSession}
      />
      {canvasMode && <>
        <CanvasDivider language={canvasLanguage} ratio={canvasChatRatio} onResize={setCanvasChatRatio} onCommit={storeCanvasRatio} />
        <div className="canvas-workbench-pane">
          <Suspense fallback={<p role="status" className="canvas-workbench-loading">{canvasLanguage === "en" ? "Loading canvas…" : "正在加载画布…"}</p>}>
            <CanvasWorkspace
              key={JSON.stringify([activeSessionScope, canvas.meta?.id])}
              board={canvas.board}
              loading={canvas.loading}
              isDraft={!!canvas.meta?.origin}
              onOpenDraft={canvas.openDraft}
              onOpenLibrary={() => setCanvasLibraryOpen(true)}
              answerTarget={activeCanvasTarget}
              onCloseAnswer={() => setCanvasTarget(null)}
              onReturnToReply={returnToCanvasReply}
              onDraftAnswer={draftCanvasAnswer}
              focused={focused}
              sessionTitle={conversationTurns[conversationTurns.length - 1]?.title || ""}
              filesVisible={showFilePanel}
              onToggleFiles={() => {
                if (showFilePanel) closeFilePanel();
                else { closeRightPanel(); useAppStore.getState().openFileTreePanel(); }
              }}
              canFocus={canFocusCanvas}
              onFocusChange={setCanvasFocused}
              boardName={canvas.meta?.name || canvasScopeName}
              scopeName={canvasScopeName}
              workspace={currentWorkspace}
              config={config}
              language={canvasLanguage}
              canImportFiles={!!currentWorkspace}
              saving={canvas.saving}
              error={canvas.error}
              onRetry={canvas.retry}
              onChange={canvas.update}
              onImportFiles={importCanvasFiles}
              onImportExternalAssets={importCanvasExternalAssets}
              onPreviewFile={previewCanvasFile}
              onDraftFromNote={(id) => { setCanvasFocused(false); void draftFromCanvasNote(id); }}
              mcpServers={mcpServers}
              mcpDiscoveredTools={mcpDiscoveredTools}
              onOpenMcpSettings={() => { setSettingsTab("mcp"); setIsSettingsOpen(true); }}
            />
          </Suspense>
        </div>
      </>}
      <FilePanel onStartResizing={(event) => startPanelResize(event, "files")} />
      <RightPanel activeDiffTask={activeDiffTask} rightPanelWidth={rightPanelWidth} startResizing={(event) => startPanelResize(event, "right")} />
      {pendingWorkspaceAction && (
        <WorkspaceActionDialog
          action={pendingWorkspaceAction.action}
          workspaceName={pendingWorkspaceAction.workspaceName}
          language={config.language}
          busy={pendingWorkspaceAction.busy}
          error={pendingWorkspaceAction.error}
          onCancel={() => setPendingWorkspaceAction(null)}
          onConfirm={() => void confirmWorkspaceAction()}
        />
      )}
      {pendingSessionDelete && (
        <div
          data-testid="delete-session-confirmation"
          className="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 px-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-session-confirmation-title"
        >
          <div className="w-full max-w-md rounded-xl border border-[#3f1f1f] bg-[#09090b] p-5 shadow-2xl">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-[#7f1d1d] bg-[#181111] text-[#fca5a5]">
                <span className="text-lg font-black">!</span>
              </div>
              <div className="min-w-0 flex-1">
                <h2 id="delete-session-confirmation-title" className="text-[15px] font-bold text-[#f4f4f5]">
                  {config.language === "en" ? "Delete Session" : "删除会话"}
                </h2>
                <p className="mt-2 break-words text-[13px] leading-relaxed text-[#d4d4d8]">
                  {config.language === "en"
                    ? `Delete “${pendingSessionDelete.title}” from ${pendingSessionDelete.workspaceLabel}?`
                    : `确定要删除「${pendingSessionDelete.title}」吗？`}
                </p>
                <p className="mt-2 text-[12px] leading-relaxed text-[#fca5a5]">
                  {config.language === "en"
                    ? "This will permanently delete the session history and related temporary files. This action cannot be undone."
                    : "删除后会永久移除该会话历史和相关临时文件，此操作不可恢复。"}
                </p>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                data-testid="delete-session-cancel"
                onClick={() => setPendingSessionDelete(null)}
                className="rounded-md border border-[#27272a] bg-[#18181b] px-4 py-2 text-[12px] font-bold text-[#d4d4d8] transition-colors hover:border-[#3f3f46] hover:text-white"
              >
                {config.language === "en" ? "Cancel" : "取消"}
              </button>
              <button
                type="button"
                data-testid="delete-session-confirm"
                onClick={() => performDeleteSession(pendingSessionDelete.scopeKey, pendingSessionDelete.id)}
                className="rounded-md border border-[#7f1d1d] bg-[#b91c1c] px-4 py-2 text-[12px] font-bold text-white transition-colors hover:bg-[#dc2626]"
              >
                {config.language === "en" ? "Delete Permanently" : "确认删除"}
              </button>
            </div>
          </div>
        </div>
      )}
      <SettingsModal isOpen={isSettingsOpen} onClose={() => setIsSettingsOpen(false)} config={config} setConfig={setConfig} t={t} THEMES={THEMES} settingsTab={settingsTab} setSettingsTab={setSettingsTab} mcpServers={mcpServers} setMcpServers={setMcpServers} mcpDiscoveredTools={mcpDiscoveredTools} setMcpDiscoveredTools={setMcpDiscoveredTools} appVersion={appVersion} updateStatus={mainUpdateStatus} availableUpdateVersion={availableMainUpdate?.version || ""} availableUpdateNotes={availableMainUpdate?.notes || ""} updateError={mainUpdateError} updateProgressPercent={mainUpdateProgress?.percent ?? null} lastUpdateCheckedAt={lastMainUpdateCheckedAt} onCheckForUpdate={handleCheckMainUpdate} onInstallUpdate={handleInstallMainUpdate} modelRuntimeLock={modelRuntimeLock} />
      <SkillsModal isOpen={isSkillsOpen} onClose={() => setIsSkillsOpen(false)} t={t} skills={skills} currentWorkspace={currentWorkspace} toggleSkill={toggleSkill} deleteSkill={deleteSkill} addSkill={addSkill} updateSkill={updateSkill} isAddingSkill={isAddingSkill} setIsAddingSkill={setIsAddingSkill} />
      <KnowledgeModal isOpen={isKnowledgeOpen} onClose={() => setIsKnowledgeOpen(false)} currentWorkspace={currentWorkspace} />
    </div>
  );
}
