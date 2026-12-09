import {
  Background, BackgroundVariant, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider,
  applyNodeChanges, useReactFlow, useViewport, type AriaLabelConfig, type Connection, type Edge, type EdgeChange,
  type Node, type NodeChange, type NodeProps, type Viewport, type XYPosition,
} from "@xyflow/react";
import {
  createContext, memo, useCallback, useContext, useId, useLayoutEffect, useMemo, useRef, useState,
  type FormEvent, type ReactNode,
} from "react";
import {
  addCanvasConnections, canvasFileTitle, createCanvasNodeId, removeCanvasNodes,
  type CanvasBoard, type CanvasFileNode, type CanvasNode, type CanvasNoteNode,
} from "../../lib/canvasBoard";
import {
  IconCheck, IconClose, IconColumns, IconEdit, IconExpand, IconExternalLink, IconFile,
  IconFileText, IconFolderPlus, IconPlus, IconTrash,
} from "../Icons";
import MarkdownRenderer from "../MarkdownRenderer";
import { useEffectiveThemeMode } from "../useThemePalette";
import "@xyflow/react/dist/style.css";
import "./CanvasWorkspace.css";

interface CanvasWorkspaceProps {
  board: CanvasBoard | null;
  boardName: string;
  language: "zh" | "en";
  canImportFiles: boolean;
  saving: boolean;
  error: string | null;
  onRetry: () => void;
  onChange: (update: (board: CanvasBoard) => CanvasBoard) => void;
  onImportFiles: () => Promise<string[]>;
  onPreviewFile: (path: string) => void;
  onDraftFromNote: (noteId: string) => void;
}

const labels = {
  zh: {
    canvas: "画布", newNote: "新建笔记", addFiles: "添加文件", title: "标题",
    note: "笔记", file: "项目文件", noteTitle: "未命名笔记", noBody: "双击编辑笔记",
    emptyTitle: "画布还是空的", emptyDescription: "创建一张笔记，或把项目文件加入画布。",
    emptyGlobalDescription: "创建一张笔记，或把对话中的回复加入画布。",
    select: "选择", edit: "编辑", rename: "重命名", preview: "预览", close: "关闭",
    openFile: "预览文件", draft: "根据引用起草", markdown: "Markdown 正文", save: "保存",
    cancel: "取消", retry: "重试", saving: "正在保存…", saved: "已保存",
    loading: "正在加载画布…", loadFailed: "画布加载失败", saveFailed: "画布暂未保存",
    loadingFiles: "正在添加文件…", fileError: "无法添加项目文件", connect: "连接到",
    chooseNote: "选择要关联的笔记", connectSelected: "建立关联", noTarget: "所选文件已关联到所有笔记。",
    linkedFiles: "关联文件", noLinks: "没有关联的文件", unlinkFile: (title: string) => `移除「${title}」的关联`,
    remove: "移除所选", removeLink: "移除所选关联", zoomIn: "放大", zoomOut: "缩小",
    fit: "适应画布", hand: "平移模式", emptyMarkdown: "暂无正文",
    linkedCount: (count: number) => `${count} 个关联文件`,
    selectedCount: (count: number) => `已选 ${count} 项`,
  },
  en: {
    canvas: "Canvas", newNote: "New note", addFiles: "Add files", title: "Title",
    note: "Note", file: "Project file", noteTitle: "Untitled note", noBody: "Double-click to edit",
    emptyTitle: "Your canvas is empty", emptyDescription: "Create a note or add files from your project.",
    emptyGlobalDescription: "Create a note or add a reply from the conversation.",
    select: "Select", edit: "Edit", rename: "Rename", preview: "Preview", close: "Close",
    openFile: "Preview file", draft: "Draft from references", markdown: "Markdown body", save: "Save",
    cancel: "Cancel", retry: "Retry", saving: "Saving…", saved: "Saved",
    loading: "Loading canvas…", loadFailed: "Could not load the canvas", saveFailed: "Canvas has unsaved changes",
    loadingFiles: "Adding files…", fileError: "Could not add project files", connect: "Link to note",
    chooseNote: "Choose a note to link", connectSelected: "Link files", noTarget: "The selected files are already linked to every note.",
    linkedFiles: "Linked files", noLinks: "No linked files", unlinkFile: (title: string) => `Remove link to ${title}`,
    remove: "Remove selected items", removeLink: "Remove selected links", zoomIn: "Zoom in", zoomOut: "Zoom out",
    fit: "Fit canvas", hand: "Pan mode", emptyMarkdown: "No text yet",
    linkedCount: (count: number) => `${count} linked ${count === 1 ? "file" : "files"}`,
    selectedCount: (count: number) => `${count} selected`,
  },
};

