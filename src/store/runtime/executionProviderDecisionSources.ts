import type { AgentMessage } from "../../lib/agentMessages";
import { normalizeRuntimeV2FileIdentity, sameRuntimeV2File } from "../../lib/runtime/fileIdentity";
import type { RuntimeV2ProviderEffectFacts } from "./executionProviderEffectFacts";
import {
  collectTranscriptToolGroups,
  sourceTargetsOverlap,
  transcriptSourceWindows,
  verifiedTranscriptReplay,
  type RuntimeV2TranscriptSourceWindow,
  type RuntimeV2TranscriptToolGroup,
} from "./executionProviderSourceTranscript";
import {
  deduplicatedSourceWindows,
  minimumSourceWindowCover,
  sourceWindowsExtendContinuousCoverage,
} from "./executionProviderSourceCover";

export function messageText(message: AgentMessage): string {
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
export function runtimeDecisionMessageCopy(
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

export function parsedToolArguments(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

export function boundedCorrectiveFailureTarget(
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
export function activeSourceWindows(
  groups: readonly RuntimeV2TranscriptToolGroup[],
  effects?: RuntimeV2ProviderEffectFacts,
  workspace?: string,
) {
  let active: RuntimeV2TranscriptSourceWindow[] = [];
  let realSourcesSinceMutation:
    RuntimeV2TranscriptSourceWindow[] = [];
  const replayRecoveryVersionsByPath = new Map<string, string>();
  const replayRecoveryOrderByPath = new Map<string, number>();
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
        replayRecoveryOrderByPath.clear();
        active = active.filter((source) =>
          !mutationTargets.some((target) =>
            sourceTargetsOverlap(source.path, target)
          )
        );
      }
    }
    const batch = group.calls.flatMap(call => transcriptSourceWindows(group, call, effects, workspace));
    if (batch.length === 0) continue;

    const next = deduplicatedSourceWindows(batch);
    for (const source of batch) {
      if (source.replayed) {
        replayRecoveryVersionsByPath.set(source.path, source.version);
        replayRecoveryOrderByPath.set(source.path, group.order);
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
  return { windows: minimumSourceWindowCover(active), replayRecoveryVersionsByPath, replayRecoveryOrderByPath };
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
export function correctiveRecoverySourceWindows(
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
      (source.order > latestTargetMutationOrder || source.revalidated) &&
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

export function transcriptToolGroupMessages(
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

function overlapsReplay(source: RuntimeV2TranscriptSourceWindow, replayed: RuntimeV2TranscriptSourceWindow) {
  return source.path === replayed.path && source.version === replayed.version && source.totalLines === replayed.totalLines &&
    source.startLine <= replayed.endLine && source.endLine >= replayed.startLine;
}

/** One line of overlap is not delivery. Require an unbroken interval in
 * the same file version, including when several old pages supply it. */
export function coversReplayedSourceWindow(
  sources: readonly RuntimeV2TranscriptSourceWindow[],
  replayed: RuntimeV2TranscriptSourceWindow,
): boolean {
  const matching = sources.filter(source => overlapsReplay(source, replayed))
    .sort((a, b) => a.startLine - b.startLine);
  let cursor = replayed.startLine;
  for (const source of matching) {
    if (source.startLine > cursor) return false;
    cursor = Math.max(cursor, source.endLine + 1);
    if (cursor > replayed.endLine) return true;
  }
  return false;
}

export function partitionReplaySourcePriorities(input: {
  readonly activeSources: readonly RuntimeV2TranscriptSourceWindow[];
  readonly frontierReplayedSources: readonly RuntimeV2TranscriptSourceWindow[];
  readonly replayRecoveryVersionsByPath: ReadonlyMap<string, string>;
  readonly replayRecoveryOrderByPath: ReadonlyMap<string, number>;
  readonly correctiveRecoveryCallIds: ReadonlySet<string>;
  readonly promoteAllActive: boolean;
}) {
  const priorityToolCallIds = new Set<string>();
  const reclaimPriorityToolCallIds = new Set<string>();
  const priorityOrderByToolCallId = new Map<string, number>();
  for (const source of input.activeSources) {
    const isReplayRecovery = !source.replayed && input.replayRecoveryVersionsByPath.get(source.path) === source.version;
    if (isReplayRecovery) {
      const replayOrder = input.replayRecoveryOrderByPath.get(source.path);
      if (replayOrder !== undefined) {
        const previous = priorityOrderByToolCallId.get(source.callId);
        if (previous === undefined || replayOrder > previous) {
          priorityOrderByToolCallId.set(source.callId, replayOrder);
        }
      }
    }
    const isFrontierReplayOriginal = !source.replayed && input.frontierReplayedSources.some((replayed) =>
      overlapsReplay(source, replayed)
    );
    if (input.promoteAllActive || input.correctiveRecoveryCallIds.has(source.callId) || isFrontierReplayOriginal) {
      priorityToolCallIds.add(source.callId);
    } else if (isReplayRecovery) {
      reclaimPriorityToolCallIds.add(source.callId);
    }
  }
  return { priorityToolCallIds, reclaimPriorityToolCallIds, priorityOrderByToolCallId };
}

export function missingFrontierReplay(
  messages: readonly AgentMessage[],
  omitted: readonly RuntimeV2TranscriptSourceWindow[],
  effects?: RuntimeV2ProviderEffectFacts,
  workspace?: string,
): boolean {
  if (!omitted.length) return false;
  const visible = collectTranscriptToolGroups(messages).flatMap(group =>
    group.calls.flatMap(call => transcriptSourceWindows(group, call, effects, workspace))
  );
  return omitted.some(replayed => !coversReplayedSourceWindow(visible, replayed));
}

function isReplaySupersededByTailMutation(
  tailGroups: readonly RuntimeV2TranscriptToolGroup[],
  tailEntry: {
    group: RuntimeV2TranscriptToolGroup;
    call: RuntimeV2TranscriptToolGroup["calls"][number];
  },
  effects: RuntimeV2ProviderEffectFacts,
  workspace?: string,
): boolean {
  const target =
    effects.replayedSourceTargetsByToolCallId?.get(tailEntry.call.id) ??
    effects.sourceReadVersionsByToolCallId.get(tailEntry.call.id)?.target;
  if (!target) return false;
  const matchesTarget = (candidate: string) =>
    workspace
      ? sameRuntimeV2File(candidate, target, workspace)
      : sourceTargetsOverlap(candidate, target);
  return tailGroups.some((laterGroup) => {
    if (laterGroup.order <= tailEntry.group.order) return false;
    return laterGroup.calls.some((laterCall) => {
      if (!laterGroup.resultsByCallId.has(laterCall.id)) return false;
      if (effects.invalidatedSourceReadToolCallIds?.has(laterCall.id)) return false;
      const mutatedTargets = effects.committedMutationTargetsByToolCallId.get(laterCall.id);
      return Boolean(mutatedTargets?.some((mutated) => matchesTarget(mutated)));
    });
  });
}

export function hasUnmaterializedReplayInTail(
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
    group.calls.flatMap(call => transcriptSourceWindows(group, call, effects, workspace).filter(s => !s.replayed))
  );
  const tailGroups = collectTranscriptToolGroups(rawTail);
  const tailCallById = new Map<string, {
    group: RuntimeV2TranscriptToolGroup;
    call: RuntimeV2TranscriptToolGroup["calls"][number];
  }>();
  for (const group of tailGroups) {
    for (const call of group.calls) tailCallById.set(call.id, { group, call });
  }
  for (const callId of replayedCallIds) {
    const tailEntry = tailCallById.get(callId);
    if (effects.invalidatedSourceReadToolCallIds?.has(callId)) {
      if (tailEntry && isReplaySupersededByTailMutation(tailGroups, tailEntry, effects, workspace)) {
        continue;
      }
      return true;
    }
    if (tailEntry) {
      // An exact character page can also stay in the tail. It carries
      // no editable lines, so checking only edit authority would repack it.
      if (verifiedTranscriptReplay(tailEntry.group, tailEntry.call, effects, workspace)) continue;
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

/** Rank only verified current windows at an actual compaction boundary.
 * A missing target or diagnostic cannot manufacture source visibility. */
export function decisionSourcePriorities(input: {
  options: {
    workspace?: string;
    retainEarlierSources?: boolean;
    pendingTargetPaths?: readonly string[];
    diagnosticSourceHints?: readonly { target: string; line: number }[];
  };
  effects?: RuntimeV2ProviderEffectFacts;
  sourceWindows: readonly RuntimeV2TranscriptSourceWindow[];
  activeSources: readonly RuntimeV2TranscriptSourceWindow[];
  latestCommittedCallIdByTarget: ReadonlyMap<string, { callId: string; order: number }>;
}) {
  const { effects, options, activeSources, sourceWindows, latestCommittedCallIdByTarget: changes } = input;
  const spareIds = new Set<string>();
  const pendingTargetCallIds = new Set<string>();
  const diagnosticIds = new Set<string>();
  const latestFocus = new Map<string, { callId: string; order: number; pending: boolean }>();
  const continuationIds = new Set<string>();
  if (effects) {
    const key = (path: string) => normalizeRuntimeV2FileIdentity(path, options.workspace ?? effects.workspaceKey);
    const latest = new Map([...effects.sourceReadVersionsByToolCallId.values()]
      .map(item => [key(item.target), item.laterWriteVersion ?? item.version]));
    const active = new Set(activeSources.map(source => source.path));
    const changed = [...changes.keys()];
    const latestEdit = Math.max(-1, ...Array.from(changes.values(), write => write.order));
    const writes = new Map([...changes].map(([path, write]) => [key(path), write]));
    const matches = (path: string, target: string) => sameRuntimeV2File(path, target, options.workspace ?? effects.workspaceKey);
    const focused = (path: string) => options.pendingTargetPaths?.some(target => matches(path, target));
    const candidates = sourceWindows.filter(source => !source.replayed && latest.get(key(source.path)) === source.version);
    for (const source of minimumSourceWindowCover(candidates)) {
      const diagnostic = options.diagnosticSourceHints?.some(hint =>
        hint.line >= source.startLine && hint.line <= source.endLine && matches(source.path, hint.target));
      if (diagnostic || focused(source.path)) {
        pendingTargetCallIds.add(source.callId);
        const write = writes.get(key(source.path));
        latestFocus.set(source.path, { callId: source.callId, order: source.order, pending: !write });
        // The last page alone can leave a hole in a read sequence. Within
        // the soft budget prefer pages of unresolved targets and the
        // latest edit with its follow-up reads over older edited files.
        if (!write || (write.order === latestEdit && source.order >= latestEdit)) continuationIds.add(source.callId);
        if (diagnostic) diagnosticIds.add(source.callId);
      } else if (options.retainEarlierSources && !active.has(source.path) &&
          !changed.some(path => sourceTargetsOverlap(source.path, path))) {
        spareIds.add(source.callId);
      }
    }
    for (const [target, write] of changes) if (focused(target)) pendingTargetCallIds.add(write.callId);
  }
  return { pendingTargetCallIds, spareIds, diagnosticIds, continuationIds, focusedSources: latestFocus.values() };
}
