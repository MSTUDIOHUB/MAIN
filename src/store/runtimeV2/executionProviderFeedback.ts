import type { AgentMessage } from "../../lib/agentMessages";
import { isRuntimeV2UnexecutedToolReceipt } from "../../lib/runtime-v2/toolReceipt";
import {
  isWorkspaceMutationToolName,
  resolveWorkspaceMutationTargets,
} from "../../lib/workspaceMutationTools";
import { normalizeRuntimeV2WorkspacePath } from "./executionProviderContext";
import type { RuntimeV2NormalizedProviderResult, RuntimeV2NormalizedToolCall, TurnAggregateV1 } from "../../lib/runtime-v2";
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
  return resolveWorkspaceMutationTargets(
    input.call.name,
    { ...input.call.arguments },
  )
    .map((target) =>
      boundedWorkspaceFeedbackTarget(target, input.workspace)
    )
    .filter((target): target is string => Boolean(target))
    .slice(0, 4)
    .filter((target, index, targets) =>
      targets.indexOf(target) === index
    );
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
      "next: use the already visible current source directly to apply the next edit (e.g. replace_in_file), or read another uncovered file or line range.",
    ].join("\n");
  }
  const completed = input.reason === "already_completed";
  const lines = [
    `ACTION_NOT_EXECUTED: the latest ${input.call.name} action matched one ${completed ? "already completed" : "already rejected"} at the current mutation boundary.`,
  ];
  const targets = boundedRejectedMutationTargets(input);
  if (input.failureDetail) lines.push(`Original failure: ${input.failureDetail.slice(0, 800)}`);
  if (completed && targets.length > 0) {
    lines.push(
      `targets: ${JSON.stringify(targets)}`,
      "effect: none",
      "The matching mutation already has a committed result. This repeated request made no new change; reuse that committed result.",
      "next: complete any still-required validation against the latest committed workspace version, or continue another authorized action required by the objective. Do not create another patch merely to replace this rejected duplicate.",
      "A committed mutation does not by itself prove that validation or the objective is complete.",
    );
  } else if (!completed && targets.length > 0) {
    const visibleTargets = new Set(
      (input.visibleSourceTargets || [])
        .map((target) =>
          boundedWorkspaceFeedbackTarget(target, input.workspace)
        )
        .filter((target): target is string => Boolean(target)),
    );
    const missingTargets = targets.filter((target) =>
      !visibleTargets.has(target)
    );
    lines.push(
      `targets: ${JSON.stringify(targets)}`,
      "effect: none",
      "Do not resubmit the same mutation.",
      missingTargets.length > 0
        ? `next: call read_file for the missing target source ${JSON.stringify(missingTargets)}, then derive a materially different mutation from the returned version.`
        : "next: current versioned source for these targets is already visible. Derive a materially different mutation from that source, or choose another allowed action.",
      "Other allowed tools and targets remain available.",
    );
  } else {
    lines.push(
      "No tool effect ran. Reuse a committed result when applicable; otherwise choose materially different arguments or another allowed action.",
      "If no materially different authorized action can advance the objective, return a concise evidence report without a tool call; the Runtime will preserve the incomplete result without claiming success.",
    );
  }
  return lines.join("\n");
}

