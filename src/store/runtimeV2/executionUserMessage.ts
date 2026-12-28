import type { AgentMessage, ContentPart } from "../../lib/agentMessages";
import { withoutSubagentIntakeGuidance } from "../../lib/turnIntake";
import { MAX_TURN_IMAGE_PARTS } from "../../lib/visualContext";

export function conversationText(value: unknown): string {
  return String(value || "").trim();
}

export function conversationContent(
  content: AgentMessage["content"],
): AgentMessage["content"] {
  if (typeof content === "string") return conversationText(content);
  let images = 0;
  return content.flatMap((part): ContentPart[] => {
    if (part.type === "text") {
      const text = conversationText(part.text);
      return text ? [{ type: "text", text }] : [];
    }
    if (part.type === "image_url" && images < MAX_TURN_IMAGE_PARTS) {
      images += 1;
      return [part];
    }
    return [];
  });
}

export function currentTurnUserMessage(
  state: any,
  turnId: string,
  fallback: string,
  markExecutionTurn: boolean,
  sessionCollaboration = false,
): AgentMessage {
  const agentMessages = Array.isArray(state?.agentMessages)
    ? state.agentMessages as AgentMessage[]
    : [];
  const exact = [...agentMessages].reverse().find(
    (message) =>
      message.role === "user" &&
      String(message.runtimeTurnId || "").trim() === turnId,
  );
  // Restored transcripts intentionally discard process-local runtimeTurnId.
  // The current submission is still the latest user message at admission.
  const latestUser = [...agentMessages].reverse().find(
    (message) => message.role === "user",
  );
  const selected = exact || latestUser;
  let content = selected ? conversationContent(selected.content) : conversationText(fallback) || "请处理当前任务。";
  if (selected && sessionCollaboration) {
    if (typeof content === "string") content = withoutSubagentIntakeGuidance(content);
    else {
      const intake = content.find(part => part.type === "text");
      if (intake) intake.text = withoutSubagentIntakeGuidance(intake.text);
    }
  }
  return {
    role: "user",
    content,
    ...(exact?.runtimeTurnId || markExecutionTurn ? { runtimeTurnId: turnId } : {}),
  };
}
