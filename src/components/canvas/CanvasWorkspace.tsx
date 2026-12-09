import {
  Background, BackgroundVariant, Handle, MarkerType, NodeResizer, Position, ReactFlow,
  ReactFlowProvider, applyNodeChanges, useReactFlow, useViewport,
  type AriaLabelConfig, type Connection, type Edge, type EdgeChange, type Node,
  type NodeChange, type NodeProps, type Viewport, type XYPosition,
} from "@xyflow/react";
import {
  createContext, memo, useCallback, useContext, useEffect, useId, useLayoutEffect,
  useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type ReactNode,
} from "react";
import { createDefaultAppConfig } from "../../lib/appConfig";
import type { AppConfig } from "../../lib/appTypes";
import {
  addCanvasConnections, canConnectCanvasNodes, canvasFileTitle, canvasRelativeFilePath,
  createAssetNode, createCanvasNodeId, createDefaultTableNode, createDefaultWebGameNode, createWebNode,
  duplicateCanvasNode, getCanvasIncomingNodes, removeCanvasNodes, updateCanvasNode,
  type CanvasAssetMeta, type CanvasAssetNode, type CanvasBoard, type CanvasFileNode,
  type CanvasNode, type CanvasNoteNode, type CanvasTableColumn, type CanvasTableNode,
  type CanvasTableRow, type CanvasWebGameFramework, type CanvasWebGameNode, type CanvasWebNode,
} from "../../lib/canvasBoard";
import { collectUpstreamNodesInOrder, planDownstreamExecution } from "../../lib/canvasGraph";
import {
  canvasRunResultToPatch, runCanvasCascade, runCanvasNodeGeneration,
  type CanvasNodePatch,
} from "../../lib/canvasRunner";
import {
  fetchCanvasWebPage, ingestCanvasAssetBytes, ingestCanvasAssetFile,
  promoteCanvasAssetToWorkspace, readCanvasImage, type CanvasAssetContent,
} from "../../lib/canvasStorage";
import {
  reloadTableFromWorkspaceFile, syncTableToWorkspaceFile, tableToCsv, tableToJson,
} from "../../lib/canvasTable";
import {
  buildLiveGameDataPayload, compileStandaloneExportHtml, exportWebGameToWorkspace,
} from "../../lib/canvasWebGameBridge";
import {
  IconCheck, IconClose, IconCode, IconColumns, IconEdit, IconExpand, IconExternalLink, IconFile,
  IconFileTable, IconFileText, IconFolderPlus, IconGlobe, IconImageIcon, IconPlus,
  IconStop, IconTrash,
} from "../Icons";
import MarkdownRenderer from "../MarkdownRenderer";
import { useEffectiveThemeMode } from "../useThemePalette";
import AssetNodeCard, { formatAssetBytes, loadCachedAssetContent } from "./AssetNodeCard";
import CanvasContextMenu, {
  type CanvasContextMenuAction, type CanvasContextMenuTarget,
} from "./CanvasContextMenu";
import NodePromptBar, { type UpstreamNodeRef } from "./NodePromptBar";
import TableNodeCard from "./TableNodeCard";
import WebGameNodeCard from "./WebGameNodeCard";
import WebNodeCard, { openExternalWebUrl } from "./WebNodeCard";
import "@xyflow/react/dist/style.css";
import "./CanvasWorkspace.css";

export interface CanvasWorkspaceProps {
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
  onImportFiles: () => Promise<string[]>;
  onImportExternalAssets?: () => Promise<CanvasAssetMeta[]>;
  onPreviewFile: (path: string) => void;
  onDraftFromNote: (nodeId: string) => void;
  activePreviewNodeId?: string | null;
  onOpenWebGamePreview?: (nodeId: string) => void;
  externalRunRequest?: { id: string; nodeId: string; instruction: string } | null;
}

const labels = {
  zh: {
    canvas: "画布", newNote: "新建笔记", newTable: "新建表格", newWebGame: "新建游戏", addAsset: "导入素材",
    addWeb: "添加网页", addFiles: "添加文件", title: "标题",
    note: "笔记", file: "项目文件", table: "表格", asset: "素材", web: "网页", webgame: "网页游戏",
    noteTitle: "未命名笔记", tableDefaultTitle: "表格", webGameDefaultTitle: "网页游戏", noBody: "双击编辑笔记",
    emptyTitle: "画布还是空的", emptyDescription: "创建笔记或表格，或把文件、素材与网页加入画布。",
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
    editWebGameCodeTitle: "查看 / 编辑源码", frameworkLabel: "引擎 / 框架",
    htmlSourceLabel: "HTML 源码", htmlEmptyError: "HTML 源码不能为空。",
    exportWebGameTitle: "导出网页游戏", exportPathLabel: "导出相对路径",
    downloadHtml: "下载 .html", exportToProject: "导出到项目", exporting: "正在导出…",
  },
  en: {
    canvas: "Canvas", newNote: "New note", newTable: "New table", newWebGame: "New game", addAsset: "Add asset",
    addWeb: "Add web", addFiles: "Add files", title: "Title",
    note: "Note", file: "Project file", table: "Table", asset: "Asset", web: "Web page", webgame: "Web Game",
    noteTitle: "Untitled note", tableDefaultTitle: "Table", webGameDefaultTitle: "Web Game", noBody: "Double-click to edit",
    emptyTitle: "Your canvas is empty", emptyDescription: "Create a note or table, or add files, assets, and web links.",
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
    editWebGameCodeTitle: "View / Edit HTML", frameworkLabel: "Framework",
    htmlSourceLabel: "HTML source", htmlEmptyError: "HTML source cannot be empty.",
    exportWebGameTitle: "Export Web Game", exportPathLabel: "Project-relative export path",
    downloadHtml: "Download .html", exportToProject: "Export to project", exporting: "Exporting…",
  },
};

type Copy = typeof labels.en;

type NodeUndoSnapshot =
  | { kind: "table"; title: string; columns: CanvasTableColumn[]; rows: CanvasTableRow[] }
  | { kind: "note"; title: string; markdown: string }
  | { kind: "webgame"; title: string; html: string; framework?: CanvasWebGameFramework };

