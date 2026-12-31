import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import type { TurnAggregateV1 } from "../../lib/runtime/aggregate";
import { capsuleStreamObserver, type beginCapsuleModelActivity } from "../../lib/capsuleLiveActivity";
import type { AgentMessage } from "../../lib/agentMessages";
import { shouldPublishPublicCommentary } from "../../lib/languageContract";
import type { RuntimeContextBudget } from "../../lib/runtimeContextBudget";
import { hasRuntimeV2ToolMarkup } from "../../lib/runtime";
import type { streamChatCompletion } from "../../lib/streaming";
import type { ToolDefinition } from "../../lib/toolSchemas";
import {
  aggregateForCurrentTurn,
  materializedRuntimeV2SourceCoverage,
  type RuntimeV2ExecutionPortsInput,
  type RuntimeV2LiveExecutionState,
} from "./executionContext";
import { collectOutboundRejectedActionIdentities } from "./executionProviderFeedback";
import { visibleRuntimeV2CharacterReplays } from "./executionProviderSourceCoverage";
import { runtimeV2TranscriptSkillGuidanceWindows } from "./executionProviderSkillTranscript";
import { boundReadOnlyHistory } from "./readOnlyHistory";
import type { ProviderContextAudit } from "../../lib/providerContextAudit";

export function isPromptPrefillComplete(event: {
  readonly processedTokens?: number;
  readonly totalTokens?: number;
  readonly percent?: number;
}): boolean {
  return (
    (typeof event.totalTokens === "number" &&
      event.totalTokens > 0 &&
      typeof event.processedTokens === "number" &&
      event.processedTokens >= event.totalTokens) ||
    (typeof event.percent === "number" && event.percent >= 100)
  );
}

/** Hide a replay of the pending draft while keeping genuinely new progress
 * visible. This changes only the ephemeral display, never the wire transcript. */
export function heldDraft(aggregate?: TurnAggregateV1 | null) {
  if (!aggregate?.run) return;
  for (let index = aggregate.events.length - 1; index >= 0; index--) {
    const event = aggregate.events[index];
    if (event.type !== "provider.responded") continue;
    if (!event.result.withheldReason || !isSameCanonicalRunIdentity(aggregate.run.identity, event.run)) return;
    return event.result.visibleText?.trim();
  }
}

export function freshPublicText(text: string, withheld?: string) {
  if (!withheld) return text;
  const normalized = text.trimStart();
  if (withheld.startsWith(normalized)) return "";
  return normalized.startsWith(withheld) ? normalized.slice(withheld.length).trimStart() : text;
}

export function createRuntimeV2WireCallbacks(input: {
  lane: { markFirstToken: () => void };
  activity: ReturnType<typeof beginCapsuleModelActivity>;
  logRequestTiming: (stage: string, data?: Record<string, unknown>) => void;
  appendStreamedText: (token: string) => void;
  onResponseStarted?: () => void;
  onDispatch?: () => void;
  contextAudit?: ProviderContextAudit;
  retryDisposition?: () => string | null | undefined;
  allowPublicText?: boolean;
  localReasoning?: boolean;
  showLocalReasoningDetails?: () => boolean;
  withheldDraft?: string;
  phaseLanguage?: "zh" | "en";
}) {
  return (
    attempt: "initial" | "reasoning_retry" | "input_retry",
  ): Parameters<typeof streamChatCompletion>[2] => {
    let dispatchAt = 0;
    let dispatchCount = 0;
    let modelProgressSeen = false;
    let publicTextSeen = false;
    const onModelProgress = () => {
      input.onResponseStarted?.();
      input.lane.markFirstToken();
      if (modelProgressSeen) return;
      modelProgressSeen = true;
      input.logRequestTiming("first_model_progress", {
        attempt,
        dispatchCount,
        elapsedMs: dispatchAt ? Date.now() - dispatchAt : null,
      });
    };
    const retryDisposition = attempt === "reasoning_retry" ? input.retryDisposition?.() : undefined;
    const observer = capsuleStreamObserver(input.activity, input.localReasoning ? input.showLocalReasoningDetails : undefined);
    return {
      ...observer,
      contextAudit: input.contextAudit && {
        ...input.contextAudit, attempt,
        ...(attempt === "reasoning_retry" && { laneWaitMs: undefined,
          compacted: retryDisposition?.startsWith("compacted_") === true, disposition: retryDisposition ?? "retry" }),
      },
      onToken: (token) => {
        onModelProgress();
        input.appendStreamedText(token);
      },
      ...(input.allowPublicText
        ? {
            onPublicText: (text: string) => {
              if (text) input.onResponseStarted?.();
              const fresh = freshPublicText(text, input.withheldDraft);
              const publicText = !hasRuntimeV2ToolMarkup(text) &&
                (!input.phaseLanguage || shouldPublishPublicCommentary(fresh, input.phaseLanguage).allow)
                ? fresh : "";
              input.activity.reportPublicCommentary(publicText);
              if (!publicTextSeen && publicText.trim()) {
                publicTextSeen = true;
                input.logRequestTiming("first_public_text", {
                  attempt,
                  dispatchCount,
                  elapsedMs: dispatchAt ? Date.now() - dispatchAt : null,
                });
              }
            },
          }
        : {}),
      onDone: () => undefined,
      onError: () => undefined,
      onRequestDispatched() {
        dispatchAt = Date.now();
        dispatchCount += 1;
        input.onDispatch?.();
        modelProgressSeen = false;
        publicTextSeen = false;
        input.logRequestTiming("dispatched", { attempt, dispatchCount });
        return observer.onRequestDispatched();
      },
      onLifecycle(event) {
        if (event.phase === "prompt_progress") {
          input.activity.reportPromptProgress({
            processedTokens: event.processedTokens,
            totalTokens: event.totalTokens,
            cachedTokens: event.cachedTokens,
            percent: event.percent,
          });
          if (isPromptPrefillComplete(event)) input.lane.markFirstToken();
        }
        if (event.phase === "model_progress") onModelProgress();
        if (
          event.phase === "first_chunk" ||
          event.phase === "chunk_progress" ||
          event.phase === "no_chunk_progress_warning"
        ) {
          input.activity.reportTransportActivity?.(event.phase);
        }
        if (event.phase === "first_chunk") {
          input.onResponseStarted?.();
          input.logRequestTiming("first_chunk", {
            attempt,
            dispatchCount,
            streamId: event.streamId,
            elapsedMs: event.elapsedMs,
          });
        }
      },
    };
  };
}

