import type { TurnAggregateV1 } from "./runtime/aggregate";
import type { RuntimeV2Strategy } from "./runtime/contracts";
import type { TaskBlock } from "./taskTypes";
import { isSameCanonicalRunIdentity } from "./turnRuntimeContract";
import { isRuntimeV2ProviderAnswerHandoff } from "./runtime/providerAnswer";
import { publicInterimDraft } from "./runtime/projection";
import { shouldPublishPublicCommentary } from "./languageContract";
import { executionTextQuestions } from "./userQuestionHistory";
import { describeCapsuleToolActivity } from "./capsuleToolActivity";
import { describeWorkspaceToolFailure } from "./workspaceToolFailure";
import { playModeIssueDescription } from "./runtime/unityVerificationGuidance";
import { isIsolatedTestAttempt } from "./runtime/validationAttempt";
import { isolatedTestStatus } from "./isolatedTest";
import { runtimeV2DirectExecuteReadyForConclusion } from "./runtime/executeEvidence";
import { runtimeV2PostValidationActions } from "./runtime/completion";
import type { ValidationDiagnosticDelta } from "./runtime/validationDiagnostics";
import {
  deriveRuntimeV2ValidationDiagnosticDelta,
  formatValidationDiagnosticDelta,
} from "./runtime/validationDiagnosticDelta";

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
  readonly unverified?: boolean;
}

export interface CapsuleDisplayProjection {
  readonly primaryFeedback?: CapsuleModelFeedbackItem;
  readonly activityLine: CapsuleActivityLine;
}

function latestCapsuleDecision(aggregate: TurnAggregateV1 | undefined, afterTool = false) {
  if (aggregate?.run?.status !== "running" || aggregate.terminalOutcome) return;
  for (let index = aggregate.events.length - 1; index >= 0; index--) {
    const event = aggregate.events[index];
    if (!("run" in event) || !isSameCanonicalRunIdentity(aggregate.run.identity, event.run)) return;
    if (event.type === "soft_signal.observed" || (event.type === "projection.published" && event.audience !== "final")) continue;
    if (event.type === "command.completed" && event.status === "succeeded") continue;
    if (afterTool && (event.type === "phase.changed" || event.type === "recovery.recorded")) continue;
    if (isRuntimeV2ProviderAnswerHandoff(event, aggregate.events)) continue;
    if (event.type === "command.scheduled" && event.command.kind === "request_model" &&
        (event.command.payload.mode === "execute" || event.command.payload.mode === "validate")) continue;
    return event;
  }
}

/** A held reply explains the next wait. Only the committed Run owns the
 * notice, so a new action, decision or Run supersedes it even after reload. */
export function pendingCapsuleReply(
  aggregate: TurnAggregateV1 | undefined,
  language: "zh" | "en",
): { commandKey: string; statusTitle: string } | undefined {
  const event = latestCapsuleDecision(aggregate);
  if (event?.type !== "provider.responded") return;
  const commandKey = event.idempotencyKey;
  switch (event.result.withheldReason) {
    case "awaiting_verification":
      if (
        aggregate?.objective &&
        Array.isArray(aggregate.evidence) &&
        runtimeV2DirectExecuteReadyForConclusion(aggregate) &&
        !runtimeV2PostValidationActions(aggregate).allSettled
      ) {
        return {
          commandKey,
          statusTitle: language === "zh"
            ? "回复暂未发布，仍需处理未结算的后续操作"
            : "Reply on hold until the unsettled follow-up action is resolved",
        };
      }
      return { commandKey, statusTitle: language === "zh" ? "回复暂未发布，仍需完成必要验证" : "Reply on hold until required checks are complete" };
    case "awaiting_execution_evidence":
      return { commandKey, statusTitle: language === "zh" ? "回复暂未发布，尚未确认执行结果" : "Reply on hold until the execution result is confirmed" };
  }
}

/** A receipt may explain a silent wait. It never enters the model transcript
 * or feedback history. Only localized labels and structured causes are public. */
export function capsuleToolResultStatus(aggregate: TurnAggregateV1 | undefined, language: "zh" | "en") {
  const event = latestCapsuleDecision(aggregate, true);
  if (!event || (event.type !== "tool.completed" && event.type !== "validation.completed")) return;
  const count = isIsolatedTestAttempt(event) ? aggregate?.events.filter(item =>
    isIsolatedTestAttempt(item) && isSameCanonicalRunIdentity(item.run, event.run)).length : undefined;
  const diagnosticDelta = event.type === "validation.completed"
    ? deriveRuntimeV2ValidationDiagnosticDelta(aggregate, event)
    : undefined;
  return capsuleReceiptStatus(event, language, count, diagnosticDelta);
}

