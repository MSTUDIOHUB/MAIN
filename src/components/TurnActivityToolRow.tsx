import { useMemo, useState } from "react";
import { fullToolTarget } from "../lib/chat/chatToolSummary";
import { classifyChatError } from "../lib/chatFeedback";
import { getDiffStats } from "../lib/diff";
import type { TaskBlock } from "../lib/taskTypes";
import { getToolPresentationLabel, isShellCommandTool, type ToolPresentationLanguage } from "../lib/toolPresentation";
import { buildToolResultPresentation } from "../lib/toolResultPresentation";
import { summarizeBrowserFailureForUi } from "../lib/toolUiGrouping";
import { useAppStore } from "../store/useAppStore";
import { IconChevronRight, IconCode, IconDiff, IconFileText, IconFolder, IconSearch, IconTerminal, IconTool } from "./Icons";
import { renderCompactMarkdownInline } from "./compactMarkdown";
import { TurnCopyButton } from "./TurnCopyButton";

export type ActivityTool = Extract<TaskBlock, { type: "tool" }>;
type Language = ToolPresentationLanguage;

export function toolName(block: ActivityTool) {
  return block.executionName || block.toolName;
}

// Keep the distinguishing end of long, similar invocations in view. Only
// the preview folds whitespace. Expansion and copying use the source text.
function CommandPreview({ target }: { target: string }) {
  const text = target.replace(/\s+/g, " ").trim();
  if (text.length <= 50) return text;
  const suffix = Array.from(text).slice(-32).join("");
  const tail = suffix.replace(/^\S{1,10}(?=\s)/, "");
  return (
    <span className="flex min-w-0">
      <span className="min-w-0 overflow-hidden text-ellipsis whitespace-pre">{text.slice(0, -tail.length)}</span>
      <span className="max-w-[55%] shrink-0 overflow-hidden text-ellipsis whitespace-pre">{tail}</span>
    </span>
  );
}

function OperationIcon({ name, label }: { name: string; label: string }) {
  const Icon = isShellCommandTool(name) ? IconTerminal
    : name === "list_directory" || name === "get_project_skeleton" ? IconFolder
    : name.includes("search") ? IconSearch : name.startsWith("read_") ? IconFileText
    : name === "write_file" || name === "replace_in_file" || name === "apply_patch" ? IconCode : IconTool;
  return <span title={label} className="mt-0.5 shrink-0 text-[var(--surface-text-muted)]"><Icon aria-hidden="true" className="size-3.5" /></span>;
}

function DebugDetails({ text, language }: { text: string; language: Language }) {
  const [open, setOpen] = useState(false);
  return (
    <details data-testid="tool-debug-details" onToggle={event => setOpen(event.currentTarget.open)}
      className="min-w-0 text-[11px] text-[var(--surface-text-muted)]">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-md py-1 hover:text-[var(--surface-text)] focus-visible:outline-[var(--accent)] [&::-webkit-details-marker]:hidden">
        <IconChevronRight aria-hidden="true" className={open ? "size-3.5 rotate-90" : "size-3.5"} />
        {language === "zh" ? "调试详情" : "Debug details"}
      </summary>
      {open && <pre className="max-h-64 select-text overflow-auto whitespace-pre-wrap py-1 font-mono leading-5 text-[var(--surface-text)] [overflow-wrap:anywhere]">{text}</pre>}
    </details>
  );
}

export function ActivityRequestFailure({ block, language }: { block: ActivityTool; language: Language }) {
  const [open, setOpen] = useState(false);
  const activeProfile = useAppStore(state => state.config.activeProfile);
  const info = classifyChatError(`${block.target || ""}\n${block.message || ""}`, { language, activeProfile });
  return (
    <div className="min-w-0 text-[12px] text-[var(--surface-text)]">
      <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left focus-visible:-outline-offset-2">
        {info.title}
        <IconChevronRight aria-hidden="true" className={open ? "size-3.5 rotate-90" : "size-3.5"} />
      </button>
      {open && (
        <div className="space-y-1 px-3 pb-2 text-[var(--surface-text-muted)] [overflow-wrap:anywhere]">
          <div>{info.detail}</div>
          {info.settingsTab && info.actionLabel && (
            <button type="button" className="text-[var(--accent)]" onClick={() => {
              const store = useAppStore.getState();
              store.setSettingsTab(info.settingsTab!);
              store.setIsSettingsOpen(true);
            }}>{info.actionLabel}</button>
          )}
          {block.message && block.message !== info.detail && (
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap font-mono text-[11px]">{block.message}</pre>
          )}
        </div>
      )}
    </div>
  );
}

