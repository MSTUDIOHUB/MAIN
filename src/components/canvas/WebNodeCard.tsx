import { Handle, NodeResizer, Position } from "@xyflow/react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { memo } from "react";
import type { CanvasWebNode } from "../../lib/canvasBoard";
import { IconCheck, IconEdit, IconExternalLink, IconGlobe, IconRefresh } from "../Icons";

export interface WebNodeCardProps {
  node: CanvasWebNode;
  selected: boolean;
  language: "zh" | "en";
  onSelect: (nodeId: string) => void;
  onResize: (nodeId: string, width: number, height: number) => void;
  onRefresh: (nodeId: string) => void;
  onEditUrl: (node: CanvasWebNode) => void;
  onPreview: (node: CanvasWebNode) => void;
}

const WEB_COPY = {
  zh: {
    web: "网页",
    select: "选择",
    refresh: "刷新网页内容",
    editUrl: "编辑链接",
    openExternal: "在浏览器打开",
    loading: "正在抓取网页内容…",
    empty: "点击刷新以抓取网页内容",
    status: {
      idle: "待抓取",
      loading: "抓取中",
      ready: "已就绪",
      error: "失败",
    } as Record<CanvasWebNode["status"], string>,
  },
  en: {
    web: "Web page",
    select: "Select",
    refresh: "Refresh page",
    editUrl: "Edit URL",
    openExternal: "Open in browser",
    loading: "Fetching page content…",
    empty: "Refresh to fetch page content",
    status: {
      idle: "idle",
      loading: "loading",
      ready: "ready",
      error: "error",
    } as Record<CanvasWebNode["status"], string>,
  },
};

export function openExternalWebUrl(url: string): void {
  void openUrl(url).catch(() => {
    window.open(url, "_blank", "noopener,noreferrer");
  });
}

function getHostname(url: string): string {
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

const WebNodeCard = memo(function WebNodeCard({
  node,
  selected,
  language,
  onSelect,
  onResize,
  onRefresh,
  onEditUrl,
  onPreview,
}: WebNodeCardProps) {
  const copy = WEB_COPY[language];
  const hostname = getHostname(node.url);
  const heading = node.fetchedTitle || node.title || node.url;
  const excerpt = node.markdown.trim().slice(0, 260);

  return (
    <>
      <NodeResizer
        isVisible={selected}
        minWidth={240}
        minHeight={150}
        lineClassName="canvas-resizer-line"
        handleClassName="canvas-resizer-handle"
        onResizeEnd={(_event, params) => onResize(node.id, Math.round(params.width), Math.round(params.height))}
      />
      <article
        className="canvas-card canvas-web-card"
        data-testid="canvas-web-card"
        data-canvas-node={node.id}
        data-selected={selected}
        onDoubleClick={() => onPreview(node)}
      >
        <Handle type="target" position={Position.Left} isConnectable={false} className="canvas-handle-visual-only" aria-hidden="true" />
        <Handle type="source" position={Position.Right} aria-hidden="true" />

        <div className="canvas-card-heading">
          <span className="canvas-card-icon canvas-card-icon-web" title={copy.web} aria-hidden="true">
            <IconGlobe className="canvas-glyph" aria-hidden="true" />
          </span>
          <h3 title={heading}>{heading}</h3>
          <span onDoubleClick={event => event.stopPropagation()}>
            <button
              type="button"
              className="canvas-icon-button nodrag nopan nokey"
              aria-label={`${copy.select} ${heading}`}
              title={`${copy.select} ${heading}`}
              aria-pressed={selected}
              onClick={event => { event.stopPropagation(); onSelect(node.id); }}
            >
              {selected
                ? <IconCheck className="canvas-glyph" aria-hidden="true" />
                : <span className="canvas-check-outline" aria-hidden="true" />}
            </button>
          </span>
        </div>

        <div className="canvas-web-meta">
          <span className="canvas-web-host" title={node.url}>{hostname}</span>
          <span className="canvas-status-pill" data-status={node.status}>
            {copy.status[node.status]}
          </span>
        </div>

        {node.status === "error" && node.error ? (
          <p className="canvas-card-body canvas-web-error" title={node.error}>
            {node.error}
          </p>
        ) : node.status === "loading" ? (
          <p className="canvas-card-body" data-empty="true">{copy.loading}</p>
        ) : (
          <p className="canvas-card-body canvas-web-excerpt" data-empty={!excerpt}>
            {excerpt || copy.empty}
          </p>
        )}

        <div className="canvas-card-actions" onDoubleClick={event => event.stopPropagation()}>
          <button
            type="button"
            className="canvas-icon-button nodrag nopan nokey"
            aria-label={copy.refresh}
            title={copy.refresh}
            disabled={node.status === "loading"}
            onClick={event => { event.stopPropagation(); onRefresh(node.id); }}
          >
            <IconRefresh className="canvas-glyph" aria-hidden="true" />
          </button>
          <button
            type="button"
            className="canvas-icon-button nodrag nopan nokey"
            aria-label={copy.editUrl}
            title={copy.editUrl}
            onClick={event => { event.stopPropagation(); onEditUrl(node); }}
          >
            <IconEdit className="canvas-glyph" aria-hidden="true" />
          </button>
          <button
            type="button"
            className="canvas-icon-button nodrag nopan nokey"
            aria-label={copy.openExternal}
            title={copy.openExternal}
            onClick={event => { event.stopPropagation(); openExternalWebUrl(node.url); }}
          >
            <IconExternalLink className="canvas-glyph" aria-hidden="true" />
          </button>
        </div>
      </article>
    </>
  );
});

export default WebNodeCard;
