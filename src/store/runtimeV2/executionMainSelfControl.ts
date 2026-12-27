import { aggregateForCurrentTurn } from "./executionAggregate";
import { mainMonitorTargets, mainOperationProgress } from "../../lib/runtime-v2/mainOperationProgress";
import { MAIN_CONTROL_TOOLS, type MainOperationReceipt } from "../../lib/mainOperations";
import { handleCreateSkill } from "./executionManagedSkill";
import type { MainReviewTarget } from "./executionMainReview";
import {
  listProjectSessions,
  loadProjectSession,
  loadProjectSessionPage,
} from "../../lib/ipc";
import {
  buildWorkspaceSessionMonitorSnapshot,
  DEFAULT_MONITOR_POLL_MS,
  extractWorkspaceSessionTurns,
  MAX_MONITOR_WAIT_MS,
  mergeWorkspaceSessionSources,
  searchWorkspaceSessionRecords,
  summarizeWorkspaceSessionItem,
  type MergedWorkspaceSessionRecord,
  type WorkspaceSessionLike,
  type WorkspaceSessionLiveStatus,
  type WorkspaceSessionRuntimeLike,
  resolveWorkspaceSessionStatus,
} from "../../lib/mainSelfControl";
import type { RuntimeV2Command } from "../../lib/runtime-v2/contracts";
import { runtimeV2CapabilityRestrictions, runtimeV2ApprovalRequiredCapabilities } from "./executionCapabilityRestrictions";
import { isStoredSessionRecord, resolveSessionRuntimeKey, resolveSessionWorkspaceKey } from "../../lib/sessionTypes";
import type { TaskBlock } from "../../lib/taskTypes";
import type { ConversationTurn } from "../../lib/workflowModels";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";

const VALID_LIST_STATUS_FILTERS = new Set(["all", "running", "awaiting_approval", "idle", "error"]);

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

function normalizeWorkspaceSessionRecord(
  workspace: string,
  callerSessionId: number | null,
  raw: Record<string, unknown>,
  fallbackIsCurrent = false,
): MergedWorkspaceSessionRecord | null {
  const sessionId = Number(raw.id);
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0 || !isStoredSessionRecord(raw, sessionId, workspace)) return null;
  const runtimeSnapshot = (raw.runtimeSnapshot && typeof raw.runtimeSnapshot === "object"
    ? raw.runtimeSnapshot
    : {}) as WorkspaceSessionRuntimeLike;
  const messages = Array.isArray(raw.messages) ? (raw.messages as TaskBlock[]) : [];
  const runtime: WorkspaceSessionRuntimeLike = {
    ...runtimeSnapshot,
    taskFlow: Array.isArray(runtimeSnapshot.taskFlow) && runtimeSnapshot.taskFlow.length > 0
      ? runtimeSnapshot.taskFlow
      : messages,
  };
  const turns = Array.isArray(runtime.conversationTurns) ? runtime.conversationTurns : [];
  const updatedAtMs = Number(raw.updatedAtMs) ||
    (typeof raw.updatedAt === "string" ? Date.parse(raw.updatedAt) : Number.NaN) ||
    sessionId;
  return {
    sessionId,
    sessionKey: resolveSessionRuntimeKey(workspace, sessionId),
    title: String(raw.title || `Session ${sessionId}`).trim(),
    isCurrent: callerSessionId != null ? callerSessionId === sessionId : fallbackIsCurrent,
    managedByParentSessionKey: typeof raw.managedByParentSessionKey === "string"
      ? raw.managedByParentSessionKey
      : null,
    updatedAt: new Date(Number.isFinite(updatedAtMs) && updatedAtMs > 0 ? updatedAtMs : sessionId).toISOString(),
    updatedAtMs: Number.isFinite(updatedAtMs) && updatedAtMs > 0 ? updatedAtMs : sessionId,
    turnCount: Math.max(Number(raw.turnCount) || 0, turns.length),
    messageCount: Math.max(Number(raw.messageCount) || 0, messages.length),
    status: resolveWorkspaceSessionStatus(raw as unknown as WorkspaceSessionLike, runtime),
    runtime,
    session: raw as unknown as WorkspaceSessionLike,
  };
}