export function capsuleReceiptStatus(
  event: Extract<TurnAggregateV1["events"][number], { type: "tool.completed" | "validation.completed" }>,
  language: "zh" | "en", count = 1,
  diagnosticDelta?: ValidationDiagnosticDelta,
) {
  const zh = language === "zh";
  if (event.type === "validation.completed") {
    if (event.reusedValidationEventId) return;
    const playModeIssue = playModeIssueDescription(event.failureReasonCode, zh);
    if (playModeIssue) return playModeIssue;
    if (event.failureKind === "not_executed" || event.failureKind === "not_authorized" || event.failureKind === "protocol_invalid") {
      return describeWorkspaceToolFailure(event.failureReasonCode, language)?.cardMessage ??
        (zh ? "本次验证未执行" : "This check did not run");
    }
    const deltaLabel = formatValidationDiagnosticDelta(diagnosticDelta, language);
    const deltaSuffix = deltaLabel ? ` · ${deltaLabel}` : "";
    if (!event.passed) return `${zh ? "本次验证未通过" : "This check failed"}${deltaSuffix}`;
    if (event.evidence.some(item => item.kind === "validation")) return `${zh ? "本次检查通过" : "This check passed"}${deltaSuffix}`;
    return;
  }
  if (event.receiptOrigin === "replayed") return;
  if (isIsolatedTestAttempt(event)) {
    const test = event.isolatedTest;
    const title = test.sourcesCurrent ? (zh ? "局部测试" : "Local check")
      : zh ? "局部测试（源文件版本已变化）" : "Local check (source versions changed)";
    return `${title}${count > 1 ? ` #${count}` : ""} · ${isolatedTestStatus(test, language, true)}`;
  }
  if (event.status === "succeeded") {
    if (event.effectKind === "workspace_change" && event.evidence.some(item => item.kind === "mutation")) {
      return zh ? "已保存文件修改" : "File changes saved";
    }
    return;
  }
  const reason = describeWorkspaceToolFailure(event.failureReasonCode, language, event.presentation?.toolName)?.cardMessage;
  if (reason) return reason;
  if (event.failureReasonCode === "unity_compilation_unavailable") return zh ? "未取得 C# 编译结果" : "No C# compilation verdict";
  const { title } = describeCapsuleToolActivity({ toolName: event.presentation?.toolName ?? "", language });
  const status = event.status === "blocked" ? (zh ? "已受阻" : "blocked") : (zh ? "未成功" : "failed");
  return `${title} · ${status}`;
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
  // A broken stream can send only punctuation for many frames before
  // repetition detection cancels it. Do not flash it as public progress.
  if (/^[\p{P}\s]+$/u.test(markdown)) return "";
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
  readonly language?: "zh" | "en";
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
  const logicalTurnId = String(input.logicalTurnId || displayTurnId).trim();
  const sessionKey = String(input.sessionKey || "").trim() || undefined;
  const draftByText = new Map<string, CapsuleModelFeedbackItem>();
  const textQuestions = executionTextQuestions(input.aggregate);
  const comparison = (text: string) => text.replace(/\s+/g, " ").trim();
  let latestToolFeedbackKey: string | undefined;
  for (const event of input.aggregate?.events || []) {
    // Keep a preamble through its tools and the next wait. Only a new tool
    // decision in this run supersedes it, even when that decision is silent.
    if (event.type === "provider.responded" && run && isSameCanonicalRunIdentity(run, event.run)) {
      if (event.result.toolCalls.length) {
        latestToolFeedbackKey = `${run.turnId}:provider-commentary:${event.idempotencyKey}`;
      } else if (event.result.withheldReason && !textQuestions.has(event.sequence) &&
          run.turnId === logicalTurnId && run.sessionKey === sessionKey) {
        const content = publicInterimDraft(event.result);
        const normalized = comparison(content);
        if (content && !draftByText.has(normalized) &&
            (!input.language || shouldPublishPublicCommentary(content, input.language).allow)) {
          draftByText.set(normalized, { key: `draft:${event.idempotencyKey}`, at: event.at,
            content, historyOnly: true, unverified: true });
        }
      }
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

  for (const block of input.blocks) {
    if (!isTurnInterimFeedbackBlock(block, displayTurnId, sessionKey)) continue;
    const projectionKey = block.runtimeProjectionKey;
    const content = normalizeCapsuleFeedbackMarkdown(block.content, !projectionKey && block.publicProgress?.kind === "assistant_commentary");
    if (!content || (projectionKey && settledProjectionKeys.has(projectionKey))) continue;
    draftByText.delete(comparison(content));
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

  // The original response is already durable. Do not add a chat milestone,
  // change the acceptance outcome, or promote an unverified claim to status.
  if (draftByText.size) {
    items.push(...draftByText.values());
    items.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  }
  const liveContent = normalizeCapsuleFeedbackMarkdown(input.liveCommentary);
  const liveCommandKey = String(input.liveCommandKey || "").trim();
  const expectedLiveKey = logicalTurnId && liveCommandKey
    ? `${logicalTurnId}:provider-commentary:${liveCommandKey}`
    : "";
  const alreadySettled = expectedLiveKey
    ? settledProjectionKeys.has(expectedLiveKey)
    : items[items.length - 1]?.content === liveContent;

  if (liveContent && !alreadySettled && !draftByText.has(comparison(liveContent))) {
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
  readonly toolResultStatus?: string;
  readonly baseActivityLine: CapsuleActivityLine;
  readonly statusLabel: string;
}): CapsuleDisplayProjection {
  const { baseActivityLine, statusLabel } = input;
  if (input.hasActionKind) return { activityLine: { ...baseActivityLine, title: statusLabel } };
  if (!input.hasRunningTool && input.pendingReplyStatus) {
    return { activityLine: { ...baseActivityLine, statusTitle: input.pendingReplyStatus } };
  }
  const primaryFeedback = input.feedbackHistory[input.feedbackHistory.length - 1];
  if (!input.hasRunningTool && input.toolResultStatus && (!primaryFeedback || primaryFeedback.historyOnly)) {
    return { activityLine: { ...baseActivityLine, statusTitle: input.toolResultStatus } };
  }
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
