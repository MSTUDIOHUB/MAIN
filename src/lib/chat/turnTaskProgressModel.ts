import type { RuntimeV2TurnTaskStatus } from "../runtime-v2/turnTaskReceipt";

export type TurnTaskChecklistStatus = RuntimeV2TurnTaskStatus;

export type TurnTaskValidationStatus = "none" | "user" | "browser";

export interface TurnTaskChecklistItem {
  id: string;
  title: string;
  status: TurnTaskChecklistStatus;
  validationStatus?: TurnTaskValidationStatus;
  statusReason?: string;
}

export interface ExplicitTurnTaskInput {
  id: string;
  text: string;
  status: string;
  validationStatus?: TurnTaskValidationStatus;
  statusReason?: string;
}

export interface TurnTaskProgressModel {
  items: TurnTaskChecklistItem[];
  totalCount: number;
  completedCount: number;
  appliedCount: number;
  isTerminal: boolean;
  inProgressCount: number;
  failedCount: number;
  blockedCount: number;
  partialCount: number;
  attentionCount: number;
  skippedCount: number;
  canceledCount: number;
  noChangeCount: number;
  progressPercent: number;
  overallStatus: TurnTaskChecklistStatus;
}

export function formatTurnTaskDetail(model: TurnTaskProgressModel, language: "zh" | "en", includeCompleted = true) {
  const zh = language === "zh";
  const { completedCount, appliedCount, failedCount, blockedCount, partialCount, attentionCount, skippedCount,
    canceledCount, noChangeCount } = model;
  return [
    includeCompleted && completedCount > 0 && (zh ? `完成 ${completedCount}` : `${completedCount} done`),
    partialCount > 0 && (zh ? `部分完成 ${partialCount}` : `${partialCount} partial`),
    attentionCount > 0 && (zh ? `待处理 ${attentionCount}` : `${attentionCount} need attention`),
    appliedCount > 0 && (zh ? `已写入 ${appliedCount}` : `${appliedCount} applied`),
    failedCount > 0 && (zh ? `失败 ${failedCount}` : `${failedCount} failed`),
    blockedCount > 0 && (zh ? `受阻 ${blockedCount}` : `${blockedCount} blocked`),
    canceledCount > 0 && (zh ? `已停止 ${canceledCount}` : `${canceledCount} stopped`),
    skippedCount > 0 && (zh ? `跳过 ${skippedCount}` : `${skippedCount} skipped`),
    noChangeCount > 0 && (zh ? `无需修改 ${noChangeCount}` : `${noChangeCount} unchanged`),
  ].filter(Boolean).join(" · ");
}

const stateLabels: Partial<Record<TurnTaskChecklistStatus, [string, string]>> = {
  applied: ["已写入", "Applied"], failed: ["失败", "Failed"], blocked: ["受阻", "Blocked"],
  partial: ["部分完成", "Partial"], needs_attention: ["待处理", "Needs attention"],
  no_change: ["无需修改", "No change needed"], skipped: ["已跳过", "Skipped"], canceled: ["已停止", "Stopped"],
};

export function turnTaskStateLabel(status: string, language: "zh" | "en") {
  return stateLabels[status as TurnTaskChecklistStatus]?.[language === "zh" ? 0 : 1] || "";
}

function normalizeExplicitTaskStatus(status: string): TurnTaskChecklistStatus {
  const value = String(status || "").toLowerCase();
  if (value === "completed" || value === "done") return "completed";
  if (value === "partial" || value === "skipped" || value === "canceled" || value === "no_change" || value === "needs_attention") return value;
  if (value === "applied") return "applied";
  if (value === "in_progress" || value === "running") return "in_progress";
  if (value === "failed" || value === "error") return "failed";
  if (value === "blocked" || value === "rejected") return "blocked";
  return "pending";
}

