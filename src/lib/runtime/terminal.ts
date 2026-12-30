import type { TurnAggregateV1 } from "./aggregate";
import { turnPermissionWaitMs } from "./turnTiming";
import { appendRuntimeV2Checkpoint, type RuntimeV2CheckpointV3 } from "./checkpoint";
import {
  RUNTIME_V2_EVENT_SCHEMA_VERSION,
  RUNTIME_V2_PROVIDER_VISIBLE_TEXT_LIMIT,
  type RuntimeV2Command,
  type RuntimeV2ResultKind,
  type RuntimeV2RunIdentity,
  type RuntimeV2TerminalOutcome,
  type RuntimeV2TurnIdentity,
} from "./contracts";
import type { RuntimeV2Event, RuntimeV2EventDraft } from "./events";
import type { CheckpointPort, ProjectionPort } from "./ports";
import { buildRuntimeV2FinalProjection } from "./projection";

export function parseRuntimeV2FinalizationPayload(payload: RuntimeV2Command["payload"]) {
  const resultKind = payload.resultKind as RuntimeV2ResultKind;
  const reason = String(payload.resultReason || "").trim();
  if (!resultKind || !reason) throw new Error("A finalization command requires a result kind and reason.");
  const finalMarkdown = typeof payload.finalMarkdown === "string"
    ? payload.finalMarkdown.trim().slice(0, RUNTIME_V2_PROVIDER_VISIBLE_TEXT_LIMIT)
    : undefined;
  return { resultKind, reason, finalMarkdown };
}

/** Use the committed outcome time across publication retries and cold restore. */
export function runtimeV2CompletedTurnElapsedSeconds(state: TurnAggregateV1 | null | undefined): number | undefined {
  const completedAt = state?.terminalOutcome?.completedAt;
  if (!state?.run || completedAt === undefined) return;
  const admission = state.events.find(event =>
    event.type === "turn.admitted" && event.turn.turnId === state.turn.turnId &&
    event.turn.sessionKey === state.turn.sessionKey && event.turn.sessionEpoch === state.turn.sessionEpoch &&
    event.turn.workspaceKey === state.turn.workspaceKey &&
    event.turn.clientSubmissionId === state.turn.clientSubmissionId);
  if (admission && Number.isFinite(completedAt) && Number.isFinite(admission.at) && completedAt >= admission.at) {
    return Math.floor(Math.max(0, completedAt - admission.at - turnPermissionWaitMs(state, completedAt)) / 1_000);
  }
}

export function runtimeV2TerminalProjection(state: TurnAggregateV1) {
  const outcome = state.terminalOutcome;
  if (!outcome) return null;
  const published = state.events.find(event => event.type === "projection.published" && event.projectionId === outcome.finalProjectionId);
  const completed = state.events.find(event => event.type === "run.completed" && event.outcome.finalProjectionId === outcome.finalProjectionId);
  const finalize = [...state.events].reverse().find(event => event.type === "command.scheduled" && event.command.kind === "finalize_turn");
  return (published?.type === "projection.published" && published.projection) ||
    (completed?.type === "run.completed" && completed.finalProjection) ||
    buildRuntimeV2FinalProjection(state, outcome.finalProjectionId, outcome.resultKind, outcome.reason,
      finalize?.type === "command.scheduled" ? String(finalize.command.payload.finalMarkdown || "") : undefined);
}

/** Cold restore advances the existing terminal transaction. The same final
 * projection identity and deterministic receipts survive retries of restore. */
export function recoverRuntimeV2TerminalCheckpoint(checkpoint: RuntimeV2CheckpointV3): RuntimeV2CheckpointV3 {
  const { aggregate, owner } = checkpoint;
  const outcome = aggregate.terminalOutcome;
  const run = aggregate.run?.identity;
  if (!outcome || !run || isRuntimeV2TurnTerminallyClosed(aggregate)) return checkpoint;
  let current = checkpoint;
  const append = (draft: RuntimeV2EventDraft): boolean => {
    const event = { ...draft, schemaVersion: RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: current.aggregate.nextSequence,
      eventId: `${outcome.finalProjectionId}:restore:${draft.type}`, at: Math.max(current.updatedAt, outcome.completedAt) } as RuntimeV2Event;
    const result = appendRuntimeV2Checkpoint({ checkpoint: current, owner, expectedRevision: current.revision, event });
    if (!result.checkpoint) return false;
    current = result.checkpoint;
    return true;
  };
  if (aggregate.finalProjectionId !== outcome.finalProjectionId) {
    const projection = runtimeV2TerminalProjection(aggregate);
    if (!projection || !append({ type: "projection.published", run, audience: "final", projectionId: projection.id, projection })) return checkpoint;
  }
  if (!current.aggregate.events.some(event => event.type === "turn.completed")) {
    append({ type: "turn.completed", turn: owner, runId: run.runId, outcome });
  }
  return current;
}

export interface RuntimeV2TerminalCheckpointInput {
  readonly checkpoint: CheckpointPort;
  readonly projection: ProjectionPort;
  readonly owner: RuntimeV2TurnIdentity;
  readonly run: RuntimeV2RunIdentity;
  readonly current: RuntimeV2CheckpointV3;
  readonly resultKind: RuntimeV2ResultKind;
  readonly reason: string;
  readonly finalMarkdown?: string;
  readonly now: () => number;
  readonly nextId: (scope: string) => string;
}

