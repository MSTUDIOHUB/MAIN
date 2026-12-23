import { isNativeToolCompatibilityErrorMessage } from "../../lib/providerCompatibility";
import { classifyProviderRequestFailure } from "../../lib/providerRequestFailure";
import {
  reclassifyMemoryConstrainedBudgetError,
  type RuntimeContextBudget,
} from "../../lib/runtimeContextBudget";
import {
  isRuntimeContextBudgetExceededError,
  isRuntimeMemoryBudgetInsufficientError,
  isRuntimeV2ProviderProtocolError,
  RUNTIME_V2_PROVIDER_VISIBLE_STREAM_REPETITION,
  RuntimeV2ProviderProtocolError,
  runtimeV2ProviderProtocolErrorAllowsTransportFallback,
  type RuntimeV2Command,
  type RuntimeV2TransportVariant,
} from "../../lib/runtime-v2";
import { isRuntimeV2ExecutionProviderTimeout } from "./executionProviderDeadline";
import { appendRuntimeV2ProviderFeedbackHistory } from "./executionProviderHistory";
import type { RuntimeV2LiveExecutionState } from "./executionTypes";

const VISIBLE_REPETITION_FEEDBACK_PREFIX =
  "[runtime-v2 provider feedback: visible_stream_repetition]";

/**
 * Normalize one failed provider attempt into a durable protocol or transport
 * error and record causal feedback before retry decisions run.
 */
export function classifyAndRecordRuntimeV2ProviderAttemptError(input: {
  readonly error: unknown;
  readonly signal?: AbortSignal;
  readonly textEnvelope: boolean;
  readonly attemptVariant: RuntimeV2TransportVariant;
  readonly command: RuntimeV2Command;
  readonly live: RuntimeV2LiveExecutionState;
  readonly budget?: RuntimeContextBudget | null;
  readonly logStoreEvent: (event: string, data?: Record<string, unknown>) => void;
}): {
  readonly lastError: unknown;
  readonly protocolFallbackAllowed: boolean;
} {
  if (input.signal?.aborted) {
    input.logStoreEvent("runtime_v2_provider_attempt_canceled", {
      turnId: input.command.run.turnId,
      runId: input.command.run.runId,
      commandKey: input.command.idempotencyKey,
      transport: input.attemptVariant,
    });
    input.signal.throwIfAborted();
  }
  const requestTimedOut = isRuntimeV2ExecutionProviderTimeout(input.error);
  const errorMessage = input.error instanceof Error
    ? input.error.message
    : String(input.error);
  const visibleRepetition = input.error instanceof Error &&
    (input.error as Error & { code?: string }).code === "STREAM_VISIBLE_TEXT_REPETITION";

  const requestFailure = classifyProviderRequestFailure(input.error);
  const reclassifiedError = reclassifyMemoryConstrainedBudgetError(input.error, input.budget);
  const memoryBudgetInsufficient = isRuntimeMemoryBudgetInsufficientError(reclassifiedError);
  const contextBudgetExceeded = !memoryBudgetInsufficient && isRuntimeContextBudgetExceededError(reclassifiedError);

  let normalizedError: unknown;
  if (memoryBudgetInsufficient || contextBudgetExceeded) {
    normalizedError = reclassifiedError;
  } else if (requestTimedOut) {
    normalizedError = new Error("RUNTIME_V2_EXECUTION_PROVIDER_REQUEST_TIMEOUT");
  } else if (visibleRepetition) {
    for (let index = input.live.messages.length - 1; index >= 0; index -= 1) {
      const content = input.live.messages[index]?.content;
      if (
        typeof content === "string" &&
        content.includes(VISIBLE_REPETITION_FEEDBACK_PREFIX)
      ) {
        input.live.messages.splice(index, 1);
      }
    }
    appendRuntimeV2ProviderFeedbackHistory(input.live, {
      code: "visible_stream_repetition",
      feedback:
        "Previous response entered a repetitive text loop and was aborted. Do not repeat prose or restate prior plans; emit one concrete tool call now, or output a concise non-repetitive conclusion only if all required mutations and validations are already complete.",
    });
    normalizedError = new RuntimeV2ProviderProtocolError(
      "provider_response_rejected",
      errorMessage,
      RUNTIME_V2_PROVIDER_VISIBLE_STREAM_REPETITION,
    );
  } else if (requestFailure?.kind !== "transient" && !input.textEnvelope && isNativeToolCompatibilityErrorMessage(errorMessage)) {
    normalizedError = new RuntimeV2ProviderProtocolError(
      "native_tools_unsupported",
      errorMessage,
    );
  } else {
    normalizedError = input.error;
  }

  const protocolFallbackAllowed = runtimeV2ProviderProtocolErrorAllowsTransportFallback(
    normalizedError,
    {
      activeTransportProven:
        input.live.provenStructuredToolTransports?.has(input.attemptVariant) ===
          true,
    },
  );
  const requestRejected = !contextBudgetExceeded && !memoryBudgetInsufficient && requestFailure?.kind === "rejected" && !protocolFallbackAllowed && !visibleRepetition;
  if (requestRejected) normalizedError = input.error;
  const budgetTelemetry = (memoryBudgetInsufficient || contextBudgetExceeded) && input.budget
    ? {
        contextLimit: input.budget.contextLimit,
        capabilityContextLimit: input.budget.capabilityContextLimit ?? null,
        inputBudget: input.budget.inputBudget,
        availableMemoryBytes: input.budget.availableMemoryBytes,
        totalMemoryBytes: input.budget.totalMemoryBytes ?? null,
        memoryPressureLevel: input.budget.memoryPressureLevel ?? null,
      }
    : {};
  input.logStoreEvent(
    memoryBudgetInsufficient
      ? "runtime_v2_provider_memory_budget_insufficient"
      : contextBudgetExceeded
      ? "runtime_v2_provider_context_budget_exceeded"
      : requestRejected
      ? "runtime_v2_provider_request_rejected"
      : isRuntimeV2ProviderProtocolError(normalizedError)
      ? "runtime_v2_provider_protocol_failed"
      : "runtime_v2_provider_transport_failed",
    {
      turnId: input.command.run.turnId,
      runId: input.command.run.runId,
      commandKey: input.command.idempotencyKey,
      transport: input.attemptVariant,
      error: normalizedError instanceof Error
        ? normalizedError.message
        : String(normalizedError),
      ...budgetTelemetry,
      ...(visibleRepetition ? { repetitionAborted: true } : {}),
      ...(requestFailure ? { httpStatus: requestFailure.status, providerCode: requestFailure.code } : {}),
      ...(isRuntimeV2ProviderProtocolError(normalizedError)
        ? {
            protocolCode: normalizedError.code,
            transportFallbackAllowed: protocolFallbackAllowed,
          }
        : {}),
    },
  );
  return {
    lastError: normalizedError,
    protocolFallbackAllowed,
  };
}
