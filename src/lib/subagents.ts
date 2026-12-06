import type { AppConfig } from "./appTypes";
import { getModelLaneCapacityObservation } from "./modelLaneCoordinator";
export type { SubagentDelegationPreference } from "./turnIntake";
import type {
  FileReadObservationIdentity,
  FileReadWindowIdentity,
} from "./fileReadObservation";
import { appendRuntimeEvent, withEventSchema, type MainThreadEvent } from "./turnEvents";
import { COLLABORATION_LEDGER_SCHEMA_VERSION, type CollaborationAccessMode, type CollaborationLedgerV1, type CollaborationTaskLifecycleState, type CollaborationTaskTerminalState, type CollaborationWorkItemV1 } from "./collaborationWorkItems";
import type { PlanExecutionEvidenceEntry } from "./workflowModels";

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

export interface SubagentRunRecord extends SubagentRunSnapshot {
  activities: SubagentActivity[];
  /** Child-owned evidence proven by a structured closure or hand-back event. */
  childEvidenceCount: number;
  /** A structured child result crossed the child runtime boundary. */
  returnedCount: number;
  /** Reserved for an explicit parent-delivery receipt; absence stays zero. */
  deliveredCount: number;
  /** Reserved for an explicit parent-adoption receipt; absence stays zero. */
  adoptedCount: number;
  /** Runtime-owned terminal cause. Mutable model/status prose is not used. */
  terminalReason?: {
    code: string;
    detail: string;
  };
}

export type DelegationDecisionReason =
  | "explicit_preference"
  | "explicit_permission"
  | "collaboration_not_enabled"
  | "phase_not_eligible"
  | "user_forbidden"
  | "workspace_unavailable"
  | "subagent_recursion_forbidden"
  | "turn_capacity_reached"
  | "overlapping_active_scope"
  | "invalid_task_contract"
  | "duplicate_semantic_task"
  | "evidence_already_satisfied"
  | "dependency_unresolved"
  | "write_not_authorized"
  | "runtime_capacity_busy"
  | "runtime_capacity_degraded";

export interface SubagentEvidenceFactReference {
  fact: string;
  sourceToolCallId?: string;
  sourceObservationKey?: string;
  sourceVersion?: string;
  sourceRange?: FileReadWindowIdentity;
}

export interface SubagentObservationOwner {
  agentKind: "subagent";
  collaborationTaskId?: string;
  subagentId: string;
  parentTurnId?: string;
  runId?: string;
}

export interface SubagentEvidenceProvenance {
  source: "tool_observation";
  /** The child run that actually observed this source. */
  owner: SubagentObservationOwner;
  sourceToolCallId?: string;
  sourceObservation?: FileReadObservationIdentity;
  sourceVersion?: string;
  sourceContentHash?: string;
  sourceContentChars?: number;
  sourceRange?: FileReadWindowIdentity;
  factReferences?: SubagentEvidenceFactReference[];
}

export interface SubagentEvidenceItem {
  tool: string;
  target: string;
  detail: string;
  facts?: string[];
  observation?: {
    kind: "source" | "structure" | "search" | "diff";
    sourcePath: string;
    contentChars: number;
    negative: boolean;
    substantive: boolean;
    /** Exact paths parsed from a runtime-owned search/reference result. */
    observedTargetRefs?: string[];
    /** Exact syntax occurrences parsed from that result; child prose cannot author these. */
    observedOccurrences?: Array<{
      targetRef: string;
      anchorLine: number;
      startLine: number;
      endLine: number;
      role?: string;
      syntaxKind?: string;
    }>;
    /** Exact symbol used by the runtime-owned reference query. */
    queryRef?: string;
  };
  provenance: SubagentEvidenceProvenance;
}

