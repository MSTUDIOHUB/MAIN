import { createAttachedFileDescriptor, classifyAttachment, type AttachedFile } from "./attachments";
import { CANVAS_FILE_REFERENCE_ID_PREFIX } from "./canvasFileReference";
import type { CanvasBoard, CanvasNode } from "./canvasBoard";
import { evaluateCanvas, frameSnapshot, isLocalNode, type LocalFrame } from "./canvasCompute";
import { tableToJson, tableToMarkdown } from "./canvasTable";
import type { CanvasAssetContent } from "./canvasStorage";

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

async function resolveDeps(partial?: Partial<CanvasContextDeps>): Promise<CanvasContextDeps> {
  if (partial?.readFile && partial.readCanvasImage && partial.readCanvasAssetContent) return partial as CanvasContextDeps;
  const [ipc, storage] = await Promise.all([import("./ipc"), import("./canvasStorage")]);
  return {
    readFile: partial?.readFile ?? ipc.readFile,
    readCanvasImage: partial?.readCanvasImage ?? storage.readCanvasImage,
    readCanvasAssetContent: partial?.readCanvasAssetContent ?? storage.readCanvasAssetContent,
  };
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
    if (currentNode && isLocalNode(currentNode)) continue;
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

async function readNodeSource(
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
    case "note": {
      const markdown = node.markdown.trim();
      return markdown ? { text: markdown } : null;
    }
    case "table": {
      const parts = [`Table: ${node.title}`, "", "```json", tableToJson(node), "```", "", tableToMarkdown(node)];
      if (node.binding) parts.push("", `Bound workspace file: ${node.binding.path} (${node.binding.format})`);
      return { text: parts.join("\n") };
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
        return {
          text: `File: ${node.path}\n\n${content}`,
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
  const maxNodeChars = options.maxNodeChars ?? 12000;
  const maxTotalChars = options.maxTotalChars ?? 48000;
  const maxImages = options.maxImages ?? 4;
  const ordered = collectUpstreamNodesInOrder(board, targetNodeId);
  const unavailable: string[] = [];
  const empty: CanvasUpstreamContext = { sources: [], promptSection: "", images: [], workspaceFiles: [], unavailable };
  if (!ordered.length) return empty;
  const deps = await resolveDeps(options.deps);
  const frames = ordered.some(({ node }) => isLocalNode(node)) ? evaluateCanvas(board) : null;

  // Budgets go to the closest nodes first; output keeps sources-first order.
  const picked = new Map<string, { source: CanvasUpstreamSource; image?: CanvasUpstreamImage; file?: AttachedFile }>();
  let remaining = maxTotalChars;
  let imageCount = 0;
  for (const { node, distance } of [...ordered].reverse()) {
    const raw = await readNodeSource(node, workspace, deps, frames?.get(node.id));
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