function stripInlineMarkdown(text: string): string {
  return String(text || "")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildTurnTaskProgressModel(input: {
  tasks?: readonly ExplicitTurnTaskInput[];
  currentPlanTaskId?: string | null;
  turnStatus?: string;
  isLive?: boolean;
}): TurnTaskProgressModel {
  const {
    tasks = [],
    currentPlanTaskId = null,
    turnStatus = "",
    isLive = false,
  } = input;

  const normalizedTurnStatus = String(turnStatus || "").toLowerCase();
  const isTerminalTurnStatus =
    !isLive &&
    (normalizedTurnStatus === "done" ||
      normalizedTurnStatus === "completed" ||
      normalizedTurnStatus === "partial" ||
      normalizedTurnStatus === "canceled" ||
      normalizedTurnStatus === "blocked" ||
      normalizedTurnStatus === "error" ||
      normalizedTurnStatus === "failed");

  const items: TurnTaskChecklistItem[] = tasks
    .map((task, idx) => {
      let status = normalizeExplicitTaskStatus(task.status);
      if (!isTerminalTurnStatus && status === "pending" && currentPlanTaskId && task.id === currentPlanTaskId) {
        status = "in_progress";
      }
      if (isTerminalTurnStatus && (status === "in_progress" || status === "pending")) {
        if (normalizedTurnStatus === "canceled") status = "canceled";
        else if (status === "in_progress" && ["error", "failed"].includes(normalizedTurnStatus)) status = "failed";
        else if (status === "in_progress" && normalizedTurnStatus === "blocked") status = "blocked";
        else status = "needs_attention";
      }
      return {
        id: String(task.id || idx + 1),
        title: stripInlineMarkdown(task.text),
        status,
        validationStatus: task.validationStatus ?? "none",
        ...(status !== "completed" && task.statusReason?.trim()
          ? { statusReason: task.statusReason.trim() }
          : {}),
      };
    })
    .filter((item) => item.title.length > 0);

  const totalCount = items.length;
  const completedCount = items.filter((item) => item.status === "completed").length;
  const appliedCount = items.filter((item) => item.status === "applied").length;
  const inProgressCount = items.filter((item) => item.status === "in_progress").length;
  const failedCount = items.filter((item) => item.status === "failed").length;
  const blockedCount = items.filter((item) => item.status === "blocked").length;
  const partialCount = items.filter(item => item.status === "partial").length;
  const attentionCount = items.filter(item => item.status === "needs_attention").length;
  const skippedCount = items.filter(item => item.status === "skipped").length;
  const canceledCount = items.filter(item => item.status === "canceled").length;
  const noChangeCount = items.filter(item => item.status === "no_change").length;
  const progressPercent = totalCount > 0 ? Math.round(completedCount / totalCount * 100) : 0;

  let overallStatus: TurnTaskChecklistStatus = "pending";
  if (
    isLive &&
    (inProgressCount > 0 ||
      normalizedTurnStatus === "executing" ||
      normalizedTurnStatus === "planning")
  ) {
    overallStatus = "in_progress";
  } else if (!isTerminalTurnStatus && inProgressCount > 0) {
    overallStatus = "in_progress";
  } else if (failedCount > 0 || normalizedTurnStatus === "error" || normalizedTurnStatus === "failed") {
    overallStatus = "failed";
  } else if (
    blockedCount > 0 ||
    normalizedTurnStatus === "blocked" ||
    normalizedTurnStatus === "paused" ||
    normalizedTurnStatus === "stopped_no_action"
  ) {
    overallStatus = "blocked";
  } else if (attentionCount || partialCount || appliedCount || canceledCount || skippedCount || noChangeCount) {
    overallStatus = attentionCount ? "needs_attention" : partialCount ? "partial" : appliedCount ? "applied"
      : canceledCount ? "canceled" : skippedCount ? "skipped" : "no_change";
  } else if (totalCount > 0 && completedCount === totalCount) {
    overallStatus = "completed";
  }

  return {
    items,
    totalCount,
    completedCount,
    appliedCount,
    isTerminal: isTerminalTurnStatus,
    inProgressCount,
    failedCount,
    blockedCount,
    partialCount, attentionCount, skippedCount, canceledCount, noChangeCount,
    progressPercent,
    overallStatus,
  };
}
