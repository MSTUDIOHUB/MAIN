import React, { useId, useState } from "react";
import { IconChevronDown, IconChevronRight } from "./Icons";
import StudioHexCheckbox from "./StudioHexCheckbox";
import type { SessionCollaboration } from "../lib/sessionCollaboration";
import { memberLabels } from "../lib/sessionCollaborationUI";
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
  collaboration?: SessionCollaboration;
}

export default function TurnTaskProgressCard({
  tasks,
  currentPlanTaskId = null,
  language,
  processFontStyle,
  turnStatus,
  isLive = false,
  collaboration,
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

  const zh = language === "zh";
  const showDetail = progressModel.items.some(item => !!turnTaskStateLabel(item.status, language));
  const detail = formatTurnTaskDetail(progressModel, language, false);
  const ratio = `${progressModel.completedCount}/${progressModel.totalCount}`;
  const headerTitle = progressModel.overallStatus === "completed"
    ? (zh ? `已完成 ${ratio} 项任务` : `${ratio} tasks completed`)
    : (zh ? `任务清单 · 已完成 ${ratio}` : `Tasks · ${ratio} done`);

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
            {showDetail && (
              <span className="text-[11.5px] font-normal text-[var(--surface-text-muted)]">{detail}</span>
            )}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2.5 tabular-nums">
          <div
            role="progressbar"
            aria-label={zh ? "已完成的任务" : "Completed tasks"}
            aria-valuenow={progressModel.completedCount}
            aria-valuemin={0}
            aria-valuemax={progressModel.totalCount}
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
              const assignment = collaboration?.assignments.find(a => a.taskId === item.id);
              const phase = assignment?.notice ?? (assignment?.phase === "canceled" ? "stopped" :
                assignment?.phase === "running" && collaboration?.state === "paused" ? "paused" : assignment?.phase);
              const status = phase && memberLabels[phase][zh ? 0 : 1];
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
                        className="task-reason mt-0.5 break-words text-[11px] leading-4"
                      >
                        {item.statusReason}
                      </div>
                    )}
                    {item.validationStatus &&
                      item.validationStatus !== "none" &&
                      item.status !== "completed" && (
                        <div
                          className="task-validation mt-0.5 text-[10.5px] leading-4"
                          data-validation={item.validationStatus}
                        >
                          {item.validationStatus === "user"
                            ? (language === "zh" ? "待用户验证" : "User validation")
                            : (language === "zh" ? "自动验证" : "Auto validation")}
                        </div>
                      )}
                  </div>
                  {collaboration?.assignments.length ? (
                    <span className="max-w-[45%] shrink-0 truncate text-[11px] leading-5 text-[var(--surface-text-muted)]"
                      data-testid="task-assignee" title={assignment?.message}>
                      {assignment && assignment.phase !== "returned" && assignment.phase !== "queued"
                        ? (zh ? "成员 " : "Member ") + (collaboration.assignments.indexOf(assignment) + 1)
                        : assignment?.phase === "queued" ? "" : (zh ? "主会话" : "Main")}
                      {status && (assignment?.phase === "queued" ? status : " · " + status)}
                    </span>
                  ) : turnTaskStateLabel(item.status, language) && (
                    <span className="task-state-label text-[11px] leading-5">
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
