// lib/toolSchemas.ts
// Tool definitions in OpenAI-compatible format for native function calling.
// This is what Ollama / LM Studio / OpenAI expect in the `tools` parameter.
// ────────────────────────────────────────────────────────────────────

import { MAX_IMAGE_FINDINGS_LENGTH, MAX_IMAGE_PATH_LENGTH, MAX_REVIEW_IMAGES } from "./runtime/imageAcceptance";
import { RUNTIME_V2_SUBAGENT_READ_SCOPE_CHARS, RUNTIME_V2_SUBAGENT_MAX_WRITE_PATHS } from "./runtime/contracts";
import { MAIN_CONTROL_CATALOG, MAIN_CONTROL_TOOLS, MAIN_PANELS, MAIN_PREFERENCES } from "./mainOperations";
import type { Skill } from "./appTypes";
import type { MCPTool } from "./mcpClient";
import { TOOL_SEARCH_DEFINITION } from "./toolSearch";
import { RESTRICTED_SHELL_SYNTAX } from "./toolExecutionContract";
import {
  MAX_COMMAND_SCREENSHOT_CANDIDATES,
  SUPPORTED_BROWSER_INTERACTION_ACTION_KINDS,
  SUPPORTED_DESKTOP_INTERACTION_ACTION_KINDS,
  SUPPORTED_INTERACTION_ASSERTION_KINDS,
} from "./validationContract";

export interface ToolParameterSchema {
  type?: string;
  description?: string;
  /**
   * Internal execution-identity annotation. Optional arguments equal to this
   * value are canonicalized as omitted before replay detection. Schema
   * normalization removes the annotation before any provider request.
   */
  runtimeIdentityDefault?: unknown;
  enum?: string[];
  properties?: Record<string, ToolParameterSchema>;
  items?: ToolParameterSchema;
  required?: string[];
  minItems?: number;
  maxItems?: number;
  maxLength?: number;
  anyOf?: ToolParameterSchema[];
  not?: ToolParameterSchema;
  additionalProperties?: boolean | ToolParameterSchema;
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, ToolParameterSchema>;
      required: string[];
      additionalProperties?: ToolParameterSchema["additionalProperties"];
    };
  };
}

export const SUBMIT_PLAN_CANDIDATE_TOOL_NAME = "submit_plan_candidate";

export const RUN_COMMAND_SHELL_CONTRACT = [
  "仅运行会自行结束的构建、测试或诊断。前台与后台均不支持常驻服务或监听。写入已知文本时，若有 write_file(path, content) 就直接使用，不要用 cat >、echo 重定向或 <<EOF。程序的标准输入用 input，目录用 cwd。",
  "测试本地网页先确认项目脚本。若桌面应用有独立的 Vite 脚本，优先用已授权的浏览器工具托管前端服务并做无头验证。",
  RESTRICTED_SHELL_SYNTAX,
  "工具可用时，查工作区路径用 glob_search，查内容用 grep_search。Shell 不展开模式，可交给程序匹配，如 find src -name '*.ts' 或 grep -r --include='*.ts' 'TODO' src。",
  "单文件判断用 test -f src/a.ts，批量逻辑用 python3 -c 或 node -e 的单引号代码参数。验收命令直接运行，失败须非零退出，勿接 | tail。",
].join(" ");

const PLAN_EXPECTED_SCALAR_SCHEMA = {
  anyOf: [
    { type: "string" },
    { type: "number" },
    { type: "boolean" },
    { type: "null" },
  ],
  description: "Expected scalar value. Strings, numbers, booleans, and null use the same contract on native-tool and text-envelope transports.",
};

const PLAN_READINESS_EXPECTED_SCALAR_SCHEMA = {
  anyOf: [
    { type: "string" },
    { type: "number" },
    { type: "boolean" },
  ],
  description: "Expected service-readiness value. Strings, numbers, and booleans use the same contract on native-tool and text-envelope transports.",
};

const PLAN_INTERACTION_ASSERTION_SCHEMA = {
  type: "object",
  properties: {
    kind: {
      type: "string",
      enum: [...SUPPORTED_INTERACTION_ASSERTION_KINDS],
    },
    target: { type: "string" },
    afterActionId: {
      type: "string",
      description: "ID of the action that must precede and cause this assertion. Required whenever actions are present.",
    },
    expected: { ...PLAN_EXPECTED_SCALAR_SCHEMA },
  },
  required: ["kind", "target"],
};

function planInteractionActionSchema(kinds: readonly string[]) {
  return {
    type: "object",
    properties: {
      id: {
        type: "string",
        description: "Stable action ID. Required so a post-action assertion can name the exact causal action.",
      },
      kind: {
        type: "string",
        enum: [...kinds],
      },
      target: { type: "string" },
    },
    required: ["id", "kind", "target"],
  };
}

const PLAN_VALIDATION_PRIMITIVE_SCHEMA = {
  description: "Tagged validation primitive. Select exactly one kind branch and provide every field required by that branch; shared typed ingress performs semantic validation after transport decoding.",
  oneOf: [
    {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["finite_command"] },
        command: { type: "string" },
        cwd: { type: "string" },
        timeoutMs: { type: "number" },
        description: { type: "string" },
      },
      required: ["kind", "command"],
    },
    {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["service_observation"] },
        launchCommand: { type: "string" },
        cwd: { type: "string" },
        ownerKey: { type: "string" },
        readiness: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["process_status", "output_pattern", "port", "custom"] },
            expected: { ...PLAN_READINESS_EXPECTED_SCALAR_SCHEMA },
            target: { type: "string" },
          },
          required: ["kind", "expected"],
        },
        description: { type: "string" },
      },
      required: ["kind", "launchCommand", "ownerKey", "readiness"],
    },
    {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["browser_interaction"] },
        actions: {
          type: "array",
          items: planInteractionActionSchema(SUPPORTED_BROWSER_INTERACTION_ACTION_KINDS),
        },
        assertions: {
          type: "array",
          minItems: 1,
          items: PLAN_INTERACTION_ASSERTION_SCHEMA,
        },
        requireCausalAssertion: { type: "boolean" },
        description: { type: "string" },
      },
      required: ["kind", "actions", "assertions"],
    },
    {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["desktop_interaction"] },
        actions: {
          type: "array",
          items: planInteractionActionSchema(SUPPORTED_DESKTOP_INTERACTION_ACTION_KINDS),
        },
        assertions: {
          type: "array",
          minItems: 1,
          items: PLAN_INTERACTION_ASSERTION_SCHEMA,
        },
        requireCausalAssertion: { type: "boolean" },
        description: { type: "string" },
      },
      required: ["kind", "actions", "assertions"],
    },
    {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["assertion"] },
        acceptance: {
          type: "string",
          enum: ["advisory"],
          description: "Standalone assertions are non-blocking observations and never close Plan acceptance.",
        },
        target: { type: "string" },
        matcher: {
          type: "string",
          enum: ["equals", "not_equals", "contains", "matches", "exists", "not_exists", "runtime_result"],
        },
        producer: {
          type: "string",
          enum: ["runtime_evidence_ledger", "workspace_file_state", "artifact_store"],
        },
        expected: { ...PLAN_EXPECTED_SCALAR_SCHEMA },
        description: { type: "string" },
      },
      required: ["kind", "acceptance", "target", "matcher", "producer"],
    },
    {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["advisory"] },
        note: { type: "string" },
        owner: { type: "string", enum: ["user", "external", "runtime"] },
        description: { type: "string" },
      },
      required: ["kind", "note"],
    },
  ],
};

/**
 * Runtime-control tool used only after Plan evidence has been frozen.  The
 * schema mirrors TypedPlanDraftV1 and makes each primitive's required field
 * shape explicit. Shared typed ingress still owns semantic, causal, and
 * acceptance-capability validation so every provider follows the same
 * validate/seal/render path.
 */
