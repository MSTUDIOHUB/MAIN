import { isExternalSkillSourceEnabled } from "../../lib/externalSkillSources";
import {
  discoverPersonalAgentSkills,
  listProjectSessions,
  loadProjectSession,
  loadProjectSessionPage,
  readFile,
  writeFile,
} from "../../lib/ipc";
import {
  buildManagedSkillMarkdown,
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
} from "../../lib/mainSelfControl";
import { resolveSessionRuntimeKey, resolveSessionWorkspaceKey } from "../../lib/sessionTypes";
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
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) return null;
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
    status: runtime.activeActionRequest?.status === "pending" || runtime.agentStatus === "pending_review"
      ? "awaiting_approval"
      : runtime.isGenerating === true || runtime.agentStatus === "running"
        ? "running"
        : runtime.agentStatus === "error" || (turns.length > 0 && turns[turns.length - 1]?.status === "error")
          ? "error"
          : "idle",
    runtime,
    session: raw as unknown as WorkspaceSessionLike,
  };
}

async function loadMergedWorkspaceSessions(
  ports: RuntimeV2ExecutionPortsInput,
): Promise<
  | { readonly ok: true; readonly workspace: string; readonly records: MergedWorkspaceSessionRecord[] }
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
  const state = ports.get();
  const scopeKey = resolveSessionWorkspaceKey(workspace);
  const liveSessions = (
    Array.isArray(state?.sessionsByWorkspace?.[scopeKey]) ? state.sessionsByWorkspace[scopeKey] : []
  ) as WorkspaceSessionLike[];
  const persistedSessions = (await listProjectSessions(workspace).catch(() => [])) as WorkspaceSessionLike[];

  const runtimeBySessionKey: Record<string, WorkspaceSessionRuntimeLike | undefined> = {
    ...(state?.runtimeBySessionKey || {}),
  };
  const foregroundSessionKey = resolveSessionRuntimeKey(
    resolveSessionWorkspaceKey(state?.currentWorkspace),
    state?.currentSessionId,
  );
  if (foregroundSessionKey) {
    runtimeBySessionKey[foregroundSessionKey] = {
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
  return { ok: true, workspace, records };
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
  const rawStatus = String(args.status || "all").trim().toLowerCase();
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
    currentSessionId: ports.context.runSessionId ?? null,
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
    const diskSession = await loadProjectSession(loaded.workspace, sessionId).catch(() => null);
    if (diskSession && typeof diskSession === "object") {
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
      if (fullDisk && typeof fullDisk === "object") {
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
  const targets = loaded.records.slice(0, limitSessions);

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
      if (fullDisk && typeof fullDisk === "object") {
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
    if (parsed.length === 0) {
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
    filterSessionIds,
    waitedMs: 0,
  });

  if (waitMs <= 0 || filterSessionIds.length === 0) {
    return { ok: true, ...snapshot };
  }

  const signatureFor = (snap: typeof snapshot) =>
    snap.sessions.map((entry) => `${entry.sessionId}:${entry.status}:${entry.currentTurnId || ""}`).join("|");
  const initialSig = signatureFor(snapshot);
  const initialRunningIds = new Set(
    snapshot.sessions.filter((entry) => entry.status === "running").map((entry) => entry.sessionId),
  );
  const isSatisfied = (snap: typeof snapshot): boolean => {
    if (initialRunningIds.size === 0) return true;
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
    const refreshed = await loadMergedWorkspaceSessions(ports);
    if (!refreshed.ok) return refreshed.errorResult;
    snapshot = buildWorkspaceSessionMonitorSnapshot({
      workspace: refreshed.workspace,
      sessions: refreshed.records,
      filterSessionIds,
      waitedMs: Math.max(0, ports.now() - startedAt),
    });
  }

  return { ok: true, ...snapshot };
}

async function handleCreateSkill(
  ports: RuntimeV2ExecutionPortsInput,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const name = String(args.name || "").trim();
  const description = String(args.description || "").trim();
  const content = String(args.content || "");
  const scope = args.scope === "global" ? "global" : "workspace";
  const mode = args.mode === "manual" ? "manual" : "auto";
  const overwrite = args.overwrite === true;
  const triggers = Array.isArray(args.triggers)
    ? args.triggers.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean)
    : undefined;

  const built = buildManagedSkillMarkdown({
    name,
    description,
    content,
    triggers,
    manualOnly: mode === "manual",
  });
  if (!built.ok) {
    return { ok: false, errorCode: built.errorCode, message: built.message };
  }

  const state = ports.get();
  const workspace = String(ports.context.runWorkspace || "").trim();

  if (scope === "global") {
    const existing = (Array.isArray(state?.skills) ? state.skills : []).find(
      (skill: { id?: string; name?: string; type?: string; isBuiltIn?: boolean }) =>
        skill?.type !== "package" &&
        !skill?.isBuiltIn &&
        String(skill?.name || "").trim().toLowerCase() === name.toLowerCase(),
    );
    if (existing && !overwrite) {
      return {
        ok: false,
        errorCode: "SKILL_ALREADY_EXISTS",
        message: `Global skill ${JSON.stringify(name)} already exists. Pass overwrite=true to replace it.`,
      };
    }
    if (existing) {
      state.updateSkill(existing.id, {
        name,
        desc: description,
        content: built.markdown,
        active: true,
        allowImplicitInvocation: mode === "auto",
      });
    } else {
      state.addSkill({
        name,
        desc: description,
        content: built.markdown,
        type: "instruction",
        allowImplicitInvocation: mode === "auto",
      });
    }
    await state.refreshInstructionAndHookState?.([], { workspace, projectToUi: true }).catch(() => null);
    return {
      ok: true,
      scope: "global",
      name,
      slug: built.slug,
      mode,
      overwritten: Boolean(existing),
      active: true,
    };
  }

  if (!workspace) {
    return {
      ok: false,
      errorCode: "WORKSPACE_REQUIRED",
      message: "Creating a workspace skill requires an open workspace, or pass scope='global'.",
    };
  }

  signal.throwIfAborted();
  let existed = false;
  try {
    await readFile(built.relativePath, workspace);
    existed = true;
  } catch {
    existed = false;
  }
  if (existed && !overwrite) {
    return {
      ok: false,
      errorCode: "SKILL_ALREADY_EXISTS",
      message: `Skill file ${built.relativePath} already exists. Pass overwrite=true to replace it.`,
    };
  }

  signal.throwIfAborted();
  await writeFile(built.relativePath, built.markdown, workspace);

  const normalizedRel = built.relativePath.replace(/\\/g, "/").toLowerCase();
  const normalizedWorkspace = workspace.replace(/\\/g, "/").replace(/\/+$/, "");
  const discovered = await discoverPersonalAgentSkills(workspace, ["codex", "claude", "gemini", "custom"]).catch(
    () => [],
  );
  const matched = discovered.find((entry) => {
    const entryNorm = String(entry?.entryPath || "").replace(/\\/g, "/").toLowerCase();
    return entryNorm === normalizedRel || entryNorm.endsWith(`/${normalizedRel}`);
  });
  const canonicalEntryPath = matched?.entryPath || `${normalizedWorkspace}/${built.relativePath}`;

  state.setExternalSkillSelection({
    entryPath: canonicalEntryPath,
    workspaceScope: workspace,
    mode,
  });

  const warning = isExternalSkillSourceEnabled(state?.externalSkillSources, "codex")
    ? undefined
    : "Skill file was written and registered under `.agents/skills`, but the Codex/Agents external skill source toggle is currently disabled; enable it in Skills settings for catalog auto-discovery.";

  await state.refreshInstructionAndHookState?.([], { workspace, projectToUi: true }).catch(() => null);

  return {
    ok: true,
    scope: "workspace",
    name,
    slug: built.slug,
    relativePath: built.relativePath,
    entryPath: canonicalEntryPath,
    mode,
    overwritten: existed,
    active: true,
    ...(warning ? { warning } : {}),
  };
}

export async function executeRuntimeV2MainSelfControlTool(
  ports: RuntimeV2ExecutionPortsInput,
  toolName: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  signal.throwIfAborted();
  switch (toolName) {
    case "list_workspace_sessions":
      return handleListWorkspaceSessions(ports, args);
    case "read_workspace_session":
      return handleReadWorkspaceSession(ports, args, signal);
    case "search_workspace_sessions":
      return handleSearchWorkspaceSessions(ports, args, signal);
    case "monitor_workspace_sessions":
      return handleMonitorWorkspaceSessions(ports, args, signal);
    case "create_skill":
      return handleCreateSkill(ports, args, signal);
    case "create_workspace_session":
      return ports.get().launchWorkspaceSessionTask({
        workspace: String(ports.context.runWorkspace || "").trim(),
        title: String(args.title || ""),
        prompt: String(args.prompt || ""),
        mode: args.mode === "execute" ? "execute" : "analyze",
        callerSessionKey: ports.context.runSessionKey,
      });
    case "send_workspace_session_message":
      return ports.get().launchWorkspaceSessionTask({
        workspace: String(ports.context.runWorkspace || "").trim(),
        sessionId: Number(args.session_id),
        prompt: String(args.prompt || ""),
        mode: args.mode === "execute" ? "execute" : "analyze",
        callerSessionKey: ports.context.runSessionKey,
      });
    case "cancel_workspace_session":
      return ports.get().cancelWorkspaceSessionTask({
        workspace: String(ports.context.runWorkspace || "").trim(),
        sessionId: Number(args.session_id),
        callerSessionKey: ports.context.runSessionKey,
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
