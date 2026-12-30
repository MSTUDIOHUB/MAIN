import { createAttachedFileDescriptor, classifyAttachment, type AttachedFile } from "./attachments";
import { CANVAS_FILE_REFERENCE_ID_PREFIX } from "./canvasFileReference";
import type { CanvasBoard, CanvasFileRange, CanvasNode } from "./canvasBoard";
import { evaluateCanvas, frameSnapshot, isLocalNode, type LocalFrame } from "./canvasCompute";
import { modelSnapshot } from "./canvasModel";
import { tableToJson, tableToMarkdown } from "./canvasTable";
import { readCanvasAssetContent, readCanvasImage, type CanvasAssetContent } from "./canvasStorage";
import { readFile } from "./ipc";

export const DEFAULT_MAX_NODE_CHARS = 12000;
export const DEFAULT_MAX_TOTAL_CHARS = 48000;

export interface CanvasUpstreamBudgetItem {
  nodeId: string;
  title: string;
  kind: CanvasNode["kind"];
  distance: number;
  estimatedChars: number;
  truncated: boolean;
  droppedByBudget: boolean;
  rangeLabel?: string;
  isFileUnsliced?: boolean;
}

export interface CanvasUpstreamBudgetSummary {
  items: CanvasUpstreamBudgetItem[];
  totalEstimatedChars: number;
  maxNodeChars: number;
  maxTotalChars: number;
  anyTruncated: boolean;
  overBudget: boolean;
}

export interface CanvasUpstreamSource {
  nodeId: string;
  title: string;
  kind: CanvasNode["kind"];
  /** Shortest hop count from this node to the target (1 = directly connected). */
  distance: number;
  /** Bilingual-friendly label, e.g. "直接引用 (direct)". */
  label: string;
  /** Text rendered into the prompt section (possibly truncated). */
  text: string;
  truncated: boolean;
  /** True when an image from this node is attached to the request. */
  hasImage: boolean;
}

export interface CanvasUpstreamImage {
  label: string;
  path: string;
  dataUrl: string;
}

export interface CanvasUpstreamContext {
  sources: CanvasUpstreamSource[];
  promptSection: string;
  images: CanvasUpstreamImage[];
  workspaceFiles: AttachedFile[];
  unavailable: string[];
}

/** Injectable I/O so Node tests (and non-Tauri hosts) need no desktop runtime. */
export interface CanvasContextDeps {
  readFile: (path: string, workspace?: string) => Promise<string>;
  readCanvasImage: (scope: string, path: string) => Promise<string>;
  readCanvasAssetContent: (assetId: string) => Promise<CanvasAssetContent>;
}

export interface CollectUpstreamContextOptions {
  workspace?: string;
  maxNodeChars?: number;
  maxTotalChars?: number;
  maxImages?: number;
  deps?: Partial<CanvasContextDeps>;
}

function compareNodes(a: CanvasNode, b: CanvasNode): number {
  return a.y - b.y || a.x - b.x || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Ancestors of the target, farthest first (sources first); ties broken by y, then x. */
export function collectUpstreamNodesInOrder(
  board: CanvasBoard,
  targetNodeId: string,
): Array<{ node: CanvasNode; distance: number }> {
  const byId = new Map(board.nodes.map(node => [node.id, node]));
  const incoming = new Map<string, string[]>();
  for (const edge of board.edges) {
    const list = incoming.get(edge.target);
    if (list) list.push(edge.source); else incoming.set(edge.target, [edge.source]);
  }
  const distance = new Map<string, number>([[targetNodeId, 0]]);
  const queue = [targetNodeId];
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head];
    // A typed output is a reference boundary. Never resend the raw calculation
    // graph (or independent alternatives) as extra model context.
    const currentNode = byId.get(current);
    if (currentNode && (isLocalNode(currentNode) || currentNode.kind === "model3d")) continue;
    for (const source of incoming.get(current) ?? []) {
      if (distance.has(source) || !byId.has(source)) continue;
      distance.set(source, (distance.get(current) as number) + 1);
      queue.push(source);
    }
  }
  const result: Array<{ node: CanvasNode; distance: number }> = [];
  for (const [id, hops] of distance) {
    const node = byId.get(id);
    if (node && id !== targetNodeId) result.push({ node, distance: hops });
  }
  return result.sort((a, b) => b.distance - a.distance || compareNodes(a.node, b.node));
}

