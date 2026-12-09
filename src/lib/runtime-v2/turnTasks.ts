import type { TurnAggregateV1 } from "./aggregate";
import { deriveRuntimeV2ExecutionContract, scheduledCommandsByKey } from "./executionContract";
import {
  deriveRuntimeV2ExecutionContractCoverage,
  deriveRuntimeV2ExecutionContractMutationCoverage,
} from "./executionContractCoverage";
import { deriveRuntimeV2PlanExecutionCoverage } from "./planExecution";
import { workspacePathsReferToSameFile } from "../workspacePaths";

export const UPDATE_RUNTIME_V2_TASKS_TOOL_NAME = "update_tasks" as const;
export const RUNTIME_V2_TURN_TASKS_RECEIPT_SCHEMA_VERSION = "runtime-v2-turn-tasks.v1" as const;

export type RuntimeV2TurnTaskStatus =
  | "pending"
  | "in_progress"
  | "applied"
  | "completed"
  | "skipped"
  | "failed";

export interface RuntimeV2TurnTaskItem {
  readonly id: string;
  readonly title: string;
  readonly status: RuntimeV2TurnTaskStatus;
}

const VALID_TASK_STATUSES = new Set<RuntimeV2TurnTaskStatus>([
  "pending",
  "in_progress",
  "completed",
  "skipped",
  "failed",
]);

