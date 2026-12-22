import { hasConfirmedPlanInterview } from "../../lib/planDecisionJournal";
import type { ToolDefinition } from "../../lib/toolSchemas";
import type { RuntimeV2NormalizedProviderResult, TurnAggregateV1 } from "../../lib/runtime-v2";

export const ASK_PLAN_QUESTIONS = "ask_plan_questions";
export const PLAN_CLARIFICATION_GUIDANCE = "Inspect only enough to distinguish plausible choices. As soon as an unresolved choice would materially change user-visible behavior, scope, or what passes acceptance, use ask_plan_questions in a single focused round before drafting the implementation or detailed validation. Ask only about decisions that the request, confirmed answers, and safe reads cannot settle. Explain why they matter and give 2-3 concrete options when available (recommended first). Continue directly for routine implementation defaults that preserve the requested outcomes. Apply this through discovery, synthesis, and revision. Answers never approve execution. The deliverable is already selected. Do not ask the user to choose between a document and an executable plan.";
export const REQUIRED_PLAN_INTERVIEW_GUIDANCE = "The user selected both Plan and Ask. Use ask_plan_questions and receive an answer before submitting the plan. Ask about the highest-impact decision the user owns, use safe reads to resolve facts, and use the confirmed answer in the plan. The Plan selection already determines the deliverable.";

export function hasExecutablePlanChoice(aggregate: TurnAggregateV1): boolean {
  if (aggregate.events.some(event => event.type === "turn.admitted" && !!event.sourcePlanDraft)) return true;
  if (aggregate.planInterviewMode === "grill_then_plan") return hasConfirmedPlanInterview(aggregate);
  // Pre-existing decisions from checkpoints that offered a result type.
  const confirmation = aggregate.events.find(event => event.type === "run.paused" && event.blocker.questionnaire?.purpose === "plan_confirmation");
  return confirmation?.type === "run.paused" && aggregate.events.some(event =>
    event.type === "run.decision_recorded" && event.requestId === confirmation.blocker.requestId && event.choice !== "stop" &&
    event.answer?.answers.some(answer => answer.questionId === "result_kind" && answer.selectedValues.includes("executable")));
}

export function admittedPlanQuestionPurpose(aggregate: TurnAggregateV1 | null | undefined): "plan" | "rules" | undefined {
  if (aggregate?.planPurpose) return aggregate.planPurpose;
  if (aggregate?.events?.some(event =>
    (event.type === "turn.admitted" && event.sourcePlanDraft) ||
    (event.type === "run.paused" && (
      event.blocker.questionnaire?.purpose === "plan_confirmation" ||
      event.blocker.questionnaire?.purpose === "plan_interview"
    ))
  )) return "plan";
  return undefined;
}

/** A schema-only WorkPlan response can state blocking questions explicitly.
 * Give the same questionnaire runner that intent without inventing options. */
export function adaptPlanBlockingQuestions(
  calls: RuntimeV2NormalizedProviderResult["toolCalls"],
  workPlanToolName: string,
  language: "zh" | "en",
): RuntimeV2NormalizedProviderResult["toolCalls"] {
  const call = calls.length === 1 ? calls[0] : undefined;
  if (call?.name !== workPlanToolName) return calls;
  const questions = call.arguments.questions;
  if (!Array.isArray(questions) || !questions.length || questions.some(question => typeof question !== "string" || !question.trim())) return calls;
  const prompts = [...new Set(questions.map((question: string) => question.trim()))];
  return [{ ...call, name: ASK_PLAN_QUESTIONS, arguments: {
    title: language === "zh" ? "继续计划前需要确认" : "Decisions needed to continue the plan",
    questions: prompts.map((prompt, index) => ({ id: `decision-${index + 1}`, prompt, selectionMode: "text", options: [], required: true })),
  } }];
}

export const PLAN_QUESTION_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: ASK_PLAN_QUESTIONS,
    description: "Ask about unresolved decisions that would change the requested outcome. Group related questions and explain why they matter. Answers never approve execution.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short title." },
        questions: {
          type: "array", minItems: 1,
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Unique question ID." },
              prompt: { type: "string", description: "Complete user-facing question." },
              selectionMode: { type: "string", enum: ["single", "multiple", "text"] },
              options: {
                type: "array",
                description: "single and multiple require one or more choices with unique IDs. For text, use [].",
                items: { type: "object", properties: {
                  id: { type: "string" },
                  label: { type: "string" },
                  description: { type: "string" },
                }, required: ["id", "label"] },
              },
              required: { type: "boolean", description: "Require an answer to this question." },
              allowText: { type: "boolean", description: "Accept free text. Set minSelections to 0 for text alone." },
              minSelections: { type: "integer", description: "Defaults to 1 for required choices, otherwise 0." },
              maxSelections: { type: "integer", description: "At most 1 for single, option count for multiple, 0 for text." },
            },
            required: ["id", "prompt", "selectionMode", "options"],
          },
        },
      },
      required: ["title", "questions"],
    },
  },
};
