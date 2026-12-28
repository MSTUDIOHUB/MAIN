import { decodeSkillDraft } from "./skillMentions";

export type SubagentDelegationPreference =
  | "unspecified"
  | "forbidden"
  | "allowed"
  | "preferred";

/** Whether collaboration is merely available/preferred or explicitly required
 * by the user's admitted instruction. Preference and requirement are separate
 * facts: enabling the Composer switch must never manufacture a hard mandate. */
export type SubagentRequirement = "optional" | "required";

/** Structured Turn-admission authority; never infer this field from model prose. */
export type DiagnosisOutcomeRequirement = "required" | "optional";

export interface TurnInputContextSignals {
  imageParts: number;
  mentionedFilePaths: string[];
  attachedFilePaths: string[];
  subagentPreference: SubagentDelegationPreference;
  subagentRequirement: SubagentRequirement;
  diagnosisRequirement?: DiagnosisOutcomeRequirement;
}

export interface TurnInputContextLike {
  imageParts?: number;
  mentionedFilePaths?: string[];
  attachedFilePaths?: string[];
  subagentPreference?: SubagentDelegationPreference;
  subagentRequirement?: SubagentRequirement;
  diagnosisRequirement?: DiagnosisOutcomeRequirement;
}

// Match the action and its object in the same directive. A mention elsewhere
// in the prompt, an identifier, or an attribute of an agent conveys no policy.
const ZH_AGENT = String.raw`(?:(?:spawn[\s_-]?)?sub[\s_-]?agents?|子智能体|子代理|子\s*agents?|多智能体|多\s*agents?)(?![a-z0-9_]|\s*的)`;
const EN_AGENT = String.raw`(?:(?:spawn[\s_-]?)?sub[\s_-]?agents?|multi[\s_-]?agents?|multiple\s+agents?)\b(?!['’]s\b)`;
const ZH_OBJECT = String.raw`(?:只读\s*)?(?:(?:多|几|\d+|[一二三四五六七八九十两]+)\s*个\s*)?${ZH_AGENT}`;
const EN_OBJECT = String.raw`(?:(?:a|an|one|two|three|several|multiple|parallel|\d+)\s+)?${EN_AGENT}`;
const ZH_ACTION = String.raw`(?:使用|启用|开启|调用|创建|启动|派遣|委派)`;
const EN_ACTION = String.raw`(?:use|spawn|create|start|call)`;

// Restricting what a child may do does not prohibit starting one.
const SUBAGENT_FORBIDDEN_RE = new RegExp([
  String.raw`(?:不要|禁止|无需|不需要|别|不可|不能)\s*(?:再\s*)?${ZH_ACTION}\s*(?:任何\s*)?${ZH_OBJECT}`,
  String.raw`(?:不要|禁止|无需|不需要|别|不可|不能)\s*(?:任何\s*)?${ZH_OBJECT}\s*(?:参与|介入|协作|工作)?(?=$|[，,。.!！？?；;])`,
  String.raw`\b(?:do\s+not|don't)\s+(?:${EN_ACTION}|enable)\s+${EN_OBJECT}`,
  String.raw`\bwithout\s+(?:using\s+)?${EN_OBJECT}`,
  String.raw`(?:^|[.!?;]\s*)no\s+${EN_AGENT}(?:\s+(?:for|in|on)\s+(?:this\s+)?(?:turn|task|request))?(?=$|[.!?;])`,
].join("|"), "i");
const SUBAGENT_REQUIRED_RE = new RegExp([
  String.raw`(?:必须|务必|(?<!不)需要|请)\s*(?:(?:先|连续|立即|优先)\s*)*${ZH_ACTION}(?:\s*或\s*${ZH_ACTION})?\s*${ZH_OBJECT}`,
  String.raw`(?:必须|务必|(?<!不)需要|请)\s*把[^。.!！？?]{0,160}?(?:交给|委派给)\s*${ZH_OBJECT}`,
  String.raw`(?:^|[，,。.!！？?；;]\s*|(?:过程中|同时|另外|然后|并且|并|也|并行|协同)\s*)(?:也\s*)?(?:请\s*)?${ZH_ACTION}\s*${ZH_OBJECT}`,
  String.raw`\b(?:must|required\s+to|need\s+to|please)\s+(?:first\s+)?${EN_ACTION}(?:\s+or\s+${EN_ACTION})?\s+${EN_OBJECT}`,
].join("|"), "i");
const SUBAGENT_ACTION_RE = new RegExp([
  String.raw`(?:${ZH_ACTION}|交给|可用|可以用|允许用|让)\s*${ZH_OBJECT}(?:\s*(?:并行|协同|分工))?`,
  String.raw`\b(?:${EN_ACTION}|delegate\s+to)\s+${EN_OBJECT}`,
].join("|"), "i");
const PARALLEL_ACTION_RE = /(?:多|几|两|[二三四五六七八九十]|[2-9]|\d{2,})\s*个|并行|协同|分工|\b(?:two|three|several|multiple|parallel)\b/i;

