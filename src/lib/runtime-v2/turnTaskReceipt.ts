import type { TurnAggregateV1 } from "./aggregate";
import { deriveRuntimeV2ExecutionContract, scheduledCommandsByKey, normalizeContractTarget, RUNTIME_V2_CONTRACT_LIMITS } from "./executionContract";
import { latestRuntimeV2WorkspaceChange, runtimeV2DeliveredWorkspacePaths } from "./validationReceipt";
import { sameRuntimeV2File } from "./fileIdentity";
import { commandContainsFiniteValidator, normalizeValidationWorkspaceCwd } from "../validationContract";
export const UPDATE_RUNTIME_V2_TASKS_TOOL_NAME = "update_tasks" as const;
export const RUNTIME_V2_TURN_TASKS_RECEIPT_SCHEMA_VERSION = "runtime-v2-turn-tasks.v1" as const;

export type RuntimeV2TurnTaskStatus =
  | "pending"
  | "in_progress"
  | "applied"
  | "blocked"
  | "completed"
  | "skipped"
  | "failed";

export interface RuntimeV2TurnTaskItem {
  readonly id: string;
  readonly title: string;
  readonly status: RuntimeV2TurnTaskStatus;
  readonly kind?: "inspect" | "change" | "compile" | "verify";
  readonly targets?: readonly string[];
  /** Display link to an actual run_command receipt. Never scheduled or replayed. */
  readonly command?: string;
  readonly cwd?: string;
  /** Factual runtime-derived explanation when an item is not completed. */
  readonly statusReason?: string;
}

const VALID_TASK_STATUSES = new Set<RuntimeV2TurnTaskStatus>([
  "pending",
  "in_progress",
  "completed",
  "skipped",
  "failed",
]);

export function stripTaskMarkdown(text: string): string {
  return String(text || "")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeTaskStatus(raw: unknown): RuntimeV2TurnTaskStatus | null {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "done") return "completed";
  if (value === "running") return "in_progress";
  if (VALID_TASK_STATUSES.has(value as RuntimeV2TurnTaskStatus)) {
    return value as RuntimeV2TurnTaskStatus;
  }
  return null;
}

export function validateRuntimeV2TurnTasksSubmission(
  args: Readonly<Record<string, unknown>>,
): { ok: true; tasks: RuntimeV2TurnTaskItem[] } | { ok: false; message: string } {
  const rawTasks = args?.tasks;
  if (!Array.isArray(rawTasks) || rawTasks.length < 1 || rawTasks.length > 10) {
    return {
      ok: false,
      message: "update_tasks requires tasks as a non-empty array with 1 to 10 items.",
    };
  }

  const tasks: RuntimeV2TurnTaskItem[] = [];
  for (let idx = 0; idx < rawTasks.length; idx += 1) {
    const entry = rawTasks[idx];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return {
        ok: false,
        message: `Task at index ${idx} must be an object with title and status.`,
      };
    }
    const record = entry as Record<string, unknown>;
    const rawTitle = stripTaskMarkdown(String(record.title ?? ""));
    if (!rawTitle) {
      return {
        ok: false,
        message: `Task at index ${idx} requires a non-empty title.`,
      };
    }
    const status = normalizeTaskStatus(record.status);
    if (!status) {
      return {
        ok: false,
        message: `Task at index ${idx} has invalid status; expected pending, in_progress, completed, skipped, or failed.`,
      };
    }
    const id = String(record.id ?? "").trim() || `task-${idx + 1}`;
    const kind = record.kind;
    if (kind !== undefined && kind !== "inspect" && kind !== "change" && kind !== "compile" && kind !== "verify") {
      return { ok: false, message: `Task at index ${idx} has an invalid kind.` };
    }
    const targets = record.targets;
    if (targets !== undefined && (!Array.isArray(targets) || !targets.length ||
        targets.length > RUNTIME_V2_CONTRACT_LIMITS.changeTargetsMaxItems ||
        targets.some(path => typeof path !== "string" || path.length > RUNTIME_V2_CONTRACT_LIMITS.targetMaxChars || !normalizeContractTarget(path)))) {
      return { ok: false, message: `Task at index ${idx} requires valid workspace-relative targets.` };
    }
    const command = typeof record.command === "string" ? record.command.trim() : "";
    if (record.command !== undefined && (!command || command.length > RUNTIME_V2_CONTRACT_LIMITS.validationCommandMaxChars)) {
      return { ok: false, message: `Task at index ${idx} requires a non-empty command within the length limit.` };
    }
    const cwd = normalizeValidationWorkspaceCwd(record.cwd);
    if (record.cwd !== undefined && (!command || !cwd || typeof record.cwd !== "string" ||
        record.cwd.length > RUNTIME_V2_CONTRACT_LIMITS.validationCwdMaxChars)) {
      return { ok: false, message: `Task at index ${idx} needs a command and workspace-relative cwd.` };
    }
    tasks.push({
      id: id.slice(0, 80),
      title: rawTitle.slice(0, 180),
      status,
      ...(kind ? { kind } : {}),
      ...(targets ? { targets: [...new Set(targets.map(path => normalizeContractTarget(path)))] } : {}),
      ...(command ? { command, ...(cwd && cwd !== "." ? { cwd } : {}) } : {}),
    });
  }

  return { ok: true, tasks };
}

