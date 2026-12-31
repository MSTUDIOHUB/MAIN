import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  IconBook,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconEdit,
  IconEllipsis,
  IconFolder,
  IconFolderMinus,
  IconFork,
  IconGitBranch,
  IconGitCommit,
  IconGitPush,
  IconListChecks,
  IconPin,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconSidebar,
  IconTrash,
  IconZap,
} from "./Icons";
import { createPortal } from "react-dom";
import CanvasSidebar from "./canvas/CanvasSidebar";
import { WorkbenchSurfaceSwitcher } from "./WorkbenchSurfaceSwitcher";
import { SidebarSessionIcon } from "./SidebarSessionIcon";
import { useAutoHideScrollbar } from "./useAutoHideScrollbar";
import { CollaborationGroup } from "./CollaborationGroup";
import { collaborationGroups, type MemberSelection } from "../store/sessionCollaborationView";
import "./SessionCollaboration.css";
import { GLOBAL_CHAT_KEY, resolveSessionRuntimeKey, resolveSessionWorkspaceKey, useAppStore, type WorkspaceEntry } from "../store/useAppStore";
import { hasForkableCompletedTurn, normalizeManualSessionTitle } from "../lib/sessionFork";
import { looksLikeReasoningLeakTitle, normalizeConversationDisplayTitle } from "../lib/workflowModels";
import { getGitStatus, getGitDiff, gitCommitAll, gitCreateBranch, gitPushCurrentBranch, type GitStatus } from "../lib/ipc";
import { generateGitCommitMessage } from "../lib/gitCommitMessage";
import { safeConfirmAsync } from "../lib/safeConfirm";
import {
  clampSidebarChatSectionHeight,
  normalizeSidebarFontSize,
  DEFAULT_SIDEBAR_CHAT_HEIGHT,
  readStoredSidebarChatSectionHeight,
  SIDEBAR_CHAT_HEIGHT_STORAGE_KEY,
} from "../lib/sidebarLayout";
import "./SidebarGitMenu.css";

const RECENT_SESSIONS = 5;
const sidebarMenuSurface = "fixed z-[1000] rounded-lg border border-[var(--surface-border)] bg-[var(--surface-elevated)] p-1 text-[var(--surface-text)] shadow-lg";
const sidebarMenuItem = "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-[var(--surface-3)] focus-visible:bg-[var(--surface-3)] focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent";

interface GitMenuState {
  workspacePath: string;
  top: number;
  left: number;
  maxHeight: number;
}

interface WorkspaceMenuState {
  workspacePath: string;
  trigger: HTMLButtonElement;
}

interface SessionMenuState {
  scopeKey: string;
  sessionId: number;
  anchor:
    | { kind: "point"; x: number; y: number; rowEl: HTMLElement | null }
    | { kind: "element"; trigger: HTMLButtonElement };
}

interface RenamingSessionState {
  scopeKey: string;
  sessionId: number;
  draft: string;
}

interface GitFeedbackState {
  type: "success" | "warning" | "error";
  text: string;
}

type SidebarUpdateStatus = "idle" | "checking" | "upToDate" | "available" | "downloading" | "installing" | "error";

export interface SessionDeleteTarget {
  scopeKey: string;
  id: number;
}

interface SidebarProps {
  config: Record<string, any> & { onOpenSettings: () => void; onOpenSkills: () => void; onOpenKnowledge?: () => void };
  t: Record<string, string>;
  currentWorkspace: string;
  selectedWorkspace: string;
  workspaces?: WorkspaceEntry[];
  sessionsByWorkspace: Record<string, any[]>;
  previewMember?: MemberSelection | null;
  onPreviewMember?: (selection: MemberSelection) => void;
  globalSessions: any[];
  currentSessionId: number | null;
  activeSessionByWorkspace?: Record<string, number | null>;
  sidebarWidth: number;
  drawer?: boolean;
  onFocusWithinChange?: (focused: boolean) => void;
  collapsed?: boolean;
  onCollapse?: () => void;
  canvasMode?: boolean;
  canvasLibrary?: React.ReactNode;
  onSelectWorkbenchSurface?: (canvas: boolean) => void;
  workspaceStatuses?: Record<string, string>;
  workspaceGitStatusVersion?: Record<string, number>;
  sessionStatuses?: Record<string, string>;
  isWorkspaceDropActive?: boolean;
  updateStatus?: SidebarUpdateStatus;
  availableUpdateVersion?: string;
  updateError?: string;
  updateProgressPercent?: number | null;
  onInstallUpdate?: () => void;
  onSetSidebarWidth: (w: number) => void;
  onAddWorkspace: () => void;
  onSelectWorkspace: () => void;
  onSelectWorkspaceRoot?: (path: string) => void;
  onOpenGlobalChat?: () => void;
  onSetWorkspacePinned: (path: string, pinned: boolean) => void;
  onRemoveWorkspaceEntry: (path: string) => void;
  onClearWorkspaceSessions: (path: string) => void;
  onCreateSession: (scopeKey: string) => void;
  onSelectSession: (scopeKey: string, id: number) => void;
  onDeleteSession: (scopeKey: string, id: number) => void;
  onDeleteSessions?: (targets: SessionDeleteTarget[], onDone?: () => void) => void;
  onForkSession?: (scopeKey: string, id: number) => void;
  onRenameSession?: (scopeKey: string, id: number, nextTitle: string) => void;
  isForkingSession?: boolean;
  onStartResizing?: (e: React.MouseEvent) => void;
}

function getWorkspaceName(path: string) {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

function sortSessions(sessions: any[]) {
  const isMissingSession = (session: any) =>
    session?.storageStatus === "missing" ||
    (session?.title === "Missing Session" && !String(session?.date || "").trim());
  return [...(sessions || [])].filter((session) => !isMissingSession(session)).sort((a, b) => {
    const sortTime = (session: any) => {
      for (const value of [session?.updatedAtMs, session?.updatedAt, session?.date, session?.id]) {
        if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
        if (typeof value === "string" && value.trim()) {
          const parsed = Date.parse(value);
          if (Number.isFinite(parsed)) return parsed;
          const numeric = Number(value);
          if (Number.isFinite(numeric) && numeric > 0) return numeric;
        }
      }
      return 0;
    };
    return sortTime(b) - sortTime(a);
  });
}

function createEmptyGitStatus(patch: Partial<GitStatus> = {}): GitStatus {
  return {
    isRepo: false,
    gitAvailable: true,
    repoRoot: null,
    branch: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    changedFiles: 0,
    insertions: 0,
    deletions: 0,
    untrackedFiles: 0,
    stagedFiles: 0,
    unstagedFiles: 0,
    conflictedFiles: 0,
    clean: true,
    hasOrigin: false,
    error: null,
    ...patch,
  };
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error || "");
}

function SelectCheckbox({
  checked,
  indeterminate = false,
  disabled = false,
  ariaLabel,
  testId,
  onMouseDown,
  onClick,
  onChange,
}: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  testId: string;
  onMouseDown?: (event: React.MouseEvent<HTMLInputElement>) => void;
  onClick?: (event: React.MouseEvent<HTMLInputElement>) => void;
  onChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.indeterminate = indeterminate;
    }
  }, [indeterminate]);
  return (
    <input
      ref={inputRef}
      type="checkbox"
      data-testid={testId}
      className="sidebar-select-checkbox"
      aria-label={ariaLabel}
      checked={checked}
      disabled={disabled}
      onMouseDown={onMouseDown}
      onClick={onClick}
      onChange={onChange}
    />
  );
}

