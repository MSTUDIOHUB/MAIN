import { useId, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { getCapsuleLiveActivitySnapshot, subscribeCapsuleLiveActivity } from "../lib/capsuleLiveActivity";
import { findAssignment, latestCollaborationBatches, memberLabels, memberState,
  type MemberSelection, type SessionWithAssignment } from "../store/sessionCollaborationView";
import type { SessionCollaboration } from "../lib/sessionCollaboration";
import { resolveSessionRuntimeKey, useAppStore, type Session } from "../store/useAppStore";
import { IconCheck, IconChevronDown, IconChevronRight } from "./Icons";

type Props = {
  workspace: string;
  parent: Session;
  members: SessionWithAssignment[];
  zh: boolean;
  selection?: MemberSelection | null;
  onSelect?: (member: MemberSelection) => void;
  renderParent: (toggle: ReactNode, summary: ReactNode) => ReactNode;
};

function MemberRow({ workspace, member, batch, zh, selection, onSelect }:
    Pick<Props, "workspace" | "zh" | "selection" | "onSelect"> & {
      member: SessionWithAssignment; batch?: SessionCollaboration;
    }) {
  const key = resolveSessionRuntimeKey(workspace, member.id)!;
  const runtime = useAppStore(s => s.runtimeBySessionKey[key]) ?? member.runtimeSnapshot;
  const waiting = useSyncExternalStore(subscribeCapsuleLiveActivity, () =>
    getCapsuleLiveActivitySnapshot().some(a => a.kind === "model" && a.stage === "acquiring_lane" &&
      a.run.sessionKey === key && a.run.sessionEpoch === member.planLifecycleEpoch &&
      a.run.turnId === member.managedDispatch?.turnId));
  const order = findAssignment(member, batch);
  const active = selection?.sessionId === member.id && selection.workspace === workspace &&
    selection.epoch === member.planLifecycleEpoch;
  const state = memberState(member, order, runtime, batch, waiting);
  const label = memberLabels[state][zh ? 0 : 1];
  const reason = state === "approval" ? (zh ? "请在主会话确认操作" : "Review this action in the main session")
    : state === "blocked" || state === "failed" ? runtime?.conversationTurns?.find(t => t.id === member.managedDispatch?.turnId)?.sessionWorkReport?.message ||
      order?.message || (zh ? "等待主会话处理" : "Waiting for the coordinator") : undefined;
  const color = reason ? "var(--collab-attention)" : state === "applied" ? "var(--collab-done)" :
    state === "running" || state === "review" ? "var(--collab-active)" : "var(--surface-text-muted)";
  const title = order?.title || member.title;
  return <button type="button" data-testid={"session-member-" + member.id} data-state={state}
    aria-pressed={active} title={[title, label, reason].filter(Boolean).join(" · ")}
    onClick={() => onSelect?.({ workspace, sessionId: member.id, epoch: member.planLifecycleEpoch! })}
    className="collaboration-member block w-full rounded-md px-2 py-1.5 text-left hover:bg-[var(--surface-3)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]">
    <span className="flex min-h-[19px] items-center gap-2">
      <span className="flex size-3 shrink-0 items-center justify-center" style={{ color }} aria-hidden>
        {state === "applied" ? <IconCheck className="size-3.5" /> :
          <span className={"size-1.5 rounded-full " + (state === "running" ? "motion-safe:animate-pulse " : "") +
            (["waiting", "queued", "paused"].includes(state) ? "border border-current" : "bg-current")} />}
      </span>
      <span className="min-w-0 flex-1 truncate text-[12.5px]">{title}</span>
      <span className="shrink-0 text-[11px]" style={{ color }}>{label}</span>
    </span>
    {reason && <span className="ml-5 block truncate text-[11px] text-[var(--surface-text-muted)]">{reason}</span>}
  </button>;
}

export function CollaborationGroup({ workspace, parent, members, renderParent, zh, selection, onSelect }: Props) {
  const labelId = useId();
  const key = resolveSessionRuntimeKey(workspace, parent.id)!;
  const turns = useAppStore(s => s.runtimeBySessionKey[key]?.conversationTurns) ?? parent.runtimeSnapshot?.conversationTurns;
  const batches = useMemo(() => latestCollaborationBatches(turns), [turns]);
  const grouped = new Map<string, SessionWithAssignment[]>();
  for (const member of members) {
    const id = member.collaborationMember.batchId;
    if (!grouped.has(id)) grouped.set(id, []);
    grouped.get(id)!.push(member);
  }
  const [[latestId, latest], ...older] = [...grouped.entries()];
  const batch = batches.get(latestId);
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? (batch?.state === "active" || batch?.state === "stopping");
  const [history, setHistory] = useState(false);
  const needsAttention = latest.filter(s => {
    const item = findAssignment(s, batch);
    return item?.notice || item?.phase === "blocked" || item?.phase === "failed";
  }).length;
  const summary = zh ? (grouped.size > 1 ? grouped.size + " 批协作 · " : "") + members.length + " 个二级会话"
    : members.length + " member sessions";
  const Arrow = open ? IconChevronDown : IconChevronRight;
  const toggle = <button type="button" data-testid={"session-members-toggle-" + parent.id}
    className="-mx-1 flex size-5 shrink-0 items-center justify-center rounded text-[var(--surface-text-muted)] hover:bg-[var(--surface-3)] hover:text-[var(--surface-text)]"
    aria-expanded={open} aria-controls={labelId}
    aria-label={zh ? (open ? "折叠" : "展开") + "二级会话" : (open ? "Collapse" : "Expand") + " member sessions"}
    onClick={event => { event.stopPropagation(); setExpanded(!open); }}>
    <Arrow className="size-3.5" />
  </button>;
  const subtitle = <>
    <span className="truncate" title={summary}>{summary}</span>
    {!open && needsAttention > 0 && <span className="shrink-0 text-[var(--collab-attention)]">
      {needsAttention}{zh ? " 项待处理" : " pending"}</span>}
  </>;
  const section = (id: string, rows: SessionWithAssignment[], index: number) => {
    const date = new Date(rows[0]!.collaborationMember.startedAt).toLocaleDateString(zh ? "zh-CN" : "en", { month: "short", day: "numeric" });
    return <div key={id} data-testid="collaboration-batch">
      {grouped.size > 1 && <div className="flex items-center gap-2 px-2 py-1 text-[10.5px] text-[var(--surface-text-muted)]">
        {date} · {index === 0 ? (zh ? "最近一批" : "Latest") : (zh ? "第 " + (grouped.size - index) + " 批" : "Batch " + (grouped.size - index))}
        <span className="h-px flex-1 bg-[var(--surface-border)]" />
      </div>}
      {rows.map(member => <MemberRow key={member.id} {...{ member, workspace, zh, selection, onSelect }} batch={batches.get(id)} />)}
    </div>;
  };
  return <div className="session-collaboration" data-testid={"session-group-" + parent.id}>
    {renderParent(toggle, subtitle)}
    <div id={labelId} hidden={!open} className="my-1 ml-3.5 border-l border-[var(--surface-border)] pl-1.5">
      {open && section(latestId, latest, 0)}
      {!!older.length && <button type="button" data-testid="collaboration-older" aria-expanded={history}
        className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-[var(--surface-text-muted)] hover:bg-[var(--surface-3)]"
        onClick={() => setHistory(!history)}>
        {history ? <IconChevronDown className="size-3" /> : <IconChevronRight className="size-3" />}
        {zh ? "更早的协作" : "Earlier batches"} · {members.length - latest.length}
      </button>}
      {open && history && older.map(([id, rows], i) => section(id, rows, i + 1))}
    </div>
  </div>;
}
