import { appendDebugLog } from "./debugLog";
import type { SessionCollaboration, SessionMember } from "./sessionCollaboration";

type CollaborationEvent = "write_unconfirmed" | "stop_requested" | "stop_completed" | "stop_unconfirmed" |
  "restore" | "deletion_review" | "deletion_changed" | "deleted" | "preview";

interface Fields {
  batch?: SessionCollaboration;
  link?: SessionMember;
  sessionId?: number;
  reason?: string;
  origin?: "mobile" | "desktop";
  members?: number;
  drafts?: number;
  remaining?: number;
  applied?: number;
  uncertain?: number;
  warning?: boolean;
}

// Only write bounded identifiers, counts and internal status codes. Never
// stringify a command, a draft, a tool error or a workspace/session key.
export function logCollaboration(event: CollaborationEvent, fields: Fields = {}) {
  try {
    const { batch, link } = fields;
    const id = batch?.id ?? link?.batchId;
    const code = (value?: string) => value && /^[a-zA-Z0-9_.:-]{1,120}$/.test(value) ? value : undefined;
    appendDebugLog(fields.warning ? "warn" : "info", "session.collaboration", {
      event, batchId: code(id), taskId: code(link?.taskId), phase: batch?.state, origin: fields.origin,
      attempt: link?.attempt,
      member: fields.sessionId,
      reason: code(fields.reason),
      members: fields.members ?? batch?.assignments.length,
      drafts: fields.drafts,
      remaining: fields.remaining, applied: fields.applied,
      uncertain: fields.uncertain,
    });
  } catch {
    // Diagnostics must never change the result of a mutation.
  }
}
