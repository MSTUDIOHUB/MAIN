import { DEFAULT_PIXEL_OPTIONS } from "./canvasPixelArt";
import {
  createCanvasNodeId, type CanvasAssetMeta, type CanvasBoard, type CanvasNode, type CanvasPoint, type CanvasReplySource,
} from "./canvasBoard";
import { buildTable, tableToMarkdown } from "./canvasTable";
import { widgetSource, widgetSummary, type VisualWidget } from "./visualize";
import { readVisualizeChart } from "./visualizeChart";
import { isLocalNode, type LocalGraph } from "./canvasCompute";
import { parseModelRecipe } from "./canvasModelRecipe";
import { compileModel } from "./canvasModel";
import { appendExperiment, experimentSnapshot, readComputation, readImpact, readStructure } from "./canvasExperiments";
import {
  formatValidationVisualFrameMarkdown,
  formatValidationVisualMarkdown,
  getValidationVisualSourceDescriptor,
  type ValidationVisualEvidence,
} from "./validationVisual";

interface AnswerBase {
  /** Assigned by the Markdown projection, never by the provider. */
  id: string;
  title: string;
  summary?: string;
}
export interface CanvasOption {
  title: string;
  detail: string;
  metrics?: Record<string, string | number>;
}
export interface CanvasComparison extends AnswerBase {
  view: "compare";
  options: CanvasOption[];
}
export interface CanvasDiagram extends AnswerBase {
  view: "diagram";
  nodes: Array<{ id: string; title: string; detail?: string }>;
  edges: Array<{ from: string; to: string; label?: string }>;
}
export interface CanvasAnswerTable extends AnswerBase {
  view: "table";
  columns: string[];
  rows: string[][];
}
export interface CanvasMermaid extends AnswerBase {
  view: "mermaid";
  code: string;
}
export interface CanvasExperiment extends AnswerBase {
  view: "compute" | "impact" | "structure";
  graph: LocalGraph;
}
export interface CanvasValidationVisualFrame {
  readonly id: string;
  readonly evidence: ValidationVisualEvidence;
  readonly previewDataUrl?: string;
  readonly thumbnailDataUrl?: string;
  readonly modelObservation?: string;
  readonly assetMeta?: CanvasAssetMeta;
}
export interface CanvasValidationVisual extends AnswerBase {
  view: "validation_visual";
  frames: CanvasValidationVisualFrame[];
  initialFrameId?: string;
  initialMode?: "single" | "compare";
  language?: "zh" | "en";
}
export type CanvasAnswer =
  | VisualWidget
  // Constructed by the host from a completed receipt, never parsed from Markdown.
  | (AnswerBase & { view: "attachment"; artifact: import("./chatArtifact").ChatArtifact; assetMeta?: CanvasAssetMeta })
  | CanvasComparison
  | CanvasDiagram
  | CanvasAnswerTable
  | CanvasMermaid
  | CanvasExperiment
  | (AnswerBase & { view: "model3d"; model: CanvasBoard })
  | CanvasValidationVisual;
export interface CanvasAnswerTarget {
  source: CanvasReplySource;
  answer: CanvasAnswer;
}

function fields(value: unknown, keys?: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && (!keys || Object.keys(value).every(k => keys.includes(k)));
}
function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && !!value.trim() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value);
}
function cell(value: unknown): value is string | number {
  return typeof value === "number" ? Number.isFinite(value)
    : typeof value === "string" && value.length <= 1024 && !value.includes("\0");
}

