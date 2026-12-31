import type { AgentMessage } from "../../lib/agentMessages";
import { estimateMessagesTokens, estimateTokens } from "../../lib/contextTrim";
import { sha256Hex } from "../../lib/sha256";

/** Measures the exact outbound message view without logging its contents.
 * Native submission arguments are often much larger than visible prose. */
export function planRequestMetrics(input: {
  readonly messages: readonly AgentMessage[];
  readonly tools: readonly unknown[];
  readonly responseFormat?: unknown;
}) {
  const toolSchema = input.tools.length ? JSON.stringify(input.tools) : "";
  const responseSchema = input.responseFormat ? JSON.stringify(input.responseFormat) : "";
  return {
    // Kept for old diagnostics consumers; never interpret this as total size.
    promptChars: input.messages.reduce((sum, message) => sum + String(message.content || "").length, 0),
    promptCharsScope: "message_content_only" as const,
    promptToolCallChars: input.messages.reduce((sum, message) => sum + (message.tool_calls?.length ? JSON.stringify(message.tool_calls).length : 0), 0),
    promptToolArgumentChars: input.messages.reduce((sum, message) => sum + (message.tool_calls || []).reduce((total, call) => total + call.function.arguments.length, 0), 0),
    promptSerializedMessageChars: JSON.stringify(input.messages).length,
    toolSchemaChars: toolSchema.length,
    toolSchemaHash: toolSchema ? sha256Hex(toolSchema) : null,
    responseSchemaChars: responseSchema.length,
    estimatedInputTokens: estimateMessagesTokens([...input.messages]) + estimateTokens(toolSchema) + estimateTokens(responseSchema),
  };
}

export function buildPlanProviderResponseShapeEvent(input: {
  readonly requestTrace: Readonly<Record<string, unknown>>;
  readonly streamMetrics: {
    readonly streamId?: string;
    readonly dispatchCount: number;
    readonly dispatchedAt?: number | null;
    readonly firstTransportMs?: number | null;
    readonly firstPromptProgressMs?: number | null;
    readonly firstDecodedMs?: number | null;
    readonly promptProgress?: unknown;
  };
  readonly result: {
    readonly finishReason?: string | null;
    readonly clientStopReason?: string | null;
    readonly reasoningContent?: string | null;
    readonly semanticContent?: string | null;
    readonly protocolViolation?: string | null;
    readonly usage?: unknown;
    readonly toolCalls: readonly { readonly arguments?: string }[];
    readonly streamDiagnostics?: {
      readonly firstSemanticVisibleElapsedMs?: number | null;
      readonly firstToolElapsedMs?: number | null;
    };
  };
  readonly rawVisibleText: string;
  readonly normalizedToolCallCount: number;
  readonly admittedToolCallCount: number;
  readonly stage: string;
  readonly transport: string;
  readonly outputTruncated: boolean;
  readonly unexpectedToolNames: readonly string[];
  readonly argumentViolation?: { readonly reason: string; readonly call: { readonly name: string } } | null;
  readonly structuredCandidate: unknown;
}): Record<string, unknown> {
  const { streamMetrics, result } = input;
  return {
    ...input.requestTrace,
    streamId: streamMetrics.streamId,
    dispatchCount: streamMetrics.dispatchCount,
    dispatchElapsedMs: streamMetrics.dispatchedAt ? Date.now() - streamMetrics.dispatchedAt : null,
    firstTransportMs: streamMetrics.firstTransportMs,
    firstPromptProgressMs: streamMetrics.firstPromptProgressMs,
    firstDecodedMs: streamMetrics.firstDecodedMs,
    firstPublicTextMs: result.streamDiagnostics?.firstSemanticVisibleElapsedMs ?? null,
    firstToolMs: result.streamDiagnostics?.firstToolElapsedMs ?? null,
    providerUsage: result.usage,
    promptProgress: streamMetrics.promptProgress,
    stage: input.stage,
    transport: input.transport,
    finishReason: result.finishReason || null,
    clientStopReason: result.clientStopReason || null,
    stopSource: result.clientStopReason ? "client_guard" : input.outputTruncated ? "provider" : null,
    contentChars: String(input.rawVisibleText || "").length,
    reasoningChars: String(result.reasoningContent || "").length,
    publicTextChars: input.structuredCandidate ? 0 : result.semanticContent?.length ?? String(input.rawVisibleText || "").length,
    nativeToolArgumentChars: result.toolCalls.reduce((sum, call) => sum + String(call.arguments || "").length, 0),
    nativeToolCallCount: result.toolCalls.length,
    normalizedToolCallCount: input.normalizedToolCallCount,
    admittedToolCallCount: input.admittedToolCallCount,
    unexpectedToolNames: input.unexpectedToolNames,
    argumentViolation: input.argumentViolation?.reason || null,
    argumentViolationToolName: input.argumentViolation?.call.name || null,
    exactStructuredObject: !!input.structuredCandidate,
    protocolViolation: result.protocolViolation || null,
  };
}
