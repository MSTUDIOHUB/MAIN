import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";

interface Point { x: number; y: number; node?: string }
type BoardPointer = PointerEvent<HTMLDivElement>;

export function useBoardNavigation(view: { zoom?: number }, moveNode: (id: string, dx: number, dy: number) => void) {
  const points = useRef(new Map<number, Point>());
  const pending = useRef<{ board: HTMLDivElement; left: number; top: number } | null>(null);
  const [zoom, setZoom] = useState(view.zoom ?? 0.7);
  function changeZoom(value: number) {
    view.zoom = Math.min(1.5, Math.max(0.2, value));
    setZoom(view.zoom);
  }

  // Scroll after React updates the scaled canvas bounds, keeping the pinch midpoint stationary.
  useLayoutEffect(() => {
    const next = pending.current;
    if (next) next.board.scrollTo(next.left, next.top);
    pending.current = null;
  }, [zoom]);

  function start(e: BoardPointer) {
    if (e.button !== 0 || points.current.size >= 2) return;
    const node = (e.target as Element).closest<HTMLElement>("[data-node-id]");
    (node || e.currentTarget).setPointerCapture(e.pointerId);
    const touches = points.current;
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY, node: node?.dataset.nodeId });
    // Lifting one finger after a pinch should not turn the other finger into a node drag.
    if (touches.size === 2) touches.forEach(p => { p.node = undefined; });
  }

  function move(e: BoardPointer) {
    const touches = points.current;
    const point = touches.get(e.pointerId);
    if (!point) return;
    const board = e.currentTarget;
    const dx = e.clientX - point.x, dy = e.clientY - point.y;
    if (!dx && !dy) return;
    const scale = view.zoom ?? zoom;
    if (touches.size === 1) {
      if (point.node) moveNode(point.node, dx / scale, dy / scale);
      else board.scrollBy(-dx, -dy);
    } else {
      const other = Array.from(touches.values()).find(p => p !== point)!;
      const before = Math.hypot(point.x - other.x, point.y - other.y);
      const after = Math.hypot(e.clientX - other.x, e.clientY - other.y);
      const bounds = board.getBoundingClientRect();
      const x = (point.x + other.x) / 2 - bounds.left;
      const y = (point.y + other.y) / 2 - bounds.top;
      changeZoom(scale * Math.max(1, after) / Math.max(1, before));
      const ratio = view.zoom! / scale;
      const left = ((pending.current?.left ?? board.scrollLeft) + x) * ratio - x - dx / 2;
      const top = ((pending.current?.top ?? board.scrollTop) + y) * ratio - y - dy / 2;
      if (view.zoom === zoom) {
        pending.current = null;
        board.scrollTo(left, top);
      } else pending.current = { board, left, top };
    }
    point.x = e.clientX;
    point.y = e.clientY;
  }

  function end(e: BoardPointer) { points.current.delete(e.pointerId); }
  return {
    zoom,
    changeZoom,
    bindings: {
      onPointerDown: start, onPointerMove: move, onPointerUp: end,
      onPointerCancel: end, onLostPointerCapture: end,
    },
  };
}
