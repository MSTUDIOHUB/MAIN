import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import CapsuleActivityPopover, { CapsuleActivityText } from "../../src/components/CapsuleActivityPopover";
import { IconClose, IconLogoM } from "../../src/components/Icons";
import StudioHexCheckbox from "../../src/components/StudioHexCheckbox";
import { SystemPermissionNotice } from "../../src/components/SystemPermissionNotice";
import { buildTurnTaskProgressModel, turnTaskStateLabel } from "../../src/lib/chat/turnTaskProgressModel";
import { iconLabel } from "./iconLabel";
import type { RemoteActionRequest, RemoteRunDecision, RemoteSnapshotPayload, RemoteTurnTaskProgress } from "./protocol";
import "./capsule.css";

interface CapsuleProps {
  snapshot: RemoteSnapshotPayload;
  active: boolean;
  request?: RemoteActionRequest | RemoteRunDecision | null;
  children?: ReactNode;
}

function TaskList({ progress, language }: { progress: RemoteTurnTaskProgress; language: "zh" | "en" }) {
  const zh = language === "zh";
  const { items } = buildTurnTaskProgressModel(progress);
  return <ol className="capsule-task-list">
    {items.map((item, index) => {
      const current = item.id === progress.currentPlanTaskId && item.status === "in_progress";
      const label = turnTaskStateLabel(item.status, language);
      return <li key={item.id} data-task-id={item.id} data-task-status={item.status}
        data-testid={current ? "execution-capsule-current-plan-task" : undefined}>
        <StudioHexCheckbox status={item.status} size="sm" />
        <span>{index + 1}.</span>
        <div>
          {item.title}
          {label && <small className="task-state-label">{label}</small>}
          {item.statusReason && <small className="task-reason">{item.statusReason}</small>}
          {item.status !== "completed" && item.validationStatus === "user" &&
            <small className="user-validation">{zh ? "待用户验证" : "User validation"}</small>}
          {item.status !== "completed" && item.validationStatus === "browser" &&
            <small>{zh ? "自动验证" : "Auto validation"}</small>}
        </div>
      </li>;
    })}
  </ol>;
}

type Popover = "history" | "tasks";

