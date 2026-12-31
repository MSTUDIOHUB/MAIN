import {
  createRuntimeV2Checkpoint,
  MAX_RUNTIME_V2_CHECKPOINT_CHARS,
  MAX_RUNTIME_V2_CHECKPOINT_EVENTS,
  runtimeV2AggregateDigest,
  sameRuntimeV2CheckpointOwner,
  type RuntimeV2CheckpointRejection,
  type RuntimeV2CheckpointV3,
} from "./checkpoint";
import {
  RUNTIME_V2_CHECKPOINT_SCHEMA_VERSION,
  RUNTIME_V2_ENGINE_VERSION,
  type RuntimeV2TurnIdentity,
} from "./contracts";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2Event } from "./events";
import { tryTransition } from "./reducer";

export type RuntimeV2CheckpointDigestDiagnosis =
  | {
      readonly kind: "valid";
      readonly aggregateDigest: string;
      readonly eventCount: number;
    }
  | {
      readonly kind: "stale_append_digest_candidate";
      readonly verifiedPrefixLength: number;
      readonly unverifiedTailLength: number;
      readonly storedDigest: string;
      readonly recomputedFullDigest: string;
      readonly verifiedPrefixEvents: readonly RuntimeV2Event[];
      readonly unverifiedTailEvents: readonly RuntimeV2Event[];
      readonly unverifiedTailHasEffects: boolean;
    }
  | {
      readonly kind: "digest_mismatch_unmatched";
      readonly storedDigest: string;
      readonly recomputedFullDigest: string;
      readonly eventCount: number;
    }
  | {
      readonly kind: "invalid";
      readonly reasonCode: RuntimeV2CheckpointRejection["code"];
      readonly originalDigest: string | null;
      readonly eventCount: number | null;
    };

export interface RuntimeV2VerifiedPrefixRecovery {
  readonly verifiedPrefixCheckpoint: RuntimeV2CheckpointV3;
  readonly preservedOriginalRaw: unknown;
  readonly unverifiedTailEvents: readonly RuntimeV2Event[];
  readonly unverifiedTailHasEffects: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validOwner(
  value: Record<string, unknown>,
  expectedOwner?: Partial<RuntimeV2TurnIdentity>,
): RuntimeV2TurnIdentity | null {
  if (!isPlainRecord(value.owner)) return null;
  const owner = value.owner as unknown as RuntimeV2TurnIdentity;
  if (
    ![owner.workspaceKey, owner.sessionKey, owner.sessionEpoch, owner.clientSubmissionId, owner.turnId]
      .every((part) => typeof part === "string" && part.trim() === part && part.length > 0)
  ) {
    return null;
  }
  if (
    expectedOwner &&
    Object.entries(expectedOwner).some(
      ([key, expected]) => expected !== undefined && owner[key as keyof RuntimeV2TurnIdentity] !== expected,
    )
  ) {
    return null;
  }
  return owner;
}

function tailContainsEffects(events: readonly RuntimeV2Event[]): boolean {
  return events.some((event) => {
    if (event.type === "tool.completed" || event.type === "validation.completed") return true;
    if (event.type === "projection.published" && Boolean(event.dispatchCommandKey)) return true;
    if (
      event.type === "command.scheduled" &&
      (event.command.kind === "execute_tool" || event.command.kind === "execute_validation")
    ) {
      return true;
    }
    return false;
  });
}

/** Read-only diagnostic for v5 checkpoints rejected with `aggregate_digest_mismatch`.
 * Never mutates the input row or promotes unverified tail events as trusted state. */
export function diagnoseRuntimeV2CheckpointDigestMismatch(
  value: unknown,
  expectedOwner?: Partial<RuntimeV2TurnIdentity>,
): RuntimeV2CheckpointDigestDiagnosis {
  if (!isPlainRecord(value)) {
    return { kind: "invalid", reasonCode: "invalid_value", originalDigest: null, eventCount: null };
  }
  const originalDigest = typeof value.aggregateDigest === "string" ? value.aggregateDigest : null;
  const eventCount = Array.isArray(value.events) ? value.events.length : null;
  const invalid = (reasonCode: RuntimeV2CheckpointRejection["code"]): RuntimeV2CheckpointDigestDiagnosis => ({
    kind: "invalid",
    reasonCode,
    originalDigest,
    eventCount,
  });
  if (value.schemaVersion !== RUNTIME_V2_CHECKPOINT_SCHEMA_VERSION) return invalid("unsupported_schema");
  if (value.engineVersion !== RUNTIME_V2_ENGINE_VERSION) return invalid("unsupported_engine");
  if (!Number.isSafeInteger(value.revision) || Number(value.revision) <= 0) return invalid("invalid_revision");
  if (typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt) || value.updatedAt < 0) {
    return invalid("invalid_updated_at");
  }
  if (!validOwner(value)) return invalid("invalid_owner");
  const owner = validOwner(value, expectedOwner);
  if (!owner) return invalid("owner_mismatch");
  try {
    if (JSON.stringify(value).length > MAX_RUNTIME_V2_CHECKPOINT_CHARS) return invalid("size_budget_exceeded");
  } catch {
    return invalid("serialization_failed");
  }
  if (!Array.isArray(value.events) || value.events.length === 0) return invalid("events_missing");
  if (value.events.length > MAX_RUNTIME_V2_CHECKPOINT_EVENTS) return invalid("event_budget_exceeded");

