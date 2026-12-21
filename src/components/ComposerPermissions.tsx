import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { safeConfirmAsync } from "../lib/safeConfirm";
import { resolveSessionRuntimeKey } from "../lib/sessionTypes";
import { resolveActiveSessionPlanLifecycleEpoch, useAppStore, type AppState } from "../store/useAppStore";
import { IconCheck, IconChevronDown, IconShield } from "./Icons";

const modes = ["default", "auto", "full"] as const;
type Mode = typeof modes[number];

const copy = {
  zh: {
    title: "会话权限",
    default: ["默认", "需要审批时，由你确认。"],
    auto: ["自动审查", "自动批准授权范围内的常规操作。"],
    full: ["完全访问", "可在工作区外读写文件、运行命令。"],
    globalFull: ["完全访问", "可读写电脑上的文件、运行命令。"],
    globalFolder: "完全访问时，命令默认在本会话的临时目录运行。",
    globalAutoConfirm: "要为本次聊天开启自动审查吗？MAIN 会自动批准授权范围内的常规操作。要运行本机命令，仍需单独开启完全访问。",
    review: "桌面控制和破坏性操作每次单独审批。",
    locked: "本轮结束后可更改权限。",
    fullLocked: "本轮结束后可开启完全访问。",
    autoConfirm: "要为本会话开启自动审查吗？MAIN 会自动批准授权范围内的文件修改、命令、本地读取、MCP 动作和浏览器验证。",
    fullConfirm: "要为本会话开启完全访问吗？\n\nMAIN 将开启自动审查，并能在系统权限允许的范围内读写电脑上的文件、运行命令。这可能暴露隐私或导致数据被修改、删除。完全访问仅限本会话，重启 MAIN 后失效。",
  },
  en: {
    title: "Session permissions",
    default: ["Default", "Ask when an action needs approval."],
    auto: ["Auto Review", "Automatically approve eligible actions within the allowed scopes."],
    full: ["Full Access", "Read and write files and run commands outside the workspace."],
    globalFull: ["Full Access", "Read and write files and run commands on your computer."],
    globalFolder: "With Full Access, commands run in this chat’s temporary folder by default.",
    globalAutoConfirm: "Turn on Auto Review for this chat? MAIN will automatically approve eligible actions. To run local commands, enable Full Access separately.",
    review: "Desktop control and destructive actions require approval each time.",
    locked: "Permissions can be changed after this turn ends.",
    fullLocked: "Full Access can be enabled after this turn ends.",
    autoConfirm: "Turn on Auto Review for this session? MAIN will approve eligible file changes, commands, local file reads, MCP actions, and browser validation.",
    fullConfirm: "Turn on Full Access for this session?\n\nMAIN will enable Auto Review and can read and write files and run commands on this computer, subject to system permissions. This may expose private information or change or delete data. Full Access only applies to this session and expires when MAIN restarts.",
  },
};

function permissionOwner(state: AppState) {
  const key = resolveSessionRuntimeKey(state.currentWorkspace, state.currentSessionId);
  const epoch = resolveActiveSessionPlanLifecycleEpoch(state, key) ??
    (state.planLifecycle?.sessionKey === key ? state.planLifecycle.sessionEpoch : null);
  return JSON.stringify([state.currentWorkspace, key, epoch, state.currentTurnId, state.autoApproveTools, state.fullAccess]);
}

const warningColor = "color-mix(in srgb, #e79416 55%, var(--surface-text-strong))";

