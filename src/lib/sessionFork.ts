import type { AgentMessage } from "./agentMessages";
import type { Lang } from "./appTypes";
import { mapLegacyNexusModeToMainMode, resolveSessionModeAffinity, type MainModeKey, type SessionModeAffinity } from "./mainModes";
import {
  DEFAULT_WEB_SEARCH_PROVIDER,
  normalizeSessionWebSearchSelection,
  normalizeWebSearchProvider,
} from "./networkRead";
import { createPlanLifecycleSessionEpoch, createPlanLifecycleState } from "./planLifecycle";
import {
  resolveSessionRuntimeKey,
  type SessionForkLineage,
  type SessionModelConfig,
} from "./sessionTypes";
import type { TaskBlock } from "./taskTypes";
import { MAIN_THREAD_EVENT_SCHEMA_VERSION } from "./turnEvents";
import {
  isConversationTurnRuntimeClosed,
  type ConversationTurn,
  type ConversationTurnStatus,
} from "./workflowModels";

const TERMINAL_FORKABLE_TURN_STATUSES = new Set<string>([
  "done",
  "completed",
  "completed_with_changes",
  "stopped_no_action",
  "stopped_no_output",
  "success",
  "partial",
  "blocked",
  "error",
  "canceled",
]);

const TRAILING_FORK_SUFFIX_RE = /\s*\((?:分支|Fork)(?:\s+\d+)?\)\s*$/i;

export interface NonForkableTurnIds {
  activeTurnIds: Set<string>;
  generatingTurnIds: Set<string>;
  pendingActionTurnIds: Set<string>;
  queuedTurnIds: Set<string>;
}

export interface ForkRuntimeLike {
  conversationTurns?: readonly ConversationTurn[];
  taskFlow?: readonly TaskBlock[];
  agentMessages?: readonly AgentMessage[];
  contextMemoryState?: unknown;
  contextMemoryStateByRuntimeKey?: Record<string, unknown> | null;
  providerCompatibilityByRuntimeKey?: Record<string, unknown> | null;
  selectedMainModeKey?: MainModeKey | string;
  sessionModeAffinity?: SessionModeAffinity;
  preferSubagents?: boolean;
  webSearchEnabled?: boolean;
  webSearchProvider?: unknown;
  webSearchSelection?: unknown;
  currentTurnId?: string | null;
  isGenerating?: boolean;
  agentStatus?: string;
  activeActionRequest?: { status?: string; turnId?: string | null } | null;
  workspaceTurnQueue?: {
    entries?: readonly { status?: string; turnId?: string | null; receipt?: { turnId?: string | null } | null }[];
  } | null;
  transcriptPartial?: boolean;
}

export interface ForkSourceSessionLike {
  id: number;
  title?: string;
  titleSource?: "default" | "local_seed" | "semantic" | "manual";
  modelConfig?: SessionModelConfig;
  activeSkills?: string[];
  sessionModeAffinity?: SessionModeAffinity;
  messages?: readonly TaskBlock[];
  runtimeSnapshot?: ForkRuntimeLike | null;
  storageStatus?: "ok" | "missing" | "temporary";
  transcriptPartial?: boolean;
  turnCount?: number;
  messageCount?: number;
}

export interface ForkedSessionResultOk {
  ok: true;
  session: {
    id: number;
    planLifecycleEpoch: string;
    forkedFrom: SessionForkLineage;
    title: string;
    titleSource: "manual";
    date: string;
    updatedAt: string;
    updatedAtMs: number;
    active: true;
    sessionModeAffinity: SessionModeAffinity;
    modelConfig?: SessionModelConfig;
    activeSkills?: string[];
    messages: TaskBlock[];
    runtimeSnapshot: Record<string, any>;
    storageRevision: 0;
    storageStatus: "temporary";
    recordingDisabled: boolean;
    transcriptPartial: false;
    transcriptLoadedTurns: number;
    transcriptTotalTurns: number;
    turnCount: number;
    messageCount: number;
  };
  sessionKey: string;
  keptTurnCount: number;
  sourceTurnNumber: number | null;
}

export type ForkedSessionResult =
  | ForkedSessionResultOk
  | {
      ok: false;
      reason: "no_completed_turns" | "target_turn_not_found" | "target_turn_not_completed";
    };