export function executeUpdateTurnTasksReceiptJson(
  args: Readonly<Record<string, unknown>>,
): string {
  const res = validateRuntimeV2TurnTasksSubmission(args);
  if (!res.ok) throw new Error(res.message);
  return JSON.stringify({
    status: "tasks_updated",
    schemaVersion: RUNTIME_V2_TURN_TASKS_RECEIPT_SCHEMA_VERSION,
    tasks: res.tasks,
  });
}

export function latestTurnTaskReceipt(
  aggregate: TurnAggregateV1 | null | undefined,
) {
  if (!aggregate) return null;
  const commands = scheduledCommandsByKey(aggregate);
  for (let idx = aggregate.events.length - 1; idx >= 0; idx -= 1) {
    const event = aggregate.events[idx];
    if (event.type !== "tool.completed" || event.status !== "succeeded") continue;
    const command = commands.get(event.idempotencyKey);
    if (
      command?.kind !== "execute_tool" ||
      command.payload.toolName !== UPDATE_RUNTIME_V2_TASKS_TOOL_NAME
    ) {
      continue;
    }

    let candidateArgs: Record<string, unknown> | null = null;
    if (typeof event.modelContent === "string" && event.modelContent.trim()) {
      try {
        const parsed = JSON.parse(event.modelContent);
        if (parsed && typeof parsed === "object" && Array.isArray(parsed.tasks)) {
          candidateArgs = { tasks: parsed.tasks };
        }
      } catch {
        // Fallback to scheduled command arguments below.
      }
    }
    if (!candidateArgs && command.payload.arguments && typeof command.payload.arguments === "object") {
      candidateArgs = command.payload.arguments as Record<string, unknown>;
    }
    if (candidateArgs) {
      const validated = validateRuntimeV2TurnTasksSubmission(candidateArgs);
      if (validated.ok && validated.tasks.length > 0) {
        return { tasks: validated.tasks, toolCallId: command.payload.toolCallId, event };
      }
    }
  }
  return null;
}

export function deriveExplicitRuntimeV2TurnTasks(
  aggregate: TurnAggregateV1 | null | undefined,
): RuntimeV2TurnTaskItem[] | null {
  return latestTurnTaskReceipt(aggregate)?.tasks ?? null;
}

