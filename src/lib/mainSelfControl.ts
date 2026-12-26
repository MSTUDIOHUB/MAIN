import { sameMainSessionRun, type MainOperationReceipt } from "./mainOperations";
import type { TurnAggregateV1 } from "./runtime-v2/aggregate";
import { redactPendingReviewSecrets, redactTerminalCredentials } from "./terminalCredentials";
import { normalizeRuntimeV2Checkpoint } from "./runtime-v2/checkpoint";
import { sha256Hex } from "./sha256";
import { resolveSessionRuntimeKey } from "./sessionTypes";
import type { TaskBlock } from "./taskTypes";
import type { ConversationTurn } from "./workflowModels";

export const MAX_SELF_CREATED_SKILL_CHARS = 64_000;
export const MAX_CONCURRENT_MANAGED_WORKSPACE_SESSIONS = 6;
export const MAX_MONITOR_WAIT_MS = 30_000;
export const DEFAULT_MONITOR_POLL_MS = 250;

export type ManagedSkillScope = "workspace" | "global";
export type ManagedSkillMode = "auto" | "manual";
export type WorkspaceSessionLiveStatus = "running" | "awaiting_approval" | "error" | "idle";

export interface WorkspaceSessionRuntimeLike {
  readonly runtimeV2Checkpoints?: Readonly<Record<string, import("./runtime-v2/checkpoint").RuntimeV2CheckpointV4 | import("./runtime-v2/checkpoint").RuntimeV2PersistedCheckpointV5>>;
  readonly planLifecycle?: { readonly sessionKey: string; readonly sessionEpoch: string };
  readonly currentTurnId?: string | null;
  readonly agentStatus?: string;
  readonly isGenerating?: boolean;
  readonly elapsedTime?: number;
  readonly activeActionRequest?: {
    readonly kind?: string;
    readonly status?: string;
    readonly toolName?: string;
    readonly target?: string;
    readonly title?: string;
  } | null;
  readonly taskFlow?: readonly TaskBlock[];
  readonly conversationTurns?: readonly ConversationTurn[];
  readonly agentMessages?: readonly {
    readonly role?: string;
    readonly content?: unknown;
    readonly runtimeTurnId?: string;
  }[];
}

export interface WorkspaceSessionLike {
  readonly planLifecycleEpoch?: string;
  readonly storageStatus?: string;
  readonly storageRevision?: number;
  readonly lastResultKind?: string;
  readonly id: number | string;
  readonly title?: string;
  readonly date?: string;
  readonly updatedAt?: string;
  readonly updatedAtMs?: number;
  readonly active?: boolean;
  readonly managedByParentSessionKey?: string | null;
  readonly turnCount?: number;
  readonly messageCount?: number;
  readonly messages?: readonly TaskBlock[];
  readonly runtimeSnapshot?: WorkspaceSessionRuntimeLike | null;
}

export interface MergedWorkspaceSessionRecord {
  readonly sessionId: number;
  readonly sessionKey: string | null;
  readonly title: string;
  readonly isCurrent: boolean;
  readonly managedByParentSessionKey: string | null;
  readonly updatedAt: string;
  readonly updatedAtMs: number;
  readonly turnCount: number;
  readonly messageCount: number;
  readonly status: WorkspaceSessionLiveStatus;
  readonly runtime: WorkspaceSessionRuntimeLike;
  readonly session: WorkspaceSessionLike;
}

interface SessionRunDetails {
  readonly storageRevision?: number;
  readonly sessionEpoch?: string;
  readonly turnId?: string;
  readonly runId?: string;
  readonly attemptId?: string;
  readonly resultKind?: string;
}

export interface WorkspaceSessionSummaryItem extends SessionRunDetails {
  readonly sessionId: number;
  readonly title: string;
  readonly isCurrent: boolean;
  readonly managedByParentSessionKey: string | null;
  readonly status: WorkspaceSessionLiveStatus;
  readonly activeTurnId: string | null;
  readonly pendingApproval: {
    readonly toolName: string;
    readonly target: string;
  } | null;
  readonly turnCount: number;
  readonly messageCount: number;
  readonly updatedAt: string;
  readonly lastPromptPreview: string;
  readonly lastAnswerPreview: string;
}

export interface WorkspaceSessionToolSummary {
  readonly name: string;
  readonly target: string;
  readonly status: string;
}

export interface WorkspaceSessionTurnDigest {
  readonly index: number;
  readonly turnId: string;
  readonly title: string;
  readonly status: string;
  readonly createdAt: number;
  readonly userPrompt: string;
  readonly assistantAnswer: string;
  readonly summary: string;
  readonly tools?: readonly WorkspaceSessionToolSummary[];
}

