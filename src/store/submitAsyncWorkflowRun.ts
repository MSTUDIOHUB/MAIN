import { normalizeAttachedFile, type AttachedFile } from "../lib/attachments";
import { duringDevelopmentRun } from "../lib/developmentRunActivity";
import { isCanvasFileReference, isCanvasFileReferenceForWorkspace } from "../lib/canvasFileReference";
import { computeContextBudgets } from "../lib/contextTrim";
import { isPlanInterviewMode, parseGrillMeCommand, requestsExplicitPlanInterview } from "../lib/grillMe";
import { appendProjectSessionCheckpointEvent, getChatTempRoot, saveProjectSession } from "../lib/ipc";
import { withSubmitSessionAppendOwner, withSubmitSessionPersistenceOwner } from "./persistSubmitRuntimeProjection";
import { getRunContinuity, rememberRunContinuity } from "./runtime/runContinuityCache";
import {
  getHarnessActionRunId,
  isExactHarnessRunGeneration,
  type HarnessRunMarker,
  type HarnessRunOwner,
} from "../lib/harnessCrashTelemetry";
import type { MainModeKey } from "../lib/mainModes";
import { resolveRuntimeV2VisibleRunnerKind } from "../lib/runtimeEngineSelection";
import { hasExplicitSkillInvocation } from "../lib/agentSkills";
import { excerptInvestigationFindings } from "../lib/runIntent";
import type {
  CommandDirective,
  LegacyWorkflowMode,
  ResolvedRunIntent,
} from "../lib/runIntent";
import type { AgentMessage } from "../lib/agentMessages";
import type {
  SubmissionRuntimeStorePorts,
} from "../lib/submissionRuntimeContracts";
import type { RuntimeRunSettlement } from "../lib/runtimeRunSettlement";
import type { TaskBlock } from "../lib/taskTypes";
import { stripAssistantPublicProgress } from "../lib/assistantPublicProgress";
import type {
  ConversationTurn,
  PendingOperationProposal,
  PlanArtifact,
  PlanStage,
} from "../lib/workflowModels";
import type { TurnInputContextSignals } from "../lib/turnIntake";
import {
  renderResolvedInstructionContext,
  type ResolvedInstructionSet,
} from "../lib/instructions";
import type { ProjectBaselineContext } from "../lib/projectBaseline";
import {
  buildSubmitAttachmentContext,
  type SubmitAttachmentContextInput,
} from "./submitAttachmentContext";
import { buildSubmitPromptContext } from "./submitPromptContext";
import { unityEditorPreference } from "./runtime/submissionContext";
import { resolveRuntimeV2SessionEpoch } from "./runtime/sessionIdentity";
import { normalizeRuntimeV2Checkpoint } from "../lib/runtime/checkpoint";
import { resolveBoundPlanDraftCheckpoint } from "./runtime/planDraftSource";
import { hasExecutablePlanChoice } from "./runtime/planQuestionTool";
import { resolveApprovedWorkPlanContinuation } from "./runtime/approvedPlanContinuation";
import {
  inferExplicitWorkspaceReadGuardsFromText,
  normalizeTurnApprovalCapabilities,
  normalizeTurnCapabilityRestrictions,
} from "../lib/turnCapabilities";
import {
  createSubmitHarnessRunId,
  startSubmitRunLease,
  type StartSubmitRunLeaseInput,
} from "./submitRunLease";
import {
  createSubmitRuntimeContext,
  type CreateSubmitRuntimeContextInput,
} from "./submitRuntimeContext";
import {
  startSubmitStreamingUi,
  type StartSubmitStreamingUiInput,
} from "./submitStreamingUi";
import {
  runSubmitRuntime,
  type RunSubmitRuntimeInput,
} from "./submitRuntimeRunner";
import {
  appendRuntimeEvent,
  appendRuntimeEventWithResult,
  isRunBoundaryEvent,
  isRunTerminalEvent,
  isTerminalTurnEvent,
  withEventSchema,
} from "../lib/turnEvents";
import {
  buildPlanApprovalIdentity,
  buildPlanExecutionInstructionHash,
} from "../lib/planApprovalIdentity";
import {
  isPlanApprovalLeaseBoundToState,
  isPlanLifecycleExecutionAuthorizedForRun,
  reducePlanLifecycle,
  type PlanLifecycleState,
} from "../lib/planLifecycle";
import { releasePlanExecutionDispatch } from "../lib/planExecutionDispatchClaim";
import { GLOBAL_CHAT_KEY, resolveGlobalChatSessionKey, type PlanApprovalHandoff } from "../lib/sessionTypes";
import {
  capturePlanExecutionRunProvenance,
  type PlanExecutionRunProvenance,
} from "../lib/planExecutionProvenance";

type SubmitAsyncWorkflowSet = (patchOrUpdater: any) => void;

export interface SubmitAsyncWorkflowRunState {
  fullAccess?: boolean;
  isPlanApproved: boolean;
  planStage: PlanStage;
  planArtifacts: PlanArtifact[];
  planLifecycle: PlanLifecycleState;
  planApprovalChoice?: string | null;
  showPlanPanel?: boolean;
  rightPanelTab?: string;
  pendingPlanApprovalHandoff?: PlanApprovalHandoff | null;
  planApprovalExecutionStartedForTurnId?: string | null;
  currentTurnExecutionConsent?: { turnId: string | null; granted: boolean };
  agentMessages: AgentMessage[];
  conversationTurns: ConversationTurn[];
  harnessRunMarker?: HarnessRunMarker | null;
  taskFlow: TaskBlock[];
  runtimeEvents: ReturnType<typeof withEventSchema>[];
  activeActionRequest?: {
    requestId?: string;
    sessionKey: string;
    turnId: string;
    runId: string;
    kind?: string;
    status?: string;
  } | null;
  agentStatus?: "idle" | "running" | "pending_review" | "error";
  isGenerating?: boolean;
  abortController?: AbortController | null;
  config: {
    sessionRecordingEnabled?: boolean;
    reasoningDisplay?: string;
    activeProfile?: string;
    local?: { contextLimit?: number };
  };
  resolvedInstructionSet?: ResolvedInstructionSet | null;
  runtimeV2Checkpoints?: unknown;

}

export interface SubmitAsyncWorkflowElapsedTimer {
  timerInterval: unknown;
  getElapsedSeconds: () => number;
  dispose: () => void;
}

export interface SubmitAsyncWorkflowRunPhaseRunners<
  TAbortController extends AbortController,
> {
  buildAttachmentContext?: typeof buildSubmitAttachmentContext;
  buildPromptContext?: typeof buildSubmitPromptContext;
  startRunLease?: typeof startSubmitRunLease<TAbortController>;
  createRuntimeContext?: typeof createSubmitRuntimeContext;
  startStreamingUi?: typeof startSubmitStreamingUi;
  runRuntime?: typeof runSubmitRuntime;
}

export interface StartSubmitAsyncWorkflowRunInput<
  TState extends SubmitAsyncWorkflowRunState,
  TAbortController extends AbortController,
> extends Omit<SubmissionRuntimeStorePorts, "persistSessionRecord"> {
  text: string;
  turnId: string;
  uiDisplayTurnId: string;
  currentImages: string[];
  mentionSnapshot: string[];
  attachedFilesSnapshot: Array<AttachedFile | string>;
  preserveComposerDraft?: boolean;
  runSessionKey: string;
  runWorkspace: string;
  runSessionId: number | null | undefined;
  runScopeKey: string;
  currentMainModeKey: MainModeKey;
  preferredLanguage: "zh" | "en";
  effectiveRunIntent: ResolvedRunIntent;
  semanticIntent?: import("../lib/runIntent").SemanticTaskIntent;
  inheritedRestrictions?: readonly import("../lib/turnCapabilities").TurnCapability[];
  inheritedApprovals?: readonly import("../lib/turnCapabilities").TurnCapability[];
  preparedChatAnswer?: import("../lib/submissionRuntimeContracts").RuntimeV2PreparedChatAnswer;
  preparedWorkspaceRead?: import("../lib/submissionRuntimeContracts").RuntimeV2PreparedWorkspaceRead;
  sourceInvestigationTurnId?: string;
  runtimeRunIntent: ResolvedRunIntent;


  effectiveWorkflowMode: LegacyWorkflowMode;
  effectiveCommandDirective: CommandDirective | null;
  effectiveIntentSummary: string;
  preservePlanState: boolean;
  shouldContinuePlanIntent: boolean;
  shouldContinuePreviousTurnIntent: boolean;
  shouldExecuteOnceFromReplyOption: boolean;
  currentTurn: ConversationTurn | null;
  previousTurnContinuationTarget: ConversationTurn | null;
  existingTurn: ConversationTurn | null;
  selectedChoiceText: string;

  parentRunIdOverride?: string;
  runIdOverride?: string;
  planExecutionLeaseId?: string;
  planExecutionInstructionHash?: string;
  requiresPlanExecutionAdmission?: boolean;
  turnInputContextSignals: TurnInputContextSignals;
  options: unknown;
  isHidden: boolean;
  createVisibleTurnForHiddenMessage: boolean;
  nextTaskId: () => number;
  sessionGet: () => TState;
  sessionSet: SubmitAsyncWorkflowSet;
  getSessionRuntimeOwnerToken: () => object;
  hasSessionRuntimeOwnership: (expectedOwnerToken?: object) => boolean;
  getSessionRevisionToken: () => unknown;
  elapsedTimer: SubmitAsyncWorkflowElapsedTimer;
  markUserContextItemFailed: SubmitAttachmentContextInput["markUserContextItemFailed"];
  ingestAttachmentFile: SubmitAttachmentContextInput["ingestAttachmentFile"];
  readFile: SubmitAttachmentContextInput["readFile"];
  readFileWindow?: SubmitAttachmentContextInput["readFileWindow"];
  readDocument: SubmitAttachmentContextInput["readDocument"];
  analyzeTabularDocument: SubmitAttachmentContextInput["analyzeTabularDocument"];
  createAbortController: () => TAbortController;
  getCurrentHarnessInstanceId: () => string;
  readHarnessRunMarker: () => HarnessRunMarker | null;
  acquireHarnessRunMarker: (
    marker: HarnessRunMarker,
    expectedCurrent: HarnessRunMarker | null,
  ) => HarnessRunMarker | null;
  persistHarnessRunMarkerIfOwned: (
    marker: HarnessRunMarker,
    owner: HarnessRunOwner,
  ) => HarnessRunMarker | null;
  getWorkspaceTree: (workspace: string) => Promise<string>;
  /**
   * Loads the exact live project rules for this Run's immutable workspace.
   * The returned snapshot belongs to the Run and is independent of the live UI
   * workspace projection.
   */
  refreshWorkspaceContext?: (
    workspace: string,
    userPrompt?: string,
  ) => Promise<ResolvedInstructionSet | null>;
  /** Preferred composite admission owner. Its implementation must share a
   * read-through snapshot between instructions and baseline anchors. */
  refreshWorkspaceAdmission?: (
    workspace: string,
    userPrompt: string,
    options: { readonly includeProjectBaseline: boolean; readonly mcp: "cached" | "auto" | "discover"; readonly avoidUnityEditor?: true },
  ) => Promise<{
    instructions: ResolvedInstructionSet | null;
    baseline: ProjectBaselineContext | null;
    mcpSnapshot?: import("../lib/workspaceMcp").WorkspaceMcpSnapshot | null;
    warnings?: readonly string[];
  }>;
  /** Compatibility/testing port used only when no composite owner exists. */
  refreshProjectBaseline?: (
    workspace: string,
  ) => Promise<ProjectBaselineContext | null>;
  nowMs: () => number;
  sendStartedAt: number;
  getLastTurnToolSummary: (turnId: string, taskFlow: TaskBlock[]) => string;
  getLastVisibleTurnAgentSummary: (turnId: string, taskFlow: TaskBlock[]) => string;
  persistBootstrapProjection: (state: TState) => Promise<TState>;
  phaseRunners?: SubmitAsyncWorkflowRunPhaseRunners<TAbortController>;
  PLAN_EXECUTION_PROGRESS_DEFAULT_MAX_ITERATIONS: number;
  PROVIDER_COMPATIBILITY_FORCE_XML_TTL_MS: number;
  PROVIDER_COMPATIBILITY_NATIVE_RECOVERY_SUCCESS_STREAK: number;
}

function resolveApprovedProposal(input: {
  shouldExecuteOnceFromReplyOption: boolean;
  existingTurn: ConversationTurn | null;
  currentTurn: ConversationTurn | null;
  previousTurnContinuationTarget: ConversationTurn | null;
}): PendingOperationProposal | undefined {
  if (!input.shouldExecuteOnceFromReplyOption) return undefined;
  return (
    input.existingTurn?.pendingOperationProposal ||
    input.currentTurn?.pendingOperationProposal ||
    input.previousTurnContinuationTarget?.pendingOperationProposal
  );
}

/**
 * Submission setup happens before Runtime owns the run. Any exception
 * in that window still has to produce one visible conclusion and close the
 * logical turn; otherwise the UI can remain generating forever.
 */
