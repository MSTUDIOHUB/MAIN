export interface CompatibilityToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface CompatibilityTextContentPart {
  type: "text";
  text: string;
}

export interface CompatibilityImageUrlContentPart {
  type: "image_url";
  image_url: { url: string };
}

export type CompatibilityContentPart =
  | CompatibilityTextContentPart
  | CompatibilityImageUrlContentPart;

export interface CompatibilityMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | CompatibilityContentPart[];
  runtimeTurnId?: string;
  runtimeVisualImageParts?: number;
  runtimeVisualPayloadDigest?: string;
  tool_calls?: CompatibilityToolCall[];
  tool_call_id?: string;
  reasoning_content?: string;
  reasoning?: string;
}

/** Keep commentary before native calls in OpenAI Chat Completions history.
 * Some compatible templates render a tool-call message's following results
 * before its content. Separate that preamble so the result remains the latest
 * semantic frontier. Only the wire copy changes; call IDs, results, reasoning
 * and opaque call metadata remain on their original protocol messages. */
export function normalizeOpenAiNativeToolPreambles(
  messages: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  return messages.flatMap((message) => {
    const content = message.content;
    const hasContent = typeof content === "string"
      ? content.length > 0
      : Array.isArray(content) && content.length > 0;
    if (message.role !== "assistant" || !Array.isArray(message.tool_calls) ||
      message.tool_calls.length === 0 || !hasContent) return [message];
    return [
      { role: "assistant", content },
      { ...message, content: "" },
    ];
  });
}

export const PROVIDER_COMPATIBILITY_TAG = "[PROVIDER_COMPATIBILITY_MODE]";

function hasNonCompatibilityHttpStatus(normalized: string): boolean {
  const match = normalized.trim().match(/^http\s+(\d{3})\b/);
  if (!match) return false;
  const status = Number(match[1]);
  return (
    status === 401 ||
    status === 402 ||
    status === 403 ||
    status === 408 ||
    status === 409 ||
    status === 425 ||
    status === 429 ||
    (status >= 500 && status !== 501)
  );
}

/**
 * Some OpenAI-compatible reasoning endpoints accept native tools but reject
 * only the `tool_choice=required` request constraint. Treat that as a narrow
 * request-shape capability miss so callers can preserve the native tool
 * catalog and retry with the provider's default (`auto`) selection.
 */
export function isRequiredToolChoiceCompatibilityErrorMessage(message: string): boolean {
  const normalized = String(message || "").toLowerCase();
  if (hasNonCompatibilityHttpStatus(normalized)) return false;
  const namesToolChoice =
    normalized.includes("tool_choice") ||
    normalized.includes("tool choice");
  const namesConstraint =
    /(?:^|[^a-z])(?:required|object|function|specified|forced|thinking|reasoning)(?:[^a-z]|$)/.test(normalized);
  const rejectsValue =
    /(?:not supported|unsupported|does not support|doesn't support|not allowed|invalid|unknown|unrecognized|must be|only supports?|supported values?|cannot|conflict|incompatible)/.test(
      normalized,
    );
  return namesToolChoice && namesConstraint && rejectsValue;
}

export function isProviderCompatibilityErrorMessage(message: string): boolean {
  const normalized = String(message || "").toLowerCase();
  if (hasNonCompatibilityHttpStatus(normalized)) return false;
  return (
    normalized.includes("unsupported content type") ||
    normalized.includes("unsupported responses") ||
    normalized.includes("responses api is not supported") ||
    normalized.includes("responses api not supported") ||
    normalized.includes("invalid type for") ||
    normalized.includes("unsupported parameter") ||
    normalized.includes("unknown parameter") ||
    normalized.includes("unrecognized request argument") ||
    normalized.includes("unrecognized field") ||
    normalized.includes("invalid 'messages'") ||
    normalized.includes('invalid "messages"') ||
    normalized.includes("invalid messages") ||
    normalized.includes("messages[") ||
    normalized.includes("tool_calls") ||
    normalized.includes("\"tools\"") ||
    normalized.includes("'tools'") ||
    normalized.includes(" tools ")
  );
}

export function isNativeToolCompatibilityErrorMessage(message: string): boolean {
  const normalized = String(message || "").toLowerCase();
  if (!isProviderCompatibilityErrorMessage(normalized)) return false;
  return (
    normalized.includes("tool_calls") ||
    normalized.includes("invalid 'messages'") ||
    normalized.includes('invalid "messages"') ||
    normalized.includes("invalid messages") ||
    normalized.includes("\"tools\"") ||
    normalized.includes("'tools'") ||
    normalized.includes(" tools ") ||
    normalized.includes("function_call") ||
    normalized.includes("function tools")
  );
}

/**
 * Detect errors that reject multimodal message content itself. Tool-schema
 * fallback and image fallback are separate capabilities: an XML tool lane can
 * still accept OpenAI-compatible image content.
 */
export function isProviderImageContentCompatibilityErrorMessage(message: string): boolean {
  const normalized = String(message || "").toLowerCase();
  if (hasNonCompatibilityHttpStatus(normalized)) return false;
  if (
    /\b(?:image_url|input_image|image|vision|multimodal)\b/.test(normalized) &&
    /(?:unsupported|not supported|invalid|reject|cannot|can't|does not accept)/.test(normalized)
  ) return true;
  if (!isProviderCompatibilityErrorMessage(normalized)) return false;
  return (
    normalized.includes("unsupported content type") ||
    /invalid type for messages\[\d+\]\.content/.test(normalized) ||
    /messages\[\d+\]\.content.{0,80}(?:string|array|object)/.test(normalized) ||
    /content.{0,50}(?:must be|expected).{0,30}string/.test(normalized)
  );
}
