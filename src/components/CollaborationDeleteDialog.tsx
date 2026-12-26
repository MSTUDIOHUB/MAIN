import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { reviewCollaborationDeletion, stopForDeletion, type DeletionReview } from "../store/sessionCollaborationDeletion";
import { logCollaboration } from "../lib/sessionCollaborationLog";
import { IconTrash } from "./Icons";

export function CollaborationDeleteDialog({ workspace, parentId, title, zh, onCancel, onConfirm }: {
  workspace: string; parentId?: number; title: string; zh: boolean;
  onCancel: () => void;
  onConfirm: (review: DeletionReview, discard: boolean) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [review, setReview] = useState<DeletionReview>();
  const [discard, setDiscard] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);
  const scope = review?.scope;
  const all = parentId === undefined;
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    let canceled = false;
    setReview(undefined);
    setDiscard(false);
    void reviewCollaborationDeletion(workspace, parentId).then(next => {
      if (!canceled) setReview(next);
    }).catch(() => { if (!canceled) setFailed(true); });
    return () => { canceled = true; };
  }, [workspace, parentId, round]);
  const confirm = async () => {
    if (busy) return;
    setFailed(false);
    setBusy(true);
    try {
      if (review?.scope.running) await stopForDeletion(review);
      else if (review && review.current()) {
        await onConfirm(review, discard);
        return;
      } else if (review) throw new Error("changed");
    } catch {
      logCollaboration("deletion_changed", { warning: true, members: scope?.members });
      setFailed(true);
    } finally { setBusy(false); }
    setReview(undefined);
    setRound(n => n + 1);
  };
  const requireDiscard = !!scope?.drafts.length && !scope.running;
  return createPortal(<dialog ref={dialog} aria-labelledby={titleId} data-testid="delete-session-confirmation"
    onCancel={event => { event.preventDefault(); if (!busy) onCancel(); }}
    className="m-auto w-[min(440px,92vw)] rounded-2xl border border-[var(--surface-border)] bg-[var(--surface-1)] p-5 text-[var(--surface-text)] shadow-2xl backdrop:bg-black/50">
    <h3 id={titleId} className="flex items-center gap-2 text-sm font-semibold"><IconTrash className="h-4 w-4 text-red-500"/>
      {all ? (zh ? "清空工作区全部会话" : "Clear all workspace sessions") : (zh ? "删除整组会话" : "Delete session group")}</h3>
    <p className="my-2 truncate text-sm" title={title}>{title}</p>
    <div className="space-y-2 text-[13px] leading-relaxed text-[var(--surface-text-muted)]">
      {scope ? <>
        <p data-testid="group-delete-summary">{zh
          ? scope.parents + " 个主会话 · " + scope.batches + " 批协作 · " + scope.members + " 个二级会话"
          : scope.parents + " main · " + scope.batches + " batches · " + scope.members + " members"}</p>
        {scope.running ? <p>{zh ? "先停止相关任务并重新检查。之后取消删除，已经停止的任务仍会保持停止。"
          : "Stop running tasks and review the results. Canceling deletion will leave them stopped."}</p> : <>
          <p>{zh ? "会话历史和临时文件将永久删除。已写入项目的修改会保留。"
            : "History and temporary files will be permanently removed. Project changes will be kept."}</p>
          {!!scope.uncertain && <p role="alert">{zh ? scope.uncertain + " 项操作结果待核实，请先检查项目。" :
            scope.uncertain + " effects need verification. Inspect the project first."}</p>}
          {requireDiscard && <div className="space-y-2 rounded-lg bg-[var(--surface-2)] p-3">
            <details><summary className="cursor-pointer">{scope.drafts.length}{zh ? " 份未写入的草稿" : " unapplied drafts"}</summary>
              <ul className="mt-1 max-h-32 overflow-auto break-all font-mono text-xs">
                {scope.drafts.map((item, i) => <li key={i}>{item}</li>)}</ul></details>
            <label className="flex items-center gap-2 text-[var(--surface-text)]"><input data-testid="discard-group-drafts"
              type="checkbox" checked={discard} onChange={e => setDiscard(e.target.checked)} disabled={busy}/>
              {zh ? "同时永久删除这些草稿" : "Permanently discard these drafts too"}</label>
          </div>}
        </>}
      </> : !failed && <p role="status">{zh ? "正在核对会话和草稿…" : "Checking sessions and drafts…"}</p>}
      {failed && <p role="alert" className="text-red-500">{zh ? "未能确认删除范围，请重新核对。" : "Could not verify the group. Review it again."}</p>}
    </div>
    <div className="mt-5 flex justify-end gap-2 text-xs font-medium">
      <button type="button" data-testid="delete-session-cancel" disabled={busy} onClick={onCancel}
        className="rounded-lg border border-[var(--surface-border)] px-4 py-2 hover:bg-[var(--surface-2)]">{zh ? "取消" : "Cancel"}</button>
      <button type="button" data-testid="delete-session-confirm" onClick={() => void confirm()}
        disabled={busy || (!review && !failed) || (requireDiscard && !discard)}
        className="rounded-lg bg-red-700 px-4 py-2 text-white hover:bg-red-600 disabled:opacity-50">
        {busy ? (zh ? "正在处理…" : "Working…") : scope?.running ? (zh ? "停止并检查" : "Stop and review") :
          !review ? (zh ? "重新检查" : "Check again") : all ? (zh ? "确认清空" : "Clear all") : (zh ? "确认整组删除" : "Delete group")}
      </button>
    </div>
  </dialog>, document.body);
}
