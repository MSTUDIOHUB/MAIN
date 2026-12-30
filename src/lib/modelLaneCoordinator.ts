import type { AppConfig } from "./appTypes";
import { resolveRuntimeLaneKey } from "./appConfig";
import { getSystemMemory, type SystemMemoryInfo } from "./ipc";
import {
  estimateLocalConcurrencyFromMemory,
  LOCAL_CONCURRENCY_HARD_CEILING,
} from "./localConcurrencyEstimate";

const GIB = 1024 ** 3;
const PRESSURE_SAMPLE_MS = 2_000;
const MEMORY_SNAPSHOT_TTL_MS = 15_000;
const DEGRADE_DURATION_MS = 16_000;
const RECOVERY_HOLD_MS = 16_000;
const RECOVERY_HEALTHY_SAMPLES = 8;
const STAGGER_ADMISSION_MS = 200;
const BURST_HEALTH_TTL_MS = 30_000;
const HEALTHY_MEMORY_SAMPLE_SUMMARY_INTERVAL_MS = 120_000;
const HEALTHY_MEMORY_SAMPLE_SUMMARY_EVERY = 60;
// Capability discovery is deliberately provider-neutral. Unknown lanes begin
// with one established request plus one empirical overlap probe, then expand to
// memory-estimated concurrency once real first chunks overlap. Local lanes
// additionally sample a live memory-reserve threshold before overlap admission.
const MODEL_LANE_AUTODISCOVERY_CEILING = LOCAL_CONCURRENCY_HARD_CEILING;

export type ModelLaneAgentKind = "parent" | "subagent";
type MemoryHoldReason = "memory_reserve" | "memory_probe_unavailable" | "memory_pressure_warning" | "memory_pressure_critical";

interface LaneEntry {
  id: string;
  agentKind: ModelLaneAgentKind;
  subagentId?: string;
  parentRunId?: string;
  optionalOverlap?: true | "reserved";
  admittedAt: number;
  firstTokenSeen: boolean;
  pressureHandler?: (error: Error) => void;
  onDebugEvent?: (event: string, data: Record<string, unknown>) => void;
}

interface LaneWaiter {
  entry: LaneEntry;
  requestTokenBudget: number;
  queuedAt: number;
  queueLogged: boolean;
  queueReason?: ModelLaneState["lastQueueReason"];
  signal?: AbortSignal;
  resolve: () => void;
  reject: (error: Error) => void;
  onAbort?: () => void;
}

interface ModelLaneState {
  laneKey: string;
  local: boolean;
  contextLimit: number | null;
  requestLimitCeiling: number;
  requestLimitConfigured: boolean;
  maxConfirmedActiveRequests: number;
  maxConfirmedOverlappingChildren: number;
  concurrencyConfirmed: boolean;
  laneWarm: boolean;
  lastAdmittedAt: number;
  pressureReducedLimit: number | null;
  lastPressureEventAt: number;
  healthySamplesSinceReduce: number;
  active: LaneEntry[];
  queue: LaneWaiter[];
  degradedUntil: number;
  memoryHold: MemoryHoldReason | null;
  lowMemorySamples: number;
  monitor: ReturnType<typeof setInterval> | null;
  admissionTimer: ReturnType<typeof setTimeout> | null;
  admissionTimerDueAt: number | null;
  overlapBaselineAvailableBytes: number | null;
  overlapStartedAt: number | null;
  overlapSampleCount: number;
  maxObservedOverlapDropBytes: number;
  peakDropPerStreamBytes: number;
  streamMeasurement?: { bytes: number; at: number };
  draining: boolean;
  drainRequested: boolean;
  safeSubagentOverlapSamples: number;
  lastSafeSubagentOverlapAt: number;
  lastLoggedMemorySample: {
    phase: "admission" | "overlap";
    action: "sample" | "hold" | "step_down" | "degrade";
    pressureLevel: string;
    pressureReducedLimit: number | null;
    at: number;
  } | null;
  suppressedHealthyMemorySamples: number;
  suppressedHealthyMinAvailableBytes: number | null;
  lastQueueReason:
    | "lane_full"
    | "waiting_for_parent"
    | "cold_start_first_token"
    | "stagger_launch"
    | MemoryHoldReason
    | null;
}

export interface ModelLaneBurstAdmission {
  allowed: boolean;
  reason: "ready" | "no_lane_activity" | "not_local" | "degraded" | "memory_probe_unavailable" | "insufficient_safe_overlap" | "safe_overlap_stale";
  safeOverlapSamples: number;
  lastSafeOverlapAt: number | null;
  activeRequests: number;
}

export interface ModelLaneLease {
  laneKey: string;
  markFirstToken: () => void;
  setPressureHandler: (handler?: (error: Error) => void) => void;
  reportFailure: (error: unknown) => boolean;
  release: () => void;
}

export interface ModelLaneCapacityObservation {
  readonly subagentCapacityReason?: MemoryHoldReason;
  readonly laneKey: string;
  readonly configured: boolean;
  readonly requestLimitCeiling: number;
  readonly maxConfirmedActiveRequests: number;
  readonly maxConfirmedOverlappingChildren: number;
  /** Current provider-request admission limit, including the parent. */
  readonly maxActiveRequests: number;
  /** Whether provider calls can overlap or must take turns on this lane. */
  readonly requestMode: "parallel" | "serialized";
  /** Current child-request capacity after reserving one parent request. */
  readonly maxActiveSubagents: number;
  /** Jobs may queue behind the probe. This never admits a provider request. */
  readonly maxScheduledSubagents: number;
}

const lanes = new Map<string, ModelLaneState>();
let sequence = 0;
let memoryReader: () => Promise<SystemMemoryInfo> = getSystemMemory;
let nowReader: () => number = Date.now;
let lastMemorySnapshot: SystemMemoryInfo | null = null;
let lastMemorySnapshotAt = 0;
let pendingMemoryRead: Promise<SystemMemoryInfo> | null = null;
let staggerAdmissionMs = STAGGER_ADMISSION_MS;

function isValidMemorySnapshot(memory: unknown): memory is SystemMemoryInfo {
  if (!memory || typeof memory !== "object") return false;
  const candidate = memory as Partial<SystemMemoryInfo>;
  return (
    typeof candidate.total_bytes === "number" &&
    Number.isFinite(candidate.total_bytes) &&
    candidate.total_bytes > 0 &&
    typeof candidate.available_bytes === "number" &&
    Number.isFinite(candidate.available_bytes) &&
    candidate.available_bytes >= 0
  );
}

