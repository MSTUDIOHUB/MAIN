import type { AgentMessage } from "../../lib/agentMessages";
import { boundRuntimeMessageGroupsToInputBudget } from "../../lib/runtimeContextBudget";
import { computeContextBudgets, estimateMessagesTokens } from "../../lib/contextTrim";
import type { RuntimeV2ProviderEffectFacts } from "./executionProviderEffectFacts";
import { fitKnowledgeHistory, knowledgeLookups, type KnowledgePart } from "./executionProviderKnowledgeTranscript";
import { pruneAlternativeRecoveryStaleExamplesAndFeedback, runtimeV2CurrentObjectiveIndex } from "./executionProviderFeedback";
import {
  runtimeDecisionAnchorIndices,
  type RuntimeV2DecisionViewAnchorOptions,
} from "./executionProviderAnchors";
import {
  collectTranscriptToolGroups,
  sourceTargetsOverlap,
  transcriptSourceWindow,
  type RuntimeV2TranscriptSourceWindow,
  type RuntimeV2TranscriptToolGroup,
} from "./executionProviderSourceTranscript";
import { isVerifiedMaterializedReplayWindow } from "./executionProviderSourceCoverage";
import { sameRuntimeV2File } from "../../lib/runtime-v2/fileIdentity";
import {
  deduplicatedSourceWindows,
  minimumSourceWindowCover,
  sourceWindowsExtendContinuousCoverage,
} from "./executionProviderSourceCover";
import {
  activeRuntimeV2SkillGuidanceWindows,
  runtimeV2EvictedSkillGuidanceNotice,
} from "./executionProviderSkillTranscript";
import {
  UPDATE_RUNTIME_V2_TASKS_TOOL_NAME,
} from "../../lib/runtime-v2";
import { WAIT_COMMAND_JOB } from "../../lib/commandJobs";
import {
  RECORD_RUNTIME_V2_EXECUTION_CONTRACT_TOOL_NAME,
} from "../../lib/runtime-v2/executionContract";

function messageText(message: AgentMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

/** A patch receipt records what ran even after the attached source expires. */
function withoutPostWriteSource(result: AgentMessage): AgentMessage {
  if (typeof result.content !== "string") return result;
  const start = result.content.indexOf("\nREAD_FILE_RESULT\n");
  return start < 0 ? result : { ...result, content: result.content.slice(0, start) };
}

const EMPTY_ASSISTANT_PROTOCOL_KEYS = new Set([
  "role", "content", "tool_calls", "reasoning_content", "reasoning",
]);

/** UI feedback keeps an empty assistant boundary in canonical history so an
 * error cannot attach to an unrelated draft. It carries no provider input.
 * Preserve opaque metadata and every nonempty protocol field conservatively. */
function runtimeDecisionMessageCopy(
  messages: readonly AgentMessage[],
  effects?: RuntimeV2ProviderEffectFacts,
  options?: { readonly stripInvalidatedPostWriteSource?: boolean },
): AgentMessage[] {
  const stripInvalidated = options?.stripInvalidatedPostWriteSource !== false;
  const selected: AgentMessage[] = [];
  const feedbackSeen = new Set<string>();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (
      message.role === "assistant" &&
      (message.content === "" ||
        (Array.isArray(message.content) && message.content.length === 0)) &&
      (message.tool_calls === undefined ||
        (Array.isArray(message.tool_calls) && message.tool_calls.length === 0)) &&
      (message.reasoning_content === undefined || message.reasoning_content === "") &&
      (message.reasoning === undefined || message.reasoning === "") &&
      Object.keys(message).every((key) => EMPTY_ASSISTANT_PROTOCOL_KEYS.has(key))
    ) continue;
    if (
      message.role === "system" &&
      typeof message.content === "string" &&
      /^\[runtime-v2 provider feedback: [^\]\r\n]+\](?:\n|$)/.test(message.content) &&
      Object.keys(message).every((key) => key === "role" || key === "content" || key === "runtimeSystemOrigin")
    ) {
      if (feedbackSeen.has(message.content)) {
        const previous = messages[index - 1];
        if (message.content.startsWith("[runtime-v2 provider feedback: non_actionable_response]") &&
            previous?.role === "assistant" && typeof previous.content === "string" &&
            Object.keys(previous).every((key) => key === "role" || key === "content")) {
          // Keep the most recent draft with its corrective feedback. The
          // repeated summaries still belong to the canonical transcript.
          index -= 1;
        }
        continue;
      }
      feedbackSeen.add(message.content);
    }
    const id = message.role === "tool" && message.tool_call_id;
    const change = effects?.latestWorkspaceCommand;
    if (id && id === change?.id && change.observed.length && typeof message.content === "string") {
      const paths = change.observed.map(({ target, version }) => [target, version === "deleted" ? "absent" : "changed"]);
      const after = `\nObserved after the operation: ${JSON.stringify(paths)}`;
      selected.push(message.content.endsWith(after) ? message : { ...message, content: message.content + after });
      continue;
    }
    selected.push(stripInvalidated && id && effects?.invalidatedSourceReadToolCallIds?.has(id) &&
      effects.committedMutationTargetsByToolCallId.has(id) ? withoutPostWriteSource(message) : message);
  }
  return selected.reverse();
}

