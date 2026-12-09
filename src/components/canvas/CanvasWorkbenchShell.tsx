import {
  lazy,
  Suspense,
  useCallback,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
  type LazyExoticComponent,
} from "react";
import type { CanvasWorkspaceProps } from "./CanvasWorkspace";
import LocalGamePreviewPane, { type LocalGamePreviewChatPayload } from "./LocalGamePreviewPane";
import "./CanvasWorkbenchShell.css";

export type CanvasWorkbenchViewMode = "canvas" | "split" | "preview";

export interface CanvasExternalRunRequest {
  id: string;
  nodeId: string;
  instruction: string;
}

type ExtendedCanvasWorkspaceProps = CanvasWorkspaceProps & {
  activePreviewNodeId?: string | null;
  onOpenWebGamePreview?: (nodeId: string) => void;
  externalRunRequest?: CanvasExternalRunRequest | null;
};

const LazyCanvasWorkspace = lazy(() => import("./CanvasWorkspace")) as LazyExoticComponent<
  ComponentType<ExtendedCanvasWorkspaceProps>
>;

export interface CanvasWorkbenchShellProps extends CanvasWorkspaceProps {
  suggestedLocalUrls: readonly string[];
  onSendPreviewToChat: (payload: LocalGamePreviewChatPayload) => void;
}

const VIEW_MODE_STORAGE_KEY = "main.workbench.canvas.viewMode";
const SPLIT_RATIO_STORAGE_KEY = "main.workbench.canvas.previewRatio";
const DEFAULT_SPLIT_RATIO = 0.55;
const MIN_SPLIT_RATIO = 0.25;
const MAX_SPLIT_RATIO = 0.78;
const DIVIDER_WIDTH = 7;

function readStoredViewMode(): CanvasWorkbenchViewMode {
  try {
    const raw = localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    if (raw === "canvas" || raw === "split" || raw === "preview") return raw;
  } catch {
    // Ignore storage read errors in restricted contexts.
  }
  return "canvas";
}

function storeViewMode(mode: CanvasWorkbenchViewMode): void {
  try {
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage write errors.
  }
}

function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_SPLIT_RATIO;
  return Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, ratio));
}

function readStoredSplitRatio(): number {
  try {
    const value = Number(localStorage.getItem(SPLIT_RATIO_STORAGE_KEY));
    if (value > 0 && value < 1) return clampSplitRatio(value);
  } catch {
    // Ignore storage read errors.
  }
  return DEFAULT_SPLIT_RATIO;
}

function storeSplitRatio(ratio: number): void {
  try {
    localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, String(clampSplitRatio(ratio)));
  } catch {
    // Ignore storage write errors.
  }
}

const SHELL_COPY = {
  zh: {
    viewSwitcherLabel: "画布与试玩视图模式",
    canvas: "仅画布",
    split: "分屏",
    preview: "仅试玩",
    loadingCanvas: "正在加载画布…",
    resizeDivider: "调整画布和试玩窗口宽度",
  },
  en: {
    viewSwitcherLabel: "Canvas and preview layout",
    canvas: "Canvas",
    split: "Split",
    preview: "Preview",
    loadingCanvas: "Loading canvas…",
    resizeDivider: "Resize canvas and preview pane",
  },
};

