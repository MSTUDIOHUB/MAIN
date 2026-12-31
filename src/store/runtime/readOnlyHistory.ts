import { appendRuntimeV2GuidanceHistory } from "../../lib/runtime/guidance";
import type { AgentMessage } from "../../lib/agentMessages";
import { estimateMessagesTokens, estimateTokens } from "../../lib/contextTrim";
import type { TurnAggregateV1 } from "../../lib/runtime/aggregate";
import { appendRuntimeV2AssistantToolCallHistory, appendRuntimeV2ProviderFeedbackHistory, appendRuntimeV2ProviderNativeHistory, appendRuntimeV2ToolResultHistory, upsertRuntimeV2ContextAnchor } from "./executionProviderHistory";
import type { RuntimeV2LiveExecutionState } from "./executionTypes";
import { runtimeV2ClarificationMessage } from "./clarificationHistory";
import { projectPlanSkillGuidance } from "./planSkillGuidance";
import { restoredSubagentReceipt, runtimeV2ChildHistoryRestorer } from "./executionSubagentHandoff";

/** A replay adapter, not another history owner. No new evidence is minted. */
export function restoreReadOnlyHistory(live: RuntimeV2LiveExecutionState, aggregate: TurnAggregateV1): void {
  const commands = new Map(aggregate.events.flatMap((event) => event.type === "command.scheduled" ? [[event.command.idempotencyKey, event.command] as const] : []));
  const hasGuidance = aggregate.events.some(event => event.type === "guidance.admitted");
  const restoreChild = aggregate.strategy === "analyze" ? runtimeV2ChildHistoryRestorer(live, aggregate) : undefined;
  for (const event of aggregate.events) {
    if (hasGuidance && event.type === "command.scheduled" && event.command.kind === "request_model") {
      appendRuntimeV2GuidanceHistory(live.messages, aggregate, event.run, event.command.idempotencyKey);
    }
    const reply = runtimeV2ClarificationMessage(event);
    if (reply) live.messages.push(reply);
    if (event.type === "provider.responded") {
      const nativeAssistant = !!event.run?.runId && event.run.runId === aggregate.run?.identity.runId &&
        appendRuntimeV2ProviderNativeHistory(live, event.result);
      if (!nativeAssistant && event.result.toolCalls.length) appendRuntimeV2AssistantToolCallHistory(live, event.result);
      else if (event.result.diagnostics.length) appendRuntimeV2ProviderFeedbackHistory(live, { visibleText: nativeAssistant ? undefined : event.result.visibleText, code: event.result.diagnostics.map((item) => item.code).join(","), feedback: event.result.diagnostics.map((item) => item.message).join("\n") });
      else if (!nativeAssistant && event.result.visibleText) live.messages.push({ role: "assistant", content: event.result.visibleText });
      live.latestProviderResult = event.result;
    } else if (event.type === "command.completed" && event.status === "succeeded" && restoreChild) {
      const pair = restoredSubagentReceipt(aggregate, commands.get(event.idempotencyKey), event);
      if (pair) appendRuntimeV2ToolResultHistory(live, ...pair);
    } else if (event.type === "tool.completed") {
      const callId = String(commands.get(event.idempotencyKey)?.payload.toolCallId || "");
      appendRuntimeV2ToolResultHistory(live, callId, event.modelContent ?? JSON.stringify({ status: event.status, evidence: event.evidence, historicalContentUnavailable: true, instruction: "This old checkpoint did not retain the receipt body. Re-read if its content is needed; metadata alone does not support an answer." }));
    } else if (event.type === "observation.recorded" && event.modelContent) {
      upsertRuntimeV2ContextAnchor(live, { key: "workspace-overview", content: event.modelContent });
    } else {
      restoreChild?.(event);
    }
  }
  live.evidenceCounter = aggregate.evidence.reduce((max, item) => Math.max(max, /^E\d+$/.test(item.id) ? Number(item.id.slice(1)) : 0), 0);
}

/** Lossless references inside one outbound transcript. Recompute after every
 * eviction so no replay can refer to a body that is no longer on the wire. */