export default function Sidebar({
  config,
  t,
  currentWorkspace = "",
  selectedWorkspace = "",
  workspaces = [],
  sessionsByWorkspace = {},
  previewMember,
  onPreviewMember,
  globalSessions = [],
  currentSessionId = null,
  activeSessionByWorkspace = {},
  sidebarWidth = 260,
  drawer = false,
  onFocusWithinChange,
  collapsed = false,
  onCollapse,
  canvasMode = false,
  canvasLibrary,
  onSelectWorkbenchSurface,
  workspaceStatuses = {},
  workspaceGitStatusVersion = {},
  sessionStatuses = {},
  isWorkspaceDropActive = false,
  updateStatus = "idle",
  availableUpdateVersion = "",
  updateError = "",
  updateProgressPercent = null,
  onInstallUpdate,
  onAddWorkspace,
  onSelectWorkspace,
  onSelectWorkspaceRoot,
  onOpenGlobalChat,
  onCreateSession,
  onSelectSession,
  onDeleteSession,
  onDeleteSessions,
  onForkSession,
  onRenameSession,
  isForkingSession = false,
  onSetWorkspacePinned,
  onRemoveWorkspaceEntry,
  onClearWorkspaceSessions,
  onStartResizing,
}: SidebarProps) {
  const sidebarRef = useRef<HTMLDivElement | null>(null);
  const handleAutoHideScroll = useAutoHideScrollbar();
  const surfaceMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const sidebarSplitContainerRef = useRef<HTMLDivElement | null>(null);
  const gitMenuRef = useRef<HTMLDivElement | null>(null);
  const workspaceMenuRef = useRef<HTMLDivElement | null>(null);
  const [workspaceMenu, setWorkspaceMenu] = useState<WorkspaceMenuState | null>(null);
  const sessionMenuRef = useRef<HTMLDivElement | null>(null);
  const [sessionMenu, setSessionMenu] = useState<SessionMenuState | null>(null);
  const [renamingSession, setRenamingSession] = useState<RenamingSessionState | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameCancelledRef = useRef(false);
  const renameCommittedRef = useRef(false);
  const runtimeBySessionKey = useAppStore((s) => s.runtimeBySessionKey);
  const liveConversationTurns = useAppStore((s) => s.conversationTurns);
  const liveTaskFlow = useAppStore((s) => s.taskFlow);
  const liveIsGenerating = useAppStore((s) => s.isGenerating);
  const liveAgentStatus = useAppStore((s) => s.agentStatus);
  const liveCurrentTurnId = useAppStore((s) => s.currentTurnId);
  const liveActiveActionRequest = useAppStore((s) => s.activeActionRequest);
  const liveWorkspaceTurnQueue = useAppStore((s) => s.workspaceTurnQueue);
  const liveTranscriptPartial = useAppStore((s) => s.transcriptPartial);
  const [chatSectionHeight, setChatSectionHeight] = useState<number>(() => readStoredSidebarChatSectionHeight());
  const [isResizingChatSection, setIsResizingChatSection] = useState(false);
  const chatResizeCleanupRef = useRef<(() => void) | null>(null);
  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const closeSearch = (restoreFocus = false) => {
    setSearch("");
    setSearchOpen(false);
    if (restoreFocus) searchTrigger.current?.focus({ preventScroll: true });
  };
  const [showHistory, setShowHistory] = useState<Record<string, boolean>>({});
  const [expandedWorkspaces, setExpandedWorkspaces] = useState<Record<string, boolean>>({});
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectionState, setSelectionState] = useState<{ keys: Set<string>; anchor: string | null }>(() => ({
    keys: new Set(),
    anchor: null,
  }));
  const selectedSessionKeys = selectionState.keys;
  const pendingShiftClickRef = useRef(false);
  const exitSelectionMode = useCallback(() => {
    setSelectionMode(false);
    setSelectionState((prev) =>
      prev.keys.size === 0 && prev.anchor === null ? prev : { keys: new Set(), anchor: null },
    );
    pendingShiftClickRef.current = false;
  }, []);
  const enterSelectionMode = useCallback((initialKeys?: string[]) => {
    setWorkspaceMenu(null);
    setGitMenu(null);
    setSessionMenu(null);
    setRenamingSession(null);
    setSelectionMode(true);
    const filtered = (initialKeys || []).filter(Boolean);
    setSelectionState({
      keys: new Set(filtered),
      anchor: filtered.length > 0 ? filtered[filtered.length - 1] : null,
    });
    pendingShiftClickRef.current = false;
  }, []);
  useEffect(() => {
    if (canvasMode && selectionMode) {
      exitSelectionMode();
    }
  }, [canvasMode, selectionMode, exitSelectionMode]);
  const [gitStatuses, setGitStatuses] = useState<Record<string, GitStatus>>({});
  const [gitLoading, setGitLoading] = useState<Record<string, boolean>>({});
  const [gitActionBusy, setGitActionBusy] = useState(false);
  const [gitMenu, setGitMenu] = useState<GitMenuState | null>(null);
  const [gitActionMode, setGitActionMode] = useState<"commit" | "branch" | null>(null);
  const [gitCommitMessage, setGitCommitMessage] = useState("");
  const [gitBranchName, setGitBranchName] = useState("");
  const [gitFeedback, setGitFeedback] = useState<GitFeedbackState | null>(null);
  const [generatingCommitMessage, setGeneratingCommitMessage] = useState(false);
  const [gitMenuCachedTime, setGitMenuCachedTime] = useState<number | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(SIDEBAR_CHAT_HEIGHT_STORAGE_KEY, String(chatSectionHeight));
    } catch {
      // Ignore storage quota or sandbox failures when persisting layout preference.
    }
  }, [chatSectionHeight]);

  useEffect(() => {
    return () => {
      chatResizeCleanupRef.current?.();
      chatResizeCleanupRef.current = null;
    };
  }, []);

  const handleStartResizingChatSection = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    chatResizeCleanupRef.current?.();
    const startY = event.clientY;
    const startHeight = chatSectionHeight;
    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
    setIsResizingChatSection(true);

    const handleMove = (moveEvent: PointerEvent) => {
      const containerHeight = sidebarSplitContainerRef.current?.clientHeight;
      const nextHeight = clampSidebarChatSectionHeight(
        startHeight + (startY - moveEvent.clientY),
        containerHeight,
      );
      setChatSectionHeight(nextHeight);
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
      setIsResizingChatSection(false);
      if (chatResizeCleanupRef.current === cleanup) {
        chatResizeCleanupRef.current = null;
      }
    };

    chatResizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  }, [chatSectionHeight]);
  const openGitDiffPreview = useAppStore((s) => s.openGitDiffPreview);
  const clearGitDiffPreview = useAppStore((s) => s.clearGitDiffPreview);
  const setShowDiff = useAppStore((s) => s.setShowDiff);
  const workspaceExpansionTarget = currentWorkspace || selectedWorkspace;
  const activeScopeKey = resolveSessionWorkspaceKey(currentWorkspace);

  const workspaceEntries = useMemo(() => {
    const seen = new Set<string>();
    const entries = [...workspaces];
    return entries.filter((entry) => {
      if (!entry?.path || seen.has(entry.path)) return false;
      seen.add(entry.path);
      return true;
    }).sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true));
  }, [workspaces]);
  const workspacePathsKey = useMemo(() => workspaceEntries.map((entry) => entry.path).join("\n"), [workspaceEntries]);
  const activeGlobalSessionId = useMemo(() => {
    if (activeScopeKey !== GLOBAL_CHAT_KEY) return null;
    if (globalSessions.some((session) => session.id === currentSessionId)) return currentSessionId;
    return activeSessionByWorkspace[GLOBAL_CHAT_KEY] ?? null;
  }, [activeScopeKey, activeSessionByWorkspace, currentSessionId, globalSessions]);

  const refreshGitStatus = useCallback(async (workspacePath: string, includeStats = false) => {
    if (!workspacePath) return null;

    setGitLoading((prev) => ({ ...prev, [workspacePath]: true }));

    try {
      const status = await getGitStatus(workspacePath, includeStats);
      setGitStatuses((prev) => ({ ...prev, [workspacePath]: status }));
      if (includeStats) setGitMenuCachedTime(Date.now());
      return status;
    } catch (error) {
      const status = createEmptyGitStatus({
        gitAvailable: false,
        isRepo: false,
        error: getErrorMessage(error),
      });
      setGitStatuses((prev) => ({ ...prev, [workspacePath]: status }));
      return status;
    } finally {
      setGitLoading((prev) => ({ ...prev, [workspacePath]: false }));
    }
  }, []);

  const commitTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (commitTextareaRef.current && gitActionMode === "commit") {
      commitTextareaRef.current.style.height = "auto";
      commitTextareaRef.current.style.height = `${Math.min(commitTextareaRef.current.scrollHeight + 2, 220)}px`;
    }
  }, [gitCommitMessage, gitActionMode]);

  useEffect(() => {
    if (!workspaceExpansionTarget) return;
    setExpandedWorkspaces((prev) => (
      prev[workspaceExpansionTarget] ? prev : { ...prev, [workspaceExpansionTarget]: true }
    ));
  }, [workspaceExpansionTarget]);

  useEffect(() => {
    const paths = workspacePathsKey.split("\n").filter(Boolean);
    if (paths.length === 0) return;
    let cancelled = false;

    const promises = paths.map((path) =>
      getGitStatus(path, false).catch((error) => createEmptyGitStatus({
        gitAvailable: false,
        isRepo: false,
        error: getErrorMessage(error) || "Unknown error",
      }))
    );

    Promise.all(promises).then((results) => {
      if (cancelled) return;
      setGitStatuses((prev) => {
        const next: Record<string, GitStatus> = { ...prev };
        paths.forEach((path, index) => {
          next[path] = results[index];
        });
        return next;
      });
    });

    return () => { cancelled = true; };
  }, [workspacePathsKey]);

  const gitStatusesRef = useRef(gitStatuses);
  gitStatusesRef.current = gitStatuses;
  const gitMenuWorkspaceRef = useRef<string | null>(null);
  gitMenuWorkspaceRef.current = gitMenu?.workspacePath ?? null;
  const inFlightGitRefreshesRef = useRef<Set<string>>(new Set());
  const gitRefreshTimersRef = useRef<Record<string, number>>({});
  const lastGitVersionRef = useRef<Record<string, number>>({});
  const prevWorkspaceStatusesRef = useRef<Record<string, string>>({});
  const lastFocusRefreshAtRef = useRef(0);

  const scheduleGitStatusRefresh = useCallback((workspacePath: string) => {
    const normalized = String(workspacePath || "").trim();
    if (!normalized) return;
    if (gitRefreshTimersRef.current[normalized] !== undefined) {
      window.clearTimeout(gitRefreshTimersRef.current[normalized]);
    }
    gitRefreshTimersRef.current[normalized] = window.setTimeout(() => {
      delete gitRefreshTimersRef.current[normalized];
      if (inFlightGitRefreshesRef.current.has(normalized)) return;
      inFlightGitRefreshesRef.current.add(normalized);
      const includeStats = gitMenuWorkspaceRef.current === normalized;
      void refreshGitStatus(normalized, includeStats).finally(() => {
        inFlightGitRefreshesRef.current.delete(normalized);
      });
    }, 250);
  }, [refreshGitStatus]);

  useEffect(() => {
    return () => {
      Object.values(gitRefreshTimersRef.current).forEach((timerId) => {
        window.clearTimeout(timerId);
      });
      gitRefreshTimersRef.current = {};
    };
  }, []);

  useEffect(() => {
    const paths = workspacePathsKey.split("\n").filter(Boolean);
    if (paths.length === 0) return;
    const prevVersions = lastGitVersionRef.current;
    paths.forEach((path) => {
      const nextVersion = workspaceGitStatusVersion[path] || 0;
      const prevVersion = prevVersions[path] || 0;
      if (nextVersion > prevVersion) {
        prevVersions[path] = nextVersion;
        scheduleGitStatusRefresh(path);
      }
    });
  }, [scheduleGitStatusRefresh, workspaceGitStatusVersion, workspacePathsKey]);

  useEffect(() => {
    const paths = workspacePathsKey.split("\n").filter(Boolean);
    if (paths.length === 0) return;
    const prevStatuses = prevWorkspaceStatusesRef.current;
    const nextSnapshot: Record<string, string> = {};
    paths.forEach((path) => {
      const prevStatus = prevStatuses[path] || "idle";
      const nextStatus = workspaceStatuses[path] || "idle";
      nextSnapshot[path] = nextStatus;
      if (prevStatus !== "idle" && nextStatus === "idle") {
        scheduleGitStatusRefresh(path);
      }
    });
    prevWorkspaceStatusesRef.current = nextSnapshot;
  }, [scheduleGitStatusRefresh, workspacePathsKey, workspaceStatuses]);

  useEffect(() => {
    const refreshOnFocus = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastFocusRefreshAtRef.current < 3_000) return;
      lastFocusRefreshAtRef.current = now;
      const paths = workspacePathsKey.split("\n").filter(Boolean);
      const targets = new Set<string>();
      if (currentWorkspace && paths.includes(currentWorkspace)) {
        targets.add(currentWorkspace);
      }
      paths.forEach((path) => {
        if (!gitStatusesRef.current[path]?.isRepo) {
          targets.add(path);
        }
      });
      targets.forEach((path) => scheduleGitStatusRefresh(path));
    };
    window.addEventListener("focus", refreshOnFocus);
    document.addEventListener("visibilitychange", refreshOnFocus);
    return () => {
      window.removeEventListener("focus", refreshOnFocus);
      document.removeEventListener("visibilitychange", refreshOnFocus);
    };
  }, [currentWorkspace, scheduleGitStatusRefresh, workspacePathsKey]);

  useEffect(() => {
    if (!gitFeedback) return;
    const timeoutMs = gitFeedback.type === "success" ? 3_500 : 6_000;
    const timer = window.setTimeout(() => setGitFeedback(null), timeoutMs);
    return () => window.clearTimeout(timer);
  }, [gitFeedback]);

  const closeGitMenu = useCallback((restoreFocus = false) => {
    const targetWorkspace = gitMenuWorkspaceRef.current;
    setGitMenu(null);
    setGitActionMode(null);
    if (restoreFocus && targetWorkspace) {
      const trigger = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-sidebar-git-trigger='true']"))
        .find((el) => el.getAttribute("data-workspace") === targetWorkspace);
      trigger?.focus({ preventScroll: true });
    }
  }, []);

  useEffect(() => {
    if (!gitMenu) return;
    gitMenuRef.current?.focus({ preventScroll: true });
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-sidebar-git-trigger='true']")) return;
      if (gitMenuRef.current?.contains(target as Node)) return;
      closeGitMenu(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeGitMenu(true);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [gitMenu?.workspacePath, closeGitMenu]);

  useEffect(() => {
    if (!workspaceMenu) return;
    workspaceMenuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    const close = () => setWorkspaceMenu(null);
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (workspaceMenu.trigger.contains(target) || workspaceMenuRef.current?.contains(target)) return;
      close();
    };
    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [workspaceMenu]);

  useEffect(() => {
    if (!sessionMenu) return;
    const firstEnabled = sessionMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
    firstEnabled?.focus({ preventScroll: true });
    const close = () => setSessionMenu(null);
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (sessionMenuRef.current?.contains(target)) return;
      if (sessionMenu.anchor.kind === "element" && sessionMenu.anchor.trigger.contains(target)) return;
      close();
    };
    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [sessionMenu]);

  useEffect(() => {
    if (!renamingSession) return;
    renameCancelledRef.current = false;
    renameCommittedRef.current = false;
    requestAnimationFrame(() => {
      renameInputRef.current?.focus({ preventScroll: true });
      renameInputRef.current?.select();
    });
  }, [renamingSession?.scopeKey, renamingSession?.sessionId]);

  const workspaceMenuEntry = workspaceEntries.find((entry) => entry.path === workspaceMenu?.workspacePath);
  const workspaceMoreLabel = config.language === "en" ? "More" : "更多";
  const pinnedLabel = config.language === "en" ? "Pinned" : "已置顶";

  const formatDate = (dateStr: string) => {
    if (!dateStr) return "";
    try {
      return new Date(dateStr).toLocaleDateString();
    } catch {
      return dateStr;
    }
  };

  const projectsLabel = config.language === "en" ? "Projects" : "项目";
  const chatLabel = config.language === "en" ? "Chat" : "聊天";
  const addWorkspaceLabel = config.language === "en" ? "New Project" : "新项目";
  const missingLabel = config.language === "en" ? "Missing details" : "详情缺失";
  const dropHint = config.language === "en" ? "Drop folders here to add projects" : "拖拽文件夹到这里添加项目";
  const showUpdateButton = Boolean(availableUpdateVersion) && updateStatus !== "idle" && updateStatus !== "checking";
  const updateInProgress = updateStatus === "downloading" || updateStatus === "installing";
  const updateButtonText = (() => {
    if (config.language === "en") {
      if (updateStatus === "downloading") return updateProgressPercent ? `Downloading ${updateProgressPercent}%` : "Downloading...";
      if (updateStatus === "installing") return "Installing...";
      return "Update";
    }

    if (updateStatus === "downloading") return updateProgressPercent ? `下载中 ${updateProgressPercent}%` : "下载中...";
    if (updateStatus === "installing") return "安装中...";
    return "更新";
  })();
  const updateButtonTitle = updateError
    || (availableUpdateVersion
      ? (config.language === "en" ? `Install MAIN ${availableUpdateVersion}` : `安装 MAIN ${availableUpdateVersion}`)
      : "");
  const gitCopy = config.language === "en"
    ? {
        title: "Git",
        branch: "Branch",
        upstream: "Upstream",
        noUpstream: "No upstream",
        changed: "Changed",
        staged: "Staged",
        unstaged: "Unstaged",
        conflicts: "Conflicts",
        untracked: "Untracked",
        clean: "Clean",
        commit: "Commit",
        push: "Push",
        createBranch: "Create branch",
        commitPlaceholder: "Commit message",
        autoCommitPlaceholder: "Leave blank to auto-generate",
        generatingCommit: "Generating...",
        aiGenerate: "AI Generate",
        generating: "Generating...",
        branchPlaceholder: "new-branch-name",
        cancel: "Cancel",
        confirm: "Confirm",
        refreshFailed: "Failed to refresh Git status.",
        commitDone: "Committed all changes.",
        pushDone: "Pushed current branch.",
        branchDone: "Created and switched branch.",
        missingMessage: "Enter a commit message.",
        missingBranch: "Enter a branch name.",
        installGit: "Git was not found. Install Git and restart MAIN.",
        noRepo: "This folder is not a Git repository.",
        noOriginPush: "This branch has no upstream. Push and set upstream to origin?",
      }
    : {
        title: "Git",
        branch: "分支",
        upstream: "上游",
        noUpstream: "无上游",
        changed: "更改",
        staged: "已暂存",
        unstaged: "未暂存",
        conflicts: "冲突",
        untracked: "未跟踪",
        clean: "无更改",
        commit: "提交",
        push: "推送",
        createBranch: "创建分支",
        commitPlaceholder: "提交信息",
        autoCommitPlaceholder: "留空以自动生成提交信息",
        generatingCommit: "生成中...",
        aiGenerate: "AI 生成",
        generating: "生成中...",
        branchPlaceholder: "new-branch-name",
        cancel: "取消",
        confirm: "确认",
        refreshFailed: "刷新 Git 状态失败。",
        commitDone: "已提交全部更改。",
        pushDone: "已推送当前分支。",
        branchDone: "已创建并切换分支。",
        missingMessage: "请输入提交信息。",
        missingBranch: "请输入分支名。",
        installGit: "未找到 Git。请安装 Git 后重启 MAIN。",
        noRepo: "当前文件夹不是 Git 仓库。",
        noOriginPush: "当前分支没有上游。要推送并把 origin 设置为上游吗？",
      };

  const activeGitStatus = gitMenu ? gitStatuses[gitMenu.workspacePath] : null;
  const activeGitLoading = gitMenu ? !!gitLoading[gitMenu.workspacePath] : false;
  const gitOperationsDisabled = !activeGitStatus?.gitAvailable || !activeGitStatus?.isRepo || gitActionBusy || generatingCommitMessage || activeGitLoading;
  const panelIconButtonClass = "panel-tab-icon-button flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] p-0 transition-all duration-150";

  const buildGitMenuPlacement = useCallback((rect: DOMRect, workspacePath: string, measuredHeight = 360): GitMenuState => {
    const gap = 8;
    const margin = 12;
    const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1280;
    const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 800;
    const menuWidth = Math.min(328, viewportWidth - 2 * margin);
    const sidebarRect = sidebarRef.current?.getBoundingClientRect();
    const preferredLeft = Math.max(rect.right + gap, (sidebarRect?.right ?? rect.right) + gap);
    const left = preferredLeft + menuWidth <= viewportWidth - margin
      ? preferredLeft
      : Math.max(margin, viewportWidth - menuWidth - margin);

    const availableHeight = Math.max(180, viewportHeight - 2 * margin);
    const effectiveHeight = Math.min(Math.max(measuredHeight, 120), availableHeight);
    const top = Math.min(
      Math.max(margin, rect.top),
      Math.max(margin, viewportHeight - effectiveHeight - margin),
    );
    const maxHeight = Math.max(180, viewportHeight - top - margin);

    return {
      workspacePath,
      left,
      top,
      maxHeight,
    };
  }, []);

  useLayoutEffect(() => {
    if (!gitMenu) return;
    const reposition = () => {
      const trigger = Array.from(document.querySelectorAll("[data-sidebar-git-trigger='true']"))
        .find((el) => el.getAttribute("data-workspace") === gitMenu.workspacePath);
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const measuredHeight = gitMenuRef.current?.offsetHeight || 360;
      setGitMenu((prev) => {
        if (!prev) return null;
        const next = buildGitMenuPlacement(rect, prev.workspacePath, measuredHeight);
        if (next.top === prev.top && next.left === prev.left && next.maxHeight === prev.maxHeight) {
          return prev;
        }
        return next;
      });
    };
    reposition();
    window.addEventListener("resize", reposition);
    const panel = gitMenuRef.current;
    const observer = panel && typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(reposition)
      : null;
    if (panel && observer) observer.observe(panel);
    return () => {
      window.removeEventListener("resize", reposition);
      observer?.disconnect();
    };
  }, [gitActionMode, activeGitStatus, gitFeedback, gitMenu?.workspacePath, buildGitMenuPlacement]);

  const openGitMenu = (trigger: HTMLButtonElement, workspacePath: string) => {
    setGitMenuCachedTime(null);
    setGitMenu(buildGitMenuPlacement(trigger.getBoundingClientRect(), workspacePath));
    setGitActionMode(null);
    setGitFeedback(null);
    setGitCommitMessage("");
    setGitBranchName("");
    setGeneratingCommitMessage(false);

    void refreshGitStatus(workspacePath, true);
  };

  const openGitDiff = useCallback(async (workspacePath: string, options: { path?: string; filter?: "changed" | "added" | "deleted"; label?: string }) => {
    try {
      const entries = await getGitDiff(workspacePath, options.path, options.filter);
      if (entries.length === 0) {
        setGitFeedback({
          type: "error",
          text: config.language === "en" ? "No diff is available for this selection." : "当前选择没有可显示的 Diff。",
        });
        return;
      }
      openGitDiffPreview(entries, options.label || options.path || "Git");
    } catch (error) {
      setGitFeedback({ type: "error", text: getErrorMessage(error) || gitCopy.refreshFailed });
    }
  }, [config.language, gitCopy.refreshFailed, openGitDiffPreview]);

  const handleSummaryDiffClick = useCallback(() => {
    if (!gitMenu?.workspacePath) return;
    void openGitDiff(gitMenu.workspacePath, {
      label: config.language === "en" ? "Git Changes" : "Git 更改",
    });
  }, [config.language, gitMenu, openGitDiff]);

  const runGitAction = async (operation: () => Promise<GitStatus>, successText: string): Promise<boolean> => {
    if (!gitMenu?.workspacePath) return false;
    setGitActionBusy(true);
    setGitFeedback(null);
    try {
      const status = await operation();
      setGitStatuses((prev) => ({ ...prev, [gitMenu.workspacePath]: status }));
      setGitFeedback({ type: "success", text: successText });
      setGitActionMode(null);
      setGitCommitMessage("");
      setGitBranchName("");
      return true;
    } catch (error) {
      setGitFeedback({ type: "error", text: getErrorMessage(error) || gitCopy.refreshFailed });
      void refreshGitStatus(gitMenu.workspacePath, true);
      return false;
    } finally {
      setGitActionBusy(false);
    }
  };

  const generateAndFillCommitMessage = async (workspacePath: string): Promise<string | null> => {
    setGeneratingCommitMessage(true);
    setGitFeedback(null);
    try {
      const entries = await getGitDiff(workspacePath);
      if (entries.length === 0) {
        setGitFeedback({
          type: "warning",
          text: config.language === "en" ? "No changes detected to summarize." : "没有检测到可分析的更改。",
        });
        return null;
      }
      const generated = await generateGitCommitMessage({
        config,
        language: config.language === "en" ? "en" : "zh",
        workspace: workspacePath,
        status: activeGitStatus,
        entries,
      });
      setGitCommitMessage(generated.message);
      if (generated.source === "fallback") {
        setGitFeedback({
          type: "warning",
          text: config.language === "en"
            ? "Model unavailable; filled a local summary you can edit before committing."
            : "模型暂不可用，已填充本地摘要，可编辑后再提交。",
        });
      }
      return generated.message;
    } catch (error) {
      setGitFeedback({
        type: "error",
        text: getErrorMessage(error) || (config.language === "en" ? "Generation failed." : "生成失败。"),
      });
      return null;
    } finally {
      setGeneratingCommitMessage(false);
    }
  };

  const handleGitCommit = async (event?: React.FormEvent | React.KeyboardEvent) => {
    if (event) event.preventDefault();
    if (!gitMenu?.workspacePath) return;
    const message = gitCommitMessage.trim();
    if (!message) {
      await generateAndFillCommitMessage(gitMenu.workspacePath);
      return;
    }
    const success = await runGitAction(() => gitCommitAll(gitMenu.workspacePath, message), `${gitCopy.commitDone} ${message}`);
    if (success) {
      setShowDiff(false);
      clearGitDiffPreview();
    }
  };

  const handleGenerateCommitMessageClick = async () => {
    if (!gitMenu?.workspacePath) return;
    await generateAndFillCommitMessage(gitMenu.workspacePath);
  };

  const handleTextareaKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void handleGitCommit(event);
    }
  };

  const handleGitPush = async () => {
    if (!gitMenu?.workspacePath || !activeGitStatus) return;
    if (
      !activeGitStatus.upstream &&
      activeGitStatus.hasOrigin &&
      !(await safeConfirmAsync(gitCopy.noOriginPush, { source: "Sidebar", action: "git_push_without_upstream" }))
    ) {
      return;
    }
    const success = await runGitAction(() => gitPushCurrentBranch(gitMenu.workspacePath), gitCopy.pushDone);
    if (success) {
      setShowDiff(false);
      clearGitDiffPreview();
    }
  };

  const handleGitCreateBranch = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!gitMenu?.workspacePath) return;

    const validation = sanitizeBranchName(gitBranchName);
    if (!validation.valid) {
      setGitFeedback({ type: "error", text: validation.error! });
      return;
    }

    await runGitAction(() => gitCreateBranch(gitMenu.workspacePath, gitBranchName.trim()), gitCopy.branchDone);
  };

  const sanitizeBranchName = (name: string): { valid: boolean; error?: string } => {
    const trimmed = name.trim();

    if (!trimmed) {
      return { valid: false, error: config.language === "en" ? "Branch name cannot be empty." : "分支名不能为空。" };
    }

    if (trimmed.length > 255) {
      return { valid: false, error: config.language === "en" ? "Branch name cannot exceed 255 characters." : "分支名不能超过 255 个字符。" };
    }

    if (!/^[a-zA-Z0-9/_-]+$/.test(trimmed)) {
      return { valid: false, error: config.language === "en" ? "Branch name can only contain letters, numbers, hyphens, underscores, and slashes." : "分支名只能包含字母、数字、连字符、下划线和斜杠。" };
    }

    if (trimmed.startsWith("-")) {
      return { valid: false, error: config.language === "en" ? "Branch name cannot start with a hyphen." : "分支名不能以连字符开头。" };
    }

    if (trimmed.includes("..") || trimmed.includes("@{") || trimmed.includes("*") || trimmed.includes("?")) {
      return { valid: false, error: config.language === "en" ? "Branch name contains invalid characters." : "分支名包含非法字符。" };
    }

    return { valid: true };
  };

  const resolveSessionDisplayTitle = (session: any) => {
    const fallback = config.language === "en" ? "New chat" : "新聊天";
    const currentTitle = normalizeConversationDisplayTitle(session?.title || "", 48, "");
    if (currentTitle && !looksLikeReasoningLeakTitle(currentTitle)) {
      return currentTitle;
    }

    const turns = Array.isArray(session?.runtimeSnapshot?.conversationTurns)
      ? session.runtimeSnapshot.conversationTurns
      : [];
    const seedTurn = turns[0] || turns[turns.length - 1] || null;
    return normalizeConversationDisplayTitle(
      seedTurn?.intentSummary || seedTurn?.title || session?.title || "",
      48,
      fallback,
    );
  };

  const resolveSessionRuntimeForFork = (scopeKey: string, session: any) => {
    if (!session) return null;
    if (activeScopeKey === scopeKey && session.id === currentSessionId) {
      return {
        conversationTurns: liveConversationTurns,
        taskFlow: liveTaskFlow,
        isGenerating: liveIsGenerating,
        agentStatus: liveAgentStatus,
        currentTurnId: liveCurrentTurnId,
        activeActionRequest: liveActiveActionRequest,
        workspaceTurnQueue: liveWorkspaceTurnQueue,
        transcriptPartial: liveTranscriptPartial,
      };
    }
    const key = resolveSessionRuntimeKey(scopeKey, session.id);
    return key ? runtimeBySessionKey?.[key] || null : null;
  };

  const commitSessionRename = () => {
    if (!renamingSession || renameCancelledRef.current || renameCommittedRef.current) return;
    renameCommittedRef.current = true;
    const { scopeKey, sessionId, draft } = renamingSession;
    setRenamingSession(null);
    const normalized = normalizeManualSessionTitle(draft);
    if (!normalized) return;
    onRenameSession?.(scopeKey, sessionId, normalized);
  };

  const restoreSessionFocusTarget = (menu: SessionMenuState | null) => {
    if (!menu) return;
    if (menu.anchor.kind === "element") {
      menu.anchor.trigger.focus({ preventScroll: true });
    } else if (menu.anchor.rowEl) {
      menu.anchor.rowEl.focus({ preventScroll: true });
    }
  };

  const validSessionTargetsMap = useMemo(() => {
    const map = new Map<string, SessionDeleteTarget>();
    for (const workspace of workspaceEntries) {
      const { parents } = collaborationGroups(workspace.path, sortSessions(sessionsByWorkspace[workspace.path] || []));
      for (const session of parents) {
        const key = resolveSessionRuntimeKey(workspace.path, session.id);
        if (key) map.set(key, { scopeKey: workspace.path, id: session.id });
      }
    }
    for (const session of sortSessions(globalSessions)) {
      const key = resolveSessionRuntimeKey(GLOBAL_CHAT_KEY, session.id);
      if (key) map.set(key, { scopeKey: GLOBAL_CHAT_KEY, id: session.id });
    }
    return map;
  }, [workspaceEntries, sessionsByWorkspace, globalSessions]);

  useEffect(() => {
    setSelectionState((prev) => {
      if (prev.keys.size === 0 && prev.anchor === null) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const key of prev.keys) {
        if (validSessionTargetsMap.has(key)) next.add(key);
        else changed = true;
      }
      const nextAnchor = prev.anchor && validSessionTargetsMap.has(prev.anchor) ? prev.anchor : null;
      if (nextAnchor !== prev.anchor) changed = true;
      return changed ? { keys: next, anchor: nextAnchor } : prev;
    });
  }, [validSessionTargetsMap]);

  const effectiveSelectedKeys = useMemo(() => {
    const next = new Set<string>();
    for (const key of selectedSessionKeys) {
      if (validSessionTargetsMap.has(key)) next.add(key);
    }
    return next;
  }, [selectedSessionKeys, validSessionTargetsMap]);

  const sortedGlobalSessions = sortSessions(globalSessions);
  const zh = config.language !== "en";
  const searchLabel = zh ? "搜索项目和会话" : "Search projects and chats";
  const query = search.trim().toLowerCase();
  const matchesSession = (session: any) => resolveSessionDisplayTitle(session).toLowerCase().includes(query);

  const projectRows = workspaceEntries.flatMap(workspace => {
    const { parents, groups } = collaborationGroups(workspace.path, sortSessions(sessionsByWorkspace[workspace.path] || []));
    const workspaceName = workspace.name || getWorkspaceName(workspace.path);
    const match = !query || workspaceName.toLowerCase().includes(query);
    const sessions = match ? parents : parents.filter(session =>
      matchesSession(session) || groups.get(session.id)?.some(matchesSession));
    return match || sessions.length ? [{ workspace, workspaceName, sessions, groups }] : [];
  });
  const chats = query ? sortedGlobalSessions.filter(matchesSession) : sortedGlobalSessions;

  const getWorkspaceVisibleSessions = (
    workspacePath: string,
    sessions: any[],
    groups: Map<number, any[]>,
  ) => {
    const isActiveWorkspace = activeScopeKey === workspacePath;
    const activeSessionId = isActiveWorkspace
      ? currentSessionId
      : activeSessionByWorkspace[workspacePath] ?? null;
    const important = (id: number) => {
      const state = sessionStatuses[`${workspacePath}:${id}`];
      return state === "running" || state === "pending_review" || state === "error";
    };
    const recent = query ? sessions : sessions.filter((session, index) =>
      index < RECENT_SESSIONS || (isActiveWorkspace && session.id === activeSessionId)
      || important(session.id) || groups.get(session.id)?.some(member => important(member.id)));
    const hiddenCount = sessions.length - recent.length;
    const allVisible = Boolean(showHistory[workspacePath]);
    return {
      activeSessionId,
      recent,
      hiddenCount,
      allVisible,
      visibleSessions: allVisible ? sessions : recent,
    };
  };

  const orderedVisibleKeys: string[] = [];
  for (const row of projectRows) {
    const isExpanded = Boolean(query) || expandedWorkspaces[row.workspace.path] !== false;
    if (!isExpanded) continue;
    const { visibleSessions } = getWorkspaceVisibleSessions(row.workspace.path, row.sessions, row.groups);
    for (const session of visibleSessions) {
      const key = resolveSessionRuntimeKey(row.workspace.path, session.id);
      if (key) orderedVisibleKeys.push(key);
    }
  }
  for (const session of chats) {
    const key = resolveSessionRuntimeKey(GLOBAL_CHAT_KEY, session.id);
    if (key) orderedVisibleKeys.push(key);
  }

  const toggleSessionSelection = (key: string, shiftKey = false) => {
    if (!key) return;
    const visibleKeysSnapshot = [...orderedVisibleKeys];
    setSelectionState((prev) => {
      const next = new Set(prev.keys);
      const anchor = prev.anchor;
      if (shiftKey && anchor && anchor !== key) {
        const startIdx = visibleKeysSnapshot.indexOf(anchor);
        const endIdx = visibleKeysSnapshot.indexOf(key);
        if (startIdx >= 0 && endIdx >= 0) {
          const [from, to] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
          for (let i = from; i <= to; i++) {
            next.add(visibleKeysSnapshot[i]);
          }
          return { keys: next, anchor: key };
        }
      }
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return { keys: next, anchor: key };
    });
  };

  const toggleKeysBatch = (keys: string[]) => {
    if (keys.length === 0) return;
    const keysSnapshot = [...keys];
    setSelectionState((prev) => {
      const next = new Set(prev.keys);
      const allSelected = keysSnapshot.every((key) => next.has(key));
      if (allSelected) {
        for (const key of keysSnapshot) next.delete(key);
        return {
          keys: next,
          anchor: prev.anchor && next.has(prev.anchor) ? prev.anchor : null,
        };
      }
      for (const key of keysSnapshot) next.add(key);
      return {
        keys: next,
        anchor: keysSnapshot[keysSnapshot.length - 1] ?? prev.anchor,
      };
    });
  };

  const selectedTargets: SessionDeleteTarget[] = [];
  for (const key of effectiveSelectedKeys) {
    const target = validSessionTargetsMap.get(key);
    if (target) selectedTargets.push(target);
  }
  const selectedCount = selectedTargets.length;
  const visibleSelectedCount = orderedVisibleKeys.reduce(
    (count, key) => (effectiveSelectedKeys.has(key) ? count + 1 : count),
    0,
  );
  const allVisibleSelected = orderedVisibleKeys.length > 0 && visibleSelectedCount === orderedVisibleKeys.length;
  const someVisibleSelected = visibleSelectedCount > 0 && !allVisibleSelected;
  const selectModeLabel = zh ? "多选会话" : "Select sessions";
  const exitSelectModeLabel = zh ? "取消" : "Cancel";

  const renderSession = (scopeKey: string, session: any, activeSessionId: number | null,
      toggle?: React.ReactNode, summary?: React.ReactNode) => {
    const isActive = activeScopeKey === scopeKey && session.id === activeSessionId;
    const sessionStatus = sessionStatuses[`${scopeKey}:${session.id}`] || "idle";
    const isRunning = sessionStatus === "running";
    const displayTitle = resolveSessionDisplayTitle(session);
    const isRenaming = renamingSession?.scopeKey === scopeKey && renamingSession?.sessionId === session.id;
    const isMenuOpen = sessionMenu?.scopeKey === scopeKey && sessionMenu?.sessionId === session.id;
    const sessionKey = resolveSessionRuntimeKey(scopeKey, session.id) || "";
    const isSelected = selectionMode && Boolean(sessionKey) && effectiveSelectedKeys.has(sessionKey);
    const moreActionsLabel = config.language === "en"
      ? `More actions for ${displayTitle}`
      : `「${displayTitle}」的更多操作`;
    const forkTooltip = session.forkedFrom
      ? (config.language === "en"
          ? `Forked from "${session.forkedFrom.sourceTitle}"`
          : `分叉自「${session.forkedFrom.sourceTitle}」`)
      : "";
    return (
      <div
        key={session.id}
        data-testid={`session-item-${session.id}`}
        aria-current={isActive ? "page" : undefined}
        data-selected={isSelected ? "true" : undefined}
        tabIndex={isRenaming || selectionMode ? -1 : 0}
        onKeyDown={(event) => {
          if (selectionMode || event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
          event.preventDefault();
          event.currentTarget.click();
        }}
        onClick={(event) => {
          if (isRenaming) return;
          if (selectionMode) {
            event.preventDefault();
            if (sessionKey) toggleSessionSelection(sessionKey, event.shiftKey);
            return;
          }
          setSessionMenu(null);
          onSelectSession?.(scopeKey, session.id);
        }}
        onContextMenu={(event) => {
          if (isRenaming || selectionMode) return;
          event.preventDefault();
          event.stopPropagation();
          setWorkspaceMenu(null);
          setGitMenu(null);
          setSessionMenu({
            scopeKey,
            sessionId: session.id,
            anchor: {
              kind: "point",
              x: event.clientX,
              y: event.clientY,
              rowEl: event.currentTarget,
            },
          });
        }}
        className={`group flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 transition-colors ${
          isActive ? "bg-[#18181b] text-[#ffffff] shadow-sm" : "text-[#e4e4e7] hover:bg-[#18181b]"
        }`}
      >
        {selectionMode && sessionKey && (
          <SelectCheckbox
            testId={`session-select-checkbox-${session.id}`}
            ariaLabel={zh ? `选择「${displayTitle}」` : `Select ${displayTitle}`}
            checked={isSelected}
            onMouseDown={(event) => {
              pendingShiftClickRef.current = event.shiftKey;
            }}
            onClick={(event) => {
              event.stopPropagation();
            }}
            onChange={(event) => {
              const useShift = pendingShiftClickRef.current || Boolean((event.nativeEvent as MouseEvent | undefined)?.shiftKey);
              pendingShiftClickRef.current = false;
              toggleSessionSelection(sessionKey, useShift);
            }}
          />
        )}
        {toggle}
        {(isActive || isRunning) && <SidebarSessionIcon running={isRunning} zh={config.language !== "en"} />}
        <div className="flex min-w-0 flex-1 flex-col">
          {isRenaming ? (
            <input
              ref={renameInputRef}
              type="text"
              data-testid={`session-rename-input-${session.id}`}
              aria-label={config.language === "en" ? "Rename session" : "重命名会话"}
              value={renamingSession.draft}
              onClick={(event) => event.stopPropagation()}
              onChange={(event) => {
                const value = event.target.value;
                setRenamingSession((current) =>
                  current && current.scopeKey === scopeKey && current.sessionId === session.id
                    ? { ...current, draft: value }
                    : current,
                );
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  event.preventDefault();
                  event.stopPropagation();
                  commitSessionRename();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  renameCancelledRef.current = true;
                  setRenamingSession(null);
                }
              }}
              onBlur={() => {
                if (renameCancelledRef.current) {
                  renameCancelledRef.current = false;
                  return;
                }
                commitSessionRename();
              }}
              className="sidebar-session-rename-input w-full min-w-0 rounded px-1.5 py-0.5 outline-none"
            />
          ) : (
            <span className="flex min-w-0 items-center gap-1">
              <span className="sidebar-session-title truncate" title={[displayTitle, formatDate(session.updatedAt || session.date)].filter(Boolean).join(" · ")}>{displayTitle}</span>
              {session.forkedFrom && (
                <span
                  data-testid={`session-fork-badge-${session.id}`}
                  title={forkTooltip}
                  aria-label={forkTooltip}
                  role="img"
                  className="inline-flex shrink-0 items-center text-[var(--surface-text-muted)] opacity-80"
                >
                  <IconFork aria-hidden="true" className="h-3 w-3" />
                </span>
              )}
            </span>
          )}
          {summary && <span className="mt-0.5 flex items-center gap-1 text-[10px] text-[var(--surface-text-muted)]">{summary}</span>}
        </div>
        <span className="flex shrink-0 items-center gap-1 text-[10px] empty:hidden">
            {session.storageStatus === "missing" && (
              <span className="rounded border border-[#7f1d1d] bg-[#2a1010] px-1 text-[#fca5a5]">{missingLabel}</span>
            )}
            {session.recordingDisabled && (
              <span className="rounded border border-[#3f3f46] bg-[#18181b] px-1 text-[#a1a1aa]">
                {config.language === "en" ? "Temporary" : "临时"}
              </span>
            )}
            {!isRunning && sessionStatus !== "idle" && (
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  sessionStatus === "error"
                    ? "bg-[#f87171]"
                    : sessionStatus === "pending_review"
                    ? "bg-[#facc15]"
                    : "bg-[var(--accent)]"
                }`}
                title={sessionStatus}
              />
            )}
        </span>
        {!isRenaming && !selectionMode && (
          <button
            type="button"
            data-testid={`session-menu-trigger-${session.id}`}
            aria-label={moreActionsLabel}
            aria-haspopup="menu"
            aria-expanded={isMenuOpen}
            aria-controls={isMenuOpen ? "sidebar-session-menu" : undefined}
            title={config.language === "en" ? "More actions" : "更多操作"}
            onClick={(event) => {
              event.stopPropagation();
              setWorkspaceMenu(null);
              setGitMenu(null);
              if (isMenuOpen) {
                setSessionMenu(null);
              } else {
                setSessionMenu({
                  scopeKey,
                  sessionId: session.id,
                  anchor: { kind: "element", trigger: event.currentTarget },
                });
              }
            }}
            className={`flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded p-1 text-[#71717a] transition-opacity hover:bg-[#27272a] hover:text-[#e4e4e7] focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)] ${
              isMenuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
            }`}
          >
            <IconEllipsis aria-hidden="true" className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    );
  };

  const surfaceSwitcher = (
    <WorkbenchSurfaceSwitcher zh={config.language !== "en"} canvas={canvasMode}
      triggerRef={surfaceMenuTriggerRef} onSelect={onSelectWorkbenchSurface} />
  );
  if (canvasMode) {
    return (
      <CanvasSidebar
        library={canvasLibrary}
        width={sidebarWidth}
        language={config.language === "en" ? "en" : "zh"}
        activeScope={activeScopeKey}
        activeSessionId={currentSessionId}
        globalScope={GLOBAL_CHAT_KEY}
        workspaces={workspaceEntries.map(workspace => ({
          path: workspace.path,
          name: workspace.name || getWorkspaceName(workspace.path),
          status: workspaceStatuses[workspace.path],
        }))}
        getSessions={scope => (scope === GLOBAL_CHAT_KEY ? sortedGlobalSessions : sortSessions(sessionsByWorkspace[scope] || []))
          .filter(session => !session.collaborationMember)
          .map(session => ({
            id: session.id,
            title: resolveSessionDisplayTitle(session),
            date: formatDate(session.updatedAt || session.date),
            status: sessionStatuses[`${scope}:${session.id}`] || "idle",
          }))}
        isWorkspaceDropActive={isWorkspaceDropActive}
        surfaceSwitcher={surfaceSwitcher}
        onAddWorkspace={onAddWorkspace || onSelectWorkspace}
        onSelectWorkspace={path => onSelectWorkspaceRoot?.(path)}
        onSelectGlobalChat={() => { onOpenGlobalChat?.(); }}
        onCreateSession={onCreateSession}
        onSelectSession={onSelectSession}
        onDeleteSession={onDeleteSession}
        onOpenSkills={config.onOpenSkills}
        onOpenKnowledge={config.onOpenKnowledge}
        onOpenSettings={config.onOpenSettings}
        update={showUpdateButton && onInstallUpdate
          ? { label: updateButtonTitle || updateButtonText, disabled: updateInProgress, install: onInstallUpdate }
          : undefined}
      />
    );
  }

  return (
    <div
      ref={sidebarRef}
      className="sidebar-shell relative z-10 flex shrink-0 flex-col overflow-hidden border-r"
      style={{
        width: `var(--panel-drag-width, ${sidebarWidth}px)`,
        display: collapsed ? "none" : undefined,
        fontSize: normalizeSidebarFontSize(config.sidebarFontSize),
      }}
      data-workbench-panel="sidebar"
      data-drawer={drawer || undefined}
      // React focus events also cover menus portaled outside the sidebar DOM.
      onFocusCapture={() => onFocusWithinChange?.(true)}
      onBlurCapture={() => onFocusWithinChange?.(false)}
      onKeyDown={event => {
        if (selectionMode && event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing &&
            event.currentTarget.contains(event.target as Node)) {
          event.preventDefault();
          event.stopPropagation();
          exitSelectionMode();
          return;
        }
        if (drawer && event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing &&
            event.currentTarget.contains(event.target as Node)) {
          event.stopPropagation();
          onCollapse?.();
        }
      }}
      data-drop-active={isWorkspaceDropActive || undefined}
      data-testid="workspace-sidebar"
    >
      <div className="shrink-0 px-3 select-none">
        <div className="sidebar-topbar flex items-center justify-between" data-tauri-drag-region>
          {surfaceSwitcher}
          <button type="button"
            className={`${panelIconButtonClass} ml-auto ${selectionMode ? "is-active" : ""}`}
            data-testid="sidebar-select-toggle"
            title={selectionMode ? (zh ? "退出多选" : "Exit selection") : selectModeLabel}
            aria-label={selectionMode ? (zh ? "退出多选" : "Exit selection") : selectModeLabel}
            aria-pressed={selectionMode}
            onClick={() => selectionMode ? exitSelectionMode() : enterSelectionMode()}>
            <IconListChecks className="size-4" aria-hidden="true" />
          </button>
          <button type="button" ref={searchTrigger}
            className={`${panelIconButtonClass} ${searchOpen ? "is-active" : ""}`}
            data-testid="sidebar-search-toggle" title={searchLabel} aria-label={searchLabel}
            aria-expanded={searchOpen} aria-controls={searchOpen ? "sidebar-search" : undefined}
            onMouseDown={event => {
              // WebKit blurs an empty search before clicking an unfocused button.
              if (searchOpen) event.preventDefault();
            }}
            onClick={() => searchOpen ? closeSearch(true) : setSearchOpen(true)}>
            <IconSearch className="size-4" aria-hidden="true" />
          </button>
          <button type="button" className={panelIconButtonClass} data-testid="collapse-sidebar"
            title={zh ? "收起侧边栏" : "Collapse sidebar"} aria-label={zh ? "收起侧边栏" : "Collapse sidebar"}
            onClick={onCollapse}>
            <IconSidebar className="size-4" aria-hidden="true" />
          </button>
        </div>
        {searchOpen && <div className="sidebar-search flex items-center gap-2" id="sidebar-search"
          onBlur={event => {
            if (!search && event.relatedTarget !== searchTrigger.current && !event.currentTarget.contains(event.relatedTarget)) closeSearch();
          }}
          onKeyDown={event => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing) {
              event.stopPropagation();
              closeSearch(true);
            }
          }}>
          <input autoFocus className="min-w-0 flex-1 bg-transparent outline-none" aria-label={searchLabel}
            data-testid="sidebar-search" placeholder={searchLabel} value={search}
            onChange={event => setSearch(event.target.value)} />
          <button type="button" aria-label={zh ? "关闭搜索" : "Close search"} onClick={() => closeSearch(true)}>
            <IconClose className="size-3.5" aria-hidden="true" />
          </button>
        </div>}
        {selectionMode && (
          <div className="sidebar-selection-bar" data-testid="sidebar-selection-bar" role="toolbar"
            aria-label={zh ? "批量操作" : "Batch actions"}>
            <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
              <SelectCheckbox
                testId="sidebar-select-all"
                ariaLabel={allVisibleSelected ? (zh ? "取消全选当前列表" : "Deselect visible sessions") : (zh ? "全选当前列表" : "Select all visible sessions")}
                checked={allVisibleSelected}
                indeterminate={someVisibleSelected}
                disabled={orderedVisibleKeys.length === 0}
                onChange={() => toggleKeysBatch(orderedVisibleKeys)}
              />
              <span data-testid="sidebar-selection-count" className="truncate font-medium">
                {zh ? `已选 ${selectedCount} 项` : `${selectedCount} selected`}
              </span>
            </label>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                data-testid="sidebar-batch-delete"
                disabled={selectedCount === 0}
                onClick={() => {
                  if (selectedTargets.length === 0) return;
                  onDeleteSessions?.(selectedTargets, exitSelectionMode);
                }}
                className="flex items-center gap-1 rounded-md bg-[#b91c1c] px-2 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-[#dc2626] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <IconTrash className="size-3.5" aria-hidden="true" />
                <span>{zh ? "删除" : "Delete"}</span>
              </button>
              <button
                type="button"
                data-testid="sidebar-selection-cancel"
                onClick={exitSelectionMode}
                className="rounded-md px-2 py-1 text-[11px] font-medium text-[var(--surface-text-muted)] transition-colors hover:bg-[var(--surface-3)] hover:text-[var(--surface-text-strong)]"
              >
                {exitSelectModeLabel}
              </button>
            </div>
          </div>
        )}
        <div className="mb-2 flex items-center gap-2 font-medium text-[var(--surface-text-muted)] pl-1">
          <span className="mr-auto">{projectsLabel}</span>
          {showUpdateButton && (
            <button
              type="button"
              data-testid="sidebar-update-button"
              onClick={onInstallUpdate}
              disabled={updateInProgress}
              title={updateButtonTitle}
              className={`pointer-events-auto h-6 shrink-0 rounded-full border px-2.5 text-[11px] font-semibold transition-colors disabled:cursor-wait disabled:opacity-80 ${
                updateError
                  ? "border-[#7f1d1d] bg-[#2a1010] text-[#fca5a5] hover:bg-[#3a1414]"
                  : "border-[var(--accent-subtle-border)] bg-[var(--accent-subtle)] text-white hover:bg-[var(--accent)]"
              }`}
            >
              {updateButtonText}
            </button>
          )}
          <button
            type="button"
            onClick={onAddWorkspace || onSelectWorkspace}
            data-testid="sidebar-add-workspace"
            className={`pointer-events-auto grid h-8 w-8 shrink-0 place-items-center rounded-md border transition-colors focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${
              isWorkspaceDropActive
                ? "border-[var(--accent)] bg-[var(--accent-subtle)] theme-text"
                : "border-transparent text-[var(--surface-text)] hover:bg-[var(--surface-3)]"
            }`}
            aria-label={addWorkspaceLabel}
            title={addWorkspaceLabel}
          >
            <IconPlus aria-hidden="true" className="h-[18px] w-[18px]" />
          </button>
        </div>
        {showUpdateButton && updateError && (
          <div className="mb-2 truncate px-1 text-[10px] text-[#f87171]" title={updateError}>{updateError}</div>
        )}
        {isWorkspaceDropActive && (
          <div className="mt-3 rounded-md border border-[var(--accent)] bg-[var(--accent-subtle)] px-3 py-2 text-[11px] text-[#e4e4e7]">
            {dropHint}
          </div>
        )}
      </div>

      <div ref={sidebarSplitContainerRef} className="flex min-h-0 flex-1 flex-col px-2 pb-2">
        <div
          data-testid="sidebar-workspace-list"
          onScroll={handleAutoHideScroll}
          className="auto-hide-scrollbar min-h-[120px] flex-1 overflow-y-auto pr-1"
        >
          <div className="space-y-2">
            {query && !projectRows.length ? (
              <div className="px-3 py-4 text-xs text-[var(--surface-text-muted)]">
                {zh ? "没有匹配的项目会话" : "No matching project chats"}
              </div>
            ) : workspaceEntries.length === 0 ? (
              <div className="mx-1 rounded-lg border border-dashed border-[#27272a] px-3 py-6 text-center text-[11px] leading-relaxed text-[#71717a]">
                {dropHint}
              </div>
            ) : (
              <div className="space-y-1">
                {projectRows.map(({ workspace, workspaceName, sessions, groups }) => {
                  const workspacePath = workspace.path;
                  const isExpanded = Boolean(query) || expandedWorkspaces[workspacePath] !== false;
                  const isActiveWorkspace = activeScopeKey === workspacePath;
                  const { activeSessionId, hiddenCount, allVisible, visibleSessions } = getWorkspaceVisibleSessions(
                    workspacePath,
                    sessions,
                    groups,
                  );
                  const wsVisibleKeys = visibleSessions
                    .map((session) => resolveSessionRuntimeKey(workspacePath, session.id))
                    .filter((key): key is string => Boolean(key));
                  const wsSelectedCount = wsVisibleKeys.reduce(
                    (count, key) => (effectiveSelectedKeys.has(key) ? count + 1 : count),
                    0,
                  );
                  const wsAllSelected = wsVisibleKeys.length > 0 && wsSelectedCount === wsVisibleKeys.length;
                  const wsSomeSelected = wsSelectedCount > 0 && !wsAllSelected;
                  const status = workspaceStatuses[workspacePath] || "idle";
                  const showStatus = status && status !== "idle";
                  const menuOpen = workspaceMenu?.workspacePath === workspacePath;
                  const gitOpen = gitMenu?.workspacePath === workspacePath;

                  return (
                    <div key={workspacePath} className="space-y-0.5">
                      <div
                        data-testid="sidebar-workspace-row"
                        data-active={isActiveWorkspace}
                        className="group flex w-full items-center gap-2 rounded-md px-2 py-2 transition-colors hover:bg-[var(--surface-3)]"
                      >
                        <button
                          type="button"
                          aria-expanded={isExpanded}
                          disabled={Boolean(query)}
                          onClick={() =>
                            setExpandedWorkspaces((prev) => ({ ...prev, [workspacePath]: !isExpanded }))
                          }
                          className="shrink-0 rounded p-0.5 text-[#71717a] hover:text-[#e4e4e7]"
                          title={isExpanded ? (config.language === "en" ? "Collapse" : "折叠") : (config.language === "en" ? "Expand" : "展开")}
                        >
                          {isExpanded ? (
                            <IconChevronDown className="h-3.5 w-3.5" />
                          ) : (
                            <IconChevronRight className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            if (selectionMode) {
                              if (!query) setExpandedWorkspaces((prev) => ({ ...prev, [workspacePath]: !isExpanded }));
                              return;
                            }
                            setExpandedWorkspaces(prev => ({ ...prev, [workspacePath]: true }));
                            onSelectWorkspaceRoot?.(workspacePath);
                          }}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left"
                          title={workspacePath}
                        >
                          <IconFolder
                            data-testid="sidebar-workspace-icon"
                            className={`h-4 w-4 shrink-0 ${isActiveWorkspace ? "theme-text" : "text-[#71717a]"}`}
                          />
                          <span className="sidebar-label truncate font-medium text-[#e4e4e7]">
                            {workspaceName}
                          </span>
                          {workspace.pinned && (
                            <IconPin
                              role="img"
                              aria-label={pinnedLabel}
                              className="h-3 w-3 text-[var(--surface-text-muted)]"
                            />
                          )}
                        </button>
                        {showStatus && (
                          <span className="sidebar-project-state" data-state={status} title={status} />
                        )}
                        {selectionMode && sessions.length > 0 ? (
                          <div className="flex h-7 w-7 shrink-0 items-center justify-center">
                            <SelectCheckbox
                              testId="workspace-select-all"
                              ariaLabel={zh ? `全选「${workspaceName}」可见会话` : `Select visible sessions in ${workspaceName}`}
                              checked={wsAllSelected}
                              indeterminate={wsSomeSelected}
                              onChange={() => {
                                if (!isExpanded) {
                                  setExpandedWorkspaces((prev) => ({ ...prev, [workspacePath]: true }));
                                }
                                toggleKeysBatch(wsVisibleKeys);
                              }}
                            />
                          </div>
                        ) : !selectionMode && (
                        <button
                          type="button"
                          data-testid="sidebar-workspace-more"
                          data-sidebar-git-trigger="true"
                          data-workspace={workspacePath}
                          onClick={(event) => {
                            closeGitMenu(false);
                            const trigger = event.currentTarget;
                            setWorkspaceMenu((current) => current?.workspacePath === workspacePath
                              ? null
                              : { workspacePath, trigger });
                          }}
                          className={`${panelIconButtonClass} ${menuOpen || gitOpen ? "is-active" : ""}`}
                          aria-label={workspaceMoreLabel}
                          aria-haspopup="menu"
                          aria-expanded={menuOpen || gitOpen}
                          aria-controls={menuOpen ? "sidebar-workspace-menu" : gitOpen ? "sidebar-git-popover" : undefined}
                          title={workspaceMoreLabel}
                        >
                          <IconEllipsis aria-hidden="true" className="h-4 w-4" />
                        </button>
                        )}
                      </div>

                      {isExpanded && (
                        <div className="sidebar-project-sessions">
                          {sessions.length === 0 ? (
                            <div className="py-3 text-center text-[0.88em] text-[#71717a]">
                              {t.noConversations || "No conversations yet"}
                            </div>
                          ) : (
                            visibleSessions.map(session => {
                              const members = groups.get(session.id);
                              return members?.length ? <CollaborationGroup key={session.id + ":" + session.planLifecycleEpoch}
                                parent={session} members={members} workspace={workspacePath} zh={config.language !== "en"}
                                selection={previewMember} onSelect={onPreviewMember}
                                renderParent={(toggle, summary) => renderSession(workspacePath, session, activeSessionId, toggle, summary)} />
                                : renderSession(workspacePath, session, activeSessionId);
                            })
                          )}
                          {hiddenCount > 0 && <button type="button" className="sidebar-more-history"
                            data-testid="sidebar-more-history" aria-expanded={Boolean(allVisible)}
                            onClick={() => setShowHistory(prev => ({ ...prev, [workspacePath]: !allVisible }))}>
                            <IconChevronDown aria-hidden="true" className={`size-3 ${allVisible ? "rotate-180" : ""}`} />
                            {allVisible ? (zh ? "收起历史会话" : "Show less")
                              : (zh ? `再显示 ${hiddenCount} 条` : `Show ${hiddenCount} more`)}
                          </button>}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="mt-2 shrink-0 pt-1">
          <div
            hidden={!chats.length}
            role="separator"
            aria-orientation="horizontal"
            aria-label={config.language === "en" ? "Resize chat list height" : "拖动调整聊天列表高度"}
            title={config.language === "en" ? "Drag to resize chat list height (double-click to reset)" : "上下拖动调整聊天列表高度（双击恢复默认）"}
            data-testid="sidebar-chat-resizer"
            onPointerDown={handleStartResizingChatSection}
            onDoubleClick={() => setChatSectionHeight(DEFAULT_SIDEBAR_CHAT_HEIGHT)}
            className={`group -mx-1 mb-2 flex h-3 cursor-row-resize items-center justify-center rounded transition-colors ${
              isResizingChatSection ? "bg-[#27272a]" : "hover:bg-[#18181b]"
            }`}
          >
            <div
              className={`h-[2px] w-10 rounded-full transition-colors ${
                isResizingChatSection ? "bg-[var(--accent)]" : "bg-[var(--surface-border)] group-hover:bg-[var(--surface-text-subtle)]"
              }`}
            />
          </div>
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 px-1">
              <div className="font-medium text-[var(--surface-text-muted)] pl-1">{chatLabel}</div>
              {selectionMode && chats.length > 0 ? (() => {
                const chatKeys = chats
                  .map((session) => resolveSessionRuntimeKey(GLOBAL_CHAT_KEY, session.id))
                  .filter((key): key is string => Boolean(key));
                const chatSelectedCount = chatKeys.reduce(
                  (count, key) => (effectiveSelectedKeys.has(key) ? count + 1 : count),
                  0,
                );
                const chatAllSelected = chatKeys.length > 0 && chatSelectedCount === chatKeys.length;
                const chatSomeSelected = chatSelectedCount > 0 && !chatAllSelected;
                return (
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center">
                    <SelectCheckbox
                      testId="global-chat-select-all"
                      ariaLabel={zh ? "全选可见全局聊天" : "Select visible global chats"}
                      checked={chatAllSelected}
                      indeterminate={chatSomeSelected}
                      onChange={() => toggleKeysBatch(chatKeys)}
                    />
                  </div>
                );
              })() : !selectionMode && (
              <button
                onClick={() => { closeSearch(); onCreateSession?.(GLOBAL_CHAT_KEY); }}
                className={panelIconButtonClass}
                aria-label={zh ? "新建聊天" : "New chat"} title={zh ? "新建聊天" : "New chat"}
              >
                <IconPlus className="size-4" aria-hidden="true" />
              </button>
              )}
            </div>

            <div
              data-testid="sidebar-chat-list"
              role="region"
              aria-label={config.language === "en" ? "Chat sessions" : "聊天会话"}
              onScroll={handleAutoHideScroll}
              className="auto-hide-scrollbar space-y-0.5 overflow-y-auto pr-1"
              style={{ height: chats.length ? `${chatSectionHeight}px` : 0 }}
            >
              {chats.map((session) => renderSession(GLOBAL_CHAT_KEY, session, activeGlobalSessionId))}
            </div>
          </div>
        </div>
      </div>

      <div className="sidebar-footer">
        <button type="button" onClick={config.onOpenSkills} title={t.skills || "Skills"} aria-label={t.skills || "Skills"}>
          <IconZap className="size-4" aria-hidden="true" />
        </button>
        <button type="button" onClick={config.onOpenKnowledge} title={t.knowledge || "Knowledge"} aria-label={t.knowledge || "Knowledge"}>
          <IconBook className="size-4" aria-hidden="true" />
        </button>
        <button type="button" onClick={config.onOpenSettings} title={t.settings || "Settings"} aria-label={t.settings || "Settings"}>
          <IconSettings className="size-4" aria-hidden="true" />
        </button>
      </div>

      {sessionMenu && (() => {
        const menuList = sessionMenu.scopeKey === GLOBAL_CHAT_KEY
          ? globalSessions
          : (sessionsByWorkspace[sessionMenu.scopeKey] || []);
        const menuSession = menuList.find((item: any) => item.id === sessionMenu.sessionId);
        if (!menuSession) return null;
        const menuTitle = resolveSessionDisplayTitle(menuSession);
        const menuRuntime = resolveSessionRuntimeForFork(sessionMenu.scopeKey, menuSession);
        const canFork = hasForkableCompletedTurn(menuSession, menuRuntime);
        const margin = 8;
        const gap = 4;
        const estimatedWidth = Math.min(config.language === "en" ? 196 : 168, window.innerWidth - 2 * margin);
        const estimatedHeight = 156;
        let left = margin;
        let top = margin;
        if (sessionMenu.anchor.kind === "point") {
          left = Math.max(margin, Math.min(sessionMenu.anchor.x, window.innerWidth - estimatedWidth - margin));
          top = sessionMenu.anchor.y + estimatedHeight > window.innerHeight - margin
            ? Math.max(margin, sessionMenu.anchor.y - estimatedHeight)
            : Math.max(margin, sessionMenu.anchor.y);
        } else {
          const rect = sessionMenu.anchor.trigger.getBoundingClientRect();
          left = Math.max(margin, Math.min(rect.right - estimatedWidth, window.innerWidth - estimatedWidth - margin));
          top = rect.bottom + gap + estimatedHeight > window.innerHeight - margin
            ? Math.max(margin, rect.top - estimatedHeight - gap)
            : Math.max(margin, rect.bottom + gap);
        }
        const currentMenu = sessionMenu;
        const closeAndRun = (action: () => void, restoreFocus = true) => {
          setSessionMenu(null);
          if (restoreFocus) restoreSessionFocusTarget(currentMenu);
          action();
        };
        const noCompletedTurnsLabel = config.language === "en" ? "No completed turns yet" : "暂无已完成回合";
        return createPortal(
          <div
            ref={sessionMenuRef}
            id="sidebar-session-menu"
            data-testid="sidebar-session-menu"
            role="menu"
            aria-label={menuTitle}
            className={sidebarMenuSurface}
            style={{ width: estimatedWidth, left, top }}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === "Escape" || event.key === "Tab") {
                if (event.key === "Escape") event.preventDefault();
                event.stopPropagation();
                setSessionMenu(null);
                restoreSessionFocusTarget(currentMenu);
                return;
              }
              const items = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
              );
              if (items.length === 0) return;
              const index = items.indexOf(document.activeElement as HTMLButtonElement);
              const nextIndex = event.key === "Home" ? 0
                : event.key === "End" ? items.length - 1
                : event.key === "ArrowDown" ? (index + 1) % items.length
                : event.key === "ArrowUp" ? (index - 1 + items.length) % items.length
                : null;
              if (nextIndex === null) return;
              event.preventDefault();
              items[nextIndex]?.focus();
            }}
          >
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              data-testid={`session-fork-${menuSession.id}`}
              disabled={!canFork || isForkingSession}
              title={!canFork ? noCompletedTurnsLabel : undefined}
              className={sidebarMenuItem}
              onClick={() => closeAndRun(() => onForkSession?.(currentMenu.scopeKey, menuSession.id))}
            >
              <IconFork aria-hidden="true" className="h-4 w-4 shrink-0" />
              <span>{config.language === "en" ? "Fork Conversation" : "分叉会话"}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              data-testid={`session-rename-${menuSession.id}`}
              className={sidebarMenuItem}
              onClick={() => closeAndRun(() => {
                setRenamingSession({
                  scopeKey: currentMenu.scopeKey,
                  sessionId: menuSession.id,
                  draft: menuTitle,
                });
              }, false)}
            >
              <IconEdit aria-hidden="true" className="h-4 w-4 shrink-0" />
              <span>{config.language === "en" ? "Rename" : "重命名"}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              data-testid={`session-select-${menuSession.id}`}
              className={sidebarMenuItem}
              onClick={() => closeAndRun(() => {
                const key = resolveSessionRuntimeKey(currentMenu.scopeKey, menuSession.id);
                enterSelectionMode(key ? [key] : []);
              }, false)}
            >
              <IconListChecks aria-hidden="true" className="h-4 w-4 shrink-0" />
              <span>{config.language === "en" ? "Select Sessions" : "多选会话"}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              data-testid={`session-delete-${menuSession.id}`}
              className={`${sidebarMenuItem} sidebar-menu-danger`}
              onClick={() => closeAndRun(() => onDeleteSession?.(currentMenu.scopeKey, menuSession.id))}
            >
              <IconTrash aria-hidden="true" className="h-4 w-4 shrink-0" />
              <span>{config.language === "en" ? "Delete Session" : "删除会话"}</span>
            </button>
          </div>,
          document.body,
        );
      })()}

      {workspaceMenu && workspaceMenuEntry && (() => {
        const anchor = workspaceMenu.trigger.getBoundingClientRect();
        const margin = 8;
        const gap = 4;
        const width = Math.min(config.language === "en" ? 208 : 184, window.innerWidth - 2 * margin);
        const left = Math.max(margin, Math.min(anchor.right - width, window.innerWidth - width - margin));
        const git = gitStatuses[workspaceMenuEntry.path];
        const placeAbove = window.innerHeight - anchor.bottom < 244 && anchor.top > window.innerHeight - anchor.bottom;
        const workspaceParentSessions = collaborationGroups(
          workspaceMenuEntry.path,
          sortSessions(sessionsByWorkspace[workspaceMenuEntry.path] || []),
        ).parents;
        const select = (action: () => void) => {
          setWorkspaceMenu(null);
          workspaceMenu.trigger.focus({ preventScroll: true });
          action();
        };
        return createPortal(
          <div
            ref={workspaceMenuRef}
            id="sidebar-workspace-menu"
            data-testid="sidebar-workspace-menu"
            role="menu"
            aria-label={workspaceMenuEntry.name}
            className={sidebarMenuSurface}
            style={{
              width,
              left,
              ...(placeAbove ? { bottom: window.innerHeight - anchor.top + gap } : { top: anchor.bottom + gap }),
            }}
            onBlur={(event) => {
              if (!event.relatedTarget || event.relatedTarget === workspaceMenu.trigger) return;
              if (!event.currentTarget.contains(event.relatedTarget)) setWorkspaceMenu(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape" || event.key === "Tab") {
                if (event.key === "Escape") event.preventDefault();
                setWorkspaceMenu(null);
                workspaceMenu.trigger.focus({ preventScroll: true });
                return;
              }
              const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)'));
              const index = items.indexOf(document.activeElement as HTMLElement);
              const nextIndex = event.key === "Home" ? 0
                : event.key === "End" ? items.length - 1
                : event.key === "ArrowDown" ? (index + 1) % items.length
                : event.key === "ArrowUp" ? (index - 1 + items.length) % items.length
                : null;
              if (nextIndex === null) return;
              event.preventDefault();
              items[nextIndex]?.focus();
            }}
          >
            <button type="button" role="menuitem" tabIndex={-1} className={sidebarMenuItem}
              data-testid="workspace-new-session"
              onClick={() => select(() => {
                closeSearch();
                setExpandedWorkspaces(prev => ({ ...prev, [workspaceMenuEntry.path]: true }));
                onCreateSession(workspaceMenuEntry.path);
              })}>
              <IconPlus aria-hidden="true" className="h-4 w-4" />
              {zh ? "新建会话" : "New session"}
            </button>
            {git?.isRepo && (
              <button type="button" role="menuitem" tabIndex={-1} className={sidebarMenuItem}
                data-testid="sidebar-git-button" aria-haspopup="dialog" disabled={!git.gitAvailable}
                title={git.gitAvailable ? gitCopy.title : gitCopy.installGit}
                onClick={() => select(() => openGitMenu(workspaceMenu.trigger, workspaceMenuEntry.path))}>
                <IconGitBranch aria-hidden="true" className="h-4 w-4" />
                <span>Git</span>
                <span className="ml-auto truncate text-xs text-[var(--surface-text-muted)]">{git.branch}</span>
                <IconChevronRight className="size-3.5 text-[var(--surface-text-muted)]" aria-hidden="true" />
              </button>
            )}
            <button type="button" role="menuitem" tabIndex={-1} className={sidebarMenuItem}
              onClick={() => select(() => onSetWorkspacePinned(workspaceMenuEntry.path, !workspaceMenuEntry.pinned))}>
              <IconPin aria-hidden="true" className="h-4 w-4" />
              {workspaceMenuEntry.pinned
                ? (config.language === "en" ? "Unpin" : "取消置顶")
                : (config.language === "en" ? "Pin" : "置顶")}
            </button>
            <div role="separator" className="mx-2 my-1 h-px bg-[var(--surface-border-soft)]" />
            <button type="button" role="menuitem" tabIndex={-1} className={sidebarMenuItem}
              onClick={() => select(() => onRemoveWorkspaceEntry(workspaceMenuEntry.path))}>
              <IconFolderMinus aria-hidden="true" className="h-4 w-4" />
              {config.language === "en" ? "Remove from Workspace" : "从工作区移除"}
            </button>
            <button type="button" role="menuitem" tabIndex={-1} className={sidebarMenuItem}
              data-testid="workspace-select-sessions"
              disabled={workspaceParentSessions.length === 0}
              onClick={() => select(() => {
                setExpandedWorkspaces((prev) => ({ ...prev, [workspaceMenuEntry.path]: true }));
                setShowHistory((prev) => ({ ...prev, [workspaceMenuEntry.path]: true }));
                enterSelectionMode();
              })}>
              <IconListChecks aria-hidden="true" className="h-4 w-4" />
              {config.language === "en" ? "Select Sessions" : "多选会话"}
            </button>
            <button type="button" role="menuitem" tabIndex={-1} className={`${sidebarMenuItem} sidebar-menu-danger`}
              onClick={() => select(() => onClearWorkspaceSessions(workspaceMenuEntry.path))}>
              <IconTrash aria-hidden="true" className="h-4 w-4" />
              {config.language === "en" ? "Clear All Sessions" : "清空所有会话"}
            </button>
          </div>,
          document.body,
        );
      })()}

      {gitMenu && typeof document !== "undefined" && (() => {
        const isEn = config.language === "en";
        const ahead = activeGitStatus?.ahead ?? 0;
        const behind = activeGitStatus?.behind ?? 0;
        const conflictedFiles = activeGitStatus?.conflictedFiles ?? 0;
        const changedFiles = activeGitStatus?.changedFiles ?? 0;
        const statusUnavailable = Boolean(
          activeGitStatus?.error || !activeGitStatus?.gitAvailable || !activeGitStatus?.isRepo,
        );
        const projectName = workspaceEntries.find(entry => entry.path === gitMenu.workspacePath)?.name || getWorkspaceName(gitMenu.workspacePath);
        const refresh = isEn ? "Refresh Git status" : "刷新 Git 状态";
        const updated = gitMenuCachedTime && !statusUnavailable
          ? `${isEn ? "Updated" : "更新于"} ${new Date(gitMenuCachedTime).toLocaleTimeString()}`
          : "";
        const summaryStatus = activeGitLoading
          ? { tone: "is-accent", label: isEn ? "Loading" : "加载中" }
          : statusUnavailable
            ? { tone: "is-error", label: isEn ? "Unavailable" : "异常" }
            : conflictedFiles > 0
              ? { tone: "is-error", label: isEn ? "Conflicts" : "冲突" }
              : activeGitStatus?.clean
                ? { tone: "is-success", label: gitCopy.clean }
                : { tone: "is-warning", label: isEn ? `${changedFiles} changed` : `${changedFiles} 项更改` };

        return createPortal((
          <div
            ref={gitMenuRef}
            id="sidebar-git-popover"
            tabIndex={-1}
            role="dialog"
            aria-modal="false"
            aria-label={gitCopy.title}
            data-testid="sidebar-git-menu"
            className={`${sidebarMenuSurface} sidebar-git-popover`}
            style={{ left: `${gitMenu.left}px`, top: `${gitMenu.top}px`, maxHeight: `${gitMenu.maxHeight}px` }}
            onClick={(event) => event.stopPropagation()}
          >
            <header className="git-popover-header">
              <div className="git-popover-heading">
                <IconGitBranch className="h-4 w-4 shrink-0 text-[var(--git-accent)]" aria-hidden="true" />
                <span className="git-popover-title">{gitCopy.title}</span>
                <span className="git-popover-project" title={gitMenu.workspacePath}>{projectName}</span>
              </div>
              <div className="git-popover-header-actions">
                <button
                  type="button"
                  onClick={() => void refreshGitStatus(gitMenu.workspacePath, true)}
                  disabled={activeGitLoading}
                  className={panelIconButtonClass}
                  title={updated ? `${refresh} · ${updated}` : refresh}
                  aria-label={refresh}
                >
                  <IconRefresh className={`h-3.5 w-3.5 ${activeGitLoading ? "animate-spin" : ""}`} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => closeGitMenu(true)}
                  className={panelIconButtonClass}
                  title={isEn ? "Close" : "关闭"}
                  aria-label={isEn ? "Close Git menu" : "关闭 Git 菜单"}
                >
                  <IconClose className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </header>

            <div className="git-popover-body">
              <section className="git-popover-branches" aria-label={gitCopy.branch}>
                <div className="git-popover-row">
                  <span className="git-popover-row-label">{gitCopy.branch}</span>
                  <span className="git-popover-row-value is-strong">
                    <span className="git-popover-branch-text" title={activeGitStatus?.branch || ""}>
                      {activeGitStatus?.branch || "HEAD"}
                    </span>
                    {ahead > 0 && <span className="git-popover-badge is-ahead">↑{ahead}</span>}
                    {behind > 0 && <span className="git-popover-badge is-behind">↓{behind}</span>}
                  </span>
                </div>
                <div className="git-popover-row">
                  <span className="git-popover-row-label">{gitCopy.upstream}</span>
                  <span className="git-popover-row-value">
                    <span className="git-popover-branch-text" title={activeGitStatus?.upstream || ""}>
                      {activeGitStatus?.upstream || gitCopy.noUpstream}
                    </span>
                  </span>
                </div>
              </section>

              <section className="git-popover-changes" aria-label={gitCopy.changed}>
                <button
                  type="button"
                  data-testid="sidebar-git-summary-button"
                  onClick={handleSummaryDiffClick}
                  className="git-popover-summary-btn"
                >
                  <span className={`git-popover-status ${summaryStatus.tone}`}>{summaryStatus.label}</span>
                  <div className="git-popover-summary-right">
                    <span className="git-popover-diff-stats">
                      <span className="is-added">+{activeGitStatus?.insertions ?? 0}</span>
                      <span className="is-deleted">-{activeGitStatus?.deletions ?? 0}</span>
                    </span>
                    <IconChevronRight className="git-popover-chevron h-3.5 w-3.5" aria-hidden="true" />
                  </div>
                </button>
                <div className="git-popover-metrics">
                  <div className="git-popover-metric">
                    <span>{gitCopy.staged}</span>
                    <span className="git-popover-metric-val">{activeGitStatus?.stagedFiles ?? 0}</span>
                  </div>
                  <div className="git-popover-metric">
                    <span>{gitCopy.unstaged}</span>
                    <span className="git-popover-metric-val">{activeGitStatus?.unstagedFiles ?? 0}</span>
                  </div>
                  <div className="git-popover-metric">
                    <span>{gitCopy.untracked}</span>
                    <span className="git-popover-metric-val">{activeGitStatus?.untrackedFiles ?? 0}</span>
                  </div>
                  <div className="git-popover-metric">
                    <span>{gitCopy.conflicts}</span>
                    <span className={`git-popover-metric-val ${conflictedFiles > 0 ? "is-danger" : ""}`}>{conflictedFiles}</span>
                  </div>
                </div>
              </section>

              {statusUnavailable && (
                <div className="git-popover-notice is-error" role="alert">
                  {activeGitStatus?.error || (!activeGitStatus?.gitAvailable ? gitCopy.installGit : gitCopy.noRepo)}
                </div>
              )}

              {gitFeedback && (
                <div
                  className={`git-popover-notice ${
                    gitFeedback.type === "success"
                      ? "is-success"
                      : gitFeedback.type === "warning"
                        ? "is-warning"
                        : "is-error"
                  }`}
                  role={gitFeedback.type === "error" ? "alert" : "status"}
                >
                  {gitFeedback.text}
                </div>
              )}

              <section className="git-popover-actions" aria-label={isEn ? "Actions" : "操作"}>
                <div>
                  <button
                    type="button"
                    disabled={gitOperationsDisabled || activeGitStatus?.clean || conflictedFiles > 0}
                    aria-expanded={gitActionMode === "commit"}
                    onClick={() => {
                      setGitActionMode((mode) => (mode === "commit" ? null : "commit"));
                      setGitFeedback(null);
                    }}
                    className={`${sidebarMenuItem} git-popover-action ${gitActionMode === "commit" ? "is-selected" : ""}`}
                  >
                    <span className="git-popover-action-label">
                      <IconGitCommit className="h-4 w-4" aria-hidden="true" />
                      {gitCopy.commit}
                    </span>
                    <IconChevronRight className="git-popover-action-chevron h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  {gitActionMode === "commit" && (
                    <form onSubmit={handleGitCommit} className="git-popover-form">
                      <textarea
                        ref={commitTextareaRef}
                        autoFocus
                        value={gitCommitMessage}
                        onChange={(event) => setGitCommitMessage(event.target.value)}
                        onKeyDown={handleTextareaKeyDown}
                        rows={3}
                        className="git-popover-field"
                        aria-label={gitCopy.commitPlaceholder}
                        placeholder={gitCopy.autoCommitPlaceholder}
                      />
                      <div className="git-popover-form-footer">
                        <button
                          type="button"
                          disabled={gitOperationsDisabled || generatingCommitMessage}
                          onClick={handleGenerateCommitMessageClick}
                          className="git-popover-btn"
                          title={gitCopy.aiGenerate}
                        >
                          <IconZap className={`h-3 w-3 ${generatingCommitMessage ? "animate-pulse" : ""}`} aria-hidden="true" />
                          <span>{generatingCommitMessage ? gitCopy.generating : gitCopy.aiGenerate}</span>
                        </button>
                        <div className="git-popover-form-actions">
                          <button type="button" onClick={() => setGitActionMode(null)} className="git-popover-btn">
                            {gitCopy.cancel}
                          </button>
                          <button type="submit" disabled={gitActionBusy || generatingCommitMessage} className="git-popover-btn is-primary">
                            {gitCopy.confirm}
                          </button>
                        </div>
                      </div>
                    </form>
                  )}
                </div>

                <div>
                  <button
                    type="button"
                    disabled={gitOperationsDisabled}
                    onClick={handleGitPush}
                    className={`${sidebarMenuItem} git-popover-action`}
                  >
                    <span className="git-popover-action-label">
                      <IconGitPush className="h-4 w-4" aria-hidden="true" />
                      {gitCopy.push}
                    </span>
                  </button>
                </div>

                <div>
                  <button
                    type="button"
                    disabled={gitOperationsDisabled}
                    aria-expanded={gitActionMode === "branch"}
                    onClick={() => {
                      setGitActionMode((mode) => (mode === "branch" ? null : "branch"));
                      setGitFeedback(null);
                    }}
                    className={`${sidebarMenuItem} git-popover-action ${gitActionMode === "branch" ? "is-selected" : ""}`}
                  >
                    <span className="git-popover-action-label">
                      <IconGitBranch className="h-4 w-4" aria-hidden="true" />
                      {gitCopy.createBranch}
                    </span>
                    <IconChevronRight className="git-popover-action-chevron h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  {gitActionMode === "branch" && (
                    <form onSubmit={handleGitCreateBranch} className="git-popover-form">
                      <input
                        autoFocus
                        value={gitBranchName}
                        onChange={(event) => setGitBranchName(event.target.value)}
                        className="git-popover-field"
                        aria-label={gitCopy.createBranch}
                        placeholder={gitCopy.branchPlaceholder}
                      />
                      <div className="git-popover-form-actions justify-end">
                        <button type="button" onClick={() => setGitActionMode(null)} className="git-popover-btn">
                          {gitCopy.cancel}
                        </button>
                        <button type="submit" disabled={gitActionBusy} className="git-popover-btn is-primary">
                          {gitCopy.confirm}
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              </section>
            </div>
          </div>
        ), document.body);
      })()}

      {!drawer && <div
        onMouseDown={onStartResizing}
        className="absolute right-0 top-0 z-20 h-full w-1 cursor-col-resize group"
        style={{ marginRight: "-0.5px" }}
      >
        <div className="h-full w-full bg-transparent transition-colors group-hover:bg-[#3f3f46]" />
      </div>}
    </div>
  );
}
