import {
  addCanvasEdge, canConnectCanvasNodes, updateCanvasNode,
  type CanvasBoard, type CanvasEdge, type CanvasNode, type CanvasPoint,
} from "./canvasBoard";
import { createModelNode, isBooleanOp, modelInputs, setModelInput } from "./canvasModel";
import { isModelNode, modelOps, type ModelLanguage, type ModelNode, type ModelOp } from "./canvasModelNodes";

export function modelCardSize(node: ModelNode) {
  const spec = modelOps[node.op];
  const extra = (isBooleanOp(node.op) || spec.color || node.op === "bevel" ? 1 : 0) + (spec.image ? spec.views?.length ?? 1 : 0);
  return { width: node.width ?? 246, height: node.op === "preview" ? 428 : 56 + 37 * (spec.inputs.length + spec.fields.length + extra) };
}

export type PositionModel = (nodes: CanvasNode[], node: ModelNode) => CanvasPoint;

/** Insert between the selected output and its preview. Other consumers and
 * branches retain their inputs. A new branch gets its own preview. */
export function extendModel(board: CanvasBoard, sourceId: string, op: ModelOp, language: ModelLanguage,
  place: PositionModel, tool?: { id: string } | { primitive: ModelOp }, branch = false) {
  const selected = board.nodes.find(n => n.id === sourceId);
  if (selected?.kind !== "model3d") return;
  const upstream = selected.op === "preview" ? modelInputs(board, selected.id).shape : selected.id;
  const source = board.nodes.find(n => n.id === upstream);
  if (source?.kind !== "model3d") return;
  const existing = branch || op === "preview" ? undefined : selected.op === "preview" ? selected
    : board.nodes.filter(isModelNode).find(n => n.op === "preview" && modelInputs(board, n.id).shape === source.id);
  const node = createModelNode(op, language, { x: source.x + modelCardSize(source).width + 62, y: source.y });
  const others = board.nodes.filter(n => n !== existing);
  Object.assign(node, place(others, node));
  let next = addCanvasEdge({ ...board, nodes: [...board.nodes, node] }, source.id, node.id, "shape");
  const focus = [source.id, node.id];
  if (isBooleanOp(op) && tool) {
    if ("primitive" in tool) {
      const second = createModelNode(tool.primitive, language, { x: source.x, y: source.y + modelCardSize(source).height + 48 });
      if (op === "cut" && second.op === "cylinder") {
        second.params.radius = Math.max(.02, (source.params.radius ?? (source.params.sizeY ?? 40) / 2) * .35);
        second.params.height = Math.min(100_000, (source.params.height ?? 32) * 1.6);
      }
      Object.assign(second, place(next.nodes, second));
      next = addCanvasEdge({ ...next, nodes: [...next.nodes, second] }, second.id, node.id, "tool");
      focus.push(second.id);
    } else {
      next = addCanvasEdge(next, tool.id, node.id, "tool");
      focus.push(tool.id);
    }
  }
  let output = node;
  if (op !== "preview") {
    output = createModelNode("preview", language, { x: node.x + modelCardSize(node).width + 62, y: node.y });
    if (existing) {
      output = { ...output, ...existing, x: Math.max(existing.x, output.x), y: node.y };
      const point = place(next.nodes.filter(n => n.id !== output.id), output);
      next = updateCanvasNode(next, output.id, point);
    } else {
      Object.assign(output, place(next.nodes, output));
      next = { ...next, nodes: [...next.nodes, output] };
    }
    next = setModelInput(next, output.id, "shape", node.id);
    if (modelInputs(next, output.id).shape !== node.id) return;
    focus.push(output.id);
  }
  return { board: next, focus, output: output.id };
}

export function captureModelState(board: CanvasBoard) {
  const nodes = board.nodes.filter(isModelNode);
  const ids = new Set(nodes.map(n => n.id));
  const touches = (e: CanvasEdge) => ids.has(e.source) || ids.has(e.target);
  return { nodes, edges: board.edges.filter(touches), visual: (board.visualEdges ?? []).filter(touches) };
}
export type ModelState = ReturnType<typeof captureModelState>;

export function sameModelState(a: ModelState, b: ModelState) {
  return a.nodes.length === b.nodes.length && a.edges.length === b.edges.length && a.visual.length === b.visual.length
    && a.nodes.every((n, i) => b.nodes[i] === n) && a.edges.every((e, i) => b.edges[i] === e)
    && a.visual.every((e, i) => b.visual[i] === e);
}

/** History is local to the model. Never roll back the viewport, notes, AI
 * results, numeric sources or unrelated wiring on a mixed board. */
export function restoreModelState(board: CanvasBoard, state: ModelState): CanvasBoard {
  const current = captureModelState(board);
  const nextById = new Map(state.nodes.map(n => [n.id, n]));
  const nodes: CanvasNode[] = [];
  for (const node of board.nodes) {
    if (!isModelNode(node)) {
      nodes.push(node);
      continue;
    }
    const previous = nextById.get(node.id);
    if (previous) nodes.push(previous);
    nextById.delete(node.id);
  }
  nodes.push(...nextById.values());
  let next: CanvasBoard = { ...board, nodes, edges: board.edges.filter(e => !current.edges.includes(e)) };
  for (const e of state.edges) {
    if (canConnectCanvasNodes(next, e.source, e.target, e.targetHandle)) next.edges.push(e);
  }
  const ids = new Set(nodes.map(n => n.id));
  const visual = (board.visualEdges ?? []).filter(e => !current.visual.includes(e))
    .concat(state.visual.filter(e => ids.has(e.source) && ids.has(e.target)));
  if (board.visualEdges || visual.length) next = { ...next, visualEdges: visual };
  return next;
}
