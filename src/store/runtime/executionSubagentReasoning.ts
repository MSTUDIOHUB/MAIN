import type { AppConfig } from "../../lib/appTypes";
import { getModelLaneActiveRequestCount } from "../../lib/modelLaneCoordinator";
import { deriveProviderAdapterCapabilities } from "../../lib/providerLaneSettings";
import type { StreamSettings, streamChatCompletion } from "../../lib/streaming";
import type { ExecutionReadPressure } from "../../lib/runtime/executionReadPressure";
import {
  hasRuntimeV2ToolMarkup,
  type ProviderTransportAttempt,
  type RuntimeV2SubagentJob,
} from "../../lib/runtime";
import {
  adaptiveReasoningPolicy,
  createReasoningOnlyBudget,
  isOmlxReasoningProvider,
  resolveLocalBufferedToolTimeouts,
  resolveLocalThinkingBudgetTokens,
  stepDownLocalReasoningEffort,
} from "./adaptiveReasoning";
import { claimReasoningRecovery } from "./executionReasoningRepetition";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import type { RuntimeV2ChildOutputRecoveryMode, RuntimeV2ChildResponseMode } from "./executionSubagentProvider";

const RUNTIME_V2_SUBAGENT_LOCAL_REASONING_ONLY_TIMEOUT_MS = 90_000;
const MIN_SUBAGENT_LOWER_EFFORT_RETRY_BUDGET_MS = 20_000;

export function resolveRuntimeV2ChildReasoningConfig(params: {
  readonly config: AppConfig;
  readonly settings: StreamSettings;
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly retryWithoutReasoning?: ProviderTransportAttempt;
  readonly outputRecoveryMode?: RuntimeV2ChildOutputRecoveryMode;
}) {
  const { config, settings, ports, retryWithoutReasoning, outputRecoveryMode } = params;
  const recovery = adaptiveReasoningPolicy(config, settings);
  const allowEffortFallback = config.allowReasoningEffortFallback !== false;
  const runAdaptiveEffort = recovery.manual && allowEffortFallback
    ? ports.live.adaptiveLocalReasoningEffort
    : undefined;
  const retryEffort = retryWithoutReasoning && outputRecoveryMode === "lower_reasoning_effort"
    ? (runAdaptiveEffort ? stepDownLocalReasoningEffort(runAdaptiveEffort, 1) : recovery.retryEffort)
    : undefined;
  const tier2DisableReasoning = Boolean(
    retryWithoutReasoning && outputRecoveryMode === "tier2_disable_reasoning",
  );
  const disableReasoning = tier2DisableReasoning || Boolean(
    retryWithoutReasoning && !recovery.manual &&
    (outputRecoveryMode ?? "disable_reasoning") === "disable_reasoning",
  );
  const effectiveEffort = retryEffort ?? runAdaptiveEffort ?? settings.localReasoningEffort;
  return {
    recovery,
    allowEffortFallback,
    tier2DisableReasoning,
    disableReasoning,
    effectiveEffort,
  };
}