export const SUBMIT_PLAN_CANDIDATE_TOOL_DEFINITION = {
  type: "function",
  function: {
    name: SUBMIT_PLAN_CANDIDATE_TOOL_NAME,
    description: "Submit the complete typed Plan graph for runtime validation and review. This is a runtime control action: it never writes files or executes the Plan. Submit one complete replacement object; use textual <user_options> instead only when a genuinely user-owned choice blocks planning.",
    parameters: {
      type: "object",
      properties: {
        schemaVersion: {
          type: "number",
          description: "Typed Plan draft schema version. Must be 2.",
        },
        evidenceRefs: {
          type: "array",
          description: "Frozen evidence IDs used by this Plan, such as E1. Include every E listed by runtime Q coverage obligations.",
          items: { type: "string" },
        },
        goalEvidenceBases: {
          type: "array",
          description: "Explicit semantic G-to-B mapping. Assign every required B and at least one selected B to every G. Optional B may be omitted; one G may use several B, but one B cannot be assigned to different goals.",
          items: {
            type: "object",
            properties: {
              goalRef: { type: "string" },
              componentRef: { type: "string" },
              evidenceRefs: { type: "array", items: { type: "string" } },
              ownerRefs: { type: "array", items: { type: "string" } },
              relationRefs: { type: "array", items: { type: "string" } },
              diagnosisRefs: { type: "array", items: { type: "string" } },
            },
            required: ["goalRef", "componentRef", "evidenceRefs", "ownerRefs", "relationRefs", "diagnosisRefs"],
          },
        },
        summary: {
          type: "array",
          description: "Short review summary lines. May be empty.",
          items: { type: "string" },
        },
        diagnoses: {
          type: "array",
          description: "Root-cause or inference nodes with explicit evidence and goal edges.",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Unique R-number ID, for example R1." },
              text: { type: "string", description: "Diagnosis statement." },
              certainty: {
                type: "string",
                enum: ["observed", "inferred", "hypothesis"],
                description: "Evidence status of this diagnosis.",
              },
              evidenceRefs: { type: "array", items: { type: "string" } },
              goalRefs: { type: "array", items: { type: "string" } },
              chainRefs: { type: "array", items: { type: "string" } },
            },
            required: ["id", "text", "certainty", "evidenceRefs", "goalRefs", "chainRefs"],
          },
        },
        changes: {
          type: "array",
          description: "Explicit change operations. A non-mutation Plan may leave this empty and use decisions.",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Unique C-number ID, for example C1." },
              text: { type: "string", description: "Concrete change description." },
              targetRef: { type: "string", description: "Exact target path or boundary from frozen evidence." },
              targetOwnerRef: { type: "string", description: "For create only: an existing evidence-backed owner in the same boundary." },
              operation: {
                type: "string",
                enum: ["modify", "create", "delete", "preserve"],
              },
              evidenceRefs: { type: "array", items: { type: "string" } },
              diagnosisRefs: { type: "array", items: { type: "string" } },
              goalRefs: { type: "array", items: { type: "string" } },
              expectedOutcome: { type: "string", description: "Observable outcome of this change." },
              relationships: { type: "array", items: { type: "string" } },
              plannedValidationHarness: {
                type: "object",
                description: "Optional future executable harness created or modified by this C. V must bind it with harnessChangeRef and a structurally matching finite command.",
                properties: {
                  surface: { type: "string", enum: ["browser", "desktop"] },
                  ownerRef: { type: "string", description: "Evidence-backed owner; for create match targetOwnerRef, for modify match targetRef." },
                  binding: {
                    oneOf: [{
                      type: "object",
                      properties: {
                        kind: { type: "string", enum: ["direct_target"] },
                        targetRef: { type: "string" },
                      },
                      required: ["kind", "targetRef"],
                    }, {
                      type: "object",
                      properties: {
                        kind: { type: "string", enum: ["manifest_script"] },
                        manifestRef: { type: "string" },
                        scriptName: { type: "string" },
                      },
                      required: ["kind", "manifestRef", "scriptName"],
                    }],
                  },
                },
                required: ["surface", "ownerRef", "binding"],
              },
            },
            required: [
              "id",
              "text",
              "targetRef",
              "operation",
              "evidenceRefs",
              "diagnosisRefs",
              "goalRefs",
              "expectedOutcome",
            ],
          },
        },
        decisions: {
          type: "array",
          description: "Explicit design or preservation decisions.",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Unique D-number ID, for example D1." },
              text: { type: "string", description: "Decision statement." },
              disposition: { type: "string", enum: ["change", "preserve"] },
              evidenceRefs: { type: "array", items: { type: "string" } },
              diagnosisRefs: {
                type: "array",
                items: { type: "string" },
                description: "Covering R-number diagnoses for this disposition; required for relationship evidence.",
              },
              goalRefs: { type: "array", items: { type: "string" } },
            },
            required: ["id", "text", "disposition", "evidenceRefs", "diagnosisRefs", "goalRefs"],
          },
        },
        interfaces: {
          type: "array",
          description: "Public API, interface, or type impacts. May be empty.",
          items: { type: "string" },
        },
        validations: {
          type: "array",
          description: "Required validations or advisory observations with explicit V/G/C references and one runtime primitive each. Every goal still needs a required finite command or browser/desktop interaction. Interaction targets must come from runtime-observed interaction evidence and match the required execution surface.",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Unique V-number ID, for example V1." },
              goalRefs: { type: "array", items: { type: "string" } },
              changeRefs: { type: "array", items: { type: "string" } },
              primitive: PLAN_VALIDATION_PRIMITIVE_SCHEMA,
              harnessChangeRef: { type: "string", description: "Optional exact C reference that creates/modifies the planned executable harness used by this finite command." },
              expectedOutcome: { type: "string", description: "Decidable expected outcome." },
            },
            required: ["id", "goalRefs", "changeRefs", "primitive", "expectedOutcome"],
          },
        },
        assumptions: {
          type: "array",
          description: "Explicit non-blocking assumptions. May be empty.",
          items: { type: "string" },
        },
        blockingChoices: {
          type: "array",
          description: "Must be empty for submission. Use textual <user_options> instead when a real user choice blocks planning.",
          items: { type: "string" },
        },
      },
      required: [
        "schemaVersion",
        "evidenceRefs",
        "goalEvidenceBases",
        "summary",
        "diagnoses",
        "changes",
        "decisions",
        "interfaces",
        "validations",
        "assumptions",
        "blockingChoices",
      ],
    },
  },
} as unknown as ToolDefinition;

function cloneJsonValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneJsonValue(item)) as T;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, nested]) => [key, cloneJsonValue(nested)]),
    ) as T;
  }
  return value;
}

function normalizeToolSchemaNode(node: unknown): void {
  if (Array.isArray(node)) {
    node.forEach((item) => normalizeToolSchemaNode(item));
    return;
  }
  if (!node || typeof node !== "object") return;

  const schemaNode = node as Record<string, unknown>;
  delete schemaNode.runtimeIdentityDefault;
  const hasOwn = (key: string) => Object.prototype.hasOwnProperty.call(schemaNode, key);
  const hasDescription = typeof schemaNode.description === "string" && schemaNode.description.trim().length > 0;
  const hasType = typeof schemaNode.type === "string" && schemaNode.type.trim().length > 0;
  const hasNestedSchemaKeywords =
    hasOwn("properties") ||
    hasOwn("items") ||
    hasOwn("anyOf") ||
    hasOwn("oneOf") ||
    hasOwn("allOf") ||
    hasOwn("$ref") ||
    hasOwn("additionalProperties");

  if (schemaNode.type === "object") {
    const properties = schemaNode.properties;
    if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
      schemaNode.properties = {};
    }
    const required = schemaNode.required;
    if (!Array.isArray(required)) {
      schemaNode.required = [];
    }
  }

  if (hasDescription && !hasType && !hasNestedSchemaKeywords) {
    schemaNode.type = "string";
  }

  Object.values(schemaNode).forEach((value) => normalizeToolSchemaNode(value));
}

