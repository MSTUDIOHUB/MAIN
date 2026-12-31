import type { AgentMessage } from "../../lib/agentMessages";
import { getModelLaneActiveRequestCount } from "../../lib/modelLaneCoordinator";
import type { LocalReasoningEffort } from "../../lib/cloudProtocol";
import type { AppConfig } from "../../lib/appTypes";
import { isLocalProfile, streamChatCompletion, type StreamSettings } from "../../lib/streaming";
import type { beginCapsuleModelActivity } from "../../lib/capsuleLiveActivity";
import { runRuntimeV2ReasoningTruncationRetry, isPrivateReasoningTruncation } from "./executionProviderReasoningRetry";
import {
  RUNTIME_V2_EXECUTION_ACTIONLESS_CHAR_LIMIT,
  RUNTIME_V2_EXECUTION_REASONING_ONLY_CHAR_LIMIT,
  RUNTIME_V2_EXECUTION_REQUIRED_ACTIONLESS_CHAR_LIMIT,
  beginRuntimeV2ActionReasoningScope,
  runtimeV2ExecutionEffectiveToolChoice,
  runtimeV2ExecutionProviderOutputTokenLimit,
  runtimeV2ExecutionReasoningRequest,
  runtimeV2RecoveryRequiresStructuredAction,
  shouldRetryRuntimeV2WithoutReasoning,
  stalledReasoningCharLimit,
} from "./executionProviderRequestPolicy";
import { claimReasoningRecovery, reasoningRepetitionScope } from "./executionReasoningRepetition";
import { immediateShellCorrection } from "./executionRecoveryContext";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { executionReadPressure } from "../../lib/runtime/executionReadPressure";
import { executionDeliveryProgress } from "../../lib/runtime/executionDeliveryProgress";
import {
  adaptiveReasoningPolicy,
  createReasoningOnlyBudget,
  isLowerLocalReasoningEffort,
  isOmlxReasoningProvider,
  resolveLocalBufferedToolTimeouts,
  resolveLocalThinkingBudgetTokens,
  stepDownLocalReasoningEffort,
  stepUpLocalReasoningEffort,
} from "./adaptiveReasoning";
import type { RuntimeV2Command, RuntimeV2NormalizedProviderResult, RuntimeV2ProviderRecoveryPressure } from "../../lib/runtime";
import type { TurnAggregateV1 } from "../../lib/runtime/aggregate";
import type { RuntimeContextBudget } from "../../lib/runtimeContextBudget";
import type { ToolDefinition } from "../../lib/toolSchemas";
import type { RuntimeV2LiveExecutionState } from "./executionTypes";
import { recordObservedDecodeThroughput } from "./executionProviderResponse";
import type { RuntimeV2ProviderRequestInput } from "./executionProviderRequestLifecycle";

