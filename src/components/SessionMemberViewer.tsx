import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { useAppStore, type Session, type SessionRuntimeSnapshot } from "../store/useAppStore";
import { getCapsuleLiveActivitySnapshot, subscribeCapsuleLiveActivity } from "../lib/capsuleLiveActivity";
import { findAssignment, latestCollaborationBatches, memberLabels, memberState,
  resolveMemberSelection, type MemberSelection } from "../store/sessionCollaborationView";
import { loadProjectSession } from "../lib/ipc";
import { sanitizeAssistantDisplayContent } from "../lib/sanitize";
import { IconChevronRight, IconClose, IconConversation, IconCheck } from "./Icons";

function useTranscript(workspace: string, record: Session | undefined, current?: SessionRuntimeSnapshot) {
  const [stored, setStored] = useState<{id: number; epoch?: string; snapshot?: SessionRuntimeSnapshot}>();
  const id = record?.id;
  const epoch = record?.planLifecycleEpoch;
  const memory = current ?? record?.runtimeSnapshot;
  const available = !!memory?.conversationTurns?.length || record?.recordingDisabled;
  useEffect(() => {
    if (available || !id || !epoch) return;
    let canceled = false;
    void loadProjectSession(workspace, id).then((saved: Session | null) => {
      if (!canceled) setStored({ id, epoch, snapshot: saved?.id === id && saved.planLifecycleEpoch === epoch
        ? saved.runtimeSnapshot : undefined });
    }).catch(() => { if (!canceled) setStored({ id, epoch }); });
    return () => { canceled = true; };
  }, [available, workspace, id, epoch, record?.storageRevision]);
  const loaded = stored?.id === id && stored?.epoch === epoch ? stored : undefined;
  return { data: available ? memory : loaded?.snapshot, loading: !available && !loaded };
}

/** A read-only surface. No foreground switch, editable Composer, hidden
 * process blocks, model reasoning, approval callbacks or tool invocations. */
