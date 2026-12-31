import {
  RUNTIME_V2_EVENT_SCHEMA_VERSION,
  type RuntimeV2AcceptanceEvidenceRequirementSlot,
  type RuntimeV2Command,
  type RuntimeV2CompletionRequirement,
  type RuntimeV2EvidenceReference,
  type RuntimeV2ExecutionValidationAuthority,
  type RuntimeV2NormalizedProviderResult,
  type RuntimeV2Phase,
  type RuntimeV2PlanContinuation,
  type RuntimeV2Projection,
  type RuntimeV2ProjectionAudience,
  type RuntimeV2RecoveryScope,
  type RuntimeV2ResultKind,
  type RuntimeV2RunIdentity,
  type RuntimeV2Strategy,
  type RuntimeV2SubagentHandoffApplicationSource,
  type RuntimeV2SubagentJob,
  type RuntimeV2SubagentResourceReason,
  type RuntimeV2SubagentStatus,
  type RuntimeV2SubagentTelemetry,
  type RuntimeV2TerminalOutcome,
  type RuntimeV2ToolPresentation,
  type RuntimeV2ToolEffectKind,
  type RuntimeV2TurnIdentity,
  type RuntimeV2ValidatedMutationVersion,
  type RuntimeV2WorkPlanReference,
} from "./contracts";
import type { PlanRevisionSource } from "../planDecisionJournal";
import type {
  RuntimeV2PlanReviewCommit,
  SealedWorkPlanV1,
} from "./workPlan";
import type { RuntimeV2SubagentReportV1 } from "./subagentReport";

export interface RuntimeV2EventBase {
  readonly schemaVersion: typeof RUNTIME_V2_EVENT_SCHEMA_VERSION;
  readonly sequence: number;
  readonly eventId: string;
  readonly at: number;
}

export interface RuntimeV2SkillLoadReceipt {
  readonly skillId: string;
  readonly hasExecutableScripts: boolean;
  readonly executionAccess: "workspace" | "full_access" | "none";
  /** For comparing paths in the ledger only. Never grants native file access. */
  readonly globalChatRoot?: string;
}

