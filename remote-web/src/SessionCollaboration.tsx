import { useEffect, useRef, useState } from "react";
import { IconChevronDown, IconChevronRight, IconClose, IconGitBranch, IconSubagent, IconTrash } from "../../src/components/Icons";
import { memberLabels } from "../../src/lib/sessionCollaborationUI";
import type { RemoteCollaboration, RemoteCollaborationMember, RemoteCommandAckPayload, RemoteMemberPreview, RemoteSessionTarget } from "./protocol";
import type { SendAction } from "./useRemoteSession";
import { iconLabel } from "./iconLabel";
import "./session-collaboration.css";

interface Props { send: SendAction; target: RemoteSessionTarget; disabled: boolean; zh: boolean; state: RemoteCollaboration }

export function CollaborationNotices({ state, zh, target, send, disabled, selected, preferSubagents, remove }: Props & {
  selected: boolean; preferSubagents: boolean; remove: () => void;
}) {
  const resume = state.resume;
  const stopping = resume?.state === "stopping";
  const status = stopping ? (zh ? "尚未确认停止" : "Stop unconfirmed") :
    resume?.state === "stopped" ? (zh ? "已停止" : "Stopped") : (zh ? "已暂停" : "Paused");
  const [submitting, setSubmitting] = useState(false);
  const visible = state.active || selected || preferSubagents || resume;
  if (!visible) return null;
  return <div className="collab-notices" data-testid="collaboration-notices">
    {state.active && <span role="status"><IconGitBranch className="icon"/>
      {zh ? "协作中" : "Collaborating"}{state.temporary && (zh ? " · 临时，会话退出后草稿会丢失" : " · Temporary, drafts lost on exit")}</span>}
    {selected && !state.active && <button data-testid="composer-mode-chip-collaborate" onClick={remove}
      {...iconLabel(zh ? "移除协作" : "Remove collaboration")}><IconGitBranch className="icon"/>
      {zh ? "协作" : "Collaborate"}<IconClose className="icon"/></button>}
    {preferSubagents && <span><IconSubagent className="icon"/>{zh ? "子智能体" : "Subagents"}</span>}
    {resume && !selected && <div className="collab-recovery">
      {!resume.checklist && <span>{status} · {zh ?
        resume.applied + " 项已写入 · " + resume.remaining + " 项待处理 · " + resume.drafts + " 份草稿" :
        resume.applied + " applied · " + resume.remaining + " pending · " + resume.drafts + " drafts"}
        {!!resume.uncertain && (zh ? " · " + resume.uncertain + " 项操作待核实" : " · " + resume.uncertain + " unconfirmed")}</span>}
      <button data-testid={stopping ? "recheck-collaboration-stop" : "continue-collaboration"} disabled={disabled || submitting} onClick={async () => {
        setSubmitting(true);
        try { await send(commandId => ({ type: "session_collaboration", action: stopping ? "recheck_stop" : "resume",
          commandId, target, turnId: resume.turnId })); }
        finally { setSubmitting(false); }
      }}>{stopping ? (zh ? "重新确认停止" : "Retry stop") : resume.checklist ? (zh ? "用 /协作 继续这份清单" : "Collaborate on this list") :
          (zh ? "继续剩余任务" : "Continue remaining tasks")}</button>
    </div>}
    {state.approvals?.map(request => <div key={request.requestId} className="collab-recovery">
      <span>{request.tool} {request.target}</span>
      {[false, true].map(allow => <button key={String(allow)} disabled={disabled} onClick={() =>
        void send(commandId => ({ type: "session_collaboration", action: "member_permission", commandId, target,
          memberId: request.memberId, requestId: request.requestId, allow }))}>
        {allow ? (zh ? "仅允许本次" : "Allow once") : (zh ? "拒绝" : "Reject")}</button>)}
    </div>)}
  </div>;
}

function useModal() {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return ref;
}

