// These compatibility identifiers are independent of the MAIN release and source paths.
export const RUNTIME_V2_ENGINE_VERSION = "v2" as const;
export const RUNTIME_V2_EVENT_SCHEMA_VERSION = "runtime-v2-event.v1" as const;
export const RUNTIME_V2_CHECKPOINT_SCHEMA_VERSION = "turn-runtime-checkpoint.v5" as const;
export const RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN = "runtime_direct_contract_review" as const;
export const RUNTIME_V2_ADVISORY_REVIEW_SCOPE_PREFIX = "proactive-v2:advisory-review:" as const;
export const RUNTIME_V2_PROVIDER_VISIBLE_TEXT_LIMIT = 32_000;

export const RUNTIME_V2_SUBAGENT_READ_SCOPE_CHARS = 4_000;
export const RUNTIME_V2_SUBAGENT_MAX_WRITE_PATHS = 6;

export type RuntimeEngineVersion = "legacy" | typeof RUNTIME_V2_ENGINE_VERSION;

export type RuntimeV2Strategy = "chat" | "analyze" | "plan" | "execute";

export type RuntimeV2Phase =
  | "preparing"
  | "observing"
  | "planning"
  | "reviewing"
  | "acting"
  | "validating"
  | "finalizing"
  | "completed";

export type RuntimeV2ResultKind =
  | "success"
  | "partial"
  | "blocked"
  | "error"
  | "canceled";

export type RuntimeV2ProjectionAudience =
  | "capsule_live"
  | "chat_milestone"
  | "timeline"
  | "final";

export type RuntimeV2CommandKind =
  | "collect_observation"
  | "request_model"
  | "execute_tool"
  | "execute_validation"
  | "schedule_subagents"
  | "join_subagents"
  | "publish_projection"
  | "finalize_turn";

export type RuntimeV2TransportVariant =
  | "native_required"
  | "native_auto"
  | "text_envelope";

export type RuntimeV2AcceptanceEvidenceRequirement =
  | "static"
  | "behavioral"
  | "visual"
  | "image"
  | "interaction";

/** `null` is the durable JSON representation of an unclassified criterion.
 * The acceptance gate gives it the same provider-neutral semantics as an
 * absent requirement: any real finite validator may cover the criterion. */
export type RuntimeV2AcceptanceEvidenceRequirementSlot =
  | RuntimeV2AcceptanceEvidenceRequirement
  | null;

export type RuntimeV2SubagentHandoffApplicationSource =
  | "provider_result"
  | "command"
  | "work_plan"
  | "final";

/** Recovery is deliberately scoped to a durable, structural fact. Model prose
 * and loop counts are not valid recovery keys. */
export type RuntimeV2RecoveryScope =
  | "transport"
  | "action"
  | "context"
  | "diagnostic";

export interface RuntimeV2RecoveryReceipt {
  readonly scope: RuntimeV2RecoveryScope;
  readonly fingerprint: string;
  readonly count: number;
  readonly lastAttemptAt: number;
}

export interface RuntimeV2RecoveryExhaustion {
  readonly scope: RuntimeV2RecoveryScope;
  readonly fingerprint: string;
  readonly reason: string;
  readonly at: number;
}

export interface RuntimeV2TurnIdentity {
  readonly workspaceKey: string;
  readonly sessionKey: string;
  readonly sessionEpoch: string;
  readonly clientSubmissionId: string;
  readonly turnId: string;
}

export interface RuntimeV2RunIdentity {
  readonly sessionKey: string;
  readonly sessionEpoch: string;
  readonly turnId: string;
  readonly runId: string;
  readonly parentRunId: string | null;
  readonly attemptId: string;
}

