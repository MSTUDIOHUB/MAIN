import { useEffect, useId, useMemo, useState } from "react";
import type { CanvasValidationVisual, CanvasValidationVisualFrame } from "../../lib/canvasAnswer";
import {
  getValidationVisualSourceDescriptor,
  validationVisualStatusLabel,
} from "../../lib/validationVisual";
import {
  loadValidationWorkspaceImage,
  peekCachedValidationImage,
  type ValidationImageLoadResult,
} from "../../lib/validationVisualImageCache";
import { IconColumns, IconEdit, IconImageIcon } from "../Icons";
import MarkdownRenderer from "../MarkdownRenderer";
import CanvasValidationImage, { type FrameAnnotations } from "./CanvasValidationImage";
import "./CanvasValidationVisualView.css";

interface CanvasValidationVisualViewProps {
  answer: CanvasValidationVisual;
  selectedIndex: number;
  onSelectIndex: (index: number) => void;
  language: "zh" | "en";
  workspace?: string;
  onPreviewFile: (path: string, line?: number) => void;
  onResolvedUrlsChange?: (urls: Readonly<Record<string, string>>) => void;
  annotations: ReadonlyMap<string, FrameAnnotations>;
  onAnnotationChange: (frameId: string, draft: FrameAnnotations) => void;
}

type ViewMode = "single" | "compare";

