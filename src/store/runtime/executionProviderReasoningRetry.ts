import type { AgentMessage } from "../../lib/agentMessages";
import type { beginCapsuleModelActivity } from "../../lib/capsuleLiveActivity";
import { getModelLaneActiveRequestCount } from "../../lib/modelLaneCoordinator";
import {
  isLocalProfile,
  streamChatCompletion,
  type OpenAiToolChoice,
  type StreamRequestOptions,
  type StreamResult,
  type StreamSettings,
} from "../../lib/streaming";
import type { ToolDefinition } from "../../lib/toolSchemas";
import type { RuntimeV2Command } from "../../lib/runtime";
import {
  appendRuntimeV2ProviderFeedbackHistory,
  type RuntimeV2ExecutionPortsInput,
  type RuntimeV2LiveExecutionState,
} from "./executionContext";
import { buildRuntimeV2TruncationRecoveryFeedback } from "./executionProviderRequestPolicy";
import type { createRuntimeV2WireCallbacks } from "./executionProviderStream";
import {
  isOmlxReasoningProvider,
  resolveLocalBufferedToolTimeouts,
  resolveLocalThinkingBudgetTokens,
  type createReasoningOnlyBudget,
} from "./adaptiveReasoning";

export function isPrivateReasoningTruncation(result: StreamResult): boolean {
  return (!!result.reasoningContent?.trim() || result.clientStopReason === "reasoning_only_timeout" ||
    result.clientStopReason === "reasoning_char_limit" || result.clientStopReason === "reasoning_repetition") &&
    !result.toolCalls.length && !result.protocolActualToolCalls?.length &&
    result.streamDiagnostics?.firstToolElapsedMs == null &&
    !(result.actionableContent || result.semanticContent || result.content).trim();
}