export type RuntimeV2CompletionRequirement =
  | { readonly kind: "workspace_change"; readonly conditionalTargets?: readonly string[]; readonly editorDiagnostics?: true; readonly waitForEditorVerification?: true; readonly avoidUnityEditor?: true; readonly requireUnityEditor?: true;
      readonly repairCompilation?: true; readonly fixedChangeScope?: true; readonly writeDirectory?: string;
      readonly documentTargets?: readonly (string | null)[] }
  | { readonly kind: "requested_operation"; readonly channel: "artifact"; readonly toolName?: "create_artifact" }
  | { readonly kind: "requested_operation"; readonly channel: "command" | "external";
      readonly exactCommand?: string; readonly exactCwd?: string; readonly toolName?: string; readonly action?: string;
      readonly mainOperations?: readonly import("../mainOperations").MainOperationGoal[];
      readonly investigationOnly?: true }
  | { readonly kind: "requested_operation"; readonly channel: "network";
      /** Omitted when web access is a means to answer, not a requested operation on a particular source. */
      readonly toolName?: "web_search" | "web_fetch"; readonly targetUrls?: readonly string[] }
  | { readonly kind: "open_workspace"; readonly investigationOnly?: true }
  | { readonly kind: "unspecified" };

export type RuntimeV2ToolEffectKind = "observation" | "workspace_change" | "external_operation";

export interface RuntimeV2Objective {
  /** Explicit current-user opt-in to OS-level desktop control. Per-call authorization still applies. */
  readonly desktopValidationRequested?: true;
  readonly text: string;
  readonly completionRequirement?: RuntimeV2CompletionRequirement;
  /** Immutable current-request restrictions; never tool approval or scope. */
  readonly capabilityRestrictions?: readonly import("../turnCapabilities").TurnCapability[];
  readonly approvalRequiredCapabilities?: readonly import("../turnCapabilities").TurnCapability[];
  readonly constraints: readonly string[];
  readonly acceptanceCriteria: readonly string[];
  /** Direct Execute retains the whole request alongside any grounded outcomes. */
  readonly acceptanceCriterionIds?: readonly string[];
  /** Runtime-owned lower bound. A provider may request stronger evidence in
   * the execution contract, but it cannot downgrade an explicitly typed
   * user-visible objective. `null` preserves an unclassified Direct Execute
   * criterion without inventing a semantic class from prose. */
  readonly acceptanceEvidenceRequirements?: readonly RuntimeV2AcceptanceEvidenceRequirementSlot[];
}

export interface RuntimeV2EvidenceReference {
  readonly id: string;
  readonly kind: "source" | "tool" | "mutation" | "validation" | "subagent" | "user";
  readonly target: string;
  readonly version: string | null;
  /** An exact child read can document inspection, never a parent edit lease. */
  readonly childReadVersion?: string;
  /** Mutation baseline captured at the write boundary; 'deleted' means absent. */
  readonly previousVersion?: string | null;
}

/** The evidence id and sequence identify the exact write covered by a validator. */
export interface RuntimeV2ValidatedMutationVersion {
  readonly target: string;
  readonly mutationEvidenceId: string;
  readonly mutationSequence: number;
  readonly version: string | null;
}

export interface RuntimeV2ExecutionValidationAuthority {
  readonly kind: "direct_execute" | "work_plan";
  readonly id: string;
  readonly revision: number;
  readonly digest: string;
  readonly validationId: string;
  readonly contractSlot?: { readonly revision: number; readonly slotId: string };
  /** A validator's proposed coverage can narrow matching, never the admitted scope. */
  readonly checkedCriterionIds?: readonly string[];
  readonly criterionIds: readonly string[];
  readonly targetPaths: readonly string[];
  readonly expectedTestCases?: number;
  readonly expectedTestCaseNames?: readonly string[];
  readonly useProjectEditor?: true;
}

/**
 * Bounded user-facing facts captured at the effect boundary. The runtime
 * ledger remains the lifecycle authority; this payload only lets the UI
 * render the real tool target, result and mutation diff instead of inventing
 * generic progress prose after the fact.
 */
export interface RuntimeV2ToolPresentation {
  readonly artifact?: import("../chatArtifact").ChatArtifact;
  readonly toolName: string;
  readonly target: string;
  readonly message?: string;
  readonly observationSummary?: string;
  readonly receiptSummary?: string;
  readonly diff?: {
    readonly old: string;
    readonly new: string;
    readonly path?: string;
    readonly existed?: boolean;
    readonly fullFile?: boolean;
  };
}

export interface RuntimeV2WorkPlanReference {
  readonly id: string;
  readonly revision: number;
  readonly digest: string;
  readonly projectionHash: string;
  readonly status: "draft" | "sealed" | "pending_review" | "approved" | "invalidated";
}

