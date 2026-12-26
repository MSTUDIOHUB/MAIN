import type { AgentMessage } from "../../lib/agentMessages";
import type { beginCapsuleModelActivity } from "../../lib/capsuleLiveActivity";
import {
  streamChatCompletion,
  type OpenAiToolChoice,
  type StreamResult,
  type StreamSettings,
} from "../../lib/streaming";
import type { ToolDefinition } from "../../lib/toolSchemas";
import type { RuntimeV2Command } from "../../lib/runtime-v2";
import {
  appendRuntimeV2ProviderFeedbackHistory,
  type RuntimeV2ExecutionPortsInput,
  type RuntimeV2LiveExecutionState,
} from "./executionContext";
import { buildRuntimeV2TruncationRecoveryFeedback } from "./executionProviderRequestPolicy";
import type { createRuntimeV2WireCallbacks } from "./executionProviderStream";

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
  const { result, live, ports, command, activity } = input;
  activity.preparing();
  const partialToolCall = result.streamDiagnostics?.firstToolElapsedMs != null;
  const reasoningOnly = (!!result.reasoningContent?.trim() || result.clientStopReason === "reasoning_only_timeout" ||
    result.clientStopReason === "reasoning_char_limit") && !partialToolCall &&
    !(result.actionableContent || result.semanticContent || result.content).trim();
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
      reasoningChars: result.reasoningContent?.length || 0,
      actionChars: result.actionableContent?.length || result.semanticContent?.length || result.content.length,
      truncationKind: partialToolCall ? "incomplete_tool_call"
        : reasoningOnly
          ? "reasoning_without_action"
          : "visible_prose_without_action",
      recovery: input.reasoningToggle
        ? "provider_reasoning_toggle_off"
        : "bounded_structured_action_feedback",
      inputTokens: result.usage?.inputTokens ?? null,
      outputTokens: result.usage?.outputTokens ?? null,
    },
  );
  const truncatedVisibleText = result.semanticContent || input.streamedText;
  const recoveryRequiresAction = !input.toolsClosed && (input.structuredActionRequired || !input.canConcludeWithProse && !input.canReportPartial);
  const recoveryHistoryStart = live.messages.length;
  appendRuntimeV2ProviderFeedbackHistory(live, {
    visibleText: truncatedVisibleText,
    code: "output_truncated",
    feedback: buildRuntimeV2TruncationRecoveryFeedback({
      recoveryRequiresAction,
      clientStopReason: result.clientStopReason,
      toolsClosed: input.toolsClosed,
    }),
  });
  const recoveryMessages = input.rebuildRetryMessages(recoveryHistoryStart);
  const retryResult = await streamChatCompletion(
    recoveryMessages,
    input.reasoningToggle
      ? {
          ...input.requestSettings,
          reasoningRequest: "off",
          preserveAssistantReasoning: false,
        }
      : input.requestSettings,
    input.wireCallbacks("reasoning_retry"),
    input.signal,
    input.wireTools,
    input.maxOutputTokens,
    {
      usageOwner: command.run,
      ...(input.effectiveToolChoice ? { toolChoice: input.effectiveToolChoice } : {}),
      ...input.visualOptions,
      timeoutMs: input.timeoutMs,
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
