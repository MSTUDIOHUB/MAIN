import { FILE_EDIT_TOOL_NAMES, resolveWorkspaceMutationTargets } from "../../lib/workspaceMutationTools";
import { workspacePathsReferToSameFile } from "../../lib/workspacePaths";
import {
  UPDATE_RUNTIME_V2_TASKS_TOOL_NAME,
  type RuntimeV2NormalizedToolCall,
} from "../../lib/runtime-v2";
import type { ToolDefinition } from "../../lib/toolSchemas";
import { isRuntimeV2ReadOnlyToolCall, RUNTIME_V2_SOURCE_READ_TOOL_NAMES } from "../../lib/runtime-v2/workspaceReadPolicy";
import { areRuntimeV2SubagentWriteScopesDisjoint } from "../../lib/runtime-v2/subagents";
import {
  runtimeV2ProviderToolCallIdentity,
} from "./providerReadReceipts";

function spawnSubagentDeclaredPaths(call: RuntimeV2NormalizedToolCall): string[] {
  const paths: string[] = [];
  for (const field of ["required_paths", "allowed_paths"] as const) {
    const raw = call.arguments[field];
    const items = Array.isArray(raw)
      ? raw.map((item) => String(item || ""))
      : typeof raw === "string"
        ? raw.split(/[,\n]/)
        : [];
    for (const item of items) {
      const trimmed = item.trim();
      if (trimmed) paths.push(trimmed);
    }
  }
  return [...new Set(paths)];
}

export {
  completedRuntimeV2ProviderToolCallIdentities,
  runtimeV2ProviderCachedReadCanReplay,
  runtimeV2ProviderCoveredSourceReplayIsClosed,
  runtimeV2ProviderCoveredReadReceipt,
  runtimeV2ProviderExactReadReceipt,
  runtimeV2ProviderReadIsMaterialized,
  runtimeV2ProviderReadIsFullyCovered,
  runtimeV2ProviderReusableReadReceipt,
  runtimeV2ProviderToolCallIdentity,
} from "./providerReadReceipts";

/** Provider ids are request-local transport correlation values. Re-scope them
 * at the Runtime boundary so a provider that emits `stream_call_1` for every
 * request cannot attach a new result to an older transcript exchange. */
export function scopeRuntimeV2ProviderToolCallIds(
  calls: readonly RuntimeV2NormalizedToolCall[],
  allocateId: () => string,
): RuntimeV2NormalizedToolCall[] {
  return calls.map((call) => {
    const id = String(allocateId() || "").trim();
    if (!id) {
      throw new Error("Runtime v2 tool-call id allocation returned empty.");
    }
    return { ...call, id };
  });
}

export function selectRuntimeV2ExecuteToolDefinitions(input: {
  readonly available: readonly ToolDefinition[];
  readonly sourceToolNames: ReadonlySet<string>;
  readonly isMutationToolName: (name: string) => boolean;
  readonly createOnlyMutationToolNames?: ReadonlySet<string>;
  readonly requiresFreshSourceReads: boolean;
  readonly requiresMutation: boolean;
}): ToolDefinition[] {
  return input.available.filter((definition) => {
    const name = definition.function.name;
    // Safe workspace reads remain available throughout Acting. Removing them
    // after an arbitrary read count turns an ordinary model request into a
    // protocol error and was the direct cause of the second incident replay
    // stopping without a terminal explanation.
    if (input.sourceToolNames.has(name)) return true;
    return !input.requiresFreshSourceReads &&
      input.isMutationToolName(name) &&
      !input.createOnlyMutationToolNames?.has(name);
  });
}

export function unexpectedRuntimeV2ProviderToolNames(
  tools: readonly ToolDefinition[],
  calls: readonly RuntimeV2NormalizedToolCall[],
): string[] {
  const allowed = new Set(tools.map((tool) => tool.function.name));
  return [...new Set(
    calls
      .map((call) => call.name)
      .filter((name) => !allowed.has(name)),
  )];
}

/** Keep observations separate from file edits. Only a later model decision
 * can authorize edits using the sources returned by a read. */
export function runtimeV2SequentialBatchKind(calls: readonly RuntimeV2NormalizedToolCall[]) {
  const actions = calls.filter(call => call.name !== UPDATE_RUNTIME_V2_TASKS_TOOL_NAME);
  if (!actions.length) return;
  if (actions.every(call => FILE_EDIT_TOOL_NAMES.has(call.name))) return "sequential_write_batch" as const;
  if (actions.some(call => call.name === "run_command") &&
      actions.every(call => call.name === "run_command" || isRuntimeV2ReadOnlyToolCall(call))) return "sequential_shell_batch" as const;
}

