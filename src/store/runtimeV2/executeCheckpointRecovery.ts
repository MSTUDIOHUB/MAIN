import { getHarnessActionRunId } from "../../lib/harnessCrashTelemetry";
import { abortedAgentLoopOutcome } from "../../lib/runOutcome";
import type { RuntimeRunSettlement } from "../../lib/runtimeRunSettlement";
import type { MainThreadEvent } from "../../lib/turnEvents";
import {
  createRuntimeV2EmergencyTerminalEnvelope,
  runtimeV2CheckpointWriteFailureReason,
  runtimeV2EmergencyTerminalReason,
  sameRuntimeV2EmergencyTerminalRun,
  type CheckpointPort,
  type ProjectionPort,
  type RuntimeV2EmergencyTerminalEnvelopeV1,
  type RuntimeV2EmergencyTerminalReasonCode,
  type RuntimeV2RunIdentity,
  type RuntimeV2TerminalOutcome,
  type RuntimeV2TurnIdentity,
} from "../../lib/runtime-v2";
import { getRuntimeV2Checkpoint, getRuntimeV2EmergencyTerminalEnvelope } from "./checkpointPort";
import type { RuntimeV2ExecuteRunnerInput } from "./executeRunner";
import {
  createRuntimeV2RunnerSettlement,
  runtimeV2TerminalOutcomeToLegacy,
} from "./executionRunnerIdentity";
import {
  buildRuntimeV2TerminalViewPublication,
  verifyRuntimeV2TerminalProjectionPublished,
} from "./terminalViewPublication";

export interface ExecuteCheckpointRecoveryInput {
  readonly runner: RuntimeV2ExecuteRunnerInput;
  readonly identity: {
    readonly turn: RuntimeV2TurnIdentity;
    readonly run: RuntimeV2RunIdentity;
  };
  readonly checkpointPort: CheckpointPort;
  readonly projectionPort: ProjectionPort;
  readonly cancellation: {
    readonly isPending: () => boolean;
    readonly waitForTerminal: () => Promise<boolean>;
    readonly dispose: () => void;
  };
}

function ownerSnapshot(state: any) {
  const marker = state?.harnessRunMarker;
  return {
    harnessRunId: marker?.runId ?? null,
    actionRunId: getHarnessActionRunId(marker),
    actionRequestRunId: state?.activeActionRequest?.runId ?? null,
    sessionKey: marker?.sessionKey ?? null,
    turnId: marker?.turnId ?? null,
    status: marker?.status ?? null,
    instanceId: marker?.instanceId ?? null,
    startedAt: marker?.startedAt ?? null,
  };
}

function checkpointProjectionFailure(
  input: ExecuteCheckpointRecoveryInput,
  reasonCode: RuntimeV2EmergencyTerminalReasonCode,
  hasMutation: boolean,
  disposition: "projection_failed" | "superseded",
  knownOutcome?: RuntimeV2TerminalOutcome | null,
): RuntimeRunSettlement {
  const state = input.runner.get();
  const { run } = input.identity;
  const language = input.runner.context.phaseLanguage;
  const fallbackResultKind =
    input.runner.context.abortCtrl.signal.aborted
      ? ("canceled" as const)
      : hasMutation
        ? ("partial" as const)
        : ("error" as const);
  const resultKind = knownOutcome?.resultKind ?? fallbackResultKind;
  const reason = knownOutcome?.reason ?? runtimeV2EmergencyTerminalReason({
    reasonCode,
    resultKind: fallbackResultKind,
    language,
  });
  return {
    ...createRuntimeV2RunnerSettlement(
      input.runner.context,
      runtimeV2TerminalOutcomeToLegacy(resultKind, reason),
    ),
    disposition,
    currentOwner: ownerSnapshot(state),
    identity: {
      sessionKey: run.sessionKey,
      turnId: run.turnId,
      runId: run.runId,
      parentRunId: run.parentRunId,
      outerRunId: input.runner.context.harnessRunId,
    },
  };
}

