import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import type { TurnAggregateV1 } from "./aggregate";
import type { CapsuleLiveActivity } from "../capsuleLiveActivity";
import { PERMISSION_HEARTBEAT_GRACE_MS } from "../systemPermission";
import type { RuntimeV2RunIdentity } from "./contracts";

export interface PendingPermissionWait {
  readonly run: RuntimeV2RunIdentity;
  readonly commandKey: string;
  readonly pausedMs: number;
}

/** Capture only timing and identity before Stop tears down the IPC channel. */
export function pendingPermissionWait(
  run: RuntimeV2RunIdentity | undefined,
  now: number,
  activities: readonly CapsuleLiveActivity[],
): PendingPermissionWait | undefined {
  if (!run) return;
  for (const tool of activities) {
    if (tool.kind !== "tool" || tool.toolName !== "run_command" || !tool.permissionTiming ||
        !isSameCanonicalRunIdentity(tool.run, run)) continue;
    const { pausedMs, updatedAt } = tool.permissionTiming;
    const live = tool.systemPermission ? Math.min(PERMISSION_HEARTBEAT_GRACE_MS, Math.max(0, now - updatedAt)) : 0;
    const elapsed = Math.min(now - tool.startedAt, pausedMs + live);
    if (elapsed > 0) return { run, commandKey: tool.commandKey, pausedMs: elapsed };
  }
}

/** Foreground commands serialize. Count each native cumulative pause exactly
 * once, first from the live command and then from its durable receipt. Never
 * change the wall-clock timestamps used for ownership and hard deadlines. */
export function turnPermissionWaitMs(
  state: TurnAggregateV1 | null | undefined,
  now: number,
  activities: readonly CapsuleLiveActivity[] = [],
  since = 0,
): number {
  if (!state?.run?.identity || !state.turn) return 0;
  const { turn } = state;
  const commands = new Map<string, { at: number; run: typeof state.run.identity }>();
  let total = 0;
  for (const event of state.events) {
    if (event.at < since) continue;
    if (event.type === "command.scheduled" && event.command.payload.toolName === "run_command" &&
        event.run.turnId === turn.turnId && event.run.sessionKey === turn.sessionKey &&
        event.run.sessionEpoch === turn.sessionEpoch && event.run.parentRunId === state.run.identity.parentRunId &&
        isSameCanonicalRunIdentity(event.run, event.command.run)) {
      commands.set(event.command.idempotencyKey, { at: event.at, run: event.run });
    }
    if (event.type !== "tool.completed" && event.type !== "validation.completed" && event.type !== "command.completed") continue;
    const start = commands.get(event.idempotencyKey);
    if (!start || !isSameCanonicalRunIdentity(start.run, event.run)) continue;
    commands.delete(event.idempotencyKey);
    const wait = event.systemPermissionWaitMs;
    if (wait && Number.isSafeInteger(wait) && wait > 0 && wait <= event.at - start.at &&
        (event.type !== "command.completed" || event.status === "canceled") &&
        !(event.type === "tool.completed" && event.receiptOrigin === "replayed") &&
        !(event.type === "validation.completed" && event.reusedValidationEventId)) {
      total += wait;
    }
  }
  if (state.run.status !== "running" || !commands.size) return total;
  const pending = pendingPermissionWait(state.run.identity, now, activities);
  const start = pending && commands.get(pending.commandKey);
  if (pending && start && isSameCanonicalRunIdentity(start.run, pending.run))
    total += Math.max(0, Math.min(now - start.at, pending.pausedMs));
  return total;
}
