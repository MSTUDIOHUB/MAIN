import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { IconBook, IconChat, IconPlus, IconRefresh, IconSearch, IconSettings, IconTrash } from "../Icons";
import "./CanvasSidebar.css";

interface CanvasRailWorkspace {
  path: string;
  name: string;
  status?: string;
}

interface CanvasRailSession {
  id: number;
  title: string;
  date: string;
  status: string;
}

interface CanvasSidebarProps {
  width: number;
  activeScope: string;
  activeSessionId: number | null;
  globalScope: string;
  workspaces: CanvasRailWorkspace[];
  getSessions: (scope: string) => CanvasRailSession[];
  language: "zh" | "en";
  isWorkspaceDropActive: boolean;
  surfaceSwitcher: ReactNode;
  library?: ReactNode;
  onAddWorkspace: () => void;
  onSelectWorkspace: (path: string) => void;
  onSelectGlobalChat: () => void;
  onCreateSession: (scope: string) => void;
  onSelectSession: (scope: string, id: number) => void;
  onDeleteSession: (scope: string, id: number) => void;
  onOpenSkills: () => void;
  onOpenKnowledge?: () => void;
  onOpenSettings: () => void;
  update?: { label: string; disabled: boolean; install: () => void };
}

interface ScopePopover {
  scope: string;
  name: string;
  trigger: HTMLButtonElement;
}

const labels = {
  en: {
    global: "Global chat", workspaces: "Projects", add: "New Project",
    drop: "Drop folders here to add projects", newProject: "New project conversation", newChat: "New chat",
    empty: "No conversations yet", delete: "Delete session", running: "Running",
    settings: "Settings", skills: "Skills", knowledge: "Knowledge",
  },
  zh: {
    global: "全局聊天", workspaces: "项目", add: "新项目",
    drop: "拖拽文件夹到这里添加项目", newProject: "新建项目会话", newChat: "新建聊天",
    empty: "还没有会话", delete: "删除会话", running: "正在运行",
    settings: "设置", skills: "技能", knowledge: "知识库",
  },
};

function initials(name: string) {
  const words = name.trim().split(/[\s_-]+/).filter(Boolean);
  if (words.length > 1) return words.slice(0, 2).map(word => Array.from(word)[0]).join("").toLocaleUpperCase();
  return Array.from(words[0] || name).slice(0, 2).join("").toLocaleUpperCase();
}

function CanvasRailAction({ label, className, onClick, disabled, children }: {
  label: string;
  className?: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button type="button" className={`canvas-rail-button ${className || ""}`} aria-label={label} title={label}
      onClick={onClick} disabled={disabled}>
      {children}
    </button>
  );
}

