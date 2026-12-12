import {
  buildRuntimeV2FinalProjection,
  emptyRuntimeV2RecoveryBudget,
  RUNTIME_V2_EVENT_SCHEMA_VERSION,
  type RuntimeV2CheckpointV3,
  type RuntimeV2EmergencyTerminalEnvelopeV1,
  type RuntimeV2Event,
  type RuntimeV2Projection,
  type RuntimeV2RunIdentity,
  type RuntimeV2Strategy,
  type RuntimeV2TerminalOutcome,
  type TurnAggregateV1,
} from "../../lib/runtime-v2";
import type { TaskBlock } from "../../lib/taskTypes";
import type { MainThreadEvent } from "../../lib/turnEvents";

export interface RuntimeV2TerminalViewPublication {
  readonly outcome: RuntimeV2TerminalOutcome;
  readonly aggregate: TurnAggregateV1;
  readonly projection: RuntimeV2Projection;
  readonly event: Extract<RuntimeV2Event, { readonly type: "projection.published" }>;
}

function minimalTerminalAggregate(input: {
  readonly envelope: RuntimeV2EmergencyTerminalEnvelopeV1;
  readonly strategy?: RuntimeV2Strategy;
  readonly outcome: RuntimeV2TerminalOutcome;
}): TurnAggregateV1 {
  const { envelope, outcome } = input;
  return {
    schemaVersion: "turn-aggregate.v1",
    turn: envelope.owner,
    strategy: input.strategy ?? "execute",
    objective: {
      text: "",
      constraints: [],
      acceptanceCriteria: [],
      acceptanceCriterionIds: [],
    },
    run: {
      identity: envelope.run,
      status: "completed",
      phase: "completed",
      terminalOutcome: outcome,
    },
    phase: "completed",
    events: [],
    evidence: [],
    workPlan: null,
    sealedWorkPlan: null,
    planReviewCommit: null,
    scheduledCommands: [],
    completedCommands: [],
    pendingToolCalls: [],
    subagents: [],
    recovery: emptyRuntimeV2RecoveryBudget(),
    terminalOutcome: outcome,
    finalProjectionId: outcome.finalProjectionId,
    nextSequence: 0,
    updatedAt: outcome.completedAt,
  };
}

/**
 * Build one non-ledger-writing final presentation from either an already
 * committed canonical `run.completed` outcome (always preferred) or an exact
 * persisted emergency terminal envelope.
 */
export function buildRuntimeV2TerminalViewPublication(input: {
  readonly checkpoint?: RuntimeV2CheckpointV3 | null;
  readonly envelope?: RuntimeV2EmergencyTerminalEnvelopeV1 | null;
  readonly run: RuntimeV2RunIdentity;
  readonly strategy?: RuntimeV2Strategy;
  readonly existingFinalBlockMarkdown?: string;
}): RuntimeV2TerminalViewPublication | null {
  const { checkpoint, envelope, run } = input;
  const canonicalOutcome = checkpoint?.aggregate.terminalOutcome ?? null;
  if (canonicalOutcome && checkpoint) {
    const viewAggregate: TurnAggregateV1 = {
      ...checkpoint.aggregate,
      phase: "completed",
      terminalOutcome: canonicalOutcome,
      finalProjectionId: canonicalOutcome.finalProjectionId,
      run: {
        identity: run,
        phase: "completed",
        status: "completed",
        terminalOutcome: canonicalOutcome,
      },
      scheduledCommands: [],
      pendingToolCalls: [],
    };
    const publishedEvent = checkpoint.aggregate.events.find(
      (event) =>
        event.type === "projection.published" &&
        event.projectionId === canonicalOutcome.finalProjectionId,
    );
    const completedEvent = checkpoint.aggregate.events.find(
      (event) =>
        event.type === "run.completed" &&
        event.outcome.finalProjectionId === canonicalOutcome.finalProjectionId,
    );
    const explicitCanonicalProjection =
      (publishedEvent?.type === "projection.published" &&
        publishedEvent.projection) ||
      (completedEvent?.type === "run.completed" &&
        completedEvent.finalProjection) ||
      null;
    const finalized = [...checkpoint.aggregate.events]
      .reverse()
      .find(
        (event) =>
          event.type === "command.scheduled" &&
          event.command.kind === "finalize_turn",
      );
    const fallbackFinalMarkdown =
      finalized?.type === "command.scheduled" &&
      typeof finalized.command.payload.finalMarkdown === "string" &&
      finalized.command.payload.finalMarkdown.trim()
        ? finalized.command.payload.finalMarkdown
        : input.existingFinalBlockMarkdown;
    const projection =
      explicitCanonicalProjection ||
      buildRuntimeV2FinalProjection(
        viewAggregate,
        canonicalOutcome.finalProjectionId,
        canonicalOutcome.resultKind,
        canonicalOutcome.reason,
        fallbackFinalMarkdown,
      );
    return {
      outcome: canonicalOutcome,
      aggregate: viewAggregate,
      projection,
      event: {
        schemaVersion: RUNTIME_V2_EVENT_SCHEMA_VERSION,
        sequence: viewAggregate.nextSequence,
        eventId: `${projection.id}:view`,
        at: canonicalOutcome.completedAt,
        type: "projection.published",
        run,
        audience: "final",
        projectionId: projection.id,
        projection,
      },
    };
  }
  if (!envelope) return null;
  const finalProjectionId = `emergency-final-${run.runId}-${envelope.lastRevision}`;
  const outcome: RuntimeV2TerminalOutcome = {
    resultKind: envelope.resultKind,
    reason: envelope.reason,
    completedAt: envelope.at,
    finalProjectionId,
  };
  const baseAggregate = checkpoint
    ? checkpoint.aggregate
    : minimalTerminalAggregate({ envelope, strategy: input.strategy, outcome });
  const viewAggregate: TurnAggregateV1 = {
    ...baseAggregate,
    phase: "completed",
    terminalOutcome: outcome,
    finalProjectionId,
    run: {
      identity: run,
      phase: "completed",
      status: "completed",
      terminalOutcome: outcome,
    },
    scheduledCommands: [],
    pendingToolCalls: [],
  };
  const projection: RuntimeV2Projection = {
    id: finalProjectionId,
    audience: "final",
    kind: "final",
    markdown: envelope.reason,
    dedupeKey: finalProjectionId,
  };
  return {
    outcome,
    aggregate: viewAggregate,
    projection,
    event: {
      schemaVersion: RUNTIME_V2_EVENT_SCHEMA_VERSION,
      sequence: viewAggregate.nextSequence,
      eventId: `${projection.id}:view`,
      at: outcome.completedAt,
      type: "projection.published",
      run,
      audience: "final",
      projectionId: projection.id,
      projection,
    },
  };
}

