import { useEffect, useLayoutEffect, useRef, useState, type Ref } from "react";
import type { CapsuleActivityLine, CapsuleModelFeedbackItem } from "../lib/capsuleModelFeedback";
import type { CapsuleExecutionItem } from "../lib/capsuleExecutionHistory";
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
  feedback,
  language,
  announce,
  compact,
}: {
  line: CapsuleActivityLine;
  feedback?: CapsuleModelFeedbackItem;
  language: Language;
  announce?: boolean;
  compact?: boolean;
}) {
  const action = (
    <>
      {line.title}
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
        aria-live={announce ? "polite" : undefined}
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
  executionHistory,
  activity,
}: {
  dialogRef: Ref<HTMLDivElement>;
  closeRef: Ref<HTMLButtonElement>;
  onClose: () => void;
  language: Language;
  history: readonly CapsuleModelFeedbackItem[];
  executionHistory: readonly CapsuleExecutionItem[];
  activity?: CapsuleActivityLine;
}) {
  const listRef = useRef<HTMLOListElement>(null);
  const [showExecution, setShowExecution] = useState(false);
  const feedbackTitle = language === "zh" ? "模型反馈历史" : "Model feedback history";
  const executionTitle = language === "zh" ? "执行记录" : "Execution log";
  const latestExecution = executionHistory[executionHistory.length - 1];
  const latestFeedback = history[history.length - 1];
  useLayoutEffect(() => {
    if (showExecution) return;
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [showExecution, history.length, latestFeedback?.key, latestFeedback?.content, latestFeedback?.streaming]);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (showExecution && list) list.scrollTop = list.scrollHeight;
  }, [showExecution, latestExecution?.key, latestExecution?.at]);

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
      data-runtime-surface="run-status"
      role="dialog"
      aria-modal="false"
      aria-labelledby="run-status-popover-title"
      className="pointer-events-auto mb-3 flex w-full min-w-0 max-w-xl shrink-0 flex-col rounded-2xl border border-[var(--surface-border)] bg-[var(--surface-2)] p-3.5 text-left text-xs text-[var(--surface-text)] shadow-xl"
    >
      <div className="mb-3 flex shrink-0 items-center justify-between gap-2">
        <h2 id="run-status-popover-title" aria-label={showExecution ? executionTitle : feedbackTitle}
          className="capsule-title flex min-w-0 flex-wrap gap-1">
          {[feedbackTitle, executionTitle].map((label, i) => {
            const selected = showExecution === (i === 1);
            return <button
              key={label} type="button" aria-pressed={selected} aria-label={label}
              onClick={() => setShowExecution(i === 1)}
              className={`flex items-center gap-1.5 rounded-lg px-2 py-1.5 focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${selected
                ? "bg-[var(--surface-3)] text-[var(--surface-text-strong)]"
                : "font-normal text-[var(--surface-text-muted)] hover:text-[var(--surface-text)]"}`}
            >
              {label}
              <span aria-hidden="true" className="text-[10px] tabular-nums text-[var(--surface-text-muted)]">
                {i ? executionHistory.length : history.length}
              </span>
            </button>;
          })}
        </h2>
        <button
          ref={closeRef}
          type="button"
          onClick={onClose}
          aria-label={showExecution ? (language === "zh" ? "关闭执行记录" : "Close execution log")
            : (language === "zh" ? "关闭模型反馈历史" : "Close model feedback history")}
          className="rounded-[9px] p-1.5 text-[var(--surface-text-muted)] hover:bg-[var(--surface-3)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
        >
          <IconClose className="h-4 w-4" />
        </button>
      </div>
      {activity && <div data-testid="capsule-plan-activity-details" className="mb-3 border-b border-[var(--surface-border-soft)] pb-2">
        <CapsuleActivityText line={activity} language={language} />
      </div>}
      {showExecution && executionHistory.length > 0 && (
        <dl data-testid="capsule-execution-summary" className="mb-1 flex flex-wrap gap-x-4 gap-y-1 border-b border-[var(--surface-border-soft)] px-1 pb-2 text-[11px]">
          {([
            ["write", language === "zh" ? "写入" : "Writes"],
            ["retry", language === "zh" ? "重试" : "Retries"],
            ["validation", language === "zh" ? "检查" : "Checks"],
            ["blocked", language === "zh" ? "受阻" : "Blocked"],
          ] as const).map(([kind, label]) => (
            <div key={kind} className="flex items-baseline gap-1.5">
              <dt className="text-[var(--surface-text-muted)]">{label}</dt>
              <dd className="font-medium tabular-nums">{executionHistory.filter(item => item.kind === kind).length}</dd>
            </div>
          ))}
        </dl>
      )}
      {showExecution ? (
        <ol ref={listRef} data-testid="capsule-execution-history" aria-label={executionTitle}
          className="min-h-0 max-h-[min(18rem,calc(var(--capsule-available-height)*0.42))] overflow-y-auto overflow-x-hidden overscroll-contain divide-y divide-[var(--surface-border-soft)] pr-1">
          {executionHistory.map(row => (
            <li key={row.key} data-kind={row.kind} className="flex min-w-0 items-baseline gap-3 px-1 py-2">
              <time dateTime={new Date(row.at).toISOString()} className="shrink-0 text-[10px] tabular-nums text-[var(--surface-text-muted)]">
                {timeFormat.format(row.at)}
              </time>
              <div className="min-w-0 leading-5 [overflow-wrap:anywhere]">
                <div className="text-[var(--surface-text-strong)]">{row.title}</div>
                {row.detail && <div className="text-[11px] text-[var(--surface-text-muted)]">{row.detail}</div>}
              </div>
            </li>
          ))}
          {!executionHistory.length && <li className="px-1 py-3 text-[var(--surface-text-muted)]">
            {language === "zh" ? "当前轮次暂无执行记录" : "No execution events in this turn yet"}
          </li>}
        </ol>
      ) : history.length ? (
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