async function loadMergedWorkspaceSessions(
  ports: RuntimeV2ExecutionPortsInput,
  cached?: readonly WorkspaceSessionLike[],
): Promise<
  | { readonly ok: true; readonly workspace: string; readonly records: MergedWorkspaceSessionRecord[]; readonly persisted: readonly WorkspaceSessionLike[] }
  | { readonly ok: false; readonly errorResult: Record<string, unknown> }
> {
  const workspace = String(ports.context.runWorkspace || "").trim();
  if (!workspace) {
    return {
      ok: false,
      errorResult: {
        ok: false,
        errorCode: "WORKSPACE_REQUIRED",
        message: "An open workspace is required for workspace session operations.",
      },
    };
  }
  let persistedSessions: readonly WorkspaceSessionLike[];
  try {
    persistedSessions = cached ?? await listProjectSessions(workspace);
  } catch {
    return { ok: false, errorResult: { ok: false, errorCode: "SESSION_LIST_FAILED",
      message: "Session storage was unavailable. The workspace list is unknown." } };
  }
  const state = ports.get();
  const scopeKey = resolveSessionWorkspaceKey(workspace);
  const liveSessions = (
    Array.isArray(state?.sessionsByWorkspace?.[scopeKey]) ? state.sessionsByWorkspace[scopeKey] : []
  ) as WorkspaceSessionLike[];


  const runtimeBySessionKey: Record<string, WorkspaceSessionRuntimeLike | undefined> = {
    ...(state?.runtimeBySessionKey || {}),
  };
  const foregroundSessionKey = resolveSessionRuntimeKey(
    resolveSessionWorkspaceKey(state?.currentWorkspace),
    state?.currentSessionId,
  );
  if (foregroundSessionKey) {
    runtimeBySessionKey[foregroundSessionKey] = {
      runtimeV2Checkpoints: state.runtimeV2Checkpoints,
      planLifecycle: state.planLifecycle,
      currentTurnId: state.currentTurnId,
      agentStatus: state.agentStatus,
      isGenerating: state.isGenerating,
      elapsedTime: state.elapsedTime,
      activeActionRequest: state.activeActionRequest,
      taskFlow: state.taskFlow,
      conversationTurns: state.conversationTurns,
      agentMessages: state.agentMessages,
    };
  }

  const records = mergeWorkspaceSessionSources({
    workspace,
    currentSessionId: ports.context.runSessionId ?? null,
    liveSessions,
    persistedSessions,
    runtimeBySessionKey,
    activeRuntime: null,
  });
  return { ok: true, workspace, records, persisted: persistedSessions };
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(1, ms));
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function handleListWorkspaceSessions(
  ports: RuntimeV2ExecutionPortsInput,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const loaded = await loadMergedWorkspaceSessions(ports);
  if (!loaded.ok) return loaded.errorResult;

  const includeCurrent = args.include_current !== false;
  const rawStatus = String(args.status_filter ?? args.status ?? "all").trim().toLowerCase();
  const statusFilter = VALID_LIST_STATUS_FILTERS.has(rawStatus) ? rawStatus : "all";
  const limit = clampInteger(args.limit, 20, 1, 50);

  const filtered = loaded.records.filter((record) => {
    if (!includeCurrent && record.isCurrent) return false;
    if (statusFilter !== "all" && record.status !== (statusFilter as WorkspaceSessionLiveStatus)) {
      return false;
    }
    return true;
  });

  return {
    ok: true,
    workspace: loaded.workspace,
    callerSessionId: ports.context.runSessionId ?? null,
    activeSessionId: ports.get().activeSessionByWorkspace?.[loaded.workspace] ?? null,
    totalSessions: filtered.length,
    sessions: filtered.slice(0, limit).map(summarizeWorkspaceSessionItem),
  };
}

