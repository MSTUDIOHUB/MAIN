import { MAIN_OPERATION_INTENTS } from "./mainOperations";
import { SEMANTIC_ANSWER_FORMATS, SEMANTIC_WORK_TYPES } from "./runIntent";
import { TURN_CAPABILITIES } from "./turnCapabilities";

function record(properties: Record<string, unknown>) {
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

const capabilityList = { type: "array", items: { enum: TURN_CAPABILITIES } };

const semantic = record({
  objective: { type: "string" },
  workType: { enum: SEMANTIC_WORK_TYPES },
  answerFormat: { enum: SEMANTIC_ANSWER_FORMATS },
  requiredCapabilities: capabilityList,
  forbiddenCapabilities: capabilityList,
  approvalRequiredCapabilities: capabilityList,
});

// A bounded repair of an incomplete object. No task text, user data,
// concrete tool arguments or permission grants are filled in by the grammar.
// Keep the same semantic validator for both attempts and all providers.
export const INTENT_DECISION_FORMAT = {
  type: "json_schema",
  json_schema: {
    name: "decision",
    strict: true,
    schema: record({
      semantic,
      mainOperations: {
        type: "array",
        items: record({
          operation: { enum: MAIN_OPERATION_INTENTS },
          mode: { enum: ["analyze", "execute", "empty", "none"] },
          waitForResult: { type: "boolean" },
          source: { enum: ["currentRequest"] },
        }),
      },
    }),
  },
};

// The grammar always emits a mainOperations slot. A tool-free answer
// consumes only its semantic decision, never any suggested action or
// prepared text. Keep every restriction and reject malformed semantics
// through the regular validator. This projection can only remove authority.
export function projectRepairedDecision(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const { semantic, mainOperations } = raw as Record<string, unknown>;
  if (!semantic || typeof semantic !== "object" || !Array.isArray(mainOperations) || !mainOperations.length) return raw;
  const decision = semantic as Record<string, unknown>;
  if (decision.workType !== "answer" || !Array.isArray(decision.requiredCapabilities) ||
      decision.requiredCapabilities.length || "mainOperations" in decision) return raw;
  return { ...raw, mainOperations: [] };
}

export const INTENT_DECISION_INSTRUCTIONS = [
  "Interpret MAIN's current user request. Return one complete JSON object only, without Markdown fences or tool calls.",
  "你是 MAIN 应用的意图分类器。只判断 currentRequest 的真实意图。返回 JSON。",
  "第一步用 semantic.objective 简短说清用户真正的诉求，保留用户的否定和疑问。明确要求马上操作 MAIN 应用本身才用 workType=operate 和 requiredCapabilities=[\"external_interaction\"]。询问如何操作和说明、讨论、禁止操作、引用用 answer，不得代用户执行。操作项目文件的分析用 investigate，实施修改用 implement，制定计划用 plan。只列出实际必要的能力，另列出禁止的能力和必须先确认的能力。",
  "第二步判断是否要求立即操作工作台本身。询问用法、讨论、引用、举例、禁止操作、要求修改项目源代码、一般工作都必须返回 mainOperations=[]。只有明确指令才列出 mainOperations，每项选择一个 operation，可以是 " + MAIN_OPERATION_INTENTS.join(", ") + "。",
  "新建会话只用 new_session。先判断用户是否交给新会话具体工作。如果有，读文件、检查、回答问题用 mode=analyze，修改或执行命令用 mode=execute，要求结果或汇报则 waitForResult=true。同样适用于 send_workspace_session_message。若只是新建、命名或切过去，mode=empty。与新会话或分派无关的操作 mode=none。无关的布尔值均为 false。仅引用当前请求 source=currentRequest。",
  "用户没有明确禁止时 forbiddenCapabilities=[]。没有明确要求先问时 approvalRequiredCapabilities=[]。禁止或要求确认的能力必须由原文支持。",
  '先判断交付位置。项目文件输出用 workType="implement"、answerFormat="answer" 并保留 workspace_write。仅需可下载的对话附件时，内置绘图、改图、像素图、SVG、文本或数据文件用 answerFormat="artifact"、workType="implement"、requiredCapabilities=[]。输入来自项目时加 workspace_read。内置绘图不需要外部生成器、脚本或技能。若已选或可用脚本型 Skill（selectedSkillDescriptions / availableScriptSkillDescriptions）需要执行脚本、调用外部生成器或保存工作区输出，且当前有工作区或完全访问权限，不要选 answerFormat="artifact"。修改项目、保存到本机路径仍需 workspace_write。',
].join("\n");

// A child with a bound request has no workbench controls. Only its own
// workspace task determines its acceptance channel and additional limits.
export const ASSIGNED_TASK_FORMAT = {
  type: "json_schema",
  json_schema: { name: "worker_decision", strict: true, schema: record({ semantic }) },
};

export const ASSIGNED_TASK_INSTRUCTIONS = [
  "Interpret MAIN's current user request. Return one complete JSON object only, without Markdown fences or tool calls.",
  "你是被委派工作的子会话。父会话已经负责新建、命名、派发和接收结果。只判断原请求中交给你的具体工作及其限制，不重复父会话的操作。",
  "semantic.objective 逐字摘录用户交给子会话的工作和要求返回的结果，省略父会话负责的创建和派发指令。执行命令用 workType=operate 和 requiredCapabilities=[\"command\"]。修改代码用 implement 和 workspace_write，读取文件用 investigate 和 workspace_read，解释用 answer。按实际任务列出所需能力。",
  "用户没有明确禁止时 forbiddenCapabilities=[]。没有明确要求先问时 approvalRequiredCapabilities=[]。禁止或要求确认的能力必须由原文支持。",
].join("\n");
