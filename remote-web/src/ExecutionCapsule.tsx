import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import CapsuleActivityPopover, { CapsuleActivityText } from "../../src/components/CapsuleActivityPopover";
import { IconLogoM } from "../../src/components/Icons";
import { SystemPermissionNotice } from "../../src/components/SystemPermissionNotice";
import { iconLabel } from "./iconLabel";
import type { RemoteActionRequest, RemoteRunDecision, RemoteSnapshotPayload } from "./protocol";
import "./capsule.css";

interface CapsuleProps {
  snapshot: RemoteSnapshotPayload;
  active: boolean;
  request?: RemoteActionRequest | RemoteRunDecision | null;
  children?: ReactNode;
}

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
  const [historyOpen, setHistoryOpen] = useState(false);
  const root = useRef<HTMLElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const historyButton = useRef<HTMLButtonElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  const systemPermission = showActivity && !request ? capsule.systemPermission : undefined;
  const collapsed = hidden && !request && !systemPermission;
  useLayoutEffect(() => {
    if (systemPermission) {
      setHistoryOpen(false);
      if (scroll.current) scroll.current.scrollTop = 0;
    }
  }, [systemPermission]);

  const opened = active && !!showActivity && !collapsed && historyOpen;

  useLayoutEffect(() => {
    setHidden(false);
    setHistoryOpen(false);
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
    setHistoryOpen(false);
    historyButton.current?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    if (!opened) {
      setHistoryOpen(false);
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
      if (!dialog.current?.contains(target) && !historyButton.current?.contains(target)) setHistoryOpen(false);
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
  const details = capsule?.compact && (capsule.line.detail || capsule.line.waitingSince !== undefined)
    ? capsule.line : undefined;
  return <section className="remote-capsule" ref={root}>
    {opened && capsule && <CapsuleActivityPopover
      dialogRef={dialog} closeRef={close} onClose={dismiss}
      history={capsule.history} executionHistory={[]} language={language} activity={details} />}
    <div data-testid="agent-explanation-capsule" data-capsule-status={capsule?.status}
      data-session-key={sessionTarget?.sessionKey} data-system-permission={systemPermission || undefined} data-action-kind={request?.kind}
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
            aria-expanded={opened} aria-haspopup="dialog" aria-controls="run-status-popover"
            {...iconLabel(zh ? "查看模型反馈历史" : "View model feedback history")}
            onClick={() => setHistoryOpen(!opened)}>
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
