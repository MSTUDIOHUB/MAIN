import { knowledgeReferenceScopeHash, type KnowledgeReference } from "../../lib/knowledgeReferences";
import type { AgentMessage } from "../../lib/agentMessages";
import {
  extractReadFileWindowMetadata,
  planReadFileWindowCoverage,
  replayReadFileWindowFromResult,
} from "../../lib/readFileWindow";
import type { RuntimeV2NormalizedToolCall } from "../../lib/runtime-v2";
import { UPDATE_RUNTIME_V2_TASKS_TOOL_NAME, validateRuntimeV2TurnTasksSubmission } from "../../lib/runtime-v2/turnTaskReceipt";
import { getShellToolCwd, SHELL_EXECUTION_TOOLS } from "../../lib/toolExecutionContract";
import { sha256Hex } from "../../lib/sha256";
import { isWorkspaceMutationToolName } from "../../lib/workspaceMutationTools";
import { workspacePathsReferToSameFile } from "../../lib/workspacePaths";
import { isRuntimeV2WorkspaceReadToolName, WORKSPACE_SESSION_READ_TOOL_NAMES } from "../../lib/runtime-v2/workspaceReadPolicy";
import type {
  RuntimeV2ProviderEffectFacts,
} from "./executionProviderEffectFacts";
import type {
  RuntimeV2MaterializedSourceCoverage,
} from "./executionTypes";

const RUNTIME_V2_REJECTED_ACTION_RESULT_PREFIXES = [
  "[runtime-v2 rejected action:",
  "[runtime-v2 failed action:",
  "ACTION_NOT_EXECUTED:",
  "TOOL_NOT_EXECUTED:",
  "REPEATED_ACTION_REJECTED:",
  "UNCHANGED_SOURCE_COVERAGE_REUSED:",
  "UNCHANGED_SOURCE_REPEAT_REJECTED:",
  "UNCHANGED_OBSERVATION_REPEAT_REJECTED:",
] as const;

function structuralIdentity(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(structuralIdentity).join(",")}]`;
  }
  if (!value || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) =>
      `${JSON.stringify(key)}:${structuralIdentity(entry)}`
    )
    .join(",")}}`;
}

/** Provider call ids are transport ephemera. The name and normalized
 * arguments identify the semantic action across model retries. */
export function runtimeV2ProviderToolCallIdentity(
  call: Pick<RuntimeV2NormalizedToolCall, "name" | "arguments">,
): string {
  let args = call.arguments;
  if (call.name === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME) {
    // Echoing generated IDs or normalized statuses from the receipt is a no-op.
    const submission = validateRuntimeV2TurnTasksSubmission(args);
    if (submission.ok) args = { tasks: submission.tasks };
  } else if (SHELL_EXECUTION_TOOLS.has(call.name)) {
    // The approval purpose stays on the original call. Only execution
    // inputs identify a shell retry, including stdin and the time limit.
    const { description: _purpose, workdir: _alias, Cwd: _legacy, ...inputs } = args;
    args = { ...inputs, cwd: getShellToolCwd(args) };
  }
  return `runtime-v2-provider-action-sha256-${sha256Hex(
    `${call.name}:${structuralIdentity(args)}`,
  )}`;
}

