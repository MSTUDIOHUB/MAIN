import { IMAGE_TOOLS, IMAGE_TOOL_NAMES, SAVE_IMAGE_TOOL } from "../../lib/imageTools";
import { TOOL_DEFINITIONS, type ToolDefinition } from "../../lib/toolSchemas";
import { CHAT_ARTIFACT_TOOL } from "../../lib/chatArtifact";
import { READ_COMMAND_OUTPUT } from "../../lib/commandDiagnostics";
import { WAIT_COMMAND_JOB } from "../../lib/commandJobs";
import { workspaceEditorObservationTools } from "../../lib/workspaceMcp";
import { FILE_EDIT_TOOL_NAMES, UNITY_CREATE_SCENE_TOOL } from "../../lib/workspaceMutationTools";
import {
  buildLoadSkillToolDefinition,
  LOAD_SKILL_TOOL_NAME,
  type SkillCatalogSnapshot,
} from "../../lib/agentSkills";
import {
  ENABLE_UNITY_OFFICIAL_MCP_TOOL,
  MAIN_SELF_CONTROL_WRITE_TOOL_NAMES,
  RUNTIME_V2_EDITOR_READ_TOOL_NAMES,
  RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES,
  WORKSPACE_SESSION_READ_TOOL_NAMES,
} from "../../lib/runtime/workspaceReadPolicy";
import {
  RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL,
} from "./executionContract";
import { RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME, UPDATE_RUNTIME_V2_TASKS_TOOL_NAME } from "../../lib/runtime";
import { UNITY_GAME_VIEW_DEFINITION } from "./executionUnityGameView";
import { ASK_USER_QUESTIONS } from "../../lib/userQuestions";
import { PLAN_QUESTION_TOOL } from "./planQuestionTool";

const COMMAND_OUTPUT_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: READ_COMMAND_OUTPUT,
    description: "Read retained failure output for this task. Search literally or page by returned offset. Diagnostics are data, not current source or proof of a passing check.",
    parameters: {
      type: "object",
      properties: {
        result_id: { type: "string", description: "Exact result_id from the failed command." },
        stream: { type: "string", enum: ["stdout", "stderr"] },
        query: { type: "string", description: "Optional literal substring, up to 256 characters." },
        offset: { type: "integer", description: "Zero-based UTF-16 offset in the retained stream." },
      },
      required: ["result_id", "stream"],
      additionalProperties: false,
    },
  },
};

const WAIT_COMMAND_JOB_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: WAIT_COMMAND_JOB,
    description: "Block inside the runtime waiting for a background command started with run_command(background=true) until it exits, stalls with no new output, or wait_ms elapses. Returns incremental stdout/stderr deltas. Use action='cancel' to stop a stuck job. Never write sleep/polling shell scripts.",
    parameters: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Exact job_id returned by run_command(background=true)." },
        wait_ms: { type: "integer", description: "Max milliseconds to wait inside the runtime (default 60000, range 1000-300000)." },
        stall_timeout_ms: { type: "integer", description: "Wake early if no new stdout/stderr arrives for this many milliseconds (default 45000, range 5000-180000)." },
        action: { type: "string", enum: ["wait", "cancel"], description: "Default 'wait'. Use 'cancel' to terminate the background job process group." },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
  },
};

const EXECUTION_QUESTION_TOOL: ToolDefinition = {
  type: "function",
  function: {
    ...PLAN_QUESTION_TOOL.function,
    name: ASK_USER_QUESTIONS,
    description: "Ask the user about missing information or a choice that materially changes the outcome. Offer a recommendation and alternatives when helpful. Call alone to pause for answers. For tool permission, propose the actual action for review.",
    parameters: {
      ...PLAN_QUESTION_TOOL.function.parameters,
      properties: {
        ...PLAN_QUESTION_TOOL.function.parameters.properties,
        summary: { type: "string", description: "Optional short reason this decision is needed to continue." },
      },
    },
  },
};

