import { isImpactPath } from "../lib/canvasImpact";
import type { ChangeEntry } from "../lib/workflowModels";
import { SnapshotDownload } from "./SnapshotDownload";
import { IconRelations } from "./Icons";

interface Props {
  entry: Pick<ChangeEntry, "taskId" | "target" | "displayTarget" | "added" | "removed" | "editCount">;
  snapshot?: string;
  language: "zh" | "en";
  onOpenDiff: (taskId: number) => void;
  onAnalyzeImpact?: (path: string) => void;
}

export default function TurnChangeEntry({ entry, snapshot, language, onOpenDiff, onAnalyzeImpact }: Props) {
  const zh = language === "zh";
  const action = zh ? "在画布中分析依赖" : "Analyze dependencies in Canvas";
  return (
    <div data-message-id={"change-" + entry.taskId} className="@container/change flex min-w-0 items-stretch rounded-lg border border-[var(--surface-border-soft)] bg-[var(--surface-2)] transition-colors hover:border-[var(--surface-border)]">
      <button
        type="button"
        onClick={() => onOpenDiff(entry.taskId)}
        data-testid="turn-change-entry"
        data-target={entry.target}
        title={entry.target}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-3 py-1.5 text-left transition-colors hover:bg-[var(--surface-3)] @max-[360px]/change:gap-1.5 @max-[360px]/change:px-2 @max-[280px]/change:flex-wrap"
      >
        <span className="min-w-0 flex-1 @max-[280px]/change:basis-full">
          <span className="block truncate text-[12.5px] font-medium text-[var(--surface-text-strong)]">{entry.displayTarget}</span>
          <span className="block truncate text-[11px] text-[var(--surface-text-subtle)]">{entry.target}</span>
        </span>
        {entry.editCount > 1 && (
          <span className="shrink-0 rounded-full border border-[var(--surface-border)] bg-[var(--surface-1)] px-2 py-0.5 text-[10px] text-[var(--surface-text-muted)]">
            {zh ? `${entry.editCount} 次编辑` : `${entry.editCount} edits`}
          </span>
        )}
        <span className="shrink-0 text-[11px] font-medium text-[#10b981]">+{entry.added}</span>
        <span className="shrink-0 text-[11px] font-medium text-[#f87171]">-{entry.removed}</span>
      </button>
      {typeof snapshot === "string" && <SnapshotDownload name={entry.displayTarget} language={language}
        bytes={() => new TextEncoder().encode(snapshot)} />}
      {onAnalyzeImpact && isImpactPath(entry.target) && (
        <button
          type="button"
          data-testid="turn-change-impact"
          data-target={entry.target}
          title={action}
          aria-label={`${action} · ${entry.target}`}
          onClick={() => onAnalyzeImpact(entry.target)}
          className="inline-flex min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-r-lg border-l border-[var(--surface-border-soft)] px-2.5 text-[11px] font-medium text-[var(--surface-text-muted)] transition-colors hover:bg-[var(--surface-3)] hover:text-[var(--surface-text-strong)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
        >
          <IconRelations aria-hidden="true" className="size-4" />
          <span className="@max-[420px]/change:hidden">{zh ? "分析依赖" : "Dependencies"}</span>
        </button>
      )}
    </div>
  );
}
