import type { AgentMessage } from "../../lib/agentMessages";
import type { RuntimeV2NormalizedProviderResult, RuntimeV2NormalizedToolCall } from "../../lib/runtime-v2";
import { isRuntimeV2ReadOnlyToolCall } from "../../lib/runtime-v2/workspaceReadPolicy";
import { RuntimeContextBudgetExceededError } from "../../lib/runtimeContextBudgetError";
import { buildRuntimeV2DecisionView } from "./executionProviderDecisionView";
import type { RuntimeV2ProviderEffectFacts } from "./executionProviderEffectFacts";
import { runtimeV2DeferredToolReceipts } from "./executionProviderFeedback";
import {
  activeRuntimeV2SkillGuidanceWindows,
  runtimeV2EvictedSkillGuidanceNotice,
} from "./executionProviderSkillTranscript";
import type { RuntimeV2ExecutionPortsInput, RuntimeV2LiveExecutionState } from "./executionTypes";
import { getProviderAssistantReplay, providerAssistantHistory, withProviderToolCallIds } from "./providerChatHistory";
import { runtimeV2ProviderToolCallIdentity } from "./providerToolSurface";
import { runtimeV2ParallelReadCount } from "./executionText";

const MIN_USEFUL_READ_WINDOW_CHARS = 1_500;
const CHARS_PER_ESTIMATED_TOKEN = 2.5;
const PER_TOOL_MESSAGE_OVERHEAD_TOKENS = 12;
const SAFETY_TOKEN_MARGIN = 128;
const NON_READ_TOOL_RESERVE_CHARS = 1_200;

export interface RuntimeV2NextRequestReadBudgetContext {
  readonly inputBudget: number | null;
  readonly staticReadWindowChars: number;
  readonly measureMessages: (messages: AgentMessage[]) => number;
  readonly protectedAnchorMessages: readonly AgentMessage[];
  readonly measureNextFixedTokens: (acceptedReadTargets: readonly string[]) => number;
}

function hasBoundedReceipt(call: RuntimeV2NormalizedToolCall): boolean {
  // Network receipts and the Skill catalog retain their own result contracts.
  if (call.name === "web_search" || call.name === "web_fetch" ||
      (call.name === "load_skill" && call.arguments.operation === "list")) return false;
  return call.name === "run_command" || isRuntimeV2ReadOnlyToolCall(call);
}

function payloadWindowChars(call: RuntimeV2NormalizedToolCall, receiptChars: number, staticShare: number): number {
  // The native file window counts Unicode code points, including its cursors.
  // The request estimator counts UTF-16 units. A code point takes up to two.
  if (call.name === "read_file") return Math.min(staticShare, Math.floor(receiptChars / 2));
  return Math.min(staticShare, receiptChars);
}

/**
 * Extract the non-evictable system/user anchor messages that
 * `boundRuntimeMessageGroupsToInputBudget` retains on the next request.
 */
export function extractProtectedNextRequestAnchors(input: {
  readonly canonicalDecisionConversation: readonly AgentMessage[];
  readonly effects: RuntimeV2ProviderEffectFacts;
  readonly pruneStaleExamplesForAlternativeRecovery: boolean;
  readonly readOnly: boolean;
}): AgentMessage[] {
  if (input.readOnly) {
    return input.canonicalDecisionConversation.filter(
      (message) => message.role === "system" || message.role === "user",
    );
  }
  const decision = buildRuntimeV2DecisionView(
    input.canonicalDecisionConversation,
    input.effects,
    { pruneStaleExamplesForAlternativeRecovery: input.pruneStaleExamplesForAlternativeRecovery },
  );
  const systemMessages = decision.filter((message) => message.role === "system");
  const userMessages = decision.filter((message) => message.role === "user");
  const protectedUsers = new Set(userMessages.slice(-2));
  if (userMessages.some((message) => message.runtimeGuidanceId)) {
    const objectiveUser = [...userMessages].reverse().find((message) => !message.runtimeGuidanceId);
    if (objectiveUser) protectedUsers.add(objectiveUser);
  }
  const anchors = decision.filter(
    (message) => systemMessages.includes(message) || protectedUsers.has(message),
  );
  const guidance = activeRuntimeV2SkillGuidanceWindows(decision);
  if (guidance.length > 0) {
    anchors.push(runtimeV2EvictedSkillGuidanceNotice(guidance));
  }
  return anchors;
}

