import type { AgentMessage } from "../../lib/agentMessages";
import { estimateMessagesTokens, estimateTokens } from "../../lib/contextTrim";
import { buildRuntimeLanguageDirective } from "../../lib/languageContract";
import { acquireModelLane, getModelLaneActiveRequestCount, ModelLaneResourceInterruption } from "../../lib/modelLaneCoordinator";
import type { SubagentLiveProgressHandle } from "../../lib/subagentLiveProgress";
import { beginCapsuleModelActivity, capsuleStreamObserver } from "../../lib/capsuleLiveActivity";
import { isPromptPrefillComplete } from "./executionProviderStream";
import { deriveBudgetedStreamSettings, deriveProviderAdapterCapabilities } from "../../lib/providerLaneSettings";
import { boundRuntimeMessageGroupsToInputBudget, boundRuntimeMessagesToContext } from "../../lib/runtimeContextBudget";
import {
  isRuntimeContextBudgetExceededError,
  isRuntimeMemoryBudgetInsufficientError,
} from "../../lib/runtimeContextBudgetError";
import { sanitizeAssistantDisplayContent } from "../../lib/sanitize";
import { isLocalProfile, isStreamOutputLimited, streamChatCompletion } from "../../lib/streaming";
import { classifyProviderRequestFailure } from "../../lib/providerRequestFailure";
import type { ToolDefinition } from "../../lib/toolSchemas";
import {
  isRequiredToolChoiceCompatibilityErrorMessage,
} from "../../lib/providerCompatibility";
import {
  hasRuntimeV2ToolMarkup,
  isRuntimeV2ProviderProtocolError,
  normalizeProviderResponseV1,
  recordProviderTransportAttempt,
  RuntimeV2ProviderProtocolError,
  runtimeV2ProviderProtocolErrorAllowsTransportFallback,
  runtimeV2SubagentResourceReason,
  selectNextProviderTransportAttempt,
  type ProviderTransportAttempt,
  type RuntimeV2NormalizedProviderResult,
  type RuntimeV2SubagentJob,
  type RuntimeV2TransportVariant,
} from "../../lib/runtime";
import {
  baseProviderProfile,
  compactTextEnvelopeCatalog,
  containsProviderTextEnvelopePrompt,
} from "./executionContext";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import {
  normalizeRuntimeV2ChildToolCalls,
  runtimeV2ChildOutputTokenLimit,
} from "./executionSubagentPolicy";
import {
  adaptiveReasoningPolicy,
  createReasoningOnlyBudget,
  isOmlxReasoningProvider,
  resolveLocalThinkingBudgetTokens,
  stepDownLocalReasoningEffort,
} from "./adaptiveReasoning";
import { claimReasoningRecovery, reasoningRepetitionScope } from "./executionReasoningRepetition";
import type { ExecutionReadPressure } from "../../lib/runtime/executionReadPressure";
import {
  scopeRuntimeV2ProviderToolCallIds,
} from "./providerToolSurface";
import { withRuntimeV2HardDeadline } from "./hardDeadline";
import { mapProviderToolCallIds } from "./providerChatHistory";
import { runtimeV2ProviderContextAudit } from "./providerContextAudit";

const RUNTIME_V2_SUBAGENT_PROVIDER_TIMEOUT_ERROR =
  "RUNTIME_V2_SUBAGENT_PROVIDER_REQUEST_TIMEOUT";
const RUNTIME_V2_SUBAGENT_LOCAL_REASONING_ONLY_TIMEOUT_MS = 90_000;
const MIN_SUBAGENT_LOWER_EFFORT_RETRY_BUDGET_MS = 20_000;

export type RuntimeV2ChildResponseMode =
  | "action_or_final"
  | "report_required";

export type RuntimeV2ChildOutputRecoveryMode =
  | "disable_reasoning"
  | "bounded_feedback"
  | "lower_reasoning_effort"
  | "tier2_disable_reasoning";

export interface RuntimeV2ChildRecoveryContext {
  readonly availableSourceTargets: readonly string[];
  readonly inheritedEvidenceIds: readonly string[];
  readonly stagedTargets: readonly string[];
  readonly remainingAllowedTargets: readonly string[];
  readonly unreadAllowedTargets: readonly string[];
  readonly canStageMutations: boolean;
}

