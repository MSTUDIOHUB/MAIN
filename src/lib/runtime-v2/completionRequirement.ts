import { looksLikeExplicitWorkspaceMutationRequest } from "../runIntent";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2CompletionRequirement } from "./contracts";
import { normalizedEvidenceUrl } from "./readOnlyProgress";

const NETWORK_REQUEST = /^(?:请\s*|帮我\s*)?(?:联网搜索|搜索网页|在线搜索|(?:打开|访问|抓取|读取)\s*(?:(?:以下|这个)?(?:网页|链接)\s*|https?:\/\/))|^(?:please\s+)?(?:(?:search|browse)\s+(?:the\s+)?(?:web|online)\b|(?:open|fetch|visit|read)\s+https?:\/\/|web_search\b|web_fetch\b)/i;

export function requestedRuntimeV2NetworkRead(objective: string, networkRequired = false): Extract<RuntimeV2CompletionRequirement, { channel: "network" }> | undefined {
  const explicit = NETWORK_REQUEST.test(objective.trim());
  if (!networkRequired && !explicit) return;
  const targetUrls = [...new Set(Array.from(objective.matchAll(/https?:\/\/[^\s<>`"')\]，。！？；]+/gi),
    ([url]) => normalizedEvidenceUrl(url.replace(/[.,;!?]+$/, ""))))];
  return targetUrls.length > 0
    ? { kind: "requested_operation", channel: "network", toolName: "web_fetch", targetUrls }
    : { kind: "requested_operation", channel: "network", ...(explicit ? { toolName: "web_search" as const } : {}) };
}

const SELF_CONTROL_QUESTION_EXCLUSION = /^(?:does|can|how|why|what|whether|if|explain|describe)\b|^(?:请问|是否|有没有|能不能|可不可以|怎么|如何|为什么|说明|解释)|[？?]\s*$/i;
const SELF_CONTROL_SKILL_REQUEST = /\bcreate_skill\b|(?:请\s*|帮我\s*)?(?:创建|新建|添加|编写|保存|注册|生成)[^。.!！？?\n]{0,40}?(?:skill|技能)|\b(?:create|new|add|save|register|write)\s+(?:[a-z0-9_'"-]+\s+){0,4}?skill\b/i;
const SELF_CONTROL_SESSION_REQUEST = /\b(?:create_workspace_session|send_workspace_session_message|cancel_workspace_session)\b|(?:(?:create|open|start|launch|spawn|send|stop|cancel)\s+(?:a\s+|new\s+|multiple\s+|parallel\s+)*(?:workspace\s+)?(?:sessions?|conversations?|threads?))|(?:创建|新建|新开|开启|开|启动|派发|发送|取消|停止).{0,18}(?:多个|几个|并行|新的|子|工作区)?(?:对话|会话|线程)/i;

export function isRuntimeV2WorkspaceSessionControlRequest(objective: string): boolean {
  const text = String(objective || "").trim();
  if (!text || SELF_CONTROL_QUESTION_EXCLUSION.test(text)) return false;
  return SELF_CONTROL_SESSION_REQUEST.test(text);
}

export function requestedRuntimeV2SelfControlOperation(
  objective: string,
): Extract<RuntimeV2CompletionRequirement, { channel: "command" | "external" }> | undefined {
  const text = String(objective || "").trim();
  if (!text || SELF_CONTROL_QUESTION_EXCLUSION.test(text)) return undefined;
  const skillMatch = SELF_CONTROL_SKILL_REQUEST.test(text);
  const sessionMatch = SELF_CONTROL_SESSION_REQUEST.test(text);
  if (!skillMatch && !sessionMatch) return undefined;
  if (skillMatch && !sessionMatch && /\bcreate_skill\b|(?:\bskill\b|技能)/i.test(text)) {
    return { kind: "requested_operation", channel: "external", toolName: "create_skill" };
  }
  return { kind: "requested_operation", channel: "external" };
}

/** Older ledgers can still finish an explicitly requested web lookup. The
 * missing field never authorizes a tool or turns an incidental read into success. */
export function effectiveRuntimeV2CompletionRequirement(aggregate: TurnAggregateV1): RuntimeV2CompletionRequirement | undefined {
  const { completionRequirement, text } = aggregate.objective;
  if (completionRequirement) return completionRequirement;
  if (aggregate.networkRead?.enabled && !looksLikeExplicitWorkspaceMutationRequest(text)) {
    return requestedRuntimeV2NetworkRead(text);
  }
}

export function isInvestigationOnlyExecute(aggregate: TurnAggregateV1 | null | undefined): boolean {
  const req = aggregate?.objective.completionRequirement;
  return Boolean(
    aggregate?.strategy === "execute" &&
    !aggregate.workPlan &&
    !aggregate.sealedWorkPlan &&
    req?.kind === "requested_operation" &&
    req.channel !== "network" &&
    req.investigationOnly === true,
  );
}
