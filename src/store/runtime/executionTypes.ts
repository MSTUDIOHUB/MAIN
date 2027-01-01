import type { AgentMessage } from "../../lib/agentMessages";
import type { ToolDefinition } from "../../lib/toolSchemas";
import type {
  McpRoutingConfig,
  ToolCapabilityRegistry,
  ToolPermissionPolicy,
} from "../../lib/toolCapabilities";
import type { ToolCatalog } from "../../lib/toolCatalog";
import {
  type ProviderLaneProfileV1,
  type RuntimeV2TransportVariant,
  type RuntimeV2NormalizedProviderResult,
  type RuntimeV2SubagentJob,
  type RuntimeV2SubagentReportV1,
  type RuntimeV2SubagentResourceReason,
  type RuntimeV2EvidenceReference,
} from "../../lib/runtime";
import type { RuntimeV2SubmissionContext } from "./submissionContext";

export type StoreGet = () => any;
export type StoreSet = (patchOrUpdater: any) => void;

export interface RuntimeV2McpServerIdentity {
  readonly name: string;
  readonly type: import("../../lib/mcpClient").MCPServer["type"];
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
}

export interface RuntimeV2ExecutionAuthorization {
  readonly toolDefinitions: readonly ToolDefinition[];
  readonly toolCatalog: ToolCatalog;
  readonly capabilityRegistry: ToolCapabilityRegistry;
  readonly policy: ToolPermissionPolicy;
  /** Deterministic MCP schema-budget policy captured with the Turn catalog. */
  readonly mcpRouting: McpRoutingConfig;
  readonly initialMcpServersByUrl?: ReadonlyMap<string, RuntimeV2McpServerIdentity>;
  readonly initialStoreMcpServersByUrl?: ReadonlyMap<string, RuntimeV2McpServerIdentity>;
  readonly hasWorkspaceMcpSnapshot?: boolean;
}

export interface RuntimeV2ChildResult {
  readonly reasonCode?: "output_truncated" | "reasoning_timeout" | "reasoning_repetition";
  readonly resourceInterruption?: "memory" | "provider_capacity";
  readonly resourceInterruptionReason?: RuntimeV2SubagentResourceReason;
  readonly job: RuntimeV2SubagentJob;
  readonly status: "completed" | "degraded" | "failed" | "canceled";
  readonly summary: string;
  readonly report: RuntimeV2SubagentReportV1 | null;
  /** Versioned parent evidence delivered to a review child. This remains
   * provenance-only and is never counted as evidence produced by the child. */
  readonly inheritedEvidence: readonly RuntimeV2EvidenceReference[];
  readonly evidence: readonly RuntimeV2EvidenceReference[];
  /** Process-local child-authored mutation transaction. It has no workspace
   * effect until the parent scheduler joins the child, revalidates its base
   * versions, and commits it through the parent Turn authority. */
  readonly stagedMutations?: readonly RuntimeV2StagedChildMutation[];
}

export interface RuntimeV2StagedChildMutation {
  readonly schemaVersion: "runtime-v2-staged-child-mutation.v1";
  readonly id: string;
  readonly evidenceId: string;
  readonly toolName:
    | "replace_in_file"
    | "write_file"
    | "apply_patch"
    | "delete_workspace_path";
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly targets: readonly string[];
  readonly baseVersions: Readonly<Record<string, string | null>>;
}

export interface RuntimeV2MaterializedSourceWindow {
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
}

export interface RuntimeV2MaterializedSourceCoverage {
  readonly target: string;
  readonly version: string;
  readonly totalLines: number;
  readonly windows: readonly RuntimeV2MaterializedSourceWindow[];
  readonly complete: boolean;
}

/** Derived visibility only: exact guidance windows in the latest outbound
 * request. No body, checkpoint memory, source lease or tool authority. */
export type RuntimeV2MaterializedSkillGuidanceWindow = Pick<
  import("./executionProviderSkillTranscript").RuntimeV2TranscriptSkillGuidanceWindow,
  "documentKey" | "version" | "returnedRange" | "readTarget"
>;

export type RuntimeV2ProviderActionWindow =
  | "corrective_source"
  | "corrective_mutation"
  | "validation_handoff"
  | "closed_recovery";