interface SubmitBootstrapRunOwner {
  harnessRunId: string;
  runId: string;
  parentRunId: string | null;
  instanceId: string;
  startedAt: number;
}

function toExactBootstrapHarnessOwner(marker: HarnessRunMarker): HarnessRunOwner {
  return {
    runId: marker.runId,
    sessionKey: marker.sessionKey,
    turnId: marker.turnId || "",
    instanceId: marker.instanceId,
    startedAt: marker.startedAt,
  };
}

function isRepairableBootstrapErrorTerminal(event: ReturnType<typeof withEventSchema> | undefined): boolean {
  return event?.type === "run.completed" && event.resultKind === "error";
}

export function projectSubmitBootstrapErrorConclusion<
  TState extends SubmitAsyncWorkflowRunState,
>(input: {
  state: TState;
  sessionKey: string;
  turnId: string;
  uiDisplayTurnId: string;
  submissionRunId: string;
  parentRunId: string | null;
  message: string;
  detail: string;
  elapsedTime: number;
  timestampMs: number;
  nextTaskId: () => number;
  ownsActiveMarker: boolean;
  ownsActionRequest: boolean;
  hasForeignControlOwner: boolean;
}): TState {
  const ownerTurnIds = new Set([input.turnId, input.uiDisplayTurnId].filter(Boolean));
  const existingFinal = [...input.state.taskFlow].reverse().find((block) =>
    !!block.turnId &&
    ownerTurnIds.has(block.turnId) &&
    block.type === "agent" &&
    block.visibility === "assistant_final"
  );
  const finalBlockId = existingFinal?.id ?? input.nextTaskId();
  let foundFinal = false;
  let taskFlow = input.state.taskFlow.map((block) => {
    if (block.id === finalBlockId && block.type === "agent") {
      foundFinal = true;
      return {
        ...stripAssistantPublicProgress(block),
        content: input.message,
        streaming: false,
        hiddenProcess: false,
        visibility: "assistant_final" as const,
      };
    }
    if (
      !!block.turnId &&
      ownerTurnIds.has(block.turnId) &&
      block.type === "agent" &&
      block.visibility === "assistant_final"
    ) {
      return {
        ...stripAssistantPublicProgress(block),
        visibility: "assistant_update" as const,
      };
    }
    return block;
  });
  if (!foundFinal) {
    taskFlow = [...taskFlow, {
      id: finalBlockId,
      turnId: input.uiDisplayTurnId || input.turnId,
      type: "agent" as const,
      content: input.message,
      streaming: false,
      visibility: "assistant_final" as const,
    }];
  }

  let runtimeEvents = input.state.runtimeEvents || [];
  const existingRunTerminal = runtimeEvents.find((event) =>
    isRunTerminalEvent(event) &&
    event.threadId === input.sessionKey &&
    event.turnId === input.turnId &&
    event.runId === input.submissionRunId
  );
  if (!existingRunTerminal) {
    if (!runtimeEvents.some((event) =>
      event.type === "run.started" &&
      event.threadId === input.sessionKey &&
      event.turnId === input.turnId &&
      event.runId === input.submissionRunId
    )) {
      runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
        type: "run.started",
        threadId: input.sessionKey,
        turnId: input.turnId,
        timestampMs: input.timestampMs,
        runId: input.submissionRunId,
        parentRunId: input.parentRunId,
      }));
    }
    runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
      type: "run.completed",
      threadId: input.sessionKey,
      turnId: input.turnId,
      timestampMs: input.timestampMs,
      runId: input.submissionRunId,
      parentRunId: input.parentRunId,
      resultKind: "error",
      summary: input.message,
    }));
  }
  runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
    type: "turn.completed",
    threadId: input.sessionKey,
    turnId: input.turnId,
    timestampMs: input.timestampMs,
    resultKind: "error",
  }));

  const planLifecycle = input.state.planLifecycle;
  const planExecutionLease = planLifecycle?.executionLease || null;
  const planExecutionOwner = planLifecycle?.execution || null;
  const ownsExecutingPlan = !!planExecutionLease && !!planExecutionOwner &&
    isPlanLifecycleExecutionAuthorizedForRun(planLifecycle, {
      executionLeaseId: planExecutionLease.executionLeaseId,
      turnId: input.turnId,
      runId: input.submissionRunId,
      parentRunId: input.parentRunId,
      attempt: planExecutionOwner.attempt,
    });
  const ownsPendingPlanHandoff = planLifecycle?.status === "handoff_pending" &&
    planExecutionLease?.executionTurnId === input.turnId &&
    planExecutionLease.executionRunId === input.submissionRunId &&
    planExecutionLease.parentRunId === input.parentRunId;
  const planTransition = ownsExecutingPlan && planExecutionLease && planExecutionOwner
    ? reducePlanLifecycle(planLifecycle, {
        type: "pause",
        expectedVersion: planLifecycle.version,
        at: input.timestampMs,
        expectedExecutionLeaseId: planExecutionLease.executionLeaseId,
        expectedExecution: planExecutionOwner,
        pause: {
          reason: "submit_bootstrap_error",
          resultKind: "error",
          resumeCondition: "explicit_resume",
        },
      })
    : ownsPendingPlanHandoff
    ? reducePlanLifecycle(planLifecycle, {
        type: "pause",
        expectedVersion: planLifecycle.version,
        at: input.timestampMs,
        pause: {
          reason: "plan_execution_admission_rejected",
          resultKind: "error",
          resumeCondition: "explicit_resume",
        },
      })
    : null;
  const hasPlanTerminalProjection = planTransition && planTransition.disposition !== "rejected";
  const marker = input.state.harnessRunMarker;
  const harnessRunMarker = input.ownsActiveMarker && marker
    ? {
        ...marker,
        status: "completed",
        terminalResultKind: "error",
        ...(hasPlanTerminalProjection
          ? { isPlanApproved: false, planStage: "ready_to_execute" }
          : {}),
        closeReason: "submit_bootstrap_error",
        closedAt: input.timestampMs,
        updatedAt: input.timestampMs,
      } as HarnessRunMarker
    : marker;

  return {
    ...input.state,
    taskFlow,
    runtimeEvents,
    harnessRunMarker,
    ...(hasPlanTerminalProjection
      ? {
          planLifecycle: planTransition.state,
          isPlanApproved: false,
          planStage: "ready_to_execute" as const,
          pendingPlanApprovalHandoff: null,
          planApprovalExecutionStartedForTurnId: null,
          currentTurnExecutionConsent: { turnId: null, granted: false },
        }
      : {}),
    activeActionRequest: input.ownsActionRequest ? null : input.state.activeActionRequest,
    conversationTurns: input.state.conversationTurns.map((turn) =>
      ownerTurnIds.has(turn.id)
        ? {
            ...turn,
            status: "done" as const,
            summary: input.message,
            collapsed: false,
            runtimeOutcome: {
              status: "completed" as const,
              reason: input.detail,
              resultKind: "error" as const,
              runId: input.submissionRunId,
              parentRunId: input.parentRunId,
              updatedAt: input.timestampMs,
            },
            blockIds: turn.id === (input.uiDisplayTurnId || input.turnId) &&
              !turn.blockIds.includes(finalBlockId)
              ? [...turn.blockIds, finalBlockId]
              : turn.blockIds,
          }
        : turn
    ),
    ...(!input.hasForeignControlOwner
      ? {
          agentStatus: "idle" as const,
          isGenerating: false,
          abortController: null,
          elapsedTime: input.elapsedTime,
        }
      : {}),
  } as TState;
}

export type TerminalPlanHandoffRollbackDisposition =
  | "rolled_back"
  | "terminal_turn_missing"
  | "not_handoff_pending"
  | "owner_mismatch"
  | "transition_rejected";

/**
 * A bootstrap that discovers an already-terminal logical Turn must never leave
 * the exact child-attempt reservation in handoff_pending. Roll back only the
 * immutable Session/lease/Run owner that this submission was going to admit;
 * a newer or unrelated reservation remains untouched.
 */
export function projectTerminalPlanExecutionHandoffRollback<
  TState extends SubmitAsyncWorkflowRunState,
>(input: {
  state: TState;
  sessionKey: string;
  turnId: string;
  runId: string;
  parentRunId?: string | null;
  timestampMs: number;
}): {
  disposition: TerminalPlanHandoffRollbackDisposition;
  patch: Partial<TState>;
} {
  const terminalTurn = (input.state.runtimeEvents || []).some((event) =>
    isTerminalTurnEvent(event) &&
    event.threadId === input.sessionKey &&
    event.turnId === input.turnId
  );
  if (!terminalTurn) {
    return { disposition: "terminal_turn_missing", patch: {} };
  }

  const lifecycle = input.state.planLifecycle;
  if (lifecycle?.status !== "handoff_pending") {
    return { disposition: "not_handoff_pending", patch: {} };
  }
  const lease = lifecycle.executionLease;
  const handoff = input.state.pendingPlanApprovalHandoff || null;
  const expectedParentRunId = input.parentRunId === undefined
    ? lease?.parentRunId ?? null
    : input.parentRunId;
  const exactLifecycleOwner = !!lease &&
    !!lifecycle.approvalLease &&
    !!lifecycle.planTurnId &&
    isPlanApprovalLeaseBoundToState(lifecycle) &&
    lifecycle.sessionKey === input.sessionKey &&
    lease.sessionKey === input.sessionKey &&
    lease.sessionEpoch === lifecycle.sessionEpoch &&
    lease.planTurnId === lifecycle.planTurnId &&
    lease.executionTurnId === input.turnId &&
    lease.executionRunId === input.runId &&
    lease.parentRunId === expectedParentRunId;
  const exactHandoffOwner = !handoff || (!!lease &&
    handoff.planTurnId === lifecycle.planTurnId &&
    handoff.approvalLeaseId === lease.approvalLeaseId &&
    handoff.executionLeaseId === lease.executionLeaseId &&
    handoff.sessionEpoch === lifecycle.sessionEpoch &&
    handoff.executionTurnId === lease.executionTurnId &&
    handoff.executionRunId === lease.executionRunId &&
    handoff.executionAttempt === lease.attempt &&
    handoff.executionInstructionHash === lease.instructionHash &&
    handoff.parentRunId === lease.parentRunId &&
    handoff.planRevision === lifecycle.artifactIdentity?.revision &&
    handoff.artifactHash === lifecycle.artifactIdentity?.artifactHash);
  if (!exactLifecycleOwner || !exactHandoffOwner) {
    return { disposition: "owner_mismatch", patch: {} };
  }

  const reset = reducePlanLifecycle(lifecycle, {
    type: "reset",
    expectedVersion: lifecycle.version,
    at: input.timestampMs,
  });
  if (reset.disposition === "rejected") {
    return { disposition: "transition_rejected", patch: {} };
  }
  const currentArtifactIdentity = buildPlanApprovalIdentity(input.state.planArtifacts);
  const discovery = currentArtifactIdentity
    ? reducePlanLifecycle(reset.state, {
        type: "hydrate_discovery",
        expectedVersion: reset.state.version,
        at: input.timestampMs,
        planTurnId: input.turnId,
        artifactIdentity: {
          revision: currentArtifactIdentity.revision,
          artifactHash: currentArtifactIdentity.artifactHash,
          artifactPaths: currentArtifactIdentity.artifactPaths,
        },
      })
    : null;
  if (discovery?.disposition === "rejected") {
    return { disposition: "transition_rejected", patch: {} };
  }
  const discoveredLifecycle = discovery?.state || reset.state;
  const artifactKinds = new Set(input.state.planArtifacts.map((artifact) => artifact.kind));
  const discoveryStage: PlanStage = artifactKinds.has("tasks")
    ? "tasks"
    : artifactKinds.has("bugfix")
    ? "bugfix"
    : artifactKinds.has("plan")
    ? "plan"
    : artifactKinds.has("design")
    ? "design"
    : artifactKinds.has("requirements")
    ? "requirements"
    : "idle";
  return {
    disposition: "rolled_back",
    patch: {
      planLifecycle: discoveredLifecycle,
      isPlanApproved: false,
      planApprovalChoice: null,
      planStage: discoveryStage,
      showPlanPanel: discoveryStage !== "idle",
      pendingPlanApprovalHandoff: null,
      planApprovalExecutionStartedForTurnId: null,
      currentTurnExecutionConsent: { turnId: null, granted: false },
    } as Partial<TState>,
  };
}

export function finalizeSubmitBootstrapFailure<
  TState extends SubmitAsyncWorkflowRunState,
  TAbortController extends AbortController,
