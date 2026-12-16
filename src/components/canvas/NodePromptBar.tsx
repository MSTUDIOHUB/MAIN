import { localNames } from "../../lib/canvasCompute";
import { NodeToolbar, Position, useStore } from "@xyflow/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AppConfig } from "../../lib/appTypes";
import type {
  CanvasNode,
  CanvasNoteNode,
  CanvasTableNode,
  CanvasToolNode,
} from "../../lib/canvasBoard";
import { listCanvasModelOptions } from "../../lib/canvasRunner";
import { IconArrowUp, IconExpand, IconStop, IconZap } from "../Icons";

export interface UpstreamNodeRef {
  node: CanvasNode;
  distance: number;
}

interface NodePromptBarProps {
  node: CanvasNoteNode | CanvasTableNode | CanvasToolNode;
  selected: boolean;
  upstreamNodes: UpstreamNodeRef[];
  config: AppConfig;
  language: "zh" | "en";
  hasDownstream: boolean;
  running: boolean;
  canUndo: boolean;
  onPromptChange: (nodeId: string, prompt: string) => void;
  onModelChange: (nodeId: string, modelRef: string) => void;
  onRun: (nodeId: string) => void;
  onAbort: (nodeId: string) => void;
  onCascade: (nodeId: string) => void;
  onUndo: (nodeId: string) => void;
  onExpandPrompt: (nodeId: string) => void;
}

const PROMPT_COPY = {
  zh: {
    refs: (count: number) => `${count} 个上游引用`,
    noRefs: "尚未连接上游节点",
    undo: "撤销",
    tablePlaceholder: "描述要创建或修改的表格",
    notePlaceholder: "描述要起草或改写的内容",
    toolPlaceholder: "描述要让外部工具执行的操作（或留空直接按上方所选工具执行）",
    expand: "展开提示词编辑框",
    modelLabel: "选择模型",
    run: "运行 AI",
    abort: "停止运行",
    cascade: "沿连线级联运行下游",
    direct: "直连",
    hops: (distance: number) => `${distance} 跳`,
    kind: {
      ...localNames.zh,
      note: "笔记",
      file: "文件",
      table: "表格",
      asset: "素材",
      web: "网页",
      tool: "外部工具",
    } as Record<CanvasNode["kind"], string>,
  },
  en: {
    refs: (count: number) => `${count} upstream`,
    noRefs: "No upstream nodes connected",
    undo: "Undo",
    tablePlaceholder: "Describe the table to create or edit",
    notePlaceholder: "Describe content to draft or rewrite",
    toolPlaceholder: "Describe what the external tool should build or export",
    expand: "Expand prompt editor",
    modelLabel: "Select model",
    run: "Run AI",
    abort: "Stop run",
    cascade: "Run downstream cascade",
    direct: "direct",
    hops: (distance: number) => `${distance} hops`,
    kind: {
      ...localNames.en,
      note: "Note",
      file: "File",
      table: "Table",
      asset: "Asset",
      web: "Web",
      tool: "External Tool",
    } as Record<CanvasNode["kind"], string>,
  },
};