export interface BuildForkedSessionSnapshotInput {
  scopeKey: string;
  sourceSession: ForkSourceSessionLike;
  sourceTitle: string;
  sourceRuntime?: ForkRuntimeLike | null;
  existingSessions: readonly { id?: number; title?: string }[];
  language: Lang;
  sessionRecordingEnabled: boolean;
  targetTurnId?: string;
  nowMs?: number;
  sanitizeTaskBlocks?: (blocks: TaskBlock[]) => TaskBlock[];
}

function cloneJsonValue<T>(value: T): T {
  if (value === undefined || value === null) return value;
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

export function normalizeManualSessionTitle(rawTitle: string, maxLength = 80): string | null {
  const normalized = String(rawTitle || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!normalized) return null;
  return normalized.slice(0, maxLength).trim() || null;
}

export function collectNonForkableTurnIds(
  runtime?: ForkRuntimeLike | null,
): NonForkableTurnIds {
  const generatingTurnIds = new Set<string>();
  const pendingActionTurnIds = new Set<string>();
  const queuedTurnIds = new Set<string>();
  if (!runtime) {
    return {
      activeTurnIds: generatingTurnIds,
      generatingTurnIds,
      pendingActionTurnIds,
      queuedTurnIds,
    };
  }

  const currentTurnId = String(runtime.currentTurnId || "").trim();
  const isRuntimeGenerating =
    runtime.isGenerating === true ||
    runtime.agentStatus === "running";
  if (isRuntimeGenerating && currentTurnId) {
    generatingTurnIds.add(currentTurnId);
  } else if (runtime.agentStatus === "pending_review" && currentTurnId) {
    pendingActionTurnIds.add(currentTurnId);
  }
  const pendingRequestTurnId = runtime.activeActionRequest?.status === "pending"
    ? String(runtime.activeActionRequest.turnId || "").trim()
    : "";
  if (pendingRequestTurnId) {
    pendingActionTurnIds.add(pendingRequestTurnId);
  }

  const queueEntries = Array.isArray(runtime.workspaceTurnQueue?.entries)
    ? runtime.workspaceTurnQueue!.entries
    : [];
  for (const entry of queueEntries) {
    if (
      entry?.status === "persisting" ||
      entry?.status === "queued" ||
      entry?.status === "dispatching"
    ) {
      const turnId = String(entry.turnId || entry.receipt?.turnId || "").trim();
      if (turnId) queuedTurnIds.add(turnId);
    }
  }

  return {
    activeTurnIds: generatingTurnIds,
    generatingTurnIds,
    pendingActionTurnIds,
    queuedTurnIds,
  };
}

export function isForkableCompletedTurn(
  turn: ConversationTurn | null | undefined,
  options?: Partial<NonForkableTurnIds>,
): boolean {
  if (!turn || !turn.id) return false;
  if (turn.uiVisibility === "internal") return false;
  if (options?.generatingTurnIds?.has(turn.id)) return false;
  if (options?.activeTurnIds?.has(turn.id)) return false;
  if (options?.queuedTurnIds?.has(turn.id)) return false;
  if (turn.runtimeOutcome) {
    // A stale pending action request pointing at a terminally closed turn must
    // not block forking that completed turn.
    return isConversationTurnRuntimeClosed(turn.runtimeOutcome);
  }
  if (options?.pendingActionTurnIds?.has(turn.id)) return false;
  const status = String(turn.status || "").trim() as ConversationTurnStatus | string;
  return TERMINAL_FORKABLE_TURN_STATUSES.has(status);
}

export function hasForkableCompletedTurn(
  session: Partial<ForkSourceSessionLike> | null | undefined,
  runtime?: ForkRuntimeLike | null,
): boolean {
  if (!session) return false;
  const effectiveRuntime = runtime ?? session.runtimeSnapshot ?? null;
  const nonForkable = collectNonForkableTurnIds(effectiveRuntime);
  const runtimeTurns = Array.isArray(runtime?.conversationTurns) && runtime.conversationTurns.length > 0
    ? runtime.conversationTurns
    : Array.isArray(session.runtimeSnapshot?.conversationTurns)
      ? session.runtimeSnapshot!.conversationTurns
      : [];

  if (runtimeTurns.length > 0) {
    if (runtimeTurns.some((turn) => isForkableCompletedTurn(turn, nonForkable))) {
      return true;
    }
    return runtime?.transcriptPartial === true || session.transcriptPartial === true;
  }

  const loadedBlocks = Array.isArray(runtime?.taskFlow) && runtime.taskFlow.length > 0
    ? runtime.taskFlow
    : Array.isArray(session.runtimeSnapshot?.taskFlow) && session.runtimeSnapshot!.taskFlow.length > 0
      ? session.runtimeSnapshot!.taskFlow
      : Array.isArray(session.messages)
        ? session.messages
        : [];
  if (loadedBlocks.length > 0) {
    const isGenerating = runtime?.isGenerating === true || runtime?.agentStatus === "running";
    const nonStreamingBlocks = loadedBlocks.filter((block: any) => block && block.streaming !== true);
    if (nonStreamingBlocks.length === 0) return false;
    if (isGenerating && nonStreamingBlocks.every((block: any) => block.type === "user")) {
      return false;
    }
    return true;
  }

  if (session.storageStatus === "ok") {
    if (session.turnCount === undefined && session.messageCount === undefined) {
      return true;
    }
    return Number(session.turnCount || 0) > 0 || Number(session.messageCount || 0) > 0;
  }
  return false;
}

export function buildForkSessionTitle(
  sourceTitle: string,
  existingTitles: readonly string[],
  language: Lang,
): string {
  const fallback = language === "en" ? "New Conversation" : "新会话";
  const suffix = language === "en" ? "Fork" : "分支";
  let base = normalizeManualSessionTitle(sourceTitle, 80) || fallback;
  while (TRAILING_FORK_SUFFIX_RE.test(base)) {
    const stripped = base.replace(TRAILING_FORK_SUFFIX_RE, "").trim();
    if (!stripped) break;
    base = stripped;
  }
  const taken = new Set(
    existingTitles.map((title) => String(title || "").trim().toLowerCase()).filter(Boolean),
  );
  const firstCandidate = `${base} (${suffix})`;
  if (!taken.has(firstCandidate.toLowerCase())) {
    return firstCandidate;
  }
  let counter = 2;
  while (taken.has(`${base} (${suffix} ${counter})`.toLowerCase())) {
    counter += 1;
  }
  return `${base} (${suffix} ${counter})`;
}

export function allocateForkSessionId(
  existingSessions: readonly { id?: number }[],
  nowMs = Date.now(),
): number {
  let maxNext = Number.isFinite(nowMs) && nowMs > 0 ? Math.floor(nowMs) : Date.now();
  for (const session of existingSessions) {
    const numericId = Number(session?.id);
    if (Number.isSafeInteger(numericId) && numericId >= maxNext) {
      maxNext = numericId + 1;
    }
  }
  return maxNext;
}

function stripParentTurnCredentials(turn: ConversationTurn): ConversationTurn {
  const cloned = cloneJsonValue(turn);
  delete cloned.planDraft;
  delete cloned.sourcePlanDraft;
  delete cloned.approvedPlanContinuation;
  delete cloned.planDocument;
  delete cloned.pendingOperationProposal;
  delete cloned.clientSubmissionId;
  delete cloned.workspaceInstructionReceiptId;
  return cloned;
}

function sanitizeForkedBlock(block: TaskBlock): TaskBlock | null {
  if (!block || (block as any).streaming === true) return null;
  const cloned = cloneJsonValue(block) as any;
  delete cloned.streaming;
  if (cloned.type === "agent") {
    delete cloned.choiceRequest;
    if (Array.isArray(cloned.options) && cloned.options.length > 0) {
      delete cloned.options;
      cloned.archivedAfterChoice = true;
    }
  }
  return cloned as TaskBlock;
}

function extractLegacyAssistantText(blocks: readonly TaskBlock[]): string {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i] as any;
    if (!block || block.type !== "agent" || block.hiddenProcess) continue;
    if (block.visibility === "user_progress" || block.visibility === "hidden_process") continue;
    const content = String(block.content || "").trim();
    if (content) return content;
  }
  return "";
}