export function resolveRuntimeV2ProviderReasoningSetup(input: {
  readonly config: AppConfig;
  readonly settings: StreamSettings;
  readonly providerSupportsReasoningToggle: boolean;
  readonly live: RuntimeV2LiveExecutionState;
  readonly aggregate: TurnAggregateV1 | null;
  readonly command: RuntimeV2Command;
  readonly requestMode: string;
  readonly readOnly: boolean;
  readonly executing: boolean;
  readonly canConcludeWithProse: boolean;
  readonly canReportValidation: boolean;
  readonly trailingRepetitionFeedback: boolean;
  readonly recoveringFromRejectedAction: boolean;
  readonly recoveryPressure: Record<string, unknown> | null;
  readonly recoveryStage: string;
  readonly executionContractAdvanceRequired: boolean;
  readonly validationCorrectionActive: boolean;
  readonly validationCommandUnavailable: boolean;
  readonly compilerDecisionActive: boolean;
  readonly compilerRecoveryScope?: string;
  readonly approvedPlanApprovalKey?: string;
  readonly hasRunCommandTool: boolean;
  readonly providerTools: readonly ToolDefinition[];
  readonly toolChoice: RuntimeV2ProviderRequestInput["toolChoice"];
  readonly textEnvelope: boolean;
  readonly budget: RuntimeContextBudget | null | undefined;
  readonly rebuildOutputTokens?: number;
}) {
  const {
    config, settings, providerSupportsReasoningToggle, live, aggregate, command,
    requestMode, readOnly, executing, canConcludeWithProse, canReportValidation,
    trailingRepetitionFeedback, recoveringFromRejectedAction, recoveryPressure, recoveryStage,
    executionContractAdvanceRequired, validationCorrectionActive, validationCommandUnavailable,
    compilerDecisionActive, compilerRecoveryScope, approvedPlanApprovalKey, hasRunCommandTool,
    providerTools, toolChoice, textEnvelope, budget, rebuildOutputTokens,
  } = input;
  const recovery = adaptiveReasoningPolicy(config, settings);
  const allowEffortFallback = config.allowReasoningEffortFallback !== false;
  const truncationRecoveryOccurrence = recoveryPressure?.reason === "output_truncated"
    ? Math.max(1, Number(recoveryPressure.occurrence) || 1)
    : 0;
  const runAdaptiveEffort =
    recovery.enabled &&
    recovery.manual &&
    allowEffortFallback &&
    live.adaptiveLocalReasoningEffort &&
    isLowerLocalReasoningEffort(live.adaptiveLocalReasoningEffort, recovery.effort)
      ? live.adaptiveLocalReasoningEffort
      : undefined;
  const steppedRecoveryEffort = truncationRecoveryOccurrence > 0 && recovery.enabled && recovery.manual
    ? stepDownLocalReasoningEffort(runAdaptiveEffort ?? recovery.effort, truncationRecoveryOccurrence)
    : undefined;
  const recoveryEffort = steppedRecoveryEffort && runAdaptiveEffort
    ? isLowerLocalReasoningEffort(steppedRecoveryEffort, runAdaptiveEffort) ? steppedRecoveryEffort : runAdaptiveEffort
    : steppedRecoveryEffort ?? runAdaptiveEffort;
  const delivery = executing && !readOnly && aggregate?.run?.identity &&
    isSameCanonicalRunIdentity(aggregate.run.identity, command.run) ? executionDeliveryProgress(aggregate) : null;
  const repetitionScope = delivery
    ? reasoningRepetitionScope(live, command.run, delivery.boundarySequence) : undefined;
  const { guardReasoningOnly, reasoningActionScope, reuseReasoningFallback, measureActionCost } = beginRuntimeV2ActionReasoningScope({
    live, aggregate, run: command.run, mode: requestMode, approvalKey: approvedPlanApprovalKey,
    directPhase: executing && !canReportValidation && !readOnly ? command.phase : undefined,
    guidanceSequence: aggregate?.events.reduce((latest, e) => e.type === "guidance.admitted" ? e.sequence : latest, 0),
    compilerKey: compilerRecoveryScope, settings, textEnvelope,
    eligible: providerTools.length > 0 && recovery.enabled,
  });
  const forceStructuredAction = !readOnly && !canReportValidation && (
    trailingRepetitionFeedback ||
    !!live.latestProviderActionWindow ||
    (executing && recoveryPressure?.repeatedWithheldReply === true) ||
    runtimeV2RecoveryRequiresStructuredAction(
      recoveryPressure as RuntimeV2ProviderRecoveryPressure | null,
    ));
  const structuredActionRequired = forceStructuredAction || !readOnly && !canReportValidation && (
    executionContractAdvanceRequired || validationCorrectionActive || validationCommandUnavailable
  );
  const effectiveToolChoice = runtimeV2ExecutionEffectiveToolChoice({
    requested: toolChoice,
    tools: providerTools,
    textEnvelope,
    forceStructuredAction,
  });
  const actionOnlyCharLimit =
    (requestMode === "execute" || requestMode === "validate") && !canConcludeWithProse
      ? structuredActionRequired
        ? RUNTIME_V2_EXECUTION_REQUIRED_ACTIONLESS_CHAR_LIMIT
        : RUNTIME_V2_EXECUTION_ACTIONLESS_CHAR_LIMIT
      : undefined;
  const derivedReasoningRequest = runtimeV2ExecutionReasoningRequest({
    configured: settings.reasoningRequest,
    providerSupportsReasoningToggle,
    structuredActionRequired,
    recoveringFromRejectedAction,
    recoveryStage,
    actionWindow: live.latestProviderActionWindow,
  });
  const shellCorrection = guardReasoningOnly && settings.localReasoningMode === "auto" &&
    derivedReasoningRequest === "auto" && !reuseReasoningFallback && !canReportValidation &&
    !readOnly && !compilerDecisionActive && !validationCorrectionActive && hasRunCommandTool
      ? immediateShellCorrection(aggregate, command) : undefined;
  const reasoningRequest = reuseReasoningFallback || shellCorrection ? "off" : derivedReasoningRequest;
  const maxOutputTokens = rebuildOutputTokens ?? runtimeV2ExecutionProviderOutputTokenLimit(
    command,
    textEnvelope,
    budget,
    live.latestProviderActionWindow,
    { reasoningActive: reasoningRequest !== "off" },
  );
  const reasoningOnlyCharLimit = structuredActionRequired ? RUNTIME_V2_EXECUTION_REASONING_ONLY_CHAR_LIMIT
    : stalledReasoningCharLimit(recoveryPressure as RuntimeV2ProviderRecoveryPressure | null, maxOutputTokens,
        guardReasoningOnly && !recovery.manual && executing && !canReportValidation && !readOnly && reasoningRequest !== "off");
  const requestSettings = reasoningRequest === settings.reasoningRequest && !recoveryEffort
    ? settings
    : {
        ...settings,
        reasoningRequest,
        ...(recoveryEffort ? { localReasoningEffort: recoveryEffort } : {}),
        preserveAssistantReasoning:
          reasoningRequest === settings.reasoningRequest || shellCorrection || measureActionCost
            ? settings.preserveAssistantReasoning
            : false,
      };
  return {
    recovery,
    allowEffortFallback,
    truncationRecoveryOccurrence,
    runAdaptiveEffort,
    delivery,
    repetitionScope,
    guardReasoningOnly,
    reasoningActionScope,
    reuseReasoningFallback,
    measureActionCost,
    forceStructuredAction,
    structuredActionRequired,
    effectiveToolChoice,
    actionOnlyCharLimit,
    shellCorrection,
    reasoningRequest,
    maxOutputTokens,
    reasoningOnlyCharLimit,
    requestSettings,
  };
}

