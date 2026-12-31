import type { AppConfig } from "../../lib/appTypes";
import type { LocalReasoningEffort } from "../../lib/cloudProtocol";
import { deriveProviderAdapterCapabilities } from "../../lib/providerLaneSettings";
import type { ExecutionReadPressure } from "../../lib/runtime/executionReadPressure";
import { RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS } from "../../lib/runtime/lifecycle";
import type { StreamSettings } from "../../lib/streaming";

export const RUNTIME_V2_EXECUTION_REASONING_ONLY_TIMEOUT_MS = 60_000;
const initialDecisionShare = 0.8;
const effortScale = { auto: 1, low: 0.75, medium: 1, high: 1.5, xhigh: 2.5 };
const effortLadder: readonly LocalReasoningEffort[] = ["xhigh", "high", "medium", "low"];
export const LOCAL_REASONING_TOKEN_BUDGETS: Readonly<Record<LocalReasoningEffort, number>> = {
  auto: 6_144,
  low: 2_048,
  medium: 4_096,
  high: 8_192,
  xhigh: 14_336,
};

export function isOmlxReasoningProvider(settings: Pick<StreamSettings, "provider">): boolean {
  return String(settings.provider || "").trim().toLowerCase() === "omlx";
}
const lowerEffort: Partial<Record<LocalReasoningEffort, LocalReasoningEffort>> = {
  medium: "low", high: "medium", xhigh: "high",
};

export function stepDownLocalReasoningEffort(
  effort: LocalReasoningEffort,
  steps = 1,
): LocalReasoningEffort | undefined {
  const index = effortLadder.indexOf(effort);
  if (index < 0) return undefined;
  const target = Math.min(effortLadder.length - 1, index + Math.max(1, Math.floor(steps)));
  return target > index ? effortLadder[target] : undefined;
}

export function stepUpLocalReasoningEffort(
  effort: LocalReasoningEffort,
  ceiling: LocalReasoningEffort,
): LocalReasoningEffort {
  const effortIdx = effortLadder.indexOf(effort);
  const ceilingIdx = effortLadder.indexOf(ceiling);
  if (effortIdx < 0 || ceilingIdx < 0 || effortIdx <= ceilingIdx) return ceiling;
  return effortLadder[Math.max(ceilingIdx, effortIdx - 1)]!;
}

export function isLowerLocalReasoningEffort(
  candidate: LocalReasoningEffort,
  reference: LocalReasoningEffort,
): boolean {
  const candidateIdx = effortLadder.indexOf(candidate);
  const referenceIdx = effortLadder.indexOf(reference);
  return candidateIdx >= 0 && referenceIdx >= 0 && candidateIdx > referenceIdx;
}

export function resolveLocalThinkingBudgetTokens(input: {
  readonly effort?: LocalReasoningEffort;
  readonly maxOutputTokens: number;
  readonly timeoutMs?: number;
  readonly observedDecodeTokensPerSec?: number | null;
  readonly activeLaneRequests?: number;
  readonly isRetry?: boolean;
  readonly truncationRecoveryOccurrence?: number;
}): number {
  const effort = input.effort ?? "auto";
  const nominal = input.isRetry
    ? Math.min(LOCAL_REASONING_TOKEN_BUDGETS[effort], (input.truncationRecoveryOccurrence ?? 0) > 0 ? 1_536 : 2_048)
    : LOCAL_REASONING_TOKEN_BUDGETS[effort];
  const outputCap = Math.max(512, Math.floor(Math.max(512, Number(input.maxOutputTokens) || 4_096) * (input.isRetry ? 0.35 : 0.7)));
  let budget = Math.min(nominal, outputCap);
  const tokPerSec = typeof input.observedDecodeTokensPerSec === "number" &&
    Number.isFinite(input.observedDecodeTokensPerSec) &&
    input.observedDecodeTokensPerSec > 0
    ? input.observedDecodeTokensPerSec
    : input.isRetry ? 50 : null;
  const laneDivisor = typeof input.activeLaneRequests === "number" &&
    Number.isFinite(input.activeLaneRequests) &&
    input.activeLaneRequests > 1
    ? Math.min(4, input.activeLaneRequests)
    : 1;
  if (tokPerSec !== null && typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
    const finishable = Math.max(512, Math.floor((tokPerSec / laneDivisor) * (input.timeoutMs / 1_000) * 0.72));
    budget = Math.min(budget, finishable);
  }
  return Math.max(512, Math.floor(budget));
}

/** Both automatic and explicitly enabled thinking use reasoningRequest=auto.
 * Only automatic decisions may learn to turn it off after repeated stalls. */
