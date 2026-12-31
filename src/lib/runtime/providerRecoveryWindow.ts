import type { TurnAggregateV1 } from "./aggregate";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import type { RuntimeV2Command } from "./contracts";
import type { RuntimeV2Event } from "./events";
import { runtimeV2NovelExecutionObservationSequences } from "./executionObservationProgress";
import { isRuntimeV2ProviderAnswerHandoff, runtimeV2ProviderAnswerText } from "./providerAnswer";
import type {
  RuntimeV2ProviderRecoveryPressure,
  RuntimeV2ProviderRecoveryWindow,
} from "./providerRecovery";
import { deriveReadOnlyRecoveryWindow } from "./readOnlyProgress";
import { turnPermissionWaitMs } from "./turnTiming";
import { deferredWaitResponses } from "./subagentProgress";
import { UPDATE_RUNTIME_V2_TASKS_TOOL_NAME } from "./turnTaskReceipt";
import { hasRuntimeV2ValidationVerdict } from "./validationAttempt";

function providerRequestCommandKeys(
  events: readonly RuntimeV2Event[],
): ReadonlySet<string> {
  return new Set(events.flatMap((event) =>
    event.type === "command.scheduled" &&
      event.command.kind === "request_model"
      ? [event.command.idempotencyKey]
      : []
  ));
}

function providerRequestModesByCommandKey(
  events: readonly RuntimeV2Event[],
): ReadonlyMap<string, string> {
  return new Map(events.flatMap((event) =>
    event.type === "command.scheduled" &&
      event.command.kind === "request_model"
      ? [[
          event.command.idempotencyKey,
          String(event.command.payload.mode || "").trim(),
        ] as const]
      : []
  ));
}

function providerToolCallProgress(
  events: readonly RuntimeV2Event[],
  novelSequences: ReadonlySet<number>,
) {
  const calls = new Map<string, RuntimeV2Command>();
  const outcomes = new Map<string, "progress" | "checklist_updated" | "tool_execution_failed" | "non_novel_evidence">();
  let latestProgress = -1;
  let progressAtRequest = -1;
  let reportedThrough = -1;
  for (const event of events) {
    if (event.type === "run.started" || event.type === "run.resumed") reportedThrough = event.sequence;
    if (novelSequences.has(event.sequence)) latestProgress = event.sequence;
    if (event.type === "command.scheduled") {
      // A checklist can reflect evidence available at the decision, never
      // a result from another call proposed in that same batch.
      if (event.command.kind === "request_model") progressAtRequest = latestProgress;
      if (event.command.payload.toolCallId) calls.set(event.command.idempotencyKey, event.command);
      continue;
    }
    if (event.type !== "tool.completed" && event.type !== "validation.completed") continue;
    const command = calls.get(event.idempotencyKey);
    const id = String(command?.payload.toolCallId || "").trim();
    if (!id || outcomes.get(id) === "progress") continue;
    if (command?.kind === "execute_tool" && command.payload.toolName === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME &&
        event.type === "tool.completed" && event.status === "succeeded" && event.receiptOrigin !== "replayed" &&
        progressAtRequest > reportedThrough) {
      reportedThrough = progressAtRequest;
      outcomes.set(id, "checklist_updated");
      continue;
    }
    const settled = event.type === "tool.completed" ? event.status === "succeeded" : hasRuntimeV2ValidationVerdict(event);
    outcomes.set(id, novelSequences.has(event.sequence) ? "progress"
      : settled ? "non_novel_evidence" : "tool_execution_failed");
  }
  return outcomes;
}

/** The recovery counter alone cannot distinguish a repeated draft from
 * useful new text. Cross only scheduling and presentation bookkeeping. */
function repeatedWithheldReply(state: TurnAggregateV1): boolean {
  if (!state.run) return false;
  let previous: string | undefined;
  let reason: string | undefined;
  for (let i = state.events.length - 1; i >= 0; i--) {
    const event = state.events[i]!;
    if (!("run" in event) || !isSameCanonicalRunIdentity(state.run.identity, event.run)) return false;
    if (event.type === "command.scheduled" && event.command.kind === "request_model" ||
        event.type === "soft_signal.observed" || event.type === "projection.published" && event.audience !== "final" ||
        isRuntimeV2ProviderAnswerHandoff(event, state.events)) continue;
    if (event.type !== "provider.responded") return false;
    const result = event.result;
    const text = result.visibleText?.trim();
    if (!text || !result.withheldReason || result.toolCalls.length || result.diagnostics.length || result.actionReceipts?.length) return false;
    if (previous) return text === previous && reason === result.withheldReason;
    previous = text;
    reason = result.withheldReason;
  }
  return false;
}

/**
 * Derive one bounded recovery fact from the canonical ledger. The count is not
 * a completion or authorization rule: it selects a materially different next
 * decision prompt while the task remains open.
 */
