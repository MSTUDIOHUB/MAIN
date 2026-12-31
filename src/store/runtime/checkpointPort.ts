import { RuntimeV2GuidancePendingError, runtimeV2PendingGuidance } from "../../lib/runtime/guidance";
import {
  commitRuntimeV2EmergencyTerminalEnvelope,
  normalizeRuntimeV2Checkpoint,
  normalizeRuntimeV2EmergencyTerminalEnvelope,
  normalizeRuntimeV2EmergencyTerminalEnvelopeMap,
  type CheckpointPort,
  type RuntimeV2EmergencyTerminalEnvelopeMap,
  type RuntimeV2EmergencyTerminalEnvelopeV1,
  type RuntimeV2CheckpointV3,
  type RuntimeV2Event,
  type RuntimeV2TurnIdentity,
  RuntimeV2CheckpointWriteBoundaryError,
} from "../../lib/runtime";
import { createAsyncRuntimeV2CheckpointAppender } from "../../lib/runtime/checkpoint";
import { persistSubmitRuntimeProjection } from "../persistSubmitRuntimeProjection";
import type { ProjectSessionSaveOptions } from "../../lib/projectSessionMutationCoordinator";
import { createKeyedAsyncQueue } from "../../lib/keyedAsyncQueue";
import { runtimeV2ExecutionContractLogFields } from "./executionContractAdvance";
import { RUNTIME_V2_SLOW_CHECKPOINT_MS } from "../../lib/storeLogLevel";

type StoreGet = () => any;
type StoreSet = (patchOrUpdater: any) => void;

export interface RuntimeV2CheckpointStoreAdapterInput {
  readonly get: StoreGet;
  readonly set: StoreSet;
  readonly scopeKey: string;
  readonly sessionId: number | null | undefined;
  readonly getSessionRevisionToken: () => unknown;
  readonly sanitizeTaskBlocksForPersist: (blocks: any[]) => any[];
  readonly buildSessionRuntimeSnapshot: (state: Record<string, unknown>) => unknown;
  readonly persistSessionRecord: (scopeKey: string, session: unknown, options?: ProjectSessionSaveOptions) => Promise<unknown>;
  readonly appendCheckpointEvent?: (
    scopeKey: string,
    sessionId: number | string,
    input: {
      turnId: string;
      expectedSessionRevision: number;
      expectedCheckpointRevision: number;
      event: RuntimeV2Event;
      updatedAtMs: number;
      aggregateDigest: string;
      owner: RuntimeV2TurnIdentity;
      nextCheckpoint?: RuntimeV2CheckpointV3;
    },
    options?: ProjectSessionSaveOptions,
  ) => Promise<{
    fallbackRequired: boolean;
    storageRevision: number;
    checkpointRevision?: number;
    checkpointUpdatedAt?: number;
    updatedAtMs?: number;
  }>;
  readonly publishOwnerScopedRuntimeProjection: (input: {
    projectedState: any;
    durableState?: any;
    scopeKey: string;
    sessionId: number | string | null | undefined;
    expectedRevisionToken: unknown;
  }) => { published: boolean; disposition: string };
  /** Extra projection committed in the same Session snapshot as this user's guidance event. */
  readonly projectGuidance?: (state: any, stage: "persist" | "publish") => Record<string, unknown> | null;
  readonly logStoreEvent: (event: string, data?: Record<string, unknown>) => void;
}

function normalizePositiveRevision(value: unknown): number | null {
  const revision = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim()
      ? Number(value)
      : Number.NaN;
  return Number.isSafeInteger(revision) && revision > 0 ? revision : null;
}

function checkpointMapFor(state: any): Record<string, unknown> {
  const value = state?.runtimeV2Checkpoints;
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
}

function emergencyEnvelopeMapFor(
  state: any,
): RuntimeV2EmergencyTerminalEnvelopeMap {
  return normalizeRuntimeV2EmergencyTerminalEnvelopeMap(
    state?.runtimeV2EmergencyTerminalEnvelopes,
  );
}

function emergencyEnvelopeForOwner(
  state: any,
  owner: RuntimeV2TurnIdentity,
): RuntimeV2EmergencyTerminalEnvelopeV1 | null {
  return normalizeRuntimeV2EmergencyTerminalEnvelope(
    emergencyEnvelopeMapFor(state)[owner.turnId],
    owner,
  );
}

