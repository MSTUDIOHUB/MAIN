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
  width?: number;
  height?: number;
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
  prompt?: string;
  modelRef?: string;
  lastRunAt?: number;
  lastError?: string;
}

export interface CanvasFileNode extends CanvasNodeBase {
  kind: "file";
  path: string;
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

export interface CanvasTableNode extends CanvasNodeBase {
  kind: "table";
  columns: CanvasTableColumn[];
  rows: CanvasTableRow[];
  prompt?: string;
  modelRef?: string;
  binding?: CanvasTableBinding;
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
  kind: "asset";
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

export type CanvasWebGameFramework = "html5" | "phaser" | "threejs" | "custom";

export interface CanvasWebGameNode extends CanvasNodeBase {
  kind: "webgame";
  html: string;
  framework?: CanvasWebGameFramework;
  prompt?: string;
  modelRef?: string;
  exportPath?: string;
  lastRunAt?: number;
  lastError?: string;
}

export type CanvasNode =
  | CanvasNoteNode
  | CanvasFileNode
  | CanvasTableNode
  | CanvasAssetNode
  | CanvasWebNode
  | CanvasWebGameNode;

export interface CanvasEdge {
  id: string;
  source: string;
  target: string;
}

export interface CanvasBoard {
  schemaVersion: 1 | 2;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  viewport: CanvasViewport;
}

export function createCanvasBoard(): CanvasBoard {
  return { schemaVersion: 2, nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
}

const VALID_WEBGAME_FRAMEWORKS = new Set<CanvasWebGameFramework>(["html5", "phaser", "threejs", "custom"]);

function normalizeWebGameNode(node: CanvasWebGameNode): CanvasWebGameNode {
  const html = typeof node.html === "string" ? node.html : "";
  const framework: CanvasWebGameFramework =
    node.framework && VALID_WEBGAME_FRAMEWORKS.has(node.framework) ? node.framework : "html5";
  const title = typeof node.title === "string" ? node.title : "Web Game";
  if (html === node.html && framework === node.framework && title === node.title) return node;
  return { ...node, title, html, framework };
}

/** Upgrades a stored board to schema v2 without altering valid node data. */
export function normalizeCanvasBoard(board: CanvasBoard): CanvasBoard {
  const viewport = board.viewport;
  const viewportOk = !!viewport && Number.isFinite(viewport.x) && Number.isFinite(viewport.y) &&
    Number.isFinite(viewport.zoom) && viewport.zoom > 0;
  const rawNodes = Array.isArray(board.nodes) ? board.nodes : [];
  let nodesChanged = !Array.isArray(board.nodes);
  const nodes = rawNodes.map(node => {
    if (node.kind !== "webgame") return node;
    const normalized = normalizeWebGameNode(node);
    if (normalized !== node) nodesChanged = true;
    return normalized;
  });
  if (board.schemaVersion === 2 && !nodesChanged && Array.isArray(board.edges) && viewportOk) return board;
  const ids = new Set(nodes.map(node => node.id));
  const edges = (Array.isArray(board.edges) ? board.edges : [])
    .filter(edge => ids.has(edge.source) && ids.has(edge.target));
  return {
    ...board,
    schemaVersion: 2,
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

export function canConnectCanvasNodes(board: CanvasBoard, sourceId: string, targetId: string): boolean {
  if (sourceId === targetId) return false;
  const ids = new Set(board.nodes.map(node => node.id));
  if (!ids.has(sourceId) || !ids.has(targetId)) return false;
  if (board.edges.some(edge => edge.source === sourceId && edge.target === targetId)) return false;
  return !wouldCreateCanvasCycle(board, sourceId, targetId);
}

export function addCanvasEdge(board: CanvasBoard, sourceId: string, targetId: string): CanvasBoard {
  if (!canConnectCanvasNodes(board, sourceId, targetId)) return board;
  return { ...board, edges: [...board.edges, { id: createCanvasNodeId(), source: sourceId, target: targetId }] };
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

interface CanvasPoint { x: number; y: number }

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

const DEFAULT_WEB_GAME_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Web Game</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: #0f172a; color: #e2e8f0; font-family: system-ui, -apple-system, sans-serif; }
  canvas { display: block; width: 100%; height: 100%; }
</style>
</head>
<body>
<canvas id="game" tabindex="0"></canvas>
<script>
(() => {
  const canvas = document.getElementById("game");
  const ctx = canvas.getContext("2d");
  const keys = new Set();
  const state = {
    score: 0,
    collected: 0,
    tableName: "Starter Orbs",
    linkedCount: 0,
    rowSummary: [],
    player: { x: 180, y: 130, r: 11, speed: 175 },
    items: [],
  };

  function extractPrimaryTable(data) {
    if (data && Array.isArray(data.tableList) && data.tableList.length > 0) {
      const first = data.tableList[0];
      return { title: first.title || "Table", rows: Array.isArray(first.rows) ? first.rows : [] };
    }
    if (data && data.tables && typeof data.tables === "object") {
      const entries = Object.entries(data.tables);
      if (entries.length > 0) {
        return { title: entries[0][0], rows: Array.isArray(entries[0][1]) ? entries[0][1] : [] };
      }
    }
    return null;
  }

  function rowToItem(row, index, total, w, h) {
    const entries = Object.entries(row || {});
    let label = "";
    let points = 10;
    for (const [, val] of entries) {
      const text = String(val ?? "").trim();
      if (!text) continue;
      if (!label) label = text;
      const num = Number(text);
      if (Number.isFinite(num) && num > 0 && num <= 1000) points = Math.round(num);
    }
    const angle = (index / Math.max(1, total)) * Math.PI * 2;
    const rx = Math.max(40, w * 0.34);
    const ry = Math.max(36, h * 0.28);
    return {
      label: (label || "Item " + (index + 1)).slice(0, 14),
      points,
      x: w * 0.5 + Math.cos(angle) * rx,
      y: h * 0.52 + Math.sin(angle) * ry,
      r: 8,
      hue: (index * 57 + 165) % 360,
    };
  }

  function syncFromCanvasData(data) {
    const w = canvas.clientWidth || 360;
    const h = canvas.clientHeight || 240;
    const primary = extractPrimaryTable(data);
    if (primary && primary.rows.length > 0) {
      state.tableName = primary.title;
      state.linkedCount = primary.rows.length;
      const slice = primary.rows.slice(0, 18);
      state.items = slice.map((row, i) => rowToItem(row, i, slice.length, w, h));
      state.rowSummary = slice.slice(0, 3).map((row, i) => {
        const vals = Object.values(row).map(v => String(v ?? "").trim()).filter(Boolean);
        return vals.slice(0, 2).join(": ") || ("Row " + (i + 1));
      });
    } else {
      state.tableName = primary ? (primary.title + " (empty)") : "Starter Orbs";
      state.linkedCount = 0;
      state.rowSummary = ["WASD / Arrows to move"];
      state.items = [0, 1, 2, 3, 4].map(i => rowToItem({ Name: "Orb " + (i + 1), Value: String((i + 1) * 10) }, i, 5, w, h));
    }
  }

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(120, canvas.clientWidth || window.innerWidth || 360);
    const h = Math.max(120, canvas.clientHeight || window.innerHeight || 240);
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    state.player.x = Math.min(Math.max(state.player.x, 16), w - 16);
    state.player.y = Math.min(Math.max(state.player.y, 40), h - 16);
  }

  window.addEventListener("keydown", e => {
    const k = e.key.toLowerCase();
    if (["w", "a", "s", "d", "arrowup", "arrowdown", "arrowleft", "arrowright"].includes(k)) {
      keys.add(k);
    } else if (k === "r") {
      state.score = 0;
      state.collected = 0;
      syncFromCanvasData(window.__CANVAS_DATA__);
    }
  });
  window.addEventListener("keyup", e => keys.delete(e.key.toLowerCase()));
  window.addEventListener("resize", resize);
  canvas.addEventListener("pointerdown", () => canvas.focus());

  if (typeof window.onCanvasDataUpdate === "function") {
    window.onCanvasDataUpdate(syncFromCanvasData);
  }

  resize();
  syncFromCanvasData(window.__CANVAS_DATA__);

  let last = performance.now();
  function frame(now) {
    const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
    last = now;
    const w = canvas.clientWidth || 360;
    const h = canvas.clientHeight || 240;

    let dx = 0, dy = 0;
    if (keys.has("a") || keys.has("arrowleft")) dx -= 1;
    if (keys.has("d") || keys.has("arrowright")) dx += 1;
    if (keys.has("w") || keys.has("arrowup")) dy -= 1;
    if (keys.has("s") || keys.has("arrowdown")) dy += 1;
    if (dx !== 0 && dy !== 0) { const inv = Math.SQRT1_2; dx *= inv; dy *= inv; }

    state.player.x = Math.min(w - 14, Math.max(14, state.player.x + dx * state.player.speed * dt));
    state.player.y = Math.min(h - 24, Math.max(38, state.player.y + dy * state.player.speed * dt));

    for (let i = state.items.length - 1; i >= 0; i--) {
      const item = state.items[i];
      const dist = Math.hypot(state.player.x - item.x, state.player.y - item.y);
      if (dist <= state.player.r + item.r) {
        state.score += item.points;
        state.collected += 1;
        item.x = 24 + Math.random() * Math.max(40, w - 48);
        item.y = 44 + Math.random() * Math.max(40, h - 76);
      }
    }

    ctx.fillStyle = "#0f172a";
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = "rgba(148, 163, 184, 0.12)";
    ctx.lineWidth = 1;
    for (let gx = 24; gx < w; gx += 24) {
      ctx.beginPath(); ctx.moveTo(gx, 30); ctx.lineTo(gx, h); ctx.stroke();
    }
    for (let gy = 30; gy < h; gy += 24) {
      ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(w, gy); ctx.stroke();
    }

    for (const item of state.items) {
      ctx.fillStyle = "hsl(" + item.hue + " 85% 62%)";
      ctx.beginPath(); ctx.arc(item.x, item.y, item.r, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = "#cbd5e1";
      ctx.font = "10px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(item.label, item.x, item.y - item.r - 4);
    }

    ctx.fillStyle = "#38bdf8";
    ctx.beginPath(); ctx.arc(state.player.x, state.player.y, state.player.r, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "#e0f2fe";
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.fillStyle = "rgba(15, 23, 42, 0.85)";
    ctx.fillRect(0, 0, w, 28);
    ctx.fillStyle = "#f8fafc";
    ctx.font = "600 12px system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText("Score: " + state.score + " (" + state.collected + ")", 10, 18);
    ctx.textAlign = "right";
    ctx.fillStyle = "#94a3b8";
    const badge = state.linkedCount > 0 ? (state.tableName + " · " + state.linkedCount + " rows") : state.tableName;
    ctx.fillText(badge, w - 10, 18);

    ctx.fillStyle = "rgba(15, 23, 42, 0.78)";
    ctx.fillRect(0, h - 20, w, 20);
    ctx.fillStyle = "#cbd5e1";
    ctx.font = "10px system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(state.rowSummary.join("  |  "), 8, h - 6);

    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
</script>
</body>
</html>`;

export function createDefaultWebGameNode(position: CanvasPoint, title = "Web Game"): CanvasWebGameNode {
  return {
    id: createCanvasNodeId(),
    kind: "webgame",
    x: position.x,
    y: position.y,
    width: 360,
    height: 240,
    title,
    html: DEFAULT_WEB_GAME_HTML,
    framework: "html5",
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
  if (base.kind === "note") {
    const { source: _source, ...rest } = base;
    copy = rest;
  } else if (base.kind === "table") {
    const columnIds = new Map(base.columns.map(column => [column.id, createCanvasNodeId()]));
    const { binding: _binding, ...rest } = base;
    copy = {
      ...rest,
      columns: base.columns.map(column => ({ ...column, id: columnIds.get(column.id) as string })),
      rows: base.rows.map(row => ({
        id: createCanvasNodeId(),
        cells: Object.fromEntries(Object.entries(row.cells).map(([key, value]) => [columnIds.get(key) ?? key, value])),
      })),
    };
  } else if (base.kind === "webgame") {
    const { exportPath: _exportPath, lastRunAt: _lastRunAt, lastError: _lastError, ...rest } = base;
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
    | Partial<CanvasWebGameNode>,
): CanvasBoard {
  const index = board.nodes.findIndex(node => node.id === nodeId);
  if (index < 0) return board;
  const { id: _id, kind: _kind, ...rest } = patch as Record<string, unknown>;
  const node = board.nodes[index];
  if (Object.entries(rest).every(([key, value]) => (node as unknown as Record<string, unknown>)[key] === value)) return board;
  const nodes = board.nodes.slice();
  nodes[index] = { ...node, ...rest } as CanvasNode;
  return { ...board, nodes };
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
