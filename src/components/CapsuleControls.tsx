import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { IconStop } from "./Icons";
import "./CapsuleControls.css";

type Language = "zh" | "en";
type Action = () => unknown;

export interface StopChoice {
  value: string;
  label: string;
  run: Action;
}

// Only runtime blockers reserve these values. A normal poll can contain
// options named "stop" or "continue" without ending anything.
export function isFinishChoice(value: string, blocker: boolean, verification: boolean) {
  return ((blocker || verification) && value === "stop") || (verification && value === "continue");
}

export function finishChoiceLabel(value: string, label: string | undefined, language: Language, canRetain: boolean) {
  if (label && label !== value) return label;
  const zh = language === "zh";
  if (value === "continue") return zh ? "保留修改并结束" : "Finish and retain changes";
  if (canRetain) return zh ? "取消本轮" : "Cancel this turn";
  return zh ? "停止任务" : "Stop task";
}

export function CapsuleDialog({ title, onClose, children }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const opener = document.activeElement;
    dialog.showModal();
    dialog.querySelector<HTMLElement>("[data-back]")?.focus();
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return createPortal(
    <dialog ref={ref} className="capsule-dialog" aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); onClose(); }}
      onClick={event => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}>
      <div className="capsule-stack">
        <h2 id={titleId} className="capsule-title">{title}</h2>
        {children}
      </div>
    </dialog>, document.body);
}

function StopIcon() {
  return <IconStop className="size-4 fill-current" aria-hidden="true" />;
}