export function createRuntimeV2LaneReasoningBudget(params: {
  readonly config: AppConfig;
  readonly requestSettings: StreamSettings;
  readonly guardReasoningOnly: boolean;
  readonly reasoningRequest: StreamSettings["reasoningRequest"];
  readonly measureActionCost: boolean;
  readonly recoveryManual: boolean;
  readonly recoveryEffort: LocalReasoningEffort;
  readonly preserveReasoningOnRepairTimeout: boolean;
  readonly repeatedReads: ReturnType<typeof executionReadPressure> | null;
  readonly deliveryModelMs?: number;
  readonly truncationRecoveryOccurrence: number;
  readonly estimatedInputTokens: number;
  readonly budget: RuntimeContextBudget | null | undefined;
  readonly maxOutputTokens: number;
  readonly observedDecodeTokensPerSec?: number;
}) {
  return (
    queued: boolean,
    deadline: () => number | undefined,
    retry = false,
    effort = params.requestSettings.localReasoningEffort ?? params.recoveryEffort,
    recoveryLimitMs?: number,
  ) =>
    params.guardReasoningOnly && params.reasoningRequest !== "off"
      ? createReasoningOnlyBudget(
          () => ({
            readPressure: params.measureActionCost || params.recoveryManual ? params.repeatedReads : null,
            deliveryModelMs: params.deliveryModelMs,
            isLocal: isLocalProfile(params.requestSettings),
            effort,
            reserveRetry: (params.recoveryManual || params.preserveReasoningOnRepairTimeout) && !retry,
            ...(params.truncationRecoveryOccurrence > 0 ? { truncationRecoveryOccurrence: params.truncationRecoveryOccurrence } : {}),
            activeLaneRequests: Math.max(
              1,
              (typeof getModelLaneActiveRequestCount === "function"
                ? getModelLaneActiveRequestCount(params.config)
                : 1) + Number(queued),
            ),
            estimatedInputTokens: params.estimatedInputTokens,
            contextLimit: params.budget?.contextLimit,
            outputBudgetTokens: params.budget?.outputBudget ? params.maxOutputTokens : undefined,
            observedDecodeTokensPerSec: params.observedDecodeTokensPerSec,
            remainingDeadlineMs: deadline(),
          }),
          recoveryLimitMs,
        )
      : undefined;
}