type Copy = typeof labels.en;
type FlowNode = Node<{ node: CanvasNode; linkedCount: number }, "canvas-card">;
type Modal =
  | { type: "edit"; node: CanvasNode | null }
  | { type: "connect"; sourceIds: string[] }
  | { type: "links"; noteId: string };
type LoadedCanvasProps = CanvasWorkspaceProps & { board: CanvasBoard };
const CARD_WIDTH = 256;
const CARD_GAP = 34;
const ROW_HEIGHT = 160;
const SECONDARY_PAN_BUTTONS = [1, 2];
const GRAPH_LABELS_ZH: Partial<AriaLabelConfig> = {
  "node.a11yDescription.default": "按回车键或空格选中节点，按 Delete 键移除，或按 Esc 键取消选择。",
  "node.a11yDescription.keyboardDisabled": "按回车键或空格选中节点。选中后可以用方向键移动，按 Delete 键移除，或按 Esc 键取消选择。",
  "node.a11yDescription.ariaLiveMessage": ({ x, y }) => `已移动节点，位置为 ${x}、${y}。`,
  "edge.a11yDescription.default": "按回车键或空格选中连线，按 Delete 键移除，或按 Esc 键取消选择。",
};

const CardActions = createContext<{
  copy: Copy;
  onSelect: (id: string) => void;
  onEdit: (node: CanvasNode) => void;
  onPreview: (path: string) => void;
  onDraft: (id: string) => void;
  onViewLinks: (id: string) => void;
} | null>(null);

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

const FlowCard = memo(function FlowCard({ data, selected }: NodeProps<FlowNode>) {
  const actions = useContext(CardActions);
  if (!actions) return null;
  const { copy, onSelect, onEdit, onPreview, onDraft, onViewLinks } = actions;
  const { node, linkedCount } = data;
  const isNote = node.kind === "note";
  const title = (isNote ? copy.edit : copy.rename) + " " + node.title;
  return (
    <article
      className="canvas-card"
      data-testid={isNote ? "canvas-note-card" : "canvas-file-card"}
      data-canvas-node={node.id}
      data-selected={selected}
      onDoubleClick={() => isNote ? onEdit(node) : onPreview(node.path)}
    >
      {isNote ? <Handle type="target" position={Position.Left} aria-hidden="true" />
        : <Handle type="source" position={Position.Right} aria-hidden="true" />}
      <div className="canvas-card-heading">
        <span className="canvas-card-icon" title={isNote ? copy.note : copy.file} aria-hidden="true">
          {isNote ? <IconFileText className="canvas-glyph" aria-hidden="true" /> : <IconFile className="canvas-glyph" aria-hidden="true" />}
        </span>
        <h3 title={node.title}>{node.title}</h3>
        <span onDoubleClick={event => event.stopPropagation()}>
          <ActionButton label={`${copy.select} ${node.title}`} pressed={selected} onClick={() => onSelect(node.id)}>
            {selected ? <IconCheck className="canvas-glyph" aria-hidden="true" /> : <span className="canvas-check-outline" aria-hidden="true" />}
          </ActionButton>
        </span>
      </div>
      {isNote
        ? <p className="canvas-card-body" data-empty={!node.markdown.trim()}>{node.markdown.trim().slice(0, 260) || copy.noBody}</p>
        : <p className="canvas-file-path" title={node.path}>{node.path}</p>}
      <div className="canvas-card-actions" onDoubleClick={event => event.stopPropagation()}>
        {isNote && linkedCount > 0 && (
          <button type="button" className="canvas-card-primary canvas-card-links nodrag nopan nokey" aria-haspopup="dialog"
            onClick={event => { event.stopPropagation(); onViewLinks(node.id); }}>{copy.linkedCount(linkedCount)}</button>
        )}
        <ActionButton label={title} onClick={() => onEdit(node)}><IconEdit className="canvas-glyph" aria-hidden="true" /></ActionButton>
        {isNote
          ? <button type="button" className="canvas-card-primary nodrag nopan nokey"
            onClick={event => { event.stopPropagation(); onDraft(node.id); }}>{copy.draft}</button>
          : <ActionButton label={`${copy.openFile} ${node.title}`} onClick={() => onPreview(node.path)}><IconExternalLink className="canvas-glyph" aria-hidden="true" /></ActionButton>}
      </div>
    </article>
  );
});

const nodeTypes = { "canvas-card": FlowCard };

