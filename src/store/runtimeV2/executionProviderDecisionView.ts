import type { AgentMessage } from "../../lib/agentMessages";
import {
  boundRuntimeMessageGroupsToInputBudget,
  isRuntimeContextBudgetExceededError,
} from "../../lib/runtimeContextBudget";
import { computeContextBudgets, estimateMessagesTokens } from "../../lib/contextTrim";
import type { RuntimeV2ProviderEffectFacts } from "./executionProviderEffectFacts";
import { fitKnowledgeHistory, knowledgeLookups, type KnowledgePart } from "./executionProviderKnowledgeTranscript";
import {
  pruneAlternativeRecoveryStaleExamplesAndFeedback,
  runtimeV2CurrentObjectiveIndex,
} from "./executionProviderFeedback";
import { runtimeDecisionAnchorIndices, type RuntimeV2DecisionViewAnchorOptions } from "./executionProviderAnchors";
import {
  collectTranscriptToolGroups,
  transcriptSourceWindows,
} from "./executionProviderSourceTranscript";
import { deduplicatedSourceWindows, minimumSourceWindowCover } from "./executionProviderSourceCover";
import { activeRuntimeV2SkillGuidanceWindows, runtimeV2EvictedSkillGuidanceNotice } from "./executionProviderSkillTranscript";
import { UPDATE_RUNTIME_V2_TASKS_TOOL_NAME } from "../../lib/runtime-v2";
import { WAIT_COMMAND_JOB } from "../../lib/commandJobs";
import { RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME } from "../../lib/runtime-v2/executionContract";
import {
  messageText,
  runtimeDecisionMessageCopy,
  parsedToolArguments,
  boundedCorrectiveFailureTarget,
  activeSourceWindows,
  coversReplayedSourceWindow,
  missingFrontierReplay,
  correctiveRecoverySourceWindows,
  hasUnmaterializedReplayInTail,
  partitionReplaySourcePriorities,
  decisionSourcePriorities,
  transcriptToolGroupMessages,
} from "./executionProviderDecisionSources";

export type RuntimeV2DecisionViewOptions = RuntimeV2DecisionViewAnchorOptions & {
  readonly workspace?: string;
  readonly pendingTargetPaths?: readonly string[];
};

const EXECUTE_COMPACTION_HYSTERESIS_MIN_BUDGET = 8_192;
const EXECUTE_COMPACTION_RECLAIM_RATIO = 0.72;
const MAX_EVICTED_COMMAND_SUMMARY_ENTRIES = 10;
const MAX_EVICTED_COMMAND_SUMMARY_CHARS = 1_500;
const MAX_EVICTED_COMMAND_TEXT_CHARS = 120;
const MAX_EVICTED_COMMAND_CWD_CHARS = 48;
const EVICTED_COMMAND_SUMMARY_HEADER = [
  "[runtime-v2 historical command summary — NOT source authority, NOT re-verification proof after subsequent edits]",
  "Earlier completed commands evicted during compaction (oldest to newest):",
].join("\n");

export type ExecuteCompactionInvalidationReason =
  | "boundary_mismatch"
  | "options_changed"
  | "workspace_cmd"
  | "corrective_failure"
  | "alt_feedback"
  | "unmaterialized_replay";

export type ExecuteCompactionDisposition =
  | "under_budget"
  | "reused"
  | "compacted_budget"
  | `compacted_invalidated:${ExecuteCompactionInvalidationReason}`;

export interface ExecuteHistoryCompactionState {
  prefixMessages: AgentMessage[];
  canonicalLength: number;
  canonicalHeadFingerprint: string;
  canonicalBoundaryFingerprint: string;
  prunedStaleExamples: boolean;
  preferWorkset: boolean;
  postWriteSourceCallIdsInPrefix: string[];
  latestWorkspaceCommandId: string | null;
  latestWorkspaceCommandObservedFingerprint: string;
  correctiveFailureCallIds: string[];
  lastDisposition: ExecuteCompactionDisposition | null;
}

export function createExecuteHistoryCompactionState(): ExecuteHistoryCompactionState {
  return {
    prefixMessages: [],
    canonicalLength: 0,
    canonicalHeadFingerprint: "",
    canonicalBoundaryFingerprint: "",
    prunedStaleExamples: false,
    preferWorkset: false,
    postWriteSourceCallIdsInPrefix: [],
    latestWorkspaceCommandId: null,
    latestWorkspaceCommandObservedFingerprint: "",
    correctiveFailureCallIds: [],
    lastDisposition: null,
  };
}