function hopLabel(distance: number): string {
  return distance <= 1 ? "直接引用 (direct)" : `上游引用 (upstream, ${distance} hops)`;
}

function clip(text: string, limit: number): { text: string; truncated: boolean } {
  return text.length <= limit
    ? { text, truncated: false }
    : { text: `${text.slice(0, Math.max(0, limit))}\n…[truncated]`, truncated: true };
}

interface RawSource {
  text: string;
  image?: { path: string; dataUrl: string };
  workspaceFile?: AttachedFile;
}

/** Slices text by a 1-based inclusive line range, clamping to file bounds. */
export function sliceFileContentByRange(
  content: string,
  range?: CanvasFileRange,
): { text: string; totalLines: number; clampedStart: number; clampedEnd: number } {
  const lines = content.split(/\r?\n/);
  const totalLines = lines.length;
  if (!range || range.startLine < 1 || range.endLine < range.startLine) {
    return { text: content, totalLines, clampedStart: 1, clampedEnd: totalLines };
  }
  if (totalLines === 0) {
    return { text: "", totalLines: 0, clampedStart: 1, clampedEnd: 0 };
  }
  if (range.startLine > totalLines) {
    return { text: "", totalLines, clampedStart: totalLines, clampedEnd: totalLines };
  }
  const clampedStart = Math.max(1, range.startLine);
  const clampedEnd = Math.min(range.endLine, totalLines);
  return {
    text: lines.slice(clampedStart - 1, clampedEnd).join("\n"),
    totalLines,
    clampedStart,
    clampedEnd,
  };
}

function formatTableContext(node: Extract<CanvasNode, { kind: "table" }>): string {
  const md = tableToMarkdown(node);
  const useMarkdownOnly = node.rows.length > 10 || md.length > 2000;
  const parts = useMarkdownOnly
    ? [`Table: ${node.title}`, "", md]
    : [`Table: ${node.title}`, "", "```json", tableToJson(node), "```", "", md];
  if (node.binding) parts.push("", `Bound workspace file: ${node.binding.path} (${node.binding.format})`);
  return parts.join("\n");
}

