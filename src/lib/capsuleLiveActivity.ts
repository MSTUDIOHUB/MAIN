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
      readonly canCallTools?: boolean;
      readonly canConcludeWithProse?: boolean;
    }
  | { readonly kind: "tool"; readonly toolName: string; readonly target: string; readonly validation: boolean;
      readonly systemPermission?: SystemPermissionArea;
      readonly permissionTiming?: { readonly pausedMs: number; readonly updatedAt: number } }
);

interface ActivityEntry {
  activity: CapsuleLiveActivity;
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
  const entry = openActivity({ run, commandKey, signal }, {
    kind: "model",
    stage: "preparing",
    run,
    commandKey,
    key: newActivityKey(),
    startedAt: Date.now(),
  });
  const setStage = (stage: CapsuleModelStage) => entry.update((current) =>
    current.kind !== "model" || current.stage === stage
      ? current : { ...current, stage, startedAt: Date.now() }
  );
  return {
    retrying(retry: NonNullable<RuntimeV2NormalizedProviderResult["retry"]>) {
      entry.update(current => current.kind === "model" ? { ...current, retry } : current);
    },
    setContext(context: CapsuleModelActivityContext | undefined): void {
      entry.update((current) =>
        current.kind !== "model" ? current : { ...current, context }
      );
    },
    setResponseCapabilities(capabilities: { canCallTools: boolean; canConcludeWithProse: boolean }): void {
      entry.update((current) =>
        current.kind !== "model" ? current : { ...current, ...capabilities }
      );
    },
    reportPromptProgress(promptProgress: CapsulePromptProgress): void {
      entry.update((current) =>
        current.kind !== "model" || current.stage === "receiving"
          ? current
          : { ...current, promptProgress }
      );
    },
    reportPublicCommentary(text: string): void {
      entry.update((current) =>
        current.kind !== "model" || (current.stage !== "waiting" && current.stage !== "receiving") ||
          (current.publicCommentary || "") === text
          ? current
          : { ...current, publicCommentary: text }
      );
    },
    acquiringLane: () => setStage("acquiring_lane"),
    preparing: () => setStage("preparing"),
    requestDispatched(): () => void {
      const key = newActivityKey();
      entry.update((current) => current.kind === "model"
        ? { ...current, key, stage: "waiting", startedAt: Date.now(), promptProgress: undefined, publicCommentary: undefined } : current);
      let observed = false;
      return () => {
        if (observed) return;
        observed = true;
        entry.update((current) => current.kind === "model" && current.key === key && current.stage === "waiting"
          ? { ...current, stage: "receiving", startedAt: Date.now(), promptProgress: undefined } : current);
      };
    },
    finish: entry.close,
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
