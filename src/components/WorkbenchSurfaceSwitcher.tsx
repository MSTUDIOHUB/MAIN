import { type RefObject, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconCanvas, IconCheck, IconConversation, IconLogoM } from "./Icons";
import "./WorkbenchSurfaceSwitcher.css";

interface Props {
  zh: boolean;
  canvas: boolean;
  // The parent keeps this ref when the button moves to another panel.
  triggerRef: RefObject<HTMLButtonElement | null>;
  onSelect?: (canvas: boolean) => void;
}

export function WorkbenchSurfaceSwitcher({ zh, canvas, triggerRef, onSelect }: Props) {
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const canSwitch = !!onSelect;

  useLayoutEffect(() => {
    if (!open) return;
    const button = triggerRef.current;
    const menu = menuRef.current;
    if (!button || !menu) {
      setOpen(false);
      return;
    }
    // The sidebar can be narrower than the popup. Anchor the portal to the
    // visible viewport and keep the desktop Canvas rail clear.
    const viewport = window.visualViewport;
    const rail = button.closest(".canvas-rail-head");
    const position = () => {
      const rect = button.getBoundingClientRect();
      const left = (viewport?.offsetLeft ?? 0) + 8;
      const top = (viewport?.offsetTop ?? 0) + 8;
      const right = left + (viewport?.width ?? window.innerWidth) - 16;
      const bottom = top + (viewport?.height ?? window.innerHeight) - 16;
      const x = rail ? rail.getBoundingClientRect().right + 8 : rect.left;
      const y = rail ? rect.top : rect.bottom + 6;
      menu.style.maxWidth = `${right - left}px`;
      menu.style.left = `${Math.max(left, Math.min(x, right - menu.offsetWidth))}px`;
      const above = !rail && y + menu.scrollHeight > bottom && rect.top - top > bottom - y;
      const height = above ? rect.top - 6 - top : bottom - y;
      menu.style.maxHeight = `calc(${height}px - var(--safe-bottom, 0px))`;
      menu.style.top = `${Math.max(top, above ? rect.top - 6 - menu.offsetHeight : y)}px`;
    };
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (!button.contains(target) && !menu.contains(target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      button.focus({ preventScroll: true });
    };
    position();
    menu.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
    const observer = new ResizeObserver(position);
    observer.observe(rail ?? button);
    window.addEventListener("resize", position);
    viewport?.addEventListener("resize", position);
    viewport?.addEventListener("scroll", position);
    // WebKit can blur a button without focusing the next one during a tap.
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      viewport?.removeEventListener("resize", position);
      viewport?.removeEventListener("scroll", position);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open, triggerRef, canSwitch]);

  const brand = <span className="canvas-surface-mark">
    <IconLogoM className="canvas-surface-logo" viewBox="194 205 130 117" aria-hidden="true" />
    {!canvas && <span className="canvas-surface-brand">AIN</span>}
  </span>;
  if (!onSelect) return <span className="canvas-surface-trigger" role="img" aria-label="MAIN">{brand}</span>;
  const label = zh
    ? (canvas ? "切换工作台 · 返回 MAIN 会话" : "切换工作台 · 打开 MAIN Canvas")
    : (canvas ? "Switch view · Back to MAIN chat" : "Switch view · Open MAIN Canvas");

  return <>
    <button type="button" ref={triggerRef} aria-label={label} title={zh ? "切换工作台" : "Switch view"}
      aria-haspopup="menu" aria-controls={open ? menuId : undefined} aria-expanded={open}
      data-testid="workbench-surface-menu-button"
      className={`canvas-surface-trigger${canvas ? " canvas-rail-mode" : ""}`}
      onClick={() => setOpen(value => !value)}
      onKeyDown={event => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        setOpen(true);
      }}>{brand}</button>
    {open && createPortal(
      <div id={menuId} ref={menuRef} role="menu" className="canvas-surface-menu"
        aria-label={zh ? "工作台视图" : "Workbench view"}
        onKeyDown={event => {
          if (event.key === "Tab") {
            setOpen(false);
            triggerRef.current?.focus({ preventScroll: true });
            return;
          }
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          const items = event.currentTarget.querySelectorAll("button");
          (items[0] === document.activeElement ? items[1] : items[0]).focus();
        }}>
        {[false, true].map(showCanvas =>
          <button key={String(showCanvas)} type="button" role="menuitemradio" tabIndex={-1}
            aria-label={showCanvas ? "MAIN Canvas" : "MAIN"} aria-checked={showCanvas === canvas}
            aria-describedby={`${menuId}-${showCanvas}`}
            onClick={() => {
              setOpen(false);
              onSelect(showCanvas);
              requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
            }}>
            {showCanvas ? <IconCanvas className="surface-icon" aria-hidden="true" />
              : <IconConversation className="surface-icon" aria-hidden="true" />}
            <span>
              {showCanvas ? "MAIN Canvas" : "MAIN"}
              <small id={`${menuId}-${showCanvas}`}>
                {showCanvas ? (zh ? "节点与关系图" : "Nodes and diagrams") : (zh ? "会话与代码" : "Chat and code")}
              </small>
            </span>
            {showCanvas === canvas && <IconCheck className="surface-icon" aria-hidden="true" />}
          </button>)}
      </div>, document.body)}
  </>;
}
