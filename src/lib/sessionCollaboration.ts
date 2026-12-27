import type { RuntimeV2RunIdentity } from "./runtime-v2/contracts";
import type { RuntimeV2TurnTaskItem } from "./runtime-v2/turnTaskTypes";
import type { ConversationTurn } from "./workflowModels";
import { normalizeWorkspacePathIdentity } from "./workspacePaths";
import { resolveSessionRuntimeKey } from "./sessionTypes";

export const COORDINATE_SESSIONS = "coordinate_sessions";
export const PREPARE_SESSION_CHANGE = "prepare_session_change";

/** A draft is data, never a grant to run a tool. Only the coordinator can
 * turn it into an ordinary, source-checked file operation. */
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

export function newSessionCollaboration(turnId: string, now: number): SessionCollaboration {
  return { id: turnId, startedAt: now, state: "active", assignments: [] };
}

export function activeCollaboration(state: { conversationTurns?: ConversationTurn[] }, turnId?: string) {
  const batch = state?.conversationTurns?.find(turn => turn.id === turnId)?.collaboration;
  return batch?.state === "active" ? batch : undefined;
}

export function isSessionMemberOf(
  member: SessionMember | undefined, workspace: string, sessionId: number, epoch?: string,
): member is SessionMember {
  return !!member && !!epoch && member.parent.sessionEpoch === epoch &&
    member.parent.sessionKey === resolveSessionRuntimeKey(workspace, sessionId);
}

export function sessionMemberFor(state: {
  sessionsByWorkspace?: Record<string, {id: number; collaborationMember?: SessionMember;
    managedDispatch?: {turnId: string}; planLifecycleEpoch?: string}[]>;
}, context: { runScopeKey: string; runSessionId?: number | null; turnId: string; runSessionEpoch?: string }) {
  if (!context?.turnId || !context.runSessionId) return;
  const session = state?.sessionsByWorkspace?.[context.runScopeKey]?.find(s => s.id === context.runSessionId);
  return session?.managedDispatch?.turnId === context.turnId &&
    (!context.runSessionEpoch || context.runSessionEpoch === session.planLifecycleEpoch)
    ? session.collaborationMember : undefined;
}

export function pendingSessionWork(batch?: SessionCollaboration) {
  return batch?.assignments.filter(a => a.phase === "queued" || a.phase === "running") ?? [];
}

export function remainingChangeTask(task: RuntimeV2TurnTaskItem) {
  return task.kind === "change" && (task.interrupted ||
    ["pending", "in_progress", "partial", "failed", "needs_attention", "blocked"].includes(task.status));
}

export function unreviewedSessionDrafts(batch?: SessionCollaboration) {
  return batch?.assignments.flatMap(item => item.drafts ?? []) ?? [];
}

export function hasOutstandingSessionWork(batch?: SessionCollaboration) {
  return batch?.assignments.some(a => !["applied", "canceled", "returned"].includes(a.phase)) ?? false;
}

export function scopeOverlaps(left: string, right: string) {
  const a = normalizeWorkspacePathIdentity(left).normalize("NFC");
  const b = normalizeWorkspacePathIdentity(right).normalize("NFC");
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

export function cleanCollaborationTarget(input: unknown): string | null {
  if (typeof input !== "string" || input.length > 520 || /[\x00-\x1f\x7f:*?<>|"\x60]/.test(input)) return null;
  const target = input.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  return target.split("/").every(part => part && part !== "." && part !== ".." && part === part.trim()) ? target : null;
}

/** The model chooses which changes to delegate. An inspection, a command,
 * a completed task or an arbitrary model-supplied path cannot mint a job.
 * Keep shared files with the coordinator unless one owner was selected. */
export function planSessionAssignments(
  tasks: readonly RuntimeV2TurnTaskItem[],
  requests: unknown,
  current: readonly SessionAssignment[],
  delivered: readonly string[] = [],
): { ok: true; assignments: SessionAssignment[]; shared: string[] } | { ok: false; message: string } {
  if (!Array.isArray(requests) || !requests.length || requests.length > tasks.length) {
    return { ok: false, message: "Select pending change task IDs from the current checklist." };
  }
  const additions: SessionAssignment[] = [];
  for (const item of requests) {
    const id = typeof item === "string" ? item : item?.task_id;
    const task = tasks.find(t => t.id === id);
    if (!task || task.kind !== "change" || task.command || !task.targets?.length ||
        !["pending", "in_progress", "partial", "blocked", "failed", "needs_attention"].includes(task.status) ||
        additions.some(a => a.taskId === task.id)) {
      return { ok: false, message: "Use a distinct unfinished change task with concrete file targets. Inspect, test and simple work stay with the coordinator." };
    }
    const previous = current.find(a => a.taskId === task.id);
    if (previous && (previous.stoppedByUser || !["failed", "blocked", "returned"].includes(previous.phase))) {
      return { ok: false, message: "Task already assigned or stopped. Review its existing result first: " + task.id };
    }
    const targets = [...new Set(task.targets.map(cleanCollaborationTarget))];
    if (targets.some(path => !path) || previous?.drafts?.length) {
      return { ok: false, message: "Check relative paths and resolve outstanding drafts first: " + task.id };
    }
    const allowed = (targets as string[]).filter(path =>
      ![...delivered, ...(previous?.applied ?? [])].some(done => scopeOverlaps(path, done)));
    const selected = typeof item === "object" && item?.targets !== undefined ? item.targets : allowed;
    if (!Array.isArray(selected) || !selected.length || !selected.every(t => allowed.includes(t))) {
      return { ok: false, message: "Choose only remaining files in the accepted task: " + task.id };
    }
    additions.push({ taskId: task.id, title: task.title, instruction: typeof item?.instruction === "string"
      ? item.instruction.trim().slice(0, 4000) : "", targets: [...new Set<string>(selected)],
      phase: "queued", attempt: (previous?.attempt ?? 0) + 1 });
  }
  const held = current.filter(a => a.phase === "running" || a.phase === "queued" || !!a.drafts?.length);
  const shared = new Set<string>();
  for (const item of additions) {
    for (const path of item.targets) {
      if (held.some(a => a.targets.some(t => scopeOverlaps(t, path)))) {
        return { ok: false, message: "An existing member owns this file. Wait or assign other targets: " + path };
      }
      if (additions.some(a => a !== item && a.targets.some(t => scopeOverlaps(t, path)))) shared.add(path);
    }
  }
  const assignments = current.slice();
  for (const item of additions) {
    item.targets = item.targets.filter(path => !shared.has(path));
    if (!item.targets.length) continue;
    const index = assignments.findIndex(a => a.taskId === item.taskId);
    if (index < 0) assignments.push(item);
    else assignments[index] = item;
  }
  return { ok: true, assignments, shared: [...shared] };
}