/** Only data and named local operations are accepted, never code, tool calls or host identities. */
export function readCanvasAnswer(value: unknown, id: string, language: "zh" | "en" = "zh"): CanvasAnswer | null {
  if (!fields(value) || !text(value.title, 120) || (value.version !== undefined && value.version !== 1)
      || (value.summary !== undefined && !text(value.summary, 480))) return null;
  const keys = ["version", "view", "title", "summary"];
  const base = { id, title: value.title.trim(), ...(value.summary ? { summary: value.summary.trim() } : {}) };
  if (value.view === "model3d") {
    try {
      return { ...base, view: "model3d", model: parseModelRecipe(value, language) };
    } catch {
      return null; // Leave malformed recipes visible as ordinary Markdown.
    }
  }
  if (value.view === "chart") {
    const { version: _version, summary: _summary, ...data } = value;
    const spec = readVisualizeChart(data);
    return spec && { ...base, view: "chart", spec };
  }
  if (value.view === "compute" || value.view === "impact" || value.view === "structure") {
    const graph = value.view === "compute" ? readComputation(value)
      : value.view === "structure" ? readStructure(value, language) : readImpact(value, language);
    return graph ? { ...base, view: value.view, graph } : null;
  }
  if (value.view === "compare" && fields(value, [...keys, "options"])) {
    const { options } = value;
    if (!Array.isArray(options) || options.length < 2 || options.length > 6) return null;
    for (const option of options) {
      if (!fields(option, ["title", "detail", "metrics"]) || !text(option.title, 120) || !text(option.detail, 2400)) return null;
      const { metrics } = option;
      if (metrics !== undefined && (!fields(metrics) || Object.keys(metrics).length > 12 ||
          !Object.entries(metrics).every(([k, v]) => text(k, 64) && cell(v)))) return null;
    }
    return { ...base, view: "compare", options };
  }
  if (value.view === "diagram" && fields(value, [...keys, "nodes", "edges"])) {
    const { nodes, edges } = value;
    if (!Array.isArray(nodes) || nodes.length < 2 || nodes.length > 32 ||
        !Array.isArray(edges) || !edges.length || edges.length > 64) return null;
    const ids = new Set<string>();
    for (const node of nodes) {
      if (!fields(node, ["id", "title", "detail"]) || !text(node.id, 64) || ids.has(node.id)
        || !text(node.title, 120) || (node.detail !== undefined && !text(node.detail, 1200))) return null;
      ids.add(node.id);
    }
    for (const edge of edges) {
      if (!fields(edge, ["from", "to", "label"]) || !text(edge.from, 64) || !text(edge.to, 64)
        || !ids.has(edge.from) || !ids.has(edge.to) || (edge.label !== undefined && !text(edge.label, 100))) return null;
    }
    return { ...base, view: "diagram", nodes, edges };
  }
  if (value.view === "table" && fields(value, [...keys, "columns", "rows"])) {
    const { columns, rows } = value;
    if (!Array.isArray(columns) || columns.length < 1 || columns.length > 32 || !columns.every(c => text(c, 256))
        || !Array.isArray(rows) || rows.length < 1 || rows.length > 500 ||
        !rows.every(r => Array.isArray(r) && r.length === columns.length && r.every(cell))) return null;
    return { ...base, view: "table", columns, rows: rows.map(row => row.map(String)) };
  }
  return null;
}

/** Text snapshot for a composer draft. A selection never substitutes the entire comparison. */
export function canvasAnswerMarkdown(answer: CanvasAnswer, selected?: number, language: "zh" | "en" = "zh"): string {
  if (answer.view === "visual" || answer.view === "chart") return widgetSummary(answer, language);
  if ("graph" in answer) return [answer.title, experimentSnapshot(answer.graph, language)].join("\n\n");
  const parts = [answer.title];
  if (answer.summary && selected === undefined) parts.push(answer.summary);
  switch (answer.view) {
    case "attachment":
      if (answer.artifact.mimeType !== "image/png") {
        parts.push(new TextDecoder().decode(Uint8Array.from(atob(answer.artifact.dataUrl.split(",")[1]), c => c.charCodeAt(0))));
      }
      break;
    case "model3d": {
      const program = compileModel(answer.model, answer.model.nodes[answer.model.nodes.length - 1].id, language);
      parts.push(program.error ?? program.code);
      break;
    }
    case "compare":
      answer.options.forEach((option, index) => {
        if (selected === undefined || selected === index) {
          parts.push(`${String.fromCharCode(65 + index)} · ${option.title}\n${optionBody(option)}`);
        }
      });
      break;
    case "diagram": {
      const names = new Map(answer.nodes.map(n => [n.id, n.title]));
      const focus = selected !== undefined ? answer.nodes[selected]?.id : undefined;
      for (const node of answer.nodes) {
        if (!focus || focus === node.id) parts.push([node.title, node.detail].filter(Boolean).join("\n"));
      }
      parts.push(answer.edges.filter(e => !focus || [e.from, e.to].includes(focus))
        .map(e => `${names.get(e.from)} → ${names.get(e.to)}${e.label ? ` (${e.label})` : ""}`).join("\n"));
      break;
    }
    case "table":
      parts.push(tableToMarkdown(buildTable(answer.columns, selected === undefined ? answer.rows : [answer.rows[selected]])));
      break;
    case "mermaid":
      parts.push("```mermaid\n" + answer.code + "\n```");
      break;
    case "validation_visual":
      return formatValidationVisualMarkdown(answer.title, answer.frames, selected, language);
  }
  return parts.filter(Boolean).join("\n\n");
}