export interface WorkspaceSessionSearchMatch {
  readonly sessionId: number;
  readonly sessionTitle: string;
  readonly isCurrent: boolean;
  readonly status: WorkspaceSessionLiveStatus;
  readonly turnId: string;
  readonly turnIndex: number;
  readonly turnTitle: string;
  readonly createdAt: number;
  readonly score: number;
  readonly userPromptExcerpt: string;
  readonly assistantAnswerExcerpt: string;
}

export interface WorkspaceSessionMonitorEntry extends SessionRunDetails {
  readonly lastCommand?: { readonly status: string; readonly receipt: string };
  readonly sessionId: number;
  readonly title: string;
  readonly isCurrent: boolean;
  readonly managedByParentSessionKey: string | null;
  readonly status: WorkspaceSessionLiveStatus;
  readonly currentTurnId: string | null;
  readonly elapsedSeconds: number;
  readonly latestTool: WorkspaceSessionToolSummary | null;
  readonly pendingApproval: {
    readonly toolName: string;
    readonly target: string;
  } | null;
  readonly lastAnswerExcerpt: string;
  readonly error: string | null;
}

function compactWhitespace(value: unknown, maxChars: number): string {
  const normalized = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function boundedText(value: unknown, maxChars: number): string {
  const text = String(value ?? "").trim();
  if (!text) return "";
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 16)).trimEnd()}\n...[truncated]`;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
      ? String((part as { text?: unknown }).text)
      : ""))
    .filter(Boolean)
    .join("\n");
}

function stripOuterFrontmatter(raw: string): string {
  const text = String(raw || "");
  if (!/^\uFEFF?---\r?\n/.test(text)) return text.trim();
  const match = text.match(/^\uFEFF?---\r?\n[\s\S]*?^---[\t ]*(?:\r?\n|$)/m);
  if (!match) return text.trim();
  return text.slice(match[0].length).trim();
}

export function slugifySkillName(name: string): string {
  const raw = String(name || "").trim();
  if (!raw || raw === "." || raw === ".." || /[\\/]/.test(raw) || /(?:^|[\\/])\.system(?:[\\/]|$)/i.test(raw)) {
    return "";
  }
  const ascii = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 64);
  if (ascii === "system" && raw.startsWith(".")) return "";
  if (ascii) return ascii;
  return `skill-${sha256Hex(raw).slice(0, 8)}`;
}

export function buildManagedSkillMarkdown(input: {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly triggers?: readonly string[];
  readonly manualOnly?: boolean;
}):
  | { readonly ok: true; readonly slug: string; readonly relativePath: string; readonly markdown: string }
  | { readonly ok: false; readonly errorCode: string; readonly message: string } {
  const cleanName = String(input.name || "").trim();
  const cleanDesc = String(input.description || "").trim();
  if (!cleanName) {
    return { ok: false, errorCode: "INVALID_SKILL_NAME", message: "Skill name is required." };
  }
  if (cleanName.includes("..") || /[\\/]/.test(cleanName) || /(?:^|[\\/])\.system(?:[\\/]|$)/i.test(cleanName)) {
    return {
      ok: false,
      errorCode: "INVALID_SKILL_NAME",
      message: "Skill name must not contain path separators, '..', or '.system'.",
    };
  }
  const slug = slugifySkillName(cleanName);
  if (!slug || slug.startsWith(".")) {
    return {
      ok: false,
      errorCode: "INVALID_SKILL_NAME",
      message: `Skill name ${JSON.stringify(cleanName)} could not produce a safe slug.`,
    };
  }
  if (!cleanDesc) {
    return { ok: false, errorCode: "INVALID_SKILL_DESCRIPTION", message: "Skill description is required." };
  }
  const cleanBody = stripOuterFrontmatter(String(input.content || ""));
  if (!cleanBody) {
    return { ok: false, errorCode: "INVALID_SKILL_CONTENT", message: "Skill content body is required." };
  }
  const cleanTriggers = [...new Set(
    (input.triggers || []).map((item) => String(item || "").trim()).filter(Boolean),
  )];
  const frontmatter = [
    "---",
    `name: ${JSON.stringify(cleanName)}`,
    `description: ${JSON.stringify(cleanDesc)}`,
    ...(cleanTriggers.length > 0
      ? ["triggers:", ...cleanTriggers.map((trigger) => `  - ${JSON.stringify(trigger)}`)]
      : []),
    ...(input.manualOnly ? ["disable-model-invocation: true"] : []),
    "---",
    "",
  ].join("\n");
  const markdown = `${frontmatter}${cleanBody}\n`;
  if (markdown.length > MAX_SELF_CREATED_SKILL_CHARS) {
    return {
      ok: false,
      errorCode: "SKILL_CONTENT_TOO_LARGE",
      message: `Generated SKILL.md exceeds ${MAX_SELF_CREATED_SKILL_CHARS} characters.`,
    };
  }
  return {
    ok: true,
    slug,
    relativePath: `.agents/skills/${slug}/SKILL.md`,
    markdown,
  };
}

function resolveSessionTimestampMs(session: WorkspaceSessionLike): number {
  const updatedAtMs = Number(session.updatedAtMs);
  if (Number.isFinite(updatedAtMs) && updatedAtMs > 0) return updatedAtMs;
  for (const rawDate of [session.updatedAt, session.date]) {
    const parsed = rawDate ? Date.parse(rawDate) : Number.NaN;
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const numericId = Number(session.id);
  return Number.isFinite(numericId) && numericId > 0 ? numericId : 0;
}

export function resolveWorkspaceSessionStatus(
  session: WorkspaceSessionLike,
  runtime?: WorkspaceSessionRuntimeLike | null,
): WorkspaceSessionLiveStatus {
  const effective = runtime ?? session.runtimeSnapshot ?? {};
  if (
    effective.activeActionRequest?.status === "pending" ||
    effective.agentStatus === "pending_review"
  ) {
    return "awaiting_approval";
  }
  if (effective.isGenerating === true || effective.agentStatus === "running") {
    return "running";
  }
  const turns = Array.isArray(effective.conversationTurns) ? effective.conversationTurns : [];
  const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  if (effective.agentStatus === "error" || latestTurn?.status === "error" ||
      (latestTurn?.runtimeOutcome?.resultKind ?? session.lastResultKind) === "error") {
    return "error";
  }
  return "idle";
}

function mergeRuntimeLike(
  base?: WorkspaceSessionRuntimeLike | null,
  overlay?: WorkspaceSessionRuntimeLike | null,
): WorkspaceSessionRuntimeLike {
  if (!base) return overlay || {};
  if (!overlay) return base;
  const overlayTaskFlow = Array.isArray(overlay.taskFlow) && overlay.taskFlow.length > 0
    ? overlay.taskFlow
    : base.taskFlow;
  const overlayTurns = Array.isArray(overlay.conversationTurns) && overlay.conversationTurns.length > 0
    ? overlay.conversationTurns
    : base.conversationTurns;
  const overlayMessages = Array.isArray(overlay.agentMessages) && overlay.agentMessages.length > 0
    ? overlay.agentMessages
    : base.agentMessages;
  return {
    ...base,
    ...overlay,
    ...(overlayTaskFlow ? { taskFlow: overlayTaskFlow } : {}),
    ...(overlayTurns ? { conversationTurns: overlayTurns } : {}),
    ...(overlayMessages ? { agentMessages: overlayMessages } : {}),
  };
}

export function mergeWorkspaceSessionSources(input: {
  readonly workspace: string;
  readonly currentSessionId?: number | null;
  readonly liveSessions: readonly WorkspaceSessionLike[];
  readonly persistedSessions: readonly WorkspaceSessionLike[];
  readonly runtimeBySessionKey: Readonly<Record<string, WorkspaceSessionRuntimeLike | undefined>>;
  readonly activeRuntime?: WorkspaceSessionRuntimeLike | null;
}): MergedWorkspaceSessionRecord[] {
  const byId = new Map<number, { live?: WorkspaceSessionLike; persisted?: WorkspaceSessionLike }>();
  const addRecord = (record: WorkspaceSessionLike, kind: "live" | "persisted") => {
    const id = Number(record?.id);
    if (!Number.isSafeInteger(id) || id <= 0 || record.storageStatus === "missing") return;
    const entry = byId.get(id) || {};
    entry[kind] = record;
    byId.set(id, entry);
  };
  for (const session of input.persistedSessions || []) addRecord(session, "persisted");
  for (const session of input.liveSessions || []) addRecord(session, "live");

  const merged: MergedWorkspaceSessionRecord[] = [];
  for (const [sessionId, pair] of byId.entries()) {
    const live = pair.live;
    const persisted = pair.persisted;
    const primary = live || persisted!;
    const isCurrent = input.currentSessionId != null && Number(input.currentSessionId) === sessionId;
    const sessionKey = resolveSessionRuntimeKey(input.workspace, sessionId);
    const keyedRuntime = sessionKey ? input.runtimeBySessionKey?.[sessionKey] : undefined;
    let runtime = mergeRuntimeLike(
      live?.planLifecycleEpoch && live.planLifecycleEpoch !== persisted?.planLifecycleEpoch
        ? null : persisted?.runtimeSnapshot,
      mergeRuntimeLike(live?.runtimeSnapshot, keyedRuntime),
    );
    if (isCurrent && input.activeRuntime) {
      runtime = mergeRuntimeLike(runtime, input.activeRuntime);
    }
    const baseMessages = live?.messages?.length
      ? live.messages
      : persisted?.messages?.length
        ? persisted.messages
        : [];
    if ((!runtime.taskFlow || runtime.taskFlow.length === 0) && baseMessages.length > 0) {
      runtime = { ...runtime, taskFlow: baseMessages };
    }
    const turnCount = Math.max(
      Number(primary.turnCount) || 0,
      Number(persisted?.turnCount) || 0,
      Array.isArray(runtime.conversationTurns) ? runtime.conversationTurns.length : 0,
    );
    const messageCount = Math.max(
      Number(primary.messageCount) || 0,
      Number(persisted?.messageCount) || 0,
      Array.isArray(runtime.taskFlow) ? runtime.taskFlow.length : 0,
    );
    const updatedAtMs = Math.max(
      live ? resolveSessionTimestampMs(live) : 0,
      persisted ? resolveSessionTimestampMs(persisted) : 0,
    );
    const updatedAt = new Date(updatedAtMs || sessionId).toISOString();
    merged.push({
      sessionId,
      sessionKey,
      title: String(live?.title || persisted?.title || `Session ${sessionId}`).trim(),
      isCurrent,
      managedByParentSessionKey: live?.managedByParentSessionKey ?? persisted?.managedByParentSessionKey ?? null,
      updatedAt,
      updatedAtMs,
      turnCount,
      messageCount,
      status: resolveWorkspaceSessionStatus(primary, runtime),
      runtime,
      session: {
        ...(persisted || {}),
        ...(live || {}),
        id: sessionId,
      },
    });
  }

  return merged.sort((left, right) => right.updatedAtMs - left.updatedAtMs || right.sessionId - left.sessionId);
}

function findFinalAssistantAnswer(
  turn: ConversationTurn,
  taskFlow: readonly TaskBlock[],
  agentMessages: WorkspaceSessionRuntimeLike["agentMessages"],
): string {
  const durable = String(turn.durableContext?.finalAssistantAnswer || "").trim();
  if (durable) return durable;

  const turnBlocks = taskFlow.filter((block) => block.turnId === turn.id);
  const finalAgentBlock = [...turnBlocks]
    .reverse()
    .find((block): block is Extract<TaskBlock, { type: "agent" }> =>
      block.type === "agent" && block.visibility === "assistant_final" && !!String(block.content || "").trim(),
    );
  if (finalAgentBlock) return finalAgentBlock.content.trim();

  const fallbackAgentBlock = [...turnBlocks]
    .reverse()
    .find((block): block is Extract<TaskBlock, { type: "agent" }> =>
      block.type === "agent" &&
      block.visibility !== "hidden_process" &&
      !block.hiddenProcess &&
      !!String(block.content || "").trim(),
    );
  if (fallbackAgentBlock) return fallbackAgentBlock.content.trim();

  const runtimeMsg = [...(agentMessages || [])]
    .reverse()
    .find((msg) => msg.role === "assistant" && msg.runtimeTurnId === turn.id && !!messageText(msg.content).trim());
  if (runtimeMsg) return messageText(runtimeMsg.content).trim();

  return String(turn.summary || turn.runtimeOutcome?.reason || "").trim();
}

// A summary of another conversation is not proof of a delegated command.
// Forward a bounded, sanitized native observation only to its requesting
// parent, after the exact admitted worker has settled. The child answer is
// retained separately, and this preview never creates completion credit.
export function delegatedCommandReceipt(aggregate: TurnAggregateV1, sessionId: number,
    expected: readonly MainOperationReceipt[]): WorkspaceSessionMonitorEntry["lastCommand"] {
  const run = aggregate.run;
  if (!run?.terminalOutcome || !expected.some(receipt => receipt.mode === "execute" &&
      sameMainSessionRun({ sessionId, ...run.identity }, receipt))) return;
  const commands = new Set<string>();
  let last: Extract<(typeof aggregate.events)[number], { type: "tool.completed" }> | undefined;
  for (const event of aggregate.events) {
    if (!("run" in event) || event.run.runId !== run.identity.runId ||
        event.run.attemptId !== run.identity.attemptId || event.run.turnId !== run.identity.turnId ||
        event.run.sessionEpoch !== run.identity.sessionEpoch || event.run.sessionKey !== run.identity.sessionKey) continue;
    if (event.type === "command.scheduled" && event.command.kind === "execute_tool" &&
        event.command.payload.toolName === "run_command") commands.add(event.command.idempotencyKey);
    if (event.type === "tool.completed" && commands.has(event.idempotencyKey) &&
        event.receiptOrigin !== "replayed" && event.status !== "blocked") last = event;
  }
  if (!last?.modelContent || !last.evidence.some(e => e.kind === "tool")) return;
  return { status: last.status, receipt: boundedText(redactPendingReviewSecrets(redactTerminalCredentials(last.modelContent)), 1200) };
}

function sessionRunDetails(record: MergedWorkspaceSessionRecord, expected?: readonly MainOperationReceipt[]) {
  const runtime = record.runtime;
  const turns = runtime.conversationTurns ?? [];
  const latest = turns[turns.length - 1];
  const turnId = runtime.currentTurnId ?? latest?.id;
  const sessionEpoch = runtime.planLifecycle?.sessionEpoch ?? record.session.planLifecycleEpoch;
  // The durable representation only stores events. Resolve the same verified
  // identity that admission and cancellation use, including after reload.
  const aggregate = turnId && record.sessionKey && sessionEpoch ? normalizeRuntimeV2Checkpoint(
    runtime.runtimeV2Checkpoints?.[turnId], { sessionKey: record.sessionKey, sessionEpoch, turnId },
  )?.aggregate : undefined;
  const checkpoint = aggregate?.run;
  const run = checkpoint?.identity;
  const lastCommand = expected?.length && aggregate ? delegatedCommandReceipt(aggregate, record.sessionId, expected) : undefined;
  return {
    sessionEpoch,
    storageRevision: record.session.storageRevision ?? (record.session.storageStatus === "temporary" ? 0 : undefined),
    ...(run ? { turnId, runId: run.runId, attemptId: run.attemptId } : {}),
    ...(lastCommand && { lastCommand }),
    // Never attach a previous turn's summary to a newly admitted run.
    // A persisted terminal event binds the result to this specific attempt.
    resultKind: run ? checkpoint.terminalOutcome?.resultKind :
      (latest && turnId === latest.id ? latest.runtimeOutcome?.resultKind : undefined) ??
      (record.status === "idle" || record.status === "error" ? record.session.lastResultKind : undefined),
  };
}

export function summarizeWorkspaceSessionItem(
  record: MergedWorkspaceSessionRecord,
): WorkspaceSessionSummaryItem {
  const turns = Array.isArray(record.runtime.conversationTurns)
    ? record.runtime.conversationTurns
    : [];
  const taskFlow = Array.isArray(record.runtime.taskFlow) ? record.runtime.taskFlow : [];
  const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const fallbackUser = [...taskFlow]
    .reverse()
    .find((block): block is Extract<TaskBlock, { type: "user" }> => block.type === "user");
  const fallbackAgent = [...taskFlow]
    .reverse()
    .find((block): block is Extract<TaskBlock, { type: "agent" }> =>
      block.type === "agent" && block.visibility === "assistant_final",
    );
  const pendingReq = record.runtime.activeActionRequest?.status === "pending"
    ? record.runtime.activeActionRequest
    : null;
  return {
    ...sessionRunDetails(record),
    sessionId: record.sessionId,
    title: record.title,
    isCurrent: record.isCurrent,
    managedByParentSessionKey: record.managedByParentSessionKey,
    status: record.status,
    activeTurnId: record.runtime.currentTurnId ? String(record.runtime.currentTurnId) : null,
    pendingApproval: pendingReq
      ? {
          toolName: String(pendingReq.toolName || pendingReq.kind || "approval"),
          target: compactWhitespace(pendingReq.target || pendingReq.title || "", 140),
        }
      : null,
    turnCount: record.turnCount,
    messageCount: record.messageCount,
    updatedAt: record.updatedAt,
    lastPromptPreview: compactWhitespace(latestTurn?.userPrompt || fallbackUser?.content || "", 180),
    lastAnswerPreview: compactWhitespace(
      latestTurn
        ? findFinalAssistantAnswer(latestTurn, taskFlow, record.runtime.agentMessages)
        : fallbackAgent?.content || "",
      180,
    ),
  };
}

function synthesizeTurnsFromTaskFlow(taskFlow: readonly TaskBlock[]): ConversationTurn[] {
  const synthesized: ConversationTurn[] = [];
  let activeTurn: ConversationTurn | null = null;
  for (const block of taskFlow) {
    if (block.type === "user") {
      if (activeTurn) synthesized.push(activeTurn);
      const id = block.turnId || `turn-block-${block.id}`;
      activeTurn = {
        id,
        userPrompt: String(block.content || ""),
        title: compactWhitespace(block.content, 48) || "Conversation turn",
        mode: "edit",
        status: "done",
        summary: "",
        blockIds: [block.id],
        collapsed: false,
        createdAt: 0,
      };
      continue;
    }
    if (activeTurn && (!block.turnId || block.turnId === activeTurn.id)) {
      activeTurn.blockIds.push(block.id);
      if (block.type === "agent" && block.visibility === "assistant_final" && !activeTurn.summary) {
        activeTurn.summary = compactWhitespace(block.content, 240);
      }
    }
  }
  if (activeTurn) synthesized.push(activeTurn);
  return synthesized;
}

export function extractWorkspaceSessionTurns(input: {
  readonly sessionId: number;
  readonly title: string;
  readonly status: WorkspaceSessionLiveStatus;
  readonly isCurrent: boolean;
  readonly turns?: readonly ConversationTurn[];
  readonly taskFlow?: readonly TaskBlock[];
  readonly agentMessages?: WorkspaceSessionRuntimeLike["agentMessages"];
  readonly totalTurnsOverride?: number;
  readonly pageOffsetStart?: number;
  readonly beforeTurnIndex?: number | null;
  readonly limitTurns?: number;
  readonly includeToolSummaries?: boolean;
  readonly maxChars?: number;
}): {
  readonly sessionId: number;
  readonly title: string;
  readonly isCurrent: boolean;
  readonly status: WorkspaceSessionLiveStatus;
  readonly totalTurns: number;
  readonly startTurnIndex: number;
  readonly endTurnIndex: number;
  readonly hasMore: boolean;
  readonly nextBeforeTurnIndex: number | null;
  readonly truncated: boolean;
  readonly turns: readonly WorkspaceSessionTurnDigest[];
} {
  const taskFlow = Array.isArray(input.taskFlow) ? input.taskFlow : [];
  const rawTurns = Array.isArray(input.turns) && input.turns.length > 0
    ? input.turns
    : synthesizeTurnsFromTaskFlow(taskFlow);
  const offset = Math.max(0, Number(input.pageOffsetStart) || 0);
  const limitTurns = Math.max(1, Math.min(30, Math.floor(Number(input.limitTurns) || 10)));
  const maxChars = Math.max(1_000, Math.min(32_000, Math.floor(Number(input.maxChars) || 16_000)));
  const totalTurns = Math.max(rawTurns.length + offset, Number(input.totalTurnsOverride) || 0);

  let sliceStartLocal = Math.max(0, rawTurns.length - limitTurns);
  let sliceEndLocal = rawTurns.length;
  if (input.beforeTurnIndex != null && Number.isFinite(Number(input.beforeTurnIndex))) {
    const requestedGlobalEnd = Math.max(0, Math.min(totalTurns, Math.floor(Number(input.beforeTurnIndex))));
    sliceEndLocal = Math.max(0, Math.min(rawTurns.length, requestedGlobalEnd - offset));
    sliceStartLocal = Math.max(0, sliceEndLocal - limitTurns);
  }

  const selectedTurns = rawTurns.slice(sliceStartLocal, sliceEndLocal);
  const startTurnIndex = offset + sliceStartLocal;
  const endTurnIndex = offset + sliceEndLocal;
  const hasMore = startTurnIndex > 0;
  const nextBeforeTurnIndex = hasMore ? startTurnIndex : null;

  let remainingChars = maxChars;
  let truncated = false;
  const perTurnCap = Math.max(400, Math.floor(maxChars / Math.max(1, selectedTurns.length)));
  const digests: WorkspaceSessionTurnDigest[] = [];

  for (let idx = 0; idx < selectedTurns.length; idx += 1) {
    const turn = selectedTurns[idx]!;
    if (remainingChars <= 120) {
      truncated = true;
      break;
    }
    const promptBudget = Math.min(perTurnCap, Math.max(200, Math.floor(remainingChars * 0.4)));
    const userPrompt = boundedText(turn.userPrompt, promptBudget);
    const rawAnswer = findFinalAssistantAnswer(turn, taskFlow, input.agentMessages);
    const answerBudget = Math.min(Math.max(perTurnCap, 1_200), Math.max(200, remainingChars - userPrompt.length));
    const assistantAnswer = boundedText(rawAnswer, answerBudget);
    const summary = boundedText(turn.summary, 400);

    let tools: WorkspaceSessionToolSummary[] | undefined;
    if (input.includeToolSummaries) {
      tools = taskFlow
        .filter((block): block is Extract<TaskBlock, { type: "tool" }> =>
          block.type === "tool" && block.turnId === turn.id,
        )
        .slice(-8)
        .map((block) => ({
          name: String(block.toolName || "tool"),
          target: compactWhitespace(block.target || "", 120),
          status: String(block.toolOutcome || block.toolStatus || block.status || "unknown"),
        }));
    }

    const usedChars = userPrompt.length + assistantAnswer.length + summary.length + 120;
    remainingChars = Math.max(0, remainingChars - usedChars);
    if (
      userPrompt.length < String(turn.userPrompt || "").trim().length ||
      assistantAnswer.length < rawAnswer.length
    ) {
      truncated = true;
    }
    digests.push({
      index: startTurnIndex + idx,
      turnId: turn.id,
      title: String(turn.title || compactWhitespace(turn.userPrompt, 48) || "Turn"),
      status: String(turn.status || "done"),
      createdAt: Number(turn.createdAt) || 0,
      userPrompt,
      assistantAnswer,
      summary,
      ...(tools && tools.length > 0 ? { tools } : {}),
    });
  }

  return {
    sessionId: input.sessionId,
    title: input.title,
    isCurrent: input.isCurrent,
    status: input.status,
    totalTurns,
    startTurnIndex,
    endTurnIndex,
    hasMore,
    nextBeforeTurnIndex,
    truncated,
    turns: digests,
  };
}

export function searchWorkspaceSessionRecords(input: {
  readonly query: string;
  readonly sessions: readonly {
    readonly sessionId: number;
    readonly title: string;
    readonly isCurrent: boolean;
    readonly status: WorkspaceSessionLiveStatus;
    readonly turns: readonly ConversationTurn[];
    readonly taskFlow: readonly TaskBlock[];
    readonly agentMessages?: WorkspaceSessionRuntimeLike["agentMessages"];
  }[];
  readonly limitMatches?: number;
  readonly maxExcerptChars?: number;
}): {
  readonly matches: readonly WorkspaceSessionSearchMatch[];
  readonly totalMatches: number;
} {
  const rawQuery = String(input.query || "").trim();
  const isWildcard = !rawQuery || rawQuery === "*" || rawQuery.toLowerCase() === "all";
  const tokens = isWildcard
    ? []
    : [...new Set(rawQuery.toLowerCase().split(/\s+/).filter(Boolean))];
  const limitMatches = Math.max(1, Math.min(50, Math.floor(Number(input.limitMatches) || 20)));
  const maxExcerptChars = Math.max(120, Math.min(2_000, Math.floor(Number(input.maxExcerptChars) || 400)));

  const scored: WorkspaceSessionSearchMatch[] = [];
  for (const session of input.sessions) {
    const turns = session.turns.length > 0 ? session.turns : synthesizeTurnsFromTaskFlow(session.taskFlow);
    for (let index = 0; index < turns.length; index += 1) {
      const turn = turns[index]!;
      const answer = findFinalAssistantAnswer(turn, session.taskFlow, session.agentMessages);
      const haystack = [session.title, turn.title, turn.userPrompt, answer, turn.summary]
        .join("\n")
        .toLowerCase();
      if (!isWildcard) {
        const matchedCount = tokens.filter((token) => haystack.includes(token)).length;
        if (matchedCount === 0) continue;
        scored.push({
          sessionId: session.sessionId,
          sessionTitle: session.title,
          isCurrent: session.isCurrent,
          status: session.status,
          turnId: turn.id,
          turnIndex: index,
          turnTitle: String(turn.title || ""),
          createdAt: Number(turn.createdAt) || 0,
          score: matchedCount + (matchedCount === tokens.length ? 2 : 0),
          userPromptExcerpt: compactWhitespace(turn.userPrompt, maxExcerptChars),
          assistantAnswerExcerpt: compactWhitespace(answer || turn.summary, maxExcerptChars),
        });
      } else {
        scored.push({
          sessionId: session.sessionId,
          sessionTitle: session.title,
          isCurrent: session.isCurrent,
          status: session.status,
          turnId: turn.id,
          turnIndex: index,
          turnTitle: String(turn.title || ""),
          createdAt: Number(turn.createdAt) || 0,
          score: 1,
          userPromptExcerpt: compactWhitespace(turn.userPrompt, maxExcerptChars),
          assistantAnswerExcerpt: compactWhitespace(answer || turn.summary, maxExcerptChars),
        });
      }
    }
  }

  scored.sort(
    (left, right) =>
      right.score - left.score ||
      right.createdAt - left.createdAt ||
      right.sessionId - left.sessionId ||
      right.turnIndex - left.turnIndex,
  );

  return {
    matches: scored.slice(0, limitMatches),
    totalMatches: scored.length,
  };
}

export function buildWorkspaceSessionMonitorSnapshot(input: {
  readonly workspace: string;
  readonly sessions: readonly MergedWorkspaceSessionRecord[];
  readonly filterSessionIds?: readonly number[];
  readonly expectedWorkers?: readonly MainOperationReceipt[];
  readonly waitedMs: number;
}): {
  readonly workspace: string;
  readonly waitedMs: number;
  readonly allSettled: boolean;
  readonly allSucceeded: boolean;
  readonly missingSessionIds: readonly number[];
  readonly runningCount: number;
  readonly awaitingApprovalCount: number;
  readonly idleCount: number;
  readonly errorCount: number;
  readonly sessions: readonly WorkspaceSessionMonitorEntry[];
} {
  const filterSet = input.filterSessionIds && input.filterSessionIds.length > 0
    ? new Set(input.filterSessionIds)
    : null;
  const targetSessions = filterSet
    ? input.sessions.filter((record) => filterSet.has(record.sessionId))
    : input.sessions;

  const found = new Set(targetSessions.map(s => s.sessionId));
  const missingSessionIds = [...(filterSet || [])].filter(id => !found.has(id));
  let runningCount = 0;
  let awaitingApprovalCount = 0;
  let idleCount = 0;
  let errorCount = 0;

  const entries: WorkspaceSessionMonitorEntry[] = targetSessions.map((record) => {
    if (record.status === "running") runningCount += 1;
    else if (record.status === "awaiting_approval") awaitingApprovalCount += 1;
    else if (record.status === "error") errorCount += 1;
    else idleCount += 1;

    const taskFlow = Array.isArray(record.runtime.taskFlow) ? record.runtime.taskFlow : [];
    const turns = Array.isArray(record.runtime.conversationTurns)
      ? record.runtime.conversationTurns
      : [];
    const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
    const lastToolBlock = [...taskFlow]
      .reverse()
      .find((block): block is Extract<TaskBlock, { type: "tool" }> => block.type === "tool");
    const pendingReq = record.runtime.activeActionRequest?.status === "pending"
      ? record.runtime.activeActionRequest
      : null;
    const answerText = latestTurn
      ? findFinalAssistantAnswer(latestTurn, taskFlow, record.runtime.agentMessages)
      : "";
    return {
      ...sessionRunDetails(record, input.expectedWorkers),
      sessionId: record.sessionId,
      title: record.title,
      isCurrent: record.isCurrent,
      managedByParentSessionKey: record.managedByParentSessionKey,
      status: record.status,
      currentTurnId: record.runtime.currentTurnId ? String(record.runtime.currentTurnId) : latestTurn?.id || null,
      elapsedSeconds: Math.max(
        0,
        Number(record.runtime.elapsedTime) || Number(latestTurn?.elapsedTime) || 0,
      ),
      latestTool: lastToolBlock
        ? {
            name: String(lastToolBlock.toolName || "tool"),
            target: compactWhitespace(lastToolBlock.target || "", 120),
            status: String(lastToolBlock.toolOutcome || lastToolBlock.toolStatus || lastToolBlock.status || "unknown"),
          }
        : null,
      pendingApproval: pendingReq
        ? {
            toolName: String(pendingReq.toolName || pendingReq.kind || "approval"),
            target: compactWhitespace(pendingReq.target || pendingReq.title || "", 140),
          }
        : null,
      lastAnswerExcerpt: compactWhitespace(answerText, 240),
      error: record.status === "error"
        ? compactWhitespace(latestTurn?.runtimeOutcome?.reason || latestTurn?.summary || "Session turn ended in error", 200)
        : null,
    };
  });

  return {
    workspace: input.workspace,
    waitedMs: Math.max(0, Math.round(input.waitedMs)),
    missingSessionIds,
    allSettled: runningCount === 0 && awaitingApprovalCount === 0 && !missingSessionIds.length,
    allSucceeded: !missingSessionIds.length && targetSessions.length > 0 &&
      entries.every(entry => entry.status === "idle" && entry.resultKind === "success"),
    runningCount,
    awaitingApprovalCount,
    idleCount,
    errorCount,
    sessions: entries,
  };
}
