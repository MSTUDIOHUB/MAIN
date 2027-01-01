import { Handle, NodeResizer, Position } from "@xyflow/react";
import { memo, useEffect, useState } from "react";
import type { CanvasAssetKind, CanvasAssetNode } from "../../lib/canvasBoard";
import { readCanvasAssetContent, type CanvasAssetContent } from "../../lib/canvasStorage";
import { IconBrush } from "./art/ArtIcons";
import { CHAT_ATTACHMENT_PREFIX } from "../../lib/chat/snapshot";
import {
  IconCheck, IconExpand, IconFile, IconFileTable, IconFileText, IconFolderPlus, IconImageIcon,
} from "../Icons";

export interface AssetNodeCardProps {
  node: CanvasAssetNode;
  selected: boolean;
  language: "zh" | "en";
  canImportFiles: boolean;
  onSelect: (nodeId: string) => void;
  onResize: (nodeId: string, width: number, height: number) => void;
  onPreview: (node: CanvasAssetNode, content: CanvasAssetContent | null) => void;
  onEditImage: (nodeId: string) => void;
  onPromote: (nodeId: string) => void;
}

const assetContentCache = new Map<string, CanvasAssetContent>();
const assetPendingCache = new Map<string, Promise<CanvasAssetContent>>();
const maxCachedChars = 48 * 1024 * 1024;
let cachedChars = 0;
const contentLength = (item: CanvasAssetContent) => (item.dataUrl?.length ?? 0) + (item.text?.length ?? 0);

export function loadCachedAssetContent(assetId: string): Promise<CanvasAssetContent> {
  const cached = assetContentCache.get(assetId);
  if (cached) {
    assetContentCache.delete(assetId);
    assetContentCache.set(assetId, cached);
    return Promise.resolve(cached);
  }
  const inflight = assetPendingCache.get(assetId);
  if (inflight) return inflight;
  const promise = readCanvasAssetContent(assetId)
    .then(content => {
      assetContentCache.set(assetId, content);
      cachedChars += contentLength(content);
      for (const [key, item] of assetContentCache) {
        if (cachedChars <= maxCachedChars && assetContentCache.size <= 256) break;
        cachedChars -= contentLength(item);
        assetContentCache.delete(key);
      }
      assetPendingCache.delete(assetId);
      return content;
    })
    .catch(err => {
      assetPendingCache.delete(assetId);
      throw err;
    });
  assetPendingCache.set(assetId, promise);
  return promise;
}

export function formatAssetBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const ASSET_COPY = {
  zh: {
    asset: "外部素材",
    select: "选择",
    preview: "预览素材",
    promote: "转存到项目目录",
    loadingImage: "正在加载图片…",
    loadFailed: "无法加载素材预览",
    noPreview: "双击查看详情",
    kind: {
      image: "图片",
      text: "文本",
      tabular: "数据表",
      document: "文档",
    } as Record<CanvasAssetKind, string>,
  },
  en: {
    asset: "External asset",
    select: "Select",
    preview: "Preview asset",
    promote: "Save to project",
    loadingImage: "Loading image…",
    loadFailed: "Preview unavailable",
    noPreview: "Double-click to preview",
    kind: {
      image: "Image",
      text: "Text",
      tabular: "Tabular",
      document: "Document",
    } as Record<CanvasAssetKind, string>,
  },
};

export function CanvasAssetImage({ node, dataUrl, expanded = false }: {
  node: CanvasAssetNode; dataUrl: string; expanded?: boolean;
}) {
  // Legacy PNG attachments are PixelSpec. Canvas artwork carries its own sampling choice.
  const pixelArt = node.artwork?.options.pixel ?? (node.mime === "image/png" && node.source?.blockId?.startsWith(CHAT_ATTACHMENT_PREFIX));
  return <img src={dataUrl} alt={node.title} draggable={expanded}
    className={expanded ? "canvas-preview-modal-img" : "canvas-asset-image"}
    data-pixel-art={pixelArt || undefined} />;
}

function AssetKindIcon({ kind }: { kind: CanvasAssetKind }) {
  if (kind === "image") return <IconImageIcon className="canvas-glyph" aria-hidden="true" />;
  if (kind === "tabular") return <IconFileTable className="canvas-glyph" aria-hidden="true" />;
  if (kind === "text") return <IconFileText className="canvas-glyph" aria-hidden="true" />;
  return <IconFile className="canvas-glyph" aria-hidden="true" />;
}