export function adaptiveReasoningPolicy(
  config: Pick<AppConfig, "activeProfile" | "adaptiveReasoningRecovery" | "allowReasoningEffortFallback">,
  settings: StreamSettings,
) {
  const enabled = config.activeProfile === "local" && config.adaptiveReasoningRecovery !== false &&
    settings.reasoningRequest === "auto" && settings.localReasoningMode !== "off" &&
    deriveProviderAdapterCapabilities(settings).reasoningToggle;
  const manual = settings.localReasoningMode === "on";
  const effort = settings.localReasoningEffort ?? "auto";
  const retryEffort = enabled && manual && config.allowReasoningEffortFallback !== false ? lowerEffort[effort] : undefined;
  return { enabled, manual, effort, retryEffort };
}

export function deriveRuntimeV2ReasoningOnlyTimeoutMs(input: {
  readonly baseTimeoutMs?: number;
  readonly readPressure?: Pick<ExecutionReadPressure, "repeated" | "fresh"> | null;
  readonly effort?: LocalReasoningEffort;
  readonly reserveRetry?: boolean;
  readonly truncationRecoveryOccurrence?: number;
  readonly isLocal: boolean;
  readonly activeLaneRequests?: number;
  readonly estimatedInputTokens?: number;
  /** Settled parent decision time since direct execution last advanced. */
  readonly deliveryModelMs?: number;
  readonly contextLimit?: number | null;
  readonly outputBudgetTokens?: number | null;
  readonly observedDecodeTokensPerSec?: number | null;
  readonly remainingDeadlineMs?: number;
}): number {
  const rawBase = input.baseTimeoutMs;
  const defaultBase =
    typeof rawBase === "number" && Number.isFinite(rawBase) && rawBase > 0
      ? rawBase
      : RUNTIME_V2_EXECUTION_REASONING_ONLY_TIMEOUT_MS;
  // Scale only the local private-only wait. Never cut the output budget,
  // change the available tools or interrupt a visible action.
  const reads = input.readPressure;
  const effortBase = defaultBase * (input.isLocal ? effortScale[input.effort ?? "auto"] : 1);
  const base = reads && input.isLocal && reads.repeated > 0
    ? effortBase * (1 - 0.5 * reads.repeated / (reads.repeated + reads.fresh)) : effortBase;
  let derived: number;
  if (!input.isLocal) {
    derived = base;
  } else {
    const activeLaneRequests =
      typeof input.activeLaneRequests === "number" && Number.isFinite(input.activeLaneRequests)
        ? input.activeLaneRequests
        : 1;
    const contentionFactor = Math.max(
      1,
      Math.min(2.5, 1 + 0.5 * Math.max(0, activeLaneRequests - 1)),
    );
    const contextRatio =
      typeof input.contextLimit === "number" &&
      Number.isFinite(input.contextLimit) &&
      input.contextLimit > 0
        ? Math.min(
            1,
            Math.max(
              0,
              (typeof input.estimatedInputTokens === "number" &&
              Number.isFinite(input.estimatedInputTokens)
                ? input.estimatedInputTokens
                : 0) / input.contextLimit,
            ),
          )
        : 0;
    const scaleFactor = 1 + 0.75 * contextRatio;
    derived = Math.round(Math.min(3 * base, base * contentionFactor * scaleFactor));
    if (!reads?.repeated && typeof input.outputBudgetTokens === "number" &&
        Number.isFinite(input.outputBudgetTokens) && input.outputBudgetTokens > 8_192) {
      // Scale local reasoning allowance with authorized output budget and measured
      // decode speed so larger thinking budgets are not cut short on slower hardware.
      const maxAdaptiveMs = Math.round(RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS / 2);
      const targetPrivateTokens = Math.min(input.outputBudgetTokens * 0.75 * effortScale[input.effort ?? "auto"], 32_000);
      if (typeof input.observedDecodeTokensPerSec === "number" &&
          Number.isFinite(input.observedDecodeTokensPerSec) && input.observedDecodeTokensPerSec > 0) {
        const throughputMs = Math.round((targetPrivateTokens / input.observedDecodeTokensPerSec) * 1_000 * contentionFactor);
        derived = Math.max(derived, Math.min(maxAdaptiveMs, throughputMs));
      } else {
        const outputScale = Math.min(2.5, input.outputBudgetTokens / 8_192);
        derived = Math.max(derived, Math.round(Math.min(maxAdaptiveMs, base * outputScale * contentionFactor * scaleFactor)));
      }
    }
    // Wind down only the contention and context allowance. Preserve the
    // ordinary single-request budget even after a long investigation.
    const elapsed = input.deliveryModelMs;
    if (elapsed !== undefined && Number.isFinite(elapsed) && elapsed > 0) {
      derived = Math.min(derived, Math.max(Math.round(base), RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS - elapsed));
    }
    if (typeof input.truncationRecoveryOccurrence === "number" &&
        Number.isFinite(input.truncationRecoveryOccurrence) &&
        input.truncationRecoveryOccurrence > 0) {
      derived = input.truncationRecoveryOccurrence >= 2
        ? Math.min(derived, 45_000)
        : Math.min(derived, Math.max(45_000, Math.round(derived * 0.4)), 90_000);
    }
  }
  const remaining = input.remainingDeadlineMs;
  if (typeof remaining === "number" && Number.isFinite(remaining) && remaining > 0) {
    // When retrying at a user-selected strength we need room for a second
    // thinking pass. Automatic recovery can use the faster direct response.
    if (input.reserveRetry) return Math.max(1, Math.min(derived, Math.floor(remaining / 2)));
    if (remaining < 1_000) {
      return Math.max(1, Math.floor(remaining));
    }
    return Math.max(1_000, Math.min(derived, Math.floor(remaining * initialDecisionShare)));
  }
  return derived;
}

