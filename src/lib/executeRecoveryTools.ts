import { workspacePathsReferToSameFile } from "./workspacePaths";
import { isLocalDevServerHealthProbeCommand } from "./devServerRuntime";
import { WORKSPACE_MUTATION_TOOL_NAMES } from "./workspaceMutationTools";
import { type DirectEditTransaction } from "./directEditTransaction";
import { isFinitePlanValidationCommand } from "./workflowModels";
export {
  classifyFailedFiniteValidationOutcome,
  compactStructuredCommandResult,
  summarizeSuccessfulValidationObservation,
  type FailedFiniteValidationOutcome,
} from "./commandValidationOutcome";

export type ExecuteRecoveryMode =
  | "normal"
  | "objective_audit"
  | "mutation_first"
  | "action_plus_targeting"
  | "patch_recovery_read"
  | "validation_only"
  | "finite_validation_only";

export interface ExecuteRecoveryActivityLike {
  name?: string;
  status?: string;
  target?: string;
  detail?: string;
}

export interface ExecuteRecoveryBatchCallLike {
  id: string;
  name: string;
  target?: string;
  /**
   * Exact replacement and single-file update contracts may correct a weak
   * targeting guess. Full-file writes and explicit read leases stay bound.
   */
  canRebindTarget?: boolean;
}

export interface ExecuteRecoveryBatchDecision {
  active: boolean;
  phase: "normal" | "need_context" | "need_mutation" | "need_validation" | "legacy_action";
  selectedCallId: string | null;
  selectedToolName: string | null;
  deferredCallIds: string[];
}

export type ExecuteRecoveryContractPhase =
  | "normal"
  | "context"
  | "mutation"
  | "validation"
  | "reconcile";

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

/**
 * One provider-neutral contract owns the recovery phase, preferred next
 * capability, and exposed tool surface. ExecuteRecoveryMode remains a compact
 * persistence/logging label; callers must not maintain a second mode-specific
 * tool allowlist.
 *
 * The next capability owns the request's exact tool surface as well as its
 * evidence-accounting state. File version/range eligibility remains a later
 * decision for capabilities that legitimately expose read_file.
 */
export interface RecoveryActionContract {
  modeLabel: ExecuteRecoveryMode;
  phase: ExecuteRecoveryContractPhase;
  nextRequiredCapability: ExecuteRecoveryNextCapability;
  expectedTarget: string | null;
  readLease: RecoveryReadLease | null;
  sourceObservationKey: string | null;
  decisionCheckpoint: ExecutionDecisionCheckpoint | null;
  phaseNoProgressCount: number;
  protocolNoProgressCount: number;
  protocolNoProgressFingerprint: string | null;
  devServerStatus: "none" | "pending" | "running" | "ready" | "unknown" | "failed" | "stopped";
  devServerUrl: string | null;
  ptyGeneration: number | null;
  ptyOutputSequence: number | null;
  allowTargetedFileRead: boolean;
  allowsAllTools: boolean;
  allowedToolNames: ReadonlySet<string>;
  surfaceDescription: string;
  toolCallRequirement: RecoveryToolCallRequirement;
}

/**
 * Provider-neutral tool-call requirement for the current recovery phase.
 * Transport adapters may translate this into their native tool-choice shape,
 * but capability-to-tool-name selection belongs to the recovery contract.
 */
export type RecoveryToolCallRequirement =
  | { kind: "optional" }
  | { kind: "required_any" }
  | { kind: "required_named"; toolName: string };

export const EXECUTE_RECOVERY_PATCH_READ_TOOLS = new Set([
  "read_file",
]);

export const EXECUTE_RECOVERY_FINITE_VALIDATION_TOOLS = new Set([
  "run_command",
]);

export const EXECUTE_RECOVERY_MUTATION_TOOLS = new Set(WORKSPACE_MUTATION_TOOL_NAMES);

/**
 * A closed revision is audited without write or validation tools. Stopping
 * accepts the current mutation + validation receipts; reading a source file
 * explicitly reopens one bounded mutation transaction.
 */
export const EXECUTE_RECOVERY_OBJECTIVE_AUDIT_TOOLS = new Set([
  "glob_search",
  "grep_search",
  "code_ast_query",
  "find_symbol_references",
  "get_file_outline",
  "read_file",
  "git_status",
  "git_diff",
]);