type SubagentIntent = Pick<TurnInputContextSignals, "subagentPreference" | "subagentRequirement">;

/** Interpret text once at admission. A user prohibition, a request to
 * delegate and a session's internal scheduling policy are distinct facts. */
export function resolveTurnSubagentIntent(input: {
  rawUserInput: string;
  defaultPreference?: SubagentDelegationPreference;
  defaultRequirement?: SubagentRequirement;
}): SubagentIntent {
  const text = decodeSkillDraft(String(input.rawUserInput || "")).text.replace(/\s+/g, " ").trim();
  const subagentPreference = normalizeSubagentDelegationPreference(input.defaultPreference);
  const subagentRequirement = normalizeSubagentRequirement(input.defaultRequirement);
  const required = SUBAGENT_REQUIRED_RE.exec(text);
  const forbidden = SUBAGENT_FORBIDDEN_RE.exec(text);
  if (forbidden && (!required || forbidden.index > required.index)) {
    return { subagentPreference: "forbidden", subagentRequirement: "optional" };
  }
  if (required) return { subagentPreference: "preferred", subagentRequirement: "required" };
  const action = SUBAGENT_ACTION_RE.exec(text);
  if (action) {
    // Permission alone does not weaken a preference the user already selected.
    const preferred = subagentPreference === "preferred" || PARALLEL_ACTION_RE.test(action[0]);
    return { subagentPreference: preferred ? "preferred" : "allowed", subagentRequirement };
  }
  return { subagentPreference, subagentRequirement };
}

export function resolveSubagentDelegationPreference(rawUserInput: string): SubagentDelegationPreference {
  return resolveTurnSubagentIntent({ rawUserInput }).subagentPreference;
}

export function normalizeSubagentDelegationPreference(
  value: unknown,
): SubagentDelegationPreference {
  return value === "forbidden" || value === "allowed" || value === "preferred"
    ? value
    : "unspecified";
}

export function normalizeSubagentRequirement(
  value: unknown,
): SubagentRequirement {
  return value === "required" ? "required" : "optional";
}

export function resolveSubagentRequirement(rawUserInput: string): SubagentRequirement {
  return resolveTurnSubagentIntent({ rawUserInput }).subagentRequirement;
}

export function resolveEffectiveSubagentRequirement(input: {
  rawUserInput: string;
  defaultRequirement?: SubagentRequirement;
}): SubagentRequirement {
  return resolveTurnSubagentIntent(input).subagentRequirement;
}

export function resolveEffectiveSubagentDelegationPreference(input: {
  rawUserInput: string;
  defaultPreference?: SubagentDelegationPreference;
}): SubagentDelegationPreference {
  return resolveTurnSubagentIntent(input).subagentPreference;
}

/**
 * Give the model the collaboration method at Turn admission, before it has
 * chosen an inspection or implementation action. Tool schemas remain the
 * effect boundary; this text teaches decomposition and never requires a
 * spawn at a particular lifecycle stage.
 */