export default function CanvasSidebar({
  width, activeScope, activeSessionId, globalScope, workspaces, getSessions, language,
  isWorkspaceDropActive, surfaceSwitcher, library, onAddWorkspace, onSelectWorkspace, onSelectGlobalChat,
  onCreateSession, onSelectSession, onDeleteSession, onOpenSkills, onOpenKnowledge, onOpenSettings, update,
}: CanvasSidebarProps) {
  const copy = labels[language];
  const [popover, setPopover] = useState<ScopePopover | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();
  const headingId = useId();
  const openPopover = popover?.scope === activeScope ? popover : null;
  const sessions = openPopover ? getSessions(openPopover.scope) : [];

  useLayoutEffect(() => {
    if (popover && !openPopover) setPopover(null);
  }, [popover, openPopover]);

  useLayoutEffect(() => {
    if (!openPopover) return;
    const { trigger } = openPopover;
    const panel = popoverRef.current;
    if (!panel) return;
    const position = () => {
      const anchor = trigger.getBoundingClientRect();
      const railEdge = trigger.closest(".canvas-sidebar")?.getBoundingClientRect().right ?? anchor.right;
      panel.style.left = `${railEdge + 8}px`;
      panel.style.top = `${Math.max(8, Math.min(anchor.top, window.innerHeight - panel.offsetHeight - 8))}px`;
    };
    position();
    (panel.querySelector<HTMLElement>('[aria-current="true"]') || panel.querySelector<HTMLElement>("button"))?.focus({ preventScroll: true });
    const onOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!panel.contains(target) && !trigger.contains(target)) setPopover(null);
    };
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node) || !panel.contains(event.target)) position();
    };
    window.addEventListener("resize", position);
    window.addEventListener("scroll", onScroll, true);
    document.addEventListener("pointerdown", onOutside);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("pointerdown", onOutside);
    };
  }, [openPopover]);

  const renderScope = (scope: string, name: string, status?: string) => {
    const global = scope === globalScope;
    const active = scope === activeScope;
    const expanded = openPopover?.scope === scope;
    return (
      <button
        key={scope}
        type="button"
        className="canvas-rail-button canvas-rail-tile"
        data-testid={global ? "canvas-sidebar-global-chat" : "canvas-sidebar-workspace"}
        aria-label={name}
        aria-current={active ? "true" : undefined}
        aria-haspopup={active ? "dialog" : undefined}
        aria-expanded={active ? expanded : undefined}
        aria-controls={expanded ? popoverId : undefined}
        title={global ? name : `${name}\n${scope}`}
        onClick={event => {
          if (active) {
            setPopover(expanded ? null : { scope, name, trigger: event.currentTarget });
          } else {
            setPopover(null);
            if (global) onSelectGlobalChat();
            else onSelectWorkspace(scope);
          }
        }}
      >
        {global ? <IconChat className="canvas-rail-icon" aria-hidden="true" /> : <span aria-hidden="true">{initials(name)}</span>}
        {status && status !== "idle" && <span className="canvas-rail-activity" title={status === "running" ? copy.running : status} />}
      </button>
    );
  };

  const closePopover = () => {
    setPopover(null);
    openPopover?.trigger.focus({ preventScroll: true });
  };
  const select = (action: () => void) => {
    closePopover();
    action();
  };

  return (
    <aside className="canvas-sidebar" data-testid="workspace-sidebar" data-workbench-panel="sidebar"
      data-drop-active={isWorkspaceDropActive} style={{ width }}>
      <div className="canvas-rail-head" data-tauri-drag-region>{surfaceSwitcher}</div>
      {library}
      <div className="canvas-rail-global">{renderScope(globalScope, copy.global)}</div>
      <nav className="canvas-rail-projects" aria-label={copy.workspaces}>
        {workspaces.map(workspace => renderScope(workspace.path, workspace.name, workspace.status))}
      </nav>
      <button type="button" data-testid="sidebar-add-workspace" className="canvas-rail-button canvas-rail-add"
        aria-label={copy.add} title={isWorkspaceDropActive ? copy.drop : copy.add} onClick={onAddWorkspace}>
        <IconPlus className="canvas-rail-icon" aria-hidden="true" />
      </button>
      <footer className="canvas-rail-footer">
        {update && (
          <CanvasRailAction label={update.label} disabled={update.disabled} onClick={update.install}>
            <IconRefresh className="canvas-rail-icon" aria-hidden="true" />
          </CanvasRailAction>
        )}
        <CanvasRailAction label={copy.skills} onClick={onOpenSkills}><IconBook className="canvas-rail-icon" aria-hidden="true" /></CanvasRailAction>
        {onOpenKnowledge && (
          <CanvasRailAction label={copy.knowledge} onClick={onOpenKnowledge}><IconSearch className="canvas-rail-icon" aria-hidden="true" /></CanvasRailAction>
        )}
        <CanvasRailAction label={copy.settings} onClick={onOpenSettings}><IconSettings className="canvas-rail-icon" aria-hidden="true" /></CanvasRailAction>
      </footer>
      {openPopover && createPortal(
        <div id={popoverId} ref={popoverRef} data-testid="canvas-sidebar-sessions" className="canvas-rail-sessions"
          role="dialog" aria-labelledby={headingId}
          onBlur={event => {
            const target = event.relatedTarget as Node | null;
            if (target && !event.currentTarget.contains(target) && !openPopover.trigger.contains(target)) setPopover(null);
          }}
          onKeyDown={event => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            closePopover();
          }}>
          <header className="canvas-rail-sessions-header">
            <h2 id={headingId} title={openPopover.name}>{openPopover.name}</h2>
            <CanvasRailAction label={openPopover.scope === globalScope ? copy.newChat : copy.newProject}
              className="canvas-rail-small" onClick={() => select(() => onCreateSession(openPopover.scope))}>
              <IconPlus className="canvas-rail-icon" aria-hidden="true" />
            </CanvasRailAction>
          </header>
          <div className="canvas-rail-session-list">
            {sessions.map(session => (
              <div key={session.id} className="canvas-rail-session">
                <button type="button" className="canvas-rail-session-open" data-testid={`session-item-${session.id}`}
                  aria-current={session.id === activeSessionId ? "true" : undefined}
                  onClick={() => select(() => onSelectSession(openPopover.scope, session.id))}>
                  {session.status !== "idle" && <span title={session.status === "running" ? copy.running : session.status} className="canvas-rail-session-status" />}
                  <span title={session.title}>{session.title}</span>
                  {session.date && <small>{session.date}</small>}
                </button>
                <CanvasRailAction label={`${copy.delete} · ${session.title}`} className="canvas-rail-small"
                  onClick={() => select(() => onDeleteSession(openPopover.scope, session.id))}>
                  <IconTrash className="canvas-rail-icon" aria-hidden="true" />
                </CanvasRailAction>
              </div>
            ))}
            {sessions.length === 0 && <p className="canvas-rail-empty">{copy.empty}</p>}
          </div>
        </div>,
        document.body,
      )}
    </aside>
  );
}