export function CapsuleStop({ language, onStop, choices, label, hint, disabled, testId, showLabel = false }: {
  language: Language;
  onStop?: Action;
  choices?: StopChoice[];
  label?: string;
  hint?: string;
  disabled?: boolean;
  testId?: string;
  showLabel?: boolean;
}) {
  const zh = language === "zh";
  const multiple = (choices?.length ?? 0) > 1;
  const name = multiple ? (zh ? "选择结束方式" : "Choose how to end this turn")
    : choices?.[0]?.label || label || (zh ? "结束本轮" : "End Turn");
  const description = hint || (multiple
    ? (zh ? "选择结束方式，确认后才会结束本轮。" : "Choose how to finish, then confirm.")
    : name + (zh ? "，本轮将不再继续。" : ". This turn will not continue."));
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const tooltip = useRef<HTMLSpanElement>(null);
  const [tip, setTip] = useState(false);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const busy = useRef(false);
  const [touch, setTouch] = useState(() => typeof matchMedia === "function" && matchMedia("(hover: none), (pointer: coarse)").matches);
  const confirm = touch || multiple;
  const choice = multiple ? choices?.find(item => item.value === selected) : choices?.[0];
  const action = choice?.run ?? (!multiple ? onStop : undefined);
  useEffect(() => {
    const media = matchMedia("(hover: none), (pointer: coarse)");
    const change = () => setTouch(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  useLayoutEffect(() => {
    if (!tip || !tooltip.current || !trigger.current) return;
    const anchor = trigger.current;
    const popup = tooltip.current;
    function position() {
      const box = anchor.getBoundingClientRect();
      // Prefer the empty space in the footer so that the scope checkbox stays readable.
      const neighbor = anchor.nextElementSibling?.getBoundingClientRect();
      const limit = neighbor && neighbor.top < box.bottom ? neighbor.left : anchor.parentElement!.getBoundingClientRect().right;
      const beside = box.right + popup.offsetWidth + 16 <= Math.min(limit, innerWidth);
      const left = beside ? box.right + 8 : Math.min(box.left, innerWidth - popup.offsetWidth - 8);
      const top = beside ? box.top + (box.height - popup.offsetHeight) / 2
        : box.top > popup.offsetHeight + 10 ? box.top - popup.offsetHeight - 6 : box.bottom + 6;
      popup.style.left = Math.max(8, left) + "px";
      popup.style.top = Math.max(8, Math.min(top, innerHeight - popup.offsetHeight - 8)) + "px";
    }
    position();
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setTip(false);
    };
    const resize = new ResizeObserver(position);
    resize.observe(anchor.parentElement!);
    window.addEventListener("scroll", position, true);
    window.addEventListener("resize", position);
    window.addEventListener("keydown", escape);
    return () => {
      resize.disconnect();
      window.removeEventListener("scroll", position, true);
      window.removeEventListener("resize", position);
      window.removeEventListener("keydown", escape);
    };
  }, [tip, description]);
  useLayoutEffect(() => {
    if (disabled) {
      setOpen(false);
      setTip(false);
      setSelected(undefined);
    }
  }, [disabled]);
  function close() {
    setOpen(false);
    setSelected(undefined);
    setTip(false);
  }
  async function submit() {
    if (!action || disabled || busy.current) return;
    busy.current = true;
    setPending(true);
    setFailed(false);
    try {
      const result = await action();
      if (result === false || result === null || (result && typeof result === "object" && "ok" in result && !result.ok)) setFailed(true);
      else close();
    } catch {
      setFailed(true);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  if (!onStop && !choices?.length) return null;
  const error = failed && !disabled && <span role="alert" className="capsule-error">{zh ? "操作未完成，请重试。" : "Action failed. Please retry."}</span>;
  return <>
    <button ref={trigger} type="button" data-action="stop" data-labeled={showLabel || undefined} data-testid={testId}
      aria-label={name} aria-describedby={tip ? id : undefined}
      aria-haspopup={confirm ? "dialog" : undefined} aria-expanded={confirm ? open : undefined}
      disabled={disabled || pending}
      onPointerEnter={e => { if (e.pointerType === "mouse" && !disabled) setTip(true); }}
      onPointerLeave={() => setTip(false)} onBlur={() => setTip(false)}
      onFocus={e => { if (!open && e.currentTarget.matches(":focus-visible")) setTip(true); }}
      onClick={e => {
        setTip(false);
        if (confirm || (e.nativeEvent as PointerEvent).pointerType === "touch") {
          // WebKit does not focus buttons on tap. Give showModal a real return target.
          e.currentTarget.focus({ preventScroll: true });
          setSelected(undefined);
          setFailed(false);
          setOpen(true);
        } else void submit();
      }}><StopIcon />{showLabel && name}</button>
    {tip && !open && createPortal(<span ref={tooltip} id={id} className="capsule-tooltip" role="tooltip">{description}</span>, document.body)}
    {open && <CapsuleDialog title={name} onClose={() => { if (!pending) close(); }}>
      <p className="capsule-muted">{description}</p>
      {multiple && choices?.map(item => (
        <label key={item.value} className="capsule-option">
          <input type="radio" name={id} checked={selected === item.value} disabled={pending}
            onChange={() => setSelected(item.value)} />
          <span>{item.label}</span>
        </label>
      ))}
      {error}
      <div className="capsule-actions">
        <button type="button" data-back disabled={pending} onClick={close}>{zh ? "返回" : "Back"}</button>
        <button type="button" data-action="stop" data-labeled={showLabel || undefined} data-testid="capsule-confirm-stop"
          disabled={!action || disabled || pending} aria-label={choice?.label || name} onClick={() => void submit()}><StopIcon />{showLabel && (choice?.label || name)}</button>
      </div>
    </CapsuleDialog>}
    {!open && error}
  </>;
}

export function VerificationDetails({ language, verification, canFinish }: {
  language: Language;
  verification: { verified: string; pending: string; next: string };
  canFinish: boolean;
}) {
  const zh = language === "zh";
  return <dl className="capsule-facts" data-testid="execution-capsule-verification">
    <dt>{zh ? "已确认" : "Confirmed"}</dt><dd>{verification.verified}</dd>
    <dt>{zh ? "仍待完成" : "Still pending"}</dt><dd>{verification.pending}</dd>
    <dt>{zh ? "如何选择" : "How to choose"}</dt>
    <dd>{canFinish ? (zh ? "条件就绪后可重新检查。要结束本轮，请使用左下角的停止图标。" :
      "Recheck when ready. To finish this turn, use the stop icon at the lower left.") : verification.next}</dd>
  </dl>;
}

export interface ApprovalActionsProps {
  language: Language;
  canAutoApprove: boolean;
  perCall?: boolean;
  rememberRead?: boolean;
  disabled?: boolean;
  onStop?: Action;
  onReject?: Action;
  onApprove: Action;
  onAutoApprove: Action;
}

export function ApprovalActions({
  language, canAutoApprove, perCall, rememberRead, disabled, onStop, onReject, onApprove, onAutoApprove,
}: ApprovalActionsProps) {
  const zh = language === "zh";
  const [checked, setChecked] = useState(false);
  const auto = canAutoApprove && checked;
  useEffect(() => { if (!canAutoApprove) setChecked(false); }, [canAutoApprove]);
  // A run consent has no separate single-tool rejection.
  const execution = !onReject;
  const label = execution
    ? auto ? (zh ? "开启自动审查并执行" : "Enable Auto Review and run") : (zh ? "直接执行本轮" : "Run this turn")
    : auto ? (zh ? "开启自动审查并批准" : "Enable Auto Review and approve")
    : perCall ? (zh ? "仅批准这次操作" : "Approve This Action Only")
    : rememberRead ? (zh ? "批准此请求" : "Approve this request")
    : (zh ? "仅批准本次" : "Approve once");
  return <>
    {rememberRead && <p className="capsule-muted">{zh ? "批准后会记住工作区外的读取路径。" : "Approval remembers the external read path."}</p>}
    {canAutoApprove && <div className="approval-scope">
      <label className="capsule-consent">
        <input type="checkbox" checked={auto} disabled={disabled} data-testid="capsule-auto-review"
          onChange={event => setChecked(event.currentTarget.checked)} />
        {zh ? "同时开启本会话自动审查" : "Enable Auto Review for this session"}
      </label>
      {auto && <p className="capsule-muted">{zh
        ? "提交后，本会话授权范围内的操作将自动获批。桌面控制、破坏性操作和指定操作仍需逐次批准。"
        : "After approval, eligible session actions are automatic. Desktop control, destructive actions and explicitly restricted calls still require approval each time."}</p>}
    </div>}
    <div className="capsule-actions approval-actions">
      <CapsuleStop showLabel language={language} onStop={onStop} disabled={disabled} testId={execution ? undefined : "execution-capsule-tool-cancel-turn"}
        hint={execution ? (zh ? "结束本轮，不执行待确认的改动。" : "End this turn without making these changes.")
          : (zh ? "结束本轮，当前工具请求不会获批。" : "End this turn without approving this request.")} />
      <div className="capsule-pair">
        {onReject && <button type="button" data-action="reject" disabled={disabled} onClick={onReject}>{zh ? "拒绝" : "Reject"}</button>}
        <button type="button" className="theme-plan-primary" disabled={disabled}
          data-testid={execution ? (auto ? "execution-capsule-approve-session" : "execution-capsule-approve-once")
            : (auto ? "execution-capsule-tool-approve-session" : "execution-capsule-tool-approve-once")}
          onClick={auto ? onAutoApprove : onApprove}>{label}</button>
      </div>
    </div>
  </>;
}
