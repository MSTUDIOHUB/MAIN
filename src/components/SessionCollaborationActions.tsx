import { useState } from "react";
import { useAppStore } from "../store/useAppStore";
import { unreviewedSessionDrafts, type SessionCollaboration } from "../lib/sessionCollaboration";
export function SessionCollaborationActions({ batch, turnId, zh }: {
  batch: SessionCollaboration; turnId: string; zh: boolean;
}) {
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState(false);
  const disabled = useAppStore(s => s.isGenerating || !!s.abortController || !!s.activeActionRequest ||
    !!s.workspaceTurnQueue?.entries.length);
  const newer = useAppStore(s => s.conversationTurns.some(t => t.collaboration?.previousTurnId === turnId));
  if (newer) return null;
  if (batch.state === "stopping") return <div className="ml-9 flex flex-wrap items-center gap-2 text-xs" role="status">
    <span>{zh ? "尚未确认停止" : "Waiting for stop confirmation"} · {batch.assignments
      .filter(a => a.phase === "running" || a.phase === "queued").map(a => a.title).join("、")}</span>
    {!disabled && <button type="button" data-testid="recheck-collaboration-stop" disabled={working}
      className="rounded-md border border-[var(--surface-border)] px-2.5 py-1.5 hover:bg-[var(--surface-3)]"
      onClick={async () => {
        setWorking(true);
        try { setFailure(!await useAppStore.getState().recheckCollaborationStop(turnId)); }
        finally { setWorking(false); }
      }}>{zh ? "重新确认停止" : "Retry stop"}</button>}
    {failure && <span>{zh ? "仍有成员未确认停止，请稍后重试。" : "Some members have yet to stop. Retry shortly."}</span>}
  </div>;
  if (batch.state === "completed") return null;
  const ready = unreviewedSessionDrafts(batch).length;
  const done = batch.assignments.filter(a => a.phase === "applied").length;
  const left = batch.assignments.filter(a => a.phase !== "applied" && !a.stoppedByUser).length;
  const uncertain = batch.uncertain ?? [];
  return <div className="ml-9 flex flex-wrap items-center gap-2 text-xs text-[var(--surface-text-muted)]">
    <span>{zh ? "历史协作" : "Archived collaboration"}
      {zh ? " · 已写入 " + done + " 项 · 待处理 " + left + " 项 · " + ready + " 份草稿"
        : " · " + done + " applied · " + left + " pending · " + ready + " drafts"}</span>
    {(ready > 0 || uncertain.length > 0) && <details className="min-w-0 max-w-full break-all">
      <summary className="cursor-pointer text-[var(--surface-text)]">
        {uncertain.length ? (zh ? uncertain.length + " 项操作待核实" : uncertain.length + " effects to verify") :
          (zh ? "查看草稿清单" : "Show draft list")}
      </summary>
      <ul className="mt-2 space-y-1">
        {unreviewedSessionDrafts(batch).map(d => <li key={d.id}>{zh ? "待核对" : "Review"} · {d.path}</li>)}
        {uncertain.map(e => <li key={e.identity}>{zh ? "结果待核实" : "Unconfirmed"} · {e.name} {e.targets.join(", ")}</li>)}
      </ul>
    </details>}
  </div>;
}