/**
 * Prime the shared system-memory snapshot used by local concurrency estimation
 * and UI capacity observation.
 */
export function primeModelLaneMemorySnapshot(
  memory: SystemMemoryInfo | null | undefined,
): void {
  if (memory === null) {
    lastMemorySnapshot = null;
    return;
  }
  if (isValidMemorySnapshot(memory)) {
    lastMemorySnapshot = { ...memory };
    lastMemorySnapshotAt = nowReader();
  }
}

function freshMemorySnapshot(): SystemMemoryInfo | null {
  const age = nowReader() - lastMemorySnapshotAt;
  return age >= 0 && age < MEMORY_SNAPSHOT_TTL_MS ? lastMemorySnapshot : null;
}

/** Ensure local lanes have a fresh memory snapshot before capacity observation. */
export async function ensureFreshModelLaneMemorySnapshot(
  config: AppConfig | null | undefined,
): Promise<void> {
  if (!config || config.activeProfile === "cloud") return;
  if (freshMemorySnapshot()) return;
  await refreshModelLaneMemorySnapshot().catch(() => {});
}

/** Return the active memory headroom constraint for a local lane, if any.
 * Used by the subagent scheduler to skip optional child spawns before dispatch. */
export function getModelLaneMemoryHeadroomHold(
  config: AppConfig | null | undefined,
): MemoryHoldReason | null {
  if (!config || config.activeProfile === "cloud") return null;
  const state = lanes.get(resolveRuntimeLaneKey(config));
  if (state?.memoryHold) return state.memoryHold;
  const memory = freshMemorySnapshot();
  if (!memory) return null;
  if (memory.pressure_level === "critical") return "memory_pressure_critical";
  if (memory.pressure_level === "warning") return "memory_pressure_warning";
  const contextLimit = state?.contextLimit ??
    (typeof config.local?.contextLimit === "number" &&
      Number.isFinite(config.local.contextLimit) &&
      config.local.contextLimit > 0
      ? config.local.contextLimit
      : null);
  const estimate = estimateLocalConcurrencyFromMemory({
    totalBytes: memory.total_bytes,
    availableBytes: memory.available_bytes,
    contextLimit,
  });
  return memory.available_bytes < estimate.memoryReserveBytes ? "memory_reserve" : null;
}

/** Return the current number of active in-flight requests on the resolved lane. */
export function getModelLaneActiveRequestCount(
  config: AppConfig | null | undefined,
): number {
  if (!config) return 0;
  return lanes.get(resolveRuntimeLaneKey(config))?.active.length ?? 0;
}

/** Shared by the Run budget and lane admission. Never use a cached value as a
 * successful probe. Concurrent readers share the in-flight native call only. */
export function refreshModelLaneMemorySnapshot(): Promise<SystemMemoryInfo> {
  if (pendingMemoryRead) return pendingMemoryRead;
  const read = Promise.resolve().then(memoryReader).then(memory => {
    if (!isValidMemorySnapshot(memory)) throw new Error("Invalid system memory sample");
    if (pendingMemoryRead === read) primeModelLaneMemorySnapshot(memory);
    return memory;
  }).finally(() => {
    if (pendingMemoryRead === read) pendingMemoryRead = null;
  });
  pendingMemoryRead = read;
  return read;
}

function abortError(): Error {
  const error = new Error("Model lane admission was canceled.");
  error.name = "AbortError";
  return error;
}

export class ModelLaneResourceInterruption extends Error {
  constructor(readonly causeKind: "memory" | "provider_capacity", readonly reason: string) {
    super(`SUBAGENT_MEMORY_PRESSURE_DEGRADED: ${reason}`);
  }
}

function isCapacityFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error || "");
  return /\b(?:oom|out of memory|memory allocation|429)\b|too many requests|rate limit|concurren(?:cy|t)|max(?:imum)? active requests|server busy/i.test(message);
}

function estimateIncomingKvBytes(requestTokenBudget: number): number {
  const normalizedBudget = Math.max(2_048, Number(requestTokenBudget) || 8_192);
  // OMLX shares model weights across requests and grows KV with actual usage.
  // Reserve a bounded request delta instead of pricing the full configured
  // context window as if it were allocated at admission time.
  return Math.min(4 * GIB, Math.max(1 * GIB, normalizedBudget * 16 * 1024));
}

function resolveMemoryPressureThresholds(
  memory: SystemMemoryInfo,
  requestTokenBudget: number,
  contextLimit?: number | null,
): { reserve: number; critical: number } {
  const estimate = estimateLocalConcurrencyFromMemory({
    totalBytes: memory.total_bytes,
    availableBytes: memory.available_bytes,
    contextLimit,
  });
  return {
    reserve: estimate.memoryReserveBytes + estimateIncomingKvBytes(requestTokenBudget),
    critical: estimate.criticalMemoryBytes,
  };
}

function configuredRequestLimit(config: AppConfig): number | null {
  const active = config.activeProfile === "cloud"
    ? (
        config.cloudServers.find(
          (server) => server.id === config.activeCloudServerId,
        ) || config.cloud
      )
    : config.local;
  const value = Number(active?.maxActiveRequests);
  return Number.isSafeInteger(value) && value > 0
    ? Math.min(value, MODEL_LANE_AUTODISCOVERY_CEILING)
    : null;
}