export function buildSubagentDelegationGuidance(input: {
  readonly preference: SubagentDelegationPreference;
  readonly requirement?: SubagentRequirement;
  readonly language: "zh" | "en";
  readonly scope?: "read_only" | "execution";
}): string {
  if (input.preference === "forbidden") {
    return input.language === "en"
      ? "The user explicitly disabled subagents for this turn."
      : "用户明确要求本轮不使用子智能体。";
  }
  if (
    input.preference !== "preferred" &&
    input.preference !== "allowed"
  ) {
    return "";
  }
  const availability = input.requirement === "required"
    ? input.language === "en"
      ? "The user explicitly requires delegation for this turn."
      : "用户已明确要求本轮委派工作。"
    : input.preference === "preferred"
    ? input.language === "en"
      ? input.scope === "execution"
        ? "The user prefers parallel work. A child can investigate files you have not read."
        : "The user prefers parallel work. Use spawn_subagent early for independent parts."
      : "用户已开启协作。能并行的独立工作可用 spawn_subagent 委派，子任务可以从未读文件开始。"
    : input.language === "en"
      ? "Collaboration is available for this turn."
      : "本轮允许按需协作。";
  const scopeGuidance = input.language === "en"
    ? "Give each child one independent goal it can verify from the assigned files. The parent checks external documentation and version-specific claims when it has access."
    : "每个子任务只处理一个能用指定文件核实的独立目标。外部资料可用时，由父线程查阅外部文档并核对版本。";
  const method = input.language === "en"
    ? [
        "Match the requested deliverable and depth. Give the child a clear question and exact paths.",
        input.requirement === "required" ? ""
          : "Delegation remains optional. For a simple or linear task, proceed directly.",
        input.scope === "read_only" ? "Child work is read-only."
          : input.requirement === "required"
          ? "Delegate implementation with an evidence-backed solution, operation, implementation_plan and every exact non-overlapping file target. Do not grant a directory. Runtime revalidates staged changes at join."
          : input.scope === "execution"
          ? "Children can gather initial evidence. When implement is available, assign independent non-overlapping files across parallel children from the contract or approved plan whenever free slots remain."
          : "Optional children are read-only and can gather initial evidence.",
        "The parent continues independent work, waits only when a child result becomes a dependency, integrates and verifies.",
      ].filter(Boolean).join(" ")
    : [
        "按用户要求的交付范围与深度，写清独立目标和准确路径（objective、required_paths）。",
        input.requirement === "required" ? "" : "简单或线性任务直接执行。",
        input.scope === "read_only" ? "子任务只读。"
          : input.requirement === "required"
          ? "父线程已形成证据化方案后，委派实现时指定操作、implementation_plan 和每个精确且互不重叠的文件目标，不能只授权目录。暂存修改在汇合时重新校验并提交。"
          : input.scope === "execution"
          ? "工具提供 implement 时，有空槽即可从实施契约或已批准计划将多个互不重叠的独立文件并行分配给多个子任务。"
          : "只读子任务可自行收集证据。",
        "父线程继续推进独立工作，依赖子任务结果时再等待，负责汇合和验证。",
      ].join("");
  return [availability, scopeGuidance, method].join(input.language === "en" ? " " : "");
}

type MessageLike = {
  role?: string;
  content?: unknown;
};

function uniq(values: string[] = []): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    const value = String(raw || "").trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

export function normalizeTurnInputContextSignals(input: TurnInputContextLike = {}): TurnInputContextSignals {
  const imageParts = Math.max(0, Math.floor(Number(input.imageParts || 0)));
  const diagnosisRequirement = input.diagnosisRequirement === "required" ||
      input.diagnosisRequirement === "optional"
    ? input.diagnosisRequirement
    : undefined;
  return {
    imageParts,
    mentionedFilePaths: uniq(input.mentionedFilePaths),
    attachedFilePaths: uniq(input.attachedFilePaths),
    subagentPreference: normalizeSubagentDelegationPreference(input.subagentPreference),
    subagentRequirement: normalizeSubagentRequirement(input.subagentRequirement),
    ...(diagnosisRequirement ? { diagnosisRequirement } : {}),
  };
}

export function hasTurnProvidedContext(signals: TurnInputContextLike = {}): boolean {
  const normalized = normalizeTurnInputContextSignals(signals);
  return (
    normalized.imageParts > 0 ||
    normalized.mentionedFilePaths.length > 0 ||
    normalized.attachedFilePaths.length > 0 ||
    normalized.subagentRequirement === "required" ||
    normalized.diagnosisRequirement !== undefined
  );
}