export function resolveRuntimeV2LocalStreamTuning(params: {
  readonly config: AppConfig;
  readonly requestSettings: StreamSettings;
  readonly guardReasoningOnly: boolean;
  readonly reasoningRequest: StreamSettings["reasoningRequest"];
  readonly recoveryEffort: LocalReasoningEffort;
  readonly wireToolsCount: number;
  readonly maxOutputTokens: number;
  readonly reasoningOnlyTimeoutMs: number | undefined;
  readonly observedDecodeTokensPerSec?: number;
  readonly remainingDeadlineMs?: number;
  readonly activeLaneOffset?: number;
}) {
  const activeLaneRequests = Math.max(
    1,
    (typeof getModelLaneActiveRequestCount === "function"
      ? getModelLaneActiveRequestCount(params.config)
      : 1) + (params.activeLaneOffset ?? 0),
  );
  const thinkingBudgetTokens =
    isOmlxReasoningProvider(params.requestSettings) &&
    params.guardReasoningOnly &&
    params.reasoningRequest !== "off" &&
    params.requestSettings.localReasoningMode === "on"
      ? resolveLocalThinkingBudgetTokens({
          effort: params.requestSettings.localReasoningEffort ?? params.recoveryEffort,
          maxOutputTokens: params.maxOutputTokens,
          timeoutMs: params.reasoningOnlyTimeoutMs,
          observedDecodeTokensPerSec: params.observedDecodeTokensPerSec,
          activeLaneRequests,
          isRetry: false,
        })
      : undefined;
  const bufferedToolTimeouts =
    isLocalProfile(params.requestSettings) && params.wireToolsCount > 0 && params.reasoningOnlyTimeoutMs !== undefined
      ? resolveLocalBufferedToolTimeouts({
          reasoningOnlyTimeoutMs: params.reasoningOnlyTimeoutMs,
          observedDecodeTokensPerSec: params.observedDecodeTokensPerSec,
          activeLaneRequests,
          remainingDeadlineMs: params.remainingDeadlineMs,
        })
      : undefined;
  return { activeLaneRequests, thinkingBudgetTokens, bufferedToolTimeouts };
}