export function buildRuntimeV2ChildRecoveryPivotMessage(input: {
  readonly job: RuntimeV2SubagentJob;
  readonly recoveryOccurrence: number;
  readonly recoveryContext?: RuntimeV2ChildRecoveryContext;
}): string {
  const base = `CHILD_RECOVERY_PIVOT ${input.recoveryOccurrence}: the previous child step produced no new evidence.`;
  const ctx = input.recoveryContext;
  if (!ctx) {
    return `${base} Use a genuinely different allowed read/validation action for one named missing fact, or conclude from retained evidence. Do not repeat the closed action.`;
  }
  const sourceSummary = ctx.availableSourceTargets.length > 0
    ? `Available source targets: [${ctx.availableSourceTargets.join(", ")}].`
    : "Available source targets: none.";
  const inheritedSummary = ctx.inheritedEvidenceIds.length > 0
    ? `Inherited parent evidence IDs: [${ctx.inheritedEvidenceIds.join(", ")}].`
    : "";
  if (input.job.taskKind === "implement" && input.job.accessMode === "write") {
    const stagedSummary = `Staged targets: [${ctx.stagedTargets.join(", ") || "none"}].`;
    const remainingSummary = `Remaining un-staged allowed targets: [${ctx.remainingAllowedTargets.join(", ") || "none"}].`;
    const actionDirective = ctx.remainingAllowedTargets.length === 0
      ? "All assigned targets are already staged; return your concise final summary citing the staged evidence IDs without calling more tools."
      : ctx.canStageMutations
        ? [
            `You already hold the required source/preconditions to stage your ${input.job.implementationOperation || "edit"} mutation now—call write_file, replace_in_file, apply_patch, or delete_workspace_path on the covered target(s) instead of repeating unchanged reads.`,
            ctx.unreadAllowedTargets.length > 0
              ? `Unread targets requiring one bounded read before staging: [${ctx.unreadAllowedTargets.join(", ")}].`
              : "",
            "If you cannot complete the edit, conclude immediately naming the exact missing evidence or permission blocker.",
          ].filter(Boolean).join(" ")
        : [
            ctx.unreadAllowedTargets.length > 0
              ? `Read the exact missing target(s) [${ctx.unreadAllowedTargets.join(", ")}] with a single bounded read_file before staging, or conclude naming the exact missing evidence or permission blocker.`
              : "Stage your assigned mutation or conclude naming the exact missing evidence or permission blocker.",
          ].join(" ");
    return [base, sourceSummary, inheritedSummary, stagedSummary, remainingSummary, actionDirective]
      .filter(Boolean)
      .join(" ");
  }
  return [
    base,
    sourceSummary,
    inheritedSummary,
    "Use a genuinely different allowed read/validation action for one named missing fact, or conclude from retained evidence. Do not repeat the closed action.",
  ].filter(Boolean).join(" ");
}

export interface RuntimeV2ChildStepResult extends RuntimeV2NormalizedProviderResult {
  /** Preserve the negotiated transport when a fresh decision can recover from truncation. */
  readonly retryWithoutReasoning?: ProviderTransportAttempt;
  /** A private-only retry shares the same decision's decoding allowance. */
  readonly reasoningRecoveryLimitMs?: number;
  /** Manual reasoning is preserved unless this timeout has an opted-in one-step fallback. */
  readonly outputRecoveryMode?: RuntimeV2ChildOutputRecoveryMode;
  /** One-shot Tier 2 fallback when both initial and lower-effort retries time out in private reasoning. */
  readonly tier2ReasoningOffFallback?: ProviderTransportAttempt;
  /** Truncated during private reasoning, before visible prose or any tool call. */
  readonly reasoningOnlyTruncation?: boolean;
  readonly truncationReason?: "reasoning_only_timeout" | "reasoning_char_limit" | "reasoning_repetition" | "output_limit";
}

/** This instruction stays after source observations and any citation correction.
 * It constrains the shape of a review, never the number of findings or tool use. */
function reviewLineFormat(language: "zh" | "en"): string {
  return language === "zh"
    ? "审查报告只输出逐行发现，每条独占一行，格式为 [ADVISORY] 完整相对路径:行号 问题、影响与建议。确认违反契约时用 [BLOCKING]。每行都要从该条对应的读取结果中原样复制完整项目相对路径，同一文件也重复写全。仅有继承资料或其他工具结果时，改用该条的完整证据 ID。不写标题、表格、示例或重复总结。"
    : "For the final review, write one plain line per finding in the form [ADVISORY] full/relative/path:line issue, impact and recommendation. Use [BLOCKING] for confirmed contract failures. Copy the complete workspace-relative path from the matching read on every line, even for the same file. For inherited or other observations use the exact evidence ID. Omit headings, tables, examples and repeated summaries.";
}

/** One bounded child-model decision. Transport negotiation and lane telemetry
 * live outside the child evidence/effect loop so neither module becomes a
 * second orchestration super-module. */