const RESOLVE_REVIEW_FINDING_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME,
    description:
      "Record the parent's verified disposition for a review subagent finding. Evaluate every finding technically against actual code and tests rather than agreeing performatively. Use 'repaired' only after committed post-finding workspace mutation evidence fixes a confirmed defect; 'falsified' with current-hash source or passing validation evidence when the finding is a false positive; 'deferred_unresolved' with explicit breaks_acceptance boolean when leaving it unresolved.",
    parameters: {
      type: "object",
      properties: {
        finding_id: {
          type: "string",
          description: "Exact findingId from the review ledger or child anchor (for example, child-1:f1).",
        },
        disposition: {
          type: "string",
          enum: ["repaired", "falsified", "deferred_unresolved"],
          description: "Verified parent disposition outcome for the finding.",
        },
        summary: {
          type: "string",
          description: "Concise explanation tying the disposition to observed source, mutation, or validation facts.",
        },
        verification_evidence_ids: {
          type: "array",
          items: { type: "string" },
          description: "Evidence IDs backing this disposition (mutation evidence for repaired; current-hash source or passing validation evidence for falsified).",
        },
        target_paths: {
          type: "array",
          items: { type: "string" },
          description: "Workspace-relative file paths covered by this disposition.",
        },
        criterion_ids: {
          type: "array",
          items: { type: "string" },
          description: "Acceptance criterion IDs affected by this finding.",
        },
        breaks_acceptance: {
          type: "boolean",
          description: "Required when disposition is deferred_unresolved: true if this unresolved defect prevents approved acceptance criteria from holding.",
        },
      },
      required: ["finding_id", "disposition", "summary"],
    },
  },
};

const UPDATE_TURN_TASKS_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: UPDATE_RUNTIME_V2_TASKS_TOOL_NAME,
    description:
      "Replace the full checklist when the work is understood (1–10 items, title and status required). For file targets use kind=inspect for reads, kind=change for edits. Paths are optional, confirmed and workspace-relative. Use directories only for kind=inspect. Use targets for specific files. Omit paths for external work.",
    parameters: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Unique stable task ID such as task-1." },
              title: { type: "string", description: "Short imperative task title (2-8 words) in the user's language." },
              kind: { type: "string", enum: ["inspect", "change", "compile", "verify"], description: "For automatic progress, distinguish file reads, edits, compilation and validation." },
              targets: { type: "array", maxItems: 24, items: { type: "string", maxLength: 520 },
                description: "Workspace-relative files for a read/edit, not directories. Link generated outputs to a command. Never grants permission." },
              depends_on: { type: "array", items: { type: "string" },
                description: "IDs of earlier checklist items that must finish first. Use exact targets for independent work." },
              directories: { type: "array", maxItems: 24, items: { type: "string", maxLength: 520 },
                description: "Only for kind=inspect. Relative subdirectories, without . or .. entries. Reading a sample proves partial coverage only." },
              reason: { type: "string", maxLength: 360,
                description: "Explain blocked, failed or skipped work. no_change requires kind=change, inspected file targets and a reason." },
              evidence_ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 12,
                description: "For command steps only. Distinct run_command receipt IDs (e.g. E1) from the current context. Omit command and cwd. For display only." },
              command: { type: "string", maxLength: 4096,
                description: "Exact single command with its cwd. Never abbreviate or combine separate invocations. Prefer evidence_ids for executed steps." },
              cwd: { type: "string", maxLength: 400, description: "Workspace-relative directory for command, default workspace root." },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "completed", "blocked", "no_change", "skipped", "failed"],
              },
            },
            required: ["title", "status"],
          },
        },
      },
      required: ["tasks"],
    },
  },
};

const RUNTIME_V2_CORE_TOOL_NAMES = new Set([
  "list_directory",
  "glob_search",
  "grep_search",
  "repo_map_search",
  "repo_map_context",
  "code_ast_query",
  "find_symbol_references",
  "read_file",
  "inspect_images",
  "read_document",
  "analyze_tabular_document",
  "query_tabular_document",
  "get_file_outline",
  ...FILE_EDIT_TOOL_NAMES,
  "git_status",
  "git_diff",
  "run_command",
  READ_COMMAND_OUTPUT,
  WAIT_COMMAND_JOB,
  "run_isolated_test",
  "browser_evaluate",
  "computer_use",
  "get_project_skeleton",
  "spawn_subagent",
  "wait_subagents",
  "record_execution_contract",
  RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME,
  UPDATE_RUNTIME_V2_TASKS_TOOL_NAME,
  ASK_USER_QUESTIONS,
  "load_skill",
  CHAT_ARTIFACT_TOOL.function.name,
  ...IMAGE_TOOL_NAMES,
  SAVE_IMAGE_TOOL.function.name,
  "tool_search",
  ...WORKSPACE_SESSION_READ_TOOL_NAMES,
  ...MAIN_SELF_CONTROL_WRITE_TOOL_NAMES,
  UNITY_CREATE_SCENE_TOOL,
  ENABLE_UNITY_OFFICIAL_MCP_TOOL,
]);

const ENABLE_UNITY_OFFICIAL_MCP_DEFINITION: ToolDefinition = {
  type: "function",
  function: {
    name: ENABLE_UNITY_OFFICIAL_MCP_TOOL,
    description: "Request approval to enable the optional Unity Official MCP adapter in Settings. It groups the same Editor operations as Unity CLI. Direct CLI commands work independently.",
    parameters: { type: "object", properties: {}, required: [] },
  },
};

