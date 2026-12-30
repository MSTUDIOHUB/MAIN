import type { TurnAggregateV1 } from "../../lib/runtime-v2/aggregate";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { hasRuntimeV2ValidationVerdict } from "../../lib/runtime-v2/validationAttempt";
import { runtimeV2NovelExecutionObservationSequences } from "../../lib/runtime-v2/executionObservationProgress";
import { isRuntimeV2UnexecutedToolReceipt } from "../../lib/runtime-v2/toolReceipt";

/** Process-local measurements. Never persist the scope (it includes the endpoint). */
export interface ReasoningSample {
  readonly commandKey: string;
  readonly kind: "auto" | "retry" | "reuse";
  readonly elapsedMs: number;
  readonly interruptedMs?: number;
}

export interface ReasoningCost {
  readonly recoveries: number;
  readonly balanceMs: number;
  readonly retryMs: number;
}

/** Attribute a recovery to the actual admitted batch, not to a wire proposal,
 * a cached read, checklist bookkeeping or another request's successful tool. */
export function hasProductiveAction(state: TurnAggregateV1, commandKey: string): boolean {
  const owner = state.run?.identity;
  if (!owner) return false;
  const receipts = new Map<string, number>();
  const calls = new Set<string>();
  let novel: ReadonlySet<number> | undefined;
  for (let i = state.events.length - 1; i >= 0; --i) {
    const e = state.events[i]!;
    if (!("run" in e) || !isSameCanonicalRunIdentity(e.run, owner)) continue;
    if (e.type === "provider.responded") {
      return e.idempotencyKey === commandKey && !e.result.diagnostics.length &&
        e.result.toolCalls.some(call => calls.has(call.id));
    }
    if ((e.type === "tool.completed" && e.receiptOrigin !== "replayed" && e.status === "succeeded" &&
        !isRuntimeV2UnexecutedToolReceipt(e) &&
        !(state.phase === "validating" && e.effectKind === "workspace_change")) ||
        (e.type === "validation.completed" && hasRuntimeV2ValidationVerdict(e) && e.passed && !e.failureKind)) {
      receipts.set(e.idempotencyKey, e.sequence);
    }
    if (e.type === "command.scheduled" && isSameCanonicalRunIdentity(e.command.run, owner)) {
      const { toolName, toolCallId } = e.command.payload;
      const sequence = receipts.get(e.command.idempotencyKey);
      if (sequence === undefined || toolName === "update_tasks" || typeof toolCallId !== "string") continue;
      if (toolName === "read_file" && !(novel ??= runtimeV2NovelExecutionObservationSequences(state)).has(sequence)) continue;
      calls.add(toolCallId);
    }
  }
  return false;
}

/** Charge only time lost beyond a useful retry. Healthy automatic work
 * amortizes that cost (one lost second per four productive seconds). A
 * cheaper mode earns a bounded trial, never a permanent preference. */
export function advanceReasoningCost(
  previous: ReasoningCost | undefined, sample: ReasoningSample, productive: boolean,
): ReasoningCost | undefined {
  const { elapsedMs, kind } = sample;
  if (!(elapsedMs > 0) || !Number.isFinite(elapsedMs)) return;
  if (kind === "retry") {
    const interrupted = sample.interruptedMs ?? 0;
    if (!productive || !Number.isFinite(interrupted) || interrupted <= elapsedMs) return;
    return {
      recoveries: (previous?.recoveries ?? 0) + 1,
      balanceMs: Math.min(interrupted, (previous?.balanceMs ?? 0) + interrupted - elapsedMs),
      retryMs: elapsedMs,
    };
  }
  if (!previous || (kind === "reuse" && !productive)) return;
  const spent = kind === "reuse" ? Math.max(previous.retryMs, elapsedMs) : elapsedMs / 4;
  return previous.balanceMs > spent ? { ...previous, balanceMs: previous.balanceMs - spent } : undefined;
}

export function shouldReuseReasoningCost(cost: ReasoningCost | undefined): boolean {
  return !!cost && cost.recoveries > 1 && cost.balanceMs > 0;
}
