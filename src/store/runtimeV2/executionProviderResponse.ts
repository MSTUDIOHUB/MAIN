import { RuntimeV2ProviderProtocolError } from "../../lib/runtime-v2";
import type { streamChatCompletion, StreamRequestOptions } from "../../lib/streaming";
import { isPrivateReasoningTruncation } from "./executionProviderReasoningRetry";
import type { RuntimeV2ProviderRequestInput } from "./executionProviderRequestLifecycle";
import { normalizeRuntimeV2ExecutionResponse, runtimeV2ProviderWireShape } from "./executionProviderRequestPolicy";
import { claimReasoningRecovery } from "./executionReasoningRepetition";

type StreamResult = Awaited<ReturnType<typeof streamChatCompletion>>;

export function recordObservedDecodeThroughput(
  input: RuntimeV2ProviderRequestInput,
  sampleResult: StreamResult,
  local: boolean,
  decodeStart: number,
): void {
  if (!local || input.signal.aborted) return;
  if (!decodeStart) return;
  const decodeMs = Math.max(0, Date.now() - decodeStart);
  const approxChars =
    (sampleResult.streamDiagnostics?.reasoningChars ?? sampleResult.reasoningContent?.length ?? 0) +
    (sampleResult.actionableContent?.length || sampleResult.content?.length || 0);
  const measuredTokens =
    typeof sampleResult.usage?.outputTokens === "number" &&
    Number.isFinite(sampleResult.usage.outputTokens) &&
    sampleResult.usage.outputTokens > 0
      ? sampleResult.usage.outputTokens
      : Math.round(approxChars / 4);
  if (decodeMs >= 500 && (measuredTokens >= 64 || approxChars >= 256)) {
    const sampleTokPerSec = Math.max(1, Math.min(1_000, measuredTokens / (decodeMs / 1_000)));
    const prev = input.live.observedLocalDecodeTokensPerSec;
    input.live.observedLocalDecodeTokensPerSec = prev ? prev * 0.6 + sampleTokPerSec * 0.4 : sampleTokPerSec;
  }
}

export function processExecutionProviderResponse({
  input, result, streamedText, reasoningFallbackApplied, repetitionScope, privateRecoveryExhausted,
  preserveAssistantReasoning, toolCount,
}: {
  input: RuntimeV2ProviderRequestInput;
  result: StreamResult;
  streamedText: string;
  reasoningFallbackApplied: boolean;
  repetitionScope: StreamRequestOptions["reasoningRepetitionScope"];
  privateRecoveryExhausted: boolean;
  preserveAssistantReasoning: boolean;
  toolCount: number;
}) {
  const protocolContent = result.actionableContent || result.content || streamedText;
  const visibleText = result.semanticContent || streamedText;
  input.ports.logStoreEvent("runtime_v2_provider_wire_shape", {
    turnId: input.command.run.turnId, runId: input.command.run.runId,
    commandKey: input.command.idempotencyKey, phase: input.command.phase,
    mode: String(input.command.payload.mode || ""), textEnvelope: input.textEnvelope,
    ...runtimeV2ProviderWireShape(result, protocolContent, reasoningFallbackApplied),
  });
  if (repetitionScope && result.clientStopReason === "reasoning_repetition") {
    // A repetition on the retry itself also exhausts this boundary. Surface
    // the reason through the command ledger without accepting a partial draft.
    claimReasoningRecovery(repetitionScope);
    input.signal.throwIfAborted();
    throw new RuntimeV2ProviderProtocolError("provider_response_rejected",
      "Repeated reasoning without an action after bounded recovery.", "reasoning_repetition");
  }
  if (repetitionScope && privateRecoveryExhausted && result.clientStopReason === "reasoning_only_timeout" &&
      isPrivateReasoningTruncation(result)) {
    claimReasoningRecovery(repetitionScope);
    input.signal.throwIfAborted();
    throw new RuntimeV2ProviderProtocolError("provider_response_rejected",
      "Private reasoning exhausted the shared decision allowance without an action.", "reasoning_only_timeout");
  }
  const providerReasoning = String(result.reasoningContent || "").trim();
  if (
    !reasoningFallbackApplied &&
    preserveAssistantReasoning &&
    providerReasoning
  ) {
    input.live.latestProviderAssistantReasoning = {
      content: providerReasoning,
      field: result.reasoningField === "reasoning"
        ? "reasoning"
        : "reasoning_content",
    };
  }
  const providerResult = normalizeRuntimeV2ExecutionResponse(
    result, protocolContent, visibleText, toolCount,
  );
  return { protocolContent, providerResult };
}
