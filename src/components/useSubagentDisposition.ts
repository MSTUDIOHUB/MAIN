import { useMemo } from "react";
import {
  normalizeRuntimeV2Checkpoint,
  type RuntimeV2ProactiveSkipReason,
  type TurnAggregateV1,
} from "../lib/runtime-v2";
import type { SubagentCapacityPolicy } from "../lib/subagents";

export type SubagentDisposition = RuntimeV2ProactiveSkipReason
  | NonNullable<SubagentCapacityPolicy["subagentCapacityReason"]>
  | "model_no_request" | "proposal_rejected";

function dispositionForRun(state: TurnAggregateV1): SubagentDisposition | undefined {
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

export function useSubagentDisposition(
  checkpoints: Readonly<Record<string, unknown>>,
  turnId: string | null | undefined,
  sessionKey: string | null | undefined,
  sessionEpoch: string | null | undefined,
) {
  const checkpoint = turnId && checkpoints[turnId];
  return useMemo(() => {
    if (!turnId || !sessionKey || !sessionEpoch || !checkpoint) return;
    const state = normalizeRuntimeV2Checkpoint(checkpoint, { turnId, sessionKey, sessionEpoch })?.aggregate;
    return state && dispositionForRun(state);
  }, [checkpoint, turnId, sessionKey, sessionEpoch]);
}