export async function runRuntimeV2Tier2ReasoningOffFallback(params: {
  readonly input: RuntimeV2ProviderRequestInput;
  readonly result: Awaited<ReturnType<typeof streamChatCompletion>>;
  readonly local: boolean;
  readonly getAttemptStartedAt: () => number;
  readonly requestSettings: StreamSettings;
  readonly wireTools: ToolDefinition[];
  readonly maxOutputTokens: number;
  readonly effectiveToolChoice: NonNullable<Parameters<typeof streamChatCompletion>[6]>["toolChoice"] | null;
  readonly visualOptions: Record<string, unknown>;
  readonly timeoutMs?: number;
  readonly actionOnlyCharLimit?: number;
  readonly omitMaxTokens: boolean;
  readonly rebuildRetryMessages: (count: number) => AgentMessage[];
  readonly wireCallbacks: (attempt: "initial" | "input_retry" | "reasoning_retry") => Parameters<typeof streamChatCompletion>[2];
}) {
  const { input, result } = params;
  input.ports.logStoreEvent("runtime_v2_provider_reasoning_truncated", {
    turnId: input.command.run.turnId,
    runId: input.command.run.runId,
    commandKey: input.command.idempotencyKey,
    phase: input.command.phase,
    mode: String(input.command.payload.mode || ""),
    finishReason: result.finishReason,
    stopSource: "client_guard",
    clientStopReason: "reasoning_only_timeout",
    reasoningChars: result.streamDiagnostics?.reasoningChars ?? result.reasoningContent?.length ?? 0,
    actionChars: 0,
    truncationKind: "reasoning_without_action",
    recovery: "tier2_reasoning_off_fallback",
    inputTokens: result.usage?.inputTokens ?? null,
    outputTokens: result.usage?.outputTokens ?? null,
  });
  const tier2Settings: StreamSettings = {
    ...params.requestSettings,
    reasoningRequest: "off",
    localReasoningEffort: undefined,
    thinkingBudgetTokens: undefined,
    preserveAssistantReasoning: false,
  };
  const tier2Messages = params.rebuildRetryMessages(input.live.messages.length);
  const tier2Result = await streamChatCompletion(
    tier2Messages,
    tier2Settings,
    params.wireCallbacks("reasoning_retry"),
    input.signal,
    params.wireTools,
    params.maxOutputTokens,
    {
      usageOwner: input.command.run,
      ...(params.effectiveToolChoice ? { toolChoice: params.effectiveToolChoice } : {}),
      ...params.visualOptions,
      timeoutMs: params.timeoutMs,
      contextOwnership: "caller",
      actionOnlyCharLimit: params.actionOnlyCharLimit,
      ...(params.omitMaxTokens ? { omitMaxTokens: true } : {}),
    },
  );
  recordObservedDecodeThroughput(input, tier2Result, params.local, params.getAttemptStartedAt());
  return tier2Result;
}

export function shouldRunRuntimeV2Tier2ReasoningFallback(params: {
  readonly result: Awaited<ReturnType<typeof streamChatCompletion>>;
  readonly aborted: boolean;
  readonly reasoningToggle: boolean;
  readonly recoveryManual: boolean;
  readonly allowEffortFallback: boolean;
  readonly hasProviderTools: boolean;
  readonly textEnvelope: boolean;
  readonly requestMode: string;
}): boolean {
  return (
    params.result.clientStopReason === "reasoning_only_timeout" &&
    isPrivateReasoningTruncation(params.result) &&
    !params.aborted &&
    params.reasoningToggle &&
    params.recoveryManual &&
    params.allowEffortFallback &&
    params.hasProviderTools &&
    !params.textEnvelope &&
    (params.requestMode === "execute" || params.requestMode === "validate")
  );
}

