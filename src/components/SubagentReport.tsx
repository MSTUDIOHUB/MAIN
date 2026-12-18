import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { SubagentRunRecord } from "../lib/subagents";
import { createIcon, IconCheck, IconClose, IconExpand, IconInfo } from "./Icons";
import MarkdownRenderer from "./MarkdownRenderer";

const Copy = createIcon(<><rect x="8" y="8" width="12" height="13" rx="2" /><path d="M15 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v9a1 1 0 0 0 1 1h1" /></>);
const Outline = createIcon(<path d="M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11" />);

type View = "report" | "findings" | "adopted";
// Keep the complete heading on hover and in the document. In a narrow
// outline, show just the filename for workspace paths.
function outlineLabel(label: string): string {
  return label.replace(/(^|[\s(])(?:[\w.\-]+[\\/])+([^\s/\\]+\.[\w-]+)/gu, "$1$2");
}

type Section = { label: string; level: number; target: HTMLElement };

function CopyButton({ text, zh }: { text: string; zh: boolean }) {
  const [feedback, setFeedback] = useState<"copied" | "error">();
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(undefined), 1800);
    return () => clearTimeout(timer);
  }, [feedback]);
  const label = feedback === "copied" ? zh ? "已复制" : "Copied"
    : feedback === "error" ? zh ? "复制失败" : "Copy failed" : zh ? "复制报告" : "Copy report";
  const Glyph = feedback === "copied" ? IconCheck : feedback === "error" ? IconInfo : Copy;
  return <button type="button" className="sa-icon" title={label} aria-label={label} onClick={async () => {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback("copied");
    } catch { setFeedback("error"); }
  }}><Glyph className="size-4" /></button>;
}