interface FlowNodeData extends Record<string, unknown> {
  node: CanvasNode;
  linkedCount: number;
  allLinksAreFiles: boolean;
  upstreamNodes: UpstreamNodeRef[];
  hasDownstream: boolean;
  running: boolean;
  streamPreview?: string;
  canUndo: boolean;
}

type FlowNode = Node<FlowNodeData, "canvas-card">;

type Modal =
  | { type: "edit"; node: CanvasNode | null; position?: XYPosition }
  | { type: "connect"; sourceIds: string[]; mode: "files-to-note" | "any-to-node" }
  | { type: "links"; noteId: string }
  | { type: "web"; node: CanvasWebNode | null; position?: XYPosition }
  | { type: "bind-table"; nodeId: string }
  | { type: "expand-table"; nodeId: string }
  | { type: "expand-prompt"; nodeId: string }
  | { type: "preview-asset"; node: CanvasAssetNode; content: CanvasAssetContent | null }
  | { type: "preview-web"; node: CanvasWebNode }
  | { type: "promote-asset"; nodeId: string }
  | { type: "edit-webgame-code"; nodeId: string }
  | { type: "export-webgame"; nodeId: string };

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

type LoadedCanvasProps = CanvasWorkspaceProps & { board: CanvasBoard };

const CARD_WIDTH = 256;
const TABLE_DEFAULT_WIDTH = 420;
const TABLE_DEFAULT_HEIGHT = 260;
const WEBGAME_DEFAULT_WIDTH = 360;
const WEBGAME_DEFAULT_HEIGHT = 240;
const CARD_GAP = 34;
const ROW_HEIGHT = 160;
const SECONDARY_PAN_BUTTONS = [1, 2];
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

function isValidProjectRelativePath(raw: string): boolean {
  const path = raw.trim();
  if (!path) return false;
  if (path.startsWith("/") || path.startsWith("\\")) return false;
  if (path.length >= 2 && path[1] === ":") return false;
  if (/[\x00-\x1f\x7f]/.test(path)) return false;
  if (path.split(/[/\\]/).some(part => part === "" || part === "." || part === "..")) return false;
  return true;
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
  onPreview: (path: string) => void;
  onDraft: (id: string) => void;
  onViewLinks: (id: string) => void;
  onUpdateNode: (id: string, patch: Partial<CanvasNode>) => void;
  onResizeNode: (id: string, width: number, height: number) => void;
  onPromptChange: (id: string, prompt: string) => void;
  onModelChange: (id: string, modelRef: string) => void;
  onRunAi: (id: string) => void;
  onAbortAi: (id: string) => void;
  onCascadeFromBar: (id: string) => void;
  onUndoAi: (id: string) => void;
  onExportTableJson: (id: string) => void;
  onExportTableCsv: (id: string) => void;
  onBindTable: (id: string) => void;
  onSyncTable: (id: string) => void;
  onReloadTable: (id: string) => void;
  onExpandTable: (id: string) => void;
  onExpandPrompt: (id: string) => void;
  onPreviewAsset: (node: CanvasAssetNode, content: CanvasAssetContent | null) => void;
  onPromoteAsset: (id: string) => void;
  onRefreshWeb: (id: string) => void;
  onEditWebUrl: (node: CanvasWebNode) => void;
  onPreviewWeb: (node: CanvasWebNode) => void;
  activePreviewNodeId: string | null;
  onOpenWebGamePreview?: (nodeId: string) => void;
  onEditWebGameCode: (nodeId: string) => void;
  onExportWebGame: (nodeId: string) => void;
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
  return (
    <article
      className="canvas-card canvas-file-card"
      data-testid="canvas-file-card"
      data-canvas-node={node.id}
      data-selected={selected}
      onDoubleClick={() => onPreview(node.path)}
    >
      <Handle type="target" position={Position.Left} aria-hidden="true" />
      <Handle type="source" position={Position.Right} aria-hidden="true" />
      <div className="canvas-card-heading">
        <span className="canvas-card-icon" title={copy.file} aria-hidden="true">
          {isImage
            ? <IconImageIcon className="canvas-glyph" aria-hidden="true" />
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
      <p className="canvas-file-path" title={node.path}>{node.path}</p>
      <div className="canvas-card-actions" onDoubleClick={event => event.stopPropagation()}>
        <ActionButton label={title} onClick={() => onEdit(node)}><IconEdit className="canvas-glyph" aria-hidden="true" /></ActionButton>
        <ActionButton label={`${copy.openFile} ${node.title}`} onClick={() => onPreview(node.path)}>
          <IconExternalLink className="canvas-glyph" aria-hidden="true" />
        </ActionButton>
      </div>
    </article>
  );
});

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
    copy, language, config, onSelect, onEdit, onDraft, onViewLinks, onResizeNode,
    onPromptChange, onModelChange, onRunAi, onAbortAi, onCascadeFromBar, onUndoAi, onExpandPrompt,
  } = actions;
  const { linkedCount, allLinksAreFiles, upstreamNodes, hasDownstream, running, streamPreview, canUndo } = data;
  const title = `${copy.edit} ${node.title}`;
  const displayBody = running
    ? (streamPreview?.trim() || copy.generating)
    : node.markdown.trim();

  return (
    <>
      <NodeResizer
        isVisible={selected}
        minWidth={240}
        minHeight={120}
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
        onDoubleClick={() => onEdit(node)}
      >
        <Handle type="target" position={Position.Left} aria-hidden="true" />
        <Handle type="source" position={Position.Right} aria-hidden="true" />
        <div className="canvas-card-heading">
          <span className="canvas-card-icon" title={copy.note} aria-hidden="true">
            <IconFileText className="canvas-glyph" aria-hidden="true" />
          </span>
          <h3 title={node.title}>{node.title}</h3>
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
        <p className="canvas-card-body" data-empty={!displayBody}>
          {displayBody.slice(0, 320) || copy.noBody}
        </p>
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
        running={running}
        canUndo={canUndo}
        onPromptChange={onPromptChange}
        onModelChange={onModelChange}
        onRun={onRunAi}
        onAbort={onAbortAi}
        onCascade={onCascadeFromBar}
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

  if (node.kind === "webgame") {
    return (
      <WebGameNodeCard
        node={node}
        selected={selected}
        isPreviewActive={actions.activePreviewNodeId === node.id}
        language={actions.language}
        canImportFiles={actions.canImportFiles}
        config={actions.config}
        upstreamNodes={data.upstreamNodes}
        hasDownstream={data.hasDownstream}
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
        onUndo={actions.onUndoAi}
        onOpenPreview={actions.onOpenWebGamePreview}
        onEditCode={actions.onEditWebGameCode}
        onExport={actions.onExportWebGame}
        onDraft={actions.onDraft}
        onExpandPrompt={actions.onExpandPrompt}
      />
    );
  }

  if (node.kind === "file") {
    return <FileCard node={node} selected={selected} actions={actions} />;
  }

  return <NoteCard node={node} data={data} selected={selected} actions={actions} />;
});