function referenceDuplicateWebReceipts(messages: readonly AgentMessage[]): AgentMessage[] {
  const calls = new Map(messages.flatMap((item) => item.tool_calls?.map((call) => [call.id, call.function.name] as const) || []));
  const seen = new Map<string, string>();
  return messages.map((item) => {
    const name = calls.get(item.tool_call_id || "");
    if (item.role !== "tool" || !["web_search", "web_fetch"].includes(name || "") || typeof item.content !== "string" || !item.tool_call_id) return item;
    const key = JSON.stringify([name, item.content]);
    const original = seen.get(key);
    if (!original) { seen.set(key, item.tool_call_id); return item; }
    const reference = JSON.stringify({ receiptReplayOf: original, newEvidence: false, instruction: "Identical receipt body already present above at this tool_call_id. Use that body; this replay adds no facts." });
    return reference.length < item.content.length ? { ...item, content: reference } : item;
  });
}

/** Lossless references inside one outbound transcript for Plan source receipts.
 * Recompute after every eviction so no replay can refer to an evicted body. */
export function referenceDuplicatePlanSourceReceipts(messages: readonly AgentMessage[]): AgentMessage[] {
  const calls = new Map(messages.flatMap((item) => item.tool_calls?.map((call) => [call.id, call.function.name] as const) || []));
  const seenByEvidence = new Map<string, Array<{ callId: string; body: string }>>();
  return messages.map((item) => {
    if (item.role !== "tool" || typeof item.content !== "string" || !item.tool_call_id) return item;
    const name = calls.get(item.tool_call_id) || "";
    if (name === "load_skill" || name === "web_search" || name === "web_fetch") return item;
    const match = item.content.match(/^\[(E\d+)\] ([^\n]*)\n([\s\S]+)$/);
    if (!match) return item;
    const [, evidenceId, target, body] = match;
    const priors = seenByEvidence.get(evidenceId) || [];
    const covering = priors.find((prior) => prior.body === body || prior.body.includes(body));
    if (covering) {
      const reference = `[${evidenceId}] ${target}\nRuntime v2 reused this unchanged source already present above at tool_call_id=${covering.callId}. Use that receipt; do not re-read unchanged content.`;
      return reference.length < item.content.length ? { ...item, content: reference } : item;
    }
    priors.push({ callId: item.tool_call_id, body });
    seenByEvidence.set(evidenceId, priors);
    return item;
  });
}

export interface ReadOnlyHistoryCompactionState {
  readonly droppedCallIds: Set<string>;
  readonly truncatedBodies: Map<string, string>;
  /** Last projection only. Never consulted when selecting or trimming messages. */
  lastDisposition?: "under_budget" | "reused" | "compacted_budget";
}

export function createReadOnlyHistoryCompactionState(): ReadOnlyHistoryCompactionState {
  return { droppedCallIds: new Set(), truncatedBodies: new Map() };
}

function buildMessageGroups(messages: readonly AgentMessage[]): AgentMessage[][] {
  const groups: AgentMessage[][] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const item = messages[i]!;
    const group = [item];
    if (item.role === "assistant" && item.tool_calls?.length) {
      const ids = new Set(item.tool_calls.map((call) => call.id));
      while (messages[i + 1]?.role === "tool" && ids.has(messages[i + 1]!.tool_call_id!)) group.push(messages[++i]!);
    }
    groups.push(group);
  }
  return groups;
}