export function resolveLocalBufferedToolTimeouts(input: {
  readonly reasoningOnlyTimeoutMs?: number;
  readonly observedDecodeTokensPerSec?: number | null;
  readonly activeLaneRequests?: number;
  readonly isSubagent?: boolean;
  readonly remainingDeadlineMs?: number;
}): { readonly bufferedToolTimeoutMs: number; readonly bufferedToolSilenceTimeoutMs: number } {
  const targetToolTokens = input.isSubagent ? 4_096 : 6_144;
  const minSilenceMs = input.isSubagent ? 35_000 : 45_000;
  const maxSilenceMs = input.isSubagent ? 120_000 : 150_000;
  const tokPerSec =
    typeof input.observedDecodeTokensPerSec === "number" &&
    Number.isFinite(input.observedDecodeTokensPerSec) &&
    input.observedDecodeTokensPerSec > 0
      ? input.observedDecodeTokensPerSec
      : 60;
  const laneDivisor =
    typeof input.activeLaneRequests === "number" &&
    Number.isFinite(input.activeLaneRequests) &&
    input.activeLaneRequests > 1
      ? Math.min(4, input.activeLaneRequests)
      : 1;
  const rawSilenceMs = Math.round((targetToolTokens / Math.max(1, tokPerSec / laneDivisor)) * 1_000);
  let bufferedToolSilenceTimeoutMs = Math.max(minSilenceMs, Math.min(maxSilenceMs, rawSilenceMs));
  const baseReasoningMs =
    typeof input.reasoningOnlyTimeoutMs === "number" &&
    Number.isFinite(input.reasoningOnlyTimeoutMs) &&
    input.reasoningOnlyTimeoutMs > 0
      ? input.reasoningOnlyTimeoutMs
      : RUNTIME_V2_EXECUTION_REASONING_ONLY_TIMEOUT_MS;
  let bufferedToolTimeoutMs = Math.min(600_000, Math.round(baseReasoningMs + bufferedToolSilenceTimeoutMs));
  if (
    typeof input.remainingDeadlineMs === "number" &&
    Number.isFinite(input.remainingDeadlineMs) &&
    input.remainingDeadlineMs > 0
  ) {
    bufferedToolTimeoutMs = Math.max(1, Math.min(bufferedToolTimeoutMs, Math.floor(input.remainingDeadlineMs)));
    bufferedToolSilenceTimeoutMs = Math.max(1, Math.min(bufferedToolSilenceTimeoutMs, bufferedToolTimeoutMs));
  }
  return { bufferedToolTimeoutMs, bufferedToolSilenceTimeoutMs };
}

/** One adaptive decision can include a second private decode. Reserve the
 * tail of the ordinary allowance even without a separate lifecycle deadline.
 * The timer resamples lane contention during the first pass. Freeze its last
 * allowance at handoff so more siblings or a longer retry prompt cannot buy
 * extra time. A late private delta can spend part or all of the reserve. */
export function createReasoningOnlyBudget(
  current: () => Parameters<typeof deriveRuntimeV2ReasoningOnlyTimeoutMs>[0],
  recoveryLimitMs?: number,
) {
  let elapsedMs = 0;
  let totalMs: number | undefined;
  let reservedMs = 0;
  function resolveReasoningOnlyTimeoutMs() {
    const input = current();
    const timeoutMs = deriveRuntimeV2ReasoningOnlyTimeoutMs(input);
    if (recoveryLimitMs !== undefined) return Math.min(timeoutMs, recoveryLimitMs);
    if (!input.reserveRetry) return timeoutMs;
    totalMs = deriveRuntimeV2ReasoningOnlyTimeoutMs({ ...input, remainingDeadlineMs: undefined });
    const initialMs = Math.max(1, Math.floor(totalMs * initialDecisionShare));
    reservedMs = totalMs - initialMs;
    return Math.min(initialMs, timeoutMs);
  }
  return {
    options: {
      reasoningOnlyTimeoutMs: resolveReasoningOnlyTimeoutMs(),
      resolveReasoningOnlyTimeoutMs,
      onReasoningOnlyElapsedMs: (deltaMs: number) => { elapsedMs += deltaMs; },
    },
    recoveryMs: () => totalMs === undefined ? undefined :
      Math.max(0, Math.floor(Math.min(reservedMs, totalMs - elapsedMs))),
  };
}