function resetExecuteCompactionState(state: ExecuteHistoryCompactionState): void {
  state.prefixMessages = [];
  state.canonicalLength = 0;
  state.canonicalHeadFingerprint = "";
  state.canonicalBoundaryFingerprint = "";
  state.prunedStaleExamples = false;
  state.preferWorkset = false;
  state.postWriteSourceCallIdsInPrefix = [];
  state.latestWorkspaceCommandId = null;
  state.latestWorkspaceCommandObservedFingerprint = "";
  state.correctiveFailureCallIds = [];
  state.lastDisposition = null;
}

function sanitizeSingleLineSummaryText(value: unknown, maxChars: number): string {
  const cleaned = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function summarizeEvictedCommandStatus(
  callId: string,
  toolName: string,
  resultText: string,
  effects?: RuntimeV2ProviderEffectFacts,
): string | null {
  const trimmed = resultText.trim();
  if (
    !trimmed ||
    trimmed.startsWith("ACTION_NOT_EXECUTED:") ||
    trimmed.startsWith("TOOL_BLOCKED:") ||
    trimmed.startsWith("TOOL_NOT_EXECUTED:") ||
    trimmed.startsWith("VALIDATION_TOOL_REJECTED:") ||
    trimmed.startsWith("UNKNOWN_TOOL:")
  ) {
    return null;
  }
  let exitCode: number | null = null;
  const headerExit = /^exitCode:\s*(-?\d+)(?:\r?\n|$)/.exec(trimmed);
  if (headerExit) {
    const parsed = Number(headerExit[1]);
    if (Number.isInteger(parsed)) exitCode = parsed;
  } else if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const rawExit = parsed.exitCode ?? parsed.exit_code;
      if (typeof rawExit === "number" && Number.isInteger(rawExit)) {
        exitCode = rawExit;
      } else if (toolName === "run_isolated_test" && typeof parsed.outcome === "string" && parsed.outcome.trim()) {
        const outcome = sanitizeSingleLineSummaryText(parsed.outcome, 32);
        return effects?.failedToolCallIds?.has(callId) ? `failed:${outcome}` : outcome;
      }
    } catch {
      // Fall through to ledger/text status.
    }
  }
  if (effects?.failedValidationToolCallIds?.has(callId)) {
    return exitCode !== null ? `validation_failed exit=${exitCode}` : "validation_failed";
  }
  if (effects?.failedToolCallIds?.has(callId)) {
    return exitCode !== null ? `failed exit=${exitCode}` : "failed";
  }
  if (exitCode !== null) {
    return `exit=${exitCode}`;
  }
  if (/^error\b/i.test(trimmed)) {
    return "failed";
  }
  return "completed";
}

