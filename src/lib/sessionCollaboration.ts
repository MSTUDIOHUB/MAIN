import type { RuntimeV2RunIdentity } from "./runtime-v2/contracts";
import type { RuntimeV2TurnTaskItem } from "./runtime-v2/turnTaskTypes";
import { resolveSessionRuntimeKey } from "./sessionTypes";

/** Historical multi-session data is retained only for read-only previews,
 * cleanup and reconciliation of interrupted effects. It grants no authority. */
export interface SessionDraft {
  id: string;
  path: string;
  baseVersion: string | null;
  search?: string;
  content: string;
}

export interface SessionWorkReport {
  run: RuntimeV2RunIdentity;
  revision: number;
  message: string;
  blocked?: boolean;
  /** Public progress messages in the exact member Turn. Draft payloads are
   * kept once, and coordinator replies use ordinary guidance entries. */
  history?: { revision: number; message: string; blocked: boolean }[];
  drafts: SessionDraft[];
}

/** Only this small immutable link goes into the Session list projection.
 * The coordinator's Turn and the member's Turn own the actual work. */
export interface SessionMember {
  batchId: string;
  startedAt: number;
  parent: RuntimeV2RunIdentity;
  taskId: string;
  attempt: number;
  position: number;
  targets: string[];
}

export interface SessionAssignment {
  taskId: string;
  title: string;
  instruction: string;
  targets: string[];
  attempt: number;
  phase: "queued" | "running" | "review" | "blocked" | "failed" | "canceled" | "returned" | "applied";
  member?: RuntimeV2RunIdentity & { sessionId: number };
  owner?: RuntimeV2RunIdentity;
  message?: string;
  reportRevision?: number;
  notice?: "blocked" | "approval";
  stoppedByUser?: boolean;
  drafts?: SessionDraft[];
  /** Paths with a real successful parent file receipt, never model claims. */
  applied?: string[];
}

export interface SessionCollaboration {
  id: string;
  startedAt: number;
  state: "active" | "stopping" | "stopped" | "paused" | "completed";
  assignments: SessionAssignment[];
  /** A continuation belongs to the same batch, with a fresh Turn authority. */
  previousTurnId?: string;
  /** Snapshot of the user-selected, unfinished checklist. No execution leases. */
  sourceTasks?: RuntimeV2TurnTaskItem[];
  delivered?: string[];
  uncertain?: { name: string; identity: string; targets: string[] }[];
}

export function isSessionMemberOf(
  member: SessionMember | undefined, workspace: string, sessionId: number, epoch?: string,
): member is SessionMember {
  return !!member && !!epoch && member.parent.sessionEpoch === epoch &&
    member.parent.sessionKey === resolveSessionRuntimeKey(workspace, sessionId);
}

export function pendingSessionWork(batch?: SessionCollaboration) {
  return batch?.assignments.filter(a => a.phase === "queued" || a.phase === "running") ?? [];
}

export function unreviewedSessionDrafts(batch?: SessionCollaboration) {
  return batch?.assignments.flatMap(item => item.drafts ?? []) ?? [];
}

export function hasOutstandingSessionWork(batch?: SessionCollaboration) {
  return batch?.assignments.some(a => !["applied", "canceled", "returned"].includes(a.phase)) ?? false;
}
