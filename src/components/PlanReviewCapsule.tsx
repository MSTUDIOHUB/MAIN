import { useId, useRef, useState } from "react";
import { IconCheck, IconChevronDown, IconChevronRight, IconEdit, IconEllipsis } from "./Icons";
import type { PlanReviewActionRequest } from "../lib/actionRequest";

const buttonClass = "min-h-8 rounded-md border border-[var(--surface-border)] px-2.5 text-xs font-semibold text-[var(--surface-text-strong)] hover:bg-[var(--surface-3)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] disabled:opacity-50";
const optionClass = "flex min-h-9 w-full items-center gap-2.5 rounded-lg border px-2.5 py-1.5 text-left text-[13px] font-medium text-[var(--surface-text-strong)] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] disabled:opacity-50";

export default function PlanReviewCapsule({ request, language, onOpenReview, onRequestRevision, onReject, onRejectAndDelete }: {
  request: PlanReviewActionRequest;
  language: "zh" | "en";
  onOpenReview: () => void;
  onRequestRevision: (text: string) => Promise<boolean>;
  onReject: () => boolean;
  onRejectAndDelete?: () => Promise<void>;
}) {
  const zh = language === "zh";
  const formId = useId();
  const moreId = useId();
  const moreRef = useRef<HTMLButtonElement>(null);
  const [showMore, setShowMore] = useState(false);
  const busy = useRef(false);
  const [editing, setEditing] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();

  const submitFeedback = async () => {
    const text = feedback.trim();
    if (!text || busy.current) return;
    busy.current = true;
    setPending(true);
    setError(undefined);
    try {
      if (!await onRequestRevision(text)) throw new Error();
      setEditing(false);
      setFeedback("");
    } catch {
      setError(zh ? "意见未提交，请重试。" : "Could not submit feedback. Try again.");
    } finally {
      busy.current = false;
      setPending(false);
    }
  };

  return (
    <div
      data-testid="plan-review-capsule"
      data-action-kind="plan_review"
      data-session-key={request.sessionKey}
      data-turn-id={request.turnId}
      data-run-id={request.runId}
      data-request-id={request.requestId}
      data-plan-revision={request.planRevision}
      data-artifact-hash={request.artifactHash}
      className="w-full text-left text-[var(--surface-text)]"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !showMore) return;
        setShowMore(false);
        moreRef.current?.focus();
      }}
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span data-testid="capsule-status-label" className="px-1 text-sm font-semibold text-[var(--surface-text-strong)]">
          {zh ? "待审批" : "Awaiting approval"}
        </span>
        <button ref={moreRef} type="button" data-testid="plan-review-more" disabled={pending} aria-expanded={showMore} aria-controls={moreId}
          aria-label={zh ? "更多计划操作" : "More plan actions"} title={zh ? "更多计划操作" : "More plan actions"}
          className="grid size-7 shrink-0 place-items-center rounded-md text-[var(--surface-text-muted)] hover:bg-[var(--surface-3)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] disabled:opacity-50"
          onClick={() => setShowMore(value => !value)}>
          <IconEllipsis aria-hidden="true" className="size-4" />
        </button>
      </div>
      <div className="grid gap-1">
        <button type="button" data-testid="plan-review-capsule-approve" disabled={pending || !!feedback.trim()} onClick={onOpenReview}
          className={`${optionClass} border-[var(--surface-border)] bg-[var(--surface-3)] hover:border-[var(--accent)] hover:bg-[var(--accent-subtle)]`}>
          <IconCheck aria-hidden="true" className="size-4 shrink-0 text-[var(--accent)]" />
          <span className="min-w-0 flex-1">{zh ? "审阅并批准" : "Review & approve"}</span>
          <IconChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-[var(--surface-text-muted)]" />
        </button>
        <button type="button" data-testid="plan-adjust-open" aria-expanded={editing} aria-controls={formId} disabled={pending}
          className={`${optionClass} ${editing ? "border-[var(--surface-border)] bg-[var(--surface-3)]" : "border-transparent hover:bg-[var(--surface-3)]"}`}
          onClick={() => { setShowMore(false); setEditing(value => !value); }}>
          <IconEdit aria-hidden="true" className="size-4 shrink-0 text-[var(--surface-text-muted)]" />
          <span className="min-w-0 flex-1">{zh ? "补充或修改" : "Request changes"}</span>
          {!editing && feedback.trim() && <span className="text-xs text-[var(--surface-text-muted)]">
            {zh ? "有未提交的意见" : "Unsubmitted feedback"}
          </span>}
          {editing ? <IconChevronDown aria-hidden="true" className="size-3.5 shrink-0 text-[var(--surface-text-muted)]" />
            : <IconChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-[var(--surface-text-muted)]" />}
        </button>
      </div>
      <div id={moreId} className={showMore ? "mt-2 flex flex-wrap justify-end gap-1.5" : "hidden"}>
        <button type="button" data-testid="plan-reject-button" disabled={pending} className={buttonClass} onClick={() => {
          setShowMore(false);
          if (!onReject()) {
            setError(zh ? "无法处理此版计划，请重试。" : "Could not resolve this revision. Try again.");
            moreRef.current?.focus();
          }
        }}>
          {zh ? "仅保留计划，不执行" : "Keep plan without running"}
        </button>
        {onRejectAndDelete && <button type="button" data-testid="plan-reject-delete-button" disabled={pending} className={buttonClass}
          onClick={() => void onRejectAndDelete().catch(() => setError(zh ? "清理计划文件失败，请在文件面板重试。" : "Could not clear plan files. Retry in the Files panel."))}>
          {zh ? "拒绝并删除" : "Reject and delete"}
        </button>}
      </div>
      {editing && <form id={formId} data-testid="plan-adjust-form" className="mt-2 grid justify-items-end gap-2 rounded-lg border border-[var(--surface-border)] bg-[var(--surface-1)] p-2 focus-within:border-[var(--accent)]"
        onSubmit={(event) => { event.preventDefault(); void submitFeedback(); }}>
        <textarea data-testid="plan-adjust-input" rows={2} autoFocus disabled={pending} value={feedback} onChange={(event) => setFeedback(event.target.value)}
          aria-label={zh ? "计划修改意见" : "Requested plan changes"}
          placeholder={zh ? "补充要求或说明需要修改的内容，提交后重新审阅" : "Describe what to change in the plan"}
          className="w-full min-w-0 resize-y rounded-md bg-[var(--surface-1)] px-2 py-1.5 text-[13px] leading-5 outline-none" />
        <button type="submit" data-testid="plan-adjust-submit" disabled={pending || !feedback.trim()} className={`${buttonClass} theme-plan-primary border-transparent`}>
          {pending ? zh ? "正在提交…" : "Submitting…" : zh ? "提交意见" : "Submit feedback"}
        </button>
      </form>}
      {error && <p role="alert" className="mt-2 text-xs text-[var(--surface-text-muted)]">{error}</p>}
    </div>
  );
}