function optionBody(option: CanvasOption) {
  const metrics = Object.entries(option.metrics ?? {}).map(([name, value]) => `- ${name} · ${value}`);
  return [option.detail, metrics.join("\n")].filter(Boolean).join("\n\n");
}

export const previewNodeSize = { width: 236, height: 136 };
const pinnedNodeSize = { width: 280, height: 172 };

/** Stable ranks ignoring feedback arcs only during layout. Feedback remains visible. */
export function diagramPositions(diagram: CanvasDiagram, stepX = 338, stepY = 234) {
  const ranks = new Map<string, number>();
  // Use provider order to choose an entry for a closed cycle.
  if (diagram.nodes.every(node => diagram.edges.some(edge => edge.to === node.id))) ranks.set(diagram.nodes[0].id, 0);
  const visiting = new Set<string>();
  const visit = (id: string): number => {
    const existing = ranks.get(id);
    if (existing !== undefined) return existing;
    visiting.add(id);
    let rank = 0;
    for (const edge of diagram.edges) {
      if (edge.to === id && !visiting.has(edge.from)) rank = Math.max(rank, visit(edge.from) + 1);
    }
    visiting.delete(id);
    ranks.set(id, rank);
    return rank;
  };
  const columns: string[][] = [];
  for (const { id } of diagram.nodes) (columns[visit(id)] ??= []).push(id);
  const height = Math.max(...columns.map(column => column.length));
  // Fold long sequences into alternating rows so short state loops stay legible at fit-to-view.
  const span = columns.length >= 4 && columns.length > 2 * height
    ? Math.ceil(Math.sqrt(columns.length * height)) : columns.length;
  return diagram.nodes.map(({ id }) => {
    const rank = ranks.get(id)!;
    const column = columns[rank];
    const row = Math.floor(rank / span);
    const x = row % 2 ? span - 1 - rank % span : rank % span;
    const y = row * height + column.indexOf(id) + (height - column.length) / 2;
    return { x: x * stepX, y: y * stepY };
  });
}

export function pinnedAnswerIds(board: CanvasBoard, source: CanvasReplySource, blockId: string): string[] {
  return board.nodes.filter(node => (node.kind === "note" || node.kind === "table" || node.kind === "asset" || node.kind === "model3d" || isLocalNode(node)) &&
    node.source?.sessionKey === source.sessionKey && node.source.turnId === source.turnId &&
    node.source.messageId === source.messageId && node.source.blockId === blockId).map(node => node.id);
}

