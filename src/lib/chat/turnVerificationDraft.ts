import type { TurnAggregateV1 } from "../runtime-v2/aggregate";
import { deriveRuntimeV2ExecutionContract } from "../runtime-v2/executionContract";
import { currentRuntimeV2ValidationAnswer } from "../runtime-v2/providerAnswer";
import { latestRuntimeV2ProviderConclusionText } from "../runtime-v2/completion";
import { currentCSharpPrerequisite } from "../runtime-v2/unityCompilation";
import { buildRuntimeV2FinalProjection } from "../runtime-v2/projection";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import type { ConversationTurn } from "../workflowModels";
import type { TaskBlock } from "../taskTypes";
import { parseMessageContent } from "../messageParser";
import { stripLeakedReasoning } from "../normalizedTurn";
import { sanitizeAssistantDisplayContent, sanitizeVisibleAssistantText } from "../sanitize";
import { createTerminalCredentialProjection } from "../terminalCredentialHistory";
import { redactTerminalCredentials } from "../terminalCredentials";
import { displaySkillMentions } from "../skillMentions";

/** "Finish and retain changes" adds three lifecycle events after the draft.
 * Only that exact transition, without a retry or intervening work, preserves it. */
function retainedValidationDraft(state: TurnAggregateV1) {
  const blocker = state.run?.blocker;
  if (!state.run || blocker?.decision !== "continue" || blocker.reasonCode !== "recovery_stalled" ||
      !blocker.independentWork?.includes("report_pending_validation")) return;
  const stop = state.events.findIndex(event => event.type === "run.paused" && event.blocker.requestId === blocker.requestId);
  if (stop < 0) return;
  const tail = state.events.slice(stop);
  const [pause, decision, resume, finalize] = tail;
  if (pause?.type !== "run.paused" || decision?.type !== "run.decision_recorded" || decision.choice !== "continue" ||
      decision.requestId !== blocker.requestId || resume?.type !== "run.resumed" || resume.requestId !== blocker.requestId ||
      finalize?.type !== "command.scheduled" || finalize.command.kind !== "finalize_turn" ||
      tail.some(event => "run" in event && !isSameCanonicalRunIdentity(state.run!.identity, event.run)) ||
      tail.slice(4).some(event => event.type !== "projection.published" && event.type !== "run.completed" &&
        event.type !== "turn.completed" && !(event.type === "phase.changed" && event.phase === "finalizing") &&
        !(event.type === "command.completed" && event.idempotencyKey === finalize.command.idempotencyKey && event.status === "succeeded"))) return;
  const answer = currentRuntimeV2ValidationAnswer({ ...state, events: state.events.slice(0, stop) });
  if (answer?.response.result.withheldReason && answer.response.sequence === blocker.evidenceSequence) return answer;
}

/** A disclosure belongs to the exact final block. It never replaces the
 * published conclusion or restores an older draft after new work. */
export function turnVerificationDraft(
  state: TurnAggregateV1 | undefined, turn: ConversationTurn, final: TaskBlock | null, sessionKey: string,
): string | undefined {
  const outcome = turn.runtimeOutcome;
  if (state?.strategy !== "execute" || state.run?.status !== "completed" || state.workPlan || state.sealedWorkPlan ||
      state.terminalOutcome?.resultKind !== "partial" || state.turn.sessionKey !== sessionKey || state.turn.turnId !== turn.id ||
      state.turn.clientSubmissionId !== turn.clientSubmissionId || turn.status !== "done" ||
      outcome?.status !== "completed" || outcome.resultKind !== "partial" || outcome.runId !== state.run.identity.runId ||
      final?.type !== "agent" || final.visibility !== "assistant_final" || final.turnId !== turn.id ||
      final.hiddenProcess || final.streaming || final.choiceRequest || final.options?.length ||
      deriveRuntimeV2ExecutionContract(state)) return;
  const run = state.run.identity;
  const projection = state.events.find(event => event.type === "projection.published" &&
    event.audience === "final" && event.projectionId === state.terminalOutcome?.finalProjectionId);
  if (projection?.type !== "projection.published" || !projection.projection || !isSameCanonicalRunIdentity(run, projection.run) ||
      state.recovery.exhausted) return;
  if (final.runtimeProjectionKey !== undefined && projection.projection.dedupeKey !== final.runtimeProjectionKey) return;
  const answer = currentRuntimeV2ValidationAnswer(state) ?? retainedValidationDraft(state);
  if (!answer) return;
  const { response } = answer;
  const reason = answer.request.payload.mode === "execute" ? "awaiting_execution_evidence" : "awaiting_verification";
  const acceptedReport = !response.result.withheldReason && currentCSharpPrerequisite(state) &&
    latestRuntimeV2ProviderConclusionText(state) === answer.text;
  if ((!acceptedReport && response.result.withheldReason !== reason) || !response.result.visibleText ||
      /<\|[^|>\r\n]+\|>/.test(response.result.visibleText)) return;
  const finalize = state.events.find(event => event.type === "command.scheduled" &&
    event.sequence > response.sequence && event.command.kind === "finalize_turn");
  if (finalize?.type !== "command.scheduled" || !isSameCanonicalRunIdentity(run, finalize.run) ||
      finalize.command.payload.resultKind !== "partial" || finalize.command.payload.finalMarkdown) return;
  // Older persisted blocks lost the projection key. Accept only this exact
  // final body or its reproducible translation from projectionTerminal.
  if (final.runtimeProjectionKey === undefined && final.content !== projection.projection.markdown) {
    const render = (language: "zh" | "en") => buildRuntimeV2FinalProjection(state, projection.projectionId,
      "partial", state.terminalOutcome!.reason, undefined, language).markdown;
    if (projection.projection.markdown !== render("zh") || final.content !== render("en")) return;
  }
  const visible = stripLeakedReasoning(sanitizeAssistantDisplayContent(answer.text));
  const text = parseMessageContent(visible).filter(segment => segment.type === "text")
    .map(segment => sanitizeVisibleAssistantText(segment.content)).filter(Boolean).join("\n\n");
  if (!text || final.content.includes(text)) return;
  return createTerminalCredentialProjection(state.events)(redactTerminalCredentials(displaySkillMentions(text)));
}
