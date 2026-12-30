import type { AgentMessage } from "../../lib/agentMessages";
import { capsuleStreamObserver, type beginCapsuleModelActivity } from "../../lib/capsuleLiveActivity";
import { acquireModelLane } from "../../lib/modelLaneCoordinator";
import { isRequiredToolChoiceCompatibilityErrorMessage } from "../../lib/providerCompatibility";
import { classifyProviderRequestFailure } from "../../lib/providerRequestFailure";
import { isUnsupportedJsonSchemaResponseFormat } from "../../lib/streamResponseFormat";
import { RUNTIME_V2_LIFECYCLE_DEADLINE_CODE } from "../../lib/runtime/lifecycle";
import type { OpenAiToolChoice, StreamRequestOptions, StreamResult, StreamSettings } from "../../lib/streaming";
import { streamChatCompletion } from "../../lib/streaming";
import type { ToolDefinition } from "../../lib/toolSchemas";
import { withRuntimeV2HardDeadline, withRuntimeV2ProgressDeadline } from "./hardDeadline";
import type { PlanProviderTransport } from "./planModelProtocol";
import type { ProviderContextAudit } from "../../lib/providerContextAudit";
import { isPromptPrefillComplete } from "./executionProviderStream";

export interface PlanProviderStreamMetrics {
  readonly streamedText: string;
  readonly dispatchCount: number;
  readonly dispatchedAt: number;
  readonly firstTransportMs: number | null;
  readonly firstPromptProgressMs: number | null;
  readonly firstDecodedMs: number | null;
  readonly streamId?: string;
  readonly promptProgress?: { processedTokens?: number; totalTokens?: number; cachedTokens?: number };
  readonly requestTimedOut: boolean;
  readonly lifecycleTimedOut: boolean;
}