/** Exact historical approval selected by a new submission. */
export interface ApprovedWorkPlanContinuationReference {
  readonly turn: RuntimeV2TurnIdentity;
  readonly approvalEventId: string;
  readonly authority: import("./workPlan").RuntimeV2PlanAuthority;
  readonly revise?: true;
}

/** The newly admitted owner's verified baseline, with historical receipt provenance. */
export interface RuntimeV2PlanContinuation {
  readonly source: {
    readonly turn: RuntimeV2TurnIdentity;
    readonly run: RuntimeV2RunIdentity;
    readonly approvalEventId: string;
    readonly workPlan: RuntimeV2WorkPlanReference;
    readonly documentRef?: import("../planDocuments").PlanDocumentRef;
    /** The original document owner when the immediate source is itself a continuation. */
    readonly documentTurn?: RuntimeV2TurnIdentity;
  };
  readonly completedStepIndexes: readonly number[];
  readonly carriedTargets: readonly {
    readonly target: string;
    /** A trusted hash of the current bytes, or a verified absence after delete. */
    readonly version: string | null;
    readonly receiptId: string;
  }[];
}

export interface RuntimeV2RecoveryBudget {
  readonly transportAttempts: number;
  readonly actionRepeats: number;
  readonly contextRefreshes: number;
  readonly diagnosticRepairs: number;
  /** A bounded, replayable receipt ledger rather than process-local counters. */
  readonly receipts: readonly RuntimeV2RecoveryReceipt[];
  readonly exhausted: RuntimeV2RecoveryExhaustion | null;
}

export interface RuntimeV2Command {
  readonly idempotencyKey: string;
  readonly kind: RuntimeV2CommandKind;
  readonly run: RuntimeV2RunIdentity;
  readonly phase: Exclude<RuntimeV2Phase, "completed">;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface RuntimeV2CommandReceipt {
  readonly idempotencyKey: string;
  readonly kind: RuntimeV2CommandKind;
  readonly actionFingerprint: string;
  readonly status: "succeeded" | "failed" | "canceled";
  readonly completedAt: number;
  readonly providerRetryAt?: number;
}

export interface RuntimeV2TerminalOutcome {
  readonly resultKind: RuntimeV2ResultKind;
  readonly reason: string;
  readonly completedAt: number;
  readonly finalProjectionId: string;
}

export interface RuntimeV2NormalizedToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  /** Assigned by the workspace catalog after provider arguments are validated. */
  readonly boundEditorObservation?: true;
  /** Persisted per-call read/output char limit allocated from the next-request input budget. */
  readonly admittedReadWindowChars?: number;
  /** Digest of the exact prior receipt reserved in the request budget. */
  readonly reusedReadReceiptDigest?: string;
}

export interface RuntimeV2ExecutionBlocker {
  readonly requestId: string;
  readonly reasonCode: "rejected_action_cycle" | "recovery_stalled" | "external_state_required" | "intent_clarification" | "user_questionnaire" | "document_save_failed" | "unity_editor_verification_pending";
  readonly evidenceSequence: number;
  readonly message: string;
  readonly actionIdentity?: string;
  readonly options: readonly ("recheck" | "continue" | "stop")[];
  readonly independentWork?: readonly string[];
  readonly decision?: "recheck" | "continue" | "stop";
  readonly clarification?: import("../turnClarification").TurnClarification;
  readonly decisionReply?: string;
  readonly decisionSource?: "editor_reconnected";
  readonly questionnaire?: import("../userQuestions").UserQuestionnaire;
  readonly decisionAnswer?: import("../userQuestions").UserChoiceAnswer;
}

export interface RuntimeV2ProviderDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

