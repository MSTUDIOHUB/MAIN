import {
  Background, BackgroundVariant, Handle, MarkerType, NodeResizer, Position, ReactFlow,
  ReactFlowProvider, applyNodeChanges, getViewportForBounds, useReactFlow, useViewport,
  type AriaLabelConfig, type Connection, type Edge, type EdgeChange, type Node,
  type NodeChange, type NodeProps, type Rect, type Viewport, type XYPosition,
} from "@xyflow/react";
import {
  createContext, lazy, Suspense, memo, useCallback, useContext, useEffect, useId, useLayoutEffect,
  useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type ReactNode,
} from "react";
import { createDefaultAppConfig } from "../../lib/appConfig";
import type { AppConfig } from "../../lib/appTypes";
import {
  addCanvasConnections, addCanvasEdge, addCanvasVisualEdge, canConnectCanvasNodes, canvasFileTitle, canvasRelativeFilePath,
  createAssetNode, createCanvasBoard, createCanvasNodeId, createDefaultTableNode, createDefaultToolNode,
  createWebNode, duplicateCanvasNode, getCanvasIncomingNodes, isMarkdownBindingPath,
  removeCanvasNodes, updateCanvasNode,
  type CanvasAssetMeta, type CanvasAssetNode, type CanvasBoard, type CanvasDraftRequest, type CanvasFileNode, type CanvasFileRange,
  type CanvasNode, type CanvasNoteNode, type CanvasPoint, type CanvasTableColumn, type CanvasTableNode,
  type CanvasTableRow, type CanvasToolNode,
  type CanvasWebNode,
} from "../../lib/canvasBoard";
import { reloadNoteFromWorkspaceFile, syncNoteToWorkspaceFile } from "../../lib/canvasNoteSync";
import { VisualizeWidget } from "./VisualizeWidget";
import { boundedVisualState, widgetSummary, type VisualState } from "../../lib/visualize";
import { parseCanvasDocument } from "../../lib/canvasAnswerMarkdown";
import { pinnedAnswerIds, type CanvasAnswerTarget } from "../../lib/canvasAnswer";
import { resolveWorkspaceFileDrag, WORKSPACE_FILE_MIME } from "../../lib/workspaceFileDrag";
import CanvasAnswerView from "./CanvasAnswerView";
import CanvasAnswerNavigation from "./CanvasAnswerNavigation";
import ComputeNodeCard from "./ComputeNodeCard";
import { isHouseView } from "../../lib/canvasModelNodes";
import { ModelCard } from "./model/ModelCard";
import { ModelProvider, ModelDock, type ModelDialog } from "./model/ModelContext";
import { ModelEditor } from "./model/ModelEditor";
import { ModelNext, ModelStart } from "./model/ModelPalette";
import { modelCardSize, type PositionModel } from "../../lib/canvasModelEdit";
import ComputePalette, { EditComputeNode } from "./ComputePalette";
import { evaluateCanvas, isLocalNode, localNames, type LocalFrame, type LocalNode, type LocalGraph } from "../../lib/canvasCompute";
import { appendExperiment, defaultLocalNode, expandedRouteIds, expandedStructureIds, importLabel, readImpact, readStructure, reviewTemplate } from "../../lib/canvasExperiments";
import { inferStructureSliceRange, withStructure, type StructureDomain, type StructureSnapshot } from "../../lib/canvasStructure";
import { readFile } from "../../lib/ipc";
import { isImpactPath } from "../../lib/canvasImpact";
import type { ImportRoute } from "./CanvasImpactPanel";
import CanvasFocusButton, { type FocusProps } from "./CanvasFocusButton";
import { buildVisualEdges, visualEdgeTypes } from "./CanvasVisualEdge";
import MermaidBlock from "../MermaidBlock";
import {
  collectUpstreamNodesInOrder, computeCanvasNodeInputHash, estimateUpstreamBudgets,
  getStaleCanvasNodeIds, isCanvasNodeStale, planDownstreamExecution,
  type CanvasUpstreamBudgetSummary,
} from "../../lib/canvasGraph";
import {
  canvasRunResultToPatch, runCanvasNodeGeneration,
  type CanvasNodePatch,
} from "../../lib/canvasRunner";
import {
  fetchCanvasWebPage, ingestCanvasAssetBytes, ingestCanvasAssetFile,
  promoteCanvasAssetToWorkspace, readCanvasImage, type CanvasAssetContent,
} from "../../lib/canvasStorage";
import {
  reloadTableFromWorkspaceFile, syncTableToWorkspaceFile, tableToCsv, tableToJson,
} from "../../lib/canvasTable";
import { runCanvasToolNode, type CanvasToolRunResult } from "../../lib/canvasToolRunner";
import {
  discoverMcpTools, getMcpToolOrigin, getMcpToolRemoteName, isStdioServerApproved,
  registerStdioMcpServers, type MCPServer, type MCPTool,
} from "../../lib/mcpClient";
import {
  IconCalculate, IconCube, IconRelations, IconStructure, IconCanvas, IconCheck, IconChevronDown, IconClose, IconConversation, IconEdit, IconExpand, IconExternalLink, IconFile, IconFileCode, IconFolder,
  IconFileTable, IconFileText, IconGlobe, IconImageIcon, IconPlus, IconRefresh, IconSave,
  IconStop, IconTool, IconTrash, IconConnector, IconMinus, IconNote, IconPan, IconPaperclip, IconTableGrid,
} from "../Icons";
import MarkdownRenderer from "../MarkdownRenderer";
import { useEffectiveThemeMode } from "../useThemePalette";
import { CanvasLaunchMark, IconBrush } from "./art/ArtIcons";
import AssetNodeCard, { CanvasAssetImage, formatAssetBytes, loadCachedAssetContent } from "./AssetNodeCard";
import CanvasContextMenu, {
  type CanvasContextMenuAction, type CanvasContextMenuTarget,
} from "./CanvasContextMenu";
import NodePromptBar, { type UpstreamNodeRef } from "./NodePromptBar";
import TableNodeCard from "./TableNodeCard";
import ToolNodeCard, {
  isValidProjectRelativePath, matchToolsForMcpServer, resolveMcpServerUrl,
} from "./ToolNodeCard";
import WebNodeCard, { openExternalWebUrl } from "./WebNodeCard";
import "@xyflow/react/dist/style.css";
import "./CanvasWorkspace.css";

const ArtStudio = lazy(() => import("./art/ArtStudio"));

export interface CanvasWorkspaceProps extends FocusProps {
  answerTarget: CanvasAnswerTarget | null;
  documentId?: string;
  scopeName: string;
  loading: boolean;
  isDraft: boolean;
  onOpenDraft: (target: CanvasAnswerTarget, layout?: readonly CanvasPoint[]) => void;
  onOpenLibrary: () => void;
  sessionTitle: string;
  filesVisible: boolean;
  onToggleFiles: () => void;
  editingDraft: boolean;
  onShowPreview: () => void;
  onReturnToReply: () => void;
  onDraftAnswer: (snapshot: string, options?: { images?: CanvasDraftRequest["images"]; returnToChat?: boolean }) => void;
  board: CanvasBoard | null;
  boardName: string;
  workspace?: string;
  config?: AppConfig;
  language: "zh" | "en";
  canImportFiles: boolean;
  saving: boolean;
  error: string | null;
  onRetry: () => void;
  onChange: (update: (board: CanvasBoard) => CanvasBoard) => void;
  onImportFiles: (purpose?: "dependency") => Promise<string[]>;
  onImportExternalAssets?: () => Promise<CanvasAssetMeta[]>;
  onPreviewFile: (path: string, line?: number) => void;
  onDraftFromNote: (nodeId: string) => void;
  onDraftFromNodes?: (nodeIds: string[]) => void;
  onHandOffToChat?: (payload: { prompt: string; filePaths?: string[]; append?: boolean }) => void;
  mcpServers?: MCPServer[];
  mcpDiscoveredTools?: MCPTool[];
  onOpenMcpSettings?: () => void;
}

const labels = {
  zh: {
    canvas: "画布", newNote: "新建笔记", newTable: "新建表格", newTool: "新建外部工具", addAsset: "导入素材",
    addWeb: "添加网页", addFiles: "添加文件", title: "标题",
    note: "笔记", file: "项目文件", table: "表格", asset: "素材", web: "网页", tool: "外部工具",
    noteTitle: "未命名笔记", tableDefaultTitle: "表格", toolDefaultTitle: "外部工具", noBody: "点击输入笔记内容…",
    noteBodyPlaceholder: "输入笔记内容（支持 Markdown）…", doubleClickRename: "双击重命名",
    toolServerRequired: "请先为外部工具节点选择 MCP 服务。",
    emptyTitle: "从这里开始创作", emptyDescription: "选择工具，或将文件拖到画布上。",
    emptyGlobalDescription: "创建笔记或表格，添加网页与外部素材，或把对话回复加入画布。",
    select: "选择", edit: "编辑", rename: "重命名", preview: "预览", close: "关闭",
    openFile: "预览文件", draft: "根据引用起草", markdown: "Markdown 正文", save: "保存",
    cancel: "取消", retry: "重试", saving: "正在保存…", saved: "已保存",
    loading: "正在加载画布…", loadFailed: "画布加载失败", saveFailed: "画布暂未保存",
    loadingFiles: "正在添加文件…", loadingAssets: "正在导入素材…", fileError: "无法添加项目文件",
    actionError: "操作失败", connect: "连接到", connectNode: "连接到节点",
    chooseNote: "选择要关联的笔记", chooseTarget: "选择目标节点", connectSelected: "建立关联", connectAnySelected: "建立关联",
    noTarget: "所选文件已关联到所有笔记。", noAnyTarget: "没有可连接的目标节点。",
    linkedFiles: "关联文件", linkedSources: "上游引用", noLinks: "没有关联的文件",
    unlinkFile: (title: string) => `移除「${title}」的关联`,
    remove: "移除所选", removeLink: "移除所选关联", zoomIn: "放大", zoomOut: "缩小",
    fit: "适应画布", hand: "平移模式", emptyMarkdown: "暂无正文",
    linkedCount: (count: number) => `${count} 个关联文件`,
    linkedSourcesCount: (count: number) => `${count} 个上游引用`,
    selectedCount: (count: number) => `已选 ${count} 项`,
    addWebTitle: "添加网页链接", editWebTitle: "编辑网页链接", urlLabel: "网页链接", add: "添加",
    invalidUrl: "请输入有效的 http 或 https 网页链接。",
    bindTableTitle: "绑定项目文件", bindPathLabel: "项目相对路径", bindFormatLabel: "文件格式",
    invalidRelativePath: "请输入有效的项目相对路径（不能以 / 或盘符开头，也不能包含 . 或 ..）。",
    bindSave: "绑定", bindAndSync: "绑定并写入", unbind: "解除绑定",
    expandPromptTitle: "编辑提示词", saveAndRun: "保存并运行",
    promoteTitle: "转存到项目目录", promotePathLabel: "目标相对路径", overwrite: "覆盖已有文件",
    promoteAction: "转存", abort: "中止",
    cascadeProgress: (done: number, total: number, title: string) =>
      `级联运行中 (${done}/${total})${title ? ` · ${title}` : ""}`,
    generating: "AI 正在生成…",
    addRow: "+ 行", addCol: "+ 列", colDefault: (idx: number) => `列 ${idx}`,
  },
  en: {
    canvas: "Canvas", newNote: "New note", newTable: "New table", newTool: "New external tool", addAsset: "Add asset",
    addWeb: "Add web", addFiles: "Add files", title: "Title",
    note: "Note", file: "Project file", table: "Table", asset: "Asset", web: "Web page", tool: "External Tool",
    noteTitle: "Untitled note", tableDefaultTitle: "Table", toolDefaultTitle: "External Tool", noBody: "Click to write note…",
    noteBodyPlaceholder: "Write note content (Markdown)…", doubleClickRename: "Double-click to rename",
    toolServerRequired: "Select an MCP server for this tool node first.",
    emptyTitle: "Your canvas is empty", emptyDescription: "Drag files here from the Files panel or select Create canvas draft in an answer preview.",
    emptyGlobalDescription: "Create a note or table, add web links or external assets, or add a reply from chat.",
    select: "Select", edit: "Edit", rename: "Rename", preview: "Preview", close: "Close",
    openFile: "Preview file", draft: "Draft from references", markdown: "Markdown body", save: "Save",
    cancel: "Cancel", retry: "Retry", saving: "Saving…", saved: "Saved",
    loading: "Loading canvas…", loadFailed: "Could not load the canvas", saveFailed: "Canvas has unsaved changes",
    loadingFiles: "Adding files…", loadingAssets: "Importing assets…", fileError: "Could not add project files",
    actionError: "Action failed", connect: "Link to note", connectNode: "Link to node",
    chooseNote: "Choose a note to link", chooseTarget: "Choose target node", connectSelected: "Link files", connectAnySelected: "Link",
    noTarget: "The selected files are already linked to every note.", noAnyTarget: "No valid target nodes available.",
    linkedFiles: "Linked files", linkedSources: "Linked sources", noLinks: "No linked files",
    unlinkFile: (title: string) => `Remove link to ${title}`,
    remove: "Remove selected items", removeLink: "Remove selected links", zoomIn: "Zoom in", zoomOut: "Zoom out",
    fit: "Fit canvas", hand: "Pan mode", emptyMarkdown: "No text yet",
    linkedCount: (count: number) => `${count} linked ${count === 1 ? "file" : "files"}`,
    linkedSourcesCount: (count: number) => `${count} linked sources`,
    selectedCount: (count: number) => `${count} selected`,
    addWebTitle: "Add web link", editWebTitle: "Edit web link", urlLabel: "URL", add: "Add",
    invalidUrl: "Enter a valid http or https URL.",
    bindTableTitle: "Bind workspace file", bindPathLabel: "Workspace-relative path", bindFormatLabel: "Format",
    invalidRelativePath: "Enter a valid project-relative path (no leading slash, drive prefix, control characters, or . / .. segments).",
    bindSave: "Bind", bindAndSync: "Bind & sync", unbind: "Unbind",
    expandPromptTitle: "Edit prompt", saveAndRun: "Save & run",
    promoteTitle: "Save to project", promotePathLabel: "Relative path in project", overwrite: "Overwrite existing file",
    promoteAction: "Save", abort: "Abort",
    cascadeProgress: (done: number, total: number, title: string) =>
      `Running cascade (${done}/${total})${title ? ` · ${title}` : ""}`,
    generating: "Generating…",
    addRow: "+ Row", addCol: "+ Column", colDefault: (idx: number) => `Col ${idx}`,
  },
};

type Copy = typeof labels.en;

type NodeUndoSnapshot =
  | { kind: "table"; title: string; columns: CanvasTableColumn[]; rows: CanvasTableRow[] }
  | { kind: "note"; title: string; markdown: string }
  | { kind: "tool"; title: string; lastOutput?: string; lastRunAt?: number; lastError?: string };

interface FlowNodeData extends Record<string, unknown> {
  frame?: LocalFrame;
  node: CanvasNode;
  linkedCount: number;
  allLinksAreFiles: boolean;
  upstreamNodes: UpstreamNodeRef[];
  hasDownstream: boolean;
  stale: boolean;
  staleDownstreamCount: number;
  budget?: CanvasUpstreamBudgetSummary;
  running: boolean;
  streamPreview?: string;
  canUndo: boolean;
}

type FlowNode = Node<FlowNodeData, "canvas-card">;

type Modal =
  | { type: "compute"; position?: XYPosition }
  | { type: "edit-compute"; node: LocalNode }
  | { type: "edit"; node: CanvasNode | null; position?: XYPosition }
  | { type: "connect"; sourceIds: string[]; mode: "files-to-note" | "any-to-node" }
  | { type: "links"; noteId: string }
  | { type: "web"; node: CanvasWebNode | null; position?: XYPosition }
  | { type: "bind-table"; nodeId: string }
  | { type: "bind-note"; nodeId: string }
  | { type: "visual-edge"; sourceId: string; targetId: string }
  | { type: "expand-table"; nodeId: string }
  | { type: "expand-prompt"; nodeId: string }
  | { type: "preview-asset"; node: CanvasAssetNode; content: CanvasAssetContent | null }
  | { type: "preview-web"; node: CanvasWebNode }
  | { type: "promote-asset"; nodeId: string };

interface ContextMenuState {
  x: number;
  y: number;
  target: CanvasContextMenuTarget;
}

interface CascadeProgressState {
  total: number;
  completed: number;
  currentNodeId: string | null;
  currentTitle: string;
}

type LoadedCanvasProps = CanvasWorkspaceProps & {
  board: CanvasBoard;
  location: CanvasAnswerTarget | null;
};

const CARD_WIDTH = 256;
const NOTE_DEFAULT_WIDTH = 280;
const NOTE_DEFAULT_HEIGHT = 180;
const TABLE_DEFAULT_WIDTH = 420;
const TABLE_DEFAULT_HEIGHT = 260;
const TOOL_DEFAULT_WIDTH = 340;
const TOOL_DEFAULT_HEIGHT = 230;
const CARD_GAP = 34;
const ROW_HEIGHT = 160;
const SECONDARY_PAN_BUTTONS = [1];
const VIEWPORT_EPSILON = 0.5;
const ZOOM_EPSILON = 0.001;
function screenshotViewport(bounds: Rect, width: number, height: number): Viewport {
  // Match .canvas-inspector[data-kind="note"] before it opens. Allow for the
  // fixed-width prompt extending past a scaled note and the dock at the bottom.
  const inspector = width > 830 ? Math.min(340, Math.max(260, width * .23)) : 0;
  const top = 24, bottom = 84;
  // Start long lists at the top instead of shrinking every row to fit.
  // At 75% the row gap still accommodates the prompt. Fit canvas shows all.
  const visibleHeight = Math.max(1, height - top - bottom) / .75;
  return getViewportForBounds({ ...bounds, height: Math.min(bounds.height, visibleHeight) },
    width, height, .25, 1.08, {
      left: "20px", right: `${inspector ? inspector + 60 : 20}px`, top: `${top}px`, bottom: `${bottom}px`,
    });
}

function sameViewport(a: Viewport, b: Viewport) {
  return Math.abs(a.x - b.x) < VIEWPORT_EPSILON && Math.abs(a.y - b.y) < VIEWPORT_EPSILON &&
    Math.abs(a.zoom - b.zoom) < ZOOM_EPSILON;
}
const DEFAULT_IMPORT_ASSETS = async (): Promise<CanvasAssetMeta[]> => [];

const GRAPH_LABELS_ZH: Partial<AriaLabelConfig> = {
  "node.a11yDescription.default": "按回车键或空格选中节点，按 Delete 键移除，或按 Esc 键取消选择。",
  "node.a11yDescription.keyboardDisabled": "按回车键或空格选中节点。选中后可以用方向键移动，按 Delete 键移除，或按 Esc 键取消选择。",
  "node.a11yDescription.ariaLiveMessage": ({ x, y }) => `已移动节点，位置为 ${x}、${y}。`,
  "edge.a11yDescription.default": "按回车键或空格选中连线，按 Delete 键移除，或按 Esc 键取消选择。",
};

const fileImageCache = new Map<string, string | null>();
const fileImagePending = new Map<string, Promise<string | null>>();

function isCanvasImagePath(path: string): boolean {
  return /\.(png|jpe?g)$/i.test(path);
}

function loadCachedFileImage(workspace: string, path: string): Promise<string | null> {
  const key = `${workspace}\0${path}`;
  if (fileImageCache.has(key)) return Promise.resolve(fileImageCache.get(key) ?? null);
  const inflight = fileImagePending.get(key);
  if (inflight) return inflight;
  const promise = readCanvasImage(workspace, path)
    .then(dataUrl => {
      fileImageCache.set(key, dataUrl);
      fileImagePending.delete(key);
      return dataUrl;
    })
    .catch(() => {
      fileImageCache.set(key, null);
      fileImagePending.delete(key);
      return null;
    });
  fileImagePending.set(key, promise);
  return promise;
}

function downloadTextFile(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function slugifyFilename(title: string, fallback: string): string {
  const cleaned = title.trim().replace(/[\\/:*?"<>|]+/g, "-").replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return cleaned || fallback;
}

function normalizeUrlInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function validateWebUrl(raw: string): string | null {
  const candidate = normalizeUrlInput(raw);
  if (!candidate || /[\x00-\x1f\x7f]/.test(candidate)) return null;
  try {
    const parsed = new URL(candidate);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) return null;
    return candidate;
  } catch {
    return null;
  }
}

function fileUriToPath(uri: string): string | null {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "file:") return null;
    let decoded = decodeURIComponent(parsed.pathname);
    if (/^\/[a-z]:/i.test(decoded)) decoded = decoded.slice(1);
    return decoded;
  } catch {
    return null;
  }
}

