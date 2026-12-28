import type { TurnAggregateV1 } from "./runtime-v2/aggregate";
import type { RuntimeV2RunIdentity } from "./runtime-v2/contracts";
import { normalizeUserQuestionnaire, validateUserChoiceAnswer, type UserQuestion, type UserQuestionAnswer, type UserQuestionnaire } from "./userQuestions";

export interface UserQuestionHistoryItem {
  readonly id: string;
  readonly prompt: string;
  readonly selectedLabels: readonly string[];
  readonly text?: string;
}

export interface UserQuestionHistoryEntry {
  readonly requestId: string;
  readonly runId: string;
  readonly title: string;
  readonly revision: number;
  readonly questions: readonly UserQuestionHistoryItem[];
}

function requestKey(run: RuntimeV2RunIdentity, requestId: string): string {
  return JSON.stringify([run.sessionKey, run.sessionEpoch, run.turnId, run.runId, run.parentRunId, run.attemptId, requestId]);
}

export function userQuestionDefinitionKey({ id: _id, ...definition }: UserQuestion): string {
  return JSON.stringify(definition);
}

/** Plain-text questions point at the response itself. Native questions
 * point at a tool receipt and already have a paired assistant message. */
export function executionTextQuestions(aggregate?: TurnAggregateV1 | null): ReadonlyMap<number, string> {
  const prompts = new Map<number, string>();
  const run = aggregate?.run?.identity;
  if (!run || !aggregate) return prompts;
  for (const event of aggregate.events) {
    if (event.type !== "run.paused" || event.blocker.questionnaire?.purpose !== "execution_clarification" ||
        requestKey(event.run, "") !== requestKey(run, "")) continue;
    const source = aggregate.events[event.blocker.evidenceSequence];
    if (source?.type !== "provider.responded" || source.result.toolCalls.length ||
        requestKey(source.run, "") !== requestKey(run, "")) continue;
    const prompt = event.blocker.questionnaire.questions[0]?.prompt;
    if (prompt && source.result.visibleText?.trim() === prompt) prompts.set(source.sequence, prompt);
  }
  return prompts;
}

/** Find confirmed answers for equivalent normalized questions on this exact Run. */
export function confirmedUserQuestionAnswers(aggregate: TurnAggregateV1, run: RuntimeV2RunIdentity): ReadonlyMap<string, UserQuestionAnswer> {
  const owner = requestKey(run, "");
  const questionnaires = new Map<string, UserQuestionnaire>();
  const answers = new Map<string, UserQuestionAnswer>();
  for (const event of aggregate.events) {
    if ((event.type !== "run.paused" && event.type !== "run.decision_recorded") || requestKey(event.run, "") !== owner) continue;
    if (event.type === "run.paused") {
      const questionnaire = normalizeUserQuestionnaire(event.blocker.questionnaire);
      if (questionnaire) questionnaires.set(event.blocker.requestId, questionnaire);
      continue;
    }
    const questionnaire = questionnaires.get(event.requestId);
    if (!questionnaire || event.choice === "stop" || !event.answer) continue;
    const checked = validateUserChoiceAnswer(questionnaire, event.answer, event.requestId);
    if (!checked.ok) continue;
    for (const answer of checked.answer.answers) {
      if (!answer.selectedValues.length && !answer.text) continue;
      const question = questionnaire.questions.find(item => item.id === answer.questionId)!;
      answers.set(userQuestionDefinitionKey(question), answer);
    }
  }
  return answers;
}

/** Read-only presentation of committed user answers from the canonical ledger.
 * Pair each decision with its preceding question and exact Run owner. */
export function buildUserQuestionHistory(aggregate: TurnAggregateV1 | null | undefined): readonly UserQuestionHistoryEntry[] {
  if (!aggregate) return [];
  const questions = new Map<string, UserQuestionnaire>();
  const displayed = new Set<string>();
  const entries: UserQuestionHistoryEntry[] = [];
  for (const event of aggregate.events) {
    if (event.type !== "run.paused" && event.type !== "run.decision_recorded") continue;
    if (event.run.sessionKey !== aggregate.turn.sessionKey || event.run.sessionEpoch !== aggregate.turn.sessionEpoch || event.run.turnId !== aggregate.turn.turnId) continue;
    if (event.type === "run.paused") {
      const spec = normalizeUserQuestionnaire(event.blocker.questionnaire);
      if (spec) questions.set(requestKey(event.run, event.blocker.requestId), spec);
      continue;
    }
    if (event.choice === "stop" || !event.answer) continue;
    const key = requestKey(event.run, event.requestId);
    const spec = questions.get(key);
    if (!spec) continue;
    const checked = validateUserChoiceAnswer(spec, event.answer, event.requestId);
    const displayKey = `${key}:${spec.revision}`;
    if (!checked.ok || displayed.has(displayKey)) continue;
    displayed.add(displayKey);
    entries.push({ requestId: event.requestId, runId: event.run.runId, title: spec.title, revision: spec.revision,
      questions: checked.answer.answers.map(answer => {
        const question = spec.questions.find(item => item.id === answer.questionId)!;
        return { id: question.id, prompt: question.prompt,
          selectedLabels: answer.selectedValues.map(id => question.options.find(option => option.id === id)!.label),
          ...(answer.text ? { text: answer.text } : {}) };
      }),
    });
  }
  return entries;
}

export function collectPausedQuestionnaireRequestIds(
  aggregate: TurnAggregateV1 | null | undefined,
): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!aggregate) return ids;
  for (const event of aggregate.events) {
    if (event.type !== "run.paused") continue;
    if (
      event.run.sessionKey !== aggregate.turn.sessionKey ||
      event.run.sessionEpoch !== aggregate.turn.sessionEpoch ||
      event.run.turnId !== aggregate.turn.turnId
    ) continue;
    if (normalizeUserQuestionnaire(event.blocker.questionnaire)) {
      ids.add(event.blocker.requestId);
    }
  }
  return ids;
}
