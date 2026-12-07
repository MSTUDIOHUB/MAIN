import { parseProjectInitCommand } from "../lib/projectInit";
import { parseGrillMeCommand } from "../lib/grillMe";
import { parseMainDebugShortcut, parseMainIntentShortcutForMode } from "../lib/runIntent";
import type { QueuedUserMessage } from "../lib/sessionTypes";
import type { WorkspaceTurnQueueEntry } from "../lib/workspaceInstruction";
import { getSkillMentions } from "../lib/skillMentions";

export function isWorkspaceGuidanceText(text: string): boolean {
  return !!text.trim() && !getSkillMentions(text).length && !parseProjectInitCommand(text) && !parseGrillMeCommand(text) &&
    !parseMainDebugShortcut(text) && !parseMainIntentShortcutForMode(text, "main_mode");
}

export function isQueuedWorkspaceGuidanceEligible(entry: WorkspaceTurnQueueEntry): boolean {
  const { payload } = entry.instruction;
  return entry.status === "queued" && !entry.claim && entry.instruction.source === "composer" &&
    isWorkspaceGuidanceText(payload.text) && !payload.images?.length && !payload.contextMentions?.length &&
    !payload.attachedFiles?.length && !payload.knowledgeReferences?.length &&
    Object.keys(payload.dispatchHints || {}).every(key => key === "subagentPreference");
}

export function isQueuedChatGuidanceEligible(message: QueuedUserMessage): boolean {
  return isWorkspaceGuidanceText(message.text) && !message.runtimeIntentOverride && !message.planInterviewMode &&
    !message.images?.length && !message.contextMentions?.length &&
    !message.attachedFiles?.length && !message.knowledgeReferences?.length;
}
