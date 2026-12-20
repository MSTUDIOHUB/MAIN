import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getCapsuleLiveActivitySnapshot, subscribeCapsuleLiveActivity, type CapsuleModelStage } from "../lib/capsuleLiveActivity";
import {
  getSubagentLiveProgressSnapshot, subagentLiveProgressFor, subscribeSubagentLiveProgress,
  type SubagentLiveProgress,
} from "../lib/subagentLiveProgress";
import { isSubagentActiveStatus, type SubagentRunRecord, type SubagentStatus } from "../lib/subagents";
import {
  IconCheck, IconChevronDown, IconChevronRight, IconClose, IconCode, IconFileCode, IconInfo,
  IconSearch, IconShield, IconStop, IconSubagent, IconTestTube, IconTrash,
} from "./Icons";
import type { SubagentDisposition } from "./useSubagentDisposition";
import SubagentReport from "./SubagentReport";
import "./SubagentsPanel.css";

interface SubagentsPanelProps {
  runs: SubagentRunRecord[];
  selectedId: string | null;
  onClose: () => void;
  disposition?: SubagentDisposition;
  language: "zh" | "en";
  onSelect: (id: string) => void;
  onStop: (id: string) => void;
  onStopAll: () => void;
  onClearEnded: () => void;
}

function statusLabel(status: SubagentStatus, language: "zh" | "en"): string {
  const labels: Record<SubagentStatus, { zh: string; en: string }> = {
    queued: { zh: "排队中", en: "Queued" },
    starting: { zh: "启动中", en: "Starting" },
    running: { zh: "执行中", en: "Running" },
    summarizing: { zh: "整理中", en: "Summarizing" },
    completed: { zh: "已完成", en: "Completed" },
    blocked: { zh: "已受阻", en: "Blocked" },
    degraded: { zh: "已降级由主体接管", en: "Handed back to main" },
    failed: { zh: "失败", en: "Failed" },
    canceled: { zh: "已取消", en: "Canceled" },
  };
  return labels[status][language];
}

const dispositionText: Record<SubagentDisposition, readonly [string, string]> = {
  model_no_request: ["本轮允许模型自主委派，尚未收到委派请求。", "The model could delegate this turn. No delegation request was recorded."],
  proposal_rejected: ["模型已提出委派请求，但请求未通过检查。", "The model requested delegation, but the request did not pass the checks."],
  memory_pressure_warning: ["上次检查时系统内存压力达到警告级别，MAIN 暂停了新增子智能体。", "A system memory warning paused new subagents."],
  memory_pressure_critical: ["上次检查时系统内存压力达到严重级别，MAIN 暂停了新增子智能体。", "Critical system memory pressure paused new subagents."],
  memory_reserve: ["当时可用内存低于并发所需的预估余量。", "Available memory was below the estimated reserve for parallel requests."],
  memory_probe_unavailable: ["当时无法读取系统内存，未启动新的子智能体。", "System memory could not be checked, so no new subagent was started."],
  no_independent_scope: ["当前证据尚未支持独立委派", "Current evidence has not established an independent scope"],
  no_parallel_capacity: ["模型通道当前无法同时运行子请求", "The model lane currently cannot run a child in parallel"],
  slots_in_use: ["当前可用的子请求槽位均已占用", "All available child request slots are occupied"],
  workspace_read_restricted: ["当前工作区读取受限", "Workspace reads are restricted"],
  insufficient_runway: ["剩余运行时间不足", "The remaining run time is too short"],
};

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
  live?: SubagentLiveProgress;
  stage?: CapsuleModelStage;
  zh: boolean;
};