/** Budgeted projection. Complete call/result groups remain atomic. */
export function boundReadOnlyHistory(messages: readonly AgentMessage[], input: {
  contextLimit: number; reservedOutputTokens: number; tools?: readonly unknown[];
  preserveUserMessages?: boolean;
  compactSkillGuidance?: boolean;
  measureMessages?: (messages: AgentMessage[]) => number;
  stickyState?: ReadOnlyHistoryCompactionState;
}): AgentMessage[] {
  const budget = Math.max(0, input.contextLimit - input.reservedOutputTokens - estimateTokens(JSON.stringify(input.tools || [])));
  const measureMessages = input.measureMessages || estimateMessagesTokens;
  const stickyState = input.stickyState;
  let reused = false;
  let result = messages.map((message) => ({ ...message }));
  if (stickyState) {
    if (stickyState.droppedCallIds.size > 0) {
      const dropped = new Set<AgentMessage>();
      for (const group of buildMessageGroups(result)) {
        const calls = group[0]?.tool_calls;
        if (calls?.length && calls.every((call) => stickyState.droppedCallIds.has(call.id))) {
          for (const item of group) dropped.add(item);
        }
      }
      if (dropped.size > 0) {
        reused = true;
        result = result.filter((item) => !dropped.has(item));
      }
    }
    if (stickyState.truncatedBodies.size > 0) {
      for (const item of result) {
        if (item.role === "tool" && item.tool_call_id && stickyState.truncatedBodies.has(item.tool_call_id)) {
          reused = true;
          item.content = stickyState.truncatedBodies.get(item.tool_call_id)!;
        }
      }
    }
  }
  const projection = () => {
    const receipts = referenceDuplicatePlanSourceReceipts(referenceDuplicateWebReceipts(result));
    return input.compactSkillGuidance ? projectPlanSkillGuidance(receipts) : receipts;
  };
  const fits = () => measureMessages(projection()) <= budget;
  if (fits()) {
    if (stickyState) stickyState.lastDisposition = reused ? "reused" : "under_budget";
    return projection();
  }
  if (stickyState) stickyState.lastDisposition = "compacted_budget";
  const reclaimTarget = stickyState && budget >= 8_192 ? Math.floor(budget * 0.72) : budget;
  const fitsTarget = () => measureMessages(projection()) <= reclaimTarget;
  const dropGroup = (group: AgentMessage[]) => {
    const groupSet = new Set(group);
    result = result.filter((item) => !groupSet.has(item));
    if (stickyState) {
      for (const call of group[0]?.tool_calls || []) {
        stickyState.droppedCallIds.add(call.id);
      }
    }
  };
  const groups = buildMessageGroups(result);
  const groupKey = (group: AgentMessage[]) =>
    group[0]?.tool_calls?.length && group.length === group[0].tool_calls.length + 1
      ? JSON.stringify([group[0].tool_calls.map((call) => call.function), group.slice(1).map((item) => item.content)])
      : null;
  const lastIndexByKey = new Map<string, number>();
  groups.forEach((group, index) => {
    const key = groupKey(group);
    if (key !== null) lastIndexByKey.set(key, index);
  });
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index]!;
    const key = groupKey(group);
    if (key !== null && lastIndexByKey.get(key) !== index) {
      dropGroup(group);
      if (fitsTarget()) return projection();
    }
  }
  while (!input.preserveUserMessages && !fitsTarget()) {
    const first = result.findIndex((item) => item.role === "user");
    const next = result.findIndex((item, index) => index > first && item.role === "user");
    if (first < 0 || next < 0) break;
    result.splice(first, next - first);
  }
  const toolGroups = buildMessageGroups(result).filter(
    (group) => group[0]?.tool_calls?.length && group.length === group[0].tool_calls.length + 1,
  );
  for (const group of toolGroups.slice(0, -1)) {
    if (fitsTarget()) break;
    dropGroup(group);
  }
  // A single source may itself exceed the model window. Keep its pair and an
  // explicit omission marker, never pretend the removed body is still visible.
  while (!fits()) {
    const largest = result.filter((item) => item.role === "tool" && typeof item.content === "string" && item.content.length > 512)
      .sort((a, b) => String(b.content).length - String(a.content).length)[0];
    if (!largest) throw new Error("READ_ONLY_CONTEXT_BUDGET_EXCEEDED");
    largest.content = String(largest.content).slice(0, Math.max(256, Math.floor(String(largest.content).length / 2))) + "\n[Receipt body omitted to fit context; do not infer omitted facts.]";
    if (stickyState && largest.tool_call_id) {
      stickyState.truncatedBodies.set(largest.tool_call_id, largest.content);
    }
  }
  return projection();
}
