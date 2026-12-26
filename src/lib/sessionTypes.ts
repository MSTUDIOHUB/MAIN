import type { AttachedFile } from "./attachments";
import type { ResolvedRunIntent } from "./runIntent";
import type { CanonicalRunIdentity } from "./turnRuntimeContract";

export const GLOBAL_CHAT_KEY = "__MAIN_GLOBAL_CHAT__";

export function resolveSessionWorkspaceKey(workspace: string | null | undefined): string {
  const normalizedWorkspace = String(workspace || "").trim();
  return normalizedWorkspace || GLOBAL_CHAT_KEY;
}

export function resolveGlobalChatSessionKey(sessionId: number | null | undefined): string | null {
  return sessionId ? `${GLOBAL_CHAT_KEY}:${sessionId}` : null;
}

export function resolveSessionRuntimeKey(
  workspaceOrScope: string | null | undefined,
  sessionId: number | null | undefined,
): string | null {
  if (!sessionId) return null;
  return `${resolveSessionWorkspaceKey(workspaceOrScope)}:${sessionId}`;
}

export interface ParsedSessionRuntimeKey {
  workspaceKey: string;
  currentWorkspace: string;
  sessionId: number;
}

export function parseSessionRuntimeKey(
  sessionKey: string | null | undefined,
): ParsedSessionRuntimeKey | null {
  const normalized = String(sessionKey || "").trim();
  const separatorIndex = normalized.lastIndexOf(":");
  if (separatorIndex <= 0 || separatorIndex === normalized.length - 1) return null;
  const sessionId = Number(normalized.slice(separatorIndex + 1));
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) return null;
  const workspaceKey = normalized.slice(0, separatorIndex);
  return {
    workspaceKey,
    currentWorkspace: workspaceKey === GLOBAL_CHAT_KEY ? "" : workspaceKey,
    sessionId,
  };
}

export interface SessionModelConfig {
  provider: string;
  endpoint: string;
  model: string;
  activeProfile: "local" | "cloud";
}

export interface SessionForkLineage {
  sourceSessionId: number;
  sourceTitle: string;
  sourceTurnId?: string | null;
  sourceTurnNumber?: number | null;
  forkedAt: number;
}

export interface ProviderCompatibilityRuntimeLaneState {
  forceXmlTools: boolean;
  fallbackExpiresAt: number | null;
  nativeSuccessStreak: number;
  lastFallbackAt: number;
  /** Until this instant, preserve native tools but omit the rejected `required` value. */
  requiredToolChoiceFallbackExpiresAt?: number | null;
}

export interface QueuedUserMessage {
  id: string;
  /** Session generation captured when the queue entry is created. */
  sessionEpoch?: string;
  /** Immutable network-read snapshot frozen at enqueue time; never rebuilt from live settings on dequeue. */
  networkRead?: import("./networkRead").NetworkReadPolicy;
  /** True when a legacy queued entry lacked a trusted snapshot and restored fail-closed (disabled). */
  networkReadRestoredDisabled?: boolean;
  /** A queued phone message must not inherit the desktop's model or network switch. */
  remoteWeb?: { sessionEpoch: string; modelId?: string; webSearchEnabled: boolean };
  /** Session owner captured when the queue entry is created. */
  sessionKey?: string;
  /** Composer messages can be dispatched after this specific Turn concludes. */
  afterTurnId?: string;
  text: string;
  images?: string[];
  contextMentions?: string[];
  attachedFiles?: AttachedFile[];
  knowledgeReferences?: readonly import("./knowledgeReferences").KnowledgeReference[];
  /** Preserve the resolved workflow contract across the busy-run queue. */
  runtimeIntentOverride?: ResolvedRunIntent;
  planInterviewMode?: import("./grillMe").PlanInterviewMode;


  /** User guidance captured with the authorized continuation; never rebuilt from queue text. */

  createdAt: number;
  status: "queued";
}

export interface ActiveGuidance {
  schemaVersion: 1;
  id: string;
  text: string;
  /** Guidance is a one-shot input owned by one exact Run attempt. */
  target: CanonicalRunIdentity;
  createdAt: number;
  consumedAt?: number | null;
}

export interface PlanApprovalHandoff {
  planTurnId: string;
  requestedAt: number;
  /** Exact immutable approval capability that owns this handoff. */
  approvalLeaseId: string;
  /** One-shot execution attempt minted from the approval capability. */
  executionLeaseId: string;
  /** Session generation captured when the review decision was accepted. */
  sessionEpoch: string;
  /** Exact review request resolved by the user. */
  reviewRequestId: string;
  executionTurnId: string;
  /** Preallocated child owner so approval progress is never unowned. */
  executionRunId: string;
  executionAttempt: number;
  executionInstructionHash: string;
  prompt: string;
  /** Identity of the exact reviewable artifact revision the user approved. */
  planRevision: number;
  artifactHash: string;
  artifactPaths: string[];
  /** The planning run that produced the reviewed artifact. */
  parentRunId: string | null;
}

/** The storage adapter also returns placeholder objects for absent legacy
 * sessions. Never interpret their id or a non-null object as a receipt. */
export function isStoredSessionRecord(value: unknown, sessionId: number, workspace: string): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const root = typeof record.workspaceRoot === "string" ? record.workspaceRoot.trim() : "";
  return record.storageStatus !== "missing" && String(record.id) === String(sessionId) &&
    (!root || root === workspace || root.replace(/\\/g, "/").replace(/\/$/, "") === workspace.replace(/\\/g, "/").replace(/\/$/, ""));
}