const nodeTypes = { "canvas-card": FlowCard };

function CanvasDialog({ title, copy, onClose, wide, children }: {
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

function EditCardDialog({ node, copy, onClose, onSave }: {
  node: CanvasNode | null;
  copy: Copy;
  onClose: () => void;
  onSave: (title: string, markdown: string) => void;
}) {
  const isNote = !node || node.kind === "note";
  const [title, setTitle] = useState(node?.title || "");
  const [markdown, setMarkdown] = useState(node?.kind === "note" ? node.markdown : "");
  const [preview, setPreview] = useState(false);
  const inputId = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSave(title.trim() || node?.title || copy.noteTitle, markdown);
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
  if (node.kind === "webgame") return <IconCode className="canvas-glyph" aria-hidden="true" />;
  return <IconFileText className="canvas-glyph" aria-hidden="true" />;
}

function sourceSubtitle(node: CanvasNode, copy: Copy): string {
  if (node.kind === "file") return node.path;
  if (node.kind === "web") return node.url;
  if (node.kind === "asset") return `${node.fileName} · ${formatAssetBytes(node.sizeBytes)}`;
  if (node.kind === "table") return `${copy.table} · ${node.rows.length}×${node.columns.length}`;
  if (node.kind === "webgame") return `${copy.webgame}${node.framework ? ` · ${node.framework.toUpperCase()}` : ""}`;
  return copy.note;
}

function LinkedSourcesDialog({ links, allFiles, copy, onClose, onUnlink, onPreview }: {
  links: { id: string; source: CanvasNode }[];
  allFiles: boolean;
  copy: Copy;
  onClose: () => void;
  onUnlink: (id: string) => void;
  onPreview: (path: string) => void;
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
                  onClick={() => { onClose(); onPreview(source.path); }}>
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
  node: CanvasTableNode | CanvasNoteNode | CanvasWebGameNode;
  copy: Copy;
  onClose: () => void;
  onSave: (prompt: string, runAfter: boolean) => void;
}) {
  const [prompt, setPrompt] = useState(node.prompt ?? "");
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
            disabled={!prompt.trim()}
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
          <img src={content.dataUrl} alt={node.title} className="canvas-preview-modal-img" />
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

function WebGameCodeDialog({ node, copy, onClose, onSave }: {
  node: CanvasWebGameNode;
  copy: Copy;
  onClose: () => void;
  onSave: (patch: Partial<CanvasWebGameNode>) => void;
}) {
  const [title, setTitle] = useState(node.title);
  const [framework, setFramework] = useState<CanvasWebGameFramework>(node.framework ?? "html5");
  const [html, setHtml] = useState(node.html);
  const [err, setErr] = useState("");
  const titleId = useId();
  const frameworkId = useId();
  const htmlId = useId();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!html.trim()) {
      setErr(copy.htmlEmptyError);
      return;
    }
    onSave({
      title: title.trim() || node.title,
      framework,
      html,
    });
  };

  return (
    <CanvasDialog title={`${copy.editWebGameCodeTitle} · ${node.title}`} copy={copy} onClose={onClose} wide>
      <form className="canvas-dialog-form" data-testid="canvas-webgame-code-dialog" onSubmit={submit}>
        <label htmlFor={titleId}>{copy.title}</label>
        <input
          id={titleId}
          className="canvas-input"
          value={title}
          onChange={event => setTitle(event.target.value)}
        />
        <label htmlFor={frameworkId}>{copy.frameworkLabel}</label>
        <select
          id={frameworkId}
          className="canvas-input"
          value={framework}
          onChange={event => setFramework(event.target.value as CanvasWebGameFramework)}
        >
          <option value="html5">HTML5</option>
          <option value="phaser">Phaser</option>
          <option value="threejs">Three.js</option>
          <option value="custom">Custom</option>
        </select>
        <label htmlFor={htmlId}>{copy.htmlSourceLabel}</label>
        <textarea
          id={htmlId}
          className="canvas-input canvas-editor canvas-webgame-code-editor"
          data-initial-focus
          spellCheck={false}
          value={html}
          onChange={event => {
            setHtml(event.target.value);
            if (err) setErr("");
          }}
        />
        {err && <p className="canvas-inline-error" role="alert">{err}</p>}
        <footer className="canvas-dialog-footer">
          <button type="button" className="canvas-button" onClick={onClose}>{copy.cancel}</button>
          <button type="submit" className="canvas-button canvas-button-primary">{copy.save}</button>
        </footer>
      </form>
    </CanvasDialog>
  );
}

function ExportWebGameDialog({ node, copy, onClose, onExportToWorkspace, onDownloadHtml }: {
  node: CanvasWebGameNode;
  copy: Copy;
  onClose: () => void;
  onExportToWorkspace: (relativePath: string) => Promise<void>;
  onDownloadHtml: () => Promise<void>;
}) {
  const [relativePath, setRelativePath] = useState(
    node.exportPath?.trim() || `prototypes/${slugifyFilename(node.title, "web-game")}.html`,
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const inputId = useId();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const trimmed = relativePath.trim();
    if (!isValidProjectRelativePath(trimmed)) {
      setErr(copy.invalidRelativePath);
      return;
    }
    setBusy(true);
    setErr("");
    try {
      await onExportToWorkspace(trimmed);
      onClose();
    } catch (error) {
      setErr(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <CanvasDialog title={`${copy.exportWebGameTitle} · ${node.title}`} copy={copy} onClose={onClose}>
      <form className="canvas-dialog-form" data-testid="canvas-webgame-export-dialog" onSubmit={submit}>
        <label htmlFor={inputId}>{copy.exportPathLabel}</label>
        <input
          id={inputId}
          className="canvas-input"
          data-initial-focus
          value={relativePath}
          placeholder="prototypes/web-game.html"
          onChange={event => {
            setRelativePath(event.target.value);
            if (err) setErr("");
          }}
        />
        {err && <p className="canvas-inline-error" role="alert">{err}</p>}
        <footer className="canvas-dialog-footer">
          <button
            type="button"
            className="canvas-button"
            disabled={busy}
            onClick={() => {
              setErr("");
              void onDownloadHtml().catch(error => {
                setErr(error instanceof Error ? error.message : String(error));
              });
            }}
          >
            {copy.downloadHtml}
          </button>
          <span className="canvas-spacer" />
          <button type="button" className="canvas-button" onClick={onClose}>{copy.cancel}</button>
          <button type="submit" className="canvas-button canvas-button-primary" disabled={!relativePath.trim() || busy}>
            {busy ? copy.exporting : copy.exportToProject}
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

function getCanvasNodeSize(node: CanvasNode): CardSize {
  const defaultWidth =
    node.kind === "table"
      ? TABLE_DEFAULT_WIDTH
      : node.kind === "webgame"
        ? WEBGAME_DEFAULT_WIDTH
        : CARD_WIDTH;
  const defaultHeight =
    node.kind === "table"
      ? TABLE_DEFAULT_HEIGHT
      : node.kind === "webgame"
        ? WEBGAME_DEFAULT_HEIGHT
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

function CanvasStatus({ boardName, copy, saving, error }: {
  boardName: string;
  copy: Copy;
  saving?: boolean;
  error?: boolean;
}) {
  return (
    <div className="canvas-heading">
      <span className="canvas-heading-icon"><IconColumns className="canvas-glyph" aria-hidden="true" /></span>
      <h2 title={boardName || copy.canvas}>{boardName || copy.canvas}</h2>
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

function CanvasSurface({
  board, boardName, workspace = "", config, language, canImportFiles, saving, error, onRetry,
  onChange, onImportFiles, onImportExternalAssets = DEFAULT_IMPORT_ASSETS, onPreviewFile, onDraftFromNote,
  activePreviewNodeId = null, onOpenWebGamePreview, externalRunRequest = null,
}: LoadedCanvasProps) {
  const copy = labels[language];
  const resolvedConfig = useMemo(() => config ?? createDefaultAppConfig(), [config]);
  const theme = useEffectiveThemeMode();
  const hostRef = useRef<HTMLDivElement>(null);
  const boardRef = useRef(board);
  boardRef.current = board;

  const [modal, setModal] = useState<Modal | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [handMode, setHandMode] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importingAssets, setImportingAssets] = useState(false);
  const [importError, setImportError] = useState("");
  const [runningNodes, setRunningNodes] = useState<Record<string, boolean>>({});
  const [streamPreviews, setStreamPreviews] = useState<Record<string, string>>({});
  const [undoSnapshots, setUndoSnapshots] = useState<Record<string, NodeUndoSnapshot>>({});
  const [cascadeProgress, setCascadeProgress] = useState<CascadeProgressState | null>(null);

  const fileImport = useRef<AbortController | null>(null);
  const assetImport = useRef<AbortController | null>(null);
  const runControllersRef = useRef(new Map<string, AbortController>());
  const cascadeControllerRef = useRef<AbortController | null>(null);
  const rightPointerDownRef = useRef<{ x: number; y: number } | null>(null);

  const [nodes, setNodes] = useState<FlowNode[]>([]);
  const [selectedEdges, setSelectedEdges] = useState(new Set<string>());
  const { screenToFlowPosition, fitView, zoomIn, zoomOut, getViewport, setViewport } = useReactFlow<FlowNode>();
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
    const current = getViewport();
    const target = board.viewport;
    if (current.x !== target.x || current.y !== target.y || current.zoom !== target.zoom) void setViewport(target);
  }, [board.viewport, getViewport, setViewport]);

  const kindLabel = useCallback((kind: CanvasNode["kind"]) => {
    if (kind === "note") return copy.note;
    if (kind === "file") return copy.file;
    if (kind === "table") return copy.table;
    if (kind === "asset") return copy.asset;
    if (kind === "webgame") return copy.webgame;
    return copy.web;
  }, [copy]);

  const nodeGraphMeta = useMemo(() => {
    const map = new Map<string, {
      linkedCount: number;
      allLinksAreFiles: boolean;
      upstreamNodes: UpstreamNodeRef[];
      hasDownstream: boolean;
    }>();
    for (const node of board.nodes) {
      const incoming = getCanvasIncomingNodes(board, node.id);
      const allLinksAreFiles = incoming.length > 0 && incoming.every(item => item.kind === "file");
      const upstreamNodes = (node.kind === "table" || node.kind === "note" || node.kind === "webgame")
        ? collectUpstreamNodesInOrder(board, node.id)
        : [];
      const hasDownstream = planDownstreamExecution(board, node.id, false).length > 0;
      map.set(node.id, { linkedCount: incoming.length, allLinksAreFiles, upstreamNodes, hasDownstream });
    }
    return map;
  }, [board]);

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
        };
        const running = Boolean(runningNodes[node.id]);
        const streamPreview = streamPreviews[node.id];
        const canUndo = Boolean(undoSnapshots[node.id]);
        const ariaLabel = `${kindLabel(node.kind)}: ${node.title}`;

        const nextStyle = previous?.resizing
          ? previous.style
          : node.width || node.height
            ? {
                ...(node.width
                  ? { width: node.width }
                  : node.kind === "table"
                    ? { width: TABLE_DEFAULT_WIDTH }
                    : node.kind === "webgame"
                      ? { width: WEBGAME_DEFAULT_WIDTH }
                      : {}),
                ...(node.height ? { height: node.height } : {}),
              }
            : node.kind === "table"
              ? { width: TABLE_DEFAULT_WIDTH }
              : node.kind === "webgame"
                ? { width: WEBGAME_DEFAULT_WIDTH }
                : undefined;

        if (
          previous
          && previous.data.node === node
          && previous.data.linkedCount === meta.linkedCount
          && previous.data.allLinksAreFiles === meta.allLinksAreFiles
          && previous.data.upstreamNodes === meta.upstreamNodes
          && previous.data.hasDownstream === meta.hasDownstream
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
          style: nextStyle,
          data: {
            node,
            linkedCount: meta.linkedCount,
            allLinksAreFiles: meta.allLinksAreFiles,
            upstreamNodes: meta.upstreamNodes,
            hasDownstream: meta.hasDownstream,
            running,
            streamPreview,
            canUndo,
          },
          ariaLabel,
        };
      });
    });
  }, [board.nodes, nodeGraphMeta, runningNodes, streamPreviews, undoSnapshots, kindLabel]);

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
    return board.edges.map(edge => {
      const isSelected = selectedEdges.has(edge.id);
      const isUpstream = upstreamEdgeIds.has(edge.id);
      const isDownstream = downstreamEdgeIds.has(edge.id);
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
        className,
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: isSelected || isUpstream || isDownstream ? "var(--accent)" : "var(--canvas-link)",
        },
        ariaLabel: `${nodesById.get(edge.source)?.title || copy.file} → ${nodesById.get(edge.target)?.title || copy.note}`,
      };
    });
  }, [board.edges, selectedEdges, selectedNodeIds.length, upstreamEdgeIds, downstreamEdgeIds, nodesById, copy.file, copy.note]);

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

  const onEdit = useCallback((node: CanvasNode) => setModal({ type: "edit", node }), []);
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
    } else if (node.kind === "webgame") {
      setUndoSnapshots(prev => ({
        ...prev,
        [node.id]: {
          kind: "webgame",
          title: node.title,
          html: node.html,
          framework: node.framework,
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
    } else if (snapshot.kind === "webgame") {
      const patch = {
        title: snapshot.title,
        html: snapshot.html,
        framework: snapshot.framework,
        lastError: undefined,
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

  const startNodeRun = useCallback((nodeId: string, instructionOverride?: string) => {
    if (runControllersRef.current.has(nodeId)) return;
    const target = boardRef.current.nodes.find(n => n.id === nodeId);
    if (!target || (target.kind !== "table" && target.kind !== "note" && target.kind !== "webgame")) return;
    const instruction = (instructionOverride ?? target.prompt ?? "").trim();
    if (!instruction) return;

    const controller = new AbortController();
    runControllersRef.current.set(nodeId, controller);
    setRunningNodes(prev => ({ ...prev, [nodeId]: true }));
    setStreamPreviews(prev => ({ ...prev, [nodeId]: "" }));
    onChange(current => updateCanvasNode(current, nodeId, { lastError: undefined }));

    void runCanvasNodeGeneration({
      board: boardRef.current,
      nodeId,
      instruction,
      modelRef: target.modelRef,
      config: resolvedConfig,
      workspace,
      language,
      signal: controller.signal,
      onStreamText: text => setStreamPreviews(prev => ({ ...prev, [nodeId]: text })),
    })
      .then(result => {
        const latestNode = boardRef.current.nodes.find(n => n.id === nodeId);
        if (latestNode) saveUndoSnapshot(latestNode);
        const patch = canvasRunResultToPatch(result, latestNode);
        if (
          result.kind === "table"
          && result.title
          && latestNode?.kind === "table"
          && latestNode.title === labels.zh.tableDefaultTitle
        ) {
          (patch as Partial<CanvasTableNode>).title = result.title;
        }
        if (
          result.kind === "webgame"
          && result.title
          && latestNode?.kind === "webgame"
          && latestNode.title === labels.zh.webGameDefaultTitle
        ) {
          (patch as Partial<CanvasWebGameNode>).title = result.title;
        }
        boardRef.current = updateCanvasNode(boardRef.current, nodeId, patch);
        onChange(current => updateCanvasNode(current, nodeId, patch));
      })
      .catch(err => {
        if (err instanceof Error && err.name === "AbortError") return;
        const message = err instanceof Error ? err.message : String(err);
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
  }, [resolvedConfig, workspace, language, onChange, saveUndoSnapshot]);

  const onRunAi = useCallback((nodeId: string) => {
    startNodeRun(nodeId);
  }, [startNodeRun]);

  const handledExternalRunIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!externalRunRequest) return;
    if (handledExternalRunIdRef.current === externalRunRequest.id) return;
    const target = boardRef.current.nodes.find(n => n.id === externalRunRequest.nodeId);
    if (!target || (target.kind !== "table" && target.kind !== "note" && target.kind !== "webgame")) return;
    const instruction = externalRunRequest.instruction.trim();
    if (!instruction) return;
    handledExternalRunIdRef.current = externalRunRequest.id;

    boardRef.current = updateCanvasNode(boardRef.current, target.id, {
      prompt: instruction,
      lastError: undefined,
    });
    onChange(current => updateCanvasNode(current, target.id, {
      prompt: instruction,
      lastError: undefined,
    }));
    setNodes(current => current.map(n => ({ ...n, selected: n.id === target.id })));
    startNodeRun(target.id, instruction);
  }, [externalRunRequest, onChange, startNodeRun]);

  const onAbortAi = useCallback((nodeId: string) => {
    runControllersRef.current.get(nodeId)?.abort();
    if (cascadeProgress?.currentNodeId === nodeId) {
      cascadeControllerRef.current?.abort();
    }
  }, [cascadeProgress]);

  const runCascade = useCallback((startNodeId: string, includeSelf: boolean) => {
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

    void runCanvasCascade({
      getBoard: () => boardRef.current,
      applyNodeUpdate: (id, patch) => {
        const currentNode = boardRef.current.nodes.find(n => n.id === id);
        if (currentNode && !("lastError" in patch && patch.lastError)) {
          saveUndoSnapshot(currentNode);
        }
        boardRef.current = updateCanvasNode(boardRef.current, id, patch);
        onChange(current => updateCanvasNode(current, id, patch));
      },
      startNodeId,
      includeSelf,
      config: resolvedConfig,
      workspace,
      language,
      signal: controller.signal,
      onNodeStatus: (id, status) => {
        if (status === "running") {
          setRunningNodes(prev => ({ ...prev, [id]: true }));
          setStreamPreviews(prev => ({ ...prev, [id]: "" }));
          setCascadeProgress({
            total: plan.length,
            completed: finished,
            currentNodeId: id,
            currentTitle: titleOf(id),
          });
        } else {
          if (status === "done" || status === "skipped") finished += 1;
          setRunningNodes(prev => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
          setStreamPreviews(prev => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
          setCascadeProgress(prev => prev ? { ...prev, completed: finished } : null);
        }
      },
      onNodeStreamText: (id, text) => {
        setStreamPreviews(prev => ({ ...prev, [id]: text }));
      },
    }).finally(() => {
      if (cascadeControllerRef.current === controller) {
        cascadeControllerRef.current = null;
        setCascadeProgress(null);
      }
    });
  }, [resolvedConfig, workspace, language, onChange, saveUndoSnapshot]);

  const onCascadeFromBar = useCallback((nodeId: string) => {
    const target = boardRef.current.nodes.find(n => n.id === nodeId);
    const hasPrompt = Boolean(
      target && (target.kind === "table" || target.kind === "note" || target.kind === "webgame") && target.prompt?.trim(),
    );
    runCascade(nodeId, hasPrompt);
  }, [runCascade]);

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

  const onEditWebGameCode = useCallback((nodeId: string) => {
    setModal({ type: "edit-webgame-code", nodeId });
  }, []);

  const exportWebGameHtmlDownload = useCallback(async (nodeId: string) => {
    const node = boardRef.current.nodes.find(n => n.id === nodeId);
    if (!node || node.kind !== "webgame") return;
    setImportError("");
    try {
      const initialData = await buildLiveGameDataPayload(boardRef.current, node.id, { workspace });
      const html = compileStandaloneExportHtml(node.html, initialData);
      downloadTextFile(`${slugifyFilename(node.title, "web-game")}.html`, html, "text/html;charset=utf-8");
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    }
  }, [workspace]);

  const onExportWebGame = useCallback((nodeId: string) => {
    if (canImportFiles) {
      setModal({ type: "export-webgame", nodeId });
    } else {
      void exportWebGameHtmlDownload(nodeId);
    }
  }, [canImportFiles, exportWebGameHtmlDownload]);

  const cardActions = useMemo<CardActionsValue>(() => ({
    copy, language, workspace, config: resolvedConfig, canImportFiles,
    onSelect, onEdit, onPreview: onPreviewFile, onDraft: onDraftFromNote, onViewLinks,
    onUpdateNode, onResizeNode, onPromptChange, onModelChange,
    onRunAi, onAbortAi, onCascadeFromBar, onUndoAi,
    onExportTableJson, onExportTableCsv, onBindTable, onSyncTable, onReloadTable,
    onExpandTable, onExpandPrompt, onPreviewAsset, onPromoteAsset,
    onRefreshWeb: fetchWebNode, onEditWebUrl, onPreviewWeb,
    activePreviewNodeId, onOpenWebGamePreview, onEditWebGameCode, onExportWebGame,
  }), [
    copy, language, workspace, resolvedConfig, canImportFiles,
    onSelect, onEdit, onPreviewFile, onDraftFromNote, onViewLinks,
    onUpdateNode, onResizeNode, onPromptChange, onModelChange,
    onRunAi, onAbortAi, onCascadeFromBar, onUndoAi,
    onExportTableJson, onExportTableCsv, onBindTable, onSyncTable, onReloadTable,
    onExpandTable, onExpandPrompt, onPreviewAsset, onPromoteAsset,
    fetchWebNode, onEditWebUrl, onPreviewWeb,
    activePreviewNodeId, onOpenWebGamePreview, onEditWebGameCode, onExportWebGame,
  ]);

  const moveEnd = useCallback((_event: unknown, viewport: Viewport) => {
    onChange(current => {
      const previous = current.viewport;
      return previous.x === viewport.x && previous.y === viewport.y && previous.zoom === viewport.zoom
        ? current : { ...current, viewport };
    });
  }, [onChange]);

  const isValidConnection = useCallback(({ source, target }: Connection | Edge) =>
    !!source && !!target && canConnectCanvasNodes(boardRef.current, source, target),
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

  const removeSelected = () => {
    const edgeIds = new Set(selectedLinkIds);
    onChange(current => {
      const next = removeCanvasNodes(current, selectedNodeIds);
      return edgeIds.size ? { ...next, edges: next.edges.filter(edge => !edgeIds.has(edge.id)) } : next;
    });
    setSelectedEdges(new Set());
  };

  const getPlacement = useCallback((isBulk: boolean) => {
    const rect = hostRef.current?.getBoundingClientRect();
    if (!rect) return { origin: { x: 32, y: 40 }, columns: 1 };
    const start = screenToFlowPosition({
      x: isBulk ? rect.left + 30 : rect.left + rect.width * 0.5 - CARD_WIDTH * zoom / 2,
      y: rect.top + Math.min(100, rect.height * 0.2),
    });
    const columns = Math.max(1, Math.floor((rect.width - 40) / ((CARD_WIDTH + CARD_GAP) * zoom)));
    return { origin: start, columns };
  }, [screenToFlowPosition, zoom]);

  const saveCard = (node: CanvasNode | null, title: string, markdown: string, position?: XYPosition) => {
    if (node) {
      onChange(current => ({
        ...current,
        nodes: current.nodes.map(item =>
          item.id !== node.id ? item : item.kind === "note" ? { ...item, title, markdown } : { ...item, title }),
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
    const { origin, columns } = getPlacement(false);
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

  const createWebGameAt = useCallback((atPosition?: XYPosition) => {
    const { origin, columns } = getPlacement(false);
    const pos = atPosition ?? placeCard(boardRef.current.nodes, origin, columns, 0, {
      width: WEBGAME_DEFAULT_WIDTH,
      height: WEBGAME_DEFAULT_HEIGHT,
    });
    const newGame = createDefaultWebGameNode(pos, copy.webGameDefaultTitle);
    onChange(current => ({ ...current, nodes: [...current.nodes, newGame] }));
    requestAnimationFrame(() => {
      setNodes(current => current.map(n => ({ ...n, selected: n.id === newGame.id })));
    });
  }, [getPlacement, copy.webGameDefaultTitle, onChange]);

  const addWebAt = useCallback((url: string, atPosition?: XYPosition) => {
    const { origin, columns } = getPlacement(false);
    const pos = atPosition ?? placeCard(boardRef.current.nodes, origin, columns);
    const newWeb = createWebNode(pos, url);
    newWeb.status = "loading";
    boardRef.current = { ...boardRef.current, nodes: [...boardRef.current.nodes, newWeb] };
    onChange(current => ({ ...current, nodes: [...current.nodes, newWeb] }));
    fetchWebNode(newWeb.id, url);
  }, [getPlacement, onChange, fetchWebNode]);

  const startNote = (position?: XYPosition) => setModal({ type: "edit", node: null, position });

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
      case "new-table":
        createTableAt(action.flowPosition);
        break;
      case "new-note":
        startNote(action.flowPosition);
        break;
      case "new-webgame":
        createWebGameAt(action.flowPosition);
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
      case "send-to-chat":
        onDraftFromNote(action.nodeId);
        break;
      case "play-webgame":
        onOpenWebGamePreview?.(action.nodeId);
        break;
      case "edit-webgame-code":
        onEditWebGameCode(action.nodeId);
        break;
      case "export-webgame-html":
        void exportWebGameHtmlDownload(action.nodeId);
        break;
      case "export-webgame-workspace":
        setModal({ type: "export-webgame", nodeId: action.nodeId });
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
    createTableAt, createWebGameAt, startAssetPicker, startPicker, onRunAi, runCascade, onDraftFromNote,
    onOpenWebGamePreview, onEditWebGameCode, exportWebGameHtmlDownload,
    onBindTable, onSyncTable, onReloadTable, onExportTableJson, onExportTableCsv,
    onPromoteAsset, fetchWebNode, onChange,
  ]);

  const openContextMenuIfNotDragged = useCallback((
    clientX: number,
    clientY: number,
    target: CanvasContextMenuTarget,
  ) => {
    const start = rightPointerDownRef.current;
    const distance = start ? Math.hypot(clientX - start.x, clientY - start.y) : 0;
    if (distance <= 5) {
      setContextMenu({ x: clientX, y: clientY, target });
    }
  }, []);

  const handlePaneContextMenu = useCallback((event: MouseEvent | React.MouseEvent) => {
    event.preventDefault();
    const flowPosition = screenToFlowPosition({ x: event.clientX, y: event.clientY });
    openContextMenuIfNotDragged(event.clientX, event.clientY, { type: "pane", flowPosition });
  }, [screenToFlowPosition, openContextMenuIfNotDragged]);

  const handleNodeContextMenu = useCallback((event: React.MouseEvent, flowNode: FlowNode) => {
    event.preventDefault();
    const flowPosition = screenToFlowPosition({ x: event.clientX, y: event.clientY });
    openContextMenuIfNotDragged(event.clientX, event.clientY, {
      type: "node",
      node: flowNode.data.node,
      flowPosition,
    });
  }, [screenToFlowPosition, openContextMenuIfNotDragged]);

  const handleViewportDragOver = useCallback((event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }, []);

  const handleViewportDrop = useCallback(async (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setImportError("");
    const dropPos = screenToFlowPosition({ x: event.clientX, y: event.clientY });
    const dt = event.dataTransfer;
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
  }, [screenToFlowPosition, canImportFiles, workspace, addWebAt, addFiles, addAssets]);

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
    ? board.nodes.find((n): n is CanvasTableNode | CanvasNoteNode | CanvasWebGameNode =>
        n.id === modal.nodeId && (n.kind === "table" || n.kind === "note" || n.kind === "webgame")) ?? null
    : null;
  const activeModalPromoteAsset = modal?.type === "promote-asset"
    ? board.nodes.find((n): n is CanvasAssetNode => n.id === modal.nodeId && n.kind === "asset") ?? null
    : null;
  const activeModalWebGameCode = modal?.type === "edit-webgame-code"
    ? board.nodes.find((n): n is CanvasWebGameNode => n.id === modal.nodeId && n.kind === "webgame") ?? null
    : null;
  const activeModalWebGameExport = modal?.type === "export-webgame"
    ? board.nodes.find((n): n is CanvasWebGameNode => n.id === modal.nodeId && n.kind === "webgame") ?? null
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

  return (
    <>
      <header className="canvas-topbar">
        <CanvasStatus boardName={boardName} copy={copy} saving={saving} error={!!error} />
        <div className="canvas-topbar-actions">
          <button type="button" className="canvas-button canvas-button-subtle" onClick={() => startNote()}>
            <IconPlus className="canvas-glyph" aria-hidden="true" /> {copy.newNote}
          </button>
          <button type="button" className="canvas-button canvas-button-subtle" onClick={() => createTableAt()}>
            <IconFileTable className="canvas-glyph" aria-hidden="true" /> {copy.newTable}
          </button>
          <button
            type="button"
            className="canvas-button canvas-button-subtle"
            data-testid="canvas-new-webgame"
            onClick={() => createWebGameAt()}
          >
            <svg className="canvas-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="6" y1="12" x2="10" y2="12" />
              <line x1="8" y1="10" x2="8" y2="14" />
              <line x1="15" y1="13" x2="15.01" y2="13" />
              <line x1="18" y1="11" x2="18.01" y2="11" />
              <rect x="2" y="6" width="20" height="12" rx="4" />
            </svg>
            {copy.newWebGame}
          </button>
          <button type="button" className="canvas-button canvas-button-subtle" onClick={() => void startAssetPicker()} disabled={importingAssets}>
            <IconImageIcon className="canvas-glyph" aria-hidden="true" /> {importingAssets ? copy.loadingAssets : copy.addAsset}
          </button>
          <button type="button" className="canvas-button canvas-button-subtle" onClick={() => setModal({ type: "web", node: null })}>
            <IconGlobe className="canvas-glyph" aria-hidden="true" /> {copy.addWeb}
          </button>
          {canImportFiles && (
            <button type="button" className="canvas-button canvas-button-subtle" onClick={() => void startPicker()} disabled={importing}>
              <IconFolderPlus className="canvas-glyph" aria-hidden="true" /> {importing ? copy.loadingFiles : copy.addFiles}
            </button>
          )}
        </div>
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
        onPointerDownCapture={event => {
          if (event.button === 2) {
            rightPointerDownRef.current = { x: event.clientX, y: event.clientY };
          }
        }}
        onPointerMoveCapture={event => {
          if ((event.buttons & 2) !== 0 && rightPointerDownRef.current) {
            const moved = Math.hypot(
              event.clientX - rightPointerDownRef.current.x,
              event.clientY - rightPointerDownRef.current.y,
            );
            if (moved > 5 && contextMenu) setContextMenu(null);
          }
        }}
        onPointerUpCapture={event => {
          if (event.button === 2) {
            window.setTimeout(() => { rightPointerDownRef.current = null; }, 0);
          }
        }}
        onDragOver={handleViewportDragOver}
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
            nodes={nodes} edges={edges} nodeTypes={nodeTypes}
            colorMode={theme === "light" ? "light" : "dark"}
            defaultViewport={board.viewport}
            onNodesChange={changeNodes} onEdgesChange={changeEdges}
            onMoveEnd={moveEnd} isValidConnection={isValidConnection}
            onConnect={({ source, target }) => connect([source], target)}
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
            <div className="canvas-empty-mark"><IconColumns className="canvas-glyph" aria-hidden="true" /></div>
            <h3>{copy.emptyTitle}</h3>
            <p>{canImportFiles ? copy.emptyDescription : copy.emptyGlobalDescription}</p>
          </div>
        )}

        <div className="canvas-dock" role="group" aria-label={copy.canvas}>
          {selectionCount > 0 && (
            <div className="canvas-dock-selection">
              <span>{copy.selectedCount(selectionCount)}</span>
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
          <div className="canvas-dock-viewport">
            <ActionButton label={copy.hand} pressed={handMode} onClick={() => setHandMode(mode => !mode)}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M8 13V5a1.5 1.5 0 0 1 3 0v5-7a1.5 1.5 0 0 1 3 0v7-5a1.5 1.5 0 0 1 3 0v6-3a1.5 1.5 0 0 1 3 0v6a7 7 0 0 1-7 7h-1.5a5 5 0 0 1-4.1-2.1l-3.1-4.5A1.5 1.5 0 0 1 6.6 13L8 14.5" />
              </svg>
            </ActionButton>
            <ActionButton label={copy.zoomOut} onClick={() => { void zoomOut({ duration: 150 }); }}><span aria-hidden="true">−</span></ActionButton>
            <span className="canvas-zoom">{Math.round(zoom * 100)}%</span>
            <ActionButton label={copy.zoomIn} onClick={() => { void zoomIn({ duration: 150 }); }}><IconPlus className="canvas-glyph" aria-hidden="true" /></ActionButton>
            <ActionButton label={copy.fit} onClick={() => { void fitView({ duration: 200, maxZoom: 1, padding: 0.16 }); }}><IconExpand className="canvas-glyph" aria-hidden="true" /></ActionButton>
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
          onClose={closeContextMenu}
          onAction={handleContextMenuAction}
        />
      )}

      {modal?.type === "edit" && (
        <EditCardDialog
          node={modal.node}
          copy={copy}
          onClose={closeModal}
          onSave={(title, markdown) => saveCard(modal.node, title, markdown, modal.position)}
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
      {modal?.type === "edit-webgame-code" && activeModalWebGameCode && (
        <WebGameCodeDialog
          node={activeModalWebGameCode}
          copy={copy}
          onClose={closeModal}
          onSave={patch => {
            onUpdateNode(activeModalWebGameCode.id, patch);
            closeModal();
          }}
        />
      )}
      {modal?.type === "export-webgame" && activeModalWebGameExport && workspace && (
        <ExportWebGameDialog
          node={activeModalWebGameExport}
          copy={copy}
          onClose={closeModal}
          onDownloadHtml={() => exportWebGameHtmlDownload(activeModalWebGameExport.id)}
          onExportToWorkspace={async relativePath => {
            const result = await exportWebGameToWorkspace(
              activeModalWebGameExport,
              boardRef.current,
              workspace,
              relativePath,
            );
            boardRef.current = updateCanvasNode(boardRef.current, activeModalWebGameExport.id, {
              exportPath: result.path,
            });
            onChange(current => updateCanvasNode(current, activeModalWebGameExport.id, {
              exportPath: result.path,
            }));
          }}
        />
      )}
    </>
  );
}

export default function CanvasWorkspace(props: CanvasWorkspaceProps) {
  const copy = labels[props.language];
  return (
    <section className="canvas-workspace" aria-label={copy.canvas} data-testid="canvas-workspace">
      {props.board ? (
        <ReactFlowProvider>
          <CanvasSurface {...props} board={props.board} />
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
    </section>
  );
}
