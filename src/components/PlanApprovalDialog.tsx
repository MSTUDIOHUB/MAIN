import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { PlanReviewActionRequest } from "../lib/actionRequest";
import "./CapsuleControls.css";

type ReviewVersion = Pick<PlanReviewActionRequest, "requestId" | "planRevision" | "artifactHash">;

export default function PlanApprovalDialog<T extends ReviewVersion>({
  request, markdown, language, initiallyCollaborating, canCollaborate = true, disabled, onClose, onApprove, children,
}: {
  request: T;
  children: ReactNode;
  disabled?: boolean;
  canCollaborate?: boolean;
  markdown: string;
  language: "zh" | "en";
  onClose: () => void;
  initiallyCollaborating?: boolean;
  onApprove: (request: T, collaborate: boolean) => Promise<boolean> | boolean | void;
}) {
  const zh = language === "zh";
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const submitting = useRef(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [collaborate, setCollaborate] = useState(initiallyCollaborating === true);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const opener = document.activeElement;
    dialog.showModal();
    closeRef.current?.focus();
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  const confirm = async () => {
    if (submitting.current || disabled || !markdown.trim()) return;
    submitting.current = true;
    setPending(true);
    setFailed(false);
    try {
      if (await onApprove(request, collaborate) === false) setFailed(true);
      else onClose();
    } catch {
      setFailed(true);
    } finally {
      submitting.current = false;
      setPending(false);
    }
  };

  const isManualVerification = markdown.includes("人工 / 外部验证模式");
  const hasSameTurnRepairPreAuth = markdown.includes("本轮修复预授权");
  return createPortal(
    <dialog ref={dialogRef} aria-labelledby={titleId} aria-describedby={descriptionId} data-testid="plan-approval-dialog"
      data-request-id={request.requestId} data-artifact-hash={request.artifactHash}
      className="capsule-panel capsule-approval-dialog"
      onClick={event => { if (event.target === event.currentTarget && !submitting.current) onClose(); }}
      onCancel={event => { event.preventDefault(); if (!submitting.current) onClose(); }}>
      <div className="capsule-approval-body">
        <header className="capsule-stack">
          <h2 id={titleId} className="capsule-title">{zh ? "审阅计划" : "Review plan"}</h2>
          <p id={descriptionId} className="capsule-muted">
            {zh ? `批准修订 ${request.planRevision} 后，MAIN 将开始执行以下计划。` : `Approving revision ${request.planRevision} starts execution of the plan below.`}
          </p>
          {isManualVerification && (
            <div data-testid="plan-manual-verification-notice" className="capsule-notice"
              style={{ borderColor: "color-mix(in srgb, #d97706 42%, var(--surface-border))", background: "color-mix(in srgb, #d97706 10%, var(--surface-2))", color: "var(--surface-text)" }}>
              {zh
                ? "人工 / 外部验证模式：本计划未绑定必选自动测试。执行完成后将生成代码改动与待你人工确认的验收清单。"
                : "Manual / external verification mode: no required automated tests are bound. Execution will apply changes and provide a manual verification checklist."}
            </div>
          )}
          {hasSameTurnRepairPreAuth && (
            <div data-testid="plan-same-turn-repair-notice" className="capsule-notice"
              style={{ borderColor: "color-mix(in srgb, var(--accent) 38%, var(--surface-border))", background: "color-mix(in srgb, var(--accent) 8%, var(--surface-2))", color: "var(--surface-text)" }}>
              {zh
                ? "本轮修复预授权：允许修正本轮创建或修改的已批准文件以消除阻碍原验收条件的具体缺陷；超出已批准路径仍需修订计划。"
                : "Same-turn repair pre-authorized: fixes within approved paths for files created or modified this turn are allowed to resolve defects blocking original acceptance criteria."}
            </div>
          )}
        </header>
        <div className="capsule-approval-text">
          {children}
        </div>
        <footer className="capsule-actions">
          {failed && <p role="alert" className="capsule-error">{zh ? "未能确认此版计划，请重试。" : "Could not confirm this revision. Try again."}</p>}
          {canCollaborate && <label className="capsule-consent"
            title={zh ? "批准后由当前会话分配独立任务，逐项核对并写入。本批暂停子智能体。" :
              "After approval this session assigns independent work and checks each change. Subagents pause for this batch."}>
            <input type="checkbox" data-testid="plan-collaboration-checkbox" checked={collaborate}
              disabled={disabled || pending} onChange={event => setCollaborate(event.currentTarget.checked)}
              className="h-3.5 w-3.5 accent-[var(--accent)]" />
            {zh ? "批准后开启多会话协作" : "Collaborate across sessions after approval"}
          </label>}
          <div className="capsule-pair">
            <button ref={closeRef} type="button" disabled={pending} onClick={onClose}>{zh ? "稍后审阅" : "Review later"}</button>
            <button type="button" data-testid="plan-approve-button" disabled={disabled || pending || !markdown.trim()} className="theme-plan-primary" onClick={() => void confirm()}>
              {pending ? zh ? "正在确认…" : "Confirming…" : zh ? "批准并执行" : "Approve and run"}
            </button>
          </div>
        </footer>
      </div>
    </dialog>, document.body,
  );
}
