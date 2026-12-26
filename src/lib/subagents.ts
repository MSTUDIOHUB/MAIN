import type { AppConfig } from "./appTypes";
import type { RuntimeV2CheckpointMap } from "./runtime-v2/checkpoint";
import { projectSubagentFindings } from "./subagentFindings";
import { subagentDisplayName } from "./subagentDisplayName";
import {
  ensureFreshModelLaneMemorySnapshot,
  getModelLaneCapacityObservation,
  type ModelLaneCapacityObservation,
} from "./modelLaneCoordinator";
export type { SubagentDelegationPreference } from "./turnIntake";
import { appendRuntimeEvent, withEventSchema, type MainThreadEvent } from "./turnEvents";
import type { CollaborationAccessMode, CollaborationTaskKind, CollaborationWorkItemV1 } from "./collaborationWorkItems";

export type SubagentStatus =
  | "queued"
  | "starting"
  | "running"
  | "summarizing"
  | "completed"
  | "blocked"
  | "degraded"
  | "failed"
  | "canceled";

export type SubagentActivityStatus =
  | "running"
  | "completed"
  | "degraded"
  | "failed"
  | "canceled";

export interface SubagentActivity {
  id: string;
  timestampMs: number;
  status: SubagentActivityStatus;
  title: string;
  tool?: string;
  target?: string;
  detail?: string;
}

export interface SubagentProgress {
  phase: "queued" | "starting" | "waiting" | "thinking" | "tool" | "summarizing" | "done";
  title: string;
  tool?: string;
  target?: string;
  completedToolCalls?: number;
}

export const SUBAGENT_CLOSURE_SCHEMA_VERSION = 1 as const;

export interface SubagentClosureOwner {
  agentKind: "subagent";
  threadId: string;
  parentTurnId: string;
  collaborationTaskId?: string;
  subagentId: string;
  runId: string;
  parentRunId: string | null;
}

/**
 * Runtime-authored closure truth for one controlled child run. The model's
 * report remains display-only and must never be parsed to manufacture this
 * contract or to promote a partial handoff to completed.
 */
export interface SubagentClosureEnvelope {
  schemaVersion: typeof SUBAGENT_CLOSURE_SCHEMA_VERSION;
  owner: SubagentClosureOwner;
  scopeKey: string;
  status: Extract<SubagentStatus, "completed" | "blocked" | "degraded" | "failed" | "canceled">;
  state: "satisfied" | "partial" | "blocked";
  /** Null is the sole completed representation; incomplete closures carry runtime-owned work. */
  remainingWork: string | null;
  observationCount: number;
  substantiveEvidenceCount: number;
  acceptedEvidenceToolCallIds: string[];
  requiredPaths: string[];
  coveredPaths: string[];
  failedPaths: string[];
  uncoveredPaths: string[];
  /** Stable runtime code. `reason` is presentation detail and is not parsed. */
  reasonCode: string;
  reason: string;
}

export interface SubagentRunSnapshot {
  id: string;
  /** One immutable semantic task owns this fresh child instance. */
  collaborationTaskId?: string;
  workItem?: CollaborationWorkItemV1;
  /** Scheduled task metadata for display, independent of the model's role label. */
  taskKind?: CollaborationTaskKind;
  accessMode?: CollaborationAccessMode;
  parentTurnId: string;
  threadId: string;
  name: string;
  role: string;
  objective: string;
  scopeKey?: string;
  scope?: string;
  allowedPaths?: string[];
  expectedOutput?: string;
  /** Fresh runtime identity; absent only on persisted pre-closure-contract records. */
  runId?: string;
  parentRunId?: string | null;
  status: SubagentStatus;
  profile: "local" | "cloud";
  provider: string;
  model: string;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  completedAt?: number;
  closedAt?: number;
  summary?: string;
  error?: string;
  /** Provenance-backed tool observations returned by the child runtime. */
  evidenceCount?: number;
  observationCount?: number;
  substantiveEvidenceCount?: number;
  closureState?: "satisfied" | "partial" | "blocked";
  closureAudit?: SubagentClosureEnvelope;
  remainingWork?: string;
  parentHandoff?: string;
  progress?: SubagentProgress;
}