export async function runRuntimeV2ReasoningTruncationRetry(input: {
  readonly result: StreamResult;
  readonly live: RuntimeV2LiveExecutionState;
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly signal: AbortSignal;
  readonly activity: ReturnType<typeof beginCapsuleModelActivity>;
  readonly requestSettings: StreamSettings;
  readonly wireTools: ToolDefinition[];
  readonly maxOutputTokens: number;
  readonly effectiveToolChoice: OpenAiToolChoice | null;
  readonly visualOptions: Record<string, unknown>;
  readonly timeoutMs?: number;
  readonly repetitionScope?: StreamRequestOptions["reasoningRepetitionScope"];
  readonly retryEffort?: StreamSettings["localReasoningEffort"];
  readonly retryReasoningBudget?: (
    effort: StreamSettings["localReasoningEffort"],
  ) => ReturnType<typeof createReasoningOnlyBudget> | undefined;
  readonly truncationRecoveryOccurrence?: number;
  readonly reasoningOnlyCharLimit?: number | null;
  readonly actionOnlyCharLimit?: number;
  readonly omitMaxTokens: boolean;
  readonly reasoningToggle: boolean;
  readonly compilerRecoveryScope?: string;
  readonly reasoningActionScope?: string;
  readonly streamedText: string;
  readonly toolsClosed: boolean;
  readonly structuredActionRequired: boolean;
  readonly canConcludeWithProse: boolean;
  readonly canReportPartial: boolean;
  readonly rebuildRetryMessages: (startIndex: number) => AgentMessage[];
  readonly wireCallbacks: ReturnType<typeof createRuntimeV2WireCallbacks>;
}): Promise<{ readonly result: StreamResult; readonly carryReasoningFallback: boolean }> {
  const { result, live, ports, command, activity, retryReasoningBudget } = input;
  input.signal.throwIfAborted();
  activity.preparing();
  const partialToolCall = result.streamDiagnostics?.firstToolElapsedMs != null;
  const reasoningOnly = isPrivateReasoningTruncation(result);
  const retryEffort = reasoningOnly && result.clientStopReason === "reasoning_only_timeout"
    ? input.retryEffort : undefined;
  const settings: StreamSettings = input.reasoningToggle ? { ...input.requestSettings, reasoningRequest: "off" }
    : retryEffort ? { ...input.requestSettings, localReasoningEffort: retryEffort } : input.requestSettings;
  const retryBudget = retryReasoningBudget?.(settings.localReasoningEffort);
  const retryActiveLaneRequests = typeof getModelLaneActiveRequestCount === "function"
    ? Math.max(1, getModelLaneActiveRequestCount(ports.get().config))
    : 1;
  const thinkingBudgetTokens =
    !input.reasoningToggle &&
    isOmlxReasoningProvider(settings) &&
    settings.reasoningRequest !== "off" &&
    (settings.localReasoningMode === "on" || Boolean(retryBudget))
      ? resolveLocalThinkingBudgetTokens({
          effort: settings.localReasoningEffort,
          maxOutputTokens: input.maxOutputTokens,
          timeoutMs: retryBudget?.options.reasoningOnlyTimeoutMs,
          observedDecodeTokensPerSec: live.observedLocalDecodeTokensPerSec,
          activeLaneRequests: retryActiveLaneRequests,
          isRetry: true,
          truncationRecoveryOccurrence: input.truncationRecoveryOccurrence,
        })
      : undefined;
  const effectiveSettings: StreamSettings = thinkingBudgetTokens
    ? { ...settings, thinkingBudgetTokens }
    : settings;
  const retryBufferedToolTimeouts =
    isLocalProfile(effectiveSettings) && input.wireTools.length > 0 && retryBudget
      ? resolveLocalBufferedToolTimeouts({
          reasoningOnlyTimeoutMs: retryBudget.options.reasoningOnlyTimeoutMs,
          observedDecodeTokensPerSec: live.observedLocalDecodeTokensPerSec,
          activeLaneRequests: retryActiveLaneRequests,
          remainingDeadlineMs: input.timeoutMs,
        })
      : undefined;
  if (reasoningOnly && input.reasoningToggle && live.reasoningObservationScope) {
    live.consecutiveReasoningTruncations += 1;
  } else {
    live.consecutiveReasoningTruncations = 0;
  }
  const carryReasoningFallback = !!input.reasoningActionScope && reasoningOnly;
  if (input.compilerRecoveryScope && input.reasoningActionScope && !partialToolCall && !input.signal.aborted) {
    live.actionReasoningScope = input.reasoningActionScope;
  }
  ports.logStoreEvent(
    "runtime_v2_provider_reasoning_truncated",
    {
      turnId: command.run.turnId,
      runId: command.run.runId,
      commandKey: command.idempotencyKey,
      phase: command.phase,
      mode: String(command.payload.mode || ""),
      finishReason: result.finishReason,
      stopSource: result.clientStopReason ? "client_guard" : "provider",
      clientStopReason: result.clientStopReason || null,
      reasoningChars: result.streamDiagnostics?.reasoningChars ?? result.reasoningContent?.length ?? 0,
      ...(result.streamDiagnostics?.bufferedToolSilenceTimeout ? { bufferedToolSilenceTimeout: true } : {}),
      ...(result.reasoningRepetition && { reasoningRepetition: result.reasoningRepetition }),
      actionChars: result.actionableContent?.length || result.semanticContent?.length || result.content.length,
      truncationKind: partialToolCall ? "incomplete_tool_call"
        : reasoningOnly
          ? "reasoning_without_action"
          : "visible_prose_without_action",
      recovery: input.reasoningToggle ? "provider_reasoning_toggle_off"
        : retryEffort ? "lower_reasoning_effort" : "bounded_structured_action_feedback",
      ...(retryEffort ? { retryEffort } : {}),
      ...(effectiveSettings.thinkingBudgetTokens ? { thinkingBudgetTokens: effectiveSettings.thinkingBudgetTokens } : {}),
      inputTokens: result.usage?.inputTokens ?? null,
      outputTokens: result.usage?.outputTokens ?? null,
    },
  );
  const truncatedVisibleText = reasoningOnly ? "" : result.semanticContent || input.streamedText;
  const recoveryRequiresAction = !input.toolsClosed && (input.structuredActionRequired || !input.canConcludeWithProse && !input.canReportPartial);
  const recoveryHistoryStart = live.messages.length;
  appendRuntimeV2ProviderFeedbackHistory(live, {
    visibleText: truncatedVisibleText,
    code: result.clientStopReason === "reasoning_repetition" ? "reasoning_repetition" : "output_truncated",
    feedback: buildRuntimeV2TruncationRecoveryFeedback({
      recoveryRequiresAction,
      clientStopReason: result.clientStopReason,
      toolsClosed: input.toolsClosed,
      preserveReasoning: !input.reasoningToggle,
      bufferedToolSilenceTimeout: result.streamDiagnostics?.bufferedToolSilenceTimeout === true,
    }),
  });
  const recoveryMessages = input.rebuildRetryMessages(recoveryHistoryStart);
  const retryResult = await streamChatCompletion(
    recoveryMessages,
    effectiveSettings,
    input.wireCallbacks("reasoning_retry"),
    input.signal,
    input.wireTools,
    input.maxOutputTokens,
    {
      usageOwner: command.run,
      ...(input.effectiveToolChoice ? { toolChoice: input.effectiveToolChoice } : {}),
      ...input.visualOptions,
      timeoutMs: input.timeoutMs,
      ...(input.repetitionScope && { reasoningRepetitionScope: input.repetitionScope }),
      ...retryBudget?.options,
      ...retryBufferedToolTimeouts,
      contextOwnership: "caller",
      reasoningOnlyCharLimit: input.reasoningOnlyCharLimit,
      actionOnlyCharLimit:
        input.actionOnlyCharLimit === undefined
          ? undefined
          : Math.min(input.actionOnlyCharLimit, 1_000),
      ...(input.omitMaxTokens ? { omitMaxTokens: true } : {}),
    },
  );
  return { result: retryResult, carryReasoningFallback };
}