/**
 * Verify that the live Store state actually reflects the committed Run/Turn
 * completion, a single matching final message, settled turn metadata, and
 * released UI controls. Never trusts a silent `void` return from `publish()`.
 */
export function verifyRuntimeV2TerminalProjectionPublished(
  state: any,
  run: RuntimeV2RunIdentity,
  outcome: Pick<RuntimeV2TerminalOutcome, "resultKind">,
  expectedProjection?: Pick<RuntimeV2Projection, "dedupeKey" | "markdown">,
): boolean {
  if (!state || typeof state !== "object") return false;
  const runtimeEvents = Array.isArray(state.runtimeEvents)
    ? (state.runtimeEvents as MainThreadEvent[])
    : [];
  const hasRunCompleted = runtimeEvents.some(
    (event) =>
      event.type === "run.completed" &&
      event.threadId === run.sessionKey &&
      event.turnId === run.turnId &&
      event.runId === run.runId &&
      event.resultKind === outcome.resultKind,
  );
  const hasTurnCompleted = runtimeEvents.some(
    (event) =>
      event.type === "turn.completed" &&
      event.threadId === run.sessionKey &&
      event.turnId === run.turnId &&
      event.resultKind === outcome.resultKind,
  );
  if (!hasRunCompleted || !hasTurnCompleted) return false;

  const taskFlow = Array.isArray(state.taskFlow)
    ? (state.taskFlow as TaskBlock[])
    : [];
  type AgentTaskBlock = Extract<TaskBlock, { readonly type: "agent" }>;
  const finalBlocks = taskFlow.filter(
    (block): block is AgentTaskBlock =>
      block.type === "agent" &&
      block.turnId === run.turnId &&
      block.visibility === "assistant_final",
  );
  if (finalBlocks.length !== 1) return false;
  if (
    expectedProjection &&
    finalBlocks[0]!.runtimeProjectionKey !== expectedProjection.dedupeKey &&
    finalBlocks[0]!.content !== expectedProjection.markdown
  ) {
    return false;
  }

  const turns = Array.isArray(state.conversationTurns)
    ? (state.conversationTurns as any[])
    : [];
  const matchingTurn = turns.find((turn) => turn?.id === run.turnId);
  if (matchingTurn) {
    const expectedStatus = outcome.resultKind === "error" ? "error" : "done";
    if (
      matchingTurn.status !== expectedStatus ||
      matchingTurn.runtimeOutcome?.runId !== run.runId
    ) {
      return false;
    }
  }

  if (
    state.isGenerating === true ||
    state.agentStatus === "running" ||
    state.abortController != null ||
    state.activeActionRequest != null ||
    state.pendingToolCall != null
  ) {
    return false;
  }

  const marker = state.harnessRunMarker;
  if (
    marker &&
    marker.sessionKey === run.sessionKey &&
    marker.turnId === run.turnId &&
    marker.runId === run.runId &&
    marker.status !== "completed" &&
    marker.status !== "error"
  ) {
    return false;
  }
  return true;
}