function readTargetForCall(call: RuntimeV2NormalizedToolCall): string {
  const args = call.arguments;
  const candidate = args.path ?? args.file_path ?? args.target ?? args.document_key ?? "";
  return typeof candidate === "string" ? candidate.trim() : "";
}

const FAILED_ACTION_PREFIX_OVERHEAD_CHARS = 160;

/**
 * Characters added around `max_chars` when a tool formats its model receipt.
 * Tools whose `max_chars` already bounds the full serialized payload still
 * need headroom for `recordToolResultHistory`'s failed-action prefix.
 */
function receiptEnvelopeOverheadChars(call: RuntimeV2NormalizedToolCall): number {
  if (call.name === "read_file") {
    const pathLen = readTargetForCall(call).length;
    return 900 + pathLen + FAILED_ACTION_PREFIX_OVERHEAD_CHARS;
  }
  if (call.name === "load_skill") {
    return 750 + FAILED_ACTION_PREFIX_OVERHEAD_CHARS;
  }
  if (call.name === "knowledge_search" || call.name === "knowledge_get_excerpt") {
    return 80 + FAILED_ACTION_PREFIX_OVERHEAD_CHARS;
  }
  return FAILED_ACTION_PREFIX_OVERHEAD_CHARS;
}

function buildSimulatedAssistantMessage(input: {
  readonly selectedCalls: readonly RuntimeV2NormalizedToolCall[];
  readonly deferredCalls: readonly RuntimeV2NormalizedToolCall[];
  readonly providerResult: Pick<RuntimeV2NormalizedProviderResult, "visibleText" | "providerAssistantReplay" | "providerToolCallIds">;
  readonly assistantReasoning: RuntimeV2LiveExecutionState["latestProviderAssistantReasoning"];
}): {
  readonly usesNativeReplay: boolean;
  readonly assistantMessage: AgentMessage;
  readonly deferredMessages: AgentMessage[];
} {
  const dummySelected = input.selectedCalls.map((call, idx) => ({
    ...call,
    id: `sim-selected-${idx}-${call.id}`,
  }));
  const dummyDeferred = input.deferredCalls.map((call, idx) => ({
    call: { ...call, id: `sim-deferred-${idx}-${call.id}` },
    actionIdentity: runtimeV2ProviderToolCallIdentity(call),
    status: "not_executed" as const,
    reasonCode: "provider_batch_deferred",
    feedback: "ACTION_NOT_EXECUTED: this call was deferred by batch ordering or matched a prior action. No new effect ran for this call. Reuse its committed result or propose it separately after observing the selected calls' results.",
  }));
  const replay = getProviderAssistantReplay(input.providerResult);
  if (replay) {
    const mapped = withProviderToolCallIds(
      {
        toolCalls: dummySelected,
        diagnostics: [],
        providerAssistantReplay: replay,
        actionReceipts: dummyDeferred,
      },
      [...input.selectedCalls, ...input.deferredCalls],
      [...dummySelected, ...dummyDeferred.map((item) => item.call)],
    );
    const native = providerAssistantHistory(mapped);
    if (native) {
      const deferredMessages: AgentMessage[] = dummyDeferred.map((receipt) => ({
        role: "tool",
        tool_call_id: receipt.call.id,
        content: `[runtime-v2 rejected action: ${receipt.actionIdentity}]\n${receipt.feedback}`,
      }));
      return { usesNativeReplay: true, assistantMessage: native, deferredMessages };
    }
  }
  const assistantMessage: AgentMessage = {
    role: "assistant",
    content: input.providerResult.visibleText || "",
    ...(input.assistantReasoning?.field === "reasoning_content"
      ? { reasoning_content: input.assistantReasoning.content }
      : input.assistantReasoning?.field === "reasoning"
        ? { reasoning: input.assistantReasoning.content }
        : {}),
    tool_calls: dummySelected.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.arguments) },
    })),
  };
  const deferredMessages: AgentMessage[] = dummyDeferred.flatMap((receipt) => [
    {
      role: "assistant",
      content: "",
      tool_calls: [{
        id: receipt.call.id,
        type: "function",
        function: { name: receipt.call.name, arguments: JSON.stringify(receipt.call.arguments) },
      }],
    },
    {
      role: "tool",
      tool_call_id: receipt.call.id,
      content: `[runtime-v2 rejected action: ${receipt.actionIdentity}]\n${receipt.feedback}`,
    },
  ]);
  return { usesNativeReplay: false, assistantMessage, deferredMessages };
}

