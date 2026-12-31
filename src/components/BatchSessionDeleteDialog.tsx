import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  reviewCollaborationDeletion,
  stopForDeletion,
  type DeletionReview,
} from "../store/sessionCollaborationDeletion";
import { logCollaboration } from "../lib/sessionCollaborationLog";
import { resolveSessionRuntimeKey } from "../lib/sessionTypes";
import { IconTrash } from "./Icons";

export interface BatchDeleteSessionItem {
  scopeKey: string;
  id: number;
  title: string;
  workspaceLabel: string;
  hasCollaboration: boolean;
}

export function BatchSessionDeleteDialog({
  items,
  zh,
  onCancel,
  onConfirm,
}: {
  items: BatchDeleteSessionItem[];
  zh: boolean;
  onCancel: () => void;
  onConfirm: (reviewsByKey: Map<string, DeletionReview>, discardDrafts: boolean) => Promise<void>;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const collabItems = useMemo(() => items.filter((item) => item.hasCollaboration), [items]);
  const hasCollab = collabItems.length > 0;
  const multipleScopes = useMemo(
    () => new Set(items.map((item) => item.scopeKey)).size > 1,
    [items],
  );

  const [reviews, setReviews] = useState<Map<string, DeletionReview> | null>(hasCollab ? null : new Map());
  const [discard, setDiscard] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);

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

  useEffect(() => {
    if (!hasCollab) {
      setReviews(new Map());
      setDiscard(false);
      setFailed(false);
      return;
    }
    let canceled = false;
    setReviews(null);
    setDiscard(false);
    setFailed(false);
    void Promise.all(
      collabItems.map(async (item) => {
        const key = resolveSessionRuntimeKey(item.scopeKey, item.id);
        if (!key) throw new Error("invalid_session_key");
        const review = await reviewCollaborationDeletion(item.scopeKey, item.id);
        return [key, review] as const;
      }),
    )
      .then((entries) => {
        if (!canceled) setReviews(new Map(entries));
      })
      .catch(() => {
        if (!canceled) setFailed(true);
      });
    return () => {
      canceled = true;
    };
  }, [hasCollab, collabItems, round]);

  const aggregate = useMemo(() => {
    if (!hasCollab || !reviews) {
      return { members: 0, batches: 0, running: false, drafts: [] as string[], uncertain: 0 };
    }
    let members = 0;
    let batches = 0;
    let running = false;
    let uncertain = 0;
    const drafts: string[] = [];
    for (const review of reviews.values()) {
      members += review.scope.members;
      batches += review.scope.batches;
      if (review.scope.running) running = true;
      uncertain += review.scope.uncertain;
      drafts.push(...review.scope.drafts);
    }
    return { members, batches, running, drafts, uncertain };
  }, [hasCollab, reviews]);

  const requireDiscard = hasCollab && !!reviews && !aggregate.running && aggregate.drafts.length > 0;
  const confirm = async () => {
    if (busy) return;
    if (hasCollab && !reviews) {
      setFailed(false);
      setRound((n) => n + 1);
      return;
    }
    setFailed(false);
    setBusy(true);
    try {
      if (hasCollab && reviews && aggregate.running) {
        for (const review of reviews.values()) {
          if (review.scope.running) await stopForDeletion(review);
        }
        setReviews(null);
        setRound((n) => n + 1);
        return;
      }
      if (hasCollab && reviews) {
        for (const review of reviews.values()) {
          if (!review.current()) throw new Error("collaboration_review_changed");
        }
      }
      await onConfirm(reviews ?? new Map(), discard);
    } catch {
      if (hasCollab) {
        logCollaboration("deletion_changed", { warning: true, members: aggregate.members });
        setReviews(null);
        setRound((n) => n + 1);
      }
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const count = items.length;
  const heading = zh
    ? `删除 ${count} 个会话`
    : count === 1 ? "Delete 1 Session" : `Delete ${count} Sessions`;

  return createPortal(
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      data-testid="batch-delete-sessions-dialog"
      className="fixed inset-0 m-auto w-[min(460px,92vw)] rounded-2xl border border-[var(--surface-border)] bg-[var(--surface-1)] p-5 text-[var(--surface-text)] shadow-2xl backdrop:bg-black/65"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <h2 id={titleId} className="flex items-center gap-2 text-[15px] font-semibold text-[var(--surface-text-strong)]">
        <IconTrash aria-hidden="true" className="h-4 w-4 shrink-0 text-red-500" />
        {heading}
      </h2>
      <div id={descriptionId} className="mt-3 space-y-2.5 text-[13px] leading-relaxed text-[var(--surface-text-muted)]">
        <ul
          data-testid="batch-delete-sessions-list"
          className="max-h-44 space-y-1 overflow-y-auto rounded-lg border border-[var(--surface-border-soft)] bg-[var(--surface-2)] p-2 text-[12px] text-[var(--surface-text)]"
        >
          {items.map((item) => (
            <li
              key={`${item.scopeKey}:${item.id}`}
              className="flex min-w-0 items-center justify-between gap-2 rounded px-1.5 py-0.5"
            >
              <span className="min-w-0 truncate" title={item.title}>{item.title}</span>
              {(multipleScopes || item.hasCollaboration) && (
                <span className="flex shrink-0 items-center gap-1">
                  {item.hasCollaboration && (
                    <span className="rounded border border-[var(--surface-border)] px-1 text-[10px] text-[var(--surface-text-muted)]">
                      {zh ? "协作" : "Group"}
                    </span>
                  )}
                  {multipleScopes && (
                    <span className="max-w-[120px] truncate rounded bg-[var(--surface-3)] px-1.5 text-[10px] text-[var(--surface-text-muted)]" title={item.workspaceLabel}>
                      {item.workspaceLabel}
                    </span>
                  )}
                </span>
              )}
            </li>
          ))}
        </ul>

        {hasCollab && !reviews && !failed && (
          <p role="status">{zh ? "正在核对协作会话和草稿…" : "Checking collaboration groups and drafts…"}</p>
        )}

        {hasCollab && reviews && (
          <>
            <p data-testid="batch-group-delete-summary">
              {zh
                ? `含 ${collabItems.length} 个协作主会话 · ${aggregate.batches} 批协作 · ${aggregate.members} 个二级会话`
                : `Includes ${collabItems.length} main · ${aggregate.batches} batches · ${aggregate.members} members`}
            </p>
            {aggregate.running ? (
              <p>
                {zh
                  ? "先停止相关任务并重新检查。之后取消删除，已经停止的任务仍会保持停止。"
                  : "Stop running tasks and review the results. Canceling deletion will leave them stopped."}
              </p>
            ) : (
              <>
                {aggregate.uncertain > 0 && (
                  <p role="alert" className="text-amber-500">
                    {zh
                      ? `${aggregate.uncertain} 项操作结果待核实，请先检查项目。`
                      : `${aggregate.uncertain} effects need verification. Inspect the project first.`}
                  </p>
                )}
                {requireDiscard && (
                  <div className="space-y-2 rounded-lg bg-[var(--surface-2)] p-3">
                    <details>
                      <summary className="cursor-pointer">
                        {zh
                          ? `${aggregate.drafts.length} 份未写入的草稿`
                          : `${aggregate.drafts.length} unapplied drafts`}
                      </summary>
                      <ul className="mt-1 max-h-32 overflow-auto break-all font-mono text-xs">
                        {aggregate.drafts.map((draftPath, index) => (
                          <li key={index}>{draftPath}</li>
                        ))}
                      </ul>
                    </details>
                    <label className="flex cursor-pointer items-center gap-2 text-[var(--surface-text)]">
                      <input
                        data-testid="discard-batch-group-drafts"
                        type="checkbox"
                        className="sidebar-select-checkbox"
                        checked={discard}
                        disabled={busy}
                        onChange={(event) => setDiscard(event.target.checked)}
                      />
                      <span>
                        {zh ? "同时永久删除这些草稿" : "Permanently discard these drafts too"}
                      </span>
                    </label>
                  </div>
                )}
              </>
            )}
          </>
        )}

        {(!hasCollab || (reviews && !aggregate.running)) && (
          <p className="text-[12px] text-[#fca5a5]">
            {zh
              ? "删除后会永久移除所选会话的历史记录和相关临时文件，已写入项目的修改会保留，此操作不可恢复。"
              : "This will permanently delete the selected session history and temporary files. Project changes will be kept. This action cannot be undone."}
          </p>
        )}

        {failed && (
          <p role="alert" className="text-[12px] text-red-500">
            {hasCollab
              ? (zh ? "未能确认删除范围，请重新核对。" : "Could not verify the selected sessions. Review them again.")
              : (zh ? "未能删除所选会话，请重试。" : "Could not delete the selected sessions. Try again.")}
          </p>
        )}
      </div>

      <div className="mt-5 flex flex-wrap justify-end gap-2 text-xs font-medium">
        <button
          ref={cancelRef}
          type="button"
          data-testid="batch-delete-sessions-cancel"
          disabled={busy}
          onClick={onCancel}
          className="rounded-lg border border-[var(--surface-border)] px-4 py-2 text-[var(--surface-text)] hover:bg-[var(--surface-2)] disabled:opacity-50"
        >
          {zh ? "取消" : "Cancel"}
        </button>
        <button
          type="button"
          data-testid="batch-delete-sessions-confirm"
          disabled={busy || (hasCollab && !reviews && !failed) || (requireDiscard && !discard)}
          onClick={() => void confirm()}
          className="rounded-lg bg-[#b91c1c] px-4 py-2 font-semibold text-white hover:bg-[#dc2626] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy
            ? (zh ? "正在处理…" : "Working…")
            : hasCollab && aggregate.running
              ? (zh ? "停止并检查" : "Stop and review")
              : hasCollab && !reviews
                ? (zh ? "重新检查" : "Check again")
                : zh
                  ? `删除 ${count} 个会话`
                  : `Delete ${count}`}
        </button>
      </div>
    </dialog>,
    document.body,
  );
}