export interface SubagentResultEnvelope {
  subagentId: string;
  collaborationTaskId?: string;
  name: string;
  scopeKey: string;
  status: SubagentStatus;
  summary: string;
  /** Child-authored synthesis is a hypothesis; only provenance-backed evidence is trusted. */
  summaryTrust: "unverified_hypothesis";
  evidence: SubagentEvidenceItem[];
  /** Runtime-authored successful child mutations awaiting parent validation. */
  mutationEvidence?: PlanExecutionEvidenceEntry[];
  /** Sole runtime authority for whether this child scope is closed. */
  closureAudit: SubagentClosureEnvelope;
  blocker?: string;
  remainingWork?: string;
  /** Work that is intentionally outside the child's read-only ownership. */
  parentHandoff?: string;
  error?: string;
}

export interface SubagentCapacityPolicy {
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

export function projectSubagentRuns(events: readonly MainThreadEvent[]): SubagentRunRecord[] {
  const records = new Map<string, SubagentRunRecord>();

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
        activities: [],
        childEvidenceCount: 0,
        returnedCount: 0,
        deliveredCount: 0,
        adoptedCount: 0,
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
      records.set(event.subagentId, {
        ...current,
        adoptedCount: current.adoptedCount + 1,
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
    }
  }

  return [...records.values()].sort((a, b) => a.createdAt - b.createdAt);
}

interface CapacityWaiter {
  signal?: AbortSignal;
  resolve: () => void;
  reject: (error: Error) => void;
  onAbort?: () => void;
}

interface CapacityLaneState {
  active: number;
  limit: number;
  queue: CapacityWaiter[];
  policy: SubagentCapacityPolicy;
  reevaluationTimer: ReturnType<typeof setTimeout> | null;
}

const capacityLanes = new Map<string, CapacityLaneState>();
const degradedUntilByLane = new Map<string, number>();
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

interface SubagentRuntimeSample {
  recordedAt: number;
  startupMs: number;
  capacityWaitMs: number;
  successful: boolean;
}

const runtimeSamplesByLane = new Map<string, SubagentRuntimeSample[]>();

export interface CoordinatedSubagentRun {
  threadId: string;
  /** Session-instance fence. Runtime registrations always normalize this value. */
  sessionEpoch?: string;
  parentTurnId: string;
  collaborationTaskId?: string;
  subagentId: string;
  /** Runtime-instance fence for same-owner replacement races. */
  generation?: string;
  name: string;
  scopeKey: string;
  objective?: string;
  runId?: string;
  parentRunId?: string | null;
  completion: Promise<SubagentResultEnvelope>;
  result?: SubagentResultEnvelope;
  createdAt?: number;
  completedAt?: number;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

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

const coordinatedRuns = new Map<string, CoordinatedSubagentRun>();
/** Terminal, context-free result receipts waiting for parent consumption. */
const completedCoordinatedRuns = new Map<string, CoordinatedSubagentRun>();
/** A closed agent identity is a permanent tombstone for its parent Turn. */
const closedCoordinatedRunKeys = new Set<string>();
const scopeLeases = new Map<string, SubagentScopeLease>();
// Reservations serialize child ownership without blocking the parent. They
// become active leases only when a child begins a real source-tool operation.
const scopeReservations = new Map<string, SubagentScopeLease>();
const COORDINATED_RESULT_TTL_MS = 10 * 60_000;
const LEGACY_SUBAGENT_SESSION_EPOCH = "legacy-session-epoch";
let coordinationGenerationSequence = 0;

interface CollaborationTaskRuntimeRecord {
  threadId: string;
  sessionEpoch: string;
  parentTurnId: string;
  workItem: CollaborationWorkItemV1;
  subagentId: string;
  runId: string;
  state: CollaborationTaskLifecycleState;
  terminalState?: CollaborationTaskTerminalState;
  createdAt: number;
  updatedAt: number;
  closedAt?: number;
  evidenceReceiptIds: string[];
  result?: SubagentResultEnvelope;
}

const collaborationTaskRecords = new Map<string, CollaborationTaskRuntimeRecord>();

function collaborationParentKey(input: {
  threadId: string;
  sessionEpoch?: string;
  parentTurnId: string;
}): string {
  return [
    input.threadId,
    normalizeSubagentSessionEpoch(input.sessionEpoch),
    input.parentTurnId,
  ].join("::");
}

function collaborationTaskKey(input: {
  threadId: string;
  sessionEpoch?: string;
  parentTurnId: string;
  collaborationTaskId: string;
}): string {
  return `${collaborationParentKey(input)}::${input.collaborationTaskId}`;
}

function getCollaborationTaskRecordsForParent(input: {
  threadId: string;
  sessionEpoch?: string;
  parentTurnId: string;
}): CollaborationTaskRuntimeRecord[] {
  const parentKey = `${collaborationParentKey(input)}::`;
  return [...collaborationTaskRecords.entries()]
    .filter(([key]) => key.startsWith(parentKey))
    .map(([, record]) => record);
}

export type CollaborationTaskAdmission =
  | { action: "admit" }
  | {
      action: "defer";
      reason: Extract<
        DelegationDecisionReason,
        "duplicate_semantic_task" | "evidence_already_satisfied" | "dependency_unresolved"
      >;
      existing?: CollaborationTaskRuntimeRecord;
    };

/**
 * Admit semantic work, not path topology. Paths remain a lease boundary only.
 * An explicit independent review may intentionally overlap the reviewed task;
 * every other matching semantic fingerprint is one immutable task.
 */
export function evaluateCollaborationTaskAdmission(input: {
  threadId: string;
  sessionEpoch?: string;
  parentTurnId: string;
  workItem: CollaborationWorkItemV1;
}): CollaborationTaskAdmission {
  const existing = getCollaborationTaskRecordsForParent(input);
  const unresolvedDependency = input.workItem.dependsOn.find((dependency) => {
    const owner = existing.find((record) =>
      record.workItem.collaborationTaskId === dependency ||
      record.workItem.taskKey.toLocaleLowerCase() === dependency.toLocaleLowerCase()
    );
    return !owner || !(
      owner.terminalState === "completed" ||
      owner.terminalState === "partial" ||
      owner.state === "completed" ||
      owner.state === "partial"
    );
  });
  if (unresolvedDependency) {
    return { action: "defer", reason: "dependency_unresolved" };
  }
  const intentionalReview = input.workItem.taskKind === "review" &&
    !!input.workItem.independentReviewOf;
  if (
    intentionalReview &&
    !existing.some((record) =>
      record.workItem.collaborationTaskId ===
        input.workItem.independentReviewOf ||
      record.workItem.taskKey.toLocaleLowerCase() ===
        input.workItem.independentReviewOf?.toLocaleLowerCase()
    )
  ) {
    return { action: "defer", reason: "dependency_unresolved" };
  }
  const duplicate = existing.find((record) =>
    (
      record.workItem.semanticFingerprint === input.workItem.semanticFingerprint ||
      record.workItem.taskKey.toLocaleLowerCase() ===
        input.workItem.taskKey.toLocaleLowerCase()
    ) &&
    !(
      intentionalReview &&
      (
        record.workItem.collaborationTaskId === input.workItem.independentReviewOf ||
        record.workItem.taskKey === input.workItem.independentReviewOf ||
        record.workItem.independentReviewOf === input.workItem.independentReviewOf
      )
    )
  );
  if (!duplicate) return { action: "admit" };
  const satisfiedByLiveResult =
    duplicate.result?.closureAudit.state === "satisfied" &&
    duplicate.result.evidence.length > 0;
  const satisfiedByVerifiedReceipt =
    duplicate.terminalState === "completed" &&
    duplicate.evidenceReceiptIds.length > 0;
  const satisfied = satisfiedByLiveResult || satisfiedByVerifiedReceipt;
  return {
    action: "defer",
    reason: satisfied ? "evidence_already_satisfied" : "duplicate_semantic_task",
    existing: duplicate,
  };
}

export function registerCollaborationTask(input: {
  threadId: string;
  sessionEpoch?: string;
  parentTurnId: string;
  workItem: CollaborationWorkItemV1;
  subagentId: string;
  runId: string;
  now?: number;
}): void {
  const sessionEpoch = normalizeSubagentSessionEpoch(input.sessionEpoch);
  if (
    !input.workItem.collaborationTaskId ||
    !String(input.subagentId || "").trim() ||
    !String(input.runId || "").trim()
  ) {
    throw new Error("COLLABORATION_RUNTIME_IDENTITY_REQUIRED");
  }
  const key = collaborationTaskKey({
    threadId: input.threadId,
    sessionEpoch,
    parentTurnId: input.parentTurnId,
    collaborationTaskId: input.workItem.collaborationTaskId,
  });
  if (collaborationTaskRecords.has(key)) {
    throw new Error("COLLABORATION_TASK_ID_ALREADY_REGISTERED");
  }
  const existingIdentity = getCollaborationTaskRecordsForParent({
    threadId: input.threadId,
    sessionEpoch,
    parentTurnId: input.parentTurnId,
  }).find((record) =>
    record.subagentId === input.subagentId ||
    record.runId === input.runId
  );
  if (existingIdentity) {
    throw new Error("COLLABORATION_RUNTIME_IDENTITY_ALREADY_REGISTERED");
  }
  const now = input.now ?? Date.now();
  collaborationTaskRecords.set(key, {
    threadId: input.threadId,
    sessionEpoch,
    parentTurnId: input.parentTurnId,
    workItem: input.workItem,
    subagentId: input.subagentId,
    runId: input.runId,
    state: "created",
    evidenceReceiptIds: [],
    createdAt: now,
    updatedAt: now,
  });
}

export function updateCollaborationTaskState(input: {
  threadId: string;
  sessionEpoch?: string;
  parentTurnId: string;
  collaborationTaskId: string;
  state: CollaborationTaskLifecycleState;
  result?: SubagentResultEnvelope;
  now?: number;
}): boolean {
  const key = collaborationTaskKey(input);
  const record = collaborationTaskRecords.get(key);
  if (!record || record.state === "closed") return false;
  const activeStates = new Set<CollaborationTaskLifecycleState>([
    "created",
    "queued",
    "running",
    "summarizing",
  ]);
  const terminalStates = new Set<CollaborationTaskLifecycleState>([
    "completed",
    "partial",
    "blocked",
    "canceled",
    "interrupted",
  ]);
  const transitionAllowed = input.state === record.state ||
    (
      record.state === "created" &&
      (
        input.state === "queued" ||
        input.state === "running" ||
        input.state === "summarizing" ||
        terminalStates.has(input.state) ||
        input.state === "closed"
      )
    ) ||
    (
      record.state === "queued" &&
      (
        input.state === "running" ||
        input.state === "summarizing" ||
        terminalStates.has(input.state) ||
        input.state === "closed"
      )
    ) ||
    (
      record.state === "running" &&
      (
        input.state === "summarizing" ||
        terminalStates.has(input.state) ||
        input.state === "closed"
      )
    ) ||
    (
      record.state === "summarizing" &&
      (terminalStates.has(input.state) || input.state === "closed")
    ) ||
    (terminalStates.has(record.state) && input.state === "closed");
  if (
    !transitionAllowed ||
    !(
      activeStates.has(input.state) ||
      terminalStates.has(input.state) ||
      input.state === "closed"
    )
  ) return false;
  const now = input.now ?? Date.now();
  const terminalState = (
    ["completed", "partial", "blocked", "canceled", "interrupted"] as const
  ).includes(input.state as CollaborationTaskTerminalState)
    ? input.state as CollaborationTaskTerminalState
    : undefined;
  record.state = input.state;
  if (terminalState) record.terminalState = terminalState;
  if (input.state === "closed" && !record.terminalState) {
    record.terminalState = "interrupted";
  }
  record.updatedAt = Math.max(record.updatedAt, now);
  if (input.result) record.result = input.result;
  if (input.state === "closed") record.closedAt = now;
  return true;
}

export function getCollaborationLedgerForParent(input: {
  threadId: string;
  sessionEpoch?: string;
  parentTurnId: string;
  evidenceReceiptIdsByTask?: ReadonlyMap<string, readonly string[]> |
    Record<string, readonly string[]>;
  now?: number;
}): CollaborationLedgerV1 {
  const receiptIdsForTask = (collaborationTaskId: string): readonly string[] => {
    if (!input.evidenceReceiptIdsByTask) return [];
    const source = input.evidenceReceiptIdsByTask;
    return typeof (source as ReadonlyMap<string, readonly string[]>).get === "function"
      ? (source as ReadonlyMap<string, readonly string[]>).get(collaborationTaskId) || []
      : (source as Record<string, readonly string[]>)[collaborationTaskId] || [];
  };
  const entries = getCollaborationTaskRecordsForParent(input)
    .sort((left, right) => left.createdAt - right.createdAt)
    .map((record) => ({
      workItem: record.workItem,
      parentTurnId: record.parentTurnId,
      subagentId: record.subagentId,
      runId: record.runId,
      state: record.state,
      ...(record.terminalState ? { terminalState: record.terminalState } : {}),
      evidenceReceiptIds: [...new Set(
        [
          ...record.evidenceReceiptIds,
          ...receiptIdsForTask(record.workItem.collaborationTaskId),
        ],
      )],
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(record.closedAt ? { closedAt: record.closedAt } : {}),
    }));
  return {
    schemaVersion: COLLABORATION_LEDGER_SCHEMA_VERSION,
    parentTurnId: input.parentTurnId,
    entries,
    updatedAt: Math.max(input.now ?? Date.now(), ...entries.map((entry) => entry.updatedAt)),
  };
}

/**
 * Rehydrate only immutable task identities and verified receipt references.
 * Child prompts, messages, summaries, controllers, and leases are deliberately
 * absent, so a restored entry can prevent duplicate work but can never revive
 * the closed subagent.
 */
export function restoreCollaborationRuntimeLedgerForParent(input: {
  threadId: string;
  sessionEpoch?: string;
  ledger: CollaborationLedgerV1;
}): void {
  const sessionEpoch = normalizeSubagentSessionEpoch(input.sessionEpoch);
  for (const entry of input.ledger.entries) {
    const key = collaborationTaskKey({
      threadId: input.threadId,
      sessionEpoch,
      parentTurnId: input.ledger.parentTurnId,
      collaborationTaskId: entry.workItem.collaborationTaskId,
    });
    const existing = collaborationTaskRecords.get(key);
    if (existing) {
      if (
        existing.subagentId !== entry.subagentId ||
        existing.runId !== entry.runId ||
        existing.workItem.semanticFingerprint !==
          entry.workItem.semanticFingerprint
      ) {
        throw new Error("COLLABORATION_LEDGER_IDENTITY_CONFLICT");
      }
      existing.evidenceReceiptIds = [...new Set([
        ...existing.evidenceReceiptIds,
        ...entry.evidenceReceiptIds,
      ])];
      continue;
    }
    const restoredTerminalState: CollaborationTaskTerminalState =
      entry.terminalState ||
      (
          entry.state !== "closed" &&
          ["completed", "partial", "blocked", "canceled", "interrupted"]
            .includes(entry.state)
        ? entry.state as CollaborationTaskTerminalState
        : "interrupted"
      );
    const restoredAt = Math.max(entry.updatedAt, Date.now());
    collaborationTaskRecords.set(key, {
      threadId: input.threadId,
      sessionEpoch,
      parentTurnId: input.ledger.parentTurnId,
      workItem: entry.workItem,
      subagentId: entry.subagentId,
      runId: entry.runId,
      state: "closed",
      terminalState: restoredTerminalState,
      createdAt: entry.createdAt,
      updatedAt: restoredAt,
      closedAt: entry.closedAt || restoredAt,
      evidenceReceiptIds: [...entry.evidenceReceiptIds],
    });
    closedCoordinatedRunKeys.add(
      coordinationKey(
        input.threadId,
        sessionEpoch,
        input.ledger.parentTurnId,
        entry.subagentId,
      ),
    );
  }
}

export function normalizeSubagentSessionEpoch(value: unknown): string {
  return String(value || "").trim() || LEGACY_SUBAGENT_SESSION_EPOCH;
}

function normalizeSubagentGeneration(value: unknown): string {
  return String(value || "").trim() || `subagent-generation-${++coordinationGenerationSequence}`;
}

function coordinationKey(
  threadId: string,
  sessionEpoch: string | undefined,
  parentTurnId: string,
  subagentId: string,
): string {
  return `${threadId}::${normalizeSubagentSessionEpoch(sessionEpoch)}::${parentTurnId}::${subagentId}`;
}

function hasRuntimeOwnership(
  value: Pick<CoordinatedSubagentRun, "sessionEpoch" | "generation">,
  expected: SubagentRuntimeOwnership,
): boolean {
  return normalizeSubagentSessionEpoch(value.sessionEpoch) === expected.sessionEpoch &&
    String(value.generation || "").trim() === expected.generation;
}

function releaseCoordinatedRun(key: string, expected: SubagentRuntimeOwnership): boolean {
  const run = coordinatedRuns.get(key) || completedCoordinatedRuns.get(key);
  if (!run || !hasRuntimeOwnership(run, expected)) return false;
  if (run.cleanupTimer) clearTimeout(run.cleanupTimer);
  coordinatedRuns.delete(key);
  completedCoordinatedRuns.delete(key);
  closedCoordinatedRunKeys.add(key);
  // Coordination records can be released by join, TTL cleanup, or parent
  // finalization. All are terminal ownership boundaries for this parent turn,
  // so a stale scope lease must never survive the record that owned it.
  releaseSubagentScopeLease(run.subagentId, {
    threadId: run.threadId,
    sessionEpoch: expected.sessionEpoch,
    parentTurnId: run.parentTurnId,
    generation: expected.generation,
  });
  return true;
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

function normalizeCoordinatedSubagentResult(
  run: CoordinatedSubagentRun,
  value: unknown,
): SubagentResultEnvelope {
  const record = value && typeof value === "object" && !Array.isArray(value)
    ? value as Partial<SubagentResultEnvelope>
    : {};
  const expectedRunId = run.runId || `run-${run.subagentId}`;
  const expectedCollaborationTaskId =
    run.collaborationTaskId || `legacy-task-${run.subagentId}`;
  const expectedParentRunId = run.parentRunId ?? null;
  const authoritative =
    record.subagentId === run.subagentId &&
    (
      record.collaborationTaskId === expectedCollaborationTaskId ||
      (!record.collaborationTaskId && !run.collaborationTaskId)
    ) &&
    record.scopeKey === run.scopeKey &&
    isAuthoritativeSubagentClosure(record.closureAudit, {
      threadId: run.threadId,
      parentTurnId: run.parentTurnId,
      ...(run.collaborationTaskId
        ? { collaborationTaskId: expectedCollaborationTaskId }
        : {}),
      subagentId: run.subagentId,
      runId: expectedRunId,
      parentRunId: expectedParentRunId,
      scopeKey: run.scopeKey,
    }) &&
    record.status === record.closureAudit.status;
  if (authoritative) return record as SubagentResultEnvelope;

  const summary = typeof record.summary === "string" ? record.summary : "";
  const evidence = Array.isArray(record.evidence) ? record.evidence : [];
  const remainingWork = String(run.objective || run.scopeKey || "The assigned child scope remains unresolved.").trim();
  const reason = "SUBAGENT_CLOSURE_CONTRACT_INVALID: joined child result was missing a matching runtime-authored closure envelope.";
  const closureAudit: SubagentClosureEnvelope = {
    schemaVersion: SUBAGENT_CLOSURE_SCHEMA_VERSION,
    owner: {
      agentKind: "subagent",
      threadId: run.threadId,
      parentTurnId: run.parentTurnId,
      collaborationTaskId: expectedCollaborationTaskId,
      subagentId: run.subagentId,
      runId: expectedRunId,
      parentRunId: expectedParentRunId,
    },
    scopeKey: run.scopeKey,
    status: "blocked",
    state: "blocked",
    remainingWork,
    observationCount: evidence.length,
    substantiveEvidenceCount: 0,
    acceptedEvidenceToolCallIds: [],
    requiredPaths: [],
    coveredPaths: [],
    failedPaths: [],
    uncoveredPaths: [],
    reasonCode: "invalid_closure_envelope",
    reason,
  };
  return {
    subagentId: run.subagentId,
    collaborationTaskId: expectedCollaborationTaskId,
    name: run.name,
    scopeKey: run.scopeKey,
    status: "blocked",
    summary,
    summaryTrust: "unverified_hypothesis",
    evidence,
    closureAudit,
    blocker: reason,
    remainingWork,
    error: reason,
  };
}

export function registerCoordinatedSubagentRun(input: CoordinatedSubagentRun): void {
  const sessionEpoch = normalizeSubagentSessionEpoch(input.sessionEpoch);
  const explicitGeneration = String(input.generation || "").trim();
  const existingScopeGeneration = [...scopeReservations.values(), ...scopeLeases.values()]
    .find((lease) =>
      lease.threadId === input.threadId &&
      normalizeSubagentSessionEpoch(lease.sessionEpoch) === sessionEpoch &&
      lease.parentTurnId === input.parentTurnId &&
      lease.subagentId === input.subagentId
    )?.generation;
  const generation = normalizeSubagentGeneration(explicitGeneration || existingScopeGeneration);
  const ownership = { sessionEpoch, generation };
  const key = coordinationKey(input.threadId, sessionEpoch, input.parentTurnId, input.subagentId);
  if (
    coordinatedRuns.has(key) ||
    completedCoordinatedRuns.has(key) ||
    closedCoordinatedRunKeys.has(key)
  ) {
    throw new Error("SUBAGENT_ID_ALREADY_REGISTERED");
  }
  const run: CoordinatedSubagentRun = {
    ...input,
    ...ownership,
    createdAt: input.createdAt || Date.now(),
  };
  run.completion = input.completion.then((result) => normalizeCoordinatedSubagentResult(run, result));
  coordinatedRuns.set(key, run);
  void run.completion.then((result) => {
    const current = coordinatedRuns.get(key);
    // A completion callback belongs to the exact registration instance that
    // installed it. A same-key replacement must remain untouched when an old
    // promise settles later.
    if (current !== run || !hasRuntimeOwnership(current, ownership)) return;
    run.result = result;
    run.completedAt = Date.now();
    coordinatedRuns.delete(key);
    completedCoordinatedRuns.set(key, run);
    closedCoordinatedRunKeys.add(key);
    releaseSubagentScopeLease(run.subagentId, {
      threadId: run.threadId,
      sessionEpoch: ownership.sessionEpoch,
      parentTurnId: run.parentTurnId,
      generation: ownership.generation,
    });
    run.cleanupTimer = setTimeout(() => {
      releaseCoordinatedRun(key, ownership);
    }, COORDINATED_RESULT_TTL_MS);
  });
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

export function resetSubagentRuntimeForTests(): void {
  for (const lane of capacityLanes.values()) {
    if (lane.reevaluationTimer) clearTimeout(lane.reevaluationTimer);
  }
  capacityLanes.clear();
  degradedUntilByLane.clear();
  childAbortControllers.clear();
  runtimeSamplesByLane.clear();
  coordinatedRuns.clear();
  completedCoordinatedRuns.clear();
  closedCoordinatedRunKeys.clear();
  collaborationTaskRecords.clear();
  scopeLeases.clear();
  scopeReservations.clear();
  coordinationGenerationSequence = 0;
}
