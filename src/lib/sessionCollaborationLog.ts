import { appendDebugLog } from "./debugLog";
import type { SessionAssignment, SessionCollaboration, SessionMember } from "./sessionCollaboration";

type CollaborationEvent = "enabled" | "assignment_plan" | "assignment_rejected" | "member_started" |
  "queued" | "admission_failed" | "member_report" | "assignment_changed" | "draft_prepared" |
  "draft_rejected" | "draft_selected" | "write_blocked" | "write_confirmed" | "write_unconfirmed" |
  "stop_requested" | "stop_completed" | "stop_unconfirmed" | "restore" | "resume_requested" |
  "resume_rejected" | "resume_accepted" | "closed" | "deletion_review" | "deletion_changed" | "deleted" |
  "approval" | "preview" | "model_wait" | "model_started" | "model_finished" | "member_ignored" |
  "guidance_sent" | "guidance_rejected" | "guidance_received";

interface Fields {
  batch?: SessionCollaboration;
  link?: SessionMember;
  assignment?: SessionAssignment;
  sessionId?: number;
  reason?: string;
  origin?: "composer" | "approval" | "running" | "checklist" | "continuation" | "mobile" | "desktop";
  members?: number;
  drafts?: number;
  targets?: number;
  shared?: number;
  remaining?: number;
  applied?: number;
  uncertain?: number;
  elapsedMs?: number;
  revision?: number;
  blocked?: boolean;
  warning?: boolean;
}

// Only write bounded identifiers, counts and internal status codes. Never
// stringify a command, a draft, a tool error or a workspace/session key.
export function logCollaboration(event: CollaborationEvent, fields: Fields = {}) {
  try {
    const { batch, link, assignment } = fields;
    const phase = assignment?.phase ?? batch?.state;
    const task = assignment?.taskId ?? link?.taskId;
    const id = batch?.id ?? link?.batchId;
    const code = (value?: string) => value && /^[a-zA-Z0-9_.:-]{1,120}$/.test(value) ? value : undefined;
    appendDebugLog(fields.warning ? "warn" : "info", "session.collaboration", {
      event, batchId: code(id), taskId: code(task), phase, origin: fields.origin,
      attempt: assignment?.attempt ?? link?.attempt,
      member: fields.sessionId ?? assignment?.member?.sessionId,
      reason: code(fields.reason), blocked: fields.blocked, revision: fields.revision,
      members: fields.members ?? batch?.assignments.length,
      drafts: fields.drafts ?? assignment?.drafts?.length, targets: fields.targets ?? assignment?.targets.length,
      shared: fields.shared, remaining: fields.remaining, applied: fields.applied ?? assignment?.applied?.length,
      uncertain: fields.uncertain, elapsedMs: fields.elapsedMs,
    });
  } catch {
    // Diagnostics must never change the result of a mutation.
  }
}
