import type { AttachedFile } from "../lib/attachments";
import type { SkillCatalogSnapshot } from "../lib/agentSkills";
import type { FeishuRemoteContext } from "../lib/remoteContextTypes";
import type { CommandDirective, ResolvedRunIntent } from "../lib/runIntent";
import type { SubmissionRuntimeContext } from "../lib/submissionRuntimeContracts";
import type { PlanExecutionRunProvenance } from "../lib/planExecutionProvenance";
import type { ProjectBaselineContext } from "../lib/projectBaseline";
import {
  normalizeTurnInputContextSignals,
  type TurnInputContextSignals,
} from "../lib/turnIntake";

export interface CreateSubmitRuntimeContextInput {
  turnId: string;
  uiDisplayTurnId: string;
  runWorkspace: string | undefined;
  runSessionKey: string;
  runSessionEpoch?: string;
  fullAccess?: boolean;
  globalChatRoot?: string;
  runSessionId: number | null | undefined;
  runScopeKey: string;
  phaseLanguage: "zh" | "en";
  effectiveRunIntent: ResolvedRunIntent;
  runtimeRunIntent: ResolvedRunIntent;
  capabilityRestrictions?: readonly import("../lib/turnCapabilities").TurnCapability[];
  approvalRequiredCapabilities?: readonly import("../lib/turnCapabilities").TurnCapability[];
  requiredCapabilities?: readonly import("../lib/turnCapabilities").TurnCapability[];
  restoredReadOnlyStrategy?: "chat" | "analyze";
  preparedChatAnswer?: import("../lib/submissionRuntimeContracts").RuntimeV2PreparedChatAnswer;
  preparedWorkspaceRead?: import("../lib/submissionRuntimeContracts").RuntimeV2PreparedWorkspaceRead;
  sourceInvestigationTurnId?: string;
  semanticIntent?: import("../lib/runIntent").SemanticTaskIntent;


  effectiveCommandDirective: CommandDirective | null;
  options: unknown;
  attachedFilesSnapshot: Array<AttachedFile | string>;
  mentionSnapshot: string[];
  remoteFeishu: FeishuRemoteContext | undefined;
  workspaceTree: string | null;
  workspaceInstructionContext?: string;
  planPurpose?: "plan" | "rules";
  planInterviewMode?: import("../lib/grillMe").PlanInterviewMode;
  allowVoluntaryPlanQuestions?: boolean;
  sourcePlanDraft?: import("../lib/planDrafts").PlanDraftRecord;
  approvedPlanContinuation?: import("../lib/runtime-v2/contracts").ApprovedWorkPlanContinuationReference;
  projectBaselineContext?: ProjectBaselineContext | null;
  skillCatalog?: SkillCatalogSnapshot | null;
  workspaceMcpSnapshot?: import("../lib/workspaceMcp").WorkspaceMcpSnapshot | null;
  networkRead?: import("../lib/networkRead").NetworkReadPolicy;
  abortCtrl: AbortController;
  timerInterval: unknown;
  sendStartedAt: number;
  harnessRunId: string;
  planExecution: PlanExecutionRunProvenance | null;
  /** First-admission payload facts; contains no image bytes. */
  turnInputContextSignals: TurnInputContextSignals;
  turnAgentMessagesStart: number;
  getElapsedSeconds: () => number;
  PLAN_EXECUTION_PROGRESS_DEFAULT_MAX_ITERATIONS: number;
  PROVIDER_COMPATIBILITY_FORCE_XML_TTL_MS: number;
  PROVIDER_COMPATIBILITY_NATIVE_RECOVERY_SUCCESS_STREAK: number;
}