function computeLaneBaseLimit(input: {
  readonly local: boolean;
  readonly requestLimitConfigured: boolean;
  readonly requestLimitCeiling: number;
  readonly maxConfirmedActiveRequests: number;
  readonly contextLimit: number | null;
  readonly streamMeasurement?: ModelLaneState["streamMeasurement"];
  readonly scheduling?: boolean;
}): number {
  const memory = input.local ? freshMemorySnapshot() : null;
  if (memory?.pressure_level === "warning" || memory?.pressure_level === "critical") return 1;
  if (input.requestLimitConfigured) {
    // Manual limits still respect a measured shortage. Soft byte-only
    // pressure steps down gradually via the overlap monitor.
    if (memory) {
      const { reserve, critical } = resolveMemoryPressureThresholds(memory, 8_192);
      if (memory.pressure_level === "normal" && memory.available_bytes < reserve) return Math.min(2, input.requestLimitCeiling);
      if (!memory.pressure_level && memory.available_bytes <= critical + GIB) return 1;
    }
    return input.requestLimitCeiling;
  }
  if (!input.local) {
    return !input.scheduling && input.maxConfirmedActiveRequests < 2
      ? Math.min(input.requestLimitCeiling, 2)
      : input.requestLimitCeiling;
  }
  const dynamicLimit = estimateLocalConcurrencyFromMemory({
    totalBytes: memory?.total_bytes,
    availableBytes: memory?.available_bytes,
    pressureLevel: memory?.pressure_level,
    contextLimit: input.contextLimit,
    measuredStreamBytes: input.streamMeasurement && nowReader() - input.streamMeasurement.at < BURST_HEALTH_TTL_MS
      ? input.streamMeasurement.bytes : undefined,
  }).totalRequestsLimit;
  if (!input.scheduling && input.maxConfirmedActiveRequests < 2) {
    return Math.min(input.requestLimitCeiling, Math.min(dynamicLimit, 2));
  }
  return Math.min(input.requestLimitCeiling, dynamicLimit);
}

function computeEffectiveLaneLimit(input: Parameters<typeof computeLaneBaseLimit>[0] & {
  readonly degradedUntil: number;
  readonly pressureReducedLimit: number | null;
  readonly lastPressureEventAt: number;
}): number {
  if (input.degradedUntil > nowReader()) return 1;
  const baseLimit = computeLaneBaseLimit(input);
  if (input.pressureReducedLimit !== null) {
    // When only the parent can run, there is no overlapping stream left to
    // produce healthy samples. Offer a single retry after the hold. Admission
    // still checks live memory and only then raises the actual reduced limit.
    if (input.pressureReducedLimit === 1 && nowReader() - input.lastPressureEventAt >= RECOVERY_HOLD_MS) {
      return Math.min(baseLimit, 2);
    }
    return Math.max(1, Math.min(baseLimit, input.pressureReducedLimit));
  }
  return baseLimit;
}

function laneBaseLimit(state: ModelLaneState): number {
  return computeLaneBaseLimit(state);
}

function laneLimit(state: ModelLaneState): number {
  return computeEffectiveLaneLimit(state);
}

function recordConfirmedOverlap(state: ModelLaneState): void {
  const confirmed = state.active.filter((entry) => entry.firstTokenSeen);
  state.maxConfirmedActiveRequests = Math.max(
    state.maxConfirmedActiveRequests,
    confirmed.length,
  );
  if (state.maxConfirmedActiveRequests >= 2) {
    state.concurrencyConfirmed = true;
  }
  for (const parent of confirmed.filter((entry) => entry.agentKind === "parent")) {
    state.maxConfirmedOverlappingChildren = Math.max(
      state.maxConfirmedOverlappingChildren,
      confirmed.filter(
        (entry) =>
          entry.agentKind === "subagent" &&
          entry.parentRunId === parent.parentRunId,
      ).length,
    );
  }
}

function newestSubagent(state: ModelLaneState): LaneEntry | null {
  return [...state.active]
    .filter((entry) => entry.agentKind === "subagent")
    .sort((a, b) => b.admittedAt - a.admittedAt)[0] || null;
}

function stepDownPressureLimit(state: ModelLaneState): number {
  const base = laneBaseLimit(state);
  const current = state.pressureReducedLimit !== null
    ? Math.min(base, state.pressureReducedLimit)
    : laneLimit(state);
  const minLimit = Math.max(1, state.active.length - 1);
  const next = Math.min(current, Math.max(minLimit, current - 1));
  state.pressureReducedLimit = next;
  state.lastPressureEventAt = nowReader();
  state.healthySamplesSinceReduce = 0;
  return next;
}

function stepUpPressureLimitIfReady(
  state: ModelLaneState,
  phase: "admission" | "overlap",
  now: number,
): void {
  if (state.pressureReducedLimit === null) return;
  if (state.degradedUntil > now) return;
  const elapsed = state.lastPressureEventAt > 0
    ? now - state.lastPressureEventAt
    : RECOVERY_HOLD_MS;
  const overlapSamplesReady =
    phase === "overlap" && state.healthySamplesSinceReduce >= RECOVERY_HEALTHY_SAMPLES;
  const elapsedWindowReady = elapsed >= RECOVERY_HOLD_MS;
  if (!overlapSamplesReady && !elapsedWindowReady) return;
  const baseLimit = laneBaseLimit(state);
  const next = state.pressureReducedLimit + 1;
  state.pressureReducedLimit = next >= baseLimit ? null : next;
  state.healthySamplesSinceReduce = 0;
  state.lastPressureEventAt = state.pressureReducedLimit === null ? 0 : now;
}

function degradeLane(
  state: ModelLaneState,
  reason: string,
  causeKind: "memory" | "provider_capacity" = "memory",
  options?: { readonly lockToOne?: boolean },
): boolean {
  const now = nowReader();
  const nextReducedLimit = Math.max(1, state.active.length - 1);
  state.pressureReducedLimit = state.pressureReducedLimit !== null
    ? Math.min(state.pressureReducedLimit, nextReducedLimit)
    : nextReducedLimit;
  state.lastPressureEventAt = now;
  state.healthySamplesSinceReduce = 0;
  if (options?.lockToOne) {
    state.degradedUntil = now + DEGRADE_DURATION_MS;
  }
  state.safeSubagentOverlapSamples = 0;
  state.lastSafeSubagentOverlapAt = 0;
  const child = newestSubagent(state);
  child?.onDebugEvent?.("model_lane_admission", {
    laneKey: state.laneKey,
    decision: "degraded",
    reason,
    causeKind,
    pressureReducedLimit: state.pressureReducedLimit,
    subagentId: child.subagentId || null,
    agentKind: child.agentKind,
  });
  child?.pressureHandler?.(new ModelLaneResourceInterruption(causeKind, reason));
  return !!child;
}

