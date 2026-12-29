import { taskSourceIndex, verifiedNoChange } from "./turnTaskTargets";
import type { TurnAggregateV1 } from "./aggregate";
import { deriveRuntimeV2ExecutionContract, runtimeV2ExecutionContractMutationTargets, scheduledCommandsByKey, normalizeContractTarget, RUNTIME_V2_CONTRACT_LIMITS } from "./executionContract";
import { latestRuntimeV2WorkspaceChange, runtimeV2DeliveredWorkspacePaths } from "./validationReceipt";
import { normalizeRuntimeV2FileIdentity, sameRuntimeV2File } from "./fileIdentity";
import { commandContainsFiniteValidator, normalizeValidationWorkspaceCwd } from "../validationContract";
export const UPDATE_RUNTIME_V2_TASKS_TOOL_NAME = "update_tasks" as const;
export const RUNTIME_V2_TURN_TASKS_RECEIPT_SCHEMA_VERSION = "runtime-v2-turn-tasks.v1" as const;

import type { RuntimeV2TurnTaskItem, RuntimeV2TurnTaskStatus } from "./turnTaskTypes";
export type { RuntimeV2TurnTaskItem, RuntimeV2TurnTaskStatus } from "./turnTaskTypes";

const VALID_TASK_STATUSES = new Set<RuntimeV2TurnTaskStatus>([
  "pending",
  "in_progress",
  "completed",
  "blocked",
  "no_change",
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
        message: `Task at index ${idx} has invalid status; expected one of ${[...VALID_TASK_STATUSES].join(", ")}.`,
      };
    }
    const id = String(record.id ?? "").trim().slice(0, 80) || `task-${idx + 1}`;
    if (tasks.some(task => task.id === id)) return { ok: false, message: "Task IDs must be unique." };
    const dependencies = record.depends_on;
    if (dependencies !== undefined && (!Array.isArray(dependencies) ||
        dependencies.some(key => !tasks.some(t => t.id === key)))) {
      return { ok: false, message: "depends_on must reference earlier checklist IDs. List prerequisites first." };
    }
    const kind = record.kind;
    if (kind !== undefined && kind !== "inspect" && kind !== "change" && kind !== "compile" && kind !== "verify") {
      return { ok: false, message: `Task at index ${idx} has an invalid kind.` };
    }
    const validPaths = (paths: unknown): paths is string[] => Array.isArray(paths) &&
      paths.length <= RUNTIME_V2_CONTRACT_LIMITS.changeTargetsMaxItems &&
      paths.every(path => typeof path === "string" && path.length <= RUNTIME_V2_CONTRACT_LIMITS.targetMaxChars && !!normalizeContractTarget(path));
    const targets = record.targets === undefined ? [] : record.targets;
    const directories = record.directories === undefined ? [] : record.directories;
    const validTargets = validPaths(targets);
    if (!validTargets || !validPaths(directories)) {
      const field = validTargets ? "directories" : "targets";
      return { ok: false, message: `tasks[${idx}].${field} needs workspace-relative paths (no absolute paths, '.' or '..'). Omit paths for external work. Only kind=inspect accepts directories. For changes use exact files in targets.` };
    }
    if (directories.length && kind !== "inspect") {
      return { ok: false, message: `tasks[${idx}].directories requires kind=inspect. Omit directories for this step and use targets for known workspace-relative files.` };
    }
    const reason = typeof record.reason === "string" ? stripTaskMarkdown(record.reason).slice(0, 360) : "";
    if (status === "no_change" && (kind !== "change" || !reason || !targets.length)) {
      return { ok: false, message: "no_change needs a change task with inspected file targets and a reason." };
    }
    const files = new Set<string>();
    const scopes = new Set(directories.map(path => normalizeContractTarget(path)));
    for (const path of targets) {
      if (kind === "inspect" && /[\\/]\s*$/.test(path)) scopes.add(normalizeContractTarget(path));
      else files.add(normalizeContractTarget(path));
    }
    if ([...scopes].some(path => files.has(path))) return { ok: false, message: "A file and directory cannot share the same path." };
    const command = typeof record.command === "string" ? record.command.trim() : "";
    if (record.command !== undefined && (!command || command.length > RUNTIME_V2_CONTRACT_LIMITS.validationCommandMaxChars)) {
      return { ok: false, message: `Task at index ${idx} requires a non-empty command within the length limit.` };
    }
    const ids = record.evidence_ids ?? record.evidenceIds;
    if (ids !== undefined && (command || kind === "change" || kind === "inspect" ||
        !Array.isArray(ids) || ids.length < 1 || ids.length > 12 ||
        ids.some(id => typeof id !== "string" || !/^E[1-9]\d{0,9}$/.test(id)) || new Set(ids).size !== ids.length)) {
      return { ok: false, message: "Use distinct run_command evidence_ids for a command step, without command or cwd." };
    }
    const cwd = normalizeValidationWorkspaceCwd(record.cwd);
    if (record.cwd !== undefined && (!command || !cwd || typeof record.cwd !== "string" ||
        record.cwd.length > RUNTIME_V2_CONTRACT_LIMITS.validationCwdMaxChars)) {
      return { ok: false, message: `Task at index ${idx} needs a command and workspace-relative cwd.` };
    }
    tasks.push({
      id,
      title: rawTitle.slice(0, 180),
      status,
      ...(kind ? { kind } : {}),
      ...(Array.isArray(dependencies) && dependencies.length ? { depends_on: [...new Set<string>(dependencies)] } : {}),
      ...(files.size ? { targets: [...files] } : {}),
      ...(scopes.size ? { directories: [...scopes] } : {}),
      ...(reason && ["blocked", "failed", "skipped", "no_change"].includes(status) ? { reason } : {}),
      ...(Array.isArray(ids) ? { evidenceIds: ids as string[] } : {}),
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

export function* turnTaskReceipts(
  aggregate: TurnAggregateV1 | null | undefined,
  beforeSequence = Infinity,
) {
  if (!aggregate) return;
  const commands = scheduledCommandsByKey(aggregate);
  for (let idx = aggregate.events.length - 1; idx >= 0; idx -= 1) {
    const event = aggregate.events[idx];
    if (event.type !== "tool.completed" || event.status !== "succeeded" || event.sequence >= beforeSequence) continue;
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
        const tasks = validated.tasks;
        // v1 lists could omit kind on a batch of explicit edit targets.
        // Recover that link only from a real matching write in this batch.
        // A bare title, tool suggestion or read must never create edit scope.
        const untyped = tasks.filter(t => !t.kind && t.targets?.length && !t.command && !t.evidenceIds && t.status !== "skipped");
        if (untyped.length && aggregate.strategy === "execute") {
          const changed = new Set(runtimeV2DeliveredWorkspacePaths(aggregate)
            .map(path => normalizeRuntimeV2FileIdentity(path, aggregate.turn.workspaceKey)));
          if (untyped.some(t => t.targets!.some(path => changed.has(path)))) {
            for (const item of untyped) {
              const index = tasks.indexOf(item);
              tasks[index] = { ...item, kind: "change" };
            }
          }
        }
        yield { tasks, toolCallId: command.payload.toolCallId, event };
      }
    }
  }
}