interface CardActionsValue {
  copy: Copy;
  language: "zh" | "en";
  workspace: string;
  config: AppConfig;
  canImportFiles: boolean;
  onSelect: (id: string) => void;
  onEdit: (node: CanvasNode) => void;
  onPreview: (path: string, line?: number) => void;
  onAnalyze: (path: string) => void;
  onStructure: (path: string, domain?: StructureDomain) => void;
  onExpandStructure: (diagram: CanvasBoard) => void;
  onAddZeroCheck: (nodeId: string) => void;
  onExpandRoute: (route: ImportRoute) => void;
  startScanId?: string;
  onDraft: (id: string) => void;
  onViewLinks: (id: string) => void;
  onUpdateNode: (id: string, patch: Partial<CanvasNode>) => void;
  onResizeNode: (id: string, width: number, height: number) => void;
  onPromptChange: (id: string, prompt: string) => void;
  onModelChange: (id: string, modelRef: string) => void;
  onRunAi: (id: string) => void;
  onAbortAi: (id: string) => void;
  onCascadeFromBar: (id: string) => void;
  onCascadeStale: (id: string) => void;
  onUndoAi: (id: string) => void;
  onBindNote: (id: string) => void;
  onSyncNote: (id: string) => void;
  onReloadNote: (id: string) => void;
  onHandOffToChat?: (payload: { prompt: string; filePaths?: string[]; append?: boolean }) => void;
  onPinStructureSlice?: (req: { nodeId: string; path: string; title: string; focus: number; method?: string; snapshot: StructureSnapshot }) => void;
  onOpenMarkdownAsNote?: (req: { nodeId: string; path: string; title: string }) => void;
  onExportTableJson: (id: string) => void;
  onExportTableCsv: (id: string) => void;
  onBindTable: (id: string) => void;
  onSyncTable: (id: string) => void;
  onReloadTable: (id: string) => void;
  onExpandTable: (id: string) => void;
  onExpandPrompt: (id: string) => void;
  onPreviewAsset: (node: CanvasAssetNode, content: CanvasAssetContent | null) => void;
  onOpenArt: (id: string) => void;
  onPromoteAsset: (id: string) => void;
  onRefreshWeb: (id: string) => void;
  onEditWebUrl: (node: CanvasWebNode) => void;
  onPreviewWeb: (node: CanvasWebNode) => void;
  mcpServers: MCPServer[];
  discoveredTools: MCPTool[];
  onOpenMcpSettings?: () => void;
  onToolsDiscovered: (server: MCPServer, tools: MCPTool[]) => void;
  autoEditNoteId: string | null;
  onConsumeAutoEdit: (id: string) => void;
}

const CardActions = createContext<CardActionsValue | null>(null);

function ActionButton({ label, onClick, children, pressed }: {
  label: string;
  onClick: () => void;
  children: ReactNode;
  pressed?: boolean;
}) {
  return (
    <button type="button" className="canvas-icon-button nodrag nopan nokey" aria-label={label} title={label} aria-pressed={pressed}
      onClick={event => { event.stopPropagation(); onClick(); }}>
      {children}
    </button>
  );
}

const FileCard = memo(function FileCard({
  node,
  selected,
  actions,
}: {
  node: CanvasFileNode;
  selected: boolean;
  actions: CardActionsValue;
}) {
  const { copy, workspace, onSelect, onEdit, onPreview } = actions;
  const isImage = Boolean(workspace) && isCanvasImagePath(node.path);
  const [thumbUrl, setThumbUrl] = useState<string | null>(() =>
    isImage ? (fileImageCache.get(`${workspace}\0${node.path}`) ?? null) : null,
  );

  useEffect(() => {
    if (!isImage) {
      setThumbUrl(null);
      return;
    }
    let active = true;
    void loadCachedFileImage(workspace, node.path).then(url => {
      if (active) setThumbUrl(url);
    });
    return () => { active = false; };
  }, [isImage, workspace, node.path]);

  const title = `${copy.rename} ${node.title}`;
  const code = (node.referenceLine !== undefined || node.range !== undefined) && /\.(cs|gd|ts|tsx|js|jsx|mjs|cjs)$/i.test(node.path);
  const split = node.path.lastIndexOf("/") + 1;
  const openLine = node.range?.startLine ?? node.referenceLine;
  return (
    <article
      className="canvas-card canvas-file-card"
      data-testid="canvas-file-card"
      data-canvas-node={node.id}
      data-selected={selected}
      onDoubleClick={() => onPreview(node.path, openLine)}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} className="canvas-handle-visual-only" aria-hidden="true" />
      <Handle type="source" position={Position.Right} aria-hidden="true" />
      <div className="canvas-card-heading">
        <span className="canvas-card-icon" title={copy.file} aria-hidden="true">
          {isImage
            ? <IconImageIcon className="canvas-glyph" aria-hidden="true" />
            : code ? <IconFileCode className="canvas-glyph" aria-hidden="true" />
            : <IconFile className="canvas-glyph" aria-hidden="true" />}
        </span>
        <h3 title={node.title}>{node.title}</h3>
        <span onDoubleClick={event => event.stopPropagation()}>
          <ActionButton label={`${copy.select} ${node.title}`} pressed={selected} onClick={() => onSelect(node.id)}>
            {selected ? <IconCheck className="canvas-glyph" aria-hidden="true" /> : <span className="canvas-check-outline" aria-hidden="true" />}
          </ActionButton>
        </span>
      </div>
      {thumbUrl && (
        <div className="canvas-file-thumb-wrap">
          <img className="canvas-file-thumb" src={thumbUrl} alt={node.title} draggable={false} />
        </div>
      )}
      {code ? <p className="canvas-file-path canvas-code-path" title={`${node.path}${openLine ? `:${openLine}` : ""}`}>
        {split > 0 && <span dir="rtl"><bdi dir="ltr">{node.path.slice(0, split)}</bdi></span>}
        <span><span>{node.path.slice(split)}</span>{openLine && <b>:{openLine}</b>}</span>
      </p> : <p className="canvas-file-path" title={node.path}>{node.path}{openLine && `:${openLine}`}</p>}
      {node.range && (
        <span className="canvas-file-range-badge" data-testid="canvas-file-range-badge" title={node.range.symbol || undefined}>
          L{node.range.startLine}-{node.range.endLine}{node.range.symbol ? ` · ${node.range.symbol}` : ""}
        </span>
      )}
      <div className="canvas-card-actions" onDoubleClick={event => event.stopPropagation()}>
        <ActionButton label={title} onClick={() => onEdit(node)}><IconEdit className="canvas-glyph" aria-hidden="true" /></ActionButton>
        {/\.(cs|asmdef)$/.test(node.path) && <ActionButton label={actions.language === "zh" ? "查看代码结构" : "Explore code structure"}
          onClick={() => actions.onStructure(node.path)}><IconStructure className="canvas-glyph" /></ActionButton>}
        {/\.(?:gd|tscn)$/i.test(node.path) && <ActionButton label={actions.language === "zh" ? "查看 GDScript 图谱" : "Explore GDScript map"}
          onClick={() => actions.onStructure(node.path, "gdscript")}><IconStructure className="canvas-glyph" /></ActionButton>}
        {/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(node.path) && <ActionButton label={actions.language === "zh" ? "查看 TS/JS 图谱" : "Explore TS/JS map"}
          onClick={() => actions.onStructure(node.path, "typescript")}><IconStructure className="canvas-glyph" /></ActionButton>}
        {/\.(?:md|markdown)$/i.test(node.path) && <ActionButton label={actions.language === "zh" ? "查看文档图谱" : "Explore doc map"}
          onClick={() => actions.onStructure(node.path, "markdown")}><IconStructure className="canvas-glyph" /></ActionButton>}
        {isImpactPath(node.path) && <ActionButton label={actions.language === "zh" ? "分析依赖" : "Analyze dependencies"}
          onClick={() => actions.onAnalyze(node.path)}><IconRelations className="canvas-glyph" /></ActionButton>}
        <ActionButton label={`${copy.openFile} ${node.title}`} onClick={() => onPreview(node.path, openLine)}>
          <IconExternalLink className="canvas-glyph" aria-hidden="true" />
        </ActionButton>
      </div>
    </article>
  );
});

// Generated receipts repeat the card title as their first Markdown heading.
// The card keeps its editable title, the inspector keeps the rendered heading.
function matchingNoteHeadingLength(note: CanvasNoteNode): number {
  const heading = /^#{1,6}[ \t]+([^\r\n]+)(?:\r?\n|$)/.exec(note.markdown);
  return heading?.[1].trim() === note.title ? heading[0].length : 0;
}

function NoteMarkdown({ content, fontSize }: { content: string; fontSize: AppConfig["chatFontSize"] }) {
  return (
    <div className="canvas-note-markdown">
      <MarkdownRenderer content={content} baseFontSize={Math.min(20, Math.max(10, Number(fontSize) || 13))}
        linkWorkspaceFiles renderImages={false} />
    </div>
  );
}

const NoteCard = memo(function NoteCard({
  node,
  data,
  selected,
  actions,
}: {
  node: CanvasNoteNode;
  data: FlowNodeData;
  selected: boolean;
  actions: CardActionsValue;
}) {
  const {
    copy, language, config, canImportFiles, onSelect, onEdit, onDraft, onViewLinks, onUpdateNode, onResizeNode,
    onPromptChange, onModelChange, onRunAi, onAbortAi, onCascadeFromBar, onCascadeStale, onUndoAi, onExpandPrompt,
    onSyncNote, onReloadNote, autoEditNoteId, onConsumeAutoEdit,
  } = actions;
  const { linkedCount, allLinksAreFiles, upstreamNodes, hasDownstream, stale, staleDownstreamCount, budget, running, streamPreview, canUndo } = data;
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(node.title);
  const [editingBody, setEditingBody] = useState(false);
  const bodyInputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!editingTitle) setTitleDraft(node.title);
  }, [node.title, editingTitle]);

  useEffect(() => {
    if (autoEditNoteId !== node.id) return;
    setEditingBody(true);
    onConsumeAutoEdit(node.id);
    requestAnimationFrame(() => {
      bodyInputRef.current?.focus();
    });
  }, [autoEditNoteId, node.id, onConsumeAutoEdit]);

  useEffect(() => {
    if (!editingBody) return;
    const frame = requestAnimationFrame(() => {
      bodyInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [editingBody]);

  const commitTitle = () => {
    const next = titleDraft.trim();
    setEditingTitle(false);
    if (next && next !== node.title) onUpdateNode(node.id, { title: next });
  };

  const title = `${copy.edit} ${node.title}`;
  const displayBody = running
    ? (streamPreview?.trim() || copy.generating)
    : node.markdown.trim();
  const hasWidget = !!node.visualizeState;
  const widget = useMemo(() => {
    if (!hasWidget || running || editingBody) return;
    const { blocks, markdown } = parseCanvasDocument(displayBody, language);
    const first = blocks[0];
    if (blocks.length === 1 && !markdown.trim() && (first.view === "chart" || first.view === "visual")) return first;
  }, [hasWidget, displayBody, language, running, editingBody]);
  const savedWidget = widget && { ...widget, title: node.title, state: boundedVisualState(node.visualizeState) };
  // Opening a board or scrolling a preview into view may recompute values. Only
  // user interactions should dirty the document, even for random simulations.
  const readout = useRef<{ source: typeof widget; saved: VisualState | undefined; values: VisualState } | null>(null);

  return (
    <>
      <NodeResizer
        isVisible={selected}
        minWidth={240}
        minHeight={140}
        lineClassName="canvas-resizer-line"
        handleClassName="canvas-resizer-handle"
        onResizeEnd={(_event, params) => onResizeNode(node.id, Math.round(params.width), Math.round(params.height))}
      />
      <article
        className="canvas-card canvas-note-card"
        data-testid="canvas-note-card"
        data-canvas-node={node.id}
        data-selected={selected}
        data-running={running}
      >
        <Handle type="target" position={Position.Left} aria-hidden="true" />
        <Handle type="source" position={Position.Right} aria-hidden="true" />
        <div className="canvas-card-heading">
          <span className="canvas-card-icon" title={copy.note} aria-hidden="true">
            <IconFileText className="canvas-glyph" aria-hidden="true" />
          </span>
          {editingTitle ? (
            <input
              type="text"
              data-testid="canvas-note-title-input"
              className="canvas-inline-title nodrag nopan nokey"
              value={titleDraft}
              autoFocus
              onChange={event => setTitleDraft(event.target.value)}
              onBlur={commitTitle}
              onKeyDown={event => {
                event.stopPropagation();
                if (event.key === "Enter") commitTitle();
                if (event.key === "Escape") {
                  setTitleDraft(node.title);
                  setEditingTitle(false);
                }
              }}
              onClick={event => event.stopPropagation()}
            />
          ) : (
            <h3
              title={`${node.title} (${copy.doubleClickRename})`}
              onDoubleClick={event => {
                event.stopPropagation();
                setTitleDraft(node.title);
                setEditingTitle(true);
              }}
            >
              {node.title}
            </h3>
          )}
          {stale && !running && (
            <span className="canvas-stale-badge" data-testid="canvas-stale-badge">
              {language === "zh" ? "上游已更新" : "Upstream changed"}
            </span>
          )}
          <span onDoubleClick={event => event.stopPropagation()}>
            <ActionButton label={`${copy.select} ${node.title}`} pressed={selected} onClick={() => onSelect(node.id)}>
              {selected ? <IconCheck className="canvas-glyph" aria-hidden="true" /> : <span className="canvas-check-outline" aria-hidden="true" />}
            </ActionButton>
          </span>
        </div>
        {running && (
          <div className="canvas-running-strip" role="status">
            <span className="canvas-running-dot" aria-hidden="true" />
            <span className="canvas-running-text">{copy.generating}</span>
          </div>
        )}
        {editingBody && !running ? (
          <textarea
            ref={bodyInputRef}
            data-testid="canvas-note-body-input"
            className="canvas-note-body-input nodrag nopan nokey nowheel"
            placeholder={copy.noteBodyPlaceholder}
            spellCheck={false}
            value={node.markdown}
            onChange={event => onUpdateNode(node.id, { markdown: event.target.value, ...(hasWidget && { visualizeState: {} }) })}
            onBlur={() => setEditingBody(false)}
            onClick={event => event.stopPropagation()}
            onKeyDown={event => {
              event.stopPropagation();
              if (event.key === "Escape") {
                setEditingBody(false);
              }
            }}
          />
        ) : savedWidget ? (
          <div className="vz-board nodrag nopan nokey nowheel" data-testid="visualize-board"
            onDoubleClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
            <VisualizeWidget widget={savedWidget} language={language}
              onChange={(state, interacted = true) => {
                readout.current = { source: widget, saved: node.visualizeState, values: state };
                if (interacted) onUpdateNode(node.id, { visualizeState: state });
              }} />
            <div className="vz-actions">
              <button type="button" onClick={() => setEditingBody(true)}>
                {language === "zh" ? "编辑源码" : "Edit source"}
              </button>
              {actions.onHandOffToChat && <button type="button" onClick={() => {
                const latest = readout.current;
                const state = latest && latest.source === widget && latest.saved === node.visualizeState
                  ? latest.values : savedWidget.state;
                actions.onHandOffToChat?.({ prompt: widgetSummary({ ...savedWidget, state }, language), append: true });
              }}>
                {language === "zh" ? "引用当前结果" : "Quote result"}
              </button>}
            </div>
          </div>
        ) : (
          <div
            data-testid="canvas-note-body"
            className="canvas-card-body canvas-note-body-editable nodrag nopan nowheel"
            data-empty={!displayBody}
            onClick={event => {
              event.stopPropagation();
              // Links, copy actions and portalled code previews own their clicks.
              if (running || !(event.target instanceof Element) || !event.currentTarget.contains(event.target)
                || event.target.closest("a, button")) return;
              setEditingBody(true);
            }}
          >
            {node.source?.blockId && /^```mermaid\n[\s\S]+\n```$/.test(displayBody)
              ? <MermaidBlock code={displayBody.slice(11, -4)} />
              : !displayBody || running ? displayBody || copy.noBody
              : <NoteMarkdown content={node.markdown.slice(matchingNoteHeadingLength(node))} fontSize={config.chatFontSize} />}
          </div>
        )}
        {node.binding && (
          <div className="canvas-note-binding-bar nodrag nopan nokey" data-testid="canvas-note-binding-bar">
            <span className="canvas-binding-badge" title={node.binding.path}>{node.binding.path}</span>
            {canImportFiles && (
              <span className="canvas-note-binding-actions">
                <button type="button" className="canvas-mini-button" onClick={event => { event.stopPropagation(); onSyncNote(node.id); }}>
                  <IconSave className="canvas-glyph-sm" aria-hidden="true" />
                  <span>{language === "zh" ? "同步" : "Sync"}</span>
                </button>
                <button type="button" className="canvas-mini-button" onClick={event => { event.stopPropagation(); onReloadNote(node.id); }}>
                  <IconRefresh className="canvas-glyph-sm" aria-hidden="true" />
                  <span>{language === "zh" ? "重载" : "Reload"}</span>
                </button>
              </span>
            )}
          </div>
        )}
        <div className="canvas-card-actions" onDoubleClick={event => event.stopPropagation()}>
          {linkedCount > 0 && (
            <button type="button" className="canvas-card-primary canvas-card-links nodrag nopan nokey" aria-haspopup="dialog"
              onClick={event => { event.stopPropagation(); onViewLinks(node.id); }}>
              {allLinksAreFiles ? copy.linkedCount(linkedCount) : copy.linkedSourcesCount(linkedCount)}
            </button>
          )}
          <ActionButton label={title} onClick={() => onEdit(node)}><IconEdit className="canvas-glyph" aria-hidden="true" /></ActionButton>
          <button type="button" className="canvas-card-primary nodrag nopan nokey"
            onClick={event => { event.stopPropagation(); onDraft(node.id); }}>{copy.draft}</button>
        </div>
      </article>
      <NodePromptBar
        node={node}
        selected={selected}
        upstreamNodes={upstreamNodes}
        config={config}
        language={language}
        hasDownstream={hasDownstream}
        staleDownstreamCount={staleDownstreamCount}
        budget={budget}
        running={running}
        canUndo={canUndo}
        onPromptChange={onPromptChange}
        onModelChange={onModelChange}
        onRun={onRunAi}
        onAbort={onAbortAi}
        onCascade={onCascadeFromBar}
        onCascadeStale={onCascadeStale}
        onUndo={onUndoAi}
        onExpandPrompt={onExpandPrompt}
      />
    </>
  );
});

const FlowCard = memo(function FlowCard({ data, selected }: NodeProps<FlowNode>) {
  const actions = useContext(CardActions);
  if (!actions) return null;
  const { node } = data;
  if (node.kind === "model3d") return <ModelCard node={node} selected={selected} />;

  if (node.kind === "table") {
    return (
      <TableNodeCard
        node={node}
        selected={selected}
        language={actions.language}
        canImportFiles={actions.canImportFiles}
        config={actions.config}
        upstreamNodes={data.upstreamNodes}
        hasDownstream={data.hasDownstream}
        stale={data.stale}
        staleDownstreamCount={data.staleDownstreamCount}
        budget={data.budget}
        running={data.running}
        streamPreview={data.streamPreview}
        canUndo={data.canUndo}
        onSelect={actions.onSelect}
        onUpdate={(id, patch) => actions.onUpdateNode(id, patch)}
        onResize={actions.onResizeNode}
        onPromptChange={actions.onPromptChange}
        onModelChange={actions.onModelChange}
        onRun={actions.onRunAi}
        onAbort={actions.onAbortAi}
        onCascade={actions.onCascadeFromBar}
        onCascadeStale={actions.onCascadeStale}
        onUndo={actions.onUndoAi}
        onExportJson={actions.onExportTableJson}
        onExportCsv={actions.onExportTableCsv}
        onBind={actions.onBindTable}
        onSync={actions.onSyncTable}
        onReload={actions.onReloadTable}
        onExpandTable={actions.onExpandTable}
        onExpandPrompt={actions.onExpandPrompt}
      />
    );
  }

  if (node.kind === "asset") {
    return (
      <AssetNodeCard
        node={node}
        selected={selected}
        language={actions.language}
        canImportFiles={actions.canImportFiles}
        onSelect={actions.onSelect}
        onResize={actions.onResizeNode}
        onPreview={actions.onPreviewAsset}
        onEditImage={actions.onOpenArt}
        onPromote={actions.onPromoteAsset}
      />
    );
  }

  if (node.kind === "web") {
    return (
      <WebNodeCard
        node={node}
        selected={selected}
        language={actions.language}
        onSelect={actions.onSelect}
        onResize={actions.onResizeNode}
        onRefresh={actions.onRefreshWeb}
        onEditUrl={actions.onEditWebUrl}
        onPreview={actions.onPreviewWeb}
      />
    );
  }

  if (node.kind === "tool") {
    return (
      <ToolNodeCard
        node={node}
        selected={selected}
        language={actions.language}
        canImportFiles={actions.canImportFiles}
        config={actions.config}
        mcpServers={actions.mcpServers}
        discoveredTools={actions.discoveredTools}
        upstreamNodes={data.upstreamNodes}
        hasDownstream={data.hasDownstream}
        stale={data.stale}
        staleDownstreamCount={data.staleDownstreamCount}
        budget={data.budget}
        running={data.running}
        streamPreview={data.streamPreview}
        canUndo={data.canUndo}
        onSelect={actions.onSelect}
        onUpdate={(id, patch) => actions.onUpdateNode(id, patch)}
        onResize={actions.onResizeNode}
        onPromptChange={actions.onPromptChange}
        onModelChange={actions.onModelChange}
        onRun={actions.onRunAi}
        onAbort={actions.onAbortAi}
        onCascade={actions.onCascadeFromBar}
        onCascadeStale={actions.onCascadeStale}
        onUndo={actions.onUndoAi}
        onExpandPrompt={actions.onExpandPrompt}
        onDraft={actions.onDraft}
        onOpenMcpSettings={actions.onOpenMcpSettings}
        onToolsDiscovered={actions.onToolsDiscovered}
      />
    );
  }

  if (node.kind === "file") {
    return <FileCard node={node} selected={selected} actions={actions} />;
  }

  if (isLocalNode(node)) return data.frame ? <ComputeNodeCard frame={data.frame} language={actions.language}
    workspace={actions.workspace} selected={selected} onUpdate={actions.onUpdateNode} onDraft={actions.onDraft}
    onEdit={actions.onEdit} onPreview={actions.onPreview} startScan={actions.startScanId === node.id}
    onExpand={actions.onExpandRoute} onExpandStructure={actions.onExpandStructure} onAddZeroCheck={actions.onAddZeroCheck}
    onHandOffToChat={actions.onHandOffToChat}
    onPinStructureSlice={actions.onPinStructureSlice}
    onOpenMarkdownAsNote={actions.onOpenMarkdownAsNote} /> : null;

  return <NoteCard node={node} data={data} selected={selected} actions={actions} />;
});

const nodeTypes = { "canvas-card": FlowCard };

function CanvasDialog({ title, copy, onClose, wide, children, variant }: {
  variant?: "model" | "editor";
  title: string;
  copy: Copy;
  onClose: () => void;
  wide?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    dialog.querySelector<HTMLElement>("[data-initial-focus]")?.focus();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={wide ? "canvas-dialog canvas-dialog-wide" : "canvas-dialog"}
      data-variant={variant}
      aria-labelledby={headingId}
      onCancel={event => { event.preventDefault(); onClose(); }}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}
      onKeyDown={event => event.stopPropagation()}
    >
      <div className="canvas-dialog-surface">
        <header className="canvas-dialog-heading">
          <h3 id={headingId}>{title}</h3>
          <ActionButton label={copy.close} onClick={onClose}><IconClose className="canvas-glyph" aria-hidden="true" /></ActionButton>
        </header>
        {children}
      </div>
    </dialog>
  );
}