export default function ComposerPermissions({ language, globalChat, running, autoReview, onToggleAutoApprove, onOpen }: {
  language: "zh" | "en";
  globalChat: boolean;
  running: boolean;
  autoReview: boolean;
  onToggleAutoApprove: (enabled: boolean) => void;
  onOpen: () => void;
}) {
  const fullAccess = useAppStore(state => state.fullAccess);
  const setFullAccess = useAppStore(state => state.setFullAccess);
  const mode: Mode = fullAccess ? "full" : autoReview ? "auto" : "default";
  const text = copy[language];
  const labels = globalChat ? { ...text, full: text.globalFull, autoConfirm: text.globalAutoConfirm } : text;
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const selected = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (open) selected.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  function dismiss() {
    setOpen(false);
    trigger.current?.focus();
  }

  async function choose(next: Mode) {
    if (open) dismiss();
    if (next === mode || (running && (autoReview || next === "full"))) return;
    if (next === "full" || (next === "auto" && mode === "default")) {
      const owner = permissionOwner(useAppStore.getState());
      const confirmed = await safeConfirmAsync(
        [
          next === "full" ? labels.fullConfirm : labels.autoConfirm,
          next === "full" && globalChat && labels.globalFolder,
          labels.review,
        ].filter(Boolean).join("\n\n"),
        { source: "Composer", action: next === "full" ? "enable_full_access" : "toggle_auto_review" },
      );
      // Native confirmation may resolve after a workspace or session switch.
      if (!confirmed || !root.current || permissionOwner(useAppStore.getState()) !== owner) return;
    }
    if (next === "full") setFullAccess(true);
    else onToggleAutoApprove(next === "auto");
  }

  const accessLabel = `${labels.title} · ${labels[mode][0]}`;
  const locked = running && autoReview;
  const [toggleLabel, toggleHint] = mode === "full" ? labels.full : labels.auto;
  return (
    <div
      ref={root}
      data-testid="composer-permissions"
      className="flex shrink-0 items-center gap-0.5"
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={event => {
        if (open && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          dismiss();
        }
      }}
    >
      <button
        type="button"
        data-testid="composer-auto-review-toggle"
        onClick={() => void choose(autoReview ? "default" : "auto")}
        disabled={locked}
        className={`flex h-7 shrink-0 items-center justify-center rounded-[7px] transition-colors disabled:cursor-not-allowed ${mode === "full"
          ? "gap-1 border border-current bg-amber-500/10 px-1.5 text-[11px] font-semibold hover:bg-amber-500/20 focus-visible:outline-2"
          : `panel-tab-icon-button w-7 p-0 disabled:opacity-70 ${autoReview ? "is-active" : ""}`}`}
        style={mode === "full" ? { color: warningColor } : undefined}
        title={`${toggleLabel} · ${locked ? labels.locked : toggleHint} ${labels.review}`}
        aria-label={toggleLabel}
        aria-pressed={autoReview}
      >
        <IconShield className="h-4 w-4" aria-hidden="true" />
        {mode === "full" && labels.full[0]}
      </button>
      <button
        ref={trigger}
        type="button"
        data-testid="composer-permissions-trigger"
        title={accessLabel}
        aria-label={accessLabel}
        aria-controls={open ? panelId : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          if (!open) onOpen();
          setOpen(!open);
        }}
        className={`panel-tab-icon-button flex h-7 w-5 items-center justify-center rounded-md ${open ? "is-active" : ""}`}
      >
        <IconChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-label={labels.title}
          className="composer-permissions-panel absolute bottom-[calc(100%+10px)] left-0 z-50 max-h-[60vh] w-[min(19rem,calc(100vw-2rem))] overflow-y-auto rounded-xl border border-[var(--surface-border)] bg-[var(--surface-elevated)] p-1.5 text-[var(--surface-text)] shadow-2xl"
        >
          <div className="px-2.5 py-2 text-[12px] font-semibold">{labels.title}</div>
          {modes.map(option => (
            <button
              key={option}
              ref={option === mode ? selected : undefined}
              type="button"
              data-testid={`composer-permissions-${option}`}
              aria-pressed={option === mode}
              disabled={locked || (running && option === "full")}
              onClick={() => void choose(option)}
              className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left outline-offset-[-2px] hover:bg-[var(--surface-3)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-70 ${option === mode ? "bg-[var(--accent-subtle)]" : ""}`}
            >
              <span className="flex-1">
                <span className="block text-[13px] font-semibold" style={option === "full" ? { color: warningColor } : undefined}>{labels[option][0]}</span>
                <span className="block text-[12px] text-[var(--surface-text-muted)]">{labels[option][1]}</span>
              </span>
              <span className="w-4 shrink-0">{option === mode && <IconCheck className="h-4 w-4" aria-hidden="true" />}</span>
            </button>
          ))}
          <div className="mt-1 border-t border-[var(--surface-border)] px-2.5 py-2 text-[11px] text-[var(--surface-text-muted)]">
            {globalChat && <div>{labels.globalFolder}</div>}
            {running && <div>{locked ? labels.locked : labels.fullLocked}</div>}
            {labels.review}
          </div>
        </div>
      )}
    </div>
  );
}