async function handleReadWorkspaceSession(
  ports: RuntimeV2ExecutionPortsInput,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const loaded = await loadMergedWorkspaceSessions(ports);
  if (!loaded.ok) return loaded.errorResult;

  const sessionId = Number(args.session_id);
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
    return {
      ok: false,
      errorCode: "INVALID_SESSION_ID",
      message: "A positive integer session_id is required.",
    };
  }

  let record = loaded.records.find((item) => item.sessionId === sessionId) || null;
  if (!record) {
    signal.throwIfAborted();
    let diskSession;
    try { diskSession = await loadProjectSession(loaded.workspace, sessionId); }
    catch { return { ok: false, errorCode: "SESSION_LOAD_FAILED", sessionId }; }
    if (isStoredSessionRecord(diskSession, sessionId, loaded.workspace)) {
      record = normalizeWorkspaceSessionRecord(
        loaded.workspace,
        ports.context.runSessionId ?? null,
        diskSession as Record<string, unknown>,
      );
    }
  }
  if (!record) {
    return {
      ok: false,
      errorCode: "SESSION_NOT_FOUND",
      message: `Session ${sessionId} was not found in workspace ${loaded.workspace}.`,
    };
  }

  const limitTurns = clampInteger(args.limit_turns, 10, 1, 30);
  const beforeTurnIndex = args.before_turn_index != null && Number.isFinite(Number(args.before_turn_index))
    ? Math.max(0, Math.floor(Number(args.before_turn_index)))
    : null;
  const includeToolSummaries = args.include_tool_summaries === true;
  const maxChars = clampInteger(args.max_chars, 16_000, 1_000, 32_000);

  let turns: readonly ConversationTurn[] | undefined = record.runtime.conversationTurns;
  let taskFlow: readonly TaskBlock[] | undefined = record.runtime.taskFlow;
  let totalTurnsOverride = record.turnCount;
  let pageOffsetStart = 0;

  const liveTurnCount = Array.isArray(turns) ? turns.length : 0;
  const needsDiskPagination =
    !record.isCurrent &&
    (
      liveTurnCount === 0 ||
      Boolean((record.session as { transcriptPartial?: boolean }).transcriptPartial) ||
      record.turnCount > liveTurnCount ||
      (beforeTurnIndex !== null && beforeTurnIndex < Math.max(0, record.turnCount - liveTurnCount))
    );

  if (needsDiskPagination) {
    signal.throwIfAborted();
    const page = await loadProjectSessionPage(
      loaded.workspace,
      sessionId,
      beforeTurnIndex,
      limitTurns,
    ).catch(() => null);
    if (page && Array.isArray(page.turns) && (page.turns.length > 0 || page.messages.length > 0)) {
      turns = page.turns as ConversationTurn[];
      taskFlow = Array.isArray(page.messages) ? (page.messages as TaskBlock[]) : taskFlow;
      totalTurnsOverride = Math.max(record.turnCount, Number(page.totalTurns) || 0);
      pageOffsetStart = Math.max(0, Number(page.startTurnIndex) || 0);
    } else if (liveTurnCount === 0) {
      const fullDisk = await loadProjectSession(loaded.workspace, sessionId).catch(() => null);
      if (isStoredSessionRecord(fullDisk, sessionId, loaded.workspace)) {
        const hydrated = normalizeWorkspaceSessionRecord(
          loaded.workspace,
          ports.context.runSessionId ?? null,
          fullDisk as Record<string, unknown>,
          record.isCurrent,
        );
        if (hydrated) {
          turns = hydrated.runtime.conversationTurns;
          taskFlow = hydrated.runtime.taskFlow;
          totalTurnsOverride = hydrated.turnCount;
        }
      }
    }
  }

  return {
    ok: true,
    ...extractWorkspaceSessionTurns({
      sessionId: record.sessionId,
      title: record.title,
      status: record.status,
      isCurrent: record.isCurrent,
      turns,
      taskFlow,
      agentMessages: record.runtime.agentMessages,
      totalTurnsOverride,
      pageOffsetStart,
      beforeTurnIndex,
      limitTurns,
      includeToolSummaries,
      maxChars,
    }),
  };
}