function buildEvictedCommandSummaryNote(
  canonicalMessages: readonly AgentMessage[],
  retainedMessages: readonly AgentMessage[],
  effects: RuntimeV2ProviderEffectFacts | undefined,
  budgetLimit: number,
  measureMessages: (messages: AgentMessage[]) => number,
): AgentMessage | null {
  const groups = collectTranscriptToolGroups(canonicalMessages);
  if (groups.length === 0) return null;
  let latestMutationOrder = -1;
  for (const group of groups) {
    if (group.calls.some((call) => (effects?.committedMutationTargetsByToolCallId.get(call.id)?.length || 0) > 0)) {
      latestMutationOrder = Math.max(latestMutationOrder, group.order);
    }
  }
  const retainedCallIds = new Set(
    retainedMessages.flatMap((message) =>
      message.role === "tool" && message.tool_call_id ? [message.tool_call_id] : []
    ),
  );
  const latestWorkspaceCmdId = effects?.latestWorkspaceCommand?.id ?? null;
  const deduped = new Map<string, { readonly callId: string; readonly line: string }>();
  for (const group of groups) {
    for (const call of group.calls) {
      const toolName = call.function.name;
      const isCommandOrValidation =
        toolName === "run_command" ||
        toolName === "run_isolated_test" ||
        effects?.postMutationCheckToolCallIds?.has(call.id) === true ||
        effects?.failedValidationToolCallIds?.has(call.id) === true;
      if (!isCommandOrValidation) continue;
      if (effects?.unexecutedToolCallIds?.has(call.id)) continue;
      const result = group.resultsByCallId.get(call.id);
      if (!result) continue;
      const status = summarizeEvictedCommandStatus(call.id, toolName, messageText(result), effects);
      if (!status) continue;
      const args = parsedToolArguments(call.function.arguments);
      const rawCommand = String(
        args.command ?? args.cmd ?? (toolName === "run_isolated_test" ? "run_isolated_test" : toolName),
      ).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
      if (!rawCommand) continue;
      const commandText = sanitizeSingleLineSummaryText(rawCommand, MAX_EVICTED_COMMAND_TEXT_CHARS);
      const rawCwd = typeof args.cwd === "string"
        ? args.cwd.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()
        : "";
      const cwd = rawCwd ? sanitizeSingleLineSummaryText(rawCwd, MAX_EVICTED_COMMAND_CWD_CHARS) : "";
      const preEdit = group.order < latestMutationOrder ? ", pre-edit" : "";
      const cwdPart = cwd ? `cwd=${cwd} | ` : "";
      const line = `- [${status}${preEdit}] ${cwdPart}${commandText}`;
      const key = `${toolName}\0${rawCwd}\0${rawCommand}`;
      deduped.delete(key);
      deduped.set(key, { callId: call.id, line });
    }
  }
  const evictedLines = [...deduped.values()]
    .filter((entry) => entry.callId !== latestWorkspaceCmdId && !retainedCallIds.has(entry.callId))
    .map((entry) => entry.line)
    .slice(-MAX_EVICTED_COMMAND_SUMMARY_ENTRIES);
  if (evictedLines.length === 0) return null;
  for (let start = 0; start < evictedLines.length; start += 1) {
    const content = `${EVICTED_COMMAND_SUMMARY_HEADER}\n${evictedLines.slice(start).join("\n")}`;
    if (content.length > MAX_EVICTED_COMMAND_SUMMARY_CHARS) continue;
    const note: AgentMessage = {
      role: "system",
      runtimeSystemOrigin: "main_runtime_v2",
      content,
    };
    if (measureMessages([...retainedMessages, note]) <= budgetLimit) {
      return note;
    }
  }
  return null;
}

function messageFingerprint(message: AgentMessage | undefined): string {
  return message ? JSON.stringify(message) : "";
}

function collectPostWriteSourceCallIds(
  messages: readonly AgentMessage[],
  effects?: RuntimeV2ProviderEffectFacts,
): string[] {
  const ids: string[] = [];
  for (const message of messages) {
    if (
      message.role === "tool" &&
      typeof message.content === "string" &&
      message.content.includes("\nREAD_FILE_RESULT\n") &&
      message.tool_call_id &&
      effects?.committedMutationTargetsByToolCallId.has(message.tool_call_id)
    ) {
      ids.push(message.tool_call_id);
    }
  }
  return ids;
}

function stickyExecutePrefixInvalidationReason(
  messages: readonly AgentMessage[],
  options: {
    readonly preferWorkset?: boolean;
    readonly pruneStaleExamplesForAlternativeRecovery?: boolean;
    readonly workspace?: string;
  },
  effects: RuntimeV2ProviderEffectFacts | undefined,
  stickyState: ExecuteHistoryCompactionState,
): ExecuteCompactionInvalidationReason | null {
  if (messages.length < stickyState.canonicalLength) return "boundary_mismatch";
  if (messageFingerprint(messages[0]) !== stickyState.canonicalHeadFingerprint) return "boundary_mismatch";
  if (messageFingerprint(messages[stickyState.canonicalLength - 1]) !== stickyState.canonicalBoundaryFingerprint) {
    return "boundary_mismatch";
  }
  if (Boolean(options.pruneStaleExamplesForAlternativeRecovery) !== stickyState.prunedStaleExamples) {
    return "options_changed";
  }
  if (Boolean(options.preferWorkset) !== stickyState.preferWorkset) return "options_changed";
  const rawTail = messages.slice(stickyState.canonicalLength);
  if (rawTail[0]?.role === "tool") return "boundary_mismatch";
  if (effects?.latestWorkspaceCommand) {
    const cmdId = effects.latestWorkspaceCommand.id;
    const obsFp = JSON.stringify(effects.latestWorkspaceCommand.observed);
    if (
      stickyState.prefixMessages.some((message) => message.role === "tool" && message.tool_call_id === cmdId) &&
      (stickyState.latestWorkspaceCommandId !== cmdId || stickyState.latestWorkspaceCommandObservedFingerprint !== obsFp)
    ) {
      return "workspace_cmd";
    }
    if (
      stickyState.postWriteSourceCallIdsInPrefix.some((id) =>
        effects.invalidatedSourceReadToolCallIds?.has(id) &&
        effects.committedMutationTargetsByToolCallId.has(id)
      )
    ) {
      return "workspace_cmd";
    }
  }
  if (effects?.correctiveMutationFailureToolCallIds?.size) {
    const prev = new Set(stickyState.correctiveFailureCallIds);
    if ([...effects.correctiveMutationFailureToolCallIds].some((id) => !prev.has(id))) {
      return "corrective_failure";
    }
  }
  if (
    options.pruneStaleExamplesForAlternativeRecovery &&
    rawTail.some((message) => message.role === "system" && messageText(message).startsWith("[runtime-v2 provider feedback:")) &&
    stickyState.prefixMessages.some((message) => message.role === "system" && messageText(message).startsWith("[runtime-v2 provider feedback:"))
  ) {
    return "alt_feedback";
  }
  if (hasUnmaterializedReplayInTail(rawTail, stickyState.prefixMessages, effects, options.workspace)) {
    return "unmaterialized_replay";
  }
  return null;
}

