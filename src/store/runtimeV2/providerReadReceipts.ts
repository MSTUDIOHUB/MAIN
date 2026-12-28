import { knowledgeReferenceScopeHash, type KnowledgeReference } from "../../lib/knowledgeReferences";
import type { AgentMessage } from "../../lib/agentMessages";
import {
  extractReadFileWindowMetadata,
  extractExactReadFileWindow,
  type ReadFileWindowMetadata,
  planReadFileWindowCoverage,
  replayReadFileWindowFromResult,
} from "../../lib/readFileWindow";
import type { RuntimeV2NormalizedToolCall } from "../../lib/runtime-v2";
import { UPDATE_RUNTIME_V2_TASKS_TOOL_NAME, validateRuntimeV2TurnTasksSubmission } from "../../lib/runtime-v2/turnTaskReceipt";
import { getShellToolCwd, SHELL_EXECUTION_TOOLS } from "../../lib/toolExecutionContract";
import { sameRuntimeV2File } from "../../lib/runtime-v2/fileIdentity";
import { sha256Hex } from "../../lib/sha256";
import { isWorkspaceMutationToolName } from "../../lib/workspaceMutationTools";
import { matchesRuntimeV2SourceReplay, replayRuntimeV2SourceWindows } from "./executionSourceReplay";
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

function unusableRead(id: string, effects?: RuntimeV2ProviderEffectFacts) {
  return effects?.invalidatedSourceReadToolCallIds?.has(id) || effects?.failedToolCallIds?.has(id) ||
    effects?.unexecutedToolCallIds?.has(id) || effects?.inconclusiveInspectionIds?.has(id);
}

function sourcePageMetadata(content: string) {
  const page = extractReadFileWindowMetadata(content);
  return page?.returnedStartChar !== undefined && !page.truncated
    ? extractExactReadFileWindow(content)?.metadata : page;
}

/** Keep the source of cached bytes, the current version and the duplicate
 * guard on one chronology. A replay can close a range but cannot be the
 * origin of another replay. A correction opens only its own target. */
