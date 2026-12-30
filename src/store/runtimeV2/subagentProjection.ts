import {
  resolveSubagentCapacityPolicy,
  type SubagentActivity,
  type SubagentClosureEnvelope,
  type SubagentRunSnapshot,
  type SubagentStatus,
} from "../../lib/subagents";
import {
  appendRuntimeEvent,
  withEventSchema,
  type MainThreadEvent,
} from "../../lib/turnEvents";
import type { RuntimeV2Command, TurnAggregateV1 } from "../../lib/runtime-v2";
import { runtimeV2JobMatchesSchedule } from "../../lib/runtime-v2/subagents";
import { subagentDisplayName } from "../../lib/subagentDisplayName";

export function subagentCommandTarget(command: RuntimeV2Command, aggregate: TurnAggregateV1): string | undefined {
  if (command.kind === "join_subagents") {
    const { jobIds } = command.payload;
    if (!Array.isArray(jobIds)) return "";
    return aggregate.subagents
      .filter(job => job.parentRunId === command.run.runId && jobIds.includes(job.id))
      .map(subagentDisplayName).join(", ");
  }
  if (command.kind !== "schedule_subagents") return;
  const job = aggregate.subagents.find(candidate => runtimeV2JobMatchesSchedule(candidate, command));
  if (job) return subagentDisplayName(job);
  // The initial timeline row precedes scheduler admission.
  const proposed = (command.payload.arguments || {}) as Record<string, unknown>;
  return subagentDisplayName({
    name: String(proposed.name || ""),
    scopeKey: String(proposed.task_key || ""),
    allowedPaths: String(proposed.allowed_paths || proposed.required_paths || "").split(/[,\n]/).map(path => path.trim()).filter(Boolean),
    objective: String(proposed.objective || ""),
  });
}

function runtimeV2SubagentLane(state: any): {
  profile: "local" | "cloud";
  provider: string;
  model: string;
} {
  if (state?.config) {
    const policy = resolveSubagentCapacityPolicy(state.config);
    return {
      profile: policy.profile,
      provider: policy.provider,
      model: policy.model,
    };
  }
  return {
    profile: "local",
    provider: "Runtime v2",
    model: "Parent model lane",
  };
}

function hasSubagentEvent(
  events: readonly MainThreadEvent[],
  type: MainThreadEvent["type"],
  subagentId: string,
): boolean {
  return events.some((event) =>
    event.type === type &&
    "subagentId" in event &&
    event.subagentId === subagentId
  );
}

function hasSubagentActivity(
  events: readonly MainThreadEvent[],
  activityId: string,
): boolean {
  return events.some((event) =>
    event.type === "subagent.updated" &&
    event.activity?.id === activityId
  );
}

function hasSubagentReceiptEvent(
  events: readonly MainThreadEvent[],
  type:
    | "subagent.handoff_delivered"
    | "subagent.handoff_applied",
  receiptId: string,
): boolean {
  return events.some((event) =>
    event.type === type &&
    event.receiptId === receiptId
  );
}

function runtimeV2SubagentClosure(input: {
  aggregate: TurnAggregateV1;
  job: TurnAggregateV1["subagents"][number];
  status: Extract<
    SubagentStatus,
    "completed" | "degraded" | "failed" | "canceled"
  >;
  evidenceCount: number;
  reason: string;
}): SubagentClosureEnvelope {
  const run = input.aggregate.run!.identity;
  const completed = input.status === "completed";
  const degraded = input.status === "degraded";
  return {
    schemaVersion: 1,
    owner: {
      agentKind: "subagent",
      threadId: run.sessionKey,
      parentTurnId: run.turnId,
      subagentId: input.job.id,
      runId: input.job.run.runId,
      parentRunId: input.job.parentRunId,
    },
    scopeKey: input.job.scopeKey,
    status: input.status,
    state: completed ? "satisfied" : degraded ? "partial" : "blocked",
    remainingWork: completed ? null : input.job.objective,
    observationCount: input.evidenceCount,
    substantiveEvidenceCount: input.evidenceCount,
    acceptedEvidenceToolCallIds: [],
    requiredPaths: [],
    coveredPaths: [],
    failedPaths: [],
    uncoveredPaths: completed ? [] : [...input.job.allowedPaths],
    reasonCode: completed
      ? "runtime_v2_child_completed"
      : degraded
        ? "runtime_v2_child_degraded"
      : input.status === "canceled"
        ? "runtime_v2_child_canceled"
        : "runtime_v2_child_failed",
    reason: input.reason || input.status,
  };
}

/**
 * Runtime v2 owns child scheduling in its aggregate, while ChatArea and the
 * right panel consume the shared MainThreadEvent child protocol.
 */
