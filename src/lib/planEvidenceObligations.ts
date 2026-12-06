export type PlanEvidenceObligationSource =
  | "user_target"
  | "project_structure"
  | "symbol_reference"
  | "contract_counterpart"
  | "call_chain"
  | "subagent_unresolved";

export interface PlanEvidenceOccurrenceRange {
  /** Exact syntax occurrence returned by the trusted discovery executor. */
  anchorLine: number;
  startLine: number;
  endLine: number;
  role?: string;
  syntaxKind?: string;
}

export interface PlanEvidenceDiscoveryOccurrence extends PlanEvidenceOccurrenceRange {
  targetRef: string;
}

export interface PlanEvidenceObligation {
  kind: "read_target" | "find_symbol_references";
  source: PlanEvidenceObligationSource;
  targetRef?: string;
  symbol?: string;
  /** A path alone is insufficient when discovery identified an exact occurrence. */
  occurrence?: PlanEvidenceOccurrenceRange;
}

export interface PlanEvidenceDiscoveryObservation {
  kind: "project_structure" | "symbol_references";
  queryRef?: string;
  targetRefs: string[];
  occurrences?: PlanEvidenceDiscoveryOccurrence[];
}