export function SessionMemberViewer({ selection, sidebarWidth, onClose }: {
  selection: MemberSelection; sidebarWidth: number; onClose: () => void;
}) {
  const { workspace } = selection;
  const records = useAppStore(s => s.sessionsByWorkspace[workspace]);
  const view = resolveMemberSelection(records ?? [], selection);
  const link = view?.member.collaborationMember;
  const selected = useAppStore(s => view && s.runtimeBySessionKey[view.key]);
  const owner = useAppStore(s => link && s.runtimeBySessionKey[link.parent.sessionKey]);
  const {data: runtime, loading} = useTranscript(workspace, view?.member, selected);
  const {data: coordinator} = useTranscript(workspace, view?.parent, owner);
  const [full, setFull] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const zh = useAppStore(s => s.config.language !== "en");
  const activities = useSyncExternalStore(subscribeCapsuleLiveActivity, getCapsuleLiveActivitySnapshot);
  const activity = activities.find(a => a.run.sessionKey === view?.key && a.run.sessionEpoch === selection.epoch &&
    a.run.turnId === view?.member.managedDispatch?.turnId);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => { if (!view) closeRef.current(); }, [!!view]);
  useEffect(() => {
    const element = dialog.current;
    if (full && element) {
      element.showModal();
      return () => element.close();
    }
    const escape = (e: KeyboardEvent) => {
      if (!e.defaultPrevented && e.key === "Escape" && !document.querySelector("dialog[open]")) closeRef.current();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [full]);
  useEffect(() => {
    const el = content.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [runtime?.taskFlow?.length, full, activity?.key]);
  if (!view || !link) return null;
  const {member, parent} = view;
  const batch = latestCollaborationBatches(coordinator?.conversationTurns).get(link.batchId);
  const order = findAssignment(member, batch);
  const turn = runtime?.conversationTurns?.find(t => t.id === member.managedDispatch?.turnId);
  const report = turn?.sessionWorkReport;
  const state = memberState(member, order, runtime, batch, activity?.kind === "model" && activity.stage === "acquiring_lane");
  const label = memberLabels[state][zh ? 0 : 1];
  const blocks = (runtime?.taskFlow ?? member.messages ?? []).filter(b => b.turnId === member.managedDispatch?.turnId &&
    (b.type === "tool" || b.type === "user" && b.runtimeGuidance ||
      b.type === "agent" && !b.hiddenProcess && b.visibility !== "hidden_process" && b.content));
  const visible = full ? blocks : blocks.slice(-5);
  const title = order?.title || member.title;
  const drafts = report?.drafts ?? order?.drafts ?? [];
  const note = report?.message ?? order?.message;
  const tr = (cn: string, en: string) => zh ? cn : en;
  const closeLabel = tr("关闭预览", "Close preview");
  const panel = <div className="flex h-full min-h-0 flex-col">
    <header className="flex min-h-12 items-center gap-2 border-b border-[var(--surface-border)] px-4 text-xs">
      <IconConversation className="size-4 shrink-0 text-[var(--collab-active)]" />
      <span className="min-w-0 flex-1 truncate text-[var(--surface-text-muted)]" title={parent.title}>{parent.title}</span>
      <span className="shrink-0 text-[var(--surface-text-muted)]">{full ? tr("只读", "Read only") : tr("会话预览", "Preview")}</span>
      {!full && <button type="button" className="rounded p-1.5 hover:bg-[var(--surface-3)]"
        aria-label={closeLabel} onClick={onClose}><IconClose aria-hidden className="size-4" /></button>}
    </header>
    <div ref={content} className="min-h-0 flex-1 overflow-auto" onScroll={({currentTarget: el}) => {
      atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
    }}>
      <div className="mx-auto max-w-3xl space-y-4 px-5 py-5 text-[13px] leading-6 [overflow-wrap:anywhere]">
        <div>
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[15px] font-semibold">{title}</h2>
            <span className="shrink-0 text-xs" style={{ color: "var(" + (state === "applied" ? "--collab-done" :
              ["failed", "blocked","approval"].includes(state) ? "--collab-attention" : "--collab-active") + ")" }}>{label}</span>
          </div>
          <div className="mt-1 break-all font-mono text-[11.5px] text-[var(--surface-text-muted)]">{link.targets.join("  ·  ")}</div>
          {!!order?.instruction && <p className="mt-2 whitespace-pre-wrap">{order.instruction}</p>}
        </div>
        <div className="space-y-2.5 border-y border-[var(--surface-border)] py-4">
          {visible.map(b => {
            if (b.type === "agent") return <p key={b.id} className="whitespace-pre-wrap">{sanitizeAssistantDisplayContent(b.content)}</p>;
            if (b.type === "user") return <div key={b.id} className="rounded-lg bg-[var(--surface-3)] px-3 py-2">
              <div className="text-[11px] text-[var(--surface-text-muted)]">{tr("主会话补充", "Coordinator")}</div>{b.content}</div>;
            if (b.type !== "tool") return null;
            const done = b.toolOutcome === "succeeded" || b.toolStatus === "executed";
            return <div key={b.id} className="flex items-start gap-2 text-xs leading-5 text-[var(--surface-text-muted)]">
              {done ? <IconCheck className="mt-1 size-3 shrink-0 text-[var(--collab-done)]" /> : <span aria-hidden>·</span>}
              <span>{b.toolName === "prepare_session_change" ? tr("汇报修改", "Report change") :
                b.toolName === "read_file" ? tr("读取", "Read") : b.toolName} {b.target}</span>
            </div>;
          })}
          {activity?.kind === "tool" && <p className="text-xs text-[var(--surface-text-muted)]">{activity.toolName} {activity.target}</p>}
          {activity?.kind === "model" && activity.publicCommentary && <p>{sanitizeAssistantDisplayContent(activity.publicCommentary)}</p>}
          {!visible.length && <p className="text-xs text-[var(--surface-text-muted)]">{loading ? tr("正在读取记录…", "Opening…") :
            runtime ? label : tr("无法读取这份记录", "This record is unavailable")}</p>}
        </div>
        {note && <div><p className="mb-1 text-xs text-[var(--surface-text-muted)]">{tr("成员汇报", "Report")}</p>
          {full && report?.history?.slice(0, -1).map(entry =>
            <p key={entry.revision} className="mb-2 whitespace-pre-wrap text-[var(--surface-text-muted)]">
              {entry.blocked ? tr("请求协调", "Requested guidance") : tr("进度", "Progress")} · {sanitizeAssistantDisplayContent(entry.message)}
            </p>)}
          <p className="whitespace-pre-wrap">{sanitizeAssistantDisplayContent(note)}</p></div>}
        {drafts.map(d => <details key={d.id} className="rounded-lg border border-[var(--surface-border)]">
          <summary className="cursor-pointer px-3 py-2 text-xs">
            {tr("提交的草稿", "Proposed edit")} · {d.path}
          </summary>
          <div className="overflow-auto border-t border-[var(--surface-border)] bg-[var(--surface-2)] px-3 py-2 font-mono text-xs leading-5">
            {d.search && <pre className="text-[var(--collab-attention)]">− {d.search}</pre>}
            <pre className="text-[var(--collab-done)]">+ {d.content}</pre>
          </div>
        </details>)}
      </div>
    </div>
    <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--surface-border)] p-4 text-xs">
      <span className="text-[var(--surface-text-muted)]">{tr("由主会话统一指挥", "Directed by the main session")}</span>
      <button type="button" className="inline-flex items-center gap-1 rounded-md border border-[var(--surface-border)] px-3 py-2 hover:bg-[var(--surface-3)]"
        data-testid={full ? "member-back" : "member-open"} onClick={() => {
          if (full) onClose();
          else { atBottom.current = false; setFull(true); }
        }}>{full ? tr("返回主会话", "Back to main session") : tr("进入会话", "Open session")}
        {!full && <IconChevronRight aria-hidden className="size-3" />}</button>
    </footer>
  </div>;
  return <aside className="session-collaboration member-view" data-testid="member-preview" aria-label={title}
    style={{ "--member-sidebar": sidebarWidth + "px" } as CSSProperties}>
    {full ? <dialog ref={dialog} data-testid="member-transcript" aria-label={title} onCancel={e => {
      e.preventDefault(); onClose();
    }}>{panel}</dialog> : panel}
  </aside>;
}
