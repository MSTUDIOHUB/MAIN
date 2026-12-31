import { memo, useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { CanvasAnswerTarget, CanvasValidationVisual } from "../lib/canvasAnswer";
import type { TurnValidationVisuals } from "../lib/chat/turnValidationVisuals";
import type { UserContextItem } from "../lib/userContextItems";
import {
  getValidationVisualSourceDescriptor,
  validationCheckSummary,
  validationVisualCanvasIdentity,
  validationVisualStatusLabel,
  type ValidationVisualFrame,
} from "../lib/validationVisual";
import {
  loadValidationWorkspaceImage,
  peekCachedValidationImage,
} from "../lib/validationVisualImageCache";
import { IconCheck, IconClose, IconColumns, IconEdit, IconExpand, IconGlobe, IconImageIcon, IconTerminal } from "./Icons";
import { lastReviewedFrame } from "./canvas/useValidationReview";
import "./ValidationVisualStrip.css";

interface ValidationVisualStripProps {
  sessionKey?: string;
  turnId?: string;
  frames: readonly ValidationVisualFrame[];
  turnVisuals?: Pick<TurnValidationVisuals, "frames" | "identity">;
  language: "zh" | "en";
  workspace?: string | null;
  activeTarget?: CanvasAnswerTarget | null;
  onPreviewImage: (item: UserContextItem) => void;
  onOpenInCanvas?: (target: CanvasAnswerTarget) => void;
  onRefresh?: (target: CanvasAnswerTarget) => void;
}

export function screenshotAnswer(frames: readonly ValidationVisualFrame[], blockId: string, language: "zh" | "en",
  initialFrameId?: string, initialMode?: CanvasValidationVisual["initialMode"]): CanvasValidationVisual {
  const selected = frames.find(item => item.id === initialFrameId) ?? frames[frames.length - 1];
  return {
    id: blockId, view: "validation_visual", language, initialFrameId: selected.id, initialMode,
    title: frames.length > 1
      ? (language === "zh" ? `验证截图 (${frames.length})` : `Validation Screenshots (${frames.length})`)
      : selected.evidence.title,
    summary: selected.evidence.summary,
    frames: frames.map(({ id, evidence, previewDataUrl, thumbnailDataUrl, modelObservation }) =>
      ({ id, evidence, previewDataUrl, thumbnailDataUrl, modelObservation })),
  };
}

function cardDetails({ source, title, summary, facts, status, target: fullTarget }: ValidationVisualFrame["evidence"]) {
  const target = facts.find(fact => fact.id === "url" || fact.id === "command" || fact.id === "app_name");
  const metrics = facts.filter(fact => fact !== target && fact.id !== "screenshot_path" && fact.id !== "capture_scope");
  const isCheck = source === "browser_evaluate" || source === "computer_use";
  const repeated = !summary || summary === title || summary === target?.value ||
    metrics.some(fact => summary === fact.value) ||
    (source === "command_screenshot" && summary === [fullTarget ?? target?.value, facts.find(f => f.id === "file_size")?.value].filter(Boolean).join(" · ")) ||
    (isCheck && (["zh", "en"] as const).some(lang =>
      summary === validationCheckSummary(metrics, lang) || summary === validationVisualStatusLabel(status, lang)));
  return {
    target: target?.value !== title ? target : undefined,
    summary: repeated ? undefined : summary,
    metrics,
  };
}

const ValidationVisualStrip = memo(function ValidationVisualStrip({
  sessionKey,
  turnId,
  frames,
  turnVisuals,
  language,
  workspace,
  activeTarget,
  onPreviewImage,
  onOpenInCanvas,
  onRefresh,
}: ValidationVisualStripProps) {
  const zh = language === "zh";
  const latestFrameId = frames[frames.length - 1]?.id ?? "";
  const canvasFrames = turnVisuals?.frames ?? frames;
  const { messageId, blockId } = turnVisuals?.identity ?? validationVisualCanvasIdentity(turnId, frames);
  const review = activeTarget?.answer.view === "validation_visual" && activeTarget.source.sessionKey === sessionKey &&
    activeTarget.source.turnId === turnId && activeTarget.source.messageId === messageId ? activeTarget.answer : undefined;
  const openingFrame = review?.initialFrameId ?? canvasFrames[canvasFrames.length - 1]?.id;
  const isActiveInCanvas = !!review && frames.some(frame => frame.id === openingFrame);
  const [selectedFrameId, setSelectedFrameId] = useState<string>();

  useLayoutEffect(() => {
    if (review || !sessionKey) return;
    const reviewed = lastReviewedFrame(sessionKey, turnId);
    if (frames.some(frame => frame.id === reviewed)) setSelectedFrameId(reviewed);
  }, [sessionKey, turnId, review]);

  // Only the opening card refreshes the shared review, including later commands.
  useEffect(() => {
    if (!onRefresh || !isActiveInCanvas || !activeTarget || !review) return;
    if (!canvasFrames.length || canvasFrames.length < review.frames.length) return;
    if (review.id === blockId && canvasFrames.every((frame, i) => frame.evidence.id === review.frames[i]?.evidence.id &&
      frame.modelObservation === review.frames[i]?.modelObservation)) return;
    onRefresh({ source: activeTarget.source, answer: screenshotAnswer(canvasFrames, blockId, language, review.initialFrameId, review.initialMode) });
  }, [activeTarget, review, isActiveInCanvas, canvasFrames, blockId, language, onRefresh]);

  const activeIndex = useMemo(() => {
    const idx = frames.findIndex((frame) => frame.id === (selectedFrameId ?? latestFrameId));
    return idx >= 0 ? idx : frames.length - 1;
  }, [frames, selectedFrameId, latestFrameId]);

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
      const cached = peekCachedValidationImage(workspace, path, frame.evidence.imageDigest);
      if (cached?.status === "ready") {
        setLazyUrls((prev) => (prev[frame.id] === cached.dataUrl ? prev : { ...prev, [frame.id]: cached.dataUrl }));
        continue;
      }
      void loadValidationWorkspaceImage(workspace, path, frame.evidence.imageDigest).then((result) => {
        if (!active || result.status !== "ready") return;
        setLazyUrls((prev) => (prev[frame.id] === result.dataUrl ? prev : { ...prev, [frame.id]: result.dataUrl }));
      });
    }
    return () => { active = false; };
  }, [frames, workspace]);

  if (!activeFrame) return null;

  const descriptor = getValidationVisualSourceDescriptor(activeFrame.evidence.source);
  const statusText = validationVisualStatusLabel(activeFrame.evidence.status, language);
  const isSingleUnity = frames.length === 1 && activeFrame.evidence.source === "unity_game_view";

  const displaySrc = activeFrame.previewDataUrl || lazyUrls[activeFrame.id] || activeFrame.thumbnailDataUrl;
  const previewLabel = isSingleUnity
    ? descriptor.label[language]
    : activeFrame.evidence.title || descriptor.label[language];
  const previewAriaLabel = zh ? `预览 ${previewLabel}` : `Preview ${previewLabel}`;
  const open = (mode: "single" | "compare") => {
    if (sessionKey) onOpenInCanvas?.({
      source: { sessionKey, turnId, messageId },
      answer: screenshotAnswer(canvasFrames, blockId, language, activeFrame.id, mode),
    });
  };

  const { target, summary, metrics } = cardDetails(activeFrame.evidence);
  const SourceIcon = descriptor.kind === "browser_evaluate" ? IconGlobe
    : descriptor.kind === "command_screenshot" ? IconTerminal : IconImageIcon;
  const StatusIcon = activeFrame.evidence.status === "passed" ? IconCheck
    : activeFrame.evidence.status === "failed" ? IconClose : IconImageIcon;

  const handleOpenLightbox = () => {
    const baseItem: UserContextItem = activeFrame.image ?? {
      id: activeFrame.id,
      kind: "image",
      label: previewLabel,
      path: activeFrame.evidence.screenshotPath,
      status: "ready",
    };
    if (displaySrc) {
      onPreviewImage({ ...baseItem, label: previewLabel, previewDataUrl: displaySrc });
    }
    if (!activeFrame.previewDataUrl && activeFrame.evidence.screenshotPath && workspace) {
      void loadValidationWorkspaceImage(workspace, activeFrame.evidence.screenshotPath, activeFrame.evidence.imageDigest).then((result) => {
        if (result.status !== "ready") return;
        setLazyUrls((prev) => (prev[activeFrame.id] === result.dataUrl ? prev : { ...prev, [activeFrame.id]: result.dataUrl }));
        onPreviewImage({ ...baseItem, label: previewLabel, previewDataUrl: result.dataUrl });
      });
    }
  };

  return (
    <article
      className="validation-visual-card chat-canvas-card capsule-panel"
      data-testid={isSingleUnity ? "validation-visual-unity-card" : "validation-visual-capture"}
      data-visual-source={activeFrame.evidence.source}
      data-visual-status={activeFrame.evidence.status}
      data-visual-frame-id={frames.length === 1 ? activeFrame.id : undefined}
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
              <>
                <img alt={previewLabel} src={displaySrc} loading="lazy" className="validation-visual-preview-img" />
                <IconExpand className="validation-visual-expand" aria-hidden="true" />
              </>
            ) : (
              <span className="validation-visual-preview-empty">
                {zh ? "原图已清理，暂无本地缩略图" : "Screenshot file cleared"}
              </span>
            )}
          </button>
        </figure>

        <div className="validation-visual-details">
          <header className="validation-visual-meta">
            <span className="validation-visual-source">
              <SourceIcon className="size-4" aria-hidden="true" />
              {descriptor.badgeLabel[language]}
            </span>
            {frames.length > 1 && <span className="validation-visual-count">{activeIndex + 1} / {frames.length}</span>}
            <span className="validation-visual-status" data-status={activeFrame.evidence.status}>
              <StatusIcon className="size-3.5" aria-hidden="true" />
              {statusText}
            </span>
          </header>

          <div className="validation-visual-description">
            <h4 className="validation-visual-title">{activeFrame.evidence.title}</h4>
            {target && <p className="validation-visual-target" title={target.value}>
              <span className="sr-only">{target.label} </span>{target.value}
            </p>}
            {summary && <p className="validation-visual-summary">{summary}</p>}
          </div>

          {(metrics.length > 0 || onOpenInCanvas) && (
            <footer className="validation-visual-footer capsule-actions">
              {metrics.length > 0 && (
                <ul className="validation-visual-facts">
                  {metrics.map(fact => (
                    <li key={fact.id} data-tone={fact.tone}>
                      {fact.label} <strong>{fact.value}</strong>
                    </li>
                  ))}
                </ul>
              )}
              {onOpenInCanvas && (
                <div className="capsule-pair">
                  <button type="button" className="validation-visual-open-btn"
                    data-testid="open-validation-visual-canvas" data-block-id={blockId}
                    data-active={isActiveInCanvas || undefined} onClick={() => open("single")}>
                    <IconEdit className="size-4" aria-hidden="true" />
                    <span>{zh ? "查看与批注" : "View & annotate"}</span>
                  </button>
                  {canvasFrames.length > 1 && <button type="button" data-testid="compare-validation-visual-canvas"
                    title={zh ? "对比本轮任意两张截图" : "Compare any two screenshots from this turn"}
                    data-block-id={blockId} onClick={() => open("compare")}>
                    <IconColumns className="size-4" aria-hidden="true" />
                    <span>{zh ? "并排对比" : "Compare"}</span>
                  </button>}
                </div>
              )}
            </footer>
          )}
        </div>
      </div>

      {frames.length > 1 && (
        <div
          className="validation-visual-filmstrip"
          role="group"
          aria-label={zh ? "本组验证截图列表" : "Validation screenshots in this group"}
        >
          {frames.map((frame, index) => {
            const thumbSrc = frame.thumbnailDataUrl || frame.previewDataUrl || lazyUrls[frame.id];
            const isSelected = frame.id === activeFrame.id;
            const frameDescriptor = getValidationVisualSourceDescriptor(frame.evidence.source);
            const thumbTitle = frame.evidence.title || frameDescriptor.badgeLabel[language];
            const thumbStatus = validationVisualStatusLabel(frame.evidence.status, language);
            return (
              <button
                key={frame.id}
                type="button"
                className="validation-visual-thumb-btn"
                data-testid="validation-visual-filmstrip-item"
                data-visual-frame-id={frame.id}
                aria-pressed={isSelected}
                aria-label={`${zh ? `第 ${index + 1} 张` : `Frame ${index + 1}`} · ${thumbTitle} · ${thumbStatus}`}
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
                  <span className="validation-visual-thumb-status" data-status={frame.evidence.status}>
                    #{index + 1} {thumbStatus}
                  </span>
                  <span className="validation-visual-thumb-label" title={thumbTitle}>{thumbTitle}</span>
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