interface MeasuredBatchBudget {
  readonly hasRoom: boolean;
  readonly perCallMaxChars: number;
  readonly freshReadCount: number;
  readonly remainingTokens: number;
}

function measureCandidateBatch(input: {
  readonly context: RuntimeV2NextRequestReadBudgetContext;
  readonly selectedCalls: readonly RuntimeV2NormalizedToolCall[];
  readonly discardedCalls: readonly RuntimeV2NormalizedToolCall[];
  readonly isFreshBounded: (call: RuntimeV2NormalizedToolCall) => boolean;
  readonly cachedReceiptFor: (call: RuntimeV2NormalizedToolCall) => string | null;
  readonly providerResult: Pick<RuntimeV2NormalizedProviderResult, "visibleText" | "providerAssistantReplay" | "providerToolCallIds">;
  readonly assistantReasoning: RuntimeV2LiveExecutionState["latestProviderAssistantReasoning"];
}): MeasuredBatchBudget {
  const { context, selectedCalls, discardedCalls, isFreshBounded, cachedReceiptFor } = input;
  const inputBudget = context.inputBudget!;
  const freshCalls = selectedCalls.filter(isFreshBounded);
  const readTargets = selectedCalls
    .filter((call) => call.name === "read_file" || call.name === "get_project_skeleton" || call.name === "get_file_outline")
    .map(readTargetForCall)
    .filter(Boolean);
  const fixedNextTokens = context.measureNextFixedTokens(readTargets);
  const simulated = buildSimulatedAssistantMessage({
    selectedCalls,
    deferredCalls: discardedCalls,
    providerResult: input.providerResult,
    assistantReasoning: input.assistantReasoning,
  });

  const cachedReplayMessages: AgentMessage[] = [];
  let nonReadReserveTokens = 0;
  let freshEnvelopeOverheadChars = 0;
  for (const call of selectedCalls) {
    if (isFreshBounded(call)) {
      freshEnvelopeOverheadChars += receiptEnvelopeOverheadChars(call);
      continue;
    }
    const cached = cachedReceiptFor(call);
    if (cached !== null) {
      cachedReplayMessages.push({
        role: "tool",
        tool_call_id: `sim-cached-${call.id}`,
        content: cached,
      });
    } else {
      nonReadReserveTokens += PER_TOOL_MESSAGE_OVERHEAD_TOKENS + Math.ceil(NON_READ_TOOL_RESERVE_CHARS / CHARS_PER_ESTIMATED_TOKEN);
    }
  }

  const baseRequiredMessages: AgentMessage[] = [
    ...context.protectedAnchorMessages,
    simulated.assistantMessage,
    ...cachedReplayMessages,
  ];
  const baseWithDeferredMessages: AgentMessage[] = [
    ...context.protectedAnchorMessages,
    ...(simulated.usesNativeReplay ? [] : simulated.deferredMessages),
    simulated.assistantMessage,
    ...(simulated.usesNativeReplay ? simulated.deferredMessages : []),
    ...cachedReplayMessages,
  ];

  const baseRequiredTokens =
    context.measureMessages(baseRequiredMessages) + fixedNextTokens + nonReadReserveTokens + SAFETY_TOKEN_MARGIN;
  const baseWithDeferredTokens =
    context.measureMessages(baseWithDeferredMessages) + fixedNextTokens + nonReadReserveTokens + SAFETY_TOKEN_MARGIN;

  const remainingTokensWithDeferred = inputBudget - baseWithDeferredTokens;
  const remainingTokensRequired = simulated.usesNativeReplay
    ? remainingTokensWithDeferred
    : inputBudget - baseRequiredTokens;

  const freshCount = freshCalls.length;
  if (freshCount === 0) {
    const remainingTokens = Math.max(remainingTokensWithDeferred, remainingTokensRequired);
    return {
      hasRoom: remainingTokens >= 0,
      perCallMaxChars: context.staticReadWindowChars,
      freshReadCount: 0,
      remainingTokens,
    };
  }
  const charsForTokens = (tokens: number): number => {
    const availableForFreshToolMessages =
      tokens - freshCount * PER_TOOL_MESSAGE_OVERHEAD_TOKENS;
    const totalContentCharsBudget =
      Math.floor(availableForFreshToolMessages * CHARS_PER_ESTIMATED_TOKEN) - freshEnvelopeOverheadChars;
    return Math.floor(totalContentCharsBudget / freshCount);
  };
  let effectiveRemainingTokens = remainingTokensWithDeferred > 0
    ? remainingTokensWithDeferred
    : remainingTokensRequired;
  let dynamicPerCall = charsForTokens(effectiveRemainingTokens);
  if (
    !simulated.usesNativeReplay &&
    freshCount === 1 &&
    dynamicPerCall < MIN_USEFUL_READ_WINDOW_CHARS &&
    remainingTokensRequired > remainingTokensWithDeferred
  ) {
    effectiveRemainingTokens = remainingTokensRequired;
    dynamicPerCall = charsForTokens(effectiveRemainingTokens);
  }
  const staticShare = Math.floor(context.staticReadWindowChars / freshCount);
  return {
    hasRoom: freshCalls.every((call) => payloadWindowChars(call, dynamicPerCall, staticShare) > 0),
    perCallMaxChars: dynamicPerCall,
    freshReadCount: freshCount,
    remainingTokens: effectiveRemainingTokens,
  };
}