>(
  input: StartSubmitAsyncWorkflowRunInput<TState, TAbortController>,
  error: unknown,
  owner: {
    submissionRunId: string;
    parentRunId: string | null;
    acquired: SubmitBootstrapRunOwner | null;
  },
): Promise<void> {
  const detail = error instanceof Error ? error.message : String(error || "unknown error");
  const message = input.preferredLanguage === "en"
    ? `This turn is complete, but MAIN could not start the workflow. ${detail}`
    : `本回合已结束，但 MAIN 未能启动工作流。原因：${detail}`;
  input.elapsedTimer.dispose();
  const elapsedTime = input.elapsedTimer.getElapsedSeconds();

  const finalize = async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const revisionToken = input.getSessionRevisionToken();
      const state = input.sessionGet();
      if (input.getSessionRevisionToken() !== revisionToken) {
        input.logStoreEvent("submit_bootstrap_projection_retry", {
          sessionKey: input.runSessionKey,
          turnId: input.turnId,
          runId: owner.submissionRunId,
          attempt: attempt + 1,
          phase: "snapshot",
        });
        continue;
      }
      const marker = state.harnessRunMarker;
      const existingRunTerminal = (state.runtimeEvents || []).find((event) =>
        isRunTerminalEvent(event) &&
        event.threadId === input.runSessionKey &&
        event.turnId === input.turnId &&
        event.runId === owner.submissionRunId
      );
      const existingTurnTerminal = (state.runtimeEvents || []).find((event) =>
        isTerminalTurnEvent(event) &&
        event.threadId === input.runSessionKey &&
        event.turnId === input.turnId
      );
      if (existingTurnTerminal || (existingRunTerminal && !isRepairableBootstrapErrorTerminal(existingRunTerminal))) {
        input.logStoreEvent("submit_bootstrap_terminal_already_committed", {
          sessionKey: input.runSessionKey,
          turnId: input.turnId,
          runId: owner.submissionRunId,
          runTerminalType: existingRunTerminal?.type || null,
          turnTerminalType: existingTurnTerminal?.type || null,
        });
        return;
      }
      if (existingRunTerminal) {
        input.logStoreEvent("submit_bootstrap_partial_terminal_repair", {
          sessionKey: input.runSessionKey,
          turnId: input.turnId,
          runId: owner.submissionRunId,
          runTerminalType: existingRunTerminal.type,
        });
      }
      const ownsActiveMarker = !!marker &&
        marker.status === "running" &&
        marker.sessionKey === input.runSessionKey &&
        marker.turnId === input.turnId &&
        marker.runId === (owner.acquired?.harnessRunId || owner.submissionRunId) &&
        (!owner.acquired || (
          marker.instanceId === owner.acquired.instanceId &&
          marker.startedAt === owner.acquired.startedAt
        ));
      const markerOwnsControl = !!marker &&
        (marker.status === "running" || marker.status === "paused");
      const ownsActionRequest = !!state.activeActionRequest &&
        state.activeActionRequest.sessionKey === input.runSessionKey &&
        state.activeActionRequest.turnId === input.turnId &&
        (
          state.activeActionRequest.runId === owner.submissionRunId ||
          (!!owner.parentRunId && state.activeActionRequest.runId === owner.parentRunId)
        );
      const newerRunOwnsTurn = markerOwnsControl &&
        marker.sessionKey === input.runSessionKey &&
        marker.turnId === input.turnId &&
        !ownsActiveMarker;
      const newerActionOwnsTurn = !!state.activeActionRequest &&
        state.activeActionRequest.sessionKey === input.runSessionKey &&
        state.activeActionRequest.turnId === input.turnId &&
        !ownsActionRequest;
      if (newerRunOwnsTurn || newerActionOwnsTurn) {
        input.logStoreEvent("submit_bootstrap_stale_owner_skipped", {
          sessionKey: input.runSessionKey,
          turnId: input.turnId,
          runId: owner.submissionRunId,
          activeRunId: marker?.activeRunId || marker?.runId || null,
          error: detail,
          staleControlSource: newerRunOwnsTurn ? "harness_run" : "action_request",
        });
        return;
      }

      const hasForeignControlOwner = (
        markerOwnsControl && !ownsActiveMarker
      ) || (
        !!state.activeActionRequest && !ownsActionRequest
      );
      const projectedState = projectSubmitBootstrapErrorConclusion({
        state,
        sessionKey: input.runSessionKey,
        turnId: input.turnId,
        uiDisplayTurnId: input.uiDisplayTurnId,
        submissionRunId: owner.submissionRunId,
        parentRunId: owner.parentRunId,
        message,
        detail,
        elapsedTime,
        timestampMs: input.nowMs(),
        nextTaskId: input.nextTaskId,
        ownsActiveMarker,
        ownsActionRequest,
        hasForeignControlOwner,
      });
      const harnessRunMarker = projectedState.harnessRunMarker;
      const exactHarnessOwner = ownsActiveMarker && marker
        ? toExactBootstrapHarnessOwner(marker)
        : null;
      let durableState = projectedState;
      try {
        durableState = await input.persistBootstrapProjection(projectedState);
      } catch (persistError) {
        input.logStoreEvent("submit_bootstrap_conclusion_persist_unavailable", {
          sessionKey: input.runSessionKey,
          turnId: input.turnId,
          runId: owner.submissionRunId,
          error: persistError instanceof Error ? persistError.message : String(persistError),
        });
      }
      if (input.getSessionRevisionToken() !== revisionToken) {
        input.logStoreEvent("submit_bootstrap_projection_retry", {
          sessionKey: input.runSessionKey,
          turnId: input.turnId,
          runId: owner.submissionRunId,
          attempt: attempt + 1,
        });
        continue;
      }
      if (exactHarnessOwner && harnessRunMarker) {
        try {
          const persistedMarker = input.persistHarnessRunMarkerIfOwned(
            harnessRunMarker,
            exactHarnessOwner,
          );
          if (persistedMarker) {
            durableState = {
              ...durableState,
              harnessRunMarker: persistedMarker,
            };
          } else {
            input.logStoreEvent("submit_bootstrap_harness_close_owner_lost", {
              sessionKey: input.runSessionKey,
              turnId: input.turnId,
              runId: owner.submissionRunId,
              instanceId: exactHarnessOwner.instanceId || null,
            });
          }
        } catch (markerError) {
          input.logStoreEvent("submit_bootstrap_harness_close_unavailable", {
            sessionKey: input.runSessionKey,
            turnId: input.turnId,
            runId: owner.submissionRunId,
            error: markerError instanceof Error ? markerError.message : String(markerError),
          });
        }
      }
      const publication = input.publishOwnerScopedRuntimeProjection({
        projectedState,
        durableState,
        scopeKey: input.runScopeKey,
        sessionId: input.runSessionId,
        expectedRevisionToken: revisionToken,
      });
      if (!publication.published) {
        if (publication.disposition === "revision_conflict") {
          input.logStoreEvent("submit_bootstrap_projection_retry", {
            sessionKey: input.runSessionKey,
            turnId: input.turnId,
            runId: owner.submissionRunId,
            attempt: attempt + 1,
            phase: "owner_scoped_publish",
          });
          continue;
        }
        input.logStoreEvent("submit_bootstrap_projection_owner_lost", {
          sessionKey: input.runSessionKey,
          turnId: input.turnId,
          runId: owner.submissionRunId,
          disposition: publication.disposition,
        });
        return;
      }
      input.logStoreEvent("submit_bootstrap_completed_with_error", {
        sessionKey: input.runSessionKey,
        turnId: input.turnId,
        runId: owner.submissionRunId,
        error: detail,
      });
      return;
    }
    let fallbackCommitted = false;
    let fallbackMarker: HarnessRunMarker | null = null;
    let fallbackHarnessOwner: HarnessRunOwner | null = null;
    let fallbackSkipReason = "owner_changed";
    input.sessionSet((latest: TState) => {
      const latestRunTerminal = (latest.runtimeEvents || []).find((event) =>
        isRunTerminalEvent(event) &&
        event.threadId === input.runSessionKey &&
        event.turnId === input.turnId &&
        event.runId === owner.submissionRunId
      );
      const latestTurnTerminal = (latest.runtimeEvents || []).find((event) =>
        isTerminalTurnEvent(event) &&
        event.threadId === input.runSessionKey &&
        event.turnId === input.turnId
      );
      if (latestTurnTerminal) {
        fallbackSkipReason = "turn_already_terminal";
        return {};
      }
      if (latestRunTerminal && !isRepairableBootstrapErrorTerminal(latestRunTerminal)) {
        fallbackSkipReason = `run_already_${latestRunTerminal.type}`;
        return {};
      }

      const latestMarker = latest.harnessRunMarker;
      const ownsActiveMarker = !!latestMarker &&
        latestMarker.status === "running" &&
        latestMarker.sessionKey === input.runSessionKey &&
        latestMarker.turnId === input.turnId &&
        latestMarker.runId === (owner.acquired?.harnessRunId || owner.submissionRunId) &&
        (!owner.acquired || (
          latestMarker.instanceId === owner.acquired.instanceId &&
          latestMarker.startedAt === owner.acquired.startedAt
        ));
      const markerOwnsControl = !!latestMarker &&
        (latestMarker.status === "running" || latestMarker.status === "paused");
      const ownsActionRequest = !!latest.activeActionRequest &&
        latest.activeActionRequest.sessionKey === input.runSessionKey &&
        latest.activeActionRequest.turnId === input.turnId &&
        (
          latest.activeActionRequest.runId === owner.submissionRunId ||
          (!!owner.parentRunId && latest.activeActionRequest.runId === owner.parentRunId)
        );
      const newerRunOwnsTurn = markerOwnsControl &&
        latestMarker.sessionKey === input.runSessionKey &&
        latestMarker.turnId === input.turnId &&
        !ownsActiveMarker;
      const newerActionOwnsTurn = !!latest.activeActionRequest &&
        latest.activeActionRequest.sessionKey === input.runSessionKey &&
        latest.activeActionRequest.turnId === input.turnId &&
        !ownsActionRequest;
      if (newerRunOwnsTurn || newerActionOwnsTurn) {
        fallbackSkipReason = "newer_same_turn_owner";
        return {};
      }
      const hasForeignControlOwner = (
        markerOwnsControl && !ownsActiveMarker
      ) || (
        !!latest.activeActionRequest && !ownsActionRequest
      );
      const projected = projectSubmitBootstrapErrorConclusion({
        state: latest,
        sessionKey: input.runSessionKey,
        turnId: input.turnId,
        uiDisplayTurnId: input.uiDisplayTurnId,
        submissionRunId: owner.submissionRunId,
        parentRunId: owner.parentRunId,
        message,
        detail,
        elapsedTime,
        timestampMs: input.nowMs(),
        nextTaskId: input.nextTaskId,
        ownsActiveMarker,
        ownsActionRequest,
        hasForeignControlOwner,
      });
      fallbackCommitted = true;
      fallbackMarker = projected.harnessRunMarker || null;
      fallbackHarnessOwner = ownsActiveMarker && latestMarker
        ? toExactBootstrapHarnessOwner(latestMarker)
        : null;
      return projected;
    });

    if (!fallbackCommitted) {
      input.logStoreEvent("submit_bootstrap_retry_exhaustion_reconciled", {
        sessionKey: input.runSessionKey,
        turnId: input.turnId,
        runId: owner.submissionRunId,
        reason: fallbackSkipReason,
      });
      return;
    }

    const liveAfterFallback = input.sessionGet();
    const committedFallbackMarker = fallbackMarker as HarnessRunMarker | null;
    const committedFallbackHarnessOwner = fallbackHarnessOwner as HarnessRunOwner | null;
    if (
      committedFallbackMarker &&
      committedFallbackHarnessOwner &&
      liveAfterFallback.harnessRunMarker?.runId === committedFallbackMarker.runId &&
      liveAfterFallback.harnessRunMarker?.instanceId === committedFallbackMarker.instanceId &&
      liveAfterFallback.harnessRunMarker?.sessionKey === committedFallbackMarker.sessionKey &&
      liveAfterFallback.harnessRunMarker?.turnId === committedFallbackMarker.turnId &&
      liveAfterFallback.harnessRunMarker?.status === "completed"
    ) {
      try {
        const persistedMarker = input.persistHarnessRunMarkerIfOwned(
          committedFallbackMarker,
          committedFallbackHarnessOwner,
        );
        if (persistedMarker) {
          input.sessionSet((latest: TState) =>
            latest.harnessRunMarker?.runId === persistedMarker.runId &&
            latest.harnessRunMarker?.instanceId === persistedMarker.instanceId &&
            latest.harnessRunMarker?.sessionKey === persistedMarker.sessionKey &&
            latest.harnessRunMarker?.turnId === persistedMarker.turnId &&
            latest.harnessRunMarker?.status === "completed"
              ? { harnessRunMarker: persistedMarker }
              : {}
          );
        } else {
          input.logStoreEvent("submit_bootstrap_harness_close_owner_lost", {
            sessionKey: input.runSessionKey,
            turnId: input.turnId,
            runId: owner.submissionRunId,
            instanceId: committedFallbackHarnessOwner.instanceId || null,
            phase: "retry_exhaustion",
          });
        }
      } catch (markerError) {
        input.logStoreEvent("submit_bootstrap_harness_close_unavailable", {
          sessionKey: input.runSessionKey,
          turnId: input.turnId,
          runId: owner.submissionRunId,
          error: markerError instanceof Error ? markerError.message : String(markerError),
        });
      }
    }
    try {
      const fallbackRevisionToken = input.getSessionRevisionToken();
      const fallbackProjectedState = input.sessionGet();
      const fallbackDurableState = await input.persistBootstrapProjection(fallbackProjectedState);
      const publication = input.publishOwnerScopedRuntimeProjection({
        projectedState: fallbackProjectedState,
        durableState: fallbackDurableState,
        scopeKey: input.runScopeKey,
        sessionId: input.runSessionId,
        expectedRevisionToken: fallbackRevisionToken,
      });
      if (!publication.published) {
        input.logStoreEvent("submit_bootstrap_fallback_durable_publish_skipped", {
          sessionKey: input.runSessionKey,
          turnId: input.turnId,
          runId: owner.submissionRunId,
          disposition: publication.disposition,
        });
      }
    } catch (persistError) {
      input.logStoreEvent("submit_bootstrap_conclusion_persist_unavailable", {
        sessionKey: input.runSessionKey,
        turnId: input.turnId,
        runId: owner.submissionRunId,
        error: persistError instanceof Error ? persistError.message : String(persistError),
        durability: "memory_only_after_retry_exhaustion",
      });
    }
    input.logStoreEvent("submit_bootstrap_completed_with_error", {
      sessionKey: input.runSessionKey,
      turnId: input.turnId,
      runId: owner.submissionRunId,
      error: detail,
      durability: "memory_first_after_retry_exhaustion",
    });
  };

  return finalize();
}

