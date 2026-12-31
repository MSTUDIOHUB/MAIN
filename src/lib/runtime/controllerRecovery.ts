import type { TurnAggregateV1 } from "./aggregate";
import { isRuntimeV2UnexecutedToolReceipt } from "./toolReceipt";
import { currentCSharpPrerequisite, restrictedCSharpCheck } from "./unityCompilation";
import type {
  RuntimeV2Command,
  RuntimeV2Projection,
  RuntimeV2RecoveryScope,
} from "./contracts";
import type { RuntimeV2Event, RuntimeV2EventDraft } from "./events";
import {
  isRuntimeV2ProviderProtocolError,
  isRuntimeV2ProviderTransportsUnavailableError,
  RuntimeV2ProviderSetupError,
} from "./providerLane";
import { isRuntimeV2LifecycleDeadlineError, RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS } from "./lifecycle";
import { deriveRuntimeV2ProviderRecoveryWindow } from "./decision";
import {
  canRecordRuntimeV2Recovery,
  isRuntimeContextBudgetExceededError,
  isRuntimeMemoryBudgetInsufficientError,
  RUNTIME_CONTEXT_BUDGET_EXCEEDED,
  RUNTIME_MEMORY_BUDGET_INSUFFICIENT,
  runtimeV2ActionFingerprint,
  runtimeV2RecoveryScopeForCommandFailure,
} from "./recovery";
import { workspacePathsReferToSameFile } from "../workspacePaths";
import { extractReadFileWindowMetadata } from "../readFileWindow";
import { sourceWindowProgress } from "./executionObservationProgress";
import {
  classifyProviderRequestFailure,
  PROVIDER_REQUEST_REJECTED,
  PROVIDER_REQUEST_TRANSIENT,
  providerRetryDelayMs,
  waitForProviderRetry,
} from "../providerRequestFailure";

type RuntimeV2SoftSignal = Extract<
  RuntimeV2Event,
  { readonly type: "soft_signal.observed" }
>["signal"];

export function runtimeV2ProviderRetryState(state: TurnAggregateV1): { retryAt: number; failures: number } | null {
  let retryAt: number | undefined;
  let failures = 0;
  for (let index = state.completedCommands.length - 1; index >= 0; index -= 1) {
    const receipt = state.completedCommands[index];
    if (receipt.kind !== "request_model") continue;
    if (receipt.providerRetryAt === undefined) break;
    retryAt ??= receipt.providerRetryAt;
    failures += 1;
  }
  return retryAt === undefined ? null : { retryAt, failures };
}

export async function waitForRuntimeV2ProviderDispatch(input: {
  readonly aggregate: TurnAggregateV1;
  readonly command: RuntimeV2Command;
  readonly retry: NonNullable<ReturnType<typeof runtimeV2ProviderRetryState>>;
  readonly now: number;
  readonly deadlineAt?: number;
  readonly signal?: AbortSignal;
  readonly logEvent?: (event: string, data: Record<string, unknown>) => void;
}): Promise<"ready" | "aborted" | "deadline"> {
  if (input.retry.retryAt <= input.now) return "ready";
  const window = deriveRuntimeV2ProviderRecoveryWindow(input.aggregate);
  const deadlineAt = Math.min(input.deadlineAt ?? Infinity,
    window ? window.startedAt + RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS : Infinity);
  const wakeAt = Math.min(input.retry.retryAt, deadlineAt);
  input.logEvent?.("runtime_v2_provider_retry_wait", {
    turnId: input.command.run.turnId, runId: input.command.run.runId, commandKey: input.command.idempotencyKey,
    delayMs: Math.max(0, wakeAt - input.now), consecutiveFailures: input.retry.failures,
  });
  try {
    await waitForProviderRetry(wakeAt - input.now, input.signal);
  } catch (error) {
    if (!input.signal?.aborted) throw error;
  }
  if (input.signal?.aborted) return "aborted";
  // The runner owns the terminal outcome when its clock boundary expires.
  return wakeAt === deadlineAt ? "deadline" : "ready";
}

function currentPhaseBoundary(aggregate: TurnAggregateV1): number {
  for (let index = aggregate.events.length - 1; index >= 0; index -= 1) {
    const event = aggregate.events[index]!;
    if (
      (event.type === "phase.changed" &&
        event.phase === aggregate.phase) ||
      (event.type === "run.started" &&
        event.phase === aggregate.phase)
    ) {
      return index + 1;
    }
  }
  return 0;
}