export type SubagentRunPatch = Partial<Pick<
  SubagentRunSnapshot,
  | "status"
  | "updatedAt"
  | "startedAt"
  | "completedAt"
  | "closedAt"
  | "summary"
  | "error"
  | "evidenceCount"
  | "observationCount"
  | "substantiveEvidenceCount"
  | "closureState"
  | "closureAudit"
  | "remainingWork"
  | "parentHandoff"
  | "progress"
>>;

export interface SubagentFinding {
  readonly ref?: string;
  readonly statement: string;
  readonly paths: readonly string[];
  readonly severity?: "blocking" | "advisory";
}

export interface SubagentRunRecord extends SubagentRunSnapshot {
  /** Derived only for the panel, never serialized in SubagentRunSnapshot. */
  findings: readonly SubagentFinding[];
  readPaths: readonly string[];
  adoptedFindingRefs: readonly string[];
  activities: SubagentActivity[];
  /** Child-owned evidence proven by a structured closure or hand-back event. */
  childEvidenceCount: number;
  /** A structured child result crossed the child runtime boundary. */
  returnedCount: number;
  /** Reserved for an explicit parent-delivery receipt; absence stays zero. */
  deliveredCount: number;
  /** Reserved for an explicit parent-adoption receipt; absence stays zero. */
  adoptedCount: number;
  /** Distinct findings referenced by the parent's adoption receipts for this child. */
  adoptedFindingCount: number;
  /** Runtime-owned terminal cause. Mutable model/status prose is not used. */
  terminalReason?: {
    code: string;
    detail: string;
  };
}

export interface SubagentCapacityPolicy {
  subagentCapacityReason?: ModelLaneCapacityObservation["subagentCapacityReason"];
  laneKey: string;
  profile: "local" | "cloud";
  provider: string;
  model: string;
  /** Current provider-request capacity, including the reserved parent. */
  maxTotalRequests: number;
  /** Highest simultaneous first-token overlap confirmed for this lane. */
  confirmedTotalRequests: number;
  confirmedOverlappingChildren: number;
  capacitySource: "configured" | "observed" | "probing";
  /** Whether parent and child provider requests can actually overlap. */
  modelRequestMode: "parallel" | "serialized";
  /** Child-request capacity after reserving the parent request. */
  maxActiveRequests: number;
  maxBurstActiveRequests: number;
  /** Safety fuse for simultaneously registered one-shot child workflows. */
  maxConcurrentChildren: number;
}

const TERMINAL_SUBAGENT_STATUSES = new Set<SubagentStatus>([
  "completed",
  "blocked",
  "degraded",
  "failed",
  "canceled",
]);

const ACTIVE_SUBAGENT_STATUSES = new Set<SubagentStatus>([
  "queued",
  "starting",
  "running",
  "summarizing",
]);

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

/**
 * Validate a child closure at a persistence or join boundary. Missing and
 * pre-contract payloads deliberately return false: compatibility is
 * fail-closed, never a prose-based completion upgrade.
 */