async function sampleLaneMemory(
  state: ModelLaneState,
  requestTokenBudget: number,
  phase: "admission" | "overlap",
  candidate?: LaneEntry,
): Promise<boolean> {
  const overlap = state.overlapStartedAt;
  try {
    const memory = await refreshModelLaneMemorySnapshot();
    if (phase === "overlap" && state.overlapStartedAt !== overlap) return false;
    const now = nowReader();
    const { reserve, critical } = resolveMemoryPressureThresholds(
      memory,
      requestTokenBudget,
      state.contextLimit,
    );
    if (phase === "admission" && state.active.length === 1) {
      state.overlapBaselineAvailableBytes = memory.available_bytes;
    }
    if (phase === "overlap") state.overlapSampleCount += 1;
    const observedOverlapDropBytes = state.overlapBaselineAvailableBytes == null
      ? 0
      : Math.max(0, state.overlapBaselineAvailableBytes - memory.available_bytes);
    state.maxObservedOverlapDropBytes = Math.max(
      state.maxObservedOverlapDropBytes,
      observedOverlapDropBytes,
    );
    // Keep the denominator from the same observation. A new stream joining
    // later cannot retroactively share an earlier request's memory cost.
    if (state.active.length > 1) {
      state.peakDropPerStreamBytes = Math.max(
        state.peakDropPerStreamBytes, observedOverlapDropBytes / (state.active.length - 1),
      );
    }
    const level = memory.pressure_level;
    const criticalPressure = level === "critical" || (!level && memory.available_bytes < critical);
    const firstOverlap = state.active.length <= (phase === "admission" ? 1 : 2);
    // A normal kernel pressure level is stronger evidence than a byte estimate
    // affected by compressed/reclaimable pages. Only relax the first overlap.
    const probeFits = firstOverlap && (level === "normal" ||
      memory.available_bytes > critical + estimateIncomingKvBytes(requestTokenBudget));
    const belowReserve = criticalPressure || level === "warning" ||
      (!probeFits && memory.available_bytes < reserve);
    state.memoryHold = level === "critical" ? "memory_pressure_critical"
      : level === "warning" ? "memory_pressure_warning"
      : belowReserve ? "memory_reserve" : null;
    if (phase === "overlap") {
      state.lowMemorySamples = belowReserve && state.active.length > 1
        ? state.lowMemorySamples + 1
        : 0;
    }

    let action: "sample" | "hold" | "step_down" | "degrade" = "sample";
    if (criticalPressure && state.active.length > 1) {
      action = "degrade";
      state.healthySamplesSinceReduce = 0;
    } else if (belowReserve) {
      state.healthySamplesSinceReduce = 0;
      if (phase === "overlap" && state.lowMemorySamples >= 2 && level !== "warning") {
        action = "step_down";
        stepDownPressureLimit(state);
      } else {
        action = "hold";
      }
    } else if (state.pressureReducedLimit !== null && state.degradedUntil <= now) {
      if (phase === "overlap") {
        state.healthySamplesSinceReduce += 1;
      }
      stepUpPressureLimitIfReady(state, phase, now);
    }

    recordConfirmedOverlap(state);
    const stableSubagentOverlap = state.active.filter(
      (entry) => entry.firstTokenSeen,
    ).length >= 2;
    if (phase === "overlap" && action === "sample" && stableSubagentOverlap) {
      state.safeSubagentOverlapSamples += 1;
      state.lastSafeSubagentOverlapAt = now;
      if (state.overlapSampleCount >= 2 && state.safeSubagentOverlapSamples >= 2 &&
        state.overlapBaselineAvailableBytes !== null) {
        // Retain the peak across the parent's next decision, which usually
        // happens after the provider has released the overlapping request.
        state.streamMeasurement = { bytes: state.peakDropPerStreamBytes, at: now };
      }
    } else if (action !== "sample") {
      state.safeSubagentOverlapSamples = 0;
      state.lastSafeSubagentOverlapAt = 0;
    }
    const pressureLevel = level ?? "unknown";
    const prev = state.lastLoggedMemorySample;
    const abnormal = action !== "sample" || pressureLevel === "warning" || pressureLevel === "critical";
    const transitioned = !prev ||
      prev.action !== action ||
      prev.pressureLevel !== pressureLevel ||
      prev.pressureReducedLimit !== state.pressureReducedLimit;
    const periodicSummary = !abnormal && !transitioned && prev !== null && (
      (now - prev.at >= HEALTHY_MEMORY_SAMPLE_SUMMARY_INTERVAL_MS && state.suppressedHealthyMemorySamples > 0) ||
      state.suppressedHealthyMemorySamples >= HEALTHY_MEMORY_SAMPLE_SUMMARY_EVERY
    );
    const shouldLog = abnormal || transitioned || periodicSummary;
    if (!shouldLog) {
      state.suppressedHealthyMemorySamples += 1;
      state.suppressedHealthyMinAvailableBytes = state.suppressedHealthyMinAvailableBytes === null
        ? memory.available_bytes
        : Math.min(state.suppressedHealthyMinAvailableBytes, memory.available_bytes);
    } else {
      const owner = candidate || state.active[0];
      owner?.onDebugEvent?.("memory_pressure_sample", {
        laneKey: state.laneKey,
        phase,
        pressureLevel,
        measuredStreamBytes: state.streamMeasurement?.bytes ?? null,
        availableBytes: memory.available_bytes,
        totalBytes: memory.total_bytes,
        reserveBytes: reserve,
        criticalBytes: critical,
        requestTokenBudget,
        estimatedRequestBytes: estimateIncomingKvBytes(requestTokenBudget),
        overlapBaselineAvailableBytes: state.overlapBaselineAvailableBytes,
        observedOverlapDropBytes,
        maxObservedOverlapDropBytes: state.maxObservedOverlapDropBytes,
        overlapSampleCount: state.overlapSampleCount,
        lowMemorySamples: state.lowMemorySamples,
        healthySamplesSinceReduce: state.healthySamplesSinceReduce,
        pressureReducedLimit: state.pressureReducedLimit,
        safeSubagentOverlapSamples: state.safeSubagentOverlapSamples,
        stableSubagentOverlap,
        action,
        ...(state.suppressedHealthyMemorySamples > 0
          ? {
              suppressedHealthySamples: state.suppressedHealthyMemorySamples,
              suppressedMinAvailableBytes: state.suppressedHealthyMinAvailableBytes,
            }
          : {}),
        activeRequests: state.active.map((entry) => ({
          requestId: entry.id,
          agentKind: entry.agentKind,
          subagentId: entry.subagentId || null,
          firstTokenSeen: entry.firstTokenSeen,
        })),
      });
      state.suppressedHealthyMemorySamples = 0;
      state.suppressedHealthyMinAvailableBytes = null;
      state.lastLoggedMemorySample = {
        phase,
        action,
        pressureLevel,
        pressureReducedLimit: state.pressureReducedLimit,
        at: now,
      };
    }
    if (action === "degrade") {
      degradeLane(state, "critical memory threshold", "memory", { lockToOne: false });
      return false;
    }
    return !belowReserve;
  } catch (error) {
    state.memoryHold = "memory_probe_unavailable";
    state.safeSubagentOverlapSamples = 0;
    state.lastSafeSubagentOverlapAt = 0;
    for (const entry of candidate ? [candidate] : state.active) {
      entry.onDebugEvent?.("memory_pressure_sample", {
        laneKey: state.laneKey,
        action: "hold",
        error: error instanceof Error ? error.message : String(error || "memory probe unavailable"),
      });
    }
    return false;
  }
}

