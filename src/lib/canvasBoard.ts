import type { AttachedFile } from "./attachments";

export interface CanvasDraftRequest {
  id: string;
  workspace: string;
  sessionId: number | null;
  prompt: string;
  files: AttachedFile[];
  images: Array<{ path: string; dataUrl: string }>;
  unavailable: string[];
}

export interface CanvasViewport {
  x: number;
  y: number;
  zoom: number;
}

interface CanvasNodeBase {
  id: string;
  x: number;
  y: number;
  title: string;
}

export interface CanvasReplySource {
  sessionKey: string;
  turnId?: string;
  messageId: string;
}

export interface CanvasNoteNode extends CanvasNodeBase {
  kind: "note";
  markdown: string;
  source?: CanvasReplySource;
}

export interface CanvasFileNode extends CanvasNodeBase {
  kind: "file";
  path: string;
}

export type CanvasNode = CanvasNoteNode | CanvasFileNode;

export interface CanvasEdge {
  id: string;
  source: string;
  target: string;
}

export interface CanvasBoard {
  schemaVersion: 1;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  viewport: CanvasViewport;
}

export function createCanvasBoard(): CanvasBoard {
  return { schemaVersion: 1, nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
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

export function addCanvasConnections(board: CanvasBoard, sourceIds: readonly string[], targetId: string): CanvasBoard {
  if (!board.nodes.some(node => node.id === targetId && node.kind === "note")) return board;
  const linked = new Set(board.edges.filter(edge => edge.target === targetId).map(edge => edge.source));
  const sources = new Set(sourceIds);
  const added = board.nodes
    .filter(node => node.kind === "file" && sources.has(node.id) && !linked.has(node.id))
    .map(node => ({ id: createCanvasNodeId(), source: node.id, target: targetId }));
  return added.length ? { ...board, edges: [...board.edges, ...added] } : board;
}

export function removeCanvasNodes(board: CanvasBoard, nodeIds: readonly string[]): CanvasBoard {
  const removed = new Set(nodeIds);
  const nodes = board.nodes.filter(node => !removed.has(node.id));
  if (nodes.length === board.nodes.length) return board;
  return { ...board, nodes, edges: board.edges.filter(edge => !removed.has(edge.source) && !removed.has(edge.target)) };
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
      node.source.messageId === source.messageId && node.source.turnId === source.turnId)) return board;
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