export function isAuthoritativeSubagentClosure(
  value: unknown,
  expectedOwner?: Partial<SubagentClosureOwner> & { scopeKey?: string },
): value is SubagentClosureEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const closure = value as Partial<SubagentClosureEnvelope>;
  const owner = closure.owner;
  if (
    closure.schemaVersion !== SUBAGENT_CLOSURE_SCHEMA_VERSION ||
    !owner ||
    owner.agentKind !== "subagent" ||
    !String(owner.threadId || "").trim() ||
    !String(owner.parentTurnId || "").trim() ||
    !String(owner.subagentId || "").trim() ||
    !String(owner.runId || "").trim() ||
    !(owner.parentRunId === null || typeof owner.parentRunId === "string") ||
    !String(closure.scopeKey || "").trim() ||
    !["completed", "blocked", "degraded", "failed", "canceled"].includes(String(closure.status || "")) ||
    !["satisfied", "partial", "blocked"].includes(String(closure.state || "")) ||
    !(closure.remainingWork === null || typeof closure.remainingWork === "string") ||
    !isNonNegativeInteger(closure.observationCount) ||
    !isNonNegativeInteger(closure.substantiveEvidenceCount) ||
    Number(closure.substantiveEvidenceCount) > Number(closure.observationCount) ||
    !isStringArray(closure.acceptedEvidenceToolCallIds) ||
    !isStringArray(closure.requiredPaths) ||
    !isStringArray(closure.coveredPaths) ||
    !isStringArray(closure.failedPaths) ||
    !isStringArray(closure.uncoveredPaths) ||
    !String(closure.reasonCode || "").trim() ||
    !String(closure.reason || "").trim()
  ) {
    return false;
  }

  for (const [key, expected] of Object.entries(expectedOwner || {})) {
    if (expected === undefined) continue;
    const actual = key === "scopeKey"
      ? closure.scopeKey
      : owner[key as keyof SubagentClosureOwner];
    if (actual !== expected) return false;
  }

  const remainingWork = String(closure.remainingWork || "").trim();
  if (closure.status === "completed") {
    return closure.state === "satisfied" &&
      closure.remainingWork === null &&
      closure.uncoveredPaths.length === 0 &&
      closure.failedPaths.length === 0;
  }
  if (closure.status === "degraded") {
    return closure.state === "partial" &&
      closure.substantiveEvidenceCount > 0 &&
      remainingWork.length > 0;
  }
  return closure.state === "blocked" && remainingWork.length > 0;
}

function projectFailClosedSubagentCompletion(
  record: SubagentRunRecord,
): SubagentRunRecord {
  if (record.status !== "completed") return record;
  const closureIsAuthoritative = isAuthoritativeSubagentClosure(record.closureAudit, {
    threadId: record.threadId,
    parentTurnId: record.parentTurnId,
    subagentId: record.id,
    ...(record.runId ? { runId: record.runId } : {}),
    ...(record.parentRunId !== undefined ? { parentRunId: record.parentRunId } : {}),
    ...(record.scopeKey ? { scopeKey: record.scopeKey } : {}),
  }) && record.closureAudit.status === record.status;
  if (closureIsAuthoritative) return record;
  const error = "SUBAGENT_CLOSURE_CONTRACT_MISSING: a persisted completion has no matching runtime-authored closure envelope.";
  return {
    ...record,
    status: "blocked",
    closureState: "blocked",
    remainingWork: record.objective,
    error: record.error || error,
    terminalReason: record.terminalReason || {
      code: "subagent_closure_contract_missing",
      detail: error,
    },
  };
}

function projectStructuredSubagentClosureFacts(
  record: SubagentRunRecord,
): SubagentRunRecord {
  const closure = record.closureAudit;
  if (!isAuthoritativeSubagentClosure(closure, {
    threadId: record.threadId,
    parentTurnId: record.parentTurnId,
    subagentId: record.id,
    ...(record.runId ? { runId: record.runId } : {}),
    ...(record.parentRunId !== undefined
      ? { parentRunId: record.parentRunId }
      : {}),
    ...(record.scopeKey ? { scopeKey: record.scopeKey } : {}),
  })) {
    return record;
  }
  const detail = String(closure.reason || "").trim();
  return {
    ...record,
    childEvidenceCount: Math.max(
      record.childEvidenceCount,
      Math.max(0, Math.floor(closure.substantiveEvidenceCount)),
    ),
    returnedCount: Math.max(record.returnedCount, 1),
    ...(record.status !== "completed" && detail
      ? {
          terminalReason: record.terminalReason || {
            code: String(closure.reasonCode || "subagent_closed"),
            detail,
          },
        }
      : {}),
  };
}