export async function requestRuntimeV2ChildStep(input: {
  readonly job: RuntimeV2SubagentJob;
  readonly progress?: SubagentLiveProgressHandle;
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly messages: readonly AgentMessage[];
  readonly tools: readonly ToolDefinition[];
  readonly responseMode: RuntimeV2ChildResponseMode;
  readonly signal: AbortSignal;
  readonly deadlineAt: number;
  readonly recoveryOccurrence: number;
  readonly recoveryContext?: RuntimeV2ChildRecoveryContext;
  readonly reasoningBoundary?: number;
  readonly readPressure?: ExecutionReadPressure;
  readonly retryWithoutReasoning?: ProviderTransportAttempt;
  readonly reasoningRecoveryLimitMs?: number;
  readonly outputRecoveryMode?: RuntimeV2ChildOutputRecoveryMode;
}): Promise<RuntimeV2ChildStepResult> {
  const profile = {
    ...baseProviderProfile(input.ports.get()),
    requiredToolChoice: input.responseMode === "report_required",
  };
  let epoch: {
    actionKey: string;
    attempted: readonly RuntimeV2TransportVariant[];
  } = {
    actionKey: `${input.job.id}:${input.messages.length}`,
    attempted: [],
  };
  let lastError: unknown = null;
  const budget = input.ports.context.runtimeContextBudget;
  const maxOutputTokens = runtimeV2ChildOutputTokenLimit(budget);
  const inputBudget = budget ? budget.contextLimit - maxOutputTokens : null;
  const repetitionScope = reasoningRepetitionScope(input.ports.live, input.job.run,
    input.reasoningBoundary ?? 0, input.job.id);
  while (Date.now() < input.deadlineAt) {
    const attempt = input.retryWithoutReasoning ?? selectNextProviderTransportAttempt(profile, epoch);
    if (!attempt) break;
    epoch = recordProviderTransportAttempt(epoch, attempt);
    const remainingMs = Math.max(1, input.deadlineAt - Date.now());
    try {
      const requestMessages: AgentMessage[] = [
        ...input.messages,
        {
          role: "system" as const,
          runtimeSystemOrigin: "main_runtime_v2" as const,
          content: [
            buildRuntimeLanguageDirective(input.ports.context.phaseLanguage),
            input.job.taskKind === "review" && input.responseMode === "action_or_final" &&
              input.messages.some(message => message.role === "tool")
              ? reviewLineFormat(input.ports.context.phaseLanguage) : "",
          ].filter(Boolean).join("\n"),
        },
        ...(input.responseMode === "action_or_final" &&
            input.recoveryOccurrence > 0
          ? [{
              role: "system" as const,
              runtimeSystemOrigin: "main_runtime_v2" as const,
              content: buildRuntimeV2ChildRecoveryPivotMessage({
                job: input.job,
                recoveryOccurrence: input.recoveryOccurrence,
                recoveryContext: input.recoveryContext,
              }),
            }]
          : []),
        ...(attempt.textEnvelope
          ? [{
              role: "system" as const,
              runtimeSystemOrigin: "main_runtime_v2" as const,
              content: containsProviderTextEnvelopePrompt(
                input.ports.context.phaseLanguage,
                input.responseMode === "report_required",
              ),
            }, {
              role: "system" as const,
              runtimeSystemOrigin: "main_runtime_v2" as const,
              content: compactTextEnvelopeCatalog(input.tools),
            }]
          : []),
      ];
      // Text transports already include their catalog in the messages.
      const wireTools = attempt.textEnvelope ? [] : [...input.tools];
      const toolSchemaTokens = wireTools.length ? estimateTokens(JSON.stringify(wireTools)) : 0;
      let boundedRequestMessages = budget
        ? boundRuntimeMessagesToContext(requestMessages, {
            contextLimit: budget.contextLimit,
            reservedOutputTokens: maxOutputTokens + toolSchemaTokens,
          })
        : requestMessages;
      // The unbounded fast path returns a shallow copy. A budget projection
      // can trim a tool body without changing the number of messages.
      let compacted = boundedRequestMessages.length !== requestMessages.length ||
        boundedRequestMessages.some((message, index) => message !== requestMessages[index]);
      let estimatedInputTokens = estimateMessagesTokens(boundedRequestMessages) + toolSchemaTokens;
      if (inputBudget !== null && estimatedInputTokens > inputBudget) {
        // The recovery summary can itself overflow. Fit whole receipt pairs
        // from the original transcript before declaring the request too large.
        boundedRequestMessages = boundRuntimeMessageGroupsToInputBudget(requestMessages, inputBudget - toolSchemaTokens);
        compacted = true;
        estimatedInputTokens = estimateMessagesTokens(boundedRequestMessages) + toolSchemaTokens;
      }
      let streamedText = "";
      const state = input.ports.get();
      const settings = deriveBudgetedStreamSettings(state.config, budget);
      const localProfile = isLocalProfile(settings);
      const recovery = adaptiveReasoningPolicy(state.config, settings);
      const allowEffortFallback = state.config.allowReasoningEffortFallback !== false;
      const runAdaptiveEffort = recovery.manual && allowEffortFallback
        ? input.ports.live.adaptiveLocalReasoningEffort
        : undefined;
      const retryEffort = input.retryWithoutReasoning && input.outputRecoveryMode === "lower_reasoning_effort"
        ? (runAdaptiveEffort ? stepDownLocalReasoningEffort(runAdaptiveEffort, 1) : recovery.retryEffort)
        : undefined;
      const tier2DisableReasoning = Boolean(
        input.retryWithoutReasoning && input.outputRecoveryMode === "tier2_disable_reasoning",
      );
      const disableReasoning = tier2DisableReasoning || Boolean(
        input.retryWithoutReasoning && !recovery.manual &&
        (input.outputRecoveryMode ?? "disable_reasoning") === "disable_reasoning",
      );
      const effectiveEffort = retryEffort ?? runAdaptiveEffort ?? settings.localReasoningEffort;
      const omitMaxTokens = !budget && !localProfile;
      const requestTokenBudget = Math.max(2_048, estimatedInputTokens + maxOutputTokens);
      const requestController = new AbortController();
      let output = input.progress?.beginRequest();
      const activity = beginCapsuleModelActivity(input.job.run, input.job.id, requestController.signal);
      const observer = capsuleStreamObserver(activity, state.config.activeProfile === "local"
        ? () => input.ports.get().config.showLocalReasoningDetails === true : undefined);
      const abortRequestFromParent = () =>
        requestController.abort(input.signal.reason);
      if (input.signal.aborted) abortRequestFromParent();
      else {
        input.signal.addEventListener(
          "abort",
          abortRequestFromParent,
          { once: true },
        );
      }
      let lane: Awaited<ReturnType<typeof acquireModelLane>> | null = null;
      let reasoningBudget: ReturnType<typeof createReasoningOnlyBudget> | undefined;
      let childThinkingBudgetTokens: number | undefined;
      let memoryWait: string | undefined;
      const releaseLane = () => {
        const activeLane = lane;
        if (!activeLane) return;
        lane = null;
        activeLane.setPressureHandler(undefined);
        activeLane.release();
      };
      try {
        const wire = await withRuntimeV2HardDeadline({
          timeoutMs: remainingMs,
          timeoutError: RUNTIME_V2_SUBAGENT_PROVIDER_TIMEOUT_ERROR,
          onTimeout: () => {
            requestController.abort(
              RUNTIME_V2_SUBAGENT_PROVIDER_TIMEOUT_ERROR,
            );
            releaseLane();
          },
          task: async () => {
            activity.acquiringLane();
            const laneStartedAt = Date.now();
            lane = await acquireModelLane({
              config: state.config,
              contextLimit: budget?.contextLimit,
              requestTokenBudget,
              agentKind: "subagent",
              subagentId: input.job.id,
              parentRunId: input.job.parentRunId,
              ...((input.job.proactiveKey || !input.job.sourceToolCallId && input.job.accessMode === "write") &&
                !input.ports.live.childTelemetry.get(input.job.id)?.dependencyRequired
                ? { optionalOverlap: !input.job.sourceToolCallId || input.messages.some(message => message.role === "assistant" || message.role === "tool")
                    ? "reserved" as const : true as const } : {}),
              signal: requestController.signal,
              onDebugEvent: (event, data) => {
                if (event === "model_lane_admission") {
                  const reason = data.queueReason;
                  memoryWait = data.decision === "queued" &&
                    (reason === "memory_reserve" || reason === "memory_probe_unavailable" ||
                     reason === "memory_pressure_warning" || reason === "memory_pressure_critical")
                    ? reason : undefined;
                }
                input.ports.logStoreEvent(event, {
                  turnId: input.job.run.turnId,
                  runId: input.job.run.runId,
                  jobId: input.job.id,
                  ...data,
                });
              },
            });
            const activeLane = lane;
            const laneWaitMs = Math.max(0, Date.now() - laneStartedAt);
            activity.preparing();
            activeLane.setPressureHandler((error) =>
              requestController.abort(error)
            );
            const streamTimeoutMs = Math.max(
              1,
              Math.min(remainingMs, input.deadlineAt - Date.now()),
            );
            // Re-derived while streaming: siblings joining or leaving the lane
            // change this request's effective throughput after admission.
            const streamBeganAt = Date.now();
            const effectiveRecoveryLimitMs =
              input.retryWithoutReasoning &&
              input.outputRecoveryMode === "lower_reasoning_effort" &&
              typeof input.reasoningRecoveryLimitMs === "number" &&
              input.reasoningRecoveryLimitMs > 0
                ? Math.min(
                    Math.max(input.reasoningRecoveryLimitMs, MIN_SUBAGENT_LOWER_EFFORT_RETRY_BUDGET_MS),
                    Math.max(1, Math.floor(streamTimeoutMs * 0.5)),
                  )
                : input.reasoningRecoveryLimitMs;
            reasoningBudget =
              !tier2DisableReasoning && localProfile && recovery.enabled && (!input.retryWithoutReasoning || recovery.manual)
                ? createReasoningOnlyBudget(() => ({
                    baseTimeoutMs: RUNTIME_V2_SUBAGENT_LOCAL_REASONING_ONLY_TIMEOUT_MS,
                    isLocal: localProfile,
                    effort: effectiveEffort ?? recovery.effort,
                    reserveRetry: recovery.manual && input.reasoningRecoveryLimitMs === undefined &&
                      input.responseMode === "action_or_final",
                    readPressure: input.readPressure,
                    activeLaneRequests: typeof getModelLaneActiveRequestCount === "function"
                      ? Math.max(1, getModelLaneActiveRequestCount(state.config))
                      : 1,
                    estimatedInputTokens,
                    contextLimit: budget?.contextLimit,
                    remainingDeadlineMs: Math.max(1, streamTimeoutMs - (Date.now() - streamBeganAt)),
                  }), effectiveRecoveryLimitMs)
                : undefined;
            childThinkingBudgetTokens =
              !disableReasoning &&
              isOmlxReasoningProvider(settings) &&
              settings.reasoningRequest !== "off" &&
              (settings.localReasoningMode === "on" || Boolean(reasoningBudget))
                ? resolveLocalThinkingBudgetTokens({
                    effort: effectiveEffort ?? recovery.effort,
                    maxOutputTokens,
                    timeoutMs: reasoningBudget?.options.reasoningOnlyTimeoutMs,
                    observedDecodeTokensPerSec: input.ports.live.observedLocalDecodeTokensPerSec,
                    activeLaneRequests: typeof getModelLaneActiveRequestCount === "function"
                      ? Math.max(1, getModelLaneActiveRequestCount(state.config))
                      : 1,
                    isRetry: Boolean(input.retryWithoutReasoning),
                  })
                : undefined;
            const childStreamSettings = disableReasoning
              ? {
                  ...settings,
                  reasoningRequest: "off" as const,
                  ...(tier2DisableReasoning ? { localReasoningEffort: undefined, thinkingBudgetTokens: undefined } : {}),
                  preserveAssistantReasoning: false,
                }
              : {
                  ...settings,
                  ...(effectiveEffort && effectiveEffort !== settings.localReasoningEffort
                    ? { localReasoningEffort: effectiveEffort }
                    : {}),
                  ...(childThinkingBudgetTokens ? { thinkingBudgetTokens: childThinkingBudgetTokens } : {}),
                };
            try {
              return await streamChatCompletion(
                boundedRequestMessages,
                childStreamSettings,
                {
                  ...observer,
                  contextAudit: runtimeV2ProviderContextAudit({
                    runId: input.job.run.runId,
                    attemptId: input.job.run.attemptId,
                    laneWaitMs,
                    attempt: input.retryWithoutReasoning ? "reasoning_retry" : epoch.attempted.length > 1 ? "transport_retry" : "initial",
                    turnId: input.job.run.turnId,
                    parentRunId: input.job.parentRunId,
                    commandKey: epoch.actionKey,
                    lane: "child",
                    compacted, disposition: compacted ? "compacted_budget" : budget ? "under_budget" : undefined,
                    log: input.ports.logStoreEvent,
                  }, input.ports.context, input.ports.live.authorization?.toolCatalog, input.job.objective),
                  onToken: (token) => {
                    activeLane.markFirstToken();
                    streamedText += token;
                    const telemetry =
                      input.ports.live.childTelemetry.get(input.job.id);
                    if (telemetry && telemetry.firstTokenAt === null) {
                      telemetry.firstTokenAt = input.ports.now();
                    }
                  },
                  onDone: () => undefined,
                  onError: () => undefined,
                  onRequestDispatched: () => {
                    // Transport compatibility retries can redispatch this same decision.
                    if (output && !requestController.signal.aborted) output = input.progress?.beginRequest();
                    return observer.onRequestDispatched();
                  },
                  onOutputCounts: counts => {
                    observer.onOutputCounts(counts);
                    if (!requestController.signal.aborted) output?.report(counts);
                  },
                  onLifecycle: (event) => {
                    if (event.phase === "prompt_progress") {
                      activity.reportPromptProgress({
                        processedTokens: event.processedTokens,
                        totalTokens: event.totalTokens,
                        cachedTokens: event.cachedTokens,
                        percent: event.percent,
                      });
                      if (isPromptPrefillComplete(event)) activeLane.markFirstToken();
                      return;
                    }
                    if (
                      event.phase === "first_chunk" ||
                      event.phase === "chunk_progress" ||
                      event.phase === "no_chunk_progress_warning"
                    ) {
                      activity.reportTransportActivity?.(event.phase);
                      return;
                    }
                    if (event.phase !== "model_progress") return;
                    activeLane.markFirstToken();
                    const telemetry =
                      input.ports.live.childTelemetry.get(input.job.id);
                    if (telemetry && telemetry.firstTokenAt === null) {
                      telemetry.firstTokenAt = input.ports.now();
                    }
                  },
                },
                requestController.signal,
                wireTools,
                maxOutputTokens,
                {
                  usageOwner: input.job.run,
                  ...(attempt.toolChoice
                    ? { toolChoice: attempt.toolChoice }
                    : {}),
                  timeoutMs: streamTimeoutMs,
                  contextOwnership: "caller",
                  reasoningRepetitionScope: repetitionScope,
                  reasoningOnlyCharLimit: localProfile ? 96_000 : null,
                  ...reasoningBudget?.options,
                  ...(omitMaxTokens ? { omitMaxTokens: true } : {}),
                },
              );
            } catch (error) {
              if (requestController.signal.reason instanceof ModelLaneResourceInterruption) throw requestController.signal.reason;
              activeLane.reportFailure(error);
              if (requestController.signal.reason instanceof ModelLaneResourceInterruption) throw requestController.signal.reason;
              throw error;
            }
          },
        });
        requestController.signal.throwIfAborted();

        // An output limit is capacity evidence, not evidence that the
        // transport cannot express tools. Never parse or execute an action
        // from an incomplete response, including a partially streamed call.
        const outputTruncated = isStreamOutputLimited(wire);
        let normalized: RuntimeV2NormalizedProviderResult = outputTruncated ? {
          visibleText: wire.semanticContent ?? streamedText,
          toolCalls: [],
          usage: wire.usage,
          diagnostics: [{
            code: "output_truncated",
            message: wire.clientStopReason
              ? `Client ${wire.clientStopReason} guard ended child output before a complete response.`
              : "Child output reached its admitted token allocation before a complete response.",
            retryable: true,
          }],
        } : normalizeProviderResponseV1({
          visibleText: wire.semanticContent || streamedText,
          content: wire.actionableContent || wire.content || streamedText,
          toolCalls: wire.toolCalls,
          usage: wire.usage,
          ...(input.responseMode === "report_required" &&
              !attempt.textEnvelope &&
              input.tools.length === 1
            ? { requiredSingleTool: input.tools[0] }
            : {}),
          diagnostics: wire.protocolViolation
            ? [{
                code: wire.protocolViolation,
                message: "Child provider tool protocol mismatch",
                retryable: true,
              }]
            : [],
        });
        normalized = {
          ...normalized,
          toolCalls: normalizeRuntimeV2ChildToolCalls(
            normalized.toolCalls,
            input.tools,
            input.ports.context.runWorkspace,
          ),
        };
        if (
          !attempt.textEnvelope &&
          wire.toolCalls.length > 0 &&
          normalized.toolCalls.length > 0
        ) {
          input.ports.live.provenStructuredToolTransports.add(
            attempt.variant,
          );
        }
        const allowed = new Set(
          input.tools.map((tool) => tool.function.name),
        );
        const unexpected = normalized.toolCalls.filter(
          (call) => !allowed.has(call.name),
        );
        const visibleText = sanitizeAssistantDisplayContent(
          normalized.visibleText || "",
        ).trim();
        const actionText = (wire.actionableContent ?? wire.content ?? streamedText).trim();
        const interruptedReasoning = outputTruncated && wire.clientStopReason !== "action_char_limit" &&
          (!!wire.reasoningContent?.trim() || wire.clientStopReason === "reasoning_only_timeout" ||
            wire.clientStopReason === "reasoning_repetition" ||
            wire.clientStopReason === "reasoning_char_limit") &&
          !wire.protocolViolation &&
          !wire.toolCalls.length && !wire.protocolActualToolCalls?.length &&
          wire.streamDiagnostics?.firstToolElapsedMs == null;
        const reasoningOnly = interruptedReasoning && !visibleText && !actionText;
        // A native read-only child can run out of space just after it starts
        // writing prose. Discard all fragments and retry from complete evidence
        // under the same one-shot guard. Never replay an unfinished tool action.
        const reviewTextTruncated = interruptedReasoning && wire.finishReason === "length" &&
          !wire.clientStopReason && !attempt.textEnvelope &&
          input.job.accessMode !== "write" && !!visibleText && actionText === visibleText &&
          !hasRuntimeV2ToolMarkup(actionText);
        if (outputTruncated) {
          input.ports.logStoreEvent("runtime_v2_subagent_output_truncated", {
            turnId: input.job.run.turnId,
            runId: input.job.run.runId,
            parentRunId: input.job.parentRunId,
            jobId: input.job.id,
            transport: attempt.variant,
            finishReason: wire.finishReason || null,
            clientStopReason: wire.clientStopReason || null,
            stopSource: wire.clientStopReason ? "client_guard" : "provider",
            maxOutputTokens: omitMaxTokens ? null : maxOutputTokens,
            providerManagedOutput: omitMaxTokens,
            visibleTextChars: visibleText.length,
            reasoningChars: wire.streamDiagnostics?.reasoningChars ?? wire.reasoningContent?.length ?? 0,
            ...(wire.reasoningRepetition && { reasoningRepetition: wire.reasoningRepetition }),
            reasoningOnly,
            reviewTextTruncated,
            partialToolCalls: wire.toolCalls.length,
          });
        }
        if (
          !outputTruncated &&
          input.responseMode === "report_required" &&
          normalized.toolCalls.length === 0
        ) {
          throw new RuntimeV2ProviderProtocolError(
            "required_tool_missing",
            "child_report_submission_missing",
          );
        }
        if (
          !outputTruncated &&
          input.responseMode === "report_required" &&
          normalized.toolCalls.length !== 1
        ) {
          throw new RuntimeV2ProviderProtocolError(
            "tool_surface_rejected",
            "child_report_submission_cardinality_invalid",
          );
        }
        if (
          !outputTruncated && (
            unexpected.length > 0 ||
            normalized.diagnostics.some((diagnostic) => diagnostic.retryable)
          )
        ) {
          throw new RuntimeV2ProviderProtocolError(
            unexpected.length > 0
              ? "tool_surface_rejected"
              : "tool_arguments_rejected",
            unexpected.length > 0
              ? `child_tool_surface_rejected:${
                  unexpected.map((call) => call.name).join(",")
                }`
              : "child_protocol_diagnostic",
          );
        }
        input.ports.logStoreEvent("runtime_v2_subagent_provider_result", {
          turnId: input.job.run.turnId,
          runId: input.job.run.runId,
          jobId: input.job.id,
          transport: attempt.variant,
          ...(settings.localReasoningMode && { localReasoningMode: settings.localReasoningMode }),
          ...(!tier2DisableReasoning && (effectiveEffort || settings.localReasoningEffort)
            ? { localReasoningEffort: effectiveEffort ?? settings.localReasoningEffort }
            : {}),
          ...(settings.reasoningRequest && { reasoningRequest: disableReasoning ? "off" : settings.reasoningRequest }),
          ...(childThinkingBudgetTokens ? { thinkingBudgetTokens: childThinkingBudgetTokens } : {}),
          toolName: normalized.toolCalls[0]?.name || null,
          toolNames: normalized.toolCalls.map((call) => call.name),
          concluded: normalized.toolCalls.length === 0 && normalized.diagnostics.length === 0,
          finishReason: wire.finishReason || null,
          clientStopReason: wire.clientStopReason || null,
          stopSource: wire.clientStopReason ? "client_guard" : outputTruncated ? "provider" : null,
          maxOutputTokens: omitMaxTokens ? null : maxOutputTokens,
          providerManagedOutput: omitMaxTokens,
          visibleTextChars: visibleText.length,
          reasoningChars: wire.streamDiagnostics?.reasoningChars ?? wire.reasoningContent?.length ?? 0,
          ...(wire.reasoningRepetition && { reasoningRepetition: wire.reasoningRepetition }),
          diagnosticCodes: normalized.diagnostics.map((item) => item.code),
        });
        const toolCalls = scopeRuntimeV2ProviderToolCallIds(
          normalized.toolCalls,
          () => input.ports.nextId("subagent-tool-call"),
        );
        const replay = !attempt.textEnvelope && !outputTruncated && !wire.protocolViolation
          ? wire.providerAssistantReplay : undefined;
        const providerToolCallIds = mapProviderToolCallIds(replay, wire.toolCalls, toolCalls);
        const reasoningRecoveryLimitMs = reasoningOnly ? reasoningBudget?.recoveryMs() : undefined;
        const privateStall = wire.clientStopReason === "reasoning_repetition" || wire.clientStopReason === "reasoning_only_timeout";
        const canRecoverOutput = (reasoningOnly || reviewTextTruncated) && reasoningRecoveryLimitMs !== 0 &&
          input.responseMode === "action_or_final" && !input.retryWithoutReasoning &&
          (!privateStall || claimReasoningRecovery(repetitionScope));
        const outputRecoveryMode: RuntimeV2ChildOutputRecoveryMode =
          reasoningOnly && wire.clientStopReason === "reasoning_only_timeout" && recovery.retryEffort
            ? "lower_reasoning_effort"
            : canRecoverOutput && !recovery.manual && settings.reasoningRequest === "auto" &&
                (wire.clientStopReason !== "reasoning_repetition" || recovery.enabled) &&
                deriveProviderAdapterCapabilities(settings).reasoningToggle
              ? "disable_reasoning" : "bounded_feedback";
        const canTier2ReasoningOffFallback = Boolean(
          input.retryWithoutReasoning &&
          input.outputRecoveryMode === "lower_reasoning_effort" &&
          reasoningOnly &&
          wire.clientStopReason === "reasoning_only_timeout" &&
          recovery.manual &&
          allowEffortFallback &&
          deriveProviderAdapterCapabilities(settings).reasoningToggle &&
          !attempt.textEnvelope &&
          input.responseMode === "action_or_final",
        );
        return {
          ...normalized,
          visibleText: outputTruncated ? "" : visibleText,
          toolCalls,
          ...(canRecoverOutput ? {
            retryWithoutReasoning: attempt,
            reasoningRecoveryLimitMs,
            outputRecoveryMode,
            ...(reasoningOnly ? { reasoningOnlyTruncation: true } : {}),
          } : {}),
          ...(canTier2ReasoningOffFallback ? { tier2ReasoningOffFallback: attempt, reasoningOnlyTruncation: true } : {}),
          ...(outputTruncated ? {
            truncationReason: wire.clientStopReason === "reasoning_only_timeout" ||
                wire.clientStopReason === "reasoning_char_limit" || wire.clientStopReason === "reasoning_repetition"
              ? wire.clientStopReason : "output_limit" as const,
          } : {}),
          ...(replay ? { providerAssistantReplay: replay } : {}),
          ...(providerToolCallIds ? { providerToolCallIds } : {}),
        };
      } catch (error) {
        if (memoryWait && (error instanceof Error ? error.message : String(error)) === RUNTIME_V2_SUBAGENT_PROVIDER_TIMEOUT_ERROR) {
          throw new ModelLaneResourceInterruption("memory", memoryWait);
        }
        throw error;
      } finally {
        output?.close();
        output = undefined;
        activity.finish();
        input.signal.removeEventListener(
          "abort",
          abortRequestFromParent,
        );
        releaseLane();
      }
    } catch (error) {
      if (isRuntimeMemoryBudgetInsufficientError(error)) {
        input.ports.logStoreEvent("runtime_v2_subagent_memory_budget_insufficient", {
          turnId: input.job.run.turnId, runId: input.job.run.runId, jobId: input.job.id,
          transport: attempt.variant, inputBudget, error: error.message,
        });
        throw error;
      }
      if (isRuntimeContextBudgetExceededError(error)) {
        input.ports.logStoreEvent("runtime_v2_subagent_context_budget_exceeded", {
          turnId: input.job.run.turnId, runId: input.job.run.runId, jobId: input.job.id,
          transport: attempt.variant, inputBudget, error: error.message,
        });
        throw error;
      }
      if (error instanceof ModelLaneResourceInterruption) {
        input.ports.logStoreEvent("runtime_v2_subagent_resource_interrupted", {
          sessionKey: input.job.run.sessionKey, turnId: input.job.run.turnId, runId: input.job.run.runId,
          jobId: input.job.id, cause: error.causeKind, reason: runtimeV2SubagentResourceReason(error.reason) ?? null,
        });
        throw error;
      }
      const errorMessage = error instanceof Error
        ? error.message
        : String(error);
      const requestFailure = classifyProviderRequestFailure(error);
      lastError = requestFailure?.kind !== "transient" &&
          !attempt.textEnvelope &&
          attempt.toolChoice === "required" &&
          isRequiredToolChoiceCompatibilityErrorMessage(errorMessage)
        ? new RuntimeV2ProviderProtocolError(
            "required_tool_missing",
            errorMessage,
          )
        : error;
      if (!isRuntimeV2ProviderProtocolError(lastError) && requestFailure?.kind === "rejected") {
        input.ports.logStoreEvent("runtime_v2_subagent_provider_request_rejected", {
          turnId: input.job.run.turnId,
          runId: input.job.run.runId,
          jobId: input.job.id,
          transport: attempt.variant,
          httpStatus: requestFailure.status,
          providerCode: requestFailure.code,
        });
        throw lastError;
      }
      const fallbackAllowed = !input.retryWithoutReasoning &&
        runtimeV2ProviderProtocolErrorAllowsTransportFallback(
          lastError,
          {
            activeTransportProven:
              input.ports.live.provenStructuredToolTransports.has(
                attempt.variant,
              ),
          },
        );
      input.ports.logStoreEvent(
        isRuntimeV2ProviderProtocolError(lastError)
          ? "runtime_v2_subagent_protocol_drift"
          : "runtime_v2_subagent_transport_failed",
        {
          turnId: input.job.run.turnId,
          runId: input.job.run.runId,
          jobId: input.job.id,
          transport: attempt.variant,
          error: lastError instanceof Error
            ? lastError.message
            : String(lastError),
          transportFallbackAllowed: fallbackAllowed,
        },
      );
      if (!fallbackAllowed) break;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Runtime child provider transports exhausted.");
}
