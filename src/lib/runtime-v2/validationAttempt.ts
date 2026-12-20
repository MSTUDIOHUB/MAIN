/** Transport settlement is distinct from validation execution. This leaf
 * predicate deliberately depends on no ledger types, so event definitions and
 * every semantic consumer can share it without introducing a type cycle. */
export function isRuntimeV2ValidationAttempt<
  T extends { readonly type: string; readonly failureKind?: string; readonly reusedValidationEventId?: string },
>(event: T): event is Extract<T, { readonly type: "validation.completed" }> {
  // A contradictory passed=true cannot promote an explicitly unexecuted
  // receipt into validation evidence or progress.
  return event.type === "validation.completed" && event.failureKind !== "not_executed" && !event.reusedValidationEventId;
}

/** Only an executed check can supply a new verdict for recovery. */
export function hasRuntimeV2ValidationVerdict(
  event: { readonly type: "validation.completed"; readonly failureKind?: string; readonly reusedValidationEventId?: string },
): boolean {
  return isRuntimeV2ValidationAttempt(event) && event.failureKind !== "protocol_invalid" && event.failureKind !== "not_authorized";
}

/** Isolated execution has its own narrow receipt. A replay or denied request
 * supplies neither a fresh diagnostic nor a project validation verdict. */
export function isIsolatedTestAttempt<T extends {
  readonly type: string; readonly receiptOrigin?: string;
  readonly presentation?: { readonly toolName?: string };
  readonly isolatedTest?: import("../isolatedTest").IsolatedTestReceipt;
}>(event: T): event is T & { readonly type: "tool.completed"; readonly isolatedTest: import("../isolatedTest").IsolatedTestReceipt } {
  return event.type === "tool.completed" && event.receiptOrigin !== "replayed" &&
    event.presentation?.toolName === "run_isolated_test" && !!event.isolatedTest;
}