function resolveConfiguredModel(config: AppConfig): { provider: string; model: string } {
  if (config.activeProfile === "local") {
    return {
      provider: String(config.local.provider || "Local"),
      model: String(config.local.model || "Unselected local model"),
    };
  }

  const activeServer = config.cloudServers.find((server) => server.id === config.activeCloudServerId);
  return {
    provider: String(activeServer?.provider || config.cloud.provider || "Cloud"),
    model: String(activeServer?.model || config.cloud.model || "Unselected cloud model"),
  };
}

export async function resolveFreshSubagentCapacityPolicy(
  config: AppConfig | null | undefined,
): Promise<SubagentCapacityPolicy> {
  await ensureFreshModelLaneMemorySnapshot(config);
  return resolveSubagentCapacityPolicy(config);
}

export function resolveSubagentCapacityPolicy(
  config: AppConfig | null | undefined,
): SubagentCapacityPolicy {
  if (!config) {
    return {
      laneKey: "profile=unknown",
      profile: "local",
      provider: "Unknown",
      model: "Unknown",
      maxTotalRequests: 1,
      confirmedTotalRequests: 0,
      confirmedOverlappingChildren: 0,
      capacitySource: "probing",
      modelRequestMode: "serialized",
      maxActiveRequests: 0,
      maxBurstActiveRequests: 0,
      maxConcurrentChildren: 0,
    };
  }
  const profile = config.activeProfile === "cloud" ? "cloud" : "local";
  const configured = resolveConfiguredModel(config);
  const observed = getModelLaneCapacityObservation(config);
  return {
    laneKey: observed.laneKey,
    profile,
    provider: configured.provider,
    model: configured.model,
    maxTotalRequests: observed.maxActiveRequests,
    confirmedTotalRequests: observed.maxConfirmedActiveRequests,
    confirmedOverlappingChildren: observed.maxConfirmedOverlappingChildren,
    capacitySource: observed.configured
      ? "configured"
      : observed.maxConfirmedActiveRequests > 1
        ? "observed"
        : "probing",
    modelRequestMode: observed.requestMode,
    // Collaboration capacity is real overlap capacity. A serialized lane does
    // not advertise a child merely to transfer the parent's critical path to
    // another context and then make the parent wait for the same model.
    maxActiveRequests: observed.maxActiveSubagents,
    ...(observed.subagentCapacityReason ? { subagentCapacityReason: observed.subagentCapacityReason } : {}),
    maxBurstActiveRequests: observed.maxActiveSubagents,
    maxConcurrentChildren: observed.maxActiveSubagents,
  };
}

export function isSubagentTerminalStatus(status: SubagentStatus): boolean {
  return TERMINAL_SUBAGENT_STATUSES.has(status);
}

export function isSubagentActiveStatus(status: SubagentStatus): boolean {
  return ACTIVE_SUBAGENT_STATUSES.has(status);
}

function eventMatchesProjectedSubagent(
  event: {
    threadId: string;
    turnId: string;
    collaborationTaskId?: string;
    runId?: string;
    parentRunId?: string | null;
  },
  run: SubagentRunRecord,
): boolean {
  if (event.threadId !== run.threadId || event.turnId !== run.parentTurnId) {
    return false;
  }
  if (
    run.collaborationTaskId &&
    event.collaborationTaskId !== run.collaborationTaskId
  ) return false;
  if (
    run.runId &&
    (
      event.runId
        ? event.runId !== run.runId
        : !!run.collaborationTaskId
    )
  ) return false;
  if (
    run.parentRunId !== undefined &&
    (
      event.parentRunId !== undefined
        ? event.parentRunId !== run.parentRunId
        : !!run.collaborationTaskId
    )
  ) return false;
  return true;
}

