import { mainOperationTool, type MainOperationGoal } from "../mainOperations";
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

export function requestedRuntimeV2SelfControlOperation(
  mainOperations?: readonly MainOperationGoal[],
): Extract<RuntimeV2CompletionRequirement, { channel: "command" | "external" }> | undefined {
  if (mainOperations?.length) {
    const tools = new Set(mainOperations.map(goal => mainOperationTool(goal.operation)));
    return { kind: "requested_operation", channel: "external", mainOperations,
      ...(tools.size === 1 ? { toolName: mainOperationTool(mainOperations[0]!.operation) } : {}) };
  }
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
  if (aggregate?.strategy !== "execute" || aggregate.workPlan || aggregate.sealedWorkPlan) return false;
  const req = aggregate.objective.completionRequirement;
  return Boolean(
    (req?.kind === "open_workspace" || (req?.kind === "requested_operation" && req.channel !== "network")) &&
    req.investigationOnly === true,
  );
}