export interface RuntimeV2BatchReadAllocation {
  readonly selectedCalls: RuntimeV2NormalizedToolCall[];
  readonly discardedCalls: RuntimeV2NormalizedToolCall[];
  readonly admittedReadWindowChars: number | null;
  readonly deferredForBudgetCount: number;
  readonly remainingTokens: number | null;
}

/**
 * Allocate per-call read/output char quotas from the next request's input budget,
 * splitting oversized concurrent read batches into `provider_batch_deferred`
 * follow-ups while keeping each admitted receipt lossless with intact cursors.
 */
export function allocateRuntimeV2BatchReadBudget(input: {
  readonly selectedCalls: readonly RuntimeV2NormalizedToolCall[];
  readonly discardedCalls: readonly RuntimeV2NormalizedToolCall[];
  readonly freshReadCalls: ReadonlySet<RuntimeV2NormalizedToolCall>;
  readonly coveredReadReceipts: ReadonlyMap<string, string>;
  readonly providerResult: Pick<RuntimeV2NormalizedProviderResult, "visibleText" | "providerAssistantReplay" | "providerToolCallIds">;
  readonly assistantReasoning: RuntimeV2LiveExecutionState["latestProviderAssistantReasoning"];
  readonly nextRequestReadBudget?: RuntimeV2NextRequestReadBudgetContext;
  readonly staticReadWindowChars: number;
  readonly estimateOnly?: boolean;
}): RuntimeV2BatchReadAllocation {
  const { nextRequestReadBudget } = input;
  const cachedReceiptFor = (call: RuntimeV2NormalizedToolCall): string | null =>
    input.freshReadCalls.has(call)
      ? null
      : input.coveredReadReceipts.get(runtimeV2ProviderToolCallIdentity(call)) ?? null;
  const isFreshBounded = (call: RuntimeV2NormalizedToolCall): boolean =>
    hasBoundedReceipt(call) && cachedReceiptFor(call) === null;

  if (!nextRequestReadBudget || nextRequestReadBudget.inputBudget === null ||
      !input.selectedCalls.some((call) => hasBoundedReceipt(call) || cachedReceiptFor(call) !== null)) {
    return {
      selectedCalls: [...input.selectedCalls],
      discardedCalls: [...input.discardedCalls],
      admittedReadWindowChars: null,
      deferredForBudgetCount: 0,
      remainingTokens: null,
    };
  }

  const measurePrefix = (count: number) => {
    const selectedCalls = input.selectedCalls.slice(0, count);
    const discardedCalls = [...input.discardedCalls, ...input.selectedCalls.slice(count)];
    const measured = measureCandidateBatch({
      context: nextRequestReadBudget,
      selectedCalls,
      discardedCalls,
      isFreshBounded,
      cachedReceiptFor,
      providerResult: input.providerResult,
      assistantReasoning: input.assistantReasoning,
    });
    return { selectedCalls, discardedCalls, ...measured };
  };
  let count = input.selectedCalls.length;
  let measured = measurePrefix(count);

  while (
    (!measured.hasRoom ||
      (measured.freshReadCount > 1 && measured.perCallMaxChars < MIN_USEFUL_READ_WINDOW_CHARS)) &&
    count > 1
  ) {
    // A retained command can be a prerequisite for later observations.
    // Keep the accepted prefix so budget cuts cannot bypass dependencies.
    count -= 1;
    measured = measurePrefix(count);
  }

  if (!measured.hasRoom && !input.estimateOnly) {
    throw new RuntimeContextBudgetExceededError(
      "RUNTIME_CONTEXT_BUDGET_EXCEEDED: the next request has no room for a minimum tool receipt",
    );
  }

  const staticShare = Math.floor(input.staticReadWindowChars / Math.max(1, measured.freshReadCount));
  const admittedWindow = (call: RuntimeV2NormalizedToolCall) =>
    payloadWindowChars(call, measured.perCallMaxChars, staticShare);
  const updatedSelected = measured.hasRoom
    ? measured.selectedCalls.map((call) => isFreshBounded(call)
        ? { ...call, admittedReadWindowChars: admittedWindow(call) }
        : call)
    : measured.selectedCalls;
  const admittedReadWindowChars = measured.hasRoom
    ? updatedSelected.find(isFreshBounded)?.admittedReadWindowChars ?? null
    : 0;

  return {
    selectedCalls: updatedSelected,
    discardedCalls: measured.discardedCalls,
    admittedReadWindowChars,
    deferredForBudgetCount: input.selectedCalls.length - count,
    remainingTokens: measured.remainingTokens,
  };
}