export function buildTurnIntakeContextBlock(input: {
  rawUserInput: string;
  signals: TurnInputContextLike;
  language: "zh" | "en";
  workflowMode?: "chat" | "edit" | "plan";
}): string {
  const signals = normalizeTurnInputContextSignals(input.signals);
  const hasContext = hasTurnProvidedContext(signals);
  if (!hasContext && !String(input.rawUserInput || "").trim()) return "";

  const rawUserInput = String(input.rawUserInput || "").trim();
  // Only callers without an admitted pair need text classification. In
  // particular, a managed task description is never a new user instruction.
  const { subagentPreference, subagentRequirement } =
    input.signals.subagentPreference !== undefined && input.signals.subagentRequirement !== undefined
      ? signals : resolveTurnSubagentIntent({
          rawUserInput, defaultPreference: signals.subagentPreference, defaultRequirement: signals.subagentRequirement,
        });
  const lines: string[] = ["[turn_intake]"];
  lines.push(`workflowMode: ${input.workflowMode || "chat"}`);
  if (subagentPreference !== "unspecified" || subagentRequirement === "required") {
    lines.push("subagentPreference: " + subagentPreference);
    lines.push("subagentRequirement: " + subagentRequirement);
  }
  if (signals.diagnosisRequirement) {
    lines.push(`diagnosisRequirement: ${signals.diagnosisRequirement}`);
  }
  lines.push(`imageParts: ${signals.imageParts}`);
  lines.push(`mentionedFiles: ${signals.mentionedFilePaths.length}`);
  for (const path of signals.mentionedFilePaths.slice(0, 12)) {
    lines.push(`@file: ${path}`);
  }

  const delegationGuidance = buildSubagentDelegationGuidance({
    preference: subagentPreference,
    requirement: subagentRequirement,
    language: input.language,
    scope: input.workflowMode === "edit" ? "execution" : undefined,
  });
  if (delegationGuidance) {
    lines.push(`delegation: ${delegationGuidance}`);
  }
  lines.push(`attachedFiles: ${signals.attachedFilePaths.length}`);
  for (const path of signals.attachedFilePaths.slice(0, 12)) {
    lines.push(`attachment: ${path}`);
  }

  if (input.language === "en") {
    lines.push(
      "priority: First understand the user's actual instruction and provided context before repository discovery.",
      "rules:",
      "- Treat images, attachments, and @ files as primary evidence, not decoration.",
      "- If imageParts > 0, first state the screenshot observations you can see, then map those observations to likely UI/state/code areas before reading files.",
      "- If @ files or attachments are present, inspect those exact paths before broad project discovery.",
      "- Do not start from root skeleton or broad directory sweeps when the user already provided visual/file context; use targeted search/read based on the observed phenomenon.",
    );
  } else {
    lines.push(
      "priority: 先理解用户真实指令和用户提供的上下文，再决定是否探索仓库。",
      "rules:",
      "- 图片、附件、@ 文件都是一等证据，不是装饰信息。",
      "- 如果 imageParts > 0，必须先说明从截图观察到的现象，再把现象映射到可能的 UI、状态或代码区域，然后才读取文件。",
      "- 如果存在 @ 文件或附件，必须优先围绕这些精确路径读取或查询，再考虑更大范围探索。",
      "- 用户已提供视觉/文件上下文时，不要从根目录骨架或大范围目录扫读开始；应根据观察到的现象做定向搜索/读取。",
    );
  }

  lines.push("[user_request]");
  lines.push(rawUserInput || (input.language === "en" ? "(empty visible text)" : "（用户未输入可见文本）"));
  lines.push("[/user_request]");
  lines.push("[/turn_intake]");
  return lines.join("\n");
}

/** A restored, not-yet-sent intake may predate the session batch. Project
 * only MAIN's generated header. Keep the request and all appended data. */
export function withoutSubagentIntakeGuidance(text: string): string {
  if (!text.startsWith("[turn_intake]\nworkflowMode: ")) return text;
  const request = text.indexOf("\n[user_request]\n");
  if (request < 0 || !text.includes("\n[/user_request]\n[/turn_intake]", request)) return text;
  const header = text.slice(0, request).replace(/^(?:subagentPreference|subagentRequirement|delegation): .*\n/gm, "");
  return header + text.slice(request);
}