function MemberSheet({ zh, target, send, member, close }: Omit<Props,"disabled" | "state"> & {
  member: RemoteCollaborationMember; close: () => void;
}) {
  const dialog = useModal();
  const [full, setFull] = useState(false);
  const [result, setResult] = useState<RemoteMemberPreview | null>();
  const sendRef = useRef(send);
  sendRef.current = send;
  const { workspaceKey, sessionKey, sessionEpoch } = target;
  const { id, epoch, batchId, revision, state } = member;
  useEffect(() => {
    let active = true;
    const request = sendRef.current;
    queueMicrotask(async () => {
      if (!active) return;
      const ack = await request(commandId => ({ type: "session_collaboration", action: "preview", commandId,
        target: { workspaceKey, sessionKey, sessionEpoch }, memberId: id, memberEpoch: epoch, batchId, full,
      }));
      if (active) setResult(ack?.preview ?? null);
    });
    return () => { active = false; };
  }, [workspaceKey, sessionKey, sessionEpoch, id, epoch, batchId, full, revision, state]);
  return <dialog ref={dialog} className="member-sheet" data-full={full} onCancel={close}
    data-testid={full ? "member-transcript" : "member-preview"} aria-label={member.title}>
    <header><span>{full ? (zh ? "二级会话 · 只读" : "Member · Read only") : (zh ? "会话预览" : "Preview")}</span>
      <button {...iconLabel(zh ? "关闭" : "Close")} onClick={close}><IconClose className="icon"/></button></header>
    <article><h3>{member.title}</h3><small>{memberLabels[state][zh ? 0 : 1]}</small>
      {result ? <>
        <p className="member-files">{result.targets.join(" · ")}</p>
        {result.activity.map((line, i) => <p key={i} data-kind={line.kind}>{line.text}</p>)}
        {result.report && <section><small>{zh ? "成员汇报" : "Member report"}</small>
          {full && result.previousReports?.map((entry, i) => <p key={i}>
            {entry.blocked ? (zh ? "请求协调" : "Requested guidance") : (zh ? "进度" : "Progress")} · {entry.message}
          </p>)}
          <p>{result.report}</p></section>}
        {result.drafts.map((draft, i) => <details key={i}>
          <summary>{zh ? "修改草稿" : "Draft"} · {draft.path}</summary>
          {draft.before && <pre>− {draft.before}</pre>}<pre>+ {draft.after}</pre></details>)}
        {result.truncated && <small>{zh ? "记录较长，完整内容请在桌面端查看" : "Long record. View all on desktop."}</small>}
      </> : <p>{result === null ? (zh ? "记录不可用" : "Record unavailable") : (zh ? "正在读取…" : "Opening…")}</p>}
    </article>
    <footer><button onClick={close}>{zh ? "返回主会话" : "Back to main"}</button>
      {!full && <button className="btn" data-testid="member-open" onClick={() => setFull(true)}>
        {zh ? "进入会话" : "Open session"}<IconChevronRight className="icon"/></button>}</footer>
  </dialog>;
}

