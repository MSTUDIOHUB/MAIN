import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createIcon, IconCheck, IconClose, IconCopy, IconExpand, IconInfo } from "./Icons";
import MarkdownRenderer from "./MarkdownRenderer";
import "./DocumentReader.css";

const Outline = createIcon(<path d="M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11" />);

type Section = { label: string; level: number; target: HTMLElement };

function CopyButton({ text, label, zh }: { text: string; label: string; zh: boolean }) {
  const [feedback, setFeedback] = useState<"copied" | "error">();
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(undefined), 1800);
    return () => clearTimeout(timer);
  }, [feedback]);
  const title = feedback === "copied" ? zh ? "已复制" : "Copied"
    : feedback === "error" ? zh ? "复制失败" : "Copy failed" : label;
  const Glyph = feedback === "copied" ? IconCheck : feedback === "error" ? IconInfo : IconCopy;
  return <button type="button" title={title} aria-label={title} onClick={async () => {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback("copied");
    } catch { setFeedback("error"); }
  }}><Glyph className="size-4" /></button>;
}

// Keep the complete heading on hover and in the document. In a narrow
// outline, show just the filename for workspace paths.
function outlineLabel(label: string): string {
  return label.replace(/(^|[\s(])(?:[\w.\-]+[\\/])+([^\s/\\]+\.[\w-]+)/gu, "$1$2");
}

export default function DocumentReader({ kind, title, subtitle, text, zh, toolbar, children, renderDocument, path, sourceId }: {
  kind: "subagent" | "plan";
  title: string;
  subtitle: string;
  text: string;
  zh: boolean;
  toolbar: (actions: ReactNode) => ReactNode;
  /** Panel-only details, such as progress and draft controls, stay mounted while reading. */
  children?: ReactNode;
  renderDocument?: (expanded: boolean) => ReactNode;
  path?: string;
  sourceId?: string;
}) {
  const plan = kind === "plan";
  const [expanded, setExpanded] = useState(false);
  const [outline, setOutline] = useState(false);
  const [sections, setSections] = useState<Section[]>([]);
  const dialog = useRef<HTMLDialogElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const position = useRef<number | null>(null);
  const [current, setCurrent] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);

  function resize(open: boolean) {
    const box = scroller.current;
    if (box) {
      const range = box.scrollHeight - box.clientHeight;
      if (open || range > 0) position.current = box.scrollTop / Math.max(1, range);
    }
    setOutline(false);
    setExpanded(open);
  }

  useLayoutEffect(() => {
    const modal = dialog.current;
    if (modal && !modal.open) modal.showModal();
    const box = scroller.current!;
    if (position.current !== null) {
      box.scrollTop = position.current * (box.scrollHeight - box.clientHeight);
      if (!expanded) expandButton.current?.focus({ preventScroll: true });
    }
    return () => { modal?.close(); };
  }, [expanded]);

  // Derive the outline from rendered headings so code fences and table rows are excluded.
  useLayoutEffect(() => {
    const headings = scroller.current!.querySelectorAll<HTMLElement>("[data-markdown-heading-level]");
    setSections(Array.from(headings, target => ({
      label: (target.dataset.markdownHeadingText ?? target.textContent ?? "").trim(),
      level: Number(target.dataset.markdownHeadingLevel), target,
    })).filter(item => item.label));
  }, [expanded, text, sourceId, renderDocument]);

  useLayoutEffect(() => {
    if (sections.length < 2) return;
    const box = scroller.current!;
    const update = () => {
      const range = box.scrollHeight - box.clientHeight;
      const edge = box.getBoundingClientRect().top + 50;
      let index = 0;
      while (index + 1 < sections.length && sections[index + 1].target.getBoundingClientRect().top <= edge) index++;
      setCurrent(range > 1 && range - box.scrollTop < 2 ? sections.length - 1 : index);
    };
    const observer = new ResizeObserver(update);
    observer.observe(box);
    box.addEventListener("scroll", update);
    update();
    return () => { observer.disconnect(); box.removeEventListener("scroll", update); };
  }, [expanded, sections]);

  useEffect(() => {
    if (!outline) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOutline(false);
      trigger.current?.focus();
    };
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [outline]);

  function jump(target: HTMLElement) {
    const box = scroller.current!;
    box.scrollTop += target.getBoundingClientRect().top - box.getBoundingClientRect().top - 20;
    if (outline) box.focus({ preventScroll: true });
    setOutline(false);
  }

  const tocLabel = plan ? zh ? "计划目录" : "Plan outline" : zh ? "报告目录" : "Report outline";
  const copyLabel = plan ? zh ? "复制计划" : "Copy plan" : zh ? "复制报告" : "Copy report";
  const zoomLabel = expanded ? zh ? "退出阅读" : "Close reader" : zh ? "展开阅读" : plan ? "Expand plan" : "Expand report";
  const hasOutline = sections.length > 1;
  const top = Math.min(...sections.map(section => section.level));
  const contents = hasOutline && <nav className="reader-contents" aria-label={tocLabel}>
    <h3>{zh ? "目录" : "Contents"}</h3>
    {sections.map(({ label, level, target }, index) => (
      <button key={index} type="button" aria-current={current === index ? "location" : undefined}
        onClick={() => jump(target)} style={{ paddingLeft: 10 + 12 * (level - top) }} title={label}>{outlineLabel(label)}</button>
    ))}
  </nav>;
  const actions = !!text && (
    <div className="reader-actions">
      {hasOutline && <button type="button" ref={trigger} className="reader-outline-button" data-testid={kind + "-outline"}
        aria-label={tocLabel} aria-expanded={outline} title={tocLabel}
        onClick={() => setOutline(!outline)}><Outline className="size-4" /></button>}
      <CopyButton text={text} label={copyLabel} zh={zh} />
      <button type="button" ref={expandButton} data-testid={kind + "-expand"} aria-label={zoomLabel} title={zoomLabel}
        onClick={() => resize(!expanded)}>{expanded ? <IconClose className="size-4" /> : <IconExpand className="size-4" />}</button>
    </div>
  );
  const body = (modal: boolean) => (
    <div className="reader-body">
      {modal && contents && <aside>{contents}</aside>}
      {modal === expanded && outline && contents && <div className="reader-popover" onClick={() => setOutline(false)}>{contents}</div>}
      <div className={plan && !modal ? "reader-scroll plan-panel-scroll" : "reader-scroll"}
        data-testid={plan && !modal ? "plan-panel-scroll" : undefined}
        ref={modal === expanded ? scroller : undefined} tabIndex={0}>
        {!modal && children}
        {modal === expanded && !!text && <article className="reader-document" aria-label={title}>
          {renderDocument ? renderDocument(modal) : <MarkdownRenderer content={text} baseFontSize={modal ? 15 : 13} sourceId={sourceId} />}
        </article>}
      </div>
    </div>
  );

  return <>
    {toolbar(expanded ? null : actions)}
    {body(false)}
    {expanded && <dialog className="document-reader" aria-label={title} ref={dialog}
      onCancel={event => { event.preventDefault(); resize(false); }}
      onClick={event => { if (event.target === event.currentTarget) resize(false); }}>
      <header className="reader-header">
        <div className="reader-title"><span title={title}>{title}</span>{subtitle}</div>
        {actions}
      </header>
      {body(true)}
      {path && <footer>{path}</footer>}
    </dialog>}
  </>;
}