async function handleSearchWorkspaceSessions(
  ports: RuntimeV2ExecutionPortsInput,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const loaded = await loadMergedWorkspaceSessions(ports);
  if (!loaded.ok) return loaded.errorResult;

  const query = String(args.query || "").trim();
  if (!query) {
    return {
      ok: false,
      errorCode: "INVALID_QUERY",
      message: "A non-empty search query (or '*') is required.",
    };
  }

  const limitSessions = clampInteger(args.limit_sessions, 10, 1, 25);
  const limitMatches = clampInteger(args.limit_matches, 20, 1, 50);
  const offset = clampInteger(args.offset, 0, 0, loaded.records.length);
  const targets = loaded.records.slice(offset, offset + limitSessions);

  const hydratedSessions: {
    readonly sessionId: number;
    readonly title: string;
    readonly isCurrent: boolean;
    readonly status: WorkspaceSessionLiveStatus;
    readonly turns: readonly ConversationTurn[];
    readonly taskFlow: readonly TaskBlock[];
    readonly agentMessages?: WorkspaceSessionRuntimeLike["agentMessages"];
  }[] = [];

  for (const record of targets) {
    signal.throwIfAborted();
    let turns: readonly ConversationTurn[] = Array.isArray(record.runtime.conversationTurns)
      ? record.runtime.conversationTurns
      : [];
    let taskFlow: readonly TaskBlock[] = Array.isArray(record.runtime.taskFlow)
      ? record.runtime.taskFlow
      : [];
    let agentMessages = record.runtime.agentMessages;
    const partial = Boolean((record.session as { transcriptPartial?: boolean }).transcriptPartial);

    if ((turns.length === 0 && taskFlow.length === 0) || partial || record.turnCount > turns.length) {
      const fullDisk = await loadProjectSession(loaded.workspace, record.sessionId).catch(() => null);
      if (isStoredSessionRecord(fullDisk, record.sessionId, loaded.workspace)) {
        const hydrated = normalizeWorkspaceSessionRecord(
          loaded.workspace,
          ports.context.runSessionId ?? null,
          fullDisk as Record<string, unknown>,
          record.isCurrent,
        );
        if (hydrated) {
          if (hydrated.runtime.conversationTurns?.length) {
            turns = hydrated.runtime.conversationTurns;
          }
          if (hydrated.runtime.taskFlow?.length) {
            taskFlow = hydrated.runtime.taskFlow;
          }
          if (hydrated.runtime.agentMessages?.length) {
            agentMessages = hydrated.runtime.agentMessages;
          }
        }
      }
    }

    hydratedSessions.push({
      sessionId: record.sessionId,
      title: record.title,
      isCurrent: record.isCurrent,
      status: record.status,
      turns,
      taskFlow,
      agentMessages,
    });
  }

  const searched = searchWorkspaceSessionRecords({
    query,
    sessions: hydratedSessions,
    limitMatches,
  });

  return {
    ok: true,
    workspace: loaded.workspace,
    query,
    scannedSessions: hydratedSessions.length,
    nextOffset: offset + targets.length < loaded.records.length ? offset + targets.length : null,
    totalMatches: searched.totalMatches,
    matches: searched.matches,
  };
}

function parseMonitorSessionIds(
  rawSessionIds: unknown,
  records: readonly MergedWorkspaceSessionRecord[],
  callerSessionKey: string,
): { readonly ok: true; readonly filterSessionIds: number[] } | { readonly ok: false; readonly errorResult: Record<string, unknown> } {
  const raw = String(rawSessionIds ?? "").trim();
  if (raw) {
    const parsed = [...new Set(
      raw
        .split(",")
        .map((part) => Number(part.trim()))
        .filter((num) => Number.isSafeInteger(num) && num > 0),
    )];
    if (!parsed.length || raw.split(",").some(part => !parsed.includes(Number(part.trim())))) {
      return {
        ok: false,
        errorResult: {
          ok: false,
          errorCode: "INVALID_SESSION_IDS",
          message: "session_ids must be a comma-separated list of positive numeric session IDs.",
        },
      };
    }
    return { ok: true, filterSessionIds: parsed };
  }

  const managed = records.filter((record) => record.managedByParentSessionKey === callerSessionKey);
  if (managed.length > 0) {
    return { ok: true, filterSessionIds: managed.slice(0, 12).map((record) => record.sessionId) };
  }
  const nonCurrent = records.filter((record) => !record.isCurrent).slice(0, 12);
  return { ok: true, filterSessionIds: nonCurrent.map((record) => record.sessionId) };
}