export function normalizeToolParametersSchema<T>(schema: T): T {
  const cloned = cloneJsonValue(schema);
  normalizeToolSchemaNode(cloned);
  return cloned;
}

export function normalizeToolDefinition(tool: ToolDefinition): ToolDefinition {
  return {
    ...tool,
    function: {
      ...tool.function,
      parameters: normalizeToolParametersSchema(tool.function.parameters),
    },
  };
}

export function normalizeToolDefinitions(tools: ToolDefinition[]): ToolDefinition[] {
  return tools.map((tool) => normalizeToolDefinition(tool));
}

export const READ_ONLY_SUBAGENT_TASK_KINDS = [
  "explore",
  "review",
  "validate",
] as const;

export const READ_ONLY_SUBAGENT_ACCESS_MODES = ["read"] as const;

export const RUNTIME_V2_SUBAGENT_TASK_KINDS = [
  ...READ_ONLY_SUBAGENT_TASK_KINDS,
  "implement",
] as const;

export const RUNTIME_V2_SUBAGENT_ACCESS_MODES = ["read", "write"] as const;

export const RUNTIME_V2_SUBAGENT_IMPLEMENTATION_OPERATIONS = [
  "create",
  "modify",
  "delete",
] as const;

const MAIN_CONTROL_PARAMETERS: Record<string, ToolParameterSchema> = {
  request_index: { type: "integer", description: "Zero-based requested operation index for multiple targets." },
  session_id: { type: "integer", description: "Positive sessionId of the target. Always pair with its session_epoch." },
  session_epoch: { type: "string", description: "Exact sessionEpoch from the same current session record." },
  storage_revision: { type: "integer", description: "Exact storageRevision returned with the target. Use zero only for a temporary conversation." },
  turn_id: { type: "string", description: "Exact turnId from the target session." },
  run_id: { type: "string", description: "Current runId for that turn." },
  attempt_id: { type: "string", description: "Current attemptId for the same run. Refresh the record after a retry." },
  title: { type: "string", description: "Nonempty conversation title." },
  activate: { type: "boolean", description: "Whether to switch the foreground to the new conversation." },
  message: { type: "string", description: "Nonempty instruction for the target conversation." },
  model_id: { type: "string", description: "Profile identifier from inspect_main (models[].id or reasoning[].modelId)." },
  reasoning_mode: { type: "string", description: "Local only. Use auto, on or off. Supply a mode or effort. With auto, omit effort or use auto." },
  reasoning_effort: { type: "string", description: "Use a level supported by the selected profile. Cloud profiles require effort and omit mode." },
  preference: { type: "string", enum: Object.keys(MAIN_PREFERENCES) },
  value: { description: "Choose a value from inspect_main.editable for this preference, preserving its JSON type.", anyOf: [{ type: "string" }, { type: "boolean" }] },
  enabled: { type: "boolean", description: "Desired state after the operation." },
  skill_id: { type: "string", description: "Exact installed skill ID from inspect_main.skills." },
  server: { type: "string", description: "Exact configured server name" },
  panel: { type: "string", enum: [...MAIN_PANELS] },
  path: { type: "string", description: "Workspace-relative path" },
  line: { type: "integer", description: "One-based line number." },
};
const MAIN_WORKBENCH_TOOLS: ToolDefinition[] = [...MAIN_CONTROL_TOOLS].map(([name, operation]) => {
  const { description, zh, fields, required } = MAIN_CONTROL_CATALOG[operation];
  const hint = fields.includes("session_id")
    ? " Take target identifiers from one list_workspace_sessions record or inspect_main.sessions in global chat."
    : " See inspect_main for available values.";
  return {
    type: "function",
    function: {
      name, description: zh + ". " + description + hint,
      parameters: { type: "object", additionalProperties: false, required,
        properties: Object.fromEntries([...fields, "request_index"].map(key => [key, MAIN_CONTROL_PARAMETERS[key]])) },
    },
  };
});

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  SUBMIT_PLAN_CANDIDATE_TOOL_DEFINITION,
  {
    type: "function",
    function: {
      name: "spawn_subagent",
      description: "将独立任务交给子智能体并行处理。默认只读。委派实现需有明确方案和互不重叠的精确文件目标，子任务暂存修改，主线程汇合时复核提交。",
      parameters: {
        type: "object",
        properties: {
          task_key: { type: "string", description: "当前父回合内稳定、简短且能表达职责的语义任务键" },
          task_kind: {
            type: "string",
            enum: [...RUNTIME_V2_SUBAGENT_TASK_KINDS],
            description: "子任务类型；explore/review/validate 为只读，implement 为明确方案下的受控实现",
          },
          objective: { type: "string", description: "子智能体要独立完成的明确目标" },
          delegation_reason: { type: "string", description: "可选：为什么该任务值得独立委派；省略时由运行时补充中性原因" },
          evidence_refs: { type: "string", description: "选择一个候选时填写该候选的全部证据 ID，逗号或换行分隔。自行调查时省略。" },
          parent_work: { type: "string", description: "主线程同时推进的独立工作。" },
          parent_paths: { type: "string", description: `父线程并行处理的独立路径，与 required_paths 不重叠，最多 ${RUNTIME_V2_SUBAGENT_READ_SCOPE_CHARS} 字符。` },
          success_criteria: { type: "string", description: "子任务的可验证交付标准。" },
          name: { type: "string", description: "可选显示名称，如 Euler；省略时由 MAIN 自动命名" },
          role: { type: "string", description: "可选角色，如 explorer、reviewer、tester、docs" },
          scope: { type: "string", description: "可选的职责边界说明；不能替代 objective 和 success_criteria" },
          required_paths: { type: "string", description: `子任务负责的工作区相对路径，逗号分隔，最多 ${RUNTIME_V2_SUBAGENT_READ_SCOPE_CHARS} 字符。` },
          allowed_paths: { type: "string", description: `默认与 required_paths 相同。需要辅助读取时，填写包含全部 required_paths 和辅助文件的完整范围，逗号分隔。只读最多 ${RUNTIME_V2_SUBAGENT_READ_SCOPE_CHARS} 字符，写入限获准文件且最多 ${RUNTIME_V2_SUBAGENT_MAX_WRITE_PATHS} 个。` },
          access_mode: {
            type: "string",
            enum: [...RUNTIME_V2_SUBAGENT_ACCESS_MODES],
            description: "explore/review/validate 使用 read；仅 implement 可使用 write",
          },
          implementation_operation: {
            type: "string",
            enum: [...RUNTIME_V2_SUBAGENT_IMPLEMENTATION_OPERATIONS],
            description: "implement 必填：该子任务负责 create、modify 或 delete 中的一类修改",
          },
          implementation_plan: {
            type: "string",
            description: "implement 必填：父线程基于证据形成的具体修改方案，必须说明责任边界和预期行为，不能只写‘修复问题’",
          },
          expected_output: { type: "string", description: "可选：汇合时需要返回的证据结构或判断；省略时返回带精确目标的来源证据" },
          depends_on: { type: "string", description: "可选，依赖的 collaboration task ID 或 task_key，逗号分隔" },
          independent_review_of: { type: "string", description: "可选；仅 reviewer 用于声明对指定 task ID/task_key 的有意独立复核" },
          goal_slice_id: { type: "string", description: "可选；仅 Goal 模式用于关联父级 goal slice，普通回合不要填写" },
        },
        required: ["objective", "required_paths"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "wait_subagents",
      description: "下一步需要子任务结果时再汇合。等待可选只读任务须用 subagent_ids 指定任务，并用 dependency 说明依赖其结果的动作。",
      parameters: {
        type: "object",
        properties: {
          subagent_ids: { type: "string", description: "填写 SUBAGENT_STARTED 返回的确切 ID，多个以逗号分隔。仅汇合强制任务或实施任务时可省略。" },
          collaboration_task_ids: { type: "string", description: "可选，逗号分隔的一次性任务 ID；可与 subagent_ids 二选一" },
          dependency: { type: "string", description: "等待可选只读任务时必填。描述依赖其交付的具体父线程动作。" },
          no_independent_work: { type: "boolean", description: "可选。已核对剩余工作，确认没有可独立推进的部分时填 true。仍需提供依赖说明和准确 ID。" },
          wait_mode: {
            type: "string",
            enum: ["all", "any"],
            description: "可选。默认 all（等待所有指定或活动子任务完成）。传 any 可在下一项子任务就绪时立即返回并提前核验提交，其余仍在运行的子任务继续后台执行。",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_subagent",
      description: "取消当前父回合中一个仍在活动的一次性子智能体。取消后该实例立即进入终态并关闭，永远不能再次激活；后续需要相似工作时必须创建新的语义任务。",
      parameters: {
        type: "object",
        properties: {
          subagent_id: { type: "string", description: "要取消的活动子智能体 ID" },
          collaboration_task_id: { type: "string", description: "也可使用该一次性任务 ID 定位；二者至少提供一个" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_directory",
      description: "列出一个目录的直接子项，子目录以 / 结尾。工作区根用 .。完全访问下可列出外部目录，返回绝对路径。",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "一个确切目录路径，不含通配符。",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "glob_search",
      description: "按名称查工作区路径。每次一个相对模式，如 src/**/*.tsx。** 须独占一段。即使完全访问也不接受绝对路径或 ..。不展开 {a,b}，多个模式分别调用。",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "从工作区根用 / 分段，* 匹配一段内的字符。递归会跳过依赖和生成目录，查其中内容时写明具体目录前缀。" },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep_search",
      description: "逐行搜索文件内容。query 是 Rust 正则，path 是一个确切文件或目录。递归跳过依赖和生成目录，可直接指定目标目录。工作区外搜索需要完全访问。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "如 (?i)error|warning。搜索字面文本须转义正则元字符。不支持前后查找或反向引用。" },
          path: { type: "string", description: "默认 .，不使用 glob 或 ..。工作区外用绝对路径。" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_search",
      description: "在公共网络上搜索当前、外部或网页相关信息。仅在用户开启网络后可用；返回标题、URL、摘要和来源。回答必须引用返回的来源 URL。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "搜索关键词或问题" },
          max_results: { type: "integer", description: "最多返回多少条结果（1–10，受当前用户配置上限约束）" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description: "读取指定 HTTP/HTTPS 网页正文。GitHub repo/blob/tree/raw 链接会优先走公开 GitHub API 或 raw 内容解析。仅在用户开启网络后可用；回答必须引用来源 URL。",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "要读取的 HTTP/HTTPS URL" },
          max_chars: { type: "number", description: "最多返回多少字符，默认 12000，最多 30000" },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "repo_map_status",
      description: "检查 MAIN 内置代码图谱索引状态。返回索引文件数量、符号数量、导入/调用关系数量和是否需要刷新。开箱即用，不依赖外部 codegraph 命令。",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "repo_map_search",
      description: "在本地代码图谱中定位符号。命中带 contentVersion 时含当前源码行区间，可将 selector 交给 read_file；其余位置是索引提示。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "符号、函数、组件、文件名或关键词" },
          kind: { type: "string", description: "可选，限制符号类型，如 function,class,interface,type,constant" },
          limit: { type: "number", description: "最多返回多少项，默认 12" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "repo_map_context",
      description: "根据任务描述从 MAIN 内置代码图谱组装小型上下文包。返回相关文件、符号、行号、导入/调用关系摘要；不会读取完整源码。",
      parameters: {
        type: "object",
        properties: {
          task: { type: "string", description: "当前要理解或修改的问题描述" },
          max_nodes: { type: "number", description: "最多返回多少个相关节点，默认 16" },
        },
        required: ["task"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "repo_map_files",
      description: "从 MAIN 内置代码图谱返回项目文件结构摘要。适合替代大范围目录扫描，默认只返回源码/测试/配置文件路径和符号数量。",
      parameters: {
        type: "object",
        properties: {
          filter: { type: "string", description: "可选，按路径或扩展名过滤" },
          max_depth: { type: "number", description: "可选，最大目录深度" },
          limit: { type: "number", description: "最多返回多少个文件，默认 80" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "repo_map_impact",
      description: "基于 MAIN 内置代码图谱估算修改某个符号或文件会影响哪些文件。返回导入者、被导入文件和相关测试候选。",
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", description: "符号名或文件路径" },
          depth: { type: "number", description: "影响关系遍历深度，默认 2" },
        },
        required: ["target"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "code_ast_query",
      description: "使用 Tree-sitter 解析单个源码文件的真实语法树，返回有界的声明节点、符号名、语法节点类型、位置、签名和语法错误统计。支持 TS/TSX/JS/JSX/Rust/Python/C#/Go；需要理解结构时优先于整文件读取。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "要解析的源码文件路径" },
          query: { type: "string", description: "可选，按符号名、签名或语法节点类型过滤" },
          kinds: { type: "string", description: "可选，逗号分隔的标准类型或语法节点类型，如 function,class,interface" },
          max_results: { type: "number", description: "最多返回多少个声明，默认 80，最大 200" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "find_symbol_references",
      description: "使用 Tree-sitter 在指定文件或目录中查找符号的语法级定义、导入、调用和引用，忽略注释与字符串。适合修改前定位影响点；同名标识符可能属于不同语义符号，存在歧义时需结合 AST 上下文或编译器验证。",
      parameters: {
        type: "object",
        properties: {
          symbol: { type: "string", description: "要精确匹配的标识符名称" },
          path: { type: "string", description: "可选，限制到某个源码文件或目录；默认整个工作区" },
          max_results: { type: "number", description: "最多返回多少个位置，默认 80，最大 200" },
        },
        required: ["symbol"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "按确切文件路径读取带版本的内容窗口。symbol 或行号可定位片段。同批读取共享窗口，大文件可能先返回符号目录。truncated 时可按 nextStartLine 或 nextStartChar 续读同一版本。工作区外的本机文件在完全访问下直接读取，其他模式需用户授权后通过附件副本读取。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件路径" },
          start_line: {
            type: "number",
            description: "可选，1-based 起始行号。适合读取报错行附近或继续读取 nextStartLine。",
          },
          end_line: { type: "number", description: "可选，1-based 结束行号。可与 start_line 搭配读取精确范围。" },
          max_lines: { type: "number", description: "可选，最多返回多少行。大文件默认只返回安全窗口；继续读取时通常传 nextStartLine 和 max_lines。" },
          start_char: { type: "number", description: "可选，0-based Unicode code-point 字符游标。仅用于 returnedCharRange/nextStartChar 续读；不要与行窗口参数混用。" },
          max_chars: { type: "number", description: "可选，字符窗口上限。与 start_char 配合可无损续读超长单行。" },
          view: { type: "string", enum: ["source"], description: "从文件开头读取原文窗口，即使文件有符号目录。" },
          symbol: { type: "string", description: "工作区内的限定符号名（如 PoolManager.Release）、目录返回的 selector 或 Markdown 标题。符号续读传同一 symbol、expected_version 和一个续读游标。显式行区间优先。" },
          expected_version: { type: "string", description: "可选，同版本继续读取时传入上次返回的 contentVersion。" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "inspect_images",
      description: "Read workspace images together. First send paths only to see numbered previews and compare actual pixels and silhouettes. For a requested artwork check, inspect equivalent views of all subjects together. After seeing the sheet, repeat the same paths with review and criterion_ids to record specific visual findings.",
      parameters: {
        type: "object",
        properties: {
          paths: { type: "array", items: { type: "string", maxLength: MAX_IMAGE_PATH_LENGTH }, minItems: 1, maxItems: MAX_REVIEW_IMAGES,
            description: "Workspace-relative PNG, JPEG or WebP paths in display order. Compare transparent individual sprites for silhouettes." },
          review: { type: "object", properties: {
            verdict: { type: "string", enum: ["pass", "fail"] },
            findings: { type: "string", maxLength: MAX_IMAGE_FINDINGS_LENGTH, description: "For each linked requirement, describe visible evidence in the numbered images and why it meets or misses that requirement." },
          }, required: ["verdict", "findings"] },
        },
        required: ["paths"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_document",
      description: "读取 EPUB、PPTX、PDF、DOCX、XLSX、CSV、TSV、HTML、Markdown 等文档内容，并返回提取文本与来源元数据（如章节标题、页码、sheet、单元格范围）。当 read_file 无法处理二进制/结构化文档时优先使用。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文档路径" },
          max_chars: { type: "number", description: "最多返回多少字符，默认约 6000" },
          max_blocks: { type: "number", description: "最多返回多少个结构化内容块，默认约 24" },
          row_offset: { type: "number", description: "对于 CSV/TSV/XLSX 等表格文档，可选：从第几行数据开始读取，默认 0" },
          max_rows: { type: "number", description: "对于 CSV/TSV/XLSX 等表格文档，可选：最多读取多少行数据窗口" },
          sheet: { type: "string", description: "对于 XLSX，可选：指定 sheet 名称" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "analyze_tabular_document",
      description: "对 CSV、TSV、XLSX 等表格文件做全表统计分析，返回总行数、列概况、缺失值、数值列统计、类别列高频值以及头尾样本行。适合大型表格的整体理解，不必先把整张表读进上下文。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "表格文件路径" },
          sheet: { type: "string", description: "对于 XLSX，可选：指定要分析的 sheet" },
          max_columns: { type: "number", description: "最多分析多少列，默认约 40" },
          sample_rows: { type: "number", description: "头部/尾部各保留多少样本行，默认约 5" },
          focus_columns: { type: "string", description: "可选，逗号分隔的列名，只分析这些列" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "query_tabular_document",
      description: "对 CSV、TSV、XLSX 表格做结构化查询，可按条件筛选、选列、排序、分页、分组聚合。适合回答“有多少行符合条件”“按课程汇总金额”“取前 20 条异常记录”这类问题。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "表格文件路径" },
          sheet: { type: "string", description: "对于 XLSX，可选：指定要查询的 sheet" },
          select_columns: { type: "string", description: "可选，逗号分隔的列名；聚合查询时也可填写分组列或聚合结果别名" },
          filters: { type: "string", description: "可选，JSON 数组字符串。每项形如 {\"column\":\"状态\",\"op\":\"=\",\"value\":\"completed\"}。支持 =, !=, >, >=, <, <=, in, not_in, contains, not_contains, starts_with, ends_with, is_empty, not_empty" },
          filter_logic: { type: "string", description: "多个 filters 的组合逻辑，and 或 or，默认 and" },
          group_by: { type: "string", description: "可选，逗号分隔的分组列名" },
          aggregations: { type: "string", description: "可选，JSON 数组字符串。每项形如 {\"op\":\"sum\",\"column\":\"金额\",\"as\":\"total_amount\"}。支持 count, sum, avg, mean, min, max, nunique" },
          sort_by: { type: "string", description: "可选，排序规则。可用 JSON 数组字符串 [{\"column\":\"金额\",\"direction\":\"desc\"}]，也可用简写 金额:desc,日期:asc" },
          row_offset: { type: "number", description: "可选，分页偏移量，默认 0" },
          limit: { type: "number", description: "可选，最多返回多少行结果，默认 50" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "index_workspace_documents",
      description: "扫描指定目录中的文档文件并生成索引摘要，适合先了解工作区里有哪些 PDF、DOCX、XLSX、CSV、TSV、TXT、MD 等资料，再决定深入读取哪些文件。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "要扫描的目录路径，默认当前工作区根目录" },
          max_files: { type: "number", description: "最多索引多少个文档，默认约 8" },
          max_chars_per_file: { type: "number", description: "每个文档返回多少预览字符，默认约 700" },
          extensions: { type: "string", description: "可选，逗号分隔的扩展名列表，如 pdf,docx,xlsx,csv" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "knowledge_search",
      description: "检索本条消息通过 # 选择的资料或当前工作区关联的引擎 API，返回目录候选和带版本、来源的正文片段。只有正文能用于核对声明。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "检索 API 时每次传一个完整符号，如 ObjectPool.Release 或 /Fortnite.com/Devices；检索个人资料时传相关关键词。" },
          limit: { type: "number", description: "最多返回多少个片段，默认 8，最多 16" },
          allow_web_fallback: { type: "boolean", description: "当前轮启用联网搜索时，设为 true 可在本地和官方目录找不到相应正文时通过搜索服务查找官方页面。" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "knowledge_get_excerpt",
      description: "展开本轮检索引用的正文，或按 sourceOverview.nextChunkId 继续读取同一来源。",
      parameters: {
        type: "object",
        properties: {
          source_id: { type: "string", description: "当前消息检索结果的 citation.sourceId" },
          chunk_id: { type: "string", description: "当前消息检索结果的 citation.chunkId、sourceOverview.nextChunkId，或传入 'outline' 获取该文档的完整章节目录与各章起始 chunk_id" },
        },
        required: ["source_id", "chunk_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "replace_in_file",
      description: "Copy the smallest block matching visible current source exactly once, including indentation and line breaks. For multiple workspace edits to one version, use separate hunks in apply_patch when available.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件路径" },
          search_text: { type: "string", description: "直接从当前源码复制的最小唯一旧代码块（必须逐字匹配，不要包含无关的未修改函数）" },
          replace_text: { type: "string", description: "新代码" },
        },
        required: ["path", "search_text", "replace_text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "新建文件或写入全文直接用本工具，包括 JSON、脚本和临时测试数据。多行原文放入 content，无需 Shell。覆盖已有文件需看到当前版本全文。局部修改用 replace_in_file，工作区内多处修改可用 apply_patch。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件路径" },
          content: { type: "string", description: "完整文件文本，保留换行。JSON 文件也传字符串。不要额外包裹代码围栏、Shell 命令或 EOF 标记。" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "apply_patch",
      description: "Apply one Codex patch with workspace-relative paths. Copy unique context and removed lines verbatim from visible current source, including indentation. Use separate @@ hunks. Deleting or moving files requires approval.",
      parameters: {
        type: "object",
        properties: {
          patch: { type: "string", description: "*** Begin Patch\n*** Update File: src/example.ts\n@@\n-old\n+new\n*** End Patch\nFor a move, follow the Update File line with *** Move to: src/new.ts and omit hunks to keep the contents. Standard ---/+++ unified diffs also work." },
        },
        required: ["patch"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_workspace_path",
      description: "Delete one exact workspace-relative file or, with Full Access, an absolute local file after one-shot destructive-operation review. Read it first. MAIN rechecks the version.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Exact workspace-relative path or, with Full Access, absolute local file path. No wildcards or parent traversal.",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_status",
      description: "从 MAIN 原生 Git 后端读取结构化工作区状态，包括分支、上游、ahead/behind、staged/unstaged/untracked/conflicted 数量和增删行统计。只读且无需 Shell；检查改动状态时优先使用。",
      parameters: {
        type: "object",
        properties: {
          include_stats: { type: "boolean", description: "是否计算增删行统计，默认 true" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_diff",
      description: "从 MAIN 原生 Git 后端读取 HEAD 到当前工作区的结构化差异，覆盖 staged、unstaged 和 untracked 文件，返回有界 unified hunks 与增删行统计。大仓库应传 path 或 filter 缩小范围；只读且无需 Shell。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "可选，只返回指定工作区相对文件" },
          filter: { type: "string", description: "可选状态组：changed、added、deleted、untracked" },
          context_lines: { type: "number", description: "每个变更块保留的上下文行数，默认 3，最大 12" },
          max_files: { type: "number", description: "最多返回多少个文件，默认 20，最大 60" },
          max_chars: { type: "number", description: "所有 diff hunk 的总字符预算，默认 24000，最大 80000" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "execute_command",
      description: "在集成 PTY shell 空闲时发送一条命令并短暂等待输出。适合启动开发服务器、交互式进程或需要保留终端上下文的命令；前台进程仍运行时会返回 PTY_BUSY，此时不得重发 shell 命令，应读取现有日志或用 send_pty_input 进行有意的交互。",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: RESTRICTED_SHELL_SYNTAX },
          description: { type: "string", description: "本次命令的简短目的说明。必须说明为什么要执行，供审批与审计显示。" },
          cwd: { type: "string", description: "工作区相对目录；工作区根目录用 `.`。不要使用绝对路径或 `..`。" },
          workdir: { type: "string", description: "cwd 的兼容别名；优先使用 cwd。" },
          wait_ms: { type: "number", description: "发送命令后等待多少毫秒再读取新增输出，默认 4000，最大 30000" },
          max_chars: { type: "number", description: "本次返回的新增终端输出最多多少字符，默认 8000" },
        },
        required: ["command", "description"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_pty_input",
      description: "向已有 PTY 前台进程发送原始输入。适合回答交互式提示或发送控制动作；Ctrl+C 优先传 control=interrupt，也兼容 input=CTRL_C。不会创建 PTY，也不会把输入解释为新的 shell 命令。",
      parameters: {
        type: "object",
        properties: {
          input: { type: "string", description: "要写入 PTY 的原始文本；Ctrl+C 可传 CTRL_C" },
          control: { type: "string", enum: ["interrupt"], description: "结构化控制动作；interrupt 表示单次 Ctrl+C" },
          append_newline: { type: "boolean", description: "普通文本输入后是否追加换行，默认 false；控制动作禁止追加换行" },
          wait_ms: { type: "number", description: "写入后等待多少毫秒再读取新增输出，默认 500" },
          max_chars: { type: "number", description: "本次返回的新增终端输出最多多少字符，默认 8000" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: [
        RUN_COMMAND_SHELL_CONTRACT,
        "返回 stdout、stderr、exitCode、timedOut、durationMs。删除单个文本文件用 delete_workspace_path。完全访问下删除目录或二进制文件时，先核实目标，再用确切路径请求审批。",
      ].join(" "),
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "单行 Shell 命令，只有带引号的参数可跨行。写文件请用编辑工具。依赖步骤用 &&。失败会跳过同批后续调用，独立读取可放在命令前。" },
          description: { type: "string", description: "本次命令的简短目的说明。必须说明为什么要执行，供审批与审计显示。" },
          cwd: { type: "string", description: "工作区相对目录，根目录用 `.`。完全访问时也可指定本机绝对路径。不要使用 `..`。" },
          workdir: { type: "string", description: "cwd 的兼容别名；优先使用 cwd。" },
          timeout_ms: { type: "number", description: "超时毫秒数，默认 60000，最大 600000（10 分钟）。等待工作区锁也会计时，实际执行受工具和当前任务的剩余时间限制。" },
          background: { type: "boolean", description: "可选，默认 false。仅用于耗时较长但会自行结束的任务（如下载大模型、长编译），交给运行时在后台托管执行并返回 job_id，之后用 wait_command_job 阻塞等待结果；不要用 nohup、& 或手写 sleep 轮询脚本。" },
          initial_wait_ms: { type: "number", description: "可选，仅配合 background=true 使用，启动后先等待的毫秒数（默认 5000，范围 500-30000）；若在此期间已结束则直接返回最终结果。" },
          input: { type: "string", description: "程序读取的标准输入，可传多行文本。例如 command 为 python3 - 时把脚本放在这里，不使用 heredoc。" },
          screenshot_paths: { type: "array", items: { type: "string" }, maxItems: MAX_COMMAND_SCREENSHOT_CANDIDATES,
            description: "仅当本条前台命令生成截图时指定预期输出的工作区相对路径。运行时核实文件变化后才会展示。" },
        },
        required: ["command", "description"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_isolated_test",
      description: "隔离运行局部测试。首次提供 files 或已读取的 sources。源码按工作区原相对路径复制，工程引用相对工程文件解析。命令从临时根执行，无 cwd，多行脚本放入 files。MAIN 自动清理。修正输入用 retry_from 和 edits。正式回归测试仍写入工作区，仅报告实际覆盖的范围。",
      parameters: {
        type: "object",
        properties: {
          sources: { type: "array", items: { type: "string" }, description: "本轮已读取或修改的工作区相对文件路径。复制时保留路径并核对版本。" },
          retry_from: { type: "string", description: "本轮回执的 test_id。复用临时输入、源码路径、预期输出和超时，按最新已知版本重新复制源码。重新提供命令和目的。" },
          edits: { type: "array", items: { type: "object", properties: {
            path: { type: "string" }, search_text: { type: "string" }, replace_text: { type: "string" },
          }, required: ["path", "search_text", "replace_text"], additionalProperties: false }, description: "按顺序精确替换临时文件中唯一匹配的片段。需指定 retry_from。" },
          files: { type: "array", items: { type: "object", properties: {
            path: { type: "string" }, content: { type: "string" },
          }, required: ["path", "content"], additionalProperties: false }, description: "新建或替换指定临时文件，路径不得与源码重叠。首次提供 files 或 sources。" },
          command: { type: "string", description: RESTRICTED_SHELL_SYNTAX + "无 cwd 参数，多行脚本请放入 files。断言失败时应非零退出。" },
          description: { type: "string", description: "测试目的与预期行为，供审批时查看。" },
          expected_stdout: { type: "string", description: "可选。MAIN 逐字核对完整 stdout，包括换行。只能证实输出是否一致。" },
          timeout_ms: { type: "integer", description: "可选，正整数毫秒。" },
        },
        required: ["command", "description"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "browser_evaluate",
      description: "使用 Playwright 打开本地页面进行浏览器级验证，返回 DOM、console、网络失败、空白页诊断、断言、交互元素候选定位器（含几何位置 rect）和截图证据。支持通过 start_command 托管启动本地开发/预览服务并在验证结束时自动终止进程组。确定性的 selector/验证规格错误会明确返回 validationSpecError；仅允许 localhost/127.0.0.1/[::1]/file://工作区内页面。",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "要打开的本地 URL，例如 http://localhost:5173 或工作区内 file:// 页面" },
          start_command: { type: "string", description: "可选，仅限本机回环 URL。MAIN 托管服务并自动停止，目录用 start_cwd。" + RESTRICTED_SHELL_SYNTAX },
          start_cwd: { type: "string", description: "可选，配合 start_command 使用的工作区相对目录，默认根目录 `.`。" },
          ready_timeout_ms: { type: "number", description: "可选，等待 start_command 监听本地端口的超时毫秒数，默认 20000，范围 1000-60000。" },
          actions: { type: "string", description: "可选，逐行 Playwright 动作 DSL：click: selector；hover: selector；right_click: selector；dblclick: selector；drag: selector => dx,dy | targetSelector；fill: selector => text；press: selector => Enter；select_file: selector => relative/file.csv；wait_for_selector: selector；wait_for_text: text（只检查 document.body 正文，不检查页面 title）。优先使用工具返回的 DOM/locator 事实，不要猜 selector。" },
          checks: { type: "string", description: "可选，逐行断言 DSL：text: 文本；not_text: 文本；selector: CSS；not_selector: CSS；visible: CSS；hidden: CSS；in_viewport: CSS；near: selectorA => selectorB[, maxPx]；rect_changed: CSS；media_ready: CSS；title: 文本；console: 文本；not_console: 文本；no_console_errors。验证交互效果时至少提供一个动作前为假、动作后为真的可观察断言；页面初始就成立的断言不能证明点击/输入生效。" },
          wait_for_text: { type: "string", description: "可选，打开页面后等待 document.body 正文中出现的文本；不能用页面标题，标题请使用 checks: title: 文本" },
          wait_for_selector: { type: "string", description: "可选，打开页面后等待出现的 CSS selector" },
          screenshot: { type: "boolean", description: "可选，是否保存全页截图到 .MAIN/browser-validation/ 作为验证证据，默认 true；仅在明确不需要视觉证据时设为 false" },
          fail_on_console_error: { type: "boolean", description: "可选，console error/pageerror 是否让验证失败，默认 true" },
          timeout_ms: { type: "number", description: "可选，单次浏览器验证超时时间，默认 15000，最大 180000" },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "computer_use",
      description: "在 macOS 上通过系统 Accessibility API 对真实桌面应用执行受限自动化，并返回结构化动作、断言、窗口/控件清单和可选窗口截图。该工具与浏览器验证分离且每次需要桌面控制审批；只接受固定动作 DSL，不执行模型提供的 AppleScript、shell 或任意坐标脚本。",
      parameters: {
        type: "object",
        properties: {
          app_name: { type: "string", description: "系统进程/应用显示名称，例如 MAIN 或 TextEdit。必须精确对应正在运行或要启动的应用。" },
          app_path: { type: "string", description: "可选，仅当 launch=true 时使用；必须是工作区内现有 .app 的相对路径。已安装应用按 app_name 启动时省略。" },
          launch: { type: "boolean", description: "可选，是否先启动应用，默认 false。已构建的工作区 .app 可配合 app_path 与 launch=true 启动；已运行的开发态应用可省略 launch 直接控制。" },
          activate: { type: "boolean", description: "可选，执行前是否将目标应用置于前台，默认 true。" },
          actions: { type: "string", description: "可选，逐行受限桌面动作 DSL：activate；inspect；click: 无障碍名称；right_click: 无障碍名称；fill: 无障碍名称 => 文本；press: Enter|Tab|Escape|Space|ArrowLeft|ArrowRight|ArrowUp|ArrowDown|Delete；wait_for: 可访问文本；wait: 毫秒；choose_file: 工作区相对文件。click/fill 使用 Accessibility 标签而非坐标。" },
          checks: { type: "string", description: "用于验收时必填。逐行断言 DSL：text: 文本；not_text: 文本；window: 标题；not_window: 标题；role: AXRole；not_role: AXRole；dialog: visible|hidden。交互验收使用动作前为假、动作后为真的可观察断言。" },
          screenshot: { type: "boolean", description: "可选，是否截取目标应用首个窗口到 .MAIN/desktop-validation/，默认 false。截图会捕获真实桌面内容，应仅在验收确有需要时开启。" },
          timeout_ms: { type: "number", description: "可选，整次桌面控制调用的总时间预算，默认 15000，最大 120000；预算耗尽会返回结构化 timeout，不会由宿主强杀后丢失诊断。" },
        },
        required: ["app_name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_pty_buffer",
      description: "读取当前 PTY 终端捕获缓冲区。兼容旧工具；如果只需要最近日志优先用 read_pty_tail，如果要读某次命令之后的新增内容优先用 read_pty_since。",
      parameters: {
        type: "object",
        properties: {
          max_chars: { type: "number", description: "最多返回多少字符；不传则返回当前缓冲区全部内容（可能被后端限制）" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_pty_tail",
      description: "可选等待后读取 PTY 终端最近的 N 个字符，并返回偏移量信息，适合查看最新日志、错误栈和长命令的尾部输出。",
      parameters: {
        type: "object",
        properties: {
          max_chars: { type: "number", description: "最多读取最近多少字符，默认 8000" },
          wait_ms: { type: "number", description: "读取前等待多少毫秒，让运行中的命令继续产生日志，默认 0，最大 30000" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_pty_since",
      description: "可选等待后读取 PTY 终端从指定 buffer offset 之后的新输出，返回 text、startOffset、endOffset、truncated 等信息。适合在 execute_command 前记录 offset，之后只检查新增日志。",
      parameters: {
        type: "object",
        properties: {
          offset: { type: "number", description: "从哪个 PTY buffer offset 开始读取" },
          max_chars: { type: "number", description: "最多返回多少字符，默认不截断" },
          wait_ms: { type: "number", description: "读取前等待多少毫秒，让运行中的命令继续产生日志，默认 0，最大 30000" },
        },
        required: ["offset"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_pty_status",
      description: "可选等待后检查集成 PTY 是否已启动、shell 是否可接受新命令、当前前台进程组/代次/三态所有权、捕获缓冲区 offset/字节数，以及最近少量输出。foregroundState=busy 表示前台进程占用，idle 表示 shell 空闲，unknown 表示平台不支持可靠识别。",
      parameters: {
        type: "object",
        properties: {
          wait_ms: { type: "number", description: "检查前等待多少毫秒，默认 0，最大 30000" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_project_skeleton",
      description: "查看工作区或子目录的结构。需要带文件行数、符号签名与行区间的目录导航时使用 detail: symbols，再用 read_file 读取相关源码。",
      parameters: {
        type: "object",
        properties: {
          depth: {
            type: "number",
            description: "目录遍历最大深度（默认 4）",
          },
          path: { type: "string", description: "可选，工作区内的子目录，默认根目录。" },
          detail: { type: "string", enum: ["tree", "symbols"], description: "可选，路径树或带文件行数与符号范围的骨架。" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_file_outline",
      description: "查看支持语言的文件结构和符号签名与行区间，供后续定位源码。",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "工作区内的文件路径。",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "inspect_main",
      description: "Inspect MAIN's live session identity, workbench, available models, skills, knowledge bases, MCP status and editable preferences. Returns identifiers, never secrets.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  ...MAIN_WORKBENCH_TOOLS,
  {
    type: "function",
    function: {
      name: "list_workspace_sessions",
      description: "列出当前工作区内的全部对话会话（合并内存实时状态与 SQLite 持久化记录），返回会话 ID、标题、实时运行状态、轮次数及最近提问/回答摘要。不会泄露其他工作区或全局聊天。",
      parameters: {
        type: "object",
        properties: {
          limit: {
            type: "number",
            description: "最多返回的会话数量（默认 20，最大 50）",
          },
          include_current: {
            type: "boolean",
            description: "是否包含当前正在进行的会话（默认 true）",
          },
          status_filter: {
            type: "string",
            enum: ["all", "running", "awaiting_approval", "idle", "error"],
            description: "可选，按实时运行状态过滤会话（默认 all）",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_workspace_session",
      description: "分页读取当前工作区内指定对话的回合记录、用户提问与助手最终回复摘要。支持超长会话向后翻页与字符预算控制。",
      parameters: {
        type: "object",
        properties: {
          session_id: {
            type: "number",
            description: "目标会话的数字 ID（可从 list_workspace_sessions 获取）",
          },
          limit_turns: {
            type: "number",
            description: "本次读取的回合数量（默认 10，最大 30）",
          },
          before_turn_index: {
            type: "number",
            description: "分页游标：只读取该索引之前的更早回合，省略则从最新回合开始",
          },
          include_tool_summaries: {
            type: "boolean",
            description: "是否附带每回合调用的工具名称与状态摘要（默认 false）",
          },
          max_chars: {
            type: "number",
            description: "返回正文的最大字符数预算（默认 16000，最大 32000）",
          },
        },
        required: ["session_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_workspace_sessions",
      description: "跨当前工作区的所有历史与实时对话检索关键词，或传入 query='*' / 'all' 获取全工作区各对话的汇总摘要以便整体总结。",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "搜索关键词（多个词用空格分隔），或传 '*' / 'all' 获取全工作区对话摘要",
          },
          offset: { type: "integer", description: "继续搜索上一页 nextOffset 后的会话" },
          limit_sessions: {
            type: "number",
            description: "最多扫描的最近会话数（默认 10，最大 25）",
          },
          limit_matches: {
            type: "number",
            description: "最多返回的匹配片段数量（默认 20，最大 50）",
          },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "monitor_workspace_sessions",
      description: "监控当前工作区内多个并行对话会话的状态、当前回合进度、最近工具调用与结果摘要。传入 wait_ms > 0 时可等待子对话进入终态或任意状态变更后再返回。",
      parameters: {
        type: "object",
        properties: {
          session_ids: {
            type: "string",
            description: "可选，逗号分隔的数字会话 ID 列表。省略时，单独新建会话的请求只监控本轮已启动的任务，常规查询监控工作区内最近的相关会话。",
          },
          wait_ms: {
            type: "number",
            description: "可选，阻塞等待状态变化的毫秒数（0 到 30000，默认 0 立即返回快照）",
          },
          wait_for: {
            type: "string",
            enum: ["any", "all"],
            description: "当 wait_ms > 0 时等待任意一个被监控会话结束（any）还是全部结束（all，默认 all）",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_skill",
      description: "在 MAIN 中创建可复用的 Skill（每次需用户批准）。安装 GitHub 技能包只传 github_repository 和 scope='global'，可选 github_branch，无需 shell、预先下载或生成正文。自编技能需 name、description、content，默认写入工作区 `.agents/skills/<slug>/SKILL.md` 并注册，来源关闭时保持未激活。scope='global' 可注册为全局面板 Skill。",
      parameters: {
        type: "object",
        properties: {
          request_index: MAIN_CONTROL_PARAMETERS.request_index,
          name: {
            type: "string",
            description: "Skill 名称（如 code-review-checklist，不允许包含路径分隔符或 .system）",
          },
          github_repository: {
            type: "string",
            description: "Install the original public GitHub skills package using owner/repo or a github.com repository URL. Only global, manual activation. No inline content or overwrite.",
          },
          github_branch: {
            type: "string",
            description: "Optional GitHub branch (default main)",
          },
          description: {
            type: "string",
            description: "简洁说明该 Skill 解决什么问题及何时适用",
          },
          content: {
            type: "string",
            description: "Skill 的完整 Markdown 执行指南正文",
          },
          scope: {
            type: "string",
            enum: ["workspace", "global"],
            description: "保存范围：workspace（默认，需已打开工作区）或 global（面板全局可用）",
          },
          mode: {
            type: "string",
            enum: ["auto", "manual"],
            description: "激活方式：auto（默认，允许模型按描述自动匹配）或 manual（仅手动/点名触发）",
          },
          triggers: {
            type: "array",
            items: { type: "string" },
            description: "可选，关键词触发词列表",
          },
          overwrite: {
            type: "boolean",
            description: "同名 Skill 已存在时是否允许覆盖更新（默认 false）",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_workspace_session",
      description: "在当前工作区内新建一个独立的并行后台对话会话并投递初始任务，不会切换用户当前正在浏览的前台标签页。受最大并发数与禁止子会话递归派发限制。",
      parameters: {
        type: "object",
        properties: {
          request_index: { type: "integer", description: "Zero-based requested operation index for multiple targets." },
          title: {
            type: "string",
            description: "新建对话的简短标题（用于在会话列表与监控中识别）",
          },
          prompt: {
            type: "string",
            description: "仅复制用户原文中交给新会话执行的任务，保留原语言，去掉新建、命名、切换和等待指令。",
          },
          mode: {
            type: "string",
            enum: ["analyze", "execute"],
            description: "运行模式：analyze（默认，只读调研/分析）或 execute（可执行工作区操作）",
          },
        },
        required: ["title", "prompt"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_workspace_session_message",
      description: "向当前工作区内一个处于空闲状态的其他已有对话发送新消息并异步执行（禁止向当前正在执行的自身会话或正在运行中的会话投递）。",
      parameters: {
        type: "object",
        properties: {
          request_index: { type: "integer", description: "Zero-based requested operation index for multiple targets." },
          session_id: {
            type: "number",
            description: "目标已有对话的数字 ID",
          },
          session_epoch: { type: "string", description: "Exact sessionEpoch returned by list_workspace_sessions." },
          prompt: {
            type: "string",
            description: "发给目标会话的实际任务，保留用户原文中的范围和限制。",
          },
          mode: {
            type: "string",
            enum: ["analyze", "execute"],
            description: "本轮执行模式：analyze（默认，只读分析）或 execute（可执行修改）",
          },
        },
        required: ["session_id", "session_epoch", "prompt"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_workspace_session",
      description: "中止并取消当前工作区内某个其他正在运行的并行对话回合（不能取消发起请求的当前对话自身）。",
      parameters: {
        type: "object",
        properties: {
          request_index: { type: "integer", description: "Zero-based requested operation index for multiple targets." },
          session_id: {
            type: "number",
            description: "要停止的并行对话数字 ID",
          },
          session_epoch: { type: "string", description: "目标会话的 sessionEpoch" },
          turn_id: { type: "string", description: "当前目标 turnId" },
          run_id: { type: "string", description: "当前目标 runId" },
          attempt_id: { type: "string", description: "当前目标 attemptId" },
          reason: {
            type: "string",
            description: "可选，停止原因说明",
          },
        },
        required: ["session_id", "session_epoch", "turn_id", "run_id", "attempt_id"],
      },
    },
  },
  TOOL_SEARCH_DEFINITION,
];

// ── Skill → Tool Schema conversion ──────────────────────────────────

/** Convert a skill name to a valid OpenAI function name (snake_case). */
export function skillNameToToolName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_");
}

const DEFAULT_TOOL_PARAMETERS: ToolDefinition["function"]["parameters"] = {
  type: "object",
  properties: {
    input: { type: "string", description: "Input for this skill tool" },
  },
  required: [],
};

/**
 * Convert a tool-type Skill into an OpenAI ToolDefinition.
 * Returns null if the skill is not a tool-type or conversion fails.
 */
export function skillToToolDefinition(skill: Skill): ToolDefinition | null {
  if (skill.type !== "tool") return null;

  const toolName = skillNameToToolName(skill.name);
  if (!toolName) return null;

  let parameters = DEFAULT_TOOL_PARAMETERS;
  if (skill.toolParameters) {
    try {
      const parsed = JSON.parse(skill.toolParameters);
      if (parsed && typeof parsed === "object" && parsed.type === "object") {
        parameters = parsed;
      }
    } catch {
      // Invalid JSON — fall back to default
    }
  }

  return normalizeToolDefinition({
    type: "function",
    function: {
      name: toolName,
      description: skill.desc || skill.name,
      parameters,
    },
  });
}

/**
 * Convert an MCPTool (from MCP server discovery) into an OpenAI ToolDefinition.
 * MCP tools use `inputSchema` which follows JSON Schema — directly mappable
 * to OpenAI's `parameters` format.
 */
export function mcpToToolDefinition(tool: MCPTool): ToolDefinition | null {
  if (!tool.name) return null;

  const parameters = tool.inputSchema &&
    typeof tool.inputSchema === "object" &&
    tool.inputSchema.type === "object"
    ? {
        type: "object" as const,
        properties: (tool.inputSchema.properties ?? {}) as Record<
          string,
          { type: string; description?: string }
        >,
        required: (tool.inputSchema.required ?? []) as string[],
      }
    : {
        type: "object" as const,
        properties: {
          input: { type: "string", description: "Input for this tool" },
        },
        required: [] as string[],
      };

  return normalizeToolDefinition({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description || `MCP tool: ${tool.name}`,
      parameters,
    },
  });
}

/**
 * Build the merged tool definitions array: MCP tools (first) + built-in tools + active skill tools.
 * Placing MCP tools first ensures LLM tool callers prioritize MCP capabilities when active.
 */
export function buildToolDefinitions(skills: Skill[], mcpTools?: MCPTool[]): ToolDefinition[] {
  const skillTools = skills
    .filter((s) => s.active && s.type === "tool")
    .map(skillToToolDefinition)
    .filter((td): td is ToolDefinition => td !== null);

  const mcpToolDefs = (mcpTools ?? [])
    .map(mcpToToolDefinition)
    .filter((td): td is ToolDefinition => td !== null);

  return normalizeToolDefinitions([...mcpToolDefs, ...TOOL_DEFINITIONS, ...skillTools]);
}