function CanvasDialog({ title, copy, onClose, children }: {
  title: string;
  copy: Copy;
  onClose: () => void;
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
      className="canvas-dialog"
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
  const isNote = node?.kind !== "file";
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

function ConnectDialog({ notes, copy, onClose, onConnect }: {
  notes: CanvasNoteNode[];
  copy: Copy;
  onClose: () => void;
  onConnect: (noteId: string) => void;
}) {
  const [selected, setSelected] = useState(notes.length === 1 ? notes[0].id : "");
  return (
    <CanvasDialog title={copy.chooseNote} copy={copy} onClose={onClose}>
      <form className="canvas-dialog-form" onSubmit={event => { event.preventDefault(); if (selected) onConnect(selected); }}>
        <div className="canvas-picker-list">
          {notes.length === 0 && <p className="canvas-picker-status">{copy.noTarget}</p>}
          {notes.map(note => (
            <label key={note.id} className="canvas-picker-row">
              <input type="radio" name="canvas-target" checked={note.id === selected} onChange={() => setSelected(note.id)} />
              <span className="canvas-picker-file">{note.title}</span>
            </label>
          ))}
        </div>
        <footer className="canvas-dialog-footer">
          <button type="button" className="canvas-button" onClick={onClose}>{copy.cancel}</button>
          <button type="submit" className="canvas-button canvas-button-primary" disabled={!notes.some(note => note.id === selected)}>
            {copy.connectSelected}
          </button>
        </footer>
      </form>
    </CanvasDialog>
  );
}

function LinkedFilesDialog({ links, copy, onClose, onUnlink, onPreview }: {
  links: { id: string; file: CanvasFileNode }[];
  copy: Copy;
  onClose: () => void;
  onUnlink: (id: string) => void;
  onPreview: (path: string) => void;
}) {
  return (
    <CanvasDialog title={copy.linkedFiles} copy={copy} onClose={onClose}>
      <ul className="canvas-picker-list">
        {links.length === 0 && <li className="canvas-picker-status">{copy.noLinks}</li>}
        {links.map(({ id, file }) => (
          <li key={id} className="canvas-picker-row">
            <IconFile className="canvas-glyph" aria-hidden="true" />
            <div className="canvas-linked-file" title={file.path}>
              <span>{file.title}</span>
              <small>{file.path}</small>
            </div>
            <ActionButton label={`${copy.openFile} ${file.title}`}
              onClick={() => { onClose(); onPreview(file.path); }}>
              <IconExternalLink className="canvas-glyph" aria-hidden="true" />
            </ActionButton>
            <ActionButton label={copy.unlinkFile(file.title)} onClick={() => onUnlink(id)}>
              <IconTrash className="canvas-glyph" aria-hidden="true" />
            </ActionButton>
          </li>
        ))}
      </ul>
    </CanvasDialog>
  );
}

function placeCard(nodes: CanvasNode[], firstPosition: XYPosition, columns: number, index = 0): XYPosition {
  let position: XYPosition;
  do {
    position = {
      x: firstPosition.x + (index % columns) * (CARD_WIDTH + CARD_GAP),
      y: firstPosition.y + Math.floor(index / columns) * ROW_HEIGHT,
    };
    index++;
  } while (nodes.some(node => Math.abs(node.x - position.x) < CARD_WIDTH + CARD_GAP / 2 && Math.abs(node.y - position.y) < ROW_HEIGHT));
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

function CanvasSurface({
  board, boardName, language, canImportFiles, saving, error, onRetry,
  onChange, onImportFiles, onPreviewFile, onDraftFromNote,
}: LoadedCanvasProps) {
  const copy = labels[language];
  const theme = useEffectiveThemeMode();
  const hostRef = useRef<HTMLDivElement>(null);
  const [modal, setModal] = useState<Modal | null>(null);
  const [handMode, setHandMode] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState("");
  const fileImport = useRef<AbortController | null>(null);
  const [nodes, setNodes] = useState<FlowNode[]>([]);
  const [selectedEdges, setSelectedEdges] = useState(new Set<string>());
  const { screenToFlowPosition, fitView, zoomIn, zoomOut, getViewport, setViewport } = useReactFlow<FlowNode>();
  const { zoom } = useViewport();
  const notes = useMemo(() => board.nodes.filter((node): node is CanvasNoteNode => node.kind === "note"), [board.nodes]);
  const nodesById = useMemo(() => new Map(board.nodes.map(node => [node.id, node])), [board.nodes]);
  const connectedPairs = useMemo(() => new Set(board.edges.map(edge => `${edge.source}/${edge.target}`)), [board.edges]);
  const closeModal = useCallback(() => setModal(null), []);

  useLayoutEffect(() => () => fileImport.current?.abort(), []);
  useLayoutEffect(() => {
    const current = getViewport();
    const target = board.viewport;
    if (current.x !== target.x || current.y !== target.y || current.zoom !== target.zoom) void setViewport(target);
  }, [board.viewport, getViewport, setViewport]);

  useLayoutEffect(() => {
    const fileCounts = new Map<string, number>();
    board.edges.forEach(edge => fileCounts.set(edge.target, (fileCounts.get(edge.target) || 0) + 1));
    setNodes(current => {
      const existing = new Map(current.map(node => [node.id, node]));
      return board.nodes.map(node => {
        const previous = existing.get(node.id);
        const linkedCount = fileCounts.get(node.id) || 0;
        const ariaLabel = `${node.kind === "note" ? copy.note : copy.file}: ${node.title}`;
        if (previous?.data.node === node && previous.data.linkedCount === linkedCount && previous.ariaLabel === ariaLabel) return previous;
        return {
          ...previous,
          id: node.id,
          type: "canvas-card",
          position: previous?.dragging ? previous.position : { x: node.x, y: node.y },
          data: { node, linkedCount },
          ariaLabel,
        };
      });
    });
  }, [board.nodes, board.edges, copy.note, copy.file]);

  const edges = useMemo<Edge[]>(() => board.edges.map(edge => ({
    ...edge,
    type: "smoothstep",
    selected: selectedEdges.has(edge.id),
    markerEnd: { type: MarkerType.ArrowClosed, color: "var(--canvas-link)" },
    ariaLabel: `${nodesById.get(edge.source)?.title || copy.file} → ${nodesById.get(edge.target)?.title || copy.note}`,
  })), [board.edges, selectedEdges, nodesById, copy.file, copy.note]);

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
  const cardActions = useMemo(() => ({
    copy, onSelect, onEdit, onPreview: onPreviewFile, onDraft: onDraftFromNote, onViewLinks,
  }), [copy, onSelect, onEdit, onPreviewFile, onDraftFromNote, onViewLinks]);

  const moveEnd = useCallback((_event: unknown, viewport: Viewport) => {
    onChange(current => {
      const previous = current.viewport;
      return previous.x === viewport.x && previous.y === viewport.y && previous.zoom === viewport.zoom
        ? current : { ...current, viewport };
    });
  }, [onChange]);

  const isValidConnection = useCallback(({ source, target }: Connection | Edge) =>
    !!source && !!target && nodesById.get(source)?.kind === "file"
      && nodesById.get(target)?.kind === "note" && !connectedPairs.has(`${source}/${target}`),
  [nodesById, connectedPairs]);

  const connect = (sourceIds: string[], target: string) => {
    onChange(current => addCanvasConnections(current, sourceIds, target));
  };

  const selectedNodeIds = nodes.filter(node => node.selected).map(node => node.id);
  const selectedFiles = selectedNodeIds.filter(id => nodesById.get(id)?.kind === "file");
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

  const getPlacement = (isBulk: boolean) => {
    const rect = hostRef.current?.getBoundingClientRect();
    if (!rect) return { origin: { x: 32, y: 40 }, columns: 1 };
    const start = screenToFlowPosition({
      x: isBulk ? rect.left + 30 : rect.left + rect.width * 0.5 - CARD_WIDTH * zoom / 2,
      y: rect.top + Math.min(100, rect.height * 0.2),
    });
    const columns = Math.max(1, Math.floor((rect.width - 40) / ((CARD_WIDTH + CARD_GAP) * zoom)));
    return { origin: start, columns };
  };

  const saveCard = (node: CanvasNode | null, title: string, markdown: string) => {
    if (node) {
      onChange(current => ({
        ...current,
        nodes: current.nodes.map(item =>
          item.id !== node.id ? item : item.kind === "note" ? { ...item, title, markdown } : { ...item, title }),
      }));
    } else {
      const id = createCanvasNodeId();
      const { origin, columns } = getPlacement(false);
      onChange(current => ({
        ...current,
        nodes: [...current.nodes, { kind: "note", id, title, markdown, ...placeCard(current.nodes, origin, columns) }],
      }));
    }
    closeModal();
  };

  const addFiles = (paths: string[]) => {
    const ids = paths.map(createCanvasNodeId);
    const { origin, columns } = getPlacement(true);
    onChange(current => {
      const alreadyAdded = new Set(current.nodes.flatMap(node => node.kind === "file" ? [node.path] : []));
      const nodes = [...current.nodes];
      paths.forEach((path, index) => {
        if (alreadyAdded.has(path)) return;
        nodes.push({ kind: "file", id: ids[index], title: canvasFileTitle(path), path, ...placeCard(nodes, origin, columns, index) });
        alreadyAdded.add(path);
      });
      return nodes.length === current.nodes.length ? current : { ...current, nodes };
    });
  };

  const startNote = () => setModal({ type: "edit", node: null });
  const startPicker = async () => {
    if (fileImport.current) return;
    const request = new AbortController();
    fileImport.current = request;
    setImporting(true);
    setImportError("");
    try {
      const paths = await onImportFiles();
      if (!request.signal.aborted && paths.length) addFiles(paths);
    } catch (error) {
      if (!request.signal.aborted) setImportError(error instanceof Error ? error.message : String(error));
    } finally {
      fileImport.current = null;
      if (!request.signal.aborted) setImporting(false);
    }
  };

  return (
    <>
      <header className="canvas-topbar">
        <CanvasStatus boardName={boardName} copy={copy} saving={saving} error={!!error} />
        <div className="canvas-topbar-actions">
          <button type="button" className="canvas-button canvas-button-subtle" onClick={startNote}>
            <IconPlus className="canvas-glyph" aria-hidden="true" /> {copy.newNote}
          </button>
          {canImportFiles && (
            <button type="button" className="canvas-button canvas-button-subtle" onClick={startPicker} disabled={importing}>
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
          <span title={importError}>{copy.fileError}. {importError}</span>
          <ActionButton label={copy.close} onClick={() => setImportError("")}><IconClose className="canvas-glyph" aria-hidden="true" /></ActionButton>
        </div>
      )}
      <div ref={hostRef} className="canvas-viewport" data-testid="canvas-viewport"
        onKeyDown={event => {
          if (!selectionCount || (event.key !== "Delete" && event.key !== "Backspace")) return;
          if (!(event.target instanceof Element) || event.target.closest("input, textarea, button, [contenteditable='true']")) return;
          event.preventDefault();
          removeSelected();
        }}>
        <CardActions.Provider value={cardActions}>
          <ReactFlow<FlowNode>
            nodes={nodes} edges={edges} nodeTypes={nodeTypes}
            colorMode={theme === "light" ? "light" : "dark"}
            defaultViewport={board.viewport}
            onNodesChange={changeNodes} onEdgesChange={changeEdges}
            onMoveEnd={moveEnd} isValidConnection={isValidConnection}
            onConnect={({ source, target }) => connect([source], target)}
            ariaLabelConfig={language === "zh" ? GRAPH_LABELS_ZH : undefined}
            panOnDrag={handMode ? true : SECONDARY_PAN_BUTTONS}
            selectionOnDrag={!handMode} nodesDraggable={!handMode} elementsSelectable={!handMode}
            nodesConnectable={!handMode} panOnScroll zoomOnDoubleClick={false} deleteKeyCode={null}
            minZoom={0.25} maxZoom={2} proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} gap={22} size={1.25} color="var(--canvas-grid)" />
          </ReactFlow>
        </CardActions.Provider>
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
              {selectedFiles.length > 0 && notes.length > 0 && (
                <button type="button" className="canvas-button" onClick={() => setModal({ type: "connect", sourceIds: selectedFiles })}>
                  {copy.connect}
                </button>
              )}
              <ActionButton label={selectedNodeIds.length ? copy.remove : copy.removeLink} onClick={removeSelected}><IconTrash className="canvas-glyph" aria-hidden="true" /></ActionButton>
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
      {modal?.type === "edit" && (
        <EditCardDialog node={modal.node} copy={copy} onClose={closeModal} onSave={(title, markdown) => saveCard(modal.node, title, markdown)} />
      )}
      {modal?.type === "links" && (
        <LinkedFilesDialog
          copy={copy} onClose={closeModal} onPreview={onPreviewFile}
          links={board.edges.flatMap(edge => {
            const source = nodesById.get(edge.source);
            return edge.target === modal.noteId && source?.kind === "file" ? [{ id: edge.id, file: source }] : [];
          })}
          onUnlink={id => onChange(current => ({ ...current, edges: current.edges.filter(edge => edge.id !== id) }))}
        />
      )}
      {modal?.type === "connect" && (
        <ConnectDialog
          notes={notes.filter(note => modal.sourceIds.some(id => !connectedPairs.has(`${id}/${note.id}`)))}
          copy={copy} onClose={closeModal}
          onConnect={noteId => { connect(modal.sourceIds, noteId); closeModal(); }}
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
