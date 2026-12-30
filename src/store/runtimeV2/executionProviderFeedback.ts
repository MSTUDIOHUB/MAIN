import type { AgentMessage } from "../../lib/agentMessages";
import { isRuntimeV2UnexecutedToolReceipt } from "../../lib/runtime-v2/toolReceipt";
import {
  isWorkspaceMutationToolName,
  resolveWorkspaceMutationTargets,
} from "../../lib/workspaceMutationTools";
import { normalizeRuntimeV2WorkspacePath } from "./executionProviderContext";
import type { RuntimeV2NormalizedProviderResult, RuntimeV2NormalizedToolCall, TurnAggregateV1 } from "../../lib/runtime-v2";
import { UPDATE_RUNTIME_V2_TASKS_TOOL_NAME } from "../../lib/runtime-v2/turnTaskReceipt";
import { analyzeValidationCommand, commandContainsFiniteValidator } from "../../lib/validationContract";
import { validationCommandFixHint } from "./executionValidationCommand";
import { runtimeV2ProviderToolCallIdentity } from "./providerToolSurface";

interface RuntimeV2RepeatedActionFeedbackInput {
  readonly call: {
    readonly name: string;
    readonly arguments: Readonly<Record<string, unknown>>;
  };
  readonly reason: "already_completed" | "already_rejected" | "source_already_visible";
  readonly workspace: string;
  readonly visibleSourceTargets?: readonly string[];
  readonly failureDetail?: string;
  readonly completedDetail?: string;
  readonly shellOnlyValidationNote?: string;
  readonly missingSourceTargets?: readonly string[];
}

function boundedWorkspaceFeedbackTarget(
  value: unknown,
  workspace: string,
): string | null {
  const raw = String(value || "").trim();
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) return null;
  const target = normalizeRuntimeV2WorkspacePath(raw, workspace).trim();
  if (
    !target ||
    target.length > 300 ||
    /[\u0000-\u001f\u007f]/.test(target) ||
    target.startsWith("/") ||
    target.startsWith("../") ||
    target.split("/").includes("..")
  ) {
    return null;
  }
  return target;
}

function boundedRejectedMutationTargets(
  input: RuntimeV2RepeatedActionFeedbackInput,
): string[] {
  if (!isWorkspaceMutationToolName(input.call.name)) return [];
  const targets = input.missingSourceTargets?.length ? input.missingSourceTargets
    : resolveWorkspaceMutationTargets(input.call.name, { ...input.call.arguments });
  return [...new Set(targets.map(target => boundedWorkspaceFeedbackTarget(target, input.workspace))
    .filter((target): target is string => Boolean(target)))];
}

/**
 * Turn an exact duplicate rejection into a positive next decision without
 * retaining the rejected patch or narrowing the provider's authorized tools.
 * A mutation target is safe to expose, while search/replace bodies are not.
 */
