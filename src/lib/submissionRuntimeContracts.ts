import type { AttachedFile } from "./attachments";
import type { SkillCatalogSnapshot } from "./agentSkills";
import type { PlanExecutionRunProvenance } from "./planExecutionProvenance";
import type { ProjectBaselineContext } from "./projectBaseline";
import type { FeishuRemoteContext } from "./remoteContextTypes";
import type { CommandDirective, ResolvedRunIntent } from "./runIntent";
import type { PlanApprovalHandoff, ProviderCompatibilityRuntimeLaneState } from "./sessionTypes";
import type { TaskBlock } from "./taskTypes";
import type { TurnInputContextSignals } from "./turnIntake";
import type { DurableTurnContext } from "./workflowModels";
type SubmissionStoreState = any;

/** Process-local handoff from the semantic request to the admitted Chat Run. */
export interface RuntimeV2PreparedChatAnswer {
  read(input: {
    readonly signal: AbortSignal;
    readonly onText: (delta: string) => void;
  }): Promise<{
    readonly visibleText: string;
    readonly usage?: Readonly<Record<string, number>>;
  } | null>;
  dispose?(): void;
}

/** Native source proposals from a validated semantic request. The admitted
 * Analyze Run still owns argument checks and authorization. */
export interface RuntimeV2PreparedWorkspaceRead {
  readonly toolCalls: readonly import("./streaming").StreamedToolCall[];
  readonly usage?: Readonly<Record<string, number>>;
}

export interface SubmissionRuntimeStorePorts {
  sanitizeTaskBlocksForPersist: (blocks: TaskBlock[]) => TaskBlock[];
  sanitizeAgentMessagesForPersist: (messages: any[]) => any[];
  buildSessionRuntimeSnapshot: (state: Record<string, unknown>) => unknown;
  normalizeProviderCompatibilityByRuntimeKey: (value: unknown) => Record<string, ProviderCompatibilityRuntimeLaneState>;
  compactCompletedTurnAgentMessages: (params: {
    agentMessages: any[];
    turnStartIndex: number;
    turnSummary: string;
    turnBlocks: TaskBlock[];
    durableContext?: DurableTurnContext | null;
    language: "zh" | "en";
  }) => any[];
  normalizeQueuedUserMessage: (value: unknown) => any | null;
  getSessionRevisionToken: () => unknown;
  publishOwnerScopedRuntimeProjection: (input: {
    projectedState: SubmissionStoreState;
    durableState?: SubmissionStoreState;
    scopeKey: string;
    sessionId: number | string | null | undefined;
    expectedRevisionToken: unknown;
    beforePublish?: () => void;
  }) => {
    published: boolean;
    disposition: "published" | "revision_conflict" | "ownership_lost" | "durable_session_missing";
  };
  startApprovedPlanExecutionInCurrentTurn: (input: {
    get: () => SubmissionStoreState;
    setActiveState: (patch: Record<string, unknown>) => void;
    planTurnId: string;
    handoff: PlanApprovalHandoff;
    sessionKey: string;
    source: "workflow_fallback";
  }) => void;
  persistSessionRecord: (
    workspace: string,
    session: unknown,
    options?: import("./projectSessionMutationCoordinator").ProjectSessionSaveOptions,
  ) => Promise<unknown>;
  logStoreEvent: (event: string, data?: Record<string, unknown>) => void;
}

export interface SubmissionRuntimeContext {
  // Constants & Parameters
  turnId: string;
  uiDisplayTurnId: string;
  runWorkspace: string | undefined;
  runSessionKey: string;
  runSessionEpoch?: string;
  runSessionId: number | null | undefined;
  runScopeKey: string;
  phaseLanguage: "zh" | "en";
  effectiveRunIntent: ResolvedRunIntent;
  runtimeRunIntent: ResolvedRunIntent;
  capabilityRestrictions?: readonly import("./turnCapabilities").TurnCapability[];
  approvalRequiredCapabilities?: readonly import("./turnCapabilities").TurnCapability[];
  requiredCapabilities?: readonly import("./turnCapabilities").TurnCapability[];
  restoredReadOnlyStrategy?: "chat" | "analyze";
  sourceInvestigationTurnId?: string;
  preparedChatAnswer?: RuntimeV2PreparedChatAnswer;
  preparedWorkspaceRead?: RuntimeV2PreparedWorkspaceRead;
  semanticWorkType?: import("./runIntent").SemanticTaskIntent["workType"];
  intentClarification?: import("./turnClarification").TurnClarification;


  effectiveCommandDirective: CommandDirective | null;
  options: any; // sendMessage options
  attachedFilesSnapshot: Array<AttachedFile | string>;
  mentionSnapshot: string[];
  remoteFeishu: FeishuRemoteContext | undefined;
  workspaceTree: string | null;
  /** Exact live workspace instructions captured before Run admission.
   * Conversation summaries and legacy session memory never populate it. */
  workspaceInstructionContext?: string;
  planPurpose?: "plan" | "rules";
  planInterviewMode?: import("./grillMe").PlanInterviewMode;
  allowVoluntaryPlanQuestions?: boolean;
  sourcePlanDraft?: import("./planDrafts").PlanDraftRecord;
  approvedPlanContinuation?: import("./runtime-v2/contracts").ApprovedWorkPlanContinuationReference;
  knowledgeReferences?: readonly import("./knowledgeReferences").KnowledgeReference[];
  knowledgeContext?: import("./knowledgeReferences").KnowledgeContextPacket;
  /** Rebuildable workspace facts captured once for this Run. */
  projectBaselineContext?: ProjectBaselineContext | null;
  /** Exact Skill catalog frozen at Turn admission. Full bodies remain outside
   * provider context until explicit activation or load_skill. */
  skillCatalog?: SkillCatalogSnapshot | null;
  workspaceMcpSnapshot?: import("./workspaceMcp").WorkspaceMcpSnapshot | null;
  networkRead?: import("./networkRead").NetworkReadPolicy;
  abortCtrl: AbortController;
  timerInterval: any;
  sendStartedAt: number;
  harnessRunId: string;
  /** Immutable Plan attempt captured when this Harness Run crossed admission. */
  planExecution: PlanExecutionRunProvenance | null;
  /** Typed first-admission payload metadata. Raw image data stays in transport. */
  turnInputContextSignals: TurnInputContextSignals;
  streamBuffer: any; // StreamingCadenceBuffer
  thinkingInterceptor: any; // StreamingThinkingInterceptor
  turnAgentMessagesStart: number;
  getElapsedSeconds: () => number;

  // Mutable Stream Execution State
  agentBlockIdsCreatedThisRun: Set<number>;
  firstStreamTokenAt: number | null;
  streamTokenCount: number;
  streamTextChars: number;
  iterationStreamTokenCount: number;
  iterationStreamTextChars: number;
  runStreamTokenCount: number;
  runStreamTextChars: number;
  noFirstTokenNoticeTimer: any;
  currentStreamingBlockId: number | null;
  currentThoughtBlockId: number | null;
  thoughtStartTime: number | null;
  streamingAssistantDisplayBuffer: string;
  executionEvidenceDraftHeld: boolean;
  executionEvidenceDraftBuffer: string;
  understandingProgressBlockId: number | null;
  understandingProgressClosed: boolean;

  // Constants
  PLAN_EXECUTION_PROGRESS_DEFAULT_MAX_ITERATIONS: number;
  PROVIDER_COMPATIBILITY_FORCE_XML_TTL_MS: number;
  PROVIDER_COMPATIBILITY_NATIVE_RECOVERY_SUCCESS_STREAK: number;
}