export interface RuntimeV2LiveExecutionState {
  /** Keep dispatched actions on their parent decision's budget, even if a
   * concurrent child starts a new decision with a larger context. */
  parentDecisionBudget?: import("../../lib/runtimeContextBudget").RuntimeContextBudget | null;
  unityGameViewCapture?: import("./executionUnityGameView").RuntimeV2UnityGameViewCapture;
  unityGameViewImageRejected?: true;
  validationVisualCapture?: import("./executionValidationVisual").RuntimeV2ValidationVisualCapture;
  // Only the last successful workspace inspection, scoped to this live run.
  // Chat previews can replace the review image without replacing its inputs.
  inspectedImageInputs?: {
    run: import("../../lib/runtime/contracts").RuntimeV2Command["run"];
    sources: ReadonlyMap<string, string>;
  };
  validationVisualImageRejected?: true;
  /** Digest + owner + endpoint -> accepted model request. Never checkpoint pixels or delivery state. */
  deliveredValidationImages?: Map<string, string>;
  /** Process-local bounded projection queue so multi-frame runs display every
   * captured screenshot in UI without stacking images into model context. */
  pendingValidationVisualProjections?: import("./executionValidationVisual").RuntimeV2ValidationVisualCapture[];
  /** Tracks last captured file mtime per workspace-relative path to avoid
   * re-projecting the same screenshot from follow-up listing commands. */
  capturedVisualFileMtimes?: Map<string, number>;
  latestProviderRequestCharacterPages?: ReadonlySet<string>;
  latestProviderRequestRejectedIdentities?: ReadonlySet<string>;
  readonly messages: AgentMessage[];
  readonly childRuns: Map<string, Promise<RuntimeV2ChildResult>>;
  readonly childAbortControllers: Map<string, AbortController>;
  /** Presentation-only disposers retained until parent join or runner exit. */
  readonly childProgress: Map<string, () => void>;
  readonly childTelemetry: Map<string, { firstTokenAt: number | null; closedAt: number | null; dependencyRequired?: true }>;
  /** Exclusive path ownership held by active implement children. The child
   * stages against these paths; parent and sibling writes are rejected until
   * join commits or discards the transaction. */
  readonly childWriteScopes: Map<string, readonly string[]>;
  readonly coveredReadToolResults: Map<string, string | null>;
  readonly parallelReadCountByToolCallId: Map<string, number>;
  readonly activeCommandJobs?: Map<string, { readonly command: string; readonly startedAt: number }>;
  /** Dynamic mid-turn tools already admitted into the wire schema for this run;
   * kept monotonically appended at the tail so tool indices never shift mid-turn. */
  readonly admittedDynamicToolNames?: Set<string>;
  /** Exact source that survived final request bounding for the most recent
   * provider attempt. It is process-local and is never checkpoint authority. */
  latestProviderRequestSourceCoverage:
    readonly RuntimeV2MaterializedSourceCoverage[];
  latestProviderRequestSkillGuidanceWindows:
    readonly RuntimeV2MaterializedSkillGuidanceWindow[];
  /** Process-local decoding pressure for the next provider request. This
   * narrows only the advertised next-action catalog after a causally closed
   * no-effect loop; durable authorization and the full post-mutation surface
   * remain unchanged. */
  latestProviderActionWindow: RuntimeV2ProviderActionWindow | null;
  /** A finite validator recovered from the model's latest rejected shell
   * wrapper. The next native run_command schema advertises this exact command
   * so a smaller local model can correct its arguments instead of replaying
   * cd/pipeline/echo decorations forever. It is cleared by the next committed
   * mutation or executed validation. */
  correctiveValidationCommand: string | null;
  /** Request-scoped source authority copied only onto mutation calls returned
   * by that exact provider request. */
  readonly mutationSourceCoverageByToolCallId: Map<
    string,
    readonly RuntimeV2MaterializedSourceCoverage[]
  >;
  evidenceCounter: number;
  latestProviderResult: RuntimeV2NormalizedProviderResult | null;
  latestVisibleText: string;
  /** Provider-private reasoning continuity for one native tool turn. This is
   * process-local, never projected, logged, or checkpointed. */
  latestProviderAssistantReasoning: {
    readonly content: string;
    readonly field: "reasoning_content" | "reasoning";
  } | null;
  /** Request-adapter decoding preference for this action scope only. */
  actionReasoningScope?: string;
  /** Sticky compaction decisions for read-only/analyze transcripts to preserve KV prefix cache. */
  readOnlyCompaction?: import("./readOnlyHistory").ReadOnlyHistoryCompactionState;
  /** Sticky compaction snapshot for execute/validate/conclude transcripts to preserve KV prefix cache. */
  executeCompaction?: import("./executionProviderDecisionView").ExecuteHistoryCompactionState;
  /** A different owner, action phase, model, guidance or protocol starts
   * fresh. Never record endpoint identity in durable events. */
  reasoningObservationScope?: string;
  reasoningCost?: import("./executionReasoningCost").ReasoningCost;
  reasoningSample?: import("./executionReasoningCost").ReasoningSample;
  /** Process-local exponential moving average of observed local decode speed (tokens/s). */
  observedLocalDecodeTokensPerSec?: number;
  /** Consecutive reasoning-only output truncations in this scope. */
  consecutiveReasoningTruncations: number;
  /** Run-scoped adaptive reasoning effort memory across steps. */
  runReasoningTimeoutCount: number;
  runReasoningCleanStreak: number;
  runLengthTruncationCount: number;
  lastPartialLengthTruncation?: {
    readonly outputTokens: number | null;
    readonly toolNames: readonly string[];
  } | null;
  adaptiveLocalReasoningEffort?: import("../../lib/cloudProtocol").LocalReasoningEffort;
  /** Latest non-empty tool schema array sent during execute/validate so
   * execute `mode: "conclude"` can keep the wire tool prefix stable for KV
   * cache reuse while still logically closing tools. */
  lastExecutedProviderTools?: readonly ToolDefinition[];
  /** Process-local truth used only if persisting the mutation completion
   * itself fails. The normal completion event remains the durable authority. */
  hasExecutedMutationEffect: boolean;
  providerLaneProfile: ProviderLaneProfileV1 | null;
  /** Run-local observations of transports that actually returned at least
   * one structured call. A later no-call response is semantic drift, not a
   * reason to renegotiate an already proven wire format. */
  readonly provenStructuredToolTransports: Set<RuntimeV2TransportVariant>;
  authorization: RuntimeV2ExecutionAuthorization | null;
  /** Presentation only. Search eligibility is derived from current permissions. */
  advertisedToolNames?: ReadonlySet<string>;
  workspaceMcpOverride?: import("../../lib/workspaceMcp").WorkspaceMcpSnapshot;
  /** A user-denied exact permission request is a lifecycle boundary, not a
   * provider/tool error. The owning runner consumes this fact into one
   * canonical blocked terminal without exposing transport diagnostics. */
  permissionRejection: {
    readonly reason: string;
    readonly finalMarkdown: string;
    readonly continuationDriftTargets?: readonly string[];
  } | null;
}

