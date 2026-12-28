import type { ToolDefinition } from "../../lib/toolSchemas";
import type { AgentMessage } from "../../lib/agentMessages";
import { buildRuntimeLanguageDirective } from "../../lib/languageContract";
import { renderKnowledgeContextAnchor } from "../../lib/knowledgeReferences";
import { renderProjectBaselineContext } from "../../lib/workspaceAdmission";
import { buildSubagentDelegationGuidance } from "../../lib/turnIntake";
import { planModelToolCandidates } from "./planModelProtocol";
import { renderPlanSkillContext } from "./planSkillContext";
import type { RuntimeV2SubmissionContext } from "./submissionContext";

import { ASK_PLAN_QUESTIONS, PLAN_CLARIFICATION_GUIDANCE, PLAN_QUESTION_TOOL, REQUIRED_PLAN_INTERVIEW_GUIDANCE } from "./planQuestionTool";
export { ASK_PLAN_QUESTIONS };
export const SUBMIT_PLAN_DOCUMENT = "submit_plan_document";
const submit: ToolDefinition = { type: "function", function: { name: SUBMIT_PLAN_DOCUMENT,
  description: "Save the confirmed plan or AGENTS.md draft as a real versioned Session document. This does not approve implementation or publish AGENTS.md.",
  parameters: { type: "object", properties: { title: { type: "string" }, markdown: { type: "string" } }, required: ["title", "markdown"] } } };

export function planDocumentTools(context: RuntimeV2SubmissionContext): ToolDefinition[] {
  const interview = context.planInterviewMode === "grill" && !context.planPurpose;
  return [...planModelToolCandidates(context), PLAN_QUESTION_TOOL, ...(interview ? [] : [submit])];
}

export function planDocumentMessages(context: RuntimeV2SubmissionContext, objective: string, sessionCollaboration = false): AgentMessage[] {
  const rules = context.planPurpose === "rules";
  const grillMode = Boolean(context.planInterviewMode);
  const interview = context.planInterviewMode === "grill" && !context.planPurpose;
  const interviewOptional = !rules && !grillMode && !context.planPurpose;
  const collaborationRequirement = context.turnInputContextSignals?.subagentRequirement;
  const collaborationGuidance = sessionCollaboration ? "" : buildSubagentDelegationGuidance({
    preference: collaborationRequirement === "required" ? "allowed" : context.turnInputContextSignals?.subagentPreference ?? "unspecified",
    requirement: collaborationRequirement,
    language: context.phaseLanguage,
    scope: "read_only",
  });
  return [{ role: "system", content: [
    grillMode ? "[MAIN /GRILL-ME INTERVIEW]" : "[MAIN PLAN DOCUMENT INTERVIEW]",
    `Respond in ${context.phaseLanguage === "zh" ? "简体中文" : "English"}.`,
    buildRuntimeLanguageDirective(context.phaseLanguage),
    interview ? "This is a read-only requirements interview. Clarify the requested outcome in chat. Do not prepare a WorkPlan, seek implementation approval or modify the project."
      : rules ? "Investigate the current project and existing root AGENTS.md, ask only consequential user-owned constraints, then draft an editable AGENTS.md. Preserve existing human rules unless the user changed them. Distinguish observed facts from confirmed preferences. Do not publish AGENTS.md yourself."
      : "Investigate safely, identify consequential gaps, and form a complete useful plan document. Conceptual plans need no invented file targets, shell commands or validations.",
    context.planInterviewMode === "grill_then_plan"
      ? REQUIRED_PLAN_INTERVIEW_GUIDANCE
      : interview
      ? "Inspect referenced specifications and relevant project evidence to resolve facts, including acceptance criteria and available checks. Use ask_plan_questions to explore the 1-3 highest-leverage decisions the user owns. Give 2-3 concrete options with tradeoffs where helpful. Do not ask the user to design verification commands or choose a plan format. Follow up on consequential gaps. Once answered, reply directly with the agreed scope, observable acceptance criteria and any remaining constraints. Distinguish proposed checks from checks actually performed."
      : grillMode
      ? "The user requested an interview. If the goal, target, or deliverable is too unclear to identify what is relevant, use ask_plan_questions first to resolve the user's intent. When the request points to relevant project evidence, inspect the facts that can narrow the question. Focus each round on the 1-3 highest-leverage decisions (scope boundaries, tradeoffs, edge cases, and verification criteria). When viable approaches exist, lay out 2-3 concrete options with concise tradeoffs (recommended choice first). If the request spans multiple independent subsystems, propose splitting into separate plans before detailing steps."
      : interviewOptional
        ? "Decide whether ask_plan_questions is needed: ask ONLY when a consequential method, scope, or deliverable tradeoff is genuinely ambiguous; if the goal is already clear, skip unnecessary questions and call submit_plan_document directly."
        : "Before the first document submission, use ask_plan_questions to confirm a meaningful method, scope, tradeoff, or deliverable decision. Avoid generic permission-to-begin questions.",
    !interview && PLAN_CLARIFICATION_GUIDANCE,
    !interview && "The saved plan must cover the goal, confirmed user choices, key approach tradeoffs, scope (including per-file responsibilities and interfaces for engineering plans without inventing unverified paths), steps, acceptance checks, and risks. MAIN appends a traceable record of the actual questionnaire answers for a plan document; do not invent confirmations or reproduce their ID JSON. For rules drafts, write only the final AGENTS.md rules, without interview transcripts.",
    !interview && "Safe reads remain available. Never guess unverified filenames from a directory name; list the directory or search first. When the plan is complete, call submit_plan_document with its actual Markdown body. Do not merely promise to save it. Never call a mutation tool during this interview.",
    context.workspaceInstructionContext ? `[LIVE WORKSPACE INSTRUCTIONS]\n${context.workspaceInstructionContext}` : "",
    collaborationGuidance,
    renderProjectBaselineContext(context.projectBaselineContext || null),
    renderKnowledgeContextAnchor(context.knowledgeContext),
    renderPlanSkillContext(context, objective),
  ].filter(Boolean).join("\n\n") }, { role: "user", content: objective }];
}