/**
 * Project the live protocol transcript into a causal decision workset.
 *
 * The active prompt is not a history archive. It contains the deduplicated
 * exact source workset for the current mutation boundary, the latest committed
 * mutation for each target, and the latest result of each distinct action
 * after that boundary. A redundant frontier read remains as a compact causal
 * acknowledgment beside the earlier exact source that already covers it.
 */
function projectRuntimeV2Decision(
  messages: readonly AgentMessage[],
  effects?: RuntimeV2ProviderEffectFacts,
  options: RuntimeV2DecisionViewOptions & {
    retainFrontierReplays?: boolean;
    retainEarlierSources?: boolean;
    retainKnowledge?: boolean;
    diagnosticSourceHints?: readonly { target: string; line: number }[];
  } = {},
) {
  const groups = collectTranscriptToolGroups(messages);
  const frontier = groups[groups.length - 1] || null;
  const sourceWindows = groups.flatMap((group) =>
    group.calls.flatMap(call => transcriptSourceWindows(group, call, effects, options.workspace))
  );
  const { windows, replayRecoveryVersionsByPath, replayRecoveryOrderByPath } = activeSourceWindows(groups, effects, options.workspace);
  const frontierReplayedSources = frontier
    ? sourceWindows.filter((source) => source.order === frontier.order && source.replayed)
    : [];
  const correctiveRecoverySources = correctiveRecoverySourceWindows(
    groups,
    sourceWindows,
    effects,
  );
  const correctiveRecoveryCallIds = new Set(correctiveRecoverySources.map((source) => source.callId));
  const activeSources = minimumSourceWindowCover(
    deduplicatedSourceWindows([
      ...windows,
      // Include visible windows verified against the later write even
      // when the write receipt itself supplies only a delta.
      ...sourceWindows.filter(source =>
        effects?.sourceReadVersionsByToolCallId.get(source.callId)?.laterWriteVersion === source.version
      ),
      ...correctiveRecoverySources,
    ]),
  );
  const activeSourceCallIds = new Set(
    activeSources.map((source) => source.callId),
  );
  const latestCommittedCallIdByTarget = new Map<string, {
    readonly callId: string;
    readonly order: number;
  }>();
  let latestUpdateTasksCallId: string | null = null;
  let latestExecutionContractCallId: string | null = null;
  const latestCommandJobCallIdByJobId = new Map<string, string>();
  for (const group of groups) {
    for (const call of group.calls) {
      if (
        call.function.name === WAIT_COMMAND_JOB &&
        !effects?.unexecutedToolCallIds?.has(call.id)
      ) {
        const parsed = parsedToolArguments(call.function.arguments);
        const jobId = typeof parsed.job_id === "string" && parsed.job_id.trim()
          ? parsed.job_id.trim()
          : call.id;
        latestCommandJobCallIdByJobId.set(jobId, call.id);
      }
      if (
        call.function.name === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME &&
        !effects?.failedToolCallIds?.has(call.id) &&
        !effects?.unexecutedToolCallIds?.has(call.id)
      ) {
        latestUpdateTasksCallId = call.id;
      }
      if (
        call.function.name === RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME &&
        !effects?.failedToolCallIds?.has(call.id)
      ) {
        latestExecutionContractCallId = call.id;
      }
      for (
        const target of
          effects?.committedMutationTargetsByToolCallId.get(call.id) || []
      ) {
        latestCommittedCallIdByTarget.set(target, {
          callId: call.id,
          order: group.order,
        });
      }
    }
  }
  const latestMutationOrder = Math.max(
    -1,
    ...[...latestCommittedCallIdByTarget.values()]
      .map((entry) => entry.order),
  );
  let latestFailedValidation: {
    readonly callId: string;
    readonly order: number;
  } | null = null;
  let latestCorrectiveMutationFailure: {
    readonly callId: string;
    readonly order: number;
  } | null = null;
  for (const group of groups) {
    if (group.order < latestMutationOrder) continue;
    for (const call of group.calls) {
      if (effects?.failedValidationToolCallIds?.has(call.id)) {
        latestFailedValidation = {
          callId: call.id,
          order: group.order,
        };
      }
      if (
        effects?.correctiveMutationFailureToolCallIds?.has(call.id)
      ) {
        latestCorrectiveMutationFailure = {
          callId: call.id,
          order: group.order,
        };
      }
    }
  }
  const correctiveMutationFailureInstruction = (() => {
    if (!latestCorrectiveMutationFailure) return null;
    const owner = groups.find((group) =>
      group.calls.some((call) =>
        call.id === latestCorrectiveMutationFailure?.callId
      )
    );
    const call = owner?.calls.find((candidate) =>
      candidate.id === latestCorrectiveMutationFailure?.callId
    );
    const result = owner?.resultsByCallId.get(
      latestCorrectiveMutationFailure.callId,
    );
    const diagnostic = result ? messageText(result).trim() : "";
    if (!call || !diagnostic) return null;
    const args = parsedToolArguments(call.function.arguments);
    const rejection = effects?.correctiveMutationRequirementsByToolCallId?.get(call.id);
    const target = boundedCorrectiveFailureTarget(
      rejection?.target || args.path || args.file_path || args.target,
    );
    return {
      role: "system" as const,
      runtimeSystemOrigin: "main_runtime_v2" as const,
      content: [
        "[runtime-v2 corrective mutation feedback]",
        "ACTION_NOT_EXECUTED: the latest workspace mutation was rejected and changed no files.",
        target ? `target: ${target}` : "",
        "effect: none",
        "Keep this exact diagnostic active across recovery reads. Propose a focused mutation using the exact current source visible in this decision.",
        "If a later read_file result already supplies the relevant current window, use that result directly.",
        // The newest exchange is indivisible and protected by the context
        // budget. Keep its exact result in the tool channel once. A later
        // read can evict an older pair, which still needs a bounded fallback.
        owner === frontier ? "" : diagnostic.slice(0, 6_000),
      ].filter(Boolean).join("\n"),
    };
  })();
  const originals = activeSources.filter(source => !source.replayed);
  const omittedFrontierReplayedSources = options.retainFrontierReplays ? [] :
    frontierReplayedSources.filter(replayed => coversReplayedSourceWindow(originals, replayed));
  const omittedFrontierReplayedCallIds = new Set(omittedFrontierReplayedSources.map((source) => source.callId));
  const selectedCallIds = new Set([
    ...activeSourceCallIds,
    ...(effects?.latestWorkspaceCommand ? [effects.latestWorkspaceCommand.id] : []),
    ...(effects?.postMutationCheckToolCallIds ? [...effects.postMutationCheckToolCallIds] : []),
    ...activeRuntimeV2SkillGuidanceWindows(messages).map((window) => window.callId),
    ...(latestUpdateTasksCallId ? [latestUpdateTasksCallId] : []),
    ...(latestExecutionContractCallId ? [latestExecutionContractCallId] : []),
    ...latestCommandJobCallIdByJobId.values(),
    ...[...latestCommittedCallIdByTarget.values()]
      .map((entry) => entry.callId),
    ...(latestFailedValidation
      ? [latestFailedValidation.callId]
      : []),
    ...(latestCorrectiveMutationFailure
      ? [latestCorrectiveMutationFailure.callId]
      : []),
    ...(frontier?.calls || []).filter(call => !omittedFrontierReplayedCallIds.has(call.id)).map(call => call.id),
  ]);
  const secondaryMessages = new Set<AgentMessage>();
  const expansions = new Map<AgentMessage[], AgentMessage[]>();
  const { pendingTargetCallIds, spareIds, diagnosticIds, focusedSources, continuationIds } = decisionSourcePriorities({
    options, effects, sourceWindows, activeSources, latestCommittedCallIdByTarget,
  });
  for (const id of pendingTargetCallIds) selectedCallIds.add(id);
  const compactSourceByCallId = new Map(
    sourceWindows
      .filter((source) =>
        selectedCallIds.has(source.callId) &&
        !(source.replayed && source.order === frontier?.order) &&
        !activeSourceCallIds.has(source.callId) &&
        !pendingTargetCallIds.has(source.callId)
      )
      .map((source) => [source.callId, source]),
  );
  const hardBudgetToolCallIds = new Set<string>(
    [latestFailedValidation?.callId, latestCorrectiveMutationFailure?.callId].filter((id): id is string => Boolean(id)),
  );
  const anchors = runtimeDecisionAnchorIndices(messages, options);
  const knowledge = knowledgeLookups(groups, options.retainKnowledge ? effects?.knowledge : undefined);
  const orderedParts: Array<KnowledgePart & { order: number }> = [...anchors].map((index) => ({
    order: index,
    messages: [messages[index]!],
  }));
  for (const group of groups) {
    const selected = new Set(group.calls.filter(call => selectedCallIds.has(call.id)).map(call => call.id));
    const spare = group.calls.filter(call => spareIds.has(call.id) && !selected.has(call.id));
    const lookups = knowledge.size ? group.calls.flatMap(call => knowledge.get(call.id) ?? []) : [];
    if (!selected.size && !spare.length && !lookups.length) continue;
    const project = (ids: Set<string>) => transcriptToolGroupMessages(
      group, ids, compactSourceByCallId, group === frontier,
      new Set(latestCorrectiveMutationFailure?.callId ? [latestCorrectiveMutationFailure.callId] : []),
    );
    let primary = project(selected);
    if (spare.length) {
      const expanded = project(new Set([...selected, ...spare.map(call => call.id)]));
      if (primary.length) expansions.set(primary, expanded);
      else {
        secondaryMessages.add(expanded[0]!);
        primary = expanded;
      }
    }
    orderedParts.push({ order: group.order, messages: primary, ...(lookups.length ? { lookups, project } : {}) });
  }
  if (correctiveMutationFailureInstruction) {
    orderedParts.push({
      order: messages.length + 1,
      messages: [correctiveMutationFailureInstruction],
    });
  }
  orderedParts.sort((left, right) => left.order - right.order);
  // A cache hit reuses the original receipt. Promote only frontier replays
  // and active corrective/guidance sources into hard-budget priority so
  // older post-mutation replays remain recency-ordered under the reclaim cap.
  const {
    priorityToolCallIds,
    reclaimPriorityToolCallIds,
    priorityOrderByToolCallId,
  } = partitionReplaySourcePriorities({
    activeSources,
    frontierReplayedSources: omittedFrontierReplayedSources,
    replayRecoveryVersionsByPath,
    replayRecoveryOrderByPath,
    correctiveRecoveryCallIds,
    promoteAllActive: Boolean(options.pruneStaleExamplesForAlternativeRecovery),
  });
  // A hard limit alone doesn't help if lower-priority groups consume
  // the space first. Rank the failure receipt before the source it cites.
  for (const id of hardBudgetToolCallIds) {
    priorityToolCallIds.add(id);
    priorityOrderByToolCallId.set(id, Number.MAX_SAFE_INTEGER);
  }
  for (const id of diagnosticIds) priorityToolCallIds.add(id);
  for (const id of continuationIds) reclaimPriorityToolCallIds.add(id);
  // Budget one recent verified window per target before retaining extra
  // pages of the same file. Keep the latest write when the body was evicted.
  for (const { callId, order, pending } of focusedSources) {
    reclaimPriorityToolCallIds.add(callId);
    if (pending && !priorityToolCallIds.has(callId)) priorityOrderByToolCallId.set(callId, messages.length + order);
  }
  return {
    messages: orderedParts.flatMap(part => part.messages),
    priorityToolCallIds,
    reclaimPriorityToolCallIds,
    priorityOrderByToolCallId,
    omittedFrontierReplayedSources,
    pendingTargetCallIds,
    hardBudgetToolCallIds,
    secondaryMessages,
    expansions,
    knowledgeParts: knowledge.size ? orderedParts : undefined,
  };
}

