import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { getLocalReasoningPreview } from "../lib/capsuleLiveActivity";
import { useAppStore } from "../store/useAppStore";
import { IconChevronDown } from "./Icons";
import ToggleSwitch from "./ToggleSwitch";
import type { ReasoningSource } from "./capsuleReasoningSources";

type Language = "zh" | "en";

export function CapsuleReasoningStatus({ source, language, expanded, onToggle }: {
  source: ReasoningSource;
  language: Language;
  expanded: boolean;
  onToggle: () => void;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const { activity, childLabel } = source;
  const stats = activity.reasoning;
  if (!stats || stats.finishedAt !== undefined) return null;
  const zh = language === "zh";
  const age = Math.floor((now - stats.lastAt) / 1000);
  const elapsed = Math.max(0, Math.floor((Math.max(now, stats.lastAt) - stats.startedAt) / 1000));
  const mins = Math.floor(elapsed / 60);
  const seconds = elapsed % 60;
  const label = zh ? "查看本地模型思考详情" : "View local model reasoning";
  const summary = (
    <span data-testid="capsule-reasoning-status" className="inline-flex min-w-0 flex-wrap items-baseline gap-x-1.5 tabular-nums">
      {childLabel && <span className="max-w-36 truncate">{childLabel}</span>}
      <span className="font-medium text-[var(--surface-text-strong)]">
        {zh ? "正在思考" : "Thinking"} {mins > 0 && (zh ? `${mins} 分 ` : `${mins}m `)}{zh ? `${seconds} 秒` : `${seconds}s`}
      </span>
      <span>· {stats.chars.toLocaleString(zh ? "zh-CN" : "en")} {zh ? "字符" : "chars"}</span>
      {age >= 10 && <span className="text-[var(--surface-text-muted)]">· {zh ? `${age} 秒前更新` : `Updated ${age}s ago`}</span>}
    </span>
  );
  if (!activity.localReasoning) return summary;
  return (
    <button type="button" aria-expanded={expanded} aria-haspopup="dialog" aria-controls="run-status-popover"
      title={label} aria-label={label}
      onClick={event => { event.stopPropagation(); onToggle(); }}
      className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded text-left text-[var(--surface-text)] hover:text-[var(--accent-light)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]">
      {summary}
      <IconChevronDown aria-hidden="true" className={`size-3.5 shrink-0 text-[var(--accent-light)] ${expanded ? "" : "rotate-180"}`} />
    </button>
  );
}

// Keep the text outside the shared feedback history, including when the user
// stops following the tail. End the reading session with this dispatch.
function ReasoningPreview({ source, language }: { source: ReasoningSource; language: Language }) {
  const zh = language === "zh";
  const viewport = useRef<HTMLDivElement>(null);
  const [paused, setPaused] = useState<string | null>(null);
  const text = paused ?? getLocalReasoningPreview(source.activity);
  useLayoutEffect(() => {
    const el = viewport.current;
    if (el && paused === null) el.scrollTop = el.scrollHeight;
  }, [text, paused]);
  return (
    <>
      <div ref={viewport} tabIndex={0} role="region" aria-label={zh ? "本次请求的思考内容" : "Reasoning for this request"}
        data-testid="capsule-reasoning-preview" aria-live="off"
        className="mt-2 max-h-[min(14rem,calc(var(--capsule-available-height)*0.28))] select-text overflow-y-auto overscroll-contain whitespace-pre-wrap rounded-lg bg-[var(--surface-3)] p-2.5 leading-5 [overflow-wrap:anywhere]"
        onScroll={event => {
          const el = event.currentTarget;
          const atEnd = el.scrollHeight - el.clientHeight - el.scrollTop <= 3;
          setPaused(atEnd ? null : text);
        }}
      >
        {text || <span className="text-[var(--surface-text-muted)]">
          {zh ? "等待本次请求的思考内容…" : "Waiting for reasoning from this request…"}
        </span>}
      </div>
      {paused !== null
        ? <button type="button" data-testid="capsule-reasoning-resume" onClick={() => setPaused(null)}
            className="mt-1 rounded-md px-2 text-[var(--accent-light)] hover:bg-[var(--surface-3)]">
            {zh ? "回到最新" : "Jump to latest"}
          </button>
        : text && text.length < (source.activity.reasoning?.chars ?? 0) && (
          <p className="mt-1 text-[11px] text-[var(--surface-text-muted)]">{zh ? "仅显示最近的内容" : "Showing recent text only"}</p>
        )}
    </>
  );
}

export function LocalReasoningDetails({ sources, language }: { sources: ReasoningSource[]; language: Language }) {
  const enabled = useAppStore(s => s.config.showLocalReasoningDetails === true);
  const setConfig = useAppStore(s => s.setConfig);
  const [selected, setSelected] = useState("");
  const local = sources.filter(source => source.activity.localReasoning);
  const source = local.find(item => item.activity.key === selected) ??
    local.find(item => item.activity.reasoning && item.activity.reasoning.finishedAt === undefined) ?? local[0];
  if (!source) return null;
  const zh = language === "zh";
  const label = zh ? "显示本地模型思考详情" : "Show local model reasoning";
  return (
    <section className="mb-2 shrink-0 border-b border-[var(--surface-border-soft)] px-1 pb-2.5">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="font-medium text-[var(--surface-text-strong)]">{label}</div>
          <p className="mt-0.5 text-[11px] text-[var(--surface-text-muted)]">
            {zh ? "仅在此设备查看，内容可能包含敏感信息。" : "Only on this device. May contain sensitive information."}
          </p>
        </div>
        <ToggleSwitch aria-label={label} data-testid="capsule-reasoning-toggle" checked={enabled}
          onCheckedChange={checked => setConfig({ showLocalReasoningDetails: checked })} />
      </div>
      {enabled && (local.length > 1
        ? <select className="mt-2 max-w-full rounded-md bg-[var(--surface-3)] p-1"
            aria-label={zh ? "选择模型请求" : "Choose model request"} value={source.activity.key}
            onChange={event => setSelected(event.target.value)}>
            {local.map(item => <option key={item.activity.key} value={item.activity.key}>
              {item.childLabel ?? (zh ? "主任务" : "Main task")}
            </option>)}
          </select>
        : source.childLabel && <p className="mt-2 truncate">{source.childLabel}</p>)}
      {enabled && <ReasoningPreview key={source.activity.key} source={source} language={language} />}
    </section>
  );
}