async function readNodeSource(
  board: CanvasBoard,
  node: CanvasNode,
  workspace: string,
  deps: CanvasContextDeps,
  local?: LocalFrame,
): Promise<RawSource | { unavailable: string } | null> {
  if (isLocalNode(node)) {
    if (!local || local.error) return { unavailable: node.title + ": calculation unavailable" };
    return { text: frameSnapshot(local, "en") };
  }
  switch (node.kind) {
    case "model3d":
      return { text: modelSnapshot(board, node, "en") };
    case "note": {
      const markdown = node.markdown.trim();
      return markdown ? { text: markdown } : null;
    }
    case "table": {
      return { text: formatTableContext(node) };
    }
    case "web": {
      const markdown = node.markdown.trim();
      if (!markdown) return { unavailable: `${node.title}: web page not fetched` };
      return { text: [`Web page: ${node.fetchedTitle || node.title}`, `URL: ${node.url}`, "", markdown].join("\n") };
    }
    case "tool": {
      const output = node.lastOutput?.trim() ?? "";
      if (!output && !node.serverName && !node.toolName) return null;
      const header = [
        `External Tool: ${node.title}`,
        node.serverName ? `Server: ${node.serverName}` : "",
        node.toolName ? `Tool: ${node.toolName}` : "",
        node.outputDir ? `Output dir: ${node.outputDir}` : "",
      ].filter(Boolean);
      if (!output) return { text: header.join("\n") };
      return { text: [...header, "", output].join("\n") };
    }
    case "file": {
      if (!workspace) return { unavailable: `${node.path}: no workspace` };
      if (classifyAttachment(node.path) === "image") {
        try {
          const dataUrl = await deps.readCanvasImage(workspace, node.path);
          return { text: `Image file: ${node.path}`, image: { path: node.path, dataUrl } };
        } catch {
          return { unavailable: `${node.path}: image unreadable` };
        }
      }
      const descriptor = createAttachedFileDescriptor(node.path);
      try {
        const content = await deps.readFile(node.path, workspace);
        const text = node.range
          ? (() => {
              const sliced = sliceFileContentByRange(content, node.range);
              const sym = node.range.symbol?.trim() ? ` · ${node.range.symbol.trim()}` : "";
              return `File: ${node.path} (L${sliced.clampedStart}-L${sliced.clampedEnd}${sym}, total ${sliced.totalLines} lines)\n\n${sliced.text}`;
            })()
          : `File: ${node.path}\n\n${content}`;
        return {
          text,
          workspaceFile: descriptor
            ? { ...descriptor, id: CANVAS_FILE_REFERENCE_ID_PREFIX + node.path, readable: true, workspace }
            : undefined,
        };
      } catch {
        return { unavailable: `${node.path}: file unreadable` };
      }
    }
    case "asset": {
      try {
        const content = await deps.readCanvasAssetContent(node.assetId);
        if (content.dataUrl && content.assetKind === "image") {
          return {
            text: `Image asset: ${node.fileName}`,
            image: { path: `asset:${node.fileName}`, dataUrl: content.dataUrl },
          };
        }
        if (content.text) {
          return { text: `Asset: ${node.fileName}${content.truncated ? " (truncated by reader)" : ""}\n\n${content.text}` };
        }
        return { unavailable: `${node.fileName}: asset has no readable content` };
      } catch {
        return { unavailable: `${node.fileName}: asset unreadable` };
      }
    }
  }
}

export async function collectUpstreamContext(
  board: CanvasBoard,
  targetNodeId: string,
  options: CollectUpstreamContextOptions = {},
): Promise<CanvasUpstreamContext> {
  const workspace = options.workspace ?? "";
  const maxNodeChars = options.maxNodeChars ?? DEFAULT_MAX_NODE_CHARS;
  const maxTotalChars = options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;
  const maxImages = options.maxImages ?? 4;
  const ordered = collectUpstreamNodesInOrder(board, targetNodeId);
  const unavailable: string[] = [];
  const empty: CanvasUpstreamContext = { sources: [], promptSection: "", images: [], workspaceFiles: [], unavailable };
  if (!ordered.length) return empty;
  const deps: CanvasContextDeps = {
    readFile: options.deps?.readFile ?? readFile,
    readCanvasImage: options.deps?.readCanvasImage ?? readCanvasImage,
    readCanvasAssetContent: options.deps?.readCanvasAssetContent ?? readCanvasAssetContent,
  };
  const frames = ordered.some(({ node }) => isLocalNode(node)) ? evaluateCanvas(board) : null;

  // Budgets go to the closest nodes first; output keeps sources-first order.
  const picked = new Map<string, { source: CanvasUpstreamSource; image?: CanvasUpstreamImage; file?: AttachedFile }>();
  let remaining = maxTotalChars;
  let imageCount = 0;
  for (const { node, distance } of [...ordered].reverse()) {
    const raw = await readNodeSource(board, node, workspace, deps, frames?.get(node.id));
    if (!raw) continue;
    if ("unavailable" in raw) { unavailable.push(raw.unavailable); continue; }
    let image: CanvasUpstreamImage | undefined;
    if (raw.image) {
      if (imageCount < maxImages) {
        imageCount += 1;
        image = { label: node.title, path: raw.image.path, dataUrl: raw.image.dataUrl };
      } else {
        unavailable.push(`${node.title}: image limit (${maxImages}) reached`);
        continue;
      }
    }
    if (remaining <= 0) {
      if (image) imageCount -= 1;
      unavailable.push(`${node.title}: context budget exhausted`);
      continue;
    }
    const clipped = clip(raw.text, Math.min(maxNodeChars, remaining));
    remaining -= clipped.text.length;
    picked.set(node.id, {
      source: {
        nodeId: node.id,
        title: node.title,
        kind: node.kind,
        distance,
        label: hopLabel(distance),
        text: clipped.text,
        truncated: clipped.truncated,
        hasImage: Boolean(image),
      },
      image,
      file: raw.workspaceFile,
    });
  }

  const sources: CanvasUpstreamSource[] = [];
  const images: CanvasUpstreamImage[] = [];
  const workspaceFiles: AttachedFile[] = [];
  for (const { node } of ordered) {
    const entry = picked.get(node.id);
    if (!entry) continue;
    sources.push(entry.source);
    if (entry.image) images.push(entry.image);
    if (entry.file) workspaceFiles.push(entry.file);
  }
  const promptSection = sources.length
    ? [
        "## 上游引用资料 / Upstream context",
        ...sources.map((source, index) =>
          `### [${index + 1}] ${source.title} — ${source.kind} · ${source.label}${source.hasImage ? " · image attached" : ""}\n${source.text}`),
      ].join("\n\n")
    : "";
  return { sources, promptSection, images, workspaceFiles, unavailable };
}

