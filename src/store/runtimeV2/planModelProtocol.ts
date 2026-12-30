import type { AgentMessage } from "../../lib/agentMessages";
import { buildRuntimeLanguageDirective } from "../../lib/languageContract";
import { PLAN_CLARIFICATION_GUIDANCE, PLAN_QUESTION_TOOL, REQUIRED_PLAN_INTERVIEW_GUIDANCE } from "./planQuestionTool";
import type { StreamResult } from "../../lib/streaming";
import {
  TOOL_DEFINITIONS,
  type ToolDefinition,
} from "../../lib/toolSchemas";
import type { RuntimeV2Objective, RuntimeV2ProviderDiagnostic, WorkPlanRuntimeEvidence } from "../../lib/runtime-v2";
import type { ConversationTurn } from "../../lib/workflowModels";
import type { RuntimeV2SubmissionContext } from "./submissionContext";
import { resolveRuntimeV2ObjectiveAdmission } from "./submissionContext";
import {
  buildSubagentDelegationGuidance,
} from "../../lib/turnIntake";
import { buildLoadSkillToolDefinition } from "../../lib/agentSkills";
import { filterToCoreAndUnlockedTools } from "../../lib/toolSearch";
import { RUNTIME_V2_EDITOR_READ_TOOL_NAMES, RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES, WORKSPACE_SESSION_READ_TOOL_NAMES } from "../../lib/runtime-v2/workspaceReadPolicy";
import { normalizeNetworkRead } from "../../lib/networkRead";
import { normalizeKnowledgeReferences, renderKnowledgeContextAnchor } from "../../lib/knowledgeReferences";
import { containsProviderTextEnvelopePrompt } from "./executionProviderContext";
import { buildRuntimeV2TextEnvelopeCatalog, subagentSpawnTool } from "./executionProviderTools";
import { renderPlanSkillContext } from "./planSkillContext";
import { workspaceEditorObservationTools } from "../../lib/workspaceMcp";
import { SUBMIT_WORK_PLAN_TOOL, SUBMIT_WORK_PLAN_TOOL_NAME } from "./planSubmissionToolSchema";

const PLAN_CHECK_GUIDANCE = "Derive checks from the request, referenced specification and available project tools. Put installation, startup and repository changes in implementation steps. Use finite checks with exit status for builds and tests. For headless UI use browser with local browser_evaluate actions and observable checks, or a runnable test. Desktop requires computer_use on a real application with user approval, an action and a post-action assertion. Manual inspection is advisory. Never turn an optional fallback into a required check.";
const PLAN_ASSUMPTION_GUIDANCE = "Preserve explicit user-visible outcomes, including requested counts or limits. Use assumptions for routine, reversible implementation defaults that preserve those outcomes and acceptance criteria. A user-visible choice still needs clarification when it materially changes the outcome, even if the value can be configured later. Keep confirmed user choices in the plan as requirements.";

export { SUBMIT_WORK_PLAN_TOOL, SUBMIT_WORK_PLAN_TOOL_NAME };
export const PLAN_MODEL_REQUEST_TIMEOUT_MS = 90_000;
export const PLAN_SYNTHESIS_REQUEST_TIMEOUT_MS = 3 * 60_000;
export const PLAN_CONTEXT_RESULT_CHARS = 10_000;
export const PLAN_SYNTHESIS_RECOVERY_REQUEST_TIMEOUT_MS = 90_000;
export const PLAN_SYNTHESIS_RECOVERY_MAX_TOKENS = 4_096;

export const PLAN_READ_ONLY_TOOL_NAMES = new Set([
  "list_directory",
  "glob_search",
  "grep_search",
  "repo_map_search",
  "repo_map_context",
  "code_ast_query",
  "find_symbol_references",
  "read_file",
  "get_file_outline",
  "git_status",
  "git_diff",
  "get_project_skeleton",
  "load_skill",
  "tool_search",
  "knowledge_search",
  "knowledge_get_excerpt",
  ...RUNTIME_V2_EDITOR_READ_TOOL_NAMES,
  ...WORKSPACE_SESSION_READ_TOOL_NAMES,
]);