function parsedToolArguments(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function boundedCorrectiveFailureTarget(
  value: unknown,
): string | null {
  const target = String(value || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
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


function semanticSourceTokens(source: string): Set<string> {
  const tokens = new Set<string>();
  const admit = (raw: string) => {
    const token = raw.trim();
    if (
      token.length < 2 ||
      token.length > 80 ||
      !(
        /[_$@/.-]/.test(token) ||
        /[a-z][A-Z]/.test(token) ||
        /[^\x00-\x7f]/.test(token) ||
        token.length >= 10
      )
    ) {
      return;
    }
    tokens.add(token.toLowerCase());
  };
  for (
    const token of
      source.match(/[A-Za-z_$][A-Za-z0-9_$-]{3,}/g) || []
  ) {
    admit(token);
  }
  const quoted = /(["'`])([^"'`\n]{2,80})\1/g;
  for (const match of source.matchAll(quoted)) {
    const token = String(match[2] || "").trim();
    if (/^[\p{L}\p{N}_@./:-]+$/u.test(token)) admit(token);
  }
  return tokens;
}

function sharedSemanticSourceTokens(
  leftTokens: ReadonlySet<string>,
  rightTokens: ReadonlySet<string>,
): Set<string> {
  const smaller = leftTokens.size <= rightTokens.size
    ? leftTokens
    : rightTokens;
  const larger = smaller === leftTokens ? rightTokens : leftTokens;
  return new Set([...smaller].filter((token) => larger.has(token)));
}

/**
 * Keep the exact source needed for the current provider decision, not a
 * second copy of the Turn archive. Every source selected in the latest read
 * batch remains visible. Prior exact windows remain only when they form a
 * connected caller/callee workset with that batch, or extend the same
 * versioned file continuously. An unrelated batch or a narrower same-file
 * focus replaces old source. The canonical transcript still retains every
 * receipt for exact cache replay.
 */
function activeSourceWindows(
  groups: readonly RuntimeV2TranscriptToolGroup[],
  effects?: RuntimeV2ProviderEffectFacts,
) {
  let active: RuntimeV2TranscriptSourceWindow[] = [];
  let realSourcesSinceMutation:
    RuntimeV2TranscriptSourceWindow[] = [];
  const replayRecoveryVersionsByPath = new Map<string, string>();
  let latestMutationOrder = -1;
  const tokensBySource =
    new Map<RuntimeV2TranscriptSourceWindow, Set<string>>();
  const tokensFor = (source: RuntimeV2TranscriptSourceWindow) => {
    const existing = tokensBySource.get(source);
    if (existing) return existing;
    const tokens = semanticSourceTokens(source.content);
    tokensBySource.set(source, tokens);
    return tokens;
  };
  for (const group of groups) {
    let groupCommittedMutation = false;
    for (const call of group.calls) {
      const mutationTargets =
        effects?.committedMutationTargetsByToolCallId.get(call.id) || [];
      if (mutationTargets.length > 0) {
        groupCommittedMutation = true;
        latestMutationOrder = group.order;
        realSourcesSinceMutation = [];
        replayRecoveryVersionsByPath.clear();
        active = active.filter((source) =>
          !mutationTargets.some((target) =>
            sourceTargetsOverlap(source.path, target)
          )
        );
      }
    }
    const batch = group.calls.flatMap((call) => {
      const source = transcriptSourceWindow(group, call, effects);
      return source?.path && source.version ? [source] : [];
    });
    if (batch.length === 0) continue;

    const next = deduplicatedSourceWindows(batch);
    for (const source of batch) {
      if (source.replayed) {
        replayRecoveryVersionsByPath.set(source.path, source.version);
      }
    }
    const currentPaths = new Set(batch.map((source) => source.path));
    // Keep every adjacent window needed to preserve complete same-file
    // coverage. Cross-file continuity is only the nearest decision edge:
    // retaining its transitive ancestors makes every later prompt grow even
    // though the canonical transcript can replay any older exact source.
    const priorCandidates = deduplicatedSourceWindows([
      ...active,
      ...(batch.some((source) => source.replayed)
        ? realSourcesSinceMutation
        : []),
    ]);
    let added = true;
    while (added) {
      added = false;
      for (const previous of priorCandidates) {
        if (next.includes(previous)) continue;
        if (!currentPaths.has(previous.path)) continue;
        const extendsCurrentPath = next.some((current) => {
          if (current.path !== previous.path) return false;
          const continuous =
            sourceWindowsExtendContinuousCoverage(previous, current);
          if (!current.replayed) return continuous;
          return previous.order > latestMutationOrder &&
            current.version === previous.version &&
            (
              continuous ||
              (
                previous.startLine <= current.endLine &&
                previous.endLine >= current.startLine
              )
            );
        });
        if (!extendsCurrentPath) continue;
        next.push(previous);
        added = true;
      }
    }
    const crossPathPredecessors = active.filter(
      (previous) => !currentPaths.has(previous.path),
    );
    // Keep the newest read batch for every distinct semantic bridge, then
    // walk older predecessors when they introduce another bridge into that
    // workset. This preserves caller -> controller -> view chains without
    // allowing one ubiquitous symbol to pull an unbounded project archive
    // into every later request.
    const bridgeBatch = new Map<string, number>();
    for (const previous of [...crossPathPredecessors].reverse()) {
      if (next.includes(previous)) continue;
      const sharedTokens = new Set<string>();
      for (const current of next) {
        for (
          const token of sharedSemanticSourceTokens(
            tokensFor(previous),
            tokensFor(current),
          )
        ) {
          sharedTokens.add(token);
        }
      }
      if (
        sharedTokens.size === 0 ||
        ![...sharedTokens].some((token) =>
          !bridgeBatch.has(token) || bridgeBatch.get(token) === previous.order
        )
      ) {
        continue;
      }
      // A semantic bridge selects a versioned source path, not one arbitrary
      // page from that path. Keep its current same-version window set
      // together so reading a related file cannot turn complete large-file
      // coverage back into an incomplete prefix.
      for (const sibling of crossPathPredecessors) {
        if (
          sibling.path === previous.path &&
          sibling.version === previous.version &&
          !next.includes(sibling)
        ) {
          next.push(sibling);
        }
      }
      for (const token of sharedTokens) {
        if (!bridgeBatch.has(token)) bridgeBatch.set(token, previous.order);
      }
    }
    // A cached replay means the model explicitly needed a source that the
    // semantic projection had evicted. Remember every such path until the
    // next mutation boundary and restore its original real receipt alongside
    // later replayed paths. This turns A -> B -> A -> B recovery into one
    // converged multi-file workset. Only explicitly replayed same-version
    // paths are admitted; ordinary unrelated reads still replace the active
    // batch, and the shared context budget remains the final byte cap.
    for (const source of realSourcesSinceMutation) {
      if (
        replayRecoveryVersionsByPath.get(source.path) === source.version &&
        !next.includes(source)
      ) {
        next.push(source);
      }
    }
    active = deduplicatedSourceWindows(next);
    if (!groupCommittedMutation) {
      realSourcesSinceMutation = deduplicatedSourceWindows([
        ...realSourcesSinceMutation,
        ...batch.filter((source) => !source.replayed),
      ]);
    }
  }
  return { windows: minimumSourceWindowCover(active), replayRecoveryVersionsByPath };
}

/**
 * A mutation can be rejected because its target source was evicted from the
 * final provider workset even though an exact receipt for that unchanged
 * target still exists in the canonical transcript. Re-materialize only the
 * target named by the durable corrective failure, and only from source newer
 * than the latest committed mutation that overlaps that target. The ordinary
 * context bound remains the final authority; if this source cannot survive
 * bounding, inspection stays open and no mutation lease is granted.
 */
function correctiveRecoverySourceWindows(
  groups: readonly RuntimeV2TranscriptToolGroup[],
  sourceWindows: readonly RuntimeV2TranscriptSourceWindow[],
  effects?: RuntimeV2ProviderEffectFacts,
): RuntimeV2TranscriptSourceWindow[] {
  if (!effects?.correctiveMutationFailureToolCallIds?.size) return [];
  const targets = [...new Set(
    [...effects.correctiveMutationFailureToolCallIds].flatMap((callId) =>
      effects.correctiveReplayTargetsByToolCallId?.get(callId) || []
    ),
  )];
  const selected: RuntimeV2TranscriptSourceWindow[] = [];
  for (const target of targets) {
    let latestTargetMutationOrder = -1;
    for (const group of groups) {
      const overlapsCommittedMutation = group.calls.some((call) =>
        (effects.committedMutationTargetsByToolCallId.get(call.id) || [])
          .some((mutationTarget) =>
            sourceTargetsOverlap(mutationTarget, target)
          )
      );
      if (overlapsCommittedMutation) {
        latestTargetMutationOrder = Math.max(
          latestTargetMutationOrder,
          group.order,
        );
      }
    }
    const eligible = sourceWindows.filter((source) =>
      source.order > latestTargetMutationOrder &&
      sourceTargetsOverlap(source.path, target)
    );
    const newest = eligible.reduce<RuntimeV2TranscriptSourceWindow | null>(
      (current, source) =>
        !current || source.order > current.order ? source : current,
      null,
    );
    if (!newest) continue;
    selected.push(...eligible.filter((source) =>
      source.path === newest.path && source.version === newest.version
    ));
  }
  return minimumSourceWindowCover(
    deduplicatedSourceWindows(selected),
  );
}

function transcriptToolGroupMessages(
  group: RuntimeV2TranscriptToolGroup,
  callIds: ReadonlySet<string> = new Set(
    group.calls.map((call) => call.id),
  ),
  compactSourceByCallId: ReadonlyMap<
  string,
    RuntimeV2TranscriptSourceWindow
  > = new Map(),
  preserveProviderReasoning = false,
  compactCorrectiveFailureCallIds: ReadonlySet<string> = new Set(),
): AgentMessage[] {
  const calls = group.calls.filter((call) => callIds.has(call.id));
  if (calls.length === 0) return [];
  const historyCalls = calls.map((call) => {
    if (!compactCorrectiveFailureCallIds.has(call.id)) return call;
    const args = parsedToolArguments(call.function.arguments);
    const target = boundedCorrectiveFailureTarget(
      args.path ?? args.file_path ?? args.target,
    );
    return {
      ...call,
      function: {
        ...call.function,
        arguments: JSON.stringify({
          runtime_v2_corrective_failure: true,
          ...(target ? { path: target } : {}),
          effect: "none",
        }),
      },
    };
  });
  const assistant: AgentMessage = { ...group.assistant };
  if (!preserveProviderReasoning) {
    delete assistant.reasoning_content;
    delete assistant.reasoning;
  }
  if (
    calls.length !== (group.assistant.tool_calls?.length || 0) ||
    calls.some((call) => compactCorrectiveFailureCallIds.has(call.id))
  ) {
    delete assistant.providerAssistantReplay;
  }
  return [{
    ...assistant,
    tool_calls: historyCalls,
  }, ...calls.flatMap((call) => {
    const result = group.resultsByCallId.get(call.id);
    if (!result) return [];
    const compactSource = compactSourceByCallId.get(call.id);
    if (!compactSource) return [result];
    if (call.function.name !== "read_file") return [withoutPostWriteSource(result)];
    return [{
      ...result,
      content: [
        "SOURCE_ALREADY_MATERIALIZED",
        `path: ${compactSource.path}`,
        `contentVersion: ${compactSource.version}`,
        `returnedLines: ${compactSource.startLine}-${compactSource.endLine}`,
        "The same-version source covering this range is already present in an earlier standard read_file result in this request.",
        "This acknowledgment is causal continuity only; it is not source content or mutation authority.",
      ].join("\n"),
    }];
  })];
}

export type RuntimeV2DecisionViewOptions = RuntimeV2DecisionViewAnchorOptions;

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

function hasUnmaterializedReplayInTail(
  rawTail: readonly AgentMessage[],
  prefixMessages: readonly AgentMessage[],
  effects?: RuntimeV2ProviderEffectFacts,
  workspace?: string,
): boolean {
  if (!effects?.replayedToolCallIds?.size) return false;
  const replayedCallIds = rawTail
    .filter((message) =>
      message.role === "tool" &&
      Boolean(message.tool_call_id && effects.replayedToolCallIds.has(message.tool_call_id))
    )
    .map((message) => message.tool_call_id!);
  if (replayedCallIds.length === 0) return false;
  const visiblePrefixSources = collectTranscriptToolGroups(prefixMessages).flatMap((group) =>
    group.calls.flatMap((call) => {
      const source = transcriptSourceWindow(group, call, effects, workspace);
      return source && !source.replayed ? [source] : [];
    })
  );
  const tailCallById = new Map<string, {
    group: RuntimeV2TranscriptToolGroup;
    call: RuntimeV2TranscriptToolGroup["calls"][number];
  }>();
  for (const group of collectTranscriptToolGroups(rawTail)) {
    for (const call of group.calls) tailCallById.set(call.id, { group, call });
  }
  for (const callId of replayedCallIds) {
    if (effects.invalidatedSourceReadToolCallIds?.has(callId)) return true;
    const tailEntry = tailCallById.get(callId);
    if (tailEntry) {
      if (isVerifiedMaterializedReplayWindow(tailEntry.group, tailEntry.call, effects, workspace)) {
        continue;
      }
      const tailResult = tailEntry.group.resultsByCallId.get(tailEntry.call.id);
      if (typeof tailResult?.content === "string" && tailResult.content.startsWith("READ_FILE_RESULT\n")) {
        return true;
      }
    }
    const fact = effects.sourceReadVersionsByToolCallId.get(callId);
    if (!fact) return true;
    const covered = visiblePrefixSources.some((source) =>
      (workspace
        ? sameRuntimeV2File(source.path, fact.target, workspace)
        : sourceTargetsOverlap(source.path, fact.target)) &&
      source.version === fact.version
    );
    if (!covered) return true;
  }
  return false;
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
    retainEarlierSources?: boolean;
    retainKnowledge?: boolean;
    pendingTargetPaths?: readonly string[];
  } = {},
) {
  const groups = collectTranscriptToolGroups(messages);
  const frontier = groups[groups.length - 1] || null;
  const sourceWindows = groups.flatMap((group) =>
    group.calls.flatMap((call) => {
      const source = transcriptSourceWindow(group, call, effects);
      return source ? [source] : [];
    })
  );
  // Only a versioned source window can be represented by its covering
  // original. A cached search still needs its ordinary call/result pair.
  const replayedWindows = new Set(sourceWindows.filter(source => source.replayed).map(source => source.callId));
  const { windows, replayRecoveryVersionsByPath } = activeSourceWindows(groups, effects);
  const correctiveRecoverySources = correctiveRecoverySourceWindows(
    groups,
    sourceWindows,
    effects,
  );
  const correctiveRecoveryCallIds = new Set(correctiveRecoverySources.map((source) => source.callId));
  const activeSources = minimumSourceWindowCover(
    deduplicatedSourceWindows([
      ...windows,
      // A visible full body verified against a later write supplies that
      // version even when the latest patch receipt contains only a delta.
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
    ...(frontier?.calls || []).filter(call => !replayedWindows.has(call.id)).map(call => call.id),
  ]);
  // Earlier reads may still fit after removing obsolete searches and drafts.
  // Keep the latest real versions on untouched paths behind the active work.
  const pendingTargetCallIds = new Set<string>();
  const spareIds = new Set<string>();
  const secondaryMessages = new Set<AgentMessage>();
  const expansions = new Map<AgentMessage[], AgentMessage[]>();
  if (options.retainEarlierSources && effects) {
    const latest = new Map([...effects.sourceReadVersionsByToolCallId.values()].map(item => [item.target, item.version]));
    const changed = [...latestCommittedCallIdByTarget.keys()];
    const current = new Set(activeSources.map(source => source.path));
    const spare = sourceWindows.filter(source => !source.replayed && latest.get(source.path) === source.version &&
      !current.has(source.path) && !changed.some(path => sourceTargetsOverlap(source.path, path)));
    const pendingTargets = (options.pendingTargetPaths || []).map((target) => target.trim()).filter(Boolean);
    for (const source of minimumSourceWindowCover(spare)) {
      if (pendingTargets.length > 0 && pendingTargets.some((target) => sourceTargetsOverlap(source.path, target))) {
        selectedCallIds.add(source.callId);
        pendingTargetCallIds.add(source.callId);
      } else {
        spareIds.add(source.callId);
      }
    }
  }
  const compactSourceByCallId = new Map(
    sourceWindows
      .filter((source) =>
        selectedCallIds.has(source.callId) &&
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
  // A cache hit reuses the original receipt. Treat it as requested now,
  // even when that pair is chronologically first in the projected history.
  const priorityToolCallIds = new Set(activeSources.filter(source =>
    options.pruneStaleExamplesForAlternativeRecovery ||
    correctiveRecoveryCallIds.has(source.callId) ||
    (!source.replayed && replayRecoveryVersionsByPath.get(source.path) === source.version)
  ).map(source => source.callId));
  return {
    messages: orderedParts.flatMap(part => part.messages),
    priorityToolCallIds,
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
  if (!options.preferWorkset && measureMessages([...prunedFastMessages]) <= inputBudget) {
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
  const {
    messages: decision,
    priorityToolCallIds,
    pendingTargetCallIds,
    hardBudgetToolCallIds,
    secondaryMessages,
    expansions,
    knowledgeParts,
  } = projectRuntimeV2Decision(messages, effects, {
    ...options,
    retainEarlierSources: !options.preferWorkset && !options.pruneStaleExamplesForAlternativeRecovery,
    retainKnowledge: true,
  });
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
    let bounded = boundRuntimeMessageGroupsToInputBudget(candidates, inputBudget, {
      priorityToolCallIds,
      secondaryPriorityToolCallIds: pendingTargetCallIds,
      hardBudgetToolCallIds,
      priorityMessages,
      secondaryMessages,
      reclaimTargetBudget: reclaimBudget,
      measureMessages,
    });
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
      const finalMessages = knowledgeParts
        ? fitKnowledgeHistory(bounded, knowledgeParts, expansions, reclaimBudget, measureMessages)
        : bounded;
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
    for (const window of newlyEvicted) evictedIds.add(window.callId);
  }
}
