import type { RuntimeV2CheckpointV4 } from "./runtime-v2/checkpoint";

export type ProviderTokenUsage = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cachedInputTokens?: number;
};

export interface ProviderUsageOwner {
  readonly sessionKey: string;
  readonly turnId: string;
}

export function selectUsageTurnId(s: {
  currentTurnId: string | null;
  conversationTurns: readonly { id: string; uiVisibility?: string }[];
}): string | null {
  if (s.currentTurnId && s.conversationTurns.some((turn) => turn.id === s.currentTurnId && turn.uiVisibility !== "internal")) {
    return s.currentTurnId;
  }
  for (let index = s.conversationTurns.length - 1; index >= 0; index--) {
    const turn = s.conversationTurns[index];
    if (turn.uiVisibility !== "internal") return turn.id;
  }
  return null;
}

interface TurnProviderUsage {
  readonly startedAt: number;
  readonly pending: number;
  readonly unreported: number;
  readonly reported: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheReports: number;
}

const turnUsage = new Map<string, TurnProviderUsage>();
const listeners = new Set<() => void>();

function usageKey(owner: ProviderUsageOwner): string {
  return JSON.stringify([owner.sessionKey, owner.turnId]);
}

function emptyUsage(startedAt = 0): TurnProviderUsage {
  return { startedAt, pending: 0, unreported: 0, reported: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0, cacheReports: 0 };
}

export function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function addUsage(current: TurnProviderUsage, usage: ProviderTokenUsage | Readonly<Record<string, number>> | undefined): TurnProviderUsage {
  const input = tokenCount(usage?.inputTokens);
  const output = tokenCount(usage?.outputTokens);
  const total = tokenCount(usage?.totalTokens);
  const cached = tokenCount(usage?.cachedInputTokens);
  if (input === undefined || output === undefined) return { ...current, unreported: current.unreported + 1 };
  const cacheReported = cached !== undefined && cached <= input;
  return {
    ...current,
    reported: current.reported + 1,
    inputTokens: current.inputTokens + input,
    outputTokens: current.outputTokens + output,
    totalTokens: current.totalTokens + (total ?? input + output),
    cachedInputTokens: current.cachedInputTokens + (cacheReported ? cached : 0),
    cacheReports: current.cacheReports + Number(cacheReported),
  };
}

function publishUsage(key: string, usage: TurnProviderUsage) {
  turnUsage.delete(key);
  turnUsage.set(key, usage);
  // Durable checkpoint receipts are the fallback for older inactive turns.
  if (turnUsage.size > 256) {
    for (const [olderKey, older] of turnUsage) {
      if (olderKey !== key && older.pending === 0) {
        turnUsage.delete(olderKey);
        break;
      }
    }
  }
  for (const listener of listeners) {
    try { listener(); }
    catch { /* Usage presentation cannot affect a provider attempt. */ }
  }
}

export function beginProviderUsageAttempt(owner: ProviderUsageOwner): (usage?: ProviderTokenUsage) => void {
  const key = usageKey(owner);
  const current = turnUsage.get(key) ?? emptyUsage(Date.now());
  publishUsage(key, { ...current, pending: current.pending + 1 });
  let settled = false;
  return (usage) => {
    if (settled) return;
    settled = true;
    const summary = turnUsage.get(key)!;
    publishUsage(key, addUsage({ ...summary, pending: summary.pending - 1 }, usage));
  };
}

export function getLiveTurnProviderUsage(owner: ProviderUsageOwner | null): TurnProviderUsage | undefined {
  return owner ? turnUsage.get(usageKey(owner)) : undefined;
}

export function subscribeTurnProviderUsage(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function summarizeTurnProviderUsage(
  owner: ProviderUsageOwner | null,
  live: TurnProviderUsage | undefined,
  checkpoint: RuntimeV2CheckpointV4 | undefined,
) {
  let summary = live ?? emptyUsage();
  let restored = false;
  if (owner && checkpoint?.owner.sessionKey === owner.sessionKey && checkpoint.owner.turnId === owner.turnId) {
    for (const event of checkpoint.events) {
      if (event.type !== "provider.responded" || (live && event.at >= live.startedAt)) continue;
      summary = addUsage(summary, event.result.usage);
      restored = true;
    }
  }
  return { ...summary, restored };
}