function parsedToolCallArguments(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function committedMutationTargets(
  toolCallId: string,
  toolName: string,
  effects?: RuntimeV2ProviderEffectFacts,
): readonly string[] | null {
  // Transcript-only callers predate the durable effect projection and retain
  // their historical all-target interpretation. Production always supplies
  // the projection; an absent entry there cannot manufacture a mutation.
  if (effects === undefined) {
    return isWorkspaceMutationToolName(toolName) ? ["*"] : null;
  }
  return effects.committedMutationTargetsByToolCallId.get(toolCallId) ||
    null;
}

/** Only a standard assistant/tool pair proves that an action was actually
 * attempted. Provider siblings discarded by the one-effect scheduler have no
 * tool result and must remain eligible when the model proposes them again. */
export function completedRuntimeV2ProviderToolCallIdentities(
  messages: readonly AgentMessage[],
  effects?: RuntimeV2ProviderEffectFacts,
): ReadonlySet<string> {
  const callsById = new Map<string, {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  }>();
  const identities = new Set<string>();
  let latestChecklist: string | undefined;
  for (const message of messages) {
    if (message.role === "assistant" && message.tool_calls?.length) {
      for (const call of message.tool_calls) {
        callsById.set(call.id, {
          name: call.function.name,
          arguments: parsedToolCallArguments(
            call.function.arguments,
          ),
        });
      }
      continue;
    }
    if (message.role !== "tool" || !message.tool_call_id) continue;
    if (effects?.unexecutedToolCallIds?.has(message.tool_call_id)) continue;
    if (effects?.failedToolCallIds?.has(message.tool_call_id) || effects?.inconclusiveInspectionIds?.has(message.tool_call_id)) continue;
    const call = callsById.get(message.tool_call_id);
    // The monitored run, active tab, review and model can all change without
    // a mutation in this workspace. A prior snapshot is never current proof.
    if (!call || WORKSPACE_SESSION_READ_TOOL_NAMES.has(call.name)) continue;
    if (effects?.invalidatedSourceReadToolCallIds?.has(message.tool_call_id)) continue;
    const mutationTargets = committedMutationTargets(
      message.tool_call_id,
      call.name,
      effects,
    );
    if (mutationTargets) {
      identities.clear();
    }
    const identity = runtimeV2ProviderToolCallIdentity(call);
    if (call.name === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME) {
      // Each update replaces the entire list. A later revision can legitimately
      // reopen a task with the same status it had before the last update.
      if (latestChecklist) identities.delete(latestChecklist);
      latestChecklist = identity;
    }
    identities.add(identity);
  }
  return identities;
}

/** A successful backend read whose whole body was omitted is not delivered evidence.
 * Re-open only when this request actually offers a larger share of the same Run
 * window and the exact frozen knowledge scope/version is unchanged. */
export function runtimeV2ProviderOmittedKnowledgeCanReplay(
  call: Pick<RuntimeV2NormalizedToolCall, "name" | "arguments">,
  messages: readonly AgentMessage[],
  references: readonly KnowledgeReference[],
  windowChars: number,
): boolean {
  if (!["knowledge_search", "knowledge_get_excerpt"].includes(call.name) || !references.length) return false;
  const identity = runtimeV2ProviderToolCallIdentity(call);
  const matchingIds = new Set<string>();
  let latest: string | null = null;
  for (const message of messages) {
    if (message.role === "assistant") for (const item of message.tool_calls || []) {
      if (runtimeV2ProviderToolCallIdentity({ name: item.function.name, arguments: parsedToolCallArguments(item.function.arguments) }) === identity) matchingIds.add(item.id);
    }
    if (message.role !== "tool" || !message.tool_call_id || !matchingIds.has(message.tool_call_id)) continue;
    const text = typeof message.content === "string" ? message.content : "";
    // A soft duplicate reflection cannot replace the original delivery fact.
    if (RUNTIME_V2_REJECTED_ACTION_RESULT_PREFIXES.some(prefix => text.startsWith(prefix))) continue;
    latest = text;
  }
  if (!latest) return false;
  try {
    const result = JSON.parse(latest);
    return result?.type === "knowledge.result_window" && result.truncated === true &&
      result.scopeHash === knowledgeReferenceScopeHash(references) && Array.isArray(result.hits) && result.hits.length === 0 &&
      Number.isSafeInteger(result.omittedHits) && result.omittedHits > 0 && Number.isFinite(result.windowChars) && result.windowChars > 0 &&
      Number.isFinite(windowChars) && windowChars > result.windowChars;
  } catch { return false; }
}

function normalizedReadPath(value: unknown): string {
  return String(value || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
}

/**
 * A cached successful observation is itself the idempotent result. Replay the
 * original standard tool receipt for every safe workspace read instead of
 * replacing it with a synthetic rejection that hides the answer.
 */
export function runtimeV2ProviderCachedReadCanReplay(
  candidate: RuntimeV2NormalizedToolCall,
): boolean {
  return isRuntimeV2WorkspaceReadToolName(candidate.name) && !WORKSPACE_SESSION_READ_TOOL_NAMES.has(candidate.name);
}

function isRuntimeV2ReusableReadResult(content: string): boolean {
  const normalized = content.trim();
  return ![
    ...RUNTIME_V2_REJECTED_ACTION_RESULT_PREFIXES,
    "MUTATION_PREFLIGHT_BLOCKED:",
    "TOOL_FAILED",
    "TOOL_ERROR",
    "TOOL_BLOCKED",
    "ERROR:",
  ].some((prefix) => normalized.startsWith(prefix));
}

/** Reconstruct versioned read coverage from completed standard transcript
 * pairs. Any mutation result clears all coverage because the parent must
 * observe a fresh global source boundary before another write. Raw small-file
 * reads have no range envelope and are intentionally left to the exact-action
 * guard. */
export function runtimeV2ProviderReadIsFullyCovered(
  candidate: RuntimeV2NormalizedToolCall,
  messages: readonly AgentMessage[],
  effects?: RuntimeV2ProviderEffectFacts,
): boolean {
  if (candidate.name !== "read_file" || candidate.arguments.symbol || candidate.arguments.expected_version) return false;
  const candidatePath = normalizedReadPath(candidate.arguments.path);
  if (!candidatePath) return false;
  const callsById = new Map<string, {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  }>();
  const coverage = new Map<string, {
    version: string;
    totalLines: number;
    ranges: Array<{ startLine: number; endLine: number }>;
  }>();
  for (const message of messages) {
    if (message.role === "assistant" && message.tool_calls?.length) {
      for (const call of message.tool_calls) {
        callsById.set(call.id, {
          name: call.function.name,
          arguments: parsedToolCallArguments(
            call.function.arguments,
          ),
        });
      }
      continue;
    }
    if (message.role !== "tool" || !message.tool_call_id) continue;
    const call = callsById.get(message.tool_call_id);
    if (!call) continue;
    if (effects?.invalidatedSourceReadToolCallIds?.has(message.tool_call_id)) continue;
    const mutationTargets = committedMutationTargets(
      message.tool_call_id,
      call.name,
      effects,
    );
    if (mutationTargets) {
      coverage.clear();
      continue;
    }
    if (call.name !== "read_file") continue;
    const content = typeof message.content === "string"
      ? message.content
      : "";
    const metadata = extractReadFileWindowMetadata(content);
    const path = normalizedReadPath(
      metadata?.path || call.arguments.path,
    );
    const version = String(metadata?.contentVersion || "").trim();
    if (
      !metadata ||
      !path ||
      !version ||
      metadata.returnedStartLine <= 0 ||
      metadata.returnedEndLine < metadata.returnedStartLine
    ) {
      continue;
    }
    const current = coverage.get(path);
    const entry = current?.version === version
      ? current
      : {
          version,
          totalLines: metadata.totalLines,
          ranges: [],
        };
    entry.totalLines = metadata.totalLines;
    entry.ranges.push({
      startLine: metadata.returnedStartLine,
      endLine: metadata.returnedEndLine,
    });
    coverage.set(path, entry);
  }
  const current = coverage.get(candidatePath);
  if (!current || current.totalLines <= 0) return false;
  return planReadFileWindowCoverage(
    candidate.arguments as Record<string, unknown>,
    current.totalLines,
    current.ranges,
  ).fullyCovered;
}

/**
 * Reconstruct the path/version replay closure from the durable transcript and
 * effect ledger. The live rejection map is only an optimization; restoring a
 * Run must not grant another large replay for alternate ranges of a source
 * that was already replayed at the same mutation boundary.
 */
export function runtimeV2ProviderCoveredSourceReplayIsClosed(
  candidate: RuntimeV2NormalizedToolCall,
  messages: readonly AgentMessage[],
  effects?: RuntimeV2ProviderEffectFacts,
): boolean {
  if (
    candidate.name !== "read_file" ||
    !effects ||
    !runtimeV2ProviderReadIsFullyCovered(candidate, messages, effects)
  ) {
    return false;
  }
  const candidatePath = normalizedReadPath(candidate.arguments.path);
  if (!candidatePath) return false;
  const callsById = new Map<string, {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  }>();
  let currentVersion = "";
  let replayedVersion = "";
  for (const message of messages) {
    if (message.role === "assistant" && message.tool_calls?.length) {
      for (const call of message.tool_calls) {
        callsById.set(call.id, {
          name: call.function.name,
          arguments: parsedToolCallArguments(
            call.function.arguments,
          ),
        });
      }
      continue;
    }
    if (message.role !== "tool" || !message.tool_call_id) continue;
    const call = callsById.get(message.tool_call_id);
    if (!call) continue;
    if (effects?.invalidatedSourceReadToolCallIds?.has(message.tool_call_id)) continue;
    const mutationTargets = committedMutationTargets(
      message.tool_call_id,
      call.name,
      effects,
    );
    if (mutationTargets) {
      currentVersion = "";
      replayedVersion = "";
      continue;
    }
    const correctiveReplayTargets =
      effects.correctiveReplayTargetsByToolCallId?.get(
        message.tool_call_id,
      ) || [];
    if (
      isWorkspaceMutationToolName(call.name) &&
      correctiveReplayTargets.some((target) =>
        workspacePathsReferToSameFile(target, candidatePath)
      )
    ) {
      // Correctable source/preflight feedback may depend on another nearby
      // declaration. Reopen exactly one cached replay for this target without
      // manufacturing new source evidence or hitting disk.
      replayedVersion = "";
      continue;
    }
    if (
      call.name !== "read_file" ||
      normalizedReadPath(call.arguments.path) !== candidatePath ||
      typeof message.content !== "string"
    ) {
      continue;
    }
    const metadata = extractReadFileWindowMetadata(message.content);
    const version = String(metadata?.contentVersion || "").trim();
    if (!version) continue;
    if (currentVersion && currentVersion !== version) {
      replayedVersion = "";
    }
    currentVersion = version;
    if (effects.replayedToolCallIds.has(message.tool_call_id)) {
      replayedVersion = version;
    }
  }
  return !!currentVersion && replayedVersion === currentVersion;
}

/**
 * A replay closure is actionable only while the requested range is still
 * present in the exact outbound decision view. Canonical transcript coverage
 * alone is not model visibility: the bounded workset may have moved to other
 * files, in which case a cache replay must be allowed again.
 */
export function runtimeV2ProviderReadIsMaterialized(
  candidate: RuntimeV2NormalizedToolCall,
  materialized: readonly RuntimeV2MaterializedSourceCoverage[],
): boolean {
  if (candidate.name !== "read_file" || candidate.arguments.symbol || candidate.arguments.expected_version) return false;
  const candidatePath = normalizedReadPath(candidate.arguments.path);
  if (!candidatePath) return false;
  const current = materialized.find((entry) =>
    normalizedReadPath(entry.target) === candidatePath
  );
  if (!current) return false;
  if (current.totalLines === 0) return current.complete;
  return planReadFileWindowCoverage(
    candidate.arguments as Record<string, unknown>,
    current.totalLines,
    [...current.windows],
  ).fullyCovered;
}

/** Return the exact focused source requested by the provider from a prior
 * same-version window when one cached receipt contains that range. */
export function runtimeV2ProviderCoveredReadReceipt(
  candidate: RuntimeV2NormalizedToolCall,
  messages: readonly AgentMessage[],
  effects?: RuntimeV2ProviderEffectFacts,
): string | null {
  if (
    candidate.name !== "read_file" ||
    !runtimeV2ProviderReadIsFullyCovered(candidate, messages, effects)
  ) {
    return null;
  }
  const candidatePath = normalizedReadPath(candidate.arguments.path);
  const callsById = new Map<string, {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  }>();
  const receipts: string[] = [];
  for (const message of messages) {
    if (message.role === "assistant" && message.tool_calls?.length) {
      for (const call of message.tool_calls) {
        callsById.set(call.id, {
          name: call.function.name,
          arguments: parsedToolCallArguments(
            call.function.arguments,
          ),
        });
      }
      continue;
    }
    if (message.role !== "tool" || !message.tool_call_id) continue;
    const call = callsById.get(message.tool_call_id);
    if (!call) continue;
    if (effects?.invalidatedSourceReadToolCallIds?.has(message.tool_call_id)) continue;
    const mutationTargets = committedMutationTargets(
      message.tool_call_id,
      call.name,
      effects,
    );
    if (mutationTargets) {
      receipts.length = 0;
      continue;
    }
    if (
      call.name !== "read_file" ||
      normalizedReadPath(call.arguments.path) !== candidatePath ||
      typeof message.content !== "string"
    ) {
      continue;
    }
    const replay = replayReadFileWindowFromResult(
      message.content,
      candidate.arguments,
    );
    if (replay) receipts.push(replay);
  }
  return receipts[receipts.length - 1] || null;
}

/** Reuse an exact successful read receipt at the same mutation boundary.
 * This covers small/raw reads and non-file source tools that have no ranged
 * coverage envelope. A committed mutation invalidates every earlier receipt. */
export function runtimeV2ProviderExactReadReceipt(
  candidate: RuntimeV2NormalizedToolCall,
  messages: readonly AgentMessage[],
  effects?: RuntimeV2ProviderEffectFacts,
): string | null {
  if (!runtimeV2ProviderCachedReadCanReplay(candidate)) return null;
  if (candidate.name === "read_file" && (candidate.arguments.symbol || candidate.arguments.expected_version)) return null;
  const candidateIdentity =
    runtimeV2ProviderToolCallIdentity(candidate);
  const callsById = new Map<string, {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  }>();
  let receipt: string | null = null;
  for (const message of messages) {
    if (message.role === "assistant" && message.tool_calls?.length) {
      for (const call of message.tool_calls) {
        callsById.set(call.id, {
          name: call.function.name,
          arguments: parsedToolCallArguments(
            call.function.arguments,
          ),
        });
      }
      continue;
    }
    if (message.role !== "tool" || !message.tool_call_id) continue;
    if (effects?.unexecutedToolCallIds?.has(message.tool_call_id) || effects?.failedToolCallIds?.has(message.tool_call_id) ||
        effects?.inconclusiveInspectionIds?.has(message.tool_call_id)) continue;
    const call = callsById.get(message.tool_call_id);
    if (!call) continue;
    if (effects?.invalidatedSourceReadToolCallIds?.has(message.tool_call_id)) continue;
    const mutationTargets = committedMutationTargets(
      message.tool_call_id,
      call.name,
      effects,
    );
    if (mutationTargets) {
      receipt = null;
      continue;
    }
    if (
      runtimeV2ProviderToolCallIdentity(call) !== candidateIdentity ||
      typeof message.content !== "string" ||
      !isRuntimeV2ReusableReadResult(message.content)
    ) {
      continue;
    }
    receipt = message.content;
  }
  return receipt;
}

export function runtimeV2ProviderReusableReadReceipt(
  candidate: RuntimeV2NormalizedToolCall,
  messages: readonly AgentMessage[],
  effects?: RuntimeV2ProviderEffectFacts,
): string | null {
  return runtimeV2ProviderCoveredReadReceipt(
    candidate,
    messages,
    effects,
  ) ||
    runtimeV2ProviderExactReadReceipt(candidate, messages, effects);
}
