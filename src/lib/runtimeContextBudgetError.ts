export const RUNTIME_CONTEXT_BUDGET_EXCEEDED = "runtime_context_budget_exceeded";
export const RUNTIME_MEMORY_BUDGET_INSUFFICIENT = "runtime_memory_budget_insufficient";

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

/** Deterministic local failure when available system memory shrinks a local context window below what the Run needs. */
export class RuntimeMemoryBudgetInsufficientError extends Error {
  readonly code = RUNTIME_MEMORY_BUDGET_INSUFFICIENT;
  readonly failureReasonCode = RUNTIME_MEMORY_BUDGET_INSUFFICIENT;

  constructor(
    message = "RUNTIME_MEMORY_BUDGET_INSUFFICIENT: available system memory is too low to fit the Run request",
  ) {
    super(message);
    this.name = "RuntimeMemoryBudgetInsufficientError";
  }
}

export function isRuntimeMemoryBudgetInsufficientError(
  error: unknown,
): error is RuntimeMemoryBudgetInsufficientError {
  if (error instanceof RuntimeMemoryBudgetInsufficientError) return true;
  if (error && typeof error === "object") {
    const candidate = error as { readonly code?: unknown; readonly failureReasonCode?: unknown };
    if (
      candidate.code === RUNTIME_MEMORY_BUDGET_INSUFFICIENT ||
      candidate.failureReasonCode === RUNTIME_MEMORY_BUDGET_INSUFFICIENT
    ) {
      return true;
    }
  }
  return error instanceof Error && error.message.startsWith("RUNTIME_MEMORY_BUDGET_INSUFFICIENT:");
}
