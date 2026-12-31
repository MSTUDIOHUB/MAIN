import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ComposerAddActions, ComposerModeActions, type ComposerAddAction, type ComposerTaskMode } from "./ComposerAddActions";
import { IconPlus } from "./Icons";

export default function ComposerAddMenu({ zh, project, mode, onOpen, onChoose, onMode }: {
  zh: boolean;
  project: boolean;
  onOpen: () => void;
  mode?: ComposerTaskMode;
  onChoose: (action: Exclude<ComposerAddAction, "mode">) => void;
  onMode: (mode?: ComposerTaskMode) => void;
}) {
  const [panel, setPanel] = useState<"actions" | "mode">();
  const open = !!panel;
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const title = zh ? "附加文件" : "Attach file";
  useLayoutEffect(() => {
    if (panel === "mode") root.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
  }, [panel]);
  useEffect(() => {
    if (!open) return;
    function dismiss(event: Event) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setPanel(undefined);
    }
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [open]);

  return <div ref={root} className="relative shrink-0" onKeyDown={event => {
    if (!open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setPanel(undefined);
      toggle.current?.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="group"] button'));
      const index = buttons.findIndex(button => button === document.activeElement);
      const next = index + (event.key === "ArrowDown" ? 1 : -1);
      buttons[next < 0 ? buttons.length - 1 : next % buttons.length]?.focus();
    }
  }}>
    <button type="button" ref={toggle} title={title} aria-label={title} aria-expanded={open}
      className={"panel-tab-icon-button flex h-7 w-7 items-center justify-center rounded-[7px] p-0 transition-all duration-150" + (open ? " is-active" : "")}
      onClick={() => { if (!open) onOpen(); setPanel(open ? undefined : "actions"); }}>
      <IconPlus className="h-4 w-4" />
    </button>
    {open && <div role="group" aria-label={panel === "mode" ? (zh ? "任务模式" : "Mode") : title} data-testid="composer-add-menu"
      className="absolute bottom-[calc(100%+10px)] left-0 z-50 w-52 max-w-[calc(100vw-80px)] overflow-y-auto max-h-[50vh] rounded-xl border border-[var(--surface-border)] bg-[var(--surface-elevated)] p-1.5 text-xs text-[var(--surface-text)] shadow-xl
        [&>button]:flex [&>button]:w-full [&>button]:items-center [&>button]:gap-2.5 [&>button]:rounded-md [&>button]:px-2.5 [&>button]:py-2 [&>button:hover]:bg-[var(--surface-hover)] [&_svg]:text-[var(--accent-light)] [&_kbd]:ml-auto [&_kbd]:text-[var(--surface-text-muted)]">
      {panel === "mode"
        ? <ComposerModeActions zh={zh} selected={mode} onChoose={next => { setPanel(undefined); onMode(next); }} />
        : <ComposerAddActions zh={zh} project={project} onChoose={action => {
            if (action === "mode") return setPanel("mode");
            setPanel(undefined);
            onChoose(action);
          }} />}
    </div>}
  </div>;
}
