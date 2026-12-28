export interface GrillMeCommand {
  readonly kind: "grill_me";
  readonly command: string;
  readonly request?: string;
}

export type PlanInterviewMode = "grill" | "grill_then_plan";

export function isPlanInterviewMode(value: unknown): value is PlanInterviewMode {
  return value === "grill" || value === "grill_then_plan";
}

export const GRILL_ME_COMMAND = { zh: "/问我", en: "/grill-me" } as const;
export const GRILL_ME_COMMAND_ALIASES = [...Object.values(GRILL_ME_COMMAND), "/询问", "/grill", "/追问", "/深度追问", "/访谈"];
const GRILL_ME_PREFIX_PATTERN = new RegExp(`^(${GRILL_ME_COMMAND_ALIASES.join("|")})(?=$|\\s)([\\s\\S]*)$`, "i");
const NEGATED_QUESTION_PATTERN = /(?:不要|不用|无需|不必|别|不需要)(?:再|先|总是)?(?:向我|找我)?(?:问我|提问|询问|发问)|直接给方案|\b(?:don['’]t ask|do not ask|no questions)\b/i;
const ASK = /提问|问我|向我确认|向我询问|发问|问清楚|\b(?:ask me|interview me|grill[\s-]me|clarify with me)\b/i;
const CONDITIONAL_PREFIX = /如果|若|如有|有(?:任何|什么)?(?:疑问|问题|歧义)|不明白|不清楚|不确定|必要时|按需|可以|随时|\b(?:if|when|whenever|as needed|feel free|you (?:can|may))\b/i;
const ASK_FIRST = /(?:先|必须|务必)(?:先)?(?:向我|找我|对我)?(?:提问|询问|发问|问我|问清楚|确认.{0,6}问题)|(?:^|[，,\s]|请)(?:(?:向我|对我|找我)(?:提问|询问|发问)|(?:询问|提问|问)我.{0,14}(?:问题|细节|需求|偏好|取舍))|(?:^|,\s*|\bplease )(?:ask me (?:[\w-]+ ){0,4}questions?|ask me first|interview me|grill[\s-]me|clarify with me first)\b/i;
type QuestionRequestMode = "first" | "if_needed" | "declined";

/** Only an unconditional instruction can require an interview. Keep examples
 * in code/quotes and conditional offers out of the execution prerequisite. */
export function questionRequestMode(input: string): QuestionRequestMode | undefined {
  if (!input) return;
  const prose = input.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|“[^”]*”|‘[^’]*’|「[^」]*」|"[^"\n]*"|^\s*>.*$/gm, " ");
  let mode: QuestionRequestMode | undefined;
  for (const sentence of prose.split(/[。！？；;.!?\n]/).map(line => line.trim())) {
    if (NEGATED_QUESTION_PATTERN.test(sentence)) mode = "declined";
    else {
      const at = sentence.search(ASK);
      if (at < 0) continue;
      if (CONDITIONAL_PREFIX.test(sentence.slice(0, at)) || /\b(?:if|when|as needed)\b/i.test(sentence.slice(at))) mode ??= "if_needed";
      else if (ASK_FIRST.test(sentence)) mode = "first";
    }
  }
  return mode;
}

/**
 * Parse the interview command (`/问我` or `/grill-me`) and its aliases.
 */
export function parseGrillMeCommand(input: string): GrillMeCommand | null {
  const trimmed = String(input || "").trimStart();
  const match = trimmed.match(GRILL_ME_PREFIX_PATTERN);
  if (!match) return null;
  const command = match[1].toLowerCase();
  const request = String(match[2] || "").trim();
  return request
    ? { kind: "grill_me", command, request }
    : { kind: "grill_me", command };
}

/**
 * Detect when the user's natural-language request explicitly asks the agent
 * to ask questions / interview them before finalizing a plan.
 */
export function requestsExplicitPlanInterview(input: string): boolean {
  const text = String(input || "").trim();
  return parseGrillMeCommand(text) !== null || questionRequestMode(text) === "first";
}