function currentMutationBoundary(
  aggregate: TurnAggregateV1,
  phaseBoundary: number,
): number {
  for (
    let index = aggregate.events.length - 1;
    index >= phaseBoundary;
    index -= 1
  ) {
    const event = aggregate.events[index]!;
    if (
      event.type === "tool.completed" &&
      event.status === "succeeded" &&
      event.evidence.some((evidence) => evidence.kind === "mutation")
    ) {
      return index + 1;
    }
  }
  return phaseBoundary;
}

/** Soft signals are durable pressure facts, not an iteration transcript.
 * Presence signals are retained once per phase. Repeated safe reads are
 * represented by their ordinary tool receipt and bounded provider feedback,
 * so one repeat signal per phase and mutation boundary is sufficient. */
export function shouldRecordRuntimeV2SoftSignal(input: {
  readonly aggregate: TurnAggregateV1;
  readonly signal: RuntimeV2SoftSignal;
}): boolean {
  const phaseBoundary = currentPhaseBoundary(input.aggregate);
  const signalBoundary = input.signal === "repeat"
    ? currentMutationBoundary(input.aggregate, phaseBoundary)
    : phaseBoundary;
  const phaseEvents = input.aggregate.events.slice(
    signalBoundary,
  );
  return !phaseEvents.some((event) =>
    event.type === "soft_signal.observed" &&
    event.signal === input.signal
  );
}

/** Coalesce identical presentation only at the same canonical frontier.
 * A command or receipt can change status while public text stays identical;
 * it must reach the projection adapter's reconciliation. Presentation events
 * alone do not advance that frontier. */
export function repeatsRuntimeV2ProjectionInCurrentPhase(input: {
  readonly aggregate: TurnAggregateV1;
  readonly projection: RuntimeV2Projection;
}): boolean {
  if (input.projection.audience === "final") return false;
  for (let index = input.aggregate.events.length - 1; index >= 0; index -= 1) {
    const event = input.aggregate.events[index]!;
    if (event.type !== "projection.published") return false;
    if (
      event.audience === input.projection.audience &&
      event.projection.kind === input.projection.kind &&
      event.projection.markdown === input.projection.markdown
    ) return true;
  }
  return false;
}

export type RuntimeV2FailureRecoveryDecision =
  | {
      /** An explicit caller-owned absolute budget owns the terminal decision. */
      readonly kind: "lifecycle_boundary";
      readonly publish: false;
    }
  | {
      readonly kind: "signal";
      readonly signal:
        | "protocol_drift"
        | "context_pressure"
        | "repeated_action";
      readonly publish: boolean;
    }
  | {
      readonly kind: "record";
      readonly scope: RuntimeV2RecoveryScope;
      readonly fingerprint: string;
      readonly publish: boolean;
    }
  | {
      /**
       * The failed command receipt already is the durable progress signal.
       * Saturating the bounded diagnostic ledger must not become a lifecycle
       * terminal; a real recovery-stall or caller-owned boundary owns that
       * decision outside this retry ledger.
       */
      readonly kind: "continue";
      readonly publish: boolean;
    }
  | {
      /** The provider adapter established a deterministic request rejection,
       * local input-budget failure, or that no compatible request path remains. */
      readonly kind: "hard_stop";
      readonly scope: "transport" | "context";
      readonly fingerprint: string;
      readonly reason:
        | "provider_transports_unavailable"
        | "provider_request_setup_failed"
        | typeof PROVIDER_REQUEST_REJECTED
        | typeof RUNTIME_CONTEXT_BUDGET_EXCEEDED
        | typeof RUNTIME_MEMORY_BUDGET_INSUFFICIENT;
      readonly publish: true;
    };