export function runtimeV2RepeatedActionFeedback(
  input: RuntimeV2RepeatedActionFeedbackInput,
): string {
  if (input.reason === "source_already_visible") {
    const readTarget = boundedWorkspaceFeedbackTarget(
      input.call.arguments.path ?? input.call.arguments.file_path ?? input.call.arguments.target,
      input.workspace,
    );
    return [
      `SOURCE_ALREADY_VISIBLE: read_file${readTarget ? ` on ${JSON.stringify(readTarget)}` : ""} requested a same-version source range that is already visible in this request.`,
      "effect: none",
      "next: use the visible result, or continue at nextStartLine or nextStartChar for missing content. Only [editable_source_v1] ranges support edits.",
    ].join("\n");
  }
  const completed = input.reason === "already_completed";
  const lines = [
    `ACTION_NOT_EXECUTED: the latest ${input.call.name} action matched one ${completed ? "already completed" : "already rejected"} at the current mutation boundary.`,
  ];
  const targets = boundedRejectedMutationTargets(input);
  if (input.failureDetail && !input.missingSourceTargets?.length) lines.push(`Original failure: ${input.failureDetail.slice(0, 800)}`);
  if (completed) {
    if (targets.length) lines.push(`targets: ${JSON.stringify(targets.slice(0, 4))}`);
    if (input.call.name === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME) {
      lines.push(
        "effect: none",
        "The submitted checklist already matches. Repeating it cannot change progress derived from tool receipts. Complete any remaining work or verification, or report the result when ready.",
      );
    } else {
      if (!targets.length) {
        if (input.completedDetail?.trim()) {
          lines.push(`Committed result: ${input.completedDetail.trim().slice(0, 600)}`);
        }
        if (input.shellOnlyValidationNote?.trim()) {
          lines.push(input.shellOnlyValidationNote.trim());
        }
      }
      lines.push("effect: none", "Reuse a committed result. Continue any remaining work or validation against the current version.");
    }
  } else if (input.call.name === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME) {
    lines.push(
      "effect: none",
      "Do not resubmit the same update_tasks payload. Fix the invalid field noted above, or skip update_tasks and continue remaining work or give your final report if current checks already satisfy the request.",
    );
  } else if (targets.length > 0) {
    const visibleTargets = new Set(
      (input.visibleSourceTargets || [])
        .map((target) =>
          boundedWorkspaceFeedbackTarget(target, input.workspace)
        )
        .filter((target): target is string => Boolean(target)),
    );
    const missing = targets.filter(target => !visibleTargets.has(target));
    const pending = missing.length > 0
      ? `Missing source for these targets: ${JSON.stringify(missing.slice(0, 4))}${missing.length > 4 ? ` (+${missing.length - 4} more)` : ""}. To recover, call read_file for the current text.`
      : "Current versioned source for these targets is already visible. Check the exact ranges and matching text.";
    lines.push(
      "effect: none",
      pending,
      input.missingSourceTargets?.length
        ? "After supplying the missing source, retry if the change still matches."
        : "Do not resubmit the same mutation. Derive a materially different mutation from the current source.",
      "Other allowed tools and targets remain available.",
    );
  } else {
    lines.push("effect: none", "Use the previous feedback to correct the request or choose another authorized action.");
  }
  return lines.join("\n");
}

