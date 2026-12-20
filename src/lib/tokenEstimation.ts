import type { AgentMessage, ContentPart } from "./agentMessages";

/**
 * Rough token estimate for mixed CJK/Latin text.
 * - English: ~4 chars per token
 * - Chinese: ~1.5 chars per token
 * - We use a conservative ~2.5 chars/token for mixed content.
 * - Overhead per message (~10 tokens for role, formatting, etc.)
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 2.5);
}

export function estimateDraftTokens(text: string, imageCount: number): number {
  return estimateTokens(text) + imageCount * 1000;
}

// The composer estimates older, compacted messages differently from raw provider payloads.
export function estimateAgentMessagesTokens(messages: AgentMessage[]): number {
  let total = 0;
  const len = messages.length;
  for (let i = 0; i < len; i++) {
    const msg = messages[i];
    const isRecent = i >= len - 4; // Keep recent 4 messages verbatim
    if (typeof msg.content === "string") {
      // Tool outputs and long messages in older transcript are micro-compacted by context management
      if (!isRecent && (msg.role === "tool" || msg.content.includes("FILE_UNCHANGED_STUB") || msg.content.length > 2000)) {
        total += Math.min(estimateTokens(msg.content), 200);
      } else {
        total += estimateTokens(msg.content);
      }
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content as ContentPart[]) {
        if (part.type === "text") {
          if (!isRecent && part.text.length > 2000) {
            total += Math.min(estimateTokens(part.text), 200);
          } else {
            total += estimateTokens(part.text);
          }
        } else if (part.type === "image_url") {
          total += 1000;
        }
      }
    }
    if (msg.tool_calls) total += estimateTokens(JSON.stringify(msg.tool_calls));
    total += 10; // role + formatting overhead
  }
  return total;
}