function stopMonitorIfIdle(state: ModelLaneState): void {
  if (state.active.length > 1 || !state.monitor) return;
  clearInterval(state.monitor);
  state.monitor = null;
  const durationMs = state.overlapStartedAt == null ? 0 : nowReader() - state.overlapStartedAt;
  state.active[0]?.onDebugEvent?.("model_lane_overlap_summary", {
    laneKey: state.laneKey,
    durationMs,
    samples: state.overlapSampleCount,
    baselineAvailableBytes: state.overlapBaselineAvailableBytes,
    maxObservedDropBytes: state.maxObservedOverlapDropBytes,
    remainingActiveRequests: state.active.length,
    ...(state.suppressedHealthyMemorySamples > 0
      ? {
          suppressedHealthySamples: state.suppressedHealthyMemorySamples,
          suppressedMinAvailableBytes: state.suppressedHealthyMinAvailableBytes,
        }
      : {}),
  });
  state.suppressedHealthyMemorySamples = 0;
  state.suppressedHealthyMinAvailableBytes = null;
  state.lowMemorySamples = 0;
  state.overlapBaselineAvailableBytes = null;
  state.overlapStartedAt = null;
  state.overlapSampleCount = 0;
  state.maxObservedOverlapDropBytes = 0;
  state.peakDropPerStreamBytes = 0;
}

function startMonitor(state: ModelLaneState, requestTokenBudget: number): void {
  if (!state.local || state.monitor || state.active.length < 2) return;
  state.overlapStartedAt = nowReader();
  state.monitor = setInterval(() => {
    void sampleLaneMemory(state, requestTokenBudget, "overlap");
  }, PRESSURE_SAMPLE_MS);
}

async function canAdmit(state: ModelLaneState, waiter: LaneWaiter): Promise<boolean> {
  const activeParent = () => state.active.some(
    (entry) =>
      entry.agentKind === "parent" &&
      (!waiter.entry.parentRunId || entry.parentRunId === waiter.entry.parentRunId),
  );
  // A reserved task can start or finish between short parent requests.
  // An overlap-only probe must wait for a live matching parent.
  const needsParentSlot = () => waiter.entry.optionalOverlap && !activeParent() &&
    (waiter.entry.optionalOverlap !== "reserved" || state.active.length + 1 >= laneLimit(state));
  const now = nowReader();
  const maxConfirmableLimit = state.requestLimitConfigured
    ? state.requestLimitCeiling
    : state.maxConfirmedActiveRequests < 2
      ? Math.min(state.requestLimitCeiling, 2)
      : state.requestLimitCeiling;
  const maxUncappedByStaleMemory = state.pressureReducedLimit !== null
    ? Math.min(maxConfirmableLimit, state.pressureReducedLimit)
    : maxConfirmableLimit;
  const canProbeRecoveryAtLimit =
    state.pressureReducedLimit !== null &&
    state.pressureReducedLimit < maxConfirmableLimit &&
    state.degradedUntil <= now &&
    state.lastPressureEventAt > 0 &&
    now - state.lastPressureEventAt >= RECOVERY_HOLD_MS;
  const canProbeStaleMemoryAtLimit =
    state.local &&
    state.degradedUntil <= now &&
    state.active.length < maxUncappedByStaleMemory;

  if (
    state.active.length >= laneLimit(state) &&
    !canProbeRecoveryAtLimit &&
    !canProbeStaleMemoryAtLimit
  ) {
    state.lastQueueReason = "lane_full";
    return false;
  }
  if (needsParentSlot() && !(state.local && canProbeStaleMemoryAtLimit &&
      waiter.entry.optionalOverlap === "reserved" && state.active.length === 0)) {
    state.lastQueueReason = waiter.entry.optionalOverlap === "reserved" ? "lane_full" : "waiting_for_parent";
    return false;
  }
  if (!state.local) {
    if (canProbeRecoveryAtLimit) {
      stepUpPressureLimitIfReady(state, "admission", now);
    }
    if (state.active.length >= laneLimit(state)) {
      state.lastQueueReason = "lane_full";
      return false;
    }
    state.lastQueueReason = null;
    return true;
  }
  if (state.active.length === 0 && !waiter.entry.optionalOverlap) {
    // Serial parent traffic must also refresh capacity. A slow or unavailable
    // probe must never hold the sole parent request hostage.
    if (waiter.entry.agentKind === "parent" && !freshMemorySnapshot()) {
      void refreshModelLaneMemorySnapshot().catch(() => {});
    }
    state.lastQueueReason = null;
    return true;
  }
  const usingParentReserve =
    waiter.entry.agentKind === "parent" &&
    state.active.every((entry) => entry.optionalOverlap);
  if (!usingParentReserve && state.active.length) {
    if (!state.concurrencyConfirmed && !state.laneWarm) {
      if (!state.active.every((entry) => entry.firstTokenSeen)) {
        state.lastQueueReason = "cold_start_first_token";
        return false;
      }
    } else if (
      staggerAdmissionMs > 0 &&
      state.lastAdmittedAt > 0 &&
      (state.concurrencyConfirmed || !state.active.every((entry) => entry.firstTokenSeen))
    ) {
      const elapsedMs = nowReader() - state.lastAdmittedAt;
      if (elapsedMs < staggerAdmissionMs) {
        state.lastQueueReason = "stagger_launch";
        return false;
      }
    }
  }
  const memoryAvailable = await sampleLaneMemory(
    state,
    waiter.requestTokenBudget,
    "admission",
    waiter.entry,
  );
  if (needsParentSlot()) {
    state.lastQueueReason = waiter.entry.optionalOverlap === "reserved"
      ? !memoryAvailable && state.memoryHold || "lane_full" : "waiting_for_parent";
    return false;
  }
  if (state.active.length === 0 && !waiter.entry.optionalOverlap) {
    state.lastQueueReason = null;
    return true;
  }
  state.lastQueueReason = memoryAvailable ? null : state.memoryHold;
  if (state.active.length >= laneLimit(state)) {
    state.lastQueueReason ??= "lane_full";
    return false;
  }
  return (
    memoryAvailable ||
    (usingParentReserve &&
      state.degradedUntil <= nowReader() &&
      state.memoryHold === "memory_reserve")
  );
}