export function createSubmitRuntimeContext(
  input: CreateSubmitRuntimeContextInput,
): SubmissionRuntimeContext {
  return {
    turnId: input.turnId,
    uiDisplayTurnId: input.uiDisplayTurnId,
    runWorkspace: input.runWorkspace,
    runSessionKey: input.runSessionKey,
    runSessionEpoch: input.runSessionEpoch,
    ...(input.fullAccess === true ? { fullAccess: true } : {}),
    ...(input.fullAccess && input.globalChatRoot && !input.runWorkspace
      ? { globalChatRoot: input.globalChatRoot } : {}),
    runSessionId: input.runSessionId,
    runScopeKey: input.runScopeKey,
    phaseLanguage: input.phaseLanguage,
    effectiveRunIntent: input.effectiveRunIntent,
    runtimeRunIntent: input.runtimeRunIntent,
    capabilityRestrictions: input.capabilityRestrictions,
    approvalRequiredCapabilities: input.approvalRequiredCapabilities,
    requiredCapabilities: input.requiredCapabilities,
    restoredReadOnlyStrategy: input.restoredReadOnlyStrategy,
    preparedChatAnswer: input.preparedChatAnswer,
    preparedWorkspaceRead: input.preparedWorkspaceRead,
    sourceInvestigationTurnId: input.sourceInvestigationTurnId,
    semanticIntent: input.semanticIntent,


    effectiveCommandDirective: input.effectiveCommandDirective,
    options: input.options,
    attachedFilesSnapshot: input.attachedFilesSnapshot,
    mentionSnapshot: input.mentionSnapshot,
    remoteFeishu: input.remoteFeishu,
    workspaceTree: input.workspaceTree,
    workspaceInstructionContext: String(
      input.workspaceInstructionContext || "",
    ),
    planPurpose: input.planPurpose,
    planInterviewMode: input.planInterviewMode,
    allowVoluntaryPlanQuestions: input.allowVoluntaryPlanQuestions,
    sourcePlanDraft: input.sourcePlanDraft,
    approvedPlanContinuation: input.approvedPlanContinuation,
    projectBaselineContext: input.projectBaselineContext || null,
    skillCatalog: input.skillCatalog || null,
    workspaceMcpSnapshot: input.workspaceMcpSnapshot || null,
    networkRead: input.networkRead,
    abortCtrl: input.abortCtrl,
    timerInterval: input.timerInterval,
    sendStartedAt: input.sendStartedAt,
    harnessRunId: input.harnessRunId,
    planExecution: input.planExecution
      ? Object.freeze({ ...input.planExecution })
      : null,
    turnInputContextSignals: normalizeTurnInputContextSignals(
      input.turnInputContextSignals,
    ),
    streamBuffer: null,
    thinkingInterceptor: null,
    turnAgentMessagesStart: input.turnAgentMessagesStart,
    getElapsedSeconds: input.getElapsedSeconds,
    agentBlockIdsCreatedThisRun: new Set<number>(),
    firstStreamTokenAt: null,
    streamTokenCount: 0,
    streamTextChars: 0,
    iterationStreamTokenCount: 0,
    iterationStreamTextChars: 0,
    runStreamTokenCount: 0,
    runStreamTextChars: 0,
    noFirstTokenNoticeTimer: null,
    currentStreamingBlockId: null,
    currentThoughtBlockId: null,
    thoughtStartTime: null,
    streamingAssistantDisplayBuffer: "",
    executionEvidenceDraftHeld: false,
    executionEvidenceDraftBuffer: "",
    understandingProgressBlockId: null,
    understandingProgressClosed: false,
    PLAN_EXECUTION_PROGRESS_DEFAULT_MAX_ITERATIONS: input.PLAN_EXECUTION_PROGRESS_DEFAULT_MAX_ITERATIONS,
    PROVIDER_COMPATIBILITY_FORCE_XML_TTL_MS: input.PROVIDER_COMPATIBILITY_FORCE_XML_TTL_MS,
    PROVIDER_COMPATIBILITY_NATIVE_RECOVERY_SUCCESS_STREAK: input.PROVIDER_COMPATIBILITY_NATIVE_RECOVERY_SUCCESS_STREAK,
  };
}