async function handleMonitorWorkspaceSessions(
  ports: RuntimeV2ExecutionPortsInput,
  args: Record<string, unknown>,
  signal: AbortSignal,
  expectedWorkers: readonly MainOperationReceipt[],
): Promise<Record<string, unknown>> {
  const loaded = await loadMergedWorkspaceSessions(ports);
  if (!loaded.ok) return loaded.errorResult;

  const parsedIds = parseMonitorSessionIds(args.session_ids, loaded.records, ports.context.runSessionKey);
  if (!parsedIds.ok) return parsedIds.errorResult;

  const filterSessionIds = parsedIds.filterSessionIds;
  const waitMs = clampInteger(args.wait_ms, 0, 0, MAX_MONITOR_WAIT_MS);
  const waitFor = args.wait_for === "any" ? "any" : "all";
  const startedAt = ports.now();

  let snapshot = buildWorkspaceSessionMonitorSnapshot({
    workspace: loaded.workspace,
    sessions: loaded.records,
    filterSessionIds, expectedWorkers,
    waitedMs: 0,
  });

  if (waitMs <= 0 || filterSessionIds.length === 0) {
    return { ok: true, ...snapshot, timedOut: waitMs > 0 && !snapshot.allSettled &&
      snapshot.waitedMs >= waitMs };
  }

  const signatureFor = (snap: typeof snapshot) =>
    snap.sessions.map((entry) => `${entry.sessionId}:${entry.status}:${entry.currentTurnId || ""}`).join("|");
  const initialSig = signatureFor(snapshot);
  const initialRunningIds = new Set(
    snapshot.sessions.filter((entry) => entry.status === "running").map((entry) => entry.sessionId),
  );
  const isSatisfied = (snap: typeof snapshot): boolean => {
    if (initialRunningIds.size === 0 || snap.missingSessionIds.length || snap.awaitingApprovalCount) return true;
    if (waitFor === "all") return snap.allSettled;
    const settledAnyInitial = [...initialRunningIds].some((id) => {
      const entry = snap.sessions.find((candidate) => candidate.sessionId === id);
      return !entry || entry.status !== "running";
    });
    return settledAnyInitial || signatureFor(snap) !== initialSig;
  };

  while (!isSatisfied(snapshot)) {
    const elapsed = Math.max(0, ports.now() - startedAt);
    const remaining = waitMs - elapsed;
    if (remaining <= 0) break;
    await sleepWithSignal(Math.min(DEFAULT_MONITOR_POLL_MS, remaining), signal);
    signal.throwIfAborted();
    // Snapshot immutable storage summaries once. The root store owns live
    // execution transitions and updates the caller view across each wakeup.
    const refreshed = await loadMergedWorkspaceSessions(ports, loaded.persisted.filter(record =>
      !loaded.records.some(item => item.sessionId === Number(record.id) && item.status === "running")));
    if (!refreshed.ok) return refreshed.errorResult;
    snapshot = buildWorkspaceSessionMonitorSnapshot({
      workspace: refreshed.workspace,
      sessions: refreshed.records,
      filterSessionIds, expectedWorkers,
      waitedMs: Math.max(0, ports.now() - startedAt),
    });
  }

  return { ok: true, ...snapshot, timedOut: waitMs > 0 && !snapshot.allSettled &&
      snapshot.waitedMs >= waitMs };
}