export function resolveRuntimeV2ChildStreamBudgetAndSettings(params: {
  readonly config: AppConfig;
  readonly settings: StreamSettings;
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly localProfile: boolean;
  readonly recovery: ReturnType<typeof adaptiveReasoningPolicy>;
  readonly retryWithoutReasoning?: ProviderTransportAttempt;
  readonly outputRecoveryMode?: RuntimeV2ChildOutputRecoveryMode;
  readonly reasoningRecoveryLimitMs?: number;
  readonly responseMode: RuntimeV2ChildResponseMode;
  readonly tier2DisableReasoning: boolean;
  readonly disableReasoning: boolean;
  readonly effectiveEffort: StreamSettings["localReasoningEffort"];
  readonly estimatedInputTokens: number;
  readonly contextLimit?: number;
  readonly maxOutputTokens: number;
  readonly wireToolsCount: number;
  readonly readPressure?: ExecutionReadPressure;
  readonly streamTimeoutMs: number;
}) {
  const streamBeganAt = Date.now();
  const effectiveRecoveryLimitMs =
    params.retryWithoutReasoning &&
    params.outputRecoveryMode === "lower_reasoning_effort" &&
    typeof params.reasoningRecoveryLimitMs === "number" &&
    params.reasoningRecoveryLimitMs > 0
      ? Math.min(
          Math.max(params.reasoningRecoveryLimitMs, MIN_SUBAGENT_LOWER_EFFORT_RETRY_BUDGET_MS),
          Math.max(1, Math.floor(params.streamTimeoutMs * 0.5)),
        )
      : params.reasoningRecoveryLimitMs;
  const reasoningBudget =
    !params.tier2DisableReasoning && params.localProfile && params.recovery.enabled && (!params.retryWithoutReasoning || params.recovery.manual)
      ? createReasoningOnlyBudget(
          () => ({
            baseTimeoutMs: RUNTIME_V2_SUBAGENT_LOCAL_REASONING_ONLY_TIMEOUT_MS,
            isLocal: params.localProfile,
            effort: params.effectiveEffort ?? params.recovery.effort,
            reserveRetry: params.recovery.manual && params.reasoningRecoveryLimitMs === undefined &&
              params.responseMode === "action_or_final",
            readPressure: params.readPressure,
            activeLaneRequests: typeof getModelLaneActiveRequestCount === "function"
              ? Math.max(1, getModelLaneActiveRequestCount(params.config))
              : 1,
            estimatedInputTokens: params.estimatedInputTokens,
            contextLimit: params.contextLimit,
            remainingDeadlineMs: Math.max(1, params.streamTimeoutMs - (Date.now() - streamBeganAt)),
          }),
          effectiveRecoveryLimitMs,
        )
      : undefined;
  const childActiveLaneRequests = typeof getModelLaneActiveRequestCount === "function"
    ? Math.max(1, getModelLaneActiveRequestCount(params.config))
    : 1;
  const childRemainingDeadlineMs = Math.max(1, params.streamTimeoutMs - (Date.now() - streamBeganAt));
  const childThinkingBudgetTokens =
    !params.disableReasoning &&
    isOmlxReasoningProvider(params.settings) &&
    params.settings.reasoningRequest !== "off" &&
    (params.settings.localReasoningMode === "on" || Boolean(reasoningBudget))
      ? resolveLocalThinkingBudgetTokens({
          effort: params.effectiveEffort ?? params.recovery.effort,
          maxOutputTokens: params.maxOutputTokens,
          timeoutMs: reasoningBudget?.options.reasoningOnlyTimeoutMs,
          observedDecodeTokensPerSec: params.ports.live.observedLocalDecodeTokensPerSec,
          activeLaneRequests: childActiveLaneRequests,
          isRetry: Boolean(params.retryWithoutReasoning),
        })
      : undefined;
  const childBufferedToolTimeouts =
    params.localProfile && params.wireToolsCount > 0 && reasoningBudget
      ? resolveLocalBufferedToolTimeouts({
          reasoningOnlyTimeoutMs: reasoningBudget.options.reasoningOnlyTimeoutMs,
          observedDecodeTokensPerSec: params.ports.live.observedLocalDecodeTokensPerSec,
          activeLaneRequests: childActiveLaneRequests,
          isSubagent: true,
          remainingDeadlineMs: childRemainingDeadlineMs,
        })
      : undefined;
  const childStreamSettings = params.disableReasoning
    ? {
        ...params.settings,
        reasoningRequest: "off" as const,
        ...(params.tier2DisableReasoning ? { localReasoningEffort: undefined, thinkingBudgetTokens: undefined } : {}),
        preserveAssistantReasoning: false,
      }
    : {
        ...params.settings,
        ...(params.effectiveEffort && params.effectiveEffort !== params.settings.localReasoningEffort
          ? { localReasoningEffort: params.effectiveEffort }
          : {}),
        ...(childThinkingBudgetTokens ? { thinkingBudgetTokens: childThinkingBudgetTokens } : {}),
      };
  return {
    reasoningBudget,
    childThinkingBudgetTokens,
    childBufferedToolTimeouts,
    childStreamSettings,
  };
}