function checkpointForOwner(state: any, owner: RuntimeV2TurnIdentity): RuntimeV2CheckpointV3 | null {
  // Only the active Turn crosses the normalization boundary here. Replaying
  // every checkpoint in the session on every ledger append made the live
  // path quadratic as event history grew.
  const candidate = checkpointMapFor(state)[owner.turnId];
  return normalizeRuntimeV2Checkpoint(candidate, owner);
}

function runIdForEvent(event: RuntimeV2Event): string | null {
  return "run" in event ? event.run.runId : event.type === "turn.completed" ? event.runId : null;
}

function requiresImmediateDurableFlush(
  event: RuntimeV2Event,
  hasGuidancePatch: boolean,
): boolean {
  if (hasGuidancePatch) return true;
  if (event.type === "subagent.telemetry") return false;
  if (
    event.type === "projection.published" &&
    event.audience !== "final" &&
    !event.dispatchCommandKey
  ) {
    return false;
  }
  return true;
}

const CHECKPOINT_PROJECTION_ATTEMPTS = 3;
// User input may arrive while a controller is waiting for its provider. The
// exact Session's append and publication form one writer boundary.
const checkpointWriters = createKeyedAsyncQueue();

/** A queue edit changes the same Session snapshot as an in-flight checkpoint. */
export function withRuntimeV2SessionWriter<T>(sessionKey: string, write: () => Promise<T>): Promise<T> {
  return checkpointWriters.run(sessionKey, write);
}

/**
 * Store-side CAS port. Runtime itself never sees Zustand, Session records,
 * or IPC; this adapter persists each ledger append before the controller can
 * execute the corresponding effect.
 */