export function reconcileRuntimeV2SubagentEvents(
  events: readonly MainThreadEvent[],
  aggregate: TurnAggregateV1,
  state: any,
  language: "zh" | "en",
): MainThreadEvent[] {
  if (!aggregate.run) return [...events];
  const run = aggregate.run.identity;
  let next = [...events];
  const lane = runtimeV2SubagentLane(state);
  const jobs = new Map(aggregate.subagents.map((job) => [job.id, job] as const));

  for (const runtimeEvent of aggregate.events) {
    if (runtimeEvent.type === "subagents.scheduled") {
      for (const job of runtimeEvent.jobs) {
        if (hasSubagentEvent(next, "subagent.created", job.id)) continue;
        const implementation = job.taskKind === "implement" &&
          job.accessMode === "write";
        const snapshot: SubagentRunSnapshot = {
          id: job.id,
          parentTurnId: run.turnId,
          threadId: run.sessionKey,
          name: subagentDisplayName(job),
          taskKind: job.taskKind,
          accessMode: job.accessMode,
          role: job.role || (
            implementation
              ? language === "zh" ? "实现负责人" : "Implementation owner"
              : language === "zh" ? "只读调查" : "Read-only investigation"
          ),
          objective: job.objective,
          scopeKey: job.scopeKey,
          scope: job.allowedPaths.join(", "),
          allowedPaths: [...job.allowedPaths],
          expectedOutput: job.expectedOutput || (
            implementation
              ? language === "zh"
                ? "返回一个可在汇合时校验提交的暂存修改事务"
                : "Return one staged mutation transaction for validated join-time commit"
              : language === "zh"
                ? "返回带来源的只读调查证据"
                : "Return sourced read-only investigation evidence"
          ),
          sessionEpoch: job.run.sessionEpoch,
          attemptId: job.run.attemptId,
          runId: job.run.runId,
          parentRunId: job.parentRunId,
          status: "queued",
          ...lane,
          createdAt: job.requestedAt,
          updatedAt: job.requestedAt,
          progress: {
            phase: "queued",
            title: language === "zh" ? "等待模型通道" : "Waiting for model lane",
          },
        };
        next = appendRuntimeEvent(next, withEventSchema({
          type: "subagent.created",
          threadId: run.sessionKey,
          turnId: run.turnId,
          subagentId: job.id,
          runId: job.run.runId,
          parentRunId: job.parentRunId,
          timestampMs: job.requestedAt,
          subagent: snapshot,
        }));
      }
      continue;
    }

    if (runtimeEvent.type === "subagent.telemetry") {
      const job = jobs.get(runtimeEvent.telemetry.jobId);
      if (!job) continue;
      const activityId = `runtime-v2:${runtimeEvent.eventId}`;
      if (hasSubagentActivity(next, activityId)) continue;
      const phase = runtimeEvent.telemetry.phase;
      const implementation = job.taskKind === "implement" &&
        job.accessMode === "write";
      const title = phase === "request_opened"
        ? language === "zh" ? "子任务已交给模型调度" : "Child submitted to model scheduler"
        : phase === "first_token"
          ? implementation
            ? language === "zh" ? "正在形成暂存修改" : "Preparing staged mutation"
            : language === "zh" ? "正在分析范围内证据" : "Analyzing scoped evidence"
          : implementation
            ? language === "zh" ? "正在整理实现回报" : "Summarizing implementation"
            : language === "zh" ? "正在整理调查结果" : "Summarizing investigation";
      const activity: SubagentActivity = {
        id: activityId,
        timestampMs: runtimeEvent.telemetry.at,
        status: "running",
        title,
        target: job.allowedPaths.join(", "),
      };
      next = appendRuntimeEvent(next, withEventSchema({
        type: "subagent.updated",
        threadId: run.sessionKey,
        turnId: run.turnId,
        subagentId: job.id,
        runId: job.run.runId,
        parentRunId: job.parentRunId,
        timestampMs: runtimeEvent.telemetry.at,
        patch: {
          status: phase === "closed" ? "summarizing" : phase === "request_opened" ? "starting" : "running",
          updatedAt: runtimeEvent.telemetry.at,
          ...(phase === "first_token"
            ? { startedAt: runtimeEvent.telemetry.at }
            : {}),
          progress: {
            phase: phase === "request_opened"
              ? "starting"
              : phase === "first_token"
                ? "thinking"
                : "summarizing",
            title,
          },
        },
        activity,
      }));
      continue;
    }

    if (
      runtimeEvent.type === "subagent.handoff_delivered" ||
      runtimeEvent.type === "subagent.handoff_applied"
    ) {
      const job = jobs.get(runtimeEvent.jobId);
      if (
        !job ||
        hasSubagentReceiptEvent(
          next,
          runtimeEvent.type,
          runtimeEvent.eventId,
        )
      ) {
        continue;
      }
      next = appendRuntimeEvent(next, withEventSchema(
        runtimeEvent.type === "subagent.handoff_delivered"
          ? {
              type: "subagent.handoff_delivered",
              threadId: run.sessionKey,
              turnId: run.turnId,
              subagentId: job.id,
              runId: job.run.runId,
              parentRunId: job.parentRunId,
              timestampMs: runtimeEvent.at,
              receiptId: runtimeEvent.eventId,
              evidenceIds: [...runtimeEvent.evidenceIds],
            }
          : {
              type: "subagent.handoff_applied",
              threadId: run.sessionKey,
              turnId: run.turnId,
              subagentId: job.id,
              runId: job.run.runId,
              parentRunId: job.parentRunId,
              timestampMs: runtimeEvent.at,
              receiptId: runtimeEvent.eventId,
              sourceEventId: runtimeEvent.sourceEventId,
              evidenceIds: [...runtimeEvent.evidenceIds],
              ...(runtimeEvent.findingRefs?.length ? { findingRefs: [...runtimeEvent.findingRefs] } : {}),
            },
      ));
      continue;
    }

    if (runtimeEvent.type === "subagent.completed") {
      const job = jobs.get(runtimeEvent.jobId);
      if (job) closeJob(job, runtimeEvent.status, runtimeEvent, runtimeEvent.evidence.length);
    } else if (runtimeEvent.type === "run.completed" && runtimeEvent.outcome.resultKind === "canceled") {
      for (const job of jobs.values()) {
        if (job.parentRunId !== run.runId || (job.status !== "canceled" && job.status !== "failed") ||
            hasSubagentEvent(next, "subagent.completed", job.id)) continue;
        const summary = job.status === "failed"
          ? language === "zh" ? "写入结果未确认，继续前请检查文件。" : "Write outcome unconfirmed. Check files before continuing."
          : language === "zh" ? "主任务已停止，子任务已取消。" : "Subagent canceled when the parent stopped.";
        closeJob(job, job.status, { eventId: runtimeEvent.eventId + ":" + job.id, at: runtimeEvent.at, summary }, 0);
      }
    }
  }
  return next;

  function closeJob(job: TurnAggregateV1["subagents"][number], status: "completed" | "degraded" | "failed" | "canceled",
    runtimeEvent: { eventId: string; at: number; summary: string }, evidenceCount: number) {
    const closureAudit = runtimeV2SubagentClosure({
      aggregate,
      job,
      status,
      evidenceCount,
      reason: runtimeEvent.summary,
    });
    const activityId = `runtime-v2:${runtimeEvent.eventId}`;
    if (!hasSubagentActivity(next, activityId)) {
      next = appendRuntimeEvent(next, withEventSchema({
        type: "subagent.updated",
        threadId: run.sessionKey,
        turnId: run.turnId,
        subagentId: job.id,
        runId: job.run.runId,
        parentRunId: job.parentRunId,
        timestampMs: runtimeEvent.at,
        patch: {
          status,
          updatedAt: runtimeEvent.at,
          completedAt: runtimeEvent.at,
          summary: runtimeEvent.summary,
          evidenceCount,
          observationCount: evidenceCount,
          substantiveEvidenceCount: evidenceCount,
          closureState: closureAudit.state,
          closureAudit,
          remainingWork: closureAudit.remainingWork || undefined,
          parentHandoff: runtimeEvent.summary,
          progress: {
            phase: "done",
            title: status === "completed"
              ? language === "zh" ? "调查已完成" : "Investigation completed"
              : status === "degraded"
                ? language === "zh"
                  ? "已交由主体接管"
                  : "Handed back to main"
                : language === "zh"
                  ? "调查未完成"
                  : "Investigation did not complete",
          },
        },
        activity: {
          id: activityId,
          timestampMs: runtimeEvent.at,
          status: status === "completed" ? "completed" : status,
          title: runtimeEvent.summary,
          target: job.allowedPaths.join(", "),
        },
      }));
    }
    if (!hasSubagentEvent(next, "subagent.completed", job.id)) {
      next = appendRuntimeEvent(next, withEventSchema({
        type: "subagent.completed",
        threadId: run.sessionKey,
        turnId: run.turnId,
        subagentId: job.id,
        runId: job.run.runId,
        parentRunId: job.parentRunId,
        timestampMs: runtimeEvent.at,
        completedAt: runtimeEvent.at,
        status,
      }));
    }
    if (!hasSubagentEvent(next, "subagent.closed", job.id)) {
      next = appendRuntimeEvent(next, withEventSchema({
        type: "subagent.closed",
        threadId: run.sessionKey,
        turnId: run.turnId,
        subagentId: job.id,
        runId: job.run.runId,
        parentRunId: job.parentRunId,
        timestampMs: runtimeEvent.at,
        closedAt: runtimeEvent.at,
        reason: status,
      }));
    }
  }
}