function buildForkedAgentMessages(
  keptTurns: readonly ConversationTurn[],
  keptBlocks: readonly TaskBlock[],
): AgentMessage[] {
  const messages: AgentMessage[] = [];
  if (keptTurns.length > 0) {
    const blocksByTurn = new Map<string, TaskBlock[]>();
    for (const block of keptBlocks) {
      if (!block?.turnId) continue;
      const list = blocksByTurn.get(block.turnId) || [];
      list.push(block);
      blocksByTurn.set(block.turnId, list);
    }
    for (const turn of keptTurns) {
      const userPrompt = String(turn.userPrompt || "").trim();
      if (userPrompt) {
        messages.push({ role: "user", content: userPrompt });
      }
      const turnBlocks = blocksByTurn.get(turn.id) || [];
      const assistant = String(
        turn.durableContext?.finalAssistantAnswer ||
        turn.summary ||
        extractLegacyAssistantText(turnBlocks) ||
        "",
      ).trim();
      if (assistant) {
        messages.push({ role: "assistant", content: assistant });
      }
    }
    return messages;
  }

  for (const block of keptBlocks) {
    const anyBlock = block as any;
    if (anyBlock?.type === "user") {
      const content = String(anyBlock.content || "").trim();
      if (content) messages.push({ role: "user", content });
    } else if (
      anyBlock?.type === "agent" &&
      !anyBlock.hiddenProcess &&
      anyBlock.visibility !== "user_progress" &&
      anyBlock.visibility !== "hidden_process"
    ) {
      const content = String(anyBlock.content || "").trim();
      if (content) messages.push({ role: "assistant", content });
    }
  }
  return messages;
}