export function latestTurnTaskReceipt(aggregate: TurnAggregateV1 | null | undefined) {
  for (const list of turnTaskReceipts(aggregate)) return list;
  return null;
}

export function deriveExplicitRuntimeV2TurnTasks(
  aggregate: TurnAggregateV1 | null | undefined,
): RuntimeV2TurnTaskItem[] | null {
  return latestTurnTaskReceipt(aggregate)?.tasks ?? null;
}

/** A caption is presentation, never an instruction to edit a path. */
export function taskChangeTargets(task: RuntimeV2TurnTaskItem) {
  return task.kind === "change" ? task.targets : undefined;
}

/** Direct edits sometimes carry a targeted checklist but no formal contract.
 * Targets can suggest batching and identify unfinished work. They never add
 * paths to a command, supply validation evidence or grant write authority. */
export function pendingTurnTaskTargets(aggregate: TurnAggregateV1) {
  const list = latestTurnTaskReceipt(aggregate);
  if (!list || list.event.run.runId !== aggregate.run?.identity.runId) return [];
  const delivered = new Set(runtimeV2DeliveredWorkspacePaths(aggregate).map(path => normalizeRuntimeV2FileIdentity(path, aggregate.turn.workspaceKey)!).filter(Boolean));
  const sources = list.tasks.some(task => task.status === "no_change") ? taskSourceIndex(aggregate) : null;
  const contract = sources && deriveRuntimeV2ExecutionContract(aggregate);
  const required = new Set(contract ? runtimeV2ExecutionContractMutationTargets(contract)
    .flatMap(path => normalizeRuntimeV2FileIdentity(path, aggregate.turn.workspaceKey) ?? []) : []);
  return [...new Set(list.tasks.flatMap(task => {
    if (task.status === "skipped" || (sources && verifiedNoChange(task, sources, delivered, required))) return [];
    return taskChangeTargets(task)?.filter(path => !delivered.has(path)) ?? [];
  }))];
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
  if (pendingTurnTaskTargets(aggregate).length) return true;
  const latestMutationSequence = latestRuntimeV2WorkspaceChange(aggregate)?.sequence ?? -1;
  for (let idx = aggregate.events.length - 1; idx >= 0; idx -= 1) {
    const event = aggregate.events[idx]!;
    if (event.sequence <= list.event.sequence) break;
    // A summary releases advisory notes until the model revises the list.
    // A later observation must not reopen them or erase a named target.
    if (event.type === "provider.responded" && event.run.runId === activeRunId && !event.result.toolCalls.length &&
        event.result.visibleText?.trim() && !event.result.diagnostics.length && !event.result.actionReceipts?.length) {
      return false;
    }
    if (latestMutationSequence > list.event.sequence && event.type === "provider.responded" &&
        event.run.runId === activeRunId && event.sequence > latestMutationSequence &&
        event.result.toolCalls.some((call) =>
          call.name === "browser_evaluate" ||
          call.name === "computer_use" ||
          (call.name === "run_command" && commandContainsFiniteValidator(String(call.arguments?.command || call.arguments?.cmd || "")))
        )) {
      return false;
    }
  }

  const delivered = runtimeV2DeliveredWorkspacePaths(aggregate);
  return list.tasks.some(task => {
    if (task.status !== "in_progress" && task.status !== "pending") return false;
    const targets = taskChangeTargets(task);
    if (targets?.length) return targets.some(path => !delivered.some(item => sameRuntimeV2File(path, item, aggregate.turn.workspaceKey)));
    return task.kind === "change" || task.kind === "inspect" || (!task.kind && !task.command && task.status === "in_progress");
  });
}