export function updateRuntimeV2AdaptiveReasoningProgress(params: {
  readonly input: RuntimeV2ProviderRequestInput;
  readonly result: Awaited<ReturnType<typeof streamChatCompletion>>;
  readonly retryFact: RuntimeV2NormalizedProviderResult["retry"];
  readonly recovery: ReturnType<typeof adaptiveReasoningPolicy>;
  readonly allowEffortFallback: boolean;
}): void {
  const { input, result, retryFact, recovery, allowEffortFallback } = params;
  if (input.signal.aborted) return;
  const partialLengthTruncation =
    result.finishReason === "length" &&
    result.toolCalls.length > 0 &&
    !result.clientStopReason;
  if (retryFact?.reason === "reasoning_only_timeout") {
    input.live.runReasoningTimeoutCount += 1;
    input.live.runReasoningCleanStreak = 0;
    if (recovery.enabled && recovery.manual && allowEffortFallback && input.live.runReasoningTimeoutCount >= 2) {
      const currentBase = input.live.adaptiveLocalReasoningEffort ?? recovery.effort;
      const stepped = stepDownLocalReasoningEffort(currentBase, 1);
      if (stepped) {
        input.live.adaptiveLocalReasoningEffort = stepped;
        input.live.runReasoningTimeoutCount = 0;
      }
    }
  } else if (partialLengthTruncation) {
    const toolNamesReturned = result.toolCalls.map((call) => call.name);
    input.ports.logStoreEvent("runtime_v2_provider_partial_length_truncated", {
      turnId: input.command.run.turnId,
      runId: input.command.run.runId,
      commandKey: input.command.idempotencyKey,
      phase: input.command.phase,
      mode: String(input.command.payload.mode || ""),
      outputTokens: result.usage?.outputTokens ?? null,
      reasoningChars: result.streamDiagnostics?.reasoningChars ?? result.reasoningContent?.length ?? 0,
      toolNames: toolNamesReturned,
    });
    input.live.lastPartialLengthTruncation = {
      outputTokens: result.usage?.outputTokens ?? null,
      toolNames: toolNamesReturned,
    };
    input.live.runReasoningCleanStreak = 0;
    input.live.runLengthTruncationCount += 1;
    if (recovery.enabled && recovery.manual && allowEffortFallback && input.live.runLengthTruncationCount >= 2) {
      const currentBase = input.live.adaptiveLocalReasoningEffort ?? recovery.effort;
      const stepped = stepDownLocalReasoningEffort(currentBase, 1);
      if (stepped) {
        input.live.adaptiveLocalReasoningEffort = stepped;
        input.live.runLengthTruncationCount = 0;
      }
    }
  } else if (
    result.finishReason !== "length" &&
    (result.toolCalls.length > 0 || (result.semanticContent || result.content).trim())
  ) {
    input.live.runReasoningCleanStreak += 1;
    if (input.live.runReasoningCleanStreak >= 2) {
      input.live.runLengthTruncationCount = 0;
    }
    if (input.live.adaptiveLocalReasoningEffort && input.live.runReasoningCleanStreak >= 3) {
      const nextUp = stepUpLocalReasoningEffort(input.live.adaptiveLocalReasoningEffort, recovery.effort);
      input.live.adaptiveLocalReasoningEffort = nextUp === recovery.effort ? undefined : nextUp;
      input.live.runReasoningCleanStreak = 0;
    }
  }
}

