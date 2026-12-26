import { useEffect, useMemo, useRef, useState } from "react";
import { IconClose, IconImageIcon } from "../../src/components/Icons";
import {
  getValidationVisualSourceDescriptor,
  validationVisualStatusLabel,
} from "../../src/lib/validationVisual";
import type { RemoteTaskBlock, RemoteValidationVisual } from "./protocol";

interface RemoteValidationVisualCardProps {
  blocks: RemoteTaskBlock[];
  language: "zh" | "en";
  onOpenFile?: (path: string) => void;
}

function fallbackVisual(block: RemoteTaskBlock, language: "zh" | "en"): RemoteValidationVisual {
  const isUnity = block.variant === "unity_game_view_capture";
  const source = isUnity ? "unity_game_view" : "browser_evaluate";
  const descriptor = getValidationVisualSourceDescriptor(source);
  return {
    id: String(block.id),
    source,
    status: "captured",
    title: block.content?.trim() || descriptor.label[language],
  };
}

export function RemoteValidationVisualCard({
  blocks,
  language,
  onOpenFile,
}: RemoteValidationVisualCardProps) {
  const zh = language === "zh";
  const entries = useMemo(
    () => blocks.map((block) => ({
      block,
      visual: block.validationVisual ?? fallbackVisual(block, language),
    })),
    [blocks, language],
  );
  const latestId = entries[entries.length - 1]?.visual.id ?? "";
  const [selectedId, setSelectedId] = useState(latestId);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    setSelectedId((current) =>
      entries.some((entry) => entry.visual.id === current) ? current : latestId,
    );
  }, [entries, latestId]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (lightboxOpen && !dialog.open) {
      dialog.showModal();
    } else if (!lightboxOpen && dialog.open) {
      dialog.close();
    }
  }, [lightboxOpen]);

  const activeIndex = useMemo(() => {
    const idx = entries.findIndex((entry) => entry.visual.id === selectedId);
    return idx >= 0 ? idx : entries.length - 1;
  }, [entries, selectedId]);
  const active = entries[activeIndex]?.visual;
  if (!active) return null;

  const descriptor = getValidationVisualSourceDescriptor(active.source);
  const statusText = validationVisualStatusLabel(active.status, language);
  const canOpenOriginal = Boolean(active.screenshotPath && onOpenFile);
  const visibleFacts = (active.facts ?? [])
    .filter((fact) => fact.id !== "screenshot_path" && fact.id !== "capture_scope")
    .slice(0, 3);
  const visibleDiagnostics = active.status === "failed" ? (active.diagnostics ?? []).slice(0, 2) : [];

  const handlePreviewClick = () => {
    if (canOpenOriginal && active.screenshotPath) {
      onOpenFile?.(active.screenshotPath);
      return;
    }
    if (active.thumbnailDataUrl) {
      setLightboxOpen(true);
    }
  };

  return (
    <article
      className="visual-card"
      data-testid="remote-validation-visual"
      data-visual-source={active.source}
      data-visual-status={active.status}
    >
      <div className="visual-main">
        <figure className="visual-figure">
          <button
            type="button"
            className="visual-preview-btn"
            aria-label={canOpenOriginal
              ? (zh ? `查看原图：${active.title}` : `View full image: ${active.title}`)
              : (zh ? `预览截图：${active.title}` : `Preview screenshot: ${active.title}`)}
            disabled={!canOpenOriginal && !active.thumbnailDataUrl}
            onClick={handlePreviewClick}
          >
            {active.thumbnailDataUrl ? (
              <img
                src={active.thumbnailDataUrl}
                alt={active.title}
                loading="lazy"
                className="visual-preview-img"
              />
            ) : (
              <span className="visual-preview-empty">
                <IconImageIcon className="icon" />
                {canOpenOriginal
                  ? (zh ? "点击加载工作区原图" : "Tap to load workspace image")
                  : (zh ? "暂无缩略图预览" : "No thumbnail available")}
              </span>
            )}
          </button>
          <figcaption className="visual-caption">{active.title}</figcaption>
        </figure>

        <div className="visual-details">
          <div className="visual-meta">
            <span className="visual-source-pill">
              <IconImageIcon className="icon" />
              {descriptor.badgeLabel[language]}
            </span>
            <span className="visual-status-pill" data-status={active.status}>
              <i className="visual-status-dot" aria-hidden="true" />
              {statusText}
            </span>
            {entries.length > 1 && (
              <span className="visual-count-pill">{activeIndex + 1} / {entries.length}</span>
            )}
          </div>

          <h4 className="visual-title">{active.title}</h4>
          {active.summary && active.summary !== active.title && (
            <p className="visual-summary">{active.summary}</p>
          )}
          {visibleFacts.length > 0 && (
            <ul className="visual-facts">
              {visibleFacts.map((fact) => (
                <li key={fact.id} className="visual-fact" data-tone={fact.tone || "neutral"}>
                  <span>{fact.label}</span>
                  <strong>{fact.value}</strong>
                </li>
              ))}
            </ul>
          )}
          {visibleDiagnostics.length > 0 && (
            <ul className="visual-diagnostics">
              {visibleDiagnostics.map((item, idx) => (
                <li key={idx}>{item}</li>
              ))}
            </ul>
          )}
          {canOpenOriginal && active.screenshotPath && (
            <footer className="visual-footer">
              <button
                type="button"
                className="visual-open-btn"
                data-testid="remote-visual-open-original"
                onClick={() => onOpenFile?.(active.screenshotPath!)}
              >
                <IconImageIcon className="icon" />
                {zh ? "查看原图" : "View full image"}
              </button>
            </footer>
          )}
        </div>
      </div>

      {entries.length > 1 && (
        <div
          className="visual-filmstrip"
          role="group"
          aria-label={zh ? "本回合验证截图列表" : "Validation screenshots in this turn"}
        >
          {entries.map((entry, idx) => {
            const isSelected = entry.visual.id === active.id;
            return (
              <button
                key={entry.visual.id}
                type="button"
                className="visual-thumb-btn"
                data-testid="remote-visual-filmstrip-item"
                aria-pressed={isSelected}
                aria-label={`${zh ? `第 ${idx + 1} 张` : `Frame ${idx + 1}`} · ${entry.visual.title}`}
                onClick={() => setSelectedId(entry.visual.id)}
              >
                {entry.visual.thumbnailDataUrl ? (
                  <img src={entry.visual.thumbnailDataUrl} alt="" loading="lazy" className="visual-thumb-img" />
                ) : (
                  <span className="visual-thumb-placeholder">#{idx + 1}</span>
                )}
                <span className="visual-thumb-meta">
                  <i className="visual-status-dot" data-status={entry.visual.status} aria-hidden="true" />
                  <span>#{idx + 1} {entry.visual.title}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}

      {!canOpenOriginal && active.thumbnailDataUrl && (
        <dialog
          ref={dialogRef}
          className="visual-lightbox"
          aria-label={active.title}
          onClose={() => setLightboxOpen(false)}
          onClick={(event) => {
            if (event.target === dialogRef.current) setLightboxOpen(false);
          }}
        >
          <div className="visual-lightbox-body">
            <button
              type="button"
              className="visual-lightbox-close"
              aria-label={zh ? "关闭预览" : "Close preview"}
              onClick={() => setLightboxOpen(false)}
            >
              <IconClose className="icon" />
            </button>
            <img src={active.thumbnailDataUrl} alt={active.title} className="visual-lightbox-img" />
            <p className="visual-lightbox-caption">{active.title}</p>
          </div>
        </dialog>
      )}
    </article>
  );
}