export function buildForkedSessionSnapshot(
  input: BuildForkedSessionSnapshotInput,
): ForkedSessionResult {
  const now = input.nowMs ?? Date.now();
  const iso = new Date(now).toISOString();
  const sourceRuntime = input.sourceRuntime ?? input.sourceSession.runtimeSnapshot ?? null;
  const nonForkable = collectNonForkableTurnIds(sourceRuntime);
  const sourceTurns = Array.isArray(sourceRuntime?.conversationTurns)
    ? sourceRuntime!.conversationTurns
    : Array.isArray(input.sourceSession.runtimeSnapshot?.conversationTurns)
      ? input.sourceSession.runtimeSnapshot!.conversationTurns
      : [];
  const sourceBlocks = Array.isArray(sourceRuntime?.taskFlow) && sourceRuntime!.taskFlow.length > 0
    ? sourceRuntime!.taskFlow
    : Array.isArray(input.sourceSession.runtimeSnapshot?.taskFlow) && input.sourceSession.runtimeSnapshot!.taskFlow.length > 0
      ? input.sourceSession.runtimeSnapshot!.taskFlow
      : Array.isArray(input.sourceSession.messages)
        ? input.sourceSession.messages
        : [];

  let keptTurnsRaw: ConversationTurn[] = [];
  let sourceTurnId: string | null = null;
  let sourceTurnNumber: number | null = null;
  let isLegacyFallback = false;

  if (input.targetTurnId) {
    const targetIndex = sourceTurns.findIndex((turn) => turn?.id === input.targetTurnId);
    if (targetIndex < 0) {
      return { ok: false, reason: "target_turn_not_found" };
    }
    if (!isForkableCompletedTurn(sourceTurns[targetIndex], nonForkable)) {
      return { ok: false, reason: "target_turn_not_completed" };
    }
    keptTurnsRaw = sourceTurns
      .slice(0, targetIndex + 1)
      .filter((turn) => isForkableCompletedTurn(turn, nonForkable));
    sourceTurnId = input.targetTurnId;
    sourceTurnNumber = keptTurnsRaw.length;
  } else if (sourceTurns.length > 0) {
    let lastCompletedIndex = -1;
    for (let i = sourceTurns.length - 1; i >= 0; i -= 1) {
      if (isForkableCompletedTurn(sourceTurns[i], nonForkable)) {
        lastCompletedIndex = i;
        break;
      }
    }
    if (lastCompletedIndex < 0) {
      return { ok: false, reason: "no_completed_turns" };
    }
    keptTurnsRaw = sourceTurns
      .slice(0, lastCompletedIndex + 1)
      .filter((turn) => isForkableCompletedTurn(turn, nonForkable));
    const skippedTrailing = lastCompletedIndex < sourceTurns.length - 1;
    if (skippedTrailing && keptTurnsRaw.length > 0) {
      sourceTurnId = keptTurnsRaw[keptTurnsRaw.length - 1].id;
      sourceTurnNumber = keptTurnsRaw.length;
    }
  } else if (sourceBlocks.length > 0) {
    isLegacyFallback = true;
  } else {
    return { ok: false, reason: "no_completed_turns" };
  }

  let keptTaskFlow: TaskBlock[];
  let keptTurns: ConversationTurn[];
  if (isLegacyFallback) {
    keptTurns = [];
    keptTaskFlow = sourceBlocks
      .map((block) => sanitizeForkedBlock(block))
      .filter((block): block is TaskBlock => block !== null);
    if (keptTaskFlow.length === 0) {
      return { ok: false, reason: "no_completed_turns" };
    }
  } else {
    const keptTurnIds = new Set(keptTurnsRaw.map((turn) => turn.id));
    const keptBlockIds = new Set<number>();
    for (const turn of keptTurnsRaw) {
      for (const blockId of Array.isArray(turn.blockIds) ? turn.blockIds : []) {
        if (typeof blockId === "number") keptBlockIds.add(blockId);
      }
    }
    const droppedTurnIds = new Set(
      sourceTurns
        .filter((turn) => turn?.id && !keptTurnIds.has(turn.id))
        .map((turn) => turn.id),
    );
    keptTaskFlow = sourceBlocks
      .filter((block) => {
        if (!block) return false;
        const turnId = String(block.turnId || "").trim();
        if (turnId) return keptTurnIds.has(turnId);
        return keptBlockIds.has(block.id) && !droppedTurnIds.has(turnId);
      })
      .map((block) => sanitizeForkedBlock(block))
      .filter((block): block is TaskBlock => block !== null);

    const actualBlockIdsByTurn = new Map<string, number[]>();
    for (const block of keptTaskFlow) {
      if (!block.turnId) continue;
      const list = actualBlockIdsByTurn.get(block.turnId) || [];
      list.push(block.id);
      actualBlockIdsByTurn.set(block.turnId, list);
    }
    keptTurns = keptTurnsRaw.map((turn) => {
      const sanitized = stripParentTurnCredentials(turn);
      const matchingBlockIds = actualBlockIdsByTurn.get(sanitized.id);
      return {
        ...sanitized,
        blockIds: matchingBlockIds ? matchingBlockIds : [],
      };
    });
  }

  const sanitizedTaskFlow = input.sanitizeTaskBlocks
    ? input.sanitizeTaskBlocks(keptTaskFlow)
    : keptTaskFlow;
  const agentMessages = buildForkedAgentMessages(keptTurns, sanitizedTaskFlow);
  const wasTruncated =
    !isLegacyFallback &&
    (keptTurns.length < sourceTurns.length ||
      nonForkable.generatingTurnIds.size > 0 ||
      nonForkable.pendingActionTurnIds.size > 0 ||
      nonForkable.queuedTurnIds.size > 0);

  const id = allocateForkSessionId(input.existingSessions, now);
  const planLifecycleEpoch = createPlanLifecycleSessionEpoch(now);
  const sessionKey = resolveSessionRuntimeKey(input.scopeKey, id)!;
  const existingTitles = input.existingSessions.map((session) => String(session?.title || ""));
  const fallbackSourceTitle = input.language === "en" ? "New Conversation" : "新会话";
  const cleanSourceTitle = normalizeManualSessionTitle(input.sourceTitle, 80) || fallbackSourceTitle;
  const title = buildForkSessionTitle(cleanSourceTitle, existingTitles, input.language);
  const selectedMainModeKey = mapLegacyNexusModeToMainMode(sourceRuntime?.selectedMainModeKey);
  const sessionModeAffinity = resolveSessionModeAffinity(
    {
      sessionModeAffinity: sourceRuntime?.sessionModeAffinity ?? input.sourceSession.sessionModeAffinity,
    },
    selectedMainModeKey,
  );
  const webSearchProvider = sourceRuntime?.webSearchProvider !== undefined
    ? normalizeWebSearchProvider(sourceRuntime.webSearchProvider)
    : DEFAULT_WEB_SEARCH_PROVIDER;
  const webSearchSelection = normalizeSessionWebSearchSelection(
    sourceRuntime?.webSearchSelection,
    sourceRuntime?.webSearchSelection === undefined ? sourceRuntime?.webSearchProvider : undefined,
  );

  const runtimeSnapshot: Record<string, any> = {
    runtimeEventSchemaVersion: MAIN_THREAD_EVENT_SCHEMA_VERSION,
    runtimeEvents: [],
    harnessRunMarker: null,
    activeActionRequest: null,
    rulesDraftReview: null,
    turnRuntimeCheckpoints: {},
    runtimeV2Checkpoints: {},
    runtimeV2EmergencyTerminalEnvelopes: {},
    subagentClosureReceiptLedger: null,
    taskFlow: sanitizedTaskFlow,
    agentMessages,
    contextMemoryState: wasTruncated ? null : cloneJsonValue(sourceRuntime?.contextMemoryState ?? null),
    contextMemoryStateByRuntimeKey: wasTruncated
      ? {}
      : cloneJsonValue(sourceRuntime?.contextMemoryStateByRuntimeKey ?? {}),
    providerCompatibilityByRuntimeKey: cloneJsonValue(
      sourceRuntime?.providerCompatibilityByRuntimeKey ?? {},
    ),
    conversationTurns: keptTurns,
    currentTurnId: keptTurns[keptTurns.length - 1]?.id ?? null,
    selectedMainModeKey,
    sessionModeAffinity,
    planArtifacts: [],
    planTasks: [],
    planExecutionEvidenceLedger: [],
    planExecutionEvidenceCount: 0,
    planAutoResumeCount: 0,
    planExecutionProgressSnapshot: null,
    planLifecycle: createPlanLifecycleState({
      sessionKey,
      sessionEpoch: planLifecycleEpoch,
      updatedAt: now,
    }),
    planStage: "idle",
    isPlanApproved: false,
    planApprovalChoice: null,
    pendingPlanApprovalHandoff: null,
    planApprovalExecutionStartedForTurnId: null,
    clearedPlanTurnId: null,
    showPlanPanel: false,
    showDiff: false,
    showTerminal: false,
    showFilePanel: false,
    rightPanelTab: "plan",
    selectedDiffTaskId: null,
    transcriptPartial: false,
    transcriptLoadedTurns: keptTurns.length,
    transcriptTotalTurns: keptTurns.length,
    autoApproveTools: false,
    autoApproveToolScopes: [],
    preferSubagents: sourceRuntime?.preferSubagents === true,
    webSearchEnabled: sourceRuntime?.webSearchEnabled === true,
    webSearchProvider,
    webSearchSelection,
    approvedShellPermissionRules: [],
    queuedUserMessage: null,
    activeGuidance: null,
    workspaceTurnQueue: null,
    workspaceInstructionLedger: [],
  };

  return {
    ok: true,
    sessionKey,
    keptTurnCount: keptTurns.length,
    sourceTurnNumber,
    session: {
      id,
      planLifecycleEpoch,
      forkedFrom: {
        sourceSessionId: input.sourceSession.id,
        sourceTitle: cleanSourceTitle,
        sourceTurnId,
        sourceTurnNumber,
        forkedAt: now,
      },
      title,
      titleSource: "manual",
      date: iso,
      updatedAt: iso,
      updatedAtMs: now,
      active: true,
      sessionModeAffinity,
      ...(input.sourceSession.modelConfig
        ? { modelConfig: cloneJsonValue(input.sourceSession.modelConfig) }
        : {}),
      ...(Array.isArray(input.sourceSession.activeSkills)
        ? { activeSkills: [...input.sourceSession.activeSkills] }
        : {}),
      messages: sanitizedTaskFlow,
      runtimeSnapshot,
      storageRevision: 0,
      storageStatus: "temporary",
      recordingDisabled: !input.sessionRecordingEnabled,
      transcriptPartial: false,
      transcriptLoadedTurns: keptTurns.length,
      transcriptTotalTurns: keptTurns.length,
      turnCount: keptTurns.length,
      messageCount: sanitizedTaskFlow.length,
    },
  };
}