export function MemberList({ state, zh, target, send, disabled }: Props) {
  const [expanded, setExpanded] = useState<boolean>();
  const [selected, select] = useState<RemoteCollaborationMember>();
  const [history, setHistory] = useState(false);
  const show = expanded ?? !!state.active;
  const groups = new Map<string, RemoteCollaborationMember[]>();
  for (const member of state.members) {
    const group = groups.get(member.batchId) ?? [];
    group.push(member);
    groups.set(member.batchId, group);
  }
  const [latest, ...older] = [...groups.values()];
  if (!latest) return null;
  const active = state.members.find(m => m.id === selected?.id && m.epoch === selected.epoch && m.batchId === selected.batchId);
  const attention = (m: RemoteCollaborationMember) => ["blocked","approval","failed"].includes(m.state);
  const list = (members: RemoteCollaborationMember[]) => members.map(m =>
    <button key={m.epoch} className="collab-member" data-state={m.state} onClick={() => select(m)} disabled={disabled}>
      <i/><span>{m.title}</span><small>{memberLabels[m.state][zh ? 0 : 1]}</small>
      {attention(m) && <em>{m.state === "approval" ? (zh ? "请在主会话确认" : "Review in main session") :
        (zh ? "等待主会话处理" : "Awaiting coordinator")}</em>}
    </button>);
  const Arrow = show ? IconChevronDown : IconChevronRight;
  return <div className="collab-members">
    <button className="collab-toggle" aria-expanded={show} onClick={() => setExpanded(!show)}>
      <Arrow className="icon"/>{state.members.length}{zh ? " 个二级会话" : " members"}
      {latest.some(attention) && <small>{zh ? "需关注" : "Needs attention"}</small>}</button>
    {show && <>{list(latest)}
      {!!older.length && <button className="collab-toggle" aria-expanded={history} onClick={() => setHistory(!history)}>
        {history ? "−" : "+"} {zh ? "更早的协作" : "Earlier batches"} · {older.length}</button>}
      {history && older.map(group => <div key={group[0].batchId}>
        <small>{new Date(group[0].startedAt).toLocaleString(zh ? "zh-CN" : "en")}</small>{list(group)}</div>)}
    </>}
    {active && <MemberSheet key={active.epoch} member={active} send={send} target={target}
      zh={zh} close={() => select(undefined)}/>}
  </div>;
}

type Review = NonNullable<RemoteCommandAckPayload["deletion"]>;
function DeleteSheet({ review, zh, close, send, target }: { review: Review; close: () => void } &
    Pick<Props,"zh" | "send" | "target">) {
  const dialog = useModal();
  const [discard, setDiscard] = useState(false);
  const [busy, setBusy] = useState(false);
  return <dialog className="member-sheet" ref={dialog} onCancel={event => busy ? event.preventDefault() : close()}>
    <article><h3>{zh ? "删除整组会话" : "Delete session group"}</h3>
      <p>{zh ? "主会话及 " + review.batches + " 批协作中的 " + review.members + " 个二级会话会永久删除。已写入的项目修改会保留。"
        : "Permanently delete the main session and " + review.members + " members in " + review.batches + " batches. Project changes will remain."}</p>
      {!!review.uncertain && <p>{zh ? "存在待核实的操作，请先检查项目。" : "Check unconfirmed effects before deleting."}</p>}
      {!!review.draftCount && <><details><summary>{review.draftCount}{zh ? " 份未写入的草稿" : " unapplied drafts"}</summary>
        {review.drafts.map((file,i) => <p key={i}>{file}</p>)}</details>
        <label className="collab-plan"><input type="checkbox" checked={discard} onChange={e => setDiscard(e.target.checked)}/>
          {zh ? "同时永久删除这些草稿" : "Discard these drafts too"}</label></>}
    </article>
    <footer><button disabled={busy} onClick={close}>{zh ? "取消" : "Cancel"}</button>
      <button className="btn" disabled={busy || (!!review.draftCount && !discard)} onClick={async () => {
        setBusy(true);
        try { await send(commandId => ({ type: "delete_session", commandId, target, confirmed: true,
          discardDrafts: discard, reviewId: review.reviewId })); } finally { close(); }
      }}>{zh ? "确认整组删除" : "Delete group"}</button></footer>
  </dialog>;
}

export function DeleteGroupButton({ zh, disabled, send, target }: Omit<Props,"state">) {
  const [review, setReview] = useState<Review>();
  return <><button disabled={disabled} {...iconLabel(zh ? "查看删除范围" : "Review session group")} onClick={async () => {
    const ack = await send(commandId => ({ type: "session_collaboration", action: "review_delete", commandId, target }));
    if (ack?.deletion) setReview(ack.deletion);
  }}><IconTrash className="icon"/></button>
    {review && <DeleteSheet review={review} zh={zh} target={target} send={send} close={() => setReview(undefined)}/>}</>;
}
