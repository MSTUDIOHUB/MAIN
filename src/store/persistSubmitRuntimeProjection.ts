import type { ProjectSessionSaveOptions } from "../lib/projectSessionMutationCoordinator";

export type SubmitSessionPersistence = (
  scopeKey: string,
  session: unknown,
  options?: ProjectSessionSaveOptions,
) => Promise<unknown>;

export type SubmitSessionCheckpointAppend = (
  workspace: string,
  sessionId: number | string,
  input: {
    turnId: string;
    expectedSessionRevision: number;
    expectedCheckpointRevision: number;
    event: unknown;
    updatedAtMs: number;
    nextCheckpoint?: unknown;
  },
  options?: ProjectSessionSaveOptions,
) => Promise<{
  readonly fallbackRequired: boolean;
  readonly storageRevision: number;
  readonly updatedAtMs?: number;
}>;

/** Owner checks run at the durable queue head, before bytes can commit. */
export function withSubmitSessionPersistenceOwner(
  persist: SubmitSessionPersistence,
  isCurrent: () => boolean,
): SubmitSessionPersistence {
  return (scopeKey, session, options) => persist(scopeKey, session, {
    ...options,
    isCurrent: () => isCurrent() && (options?.isCurrent?.() ?? true),
  });
}

/** Owner checks run at the durable queue head, before checkpoint events append. */
export function withSubmitSessionAppendOwner<TAppend extends SubmitSessionCheckpointAppend>(
  append: TAppend,
  isCurrent: () => boolean,
): TAppend {
  return ((workspace, sessionId, appendInput, options) => append(workspace, sessionId, appendInput, {
    ...options,
    isCurrent: () => isCurrent() && (options?.isCurrent?.() ?? true),
  })) as TAppend;
}

export interface SubmitRuntimeProjectionBaseInput<TState extends Record<string, any>> {
  state: TState;
  scopeKey: string;
  sessionId: number | null | undefined;
  sanitizeTaskBlocksForPersist: (blocks: any[]) => any[];
  buildRuntimeSnapshot: (state: TState) => unknown;
  nowMs?: () => number;
}

export interface PersistSubmitRuntimeProjectionInput<TState extends Record<string, any>>
  extends SubmitRuntimeProjectionBaseInput<TState> {
  persistSessionRecord: SubmitSessionPersistence;
  isCurrent?: () => boolean;
}

function prepareSubmitRuntimeProjection<TState extends Record<string, any>>(
  input: SubmitRuntimeProjectionBaseInput<TState>,
  recordingDisabled: boolean,
): {
  projectedState: TState;
  sessionRecord: any | null;
  sessionPatch: Record<string, unknown>;
} {
  if (input.sessionId == null) {
    return {
      projectedState: input.state,
      sessionRecord: null,
      sessionPatch: {},
    };
  }
  const sessions = input.state.sessionsByWorkspace?.[input.scopeKey] || [];
  const sessionRecord = sessions.find((candidate: any) => candidate.id === input.sessionId) || null;
  const updatedAtMs = (input.nowMs || Date.now)();
  const runtimeSnapshot = input.buildRuntimeSnapshot(input.state);
  const messages = Array.isArray((runtimeSnapshot as any)?.taskFlow)
    ? (runtimeSnapshot as any).taskFlow
    : input.sanitizeTaskBlocksForPersist(input.state.taskFlow || []);
  const sessionPatch: Record<string, unknown> = {
    updatedAt: new Date(updatedAtMs).toISOString(),
    updatedAtMs,
    messages,
    storageStatus: "temporary",
    recordingDisabled,
    runtimeSnapshot,
  };
  return {
    projectedState: {
      ...input.state,
      sessionsByWorkspace: {
        ...input.state.sessionsByWorkspace,
        [input.scopeKey]: sessions.map((candidate: any) =>
          candidate.id === input.sessionId
            ? { ...candidate, ...sessionPatch }
            : candidate
        ),
      },
    },
    sessionRecord,
    sessionPatch,
  };
}

/**
 * Persist a submission conclusion without mutating the live Store. The caller
 * may publish the returned projection only after this promise resolves and its
 * run owner is still current.
 */
export async function persistSubmitRuntimeProjection<TState extends Record<string, any>>(
  input: PersistSubmitRuntimeProjectionInput<TState>,
): Promise<TState> {
  if (input.sessionId == null) return input.state;
  const sessions = input.state.sessionsByWorkspace?.[input.scopeKey] || [];
  const sessionRecord = sessions.find((candidate: any) => candidate.id === input.sessionId);
  const shouldPersist =
    input.state.config?.sessionRecordingEnabled === true &&
    sessionRecord?.recordingDisabled !== true;
  const prepared = prepareSubmitRuntimeProjection(
    input,
    sessionRecord?.recordingDisabled === true ||
      input.state.config?.sessionRecordingEnabled !== true,
  );
  const sessionPatch = prepared.sessionPatch;
  let committedPatch = sessionPatch;

  if (shouldPersist) {
    if (!sessionRecord) {
      throw new Error(`SESSION_RUNTIME_RECORD_MISSING: ${input.scopeKey}:${input.sessionId}`);
    }
    const saved = await input.persistSessionRecord(input.scopeKey, {
      ...sessionRecord,
      ...sessionPatch,
    }, input.isCurrent ? { isCurrent: input.isCurrent } : undefined);
    committedPatch = {
      ...sessionPatch,
      ...(saved && typeof saved === "object" ? saved : {}),
      storageStatus: "ok",
      recordingDisabled: false,
    };
  }

  if (committedPatch === sessionPatch) return prepared.projectedState;
  return {
    ...prepared.projectedState,
    sessionsByWorkspace: {
      ...prepared.projectedState.sessionsByWorkspace,
      [input.scopeKey]: sessions.map((candidate: any) =>
        candidate.id === input.sessionId
          ? { ...candidate, ...committedPatch }
          : candidate
      ),
    },
  };
}
