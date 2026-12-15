import {
  addCanvasEdge, createCanvasBoard, createCanvasNodeId, type CanvasBoard, type CanvasPoint, type CanvasReplySource,
} from "./canvasBoard";
import {
  comparisons, evaluateCanvas, frameSnapshot, inputPorts, localNames, operations,
  snapValue, validRange, type ImpactNode, type LocalGraph, type LocalNode, type ParameterNode,
} from "./canvasCompute";
import { isImpactPath, type importChain } from "./canvasImpact";

type Language = "zh" | "en";
const baseFields = ["version", "view", "title", "summary"];

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k));
}
function label(value: unknown, length = 96): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= length && !/[\u0000-\u001f\u007f]/.test(value);
}
function number(value: unknown, min = -1e9, max = 1e9): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}
function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(value);
}

const sizes = {
  parameter: { width: 272, height: 174 },
  constant: { width: 254, height: 132 },
  calculate: { width: 272, height: 202 },
  check: { width: 266, height: 218 },
  display: { width: 248, height: 160 },
  impact: { width: 500, height: 490 },
};

export function defaultLocalNode(kind: Exclude<LocalNode["kind"], "impact">, language: Language): LocalNode {
  const base = { id: createCanvasNodeId(), title: localNames[language][kind], x: 0, y: 0, ...sizes[kind] };
  switch (kind) {
    case "parameter": return { ...base, kind, value: 50, min: 0, max: 100, step: 1 };
    case "constant": return { ...base, kind, value: 1 };
    case "calculate": return { ...base, kind, op: "multiply" };
    case "check": return { ...base, kind, op: "gte", threshold: 50 };
    case "display": return { ...base, kind };
  }
}

function parameter(base: { id: string; title: string; unit?: string }, raw: Record<string, unknown>, value: unknown): ParameterNode | null {
  const { min, max, step } = raw;
  if (!number(min) || !number(max) || !number(step) || !number(value, min, max)) return null;
  const node: ParameterNode = { ...base, ...sizes.parameter, x: 0, y: 0, kind: "parameter", min, max, step, value };
  if (!validRange(node) || Math.abs(snapValue(node, value) - value) > 1e-8) return null;
  return node;
}

function readLocalNode(raw: unknown): LocalNode | null {
  if (!fields(raw, ["id", "title", "kind", "unit", "min", "max", "step", "value", "op", "threshold", "left", "right", "input"])
    || !identifier(raw.id) || !label(raw.title) || (raw.unit !== undefined && !label(raw.unit, 24))) return null;
  const base = { id: raw.id, title: raw.title.trim(), x: 0, y: 0, ...(raw.unit ? { unit: raw.unit.trim() } : {}) };
  const hasOnly = (...keys: string[]) => fields(raw, ["id", "title", "kind", ...keys]);
  switch (raw.kind) {
    case "parameter": return hasOnly("unit", "min", "max", "step", "value") ? parameter(base, raw, raw.value) : null;
    case "constant": return hasOnly("unit", "value") && number(raw.value)
      ? { ...base, ...sizes.constant, kind: raw.kind, value: raw.value } : null;
    case "calculate": {
      const op = operations.find(x => x === raw.op);
      return hasOnly("unit", "left", "right", "op") && op ? { ...base, ...sizes.calculate, kind: raw.kind, op } : null;
    }
    case "check": {
      const op = comparisons.find(x => x === raw.op);
      return hasOnly("input", "unit", "op", "threshold") && op && number(raw.threshold)
        ? { ...base, ...sizes.check, kind: raw.kind, op, threshold: raw.threshold } : null;
    }
    case "display": return hasOnly("input") ? { ...base, ...sizes.display, kind: raw.kind } : null;
    default: return null;
  }
}

export function readComputation(raw: Record<string, unknown>): LocalGraph | null {
  if (!fields(raw, [...baseFields, "nodes"]) || !Array.isArray(raw.nodes) || raw.nodes.length < 2 || raw.nodes.length > 24) return null;
  const nodes: LocalNode[] = [];
  const ids = new Set<string>();
  for (const spec of raw.nodes) {
    const node = readLocalNode(spec);
    if (!node || ids.has(node.id)) return null;
    ids.add(node.id);
    nodes.push(node);
  }
  let graph: CanvasBoard = { ...createCanvasBoard(), schemaVersion: 3, nodes };
  for (const [i, node] of nodes.entries()) {
    for (const port of inputPorts(node)) {
      const source = raw.nodes[i][port === "value" ? "input" : port];
      if (!identifier(source)) return null;
      const next = addCanvasEdge(graph, source, node.id, port);
      if (next === graph) return null;
      graph = next;
    }
  }
  // Some replies also spell out a check's threshold as a disconnected input.
  // A preview must only offer controls that actually drive a result.
  const wired = new Set(graph.edges.map(edge => edge.source));
  const active = nodes.filter(node => inputPorts(node).length || wired.has(node.id));
  if (!active.some(node => node.kind === "parameter")) return null;
  graph = { ...graph, nodes: active };
  // Rank once in topological order. Provider coordinates and host identities are never used.
  const ranks = new Map<string, number>();
  const layers = new Map<number, LocalNode[]>();
  for (const { node, inputs } of evaluateCanvas(graph).values()) {
    const rank = 1 + Math.max(-1, ...Object.values(inputs).map(input => ranks.get(input.node.id)!));
    ranks.set(node.id, rank);
    const layer = layers.get(rank) ?? [];
    layer.push(node);
    layers.set(rank, layer);
  }
  const height = Math.max(...Array.from(layers.values(), group => group.length));
  for (const [rank, layer] of layers) layer.forEach((node, i) => {
    node.x = rank * 330;
    node.y = ((height - layer.length) / 2 + i) * 258 + (218 - node.height!) / 2;
  });
  return { ...graph, nodes: active };
}