const EXECUTE_RECOVERY_OBJECTIVE_AUDIT_CORRECTION_TOOLS = new Set([
  "replace_in_file",
]);

export const EXECUTE_RECOVERY_TARGETING_TOOLS = new Set([
  "glob_search",
  "grep_search",
  "code_ast_query",
  "find_symbol_references",
  "get_file_outline",
  "read_file",
]);

const EXECUTE_RECOVERY_TARGETED_READ_TOOLS = new Set([
  "read_file",
]);

const EXECUTE_RECOVERY_PTY_DIAGNOSTIC_CONTRACT_TOOLS = new Set([
  "read_pty_buffer",
  "read_pty_tail",
  "read_pty_since",
  "get_pty_status",
]);

const EXECUTE_RECOVERY_PTY_OBSERVATION_CONTRACT_TOOLS = new Set([
  ...EXECUTE_RECOVERY_PTY_DIAGNOSTIC_CONTRACT_TOOLS,
]);

const EXECUTE_RECOVERY_BROWSER_VALIDATION_CONTRACT_TOOLS = new Set([
  "browser_evaluate",
]);

const EXECUTE_RECOVERY_BROWSER_DIAGNOSTIC_CONTRACT_TOOLS = new Set([
  "browser_evaluate",
  "grep_search",
  "read_file",
]);

const EXECUTE_RECOVERY_DESKTOP_VALIDATION_CONTRACT_TOOLS = new Set([
  "computer_use",
]);

const EXECUTE_RECOVERY_LONG_PROCESS_LAUNCH_CONTRACT_TOOLS = new Set([
  "execute_command",
]);

const EXECUTE_RECOVERY_RECONCILE_SERVER_CONTRACT_TOOLS = new Set([
  ...EXECUTE_RECOVERY_PTY_DIAGNOSTIC_CONTRACT_TOOLS,
  ...EXECUTE_RECOVERY_FINITE_VALIDATION_TOOLS,
]);

/** A failed/stopped process may be inspected or relaunched, never source-edited. */
export const EXECUTE_RECOVERY_CORE_TOOLS = new Set([
  ...EXECUTE_RECOVERY_PTY_DIAGNOSTIC_CONTRACT_TOOLS,
  ...EXECUTE_RECOVERY_LONG_PROCESS_LAUNCH_CONTRACT_TOOLS,
]);

/**
 * Every recovery capability owns its executable surface. This turns the
 * runtime state machine into an actual control boundary instead of a prompt
 * preference: context may discover/read, mutation may write, and validation
 * may run a finite check. A fresh read is reopened only through an explicit
 * one-shot read lease.
 */
function resolveRecoveryAllowedToolNames(
  nextCapability: ExecuteRecoveryNextCapability,
): ReadonlySet<string> {
  switch (nextCapability) {
    case "targeted_read":
      return EXECUTE_RECOVERY_TARGETED_READ_TOOLS;
    case "targeting":
      return EXECUTE_RECOVERY_TARGETING_TOOLS;
    case "mutation":
      return EXECUTE_RECOVERY_MUTATION_TOOLS;
    case "validation":
      return EXECUTE_RECOVERY_FINITE_VALIDATION_TOOLS;
    case "browser_diagnostic":
      return EXECUTE_RECOVERY_BROWSER_DIAGNOSTIC_CONTRACT_TOOLS;
    case "desktop_validation":
      return EXECUTE_RECOVERY_DESKTOP_VALIDATION_CONTRACT_TOOLS;
    case "launch_long_process":
      return EXECUTE_RECOVERY_LONG_PROCESS_LAUNCH_CONTRACT_TOOLS;
    case "observe_pty":
      return EXECUTE_RECOVERY_PTY_OBSERVATION_CONTRACT_TOOLS;
    case "browser_validation":
      return EXECUTE_RECOVERY_BROWSER_VALIDATION_CONTRACT_TOOLS;
    case "reconcile_server":
      return EXECUTE_RECOVERY_RECONCILE_SERVER_CONTRACT_TOOLS;
    case "recover_process":
      return EXECUTE_RECOVERY_CORE_TOOLS;
    default:
      return new Set<string>();
  }
}