/**
 * Downstream table/note/tool nodes reachable from `startNodeId`, topologically ordered
 * (every node runs after all of its reachable upstream nodes).
 */
export function planDownstreamExecution(board: CanvasBoard, startNodeId: string, includeSelf = false): string[] {
  const byId = new Map(board.nodes.map(node => [node.id, node]));
  if (!byId.has(startNodeId)) return [];
  const outgoing = new Map<string, string[]>();
  for (const edge of board.edges) {
    if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
    const list = outgoing.get(edge.source);
    if (list) list.push(edge.target); else outgoing.set(edge.source, [edge.target]);
  }
  const reachable = new Set<string>([startNodeId]);
  const stack = [startNodeId];
  while (stack.length) {
    for (const next of outgoing.get(stack.pop() as string) ?? []) {
      if (!reachable.has(next)) { reachable.add(next); stack.push(next); }
    }
  }
  const indegree = new Map<string, number>([...reachable].map(id => [id, 0]));
  for (const id of reachable) {
    for (const next of new Set(outgoing.get(id) ?? [])) indegree.set(next, (indegree.get(next) ?? 0) + 1);
  }
  const ready = [...reachable].filter(id => indegree.get(id) === 0);
  const order: string[] = [];
  while (ready.length) {
    ready.sort((a, b) => compareNodes(byId.get(a) as CanvasNode, byId.get(b) as CanvasNode));
    const id = ready.shift() as string;
    order.push(id);
    for (const next of new Set(outgoing.get(id) ?? [])) {
      const left = (indegree.get(next) as number) - 1;
      indegree.set(next, left);
      if (left === 0) ready.push(next);
    }
  }
  return order.filter(id => {
    const node = byId.get(id) as CanvasNode;
    if (id === startNodeId && !includeSelf) return false;
    return node.kind === "table" || node.kind === "note" || node.kind === "tool";
  });
}