function readHistory(
  candidate: RuntimeV2NormalizedToolCall,
  messages: readonly AgentMessage[],
  effects?: RuntimeV2ProviderEffectFacts,
) {
  const workspace = effects?.workspaceKey;
  const path = String(candidate.arguments.path || "");
  const file = candidate.name === "read_file";
  const calls = new Map<string, { name: string; arguments: Record<string, unknown> }>();
  let windows: { metadata: ReadFileWindowMetadata; content: string; originId?: string }[] = [];
  const characterReplays = new Set<string>();
  let exact: string | null = null;
  let exactHasOrigin = false;
  let version = "";
  let replayed = false;
  const reopen = () => {
    replayed = false;
    characterReplays.clear();
  };
  const reset = () => {
    reopen();
    exact = null;
    exactHasOrigin = false;
    version = "";
    windows.length = 0;
  };
  const identity = runtimeV2ProviderToolCallIdentity(candidate);
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const call of message.tool_calls || []) {
        calls.set(call.id, { name: call.function.name, arguments: parsedToolCallArguments(call.function.arguments) });
      }
    }
    if (message.role !== "tool" || !message.tool_call_id) continue;
    const id = message.tool_call_id;
    const call = calls.get(id);
    if (!call) continue;
    const targets = committedMutationTargets(id, call.name, effects);
    if (targets) {
      // Only the ledger can establish that a read survived an unrelated edit.
      // Search results, navigation and transcript-only reads have no such proof.
      if (!file || !effects?.verifiedSourceReplays || !targets.length ||
          targets.some(target => target === "*" || sameRuntimeV2File(target, path, workspace))) {
        reset();
      } else {
        windows = windows.filter(window => window.originId);
        if (!exactHasOrigin) exact = null;
      }
      continue;
    }
    if (file && effects?.correctiveReplayTargetsByToolCallId?.get(id)?.some(target =>
      sameRuntimeV2File(target, path, workspace))) reopen();
    if (call.name !== candidate.name || unusableRead(id, effects) || typeof message.content !== "string") continue;
    const content = message.content;
    let originId: string | undefined;
    if (file) {
      if (!sameRuntimeV2File(String(call.arguments.path || ""), path, workspace)) continue;
      const cached = effects?.replayedToolCallIds?.has(id);
      const source = effects?.sourceReadVersionsByToolCallId?.get(id);
      if (source && (source.laterWriteVersion || !sameRuntimeV2File(source.target, path, workspace) ||
          (source.receipt !== undefined && source.receipt !== content))) continue;
      const metadata = sourcePageMetadata(content);
      if (metadata?.contentVersion) {
        if (!sameRuntimeV2File(metadata.path, path, workspace) ||
            (source && source.version !== metadata.contentVersion)) continue;
        if (cached && effects?.verifiedSourceReplays) {
          const proof = effects.verifiedSourceReplays.get(id);
          if (!proof || !matchesRuntimeV2SourceReplay(proof, path, content, workspace)) continue;
        }
        if (version && version !== metadata.contentVersion) reset();
        version = metadata.contentVersion;
        if (source?.receipt === content && /^sha256-[a-f0-9]{64}$/.test(version)) originId = id;
        if (metadata.returnedStartChar !== undefined && metadata.truncated) {
          if (cached) characterReplays.add(id);
        } else if (metadata.totalLines === 0 ? extractExactReadFileWindow(content) :
            metadata.returnedStartLine > 0 && metadata.returnedEndLine >= metadata.returnedStartLine) {
          if (cached) replayed = true;
          else windows.push({ metadata, content, originId });
        }
      }
      if (cached) continue;
    }
    if (isRuntimeV2ReusableReadResult(content) && runtimeV2ProviderToolCallIdentity(call) === identity) {
      exact = content;
      exactHasOrigin = !!originId;
    }
  }
  return { windows, version, replayed, exact, characterReplays };
}

type ReadHistory = ReturnType<typeof readHistory>;

function coversLines(candidate: RuntimeV2NormalizedToolCall, history: ReadHistory) {
  if (candidate.name !== "read_file" || candidate.arguments.symbol || candidate.arguments.expected_version ||
      candidate.arguments.start_char !== undefined || !history.windows.length) return false;
  const total = history.windows[history.windows.length - 1]!.metadata.totalLines;
  if (total === 0) return true;
  return planReadFileWindowCoverage(candidate.arguments, total,
    history.windows.filter(w => w.metadata.totalLines === total).map(({ metadata }) =>
      ({ startLine: metadata.returnedStartLine, endLine: metadata.returnedEndLine }))).fullyCovered;
}

export function runtimeV2ProviderReadIsFullyCovered(
  candidate: RuntimeV2NormalizedToolCall,
  messages: readonly AgentMessage[],
  effects?: RuntimeV2ProviderEffectFacts,
): boolean {
  return candidate.name === "read_file" && coversLines(candidate, readHistory(candidate, messages, effects));
}

/** Reconstruct the closure across restore. Alternate line arguments alone
 * cannot reopen a range that is still visible at the same version. */
export function runtimeV2ProviderCoveredSourceReplayIsClosed(
  candidate: RuntimeV2NormalizedToolCall,
  messages: readonly AgentMessage[],
  effects?: RuntimeV2ProviderEffectFacts,
): boolean {
  if (!effects || candidate.name !== "read_file") return false;
  const history = readHistory(candidate, messages, effects);
  return history.replayed && coversLines(candidate, history);
}

export function runtimeV2ProviderReadIsMaterialized(
  candidate: RuntimeV2NormalizedToolCall,
  materialized: readonly RuntimeV2MaterializedSourceCoverage[],
  workspace?: string,
): boolean {
  if (candidate.name !== "read_file" || candidate.arguments.symbol || candidate.arguments.expected_version ||
      candidate.arguments.start_char !== undefined) return false;
  const current = materialized.find(entry =>
    sameRuntimeV2File(entry.target, String(candidate.arguments.path || ""), workspace));
  if (!current) return false;
  return current.totalLines === 0 ? current.complete :
    planReadFileWindowCoverage(candidate.arguments, current.totalLines, [...current.windows]).fullyCovered;
}

