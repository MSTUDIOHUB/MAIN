import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import type { CapsuleActivityLine, CapsuleModelFeedbackItem } from "../lib/capsuleModelFeedback";
import { IconClose } from "./Icons";
import { renderCompactMarkdownText } from "./compactMarkdown";

type Language = "zh" | "en";

function WaitingTime({ since, language }: { since: number; language: Language }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [since]);
  const elapsed = Math.max(0, Math.floor((now - since) / 1000));
  return <span className="shrink-0 tabular-nums" aria-hidden="true">· {language === "zh" ? `${elapsed} 秒` : `${elapsed}s`}</span>;
}

export function CapsuleActivityText({
  line,
  activityTitle,
  feedback,
  language,
  announce,
  compact,
}: {
  line: CapsuleActivityLine;
  activityTitle?: ReactNode;
  feedback?: CapsuleModelFeedbackItem;
  language: Language;
  announce?: boolean;
  compact?: boolean;
}) {
  const action = (
    <>
      {activityTitle ?? line.title}
      {line.target && (
        <>
          {" "}
          <code className="rounded bg-[var(--surface-2)] px-1 py-0.5 text-[0.92em]">{line.target}</code>
        </>
      )}
    </>
  );
  const showActionBelow = Boolean(feedback || line.statusTitle);
  const multipleActivities = line.count !== undefined && line.count > 1;
  return (
    <div className="flex min-w-0 flex-col text-left">
      <div
        data-testid={feedback ? "capsule-primary-feedback" : "capsule-primary-status"}
        aria-live={announce && (!activityTitle || showActionBelow) ? "polite" : undefined}
        aria-atomic={announce || undefined}
        className={`min-w-0 whitespace-pre-wrap font-medium [overflow-wrap:anywhere] ${compact && feedback ? "line-clamp-2" : ""}`}
      >
        {feedback ? renderCompactMarkdownText(feedback.content) : line.statusTitle || action}
      </div>
      {(showActionBelow || line.detail || line.waitingSince !== undefined || multipleActivities) && (
        <div
          data-testid="capsule-secondary-activity"
          className="mt-1 flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[0.88em] text-[var(--surface-text-muted)] [overflow-wrap:anywhere]"
        >
          {showActionBelow && <span className="min-w-0">· {action}</span>}
          {line.detail && <span className="min-w-0">· {line.detail}</span>}
          {line.waitingSince !== undefined && <WaitingTime since={line.waitingSince} language={language} />}
          {multipleActivities && (
            <span className="shrink-0">
              · {language === "zh" ? `${line.count} 项活动进行中` : `${line.count} activities in progress`}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export default function CapsuleActivityPopover({
  dialogRef,
  closeRef,
  onClose,
  language,
  history,
  activity,
  liveDetails,
}: {
  dialogRef: Ref<HTMLDivElement>;
  closeRef: Ref<HTMLButtonElement>;
  onClose: () => void;
  language: Language;
  history: readonly CapsuleModelFeedbackItem[];
  activity?: CapsuleActivityLine;
  liveDetails?: ReactNode;
}) {
  const listRef = useRef<HTMLOListElement>(null);
  const feedbackTitle = language === "zh" ? "模型反馈历史" : "Model feedback history";
  const latestFeedback = history[history.length - 1];
  const hasLiveDetails = Boolean(liveDetails);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [history.length, latestFeedback?.key, latestFeedback?.content, latestFeedback?.streaming]);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!hasLiveDetails || !list) return;
    // Expanding the live view reduces the space for history. Keep the last
    // public update in view unless the reader has scrolled away from it.
    let height = list.clientHeight;
    const resize = new ResizeObserver(() => {
      if (list.scrollHeight - list.scrollTop - height <= 3) list.scrollTop = list.scrollHeight;
      height = list.clientHeight;
    });
    resize.observe(list);
    return () => resize.disconnect();
  }, [hasLiveDetails, !!latestFeedback]);

  const timeFormat = new Intl.DateTimeFormat(language === "zh" ? "zh-CN" : "en", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });

  return (
    <div
      ref={dialogRef}
      id="run-status-popover"
      data-testid="effective-progress-popover"
      data-live-details={hasLiveDetails ? "true" : undefined}
      data-runtime-surface="run-status"
      role="dialog"
      aria-modal="false"
      aria-labelledby="run-status-popover-title"
      className="pointer-events-auto mb-3 flex w-full min-w-0 max-w-xl shrink-0 flex-col rounded-2xl border border-[var(--surface-border)] bg-[var(--surface-2)] p-3.5 text-left text-xs text-[var(--surface-text)] shadow-xl"
    >
      <div className="mb-3 flex shrink-0 items-center justify-between gap-2">
        <h2 id="run-status-popover-title" className="capsule-title flex min-w-0 items-center gap-2 px-1">
          {feedbackTitle}
          <span aria-hidden="true" className="text-[11px] font-normal tabular-nums text-[var(--surface-text-muted)]">
            {history.length}
          </span>
        </h2>
        <button
          ref={closeRef}
          type="button"
          onClick={onClose}
          aria-label={language === "zh" ? "关闭模型反馈历史" : "Close model feedback history"}
          className="rounded-[9px] p-1.5 text-[var(--surface-text-muted)] hover:bg-[var(--surface-3)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
        >
          <IconClose className="h-4 w-4" />
        </button>
      </div>
      {activity && <div data-testid="capsule-plan-activity-details" className="mb-3 border-b border-[var(--surface-border-soft)] pb-2">
        <CapsuleActivityText line={activity} language={language} />
      </div>}
      {liveDetails}
      {history.length ? (
        <ol
          ref={listRef}
          data-testid="capsule-feedback-history"
          className="min-h-0 max-h-[min(18rem,calc(var(--capsule-available-height)*0.42))] overflow-y-auto overflow-x-hidden overscroll-contain divide-y divide-[var(--surface-border-soft)] pr-1"
        >
          {history.map((row) => (
            <li
              key={row.key}
              data-testid="capsule-feedback-row"
              data-streaming={row.streaming ? "true" : undefined}
              className="flex min-w-0 flex-col gap-1 px-1 py-2.5"
            >
              {(row.at !== null || row.streaming || row.unverified) && (
                <div className="flex min-w-0 items-center gap-2 text-[10px] text-[var(--surface-text-muted)]">
                  {row.at !== null && (
                    <time dateTime={new Date(row.at).toISOString()} className="shrink-0 tabular-nums">
                      {timeFormat.format(row.at)}
                    </time>
                  )}
                  {row.unverified && <span data-testid="capsule-unverified">{language === "zh" ? "模型反馈 · 未核验" : "Model update · Unverified"}</span>}
                  {row.streaming && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--accent-light)]">
                      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[var(--accent)] motion-safe:animate-pulse" />
                      {language === "zh" ? "实时" : "Live"}
                    </span>
                  )}
                </div>
              )}
              <div className="min-w-0 whitespace-pre-wrap leading-5 text-[var(--surface-text-strong)] [overflow-wrap:anywhere]">
                {renderCompactMarkdownText(row.content)}
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <p data-testid="capsule-feedback-empty" className="px-1 py-3 text-[var(--surface-text-muted)]">
          {language === "zh" ? "当前轮次暂无模型过程反馈" : "No model feedback in this turn yet"}
        </p>
      )}
    </div>
  );
}