export function deriveRuntimeV2ProviderRecoveryWindow(
  state: TurnAggregateV1,
): RuntimeV2ProviderRecoveryWindow | null {
  if (state.strategy === "chat" || state.strategy === "analyze") return deriveReadOnlyRecoveryWindow(state);
  if (state.pendingToolCalls.length > 0) return null;
  const providerRequestKeys = providerRequestCommandKeys(state.events);
  const providerRequestModes = providerRequestModesByCommandKey(state.events);
  let occurrence = 0;
  let latestReason: RuntimeV2ProviderRecoveryPressure["reason"] | null = null;
  let startedAt = 0;
  const novelSequences = runtimeV2NovelExecutionObservationSequences(state);
  const toolCallProgress = providerToolCallProgress(state.events, novelSequences);
  const deferred = deferredWaitResponses(state.events);

  for (let index = state.events.length - 1; index >= 0; index -= 1) {
    const event = state.events[index]!;
    if (event.type === "provider.responded") {
      if (deferred.has(event.sequence)) continue;
      const requestMode = providerRequestModes.get(event.idempotencyKey) || "";
      const executableProgressRequired =
        requestMode === "execute" || requestMode === "validate";
      const repeated = event.result.diagnostics.some((diagnostic) =>
        diagnostic.code === "repeated_action_rejected"
      );
      const outcomes = event.result.toolCalls.map(call => toolCallProgress.get(call.id));
      // Recording new work in a standalone checklist neither adds to the
      // recovery window nor clears a prior failure or its stall deadline.
      if (executableProgressRequired && outcomes.length === 1 && outcomes[0] === "checklist_updated" &&
          !event.result.diagnostics.length && !event.result.actionReceipts?.length) continue;
      const noProgress = outcomes.length > 0 && outcomes.every(outcome => outcome && outcome !== "progress");
      const answerText = runtimeV2ProviderAnswerText(state, event);
      const nonActionable =
        (event.result.toolCalls.length === 0 || noProgress) &&
        (
          executableProgressRequired ||
          !answerText
        );
      if (!nonActionable) break;
      occurrence += 1;
      startedAt = event.at;
      if (!latestReason) {
        latestReason = repeated
          ? "repeated_action_rejected"
          : noProgress
            ? outcomes.includes("tool_execution_failed") ? "tool_execution_failed" : "non_novel_evidence"
            : event.result.diagnostics.length > 0
              ? "provider_response_rejected"
              : answerText
                ? "non_actionable_response"
                : "empty_response";
      }
      continue;
    }
    if (
      event.type === "command.completed" &&
      event.status === "failed" &&
      providerRequestKeys.has(event.idempotencyKey)
    ) {
      occurrence += 1;
      startedAt = event.at;
      latestReason ||= event.failureReasonCode === "output_truncated"
        ? "output_truncated"
        : "provider_request_failed";
      continue;
    }
    if (event.type === "tool.completed" || event.type === "validation.completed") {
      if (novelSequences.has(event.sequence)) break;
      continue;
    }
    if (
      (event.type === "observation.recorded" && novelSequences.has(event.sequence)) ||
      event.type === "work_plan.sealed" ||
      event.type === "work_plan.approved" ||
      event.type === "work_plan.invalidated" ||
      (event.type === "subagent.completed" && novelSequences.has(event.sequence)) ||
      (event.type === "subagent.handoff_applied" && !isRuntimeV2ProviderAnswerHandoff(event, state.events)) ||
      event.type === "run.started" || event.type === "run.resumed"
    ) {
      break;
    }
  }

  if (!latestReason || occurrence === 0) return null;
  let waitStart: number | null = null;
  // OS prompts occur during execution, after any in-app approval. They
  // consume no recovery time and cannot reset the failed action count.
  let waited = turnPermissionWaitMs(state, state.updatedAt, [], startedAt);
  for (const event of state.events) {
    if (event.at < startedAt) continue;
    if (event.type === "run.wait_started") waitStart ??= event.at;
    if (event.type === "run.wait_ended" && waitStart !== null) { waited += event.at - waitStart; waitStart = null; }
  }
  if (waitStart !== null) waited += state.updatedAt - waitStart;
  return {
    startedAt: startedAt + waited,
    pressure: {
      schemaVersion: "runtime-v2-provider-recovery.v1",
      reason: latestReason,
      occurrence,
      ...(latestReason === "non_actionable_response" && occurrence >= 2 && repeatedWithheldReply(state)
        ? { repeatedWithheldReply: true as const } : {}),
      stage: occurrence === 1
        ? "reconsider"
        : occurrence === 2
          ? "reframe"
          : "alternative",
    },
  };
}

export function deriveRuntimeV2ProviderRecoveryPressure(
  state: TurnAggregateV1,
): RuntimeV2ProviderRecoveryPressure | null {
  return deriveRuntimeV2ProviderRecoveryWindow(state)?.pressure || null;
}