export function buildRuntimeV2DecisionView(
  messages: readonly AgentMessage[],
  effects?: RuntimeV2ProviderEffectFacts,
  options: RuntimeV2DecisionViewOptions = {},
): AgentMessage[] {
  return projectRuntimeV2Decision(runtimeDecisionMessageCopy(messages, effects), effects, options).messages;
}

export function boundRuntimeV2ProviderConversation(
  messages: readonly AgentMessage[],
  options: {
    readonly contextLimit: number;
    readonly reservedOutputTokens: number;
    readonly inputBudget?: number;
    readonly preferWorkset?: boolean;
    readonly pruneStaleExamplesForAlternativeRecovery?: boolean;
    readonly stickyState?: ExecuteHistoryCompactionState;
    readonly pendingTargetPaths?: readonly string[];
    readonly diagnosticSourceHints?: readonly { target: string; line: number }[];
    readonly workspace?: string;
    readonly measureMessages?: (messages: AgentMessage[]) => number;
  },
  effects?: RuntimeV2ProviderEffectFacts,
): AgentMessage[] {
  const canonicalMessages = messages;
  const inputBudget = options.inputBudget ?? computeContextBudgets(
    options.contextLimit, options.reservedOutputTokens,
  ).inputBudget;
  const measureMessages = options.measureMessages || estimateMessagesTokens;
  const stickyState = options.stickyState;
  const hasPriorSticky = Boolean(stickyState && stickyState.canonicalLength > 0 && stickyState.prefixMessages.length > 0);
  const invalidationReason = hasPriorSticky && stickyState
    ? stickyExecutePrefixInvalidationReason(canonicalMessages, options, effects, stickyState)
    : null;
  if (hasPriorSticky && stickyState && invalidationReason === null) {
    const rawTail = canonicalMessages.slice(stickyState.canonicalLength);
    const processedTail = runtimeDecisionMessageCopy(rawTail, effects, {
      stripInvalidatedPostWriteSource: Boolean(effects?.latestWorkspaceCommand),
    });
    const candidate = [...stickyState.prefixMessages, ...processedTail];
    if (measureMessages(candidate) <= inputBudget) {
      stickyState.lastDisposition = "reused";
      return candidate;
    }
  }
  const fastMessages = runtimeDecisionMessageCopy(canonicalMessages, effects, {
    stripInvalidatedPostWriteSource: Boolean(effects?.latestWorkspaceCommand),
  });
  const prunedFastMessages = options.pruneStaleExamplesForAlternativeRecovery
    ? pruneAlternativeRecoveryStaleExamplesAndFeedback(fastMessages)
    : fastMessages;
  // A compacted session whose prefix was invalidated must re-compact. Falling
  // back to the uncompacted history only because it fits would rewrite the
  // whole prefix and sit at the budget edge.
  const retainStickyCompaction = Boolean(
    hasPriorSticky && stickyState && canonicalMessages.length >= stickyState.canonicalLength,
  );
  if (!options.preferWorkset && !retainStickyCompaction && measureMessages([...prunedFastMessages]) <= inputBudget) {
    if (stickyState) {
      if (stickyState.canonicalLength > 0) resetExecuteCompactionState(stickyState);
      stickyState.lastDisposition = "under_budget";
    }
    return [...prunedFastMessages];
  }
  const reclaimBudget = stickyState && inputBudget >= EXECUTE_COMPACTION_HYSTERESIS_MIN_BUDGET
    ? Math.floor(inputBudget * EXECUTE_COMPACTION_RECLAIM_RATIO)
    : inputBudget;
  messages = runtimeDecisionMessageCopy(canonicalMessages, effects, {
    stripInvalidatedPostWriteSource: true,
  });
  if (options.pruneStaleExamplesForAlternativeRecovery) {
    messages = pruneAlternativeRecoveryStaleExamplesAndFeedback(messages);
  }
  const project = (retainFrontierReplays: boolean) => projectRuntimeV2Decision(messages, effects, {
    ...options,
    retainFrontierReplays,
    retainEarlierSources: !options.preferWorkset && !options.pruneStaleExamplesForAlternativeRecovery,
    retainKnowledge: true,
  });
  const fit = (projection: ReturnType<typeof project>) => {
    const {
      messages: decision,
      priorityToolCallIds,
      reclaimPriorityToolCallIds,
      priorityOrderByToolCallId,
      omittedFrontierReplayedSources,
      pendingTargetCallIds,
      hardBudgetToolCallIds,
      secondaryMessages,
      expansions,
      knowledgeParts,
    } = projection;
    const guidance = activeRuntimeV2SkillGuidanceWindows(decision);
    for (const window of guidance) priorityToolCallIds.add(window.callId);
    const objectiveIndex = runtimeV2CurrentObjectiveIndex(decision);
    const priorityMessages = new Set(decision.slice(0, Math.max(0, objectiveIndex))
      .filter(message => message.role === "assistant" && !message.tool_calls?.length));
    const evictedIds = new Set<string>();
    // A notice consumes input tokens too. Recompute from the same canonical
    // projection until every newly evicted window is represented. The set grows
    // monotonically and contains only the finite actually-read guidance set.
    while (true) {
      const evicted = guidance.filter((window) => evictedIds.has(window.callId));
      const candidates = evicted.length
        ? [...decision, runtimeV2EvictedSkillGuidanceNotice(evicted)] : decision;
      const boundOpts = {
        priorityToolCallIds,
        reclaimPriorityToolCallIds,
        secondaryPriorityToolCallIds: pendingTargetCallIds,
        hardBudgetToolCallIds,
        priorityOrderByToolCallId,
        priorityMessages,
        secondaryMessages,
        reclaimTargetBudget: reclaimBudget,
        measureMessages,
      };
      let bounded: AgentMessage[];
      try {
        bounded = boundRuntimeMessageGroupsToInputBudget(candidates, inputBudget, boundOpts);
      } catch (error) {
        if (!isRuntimeContextBudgetExceededError(error) || !omittedFrontierReplayedSources.length) throw error;
        return null;
      }
      if (missingFrontierReplay(bounded, omittedFrontierReplayedSources, effects, options.workspace)) return null;
      const visibleIds = new Set(bounded.flatMap((message) => message.tool_calls?.map((call) => call.id) || []));
      const newlyEvicted = guidance.filter((window) => !visibleIds.has(window.callId) && !evictedIds.has(window.callId));
      if (!newlyEvicted.length) {
        // Restore siblings in their original assistant/tool exchange only when
        // the entire expanded group fits without evicting higher-priority facts.
        for (const [primary, expanded] of [...expansions].reverse()) {
          const index = bounded.indexOf(primary[0]!);
          if (index < 0) continue;
          const candidate = [...bounded.slice(0, index), ...expanded, ...bounded.slice(index + primary.length)];
          if (measureMessages(candidate) <= reclaimBudget) bounded = candidate;
        }
        return knowledgeParts
          ? fitKnowledgeHistory(bounded, knowledgeParts, expansions, reclaimBudget, measureMessages)
          : bounded;
      }
      for (const window of newlyEvicted) evictedIds.add(window.callId);
    }
  };
  // Retry at most once, protecting the original frontier group in place.
  // Appending a second assistant turn would split siblings and could leave
  // a read invisible when older optional groups consumed the remaining room.
  const finalMessages = fit(project(false)) ?? fit(project(true))!;
  const summaryNote = buildEvictedCommandSummaryNote(
    canonicalMessages,
    finalMessages,
    effects,
    Math.min(reclaimBudget, inputBudget),
    measureMessages,
  );
  const compactedMessages = summaryNote ? [...finalMessages, summaryNote] : finalMessages;
  if (stickyState) {
    stickyState.prefixMessages = [...compactedMessages];
    stickyState.canonicalLength = canonicalMessages.length;
    stickyState.canonicalHeadFingerprint = messageFingerprint(canonicalMessages[0]);
    stickyState.canonicalBoundaryFingerprint = messageFingerprint(canonicalMessages[canonicalMessages.length - 1]);
    stickyState.prunedStaleExamples = Boolean(options.pruneStaleExamplesForAlternativeRecovery);
    stickyState.preferWorkset = Boolean(options.preferWorkset);
    stickyState.postWriteSourceCallIdsInPrefix = collectPostWriteSourceCallIds(compactedMessages, effects);
    stickyState.latestWorkspaceCommandId = effects?.latestWorkspaceCommand?.id ?? null;
    stickyState.latestWorkspaceCommandObservedFingerprint = JSON.stringify(effects?.latestWorkspaceCommand?.observed ?? []);
    stickyState.correctiveFailureCallIds = [...(effects?.correctiveMutationFailureToolCallIds || [])];
    stickyState.lastDisposition = invalidationReason
      ? `compacted_invalidated:${invalidationReason}`
      : "compacted_budget";
  }
  return compactedMessages;
}