export interface RuntimeV2NormalizedProviderResult {
  readonly visibleText?: string;
  /** Transport fact recorded by the adapter. Not model content or execution evidence. */
  readonly retry?: {
    readonly reason: "reasoning_only_timeout" | "reasoning_repetition" | "output_truncated";
    readonly at: number;
    readonly elapsedMs: number;
  };
  readonly commentary?: string;
  /** Set by MAIN at admission for display only. Never contributes evidence. */
  readonly withheldReason?: "awaiting_verification" | "awaiting_execution_evidence";
  /** Set by MAIN when adopting intake firstReads without a live execution/analyze model call. */
  readonly preparedWorkspaceRead?: true;
  /** Whether the admitted proposal actually survived tool-surface filtering. */
  readonly delegationToolOffered?: boolean;
  readonly toolCalls: readonly RuntimeV2NormalizedToolCall[];
  readonly diagnostics: readonly RuntimeV2ProviderDiagnostic[];
  /** Provider-only continuation for this response's existing event owner. */
  readonly providerAssistantReplay?: import("../openAiChatReplay").OpenAiChatAssistantReplay;
  readonly providerToolCallIds?: Readonly<Record<string, string>>;
  /** Settled without execution at admission. These close every original
   * tool pair and survive restart without entering the effect scheduler. */
  readonly actionReceipts?: readonly {
    readonly call: RuntimeV2NormalizedToolCall;
    readonly actionIdentity: string;
    readonly status: "rejected" | "not_executed";
    readonly reasonCode: string;
    readonly feedback: string;
    readonly priorFeedbackObserved?: boolean;
  }[];
  readonly usage?: Readonly<Record<string, number>>;
}

/** A public, durable-or-live UI projection. Hidden model reasoning never fits
 * this type: callers may supply only provider-visible commentary or facts from
 * structured runtime actions. */
export interface RuntimeV2Projection {
  readonly id: string;
  readonly audience: RuntimeV2ProjectionAudience;
  readonly markdown: string;
  readonly kind: "live_action" | "milestone" | "timeline" | "final";
  readonly dedupeKey: string;
}

export type RuntimeV2SubagentStatus =
  | "queued"
  | "running"
  | "completed"
  | "degraded"
  | "failed"
  | "canceled";

export type RuntimeV2SubagentResourceReason =
  | "memory_reserve"
  | "memory_probe_unavailable"
  | "memory_pressure_warning"
  | "memory_pressure_critical"
  | "critical_memory_threshold"
  | "provider_memory_allocation_failed"
  | "provider_concurrency_limit"
  | "lane_full";

/** Bounded child contract available throughout the parent lifecycle.
 * Investigation jobs are read-only. An implement job may stage one mutation
 * transaction only after the parent provides an explicit plan and exclusive
 * path ownership; Runtime commits that transaction at the join boundary. */
export interface RuntimeV2SubagentJob {
  readonly id: string;
  readonly run: RuntimeV2RunIdentity;
  readonly parentRunId: string;
  /** Exact provider tool call that created this one-shot job. */
  readonly sourceToolCallId?: string;
  /** Optional Runtime-owned source, distinct from a provider call or legacy dispatch. */
  readonly scheduleOrigin?: typeof RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN;
  /** Runtime-owned identity for an optional job or a legacy dispatch. */
  readonly proactiveKey?: string;
  readonly scopeKey: string;
  readonly taskKind?: "explore" | "review" | "validate" | "implement";
  readonly accessMode?: "read" | "write";
  readonly implementationOperation?: "create" | "modify" | "delete";
  readonly implementationPlan?: string;
  /** Provider-selected presentation identity and role. */
  readonly name?: string;
  readonly role?: string;
  readonly objective: string;
  readonly successCriteria?: string;
  readonly expectedOutput?: string;
  readonly allowedPaths: readonly string[];
  readonly status: RuntimeV2SubagentStatus;
  readonly requestedAt: number;
  readonly firstTokenAt: number | null;
  readonly closedAt: number | null;
  readonly summary: string | null;
  readonly report?: import("./subagentReport").RuntimeV2SubagentReportV1 | null;
}

export function isRuntimeV2AdvisoryDirectReviewJob(
  job: Pick<RuntimeV2SubagentJob, "scheduleOrigin" | "scopeKey">,
): boolean {
  return job.scheduleOrigin === RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN ||
    job.scopeKey?.startsWith(RUNTIME_V2_ADVISORY_REVIEW_SCOPE_PREFIX) === true;
}

export interface RuntimeV2SubagentTelemetry {
  readonly jobId: string;
  readonly phase: "request_opened" | "first_token" | "closed";
  readonly at: number;
}