export default function SubagentReport({ run, summary, tabs, notice, zh }: {
  run: SubagentRunRecord;
  summary: string;
  tabs: ReactNode;
  notice: ReactNode;
  zh: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [view, setView] = useState<View>(run.findings.length > 1 || !summary ? "findings" : "report");
  const [outline, setOutline] = useState(false);
  const [sections, setSections] = useState<Section[]>([]);
  const dialog = useRef<HTMLDialogElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const meter = useRef<HTMLDivElement>(null);
  const position = useRef(0);
  const [current, setCurrent] = useState(0);
  const adopted = run.findings.filter(item => item.ref && run.adoptedFindingRefs.includes(item.ref));
  const findings = view === "adopted" ? adopted : run.findings;
  const fullText = summary || run.findings.map(item => item.statement).join("\n\n");
  const canSwitch = run.findings.length > 1 || (run.findings.length === 1 && !!summary && summary.trim() !== run.findings[0].statement.trim());

  function resize(open: boolean) {
    const box = scroller.current;
    if (box) position.current = box.scrollTop / Math.max(1, box.scrollHeight - box.clientHeight);
    setOutline(false);
    setExpanded(open);
  }

  useLayoutEffect(() => {
    const modal = dialog.current;
    if (modal && !modal.open) modal.showModal();
    const box = scroller.current!;
    box.scrollTop = position.current * (box.scrollHeight - box.clientHeight);
    return () => { modal?.close(); };
  }, [expanded]);

  // Use the rendered Markdown hierarchy so code fences and table rows never become headings.
  useLayoutEffect(() => {
    const headings = scroller.current!.querySelectorAll<HTMLElement>("[data-markdown-heading-level]");
    setSections(Array.from(headings, target => ({
      label: target.textContent?.trim() || "", level: Number(target.dataset.markdownHeadingLevel), target,
    })).filter(item => item.label));
  }, [expanded, view, summary, run.findings]);

  useLayoutEffect(() => {
    const box = scroller.current!;
    const update = () => {
      const range = box.scrollHeight - box.clientHeight;
      if (meter.current) meter.current.style.transform = "scaleX(" + (range > 1 ? box.scrollTop / range : 0) + ")";
      const edge = box.getBoundingClientRect().top + 50;
      let index = 0;
      while (index + 1 < sections.length && sections[index + 1].target.getBoundingClientRect().top <= edge) index++;
      setCurrent(range > 1 && range - box.scrollTop < 2 ? Math.max(0, sections.length - 1) : index);
    };
    const observer = new ResizeObserver(update);
    observer.observe(box);
    box.addEventListener("scroll", update);
    update();
    return () => { observer.disconnect(); box.removeEventListener("scroll", update); };
  }, [expanded, sections]);

  function jump(target: HTMLElement) {
    const box = scroller.current!;
    box.scrollTop += target.getBoundingClientRect().top - box.getBoundingClientRect().top - 20;
    setOutline(false);
  }

  const hasOutline = sections.length > 1;
  const top = Math.min(...sections.map(section => section.level));
  const contents = hasOutline && <nav className="sa-contents" aria-label={zh ? "报告目录" : "Report outline"}>
    <h3>{zh ? "目录" : "Contents"}</h3>
    {sections.map(({ label, level, target }, index) => (
      <button key={index} type="button" aria-current={current === index ? "location" : undefined}
        onClick={() => jump(target)} style={{ paddingLeft: 10 + 12 * (level - top) }} title={label}>{outlineLabel(label)}</button>
    ))}
  </nav>;
  const zoomLabel = expanded ? zh ? "退出阅读" : "Close reader" : zh ? "展开阅读" : "Expand report";
  const tocLabel = zh ? "报告目录" : "Report outline";
  const size = expanded ? 15 : 13.5;
  const controls = (
    <div className="sa-toolbar">
      {expanded ? <div className="sa-reader-title"><span>{run.name}</span>{zh ? "任务报告" : "Report"}</div> : tabs}
      <div className="sa-actions">
        {hasOutline && <button type="button" className="sa-icon sa-outline-button" data-testid="subagent-outline"
          aria-label={tocLabel} aria-expanded={outline} title={tocLabel}
          onClick={() => setOutline(!outline)}><Outline className="size-4" /></button>}
        <CopyButton text={fullText} zh={zh} />
        <button type="button" className="sa-icon" data-testid="subagent-expand" aria-label={zoomLabel} title={zoomLabel}
          onClick={() => resize(!expanded)}>{expanded ? <IconClose className="size-4" /> : <IconExpand className="size-4" />}</button>
      </div>
    </div>
  );
  const body = <>
    {controls}
    <div className="sa-reader-body">
      {expanded && <aside>{contents}</aside>}
      {outline && <div className="sa-popover" onClick={() => setOutline(false)}>{contents}</div>}
      <div className="sa-page">
        <div ref={meter} className="sa-meter" />
        <div className="sa-scroll" ref={scroller} tabIndex={0}>
          <article className="sa-document">
            {notice}
            {canSwitch && <div className="sa-switch">
              {!!summary && <button type="button" aria-pressed={view === "report"} onClick={() => setView("report")}>{zh ? "原文" : "Full report"}</button>}
              <button type="button" aria-pressed={view === "findings"} onClick={() => setView("findings")}>{zh ? "发现" : "Findings"} {run.findings.length}</button>
              {!!adopted.length && <button type="button" aria-pressed={view === "adopted"} onClick={() => setView("adopted")}>{zh ? "已采纳" : "Adopted"} {adopted.length}</button>}
            </div>}
            {view === "report" ? <MarkdownRenderer content={summary} presentation="assistant_update" baseFontSize={size} /> :
              findings.map((item, i) => <section key={item.ref || i} className="sa-finding">
                <div className="sa-line">
                  {item.ref && <b>{item.ref}</b>}
                  {item.severity === "blocking" && <span className="sa-danger">{zh ? "阻塞" : "Blocking"}</span>}
                  {adopted.includes(item) && <span className="sa-state" data-status="completed"><IconCheck className="size-4" />{zh ? "已采纳" : "Adopted"}</span>}
                </div>
                <MarkdownRenderer content={item.statement} presentation="assistant_update" baseFontSize={size} />
                {!!item.paths.length && <div className="sa-related">
                  {item.paths.map(path => <span key={path} title={path}>{path.split("/").pop()}</span>)}
                </div>}
              </section>)}
          </article>
        </div>
      </div>
    </div>
  </>;

  return expanded ? <dialog className="sa-reader" aria-label={run.name} ref={dialog}
    onCancel={event => { event.preventDefault(); resize(false); }}
    onClick={event => { if (event.target === event.currentTarget) resize(false); }}>
    {body}
  </dialog> : body;
}