export interface RuntimeV2ExecutionPortsInput {
  /** Call-local, never persisted. Only used for the unsent suffix of a read batch. */
  readonly pendingReadHistory?: Array<() => void>;
  readonly recordUserWait?: (commandKey: string, requestId: string, waiting: boolean) => Promise<void>;
  readonly get: StoreGet;
  readonly set?: StoreSet;
  readonly context: RuntimeV2SubmissionContext;
  readonly live: RuntimeV2LiveExecutionState;
  readonly nextId: (scope: string) => string;
  readonly now: () => number;
  /** Optional caller-owned hard boundary. Ordinary Execute leaves it unset. */
  readonly lifecycleDeadlineAt?: number;
  readonly planningReview?: {
    readonly revisionTargetPaths?: readonly string[];
    readonly planningHasExecutableChoice: boolean;
  };
  readonly logStoreEvent: (event: string, data?: Record<string, unknown>) => void;
}

export function createRuntimeV2LiveExecutionState(): RuntimeV2LiveExecutionState {
  return {
    messages: [],
    childRuns: new Map(),
    childAbortControllers: new Map(),
    childProgress: new Map(),
    childTelemetry: new Map(),
    childWriteScopes: new Map(),
    coveredReadToolResults: new Map(),
    parallelReadCountByToolCallId: new Map(),
    activeCommandJobs: new Map(),
    admittedDynamicToolNames: new Set(),
    latestProviderRequestSourceCoverage: [],
    latestProviderRequestSkillGuidanceWindows: [],
    latestProviderActionWindow: null,
    correctiveValidationCommand: null,
    mutationSourceCoverageByToolCallId: new Map(),
    evidenceCounter: 0,
    latestProviderResult: null,
    latestVisibleText: "",
    latestProviderAssistantReasoning: null,
    consecutiveReasoningTruncations: 0,
    runReasoningTimeoutCount: 0,
    runReasoningCleanStreak: 0,
    runLengthTruncationCount: 0,
    lastPartialLengthTruncation: null,
    hasExecutedMutationEffect: false,
    providerLaneProfile: null,
    provenStructuredToolTransports: new Set(),
    authorization: null,
    permissionRejection: null,
  };
}