export async function executeRuntimeV2MainSelfControlTool(
  ports: RuntimeV2ExecutionPortsInput,
  toolName: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  command?: RuntimeV2Command,
  review?: MainReviewTarget,
): Promise<Record<string, unknown>> {
  signal.throwIfAborted();
  const aggregate = command && aggregateForCurrentTurn(ports);
  const requirement = aggregate?.objective.completionRequirement;
  const goals = requirement?.kind === "requested_operation" && requirement.channel === "external"
    ? requirement.mainOperations : undefined;
  // A model retry gets a new tool-call id. An admitted goal is still the
  // same request and may create only one session or queued instruction.
  const requestIndex = args.request_index ?? (goals?.length === 1 ? 0 : undefined);
  const goal = typeof requestIndex === "number" ? goals?.[requestIndex] : undefined;
  const goalKey = typeof requestIndex === "number" && goals?.[requestIndex]
    ? [toolName, requestIndex] : command?.idempotencyKey;
  const caller = command && {
    callerRun: command.run,
    callerEpoch: command.run.sessionEpoch,
    signal,
    operationId: JSON.stringify([command.run.sessionKey, command.run.sessionEpoch, command.run.turnId,
      command.run.runId, command.run.attemptId, goalKey]),
    restrictions: runtimeV2CapabilityRestrictions(ports),
    approvalRequired: runtimeV2ApprovalRequiredCapabilities(ports),
  };
  const operation = MAIN_CONTROL_TOOLS.get(toolName);
  if (operation || toolName === "inspect_main") {
    if (!caller) return { ok: false, errorCode: "MISSING_CALLER" };
    if (goal?.operation === operation && goal?.activate !== undefined && args.activate === undefined) {
      args = { ...args, activate: goal.activate };
    }
    return ports.get().performMainControl({
      ...caller, workspace: resolveSessionWorkspaceKey(ports.context.runWorkspace),
      callerSessionKey: ports.context.runSessionKey, args: { ...args, operation }, inspect: !operation, reviewCurrent: review?.current,
    });
  }
  switch (toolName) {
    case "list_workspace_sessions":
      return handleListWorkspaceSessions(ports, args);
    case "read_workspace_session":
      return handleReadWorkspaceSession(ports, args, signal);
    case "search_workspace_sessions":
      return handleSearchWorkspaceSessions(ports, args, signal);
    case "monitor_workspace_sessions": {
      const progress = aggregate ? mainOperationProgress(aggregate) : [];
      const scope = mainMonitorTargets(progress, args.session_ids);
      const expected = progress.flatMap(item => item.goal.waitForResult && item.receipt ? [item.receipt] : []);
      if (scope && !scope.ok) return scope;
      return handleMonitorWorkspaceSessions(ports, scope ? { ...args, session_ids: scope.ids } : args, signal, expected);
    }
    case "create_skill":
      return handleCreateSkill(ports, args, signal, command, review);
    case "create_workspace_session":
      return ports.get().launchWorkspaceSessionTask({
        workspace: String(ports.context.runWorkspace || "").trim(),
        title: String(args.title || ""),
        prompt: goal?.operation === toolName ? goal.excerpt : String(args.prompt || ""),
        useRequestContext: goal?.useRequestContext,
        mode: args.mode === "execute" ? "execute" : "analyze",
        ...caller,
        callerSessionKey: ports.context.runSessionKey,
      });
    case "send_workspace_session_message":
      return ports.get().launchWorkspaceSessionTask({
        workspace: String(ports.context.runWorkspace || "").trim(),
        sessionId: Number(args.session_id),
        targetEpoch: typeof args.session_epoch === "string" ? args.session_epoch : undefined,
        prompt: goal?.operation === toolName ? goal.excerpt : String(args.prompt || ""),
        useRequestContext: goal?.useRequestContext,
        mode: args.mode === "execute" ? "execute" : "analyze",
        ...caller,
        callerSessionKey: ports.context.runSessionKey,
      });
    case "cancel_workspace_session":
      return ports.get().cancelWorkspaceSessionTask({
        workspace: String(ports.context.runWorkspace || "").trim(),
        sessionId: Number(args.session_id),
        ...caller,
        callerSessionKey: ports.context.runSessionKey,
        ...(args.turn_id ? { expectedTarget: {
          sessionEpoch: String(args.session_epoch || ""), turnId: String(args.turn_id),
          runId: String(args.run_id || ""), attemptId: String(args.attempt_id || ""),
        } } : {}),
        reason: typeof args.reason === "string" ? args.reason : undefined,
      });
    default:
      return {
        ok: false,
        errorCode: "UNSUPPORTED_SELF_CONTROL_TOOL",
        message: `Unsupported self-control tool: ${toolName}`,
      };
  }
}