function scheduleAdmissionRetry(
  state: ModelLaneState,
  delayMs = PRESSURE_SAMPLE_MS,
): void {
  if (state.queue.length === 0) return;
  const normalizedDelay = Math.max(1, Math.floor(delayMs));
  const targetDueAt = Date.now() + normalizedDelay;
  if (state.admissionTimer) {
    if (
      state.admissionTimerDueAt !== null &&
      state.admissionTimerDueAt <= targetDueAt + 5
    ) {
      return;
    }
    clearTimeout(state.admissionTimer);
    state.admissionTimer = null;
    state.admissionTimerDueAt = null;
  }
  state.admissionTimerDueAt = targetDueAt;
  state.admissionTimer = setTimeout(() => {
    state.admissionTimer = null;
    state.admissionTimerDueAt = null;
    void drainLane(state);
  }, normalizedDelay);
}

async function drainLane(state: ModelLaneState): Promise<void> {
  if (state.draining) {
    state.drainRequested = true;
    return;
  }
  state.draining = true;
  try {
    do {
      state.drainRequested = false;
      while (state.queue.length > 0) {
        // Optional exploration must never be ahead of work that owns the
        // parent's request slot. A blocked child keeps its place among peers.
        const waiter = state.queue.find((item) => !item.entry.optionalOverlap) ||
          state.queue.find(item => item.entry.optionalOverlap === "reserved") || state.queue[0]!;
        let allowed = false;
        try {
          allowed = await canAdmit(state, waiter);
        } catch (error) {
          const index = state.queue.indexOf(waiter);
          if (index < 0) continue;
          state.queue.splice(index, 1);
          if (waiter.signal && waiter.onAbort) {
            waiter.signal.removeEventListener("abort", waiter.onAbort);
          }
          waiter.reject(error instanceof Error ? error : new Error(String(error || "Model lane admission failed")));
          continue;
        }
        const index = state.queue.indexOf(waiter);
        if (index < 0) continue;
        if (waiter.entry.optionalOverlap && state.queue.some((item) => !item.entry.optionalOverlap)) continue;
        if (!allowed) {
          const reason = state.lastQueueReason;
          // Ordinary contention leaves the child queued behind parent requests.
          const coolingDown = reason === "lane_full" && state.degradedUntil > nowReader();
          if (waiter.entry.optionalOverlap && reason && (reason === state.memoryHold || coolingDown)) {
            state.queue.splice(index, 1);
            if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
            waiter.entry.onDebugEvent?.("model_lane_admission", {
              laneKey: state.laneKey, decision: "skipped", queueReason: reason,
              waitMs: nowReader() - waiter.queuedAt, activeRequests: state.active.length,
              limit: laneLimit(state), agentKind: waiter.entry.agentKind, subagentId: waiter.entry.subagentId || null,
              parentRunId: waiter.entry.parentRunId || null,
            });
            waiter.reject(new ModelLaneResourceInterruption(reason === "lane_full" ? "provider_capacity" : "memory", reason));
            continue;
          }
          if (!waiter.queueLogged || waiter.queueReason !== state.lastQueueReason) {
            waiter.queueLogged = true;
            waiter.queueReason = state.lastQueueReason;
            waiter.entry.onDebugEvent?.("model_lane_admission", {
              laneKey: state.laneKey,
              decision: "queued",
              queueReason: state.lastQueueReason || "admission_pending",
              activeRequests: state.active.length,
              limit: laneLimit(state),
              requestTokenBudget: waiter.requestTokenBudget,
              agentKind: waiter.entry.agentKind,
              subagentId: waiter.entry.subagentId || null,
              liveRequests: state.active.map((entry) => ({
                requestId: entry.id,
                agentKind: entry.agentKind,
                subagentId: entry.subagentId || null,
                firstTokenSeen: entry.firstTokenSeen,
              })),
            });
          }
          if (state.lastQueueReason === "stagger_launch") {
            const remainingMs = Math.max(
              1,
              staggerAdmissionMs - Math.max(0, nowReader() - state.lastAdmittedAt),
            );
            scheduleAdmissionRetry(state, remainingMs);
          } else if (
            state.active[0]?.firstTokenSeen ||
            (state.memoryHold && state.lastQueueReason === state.memoryHold) ||
            (state.lastQueueReason === "lane_full" &&
              (state.pressureReducedLimit !== null || (state.local && !state.requestLimitConfigured)))
          ) {
            scheduleAdmissionRetry(state, PRESSURE_SAMPLE_MS);
          }
          break;
        }
        state.queue.splice(index, 1);
        if (waiter.signal && waiter.onAbort) {
          waiter.signal.removeEventListener("abort", waiter.onAbort);
        }
        const admittedNow = nowReader();
        waiter.entry.admittedAt = Math.max(
          admittedNow,
          ...state.active.map((entry) => entry.admittedAt + 1),
        );
        state.active.push(waiter.entry);
        state.lastAdmittedAt = admittedNow;
        if (
          state.requestLimitConfigured &&
          state.requestLimitCeiling > 1 &&
          state.active.length >= 2
        ) {
          state.concurrencyConfirmed = true;
        }
        waiter.resolve();
        startMonitor(state, waiter.requestTokenBudget);
      }
      if (state.queue.length === 0 && state.admissionTimer) {
        clearTimeout(state.admissionTimer);
        state.admissionTimer = null;
        state.admissionTimerDueAt = null;
      }
    } while (state.drainRequested);
  } finally {
    state.draining = false;
  }
}

