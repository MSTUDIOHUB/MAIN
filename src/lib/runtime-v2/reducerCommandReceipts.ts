import { PROVIDER_REQUEST_REJECTED, PROVIDER_REQUEST_TRANSIENT } from "../providerRequestFailure";
import {
  RUNTIME_CONTEXT_BUDGET_EXCEEDED,
  RUNTIME_MEMORY_BUDGET_INSUFFICIENT,
} from "../runtimeContextBudgetError";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2Command, RuntimeV2CommandReceipt } from "./contracts";
import type { RuntimeV2Event } from "./events";
import { exhaustRuntimeV2Recovery, runtimeV2ActionFingerprint } from "./recovery";

export function commandReceipt(
  command: RuntimeV2Command,
  status: RuntimeV2CommandReceipt["status"],
  completedAt: number,
): RuntimeV2CommandReceipt {
  return {
    idempotencyKey: command.idempotencyKey,
    kind: command.kind,
    actionFingerprint: runtimeV2ActionFingerprint(command),
    status,
    completedAt,
  };
}

export function appendCommandReceipt(
  current: readonly RuntimeV2CommandReceipt[],
  receipt: RuntimeV2CommandReceipt,
): readonly RuntimeV2CommandReceipt[] {
  if (current.some((item) => item.idempotencyKey === receipt.idempotencyKey)) return current;
  // Keep the cache bounded. The checkpoint ledger retains the full history.
  return [...current, receipt].slice(-256);
}

export function completedCommandState(
  state: TurnAggregateV1,
  event: Extract<RuntimeV2Event, { type: "command.completed" }>,
  completion: { command: RuntimeV2Command; scheduledCommands: readonly RuntimeV2Command[] },
): Partial<TurnAggregateV1> {
  const { command, scheduledCommands } = completion;
  const failedProvider = command.kind === "request_model" && event.status === "failed";
  const requestRejected = failedProvider && event.failureReasonCode === PROVIDER_REQUEST_REJECTED;
  const contextHardStopReason = failedProvider && (
    event.failureReasonCode === RUNTIME_CONTEXT_BUDGET_EXCEEDED ||
    event.failureReasonCode === RUNTIME_MEMORY_BUDGET_INSUFFICIENT
  ) ? event.failureReasonCode : null;
  const retryAt = event.providerRetryAt;
  const hasRetry = failedProvider && event.failureReasonCode === PROVIDER_REQUEST_TRANSIENT &&
    typeof retryAt === "number" && Number.isSafeInteger(retryAt) && retryAt >= event.at;
  const receipt = commandReceipt(command, event.status, event.at);
  const toolCallId = typeof command.payload.toolCallId === "string" ? command.payload.toolCallId : "";
  return {
    scheduledCommands,
    completedCommands: appendCommandReceipt(state.completedCommands, hasRetry ? { ...receipt, providerRetryAt: retryAt } : receipt),
    // The failed request and its terminal boundary must survive together.
    ...(requestRejected ? {
      recovery: exhaustRuntimeV2Recovery({ budget: state.recovery, scope: "transport",
        fingerprint: `transport:${receipt.actionFingerprint}`, reason: PROVIDER_REQUEST_REJECTED, at: event.at }),
    } : contextHardStopReason ? {
      recovery: exhaustRuntimeV2Recovery({ budget: state.recovery, scope: "context",
        fingerprint: `context:${receipt.actionFingerprint}`, reason: contextHardStopReason, at: event.at }),
    } : {}),
    pendingToolCalls: toolCallId
      ? state.pendingToolCalls.filter((call) => call.id !== toolCallId)
      : state.pendingToolCalls,
  };
}
