// @ts-nocheck
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconFolder,
  IconFolderOpen,
} from "./Icons";
import { getWorkspaceFileIcon } from "./workspaceFileIcon";
import { listDirectory, type FileNode } from "../lib/ipc";
import { beginWorkspaceFileDrag, endWorkspaceFileDrag } from "../lib/workspaceFileDrag";
import { useAppStore } from "../store/useAppStore";
import { useEffectiveThemeMode } from "./useThemePalette";
import { shouldHideWorkspaceEntry } from "../utils/fsUtils";

interface WorkspaceTreePanelProps {
  currentWorkspace: string;
  language: "zh" | "en";
  width?: number;
  embedded?: boolean;
  refreshToken?: number;
  onClose?: () => void;
  onOpenFile?: (path: string) => void | Promise<void>;
  onStartResizing?: (e: React.MouseEvent) => void;
}

const treeIconClass = "h-3.5 w-3.5 shrink-0";
const folderIconByName = {
  assets: "text-[#f59e0b]",
  components: "text-[#38bdf8]",
  docs: "text-[#86d9a3]",
  lib: "text-[#38bdf8]",
  public: "text-[#f59e0b]",
  scripts: "text-[#38bdf8]",
  src: "text-[#38bdf8]",
  "src-tauri": "text-[#f97316]",
  store: "text-[#38bdf8]",
  tests: "text-[#fbbf24]",
  utils: "text-[#38bdf8]",
};

function getWorkspaceTreeIcon(node: FileNode, isExpanded: boolean) {
  if (node.is_dir) {
    return {
      icon: isExpanded ? IconFolderOpen : IconFolder,
      className: folderIconByName[node.name.toLowerCase()] || "theme-text",
    };
  }
  return getWorkspaceFileIcon(node.name);
}