/** Executes one bounded Plan provider stream inside the shared model lane. */
export async function executePlanProviderStream(input: {
  readonly config: any;
  readonly contextLimit?: number;
  readonly requestTokenBudget: number;
  readonly parentRunId: string;
  readonly runId: string;
  readonly turnId: string;
  readonly sessionKey: string;
  readonly requestId: string;
  readonly requestTrace: Record<string, unknown>;
  readonly deadlineAt: number;
  readonly requestTimeoutMs: number;
  readonly requestAbort: AbortController;
  readonly activity: ReturnType<typeof beginCapsuleModelActivity>;
  readonly requestMessages: AgentMessage[];
  readonly requestSettings: StreamSettings;
  readonly offeredTools: ToolDefinition[];
  readonly contextAudit?: ProviderContextAudit;
  readonly maxOutputTokens?: number;
  readonly toolChoice?: OpenAiToolChoice;
  readonly responseFormat?: Readonly<Record<string, unknown>>;
  readonly jsonObjectFallbackInstruction?: string;
  readonly reasoningOnlyTimeoutMs?: number;
  readonly resolveReasoningOnlyTimeoutMs?: () => number;
  readonly transport: PlanProviderTransport;
  readonly allowPublicText: boolean;
  readonly showLocalReasoningDetails?: () => boolean;
  readonly onPublicText?: (text: string) => void;
  readonly logStoreEvent: (event: string, data?: Record<string, unknown>) => void;
}): Promise<{ readonly result: StreamResult; readonly metrics: PlanProviderStreamMetrics }> {
  let streamedText = "";
  let dispatchCount = 0;
  let dispatchedAt = 0;
  let firstTransportMs: number | null = null;
  let firstPromptProgressMs: number | null = null;
  let firstDecodedMs: number | null = null;
  let streamId: string | undefined;
  let promptProgress: { processedTokens?: number; totalTokens?: number; cachedTokens?: number } | undefined;
  let requestTimedOut = false;
  let lifecycleTimedOut = false;
  const lifecycleTimeoutMs = Math.max(1, input.deadlineAt - Date.now());
  try {
    const result = await withRuntimeV2HardDeadline({
      timeoutMs: lifecycleTimeoutMs,
      timeoutError: RUNTIME_V2_LIFECYCLE_DEADLINE_CODE,
      onTimeout: () => {
        lifecycleTimedOut = true;
        input.requestAbort.abort("runtime_v2_plan_lifecycle_deadline");
      },
      task: async () => {
        input.activity.acquiringLane();
        const laneStartedAt = Date.now();
        const lane = await acquireModelLane({
          config: input.config,
          contextLimit: input.contextLimit,
          requestTokenBudget: input.requestTokenBudget,
          agentKind: "parent",
          parentRunId: input.parentRunId,
          signal: input.requestAbort.signal,
          onDebugEvent: (event, data) => input.logStoreEvent(event, {
            ...input.requestTrace,
            ...data,
          }),
        });
        const laneWaitMs = Math.max(0, Date.now() - laneStartedAt);
        if (input.requestAbort.signal.aborted) {
          lane.release();
          throw new Error(lifecycleTimedOut
            ? "RUNTIME_V2_PLAN_PROVIDER_REQUEST_TIMEOUT"
            : "Aborted");
        }
        lane.setPressureHandler((error) => input.requestAbort.abort(error));
        try {
          input.activity.preparing();
          return await withRuntimeV2ProgressDeadline({
            timeoutMs: input.requestTimeoutMs,
            timeoutError: "RUNTIME_V2_PLAN_PROVIDER_REQUEST_TIMEOUT",
            onTimeout: () => {
              requestTimedOut = true;
              input.requestAbort.abort("runtime_v2_plan_provider_request_timeout");
            },
            task: async ({ markProgress }) => {
              const downgradedStreamOptions: Pick<
                StreamRequestOptions,
                | "includeStreamUsage"
                | "includePromptProgress"
                | "includeThinkingControl"
                | "includeAssistantReasoningReplay"
              > = {};
              const observer = capsuleStreamObserver(input.activity, input.showLocalReasoningDetails);
              const dispatch = (
                toolChoice: OpenAiToolChoice | undefined,
                responseFormat: Readonly<Record<string, unknown>> | undefined,
                requestMessages: AgentMessage[],
              ) => streamChatCompletion(
                requestMessages,
                input.requestSettings,
                {
                  ...observer,
                  contextAudit: input.contextAudit && (dispatchCount
                    ? { ...input.contextAudit, attempt: "transport_retry", disposition: "retry", compacted: false }
                    : { ...input.contextAudit, laneWaitMs, attempt: "initial" }),
                  onToken: (token) => {
                    lane.markFirstToken();
                    streamedText += token;
                  },
                  ...(input.allowPublicText && input.onPublicText
                    ? { onPublicText: input.onPublicText }
                    : {}),
                  onDone: () => undefined,
                  onError: () => undefined,
                  onRequestDispatched: () => {
                    const dispatch = ++dispatchCount;
                    dispatchedAt = Date.now();
                    firstTransportMs = firstPromptProgressMs = firstDecodedMs = null;
                    streamId = undefined;
                    promptProgress = undefined;
                    streamedText = "";
                    input.logStoreEvent("runtime_v2_provider_request_timing", {
                      ...input.requestTrace,
                      stage: "dispatched",
                      attempt: dispatch === 1 ? "initial" : "transport_retry",
                      dispatchCount: dispatch,
                    });
                    const onDecodedOutput = observer.onRequestDispatched();
                    return () => {
                      if (dispatchCount !== dispatch) return;
                      firstDecodedMs ??= Date.now() - dispatchedAt;
                      onDecodedOutput();
                    };
                  },
                  onLifecycle: (event) => {
                    if (event.streamId) streamId = event.streamId;
                    if (event.phase === "first_chunk") {
                      firstTransportMs = event.elapsedMs ?? (dispatchedAt ? Date.now() - dispatchedAt : null);
                    }
                    if (
                      event.phase === "first_chunk" ||
                      event.phase === "chunk_progress" ||
                      event.phase === "no_chunk_progress_warning"
                    ) {
                      input.activity.reportTransportActivity?.(event.phase);
                    }
                    if (event.phase === "first_chunk" || event.phase === "chunk_progress") {
                      markProgress();
                    }
                    if (event.phase === "prompt_progress") {
                      firstPromptProgressMs ??= event.elapsedMs ?? (dispatchedAt ? Date.now() - dispatchedAt : null);
                      promptProgress = {
                        processedTokens: event.processedTokens,
                        totalTokens: event.totalTokens,
                        cachedTokens: event.cachedTokens,
                      };
                      input.activity.reportPromptProgress({ ...promptProgress, percent: event.percent });
                      if (isPromptPrefillComplete(event)) lane.markFirstToken();
                      markProgress();
                    }
                    if (event.phase === "model_progress") {
                      firstDecodedMs ??= event.elapsedMs ?? (dispatchedAt ? Date.now() - dispatchedAt : null);
                      lane.markFirstToken();
                    }
                    if (event.phase === "optional_field_downgraded") {
                      if (event.status === "stream_usage") downgradedStreamOptions.includeStreamUsage = false;
                      if (event.status === "prompt_progress") downgradedStreamOptions.includePromptProgress = false;
                      if (event.status === "thinking_control") downgradedStreamOptions.includeThinkingControl = false;
                      if (event.status === "assistant_reasoning_replay") downgradedStreamOptions.includeAssistantReasoningReplay = false;
                    }
                    if (event.phase === "response_format_downgraded") {
                      input.logStoreEvent("runtime_v2_plan_provider_response_format_downgraded", {
                        turnId: input.turnId,
                        runId: input.runId,
                        requestId: input.requestId,
                        transport: input.transport,
                        reason: event.status,
                      });
                    }
                  },
                },
                input.requestAbort.signal,
                input.offeredTools,
                input.maxOutputTokens,
                {
                  usageOwner: { sessionKey: input.sessionKey, turnId: input.turnId },
                  ...downgradedStreamOptions,
                  ...(toolChoice ? { toolChoice } : {}),
                  responseFormat,
                  timeoutMs: input.requestTimeoutMs,
                  contextOwnership: "caller",
                  reasoningOnlyTimeoutMs: input.resolveReasoningOnlyTimeoutMs?.() ?? input.reasoningOnlyTimeoutMs,
                  ...(input.resolveReasoningOnlyTimeoutMs && {
                    resolveReasoningOnlyTimeoutMs: input.resolveReasoningOnlyTimeoutMs,
                    // The request and lifecycle guards above remain active.
                    // Do not treat renewable inactivity as a total time limit.
                    bufferedToolTimeoutMs: Math.max(1, Math.min(600_000, input.deadlineAt - Date.now())),
                  }),
                },
              );
              try {
                return await dispatch(input.toolChoice, input.responseFormat, input.requestMessages);
              } catch (error) {
                const failure = classifyProviderRequestFailure(error);
                const status = failure?.status;
                const errMsg = error instanceof Error ? error.message : String(error);
                if (
                  failure?.kind !== "rejected" ||
                  input.requestAbort.signal.aborted ||
                  firstTransportMs !== null ||
                  firstDecodedMs !== null ||
                  streamedText.length > 0 ||
                  (status !== 400 && status !== 422)
                ) {
                  throw error;
                }
                if (
                  (input.toolChoice === "required" || typeof input.toolChoice === "object") &&
                  input.offeredTools.length > 0 &&
                  isRequiredToolChoiceCompatibilityErrorMessage(errMsg)
                ) {
                  return dispatch("auto", input.responseFormat, input.requestMessages);
                }
                if (
                  input.transport === "structured_response" &&
                  input.responseFormat?.type === "json_schema" &&
                  input.jsonObjectFallbackInstruction &&
                  isUnsupportedJsonSchemaResponseFormat(errMsg)
                ) {
                  input.logStoreEvent("runtime_v2_plan_provider_response_format_downgraded", {
                    turnId: input.turnId,
                    runId: input.runId,
                    requestId: input.requestId,
                    transport: input.transport,
                    reason: "json_schema_to_json_object",
                  });
                  return dispatch(
                    input.toolChoice,
                    { type: "json_object" },
                    [...input.requestMessages, { role: "system", content: input.jsonObjectFallbackInstruction }],
                  );
                }
                throw error;
              }
            },
          });
        } catch (error) {
          lane.reportFailure(error);
          throw error;
        } finally {
          lane.setPressureHandler(undefined);
          lane.release();
        }
      },
    });
    return {
      result,
      metrics: {
        streamedText,
        dispatchCount,
        dispatchedAt,
        firstTransportMs,
        firstPromptProgressMs,
        firstDecodedMs,
        streamId,
        promptProgress,
        requestTimedOut,
        lifecycleTimedOut,
      },
    };
  } catch (error) {
    throw Object.assign(
      error instanceof Error ? error : new Error(String(error || "")),
      {
        planStreamMetrics: {
          streamedText,
          dispatchCount,
          dispatchedAt,
          firstTransportMs,
          firstPromptProgressMs,
          firstDecodedMs,
          streamId,
          promptProgress,
          requestTimedOut,
          lifecycleTimedOut,
        } satisfies PlanProviderStreamMetrics,
      },
    );
  }
}