const GLOBAL_PLAN_READ_TOOL_NAMES = new Set([
  "tool_search", "load_skill", "web_search", "web_fetch", "knowledge_search", "knowledge_get_excerpt",
]);

export const PLAN_MODEL_TOOLS = [
  ...TOOL_DEFINITIONS.filter((definition) =>
    PLAN_READ_ONLY_TOOL_NAMES.has(definition.function.name)
  ),
  SUBMIT_WORK_PLAN_TOOL,
];

/** Full admitted read-only catalog, shared by discovery and provider filtering. */
export function planModelToolCandidates(
  context: RuntimeV2SubmissionContext,
): ToolDefinition[] {
  const includeNetwork = normalizeNetworkRead(context.networkRead).enabled;
  const loadSkill = buildLoadSkillToolDefinition(context.skillCatalog);
  const knowledgeReferences = normalizeKnowledgeReferences(context.knowledgeContext?.references);
  const baseTools = TOOL_DEFINITIONS.filter((definition) => {
    const name = definition.function.name;
    if (!context.runWorkspace && !GLOBAL_PLAN_READ_TOOL_NAMES.has(name)) return false;
    if ((name === "knowledge_search" || name === "knowledge_get_excerpt") && (!knowledgeReferences?.length || ["stale", "error"].includes(context.knowledgeContext?.state || ""))) return false;
    return PLAN_READ_ONLY_TOOL_NAMES.has(name) ||
      (includeNetwork && RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES.has(name));
  });
  return [
    ...baseTools,
    ...(context.workspaceMcpSnapshot?.planObservationsAllowed ? workspaceEditorObservationTools(context.workspaceMcpSnapshot) : []),
    ...(loadSkill ? [loadSkill] : []),
  ];
}

export function planModelTools(context: RuntimeV2SubmissionContext): ToolDefinition[] {
  const canAskPlanQuestions = Boolean(
    context.planPurpose || context.planInterviewMode === "grill_then_plan" ||
    context.sourcePlanDraft ||
    context.allowVoluntaryPlanQuestions,
  );
  return filterToCoreAndUnlockedTools([...planModelToolCandidates(context), ...(canAskPlanQuestions ? [PLAN_QUESTION_TOOL] : []), SUBMIT_WORK_PLAN_TOOL], {
    sessionKey: context.runSessionKey,
    alwaysInclude: [SUBMIT_WORK_PLAN_TOOL_NAME, ...RUNTIME_V2_EDITOR_READ_TOOL_NAMES,
      ...(context.runWorkspace && !context.turnInputContextSignals?.mentionedFilePaths?.length &&
          !context.turnInputContextSignals?.attachedFilePaths?.length ? ["get_project_skeleton"] : []),
      ...(context.knowledgeContext?.references.length ? ["knowledge_search", "knowledge_get_excerpt"] : []),
      ...(canAskPlanQuestions ? [PLAN_QUESTION_TOOL.function.name] : [])],
  });
}

const spawnTool = TOOL_DEFINITIONS.find(tool => tool.function.name === "spawn_subagent");
const PLAN_SPAWN_SUBAGENT_TOOL = spawnTool && subagentSpawnTool(spawnTool, false);
const PLAN_OPTIONAL_SPAWN_TOOL = spawnTool && subagentSpawnTool(spawnTool, true);
const PLAN_WAIT_SUBAGENTS_TOOL = TOOL_DEFINITIONS.find(tool => tool.function.name === "wait_subagents");

export function planToolSearchCandidates(
  context: RuntimeV2SubmissionContext,
  advertisedToolNames: ReadonlySet<string>,
): ToolDefinition[] {
  return [
    ...planModelToolCandidates(context),
    ...[PLAN_SPAWN_SUBAGENT_TOOL, PLAN_WAIT_SUBAGENTS_TOOL].filter((tool): tool is ToolDefinition =>
      !!tool && advertisedToolNames.has(tool.function.name)),
  ];
}