function estimateNodeRawChars(
  board: CanvasBoard,
  node: CanvasNode,
  maxNodeChars: number,
  frames: Map<string, LocalFrame> | null,
): { chars: number; rangeLabel?: string; isFileUnsliced?: boolean } {
  if (isLocalNode(node)) {
    const frame = frames?.get(node.id);
    return { chars: frame && !frame.error ? frameSnapshot(frame, "en").length : 0 };
  }
  switch (node.kind) {
    case "model3d":
      return { chars: modelSnapshot(board, node, "en", frames ?? undefined).length };
    case "note":
      return { chars: node.markdown.trim().length };
    case "table":
      return { chars: formatTableContext(node).length };
    case "web": {
      const md = node.markdown.trim();
      if (!md) return { chars: 0 };
      return { chars: md.length + node.url.length + (node.fetchedTitle || node.title).length + 24 };
    }
    case "tool": {
      const output = node.lastOutput?.trim() ?? "";
      if (!output && !node.serverName && !node.toolName) return { chars: 0 };
      return { chars: output.length + node.title.length + (node.serverName?.length ?? 0) + (node.toolName?.length ?? 0) + 40 };
    }
    case "asset":
      if (node.assetKind === "image") return { chars: `Image asset: ${node.fileName}`.length };
      if (node.previewText?.trim()) return { chars: Math.min(Math.max(node.previewText.length, Math.min(node.sizeBytes, maxNodeChars)), maxNodeChars) };
      return { chars: Math.min(Math.max(0, node.sizeBytes), maxNodeChars) };
    case "file": {
      if (classifyAttachment(node.path) === "image") return { chars: `Image file: ${node.path}`.length };
      if (node.range && node.range.startLine >= 1 && node.range.endLine >= node.range.startLine) {
        const lineCount = node.range.endLine - node.range.startLine + 1;
        const sym = node.range.symbol?.trim() ? ` · ${node.range.symbol.trim()}` : "";
        return { chars: lineCount * 50 + 60, rangeLabel: `L${node.range.startLine}-L${node.range.endLine}${sym}` };
      }
      return { chars: 0, isFileUnsliced: true };
    }
  }
}

/** Synchronous upstream context budget estimate using closest-first allocation. */
export function estimateUpstreamBudgets(
  board: CanvasBoard,
  targetNodeId: string,
  options: { maxNodeChars?: number; maxTotalChars?: number; frames?: Map<string, LocalFrame> } = {},
): CanvasUpstreamBudgetSummary {
  const maxNodeChars = options.maxNodeChars ?? DEFAULT_MAX_NODE_CHARS;
  const maxTotalChars = options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;
  const ordered = collectUpstreamNodesInOrder(board, targetNodeId);
  if (!ordered.length) {
    return { items: [], totalEstimatedChars: 0, maxNodeChars, maxTotalChars, anyTruncated: false, overBudget: false };
  }
  const frames = options.frames ?? (ordered.some(({ node }) => isLocalNode(node)) ? evaluateCanvas(board) : null);
  const picked = new Map<string, CanvasUpstreamBudgetItem>();
  let remaining = maxTotalChars;
  let totalEstimatedChars = 0;
  let anyTruncated = false;
  let overBudget = false;
  for (const { node, distance } of [...ordered].reverse()) {
    const est = estimateNodeRawChars(board, node, maxNodeChars, frames);
    const rawChars = est.chars;
    let estimatedChars = 0;
    let truncated = false;
    let droppedByBudget = false;
    if (rawChars > 0) {
      if (remaining <= 0) {
        droppedByBudget = true;
        overBudget = true;
        anyTruncated = true;
      } else {
        const limit = Math.min(maxNodeChars, remaining);
        if (rawChars > limit) {
          estimatedChars = limit;
          truncated = true;
          anyTruncated = true;
          if (remaining < maxNodeChars && rawChars > remaining) overBudget = true;
        } else {
          estimatedChars = rawChars;
        }
        remaining -= estimatedChars;
        totalEstimatedChars += estimatedChars;
      }
    }
    picked.set(node.id, {
      nodeId: node.id,
      title: node.title,
      kind: node.kind,
      distance,
      estimatedChars,
      truncated,
      droppedByBudget,
      ...(est.rangeLabel ? { rangeLabel: est.rangeLabel } : {}),
      ...(est.isFileUnsliced ? { isFileUnsliced: true } : {}),
    });
  }
  const items = ordered.map(({ node }) => picked.get(node.id)!);
  return { items, totalEstimatedChars, maxNodeChars, maxTotalChars, anyTruncated, overBudget };
}

