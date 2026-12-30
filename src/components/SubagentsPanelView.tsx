import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { CapsuleModelStage } from "../lib/capsuleLiveActivity";
import type { SubagentLiveProgress } from "../lib/subagentLiveProgress";
import type { SubagentRunRecord } from "../lib/subagents";
import {
  IconCheck, IconChevronDown, IconChevronRight, IconClose, IconCode, IconFileCode, IconInfo,
  IconSearch, IconShield, IconStop, IconSubagent, IconTestTube, IconTrash,
} from "./Icons";
import {
  dispositionText,
  isSubagentActiveStatus,
  subagentStatusLabel as statusLabel,
  type SubagentDisposition,
} from "../lib/subagentPresentation";
import SubagentReportBase from "./SubagentReportBase";
import "./SubagentsPanel.css";

export type SubagentPanelLiveProgress = Omit<SubagentLiveProgress, "run">;

export interface SubagentsPanelViewProps {
  runs: SubagentRunRecord[];
  selectedId: string | null;
  liveById?: Readonly<Record<string, SubagentPanelLiveProgress>>;
  stageById?: Readonly<Record<string, CapsuleModelStage>>;
  disposition?: SubagentDisposition;
  language: "zh" | "en";
  showCloseButton?: boolean;
  onClose: () => void;
  onSelect: (id: string) => void;
  onGuide?: (run: SubagentRunRecord, text: string) => boolean;
  onStop: (id: string) => void;
  onStopAll: () => void;
  onClearEnded: () => void;
  renderMarkdown: (content: string, baseFontSize: number) => ReactNode;
}