function taskStyle({ run, zh }: Job) {
  switch (run.workItem?.taskKind ?? run.role) {
    case "implement": case "worker": return { Glyph: IconCode, label: zh ? "实现" : "Build" };
    case "validate": case "tester": return { Glyph: IconTestTube, label: zh ? "验证" : "Test" };
    case "review": case "reviewer": return { Glyph: IconShield, label: zh ? "审查" : "Review" };
    case "只读调查": case "Read-only investigation": case "explore": case "explorer": return { Glyph: IconSearch, label: zh ? "调查" : "Explore" };
    default: return { Glyph: IconSubagent, label: run.role };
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
  const firstClause = run.objective.split(/[，。；\n]/, 1)[0].trim();
  const purpose = firstClause.length >= 10 ? firstClause : run.objective;
  const active = isSubagentActiveStatus(run.status);
  const status = active ? activityLabel(job) : run.status === "degraded"
    ? zh ? "主体接管" : "Handed back" : statusLabel(run.status, zh ? "zh" : "en");
  return (
    <button type="button" data-testid={`subagent-list-item-${run.id}`} data-subagent-section={active ? "active" : "done"}
      className="sa-row" aria-pressed={selected} onClick={onSelect} title={run.objective}>
      <span className="sa-avatar"><Glyph className="size-[18px]" /></span>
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

export default function SubagentsPanel({
  runs, selectedId, disposition, language, onSelect, onStop, onStopAll, onClearEnded, onClose,
}: SubagentsPanelProps) {
  const zh = language === "zh";
  const [folded, setFolded] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const requests = useSyncExternalStore(subscribeCapsuleLiveActivity, getCapsuleLiveActivitySnapshot);
  const progress = useSyncExternalStore(subscribeSubagentLiveProgress, getSubagentLiveProgressSnapshot);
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
    const live = subagentLiveProgressFor(progress, run);
    const request = requests.find(item => item.kind === "model" && item.run.runId === run.runId &&
      item.run.sessionKey === run.threadId && item.run.parentRunId === run.parentRunId && item.run.turnId === run.parentTurnId &&
      (!live || (item.run.sessionEpoch === live.run.sessionEpoch && item.run.attemptId === live.run.attemptId)));
    return { run, zh, live, stage: request?.kind === "model" ? request.stage : undefined };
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
        <IconSubagent className="sa-logo" />
        <h2>{zh ? "子智能体" : "Subagents"}</h2>
        {selected && (
          <button type="button" className="sa-fold" onClick={() => setFolded(!folded)} aria-expanded={!folded}>
            {!!active.length && <span data-testid="subagent-section-active">{zh ? "活跃" : "Active"} {active.length}</span>}
            {!!ended.length && <span data-testid="subagent-section-done">{zh ? "已结束" : "Ended"} {ended.length}</span>}
            {folded ? <IconChevronRight className="size-4" /> : <IconChevronDown className="size-4" />}
          </button>
        )}
        <div className="sa-actions">
          {active.length > 1 && <button type="button" className="sa-icon sa-danger" data-testid="stop-all-subagents-button"
            title={stopAll} aria-label={stopAll} onClick={onStopAll}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
              <rect x="4" y="4" width="12" height="12" rx="2" /><path d="M8 20h10a2 2 0 0 0 2-2V8" />
            </svg></button>}
          {!!ended.length && <button type="button" className="sa-icon" data-testid="clear-ended-subagents-button"
            title={clear} aria-label={clear} onClick={onClearEnded}><IconTrash className="size-4" /></button>}
          <button type="button" className="sa-icon" data-testid="right-panel-close"
            title={close} aria-label={close} onClick={onClose}><IconClose className="size-4" /></button>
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
        <TaskDetail key={selected.id} job={jobFor(selected)} onStop={() => onStop(selected.id)} />
      </>}
    </div>
  );
}

type DetailTab = "overview" | "files" | "history";

function TaskDetail({ job, onStop }: { job: Job; onStop: () => void }) {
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
        <SubagentReport run={run} zh={zh} summary={summary || ""} tabs={tabs} notice={notice} />
      ) : <>
        <div className="sa-toolbar">
          {tabs}
          {active && <button type="button" className="sa-icon sa-danger" aria-label={stop} title={stop}
            data-testid="stop-subagent-button" onClick={onStop}><IconStop className="size-4" /></button>}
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
      </>}
    </section>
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
