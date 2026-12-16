import { BaseEdge, EdgeLabelRenderer, getBezierPath, Position, useInternalNode, type EdgeProps, MarkerType, type Edge } from "@xyflow/react";
import type { CanvasEdge } from "../../lib/canvasBoard";

/** Directional illustrations are intentionally separate from upstream bindings. */
function CanvasVisualEdge(props: EdgeProps) {
  const { label } = props;
  const source = useInternalNode(props.source);
  const target = useInternalNode(props.target);
  let [route, lx, ly] = getBezierPath(props);
  if (source && target) {
    const a = source.internals.positionAbsolute;
    const b = target.internals.positionAbsolute;
    const w = source.measured.width ?? 0, h = source.measured.height ?? 0;
    const tw = target.measured.width ?? 0, th = target.measured.height ?? 0;
    const x = a.x + w / 2, y = a.y + h / 2, tx = b.x + tw / 2, ty = b.y + th / 2;
    const vertical = Math.abs(x - tx) < (w + tw) / 2 && Math.abs(y - ty) >= (h + th) / 2;
    if (source === target || (!vertical && (Math.abs(tx - x) > (w + tw) || (x > tx && props.data?.reciprocal)))) {
      // Loopback and skip links take a separate lane below the cards.
      const start = source === target ? x + 40 : x;
      const end = source === target ? tx - 40 : tx;
      ly = Math.max(a.y + h, b.y + th) + 44;
      lx = (start + end) / 2;
      const dir = start > end ? -1 : 1;
      const r = Math.min(24, Math.abs(start - end) / 2);
      route = `M ${start} ${a.y + h} V ${ly - r} q 0 ${r} ${dir * r} ${r} H ${end - dir * r} q ${dir * r} 0 ${dir * r} ${-r} V ${b.y + th}`;
    } else if (vertical) {
      const down = y < ty;
      const offset = props.data?.reciprocal ? (down ? 46 : -46) : 0;
      [route, lx, ly] = getBezierPath({
        sourceX: x + offset, sourceY: down ? a.y + h : a.y,
        targetX: tx + offset, targetY: down ? b.y : b.y + th,
        sourcePosition: down ? Position.Bottom : Position.Top,
        targetPosition: down ? Position.Top : Position.Bottom,
      });
    } else if (tx < x) {
      [route, lx, ly] = getBezierPath({
        sourceX: a.x, sourceY: y, targetX: b.x + tw, targetY: ty,
        sourcePosition: Position.Left, targetPosition: Position.Right,
      });
    }
  }
  return <>
    <BaseEdge id={props.id} path={route} markerEnd={props.markerEnd} />
    {typeof label === "string" && label && <EdgeLabelRenderer>
      <span className="canvas-visual-label" title={label} style={{
        transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)`,
      }}>{label}</span>
    </EdgeLabelRenderer>}
  </>;
}

export const visualEdgeTypes = { illustration: CanvasVisualEdge };

export function buildVisualEdges(items: (CanvasEdge & { label?: string })[], selected?: Set<string>): Edge[] {
  const pairs = new Set(items.map(e => JSON.stringify([e.source, e.target])));
  return items.map(edge => ({
    ...edge, type: "illustration", className: "canvas-visual-edge", selected: selected?.has(edge.id) ?? false,
    data: { reciprocal: pairs.has(JSON.stringify([edge.target, edge.source])) },
    markerEnd: { type: MarkerType.ArrowClosed, color: "var(--canvas-ink)", width: 16, height: 16 },
  }));
}