function stripTaskMarkdown(text: string): string {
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

function summarizeSentence(text: string, maxChars = 120): string {
  const clean = stripTaskMarkdown(text);
  if (!clean) return "";
  const firstClause = clean.split(/[。\n.;；]/)[0]?.trim() || clean;
  if (firstClause.length <= maxChars) return firstClause;
  return `${firstClause.slice(0, maxChars - 1).trim()}…`;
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
    tasks.push({
      id: id.slice(0, 80),
      title: rawTitle.slice(0, 180),
      status,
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

function finalizeTaskStatusesOnTerminal(
  tasks: readonly RuntimeV2TurnTaskItem[],
  aggregate: TurnAggregateV1,
): RuntimeV2TurnTaskItem[] {
  if (aggregate.run?.status !== "completed" || !aggregate.terminalOutcome) {
    return [...tasks];
  }
  const kind = aggregate.terminalOutcome.resultKind;
  if (kind === "success") {
    return tasks.map((task) =>
      task.status === "in_progress" || task.status === "pending"
        ? { ...task, status: "completed" }
        : task,
    );
  }
  if (kind === "error") {
    return tasks.map((task) =>
      task.status === "in_progress" ? { ...task, status: "failed" } : task,
    );
  }
  if (kind === "partial" || kind === "blocked" || kind === "canceled") {
    return tasks.map((task) =>
      task.status === "in_progress" ? { ...task, status: "pending" } : task,
    );
  }
  return [...tasks];
}

export function deriveExplicitRuntimeV2TurnTasks(
  aggregate: TurnAggregateV1 | null | undefined,
): RuntimeV2TurnTaskItem[] | null {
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
        return validated.tasks;
      }
    }
  }
  return null;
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
  const explicit = deriveExplicitRuntimeV2TurnTasks(aggregate);
  if (!explicit || explicit.length === 0) return false;

  const activeRunId = aggregate.run.identity.runId;
  for (let idx = aggregate.events.length - 1; idx >= 0; idx -= 1) {
    const event = aggregate.events[idx];
    if (event.type === "provider.responded" && event.run.runId === activeRunId) {
      if (event.result.toolCalls.length === 0) return false;
      break;
    }
  }

  return explicit.some(
    (task) =>
      (task.status === "in_progress" || task.status === "pending") &&
      !isPureVerificationTurnTaskTitle(task.title),
  );
}

export function formatRuntimeV2TurnTasksAnchor(
  aggregate: TurnAggregateV1 | null | undefined,
): string {
  const explicit = deriveExplicitRuntimeV2TurnTasks(aggregate);
  if (!explicit || explicit.length === 0) return "";
  const completedCount = explicit.filter(
    (task) => task.status === "completed" || task.status === "skipped",
  ).length;
  return `[turn_tasks_v1] Active task checklist (${completedCount}/${explicit.length} done): ${JSON.stringify(explicit)}. Complete all remaining implementation tasks before concluding, and call update_tasks alongside your progress to mark finished tasks completed.`;
}

function collectActiveExecutionTargets(aggregate: TurnAggregateV1): string[] {
  const targets: string[] = [];
  const pushTarget = (value: unknown) => {
    if (typeof value === "string" && value.trim()) {
      targets.push(value.trim());
    }
  };
  for (const command of aggregate.scheduledCommands) {
    if (command.kind !== "execute_tool") continue;
    const payload = command.payload;
    pushTarget(payload.target);
    const args = payload.arguments;
    if (args && typeof args === "object" && !Array.isArray(args)) {
      const record = args as Record<string, unknown>;
      pushTarget(record.path);
      pushTarget(record.file_path);
    }
    if (Array.isArray(payload.sourcePaths)) {
      for (const path of payload.sourcePaths) pushTarget(path);
    }
  }
  const activeRunId = aggregate.run?.identity.runId;
  for (const job of aggregate.subagents) {
    if (job.status !== "queued" && job.status !== "running") continue;
    if (activeRunId && job.run.runId !== activeRunId) continue;
    for (const path of job.allowedPaths || []) pushTarget(path);
  }
  return targets;
}

function resolveActiveWorkPlanReadyStepIndexes(
  aggregate: TurnAggregateV1,
  readyStepIndexes: readonly number[],
): ReadonlySet<number> {
  if (aggregate.run?.status !== "running" || readyStepIndexes.length === 0) {
    return new Set();
  }
  if (readyStepIndexes.length === 1) {
    return new Set(readyStepIndexes);
  }
  const steps = aggregate.sealedWorkPlan?.draft.steps || [];
  const activeTargets = collectActiveExecutionTargets(aggregate);
  if (activeTargets.length > 0) {
    const matched = readyStepIndexes.filter((idx) =>
      (steps[idx]?.targets || []).some((stepTarget) =>
        activeTargets.some((activeTarget) =>
          workspacePathsReferToSameFile(activeTarget, stepTarget),
        ),
      ),
    );
    if (matched.length > 0) {
      return new Set(matched);
    }
  }
  return new Set([readyStepIndexes[0]!]);
}

export function deriveRuntimeV2TurnTasks(
  aggregate: TurnAggregateV1 | null | undefined,
  language: "zh" | "en" = "zh",
): RuntimeV2TurnTaskItem[] {
  if (!aggregate) return [];

  // Source A: Latest succeeded `update_tasks` receipt in aggregate.events
  const explicit = deriveExplicitRuntimeV2TurnTasks(aggregate);
  if (explicit && explicit.length > 0) {
    return finalizeTaskStatusesOnTerminal(explicit, aggregate);
  }

  // Source B: Derive concise repair/verification tasks from RuntimeV2ExecutionContract when present
  if (aggregate.strategy === "execute") {
    const contract = deriveRuntimeV2ExecutionContract(aggregate);
    if (contract) {
      const mutationCoverage = deriveRuntimeV2ExecutionContractMutationCoverage(aggregate);
      const settledTargets = [...mutationCoverage.committedTargets, ...mutationCoverage.satisfiedAbsentTargets];
      const isRunning = aggregate.run?.status === "running";
      const contractTasks: RuntimeV2TurnTaskItem[] = [];
      let markedActive = false;

      const activeChanges = contract.changes.filter((change) => change.operation !== "preserve");
      activeChanges.forEach((change, idx) => {
        const allCommitted = change.targets.length > 0 && change.targets.every((target) =>
          settledTargets.some((settled) => workspacePathsReferToSameFile(settled, target)),
        );
        let status: RuntimeV2TurnTaskStatus = "pending";
        if (allCommitted) {
          status = "completed";
        } else if (isRunning && !markedActive) {
          status = "in_progress";
          markedActive = true;
        }
        const title = summarizeSentence(change.change) || change.targets.join(", ");
        if (title) {
          contractTasks.push({
            id: `contract-change-${idx + 1}`,
            title,
            status,
          });
        }
      });

      if (contract.validations.length > 0) {
        const validationCoverage = deriveRuntimeV2ExecutionContractCoverage(aggregate, []);
        const allValidationsPassed = validationCoverage.missingValidationIndexes.length === 0 &&
          mutationCoverage.pendingTargets.length === 0;
        const latestValidationFailed = aggregate.events.some(
          (event) =>
            event.type === "validation.completed" &&
            !event.passed &&
            event.sequence > (mutationCoverage.latestMutationSequence ?? -1),
        );
        let validationStatus: RuntimeV2TurnTaskStatus = "pending";
        if (allValidationsPassed) {
          validationStatus = "completed";
        } else if (isRunning && mutationCoverage.pendingTargets.length === 0) {
          validationStatus = "in_progress";
        } else if (!isRunning && latestValidationFailed) {
          validationStatus = "failed";
        }
        contractTasks.push({
          id: "contract-validation",
          title: language === "zh" ? "运行验证检查确认修改结果" : "Run verification checks",
          status: validationStatus,
        });
      }

      if (contractTasks.length >= 2) {
        return finalizeTaskStatusesOnTerminal(contractTasks, aggregate);
      }
    }
  }

  // Source C: Approved WorkPlan steps (for Plan execution turns / historical replay)
  if (
    aggregate.workPlan?.status === "approved" &&
    aggregate.sealedWorkPlan?.draft.steps &&
    aggregate.sealedWorkPlan.draft.steps.length > 0
  ) {
    const coverage = deriveRuntimeV2PlanExecutionCoverage(aggregate);
    const planSucceeded =
      aggregate.run?.status === "completed" &&
      aggregate.terminalOutcome?.resultKind === "success";
    const activeReadySteps = resolveActiveWorkPlanReadyStepIndexes(
      aggregate,
      coverage?.readyStepIndexes ?? [],
    );
    return aggregate.sealedWorkPlan.draft.steps.flatMap((step, idx) => {
      if (step.operation === "preserve") return [];
      let status: RuntimeV2TurnTaskStatus = "pending";
      if (planSucceeded) {
        status = "completed";
      } else if (coverage?.completedStepIndexes.includes(idx)) {
        status = "applied";
      } else if (activeReadySteps.has(idx)) {
        status = "in_progress";
      }
      return [{
        id: `workplan-step-${idx + 1}`,
        title: stripTaskMarkdown(step.title) || summarizeSentence(step.change),
        status,
      }];
    });
  }

  return [];
}