/** Compare the actual cache page with this decision. max_chars can
 * legitimately return fewer lines than the requested end_line. */
export function runtimeV2ProviderCachedPageAlreadyVisible(
  candidate: RuntimeV2NormalizedToolCall,
  receipt: string | undefined,
  messages: readonly AgentMessage[],
  effects: RuntimeV2ProviderEffectFacts,
  materialized: readonly RuntimeV2MaterializedSourceCoverage[],
  workspace?: string,
  visibleCharacterPages?: ReadonlySet<string>,
): boolean {
  if (!receipt || candidate.name !== "read_file") return false;
  const page = sourcePageMetadata(receipt);
  const path = String(candidate.arguments.path || "");
  if (!page?.contentVersion || !sameRuntimeV2File(path, page.path, workspace)) return false;
  const history = readHistory(candidate, messages, effects);
  if (page.contentVersion !== history.version) return false;
  if (page.returnedStartChar !== undefined && page.truncated) {
    return [...history.characterReplays].some(id => visibleCharacterPages?.has(id) &&
      effects.verifiedSourceReplays?.get(id)?.receipt === receipt);
  }
  if (!history.replayed || !extractExactReadFileWindow(receipt)) return false;
  const focused = { ...candidate, arguments: {
    path, start_line: page.returnedStartLine, end_line: page.returnedEndLine,
    max_lines: page.returnedEndLine - page.returnedStartLine + 1,
  } };
  const visible = materialized.filter(entry => entry.version === page.contentVersion && entry.totalLines === page.totalLines);
  return coversLines(focused, history) && runtimeV2ProviderReadIsMaterialized(focused, visible, workspace);
}

/** The path has already been matched against the workspace. Use its original
 * spelling to preserve the source receipt when an absolute path was aliased. */
function focusedReceipt(candidate: RuntimeV2NormalizedToolCall, history: ReadHistory): string | null {
  if (!coversLines(candidate, history)) return null;
  for (let i = history.windows.length - 1; i >= 0; i--) {
    const { content, metadata } = history.windows[i]!;
    const receipt = replayReadFileWindowFromResult(content, { ...candidate.arguments, path: metadata.path });
    if (receipt) return receipt;
  }
  return replayRuntimeV2SourceWindows(history.windows, candidate.arguments);
}

export function runtimeV2ProviderCoveredReadReceipt(
  candidate: RuntimeV2NormalizedToolCall,
  messages: readonly AgentMessage[],
  effects?: RuntimeV2ProviderEffectFacts,
): string | null {
  return candidate.name === "read_file" ? focusedReceipt(candidate, readHistory(candidate, messages, effects)) : null;
}

function canReuse(candidate: RuntimeV2NormalizedToolCall) {
  return runtimeV2ProviderCachedReadCanReplay(candidate) &&
    !(candidate.name === "read_file" && (candidate.arguments.symbol || candidate.arguments.expected_version));
}

export function runtimeV2ProviderExactReadReceipt(
  candidate: RuntimeV2NormalizedToolCall,
  messages: readonly AgentMessage[],
  effects?: RuntimeV2ProviderEffectFacts,
): string | null {
  return canReuse(candidate) ? readHistory(candidate, messages, effects).exact : null;
}

export function runtimeV2ProviderReusableReadReceipt(
  candidate: RuntimeV2NormalizedToolCall,
  messages: readonly AgentMessage[],
  effects?: RuntimeV2ProviderEffectFacts,
): string | null {
  if (!canReuse(candidate)) return null;
  const history = readHistory(candidate, messages, effects);
  return focusedReceipt(candidate, history) ?? history.exact;
}