function resolveRecoveryToolCallRequirement(
  nextCapability: ExecuteRecoveryNextCapability,
): RecoveryToolCallRequirement {
  const toolName = nextCapability === "browser_validation"
    ? "browser_evaluate"
    : nextCapability === "desktop_validation"
    ? "computer_use"
    : nextCapability === "launch_long_process"
    ? "execute_command"
    : nextCapability === "targeted_read"
    ? "read_file"
    : nextCapability === "validation"
    ? "run_command"
    : null;
  return toolName
    ? { kind: "required_named", toolName }
    : { kind: nextCapability === "any" ? "optional" : "required_any" };
}

export function normalizeExecuteRecoveryMode(value: unknown): ExecuteRecoveryMode {
  // Compatibility for snapshots written before approved-Plan action recovery
  // was separated from the execute transaction.
  if (value === "action_only") return "mutation_first";
  return value === "mutation_first" ||
    value === "objective_audit" ||
    value === "action_plus_targeting" ||
    value === "patch_recovery_read" ||
    value === "validation_only" ||
    value === "finite_validation_only" ||
    value === "normal"
    ? value
    : "normal";
}

/** Drop the mandatory post-mutation reread lease used by older snapshots. */
export function isLegacyPostMutationReadLease(value: unknown): boolean {
  return Boolean(
    value &&
    typeof value === "object" &&
    (value as { purpose?: unknown }).purpose === "post_mutation_verify",
  );
}

export function migrateRecoveryReadLease(
  value: RecoveryReadLease | null | undefined,
): RecoveryReadLease | null {
  if (!value) return null;
  return isLegacyPostMutationReadLease(value)
    ? null
    : normalizeRecoveryReadLeaseSnapshot(value);
}

type DevServerLifecycleCapability =
  | "launch_long_process"
  | "recover_process"
  | "reconcile_server"
  | "observe_pty"
  | "browser_validation";

function isDevServerLifecycleCapability(
  value: ExecuteRecoveryNextCapability | undefined,
): value is DevServerLifecycleCapability {
  return value === "launch_long_process" ||
    value === "recover_process" ||
    value === "reconcile_server" ||
    value === "observe_pty" ||
    value === "browser_validation";
}

/**
 * A browser checkpoint is the final obligation, not permission to skip the
 * process lifecycle. Runtime evidence owns launch -> PTY observation ->
 * browser. An explicit finite-validation checkpoint stays independent from
 * any unrelated development server already recorded in the ledger.
 */
function resolveDevServerLifecycleStep(input: {
  mode: ExecuteRecoveryMode;
  checkpointCapability?: ExecuteRecoveryNextCapability;
  status: RecoveryActionContract["devServerStatus"];
  nextCapability?: "launch" | "observe_pty" | "browser" | "reconcile";
}): {
  phase: ExecuteRecoveryContractPhase;
  nextRequiredCapability: DevServerLifecycleCapability;
} | null {
  const explicitLifecycle = isDevServerLifecycleCapability(input.checkpointCapability);
  const legacyObservedLifecycle = !input.checkpointCapability &&
    (input.mode === "action_plus_targeting" || input.mode === "validation_only") &&
    input.status !== "none";
  if (!explicitLifecycle && !legacyObservedLifecycle) return null;

  if (
    input.checkpointCapability === "reconcile_server" ||
    input.nextCapability === "reconcile"
  ) {
    return { phase: "reconcile", nextRequiredCapability: "reconcile_server" };
  }
  if (
    input.status === "failed" ||
    input.status === "stopped"
  ) {
    return { phase: "reconcile", nextRequiredCapability: "recover_process" };
  }
  // The checkpoint is the durable process obligation. Runtime transitions do
  // not always carry the ledger's server status, so an explicit PTY gate must
  // remain observable instead of falling back to a second launch.
  if (input.checkpointCapability === "observe_pty") {
    return { phase: "validation", nextRequiredCapability: "observe_pty" };
  }
  if (input.checkpointCapability === "recover_process" && input.status === "none") {
    return { phase: "reconcile", nextRequiredCapability: "recover_process" };
  }
  if (input.status === "none") {
    return { phase: "validation", nextRequiredCapability: "launch_long_process" };
  }
  if (
    input.status === "pending" ||
    input.status === "running" ||
    input.status === "unknown" ||
    input.nextCapability === "observe_pty"
  ) {
    return { phase: "validation", nextRequiredCapability: "observe_pty" };
  }
  if (input.status === "ready" || input.nextCapability === "browser") {
    return { phase: "validation", nextRequiredCapability: "browser_validation" };
  }
  return null;
}