/** Pin once into fresh space. No reading files, running tools, or restoring deleted parts of an edited group. */
export function pinCanvasAnswer(
  board: CanvasBoard, origin: CanvasReplySource, answer: CanvasAnswer, layout?: readonly CanvasPoint[],
): CanvasBoard {
  if (pinnedAnswerIds(board, origin, answer.id).length) return board;
  const source = { ...origin, blockId: answer.id };
  const x = (48 - board.viewport.x) / board.viewport.zoom;
  const y = board.nodes.reduce((bottom, node) => Math.max(bottom, node.y + (node.height ?? 320) + 84),
    (64 - board.viewport.y) / board.viewport.zoom);
  if ("graph" in answer) return appendExperiment(board, answer.graph, { x, y }, source);
  if (answer.view === "model3d") return appendExperiment(board, answer.model, { x, y }, source);
  const added: CanvasNode[] = [];
  let visualEdges = board.visualEdges;
  if (answer.view === "attachment") {
    const meta = answer.assetMeta;
    if (!meta) throw new Error("Import the attachment before saving this draft.");
    added.push({ kind: "asset", id: createCanvasNodeId(), source, title: answer.title, x, y,
      ...(answer.artifact.assetId && { artwork: {
        masterId: answer.artifact.masterId ?? meta.assetId, width: answer.artifact.width!, height: answer.artifact.height!,
        options: answer.artifact.outputOptions ?? { ...DEFAULT_PIXEL_OPTIONS, pixel: !!answer.artifact.pixelArt },
      } }),
      width: 380, height: 320, assetId: meta.assetId, fileName: meta.fileName, mime: meta.mime,
      assetKind: meta.assetKind, sizeBytes: meta.sizeBytes, previewText: meta.previewText ?? null });
  } else if (answer.view === "visual" || answer.view === "chart") {
    added.push({ kind: "note", id: createCanvasNodeId(), source, title: answer.title, x, y, width: 570, height: 530,
      markdown: widgetSource(answer), visualizeState: answer.state ?? {} });
  } else if (answer.view === "table") {
    added.push({ kind: "table", source, title: answer.title, id: createCanvasNodeId(), x, y, width: 540, height: 324,
      ...buildTable(answer.columns, answer.rows) });
  } else if (answer.view === "compare") {
    answer.options.forEach((option, index) => {
      added.push({ kind: "note", source, id: createCanvasNodeId(), title: `${String.fromCharCode(65 + index)} · ${option.title}`,
        markdown: optionBody(option), width: 324, height: 258, x: x + (index % 3) * 364, y: y + Math.floor(index / 3) * 302 });
    });
  } else if (answer.view === "diagram") {
    // Only client-side drag positions are admitted. Rebase into free space and scale for editable cards.
    let positions = diagramPositions(answer, 396, 236);
    if (layout?.length === answer.nodes.length && layout.every(p => Number.isFinite(p.x) && Number.isFinite(p.y))) {
      const left = Math.min(...layout.map(p => p.x)), top = Math.min(...layout.map(p => p.y));
      positions = layout.map(p => ({
        x: (p.x - left) * pinnedNodeSize.width / previewNodeSize.width,
        y: (p.y - top) * pinnedNodeSize.height / previewNodeSize.height,
      }));
    }
    const ids = new Map(answer.nodes.map(node => [node.id, createCanvasNodeId()]));
    answer.nodes.forEach((node, index) => {
      added.push({ kind: "note", source, id: ids.get(node.id)!, title: node.title, markdown: node.detail ?? "",
        x: x + positions[index].x, y: y + positions[index].y, ...pinnedNodeSize });
    });
    visualEdges = [...(visualEdges ?? []), ...answer.edges.map(edge => ({
      id: createCanvasNodeId(), source: ids.get(edge.from)!, target: ids.get(edge.to)!, label: edge.label,
    }))];
  } else if (answer.view === "validation_visual") {
    const card = { width: 380, height: 280 };
    // Leave room for the edge label and arrowheads, and the fixed-size note
    // prompt between rows even when the board is fitted below 100% zoom.
    const noteOffsetX = card.width + 160;
    const rowStepY = card.height + 216;
    const lang = answer.language ?? "zh";
    answer.frames.forEach((frame, index) => {
      const rowY = y + index * rowStepY;
      const noteId = createCanvasNodeId();
      const noteMarkdown = formatValidationVisualFrameMarkdown(frame, lang);
      const sourceBadge = getValidationVisualSourceDescriptor(frame.evidence.source).badgeLabel[lang];
      if (frame.assetMeta) {
        const assetId = createCanvasNodeId();
        added.push({
          kind: "asset",
          source,
          id: assetId,
          x,
          y: rowY,
          ...card,
          title: frame.evidence.title,
          assetId: frame.assetMeta.assetId,
          fileName: frame.assetMeta.fileName,
          mime: frame.assetMeta.mime,
          assetKind: frame.assetMeta.assetKind,
          sizeBytes: frame.assetMeta.sizeBytes,
          previewText: frame.assetMeta.previewText ?? null,
        });
        added.push({
          kind: "note",
          source,
          id: noteId,
          x: x + noteOffsetX,
          y: rowY,
          ...card,
          title: frame.evidence.title,
          markdown: noteMarkdown,
        });
        visualEdges = [...(visualEdges ?? []), {
          id: createCanvasNodeId(),
          source: assetId,
          target: noteId,
          label: sourceBadge,
        }];
      } else {
        added.push({
          kind: "note",
          source,
          id: noteId,
          x,
          y: rowY,
          width: 480,
          height: card.height,
          title: frame.evidence.title,
          markdown: noteMarkdown,
        });
      }
    });
  } else {
    added.push({ kind: "note", id: createCanvasNodeId(), source, title: answer.title, x, y, width: 510, height: 340,
      markdown: "```mermaid\n" + answer.code + "\n```" });
  }
  return { ...board, nodes: [...board.nodes, ...added], ...(visualEdges ? { visualEdges } : {}) };
}