export function createRuntimeV2RetryMessageRebuilder(input: {
  live: RuntimeV2LiveExecutionState;
  ports: RuntimeV2ExecutionPortsInput;
  initialMessages: any[];
  canonicalDecisionConversation: any[];
  initialLiveMessageCount: number;
  readOnly: boolean;
  budget: RuntimeContextBudget | null | undefined;
  maxOutputTokens: number;
  providerTools: ToolDefinition[];
  providerEffectFacts: ReturnType<typeof import("./executionContext").deriveRuntimeV2ProviderEffectFacts>;
  assembleExecuteRequest: (conversation: any[]) => { messages: any[]; coverage: any } | null;
  projectMessages?: (messages: AgentMessage[]) => AgentMessage[];
  measureMessages?: (messages: AgentMessage[]) => number;
}) {
  let currentRequestMessages = input.initialMessages;
  return (retryHistoryStart: number) => {
    const unboundedRecoveryMessages = [
      ...currentRequestMessages,
      ...input.live.messages.slice(retryHistoryStart),
    ];
    const recoveredExecuteRequest = input.readOnly
      ? null
      : input.assembleExecuteRequest([
          ...input.canonicalDecisionConversation,
          ...input.live.messages.slice(input.initialLiveMessageCount),
        ]);
    const preparedMessages = recoveredExecuteRequest?.messages || (input.budget
        ? boundReadOnlyHistory(unboundedRecoveryMessages, {
            contextLimit: input.budget.contextLimit,
            reservedOutputTokens: input.maxOutputTokens,
            tools: input.providerTools,
            measureMessages: input.measureMessages,
            preserveUserMessages: unboundedRecoveryMessages.some(
              (message) => "runtimeGuidanceId" in message && !!message.runtimeGuidanceId,
            ),
            ...(input.live.readOnlyCompaction ? { stickyState: input.live.readOnlyCompaction } : {}),
          })
        : unboundedRecoveryMessages);
    const recoveryMessages = recoveredExecuteRequest ? preparedMessages : input.projectMessages?.(preparedMessages) || preparedMessages;
    currentRequestMessages = preparedMessages;
    input.live.latestProviderRequestSourceCoverage =
      recoveredExecuteRequest?.coverage ||
      materializedRuntimeV2SourceCoverage(
        recoveryMessages,
        input.ports.context.runWorkspace || "",
        input.providerEffectFacts,
      );
    input.live.latestProviderRequestSkillGuidanceWindows =
      runtimeV2TranscriptSkillGuidanceWindows(recoveryMessages).map(
        ({ documentKey, version, returnedRange, readTarget }) => ({
          documentKey,
          version,
          returnedRange,
          readTarget,
        }),
      );
    input.live.latestProviderRequestCharacterPages = visibleRuntimeV2CharacterReplays(recoveryMessages, input.providerEffectFacts);
    input.live.latestProviderRequestRejectedIdentities = collectOutboundRejectedActionIdentities(
      recoveryMessages,
      aggregateForCurrentTurn(input.ports),
    );
    return recoveryMessages;
  };
}
