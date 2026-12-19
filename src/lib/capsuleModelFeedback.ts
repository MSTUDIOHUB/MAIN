import type { TurnAggregateV1 } from "./runtime-v2/aggregate";
import type { RuntimeV2Strategy } from "./runtime-v2/contracts";
import type { TaskBlock } from "./taskTypes";
import { isSameCanonicalRunIdentity } from "./turnRuntimeContract";

export interface CapsuleActivityLine {
  title: string;
  target?: string;
  detail?: string;
  statusTitle?: string;
  waitingSince?: number;
  count?: number;
}

export interface CapsuleModelFeedbackItem {
  readonly key: string;
  readonly at: number | null;
  readonly content: string;
  readonly streaming?: boolean;
  readonly historyOnly?: boolean;
}

export interface CapsuleDisplayProjection {
  readonly primaryFeedback?: CapsuleModelFeedbackItem;
  readonly activityLine: CapsuleActivityLine;
}

/** A held reply explains the next wait. Only the committed Run owns the
 * notice, so a new action, decision or Run supersedes it even after reload. */
export function pendingCapsuleReply(
  aggregate: TurnAggregateV1 | undefined,
  language: "zh" | "en",
): { commandKey: string; statusTitle: string } | undefined {
  if (aggregate?.run?.status !== "running" || aggregate.terminalOutcome) return;
  for (let index = aggregate.events.length - 1; index >= 0; index--) {
    const event = aggregate.events[index];
    if (!("run" in event) || !isSameCanonicalRunIdentity(aggregate.run.identity, event.run)) return;
    if (event.type === "soft_signal.observed" || (event.type === "projection.published" && event.audience !== "final")) continue;
    if (event.type === "command.completed" && event.status === "succeeded") continue;
    if (event.type === "command.scheduled" && event.command.kind === "request_model" &&
        (event.command.payload.mode === "execute" || event.command.payload.mode === "validate")) continue;
    if (event.type !== "provider.responded") return;
    const commandKey = event.idempotencyKey;
    switch (event.result.withheldReason) {
      case "awaiting_verification":
        return { commandKey, statusTitle: language === "zh" ? "回复暂未发布，仍需完成必要验证" : "Reply on hold until required checks are complete" };
      case "awaiting_execution_evidence":
        return { commandKey, statusTitle: language === "zh" ? "回复暂未发布，尚未确认执行结果" : "Reply on hold until the execution result is confirmed" };
      default:
        return;
    }
  }
}

export function isWorkPlanMilestoneBlock(block: TaskBlock | null | undefined): boolean {
  if (!block || block.type !== "agent") return false;
  const key = block.runtimeProjectionKey;
  if (key) return key.startsWith("work-plan:") || key.startsWith(`${block.turnId}:work-plan:`);
  return /^#{1,6}\s*(?:实施计划已准备好(?=$|\s)|Implementation Plan Ready\b)/i.test((block.content || "").trim());
}

export function isTurnInterimFeedbackBlock(
  block: TaskBlock | null | undefined,
  displayTurnId?: string | null,
  sessionKey?: string | null,
): block is Extract<TaskBlock, { type: "agent" }> {
  if (!block || block.type !== "agent") return false;
  if (block.visibility !== "assistant_update") return false;
  if (block.audience === "internal" || block.streaming || block.hiddenProcess || block.archivedProposal) return false;
  if (block.choiceRequest || (Array.isArray(block.options) && block.options.length > 0)) return false;
  if (isWorkPlanMilestoneBlock(block)) return false;
  if (displayTurnId && block.turnId !== displayTurnId) return false;
  if (sessionKey && block.publicProgress?.sessionKey && block.publicProgress.sessionKey !== sessionKey) {
    return false;
  }
  return true;
}

export function normalizeCapsuleFeedbackMarkdown(value?: string, legacyCheckpoint = false): string {
  const markdown = (value || "").replace(/\r\n/g, "\n").trim();
  return legacyCheckpoint && !markdown.includes("\n") ? markdown.replace(/^[-*+]\s+/, "") : markdown;
}