export function ExecutionCapsule({ snapshot, active, request, children }: CapsuleProps) {
  const { sessionTarget, language } = snapshot;
  const zh = language === "zh";
  const identity = request?.identity;
  const plan = request?.kind === "plan_review";
  const activity = snapshot.capsule;
  const capsule = activity && (!identity?.turnId || identity.turnId === activity.turnId) &&
    (!identity?.runId || !activity.runId || identity.runId === activity.runId) ? activity : null;
  const showActivity = capsule && !plan;
  // The same approval can outlive its activity. Receiving or clearing the
  // activity must not reset a questionnaire that the user is filling in.
  const owner = JSON.stringify([
    sessionTarget?.workspaceKey, sessionTarget?.sessionKey, sessionTarget?.sessionEpoch,
    identity ? [request?.kind, identity.requestId] : capsule?.turnId,
  ]);
  const [hidden, setHidden] = useState(false);
  const [popover, setPopover] = useState<Popover | null>(null);
  const root = useRef<HTMLElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const historyButton = useRef<HTMLButtonElement>(null);
  const tasksButton = useRef<HTMLButtonElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  const systemPermission = showActivity && !request ? capsule.systemPermission : undefined;
  const collapsed = hidden && !request && !systemPermission;
  useLayoutEffect(() => {
    if (systemPermission) {
      setPopover(null);
      if (scroll.current) scroll.current.scrollTop = 0;
    }
  }, [systemPermission]);

  let progress: RemoteTurnTaskProgress | undefined;
  if (showActivity && !snapshot.workspace.global) {
    for (let i = snapshot.blocks.length - 1; i >= 0; i--) {
      const candidate = snapshot.blocks[i].taskProgress;
      if (candidate?.turnId === capsule.turnId) {
        progress = candidate;
        break;
      }
    }
  }
  const hasTasks = !!progress?.tasks.length;
  const opened = active && showActivity && !collapsed && (popover !== "tasks" || hasTasks) ? popover : null;

  useLayoutEffect(() => {
    setHidden(false);
    setPopover(null);
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [owner]);

  useLayoutEffect(() => {
    const list = scroll.current;
    if (!active || !identity || !list) return;
    // WebKit does not anchor an answer when a live status arrives above it,
    // or when the keyboard reduces the height of the approval surface.
    const observer = new ResizeObserver(() => {
      const field = document.activeElement;
      if (!field?.matches("input, textarea") || !list.contains(field)) return;
      const bounds = list.getBoundingClientRect();
      const rect = field.getBoundingClientRect();
      if (rect.top < bounds.top) list.scrollTop -= bounds.top - rect.top;
      else if (rect.bottom > bounds.bottom) list.scrollTop += rect.bottom - bounds.bottom;
    });
    observer.observe(list);
    const toolbar = list.querySelector(".capsule-toolbar");
    if (toolbar) observer.observe(toolbar);
    return () => observer.disconnect();
  }, [active, identity?.requestId, showActivity]);

  function dismiss() {
    setPopover(null);
    (opened === "history" ? historyButton : tasksButton).current?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    if (!opened) {
      setPopover(null);
      return;
    }
    const host = root.current!;
    const chat = host.parentElement!;
    // A short visual viewport can leave too little room above the capsule.
    // In that case the popover can cover its trigger, keeping its own close button visible.
    const fit = () => {
      const bounds = host.getBoundingClientRect();
      const top = Math.max(0, chat.getBoundingClientRect().top);
      const space = bounds.top - top - 16;
      const overlap = space < 160 ? bounds.height + 8 : 0;
      host.style.setProperty("--popup-room", Math.max(90, space + overlap) + "px");
      host.style.setProperty("--popup-overlap", overlap + "px");
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(chat);
    observer.observe(host);
    if (host.nextElementSibling) observer.observe(host.nextElementSibling);
    chat.addEventListener("scroll", fit);
    close.current?.focus({ preventScroll: true });
    function outside(event: Event) {
      const target = event.target as Node;
      if (!dialog.current?.contains(target) && !historyButton.current?.contains(target) &&
          !tasksButton.current?.contains(target)) setPopover(null);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      dismiss();
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      observer.disconnect();
      chat.removeEventListener("scroll", fit);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [opened]);

  if (!capsule && !request) return null;
  const tasksLabel = zh ? "任务跟踪" : "Task Tracking";
  const details = capsule?.compact && (capsule.line.detail || capsule.line.waitingSince !== undefined)
    ? capsule.line : undefined;
  return <section className="remote-capsule" ref={root}>
    {opened === "history" && capsule && <CapsuleActivityPopover
      dialogRef={dialog} closeRef={close} onClose={dismiss}
      history={capsule.history} language={language} activity={details} />}
    {opened === "tasks" && progress && <div ref={dialog} id="tasks-progress-popover"
      data-testid="tasks-progress-popover" role="dialog" aria-modal="false" aria-labelledby="capsule-tasks-title">
      <div>
        <h2 id="capsule-tasks-title">{tasksLabel}</h2>
        <button type="button" ref={close} onClick={dismiss} {...iconLabel(zh ? "关闭任务跟踪" : "Close task tracking")}>
          <IconClose className="capsule-icon" />
        </button>
      </div>
      <TaskList progress={progress} language={language} />
    </div>}
    <div data-testid="agent-explanation-capsule" data-capsule-status={capsule?.status}
      data-session-key={sessionTarget?.sessionKey} data-action-kind={request?.kind}
      data-turn-id={identity?.turnId ?? capsule?.turnId} data-run-id={identity?.runId ?? capsule?.runId}
      data-request-id={identity?.requestId}
      className={"agent-explanation-capsule" + (collapsed ? " collapsed-ring" : "")}>
      {!plan && <div aria-hidden="true" className="capsule-rotate-beam" data-testid="capsule-rotate-beam" />}
      {collapsed ? <button ref={expandButton} type="button" data-testid="capsule-expand"
        {...iconLabel(zh ? "点击展开" : "Click to expand")} onClick={event => {
          setHidden(false);
          if (!event.detail) requestAnimationFrame(() => historyButton.current?.focus({ preventScroll: true }));
        }}>
        <IconLogoM className="capsule-icon" style={{}} />
      </button> : <div ref={scroll} className="agent-explanation-scroll-container">
        {showActivity && <div className="capsule-toolbar">
          <button type="button" ref={historyButton} data-testid="capsule-history-toggle"
            aria-expanded={opened === "history"} aria-haspopup="dialog" aria-controls="run-status-popover"
            {...iconLabel(zh ? "查看模型反馈历史" : "View model feedback history")}
            onClick={() => setPopover(opened === "history" ? null : "history")}>
            <IconLogoM className="capsule-icon" style={{}} />
          </button>
          <div className="capsule-copy" data-testid={capsule.feedback ? "capsule-guidance-label" : "capsule-status-label"}>
            {systemPermission ? <SystemPermissionNotice area={systemPermission} language={language} /> :
              <CapsuleActivityText line={details ? { ...details, detail: undefined, waitingSince: undefined } : capsule.line}
                feedback={capsule.feedback} language={language} compact={capsule.compact} announce={active} />}
            {capsule.unityFragment && <p role="status" data-testid="capsule-unity-fragment">
              {zh ? "缺少完整 Unity 工程，无法运行 Unity 编译。"
                : "Unity compilation is unavailable because this workspace lacks a complete Unity project."}
            </p>}
          </div>
          {hasTasks && <button type="button" ref={tasksButton} data-testid="capsule-tasks-toggle"
            aria-expanded={opened === "tasks"} aria-haspopup="dialog" aria-controls="tasks-progress-popover"
            {...iconLabel(tasksLabel)} onClick={() => setPopover(opened === "tasks" ? null : "tasks")}>
            <svg className="capsule-icon" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
            </svg>
          </button>}
          {!request && !systemPermission && <button type="button" data-testid="capsule-collapse" {...iconLabel(zh ? "隐藏" : "Hide")}
            onClick={event => {
              setHidden(true);
              if (!event.detail) requestAnimationFrame(() => expandButton.current?.focus({ preventScroll: true }));
            }}>
            <svg className="capsule-icon" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 01-1.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
            </svg>
          </button>}
        </div>}
        {children}
      </div>}
    </div>
  </section>;
}
