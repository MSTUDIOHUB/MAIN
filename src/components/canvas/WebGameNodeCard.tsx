import { Handle, NodeResizer, Position } from "@xyflow/react";
import { memo, useState } from "react";
import type { AppConfig } from "../../lib/appTypes";
import { classifyAttachment } from "../../lib/attachments";
import type { CanvasWebGameFramework, CanvasWebGameNode } from "../../lib/canvasBoard";
import {
  IconChat, IconCheck, IconCode, IconFileCode, IconRefresh, IconSave,
} from "../Icons";
import NodePromptBar, { type UpstreamNodeRef } from "./NodePromptBar";

export interface WebGameNodeCardProps {
  node: CanvasWebGameNode;
  selected: boolean;
  isPreviewActive: boolean;
  language: "zh" | "en";
  canImportFiles: boolean;
  config: AppConfig;
  upstreamNodes: UpstreamNodeRef[];
  hasDownstream: boolean;
  running: boolean;
  streamPreview?: string;
  canUndo: boolean;
  onSelect: (nodeId: string) => void;
  onUpdate: (nodeId: string, patch: Partial<CanvasWebGameNode>) => void;
  onResize: (nodeId: string, width: number, height: number) => void;
  onPromptChange: (nodeId: string, prompt: string) => void;
  onModelChange: (nodeId: string, modelRef: string) => void;
  onRun: (nodeId: string) => void;
  onAbort: (nodeId: string) => void;
  onCascade: (nodeId: string) => void;
  onUndo: (nodeId: string) => void;
  onOpenPreview?: (nodeId: string) => void;
  onEditCode: (nodeId: string) => void;
  onExport: (nodeId: string) => void;
  onDraft: (nodeId: string) => void;
  onExpandPrompt: (nodeId: string) => void;
}

const FRAMEWORK_LABELS: Record<CanvasWebGameFramework, string> = {
  html5: "HTML5",
  phaser: "Phaser",
  threejs: "Three.js",
  custom: "Custom",
};

const WEBGAME_COPY = {
  zh: {
    webgame: "网页游戏",
    select: "选择",
    inPreview: "试玩中",
    playInPreview: "在试玩窗打开",
    code: "源码",
    codeTitle: "查看或编辑 HTML 源码",
    export: "导出",
    exportProjectTitle: "导出到项目或下载 HTML",
    exportHtmlTitle: "导出独立 HTML",
    regenerate: "重新生成游戏",
    regenerateHint: "在下方输入玩法提示词后即可重新生成",
    sendToChat: "发送到主对话",
    generating: "AI 正在生成游戏…",
    doubleClickRename: "双击重命名",
    emptyHint: "可连入数值表/素材，或在下方输入玩法生成",
    linkedTablesAssets: (tables: number, assets: number) => {
      if (tables > 0 && assets > 0) return `已接入 ${tables} 张数值表 · ${assets} 个素材`;
      if (tables > 0) return `已接入 ${tables} 张数值表`;
      return `已接入 ${assets} 个素材`;
    },
    linkedOther: (count: number) => `已接入 ${count} 个上游节点`,
  },
  en: {
    webgame: "Web Game",
    select: "Select",
    inPreview: "In Preview",
    playInPreview: "Play in Preview",
    code: "Code",
    codeTitle: "View or edit HTML source",
    export: "Export",
    exportProjectTitle: "Export to project or download HTML",
    exportHtmlTitle: "Export standalone HTML",
    regenerate: "Regenerate game",
    regenerateHint: "Describe game mechanics below to regenerate",
    sendToChat: "Send to Chat",
    generating: "Generating game…",
    doubleClickRename: "Double-click to rename",
    emptyHint: "Link tables/assets or describe a game below",
    linkedTablesAssets: (tables: number, assets: number) => {
      const tLabel = `${tables} ${tables === 1 ? "table" : "tables"}`;
      const aLabel = `${assets} ${assets === 1 ? "asset" : "assets"}`;
      if (tables > 0 && assets > 0) return `${tLabel} · ${aLabel} linked`;
      if (tables > 0) return `${tLabel} linked`;
      return `${aLabel} linked`;
    },
    linkedOther: (count: number) => `${count} upstream ${count === 1 ? "source" : "sources"} linked`,
  },
};

function GamepadIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <line x1="6" y1="12" x2="10" y2="12" />
      <line x1="8" y1="10" x2="8" y2="14" />
      <line x1="15" y1="13" x2="15.01" y2="13" />
      <line x1="18" y1="11" x2="18.01" y2="11" />
      <rect x="2" y="6" width="20" height="12" rx="4" />
    </svg>
  );
}

function PlayIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <polygon points="6 4 20 12 6 20 6 4" />
    </svg>
  );
}

function countLinkedSummary(upstreamNodes: UpstreamNodeRef[]): {
  tables: number;
  imageAssets: number;
  other: number;
} {
  let tables = 0;
  let imageAssets = 0;
  let other = 0;
  for (const { node } of upstreamNodes) {
    if (node.kind === "table") {
      tables += 1;
    } else if (
      (node.kind === "asset" && node.assetKind === "image") ||
      (node.kind === "file" && classifyAttachment(node.path) === "image")
    ) {
      imageAssets += 1;
    } else {
      other += 1;
    }
  }
  return { tables, imageAssets, other };
}

const WebGameNodeCard = memo(function WebGameNodeCard({
  node,
  selected,
  isPreviewActive,
  language,
  canImportFiles,
  config,
  upstreamNodes,
  hasDownstream,
  running,
  streamPreview,
  canUndo,
  onSelect,
  onUpdate,
  onResize,
  onPromptChange,
  onModelChange,
  onRun,
  onAbort,
  onCascade,
  onUndo,
  onOpenPreview,
  onEditCode,
  onExport,
  onDraft,
  onExpandPrompt,
}: WebGameNodeCardProps) {
  const copy = WEBGAME_COPY[language];
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(node.title);

  const framework: CanvasWebGameFramework = node.framework ?? "html5";
  const frameworkLabel = FRAMEWORK_LABELS[framework] ?? "HTML5";
  const { tables, imageAssets, other } = countLinkedSummary(upstreamNodes);
  const summaryText =
    tables > 0 || imageAssets > 0
      ? copy.linkedTablesAssets(tables, imageAssets)
      : other > 0
        ? copy.linkedOther(other)
        : copy.emptyHint;
  const hasLinkedData = tables > 0 || imageAssets > 0 || other > 0;

  const commitTitle = () => {
    const next = titleDraft.trim();
    setEditingTitle(false);
    if (next && next !== node.title) onUpdate(node.id, { title: next });
  };

  return (
    <>
      <NodeResizer
        isVisible={selected}
        minWidth={300}
        minHeight={200}
        lineClassName="canvas-resizer-line"
        handleClassName="canvas-resizer-handle"
        onResizeEnd={(_event, params) => onResize(node.id, Math.round(params.width), Math.round(params.height))}
      />
      <article
        className="canvas-card canvas-webgame-card"
        data-testid="canvas-webgame-card"
        data-canvas-node={node.id}
        data-selected={selected}
        data-running={running}
        data-preview-active={isPreviewActive}
      >
        <Handle type="target" position={Position.Left} aria-hidden="true" />
        <Handle type="source" position={Position.Right} aria-hidden="true" />

        <div className="canvas-card-heading">
          <span className="canvas-card-icon canvas-card-icon-webgame" title={copy.webgame} aria-hidden="true">
            <GamepadIcon className="canvas-glyph" />
          </span>
          {editingTitle ? (
            <input
              type="text"
              className="canvas-inline-title nodrag nopan nokey"
              value={titleDraft}
              autoFocus
              onChange={event => setTitleDraft(event.target.value)}
              onBlur={commitTitle}
              onKeyDown={event => {
                event.stopPropagation();
                if (event.key === "Enter") commitTitle();
                if (event.key === "Escape") {
                  setTitleDraft(node.title);
                  setEditingTitle(false);
                }
              }}
              onClick={event => event.stopPropagation()}
            />
          ) : (
            <h3
              title={`${node.title} (${copy.doubleClickRename})`}
              onDoubleClick={event => {
                event.stopPropagation();
                setTitleDraft(node.title);
                setEditingTitle(true);
              }}
            >
              {node.title}
            </h3>
          )}
          <span className="canvas-webgame-framework-badge" data-framework={framework}>
            {frameworkLabel}
          </span>
          {isPreviewActive && (
            <span className="canvas-webgame-active-badge" data-testid="canvas-webgame-active-badge">
              {copy.inPreview}
            </span>
          )}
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

        {running && (
          <div className="canvas-running-strip" role="status">
            <span className="canvas-running-dot" aria-hidden="true" />
            <span className="canvas-running-text">
              {streamPreview ? `${copy.generating} (${streamPreview.length} chars)` : copy.generating}
            </span>
          </div>
        )}

        <div className="canvas-webgame-body">
          <p className="canvas-webgame-summary" data-linked={hasLinkedData}>
            {summaryText}
          </p>

          {node.exportPath?.trim() && (
            <div className="canvas-webgame-export-pill" title={node.exportPath}>
              <IconFileCode className="canvas-glyph-xs" aria-hidden="true" />
              <span>{node.exportPath}</span>
            </div>
          )}

          <button
            type="button"
            className="canvas-webgame-play-btn nodrag nopan nokey"
            data-testid="canvas-webgame-play"
            onClick={event => {
              event.stopPropagation();
              onOpenPreview?.(node.id);
            }}
          >
            <PlayIcon className="canvas-glyph-sm" />
            <span>{copy.playInPreview}</span>
          </button>
        </div>

        <div className="canvas-card-actions canvas-webgame-footer" onDoubleClick={event => event.stopPropagation()}>
          <div className="canvas-webgame-footer-left">
            <button
              type="button"
              className="canvas-card-mini nodrag nopan nokey"
              data-testid="canvas-webgame-code"
              title={copy.codeTitle}
              onClick={event => { event.stopPropagation(); onEditCode(node.id); }}
            >
              <IconCode className="canvas-glyph-sm" aria-hidden="true" />
              <span>{copy.code}</span>
            </button>
            <button
              type="button"
              className="canvas-card-mini nodrag nopan nokey"
              data-testid="canvas-webgame-export"
              title={canImportFiles ? copy.exportProjectTitle : copy.exportHtmlTitle}
              onClick={event => { event.stopPropagation(); onExport(node.id); }}
            >
              <IconSave className="canvas-glyph-sm" aria-hidden="true" />
              <span>{copy.export}</span>
            </button>
            <button
              type="button"
              className="canvas-icon-button nodrag nopan nokey"
              aria-label={copy.regenerate}
              title={node.prompt?.trim() ? copy.regenerate : copy.regenerateHint}
              disabled={running || !node.prompt?.trim()}
              onClick={event => { event.stopPropagation(); onRun(node.id); }}
            >
              <IconRefresh className="canvas-glyph" aria-hidden="true" />
            </button>
          </div>

          <button
            type="button"
            className="canvas-card-primary canvas-webgame-chat-btn nodrag nopan nokey"
            onClick={event => { event.stopPropagation(); onDraft(node.id); }}
          >
            <IconChat className="canvas-glyph-sm" aria-hidden="true" />
            <span>{copy.sendToChat}</span>
          </button>
        </div>
      </article>

      <NodePromptBar
        node={node}
        selected={selected}
        upstreamNodes={upstreamNodes}
        config={config}
        language={language}
        hasDownstream={hasDownstream}
        running={running}
        canUndo={canUndo}
        onPromptChange={onPromptChange}
        onModelChange={onModelChange}
        onRun={onRun}
        onAbort={onAbort}
        onCascade={onCascade}
        onUndo={onUndo}
        onExpandPrompt={onExpandPrompt}
      />
    </>
  );
});

export default WebGameNodeCard;
