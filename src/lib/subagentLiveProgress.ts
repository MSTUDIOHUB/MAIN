import type { RuntimeV2RunIdentity } from "./runtime-v2/contracts";
import type { SubagentRunSnapshot } from "./subagents";

export interface SubagentLiveTool {
  readonly name: string;
  readonly target?: string;
  readonly startedAt: number;
}

interface OutputCounts {
  readonly reasoningChars?: number;
  readonly answerChars?: number;
}

/** Presentation only. Request stages come from capsuleLiveActivity. There is
 * deliberately no result, status, tool payload or model text in this store. */
export interface SubagentLiveProgress extends OutputCounts {
  readonly run: RuntimeV2RunIdentity;
  readonly jobId: string;
  readonly startedAt: number;
  readonly lastOutputAt?: number;
  readonly tool?: SubagentLiveTool;
  readonly recentTools: readonly SubagentLiveTool[];
  readonly completedToolCalls: number;
  readonly sourcePaths: readonly string[];
  readonly awaitingJoin: boolean;
}

const entries = new Map<string, { value: SubagentLiveProgress; close(): void }>();
const listeners = new Set<() => void>();
let snapshot: readonly SubagentLiveProgress[] = [];
const OUTPUT_INTERVAL_MS = 160;

export function getSubagentLiveProgressSnapshot(): readonly SubagentLiveProgress[] {
  return snapshot;
}

export function subscribeSubagentLiveProgress(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function subagentLiveProgressFor(
  items: readonly SubagentLiveProgress[],
  child: Pick<SubagentRunSnapshot, "id" | "threadId" | "sessionEpoch" | "parentTurnId" | "parentRunId" | "runId" | "attemptId" | "status">,
): SubagentLiveProgress | undefined {
  if (!child.runId || !child.parentRunId || !["queued", "starting", "running", "summarizing"].includes(child.status)) return;
  // Historical panel records do not contain epoch or attempt. Never pick a
  // side if two live owners would both match the visible identity.
  let match: SubagentLiveProgress | undefined;
  for (const item of items) {
    const { run } = item;
    if (item.jobId !== child.id || run.sessionKey !== child.threadId || run.turnId !== child.parentTurnId ||
        run.parentRunId !== child.parentRunId || run.runId !== child.runId ||
        (child.sessionEpoch !== undefined && child.sessionEpoch !== run.sessionEpoch) ||
        (child.attemptId !== undefined && child.attemptId !== run.attemptId)) continue;
    if (match) return;
    match = item;
  }
  return match;
}

function publish(): void {
  snapshot = Array.from(entries.values(), entry => entry.value);
  for (const listener of listeners) {
    try { listener(); } catch { /* An observer cannot affect the child. */ }
  }
}

function relativePath(value: unknown): string | undefined {
  if (typeof value !== "string" || !value || value.length > 1_024 ||
      !/^[\p{L}\p{M}\p{N} _./()\[\]@+\-\\]+$/u.test(value)) return;
  const path = value.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!path || path.split("/").some(part => !part || part === ".." || part === ".")) return;
  return path;
}

// Only known path arguments and already-authorized Skill identifiers are
// eligible. Generic tool targets can be commands, prompts, URLs or queries.
function toolTarget(name: string, value: unknown): string | undefined {
  if (name === "load_skill") return typeof value === "string" && /^[\w./:-]{1,96}$/.test(value) &&
    !value.includes("://") && !value.startsWith("/") && !value.includes("..") ? value : undefined;
  if (!["read_file", "list_directory", "grep_search", "get_file_outline", "code_ast_query",
    "find_symbol_references", "replace_in_file", "write_file", "delete_workspace_path"].includes(name)) return;
  const path = relativePath(value);
  return path && path.length > 96 ? "…" + path.slice(-95) : path;
}

export type SubagentLiveProgressHandle = ReturnType<typeof beginSubagentLiveProgress>;

/** Open one attempt. A newer owner supersedes all callbacks for the same
 * slot. The parent keeps the entry until it consumes the whole join batch. */
