import type { AttachedFile } from "./attachments";
import type { CanvasDraftImage } from "./canvasDraftImages";
import { availableInput, isLocalNode, type InputPort, type LocalNode } from "./canvasCompute";
import { isHouseView, modelInput, type ModelNode, type ModelPort } from "./canvasModelNodes";

export interface CanvasDraftRequest {
  id: string;
  workspace: string;
  sessionId: number | null;
  prompt: string;
  files: AttachedFile[];
  images: CanvasDraftImage[];
  unavailable: string[];
  /** Append an answer snapshot without replacing existing Canvas references. */
  append?: boolean;
}

export interface CanvasViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface CanvasNodeBase {
  id: string;
  x: number;
  y: number;
  title: string;
  width?: number;
  height?: number;
}

export interface CanvasReplySource {
  sessionKey: string;
  turnId?: string;
  messageId: string;
  /** Absent for a note containing the entire reply. */
  blockId?: string;
}

export interface CanvasNoteBinding {
  /** Workspace-relative path of the synced Markdown file. */
  path: string;
  lastSyncedAt?: number;
}

export interface CanvasNoteNode extends CanvasNodeBase {
  kind: "note";
  markdown: string;
  /** Present on a Visualize draft, including when no controls have been changed yet. */
  visualizeState?: Record<string, string>;
  source?: CanvasReplySource;
  prompt?: string;
  modelRef?: string;
  binding?: CanvasNoteBinding;
  lastInputHash?: string;
  lastRunAt?: number;
  lastError?: string;
}

export interface CanvasFileRange {
  startLine: number;
  endLine: number;
  symbol?: string;
}

export interface CanvasFileNode extends CanvasNodeBase {
  kind: "file";
  path: string;
  /** Navigate to the import in this snapshot. This never narrows the file binding. */
  referenceLine?: number;
  /** Optional 1-based inclusive line range slice for upstream context injection. */
  range?: CanvasFileRange;
}

export interface CanvasTableColumn {
  id: string;
  name: string;
  type?: "text" | "number" | "boolean";
}

export interface CanvasTableRow {
  id: string;
  cells: Record<string, string>;
}

export interface CanvasTableBinding {
  /** Workspace-relative path of the synced file. */
  path: string;
  format: "json" | "csv";
  lastSyncedAt?: number;
}

export type CanvasTableEditMode = "replace" | "append-rows" | "fill-empty" | "add-column";

export interface CanvasTableNode extends CanvasNodeBase {
  kind: "table";
  source?: CanvasReplySource;
  columns: CanvasTableColumn[];
  rows: CanvasTableRow[];
  prompt?: string;
  modelRef?: string;
  binding?: CanvasTableBinding;
  editMode?: CanvasTableEditMode;
  lastInputHash?: string;
  lastRunAt?: number;
  lastError?: string;
}

export type CanvasAssetKind = "image" | "text" | "tabular" | "document";

export interface CanvasAssetMeta {
  assetId: string;
  fileName: string;
  mime: string;
  assetKind: CanvasAssetKind;
  sizeBytes: number;
  previewText?: string | null;
}

export interface CanvasAssetNode extends CanvasNodeBase {
  artwork?: import("./canvasArtwork").Artwork;
  kind: "asset";
  source?: CanvasReplySource;
  assetId: string;
  fileName: string;
  mime: string;
  assetKind: CanvasAssetKind;
  sizeBytes: number;
  previewText?: string | null;
}

export interface CanvasWebNode extends CanvasNodeBase {
  kind: "web";
  url: string;
  fetchedTitle?: string;
  markdown: string;
  fetchedAt?: number;
  status: "idle" | "loading" | "ready" | "error";
  error?: string;
}

export interface CanvasToolNode extends CanvasNodeBase {
  kind: "tool";
  serverName: string;
  toolName?: string;
  arguments?: string;
  prompt?: string;
  modelRef?: string;
  outputDir?: string;
  lastOutput?: string;
  lastInputHash?: string;
  lastRunAt?: number;
  lastError?: string;
}