async function persistBestEffortTerminalPresentation(
  input: ExecuteCheckpointRecoveryInput,
  run: RuntimeV2RunIdentity,
  outcome: RuntimeV2TerminalOutcome,
  reasonCode: RuntimeV2EmergencyTerminalReasonCode,
): Promise<void> {
  if (reasonCode === "checkpoint_persist_failed") return;
  const latest = input.runner.get();
  const scopeKey = input.runner.context.runScopeKey;
  const sessionId = input.runner.context.runSessionId;
  const sessions = latest?.sessionsByWorkspace?.[scopeKey] || [];
  const sessionRecord = sessionId == null
    ? null
    : sessions.find((candidate: any) => candidate.id === sessionId) || null;
  const shouldPersist =
    sessionId != null &&
    latest?.config?.sessionRecordingEnabled === true &&
    sessionRecord?.recordingDisabled !== true &&
    !!sessionRecord;
  if (!shouldPersist) return;
  try {
    const messages = input.runner.sanitizeTaskBlocksForPersist(latest.taskFlow || []);
    const saved = await input.runner.persistSessionRecord(scopeKey, {
      id: sessionRecord.id,
      storageRevision: sessionRecord.storageRevision,
      updatedAt: new Date(outcome.completedAt).toISOString(),
      updatedAtMs: outcome.completedAt,
      messages,
      transcriptPartial: true,
      runtimeSnapshot: {
        runtimeEvents: latest.runtimeEvents || [],
        conversationTurns: latest.conversationTurns || [],
        agentMessages: latest.agentMessages || [],
        harnessRunMarker: latest.harnessRunMarker ?? null,
      },
    }, {
      isCurrent: () => {
        const current = input.runner.get();
        const marker = current?.harnessRunMarker;
        return !marker || (
          marker.sessionKey === run.sessionKey &&
          marker.turnId === run.turnId &&
          marker.runId === run.runId
        );
      },
    });
    if (saved && typeof saved === "object") {
      const postSave = input.runner.get();
      const postSessions = postSave?.sessionsByWorkspace?.[scopeKey] || [];
      input.runner.publishOwnerScopedRuntimeProjection({
        projectedState: postSave,
        durableState: {
          ...postSave,
          sessionsByWorkspace: {
            ...postSave.sessionsByWorkspace,
            [scopeKey]: postSessions.map((candidate: any) =>
              candidate.id === sessionId ? { ...candidate, ...saved } : candidate
            ),
          },
        },
        scopeKey,
        sessionId,
        expectedRevisionToken: input.runner.getSessionRevisionToken(),
      });
    }
  } catch (error) {
    input.runner.logStoreEvent("runtime_v2_execute_terminal_presentation_persist_failed", {
      turnId: run.turnId,
      runId: run.runId,
      reasonCode,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function settleExecuteCheckpointBoundary(
  input: ExecuteCheckpointRecoveryInput,
  options: {
    readonly reasonCode: RuntimeV2EmergencyTerminalReasonCode;
    readonly hasMutation: boolean;
  },
): Promise<RuntimeRunSettlement> {
  const { runner, identity, checkpointPort, projectionPort, cancellation } = input;
  const { turn: owner, run } = identity;
  const language = runner.context.phaseLanguage;
  const reasonCode = options.reasonCode;

  if (runner.context.abortCtrl.signal.aborted) {
    const settled = await cancellation.waitForTerminal();
    if (settled) {
      const state = runner.get();
      const runCompleted = (state?.runtimeEvents as MainThreadEvent[] | undefined)?.find(
        (event): event is Extract<MainThreadEvent, { type: "run.completed" }> =>
          event.type === "run.completed" &&
          event.threadId === run.sessionKey &&
          event.turnId === run.turnId &&
          event.runId === run.runId &&
          event.resultKind === "canceled",
      );
      const reason = runCompleted?.summary || "用户已停止本轮执行；取消事务已完成唯一终态收口。";
      if (verifyRuntimeV2TerminalProjectionPublished(state, run, { resultKind: "canceled" })) {
        runner.logStoreEvent("runtime_v2_execute_cancellation_terminal_observed", {
          turnId: run.turnId,
          runId: run.runId,
          checkpointRevision: getRuntimeV2Checkpoint(state, owner)?.revision ?? 0,
        });
        return createRuntimeV2RunnerSettlement(
          runner.context,
          abortedAgentLoopOutcome(reason),
        );
      }
    }
  }

  let lastKnownOutcome: RuntimeV2TerminalOutcome | null = null;
  let lastRevision = 0;
  let failureReasonCode = reasonCode;
  let sawEmergencyConflict = false;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const state = runner.get();
    const marker = state?.harnessRunMarker;
    if (
      marker &&
      (marker.sessionKey !== run.sessionKey || marker.turnId !== run.turnId || marker.runId !== run.runId)
    ) {
      return checkpointProjectionFailure(
        input,
        reasonCode,
        options.hasMutation,
        "superseded",
        lastKnownOutcome,
      );
    }

    const checkpoint = getRuntimeV2Checkpoint(state, owner);
    const candidateEnvelope = getRuntimeV2EmergencyTerminalEnvelope(state, owner);
    const matchingEnvelope: RuntimeV2EmergencyTerminalEnvelopeV1 | null =
      candidateEnvelope &&
      sameRuntimeV2EmergencyTerminalRun(candidateEnvelope.run, run) &&
      (!checkpoint || candidateEnvelope.lastRevision === checkpoint.revision)
        ? candidateEnvelope
        : null;

    if (checkpoint) {
      lastRevision = checkpoint.revision;
      if (!checkpoint.aggregate.run || !sameRuntimeV2EmergencyTerminalRun(checkpoint.aggregate.run.identity, run)) {
        return checkpointProjectionFailure(
          input,
          reasonCode,
          options.hasMutation,
          "superseded",
          lastKnownOutcome,
        );
      }
    } else if (!matchingEnvelope) {
      return checkpointProjectionFailure(
        input,
        reasonCode,
        options.hasMutation,
        candidateEnvelope && !sameRuntimeV2EmergencyTerminalRun(candidateEnvelope.run, run)
          ? "superseded"
          : "projection_failed",
        lastKnownOutcome,
      );
    }

    const canonicalOutcome = checkpoint?.aggregate.terminalOutcome ?? null;
    let envelope = matchingEnvelope;
    if (!canonicalOutcome && !envelope && checkpoint) {
      const resultKind = runner.context.abortCtrl.signal.aborted
        ? ("canceled" as const)
        : options.hasMutation
          ? ("partial" as const)
          : ("error" as const);
      const draftEnvelope = createRuntimeV2EmergencyTerminalEnvelope({
        owner,
        run,
        resultKind,
        reasonCode,
        language,
        at: Date.now(),
        lastRevision: checkpoint.revision,
        hasMutation: options.hasMutation,
      });
      try {
        const committed = await checkpointPort.commitEmergencyTerminal({
          owner,
          run,
          expectedRevision: checkpoint.revision,
          envelope: draftEnvelope,
        });
        if (committed.disposition === "conflict" || !committed.envelope) {
          sawEmergencyConflict = true;
          continue;
        }
        sawEmergencyConflict = false;
        envelope = committed.envelope;
      } catch (error) {
        // Recheck the owner before retrying. With a failing store, return the
        // scoped projection failure so the submission can pause the live UI.
        failureReasonCode = runtimeV2CheckpointWriteFailureReason(error) ?? "checkpoint_persist_failed";
        continue;
      }
    }

    const publication = buildRuntimeV2TerminalViewPublication({
      checkpoint,
      envelope,
      run,
      strategy: checkpoint?.aggregate.strategy ?? "execute",
    });
    if (!publication) continue;
    lastKnownOutcome = publication.outcome;
    lastRevision = checkpoint?.revision ?? envelope?.lastRevision ?? lastRevision;

    try {
      await projectionPort.publish({
        aggregate: publication.aggregate,
        audience: "final",
        projection: publication.projection,
        event: publication.event,
      });
    } catch {
      // Retry or fall through to verified `projection_failed` recovery below.
    }

    const latest = runner.get();
    if (
      verifyRuntimeV2TerminalProjectionPublished(
        latest,
        run,
        publication.outcome,
        publication.projection,
      )
    ) {
      await persistBestEffortTerminalPresentation(
        input,
        run,
        publication.outcome,
        envelope?.reasonCode ?? reasonCode,
      );
      runner.logStoreEvent("runtime_v2_execute_checkpoint_terminal", {
        turnId: run.turnId,
        runId: run.runId,
        reasonCode: envelope?.reasonCode ?? reasonCode,
        resultKind: publication.outcome.resultKind,
        checkpointRevision: lastRevision,
        canonicalOutcome: !!canonicalOutcome,
        finalProjectionId: publication.outcome.finalProjectionId,
      });
      return createRuntimeV2RunnerSettlement(
        runner.context,
        runtimeV2TerminalOutcomeToLegacy(
          publication.outcome.resultKind,
          publication.outcome.reason,
        ),
      );
    }

    const latestMarker = latest?.harnessRunMarker;
    if (
      !latestMarker ||
      latestMarker.sessionKey !== run.sessionKey ||
      latestMarker.turnId !== run.turnId ||
      latestMarker.runId !== run.runId
    ) {
      return checkpointProjectionFailure(
        input,
        reasonCode,
        options.hasMutation,
        "superseded",
        publication.outcome,
      );
    }
  }

  if (sawEmergencyConflict) {
    runner.logStoreEvent("runtime_v2_execute_emergency_terminal_conflict", {
      turnId: run.turnId,
      runId: run.runId,
      lastRevision,
      reasonCode,
    });
  }
  runner.logStoreEvent("runtime_v2_execute_checkpoint_terminal_failed", {
    turnId: run.turnId,
    runId: run.runId,
    reasonCode: failureReasonCode,
    lastRevision,
    hasCanonicalOutcome: !!lastKnownOutcome,
  });
  return checkpointProjectionFailure(
    input,
    failureReasonCode,
    options.hasMutation,
    "projection_failed",
    lastKnownOutcome,
  );
}

export async function restoreRuntimeV2ExecuteEmergencyTerminal(
  input: ExecuteCheckpointRecoveryInput,
): Promise<RuntimeRunSettlement | null> {
  const state = input.runner.get();
  const { turn, run } = input.identity;
  const checkpoint = getRuntimeV2Checkpoint(state, turn);
  const envelope = getRuntimeV2EmergencyTerminalEnvelope(state, turn);
  // The controller first finishes any normal terminal transaction. This path
  // restores only the independent emergency record.
  if (
    checkpoint?.aggregate.terminalOutcome ||
    !envelope ||
    !sameRuntimeV2EmergencyTerminalRun(envelope.run, run) ||
    (checkpoint && checkpoint.revision !== envelope.lastRevision)
  ) {
    return null;
  }
  input.runner.logStoreEvent("runtime_v2_execute_emergency_terminal_restored", {
    turnId: run.turnId,
    runId: run.runId,
    resultKind: envelope.resultKind,
    reasonCode: envelope.reasonCode,
    lastRevision: envelope.lastRevision,
    hasMutation: envelope.hasMutation,
  });
  return settleExecuteCheckpointBoundary(input, {
    reasonCode: envelope.reasonCode,
    hasMutation: envelope.hasMutation,
  });
}
