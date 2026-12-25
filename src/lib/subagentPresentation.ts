import type { RuntimeV2ProactiveSkipReason, TurnAggregateV1 } from "./runtime-v2";
import type { SubagentCapacityPolicy, SubagentStatus } from "./subagents";

export type SubagentDisposition = RuntimeV2ProactiveSkipReason
  | NonNullable<SubagentCapacityPolicy["subagentCapacityReason"]>
  | "model_no_request" | "proposal_rejected";

export function dispositionForRun(state: TurnAggregateV1): SubagentDisposition | undefined {
  const owner = state.run?.identity;
  if (!owner) return;
  // A later sample or a changed Composer preference cannot explain an earlier
  // request. Use only the current Run's recorded checks and paired responses.
  const allowed = new Set<string>();
  const proposals = new Set<string>();
  let requested = false;
  let disposition: SubagentDisposition | undefined;
  for (const event of state.events) {
    if (!("run" in event) || event.run.runId !== owner.runId || event.run.attemptId !== owner.attemptId) continue;
    if (event.type === "provider.responded") {
      const receipt = event.result.actionReceipts?.find(item => item.call.name === "spawn_subagent");
      if (receipt || event.result.toolCalls.some(call => call.name === "spawn_subagent")) {
        requested = true;
        disposition = receipt?.status === "rejected" ? "proposal_rejected" : undefined;
      } else if (!requested && allowed.has(event.idempotencyKey) && !event.result.diagnostics.length) {
        disposition = "model_no_request";
      }
      continue;
    }
    if (event.type === "command.completed" && event.status === "failed" && proposals.has(event.idempotencyKey)) {
      if (event.failureReasonCode === "subagent_capacity_unavailable") disposition = "no_parallel_capacity";
      else if (["subagent_write_unauthorized", "subagent_optional_proposal_rejected", "subagent_duplicate_or_overlap",
        "subagent_path_invalid", "subagent_path_limit_exceeded"].includes(event.failureReasonCode || "")) {
        disposition = "proposal_rejected";
      }
      continue;
    }
    if (event.type !== "command.scheduled") continue;
    const { kind, payload, idempotencyKey } = event.command;
    if (kind === "schedule_subagents") {
      proposals.add(idempotencyKey);
      requested = true;
      disposition = payload.optionalDelegationRejected ? "proposal_rejected" : undefined;
      continue;
    }
    if (kind !== "request_model" || payload.collaborationAllowed === false ||
        (payload.mode !== "analyze" && payload.mode !== "execute" && payload.mode !== "plan" && payload.mode !== "validate") ||
        payload.recoveryPressure || payload.effectPressure || payload.compactRecovery || payload.submissionRepairPending) continue;
    const reason = payload.proactiveSkipReason;
    if (reason === "no_independent_scope" || reason === "slots_in_use" ||
        reason === "workspace_read_restricted" || reason === "insufficient_runway") {
      disposition = reason;
    } else if (reason === "no_parallel_capacity" ||
        (payload.collaborationAllowed === true && payload.collaborationRequestMode === "serialized" &&
          payload.remainingSubagentCapacity === 0)) {
      const hold = payload.subagentCapacityReason;
      disposition = hold === "memory_pressure_warning" || hold === "memory_pressure_critical" ||
        hold === "memory_reserve" || hold === "memory_probe_unavailable" ? hold : "no_parallel_capacity";
    } else if (payload.collaborationAllowed === true && payload.modelDelegationAllowed === true) {
      allowed.add(idempotencyKey);
      if (disposition !== "proposal_rejected") disposition = undefined;
    }
  }
  return disposition;
}

const ACTIVE_SUBAGENT_STATUSES = new Set<SubagentStatus>([
  "queued",
  "starting",
  "running",
  "summarizing",
]);

export function isSubagentActiveStatus(status: SubagentStatus): boolean {
  return ACTIVE_SUBAGENT_STATUSES.has(status);
}

export function subagentStatusLabel(status: SubagentStatus, language: "zh" | "en"): string {
  const labels: Record<SubagentStatus, { zh: string; en: string }> = {
    queued: { zh: "排队中", en: "Queued" },
    starting: { zh: "启动中", en: "Starting" },
    running: { zh: "执行中", en: "Running" },
    summarizing: { zh: "整理中", en: "Summarizing" },
    completed: { zh: "已完成", en: "Completed" },
    blocked: { zh: "已受阻", en: "Blocked" },
    degraded: { zh: "已降级由主体接管", en: "Handed back to main" },
    failed: { zh: "失败", en: "Failed" },
    canceled: { zh: "已取消", en: "Canceled" },
  };
  return labels[status]?.[language] ?? status;
}

export const dispositionText: Record<SubagentDisposition, readonly [string, string]> = {
  model_no_request: ["本轮允许模型自主委派，尚未收到委派请求。", "The model could delegate this turn. No delegation request was recorded."],
  proposal_rejected: ["模型已提出委派请求，但请求未通过检查。", "The model requested delegation, but the request did not pass the checks."],
  memory_pressure_warning: ["上次检查时系统内存压力达到警告级别，MAIN 暂停了新增子智能体。", "A system memory warning paused new subagents."],
  memory_pressure_critical: ["上次检查时系统内存压力达到严重级别，MAIN 暂停了新增子智能体。", "Critical system memory pressure paused new subagents."],
  memory_reserve: ["当时可用内存低于并发所需的预估余量。", "Available memory was below the estimated reserve for parallel requests."],
  memory_probe_unavailable: ["当时无法读取系统内存，未启动新的子智能体。", "System memory could not be checked, so no new subagent was started."],
  no_independent_scope: ["当前证据尚未支持独立委派", "Current evidence has not established an independent scope"],
  no_parallel_capacity: ["模型通道当前无法同时运行子请求", "The model lane currently cannot run a child in parallel"],
  slots_in_use: ["当前可用的子请求槽位均已占用", "All available child request slots are occupied"],
  workspace_read_restricted: ["当前工作区读取受限", "Workspace reads are restricted"],
  insufficient_runway: ["剩余运行时间不足", "The remaining run time is too short"],
};