export function appendExperiment(board: CanvasBoard, graph: LocalGraph, origin: CanvasPoint, source?: CanvasReplySource): CanvasBoard {
  const ids = new Map(graph.nodes.map(node => [node.id, createCanvasNodeId()]));
  const nodes = graph.nodes.map(node => ({ ...node, id: ids.get(node.id)!, x: origin.x + node.x, y: origin.y + node.y,
    ...(source ? { source } : {}) }));
  const edges = graph.edges.map(edge => ({ ...edge, id: createCanvasNodeId(), source: ids.get(edge.source)!, target: ids.get(edge.target)! }));
  return { ...board, schemaVersion: 3, nodes: board.nodes.concat(nodes), edges: board.edges.concat(edges) };
}

export function experimentSnapshot(graph: LocalGraph, language: Language) {
  const results = evaluateCanvas(graph);
  return [language === "zh" ? "画布 · 本地计算" : "Canvas · Local calculation",
    ...Array.from(results.values(), frame => frameSnapshot(frame, language))].join("\n");
}

export function importLabel(step: ReturnType<typeof importChain>[number], language: Language) {
  const kind = step.typeOnly ? (language === "zh" ? "纯类型" : "Type") : (language === "zh" ? "引用" : "Import");
  return step.line ? `${kind} · L${step.line}` : kind;
}

/** Locate an intact illustration even after its cards have moved or the board was restored. */
export function expandedRouteIds(board: CanvasBoard, route: ReturnType<typeof importChain>) {
  if (route.length < 2 || !board.visualEdges?.length) return;
  const files = new Map(board.nodes.filter(n => n.kind === "file").map(n => [n.id, n]));
  // Generated routes are linear or a single loop. Data wires are deliberately irrelevant.
  const next = new Map(board.visualEdges.map(e => [e.source, e]));
  const loop = route[0].path === route[route.length - 1].path;
  for (const first of files.values()) {
    if (first.path !== route[0].path) continue;
    const ids: string[] = [];
    let id: string | undefined = first.id;
    for (const [i, step] of route.entries()) {
      if (!id) break;
      if (loop && i === route.length - 1) {
        if (id === first.id) return ids;
        break;
      }
      const node = files.get(id);
      if (node?.path !== step.path || (node.referenceLine ?? 0) !== step.line) break;
      ids.push(id);
      if (ids.length === route.length) return ids;
      const edge = next.get(id);
      if (!edge || (edge.label !== importLabel(step, "zh") && edge.label !== importLabel(step, "en"))) break;
      id = edge.target;
    }
  }
}

/** Editable review estimates consume the count, never the project graph or file text. */
export function reviewTemplate(language: Language, minutes = 8, budget = 120, assemblies = false): LocalGraph {
  const zh = language === "zh";
  return readComputation({
    view: "compute", title: zh ? "代码评审耗时" : "Code review time",
    nodes: [
      { id: "count", kind: "parameter", title: zh ? "待评审文件数" : "Files to review", min: 1, max: 100, step: 1, value: 12 },
      { id: "minutes", kind: "parameter", title: assemblies ? (zh ? "每个程序集" : "Per assembly") : (zh ? "每个文件" : "Per file"),
        min: 1, max: Math.max(30, minutes), step: 1, value: minutes, unit: "min" },
      { id: "cost", kind: "calculate", title: zh ? "预计评审耗时" : "Estimated review time", left: "count", right: "minutes",
        op: "multiply", unit: "min" },
      { id: "budget", kind: "check", title: zh ? "时间预算" : "Time budget", input: "cost", op: "lte", threshold: budget, unit: "min" },
    ],
  })!;
}

export function readImpact(raw: Record<string, unknown>, language: Language): LocalGraph | null {
  if (!fields(raw, [...baseFields, "path", "direction", "depth", "includeTypes", "review"])) return null;
  const { path, direction = "dependents", depth = 1, includeTypes = true, review } = raw;
  if (!isImpactPath(path) || (direction !== "dependents" && direction !== "dependencies")
    || (depth !== 0 && depth !== 1 && depth !== 2 && depth !== 3) || typeof includeTypes !== "boolean") return null;
  const impact: ImpactNode = {
    id: "count", kind: "impact", x: 0, y: 0, title: localNames[language].impact,
    path, direction, depth, includeTypes, ...sizes.impact,
  };
  if (review === undefined) return { ...createCanvasBoard(), schemaVersion: 3, nodes: [impact] };
  if (!fields(review, ["minutesPerFile", "budgetMinutes"]) || !number(review.minutesPerFile, 1, 1440)
    || !Number.isInteger(review.minutesPerFile) || !number(review.budgetMinutes, 1, 1e9)) return null;
  const graph = reviewTemplate(language, review.minutesPerFile, review.budgetMinutes, /\.(cs|asmref|asmdef)$/.test(path));
  // Leave room for the dependency browser and its output. Keep the last step near the budget.
  graph.nodes[0] = impact;
  Object.assign(graph.nodes[1], { x: 228, y: 528 });
  Object.assign(graph.nodes[2], { x: 592, y: 306 });
  Object.assign(graph.nodes[3], { x: 950, y: 298 });
  return graph;
}
