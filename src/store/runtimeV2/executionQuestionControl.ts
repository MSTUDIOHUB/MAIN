import type { RuntimeV2Command, RuntimeV2ExecutionBlocker, RuntimeV2EventDraft, TurnAggregateV1 } from "../../lib/runtime-v2";
import { confirmedUserQuestionAnswers, userQuestionDefinitionKey } from "../../lib/userQuestionHistory";
import { publicInterimDraft } from "../../lib/runtime-v2/projection";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { executionQuestionPolicy } from "./executionQuestionPolicy";
import { ASK_USER_QUESTIONS, userQuestionnaireDefinitionFeedback, validateUserQuestionnaireDefinition } from "../../lib/userQuestions";
import { appendRuntimeV2ToolResultHistory } from "./executionProviderHistory";
import type { RuntimeV2LiveExecutionState } from "./executionTypes";

export { ASK_USER_QUESTIONS };
function executionQuestionnaire(aggregate: TurnAggregateV1, args: unknown) {
  const revision = aggregate.events.filter(event => event.type === "run.paused" && event.blocker.questionnaire).length + 1;
  return validateUserQuestionnaireDefinition({ ...args as Record<string, unknown>, purpose: "execution_clarification", revision });
}

export function settleExecutionQuestion(
  aggregate: TurnAggregateV1 | null, command: RuntimeV2Command, live: RuntimeV2LiveExecutionState,
): RuntimeV2EventDraft {
  const call = aggregate?.pendingToolCalls[0];
  const admitted = aggregate && (aggregate.strategy === "execute" || aggregate.workPlan?.status === "approved") &&
    command.kind === "execute_tool" && aggregate.pendingToolCalls.length === 1 && call?.name === ASK_USER_QUESTIONS &&
    call.id === command.payload.toolCallId;
  const receipt = (status: "succeeded" | "blocked" | "failed", modelContent: string): RuntimeV2EventDraft => {
    appendRuntimeV2ToolResultHistory(live, String(command.payload.toolCallId || ""), modelContent);
    return { type: "tool.completed", run: command.run, idempotencyKey: command.idempotencyKey, status,
      evidence: [], modelContent, ...(status === "failed" ? { failureKind: "protocol_invalid" as const } : {}) };
  };
  if (!admitted) return receipt("failed", "ACTION_NOT_EXECUTED: ask_user_questions must be an isolated Execute control call.");
  const checked = executionQuestionnaire(aggregate, call.arguments);
  if (!checked.ok) return receipt("failed", userQuestionnaireDefinitionFeedback(checked.issue, ASK_USER_QUESTIONS));
  const confirmed = confirmedUserQuestionAnswers(aggregate, command.run);
  const answers = checked.questionnaire.questions.flatMap(question => {
    const answer = confirmed.get(userQuestionDefinitionKey(question));
    return answer ? [{ prompt: question.prompt,
      selectedLabels: answer.selectedValues.map(id => question.options.find(option => option.id === id)!.label),
      ...(answer.text ? { text: answer.text } : {}) }] : [];
  });
  if (answers.length === checked.questionnaire.questions.length) return receipt("blocked", JSON.stringify({
    code: "QUESTION_ALREADY_ANSWERED", effect: "none", answers,
    instruction: "Use the confirmed answers and continue execution. Ask again only about a new decision.",
  }));
  return receipt("succeeded", JSON.stringify({ awaitingUserInformation: true, ...(answers.length ? { alreadyAnswered: answers } : {}) }));
}

/** Recover a clarification from the last committed response or control receipt. */
export function pendingExecutionQuestion(aggregate: TurnAggregateV1, language: "zh" | "en" = "zh"): RuntimeV2ExecutionBlocker | null {
  if (aggregate.run?.status !== "running" || aggregate.pendingToolCalls.length || aggregate.scheduledCommands.length) return null;
  const run = aggregate.run.identity;
  const latest = [...aggregate.events].reverse();
  const response = latest.find(event => event.type === "provider.responded" || event.type === "run.paused" ||
    event.type === "guidance.admitted" || event.type === "run.started");
  if (response?.type !== "provider.responded" || !isSameCanonicalRunIdentity(response.run, run)) return null;
  // Some providers reply to a user invitation with a question in plain text.
  // Keep the real assistant message. Do not invent an executed tool, options,
  // or consent. An ordinary deliverable ending in '?' is not an invitation.
  if (!response.result.toolCalls.length && response.result.withheldReason) {
    const mode = executionQuestionPolicy(aggregate)?.mode;
    if (mode !== "first" && mode !== "if_needed") return null;
    const prompt = publicInterimDraft(response.result);
    if (!/[?？]$/.test(prompt)) return null;
    const checked = executionQuestionnaire(aggregate, {
      title: language === "zh" ? "需要你确认的问题" : "Clarification needed",
      questions: [{ id: "clarification", prompt, selectionMode: "text", options: [], required: true }],
    });
    if (!checked.ok || confirmedUserQuestionAnswers(aggregate, run).has(userQuestionDefinitionKey(checked.questionnaire.questions[0]!))) return null;
    return {
      requestId: `execution-question:${response.idempotencyKey}`, reasonCode: "user_questionnaire",
      evidenceSequence: response.sequence, message: checked.questionnaire.title, options: ["recheck", "stop"],
      questionnaire: checked.questionnaire,
    };
  }
  if (response.result.toolCalls.length !== 1) return null;
  const call = response.result.toolCalls[0]!;
  if (call.name !== ASK_USER_QUESTIONS) return null;
  const command = latest.find(event => event.sequence > response.sequence && event.type === "command.scheduled" &&
    isSameCanonicalRunIdentity(event.run, run) && event.command.kind === "execute_tool" && event.command.payload.toolCallId === call.id &&
    event.command.payload.toolName === ASK_USER_QUESTIONS);
  if (command?.type !== "command.scheduled") return null;
  const receipt = latest.find(event => event.sequence > command.sequence && event.type === "tool.completed" &&
    isSameCanonicalRunIdentity(event.run, run) && event.idempotencyKey === command.command.idempotencyKey && event.status === "succeeded");
  if (!receipt) return null;
  const checked = executionQuestionnaire(aggregate, call.arguments);
  if (!checked.ok) return null;
  const confirmed = confirmedUserQuestionAnswers(aggregate, run);
  const questions = checked.questionnaire.questions.filter(question => !confirmed.has(userQuestionDefinitionKey(question)));
  return questions.length ? {
    requestId: `execution-question:${command.command.idempotencyKey}`, reasonCode: "user_questionnaire",
    evidenceSequence: receipt.sequence, message: checked.questionnaire.title, options: ["recheck", "stop"],
    questionnaire: { ...checked.questionnaire, questions },
  } : null;
}