export function projectSubagentRuns(
  events: readonly MainThreadEvent[],
  checkpoints?: Readonly<RuntimeV2CheckpointMap>,
): SubagentRunRecord[] {
  const records = new Map<string, SubagentRunRecord>();
  const adoptedFindings = new Map<string, Set<string>>();

  for (const event of events) {
    if (event.type === "subagent.created") {
      if (records.has(event.subagent.id)) continue;
      if (
        (event.subagentId && event.subagentId !== event.subagent.id) ||
        (
          event.collaborationTaskId &&
          event.subagent.collaborationTaskId !== event.collaborationTaskId
        ) ||
        (event.runId && event.subagent.runId !== event.runId) ||
        (
          event.parentRunId !== undefined &&
          event.subagent.parentRunId !== event.parentRunId
        )
      ) continue;
      const created = {
        ...event.subagent,
        name: subagentDisplayName(event.subagent),
        activities: [],
        childEvidenceCount: 0,
        returnedCount: 0,
        deliveredCount: 0,
        adoptedCount: 0,
        adoptedFindingCount: 0,
        adoptedFindingRefs: [],
        findings: [],
        readPaths: [],
        terminalReason: undefined,
      } satisfies SubagentRunRecord;
      records.set(
        event.subagent.id,
        projectStructuredSubagentClosureFacts(
          projectFailClosedSubagentCompletion(created),
        ),
      );
      continue;
    }

    if (event.type === "subagent.updated") {
      const current = records.get(event.subagentId);
      if (
        !current ||
        current.closedAt ||
        !eventMatchesProjectedSubagent(event, current)
      ) continue;
      const activities = event.activity
        ? [...current.activities, event.activity].slice(-80)
        : current.activities;
      const updated: SubagentRunRecord = {
        ...current,
        ...event.patch,
        activities,
        childEvidenceCount: current.childEvidenceCount,
        returnedCount: current.returnedCount,
        deliveredCount: current.deliveredCount,
        adoptedCount: current.adoptedCount,
        adoptedFindingCount: current.adoptedFindingCount,
        adoptedFindingRefs: current.adoptedFindingRefs,
        findings: current.findings,
        readPaths: current.readPaths,
        terminalReason: current.terminalReason,
      };
      records.set(
        event.subagentId,
        projectStructuredSubagentClosureFacts(
          projectFailClosedSubagentCompletion(updated),
        ),
      );
      continue;
    }

    if (event.type === "subagent.completed") {
      const current = records.get(event.subagentId);
      if (
        !current ||
        current.closedAt ||
        !eventMatchesProjectedSubagent(event, current)
      ) continue;
      records.set(event.subagentId, projectStructuredSubagentClosureFacts(
        projectFailClosedSubagentCompletion({
        ...current,
        status: event.status,
        completedAt: event.completedAt,
        updatedAt: Math.max(current.updatedAt, event.completedAt),
        returnedCount: Math.max(current.returnedCount, 1),
      })));
      continue;
    }

    if (event.type === "subagent.handoff_delivered") {
      const current = records.get(event.subagentId);
      if (
        !current ||
        current.returnedCount <= 0 ||
        !String(event.receiptId || "").trim() ||
        !Array.isArray(event.evidenceIds) ||
        !eventMatchesProjectedSubagent(event, current)
      ) {
        continue;
      }
      records.set(event.subagentId, {
        ...current,
        deliveredCount: current.deliveredCount + 1,
        updatedAt: Math.max(current.updatedAt, event.timestampMs),
      });
      continue;
    }

    if (event.type === "subagent.handoff_applied") {
      const current = records.get(event.subagentId);
      if (
        !current ||
        current.deliveredCount <= 0 ||
        !String(event.receiptId || "").trim() ||
        !String(event.sourceEventId || "").trim() ||
        !Array.isArray(event.evidenceIds) ||
        event.evidenceIds.length === 0 ||
        event.evidenceIds.some((id) => !String(id || "").trim()) ||
        !eventMatchesProjectedSubagent(event, current)
      ) {
        continue;
      }
      // A single evidence item can support several findings, and multiple
      // parent responses can cite the same finding again.
      if (Array.isArray(event.findingRefs) && event.findingRefs.length) {
        const refs = adoptedFindings.get(event.subagentId) ?? new Set<string>();
        for (const ref of event.findingRefs) {
          if (typeof ref === "string" && ref.trim()) refs.add(ref.trim());
        }
        adoptedFindings.set(event.subagentId, refs);
      }
      records.set(event.subagentId, {
        ...current,
        adoptedCount: current.adoptedCount + 1,
        adoptedFindingCount: adoptedFindings.get(event.subagentId)?.size ?? 0,
        updatedAt: Math.max(current.updatedAt, event.timestampMs),
      });
      continue;
    }

    if (event.type === "subagent.handed_back") {
      const current = records.get(event.subagentId);
      if (!current || !eventMatchesProjectedSubagent(event, current)) continue;
      const detail = String(event.reason || "").trim();
      records.set(event.subagentId, {
        ...current,
        childEvidenceCount: Math.max(
          current.childEvidenceCount,
          Math.max(0, Math.floor(Number(event.evidenceCount) || 0)),
        ),
        returnedCount: Math.max(current.returnedCount, 1),
        updatedAt: Math.max(current.updatedAt, event.timestampMs),
        ...(event.remainingWork
          ? { remainingWork: event.remainingWork }
          : {}),
        ...(detail
          ? {
              terminalReason: {
                code: "subagent_handed_back",
                detail,
              },
            }
          : {}),
      });
      continue;
    }

    if (event.type === "subagent.closed") {
      const current = records.get(event.subagentId);
      if (!current || !eventMatchesProjectedSubagent(event, current)) continue;
      const requestedTerminalStatus = isSubagentTerminalStatus(event.reason as SubagentStatus)
        ? event.reason as SubagentStatus
        : event.reason === "orphaned_after_restart" || event.reason === "runtime_controller_missing"
          ? "canceled"
          : current.status;
      const terminalStatus = requestedTerminalStatus === "completed" && current.status !== "completed"
        ? "blocked"
        : requestedTerminalStatus;
      records.set(event.subagentId, projectStructuredSubagentClosureFacts(
        projectFailClosedSubagentCompletion({
        ...current,
        status: terminalStatus,
        closedAt: event.closedAt,
        ...(isSubagentTerminalStatus(terminalStatus) && !current.completedAt
          ? { completedAt: event.closedAt }
          : {}),
        updatedAt: Math.max(current.updatedAt, event.closedAt),
      })));
      continue;
    }

    if (event.type === "subagent.dismissed") {
      records.delete(event.subagentId);
      adoptedFindings.delete(event.subagentId);
    }
  }

  for (const record of records.values()) {
    const refs = adoptedFindings.get(record.id);
    if (refs) record.adoptedFindingRefs = [...refs];
    const checkpoint = checkpoints?.[record.parentTurnId];
    if (checkpoint) projectSubagentFindings(record, checkpoint);
  }
  return [...records.values()].sort((a, b) => a.createdAt - b.createdAt);
}