export function extractPrimaryUserRequestText(text: string): string {
  const raw = String(text || "");
  const marked = raw.match(/\[user_request\]\s*([\s\S]*?)\s*\[\/user_request\]/i);
  if (marked) {
    const request = marked[1].trim();
    const originalPlan = raw.match(/(?:上一轮计划请求|Original plan request)[:：]\s*([\s\S]*?)(?:\n(?:现在必须|Produce real|每个 <option>|Keep any|用户最新消息|Latest user message|$))/i)?.[1]?.trim();
    const originalRequest = raw.match(/(?:上一轮原始请求|Original request)[:：]\s*([\s\S]*?)(?:\n(?:上一轮状态|Previous turn status|请从|Resume from|$))/i)?.[1]?.trim();
    const isContinuation = /^(?:继续|接着|继续生成|继续执行|继续推进|go on|continue|keep going)$/i.test(request);
    if (isContinuation && (originalPlan || originalRequest)) {
      return [originalPlan || originalRequest, request].filter(Boolean).join("\n");
    }
    return request;
  }

  const latestZh = raw.match(/用户最新消息：([\s\S]*?)(?:\n\n|\n\[|$)/);
  if (latestZh?.[1]?.trim()) return latestZh[1].trim();
  const latestEn = raw.match(/Latest user message:\s*([\s\S]*?)(?:\n\n|\n\[|$)/i);
  if (latestEn?.[1]?.trim()) return latestEn[1].trim();

  return raw.trim();
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && typeof part === "object" && (part as { type?: string }).type === "text")
    .map((part) => String((part as { text?: string }).text || ""))
    .join("\n");
}

function countImageParts(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  return content.filter((part) => part && typeof part === "object" && (part as { type?: string }).type === "image_url").length;
}

export function extractTurnInputContextSignalsFromMessages(messages: MessageLike[]): TurnInputContextSignals {
  const latestUser = [...(messages || [])].reverse().find((message) => message.role === "user");
  if (!latestUser) return normalizeTurnInputContextSignals();

  const text = contentText(latestUser.content);
  const mentionedFilePaths: string[] = [];
  const attachedFilePaths: string[] = [];
  for (const match of text.matchAll(/^@file:\s*(.+?)\s*$/gmi)) {
    mentionedFilePaths.push(match[1] || "");
  }
  for (const match of text.matchAll(/^attachment:\s*(.+?)\s*$/gmi)) {
    attachedFilePaths.push(match[1] || "");
  }
  for (const match of text.matchAll(/^\s*path:\s*(.+?)\s*$/gmi)) {
    const path = match[1] || "";
    if (text.includes("[user_mentioned_files]")) mentionedFilePaths.push(path);
  }
  for (const match of text.matchAll(/^\s*(?:originalPath|path):\s*(.+?)\s*$/gmi)) {
    const path = match[1] || "";
    if (/\[(?:attached_file|attached_document|attached_tabular_file)\]/i.test(text)) {
      attachedFilePaths.push(path);
    }
  }

  const intakeImage = text.match(/^imageParts:\s*(\d+)\s*$/mi);
  const imagePartsFromIntake = intakeImage ? Number(intakeImage[1]) : 0;
  const intakeBlock = text.match(/\[turn_intake\]([\s\S]*?)\[\/turn_intake\]/i)?.[1].split(/\[user_request\]/i, 1)[0] || "";
  const intakeSubagentPreference = intakeBlock.match(
    /^subagentPreference:\s*(unspecified|forbidden|allowed|preferred)\s*$/mi,
  )?.[1];
  const intakeSubagentRequirement = intakeBlock.match(
    /^subagentRequirement:\s*(optional|required)\s*$/mi,
  )?.[1];
  const intakeDiagnosisRequirement = intakeBlock.match(
    /^diagnosisRequirement:\s*(required|optional)\s*$/mi,
  )?.[1];
  return normalizeTurnInputContextSignals({
    imageParts: Math.max(countImageParts(latestUser.content), Number.isFinite(imagePartsFromIntake) ? imagePartsFromIntake : 0),
    mentionedFilePaths,
    attachedFilePaths,
    subagentPreference: normalizeSubagentDelegationPreference(intakeSubagentPreference),
    subagentRequirement: normalizeSubagentRequirement(
      intakeSubagentRequirement,
    ),
    diagnosisRequirement: intakeDiagnosisRequirement === "required" || intakeDiagnosisRequirement === "optional"
      ? intakeDiagnosisRequirement
      : undefined,
  });
}

export function buildSemanticMetadataContextLines(input: {
  signals: TurnInputContextLike;
  language: "zh" | "en";
}): string[] {
  const signals = normalizeTurnInputContextSignals(input.signals);
  if (!hasTurnProvidedContext(signals)) return [];
  const lines = [
    `Image parts: ${signals.imageParts}`,
    `Mentioned @ files: ${signals.mentionedFilePaths.length}`,
    ...signals.mentionedFilePaths.slice(0, 6).map((path) => `- @ ${path}`),
    `Attached files: ${signals.attachedFilePaths.length}`,
    ...signals.attachedFilePaths.slice(0, 6).map((path) => `- attachment ${path}`),
  ];
  if (signals.diagnosisRequirement) {
    lines.push(`Diagnosis outcome requirement: ${signals.diagnosisRequirement}`);
  }
  lines.push(input.language === "en"
    ? "Title/summary must reflect the user's actual task plus this visual/file context."
    : "标题/摘要必须体现用户真实任务以及这次图片/文件上下文。");
  return lines;
}
