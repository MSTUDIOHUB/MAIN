import type { RuntimeV2NormalizedProviderResult, RuntimeV2RunIdentity } from "./runtime-v2/contracts";
import type { CapsuleModelActivityContext, CapsulePromptProgress } from "./capsuleModelContext";
import type { SystemPermissionArea } from "./systemPermission";

export type CapsuleModelStage = "preparing" | "acquiring_lane" | "waiting" | "receiving";

interface CapsuleActivityOwner {
  readonly run: RuntimeV2RunIdentity;
  readonly commandKey: string;
  readonly signal: AbortSignal;
}

interface CapsuleActivityBase {
  readonly run: RuntimeV2RunIdentity;
  readonly commandKey: string;
  readonly key: string;
  readonly startedAt: number;
}

export type CapsuleLiveActivity = CapsuleActivityBase & (
  | {
      readonly kind: "model";
      readonly stage: CapsuleModelStage;
      readonly retry?: RuntimeV2NormalizedProviderResult["retry"];
      readonly context?: CapsuleModelActivityContext;
      readonly promptProgress?: CapsulePromptProgress;
      readonly publicCommentary?: string;
      readonly localReasoning?: boolean;
      readonly reasoning?: {
        readonly chars: number;
        readonly startedAt: number;
        readonly lastAt: number;
        readonly finishedAt?: number;
      };
      readonly canCallTools?: boolean;
      readonly canConcludeWithProse?: boolean;
    }
  | { readonly kind: "tool"; readonly toolName: string; readonly target: string; readonly validation: boolean;
      readonly systemPermission?: SystemPermissionArea;
      readonly permissionTiming?: { readonly pausedMs: number; readonly updatedAt: number } }
);

interface ActivityEntry {
  activity: CapsuleLiveActivity;
  readPreview?: () => string;
  disposeStream?: () => void;
  close(): void;
}

const entries = new Map<string, ActivityEntry>();
const listeners = new Set<() => void>();
let snapshot: readonly CapsuleLiveActivity[] = [];
let activitySequence = 0;

export function subscribeCapsuleLiveActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getCapsuleLiveActivitySnapshot(): readonly CapsuleLiveActivity[] {
  return snapshot;
}

/** Read the local decoder's existing buffer on demand. Activity snapshots are
 * shared with other surfaces and must never contain the text or its reader. */
export function getLocalReasoningPreview(activity: CapsuleLiveActivity | undefined): string {
  if (activity?.kind !== "model" || !activity.localReasoning) return "";
  for (const entry of entries.values()) {
    if (entry.activity !== activity) continue;
    try {
      const text = entry.readPreview?.() ?? "";
      const start = Math.max(0, text.length - 64_000);
      return text.slice(start + (start && /[\uDC00-\uDFFF]/.test(text[start]) ? 1 : 0));
    } catch {
      return "";
    }
  }
  return "";
}

function publish(): void {
  snapshot = Array.from(entries.values(), (entry) => entry.activity);
  for (const listener of listeners) {
    try { listener(); } catch { /* A presentation observer cannot fail the active request or tool. */ }
  }
}

function newActivityKey(): string {
  return String(++activitySequence);
}

function openActivity(owner: CapsuleActivityOwner, activity: CapsuleLiveActivity) {
  const { run, signal } = owner;
  const slot = JSON.stringify([
    run.sessionKey, run.sessionEpoch, run.turnId, run.runId, run.parentRunId, run.attemptId,
    activity.kind, activity.kind === "tool" ? owner.commandKey : null,
  ]);
  const entry: ActivityEntry = { activity, close };
  function close(): void {
    signal.removeEventListener("abort", close);
    entry.disposeStream?.();
    if (entries.get(slot) !== entry) return;
    entries.delete(slot);
    publish();
  }
  if (!signal.aborted) {
    const replaced = entries.get(slot);
    entries.set(slot, entry);
    replaced?.close();
    signal.addEventListener("abort", close, { once: true });
    publish();
  }
  return {
    close,
    entry,
    active: () => !signal.aborted && entries.get(slot) === entry,
    update(update: (current: CapsuleLiveActivity) => CapsuleLiveActivity): void {
      if (signal.aborted || entries.get(slot) !== entry) return;
      const next = update(entry.activity);
      if (next === entry.activity) return;
      entry.activity = next;
      publish();
    },
  };
}

/** Presentation only. The active Run owns visibility and each transport
 * dispatch owns its first output signal and temporary public prose. */