/** A skipped call keeps its own provenance even beside a newly accepted action. */
export function buildRuntimeV2UnexecutedActionReceipts(input: {
  readonly calls: readonly RuntimeV2NormalizedToolCall[];
  readonly aggregate?: TurnAggregateV1 | null;
  readonly completedIdentities?: ReadonlySet<string>;
  readonly rejectedIdentities?: ReadonlySet<string>;
  readonly sourceAlreadyVisibleIdentities: ReadonlySet<string>;
  readonly workspace: string;
  readonly visibleSourceTargets?: readonly string[];
  readonly observed?: ReadonlySet<string>;
  readonly nextId: () => string;
}): NonNullable<RuntimeV2NormalizedProviderResult["actionReceipts"]> {
  const commands = new Map(input.aggregate?.events.flatMap(event => event.type === "command.scheduled" ? [[event.command.idempotencyKey, event.command] as const] : []) || []);
  // A repeat is not an independent failure. Match the actual receipt up to
  // the latest parent or child mutation, even after a checkpoint restore.
  const recent = [...(input.aggregate?.events || [])].reverse();
  const currentMutation = recent.find(event =>
    ((event.type === "tool.completed" && event.status === "succeeded") ||
      (event.type === "subagent.completed" && event.status === "completed")) &&
    event.evidence.some(evidence => evidence.kind === "mutation"));
  const committedCommand = currentMutation?.type === "tool.completed" ? commands.get(currentMutation.idempotencyKey) : undefined;
  const committedIdentity = committedCommand && runtimeV2ProviderToolCallIdentity({
    name: String(committedCommand.payload.toolName),
    arguments: committedCommand.payload.arguments as Record<string, unknown> || {},
  });
  return input.calls.map(call => {
    const actionIdentity = runtimeV2ProviderToolCallIdentity(call);
    const alreadyCommitted = isWorkspaceMutationToolName(call.name) && committedIdentity === actionIdentity;
    const reason = alreadyCommitted ? "already_completed"
      : input.sourceAlreadyVisibleIdentities.has(actionIdentity) ? "source_already_visible"
      : input.rejectedIdentities?.has(actionIdentity) ? "already_rejected"
      : input.completedIdentities?.has(actionIdentity) ? "already_completed"
      : null;
    const safeCall = { ...call, id: input.nextId(), arguments: isWorkspaceMutationToolName(call.name)
      ? { runtime_v2_rejected_action: actionIdentity, effect: "none" } : call.arguments };
    if (!reason) {
      return { call: safeCall, actionIdentity, status: "not_executed", reasonCode: "provider_batch_deferred",
        feedback: "ACTION_NOT_EXECUTED: Skipped in this batch. Check the other results before retrying if still needed." };
    }
    const failure = reason !== "already_rejected" ? undefined : recent.find(event => {
      if (event.type !== "tool.completed" || event.status === "succeeded") return false;
      const command = commands.get(event.idempotencyKey);
      return command && runtimeV2ProviderToolCallIdentity({
        name: String(command.payload.toolName),
        arguments: command.payload.arguments as Record<string, unknown> || {},
      }) === actionIdentity;
    });
    let completedDetail: string | undefined;
    let shellOnlyValidationNote: string | undefined;
    if (reason === "already_completed" && !alreadyCommitted && !isWorkspaceMutationToolName(call.name) && call.name !== UPDATE_RUNTIME_V2_TASKS_TOOL_NAME) {
      const boundarySequence = currentMutation?.sequence ?? -1;
      const completedMatch = recent.find((event): event is Extract<typeof event, { type: "tool.completed" | "validation.completed" }> => {
        if (event.sequence <= boundarySequence) return false;
        if (event.type === "tool.completed") {
          if (event.status !== "succeeded") return false;
        } else if (event.type === "validation.completed") {
          if (!event.passed) return false;
        } else {
          return false;
        }
        const command = commands.get(event.idempotencyKey);
        return !!command && runtimeV2ProviderToolCallIdentity({
          name: String(command.payload.toolName),
          arguments: command.payload.arguments as Record<string, unknown> || {},
        }) === actionIdentity;
      });
      if (completedMatch) {
        completedDetail = (completedMatch.type === "tool.completed"
          ? completedMatch.modelContent?.trim()
          : undefined) || completedMatch.presentation?.observationSummary?.trim();
        const matchingCommand = commands.get(completedMatch.idempotencyKey);
        if (call.name === "run_command" && matchingCommand?.kind === "execute_tool") {
          const rawCmd = String(call.arguments.command || call.arguments.cmd || "");
          const analysis = analyzeValidationCommand(rawCmd);
          const rejection = analysis.rejectionReason;
          if (rejection && commandContainsFiniteValidator(rawCmd) && !completedDetail?.startsWith("Shell result only (")) {
            shellOnlyValidationNote = `Shell result only (${rejection}). ${validationCommandFixHint(rejection, analysis)}`;
          }
        }
      }
    }
    const feedback = runtimeV2RepeatedActionFeedback({ ...input, call, reason,
      completedDetail,
      shellOnlyValidationNote,
      missingSourceTargets: failure?.type === "tool.completed" ? failure.missingSourceTargets : undefined,
      failureDetail: failure?.type === "tool.completed" ? `${failure.status}: ${failure.failureReasonCode || failure.failureKind}: ${failure.presentation?.message || ""}` : undefined });
    return { call: safeCall,
      actionIdentity, status: "rejected", reasonCode: reason, feedback,
      priorFeedbackObserved: input.observed?.has(actionIdentity) === true };
  });
}

function messageTextPlain(message: AgentMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

/** Keep the historical finding and decision surrounding a fenced example.
 * Only complete fences are omitted, so malformed Markdown cannot erase prose. */
function omitHistoricalFencedExamples(content: string): string {
  const lines = content.split("\n");
  const kept: string[] = [];
  let opening: { index: number; delimiter: string } | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (opening) {
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/.exec(line)?.[1];
      if (closing && closing[0] === opening.delimiter[0] && closing.length >= opening.delimiter.length) {
        opening = null;
        kept.push("[Historical code example omitted. Read the current file for exact source.]");
      }
      continue;
    }
    const delimiter = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (delimiter) opening = { index, delimiter };
    else kept.push(line);
  }
  if (opening) return [...kept, ...lines.slice(opening.index)].join("\n");
  return kept.join("\n");
}

export function runtimeV2CurrentObjectiveIndex(messages: readonly AgentMessage[]): number {
  let fallbackIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role !== "user" || message.runtimeGuidanceId) continue;
    if (message.runtimeTurnId) return index;
    if (fallbackIndex < 0) fallbackIndex = index;
  }
  return fallbackIndex;
}

