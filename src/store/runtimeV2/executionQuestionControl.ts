import type { RuntimeV2Command, RuntimeV2ExecutionBlocker, RuntimeV2EventDraft, TurnAggregateV1 } from "../../lib/runtime-v2";
import type { ToolDefinition } from "../../lib/toolSchemas";
import { confirmedUserQuestionAnswers, userQuestionDefinitionKey } from "../../lib/userQuestionHistory";
import { ASK_USER_QUESTIONS, userQuestionnaireDefinitionFeedback, validateUserQuestionnaireDefinition } from "../../lib/userQuestions";
import { PLAN_QUESTION_TOOL } from "./planQuestionTool";
import { appendRuntimeV2ToolResultHistory } from "./executionProviderHistory";
import type { RuntimeV2LiveExecutionState } from "./executionTypes";

export { ASK_USER_QUESTIONS };
export const EXECUTION_QUESTION_TOOL: ToolDefinition = {
  type: "function",
  function: {
    ...PLAN_QUESTION_TOOL.function,
    name: ASK_USER_QUESTIONS,
    description: "Pause execution and wait for the user's answer. Call by itself if the user explicitly requested a check-in or a consequential decision needs their input. Use safe observations for discoverable facts, ask the specific question with concise options when useful, and explain the decision in the title or summary. The answer provides information within current authority. Permissions and approval have their own controls.",
    parameters: {
      ...PLAN_QUESTION_TOOL.function.parameters,
      properties: {
        ...PLAN_QUESTION_TOOL.function.parameters.properties,
        summary: { type: "string", description: "Optional short reason this decision is needed to continue." },
      },
    },
  },
};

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

/** Recover the pause from the successful control receipt before any new provider decision. */
export function pendingExecutionQuestion(aggregate: TurnAggregateV1): RuntimeV2ExecutionBlocker | null {
  if (aggregate.run?.status !== "running" || aggregate.pendingToolCalls.length || aggregate.scheduledCommands.length) return null;
  const run = aggregate.run.identity;
  const latest = [...aggregate.events].reverse();
  const response = latest.find(event => event.type === "provider.responded" || event.type === "run.paused");
  if (response?.type !== "provider.responded" || response.run.runId !== run.runId || response.result.toolCalls.length !== 1) return null;
  const call = response.result.toolCalls[0]!;
  if (call.name !== ASK_USER_QUESTIONS) return null;
  const command = latest.find(event => event.sequence > response.sequence && event.type === "command.scheduled" &&
    event.run.runId === run.runId && event.command.kind === "execute_tool" && event.command.payload.toolCallId === call.id &&
    event.command.payload.toolName === ASK_USER_QUESTIONS);
  if (command?.type !== "command.scheduled") return null;
  const receipt = latest.find(event => event.sequence > command.sequence && event.type === "tool.completed" &&
    event.idempotencyKey === command.command.idempotencyKey && event.status === "succeeded");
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
