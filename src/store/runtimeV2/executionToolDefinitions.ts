import { TOOL_DEFINITIONS, type ToolDefinition } from "../../lib/toolSchemas";
import { workspaceEditorObservationTools } from "../../lib/workspaceMcp";
import { UNITY_CREATE_SCENE_TOOL } from "../../lib/workspaceMutationTools";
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
} from "../../lib/runtime-v2/workspaceReadPolicy";
import {
  RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL,
} from "./executionContract";
import { RESOLVE_RUNTIME_V2_REVIEW_FINDING_TOOL_NAME, UPDATE_RUNTIME_V2_TASKS_TOOL_NAME } from "../../lib/runtime-v2";
import { UNITY_GAME_VIEW_DEFINITION } from "./executionUnityGameView";
import { ASK_USER_QUESTIONS } from "../../lib/userQuestions";
import { PLAN_QUESTION_TOOL } from "./planQuestionTool";

const EXECUTION_QUESTION_TOOL: ToolDefinition = {
  type: "function",
  function: {
    ...PLAN_QUESTION_TOOL.function,
    name: ASK_USER_QUESTIONS,
    description: "Ask for missing information or a decision. Call alone. For permission, propose the actual tool instead. MAIN will pause it for review.",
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
      "Share a compact checklist when useful. Update its progress as the work evolves.",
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
              id: { type: "string", description: "Stable task ID such as task-1." },
              title: { type: "string", description: "Short imperative task title (2-8 words) in the user's language." },
              kind: { type: "string", enum: ["inspect", "change", "compile", "verify"], description: "For automatic progress, distinguish file reads, edits, compilation and validation." },
              targets: { type: "array", minItems: 1, maxItems: 24, items: { type: "string", maxLength: 520 },
                description: "For inspect/change, list known workspace-relative file paths for progress tracking. Never grants permission." },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "completed", "skipped", "failed"],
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
  "read_document",
  "analyze_tabular_document",
  "query_tabular_document",
  "get_file_outline",
  "replace_in_file",
  "write_file",
  "apply_patch",
  "delete_workspace_path",
  "git_status",
  "git_diff",
  "run_command",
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
    description: "Request the user's approval to turn on Unity Official MCP in System Settings and discover its tools for this Unity 6 workspace. Use when the task needs an official Unity MCP capability.",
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
    RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL,
    RESOLVE_REVIEW_FINDING_TOOL,
    UPDATE_TURN_TASKS_TOOL,
    EXECUTION_QUESTION_TOOL,
    ...(loadSkillDefinition ? [loadSkillDefinition] : []),
  ].filter((definition) => {
    const name = definition.function.name;
    return RUNTIME_V2_CORE_TOOL_NAMES.has(name) || RUNTIME_V2_EDITOR_READ_TOOL_NAMES.has(name) ||
      (!!knowledgeContext?.references.length && knowledgeContext.state !== "stale" && knowledgeContext.state !== "error" && ["knowledge_search", "knowledge_get_excerpt"].includes(name)) ||
      (includeNetwork && RUNTIME_V2_WORKSPACE_NETWORK_READ_TOOL_NAMES.has(name));
  }).map((definition) => {
    if (definition.function.name === "spawn_subagent") {
      return {
        ...definition,
        function: {
          ...definition.function,
          description:
            "Give each child one independent goal verifiable from its assigned files. The parent checks external documentation and versions when available. Explore, review and validate are read-only. With an evidence-backed implementation contract, an implement child may stage one create/modify/delete transaction on exclusive file targets. Runtime commits it at join.",
          parameters: {
            ...definition.function.parameters,
            properties: {
              ...definition.function.parameters.properties,
              name: {
                type: "string",
                description:
                  "模型为当前按需子任务选择的真实显示名称；必填，不得由 Runtime 从目录名生成",
              },
              role: {
                type: "string",
                description:
                  "模型根据实际调查职责选择的角色；必填，如 event-flow reviewer 或 test analyst",
              },
              success_criteria: {
                type: "string",
                description:
                  "当前调查可判定的成功标准；必填，必须对应真实目标和可返回证据",
              },
              implementation_plan: {
                type: "string",
                description:
                  "implement 子任务必填：父线程已经形成的具体修改方案，含责任边界与预期行为；不得使用泛化的‘修复问题’",
              },
            },
            required: [
              "task_key",
              "task_kind",
              "name",
              "role",
              "objective",
              "success_criteria",
              "required_paths",
            ],
          },
        },
      };
    }
    if (definition.function.name === "wait_subagents") {
      return {
        ...definition,
        function: {
          ...definition.function,
          description:
            "Wait only for a result needed now. Optional read-only tasks require subagent_ids and dependency. Required tasks and staged writers may be joined together without IDs. Continue directly if a child fails.",
          parameters: {
            ...definition.function.parameters,
            properties: {
              ...definition.function.parameters.properties,
              subagent_ids: {
                type: "string",
                description:
                  "Exact handles from SUBAGENT_STARTED, comma-separated. Required for optional read-only tasks.",
              },
              collaboration_task_ids: {
                type: "string",
                description:
                  "Alias for subagent_ids. Use exact active handles.",
              },
            },
          },
        },
      };
    }
    if (definition.function.name !== "write_file") return definition;
    return {
      ...definition,
      function: {
        ...definition.function,
        description:
          "创建新文件或写入完整文件内容（写入前会自动记录 Checkpoint 快照；局部小改动也可使用 replace_in_file）。",
      },
    };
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