const AssetNodeCard = memo(function AssetNodeCard({
  node,
  selected,
  language,
  canImportFiles,
  onSelect,
  onResize,
  onPreview,
  onPromote, onEditImage,
}: AssetNodeCardProps) {
  const copy = ASSET_COPY[language];
  const [content, setContent] = useState<CanvasAssetContent | null>(() => assetContentCache.get(node.assetId) ?? null);
  const [loadError, setLoadError] = useState(false);

  useEffect(() => {
    let active = true;
    const cached = assetContentCache.get(node.assetId);
    if (cached) {
      setContent(cached);
      setLoadError(false);
      return;
    }
    setLoadError(false);
    setContent(null);
    void loadCachedAssetContent(node.assetId)
      .then(loaded => {
        if (active) setContent(loaded);
      })
      .catch(() => {
        if (active) setLoadError(true);
      });
    return () => { active = false; };
  }, [node.assetId]);

  const snippet = (node.previewText || content?.text || "").trim().slice(0, 220);

  return (
    <>
      <NodeResizer
        isVisible={selected}
        minWidth={220}
        minHeight={160}
        lineClassName="canvas-resizer-line"
        handleClassName="canvas-resizer-handle"
        onResizeEnd={(_event, params) => onResize(node.id, Math.round(params.width), Math.round(params.height))}
      />
      <article
        className="canvas-card canvas-asset-card"
        data-testid="canvas-asset-card"
        data-canvas-node={node.id}
        data-selected={selected}
        onDoubleClick={() => onPreview(node, content)}
      >
        <Handle type="target" position={Position.Left} isConnectable={false} className="canvas-handle-visual-only" aria-hidden="true" />
        <Handle type="source" position={Position.Right} aria-hidden="true" />

        <div className="canvas-card-heading">
          <span className="canvas-card-icon canvas-card-icon-asset" title={copy.kind[node.assetKind]} aria-hidden="true">
            <AssetKindIcon kind={node.assetKind} />
          </span>
          <h3 title={node.fileName}>{node.title}</h3>
          <span onDoubleClick={event => event.stopPropagation()}>
            <button
              type="button"
              className="canvas-icon-button nodrag nopan nokey"
              aria-label={`${copy.select} ${node.title}`}
              title={`${copy.select} ${node.title}`}
              aria-pressed={selected}
              onClick={event => { event.stopPropagation(); onSelect(node.id); }}
            >
              {selected
                ? <IconCheck className="canvas-glyph" aria-hidden="true" />
                : <span className="canvas-check-outline" aria-hidden="true" />}
            </button>
          </span>
        </div>

        <div className="canvas-asset-body">
          {node.assetKind === "image" ? (
            content?.dataUrl ? (
              <div className="canvas-asset-thumb-wrap">
                <CanvasAssetImage node={node} dataUrl={content.dataUrl} />
              </div>
            ) : (
              <p className="canvas-card-body" data-empty="true">
                {loadError ? copy.loadFailed : copy.loadingImage}
              </p>
            )
          ) : (
            <p className="canvas-card-body canvas-asset-snippet" data-empty={!snippet}>
              {snippet || (loadError ? copy.loadFailed : copy.noPreview)}
            </p>
          )}
        </div>

        <div className="canvas-card-actions canvas-asset-footer" onDoubleClick={event => event.stopPropagation()}>
          <span className="canvas-meta-pill">{node.artwork
            ? node.artwork.options.pixel ? language === "zh" ? "像素" : "Pixel" : language === "zh" ? "原画" : "Art"
            : copy.kind[node.assetKind]}</span>
          <span className="canvas-meta-size">{formatAssetBytes(node.sizeBytes)}</span>
          <span className="canvas-spacer" />
          {node.assetKind === "image" && <button type="button" className="canvas-icon-button nodrag nopan nokey"
            title={language === "zh" ? "2D 绘图" : "2D studio"} aria-label={language === "zh" ? "2D 绘图" : "2D studio"}
            onClick={event => { event.stopPropagation(); onEditImage(node.id); }}><IconBrush className="canvas-glyph" /></button>}
          <button
            type="button"
            className="canvas-icon-button nodrag nopan nokey"
            aria-label={`${copy.preview} ${node.title}`}
            title={copy.preview}
            onClick={event => { event.stopPropagation(); onPreview(node, content); }}
          >
            <IconExpand className="canvas-glyph" aria-hidden="true" />
          </button>
          {canImportFiles && (
            <button
              type="button"
              className="canvas-icon-button nodrag nopan nokey"
              aria-label={copy.promote}
              title={copy.promote}
              onClick={event => { event.stopPropagation(); onPromote(node.id); }}
            >
              <IconFolderPlus className="canvas-glyph" aria-hidden="true" />
            </button>
          )}
        </div>
      </article>
    </>
  );
});

export default AssetNodeCard;