export function beginCapsuleModelActivity(run: RuntimeV2RunIdentity, commandKey: string, signal: AbortSignal) {
  const handle = openActivity({ run, commandKey, signal }, {
    kind: "model",
    stage: "preparing",
    run,
    commandKey,
    key: newActivityKey(),
    startedAt: Date.now(),
  });
  const setStage = (stage: CapsuleModelStage) => handle.update((current) =>
    current.kind !== "model" || current.stage === stage
      ? current : { ...current, stage, startedAt: Date.now() }
  );
  return {
    retrying(retry: NonNullable<RuntimeV2NormalizedProviderResult["retry"]>) {
      handle.update(current => current.kind === "model" ? { ...current, retry } : current);
    },
    setContext(context: CapsuleModelActivityContext | undefined): void {
      handle.update((current) =>
        current.kind !== "model" ? current : { ...current, context }
      );
    },
    setResponseCapabilities(capabilities: { canCallTools: boolean; canConcludeWithProse: boolean }): void {
      handle.update((current) =>
        current.kind !== "model" ? current : { ...current, ...capabilities }
      );
    },
    reportPromptProgress(promptProgress: CapsulePromptProgress): void {
      handle.update((current) =>
        current.kind !== "model" || current.stage === "receiving"
          ? current
          : { ...current, promptProgress }
      );
    },
    reportPublicCommentary(text: string): void {
      handle.update((current) =>
        current.kind !== "model" || (current.stage !== "waiting" && current.stage !== "receiving") ||
          (current.publicCommentary || "") === text
          ? current
          : { ...current, publicCommentary: text }
      );
    },
    acquiringLane: () => setStage("acquiring_lane"),
    preparing: () => setStage("preparing"),
    requestDispatched(showLocalDetails?: () => boolean) {
      handle.entry.disposeStream?.();
      const key = newActivityKey();
      handle.update((current) => current.kind === "model"
        ? { ...current, key, stage: "waiting", startedAt: Date.now(), promptProgress: undefined, publicCommentary: undefined,
          localReasoning: !!showLocalDetails, reasoning: undefined } : current);
      let observed = false;
      const receive = () => {
        if (observed) return;
        observed = true;
        handle.update((current) => current.kind === "model" && current.key === key && current.stage === "waiting"
          ? { ...current, stage: "receiving", startedAt: Date.now(), promptProgress: undefined } : current);
      };
      const active = () => handle.active() && handle.entry.activity.key === key;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let stats: Extract<CapsuleLiveActivity, { kind: "model" }>["reasoning"];
      let publishedAt = 0;
      let actionStarted = false;
      const discard = () => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
      };
      handle.entry.disposeStream = () => {
        discard();
        handle.entry.readPreview = undefined;
      };
      const flush = () => {
        discard();
        if (!active()) return;
        publishedAt = Date.now();
        handle.update(current => current.kind === "model" ? { ...current, reasoning: stats } : current);
      };
      function endReasoning() {
        if (!active() || actionStarted) return;
        actionStarted = true;
        if (!stats) return;
        stats = { ...stats, finishedAt: Date.now() };
        flush();
      }
      return Object.assign(receive, {
        readFrom(read: () => string) {
          if (active() && showLocalDetails) handle.entry.readPreview = () => showLocalDetails() ? read() : "";
        },
        endReasoning,
        counts({ reasoningChars, answerChars }: { reasoningChars: number; answerChars: number }) {
          if (!active() || actionStarted) return;
          if (reasoningChars > (stats?.chars ?? 0)) {
            receive();
            const now = Date.now();
            const first = !stats;
            stats = { chars: reasoningChars, startedAt: stats?.startedAt ?? now, lastAt: now };
            const delay = 200 - (now - publishedAt);
            if (first || delay <= 0) flush();
            else if (timer === undefined) timer = setTimeout(flush, delay);
          }
          if (answerChars > 0) endReasoning();
        },
      });
    },
    finish: handle.close,
  };
}

/** One observer per wire attempt. A retry replaces the previous dispatch,
 * including its pending timer, counts and access to the decoder. */
export function capsuleStreamObserver(activity: ReturnType<typeof beginCapsuleModelActivity>, showLocalDetails?: () => boolean) {
  let output: ReturnType<typeof activity.requestDispatched> | undefined;
  return {
    onRequestDispatched() {
      output = activity.requestDispatched(showLocalDetails);
      return output;
    },
    onOutputCounts(counts: { reasoningChars: number; answerChars: number }) { output?.counts(counts); },
    onToolStarted() { output?.endReasoning(); },
    ...(showLocalDetails ? { onLocalReasoningSource(read: () => string) { output?.readFrom(read); } } : {}),
  };
}

/** Call after the tool's admission and replay checks, at actual dispatch. */
export function beginCapsuleToolActivity(owner: CapsuleActivityOwner & {
  readonly toolName: string;
  readonly target: string;
  readonly validation?: boolean;
}) {
  const entry = openActivity(owner, {
    kind: "tool",
    run: owner.run,
    commandKey: owner.commandKey,
    key: newActivityKey(),
    startedAt: Date.now(),
    toolName: owner.toolName,
    target: owner.target,
    validation: owner.validation === true,
  });
  return Object.assign(entry.close, {
    systemPermission(area: SystemPermissionArea | null, pausedMs?: number) {
      entry.update(current => current.kind === "tool" && current.toolName === "run_command" &&
        (current.systemPermission !== (area ?? undefined) || pausedMs !== undefined)
        ? { ...current, systemPermission: area ?? undefined,
          ...(pausedMs !== undefined ? { permissionTiming: { pausedMs, updatedAt: Date.now() } } : {}) }
        : current);
    },
  });
}