export function selectPlanModelTools(input: {
  readonly submissionStage: boolean;
  readonly submissionRepairPending?: boolean;
  readonly collaborationAllowed: boolean;
  readonly spawnAllowed?: boolean;
  readonly automaticWait?: boolean;
  readonly requiresProposal?: boolean;
  readonly collaborationRequired?: boolean;
  readonly collaborationRequirementMet?: boolean;
  readonly remainingSubagentCapacity: number;
  readonly activeSubagentCount: number;
  readonly baseTools?: readonly ToolDefinition[];
}): ToolDefinition[] {
  if (
    input.collaborationRequired === true &&
    input.collaborationRequirementMet !== true
  ) {
    return input.collaborationAllowed &&
        input.remainingSubagentCapacity > 0 &&
        PLAN_SPAWN_SUBAGENT_TOOL
      ? [PLAN_SPAWN_SUBAGENT_TOOL]
      : [];
  }
  const tools = [...(input.baseTools || PLAN_MODEL_TOOLS)];
  const spawn = input.requiresProposal ? PLAN_OPTIONAL_SPAWN_TOOL : PLAN_SPAWN_SUBAGENT_TOOL;
  if (
    input.collaborationAllowed &&
    input.spawnAllowed !== false &&
    input.remainingSubagentCapacity > 0 &&
    spawn
  ) {
    tools.splice(tools.length - 1, 0, spawn);
  }
  if (input.automaticWait && PLAN_WAIT_SUBAGENTS_TOOL) {
    tools.push(PLAN_WAIT_SUBAGENTS_TOOL);
  } else if (input.activeSubagentCount > 0 && PLAN_WAIT_SUBAGENTS_TOOL) {
    tools.splice(tools.length - 1, 0, PLAN_WAIT_SUBAGENTS_TOOL);
  }
  return tools;
}

export type PlanModelStage = "discovery" | "synthesis";
export type PlanProviderTransport =
  | "native_tool"
  | "text_envelope"
  | "structured_response";

export function isPlanSubmissionStage(stage: PlanModelStage): boolean {
  return stage === "synthesis";
}

/**
 * Providers that ignore native tool_choice may still support a constrained
 * response format. The result must pass the same WorkPlan compiler and
 * validator as a native call; this schema does not grant lifecycle authority.
 */
export const WORK_PLAN_STRUCTURED_RESPONSE_FORMAT = {
  type: "json_schema",
  json_schema: {
    name: "runtime_v2_work_plan_submission",
    strict: false,
    schema: SUBMIT_WORK_PLAN_TOOL.function.parameters,
  },
} as const;

export const WORK_PLAN_VALIDATION_REPAIR_FORMAT = {
  type: "json_schema",
  json_schema: {
    name: "runtime_v2_work_plan_validation_repair",
    strict: false,
    schema: { type: "object", additionalProperties: false,
      properties: {
        planMarkdown: { type: "string", description: "Preserve the existing implementation plan, correcting any description of the rejected validations." },
        validations: SUBMIT_WORK_PLAN_TOOL.function.parameters!.properties!.validations,
      },
      required: ["planMarkdown", "validations"] },
  },
} as const;

export function applyWorkPlanValidationRepair(
  repair: { candidate: Record<string, unknown>; rejectedCommands: readonly string[] },
  result: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!result || Object.keys(result).length !== 2 || !Array.isArray(result.validations) ||
    !result.validations.length || typeof result.planMarkdown !== "string" || !result.planMarkdown.trim()) return null;
  const markdown = result.planMarkdown;
  if (repair.rejectedCommands.some(command => markdown.includes(command))) return null;
  return { ...repair.candidate, planMarkdown: markdown, validations: result.validations };
}

/** Request-local decision view. Old rejected plans and Skill receipts remain
 * in the canonical transcript for ordinary investigation and cold recovery. */
