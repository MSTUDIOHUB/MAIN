import { parseCanvasDocument } from "./canvasAnswerMarkdown";
import { parseMessageContent } from "./messageParser";
import { sanitizeAssistantDisplayContent, sanitizeVisibleAssistantText } from "./sanitize";
import { stripLeakedReasoning } from "./normalizedTurn";

export function canvasReplyDocument(content: string, language: "zh" | "en", requested = false, invalid?: (reason: string) => void) {
  // Use only the same public text segments as the transcript, never reasoning, plans or receipts.
  if (!requested && !/present_canvas|present_visual|mermaid|\|/i.test(content)) return null;
  const visible = stripLeakedReasoning(sanitizeAssistantDisplayContent(content));
  const segments = parseMessageContent(visible);
  if (segments.some(segment => segment.type === "plan")) return null;
  const markdown = segments.filter(segment => segment.type === "text")
    .map(segment => sanitizeVisibleAssistantText(segment.content)).filter(Boolean).join("\n\n");
  const document = parseCanvasDocument(markdown, language, requested, invalid);
  return document.blocks.length || document.tables?.length ? document : null;
}