export default function WorkspaceTreePanel({
  currentWorkspace,
  language,
  width = 320,
  embedded = false,
  refreshToken = 0,
  onClose,
  onOpenFile,
  onStartResizing,
}: WorkspaceTreePanelProps) {
  const storeOpenFileViewer = useAppStore((s) => s.openFileViewer);
  useEffect(() => endWorkspaceFileDrag, [currentWorkspace]);
  const deletePersistedPlanFiles = useAppStore((s) => s.deletePersistedPlanFiles);
  const deleteBrowserValidationArtifacts = useAppStore((s) => s.deleteBrowserValidationArtifacts);
  const workspaceContentVersion = useAppStore((s) => s.workspaceContentVersion);
  const themeMode = useEffectiveThemeMode();
  const [treeNodesByPath, setTreeNodesByPath] = useState<Record<string, FileNode[]>>({});
  const [expandedPaths, setExpandedPaths] = useState<Record<string, boolean>>({});
  const [loadingPaths, setLoadingPaths] = useState<Record<string, boolean>>({});
  const [fileTreeError, setFileTreeError] = useState("");
  const [planCleanupByWorkspace, setPlanCleanupByWorkspace] = useState<Record<string, "pending" | "failed" | "protected">>({});
  const planCleanup = planCleanupByWorkspace[currentWorkspace];
  const treeNodesRef = useRef<Record<string, FileNode[]>>({});
  const loadingPathsRef = useRef<Record<string, boolean>>({});
  const loadDirectoryNodesRef = useRef<(path: string, options?: { force?: boolean }) => Promise<void>>(async () => {});
  const previousWorkspaceContentVersionRef = useRef<number | null>(null);
  const previousRefreshTokenRef = useRef(refreshToken);

  const workspaceName = useMemo(() => {
    if (!currentWorkspace) return "";
    return currentWorkspace.split("/").filter(Boolean).pop() || currentWorkspace;
  }, [currentWorkspace]);

  const copy = useMemo(() => ({
    title: language === "en" ? "Files" : "文件",
    subtitle: language === "en" ? "Workspace tree" : "工作区文件树",
    loading: language === "en" ? "Loading..." : "加载中...",
    error: language === "en" ? "Failed to load file tree." : "加载文件树失败。",
    empty: language === "en" ? "No files to display." : "暂无可显示文件。",
    refresh: language === "en" ? "Refresh" : "刷新",
    clearPlans: language === "en" ? "Clear Plans" : "清理计划文件",
    clearingPlans: language === "en" ? "Clearing plan files…" : "正在清理计划文件…",
    clearPlansFailed: language === "en" ? "Could not clear plan files. Please retry." : "清理计划文件失败，请重试。",
    clearPlansProtected: language === "en" ? "Active executing plan files were skipped." : "当前有正在执行的计划任务，对应计划文件已跳过清理。",
    clearBrowserValidation: language === "en" ? "Clear Validation Shots" : "清理验证截图",
    close: language === "en" ? "Close file tree" : "关闭文件树",
  }), [language]);
  const isBlackTheme = themeMode === "black";

  useEffect(() => {
    treeNodesRef.current = treeNodesByPath;
  }, [treeNodesByPath]);

  useEffect(() => {
    loadingPathsRef.current = loadingPaths;
  }, [loadingPaths]);

  const loadDirectoryNodes = useCallback(async (path: string, options?: { force?: boolean }) => {
    if (!path) return;
    if (loadingPathsRef.current[path]) return;
    if (!options?.force && treeNodesRef.current[path]) return;

    setLoadingPaths((prev) => ({ ...prev, [path]: true }));
    setFileTreeError("");

    try {
      const nodes = await listDirectory(path, currentWorkspace);
      const visibleNodes = nodes.filter((node) => !shouldHideWorkspaceEntry(node.name, node.is_dir));
      const sorted = [...visibleNodes].sort((a, b) => {
        if (a.is_dir && !b.is_dir) return -1;
        if (!a.is_dir && b.is_dir) return 1;
        return a.name.localeCompare(b.name);
      });
      setTreeNodesByPath((prev) => ({ ...prev, [path]: sorted }));
    } catch {
      setTreeNodesByPath((prev) => {
        if (!(path in prev)) return prev;
        const next = { ...prev };
        delete next[path];
        return next;
      });
      setExpandedPaths((prev) => {
        if (!(path in prev)) return prev;
        const next = { ...prev };
        delete next[path];
        return next;
      });
      if (path === currentWorkspace) {
        setFileTreeError(copy.error);
      }
    } finally {
      setLoadingPaths((prev) => ({ ...prev, [path]: false }));
    }
  }, [copy.error, currentWorkspace]);

  useEffect(() => {
    loadDirectoryNodesRef.current = loadDirectoryNodes;
  }, [loadDirectoryNodes]);

  const refreshLoadedDirectories = useCallback(async () => {
    if (!currentWorkspace) return;
    const loadedPaths = Object.keys(treeNodesRef.current);
    const pathsToReload = loadedPaths.length > 0 ? loadedPaths : [currentWorkspace];
    await Promise.all(pathsToReload.map((path) => loadDirectoryNodesRef.current(path, { force: true })));
  }, [currentWorkspace]);

  useEffect(() => {
    treeNodesRef.current = {};
    setTreeNodesByPath({});
    setExpandedPaths(currentWorkspace ? { [currentWorkspace]: true } : {});
    setLoadingPaths({});
    setFileTreeError("");
    previousWorkspaceContentVersionRef.current = workspaceContentVersion;
  }, [currentWorkspace]);

  useEffect(() => {
    if (!currentWorkspace) return;
    void loadDirectoryNodesRef.current(currentWorkspace, { force: true });
  }, [currentWorkspace]);

  useEffect(() => {
    if (!currentWorkspace) return;
    if (previousWorkspaceContentVersionRef.current === workspaceContentVersion) return;
    previousWorkspaceContentVersionRef.current = workspaceContentVersion;
    const timer = window.setTimeout(() => {
      void refreshLoadedDirectories();
    }, 250);
    return () => window.clearTimeout(timer);
  }, [currentWorkspace, refreshLoadedDirectories, workspaceContentVersion]);

  useEffect(() => {
    if (previousRefreshTokenRef.current === refreshToken) return;
    previousRefreshTokenRef.current = refreshToken;
    if (!currentWorkspace) return;
    void refreshLoadedDirectories();
  }, [currentWorkspace, refreshLoadedDirectories, refreshToken]);

  const handleTogglePath = useCallback(async (node: FileNode) => {
    if (!node.is_dir) return;
    const next = !expandedPaths[node.path];
    setExpandedPaths((prev) => ({ ...prev, [node.path]: next }));
    if (next && !treeNodesRef.current[node.path]) {
      await loadDirectoryNodes(node.path);
    }
  }, [expandedPaths, loadDirectoryNodes]);

  const openWorkspaceFile = useCallback(async (path: string) => {
    if (onOpenFile) {
      await onOpenFile(path);
      return;
    }
    await storeOpenFileViewer(path, currentWorkspace);
  }, [currentWorkspace, onOpenFile, storeOpenFileViewer]);

  const handleClearPlanFiles = async () => {
    if (!currentWorkspace || planCleanup === "pending") return;
    setPlanCleanupByWorkspace((previous) => ({ ...previous, [currentWorkspace]: "pending" }));
    try {
      const result = await deletePersistedPlanFiles();
      await refreshLoadedDirectories();
      const hasProtectedPlans = !!result && result.protectedPlanFiles > 0;
      setPlanCleanupByWorkspace((previous) => {
        const next = { ...previous };
        if (hasProtectedPlans) {
          next[currentWorkspace] = "protected";
        } else {
          delete next[currentWorkspace];
        }
        return next;
      });
    } catch {
      setPlanCleanupByWorkspace((previous) => ({ ...previous, [currentWorkspace]: "failed" }));
    }
  };

  const renderTree = useCallback((path: string, depth = 0) => {
    const nodes = treeNodesByPath[path] || [];
    return nodes.map((node) => {
      const isExpanded = !!expandedPaths[node.path];
      const isLoading = !!loadingPaths[node.path];
      const iconMeta = getWorkspaceTreeIcon(node, isExpanded);
      const TreeIcon = iconMeta.icon;

      return (
        <div key={node.path}>
          <button
            draggable={!node.is_dir}
            onDragStart={event => {
              if (node.is_dir) { event.preventDefault(); return; }
              beginWorkspaceFileDrag(event.dataTransfer, currentWorkspace, node.path);
            }}
            onDragEnd={endWorkspaceFileDrag}
            onClick={() => {
              if (node.is_dir) {
                void handleTogglePath(node);
                return;
              }
              void openWorkspaceFile(node.path);
            }}
            className="flex w-full items-center gap-2 rounded-[7px] px-2 py-1.5 text-left text-[12px] text-[var(--surface-text)] transition-colors hover:bg-[var(--surface-3)] hover:text-[var(--surface-text-strong)]"
            style={{ paddingLeft: `${10 + depth * 14}px` }}
            title={node.path}
          >
            {node.is_dir ? (
              isExpanded ? (
                <IconChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--surface-text-subtle)]" />
              ) : (
                <IconChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--surface-text-subtle)]" />
              )
            ) : (
              <span className="h-3.5 w-3.5 shrink-0" />
            )}
            <TreeIcon className={`${treeIconClass} ${iconMeta.className}`} />
            <span className="min-w-0 truncate font-mono">{node.name}</span>
            {isLoading && <span className="ml-auto text-[10px] text-[var(--surface-text-subtle)]">{copy.loading}</span>}
          </button>
          {node.is_dir && isExpanded && renderTree(node.path, depth + 1)}
        </div>
      );
    });
  }, [copy.loading, currentWorkspace, expandedPaths, handleTogglePath, loadingPaths, openWorkspaceFile, treeNodesByPath]);

  return (
    <div
      className={embedded
        ? "relative flex h-full min-w-0 flex-col bg-transparent text-[var(--surface-text)]"
        : `workbench-panel-shell relative z-10 flex shrink-0 flex-col border-r ${
          isBlackTheme ? "backdrop-blur-xl backdrop-saturate-150" : ""
        }`
      }
      style={embedded ? undefined : { width: `${width}px` }}
    >
      {!embedded && (
      <header className="workbench-panel-header">
        <IconFolder aria-hidden="true" className="workbench-panel-header-icon" />
        <h2 className="workbench-panel-header-title">{copy.title}</h2>
        {workspaceName && (
          <span className="workbench-panel-header-meta" title={currentWorkspace || undefined}>
            {workspaceName}
          </span>
        )}
        {onClose && (
          <div className="workbench-panel-header-actions">
            <button
              type="button"
              onClick={onClose}
              className="workbench-panel-icon-button"
              title={copy.close}
              aria-label={copy.close}
            >
              <IconClose aria-hidden="true" className="h-4 w-4" />
            </button>
          </div>
        )}
      </header>
      )}

      {!embedded && (
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--surface-border-soft)] px-3 py-2">
        <button
          type="button"
          onClick={() => void refreshLoadedDirectories()}
          className="workbench-panel-chip-button"
        >
          {copy.refresh}
        </button>
        <button
          data-testid="workspace-clear-plan-files-button"
          type="button"
          onClick={() => void handleClearPlanFiles()}
          disabled={!currentWorkspace || planCleanup === "pending"}
          className="workbench-panel-chip-button"
        >
          {planCleanup === "pending" ? copy.clearingPlans : copy.clearPlans}
        </button>
        <button
          type="button"
          onClick={() => void deleteBrowserValidationArtifacts()}
          className="workbench-panel-chip-button"
        >
          {copy.clearBrowserValidation}
        </button>
      </div>
      )}

      {!embedded && planCleanup === "failed" && (
        <p role="alert" className="workbench-panel-banner" data-tone="danger">
          {copy.clearPlansFailed}
        </p>
      )}
      {!embedded && planCleanup === "protected" && (
        <p role="status" data-testid="workspace-clear-plan-files-notice" className="workbench-panel-banner" data-tone="warning">
          {copy.clearPlansProtected}
        </p>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {!currentWorkspace ? (
          <div className="px-3 py-3 text-[12px] text-[var(--surface-text-muted)]">{copy.empty}</div>
        ) : fileTreeError ? (
          <div className="px-3 py-3 text-[12px]" style={{ color: themeMode === "light" ? "rgb(190, 18, 60)" : "rgb(244, 135, 113)" }}>{fileTreeError}</div>
        ) : loadingPaths[currentWorkspace] && !treeNodesByPath[currentWorkspace] ? (
          <div className="px-3 py-3 text-[12px] text-[var(--surface-text-muted)]">{copy.loading}</div>
        ) : (
          renderTree(currentWorkspace)
        )}
      </div>

      {!embedded && onStartResizing && (
        <div
          onMouseDown={onStartResizing}
          className="absolute right-0 top-0 z-20 h-full w-1 cursor-col-resize group"
          style={{ marginRight: "-0.5px" }}
        >
          <div className="h-full w-full bg-transparent transition-colors group-hover:bg-[#3f3f46]" />
        </div>
      )}
    </div>
  );
}