export { runtimeV2DeferredToolReceipts };

/** Compute preliminary per-call read share using next-request headroom before batch slicing. */
export function resolvePreliminaryRuntimeV2ReadShare(input: {
  readonly schedulingCalls: readonly RuntimeV2NormalizedToolCall[];
  readonly coveredReadReceipts: ReadonlyMap<string, string>;
  readonly providerResult: Pick<RuntimeV2NormalizedProviderResult, "visibleText" | "providerAssistantReplay" | "providerToolCallIds">;
  readonly assistantReasoning: RuntimeV2LiveExecutionState["latestProviderAssistantReasoning"];
  readonly nextRequestReadBudget?: RuntimeV2NextRequestReadBudgetContext;
  readonly staticReadWindowChars: number;
}): number {
  const staticShare = Math.floor(
    input.staticReadWindowChars / runtimeV2ParallelReadCount(input.schedulingCalls),
  );
  if (!input.nextRequestReadBudget) return staticShare;
  const preliminaryReadShare = allocateRuntimeV2BatchReadBudget({
    selectedCalls: input.schedulingCalls,
    discardedCalls: [],
    freshReadCalls: new Set(input.schedulingCalls),
    coveredReadReceipts: new Map(),
    providerResult: input.providerResult,
    assistantReasoning: input.assistantReasoning,
    nextRequestReadBudget: input.nextRequestReadBudget,
    staticReadWindowChars: input.staticReadWindowChars,
    estimateOnly: true,
  }).admittedReadWindowChars;
  return Math.min(staticShare, preliminaryReadShare ?? Infinity);
}