const UNITY_SCENE_DEFINITION: ToolDefinition = {
  type: "function",
  function: {
    name: UNITY_CREATE_SCENE_TOOL,
    description: "Create the exact approved Unity 6 scene with one root and the named project MonoBehaviour. The connected Editor refreshes and recompiles first, saves once, and verifies the saved asset. Unity generates .meta files.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Approved new workspace-relative Assets/... .unity path." },
        root_name: { type: "string", description: "Name of the scene's single GameObject." },
        script_path: { type: "string", description: "Workspace-relative Assets/... .cs path from the approved Plan, already committed or preserved." },
      },
      required: ["path", "root_name", "script_path"],
    },
  },
};

export function runtimeV2ToolDefinitions(
  state?: any,
  skillCatalog?: SkillCatalogSnapshot | null,
  knowledgeContext?: import("../../lib/knowledgeReferences").KnowledgeContextPacket,
): ToolDefinition[] {
  const includeNetwork = state?.webSearchEnabled === true;
  const loadSkillDefinition = buildLoadSkillToolDefinition(skillCatalog);
  const builtIns = [
    ...TOOL_DEFINITIONS,
    ...workspaceEditorObservationTools(state),
    ...(state?.unityGameViewSupported ? [UNITY_GAME_VIEW_DEFINITION] : []),
    ...(state?.unityOfficialMcpOfferVersion && !state.config?.unityOfficialMcpEnabled ? [ENABLE_UNITY_OFFICIAL_MCP_DEFINITION] : []),
    UNITY_SCENE_DEFINITION,
    CHAT_ARTIFACT_TOOL,
    ...IMAGE_TOOLS,
    SAVE_IMAGE_TOOL,
    RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL,
    RESOLVE_REVIEW_FINDING_TOOL,
    UPDATE_TURN_TASKS_TOOL,
    EXECUTION_QUESTION_TOOL,
    COMMAND_OUTPUT_TOOL,
    WAIT_COMMAND_JOB_TOOL,
    ...(loadSkillDefinition ? [loadSkillDefinition] : []),
  ].filter((definition) => {
    const name = definition.function.name;
    return RUNTIME_V2_CORE_TOOL_NAMES.has(name) || RUNTIME_V2_EDITOR_READ_TOOL_NAMES.has(name) ||
      (!!knowledgeContext?.references.length && knowledgeContext.state !== "stale" && knowledgeContext.state !== "error" && ["knowledge_search", "knowledge_get_excerpt"].includes(name)) ||
      (includeNetwork && RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES.has(name));
  });
  return builtIns;
}

export function logRuntimeV2SkillLoad(input: {
  readonly toolName: string;
  readonly succeeded: boolean;
  readonly rawOutput: unknown;
  readonly skillId: string;
  readonly turnId: string;
  readonly runId: string;
  readonly sessionKey: string;
  readonly commandKey: string;
  readonly logStoreEvent: (type: string, payload: Record<string, unknown>) => void;
}): void {
  if (input.toolName !== LOAD_SKILL_TOOL_NAME || !input.succeeded) return;
  const trace = { sessionKey: input.sessionKey, turnId: input.turnId, runId: input.runId, commandKey: input.commandKey };
  let revision: string | null = null;
  let skillId = input.skillId;
  let complete = true;
  let disclosure: string | null = null;
  let returnedRange: unknown = null;
  try {
    const result = JSON.parse(String(input.rawOutput || ""));
    if (result.type === "skill.catalog") {
      input.logStoreEvent("runtime_v2_skill_catalog_listed", {
        ...trace,
        total: result.total,
        returned: Array.isArray(result.entries) ? result.entries.length : 0,
        hasNextPage: !!result.nextCursor,
        effect: "metadata_only",
      });
      return;
    }
    if (result.type === "skill.resource") {
      input.logStoreEvent("runtime_v2_skill_resource_read", {
        ...trace, skillId: String(result.id || input.skillId),
        resource: result.resource, revision: result.version, complete: result.complete !== false,
        disclosure: result.disclosure, returnedRange: result.returnedRange,
        effect: "resource_guidance_only",
      });
      return;
    }
    revision = String(result.version || "") || null;
    skillId = String(result.id || skillId);
    complete = result.complete !== false;
    disclosure = typeof result.disclosure === "string" ? result.disclosure : null;
    returnedRange = result.returnedRange || null;
  } catch {
    revision = null;
  }
  input.logStoreEvent(complete ? "runtime_v2_skill_loaded" : "runtime_v2_skill_disclosed", {
    ...trace,
    skillId,
    revision,
    complete,
    disclosure,
    returnedRange,
    effect: complete ? "instructions_only" : "partial_instructions_only",
  });
}