/** A parent waiting on an explicit result can release its model slot while
 * that same Run's already-admitted child finishes a multi-request task. */
export function promoteModelLaneSubagentDependency(parentRunId: string, subagentId: string): void {
  for (const state of lanes.values()) {
    const entries = [...state.active, ...state.queue.map(waiter => waiter.entry)];
    const entry = entries.find(candidate => candidate.parentRunId === parentRunId && candidate.subagentId === subagentId);
    if (!entry?.optionalOverlap) continue;
    delete entry.optionalOverlap;
    void drainLane(state);
  }
}

export async function acquireModelLane(input: {
  config: AppConfig;
  contextLimit?: number;
  requestTokenBudget?: number;
  agentKind: ModelLaneAgentKind;
  subagentId?: string;
  parentRunId?: string;
  optionalOverlap?: true | "reserved";
  signal?: AbortSignal;
  onDebugEvent?: (event: string, data: Record<string, unknown>) => void;
}): Promise<ModelLaneLease> {
  if (input.signal?.aborted) throw abortError();
  const laneKey = resolveRuntimeLaneKey(input.config);
  const configuredLimit = configuredRequestLimit(input.config);
  const local = input.config.activeProfile !== "cloud";
  const requestLimitCeiling =
    configuredLimit || MODEL_LANE_AUTODISCOVERY_CEILING;
  const configuredContextLimit =
    typeof input.contextLimit === "number" &&
      Number.isFinite(input.contextLimit) &&
      input.contextLimit > 0
      ? input.contextLimit
      : typeof input.config.local?.contextLimit === "number" &&
          Number.isFinite(input.config.local.contextLimit) &&
          input.config.local.contextLimit > 0
        ? input.config.local.contextLimit
        : null;
  const state: ModelLaneState = lanes.get(laneKey) || {
    laneKey,
    local,
    contextLimit: configuredContextLimit,
    requestLimitCeiling,
    requestLimitConfigured: configuredLimit !== null,
    maxConfirmedActiveRequests: 0,
    maxConfirmedOverlappingChildren: 0,
    concurrencyConfirmed: false,
    laneWarm: false,
    lastAdmittedAt: 0,
    pressureReducedLimit: null,
    lastPressureEventAt: 0,
    healthySamplesSinceReduce: 0,
    active: [],
    queue: [],
    degradedUntil: 0,
    memoryHold: null,
    lowMemorySamples: 0,
    monitor: null,
    admissionTimer: null,
    admissionTimerDueAt: null,
    overlapBaselineAvailableBytes: null,
    overlapStartedAt: null,
    overlapSampleCount: 0,
    maxObservedOverlapDropBytes: 0,
    peakDropPerStreamBytes: 0,
    draining: false,
    drainRequested: false,
    safeSubagentOverlapSamples: 0,
    lastSafeSubagentOverlapAt: 0,
    lastLoggedMemorySample: null,
    suppressedHealthyMemorySamples: 0,
    suppressedHealthyMinAvailableBytes: null,
    lastQueueReason: null,
  };
  state.local = local;
  if (configuredContextLimit !== null) {
    state.contextLimit = configuredContextLimit;
  }
  state.requestLimitCeiling = requestLimitCeiling;
  state.requestLimitConfigured = configuredLimit !== null;
  lanes.set(laneKey, state);
  const entry: LaneEntry = {
    id: `model-lane-${++sequence}`,
    agentKind: input.agentKind,
    subagentId: input.subagentId,
    parentRunId: input.parentRunId,
    ...(input.agentKind === "subagent" && input.optionalOverlap ? { optionalOverlap: input.optionalOverlap } : {}),
    admittedAt: nowReader(),
    firstTokenSeen: false,
    onDebugEvent: input.onDebugEvent,
  };
  const requestTokenBudget = Math.min(
    input.contextLimit || 32_768,
    Math.max(2_048, input.requestTokenBudget || input.contextLimit || 8_192),
  );
  let admitted = false;
  const waiter: LaneWaiter = {
    entry,
    requestTokenBudget,
    queuedAt: nowReader(),
    queueLogged: false,
    signal: input.signal,
    resolve: () => { admitted = true; },
    reject: () => {},
  };
  await new Promise<void>((resolve, reject) => {
    waiter.resolve = () => { admitted = true; resolve(); };
    waiter.reject = reject;
    waiter.onAbort = () => {
      const index = state.queue.indexOf(waiter);
      if (index >= 0) state.queue.splice(index, 1);
      if (index >= 0 && entry.optionalOverlap) entry.onDebugEvent?.("model_lane_admission", {
        laneKey, decision: "canceled", queueReason: waiter.queueReason || null, waitMs: nowReader() - waiter.queuedAt,
        agentKind: entry.agentKind, subagentId: entry.subagentId || null, parentRunId: entry.parentRunId || null,
      });
      reject(abortError());
      void drainLane(state);
    };
    input.signal?.addEventListener("abort", waiter.onAbort, { once: true });
    state.queue.push(waiter);
    void drainLane(state);
  });
  if (!admitted) throw new Error("Model lane admission failed.");
  if (waiter.queueLogged || state.active.length > 1) {
    input.onDebugEvent?.("model_lane_admission", {
      laneKey,
      decision: "admitted",
      activeRequests: state.active.length,
      limit: laneLimit(state),
      waitMs: nowReader() - waiter.queuedAt,
      requestTokenBudget,
      overlapping: state.active.length > 1,
      overlapsParent: entry.agentKind === "subagent" && state.active.some(activeEntry => activeEntry.agentKind === "parent" &&
        (!entry.parentRunId || entry.parentRunId === activeEntry.parentRunId)),
      queueReason: waiter.queueLogged ? waiter.queueReason || "admission_pending" : null,
      agentKind: input.agentKind,
      subagentId: input.subagentId || null,
      parentRunId: entry.parentRunId || null,
      liveRequests: state.active.map((activeEntry) => ({
        requestId: activeEntry.id,
        agentKind: activeEntry.agentKind,
        subagentId: activeEntry.subagentId || null,
        firstTokenSeen: activeEntry.firstTokenSeen,
      })),
    });
  }

  let released = false;
  return {
    laneKey,
    markFirstToken: () => {
      if (entry.firstTokenSeen) return;
      entry.firstTokenSeen = true;
      state.laneWarm = true;
      recordConfirmedOverlap(state);
      void drainLane(state);
    },
    setPressureHandler: (handler) => { entry.pressureHandler = handler; },
    reportFailure: (error) => {
      if (!isCapacityFailure(error)) return false;
      const memory = /\b(?:oom|out of memory|memory allocation)\b/i.test(error instanceof Error ? error.message : String(error));
      return degradeLane(
        state,
        memory ? "provider memory allocation failed" : "provider concurrency limit",
        memory ? "memory" : "provider_capacity",
        { lockToOne: true },
      );
    },
    release: () => {
      if (released) return;
      released = true;
      const index = state.active.findIndex((candidate) => candidate.id === entry.id);
      const wasOverlapping = index >= 0 && state.active.length > 1;
      if (index >= 0) state.active.splice(index, 1);
      stopMonitorIfIdle(state);
      if (state.local && index >= 0 && (wasOverlapping || !freshMemorySnapshot())) {
        void refreshModelLaneMemorySnapshot().catch(() => {});
      }
      void drainLane(state);
    },
  };
}