export function shouldStreamCommentaryInCapsule(input: {
  readonly strategy?: RuntimeV2Strategy;
  readonly mode?: string;
  readonly conclusionKind?: string;
  readonly canCallTools?: boolean;
  readonly canConcludeWithProse?: boolean;
  readonly allowedToolNames?: readonly string[];
  readonly text?: string;
}): boolean {
  const trimmed = input.text?.trim();
  if (!trimmed) return false;
  if (
    input.mode === "conclude" ||
    input.mode === "chat" ||
    input.mode === "read_only" ||
    (!input.mode && input.strategy === "chat") ||
    input.conclusionKind === "read_only" ||
    input.canCallTools === false ||
    input.allowedToolNames?.length === 0
  ) {
    return false;
  }
  // These requests can yield a tool preamble or a complete answer on the same text stream.
  if (input.canConcludeWithProse || input.mode === "analyze" || (!input.mode && input.strategy === "analyze")) {
    return trimmed.length <= 280 && !/```/.test(trimmed) && !/^#{1,6}\s/m.test(trimmed);
  }
  return true;
}

export function collectTurnModelFeedbackHistory(input: {
  readonly blocks: readonly TaskBlock[];
  readonly displayTurnId?: string | null;
  readonly logicalTurnId?: string | null;
  readonly sessionKey?: string | null;
  readonly aggregate?: TurnAggregateV1 | null;
  readonly liveCommentary?: string;
  readonly liveCommandKey?: string;
  readonly liveStartedAt?: number;
  readonly liveKey?: string;
}): readonly CapsuleModelFeedbackItem[] {
  const displayTurnId = String(input.displayTurnId || "").trim();
  if (!displayTurnId) return [];

  const projectionTimestampByKey = new Map<string, number>();
  const run = input.aggregate?.run?.identity;
  let latestToolFeedbackKey: string | undefined;
  for (const event of input.aggregate?.events || []) {
    // Keep a preamble through its tools and the next wait. Only a new tool
    // decision in this run supersedes it, even when that decision is silent.
    if (event.type === "provider.responded" && event.result.toolCalls.length && run && isSameCanonicalRunIdentity(run, event.run)) {
      latestToolFeedbackKey = `${run.turnId}:provider-commentary:${event.idempotencyKey}`;
    }
    if (
      event.type === "projection.published" &&
      event.audience === "chat_milestone" &&
      event.projection?.dedupeKey &&
      Number.isFinite(event.at)
    ) {
      projectionTimestampByKey.set(event.projection.dedupeKey, event.at);
    }
  }

  const items: CapsuleModelFeedbackItem[] = [];
  const settledProjectionKeys = new Set<string>();
  const sessionKey = String(input.sessionKey || "").trim() || undefined;

  for (const block of input.blocks) {
    if (!isTurnInterimFeedbackBlock(block, displayTurnId, sessionKey)) continue;
    const projectionKey = block.runtimeProjectionKey;
    const content = normalizeCapsuleFeedbackMarkdown(block.content, !projectionKey && block.publicProgress?.kind === "assistant_commentary");
    if (!content || (projectionKey && settledProjectionKeys.has(projectionKey))) continue;
    if (projectionKey) settledProjectionKeys.add(projectionKey);
    const at =
      (projectionKey ? projectionTimestampByKey.get(projectionKey) : undefined) ??
      (typeof block.publicProgress?.createdAt === "number" ? block.publicProgress.createdAt : null);
    items.push({
      key: projectionKey ? `projection:${projectionKey}` : `block:${block.id}`,
      at,
      content,
      ...(latestToolFeedbackKey && projectionKey !== latestToolFeedbackKey ? { historyOnly: true } : {}),
    });
  }

  const liveContent = normalizeCapsuleFeedbackMarkdown(input.liveCommentary);
  const logicalTurnId = String(input.logicalTurnId || "").trim();
  const liveCommandKey = String(input.liveCommandKey || "").trim();
  const expectedLiveKey = logicalTurnId && liveCommandKey
    ? `${logicalTurnId}:provider-commentary:${liveCommandKey}`
    : "";
  const alreadySettled = expectedLiveKey
    ? settledProjectionKeys.has(expectedLiveKey)
    : items[items.length - 1]?.content === liveContent;

  if (liveContent && !alreadySettled) {
    items.push({
      key: expectedLiveKey ? `projection:${expectedLiveKey}` : `live:${input.liveKey || items.length}`,
      at: typeof input.liveStartedAt === "number" ? input.liveStartedAt : null,
      content: liveContent,
      streaming: true,
    });
  }

  return items;
}

export function buildCapsuleDisplayProjection(input: {
  readonly feedbackHistory: readonly CapsuleModelFeedbackItem[];
  readonly hasActionKind: boolean;
  readonly hasRunningTool: boolean;
  readonly showActivityAsPrimary?: boolean;
  readonly pendingReplyStatus?: string;
  readonly baseActivityLine: CapsuleActivityLine;
  readonly statusLabel: string;
}): CapsuleDisplayProjection {
  const { baseActivityLine, statusLabel } = input;
  if (input.hasActionKind) return { activityLine: { ...baseActivityLine, title: statusLabel } };
  if (!input.hasRunningTool && input.pendingReplyStatus) {
    return { activityLine: { ...baseActivityLine, statusTitle: input.pendingReplyStatus } };
  }
  const primaryFeedback = input.feedbackHistory[input.feedbackHistory.length - 1];
  if (input.showActivityAsPrimary || primaryFeedback?.historyOnly) return { activityLine: baseActivityLine };
  if (!primaryFeedback) {
    return {
      activityLine: input.hasRunningTool && statusLabel !== baseActivityLine.title
        ? { ...baseActivityLine, statusTitle: statusLabel } : baseActivityLine,
    };
  }
  const { detail, ...activity } = baseActivityLine;
  return {
    primaryFeedback,
    activityLine: !input.hasRunningTool && detail ? { ...activity, title: detail } : baseActivityLine,
  };
}