export function createRuntimeV2CheckpointPort(
  input: RuntimeV2CheckpointStoreAdapterInput,
): CheckpointPort {
  const appendCheckpoint = createAsyncRuntimeV2CheckpointAppender();
  const port: CheckpointPort = {
    async load({ owner }) {
      if (emergencyEnvelopeForOwner(input.get(), owner)) {
        throw new Error(
          "RUNTIME_V2_EMERGENCY_TERMINAL_ENVELOPE_PRESENT",
        );
      }
      return checkpointForOwner(input.get(), owner);
    },

    async append({ owner, expectedRevision, event }) {
      const startedAt = Date.now();
      for (
        let attempt = 1;
        attempt <= CHECKPOINT_PROJECTION_ATTEMPTS;
        attempt += 1
      ) {
        const state = input.get();
        if (emergencyEnvelopeForOwner(state, owner)) {
          return { disposition: "conflict" as const, checkpoint: null };
        }
        const current = checkpointForOwner(state, owner);
        if (current && current.revision > expectedRevision) {
          if (current.events.some(existing => existing.eventId === event.eventId)) {
            return appendCheckpoint({ checkpoint: current, owner, expectedRevision, event });
          }
          const added = current.aggregate.events.slice(expectedRevision);
          // Never rebase past a concurrent lifecycle decision or effect.
          if (added.length !== current.revision - expectedRevision ||
            (event.type !== "guidance.admitted" && !added.every(item => item.type === "guidance.admitted"))) {
            return { disposition: "conflict" as const, checkpoint: null };
          }
          if (event.type === "command.scheduled" && event.command.kind === "finalize_turn" &&
            (event.command.payload.resultKind === "success" || event.command.payload.resultKind === "partial") &&
            runtimeV2PendingGuidance(current.aggregate)) throw new RuntimeV2GuidancePendingError();
          expectedRevision = current.revision;
          event = { ...event, sequence: current.aggregate.nextSequence, at: Math.max(event.at, current.aggregate.updatedAt) };
        }
        const appended = await appendCheckpoint({ checkpoint: current, owner, expectedRevision, event });
        if (appended.disposition !== "committed") {
          return appended.disposition === "idempotent"
            ? { disposition: "idempotent" as const, checkpoint: appended.checkpoint }
            : { disposition: "conflict" as const, checkpoint: null };
        }

        const latestBeforePersist = input.get();
        if (emergencyEnvelopeForOwner(latestBeforePersist, owner) ||
            (checkpointForOwner(latestBeforePersist, owner)?.revision ?? 0) !== expectedRevision) continue;
        const guidancePatch = input.projectGuidance?.(latestBeforePersist, "persist");
        if (input.projectGuidance && !guidancePatch) return { disposition: "conflict" as const, checkpoint: null };
        const preparationElapsedMs = Date.now() - startedAt;
        const storeRevisionBeforePersist = input.getSessionRevisionToken();
        const projectedState = {
          ...latestBeforePersist,
          ...guidancePatch,
          runtimeV2Checkpoints: {
            ...checkpointMapFor(latestBeforePersist),
            [owner.turnId]: appended.checkpoint,
          },
        };
        let durableState: any;
        let persistMode: "append" | "snapshot" | "buffered" = "buffered";
        if (requiresImmediateDurableFlush(event, Boolean(guidancePatch))) {
          const isCurrentWrite = () => {
            const latest = input.get();
            return !emergencyEnvelopeForOwner(latest, owner) &&
              (checkpointForOwner(latest, owner)?.revision ?? 0) === expectedRevision &&
              (!input.projectGuidance || !!input.projectGuidance(latest, "persist"));
          };
          const canTryFastAppend =
            Boolean(input.appendCheckpointEvent) &&
            !guidancePatch &&
            input.sessionId != null &&
            expectedRevision > 0 &&
            event.type !== "run.completed" &&
            event.type !== "turn.completed" &&
            event.type !== "run.paused" &&
            event.type !== "run.resumed" &&
            latestBeforePersist.config?.sessionRecordingEnabled === true &&
            !(Array.isArray(latestBeforePersist.workspaceTurnQueue?.entries) &&
              latestBeforePersist.workspaceTurnQueue.entries.some((entry: any) => entry?.status === "persisting"));
          try {
            let appendedDurable = false;
            if (canTryFastAppend) {
              const sessions = latestBeforePersist.sessionsByWorkspace?.[input.scopeKey] || [];
              const sessionRecord = sessions.find((candidate: any) => candidate.id === input.sessionId);
              const expectedSessionRevision =
                sessionRecord && sessionRecord.recordingDisabled !== true && sessionRecord.storageStatus === "ok"
                  ? normalizePositiveRevision(sessionRecord.storageRevision)
                  : null;
              if (expectedSessionRevision !== null) {
                const updatedAtMs = Date.now();
                const appendedResult = await input.appendCheckpointEvent!(
                  input.scopeKey,
                  input.sessionId!,
                  {
                    turnId: owner.turnId,
                    expectedSessionRevision,
                    expectedCheckpointRevision: expectedRevision,
                    event,
                    updatedAtMs,
                    aggregateDigest: appended.checkpoint.aggregateDigest,
                    owner: appended.checkpoint.owner,
                    nextCheckpoint: appended.checkpoint,
                  },
                  { isCurrent: isCurrentWrite },
                );
                if (!appendedResult.fallbackRequired) {
                  const committedAtMs = appendedResult.updatedAtMs ?? updatedAtMs;
                  durableState = {
                    ...projectedState,
                    sessionsByWorkspace: {
                      ...projectedState.sessionsByWorkspace,
                      [input.scopeKey]: sessions.map((candidate: any) =>
                        candidate.id === input.sessionId
                          ? {
                              ...candidate,
                              updatedAt: new Date(committedAtMs).toISOString(),
                              updatedAtMs: committedAtMs,
                              storageRevision: appendedResult.storageRevision,
                              storageStatus: "ok",
                              recordingDisabled: false,
                            }
                          : candidate,
                      ),
                    },
                  };
                  appendedDurable = true;
                  persistMode = "append";
                }
              }
            }
            if (!appendedDurable) {
              persistMode = "snapshot";
              durableState = await persistSubmitRuntimeProjection({
                state: projectedState,
                scopeKey: input.scopeKey,
                sessionId: input.sessionId,
                sanitizeTaskBlocksForPersist: input.sanitizeTaskBlocksForPersist,
                buildRuntimeSnapshot: (candidate) => input.buildSessionRuntimeSnapshot(candidate),
                persistSessionRecord: input.persistSessionRecord,
                // Snapshot construction happens before the Session writer queue.
                // Recheck the ledger at queue head so a newer terminal transaction
                // cannot be overwritten by this captured checkpoint. The injected
                // production writer additionally checks the Session owner lease.
                isCurrent: isCurrentWrite,
              });
            }
          } catch (error) {
            if ((error as { code?: unknown })?.code === "project_session_stale_write_fenced") {
              input.logStoreEvent("runtime_v2_checkpoint_projection_conflict", {
                turnId: owner.turnId, revision: appended.checkpoint.revision,
                disposition: "queued_snapshot_superseded", attempt,
              });
              return { disposition: "conflict" as const, checkpoint: null };
            }
            input.logStoreEvent("runtime_v2_checkpoint_persist_failed", {
              turnId: owner.turnId,
              revision: appended.checkpoint.revision,
              error: error instanceof Error ? error.message : String(error),
            });
            throw new RuntimeV2CheckpointWriteBoundaryError(
              "checkpoint_persist_failed",
            );
          }
        }
        const latestState = input.get();
        if (emergencyEnvelopeForOwner(latestState, owner)) {
          return { disposition: "conflict" as const, checkpoint: null };
        }
        const latestCheckpoint = checkpointForOwner(latestState, owner);
        if (
          latestCheckpoint &&
          latestCheckpoint.revision !== expectedRevision
        ) {
          const alreadyPublished = latestCheckpoint.aggregate.events.some(
            (candidate) => candidate.eventId === event.eventId,
          );
          if (alreadyPublished) {
            return {
              disposition: "idempotent" as const,
              checkpoint: latestCheckpoint,
            };
          }
          input.logStoreEvent("runtime_v2_checkpoint_projection_conflict", {
            turnId: owner.turnId,
            revision: appended.checkpoint.revision,
            disposition: "checkpoint_advanced",
            attempt,
          });
          return { disposition: "conflict" as const, checkpoint: null };
        }

        // Session-local presentation state (for example the one-second
        // elapsed-time tick) may legitimately advance while the durable
        // checkpoint is being written. Rebase only the checkpoint map onto
        // that latest state, then publish synchronously against its current
        // owner token. This preserves concurrent UI fields without weakening
        // the ledger's own expectedRevision fence above.
        const rebasedGuidancePatch = input.projectGuidance?.(latestState, "publish");
        if (input.projectGuidance && !rebasedGuidancePatch) return { disposition: "conflict" as const, checkpoint: null };
        const rebasedProjectedState = {
          ...latestState,
          ...rebasedGuidancePatch,
          runtimeV2Checkpoints: {
            ...checkpointMapFor(latestState),
            [owner.turnId]: appended.checkpoint,
          },
        };
        const rebasedDurableState = durableState &&
            typeof durableState === "object"
          ? {
              ...rebasedProjectedState,
              ...(durableState.sessionsByWorkspace
                ? { sessionsByWorkspace: durableState.sessionsByWorkspace }
                : {}),
            }
          : undefined;
        const expectedStoreRevision = input.getSessionRevisionToken();
        const published = input.publishOwnerScopedRuntimeProjection({
          projectedState: rebasedProjectedState,
          durableState: rebasedDurableState,
          scopeKey: input.scopeKey,
          sessionId: input.sessionId,
          expectedRevisionToken: expectedStoreRevision,
        });
        if (!published.published) {
          input.logStoreEvent("runtime_v2_checkpoint_projection_conflict", {
            turnId: owner.turnId,
            revision: appended.checkpoint.revision,
            disposition: published.disposition,
            attempt,
          });
          if (
            published.disposition === "revision_conflict" &&
            attempt < CHECKPOINT_PROJECTION_ATTEMPTS
          ) {
            continue;
          }
          return { disposition: "conflict" as const, checkpoint: null };
        }
        const elapsedMs = Date.now() - startedAt;
        // Fast routine projections have no lifecycle or tool effects. Keep
        // dispatch fences, slow commits, and final receipts after durable
        // publication, regardless of what the presentation port records
        // separately for display.
        if (
          event.type === "projection.published" &&
          event.audience !== "final" &&
          !event.dispatchCommandKey &&
          elapsedMs < RUNTIME_V2_SLOW_CHECKPOINT_MS
        ) {
          return { disposition: "committed" as const, checkpoint: appended.checkpoint };
        }
        input.logStoreEvent("runtime_v2_ledger_committed", {
          turnId: owner.turnId,
          runId: runIdForEvent(event),
          eventType: event.type,
          sequence: event.sequence,
          revision: appended.checkpoint.revision,
          elapsedMs,
          preparationElapsedMs,
          persistMode,
          commandKey: event.type === "command.scheduled" ? event.command.idempotencyKey
            : event.type === "projection.published" && event.dispatchCommandKey ? event.dispatchCommandKey
            : "idempotencyKey" in event ? event.idempotencyKey : undefined,
          sideEffectFence: event.type === "command.scheduled" ||
            (event.type === "projection.published" && Boolean(event.dispatchCommandKey)),
          ...(event.type === "command.scheduled"
            ? { commandKind: event.command.kind }
            : {}),
          ...(event.type === "projection.published"
            ? {
                audience: event.audience,
                projectionId: event.projectionId,
                ...(event.dispatchCommandKey ? { dispatchCommandKey: event.dispatchCommandKey } : {}),
              }
            : {}),
          ...(event.type === "run.completed" || event.type === "turn.completed"
            ? { resultKind: event.outcome.resultKind }
            : {}),
          ...(event.type === "soft_signal.observed"
            ? { signal: event.signal }
            : {}),
          ...(event.type === "recovery.exhausted"
            ? { recoveryScope: event.scope }
            : {}),
          ...(event.type === "run.paused"
            ? {
                pauseRequestId: event.blocker.requestId,
                pauseReasonCode: event.blocker.reasonCode,
                pauseKind: event.blocker.questionnaire || event.blocker.reasonCode === "user_questionnaire"
                  ? "question"
                  : event.blocker.clarification || event.blocker.reasonCode === "intent_clarification"
                    ? "clarification"
                    : /(?:approval|permission)/i.test(event.blocker.reasonCode)
                      ? "approval"
                      : "other",
              }
            : {}),
          ...(event.type === "run.resumed"
            ? {
                resumeRequestId: event.requestId,
              }
            : {}),
          ...(event.type === "subagent.completed"
            ? {
                subagentStatus: event.status,
                evidenceCount: event.evidence.length,
                reportSubmitted: !!event.report,
              }
            : {}),
          ...((event.type === "tool.completed" && event.status === "succeeded" &&
                (event.executionContractReceipt || event.observedWorkspaceVersions?.length || event.observedWorkspaceRemovals?.length ||
                 event.evidence.some(item => item.kind === "mutation" || item.kind === "source"))) ||
              (event.type === "observation.recorded" && event.evidence.kind === "source") ||
              event.type === "validation.completed" || event.type === "subagent.completed"
            ? runtimeV2ExecutionContractLogFields(appended.checkpoint.aggregate) : {}),
          rebasedConcurrentRuntime:
            storeRevisionBeforePersist !== expectedStoreRevision,
        });
        return { disposition: "committed" as const, checkpoint: appended.checkpoint };
      }
      return { disposition: "conflict" as const, checkpoint: null };
    },

    async commitEmergencyTerminal({
      owner,
      run,
      expectedRevision,
      envelope,
    }) {
      for (
        let attempt = 1;
        attempt <= CHECKPOINT_PROJECTION_ATTEMPTS;
        attempt += 1
      ) {
        const state = input.get();
        const currentEnvelope =
          emergencyEnvelopeForOwner(state, owner);
        const committed = commitRuntimeV2EmergencyTerminalEnvelope({
          checkpoint: checkpointForOwner(state, owner),
          currentEnvelope,
          owner,
          run,
          expectedRevision,
          envelope,
        });
        if (committed.disposition !== "committed") {
          return committed;
        }
        const nextEnvelopeMap = {
          ...emergencyEnvelopeMapFor(state),
          [owner.turnId]: committed.envelope,
        };
        const projectedState = {
          ...state,
          runtimeV2EmergencyTerminalEnvelopes: nextEnvelopeMap,
        };
        let durableState: any = projectedState;
        const sessions = state.sessionsByWorkspace?.[input.scopeKey] || [];
        const sessionRecord = input.sessionId == null
          ? null
          : sessions.find((candidate: any) =>
              candidate.id === input.sessionId
            ) || null;
        const shouldPersist =
          input.sessionId != null &&
          state.config?.sessionRecordingEnabled === true &&
          sessionRecord?.recordingDisabled !== true;
        if (shouldPersist) {
          if (!sessionRecord) {
            throw new RuntimeV2CheckpointWriteBoundaryError(
              "checkpoint_persist_failed",
            );
          }
          let saved: any;
          try {
            // This intentionally is a partial Session patch. The Project
            // Session persistence adapter merges it with the last durable
            // snapshot, so recursive live Store state and the oversized
            // checkpoint ledger never enter this emergency write.
            saved = await input.persistSessionRecord(input.scopeKey, {
              id: sessionRecord.id,
              storageRevision: sessionRecord.storageRevision,
              transcriptPartial: true,
              runtimeSnapshot: {
                runtimeV2EmergencyTerminalEnvelopes: nextEnvelopeMap,
              },
            }, { isCurrent: () => {
              const latest = input.get();
              return !emergencyEnvelopeForOwner(latest, owner) &&
                (checkpointForOwner(latest, owner)?.revision ?? 0) === expectedRevision;
            } });
          } catch (error) {
            if ((error as { code?: unknown })?.code === "project_session_stale_write_fenced") {
              return { disposition: "conflict" as const, envelope: null };
            }
            input.logStoreEvent(
              "runtime_v2_emergency_terminal_persist_failed",
              {
                turnId: owner.turnId,
                runId: run.runId,
                lastRevision: expectedRevision,
                reasonCode: envelope.reasonCode,
                error: error instanceof Error
                  ? error.message
                  : String(error),
              },
            );
            throw new RuntimeV2CheckpointWriteBoundaryError(
              "checkpoint_persist_failed",
            );
          }
          durableState = {
            ...projectedState,
            sessionsByWorkspace: {
              ...state.sessionsByWorkspace,
              [input.scopeKey]: sessions.map((candidate: any) =>
                candidate.id === input.sessionId &&
                  saved &&
                  typeof saved === "object"
                  ? { ...candidate, ...saved }
                  : candidate
              ),
            },
          };
        }

        const latestState = input.get();
        const rechecked = commitRuntimeV2EmergencyTerminalEnvelope({
          checkpoint: checkpointForOwner(latestState, owner),
          currentEnvelope:
            emergencyEnvelopeForOwner(latestState, owner),
          owner,
          run,
          expectedRevision,
          envelope,
        });
        if (rechecked.disposition === "idempotent") {
          return rechecked;
        }
        if (rechecked.disposition !== "committed") {
          input.logStoreEvent(
            "runtime_v2_emergency_terminal_projection_conflict",
            {
              turnId: owner.turnId,
              runId: run.runId,
              lastRevision: expectedRevision,
              disposition: "checkpoint_advanced",
              attempt,
            },
          );
          return { disposition: "conflict" as const, envelope: null };
        }
        const rebasedProjectedState = {
          ...latestState,
          runtimeV2EmergencyTerminalEnvelopes: {
            ...emergencyEnvelopeMapFor(latestState),
            [owner.turnId]: committed.envelope,
          },
        };
        const rebasedDurableState = durableState &&
            typeof durableState === "object"
          ? {
              ...rebasedProjectedState,
              ...(durableState.sessionsByWorkspace
                ? { sessionsByWorkspace: durableState.sessionsByWorkspace }
                : {}),
            }
          : undefined;
        const expectedStoreRevision = input.getSessionRevisionToken();
        const published = input.publishOwnerScopedRuntimeProjection({
          projectedState: rebasedProjectedState,
          durableState: rebasedDurableState,
          scopeKey: input.scopeKey,
          sessionId: input.sessionId,
          expectedRevisionToken: expectedStoreRevision,
        });
        if (!published.published) {
          input.logStoreEvent(
            "runtime_v2_emergency_terminal_projection_conflict",
            {
              turnId: owner.turnId,
              runId: run.runId,
              lastRevision: expectedRevision,
              disposition: published.disposition,
              attempt,
            },
          );
          if (
            published.disposition === "revision_conflict" &&
            attempt < CHECKPOINT_PROJECTION_ATTEMPTS
          ) {
            continue;
          }
          return { disposition: "conflict" as const, envelope: null };
        }
        input.logStoreEvent("runtime_v2_emergency_terminal_committed", {
          turnId: owner.turnId,
          runId: run.runId,
          lastRevision: expectedRevision,
          resultKind: committed.envelope.resultKind,
          reasonCode: committed.envelope.reasonCode,
          hasMutation: committed.envelope.hasMutation,
        });
        return committed;
      }
      return { disposition: "conflict" as const, envelope: null };
    },
  };
  return {
    ...port,
    append: (request) => withRuntimeV2SessionWriter(request.owner.sessionKey, () => port.append(request)),
    commitEmergencyTerminal: (request) => withRuntimeV2SessionWriter(request.owner.sessionKey, () => port.commitEmergencyTerminal(request)),
  };
}

export function getRuntimeV2Checkpoint(
  state: unknown,
  owner: RuntimeV2TurnIdentity,
): RuntimeV2CheckpointV3 | null {
  return checkpointForOwner(state, owner);
}

export function getRuntimeV2EmergencyTerminalEnvelope(
  state: unknown,
  owner: RuntimeV2TurnIdentity,
): RuntimeV2EmergencyTerminalEnvelopeV1 | null {
  return emergencyEnvelopeForOwner(state, owner);
}
