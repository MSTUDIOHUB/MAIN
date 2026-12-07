import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";

export type WorkspaceDestructiveAction = "remove" | "clear-sessions";

export default function WorkspaceActionDialog({
  action,
  workspaceName,
  language,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  action: WorkspaceDestructiveAction;
  workspaceName: string;
  language: "zh" | "en";
  busy: boolean;
  error: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const en = language === "en";
  const isClear = action === "clear-sessions";
  const title = isClear
    ? (en ? "Clear All Sessions" : "清空所有会话")
    : (en ? "Remove from Workspace" : "从工作区移除");
  const description = isClear
    ? (en
      ? `Permanently delete every session and its history in “${workspaceName}”?`
      : `确定永久删除「${workspaceName}」中的所有会话和历史记录吗？`)
    : (en
      ? `Remove “${workspaceName}” from the sidebar? Its files and sessions will be kept.`
      : `确定从侧栏移除「${workspaceName}」吗？项目文件和会话将保留。`);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const opener = document.activeElement;
    dialog.showModal();
    cancelRef.current?.focus();
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  return createPortal(
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      data-testid="workspace-action-confirmation"
      className="fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-md rounded-xl border border-[var(--surface-border)] bg-[var(--surface-1)] p-5 text-[var(--surface-text)] shadow-2xl backdrop:bg-black/65"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <h2 id={titleId} className="text-[15px] font-semibold text-[var(--surface-text-strong)]">{title}</h2>
      <p id={descriptionId} className="mt-2 break-words text-[13px] leading-relaxed">{description}</p>
      {error && <p role="alert" className="mt-2 text-[13px]">{error}</p>}
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <button
          ref={cancelRef}
          type="button"
          disabled={busy}
          className="rounded-md border border-[var(--surface-border)] px-4 py-2 text-xs font-semibold hover:bg-[var(--surface-3)] disabled:opacity-50"
          onClick={onCancel}
        >
          {en ? "Cancel" : "取消"}
        </button>
        <button
          type="button"
          disabled={busy}
          className="rounded-md bg-[#b91c1c] px-4 py-2 text-xs font-semibold text-white hover:bg-[#991b1b] disabled:opacity-50"
          onClick={onConfirm}
        >
          {busy
            ? (en ? "Working…" : "处理中…")
            : isClear ? (en ? "Clear Sessions" : "确认清空") : (en ? "Remove Project" : "确认移除")}
        </button>
      </div>
    </dialog>,
    document.body,
  );
}
