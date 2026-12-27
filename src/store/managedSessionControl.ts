import type { AppState, Session } from "./useAppStore";
import { parseSessionRuntimeKey, resolveSessionRuntimeKey } from "../lib/sessionTypes";
import { normalizeRuntimeV2Checkpoint } from "../lib/runtime-v2/checkpoint";
import type { RuntimeV2RunIdentity } from "../lib/runtime-v2/contracts";
import type { TurnCapability } from "../lib/turnCapabilities";

export interface ManagedSessionCaller {
  callerSessionKey: string;
  callerEpoch?: string;
  callerRun?: RuntimeV2RunIdentity;
  operationId?: string;
  signal?: AbortSignal;
  restrictions?: readonly TurnCapability[];
  approvalRequired?: readonly TurnCapability[];
}

export interface MainControlRequest extends ManagedSessionCaller {
  workspace: string;
  args: Record<string, unknown>;
  inspect: boolean;
  reviewCurrent?: (state: AppState) => boolean;
}

export interface SessionRunTarget {
  sessionEpoch: string;
  turnId: string;
  runId: string;
  attemptId: string;
}

export function sessionControlFailure(errorCode: string, message: string) {
  return { ok: false as const, errorCode, message };
}

export const staleCaller = () => sessionControlFailure("SESSION_STALE", "The calling session or run changed before dispatch.");
export const staleTarget = () => sessionControlFailure("TARGET_STALE", "The target session or run changed. Refresh it before continuing.");

export function sameSessionRun(a: SessionRunTarget | null | undefined, b: SessionRunTarget) {
  return a?.sessionEpoch === b.sessionEpoch && a.turnId === b.turnId &&
    a.runId === b.runId && a.attemptId === b.attemptId;
}

/** Capture the caller before the first await. A bound action must never fall
 * back to the visible desktop session, including after deletion/recreation. */
export function captureSessionCaller(get: () => AppState, scope: string, input: ManagedSessionCaller) {
  const key = input.callerSessionKey;
  const caller = parseSessionRuntimeKey(key);
  const record = () => get().sessionsByWorkspace[scope]?.find(s => s.id === caller?.sessionId);
  const epoch = input.callerEpoch ?? input.callerRun?.sessionEpoch ?? record()?.planLifecycleEpoch;
  return () => {
    if (input.signal?.aborted || !caller || caller.workspaceKey !== scope ||
        key !== resolveSessionRuntimeKey(scope, caller.sessionId) || !epoch || record()?.planLifecycleEpoch !== epoch) return false;
    const state = get();
    const runtime = state.planLifecycle?.sessionKey === key &&
        resolveSessionRuntimeKey(state.currentWorkspace, state.currentSessionId) === key
      ? state : state.runtimeBySessionKey[key];
    if (input.callerEpoch && (runtime?.planLifecycle?.sessionKey !== key ||
        runtime.planLifecycle.sessionEpoch !== epoch)) return false;
    const run = input.callerRun;
    if (!run) return true;
    if (run.sessionEpoch !== epoch || run.sessionKey !== key || runtime?.currentTurnId !== run.turnId) return false;
    const checkpoint = normalizeRuntimeV2Checkpoint(runtime.runtimeV2Checkpoints?.[run.turnId], {
      workspaceKey: scope, sessionKey: key, turnId: run.turnId, sessionEpoch: epoch,
    });
    return checkpoint?.aggregate.run?.status === "running" && sameSessionRun(checkpoint.aggregate.run.identity, run);
  };
}

/** A delegated turn remains scoped even inside a previously independent
 * conversation. A subsequent user-authored turn owns its own authority. */
export function managedCaller(state: AppState, key: string, turnId?: string): boolean {
  const owner = parseSessionRuntimeKey(key);
  if (!owner) return false;
  const record = state.sessionsByWorkspace?.[owner.workspaceKey]?.find(session => session.id === owner.sessionId);
  const runtime = state.planLifecycle?.sessionKey === key ? state : state.runtimeBySessionKey?.[key];
  const id = turnId ?? runtime?.currentTurnId;
  const source = runtime?.conversationTurns?.find(turn => turn.id === id)?.workspaceInstructionSource;
  return source === "managed_session" || (!!id && record?.managedDispatch?.turnId === id) ||
    (!source && !!record?.managedByParentSessionKey);
}

export function sessionRequiresHydration(record: Session | undefined) {
  if (!record || record.storageStatus === "missing") return true;
  if (record.recordingDisabled || record.storageStatus === "temporary") return false;
  return !record.runtimeSnapshot || !Array.isArray(record.messages) ||
    record.transcriptPartial || record.runtimeSnapshot.transcriptPartial ||
    (record.messageCount ?? 0) > record.messages.length ||
    (record.turnCount ?? 0) > (record.runtimeSnapshot.conversationTurns?.length ?? 0);
}

export function isCompleteSessionBase(record: Session, key: string, previous?: Session) {
  const lifecycle = record.runtimeSnapshot?.planLifecycle;
  return !sessionRequiresHydration(record) &&
    (!lifecycle || (lifecycle.sessionKey === key && (!record.planLifecycleEpoch || lifecycle.sessionEpoch === record.planLifecycleEpoch))) &&
    (!previous?.planLifecycleEpoch || record.planLifecycleEpoch === previous.planLifecycleEpoch) &&
    (record.storageRevision ?? 0) >= (previous?.storageRevision ?? 0);
}

export function admittedSessionRun(record: Session, scope: string, turnId: string, durable: boolean) {
  const epoch = record.planLifecycleEpoch;
  const key = resolveSessionRuntimeKey(scope, record.id);
  if (!key || !epoch || (durable && (record.storageStatus !== "ok" || !record.storageRevision))) return;
  const cp = normalizeRuntimeV2Checkpoint(record.runtimeSnapshot?.runtimeV2Checkpoints?.[turnId], {
    workspaceKey: scope, sessionEpoch: epoch, sessionKey: key, turnId,
  });
  const run = cp?.aggregate.run?.identity;
  if (run && run.parentRunId === null && run.sessionKey === key && run.sessionEpoch === epoch &&
      run.turnId === turnId && cp?.aggregate.events.some(e => e.type === "run.started" && sameSessionRun(e.run, run))) return run;
}