export function decideRuntimeV2CommandFailureRecovery(input: {
  readonly aggregate: TurnAggregateV1;
  readonly command: RuntimeV2Command;
  readonly error: unknown;
}): RuntimeV2FailureRecoveryDecision {
  if (isRuntimeV2LifecycleDeadlineError(input.error)) {
    return {
      kind: "lifecycle_boundary",
      publish: false,
    };
  }
  if (input.command.kind === "schedule_subagents" &&
      (input.command.payload.proactiveKey || input.command.payload.optionalImplementation || input.command.payload.optionalDelegationRejected)) {
    return { kind: "continue", publish: true };
  }
  if (
    input.command.kind === "request_model" &&
    isRuntimeContextBudgetExceededError(input.error)
  ) {
    return {
      kind: "hard_stop",
      scope: "context",
      fingerprint: `context:${runtimeV2ActionFingerprint(input.command)}`,
      reason: RUNTIME_CONTEXT_BUDGET_EXCEEDED,
      publish: true,
    };
  }
  if (
    input.command.kind === "request_model" &&
    isRuntimeMemoryBudgetInsufficientError(input.error)
  ) {
    return {
      kind: "hard_stop",
      scope: "context",
      fingerprint: `context:${runtimeV2ActionFingerprint(input.command)}`,
      reason: RUNTIME_MEMORY_BUDGET_INSUFFICIENT,
      publish: true,
    };
  }
  if (
    input.command.kind === "request_model" &&
    (!isRuntimeV2ProviderProtocolError(input.error) || input.error.code === "native_tools_unsupported") &&
    classifyProviderRequestFailure(input.error)?.kind === "rejected"
  ) {
    return {
      kind: "hard_stop",
      scope: "transport",
      fingerprint: `transport:${runtimeV2ActionFingerprint(input.command)}`,
      reason: PROVIDER_REQUEST_REJECTED,
      publish: true,
    };
  }
  if (isRuntimeV2ProviderProtocolError(input.error)) {
    return {
      kind: "signal",
      signal: "protocol_drift",
      publish: true,
    };
  }
  if (input.command.kind === "request_model" && input.error instanceof RuntimeV2ProviderSetupError) {
    return {
      kind: "hard_stop",
      scope: "transport",
      fingerprint: `transport:${runtimeV2ActionFingerprint(input.command)}`,
      reason: input.error.failureReasonCode,
      publish: true,
    };
  }
  if (isRuntimeV2ProviderTransportsUnavailableError(input.error)) {
    return {
      kind: "hard_stop",
      scope: "transport",
      fingerprint:
        `transport:${runtimeV2ActionFingerprint(input.command)}`,
      reason: "provider_transports_unavailable",
      publish: true,
    };
  }
  const scope = runtimeV2RecoveryScopeForCommandFailure(
    input.command,
    input.error,
  );
  if (scope === "context") {
    return {
      kind: "signal",
      signal: "context_pressure",
      publish: false,
    };
  }
  const fingerprint =
    `${scope}:${runtimeV2ActionFingerprint(input.command)}`;
  if (
    canRecordRuntimeV2Recovery(
      input.aggregate.recovery,
      scope,
      fingerprint,
    )
  ) {
    return {
      kind: "record",
      scope,
      fingerprint,
      publish: true,
    };
  }
  if (scope !== "transport") {
    return {
      kind: "signal",
      signal: "repeated_action",
      publish: true,
    };
  }
  return {
    kind: "continue",
    publish: true,
  };
}

export async function applyRuntimeV2CommandFailure(input: {
  readonly command: RuntimeV2Command;
  readonly error: unknown;
  readonly state: () => TurnAggregateV1;
  readonly settle: (status: "failed" | "canceled", code?: string, delay?: number) => Promise<void>;
  readonly commit: (event: RuntimeV2EventDraft) => Promise<unknown>;
  readonly signal: (signal: RuntimeV2SoftSignal) => Promise<unknown>;
  readonly publish: () => Promise<void>;
}): Promise<void> {
  const { command, error } = input;
  const aggregate = input.state();
  const decision = decideRuntimeV2CommandFailureRecovery({ aggregate, command, error });
  const rawFailureCode = error && typeof error === "object" && "failureReasonCode" in error
    ? (error as { failureReasonCode?: unknown }).failureReasonCode
    : undefined;
  const failureReasonCode = typeof rawFailureCode === "string" && rawFailureCode.trim() ? rawFailureCode.trim() : undefined;
  const requestRejected = decision.kind === "hard_stop" && decision.reason === PROVIDER_REQUEST_REJECTED;
  const contextBudgetExceeded = decision.kind === "hard_stop" && decision.reason === RUNTIME_CONTEXT_BUDGET_EXCEEDED;
  const memoryBudgetInsufficient = decision.kind === "hard_stop" && decision.reason === RUNTIME_MEMORY_BUDGET_INSUFFICIENT;
  const transientFailure = command.kind === "request_model" && decision.kind !== "lifecycle_boundary" &&
    !isRuntimeV2ProviderProtocolError(error) ? classifyProviderRequestFailure(error) : null;
  const providerRetryDelay = transientFailure?.kind === "transient" ? providerRetryDelayMs(
    (runtimeV2ProviderRetryState(aggregate)?.failures ?? 0) + 1,
    transientFailure.retryAfterMs,
  ) : undefined;
  await input.settle(
    decision.kind === "lifecycle_boundary" ? "canceled" : "failed",
    decision.kind === "lifecycle_boundary" ? undefined
      : requestRejected ? PROVIDER_REQUEST_REJECTED
      : contextBudgetExceeded ? RUNTIME_CONTEXT_BUDGET_EXCEEDED
      : memoryBudgetInsufficient ? RUNTIME_MEMORY_BUDGET_INSUFFICIENT
      : providerRetryDelay !== undefined ? PROVIDER_REQUEST_TRANSIENT
      : failureReasonCode,
    providerRetryDelay,
  );
  const state = input.state();
  if (!state.run || state.terminalOutcome || decision.kind === "lifecycle_boundary") return;
  if (decision.kind === "signal") {
    await input.signal(decision.signal);
  } else if (decision.kind === "record") {
    await input.commit({ type: "recovery.recorded", run: state.run.identity,
      scope: decision.scope, fingerprint: decision.fingerprint });
  } else if (decision.kind === "hard_stop" && !requestRejected && !contextBudgetExceeded && !memoryBudgetInsufficient) {
    await input.commit({ type: "recovery.exhausted", run: state.run.identity,
      scope: decision.scope, fingerprint: decision.fingerprint, reason: decision.reason });
  }
  if (decision.publish) await input.publish();
}