function EditCardDialog({ node, copy, language, onClose, onSave }: {
  node: CanvasNode | null;
  copy: Copy;
  language: "zh" | "en";
  onClose: () => void;
  onSave: (title: string, markdown: string, range?: CanvasFileRange) => void;
}) {
  const isNote = !node || node.kind === "note";
  const isFile = node?.kind === "file";
  const zh = language === "zh";
  const [title, setTitle] = useState(node?.title || "");
  const [markdown, setMarkdown] = useState(node?.kind === "note" ? node.markdown : "");
  const [preview, setPreview] = useState(false);
  const [startLine, setStartLine] = useState(node?.kind === "file" && node.range ? String(node.range.startLine) : "");
  const [endLine, setEndLine] = useState(node?.kind === "file" && node.range ? String(node.range.endLine) : "");
  const [symbol, setSymbol] = useState(node?.kind === "file" && node.range?.symbol ? node.range.symbol : "");
  const [rangeError, setRangeError] = useState("");
  const inputId = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    let parsedRange: CanvasFileRange | undefined;
    if (isFile) {
      const sRaw = startLine.trim();
      const eRaw = endLine.trim();
      if (sRaw || eRaw) {
        const s = Number(sRaw);
        const e = Number(eRaw);
        if (!Number.isInteger(s) || !Number.isInteger(e) || s < 1 || e < s || e > 1_048_577) {
          setRangeError(zh ? "请输入有效的起止行号（起始 ≥ 1 且结束 ≥ 起始）。" : "Enter valid 1-based line bounds (end ≥ start ≥ 1).");
          return;
        }
        const sym = symbol.trim();
        parsedRange = { startLine: s, endLine: e, ...(sym ? { symbol: sym.slice(0, 160) } : {}) };
      }
    }
    onSave(title.trim() || node?.title || copy.noteTitle, markdown, parsedRange);
  };
  return (
    <CanvasDialog title={node ? (isNote ? copy.edit : copy.rename) : copy.newNote} copy={copy} onClose={onClose}>
      <form className="canvas-dialog-form" onSubmit={submit}>
        <label htmlFor={inputId}>{copy.title}</label>
        <input
          id={inputId}
          className="canvas-input"
          data-initial-focus
          placeholder={isNote ? copy.noteTitle : undefined}
          value={title}
          onChange={event => setTitle(event.target.value)}
        />
        {isFile && (
          <div className="canvas-file-range-editor">
            <div className="canvas-file-range-head">
              <span>{zh ? "上下文切片行范围（可选）" : "Context slice line range (optional)"}</span>
              {(startLine || endLine || symbol) && (
                <button type="button" className="canvas-mini-button" onClick={() => { setStartLine(""); setEndLine(""); setSymbol(""); setRangeError(""); }}>
                  {zh ? "清除切片" : "Clear slice"}
                </button>
              )}
            </div>
            <div className="canvas-file-range-grid">
              <label>{zh ? "起始行" : "Start line"}
                <input type="number" min={1} max={1048577} className="canvas-input" data-testid="file-range-start"
                  value={startLine} onChange={e => { setStartLine(e.target.value); setRangeError(""); }} placeholder="1" />
              </label>
              <label>{zh ? "结束行" : "End line"}
                <input type="number" min={1} max={1048577} className="canvas-input" data-testid="file-range-end"
                  value={endLine} onChange={e => { setEndLine(e.target.value); setRangeError(""); }} placeholder="120" />
              </label>
              <label>{zh ? "符号/标题名" : "Symbol / heading"}
                <input type="text" maxLength={160} className="canvas-input" data-testid="file-range-symbol"
                  value={symbol} onChange={e => setSymbol(e.target.value)} placeholder="handleSubmit" />
              </label>
            </div>
            {rangeError && <p className="canvas-inline-error" role="alert">{rangeError}</p>}
          </div>
        )}
        {isNote && (
          <>
            <div className="canvas-editor-switch">
              <button type="button" className="canvas-button" aria-pressed={!preview} onClick={() => setPreview(false)}>{copy.edit}</button>
              <button type="button" className="canvas-button" aria-pressed={preview} onClick={() => setPreview(true)}>{copy.preview}</button>
            </div>
            {preview ? (
              <div className="canvas-markdown-preview" aria-label={copy.preview}>
                {markdown.trim() ? <MarkdownRenderer content={markdown} /> : <span>{copy.emptyMarkdown}</span>}
              </div>
            ) : (
              <textarea className="canvas-input canvas-editor" aria-label={copy.markdown} spellCheck={false}
                value={markdown} onChange={event => setMarkdown(event.target.value)} />
            )}
          </>
        )}
        <footer className="canvas-dialog-footer">
          <button type="button" className="canvas-button" onClick={onClose}>{copy.cancel}</button>
          <button type="submit" className="canvas-button canvas-button-primary">{copy.save}</button>
        </footer>
      </form>
    </CanvasDialog>
  );
}

function ConnectDialog({ targets, mode, copy, onClose, onConnect }: {
  targets: CanvasNode[];
  mode: "files-to-note" | "any-to-node";
  copy: Copy;
  onClose: () => void;
  onConnect: (targetId: string) => void;
}) {
  const [selected, setSelected] = useState(targets.length === 1 ? targets[0].id : "");
  const title = mode === "files-to-note" ? copy.chooseNote : copy.chooseTarget;
  const emptyText = mode === "files-to-note" ? copy.noTarget : copy.noAnyTarget;
  return (
    <CanvasDialog title={title} copy={copy} onClose={onClose}>
      <form className="canvas-dialog-form" onSubmit={event => { event.preventDefault(); if (selected) onConnect(selected); }}>
        <div className="canvas-picker-list">
          {targets.length === 0 && <p className="canvas-picker-status">{emptyText}</p>}
          {targets.map(target => (
            <label key={target.id} className="canvas-picker-row">
              <input type="radio" name="canvas-target" checked={target.id === selected} onChange={() => setSelected(target.id)} />
              <span className="canvas-picker-file">{target.title}</span>
            </label>
          ))}
        </div>
        <footer className="canvas-dialog-footer">
          <button type="button" className="canvas-button" onClick={onClose}>{copy.cancel}</button>
          <button type="submit" className="canvas-button canvas-button-primary" disabled={!targets.some(t => t.id === selected)}>
            {mode === "files-to-note" ? copy.connectSelected : copy.connectAnySelected}
          </button>
        </footer>
      </form>
    </CanvasDialog>
  );
}

function NodeSourceIcon({ node }: { node: CanvasNode }) {
  if (node.kind === "file") return <IconFile className="canvas-glyph" aria-hidden="true" />;
  if (node.kind === "table") return <IconFileTable className="canvas-glyph" aria-hidden="true" />;
  if (node.kind === "asset") return <IconImageIcon className="canvas-glyph" aria-hidden="true" />;
  if (node.kind === "web") return <IconGlobe className="canvas-glyph" aria-hidden="true" />;
  if (node.kind === "tool") return <IconTool className="canvas-glyph" aria-hidden="true" />;
  return <IconFileText className="canvas-glyph" aria-hidden="true" />;
}

function sourceSubtitle(node: CanvasNode, copy: Copy): string {
  if (node.kind === "file") return node.path;
  if (node.kind === "web") return node.url;
  if (node.kind === "asset") return `${node.fileName} · ${formatAssetBytes(node.sizeBytes)}`;
  if (node.kind === "table") return `${copy.table} · ${node.rows.length}×${node.columns.length}`;
  if (node.kind === "tool") return `${copy.tool}${node.serverName ? ` · ${node.serverName}` : ""}`;
  return copy.note;
}

function LinkedSourcesDialog({ links, allFiles, copy, onClose, onUnlink, onPreview }: {
  links: { id: string; source: CanvasNode }[];
  allFiles: boolean;
  copy: Copy;
  onClose: () => void;
  onUnlink: (id: string) => void;
  onPreview: (path: string, line?: number) => void;
}) {
  return (
    <CanvasDialog title={allFiles ? copy.linkedFiles : copy.linkedSources} copy={copy} onClose={onClose}>
      <ul className="canvas-picker-list">
        {links.length === 0 && <li className="canvas-picker-status">{copy.noLinks}</li>}
        {links.map(({ id, source }) => {
          const subtitle = sourceSubtitle(source, copy);
          return (
            <li key={id} className="canvas-picker-row">
              <NodeSourceIcon node={source} />
              <div className="canvas-linked-file" title={subtitle}>
                <span>{source.title}</span>
                <small>{subtitle}</small>
              </div>
              {source.kind === "file" && (
                <ActionButton label={`${copy.openFile} ${source.title}`}
                  onClick={() => { onClose(); onPreview(source.path, source.referenceLine); }}>
                  <IconExternalLink className="canvas-glyph" aria-hidden="true" />
                </ActionButton>
              )}
              <ActionButton label={copy.unlinkFile(source.title)} onClick={() => onUnlink(id)}>
                <IconTrash className="canvas-glyph" aria-hidden="true" />
              </ActionButton>
            </li>
          );
        })}
      </ul>
    </CanvasDialog>
  );
}

function WebLinkDialog({ node, copy, onClose, onSubmit }: {
  node: CanvasWebNode | null;
  copy: Copy;
  onClose: () => void;
  onSubmit: (url: string) => void;
}) {
  const [url, setUrl] = useState(node?.url ?? "");
  const [validationError, setValidationError] = useState("");
  const inputId = useId();
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const valid = validateWebUrl(url);
    if (!valid) {
      setValidationError(copy.invalidUrl);
      return;
    }
    setValidationError("");
    onSubmit(valid);
  };
  return (
    <CanvasDialog title={node ? copy.editWebTitle : copy.addWebTitle} copy={copy} onClose={onClose}>
      <form className="canvas-dialog-form" onSubmit={handleSubmit}>
        <label htmlFor={inputId}>{copy.urlLabel}</label>
        <input
          id={inputId}
          type="text"
          className="canvas-input"
          data-initial-focus
          placeholder="https://example.com"
          value={url}
          onChange={event => {
            setUrl(event.target.value);
            if (validationError) setValidationError("");
          }}
        />
        {validationError && <p className="canvas-inline-error" role="alert">{validationError}</p>}
        <footer className="canvas-dialog-footer">
          <button type="button" className="canvas-button" onClick={onClose}>{copy.cancel}</button>
          <button type="submit" className="canvas-button canvas-button-primary" disabled={!url.trim()}>
            {node ? copy.save : copy.add}
          </button>
        </footer>
      </form>
    </CanvasDialog>
  );
}

function BindTableDialog({ node, copy, onClose, onBind, onUnbind }: {
  node: CanvasTableNode;
  copy: Copy;
  onClose: () => void;
  onBind: (path: string, format: "json" | "csv", syncNow: boolean) => void;
  onUnbind: () => void;
}) {
  const defaultExt = node.binding?.format ?? "json";
  const [format, setFormat] = useState<"json" | "csv">(defaultExt);
  const [path, setPath] = useState(
    node.binding?.path ?? `data/${slugifyFilename(node.title, "table")}.${defaultExt}`,
  );
  const [validationError, setValidationError] = useState("");
  const pathId = useId();
  const formatId = useId();

  const handleFormatChange = (nextFormat: "json" | "csv") => {
    setFormat(nextFormat);
    setPath(current => {
      if (/\.(json|csv)$/i.test(current)) return current.replace(/\.(json|csv)$/i, `.${nextFormat}`);
      return current;
    });
  };

  const submitBinding = (syncNow: boolean) => {
    const trimmed = path.trim();
    if (!isValidProjectRelativePath(trimmed)) {
      setValidationError(copy.invalidRelativePath);
      return;
    }
    setValidationError("");
    onBind(trimmed, format, syncNow);
  };

  return (
    <CanvasDialog title={copy.bindTableTitle} copy={copy} onClose={onClose}>
      <form
        className="canvas-dialog-form"
        onSubmit={event => {
          event.preventDefault();
          submitBinding(false);
        }}
      >
        <label htmlFor={pathId}>{copy.bindPathLabel}</label>
        <input
          id={pathId}
          className="canvas-input"
          data-initial-focus
          value={path}
          onChange={event => {
            setPath(event.target.value);
            if (validationError) setValidationError("");
          }}
          placeholder="data/table.json"
        />
        {validationError && <p className="canvas-inline-error" role="alert">{validationError}</p>}
        <label htmlFor={formatId}>{copy.bindFormatLabel}</label>
        <select
          id={formatId}
          className="canvas-input"
          value={format}
          onChange={event => handleFormatChange(event.target.value as "json" | "csv")}
        >
          <option value="json">JSON</option>
          <option value="csv">CSV</option>
        </select>
        <footer className="canvas-dialog-footer">
          {node.binding && (
            <button type="button" className="canvas-button" onClick={onUnbind}>{copy.unbind}</button>
          )}
          <span className="canvas-spacer" />
          <button type="button" className="canvas-button" onClick={onClose}>{copy.cancel}</button>
          <button type="submit" className="canvas-button" disabled={!path.trim()}>{copy.bindSave}</button>
          <button
            type="button"
            className="canvas-button canvas-button-primary"
            disabled={!path.trim()}
            onClick={() => submitBinding(true)}
          >
            {copy.bindAndSync}
          </button>
        </footer>
      </form>
    </CanvasDialog>
  );
}

function BindNoteDialog({ node, language, copy, onClose, onBind, onUnbind }: {
  node: CanvasNoteNode;
  language: "zh" | "en";
  copy: Copy;
  onClose: () => void;
  onBind: (path: string, mode: "bind-only" | "write" | "load") => void;
  onUnbind: () => void;
}) {
  const zh = language === "zh";
  const [path, setPath] = useState(node.binding?.path ?? `docs/${slugifyFilename(node.title, "note")}.md`);
  const [validationError, setValidationError] = useState("");
  const pathId = useId();
  const submit = (mode: "bind-only" | "write" | "load") => {
    const trimmed = path.trim();
    if (!isMarkdownBindingPath(trimmed)) {
      setValidationError(zh ? "请输入有效的项目相对 .md 或 .markdown 路径。" : "Enter a valid relative .md or .markdown path.");
      return;
    }
    setValidationError("");
    onBind(trimmed, mode);
  };
  return (
    <CanvasDialog title={zh ? "绑定项目 Markdown 文件" : "Bind workspace Markdown file"} copy={copy} onClose={onClose}>
      <form className="canvas-dialog-form" onSubmit={e => { e.preventDefault(); submit("bind-only"); }}>
        <label htmlFor={pathId}>{copy.bindPathLabel}</label>
        <input id={pathId} className="canvas-input" data-initial-focus value={path} placeholder="docs/notes.md"
          onChange={e => { setPath(e.target.value); if (validationError) setValidationError(""); }} />
        {validationError && <p className="canvas-inline-error" role="alert">{validationError}</p>}
        <footer className="canvas-dialog-footer">
          {node.binding && <button type="button" className="canvas-button" onClick={onUnbind}>{copy.unbind}</button>}
          <span className="canvas-spacer" />
          <button type="button" className="canvas-button" onClick={onClose}>{copy.cancel}</button>
          <button type="submit" className="canvas-button" disabled={!path.trim()}>{copy.bindSave}</button>
          <button type="button" className="canvas-button" disabled={!path.trim()} onClick={() => submit("load")}>
            {zh ? "绑定并载入" : "Bind & load"}
          </button>
          <button type="button" className="canvas-button canvas-button-primary" disabled={!path.trim()} onClick={() => submit("write")}>
            {zh ? "绑定并写入" : "Bind & write"}
          </button>
        </footer>
      </form>
    </CanvasDialog>
  );
}

function VisualEdgeDialog({ nodes, initialSourceId, initialTargetId, language, copy, onClose, onAdd }: {
  nodes: CanvasNode[];
  initialSourceId: string;
  initialTargetId: string;
  language: "zh" | "en";
  copy: Copy;
  onClose: () => void;
  onAdd: (sourceId: string, targetId: string, label: string) => void;
}) {
  const zh = language === "zh";
  const [sourceId, setSourceId] = useState(initialSourceId || nodes[0]?.id || "");
  const [targetId, setTargetId] = useState(
    initialTargetId || nodes.find(n => n.id !== (initialSourceId || nodes[0]?.id))?.id || nodes[0]?.id || "",
  );
  const [label, setLabel] = useState("");
  return (
    <CanvasDialog title={zh ? "添加说明连线" : "Add illustrative link"} copy={copy} onClose={onClose}>
      <form className="canvas-dialog-form" onSubmit={e => { e.preventDefault(); if (sourceId && targetId) onAdd(sourceId, targetId, label); }}>
        <p className="canvas-picker-status">
          {zh ? "说明连线仅作结构标注，不会触发 AI 上下文传递或执行环检测。" : "Illustrative links are visual annotations only and never pass context or cause execution cycles."}
        </p>
        <label>{zh ? "起点节点" : "From"}
          <select className="canvas-input" value={sourceId} onChange={e => setSourceId(e.target.value)}>
            {nodes.map(n => <option key={n.id} value={n.id}>{n.title}</option>)}
          </select>
        </label>
        <label>{zh ? "终点节点" : "To"}
          <select className="canvas-input" value={targetId} onChange={e => setTargetId(e.target.value)}>
            {nodes.map(n => <option key={n.id} value={n.id}>{n.title}</option>)}
          </select>
        </label>
        <label>{zh ? "连线说明（可选，最多 100 字）" : "Label (optional, max 100 chars)"}
          <input className="canvas-input" data-initial-focus maxLength={100} value={label}
            onChange={e => setLabel(e.target.value)} placeholder={zh ? "例如：依赖 / 调用 / 同步到" : "e.g. depends on / syncs to"} />
        </label>
        <footer className="canvas-dialog-footer">
          <button type="button" className="canvas-button" onClick={() => { setSourceId(targetId); setTargetId(sourceId); }}>
            {zh ? "交换方向" : "Swap"}
          </button>
          <span className="canvas-spacer" />
          <button type="button" className="canvas-button" onClick={onClose}>{copy.cancel}</button>
          <button type="submit" className="canvas-button canvas-button-primary" disabled={!sourceId || !targetId}>
            {copy.add}
          </button>
        </footer>
      </form>
    </CanvasDialog>
  );
}

