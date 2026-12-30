import { RUNTIME_V2_SUBAGENT_READ_SCOPE_CHARS, RUNTIME_V2_SUBAGENT_MAX_WRITE_PATHS } from "./contracts";
import type { TurnAggregateV1 } from "./aggregate";
import type {
  RuntimeV2Command,
  RuntimeV2RunIdentity,
  RuntimeV2SubagentJob,
  RuntimeV2SubagentResourceReason,
  RuntimeV2SubagentTelemetry,
} from "./contracts";

export function runtimeV2SubagentsForCurrentRun(state: TurnAggregateV1): RuntimeV2SubagentJob[] {
  const parentRunId = state.run?.identity.runId;
  return parentRunId
    ? state.subagents.filter((job) => job.parentRunId === parentRunId)
    : [];
}

export function runtimeV2JobMatchesSchedule(job: RuntimeV2SubagentJob, command: RuntimeV2Command): boolean {
  if (job.parentRunId !== command.run.runId) return false;
  // The runtime can prepare several commands before their children open.
  // No provider call ID exists for these jobs. Match the durable scope,
  // never another live child of the same parent.
  const { automaticReviewKey, automaticTaskKey } = command.payload;
  if (automaticReviewKey !== undefined || automaticTaskKey !== undefined) {
    const scopeKey = automaticReviewKey ?? automaticTaskKey;
    if (typeof scopeKey !== "string" || !scopeKey || job.scopeKey !== scopeKey ||
        command.payload.toolCallId || job.sourceToolCallId || job.scheduleOrigin ||
        job.run.sessionKey !== command.run.sessionKey || job.run.sessionEpoch !== command.run.sessionEpoch ||
        job.run.turnId !== command.run.turnId || job.run.attemptId !== command.run.attemptId + ":child:" + job.id) return false;
    if (automaticReviewKey !== undefined) return automaticTaskKey === undefined && job.accessMode === "read" &&
      !!job.proactiveKey && job.proactiveKey === command.payload.proactiveKey;
    return job.accessMode === "write"
      ? command.payload.optionalImplementation === true && !command.payload.proactiveKey && !job.proactiveKey
      : command.payload.proactiveKey === scopeKey && job.proactiveKey === scopeKey;
  }
  if (typeof command.payload.proactiveKey === "string") return job.proactiveKey === command.payload.proactiveKey &&
    job.sourceToolCallId === (command.payload.toolCallId || undefined) && job.scheduleOrigin === command.payload.scheduleOrigin;
  if (job.proactiveKey || job.scheduleOrigin) return false;
  const callId = command.payload.toolCallId;
  return typeof callId === "string" && callId ? job.sourceToolCallId === callId : true;
}

// The read scope is context. Bound the actual path list like an implementation
// plan, without shortening paths or cutting off part of a proposed scope.
export function runtimeV2SubagentScopeFits(paths: readonly string[], write = false): boolean {
  return paths.every(path => path.length <= 1_024) && (write
    ? paths.length <= RUNTIME_V2_SUBAGENT_MAX_WRITE_PATHS
    : paths.join("\n").length <= RUNTIME_V2_SUBAGENT_READ_SCOPE_CHARS);
}

// A new child needs enough of the shared lifecycle to collect one independent
// fact, submit its structured report, and still leave the parent a useful
// takeover window. Near-deadline delegation only steals time from the writer.
export const RUNTIME_V2_SUBAGENT_MIN_START_REMAINING_MS = 2 * 60_000;

export function runtimeV2SubagentStartHasRunway(input: {
  readonly now: number;
  readonly lifecycleDeadlineAt?: number;
}): boolean {
  const deadlineAt = input.lifecycleDeadlineAt;
  return deadlineAt === undefined ||
    !Number.isFinite(deadlineAt) ||
    deadlineAt - input.now >= RUNTIME_V2_SUBAGENT_MIN_START_REMAINING_MS;
}

export interface RuntimeV2SubagentScopeCandidate {
  readonly scopeKey: string;
  readonly proactiveKey?: string;
  readonly scheduleOrigin?: RuntimeV2SubagentJob["scheduleOrigin"];
  readonly taskKind?: "explore" | "review" | "validate" | "implement";
  readonly accessMode?: "read" | "write";
  readonly implementationOperation?: "create" | "modify" | "delete";
  readonly implementationPlan?: string;
  readonly sourceToolCallId?: string;
  readonly name?: string;
  readonly role?: string;
  readonly objective: string;
  readonly successCriteria?: string;
  readonly expectedOutput?: string;
  readonly allowedPaths: readonly string[];
}