export type CanvasNode =
  | LocalNode
  | ModelNode
  | CanvasNoteNode
  | CanvasFileNode
  | CanvasTableNode
  | CanvasAssetNode
  | CanvasWebNode
  | CanvasToolNode;

export interface CanvasEdge {
  id: string;
  source: string;
  target: string;
  /** Stable socket identity for local calculations, independent of node position. */
  targetHandle?: InputPort | ModelPort;
}

export interface CanvasBoard {
  schemaVersion: 1 | 2 | 3 | 4 | 5;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  /** Illustrations may contain cycles. Never used for data flow or execution. */
  visualEdges?: Array<CanvasEdge & { label?: string }>;
  viewport: CanvasViewport;
}

export function createCanvasBoard(): CanvasBoard {
  return { schemaVersion: 2, nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
}

function normalizeToolNode(node: CanvasToolNode): CanvasToolNode {
  const title = typeof node.title === "string" ? node.title : "External Tool";
  const serverName = typeof node.serverName === "string" ? node.serverName : "";
  const optStr = (value: unknown): string | undefined =>
    typeof value === "string" ? value : undefined;
  const toolName = optStr(node.toolName);
  const args = optStr(node.arguments);
  const prompt = optStr(node.prompt);
  const modelRef = optStr(node.modelRef);
  const outputDir = optStr(node.outputDir);
  const lastOutput = optStr(node.lastOutput);
  const lastInputHash = optStr(node.lastInputHash);
  const lastError = optStr(node.lastError);
  if (
    title === node.title &&
    serverName === node.serverName &&
    toolName === node.toolName &&
    args === node.arguments &&
    prompt === node.prompt &&
    modelRef === node.modelRef &&
    outputDir === node.outputDir &&
    lastOutput === node.lastOutput &&
    lastInputHash === node.lastInputHash &&
    lastError === node.lastError
  ) {
    return node;
  }
  return {
    ...node,
    title,
    serverName,
    toolName,
    arguments: args,
    prompt,
    modelRef,
    outputDir,
    lastOutput,
    lastInputHash,
    lastError,
  };
}

/** Existing boards stay on v2 until an interactive node is added. */
export function normalizeCanvasBoard(board: CanvasBoard): CanvasBoard {
  const viewport = board.viewport;
  const viewportOk = !!viewport && Number.isFinite(viewport.x) && Number.isFinite(viewport.y) &&
    Number.isFinite(viewport.zoom) && viewport.zoom > 0;
  const rawNodes = Array.isArray(board.nodes) ? board.nodes : [];
  let nodesChanged = !Array.isArray(board.nodes);
  const nodes = rawNodes.map(node => {
    if (node.kind === "tool") {
      const normalized = normalizeToolNode(node);
      if (normalized !== node) nodesChanged = true;
      return normalized;
    }
    return node;
  });
  const schemaVersion = board.schemaVersion === 5 || nodes.some(n => n.kind === "model3d") ? 5
    : board.schemaVersion === 4 || nodes.some(n => n.kind === "structure") ? 4
    : board.schemaVersion === 3 || nodes.some(isLocalNode) ? 3 : 2;
  if (board.schemaVersion === schemaVersion && !nodesChanged && Array.isArray(board.edges) && viewportOk) return board;
  const ids = new Set(nodes.map(node => node.id));
  const edges = (Array.isArray(board.edges) ? board.edges : [])
    .filter(edge => ids.has(edge.source) && ids.has(edge.target));
  return {
    ...board,
    schemaVersion,
    nodes,
    edges,
    viewport: viewportOk ? viewport : { x: 0, y: 0, zoom: 1 },
  };
}

export function createCanvasNodeId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `canvas-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function getCanvasNoteFiles(board: CanvasBoard, noteId: string): CanvasFileNode[] {
  const sources = new Set(board.edges.filter(edge => edge.target === noteId).map(edge => edge.source));
  const paths = new Set<string>();
  return board.nodes.filter((node): node is CanvasFileNode => {
    if (node.kind !== "file" || !sources.has(node.id) || paths.has(node.path)) return false;
    paths.add(node.path);
    return true;
  });
}

/** True when adding source -> target would close a loop (a self-loop counts). */
export function wouldCreateCanvasCycle(board: CanvasBoard, sourceId: string, targetId: string): boolean {
  if (sourceId === targetId) return true;
  const outgoing = new Map<string, string[]>();
  for (const edge of board.edges) {
    const list = outgoing.get(edge.source);
    if (list) list.push(edge.target); else outgoing.set(edge.source, [edge.target]);
  }
  const seen = new Set<string>([targetId]);
  const stack = [targetId];
  while (stack.length) {
    const current = stack.pop() as string;
    for (const next of outgoing.get(current) ?? []) {
      if (next === sourceId) return true;
      if (!seen.has(next)) { seen.add(next); stack.push(next); }
    }
  }
  return false;
}

export function isMarkdownBindingPath(path: string): boolean {
  const trimmed = path.trim();
  if (!trimmed || /^(\/|[a-zA-Z]:[\\/]|\\\\)/.test(trimmed)) return false;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  const parts = trimmed.replace(/\\/g, "/").split("/");
  if (parts.some(segment => !segment || segment === ".." || segment === ".")) return false;
  return /\.(?:md|markdown)$/i.test(trimmed);
}

const MAX_VISUAL_EDGE_LABEL = 100;

function normalizeVisualLabel(label?: string): string | undefined {
  const trimmed = label?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_VISUAL_EDGE_LABEL ? trimmed.slice(0, MAX_VISUAL_EDGE_LABEL) : trimmed;
}

function resolveConnection(board: CanvasBoard, sourceId: string, targetId: string, port?: string | null) {
  const source = board.nodes.find(node => node.id === sourceId);
  const target = board.nodes.find(node => node.id === targetId);
  if (!source || !target || wouldCreateCanvasCycle(board, sourceId, targetId)) return null;
  if (target.kind === "model3d") {
    const targetHandle = modelInput(board, source, target, port);
    return targetHandle ? { source: sourceId, target: targetId, targetHandle } : null;
  }
  if (isLocalNode(target)) {
    const targetHandle = availableInput(board, source, target, port);
    return targetHandle ? { source: sourceId, target: targetId, targetHandle } : null;
  }
  if (port) return null;
  const validConsumer =
    target.kind === "note" ||
    target.kind === "table" ||
    target.kind === "tool" ||
    (target.kind === "file" && source.kind === "tool");
  if (!validConsumer) return null;
  if (board.edges.some(edge => edge.source === sourceId && edge.target === targetId)) return null;
  return { source: sourceId, target: targetId };
}

/** Adds an illustrative visual edge (may loop, never affects data flow or execution). */
export function addCanvasVisualEdge(
  board: CanvasBoard,
  sourceId: string,
  targetId: string,
  label?: string,
): CanvasBoard {
  const source = board.nodes.find(node => node.id === sourceId);
  const target = board.nodes.find(node => node.id === targetId);
  if (!source || !target) return board;
  const normalized = normalizeVisualLabel(label);
  const existing = board.visualEdges ?? [];
  if (existing.some(edge =>
    edge.source === sourceId &&
    edge.target === targetId &&
    (edge.label?.trim() || undefined) === normalized
  )) {
    return board;
  }
  const edge: CanvasEdge & { label?: string } = {
    id: createCanvasNodeId(),
    source: sourceId,
    target: targetId,
    ...(normalized ? { label: normalized } : {}),
  };
  return { ...board, visualEdges: [...existing, edge] };
}

export function updateCanvasVisualEdgeLabel(
  board: CanvasBoard,
  edgeId: string,
  label: string,
): CanvasBoard {
  const existing = board.visualEdges;
  if (!existing?.some(edge => edge.id === edgeId)) return board;
  const normalized = normalizeVisualLabel(label);
  return {
    ...board,
    visualEdges: existing.map(edge => {
      if (edge.id !== edgeId) return edge;
      const { label: _old, ...rest } = edge;
      return normalized ? { ...rest, label: normalized } : rest;
    }),
  };
}

export function canConnectCanvasNodes(board: CanvasBoard, sourceId: string, targetId: string, port?: string | null): boolean {
  return !!resolveConnection(board, sourceId, targetId, port);
}

export function addCanvasEdge(board: CanvasBoard, sourceId: string, targetId: string, port?: string | null): CanvasBoard {
  const edge = resolveConnection(board, sourceId, targetId, port);
  if (!edge) return board;
  const handle = edge.targetHandle;
  if (isHouseView(handle)) {
    const node = board.nodes.find(n => n.id === targetId);
    if (node?.kind === "model3d" && node.alignment?.[handle]) {
      // Corners on a disconnected photo do not belong to its replacement.
      const alignment = { ...node.alignment };
      delete alignment[handle];
      board = updateCanvasNode(board, targetId, { alignment });
    }
  }
  return { ...board, edges: [...board.edges, { id: createCanvasNodeId(), ...edge }] };
}

/** Connects every valid source to the target; invalid or duplicate links are skipped. */
export function addCanvasConnections(board: CanvasBoard, sourceIds: readonly string[], targetId: string): CanvasBoard {
  let next = board;
  for (const sourceId of new Set(sourceIds)) next = addCanvasEdge(next, sourceId, targetId);
  return next;
}

export function getCanvasIncomingNodes(board: CanvasBoard, targetId: string): CanvasNode[] {
  const sources = new Set(board.edges.filter(edge => edge.target === targetId).map(edge => edge.source));
  return board.nodes.filter(node => sources.has(node.id));
}

export interface CanvasPoint { x: number; y: number }

export function createDefaultTableNode(position: CanvasPoint, title = "Table"): CanvasTableNode {
  const columns: CanvasTableColumn[] = ["Name", "Value", "Notes"]
    .map(name => ({ id: createCanvasNodeId(), name, type: "text" as const }));
  const rows: CanvasTableRow[] = [0, 1, 2].map(() => ({
    id: createCanvasNodeId(),
    cells: Object.fromEntries(columns.map(column => [column.id, ""])),
  }));
  return { id: createCanvasNodeId(), kind: "table", x: position.x, y: position.y, title, columns, rows };
}

export function createWebNode(position: CanvasPoint, url: string): CanvasWebNode {
  let title = url;
  try { title = new URL(url).hostname || url; } catch { /* keep raw url */ }
  return { id: createCanvasNodeId(), kind: "web", x: position.x, y: position.y, title, url, markdown: "", status: "idle" };
}

export function createDefaultToolNode(position: CanvasPoint, title = "External Tool"): CanvasToolNode {
  return {
    id: createCanvasNodeId(),
    kind: "tool",
    x: position.x,
    y: position.y,
    width: 340,
    title,
    serverName: "",
  };
}

export function createAssetNode(position: CanvasPoint, meta: CanvasAssetMeta): CanvasAssetNode {
  return {
    id: createCanvasNodeId(),
    kind: "asset",
    x: position.x,
    y: position.y,
    title: meta.fileName,
    assetId: meta.assetId,
    fileName: meta.fileName,
    mime: meta.mime,
    assetKind: meta.assetKind,
    sizeBytes: meta.sizeBytes,
    previewText: meta.previewText ?? null,
  };
}

/** Clones a node (fresh ids, offset position, no incoming/outgoing edges). */
export function duplicateCanvasNode(board: CanvasBoard, nodeId: string): { board: CanvasBoard; duplicatedId: string | null } {
  const node = board.nodes.find(candidate => candidate.id === nodeId);
  if (!node) return { board, duplicatedId: null };
  const id = createCanvasNodeId();
  const base = { ...node, id, x: node.x + 32, y: node.y + 32 };
  let copy: CanvasNode = base;
  if (base.kind === "note" || base.kind === "model3d" || isLocalNode(base)) {
    const { source: _source, ...rest } = base;
    copy = rest;
  } else if (base.kind === "table") {
    const columnIds = new Map(base.columns.map(column => [column.id, createCanvasNodeId()]));
    const { binding: _binding, source: _source, ...rest } = base;
    copy = {
      ...rest,
      columns: base.columns.map(column => ({ ...column, id: columnIds.get(column.id) as string })),
      rows: base.rows.map(row => ({
        id: createCanvasNodeId(),
        cells: Object.fromEntries(Object.entries(row.cells).map(([key, value]) => [columnIds.get(key) ?? key, value])),
      })),
    };
  } else if (base.kind === "tool") {
    const { lastOutput: _lastOutput, lastRunAt: _lastRunAt, lastError: _lastError, ...rest } = base;
    copy = rest;
  }
  return { board: { ...board, nodes: [...board.nodes, copy] }, duplicatedId: id };
}

/** Shallow-patches one node (id and kind are immutable); returns the same board when nothing changes. */
export function updateCanvasNode(
  board: CanvasBoard,
  nodeId: string,
  patch:
    | Partial<CanvasNoteNode>
    | Partial<CanvasTableNode>
    | Partial<CanvasWebNode>
    | Partial<CanvasAssetNode>
    | Partial<CanvasFileNode>
    | Partial<LocalNode>
    | Partial<ModelNode>
    | Partial<CanvasToolNode>,
): CanvasBoard {
  const index = board.nodes.findIndex(node => node.id === nodeId);
  if (index < 0) return board;
  const { id: _id, kind: _kind, ...rest } = patch as Record<string, unknown>;
  const node = board.nodes[index];
  if (Object.entries(rest).every(([key, value]) => (node as unknown as Record<string, unknown>)[key] === value)) return board;
  const nodes = board.nodes.slice();
  const nextNode: Record<string, unknown> = { ...node, ...rest };
  for (const [key, value] of Object.entries(rest)) {
    if (value === undefined) delete nextNode[key];
  }
  nodes[index] = nextNode as unknown as CanvasNode;
  return { ...board, nodes };
}

export function removeCanvasNodes(board: CanvasBoard, nodeIds: readonly string[]): CanvasBoard {
  const removed = new Set(nodeIds);
  const nodes = board.nodes.filter(node => !removed.has(node.id));
  if (nodes.length === board.nodes.length) return board;
  const kept = (edge: CanvasEdge) => !removed.has(edge.source) && !removed.has(edge.target);
  return {
    ...board, nodes, edges: board.edges.filter(kept),
    ...(board.visualEdges ? { visualEdges: board.visualEdges.filter(kept) } : {}),
  };
}

export function canvasFileTitle(path: string): string {
  return path.split("/").pop() || path;
}

export function canvasRelativeFilePath(workspace: string, absolutePath: string): string | null {
  const windows = /^[a-z]:[\\/]|^\\\\/i.test(workspace);
  if (!windows && absolutePath.includes("\\")) return null;
  const root = workspace.replace(/\\/g, "/").replace(/\/+$/, "");
  const path = absolutePath.replace(/\\/g, "/");
  // Windows' file picker can use a different case for the root or omit its
  // extended-length prefix. Preserve the project-relative filename itself.
  const stripWindowsPrefix = (value: string) => value.replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\//, "");
  const base = stripWindowsPrefix(root);
  const candidate = stripWindowsPrefix(path);
  const prefix = `${base}/`;
  if (!workspace || !(windows
    ? candidate.toLowerCase().startsWith(prefix.toLowerCase())
    : candidate.startsWith(prefix))) return null;
  const relative = candidate.slice(prefix.length);
  return relative && relative.split("/").every(part => part && part !== "." && part !== "..") ? relative : null;
}

export function addCanvasReply(
  board: CanvasBoard,
  title: string,
  markdown: string,
  source: CanvasReplySource,
): CanvasBoard {
  if (board.nodes.some(node => node.kind === "note" && node.source?.sessionKey === source.sessionKey &&
      node.source.messageId === source.messageId && node.source.turnId === source.turnId &&
      node.source.blockId === source.blockId)) return board;
  const { x, y, zoom } = board.viewport;
  const start = { x: (52 - x) / zoom, y: (76 - y) / zoom };
  let position = start;
  while (board.nodes.some(node => Math.abs(node.x - position.x) < 274 && Math.abs(node.y - position.y) < 148)) {
    position = { x: start.x, y: position.y + 160 };
  }
  return {
    ...board,
    nodes: [...board.nodes, { id: createCanvasNodeId(), kind: "note", ...position, title, markdown, source }],
  };
}
