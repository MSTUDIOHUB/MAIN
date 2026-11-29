import type { AgentMessage } from "../../lib/agentMessages";
import type { OpenAiChatAssistantReplay } from "../../lib/openAiChatReplay";
import type { RuntimeV2NormalizedProviderResult } from "../../lib/runtime-v2";

export function getProviderAssistantReplay(
  value: { readonly providerAssistantReplay?: OpenAiChatAssistantReplay; readonly deepSeekAssistantReplay?: OpenAiChatAssistantReplay } | undefined,
): OpenAiChatAssistantReplay | undefined {
  return value?.providerAssistantReplay ?? value?.deepSeekAssistantReplay;
}

/** Scope tool execution IDs without changing the wire IDs issued by the provider. */
export function mapProviderToolCallIds(
  replay: OpenAiChatAssistantReplay | undefined,
  rawCalls: readonly { readonly id: string }[],
  scopedCalls: readonly { readonly id: string }[],
): Record<string, string> | undefined {
  if (!replay?.toolCalls.length) return undefined;
  const ids = new Set(replay.toolCalls.map(call => call.id));
  return Object.fromEntries(rawCalls.flatMap((call, index) =>
    scopedCalls[index] && ids.has(call.id) ? [[scopedCalls[index]!.id, call.id]] : [],
  ));
}

export function withProviderToolCallIds<Result extends RuntimeV2NormalizedProviderResult>(
  result: Result,
  rawCalls: readonly { readonly id: string }[],
  scopedCalls: readonly { readonly id: string }[],
): Result {
  const providerToolCallIds = mapProviderToolCallIds(getProviderAssistantReplay(result), rawCalls, scopedCalls);
  return providerToolCallIds ? { ...result, providerToolCallIds } : result;
}

export function providerAssistantHistory(result: Pick<RuntimeV2NormalizedProviderResult,
  "toolCalls" | "providerAssistantReplay" | "providerToolCallIds" | "actionReceipts"
>): AgentMessage | undefined {
  const replay = getProviderAssistantReplay(result);
  if (!replay) return undefined;
  const calls = [...result.toolCalls, ...(result.actionReceipts || []).map(receipt => receipt.call)];
  const callsByRawId = new Map(calls.map(call => [result.providerToolCallIds?.[call.id] ?? call.id, call]));
  if (calls.length !== replay.toolCalls.length || callsByRawId.size !== calls.length ||
      replay.toolCalls.some(call => !callsByRawId.has(call.id))) return undefined;

  const toolCalls = replay.toolCalls.map(raw => {
    const call = callsByRawId.get(raw.id)!;
    return {
      id: call.id,
      type: "function" as const,
      function: { name: call.name, arguments: JSON.stringify(call.arguments) },
    };
  });
  return {
    role: "assistant",
    content: replay.content || "",
    providerAssistantReplay: replay,
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
  };
}

export function providerToolResultId(assistant: AgentMessage, callId: string): string | undefined {
  const index = assistant.tool_calls?.findIndex(call => call.id === callId) ?? -1;
  return getProviderAssistantReplay(assistant)?.toolCalls[index]?.id;
}
