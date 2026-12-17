import { Fragment, useMemo, useSyncExternalStore } from "react";
import { getCapsuleLiveActivitySnapshot, subscribeCapsuleLiveActivity } from "../lib/capsuleLiveActivity";
import type { SubagentDisposition } from "./useSubagentDisposition";
import {
  IconCheck,
  IconClose,
  IconStop,
  IconSubagent,
  IconSubagentClosed,
  IconTrash,
} from "./Icons";
import {
  isSubagentActiveStatus,
  type SubagentCapacityPolicy,
  type SubagentRunRecord,
  type SubagentStatus,
} from "../lib/subagents";
import type { ThemeMode } from "../lib/appTypes";
import MarkdownRenderer from "./MarkdownRenderer";

interface SubagentsPanelProps {
  runs: SubagentRunRecord[];
  selectedId: string | null;
  capacityPolicy: SubagentCapacityPolicy;
  disposition?: SubagentDisposition;
  language: "zh" | "en";
  themeMode: ThemeMode;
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

function statusTone(status: SubagentStatus, light: boolean): string {
  if (status === "completed") {
    return light
      ? "border-[#b7dfc5] bg-[#edf8f1] text-[#137333]"
      : "border-[rgba(52,211,153,0.28)] bg-[rgba(52,211,153,0.08)] text-[#86efac]";
  }
  if (status === "failed" || status === "blocked") {
    return light
      ? "border-[#f3c5c5] bg-[#fff1f1] text-[#b3261e]"
      : "border-[rgba(248,113,113,0.28)] bg-[rgba(248,113,113,0.08)] text-[#fca5a5]";
  }
  if (status === "degraded") {
    return light
      ? "border-[#e2c56f] bg-[#fff8df] text-[#765700]"
      : "border-[rgba(250,204,21,0.3)] bg-[rgba(250,204,21,0.08)] text-[#fde047]";
  }
  if (status === "canceled") {
    return light
      ? "border-[#dedede] bg-[#f5f5f5] text-[#5f6368]"
      : "border-[#3f3f46] bg-[#18181b] text-[#a1a1aa]";
  }
  return light
    ? "border-[#c8d8f4] bg-[#eef4ff] text-[#2855a6]"
    : "border-[rgba(96,165,250,0.28)] bg-[rgba(96,165,250,0.08)] text-[#93c5fd]";
}

function formatTime(timestamp: number | undefined, language: "zh" | "en"): string {
  if (!timestamp) return language === "zh" ? "尚未开始" : "Not started";
  return new Intl.DateTimeFormat(language === "zh" ? "zh-CN" : "en", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(timestamp);
}

function formatDuration(run: SubagentRunRecord, language: "zh" | "en"): string {
  const start = run.startedAt || run.createdAt;
  const end = run.completedAt || run.closedAt || Date.now();
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  if (seconds < 60) return language === "zh" ? `${seconds} 秒` : `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return language === "zh" ? `${minutes} 分 ${remainder} 秒` : `${minutes}m ${remainder}s`;
}

function formatAdoption(run: SubagentRunRecord, language: "zh" | "en"): string {
  const count = run.adoptedFindingCount;
  if (count > 0) {
    return language === "zh" ? `采纳 ${count} 项发现` : `Adopted ${count} ${count === 1 ? "finding" : "findings"}`;
  }
  return language === "zh" ? `采用 ${run.adoptedCount}` : `Adopted ${run.adoptedCount}`;
}

function ActivityIcon({ run, className }: { run: SubagentRunRecord; className?: string }) {
  if (isSubagentActiveStatus(run.status)) {
    return <span className={`h-2.5 w-2.5 rounded-full bg-[#60a5fa] shadow-[0_0_8px_rgba(96,165,250,0.7)] animate-pulse ${className || ""}`} />;
  }
  if (run.status === "completed") return <IconCheck className={`text-[#34d399] ${className || ""}`} />;
  if (run.status === "degraded") return <IconSubagentClosed className={`text-[#fde047] ${className || ""}`} />;
  if (run.status === "canceled") return <IconSubagentClosed className={`text-[#a1a1aa] ${className || ""}`} />;
  return <IconClose className={`text-[#f87171] ${className || ""}`} />;
}

export default function SubagentsPanel({
  runs,
  selectedId,
  capacityPolicy,
  disposition,
  language,
  themeMode,
  onSelect,
  onStop,
  onStopAll,
  onClearEnded,
}: SubagentsPanelProps) {
  const live = useSyncExternalStore(subscribeCapsuleLiveActivity, getCapsuleLiveActivitySnapshot);
  const requestFor = (run: SubagentRunRecord) => live.find(item => item.kind === "model" && item.run.runId === run.runId &&
    item.run.sessionKey === run.threadId && item.run.parentRunId === run.parentRunId && item.run.turnId === run.parentTurnId);
  const liveStatus = (run: SubagentRunRecord) => {
    if (!isSubagentActiveStatus(run.status)) return statusLabel(run.status, language);
    const request = requestFor(run);
    if (request?.kind !== "model") return statusLabel(run.status, language);
    if (request.stage === "waiting") return language === "zh" ? "已发出请求，等待首包" : "Request sent, waiting for first chunk";
    if (request.stage === "receiving") return statusLabel("running", language);
    return statusLabel("queued", language);
  };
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
  const isLight = themeMode === "light";
  const selected = useMemo(
    () => runs.find((run) => run.id === selectedId) || [...runs].reverse()[0] || null,
    [runs, selectedId],
  );
  const failureReason = selected?.status === "degraded" || selected?.status === "failed"
    ? selected.terminalReason?.detail.trim() : undefined;
  const activeCount = runs.filter((run) => isSubagentActiveStatus(run.status)).length;
  const endedCount = runs.length - activeCount;
  const activeRuns = runs.filter((run) => isSubagentActiveStatus(run.status));
  const liveModelRequests = activeRuns.map(requestFor);
  const receiving = liveModelRequests.filter(request => request?.kind === "model" && request.stage === "receiving").length;
  const waiting = activeRuns.filter((run, index) => {
    const request = liveModelRequests[index];
    return request?.kind === "model" ? request.stage !== "receiving" : run.status === "queued" || run.status === "starting";
  }).length;
  const doneRuns = runs.filter((run) => !isSubagentActiveStatus(run.status));
  const projectedRuns = [
    ...[...activeRuns].reverse().map((run) => ({ run, section: "active" as const })),
    ...[...doneRuns].reverse().map((run) => ({ run, section: "done" as const })),
  ];

  return (
    <div data-testid="subagents-panel" className={`flex h-full min-h-0 flex-col ${isLight ? "bg-[#ffffff] text-[#202124]" : "bg-[#050505] text-[#e4e4e7]"}`}>
      <div className={`shrink-0 border-b px-4 py-3 ${isLight ? "border-[#e4e4e7] bg-[#fafafa]" : "border-[#18181b] bg-[#09090b]"}`}>
        {disposition && runs.length > 0 && <div data-testid="subagent-proactive-disposition" className="mb-2 text-xs">
          {language === "zh" ? "最近一次协作调度 · " : "Latest delegation decision · "}{dispositionText[disposition][language === "zh" ? 0 : 1]}
        </div>}
        <div className="flex items-start gap-3">
          <div className="grid min-w-0 flex-1 grid-cols-3 gap-3 text-[11px]">
          <div>
            <div className={isLight ? "text-[#5f6368]" : "text-[#71717a]"}>{language === "zh" ? "等待中的子任务" : "Waiting children"}</div>
            <div className="mt-0.5 text-[14px] font-semibold">{waiting}</div>
          </div>
          <div>
            <div className={isLight ? "text-[#5f6368]" : "text-[#71717a]"}>{language === "zh" ? "正在输出的子流" : "Streaming children"}</div>
            <div className="mt-0.5 text-[14px] font-semibold">{receiving} / {capacityPolicy.maxActiveRequests}</div>
          </div>
          <div>
            <div className={isLight ? "text-[#5f6368]" : "text-[#71717a]"}>{language === "zh" ? "实测与主体并发" : "Observed with parent"}</div>
            <div className="mt-0.5 text-[14px] font-semibold">{capacityPolicy.confirmedOverlappingChildren}</div>
          </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-testid="stop-all-subagents-button"
              onClick={onStopAll}
              disabled={activeCount === 0}
              title={language === "zh" ? "停止全部子智能体" : "Stop all subagents"}
              aria-label={language === "zh" ? "停止全部子智能体" : "Stop all subagents"}
              className={`flex h-7 w-7 items-center justify-center rounded-[6px] border transition-colors disabled:cursor-not-allowed disabled:opacity-35 ${
                isLight ? "border-[#dadce0] text-[#5f6368] hover:bg-[#fce8e6] hover:text-[#c5221f]" : "border-[#27272a] text-[#a1a1aa] hover:bg-[rgba(248,113,113,0.1)] hover:text-[#f87171]"
              }`}
            >
              <IconStop className="h-3 w-3" />
            </button>
            <button
              type="button"
              data-testid="clear-ended-subagents-button"
              onClick={onClearEnded}
              disabled={endedCount === 0}
              title={language === "zh" ? "清理已结束记录" : "Clear ended records"}
              aria-label={language === "zh" ? "清理已结束记录" : "Clear ended records"}
              className={`flex h-7 w-7 items-center justify-center rounded-[6px] border transition-colors disabled:cursor-not-allowed disabled:opacity-35 ${
                isLight ? "border-[#dadce0] text-[#5f6368] hover:bg-[#f1f3f4] hover:text-[#202124]" : "border-[#27272a] text-[#a1a1aa] hover:bg-[#18181b] hover:text-[#e4e4e7]"
              }`}
            >
              <IconTrash className="h-3 w-3" />
            </button>
          </div>
        </div>
        <div className={`mt-2 truncate text-[10px] ${isLight ? "text-[#80868b]" : "text-[#71717a]"}`} title={`${capacityPolicy.provider} · ${capacityPolicy.model}`}>
          {capacityPolicy.profile === "local"
            ? language === "zh"
              ? capacityPolicy.modelRequestMode === "serialized"
                ? "模型请求当前串行，暂不开放子智能体并行"
                : capacityPolicy.capacitySource === "configured"
                  ? `模型请求并发 ${capacityPolicy.maxTotalRequests}（主体 1 + 子流 ${capacityPolicy.maxActiveRequests}，已配置）`
                  : capacityPolicy.capacitySource === "observed"
                    ? `已实测并发 ${capacityPolicy.confirmedTotalRequests}，当前开放 ${capacityPolicy.maxTotalRequests}（主体 1 + 子流 ${capacityPolicy.maxActiveRequests}）`
                    : `模型请求并发探测中（主体 1 + 探测子流 ${capacityPolicy.maxActiveRequests}）`
              : capacityPolicy.modelRequestMode === "serialized"
                ? "Model requests are currently serialized. Parallel subagents are unavailable."
                : capacityPolicy.capacitySource === "configured"
                  ? `${capacityPolicy.maxTotalRequests} model requests (1 parent + ${capacityPolicy.maxActiveRequests} children, configured)`
                  : capacityPolicy.capacitySource === "observed"
                    ? `Observed ${capacityPolicy.confirmedTotalRequests}; admitting ${capacityPolicy.maxTotalRequests} model requests (1 parent + ${capacityPolicy.maxActiveRequests} children)`
                    : `Probing model concurrency (1 parent + ${capacityPolicy.maxActiveRequests} probe child)`
            : language === "zh" ? "云端受控并行" : "Controlled cloud parallelism"}
          {` · ${capacityPolicy.provider} · ${capacityPolicy.model}`}
        </div>
      </div>

      <div className={`max-h-[38%] shrink-0 overflow-y-auto border-b p-2 ${isLight ? "border-[#e4e4e7]" : "border-[#18181b]"}`}>
        {runs.length === 0 ? (
          <div className="px-3 py-6 text-center text-[12px] leading-5">
            {language === "zh" ? "暂无子智能体记录" : "No subagent records"}
            {disposition && (
              <p data-testid="subagent-proactive-disposition" className="mt-1 text-[var(--surface-text-muted)]">
                {dispositionText[disposition][language === "zh" ? 0 : 1]}
              </p>
            )}
          </div>
        ) : projectedRuns.map(({ run, section }, projectedIndex) => {
          const isSelected = selected?.id === run.id;
          const startsSection = projectedIndex === 0 ||
            projectedRuns[projectedIndex - 1]?.section !== section;
          return (
            <Fragment key={`${section}:${run.id}`}>
              {startsSection && (
                <div
                  data-testid={`subagent-section-${section}`}
                  className={`px-2 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-[0.08em] ${
                    isLight ? "text-[#5f6368]" : "text-[#71717a]"
                  }`}
                >
                  {section === "active"
                    ? language === "zh" ? `活跃 ${activeCount}` : `Active ${activeCount}`
                    : language === "zh" ? `已结束 ${endedCount}` : `Ended ${endedCount}`}
                </div>
              )}
            <button
              data-subagent-section={section}
              type="button"
              data-testid={`subagent-list-item-${run.id}`}
              aria-pressed={isSelected}
              onClick={() => onSelect(run.id)}
              className={`mb-1 flex w-full min-w-0 items-center gap-3 rounded-[6px] border px-3 py-2 text-left transition-colors last:mb-0 ${
                isSelected
                  ? isLight ? "border-[#9bbbf2] bg-[#eef4ff]" : "border-[rgba(96,165,250,0.4)] bg-[rgba(37,99,235,0.12)]"
                  : isLight ? "border-transparent hover:border-[#e4e4e7] hover:bg-[#f8f9fa]" : "border-transparent hover:border-[#27272a] hover:bg-[#111113]"
              }`}
            >
              <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] border ${isLight ? "border-[#dadce0] bg-white" : "border-[#27272a] bg-[#050505]"}`}>
                <ActivityIcon run={run} className="h-3.5 w-3.5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-[12px] font-semibold">{run.name}</span>
                  <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] ${statusTone(run.status, isLight)}`}>
                    {liveStatus(run)}
                  </span>
                </span>
                <span className={`mt-0.5 block truncate text-[10px] ${isLight ? "text-[#5f6368]" : "text-[#8f8f98]"}`}>
                  {run.progress?.title || run.objective}
                </span>
              </span>
            </button>
            </Fragment>
          );
        })}
      </div>

      {selected && (
        <div data-testid="subagent-detail" className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          <div className="flex min-w-0 items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex min-w-0 items-center gap-2">
                <IconSubagent className="h-4 w-4 shrink-0 text-[#7c3aed]" />
                <h3 className="truncate text-[14px] font-semibold">{selected.name}</h3>
                <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] ${statusTone(selected.status, isLight)}`}>
                  {liveStatus(selected)}
                </span>
              </div>
              <div className={`mt-1 text-[10px] ${isLight ? "text-[#5f6368]" : "text-[#71717a]"}`}>
                {selected.role} · {formatTime(selected.startedAt || selected.createdAt, language)} · {formatDuration(selected, language)}
              </div>
              {selected.collaborationTaskId && (
                <div className={`mt-1 break-all font-mono text-[9px] ${isLight ? "text-[#80868b]" : "text-[#71717a]"}`}>
                  {selected.workItem?.taskKind || "task"} · {selected.collaborationTaskId}
                </div>
              )}
              <div className={`mt-1 text-[10px] ${isLight ? "text-[#5f6368]" : "text-[#71717a]"}`}>
                {language === "zh"
                  ? `新证据 ${selected.childEvidenceCount} · 返回 ${selected.returnedCount} · 交付 ${selected.deliveredCount}`
                  : `New evidence ${selected.childEvidenceCount} · Returned ${selected.returnedCount} · Delivered ${selected.deliveredCount}`}
                {" · "}{formatAdoption(selected, language)}
              </div>
            </div>
            {isSubagentActiveStatus(selected.status) && (
              <button
                type="button"
                data-testid="stop-subagent-button"
                onClick={() => onStop(selected.id)}
                title={language === "zh" ? "停止子智能体" : "Stop subagent"}
                aria-label={language === "zh" ? "停止子智能体" : "Stop subagent"}
                className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-[6px] border transition-colors ${
                  isLight ? "border-[#dadce0] text-[#5f6368] hover:bg-[#fce8e6] hover:text-[#c5221f]" : "border-[#27272a] text-[#a1a1aa] hover:bg-[rgba(248,113,113,0.1)] hover:text-[#f87171]"
                }`}
              >
                <IconStop className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <section className={`mt-4 border-t pt-3 ${isLight ? "border-[#e4e4e7]" : "border-[#27272a]"}`}>
            <div className={`text-[10px] font-medium uppercase ${isLight ? "text-[#5f6368]" : "text-[#8f8f98]"}`}>{language === "zh" ? "目标" : "Objective"}</div>
            <p className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5">{selected.objective}</p>
          </section>

          {selected.progress && (
            <section className={`mt-4 border-t pt-3 ${isLight ? "border-[#e4e4e7]" : "border-[#27272a]"}`}>
              <div className={`text-[10px] font-medium uppercase ${isLight ? "text-[#5f6368]" : "text-[#8f8f98]"}`}>{language === "zh" ? "当前状态" : "Current status"}</div>
              <div className="mt-2 flex items-start gap-2 text-[12px] leading-5">
                <ActivityIcon run={selected} className="mt-1 h-3 w-3 shrink-0" />
                <div className="min-w-0">
                  <div>{selected.progress.title}</div>
                  {(selected.progress.tool || selected.progress.target) && (
                    <div className={`mt-0.5 break-all font-mono text-[10px] ${isLight ? "text-[#5f6368]" : "text-[#8f8f98]"}`}>
                      {[selected.progress.tool, selected.progress.target].filter(Boolean).join(" · ")}
                    </div>
                  )}
                </div>
              </div>
            </section>
          )}

          {selected.activities.length > 0 && (
            <section className={`mt-4 border-t pt-3 ${isLight ? "border-[#e4e4e7]" : "border-[#27272a]"}`}>
              <div className={`text-[10px] font-medium uppercase ${isLight ? "text-[#5f6368]" : "text-[#8f8f98]"}`}>{language === "zh" ? "执行记录" : "Activity"}</div>
              <div className="mt-2 space-y-2">
                {selected.activities.map((activity) => (
                  <div key={activity.id} className="grid grid-cols-[14px_minmax(0,1fr)] gap-2 text-[11px] leading-4">
                    <span className={`mt-1 h-1.5 w-1.5 rounded-full ${
                      activity.status === "completed" ? "bg-[#34d399]" : activity.status === "running" ? "bg-[#60a5fa]" : activity.status === "canceled" ? "bg-[#a1a1aa]" : "bg-[#f87171]"
                    }`} />
                    <div className="min-w-0">
                      <div className="flex min-w-0 items-center justify-between gap-2">
                        <span className="truncate">
                          {failureReason && activity.title.trim() === failureReason
                            ? statusLabel(selected.status, language) : activity.title}
                        </span>
                        <span className={`shrink-0 text-[9px] ${isLight ? "text-[#80868b]" : "text-[#71717a]"}`}>{formatTime(activity.timestampMs, language)}</span>
                      </div>
                      {(activity.tool || activity.target) && (
                        <div className={`mt-0.5 truncate font-mono text-[9px] ${isLight ? "text-[#5f6368]" : "text-[#8f8f98]"}`} title={[activity.tool, activity.target].filter(Boolean).join(" · ")}>
                          {[activity.tool, activity.target].filter(Boolean).join(" · ")}
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {selected.summary && selected.summary.trim() !== failureReason && (
            <section className={`mt-4 border-t pt-3 ${isLight ? "border-[#e4e4e7]" : "border-[#27272a]"}`}>
              <div className={`text-[10px] font-medium uppercase ${isLight ? "text-[#5f6368]" : "text-[#8f8f98]"}`}>
                {language === "zh" ? "返回摘要" : "Returned summary"}
              </div>
              <div className="mt-2 rounded-[6px] border border-[var(--surface-border-soft)] bg-[var(--surface-2)] px-3 py-2">
                <MarkdownRenderer content={selected.summary} baseFontSize={11} presentation="assistant_update" />
              </div>
            </section>
          )}

          {selected.terminalReason && selected.status !== "completed" && (
            <section className={`mt-4 border-t pt-3 ${isLight ? "border-[#e4e4e7]" : "border-[#27272a]"}`}>
              <div className="text-[10px] font-medium uppercase text-[#f87171]">
                {selected.status === "degraded"
                  ? language === "zh" ? "接管原因" : "Handoff reason"
                  : selected.status === "canceled"
                    ? language === "zh" ? "取消原因" : "Cancellation reason"
                    : language === "zh" ? "失败原因" : "Failure reason"}
              </div>
              <div
                data-testid="subagent-terminal-reason"
                title={selected.terminalReason.code}
                className={`mt-2 whitespace-pre-wrap break-words rounded-[6px] border px-3 py-2 text-[11px] leading-5 ${isLight ? "border-[#f3c5c5] bg-[#fff7f7] text-[#b3261e]" : "border-[rgba(248,113,113,0.24)] bg-[rgba(248,113,113,0.06)] text-[#fca5a5]"}`}
              >
                {selected.terminalReason.detail}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
