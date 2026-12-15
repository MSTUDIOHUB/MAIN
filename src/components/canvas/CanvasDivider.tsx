import { useRef } from "react";

export const CANVAS_SURFACE_KEY = "main.workbench.surface";
const CANVAS_SPLIT_KEY = "main.workbench.canvas.chatRatio";
const DEFAULT_RATIO = 0.27;
const DIVIDER_WIDTH = 7;

export function readCanvasRatio(): number {
  const value = Number(localStorage.getItem(CANVAS_SPLIT_KEY));
  return value > 0 && value < 1 ? value : DEFAULT_RATIO;
}

export function storeCanvasRatio(ratio: number) {
  localStorage.setItem(CANVAS_SPLIT_KEY, String(ratio));
}

export default function CanvasDivider({ language, onResize, onCommit, ratio }: {
  language: "en" | "zh";
  ratio: number;
  onResize: (ratio: number) => void;
  onCommit: (ratio: number) => void;
}) {
  const lastRatio = useRef(ratio);
  const measure = (element: HTMLElement) => {
    const bounds = element.parentElement?.getBoundingClientRect();
    const sidebar = element.parentElement?.querySelector('[data-workbench-panel="sidebar"]')?.getBoundingClientRect().width ?? 0;
    if (!bounds) return null;
    const width = bounds.width - sidebar - DIVIDER_WIDTH;
    const minimum = Math.min(368, width * 0.52);
    const files = element.parentElement?.querySelector('.file-panel-shell[data-file-mode="tree"]');
    const docked = files && getComputedStyle(files).position === "relative";
    const maximum = Math.max(minimum, width - (docked ? 660 : 320));
    return { left: bounds.left + sidebar, width, minimum, maximum };
  };
  return <div
    role="separator"
    aria-orientation="vertical"
    aria-label={language === "en" ? "Resize conversation and canvas" : "调整对话和画布宽度"}
    aria-valuenow={Math.round(ratio * 100)}
    tabIndex={0}
    data-testid="canvas-divider"
    className="canvas-splitter"
    onPointerDown={event => {
      if (event.button !== 0) return;
      lastRatio.current = ratio;
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={event => {
      const element = event.currentTarget;
      if (!element.hasPointerCapture(event.pointerId)) return;
      const layout = measure(element);
      if (!layout || layout.width <= 0) return;
      lastRatio.current = Math.max(layout.minimum, Math.min(layout.maximum, event.clientX - layout.left)) / layout.width;
      onResize(lastRatio.current);
    }}
    onLostPointerCapture={() => onCommit(lastRatio.current)}
    onKeyDown={event => {
      const direction = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
      const layout = measure(event.currentTarget);
      if (!direction || !layout || layout.width <= 0) return;
      event.preventDefault();
      const renderedWidth = event.currentTarget.previousElementSibling?.getBoundingClientRect().width ?? layout.width * ratio;
      const next = Math.max(layout.minimum, Math.min(layout.maximum, renderedWidth + direction * 24)) / layout.width;
      onResize(next);
      onCommit(next);
    }}
  />;
}
