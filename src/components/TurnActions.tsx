import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { createIcon, IconClose } from "./Icons";
import { sha256Hex } from "../lib/sha256";
import { turnIntervals } from "../lib/chat/turnTiming";
import type { RuntimeV2Event } from "../lib/runtime-v2/events";
import type { SubagentRunSnapshot } from "../lib/subagents";
import type { ChatLanguage } from "../types/chat";

const Bookmark = createIcon(<path d="M6 4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17l-6-4-6 4z" />);
const Quote = createIcon(<path d="M4 7h6v6H5l-1 4m10-10h6v6h-5l-1 4" />);
const Time = createIcon(<path d="M3 3v18h18M6 6h5m-2 4h8m-4 4h7m-13 3h6" />);
const action = "turn-action-icon-button inline-flex min-h-6 min-w-6 items-center justify-center rounded-md p-1";
type Language = { language: ChatLanguage };

function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return createPortal(<dialog ref={dialog} aria-label={title} className="turn-sheet" onCancel={onClose}
    onClick={e => { if (e.target === dialog.current) onClose(); }}>
    <div><header><strong>{title}</strong><button type="button" onClick={onClose} aria-label="Close"><IconClose className="size-4" /></button></header>
      {children}</div>
  </dialog>, document.body);
}

const seconds = (ms: number) => ms >= 1000 ? (ms / 1000).toFixed(1) + " s" : Math.round(ms) + " ms";
export function TurnTiming({ language, events, runs }: Language & {
  events?: readonly RuntimeV2Event[]; runs: readonly SubagentRunSnapshot[];
}) {
  const [open, setOpen] = useState(false);
  const zh = language === "zh";
  const title = zh ? "执行时间线" : "Execution timeline";
  const rows = useMemo(() => open ? turnIntervals(events ?? [], runs) : [], [open, events, runs]);
  if (!runs.length && !events?.some(e => e.type === "command.scheduled" &&
      ["execute_tool", "execute_validation", "request_model"].includes(e.command.kind))) return null;
  const start = rows[0]?.start ?? 0;
  const elapsed = Math.max(...rows.map(row => row.end ?? row.start), start) - start;
  const modelCount = rows.filter(r => r.kind === "model").length;
  const tools = rows.filter(r => r.kind === "tool").length;
  return <>
    <button type="button" data-testid="turn-timing" className={action} title={title} aria-label={title}
      onClick={() => setOpen(true)}><Time className="size-3.5" /></button>
    {open && <Sheet title={title} onClose={() => setOpen(false)}>
      <p>{seconds(elapsed)} · {zh ? modelCount + " 次模型请求 · " + tools + " 次工具调用" : modelCount + " model requests · " + tools + " tools"}</p>
      <div className="turn-sheet-body" data-testid="turn-waterfall">
        {rows.map((row, i) => {
          const label = row.kind === "model" ? (zh ? "模型请求" : "Model request")
            : row.kind === "wait" ? (zh ? "等待" : "Wait")
            : row.kind === "child" ? (zh ? "子任务 · " : "Agent · ") + row.name : row.name;
          const duration = row.end == null ? "—" : seconds(row.end - row.start);
          const offset = seconds(row.start - start);
          return <div key={i} className="turn-interval" data-kind={row.kind} data-status={row.status}
            title={label + " · +" + offset + " · " + duration + (row.status ? " · " + row.status : "")}>
            <span className="truncate">{label}</span>
            <div><i style={{ left: (row.start - start) * 100 / (elapsed || 1) + "%",
              width: ((row.end ?? row.start) - row.start) * 100 / (elapsed || 1) + "%" }} /></div>
            <span>{duration}</span>
          </div>;
        })}
      </div>
      <p>{zh ? "从调度到回执，包含等待时间。缺少结束记录时显示 —。" : "Includes waiting from scheduling to receipt. A dash indicates a missing end."}</p>
    </Sheet>}
  </>;
}

export function useTurnBookmarks(sessionKey: string | undefined) {
  const key = "main.turn-bookmarks." + sha256Hex(sessionKey ?? "");
  const [saved, setSaved] = useState<{ key: string; ids: string[] }>();
  const ids = useMemo(() => {
    if (saved?.key === key) return saved.ids;
    try {
      const raw = JSON.parse(localStorage.getItem(key) || "[]");
      if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === "string");
    } catch { /* Keep a session-local list when storage is unavailable. */ }
    return [];
  }, [key, saved]);
  return {
    ids,
    toggle(id: string) {
      const next = ids.includes(id) ? ids.filter(v => v !== id) : [...ids, id];
      setSaved({ key, ids: next });
      try {
        if (next.length) localStorage.setItem(key, JSON.stringify(next));
        else localStorage.removeItem(key);
      } catch { /* The in-memory list still works. */ }
    },
  };
}

export function BookmarkList({ ids, turns, language, jump, toggle }: Language & {
  ids: string[]; turns: { id: string; title?: string; userPrompt?: string }[];
  jump: (id: string) => void; toggle: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const zh = language === "zh";
  const label = zh ? "会话书签" : "Conversation bookmarks";
  if (!ids.length) return null;
  return <>
    <button type="button" className="panel-tab-icon-button flex size-[30px] shrink-0 items-center justify-center rounded-[7px]"
      title={label} aria-label={label} onClick={() => setOpen(true)}><Bookmark className="size-4" /></button>
    {open && <Sheet title={label} onClose={() => setOpen(false)}>
      <div className="turn-sheet-body">{[...ids].reverse().map(id => {
        const turn = turns.find(t => t.id === id);
        return <div key={id} className="flex items-center gap-2">
          <button className="truncate grow text-left p-2 hover:bg-[var(--surface-2)] rounded-lg" type="button"
            onClick={() => { setOpen(false); jump(id); }}>
            {turn?.title || turn?.userPrompt || (zh ? "查看更早的回合" : "Show older turn")}</button>
          <button type="button" className={action} title={zh ? "移除书签" : "Remove bookmark"} onClick={() => toggle(id)}><IconClose className="size-4" /></button>
        </div>;
      })}</div>
    </Sheet>}
  </>;
}

export function turnTag(id: string) { return sha256Hex(id).slice(0, 10); }
export function ReplyActions({ turnId, saved, onSave, getTurn, text, append, language }: Language & {
  turnId: string; saved: boolean; onSave: () => void; getTurn: () => HTMLElement | null;
  text: string; append: (text: string) => void;
}) {
  const zh = language === "zh";
  const marker = zh ? saved ? "移除书签" : "添加书签" : saved ? "Remove bookmark" : "Bookmark";
  const quote = zh ? "引用选中文本或结论" : "Quote selection or conclusion";
  return <>
    <button type="button" title={quote} aria-label={quote} className={action}
      onMouseDown={e => e.preventDefault()}
      onClick={() => {
        const s = window.getSelection();
        const answer = getTurn();
        const selected = s && answer?.contains(s.anchorNode) && answer.contains(s.focusNode) ? s.toString().trim() : "";
        const value = (selected || text).replace(/\r\n?/g, "\n").replace(/^/gm, "> ");
        append("> " + (zh ? "引用" : "Quote") + " · #" + turnTag(turnId) + "\n" + value);
      }}><Quote className="size-3.5" /></button>
    <button type="button" title={marker} aria-label={marker} className={action} aria-pressed={saved}
      onClick={onSave}><Bookmark className="size-3.5" fill={saved ? "currentColor" : "none"} /></button>
  </>;
}