export type WorkflowProjectionFailureReconciliationDisposition =
  | "reconciled"
  | "already_quiescent"
  | "superseded"
  | "runtime_owner_lost";

export type ProjectedRuntimePauseSettlementDisposition =
  | "settled"
  | "not_paused"
  | "superseded"
  | "runtime_owner_lost";

/**
 * A Runtime review/input pause is a completed provider lease, even though
 * the logical Turn remains open. The submission layer owns that outer lease,
 * so it must quiesce and persist it after the runtime has durably published
 * the pending action. Runtime runners do not get to leave `isGenerating`
 * behind as an implicit control signal.
 */
export async function settleProjectedRuntimePause<
  TState extends SubmitAsyncWorkflowRunState,
  TAbortController extends AbortController,
>(input: {
  request: StartSubmitAsyncWorkflowRunInput<TState, TAbortController>;
  settlement: Extract<RuntimeRunSettlement, { disposition: "projected" }>;
  owner: SubmitBootstrapRunOwner;
  abortController: TAbortController;
  runtimeOwnerToken: object;
}): Promise<ProjectedRuntimePauseSettlementDisposition> {
  const { request, settlement, owner, abortController, runtimeOwnerToken } = input;
  if (settlement.outcome.status !== "paused") return "not_paused";
  const pauseOutcome = settlement.outcome;
  if (!request.hasSessionRuntimeOwnership(runtimeOwnerToken)) {
    return "runtime_owner_lost";
  }
  if (
    settlement.identity.sessionKey !== request.runSessionKey ||
    settlement.identity.turnId !== request.turnId ||
    settlement.identity.outerRunId !== owner.harnessRunId ||
    settlement.identity.runId !== owner.runId
  ) {
    return "superseded";
  }

  const exactOwner = {
    runId: owner.harnessRunId,
    sessionKey: request.runSessionKey,
    turnId: request.turnId,
    instanceId: owner.instanceId,
    startedAt: owner.startedAt,
  };
  const timestampMs = request.nowMs();
  let nextMarker: HarnessRunMarker | null = null;
  let settled = false;

  request.sessionSet((state: TState) => {
    if (!request.hasSessionRuntimeOwnership(runtimeOwnerToken)) return {};
    const marker = state.harnessRunMarker || null;
    if (
      !marker ||
      !isExactHarnessRunGeneration(marker, exactOwner) ||
      (!!state.abortController && state.abortController !== abortController)
    ) {
      return {};
    }
    const actionRequest = state.activeActionRequest;
    const ownsPendingAction = !!actionRequest &&
      actionRequest.status !== "resolved" &&
      actionRequest.sessionKey === request.runSessionKey &&
      actionRequest.turnId === request.turnId &&
      actionRequest.runId === settlement.identity.runId;
    const ownsPendingPlanReview =
      ownsPendingAction && actionRequest.kind === "plan_review";
    const pausedTurnStatus = ownsPendingAction
      ? actionRequest.kind === "user_choice"
        ? "awaiting_input"
        : "awaiting_approval"
      : "paused";
    const executionCheckpoint = normalizeRuntimeV2Checkpoint(
      (state.runtimeV2Checkpoints as Record<string, unknown> | undefined)?.[request.turnId],
    );
    const pauseMessage = executionCheckpoint?.aggregate.run?.status === "paused" &&
        executionCheckpoint.aggregate.run.identity.runId === settlement.identity.runId
      ? executionCheckpoint.aggregate.run.blocker?.message || pauseOutcome.reason
      : pauseOutcome.reason;
    let runtimeEvents = state.runtimeEvents || [];
    if (!runtimeEvents.some((event) =>
      event.type === "run.paused" &&
      event.threadId === request.runSessionKey &&
      event.turnId === request.turnId &&
      event.runId === settlement.identity.runId &&
      event.requestId === actionRequest?.requestId
    )) {
      runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
        type: "run.paused",
        ...(actionRequest?.requestId ? { requestId: actionRequest.requestId } : {}),
        threadId: request.runSessionKey,
        turnId: request.turnId,
        timestampMs,
        runId: settlement.identity.runId,
        parentRunId: settlement.identity.parentRunId,
        reason: pauseOutcome.reason,
        message: pauseMessage,
      }));
    }
    nextMarker = {
      ...marker,
      status: "paused",
      terminalResultKind: null,
      planStage: state.planStage,
      isPlanApproved: state.isPlanApproved,
      closeReason: pauseOutcome.reason,
      closedAt: timestampMs,
      updatedAt: timestampMs,
    };
    settled = true;
    return {
      runtimeEvents,
      harnessRunMarker: nextMarker,
      conversationTurns: state.conversationTurns.map((turn) =>
        turn.id === request.turnId || turn.id === request.uiDisplayTurnId
          ? {
              ...turn,
              status: pausedTurnStatus,
              collapsed: false,
              runtimeOutcome: {
                status: "paused" as const,
                checkpointKind: "paused" as const,
                reason: pauseOutcome.reason,
                pauseKind: pauseOutcome.pauseKind,
                runId: settlement.identity.runId,
                parentRunId: settlement.identity.parentRunId,
                updatedAt: timestampMs,
              },
            }
          : turn
      ),
      agentStatus: ownsPendingAction ? "pending_review" as const : "idle" as const,
      isGenerating: false,
      abortController: null,
      elapsedTime: request.elapsedTimer.getElapsedSeconds(),
      ...(ownsPendingPlanReview
        ? {
            showPlanPanel: true,
            rightPanelTab: "plan",
          }
        : {}),
    } as unknown as Partial<TState>;
  });

  if (!settled || !nextMarker) return "superseded";
  request.elapsedTimer.dispose();
  const persistedMarker = request.persistHarnessRunMarkerIfOwned(
    nextMarker,
    exactOwner,
  );
  if (persistedMarker) {
    request.sessionSet((state: TState) =>
      state.harnessRunMarker &&
      isExactHarnessRunGeneration(state.harnessRunMarker, exactOwner) &&
      state.harnessRunMarker.status === "paused"
        ? { harnessRunMarker: persistedMarker }
        : {}
    );
  } else {
    request.logStoreEvent("runtime_projected_pause_marker_persist_unavailable", {
      sessionKey: request.runSessionKey,
      turnId: request.turnId,
      runId: settlement.identity.runId,
    });
  }

  try {
    const revisionToken = request.getSessionRevisionToken();
    const projectedState = request.sessionGet();
    const durableState = await request.persistBootstrapProjection(projectedState);
    const publication = request.publishOwnerScopedRuntimeProjection({
      projectedState,
      durableState,
      scopeKey: request.runScopeKey,
      sessionId: request.runSessionId,
      expectedRevisionToken: revisionToken,
    });
    if (!publication.published) {
      request.logStoreEvent("runtime_projected_pause_publish_skipped", {
        sessionKey: request.runSessionKey,
        turnId: request.turnId,
        runId: settlement.identity.runId,
        disposition: publication.disposition,
      });
    }
  } catch (error) {
    request.logStoreEvent("runtime_projected_pause_persist_unavailable", {
      sessionKey: request.runSessionKey,
      turnId: request.turnId,
      runId: settlement.identity.runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  request.logStoreEvent("runtime_projected_pause_settled", {
    sessionKey: request.runSessionKey,
    turnId: request.turnId,
    runId: settlement.identity.runId,
    reason: pauseOutcome.reason,
  });
  return "settled";
}

/**
 * Last-resort settlement for a workflow whose model/tool loop returned but
 * whose durable terminal transaction was rejected. This is deliberately a
 * pause, never an invented completion. The exact Session generation, Harness
 * generation, active child Run, action request, and AbortController are fenced
 * before the busy UI owner is released.
 */
export async function reconcileSubmitWorkflowProjectionFailure<
  TState extends SubmitAsyncWorkflowRunState,
  TAbortController extends AbortController,
>(input: {
  request: StartSubmitAsyncWorkflowRunInput<TState, TAbortController>;
  settlement: Extract<RuntimeRunSettlement, { disposition: "projection_failed" }>;
  owner: SubmitBootstrapRunOwner;
  abortController: TAbortController;
  runtimeOwnerToken: object;
}): Promise<WorkflowProjectionFailureReconciliationDisposition> {
  const { request, settlement, owner, abortController, runtimeOwnerToken } = input;
  if (!request.hasSessionRuntimeOwnership(runtimeOwnerToken)) {
    request.logStoreEvent("workflow_projection_failure_reconciliation_skipped", {
      sessionKey: request.runSessionKey,
      turnId: request.turnId,
      runId: settlement.identity.runId,
      reason: "runtime_owner_lost",
    });
    return "runtime_owner_lost";
  }

  const resolution: { disposition: WorkflowProjectionFailureReconciliationDisposition } = {
    disposition: "superseded",
  };
  let projectedMarker: HarnessRunMarker | null = null;
  let projectedMarkerOwner: HarnessRunOwner | null = null;
  const ownerTurnIds = new Set([request.turnId, request.uiDisplayTurnId].filter(Boolean));
  const ownedRunIds = new Set([
    owner.harnessRunId,
    owner.runId,
    owner.parentRunId,
    settlement.identity.outerRunId,
    settlement.identity.runId,
    settlement.identity.parentRunId,
  ].filter((candidate): candidate is string => !!candidate));
  const pauseReason = settlement.outcome.status === "paused"
    ? settlement.outcome.reason
    : `terminal_projection_failed:${settlement.reason}`;
  const pauseKind = settlement.outcome.status === "paused"
    ? settlement.outcome.pauseKind
    : "recoverable" as const;
  const timestampMs = request.nowMs();

  request.sessionSet((state: TState) => {
    if (!request.hasSessionRuntimeOwnership(runtimeOwnerToken)) {
      resolution.disposition = "runtime_owner_lost";
      return {};
    }
    const marker = state.harnessRunMarker || null;
    const exactMarkerOwner: HarnessRunOwner = {
      runId: owner.harnessRunId,
      sessionKey: request.runSessionKey,
      turnId: request.turnId,
      instanceId: owner.instanceId,
      startedAt: owner.startedAt,
    };
    const ownsExactHarnessGeneration = isExactHarnessRunGeneration(marker, {
      ...exactMarkerOwner,
      instanceId: owner.instanceId,
      startedAt: owner.startedAt,
    });
    const markerActionRunId = getHarnessActionRunId(marker);
    const foreignHarnessChild = !!markerActionRunId && !ownedRunIds.has(markerActionRunId);
    const actionRequest = state.activeActionRequest as (
      SubmitAsyncWorkflowRunState["activeActionRequest"] & { status?: string; kind?: string }
    ) | null | undefined;
    const foreignActionOwner = !!actionRequest &&
      actionRequest.status === "pending" &&
      actionRequest.sessionKey === request.runSessionKey &&
      actionRequest.turnId === request.turnId &&
      !ownedRunIds.has(actionRequest.runId);
    const foreignAbortOwner = !!state.abortController && state.abortController !== abortController;
    if (
      !ownsExactHarnessGeneration ||
      foreignHarnessChild ||
      foreignActionOwner ||
      foreignAbortOwner
    ) {
      resolution.disposition = "superseded";
      return {};
    }
    if (state.isGenerating !== true && state.agentStatus !== "running") {
      resolution.disposition = "already_quiescent";
      return {};
    }

    const hasTerminalTurn = (state.runtimeEvents || []).some((event) =>
      isTerminalTurnEvent(event) &&
      event.threadId === request.runSessionKey &&
      event.turnId === request.turnId
    );
    let runtimeEvents = state.runtimeEvents || [];
    if (!hasTerminalTurn) {
      const existingRunBoundary = runtimeEvents.find((event) =>
        (isRunBoundaryEvent(event) || isRunTerminalEvent(event)) &&
        event.threadId === request.runSessionKey &&
        event.turnId === request.turnId &&
        event.runId === settlement.identity.runId
      );
      if (!existingRunBoundary) {
        runtimeEvents = appendRuntimeEventWithResult(runtimeEvents, withEventSchema({
          type: "run.paused",
          threadId: request.runSessionKey,
          turnId: request.turnId,
          timestampMs,
          runId: settlement.identity.runId,
          parentRunId: settlement.identity.parentRunId,
          reason: pauseReason,
          message: pauseReason,
        })).events;
      }
    }

    const ownsPendingAction = !!actionRequest &&
      actionRequest.status === "pending" &&
      actionRequest.sessionKey === request.runSessionKey &&
      actionRequest.turnId === request.turnId &&
      ownedRunIds.has(actionRequest.runId);
    const pausedTurnStatus = ownsPendingAction
      ? actionRequest.kind === "user_choice"
        ? "awaiting_input"
        : "awaiting_approval"
      : "paused";
    const lifecycle = state.planLifecycle;
    const executionLease = lifecycle?.executionLease || null;
    const executionOwner = lifecycle?.execution || null;
    const ownsPlanExecution = !!executionLease && !!executionOwner &&
      ownedRunIds.has(executionOwner.runId) &&
      isPlanLifecycleExecutionAuthorizedForRun(lifecycle, {
        executionLeaseId: executionLease.executionLeaseId,
        turnId: executionOwner.turnId,
        runId: executionOwner.runId,
        parentRunId: executionOwner.parentRunId,
        attempt: executionOwner.attempt,
      });
    const planPause = ownsPlanExecution && executionLease && executionOwner
      ? reducePlanLifecycle(lifecycle, {
          type: "pause",
          expectedVersion: lifecycle.version,
          at: timestampMs,
          expectedExecutionLeaseId: executionLease.executionLeaseId,
          expectedExecution: executionOwner,
          pause: {
            reason: pauseReason,
            resultKind: settlement.outcome.status === "completed" &&
              settlement.outcome.resultKind !== "success"
              ? settlement.outcome.resultKind
              : "blocked",
            resumeCondition: ownsPendingAction
              ? "resolve_action_request"
              : "explicit_resume",
          },
        })
      : null;
    const pausedPlanLifecycle = planPause && planPause.disposition !== "rejected"
      ? planPause.state
      : null;
    const nextMarker: HarnessRunMarker = {
      ...marker!,
      status: "paused",
      terminalResultKind: null,
      ...(pausedPlanLifecycle
        ? { isPlanApproved: false, planStage: "ready_to_execute" }
        : {}),
      closeReason: pauseReason,
      closedAt: timestampMs,
      updatedAt: timestampMs,
    };
    projectedMarker = nextMarker;
    projectedMarkerOwner = exactMarkerOwner;
    resolution.disposition = "reconciled";
    return {
      runtimeEvents,
      harnessRunMarker: nextMarker,
      ...(pausedPlanLifecycle
        ? {
            planLifecycle: pausedPlanLifecycle,
            isPlanApproved: false,
            planStage: "ready_to_execute" as const,
            pendingPlanApprovalHandoff: null,
            planApprovalExecutionStartedForTurnId: null,
            currentTurnExecutionConsent: { turnId: null, granted: false },
          }
        : {}),
      conversationTurns: state.conversationTurns.map((turn) =>
        ownerTurnIds.has(turn.id) && !hasTerminalTurn
          ? {
              ...turn,
              status: pausedTurnStatus,
              collapsed: false,
              runtimeOutcome: {
                status: "paused" as const,
                checkpointKind: "paused" as const,
                reason: pauseReason,
                pauseKind,
                runId: settlement.identity.runId,
                parentRunId: settlement.identity.parentRunId,
                updatedAt: timestampMs,
              },
            }
          : turn
      ),
      agentStatus: ownsPendingAction ? "pending_review" as const : "idle" as const,
      isGenerating: false,
      abortController: null,
      elapsedTime: request.elapsedTimer.getElapsedSeconds(),
    } as unknown as Partial<TState>;
  });

  const disposition = resolution.disposition;
  if (disposition !== "reconciled") {
    request.logStoreEvent("workflow_projection_failure_reconciliation_skipped", {
      sessionKey: request.runSessionKey,
      turnId: request.turnId,
      runId: settlement.identity.runId,
      reason: disposition,
      currentOwner: settlement.currentOwner,
    });
    return disposition;
  }

  request.elapsedTimer.dispose();
  if (projectedMarker && projectedMarkerOwner) {
    try {
      const persistedMarker = request.persistHarnessRunMarkerIfOwned(
        projectedMarker,
        projectedMarkerOwner,
      );
      if (persistedMarker) {
        request.sessionSet((state: TState) =>
          state.harnessRunMarker &&
          isExactHarnessRunGeneration(state.harnessRunMarker, {
            ...projectedMarkerOwner!,
            instanceId: owner.instanceId,
            startedAt: owner.startedAt,
          }) &&
          state.harnessRunMarker.status === "paused"
            ? { harnessRunMarker: persistedMarker }
            : {}
        );
      }
    } catch (error) {
      request.logStoreEvent("workflow_projection_failure_harness_persist_unavailable", {
        sessionKey: request.runSessionKey,
        turnId: request.turnId,
        runId: settlement.identity.runId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  try {
    const revisionToken = request.getSessionRevisionToken();
    const projectedState = request.sessionGet();
    const durableState = await request.persistBootstrapProjection(projectedState);
    const publication = request.publishOwnerScopedRuntimeProjection({
      projectedState,
      durableState,
      scopeKey: request.runScopeKey,
      sessionId: request.runSessionId,
      expectedRevisionToken: revisionToken,
    });
    if (!publication.published) {
      request.logStoreEvent("workflow_projection_failure_durable_publish_skipped", {
        sessionKey: request.runSessionKey,
        turnId: request.turnId,
        runId: settlement.identity.runId,
        disposition: publication.disposition,
      });
    }
  } catch (error) {
    request.logStoreEvent("workflow_projection_failure_persist_unavailable", {
      sessionKey: request.runSessionKey,
      turnId: request.turnId,
      runId: settlement.identity.runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  request.logStoreEvent("workflow_projection_failure_reconciled", {
    sessionKey: request.runSessionKey,
    turnId: request.turnId,
    runId: settlement.identity.runId,
    reason: settlement.reason,
    pauseReason,
  });
  return "reconciled";
}

export type PlanExecutionAdmissionResult =
  | { ok: true; disposition: "not_applicable"; planExecution: null }
  | {
      ok: true;
      disposition: "applied";
      planExecution: PlanExecutionRunProvenance;
    }
  | { ok: false; reason: string };

/** Consume a Plan execution attempt only after the Harness Run is admitted. */
export function commitPlanExecutionRunAdmission<TState extends SubmitAsyncWorkflowRunState>(input: {
  text: string;
  sessionKey: string;
  turnId: string;
  runId: string;
  parentRunId: string | null;
  harnessRunMarker: HarnessRunMarker;
  required?: boolean;
  planExecutionLeaseId?: string;
  planExecutionInstructionHash?: string;
  at: number;
  sessionSet: SubmitAsyncWorkflowSet;
  persistHarnessRunMarkerIfOwned: (
    marker: HarnessRunMarker,
    owner: HarnessRunOwner,
  ) => HarnessRunMarker | null;
}): PlanExecutionAdmissionResult {
  const executionLeaseId = String(input.planExecutionLeaseId || "").trim();
  const suppliedInstructionHash = String(input.planExecutionInstructionHash || "").trim();
  if (!executionLeaseId && !suppliedInstructionHash) {
    return input.required === true
      ? { ok: false, reason: "plan_execution_admission_fields_incomplete" }
      : { ok: true, disposition: "not_applicable", planExecution: null };
  }
  if (!executionLeaseId || !suppliedInstructionHash) {
    return { ok: false, reason: "plan_execution_admission_fields_incomplete" };
  }
  const computedInstructionHash = buildPlanExecutionInstructionHash(input.text);
  if (computedInstructionHash !== suppliedInstructionHash) {
    return { ok: false, reason: "plan_execution_instruction_hash_mismatch" };
  }

  let result: PlanExecutionAdmissionResult = {
    ok: false,
    reason: "plan_execution_admission_not_committed",
  };
  input.sessionSet((state: TState) => {
    const marker = state.harnessRunMarker;
    if (
      !marker ||
      marker.status !== "running" ||
      marker.runId !== input.harnessRunMarker.runId ||
      marker.instanceId !== input.harnessRunMarker.instanceId ||
      marker.startedAt !== input.harnessRunMarker.startedAt ||
      marker.sessionKey !== input.sessionKey ||
      marker.turnId !== input.turnId ||
      marker.runId !== input.runId ||
      input.harnessRunMarker.runId !== input.runId ||
      getHarnessActionRunId(marker) !== input.runId ||
      getHarnessActionRunId(marker) !== getHarnessActionRunId(input.harnessRunMarker) ||
      (marker.activeParentRunId || null) !==
        (input.harnessRunMarker.activeParentRunId || null) ||
      (marker.parentRunId || null) !== input.parentRunId ||
      (input.harnessRunMarker.parentRunId || null) !== input.parentRunId
    ) {
      result = { ok: false, reason: "plan_execution_harness_owner_mismatch" };
      return {};
    }
    if ((state.runtimeEvents || []).some((event) =>
      (isTerminalTurnEvent(event) || isRunTerminalEvent(event)) &&
      event.threadId === input.sessionKey &&
      event.turnId === input.turnId &&
      (isTerminalTurnEvent(event) || event.runId === input.runId)
    )) {
      result = { ok: false, reason: "plan_execution_owner_already_terminal" };
      return {};
    }

    const lifecycle = state.planLifecycle;
    const lease = lifecycle?.executionLease;
    const handoff = state.pendingPlanApprovalHandoff;
    if (
      lifecycle?.status !== "handoff_pending" ||
      !lease ||
      !isPlanApprovalLeaseBoundToState(lifecycle) ||
      lease.executionLeaseId !== executionLeaseId ||
      lease.instructionHash !== computedInstructionHash ||
      lease.executionTurnId !== input.turnId ||
      lease.executionRunId !== input.runId ||
      lease.parentRunId !== input.parentRunId ||
      !handoff ||
      handoff.executionLeaseId !== executionLeaseId ||
      handoff.executionAttempt !== lease.attempt ||
      handoff.executionInstructionHash !== computedInstructionHash
    ) {
      result = { ok: false, reason: "plan_execution_lifecycle_owner_mismatch" };
      return {};
    }

    const transition = reducePlanLifecycle(lifecycle, {
      type: "execution_started",
      expectedVersion: lifecycle.version,
      at: input.at,
      executionLeaseId,
      instructionHash: computedInstructionHash,
      execution: {
        turnId: input.turnId,
        runId: input.runId,
        parentRunId: input.parentRunId,
        attempt: lease.attempt,
        startedAt: input.at,
      },
    });
    if (transition.disposition !== "applied") {
      result = {
        ok: false,
        reason: `plan_execution_lifecycle_${transition.reason || transition.disposition}`,
      };
      return {};
    }

    const planExecution = capturePlanExecutionRunProvenance(transition.state);
    if (!planExecution) {
      result = { ok: false, reason: "plan_execution_provenance_capture_failed" };
      return {};
    }
    const runStarted = withEventSchema({
      type: "run.started",
      threadId: input.sessionKey,
      turnId: input.turnId,
      timestampMs: input.at,
      runId: input.runId,
      parentRunId: input.parentRunId,
    });
    const eventAppend = appendRuntimeEventWithResult(state.runtimeEvents, runStarted);
    if (eventAppend.disposition === "conflict") {
      result = { ok: false, reason: "plan_execution_run_started_conflict" };
      return {};
    }
    const nextMarker: HarnessRunMarker = {
      ...marker,
      activeRunId: input.runId,
      activeParentRunId: input.parentRunId,
      activePlanExecutionProvenance: planExecution,
      isPlanApproved: true,
      planStage: "executing",
      updatedAt: input.at,
    };
    const persistedMarker = input.persistHarnessRunMarkerIfOwned(nextMarker, {
      runId: marker.runId,
      sessionKey: input.sessionKey,
      turnId: input.turnId,
      instanceId: marker.instanceId,
      startedAt: marker.startedAt,
    });
    if (!persistedMarker) {
      result = { ok: false, reason: "plan_execution_harness_persist_cas_rejected" };
      return {};
    }
    result = {
      ok: true,
      disposition: "applied",
      planExecution,
    };
    return {
      planLifecycle: transition.state,
      isPlanApproved: true,
      planStage: "executing" as const,
      pendingPlanApprovalHandoff: null,
      planApprovalExecutionStartedForTurnId: input.turnId,
      currentTurnExecutionConsent: { turnId: input.turnId, granted: true },
      harnessRunMarker: persistedMarker,
      runtimeEvents: eventAppend.events,
      conversationTurns: state.conversationTurns.map((turn) =>
        turn.id === input.turnId
          ? { ...turn, status: "executing" as const, summary: "Executing the approved plan." }
          : turn
      ),
    };
  });
  return result;
}

export async function runSubmitAsyncWorkflowRun<
  TState extends SubmitAsyncWorkflowRunState,
  TAbortController extends AbortController,
>(
  input: StartSubmitAsyncWorkflowRunInput<TState, TAbortController>,
): Promise<void> {
  const phaseRunners = input.phaseRunners || {};
  const phaseLanguage = input.preferredLanguage === "en" ? "en" : "zh";
  const submissionRunId = String(input.runIdOverride || "").trim() ||
    createSubmitHarnessRunId(input.nowMs());
  const initialRuntimeOwnerToken = input.getSessionRuntimeOwnerToken();
  const initialExpectedHarnessRunMarker = input.readHarnessRunMarker();
  let submissionParentRunId = String(input.parentRunIdOverride || "").trim() || null;
  let acquiredRunOwner: SubmitBootstrapRunOwner | null = null;
  let dispatchedPlanExecutionLeaseId = String(input.planExecutionLeaseId || "").trim();
  let userContent = input.text;
  try {
  const admissionState = input.sessionGet();
  const admissionTurn = admissionState.conversationTurns.find((turn) => turn.id === input.turnId);
  const runSessionEpoch = resolveRuntimeV2SessionEpoch(admissionState, input, admissionTurn || { id: input.turnId });
  const checkpointMap = admissionState.runtimeV2Checkpoints;
  const checkpointCandidate = checkpointMap && typeof checkpointMap === "object" && !Array.isArray(checkpointMap)
    ? (checkpointMap as Record<string, unknown>)[input.turnId] : undefined;
  const checkpoint = normalizeRuntimeV2Checkpoint(checkpointCandidate, {
    sessionKey: input.runSessionKey, sessionEpoch: runSessionEpoch, turnId: input.turnId,
  });
  if (checkpointCandidate !== undefined && !checkpoint) throw new Error("SUBMIT_BOOTSTRAP_CHECKPOINT_INVALID");
  const planOptions = input.options as { planPurpose?: unknown; sourcePlanDraft?: import("../lib/planDrafts").PlanDraftRecord } | undefined;
  const sourceDraft = admissionTurn?.sourcePlanDraft || planOptions?.sourcePlanDraft;
  const approvedPlanContinuation = admissionTurn?.approvedPlanContinuation;
  const sourcePlan = approvedPlanContinuation && resolveApprovedWorkPlanContinuation(admissionState, approvedPlanContinuation, {
    workspaceKey: input.runScopeKey, sessionKey: input.runSessionKey, sessionEpoch: runSessionEpoch,
    turnId: input.turnId, clientSubmissionId: admissionTurn?.clientSubmissionId || input.turnId,
  });
  const reusePlanContext = (!!approvedPlanContinuation && (!approvedPlanContinuation.revise || input.runtimeRunIntent === "plan")) ||
    (input.runtimeRunIntent === "plan" && planOptions?.planPurpose !== "rules" && (
    checkpoint
      ? checkpoint.aggregate.strategy === "plan" && checkpoint.aggregate.phase === "planning" &&
        checkpoint.aggregate.run?.identity.runId === submissionRunId && hasExecutablePlanChoice(checkpoint.aggregate)
      : !!sourceDraft && !!resolveBoundPlanDraftCheckpoint(
        { runtimeV2Checkpoints: checkpointMap as Record<string, unknown> | undefined },
        sourceDraft,
        { workspaceKey: input.runScopeKey, sessionKey: input.runSessionKey, sessionEpoch: runSessionEpoch,
          clientSubmissionId: admissionTurn?.clientSubmissionId || input.turnId, turnId: input.turnId },
      )
  ));
  const investigationId = input.sourceInvestigationTurnId;
  const investigation = !checkpoint && !approvedPlanContinuation && input.runtimeRunIntent === "execute" && investigationId &&
    investigationId !== input.turnId && checkpointMap && typeof checkpointMap === "object"
    ? normalizeRuntimeV2Checkpoint((checkpointMap as Record<string, unknown>)[investigationId], {
      sessionKey: input.runSessionKey, sessionEpoch: runSessionEpoch, turnId: investigationId,
    }) : null;
  const sourceInvestigation = investigation?.aggregate.strategy === "analyze" &&
    investigation.owner.workspaceKey === input.runScopeKey && investigation.aggregate.terminalOutcome?.resultKind === "success"
    ? admissionState.conversationTurns.find(turn => turn.id === investigation.owner.turnId) : undefined;
  const investigationFiles = sourceInvestigation ? [...new Set(investigation?.aggregate.evidence
    .filter(item => item.kind === "source" && item.version)
    .map(item => item.target))].slice(-8) : [];
  const restoredStrategy = checkpoint?.aggregate.strategy;
  const restoredReadOnlyStrategy = restoredStrategy === "chat" || restoredStrategy === "analyze" ? restoredStrategy : undefined;
  const requiredCapabilities = input.semanticIntent?.requiredCapabilities;
  const hasCanvasFileReferences = input.attachedFilesSnapshot.some(isCanvasFileReference);
  if (hasCanvasFileReferences) input.preparedChatAnswer?.dispose?.();
  const localContextLimit = admissionState.config.activeProfile === "local" ? admissionState.config.local?.contextLimit : undefined;
  // Leave most of the configured input budget for the user request, instructions and tools.
  const canvasPreviewBudgetChars = hasCanvasFileReferences && localContextLimit !== undefined
    ? Math.floor(computeContextBudgets(localContextLimit).inputBudget * 0.75)
    : undefined;
  const origin = input.options as { remoteWebSubmission?: boolean; suppressFullAccess?: boolean } | undefined;
  const localGrant = admissionState.fullAccess === true && !origin?.suppressFullAccess;
  const globalFileAccess = localGrant && !input.runWorkspace && input.runScopeKey === GLOBAL_CHAT_KEY &&
    !!input.runSessionId && input.runSessionKey === resolveGlobalChatSessionKey(input.runSessionId);
  const runnerKind = resolveRuntimeV2VisibleRunnerKind({
    globalFileAccess,
    effectiveIntent: input.effectiveRunIntent,
    runtimeIntent: input.runtimeRunIntent,
    runWorkspace: input.runWorkspace,
    hasAttachedFiles: !!(input.mentionSnapshot.length || input.attachedFilesSnapshot.length),
    requiredCapabilities,
    checkpointStrategy: restoredReadOnlyStrategy,
  });
  const explicitSkill = hasExplicitSkillInvocation(input.text);
  const prepareWorkspace = runnerKind !== "chat" || explicitSkill;
  const bareChat = runnerKind === "chat" && requiredCapabilities?.length === 0 && !explicitSkill &&
    !input.currentImages.length && !input.shouldExecuteOnceFromReplyOption && !hasCanvasFileReferences;
  const scopedCodeRead = runnerKind === "workspace_read" && requiredCapabilities !== undefined;
  const includeProjectBaseline = runnerKind !== "chat" && !reusePlanContext && !scopedCodeRead;
  // A restored Turn's immutable objective wins over a missing or looser
  // resubmission context. Legacy objective fields stay absent, never borrowed.
  const lexicalReadGuards = !checkpoint
    ? inferExplicitWorkspaceReadGuardsFromText(admissionTurn?.userPrompt || "")
    : { forbiddenWorkspaceRead: false, approvalRequiredWorkspaceRead: false };
  const mergeGuardCapabilities = <T extends string>(
    base: readonly T[] | undefined,
    extra: boolean,
    cap: T,
  ): readonly T[] | undefined => {
    if (!extra) return base;
    return [...new Set([...(base || []), cap])];
  };
  const capabilityRestrictions = checkpoint ? checkpoint.aggregate.objective.capabilityRestrictions : approvedPlanContinuation
    ? mergeGuardCapabilities(
        [...new Set([...(sourcePlan?.aggregate.objective.capabilityRestrictions || []), ...(input.semanticIntent?.forbiddenCapabilities || [])])],
        lexicalReadGuards.forbiddenWorkspaceRead,
        "workspace_read",
      )
    : mergeGuardCapabilities(
        input.inheritedRestrictions?.length
          ? [...new Set([...input.inheritedRestrictions, ...(input.semanticIntent?.forbiddenCapabilities || [])])]
          : input.semanticIntent?.forbiddenCapabilities,
        lexicalReadGuards.forbiddenWorkspaceRead,
        "workspace_read",
      );
  const approvalRequiredCapabilities = checkpoint ? checkpoint.aggregate.objective.approvalRequiredCapabilities : approvedPlanContinuation
    ? mergeGuardCapabilities(
        [...new Set([...(sourcePlan?.aggregate.objective.approvalRequiredCapabilities || []), ...(input.semanticIntent?.approvalRequiredCapabilities || [])])],
        lexicalReadGuards.approvalRequiredWorkspaceRead,
        "workspace_read",
      )
    : mergeGuardCapabilities(
        input.inheritedApprovals?.length
          ? [...new Set([...input.inheritedApprovals, ...(input.semanticIntent?.approvalRequiredCapabilities || [])])]
          : input.semanticIntent?.approvalRequiredCapabilities,
        lexicalReadGuards.approvalRequiredWorkspaceRead,
        "workspace_read",
      );
  // Bootstrap reads have no exact-call approval resolver. Defer project and
  // attachment content to ordinary authorized tools when this Turn requires it.
  const deferWorkspaceReads = normalizeTurnCapabilityRestrictions(capabilityRestrictions).includes("workspace_read") ||
    normalizeTurnApprovalCapabilities(approvalRequiredCapabilities).includes("workspace_read");
  // The catalog can use already discovered schemas. Contacting servers
  // during bootstrap cannot go through per-call approval.
  const canRefreshMcp = runnerKind !== "chat" && !deferWorkspaceReads &&
    ![...(capabilityRestrictions || []), ...(approvalRequiredCapabilities || [])].some(
      capability => capability === "network" || capability === "external_interaction",
    );
  const mcp = !canRefreshMcp ? "cached" : approvedPlanContinuation || !requiredCapabilities ||
    requiredCapabilities.includes("external_interaction") ? "discover" : "auto";
  const deferredReferences = deferWorkspaceReads ? [
    ...input.mentionSnapshot.map((path) => ({ path })),
    ...input.attachedFilesSnapshot.flatMap((entry) => {
      if (isCanvasFileReference(entry) && !isCanvasFileReferenceForWorkspace(entry, input.runWorkspace)) {
        input.markUserContextItemFailed(entry.path);
        return [];
      }
      const file = normalizeAttachedFile(entry);
      return [{ path: file.path, ...(file.workspace ? { workspace: file.workspace } : {}), ...(file.sourcePath ? { sourcePath: file.sourcePath } : {}) }];
    }),
  ] : [];
  const attachmentContext = deferWorkspaceReads ? {
    userContent: deferredReferences.length ? [
      input.text,
      "[deferred_user_context]",
      "These are file references only. Their contents have not been read. Ordinary tool authorization, including this Turn's restrictions and review requirements, still applies.",
      JSON.stringify(deferredReferences),
    ].join("\n\n") : input.text,
    canvasFileContext: undefined,
  } : await (phaseRunners.buildAttachmentContext || buildSubmitAttachmentContext)({
    text: input.text,
    mentions: input.mentionSnapshot,
    files: input.attachedFilesSnapshot,
    runSessionKey: input.runSessionKey,
    runWorkspace: input.runWorkspace,
    preferredLanguage: input.preferredLanguage,
    referenceCodeMentionsOnly: requiredCapabilities !== undefined && !!input.runWorkspace,
    canvasPreviewBudgetChars,
    markUserContextItemFailed: input.markUserContextItemFailed,
    ingestAttachmentFile: input.ingestAttachmentFile,
    readFile: input.readFile,
    readFileWindow: input.readFileWindow,
    readDocument: input.readDocument,
    analyzeTabularDocument: input.analyzeTabularDocument,
  });
  userContent = attachmentContext.userContent;

  const taskFlowForSummaries = input.sessionGet().taskFlow;
  const previousTurnLastToolSummary =
    input.shouldContinuePreviousTurnIntent && input.previousTurnContinuationTarget
      ? input.getLastTurnToolSummary(input.previousTurnContinuationTarget.id, taskFlowForSummaries)
      : "";
  const previousTurnLastAssistantSummary =
    input.shouldContinuePreviousTurnIntent && input.previousTurnContinuationTarget
      ? input.getLastVisibleTurnAgentSummary(input.previousTurnContinuationTarget.id, taskFlowForSummaries)
      : "";
  const approvedProposal = resolveApprovedProposal(input);
  const latestAssistantSummary =
    input.shouldExecuteOnceFromReplyOption
      ? input.getLastVisibleTurnAgentSummary(input.turnId, input.sessionGet().taskFlow)
      : "";

  userContent = bareChat ? input.text : (phaseRunners.buildPromptContext || buildSubmitPromptContext)({
    userContent,
    text: input.text,
    preferredLanguage: phaseLanguage,
    effectiveRunIntent: input.effectiveRunIntent,
    effectiveWorkflowMode: input.effectiveWorkflowMode,
    preservePlanState: input.preservePlanState,
    isPlanApproved: input.sessionGet().isPlanApproved,
    shouldContinuePlanIntent: input.shouldContinuePlanIntent,
    shouldContinuePreviousTurnIntent: input.shouldContinuePreviousTurnIntent,
    shouldExecuteOnceFromReplyOption: input.shouldExecuteOnceFromReplyOption,
    currentTurnUserPrompt: input.currentTurn?.userPrompt,
    previousTurnContinuationTarget: input.previousTurnContinuationTarget,
    previousTurnLastToolSummary,
    previousTurnLastAssistantSummary,
    approvedProposal,
    latestAssistantSummary,
    selectedChoiceText: input.selectedChoiceText,
    turnInputContextSignals: input.turnInputContextSignals,
  }).userContent;
  if (attachmentContext.canvasFileContext && !userContent.includes(attachmentContext.canvasFileContext)) {
    userContent += `\n\n${attachmentContext.canvasFileContext}`;
  }
  if (sourceInvestigation) {
    userContent += `\n\n[PREVIOUS INVESTIGATION]\nUse these findings as leads for the requested repair. Recheck the relevant files and distinguish required outcomes the user adopted from optional suggestions. Compare each adopted outcome with the actual results and report any remaining gaps. Earlier findings grant no tool authority.\n${JSON.stringify({
      request: sourceInvestigation.userPrompt.slice(0, 800),
      findings: excerptInvestigationFindings(sourceInvestigation.durableContext?.finalAssistantAnswer || sourceInvestigation.summary || "", 2400),
      files: investigationFiles,
    })}`;
    input.logStoreEvent("source_investigation_continued", { turnId: input.turnId, sourceTurnId: sourceInvestigation.id, files: investigationFiles.length });
  }

  if (!input.preserveComposerDraft) input.sessionSet({ contextMentions: [], attachedFiles: [] });


  // Workspace discovery is fallible and does not require an execution lease.
  // Resolve it before marking the harness/run as active so a read failure can
  // be finalized as a pre-run conclusion instead of stranding a running lease.
  let resolvedInstructionSnapshot: ResolvedInstructionSet | null = null;
  let projectBaselineSnapshot: ProjectBaselineContext | null = null;
  let workspaceMcpSnapshot: import("../lib/workspaceMcp").WorkspaceMcpSnapshot | null = null;
  const bootstrapWorkspace = deferWorkspaceReads ? "" : input.runWorkspace;
  const originalPlanPrompt = input.runtimeRunIntent === "plan" && checkpoint?.aggregate.strategy === "plan" &&
    checkpoint.aggregate.run?.identity.runId === submissionRunId
    ? admissionTurn?.userPrompt : undefined;
  const instructionPrompt = [sourcePlan?.aggregate.objective.text || originalPlanPrompt, input.text]
    .filter((part, index, parts) => part && parts.indexOf(part) === index).join("\n");
  if (deferWorkspaceReads) input.logStoreEvent("workspace_read_bootstrap_deferred", {
    turnId: input.turnId,
    referenceCount: deferredReferences.length,
  });
  if (prepareWorkspace && input.refreshWorkspaceAdmission) {
    const admissionRefreshStartedAt = input.nowMs();
    try {
      const restored = checkpoint?.aggregate.objective.completionRequirement;
      const avoidUnityEditor = checkpoint ? restored?.kind === "workspace_change" && restored.avoidUnityEditor
        : unityEditorPreference(admissionTurn?.userPrompt || input.text)?.avoidUnityEditor;
      const admission = await input.refreshWorkspaceAdmission(
        bootstrapWorkspace,
        instructionPrompt,
        { includeProjectBaseline, mcp, ...(avoidUnityEditor ? { avoidUnityEditor } : {}) },
      );
      resolvedInstructionSnapshot = admission.instructions;
      projectBaselineSnapshot = deferWorkspaceReads ? null : admission.baseline;
      workspaceMcpSnapshot = admission.mcpSnapshot || null;
      input.logStoreEvent("workspace_admission_refreshed", {
        turnId: input.turnId,
        workspace: bootstrapWorkspace || "global",
        sourceCount: resolvedInstructionSnapshot?.sources.length || 0,
        skillCount: resolvedInstructionSnapshot?.skillCatalog?.entries.length || 0,
        baselineFingerprint:
          projectBaselineSnapshot?.fingerprints.overall || null,
        warnings: [...(admission.warnings || [])],
        elapsedMs: Math.round(input.nowMs() - admissionRefreshStartedAt),
        reusedPlanContext: reusePlanContext,
      });
    } catch (error) {
      input.logStoreEvent("workspace_admission_refresh_failed", {
        turnId: input.turnId,
        workspace: input.runWorkspace || "global",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  } else if (prepareWorkspace && input.refreshWorkspaceContext) {
    const instructionRefreshStartedAt = input.nowMs();
    try {
      resolvedInstructionSnapshot = await input.refreshWorkspaceContext(
        bootstrapWorkspace,
        instructionPrompt,
      );
      input.logStoreEvent("workspace_instructions_refreshed", {
        turnId: input.turnId,
        workspace: bootstrapWorkspace || "global",
        sourceCount: resolvedInstructionSnapshot?.sources.length || 0,
        skillCount: resolvedInstructionSnapshot?.skillCatalog?.entries.length || 0,
        explicitSkillIds:
          resolvedInstructionSnapshot?.skillCatalog?.explicitSkillIds || [],
        elapsedMs: Math.round(
          input.nowMs() - instructionRefreshStartedAt,
        ),
      });
    } catch (error) {
      // Instruction discovery is advisory bootstrap I/O. Do not borrow the
      // live UI projection because it may already belong to another workspace.
      // Ordinary source tools can continue the Turn without an instruction
      // snapshot.
      input.logStoreEvent("workspace_instructions_refresh_failed", {
        turnId: input.turnId,
        workspace: input.runWorkspace || "global",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (prepareWorkspace && !deferWorkspaceReads && includeProjectBaseline && !input.refreshWorkspaceAdmission && input.refreshProjectBaseline) {
    const baselineRefreshStartedAt = input.nowMs();
    try {
      projectBaselineSnapshot = await input.refreshProjectBaseline(
        input.runWorkspace,
      );
      input.logStoreEvent("project_baseline_refreshed", {
        turnId: input.turnId,
        workspace: input.runWorkspace || "global",
        fingerprint: projectBaselineSnapshot?.fingerprints.overall || null,
        elapsedMs: Math.round(input.nowMs() - baselineRefreshStartedAt),
      });
    } catch (error) {
      input.logStoreEvent("project_baseline_refresh_failed", {
        turnId: input.turnId,
        workspace: input.runWorkspace || "global",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Runtime consumes the typed baseline. Keep the legacy tree only as a
  // compatibility fallback when baseline construction was unavailable.
  let workspaceTree: string | null = null;
  if (prepareWorkspace && !deferWorkspaceReads && includeProjectBaseline && !projectBaselineSnapshot) {
    const workspaceTreeStartedAt = input.nowMs();
    workspaceTree = await input.getWorkspaceTree(input.runWorkspace);
    input.logStoreEvent("workspace_tree_ready", {
      turnId: input.turnId,
      workspace: input.runWorkspace || "global",
      chars: workspaceTree.length,
      elapsedMs: Math.round(input.nowMs() - workspaceTreeStartedAt),
      source: "legacy_fallback",
    });
  }

  // Bootstrap work above intentionally runs without an execution lease. A
  // workspace clear/delete can remove this Session while an attachment,
  // instruction refresh, or workspace discovery promise is pending. Key presence alone is
  // insufficient because a recreated Session may reuse it: require the exact
  // runtime generation captured before the first await.
  if (!input.hasSessionRuntimeOwnership(initialRuntimeOwnerToken)) {
    input.elapsedTimer.dispose();
    input.logStoreEvent("submit_bootstrap_skipped_stale_session_owner", {
      sessionKey: input.runSessionKey,
      turnId: input.turnId,
      runId: submissionRunId,
    });
    return;
  }

  // Cancellation can close a still-owned durable Turn during bootstrap. Check
  // its structured terminal fact after the owner-generation gate and before
  // acquiring any execution capability.
  const terminalTurn = (input.sessionGet().runtimeEvents || []).find((event) =>
    isTerminalTurnEvent(event) &&
    event.threadId === input.runSessionKey &&
    event.turnId === input.turnId
  );
  if (terminalTurn) {
    let handoffRollbackDisposition: TerminalPlanHandoffRollbackDisposition =
      "not_handoff_pending";
    let handoffRollbackRunId = submissionRunId;
    input.sessionSet((state: TState) => {
      const reservedLease = state.planLifecycle?.status === "handoff_pending" &&
        state.planLifecycle.sessionKey === input.runSessionKey &&
        state.planLifecycle.executionLease?.executionTurnId === input.turnId
        ? state.planLifecycle.executionLease
        : null;
      handoffRollbackRunId = String(input.runIdOverride || "").trim() ||
        reservedLease?.executionRunId ||
        submissionRunId;
      const rollback = projectTerminalPlanExecutionHandoffRollback({
        state,
        sessionKey: input.runSessionKey,
        turnId: input.turnId,
        runId: handoffRollbackRunId,
        parentRunId: String(input.parentRunIdOverride || "").trim()
          ? submissionParentRunId
          : undefined,
        timestampMs: input.nowMs(),
      });
      handoffRollbackDisposition = rollback.disposition;
      return rollback.patch;
    });
    input.elapsedTimer.dispose();
    input.logStoreEvent("submit_bootstrap_skipped_terminal_turn", {
      sessionKey: input.runSessionKey,
      turnId: input.turnId,
      runId: submissionRunId,
      terminalType: terminalTurn.type,
      terminalResultKind: terminalTurn.type === "turn.completed"
        ? terminalTurn.resultKind || "success"
        : "error",
      planHandoffRollbackDisposition: handoffRollbackDisposition,
      planHandoffRollbackRunId: handoffRollbackRunId,
    });
    return;
  }

  const latestHarnessRunMarker = input.readHarnessRunMarker();
  const currentHarnessInstanceId = input.getCurrentHarnessInstanceId();
  const expectedHarnessRunMarker =
    latestHarnessRunMarker &&
    latestHarnessRunMarker.instanceId === currentHarnessInstanceId &&
    latestHarnessRunMarker.sessionKey !== input.runSessionKey
      ? latestHarnessRunMarker
      : initialExpectedHarnessRunMarker;

  const runLease = (phaseRunners.startRunLease || startSubmitRunLease)({
    userContent,
    canonicalUserText: input.text,

    currentImages: input.currentImages,
    runSessionKey: input.runSessionKey,
    runWorkspace: input.runWorkspace,
    runSessionId: input.runSessionId,
    turnId: input.turnId,
    effectiveRunIntent: input.effectiveRunIntent,
    runtimeRunIntent: input.runtimeRunIntent,


    subagentPreference: input.turnInputContextSignals.subagentPreference,
    parentRunIdOverride: input.parentRunIdOverride,
    runIdOverride: submissionRunId,
    getRuntimeSnapshot: () => ({
      agentMessagesLength: input.sessionGet().agentMessages.length,
      planStage: input.sessionGet().planStage,
      isPlanApproved: input.sessionGet().isPlanApproved,
      harnessRunMarker: input.sessionGet().harnessRunMarker ?? null,
    }),
    appendAgentMessage: (message: AgentMessage) => {
      input.sessionSet((s: TState) => ({ agentMessages: [...s.agentMessages, message] }));
    },
    createAbortController: input.createAbortController,
    setAbortController: (abortController: TAbortController) => {
      input.sessionSet({ abortController });
    },

    getCurrentHarnessInstanceId: input.getCurrentHarnessInstanceId,
    expectedHarnessRunMarker,
    acquireHarnessRunMarker: input.acquireHarnessRunMarker,
    setHarnessRunMarker: (harnessRunMarker: HarnessRunMarker) => {
      input.sessionSet({ harnessRunMarker });
    },
  } satisfies StartSubmitRunLeaseInput<TAbortController>);
  submissionParentRunId = runLease.parentRunId;
  acquiredRunOwner = {
    harnessRunId: runLease.harnessRunMarker.runId,
    runId: runLease.runId,
    parentRunId: runLease.parentRunId,
    instanceId: runLease.harnessRunMarker.instanceId,
    startedAt: runLease.harnessRunMarker.startedAt,
  };
  const hasPlanExecutionAdmissionFields = Boolean(
    input.planExecutionLeaseId || input.planExecutionInstructionHash,
  );
  const livePlanLifecycle = input.sessionGet().planLifecycle;
  const liveExecutionLease = livePlanLifecycle?.executionLease || null;
  const runMatchesReservedPlanAttempt =
    livePlanLifecycle?.status === "handoff_pending" &&
    !!liveExecutionLease &&
    liveExecutionLease.executionTurnId === input.turnId &&
    liveExecutionLease.executionRunId === runLease.runId &&
    liveExecutionLease.parentRunId === runLease.parentRunId;
  const mustAdmitPlanExecution =
    input.requiresPlanExecutionAdmission === true ||
    hasPlanExecutionAdmissionFields ||
    runMatchesReservedPlanAttempt;
  // A live, exact lifecycle reservation is authoritative even if a caller
  // omitted the duplicated transport fields. Conversely, a caller cannot
  // downgrade a required Plan admission to a generic Run merely by omitting
  // one or both fields.
  const planExecutionLeaseId = String(
    input.planExecutionLeaseId ||
      (runMatchesReservedPlanAttempt ? liveExecutionLease?.executionLeaseId : "") ||
      "",
  ).trim();
  const planExecutionInstructionHash = String(
    input.planExecutionInstructionHash ||
      (runMatchesReservedPlanAttempt ? liveExecutionLease?.instructionHash : "") ||
      "",
  ).trim();
  dispatchedPlanExecutionLeaseId = planExecutionLeaseId || dispatchedPlanExecutionLeaseId;
  const planExecutionAdmission = mustAdmitPlanExecution
    ? !planExecutionLeaseId || !planExecutionInstructionHash
      ? { ok: false, reason: "plan_execution_admission_fields_incomplete" } as const
      : commitPlanExecutionRunAdmission<TState>({
          text: input.text,
          sessionKey: input.runSessionKey,
          turnId: input.turnId,
          runId: runLease.runId,
          parentRunId: runLease.parentRunId,
          harnessRunMarker: runLease.harnessRunMarker,
          required: true,
          planExecutionLeaseId,
          planExecutionInstructionHash,
          at: input.nowMs(),
          sessionSet: input.sessionSet,
          persistHarnessRunMarkerIfOwned: input.persistHarnessRunMarkerIfOwned,
        })
    : { ok: true, disposition: "not_applicable", planExecution: null } as const;
  if (!planExecutionAdmission.ok) {
    throw new Error(`PLAN_EXECUTION_ADMISSION_REJECTED: ${planExecutionAdmission.reason}`);
  }


  // Resolve a native working directory only for an admitted local file task.
  // Session identity, project discovery and connector scopes stay global.
  const globalChatRoot = globalFileAccess && (runnerKind === "execute" || runnerKind === "workspace_read")
    ? await getChatTempRoot(input.runSessionKey) : undefined;
  const resumeOptions = input.options as { executionResumeRequestId?: string; reuseCurrentTurn?: boolean } | undefined;
  const loadedSkillCatalog = resolvedInstructionSnapshot?.skillCatalog || null;
  let effectiveSkillCatalog = loadedSkillCatalog;
  if (loadedSkillCatalog?.entries.length) {
    rememberRunContinuity(submissionRunId, {
      workspace: input.runWorkspace,
      skillCatalog: loadedSkillCatalog,
    });
  } else if (
    resumeOptions?.executionResumeRequestId ||
    (resumeOptions?.reuseCurrentTurn && checkpoint?.aggregate.run?.identity.runId === submissionRunId)
  ) {
    const cachedContinuity = getRunContinuity(submissionRunId);
    if (
      cachedContinuity?.workspace === input.runWorkspace &&
      cachedContinuity.skillCatalog?.entries.length
    ) {
      effectiveSkillCatalog = cachedContinuity.skillCatalog;
      input.logStoreEvent("runtime_v2_skill_catalog_restored_from_continuity", {
        turnId: input.turnId,
        runId: submissionRunId,
        workspace: input.runWorkspace || "global",
        skillCount: cachedContinuity.skillCatalog.entries.length,
      });
    }
  }
  const context = (phaseRunners.createRuntimeContext || createSubmitRuntimeContext)({
    turnId: input.turnId,
    uiDisplayTurnId: input.uiDisplayTurnId,
    runWorkspace: input.runWorkspace,
    runSessionKey: input.runSessionKey,
    runSessionEpoch,
    fullAccess: localGrant && !!(input.runWorkspace || globalChatRoot),
    globalChatRoot,
    runSessionId: input.runSessionId,
    runScopeKey: input.runScopeKey,
    phaseLanguage,
    effectiveRunIntent: input.effectiveRunIntent,
    runtimeRunIntent: input.runtimeRunIntent,
    capabilityRestrictions,
    approvalRequiredCapabilities,
    requiredCapabilities,
    restoredReadOnlyStrategy,
    preparedChatAnswer: hasCanvasFileReferences ? undefined : input.preparedChatAnswer,
    preparedWorkspaceRead: checkpoint || hasCanvasFileReferences ? undefined : input.preparedWorkspaceRead,
    sourceInvestigationTurnId: sourceInvestigation?.id,
    semanticIntent: input.semanticIntent?.acceptanceChecks?.length ? {
      ...input.semanticIntent,
      acceptanceChecks: input.semanticIntent.acceptanceChecks.filter(check =>
        check.source === "currentRequest" || (sourceInvestigation && check.source === "previousInvestigation" &&
          (sourceInvestigation.durableContext?.finalAssistantAnswer || sourceInvestigation.summary || "").includes(check.excerpt))),
    } : input.semanticIntent,


    effectiveCommandDirective: input.effectiveCommandDirective,
    options: input.options,
    attachedFilesSnapshot: input.attachedFilesSnapshot,
    mentionSnapshot: input.mentionSnapshot,
    workspaceTree,
    workspaceInstructionContext: renderResolvedInstructionContext(
      resolvedInstructionSnapshot,
    ),
    planPurpose: (() => {
      const explicitPurpose = (input.options as { planPurpose?: unknown } | undefined)?.planPurpose;
      if (explicitPurpose === "rules") return "rules" as const;
      if (checkpoint?.aggregate.planInterviewMode) return checkpoint.aggregate.planPurpose;
      if (isPlanInterviewMode((input.options as { planInterviewMode?: unknown } | undefined)?.planInterviewMode)) return undefined;
      if (explicitPurpose === "plan") return "plan" as const;
      if (input.runtimeRunIntent === "plan") {
        const turnPrompt = input.sessionGet().conversationTurns.find((turn: ConversationTurn) => turn.id === input.turnId)?.userPrompt || "";
        if (!parseGrillMeCommand(turnPrompt) && requestsExplicitPlanInterview(turnPrompt)) {
          return "plan" as const;
        }
      }
      return undefined;
    })(),
    planInterviewMode: (() => {
      if (input.runtimeRunIntent !== "plan") return undefined;
      if (checkpoint?.aggregate.planInterviewMode) return checkpoint.aggregate.planInterviewMode;
      const explicitMode = (input.options as { planInterviewMode?: unknown } | undefined)?.planInterviewMode;
      if (isPlanInterviewMode(explicitMode)) return explicitMode;
      const turnPrompt = input.sessionGet().conversationTurns.find((turn: ConversationTurn) => turn.id === input.turnId)?.userPrompt || "";
      return parseGrillMeCommand(turnPrompt) ? "grill" as const : undefined;
    })(),
    allowVoluntaryPlanQuestions: input.runtimeRunIntent === "plan" &&
      (input.options as { planPurpose?: unknown } | undefined)?.planPurpose !== "rules",
    sourcePlanDraft: input.sessionGet().conversationTurns.find((turn: ConversationTurn) => turn.id === input.turnId)?.sourcePlanDraft ||
      (input.options as { sourcePlanDraft?: import("../lib/planDrafts").PlanDraftRecord } | undefined)?.sourcePlanDraft,
    approvedPlanContinuation,
    projectBaselineContext: projectBaselineSnapshot,
    skillCatalog: effectiveSkillCatalog,
    workspaceMcpSnapshot,
    networkRead: input.sessionGet().conversationTurns.find(
      (turn: ConversationTurn) => turn.id === input.turnId,
    )?.networkRead,
    abortCtrl: runLease.abortController,
    timerInterval: input.elapsedTimer.timerInterval,
    sendStartedAt: input.sendStartedAt,
    harnessRunId: runLease.harnessRunMarker.runId,
    planExecution: planExecutionAdmission.planExecution,
    turnInputContextSignals: input.turnInputContextSignals,
    turnAgentMessagesStart: runLease.turnAgentMessagesStart,
    getElapsedSeconds: input.elapsedTimer.getElapsedSeconds,
    PLAN_EXECUTION_PROGRESS_DEFAULT_MAX_ITERATIONS: input.PLAN_EXECUTION_PROGRESS_DEFAULT_MAX_ITERATIONS,
    PROVIDER_COMPATIBILITY_FORCE_XML_TTL_MS: input.PROVIDER_COMPATIBILITY_FORCE_XML_TTL_MS,
    PROVIDER_COMPATIBILITY_NATIVE_RECOVERY_SUCCESS_STREAK: input.PROVIDER_COMPATIBILITY_NATIVE_RECOVERY_SUCCESS_STREAK,
  } satisfies CreateSubmitRuntimeContextInput);

  (phaseRunners.startStreamingUi || startSubmitStreamingUi)({
    context,
    sessionGet: input.sessionGet,
    sessionSet: input.sessionSet,
    nextTaskId: input.nextTaskId,
    currentImageCount: input.currentImages.length,
    contextSignals: input.turnInputContextSignals,
    effectiveIntentSummary: input.effectiveIntentSummary,
    isHidden: input.isHidden,
    createVisibleTurnForHiddenMessage: input.createVisibleTurnForHiddenMessage,
  } satisfies StartSubmitStreamingUiInput);

  const runtimeSettlement = await (phaseRunners.runRuntime || runSubmitRuntime)({
    get: input.sessionGet,
    set: input.sessionSet,
    getSessionRevisionToken: input.getSessionRevisionToken,
    context,
    sanitizeTaskBlocksForPersist: input.sanitizeTaskBlocksForPersist,
    buildSessionRuntimeSnapshot: input.buildSessionRuntimeSnapshot,
    publishOwnerScopedRuntimeProjection: input.publishOwnerScopedRuntimeProjection,
    logStoreEvent: input.logStoreEvent,
    persistSessionRecord: withSubmitSessionPersistenceOwner(
      saveProjectSession,
      () => input.hasSessionRuntimeOwnership(initialRuntimeOwnerToken),
    ),
    appendCheckpointEvent: withSubmitSessionAppendOwner(
      appendProjectSessionCheckpointEvent,
      () => input.hasSessionRuntimeOwnership(initialRuntimeOwnerToken),
    ),
  } satisfies RunSubmitRuntimeInput);
  if (
    runtimeSettlement?.disposition === "projected" &&
    runtimeSettlement.outcome.status === "paused" &&
    acquiredRunOwner
  ) {
    const pauseDisposition = await settleProjectedRuntimePause({
      request: input,
      settlement: runtimeSettlement,
      owner: acquiredRunOwner,
      abortController: runLease.abortController,
      runtimeOwnerToken: initialRuntimeOwnerToken,
    });
    if (pauseDisposition !== "settled") {
      input.logStoreEvent("runtime_projected_pause_settlement_skipped", {
        sessionKey: input.runSessionKey,
        turnId: input.turnId,
        runId: runtimeSettlement.identity.runId,
        reason: pauseDisposition,
      });
    }
  } else if (runtimeSettlement?.disposition === "projection_failed" && acquiredRunOwner) {
    await reconcileSubmitWorkflowProjectionFailure({
      request: input,
      settlement: runtimeSettlement,
      owner: acquiredRunOwner,
      abortController: runLease.abortController,
      runtimeOwnerToken: initialRuntimeOwnerToken,
    });
  } else if (runtimeSettlement?.disposition === "superseded") {
    input.logStoreEvent("runtime_settlement_superseded", {
      sessionKey: input.runSessionKey,
      turnId: input.turnId,
      runId: runtimeSettlement.identity.runId,
      reason: runtimeSettlement.reason,
      currentOwner: runtimeSettlement.currentOwner,
    });
  }
  } catch (error) {
    await finalizeSubmitBootstrapFailure(input, error, {
      submissionRunId: acquiredRunOwner?.runId || submissionRunId,
      parentRunId: acquiredRunOwner?.parentRunId ?? submissionParentRunId,
      acquired: acquiredRunOwner,
    });
  } finally {
    input.preparedChatAnswer?.dispose?.();
    releasePlanExecutionDispatch(dispatchedPlanExecutionLeaseId);
  }
}

export function startSubmitAsyncWorkflowRun<
  TState extends SubmitAsyncWorkflowRunState,
  TAbortController extends AbortController,
>(
  input: StartSubmitAsyncWorkflowRunInput<TState, TAbortController>,
): Promise<void> {
  // Includes background sessions and terminal persistence, even on failure.
  return duringDevelopmentRun(() => runSubmitAsyncWorkflowRun(input));
}