export function beginSubagentLiveProgress(
  run: RuntimeV2RunIdentity,
  jobId: string,
  signal: AbortSignal,
  owners?: Map<string, () => void>,
) {
  const { sessionKey, sessionEpoch, turnId, runId, parentRunId, attemptId } = run;
  const key = JSON.stringify([sessionKey, sessionEpoch, turnId, runId, parentRunId, attemptId, jobId]);
  const entry: { value: SubagentLiveProgress; close(): void } = {
    value: {
      run: { sessionKey, sessionEpoch, turnId, runId, parentRunId, attemptId }, jobId, startedAt: Date.now(),
      completedToolCalls: 0, sourcePaths: [], recentTools: [], awaitingJoin: false,
    },
    close,
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Pick<SubagentLiveProgress, "answerChars" | "reasoningChars" | "lastOutputAt"> | undefined;
  let requestId = 0;
  const active = () => entries.get(key) === entry && !entry.value.awaitingJoin;
  function discardPending() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    pending = undefined;
  }
  function close() {
    signal.removeEventListener("abort", close);
    discardPending();
    if (owners?.get(jobId) === close) owners.delete(jobId);
    if (entries.get(key) !== entry) return;
    entries.delete(key);
    publish();
  }
  function update(patch: Partial<SubagentLiveProgress>) {
    if (!active()) return;
    entry.value = { ...entry.value, ...pending, ...patch };
    discardPending();
    publish();
  }
  if (!signal.aborted) {
    owners?.get(jobId)?.();
    const previous = entries.get(key);
    entries.set(key, entry);
    previous?.close();
    owners?.set(jobId, close);
    signal.addEventListener("abort", close, { once: true });
    publish();
  }
  return {
    beginRequest() {
      const id = ++requestId;
      discardPending();
      if (entry.value.lastOutputAt !== undefined) {
        update({ reasoningChars: undefined, answerChars: undefined, lastOutputAt: undefined });
      }
      let publishedAt: number | undefined;
      function flush() {
        if (id !== requestId || !pending) return;
        publishedAt = Date.now();
        update({});
      }
      return {
        report({ reasoningChars, answerChars }: OutputCounts) {
          if (id !== requestId || !active()) return;
          const previous = pending ?? entry.value;
          const reasoning = reasoningChars !== undefined && Number.isSafeInteger(reasoningChars) && reasoningChars >= 0 ? reasoningChars : undefined;
          const answer = answerChars !== undefined && Number.isSafeInteger(answerChars) && answerChars >= 0 ? answerChars : undefined;
          if (reasoning === undefined && answer === undefined) return;
          if (previous.lastOutputAt === undefined && !reasoning && !answer) return;
          if (previous.reasoningChars === reasoning && previous.answerChars === answer) return;
          const now = Date.now();
          pending = { reasoningChars: reasoning, answerChars: answer, lastOutputAt: now };
          const elapsed = publishedAt === undefined ? OUTPUT_INTERVAL_MS : now - publishedAt;
          if (elapsed >= OUTPUT_INTERVAL_MS || elapsed < 0) flush();
          else timer ??= setTimeout(flush, OUTPUT_INTERVAL_MS - elapsed);
        },
        close() {
          if (id !== requestId) return;
          flush();
          requestId++;
        },
      };
    },
    beginTool(name: string, target?: unknown): () => void {
      const tool = { name, target: toolTarget(name, target), startedAt: Date.now() };
      update({ tool });
      return () => {
        if (entry.value.tool !== tool) return;
        update({ tool: undefined, completedToolCalls: entry.value.completedToolCalls + 1,
          recentTools: [tool, ...entry.value.recentTools.slice(0, 4)] });
      };
    },
    observeSource(value: string) {
      const path = relativePath(value);
      if (path && !entry.value.sourcePaths.includes(path)) update({ sourcePaths: [...entry.value.sourcePaths, path] });
    },
    awaitJoin() {
      requestId++;
      update({ awaitingJoin: true, tool: undefined });
    },
    close,
  };
}