function distinctPurpose(block: ActivityTool) {
  const text = (block.why || block.intentSummary || "").trim();
  // The runtime's default title restates the operation and its exact target.
  if (!text || text === block.target || text === block.message || text === block.observationSummary) return "";
  if (/^(?:对 `.*` 执行 [\w.-]+|使用 `.*` 执行验证|Run [\w.-]+ on `.*`|Validate with `.*`)$/s.test(text)) return "";
  return text;
}

function ActivityOutput({ block, language }: { block: ActivityTool; language: Language }) {
  const name = toolName(block);
  const failed = block.toolStatus === "failed" || block.toolStatus === "rejected";
  const running = block.toolStatus === "running";
  const result = useMemo(() => buildToolResultPresentation({
    toolName: name, message: block.message, language,
  }), [name, block.message, language]);
  const purpose = distinctPurpose(block);
  const browser = failed && name === "browser_evaluate" && !block.toolOutcome
    ? summarizeBrowserFailureForUi({ ...block, language }) : null;
  const debug = block.diagnosticDetails || (failed && !block.toolOutcome
    ? block.message || block.observationSummary || block.evidence
    : result.kind === "text" && result.parsed ? block.message : "");
  const sections = failed || running ? [] : result.sections.filter(section => section.text.trim() !== block.target);
  const note = block.observationSummary || block.evidence;
  const showNote = !failed && note && !block.message?.startsWith(note) && note !== purpose && note !== block.target &&
    !result.meta.includes(note) && !sections.some(section => section.text.includes(note));
  const meta = failed || running ? [] : result.meta.filter(item => item !== note && !sections.some(section => section.text === item));
  if (!purpose && !browser && !debug && !showNote && !sections.length && !meta.length) return null;
  return (
    <div className="min-w-0 space-y-1 px-3 pb-2 text-[12px] leading-5 text-[var(--surface-text-muted)] [overflow-wrap:anywhere]">
      {purpose && <div data-testid="tool-intent-summary" className="whitespace-pre-wrap">{renderCompactMarkdownInline(purpose, "tool-purpose")}</div>}
      {browser && <div>{[browser.action, browser.selector, browser.reason, browser.repeatCount > 1 && `×${browser.repeatCount}`].filter(Boolean).join(" · ")}</div>}
      {showNote && <div className="whitespace-pre-wrap">{note}</div>}
      {meta.length > 0 && <div className="text-[11px]">{meta.join(" · ")}</div>}
      {sections.map((section, index) => (
        <div key={index} className="min-w-0">
          {section.label && (sections.length > 1 || section.tone === "error") && <div className="text-[11px]">{section.label}</div>}
          <pre className={`max-h-64 select-text overflow-auto whitespace-pre-wrap font-mono leading-5 ${section.tone === "error" ? "text-[#f87171]" : "text-[var(--surface-text)]"}`}>{section.text}</pre>
        </div>
      ))}
      {debug && <DebugDetails text={debug} language={language} />}
    </div>
  );
}

function DiffButton({ block, language }: { block: ActivityTool; language: Language }) {
  const openDiff = useAppStore(state => state.openDiffForTask);
  const stats = useMemo(() => block.diff && getDiffStats(block.diff.old, block.diff.new), [block.diff]);
  if (!stats) return null;
  const label = language === "zh" ? "查看 Diff" : "Open Diff";
  return (
    <button type="button" title={label} aria-label={label} onClick={() => openDiff(block.id)}
      className="turn-action-icon-button inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] tabular-nums">
      <IconDiff aria-hidden="true" className="size-3.5" />
      <span className="text-[#10b981]">+{stats.added}</span>
      <span className="text-[#f87171]">-{stats.removed}</span>
    </button>
  );
}