function formatTime(timestamp: number | undefined, language: "zh" | "en"): string {
  if (!timestamp) return language === "zh" ? "尚未开始" : "Not started";
  return new Intl.DateTimeFormat(language === "zh" ? "zh-CN" : "en", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(timestamp);
}

function formatAdoption(run: SubagentRunRecord, language: "zh" | "en"): string {
  const count = run.adoptedFindingCount;
  if (count > 0) {
    return language === "zh" ? `采纳 ${count} 项发现` : `Adopted ${count} ${count === 1 ? "finding" : "findings"}`;
  }
  return language === "zh" ? `采用 ${run.adoptedCount}` : `Adopted ${run.adoptedCount}`;
}

type Job = {
  run: SubagentRunRecord;
  live?: SubagentPanelLiveProgress;
  stage?: CapsuleModelStage;
  zh: boolean;
};

function taskStyle({ run, zh }: Job) {
  switch (run.workItem?.taskKind ?? run.taskKind ?? run.role) {
    case "实现负责人": case "Implementation owner": case "implement": case "worker": return { Glyph: IconCode, label: zh ? "实现" : "Build" };
    case "validate": case "tester": return { Glyph: IconTestTube, label: zh ? "验证" : "Test" };
    case "review": case "reviewer": return { Glyph: IconShield, label: zh ? "审查" : "Review" };
    case "只读调查": case "Read-only investigation": case "explore": case "explorer": return { Glyph: IconSearch, label: zh ? "调查" : "Explore" };
    default: return { Glyph: null, label: run.role };
  }
}

function activityLabel({ run, live, stage, zh }: Job) {
  if (live?.awaitingJoin) return zh ? "等待主体收集" : "Awaiting collection";
  const tool = live?.tool?.name ?? (!live && !stage ? run.progress?.tool : undefined);
  if (tool === "read_file") return zh ? "正在阅读" : "Reading";
  if (tool === "write_file" || tool === "replace_in_file") return zh ? "正在编辑" : "Editing";
  if (tool === "grep_search" || tool === "list_directory") return zh ? "正在查找" : "Searching";
  if (tool) return zh ? "调用工具" : "Using tool";
  if (stage === "acquiring_lane") return zh ? "等待通道" : "Queued";
  if (stage === "preparing") return zh ? "准备请求" : "Preparing";
  if (stage === "waiting") return zh ? "等待首包" : "Waiting for output";
  if (live?.answerChars) return zh ? "正在撰写" : "Writing";
  if (live?.reasoningChars) return zh ? "正在推理" : "Reasoning";
  if (stage === "receiving") return zh ? "正在接收" : "Receiving";
  return statusLabel(run.status, zh ? "zh" : "en");
}

function Wave() {
  return <span aria-hidden="true" className="sa-wave"><i /><i /><i /><i /></span>;
}

function TaskRow({ job, selected, onSelect }: { job: Job; selected: boolean; onSelect: () => void }) {
  const { run, zh } = job;
  const { Glyph, label } = taskStyle(job);
  const access = run.workItem?.accessMode ?? run.accessMode;
  const accessLabel = access === "read" ? zh ? "只读" : "Read-only"
    : access === "write" ? zh ? "范围内写入" : "Scoped write" : undefined;
  const firstClause = run.objective.split(/[，。；\n]/, 1)[0].trim();
  const purpose = firstClause.length >= 10 ? firstClause : run.objective;
  const active = isSubagentActiveStatus(run.status);
  const status = active ? activityLabel(job) : run.status === "degraded"
    ? zh ? "主体接管" : "Handed back" : statusLabel(run.status, zh ? "zh" : "en");
  return (
    <button type="button" data-testid={`subagent-list-item-${run.id}`} data-subagent-section={active ? "active" : "done"}
      className="sa-row" aria-pressed={selected} onClick={onSelect} title={run.objective}>
      <span className="sa-avatar" title={[label, accessLabel].filter(Boolean).join(" · ")}>
        <IconSubagent closed={!!run.closedAt} />
        {Glyph && <span className="sa-role-badge" aria-hidden="true"><Glyph className="sa-role-icon" /></span>}
      </span>
      <span className="sa-row-body">
        <span className="sa-line">
          <strong className="truncate">{run.name}</strong>
          {label && <span className="sa-role truncate">{label}</span>}
          <span className="sa-state" data-status={run.status}>
            {active ? <Wave /> : run.status === "completed" ? <IconCheck className="size-4" /> : <IconInfo className="size-4" />}
            {status}
          </span>
        </span>
        <span className="sa-purpose truncate">{purpose}</span>
      </span>
    </button>
  );
}

export default function SubagentsPanelView({
  runs,
  selectedId,
  liveById,
  stageById,
  disposition,
  language,
  showCloseButton = true,
  onSelect,
  onGuide,
  onStop,
  onStopAll,
  onClearEnded,
  onClose,
  renderMarkdown,
}: SubagentsPanelViewProps) {
  const zh = language === "zh";
  const [folded, setFolded] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const { active, ended } = useMemo(() => {
    const latest = runs.slice().reverse();
    return {
      active: latest.filter(run => isSubagentActiveStatus(run.status)),
      ended: latest.filter(run => !isSubagentActiveStatus(run.status)),
    };
  }, [runs]);
  const selected = runs.find(run => run.id === selectedId) ?? active[0] ?? ended[0];
  const jobFor = (run: SubagentRunRecord): Job => {
    if (!isSubagentActiveStatus(run.status)) return { run, zh };
    return { run, zh, live: liveById?.[run.id], stage: stageById?.[run.id] };
  };

  useLayoutEffect(() => {
    list.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected?.id, folded, active.length]);

  const stopAll = zh ? "停止全部子智能体" : "Stop all subagents";
  const clear = zh ? "清理已结束记录" : "Clear ended records";
  const close = zh ? "关闭右侧面板" : "Close right panel";
  const reason = disposition && <p data-testid="subagent-proactive-disposition" className="sa-reason">
    {dispositionText[disposition][zh ? 0 : 1]}
  </p>;

  return (
    <div className="sa-panel" data-testid="subagents-panel">
      <header className="sa-header">
        <IconSubagent className="sa-logo size-4" />
        <h2>{zh ? "子智能体" : "Subagents"}</h2>
        {selected && (
          <button type="button" className="sa-fold" onClick={() => setFolded(!folded)} aria-expanded={!folded}>
            {!!active.length && <span data-testid="subagent-section-active">{zh ? "活跃" : "Active"} {active.length}</span>}
            {!!ended.length && <span data-testid="subagent-section-done">{zh ? "已结束" : "Ended"} {ended.length}</span>}
            {folded ? <IconChevronRight className="size-4" /> : <IconChevronDown className="size-4" />}
          </button>
        )}
        <div className="sa-actions">
          {active.length > 1 && (
            <button type="button" className="workbench-stop-button" data-testid="stop-all-subagents-button"
              title={stopAll} aria-label={stopAll} onClick={onStopAll}>
              <IconStop className="h-3.5 w-3.5" fill="currentColor" stroke="none" aria-hidden="true" />
            </button>
          )}
          {!!ended.length && (
            <button type="button" className="sa-icon" data-testid="clear-ended-subagents-button"
              title={clear} aria-label={clear} onClick={onClearEnded}>
              <IconTrash className="size-4" />
            </button>
          )}
          {showCloseButton && (active.length > 1 || !!ended.length) && (
            <span className="workbench-panel-divider" role="separator" aria-orientation="vertical" />
          )}
          {showCloseButton && (
            <button type="button" className="sa-icon" data-testid="right-panel-close"
              title={close} aria-label={close} onClick={onClose}>
              <IconClose className="size-4" />
            </button>
          )}
        </div>
      </header>
      {!selected ? (
        <div className="sa-empty">
          <span className="sa-avatar"><IconSubagent className="size-7" /></span>
          <h3>{zh ? "暂无子任务" : "No subtasks yet"}</h3>
          {reason}
        </div>
      ) : <>
        {folded && <button type="button" className="sa-folded-name truncate" onClick={() => setFolded(false)}>{selected.name}</button>}
        {!folded && <div className="sa-list" ref={list}>
          {[...active, ...ended].map(run => <TaskRow key={run.id} job={jobFor(run)}
            selected={run === selected} onSelect={() => onSelect(run.id)} />)}
          {reason}
        </div>}
        <TaskDetail key={JSON.stringify([selected.id, selected.sessionEpoch, selected.runId, selected.attemptId])}
          job={jobFor(selected)} onGuide={onGuide} onStop={() => onStop(selected.id)} renderMarkdown={renderMarkdown} />
      </>}
    </div>
  );
}

type DetailTab = "overview" | "files" | "history";

function TaskDetail({ job, onStop, onGuide, renderMarkdown }: {
  job: Job;
  onStop: () => void;
  onGuide: SubagentsPanelViewProps["onGuide"];
  renderMarkdown: (content: string, baseFontSize: number) => ReactNode;
}) {
  const { run, zh, live } = job;
  const [tab, setTab] = useState<DetailTab>("overview");
  const active = isSubagentActiveStatus(run.status);
  const paths = Array.from(new Set([...run.readPaths, ...live?.sourcePaths ?? []]));
  const stop = zh ? "停止子智能体" : "Stop subagent";
  const labels = {
    overview: active ? zh ? "进度" : "Progress" : zh ? "报告" : "Report",
    files: zh ? "文件" : "Files",
    history: zh ? "记录" : "History",
  };
  const tabs = (
    <div className="sa-tabs">
      {(Object.keys(labels) as DetailTab[]).map(key => (
        <button type="button" data-testid={"subagent-" + key} key={key} aria-pressed={tab === key}
          onClick={() => setTab(key)}>
          {labels[key]}{key === "files" && !!paths.length && <span>{paths.length}</span>}
        </button>
      ))}
    </div>
  );
  const reason = run.status !== "completed" && (run.terminalReason?.detail.trim() || run.error?.trim());
  const summary = run.summary?.trim() === reason ? undefined : run.summary;
  const notice = reason ? (
    <section className="sa-alert" data-status={run.status}>
      <h3><IconInfo className="size-4" />{run.status === "degraded" ? zh ? "接管原因" : "Handoff reason"
        : run.status === "canceled" ? zh ? "取消原因" : "Cancellation reason" : zh ? "失败原因" : "Failure reason"}</h3>
      <p data-testid="subagent-terminal-reason" title={run.terminalReason?.code}>{reason}</p>
    </section>
  ) : null;
  const lang = zh ? "zh" : "en";
  const receipts = zh
    ? `新证据 ${run.childEvidenceCount} · 返回 ${run.returnedCount} · 交付 ${run.deliveredCount} · ${formatAdoption(run, lang)}`
    : `New evidence ${run.childEvidenceCount} · Returned ${run.returnedCount} · Delivered ${run.deliveredCount} · ${formatAdoption(run, lang)}`;

  return (
    <section data-testid="subagent-detail" className="sa-detail" aria-label={run.name}>
      {!active && tab === "overview" && (summary || run.findings.length) ? (
        <SubagentReportBase run={run} zh={zh} summary={summary || ""} tabs={tabs} notice={notice} renderMarkdown={renderMarkdown} />
      ) : <>
        <div className="sa-toolbar">
          {tabs}
          {active && !live?.awaitingJoin && (
            <button type="button" className="workbench-stop-button" aria-label={stop} title={stop}
              data-testid="stop-subagent-button" onClick={onStop}>
              <IconStop className="h-3.5 w-3.5" fill="currentColor" stroke="none" aria-hidden="true" />
            </button>
          )}
        </div>
        <div key={tab} className="sa-scroll sa-body">
          {tab === "overview" && (active ? <LiveTask job={job} /> : notice || <p>{statusLabel(run.status, lang)}</p>)}
          {tab === "files" && <>
            <h3>{zh ? "涉及文件" : "Observed files"}</h3>
            {paths.length ? <Files paths={paths} /> : <p className="sa-muted">{zh ? "暂无文件记录" : "No files recorded"}</p>}
            {!!run.allowedPaths?.length && <details className="sa-scope">
              <summary>{zh ? "分配范围" : "Assigned scope"}</summary><Files paths={run.allowedPaths} />
            </details>}
          </>}
          {tab === "history" && <>
            <div className="sa-line"><strong>{run.name}</strong>
              <span className="sa-state" data-status={run.status}>{statusLabel(run.status, lang)}</span>
            </div>
            <p className="sa-objective">{run.objective}</p>
            {!active && <p className="sa-receipts">{receipts}</p>}
            <h3>{zh ? "执行记录" : "Activity"}</h3>
            <ol className="sa-steps">
              <li><time>{formatTime(run.createdAt, lang)}</time>{zh ? "已创建任务" : "Task created"}</li>
              {run.activities.map(item => {
                const repeated = [run.summary, run.parentHandoff, reason].some(text => text && text.trim() === item.title.trim());
                return <li key={item.id}>
                  <time>{formatTime(item.timestampMs, lang)}</time>
                  {repeated ? statusLabel(run.status, lang) : item.title}
                  {item.tool && <small>{[item.tool, item.target].filter(Boolean).join(" · ")}</small>}
                </li>;
              })}
              {!!run.closedAt && <li><time>{formatTime(run.closedAt, lang)}</time>{zh ? "已关闭" : "Closed"}</li>}
            </ol>
          </>}
        </div>
        {active && live && !live.awaitingJoin && run.sessionEpoch && run.attemptId && onGuide &&
          <GuidanceForm zh={zh} onGuide={text => onGuide(run, text)} />}
      </>}
    </section>
  );
}

function GuidanceForm({ zh, onGuide }: { zh: boolean; onGuide: (text: string) => boolean }) {
  const [text, setText] = useState("");
  const [accepted, setAccepted] = useState<boolean>();
  const label = zh ? "在当前任务范围内补充指导" : "Clarify this assignment";
  return (
    <form className="sa-guidance" onSubmit={event => {
      event.preventDefault();
      if (!text.trim()) return;
      const queued = onGuide(text.trim());
      setAccepted(queued);
      if (queued) setText("");
    }}>
      <textarea rows={2} aria-label={label} placeholder={label} data-testid="subagent-guidance-input"
        value={text} onChange={event => { setAccepted(undefined); setText(event.target.value); }} />
      <button type="submit" disabled={!text.trim()} data-testid="subagent-guidance-send">
        {zh ? "发送指导" : "Send guidance"}
      </button>
      {accepted !== undefined && <span role="status">{accepted
        ? zh ? "已排入下一次决策" : "Queued for the next decision"
        : zh ? "任务已变化，指导未发送" : "Task changed. Guidance was not sent."}</span>}
    </form>
  );
}

function Files({ paths }: { paths: readonly string[] }) {
  return <ul className="sa-files">{paths.map(path => {
    const split = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
    return <li key={path}><IconFileCode className="size-4" /><div>{path.slice(split)}{split > 0 && <small>{path.slice(0, split)}</small>}</div></li>;
  })}</ul>;
}

function Elapsed({ start, lastOutput, zh }: { start: number; lastOutput?: number; zh: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const elapsed = Math.max(0, Math.floor((now - start) / 1000));
  const age = lastOutput && Math.floor((now - lastOutput) / 1000);
  return <time className="sa-clock">
    {age && age > 10 ? (zh ? `${age} 秒前更新 · ` : `Updated ${age}s ago · `) : null}
    {String(Math.floor(elapsed / 60)).padStart(2, "0")}:{String(elapsed % 60).padStart(2, "0")}
  </time>;
}

function Assignment({ text, zh }: { text: string; zh: boolean }) {
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const p = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    if (open) return;
    const el = p.current!;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, [text, open]);
  return <>
    <div className="sa-task-heading">
      <h3>{zh ? "当前任务" : "Assignment"}</h3>
      {long && <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? zh ? "收起" : "Less" : zh ? "展开" : "More"}<IconChevronDown className="size-3.5" />
      </button>}
    </div>
    <p ref={p} className={open ? undefined : "sa-brief"}>{text}</p>
  </>;
}