export default function NodePromptBar({
  node,
  selected,
  upstreamNodes,
  config,
  language,
  hasDownstream,
  running,
  canUndo,
  onPromptChange,
  onModelChange,
  onRun,
  onAbort,
  onCascade,
  onUndo,
  onExpandPrompt,
}: NodePromptBarProps) {
  const copy = PROMPT_COPY[language];
  const [refsOpen, setRefsOpen] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);
  const options = useMemo(() => listCanvasModelOptions(config), [config]);
  // The floating prompt shares the board with the bottom viewport controls.
  const placement = useStore(state => {
    if (!selected) return null;
    const active = state.nodeLookup.get(node.id);
    if (!active?.measured.width || !active.measured.height) return null;
    const [dx, dy, zoom] = state.transform;
    const { x, y } = active.internals.positionAbsolute;
    const left = x * zoom + dx, right = left + active.measured.width * zoom;
    const top = y * zoom + dy, bottom = top + active.measured.height * zoom;
    if (right < 0 || left > state.width || bottom < 0 || top > state.height) return null;
    const width = Math.min(340, Math.max(0, state.width - 24));
    const center = (left + right) / 2;
    const margin = width / 2 + 12;
    const roomBelow = state.height - bottom - 64;
    return {
      above: roomBelow < 150 && roomBelow < top,
      width, offset: Math.round(Math.min(state.width - margin, Math.max(margin, center)) - center),
    };
  }, (a, b) => a?.above === b?.above && a?.width === b?.width && a?.offset === b?.offset);
  const prompt = node.prompt ?? "";
  const canRun = Boolean(prompt.trim() || (node.kind === "tool" && node.toolName?.trim()));
  const selectedModel = node.modelRef || "active";
  const hasSelectedOption = options.some(opt => opt.ref === selectedModel);

  useEffect(() => {
    if (!selected) setRefsOpen(false);
  }, [selected]);

  useEffect(() => {
    if (!refsOpen) return;
    const close = (event: PointerEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) {
        setRefsOpen(false);
      }
    };
    window.addEventListener("pointerdown", close, true);
    return () => window.removeEventListener("pointerdown", close, true);
  }, [refsOpen]);

  return (
    <NodeToolbar isVisible={!!placement} position={placement?.above ? Position.Top : Position.Bottom}
      style={{ width: placement?.width, marginLeft: placement?.offset }} offset={12} className="canvas-node-toolbar">
      <div
        className="canvas-prompt-bar nodrag nopan nokey"
        data-testid="canvas-node-prompt-bar"
        onClick={event => event.stopPropagation()}
        onDoubleClick={event => event.stopPropagation()}
        onPointerDown={event => event.stopPropagation()}
        onWheel={event => event.stopPropagation()}
      >
        <div className="canvas-prompt-top">
          <div className="canvas-prompt-refs-wrap" ref={popoverRef}>
            <button
              type="button"
              className="canvas-prompt-pill"
              data-testid="canvas-prompt-refs"
              data-active={upstreamNodes.length > 0}
              aria-expanded={refsOpen}
              onClick={() => setRefsOpen(open => !open)}
            >
              {copy.refs(upstreamNodes.length)}
            </button>
            {refsOpen && (
              <div className="canvas-prompt-refs-popover" role="region" aria-label={copy.refs(upstreamNodes.length)}>
                {upstreamNodes.length === 0 ? (
                  <p className="canvas-prompt-refs-empty">{copy.noRefs}</p>
                ) : (
                  <ul className="canvas-prompt-refs-list">
                    {upstreamNodes.map(({ node: upstream, distance }) => (
                      <li key={upstream.id} className="canvas-prompt-ref-item">
                        <span className="canvas-prompt-ref-kind">{copy.kind[upstream.kind]}</span>
                        <span className="canvas-prompt-ref-title" title={upstream.title}>{upstream.title}</span>
                        <span className="canvas-prompt-ref-hop">
                          {distance <= 1 ? copy.direct : copy.hops(distance)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>

          {canUndo && (
            <button
              type="button"
              className="canvas-prompt-pill canvas-prompt-undo"
              data-testid="canvas-prompt-undo"
              onClick={() => onUndo(node.id)}
            >
              {copy.undo}
            </button>
          )}

          {node.lastError && (
            <span className="canvas-prompt-error" role="alert" title={node.lastError}>
              {node.lastError}
            </span>
          )}
        </div>

        <div className="canvas-prompt-middle">
          <textarea
            data-testid="canvas-prompt-input"
            className="canvas-prompt-input nodrag nopan nokey"
            rows={2}
            value={prompt}
            placeholder={
              node.kind === "table"
                ? copy.tablePlaceholder
                : node.kind === "tool"
                  ? copy.toolPlaceholder
                  : copy.notePlaceholder
            }
            onChange={event => onPromptChange(node.id, event.target.value)}
            onKeyDown={event => {
              event.stopPropagation();
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                if (!running && canRun) onRun(node.id);
              }
            }}
          />
          <button
            type="button"
            className="canvas-icon-button canvas-prompt-expand nodrag nopan nokey"
            aria-label={copy.expand}
            title={copy.expand}
            onClick={() => onExpandPrompt(node.id)}
          >
            <IconExpand className="canvas-glyph" aria-hidden="true" />
          </button>
        </div>

        <div className="canvas-prompt-bottom">
          <select
            data-testid="canvas-prompt-model"
            className="canvas-prompt-model nodrag nopan nokey"
            aria-label={copy.modelLabel}
            value={selectedModel}
            onChange={event => onModelChange(node.id, event.target.value)}
          >
            {!hasSelectedOption && (
              <option value={selectedModel}>{selectedModel}</option>
            )}
            {options.map(option => (
              <option key={option.ref} value={option.ref}>{option.label}</option>
            ))}
          </select>

          <div className="canvas-prompt-actions">
            {hasDownstream && (
              <button
                type="button"
                className="canvas-icon-button canvas-prompt-cascade nodrag nopan nokey"
                data-testid="canvas-prompt-cascade"
                aria-label={copy.cascade}
                title={copy.cascade}
                disabled={running}
                onClick={() => onCascade(node.id)}
              >
                <IconZap className="canvas-glyph" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="canvas-prompt-submit nodrag nopan nokey"
              data-testid="canvas-prompt-submit"
              data-running={running}
              aria-label={running ? copy.abort : copy.run}
              title={running ? copy.abort : copy.run}
              disabled={!running && !canRun}
              onClick={() => (running ? onAbort(node.id) : onRun(node.id))}
            >
              {running
                ? <IconStop className="canvas-glyph" aria-hidden="true" />
                : <IconArrowUp className="canvas-glyph" aria-hidden="true" />}
            </button>
          </div>
        </div>
      </div>
    </NodeToolbar>
  );
}
