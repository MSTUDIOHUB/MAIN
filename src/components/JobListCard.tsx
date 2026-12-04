import { useState } from "react";
import { IconChevronUp, IconChevronDown } from "./Icons";
import StudioHexCheckbox from "./StudioHexCheckbox";
import { useAppStore } from "../store/useAppStore";
import type { JobItem } from "../store/useAppStore";
import { useActiveThemePalette } from "./useThemePalette";

interface JobListCardProps {
  jobs: JobItem[];
}

export default function JobListCard({ jobs }: JobListCardProps) {
  const [expanded, setExpanded] = useState(true);
  const theme = useActiveThemePalette().accentTokens;
  const language = useAppStore((s) => s.config.language);

  const doneCount = jobs.filter((j) => j.status === "completed").length;

  return (
    <div className="w-full max-w-3xl ml-9 mt-1 mb-2">
      <div className="bg-[var(--surface-1)] border border-[var(--surface-border)] rounded-xl shadow-sm overflow-hidden">
        {/* Header */}
        <button
          onClick={() => setExpanded(!expanded)}
          className="w-full flex items-center justify-between px-4 py-2.5 hover:bg-[var(--surface-2)] transition-colors"
        >
          <div className="flex items-center gap-2.5">
            <div className="flex flex-col gap-[3px]">
              <div className="w-3 h-[2px] rounded-full bg-[var(--surface-text-muted)]" />
              <div className="w-3 h-[2px] rounded-full bg-[var(--surface-text-muted)]" />
              <div className="w-3 h-[2px] rounded-full bg-[var(--surface-text-muted)]" />
            </div>
            <span className="text-[13px] text-[var(--surface-text-strong)]">
              {language === "zh" ? "任务列表" : "Job List"} —{" "}
              <span className="text-[var(--surface-text-muted)] tabular-nums">
                {language === "zh" ? `已完成 ${doneCount}/${jobs.length}` : `${doneCount} of ${jobs.length} done`}
              </span>
            </span>
          </div>
          {expanded ? (
            <IconChevronUp className="w-3.5 h-3.5 text-[var(--surface-text-muted)]" />
          ) : (
            <IconChevronDown className="w-3.5 h-3.5 text-[var(--surface-text-muted)]" />
          )}
        </button>

        {/* Job list */}
        {expanded && (
          <div className="px-4 pb-3 space-y-1.5 border-t border-[var(--surface-border-soft)] pt-2">
            {jobs.map((job) => {
              const isActive = job.status === "in_progress";
              const isDone = job.status === "completed";

              return (
                <div
                  key={job.id}
                  className="flex items-center justify-between py-1"
                >
                  <div className="flex items-center gap-2.5">
                    <StudioHexCheckbox status={job.status} size="sm" />

                    {/* Subject */}
                    <span
                      className={`text-[12px] leading-snug ${
                        isActive
                          ? "font-semibold"
                          : "text-[var(--surface-text-muted)]"
                      }`}
                      style={isActive ? { color: theme.light } : undefined}
                    >
                      #{job.id} {job.subject}
                    </span>
                  </div>

                  {/* Status label */}
                  <span
                    className="text-[11px] shrink-0 ml-3"
                    style={{
                      color: isActive
                        ? theme.accent
                        : isDone
                        ? theme.accent
                        : "#52525b",
                    }}
                  >
                    {isActive
                      ? language === "zh" ? "进行中" : "In progress"
                      : isDone
                      ? language === "zh" ? "完成" : "Done"
                      : language === "zh" ? "待办" : "Pending"}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