export function getModelLaneCapacityObservation(
  config: AppConfig,
): ModelLaneCapacityObservation {
  const laneKey = resolveRuntimeLaneKey(config);
  const local = config.activeProfile !== "cloud";
  const configuredLimit = configuredRequestLimit(config);
  const state = lanes.get(laneKey);
  const requestLimitCeiling =
    configuredLimit || MODEL_LANE_AUTODISCOVERY_CEILING;
  const maxConfirmedActiveRequests =
    state?.maxConfirmedActiveRequests || 0;
  const contextLimit =
    state?.contextLimit ??
    (typeof config.local?.contextLimit === "number" &&
      Number.isFinite(config.local.contextLimit) &&
      config.local.contextLimit > 0
      ? config.local.contextLimit
      : null);

  const capacity = {
    local,
    requestLimitConfigured: configuredLimit !== null,
    requestLimitCeiling,
    maxConfirmedActiveRequests,
    contextLimit,
    streamMeasurement: state?.streamMeasurement,
    degradedUntil: state?.degradedUntil || 0,
    pressureReducedLimit: state?.pressureReducedLimit ?? null,
    lastPressureEventAt: state?.lastPressureEventAt ?? 0,
  };
  const maxActiveRequests = computeEffectiveLaneLimit(capacity);
  // Registration follows the configured or measured budget. Only stream
  // admission needs to establish overlap first. Pressure and cooldown win.
  const scheduled = maxActiveRequests > 1
    ? computeEffectiveLaneLimit({ ...capacity, scheduling: true }) : maxActiveRequests;

  // Explain this admission only. A configured single slot and a provider
  // cooldown do not establish that memory limited this request.
  const memory = local && maxActiveRequests === 1 && requestLimitCeiling > 1 &&
    !(state && state.degradedUntil > nowReader()) ? freshMemorySnapshot() : null;
  const subagentCapacityReason = memory?.pressure_level === "critical" ? "memory_pressure_critical"
    : memory?.pressure_level === "warning" ? "memory_pressure_warning"
    : memory && !memory.pressure_level && state?.pressureReducedLimit !== 1 ? "memory_reserve"
    : undefined;
  return {
    laneKey,
    ...(subagentCapacityReason ? { subagentCapacityReason } : {}),
    configured: configuredLimit !== null,
    requestLimitCeiling,
    maxConfirmedActiveRequests,
    maxConfirmedOverlappingChildren: state?.maxConfirmedOverlappingChildren || 0,
    maxActiveRequests,
    requestMode: maxActiveRequests > 1 ? "parallel" : "serialized",
    maxActiveSubagents: Math.max(0, maxActiveRequests - 1),
    maxScheduledSubagents: Math.max(0, scheduled - 1),
  };
}

export function getModelLaneBurstAdmission(laneKey: string): ModelLaneBurstAdmission {
  const state = lanes.get(laneKey);
  const base = {
    safeOverlapSamples: state?.safeSubagentOverlapSamples || 0,
    lastSafeOverlapAt: state?.lastSafeSubagentOverlapAt || null,
    activeRequests: state?.active.length || 0,
  };
  if (!state) return { allowed: false, reason: "no_lane_activity", ...base };
  if (!state.local) return { allowed: false, reason: "not_local", ...base };
  if (state.degradedUntil > nowReader()) return { allowed: false, reason: "degraded", ...base };
  if (state.memoryHold === "memory_probe_unavailable") {
    return { allowed: false, reason: "memory_probe_unavailable", ...base };
  }
  if (state.safeSubagentOverlapSamples < 2 || state.lastSafeSubagentOverlapAt <= 0) {
    return { allowed: false, reason: "insufficient_safe_overlap", ...base };
  }
  if (nowReader() - state.lastSafeSubagentOverlapAt > BURST_HEALTH_TTL_MS) {
    return { allowed: false, reason: "safe_overlap_stale", ...base };
  }
  return { allowed: true, reason: "ready", ...base };
}

export function setModelLaneMemoryReaderForTests(reader?: () => Promise<SystemMemoryInfo>): void {
  memoryReader = reader || getSystemMemory;
}

export function setModelLaneStaggerMsForTests(ms?: number): void {
  staggerAdmissionMs = typeof ms === "number" && Number.isFinite(ms) && ms >= 0
    ? Math.floor(ms)
    : STAGGER_ADMISSION_MS;
}

export function setModelLaneClockForTests(clock?: () => number): void {
  nowReader = clock || Date.now;
}

export async function sampleModelLaneMemoryForTests(
  laneKey: string,
  requestTokenBudget = 8_192,
): Promise<boolean> {
  const state = lanes.get(laneKey);
  if (!state) return false;
  return sampleLaneMemory(state, requestTokenBudget, "overlap");
}

export function resetModelLaneCoordinatorForTests(): void {
  for (const state of lanes.values()) {
    if (state.monitor) clearInterval(state.monitor);
    if (state.admissionTimer) clearTimeout(state.admissionTimer);
  }
  lanes.clear();
  sequence = 0;
  memoryReader = getSystemMemory;
  nowReader = Date.now;
  lastMemorySnapshot = null;
  lastMemorySnapshotAt = 0;
  pendingMemoryRead = null;
  staggerAdmissionMs = STAGGER_ADMISSION_MS;
}
