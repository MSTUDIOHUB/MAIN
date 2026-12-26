import { useState } from "react";
import { useAppStore } from "../store/useAppStore";
import { unreviewedSessionDrafts, type SessionAssignment, type SessionCollaboration } from "../lib/sessionCollaboration";
import { memberApproval, respondToMemberApproval } from "../store/sessionCollaborationApproval";

function MemberApproval({ assignment, batchId, zh }: { assignment: SessionAssignment; batchId: string; zh: boolean }) {
  const request = useAppStore(s => memberApproval(s, assignment, batchId));
  if (!request) return null;
  const respond = (allow: boolean) => {
    respondToMemberApproval(useAppStore.getState(), assignment, batchId, request.requestId, allow);
  };
  return <section className="ml-9 space-y-2 rounded-lg border border-[var(--surface-border)] bg-[var(--surface-2)] p-3 text-xs"
    data-testid="member-approval">
    <div>{assignment.title} · {zh ? "请求你的确认" : "Needs your approval"}</div>
    <p className="break-all font-mono">{request.toolName} {request.target}</p>
    <div className="flex items-center gap-2">
      <button type="button" className="rounded px-3 py-2 hover:bg-[var(--surface-3)]"
        onClick={() => respond(false)}>{zh ? "拒绝" : "Reject"}</button>
      <button type="button" className="theme-plan-primary rounded px-3 py-2"
        onClick={() => respond(true)}>{zh ? "仅允许本次" : "Allow once"}</button>
    </div>
  </section>;
}

export function SessionCollaborationActions({ batch, turnId, zh, historical }: {
  batch?: SessionCollaboration; turnId: string; zh: boolean; historical: boolean;
}) {
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState(false);
  const disabled = useAppStore(s => s.isGenerating || !!s.abortController || !!s.activeActionRequest ||
    !!s.workspaceTurnQueue?.entries.length);
  const newer = useAppStore(s => s.conversationTurns.some(t => t.collaboration?.previousTurnId === turnId));
  const temporary = useAppStore(s => !s.config.sessionRecordingEnabled ||
    s.sessionsByWorkspace[s.currentWorkspace]?.some(r => r.id === s.currentSessionId && r.recordingDisabled));
  if (newer) return null;
  if (batch?.state === "active") return <>
    {temporary && <p className="ml-9 text-xs text-[var(--surface-text-muted)]" data-testid="temporary-collaboration">
      {zh ? "临时协作 · 退出后无法找回未写入的草稿" : "Temporary batch · Unapplied drafts will be lost on exit"}</p>}
    {batch.assignments.filter(a => a.phase === "running" && a.member).map(a =>
      <MemberApproval key={a.member!.sessionKey} assignment={a} batchId={batch.id} zh={zh} />)}
  </>;
  if (batch?.state === "stopping") return <div className="ml-9 flex flex-wrap items-center gap-2 text-xs" role="status">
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
  if (batch ? batch.state === "completed" : !historical || disabled) return null;
  const ready = unreviewedSessionDrafts(batch).length;
  const done = batch?.assignments.filter(a => a.phase === "applied").length ?? 0;
  const left = batch?.assignments.filter(a => a.phase !== "applied" && !a.stoppedByUser).length ?? 0;
  const uncertain = batch?.uncertain ?? [];
  const submit = async () => {
    if (working) return;
    setWorking(true);
    setFailure(false);
    try {
      setFailure(!await useAppStore.getState().continueSessionCollaboration(turnId));
    } finally { setWorking(false); }
  };
  return <div className="ml-9 flex flex-wrap items-center gap-2 text-xs text-[var(--surface-text-muted)]">
    {batch && <span>{batch.state === "paused" ? (zh ? "协作已暂停" : "Paused") : (zh ? "协作已停止" : "Stopped")}
      {zh ? " · 已写入 " + done + " 项 · 待处理 " + left + " 项 · " + ready + " 份草稿"
        : " · " + done + " applied · " + left + " pending · " + ready + " drafts"}</span>}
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
    <button type="button" data-testid={batch ? "continue-collaboration" : "collaborate-on-checklist"}
      onClick={() => void submit()} disabled={disabled || working}
      className="rounded-md border border-[var(--surface-border)] px-2.5 py-1.5 text-[var(--surface-text)] hover:bg-[var(--surface-3)] disabled:opacity-45">
      {working ? (zh ? "正在核对…" : "Checking…") : batch ? (zh ? "继续剩余任务" : "Continue remaining tasks")
        : (zh ? "用 /协作 继续这份清单" : "Continue this list with /collaborate")}
    </button>
    {failure && <p role="alert" className="w-full">{zh ? "还不能继续，请先核对当前会话、计划版本和待处理的操作。" :
      "Check this session, its approved plan and any pending actions before continuing."}</p>}
  </div>;
}
