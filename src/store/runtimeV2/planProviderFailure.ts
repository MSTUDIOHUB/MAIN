import { classifyProviderRequestFailure, providerRetryDelayMs, PROVIDER_REQUEST_REJECTED, PROVIDER_REQUEST_TRANSIENT, waitForProviderRetry } from "../../lib/providerRequestFailure";
import { runtimeV2CheckpointWriteFailureReason, type RuntimeV2RunIdentity, type TurnAggregateV1 } from "../../lib/runtime-v2";
import { runtimeV2ProviderRetryState } from "../../lib/runtime-v2/controllerRecovery";
import { RUNTIME_V2_LIFECYCLE_DEADLINE_CODE, RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS, RuntimeV2LifecycleDeadlineError } from "../../lib/runtime-v2/lifecycle";
import { PLAN_REQUIRED_COLLABORATION_PROVIDER_TIMEOUT_CODE } from "./planCollaborationAcquisition";
import type { PlanLedger } from "./planLedger";
import { isPlanProviderRequestTimeout, type PlanModelStage, type PlanProviderTransport } from "./planModelProtocol";
import type { PlanProviderStreamMetrics } from "./planProviderStream";
import { isPlanStreamRepetition, PLAN_REPETITION_FALLBACK_FAILED, PLAN_STREAM_REPETITION_CODE } from "./planRepetitionRecovery";
import type { RuntimeV2PlanTerminalFailure } from "./planRequirement";
import { PLAN_VALIDATION_REPAIR_FAILED } from "./planValidationRecovery";

export const PLAN_PROVIDER_RECOVERY_STALLED = "runtime_v2_plan_provider_recovery_stalled";

export async function settleFailedPlanProviderRequest(input: {
  readonly error: unknown;
  readonly ledger: PlanLedger;
  readonly run: RuntimeV2RunIdentity;
  readonly commandKey: string;
  readonly stage: PlanModelStage;
  readonly transport: PlanProviderTransport;
  readonly requestTrace: Readonly<Record<string, unknown>>;
  readonly requestTimeoutMs: number;
  readonly metrics: PlanProviderStreamMetrics;
  readonly requestSignal: AbortSignal;
  readonly parentSignal: AbortSignal;
  readonly requiredSpawn: boolean;
  readonly validationRecovery: boolean;
  readonly repetitionFallback: boolean;
  readonly logStoreEvent: (event: string, data: Record<string, unknown>) => void;
}): Promise<never> {
  const { error, metrics } = input;
  if (runtimeV2CheckpointWriteFailureReason(error)) throw error;
  const requestFailure = classifyProviderRequestFailure(error);
  const requestRejected = requestFailure?.kind === "rejected";
  const requestTimedOut = !metrics.lifecycleTimedOut && (metrics.requestTimedOut ||
    (requestFailure === null && isPlanProviderRequestTimeout(error, input.requestSignal, input.parentSignal)));
  const canceled = input.parentSignal.aborted;
  const state = input.ledger.snapshot();
  const failureCount = state ? runtimeV2ProviderRetryState(state)?.failures ?? 0 : 0;
  const providerRetryAt = !canceled && !metrics.lifecycleTimedOut && !requestTimedOut && requestFailure?.kind === "transient"
    ? Math.max(Date.now(), state?.updatedAt ?? 0) + providerRetryDelayMs(failureCount + 1, requestFailure.retryAfterMs)
    : undefined;
  const failureReasonCode = canceled ? undefined
    : metrics.lifecycleTimedOut ? RUNTIME_V2_LIFECYCLE_DEADLINE_CODE
    : requestRejected ? PROVIDER_REQUEST_REJECTED
    : providerRetryAt !== undefined ? PROVIDER_REQUEST_TRANSIENT
    : requestTimedOut && input.requiredSpawn ? PLAN_REQUIRED_COLLABORATION_PROVIDER_TIMEOUT_CODE
    : input.validationRecovery ? PLAN_VALIDATION_REPAIR_FAILED
    : isPlanStreamRepetition(error) ? PLAN_STREAM_REPETITION_CODE
    : input.repetitionFallback ? PLAN_REPETITION_FALLBACK_FAILED : undefined;
  await input.ledger.settleCommand({
    type: "command.completed",
    run: input.run,
    idempotencyKey: input.commandKey,
    status: canceled ? "canceled" : "failed",
    ...(failureReasonCode ? { failureReasonCode } : {}),
    ...(providerRetryAt !== undefined ? { providerRetryAt } : {}),
  });
  input.logStoreEvent("runtime_v2_plan_provider_request_closed", {
    ...input.requestTrace,
    streamId: metrics.streamId,
    dispatchCount: metrics.dispatchCount,
    dispatchElapsedMs: metrics.dispatchedAt ? Date.now() - metrics.dispatchedAt : null,
    firstTransportMs: metrics.firstTransportMs,
    firstPromptProgressMs: metrics.firstPromptProgressMs,
    firstDecodedMs: metrics.firstDecodedMs,
    failureReasonCode,
    providerRetryAt,
    stage: input.stage,
    transport: input.transport,
    timeoutMs: input.requestTimeoutMs,
    timedOut: requestTimedOut,
    lifecycleTimedOut: metrics.lifecycleTimedOut,
    errorName: error instanceof Error ? error.name : "",
    error: error instanceof Error ? error.message : String(error || ""),
  });
  if (metrics.lifecycleTimedOut) throw new RuntimeV2LifecycleDeadlineError();
  throw requestTimedOut ? new Error("RUNTIME_V2_PLAN_PROVIDER_REQUEST_TIMEOUT") : error;
}