export function buildRuntimeV2RepeatedActionReceipts(input: {
  calls: readonly RuntimeV2NormalizedToolCall[];
  aggregate: TurnAggregateV1 | null;
  reason: "already_completed" | "already_rejected" | "source_already_visible";
  sourceAlreadyVisibleIdentities?: ReadonlySet<string>;
  workspace: string;
  visibleSourceTargets: readonly string[];
  observed: ReadonlySet<string> | undefined;
  nextId: () => string;
}): NonNullable<RuntimeV2NormalizedProviderResult["actionReceipts"]> {
  const commands = new Map(input.aggregate?.events.flatMap(event => event.type === "command.scheduled" ? [[event.command.idempotencyKey, event.command] as const] : []) || []);
  // A rejection reflection is not a new execution result. Resolve the exact
  // effect from the canonical ledger at the current mutation boundary, so an
  // already-completed patch cannot turn into failed-patch recovery merely
  // because its first duplicate was itself rejected. A newer parent or child
  // mutation closes this provenance just as it closes source/write leases.
  const currentMutation = [...(input.aggregate?.events || [])].reverse().find(event =>
    ((event.type === "tool.completed" && event.status === "succeeded") ||
      (event.type === "subagent.completed" && event.status === "completed")) &&
    event.evidence.some(evidence => evidence.kind === "mutation"));
  return input.calls.map(call => {
    const actionIdentity = runtimeV2ProviderToolCallIdentity(call);
    const committedCommand = isWorkspaceMutationToolName(call.name) && currentMutation?.type === "tool.completed"
      ? commands.get(currentMutation.idempotencyKey) : undefined;
    const alreadyCommitted = committedCommand && runtimeV2ProviderToolCallIdentity({
      name: String(committedCommand.payload.toolName),
      arguments: committedCommand.payload.arguments as Record<string, unknown> || {},
    }) === actionIdentity;
    const reason = alreadyCommitted
      ? "already_completed"
      : input.sourceAlreadyVisibleIdentities?.has(actionIdentity)
        ? "source_already_visible"
        : input.reason;
    const failure = reason === "already_completed" || reason === "source_already_visible"
      ? undefined
      : [...(input.aggregate?.events || [])].reverse().find(event => {
      if (event.type !== "tool.completed" || event.status === "succeeded") return false;
      const command = commands.get(event.idempotencyKey);
      return command && runtimeV2ProviderToolCallIdentity({ name: String(command.payload.toolName), arguments: command.payload.arguments as Record<string, unknown> || {} }) === actionIdentity;
    });
    const feedback = runtimeV2RepeatedActionFeedback({ ...input, call, reason,
      failureDetail: failure?.type === "tool.completed" ? `${failure.status}: ${failure.failureReasonCode || failure.failureKind}: ${failure.presentation?.message || ""}` : undefined });
    return { call: { ...call, id: input.nextId(), arguments: isWorkspaceMutationToolName(call.name)
      ? { runtime_v2_rejected_action: actionIdentity, effect: "none" } : call.arguments },
      actionIdentity, status: "rejected", reasonCode: reason, feedback,
      priorFeedbackObserved: input.observed?.has(actionIdentity) === true };
  });
}

export function runtimeV2DeferredToolReceipts(input: {
  readonly calls: readonly RuntimeV2NormalizedToolCall[];
  readonly nextId: () => string;
  readonly workspace: string;
  readonly sourceAlreadyVisibleIdentities: ReadonlySet<string>;
  readonly observed?: ReadonlySet<string>;
}): NonNullable<RuntimeV2NormalizedProviderResult["actionReceipts"]> {
  return input.calls.map(call => {
    const actionIdentity = runtimeV2ProviderToolCallIdentity(call);
    const id = input.nextId();
    if (input.sourceAlreadyVisibleIdentities.has(actionIdentity)) {
      const reason = "source_already_visible";
      return {
        call: { ...call, id },
        actionIdentity,
        status: "rejected",
        reasonCode: reason,
        feedback: runtimeV2RepeatedActionFeedback({ call, reason, workspace: input.workspace }),
        priorFeedbackObserved: input.observed?.has(actionIdentity) === true,
      };
    }
    return { call: { ...call, id, arguments: isWorkspaceMutationToolName(call.name)
      ? { runtime_v2_rejected_action: actionIdentity, effect: "none" } : call.arguments },
      actionIdentity, status: "not_executed", reasonCode: "provider_batch_deferred",
      feedback: "ACTION_NOT_EXECUTED: this call was deferred by batch ordering or matched a prior action. No new effect ran for this call. Reuse its committed result or propose it separately after observing the selected calls' results." };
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
        receipt.status === "rejected" && receipt.reasonCode !== "source_already_visible" && receipt.priorFeedbackObserved === true
      )) {
    return true;
  }
  return (input.recoveringFromRejectedAction || input.recoveryReason === "provider_request_failed") &&
    input.liveMessages.some((message) =>
      message.role === "system" &&
      typeof message.content === "string" &&
      message.content.includes("[runtime-v2 provider feedback: visible_stream_repetition]")
    );
}

export function runtimeV2RepeatedBatchOutcome(input: {
  readonly batchSelection: string;
  readonly schedulingCalls: readonly RuntimeV2NormalizedToolCall[];
  readonly sourceAlreadyVisibleIdentities: ReadonlySet<string>;
  readonly identityOf: (call: RuntimeV2NormalizedToolCall) => string;
}): "already_completed" | "already_rejected" | "source_already_visible" | null {
  if (input.batchSelection === "all_attempted") return "already_completed";
  if (input.batchSelection !== "all_rejected") return null;
  return input.schedulingCalls.every((call) => input.sourceAlreadyVisibleIdentities.has(input.identityOf(call)))
    ? "source_already_visible"
    : "already_rejected";
}
