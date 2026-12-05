import type { AgentMessage } from "../../lib/agentMessages";
import type { RuntimeV2LiveExecutionState } from "./executionTypes";
import { runtimeV2CurrentObjectiveIndex } from "./executionProviderFeedback";

export const RUNTIME_V2_CONTEXT_ANCHOR_PREFIX = "[runtime-v2 context:";
const RUNTIME_V2_PROVIDER_FEEDBACK_PREFIX = "[runtime-v2 provider feedback:";

function anchorMessageText(message: AgentMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function isCanceledOrEmptyAssistantTurnStub(text: string): boolean {
  const trimmed = String(text || "").trim();
  if (!trimmed) return true;
  return /^(?:用户已取消|User cancel(?:ed|led)|###\s*已取消|###\s*Canceled)/i.test(trimmed);
}

export interface RuntimeV2DecisionViewAnchorOptions {
  readonly pruneStaleExamplesForAlternativeRecovery?: boolean;
}

export function runtimeDecisionAnchorIndices(
  messages: readonly AgentMessage[],
  options: RuntimeV2DecisionViewAnchorOptions = {},
): Set<number> {
  const selected = new Set<number>();
  const runtimeSystemIndex = messages.findIndex((message) =>
    message.role === "system" &&
    anchorMessageText(message).includes("[MAIN RUNTIME V2]")
  );
  if (runtimeSystemIndex >= 0) selected.add(runtimeSystemIndex);
  const latestGuidance = messages.map((message) => !!message.runtimeGuidanceId).lastIndexOf(true);
  if (latestGuidance >= 0) selected.add(latestGuidance);

  const currentUserIndex = runtimeV2CurrentObjectiveIndex(messages);
  let latestFeedbackSelected = false;
  if (currentUserIndex >= 0) {
    selected.add(currentUserIndex);
    if (options.pruneStaleExamplesForAlternativeRecovery) {
      // The nearest answer can be a cancellation. Keep the actual earlier
      // findings for follow-ups such as "continue, fix all the issues."
      for (let index = 0; index < currentUserIndex; index += 1) {
        const message = messages[index]!;
        if ((message.role === "user" && !message.runtimeGuidanceId) ||
            (message.role === "assistant" && !message.tool_calls?.length) ||
            (message.role === "system" && anchorMessageText(message).startsWith("[runtime-v2 cross-turn grounding]"))) {
          selected.add(index);
        }
      }
    } else {
      let priorAssistantIndex = -1;
      for (let index = currentUserIndex - 1; index >= 0; index -= 1) {
        const message = messages[index]!;
        if (
          message.role === "assistant" &&
          (!message.tool_calls || message.tool_calls.length === 0)
        ) {
          priorAssistantIndex = index;
          selected.add(index);
          break;
        }
      }
      if (priorAssistantIndex >= 0) {
        for (let index = priorAssistantIndex - 1; index >= 0; index -= 1) {
          const message = messages[index]!;
          if (message.role === "user") {
            selected.add(index);
            break;
          }
        }
        if (isCanceledOrEmptyAssistantTurnStub(anchorMessageText(messages[priorAssistantIndex]!))) {
          let substantiveAssistantIndex = -1;
          for (let index = priorAssistantIndex - 1; index >= 0; index -= 1) {
            const message = messages[index]!;
            if (
              message.role === "assistant" &&
              (!message.tool_calls || message.tool_calls.length === 0) &&
              !isCanceledOrEmptyAssistantTurnStub(anchorMessageText(message))
            ) {
              substantiveAssistantIndex = index;
              selected.add(index);
              break;
            }
          }
          if (substantiveAssistantIndex >= 0) {
            for (let index = substantiveAssistantIndex - 1; index >= 0; index -= 1) {
              const message = messages[index]!;
              if (message.role === "user") {
                selected.add(index);
                break;
              }
            }
          }
        }
      }
    }
    for (let index = currentUserIndex - 1; index >= 0; index -= 1) {
      const message = messages[index]!;
      if (
        message.role === "system" &&
        anchorMessageText(message).startsWith("[runtime-v2 cross-turn grounding]")
      ) {
        selected.add(index);
      }
      if (
        message.role === "system" &&
        anchorMessageText(message).startsWith("[durable_turn_context]")
      ) {
        selected.add(index);
      }
    }
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (
      message.role === "system" &&
      anchorMessageText(message).startsWith(RUNTIME_V2_PROVIDER_FEEDBACK_PREFIX)
    ) {
      selected.add(index);
      if (!latestFeedbackSelected) {
        const draft = messages[index - 1];
        if (draft?.role === "assistant" && !draft.tool_calls?.length) {
          selected.add(index - 1);
        }
      }
      latestFeedbackSelected = true;
      if (options.pruneStaleExamplesForAlternativeRecovery) break;
    }
  }
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (
      message.role === "system" &&
      anchorMessageText(message).startsWith(RUNTIME_V2_CONTEXT_ANCHOR_PREFIX)
    ) {
      selected.add(index);
    }
  }
  return selected;
}

function contextAnchorPrefix(key: string): string {
  const normalized = key.trim().replace(/[\]\r\n]/g, "-").slice(0, 240);
  return `${RUNTIME_V2_CONTEXT_ANCHOR_PREFIX} ${normalized || "context"}]`;
}

/**
 * Durable run context belongs in the same transcript as tool exchanges.
 * Replacing an anchor with the same semantic key keeps one canonical copy
 * without a parallel context store or an extra synthesized digest.
 */
export function upsertRuntimeV2ContextAnchor(
  live: RuntimeV2LiveExecutionState,
  input: {
    readonly key: string;
    readonly content: string;
  },
): void {
  const prefix = contextAnchorPrefix(input.key);
  const content = `${prefix}\n${String(input.content || "").trim()}`.trim();
  const existing = live.messages.findIndex((message) =>
    message.role === "system" &&
    typeof message.content === "string" &&
    message.content.startsWith(prefix)
  );
  const message: AgentMessage = { role: "system", runtimeSystemOrigin: "main_runtime_v2", content };
  if (existing >= 0) live.messages.splice(existing, 1);
  live.messages.push(message);
}