/** Reserve the longest normal conclusion, including a possible cancellation. */
export function runtimeV2TerminalEventReserve(aggregate: TurnAggregateV1): number {
  if (aggregate.terminalOutcome) {
    return Number(aggregate.finalProjectionId !== aggregate.terminalOutcome.finalProjectionId) +
      Number(!aggregate.events.some(event => event.type === "turn.completed"));
  }
  const hasFinalizeIntent = aggregate.events.some(event =>
    event.type === "command.scheduled" && event.command.kind === "finalize_turn" &&
    event.command.payload.runtimeControlPlane === true,
  );
  const hasAbort = aggregate.events.some(event => event.type === "run.aborted");
  // Pending receipts, finalize intent/result, abort, phase change, and the
  // run.completed → final projection → turn.completed sequence.
  return aggregate.scheduledCommands.length + (hasFinalizeIntent ? 0 : 2) +
    Number(!hasAbort) + Number(aggregate.phase !== "finalizing") + 3;
}

/**
 * Close one already-admitted Run from its durable checkpoint. This is shared
 * by non-controller boundaries (Plan generation and approved-Plan handoff)
 * so neither can strand a scheduled command or invent a second terminal path.
 */
export async function finishRuntimeV2CheckpointTerminal(
  input: RuntimeV2TerminalCheckpointInput,
): Promise<RuntimeV2CheckpointV3> {
  let current = input.current;
  let lastAt = current.aggregate.updatedAt;
  const append = async (draft: RuntimeV2EventDraft): Promise<RuntimeV2Event> => {
    const at = Math.max(input.now(), lastAt);
    const event = {
      ...draft,
      schemaVersion: RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: current.aggregate.nextSequence,
      eventId: input.nextId("runtime-v2-terminal-event"),
      at,
    } as RuntimeV2Event;
    const result = await input.checkpoint.append({
      owner: input.owner,
      expectedRevision: current.revision,
      event,
    });
    if (result.disposition === "conflict" || !result.checkpoint) {
      throw new Error("RUNTIME_V2_TERMINAL_CHECKPOINT_CONFLICT");
    }
    current = result.checkpoint;
    lastAt = current.aggregate.updatedAt;
    return event;
  };

  if (!current.aggregate.terminalOutcome) {
    for (const command of [...current.aggregate.scheduledCommands]) {
      await append({
        type: "command.completed",
        run: input.run,
        idempotencyKey: command.idempotencyKey,
        status: input.resultKind === "canceled" ? "canceled" : "failed",
      });
    }
    if (!current.aggregate.events.some((event) => event.type === "command.scheduled" && event.command.kind === "finalize_turn" && event.command.payload.runtimeControlPlane === true)) {
      const phase = current.aggregate.phase;
      if (!phase || phase === "completed") throw new Error("RUNTIME_V2_TERMINAL_PHASE_INVALID");
      const command = {
        idempotencyKey: input.nextId("runtime-v2-terminal-intent"),
        kind: "finalize_turn" as const,
        run: input.run,
        phase,
        payload: { runtimeControlPlane: true, resultKind: input.resultKind, resultReason: input.reason,
          ...(input.finalMarkdown !== undefined ? { finalMarkdown: input.finalMarkdown } : {}) },
      };
      await append({ type: "command.scheduled", run: input.run, command });
      await append({ type: "command.completed", run: input.run, idempotencyKey: command.idempotencyKey, status: "succeeded" });
    }
    if (
      input.resultKind === "canceled" &&
      !current.aggregate.events.some((event) => event.type === "run.aborted")
    ) {
      await append({
        type: "run.aborted",
        run: input.run,
        reason: input.reason,
      });
    }
    if (current.aggregate.phase !== "finalizing") {
      await append({
        type: "phase.changed",
        run: input.run,
        phase: "finalizing",
        reason: "terminal_outcome_preparation",
      });
    }
    const finalProjection = buildRuntimeV2FinalProjection(
      current.aggregate,
      input.nextId("runtime-v2-final"),
      input.resultKind,
      input.reason,
      input.finalMarkdown,
    );
    const outcome: RuntimeV2TerminalOutcome = {
      resultKind: input.resultKind,
      reason: input.reason,
      completedAt: Math.max(input.now(), current.aggregate.updatedAt),
      finalProjectionId: finalProjection.id,
    };
    await append({ type: "run.completed", run: input.run, outcome, finalProjection });
  }

  const outcome = current.aggregate.terminalOutcome!;
  let published = current.aggregate.events.find((event) => event.type === "projection.published" && event.projectionId === outcome.finalProjectionId);
  if (!published) {
    const finalProjection = runtimeV2TerminalProjection(current.aggregate)!;
    published = await append({
      type: "projection.published",
      run: input.run,
      audience: "final",
      projectionId: finalProjection.id,
      projection: finalProjection,
    });
  }
  if (published.type === "projection.published") {
    try {
      await input.projection.publish({
        aggregate: current.aggregate,
        audience: "final",
        projection: published.projection!,
        event: published,
      });
    } catch {
      // The event is durable replay authority; UI publication is recoverable.
    }
  }
  if (!current.aggregate.events.some((event) => event.type === "turn.completed")) {
    await append({
      type: "turn.completed",
      turn: input.owner,
      runId: input.run.runId,
      outcome,
    });
  }
  return current;
}

export function isRuntimeV2TurnTerminallyClosed(
  aggregate: TurnAggregateV1,
): boolean {
  return !!aggregate.terminalOutcome &&
    aggregate.finalProjectionId === aggregate.terminalOutcome.finalProjectionId &&
    aggregate.events.some((event) => event.type === "turn.completed");
}
