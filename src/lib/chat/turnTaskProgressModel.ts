export type TurnTaskChecklistStatus =
  | "completed"
  | "applied"
  | "in_progress"
  | "pending"
  | "failed"
  | "blocked";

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
  progressPercent: number;
  overallStatus: TurnTaskChecklistStatus;
}

export function formatTurnTaskDetail(model: TurnTaskProgressModel, language: "zh" | "en") {
  const zh = language === "zh";
  const { completedCount, appliedCount, failedCount, blockedCount } = model;
  return [
    completedCount > 0 && (zh ? `完成 ${completedCount}` : `${completedCount} done`),
    appliedCount > 0 && (zh ? `已写入 ${appliedCount}` : `${appliedCount} applied`),
    failedCount > 0 && (zh ? `失败 ${failedCount}` : `${failedCount} failed`),
    blockedCount > 0 && (zh ? `受阻 ${blockedCount}` : `${blockedCount} blocked`),
  ].filter(Boolean).join(" · ");
}

export function turnTaskStateLabel(status: string, language: "zh" | "en") {
  const zh = language === "zh";
  if (status === "applied") return zh ? "已写入" : "Applied";
  if (status === "failed") return zh ? "失败" : "Failed";
  if (status === "blocked") return zh ? "受阻" : "Blocked";
  return "";
}

function normalizeExplicitTaskStatus(status: string): TurnTaskChecklistStatus {
  const value = String(status || "").toLowerCase();
  if (value === "completed" || value === "done" || value === "skipped") return "completed";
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
      if (status !== "completed" && status !== "applied" && currentPlanTaskId && task.id === currentPlanTaskId) {
        status = "in_progress";
      }
      if (isTerminalTurnStatus && status === "in_progress") {
        status = normalizedTurnStatus === "error" || normalizedTurnStatus === "failed"
          ? "failed"
          : "pending";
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
  const progressPercent = totalCount > 0 ? Math.round(((completedCount + appliedCount) / totalCount) * 100) : 0;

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
    progressPercent,
    overallStatus,
  };
}