  const events = value.events as readonly RuntimeV2Event[];
  let state: TurnAggregateV1 | null = null;
  let matchedPrefixLength: number | null = null;
  const storedDigest = originalDigest ?? "";
  for (let index = 0; index < events.length; index += 1) {
    const step = tryTransition(state, events[index]!);
    if (step.disposition === "rejected") return invalid("event_replay_rejected");
    state = step.state;
    if (!sameRuntimeV2CheckpointOwner(state.turn, owner)) return invalid("replay_owner_mismatch");
    if (index < events.length - 1 && storedDigest && runtimeV2AggregateDigest(state) === storedDigest) {
      matchedPrefixLength = index + 1;
    }
  }
  if (!state) return invalid("event_replay_rejected");
  if (Number(value.updatedAt) < state.updatedAt) return invalid("updated_at_stale");
  const recomputedFullDigest = runtimeV2AggregateDigest(state);
  if (storedDigest === recomputedFullDigest) {
    return { kind: "valid", aggregateDigest: recomputedFullDigest, eventCount: events.length };
  }
  if (
    matchedPrefixLength !== null &&
    Number(value.revision) === events.length &&
    value.aggregate === undefined &&
    value.scheduledCommands === undefined
  ) {
    const verifiedPrefixEvents = events.slice(0, matchedPrefixLength);
    const unverifiedTailEvents = events.slice(matchedPrefixLength);
    return {
      kind: "stale_append_digest_candidate",
      verifiedPrefixLength: matchedPrefixLength,
      unverifiedTailLength: unverifiedTailEvents.length,
      storedDigest,
      recomputedFullDigest,
      verifiedPrefixEvents,
      unverifiedTailEvents,
      unverifiedTailHasEffects: tailContainsEffects(unverifiedTailEvents),
    };
  }
  return {
    kind: "digest_mismatch_unmatched",
    storedDigest,
    recomputedFullDigest,
    eventCount: events.length,
  };
}

/** Recover only the cryptographically verified prefix of a stale-append row,
 * preserving the original raw checkpoint and unverified tail for inspection. */
export function recoverVerifiedRuntimeV2CheckpointPrefix(
  value: unknown,
  expectedOwner?: Partial<RuntimeV2TurnIdentity>,
): RuntimeV2VerifiedPrefixRecovery | null {
  const diagnosis = diagnoseRuntimeV2CheckpointDigestMismatch(value, expectedOwner);
  if (diagnosis.kind !== "stale_append_digest_candidate" || diagnosis.verifiedPrefixLength < 1) {
    return null;
  }
  let state: TurnAggregateV1 | null = null;
  for (const event of diagnosis.verifiedPrefixEvents) {
    const step = tryTransition(state, event);
    if (step.disposition === "rejected") return null;
    state = step.state;
  }
  if (!state) return null;
  const verifiedPrefixCheckpoint = createRuntimeV2Checkpoint({
    revision: diagnosis.verifiedPrefixLength,
    aggregate: state,
    aggregateDigest: diagnosis.storedDigest,
    updatedAt: state.updatedAt,
  });
  return {
    verifiedPrefixCheckpoint,
    preservedOriginalRaw: value,
    unverifiedTailEvents: diagnosis.unverifiedTailEvents,
    unverifiedTailHasEffects: diagnosis.unverifiedTailHasEffects,
  };
}