function hashString64(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code ^ ((i & 0xff) + 17);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

function serializeUpstreamFingerprint(
  board: CanvasBoard,
  node: CanvasNode,
  frames: Map<string, LocalFrame> | null,
): unknown {
  switch (node.kind) {
    case "model3d":
      return [node.kind, node.id, modelSnapshot(board, node, "en", frames ?? undefined)];
    case "note":
      return ["note", node.id, node.title, node.markdown];
    case "table":
      return ["table", node.id, node.title, node.columns, node.rows, node.binding?.lastSyncedAt ?? 0];
    case "web":
      return ["web", node.id, node.url, node.fetchedAt ?? 0, node.markdown];
    case "asset":
      return ["asset", node.id, node.assetId, node.sizeBytes, node.previewText ?? ""];
    case "file":
      return ["file", node.id, node.path, node.referenceLine ?? 0, node.range ?? null];
    case "tool":
      return ["tool", node.id, node.serverName, node.toolName ?? "", node.lastRunAt ?? 0, node.lastOutput ?? ""];
    case "structure":
      return [
        "structure",
        node.id,
        node.path,
        node.domain ?? "",
        node.focus ?? -1,
        node.method ?? "",
        node.folder ?? "",
        node.metric ?? "",
        node.snapshot?.revision ?? "",
        node.snapshot?.capturedAt ?? 0,
        node.report?.finishedAt ?? 0,
      ];
    case "impact":
      return [
        "impact",
        node.id,
        node.path,
        node.direction,
        node.depth,
        node.focusPath ?? "",
        node.snapshot?.capturedAt ?? 0,
      ];
    default: {
      const frame = frames?.get(node.id);
      return [node.kind, node.id, frame ? frameSnapshot(frame, "en") : JSON.stringify(node)];
    }
  }
}

/** Deterministic fingerprint of a node's upstream inputs. Empty when there are no upstream nodes. */
export function computeCanvasNodeInputHash(
  board: CanvasBoard,
  targetNodeId: string,
  frames?: Map<string, LocalFrame>,
): string {
  const ordered = collectUpstreamNodesInOrder(board, targetNodeId);
  if (!ordered.length) return "";
  const resolvedFrames = frames ?? (ordered.some(({ node }) => isLocalNode(node)) ? evaluateCanvas(board) : null);
  const payload = ordered.map(({ node, distance }) => [
    distance,
    serializeUpstreamFingerprint(board, node, resolvedFrames),
  ]);
  return hashString64(JSON.stringify(payload));
}

function isRunnableNode(node: CanvasNode): node is Extract<CanvasNode, { kind: "note" | "table" | "tool" }> {
  return node.kind === "note" || node.kind === "table" || node.kind === "tool";
}

/** True when a previously run runnable node's current upstream fingerprint differs from lastInputHash. */
export function isCanvasNodeStale(
  board: CanvasBoard,
  nodeId: string,
  frames?: Map<string, LocalFrame>,
): boolean {
  const node = board.nodes.find(candidate => candidate.id === nodeId);
  if (!node || !isRunnableNode(node)) return false;
  if (typeof node.lastRunAt !== "number") return false;
  if (typeof node.lastInputHash !== "string" || node.lastInputHash.length === 0) return false;
  return computeCanvasNodeInputHash(board, nodeId, frames) !== node.lastInputHash;
}

/** Computes directly stale runnable nodes and propagates staleness transitively downstream. */
export function getStaleCanvasNodeIds(
  board: CanvasBoard,
  frames?: Map<string, LocalFrame>,
): Set<string> {
  const resolvedFrames = frames ?? (board.nodes.some(isLocalNode) ? evaluateCanvas(board) : undefined);
  const stale = new Set<string>();
  const outgoing = new Map<string, string[]>();
  const byId = new Map(board.nodes.map(node => [node.id, node]));
  for (const edge of board.edges) {
    const list = outgoing.get(edge.source);
    if (list) list.push(edge.target); else outgoing.set(edge.source, [edge.target]);
  }
  const queue: string[] = [];
  for (const node of board.nodes) {
    if (isCanvasNodeStale(board, node.id, resolvedFrames)) {
      stale.add(node.id);
      queue.push(node.id);
    }
  }
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head];
    for (const nextId of outgoing.get(current) ?? []) {
      if (stale.has(nextId)) continue;
      const next = byId.get(nextId);
      if (next && isRunnableNode(next) && typeof next.lastRunAt === "number") {
        stale.add(nextId);
        queue.push(nextId);
      }
    }
  }
  return stale;
}