export function pruneAlternativeRecoveryStaleExamplesAndFeedback(
  messages: readonly AgentMessage[],
): AgentMessage[] {
  const currentUserIndex = runtimeV2CurrentObjectiveIndex(messages);
  let latestFeedbackIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "system" && messageTextPlain(message).startsWith("[runtime-v2 provider feedback:")) {
      latestFeedbackIndex = index;
      break;
    }
  }
  const omitted = new Set<number>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (latestFeedbackIndex >= 0 && index < latestFeedbackIndex && message.role === "system" &&
        messageTextPlain(message).startsWith("[runtime-v2 provider feedback:")) {
      omitted.add(index);
      const previous = index > 0 ? messages[index - 1] : undefined;
      if (index - 1 > currentUserIndex && previous?.role === "assistant" && !previous.tool_calls?.length) {
        omitted.add(index - 1);
      }
    }
  }
  return messages.flatMap((message, index) => {
    if (omitted.has(index)) return [];
    if (index < currentUserIndex && message.role === "assistant" &&
        !message.tool_calls?.length && typeof message.content === "string") {
      const content = omitHistoricalFencedExamples(message.content);
      if (content !== message.content) return [{ ...message, content }];
    }
    return [message];
  });
}

export function collectOutboundRejectedActionIdentities(
  messages: readonly AgentMessage[],
  aggregate: Pick<TurnAggregateV1, "events"> | null,
): Set<string> {
  const outbound = new Set<string>();
  if (!aggregate) return outbound;
  const commands = new Map(aggregate.events.flatMap(event => event.type === "command.scheduled"
    ? [[event.command.idempotencyKey, event.command] as const]
    : []));
  const feedback = new Map<string, { readonly identity: string; readonly marker: "rejected" | "failed" }>();
  for (const event of aggregate.events) {
    if (event.type === "provider.responded") {
      for (const receipt of event.result.actionReceipts || []) {
        if (receipt.status === "rejected") {
          feedback.set(receipt.call.id, { identity: receipt.actionIdentity, marker: "rejected" });
        }
      }
    } else if (event.type === "tool.completed" && event.status !== "succeeded" && !isRuntimeV2UnexecutedToolReceipt(event)) {
      const payload = commands.get(event.idempotencyKey)?.payload;
      if (typeof payload?.toolCallId === "string" && typeof payload.toolName === "string") {
        const identity = runtimeV2ProviderToolCallIdentity({
          name: payload.toolName,
          arguments: payload.arguments as Record<string, unknown> || {},
        });
        feedback.set(payload.toolCallId, { identity, marker: "failed" });
      }
    }
  }
  // A canonical failure must be paired and its exact feedback header must
  // survive projection. Tool output and assistant prose can quote any marker.
  const visibleCalls = new Set<string>();
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const call of message.tool_calls || []) visibleCalls.add(call.id);
    } else if (message.role === "tool" && message.tool_call_id && visibleCalls.has(message.tool_call_id) &&
        typeof message.content === "string") {
      const receipt = feedback.get(message.tool_call_id);
      if (receipt && message.content.startsWith(`[runtime-v2 ${receipt.marker} action: ${receipt.identity}]\n`)) {
        outbound.add(receipt.identity);
      }
    }
  }
  return outbound;
}

export function isRepetitionFeedback(message: AgentMessage | undefined): boolean {
  return message?.role === "system" && typeof message.content === "string" &&
    (message.content.startsWith("[runtime-v2 provider feedback: visible_stream_repetition]") ||
      message.content.startsWith("[runtime-v2 provider feedback: tool_stream_repetition]"));
}

export function shouldPruneAlternativeRecoveryExamples(input: {
  readonly recoveryStage: string;
  readonly aggregate: TurnAggregateV1 | null;
  readonly recoveringFromRejectedAction: boolean;
  readonly trailingRepetitionFeedback: boolean;
  readonly recoveryReason: unknown;
  readonly liveMessages: readonly AgentMessage[];
}): boolean {
  if (input.recoveryStage !== "alternative") return false;
  if (input.trailingRepetitionFeedback) return true;
  const latestResponded = [...(input.aggregate?.events || [])].reverse().find((event) => event.type === "provider.responded");
  if (latestResponded?.type === "provider.responded" &&
      (latestResponded.result.actionReceipts || []).some((receipt) =>
        receipt.status === "rejected" && receipt.reasonCode !== "source_already_visible" &&
        receipt.call.name !== UPDATE_RUNTIME_V2_TASKS_TOOL_NAME && receipt.priorFeedbackObserved === true
      )) {
    return true;
  }
  return (input.recoveringFromRejectedAction || input.recoveryReason === "provider_request_failed") &&
    input.liveMessages.some(isRepetitionFeedback);
}