interface SubagentRuntimeOwnership {
  sessionEpoch: string;
  generation: string;
}

interface OwnedSubagentAbortController extends SubagentRuntimeOwnership {
  subagentId: string;
  threadId: string;
  parentTurnId: string;
  controller: AbortController;
}

const childAbortControllers = new Map<string, OwnedSubagentAbortController>();

export interface SubagentScopeLease {
  threadId: string;
  /** Session-instance fence. Runtime leases always normalize this value. */
  sessionEpoch?: string;
  parentTurnId: string;
  subagentId: string;
  /** Runtime-instance fence for same-owner replacement races. */
  generation?: string;
  scopeKey: string;
  workspace: string;
  allowedPaths: string[];
  accessMode?: CollaborationAccessMode;
  createdAt: number;
}

const scopeLeases = new Map<string, SubagentScopeLease>();
// Reservations serialize child ownership without blocking the parent. They
// become active leases only when a child begins a real source-tool operation.
const scopeReservations = new Map<string, SubagentScopeLease>();
const LEGACY_SUBAGENT_SESSION_EPOCH = "legacy-session-epoch";

export function normalizeSubagentSessionEpoch(value: unknown): string {
  return String(value || "").trim() || LEGACY_SUBAGENT_SESSION_EPOCH;
}

