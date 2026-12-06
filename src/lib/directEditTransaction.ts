export type DirectEditTransactionPhase =
  | "inspect"
  | "mutate"
  | "validate"
  | "audit";

export interface DirectEditMutationReceipt {
  target: string;
  requirementRef?: string | null;
}

export interface DirectEditValidationReceipt {
  tool: string;
  target: string;
  revision: number;
  /**
   * Bounded runtime-owned observation from the successful validation. This is
   * carried into the closure audit so a compacted model context does not have
   * to reconstruct user-visible outcomes from a command label alone.
   */
  summary?: string;
}

/**
 * Parent-owned state for one read -> edit -> validate -> audit transaction.
 *
 * Presence means the objective is still open. Phase replaces the former
 * collection of objective* booleans and evidence mirrors.
 */
export interface DirectEditTransaction {
  obligationId: string;
  revision: number;
  kind: "root" | "requirement";
  phase: DirectEditTransactionPhase;
  expectedTargets: string[];
  mutations: DirectEditMutationReceipt[];
  validation: DirectEditValidationReceipt | null;
}