export function isPureVerificationTurnTaskTitle(title: string): boolean {
  const clean = stripTaskMarkdown(title);
  if (!clean) return false;
  if (
    /修复|修改|实现|重构|补充|移除|删除|新增|更新.*(?:组件|代码|逻辑|模块|接口|管理|池|配置)|fix|implement|refactor|update\s+\w+\.(?:ts|tsx|js|cs|rs|py)/i.test(
      clean,
    )
  ) {
    return false;
  }
  return (
    /^(?:运行|执行|跑)?\s*(?:回归|单元|自动|编译|构建|语法|最终)?\s*(?:测试|验证|检查|校验|编译|构建)/i.test(clean) ||
    /^(?:run|execute|verify|validate)\b.*\b(?:tests?|checks?|build|compil|verif|validat)/i.test(clean)
  );
}

export function taskChangeTargets(task: RuntimeV2TurnTaskItem) {
  if (task.kind) return task.kind === "change" ? task.targets : undefined;
  if (!task.targets || isPureVerificationTurnTaskTitle(task.title) ||
      /^(?:read\b|inspect\b|review\b|读取|查看|审阅)/i.test(task.title)) return;
  return task.targets;
}

/** Direct edits sometimes carry a targeted checklist but no formal contract.
 * Targets can suggest batching and identify unfinished work. They never add
 * paths to a command, supply validation evidence or grant write authority. */
export function pendingTurnTaskTargets(aggregate: TurnAggregateV1) {
  const list = latestTurnTaskReceipt(aggregate);
  if (!list || list.event.run.runId !== aggregate.run?.identity.runId) return [];
  const delivered = runtimeV2DeliveredWorkspacePaths(aggregate);
  return list.tasks.flatMap(task => task.status === "pending" || task.status === "in_progress"
    ? taskChangeTargets(task)?.filter(path => !delivered.some(item => sameRuntimeV2File(path, item, aggregate.turn.workspaceKey))) ?? []
    : []);
}

export function hasPendingRuntimeV2ImplementationTasks(
  aggregate: TurnAggregateV1 | null | undefined,
): boolean {
  if (
    !aggregate ||
    (aggregate.strategy !== "execute" &&
      !(aggregate.strategy === "plan" && aggregate.workPlan?.status === "approved")) ||
    aggregate.run?.status !== "running"
  ) {
    return false;
  }
  if (deriveRuntimeV2ExecutionContract(aggregate)) {
    return false;
  }
  const list = latestTurnTaskReceipt(aggregate);
  const activeRunId = aggregate.run.identity.runId;
  if (!list || list.event.run.runId !== activeRunId) return false;
  const latestMutationSequence = latestRuntimeV2WorkspaceChange(aggregate)?.sequence ?? -1;
  for (let idx = aggregate.events.length - 1; idx >= 0; idx -= 1) {
    const event = aggregate.events[idx]!;
    if (event.sequence <= list.event.sequence) break;
    // A summary releases advisory notes until the model revises the list.
    // A later observation must not reopen them or erase a named target.
    if (event.type === "provider.responded" && event.run.runId === activeRunId && !event.result.toolCalls.length &&
        event.result.visibleText?.trim() && !event.result.diagnostics.length && !event.result.actionReceipts?.length) {
      return pendingTurnTaskTargets(aggregate).length > 0;
    }
    if (latestMutationSequence > list.event.sequence && event.type === "provider.responded" &&
        event.run.runId === activeRunId && event.sequence > latestMutationSequence &&
        event.result.toolCalls.some((call) =>
          call.name === "browser_evaluate" ||
          call.name === "computer_use" ||
          (call.name === "run_command" && commandContainsFiniteValidator(String(call.arguments?.command || call.arguments?.cmd || "")))
        )) {
      return pendingTurnTaskTargets(aggregate).length > 0;
    }
  }

  const delivered = runtimeV2DeliveredWorkspacePaths(aggregate);
  return list.tasks.some(task => {
    if (task.status !== "in_progress" && task.status !== "pending") return false;
    const targets = taskChangeTargets(task);
    if (targets?.length) return targets.some(path => !delivered.some(item => sameRuntimeV2File(path, item, aggregate.turn.workspaceKey)));
    return task.kind ? task.kind === "change" || task.kind === "inspect" : !isPureVerificationTurnTaskTitle(task.title);
  });
}