export function boundRuntimeV2ProviderToolCalls(
  calls: readonly RuntimeV2NormalizedToolCall[],
  attemptedIdentities: ReadonlySet<string> = new Set(),
  rejectedIdentities: ReadonlySet<string> = new Set(),
  options: {
    readonly maxSpawnSubagents?: number;
    /** The caller owns ordered execution, per-call fences and fresh reads. */
    readonly allowSequentialEffects?: boolean;
  } = {},
): {
  readonly accepted: RuntimeV2NormalizedToolCall[];
  readonly discarded: RuntimeV2NormalizedToolCall[];
  /** Batch-local call references, not durable source authority. A retained
   * shell may change external state, so later reads must execute afresh. */
  readonly freshReadCalls?: readonly RuntimeV2NormalizedToolCall[];
  readonly selection:
    | "empty"
    | "first"
    | "safe_batch"
    | "sequential_shell_batch"
    | "sequential_write_batch"
    | "collaboration_batch"
    | "first_novel_after_attempt"
    | "first_novel_after_rejection"
    | "all_attempted"
    | "all_rejected";
} {
  if (calls.length === 0) {
    return {
      accepted: [],
      discarded: [],
      selection: "empty",
    };
  }
  const hasUpdateTasks = calls.some((call) => call.name === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME);
  const primaryCalls = hasUpdateTasks
    ? calls.filter((call) => call.name !== UPDATE_RUNTIME_V2_TASKS_TOOL_NAME)
    : [];
  if (hasUpdateTasks && primaryCalls.length > 0) {
    const primaryResult = boundRuntimeV2ProviderToolCalls(
      primaryCalls,
      attemptedIdentities,
      rejectedIdentities,
      options,
    );
    if (primaryResult.accepted.length === 0) {
      return {
        accepted: [],
        discarded: [...calls],
        selection: primaryResult.selection,
      };
    }
    let selectedUpdateTasksIndex: number | null = null;
    for (let idx = calls.length - 1; idx >= 0; idx -= 1) {
      const call = calls[idx]!;
      if (call.name !== UPDATE_RUNTIME_V2_TASKS_TOOL_NAME) continue;
      const identity = runtimeV2ProviderToolCallIdentity(call);
      if (rejectedIdentities.has(identity) || attemptedIdentities.has(identity)) {
        continue;
      }
      selectedUpdateTasksIndex = idx;
      break;
    }
    const acceptedPrimary = new Set(primaryResult.accepted);
    const accepted: RuntimeV2NormalizedToolCall[] = [];
    const discarded: RuntimeV2NormalizedToolCall[] = [];
    calls.forEach((call, idx) => {
      if (idx === selectedUpdateTasksIndex || acceptedPrimary.has(call)) {
        accepted.push(call);
      } else {
        discarded.push(call);
      }
    });
    return {
      accepted,
      discarded,
      ...(primaryResult.freshReadCalls ? { freshReadCalls: primaryResult.freshReadCalls } : {}),
      selection: primaryResult.selection,
    };
  }
  const hasMixedSpawn =
    calls.some((call) => call.name === "spawn_subagent") &&
    (calls.some((call) => FILE_EDIT_TOOL_NAMES.has(call.name)) ||
      calls.some((call) => call.name === "run_command")) &&
    !(calls.some((call) => FILE_EDIT_TOOL_NAMES.has(call.name)) &&
      calls.some((call) => call.name === "run_command")) &&
    calls.every((call) =>
      call.name === "spawn_subagent" ||
      FILE_EDIT_TOOL_NAMES.has(call.name) ||
      call.name === "run_command" ||
      isRuntimeV2ReadOnlyToolCall(call)
    );
  if (hasMixedSpawn) {
    const primaryNonSpawn = calls.filter((call) => call.name !== "spawn_subagent");
    const primaryResult = boundRuntimeV2ProviderToolCalls(
      primaryNonSpawn,
      attemptedIdentities,
      rejectedIdentities,
      options,
    );
    const hasWaitInAccepted = primaryResult.accepted.some((call) => call.name === "wait_subagents");
    const acceptedHasShell = primaryResult.accepted.some((call) => call.name === "run_command");
    const acceptedMutationTargets = primaryResult.accepted.flatMap((call) =>
      FILE_EDIT_TOOL_NAMES.has(call.name)
        ? resolveWorkspaceMutationTargets(call.name, call.arguments)
        : [],
    );
    const capacity = Math.max(0, Math.floor(Number(options.maxSpawnSubagents ?? 1) || 0));
    const seenSpawnIds = new Set<string>();
    const selectedSpawnIndices = new Set<number>();
    let hasOverlappingNovelSpawn = false;
    let hasNovelSpawn = false;
    let hasEligibleSpawn = false;
    calls.forEach((call, idx) => {
      if (call.name !== "spawn_subagent") return;
      const identity = runtimeV2ProviderToolCallIdentity(call);
      if (rejectedIdentities.has(identity)) return;
      hasEligibleSpawn = true;
      if (attemptedIdentities.has(identity) || seenSpawnIds.has(identity)) return;
      hasNovelSpawn = true;
      if (acceptedHasShell) {
        const accessMode = String(call.arguments.access_mode || "").trim().toLowerCase();
        const taskKind = String(call.arguments.task_kind || "").trim().toLowerCase();
        const explicitReadOnly =
          accessMode === "read" ||
          (accessMode === "" && (taskKind === "investigate" || taskKind === "review"));
        if (!explicitReadOnly || taskKind === "implement") {
          hasOverlappingNovelSpawn = true;
          return;
        }
      }
      if (acceptedMutationTargets.length > 0) {
        const spawnPaths = spawnSubagentDeclaredPaths(call);
        if (spawnPaths.length === 0 || !areRuntimeV2SubagentWriteScopesDisjoint(spawnPaths, acceptedMutationTargets)) {
          hasOverlappingNovelSpawn = true;
          return;
        }
      }
      if (selectedSpawnIndices.size < capacity) {
        seenSpawnIds.add(identity);
        selectedSpawnIndices.add(idx);
      }
    });
    if (primaryResult.accepted.length > 0 && !hasWaitInAccepted) {
      if (selectedSpawnIndices.size > 0) {
        const acceptedPrimary = new Set(primaryResult.accepted);
        return {
          accepted: calls.filter((call, idx) => selectedSpawnIndices.has(idx) || acceptedPrimary.has(call)),
          discarded: calls.filter((call, idx) => !selectedSpawnIndices.has(idx) && !acceptedPrimary.has(call)),
          ...(primaryResult.freshReadCalls ? { freshReadCalls: primaryResult.freshReadCalls } : {}),
          selection: "collaboration_batch",
        };
      }
      if (!hasOverlappingNovelSpawn || acceptedHasShell) {
        const acceptedPrimary = new Set(primaryResult.accepted);
        return {
          accepted: calls.filter((call) => acceptedPrimary.has(call)),
          discarded: calls.filter((call) => !acceptedPrimary.has(call)),
          ...(primaryResult.freshReadCalls ? { freshReadCalls: primaryResult.freshReadCalls } : {}),
          selection: primaryResult.selection,
        };
      }
    } else if (primaryResult.accepted.length === 0) {
      if (selectedSpawnIndices.size > 0) {
        return {
          accepted: calls.filter((_, idx) => selectedSpawnIndices.has(idx)),
          discarded: calls.filter((_, idx) => !selectedSpawnIndices.has(idx)),
          selection: selectedSpawnIndices.size > 1
            ? "collaboration_batch"
            : selectedSpawnIndices.has(0) ? "first" : "first_novel_after_attempt",
        };
      }
      if (!hasEligibleSpawn) {
        return { accepted: [], discarded: [...calls], selection: "all_rejected" };
      }
      if (!hasNovelSpawn) {
        return { accepted: [], discarded: [...calls], selection: "all_attempted" };
      }
    }
  }
  const identities = calls.map(runtimeV2ProviderToolCallIdentity);
  const eligibleIndices = identities.flatMap((id, index) => rejectedIdentities.has(id) ? [] : [index]);
  if (eligibleIndices.length === 0) {
    return {
      accepted: [],
      discarded: [...calls],
      selection: "all_rejected",
    };
  }
  const sequential = options.allowSequentialEffects || calls.every(call => call.name === "run_command")
    ? runtimeV2SequentialBatchKind(calls) : undefined;
  if (sequential) {
    const seenEffects = new Set<string>();
    const editTargets: string[] = [];
    const acceptedIndices: number[] = [];
    const freshReadCalls: RuntimeV2NormalizedToolCall[] = [];
    let retainedEffect = false;
    let hasNovelAction = false;
    for (const [index, call] of calls.entries()) {
      const identity = identities[index]!;
      if (sequential === "sequential_write_batch" || call.name === "run_command") {
        // A settled success can be skipped. An earlier refusal cannot
        // release later effects or invalidate a new prefix in this response.
        if (rejectedIdentities.has(identity)) {
          if (!hasNovelAction) return { accepted: [], discarded: [...calls], selection: "all_rejected" };
          break;
        }
        if (attemptedIdentities.has(identity) || seenEffects.has(identity)) continue;
        if (sequential === "sequential_write_batch") {
          // One response sees one source snapshot. Defer the ordered tail
          // before an earlier edit can invalidate its version or approval.
          const paths = resolveWorkspaceMutationTargets(call.name, call.arguments);
          if (paths.some(path => editTargets.some(prior => workspacePathsReferToSameFile(prior, path)))) break;
          editTargets.push(...paths);
        }
        seenEffects.add(identity);
        retainedEffect = true;
        hasNovelAction = true;
      } else if (retainedEffect) {
        // Do not collapse same-path reads across a command or reuse the
        // pre-command attempted/closed frontier for this new observation.
        freshReadCalls.push(call);
      } else {
        if (rejectedIdentities.has(identity)) continue;
        hasNovelAction ||= !attemptedIdentities.has(identity);
      }
      acceptedIndices.push(index);
    }
    if (!hasNovelAction) {
      return { accepted: [], discarded: [...calls], selection: "all_attempted" };
    }
    const selected = new Set(acceptedIndices);
    const firstIndex = acceptedIndices[0]!;
    return {
      accepted: calls.filter((_, index) => selected.has(index)),
      discarded: calls.filter((_, index) => !selected.has(index)),
      freshReadCalls,
      selection: acceptedIndices.length > 1
        ? sequential
        : firstIndex === 0
          ? "first"
          : identities.slice(0, firstIndex).some(id => rejectedIdentities.has(id))
            ? "first_novel_after_rejection"
            : "first_novel_after_attempt",
    };
  }
  const novel = eligibleIndices.filter(index => !attemptedIdentities.has(identities[index]!));
  if (!novel.length) return { accepted: [], discarded: [...calls], selection: "all_attempted" };

  if (calls.every(call => call.name === "spawn_subagent" || isRuntimeV2ReadOnlyToolCall(call))) {
    const capacity = Math.max(0, Math.floor(Number(options.maxSpawnSubagents ?? 1) || 0));
    const spawns = new Set(novel.filter(index => calls[index]!.name === "spawn_subagent").slice(0, capacity));
    if (!spawns.size && !novel.some(index => isRuntimeV2ReadOnlyToolCall(calls[index]!))) {
      return { accepted: [], discarded: [...calls], selection: "all_rejected" };
    }
    // Retain cached companion sources, once per exact window in this snapshot.
    // Live observations and reads across shell commands remain independent.
    const sources = new Set<string>();
    const accepted = new Set(eligibleIndices.filter(index => {
      const call = calls[index]!;
      if (call.name === "spawn_subagent") return spawns.has(index);
      if (call.boundEditorObservation || !RUNTIME_V2_SOURCE_READ_TOOL_NAMES.has(call.name)) return true;
      const id = identities[index]!;
      if (sources.has(id)) return false;
      sources.add(id);
      return true;
    }));
    const collaboration = calls.some(call => call.name === "spawn_subagent");
    return {
      accepted: calls.filter((_, index) => accepted.has(index)),
      discarded: calls.filter((_, index) => !accepted.has(index)),
      selection: accepted.size > 1
        ? collaboration ? "collaboration_batch" : "safe_batch"
        : accepted.has(0) ? "first"
          : collaboration ? "first_novel_after_attempt" : "first_novel_after_rejection",
    };
  }

  const first = novel[0]!;
  return {
    accepted: [calls[first]!],
    discarded: calls.filter((_, index) => index !== first),
    selection: first === 0 ? "first"
      : identities.slice(0, first).some(id => rejectedIdentities.has(id))
        ? "first_novel_after_rejection"
        : "first_novel_after_attempt",
  };
}