interface SubagentScopeOwnershipExpectation extends SubagentRuntimeOwnership {
  threadId: string;
  parentTurnId: string;
}

function matchesScopeOwnership(
  lease: SubagentScopeLease,
  subagentId: string,
  expected?: SubagentScopeOwnershipExpectation,
): boolean {
  if (lease.subagentId !== subagentId) return false;
  if (!expected) return true;
  return lease.threadId === expected.threadId &&
    lease.parentTurnId === expected.parentTurnId &&
    normalizeSubagentSessionEpoch(lease.sessionEpoch) === expected.sessionEpoch &&
    String(lease.generation || "").trim() === expected.generation;
}

export function releaseSubagentScopeLease(
  subagentId: string,
  expected?: SubagentScopeOwnershipExpectation,
): void {
  for (const [key, lease] of scopeLeases.entries()) {
    if (matchesScopeOwnership(lease, subagentId, expected)) scopeLeases.delete(key);
  }
  for (const [key, reservation] of scopeReservations.entries()) {
    if (matchesScopeOwnership(reservation, subagentId, expected)) scopeReservations.delete(key);
  }
}

function matchingAbortControllerEntries(
  id: string,
  expected?: SubagentScopeOwnershipExpectation,
): Array<[string, OwnedSubagentAbortController]> {
  return [...childAbortControllers.entries()].filter(([, entry]) =>
    entry.subagentId === id &&
    (!expected || (
      entry.threadId === expected.threadId &&
      entry.parentTurnId === expected.parentTurnId &&
      entry.sessionEpoch === expected.sessionEpoch &&
      entry.generation === expected.generation
    ))
  );
}

export function cancelSubagentRun(
  id: string,
  expected?: SubagentScopeOwnershipExpectation,
): boolean {
  const entries = matchingAbortControllerEntries(id, expected);
  for (const [, entry] of entries) entry.controller.abort();
  return entries.length > 0;
}

export function hasLiveSubagentController(
  id: string,
  expected?: SubagentScopeOwnershipExpectation,
): boolean {
  return matchingAbortControllerEntries(id, expected).length > 0;
}

export function reconcileOrphanedSubagentEvents(
  events: readonly MainThreadEvent[],
  now = Date.now(),
): MainThreadEvent[] {
  let reconciled = [...events];
  for (const run of projectSubagentRuns(events)) {
    if (!isSubagentActiveStatus(run.status) || hasLiveSubagentController(run.id)) continue;
    releaseSubagentScopeLease(run.id);
    const error = "SUBAGENT_ORPHANED_AFTER_RESTART: the persisted run has no live runtime controller and was closed during session restore.";
    reconciled = appendRuntimeEvent(reconciled, withEventSchema({
      type: "subagent.updated",
      threadId: run.threadId,
      turnId: run.parentTurnId,
      timestampMs: now,
      collaborationTaskId: run.collaborationTaskId,
      subagentId: run.id,
      runId: run.runId,
      parentRunId: run.parentRunId,
      patch: {
        status: "canceled",
        updatedAt: now,
        completedAt: now,
        error,
        progress: {
          phase: "done",
          title: "Runtime record reconciled after restart",
          completedToolCalls: run.progress?.completedToolCalls || 0,
        },
      },
      activity: {
        id: `${run.id}-orphan-${now}`,
        timestampMs: now,
        status: "canceled",
        title: "Orphaned runtime record closed during restore",
        detail: error,
      },
    }));
    reconciled = appendRuntimeEvent(reconciled, withEventSchema({
      type: "subagent.closed",
      threadId: run.threadId,
      turnId: run.parentTurnId,
      timestampMs: now,
      collaborationTaskId: run.collaborationTaskId,
      subagentId: run.id,
      runId: run.runId,
      parentRunId: run.parentRunId,
      closedAt: now,
      reason: "orphaned_after_restart",
    }));
  }
  return reconciled;
}