function toolLabel(name: string, zh: boolean): string {
  switch (name) {
    case "read_file": return zh ? "读取" : "Read";
    case "grep_search": return zh ? "搜索" : "Search";
    case "list_directory": return zh ? "浏览" : "List";
    case "load_skill": return zh ? "加载技能" : "Load skill";
    case "get_file_outline": return zh ? "查看结构" : "Outline";
    case "write_file": case "replace_in_file": return zh ? "编辑" : "Edit";
    default: return name;
  }
}

function LiveTask({ job }: { job: Job }) {
  const { run, live, zh, stage } = job;
  const tool = live?.tool ?? (!live && !stage && run.progress?.tool ? { name: run.progress.tool, target: run.progress.target } : undefined);
  const calls = live?.completedToolCalls ?? run.progress?.completedToolCalls;
  const output = !tool && !live?.awaitingJoin && live?.lastOutputAt;
  const recent = live?.recentTools ?? [];
  return <>
    <div className="sa-live">
      <div className="sa-line">
        <Wave /><strong role="status">{activityLabel(job)}</strong>
        <Elapsed start={live?.startedAt || run.startedAt || run.createdAt} lastOutput={output || undefined} zh={zh} />
      </div>
      {tool ? <p className="sa-tool">{[tool.name, tool.target].filter(Boolean).join(" · ")}</p>
        : !stage && !live && run.progress?.title && run.progress.title !== activityLabel(job) &&
          <p className="sa-tool">{run.progress.title}</p>}
      {(!!output || !!calls) && <div className="sa-metrics">
        {!!output && !!live?.reasoningChars && <span>{zh ? "推理" : "Reasoning"} <b>{live.reasoningChars.toLocaleString()}</b> {zh ? "字符" : "chars"}</span>}
        {!!output && !!live?.answerChars && <span>{zh ? "正文" : "Text"} <b>{live.answerChars.toLocaleString()}</b> {zh ? "字符" : "chars"}</span>}
        {!!calls && <span>{zh ? "工具" : "Tools"} <b>{calls}</b>{zh ? " 次" : ""}</span>}
      </div>}
    </div>
    <Assignment text={run.objective} zh={zh} />
    {!!recent.length && <table className="sa-recent">
      <thead><tr>
        <th scope="col">{zh ? "最近结束的调用" : "Recently finished calls"}</th>
        <th scope="col">{zh ? "开始时间" : "Started"}</th>
      </tr></thead>
      <tbody>
        {recent.map((item, index) => <tr key={index}>
          <td className="truncate" title={[item.name, item.target].filter(Boolean).join(" · ")}>
            {toolLabel(item.name, zh)} {item.target && <strong>{item.target.split("/").pop()}</strong>}
          </td>
          <td><time>{formatTime(item.startedAt, zh ? "zh" : "en")}</time></td>
        </tr>)}
      </tbody>
    </table>}
  </>;
}
