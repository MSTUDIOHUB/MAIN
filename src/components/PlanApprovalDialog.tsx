import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { PlanReviewActionRequest } from "../lib/actionRequest";
import MarkdownRenderer from "./MarkdownRenderer";

export default function PlanApprovalDialog({ request, markdown, language, onClose, onApprove }: {
  request: PlanReviewActionRequest;
  markdown: string;
  language: "zh" | "en";
  onClose: () => void;
  onApprove: (request: PlanReviewActionRequest) => Promise<boolean> | boolean | void;
}) {
  const zh = language === "zh";
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const submitting = useRef(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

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
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    setFailed(false);
    try {
      if (await onApprove(request) === false) setFailed(true);
      else onClose();
    } catch {
      setFailed(true);
    } finally {
      submitting.current = false;
      setPending(false);
    }
  };

  const button = "min-h-8 rounded-md border px-3 py-1.5 text-xs font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] disabled:opacity-50";
  const isManualVerification = markdown.includes("人工 / 外部验证模式");
  const hasSameTurnRepairPreAuth = markdown.includes("本轮修复预授权");
  return createPortal(
    <dialog ref={dialogRef} aria-labelledby={titleId} aria-describedby={descriptionId} data-testid="plan-approval-dialog"
      data-request-id={request.requestId} data-artifact-hash={request.artifactHash}
      className="fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-4xl overflow-hidden rounded-xl border p-0 shadow-2xl backdrop:bg-black/65"
      style={{ borderColor: "var(--surface-border)", background: "var(--surface-1)", color: "var(--surface-text)" }}
      onCancel={event => { event.preventDefault(); if (!submitting.current) onClose(); }}>
      <div className="flex max-h-[85vh] flex-col">
        <header className="border-b px-5 py-4" style={{ borderColor: "var(--surface-border)" }}>
          <h2 id={titleId} className="text-sm font-semibold">{zh ? "审阅计划" : "Review plan"}</h2>
          <p id={descriptionId} className="mt-1 text-xs opacity-80">
            {zh ? `批准修订 ${request.planRevision} 后，MAIN 将开始执行以下计划。` : `Approving revision ${request.planRevision} starts execution of the plan below.`}
          </p>
          {isManualVerification && (
            <div data-testid="plan-manual-verification-notice" className="mt-2.5 rounded-lg border px-3 py-2 text-xs leading-relaxed"
              style={{ borderColor: "color-mix(in srgb, #d97706 42%, var(--surface-border))", background: "color-mix(in srgb, #d97706 10%, var(--surface-2))", color: "var(--surface-text)" }}>
              {zh
                ? "人工 / 外部验证模式：本计划未绑定必选自动测试。执行完成后将生成代码改动与待你人工确认的验收清单。"
                : "Manual / external verification mode: no required automated tests are bound. Execution will apply changes and provide a manual verification checklist."}
            </div>
          )}
          {hasSameTurnRepairPreAuth && (
            <div data-testid="plan-same-turn-repair-notice" className="mt-2 rounded-lg border px-3 py-2 text-xs leading-relaxed"
              style={{ borderColor: "color-mix(in srgb, var(--accent) 38%, var(--surface-border))", background: "color-mix(in srgb, var(--accent) 8%, var(--surface-2))", color: "var(--surface-text)" }}>
              {zh
                ? "本轮修复预授权：允许修正本轮创建或修改的已批准文件以消除阻碍原验收条件的具体缺陷；超出已批准路径仍需修订计划。"
                : "Same-turn repair pre-authorized: fixes within approved paths for files created or modified this turn are allowed to resolve defects blocking original acceptance criteria."}
            </div>
          )}
        </header>
        <div className="min-h-0 overflow-y-auto px-5 py-4">
          <MarkdownRenderer content={markdown} sourceId={`plan-review:${request.requestId}`} />
        </div>
        <footer className="flex flex-wrap justify-end gap-2 border-t px-5 py-3" style={{ borderColor: "var(--surface-border)" }}>
          {failed && <p role="alert" className="w-full text-xs text-[var(--surface-text-muted)]">{zh ? "未能确认此版计划，请重试。" : "Could not confirm this revision. Try again."}</p>}
          <button ref={closeRef} type="button" disabled={pending} className={`${button} hover:bg-[var(--surface-3)]`} style={{ borderColor: "var(--surface-border)" }} onClick={onClose}>{zh ? "稍后审阅" : "Review later"}</button>
          <button type="button" data-testid="plan-approve-button" disabled={pending} className={`${button} theme-plan-primary`} onClick={() => void confirm()}>
            {pending ? zh ? "正在确认…" : "Confirming…" : zh ? "确认并执行" : "Confirm and execute"}
          </button>
        </footer>
      </div>
    </dialog>, document.body,
  );
}