export function resolveExecuteRecoveryActionContract(
  value: ExecuteRecoveryMode,
  context: {
    expectedTarget?: string | null;
    readLease?: RecoveryReadLease | null;
    sourceObservationKey?: string | null;
    decisionCheckpoint?: ExecutionDecisionCheckpoint | null;
    phaseNoProgressCount?: number;
    protocolNoProgressCount?: number;
    protocolNoProgressFingerprint?: string | null;
    devServerStatus?: "none" | "pending" | "running" | "ready" | "unknown" | "failed" | "stopped";
    devServerNextCapability?: "launch" | "observe_pty" | "browser" | "reconcile";
    devServerUrl?: string | null;
    ptyGeneration?: number | null;
    ptyOutputSequence?: number | null;
  } = {},
): RecoveryActionContract {
  const mode = normalizeExecuteRecoveryMode(value);
  // Old snapshots may contain the removed mandatory post-mutation read lease.
  // Treat it as already migrated to validation instead of reviving that phase.
  const normalizedReadLease = migrateRecoveryReadLease(context.readLease);
  const shared = {
    expectedTarget: context.expectedTarget?.trim() || null,
    readLease: normalizedReadLease,
    sourceObservationKey: context.sourceObservationKey?.trim() || (
      normalizedReadLease?.state === "consumed"
        ? normalizedReadLease.observationKey?.trim() || null
        : null
    ),
    decisionCheckpoint: context.decisionCheckpoint || null,
    phaseNoProgressCount: Math.max(0, context.phaseNoProgressCount || 0),
    protocolNoProgressCount: Math.max(0, context.protocolNoProgressCount || 0),
    protocolNoProgressFingerprint: context.protocolNoProgressFingerprint?.trim() || null,
    devServerStatus: context.devServerStatus || "none" as const,
    devServerUrl: context.devServerUrl?.trim() || null,
    ptyGeneration: Number.isFinite(context.ptyGeneration) ? context.ptyGeneration as number : null,
    ptyOutputSequence: Number.isFinite(context.ptyOutputSequence) ? context.ptyOutputSequence as number : null,
  };
  if (mode === "normal") {
    return {
      ...shared,
      modeLabel: mode,
      phase: "normal",
      nextRequiredCapability: "any",
      allowTargetedFileRead: false,
      allowsAllTools: true,
      allowedToolNames: new Set<string>(),
      surfaceDescription: "normal",
      toolCallRequirement: resolveRecoveryToolCallRequirement("any"),
    };
  }
  if (mode === "objective_audit") {
    const correctionWindowOpen =
      context.decisionCheckpoint?.nextRequiredCapability === "mutation";
    if (correctionWindowOpen) {
      return {
        ...shared,
        modeLabel: mode,
        phase: "mutation",
        nextRequiredCapability: "mutation",
        allowTargetedFileRead: false,
        // The audit already observed a fresh exact source window. The model may
        // either correct that window once or make no tool call to accept the
        // frozen mutation + validation receipts.
        allowsAllTools: false,
        allowedToolNames: EXECUTE_RECOVERY_OBJECTIVE_AUDIT_CORRECTION_TOOLS,
        surfaceDescription: "objective-audit:edit-or-close",
        toolCallRequirement: { kind: "optional" },
      };
    }
    return {
      ...shared,
      modeLabel: mode,
      phase: "normal",
      nextRequiredCapability: "any",
      allowTargetedFileRead: true,
      // A successful validation is immutable during the closure decision.
      // A fresh read is the single explicit transition that may reopen one
      // bounded mutation; stale writes and repeated validation cannot bypass
      // that boundary.
      allowsAllTools: false,
      allowedToolNames: EXECUTE_RECOVERY_OBJECTIVE_AUDIT_TOOLS,
      surfaceDescription: "objective-audit:read-or-close",
      toolCallRequirement: { kind: "optional" },
    };
  }
  let phase: ExecuteRecoveryContractPhase = "mutation";
  let nextRequiredCapability: ExecuteRecoveryNextCapability = "mutation";
  const checkpointCapability = context.decisionCheckpoint?.nextRequiredCapability;
  const activeReadLease = normalizedReadLease &&
    (normalizedReadLease.state === "available" || normalizedReadLease.state === "active")
      ? normalizedReadLease
      : null;
  const devServerLifecycleStep = resolveDevServerLifecycleStep({
    mode,
    checkpointCapability,
    status: shared.devServerStatus,
    nextCapability: context.devServerNextCapability,
  });

  if (activeReadLease) {
    phase = "context";
    nextRequiredCapability = "targeted_read";
  } else if (checkpointCapability === "targeting") {
    phase = "context";
    nextRequiredCapability = "targeting";
  } else if (checkpointCapability === "browser_diagnostic") {
    // A malformed locator/assertion is not evidence that application source is
    // broken. Keep a narrow inspection surface until DOM/search evidence
    // attributes a concrete source target or a corrected browser check passes.
    phase = "context";
    nextRequiredCapability = "browser_diagnostic";
  } else if (checkpointCapability === "desktop_validation") {
    phase = "validation";
    nextRequiredCapability = "desktop_validation";
  } else if (devServerLifecycleStep) {
    phase = devServerLifecycleStep.phase;
    nextRequiredCapability = devServerLifecycleStep.nextRequiredCapability;
  } else if (mode === "validation_only" || mode === "finite_validation_only") {
    phase = "validation";
    nextRequiredCapability = "validation";
  }

  const allowedToolNames =
    resolveRecoveryAllowedToolNames(nextRequiredCapability);
  return {
    ...shared,
    modeLabel: mode,
    phase,
    nextRequiredCapability,
    // Version/range/context eligibility decides whether a visible read_file
    // performs IPC, replays context, or returns a cache stub.
    allowTargetedFileRead: allowedToolNames.has("read_file"),
    allowsAllTools: false,
    allowedToolNames,
    surfaceDescription: `capability:${nextRequiredCapability}`,
    toolCallRequirement:
      resolveRecoveryToolCallRequirement(nextRequiredCapability),
  };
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

/** Canonical persisted/read-lease normalizer shared by live and Goal loops. */
export function normalizeRecoveryReadLeaseSnapshot(value: unknown): RecoveryReadLease | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (isLegacyPostMutationReadLease(value)) return null;
  const candidate = value as Partial<RecoveryReadLease>;
  const purposes = new Set<RecoveryReadLeasePurpose>([
    "initial_targeting",
    "plan_line_context",
    "patch_recovery",
    "missing_window",
    "context_restore",
  ]);
  const states = new Set<RecoveryReadLease["state"]>(["available", "active", "consumed"]);
  const purpose = candidate.purpose;
  const state = candidate.state;
  const target = String(candidate.target || "").trim();
  if (!target || !purpose || !purposes.has(purpose) || !state || !states.has(state)) return null;
  const requestedRange = normalizeRecoveryReadRange(candidate.requestedRange);
  const requiredRange = normalizeRecoveryReadRange(candidate.requiredRange);
  const coveredRanges = Array.isArray(candidate.coveredRanges)
    ? candidate.coveredRanges.flatMap((range) => {
        const normalized = normalizeRecoveryReadRange(range);
        const startLine = normalized?.startLine;
        const endLine = normalized?.endLine ?? (
          startLine && normalized?.maxLines
            ? startLine + normalized.maxLines - 1
            : undefined
        );
        return startLine && endLine && endLine >= startLine
          ? [{ startLine, endLine }]
          : [];
      })
    : [];
  const coverageMode = candidate.coverageMode === "exact" ||
    candidate.coverageMode === "bounded_prefix" ||
    candidate.coverageMode === "segmented_exact"
    ? candidate.coverageMode
    : undefined;
  return {
    purpose,
    target,
    ...(requestedRange ? { requestedRange } : {}),
    ...(requiredRange ? { requiredRange } : {}),
    ...(coveredRanges.length > 0 ? { coveredRanges } : {}),
    ...(coverageMode ? { coverageMode } : {}),
    observationKey: String(candidate.observationKey || "").trim() || null,
    ...(Array.isArray(candidate.observationKeys) && candidate.observationKeys.length > 0
      ? {
          observationKeys: Array.from(new Set(candidate.observationKeys
            .map((key) => String(key || "").trim())
            .filter(Boolean))),
        }
      : {}),
    observedVersion: String(candidate.observedVersion || "").trim() || null,
    mismatchFingerprint: String(candidate.mismatchFingerprint || "").trim() || null,
    state,
  };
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

/**
 * Normalize native, XML, and compatibility-model multi-call responses into a
 * single recovery transaction step. A read and an edit generated in the same
 * response cannot be causally related because the edit has not seen the read
 * result yet, so every non-selected call is closed as deferred feedback.
 */
export function resolveExecuteRecoveryBatchDecision(input: {
  mode: ExecuteRecoveryMode;
  calls: ExecuteRecoveryBatchCallLike[];
  recentActivity?: ExecuteRecoveryActivityLike[];
  expectedTarget?: string | null;
  contract?: RecoveryActionContract;
}): ExecuteRecoveryBatchDecision {
  const mode = normalizeExecuteRecoveryMode(input.mode);
  const contract = input.contract || resolveExecuteRecoveryActionContract(mode);
  const calls = Array.isArray(input.calls) ? input.calls : [];
  if (contract.phase === "normal") {
    return {
      active: false,
      phase: "normal",
      selectedCallId: null,
      selectedToolName: null,
      deferredCallIds: [],
    };
  }

  const phase = contract.nextRequiredCapability === "targeted_read" ||
    contract.nextRequiredCapability === "targeting"
    ? "need_context" as const
    : contract.nextRequiredCapability === "mutation"
      ? "need_mutation" as const
      : (contract.phase === "validation" || contract.phase === "reconcile")
        ? "need_validation" as const
        : "legacy_action" as const;
  const eligible = calls.filter((call) =>
    call.name === "wait_subagents" ||
    isExecuteRecoveryToolName(
      call.name,
      new Set(EXECUTE_RECOVERY_PATCH_READ_TOOLS),
      { mode, allowFileRead: contract.allowTargetedFileRead, contract },
    )
  );
  // The runtime checkpoint owns target identity. Inferring it again from
  // localized failure prose revived stale targets after unrelated tool calls.
  const transactionTarget = String(input.expectedTarget || "").trim() || null;
  const isTargetScopedCall = (call: ExecuteRecoveryBatchCallLike): boolean =>
    call.name === "read_file" ||
    call.name === "code_ast_query" ||
    call.name === "get_file_outline" ||
    EXECUTE_RECOVERY_MUTATION_TOOLS.has(call.name);
  const scopedCalls = transactionTarget
    ? calls.filter((call) =>
        !isTargetScopedCall(call) ||
        workspacePathsReferToSameFile(call.target || "", transactionTarget)
      )
    : calls;
  const scopedEligible = eligible.filter((call) => scopedCalls.includes(call));
  // A malformed or partially streamed apply_patch may not expose a target yet.
  // If it is the only eligible mutation, let normal patch parsing and mutation
  // preflight return the precise error instead of silently deferring the call.
  const soleUnresolvedPatch =
    Boolean(transactionTarget) &&
    calls.length === 1 &&
    calls[0]?.name === "apply_patch" &&
    /^(?:workspace patch)?$/i.test(String(calls[0]?.target || "").trim());
  // Select only the capability owned by the current runtime checkpoint.
  // Adjacent workspace operations are deliberately not a fallback here:
  // allowing an unleased read during mutation made the phase boundary
  // advisory and let repeated-read loops run past the recovery budget.
  const mutationMayPreempt = contract.nextRequiredCapability === "mutation";
  const correctiveMutations = !contract.readLease
    ? calls.filter((call) =>
        EXECUTE_RECOVERY_MUTATION_TOOLS.has(call.name) &&
        call.canRebindTarget === true
      )
    : [];
  const soleCorrectiveMutation =
    correctiveMutations.length === 1 ? correctiveMutations[0] : undefined;
  const matchingMutation = mutationMayPreempt
    ? scopedCalls.find((call) => EXECUTE_RECOVERY_MUTATION_TOOLS.has(call.name)) ||
      soleCorrectiveMutation ||
      (soleUnresolvedPatch ? calls[0] : undefined)
    : undefined;
  const matchingRead = scopedEligible.find((call) => call.name === "read_file");
  const matchingTargeting = scopedEligible.find((call) =>
    call.name !== "read_file" &&
    EXECUTE_RECOVERY_TARGETING_TOOLS.has(call.name)
  ) || matchingRead;
  const matchingJoin = scopedEligible.find((call) => call.name === "wait_subagents");
  const matchingValidation = scopedEligible.find((call) =>
    call.name === "run_command" &&
    shouldEnterFailedFiniteValidationRecovery(String(call.target || ""))
  ) || scopedEligible.find((call) => call.name === "run_command");
  const matchingNextCapability = (() => {
    switch (contract.nextRequiredCapability) {
      case "targeted_read":
        return matchingRead;
      case "targeting":
        return matchingTargeting;
      case "mutation":
        return matchingMutation;
      case "validation":
        return matchingValidation;
      case "launch_long_process":
        return scopedEligible.find((call) => EXECUTE_RECOVERY_LONG_PROCESS_LAUNCH_CONTRACT_TOOLS.has(call.name));
      case "observe_pty":
        return scopedEligible.find((call) => EXECUTE_RECOVERY_PTY_OBSERVATION_CONTRACT_TOOLS.has(call.name));
      case "browser_validation":
        return scopedEligible.find((call) => EXECUTE_RECOVERY_BROWSER_VALIDATION_CONTRACT_TOOLS.has(call.name));
      case "browser_diagnostic":
        return scopedEligible.find((call) => EXECUTE_RECOVERY_BROWSER_DIAGNOSTIC_CONTRACT_TOOLS.has(call.name));
      case "desktop_validation":
        return scopedEligible.find((call) => EXECUTE_RECOVERY_DESKTOP_VALIDATION_CONTRACT_TOOLS.has(call.name));
      case "recover_process":
        return scopedEligible.find((call) => EXECUTE_RECOVERY_PTY_DIAGNOSTIC_CONTRACT_TOOLS.has(call.name)) ||
          scopedEligible.find((call) => call.name === "execute_command");
      case "reconcile_server":
        return scopedEligible.find((call) =>
          EXECUTE_RECOVERY_PTY_DIAGNOSTIC_CONTRACT_TOOLS.has(call.name) ||
          (
            call.name === "run_command" &&
            isLocalDevServerHealthProbeCommand(String(call.target || ""))
          )
        );
      default:
        return undefined;
    }
  })();
  const selected =
    matchingNextCapability ||
    matchingJoin;
  return {
    active: true,
    phase,
    selectedCallId: selected?.id || null,
    selectedToolName: selected?.name || null,
    deferredCallIds: calls
      .filter((call) => call.id !== selected?.id)
      .map((call) => call.id),
  };
}

export function isExecuteRecoveryToolName(
  name: string,
  _readOnlyTools: Set<string>,
  options: {
    mode?: ExecuteRecoveryMode;
    allowFileRead?: boolean;
    contract?: RecoveryActionContract;
  } = {},
): boolean {
  const contract = options.contract || resolveExecuteRecoveryActionContract(
    normalizeExecuteRecoveryMode(options.mode),
  );
  if (contract.allowsAllTools) return true;
  // allowFileRead is retained for call-site compatibility. The capability
  // contract controls visibility; path/version/range eligibility is evaluated
  // later when concrete read arguments are available.
  return contract.allowedToolNames.has(name);
}

/**
 * Failed shell diagnostics must stay on the normal execution surface. Only a
 * command that can actually satisfy finite Plan command evidence should enter
 * the run_command-only recovery transaction; otherwise probes such as `lsof`
 * or `curl` can hide the PTY/browser tools needed to finish the real check.
 */
export function shouldEnterFailedFiniteValidationRecovery(command: string): boolean {
  return isFinitePlanValidationCommand(command);
}