export default function CanvasValidationVisualView({
  answer,
  selectedIndex,
  onSelectIndex,
  language,
  workspace,
  onPreviewFile,
  onResolvedUrlsChange,
  annotations,
  onAnnotationChange,
}: CanvasValidationVisualViewProps) {
  const zh = language === "zh";
  const frames = answer.frames;
  const safeIndex = Math.min(Math.max(0, selectedIndex), Math.max(0, frames.length - 1));
  const activeFrame = frames[safeIndex];
  const [mode, setMode] = useState<ViewMode>("single");
  const [compareLeftIndex, setCompareLeftIndex] = useState<number>(() => Math.max(0, frames.length - 2));
  const [compareRightIndex, setCompareRightIndex] = useState<number>(() => Math.max(0, frames.length - 1));
  const [diskResults, setDiskResults] = useState<Record<string, ValidationImageLoadResult>>({});
  const leftSelectId = useId();
  const rightSelectId = useId();

  useEffect(() => {
    if (frames.length < 2 && mode === "compare") {
      setMode("single");
    }
    setCompareRightIndex((current) => {
      if (mode === "compare" && safeIndex !== compareLeftIndex) return safeIndex;
      return current < frames.length ? current : Math.max(0, frames.length - 1);
    });
    setCompareLeftIndex((current) => (current < frames.length ? current : Math.max(0, frames.length - 2)));
  }, [frames.length, mode, safeIndex, compareLeftIndex]);

  useEffect(() => {
    let active = true;
    const toLoad = frames.filter((frame) => !frame.previewDataUrl && frame.evidence.screenshotPath && workspace);
    if (!toLoad.length) return;
    for (const frame of toLoad) {
      const path = frame.evidence.screenshotPath!;
      const cached = peekCachedValidationImage(workspace, path);
      if (cached) {
        setDiskResults((prev) => (prev[frame.id] === cached ? prev : { ...prev, [frame.id]: cached }));
        continue;
      }
      void loadValidationWorkspaceImage(workspace, path).then((result) => {
        if (!active) return;
        setDiskResults((prev) => ({ ...prev, [frame.id]: result }));
      });
    }
    return () => { active = false; };
  }, [frames, workspace]);

  const resolvedUrls = useMemo(() => {
    const map: Record<string, string> = {};
    for (const frame of frames) {
      const disk = diskResults[frame.id];
      const url = frame.previewDataUrl || (disk?.status === "ready" ? disk.dataUrl : undefined) || frame.thumbnailDataUrl;
      if (url) map[frame.id] = url;
    }
    return map;
  }, [diskResults, frames]);

  useEffect(() => {
    onResolvedUrlsChange?.(resolvedUrls);
  }, [onResolvedUrlsChange, resolvedUrls]);

  if (!activeFrame) return null;

  const resolveFrameImage = (frame: CanvasValidationVisualFrame) => {
    if (frame.previewDataUrl) {
      return { src: frame.previewDataUrl, isFullRes: true, cleaned: false };
    }
    const disk = diskResults[frame.id];
    if (disk?.status === "ready") {
      return { src: disk.dataUrl, isFullRes: true, cleaned: false };
    }
    const cleaned = Boolean(frame.evidence.screenshotPath && disk?.status === "missing");
    if (frame.thumbnailDataUrl) {
      return { src: frame.thumbnailDataUrl, isFullRes: false, cleaned };
    }
    return { src: undefined, isFullRes: false, cleaned };
  };

  const activeMedia = resolveFrameImage(activeFrame);
  const activeDescriptor = getValidationVisualSourceDescriptor(activeFrame.evidence.source);
  const activeStatusLabel = validationVisualStatusLabel(activeFrame.evidence.status, language);
  const leftFrame = frames[Math.min(compareLeftIndex, frames.length - 1)] ?? frames[0];
  const rightFrame = frames[Math.min(compareRightIndex, frames.length - 1)] ?? frames[frames.length - 1];
  const leftMedia = resolveFrameImage(leftFrame);
  const rightMedia = resolveFrameImage(rightFrame);

  function selectCompareRight(index: number) {
    if (index === compareLeftIndex) setCompareLeftIndex(compareRightIndex);
    setCompareRightIndex(index);
    onSelectIndex(index);
  }

  function frameEditor(frame: CanvasValidationVisualFrame, src: string, index: number) {
    return <CanvasValidationImage key={frame.id} src={src} title={frame.evidence.title} language={language}
      draft={annotations.get(frame.id)} onChange={draft => {
        if (index !== safeIndex) onSelectIndex(index);
        onAnnotationChange(frame.id, draft);
      }} />;
  }

  return (
    <div className="canvas-vv-root" data-testid="canvas-validation-visual-view">
      {frames.length > 1 && (
        <div className="canvas-vv-toolbar">
          <div
            className="canvas-vv-strip"
            role="group"
            aria-label={zh ? "选择验证截图帧" : "Select validation frame"}
          >
            {frames.map((frame, index) => {
              const thumb = frame.thumbnailDataUrl || resolvedUrls[frame.id];
              const isSelected = index === safeIndex;
              const count = annotations.get(frame.id)?.items.length ?? 0;
              return (
                <button
                  key={frame.id}
                  type="button"
                  className="canvas-vv-frame-btn"
                  data-testid="canvas-vv-frame-tab"
                  aria-pressed={isSelected}
                  onClick={() => onSelectIndex(index)}
                >
                  {thumb && <img src={thumb} alt="" className="canvas-vv-frame-thumb" />}
                  <span className="canvas-vv-frame-dot" data-status={frame.evidence.status} aria-hidden="true" />
                  <span className="canvas-vv-frame-title">#{index + 1} {frame.evidence.title}</span>
                  {count > 0 && <span className="canvas-vv-note-count" data-testid="canvas-vv-note-count"
                    aria-label={zh ? `${count} 条批注` : `${count} annotations`}>
                    <IconEdit className="size-3" aria-hidden="true" />{count}
                  </span>}
                </button>
              );
            })}
          </div>

          <div className="canvas-vv-mode-toggle" role="group" aria-label={zh ? "显示模式" : "View mode"}>
            <button
              type="button"
              data-testid="canvas-vv-mode-single"
              aria-pressed={mode === "single"}
              onClick={() => setMode("single")}
            >
              <IconImageIcon className="size-3.5" aria-hidden="true" />
              <span>{zh ? "单图" : "Single"}</span>
            </button>
            <button
              type="button"
              data-testid="canvas-vv-mode-compare"
              aria-pressed={mode === "compare"}
              onClick={() => setMode("compare")}
            >
              <IconColumns className="size-3.5" aria-hidden="true" />
              <span>{zh ? "并排对比" : "Compare"}</span>
            </button>
          </div>
        </div>
      )}

      {mode === "compare" && frames.length >= 2 ? (
        <div className="canvas-vv-compare-grid" data-testid="canvas-vv-compare-grid">
          {[
            {
              key: "left",
              selectId: leftSelectId,
              label: zh ? "基准帧" : "Before",
              frame: leftFrame,
              media: leftMedia,
              value: compareLeftIndex,
              onChange: (index: number) => {
                if (index === compareRightIndex) setCompareRightIndex(compareLeftIndex);
                setCompareLeftIndex(index);
                onSelectIndex(index);
              },
            },
            {
              key: "right",
              selectId: rightSelectId,
              label: zh ? "对照帧" : "After",
              frame: rightFrame,
              media: rightMedia,
              value: compareRightIndex,
              onChange: selectCompareRight,
            },
          ].map((pane) => {
            const paneStatus = validationVisualStatusLabel(pane.frame.evidence.status, language);
            return (
              <section key={pane.key} className="canvas-vv-compare-pane" aria-labelledby={pane.selectId + "-label"}
                data-current={pane.value === safeIndex || undefined}
                data-testid={`canvas-vv-compare-${pane.key}`}>
                <div className="canvas-vv-compare-head">
                  <label id={pane.selectId + "-label"} htmlFor={pane.selectId}>{pane.label}</label>
                  <select
                    id={pane.selectId}
                    value={pane.value}
                    onChange={(event) => pane.onChange(Number(event.target.value))}
                  >
                    {frames.map((item, idx) => (
                      <option key={item.id} value={idx}>
                        #{idx + 1} · {item.evidence.title} ({validationVisualStatusLabel(item.evidence.status, language)})
                      </option>
                    ))}
                  </select>
                  <span className="canvas-vv-status" data-status={pane.frame.evidence.status}>
                    {paneStatus}
                  </span>
                </div>
                {pane.media.src ? frameEditor(pane.frame, pane.media.src, pane.value) : (
                  <div className="canvas-vv-compare-media">
                    <span className="canvas-vv-empty">
                      {zh ? "原图已清理，暂无缩略图" : "Image unavailable"}
                    </span>
                  </div>
                )}
                {(pane.frame.evidence.summary || pane.frame.evidence.diagnostics?.length) && (
                  <div className="canvas-vv-compare-summary">
                    {pane.frame.evidence.summary && <span>{pane.frame.evidence.summary}</span>}
                    {pane.frame.evidence.diagnostics && pane.frame.evidence.diagnostics.length > 0 && (
                      <ul className="canvas-vv-compare-diag">
                        {pane.frame.evidence.diagnostics.slice(0, 2).map((item, idx) => (
                          <li key={idx}>{item}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      ) : (
        <div className="canvas-vv-body" data-mode="single">
          <div className="canvas-vv-stage">
            <div className="canvas-vv-stage-bar">
              <span className="canvas-vv-resolution-badge">
                <IconImageIcon className="size-3.5" aria-hidden="true" />
                <span>
                  {activeMedia.isFullRes
                    ? (zh ? "原图分辨率" : "Full resolution")
                    : activeMedia.cleaned
                      ? (zh ? "原图已清理 · 当前显示历史缩略图" : "Source cleared · showing saved thumbnail")
                      : (zh ? "历史缩略图" : "Saved thumbnail")}
                </span>
              </span>
              {activeFrame.evidence.dimensions && (
                <span>{activeFrame.evidence.dimensions.width} × {activeFrame.evidence.dimensions.height}</span>
              )}
            </div>

            {activeMedia.src ? frameEditor(activeFrame, activeMedia.src, safeIndex) : (
              <div className="canvas-vv-viewport">
                <p className="canvas-vv-empty">
                  {zh ? "原始截图文件已清理，且此历史记录未保存缩略图。" : "The temporary screenshot file was cleared and no thumbnail is stored."}
                </p>
              </div>
            )}
          </div>

          <aside className="canvas-vv-inspector" aria-label={zh ? "验证详情" : "Validation details"}>
            <section className="canvas-vv-panel" data-testid="canvas-vv-receipt-panel">
              <div className="canvas-vv-panel-head">
                <h3>{zh ? "客观验证回执" : "Objective Receipt"}</h3>
                <span className="canvas-vv-status" data-status={activeFrame.evidence.status}>
                  {activeStatusLabel}
                </span>
              </div>
              <p className="canvas-vv-panel-note">
                {activeDescriptor.label[language]}
              </p>
              {activeFrame.evidence.summary && (
                <p className="canvas-vv-summary-text">{activeFrame.evidence.summary}</p>
              )}

              {activeFrame.evidence.facts.length > 0 && (
                <dl className="canvas-vv-facts">
                  {activeFrame.evidence.facts.map((fact) => (
                    <div key={fact.id} className="canvas-vv-fact-row" data-tone={fact.tone || "neutral"}>
                      <dt>{fact.label}</dt>
                      <dd>
                        {fact.id === "screenshot_path" && workspace ? (
                          <button
                            type="button"
                            className="canvas-vv-path-link"
                            onClick={() => onPreviewFile(fact.value)}
                          >
                            {fact.value}
                          </button>
                        ) : (
                          fact.value
                        )}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}

              {activeFrame.evidence.diagnostics && activeFrame.evidence.diagnostics.length > 0 && (
                <div>
                  <p className="canvas-vv-panel-note">{zh ? "客观诊断" : "Diagnostics"}</p>
                  <ul className="canvas-vv-diagnostics">
                    {activeFrame.evidence.diagnostics.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}
            </section>

            {activeFrame.modelObservation && (
              <section className="canvas-vv-panel" data-testid="canvas-vv-observation-panel">
                <div className="canvas-vv-panel-head">
                  <h3>{zh ? "模型观察说明" : "Model Observation"}</h3>
                </div>
                <p className="canvas-vv-panel-note">
                  {zh ? "来自本回合助手回复，与上方客观回执分开展示" : "From this turn's assistant reply, shown separately from runtime receipts"}
                </p>
                <div className="canvas-vv-observation">
                  <MarkdownRenderer content={activeFrame.modelObservation} presentation="observation" baseFontSize={12.5} />
                </div>
              </section>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
