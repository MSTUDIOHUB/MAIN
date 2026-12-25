import type { TurnAggregateV1 } from "./aggregate";
import { deriveRuntimeV2ExecutionContract, runtimeV2ExecutionContractMutationTargets } from "./executionContract";
import { deriveRuntimeV2ExecutionContractMutationCoverage } from "./executionContractCoverage";
import { sameRuntimeV2File } from "./fileIdentity";
import { deriveRuntimeV2PlanExecutionCoverage } from "./planExecution";
import { runtimeV2SubagentsForCurrentRun } from "./subagents";
import { workspacePathsReferToSameFile } from "../workspacePaths";

import { projectExecutionTasks, taskVerificationStatus } from "./turnTaskEvidence";
import { legacyTaskNamesCommand } from "./turnTaskCommands";
import { annotateTurnTaskReasons } from "./turnTaskReasons";
import { latestTurnTaskReceipt, stripTaskMarkdown, taskChangeTargets, type RuntimeV2TurnTaskItem, type RuntimeV2TurnTaskStatus } from "./turnTaskReceipt";
import { runtimeV2DeliveredWorkspacePaths } from "./validationReceipt";
export * from "./turnTaskReceipt";

function summarizeSentence(text: string, maxChars = 120): string {
  const clean = stripTaskMarkdown(text);
  if (!clean) return "";
  const firstClause = clean.split(/[。\n;；]|\.(?=\s|$)/)[0]?.trim() || clean;
  if (firstClause.length <= maxChars) return firstClause;
  return `${firstClause.slice(0, maxChars - 1).trim()}…`;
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
      !task.targets?.length && !task.kind && !task.command && (task.status === "in_progress" || task.status === "pending") &&
      !(aggregate.strategy === "execute" && legacyTaskNamesCommand(task.title))
        ? { ...task, status: "completed" }
        : task.status === "in_progress" ? { ...task, status: "pending" } : task,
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

function projectSubmittedTasks(
  aggregate: TurnAggregateV1,
  submitted: NonNullable<ReturnType<typeof latestTurnTaskReceipt>>,
): RuntimeV2TurnTaskItem[] {
  const tasks = aggregate.strategy === "execute" ? projectExecutionTasks(aggregate, submitted) : submitted.tasks;
  return finalizeTaskStatusesOnTerminal(tasks, aggregate);
}

export function formatRuntimeV2TurnTasksAnchor(
  aggregate: TurnAggregateV1 | null | undefined,
): string {
  const submitted = latestTurnTaskReceipt(aggregate);
  if (!aggregate || !submitted) return "";
  const completedCount = submitted.tasks.filter(
    (task) => task.status === "completed" || task.status === "skipped",
  ).length;
  const projected = projectSubmittedTasks(aggregate, submitted);
  if (aggregate.strategy === "analyze") {
    return `[turn_tasks_v1] Active task checklist (${completedCount}/${projected.length} done): ${JSON.stringify(projected)}.`;
  }
  // A submitted completion can still be awaiting verification. Resubmitting
  // the checklist cannot change the status derived from actual receipts.
  const submission = completedCount === submitted.tasks.length
    ? "All checklist items are already marked done or skipped in your last submission."
    : `Your last submission marked ${completedCount}/${submitted.tasks.length} items done or skipped.`;
  const contract = deriveRuntimeV2ExecutionContract(aggregate);
  const contractMutationTargets = contract ? runtimeV2ExecutionContractMutationTargets(contract) : [];
  const settled = contract
    ? (() => {
        const cov = deriveRuntimeV2ExecutionContractMutationCoverage(aggregate);
        return [...cov.committedTargets, ...cov.satisfiedAbsentTargets];
      })()
    : runtimeV2DeliveredWorkspacePaths(aggregate);
  const uneditedTargets = submitted.tasks.flatMap((task, index) => {
    if (task.status === "skipped") return [];
    const projectedStatus = projected[index]?.status;
    const paths = taskChangeTargets(task);
    if (!paths?.length) return [];
    const missing = paths.filter(
      (path) => !settled.some((item) => sameRuntimeV2File(path, item, aggregate.turn.workspaceKey)),
    );
    if (!missing.length) return [];
    const outsideContract =
      contract !== null &&
      missing.some(
        (path) => !contractMutationTargets.some((allowed) => sameRuntimeV2File(allowed, path, aggregate.turn.workspaceKey)),
      );
    const partiallySettled = paths.some((path) =>
      settled.some((item) => sameRuntimeV2File(path, item, aggregate.turn.workspaceKey)),
    );
    const shouldWarn =
      (projectedStatus === "pending" && (task.status === "completed" || outsideContract || partiallySettled)) ||
      (projectedStatus === "in_progress" && (outsideContract || partiallySettled)) ||
      (projectedStatus === "applied" && outsideContract);
    return shouldWarn ? [`${task.id}: ${missing.join(", ")}`] : [];
  });
  const uneditedNotice = uneditedTargets.length
    ? ` Unedited change targets kept pending (${uneditedTargets.join("; ")}): edit them, or call update_tasks to remove files confirmed unchanged after inspection instead of repeating reads.`
    : "";
  const updateRule = uneditedTargets.length
    ? "Do not call update_tasks again unless the work, targets, or a task status changes."
    : "Do not call update_tasks again unless the work or a task status changes.";
  return `[turn_tasks_v1] ${submission} Current progress from linked receipts: ${JSON.stringify(projected)}${uneditedNotice} MAIN tracks file targets and exact commands. Keep other steps current with update_tasks as work advances. ${updateRule} Never repeat successful actions for the list.`;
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
  const explicit = latestTurnTaskReceipt(aggregate);
  if (explicit) {
    return annotateTurnTaskReasons({
      aggregate,
      tasks: projectSubmittedTasks(aggregate, explicit),
      submitted: explicit,
      language,
    });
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
          status = aggregate.terminalOutcome?.resultKind === "success" ? "completed" : "applied";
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
            kind: "change",
            ...(change.targets.length ? { targets: change.targets } : {}),
          });
        }
      });

      if (contract.validations.length > 0) {
        const validationStatus = mutationCoverage.pendingTargets.length ? "pending"
          : taskVerificationStatus(aggregate, "verify", mutationCoverage.latestMutationSequence);
        const singleCheck = contract.validations.length === 1 && contract.validations[0]!.kind === "finite_command"
          ? contract.validations[0]!
          : undefined;
        contractTasks.push({
          id: "contract-validation",
          title: language === "zh" ? "运行验证检查确认修改结果" : "Run verification checks",
          status: validationStatus,
          kind: "verify",
          ...(singleCheck?.command ? { command: singleCheck.command, ...(singleCheck.cwd && singleCheck.cwd !== "." ? { cwd: singleCheck.cwd } : {}) } : {}),
        });
      }

      if (contractTasks.length >= 2) {
        return annotateTurnTaskReasons({
          aggregate,
          tasks: finalizeTaskStatusesOnTerminal(contractTasks, aggregate),
          language,
        });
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
    const planTasks: RuntimeV2TurnTaskItem[] = aggregate.sealedWorkPlan.draft.steps.flatMap((step, idx) => {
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
        kind: "change" as const,
        ...(step.targets.length ? { targets: step.targets } : {}),
      }];
    });
    return annotateTurnTaskReasons({ aggregate, tasks: planTasks, language });
  }

  // Model-assigned work is already structured. Show it when no parent
  // checklist exists, without creating instructions or acceptance evidence.
  return runtimeV2SubagentsForCurrentRun(aggregate)
    .filter(job => job.sourceToolCallId)
    .map(job => ({
      id: job.id,
      title: `${language === "zh" ? "委派" : "Delegated"} · ${summarizeSentence(job.objective)}`,
      status: job.status === "running" ? "in_progress"
        : job.status === "degraded" ? "blocked"
        : job.status === "queued" || job.status === "canceled" ? "pending" : job.status,
    }));
}
