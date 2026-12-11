export const RUNTIME_CONTEXT_BUDGET_EXCEEDED = "runtime_context_budget_exceeded";

/** Deterministic local failure when a Run's non-evictable request exceeds its input budget. */
export class RuntimeContextBudgetExceededError extends Error {
  readonly code = RUNTIME_CONTEXT_BUDGET_EXCEEDED;
  readonly failureReasonCode = RUNTIME_CONTEXT_BUDGET_EXCEEDED;

  constructor(
    message = "RUNTIME_CONTEXT_BUDGET_EXCEEDED: current objective, evidence and authority do not fit the Run input budget",
  ) {
    super(message);
    this.name = "RuntimeContextBudgetExceededError";
  }
}

export function isRuntimeContextBudgetExceededError(
  error: unknown,
): error is RuntimeContextBudgetExceededError {
  if (error instanceof RuntimeContextBudgetExceededError) return true;
  if (error && typeof error === "object") {
    const candidate = error as { readonly code?: unknown; readonly failureReasonCode?: unknown };
    if (
      candidate.code === RUNTIME_CONTEXT_BUDGET_EXCEEDED ||
      candidate.failureReasonCode === RUNTIME_CONTEXT_BUDGET_EXCEEDED
    ) {
      return true;
    }
  }
  return error instanceof Error && error.message.startsWith("RUNTIME_CONTEXT_BUDGET_EXCEEDED:");
}
