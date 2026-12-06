import { type DirectEditTransaction } from "./directEditTransaction";

export type ExecuteRecoveryMode =
  | "normal"
  | "objective_audit"
  | "mutation_first"
  | "action_plus_targeting"
  | "patch_recovery_read"
  | "validation_only"
  | "finite_validation_only";

export type ExecuteRecoveryNextCapability =
  | "any"
  | "targeting"
  | "targeted_read"
  | "mutation"
  | "validation"
  | "browser_diagnostic"
  | "desktop_validation"
  | "launch_long_process"
  | "recover_process"
  | "reconcile_server"
  | "observe_pty"
  | "browser_validation";

export type RecoveryReadLeasePurpose =
  | "initial_targeting"
  | "plan_line_context"
  | "patch_recovery"
  | "missing_window"
  | "context_restore";

export interface RecoveryReadLease {
  purpose: RecoveryReadLeasePurpose;
  target: string;
  requestedRange?: { startLine?: number; endLine?: number; maxLines?: number } | null;
  /** Full reviewed range retained while segmented exact reads advance. */
  requiredRange?: { startLine?: number; endLine?: number; maxLines?: number } | null;
  coveredRanges?: Array<{ startLine: number; endLine: number }>;
  /**
   * Parser-backed declaration ranges may be larger than read_file's bounded
   * line/character envelope. In that case one exact declaration prefix is enough
   * to bind mutation preflight to current source; patch recovery still
   * requires exact coverage of its mismatch range.
   */
  coverageMode?: "exact" | "bounded_prefix" | "segmented_exact";
  observationKey?: string | null;
  /** Exact source windows that jointly satisfy a segmented read lease. */
  observationKeys?: string[];
  observedVersion?: string | null;
  /** Stable identity of the patch failure that granted this one-shot read. */
  mismatchFingerprint?: string | null;
  /**
   * available: granted; active: the exact read is in flight; consumed: the
   * one-shot lease is closed only by an exact source observation or source replay.
   * Only a new mismatch or source-version epoch may grant another lease.
   */
  state: "available" | "active" | "consumed";
}

export interface PatchRecoveryMismatchEvidence {
  mismatchFingerprint: string;
  target: string;
  requestedRange?: RecoveryReadLease["requestedRange"];
  observedVersion?: string | null;
}

export interface PendingFiniteValidationCheckpoint {
  command: string;
  cwd: string;
  timeoutMs?: number;
}

export interface ExecutionDecisionCheckpoint {
  expectedTarget: string | null;
  sourceObservationKey: string | null;
  nextRequiredCapability: ExecuteRecoveryNextCapability;
  evidenceVersion?: string | null;
  /** Approved Plan task that owns the current recovery transaction. */
  planTaskId?: string | null;
  /**
   * Provider-neutral no-progress strategies already attempted for this exact
   * unfinished objective. A terminal pause is only valid after the bounded
   * strategy set has been exhausted.
   */
  noProgressStrategyPivots?: ExecuteNoProgressStrategyPivot[];
  /** Stable requirement reference used for diagnostics and legacy task remapping. */
  requirementRef?: string | null;
  /** Exact finite validation that must succeed after the current repair. */
  pendingFiniteValidation?: PendingFiniteValidationCheckpoint | null;
  /**
   * Latest bounded stdout/stderr diagnostic for the still-pending finite
   * validation. It supersedes older repair prompts on every validation rerun.
   */
  finiteValidationFailureDetail?: string | null;
  /** Workspace owners named by the latest finite-validation diagnostic. */
  finiteValidationDiagnosticTargets?: string[];
  /**
   * Bounded validation-to-mutation transitions. Finite validation counts
   * consecutive retries of the same diagnostic; assistant-proposed edits are
   * additionally gated by their semantic fingerprints.
   */
  validationMutationReopenCount?: number;
  /** Semantic obligations already granted a validation -> mutation reopen. */
  validationMutationReopenFingerprints?: string[];
  /** Canonical parent-owned read -> edit -> validate -> audit transaction. */
  directEditTransaction?: DirectEditTransaction | null;
  /** Stable identity of a browser validation spec/runtime failure under diagnosis. */
  browserFailureFingerprint?: string | null;
  /** Exact cache-contract signature of a deterministic failed browser invocation. */
  browserFailureCallSignature?: string | null;
  /** Bounded structured diagnostic retained across Goal continuation slices. */
  browserFailureDetail?: string | null;
  /** Locator that failed in the attempted browser action, if one was explicit. */
  browserFailedLocator?: string | null;
  /** DOM-derived locator/text candidates returned by the validator. */
  browserLocatorCandidates?: string[];
  /** Exact browser target whose validation remains open. */
  browserRequestedUrl?: string | null;
}

export type ExecuteNoProgressStrategyPivot =
  | "current_task_action_lock"
  | "alternate_capability_reframe";

/** Portable recovery transaction state used when a loop is resumed. */
export interface ForcedExecuteRecoveryRuntimeState {
  mode: ExecuteRecoveryMode;
  reason?: string | null;
  expectedTarget?: string | null;
  /** Recovery activations already spent before a callback or Goal slice boundary. */
  attempts?: number;
  phaseNoProgressCount?: number;
  protocolNoProgressCount?: number;
  protocolNoProgressFingerprint?: string | null;
  readLease?: RecoveryReadLease | null;
  sourceObservationKey?: string | null;
  decisionCheckpoint?: ExecutionDecisionCheckpoint | null;
}

function normalizeExecuteRecoveryTarget(value: unknown): string {
  return String(value || "")
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/");
}

export function normalizeRecoveryReadRange(
  value: unknown,
): RecoveryReadLease["requestedRange"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  const range = {
    ...(Number.isFinite(candidate.startLine ?? candidate.start_line)
      ? { startLine: Math.max(1, Math.floor(Number(candidate.startLine ?? candidate.start_line))) }
      : {}),
    ...(Number.isFinite(candidate.endLine ?? candidate.end_line)
      ? { endLine: Math.max(1, Math.floor(Number(candidate.endLine ?? candidate.end_line))) }
      : {}),
    ...(Number.isFinite(candidate.maxLines ?? candidate.max_lines)
      ? { maxLines: Math.max(1, Math.floor(Number(candidate.maxLines ?? candidate.max_lines))) }
      : {}),
  };
  return Object.keys(range).length > 0 ? range : null;
}

export function buildExecutePatchMismatchFingerprint(input: {
  reason: string;
  target: string;
  failureIdentity?: string | null;
}): string {
  const reason = String(input.reason || "patch_mismatch")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_:-]+/g, "_");
  const failureIdentity = String(input.failureIdentity || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_:-]+/g, "_");
  return [
    "patch_mismatch",
    normalizeExecuteRecoveryTarget(input.target).toLowerCase(),
    reason || "patch_mismatch",
    ...(failureIdentity ? [failureIdentity] : []),
  ].join("::");
}