export function validationRepairTranscript(input: {
  readonly objective: RuntimeV2Objective | undefined;
  readonly decisionJournal: string | undefined;
  readonly candidate: Record<string, unknown>;
  readonly feedback: string;
}): AgentMessage[] {
  return [
    { role: "system", content: "Repair only acceptance for this WorkPlan. Return a JSON object with planMarkdown and validations. Preserve the confirmed intent and implementation steps. Plan only; do not execute a check." },
    { role: "user", content: [input.objective?.text, input.decisionJournal].filter(Boolean).join("\n\n") },
    { role: "system", content: [
      PLAN_CHECK_GUIDANCE,
      `Unchanged implementation steps: ${JSON.stringify(input.candidate.changes)}`,
      `Admitted constraints: ${JSON.stringify(input.objective?.constraints || [])}`,
      `Admitted acceptance criteria: ${JSON.stringify(input.objective?.acceptanceCriteria || [])}`,
      input.feedback,
      "Write the narrative from the unchanged steps and corrected checks. Use the finite test runner described in the feedback when applicable; the previous editor probes do not establish a test result. Each required check must fail when the stated behavior is wrong. Use zero-based stepIndexes and retain the admitted criterion IDs.",
    ].join("\n\n") },
  ];
}

export function boundedPlanContent(
  value: unknown,
  max = PLAN_CONTEXT_RESULT_CHARS,
): string {
  const raw = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const text = String(raw || "").trim();
  return text.length <= max
    ? text
    : `${text.slice(0, Math.max(0, max - 48))}\n[Runtime v2 truncated this read result.]`;
}

export function providerPlanMessages(input: {
  readonly turn: ConversationTurn;
  readonly context: RuntimeV2SubmissionContext;
  readonly overview?: string;
  readonly objective?: RuntimeV2Objective;
  readonly subagentRequirement?: "optional" | "required";
}): AgentMessage[] {
  const language = input.context.phaseLanguage === "en" ? "English" : "简体中文";
  const collaborationRequired = (
    input.subagentRequirement ??
    input.context.turnInputContextSignals?.subagentRequirement ??
    "optional"
  ) === "required";
  const collaborationGuidance = collaborationRequired
    ? ""
    : buildSubagentDelegationGuidance({
        preference:
          input.context.turnInputContextSignals?.subagentPreference ||
            "unspecified",
        language: input.context.phaseLanguage,
      });
  const workspaceInstructions = String(
    input.context.workspaceInstructionContext || "",
  ).trim();
  const criteria = input.objective
    ? input.objective.acceptanceCriteria.map((text, index) => ({
        id: input.objective?.acceptanceCriterionIds?.[index] || `criterion-${index + 1}`,
        text,
      }))
    : resolveRuntimeV2ObjectiveAdmission(input.context, input.turn.userPrompt).acceptanceCriteria;
  return [
    {
      role: "system",
      content: [
        "[MAIN RUNTIME V2 PLAN]",
        `Workspace: ${input.context.runWorkspace || "global"}`,
        `Respond in: ${language}`,
        buildRuntimeLanguageDirective(input.context.phaseLanguage),
        "You are in Plan Mode. Read the request, inspect the relevant project facts, settle material choices, and then draft a reviewable plan.",
        "At the start of planning (and on major shifts in direction), include a brief 1-2 sentence update alongside your native tool call stating your understanding of the goal, key scope/constraints, and what you will inspect or clarify first; never narrate routine reads or send a separate text-only progress reply.",
        input.context.planInterviewMode === "grill_then_plan" ? REQUIRED_PLAN_INTERVIEW_GUIDANCE : "",
        (input.context.planPurpose || input.context.sourcePlanDraft || input.context.planInterviewMode === "grill_then_plan" ||
          input.context.allowVoluntaryPlanQuestions) && PLAN_CLARIFICATION_GUIDANCE,
        PLAN_ASSUMPTION_GUIDANCE,
        "Do not invent file paths or modify project files during planning. Never guess unverified filenames from a folder name; list the subdirectory or search first when its files are not yet in workspace overview.",
        "Reuse prior read receipts. Inspect the smallest missing fact before expanding scope.",
        input.context.runWorkspace ? "If get_project_skeleton is available, use detail:symbols to locate relevant modules, and read their exact symbols or line ranges before citing source evidence." : "",
        ...(input.context.projectBaselineContext?.facts.runtimes.some(runtime => ["unity", "tuanjie"].includes(runtime.name)) ? [
          "For Unity or Tuanjie tests, check the project's existing test and runtime assembly definitions and references. Include each necessary .asmdef in the reviewed changes, with dependencies. A PlayMode test using yield must return IEnumerator. Bind PlayMode to a named suite with useProjectEditor and expectedTestCases so the same reviewed check can use the exact Editor or batch mode.",
        ] : []),
        "Submit one concise WorkPlan via submit_runtime_v2_work_plan with scope, key approach tradeoffs, a file-structure map (single responsibility and key interfaces per created/modified file), structured changes, and runnable validations. Right-size each step in changes[] to one self-contained, verifiable responsibility with exact targets—do not bundle unrelated modules into one vague step, and state concrete symbols, interfaces, and behavior decisions rather than generic intent. If the request spans multiple independent subsystems, propose splitting when ask_plan_questions is available or bound the phase clearly in risks. Give each check its working directory where needed and a concrete pass/fail outcome. Keep manual checks supplemental.",
        PLAN_CHECK_GUIDANCE,
        "Match each check to the requested outcome. Builds, lint and type checks can verify static requirements. For behavior use a runnable test, executable assertion or supported interaction. A build alone cannot demonstrate behavior.",
        `[ADMITTED CRITERIA]\n${criteria.map((criterion) => `${criterion.id}: ${criterion.text}`).join("\n")}`,
        collaborationRequired
          ? "[REQUIRED COLLABORATION]\nThe user explicitly requires a planning child. Before submitting, admit at least one bounded read-only child through spawn_subagent, later join it, assess its result, and cite any adopted exact evidence ID. This is a hard admission condition, not a collaboration preference."
          : "",
        collaborationGuidance
          ? `[COLLABORATION METHOD]\n${collaborationGuidance}`
          : "",
        workspaceInstructions
          ? `[LIVE WORKSPACE INSTRUCTIONS]\n${workspaceInstructions}`
          : "",
        ...(input.context.planPurpose ? ["The plan document must retain the confirmed choices, not label them assumptions. MAIN appends their canonical decision journal; do not repeat ID JSON. Use ask_plan_questions when a material method or scope decision remains. Answers provide information only; execution still requires separate exact Plan review."] : []),
      renderKnowledgeContextAnchor(input.context.knowledgeContext),
        renderPlanSkillContext(input.context, input.turn.userPrompt),
      ].join("\n"),
    },
    { role: "user", content: input.turn.userPrompt },
    ...(input.overview !== undefined ? [{
      role: "user" as const,
      content: `[E1] workspace overview\n${boundedPlanContent(input.overview, 12_000)}`,
    }] : []),
  ];
}