export function decideRuntimeV2SemanticFailureRecovery(input: {
  readonly aggregate: TurnAggregateV1;
  readonly command: RuntimeV2Command;
  readonly event: RuntimeV2Event;
}): Exclude<RuntimeV2FailureRecoveryDecision, {
  readonly kind: "continue" | "hard_stop" | "lifecycle_boundary";
}> | null {
  if (isRuntimeV2UnexecutedToolReceipt(input.event)) return null;
  // Separate runtime-owned capability gaps from rejected provider actions.
  // Keep real compiler diagnostics on the correction path.
  if (input.command.payload.runtimeOwnedUnityCompile === true &&
      (currentCSharpPrerequisite(input.aggregate) ?? restrictedCSharpCheck(input.aggregate))?.sequence === input.event.sequence) return null;
  const toolFailed =
    input.event.type === "tool.completed" &&
    input.event.status !== "succeeded";
  const validationStructurallyFailed =
    input.event.type === "validation.completed" &&
    !input.event.passed &&
    (
      input.event.failureKind === "protocol_invalid" ||
      input.event.failureKind === "not_authorized"
    );
  if (!toolFailed && !validationStructurallyFailed) return null;
  const scope: RuntimeV2RecoveryScope = "action";
  const actionFingerprint = runtimeV2ActionFingerprint(input.command);
  const fingerprint = `${scope}:${actionFingerprint}`;
  const readOnlyMissingTarget =
    input.event.type === "tool.completed" &&
    input.event.status === "failed" &&
    input.event.failureKind === "target_invalid" &&
    input.event.failureReasonCode === "target_not_found" &&
    ["read_file", "list_directory", "glob_search", "grep_search"].includes(
      String(input.command.payload.toolName || ""),
    );
  if (readOnlyMissingTarget) {
    const failedKeys = new Set(
      input.aggregate.events.flatMap((event) =>
        event.type === "tool.completed" &&
        event.sequence < input.event.sequence &&
        event.status === "failed"
          ? [event.idempotencyKey]
          : [],
      ),
    );
    const repeatedMissing = input.aggregate.events.some((event) =>
      event.type === "command.scheduled" &&
      event.sequence < input.event.sequence &&
      event.command.kind === "execute_tool" &&
      failedKeys.has(event.command.idempotencyKey) &&
      runtimeV2ActionFingerprint(event.command) === actionFingerprint,
    );
    if (!repeatedMissing) return null;
  }
  if (
    canRecordRuntimeV2Recovery(
      input.aggregate.recovery,
      scope,
      fingerprint,
    )
  ) {
    return {
      kind: "record",
      scope,
      fingerprint,
      publish: false,
    };
  }
  return {
    kind: "signal",
    signal: "repeated_action",
    publish: false,
  };
}

export function repeatsCommittedRuntimeV2SourceEvidence(input: {
  readonly aggregate: TurnAggregateV1;
  readonly event: RuntimeV2Event;
  readonly command: RuntimeV2Command;
}): boolean {
  const { aggregate, event } = input;
  if (
    event.type !== "tool.completed" ||
    event.status !== "succeeded" ||
    event.evidence.length === 0 ||
    !event.evidence.every((item) => item.kind === "source")
  ) {
    return false;
  }
  if (extractReadFileWindowMetadata(event.modelContent ?? "")) {
    const observeWindow = sourceWindowProgress(aggregate);
    for (const prior of aggregate.events) {
      if (prior.sequence < event.sequence) observeWindow(prior);
    }
    const observed = observeWindow(event, input.command);
    if (observed !== undefined) return !observed;
  }
  return aggregate.events.some(candidate => candidate.type === "tool.completed" &&
    candidate.run.runId === event.run.runId && candidate.status === "succeeded" &&
    candidate.sequence < event.sequence && event.evidence.every(incoming =>
      candidate.evidence.some(existing => existing.kind === incoming.kind &&
        workspacePathsReferToSameFile(existing.target, incoming.target) &&
        (existing.version || null) === (incoming.version || null))));
}