/** Allocate next-request read quotas for an admitted tool batch and log any split/reduction. */
export function admitRuntimeV2BatchWithReadBudget(input: {
  readonly batchAccepted: readonly RuntimeV2NormalizedToolCall[];
  readonly allCalls: readonly RuntimeV2NormalizedToolCall[];
  readonly batchFreshReadCalls?: readonly RuntimeV2NormalizedToolCall[];
  readonly batchSelection: string;
  readonly coveredReadReceipts: ReadonlyMap<string, string>;
  readonly providerResult: Pick<RuntimeV2NormalizedProviderResult, "visibleText" | "providerAssistantReplay" | "providerToolCallIds">;
  readonly assistantReasoning: RuntimeV2LiveExecutionState["latestProviderAssistantReasoning"];
  readonly nextRequestReadBudget?: RuntimeV2NextRequestReadBudgetContext;
  readonly staticReadWindowChars: number;
  readonly turnId: string;
  readonly runId: string;
  readonly logStoreEvent: RuntimeV2ExecutionPortsInput["logStoreEvent"];
}): {
  readonly selectedCalls: RuntimeV2NormalizedToolCall[];
  readonly discardedCalls: RuntimeV2NormalizedToolCall[];
  readonly freshReadCallKeys: ReadonlySet<string>;
} {
  const initialAcceptedSet = new Set(input.batchAccepted);
  const initialDiscarded = input.allCalls.filter((call) => !initialAcceptedSet.has(call));
  const freshReadCallKeys = new Set(
    (input.batchFreshReadCalls || []).map((call) => `${call.id}\u0000${call.name}`),
  );
  const freshReadCalls = new Set(
    input.batchAccepted.filter((call) => freshReadCallKeys.has(`${call.id}\u0000${call.name}`)),
  );
  const allocation = allocateRuntimeV2BatchReadBudget({
    selectedCalls: input.batchAccepted,
    discardedCalls: initialDiscarded,
    freshReadCalls,
    coveredReadReceipts: input.coveredReadReceipts,
    providerResult: input.providerResult,
    assistantReasoning: input.assistantReasoning,
    nextRequestReadBudget: input.nextRequestReadBudget,
    staticReadWindowChars: input.staticReadWindowChars,
  });
  if (allocation.discardedCalls.length > 0 || allocation.admittedReadWindowChars !== null) {
    if (
      allocation.deferredForBudgetCount > 0 ||
      (allocation.admittedReadWindowChars !== null &&
        allocation.admittedReadWindowChars <
          Math.floor(input.staticReadWindowChars / Math.max(1, runtimeV2ParallelReadCount(allocation.selectedCalls))))
    ) {
      input.logStoreEvent("runtime_v2_provider_batch_read_budget_allocated", {
        turnId: input.turnId,
        runId: input.runId,
        admittedReadWindowChars: allocation.admittedReadWindowChars,
        acceptedCallCount: allocation.selectedCalls.length,
        deferredForBudgetCount: allocation.deferredForBudgetCount,
        remainingTokens: allocation.remainingTokens,
      });
    }
  }
  if (allocation.discardedCalls.length > 0) {
    input.logStoreEvent("runtime_v2_provider_tool_batch_normalized", {
      turnId: input.turnId,
      runId: input.runId,
      acceptedToolName: allocation.selectedCalls[0]?.name || null,
      acceptedToolNames: allocation.selectedCalls.map((call) => call.name),
      discardedToolNames: allocation.discardedCalls.map((call) => call.name),
      batchSelection: input.batchSelection,
    });
  }
  return {
    selectedCalls: allocation.selectedCalls,
    discardedCalls: allocation.discardedCalls,
    freshReadCallKeys,
  };
}