export function boundedPlanTranscript(
  messages: readonly AgentMessage[],
): AgentMessage[] {
  return [...messages];
}

export function planTextEnvelopeTranscript(messages: readonly AgentMessage[], tools: readonly ToolDefinition[],
  language: "zh" | "en", toolRequired = true): AgentMessage[] {
  return [
    ...messages,
    { role: "system", content: containsProviderTextEnvelopePrompt(language, toolRequired) },
    { role: "system", content: buildRuntimeV2TextEnvelopeCatalog(tools) },
  ];
}

export function compactRetainedPlanObservation(
  value: string,
  max: number,
): string {
  if (value.length <= max) return value;
  const window = Math.max(1, Math.floor((max - 120) / 3));
  const middle = Math.max(0, Math.floor((value.length - window) / 2));
  return [
    value.slice(0, window),
    "[Runtime v2 omitted unchanged middle context.]",
    value.slice(middle, middle + window),
    "[Runtime v2 omitted unchanged middle context.]",
    value.slice(-window),
  ].join("\n");
}

export function synthesisPlanTranscript(input: {
  readonly messages: readonly AgentMessage[];
  readonly evidence: readonly WorkPlanRuntimeEvidence[];
  readonly evidenceContents: ReadonlyMap<string, string>;
  readonly submissionRepairPending: boolean;
  readonly compactRecovery: boolean;
  readonly validationDiscoveryFocus?: boolean;
  readonly transport: PlanProviderTransport;
  readonly canAskPlanQuestions?: boolean;
  readonly phaseLanguage?: "zh" | "en";
}): AgentMessage[] {
  return [
    ...input.messages,
    {
      role: "system",
      content: [
        buildRuntimeLanguageDirective(input.phaseLanguage || "zh"),
        input.canAskPlanQuestions && (input.transport === "structured_response"
          ? "If the evidence leaves a material user-visible, scope, or acceptance choice unresolved, put the focused questions in questions before drafting any detailed implementation or validation. Use the request, confirmed answers, and safe reads to settle discoverable facts first."
          : PLAN_CLARIFICATION_GUIDANCE),
        input.submissionRepairPending
          ? input.transport === "structured_response"
            ? "Correct the rejected WorkPlan using the exact feedback and retained source receipts."
            : "Correct the rejected WorkPlan using the exact feedback and retained source receipts. Authorized read-only tools remain available when one named missing path, range, or fact is needed to repair the plan."
          : "Synthesize the retained source receipts into one evidence-grounded WorkPlan.",
        input.transport === "structured_response"
          ? "Return exactly one JSON object matching the supplied runtime_v2_work_plan_submission schema, without prose or Markdown fences."
          : "Read only a specific missing fact, or call submit_runtime_v2_work_plan with the complete plan.",
        input.validationDiscoveryFocus && "Capability searches repeated the same result. Use an available read for a concrete missing validation fact, ask about a consequential validation choice if needed, or resubmit with a demonstrably runnable check. Keep the implementation scope and do not invent capabilities.",
        PLAN_ASSUMPTION_GUIDANCE,
        "Keep each step focused on one clear file-responsibility boundary with concrete symbol/behavior edits, and explicitly declare dependsOn 0-based step indexes between shared interfaces/base classes, consumer modules, and final assembly entrypoints; omitted dependsOn means [] (no dependencies) and is never auto-inferred. Preserve every admitted criterion and bounded validation. Cite the exact IDs of any adopted child evidence. A rejected submission is not a new fact or approval.",
      ].filter(Boolean).join(" "),
    },
  ];
}

