import React, { useId, useState } from "react";
import { IconChevronDown, IconChevronRight } from "./Icons";
import StudioHexCheckbox from "./StudioHexCheckbox";
import {
  buildTurnTaskProgressModel,
  formatTurnTaskDetail,
  turnTaskStateLabel,
  type ExplicitTurnTaskInput,
} from "../lib/chat/turnTaskProgressModel";

export interface TurnTaskProgressCardProps {
  tasks: readonly ExplicitTurnTaskInput[];
  currentPlanTaskId?: string | null;
  language: "zh" | "en";
  processFontStyle: React.CSSProperties;
  turnStatus?: string;
  isLive?: boolean;
}

export default function TurnTaskProgressCard({
  tasks,
  currentPlanTaskId = null,
  language,
  processFontStyle,
  turnStatus,
  isLive = false,
}: TurnTaskProgressCardProps) {
  // Retained visible right above the final conclusion even after tasks finish;
  // user may still collapse/expand manually via the card header.
  const [expanded, setExpanded] = useState(true);
  const taskListId = useId();

  const progressModel = buildTurnTaskProgressModel({
    tasks,
    currentPlanTaskId,
    turnStatus,
    isLive,
  });

  if (progressModel.totalCount === 0) {
    return null;
  }

  const progressedCount = progressModel.completedCount + progressModel.appliedCount;
  const zh = language === "zh";
  const { appliedCount, failedCount, blockedCount } = progressModel;
  const detail = formatTurnTaskDetail(progressModel, language);
  const headerTitle = appliedCount || blockedCount || failedCount
    ? `${zh ? "任务进度" : "Task progress"} · ${progressedCount}/${progressModel.totalCount}`
    : progressModel.overallStatus === "completed"
    ? (language === "zh"
        ? `已完成 ${progressModel.completedCount}/${progressModel.totalCount} 项任务`
        : `${progressModel.completedCount}/${progressModel.totalCount} tasks completed`)
    : progressModel.overallStatus === "in_progress"
      ? (language === "zh"
          ? `任务进度 · ${progressModel.completedCount}/${progressModel.totalCount}`
          : `Task progress · ${progressModel.completedCount}/${progressModel.totalCount}`)
      : (language === "zh"
          ? `任务清单 · 已完成 ${progressModel.completedCount}/${progressModel.totalCount}`
          : `Tasks · ${progressModel.completedCount}/${progressModel.totalCount} done`);

  return (
    <div
      data-testid="turn-task-progress-card"
      className="turn-process-font-scope ml-9 min-w-0 max-w-[calc(100%-2.25rem)] overflow-hidden rounded-xl border border-[var(--surface-border)] bg-[var(--surface-1)]"
      style={processFontStyle}
    >
      <button
        type="button"
        data-testid="turn-task-list-toggle"
        aria-expanded={expanded}
        aria-controls={taskListId}
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full min-w-0 flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-[var(--surface-2)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent)]"
      >
        <div className="flex min-w-0 items-center gap-2">
          {expanded
            ? <IconChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--surface-text-muted)]" />
            : <IconChevronRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--surface-text-muted)]" />}
          <StudioHexCheckbox status={progressModel.overallStatus} size="md" />
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-[12.5px] font-semibold tabular-nums text-[var(--surface-text-strong)]">
            {headerTitle}
            {(appliedCount > 0 || failedCount > 0 || blockedCount > 0) && (
              <span className="text-[11.5px] font-normal text-[var(--surface-text-muted)]">{detail}</span>
            )}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2.5 tabular-nums">
          <div
            aria-hidden="true"
            className="h-1.5 w-16 overflow-hidden rounded-full bg-[var(--surface-3)] sm:w-24"
          >
            <div
              className="theme-plan-progress h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none"
              style={{ width: `${progressModel.progressPercent}%` }}
            />
          </div>
        </div>
      </button>

      <div id={taskListId} hidden={!expanded}>
        {expanded && (
          <div
            data-testid="turn-task-list"
            className="divide-y divide-[var(--surface-border-soft)] border-t border-[var(--surface-border-soft)]"
          >
            {progressModel.items.map((item, idx) => {
              const isRunningItem = item.status === "in_progress";
              const isPendingItem = item.status === "pending";

              return (
                <div
                  key={`${item.id}-${idx}`}
                  data-testid="turn-task-item"
                  data-task-status={item.status}
                  className="flex min-w-0 items-start gap-2.5 px-3.5 py-2"
                >
                  <StudioHexCheckbox status={item.status} size="sm" className="mt-0.5" />
                  <span className="mt-[1px] shrink-0 text-[11.5px] tabular-nums text-[var(--surface-text-subtle)]">
                    {idx + 1}.
                  </span>
                  <div className="min-w-0 flex-1">
                    <div
                      className={`break-words text-[12px] leading-5 ${
                        isRunningItem
                          ? "font-semibold text-[var(--surface-text-strong)]"
                          : isPendingItem
                            ? "text-[var(--surface-text-muted)]"
                            : "text-[var(--surface-text)]"
                      }`}
                    >
                      {item.title}
                    </div>
                    {item.statusReason && item.status !== "completed" && (
                      <div
                        data-testid="turn-task-reason"
                        className={`mt-0.5 break-words text-[11px] leading-4 ${
                          item.status === "failed"
                            ? "text-[var(--danger-text,#f87171)]"
                            : item.status === "blocked"
                              ? "text-[#fbbf24]"
                              : "text-[var(--surface-text-subtle)]"
                        }`}
                      >
                        {item.statusReason}
                      </div>
                    )}
                    {item.validationStatus &&
                      item.validationStatus !== "none" &&
                      item.status !== "completed" && (
                        <div
                          className={`mt-0.5 text-[10.5px] leading-4 ${
                            item.validationStatus === "user" ? "text-[#fbbf24]" : "text-[#93c5fd]"
                          }`}
                        >
                          {item.validationStatus === "user"
                            ? (language === "zh" ? "待用户验证" : "User validation")
                            : (language === "zh" ? "自动验证" : "Auto validation")}
                        </div>
                      )}
                  </div>
                  {(item.status === "applied" || item.status === "failed" || item.status === "blocked") && (
                    <span className="shrink-0 text-[11px] leading-5 text-[var(--surface-text-muted)]">
                      {turnTaskStateLabel(item.status, language)}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
