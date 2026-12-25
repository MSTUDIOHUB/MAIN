import { memo, useEffect, useMemo, useState } from "react";
import type { UserContextItem } from "../lib/userContextItems";
import {
  getValidationVisualSourceDescriptor,
  validationVisualCanvasIdentity,
  validationVisualStatusLabel,
  type ValidationVisualFrame,
} from "../lib/validationVisual";
import {
  loadValidationWorkspaceImage,
  peekCachedValidationImage,
} from "../lib/validationVisualImageCache";
import { IconArrowRight, IconCanvas, IconImageIcon } from "./Icons";
import "./ValidationVisualStrip.css";

interface ValidationVisualStripProps {
  turnId?: string;
  frames: readonly ValidationVisualFrame[];
  language: "zh" | "en";
  workspace?: string | null;
  activeCanvasBlockId?: string;
  onPreviewImage: (item: UserContextItem) => void;
  onOpenInCanvas?: (selectedFrameId: string) => void;
}

const COMPACT_FACT_LIMIT = 3;

const ValidationVisualStrip = memo(function ValidationVisualStrip({
  turnId,
  frames,
  language,
  workspace,
  activeCanvasBlockId,
  onPreviewImage,
  onOpenInCanvas,
}: ValidationVisualStripProps) {
  const zh = language === "zh";
  const latestFrameId = frames[frames.length - 1]?.id ?? "";
  const [selectedFrameId, setSelectedFrameId] = useState<string>(latestFrameId);

  useEffect(() => {
    setSelectedFrameId((current) =>
      frames.some((frame) => frame.id === current) ? current : latestFrameId,
    );
  }, [frames, latestFrameId]);

  const activeIndex = useMemo(() => {
    const idx = frames.findIndex((frame) => frame.id === selectedFrameId);
    return idx >= 0 ? idx : frames.length - 1;
  }, [frames, selectedFrameId]);

  const activeFrame = frames[activeIndex];
  const [lazyUrls, setLazyUrls] = useState<Record<string, string>>({});

  useEffect(() => {
    let active = true;
    const targets = frames.filter((frame) =>
      !frame.previewDataUrl && !frame.thumbnailDataUrl && frame.evidence.screenshotPath && workspace,
    );
    if (!targets.length) return;
    for (const frame of targets) {
      const path = frame.evidence.screenshotPath!;
      const cached = peekCachedValidationImage(workspace, path);
      if (cached?.status === "ready") {
        setLazyUrls((prev) => (prev[frame.id] === cached.dataUrl ? prev : { ...prev, [frame.id]: cached.dataUrl }));
        continue;
      }
      void loadValidationWorkspaceImage(workspace, path).then((result) => {
        if (!active || result.status !== "ready") return;
        setLazyUrls((prev) => (prev[frame.id] === result.dataUrl ? prev : { ...prev, [frame.id]: result.dataUrl }));
      });
    }
    return () => { active = false; };
  }, [frames, workspace]);

  if (!activeFrame) return null;

  const descriptor = getValidationVisualSourceDescriptor(activeFrame.evidence.source);
  const statusText = validationVisualStatusLabel(activeFrame.evidence.status, language);
  const { messageId, blockId } = validationVisualCanvasIdentity(turnId, frames);
  const isActiveInCanvas = Boolean(activeCanvasBlockId && activeCanvasBlockId === blockId);
  const isSingleUnity = frames.length === 1 && activeFrame.evidence.source === "unity_game_view";

  const displaySrc = activeFrame.thumbnailDataUrl || activeFrame.previewDataUrl || lazyUrls[activeFrame.id];
  const immediatePreviewSrc = activeFrame.previewDataUrl || lazyUrls[activeFrame.id] || activeFrame.thumbnailDataUrl;
  const previewLabel = isSingleUnity
    ? descriptor.label[language]
    : activeFrame.evidence.title || descriptor.label[language];
  const previewAriaLabel = zh ? `预览 ${previewLabel}` : `Preview ${previewLabel}`;
  const openCanvasLabel = isActiveInCanvas
    ? (zh ? "正在画布中查看" : "Viewing in Canvas")
    : frames.length > 1
      ? (zh ? `在画布中对比 (${frames.length})` : `Compare in Canvas (${frames.length})`)
      : (zh ? "在画布中查看" : "View in Canvas");

  const visibleFacts = activeFrame.evidence.facts
    .filter((fact) => fact.id !== "screenshot_path" && fact.id !== "capture_scope")
    .slice(0, COMPACT_FACT_LIMIT);

  const handleOpenLightbox = () => {
    const baseItem: UserContextItem = activeFrame.image ?? {
      id: activeFrame.id,
      kind: "image",
      label: previewLabel,
      path: activeFrame.evidence.screenshotPath,
      status: "ready",
    };
    if (immediatePreviewSrc) {
      onPreviewImage({ ...baseItem, label: previewLabel, previewDataUrl: immediatePreviewSrc });
    }
    if (!activeFrame.previewDataUrl && activeFrame.evidence.screenshotPath && workspace) {
      void loadValidationWorkspaceImage(workspace, activeFrame.evidence.screenshotPath).then((result) => {
        if (result.status !== "ready") return;
        setLazyUrls((prev) => (prev[activeFrame.id] === result.dataUrl ? prev : { ...prev, [activeFrame.id]: result.dataUrl }));
        onPreviewImage({ ...baseItem, label: previewLabel, previewDataUrl: result.dataUrl });
      });
    }
  };

  return (
    <article
      className="validation-visual-card"
      data-testid={isSingleUnity ? "validation-visual-unity-card" : "validation-visual-capture"}
      data-visual-source={activeFrame.evidence.source}
      data-visual-status={activeFrame.evidence.status}
      data-message-id={messageId}
      data-active={isActiveInCanvas || undefined}
    >
      <div className="validation-visual-main">
        <figure
          className="validation-visual-figure"
          data-testid={isSingleUnity ? "unity-game-view-capture" : "validation-visual-figure"}
        >
          <button
            type="button"
            className="validation-visual-preview-btn"
            aria-label={previewAriaLabel}
            onClick={handleOpenLightbox}
            disabled={!displaySrc}
          >
            {displaySrc ? (
              <img
                alt={previewLabel}
                src={displaySrc}
                loading="lazy"
                className="validation-visual-preview-img"
              />
            ) : (
              <span className="validation-visual-preview-empty">
                {zh ? "原图已清理，暂无本地缩略图" : "Screenshot file cleared"}
              </span>
            )}
          </button>
          <figcaption
            className={isSingleUnity ? "validation-visual-caption" : "sr-only"}
            title={previewLabel}
          >
            {previewLabel}
          </figcaption>
        </figure>

        <div className="validation-visual-details">
          <div className="validation-visual-meta">
            <span className="validation-visual-source-pill">
              <IconImageIcon className="size-3.5" aria-hidden="true" />
              {descriptor.badgeLabel[language]}
            </span>
            <span className="validation-visual-status-pill" data-status={activeFrame.evidence.status}>
              <span className="validation-visual-status-dot" aria-hidden="true" />
              {statusText}
            </span>
            {frames.length > 1 && (
              <span className="validation-visual-count-pill">
                {activeIndex + 1} / {frames.length}
              </span>
            )}
          </div>

          <h4 className="validation-visual-title">{activeFrame.evidence.title}</h4>

          {activeFrame.evidence.summary && activeFrame.evidence.summary !== activeFrame.evidence.title && (
            <p className="validation-visual-summary">{activeFrame.evidence.summary}</p>
          )}

          {visibleFacts.length > 0 && (
            <ul className="validation-visual-facts">
              {visibleFacts.map((fact) => (
                <li key={fact.id} className="validation-visual-fact" data-tone={fact.tone || "neutral"}>
                  <span className="validation-visual-fact-label">{fact.label}</span>
                  <span className="validation-visual-fact-value" title={fact.value}>{fact.value}</span>
                </li>
              ))}
            </ul>
          )}

          {onOpenInCanvas && (
            <footer className="validation-visual-footer">
              <button
                type="button"
                className="validation-visual-open-btn"
                data-testid="open-validation-visual-canvas"
                data-block-id={blockId}
                data-active={isActiveInCanvas || undefined}
                onClick={() => onOpenInCanvas(activeFrame.id)}
              >
                <IconCanvas className="size-3.5" aria-hidden="true" />
                <span>{openCanvasLabel}</span>
                <IconArrowRight className="size-3.5" aria-hidden="true" />
              </button>
            </footer>
          )}
        </div>
      </div>

      {frames.length > 1 && (
        <div
          className="validation-visual-filmstrip"
          role="group"
          aria-label={zh ? "本回合验证截图列表" : "Validation screenshots in this turn"}
        >
          {frames.map((frame, index) => {
            const thumbSrc = frame.thumbnailDataUrl || frame.previewDataUrl || lazyUrls[frame.id];
            const isSelected = frame.id === activeFrame.id;
            const frameDescriptor = getValidationVisualSourceDescriptor(frame.evidence.source);
            const thumbTitle = frame.evidence.title || frameDescriptor.badgeLabel[language];
            return (
              <button
                key={frame.id}
                type="button"
                className="validation-visual-thumb-btn"
                data-testid="validation-visual-filmstrip-item"
                aria-pressed={isSelected}
                aria-label={`${zh ? `第 ${index + 1} 张` : `Frame ${index + 1}`} · ${thumbTitle}`}
                onClick={() => setSelectedFrameId(frame.id)}
              >
                {thumbSrc ? (
                  <img
                    src={thumbSrc}
                    alt=""
                    loading="lazy"
                    className="validation-visual-thumb-img"
                  />
                ) : (
                  <span className="validation-visual-thumb-placeholder">#{index + 1}</span>
                )}
                <span className="validation-visual-thumb-meta">
                  <span className="validation-visual-thumb-dot" data-status={frame.evidence.status} aria-hidden="true" />
                  <span className="validation-visual-thumb-label">#{index + 1} {thumbTitle}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </article>
  );
});

export default ValidationVisualStrip;