export function TurnActivityToolRow({ block, language, grouped, showVerb, repeats, cached }: {
  block: ActivityTool;
  language: Language;
  grouped: boolean;
  showVerb: boolean;
  repeats?: ActivityTool[];
  cached?: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const name = toolName(block);
  const zh = language === "zh";
  const command = isShellCommandTool(name);
  const running = block.toolStatus === "running";
  const issue = block.toolStatus === "failed" || block.toolStatus === "rejected";
  const target = command && block.target ? block.target : fullToolTarget(block.target, name, language);
  const verb = getToolPresentationLabel(name, language);
  const canToggle = !issue && !running && !!(block.message || block.observationSummary || block.evidence || block.diagnosticDetails ||
    distinctPurpose(block) || (grouped && target.length > 50) || (repeats && repeats.length > 1));
  const open = expanded || running || issue;
  const wrap = open || !grouped || !canToggle;
  const label = zh ? `${verb}：${target}` : `${verb}: ${target}`;
  const content = (
    <>
      {showVerb && <OperationIcon name={name} label={verb} />}
      <span data-testid="turn-archive-step-intent" className={`min-w-0 flex-1 font-mono text-[12.5px] text-[var(--surface-text-strong)] ${wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "truncate"}`}>
        {command && !wrap ? <CommandPreview target={target} /> : target}
      </span>
      {repeats && repeats.length > 1 ? (
        <span data-testid="read-context-item-repeat" className="shrink-0 text-[11px] text-[var(--surface-text-muted)]">
          ×{repeats.length}{cached ? (zh ? ` · 缓存 ${cached}` : ` · ${cached} cached`) : ""}
        </span>
      ) : null}
      {grouped && (running || issue) && (
        <span data-testid="tool-status-label" className={running ? "text-[var(--accent)]" : "text-[#f87171]"}>
          {running ? (zh ? "执行中" : "Running") : (zh ? "异常" : "Issue")}
        </span>
      )}
      {canToggle && <IconChevronRight className={`mt-0.5 size-3.5 text-[var(--surface-text-muted)] ${open ? "rotate-90" : ""}`} aria-hidden="true" />}
    </>
  );
  const classes = "flex min-w-0 flex-1 items-start gap-2 px-3 py-2 text-left leading-5";
  return (
    <div data-testid="activity-tool-row" className="min-w-0">
      <div className="flex min-w-0 items-start pr-2">
        {canToggle ? (
          <button type="button" aria-expanded={open} aria-label={label} title={target}
            onClick={() => setExpanded(value => !value)}
            className={`${classes} rounded-lg hover:bg-[color-mix(in_srgb,var(--surface-text)_4%,transparent)] focus-visible:outline-[var(--accent)] focus-visible:-outline-offset-2`}>
            {content}
          </button>
        ) : <div className={`${classes} select-text`}>{content}</div>}
        {command && block.target && (
          <div className="shrink-0 pt-1.5">
            <TurnCopyButton testId="activity-copy-command" title={zh ? "复制命令" : "Copy command"} text={block.target} language={language} />
          </div>
        )}
        {block.diff && block.toolStatus === "executed" && (
          <div className="shrink-0 pt-1.5"><DiffButton block={block} language={language} /></div>
        )}
      </div>
      {open && (repeats || [block]).map((item, index, all) => {
        // A path can be read in several windows. Collapse identical receipts
        // only, preserving every distinct result and its diagnostics.
        const same = all.findIndex(other => item.message === other.message && item.observationSummary === other.observationSummary &&
          item.diagnosticDetails === other.diagnosticDetails && item.evidence === other.evidence && item.why === other.why &&
          item.intentSummary === other.intentSummary);
        return same === index ? <ActivityOutput key={item.id} block={item} language={language} /> : null;
      })}
    </div>
  );
}