function ExpandTableDialog({ node, copy, onClose, onUpdate }: {
  node: CanvasTableNode;
  copy: Copy;
  onClose: () => void;
  onUpdate: (patch: Partial<CanvasTableNode>) => void;
}) {
  const addRow = () => {
    const newRow: CanvasTableRow = {
      id: createCanvasNodeId(),
      cells: Object.fromEntries(node.columns.map(col => [col.id, ""])),
    };
    onUpdate({ rows: [...node.rows, newRow] });
  };
  const addColumn = () => {
    const newCol: CanvasTableColumn = {
      id: createCanvasNodeId(),
      name: copy.colDefault(node.columns.length + 1),
      type: "text",
    };
    onUpdate({
      columns: [...node.columns, newCol],
      rows: node.rows.map(row => ({ ...row, cells: { ...row.cells, [newCol.id]: "" } })),
    });
  };
  return (
    <CanvasDialog title={node.title} copy={copy} onClose={onClose} wide>
      <div className="canvas-table-modal-wrap">
        <div className="canvas-table-modal-scroll">
          <table className="canvas-table-grid">
            <thead>
              <tr>
                <th className="canvas-table-row-num" scope="col">#</th>
                {node.columns.map(col => (
                  <th key={col.id} scope="col" className="canvas-table-th">
                    <input
                      type="text"
                      className="canvas-table-col-input"
                      value={col.name}
                      onChange={event => {
                        const columns = node.columns.map(c =>
                          c.id === col.id ? { ...c, name: event.target.value } : c,
                        );
                        onUpdate({ columns });
                      }}
                    />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {node.rows.map((row, rowIdx) => (
                <tr key={row.id} className="canvas-table-tr">
                  <td className="canvas-table-row-num">{rowIdx + 1}</td>
                  {node.columns.map(col => (
                    <td key={col.id} className="canvas-table-td">
                      <input
                        type="text"
                        className="canvas-table-cell-input"
                        value={row.cells[col.id] ?? ""}
                        onChange={event => {
                          const rows = node.rows.map(r =>
                            r.id === row.id ? { ...r, cells: { ...r.cells, [col.id]: event.target.value } } : r,
                          );
                          onUpdate({ rows });
                        }}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <footer className="canvas-dialog-footer">
          <button type="button" className="canvas-button" onClick={addRow}>{copy.addRow}</button>
          <button type="button" className="canvas-button" onClick={addColumn}>{copy.addCol}</button>
          <span className="canvas-spacer" />
          <button type="button" className="canvas-button canvas-button-primary" onClick={onClose}>{copy.close}</button>
        </footer>
      </div>
    </CanvasDialog>
  );
}

function ExpandPromptDialog({ node, copy, onClose, onSave }: {
  node: CanvasTableNode | CanvasNoteNode | CanvasToolNode;
  copy: Copy;
  onClose: () => void;
  onSave: (prompt: string, runAfter: boolean) => void;
}) {
  const [prompt, setPrompt] = useState(node.prompt ?? "");
  const canRunAfter = Boolean(prompt.trim() || (node.kind === "tool" && node.toolName?.trim()));
  return (
    <CanvasDialog title={`${copy.expandPromptTitle} · ${node.title}`} copy={copy} onClose={onClose}>
      <form
        className="canvas-dialog-form"
        onSubmit={event => {
          event.preventDefault();
          onSave(prompt, false);
        }}
      >
        <textarea
          className="canvas-input canvas-editor"
          data-initial-focus
          value={prompt}
          onChange={event => setPrompt(event.target.value)}
        />
        <footer className="canvas-dialog-footer">
          <button type="button" className="canvas-button" onClick={onClose}>{copy.cancel}</button>
          <button type="submit" className="canvas-button">{copy.save}</button>
          <button
            type="button"
            className="canvas-button canvas-button-primary"
            disabled={!canRunAfter}
            onClick={() => onSave(prompt, true)}
          >
            {copy.saveAndRun}
          </button>
        </footer>
      </form>
    </CanvasDialog>
  );
}

function AssetPreviewDialog({ node, initialContent, copy, onClose }: {
  node: CanvasAssetNode;
  initialContent: CanvasAssetContent | null;
  copy: Copy;
  onClose: () => void;
}) {
  const [content, setContent] = useState<CanvasAssetContent | null>(initialContent);
  useEffect(() => {
    if (content) return;
    let active = true;
    void loadCachedAssetContent(node.assetId).then(loaded => {
      if (active) setContent(loaded);
    }).catch(() => {});
    return () => { active = false; };
  }, [node.assetId, content]);

  return (
    <CanvasDialog title={node.title} copy={copy} onClose={onClose} wide>
      <div className="canvas-preview-modal-body">
        {node.assetKind === "image" && content?.dataUrl ? (
          <CanvasAssetImage node={node} dataUrl={content.dataUrl} expanded />
        ) : (
          <pre className="canvas-preview-modal-text">
            {content?.text || node.previewText || copy.emptyMarkdown}
          </pre>
        )}
      </div>
    </CanvasDialog>
  );
}

function PromoteAssetDialog({ node, copy, onClose, onPromote }: {
  node: CanvasAssetNode;
  copy: Copy;
  onClose: () => void;
  onPromote: (relativePath: string, overwrite: boolean) => Promise<void>;
}) {
  const [relativePath, setRelativePath] = useState(`assets/${node.fileName}`);
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const inputId = useId();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!relativePath.trim() || busy) return;
    setBusy(true);
    setErr("");
    try {
      await onPromote(relativePath.trim(), overwrite);
      onClose();
    } catch (error) {
      setErr(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <CanvasDialog title={copy.promoteTitle} copy={copy} onClose={onClose}>
      <form className="canvas-dialog-form" onSubmit={submit}>
        <label htmlFor={inputId}>{copy.promotePathLabel}</label>
        <input
          id={inputId}
          className="canvas-input"
          data-initial-focus
          value={relativePath}
          onChange={event => setRelativePath(event.target.value)}
        />
        <label className="canvas-checkbox-row">
          <input type="checkbox" checked={overwrite} onChange={event => setOverwrite(event.target.checked)} />
          <span>{copy.overwrite}</span>
        </label>
        {err && <p className="canvas-inline-error" role="alert">{err}</p>}
        <footer className="canvas-dialog-footer">
          <button type="button" className="canvas-button" onClick={onClose}>{copy.cancel}</button>
          <button type="submit" className="canvas-button canvas-button-primary" disabled={!relativePath.trim() || busy}>
            {copy.promoteAction}
          </button>
        </footer>
      </form>
    </CanvasDialog>
  );
}

interface CardSize {
  width: number;
  height: number;
}

function defaultCardWidthFor(kind: CanvasNode["kind"]): number | undefined {
  if (kind === "table") return TABLE_DEFAULT_WIDTH;
  if (kind === "tool") return TOOL_DEFAULT_WIDTH;
  if (kind === "note") return NOTE_DEFAULT_WIDTH;
  return undefined;
}

function getCanvasNodeSize(node: CanvasNode): CardSize {
  if (node.kind === "model3d") return modelCardSize(node);
  const defaultWidth = defaultCardWidthFor(node.kind) ?? CARD_WIDTH;
  const defaultHeight =
    node.kind === "table"
      ? TABLE_DEFAULT_HEIGHT
      : node.kind === "tool"
        ? TOOL_DEFAULT_HEIGHT
        : node.kind === "note"
          ? NOTE_DEFAULT_HEIGHT
          : ROW_HEIGHT;
  return {
    width: node.width ?? defaultWidth,
    height: node.height ?? defaultHeight,
  };
}

function boxesOverlap(
  ax: number,
  ay: number,
  a: CardSize,
  bx: number,
  by: number,
  b: CardSize,
  gapX = CARD_GAP / 2,
  gapY = 0,
): boolean {
  return (
    ax < bx + b.width + gapX &&
    ax + a.width + gapX > bx &&
    ay < by + b.height + gapY &&
    ay + a.height + gapY > by
  );
}

function placeCard(
  nodes: CanvasNode[],
  firstPosition: XYPosition,
  columns: number,
  index = 0,
  candidateSize: CardSize = { width: CARD_WIDTH, height: ROW_HEIGHT },
): XYPosition {
  const existingBoxes = nodes.map(node => ({
    x: node.x,
    y: node.y,
    size: getCanvasNodeSize(node),
  }));
  const stepX = CARD_WIDTH + CARD_GAP;
  let position: XYPosition;
  let slot = index;
  while (true) {
    position = {
      x: firstPosition.x + (slot % columns) * stepX,
      y: firstPosition.y + Math.floor(slot / columns) * ROW_HEIGHT,
    };
    const collides = existingBoxes.some(box =>
      boxesOverlap(position.x, position.y, candidateSize, box.x, box.y, box.size),
    );
    if (!collides) break;
    slot += 1;
  }
  return position;
}

const placeModel: PositionModel = (nodes, node) => placeCard(nodes, node, 1, 0, modelCardSize(node));

function CanvasStatus({ boardName, copy, saving, error, draftLabel, onOpenLibrary }: {
  draftLabel?: string;
  onOpenLibrary?: () => void;
  boardName: string;
  copy: Copy;
  saving?: boolean;
  error?: boolean;
}) {
  return (
    <div className="canvas-heading">
      <span className="canvas-heading-icon"><IconCanvas className="canvas-glyph" aria-hidden="true" /></span>
      <h2 title={boardName || copy.canvas}>
        {onOpenLibrary ? <button type="button" className="canvas-document-title" data-testid="canvas-current-document"
          aria-haspopup="dialog" onClick={onOpenLibrary}>
          <span>{boardName || copy.canvas}</span>
          {draftLabel && <small>{draftLabel}</small>}
          <IconChevronDown className="size-3.5" aria-hidden="true" />
        </button> : boardName || copy.canvas}
      </h2>
      {saving !== undefined && (
        <span className="canvas-save-status" role="status" data-error={error}>
          {error ? copy.saveFailed : saving ? copy.saving : copy.saved}
        </span>
      )}
    </div>
  );
}

function computeConnectedEdgeSets(board: CanvasBoard, selectedIds: string[]): {
  upstreamEdgeIds: Set<string>;
  downstreamEdgeIds: Set<string>;
} {
  const upstreamEdgeIds = new Set<string>();
  const downstreamEdgeIds = new Set<string>();
  if (!selectedIds.length) return { upstreamEdgeIds, downstreamEdgeIds };

  const incoming = new Map<string, typeof board.edges>();
  const outgoing = new Map<string, typeof board.edges>();
  for (const edge of board.edges) {
    const inc = incoming.get(edge.target);
    if (inc) inc.push(edge); else incoming.set(edge.target, [edge]);
    const out = outgoing.get(edge.source);
    if (out) out.push(edge); else outgoing.set(edge.source, [edge]);
  }

  const upVisited = new Set(selectedIds);
  const upQueue = [...selectedIds];
  while (upQueue.length) {
    const id = upQueue.pop() as string;
    for (const edge of incoming.get(id) ?? []) {
      upstreamEdgeIds.add(edge.id);
      if (!upVisited.has(edge.source)) {
        upVisited.add(edge.source);
        upQueue.push(edge.source);
      }
    }
  }

  const downVisited = new Set(selectedIds);
  const downQueue = [...selectedIds];
  while (downQueue.length) {
    const id = downQueue.pop() as string;
    for (const edge of outgoing.get(id) ?? []) {
      downstreamEdgeIds.add(edge.id);
      if (!downVisited.has(edge.target)) {
        downVisited.add(edge.target);
        downQueue.push(edge.target);
      }
    }
  }

  return { upstreamEdgeIds, downstreamEdgeIds };
}

function applyToolRunResult(
  board: CanvasBoard,
  toolNodeId: string,
  result: CanvasToolRunResult,
  runAt: number,
  artifactIds: readonly string[],
  inputHash?: string,
): CanvasBoard {
  let nextBoard = updateCanvasNode(board, toolNodeId, {
    lastOutput: result.summary || result.rawOutput,
    ...(inputHash !== undefined ? { lastInputHash: inputHash } : {}),
    lastRunAt: runAt,
    lastError: undefined,
  });
  if (!result.producedArtifacts.length) return nextBoard;
  const toolNode = nextBoard.nodes.find(n => n.id === toolNodeId);
  const toolSize = toolNode ? getCanvasNodeSize(toolNode) : { width: TOOL_DEFAULT_WIDTH, height: TOOL_DEFAULT_HEIGHT };
  const anchor: XYPosition = toolNode
    ? { x: toolNode.x + toolSize.width + CARD_GAP * 1.5, y: toolNode.y }
    : { x: 400, y: 80 };

  result.producedArtifacts.forEach((artifact, index) => {
    const existing = nextBoard.nodes.find(
      (n): n is CanvasFileNode => n.kind === "file" && n.path === artifact.path,
    );
    const targetId = existing?.id ?? artifactIds[index] ?? createCanvasNodeId();
    if (!existing) {
      const pos = placeCard(nextBoard.nodes, anchor, 1, 0, { width: CARD_WIDTH, height: ROW_HEIGHT });
      const newNode: CanvasFileNode = {
        id: targetId,
        kind: "file",
        title: artifact.title,
        path: artifact.path,
        ...pos,
      };
      nextBoard = { ...nextBoard, nodes: [...nextBoard.nodes, newNode] };
    }
    nextBoard = addCanvasEdge(nextBoard, toolNodeId, targetId);
  });

  return nextBoard;
}

function CanvasSurface({
  board, boardName, workspace = "", config, language, canImportFiles, saving, error, onRetry,
  isDraft, onOpenLibrary,
  onChange, onImportFiles, onImportExternalAssets = DEFAULT_IMPORT_ASSETS, onPreviewFile,
  onDraftFromNote, onDraftFromNodes, onHandOffToChat,
  mcpServers, mcpDiscoveredTools, onOpenMcpSettings,
  location, answerTarget, onShowPreview, onReturnToReply, focused, canFocus, onFocusChange, sessionTitle, filesVisible, onToggleFiles,
}: LoadedCanvasProps) {
  const copy = labels[language];
  const resolvedConfig = useMemo(() => config ?? createDefaultAppConfig(), [config]);
  const theme = useEffectiveThemeMode();
  const hostRef = useRef<HTMLDivElement>(null);
  const boardRef = useRef(board);
  boardRef.current = board;

  const [modal, setModal] = useState<Modal | null>(null);
  const [artDialog, setArtDialog] = useState<{ initial?: string; position?: XYPosition }>();
  const onOpenArt = useCallback((initial?: string) => setArtDialog({ initial }), []);
  const [modelDialog, setModelDialog] = useState<ModelDialog>();
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [handMode, setHandMode] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importingAssets, setImportingAssets] = useState(false);
  const [importError, setImportError] = useState("");
  const [fileDropTarget, setFileDropTarget] = useState<string | null>(null);
  const [runningNodes, setRunningNodes] = useState<Record<string, boolean>>({});
  const [streamPreviews, setStreamPreviews] = useState<Record<string, string>>({});
  const [undoSnapshots, setUndoSnapshots] = useState<Record<string, NodeUndoSnapshot>>({});
  const [cascadeProgress, setCascadeProgress] = useState<CascadeProgressState | null>(null);
  const [localToolsByServer, setLocalToolsByServer] = useState<Record<string, MCPTool[]>>({});
  const [autoEditNoteId, setAutoEditNoteId] = useState<string | null>(null);
  const onConsumeAutoEdit = useCallback((id: string) => {
    setAutoEditNoteId(current => (current === id ? null : current));
  }, []);

  const resolvedMcpServers = useMemo(() => mcpServers ?? [], [mcpServers]);
  useEffect(() => {
    if (mcpServers !== undefined) registerStdioMcpServers(mcpServers);
  }, [mcpServers]);

  const onToolsDiscovered = useCallback((server: MCPServer, tools: MCPTool[]) => {
    const key = `${server.name}\u0000${resolveMcpServerUrl(server)}`;
    setLocalToolsByServer(prev => ({ ...prev, [key]: tools }));
  }, []);

  const mergedDiscoveredTools = useMemo(() => {
    const combined: MCPTool[] = [];
    for (const tools of Object.values(localToolsByServer)) {
      combined.push(...tools);
    }
    if (mcpDiscoveredTools?.length) {
      combined.push(...mcpDiscoveredTools);
    }
    return combined;
  }, [localToolsByServer, mcpDiscoveredTools]);

  const fileImport = useRef<AbortController | null>(null);
  const assetImport = useRef<AbortController | null>(null);
  const runControllersRef = useRef(new Map<string, AbortController>());
  const cascadeControllerRef = useRef<AbortController | null>(null);

  const [nodes, setNodes] = useState<FlowNode[]>([]);
  const [selectedEdges, setSelectedEdges] = useState(new Set<string>());
  const { screenToFlowPosition, fitView, zoomIn, zoomOut, getViewport, setViewport, getNodesBounds } = useReactFlow<FlowNode>();
  const { zoom } = useViewport();

  const notes = useMemo(() => board.nodes.filter((node): node is CanvasNoteNode => node.kind === "note"), [board.nodes]);
  const nodesById = useMemo(() => new Map(board.nodes.map(node => [node.id, node])), [board.nodes]);
  const connectedPairs = useMemo(() => new Set(board.edges.map(edge => `${edge.source}/${edge.target}`)), [board.edges]);
  const closeModal = useCallback(() => setModal(null), []);
  const closeContextMenu = useCallback(() => setContextMenu(null), []);

  useEffect(() => () => {
    fileImport.current?.abort();
    assetImport.current?.abort();
    cascadeControllerRef.current?.abort();
    runControllersRef.current.forEach(controller => controller.abort());
    runControllersRef.current.clear();
  }, []);

  useLayoutEffect(() => {
    if (!sameViewport(getViewport(), board.viewport)) void setViewport(board.viewport);
  }, [board.viewport, getViewport, setViewport]);

  const kindLabel = useCallback((kind: CanvasNode["kind"]) => {
    if (kind === "model3d") return language === "zh" ? "3D 建模" : "3D modeling";
    if (kind === "note") return copy.note;
    if (kind === "file") return copy.file;
    if (kind === "table") return copy.table;
    if (kind === "asset") return copy.asset;
    if (kind === "tool") return copy.tool;
    return kind === "web" ? copy.web : localNames[language][kind];
  }, [copy, language]);

  const previousFrames = useRef<Map<string, LocalFrame> | undefined>(undefined);
  const frames = useMemo(() => evaluateCanvas(board, previousFrames.current), [board.nodes, board.edges]);
  useLayoutEffect(() => { previousFrames.current = frames; }, [frames]);

  const staleNodeIds = useMemo(() => getStaleCanvasNodeIds(board, frames), [board, frames]);

  const nodeGraphMeta = useMemo(() => {
    const map = new Map<string, {
      linkedCount: number;
      allLinksAreFiles: boolean;
      upstreamNodes: UpstreamNodeRef[];
      hasDownstream: boolean;
      stale: boolean;
      staleDownstreamCount: number;
      budget?: CanvasUpstreamBudgetSummary;
    }>();
    for (const node of board.nodes) {
      const incoming = getCanvasIncomingNodes(board, node.id);
      const allLinksAreFiles = incoming.length > 0 && incoming.every(item => item.kind === "file");
      const isRunnable = node.kind === "table" || node.kind === "note" || node.kind === "tool";
      const upstreamNodes = isRunnable ? collectUpstreamNodesInOrder(board, node.id) : [];
      const downstreamPlan = planDownstreamExecution(board, node.id, false);
      const hasDownstream = downstreamPlan.length > 0;
      const stale = staleNodeIds.has(node.id);
      const staleDownstreamCount = downstreamPlan.filter(id => staleNodeIds.has(id)).length;
      const budget = isRunnable ? estimateUpstreamBudgets(board, node.id, { frames }) : undefined;
      map.set(node.id, { linkedCount: incoming.length, allLinksAreFiles, upstreamNodes, hasDownstream, stale, staleDownstreamCount, budget });
    }
    return map;
  }, [board, frames, staleNodeIds]);

  useLayoutEffect(() => {
    setNodes(current => {
      const existing = new Map(current.map(node => [node.id, node]));
      return board.nodes.map(node => {
        const previous = existing.get(node.id);
        const meta = nodeGraphMeta.get(node.id) ?? {
          linkedCount: 0,
          allLinksAreFiles: false,
          upstreamNodes: [],
          hasDownstream: false,
          stale: false,
          staleDownstreamCount: 0,
        };
        const running = Boolean(runningNodes[node.id]);
        const streamPreview = streamPreviews[node.id];
        const canUndo = Boolean(undoSnapshots[node.id]);
        const ariaLabel = `${kindLabel(node.kind)}: ${node.title}`;

        const defaultWidth = defaultCardWidthFor(node.kind);
        const nextStyle = previous?.resizing
          ? previous.style
          : node.width || node.height
            ? {
                ...(node.width ? { width: node.width } : defaultWidth ? { width: defaultWidth } : {}),
                ...(node.height ? { height: node.height } : {}),
              }
            : defaultWidth
              ? { width: defaultWidth }
              : undefined;

        if (
          previous
          && previous.data.node === node
          && previous.data.frame === frames.get(node.id)
          && previous.data.linkedCount === meta.linkedCount
          && previous.data.allLinksAreFiles === meta.allLinksAreFiles
          && previous.data.upstreamNodes === meta.upstreamNodes
          && previous.data.hasDownstream === meta.hasDownstream
          && previous.data.stale === meta.stale
          && previous.data.staleDownstreamCount === meta.staleDownstreamCount
          && previous.data.budget === meta.budget
          && previous.data.running === running
          && previous.data.streamPreview === streamPreview
          && previous.data.canUndo === canUndo
          && previous.ariaLabel === ariaLabel
        ) {
          return previous;
        }
        return {
          ...previous,
          id: node.id,
          type: "canvas-card",
          position: previous?.dragging ? previous.position : { x: node.x, y: node.y },
          ...(previous?.resizing ? {} : { width: node.width, height: node.height }),
          style: nextStyle,
          data: {
            node,
            frame: frames.get(node.id),
            linkedCount: meta.linkedCount,
            allLinksAreFiles: meta.allLinksAreFiles,
            upstreamNodes: meta.upstreamNodes,
            hasDownstream: meta.hasDownstream,
            stale: meta.stale,
            staleDownstreamCount: meta.staleDownstreamCount,
            budget: meta.budget,
            running,
            streamPreview,
            canUndo,
          },
          ariaLabel,
        };
      });
    });
  }, [board.nodes, frames, nodeGraphMeta, runningNodes, streamPreviews, undoSnapshots, kindLabel]);

  // The editor can stay mounted behind a preview. Don't carry a previous selection
  // (and its edit/delete controls) into the answer the user has just opened.
  useLayoutEffect(() => {
    if (!location) return;
    hostRef.current?.focus({ preventScroll: true });
    setHandMode(false);
    setSelectedEdges(current => current.size ? new Set() : current);
    setNodes(current => current.some(node => node.selected)
      ? current.map(node => node.selected ? { ...node, selected: false } : node)
      : current);
  }, [location]);

  // Refit only on navigation, membership or pane-size changes, never on ordinary edits.
  const locatedIds = location ? pinnedAnswerIds(board, location.source, location.answer.id) : [];
  const focusedScreenshots = focused && location?.answer.view === "validation_visual";
  const measuredGroup = locatedIds.length && locatedIds.every(id => nodes.some(node => node.id === id && node.measured?.width))
    ? JSON.stringify(locatedIds) : "";
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || !location || !measuredGroup) return;
    const ids = JSON.parse(measuredGroup) as string[];
    let frame = 0;
    let fitted: Viewport | undefined;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(async () => {
        const current = getViewport();
        // A manual pan or zoom takes precedence over the initial framing.
        if (fitted && (Math.abs(current.x - fitted.x) > 1 || Math.abs(current.y - fitted.y) > 1 ||
            Math.abs(current.zoom - fitted.zoom) > .01)) return;
        if (focusedScreenshots) {
          await setViewport(screenshotViewport(getNodesBounds(ids), host.clientWidth, host.clientHeight));
        } else {
          await fitView({ nodes: ids.map(id => ({ id })), padding: .22, minZoom: .25, maxZoom: 1.08 });
        }
        fitted = getViewport();
      });
    });
    observer.observe(host);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [location, measuredGroup, focusedScreenshots, fitView, getViewport, getNodesBounds, setViewport]);

  const selectedNodeIds = useMemo(
    () => nodes.filter(node => node.selected).map(node => node.id),
    [nodes],
  );

  const { upstreamEdgeIds, downstreamEdgeIds } = useMemo(
    () => computeConnectedEdgeSets(board, selectedNodeIds),
    [board, selectedNodeIds],
  );

  const edges = useMemo<Edge[]>(() => {
    const hasSelection = selectedNodeIds.length > 0;
    const dataEdges: Edge[] = board.edges.map(edge => {
      const isSelected = selectedEdges.has(edge.id);
      const isUpstream = upstreamEdgeIds.has(edge.id);
      const isDownstream = downstreamEdgeIds.has(edge.id);
      const modelPort = nodesById.get(edge.target)?.kind === "model3d" && edge.targetHandle;
      const signal = modelPort === "shape" || modelPort === "tool" ? "solid" : modelPort === "image" || (modelPort && isHouseView(modelPort)) ? "image" : modelPort ? "number" : undefined;
      const className = isUpstream
        ? "canvas-edge-upstream"
        : isDownstream
          ? "canvas-edge-downstream"
          : hasSelection && !isSelected
            ? "canvas-edge-dimmed"
            : undefined;
      return {
        ...edge,
        type: "smoothstep",
        selected: isSelected,
        className: [className, signal ? "model-link model-link-" + signal : ""].filter(Boolean).join(" "),
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: isSelected || isUpstream || isDownstream ? "var(--accent)" : signal ? "var(--model-" + signal + ")" : "var(--canvas-link)",
        },
        ariaLabel: `${nodesById.get(edge.source)?.title || copy.file} → ${nodesById.get(edge.target)?.title || copy.note}`,
      };
    });
    return dataEdges.concat(buildVisualEdges(board.visualEdges ?? [], selectedEdges));
  }, [board.edges, board.visualEdges, selectedEdges, selectedNodeIds.length, upstreamEdgeIds, downstreamEdgeIds, nodesById, copy.file, copy.note]);

  const changeNodes = useCallback((changes: NodeChange<FlowNode>[]) => {
    setNodes(current => applyNodeChanges(changes, current));
    const committedPositions = new Map(changes.flatMap(change =>
      change.type === "position" && !change.dragging && change.position ? [[change.id, change.position]] : []
    ));
    if (committedPositions.size > 0) {
      onChange(current => ({
        ...current,
        nodes: current.nodes.map(node => {
          const position = committedPositions.get(node.id);
          if (!position || (position.x === node.x && position.y === node.y)) return node;
          return { ...node, ...position };
        }),
      }));
    }
  }, [onChange]);

  const changeEdges = useCallback((changes: EdgeChange<Edge>[]) => {
    const selections = changes.filter(change => change.type === "select");
    if (!selections.length) return;
    setSelectedEdges(current => {
      const next = new Set(current);
      selections.forEach(change => {
        if (change.selected) next.add(change.id);
        else next.delete(change.id);
      });
      return next;
    });
  }, []);

  const onSelect = useCallback((id: string) => {
    setNodes(current => current.map(node => node.id === id ? { ...node, selected: !node.selected } : node));
  }, []);

  const onEdit = useCallback((node: CanvasNode) => setModal(isLocalNode(node) ? { type: "edit-compute", node } : { type: "edit", node }), []);
  const onViewLinks = useCallback((noteId: string) => setModal({ type: "links", noteId }), []);

  const onUpdateNode = useCallback((id: string, patch: Partial<CanvasNode>) => {
    boardRef.current = updateCanvasNode(boardRef.current, id, patch as CanvasNodePatch);
    onChange(current => updateCanvasNode(current, id, patch as CanvasNodePatch));
  }, [onChange]);

  const onResizeNode = useCallback((id: string, width: number, height: number) => {
    boardRef.current = updateCanvasNode(boardRef.current, id, { width, height });
    onChange(current => updateCanvasNode(current, id, { width, height }));
  }, [onChange]);

  const onPromptChange = useCallback((id: string, prompt: string) => {
    boardRef.current = updateCanvasNode(boardRef.current, id, { prompt });
    onChange(current => updateCanvasNode(current, id, { prompt }));
  }, [onChange]);

  const onModelChange = useCallback((id: string, modelRef: string) => {
    boardRef.current = updateCanvasNode(boardRef.current, id, { modelRef });
    onChange(current => updateCanvasNode(current, id, { modelRef }));
  }, [onChange]);

  const saveUndoSnapshot = useCallback((node: CanvasNode) => {
    if (node.kind === "table") {
      setUndoSnapshots(prev => ({
        ...prev,
        [node.id]: {
          kind: "table",
          title: node.title,
          columns: node.columns.map(col => ({ ...col })),
          rows: node.rows.map(row => ({ id: row.id, cells: { ...row.cells } })),
        },
      }));
    } else if (node.kind === "note") {
      setUndoSnapshots(prev => ({
        ...prev,
        [node.id]: {
          kind: "note",
          title: node.title,
          markdown: node.markdown,
        },
      }));
    } else if (node.kind === "tool") {
      setUndoSnapshots(prev => ({
        ...prev,
        [node.id]: {
          kind: "tool",
          title: node.title,
          lastOutput: node.lastOutput,
          lastRunAt: node.lastRunAt,
          lastError: node.lastError,
        },
      }));
    }
  }, []);

  const onUndoAi = useCallback((nodeId: string) => {
    const snapshot = undoSnapshots[nodeId];
    if (!snapshot) return;
    if (snapshot.kind === "table") {
      const patch = {
        title: snapshot.title,
        columns: snapshot.columns,
        rows: snapshot.rows,
        lastError: undefined,
      };
      boardRef.current = updateCanvasNode(boardRef.current, nodeId, patch);
      onChange(current => updateCanvasNode(current, nodeId, patch));
    } else if (snapshot.kind === "tool") {
      const patch = {
        title: snapshot.title,
        lastOutput: snapshot.lastOutput,
        lastRunAt: snapshot.lastRunAt,
        lastError: snapshot.lastError,
      };
      boardRef.current = updateCanvasNode(boardRef.current, nodeId, patch);
      onChange(current => updateCanvasNode(current, nodeId, patch));
    } else {
      const patch = {
        title: snapshot.title,
        markdown: snapshot.markdown,
        lastError: undefined,
      };
      boardRef.current = updateCanvasNode(boardRef.current, nodeId, patch);
      onChange(current => updateCanvasNode(current, nodeId, patch));
    }
    setUndoSnapshots(prev => {
      const next = { ...prev };
      delete next[nodeId];
      return next;
    });
  }, [undoSnapshots, onChange]);

  const executeSingleGraphNode = useCallback(async (
    nodeId: string,
    signal: AbortSignal,
    instructionOverride?: string,
  ): Promise<boolean> => {
    const target = boardRef.current.nodes.find(n => n.id === nodeId);
    if (!target) return false;

    if (target.kind === "tool") {
      const instruction = (instructionOverride ?? target.prompt ?? "").trim();
      if (!instruction && !target.toolName?.trim()) return false;
      const server = resolvedMcpServers.find(s => s.name === target.serverName);
      if (!target.serverName?.trim() || !server) {
        throw new Error(copy.toolServerRequired);
      }
      if (mcpServers !== undefined) {
        registerStdioMcpServers(mcpServers);
      }
      let availableTools = matchToolsForMcpServer(server, mergedDiscoveredTools);
      if (
        availableTools.length === 0 &&
        server.enabled !== false &&
        (server.type !== "stdio" || (server.url !== "stdio:unity-official-mcp" && isStdioServerApproved(server)))
      ) {
        try {
          const rawTools = await discoverMcpTools(server);
          const serverUrl = resolveMcpServerUrl(server);
          const tagged: MCPTool[] = rawTools.map(tool => ({
            ...tool,
            _mainMcpOrigin: getMcpToolOrigin(tool) ?? {
              serverName: server.name,
              serverUrl,
              remoteName: getMcpToolRemoteName(tool) || tool.name,
            },
          }));
          onToolsDiscovered(server, tagged);
          availableTools = tagged;
        } catch {
          // Let runCanvasToolNode report concrete discovery or execution errors.
        }
      }
      if (signal.aborted) return false;

      const result = await runCanvasToolNode({
        board: boardRef.current,
        nodeId,
        instruction,
        server,
        availableTools,
        config: resolvedConfig,
        workspace,
        language,
        signal,
        onStreamText: text => setStreamPreviews(prev => ({ ...prev, [nodeId]: text })),
      });
      if (signal.aborted) return false;

      const latestNode = boardRef.current.nodes.find(n => n.id === nodeId);
      if (latestNode) saveUndoSnapshot(latestNode);
      const runAt = Date.now();
      const inputHash = computeCanvasNodeInputHash(boardRef.current, nodeId);
      const artifactIds = result.producedArtifacts.map(() => createCanvasNodeId());
      boardRef.current = applyToolRunResult(boardRef.current, nodeId, result, runAt, artifactIds, inputHash);
      onChange(current => applyToolRunResult(current, nodeId, result, runAt, artifactIds, inputHash));
      return true;
    }

    if (target.kind !== "table" && target.kind !== "note") {
      return false;
    }
    const instruction = (instructionOverride ?? target.prompt ?? "").trim();
    if (!instruction) return false;

    const result = await runCanvasNodeGeneration({
      board: boardRef.current,
      nodeId,
      instruction,
      modelRef: target.modelRef,
      config: resolvedConfig,
      workspace,
      language,
      signal,
      onStreamText: text => setStreamPreviews(prev => ({ ...prev, [nodeId]: text })),
    });
    if (signal.aborted) return false;

    const latestNode = boardRef.current.nodes.find(n => n.id === nodeId);
    if (latestNode) saveUndoSnapshot(latestNode);
    const patch = canvasRunResultToPatch(result, latestNode);
    if (
      result.kind === "table" &&
      result.title &&
      latestNode?.kind === "table" &&
      latestNode.title === labels.zh.tableDefaultTitle
    ) {
      (patch as Partial<CanvasTableNode>).title = result.title;
    }
    boardRef.current = updateCanvasNode(boardRef.current, nodeId, patch);
    onChange(current => updateCanvasNode(current, nodeId, patch));
    return true;
  }, [
    resolvedMcpServers, mcpServers, mergedDiscoveredTools, onToolsDiscovered,
    resolvedConfig, workspace, language, copy.toolServerRequired, saveUndoSnapshot, onChange,
  ]);

  const startNodeRun = useCallback((nodeId: string, instructionOverride?: string) => {
    if (runControllersRef.current.has(nodeId)) return;
    const target = boardRef.current.nodes.find(n => n.id === nodeId);
    if (!target) return;
    const instruction = (instructionOverride ?? ("prompt" in target ? target.prompt : "") ?? "").trim();
    const runnable =
      target.kind === "tool"
        ? Boolean(instruction || target.toolName?.trim())
        : (target.kind === "table" || target.kind === "note") && Boolean(instruction);
    if (!runnable) return;

    const controller = new AbortController();
    runControllersRef.current.set(nodeId, controller);
    setRunningNodes(prev => ({ ...prev, [nodeId]: true }));
    setStreamPreviews(prev => ({ ...prev, [nodeId]: "" }));
    boardRef.current = updateCanvasNode(boardRef.current, nodeId, { lastError: undefined });
    onChange(current => updateCanvasNode(current, nodeId, { lastError: undefined }));

    void executeSingleGraphNode(nodeId, controller.signal, instructionOverride)
      .catch(err => {
        if (err instanceof Error && err.name === "AbortError") return;
        const message = err instanceof Error ? err.message : String(err);
        boardRef.current = updateCanvasNode(boardRef.current, nodeId, { lastError: message });
        onChange(current => updateCanvasNode(current, nodeId, { lastError: message }));
      })
      .finally(() => {
        runControllersRef.current.delete(nodeId);
        setRunningNodes(prev => {
          const next = { ...prev };
          delete next[nodeId];
          return next;
        });
        setStreamPreviews(prev => {
          const next = { ...prev };
          delete next[nodeId];
          return next;
        });
      });
  }, [executeSingleGraphNode, onChange]);

  const onRunAi = useCallback((nodeId: string) => {
    startNodeRun(nodeId);
  }, [startNodeRun]);

  const onAbortAi = useCallback((nodeId: string) => {
    runControllersRef.current.get(nodeId)?.abort();
    if (cascadeProgress?.currentNodeId === nodeId) {
      cascadeControllerRef.current?.abort();
    }
  }, [cascadeProgress]);

  const runCascade = useCallback((startNodeId: string, includeSelf: boolean, staleOnly = false) => {
    const plan = planDownstreamExecution(boardRef.current, startNodeId, includeSelf);
    if (!plan.length) return;
    cascadeControllerRef.current?.abort();
    const controller = new AbortController();
    cascadeControllerRef.current = controller;

    let finished = 0;
    const titleOf = (id: string) => boardRef.current.nodes.find(n => n.id === id)?.title ?? "";
    setCascadeProgress({
      total: plan.length,
      completed: 0,
      currentNodeId: plan[0],
      currentTitle: titleOf(plan[0]),
    });

    void (async () => {
      for (const nodeId of plan) {
        if (controller.signal.aborted) break;
        const node = boardRef.current.nodes.find(candidate => candidate.id === nodeId);
        if (!node) continue;
        const runnable =
          node.kind === "tool"
            ? Boolean(node.prompt?.trim() || node.toolName?.trim())
            : (node.kind === "note" || node.kind === "table") && Boolean(node.prompt?.trim());
        const isExplicitStart = nodeId === startNodeId && includeSelf;
        const upToDate = staleOnly && !isExplicitStart &&
          (node.kind === "note" || node.kind === "table" || node.kind === "tool") &&
          typeof node.lastRunAt === "number" &&
          !isCanvasNodeStale(boardRef.current, nodeId);
        if (!runnable || upToDate) {
          finished += 1;
          setCascadeProgress(prev => prev ? { ...prev, completed: finished } : null);
          continue;
        }
        setRunningNodes(prev => ({ ...prev, [nodeId]: true }));
        setStreamPreviews(prev => ({ ...prev, [nodeId]: "" }));
        setCascadeProgress({
          total: plan.length,
          completed: finished,
          currentNodeId: nodeId,
          currentTitle: titleOf(nodeId),
        });
        boardRef.current = updateCanvasNode(boardRef.current, nodeId, { lastError: undefined });
        onChange(current => updateCanvasNode(current, nodeId, { lastError: undefined }));
        try {
          await executeSingleGraphNode(nodeId, controller.signal);
          finished += 1;
          setCascadeProgress(prev => prev ? { ...prev, completed: finished } : null);
        } catch (err) {
          if (!(err instanceof Error && err.name === "AbortError")) {
            const message = err instanceof Error ? err.message : String(err);
            boardRef.current = updateCanvasNode(boardRef.current, nodeId, { lastError: message });
            onChange(current => updateCanvasNode(current, nodeId, { lastError: message }));
          }
          break;
        } finally {
          setRunningNodes(prev => {
            const next = { ...prev };
            delete next[nodeId];
            return next;
          });
          setStreamPreviews(prev => {
            const next = { ...prev };
            delete next[nodeId];
            return next;
          });
        }
      }
    })().finally(() => {
      if (cascadeControllerRef.current === controller) {
        cascadeControllerRef.current = null;
        setCascadeProgress(null);
      }
    });
  }, [executeSingleGraphNode, onChange]);

  const onCascadeFromBar = useCallback((nodeId: string) => {
    const target = boardRef.current.nodes.find(n => n.id === nodeId);
    const hasPrompt = Boolean(
      target && (
        ((target.kind === "table" || target.kind === "note") && target.prompt?.trim()) ||
        (target.kind === "tool" && (target.prompt?.trim() || target.toolName?.trim()))
      ),
    );
    runCascade(nodeId, hasPrompt);
  }, [runCascade]);

  const onCascadeStale = useCallback((nodeId: string) => {
    runCascade(nodeId, false, true);
  }, [runCascade]);

  const onBindNote = useCallback((nodeId: string) => {
    setModal({ type: "bind-note", nodeId });
  }, []);

  const onSyncNote = useCallback((nodeId: string) => {
    const node = boardRef.current.nodes.find(n => n.id === nodeId);
    if (!node || node.kind !== "note" || !node.binding || !workspace) return;
    setImportError("");
    void syncNoteToWorkspaceFile(node, workspace)
      .then(lastSyncedAt => {
        onChange(current => updateCanvasNode(current, nodeId, {
          binding: { ...node.binding!, lastSyncedAt },
        }));
      })
      .catch(err => setImportError(err instanceof Error ? err.message : String(err)));
  }, [workspace, onChange]);

  const onReloadNote = useCallback((nodeId: string) => {
    const node = boardRef.current.nodes.find(n => n.id === nodeId);
    if (!node || node.kind !== "note" || !node.binding || !workspace) return;
    setImportError("");
    void reloadNoteFromWorkspaceFile(node, workspace)
      .then(({ markdown, loadedAt }) => {
        saveUndoSnapshot(node);
        onChange(current => updateCanvasNode(current, nodeId, {
          markdown,
          binding: { ...node.binding!, lastSyncedAt: loadedAt },
        }));
      })
      .catch(err => setImportError(err instanceof Error ? err.message : String(err)));
  }, [workspace, onChange, saveUndoSnapshot]);

  const onExportTableJson = useCallback((nodeId: string) => {
    const node = boardRef.current.nodes.find(n => n.id === nodeId);
    if (!node || node.kind !== "table") return;
    downloadTextFile(`${slugifyFilename(node.title, "table")}.json`, tableToJson(node), "application/json;charset=utf-8");
  }, []);

  const onExportTableCsv = useCallback((nodeId: string) => {
    const node = boardRef.current.nodes.find(n => n.id === nodeId);
    if (!node || node.kind !== "table") return;
    downloadTextFile(`${slugifyFilename(node.title, "table")}.csv`, tableToCsv(node), "text/csv;charset=utf-8");
  }, []);

  const onBindTable = useCallback((nodeId: string) => {
    setModal({ type: "bind-table", nodeId });
  }, []);

  const onSyncTable = useCallback((nodeId: string) => {
    const node = boardRef.current.nodes.find(n => n.id === nodeId);
    if (!node || node.kind !== "table" || !node.binding || !workspace) return;
    setImportError("");
    void syncTableToWorkspaceFile(node, workspace)
      .then(lastSyncedAt => {
        onChange(current => updateCanvasNode(current, nodeId, {
          binding: { ...node.binding!, lastSyncedAt },
        }));
      })
      .catch(err => setImportError(err instanceof Error ? err.message : String(err)));
  }, [workspace, onChange]);

  const onReloadTable = useCallback((nodeId: string) => {
    const node = boardRef.current.nodes.find(n => n.id === nodeId);
    if (!node || node.kind !== "table" || !node.binding || !workspace) return;
    setImportError("");
    void reloadTableFromWorkspaceFile(node, workspace)
      .then(data => {
        saveUndoSnapshot(node);
        onChange(current => updateCanvasNode(current, nodeId, {
          columns: data.columns,
          rows: data.rows,
          binding: { ...node.binding!, lastSyncedAt: Date.now() },
        }));
      })
      .catch(err => setImportError(err instanceof Error ? err.message : String(err)));
  }, [workspace, onChange, saveUndoSnapshot]);

  const onExpandTable = useCallback((nodeId: string) => {
    setModal({ type: "expand-table", nodeId });
  }, []);

  const onExpandPrompt = useCallback((nodeId: string) => {
    setModal({ type: "expand-prompt", nodeId });
  }, []);

  const onPreviewAsset = useCallback((node: CanvasAssetNode, content: CanvasAssetContent | null) => {
    setModal({ type: "preview-asset", node, content });
  }, []);

  const onPromoteAsset = useCallback((nodeId: string) => {
    setModal({ type: "promote-asset", nodeId });
  }, []);

  const fetchWebNode = useCallback((nodeId: string, urlOverride?: string) => {
    const target = boardRef.current.nodes.find(n => n.id === nodeId);
    const url = urlOverride ?? (target?.kind === "web" ? target.url : "");
    if (!url) return;
    onChange(current => updateCanvasNode(current, nodeId, {
      url,
      status: "loading",
      error: undefined,
    }));
    void fetchCanvasWebPage(url)
      .then(result => {
        onChange(current => updateCanvasNode(current, nodeId, {
          url: result.finalUrl || url,
          fetchedTitle: result.title || undefined,
          title: result.title || target?.title || url,
          markdown: result.markdown,
          fetchedAt: Date.now(),
          status: "ready",
          error: undefined,
        }));
      })
      .catch(err => {
        const message = err instanceof Error ? err.message : String(err);
        onChange(current => updateCanvasNode(current, nodeId, {
          status: "error",
          error: message,
        }));
      });
  }, [onChange]);

  const onEditWebUrl = useCallback((node: CanvasWebNode) => {
    setModal({ type: "web", node });
  }, []);

  const onPreviewWeb = useCallback((node: CanvasWebNode) => {
    setModal({ type: "preview-web", node });
  }, []);

  const getPlacement = useCallback((isBulk: boolean, width = CARD_WIDTH) => {
    const rect = hostRef.current?.getBoundingClientRect();
    if (!rect) return { origin: { x: 32, y: 40 }, columns: 1 };
    // Start with a centered card. Fill usable slots on both sides before wrapping.
    // Counting the whole viewport from a centered origin pushed the third card out of view.
    const step = (CARD_WIDTH + CARD_GAP) * zoom;
    const center = Math.max(16, (rect.width - width * zoom) / 2);
    const left = isBulk ? 30 : boardRef.current.nodes.length ? center - Math.floor((center - 16) / step) * step : center;
    const start = screenToFlowPosition({
      x: rect.left + left,
      y: rect.top + Math.min(100, rect.height * 0.2),
    });
    const columns = Math.max(1, 1 + Math.floor((rect.width - left - 16 - width * zoom) / step));
    return { origin: start, columns };
  }, [screenToFlowPosition, zoom]);

  const [startScanId, setStartScanId] = useState<string>();
  const [newGroup, setNewGroup] = useState<string[]>([]);
  useLayoutEffect(() => {
    if (!newGroup.length || !newGroup.every(id => nodes.some(n => n.id === id && n.measured?.width))) return;
    const raf = requestAnimationFrame(() => {
      void fitView({ nodes: newGroup.map(id => ({ id })), padding: .18, maxZoom: 1.05 });
      setNewGroup([]);
    });
    return () => cancelAnimationFrame(raf);
  }, [newGroup, nodes, fitView]);

  const insertGroup = useCallback((group: CanvasBoard, position?: XYPosition) => {
    const { origin, columns } = getPlacement(true);
    const first = group.nodes[0];
    const single = group.nodes.length === 1 && isLocalNode(first) && first.kind !== "impact" && first.kind !== "structure";
    const width = Math.max(...group.nodes.map(n => n.x + getCanvasNodeSize(n).width));
    const height = Math.max(...group.nodes.map(n => n.y + getCanvasNodeSize(n).height));
    // Keep input sources on the left and make successive single additions easy to wire.
    const lane = first.kind === "calculate" ? 1 : first.kind === "display" || first.kind === "check" ? 2 : 0;
    const start = position ?? (single ? { ...origin, x: origin.x + Math.min(lane, columns - 1) * 346 } : origin);
    const offset = placeCard(boardRef.current.nodes, start, single ? 1 : columns, 0, { width, height });
    onChange(current => {
      return {
        ...current, schemaVersion: Math.max(current.schemaVersion, group.schemaVersion) as CanvasBoard["schemaVersion"],
        nodes: current.nodes.concat(group.nodes.map(n => ({ ...n, x: offset.x + n.x, y: offset.y + n.y }))),
        edges: current.edges.concat(group.edges),
        ...(group.visualEdges ? { visualEdges: (current.visualEdges ?? []).concat(group.visualEdges) } : {}),
      };
    });
    const host = hostRef.current;
    const viewport = getViewport();
    const fits = host && offset.x * viewport.zoom + viewport.x > 8 && offset.y * viewport.zoom + viewport.y > 8 &&
      (offset.x + width) * viewport.zoom + viewport.x < host.clientWidth - 8 &&
      (offset.y + height) * viewport.zoom + viewport.y < host.clientHeight - 60;
    setNewGroup(single && fits ? [] : group.nodes.map(n => n.id));
    setHandMode(false);
    setSelectedEdges(new Set());
    setNodes(current => current.map(n => n.selected ? { ...n, selected: false } : n));
    closeModal();
  }, [getPlacement, getViewport, onChange, closeModal]);

  const addExperiment = useCallback((graph: LocalGraph, position?: XYPosition) => {
    const group = appendExperiment(createCanvasBoard(), graph, { x: 0, y: 0 });
    const scan = group.nodes.find(n => n.kind === "impact" || n.kind === "structure");
    if (scan) setStartScanId(scan.id);
    insertGroup(group, position);
  }, [insertGroup]);

  const onAnalyze = useCallback((path: string, review = false, position?: XYPosition) => {
    if (!workspace) return;
    const graph = readImpact({ path, ...(review ? { review: { minutesPerFile: 8, budgetMinutes: 120 } } : {}) }, language);
    if (graph) addExperiment(graph, position);
  }, [language, workspace, addExperiment]);

  const onStructure = useCallback((path: string, domain?: StructureDomain, position?: XYPosition) => {
    if (!workspace) return;
    const graph = readStructure({ path, ...(domain ? { domain } : {}) }, language);
    if (graph) addExperiment(graph, position);
  }, [language, workspace, addExperiment]);

  const onAddZeroCheck = useCallback((id: string) => {
    const board = boardRef.current;
    const source = board.nodes.find(n => n.id === id);
    if (source?.kind !== "structure" || source.metric !== "failures") return;
    const outputs = new Set(board.edges.filter(e => e.source === id).map(e => e.target));
    const existing = board.nodes.find(n => outputs.has(n.id) && n.kind === "check" && n.op === "eq" && n.threshold === 0);
    if (existing) return setNewGroup([id, existing.id]);
    const target = defaultLocalNode("check", language);
    if (target.kind !== "check") return;
    const size = getCanvasNodeSize(source), checkSize = getCanvasNodeSize(target);
    const pos = placeCard(board.nodes, {
      x: source.x + size.width + 106, y: source.y + (size.height - checkSize.height) / 2,
    }, 1, 0, checkSize);
    const check = { ...target, ...pos, op: "eq" as const, threshold: 0 };
    onChange(current => {
      if (!current.nodes.some(n => n.id === id && n.kind === "structure" && n.metric === "failures")) return current;
      return addCanvasEdge({ ...current, nodes: [...current.nodes, check] }, id, check.id, "value");
    });
    setNewGroup([id, check.id]);
  }, [language, onChange]);

  const onExpandStructure = useCallback((diagram: CanvasBoard) => {
    if (!diagram.visualEdges?.length) return;
    const existing = expandedStructureIds(boardRef.current, diagram);
    if (existing) return setNewGroup(existing);
    const bottom = boardRef.current.nodes.reduce((y, n) => Math.max(y, n.y + getCanvasNodeSize(n).height), 0);
    insertGroup(diagram, { x: 48, y: bottom + 160 });
  }, [insertGroup]);

  const onExpandRoute = useCallback((route: ImportRoute) => {
    const existing = expandedRouteIds(boardRef.current, route);
    if (existing) {
      setNewGroup(existing);
      return;
    }
    const group = createCanvasBoard();
    const loop = route[0].path === route[route.length - 1]?.path;
    group.nodes = (loop ? route.slice(0, -1) : route).map(({ path, line }, i) => {
      const row = Math.floor(i / 3);
      return { id: createCanvasNodeId(), kind: "file", title: canvasFileTitle(path), path, referenceLine: line || undefined,
        x: (row % 2 ? 2 - (i % 3) : i % 3) * 398, y: row * 224 };
    });
    group.visualEdges = route.slice(0, -1).map((step, i) => ({
      id: createCanvasNodeId(), source: group.nodes[i].id, target: group.nodes[(i + 1) % group.nodes.length].id,
      label: importLabel(step, language),
    }));
    const bottom = boardRef.current.nodes.reduce((y, n) => Math.max(y, n.y + getCanvasNodeSize(n).height), 0);
    insertGroup(group, { x: 48, y: bottom + 420 });
  }, [insertGroup, language]);

  const onPinStructureSlice = useCallback((req: {
    nodeId: string;
    path: string;
    title: string;
    focus: number;
    method?: string;
    snapshot: StructureSnapshot;
  }) => {
    void (async () => {
      const content = workspace ? await readFile(req.path, workspace).catch(() => undefined) : undefined;
      const range = inferStructureSliceRange(req.snapshot, req.focus, req.method, content);
      const existing = boardRef.current.nodes.find(
        (n): n is CanvasFileNode =>
          n.kind === "file" &&
          n.path === req.path &&
          n.range?.startLine === range.startLine &&
          n.range?.endLine === range.endLine,
      );
      if (existing) {
        void fitView({ nodes: [{ id: existing.id }], padding: 0.25, maxZoom: 1 });
        return;
      }
      const source = boardRef.current.nodes.find(n => n.id === req.nodeId);
      const anchor: XYPosition = source
        ? { x: source.x + getCanvasNodeSize(source).width + CARD_GAP, y: source.y }
        : { x: 400, y: 80 };
      const id = createCanvasNodeId();
      onChange(current => ({
        ...current,
        nodes: [
          ...current.nodes,
          {
            id,
            kind: "file",
            title: req.title || canvasFileTitle(req.path),
            path: req.path,
            referenceLine: range.startLine,
            range,
            ...placeCard(current.nodes, anchor, 1, 0, { width: CARD_WIDTH, height: ROW_HEIGHT }),
          },
        ],
      }));
    })();
  }, [workspace, fitView, onChange]);

  const onOpenMarkdownAsNote = useCallback((req: { nodeId: string; path: string; title: string }) => {
    const existing = boardRef.current.nodes.find(
      (n): n is CanvasNoteNode => n.kind === "note" && n.binding?.path === req.path,
    );
    if (existing) {
      void fitView({ nodes: [{ id: existing.id }], padding: 0.25, maxZoom: 1 });
      return;
    }
    void (async () => {
      const content = workspace ? await readFile(req.path, workspace).catch(() => "") : "";
      const source = boardRef.current.nodes.find(n => n.id === req.nodeId);
      const anchor: XYPosition = source
        ? { x: source.x + getCanvasNodeSize(source).width + CARD_GAP, y: source.y }
        : { x: 400, y: 80 };
      const id = createCanvasNodeId();
      onChange(current => ({
        ...current,
        nodes: [
          ...current.nodes,
          {
            id,
            kind: "note",
            title: req.title || canvasFileTitle(req.path),
            markdown: content,
            binding: { path: req.path, lastSyncedAt: Date.now() },
            ...placeCard(current.nodes, anchor, 1),
          },
        ],
      }));
    })();
  }, [workspace, fitView, onChange]);

  const cardActions = useMemo<CardActionsValue>(() => ({
    copy, language, workspace, config: resolvedConfig, canImportFiles,
    startScanId, onAnalyze, onStructure, onAddZeroCheck, onExpandStructure, onExpandRoute,
    onSelect, onEdit, onPreview: onPreviewFile, onDraft: onDraftFromNote, onViewLinks,
    onUpdateNode, onResizeNode, onPromptChange, onModelChange,
    onRunAi, onAbortAi, onCascadeFromBar, onCascadeStale, onUndoAi,
    onBindNote, onSyncNote, onReloadNote, onHandOffToChat, onPinStructureSlice, onOpenMarkdownAsNote,
    onExportTableJson, onExportTableCsv, onBindTable, onSyncTable, onReloadTable,
    onExpandTable, onExpandPrompt, onPreviewAsset, onPromoteAsset, onOpenArt,
    onRefreshWeb: fetchWebNode, onEditWebUrl, onPreviewWeb,
    mcpServers: resolvedMcpServers, discoveredTools: mergedDiscoveredTools, onOpenMcpSettings, onToolsDiscovered,
    autoEditNoteId, onConsumeAutoEdit,
  }), [
    copy, language, workspace, resolvedConfig, canImportFiles,
    startScanId, onAnalyze, onStructure, onAddZeroCheck, onExpandStructure, onExpandRoute,
    onSelect, onEdit, onPreviewFile, onDraftFromNote, onViewLinks,
    onUpdateNode, onResizeNode, onPromptChange, onModelChange,
    onRunAi, onAbortAi, onCascadeFromBar, onCascadeStale, onUndoAi,
    onBindNote, onSyncNote, onReloadNote, onHandOffToChat, onPinStructureSlice, onOpenMarkdownAsNote,
    onExportTableJson, onExportTableCsv, onBindTable, onSyncTable, onReloadTable,
    onExpandTable, onExpandPrompt, onPreviewAsset, onPromoteAsset, onOpenArt,
    fetchWebNode, onEditWebUrl, onPreviewWeb,
    resolvedMcpServers, mergedDiscoveredTools, onOpenMcpSettings, onToolsDiscovered,
    autoEditNoteId, onConsumeAutoEdit,
  ]);

  const moveEnd = useCallback((_event: unknown, viewport: Viewport) => {
    // With panOnScroll, React Flow can deliver a previous move's end during
    // the next fit animation. Persisting that stale position cancels the fit.
    if (!sameViewport(viewport, getViewport())) return;
    onChange(current => sameViewport(current.viewport, viewport) ? current : { ...current, viewport });
  }, [getViewport, onChange]);

  const isValidConnection = useCallback(({ source, target, targetHandle }: Connection | Edge) =>
    !!source && !!target && canConnectCanvasNodes(boardRef.current, source, target, targetHandle),
  []);

  const connect = useCallback((sourceIds: string[], target: string) => {
    onChange(current => addCanvasConnections(current, sourceIds, target));
  }, [onChange]);

  const selectedFiles = selectedNodeIds.filter(id => nodesById.get(id)?.kind === "file");
  const selectedFilesOnly = selectedFiles.length > 0 && selectedFiles.length === selectedNodeIds.length;
  const validAnyTargets = useMemo(() => {
    if (!selectedNodeIds.length) return [];
    return board.nodes.filter(candidate =>
      selectedNodeIds.some(sourceId => canConnectCanvasNodes(board, sourceId, candidate.id)),
    );
  }, [board, selectedNodeIds]);

  const selectedLinkIds = edges.filter(edge => edge.selected).map(edge => edge.id);
  const selectionCount = selectedNodeIds.length + selectedLinkIds.length;
  const inspected = focused && !filesVisible && selectedNodeIds.length === 1 ? nodesById.get(selectedNodeIds[0]) : undefined;

  const removeSelected = () => {
    const edgeIds = new Set(selectedLinkIds);
    onChange(current => {
      const next = removeCanvasNodes(current, selectedNodeIds);
      return edgeIds.size ? {
        ...next,
        edges: next.edges.filter(edge => !edgeIds.has(edge.id)),
        ...(next.visualEdges ? { visualEdges: next.visualEdges.filter(edge => !edgeIds.has(edge.id)) } : {}),
      } : next;
    });
    setSelectedEdges(new Set());
  };

  const saveCard = (node: CanvasNode | null, title: string, markdown: string, position?: XYPosition, range?: CanvasFileRange) => {
    if (node) {
      onChange(current => ({
        ...current,
        nodes: current.nodes.map(item =>
          item.id !== node.id ? item
            : item.kind === "note" ? { ...item, title, markdown }
            : item.kind === "file" ? { ...item, title, ...(range ? { range } : { range: undefined }) }
            : { ...item, title }),
      }));
    } else {
      const id = createCanvasNodeId();
      const { origin, columns } = getPlacement(false);
      const pos = position ?? placeCard(boardRef.current.nodes, origin, columns);
      onChange(current => ({
        ...current,
        nodes: [...current.nodes, { kind: "note", id, title, markdown, ...pos }],
      }));
    }
    closeModal();
  };

  const addFiles = useCallback((paths: string[], atPosition?: XYPosition) => {
    const ids = paths.map(createCanvasNodeId);
    const { origin, columns } = getPlacement(true);
    const start = atPosition ?? origin;
    onChange(current => {
      const alreadyAdded = new Set(current.nodes.flatMap(node => node.kind === "file" ? [node.path] : []));
      const nextNodes = [...current.nodes];
      paths.forEach((path, index) => {
        if (alreadyAdded.has(path)) return;
        nextNodes.push({ kind: "file", id: ids[index], title: canvasFileTitle(path), path, ...placeCard(nextNodes, start, columns, index) });
        alreadyAdded.add(path);
      });
      return nextNodes.length === current.nodes.length ? current : { ...current, nodes: nextNodes };
    });
  }, [getPlacement, onChange]);

  const addAssets = useCallback((metas: CanvasAssetMeta[], atPosition?: XYPosition) => {
    if (!metas.length) return;
    const { origin, columns } = getPlacement(metas.length > 1);
    const start = atPosition ?? origin;
    onChange(current => {
      const nextNodes = [...current.nodes];
      metas.forEach((meta, index) => {
        const pos = index === 0 && atPosition ? atPosition : placeCard(nextNodes, start, columns, index);
        nextNodes.push(createAssetNode(pos, meta));
      });
      return { ...current, nodes: nextNodes };
    });
  }, [getPlacement, onChange]);

  const createTableAt = useCallback((atPosition?: XYPosition) => {
    const { origin, columns } = getPlacement(false, TABLE_DEFAULT_WIDTH);
    const pos = atPosition ?? placeCard(boardRef.current.nodes, origin, columns, 0, {
      width: TABLE_DEFAULT_WIDTH,
      height: TABLE_DEFAULT_HEIGHT,
    });
    const newTable = createDefaultTableNode(pos, copy.tableDefaultTitle);
    onChange(current => ({ ...current, nodes: [...current.nodes, newTable] }));
    requestAnimationFrame(() => {
      setNodes(current => current.map(n => ({ ...n, selected: n.id === newTable.id })));
    });
  }, [getPlacement, copy.tableDefaultTitle, onChange]);

  const createToolAt = useCallback((atPosition?: XYPosition) => {
    const { origin, columns } = getPlacement(false, TOOL_DEFAULT_WIDTH);
    const pos = atPosition ?? placeCard(boardRef.current.nodes, origin, columns, 0, {
      width: TOOL_DEFAULT_WIDTH,
      height: TOOL_DEFAULT_HEIGHT,
    });
    const newTool = createDefaultToolNode(pos, copy.toolDefaultTitle);
    onChange(current => ({ ...current, nodes: [...current.nodes, newTool] }));
    requestAnimationFrame(() => {
      setNodes(current => current.map(n => ({ ...n, selected: n.id === newTool.id })));
    });
  }, [getPlacement, copy.toolDefaultTitle, onChange]);

  const addWebAt = useCallback((url: string, atPosition?: XYPosition) => {
    const { origin, columns } = getPlacement(false);
    const pos = atPosition ?? placeCard(boardRef.current.nodes, origin, columns);
    const newWeb = createWebNode(pos, url);
    newWeb.status = "loading";
    boardRef.current = { ...boardRef.current, nodes: [...boardRef.current.nodes, newWeb] };
    onChange(current => ({ ...current, nodes: [...current.nodes, newWeb] }));
    fetchWebNode(newWeb.id, url);
  }, [getPlacement, onChange, fetchWebNode]);

  const createNoteAt = useCallback((atPosition?: XYPosition) => {
    const { origin, columns } = getPlacement(false, NOTE_DEFAULT_WIDTH);
    const pos = atPosition ?? placeCard(boardRef.current.nodes, origin, columns, 0, {
      width: NOTE_DEFAULT_WIDTH,
      height: NOTE_DEFAULT_HEIGHT,
    });
    const newNote: CanvasNoteNode = {
      id: createCanvasNodeId(),
      kind: "note",
      title: copy.noteTitle,
      markdown: "",
      width: NOTE_DEFAULT_WIDTH,
      height: NOTE_DEFAULT_HEIGHT,
      ...pos,
    };
    onChange(current => ({ ...current, nodes: [...current.nodes, newNote] }));
    setAutoEditNoteId(newNote.id);
    requestAnimationFrame(() => {
      setNodes(current => current.map(n => ({ ...n, selected: n.id === newNote.id })));
    });
  }, [getPlacement, copy.noteTitle, onChange]);

  const startPicker = useCallback(async (atPosition?: XYPosition) => {
    if (fileImport.current) return;
    const request = new AbortController();
    fileImport.current = request;
    setImporting(true);
    setImportError("");
    try {
      const paths = await onImportFiles();
      if (!request.signal.aborted && paths.length) addFiles(paths, atPosition);
    } catch (err) {
      if (!request.signal.aborted) setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      fileImport.current = null;
      if (!request.signal.aborted) setImporting(false);
    }
  }, [onImportFiles, addFiles]);

  const startAssetPicker = useCallback(async (atPosition?: XYPosition) => {
    if (assetImport.current) return;
    const request = new AbortController();
    assetImport.current = request;
    setImportingAssets(true);
    setImportError("");
    try {
      const metas = await onImportExternalAssets();
      if (!request.signal.aborted && metas.length) addAssets(metas, atPosition);
    } catch (err) {
      if (!request.signal.aborted) setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      assetImport.current = null;
      if (!request.signal.aborted) setImportingAssets(false);
    }
  }, [onImportExternalAssets, addAssets]);

  const handleContextMenuAction = useCallback((action: CanvasContextMenuAction) => {
    switch (action.type) {
      case "art":
        setArtDialog({ position: action.flowPosition, initial: action.nodeId });
        break;
      case "model3d":
        setModelDialog({ type: "start", position: action.flowPosition });
        break;
      case "model-image":
        setModelDialog({ type: "start", selected: action.nodeId });
        break;
      case "compute":
        setModal({ type: "compute", position: action.flowPosition });
        break;
      case "structure":
        onStructure(action.path, action.domain);
        break;
      case "impact":
        onAnalyze(action.path);
        break;
      case "new-table":
        createTableAt(action.flowPosition);
        break;
      case "new-note":
        createNoteAt(action.flowPosition);
        break;
      case "new-tool":
        createToolAt(action.flowPosition);
        break;
      case "add-web":
        setModal({ type: "web", node: null, position: action.flowPosition });
        break;
      case "import-asset":
        void startAssetPicker(action.flowPosition);
        break;
      case "add-file":
        void startPicker(action.flowPosition);
        break;
      case "run-node":
        onRunAi(action.nodeId);
        break;
      case "run-cascade":
        runCascade(action.nodeId, false);
        break;
      case "run-cascade-stale":
        onCascadeStale(action.nodeId);
        break;
      case "add-visual-edge": {
        const other = boardRef.current.nodes.find(n => n.id !== action.nodeId)?.id ?? "";
        setModal({ type: "visual-edge", sourceId: action.nodeId, targetId: other });
        break;
      }
      case "bind-note":
        onBindNote(action.nodeId);
        break;
      case "sync-note":
        onSyncNote(action.nodeId);
        break;
      case "reload-note":
        onReloadNote(action.nodeId);
        break;
      case "send-to-chat":
        onDraftFromNote(action.nodeId);
        break;
      case "bind-table":
        onBindTable(action.nodeId);
        break;
      case "sync-table":
        onSyncTable(action.nodeId);
        break;
      case "reload-table":
        onReloadTable(action.nodeId);
        break;
      case "export-table-json":
        onExportTableJson(action.nodeId);
        break;
      case "export-table-csv":
        onExportTableCsv(action.nodeId);
        break;
      case "promote-asset":
        onPromoteAsset(action.nodeId);
        break;
      case "refresh-web":
        fetchWebNode(action.nodeId);
        break;
      case "open-web": {
        const node = boardRef.current.nodes.find(n => n.id === action.nodeId);
        if (node?.kind === "web") openExternalWebUrl(node.url);
        break;
      }
      case "open-mcp-settings":
        onOpenMcpSettings?.();
        break;
      case "duplicate-node": {
        onChange(current => duplicateCanvasNode(current, action.nodeId).board);
        break;
      }
      case "delete-node": {
        onChange(current => removeCanvasNodes(current, [action.nodeId]));
        break;
      }
    }
  }, [
    onAnalyze, onStructure, createNoteAt, createTableAt, createToolAt, startAssetPicker, startPicker, onRunAi, runCascade, onCascadeStale, onDraftFromNote,
    onBindNote, onSyncNote, onReloadNote,
    onBindTable, onSyncTable, onReloadTable, onExportTableJson, onExportTableCsv,
    onPromoteAsset, fetchWebNode, onOpenMcpSettings, onChange,
  ]);

  const handlePaneContextMenu = useCallback((event: MouseEvent | React.MouseEvent) => {
    event.preventDefault();
    if ("stopPropagation" in event && typeof event.stopPropagation === "function") {
      event.stopPropagation();
    }
    const flowPosition = screenToFlowPosition({ x: event.clientX, y: event.clientY });
    setContextMenu({ x: event.clientX, y: event.clientY, target: { type: "pane", flowPosition } });
  }, [screenToFlowPosition]);

  const handleNodeContextMenu = useCallback((event: React.MouseEvent, flowNode: FlowNode) => {
    event.preventDefault();
    event.stopPropagation();
    const flowPosition = screenToFlowPosition({ x: event.clientX, y: event.clientY });
    setContextMenu({
      x: event.clientX,
      y: event.clientY,
      target: {
        type: "node",
        node: flowNode.data.node,
        flowPosition,
      },
    });
  }, [screenToFlowPosition]);

  const handleViewportDragOver = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (event.dataTransfer.types.includes(WORKSPACE_FILE_MIME)) {
      const card = (event.target as Element).closest<HTMLElement>("[data-canvas-node]");
      setFileDropTarget(card?.dataset.canvasNode ?? "");
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }, []);

  const handleViewportDrop = useCallback(async (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setImportError("");
    const dropPos = screenToFlowPosition({ x: event.clientX, y: event.clientY });
    const dt = event.dataTransfer;
    setFileDropTarget(null);
    if (dt.types.includes(WORKSPACE_FILE_MIME)) {
      event.stopPropagation();
      const host = event.currentTarget;
      const targetId = (event.target as Element).closest<HTMLElement>("[data-canvas-node]")?.dataset.canvasNode;
      const currentHost = () => host === hostRef.current && host.isConnected && !host.closest("[inert]");
      try {
        const path = await resolveWorkspaceFileDrag(dt, workspace, language);
        if (!currentHost()) return;
        const target = targetId && boardRef.current.nodes.find(node => node.id === targetId);
        if (targetId && (!target || !["note", "tool", "table"].includes(target.kind))) {
          throw new Error(language === "zh" ? "请放到笔记、表格、工具或空白处。" : "Drop on a note, table, tool or empty space.");
        }
        const existing = boardRef.current.nodes.find(node => node.kind === "file" && node.path === path);
        const id = existing?.id ?? createCanvasNodeId();
        if (existing && !target) {
          void fitView({ nodes: [{ id }], padding: .2, maxZoom: 1 });
          return;
        }
        const position = target ? { x: target.x - CARD_WIDTH - 72, y: target.y } : dropPos;
        onChange(current => {
          const next: CanvasBoard = existing ? current : {
            ...current, nodes: [...current.nodes, { kind: "file", id, title: canvasFileTitle(path), path,
              ...placeCard(current.nodes, position, 1) }],
          };
          return target ? addCanvasEdge(next, id, target.id) : next;
        });
      } catch (error) {
        if (currentHost()) setImportError(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    const workspacePaths: string[] = [];
    const externalPaths: string[] = [];
    const rawFiles: File[] = [];

    if (dt.files && dt.files.length > 0) {
      for (const file of Array.from(dt.files)) {
        const nativePath = (file as File & { path?: string }).path;
        if (nativePath) {
          const rel = canImportFiles && workspace ? canvasRelativeFilePath(workspace, nativePath) : null;
          if (rel) workspacePaths.push(rel);
          else externalPaths.push(nativePath);
        } else {
          rawFiles.push(file);
        }
      }
    } else {
      const uriList = dt.getData("text/uri-list") || dt.getData("text/plain") || "";
      const entries = uriList.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
      for (const entry of entries) {
        if (/^https?:\/\//i.test(entry)) {
          addWebAt(entry, dropPos);
        } else if (/^file:\/\//i.test(entry)) {
          const decoded = fileUriToPath(entry);
          if (decoded) {
            const rel = canImportFiles && workspace ? canvasRelativeFilePath(workspace, decoded) : null;
            if (rel) workspacePaths.push(rel);
            else externalPaths.push(decoded);
          }
        } else if (/^(\/|[a-z]:[\\/])/i.test(entry)) {
          const rel = canImportFiles && workspace ? canvasRelativeFilePath(workspace, entry) : null;
          if (rel) workspacePaths.push(rel);
          else externalPaths.push(entry);
        }
      }
    }

    if (workspacePaths.length) addFiles(workspacePaths, dropPos);

    const ingestedMetas: CanvasAssetMeta[] = [];
    const errors: string[] = [];

    for (const extPath of externalPaths) {
      try {
        ingestedMetas.push(await ingestCanvasAssetFile(extPath));
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    for (const file of rawFiles) {
      try {
        const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
        ingestedMetas.push(await ingestCanvasAssetBytes(file.name || "asset", file.type || null, bytes));
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    if (ingestedMetas.length) addAssets(ingestedMetas, dropPos);
    if (errors.length) setImportError(errors[0]);
  }, [screenToFlowPosition, canImportFiles, workspace, addWebAt, addFiles, addAssets, language, onChange, fitView]);

  const handleViewportPaste = useCallback(async (event: ClipboardEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable='true']")) {
      return;
    }
    const clipboard = event.clipboardData;
    if (!clipboard) return;

    const imageFiles: File[] = [];
    for (const item of Array.from(clipboard.items ?? [])) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
    }
    if (imageFiles.length > 0) {
      event.preventDefault();
      setImportError("");
      const metas: CanvasAssetMeta[] = [];
      for (const file of imageFiles) {
        try {
          const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
          const fileName = file.name || "pasted-image.png";
          metas.push(await ingestCanvasAssetBytes(fileName, file.type || "image/png", bytes));
        } catch (err) {
          setImportError(err instanceof Error ? err.message : String(err));
        }
      }
      if (metas.length) addAssets(metas);
      return;
    }

    const text = clipboard.getData("text/plain")?.trim() ?? "";
    if (!text) return;

    if (/^https?:\/\/\S+$/i.test(text)) {
      event.preventDefault();
      addWebAt(text);
      return;
    }

    if (text.includes("\n")) {
      event.preventDefault();
      const firstLine = text.split("\n")[0].replace(/^#+\s*/, "").trim().slice(0, 60);
      const { origin, columns } = getPlacement(false);
      const pos = placeCard(boardRef.current.nodes, origin, columns);
      onChange(current => ({
        ...current,
        nodes: [...current.nodes, {
          id: createCanvasNodeId(),
          kind: "note",
          title: firstLine || copy.noteTitle,
          markdown: text,
          ...pos,
        }],
      }));
    }
  }, [addAssets, addWebAt, getPlacement, onChange, copy.noteTitle]);

  const activeModalTable = modal && (modal.type === "bind-table" || modal.type === "expand-table")
    ? board.nodes.find((n): n is CanvasTableNode => n.id === modal.nodeId && n.kind === "table") ?? null
    : null;
  const activeModalPromptNode = modal?.type === "expand-prompt"
    ? board.nodes.find((n): n is CanvasTableNode | CanvasNoteNode | CanvasToolNode =>
        n.id === modal.nodeId && (n.kind === "table" || n.kind === "note" || n.kind === "tool")) ?? null
    : null;
  const activeModalPromoteAsset = modal?.type === "promote-asset"
    ? board.nodes.find((n): n is CanvasAssetNode => n.id === modal.nodeId && n.kind === "asset") ?? null
    : null;

  const modalLinks = useMemo(() => {
    if (modal?.type !== "links") return { links: [] as { id: string; source: CanvasNode }[], allFiles: true };
    const links = board.edges.flatMap(edge => {
      if (edge.target !== modal.noteId) return [];
      const source = nodesById.get(edge.source);
      return source ? [{ id: edge.id, source }] : [];
    });
    const allFiles = links.length === 0 || links.every(link => link.source.kind === "file");
    return { links, allFiles };
  }, [modal, board.edges, nodesById]);

  const artLabel = language === "zh" ? "2D 绘图" : "2D studio";
  const addArt = (images: CanvasAssetNode[]) => {
    if (!images.length) return;
    const { origin, columns } = getPlacement(images.length > 1);
    const at = artDialog?.position ?? origin;
    onChange(current => {
      const items = [...current.nodes];
      images.forEach((image, i) => items.push({ ...image, ...placeCard(items, at, columns, i) }));
      return { ...current, nodes: items };
    });
    setHandMode(false);
    setNewGroup(images.map(image => image.id));
  };
  const modelLabel = kindLabel("model3d");
  const modelTarget = modelDialog && "id" in modelDialog ? nodesById.get(modelDialog.id) : undefined;
  useEffect(() => {
    if (modelDialog && "id" in modelDialog && !modelTarget) setModelDialog(undefined);
  }, [modelDialog, modelTarget]);
  const startModel = () => setModelDialog({ type: "start", selected: selectedNodeIds.length === 1 ? selectedNodeIds[0] : undefined });
  return (
    <ModelProvider workspace={workspace} board={board} language={language} config={resolvedConfig} frames={frames} insert={insertGroup}
      dialog={modelDialog?.type === "start" || modelTarget ? modelDialog : undefined}
      open={setModelDialog} onChange={onChange} place={placeModel}
      focus={ids => { setHandMode(false); setNewGroup(ids); }}>
      <header className="canvas-topbar" data-tauri-drag-region>
        {location && <CanvasAnswerNavigation language={language} view={location.answer.view} active="draft"
          title={location.answer.title} onReturn={onReturnToReply} onSwitch={onShowPreview} />}
        <CanvasStatus boardName={boardName} copy={copy} saving={saving} error={!!error}
          onOpenLibrary={onOpenLibrary} draftLabel={isDraft && !location ? (language === "zh" ? "草稿" : "Draft") : undefined} />
        <div className="canvas-topbar-actions" role="group" aria-label={language === "zh" ? "添加节点" : "Add nodes"}>
          <button
            type="button"
            className="canvas-button canvas-button-subtle canvas-topbar-icon-btn"
            aria-label={copy.newNote}
            title={copy.newNote}
            onClick={() => createNoteAt()}
          >
            <IconNote className="canvas-glyph" aria-hidden="true" />
          </button>
          <button
            type="button"
            className="canvas-button canvas-button-subtle canvas-topbar-icon-btn"
            aria-label={copy.newTable}
            title={copy.newTable}
            onClick={() => createTableAt()}
          >
            <IconTableGrid className="canvas-glyph" aria-hidden="true" />
          </button>
          <button type="button" className="canvas-button canvas-button-subtle canvas-topbar-icon-btn"
            data-testid="canvas-new-compute" aria-label={language === "zh" ? "计算与交互" : "Interactive nodes"}
            title={language === "zh" ? "计算与交互" : "Interactive nodes"}
            onClick={() => setModal({ type: "compute" })}>
            <IconCalculate className="canvas-glyph" aria-hidden="true" />
          </button>
          <button type="button" className="canvas-button canvas-button-subtle art-entry"
            data-testid="canvas-new-art" aria-label={artLabel} title={artLabel}
            onClick={() => onOpenArt(selectedNodeIds.length === 1 ? selectedNodeIds[0] : undefined)}>
            <IconBrush className="canvas-glyph" aria-hidden="true" />2D
          </button>
          <button type="button" className="canvas-button canvas-button-subtle model-entry"
            data-testid="canvas-new-model" aria-label={modelLabel} title={modelLabel} onClick={startModel}>
            <IconCube className="canvas-glyph" aria-hidden="true" />3D
          </button>
          <button
            type="button"
            className="canvas-button canvas-button-subtle canvas-topbar-icon-btn"
            data-testid="canvas-new-tool"
            aria-label={copy.newTool}
            title={copy.newTool}
            onClick={() => createToolAt()}
          >
            <IconConnector className="canvas-glyph" aria-hidden="true" />
          </button>
          <button
            type="button"
            className="canvas-button canvas-button-subtle canvas-topbar-icon-btn"
            aria-label={importingAssets ? copy.loadingAssets : copy.addAsset}
            title={importingAssets ? copy.loadingAssets : copy.addAsset}
            onClick={() => void startAssetPicker()}
            disabled={importingAssets}
          >
            <IconImageIcon className="canvas-glyph" aria-hidden="true" />
          </button>
          <button
            type="button"
            className="canvas-button canvas-button-subtle canvas-topbar-icon-btn"
            aria-label={copy.addWeb}
            title={copy.addWeb}
            onClick={() => setModal({ type: "web", node: null })}
          >
            <IconGlobe className="canvas-glyph" aria-hidden="true" />
          </button>
          {canImportFiles && (
            <button
              type="button"
              className="canvas-button canvas-button-subtle canvas-topbar-icon-btn"
              aria-label={importing ? copy.loadingFiles : copy.addFiles}
              title={importing ? copy.loadingFiles : copy.addFiles}
              onClick={() => void startPicker()}
              disabled={importing}
            >
              <IconPaperclip className="canvas-glyph" aria-hidden="true" />
            </button>
          )}
        </div>
        {focused && canImportFiles && <ActionButton label={language === "zh" ? "文件" : "Files"}
          pressed={filesVisible} onClick={onToggleFiles}><IconFolder className="canvas-glyph" /></ActionButton>}
        {(!answerTarget || location) && <CanvasFocusButton language={language} canFocus={canFocus} focused={focused} onFocusChange={onFocusChange} />}
      </header>
      {error && (
        <div className="canvas-error-banner" role="alert">
          <span title={error}>{error}</span>
          <button type="button" className="canvas-button" onClick={onRetry}>{copy.retry}</button>
        </div>
      )}
      {importError && (
        <div className="canvas-error-banner" role="alert">
          <span title={importError}>{copy.actionError}. {importError}</span>
          <ActionButton label={copy.close} onClick={() => setImportError("")}><IconClose className="canvas-glyph" aria-hidden="true" /></ActionButton>
        </div>
      )}
      <div
        ref={hostRef}
        className="canvas-viewport"
        data-testid="canvas-viewport"
        tabIndex={-1}
        onDragOver={handleViewportDragOver}
        onDragLeave={event => {
          if (!event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) setFileDropTarget(null);
        }}
        onDrop={event => void handleViewportDrop(event)}
        onPaste={event => void handleViewportPaste(event)}
        onKeyDown={event => {
          if (!selectionCount || (event.key !== "Delete" && event.key !== "Backspace")) return;
          if (!(event.target instanceof Element) || event.target.closest("input, textarea, select, button, [contenteditable='true']")) return;
          event.preventDefault();
          removeSelected();
        }}
      >
        <CardActions.Provider value={cardActions}>
          <ReactFlow<FlowNode>
            nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={visualEdgeTypes}
            colorMode={theme === "light" ? "light" : "dark"}
            defaultViewport={board.viewport}
            onNodesChange={changeNodes} onEdgesChange={changeEdges}
            onMoveEnd={moveEnd} isValidConnection={isValidConnection}
            onConnect={({ source, target, targetHandle }) => onChange(current => addCanvasEdge(current, source, target, targetHandle))}
            onPaneContextMenu={handlePaneContextMenu}
            onNodeContextMenu={handleNodeContextMenu}
            onPaneClick={closeContextMenu}
            ariaLabelConfig={language === "zh" ? GRAPH_LABELS_ZH : undefined}
            panOnDrag={handMode ? true : SECONDARY_PAN_BUTTONS}
            selectionOnDrag={!handMode} nodesDraggable={!handMode} elementsSelectable={!handMode}
            nodesConnectable={!handMode} panOnScroll zoomOnDoubleClick={false} deleteKeyCode={null}
            minZoom={0.25} maxZoom={2} proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} gap={22} size={1.25} color="var(--canvas-grid)" />
          </ReactFlow>
        </CardActions.Provider>

        {inspected && !isLocalNode(inspected) && inspected.kind !== "model3d" && <aside className="canvas-inspector" data-testid="canvas-inspector" data-kind={inspected.kind}>
          <div className="canvas-card-heading">
            <span>{kindLabel(inspected.kind)}</span>
            <ActionButton label={copy.close} onClick={() => onSelect(inspected.id)}><IconClose className="canvas-glyph" /></ActionButton>
          </div>
          {(inspected.kind !== "note" || !matchingNoteHeadingLength(inspected)) && <h3>{inspected.title}</h3>}
          {inspected.kind === "note"
            ? <NoteMarkdown key={inspected.id} content={inspected.markdown} fontSize={resolvedConfig.chatFontSize} />
            : <p>{inspected.kind === "file" ? inspected.path
              : inspected.kind === "table" ? inspected.columns.map(column => column.name).join(" · ")
              : inspected.kind === "web" ? inspected.url : inspected.kind === "asset" ? inspected.fileName
              : [inspected.serverName, inspected.toolName].filter(Boolean).join(" / ")}</p>}
          {board.edges.filter(edge => edge.target === inspected.id || edge.source === inspected.id).map(edge =>
            <span key={edge.id}>{edge.target === inspected.id ? "← " : "→ "}
              {nodesById.get(edge.target === inspected.id ? edge.source : edge.target)?.title}</span>)}
          {board.visualEdges?.filter(edge => edge.target === inspected.id || edge.source === inspected.id).map(edge =>
            <span key={edge.id} className="canvas-inspector-relation">
              {edge.target === inspected.id ? "← " : "→ "}
              {nodesById.get(edge.target === inspected.id ? edge.source : edge.target)?.title}
              {edge.label && ` · ${edge.label}`}
            </span>)}
          <button type="button" className="canvas-button" onClick={() => onDraftFromNote(inspected.id)}>
            <IconConversation className="canvas-glyph" />{language === "zh" ? "引用到会话" : "Quote in chat"}
          </button>
        </aside>}
        {fileDropTarget !== null && <div className="canvas-file-drop-hint">
          {fileDropTarget ? (language === "zh" ? "松开以连接文件引用" : "Drop to connect a file reference")
            : (language === "zh" ? "松开以添加文件节点" : "Drop to add a file node")}
        </div>}
        {cascadeProgress && (
          <div className="canvas-cascade-banner" data-testid="canvas-cascade-banner" role="status">
            <span className="canvas-running-dot" aria-hidden="true" />
            <span className="canvas-cascade-text">
              {copy.cascadeProgress(cascadeProgress.completed, cascadeProgress.total, cascadeProgress.currentTitle)}
            </span>
            <button
              type="button"
              className="canvas-button canvas-button-subtle"
              onClick={() => cascadeControllerRef.current?.abort()}
            >
              <IconStop className="canvas-glyph" aria-hidden="true" />
              {copy.abort}
            </button>
          </div>
        )}

        {board.nodes.length === 0 && (
          <div className="canvas-empty">
            <h3>{copy.emptyTitle}</h3>
            <p>{canImportFiles ? copy.emptyDescription : copy.emptyGlobalDescription}</p>
            <div className="canvas-launchers">
              <button type="button" aria-label={artLabel} data-testid="canvas-empty-art" onClick={() => onOpenArt()}>
                <CanvasLaunchMark />
                <strong>{artLabel}</strong><span>{language === "zh" ? "文生图 · 图生图 · 像素画" : "Generate, paint and pixelate"}</span>
              </button>
              <button type="button" aria-label={modelLabel} data-testid="canvas-empty-model" onClick={startModel}>
                <CanvasLaunchMark volume />
                <strong>{modelLabel}</strong><span>{language === "zh" ? "参数建模 · 预览 · 导出" : "Model, preview and export"}</span>
              </button>
            </div>
            <div className="model-empty-actions">
            {canImportFiles && <button type="button" className="canvas-empty-browse" onClick={onToggleFiles}>
              <IconFolder className="canvas-glyph" />
              {language === "zh" ? (filesVisible ? "收起项目文件" : "浏览项目文件") : filesVisible ? "Hide project files" : "Browse project files"}
            </button>}
            </div>
          </div>
        )}

        <div className="canvas-dock" role="group" aria-label={copy.canvas}>
          {selectionCount > 0 && (
            <div className="canvas-dock-selection">
              <span>{copy.selectedCount(selectionCount)}</span>
              {selectedNodeIds.length > 0 && (
                <button
                  type="button"
                  className="canvas-button"
                  data-testid="canvas-selection-send-chat"
                  onClick={() => {
                    if (onDraftFromNodes) onDraftFromNodes(selectedNodeIds);
                    else onDraftFromNote(selectedNodeIds[0]);
                  }}
                >
                  <IconConversation className="canvas-glyph" aria-hidden="true" />
                  {language === "zh" ? "发送到主对话" : "Send to chat"}
                </button>
              )}
              {selectedNodeIds.length > 0 && board.nodes.length > 1 && (
                <button
                  type="button"
                  className="canvas-button"
                  data-testid="canvas-add-visual-edge"
                  onClick={() => setModal({
                    type: "visual-edge",
                    sourceId: selectedNodeIds[0],
                    targetId: selectedNodeIds[1] ?? board.nodes.find(n => n.id !== selectedNodeIds[0])?.id ?? "",
                  })}
                >
                  {language === "zh" ? "说明连线" : "Add relation"}
                </button>
              )}
              {selectedFilesOnly && notes.length > 0 && (
                <button
                  type="button"
                  className="canvas-button"
                  onClick={() => setModal({ type: "connect", sourceIds: selectedFiles, mode: "files-to-note" })}
                >
                  {copy.connect}
                </button>
              )}
              {!selectedFilesOnly && selectedNodeIds.length > 0 && validAnyTargets.length > 0 && (
                <button
                  type="button"
                  className="canvas-button"
                  onClick={() => setModal({ type: "connect", sourceIds: selectedNodeIds, mode: "any-to-node" })}
                >
                  {copy.connectNode}
                </button>
              )}
              <ActionButton label={selectedNodeIds.length ? copy.remove : copy.removeLink} onClick={removeSelected}>
                <IconTrash className="canvas-glyph" aria-hidden="true" />
              </ActionButton>
            </div>
          )}
          {focused && !selectionCount && <button type="button" className="canvas-focus-chat" onClick={() => onFocusChange(false)}>
            <IconConversation className="canvas-glyph" />
            <span>{sessionTitle || (language === "zh" ? "继续会话" : "Continue conversation")}</span>
          </button>}
          <div className="canvas-dock-viewport">
            <ModelDock />
            <ActionButton label={copy.hand} pressed={handMode} onClick={() => setHandMode(mode => !mode)}>
              <IconPan className="canvas-glyph" aria-hidden="true" />
            </ActionButton>
            <ActionButton label={copy.zoomOut} onClick={() => { void zoomOut({ duration: 150 }); }}><IconMinus className="canvas-glyph" aria-hidden="true" /></ActionButton>
            <span className="canvas-zoom">{Math.round(zoom * 100)}%</span>
            <ActionButton label={copy.zoomIn} onClick={() => { void zoomIn({ duration: 150 }); }}><IconPlus className="canvas-glyph" aria-hidden="true" /></ActionButton>
            <ActionButton label={copy.fit} onClick={() => { setNewGroup([]); void fitView({ duration: 200, maxZoom: 1, padding: 0.16 }); }}><IconExpand className="canvas-glyph" aria-hidden="true" /></ActionButton>
          </div>
        </div>
      </div>

      {contextMenu && (
        <CanvasContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          target={contextMenu.target}
          language={language}
          canImportFiles={canImportFiles}
          hasDownstream={
            contextMenu.target.type === "node"
              ? planDownstreamExecution(board, contextMenu.target.node.id, false).length > 0
              : false
          }
          staleDownstreamCount={
            contextMenu.target.type === "node"
              ? (nodeGraphMeta.get(contextMenu.target.node.id)?.staleDownstreamCount ?? 0)
              : 0
          }
          onClose={closeContextMenu}
          onAction={handleContextMenuAction}
        />
      )}

      {artDialog && <Suspense fallback={null}>
        <ArtStudio board={board} name={boardName} workspace={workspace} initial={artDialog.initial}
          config={resolvedConfig} zh={language === "zh"} saving={saving} saveError={error}
          update={onChange} insert={addArt} onClose={() => setArtDialog(undefined)}
          onExport={canImportFiles && workspace ? onPromoteAsset : undefined}/>
      </Suspense>}
      {modelDialog?.type === "start" && <CanvasDialog title={language === "zh" ? "3D 建模 · Sculta 实验版" : "3D modeling · Sculta Labs"}
        variant="model" copy={copy} onClose={() => setModelDialog(undefined)}>
        <ModelStart position={modelDialog.position} selected={modelDialog.selected} />
      </CanvasDialog>}
      {modelDialog?.type === "next" && modelTarget?.kind === "model3d" && <CanvasDialog
        title={language === "zh" ? "添加下一步" : "Add next step"} variant="model" copy={copy} onClose={() => setModelDialog(undefined)}>
        <ModelNext node={modelTarget} />
      </CanvasDialog>}
      {modelDialog?.type === "edit" && modelTarget?.kind === "model3d" && <CanvasDialog
        title={modelTarget.title} variant="editor" copy={copy} onClose={() => setModelDialog(undefined)}>
        <ModelEditor node={modelTarget} />
      </CanvasDialog>}
      {modal?.type === "compute" && <CanvasDialog title={language === "zh" ? "计算与交互" : "Interactive nodes"}
        copy={copy} onClose={closeModal}>
        <ComputePalette language={language} project={!!workspace} onPick={() => onImportFiles("dependency")}
          onStructure={(path, domain) => onStructure(path, domain, modal.position)}
          onAnalyze={(path, review) => onAnalyze(path, review, modal.position)}
          onAdd={kind => {
            if (kind === "review") addExperiment(reviewTemplate(language), modal.position);
            else insertGroup({ ...createCanvasBoard(), schemaVersion: 3, nodes: [defaultLocalNode(kind, language)] }, modal.position);
          }} />
      </CanvasDialog>}
      {modal?.type === "edit-compute" && <CanvasDialog title={localNames[language][modal.node.kind]} copy={copy} onClose={closeModal}>
        <EditComputeNode node={modal.node} language={language} onSave={patch => {
          onUpdateNode(modal.node.id, patch);
          closeModal();
        }} />
      </CanvasDialog>}
      {modal?.type === "edit" && (
        <EditCardDialog
          node={modal.node}
          copy={copy}
          language={language}
          onClose={closeModal}
          onSave={(title, markdown, range) => saveCard(modal.node, title, markdown, modal.position, range)}
        />
      )}
      {modal?.type === "bind-note" && (() => {
        const targetNote = board.nodes.find((n): n is CanvasNoteNode => n.id === modal.nodeId && n.kind === "note");
        if (!targetNote) return null;
        return (
          <BindNoteDialog
            node={targetNote}
            language={language}
            copy={copy}
            onClose={closeModal}
            onUnbind={() => {
              onChange(current => updateCanvasNode(current, targetNote.id, { binding: undefined }));
              closeModal();
            }}
            onBind={(path, mode) => {
              const binding = { path };
              const updatedNote: CanvasNoteNode = { ...targetNote, binding };
              boardRef.current = updateCanvasNode(boardRef.current, targetNote.id, { binding });
              onChange(current => updateCanvasNode(current, targetNote.id, { binding }));
              closeModal();
              if (mode === "write" && workspace) {
                void syncNoteToWorkspaceFile(updatedNote, workspace)
                  .then(lastSyncedAt => {
                    onChange(current => updateCanvasNode(current, targetNote.id, {
                      binding: { ...binding, lastSyncedAt },
                    }));
                  })
                  .catch(err => setImportError(err instanceof Error ? err.message : String(err)));
              } else if (mode === "load" && workspace) {
                void reloadNoteFromWorkspaceFile(updatedNote, workspace)
                  .then(({ markdown, loadedAt }) => {
                    saveUndoSnapshot(targetNote);
                    onChange(current => updateCanvasNode(current, targetNote.id, {
                      markdown,
                      binding: { ...binding, lastSyncedAt: loadedAt },
                    }));
                  })
                  .catch(err => setImportError(err instanceof Error ? err.message : String(err)));
              }
            }}
          />
        );
      })()}
      {modal?.type === "visual-edge" && (
        <VisualEdgeDialog
          nodes={board.nodes}
          initialSourceId={modal.sourceId}
          initialTargetId={modal.targetId}
          language={language}
          copy={copy}
          onClose={closeModal}
          onAdd={(sourceId, targetId, label) => {
            onChange(current => addCanvasVisualEdge(current, sourceId, targetId, label));
            closeModal();
          }}
        />
      )}
      {modal?.type === "links" && (
        <LinkedSourcesDialog
          copy={copy}
          onClose={closeModal}
          onPreview={onPreviewFile}
          allFiles={modalLinks.allFiles}
          links={modalLinks.links}
          onUnlink={id => onChange(current => ({ ...current, edges: current.edges.filter(edge => edge.id !== id) }))}
        />
      )}
      {modal?.type === "connect" && (
        <ConnectDialog
          mode={modal.mode}
          targets={
            modal.mode === "files-to-note"
              ? notes.filter(note => modal.sourceIds.some(id => !connectedPairs.has(`${id}/${note.id}`)))
              : board.nodes.filter(candidate =>
                  modal.sourceIds.some(sourceId => canConnectCanvasNodes(board, sourceId, candidate.id)),
                )
          }
          copy={copy}
          onClose={closeModal}
          onConnect={targetId => { connect(modal.sourceIds, targetId); closeModal(); }}
        />
      )}
      {modal?.type === "web" && (
        <WebLinkDialog
          node={modal.node}
          copy={copy}
          onClose={closeModal}
          onSubmit={url => {
            if (modal.node) {
              fetchWebNode(modal.node.id, url);
            } else {
              addWebAt(url, modal.position);
            }
            closeModal();
          }}
        />
      )}
      {modal?.type === "bind-table" && activeModalTable && (
        <BindTableDialog
          node={activeModalTable}
          copy={copy}
          onClose={closeModal}
          onUnbind={() => {
            onChange(current => updateCanvasNode(current, activeModalTable.id, { binding: undefined }));
            closeModal();
          }}
          onBind={(path, format, syncNow) => {
            const binding = { path, format };
            const updatedTable: CanvasTableNode = { ...activeModalTable, binding };
            boardRef.current = updateCanvasNode(boardRef.current, activeModalTable.id, { binding });
            onChange(current => updateCanvasNode(current, activeModalTable.id, { binding }));
            closeModal();
            if (syncNow && workspace) {
              void syncTableToWorkspaceFile(updatedTable, workspace)
                .then(lastSyncedAt => {
                  onChange(current => updateCanvasNode(current, activeModalTable.id, {
                    binding: { ...binding, lastSyncedAt },
                  }));
                })
                .catch(err => setImportError(err instanceof Error ? err.message : String(err)));
            }
          }}
        />
      )}
      {modal?.type === "expand-table" && activeModalTable && (
        <ExpandTableDialog
          node={activeModalTable}
          copy={copy}
          onClose={closeModal}
          onUpdate={patch => onUpdateNode(activeModalTable.id, patch)}
        />
      )}
      {modal?.type === "expand-prompt" && activeModalPromptNode && (
        <ExpandPromptDialog
          node={activeModalPromptNode}
          copy={copy}
          onClose={closeModal}
          onSave={(prompt, runAfter) => {
            boardRef.current = updateCanvasNode(boardRef.current, activeModalPromptNode.id, { prompt });
            onChange(current => updateCanvasNode(current, activeModalPromptNode.id, { prompt }));
            closeModal();
            if (runAfter) onRunAi(activeModalPromptNode.id);
          }}
        />
      )}
      {modal?.type === "preview-asset" && (
        <AssetPreviewDialog
          node={modal.node}
          initialContent={modal.content}
          copy={copy}
          onClose={closeModal}
        />
      )}
      {modal?.type === "preview-web" && (
        <CanvasDialog title={modal.node.fetchedTitle || modal.node.title || modal.node.url} copy={copy} onClose={closeModal} wide>
          <div className="canvas-markdown-preview canvas-web-modal-preview">
            {modal.node.markdown.trim()
              ? <MarkdownRenderer content={modal.node.markdown} />
              : <span>{copy.emptyMarkdown}</span>}
          </div>
          <footer className="canvas-dialog-footer">
            <button type="button" className="canvas-button" onClick={() => openExternalWebUrl(modal.node.url)}>
              <IconExternalLink className="canvas-glyph" aria-hidden="true" />
              {modal.node.url}
            </button>
            <button type="button" className="canvas-button canvas-button-primary" onClick={closeModal}>{copy.close}</button>
          </footer>
        </CanvasDialog>
      )}
      {modal?.type === "promote-asset" && activeModalPromoteAsset && workspace && (
        <PromoteAssetDialog
          node={activeModalPromoteAsset}
          copy={copy}
          onClose={closeModal}
          onPromote={async (relativePath, overwrite) => {
            const savedPath = await promoteCanvasAssetToWorkspace(
              activeModalPromoteAsset.assetId,
              workspace,
              relativePath,
              overwrite,
            );
            const rel = canvasRelativeFilePath(workspace, savedPath) ?? relativePath;
            addFiles([rel], { x: activeModalPromoteAsset.x + 290, y: activeModalPromoteAsset.y });
          }}
        />
      )}
    </ModelProvider>
  );
}

export default function CanvasWorkspace(props: CanvasWorkspaceProps) {
  const copy = labels[props.language];
  const target = props.answerTarget;
  const [mountedDocument, setMountedDocument] = useState<string>();
  const preview = props.editingDraft ? null : target;
  // Even a draft whose original nodes were deleted is still the user's document.
  const pinned = !!target && props.isDraft;
  const savedIds = preview && pinned && props.board ? pinnedAnswerIds(props.board, preview.source, preview.answer.id) : [];
  // The original answer retains its own filters. Reuse this answer's index and evidence,
  // so returning to it neither scans the project nor changes the edited board.
  let original = preview?.answer;
  if (original?.view === "structure" && pinned) {
    const saved = props.board?.nodes.find(node => node.kind === "structure" && savedIds.includes(node.id));
    if (saved?.kind === "structure" && saved.snapshot) {
      const snapshot = saved.snapshot;
      const nodes = original.graph.nodes.map(node => node.kind === "structure" && node.path === saved.path
        ? { ...node, ...withStructure(node, snapshot), baseline: saved.baseline, report: saved.report } : node);
      original = { ...original, graph: { ...original.graph, nodes } };
    }
  }
  if (original?.view === "impact" && pinned) {
    const saved = props.board?.nodes.find(node => node.kind === "impact" && savedIds.includes(node.id));
    if (saved?.kind === "impact" && saved.snapshot) {
      const nodes = original.graph.nodes.map(node => node.kind === "impact" && node.path === saved.path
        ? { ...node, snapshot: saved.snapshot } : node);
      original = { ...original, graph: { ...original.graph, nodes } };
    }
  }
  useLayoutEffect(() => {
    if (!preview && props.board) setMountedDocument(props.documentId);
  }, [preview, props.board, props.documentId]);
  const waitingForSnapshot = (original?.view === "structure" || original?.view === "impact") && props.loading;
  return (
    <section className="canvas-workspace" aria-label={copy.canvas} data-testid="canvas-workspace"
      onKeyDown={event => {
        if (!target || event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
        if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"], dialog, [role="dialog"], [role="menu"]')) return;
        event.stopPropagation();
        props.onReturnToReply();
      }}>
      {preview && original && <CanvasAnswerView key={JSON.stringify([preview.source,
        original.view === "validation_visual" ? original.view : original.id, waitingForSnapshot])}
        {...props} source={preview.source} boardName={props.scopeName} answer={original} pinned={pinned}
        onOpenFullCanvas={(answer, layout) => {
          if (props.loading || props.error) return;
          props.onOpenDraft({ source: preview.source, answer }, layout);
        }}
        onReturn={props.onReturnToReply} onDraft={props.onDraftAnswer}
      />}
      {(!preview || (mountedDocument && mountedDocument === props.documentId)) && <div className="canvas-board-content" inert={!!preview} aria-hidden={preview ? true : undefined}>
        {props.board ? (
          <ReactFlowProvider key={JSON.stringify([props.workspace, props.documentId])}>
            <CanvasSurface {...props} board={props.board} location={props.editingDraft ? target : null} />
          </ReactFlowProvider>
        ) : (
          <>
            <header className="canvas-topbar"><CanvasStatus boardName={props.boardName} copy={copy} /></header>
            <div className="canvas-load-state" role={props.error ? "alert" : "status"}>
              {props.error ? (
                <>
                  <h3>{copy.loadFailed}</h3>
                  <p>{props.error}</p>
                  <button type="button" className="canvas-button" onClick={props.onRetry}>{copy.retry}</button>
                </>
              ) : <p>{copy.loading}</p>}
            </div>
          </>
        )}
      </div>}
    </section>
  );
}