/** Recover a settled rejection even if the process stopped before publishing the final. */
export function latestPlanProviderRequestRejected(aggregate: TurnAggregateV1 | null, run: RuntimeV2RunIdentity): boolean {
  return aggregate?.run?.identity.runId === run.runId &&
    aggregate.recovery.exhausted?.reason === PROVIDER_REQUEST_REJECTED;
}

export function planProviderRequestRejection(language: "zh" | "en"): RuntimeV2PlanTerminalFailure {
  return {
    resultKind: "error",
    reason: language === "en"
      ? "The model provider rejected the plan request. Collected evidence and confirmed decisions are retained."
      : "模型服务拒绝了计划请求。本轮已结束，已收集的证据与已确认的决定仍保留。",
    detailCode: PROVIDER_REQUEST_REJECTED,
  };
}

export function planProviderRecoveryStalled(language: "zh" | "en"): RuntimeV2PlanTerminalFailure {
  return {
    resultKind: "error",
    reason: language === "en"
      ? "The model service could not recover within the retry window. Collected evidence and confirmed decisions are retained."
      : "模型服务在重试时限内未能恢复。本轮已结束，已收集的证据与已确认的决定仍保留。",
    detailCode: PLAN_PROVIDER_RECOVERY_STALLED,
  };
}

/** Recheck the owning Plan's lifecycle or recovery window before dispatch. */
export async function waitForPlanProviderRetry(input: {
  readonly aggregate: TurnAggregateV1;
  readonly deadlineAt: number;
  readonly recoveryStartedAt?: number;
  readonly signal: AbortSignal;
}): Promise<boolean> {
  const retry = runtimeV2ProviderRetryState(input.aggregate);
  if (!retry || retry.retryAt <= Date.now()) return true;
  const retryDeadline = Math.min(input.deadlineAt,
    input.recoveryStartedAt === undefined ? Infinity : input.recoveryStartedAt + RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS);
  const wakeAt = Math.min(retry.retryAt, retryDeadline);
  await waitForProviderRetry(wakeAt - Date.now(), input.signal);
  return Date.now() < retryDeadline;
}