export interface RuntimeV2SubagentScheduleDecision {
  readonly jobs: readonly RuntimeV2SubagentJob[];
  readonly rejectedScopeKeys: readonly string[];
}

export interface RuntimeV2SubagentConcurrency {
  readonly inFlight: number;
  readonly peakInFlight: number;
  readonly hasRequestOverlap: boolean;
}

// Scope keys and labels are bounded. Instructions must reach the child intact,
// including constraints at the end of a long assignment.
function text(value: unknown, max?: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function normalizedPath(value: string): string {
  return String(value || "").trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
}

function normalizedSemanticText(value: unknown, max?: number): string {
  return text(value, max).replace(/\s+/g, " ").toLowerCase();
}

export function runtimeV2SubagentModelHandle(
  job: Pick<RuntimeV2SubagentJob, "id">,
): string {
  // The issued job ID is already durable. A scope can be a long digest
  // or contain commas that delimit wait_subagents arguments.
  return job.id;
}

export function runtimeV2SubagentSemanticIdentity(input: {
  readonly proactiveKey?: string;
  readonly taskKind?: "explore" | "review" | "validate" | "implement";
  readonly accessMode?: "read" | "write";
  readonly implementationOperation?: "create" | "modify" | "delete";
  readonly implementationPlan?: string;
  readonly name?: string;
  readonly role?: string;
  readonly objective: string;
  readonly successCriteria?: string;
  readonly allowedPaths: readonly string[];
}): string {
  if (input.proactiveKey) return `proactive:${input.proactiveKey}`;
  return JSON.stringify([
    input.taskKind || "explore",
    input.accessMode || "read",
    input.implementationOperation || "",
    normalizedSemanticText(input.implementationPlan),
    normalizedSemanticText(input.name, 128),
    normalizedSemanticText(input.role, 128),
    normalizedSemanticText(input.objective),
    normalizedSemanticText(input.successCriteria),
    [...new Set(input.allowedPaths.map(normalizedPath).filter(Boolean))]
      .sort(),
  ]);
}

export function resolveRuntimeV2SubagentReferences(input: {
  readonly jobs: readonly RuntimeV2SubagentJob[];
  readonly requested: readonly string[];
}): {
  readonly jobIds: readonly string[];
  readonly unresolved: readonly string[];
} {
  const active = input.jobs.filter(
    (job) => job.status === "queued" || job.status === "running",
  );
  const jobIds: string[] = [];
  const unresolved: string[] = [];
  for (const raw of input.requested) {
    const reference = text(raw);
    if (!reference) continue;
    // Older receipts exposed the scope as the handle. Only an exact,
    // unambiguous reference to a live task is safe to join.
    const matches = active.filter(job => job.id === reference || job.scopeKey === reference);
    if (matches.length !== 1) {
      unresolved.push(reference);
      continue;
    }
    const { id } = matches[0]!;
    if (!jobIds.includes(id)) jobIds.push(id);
  }
  return { jobIds, unresolved };
}

const resourceMessages: Record<RuntimeV2SubagentResourceReason, { zh: string; en: string }> = {
  memory_reserve: {
    zh: "本机可用内存低于 MAIN 的并发预留值，未发送本次子任务请求。",
    en: "Available memory was below MAIN’s concurrency reserve. This child request was not sent.",
  },
  memory_probe_unavailable: {
    zh: "无法读取本机可用内存，未发送本次子任务请求。",
    en: "MAIN could not check available memory. This child request was not sent.",
  },
  memory_pressure_warning: {
    zh: "系统发出内存压力警告，未发送本次子任务请求。",
    en: "The system issued a memory pressure warning. This child request was not sent.",
  },
  memory_pressure_critical: {
    zh: "系统报告内存压力严重，未发送本次子任务请求。",
    en: "The system reported critical memory pressure. This child request was not sent.",
  },
  critical_memory_threshold: {
    zh: "MAIN 检测到本机内存压力达到临界值，已停止子任务请求。",
    en: "MAIN detected critical memory pressure and stopped the child request.",
  },
  provider_memory_allocation_failed: {
    zh: "模型服务分配内存失败，已停止子任务请求。",
    en: "The model service failed to allocate memory. The child request was stopped.",
  },
  provider_concurrency_limit: {
    zh: "模型服务限制了并发或请求频率，已停止子任务请求。",
    en: "The model service limited concurrent requests or request frequency. The child request was stopped.",
  },
  lane_full: {
    zh: "当前模型的并发名额已满，未发送本次子任务请求。",
    en: "All concurrent request slots were in use. This child request was not sent.",
  },
};

/** Only recognized lane diagnostics may reach a checkpoint or a user-visible summary. */
export function runtimeV2SubagentResourceReason(reason?: string): RuntimeV2SubagentResourceReason | undefined {
  const key = reason?.replace(/ /g, "_");
  return key && Object.prototype.hasOwnProperty.call(resourceMessages, key)
    ? key as RuntimeV2SubagentResourceReason : undefined;
}

export function runtimeV2SubagentFailureSummary(input: {
  readonly canceled: boolean;
  readonly deadlineExceeded: boolean;
  readonly recoveryStalled?: boolean;
  readonly reasonCode?: string;
  readonly resource?: "memory" | "provider_capacity";
  readonly resourceReason?: RuntimeV2SubagentResourceReason;
  readonly language?: "zh" | "en";
  readonly evidence: readonly { readonly target: string }[];
}): string {
  const targets = [...new Set(
    input.evidence.map((evidence) => text(evidence.target, 256))
      .filter(Boolean),
  )].slice(0, 8);
  const retained = input.evidence.length > 0
    ? `已保留 ${input.evidence.length} 条证据供父任务接管${
        targets.length > 0 ? `（${targets.join("、")}）` : ""
      }。`
    : "没有形成可交接的证据。";
  if (input.resource) {
    const message = input.resourceReason && resourceMessages[input.resourceReason];
    if (input.language === "en") {
      const fallback = input.resource === "memory" ? "A memory check stopped the child request." : "No model request capacity was available.";
      return `${message?.en || fallback} The parent took over${targets.length ? ` with evidence from ${targets.join(", ")}` : ""}.`;
    }
    const fallback = input.resource === "memory" ? "子任务受到内存限制。" : "模型服务并发容量不足。";
    return `${message?.zh || fallback}${input.evidence.length ? retained : "已由主体接管。"}`;
  }
  if (input.canceled) {
    return `子任务已因父任务取消而停止；未形成带来源的可核验结论。${retained}`;
  }
  if (input.reasonCode === "reasoning_timeout" || input.reasonCode === "reasoning_repetition") {
    const repeated = input.reasonCode === "reasoning_repetition";
    if (input.language === "en") {
      const count = input.evidence.length;
      const kept = count
        ? `MAIN retained ${count} ${count === 1 ? "piece" : "pieces"} of evidence${targets.length ? ` from ${targets.join(", ")}` : ""}.`
        : "No evidence was retained.";
      if (repeated) return `The subagent repeated its reasoning without returning an action or conclusion. ${kept}`;
      return `The subagent timed out during internal reasoning before returning an action or conclusion. ${kept}`;
    }
    if (repeated) return `子任务重复推理，未能提交有效动作或结论，已停止重试。${retained}`;
    return `子任务在给出有效动作或结论前思考超时，请求已被中止。${retained}`;
  }
  if (input.reasonCode === "output_truncated") {
    if (input.language === "en") {
      const count = input.evidence.length;
      const kept = count
        ? `MAIN retained ${count} ${count === 1 ? "piece" : "pieces"} of evidence${targets.length ? ` from ${targets.join(", ")}` : ""}.`
        : "No evidence was retained.";
      return `The subagent reached the output limit before it could return a complete conclusion. ${kept}`;
    }
    return `子任务达到输出上限，回复被截断，未能提交完整结论。${retained}`;
  }
  const boundary = input.recoveryStalled
    ? "子任务在连续恢复步骤未产生新证据后"
    : input.deadlineExceeded
      ? "子任务在显式生命周期截止前"
      : "子任务在收口前";
  if (input.evidence.length > 0) {
    return `${boundary}未形成带来源的可核验结论；已由主体接管。${retained}`;
  }
  return `${input.recoveryStalled || input.deadlineExceeded
    ? boundary
    : "子任务失败前"}未形成带来源的可核验结论。${retained}`;
}

function pathsOverlap(left: string, right: string): boolean {
  // A persisted Run may be resumed on a case-insensitive workspace even when
  // it was admitted elsewhere.  Write ownership must therefore use the
  // conservative cross-platform identity; treating case-only variants as
  // disjoint could authorize two writers for one physical file on Windows or
  // a default macOS volume.
  const a = normalizedPath(left).normalize("NFC").toLocaleLowerCase("en-US");
  const b = normalizedPath(right).normalize("NFC").toLocaleLowerCase("en-US");
  if (!a || !b) return true;
  if (a === "." || b === ".") return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Write targets are exact files. Aliases or parent/child pairs would let
 * a single mutation claim two distinct entries of a staged batch. */
export function runtimeV2DistinctWriteTargets(paths: readonly string[]): boolean {
  return runtimeV2SubagentScopeFits(paths, true) && paths.length > 0 &&
    paths.every((path, i) => !!path && path !== "." &&
      paths.slice(0, i).every(other => !pathsOverlap(path, other)));
}

export function areRuntimeV2SubagentWriteScopesDisjoint(
  left: readonly string[],
  right: readonly string[],
): boolean {
  const leftPaths = left.map(normalizedPath).filter(Boolean);
  const rightPaths = right.map(normalizedPath).filter(Boolean);
  if (leftPaths.length === 0 || rightPaths.length === 0) return false;
  return !leftPaths.some((leftPath) => rightPaths.some((rightPath) => pathsOverlap(leftPath, rightPath)));
}

/**
 * Materialize frozen jobs from admitted collaboration commands. Jobs wait in the existing model-lane
 * dispatcher; its active-request capacity is not a total task quota.
 * Write jobs require an explicit implementation contract and exclusive path
 * ownership against every active or newly admitted write job.
 */
export function scheduleRuntimeV2Subagents(input: {
  readonly parentRun: RuntimeV2RunIdentity;
  readonly candidates: readonly RuntimeV2SubagentScopeCandidate[];
  readonly existingJobs?: readonly RuntimeV2SubagentJob[];
  readonly maxActiveJobs: number;
  readonly requestedAt: number;
  readonly nextId: (scope: string) => string;
}): RuntimeV2SubagentScheduleDecision {
  const jobs: RuntimeV2SubagentJob[] = [];
  const rejectedScopeKeys: string[] = [];
  const existingJobs = input.existingJobs || [];
  const seenScopeKeys = new Set(existingJobs.map((job) => job.scopeKey));
  const failedWriteIdentityCounts = new Map<string, number>();
  for (const job of existingJobs) {
    if (
      job.accessMode === "write" &&
      job.status !== "queued" &&
      job.status !== "running" &&
      job.status !== "completed"
    ) {
      const identity = runtimeV2SubagentSemanticIdentity(job);
      failedWriteIdentityCounts.set(
        identity,
        (failedWriteIdentityCounts.get(identity) || 0) + 1,
      );
    }
  }
  const blockedSemanticIdentities = new Set<string>();
  for (const job of existingJobs) {
    const identity = runtimeV2SubagentSemanticIdentity(job);
    const active = job.status === "queued" || job.status === "running";
    if (
      active ||
      job.status === "completed" ||
      job.accessMode !== "write" ||
      (failedWriteIdentityCounts.get(identity) || 0) >= 2
    ) {
      blockedSemanticIdentities.add(identity);
    }
  }
  const activeExistingJobs = existingJobs.filter(
    (job) => job.status === "queued" || job.status === "running",
  );
  const maxActiveJobs = Math.max(
    0,
    Math.floor(Number(input.maxActiveJobs) || 0),
  );
  for (const candidate of input.candidates) {
    const scopeKey = text(candidate.scopeKey, 256);
    const objective = text(candidate.objective);
    const allowedPaths = [...new Set((candidate.allowedPaths || []).map(normalizedPath).filter(Boolean))];
    const semanticIdentity = runtimeV2SubagentSemanticIdentity({
      ...candidate,
      objective,
      allowedPaths,
    });
    if (
      !scopeKey ||
      !objective ||
      allowedPaths.length === 0 || !runtimeV2SubagentScopeFits(allowedPaths, candidate.accessMode === "write") ||
      (
        candidate.accessMode === "write" &&
        (
          candidate.taskKind !== "implement" ||
          !candidate.implementationOperation ||
          !text(candidate.implementationPlan) ||
          !runtimeV2DistinctWriteTargets(allowedPaths)
        )
      ) ||
      (
        candidate.taskKind === "implement" &&
        candidate.accessMode !== "write"
      ) ||
      seenScopeKeys.has(scopeKey) ||
      blockedSemanticIdentities.has(semanticIdentity)
    ) {
      if (scopeKey) rejectedScopeKeys.push(scopeKey);
      continue;
    }
    seenScopeKeys.add(scopeKey);
    blockedSemanticIdentities.add(semanticIdentity);
    if (maxActiveJobs <= 0) {
      rejectedScopeKeys.push(scopeKey);
      continue;
    }
    if (candidate.accessMode === "write") {
      const activeWriteJobs = [
        ...activeExistingJobs,
        ...jobs,
      ].filter((job) => job.accessMode === "write");
      if (activeWriteJobs.some((job) =>
        !areRuntimeV2SubagentWriteScopesDisjoint(
          job.allowedPaths,
          allowedPaths,
        )
      )) {
        rejectedScopeKeys.push(scopeKey);
        continue;
      }
    }
    const id = text(input.nextId("runtime-v2-child"), 256);
    if (!id) throw new Error("Runtime v2 scheduler must provide a child job id.");
    jobs.push({
      id,
      run: {
        sessionKey: input.parentRun.sessionKey,
        sessionEpoch: input.parentRun.sessionEpoch,
        turnId: input.parentRun.turnId,
        runId: `${input.parentRun.runId}:child:${id}`,
        parentRunId: input.parentRun.runId,
        attemptId: `${input.parentRun.attemptId}:child:${id}`,
      },
      parentRunId: input.parentRun.runId,
      ...(candidate.proactiveKey ? { proactiveKey: candidate.proactiveKey } : {}),
      ...(candidate.scheduleOrigin ? { scheduleOrigin: candidate.scheduleOrigin } : {}),
      ...(text(candidate.sourceToolCallId, 256)
        ? { sourceToolCallId: text(candidate.sourceToolCallId, 256) }
        : {}),
      scopeKey,
      taskKind: candidate.taskKind || "explore",
      accessMode: candidate.accessMode || "read",
      ...(candidate.implementationOperation
        ? { implementationOperation: candidate.implementationOperation }
        : {}),
      ...(text(candidate.implementationPlan)
        ? { implementationPlan: text(candidate.implementationPlan) }
        : {}),
      ...(text(candidate.name, 128)
        ? { name: text(candidate.name, 128) }
        : {}),
      ...(text(candidate.role, 128)
        ? { role: text(candidate.role, 128) }
        : {}),
      objective,
      ...(text(candidate.successCriteria)
        ? { successCriteria: text(candidate.successCriteria) }
        : {}),
      ...(text(candidate.expectedOutput)
        ? { expectedOutput: text(candidate.expectedOutput) }
        : {}),
      allowedPaths,
      status: "queued",
      requestedAt: input.requestedAt,
      firstTokenAt: null,
      closedAt: null,
      summary: null,
      report: null,
    });
  }
  return { jobs, rejectedScopeKeys };
}

/** Compatibility aliases for persisted integrations written before scoped
 * implementation jobs were introduced. New runtime code uses the generic
 * names above. */
export const areReadOnlySubagentScopesDisjoint =
  areRuntimeV2SubagentWriteScopesDisjoint;
export const scheduleReadOnlySubagents = scheduleRuntimeV2Subagents;

export function applyRuntimeV2SubagentTelemetry(
  job: RuntimeV2SubagentJob,
  telemetry: RuntimeV2SubagentTelemetry,
): RuntimeV2SubagentJob | null {
  if (job.id !== telemetry.jobId || telemetry.at < job.requestedAt) return null;
  if (telemetry.phase === "request_opened") {
    if (job.status !== "queued") return null;
    return { ...job, status: "running" };
  }
  if (telemetry.phase === "first_token") {
    if (job.status !== "running" || job.firstTokenAt !== null) return null;
    return { ...job, firstTokenAt: telemetry.at };
  }
  if (job.status !== "running" || job.closedAt !== null) return null;
  return { ...job, closedAt: telemetry.at };
}

/** Count overlap only from worker requests that produced a provider token. */
export function deriveRuntimeV2SubagentConcurrency(
  jobs: readonly RuntimeV2SubagentJob[],
): RuntimeV2SubagentConcurrency {
  const intervals = jobs
    .flatMap(job => job.firstTokenAt === null ? [] : [{
      start: job.firstTokenAt,
      end: job.closedAt ?? Number.POSITIVE_INFINITY,
    }])
    .filter((interval) => Number.isFinite(interval.start) && interval.end >= interval.start);
  const points: Array<{ at: number; delta: number }> = [];
  for (const interval of intervals) {
    points.push({ at: interval.start, delta: 1 });
    if (Number.isFinite(interval.end)) points.push({ at: interval.end, delta: -1 });
  }
  // Closes sort before opens at the same timestamp: a handoff at one instant
  // is not counted as an overlap.
  points.sort((left, right) => left.at - right.at || left.delta - right.delta);
  let current = 0;
  let peak = 0;
  for (const point of points) {
    current += point.delta;
    peak = Math.max(peak, current);
  }
  return {
    inFlight: intervals.filter((interval) => !Number.isFinite(interval.end)).length,
    peakInFlight: peak,
    hasRequestOverlap: peak >= 2,
  };
}
