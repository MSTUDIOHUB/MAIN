import {
  activeCollaboration, COORDINATE_SESSIONS, PREPARE_SESSION_CHANGE, sessionMemberFor,
} from "../../lib/sessionCollaboration";
import type { ToolDefinition } from "../../lib/toolSchemas";
import { isInvestigationOnlyExecute } from "../../lib/runtime-v2/completionRequirement";
import { RUNTIME_V2_WORKSPACE_SOURCE_TOOL_NAMES } from "../../lib/runtime-v2/workspaceReadPolicy";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { managedCaller } from "../managedSessionControl";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";

export const sessionCollaborationTools: ToolDefinition[] = [
  { type: "function", function: {
    name: COORDINATE_SESSIONS,
    description: "The current conversation coordinates this batch. Choose whether to assign independent implementation tasks from update_tasks or the approved plan. Keep inspections, simple work, commands and verification here. Members prepare drafts only. Wait for reports, review each edit against current source, then apply one draft or take the task back. Verify the actual project before concluding.",
    parameters: { type: "object", properties: {
      action: { type: "string", enum: ["assign", "wait", "status", "guide", "apply", "take_over", "cancel"],
        description: "Only assign creates members. Use wait for pending reports and status for existing draft IDs. Skip both when there are no assignments." },
      tasks: { type: "array", description: "For assign, choose distinct IDs with assignable_targets in the current checklist, including eligible in_progress changes. Limit targets to those files and specify them when specify_targets is true.",
        items: { type: "object", properties: {
          task_id: { type: "string" }, instruction: { type: "string", description: "Implementation details, constraints and acceptance criteria for this member." },
          targets: { type: "array", items: { type: "string" } },
        }, required: ["task_id"], additionalProperties: false } },
      task_id: { type: "string", description: "Task to guide, stop or take back. Cancel only at user request." },
      message: { type: "string", description: "guide only. Forward a clarification to a running member within its existing scope." },
      draft_id: { type: "string", description: "Exact reviewed draft from a report, for apply." },
      reason: { type: "string", description: "Why a task was stopped, returned or revised." },
    }, required: ["action"], additionalProperties: false },
  } },
  { type: "function", function: {
    name: PREPARE_SESSION_CHANGE,
    description: "Hand an edit to the coordinator without writing to the project. Read existing files first. Copy a unique exact search_text and supply its replacement as content. For a new file omit search_text. Use a complete, coherent draft per file. Report a blocker with message and blocked=true.",
    parameters: { type: "object", properties: {
      path: { type: "string" }, content: { type: "string" }, search_text: { type: "string" },
      message: { type: "string", description: "Brief progress report or decision needed from the coordinator." },
      blocked: { type: "boolean", description: "Set true only if you cannot proceed. This pauses your work until the coordinator replies, takes it back, or stops the batch. Finish independent work first." },
    }, required: ["message"], additionalProperties: false },
  } },
];

export function collaborationRole(input: Pick<RuntimeV2ExecutionPortsInput, "get" | "context">) {
  const state = input.get?.();
  if (!state || !input.context?.runWorkspace) return;
  if (sessionMemberFor(state, input.context)) return "member";
  if (activeCollaboration(state, input.context.turnId)) return "coordinator";
}

export function canCoordinate(input: RuntimeV2ExecutionPortsInput) {
  if (collaborationRole(input) !== "coordinator") return false;
  const state = aggregateForCurrentTurn(input);
  if (!state || managedCaller(input.get(), input.context.runSessionKey, input.context.turnId) ||
      isInvestigationOnlyExecute(state) || state.objective.capabilityRestrictions?.includes("workspace_write")) return false;
  const requirement = state.objective.completionRequirement;
  if (requirement?.kind === "requested_operation" && requirement.channel === "external" && requirement.mainOperations?.length) return false;
  return state.strategy === "execute" || state.strategy === "plan" && state.workPlan?.status === "approved";
}

export function memberToolAllowed(name: string) {
  return name === PREPARE_SESSION_CHANGE || RUNTIME_V2_WORKSPACE_SOURCE_TOOL_NAMES.has(name);
}
