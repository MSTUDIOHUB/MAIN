import { useEffect, useId, useLayoutEffect, useRef } from "react";
import { IconCheck, IconShield } from "./Icons";
import "./SessionPermissionMenu.css";

const modes = ["default", "auto", "full"] as const;
export type PermissionMode = typeof modes[number];

export const permissionCopy = {
  zh: {
    title: "会话权限",
    default: ["默认", "需要审批时，由你确认。"],
    auto: ["自动审查", "自动批准授权范围内的常规操作。"],
    full: ["完全访问", "可在工作区外读写文件、运行命令。"],
    desktopOnly: "仅限电脑，请在 MAIN 桌面端开启。",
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
    desktopOnly: "Desktop only. Enable this in MAIN on your computer.",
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

const warningColor = "color-mix(in srgb, #e79416 55%, var(--surface-text-strong))";

// This component only presents choices. Each client confirms and applies its
// own change against the current session, with the host as the authority.
export function SessionPermissionMenu({
  language, mode, globalChat, remote, running, disabledReason, open, onOpenChange, onSelect,
}: {
  language: "zh" | "en";
  mode: PermissionMode;
  globalChat?: boolean;
  remote?: boolean;
  running?: boolean;
  disabledReason?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (mode: PermissionMode) => void;
}) {
  const text = permissionCopy[language];
  const panelId = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const selected = useRef<HTMLButtonElement>(null);
  const label = disabledReason || `${text.title} · ${text[mode][0]}`;

  useLayoutEffect(() => {
    if (open) selected.current?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (disabledReason) { onOpenChange(false); return; }
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) onOpenChange(false);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open, disabledReason, onOpenChange]);

  function dismiss() {
    onOpenChange(false);
    trigger.current?.focus({ preventScroll: true });
  }

  return (
    <div
      ref={root}
      data-testid="composer-permissions"
      className="session-permissions"
      onBlur={event => {
        if (open && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) onOpenChange(false);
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
        ref={trigger}
        type="button"
        data-testid="composer-auto-review-toggle"
        className={mode === "full" ? "permission-full-trigger" : `panel-tab-icon-button permission-trigger${mode === "auto" || open ? " is-active" : ""}`}
        style={mode === "full" ? { color: warningColor } : undefined}
        title={label}
        aria-label={label}
        aria-pressed={mode !== "default"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        disabled={!!disabledReason}
        onClick={() => onOpenChange(!open)}
      >
        <IconShield className="icon" aria-hidden="true" />
        {mode === "full" && text.full[0]}
      </button>
      {open && !disabledReason && (
        <div id={panelId} role="dialog" aria-label={text.title} className="composer-permissions-panel">
          <div className="permission-heading">{text.title}</div>
          {modes.map(option => {
            const [title, hint] = option === "full" && globalChat ? text.globalFull : text[option];
            const desktopOnly = remote && option === "full";
            return (
              <button
                key={option}
                ref={option === mode ? selected : undefined}
                type="button"
                data-testid={`composer-permissions-${option}`}
                aria-pressed={option === mode}
                disabled={desktopOnly || (running && option === "full")}
                onClick={() => {
                  dismiss();
                  if (option !== mode) onSelect(option);
                }}
              >
                <span>
                  <strong style={option === "full" && !desktopOnly ? { color: warningColor } : undefined}>{title}</strong>
                  <small>{desktopOnly ? text.desktopOnly : hint}</small>
                </span>
                {option === mode && <IconCheck className="icon" aria-hidden="true" />}
              </button>
            );
          })}
          <div className="permission-note">
            {globalChat && !remote && <div>{text.globalFolder}</div>}
            {running && !remote && <div>{text.fullLocked}</div>}
            {text.review}
          </div>
        </div>
      )}
    </div>
  );
}