export type RuntimeV2Event =
  | (RuntimeV2EventBase & {
      readonly type: "run.wait_started" | "run.wait_ended";
      readonly run: RuntimeV2RunIdentity;
      readonly requestId: string;
      readonly commandKey: string;
    })
  | (RuntimeV2EventBase & {
      readonly type: "run.paused";
      readonly run: RuntimeV2RunIdentity;
      readonly blocker: import("./contracts").RuntimeV2ExecutionBlocker;
    })
  | (RuntimeV2EventBase & {
      readonly type: "run.decision_recorded";
      readonly run: RuntimeV2RunIdentity;
      readonly requestId: string;
      readonly choice: "recheck" | "continue" | "stop";
      readonly source?: "editor_reconnected";
      readonly reply?: string;
      readonly answer?: import("../userQuestions").UserChoiceAnswer;
    })
  | (RuntimeV2EventBase & {
      readonly type: "run.resumed";
      readonly run: RuntimeV2RunIdentity;
      readonly requestId: string;
      readonly completionRequirement?: Exclude<RuntimeV2CompletionRequirement, { kind: "unspecified" }>;
    })
  | (RuntimeV2EventBase & {
      readonly type: "turn.admitted";
      readonly desktopValidationRequested?: true;
      readonly planPurpose?: "plan" | "rules";
      readonly planInterviewMode?: import("../grillMe").PlanInterviewMode;
      /** Exact prior saved draft selected for a new completion Turn; data only. */
      readonly sourcePlanDraft?: import("../planDrafts").PlanDraftRecord;
      /** Historical review and canonical answers for a fresh Plan revision. */
      readonly planRevisionSource?: PlanRevisionSource;
      readonly workspaceInstructionContext?: string;
      readonly knowledgeContext?: import("../knowledgeReferences").KnowledgeContextPacket;
      readonly networkRead?: import("../networkRead").NetworkReadPolicy;
      readonly turn: RuntimeV2TurnIdentity;
      readonly strategy: RuntimeV2Strategy;
      readonly subagentRequirement?: "optional" | "required";
      readonly objective: string;
      readonly completionRequirement?: RuntimeV2CompletionRequirement;
      readonly capabilityRestrictions?: readonly import("../turnCapabilities").TurnCapability[];
      readonly approvalRequiredCapabilities?: readonly import("../turnCapabilities").TurnCapability[];
      readonly constraints: readonly string[];
      readonly acceptanceCriteria: readonly string[];
      readonly acceptanceCriterionIds?: readonly string[];
      readonly acceptanceEvidenceRequirements?: readonly RuntimeV2AcceptanceEvidenceRequirementSlot[];
    })
  | (RuntimeV2EventBase & {
      readonly type: "run.started";
      /** An explicit caller-owned budget, never a default Turn-age limit. */
      readonly lifecycleDeadlineAt?: number;
      readonly run: RuntimeV2RunIdentity;
      readonly phase: Exclude<RuntimeV2Phase, "reviewing" | "completed">;
    })
  | (RuntimeV2EventBase & {
      readonly type: "phase.changed";
      readonly run: RuntimeV2RunIdentity;
      readonly phase: Exclude<RuntimeV2Phase, "completed">;
      readonly reason: string;
    })
  | (RuntimeV2EventBase & {
      readonly type: "observation.recorded";
      readonly modelContent?: string;
      /** The trusted workspace layout probe confirmed Unity sources and a missing project descriptor. */
      readonly unityProjectFragment?: true;
      /** Runtime receipt after validating the admitted draft and its saved bytes. */
      readonly sourcePlanDraft?: import("../planDrafts").PlanDraftRecord;
      readonly run: RuntimeV2RunIdentity;
      readonly evidence: RuntimeV2EvidenceReference;
    })
  | (RuntimeV2EventBase & {
      readonly type: "guidance.admitted";
      readonly run: RuntimeV2RunIdentity;
      readonly text: string;
      readonly sourceReceiptId?: string;
    })
  | (RuntimeV2EventBase & {
      readonly type: "command.scheduled";
      /** Set by the controller only, never by provider tool arguments. */
      readonly requiresDispatchCommit?: true;
      /** Proves the producer durably flushed the pre-dispatch fence before
       * entering the effect port. Older checkpoints carrying only
       * `requiresDispatchCommit` may have buffered the timeline fence in memory
       * and cannot prove non-dispatch on cold recovery. */
      readonly dispatchFenceDurable?: true;
      readonly run: RuntimeV2RunIdentity;
      readonly command: RuntimeV2Command;
    })
  | (RuntimeV2EventBase & {
      readonly type: "command.completed";
      /** Stop may close the foreground shell before its tool receipt arrives. */
      readonly systemPermissionWaitMs?: number;
      readonly run: RuntimeV2RunIdentity;
      readonly idempotencyKey: string;
      readonly status: "succeeded" | "failed" | "canceled";
      /** Immutable snapshot of jobs settled and still running at this join. */
      readonly settledJobIds?: readonly string[];
      readonly remainingActiveJobIds?: readonly string[];
      /** Stable cause for a failed control-plane command. The durable event,
       * rather than transient logs or provider prose, owns bounded recovery
       * decisions across process restarts. */
      readonly failureReasonCode?: string;
      /** Earliest dispatch time for the next model request after a transient failure. */
      readonly providerRetryAt?: number;
    })
  | (RuntimeV2EventBase & {
      readonly type: "provider.responded";
      readonly run: RuntimeV2RunIdentity;
      readonly idempotencyKey: string;
      readonly result: RuntimeV2NormalizedProviderResult;
    })
  | (RuntimeV2EventBase & {
      readonly type: "tool.completed";
      /** Native confirmation of time spent waiting for an OS permission prompt. */
      readonly systemPermissionWaitMs?: number;
      readonly diagnostic?: import("../commandDiagnostics").CommandDiagnostic;
      /** Native content versions before/after the authorized foreground command. */
      readonly commandArtifact?: { readonly path: string; readonly previousVersion: string; readonly version: string };
      /** Previously delivered files whose versions could no longer be confirmed after execution. */
      readonly unconfirmedArtifactTargets?: readonly string[];
      readonly commandObservation?: import("./commandObservation").CommandObservation;
      readonly isolatedTest?: import("../isolatedTest").IsolatedTestReceipt;
      readonly executionContractReceipt?: import("./executionContract").RuntimeV2ExecutionContractReceipt;
      /** Exact bounded model-facing receipt; replay restores the paired transcript. */
      readonly modelContent?: string;
      readonly run: RuntimeV2RunIdentity;
      readonly idempotencyKey: string;
      readonly evidence: readonly RuntimeV2EvidenceReference[];
      readonly status: "succeeded" | "failed" | "blocked";
      readonly effectKind?: RuntimeV2ToolEffectKind;
      readonly operationName?: string;
      readonly skillLoad?: RuntimeV2SkillLoadReceipt;
      readonly mainOperation?: import("../mainOperations").MainOperationReceipt;
      readonly sessionResults?: readonly import("../mainOperations").MainResultReceipt[];
      /** A live request for user input never settles the delegated run. */
      readonly sessionWaits?: readonly import("../mainOperations").MainSessionRun[];
      /** Fingerprint of an attempted command's failure for recovery only. */
      readonly diagnosticVersion?: string;
      readonly editorConsole?: import("./editorConsoleEvidence").RuntimeV2EditorConsoleEvidence;
      /** Actual successful mutation operations determined at the effect boundary.
       * Historical events without this field retain their static-tool fallback. */
      readonly mutationRequests?: readonly {
        readonly target: string;
        readonly operation: "create" | "modify" | "delete";
      }[];
      /** A native observation invalidates stale bytes. It does not grant write credit. */
      readonly observedWorkspaceVersions?: readonly {
        readonly target: string;
        readonly previousVersion: string;
        readonly version: string;
      }[];
      /** Paths whose disk sha256 matched the prior known version after a shell command. */
      readonly verifiedUnchangedWorkspaceVersions?: readonly {
        readonly target: string;
        readonly version: string;
      }[];
      /** Historical absence-only receipts. */
      readonly observedWorkspaceRemovals?: readonly {
        readonly target: string;
        readonly priorMutationVersion: string;
      }[];
      /** A contracted delete confirmed the exact entry was already absent. */
      readonly observedAbsentDeleteTarget?: string;
      /** A replay closes the provider tool pair with an already committed
       * same-version receipt. It is not a new observation or progress
       * boundary and therefore carries no new evidence. */
      readonly receiptOrigin?: "executed" | "replayed";
      readonly presentation?: RuntimeV2ToolPresentation;
      readonly approvedPlanRepair?: import("./unityCompilation").ApprovedPlanExecutionRepair;
      readonly failureKind?:
        | "execution_failed"
        | "not_authorized"
        | "protocol_invalid"
        | "mutation_rejected"
        | "source_mismatch"
        | "target_invalid";
      /** Stable machine-readable cause supplied by the effect boundary.
       * Provider-facing prose is presentation only and must never be parsed
       * to reconstruct recovery authority after checkpoint restore. */
      readonly failureReasonCode?: string;
      /** Only targets that failed source preflight. Never an edit permission. */
      readonly missingSourceTargets?: readonly string[];
    })
  | (RuntimeV2EventBase & {
      readonly type: "validation.completed";
      /** A validator can change files even when its assertions pass. */
      readonly unconfirmedArtifactTargets?: readonly string[];
      readonly systemPermissionWaitMs?: number;
      readonly commandScope?: import("../validationContract").CommandValidationScope;
      /** Observable facts from the successful validator. No image bytes or inferred verdicts. */
      readonly observations?: { readonly postAction?: true; readonly rendered?: true; readonly captured?: true;
        readonly imageReview?: import("./imageAcceptance").ImageReviewReceipt };
      readonly diagnostic?: import("../commandDiagnostics").CommandDiagnostic;
      readonly modelContent?: string;
      readonly run: RuntimeV2RunIdentity;
      readonly idempotencyKey: string;
      readonly evidence: readonly RuntimeV2EvidenceReference[];
      readonly passed: boolean;
      readonly presentation?: RuntimeV2ToolPresentation;
      /** Transport settlement referencing a matching earlier pass. No new execution or evidence. */
      readonly reusedValidationEventId?: string;
      readonly approvedPlanRepair?: import("./unityCompilation").ApprovedPlanExecutionRepair;
      /** Exact authority and criterion linkage used when this validation was
       * admitted. A receipt without it cannot prove Execute completion. */
      readonly authority?: RuntimeV2ExecutionValidationAuthority;
      readonly postPlayModeConsole?: import("./editorConsoleEvidence").RuntimeV2PipelineConsoleSample;
      /** Exact mutation boundary observed by the validator. Any later
       * mutation makes this receipt stale. */
      readonly mutationBoundarySequence?: number;
      readonly validatedMutationVersions?:
        readonly RuntimeV2ValidatedMutationVersion[];
      /** A protocol or authority rejection asks for a corrected validation
       * call in the same phase. Only a real execution/assertion failure
       * justifies returning to source modification. */
      readonly failureKind?:
        | "assertion_failed"
        | "execution_failed"
        | "not_executed"
        | "not_authorized"
        | "protocol_invalid";
      /** Durable boundary cause; not_executed closes a tool pair without
       * creating validation evidence, a pass, or a failed-check frontier. */
      readonly failureReasonCode?: string;
    })
  | (RuntimeV2EventBase & {
      readonly type: "work_plan.sealed";
      readonly run: RuntimeV2RunIdentity;
      readonly workPlan: RuntimeV2WorkPlanReference;
      readonly sealedPlan: SealedWorkPlanV1;
      readonly reviewCommit: RuntimeV2PlanReviewCommit;
      readonly continuation?: RuntimeV2PlanContinuation;
    })
  | (RuntimeV2EventBase & {
      readonly type: "work_plan.approved";
      readonly run: RuntimeV2RunIdentity;
      readonly workPlan: RuntimeV2WorkPlanReference;
      readonly continuationApprovalId?: string;
    })
  | (RuntimeV2EventBase & {
      readonly type: "work_plan.invalidated";
      readonly run: RuntimeV2RunIdentity;
      readonly workPlan: RuntimeV2WorkPlanReference;
      readonly reason: string;
    })
  | (RuntimeV2EventBase & {
      readonly type: "recovery.recorded";
      readonly run: RuntimeV2RunIdentity;
      readonly scope: RuntimeV2RecoveryScope;
      readonly fingerprint: string;
    })
  | (RuntimeV2EventBase & {
      readonly type: "recovery.exhausted";
      readonly run: RuntimeV2RunIdentity;
      readonly scope: RuntimeV2RecoveryScope;
      readonly fingerprint: string;
      readonly reason: string;
    })
  | (RuntimeV2EventBase & {
      readonly type: "soft_signal.observed";
      readonly run: RuntimeV2RunIdentity;
      readonly signal:
        | "no_tool_call"
        | "empty_response"
        | "repeat"
        | "context_pressure"
        | "iteration_limit"
        | "protocol_drift"
        | "repeated_action";
    })
  | (RuntimeV2EventBase & {
      readonly type: "subagents.scheduled";
      readonly run: RuntimeV2RunIdentity;
      readonly maxActiveSubagents: number;
      readonly jobs: readonly RuntimeV2SubagentJob[];
    })
  | (RuntimeV2EventBase & {
      readonly type: "subagent.telemetry";
      readonly run: RuntimeV2RunIdentity;
      readonly telemetry: RuntimeV2SubagentTelemetry;
    })
  | (RuntimeV2EventBase & {
      readonly type: "subagent.completed";
      readonly run: RuntimeV2RunIdentity;
      readonly jobId: string;
      readonly status: Extract<
        RuntimeV2SubagentStatus,
        "completed" | "degraded" | "failed" | "canceled"
      >;
      readonly summary: string;
      readonly resourceInterruption?: "memory" | "provider_capacity";
      readonly resourceInterruptionReason?: RuntimeV2SubagentResourceReason;
      /** Parent evidence available to a review child. It is not appended to
       * the aggregate again and cannot be counted as child-produced evidence. */
      readonly inheritedEvidence?:
        readonly RuntimeV2EvidenceReference[];
      readonly evidence: readonly RuntimeV2EvidenceReference[];
      readonly report?: RuntimeV2SubagentReportV1;
    })
  | (RuntimeV2EventBase & {
      readonly type: "subagent.handoff_delivered";
      /** Parent Run that received the child result. */
      readonly run: RuntimeV2RunIdentity;
      readonly jobId: string;
      readonly contextEntryId: string;
      readonly evidenceIds: readonly string[];
      /** Present only when this delivery offered scoped short finding references. */
      readonly citationPrefix?: string;
    })
  | (RuntimeV2EventBase & {
      readonly type: "subagent.handoff_applied";
      /** Parent Run that explicitly used child evidence. */
      readonly run: RuntimeV2RunIdentity;
      readonly jobId: string;
      readonly evidenceIds: readonly string[];
      /** Newly cited report findings. Several can share the same evidence. */
      readonly findingRefs?: readonly string[];
      readonly sourceEventId: string;
      readonly source:
        RuntimeV2SubagentHandoffApplicationSource;
    })
  | (RuntimeV2EventBase & {
      readonly type: "projection.published";
      /** Explicit pre-dispatch fact sharing the timeline's existing CAS.
       * Rendering, timestamps and timeline text carry no dispatch authority. */
      readonly dispatchCommandKey?: string;
      readonly run: RuntimeV2RunIdentity;
      readonly audience: RuntimeV2ProjectionAudience;
      readonly projectionId: string;
      readonly projection: RuntimeV2Projection;
    })
  | (RuntimeV2EventBase & {
      readonly type: "run.aborted";
      readonly run: RuntimeV2RunIdentity;
      readonly reason: string;
    })
  | (RuntimeV2EventBase & {
      readonly type: "run.completed";
      readonly finalProjection?: import("./contracts").RuntimeV2Projection;
      readonly run: RuntimeV2RunIdentity;
      readonly outcome: RuntimeV2TerminalOutcome;
    })
  | (RuntimeV2EventBase & {
      readonly type: "turn.completed";
      readonly turn: RuntimeV2TurnIdentity;
      readonly runId: string;
      readonly outcome: RuntimeV2TerminalOutcome;
    });

/**
 * External effects return semantic event fields only.  The controller owns
 * ledger metadata, so a late provider or tool callback can never publish a
 * stale sequence number or event identity.
 */
export type RuntimeV2EventDraft = RuntimeV2Event extends infer Event
  ? Event extends RuntimeV2Event
    ? Omit<Event, keyof RuntimeV2EventBase>
    : never
  : never;

export function isRuntimeV2TerminalEvent(event: RuntimeV2Event): boolean {
  return event.type === "run.completed" || event.type === "turn.completed";
}

export function isRuntimeV2TerminalResultKind(value: unknown): value is RuntimeV2ResultKind {
  return value === "success" || value === "partial" || value === "blocked" || value === "error" || value === "canceled";
}