export {
  decodeExactStructuredPlanResponse,
  decodeStructuredPlanArguments,
  safeJsonParse,
  workPlanDraftFromSubmission,
} from "./workPlanSubmission";

export function isPlanProviderRequestTimeout(
  error: unknown,
  requestSignal: AbortSignal,
  parentSignal: AbortSignal,
): boolean {
  if (parentSignal.aborted) return false;
  if (requestSignal.aborted) return true;
  const name = error instanceof Error ? error.name : "";
  const detail = error instanceof Error ? error.message : String(error || "");
  return name === "AbortError" ||
    /\b(?:STREAM|HTTP|PROVIDER)[A-Z0-9_ -]*TIMEOUT\b/i.test(detail) ||
    /\b(?:timed?\s*out|timeout)\b/i.test(detail);
}


export function planProviderResponseDiagnostics(input: {
  readonly protocolViolation: StreamResult["protocolViolation"];
  readonly clientStopReason: StreamResult["clientStopReason"];
  readonly outputTruncated: boolean;
  readonly adaptedToolCallCount: number;
  readonly structuredResponseAdapted: boolean;
}): RuntimeV2ProviderDiagnostic[] {
  return [
    ...(input.protocolViolation
      ? [{ code: input.protocolViolation, message: "Plan tool protocol mismatch", retryable: true }]
      : []),
    ...(input.outputTruncated && input.adaptedToolCallCount === 0
      ? [{
          code: "output_truncated",
          message: input.clientStopReason
            ? `Client ${input.clientStopReason} guard ended Plan output before a complete structured submission.`
            : "Plan output reached its token limit before a complete structured submission.",
          retryable: true,
        }]
      : []),
    ...(input.structuredResponseAdapted
      ? [{
          code: "structured_response_adapted",
          message: "A complete schema-bound response was normalized as the sole Plan submission.",
          retryable: false,
        }]
      : []),
  ];
}
