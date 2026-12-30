import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import type { TurnAggregateV1 } from "./aggregate";

export const VISUAL_PREVIEW_INVALID = "visual_preview_invalid";

/** Presentation feedback belongs to the last answer at this exact frontier.
 * A new instruction, observation or effect supersedes it. */
export function pendingVisualRepair(state?: TurnAggregateV1 | null) {
  if (!state?.run) return;
  for (let i = state.events.length - 1; i >= 0; i--) {
    const event = state.events[i];
    if (event.type === "projection.published" || event.type === "soft_signal.observed" ||
        (event.type === "command.scheduled" && event.command.kind === "request_model") ||
        (event.type === "command.completed" && event.status === "succeeded")) continue;
    if (event.type !== "provider.responded" || !event.run || !isSameCanonicalRunIdentity(event.run, state.run.identity) ||
        !event.result.diagnostics?.length) return;
    const issue = event.result.diagnostics.find(item => item.code === VISUAL_PREVIEW_INVALID);
    if (issue) return { issue, draft: event.result.visibleText || "" };
    // An inadmissible tool call or malformed response during repair must
    // not reopen the project tools on the next attempt.
    if (event.result.toolCalls.length) return;
    const request = state.events.find(item => item.type === "command.scheduled" &&
      item.command.idempotencyKey === event.idempotencyKey);
    if (request?.type !== "command.scheduled" || request.command.payload.visualRepair !== true) return;
  }
}
