import { useEffect, useState } from "react";
import {
  IconArrowRight, IconBook, IconCanvas, IconChevronDown, IconChevronRight, IconClose, IconEdit, IconEllipsis,
  IconFolder, IconFolderOpen, IconFork, IconGitBranch, IconLogoM, IconPhone, IconPin, IconPlus,
  IconSearch, IconSettings, IconTrash,
} from "../../src/components/Icons";
import type { RemoteSnapshotPayload, RemoteWorkspaceInfo } from "./protocol";
import type { SendAction } from "./useRemoteSession";
import { DeleteGroupButton, MemberList } from "./SessionCollaboration";
import { iconLabel } from "./iconLabel";

export const sidebarTools = [
  ["canvas", "Canvas", "Canvas", IconCanvas], ["git", "Git", "Git", IconGitBranch],
  ["skills", "技能", "Skills", IconBook], ["knowledge", "知识库", "Knowledge", IconSearch],
  ["settings", "主机设置", "Host settings", IconSettings],
] as const;
type SidebarTool = typeof sidebarTools[number][0];

export function Sidebar({ snapshot, send, disabled, active, toggle, showConnections, showChat, close, hidden }: {
  snapshot: RemoteSnapshotPayload;
  send: SendAction;
  disabled: boolean;
  active: (id: SidebarTool) => boolean;
  toggle: (id: SidebarTool) => void;
  showConnections: () => void;
  showChat: () => void;
  close: () => void;
  hidden: boolean;
}) {
  const zh = snapshot.language === "zh";
  const { sessionTarget: target, workspace, sessions } = snapshot;
  const current = sessions.find(s => s.active);
  const [manage, setManage] = useState(false);
  // The sidebar belongs to the connection. Session actions belong only to the
  // selected generation, while each project keeps its own disclosure state.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => setManage(false), [target?.sessionKey, target?.sessionEpoch]);
  function toggleGroup(path: string) {
    if (workspace.path === path) setManage(false);
    setCollapsed(previous => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }
  const workspaces = [...(snapshot.workspaces || [])];
  if (workspace.available && !workspaces.some(w => w.path === workspace.path)) workspaces.unshift(workspace);
  const global = workspaces.find(w => w.global);
  const chatsOpen = !!global && !collapsed.has(global.path);
  const projects = workspaces.filter(w => !w.global);
  const switchTo = async (workspaceKey: string, sessionId = 0) => {
    if (!(await send(commandId => ({ type: "switch_session", commandId, workspaceKey, sessionId })))?.ok) return;
    if (sessionId === 0) setCollapsed(previous => {
      if (!previous.has(workspaceKey)) return previous;
      const next = new Set(previous);
      next.delete(workspaceKey);
      return next;
    });
    showChat();
  };
  // A non-current project only supplies recent sessions. Keep access to its
  // full list and to empty workspaces without making a disclosure navigate.
  const openWorkspace = (w: RemoteWorkspaceInfo) => w.path !== workspace.path && w.available &&
    <button className="open-workspace" disabled={disabled}
      {...iconLabel(w.global ? (zh ? "打开聊天" : "Open chats") : (zh ? "打开项目 " : "Open project ") + w.name)}
      onClick={() => void switchTo(w.path)}><IconArrowRight className="icon" /></button>;
  const add = (path: string, chat = false) =>
    <button className="create-session" {...iconLabel(chat ? (zh ? "新建聊天" : "New chat") : (zh ? "新建会话" : "New session"))}
      disabled={disabled} onClick={async () => {
        if ((await send(commandId => ({ type: "create_session", commandId, workspaceKey: path })))?.ok) showChat();
      }}><IconPlus className="icon" /></button>;
  const recent = (w: RemoteWorkspaceInfo) => w.available && w.recentSessions?.map(s =>
    <div className="session-row" key={s.id}>
      <button className="session-item" disabled={disabled} onClick={() => void switchTo(w.path, s.id)}>
        <span>{s.title}</span>
      </button>
    </div>);

  const list = <div className="session-list">
    {sessions.map(s => <div key={s.id}>
      <div className="session-row" data-active={!!s.active}>
        <button className="session-item" aria-current={s.active} disabled={disabled && !s.active}
          onClick={() => s.active ? showChat() : void switchTo(workspace.path, s.id)}>
          {s.active && snapshot.isGenerating && <i className="running-dot" />}
          {s.forkedFromId != null && <IconFork className="icon" />}
          <span>{s.title}</span>
        </button>
        {s.active && target && <button {...iconLabel(zh ? "会话操作" : "Session actions")} aria-expanded={manage}
          onClick={() => setManage(!manage)}><IconEllipsis className="icon" /></button>}
      </div>
      {target && s.collaboration && s.collaboration.members.length > 0 && <MemberList
        key={target.sessionEpoch} state={s.collaboration} zh={zh} target={target} send={send} disabled={disabled}/>}
      {s.active && target && current && manage && <div className="manage">
        {!!current.forkedFromId && <button disabled={disabled} {...iconLabel(zh ? "来源" : "Source")}
          onClick={() => void switchTo(workspace.path, current.forkedFromId)}><IconFork className="icon" /></button>}
        <button disabled={disabled} {...iconLabel(zh ? "重命名会话" : "Rename session")} onClick={() => {
          const title = prompt(zh ? "会话名称" : "Session name", current.title)?.trim();
          if (title && title !== current.title) void send(commandId => ({ type: "rename_session", commandId, target, title }));
          setManage(false);
        }}><IconEdit className="icon" /></button>
        {current.collaboration?.members.length || current.collaboration?.resume && !current.collaboration.resume.checklist
          ? <DeleteGroupButton zh={zh} disabled={disabled || snapshot.isGenerating || !!snapshot.activeActionRequest ||
            !!snapshot.pendingRunDecision} target={target} send={send}/> :
        <button disabled={disabled || snapshot.isGenerating || !!snapshot.activeActionRequest || !!snapshot.pendingRunDecision}
          {...iconLabel(zh ? "删除会话" : "Delete session")} onClick={() => {
            if (confirm(zh ? "确认删除「" + current.title + "」及其会话记录？" : "Delete “" + current.title + "” and its history?")) {
              void send(commandId => ({ type: "delete_session", commandId, target, confirmed: true }));
            }
          }}><IconTrash className="icon" /></button>}
      </div>}
    </div>)}
  </div>;
  return <nav className="sidebar pane" hidden={hidden} aria-label={zh ? "项目与会话" : "Projects and sessions"}>
    <div className="sidebar-head">
      <div className="workbench-switch">
        <span className="wordmark"><IconLogoM className="icon" style={{}} />AIN</span>
        {!workspace.global && workspace.available && <button {...iconLabel("Canvas")} aria-pressed={active("canvas")}
          onClick={() => toggle("canvas")}><IconCanvas className="icon" />Canvas<IconChevronDown className="icon" /></button>}
      </div>
      <button {...iconLabel(zh ? "收起侧栏" : "Collapse sidebar")} onClick={close}><IconClose className="icon" /></button>
    </div>
    <div className="sidebar-scroll">
      <section className="project-section">
        <div className="sidebar-section-title">
          <span>{zh ? "项目" : "Projects"}</span>
          {workspace.available && !workspace.global && <>
            <button {...iconLabel("Git")} aria-pressed={active("git")} onClick={() => toggle("git")}><IconGitBranch className="icon" /></button>
            {add(workspace.path)}
          </>}
        </div>
        {projects.map(w => {
          const selected = w.path === workspace.path;
          const expanded = !collapsed.has(w.path);
          return <div key={w.path}>
            <div className="project">
              <button className="project-name" aria-expanded={expanded} aria-current={selected} title={w.path}
                onClick={() => toggleGroup(w.path)}>
                {expanded ? <IconFolderOpen className="icon" /> : <IconFolder className="icon" />}
                <span>{w.name}</span>
              </button>
              {openWorkspace(w)}
              {selected && w.pinned !== undefined && <button disabled={disabled} {...iconLabel(zh ? "置顶项目" : "Pin project")} aria-pressed={!!w.pinned}
                onClick={() => void send(commandId => ({
                  type: "pin_workspace", commandId, workspaceKey: w.path, pinned: !w.pinned,
                }))}><IconPin className="icon" /></button>}
            </div>
            {expanded && (selected ? list : recent(w))}
            {expanded && w.available && (selected ? !sessions.length : !w.recentSessions?.length) &&
              <p className="chat-blank">{zh ? "暂无会话" : "No sessions yet"}</p>}
          </div>;
        })}
      </section>
      {global && <section className="global-section">
        <div className="sidebar-section-title">
          <button className="chat-section" aria-expanded={chatsOpen} onClick={() => toggleGroup(global.path)}>
            {zh ? "聊天" : "Chats"}
            {chatsOpen ? <IconChevronDown className="icon" /> : <IconChevronRight className="icon" />}
          </button>
          {openWorkspace(global)}
          {add(global.path, true)}
        </div>
        {chatsOpen && (workspace.global ? list : recent(global))}
        {chatsOpen && global.available && (workspace.global ? !sessions.length : global.recentSessions?.length === 0) &&
          <p className="chat-blank">{zh ? "暂无聊天" : "No chats yet"}</p>}
      </section>}
    </div>
    <div className="sidebar-bottom">
      {sidebarTools.slice(2).map(([id, cn, en, Icon]) => <button key={id} {...iconLabel(zh ? cn : en)}
        aria-pressed={active(id)} onClick={() => toggle(id)}><Icon className="icon" /></button>)}
      <button {...iconLabel(zh ? "连接与通知" : "Connections")} onClick={showConnections}><IconPhone className="icon" /></button>
    </div>
  </nav>;
}
