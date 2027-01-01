import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { getWorkspaceEngineManualBinding, subscribeWorkspaceEngineManual } from "../../lib/engineManualBinding";
import { engineManualName } from "../EngineManualPanel";
import { IconBook, IconEllipsis, IconGlobe, IconSubagent } from "../Icons";
import "./CanvasChatTools.css";

interface Props {
  canvas: boolean;
  zh: boolean;
  workspace?: string;
  session?: string;
  web: boolean;
  delegates: boolean;
  onOpen: () => void;
  onClose: () => void;
  guideOpen: boolean;
  guideReturn: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}

/** Keep the existing chat controls mounted so a download or session setting
 * survives a surface change. Only the toolbar presentation belongs to Canvas. */
export default function CanvasChatTools({ canvas, zh, workspace, session, web, delegates, onOpen, onClose, guideOpen, guideReturn, children }: Props) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const id = useId();
  const selected = useSyncExternalStore(subscribeWorkspaceEngineManual, () => canvas ? getWorkspaceEngineManualBinding(workspace) : null);
  const title = zh ? "对话工具" : "Chat tools";
  const active = [
    web && (zh ? "网络搜索" : "Web search"),
    delegates && (zh ? "子智能体" : "Subagents"),
    selected && engineManualName(selected, zh ? "zh" : "en"),
  ].filter(Boolean);
  useEffect(() => setOpen(false), [canvas, session, workspace, guideOpen]);
  useEffect(() => {
    if (!open) return;
    function dismiss(event: Event) {
      if (event.target instanceof Node && !container.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [open]);
  return <div ref={container} className={canvas ? "canvas-chat-tools" : "contents"}
    onKeyDown={e => {
      if (!open || e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      onClose();
      guideReturn.current?.focus();
    }}>
    {canvas && <button type="button" ref={guideReturn} className="canvas-chat-trigger panel-tab-icon-button"
      data-testid="canvas-chat-trigger" aria-label={title} aria-controls={id} aria-expanded={open}
      title={[title, ...active].join(" · ")} aria-description={active.join(" · ")}
      onClick={() => {
        if (open) onClose(); else onOpen();
        setOpen(!open);
      }}>
      {!active.length && <IconEllipsis className="h-4 w-4" aria-hidden="true" />}
      {web && <IconGlobe className="h-4 w-4" aria-hidden="true" />}
      {delegates && <IconSubagent className="h-4 w-4" aria-hidden="true" />}
      {selected && <IconBook className="h-4 w-4" aria-hidden="true" />}
      <span>{zh ? "工具" : "Tools"}</span>
    </button>}
    <div className={canvas ? "canvas-chat-list" : "contents"} id={id} hidden={canvas && !open}
      role={canvas ? "group" : undefined} aria-label={canvas ? title : undefined}>
      {canvas && <header><strong>{title}</strong><small>{zh ? "2D 绘图独立运行" : "2D studio runs separately"}</small></header>}
      {children}
    </div>
  </div>;
}
