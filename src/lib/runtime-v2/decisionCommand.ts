import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2Command, RuntimeV2CommandKind } from "./contracts";
import { runtimeV2PendingGuidance } from "./guidance";
import { runtimeV2ActionFingerprint } from "./recovery";

function actionAttemptCount(state: TurnAggregateV1, fingerprint: string): number {
  // completedCommands is a bounded replay cache. Keep the attempt number
  // monotone using the canonical ledger after older receipts leave it.
  return state.events.filter(event => event.type === "command.scheduled" &&
    runtimeV2ActionFingerprint(event.command) === fingerprint).length;
}

export function makeCommand(
  state: TurnAggregateV1,
  kind: RuntimeV2CommandKind,
  payload: Readonly<Record<string, unknown>> = {},
): RuntimeV2Command {
  if (!state.run || state.phase === "completed") {
    throw new Error("Cannot decide a command without an active Runtime v2 run.");
  }
  const guidance = kind === "request_model" ? runtimeV2PendingGuidance(state) : undefined;
  const commandPayload = guidance ? { ...payload, guidanceId: guidance.eventId } : payload;
  const fingerprint = runtimeV2ActionFingerprint({ kind, phase: state.phase, payload: commandPayload });
  const attempt = actionAttemptCount(state, fingerprint) + 1;
  return {
    idempotencyKey: [state.run.identity.runId, state.phase, kind, `attempt-${attempt}`, fingerprint].join(":"),
    kind,
    run: state.run.identity,
    phase: state.phase,
    payload: {
      ...commandPayload,
      actionFingerprint: fingerprint,
      attempt,
    },
  };
}

export function boundedCommand(
  state: TurnAggregateV1,
  kind: Exclude<RuntimeV2CommandKind, "finalize_turn">,
  payload: Readonly<Record<string, unknown>> = {},
): RuntimeV2Command {
  return makeCommand(state, kind, payload);
}
