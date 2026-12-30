import { boundKnowledgeToolResult } from "../../lib/knowledgeReferences";
import { boundWebFetchToolResult, boundWebSearchToolResult } from "../../lib/webSearchReceipt";
import type { ToolPort } from "../../lib/runtime-v2/ports";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { isChatContext } from "./readOnlyPolicy";
import { boundedRuntimeV2ToolContent, runtimeV2SourceToolContent } from "./executionText";
import { toolResultContentForModel } from "./executionEvidence";
import { isSourceNavigationResult } from "../../lib/sourceNavigation";

export function runtimeV2ToolModelContent(
  input: RuntimeV2ExecutionPortsInput,
  toolName: string,
  output: unknown,
  options: { readonly parallelReadCount?: number; readonly maxWindowChars?: number } = {},
): string {
  if (isSourceNavigationResult(output)) {
    return boundedRuntimeV2ToolContent(toolName, output, input.context.runtimeContextBudget, options);
  }
  if (["knowledge_search", "knowledge_get_excerpt"].includes(toolName)) {
    const count = Math.max(1, Math.floor(Number(options.parallelReadCount) || 1));
    const share = Math.floor((input.context.runtimeContextBudget?.readWindowChars ?? 12_000) / count);
    const maxChars = typeof options.maxWindowChars === "number" && Number.isFinite(options.maxWindowChars) && options.maxWindowChars > 0
      ? Math.max(1, Math.min(share, Math.floor(options.maxWindowChars)))
      : share;
    return boundKnowledgeToolResult(output, input.context.knowledgeContext?.references || [], maxChars);
  }
  if (toolName === "web_search" || toolName === "web_fetch") {
    const count = Math.max(1, Math.floor(Number(options.parallelReadCount) || 1));
    const configuredWindow = input.context.runtimeContextBudget?.readWindowChars;
    const hasExplicitLimit =
      (typeof options.maxWindowChars === "number" && Number.isFinite(options.maxWindowChars) && options.maxWindowChars > 0) ||
      (typeof configuredWindow === "number" && Number.isFinite(configuredWindow) && configuredWindow > 0);
    if (!hasExplicitLimit) {
      return runtimeV2SourceToolContent(output);
    }
    const share = Math.floor((configuredWindow ?? 12_000) / count);
    const maxChars = typeof options.maxWindowChars === "number" && Number.isFinite(options.maxWindowChars) && options.maxWindowChars > 0
      ? Math.max(1, Math.min(share, Math.floor(options.maxWindowChars)))
      : share;
    return toolName === "web_search"
      ? boundWebSearchToolResult(output, maxChars)
      : boundWebFetchToolResult(output, maxChars);
  }
  return boundedRuntimeV2ToolContent(toolName, toolName === "read_file"
    ? runtimeV2SourceToolContent(output) : toolResultContentForModel(output), input.context.runtimeContextBudget, options);
}

/** Persist the exact bounded receipt seen by the model, including failures. */
export function withRuntimeV2ModelReceipt(input: RuntimeV2ExecutionPortsInput, port: ToolPort): ToolPort {
  return { canOverlapRead: port.canOverlapRead, async execute(request) {
    const name = String(request.command.payload.toolName);
    const knowledgeAllowed = ["knowledge_search", "knowledge_get_excerpt"].includes(name) &&
      !!input.context.knowledgeContext?.references.length && !["stale", "error"].includes(input.context.knowledgeContext.state);
    if (isChatContext(input) && (request.command.kind !== "execute_tool" ||
      (!["load_skill", "web_search", "web_fetch"].includes(name) && !knowledgeAllowed))) {
      throw new Error("RUNTIME_V2_CHAT_EFFECT_SURFACE_DENIED");
    }
    const event = await port.execute(request);
    if ((event.type !== "tool.completed" && event.type !== "validation.completed") || event.modelContent !== undefined) return event;
    const callId = String(request.command.payload.toolCallId || "");
    // Automatic validators have no assistant tool call to pair with.
    if (event.type === "validation.completed" && (!callId || !event.diagnostic)) return event;
    const message = [...input.live.messages].reverse().find((item) => item.role === "tool" && item.tool_call_id === callId);
    if (event.type === "validation.completed") return typeof message?.content === "string"
      ? { ...event, modelContent: message.content } : event;
    return { ...event, modelContent: typeof message?.content === "string" ? message.content : JSON.stringify({ status: event.status, presentation: event.presentation }) };
  } };
}