export default function CanvasWorkbenchShell({
  suggestedLocalUrls,
  onSendPreviewToChat,
  ...canvasProps
}: CanvasWorkbenchShellProps) {
  const copy = SHELL_COPY[canvasProps.language];
  const [viewMode, setViewMode] = useState<CanvasWorkbenchViewMode>(readStoredViewMode);
  const [splitRatio, setSplitRatio] = useState<number>(readStoredSplitRatio);
  const [activePreviewNodeId, setActivePreviewNodeId] = useState<string | null>(null);
  const [externalRunRequest, setExternalRunRequest] = useState<CanvasExternalRunRequest | null>(null);

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const lastRatioRef = useRef(splitRatio);

  const updateViewMode = useCallback((nextMode: CanvasWorkbenchViewMode) => {
    storeViewMode(nextMode);
    setViewMode(nextMode);
  }, []);

  const handleOpenWebGamePreview = useCallback((nodeId: string) => {
    setActivePreviewNodeId(nodeId);
    setViewMode(prev => {
      const next: CanvasWorkbenchViewMode = prev === "canvas" ? "split" : prev;
      if (next !== prev) storeViewMode(next);
      return next;
    });
  }, []);

  const handleFixInNode = useCallback((nodeId: string, instruction: string) => {
    setExternalRunRequest({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      nodeId,
      instruction,
    });
    setViewMode(prev => {
      const next: CanvasWorkbenchViewMode = prev === "preview" ? "split" : prev;
      if (next !== prev) storeViewMode(next);
      return next;
    });
  }, []);

  const measureBody = () => {
    const bounds = bodyRef.current?.getBoundingClientRect();
    if (!bounds || bounds.width <= DIVIDER_WIDTH) return null;
    return { left: bounds.left, width: bounds.width - DIVIDER_WIDTH };
  };

  const showCanvas = viewMode !== "preview";
  const showPreview = viewMode !== "canvas";
  const bodyStyle = viewMode === "split"
    ? ({ "--workbench-canvas-ratio": splitRatio } as CSSProperties)
    : undefined;

  return (
    <div
      className="canvas-workbench-shell"
      data-testid="canvas-workbench-shell"
      data-view-mode={viewMode}
    >
      <div className="workbench-mode-bar">
        <div className="workbench-mode-tabs" role="tablist" aria-label={copy.viewSwitcherLabel}>
          <button
            type="button"
            role="tab"
            className="workbench-mode-tab"
            data-testid="workbench-view-canvas"
            aria-selected={viewMode === "canvas"}
            onClick={() => updateViewMode("canvas")}
          >
            {copy.canvas}
          </button>
          <button
            type="button"
            role="tab"
            className="workbench-mode-tab"
            data-testid="workbench-view-split"
            aria-selected={viewMode === "split"}
            onClick={() => updateViewMode("split")}
          >
            {copy.split}
          </button>
          <button
            type="button"
            role="tab"
            className="workbench-mode-tab"
            data-testid="workbench-view-preview"
            aria-selected={viewMode === "preview"}
            onClick={() => updateViewMode("preview")}
          >
            {copy.preview}
          </button>
        </div>
      </div>

      <div className="workbench-shell-body" ref={bodyRef} style={bodyStyle}>
        {showCanvas && (
          <div className="workbench-canvas-slot">
            <Suspense fallback={<p role="status" className="canvas-workbench-loading">{copy.loadingCanvas}</p>}>
              <LazyCanvasWorkspace
                {...canvasProps}
                activePreviewNodeId={showPreview ? activePreviewNodeId : null}
                onOpenWebGamePreview={handleOpenWebGamePreview}
                externalRunRequest={externalRunRequest}
              />
            </Suspense>
          </div>
        )}

        {viewMode === "split" && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={copy.resizeDivider}
            aria-valuenow={Math.round(splitRatio * 100)}
            tabIndex={0}
            data-testid="workbench-preview-divider"
            className="workbench-preview-divider"
            onPointerDown={event => {
              if (event.button !== 0) return;
              lastRatioRef.current = splitRatio;
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={event => {
              const element = event.currentTarget;
              if (!element.hasPointerCapture(event.pointerId)) return;
              const layout = measureBody();
              if (!layout || layout.width <= 0) return;
              const next = clampSplitRatio((event.clientX - layout.left) / layout.width);
              lastRatioRef.current = next;
              setSplitRatio(next);
            }}
            onLostPointerCapture={() => {
              storeSplitRatio(lastRatioRef.current);
            }}
            onKeyDown={event => {
              const direction = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
              if (!direction) return;
              event.preventDefault();
              const next = clampSplitRatio(splitRatio + direction * 0.04);
              lastRatioRef.current = next;
              setSplitRatio(next);
              storeSplitRatio(next);
            }}
          />
        )}

        {showPreview && (
          <div className="workbench-preview-slot">
            <LocalGamePreviewPane
              board={canvasProps.board}
              workspace={canvasProps.workspace ?? ""}
              language={canvasProps.language}
              activeNodeId={activePreviewNodeId}
              onSelectNodeId={setActivePreviewNodeId}
              suggestedLocalUrls={suggestedLocalUrls}
              onFixInNode={handleFixInNode}
              onSendToChat={onSendPreviewToChat}
            />
          </div>
        )}
      </div>
    </div>
  );
}