export async function runRuntimeV2ReasoningRecoveryIfNeeded(params: {
  readonly input: RuntimeV2ProviderRequestInput;
  readonly result: Awaited<ReturnType<typeof streamChatCompletion>>;
  readonly activity: ReturnType<typeof beginCapsuleModelActivity>;
  readonly settings: StreamSettings;
  readonly requestSettings: StreamSettings;
  readonly local: boolean;
  readonly streamWallStartedAt: number;
  readonly getAttemptStartedAt: () => number;
  readonly wireTools: ToolDefinition[];
  readonly maxOutputTokens: number;
  readonly effectiveToolChoice: NonNullable<Parameters<typeof streamChatCompletion>[6]>["toolChoice"] | null;
  readonly visualOptions: Record<string, unknown>;
  readonly remainingDeadlineMs: () => number | undefined;
  readonly repetitionScope: Parameters<typeof claimReasoningRecovery>[0] | undefined;
  readonly reasoningBudget?: ReturnType<typeof createReasoningOnlyBudget>;
  readonly rebuild: boolean;
  readonly reuseReasoningFallback: boolean;
  readonly providerToolsCount: number;
  readonly reasoningToggle: boolean;
  readonly structuredActionRequired: boolean;
  readonly preserveReasoningOnRepairTimeout: boolean;
  readonly recovery: ReturnType<typeof adaptiveReasoningPolicy>;
  readonly allowEffortFallback: boolean;
  readonly guardReasoningOnly: boolean;
  readonly truncationRecoveryOccurrence: number;
  readonly runAdaptiveEffort: LocalReasoningEffort | undefined;
  readonly budgetForLane: ReturnType<typeof createRuntimeV2LaneReasoningBudget>;
  readonly reasoningOnlyCharLimit?: number | null;
  readonly actionOnlyCharLimit?: number;
  readonly omitMaxTokens: boolean;
  readonly compilerRecoveryScope?: string;
  readonly reasoningActionScope: string | undefined;
  readonly streamedText: string;
  readonly toolsClosed: boolean;
  readonly canConcludeWithProse: boolean;
  readonly canReportPartial: boolean;
  readonly requestMode: string;
  readonly rebuildRetryMessages: (count: number) => AgentMessage[];
  readonly wireCallbacks: (attempt: "initial" | "input_retry" | "reasoning_retry") => Parameters<typeof streamChatCompletion>[2];
  readonly onRetryFact: (fact: RuntimeV2NormalizedProviderResult["retry"]) => void;
}) {
  const { input, local, repetitionScope, reasoningBudget } = params;
  let result = params.result;
  let streamedText = params.streamedText;
  let reasoningFallbackApplied = false;
  let carryReasoningFallback = params.reuseReasoningFallback;
  let retryFact: RuntimeV2NormalizedProviderResult["retry"];
  const repeatedReasoning = result.clientStopReason === "reasoning_repetition";
  const reasoningOnly = isPrivateReasoningTruncation(result);
  const recoveryLimitMs = reasoningOnly ? reasoningBudget?.recoveryMs() : undefined;
  const privateStall = reasoningOnly && (repeatedReasoning || result.clientStopReason === "reasoning_only_timeout");
  let privateRecoveryExhausted =
    recoveryLimitMs === 0 ||
    !!(repetitionScope && privateStall && !claimReasoningRecovery(repetitionScope));
  const canRecover = !privateRecoveryExhausted && (repeatedReasoning ? !!repetitionScope : !params.rebuild && !params.reuseReasoningFallback);
  if (
    canRecover && shouldRetryRuntimeV2WithoutReasoning({
      finishReason: result.finishReason,
      clientStopReason: result.clientStopReason,
      reasoningChars: result.reasoningContent?.length || 0,
      actionChars:
        result.actionableContent?.length ||
        result.semanticContent?.length ||
        result.content.length,
      toolCallCount: result.toolCalls.length,
      availableToolCount: params.providerToolsCount,
      reasoningRequest: params.requestSettings.reasoningRequest,
      providerSupportsReasoningToggle: params.reasoningToggle,
      structuredActionRequired: params.structuredActionRequired,
    })
  ) {
    reasoningFallbackApplied = true;
    privateRecoveryExhausted = reasoningOnly;
    retryFact = {
      reason: repeatedReasoning ? "reasoning_repetition" :
        result.clientStopReason === "reasoning_only_timeout" ? "reasoning_only_timeout" : "output_truncated",
      at: Date.now(),
      elapsedMs: Math.max(0, Date.now() - params.streamWallStartedAt),
    };
    params.onRetryFact(retryFact);
    const keepThinkingOnThisRetry =
      params.preserveReasoningOnRepairTimeout &&
      result.clientStopReason === "reasoning_only_timeout" &&
      !repeatedReasoning;
    const retry = await runRuntimeV2ReasoningTruncationRetry({
      result, live: input.live, ports: input.ports, command: input.command,
      signal: input.signal, activity: params.activity, requestSettings: params.requestSettings,
      wireTools: params.wireTools, maxOutputTokens: params.maxOutputTokens,
      effectiveToolChoice: params.effectiveToolChoice ?? null, visualOptions: params.visualOptions,
      timeoutMs: params.remainingDeadlineMs(), repetitionScope,
      truncationRecoveryOccurrence: params.truncationRecoveryOccurrence,
      ...((params.recovery.manual || keepThinkingOnThisRetry) && params.guardReasoningOnly ? {
        ...(params.recovery.manual ? {
          retryEffort: params.truncationRecoveryOccurrence > 0
            ? stepDownLocalReasoningEffort(params.requestSettings.localReasoningEffort ?? params.recovery.effort, 1)
            : params.runAdaptiveEffort
              ? stepDownLocalReasoningEffort(params.runAdaptiveEffort, 1)
              : params.recovery.retryEffort,
        } : {}),
        retryReasoningBudget: (effort) => params.budgetForLane(false, params.remainingDeadlineMs, true, effort, recoveryLimitMs),
      } : {}),
      reasoningOnlyCharLimit: params.reasoningOnlyCharLimit, actionOnlyCharLimit: params.actionOnlyCharLimit,
      omitMaxTokens: params.omitMaxTokens,
      reasoningToggle: !keepThinkingOnThisRetry &&
        params.reasoningToggle && params.settings.reasoningRequest !== "explicit" && params.settings.localReasoningMode !== "on" &&
        (!repeatedReasoning || params.recovery.enabled),
      compilerRecoveryScope: params.compilerRecoveryScope, reasoningActionScope: params.reasoningActionScope,
      streamedText, toolsClosed: params.toolsClosed,
      structuredActionRequired: params.structuredActionRequired,
      canConcludeWithProse: params.canConcludeWithProse, canReportPartial: params.canReportPartial,
      rebuildRetryMessages: params.rebuildRetryMessages, wireCallbacks: params.wireCallbacks,
    });
    recordObservedDecodeThroughput(input, retry.result, local, params.getAttemptStartedAt());
    streamedText = "";
    carryReasoningFallback = retry.carryReasoningFallback;
    result = retry.result;
    if (
      shouldRunRuntimeV2Tier2ReasoningFallback({
        result,
        aborted: input.signal.aborted,
        reasoningToggle: params.reasoningToggle,
        recoveryManual: params.recovery.manual,
        allowEffortFallback: params.allowEffortFallback,
        hasProviderTools: params.providerToolsCount > 0,
        textEnvelope: input.textEnvelope,
        requestMode: params.requestMode,
      })
    ) {
      result = await runRuntimeV2Tier2ReasoningOffFallback({
        input,
        result,
        local,
        getAttemptStartedAt: params.getAttemptStartedAt,
        requestSettings: params.requestSettings,
        wireTools: params.wireTools,
        maxOutputTokens: params.maxOutputTokens,
        effectiveToolChoice: params.effectiveToolChoice,
        visualOptions: params.visualOptions,
        timeoutMs: params.remainingDeadlineMs(),
        actionOnlyCharLimit: params.actionOnlyCharLimit,
        omitMaxTokens: params.omitMaxTokens,
        rebuildRetryMessages: params.rebuildRetryMessages,
        wireCallbacks: params.wireCallbacks,
      });
      carryReasoningFallback = false;
    }
    if (!result.toolCalls.length || input.signal.aborted) input.live.consecutiveReasoningTruncations = 0;
  } else if (result.toolCalls.length > 0 || (result.semanticContent || result.content).trim()) {
    input.live.consecutiveReasoningTruncations = 0;
  }
  updateRuntimeV2AdaptiveReasoningProgress({
    input, result, retryFact, recovery: params.recovery, allowEffortFallback: params.allowEffortFallback,
  });
  return { result, streamedText, reasoningFallbackApplied, privateRecoveryExhausted, retryFact, carryReasoningFallback };
}
