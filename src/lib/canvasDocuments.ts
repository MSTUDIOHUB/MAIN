import {
  createCanvasBoard, createCanvasNodeId, type CanvasBoard, type CanvasEdge,
  type CanvasPoint, type CanvasReplySource,
} from "./canvasBoard";
import { pinCanvasAnswer, type CanvasAnswerTarget } from "./canvasAnswer";

/** Scope is separately enforced in storage. Node provenance is not a document address. */
export function answerDraftOrigin(source: CanvasReplySource, blockId: string): string {
  return JSON.stringify([source.sessionKey, source.turnId ?? null, source.messageId, blockId]);
}

/** No existing board is accepted here, even when the source was previously copied into one. */
export function createAnswerDraft(target: CanvasAnswerTarget, layout?: readonly CanvasPoint[]) {
  const { source, answer } = target;
  return {
    meta: {
      id: createCanvasNodeId(),
      origin: answerDraftOrigin(source, answer.id),
      name: answer.title.replace(/\s+/g, " ").trim().slice(0, 120),
    },
    board: pinCanvasAnswer(createCanvasBoard(), source, answer, layout),
  };
}

/** An explicit import copies the edited graph as a separate group. Existing
 * nodes, even if already edited, are never used as endpoints or replaced. */
export function appendCanvasDraft(target: CanvasBoard, draft: CanvasBoard, origin: string): CanvasBoard {
  if (!draft.nodes.length || target.nodes.some(node =>
    "source" in node && node.source?.blockId && answerDraftOrigin(node.source, node.source.blockId) === origin
  )) return target;

  const { x, y, zoom } = target.viewport;
  const left = (48 - x) / zoom;
  const top = target.nodes.reduce((bottom, node) => Math.max(bottom, node.y + (node.height ?? 320) + 84), (64 - y) / zoom);
  const dx = left - draft.nodes.reduce((min, node) => Math.min(min, node.x), Infinity);
  const dy = top - draft.nodes.reduce((min, node) => Math.min(min, node.y), Infinity);
  const ids = new Map(draft.nodes.map(node => [node.id, createCanvasNodeId()]));
  const copyEdge = <T extends CanvasEdge>(edge: T): T => ({
    ...edge, id: createCanvasNodeId(), source: ids.get(edge.source)!, target: ids.get(edge.target)!,
  });
  return {
    ...target,
    schemaVersion: Math.max(target.schemaVersion, draft.schemaVersion) as CanvasBoard["schemaVersion"],
    nodes: [...target.nodes, ...draft.nodes.map(node => ({
      ...node, id: ids.get(node.id)!, x: node.x + dx, y: node.y + dy,
    }))],
    edges: [...target.edges, ...draft.edges.map(copyEdge)],
    visualEdges: [...(target.visualEdges ?? []), ...(draft.visualEdges ?? []).map(copyEdge)],
    viewport: { x, y: 64 - top * zoom, zoom },
  };
}
