import type { ToolDefinition } from "../../lib/toolSchemas";
import { FINITE_CHECK_GUIDANCE, RESTRICTED_SHELL_SYNTAX } from "../../lib/toolExecutionContract";

export const SUBMIT_WORK_PLAN_TOOL_NAME = "submit_runtime_v2_work_plan";

export const SUBMIT_WORK_PLAN_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: SUBMIT_WORK_PLAN_TOOL_NAME,
    description:
      "提交可审阅的实现计划。必须提供 Markdown 方案说明（planMarkdown）、文件变更步骤（changes）及验证方式（validations）。主动核实可用的构建、测试或交互检查，将能判定通过或失败的检查写入 validations。请为每个步骤在 dependsOn 中显式声明前置依赖（省略 dependsOn 表示 [] 无依赖，运行时不会自动推断；共享接口/基类、消费模块与服务组装入口之间的依赖关系必须明确列出）。仅准则映射在省略时由运行时补充；不要编造命令。",
    parameters: {
      type: "object",
      properties: {
        planMarkdown: {
          type: "string",
          description:
            "清晰的 Markdown 计划正文（包含问题诊断、方案选型与取舍、文件职责边界 File Structure 与关键接口约定、主要风险与注意事项）。",
        },
        changes: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              title: { type: "string", description: "步骤简短标题" },
              operation: {
                type: "string",
                enum: ["modify", "create", "delete", "preserve"],
                description: "操作类型，默认为 modify",
              },
              targets: {
                type: "array",
                minItems: 1,
                items: { type: "string" },
                description: "涉及的工作区相对文件路径列表；单步尽量聚焦单一职责的精确文件集合，避免无关模块混入同一步骤，以便按 dependsOn 排序或互斥并行。",
              },
              change: {
                type: "string",
                description: "具体的代码或行为改动说明，写明目标符号/接口签名、核心逻辑决策与边界行为，避免“优化实现”类泛化描述。",
              },
              expectedOutcome: { type: "string", description: "可选，预期结果" },
              basis: {
                type: "array",
                items: { type: "string" },
                description: "可选，支撑该步骤的证据 ID（如 E1、E2）",
              },
              dependsOn: {
                type: "array",
                items: { type: "integer" },
                description: "前置步骤的零基索引，每个值必须小于当前步骤下标。例如 changes[0] 填 []，changes[1] 依赖它时填 [0]。先列共享接口或基类，再列消费和总装步骤。省略表示 []，运行时不会自动推断依赖。",
              },
              criterionIds: {
                type: "array",
                items: { type: "string" },
                description: "可选，对应的验收准则 ID，默认自动映射",
              },
            },
            required: ["targets", "change"],
          },
        },
        validations: {
          type: "array",
          minItems: 1,
          description: "必填，说明如何验证计划满足已接纳的验收准则；不要只在 Markdown 中描述验证。",
          items: {
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: ["finite_command", "browser", "desktop", "assertion", "advisory"],
                description: "finite_command 用于可判定成败的有限检查。browser 由 browser_evaluate 在本地网页执行，desktop 由 computer_use 操作真实桌面应用并逐次审批。交互验收需要操作和可观察断言。人工目检或截图说明用 advisory。assertion、advisory 不提供必要验收覆盖。Unity 或团结 PlayMode 的 useProjectEditor 路线必须使用 finite_command。计划阶段只描述验证，不执行。",
              },
              command: {
                type: "string",
                description: "finite_command 每项一条命令。" + FINITE_CHECK_GUIDANCE + RESTRICTED_SHELL_SYNTAX +
                  "项目 Editor PlayMode 必须填写 unity test . --mode PlayMode --filter SuiteName，将 SuiteName 换成计划实际覆盖的测试套件。",
              },
              cwd: { type: "string", description: "工作区相对目录，根目录用 ." },
              expectedTestCases: { type: "integer", description: "为 Unity 测试定义了确定的用例集时填正整数用例数。运行时要求该数量全部通过。" },
              useProjectEditor: { type: "boolean", description: "仅用于 Unity 或团结的 finite_command PlayMode 测试。true 时同时填写 command: unity test . --mode PlayMode --filter SuiteName、cwd: . 和正整数 expectedTestCases。在线和批处理共用工程版本、套件与用例数。" },
              expectedOutcome: {
                type: "string",
                description: "预期的验证通过结果与失败判据（能区分改动前后行为是否生效）。",
              },
              required: { type: "boolean", description: "可选，finite_command、browser、desktop 默认 true；assertion、advisory 始终为 false，即使填写 true。" },
              stepIndexes: {
                type: "array",
                items: { type: "integer" },
                description: "该检查覆盖的 changes[] 零基下标。Unity PlayMode 测试覆盖场景时也应引用创建场景和引导脚本的步骤。",
              },
              criterionIds: {
                type: "array",
                items: { type: "string" },
                description: "可选，对应的已接纳验收准则 ID；省略时自动映射。",
              },
            },
            required: ["expectedOutcome"],
          },
        },
        assumptions: {
          type: "array",
          items: { type: "string" },
          description: "可选，明确列出可直接采用的、容易调整的默认值。已确认的用户要求写入计划和验收标准，重大未决选择先提问。",
        },
        questions: {
          type: "array",
          items: { type: "string" },
          description: "可选，仅填写会阻止方案完成、且须用户回答的具体问题；运行时会展示问题并等待回答。工具可用时优先调用 ask_plan_questions。",
        },
      },
      required: ["planMarkdown", "changes", "validations"],
    },
  },
};
