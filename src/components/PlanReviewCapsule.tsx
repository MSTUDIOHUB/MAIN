import { useId, useRef, useState } from "react";
import { IconFileText, IconEdit, IconEllipsis } from "./Icons";
import type { PlanReviewActionRequest } from "../lib/actionRequest";

import { CapsuleDialog, CapsuleStop } from "./CapsuleControls";

export default function PlanReviewCapsule({
  request, language, disabled, onOpenReview, onViewPlan, onRequestRevision, onReject, onRejectAndDelete,
}: {
  request: Pick<PlanReviewActionRequest, "sessionKey" | "turnId" | "runId" | "requestId" | "planRevision" | "artifactHash">;
  disabled?: boolean;
  onViewPlan?: () => void;
  language: "zh" | "en";
  onOpenReview?: () => void;
  onRequestRevision: (text: string) => Promise<boolean>;
  onReject: () => boolean | Promise<boolean>;
  onRejectAndDelete?: () => Promise<void>;
}) {
  const zh = language === "zh";
  const formId = useId();
  const moreId = useId();
  const moreRef = useRef<HTMLButtonElement>(null);
  const [showMore, setShowMore] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const busy = useRef(false);
  const [editing, setEditing] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [submitting, setPending] = useState(false);
  const pending = submitting || disabled;
  const [error, setError] = useState<string>();

  const submitFeedback = async () => {
    const text = feedback.trim();
    if (!text || busy.current || disabled) return;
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
      className="capsule-stack plan-decision"
      onKeyDown={(event) => {
        if (deleting || event.key !== "Escape" || !showMore) return;
        setShowMore(false);
        moreRef.current?.focus();
      }}
    >
      <div className="capsule-heading">
        <div className="plan-decision-title">
          <IconFileText aria-hidden="true" className="size-4" />
          <span data-testid="capsule-status-label" className="capsule-title">{zh ? "计划待审批" : "Plan ready for review"}</span>
          <span className="capsule-muted">{zh ? `修订 ${request.planRevision}` : `Revision ${request.planRevision}`}</span>
        </div>
        {onViewPlan && <button type="button" className="capsule-link" onClick={onViewPlan}>{zh ? "查看计划" : "Open plan"}</button>}
        {onRejectAndDelete && <button ref={moreRef} type="button" data-testid="plan-review-more" disabled={pending} aria-expanded={showMore} aria-controls={moreId}
          aria-label={zh ? "更多计划操作" : "More plan actions"} title={zh ? "更多计划操作" : "More plan actions"}
          className="capsule-fold"
          onClick={() => setShowMore(value => !value)}>
          <IconEllipsis aria-hidden="true" className="size-4" />
        </button>}
      </div>
      {!onOpenReview && <p className="capsule-error">{zh ? "未取得该版本完整正文，不能批准。" : "The full revision is unavailable. Approval is disabled."}</p>}
      {!editing && !!feedback.trim() && <p className="capsule-muted">
        {zh ? "请先提交或清空意见。" : "Submit or clear your feedback before reviewing."}
      </p>}
      {onRejectAndDelete && <div id={moreId} className="capsule-actions" hidden={!showMore}>
        <button type="button" data-testid="plan-reject-delete-button" disabled={pending}
          data-action="reject" onClick={event => { event.currentTarget.focus({ preventScroll: true }); setDeleting(true); }}>
          {zh ? "拒绝并删除计划…" : "Reject and delete plan…"}
        </button>
      </div>}
      {deleting && onRejectAndDelete && <CapsuleDialog title={zh ? "拒绝并删除计划？" : "Reject and delete this plan?"}
        onClose={() => { if (!pending) setDeleting(false); }}>
        <p>{zh ? "将删除当前计划的文件，本轮不会开始执行。" : "This removes the plan files without starting execution."}</p>
        <div className="capsule-actions">
          <button type="button" data-back disabled={pending} onClick={() => setDeleting(false)}>{zh ? "返回" : "Back"}</button>
          <button type="button" data-action="delete" disabled={pending} onClick={async () => {
            if (busy.current) return;
            busy.current = true;
            setPending(true);
            try {
              await onRejectAndDelete();
            } catch {
              setError(zh ? "清理计划文件失败，请在文件面板重试。" : "Could not clear plan files. Retry in Files.");
            } finally {
              setPending(false);
              busy.current = false;
              setDeleting(false);
            }
          }}>{zh ? "拒绝并删除计划" : "Reject and delete plan"}</button>
        </div>
      </CapsuleDialog>}
      {editing && <form id={formId} data-testid="plan-adjust-form" className="capsule-stack"
        onSubmit={(event) => { event.preventDefault(); void submitFeedback(); }}>
        <textarea data-testid="plan-adjust-input" rows={2} autoFocus disabled={pending} value={feedback} onChange={(event) => setFeedback(event.target.value)}
          aria-label={zh ? "计划修改意见" : "Requested plan changes"}
          placeholder={zh ? "说明需要修改的内容" : "Describe what to change in the plan"}
          className="capsule-field" />
        <button type="submit" data-testid="plan-adjust-submit" disabled={pending || !feedback.trim()}
          className="capsule-link">{submitting ? zh ? "正在提交…" : "Submitting…" : zh ? "提交意见" : "Submit feedback"}</button>
      </form>}
      <div className="capsule-actions approval-actions">
        <CapsuleStop showLabel language={language} testId="plan-reject-button" onStop={onReject} disabled={pending}
          label={zh ? "保留计划并结束" : "End turn and keep plan"}
          hint={zh ? "结束本轮，保留计划文件，不开始执行。" : "End this turn and keep the plan without running it."} />
        <div className="capsule-pair">
          <button type="button" data-testid="plan-adjust-open" aria-expanded={editing} aria-controls={editing ? formId : undefined} disabled={pending}
            onClick={() => { setShowMore(false); setEditing(value => !value); }}>
            <IconEdit aria-hidden="true" className="size-4" />
            {editing ? (zh ? "收起意见" : "Hide feedback") : (zh ? "补充或修改" : "Request changes")}
          </button>
          <button type="button" data-testid="plan-review-capsule-approve" className="theme-plan-primary"
            disabled={pending || !onOpenReview || !!feedback.trim()}
            onClick={event => { event.currentTarget.focus({ preventScroll: true }); onOpenReview?.(); }}>
            {zh ? "审阅计划" : "Review plan"}
          </button>
        </div>
      </div>
      {error && <p role="alert" className="capsule-error">{error}</p>}
    </div>
  );
}
