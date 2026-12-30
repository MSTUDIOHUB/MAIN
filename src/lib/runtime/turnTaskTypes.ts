export type RuntimeV2TurnTaskStatus =
  | "pending"
  | "in_progress"
  | "partial"
  | "needs_attention"
  | "canceled"
  | "no_change"
  | "applied"
  | "blocked"
  | "completed"
  | "skipped"
  | "failed";

export interface RuntimeV2TurnTaskItem {
  readonly id: string;
  readonly title: string;
  readonly status: RuntimeV2TurnTaskStatus;
  /** Terminal cancellation interrupted a pending task. An explicit per-item cancellation is final. */
  readonly interrupted?: boolean;
  readonly kind?: "inspect" | "change" | "compile" | "verify";
  readonly targets?: readonly string[];
  readonly depends_on?: readonly string[];
  /** Derived for the current projection only. Never accepted from update_tasks. */
  readonly dependencyState?: "blocked" | "read_only";
  readonly directories?: readonly string[];
  /** Declared explanation, never a completion receipt. */
  readonly reason?: string;
  readonly reasonCode?: "inspection_partial" | "missing_reads" | "missing_edits" | "inspected_unchanged" |
    "scope_changed" | "stale_read" | "unverified" | "failed" | "blocked" | "stale_validation" | "not_run" |
    "no_change" | "skipped" | "canceled" | "missing_receipt";
  /** Display link to an actual run_command receipt. Never scheduled or replayed. */
  readonly command?: string;
  /** Current-run command receipts, for checklist display only. */
  readonly evidenceIds?: readonly string[];
  readonly cwd?: string;
  /** Factual runtime-derived explanation when an item is not completed. */
  readonly statusReason?: string;
}