export function evaluateRuntimeV2ChildOutputRecovery(params: {
  readonly wire: Awaited<ReturnType<typeof streamChatCompletion>>;
  readonly outputTruncated: boolean;
  readonly visibleText: string;
  readonly actionText: string;
  readonly attempt: ProviderTransportAttempt;
  readonly job: RuntimeV2SubagentJob;
  readonly responseMode: RuntimeV2ChildResponseMode;
  readonly retryWithoutReasoning?: ProviderTransportAttempt;
  readonly outputRecoveryMode?: RuntimeV2ChildOutputRecoveryMode;
  readonly settings: StreamSettings;
  readonly recovery: ReturnType<typeof adaptiveReasoningPolicy>;
  readonly allowEffortFallback: boolean;
  readonly reasoningBudget?: ReturnType<typeof createReasoningOnlyBudget>;
  readonly repetitionScope: Parameters<typeof claimReasoningRecovery>[0];
}) {
  const { wire, outputTruncated, visibleText, actionText, attempt } = params;
  const interruptedReasoning =
    outputTruncated &&
    wire.clientStopReason !== "action_char_limit" &&
    (!!wire.reasoningContent?.trim() ||
      wire.clientStopReason === "reasoning_only_timeout" ||
      wire.clientStopReason === "reasoning_repetition" ||
      wire.clientStopReason === "reasoning_char_limit") &&
    !wire.protocolViolation &&
    !wire.toolCalls.length &&
    !wire.protocolActualToolCalls?.length &&
    wire.streamDiagnostics?.firstToolElapsedMs == null;
  const reasoningOnly = interruptedReasoning && !visibleText && !actionText;
  const reviewTextTruncated =
    interruptedReasoning &&
    wire.finishReason === "length" &&
    !wire.clientStopReason &&
    !attempt.textEnvelope &&
    params.job.accessMode !== "write" &&
    !!visibleText &&
    actionText === visibleText &&
    !hasRuntimeV2ToolMarkup(actionText);
  const reasoningRecoveryLimitMs = reasoningOnly ? params.reasoningBudget?.recoveryMs() : undefined;
  const privateStall =
    wire.clientStopReason === "reasoning_repetition" || wire.clientStopReason === "reasoning_only_timeout";
  const canRecoverOutput =
    (reasoningOnly || reviewTextTruncated) &&
    reasoningRecoveryLimitMs !== 0 &&
    params.responseMode === "action_or_final" &&
    !params.retryWithoutReasoning &&
    (!privateStall || claimReasoningRecovery(params.repetitionScope));
  const outputRecoveryMode: RuntimeV2ChildOutputRecoveryMode =
    reasoningOnly && wire.clientStopReason === "reasoning_only_timeout" && params.recovery.retryEffort
      ? "lower_reasoning_effort"
      : canRecoverOutput &&
          !params.recovery.manual &&
          params.settings.reasoningRequest === "auto" &&
          (wire.clientStopReason !== "reasoning_repetition" || params.recovery.enabled) &&
          deriveProviderAdapterCapabilities(params.settings).reasoningToggle
        ? "disable_reasoning"
        : "bounded_feedback";
  const canTier2ReasoningOffFallback = Boolean(
    params.retryWithoutReasoning &&
    params.outputRecoveryMode === "lower_reasoning_effort" &&
    reasoningOnly &&
    wire.clientStopReason === "reasoning_only_timeout" &&
    params.recovery.manual &&
    params.allowEffortFallback &&
    deriveProviderAdapterCapabilities(params.settings).reasoningToggle &&
    !attempt.textEnvelope &&
    params.responseMode === "action_or_final",
  );
  return {
    reasoningOnly,
    reviewTextTruncated,
    reasoningRecoveryLimitMs,
    canRecoverOutput,
    outputRecoveryMode,
    canTier2ReasoningOffFallback,
  };
}
