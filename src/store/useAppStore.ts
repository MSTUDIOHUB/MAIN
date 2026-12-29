import { normalizeTurnCapabilityRestrictions, normalizeTurnApprovalCapabilities } from "../lib/turnCapabilities";
import { admittedSessionRun, captureSessionCaller, managedCaller, isCompleteSessionBase, sameSessionRun, sessionControlFailure,
  sessionRequiresHydration, staleCaller, staleTarget, type ManagedSessionCaller, type MainControlRequest, type SessionRunTarget } from "./managedSessionControl";
import { isStoredSessionRecord } from "../lib/sessionTypes";
import { logCollaboration } from "../lib/sessionCollaborationLog";
import { activeCollaboration, newSessionCollaboration, planningSessionTurn } from "../lib/sessionCollaboration";
import { stopCollaborationForTurn } from "./sessionCollaborationStop";
import { continueSessionCollaboration, restoredCollaboration, type CollaborationResume } from "./sessionCollaborationRecovery";
import { archiveEditedCancellation } from "./interruptedMessage";
import { resolvePlanDocumentFromAggregate, resolvePlanDraftFromAggregate, resolveSessionPlanDocument } from "../lib/planDocumentRecords";
import { normalizePlanDocumentRef, samePlanDocumentRef, type PlanDocumentRef } from "../lib/planDocuments";
import { createPlanFileAvailability, isPlanCleanupPending, isPlanDocumentAvailable, isPlanPreviewAvailable, planCleanupScope, planFileKey, planFileRevisionKey, planPreviewKey, type PlanFileAvailability } from "../lib/planFileAvailability";
import { selectLatestPlanCandidatePreview } from "../lib/chat/chatBlockVisibility";
import { normalizePlanDraftRecord } from "../lib/planDrafts";
import { resolvePlanDraftContinuationSource } from "./planDraftContinuation";
import {
  getContinuableApprovedWorkPlan,
  getApprovedWorkPlanContinuationCandidates,
  resolveApprovedWorkPlanContinuation,
  sameWorkPlanAuthority,
} from "./runtimeV2/approvedPlanContinuation";
import type { ApprovedWorkPlanContinuationReference } from "../lib/runtime-v2/contracts";
import type { RuntimeV2PlanAuthority } from "../lib/runtime-v2/workPlan";
import { normalizeKnowledgeReferences } from "../lib/knowledgeReferences";
import { getWorkspaceEngineManualBinding } from "../lib/engineManualBinding";
import { retireRemovedFeatures } from "../lib/retiredFeatureMigration";
import { createTerminalCredentialProjection } from "../lib/terminalCredentialHistory";
import { resolveSessionModeAffinity, normalizeSessionModeAffinity, buildStandardSessionDefaultTitle, type SessionModeAffinity, type SessionModeAffinityLike } from "../lib/mainModes";
import {
  captureNetworkReadFromState,
  createDefaultWebSearchServiceStatus,
  createDisabledNetworkReadPolicy,
  DEFAULT_WEB_SEARCH_PROVIDER,
  FOLLOW_DEFAULT_WEB_SEARCH_SELECTION,
  isBuiltinWebSearchEngine,
  normalizeNetworkRead,
  normalizeSessionWebSearchSelection,
  normalizeWebSearchProvider,
  type NetworkReadPolicy,
  type SessionWebSearchSelection,
  type WebSearchProvider,
  type WebSearchServiceStatus,
} from "../lib/networkRead";
import { MAX_CONCURRENT_MANAGED_WORKSPACE_SESSIONS } from "../lib/mainSelfControl";
import { createRuntimeV2ExecutionBlockerView, resolveRuntimeV2ExecutionBlocker, resolveRuntimeV2StructuredUserChoice, runtimeV2BlockerResumeIntent } from "./runtimeV2/executionBlocker";
import { installRuntimeV2ExecutionDecisionReplay } from "./runtimeV2/executionDecisionReplay";
import { reconcileRuntimeV2TimelineBlocks } from "./runtimeV2/projectionTimeline";
import { restoreCompletedTranscriptTail } from "./runtimeV2/restoreCompletedTranscript";
import { deriveStreamSettings } from "../lib/providerLaneSettings";
import { buildOpenAiCompatibleReasoningRequestExtras, extractProviderTokenUsage } from "../lib/streaming";
import { beginProviderUsageAttempt, type ProviderUsageOwner } from "../lib/providerTokenUsage";
// store/useAppStore.ts
// Zustand global state for Local Agent IDE
// All state that was previously scattered as useState in the monolith lives here.
import { create, type StateCreator } from "zustand";
import { bindSessionActions } from "./sessionActionPort";
import { createJSONStorage, persist, type PersistStorage, type StorageValue } from "zustand/middleware";
import type { AgentMessage, ContentPart } from "../lib/agentMessages";
import type { ToolReviewDecision } from "../lib/toolReviewDecision";
import type {
  ExecuteRecoveryMode,
  ForcedExecuteRecoveryRuntimeState,
} from "../lib/executeRecoveryTools";
import type { SessionAutoApproveScope } from "../lib/runtimeTools";
import {
  analyzeTabularDocument,
  clearProjectSessions,
  deleteChatTempPath,
  deletePlanFiles,
  deleteWorkspacePath,
  filterReturnedWorkspaceTranscript,
  getFileMetadata,
  getProjectSkeleton,
  getWebSearchServiceConfig,
  globSearch,
  ingestAttachmentFile,
  listDirectory,
  loadProjectSession,
  readChatTempFile,
  readDocument,
  readFile,
  readFileWindow,
  readPlanDocument,
  saveProjectSession,
  writeChatTempFile,
  writeFile,
  type GitDiffEntry,
  type KnowledgeBase,
  type ReadFileWindowResult,
  type ShellPermissionDecision,
} from "../lib/ipc";
import { buildShellPermissionApproval, suggestedShellPermissionRules } from "../lib/shellAutoApproval";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { setWorkspaceRoot as setWorkspaceRootIpc } from "../lib/ipc";
import { appendDebugLog } from "../lib/debugLog";
import { resolveStoreEventLogLevel, selectStoreLogData } from "../lib/storeLogLevel";
import { createRuntimeDebugLogFilter } from "../lib/runtimeDebugLog";
import {
  acquireHarnessRunMarker,
  consumePendingUncleanRestartDiagnostic,
  closeHarnessRunMarkerForSessionDeletion,
  getHarnessActionRunId,
  getCurrentHarnessInstanceId,
  matchesHarnessTerminalNotice,
  normalizeHarnessRunMarker,
  persistHarnessRunMarkerIfOwned,
  readHarnessRunMarker,
  settleHarnessRunMarkerIfOwned,
  type HarnessRunMarker,
} from "../lib/harnessCrashTelemetry";
import { normalizeContextMemoryState, type ContextMemoryState } from "../lib/contextMemory";
import {
  discoverAllMcpTools,
  registerStdioMcpServers,
  setMcpToolServerMap,
  stdioServerUrl,
  type MCPServer,
  type MCPTool, orderedMcpDiscovery,
} from "../lib/mcpClient";
import { inspectGlobalSkillPackage, promoteLegacySkillPackage } from "../lib/ipc";
import { globalSkillPackageId, migrateLegacySkillRegistrations, upsertGlobalSkillRegistration } from "../lib/globalSkillPackages";
import { applyGithubSkillPackageCandidate, type GithubSkillUpdateCandidate, type GithubSkillUpdateResult } from "../lib/githubSkillUpdates";
import { normalizeGithubSkillSource } from "../lib/githubSkillSource";
import { bindWorkspaceUnityIntegration } from "../lib/workspaceUnity";
import { bindWorkspaceUnityMcpView, resolveWorkspaceMcpView, workspaceUnityAvailability } from "../lib/workspaceMcp";
import { sanitizePlanArtifactContent } from "../lib/sanitize";
import { stripVisualObservationProtocolComments } from "../lib/sanitize";
import {
  loadResolvedInstructions,
  type InstructionSource,
  type ResolvedInstructionIo,
  type ResolvedInstructionSet,
} from "../lib/instructions";
import { resolveWorkspaceAdmissionSnapshot } from "../lib/workspaceAdmission";
import { projectBaselineIpcIo, workspaceAdmissionIpcIo } from "../lib/projectBaselineIpc";
import { buildProjectBaselineContext } from "../lib/projectBaseline";
import {
  parseProjectInitCommand,
  refreshApprovedProjectInitBlock,
  type ManagedProjectRulesPreference,
} from "../lib/projectInit";
import { isPlanInterviewMode, parseGrillMeCommand, requestsExplicitPlanInterview, type PlanInterviewMode } from "../lib/grillMe";
import { projectInitIpcIo } from "../lib/projectInitIpc";
import {
  loadHooksConfig,
  type HookDefinition,
  type HookExecutionRecord,
} from "../lib/hooks";
import {
  createWorkspaceInstructionProjectionOwner,
} from "./workspaceInstructionProjectionOwner";
import {
  type ConversationTurn,
  type ConversationTurnStatus,
  type DurableTurnContext,
  type NormalizedStreamState,
  type PlanArtifact,
  type PlanExecutionEvidenceEntry,
  type PlanExecutionProgressSnapshot,
  type PlanStage,
  type PlanTask,
  type RightPanelTab,
  canonicalizePlanArtifactPath,
  detectPlanArtifactKind,
  extractPlanTasks,
  getPlanArtifactTitle,
  isGenericConversationTitle,
  isConversationTurnRuntimeClosed,
  isPlanConversationTurn,
  looksLikeReasoningLeakTitle,
  normalizeResponseLanguagePolicy,
  normalizeConversationDisplayTitle,
  reconcilePlanTaskCompletion,
  resolveTurnResponseLanguage,
  summarizeAssistantText,
  validatePlanArtifactContent,
} from "../lib/workflowModels";
import { sanitizeRestoredPlanArtifacts } from "../lib/planArtifactRestore";
import {
  MAIN_THREAD_EVENT_SCHEMA_VERSION,
  appendRuntimeEvent,
  isRunTerminalEvent,
  isTerminalTurnEvent,
  normalizeEventStreamMode,
  normalizePersistedMainThreadEvent,
  normalizeToolFeedbackFormat,
  withEventSchema,
  type MainThreadEvent,
  type MainThreadEventInput,
  type LegacyFailedMainThreadEvent,
} from "../lib/turnEvents";
import {
  normalizeTurnRuntimeCheckpointMap,
  type TurnRuntimeCheckpointMap,
} from "../lib/turnRuntimeCheckpoint";
import {
  commitRuntimeV2EmergencyTerminalEnvelope,
  normalizeRuntimeV2Checkpoint,
  normalizeRuntimeV2CheckpointMap,
  serializeRuntimeV2CheckpointMap,
  type RuntimeV2CheckpointMap,
} from "../lib/runtime-v2/checkpoint";
import {
  normalizeRuntimeV2EmergencyTerminalEnvelopeMap,
  type RuntimeV2EmergencyTerminalEnvelopeMap,
} from "../lib/runtime-v2/emergencyTerminal";
import { createRuntimeV2CheckpointPort, withRuntimeV2SessionWriter } from "./runtimeV2/checkpointPort";
import { RUNTIME_V2_EVENT_SCHEMA_VERSION } from "../lib/runtime-v2/contracts";
import { recoverRuntimeV2TerminalCheckpoint, runtimeV2CompletedTurnElapsedSeconds, runtimeV2TerminalProjection } from "../lib/runtime-v2/terminal";
import { localizedRuntimeV2FinalProjection } from "./runtimeV2/projectionTerminal";
import { isQueuedChatGuidanceEligible, isQueuedWorkspaceGuidanceEligible, isWorkspaceGuidanceText } from "./workspaceGuidance";
import { createRuntimeV2ProjectionPort } from "./runtimeV2/projectionPort";
import {
  approveAndDispatchRuntimeV2Plan,
} from "./runtimeV2/planHandoff";
import { matchesRuntimeV2PlanReviewRequest } from "./runtimeV2/planApproval";
import { resolveRuntimeV2PlanReviewFromAggregate } from "./runtimeV2/workPlanAdapter";
import { notifySessionCoordinators } from "./runtimeV2/sessionCoordinator";
import {
  normalizeSubagentClosureReceiptLedger,
  type SubagentClosureReceiptLedger,
} from "../lib/subagentClosureReceipts";
import {
  isSameCanonicalRunIdentity,
  normalizeCanonicalRunIdentity,
  type CanonicalRunIdentity,
} from "../lib/turnRuntimeContract";
import {
  createActiveGuidance,
  normalizeActiveGuidance,
} from "../lib/runtimeGuidance";
import {
  resolveTurnStrategyFromIntent,
  selectTurnIngressAvailability,
} from "../lib/turnIngress";
import {
  buildAnthropicRequestBody,
  buildGeminiRequestForAuthMode,
  buildOpenAiResponsesInputCandidates,
  buildOpenAiResponsesRequestExtras,
  extractOpenAiResponsesInstructions,
  extractGeminiResponseText,
  extractOpenAiResponseText,
  parseOpenAiResponsesSsePayload,
  resolveOpenAiResponsesTerminalState,
  buildCloudHeaders,
  buildCloudMessagesApiUrl,
  extractAnthropicResponseText,
  normalizeCloudProtocol,
  resolveEffectiveCloudApiFormat,
} from "../lib/cloudProtocol";
import {
  normalizeCloudServerState,
} from "../lib/cloudServers";
import { resolveStreamingAssistantDisplay } from "../lib/streamDisplayPolicy";
import {
  normalizeProgressNarration,
} from "../lib/progressNarration";
import {
  makeTurnRuntimePhase,
  normalizeTurnRuntimePhase,
  type TurnRuntimePhase,
} from "../lib/turnPhase";
import { hasReviewablePlanArtifact, normalizePlanApprovalChoice } from "../lib/planControl";
import {
  buildPlanApprovalIdentity,
  buildPlanExecutionInstructionHash,
  buildTypedPlanApprovalIdentity,
  isPlanApprovalIdentityCurrent,
} from "../lib/planApprovalIdentity";
import {
  preparePlanArtifactCommit,
  reducePlanArtifactCommit,
} from "../lib/planArtifactCommit";
import {
  PLAN_LIFECYCLE_SCHEMA_VERSION,
  applyPlanArtifactIdentity,
  applyPlanLifecyclePause,
  applyPlanReviewIdentity,
  createPlanLifecycleState,
  createPlanLifecycleSessionEpoch,
  ensurePlanLifecycleOwner,
  isPlanApprovalLeaseBoundToState,
  isPlanLifecycleExecutionAuthorized,
  migrateLegacyPlanLifecycle,
  reducePlanLifecycle,
  type PlanApprovalLease,
  type PlanArtifactIdentity,
  type PlanExecutionLease,
  type PlanLifecycleState,
  type PlanReviewIdentity,
} from "../lib/planLifecycle";
import {
  isPlanReviewExecutionLeaseActive,
  normalizePlanExecutionProgressSnapshot,
  resolveRestoredPlanExecutionTaskIdentity,
  resolveApprovedPlanInitialExecutionRecovery,
  resolveApprovedPlanSameTurnFallbackDecision,
} from "../lib/planExecutionRecovery";
import {
  claimPlanExecutionDispatch,
  releasePlanExecutionDispatch,
} from "../lib/planExecutionDispatchClaim";
import {
  type AttachedFile,
  mergeAttachedFiles,
  normalizeAttachedFile,
} from "../lib/attachments";
import {
  buildSemanticMetadataContextLines,
  normalizeSubagentDelegationPreference,
  normalizeTurnInputContextSignals,
  type SubagentDelegationPreference,
  type TurnInputContextSignals,
} from "../lib/turnIntake";
import {
  buildCanonicalCompletedTurnMessages,
  compactPlanReviewTurnMessages,
  findCanonicalTurnStartMessageIndex,
} from "../lib/turnContext";
import { serializeDurableTurnContextForModel } from "../lib/durableTurnContext";
import {
  buildPendingPlanToolPermissionInvalidation,
  buildPlanReviewActionRequest,
  isExactPlanReviewResolutionIdentity,
  isExactToolPermissionResolutionIdentity,
  requiresPerCallToolPermissionApproval,
  isToolPermissionPlanExecutionIdentityCurrent,
  isToolPermissionActionRequest,
  normalizeActionRequest,
  settlePendingPlanToolPermissionInvalidation,
  type ActionRequest,
  type PendingPlanToolPermissionInvalidation,
  type ToolPermissionResolutionIdentity,
  type ToolPermissionActionRequest,
  type UserChoiceResolutionIdentity,
  type PlanReviewActionRequest,
  type PlanReviewResolutionIdentity
} from "../lib/actionRequest";
import { isExactPendingToolReviewOwner } from "../lib/pendingToolReview";
import { issuePlanExplicitResumeAttempt } from "../lib/planExecutionContinuation";
import { isHarnessMarkerOwnedByPlanExecution } from "../lib/planExecutionOwnership";
import {
  isInternalUnapprovedPlanChoiceRestore,
  restorePendingActionRequest,
  stripRestoredUserChoiceControlText,
} from "../lib/actionRequestRestore";
import { getFilePreviewStrategy, isPreviewImage } from "../lib/filePreviewStrategy";
import {
  isValidationVisualSystemBlock,
  sanitizeValidationVisualForPersist,
  sanitizeValidationVisualImageForPersist,
} from "../lib/validationVisual";
import { normalizeExternalSkillSelections, type ExternalSkillSelection } from "../lib/externalSkillSelections";
import { normalizeExternalSkillSources, type ExternalSkillSource, type ExternalSkillSources } from "../lib/externalSkillSources";
import {
  sanitizeUserContextItemsForPersist,
} from "../lib/userContextItems";
import { resolveSessionTranscriptPageMetadata } from "../lib/sessionTranscriptPaging";
import {
  LOCAL_PERSIST_SCHEMA_VERSION,
  createPersistedAppStateSelector,
  normalizePersistedSkills,
  sanitizeHydratedLockedComposerIntent,
  stripLegacyConfigFields,
  stripLegacyRuntimeFieldsFromPersistedState,
} from "../lib/persistState";
import {
  getIntentPolicy,
  resolveConversationTurnIntent,
  resolveRunIntentFromLegacyWorkflowMode,
  resolveWorkspaceAwareWorkflowMode,
  type ExecutionConsentPolicy,
  type CommandDirective,
  type SemanticTaskIntent,
  type MainIntentShortcut,
  type PendingRunDecision,
  type PendingRunDecisionChoice,
  type ResolvedUserIntent,
  type ResolvedRunIntent,
} from "../lib/runIntent";
import {
  archiveConsumedReplyOptionsFromTaskFlow,
  archiveReplyOptionBlocksForChoice,
  buildSubmitInputEnvelope,
  buildLocalTurnTitle,
  buildMainDebugPrompt,
  buildRunIntentSummary,
  buildSubmitPipelineDecision,
  isResolvedUserIntentChoice,
  normalizeIntentSummary,
  normalizeTaskFlowPatchForConsumedReplyOptions,
  isExactQueuedMessageReplay,
  resolveSubmitRuntimeDecision,
  resolveSubmitSemanticMetadataDecision
} from "../lib/submit/turnSubmission";
import { CLOUD_EXPERIMENTAL_LOGIN_AVAILABLE } from "../lib/appConfig";
import { PLAN_ARTIFACT_PATHS, hydratePlanArtifactsFromReader } from "../lib/planArtifactHydration";
import { mapLegacyNexusModeToMainMode, type MainModeKey } from "../lib/mainModes";
import {
  createConfigSlice,
  defaultConfig,
  resolveRuntimeLaneKey,
  normalizeReasoningDisplay,
  normalizeLocalConfig,
  normalizeContextMemoryStateByRuntimeKey,
  resolveContextMemoryStateForRuntimeLane,
  PROVIDER_COMPATIBILITY_FORCE_XML_TTL_MS,
  PROVIDER_COMPATIBILITY_NATIVE_RECOVERY_SUCCESS_STREAK,
} from "./slices/configSlice";
import {
  createWorkspaceSlice,
  normalizePendingDecisionInputKey,
  normalizeStoredRightPanelTab,
  type ComposerCommandSelection,
} from "./slices/workspaceSlice";
import {
  createSubmitPreRunSessionPatcher,
  createSubmitSessionRuntimeFacade,
  preserveSubmitSessionRuntimeOwnership,
  startSubmitElapsedTimer,
} from "./submitRuntimeFacade";
import { createSubmitSessionRuntimeController } from "./submitSessionRuntimeController";
import { startSubmitBlockingPreflightEffect } from "./submitPreflightExecutor";
import { isSubmitWorkspacePreflightLive } from "./submitWorkspacePreflight";
import {
  applySubmitSeedSessionTitle,
  startSubmitSemanticMetadataEffect,
} from "./submitTitleEffects";
import { applySubmitSessionBootstrap } from "./submitSessionBootstrap";
import { applySubmitVisibleTurn } from "./submitVisibleTurn";
import { prepareSubmitTurnDraft } from "./submitTurnDraft";
import { startSubmitPlanHydrationEffect } from "./submitPlanHydration";
import { runSubmitPlanExecutionResumeEffect } from "./submitPlanExecutionResume";
import { applySubmitPendingReviewTransition } from "./submitPendingReviewTransition";
import { applySubmitPlanStateReset } from "./submitPlanStateReset";
import { applySubmitSendGateEffects } from "./submitSendGateEffects";
import { resolveAndApplySubmitIntentRouting } from "./submitIntentRouting";
import { startSubmitAsyncWorkflowRun } from "./submitAsyncWorkflowRun";
import { persistSubmitRuntimeProjection } from "./persistSubmitRuntimeProjection";
import { commitCanceledTurn } from "./commitCanceledTurn";
import {
  beginSessionCancellation,
  deferUntilSessionCancellationSettled,
  getPendingSessionCancellation,
  hasCanceledTurnTerminalProjection,
  resolveDeferredSessionSubmissionDecision,
  type SessionCancellationSettlement,
} from "./sessionCancellationBarrier";
import {
  revokeAllSessionRuntimesBeforeSettingsReset,
  revokeSessionRuntimeBeforeDelete,
  revokeWorkspaceSessionRuntimesBeforeClear,
} from "./sessionRuntimeRevocation";
import {
  beginWorkspaceClearSubmissionBarrier,
  discardAllWorkspaceClearSubmissionStateForSettingsReset,
  discardWorkspaceClearSubmissionState,
  deferSubmissionForWorkspaceClear,
  peekSettledWorkspaceClearSubmission,
  resolveWorkspaceClearBarrierForSubmission,
  restoreSettledWorkspaceClearSubmission,
  settleWorkspaceClearSubmissionBarrier,
  takeSettledWorkspaceClearSubmission,
} from "./workspaceClearSubmissionBarrier";
import {
  captureCanceledTurnControlPlaneFence,
  projectCanceledTurn,
  type CanceledTurnControlPlaneFence,
} from "../lib/canceledTurnProjection";
import { createSubmitHarnessRunId } from "./submitRunLease";
import {
  buildApprovedPlanExecutionPrompt,
  ensureApprovedPlanRuntimeTasksForState,
  evaluateApprovedPlanExecutionReadiness,
  normalizeApprovedPlanTaskStatuses,
} from "./submitApprovedPlanExecution";
import { runIntentPreflight } from "../lib/intentPreflight";
import { runIntentFirstResponse, supportsOmlxFirstResponse } from "../lib/intentFirstResponse";
import { hasExplicitSkillInvocation } from "../lib/agentSkills";
import { scheduleRuntimeTask } from "../lib/runtimeScheduling";
import {
  cancelSubagentRun,
  isSubagentActiveStatus,
  isSubagentTerminalStatus,
  projectSubagentRuns,
  reconcileOrphanedSubagentEvents,
} from "../lib/subagents";
import {
  isLocalFileReadApproved,
  normalizeLocalFileReadPath,
  normalizeMcpRoutingConfig,
  normalizeToolPermissionPolicy,
  isRiskAutoExecutable,
} from "../lib/toolCapabilities";
import { CLASSIC_ACCENT_SWATCHES, normalizeThemeConfigFields } from "../lib/themePresets";
import type {
  AppConfig,
  Lang,
  Skill,
  ThemeMode,
} from "../lib/appTypes";
import type {
  ActiveGuidance,
  PlanApprovalHandoff,
  ProviderCompatibilityRuntimeLaneState,
  QueuedUserMessage,
  SessionForkLineage,
  SessionModelConfig,
} from "../lib/sessionTypes";
export type { SessionForkLineage } from "../lib/sessionTypes";
import {
  WORKSPACE_INSTRUCTION_SCHEMA_VERSION,
  type WorkspaceInstruction,
  type WorkspaceInstructionDispatchClaim,
  type WorkspaceInstructionLedgerEntry,
  type WorkspaceInstructionPayload,
  type WorkspaceInstructionReceipt,
  type WorkspaceInstructionSource,
  type WorkspaceJsonObject,
  type WorkspaceTurnQueueEntry,
  type WorkspaceTurnQueueState,
  type WorkspaceTurnTerminalOwner,
} from "../lib/workspaceInstruction";
import {
  GLOBAL_CHAT_KEY,
  parseSessionRuntimeKey,
  resolveGlobalChatSessionKey,
  resolveSessionRuntimeKey,
  resolveSessionWorkspaceKey,
} from "../lib/sessionTypes";
import type {
  DiffRevertRequest,
  DiffRevertResult,
  GitDiffPreviewState,
  JobItem,
  TaskBlock,
} from "../lib/taskTypes";
import { stripAssistantPublicProgress } from "../lib/assistantPublicProgress";
import { compactThoughtContent } from "../lib/thoughtCompaction";
import {
  buildWorkspaceTurnQueueEntryIdentity,
  createWorkspaceTurnQueueState,
  isWorkspaceInstructionDispatchClaimCurrent,
  normalizeWorkspaceInstructionLedger,
  reconcileWorkspaceTurnQueueOnRestore,
  reduceWorkspaceTurnQueue,
} from "./workspaceTurnQueue";
import {
  buildWorkspaceInstructionPayloadIdentity,
  buildWorkspaceInstructionUserContext,
} from "./workspaceInstructionAdmission";
import {
  buildWorkspaceInstructionConversationTurn,
  normalizeWorkspaceInstructionIntentHint,
  reconcileWorkspaceInstructionProjection,
} from "./workspaceInstructionProjection";
import { migrateLegacyQueuedMessageToWorkspaceTurn } from "./workspaceLegacyQueueMigration";
import { isUnexecutedAdmissionError, reconcileRecoveredWorkspacePlaceholders } from "./workspaceInstructionRecovery";
import {
  resolveWorkspaceInstructionActionDecision,
  resolveWorkspaceInstructionExecutionConsent,
  shouldDeferWorkspaceInstructionDispatchForActiveOwner,
} from "./workspaceInstructionApproval";
import { waitForSessionAdmissionReadiness } from "./sessionAdmissionReadiness";
import {
  parseIntentTitleCandidate,
} from "../lib/intentTitlePolicy";

export type {
  AppConfig,
  CloudConfig,
  CloudServerConfig,
  Lang,
  LocalConfig,
  Skill,
  ThemeKey,
  ThemeMode,
} from "../lib/appTypes";
export type {
  ActiveGuidance,
  PlanApprovalHandoff,
  ProviderCompatibilityRuntimeLaneState,
  QueuedUserMessage,
  SessionModelConfig,
} from "../lib/sessionTypes";
export {
  GLOBAL_CHAT_KEY,
  resolveGlobalChatSessionKey,
  resolveSessionRuntimeKey,
  resolveSessionWorkspaceKey,
} from "../lib/sessionTypes";
export type {
  AssistantTextVisibility,
  DiffRevertRequest,
  DiffRevertResult,
  DiffRevertStatus,
  GitDiffPreviewState,
  JobItem,
  ProgressTaskBlock,
  TaskBlock,
  TaskBlockBase,
  ToolDiffSnapshot,
} from "../lib/taskTypes";

const filterRuntimeLog = createRuntimeDebugLogFilter();
export function logStoreEvent(event: string, data: Record<string, unknown> = {}) {
  try {
    const runtime = event.startsWith("runtime_v2_");
    const detailed = runtime && useAppStore.getState()?.config?.debugRecordFullTurnProcess === true;
    const selected = runtime ? selectStoreLogData(event, data, detailed) : data;
    if (!selected) return;
    const entry = runtime ? filterRuntimeLog(event, selected, detailed) : selected;
    appendDebugLog(resolveStoreEventLogLevel(event, entry), `store.${event}`, entry, { detailed });
  } catch {
    // Diagnostics must never affect user workflows.
  }
}

function resolveSubmissionSessionKey(state: { currentWorkspace?: string | null; currentSessionId?: number | null }): string {
  return resolveSessionRuntimeKey(resolveSessionWorkspaceKey(state.currentWorkspace), state.currentSessionId) || resolveSessionWorkspaceKey(state.currentWorkspace);
}

function nowMs() {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function summarizePlanWorkspaceStateForLog(state: Pick<AppState,
  "planArtifacts" |
  "planTasks" |
  "planStage" |
  "showPlanPanel" |
  "rightPanelTab" |
  "isPlanApproved"
>) {
  const artifactCount = Array.isArray(state.planArtifacts) ? state.planArtifacts.length : 0;
  const taskCount = Array.isArray(state.planTasks) ? state.planTasks.length : 0;
  const stage = state.planStage || "idle";
  return {
    artifactCount,
    taskCount,
    stage,
    approved: state.isPlanApproved === true,
    panelVisible: state.showPlanPanel === true,
    rightPanelTab: state.rightPanelTab,
    buttonVisible: artifactCount > 0 || taskCount > 0 || stage !== "idle",
  };
}

const SESSION_AUTO_APPROVE_SCOPE_SET = new Set<SessionAutoApproveScope>([
  "workspace_write",
  "shell",
  "local_file_read",
  "external_write",
  "browser_control",
  "mcp_action",
]);
const DEFAULT_SESSION_AUTO_APPROVE_SCOPES: SessionAutoApproveScope[] = [
  "workspace_write",
  "shell",
  "local_file_read",
  "external_write",
  "browser_control",
  "mcp_action",
];

function normalizeSessionAutoApproveScopes(value: unknown): SessionAutoApproveScope[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<SessionAutoApproveScope>();
  const scopes: SessionAutoApproveScope[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    if (!SESSION_AUTO_APPROVE_SCOPE_SET.has(item as SessionAutoApproveScope)) continue;
    const scope = item as SessionAutoApproveScope;
    if (seen.has(scope)) continue;
    seen.add(scope);
    scopes.push(scope);
  }
  return scopes;
}

function buildSessionAutoApproveScopes(enabled: boolean): SessionAutoApproveScope[] {
  return enabled ? [...DEFAULT_SESSION_AUTO_APPROVE_SCOPES] : [];
}

function buildEffectiveSessionAutoApproveScopes(
  autoApproveTools: boolean | undefined,
  value: unknown,
): SessionAutoApproveScope[] {
  const scopes = normalizeSessionAutoApproveScopes(value);
  if (autoApproveTools === true) {
    return normalizeSessionAutoApproveScopes([...DEFAULT_SESSION_AUTO_APPROVE_SCOPES, ...scopes]);
  }
  return scopes;
}

function commandMatchesPermissionRule(command: string, rule: string): boolean {
  const cleanCommand = String(command || "").trim();
  const cleanRule = String(rule || "").trim();
  return !!cleanCommand && !!cleanRule && (
    cleanCommand === cleanRule ||
    cleanCommand.startsWith(`${cleanRule} `)
  );
}

function isShellDecisionCoveredBySessionRules(
  decision: ShellPermissionDecision | null | undefined,
  rules: string[] | undefined,
): boolean {
  if (!decision || decision.decision !== "ask") return false;
  const activeRules = Array.isArray(rules)
    ? rules.map((rule) => rule.trim()).filter(Boolean)
    : [];
  if (activeRules.length === 0) return false;
  const askSegments = (decision.segmentDecisions || []).filter((segment) => segment.decision === "ask");
  if (askSegments.length === 0) return false;
  return askSegments.every((segment) =>
    activeRules.some((rule) => commandMatchesPermissionRule(segment.command, rule)),
  );
}

// ── i18n ────────────────────────────────────────────────────────────

export const translations = {
  en: {
    workspace: "Workspace", conversations: "Conversations", new: "New",
    chatSpace: "Chat", globalChat: "Chat", noChats: "No chats yet",
    skills: "Skills", knowledge: "Knowledge", diff: "Diff Viewer", terminal: "Terminal", settings: "Settings",
    openProject: "Open Folder", noWorkspace: "No project selected", noConversations: "No conversations yet",
    localSetup: "Local AI Engine", cloudSetup: "Cloud API", general: "General", contextSetup: "Background Compression",
    instruction: "Instruction", reject: "Reject all", accept: "Accept all",
    askPlaceholder: "Ask me about your project... (Type @ to attach files)",
    askPlaceholderGlobal: "Talk through ideas, plans, or questions... (Type @ to attach files)",
    contextLimit: "Auto Token Budget & Protection",
    contextLimitDesc: "MAIN automatically discovers your model's maximum context limit and dynamically manages file-read size gates and progressive background compaction without manual intervention.",
    vramEst: "Est. KV Cache (VRAM):",
    vramNote: "Note: This is context overhead only; base model weight VRAM is not included.",
    themeColor: "Theme Accent Color",
    themeDesc: "Choose your preferred editor highlight color.",
    chatFontSize: "Chat Font Size",
    chatFontSizeDesc: "Adjust the text size in the chat area (10–20 px).",
    chatWidth: "Conversation Width",
    chatWidthDesc: "Adjust messages and input together (30–100%). Narrow panes use the full width.",
    chatWidthAuto: "Auto",
    chatWidthFull: "Full width",
    themeMode: "Appearance",
    themeModeSystem: "System",
    themeModeDark: "Dark",
    themeModeBlack: "Black",
    themeModeLight: "Light",
    lightThemeCard: "Light Theme",
    darkThemeCard: "Dark Theme",
    blackThemeCard: "Black Theme",
    themePreset: "Preset",
    themeBackground: "Background",
    themeForeground: "Foreground",
    themeAccent: "Accent",
    themeCodePreview: "Code Preview",
    themeCustomPreset: "Custom",
    themeActiveBadge: "Active",
    themeResetPreset: "Reset",
    switchPersona: "Switch Persona",
    runMode: "Run Mode",
    main_mode: "MAIN",
    nexus_general: "General Collaboration",
    nexus_create: "Creative Co-Creation",
    nexus_build: "Engineering Delivery",
    nexus_research: "Research & Analysis",
    mcpServers: "MCP Servers",
    mcpScanTools: "Scan Tools",
    mcpScanning: "Scanning...",
    mcpNoServersConfigured: "No HTTP MCP servers",
    mcpNoServersHint: "Use the plus button to add a server",
    mcpRemoveServer: "Remove",
    mcpAddServer: "Add HTTP MCP Server",
    mcpServerNamePlaceholder: "Name (for example unityMCP)",
    mcpAdd: "Add",
    mcpDiscoveredTools: "Discovered Tools",
    mcpDiscoveredMessage: "Discovered {toolCount} tool(s) from {serverCount} HTTP MCP server(s)",
    mcpNoServers: "Enable an MCP service before scanning.",
    mcpNoTools: "No HTTP MCP tools found. Check whether the enabled servers are online.",
    mcpDiscoveryFailedMessage: "HTTP MCP scan failed ({message})",
    instructionsHooks: "Instructions & Hooks",
    about: "About",
    currentVersion: "Current Version",
    checkForUpdates: "Check for Updates",
    checkingForUpdates: "Checking for updates...",
    upToDate: "MAIN is up to date.",
    updateAvailable: "Update available",
    installAndRestart: "Install and Restart",
    updateCheckFailed: "Update check failed",
    instructionsEnabled: "Enable workspace instructions",
    hooksEnabled: "Enable lifecycle hooks",
    sessionRecording: "Record project sessions",
    sessionRecordingDesc: "Save full conversations in MAIN app data so project history can be restored without writing chat logs into .MAIN.",
    refreshRules: "Refresh rules",
    instructionSources: "Resolved instruction sources",
    hookConfig: "Loaded hook definitions",
    hookRecords: "Recent hook records",
    dataManagement: "Data Management",
    debugLog: "Debug Log",
    clearHistory: "Clear History",
    clearHistoryDesc: "Delete all chat history and session data for the current workspace.",
    resetSettings: "Reset All Settings",
    resetSettingsDesc: "Restore all settings, skills, and configurations to their default values.",
    clearHistoryConfirm: "Are you sure? This will delete all conversation history for the current workspace.",
    resetSettingsConfirm: "Are you sure? This will reset ALL settings, skills, and sessions to their defaults.",
    remoteControl: "Mobile Remote",
  },
  zh: {
    workspace: "工作区", conversations: "历史会话", new: "新建会话",
    chatSpace: "聊天", globalChat: "聊天", noChats: "暂无聊天",
    skills: "技能", knowledge: "知识库", diff: "变更比对", terminal: "集成终端", settings: "系统设置",
    openProject: "打开文件夹", noWorkspace: "尚未选择项目", noConversations: "暂无会话记录",
    localSetup: "本地引擎配置", cloudSetup: "云端接口配置", general: "通用设置", contextSetup: "背景压缩",
    instruction: "用户指令", reject: "全部拒绝", accept: "全部接受",
    askPlaceholder: "询问关于你的项目... (输入 @ 引用本地文件)",
    askPlaceholderGlobal: "先和 MAIN 聊聊想法、方案或问题... (输入 @ 引用本地文件)",
    contextLimit: "背景压缩阈值",
    contextLimitDesc: "数值越低越早压缩，占用显存更少；数值越高保留上下文更多，但显存占用更高。",
    vramEst: "预估上下文显存占用 (KV Cache):",
    vramNote: "注意：这里只估算上下文额外占用，不包含模型本身的权重显存。",
    themeColor: "全局主题配色 (Accent Color)",
    themeDesc: "选择你偏好的代码编辑器高亮色彩风格。",
    chatFontSize: "聊天区域文字大小",
    chatFontSizeDesc: "调整聊天区域的文字显示大小（10–20 px）。",
    chatWidth: "聊天区域宽度",
    chatWidthDesc: "按聊天区宽度的 30%–100% 调整正文和输入框，窄栏自动铺满。",
    chatWidthAuto: "自适应",
    chatWidthFull: "全宽",
    themeMode: "外观模式",
    themeModeSystem: "跟随系统",
    themeModeDark: "深色",
    themeModeBlack: "黑色",
    themeModeLight: "浅色",
    lightThemeCard: "浅色主题",
    darkThemeCard: "深色主题",
    blackThemeCard: "黑色主题",
    themePreset: "预设配色",
    themeBackground: "背景色",
    themeForeground: "前景色",
    themeAccent: "强调色",
    themeCodePreview: "代码预览",
    themeCustomPreset: "自定义",
    themeActiveBadge: "当前生效",
    themeResetPreset: "重置",
    switchPersona: "切换执行角色",
    runMode: "工作方式",
    main_mode: "MAIN",
    nexus_general: "通用协作",
    nexus_create: "创意共创",
    nexus_build: "工程实现",
    nexus_research: "研究分析",
    mcpServers: "MCP 服务器",
    mcpScanTools: "扫描工具",
    mcpScanning: "扫描中...",
    mcpNoServersConfigured: "暂无 HTTP MCP 服务器",
    mcpNoServersHint: "点击右上角的＋添加服务器",
    mcpRemoveServer: "移除",
    mcpAddServer: "添加 HTTP MCP 服务器",
    mcpServerNamePlaceholder: "名称 (如 unityMCP)",
    mcpAdd: "添加",
    mcpDiscoveredTools: "已发现的工具",
    mcpDiscoveredMessage: "从 {serverCount} 个 HTTP MCP 服务器发现 {toolCount} 个工具",
    mcpNoServers: "请先启用要扫描的 MCP 服务。",
    mcpNoTools: "HTTP MCP 未发现工具。请检查已启用的服务器是否在线。",
    mcpDiscoveryFailedMessage: "HTTP MCP 扫描失败（{message}）",
    instructionsHooks: "指令与 Hooks",
    about: "关于",
    currentVersion: "当前版本",
    checkForUpdates: "检查更新",
    checkingForUpdates: "正在检查更新...",
    upToDate: "MAIN 已是最新版本。",
    updateAvailable: "发现新版本",
    installAndRestart: "安装并重启",
    updateCheckFailed: "检查更新失败",
    instructionsEnabled: "启用工作区指令",
    hooksEnabled: "启用生命周期 Hooks",
    sessionRecording: "记录项目会话",
    sessionRecordingDesc: "将完整对话保存到 MAIN 应用数据目录，方便恢复项目历史，但不会把聊天流水写进 .MAIN。",
    refreshRules: "刷新规则",
    instructionSources: "已解析的指令来源",
    hookConfig: "已加载 Hook 定义",
    hookRecords: "最近的 Hook 记录",
    dataManagement: "数据管理",
    debugLog: "调试日志",
    clearHistory: "清空聊天记录",
    clearHistoryDesc: "删除当前工作区的所有聊天记录和会话数据。",
    resetSettings: "重置所有设置",
    resetSettingsDesc: "将所有设置、技能和配置恢复为默认值。",
    clearHistoryConfirm: "确定要清空吗？此操作将删除当前工作区的所有对话记录。",
    resetSettingsConfirm: "确定要重置吗？此操作将恢复所有设置、技能和会话为默认值。",
    remoteControl: "手机远程控制",
  },
} as const;

export function normalizeThemeMode(value: unknown): ThemeMode {
  return value === "system" || value === "light" || value === "dark" || value === "black"
    ? value
    : "dark";
}

// ── Themes ───────────────────────────────────────────────────────────

export const THEMES = CLASSIC_ACCENT_SWATCHES;

// ── Domain Types ─────────────────────────────────────────────────────

export type Role = "user" | "assistant" | "system";

export interface Message {
  id: string;
  role: Role;
  content: string;
  timestamp: number;
  streaming?: boolean;
}

// ── MCP Types (re-exported from mcpClient for convenience) ──────────
export type { MCPServer, MCPTool } from "../lib/mcpClient";

export type { WebSearchProvider } from "../lib/networkRead";

const UNBOUND_PLAN_SESSION_KEY = "__MAIN_UNBOUND_PLAN_SESSION__";
const UNBOUND_PLAN_SESSION_EPOCH = "__MAIN_UNBOUND_PLAN_EPOCH__";

function resolveWorkspaceKeyFromBoundSessionKey(
  sessionKey: string | null | undefined,
): string | null {
  return parseSessionRuntimeKey(sessionKey)?.workspaceKey ?? null;
}

function createEmptyPlanLifecycleForSession(
  sessionKey: string | null | undefined,
  options?: { sessionEpoch?: string; now?: number },
): PlanLifecycleState {
  const normalizedSessionKey = String(sessionKey || "").trim() || UNBOUND_PLAN_SESSION_KEY;
  const now = options?.now ?? Date.now();
  const sessionEpoch = String(options?.sessionEpoch || "").trim() || (
    normalizedSessionKey === UNBOUND_PLAN_SESSION_KEY
      ? UNBOUND_PLAN_SESSION_EPOCH
      : createPlanLifecycleSessionEpoch(now)
  );
  return createPlanLifecycleState({
    sessionKey: normalizedSessionKey,
    sessionEpoch,
    updatedAt: now,
  });
}

export interface SessionRuntimeSnapshot {
  runtimeEventSchemaVersion?: number;
  runtimeEvents?: MainThreadEvent[];
  harnessRunMarker?: HarnessRunMarker | null;
  activeActionRequest?: ActionRequest | null;
  rulesDraftReview?: import("../lib/projectInit").RulesDraftReview | null;
  /** Versioned, JSON-only canonical Turn + collaboration checkpoints. */
  turnRuntimeCheckpoints?: TurnRuntimeCheckpointMap;
  /** Event-sourced v3 checkpoints for Turns owned by Runtime v2. */
  runtimeV2Checkpoints?: RuntimeV2CheckpointMap;
  /** Minimal terminal facts used only when the canonical v5 ledger cannot persist. */
  runtimeV2EmergencyTerminalEnvelopes?:
    RuntimeV2EmergencyTerminalEnvelopeMap;
  /** Session-owned canonical receipts backing durable subagent closure evidence. */
  subagentClosureReceiptLedger?: SubagentClosureReceiptLedger | null;
  taskFlow: TaskBlock[];
  agentMessages: AgentMessage[];
  contextMemoryState?: ContextMemoryState | null;
  contextMemoryStateByRuntimeKey?: Record<string, ContextMemoryState | null>;
  providerCompatibilityByRuntimeKey?: Record<string, ProviderCompatibilityRuntimeLaneState>;
  conversationTurns: ConversationTurn[];
  currentTurnId: string | null;
  selectedMainModeKey: MainModeKey;
  sessionModeAffinity?: SessionModeAffinity;

  planArtifacts: PlanArtifact[];
  planTasks: PlanTask[];
  planExecutionEvidenceLedger: PlanExecutionEvidenceEntry[];
  planExecutionEvidenceCount: number;
  planAutoResumeCount?: number;
  planExecutionProgressSnapshot?: PlanExecutionProgressSnapshot | null;
  planLifecycle?: PlanLifecycleState;
  planStage: PlanStage;
  isPlanApproved: boolean;
  planApprovalChoice?: string | null;
  pendingPlanApprovalHandoff?: PlanApprovalHandoff | null;
  planApprovalExecutionStartedForTurnId?: string | null;
  clearedPlanTurnId?: string | null;
  showPlanPanel: boolean;
  showDiff: boolean;
  showTerminal: boolean;
  showFilePanel: boolean;
  rightPanelTab: RightPanelTab;
  selectedDiffTaskId: number | null;
  transcriptPartial?: boolean;
  transcriptLoadedTurns?: number;
  transcriptTotalTurns?: number;
  autoApproveTools?: boolean;
  autoApproveToolScopes?: SessionAutoApproveScope[];
  preferSubagents?: boolean;
  webSearchEnabled?: boolean;
  webSearchProvider?: WebSearchProvider;
  webSearchSelection?: SessionWebSearchSelection;
  approvedShellPermissionRules?: string[];
  queuedUserMessage?: QueuedUserMessage | null;
  activeGuidance?: ActiveGuidance | null;
  /** Durable per-Session FIFO for workspace-visible instructions. */
  workspaceTurnQueue?: WorkspaceTurnQueueState | null;
  /** Retry tombstones remain available when older Turns are paged out. */
  workspaceInstructionLedger?: readonly WorkspaceInstructionLedgerEntry[];

}

export interface SessionRuntimeState extends SessionRuntimeSnapshot {
  turnRuntimeCheckpoints: TurnRuntimeCheckpointMap;
  runtimeV2Checkpoints: RuntimeV2CheckpointMap;
  runtimeV2EmergencyTerminalEnvelopes:
    RuntimeV2EmergencyTerminalEnvelopeMap;
  subagentClosureReceiptLedger: SubagentClosureReceiptLedger | null;
  input: string;
  contextMentions: string[];
  attachedFiles: AttachedFile[];
  preferredResponseLanguage: Lang;
  lockedComposerIntent: MainIntentShortcut | null;
  lockedComposerCommand: ComposerCommandSelection | null;
  pendingRunDecision: PendingRunDecision | null;
  pendingRunDecisionResolver:
    | ((choice: "approve_once" | "approve_thread" | "cancel") => void)
    | null;
  fullAccess: boolean;
  autoApproveTools: boolean;
  preferSubagents: boolean;
  webSearchEnabled: boolean;
  webSearchProvider: WebSearchProvider;
  webSearchSelection: SessionWebSearchSelection;
  currentTurnExecutionConsent: { turnId: string | null; granted: boolean };
  approvedLocalFileReadPaths: string[];
  approvedShellPermissionRules: string[];
  readOnlyAutoApproveForSession: boolean;
  queuedUserMessage: QueuedUserMessage | null;
  activeGuidance: ActiveGuidance | null;
  workspaceTurnQueue: WorkspaceTurnQueueState | null;
  workspaceInstructionLedger: readonly WorkspaceInstructionLedgerEntry[];
  transcriptPartial: boolean;
  transcriptLoadedTurns: number;
  transcriptTotalTurns: number;
  planLifecycle: PlanLifecycleState;
  planApprovalChoice: string | null;
  pendingPlanApprovalHandoff: PlanApprovalHandoff | null;
  planApprovalExecutionStartedForTurnId: string | null;
  clearedPlanTurnId: string | null;
  normalizedStreamState: NormalizedStreamState;
  currentTurnState: AppState["currentTurnState"];
  isGenerating: boolean;
  agentStatus: AgentStatus;
  abortController: AbortController | null;
  elapsedTime: number;
  pendingReviewResolve: ((decision: ToolReviewDecision) => void) | null;
  pendingReviewTaskId: number | null;
  /** Current in-memory checkpoint owner. Not persisted because resolver closures cannot survive reload. */
  activeActionRequest: ActionRequest | null;
  rulesDraftReview?: import("../lib/projectInit").RulesDraftReview | null;
  pendingToolCall: {
    toolCallId?: string;
    name: string;
    arguments: Record<string, unknown>;
    risk?: ToolPermissionActionRequest["risk"];
    localFileReadPath?: string;
    shellPermissionDecision?: ShellPermissionDecision;
  } | null;
  autoApproveToolScopes: SessionAutoApproveScope[];
  showFilePanel: boolean;
  fileViewerPath: string;
  fileViewerContent: string;
  fileViewerWindow: ReadFileWindowResult | null;
  fileViewerError: string;
  fileViewerLoading: boolean;
}

export interface Session {
  id: number;
  /** Container-owned Plan generation; runtime snapshots cannot self-assert it. */
  planLifecycleEpoch?: string;
  forkedFrom?: SessionForkLineage | null;
  title: string;
  date: string;
  active: boolean;
  managedByParentSessionKey?: string | null;
  collaborationMember?: import("../lib/sessionCollaboration").SessionMember;
  creationOperationId?: string;
  managedDispatch?: { operationId: string; turnId: string; created: boolean; mode: "analyze" | "execute" };
  sessionModeAffinity?: SessionModeAffinity;
  titleSource?: "default" | "local_seed" | "semantic" | "manual";
  semanticTitleUpdatedAt?: number;
  titleIntentSignature?: string;
  messages?: TaskBlock[];
  modelConfig?: SessionModelConfig;
  activeSkills?: string[];
  runtimeSnapshot?: SessionRuntimeSnapshot;
  /** SQLite-owned CAS revision returned by Project Session persistence. */
  storageRevision?: number;
  /** Retains legacy browser details until their exact native import commits. */
  _retirementMigrationPending?: boolean;
  storageStatus?: "ok" | "missing" | "temporary";
  transcriptPartial?: boolean;
  transcriptLoadedTurns?: number;
  transcriptTotalTurns?: number;
  turnCount?: number;
  messageCount?: number;
  recordingDisabled?: boolean;
  updatedAt?: string | number;
  updatedAtMs?: number;
  workspaceRoot?: string;
  projectId?: string;
}

export interface WorkspaceEntry {
  path: string;
  name: string;
  addedAt: number;
  lastActiveAt: number;
  pinned?: boolean;
}

export type AgentStatus = "idle" | "running" | "pending_review" | "error";

export interface AcceptWorkspaceInstructionInput {
  text: string;
  collaborationResume?: CollaborationResume;
  images?: string[];
  contextMentions?: string[];
  attachedFiles?: Array<AttachedFile | string>;
  knowledgeReferences?: readonly import("../lib/knowledgeReferences").KnowledgeReference[];
  source?: WorkspaceInstructionSource;
  /** Stable id supplied by remote/UI clients for retry-safe admission. */
  clientSubmissionId?: string;
  /** JSON-only routing candidates. Every capability is revalidated at dispatch. */
  dispatchHints?: WorkspaceJsonObject;
  /** Transient broker envelope consumed during admission; never persisted. */

  /** Remote reply target copied into JSON-safe dispatch hints. */
  /** Internal fail-closed path after a clear replay exhausts safe retries. */
  forceVisibleErrorConclusion?: "workspace_clear_replay_exhausted";
}

export type WorkspaceInstructionAcceptance =
  | {
      accepted: true;
      receipt: WorkspaceInstructionReceipt;
      disposition: "admitted" | "duplicate";
      durability: "session" | "memory";
      queuePosition: number;
    }
  | {
      accepted: false;
      reason:
        | "empty"
        | "workspace_required"
        | "session_required"
        | "session_changed"
        | "local_command_requires_composer"
        | "admission_conflict"
        | "persistence_failed";
      retryable: boolean;
    };

export type { WorkspaceInstructionDispatchClaim } from "../lib/workspaceInstruction";

type CapsuleExplanationSource = "model" | "runtime";
type CapsuleExplanationState = {
  turnId: string;
  text: string;
  updatedAt: number;
  source: CapsuleExplanationSource;
} | null;

// ── Store State Interface ─────────────────────────────────────────────

export interface AppState {
  // Config (merged from prototype config state)
  config: AppConfig;
  setConfig: (patch: Partial<AppConfig> | ((prev: AppConfig) => AppConfig)) => void;

  // Chat messages (SSE streaming)
  messages: Message[];
  isGenerating: boolean;
  abortController: AbortController | null;
  closeTurnAsCanceled: (turnId: string, options?: { reason?: string; message?: string; returnQueuedMessages?: boolean }) => boolean;
  stopGeneration: (options?: { returnQueuedMessages?: boolean }) => void;
  enableSessionCollaboration: (sessionKey: string, turnId: string) => boolean;
  continueSessionCollaboration: (turnId: string) => Promise<boolean>;
  recheckCollaborationStop: (turnId: string) => Promise<boolean>;

  // Layout panels
  showDiff: boolean;
  showPlanPanel: boolean;
  showTerminal: boolean;
  rightPanelTab: RightPanelTab;
  rightPanelWidth: number;
  sidebarWidth: number;
  showWorkspaceTreePanel: boolean;
  workspaceTreePanelWidth: number;
  fileViewerPanelWidth: number | null;
  workspaceContentVersion: number;
  setShowDiff: (v: boolean) => void;
  setShowTerminal: (v: boolean) => void;
  showFilePanel: boolean;
  fileViewerPath: string;
  fileViewerContent: string;
  fileViewerWindow: ReadFileWindowResult | null;
  fileViewerError: string;
  fileViewerLoading: boolean;
  selectedDiffTaskId: number | null;
  selectedSubagentId: string | null;
  gitDiffPreview: GitDiffPreviewState | null;
  openFileTreePanel: () => void;
  openFileViewer: (path: string, workspace?: string, startLine?: number) => Promise<void>;
  loadNextFileViewerWindow: () => Promise<void>;
  clearFileViewer: () => void;
  closeFilePanel: () => void;
  openDiffForTask: (taskId: number) => void;
  openGitDiffPreview: (entries: GitDiffEntry[], sourceLabel?: string) => void;
  clearGitDiffPreview: () => void;
  setRightPanelTab: (tab: RightPanelTab) => void;
  openRightPanelTab: (tab: RightPanelTab) => void;
  openSubagentsPanel: (subagentId?: string) => void;
  selectSubagent: (subagentId: string) => void;
  stopSubagent: (subagentId: string) => boolean;
  stopAllSubagents: () => number;
  dismissEndedSubagents: () => number;
  ensurePlanArtifactsHydratedForWorkspace: (options?: { openPanel?: boolean; reason?: string }) => Promise<boolean>;
  openPlanWorkspacePanel: () => Promise<boolean>;
  closeRightPanel: () => void;
  setRightPanelWidth: (w: number) => void;
  setSidebarWidth: (w: number) => void;
  setWorkspaceTreePanelWidth: (w: number) => void;
  setFileViewerPanelWidth: (w: number) => void;
  bumpWorkspaceContentVersion: () => void;

  // Modals
  isSettingsOpen: boolean;
  settingsTab: string;
  isSkillsOpen: boolean;
  isAddingSkill: boolean;
  showFilePicker: boolean;

  setIsSettingsOpen: (v: boolean) => void;
  setSettingsTab: (tab: string) => void;
  setIsSkillsOpen: (v: boolean) => void;
  setIsAddingSkill: (v: boolean) => void;

  // Composer / context
  input: string;
  preferredResponseLanguage: Lang;
  contextMentions: string[];
  attachedFiles: AttachedFile[];
  selectedMainModeKey: MainModeKey;
  lockedComposerIntent: MainIntentShortcut | null;
  lockedComposerCommand: ComposerCommandSelection | null;
  pendingRunDecision: PendingRunDecision | null;
  dismissedPendingDecisionInputKey: string | null;
  executionConsentPolicy: ExecutionConsentPolicy;

  setInput: (v: string, options?: { preserveLockedComposerIntent?: boolean }) => void;
  setPreferredResponseLanguage: (lang: Lang) => void;
  setContextMentions: (v: string[]) => void;
  addMention: (file: string) => void;
  removeMention: (file: string) => void;
  setAttachedFiles: (v: Array<AttachedFile | string>) => void;
  setSelectedMainModeKey: (key: MainModeKey) => void;

  setLockedComposerIntent: (intent: MainIntentShortcut | null) => void;
  setLockedComposerCommand: (mode: ComposerCommandSelection["mode"] | null) => void;
  dismissPendingRunDecision: () => void;
  resolvePendingRunDecision: (
    choice:
      | PendingRunDecisionChoice
      | ResolvedUserIntent
      | "approve_once"
      | "approve_thread"
      | "cancel",
  ) => void;

  // MCP (Model Context Protocol) servers & discovered tools
  mcpServers: MCPServer[];
  mcpDiscoveredTools: MCPTool[];
  mcpToolServerMap: Record<string, string>;
  setMcpServers: (servers: MCPServer[], options?: { deferDiscovery?: boolean }) => void;
  setMcpDiscoveredTools: (tools: MCPTool[], toolServerMap: Record<string, string>) => void;
  refreshMcpDiscovery: () => Promise<void>;
  managedProjectRulesByWorkspace: Record<string, ManagedProjectRulesPreference>;
  managedProjectRulesReviewNeeded: Record<string, boolean>;
  setManagedProjectRulesPreference: (workspace: string, preference: ManagedProjectRulesPreference | null) => void;
  refreshManagedProjectRules: (workspace: string) => Promise<void>;

  // Skills CRUD
  skills: Skill[];
  externalSkillSelections: ExternalSkillSelection[];
  externalSkillSources: ExternalSkillSources;
  setExternalSkillSource: (source: ExternalSkillSource, enabled: boolean) => void;
  setExternalSkillSelection: (selection: ExternalSkillSelection) => void;
  setSkills: (v: Skill[]) => void;
  toggleSkill: (id: string) => void;
  deleteSkill: (id: string) => void;
  addSkill: (skill: Omit<Skill, "id" | "active" | "isBuiltIn">) => void;
  updateSkill: (id: string, patch: Partial<Omit<Skill, "id" | "isBuiltIn">>) => void;
  applyGithubSkillUpdate: (candidate: GithubSkillUpdateCandidate) => GithubSkillUpdateResult;
  migrateLegacySkillPackages: () => Promise<void>;

  // Knowledge bases
  knowledgeBases: KnowledgeBase[];
  setKnowledgeBases: (v: KnowledgeBase[]) => void;
  upsertKnowledgeBase: (base: KnowledgeBase) => void;
  removeKnowledgeBase: (id: string) => void;

  // Instructions & Hooks
  resolvedInstructionSet: ResolvedInstructionSet | null;
  instructionSources: InstructionSource[];
  loadedHookDefinitions: HookDefinition[];
  hookExecutionRecords: HookExecutionRecord[];
  instructionLastLoadedAt: number | null;
  hookLastLoadedAt: number | null;
  sessionHookCache: string[];
  refreshInstructionAndHookState: (
    associatedPaths?: string[],
    options?: {
      workspace?: string;
      projectToUi?: boolean;
      userPrompt?: string;
      instructionIo?: ResolvedInstructionIo;
    },
  ) => Promise<ResolvedInstructionSet | null>;

  // Sessions — nested by workspace path
  sessionsByWorkspace: Record<string, Session[]>;
  workspaces: WorkspaceEntry[];
  workspaceGitStatusVersion: Record<string, number>;
  activeSessionByWorkspace: Record<string, number | null>;
  runtimeBySessionKey: Record<string, SessionRuntimeState>;
  currentWorkspace: string;
  selectedWorkspace: string;
  currentSessionId: number | null;
  addWorkspaceEntry: (path: string) => void;
  bumpWorkspaceGitStatusVersion: (workspacePath: string) => void;
  setWorkspacePinned: (path: string, pinned: boolean) => void;
  removeWorkspaceEntry: (path: string) => void;
  getCurrentSessionKey: () => string | null;
  saveCurrentRuntimeToSession: () => void;
  restoreRuntimeForSession: (sessionKey: string | null, options?: { resetPanels?: boolean; requireTranscript?: boolean }) => boolean;
  markWorkspaceClearSubmissionReplayReady: (
    workspacePath: string,
    sessionId: number | null,
  ) => boolean;
  updateRuntimeForSession: (
    sessionKey: string,
    patch:
      | Partial<SessionRuntimeState>
      | ((runtime: SessionRuntimeState) => Partial<SessionRuntimeState>),
  ) => void;
  setCurrentWorkspace: (path: string) => void;
  addSession: (workspacePath: string, session: Session) => void;
  removeSession: (
    workspacePath: string,
    sessionId: number,
    options?: { nextSessionId?: number | null },
  ) => void;
  updateSession: (workspacePath: string, sessionId: number, patch: Partial<Session>) => void;
  setCurrentSessionId: (id: number | null) => void;

  // Task Flow (now driven by real agent loop)
  taskFlow: TaskBlock[];
  revertDiffGroups: (groups: DiffRevertRequest[]) => Promise<DiffRevertResult[]>;

  // Data management
  clearChatHistory: (workspacePath?: string, review?: import("./sessionCollaborationDeletion").DeletionReview,
    discardDrafts?: boolean) => Promise<void>;
  resetAllSettings: () => void;

  // Workflow mode
  planLifecycle: PlanLifecycleState;
  isPlanApproved: boolean;
  planApprovalChoice: string | null;
  planArtifacts: PlanArtifact[];
  planStage: PlanStage;
  planTasks: PlanTask[];
  planExecutionEvidenceLedger: PlanExecutionEvidenceEntry[];
  planExecutionEvidenceCount: number;
  planAutoResumeCount: number;
  planExecutionProgressSnapshot: PlanExecutionProgressSnapshot | null;
  normalizedStreamState: NormalizedStreamState;
  pendingPlanApprovalHandoff: PlanApprovalHandoff | null;
  planApprovalExecutionStartedForTurnId: string | null;
  clearedPlanTurnId: string | null;
  runtimeEvents: MainThreadEvent[];
  harnessRunMarker: HarnessRunMarker | null;
  activeActionRequest: ActionRequest | null;
  rulesDraftReview?: import("../lib/projectInit").RulesDraftReview | null;
  turnRuntimeCheckpoints: TurnRuntimeCheckpointMap;
  runtimeV2Checkpoints: RuntimeV2CheckpointMap;
  runtimeV2EmergencyTerminalEnvelopes:
    RuntimeV2EmergencyTerminalEnvelopeMap;
  subagentClosureReceiptLedger: SubagentClosureReceiptLedger | null;
  setWorkflowMode: (mode: "chat" | "edit" | "plan") => void;
  setPlanStage: (stage: PlanStage) => void;
  upsertPlanArtifact: (artifact: PlanArtifact) => void;
  clearPlanArtifacts: () => void;
  planFileAvailability: PlanFileAvailability;
  verifyPlanDocumentAvailable: (reference: PlanDocumentRef) => Promise<boolean>;
  reconcileCurrentPlanFiles: () => Promise<void>;
  deletePersistedPlanFiles: () => Promise<{ removedDocumentIds: string[]; removedLegacyFiles: number; protectedPlanFiles: number } | null>;
  deleteBrowserValidationArtifacts: () => Promise<void>;
  setPlanTasks: (tasks: PlanTask[]) => void;
  setNormalizedStreamState: (state: NormalizedStreamState) => void;
  approvePlan: (approvalChoice?: string, expected?: PlanReviewResolutionIdentity, collaborate?: boolean) => Promise<boolean>;
  requestPlanRevision: (request: PlanReviewActionRequest, text: string) => Promise<boolean>;
  isPlanReviewDecisionPending: (sessionKey: string) => boolean;
  resumePlanExecution: (instruction: string) => boolean;
  continueApprovedWorkPlan: (sourceTurnId: string, authority: RuntimeV2PlanAuthority) => Promise<boolean>;
  reviseApprovedWorkPlan: (sourceTurnId: string, authority: RuntimeV2PlanAuthority) => Promise<boolean>;
  rejectPlan: (expected?: PlanReviewResolutionIdentity) => boolean;
  rejectPlanAndDeleteFiles: (expected?: PlanReviewResolutionIdentity) => Promise<void>;
  showWorkflowMenu: boolean;

  // Elapsed time tracking
  elapsedTime: number;

  // ── Agent Orchestrator State ──────────────────────────────────────
  agentStatus: AgentStatus;
  agentMessages: AgentMessage[];
  contextMemoryState: ContextMemoryState | null;
  contextMemoryStateByRuntimeKey: Record<string, ContextMemoryState | null>;
  providerCompatibilityByRuntimeKey: Record<string, ProviderCompatibilityRuntimeLaneState>;
  pendingReviewResolve: ((decision: ToolReviewDecision) => void) | null;
  pendingReviewTaskId: number | null;
  pendingToolCall: {
    toolCallId?: string;
    name: string;
    arguments: Record<string, unknown>;
    risk?: ToolPermissionActionRequest["risk"];
    localFileReadPath?: string;
    shellPermissionDecision?: ShellPermissionDecision;
  } | null;
  fullAccess: boolean;
  autoApproveTools: boolean;
  autoApproveToolScopes: SessionAutoApproveScope[];
  preferSubagents: boolean;
  webSearchEnabled: boolean;
  webSearchProvider: WebSearchProvider;
  webSearchSelection: SessionWebSearchSelection;
  webSearchServiceStatus: WebSearchServiceStatus;
  currentTurnExecutionConsent: { turnId: string | null; granted: boolean };
  approvedLocalFileReadPaths: string[];
  approvedShellPermissionRules: string[];
  readOnlyAutoApproveForSession: boolean;
  queuedUserMessage: QueuedUserMessage | null;
  activeGuidance: ActiveGuidance | null;
  workspaceTurnQueue: WorkspaceTurnQueueState | null;
  workspaceInstructionLedger: readonly WorkspaceInstructionLedgerEntry[];
  transcriptPartial: boolean;
  transcriptLoadedTurns: number;
  transcriptTotalTurns: number;
  pendingRunDecisionResolver:
    | ((choice: "approve_once" | "approve_thread" | "cancel") => void)
    | null;
  setFullAccess: (enabled: boolean) => void;
  setAutoApproveTools: (v: boolean) => void;
  setPreferSubagents: (v: boolean) => void;
  setWebSearchEnabled: (v: boolean) => void;
  setWebSearchProvider: (provider: WebSearchProvider) => void;
  setWebSearchSelection: (selection: SessionWebSearchSelection) => void;
  setWebSearchServiceStatus: (status: WebSearchServiceStatus) => void;
  refreshWebSearchServiceStatus: () => Promise<WebSearchServiceStatus | null>;
  resolveExecutionChoice: (choice: string, identity: UserChoiceResolutionIdentity, source?: "editor_reconnected") => Promise<boolean>;
  resolveStructuredUserChoice: (answer: import("../lib/userQuestions").UserChoiceAnswer, identity: UserChoiceResolutionIdentity) => Promise<boolean>;

  queueUserMessage: (
    text: string,
    images?: string[],
    options?: {
      afterTurnId?: string;
      sessionEpoch?: string;
      networkRead?: NetworkReadPolicy;
      remoteWeb?: QueuedUserMessage["remoteWeb"];
      contextMentions?: string[];
      attachedFiles?: AttachedFile[];
      knowledgeReferences?: readonly import("../lib/knowledgeReferences").KnowledgeReference[];
      runtimeIntentOverride?: ResolvedRunIntent;
      planInterviewMode?: PlanInterviewMode;

      /** Opaque one-shot capability captured by the visible composer submit. */

      /** Internal: already validated by the submit pipeline before send-gate queueing. */

      replyOptionRequestIdentity?: UserChoiceResolutionIdentity;
      replyOptionIsCustom?: boolean;
      parentRunIdOverride?: string;
    },
  ) => QueuedUserMessage | null;
  clearQueuedUserMessage: (options?: {
    expectedId?: string;
    disposition?: "consumed" | "discarded" | "restored";
    reason?: string;
  }) => boolean;
  setActiveGuidance: (text: string, target: CanonicalRunIdentity) => boolean;
  guideWorkspaceRun: (input: { text?: string; receiptId?: string; queuedMessageId?: string; target: CanonicalRunIdentity;
    coordinator?: typeof memberGuidanceAuthority }) => Promise<boolean>;
  guideCollaborationMember: (input: ManagedSessionCaller & {
    workspace: string; target: CanonicalRunIdentity; text: string;
  }) => Promise<boolean>;
  clearActiveGuidance: () => void;
  acceptWorkspaceInstruction: (
    input: AcceptWorkspaceInstructionInput,
  ) => Promise<WorkspaceInstructionAcceptance>;
  /** Reconcile a terminal head and claim at most one exact FIFO entry. */
  dispatchNextWorkspaceInstruction: (expectedSessionKey?: string) => boolean;
  withdrawWorkspaceInstruction: (entry: WorkspaceTurnQueueEntry, action: "edit" | "delete") => Promise<boolean>;
  restoreReturnedWorkspaceDrafts: (expectedQueue: WorkspaceTurnQueueState, draftText: string, hasDraftPayload: boolean) =>
    (Pick<WorkspaceInstructionPayload, "text" | "images" | "knowledgeReferences"> & {
      command?: ComposerCommandSelection["mode"];
    }) | null;
  resolveReview: (action: "accept" | "reject") => void;
  allowToolAction: (taskId: number, identity?: ToolPermissionResolutionIdentity) => void;
  rejectToolAction: (taskId: number, identity?: ToolPermissionResolutionIdentity) => void;
  approvePendingReviewOnce: (identity?: ToolPermissionResolutionIdentity) => void;
  approvePendingReviewForSession: (identity?: ToolPermissionResolutionIdentity) => void;

  updateJobList: (blockId: number, updater: (jobs: JobItem[]) => JobItem[]) => void;

  // Main entry point — sends a user message and starts the agent loop
  sendMessage: (
    text: string,
    images?: string[],
    options?: {
      hidden?: boolean;
      reuseCurrentTurn?: boolean;
      preservePlanState?: boolean;
      resolvedIntent?: ResolvedUserIntent;
      explicitIntent?: ResolvedUserIntent;
      semanticIntent?: SemanticTaskIntent;
      preparedChatAnswer?: import("../lib/submissionRuntimeContracts").RuntimeV2PreparedChatAnswer;
      preparedWorkspaceRead?: import("../lib/submissionRuntimeContracts").RuntimeV2PreparedWorkspaceRead;
      sourceInvestigationTurnId?: string;
      runtimeIntentOverride?: ResolvedUserIntent;
      forceExecuteRecoveryMode?: ExecuteRecoveryMode;
      forceExecuteRecoveryState?: ForcedExecuteRecoveryRuntimeState;
    commandDirective?: CommandDirective | null;
    executionConsentGranted?: boolean;
    skipIntentResolution?: boolean;
    turnTitle?: string;
      intentSummary?: string;
      uiParentTurnId?: string;
      parentPlanTurnId?: string;
      turnIdOverride?: string;
      createVisibleTurnForHiddenMessage?: boolean;
      contextMentionsSnapshot?: string[];
      attachedFilesSnapshot?: Array<AttachedFile | string>;
    knowledgeReferencesSnapshot?: readonly import("../lib/knowledgeReferences").KnowledgeReference[];
    planPurpose?: "plan" | "rules";
    planInterviewMode?: PlanInterviewMode;
    sourcePlanDraft?: import("../lib/planDrafts").PlanDraftRecord;
    approvedPlanContinuation?: ApprovedWorkPlanContinuationReference;

      /** Opaque one-shot capability captured before visible UI state is cleared. */

      queuedUserMessageId?: string;
      webSearchEnabledOverride?: boolean;
      networkReadOverride?: NetworkReadPolicy;
      remoteWebSubmission?: boolean;
      suppressFullAccess?: true;
      managedLimits?: Pick<ManagedSessionCaller, "restrictions" | "approvalRequired">;
      fromHistory?: true;
      editedTurnId?: string;
      onQueuedReplayPreflight?: (settled: Promise<{ kind: string }>) => void;
      submissionOriginSessionKey?: string;
      skipAutoPlanHydration?: boolean;
      parentRunIdOverride?: string;
      /** @deprecated Ignored without a valid goalContinuationEnvelope. */

      /** Reserved child run identity for an approved Plan handoff. */
      runIdOverride?: string;
      executionResumeRequestId?: string;
      editorVerificationReconnect?: UserChoiceResolutionIdentity;
      /** Exact one-shot Plan execution attempt consumed only after Run admission. */
      planExecutionLeaseId?: string;
      planExecutionInstructionHash?: string;
      /** Internal proof that an already-admitted Turn owns this dispatch. */
      workspaceInstructionClaim?: WorkspaceInstructionDispatchClaim;
      adoptExistingTurn?: boolean;
      admittedUserBlockId?: number;
    },
  ) => boolean;
  // Resume loop after human review
  _nextTaskId: () => number;

  // 回合分组视图
  currentTurnId: string | null;
  conversationTurns: ConversationTurn[];
  updateConversationTurn: (turnId: string, patch: Partial<ConversationTurn>) => void;
  setConversationTurnStatus: (turnId: string, status: ConversationTurnStatus) => void;
  setConversationTurnSummary: (turnId: string, summary: string) => void;
  toggleConversationTurnCollapsed: (turnId: string) => void;

  // ── Turn Management for Deduplication ────────────────────────────
  currentTurnState: {
    interceptorHandled: boolean;
    interceptorThought: string;
    lastReportedThought: string;
    lastReportedAssistantText: string;
    capsuleExplanation: CapsuleExplanationState;
    turnId: string;
  };
  startNewTurn: () => void;
  getCurrentRunIntent: () => ResolvedUserIntent;
  performMainControl: (input: MainControlRequest) => Promise<Record<string, unknown>>;
  launchWorkspaceSessionTask: (input: ManagedSessionCaller & {
    workspace: string;
    collaborationMember?: import("../lib/sessionCollaboration").SessionMember;
    sessionId?: number;
    targetEpoch?: string;
    title?: string;
    prompt: string;
    useRequestContext?: boolean;
    mode?: "analyze" | "execute";
    callerSessionKey: string;
  }) => Promise<
    | {
        ok: true;
        sessionId: number;
        sessionKey: string;
        turnId: string;
        title: string;
        mode: "analyze" | "execute";
        created: boolean;
        sessionEpoch: string;
        runId: string;
        attemptId: string;
        durable: boolean;
        phase: "accepted";
      }
    | { ok: false; errorCode: string; message: string; sessionId?: number; sessionKey?: string; turnId?: string }
  >;
  cancelWorkspaceSessionTask: (input: ManagedSessionCaller & {
    expectedTarget?: SessionRunTarget;
    stoppingBatch?: string;
    workspace: string;
    sessionId: number;
    callerSessionKey: string;
    reason?: string;
  }) => Promise<
    | {
        ok: true;
        sessionId: number;
        sessionKey: string;
        turnId: string | null;
        alreadyIdle: boolean;
        sessionEpoch?: string;
        runId?: string;
        attemptId?: string;
      }
    | { ok: false; errorCode: string; message: string }
  >;
}

function isPendingToolPermissionResolutionCurrent(
  state: AppState,
  taskId: number,
  identity: ToolPermissionResolutionIdentity | undefined,
  action: "approve_once" | "approve_session" | "reject",
): boolean {
  const request = state.activeActionRequest;
  const ownsPendingResolver = !!state.pendingReviewResolve && state.pendingReviewTaskId === taskId;
  const ownsPendingRequest = isToolPermissionActionRequest(request) && request.taskId === taskId;
  const exactIdentity = !identity || isExactToolPermissionResolutionIdentity(request, identity);
  const activeSessionKey = state.getCurrentSessionKey();
  const ownsActiveSession = !!activeSessionKey && request?.sessionKey === activeSessionKey;
  const planCapabilityCurrent = !isToolPermissionActionRequest(request) || !request.planExecution || (
    isToolPermissionPlanExecutionIdentityCurrent(request, state.planLifecycle) &&
    isPlanApprovalIdentityCurrent({
      artifacts: state.planArtifacts,
      revision: request.planExecution.planRevision,
      artifactHash: request.planExecution.artifactHash,
    })
  );
  if (
    ownsPendingResolver &&
    ownsPendingRequest &&
    exactIdentity &&
    ownsActiveSession &&
    planCapabilityCurrent
  ) return true;

  logStoreEvent("tool_permission_resolution_identity_mismatch", {
    action,
    requestedTaskId: taskId,
    receivedSessionKey: identity?.sessionKey || null,
    receivedTurnId: identity?.turnId || null,
    receivedRunId: identity?.runId || null,
    receivedRequestId: identity?.requestId || null,
    receivedIdentityTaskId: identity?.taskId ?? null,
    currentSessionKey: request?.sessionKey || null,
    currentTurnId: request?.turnId || null,
    currentRunId: request?.runId || null,
    currentRequestId: request?.requestId || null,
    currentTaskId: request?.kind === "tool_permission" ? request.taskId : null,
    currentActionKind: request?.kind || null,
    activeSessionKey,
    pendingReviewTaskId: state.pendingReviewTaskId,
    hasPendingResolver: !!state.pendingReviewResolve,
    planCapabilityCurrent,
  });
  return false;
}

function buildStalePendingPlanToolPermissionInvalidation(
  state: AppState,
): PendingPlanToolPermissionInvalidation | null {
  const request = state.activeActionRequest;
  if (
    !isToolPermissionActionRequest(request) ||
    !request.planExecution ||
    (
      isToolPermissionPlanExecutionIdentityCurrent(request, state.planLifecycle) &&
      isPlanApprovalIdentityCurrent({
        artifacts: state.planArtifacts,
        revision: request.planExecution.planRevision,
        artifactHash: request.planExecution.artifactHash,
      })
    )
  ) {
    return null;
  }
  return buildPendingPlanToolPermissionInvalidation(state, true);
}

function invalidateStalePendingPlanToolPermission(input: {
  state: AppState;
  action: "approve_once" | "approve_session" | "reject";
  applyPatch: (patch: Partial<AppState>) => void;
}): boolean {
  const invalidation = buildStalePendingPlanToolPermissionInvalidation(input.state);
  if (!invalidation) return false;
  input.applyPatch({ ...invalidation.patch });
  let settled = false;
  try {
    settled = settlePendingPlanToolPermissionInvalidation(invalidation);
  } catch (error) {
    logStoreEvent("stale_plan_tool_permission_settlement_failed", {
      action: input.action,
      requestId: invalidation.requestId,
      taskId: invalidation.taskId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  logStoreEvent("stale_plan_tool_permission_invalidated", {
    action: input.action,
    requestId: invalidation.requestId,
    taskId: invalidation.taskId,
    settled,
  });
  return true;
}

function normalizeProviderCompatibilityRuntimeLaneState(
  value: unknown,
): ProviderCompatibilityRuntimeLaneState | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<ProviderCompatibilityRuntimeLaneState>;
  const fallbackExpiresAt = Number(candidate.fallbackExpiresAt);
  const nativeSuccessStreak = Math.max(0, Math.floor(Number(candidate.nativeSuccessStreak) || 0));
  const lastFallbackAt = Math.max(0, Math.floor(Number(candidate.lastFallbackAt) || 0));
  const requiredToolChoiceFallbackExpiresAt = Number(
    candidate.requiredToolChoiceFallbackExpiresAt,
  );
  return {
    forceXmlTools: candidate.forceXmlTools === true,
    fallbackExpiresAt: Number.isFinite(fallbackExpiresAt) && fallbackExpiresAt > 0 ? fallbackExpiresAt : null,
    nativeSuccessStreak,
    lastFallbackAt,
    requiredToolChoiceFallbackExpiresAt:
      Number.isFinite(requiredToolChoiceFallbackExpiresAt) &&
      requiredToolChoiceFallbackExpiresAt > 0
        ? requiredToolChoiceFallbackExpiresAt
        : null,
  };
}

export function normalizeProviderCompatibilityByRuntimeKey(
  value: unknown,
): Record<string, ProviderCompatibilityRuntimeLaneState> {
  if (!value || typeof value !== "object") return {};
  const normalized: Record<string, ProviderCompatibilityRuntimeLaneState> = {};
  for (const [rawLaneKey, laneState] of Object.entries(value as Record<string, unknown>)) {
    const laneKey = String(rawLaneKey || "").trim();
    if (!laneKey) continue;
    const normalizedState = normalizeProviderCompatibilityRuntimeLaneState(laneState);
    if (normalizedState) normalized[laneKey] = normalizedState;
  }
  return normalized;
}

const defaultSkills: Skill[] = [];
const defaultKnowledgeBases: KnowledgeBase[] = [];
let legacySkillPackageMigration: Promise<void> | null = null;

const DEFAULT_MCP_SERVERS: MCPServer[] = [
  { name: "unityMCP", type: "http", url: "http://localhost:8080/mcp", enabled: true },
];

function normalizeAppIconVariant(value: unknown): AppConfig["appIconVariant"] {
  return value === "light" ? "light" : "dark";
}

function normalizeMcpServers(servers: unknown): MCPServer[] {
  if (!Array.isArray(servers)) {
    registerStdioMcpServers(DEFAULT_MCP_SERVERS);
    return DEFAULT_MCP_SERVERS;
  }
  const result: MCPServer[] = [];
  for (const server of servers as any[]) {
    const name = String(server?.name || "").trim();
    if (!name) continue;
    const type = server?.type === "stdio" ? ("stdio" as const) : ("http" as const);
    const enabled = server?.enabled !== false;
    if (type === "http") {
      const url = String(server?.url || "").trim();
      if (!url) continue;
      result.push({ name, type: "http", url, enabled });
      continue;
    }
    const url = String(server?.url || "").trim() || stdioServerUrl(name);
    const command = typeof server?.command === "string" ? server.command.trim() : "";
    const args = Array.isArray(server?.args)
      ? server.args.map((arg: unknown) => String(arg ?? ""))
      : undefined;
    let env: Record<string, string> | undefined;
    if (server?.env && typeof server.env === "object" && !Array.isArray(server.env)) {
      const normalizedEnv: Record<string, string> = {};
      for (const [rawKey, rawVal] of Object.entries(server.env)) {
        const key = String(rawKey).trim();
        if (key) normalizedEnv[key] = String(rawVal ?? "");
      }
      if (Object.keys(normalizedEnv).length > 0) env = normalizedEnv;
    }
    const cwd = typeof server?.cwd === "string" && server.cwd.trim() ? server.cwd.trim() : undefined;
    const presetId =
      typeof server?.presetId === "string" && server.presetId.trim() ? server.presetId.trim() : undefined;
    const approvedCommandDigest =
      typeof server?.approvedCommandDigest === "string" && server.approvedCommandDigest.trim()
        ? server.approvedCommandDigest.trim()
        : undefined;
    result.push({
      name,
      type: "stdio",
      url,
      enabled,
      ...(command ? { command } : {}),
      ...(args ? { args } : {}),
      ...(env ? { env } : {}),
      ...(cwd ? { cwd } : {}),
      ...(presetId ? { presetId } : {}),
      ...(approvedCommandDigest ? { approvedCommandDigest } : {}),
    });
  }
  registerStdioMcpServers(result);
  return result;
}

function filterMcpDiscoveryForServers(
  tools: MCPTool[],
  toolServerMap: Record<string, string>,
  servers: MCPServer[],
): { tools: MCPTool[]; toolServerMap: Record<string, string> } {
  const enabled = new Map<string, Set<string>>();
  for (const server of servers) {
    if (server.enabled === false) continue;
    if (!enabled.has(server.url)) enabled.set(server.url, new Set());
    enabled.get(server.url)!.add(server.name);
  }
  return orderedMcpDiscovery(tools.filter(tool => {
    const origin = tool._mainMcpOrigin;
    if (origin) return enabled.get(origin.serverUrl)?.has(origin.serverName);
    return enabled.has(toolServerMap[tool.name]);
  }), toolServerMap);
}

const defaultSessionsByWorkspace: Record<string, Session[]> = {};

function getWorkspaceDisplayName(path: string): string {
  const normalized = String(path || "").replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.split("/").filter(Boolean).pop() || normalized || "Workspace";
}

function normalizeWorkspaceEntries(
  entries: WorkspaceEntry[] | undefined,
  sessionsByWorkspace: Record<string, Session[]> = {},
  currentWorkspace = "",
): WorkspaceEntry[] {
  const now = Date.now();
  const byPath = new Map<string, WorkspaceEntry>();
  const shouldInferFromSessions = entries === undefined;
  for (const entry of entries || []) {
    const path = String(entry?.path || "").trim();
    if (!path || path === GLOBAL_CHAT_KEY) continue;
    byPath.set(path, {
      path,
      name: String(entry.name || "").trim() || getWorkspaceDisplayName(path),
      addedAt: Number(entry.addedAt) || now,
      lastActiveAt: Number(entry.lastActiveAt) || Number(entry.addedAt) || now,
      ...(entry.pinned === true ? { pinned: true } : {}),
    });
  }
  if (shouldInferFromSessions) {
    Object.keys(sessionsByWorkspace || {}).forEach((path) => {
      if (!path || path === GLOBAL_CHAT_KEY || byPath.has(path)) return;
      byPath.set(path, {
        path,
        name: getWorkspaceDisplayName(path),
        addedAt: now,
        lastActiveAt: now,
      });
    });
  }
  const active = String(currentWorkspace || "").trim();
  if (shouldInferFromSessions && active && active !== GLOBAL_CHAT_KEY && !byPath.has(active)) {
    byPath.set(active, {
      path: active,
      name: getWorkspaceDisplayName(active),
      addedAt: now,
      lastActiveAt: now,
    });
  }
  return Array.from(byPath.values());
}

const defaultNormalizedStreamState: NormalizedStreamState = {
  visibleText: "",
  hiddenThought: "",
  replyOptions: [],
  hasExplicitUserChoiceRequest: false,
  toolCalls: [],
  finishReason: null,
};

const PLAN_EXECUTION_PROGRESS_DEFAULT_MAX_ITERATIONS = 50;

const defaultHookDefinitions: HookDefinition[] = [];

function createDefaultCurrentTurnState() {
  return {
    interceptorHandled: false,
    interceptorThought: "",
    lastReportedThought: "",
    lastReportedAssistantText: "",
    capsuleExplanation: null,
    turnId: "",
  };
}

function normalizeLiveConversationTurns(
  turns: ConversationTurn[] | undefined,
): ConversationTurn[] {
  return (turns || []).map((turn) => {
    return {
      ...turn,
      processCollapsed: turn.processCollapsed ?? turn.collapsed ?? false,
      collapsed: turn.processCollapsed ?? turn.collapsed ?? false,
    };
  });
}

export function normalizeInterruptedConversationTurnsForRestore(
  turns: ConversationTurn[] | undefined,
  _taskFlow: TaskBlock[],
  hasWorkspaceContainer = false,
): ConversationTurn[] {
  return normalizeLiveConversationTurns(turns).map((normalizedTurn) => {
    const turn = {
      ...normalizedTurn,
      mode: resolveWorkspaceAwareWorkflowMode(
        normalizedTurn.mode || "chat",
        hasWorkspaceContainer,
      ),
    };
    if (turn.status !== "executing" && turn.status !== "planning") return turn;
    return {
      ...turn,
      status: "paused",
      summary: String(turn.summary || "").trim() || "Execution was interrupted by an application restart; progress is preserved and resumable.",
    };
  });
}

function nextRestoredTaskBlockId(
  taskFlow: TaskBlock[],
  conversationTurns: ConversationTurn[],
  reservedTaskBlockIds: readonly number[] = [],
): number {
  const occupied = new Set<number>();
  for (const block of taskFlow) {
    if (Number.isSafeInteger(block.id) && block.id > 0) occupied.add(block.id);
  }
  for (const turn of conversationTurns) {
    for (const blockId of turn.blockIds) {
      if (Number.isSafeInteger(blockId) && blockId > 0) occupied.add(blockId);
    }
  }
  for (const blockId of reservedTaskBlockIds) {
    if (Number.isSafeInteger(blockId) && blockId > 0) occupied.add(blockId);
  }
  let maxId = 0;
  for (const id of occupied) maxId = Math.max(maxId, id);
  if (maxId < Number.MAX_SAFE_INTEGER) return maxId + 1;
  for (let candidate = 1; candidate < Number.MAX_SAFE_INTEGER; candidate += 1) {
    if (!occupied.has(candidate)) return candidate;
  }
  throw new Error("RESTORE_TASK_BLOCK_ID_EXHAUSTED");
}

function buildRestoredTerminalFinalText(input: {
  resultKind: "success" | "partial" | "blocked" | "error" | "canceled";
  runSummary?: string | null;
  markerError?: string | null;
  markerReason?: string | null;
  turn?: ConversationTurn | null;
}): string {
  const useChinese = /[^\x00-\x7F]/.test(String(input.turn?.userPrompt || ""));
  const prefix = useChinese
    ? {
        success: "本轮运行已完成；恢复时已补齐此前未写入界面的最终结论。",
        partial: "本轮已得出部分完成结论；恢复时已补齐最终说明。",
        blocked: "本轮已得出受阻结论；恢复时已补齐最终说明。",
        error: "本轮已得出错误结论；恢复时已补齐最终说明。",
        canceled: "本轮已取消；恢复时已补齐最终说明。",
      }[input.resultKind]
    : {
        success: "This run completed. Its missing final conclusion was recovered from the terminal checkpoint.",
        partial: "This run concluded with a partial result. Its missing final explanation was recovered.",
        blocked: "This run concluded as blocked. Its missing final explanation was recovered.",
        error: "This run concluded with an error. Its missing final explanation was recovered.",
        canceled: "This run was canceled. Its missing final explanation was recovered.",
      }[input.resultKind];
  const detail = String(
    input.resultKind === "error"
      ? input.markerError || input.runSummary || input.markerReason || input.turn?.summary || ""
      : input.runSummary || input.markerReason || input.turn?.summary || "",
  ).trim();
  return detail && detail !== prefix ? `${prefix}\n\n${detail}` : prefix;
}

function canonicalizeRestoredTerminalTurnFinal(input: {
  taskFlow: TaskBlock[];
  conversationTurns: ConversationTurn[];
  turnId: string;
  resultKind: "success" | "partial" | "blocked" | "error" | "canceled";
  runId?: string | null;
  parentRunId?: string | null;
  completedAt?: number | null;
  runSummary?: string | null;
  markerError?: string | null;
  markerReason?: string | null;
  finalText?: string | null;
  forceFinalText?: boolean;
  /** Durable FIFO receipts reserve their user block IDs before projection. */
  reservedTaskBlockIds?: readonly number[];
}): { taskFlow: TaskBlock[]; conversationTurns: ConversationTurn[] } {
  const turn = input.conversationTurns.find((candidate) => candidate.id === input.turnId);
  const restoredFinalText = String(input.finalText || "").trim() ||
    buildRestoredTerminalFinalText({
      resultKind: input.resultKind,
      runSummary: input.runSummary,
      markerError: input.markerError,
      markerReason: input.markerReason,
      turn,
    });
  const finalIndexes = input.taskFlow.flatMap((block, index) =>
    block.type === "agent" &&
    block.turnId === input.turnId &&
    block.visibility === "assistant_final"
      ? [index]
      : []
  );
  const canonicalFinalIndex = finalIndexes.length > 0
    ? finalIndexes[finalIndexes.length - 1]
    : undefined;
  const existingFinal = canonicalFinalIndex === undefined
    ? null
    : input.taskFlow[canonicalFinalIndex];
  const finalBlockId = existingFinal?.id ?? nextRestoredTaskBlockId(
    input.taskFlow,
    input.conversationTurns,
    input.reservedTaskBlockIds,
  );
  let taskFlow = input.taskFlow.map((block, index) => {
    if (
      index === canonicalFinalIndex &&
      block.type === "agent" &&
      block.turnId === input.turnId &&
      block.visibility === "assistant_final"
    ) {
      return {
        ...stripAssistantPublicProgress(block),
        content: input.forceFinalText || !String(block.content || "").trim()
          ? restoredFinalText
          : block.content,
        streaming: false,
        hiddenProcess: false,
        visibility: "assistant_final" as const,
      };
    }
    if (
      index !== canonicalFinalIndex &&
      block.type === "agent" &&
      block.turnId === input.turnId &&
      block.visibility === "assistant_final"
    ) {
      return {
        ...stripAssistantPublicProgress(block),
        visibility: "assistant_update" as const,
      };
    }
    return block;
  });
  if (canonicalFinalIndex === undefined) {
    taskFlow = [...taskFlow, {
      id: finalBlockId,
      turnId: input.turnId,
      type: "agent",
      content: restoredFinalText,
      streaming: false,
      hiddenProcess: false,
      visibility: "assistant_final",
    }];
  }
  const runId = String(input.runId || turn?.runtimeOutcome?.runId || "").trim() ||
    `restored-run-${input.turnId}`;
  const parentRunId = input.parentRunId !== undefined
    ? input.parentRunId
    : turn?.runtimeOutcome?.parentRunId || null;
  const completedAt = Math.max(
    0,
    Number(input.completedAt) || Number(turn?.runtimeOutcome?.updatedAt) || Date.now(),
  );
  const reason = String(
    input.markerError ||
    input.markerReason ||
    input.runSummary ||
    turn?.runtimeOutcome?.reason ||
    "restored_turn_completion",
  ).trim() || "restored_turn_completion";
  const authoritativeSummary = String(
    input.runSummary || input.markerError || input.markerReason || turn?.summary || "",
  ).trim();
  const restoredSummary = input.forceFinalText
    ? authoritativeSummary || restoredFinalText
    : summarizeAssistantText(authoritativeSummary);
  return {
    taskFlow,
    conversationTurns: input.conversationTurns.map((turn) =>
      turn.id === input.turnId
        ? {
            ...turn,
            status: input.forceFinalText && input.resultKind === "error"
              ? "error" as const
              : "done" as const,
            ...(restoredSummary ? { summary: restoredSummary } : {}),
            runtimeOutcome: {
              status: "completed" as const,
              reason,
              resultKind: input.resultKind,
              runId,
              parentRunId,
              updatedAt: completedAt,
            },
            blockIds: turn.blockIds.includes(finalBlockId)
              ? turn.blockIds
              : [...turn.blockIds, finalBlockId],
          }
        : turn
    ),
  };
}

type WorkspaceInstructionTerminalResultKind =
  | "success"
  | "partial"
  | "blocked"
  | "error"
  | "canceled";

function workspaceInstructionEnvelopeIdentity(
  entry: WorkspaceTurnQueueEntry,
): string {
  return buildWorkspaceTurnQueueEntryIdentity(entry);
}

function projectWorkspaceQueueReturn(
  state: AppState,
  captured: Pick<WorkspaceTurnQueueState, "sessionKey" | "sessionEpoch" | "entries">,
  action: "edit" | "delete",
  stoppedTurnId?: string,
): AppState {
  const queue = state.workspaceTurnQueue;
  if (queue?.sessionKey !== captured.sessionKey || queue.sessionEpoch !== captured.sessionEpoch) return state;
  if (stoppedTurnId && !state.runtimeEvents.some(event => event.type === "turn.completed" && event.threadId === queue.sessionKey &&
      event.turnId === stoppedTurnId && event.resultKind === "canceled")) return state;

  const startedTurns = new Set(state.runtimeEvents.flatMap(event => event.threadId === queue.sessionKey &&
    (event.type === "run.started" || event.type === "turn.completed") ? [event.turnId] : []));
  for (const turn of state.conversationTurns) {
    if (turn.runtimeOutcome) startedTurns.add(turn.id);
  }
  const capturedByReceipt = new Map(captured.entries.map(entry => [entry.receipt.receiptId, entry]));
  const ledgerBySubmission = new Map(state.workspaceInstructionLedger.map(entry => [entry.clientSubmissionId, entry]));
  const receiptIds = queue.entries.flatMap(entry => {
    const original = capturedByReceipt.get(entry.receipt.receiptId);
    const recorded = ledgerBySubmission.get(entry.receipt.clientSubmissionId);
    return original && entry.receipt.turnId !== (stoppedTurnId ?? state.currentTurnId) &&
      (!recorded || recorded.receipt.receiptId === entry.receipt.receiptId) &&
      !startedTurns.has(entry.receipt.turnId) && !state.runtimeV2Checkpoints?.[entry.receipt.turnId] &&
      !state.turnRuntimeCheckpoints?.[entry.receipt.turnId]?.canonical.run &&
      ((entry.instruction === original.instruction && entry.receipt === original.receipt) ||
        workspaceInstructionEnvelopeIdentity(entry) === workspaceInstructionEnvelopeIdentity(original))
      ? [entry.receipt.receiptId] : [];
  });
  const transition = reduceWorkspaceTurnQueue(queue, {
    type: action === "edit" ? "return_to_composer" : "discard_queued",
    expectedVersion: queue.version, at: Math.max(Date.now(), queue.updatedAt),
    sessionKey: queue.sessionKey, sessionEpoch: queue.sessionEpoch, receiptIds,
  });
  if (!transition.returnedEntries?.length) return state;
  for (const { receipt, instruction } of transition.returnedEntries) {
    const { clientSubmissionId } = receipt;
    const { text, images, contextMentions, attachedFiles, knowledgeReferences } = instruction.payload;
    const dispatchHints = instruction.payload.dispatchHints || {};
    const payloadIdentity = ledgerBySubmission.get(clientSubmissionId)?.payloadIdentity ??
      buildWorkspaceInstructionPayloadIdentity({
        text,
        images: [...(images || [])],
        contextMentions: [...(contextMentions || [])],
        attachedFiles: [...(attachedFiles || [])],
        knowledgeReferences,
        source: instruction.source,
        dispatchHints: Object.keys(dispatchHints).length ? dispatchHints : undefined,
      });
    // Both actions retire the receipt for paging, replay and stale saves.
    // Only Edit puts a payload in returnedDrafts.
    ledgerBySubmission.set(clientSubmissionId, { clientSubmissionId, payloadIdentity, receipt, returnedToComposer: true });
  }
  const ledger = [...ledgerBySubmission.values()];
  const { conversationTurns, taskFlow } = filterReturnedWorkspaceTranscript({
    conversationTurns: state.conversationTurns,
    taskFlow: state.taskFlow,
    ledger,
    sessionKey: queue.sessionKey,
    sessionEpoch: queue.sessionEpoch,
  });
  return {
    ...state,
    workspaceTurnQueue: transition.state,
    workspaceInstructionLedger: ledger,
    taskFlow,
    conversationTurns,
    ...resolveSessionTranscriptPageMetadata({
      loadedTurns: conversationTurns.length,
      totalTurns: state.transcriptTotalTurns - transition.returnedEntries.length,
      hasMore: state.transcriptPartial,
    }),
  };
}

/** Synchronous submit acceptance transfers the exact FIFO claim to its Turn. */
function acknowledgeWorkspaceInstructionClaim(
  state: AppState,
  claim: WorkspaceInstructionDispatchClaim,
): WorkspaceTurnQueueState | null {
  const queue = state.workspaceTurnQueue;
  const entry = queue?.entries[0];
  if (!queue || !entry || !isSessionRuntimeActive(state, claim.sessionKey) ||
    !isWorkspaceInstructionDispatchClaimCurrent(queue, {
      adoptExistingTurn: true, workspaceInstructionClaim: claim,
      turnIdOverride: claim.turnId, admittedUserBlockId: claim.admittedUserBlockId,
    }) || getPendingSessionCancellation(claim.sessionKey)) return null;
  const inspection = inspectWorkspaceInstructionTerminalProjection({
    entry, sessionKey: claim.sessionKey, taskFlow: state.taskFlow,
    conversationTurns: state.conversationTurns, runtimeEvents: state.runtimeEvents,
  });
  if (!inspection.owner || inspection.terminals.length > 0 ||
    isConversationTurnRuntimeClosed(inspection.owner.turn.runtimeOutcome) ||
    !(state.currentTurnId === claim.turnId ||
      (state.harnessRunMarker?.sessionKey === claim.sessionKey &&
        state.harnessRunMarker.turnId === claim.turnId))) return null;
  const transition = reduceWorkspaceTurnQueue(queue, {
    type: "ack", expectedVersion: queue.version, at: Date.now(),
    claimId: claim.claimId, sessionKey: queue.sessionKey, sessionEpoch: queue.sessionEpoch,
    turnOwner: {
      sessionKey: queue.sessionKey, sessionEpoch: queue.sessionEpoch,
      turnId: entry.receipt.turnId, receiptId: entry.receipt.receiptId,
      clientSubmissionId: entry.instruction.clientSubmissionId,
      instructionEnvelopeIdentity: workspaceInstructionEnvelopeIdentity(entry),
    },
  });
  return transition.disposition === "applied" ? transition.state : null;
}

function sameStringSequence(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  const normalizedLeft = left || [];
  const normalizedRight = right || [];
  return normalizedLeft.length === normalizedRight.length &&
    normalizedLeft.every((value, index) => value === normalizedRight[index]);
}

function resolveExactWorkspaceInstructionProjection(input: {
  entry: WorkspaceTurnQueueEntry;
  taskFlow: readonly TaskBlock[];
  conversationTurns: readonly ConversationTurn[];
}): { turn: ConversationTurn; userBlock: Extract<TaskBlock, { type: "user" }> } | null {
  const { entry } = input;
  const expectedContextItems = buildWorkspaceInstructionUserContext({
    contextMentions: entry.instruction.payload.contextMentions
      ? [...entry.instruction.payload.contextMentions]
      : [],
    attachedFiles: entry.instruction.payload.attachedFiles
      ? entry.instruction.payload.attachedFiles.map((file) => ({ ...file }))
      : [],
    knowledgeReferences: entry.instruction.payload.knowledgeReferences || [],
    images: entry.instruction.payload.images
      ? [...entry.instruction.payload.images]
      : [],
    workspace: "",
    language: "en",
  });
  const contextItemIdentitiesEqual = (
    left: Extract<TaskBlock, { type: "user" }>["contextItems"],
  ) => {
    const normalizedLeft = sanitizeUserContextItemsForPersist(left) || [];
    const normalizedRight = sanitizeUserContextItemsForPersist(expectedContextItems) || [];
    return normalizedLeft.length === normalizedRight.length &&
      normalizedLeft.every((item, index) => {
        const candidate = normalizedRight[index];
        return item.id === candidate.id &&
          item.kind === candidate.kind &&
          (item.path || "") === (candidate.path || "");
      });
  };
  const sourceTurns = input.conversationTurns.filter(
    (candidate) => candidate.id === entry.receipt.turnId,
  );
  const submissionTurns = input.conversationTurns.filter(
    (candidate) =>
      candidate.clientSubmissionId === entry.instruction.clientSubmissionId,
  );
  const receiptTurns = input.conversationTurns.filter(
    (candidate) =>
      candidate.workspaceInstructionReceiptId === entry.receipt.receiptId,
  );
  const turn = sourceTurns.length === 1 &&
      submissionTurns.length === 1 &&
      receiptTurns.length === 1 &&
      sourceTurns[0] === submissionTurns[0] &&
      sourceTurns[0] === receiptTurns[0] &&
      sourceTurns[0].id === entry.receipt.turnId &&
    sourceTurns[0].clientSubmissionId === entry.instruction.clientSubmissionId &&
    sourceTurns[0].workspaceInstructionReceiptId === entry.receipt.receiptId &&
    sourceTurns[0].workspaceInstructionSource === entry.instruction.source &&
    sourceTurns[0].userPrompt === entry.instruction.payload.text &&
    sourceTurns[0].blockIds.filter(
      (blockId) => blockId === entry.receipt.userBlockId,
    ).length === 1 &&
    sourceTurns[0].createdAt === entry.receipt.acceptedAt
    ? sourceTurns[0]
    : null;
  const userBlockIdCandidates = input.taskFlow.filter(
    (block) => block.id === entry.receipt.userBlockId,
  );
  const sourceUserBlocks = input.taskFlow.filter((block) =>
    block.type === "user" && block.turnId === entry.receipt.turnId
  );
  const userBlock = userBlockIdCandidates.length === 1 &&
      sourceUserBlocks.length === 1 &&
      userBlockIdCandidates[0] === sourceUserBlocks[0] &&
      userBlockIdCandidates[0].type === "user" &&
      userBlockIdCandidates[0].id === entry.receipt.userBlockId &&
      userBlockIdCandidates[0].turnId === entry.receipt.turnId &&
      userBlockIdCandidates[0].content === entry.instruction.payload.text &&
      sameStringSequence(
        userBlockIdCandidates[0].images,
        entry.instruction.payload.images,
      ) &&
      contextItemIdentitiesEqual(userBlockIdCandidates[0].contextItems)
    ? userBlockIdCandidates[0]
    : null;
  return turn && userBlock ? { turn, userBlock } : null;
}

function inspectWorkspaceInstructionTerminalProjection(input: {
  entry: WorkspaceTurnQueueEntry;
  sessionKey: string;
  taskFlow: readonly TaskBlock[];
  conversationTurns: readonly ConversationTurn[];
  runtimeEvents: readonly MainThreadEvent[];
}): {
  owner: { turn: ConversationTurn; userBlock: Extract<TaskBlock, { type: "user" }> } | null;
  terminals: Extract<MainThreadEvent, { type: "turn.completed" }>[];
  canonical: boolean;
} {
  const owner = resolveExactWorkspaceInstructionProjection(input);
  const terminals = input.runtimeEvents.filter(
    (event): event is Extract<MainThreadEvent, { type: "turn.completed" }> =>
      event.type === "turn.completed" &&
      event.threadId === input.sessionKey &&
      event.turnId === input.entry.receipt.turnId,
  );
  const outcome = owner?.turn.runtimeOutcome?.status === "completed"
    ? owner.turn.runtimeOutcome
    : null;
  const starts = outcome
    ? input.runtimeEvents.filter((event) =>
        event.type === "run.started" &&
        event.threadId === input.sessionKey &&
        event.turnId === input.entry.receipt.turnId &&
        event.runId === outcome.runId &&
        event.parentRunId === outcome.parentRunId
      )
    : [];
  const conclusions = outcome
    ? input.runtimeEvents.filter(
        (event): event is Extract<MainThreadEvent, { type: "run.completed" }> =>
          event.type === "run.completed" &&
          event.threadId === input.sessionKey &&
          event.turnId === input.entry.receipt.turnId &&
          event.runId === outcome.runId &&
          event.parentRunId === outcome.parentRunId,
      )
    : [];
  const aborts = outcome
    ? input.runtimeEvents.filter(
        (event): event is Extract<MainThreadEvent, { type: "run.aborted" }> =>
          event.type === "run.aborted" &&
          event.threadId === input.sessionKey &&
          event.turnId === input.entry.receipt.turnId &&
          event.runId === outcome.runId &&
          event.parentRunId === outcome.parentRunId,
      )
    : [];
  const allOutcomeRunStarts = outcome
    ? input.runtimeEvents.filter((event) =>
        event.type === "run.started" &&
        event.threadId === input.sessionKey &&
        event.turnId === input.entry.receipt.turnId &&
        event.runId === outcome.runId
      )
    : [];
  const allOutcomeRunConclusions = outcome
    ? input.runtimeEvents.filter((event) =>
        event.type === "run.completed" &&
        event.threadId === input.sessionKey &&
        event.turnId === input.entry.receipt.turnId &&
        event.runId === outcome.runId
      )
    : [];
  const allOutcomeRunAborts = outcome
    ? input.runtimeEvents.filter(
        (event): event is Extract<MainThreadEvent, { type: "run.aborted" }> =>
          event.type === "run.aborted" &&
          event.threadId === input.sessionKey &&
          event.turnId === input.entry.receipt.turnId &&
          event.runId === outcome.runId,
      )
    : [];
  const finals = input.taskFlow.filter(
    (block): block is Extract<TaskBlock, { type: "agent" }> =>
      block.type === "agent" &&
      block.turnId === input.entry.receipt.turnId &&
      block.visibility === "assistant_final",
  );
  const terminal = terminals[0];
  const start = starts[0];
  const conclusion = conclusions[0];
  const sourceStarts = input.runtimeEvents.filter(
    (event): event is Extract<MainThreadEvent, { type: "run.started" }> =>
      event.type === "run.started" &&
      event.threadId === input.sessionKey &&
      event.turnId === input.entry.receipt.turnId,
  );
  const sourceConclusions = input.runtimeEvents.filter(
    (event): event is Extract<MainThreadEvent, { type: "run.completed" }> =>
      event.type === "run.completed" &&
      event.threadId === input.sessionKey &&
      event.turnId === input.entry.receipt.turnId,
  );
  const sourceAborts = input.runtimeEvents.filter(
    (event): event is Extract<MainThreadEvent, { type: "run.aborted" }> =>
      event.type === "run.aborted" &&
      event.threadId === input.sessionKey &&
      event.turnId === input.entry.receipt.turnId,
  );
  const everySourceRunIsClosed = !!terminal &&
    sourceStarts.every((candidateStart) => {
      const matching = sourceConclusions.filter((candidateConclusion) =>
        candidateConclusion.runId === candidateStart.runId &&
        candidateConclusion.parentRunId === candidateStart.parentRunId
      );
      return sourceStarts.filter(
        (candidate) => candidate.runId === candidateStart.runId,
      ).length === 1 &&
        matching.length === 1 &&
        input.runtimeEvents.indexOf(candidateStart) < input.runtimeEvents.indexOf(matching[0]) &&
        input.runtimeEvents.indexOf(matching[0]) < input.runtimeEvents.indexOf(terminal);
    }) &&
    sourceConclusions.every((candidateConclusion) => {
      const matching = sourceStarts.filter((candidateStart) =>
        candidateStart.runId === candidateConclusion.runId &&
        candidateStart.parentRunId === candidateConclusion.parentRunId
      );
      const matchingAborts = sourceAborts.filter((candidateAbort) =>
        candidateAbort.runId === candidateConclusion.runId &&
        candidateAbort.parentRunId === candidateConclusion.parentRunId
      );
      return sourceConclusions.filter(
        (candidate) => candidate.runId === candidateConclusion.runId,
      ).length === 1 &&
        matching.length === 1 &&
        ((candidateConclusion.resultKind || "success") === "canceled"
          ? matchingAborts.length === 1 &&
            input.runtimeEvents.indexOf(matching[0]) < input.runtimeEvents.indexOf(matchingAborts[0]) &&
            input.runtimeEvents.indexOf(matchingAborts[0]) < input.runtimeEvents.indexOf(candidateConclusion)
          : matchingAborts.length === 0) &&
        input.runtimeEvents.indexOf(matching[0]) <
          input.runtimeEvents.indexOf(candidateConclusion) &&
        input.runtimeEvents.indexOf(candidateConclusion) < input.runtimeEvents.indexOf(terminal);
    }) &&
    sourceAborts.every((candidateAbort) => {
      const matchingStarts = sourceStarts.filter((candidateStart) =>
        candidateStart.runId === candidateAbort.runId &&
        candidateStart.parentRunId === candidateAbort.parentRunId
      );
      const matchingConclusions = sourceConclusions.filter((candidateConclusion) =>
        candidateConclusion.runId === candidateAbort.runId &&
        candidateConclusion.parentRunId === candidateAbort.parentRunId &&
        (candidateConclusion.resultKind || "success") === "canceled"
      );
      return sourceAborts.filter(
        (candidate) => candidate.runId === candidateAbort.runId,
      ).length === 1 &&
        matchingStarts.length === 1 &&
        matchingConclusions.length === 1 &&
        input.runtimeEvents.indexOf(matchingStarts[0]) < input.runtimeEvents.indexOf(candidateAbort) &&
        input.runtimeEvents.indexOf(candidateAbort) < input.runtimeEvents.indexOf(matchingConclusions[0]) &&
        input.runtimeEvents.indexOf(matchingConclusions[0]) < input.runtimeEvents.indexOf(terminal);
    });
  const exactCancellationBoundaryIsCanonical = outcome?.resultKind === "canceled"
    ? aborts.length === 1 &&
      allOutcomeRunAborts.length === 1 &&
      !!start &&
      !!conclusion &&
      input.runtimeEvents.indexOf(start) < input.runtimeEvents.indexOf(aborts[0]) &&
      input.runtimeEvents.indexOf(aborts[0]) < input.runtimeEvents.indexOf(conclusion)
    : aborts.length === 0 && allOutcomeRunAborts.length === 0;
  return {
    owner,
    terminals,
    canonical: !!owner &&
      terminals.length === 1 &&
      starts.length === 1 &&
      conclusions.length === 1 &&
      allOutcomeRunStarts.length === 1 &&
      allOutcomeRunConclusions.length === 1 &&
      exactCancellationBoundaryIsCanonical &&
      everySourceRunIsClosed &&
      finals.length === 1 &&
      !!terminal &&
      !!start &&
      !!conclusion &&
      input.runtimeEvents.indexOf(start) < input.runtimeEvents.indexOf(conclusion) &&
      input.runtimeEvents.indexOf(conclusion) < input.runtimeEvents.indexOf(terminal) &&
      (terminal.resultKind || "success") === outcome?.resultKind &&
      (conclusion.resultKind || "success") === outcome?.resultKind &&
      conclusion.summary === owner.turn.summary &&
      finals[0].streaming !== true &&
      finals[0].content === conclusion.summary,
  };
}

function uniqueWorkspaceRecoveryTurnId(input: {
  receiptId: string;
  taskFlow: readonly TaskBlock[];
  conversationTurns: readonly ConversationTurn[];
  runtimeEvents: readonly MainThreadEvent[];
}): string {
  const safeReceiptId = input.receiptId
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "receipt";
  const base = `workspace-recovery-${safeReceiptId}`;
  let candidate = base;
  let suffix = 2;
  const occupied = (turnId: string) =>
    input.conversationTurns.some((turn) => turn.id === turnId) ||
    input.taskFlow.some((block) => block.turnId === turnId) ||
    input.runtimeEvents.some((event) => "turnId" in event && event.turnId === turnId);
  while (occupied(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function uniqueWorkspaceConclusionRunId(
  runtimeEvents: readonly MainThreadEvent[],
  preferredId: string,
): string {
  const base = preferredId
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "run-workspace-conclusion";
  let candidate = base;
  let suffix = 2;
  while (runtimeEvents.some((event) => "runId" in event && event.runId === candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

/**
 * Close one exact durable FIFO receipt without trusting a lookalike turnId.
 * Exact owners are repaired in place; ambiguous history is left untouched and
 * receives a separate visible recovery child with a self-consistent lifecycle.
 */
function concludeWorkspaceInstructionEntry(input: {
  entry: WorkspaceTurnQueueEntry;
  sessionKey: string;
  taskFlow: TaskBlock[];
  conversationTurns: ConversationTurn[];
  runtimeEvents: MainThreadEvent[];
  resultKind: WorkspaceInstructionTerminalResultKind;
  summary: string;
  timestampMs: number;
  forceRecovery?: boolean;
  recoveryReason?: string | null;
  language: "zh" | "en";
  reservedTaskBlockIds?: readonly number[];
}): {
  taskFlow: TaskBlock[];
  conversationTurns: ConversationTurn[];
  runtimeEvents: MainThreadEvent[];
  disposition: "canonical" | "source_completed" | "recovery_completed";
  presentationTurnId: string;
} {
  const inspection = inspectWorkspaceInstructionTerminalProjection(input);
  const sourceTurnId = input.entry.receipt.turnId;
  if (inspection.canonical && !input.forceRecovery) {
    return {
      taskFlow: input.taskFlow,
      conversationTurns: input.conversationTurns,
      runtimeEvents: input.runtimeEvents,
      disposition: "canonical",
      presentationTurnId: sourceTurnId,
    };
  }

  const persistedSourceStarts = input.runtimeEvents.filter(
    (event): event is Extract<MainThreadEvent, { type: "run.started" }> =>
      event.type === "run.started" &&
      event.threadId === input.sessionKey &&
      event.turnId === sourceTurnId,
  );
  const persistedSourceConclusions = input.runtimeEvents.filter(
    (event): event is Extract<MainThreadEvent, { type: "run.completed" }> =>
      event.type === "run.completed" &&
      event.threadId === input.sessionKey &&
      event.turnId === sourceTurnId,
  );
  const persistedSourceAborts = input.runtimeEvents.filter(
    (event): event is Extract<MainThreadEvent, { type: "run.aborted" }> =>
      event.type === "run.aborted" &&
      event.threadId === input.sessionKey &&
      event.turnId === sourceTurnId,
  );
  const ownerRuntimeOutcome = inspection.owner?.turn.runtimeOutcome;
  const persistedClosedOutcome = ownerRuntimeOutcome?.status === "completed" ||
      ownerRuntimeOutcome?.status === "aborted"
    ? ownerRuntimeOutcome
    : null;
  const persistedOutcomeResultKind: WorkspaceInstructionTerminalResultKind | null =
    persistedClosedOutcome?.status === "aborted"
      ? "canceled"
      : persistedClosedOutcome?.resultKind || null;
  const sourceRunOwnersAreUnambiguous = persistedSourceStarts.every((start) => {
    const sameRunStarts = persistedSourceStarts.filter(
      (candidate) => candidate.runId === start.runId,
    );
    const sameRunConclusions = persistedSourceConclusions.filter(
      (candidate) => candidate.runId === start.runId,
    );
    return sameRunStarts.length === 1 &&
      sameRunConclusions.length <= 1 &&
      sameRunConclusions.every(
        (conclusion) => conclusion.parentRunId === start.parentRunId,
      );
  }) && persistedSourceConclusions.every((conclusion) => {
    const sameRunConclusions = persistedSourceConclusions.filter(
      (candidate) => candidate.runId === conclusion.runId,
    );
    const sameRunStarts = persistedSourceStarts.filter(
      (candidate) => candidate.runId === conclusion.runId,
    );
    return sameRunConclusions.length === 1 &&
      sameRunStarts.length <= 1 &&
      sameRunStarts.every((start) => start.parentRunId === conclusion.parentRunId);
  }) && persistedSourceAborts.every((abort) => {
    const sameRunAborts = persistedSourceAborts.filter(
      (candidate) => candidate.runId === abort.runId,
    );
    const sameRunStarts = persistedSourceStarts.filter(
      (candidate) => candidate.runId === abort.runId,
    );
    const sameRunConclusions = persistedSourceConclusions.filter(
      (candidate) => candidate.runId === abort.runId,
    );
    return sameRunAborts.length === 1 &&
      sameRunStarts.length <= 1 &&
      sameRunStarts.every((start) => start.parentRunId === abort.parentRunId) &&
      sameRunConclusions.length <= 1 &&
      sameRunConclusions.every(
        (conclusion) => conclusion.parentRunId === abort.parentRunId,
      );
  });
  const persistedOutcomeLifecycleEvents = persistedClosedOutcome
    ? input.runtimeEvents.filter((event) =>
        (event.type === "run.started" ||
          event.type === "run.paused" ||
          event.type === "run.aborted" ||
          event.type === "run.completed") &&
        event.runId === persistedClosedOutcome.runId
      )
    : [];
  const persistedOutcomeIdentityIsCompatible = !persistedClosedOutcome ||
    persistedOutcomeLifecycleEvents.every((event) =>
      "turnId" in event &&
      "parentRunId" in event &&
      event.threadId === input.sessionKey &&
      event.turnId === sourceTurnId &&
      event.parentRunId === persistedClosedOutcome.parentRunId
    ) &&
    persistedSourceStarts.filter(
      (event) => event.runId === persistedClosedOutcome.runId,
    ).length <= 1 &&
    persistedSourceConclusions.filter(
      (event) => event.runId === persistedClosedOutcome.runId,
    ).length <= 1 &&
    (persistedOutcomeResultKind === "canceled"
      ? persistedSourceAborts.filter(
          (event) => event.runId === persistedClosedOutcome.runId,
        ).length <= 1
      : persistedSourceAborts.every(
          (event) => event.runId !== persistedClosedOutcome.runId,
        ));
  const canRepairSource = !!inspection.owner &&
    !input.forceRecovery &&
    inspection.terminals.length <= 1 &&
    sourceRunOwnersAreUnambiguous &&
    persistedOutcomeIdentityIsCompatible;
  if (canRepairSource) {
    const terminal = inspection.terminals[0] || null;
    let resultKind: WorkspaceInstructionTerminalResultKind =
      terminal?.resultKind || persistedOutcomeResultKind || input.resultKind;
    let runtimeEvents = input.runtimeEvents;
    for (const orphanConclusion of persistedSourceConclusions) {
      runtimeEvents = insertRestoredRunStartBeforeTerminal({
        runtimeEvents,
        sessionKey: input.sessionKey,
        turnId: sourceTurnId,
        runId: orphanConclusion.runId,
        parentRunId: orphanConclusion.parentRunId,
        timestampMs: Math.min(input.timestampMs, orphanConclusion.timestampMs),
      });
    }
    let selectedRunId = "";
    let selectedParentRunId: string | null = null;
    let selectedSummary = input.summary;

    if (terminal) {
      const terminalIndex = runtimeEvents.indexOf(terminal);
      const sourceConclusions = runtimeEvents.filter(
        (event): event is Extract<MainThreadEvent, { type: "run.completed" }> =>
          event.type === "run.completed" &&
          event.threadId === input.sessionKey &&
          event.turnId === sourceTurnId,
      );
      const sourceStarts = runtimeEvents.filter(
        (event): event is Extract<MainThreadEvent, { type: "run.started" }> =>
          event.type === "run.started" &&
          event.threadId === input.sessionKey &&
          event.turnId === sourceTurnId,
      );
      const openStarts = sourceStarts.filter((start) =>
        !runtimeEvents.some((event) =>
          event.type === "run.completed" &&
          event.threadId === input.sessionKey &&
          event.turnId === sourceTurnId &&
          event.runId === start.runId
        )
      );
      const reusable = sourceConclusions.filter((conclusion) => {
        if (
          runtimeEvents.indexOf(conclusion) >= terminalIndex ||
          (conclusion.resultKind || "success") !== resultKind ||
          !String(conclusion.summary || "").trim()
        ) return false;
        const sameRunConclusions = sourceConclusions.filter(
          (candidate) => candidate.runId === conclusion.runId,
        );
        const sameRunStarts = runtimeEvents.filter(
          (event): event is Extract<MainThreadEvent, { type: "run.started" }> =>
            event.type === "run.started" &&
            event.threadId === input.sessionKey &&
            event.turnId === sourceTurnId &&
            event.runId === conclusion.runId,
        );
        return sameRunConclusions.length === 1 &&
          sameRunStarts.length <= 1 &&
          sameRunStarts.every((start) => start.parentRunId === conclusion.parentRunId);
      });
      const exactOutcomeConclusion = persistedClosedOutcome
        ? reusable.find((conclusion) =>
            conclusion.runId === persistedClosedOutcome.runId &&
            conclusion.parentRunId === persistedClosedOutcome.parentRunId &&
            persistedOutcomeResultKind === resultKind
          )
        : null;
      const selected = exactOutcomeConclusion || (
        !persistedClosedOutcome ? reusable[reusable.length - 1] || null : null
      );
      if (selected) {
        selectedRunId = selected.runId;
        selectedParentRunId = selected.parentRunId;
        selectedSummary = String(selected.summary || "").trim();
        runtimeEvents = insertRestoredRunStartBeforeTerminal({
          runtimeEvents,
          sessionKey: input.sessionKey,
          turnId: sourceTurnId,
          runId: selectedRunId,
          parentRunId: selectedParentRunId,
          timestampMs: Math.min(input.timestampMs, selected.timestampMs),
        });
      } else {
        selectedRunId = persistedClosedOutcome?.runId || uniqueWorkspaceConclusionRunId(
          runtimeEvents,
          `run-admission-repair-${input.entry.receipt.receiptId}`,
        );
        selectedParentRunId = persistedClosedOutcome?.parentRunId || null;
        resultKind = persistedOutcomeResultKind || resultKind;
        selectedSummary = String(inspection.owner!.turn.summary || "").trim() || selectedSummary;
        runtimeEvents = insertRestoredRunStartBeforeTerminal({
          runtimeEvents,
          sessionKey: input.sessionKey,
          turnId: sourceTurnId,
          runId: selectedRunId,
          parentRunId: selectedParentRunId,
          timestampMs: Math.min(input.timestampMs, terminal.timestampMs),
        });
        runtimeEvents = insertRestoredRunConclusionBeforeTurnTerminal({
          runtimeEvents,
          sessionKey: input.sessionKey,
          turnId: sourceTurnId,
          runId: selectedRunId,
          parentRunId: selectedParentRunId,
          timestampMs: Math.min(input.timestampMs, terminal.timestampMs),
          resultKind,
          summary: selectedSummary,
        });
      }
      if (resultKind === "canceled") {
        runtimeEvents = insertRestoredRunAbortBeforeConclusion({
          runtimeEvents,
          sessionKey: input.sessionKey,
          turnId: sourceTurnId,
          runId: selectedRunId,
          parentRunId: selectedParentRunId,
          timestampMs: Math.min(input.timestampMs, terminal.timestampMs),
          reason: input.recoveryReason || "workspace_instruction_canceled",
          message: selectedSummary,
        });
      }
      for (const openStart of openStarts) {
        runtimeEvents = insertRestoredRunConclusionBeforeTurnTerminal({
          runtimeEvents,
          sessionKey: input.sessionKey,
          turnId: sourceTurnId,
          runId: openStart.runId,
          parentRunId: openStart.parentRunId,
          timestampMs: Math.min(input.timestampMs, terminal.timestampMs),
          resultKind: "error",
          summary: input.language === "en"
            ? "A stale admitted Run was closed while repairing the Turn's durable terminal projection."
            : "修复回合持久化终态时，已将遗留运行收口。",
        });
      }
    } else {
      const sourceStarts = runtimeEvents.filter(
        (event): event is Extract<MainThreadEvent, { type: "run.started" }> =>
          event.type === "run.started" &&
          event.threadId === input.sessionKey &&
          event.turnId === sourceTurnId,
      );
      const sourceConclusions = runtimeEvents.filter(
        (event): event is Extract<MainThreadEvent, { type: "run.completed" }> =>
          event.type === "run.completed" &&
          event.threadId === input.sessionKey &&
          event.turnId === sourceTurnId,
      );
      const openStarts = sourceStarts.filter((start) =>
        !runtimeEvents.some((event) =>
          event.type === "run.completed" &&
          event.threadId === input.sessionKey &&
          event.turnId === sourceTurnId &&
          event.runId === start.runId
        )
      );
      const trustworthyConclusions = sourceConclusions.filter((conclusion) => {
        if (!String(conclusion.summary || "").trim()) return false;
        const sameRunConclusions = sourceConclusions.filter(
          (candidate) => candidate.runId === conclusion.runId,
        );
        const matchingStarts = sourceStarts.filter((start) =>
          start.runId === conclusion.runId &&
          start.parentRunId === conclusion.parentRunId
        );
        const allSameRunStarts = sourceStarts.filter(
          (start) => start.runId === conclusion.runId,
        );
        return sameRunConclusions.length === 1 &&
          matchingStarts.length === 1 &&
          allSameRunStarts.length === 1 &&
          runtimeEvents.indexOf(matchingStarts[0]) < runtimeEvents.indexOf(conclusion);
      });
      const exactOutcomeConclusion = persistedClosedOutcome
        ? trustworthyConclusions.find((conclusion) =>
            conclusion.runId === persistedClosedOutcome.runId &&
            conclusion.parentRunId === persistedClosedOutcome.parentRunId &&
            (conclusion.resultKind || "success") === persistedOutcomeResultKind
          )
        : null;
      const preservedConclusion = exactOutcomeConclusion || (
        !persistedClosedOutcome && trustworthyConclusions.length === 1
          ? trustworthyConclusions[0]
          : null
      );
      if (preservedConclusion) {
        selectedRunId = preservedConclusion.runId;
        selectedParentRunId = preservedConclusion.parentRunId;
        selectedSummary = String(preservedConclusion.summary || "").trim();
        resultKind = preservedConclusion.resultKind || "success";
        for (const openStart of openStarts) {
          runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
            type: "run.completed",
            threadId: input.sessionKey,
            turnId: sourceTurnId,
            timestampMs: input.timestampMs,
            runId: openStart.runId,
            parentRunId: openStart.parentRunId,
            resultKind: "error",
            summary: input.language === "en"
              ? "A stale admitted Run was closed while preserving the Turn's durable conclusion."
              : "保留回合持久化结论时，已将遗留运行收口。",
          }));
        }
        if (resultKind === "canceled") {
          runtimeEvents = insertRestoredRunAbortBeforeConclusion({
            runtimeEvents,
            sessionKey: input.sessionKey,
            turnId: sourceTurnId,
            runId: selectedRunId,
            parentRunId: selectedParentRunId,
            timestampMs: input.timestampMs,
            reason: input.recoveryReason || "workspace_instruction_canceled",
            message: selectedSummary,
          });
        }
        runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
          type: "turn.completed",
          threadId: input.sessionKey,
          turnId: sourceTurnId,
          timestampMs: input.timestampMs,
          resultKind,
        }));
      } else {
        const selectableStarts = openStarts.filter((start) =>
          sourceStarts.filter((candidate) => candidate.runId === start.runId).length === 1
        );
        const exactOutcomeStart = persistedClosedOutcome
          ? selectableStarts.find((start) =>
              start.runId === persistedClosedOutcome.runId &&
              start.parentRunId === persistedClosedOutcome.parentRunId
            ) || null
          : null;
        const selectedStart = exactOutcomeStart || (
          !persistedClosedOutcome
            ? selectableStarts[selectableStarts.length - 1] || null
            : null
        );
        selectedRunId = persistedClosedOutcome?.runId || selectedStart?.runId ||
          uniqueWorkspaceConclusionRunId(
            runtimeEvents,
            `run-admission-${input.entry.receipt.receiptId}`,
          );
        selectedParentRunId = persistedClosedOutcome?.parentRunId ||
          selectedStart?.parentRunId || null;
        resultKind = persistedOutcomeResultKind || resultKind;
        selectedSummary = String(inspection.owner!.turn.summary || "").trim() || selectedSummary;
        runtimeEvents = insertRestoredRunStartBeforeTerminal({
          runtimeEvents,
          sessionKey: input.sessionKey,
          turnId: sourceTurnId,
          timestampMs: input.timestampMs,
          runId: selectedRunId,
          parentRunId: selectedParentRunId,
        });
        for (const openStart of openStarts) {
          if (openStart.runId === selectedRunId &&
              openStart.parentRunId === selectedParentRunId) continue;
          runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
            type: "run.completed",
            threadId: input.sessionKey,
            turnId: sourceTurnId,
            timestampMs: input.timestampMs,
            runId: openStart.runId,
            parentRunId: openStart.parentRunId,
            resultKind: "error",
            summary: input.language === "en"
              ? "A stale admitted Run was closed while reconciling its durable Turn owner."
              : "协调持久化回合所有权时，已将遗留运行收口。",
          }));
        }
        if (resultKind === "canceled") {
          runtimeEvents = insertRestoredRunAbortBeforeConclusion({
            runtimeEvents,
            sessionKey: input.sessionKey,
            turnId: sourceTurnId,
            runId: selectedRunId,
            parentRunId: selectedParentRunId,
            timestampMs: input.timestampMs,
            reason: input.recoveryReason || "workspace_instruction_canceled",
            message: selectedSummary,
          });
        }
        runtimeEvents = insertRestoredRunConclusionBeforeTurnTerminal({
          runtimeEvents,
          sessionKey: input.sessionKey,
          turnId: sourceTurnId,
          timestampMs: input.timestampMs,
          runId: selectedRunId,
          parentRunId: selectedParentRunId,
          resultKind,
          summary: selectedSummary,
        });
        runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
          type: "turn.completed",
          threadId: input.sessionKey,
          turnId: sourceTurnId,
          timestampMs: input.timestampMs,
          resultKind,
        }));
      }
    }
    const canonical = canonicalizeRestoredTerminalTurnFinal({
      taskFlow: input.taskFlow,
      conversationTurns: input.conversationTurns,
      turnId: sourceTurnId,
      resultKind,
      runId: selectedRunId,
      parentRunId: selectedParentRunId,
      completedAt: input.timestampMs,
      runSummary: selectedSummary,
      finalText: selectedSummary,
      forceFinalText: true,
      markerReason: input.recoveryReason || (
        input.resultKind === "error"
          ? "workspace_instruction_dispatch_rejected"
          : "workspace_instruction_action_applied"
      ),
      reservedTaskBlockIds: input.reservedTaskBlockIds,
    });
    return {
      ...canonical,
      runtimeEvents,
      disposition: "source_completed",
      presentationTurnId: sourceTurnId,
    };
  }

  const recoverySummary = String(input.summary || "").trim() || (
    input.language === "en"
      ? "MAIN found an ownership conflict while closing this workspace Turn. Unrelated history was preserved and a separate recovery Turn recorded the error."
      : "MAIN 在收口工作区回合时发现所有权冲突；无关历史保持不变，并由独立恢复回合记录该错误。"
  );
  let recoveryBaseTaskFlow = input.taskFlow;
  let recoveryBaseConversationTurns = input.conversationTurns;
  let recoveryBaseRuntimeEvents = input.runtimeEvents;
  let repairedSourceRunId: string | null = null;
  if (inspection.owner) {
    const sourceTerminal = inspection.terminals[0] || null;
    const sourceResultKind: WorkspaceInstructionTerminalResultKind =
      sourceTerminal?.resultKind || "error";
    const preservedSourceSummary = sourceResultKind === "error"
      ? recoverySummary
      : String(inspection.owner.turn.summary || "").trim() || (
          input.language === "en"
            ? "The existing terminal result was preserved while its corrupt Run trace was isolated."
            : "已保留现有终态结果，并隔离损坏的运行轨迹。"
        );
    const closedCorruptRunIds = new Set<string>();
    for (const sourceStart of persistedSourceStarts) {
      if (closedCorruptRunIds.has(sourceStart.runId)) continue;
      closedCorruptRunIds.add(sourceStart.runId);
      const hasRunBoundary = persistedSourceConclusions.some(
        (conclusion) => conclusion.runId === sourceStart.runId,
      );
      if (hasRunBoundary) continue;
      recoveryBaseRuntimeEvents = insertRestoredRunConclusionBeforeTurnTerminal({
        runtimeEvents: recoveryBaseRuntimeEvents,
        sessionKey: input.sessionKey,
        turnId: sourceTurnId,
        runId: sourceStart.runId,
        parentRunId: sourceStart.parentRunId,
        timestampMs: sourceTerminal
          ? Math.min(input.timestampMs, sourceTerminal.timestampMs)
          : input.timestampMs,
        resultKind: "error",
        summary: input.language === "en"
          ? "This ambiguous Run owner was closed while isolating a corrupt workspace Turn trace."
          : "隔离损坏的工作区回合轨迹时，已将这个含歧义的运行所有者收口。",
      });
    }
    repairedSourceRunId = uniqueWorkspaceConclusionRunId(
      recoveryBaseRuntimeEvents,
      `run-admission-source-recovery-${input.entry.receipt.receiptId}`,
    );
    recoveryBaseRuntimeEvents = insertRestoredRunStartBeforeTerminal({
      runtimeEvents: recoveryBaseRuntimeEvents,
      sessionKey: input.sessionKey,
      turnId: sourceTurnId,
      runId: repairedSourceRunId,
      parentRunId: null,
      timestampMs: sourceTerminal
        ? Math.min(input.timestampMs, sourceTerminal.timestampMs)
        : input.timestampMs,
    });
    recoveryBaseRuntimeEvents = insertRestoredRunConclusionBeforeTurnTerminal({
      runtimeEvents: recoveryBaseRuntimeEvents,
      sessionKey: input.sessionKey,
      turnId: sourceTurnId,
      runId: repairedSourceRunId,
      parentRunId: null,
      timestampMs: sourceTerminal
        ? Math.min(input.timestampMs, sourceTerminal.timestampMs)
        : input.timestampMs,
      resultKind: sourceResultKind,
      summary: preservedSourceSummary,
    });
    if (sourceResultKind === "canceled") {
      recoveryBaseRuntimeEvents = insertRestoredRunAbortBeforeConclusion({
        runtimeEvents: recoveryBaseRuntimeEvents,
        sessionKey: input.sessionKey,
        turnId: sourceTurnId,
        runId: repairedSourceRunId,
        parentRunId: null,
        timestampMs: sourceTerminal
          ? Math.min(input.timestampMs, sourceTerminal.timestampMs)
          : input.timestampMs,
        reason: input.recoveryReason || "workspace_instruction_canceled",
        message: preservedSourceSummary,
      });
    }
    if (!sourceTerminal) {
      recoveryBaseRuntimeEvents = appendRuntimeEvent(
        recoveryBaseRuntimeEvents,
        withEventSchema({
          type: "turn.completed",
          threadId: input.sessionKey,
          turnId: sourceTurnId,
          timestampMs: input.timestampMs,
          resultKind: sourceResultKind,
        }),
      );
    }
    const closedSource = canonicalizeRestoredTerminalTurnFinal({
      taskFlow: recoveryBaseTaskFlow,
      conversationTurns: recoveryBaseConversationTurns,
      turnId: sourceTurnId,
      resultKind: sourceResultKind,
      runId: repairedSourceRunId,
      parentRunId: null,
      completedAt: input.timestampMs,
      runSummary: preservedSourceSummary,
      finalText: preservedSourceSummary,
      forceFinalText: true,
      markerReason: "workspace_instruction_source_trace_corrupt",
      reservedTaskBlockIds: input.reservedTaskBlockIds,
    });
    recoveryBaseTaskFlow = closedSource.taskFlow;
    recoveryBaseConversationTurns = closedSource.conversationTurns;
  }
  const recoveryTurnId = uniqueWorkspaceRecoveryTurnId({
    receiptId: input.entry.receipt.receiptId,
    taskFlow: recoveryBaseTaskFlow,
    conversationTurns: recoveryBaseConversationTurns,
    runtimeEvents: recoveryBaseRuntimeEvents,
  });
  const exactOutcome = inspection.owner?.turn.runtimeOutcome?.status === "completed"
    ? inspection.owner.turn.runtimeOutcome
    : null;
  const trustworthyParentConclusions = exactOutcome
    ? recoveryBaseRuntimeEvents.filter(
        (event): event is Extract<MainThreadEvent, { type: "run.completed" }> =>
          event.type === "run.completed" &&
          event.threadId === input.sessionKey &&
          event.turnId === sourceTurnId &&
          event.runId === exactOutcome.runId &&
          event.parentRunId === exactOutcome.parentRunId &&
          (event.resultKind || "success") === exactOutcome.resultKind,
      )
    : [];
  const trustworthyParentStarts = exactOutcome
    ? recoveryBaseRuntimeEvents.filter(
        (event): event is Extract<MainThreadEvent, { type: "run.started" }> =>
          event.type === "run.started" &&
          event.threadId === input.sessionKey &&
          event.turnId === sourceTurnId &&
          event.runId === exactOutcome.runId &&
          event.parentRunId === exactOutcome.parentRunId,
      )
    : [];
  const parentRunId = repairedSourceRunId || (
    trustworthyParentConclusions.length === 1 &&
      trustworthyParentStarts.length === 1 &&
      recoveryBaseRuntimeEvents.indexOf(trustworthyParentStarts[0]) <
        recoveryBaseRuntimeEvents.indexOf(trustworthyParentConclusions[0])
    ? trustworthyParentConclusions[0].runId
    : null
  );
  const recoveryRunId = uniqueWorkspaceConclusionRunId(
    recoveryBaseRuntimeEvents,
    `run-workspace-recovery-${input.entry.receipt.receiptId}`,
  );
  const recoveryUserBlockId = nextRestoredTaskBlockId(
    recoveryBaseTaskFlow,
    recoveryBaseConversationTurns,
    input.reservedTaskBlockIds,
  );
  const recoveryFinalBlockId = nextRestoredTaskBlockId(
    [...recoveryBaseTaskFlow, {
      id: recoveryUserBlockId,
      turnId: recoveryTurnId,
      type: "user",
      content: input.entry.instruction.payload.text,
    }],
    recoveryBaseConversationTurns,
    input.reservedTaskBlockIds,
  );
  let runtimeEvents = appendRuntimeEvent(recoveryBaseRuntimeEvents, withEventSchema({
    type: "run.started",
    threadId: input.sessionKey,
    turnId: recoveryTurnId,
    timestampMs: input.timestampMs,
    runId: recoveryRunId,
    parentRunId,
  }));
  runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
    type: "run.completed",
    threadId: input.sessionKey,
    turnId: recoveryTurnId,
    timestampMs: input.timestampMs,
    runId: recoveryRunId,
    parentRunId,
    resultKind: "error",
    summary: recoverySummary,
  }));
  runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
    type: "turn.completed",
    threadId: input.sessionKey,
    turnId: recoveryTurnId,
    timestampMs: input.timestampMs,
    resultKind: "error",
  }));
  const conversationTurns = [...recoveryBaseConversationTurns, {
    id: recoveryTurnId,
    userPrompt: input.entry.instruction.payload.text,
    title: normalizeConversationDisplayTitle(
      input.entry.instruction.payload.text,
      input.language === "en" ? 48 : 40,
      input.language === "en" ? "Workspace recovery" : "工作区恢复",
    ),
    intentSummary: input.language === "en"
      ? "A durable workspace receipt was closed at an ownership recovery boundary."
      : "持久化工作区回执已在所有权恢复边界收口。",
    mode: "edit" as const,
    intent: "respond" as const,
    displayIntent: "respond" as const,
    status: "error" as const,
    summary: recoverySummary,
    blockIds: [recoveryUserBlockId, recoveryFinalBlockId],
    processCollapsed: false,
    collapsed: false,
    createdAt: input.timestampMs,
    runtimeOutcome: {
      status: "completed" as const,
      reason: input.recoveryReason || "workspace_instruction_projection_conflict",
      resultKind: "error" as const,
      runId: recoveryRunId,
      parentRunId,
      updatedAt: input.timestampMs,
    },
  }];
  return {
    taskFlow: [
      ...recoveryBaseTaskFlow,
      {
        id: recoveryUserBlockId,
        turnId: recoveryTurnId,
        type: "user",
        content: input.entry.instruction.payload.text,
        ...(input.entry.instruction.payload.images?.length
          ? { images: [...input.entry.instruction.payload.images] }
          : {}),
      },
      {
        id: recoveryFinalBlockId,
        turnId: recoveryTurnId,
        type: "agent",
        content: recoverySummary,
        streaming: false,
        visibility: "assistant_final",
      },
    ],
    conversationTurns,
    runtimeEvents,
    disposition: "recovery_completed",
    presentationTurnId: recoveryTurnId,
  };
}

function insertRestoredRunStartBeforeTerminal(input: {
  runtimeEvents: MainThreadEvent[];
  sessionKey: string;
  turnId: string;
  runId: string;
  parentRunId: string | null;
  timestampMs: number;
}): MainThreadEvent[] {
  const matchingStarts = input.runtimeEvents.filter(
    (event): event is Extract<MainThreadEvent, { type: "run.started" }> =>
      event.type === "run.started" &&
      event.threadId === input.sessionKey &&
      event.turnId === input.turnId &&
      event.runId === input.runId &&
      event.parentRunId === input.parentRunId,
  );
  const sameRunStarts = input.runtimeEvents.filter(
    (event): event is Extract<MainThreadEvent, { type: "run.started" }> =>
      event.type === "run.started" &&
      event.threadId === input.sessionKey &&
      event.turnId === input.turnId &&
      event.runId === input.runId,
  );
  const findTerminalIndex = (events: MainThreadEvent[]) => events.findIndex((event) =>
    event.threadId === input.sessionKey &&
    "turnId" in event &&
      event.turnId === input.turnId &&
      (
      (
        (event.type === "run.paused" ||
          event.type === "run.aborted" ||
          event.type === "run.completed") &&
        event.runId === input.runId &&
        event.parentRunId === input.parentRunId
      ) ||
      event.type === "turn.completed"
    )
  );
  const terminalIndex = findTerminalIndex(input.runtimeEvents);
  const placeExistingStartBeforeTerminal = (
    existingStart: Extract<MainThreadEvent, { type: "run.started" }>,
  ): MainThreadEvent[] => {
    const startIndex = input.runtimeEvents.indexOf(existingStart);
    if (terminalIndex < 0 || startIndex < terminalIndex) return input.runtimeEvents;
    const withoutLateStart = input.runtimeEvents.filter((event) => event !== existingStart);
    const nextTerminalIndex = findTerminalIndex(withoutLateStart);
    return [
      ...withoutLateStart.slice(0, nextTerminalIndex),
      existingStart,
      ...withoutLateStart.slice(nextTerminalIndex),
    ];
  };
  if (matchingStarts.length === 1) {
    return placeExistingStartBeforeTerminal(matchingStarts[0]);
  }
  if (matchingStarts.length > 1) return input.runtimeEvents;
  // A parent mismatch is corrupt ownership evidence and forces recovery, but
  // the existing same-run start still precedes this completion. Do not invent
  // a second start with the same runId merely to paper over that conflict.
  if (sameRunStarts.length === 1) {
    return placeExistingStartBeforeTerminal(sameRunStarts[0]);
  }
  if (sameRunStarts.length > 1) return input.runtimeEvents;
  const start = withEventSchema({
    type: "run.started",
    threadId: input.sessionKey,
    turnId: input.turnId,
    timestampMs: input.timestampMs,
    runId: input.runId,
    parentRunId: input.parentRunId,
  });
  if (terminalIndex < 0) {
    return appendRuntimeEvent(input.runtimeEvents, start);
  }
  return [
    ...input.runtimeEvents.slice(0, terminalIndex),
    start,
    ...input.runtimeEvents.slice(terminalIndex),
  ];
}

function insertRestoredRunConclusionBeforeTurnTerminal(input: {
  runtimeEvents: MainThreadEvent[];
  sessionKey: string;
  turnId: string;
  runId: string;
  parentRunId: string | null;
  timestampMs: number;
  resultKind: "success" | "partial" | "blocked" | "error" | "canceled";
  summary: string;
}): MainThreadEvent[] {
  const matchingConclusions = input.runtimeEvents.filter((event) =>
    event.type === "run.completed" &&
    event.threadId === input.sessionKey &&
    event.turnId === input.turnId &&
    event.runId === input.runId
  );
  const findTurnTerminalIndex = (events: MainThreadEvent[]) => events.findIndex((event) =>
    event.type === "turn.completed" &&
    event.threadId === input.sessionKey &&
    event.turnId === input.turnId
  );
  const turnTerminalIndex = findTurnTerminalIndex(input.runtimeEvents);
  if (matchingConclusions.length === 1) {
    const existingConclusion = matchingConclusions[0];
    const conclusionIndex = input.runtimeEvents.indexOf(existingConclusion);
    if (turnTerminalIndex < 0 || conclusionIndex < turnTerminalIndex) {
      return input.runtimeEvents;
    }
    const withoutLateConclusion = input.runtimeEvents.filter(
      (event) => event !== existingConclusion,
    );
    const nextTurnTerminalIndex = findTurnTerminalIndex(withoutLateConclusion);
    return [
      ...withoutLateConclusion.slice(0, nextTurnTerminalIndex),
      existingConclusion,
      ...withoutLateConclusion.slice(nextTurnTerminalIndex),
    ];
  }
  if (matchingConclusions.length > 1) return input.runtimeEvents;
  const conclusion = withEventSchema({
    type: "run.completed",
    threadId: input.sessionKey,
    turnId: input.turnId,
    timestampMs: input.timestampMs,
    runId: input.runId,
    parentRunId: input.parentRunId,
    resultKind: input.resultKind,
    summary: input.summary,
  });
  if (turnTerminalIndex < 0) {
    return appendRuntimeEvent(input.runtimeEvents, conclusion);
  }
  return [
    ...input.runtimeEvents.slice(0, turnTerminalIndex),
    conclusion,
    ...input.runtimeEvents.slice(turnTerminalIndex),
  ];
}

function insertRestoredRunAbortBeforeConclusion(input: {
  runtimeEvents: MainThreadEvent[];
  sessionKey: string;
  turnId: string;
  runId: string;
  parentRunId: string | null;
  timestampMs: number;
  reason: string;
  message: string;
}): MainThreadEvent[] {
  const matchingAborts = input.runtimeEvents.filter(
    (event): event is Extract<MainThreadEvent, { type: "run.aborted" }> =>
      event.type === "run.aborted" &&
      event.threadId === input.sessionKey &&
      event.turnId === input.turnId &&
      event.runId === input.runId &&
      event.parentRunId === input.parentRunId,
  );
  const sameRunAborts = input.runtimeEvents.filter(
    (event): event is Extract<MainThreadEvent, { type: "run.aborted" }> =>
      event.type === "run.aborted" &&
      event.threadId === input.sessionKey &&
      event.turnId === input.turnId &&
      event.runId === input.runId,
  );
  const findConclusionIndex = (events: MainThreadEvent[]) => events.findIndex((event) =>
    event.threadId === input.sessionKey &&
    "turnId" in event &&
    event.turnId === input.turnId &&
    (
      (event.type === "run.completed" &&
        event.runId === input.runId &&
        event.parentRunId === input.parentRunId) ||
      event.type === "turn.completed"
    )
  );
  const conclusionIndex = findConclusionIndex(input.runtimeEvents);
  if (matchingAborts.length === 1) {
    const existingAbort = matchingAborts[0];
    const abortIndex = input.runtimeEvents.indexOf(existingAbort);
    if (conclusionIndex < 0 || abortIndex < conclusionIndex) return input.runtimeEvents;
    const withoutLateAbort = input.runtimeEvents.filter((event) => event !== existingAbort);
    const nextConclusionIndex = findConclusionIndex(withoutLateAbort);
    return [
      ...withoutLateAbort.slice(0, nextConclusionIndex),
      existingAbort,
      ...withoutLateAbort.slice(nextConclusionIndex),
    ];
  }
  if (matchingAborts.length > 1 || sameRunAborts.length > 0) {
    return input.runtimeEvents;
  }
  const abort = withEventSchema({
    type: "run.aborted",
    threadId: input.sessionKey,
    turnId: input.turnId,
    timestampMs: input.timestampMs,
    runId: input.runId,
    parentRunId: input.parentRunId,
    reason: input.reason,
    message: input.message,
  });
  if (conclusionIndex < 0) {
    return appendRuntimeEvent(input.runtimeEvents, abort);
  }
  return [
    ...input.runtimeEvents.slice(0, conclusionIndex),
    abort,
    ...input.runtimeEvents.slice(conclusionIndex),
  ];
}

function normalizeStoredPlanExecutionProgressSnapshot(
  value: unknown,
  migratedCurrentTaskId?: string,
): PlanExecutionProgressSnapshot | null {
  const snapshot = value as Partial<PlanExecutionProgressSnapshot> | null | undefined;
  if (!snapshot || typeof snapshot !== "object") return null;
  const turnId = typeof snapshot.turnId === "string" ? snapshot.turnId : "";
  if (!turnId) return null;
  return normalizePlanExecutionProgressSnapshot({
    turnId,
    update: {
      runId: typeof snapshot.runId === "string" ? snapshot.runId : undefined,
      parentRunId: typeof snapshot.parentRunId === "string"
        ? snapshot.parentRunId
        : snapshot.parentRunId === null
        ? null
        : undefined,
      phase: snapshot.phase || "running",
      currentTaskId: typeof snapshot.currentTaskId === "string"
        ? snapshot.currentTaskId
        : migratedCurrentTaskId,
      currentTask: String(snapshot.currentTask || ""),
      currentTool: String(snapshot.currentTool || ""),
      latestEvidence: String(snapshot.latestEvidence || ""),
      nextStep: String(snapshot.nextStep || ""),
      progressSignature: String(snapshot.progressSignature || ""),
      repeatedTargets: Array.isArray(snapshot.repeatedTargets)
        ? snapshot.repeatedTargets.map((target) => String(target || "")).filter(Boolean)
        : [],
      lastEffectiveEvidenceAt: Math.max(0, Number(snapshot.lastEffectiveEvidenceAt) || 0),
      recoveryReason: String(snapshot.recoveryReason || ""),
      iteration: Math.max(0, Number(snapshot.iteration) || 0),
      maxIterations: Math.max(0, Number(snapshot.maxIterations) || 0),
      autoResumeCount: Math.max(0, Number(snapshot.autoResumeCount) || 0),
      updatedAt: Math.max(0, Number(snapshot.updatedAt) || 0),
    },
    now: Number(snapshot.updatedAt) || Date.now(),
  });
}

function normalizeRuntimeEvents(value: unknown): MainThreadEvent[] {
  if (!Array.isArray(value)) return [];
  const validTypes = new Set([
    "thread.started",
    "turn.started",
    "turn.completed",
    "turn.failed",
    "slash.command.started",
    "slash.command.completed",
    "slash.command.failed",
    "path_alias_hit",
    "plan_state_hydrated",
    "harness.telemetry",
    "progress.updated",
    "plan.ready",
    "subagent.created",
    "subagent.updated",
    "subagent.completed",
    "subagent.handoff_delivered",
    "subagent.handoff_applied",
    "subagent.closed",
    "subagent.dismissed",
    "subagent.handed_back",
    "model_lane.pressure",
    "approval.requested",
    "run.started",
    "run.paused",
    "run.completed",
    "run.aborted",
    "run.failed",
    "item.started",
    "item.updated",
    "item.completed",
    "error",
  ]);

  let normalized: MainThreadEvent[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const type = typeof record.type === "string" ? record.type : "";
    if (!validTypes.has(type)) continue;
    try {
      const eventRecord = type.startsWith("run.")
        ? {
            ...record,
            runId: typeof record.runId === "string" && record.runId.trim()
              ? record.runId
              : `legacy-run-${String(record.turnId || "unknown")}-${Math.max(0, Number(record.timestampMs) || 0)}`,
            parentRunId: typeof record.parentRunId === "string" && record.parentRunId.trim()
              ? record.parentRunId
              : null,
          }
        : record;
      const event = normalizePersistedMainThreadEvent(
        eventRecord as MainThreadEventInput | LegacyFailedMainThreadEvent,
      );
      normalized = appendRuntimeEvent(normalized, event);
      // Persisted abort-only traces predate the unique Run conclusion. Repair
      // them at the read boundary so live consumers always see the canonical
      // cancellation sequence before any Turn conclusion.
      if (event.type === "run.aborted") {
        normalized = appendRuntimeEvent(normalized, withEventSchema({
          type: "run.completed",
          threadId: event.threadId,
          turnId: event.turnId,
          timestampMs: event.timestampMs,
          runId: event.runId,
          parentRunId: event.parentRunId,
          resultKind: "canceled",
          summary: event.message || event.reason,
        }));
      }
    } catch {
      // ignore malformed runtime events
    }
  }

  return normalized;
}

function summarizeRestoredTerminalResult(
  resultKind: "success" | "partial" | "blocked" | "error" | "canceled",
  useChinese: boolean,
): string {
  switch (resultKind) {
    case "success":
      return useChinese
        ? "运行已成功完成；恢复时清理了不一致的待处理控件。"
        : "The run completed successfully; inconsistent pending controls were cleared during restore.";
    case "partial":
      return useChinese
        ? "运行已得出部分完成结论；未完成信息已保留，恢复时清理了不一致的待处理控件。"
        : "The run concluded partially; unfinished details were retained and inconsistent pending controls were cleared during restore.";
    case "blocked":
      return useChinese
        ? "运行已收口但无法证明全部完成；阻塞信息已保留，恢复时清理了不一致的待处理控件。"
        : "The run concluded without proof of full completion; blocker details were retained and inconsistent pending controls were cleared during restore.";
    case "canceled":
      return useChinese
        ? "运行已取消；恢复时清理了不一致的待处理控件。"
        : "The run was canceled; inconsistent pending controls were cleared during restore.";
    case "error":
      return useChinese
        ? "运行已得出错误结论；恢复时清理了不一致的待处理控件。"
        : "The run concluded with an error; inconsistent pending controls were cleared during restore.";
  }
}

export function normalizeSessionRuntimeSnapshot(
  snapshot: Partial<SessionRuntimeSnapshot> | null | undefined,
  options?: {

    workspacePath?: string | null;
    expectedSessionKey?: string | null;
    expectedSessionEpoch?: string | null;
    language?: "zh" | "en";
    /** True only while hydrating a persisted snapshot after process loss. */
    coldRestore?: boolean;
  },
): SessionRuntimeSnapshot | undefined {
  if (!snapshot) return undefined;
  snapshot = retireRemovedFeatures(snapshot);
  const expectedContainerSessionKey = String(options?.expectedSessionKey || "").trim();
  const expectedContainerEpoch = String(options?.expectedSessionEpoch || "").trim();
  snapshot = reconcileRecoveredWorkspacePlaceholders(snapshot, expectedContainerSessionKey, expectedContainerEpoch);
  if (expectedContainerSessionKey && expectedContainerEpoch &&
    Array.isArray(snapshot.workspaceInstructionLedger) &&
    snapshot.workspaceInstructionLedger.some(entry => entry?.returnedToComposer)) {
    snapshot = {
      ...snapshot,
      ...filterReturnedWorkspaceTranscript({
        conversationTurns: snapshot.conversationTurns || [],
        taskFlow: snapshot.taskFlow || [],
        ledger: snapshot.workspaceInstructionLedger,
        sessionKey: expectedContainerSessionKey,
        sessionEpoch: expectedContainerEpoch,
      }),
    };
  }
  const hasWorkspaceContainer = expectedContainerSessionKey
    ? !expectedContainerSessionKey.startsWith(`${GLOBAL_CHAT_KEY}:`)
    : resolveSessionWorkspaceKey(options?.workspacePath || "") !== GLOBAL_CHAT_KEY;
  const legacySnapshot = snapshot as Partial<SessionRuntimeSnapshot> & {
    selectedNexusModeKey?: string;
    selectedAgentKey?: string;
  };
  const selectedMainModeKey = mapLegacyNexusModeToMainMode(
    legacySnapshot.selectedMainModeKey ||
      legacySnapshot.selectedNexusModeKey ||
      legacySnapshot.selectedAgentKey,
  );
  const effectiveAutoApproveToolScopes = buildEffectiveSessionAutoApproveScopes(
    snapshot.autoApproveTools === true,
    snapshot.autoApproveToolScopes,
  );
  let rawTaskFlow = sanitizeTaskBlocksForPersist(snapshot.taskFlow || []);
  const persistedWorkspaceQueueEntries = Array.isArray(
    snapshot.workspaceTurnQueue?.entries,
  )
    ? snapshot.workspaceTurnQueue.entries
    : [];
  const reservedWorkspaceInstructionBlockIds = persistedWorkspaceQueueEntries.flatMap((entry) => {
    const blockId = Number(entry?.receipt?.userBlockId);
    return Number.isSafeInteger(blockId) && blockId > 0 ? [blockId] : [];
  });
  const normalizedContextMemoryState = normalizeContextMemoryState(snapshot.contextMemoryState);
  const queuedUserMessageCandidate = normalizeQueuedUserMessage(snapshot.queuedUserMessage);
  const queuedUserMessageOwnerKeys = queuedUserMessageCandidate
    ? [
        queuedUserMessageCandidate.sessionKey,
      ].filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  const queuedUserMessage = queuedUserMessageCandidate && (
    !expectedContainerSessionKey ||
    (
      (
        queuedUserMessageOwnerKeys.length === 0 ||
        queuedUserMessageOwnerKeys.every((sessionKey) => sessionKey === expectedContainerSessionKey)
      )
    )
  )
    ? queuedUserMessageCandidate
    : null;
  const activeGuidance = normalizeActiveGuidance(snapshot.activeGuidance);
  const restoredQueuedUserMessage = queuedUserMessage;
  const unapprovedPlanTurnIds = (snapshot.conversationTurns || [])
    .filter((turn) => isPlanConversationTurn(turn))
    .map((turn) => turn.id);
  const restoredPlanArtifacts = sanitizeRestoredPlanArtifacts({
    artifacts: snapshot.planArtifacts || [],
    isPlanApproved: snapshot.isPlanApproved === true,
  });
  const persistedPlanIdentity = buildPlanApprovalIdentity(snapshot.planArtifacts || []);
  const restoredPlanIdentity = buildPlanApprovalIdentity(restoredPlanArtifacts.artifacts);
  const restoredPlanReviewIdentity = buildTypedPlanApprovalIdentity(
    restoredPlanArtifacts.artifacts,
  );
  const actionRequestCandidate = normalizeActionRequest(snapshot.activeActionRequest);
  let originalActionRequest = actionRequestCandidate && (
    !expectedContainerSessionKey ||
    actionRequestCandidate.sessionKey === expectedContainerSessionKey
  )
    ? actionRequestCandidate
    : null;
  const rawPlanLifecycle = snapshot.planLifecycle;
  const restoredLifecycleSessionKey = String(options?.expectedSessionKey || "").trim() ||
    UNBOUND_PLAN_SESSION_KEY;
  const suppliedLifecycleSessionEpoch = String(options?.expectedSessionEpoch || "").trim();
  const restoredWorkspaceKey = options && "workspacePath" in options
    ? resolveSessionWorkspaceKey(options.workspacePath)
    : undefined;
  const runtimeV2OwnerFence = {
    ...(restoredWorkspaceKey
      ? { workspaceKey: restoredWorkspaceKey }
      : {}),
    ...(suppliedLifecycleSessionEpoch
      ? {
          sessionKey: restoredLifecycleSessionKey,
          sessionEpoch: suppliedLifecycleSessionEpoch,
        }
      : {}),
  };
  const restoredRuntimeV2Checkpoints = normalizeRuntimeV2CheckpointMap(
    snapshot.runtimeV2Checkpoints,
    runtimeV2OwnerFence,
  );
  if (options?.coldRestore && hasWorkspaceContainer && restoredWorkspaceKey && expectedContainerSessionKey && expectedContainerEpoch) {
    const restored = restoreCompletedTranscriptTail(snapshot, restoredRuntimeV2Checkpoints, options.language || "zh", nextRestoredTaskBlockId);
    if (restored) {
      snapshot = { ...snapshot, ...restored };
      rawTaskFlow = sanitizeTaskBlocksForPersist(restored.taskFlow);
    }
  }
  const candidateEmergencyTerminalEnvelopes =
    normalizeRuntimeV2EmergencyTerminalEnvelopeMap(
      snapshot.runtimeV2EmergencyTerminalEnvelopes,
      runtimeV2OwnerFence,
    );
  let restoredRuntimeV2EmergencyTerminalEnvelopes:
    RuntimeV2EmergencyTerminalEnvelopeMap = {};
  const restoredLifecycleSessionEpoch = suppliedLifecycleSessionEpoch || (
    restoredLifecycleSessionKey === UNBOUND_PLAN_SESSION_KEY
      ? UNBOUND_PLAN_SESSION_EPOCH
      : createPlanLifecycleSessionEpoch(Date.now())
  );
  const rawPlanOwnerMatchesContainer = !!rawPlanLifecycle &&
    !!suppliedLifecycleSessionEpoch &&
    rawPlanLifecycle.sessionKey === restoredLifecycleSessionKey &&
    rawPlanLifecycle.sessionEpoch === restoredLifecycleSessionEpoch;
  const restoredReviewIdentity: PlanReviewIdentity | null = rawPlanOwnerMatchesContainer
    ? rawPlanLifecycle.reviewIdentity || null
    : null;
  const candidateRestoredPlanLifecycle = migrateLegacyPlanLifecycle({
    version: rawPlanLifecycle?.version,
    status: rawPlanLifecycle?.status,
    sessionKey: restoredLifecycleSessionKey,
    sessionEpoch: restoredLifecycleSessionEpoch,
    planTurnId: rawPlanLifecycle?.planTurnId || snapshot.currentTurnId || null,
    artifactIdentity: restoredPlanIdentity,
    reviewIdentity: restoredReviewIdentity,
    approvalLease: rawPlanOwnerMatchesContainer ? rawPlanLifecycle?.approvalLease || null : null,
    executionLease: rawPlanOwnerMatchesContainer ? rawPlanLifecycle?.executionLease || null : null,
    lastIssuedAttempt: rawPlanOwnerMatchesContainer ? rawPlanLifecycle?.lastIssuedAttempt : 0,
    execution: rawPlanOwnerMatchesContainer ? rawPlanLifecycle?.execution || null : null,
    isPlanApproved: snapshot.planStage === "completed" ? false : snapshot.isPlanApproved === true,
    planStage: snapshot.planStage,
    updatedAt: rawPlanLifecycle?.updatedAt,
  });
  const rejectedReviewablePlanArtifact = restoredPlanArtifacts.rejected.some((artifact) =>
    artifact.kind === "plan" || artifact.kind === "design" || artifact.kind === "bugfix"
  );
  // Current Plan quality rules may become stricter than the rules that sealed
  // a legacy checkpoint. That must revoke execution authority, but it must not
  // erase exact-owner progress/evidence needed to inspect or revise the Plan.
  // Typed candidate integrity is different: projection/hash/contract drift is
  // an ownership failure and remains fail-closed even for checkpoint history.
  const rejectedTypedPlanCandidate =
    restoredPlanArtifacts.candidateIntegrityRejectedPaths.length > 0;
  const restoredArtifactTaskSeed = restoredPlanArtifacts.artifacts
    .filter((artifact) => artifact.kind === "tasks")
    .flatMap((artifact) => extractPlanTasks(artifact.content));
  const rederivedPlanTasks = ensureApprovedPlanRuntimeTasksForState({
    planArtifacts: restoredPlanArtifacts.artifacts,
    planTasks: restoredArtifactTaskSeed,
    planExecutionEvidenceLedger: snapshot.planExecutionEvidenceLedger || [],
    // Identity migration must inspect the neutral reviewed graph. Marking an
    // arbitrary first task in_progress before the legacy checkpoint is
    // resolved would turn an ambiguous same-file graph into a false match.
    isPlanApproved: false,
    currentTurnId: snapshot.currentTurnId ?? null,
    conversationTurns: (snapshot.conversationTurns || []).map((turn) => ({
      id: turn.id,
      userPrompt: turn.userPrompt || "",
    })),
  }, "zh");
  const restoredExecutionReadiness = evaluateApprovedPlanExecutionReadiness({
    planArtifacts: restoredPlanArtifacts.artifacts,
    executionPlanTasks: rederivedPlanTasks,
  });
  const restoredTaskIdentity = resolveRestoredPlanExecutionTaskIdentity({
    snapshot: snapshot.planExecutionProgressSnapshot,
    tasks: rederivedPlanTasks,
  });
  const harnessRunMarkerCandidate = normalizeHarnessRunMarker(snapshot.harnessRunMarker);
  const normalizedHarnessRunMarker = harnessRunMarkerCandidate && (
    !expectedContainerSessionKey ||
    harnessRunMarkerCandidate.sessionKey === expectedContainerSessionKey
  )
    ? harnessRunMarkerCandidate
    : null;
  const restoredProgress = snapshot.planExecutionProgressSnapshot;
  const expectedProgressTurnId = snapshot.currentTurnId ||
    snapshot.planApprovalExecutionStartedForTurnId ||
    null;
  const progressTurnOwnerValid = !restoredProgress || (
    typeof restoredProgress.turnId === "string" &&
    restoredProgress.turnId.length > 0 &&
    (!expectedProgressTurnId || restoredProgress.turnId === expectedProgressTurnId) &&
    (snapshot.conversationTurns || []).some((turn) =>
      turn.id === restoredProgress.turnId && isPlanConversationTurn(turn)
    )
  );
  const restoredActionRunId = getHarnessActionRunId(normalizedHarnessRunMarker);
  const restoredActionParentRunId = normalizedHarnessRunMarker?.activeParentRunId ||
    normalizedHarnessRunMarker?.parentRunId ||
    null;
  const progressRunOwnerValid = !restoredProgress?.runId || Boolean(
    restoredActionRunId === restoredProgress.runId &&
    restoredActionParentRunId === (restoredProgress.parentRunId || null) &&
    normalizedHarnessRunMarker?.turnId === restoredProgress.turnId
  );
  const restoredPlanIdentityMatchesPersisted =
    !!persistedPlanIdentity &&
    !!restoredPlanIdentity &&
    persistedPlanIdentity.revision === restoredPlanIdentity.revision &&
    persistedPlanIdentity.artifactHash === restoredPlanIdentity.artifactHash;
  const hasExactRestoredPlanCheckpoint =
    rawPlanOwnerMatchesContainer &&
    isPlanApprovalLeaseBoundToState(candidateRestoredPlanLifecycle) &&
    !rejectedTypedPlanCandidate &&
    !restoredTaskIdentity.ambiguous &&
    progressTurnOwnerValid &&
    progressRunOwnerValid &&
    restoredPlanIdentityMatchesPersisted;
  const hasExactRestoredPlanApprovalCapability =
    hasExactRestoredPlanCheckpoint &&
    !rejectedReviewablePlanArtifact &&
    restoredExecutionReadiness.ok;
  // Restart restoration never grants active execution authority. An exact
  // approval capability can be retained only for a new explicit-resume lease.
  const restoredIsPlanApproved = false;
  const hasTasksArtifact = restoredPlanArtifacts.artifacts.some((artifact) =>
    artifact.kind === "tasks" || artifact.kind === "bugfix"
  );
  const restoredApprovedPlanTasks = restoredTaskIdentity.currentTaskId
    ? rederivedPlanTasks.map((task) => {
        if (task.status === "completed" || task.evidenceStatus === "satisfied") return task;
        return {
          ...task,
          status: task.id === restoredTaskIdentity.currentTaskId
            ? "in_progress" as const
            : "pending" as const,
        };
      })
    : rederivedPlanTasks;
  const restoredPlanTasks = hasExactRestoredPlanCheckpoint || hasTasksArtifact
    ? hasExactRestoredPlanCheckpoint
      ? restoredApprovedPlanTasks
      : restoredArtifactTaskSeed
    : [];
  const restoredPlanStage = hasExactRestoredPlanApprovalCapability
    ? "ready_to_execute" as const
    : snapshot.isPlanApproved === true
    ? "plan" as const
    : derivePlanStageFromArtifacts(
        restoredPlanArtifacts.artifacts,
        restoredPlanTasks,
        restoredIsPlanApproved,
        snapshot.planStage ?? "idle",
      );
  const interruptedHarnessRunMarker = normalizedHarnessRunMarker?.status === "running"
    ? {
        ...normalizedHarnessRunMarker,
        status: "paused" as const,
        closedAt: normalizedHarnessRunMarker.closedAt || Date.now(),
        closeReason: normalizedHarnessRunMarker.closeReason || "application_restarted",
      }
    : normalizedHarnessRunMarker;
  const restoredHarnessRunMarker = interruptedHarnessRunMarker
    ? {
        ...interruptedHarnessRunMarker,
        planStage: restoredPlanStage,
        isPlanApproved: restoredIsPlanApproved,
      }
    : null;
  const executionCheckpoint = restoredHarnessRunMarker?.turnId
    ? restoredRuntimeV2Checkpoints[restoredHarnessRunMarker.turnId] : null;
  const executionChoice = executionCheckpoint && suppliedLifecycleSessionEpoch &&
      executionCheckpoint.owner.sessionEpoch === suppliedLifecycleSessionEpoch &&
      executionCheckpoint.owner.sessionKey === restoredLifecycleSessionKey &&
      executionCheckpoint.aggregate.run?.identity.runId === restoredHarnessRunMarker?.runId &&
      !executionCheckpoint.aggregate.run?.blocker?.decision
    ? createRuntimeV2ExecutionBlockerView(executionCheckpoint.aggregate, options?.language ?? "zh", Math.max(0, ...rawTaskFlow.map(block => block.id)) + 1)
    : null;
  if (executionChoice) {
    const { request } = executionChoice;
    originalActionRequest = request;
    // Persisted blocks keep only scalar choice identity. Restore the exact
    // typed questionnaire from the current ledger without duplicating its row.
    const persistedIndex = rawTaskFlow.findIndex(block => block.type === "agent" &&
      block.turnId === request.turnId &&
      block.choiceRequest?.requestId === request.requestId &&
      block.choiceRequest.sessionKey === request.sessionKey &&
      block.choiceRequest.turnId === request.turnId &&
      block.choiceRequest.runId === request.runId &&
      (block.choiceRequest.parentRunId ?? null) === (request.parentRunId ?? null));
    if (persistedIndex >= 0) {
      rawTaskFlow = rawTaskFlow.map((block, index) => index === persistedIndex && block.type === "agent"
        ? { ...block, content: executionChoice.block.content, options: executionChoice.block.options, choiceRequest: request }
        : block);
    } else {
      rawTaskFlow = [...rawTaskFlow, executionChoice.block];
    }
  } else if (originalActionRequest?.kind === "user_choice" && originalActionRequest.executionBlocker) {
    originalActionRequest = null;
  }
  const pendingV2ReviewAggregate = options?.coldRestore && originalActionRequest?.kind === "plan_review"
    ? restoredRuntimeV2Checkpoints[originalActionRequest.turnId]?.aggregate
    : null;
  const pendingV2Review = resolveRuntimeV2PlanReviewFromAggregate(pendingV2ReviewAggregate);
  const restoredV2ReviewRequest = pendingV2Review?.pending &&
    originalActionRequest?.kind === "plan_review" &&
    !!suppliedLifecycleSessionEpoch &&
    originalActionRequest.sessionKey === expectedContainerSessionKey &&
    originalActionRequest.sessionEpoch === suppliedLifecycleSessionEpoch &&
    originalActionRequest.turnId === snapshot.currentTurnId &&
    unapprovedPlanTurnIds.includes(originalActionRequest.turnId) &&
    normalizedHarnessRunMarker?.status === "paused" &&
    normalizedHarnessRunMarker.sessionKey === originalActionRequest.sessionKey &&
    normalizedHarnessRunMarker.turnId === originalActionRequest.turnId &&
    restoredActionRunId === originalActionRequest.runId &&
    restoredActionParentRunId === (originalActionRequest.parentRunId || null) &&
    matchesRuntimeV2PlanReviewRequest(originalActionRequest, pendingV2Review.commit)
    ? originalActionRequest : null;
  const restoredActionRequestCandidate = restorePendingActionRequest({
        request: originalActionRequest,
        runOwner: restoredHarnessRunMarker,
        planIdentity: restoredPlanIdentity,
        planReviewIdentity: restoredPlanReviewIdentity,
        taskFlow: rawTaskFlow,

        unapprovedPlanTurnIds: restoredIsPlanApproved ? [] : unapprovedPlanTurnIds,
      });
  const lifecycleReview = candidateRestoredPlanLifecycle.reviewIdentity;
  const restoredActionRequest = pendingV2ReviewAggregate?.planReviewCommit ? restoredV2ReviewRequest
    : restoredActionRequestCandidate?.kind === "plan_review"
    ? candidateRestoredPlanLifecycle.status === "awaiting_approval" &&
        !!lifecycleReview &&
        lifecycleReview.sessionKey === restoredActionRequestCandidate.sessionKey &&
        lifecycleReview.sessionEpoch === restoredLifecycleSessionEpoch &&
        lifecycleReview.turnId === restoredActionRequestCandidate.turnId &&
        lifecycleReview.runId === restoredActionRequestCandidate.runId &&
        lifecycleReview.parentRunId === (restoredActionRequestCandidate.parentRunId || null) &&
        lifecycleReview.requestId === restoredActionRequestCandidate.requestId &&
        lifecycleReview.planRevision === restoredActionRequestCandidate.planRevision &&
        lifecycleReview.artifactHash === restoredActionRequestCandidate.artifactHash &&
        JSON.stringify([...lifecycleReview.artifactPaths].sort()) ===
          JSON.stringify([...restoredActionRequestCandidate.artifactPaths].map(canonicalizePlanArtifactPath).sort()) &&
        restoredHarnessRunMarker?.sessionKey === restoredActionRequestCandidate.sessionKey &&
        restoredHarnessRunMarker.turnId === restoredActionRequestCandidate.turnId &&
        getHarnessActionRunId(restoredHarnessRunMarker) === restoredActionRequestCandidate.runId
      ? restoredActionRequestCandidate
      : null
    : restoredActionRequestCandidate;
  const rejectedProceduralChoice =
    isInternalUnapprovedPlanChoiceRestore({
      request: originalActionRequest,
      planIdentity: restoredPlanIdentity,
      taskFlow: rawTaskFlow,
      unapprovedPlanTurnIds: restoredIsPlanApproved ? [] : unapprovedPlanTurnIds,
    });
  const invalidatedActionRequest = originalActionRequest && restoredActionRequest == null
    ? originalActionRequest
    : null;
  const invalidatedChoiceRequest = invalidatedActionRequest?.kind === "user_choice"
    ? invalidatedActionRequest
    : null;
  const invalidatedPlanReview = invalidatedActionRequest?.kind === "plan_review";
  const invalidatedRequestSharesMarkerTurn =
    !!invalidatedActionRequest &&
    !!restoredHarnessRunMarker &&
    restoredHarnessRunMarker.sessionKey === invalidatedActionRequest.sessionKey &&
    restoredHarnessRunMarker.turnId === invalidatedActionRequest.turnId;
  const invalidatedRequestOwnsProjectedMarkerRun =
    invalidatedRequestSharesMarkerTurn &&
    getHarnessActionRunId(restoredHarnessRunMarker) === invalidatedActionRequest?.runId;
  const invalidatedActionReason = rejectedProceduralChoice
    ? "invalid_plan_user_choice_cleared"
    : invalidatedActionRequest?.kind === "tool_permission"
    ? "non_resumable_tool_permission_cleared"
    : invalidatedActionRequest?.kind === "plan_review"
    ? "stale_plan_review_cleared"
    : "stale_user_choice_cleared";
  let restoredPlanLifecycle = candidateRestoredPlanLifecycle;
  if (!hasExactRestoredPlanApprovalCapability && restoredPlanLifecycle.approvalLease) {
    restoredPlanLifecycle = migrateLegacyPlanLifecycle({
      version: restoredPlanLifecycle.version,
      status: "paused",
      sessionKey: restoredPlanLifecycle.sessionKey,
      sessionEpoch: restoredPlanLifecycle.sessionEpoch,
      planTurnId: restoredPlanLifecycle.planTurnId,
      artifactIdentity: restoredPlanLifecycle.artifactIdentity,
      reviewIdentity: null,
      approvalLease: null,
      isPlanApproved: true,
      planStage: restoredPlanStage,
      updatedAt: restoredPlanLifecycle.updatedAt,
    });
  }
  if (
    restoredPlanLifecycle.status === "awaiting_approval" &&
    restoredActionRequest?.kind !== "plan_review" &&
    restoredPlanLifecycle.planTurnId
  ) {
    const downgraded = reducePlanLifecycle(restoredPlanLifecycle, {
      type: "start_drafting",
      expectedVersion: restoredPlanLifecycle.version,
      at: restoredPlanLifecycle.updatedAt,
      planTurnId: restoredPlanLifecycle.planTurnId,
      artifactIdentity: restoredPlanLifecycle.artifactIdentity,
    });
    if (downgraded.disposition !== "rejected") {
      restoredPlanLifecycle = downgraded.state;
    }
  }
  let invalidatedChoiceText = "";
  let taskFlow = rawTaskFlow.map((block) => {
    if (
      invalidatedActionRequest?.kind === "tool_permission" &&
      block.type === "tool" &&
      block.id === invalidatedActionRequest.taskId
    ) {
      return {
        ...block,
        status: "paused",
        toolStatus: "failed" as const,
        message: "Tool permission expired during session restore; resume to request it again.",
      };
    }
    const isOrphanedPendingChoice =
      block.type === "agent" &&
      block.choiceRequest?.status === "pending" &&
      !(
        restoredActionRequest?.kind === "user_choice" &&
        restoredActionRequest.requestId === block.choiceRequest.requestId
      );
    const matchesInvalidatedChoice =
      !!invalidatedChoiceRequest &&
      block.type === "agent" &&
      block.choiceRequest?.requestId === invalidatedChoiceRequest.requestId;
    if (
      block.type !== "agent" ||
      (!isOrphanedPendingChoice && !matchesInvalidatedChoice)
    ) {
      return block;
    }
    const optionValues = matchesInvalidatedChoice && invalidatedChoiceRequest
      ? invalidatedChoiceRequest.optionValues
      : (block.options || []).map((option) => String(option.value || option.label || "")).filter(Boolean);
    const cleanedChoiceText = stripRestoredUserChoiceControlText(
      String(block.content || ""),
      optionValues,
    );
    if (invalidatedChoiceRequest?.requestId === block.choiceRequest?.requestId) {
      invalidatedChoiceText = cleanedChoiceText;
    }
    return {
      ...block,
      content: cleanedChoiceText,
      options: [],
      choiceRequest: undefined,
    };
  });
  const invalidatedTurnPrompt = String(
    (snapshot.conversationTurns || []).find((turn) => turn.id === invalidatedActionRequest?.turnId)?.userPrompt || "",
  );
  const invalidatedActionUsesChinese = /[^\x00-\x7F]/.test(
    `${invalidatedChoiceText}\n${invalidatedTurnPrompt}`,
  );
  const invalidatedActionMessage = rejectedProceduralChoice
    ? invalidatedActionUsesChinese
      ? "已清理模型生成的内部计划步骤选项；保留诊断上下文，本轮可安全继续生成计划。"
      : "Model-authored internal Plan steps were cleared; diagnostic context is preserved and the Plan can safely resume."
    : invalidatedActionRequest?.kind === "tool_permission"
    ? invalidatedActionUsesChinese
      ? "应用重启后旧工具权限无法安全恢复；失效的批准请求已清理，继续时会按新运行身份重新请求。"
      : "A tool permission lease cannot survive restart; the stale request was cleared and will be requested again under a new run identity."
    : invalidatedActionRequest?.kind === "plan_review"
    ? invalidatedActionUsesChinese
      ? "恢复会话时计划审批身份已失效；上下文已保留，可重新生成或调整计划。"
      : "The restored Plan review identity is stale; context is preserved so the Plan can be regenerated or adjusted."
    : invalidatedActionUsesChinese
                  ? "待选择项与当前运行身份不一致；已移除失效按钮并保留上下文。"
                  : "The pending choice no longer matches the active run; stale controls were removed and context was preserved.";
  let restoredRuntimeEvents = normalizeRuntimeEvents(snapshot.runtimeEvents).filter(
    (event) => !expectedContainerSessionKey || event.threadId === expectedContainerSessionKey,
  );
  const canonicalFinalText = new Map<string, string>();
  if (options?.coldRestore) {
    const loadedTurns = new Map((snapshot.conversationTurns || []).map(turn => [turn.id, turn]));
    for (const [turnId, persisted] of Object.entries(restoredRuntimeV2Checkpoints)) {
      if (!persisted.aggregate.terminalOutcome) continue;
      let checkpoint = persisted;
      try {
        checkpoint = recoverRuntimeV2TerminalCheckpoint(persisted);
        restoredRuntimeV2Checkpoints[turnId] = checkpoint;
      } catch {
        logStoreEvent("runtime_v2_terminal_restore_pending", { turnId, revision: persisted.revision });
      }
      const aggregate = checkpoint.aggregate;
      const turn = loadedTurns.get(turnId);
      const run = aggregate.run?.identity;
      const outcome = aggregate.terminalOutcome;
      const projection = runtimeV2TerminalProjection(aggregate);
      if (!turn || !run || !outcome || !projection) continue;
      const summary = localizedRuntimeV2FinalProjection(aggregate, projection, /[^\x00-\x7F]/.test(turn.userPrompt || "") ? "zh" : "en").markdown;
      canonicalFinalText.set(turnId, summary);
      restoredRuntimeEvents = insertRestoredRunConclusionBeforeTurnTerminal({ runtimeEvents: restoredRuntimeEvents,
        sessionKey: run.sessionKey, turnId, runId: run.runId, parentRunId: run.parentRunId,
        timestampMs: outcome.completedAt, resultKind: outcome.resultKind, summary });
      restoredRuntimeEvents = appendRuntimeEvent(restoredRuntimeEvents, withEventSchema({ type: "turn.completed",
        threadId: run.sessionKey, turnId, timestampMs: outcome.completedAt, resultKind: outcome.resultKind }));
    }
  }
  for (
    const [turnId, envelope] of Object.entries(
      candidateEmergencyTerminalEnvelopes,
    )
  ) {
    const checkpoint = restoredRuntimeV2Checkpoints[turnId];
    if (
      checkpoint &&
      (
        !!checkpoint.aggregate.terminalOutcome ||
        commitRuntimeV2EmergencyTerminalEnvelope({
          checkpoint, currentEnvelope: null, owner: envelope.owner,
          run: envelope.run, expectedRevision: envelope.lastRevision, envelope,
        }).disposition === "conflict"
      )
    ) {
      continue;
    }
    const runStarts = restoredRuntimeEvents.filter((event) =>
      event.type === "run.started" &&
      event.threadId === envelope.run.sessionKey &&
      event.turnId === turnId &&
      event.runId === envelope.run.runId
    );
    const runConclusions = restoredRuntimeEvents.filter((event) =>
      event.type === "run.completed" &&
      event.threadId === envelope.run.sessionKey &&
      event.turnId === turnId &&
      event.runId === envelope.run.runId
    );
    const turnConclusions = restoredRuntimeEvents.filter((event) =>
      event.type === "turn.completed" &&
      event.threadId === envelope.run.sessionKey &&
      event.turnId === turnId
    );
    const ownerConflict =
      runStarts.length > 1 ||
      runStarts.some((event) =>
        event.type === "run.started" &&
        event.parentRunId !== envelope.run.parentRunId
      ) ||
      runConclusions.length > 1 ||
      runConclusions.some((event) =>
        event.type === "run.completed" &&
        (
          event.parentRunId !== envelope.run.parentRunId ||
          event.resultKind !== envelope.resultKind
        )
      ) ||
      turnConclusions.length > 1 ||
      turnConclusions.some((event) =>
        event.type === "turn.completed" &&
        event.resultKind !== envelope.resultKind
      );
    if (ownerConflict) continue;

    // A valid emergency terminal is projected through the same canonical
    // restore transaction as ordinary terminal events. It is not replayed as
    // a Runtime v2 aggregate and cannot revive the old running checkpoint.
    restoredRuntimeEvents = restoredRuntimeEvents.filter((event) =>
      !(
        event.type === "run.paused" &&
        event.threadId === envelope.run.sessionKey &&
        event.turnId === turnId &&
        event.runId === envelope.run.runId
      )
    );
    restoredRuntimeEvents = insertRestoredRunStartBeforeTerminal({
      runtimeEvents: restoredRuntimeEvents,
      sessionKey: envelope.run.sessionKey,
      turnId,
      runId: envelope.run.runId,
      parentRunId: envelope.run.parentRunId,
      timestampMs: envelope.at,
    });
    if (envelope.resultKind === "canceled") {
      restoredRuntimeEvents = insertRestoredRunAbortBeforeConclusion({
        runtimeEvents: restoredRuntimeEvents,
        sessionKey: envelope.run.sessionKey,
        turnId,
        runId: envelope.run.runId,
        parentRunId: envelope.run.parentRunId,
        timestampMs: envelope.at,
        reason: envelope.reasonCode,
        message: envelope.reason,
      });
    }
    restoredRuntimeEvents = insertRestoredRunConclusionBeforeTurnTerminal({
      runtimeEvents: restoredRuntimeEvents,
      sessionKey: envelope.run.sessionKey,
      turnId,
      runId: envelope.run.runId,
      parentRunId: envelope.run.parentRunId,
      timestampMs: envelope.at,
      resultKind: envelope.resultKind,
      summary: envelope.reason,
    });
    if (turnConclusions.length === 0) {
      restoredRuntimeEvents = appendRuntimeEvent(
        restoredRuntimeEvents,
        withEventSchema({
          type: "turn.completed",
          threadId: envelope.run.sessionKey,
          turnId,
          timestampMs: envelope.at,
          resultKind: envelope.resultKind,
        }),
      );
    }
    restoredRuntimeV2EmergencyTerminalEnvelopes = {
      ...restoredRuntimeV2EmergencyTerminalEnvelopes,
      [turnId]: envelope,
    };
  }
  const restoredMarkerRunId = getHarnessActionRunId(restoredHarnessRunMarker);
  const restoredMarkerRunConclusion = restoredMarkerRunId
    ? [...restoredRuntimeEvents].reverse().find((event): event is Extract<MainThreadEvent, { type: "run.completed" }> =>
        event.type === "run.completed" &&
        event.threadId === restoredHarnessRunMarker?.sessionKey &&
        event.turnId === restoredHarnessRunMarker?.turnId &&
        event.runId === restoredMarkerRunId
      )
    : undefined;
  const restoredMarkerRunAbort = restoredMarkerRunId
    ? [...restoredRuntimeEvents].reverse().find((event): event is Extract<MainThreadEvent, { type: "run.aborted" }> =>
        event.type === "run.aborted" &&
        event.threadId === restoredHarnessRunMarker?.sessionKey &&
        event.turnId === restoredHarnessRunMarker?.turnId &&
        event.runId === restoredMarkerRunId
      )
    : undefined;
  const restoredMarkerTerminalStatus = restoredHarnessRunMarker?.status === "completed" || restoredHarnessRunMarker?.status === "error"
    ? restoredHarnessRunMarker.status
    : null;
  let conversationTurns = normalizeInterruptedConversationTurnsForRestore(
    snapshot.conversationTurns,
    taskFlow,
    hasWorkspaceContainer,
  ).map((turn) => {
    const ownsTerminalMarker = !!restoredMarkerTerminalStatus && restoredHarnessRunMarker?.turnId === turn.id;
    const hasRecoverableAwaitingState = turn.status === "awaiting_input" || turn.status === "awaiting_approval";
    if (!ownsTerminalMarker && !hasRecoverableAwaitingState) return turn;
    if (!ownsTerminalMarker && restoredActionRequest?.turnId === turn.id) return turn;
    const ownsInvalidatedRequest = invalidatedActionRequest?.turnId === turn.id;
    const useChinese = /[^\x00-\x7F]/.test(String(turn.userPrompt || ""));
    const terminalResultKind = restoredMarkerRunConclusion?.type === "run.completed" && restoredMarkerRunConclusion.resultKind
      ? restoredMarkerRunConclusion.resultKind
      : restoredHarnessRunMarker?.terminalResultKind
      ? restoredHarnessRunMarker.terminalResultKind
      : restoredMarkerTerminalStatus === "error"
      ? "error" as const
      : "blocked" as const;
    const terminalWasAborted = terminalResultKind === "canceled" && !!restoredMarkerRunAbort;
    const terminalReason = terminalWasAborted
      ? restoredMarkerRunAbort?.reason
      : restoredMarkerRunConclusion?.summary || restoredHarnessRunMarker?.closeReason;
    return {
      ...turn,
      status: ownsTerminalMarker
        ? "done" as const
        : "paused" as const,
      summary: ownsTerminalMarker
        ? summarizeRestoredTerminalResult(terminalResultKind, useChinese)
        : ownsInvalidatedRequest
        ? summarizeAssistantText(invalidatedChoiceText) || invalidatedActionMessage
        : useChinese
        ? "恢复时未找到可解析的操作请求；已移除失效控件并保留上下文。"
        : "No resolvable action request was found during restore; stale controls were removed and context was preserved.",
      ...(ownsTerminalMarker
        ? {
            runtimeOutcome: {
              status: "completed" as const,
              reason: terminalReason || "restored_terminal_checkpoint",
              resultKind: terminalResultKind,
              runId: restoredHarnessRunMarker?.activeRunId || restoredHarnessRunMarker?.runId || "restored-run",
              parentRunId: restoredHarnessRunMarker?.activeParentRunId || restoredHarnessRunMarker?.parentRunId || null,
              updatedAt: restoredHarnessRunMarker?.closedAt || restoredHarnessRunMarker?.updatedAt || Date.now(),
            },
          }
        : {}),
    };
  });
  let sanitizedHarnessRunMarker = invalidatedRequestOwnsProjectedMarkerRun && restoredHarnessRunMarker?.status === "paused"
    ? {
        ...restoredHarnessRunMarker,
        closeReason: invalidatedActionReason,
      }
    : restoredHarnessRunMarker;
  const markerEmergencyTerminal = sanitizedHarnessRunMarker
    ? Object.values(
        restoredRuntimeV2EmergencyTerminalEnvelopes,
      ).find((envelope) =>
        envelope.owner.sessionKey ===
          sanitizedHarnessRunMarker?.sessionKey &&
        envelope.owner.turnId === sanitizedHarnessRunMarker?.turnId &&
        envelope.run.runId ===
          getHarnessActionRunId(sanitizedHarnessRunMarker)
      ) || null
    : null;
  if (sanitizedHarnessRunMarker && markerEmergencyTerminal) {
    sanitizedHarnessRunMarker = {
      ...sanitizedHarnessRunMarker,
      status: markerEmergencyTerminal.resultKind === "error"
        ? "error"
        : "completed",
      terminalResultKind: markerEmergencyTerminal.resultKind,
      updatedAt: Math.max(
        sanitizedHarnessRunMarker.updatedAt,
        markerEmergencyTerminal.at,
      ),
      closedAt: markerEmergencyTerminal.at,
      closeReason: markerEmergencyTerminal.reasonCode,
      lastStreamError: null,
    };
  }
  let reconciledRestoredActionRequest = restoredActionRequest &&
      Object.values(
        restoredRuntimeV2EmergencyTerminalEnvelopes,
      ).some((envelope) =>
        envelope.owner.sessionKey === restoredActionRequest.sessionKey &&
        envelope.owner.turnId === restoredActionRequest.turnId &&
        envelope.run.runId === restoredActionRequest.runId
      )
    ? null
    : restoredActionRequest;
  const invalidatedOwnerRequest = invalidatedActionRequest;
  const replacementPauseReason = invalidatedActionReason;
  const replacementPauseMessage = invalidatedActionMessage;
  let replacedOwnerPause = false;
  let runtimeEvents = restoredRuntimeEvents
    .filter((event) =>
      !invalidatedOwnerRequest || (
        !(event.type === "approval.requested" && event.requestId === invalidatedOwnerRequest.requestId) &&
        !(
          restoredMarkerTerminalStatus &&
          invalidatedRequestOwnsProjectedMarkerRun &&
          event.type === "run.paused" &&
          event.threadId === invalidatedOwnerRequest.sessionKey &&
          event.turnId === invalidatedOwnerRequest.turnId &&
          event.runId === invalidatedOwnerRequest.runId
        )
      )
    )
    .map((event) => {
      if (
        !invalidatedOwnerRequest ||
        event.type !== "run.paused" ||
        event.threadId !== invalidatedOwnerRequest.sessionKey ||
        event.turnId !== invalidatedOwnerRequest.turnId ||
        event.runId !== invalidatedOwnerRequest.runId
      ) {
        return event;
      }
      replacedOwnerPause = true;
      return withEventSchema({
        type: "run.paused",
        threadId: event.threadId,
        turnId: event.turnId,
        timestampMs: event.timestampMs,
        runId: event.runId,
        parentRunId: event.parentRunId,
        reason: replacementPauseReason,
        message: replacementPauseMessage,
      });
    });
  const ownerHasConclusion = !!invalidatedOwnerRequest && runtimeEvents.some((event) =>
    event.type === "run.completed" &&
    event.threadId === invalidatedOwnerRequest.sessionKey &&
    event.turnId === invalidatedOwnerRequest.turnId &&
    event.runId === invalidatedOwnerRequest.runId
  );
  if (invalidatedOwnerRequest && !replacedOwnerPause && !ownerHasConclusion) {
    const timestampMs = sanitizedHarnessRunMarker?.closedAt || Date.now();
    runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema(
      restoredMarkerTerminalStatus && invalidatedRequestOwnsProjectedMarkerRun
        ? restoredMarkerTerminalStatus === "completed"
          ? {
              type: "run.completed",
              threadId: invalidatedOwnerRequest.sessionKey,
              turnId: invalidatedOwnerRequest.turnId,
              timestampMs,
              runId: invalidatedOwnerRequest.runId,
              parentRunId: invalidatedOwnerRequest.parentRunId || null,
              resultKind: sanitizedHarnessRunMarker?.terminalResultKind || "blocked",
              summary: "Restored completed run; stale pending action controls were removed.",
            }
          : {
              type: "run.completed",
              threadId: invalidatedOwnerRequest.sessionKey,
              turnId: invalidatedOwnerRequest.turnId,
              timestampMs,
              runId: invalidatedOwnerRequest.runId,
              parentRunId: invalidatedOwnerRequest.parentRunId || null,
              resultKind: "error",
              summary: sanitizedHarnessRunMarker?.lastStreamError || sanitizedHarnessRunMarker?.closeReason || "Restored error conclusion.",
            }
        : {
            type: "run.paused",
            threadId: invalidatedOwnerRequest.sessionKey,
            turnId: invalidatedOwnerRequest.turnId,
            timestampMs,
            runId: invalidatedOwnerRequest.runId,
            parentRunId: invalidatedOwnerRequest.parentRunId || null,
            reason: replacementPauseReason,
            message: replacementPauseMessage,
          }
    ));
  }
  const interruptedActionRunId = getHarnessActionRunId(sanitizedHarnessRunMarker);
  const interruptedTurnId = sanitizedHarnessRunMarker?.turnId || null;
  const interruptedRunHasLifecycleBoundary = !!interruptedActionRunId && !!interruptedTurnId && runtimeEvents.some((event) =>
    (event.type === "run.paused" || event.type === "run.completed" || event.type === "run.aborted") &&
    event.threadId === sanitizedHarnessRunMarker?.sessionKey &&
    event.turnId === interruptedTurnId &&
    event.runId === interruptedActionRunId
  );
  if (
    sanitizedHarnessRunMarker?.status === "paused" &&
    interruptedActionRunId &&
    interruptedTurnId &&
    !interruptedRunHasLifecycleBoundary
  ) {
    const interruptedTurn = conversationTurns.find((turn) => turn.id === interruptedTurnId);
    const useChinese = /[^\x00-\x7F]/.test(String(interruptedTurn?.userPrompt || ""));
    const wasInterruptedByRestart = normalizedHarnessRunMarker?.status === "running";
    const projectedRunLostItsAction = !!invalidatedActionRequest &&
      invalidatedRequestSharesMarkerTurn &&
      !invalidatedRequestOwnsProjectedMarkerRun;
    const pauseReason = wasInterruptedByRestart
      ? "application_restarted"
      : projectedRunLostItsAction
      ? "restored_inconsistent_checkpoint"
      : sanitizedHarnessRunMarker.closeReason || "restored_paused_checkpoint";
    const pauseMessage = wasInterruptedByRestart
      ? useChinese
        ? "应用重启中断了本次运行；上下文和检查点已保留，可以安全恢复。"
        : "The application restart interrupted this run; context and checkpoints were preserved for safe resume."
      : projectedRunLostItsAction
      ? useChinese
        ? "恢复时发现当前运行与待处理请求身份不一致；失效控件已清理，运行保留为可恢复暂停。"
        : "Restore found that the projected run and pending request identities disagreed; stale controls were cleared and the run remains safely resumable."
      : useChinese
      ? "已恢复暂停的运行检查点；上下文已保留，可以安全继续。"
      : "The paused run checkpoint was restored with its context and can safely resume.";
    runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
      type: "run.paused",
      threadId: sanitizedHarnessRunMarker.sessionKey,
      turnId: interruptedTurnId,
      timestampMs: sanitizedHarnessRunMarker.closedAt || Date.now(),
      runId: interruptedActionRunId,
      parentRunId: sanitizedHarnessRunMarker.activeParentRunId || sanitizedHarnessRunMarker.parentRunId || null,
      reason: pauseReason,
      message: pauseMessage,
    }));
  }
  const projectedRunHasConclusion = !!interruptedActionRunId && !!interruptedTurnId && runtimeEvents.some((event) =>
    event.type === "run.completed" &&
    event.threadId === sanitizedHarnessRunMarker?.sessionKey &&
    event.turnId === interruptedTurnId &&
    event.runId === interruptedActionRunId
  );
  if (
    sanitizedHarnessRunMarker &&
    interruptedActionRunId &&
    interruptedTurnId &&
    !projectedRunHasConclusion &&
    (sanitizedHarnessRunMarker.status === "completed" || sanitizedHarnessRunMarker.status === "error")
  ) {
    runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema(
      sanitizedHarnessRunMarker.status === "completed"
        ? {
            type: "run.completed",
            threadId: sanitizedHarnessRunMarker.sessionKey,
            turnId: interruptedTurnId,
            timestampMs: sanitizedHarnessRunMarker.closedAt || Date.now(),
            runId: interruptedActionRunId,
            parentRunId: sanitizedHarnessRunMarker.activeParentRunId || sanitizedHarnessRunMarker.parentRunId || null,
            resultKind: sanitizedHarnessRunMarker.terminalResultKind || "blocked",
            summary: "Restored completed run checkpoint.",
          }
        : {
            type: "run.completed",
            threadId: sanitizedHarnessRunMarker.sessionKey,
            turnId: interruptedTurnId,
            timestampMs: sanitizedHarnessRunMarker.closedAt || Date.now(),
            runId: interruptedActionRunId,
            parentRunId: sanitizedHarnessRunMarker.activeParentRunId || sanitizedHarnessRunMarker.parentRunId || null,
            resultKind: "error",
            summary: sanitizedHarnessRunMarker.lastStreamError || sanitizedHarnessRunMarker.closeReason || "Restored error conclusion.",
          }
    ));
  }
  const restoredProjectedRunConclusion = interruptedActionRunId && interruptedTurnId
    ? [...runtimeEvents].reverse().find((event) =>
        event.type === "run.completed" &&
        event.threadId === sanitizedHarnessRunMarker?.sessionKey &&
        event.turnId === interruptedTurnId &&
        event.runId === interruptedActionRunId
      )
    : undefined;
  const restoredTurnHasConclusion = !!interruptedTurnId && runtimeEvents.some((event) =>
    event.type === "turn.completed" &&
    event.threadId === sanitizedHarnessRunMarker?.sessionKey &&
    event.turnId === interruptedTurnId
  );
  if (
    sanitizedHarnessRunMarker &&
    interruptedTurnId &&
    !restoredTurnHasConclusion &&
    (sanitizedHarnessRunMarker.status === "completed" || sanitizedHarnessRunMarker.status === "error")
  ) {
    runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
      type: "turn.completed",
      threadId: sanitizedHarnessRunMarker.sessionKey,
      turnId: interruptedTurnId,
      timestampMs: sanitizedHarnessRunMarker.closedAt || Date.now(),
      resultKind: sanitizedHarnessRunMarker.status === "error"
        ? "error"
        : restoredProjectedRunConclusion?.type === "run.completed" && restoredProjectedRunConclusion.resultKind
        ? restoredProjectedRunConclusion.resultKind
        : sanitizedHarnessRunMarker.terminalResultKind || "blocked",
    }));
  }
  for (
    const [turnId, envelope] of Object.entries(
      restoredRuntimeV2EmergencyTerminalEnvelopes,
    )
  ) {
    runtimeEvents = runtimeEvents.filter((event) =>
      !(
        event.type === "run.paused" &&
        event.threadId === envelope.run.sessionKey &&
        event.turnId === turnId &&
        event.runId === envelope.run.runId
      )
    );
  }
  // A durable Turn conclusion is authoritative even when its Harness marker
  // was already cleared before a crash. Project every currently loaded Turn;
  // events for paged-out Turns remain untouched until those Turns are loaded.
  for (const loadedTurn of conversationTurns) {
    const restoredTurnConclusion = [...runtimeEvents].reverse().find(
      (event): event is Extract<MainThreadEvent, { type: "turn.completed" }> =>
        event.type === "turn.completed" && event.turnId === loadedTurn.id,
    );
    if (!restoredTurnConclusion) continue;
    let restoredTurnConclusionIndex = runtimeEvents.indexOf(restoredTurnConclusion);
    let restoredRunConclusions = runtimeEvents.filter(
      (event): event is Extract<MainThreadEvent, { type: "run.completed" }> =>
        event.type === "run.completed" &&
        event.threadId === restoredTurnConclusion.threadId &&
        event.turnId === loadedTurn.id &&
        runtimeEvents.indexOf(event) < restoredTurnConclusionIndex,
    );
    // Older snapshots may have persisted terminal events without their starts.
    // Repair every pre-Turn completion by exact owner before selecting the
    // authoritative completion. This is restore-only compatibility and does
    // not weaken the live writer contract.
    for (const legacyConclusion of restoredRunConclusions) {
      runtimeEvents = insertRestoredRunStartBeforeTerminal({
        runtimeEvents,
        sessionKey: legacyConclusion.threadId,
        turnId: legacyConclusion.turnId,
        runId: legacyConclusion.runId,
        parentRunId: legacyConclusion.parentRunId,
        timestampMs: Math.min(
          legacyConclusion.timestampMs,
          restoredTurnConclusion.timestampMs,
        ),
      });
    }
    restoredTurnConclusionIndex = runtimeEvents.indexOf(restoredTurnConclusion);
    restoredRunConclusions = runtimeEvents.filter(
      (event): event is Extract<MainThreadEvent, { type: "run.completed" }> =>
        event.type === "run.completed" &&
        event.threadId === restoredTurnConclusion.threadId &&
        event.turnId === loadedTurn.id &&
        runtimeEvents.indexOf(event) < restoredTurnConclusionIndex,
    );
    const orderedRunConclusions = restoredRunConclusions.filter((conclusion) => {
      const matchingStarts = runtimeEvents.filter((event) =>
        event.type === "run.started" &&
        event.threadId === conclusion.threadId &&
        event.turnId === conclusion.turnId &&
        event.runId === conclusion.runId &&
        event.parentRunId === conclusion.parentRunId
      );
      return matchingStarts.length === 1 &&
        runtimeEvents.indexOf(matchingStarts[0]) < runtimeEvents.indexOf(conclusion);
    });
    const loadedOutcome = loadedTurn.runtimeOutcome?.status === "completed"
      ? loadedTurn.runtimeOutcome
      : null;
    const turnResultKind = restoredTurnConclusion.resultKind || "success";
    const exactOutcomeConclusions = loadedOutcome
      ? orderedRunConclusions.filter((conclusion) =>
          conclusion.runId === loadedOutcome.runId &&
          conclusion.parentRunId === loadedOutcome.parentRunId &&
          (conclusion.resultKind || "success") === loadedOutcome.resultKind &&
          loadedOutcome.resultKind === turnResultKind
        )
      : [];
    const restoredRunConclusion = exactOutcomeConclusions.length === 1
      ? exactOutcomeConclusions[0]
      : [...orderedRunConclusions].reverse().find(
          (conclusion) => (conclusion.resultKind || "success") === turnResultKind,
        );
    const restoredRunAbort = [...runtimeEvents].reverse().find(
      (event): event is Extract<MainThreadEvent, { type: "run.aborted" }> =>
        event.type === "run.aborted" &&
        event.threadId === restoredTurnConclusion.threadId &&
        event.turnId === loadedTurn.id &&
        (!restoredRunConclusion || event.runId === restoredRunConclusion.runId),
    );
    const terminalMarkerOwnsTurn = !!sanitizedHarnessRunMarker &&
      sanitizedHarnessRunMarker.turnId === loadedTurn.id &&
      sanitizedHarnessRunMarker.sessionKey === restoredTurnConclusion.threadId &&
      (sanitizedHarnessRunMarker.status === "completed" || sanitizedHarnessRunMarker.status === "error");
    const resultKind = restoredTurnConclusion.resultKind ||
      restoredRunConclusion?.resultKind ||
      (terminalMarkerOwnsTurn && sanitizedHarnessRunMarker?.status === "error"
        ? "error" as const
        : "success" as const);
    const restoredFinal = canonicalizeRestoredTerminalTurnFinal({
      taskFlow,
      conversationTurns,
      turnId: loadedTurn.id,
      resultKind,
      runId: restoredRunConclusion?.runId || (
        terminalMarkerOwnsTurn ? getHarnessActionRunId(sanitizedHarnessRunMarker) : null
      ),
      parentRunId: restoredRunConclusion?.parentRunId ?? (
        terminalMarkerOwnsTurn
          ? sanitizedHarnessRunMarker?.activeParentRunId || sanitizedHarnessRunMarker?.parentRunId || null
          : undefined
      ),
      completedAt: restoredTurnConclusion.timestampMs || restoredRunConclusion?.timestampMs || (
        terminalMarkerOwnsTurn
          ? sanitizedHarnessRunMarker?.closedAt || sanitizedHarnessRunMarker?.updatedAt
          : null
      ),
      runSummary: restoredRunConclusion?.summary,
      finalText: canonicalFinalText.get(loadedTurn.id),
      markerError: terminalMarkerOwnsTurn ? sanitizedHarnessRunMarker?.lastStreamError : null,
      markerReason: restoredRunAbort?.reason || (
        terminalMarkerOwnsTurn ? sanitizedHarnessRunMarker?.closeReason : null
      ),
      reservedTaskBlockIds: reservedWorkspaceInstructionBlockIds,
    });
    taskFlow = restoredFinal.taskFlow;
    conversationTurns = restoredFinal.conversationTurns;
  }
  if (options?.coldRestore) {
    const beforeReconcileCount = runtimeEvents.length;
    runtimeEvents = reconcileOrphanedSubagentEvents(runtimeEvents);
    if (runtimeEvents.length > beforeReconcileCount) {
      logStoreEvent("subagent_orphan_reconciled", {
        appendedEvents: runtimeEvents.length - beforeReconcileCount,
        activeAfterRestore: projectSubagentRuns(runtimeEvents).filter((run) =>
          isSubagentActiveStatus(run.status)
        ).length,
      });
    }
  }
  const persistedAgentMessages = sanitizeAgentMessagesForPersist(snapshot.agentMessages || []);
  let rejectedChoiceMessageIndex = -1;
  if (invalidatedChoiceRequest) {
    for (let index = persistedAgentMessages.length - 1; index >= 0; index -= 1) {
      const message = persistedAgentMessages[index];
      const messageText = typeof message.content === "string" ? message.content : "";
      if (
        message.role === "assistant" &&
        invalidatedChoiceRequest.optionValues.every((value) => messageText.includes(value))
      ) {
        rejectedChoiceMessageIndex = index;
        break;
      }
    }
  }
  const agentMessages = persistedAgentMessages.map((message, index) =>
    index === rejectedChoiceMessageIndex &&
    typeof message.content === "string" &&
    invalidatedChoiceRequest
      ? {
          ...message,
          content: stripRestoredUserChoiceControlText(
            message.content,
            invalidatedChoiceRequest.optionValues,
          ),
        }
      : message
  );
  if (restoredPlanArtifacts.rejected.length > 0 || invalidatedActionRequest) {
    logStoreEvent("session_plan_restore_sanitized", {
      rejectedArtifacts: restoredPlanArtifacts.rejected,
      rejectedProceduralChoice,
      invalidatedPlanReview,
      rejectedRequestId: invalidatedActionRequest?.requestId || null,
      rejectedActionKind: invalidatedActionRequest?.kind || null,
      rejectedActionReason: invalidatedActionRequest ? invalidatedActionReason : null,
      restoredArtifactPaths: restoredPlanArtifacts.artifacts.map((artifact) => artifact.path),
      restoredPlanStage,
      restoredIsPlanApproved,
    });
  }
  const canRestoreWorkspaceQueue = suppliedLifecycleSessionEpoch &&
    restoredLifecycleSessionKey !== UNBOUND_PLAN_SESSION_KEY &&
    !restoredLifecycleSessionKey.startsWith(`${GLOBAL_CHAT_KEY}:`);
  const restoreAt = Date.now();
  let restoredQueueCandidate = canRestoreWorkspaceQueue
    ? reconcileWorkspaceTurnQueueOnRestore({
        snapshot: snapshot.workspaceTurnQueue,
        sessionKey: restoredLifecycleSessionKey,
        sessionEpoch: restoredLifecycleSessionEpoch,
        terminalOwners: [],
        at: restoreAt,
      })
    : null;
  let migratedLegacyWorkspaceLedgerEntry: WorkspaceInstructionLedgerEntry | null = null;
  if (canRestoreWorkspaceQueue && restoredQueueCandidate && restoredQueuedUserMessage) {
    const legacyIdentity = String(restoredQueuedUserMessage.id || "legacy")
      .replace(/[^A-Za-z0-9._:-]+/g, "-")
      .slice(0, 96) || "legacy";
    const occupiedBlockIds = new Set(taskFlow.map((block) => block.id));
    let userBlockId = Math.max(0, ...[...occupiedBlockIds]) + 1;
    while (occupiedBlockIds.has(userBlockId)) userBlockId += 1;
    const migration = migrateLegacyQueuedMessageToWorkspaceTurn({
      legacy: restoredQueuedUserMessage,
      queue: restoredQueueCandidate,
      sessionKey: restoredLifecycleSessionKey,
      sessionEpoch: restoredLifecycleSessionEpoch,
      clientSubmissionId: `legacy-${legacyIdentity}`,
      receiptId: `workspace-receipt-legacy-${legacyIdentity}`,
      turnId: `turn-legacy-${legacyIdentity}`,
      userBlockId,
      at: restoreAt,
    });
    if (migration.disposition === "migrated") {
      const projection = reconcileWorkspaceInstructionProjection({
        entry: migration.queue.entries.find((entry) =>
          entry.receipt.receiptId === migration.receipt.receiptId
        )!,
        taskFlow,
        conversationTurns,
        userContextItems: buildWorkspaceInstructionUserContext({
          contextMentions: restoredQueuedUserMessage.contextMentions || [],
          attachedFiles: restoredQueuedUserMessage.attachedFiles || [],
          images: restoredQueuedUserMessage.images || [],
          workspace: options?.workspacePath || "",
          language: /[^\x00-\x7F]/.test(restoredQueuedUserMessage.text) ? "zh" : "en",
        }),
        language: /[^\x00-\x7F]/.test(restoredQueuedUserMessage.text) ? "zh" : "en",
      });
      if (projection.disposition === "ready") {
        restoredQueueCandidate = migration.queue;
        taskFlow = projection.taskFlow;
        conversationTurns = projection.conversationTurns;
        migratedLegacyWorkspaceLedgerEntry = migration.ledgerEntry;
        reservedWorkspaceInstructionBlockIds.push(userBlockId);
        logStoreEvent("workspace_legacy_queue_migrated", {
          sessionKey: restoredLifecycleSessionKey,
          receiptId: migration.receipt.receiptId,
          turnId: migration.receipt.turnId,
        });
      }
    }
    if (!migratedLegacyWorkspaceLedgerEntry) {
      const useChinese = /[^\x00-\x7F]/.test(restoredQueuedUserMessage.text);
      const errorTurnId = `turn-legacy-error-${legacyIdentity}`;
      const userBlock: TaskBlock = {
        id: userBlockId,
        turnId: errorTurnId,
        type: "user",
        content: restoredQueuedUserMessage.text,
      };
      const errorBlockId = userBlockId + 1;
      const summary = useChinese
        ? "旧版排队指令无法安全迁移；已停止自动重放，请重新发送此指令。"
        : "The legacy queued instruction could not be migrated safely. Automatic replay was stopped; submit it again.";
      taskFlow = [
        ...taskFlow,
        userBlock,
        { id: errorBlockId, turnId: errorTurnId, type: "agent", content: summary, streaming: false },
      ];
      conversationTurns = [...conversationTurns, {
        id: errorTurnId,
        clientSubmissionId: `legacy-error-${legacyIdentity}`,
        userPrompt: restoredQueuedUserMessage.text,
        title: useChinese ? "排队恢复失败" : "Queue restore failed",
        intentSummary: summary,
        mode: "edit",
        intent: "respond",
        displayIntent: "respond",
        status: "error",
        summary,
        blockIds: [userBlockId, errorBlockId],
        processCollapsed: false,
        collapsed: false,
        createdAt: restoreAt,
      }];
      logStoreEvent("workspace_legacy_queue_migration_failed_visible", {
        sessionKey: restoredLifecycleSessionKey,
        legacyQueueId: restoredQueuedUserMessage.id,
      });
    }
  }
  const restoredTerminalOwners: WorkspaceTurnTerminalOwner[] = [];
  const restoredAdoptedOwners: WorkspaceTurnTerminalOwner[] = [];
  const restoredRecoveryOwners: WorkspaceTurnTerminalOwner[] = [];
  const ownerIdentityForEntry = (
    entry: WorkspaceTurnQueueEntry,
  ): WorkspaceTurnTerminalOwner => ({
    sessionKey: restoredLifecycleSessionKey,
    sessionEpoch: restoredLifecycleSessionEpoch,
    turnId: entry.receipt.turnId,
    receiptId: entry.receipt.receiptId,
    clientSubmissionId: entry.instruction.clientSubmissionId,
    instructionEnvelopeIdentity: workspaceInstructionEnvelopeIdentity(entry),
  });
  const settlePausedHarnessOwnerForCompletedEntry = (
    entry: WorkspaceTurnQueueEntry,
  ) => {
    if (
      sanitizedHarnessRunMarker?.status !== "paused" ||
      sanitizedHarnessRunMarker.sessionKey !== restoredLifecycleSessionKey ||
      sanitizedHarnessRunMarker.turnId !== entry.receipt.turnId
    ) return;
    const markerRunId = getHarnessActionRunId(sanitizedHarnessRunMarker);
    sanitizedHarnessRunMarker = null;
    if (
      reconciledRestoredActionRequest?.sessionKey === restoredLifecycleSessionKey &&
      reconciledRestoredActionRequest.turnId === entry.receipt.turnId &&
      (!markerRunId || reconciledRestoredActionRequest.runId === markerRunId)
    ) {
      reconciledRestoredActionRequest = null;
    }
  };

  for (const entry of restoredQueueCandidate?.entries || []) {
    const ownerIdentity = ownerIdentityForEntry(entry);
    let inspection = inspectWorkspaceInstructionTerminalProjection({
      entry,
      sessionKey: restoredLifecycleSessionKey,
      taskFlow,
      conversationTurns,
      runtimeEvents,
    });
    if (inspection.canonical) {
      restoredTerminalOwners.push(ownerIdentity);
      settlePausedHarnessOwnerForCompletedEntry(entry);
      continue;
    }

    const turnIdOccupied = conversationTurns.some(
      (turn) => turn.id === entry.receipt.turnId,
    );
    const userBlockIdOccupied = taskFlow.some(
      (block) => block.id === entry.receipt.userBlockId,
    );
    let projectionConflict = !inspection.owner &&
      (turnIdOccupied || userBlockIdOccupied);
    if (!inspection.owner && !projectionConflict) {
      const useChinese = /[^\x00-\x7F]/.test(entry.instruction.payload.text);
      const projection = reconcileWorkspaceInstructionProjection({
        entry,
        taskFlow,
        conversationTurns,
        userContextItems: buildWorkspaceInstructionUserContext({
          contextMentions: entry.instruction.payload.contextMentions
            ? [...entry.instruction.payload.contextMentions]
            : [],
          attachedFiles: entry.instruction.payload.attachedFiles
            ? entry.instruction.payload.attachedFiles.map((file) => ({ ...file }))
            : [],
          images: entry.instruction.payload.images
            ? [...entry.instruction.payload.images]
            : [],
          workspace: options?.workspacePath || "",
          language: useChinese ? "zh" : "en",
        }),
        language: useChinese ? "zh" : "en",
      });
      if (projection.disposition === "ready") {
        taskFlow = projection.taskFlow;
        conversationTurns = projection.conversationTurns;
        inspection = inspectWorkspaceInstructionTerminalProjection({
          entry,
          sessionKey: restoredLifecycleSessionKey,
          taskFlow,
          conversationTurns,
          runtimeEvents,
        });
        projectionConflict = !inspection.owner;
      } else {
        projectionConflict = true;
      }
    }

    const actionRunId = getHarnessActionRunId(sanitizedHarnessRunMarker);
    const markerParentRunId = sanitizedHarnessRunMarker?.activeParentRunId ||
      sanitizedHarnessRunMarker?.parentRunId ||
      null;
    const rawMarkerStarts = actionRunId && Array.isArray(snapshot.runtimeEvents)
      ? snapshot.runtimeEvents.filter((rawEvent) => {
          if (!rawEvent || typeof rawEvent !== "object") return false;
          const event = rawEvent as Record<string, unknown>;
          return event.type === "run.started" &&
            event.threadId === restoredLifecycleSessionKey &&
            event.turnId === entry.receipt.turnId &&
            event.runId === actionRunId;
        })
      : [];
    let allMarkerStarts = actionRunId
      ? runtimeEvents.filter((event) =>
          event.type === "run.started" &&
          event.threadId === restoredLifecycleSessionKey &&
          event.turnId === entry.receipt.turnId &&
          event.runId === actionRunId
        )
      : [];
    const markerHasTerminalBoundary = !!actionRunId && runtimeEvents.some((event) =>
      event.threadId === restoredLifecycleSessionKey &&
      "turnId" in event &&
      event.turnId === entry.receipt.turnId &&
      (
        event.type === "turn.completed" ||
        ((event.type === "run.completed" || event.type === "run.aborted") &&
          event.runId === actionRunId)
      )
    );
    if (
      inspection.owner &&
      sanitizedHarnessRunMarker?.sessionKey === restoredLifecycleSessionKey &&
      sanitizedHarnessRunMarker.turnId === entry.receipt.turnId &&
      sanitizedHarnessRunMarker.status === "paused" &&
      actionRunId &&
      allMarkerStarts.length === 0 &&
      inspection.terminals.length === 0 &&
      !markerHasTerminalBoundary
    ) {
      const firstPauseIndex = runtimeEvents.findIndex((event) =>
        event.type === "run.paused" &&
        event.threadId === restoredLifecycleSessionKey &&
        event.turnId === entry.receipt.turnId &&
        event.runId === actionRunId
      );
      const pauseTimestamp = firstPauseIndex >= 0
        ? runtimeEvents[firstPauseIndex].timestampMs
        : sanitizedHarnessRunMarker.updatedAt;
      const restoredStart = withEventSchema({
        type: "run.started",
        threadId: restoredLifecycleSessionKey,
        turnId: entry.receipt.turnId,
        timestampMs: Math.min(
          Number(sanitizedHarnessRunMarker.updatedAt) || restoreAt,
          Number(pauseTimestamp) || restoreAt,
        ),
        runId: actionRunId,
        parentRunId: markerParentRunId,
      });
      runtimeEvents = firstPauseIndex >= 0
        ? [
            ...runtimeEvents.slice(0, firstPauseIndex),
            restoredStart,
            ...runtimeEvents.slice(firstPauseIndex),
          ]
        : appendRuntimeEvent(runtimeEvents, restoredStart);
      allMarkerStarts = [restoredStart];
    }
    const exactMarkerStarts = actionRunId
      ? runtimeEvents.filter((event) =>
          event.type === "run.started" &&
          event.threadId === restoredLifecycleSessionKey &&
          event.turnId === entry.receipt.turnId &&
          event.runId === actionRunId &&
          event.parentRunId === markerParentRunId
        )
      : [];
    const markerOwnsExactPausedRun = !!inspection.owner &&
      !!sanitizedHarnessRunMarker &&
      sanitizedHarnessRunMarker.sessionKey === restoredLifecycleSessionKey &&
      sanitizedHarnessRunMarker.turnId === entry.receipt.turnId &&
      sanitizedHarnessRunMarker.status === "paused" &&
      !!actionRunId &&
      rawMarkerStarts.length <= 1 &&
      allMarkerStarts.length === 1 &&
      exactMarkerStarts.length === 1 &&
      inspection.terminals.length === 0 &&
      !markerHasTerminalBoundary;
    if (options?.coldRestore && inspection.owner?.turn.collaboration && !projectionConflict &&
        inspection.owner.turn.workspaceInstructionReceiptId === entry.receipt.receiptId) {
      // A restored batch is resumed explicitly after reviewing prior receipts.
      // Do not let a never-started queued /协作 race that manual decision.
      restoredAdoptedOwners.push(ownerIdentity);
      continue;
    }
    if (markerOwnsExactPausedRun) {
      restoredAdoptedOwners.push(ownerIdentity);
      continue;
    }

    const hasSourceLifecycleEvidence = runtimeEvents.some((event) =>
      event.threadId === restoredLifecycleSessionKey &&
      "turnId" in event &&
      event.turnId === entry.receipt.turnId
    ) || !!inspection.owner?.turn.runtimeOutcome;
    if (!projectionConflict && inspection.owner && !hasSourceLifecycleEvidence) {
      // Never-started model workflow work remains FIFO-queued for exact replay.
      continue;
    }

    const useChinese = /[^\x00-\x7F]/.test(entry.instruction.payload.text);
    const summary = projectionConflict
      ? useChinese
        ? "恢复工作区回合时发现不可变所有权冲突。无关历史保持不变，并已通过独立恢复回合给出可见错误结论。"
        : "Restore found an immutable ownership conflict for this workspace Turn. Unrelated history was preserved and a separate recovery Turn recorded the visible error conclusion."
      : useChinese
      ? "应用重启后无法证明这条已接纳指令的运行仍由可恢复执行器持有。为避免重复执行，本回合已用可见错误结论收口；请发送新指令重试。"
      : "After restart, MAIN could not prove that a resumable executor still owned this admitted instruction. To prevent duplicate execution, the Turn was closed with a visible error; submit a new instruction to retry.";
    const conclusion = concludeWorkspaceInstructionEntry({
      entry,
      sessionKey: restoredLifecycleSessionKey,
      taskFlow,
      conversationTurns,
      runtimeEvents,
      resultKind: "error",
      summary,
      timestampMs: restoreAt,
      forceRecovery: projectionConflict,
      recoveryReason: projectionConflict
        ? "workspace_instruction_restore_projection_conflict"
        : "workspace_instruction_restore_owner_unverified",
      language: useChinese ? "zh" : "en",
      reservedTaskBlockIds: reservedWorkspaceInstructionBlockIds,
    });
    taskFlow = conclusion.taskFlow;
    conversationTurns = conclusion.conversationTurns;
    runtimeEvents = conclusion.runtimeEvents;
    (conclusion.disposition === "recovery_completed"
      ? restoredRecoveryOwners
      : restoredTerminalOwners).push(ownerIdentity);
    settlePausedHarnessOwnerForCompletedEntry(entry);
    logStoreEvent("workspace_instruction_restore_reconciled", {
      sessionKey: restoredLifecycleSessionKey,
      sessionEpoch: restoredLifecycleSessionEpoch,
      receiptId: entry.receipt.receiptId,
      sourceTurnId: entry.receipt.turnId,
      presentationTurnId: conclusion.presentationTurnId,
      disposition: conclusion.disposition,
    });
  }
  const restoredWorkspaceTurnQueue = canRestoreWorkspaceQueue && restoredQueueCandidate
      ? reconcileWorkspaceTurnQueueOnRestore({
          snapshot: restoredQueueCandidate,
          sessionKey: restoredLifecycleSessionKey,
          sessionEpoch: restoredLifecycleSessionEpoch,
          at: restoreAt,
          terminalOwners: restoredTerminalOwners,
          adoptedOwners: restoredAdoptedOwners,
          recoveryOwners: restoredRecoveryOwners,
        })
      : null;
  const restoredWorkspaceInstructionLedger =
    suppliedLifecycleSessionEpoch &&
    restoredLifecycleSessionKey !== UNBOUND_PLAN_SESSION_KEY &&
    !restoredLifecycleSessionKey.startsWith(`${GLOBAL_CHAT_KEY}:`)
      ? (() => {
          const ledger = [...normalizeWorkspaceInstructionLedger(
          snapshot.workspaceInstructionLedger,
          restoredLifecycleSessionKey,
          restoredLifecycleSessionEpoch,
          )];
          if (
            migratedLegacyWorkspaceLedgerEntry &&
            !ledger.some((entry) =>
              entry.clientSubmissionId === migratedLegacyWorkspaceLedgerEntry!.clientSubmissionId
            )
          ) ledger.push(migratedLegacyWorkspaceLedgerEntry);
          return ledger;
        })()
      : [];
  const restoredSubagentClosureReceiptLedger = normalizeSubagentClosureReceiptLedger(
    snapshot.subagentClosureReceiptLedger,
    restoredWorkspaceKey || suppliedLifecycleSessionEpoch
      ? {
          expectedOwner: {
            ...(restoredWorkspaceKey ? { workspaceKey: restoredWorkspaceKey } : {}),
            ...(suppliedLifecycleSessionEpoch
              ? {
                  sessionKey: restoredLifecycleSessionKey,
                  sessionEpoch: restoredLifecycleSessionEpoch,
                }
              : {}),
          },
        }
      : undefined,
  );
  const normalizedTurnRuntimeCheckpoints = normalizeTurnRuntimeCheckpointMap(
    snapshot.turnRuntimeCheckpoints,
    {
      expectedSessionKey: suppliedLifecycleSessionEpoch
        ? restoredLifecycleSessionKey
        : undefined,
      expectedSessionEpoch: suppliedLifecycleSessionEpoch || undefined,
      expectedWorkspaceKey: restoredWorkspaceKey,
      closureReceiptLedger: restoredSubagentClosureReceiptLedger,
      coldRestore: options?.coldRestore === true,
      now: restoreAt,
    },
  );
  const restoredTurnRuntimeCheckpoints = Object.fromEntries(
    Object.entries(normalizedTurnRuntimeCheckpoints).filter(([, checkpoint]) => {
      if (checkpoint.canonical.planReviewStatus !== "pending") return true;
      const request = reconciledRestoredActionRequest;
      const artifact = checkpoint.canonical.planArtifact;
      const run = checkpoint.canonical.run;
      const review = restoredPlanLifecycle.reviewIdentity;
      const canonicalArtifactPath = canonicalizePlanArtifactPath(artifact?.path || "");
      const requestArtifactPaths = request?.kind === "plan_review"
        ? request.artifactPaths.map(canonicalizePlanArtifactPath)
        : [];
      const reviewArtifactPaths = review?.artifactPaths.map(canonicalizePlanArtifactPath) || [];
      return checkpoint.canonical.turn.strategy === "plan" &&
        !!artifact &&
        !!run &&
        run.status === "paused" &&
        run.pause?.subject === "plan" &&
        request?.kind === "plan_review" &&
        request.status === "pending" &&
        request.sessionKey === checkpoint.owner.sessionKey &&
        request.turnId === checkpoint.owner.turnId &&
        request.runId === run.identity.runId &&
        (request.parentRunId || null) === run.identity.parentRunId &&
        request.planRevision === artifact.revision &&
        request.artifactHash === artifact.digest &&
        requestArtifactPaths.length === 1 &&
        requestArtifactPaths[0] === canonicalArtifactPath &&
        restoredPlanLifecycle.status === "awaiting_approval" &&
        !!review &&
        review.sessionKey === checkpoint.owner.sessionKey &&
        review.sessionEpoch === checkpoint.owner.sessionEpoch &&
        review.turnId === checkpoint.owner.turnId &&
        review.runId === run.identity.runId &&
        review.parentRunId === run.identity.parentRunId &&
        review.requestId === request.requestId &&
        review.planRevision === artifact.revision &&
        review.artifactHash === artifact.digest &&
        reviewArtifactPaths.length === 1 &&
        reviewArtifactPaths[0] === canonicalArtifactPath;
    }),
  );
  const checkpointBackedActionRequest =
    reconciledRestoredActionRequest?.kind === "plan_review" &&
    reconciledRestoredActionRequest !== restoredV2ReviewRequest &&
    !restoredTurnRuntimeCheckpoints[reconciledRestoredActionRequest.turnId]
      ? null
      : reconciledRestoredActionRequest;
  const hasRestoredV2Review = restoredV2ReviewRequest !== null && checkpointBackedActionRequest === restoredV2ReviewRequest;
  let checkpointBackedPlanLifecycle = restoredPlanLifecycle;
  if (
    reconciledRestoredActionRequest?.kind === "plan_review" &&
    checkpointBackedActionRequest === null &&
    checkpointBackedPlanLifecycle.status === "awaiting_approval" &&
    checkpointBackedPlanLifecycle.planTurnId
  ) {
    const downgraded = reducePlanLifecycle(checkpointBackedPlanLifecycle, {
      type: "start_drafting",
      expectedVersion: checkpointBackedPlanLifecycle.version,
      at: checkpointBackedPlanLifecycle.updatedAt,
      planTurnId: checkpointBackedPlanLifecycle.planTurnId,
      artifactIdentity: checkpointBackedPlanLifecycle.artifactIdentity,
    });
    if (downgraded.disposition !== "rejected") {
      checkpointBackedPlanLifecycle = downgraded.state;
    }
  }
  const checkpointRejectedPlanReviewTurnId = checkpointBackedActionRequest === null &&
      reconciledRestoredActionRequest?.kind === "plan_review"
    ? reconciledRestoredActionRequest.turnId
    : null;
  const checkpointBackedConversationTurns = (checkpointRejectedPlanReviewTurnId
    ? conversationTurns.map((turn) => turn.id === checkpointRejectedPlanReviewTurnId &&
        turn.status === "awaiting_approval"
      ? {
          ...turn,
          status: "paused" as const,
          summary: turn.summary || (/[^\x00-\x7F]/.test(String(turn.userPrompt || ""))
            ? "计划审批检查点与当前会话身份不一致；已撤销失效审批，可重新生成或调整计划。"
            : "The Plan review checkpoint no longer matches this Session; stale approval was revoked."),
        }
      : turn)
    : conversationTurns).map((turn) => {
      const aggregate = restoredRuntimeV2Checkpoints[turn.id]?.aggregate;
      const document = resolvePlanDocumentFromAggregate(aggregate);
      const draft = resolvePlanDraftFromAggregate(aggregate);
      const source = normalizePlanDraftRecord(turn.sourcePlanDraft);
      const canonicalSource = source ? resolvePlanDraftFromAggregate(restoredRuntimeV2Checkpoints[source.documentRef.owner.turnId]?.aggregate) : null;
      const elapsedTime = runtimeV2CompletedTurnElapsedSeconds(aggregate);
      const recovered = options?.coldRestore && turn.collaboration && checkpointBackedActionRequest?.turnId !== turn.id
        ? restoredCollaboration(turn.collaboration, aggregate) : turn.collaboration;
      return {
        ...turn,
        ...(recovered ? { collaboration: recovered, ...(recovered.state === "paused" && { status: "paused" as const }) } : {}),
        ...(elapsedTime === undefined ? {} : { elapsedTime }),
        ...(document ? { planDocument: document.documentRef } : {}),
        planDraft: draft || undefined,
        sourcePlanDraft: canonicalSource && JSON.stringify(canonicalSource) === JSON.stringify(source) ? canonicalSource : undefined,
      };
    });
  return {
    runtimeEventSchemaVersion: MAIN_THREAD_EVENT_SCHEMA_VERSION,
    runtimeEvents,
    harnessRunMarker: sanitizedHarnessRunMarker,
    activeActionRequest: checkpointBackedActionRequest,
    rulesDraftReview: snapshot.rulesDraftReview || null,
    turnRuntimeCheckpoints: restoredTurnRuntimeCheckpoints,
    runtimeV2Checkpoints: restoredRuntimeV2Checkpoints,
    runtimeV2EmergencyTerminalEnvelopes:
      restoredRuntimeV2EmergencyTerminalEnvelopes,
    subagentClosureReceiptLedger: restoredSubagentClosureReceiptLedger,
    taskFlow,
    agentMessages,
    contextMemoryState: normalizedContextMemoryState,
    contextMemoryStateByRuntimeKey: normalizeContextMemoryStateByRuntimeKey(snapshot.contextMemoryStateByRuntimeKey),
    providerCompatibilityByRuntimeKey: normalizeProviderCompatibilityByRuntimeKey(
      snapshot.providerCompatibilityByRuntimeKey,
    ),
    conversationTurns: checkpointBackedConversationTurns,
    currentTurnId: snapshot.currentTurnId ?? null,
    selectedMainModeKey,
    sessionModeAffinity: resolveSessionModeAffinity(snapshot as SessionModeAffinityLike, selectedMainModeKey),

    planArtifacts: restoredPlanArtifacts.artifacts,
    planTasks: restoredPlanTasks,
    planExecutionEvidenceLedger: hasExactRestoredPlanCheckpoint
      ? snapshot.planExecutionEvidenceLedger || []
      : [],
    planExecutionEvidenceCount: hasExactRestoredPlanCheckpoint
      ? snapshot.planExecutionEvidenceCount ?? 0
      : 0,
    planAutoResumeCount: hasExactRestoredPlanCheckpoint
      ? Math.max(0, Number(snapshot.planAutoResumeCount) || 0)
      : 0,
    planExecutionProgressSnapshot: hasExactRestoredPlanCheckpoint
      ? (() => {
          const restored = normalizeStoredPlanExecutionProgressSnapshot(
            snapshot.planExecutionProgressSnapshot,
            restoredTaskIdentity.currentTaskId,
          );
          return restored ? { ...restored, phase: "paused" as const } : null;
        })()
      : null,
    planLifecycle: checkpointBackedPlanLifecycle,
    planStage: hasRestoredV2Review ? "ready_to_execute" : restoredPlanStage,
    isPlanApproved: restoredIsPlanApproved,
    planApprovalChoice: hasExactRestoredPlanApprovalCapability
      ? normalizePlanApprovalChoice(snapshot.planApprovalChoice)
      : "",
    pendingPlanApprovalHandoff: null,
    planApprovalExecutionStartedForTurnId: null,
    clearedPlanTurnId: typeof snapshot.clearedPlanTurnId === "string" ? snapshot.clearedPlanTurnId : null,
    showPlanPanel: (hasRestoredV2Review || restoredPlanArtifacts.artifacts.length > 0) && (snapshot.showPlanPanel ?? false),
    showDiff: snapshot.showDiff ?? false,
    showTerminal: snapshot.showTerminal ?? false,
    showFilePanel: snapshot.showFilePanel ?? false,
    rightPanelTab: normalizeStoredRightPanelTab(snapshot.rightPanelTab),
    selectedDiffTaskId: snapshot.selectedDiffTaskId ?? null,
    transcriptPartial: snapshot.transcriptPartial === true,
    transcriptLoadedTurns: Math.max(0, Number(snapshot.transcriptLoadedTurns) || 0),
    transcriptTotalTurns: Math.max(0, Number(snapshot.transcriptTotalTurns) || 0),
    autoApproveTools: effectiveAutoApproveToolScopes.length > 0,
    autoApproveToolScopes: effectiveAutoApproveToolScopes,
    preferSubagents: snapshot.preferSubagents === true,
    webSearchEnabled: snapshot.webSearchEnabled === true,
    webSearchProvider: normalizeWebSearchProvider(snapshot.webSearchProvider),
    webSearchSelection: normalizeSessionWebSearchSelection(
      snapshot.webSearchSelection,
      snapshot.webSearchSelection === undefined ? snapshot.webSearchProvider : undefined,
    ),
    approvedShellPermissionRules: Array.isArray(snapshot.approvedShellPermissionRules)
      ? snapshot.approvedShellPermissionRules.filter((rule): rule is string => typeof rule === "string" && rule.trim().length > 0)
      : [],
    queuedUserMessage: canRestoreWorkspaceQueue ? null : restoredQueuedUserMessage,
    activeGuidance,
    workspaceTurnQueue: restoredWorkspaceTurnQueue,
    workspaceInstructionLedger: restoredWorkspaceInstructionLedger,

  };
}

/**
 * Serialization sanitizer for a live Session. Unlike restart restoration it
 * must not retire a running Plan lease, close a Harness marker, or rewrite Turn
 * status merely because a checkpoint is being persisted.
 */
export function sanitizeSessionRuntimeSnapshotForPersist(
  snapshot: Partial<SessionRuntimeSnapshot> | null | undefined,
): SessionRuntimeSnapshot | undefined {
  if (!snapshot) return undefined;
  const persistable = buildSessionRuntimeSnapshotFromStoreState(snapshot);
  const sanitizedPlanArtifacts = sanitizeRestoredPlanArtifacts({
    artifacts: snapshot.planArtifacts || [],
    isPlanApproved: snapshot.isPlanApproved === true,
  }).artifacts;
  const planLifecycle = snapshot.planLifecycle || createEmptyPlanLifecycleForSession(
    snapshot.harnessRunMarker?.sessionKey || null,
    { now: Date.now() },
  );
  const checkpointOwnerFence = planLifecycle.sessionKey !== UNBOUND_PLAN_SESSION_KEY
    ? {
        expectedWorkspaceKey: resolveWorkspaceKeyFromBoundSessionKey(planLifecycle.sessionKey),
        expectedSessionKey: planLifecycle.sessionKey,
        expectedSessionEpoch: planLifecycle.sessionEpoch,
      }
    : undefined;
  const subagentClosureReceiptLedger = normalizeSubagentClosureReceiptLedger(
    snapshot.subagentClosureReceiptLedger,
    checkpointOwnerFence
      ? {
          expectedOwner: {
            workspaceKey: checkpointOwnerFence.expectedWorkspaceKey,
            sessionKey: checkpointOwnerFence.expectedSessionKey,
            sessionEpoch: checkpointOwnerFence.expectedSessionEpoch,
          },
        }
      : undefined,
  );
  return {
    ...persistable,
    runtimeEventSchemaVersion: MAIN_THREAD_EVENT_SCHEMA_VERSION,
    runtimeEvents: normalizeRuntimeEvents(snapshot.runtimeEvents),
    harnessRunMarker: normalizeHarnessRunMarker(snapshot.harnessRunMarker),
    activeActionRequest: normalizeActionRequest(snapshot.activeActionRequest),
    rulesDraftReview: snapshot.rulesDraftReview || null,
    turnRuntimeCheckpoints: normalizeTurnRuntimeCheckpointMap(
      snapshot.turnRuntimeCheckpoints,
      {
        ...(checkpointOwnerFence || {}),
        closureReceiptLedger: subagentClosureReceiptLedger,
      },
    ),
    runtimeV2Checkpoints: serializeRuntimeV2CheckpointMap(
      snapshot.runtimeV2Checkpoints,
      checkpointOwnerFence
        ? {
            ...(checkpointOwnerFence.expectedWorkspaceKey
              ? { workspaceKey: checkpointOwnerFence.expectedWorkspaceKey }
              : {}),
            sessionKey: checkpointOwnerFence.expectedSessionKey,
            sessionEpoch: checkpointOwnerFence.expectedSessionEpoch,
          }
        : undefined,
    ),
    runtimeV2EmergencyTerminalEnvelopes:
      normalizeRuntimeV2EmergencyTerminalEnvelopeMap(
        snapshot.runtimeV2EmergencyTerminalEnvelopes,
        checkpointOwnerFence
          ? {
              ...(checkpointOwnerFence.expectedWorkspaceKey
                ? {
                    workspaceKey:
                      checkpointOwnerFence.expectedWorkspaceKey,
                  }
                : {}),
              sessionKey: checkpointOwnerFence.expectedSessionKey,
              sessionEpoch: checkpointOwnerFence.expectedSessionEpoch,
            }
          : undefined,
      ),
    subagentClosureReceiptLedger,
    taskFlow: sanitizeTaskBlocksForPersist(snapshot.taskFlow || []),
    agentMessages: sanitizeAgentMessagesForPersist(snapshot.agentMessages || []),
    planArtifacts: sanitizedPlanArtifacts,
    planLifecycle,
    isPlanApproved: snapshot.isPlanApproved === true &&
      planLifecycle.status === "executing" &&
      isPlanLifecycleExecutionAuthorized(planLifecycle),
  } as SessionRuntimeSnapshot;
}

export function normalizeQueuedUserMessage(value: unknown): QueuedUserMessage | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Partial<QueuedUserMessage>;
  const text = String(record.text || "").trim();
  const images = Array.isArray(record.images)
    ? record.images.filter((image): image is string => typeof image === "string" && image.trim().length > 0)
    : [];
  const contextMentions = Array.isArray(record.contextMentions)
    ? record.contextMentions.filter((path): path is string => typeof path === "string" && path.trim().length > 0)
    : [];
  const attachedFiles = Array.isArray(record.attachedFiles)
    ? record.attachedFiles.map((file) => normalizeAttachedFile(file)).filter((file) => file.path || file.sourcePath || file.displayName)
    : [];
  const knowledgeReferences = normalizeKnowledgeReferences(record.knowledgeReferences);
  if (!knowledgeReferences) return null;
  const runtimeIntentCandidate = String(record.runtimeIntentOverride || "").trim();
  const runtimeIntentOverride = [
    "respond", "discuss", "plan", "execute", "analyze", "summarize",
    "report",
  ].includes(runtimeIntentCandidate)
    ? runtimeIntentCandidate as ResolvedRunIntent
    : undefined;
  if (!text && images.length === 0 && contextMentions.length === 0 && attachedFiles.length === 0 && knowledgeReferences.length === 0) return null;
  const hasNetworkRead = Object.prototype.hasOwnProperty.call(record, "networkRead") && record.networkRead !== undefined;
  const networkRead = hasNetworkRead
    ? normalizeNetworkRead(record.networkRead)
    : createDisabledNetworkReadPolicy();
  const networkReadRestoredDisabled = !hasNetworkRead || record.networkReadRestoredDisabled === true;
  const sessionEpoch = typeof record.sessionEpoch === "string" && record.sessionEpoch.trim()
    ? record.sessionEpoch.trim()
    : (typeof record.remoteWeb?.sessionEpoch === "string" && record.remoteWeb.sessionEpoch.trim()
        ? record.remoteWeb.sessionEpoch.trim()
        : undefined);
  return {
    id: typeof record.id === "string" && record.id.trim() ? record.id : `queued-${Date.now()}`,
    ...(typeof record.sessionKey === "string" && record.sessionKey.trim()
      ? { sessionKey: record.sessionKey.trim() }
      : {}),
    ...(sessionEpoch ? { sessionEpoch } : {}),
    ...(typeof record.afterTurnId === "string" && record.afterTurnId.trim()
      ? { afterTurnId: record.afterTurnId.trim() }
      : {}),
    networkRead,
    ...(networkReadRestoredDisabled ? { networkReadRestoredDisabled: true } : {}),
    ...(typeof record.remoteWeb?.sessionEpoch === "string" && record.remoteWeb.sessionEpoch
      ? { remoteWeb: {
          sessionEpoch: record.remoteWeb.sessionEpoch,
          webSearchEnabled: record.remoteWeb.webSearchEnabled === true,
          ...(typeof record.remoteWeb.modelId === "string" ? { modelId: record.remoteWeb.modelId } : {}),
        } }
      : {}),
    text,
    ...(images.length > 0 ? { images } : {}),
    ...(contextMentions.length > 0 ? { contextMentions } : {}),
    ...(attachedFiles.length > 0 ? { attachedFiles } : {}),
    ...(knowledgeReferences.length > 0 ? { knowledgeReferences } : {}),
    ...(runtimeIntentOverride ? { runtimeIntentOverride } : {}),
    ...(isPlanInterviewMode(record.planInterviewMode) ? { planInterviewMode: record.planInterviewMode } : {}),
    createdAt: Number.isFinite(Number(record.createdAt)) ? Number(record.createdAt) : Date.now(),
    status: "queued",
  };
}

export function selectCurrentTurnIngress(state: AppState) {
  const workspaceKey = resolveSessionWorkspaceKey(state.currentWorkspace);
  const sessionId = Number(state.currentSessionId);
  const sessionKey = Number.isSafeInteger(sessionId) && sessionId > 0
    ? resolveSessionRuntimeKey(workspaceKey, sessionId)
    : null;
  const turnId = String(state.currentTurnId || "").trim();
  const ownerSession = sessionKey
    ? (state.sessionsByWorkspace[workspaceKey] || []).find((session) => session.id === sessionId)
    : null;
  const sessionEpoch = String(
    ownerSession?.planLifecycleEpoch ||
    (state.planLifecycle?.sessionKey === sessionKey ? state.planLifecycle.sessionEpoch : "") ||
    "",
  ).trim();
  const expectedOwner = sessionKey && sessionEpoch && turnId
    ? { workspaceKey, sessionKey, sessionEpoch, turnId }
    : null;
  const ownerTurn = turnId
    ? state.conversationTurns.find((turn) => turn.id === turnId)
    : null;
  const currentTurnClosed = isConversationTurnRuntimeClosed(ownerTurn?.runtimeOutcome);
  const runtimeOwnerObserved = !!(
    state.isGenerating ||
    state.agentStatus === "running" ||
    state.agentStatus === "pending_review" ||
    (
      state.activeActionRequest?.status === "pending" &&
      (!sessionKey || state.activeActionRequest.sessionKey === sessionKey) &&
      (!turnId || state.activeActionRequest.turnId === turnId)
    ) ||
    (
      state.harnessRunMarker?.status === "running" &&
      (!sessionKey || state.harnessRunMarker.sessionKey === sessionKey) &&
      (!turnId || state.harnessRunMarker.turnId === turnId)
    )
  );
  return selectTurnIngressAvailability({
    checkpoint: turnId && !currentTurnClosed ? state.turnRuntimeCheckpoints?.[turnId] : null,
    runtimeV2Checkpoint: turnId && !currentTurnClosed ? state.runtimeV2Checkpoints?.[turnId] : null,
    expectedOwner,
    strategy: resolveTurnStrategyFromIntent(ownerTurn?.intent, ownerTurn?.mode),
    runtimeOwnerObserved,
  });
}

const sessionRuntimeKeys = [
  "runtimeEventSchemaVersion",
  "runtimeEvents",
  "harnessRunMarker",
  "activeActionRequest",
  "rulesDraftReview",
  "turnRuntimeCheckpoints",
  "runtimeV2Checkpoints",
  "runtimeV2EmergencyTerminalEnvelopes",
  "subagentClosureReceiptLedger",
  "taskFlow",
  "agentMessages",
  "contextMemoryState",
  "contextMemoryStateByRuntimeKey",
  "providerCompatibilityByRuntimeKey",
  "conversationTurns",
  "currentTurnId",
  "selectedMainModeKey",
  "sessionModeAffinity",

  "planArtifacts",
  "planTasks",
  "planExecutionEvidenceLedger",
  "planExecutionEvidenceCount",
  "planAutoResumeCount",
  "planExecutionProgressSnapshot",
  "planLifecycle",
  "planStage",
  "isPlanApproved",
  "planApprovalChoice",
  "pendingPlanApprovalHandoff",
  "planApprovalExecutionStartedForTurnId",
  "clearedPlanTurnId",
  "showPlanPanel",
  "showDiff",
  "showTerminal",
  "showFilePanel",
  "rightPanelTab",
  "selectedDiffTaskId",
  "transcriptPartial",
  "transcriptLoadedTurns",
  "transcriptTotalTurns",
  "input",
  "contextMentions",
  "attachedFiles",
  "preferredResponseLanguage",
  "lockedComposerIntent",
  "lockedComposerCommand",
  "pendingRunDecision",
  "pendingRunDecisionResolver",
  "fullAccess",
  "autoApproveTools",
  "autoApproveToolScopes",
  "preferSubagents",
  "webSearchEnabled",
  "webSearchProvider",
  "webSearchSelection",
  "currentTurnExecutionConsent",
  "approvedLocalFileReadPaths",
  "approvedShellPermissionRules",
  "readOnlyAutoApproveForSession",
  "queuedUserMessage",
  "activeGuidance",
  "workspaceTurnQueue",
  "workspaceInstructionLedger",
  "normalizedStreamState",
  "currentTurnState",
  "isGenerating",
  "agentStatus",
  "abortController",
  "elapsedTime",
  "pendingReviewResolve",
  "pendingReviewTaskId",
  "pendingToolCall",
  "fileViewerPath",
  "fileViewerContent",
  "fileViewerWindow",
  "fileViewerError",
  "fileViewerLoading",

] as const;

function pickSessionRuntimePatch(source: Partial<SessionRuntimeState> | Record<string, unknown>) {
  const patch: Partial<SessionRuntimeState> = {};
  for (const key of sessionRuntimeKeys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      (patch as Record<string, unknown>)[key] = (source as Record<string, unknown>)[key];
    }
  }
  return patch;
}

function currentSessionIsMember(state: AppState) {
  return !!state.sessionsByWorkspace[resolveSessionWorkspaceKey(state.currentWorkspace)]?.some(
    session => session.id === state.currentSessionId && session.collaborationMember);
}

function isSessionRuntimeActive(state: Pick<AppState, "currentWorkspace" | "currentSessionId">, sessionKey: string | null) {
  return !!sessionKey && resolveSessionRuntimeKey(resolveSessionWorkspaceKey(state.currentWorkspace), state.currentSessionId) === sessionKey;
}

export function resolveActiveSessionPlanLifecycleEpoch(
  state: Pick<AppState, "currentWorkspace" | "currentSessionId" | "sessionsByWorkspace">,
  sessionKey: string | null,
): string | null {
  if (!sessionKey || !isSessionRuntimeActive(state, sessionKey)) return null;
  const scopeKey = resolveSessionWorkspaceKey(state.currentWorkspace);
  const session = (state.sessionsByWorkspace[scopeKey] || []).find(
    (candidate) => candidate.id === state.currentSessionId,
  );
  const epoch = String(session?.planLifecycleEpoch || "").trim();
  return epoch || null;
}

export function createSessionRuntimeFromState(state: Partial<AppState>): SessionRuntimeState {
  const selectedMainModeKey = mapLegacyNexusModeToMainMode(state.selectedMainModeKey);
  const runtimeLaneKey = resolveRuntimeLaneKey(state.config);
  const normalizedContextMemoryLaneMap = normalizeContextMemoryStateByRuntimeKey(state.contextMemoryStateByRuntimeKey);
  const normalizedContextMemoryState = normalizeContextMemoryState(state.contextMemoryState);
  const contextMemoryStateByRuntimeKey = normalizedContextMemoryState
    ? {
        ...normalizedContextMemoryLaneMap,
        ...(normalizedContextMemoryLaneMap[runtimeLaneKey] ? {} : { [runtimeLaneKey]: normalizedContextMemoryState }),
      }
    : normalizedContextMemoryLaneMap;
  const normalizedAutoApproveToolScopes = buildEffectiveSessionAutoApproveScopes(
    state.autoApproveTools === true,
    state.autoApproveToolScopes,
  );
  const planLifecycle = state.planLifecycle || createEmptyPlanLifecycleForSession(
    resolveSessionRuntimeKey(
      resolveSessionWorkspaceKey(state.currentWorkspace),
      state.currentSessionId,
    ),
  );
  const hasBoundPlanLifecycle = planLifecycle.sessionKey !== UNBOUND_PLAN_SESSION_KEY;
  const checkpointWorkspaceKey = state.currentWorkspace !== undefined
    ? resolveSessionWorkspaceKey(state.currentWorkspace)
    : hasBoundPlanLifecycle
      ? resolveWorkspaceKeyFromBoundSessionKey(planLifecycle.sessionKey) || undefined
      : undefined;
  const subagentClosureReceiptLedger = normalizeSubagentClosureReceiptLedger(
    state.subagentClosureReceiptLedger,
    checkpointWorkspaceKey || hasBoundPlanLifecycle
      ? {
          expectedOwner: {
            ...(checkpointWorkspaceKey ? { workspaceKey: checkpointWorkspaceKey } : {}),
            ...(hasBoundPlanLifecycle
              ? {
                  sessionKey: planLifecycle.sessionKey,
                  sessionEpoch: planLifecycle.sessionEpoch,
                }
              : {}),
          },
        }
      : undefined,
  );
  return {
    runtimeEventSchemaVersion: MAIN_THREAD_EVENT_SCHEMA_VERSION,
    runtimeEvents: normalizeRuntimeEvents(state.runtimeEvents),
    harnessRunMarker: normalizeHarnessRunMarker(state.harnessRunMarker),
    activeActionRequest: state.activeActionRequest || null,
    rulesDraftReview: state.rulesDraftReview || null,
    turnRuntimeCheckpoints: normalizeTurnRuntimeCheckpointMap(
      state.turnRuntimeCheckpoints,
      {
        ...(checkpointWorkspaceKey ? { expectedWorkspaceKey: checkpointWorkspaceKey } : {}),
        ...(hasBoundPlanLifecycle
          ? {
              expectedSessionKey: planLifecycle.sessionKey,
              expectedSessionEpoch: planLifecycle.sessionEpoch,
            }
          : {}),
        closureReceiptLedger: subagentClosureReceiptLedger,
      },
    ),
    runtimeV2Checkpoints: serializeRuntimeV2CheckpointMap(
      state.runtimeV2Checkpoints,
      checkpointWorkspaceKey || hasBoundPlanLifecycle
        ? {
            ...(checkpointWorkspaceKey ? { workspaceKey: checkpointWorkspaceKey } : {}),
            ...(hasBoundPlanLifecycle
              ? {
                  sessionKey: planLifecycle.sessionKey,
                  sessionEpoch: planLifecycle.sessionEpoch,
                }
              : {}),
          }
        : undefined,
    ) as RuntimeV2CheckpointMap,
    runtimeV2EmergencyTerminalEnvelopes:
      normalizeRuntimeV2EmergencyTerminalEnvelopeMap(
        state.runtimeV2EmergencyTerminalEnvelopes,
        checkpointWorkspaceKey || hasBoundPlanLifecycle
          ? {
              ...(checkpointWorkspaceKey
                ? { workspaceKey: checkpointWorkspaceKey }
                : {}),
              ...(hasBoundPlanLifecycle
                ? {
                    sessionKey: planLifecycle.sessionKey,
                    sessionEpoch: planLifecycle.sessionEpoch,
                  }
                : {}),
            }
          : undefined,
      ),
    subagentClosureReceiptLedger,
    taskFlow: Array.isArray(state.taskFlow) ? archiveConsumedReplyOptionsFromTaskFlow(state.taskFlow) : [],
    agentMessages: Array.isArray(state.agentMessages) ? state.agentMessages : [],
    contextMemoryState: normalizedContextMemoryState,
    contextMemoryStateByRuntimeKey,
    providerCompatibilityByRuntimeKey: normalizeProviderCompatibilityByRuntimeKey(
      state.providerCompatibilityByRuntimeKey,
    ),
    conversationTurns: Array.isArray(state.conversationTurns) ? state.conversationTurns : [],
    currentTurnId: state.currentTurnId ?? null,
    selectedMainModeKey,
    sessionModeAffinity: resolveSessionModeAffinity(state as SessionModeAffinityLike, selectedMainModeKey),

    planArtifacts: state.planArtifacts || [],
    planTasks: state.planTasks || [],
    planExecutionEvidenceLedger: state.planExecutionEvidenceLedger || [],
    planExecutionEvidenceCount: state.planExecutionEvidenceCount ?? 0,
    planAutoResumeCount: Math.max(0, Number(state.planAutoResumeCount) || 0),
    planExecutionProgressSnapshot: normalizeStoredPlanExecutionProgressSnapshot(state.planExecutionProgressSnapshot),
    planLifecycle,
    planStage: state.planStage ?? "idle",
    isPlanApproved: state.isPlanApproved === true,
    planApprovalChoice: normalizePlanApprovalChoice(state.planApprovalChoice),
    pendingPlanApprovalHandoff: state.pendingPlanApprovalHandoff || null,
    planApprovalExecutionStartedForTurnId:
      typeof state.planApprovalExecutionStartedForTurnId === "string"
        ? state.planApprovalExecutionStartedForTurnId
        : null,
    clearedPlanTurnId: typeof state.clearedPlanTurnId === "string" ? state.clearedPlanTurnId : null,
    showPlanPanel: state.showPlanPanel === true,
    showDiff: state.showDiff === true,
    showTerminal: state.showTerminal === true,
    showFilePanel: state.showFilePanel === true,
    rightPanelTab: normalizeStoredRightPanelTab(state.rightPanelTab),
    selectedDiffTaskId: state.selectedDiffTaskId ?? null,
    transcriptPartial: state.transcriptPartial === true,
    transcriptLoadedTurns: Math.max(0, Number(state.transcriptLoadedTurns) || 0),
    transcriptTotalTurns: Math.max(0, Number(state.transcriptTotalTurns) || 0),
    input: state.input ?? "",
    contextMentions: state.contextMentions || [],
    attachedFiles: Array.isArray(state.attachedFiles)
      ? state.attachedFiles.map((file) => normalizeAttachedFile(file))
      : [],
    preferredResponseLanguage: state.preferredResponseLanguage || "zh",
    lockedComposerIntent: state.lockedComposerIntent ?? null,
    lockedComposerCommand: state.lockedComposerCommand ?? null,
    pendingRunDecision: state.pendingRunDecision ?? null,
    pendingRunDecisionResolver: state.pendingRunDecisionResolver ?? null,
    // Live session authority only. Never include this flag in a durable snapshot.
    fullAccess: state.fullAccess === true && state.autoApproveTools === true,
    autoApproveTools: normalizedAutoApproveToolScopes.length > 0,
    autoApproveToolScopes: normalizedAutoApproveToolScopes,
    preferSubagents: state.preferSubagents === true,
    webSearchEnabled: state.webSearchEnabled === true,
    webSearchProvider: normalizeWebSearchProvider(state.webSearchProvider),
    webSearchSelection: normalizeSessionWebSearchSelection(
      state.webSearchSelection,
      state.webSearchSelection === undefined ? state.webSearchProvider : undefined,
    ),
    currentTurnExecutionConsent: state.currentTurnExecutionConsent || { turnId: null, granted: false },
    approvedLocalFileReadPaths: Array.isArray(state.approvedLocalFileReadPaths)
      ? state.approvedLocalFileReadPaths.filter((path): path is string => typeof path === "string" && path.trim().length > 0)
      : [],
    approvedShellPermissionRules: Array.isArray(state.approvedShellPermissionRules)
      ? state.approvedShellPermissionRules.filter((rule): rule is string => typeof rule === "string" && rule.trim().length > 0)
      : [],
    readOnlyAutoApproveForSession: state.readOnlyAutoApproveForSession === true,
    queuedUserMessage: resolveSubmissionSessionKey(state).startsWith(`${GLOBAL_CHAT_KEY}:`)
      ? normalizeQueuedUserMessage(state.queuedUserMessage)
      : null,
    activeGuidance: normalizeActiveGuidance(state.activeGuidance),
    workspaceTurnQueue: state.workspaceTurnQueue || null,
    workspaceInstructionLedger: Array.isArray(state.workspaceInstructionLedger)
      ? state.workspaceInstructionLedger
      : [],
    normalizedStreamState: state.normalizedStreamState || defaultNormalizedStreamState,
    currentTurnState: state.currentTurnState || createDefaultCurrentTurnState(),
    isGenerating: state.isGenerating === true,
    agentStatus: state.agentStatus || "idle",
    abortController: state.abortController || null,
    elapsedTime: state.elapsedTime ?? 0,
    pendingReviewResolve: state.pendingReviewResolve || null,
    pendingReviewTaskId: state.pendingReviewTaskId ?? null,
    pendingToolCall: state.pendingToolCall ?? null,
    fileViewerPath: state.fileViewerPath || "",
    fileViewerContent: state.fileViewerContent || "",
    fileViewerWindow: state.fileViewerWindow || null,
    fileViewerError: state.fileViewerError || "",
    fileViewerLoading: state.fileViewerLoading === true,

  };
}

function settleCanceledTurnHarnessProjection(
  projectedMarker: HarnessRunMarker,
  sourceMarker: HarnessRunMarker | null,
): HarnessRunMarker | null {
  if (!sourceMarker) return projectedMarker;
  const exactOwner = {
    runId: sourceMarker.runId,
    sessionKey: sourceMarker.sessionKey,
    turnId: sourceMarker.turnId || "",
    instanceId: sourceMarker.instanceId,
    startedAt: sourceMarker.startedAt,
  };
  const latestMarker = readHarnessRunMarker();
  const ownsExactGlobalGeneration = !!latestMarker &&
    latestMarker.runId === exactOwner.runId &&
    latestMarker.sessionKey === exactOwner.sessionKey &&
    latestMarker.turnId === exactOwner.turnId &&
    latestMarker.instanceId === exactOwner.instanceId &&
    latestMarker.startedAt === exactOwner.startedAt;
  if (!ownsExactGlobalGeneration) {
    logStoreEvent("canceled_turn_harness_owner_lost_before_terminal_publish", {
      expected: exactOwner,
      actual: latestMarker
        ? {
            runId: latestMarker.runId,
            sessionKey: latestMarker.sessionKey,
            turnId: latestMarker.turnId,
            instanceId: latestMarker.instanceId,
            startedAt: latestMarker.startedAt,
            status: latestMarker.status,
          }
        : null,
    });
    return null;
  }
  if (
    latestMarker.status !== "running" &&
    latestMarker.status !== "paused" &&
    !matchesHarnessTerminalNotice(latestMarker, projectedMarker)
  ) {
    logStoreEvent("canceled_turn_harness_terminal_conflict", {
      expected: exactOwner,
      existingStatus: latestMarker.status,
      existingReason: latestMarker.closeReason,
      requestedStatus: projectedMarker.status,
      requestedReason: projectedMarker.closeReason,
    });
    return null;
  }
  const settledMarker = settleHarnessRunMarkerIfOwned(projectedMarker, exactOwner);
  if (!settledMarker) {
    logStoreEvent("canceled_turn_harness_persist_degraded", {
      expected: exactOwner,
      requestedStatus: projectedMarker.status,
      requestedReason: projectedMarker.closeReason,
    });
  }
  return settledMarker;
}

function hasTurnTerminalConclusion(
  state: Pick<AppState, "runtimeEvents" | "taskFlow">,
  sessionKey: string,
  turnId: string,
): boolean {
  const hasTerminal = state.runtimeEvents.some((event) =>
    isTerminalTurnEvent(event) &&
    event.threadId === sessionKey &&
    event.turnId === turnId
  );
  const hasVisibleFinal = state.taskFlow.some((block) =>
    block.type === "agent" &&
    block.turnId === turnId &&
    block.visibility === "assistant_final"
  );
  return hasTerminal && hasVisibleFinal;
}

function hasTurnTerminalEvent(
  state: Pick<AppState, "runtimeEvents">,
  sessionKey: string,
  turnId: string,
): boolean {
  return state.runtimeEvents.some((event) =>
    isTerminalTurnEvent(event) &&
    event.threadId === sessionKey &&
    event.turnId === turnId
  );
}

function ensureCanceledTurnVisibleConclusion(input: {
  state: AppState;
  sessionKey: string;
  turnId: string;
  message: string;
  nextTaskId: () => number;
}): AppState {
  const existingFinal = input.state.taskFlow.find((block) =>
    block.type === "agent" &&
    block.turnId === input.turnId &&
    block.visibility === "assistant_final"
  );
  if (existingFinal) return input.state;
  const turn = input.state.conversationTurns.find((candidate) => candidate.id === input.turnId);
  const turnConclusion = [...input.state.runtimeEvents].reverse().find(
    (event): event is Extract<MainThreadEvent, { type: "turn.completed" }> =>
      isTerminalTurnEvent(event) &&
      event.threadId === input.sessionKey &&
      event.turnId === input.turnId,
  );
  const runConclusion = [...input.state.runtimeEvents].reverse().find(
    (event): event is Extract<MainThreadEvent, { type: "run.completed" }> =>
      isRunTerminalEvent(event) &&
      event.threadId === input.sessionKey &&
      event.turnId === input.turnId,
  );
  const resultKind = turn?.runtimeOutcome?.resultKind ||
    turnConclusion?.resultKind ||
    runConclusion?.resultKind ||
    "canceled";
  const usesChinese = /[^\x00-\x7F]/.test(String(turn?.userPrompt || input.message));
  const canonicalMessage = String(turn?.summary || runConclusion?.summary || "").trim() || (
    resultKind === "success"
      ? usesChinese ? "本回合已完成。" : "This turn completed."
      : resultKind === "error"
        ? usesChinese ? "本回合已得出错误结论。" : "This turn concluded with an error."
        : input.message
  );
  const finalBlockId = input.nextTaskId();
  return {
    ...input.state,
    taskFlow: [...input.state.taskFlow, {
      id: finalBlockId,
      turnId: input.turnId,
      type: "agent",
      content: canonicalMessage,
      streaming: false,
      visibility: "assistant_final",
    }],
    conversationTurns: input.state.conversationTurns.map((turn) =>
      turn.id === input.turnId
        ? {
            ...turn,
            status: "done" as const,
            summary: canonicalMessage,
            collapsed: false,
            blockIds: turn.blockIds.includes(finalBlockId)
              ? turn.blockIds
              : [...turn.blockIds, finalBlockId],
          }
        : turn
    ),
  };
}

async function reconcileCanceledTurnWithLatestRuntime(input: {
  getState: () => AppState;
  setState: (
    patchOrUpdater: Partial<AppState> | ((state: AppState) => Partial<AppState>),
  ) => void;
  sessionKey: string;
  scopeKey: string;
  sessionId: number | null;
  turnId: string;
  runId: string | null;
  parentRunId: string | null;
  reason: string;
  message: string;
  controlPlaneFence: CanceledTurnControlPlaneFence;
  nextTaskId: () => number;
  projectQueueAfterCancellation?: (state: AppState) => AppState;
}): Promise<SessionCancellationSettlement> {
  let sessionDeleted = false;
  let targetWasActive = false;
  let projectedRuntime: SessionRuntimeState | null = null;
  let discardedQueueId: string | null = null;
  let ownerTransferred = false;

  input.setState((latest) => {
    const sessionRecord = input.sessionId == null
      ? null
      : (latest.sessionsByWorkspace[input.scopeKey] || []).find(
          (candidate) => candidate.id === input.sessionId,
        ) || null;
    targetWasActive = isSessionRuntimeActive(latest, input.sessionKey);
    if (!sessionRecord) {
      sessionDeleted = true;
      const existingRuntime = latest.runtimeBySessionKey[input.sessionKey];
      discardedQueueId = (
        targetWasActive
          ? latest.queuedUserMessage
          : existingRuntime?.queuedUserMessage
      )?.id || null;
      const runtimeBySessionKey = { ...latest.runtimeBySessionKey };
      delete runtimeBySessionKey[input.sessionKey];
      return {
        runtimeBySessionKey,
        ...(targetWasActive
          ? {
              currentSessionId: null,
              queuedUserMessage: null,
              workspaceTurnQueue: null,
              workspaceInstructionLedger: [],
              transcriptPartial: false,
              transcriptLoadedTurns: 0,
              transcriptTotalTurns: 0,
              input: "",
              contextMentions: [],
              attachedFiles: [],
            }
          : {}),
      };
    }

    const ownerCurrentWorkspace = input.scopeKey === GLOBAL_CHAT_KEY ? "" : input.scopeKey;
    let ownerRuntime = targetWasActive
      ? createSessionRuntimeFromState(latest)
      : latest.runtimeBySessionKey[input.sessionKey];
    if (!ownerRuntime && sessionRecord.runtimeSnapshot) {
      const restoredSnapshot = normalizeSessionRuntimeSnapshot(
        sessionRecord.runtimeSnapshot,
        {

          workspacePath: input.scopeKey,
          expectedSessionKey: input.sessionKey,
          expectedSessionEpoch: sessionRecord.planLifecycleEpoch || null,
        },
      );
      ownerRuntime = createSessionRuntimeFromState({
        ...latest,
        ...restoredSnapshot,
        currentWorkspace: ownerCurrentWorkspace,
        currentSessionId: input.sessionId,
      });
    }
    if (!ownerRuntime) return {};

    const scopedState = (targetWasActive
      ? latest
      : {
          ...latest,
          ...ownerRuntime,
          currentWorkspace: ownerCurrentWorkspace,
          currentSessionId: input.sessionId,
          runtimeEvents: ownerRuntime.runtimeEvents || [],
        }) as AppState;
    const targetAlreadyTerminal = hasTurnTerminalEvent(
      scopedState,
      input.sessionKey,
      input.turnId,
    );
    if (
      !targetAlreadyTerminal &&
      (scopedState.abortController ?? null) !== input.controlPlaneFence.abortController
    ) {
      ownerTransferred = true;
      return {};
    }
    const projection = projectCanceledTurn({
      state: scopedState,
      sessionKey: input.sessionKey,
      turnId: input.turnId,
      runId: input.runId,
      parentRunId: input.parentRunId,
      reason: input.reason,
      message: input.message,
      nextTaskId: input.nextTaskId,
      controlPlaneFence: input.controlPlaneFence,
    });
    if (projection.disposition === "ownership_lost") {
      ownerTransferred = true;
      return {};
    }
    let projectedState = projection.state;
    if (
      projection.disposition === "already_closed" &&
      !hasTurnTerminalConclusion(projectedState, input.sessionKey, input.turnId)
    ) {
      projectedState = ensureCanceledTurnVisibleConclusion({
        state: projectedState,
        sessionKey: input.sessionKey,
        turnId: input.turnId,
        message: input.message,
        nextTaskId: input.nextTaskId,
      });
    }
    if (
      projection.harnessRunMarker &&
      projection.harnessRunMarker !== scopedState.harnessRunMarker
    ) {
      settleCanceledTurnHarnessProjection(
        projection.harnessRunMarker,
        scopedState.harnessRunMarker || null,
      );
    }
    projectedRuntime = createSessionRuntimeFromState(input.projectQueueAfterCancellation?.(projectedState) ?? projectedState);
    return {
      runtimeBySessionKey: {
        ...latest.runtimeBySessionKey,
        [input.sessionKey]: projectedRuntime,
      },
    };
  });

  if (sessionDeleted) {
    logStoreEvent("canceled_turn_reconciliation_session_deleted", {
      sessionKey: input.sessionKey,
      turnId: input.turnId,
      discardedQueueId,
    });
    return {
      sessionKey: input.sessionKey,
      turnId: input.turnId,
      terminalSettled: false,
      disposition: "session_deleted",
      queueDisposition: "discard",
    };
  }
  if (ownerTransferred) {
    logStoreEvent("canceled_turn_reconciliation_owner_transferred", {
      sessionKey: input.sessionKey,
      turnId: input.turnId,
      runId: input.runId,
    });
    return {
      sessionKey: input.sessionKey,
      turnId: input.turnId,
      terminalSettled: false,
      disposition: "owner_transferred",
    };
  }
  if (!projectedRuntime) {
    return {
      sessionKey: input.sessionKey,
      turnId: input.turnId,
      terminalSettled: false,
      disposition: "latest_runtime_missing",
    };
  }
  if (targetWasActive) {
    input.setState(pickSessionRuntimePatch(projectedRuntime));
  }
  const latest = input.getState();
  const latestRuntime = isSessionRuntimeActive(latest, input.sessionKey)
    ? createSessionRuntimeFromState(latest)
    : latest.runtimeBySessionKey[input.sessionKey];
  const terminalSettled = !!latestRuntime && hasTurnTerminalConclusion(
    {
      runtimeEvents: latestRuntime.runtimeEvents || [],
      taskFlow: latestRuntime.taskFlow,
    },
    input.sessionKey,
    input.turnId,
  );
  logStoreEvent("canceled_turn_reconciled_memory_terminal", {
    sessionKey: input.sessionKey,
    turnId: input.turnId,
    terminalSettled,
  });
  return {
    sessionKey: input.sessionKey,
    turnId: input.turnId,
    terminalSettled,
    disposition: terminalSettled
      ? "reconciled_memory_terminal"
      : "memory_terminal_verification_failed",
  };
}

function buildHistoryClearRevokedRuntime(
  runtime: SessionRuntimeState,
  _pauseReason: string,
  now = Date.now(),
  preserveQueuedUserMessage = false,
): SessionRuntimeState {
  const resetLifecycle = reducePlanLifecycle(runtime.planLifecycle, {
    type: "reset",
    expectedVersion: runtime.planLifecycle.version,
    at: now,
  });
  let revokedPlanLifecycle = resetLifecycle.disposition === "rejected"
    ? runtime.planLifecycle
    : resetLifecycle.state;
  const retainedArtifactIdentity = toPlanLifecycleArtifactIdentity(
    buildPlanApprovalIdentity(runtime.planArtifacts || []),
  );
  if (resetLifecycle.disposition !== "rejected" && retainedArtifactIdentity) {
    const discovery = reducePlanLifecycle(revokedPlanLifecycle, {
      type: "hydrate_discovery",
      expectedVersion: revokedPlanLifecycle.version,
      at: now,
      planTurnId: runtime.currentTurnId || runtime.planLifecycle.planTurnId || null,
      artifactIdentity: retainedArtifactIdentity,
    });
    if (discovery.disposition !== "rejected") revokedPlanLifecycle = discovery.state;
  }

  return {
    ...runtime,
    fullAccess: false,
    currentTurnState: createDefaultCurrentTurnState(),
    isGenerating: false,
    agentStatus: "idle",
    abortController: null,
    harnessRunMarker: null,
    pendingRunDecision: null,
    pendingRunDecisionResolver: null,
    pendingReviewResolve: null,
    pendingReviewTaskId: null,
    activeActionRequest: null,
    pendingToolCall: null,
    planLifecycle: revokedPlanLifecycle,
    isPlanApproved: false,
    planApprovalChoice: null,
    planStage: retainedArtifactIdentity ? "plan" : "idle",
    pendingPlanApprovalHandoff: null,
    planApprovalExecutionStartedForTurnId: null,
    queuedUserMessage: preserveQueuedUserMessage ? runtime.queuedUserMessage : null,
    activeGuidance: null,
    currentTurnExecutionConsent: { turnId: null, granted: false },
    normalizedStreamState: defaultNormalizedStreamState,

  };
}

function buildHistoryClearFailedTerminalRuntime(input: {
  runtime: SessionRuntimeState;
  sessionKey: string;
  message: string;
  nextTaskId: () => number;
  now: number;
}): SessionRuntimeState {
  const currentTurnId = input.runtime.currentTurnId;
  const currentTurn = currentTurnId
    ? input.runtime.conversationTurns.find((turn) => turn.id === currentTurnId) || null
    : null;
  const legacyTerminal = !!currentTurn && (
    currentTurn.status === "done" ||
    currentTurn.status === "completed_with_changes" ||
    currentTurn.status === "stopped_no_action" ||
    currentTurn.status === "stopped_no_output" ||
    currentTurn.status === "error"
  );
  if (!currentTurnId || !currentTurn || legacyTerminal || isConversationTurnRuntimeClosed(currentTurn.runtimeOutcome)) {
    return buildHistoryClearRevokedRuntime(input.runtime, input.message, input.now, true);
  }
  const cancelableRuntime: SessionRuntimeState & { runtimeEvents: MainThreadEvent[] } = {
    ...input.runtime,
    runtimeEvents: input.runtime.runtimeEvents || [],
  };
  const projection = projectCanceledTurn<SessionRuntimeState & { runtimeEvents: MainThreadEvent[] }>({
    state: cancelableRuntime,
    sessionKey: input.sessionKey,
    turnId: currentTurnId,
    reason: "workspace_history_clear_failed_runtime_revoked",
    message: input.message,
    nextTaskId: input.nextTaskId,
    nowMs: input.now,
  });
  return buildHistoryClearRevokedRuntime(
    createSessionRuntimeFromState(projection.state),
    input.message,
    input.now,
    true,
  );
}

function getClosedSessionPanelPatch(): Partial<AppState> {
  return {
    showPlanPanel: false,
    showDiff: false,
    showTerminal: false,
    showFilePanel: false,
    rightPanelTab: "plan",
    selectedDiffTaskId: null,
    fileViewerPath: "",
    fileViewerContent: "",
    fileViewerWindow: null,
    fileViewerError: "",
    fileViewerLoading: false,
  };
}

function getSessionRuntimeUiPatch(
  runtime: SessionRuntimeState,
  options: { resetPanels?: boolean; requireTranscript?: boolean } = {},
  projectHistory = createTerminalCredentialProjection(runtime),
): Partial<AppState> {
  // Restore may itself have created terminal blocks or rebuilt a queue page.
  // Advance the allocator from the published runtime, including hidden receipts.
  syncTaskIdCounterFromBlocks(runtime.taskFlow);
  for (const { receipt } of runtime.workspaceInstructionLedger || []) {
    if (Number.isSafeInteger(receipt?.userBlockId)) taskIdCounter = Math.max(taskIdCounter, receipt.userBlockId);
  }
  const normalizedRuntime = {
    ...runtime,
    lockedComposerCommand: runtime.lockedComposerIntent === "plan" && runtime.lockedComposerCommand?.mode === "collaborate"
      ? null : runtime.lockedComposerCommand ?? null,
    taskFlow: projectHistory(archiveConsumedReplyOptionsFromTaskFlow(runtime.taskFlow || [])),
    conversationTurns: projectHistory(runtime.conversationTurns),
    agentMessages: projectHistory(runtime.agentMessages),
  };
  return options.resetPanels
    ? { ...normalizedRuntime, ...getClosedSessionPanelPatch() }
    : { ...normalizedRuntime };
}

export function buildRestoredSessionRuntimePatch(input: {
  snapshot: Partial<SessionRuntimeSnapshot> | null | undefined;
  fallbackState: Partial<AppState>;
  workspacePath?: string | null;
  expectedSessionKey?: string | null;
  expectedSessionEpoch?: string | null;
  taskFlow?: TaskBlock[];
  conversationTurns?: ConversationTurn[];
  currentTurnId?: string | null;
  resetPanels?: boolean;
}): Partial<AppState> {
  const mergedSnapshot = input.snapshot
    ? {
        ...input.snapshot,
        ...(input.taskFlow ? { taskFlow: input.taskFlow } : {}),
        ...(input.conversationTurns ? { conversationTurns: input.conversationTurns } : {}),
        ...(input.currentTurnId !== undefined ? { currentTurnId: input.currentTurnId } : {}),
      }
    : input.snapshot;
  const normalized = normalizeSessionRuntimeSnapshot(mergedSnapshot, {

    coldRestore: true,
    workspacePath: input.workspacePath ?? input.fallbackState.currentWorkspace,
    expectedSessionKey: input.expectedSessionKey,
    expectedSessionEpoch: input.expectedSessionEpoch,
    language: input.fallbackState.config?.language === "en" ? "en" : "zh",
  });
  if (!normalized) return {};
  let taskFlow = normalized.taskFlow || [];
  // Re-derive display outcomes from the owner-fenced canonical ledger,
  // including rows persisted by older versions as attempted failures.
  for (const persisted of Object.values(normalized.runtimeV2Checkpoints || {})) {
    const checkpoint = normalizeRuntimeV2Checkpoint(persisted);
    if (checkpoint) taskFlow = reconcileRuntimeV2TimelineBlocks(
      taskFlow, checkpoint.aggregate, checkpoint.updatedAt,
      input.fallbackState.config?.language === "en" ? "en" : "zh",
    );
  }
  const conversationTurns = normalized.conversationTurns || [];
  const restoredReviewTurnId = normalized.activeActionRequest?.kind === "plan_review"
    ? normalized.activeActionRequest.turnId
    : null;
  const restoredReviewCheckpoint = restoredReviewTurnId
    ? normalized.turnRuntimeCheckpoints?.[restoredReviewTurnId]
    : null;
  const restoredV2Review = restoredReviewTurnId
    ? normalizeRuntimeV2Checkpoint(normalized.runtimeV2Checkpoints?.[restoredReviewTurnId])?.aggregate.planReviewCommit
    : null;
  const restoredAgentStatus: AgentStatus =
    restoredV2Review || (restoredReviewCheckpoint?.canonical.planReviewStatus === "pending" &&
    restoredReviewCheckpoint.canonical.run?.status === "paused" &&
    restoredReviewCheckpoint.canonical.run.pause?.subject === "plan")
      ? "pending_review"
      : "idle";
  const parsedExpectedOwner = parseSessionRuntimeKey(input.expectedSessionKey);
  const activeLifecycle = input.fallbackState.planLifecycle;
  const cachedRuntime = input.expectedSessionKey
    ? input.fallbackState.runtimeBySessionKey?.[input.expectedSessionKey]
    : null;
  const composerDraftOwner = input.expectedSessionKey && input.expectedSessionEpoch &&
    activeLifecycle?.sessionKey === input.expectedSessionKey &&
    activeLifecycle?.sessionEpoch === input.expectedSessionEpoch
    ? input.fallbackState
    : cachedRuntime?.planLifecycle?.sessionKey === input.expectedSessionKey &&
      cachedRuntime?.planLifecycle?.sessionEpoch === input.expectedSessionEpoch
      ? cachedRuntime
      : null;
  const runtime = createSessionRuntimeFromState({
    ...input.fallbackState,
    ...normalized,
    ...(input.workspacePath !== undefined
      ? {
          currentWorkspace:
            !input.workspacePath || input.workspacePath === GLOBAL_CHAT_KEY
              ? ""
              : input.workspacePath,
        }
      : {}),
    ...(parsedExpectedOwner ? { currentSessionId: parsedExpectedOwner.sessionId } : {}),
    taskFlow,
    conversationTurns,
    currentTurnId: normalized.currentTurnId ?? null,
    currentTurnState: createDefaultCurrentTurnState(),
    // Process-local execution authority is never restored. An exact typed Plan
    // review is presentation state, however, and must remain visible/approvable.
    agentStatus: restoredAgentStatus,
    isGenerating: false,
    abortController: null,
    pendingReviewResolve: null,
    pendingReviewTaskId: null,
    pendingToolCall: null,
    pendingPlanApprovalHandoff: null,
    // Guidance is a process-local one-shot Run input. It never survives a
    // cold restore, even when its serialized identity remains well formed.
    activeGuidance: null,
    fullAccess: false,
    readOnlyAutoApproveForSession: false,
    lockedComposerIntent: sanitizeHydratedLockedComposerIntent(
      input.fallbackState.lockedComposerIntent,
    ) as MainIntentShortcut | null,
    lockedComposerCommand: composerDraftOwner?.lockedComposerCommand ?? null,
  });
  return getSessionRuntimeUiPatch(runtime, {
    resetPanels: input.resetPanels === true,
  }, createTerminalCredentialProjection(mergedSnapshot));
}

function hasSessionRuntimeTranscript(runtime: Partial<SessionRuntimeState> | null | undefined): boolean {
  if (!runtime) return false;
  const agentMessages = Array.isArray(runtime.agentMessages) ? runtime.agentMessages : [];
  return (
    (Array.isArray(runtime.taskFlow) && runtime.taskFlow.length > 0) ||
    (Array.isArray(runtime.conversationTurns) && runtime.conversationTurns.length > 0) ||
    agentMessages.some((message: AgentMessage) => {
      const role = String(message?.role || "").trim();
      const content = String(message?.content || "").trim();
      return role !== "system" && content.length > 0;
    })
  );
}

function normalizeSessionsByWorkspace(
  sessionsByWorkspace: Record<string, Session[]> | undefined,
): Record<string, Session[]> {
  if (!sessionsByWorkspace) return {};
  const normalizedEntries = new Map<string, Session[]>();

  Object.entries(sessionsByWorkspace).forEach(([workspace, sessions]) => {
    const scopeKey = resolveSessionWorkspaceKey(workspace);
    const normalizedSessions = (sessions || []).map((session) => {
      const planLifecycleEpoch = String(session.planLifecycleEpoch || "").trim() ||
        createPlanLifecycleSessionEpoch(Number(session.id) || Date.now());
      return {
        ...session,
        planLifecycleEpoch,
        sessionModeAffinity: resolveSessionModeAffinity(session as SessionModeAffinityLike, "main_mode"),
        messages: sanitizeTaskBlocksForPersist(session.messages || []),
        runtimeSnapshot: normalizeSessionRuntimeSnapshot(session.runtimeSnapshot, {

          coldRestore: true,
          workspacePath: scopeKey,
          expectedSessionKey: resolveSessionRuntimeKey(scopeKey, session.id),
          expectedSessionEpoch: planLifecycleEpoch,
        }),
      };
    });
    const existing = normalizedEntries.get(scopeKey) || [];
    normalizedEntries.set(scopeKey, [...existing, ...normalizedSessions]);
  });

  return Object.fromEntries(normalizedEntries.entries());
}

// ── Task ID counter ───────────────────────────────────────────────────

let taskIdCounter = 100; // Start high to avoid collision with mock data

export function syncTaskIdCounterFromBlocks(blocks: TaskBlock[]): void {
  const maxId = blocks.reduce((highest, block) => Math.max(highest, Number(block.id) || 0), 0);
  taskIdCounter = Math.max(taskIdCounter, maxId, 100);
}

// A live admission can conclude before a workflow starts. Reserve IDs already
// issued to live producers, then publish the IDs allocated by the deterministic
// restore path before the next FIFO admission can run.
function concludeLiveWorkspaceInstructionEntry(
  input: Omit<Parameters<typeof concludeWorkspaceInstructionEntry>[0], "reservedTaskBlockIds">,
  queue: WorkspaceTurnQueueState,
) {
  const conclusion = concludeWorkspaceInstructionEntry({
    ...input,
    reservedTaskBlockIds: [taskIdCounter, ...queue.entries.map(entry => entry.receipt.userBlockId)],
  });
  syncTaskIdCounterFromBlocks(conclusion.taskFlow);
  return conclusion;
}

// ── Workspace Tree Cache ──────────────────────────────────────────────

let workspaceTreeCache: string = "";
let workspaceTreeCacheKey: string = "";
let workspaceTreeCacheVersion = -1;
const scheduledWorkspaceClearSubmissionReplays = new Set<string>();
const workspaceClearSubmissionReplayAttempts = new Map<string, {
  workspaceKey: string;
  attempt: number;
}>();
const workspaceClearSubmissionReplayNotReady = new Set<string>();
const workspaceClearSubmissionReplayReadySessionKeys = new Map<string, string | null>();
const workspaceClearTransactions = new Map<string, Promise<void>>();
const planFileCleanupTransactions = new Map<string, ReturnType<AppState["deletePersistedPlanFiles"]>>();
const invalidatedWorkspaceClearTransactions = new WeakSet<Promise<void>>();
const WORKSPACE_CLEAR_SUBMISSION_MAX_AUTO_REPLAYS = 3;
let planDiffRevertResetGeneration = 0;
let planDiffRevertOperationCounter = 0;

export function planFileReferencesForSession(state: Pick<SessionRuntimeState, "conversationTurns" | "runtimeV2Checkpoints" | "activeActionRequest">, sessionKey: string, sessionEpoch: string) {
  const refs = new Map<string, PlanDocumentRef>();
  const add = (value: unknown) => {
    const ref = normalizePlanDocumentRef(value);
    if (ref?.kind === "plan" && ref.owner.sessionKey === sessionKey && ref.owner.sessionEpoch === sessionEpoch) {
      refs.set(planFileRevisionKey(ref), ref);
    }
  };
  for (const turn of state.conversationTurns) add(turn.planDocument);
  for (const checkpoint of Object.values(state.runtimeV2Checkpoints || {})) {
    const aggregate = normalizeRuntimeV2Checkpoint(checkpoint)?.aggregate;
    if (!aggregate) continue;
    add(aggregate.planReviewCommit?.artifact.documentRef);
    add(aggregate.planContinuation?.source.documentRef);
  }
  if (state.activeActionRequest?.kind === "plan_review") add(state.activeActionRequest.documentRef);
  return [...refs.values()];
}

function discardWorkspaceClearSubmissionReplayState(workspaceKeyInput: string): void {
  const workspaceKey = resolveSessionWorkspaceKey(workspaceKeyInput);
  scheduledWorkspaceClearSubmissionReplays.delete(workspaceKey);
  workspaceClearSubmissionReplayNotReady.delete(workspaceKey);
  workspaceClearSubmissionReplayReadySessionKeys.delete(workspaceKey);
  for (const [submissionId, entry] of workspaceClearSubmissionReplayAttempts) {
    if (entry.workspaceKey === workspaceKey) {
      workspaceClearSubmissionReplayAttempts.delete(submissionId);
    }
  }
}

function invalidateWorkspaceClearTransaction(workspaceKeyInput: string): void {
  const workspaceKey = resolveSessionWorkspaceKey(workspaceKeyInput);
  const transaction = workspaceClearTransactions.get(workspaceKey);
  if (!transaction) return;
  invalidatedWorkspaceClearTransactions.add(transaction);
  if (workspaceClearTransactions.get(workspaceKey) === transaction) {
    workspaceClearTransactions.delete(workspaceKey);
  }
}

function scheduleWorkspaceClearSubmissionReplay(workspaceKeyInput: string): void {
  const workspaceKey = resolveSessionWorkspaceKey(workspaceKeyInput);
  if (scheduledWorkspaceClearSubmissionReplays.has(workspaceKey)) return;
  scheduledWorkspaceClearSubmissionReplays.add(workspaceKey);
  setTimeout(async () => {
    scheduledWorkspaceClearSubmissionReplays.delete(workspaceKey);
    if (workspaceClearSubmissionReplayNotReady.has(workspaceKey)) return;
    const latest = useAppStore.getState();
    if (resolveSessionWorkspaceKey(latest.currentWorkspace) !== workspaceKey) return;
    const activeSessionKey = resolveSessionRuntimeKey(workspaceKey, latest.currentSessionId);
    if (
      !workspaceClearSubmissionReplayReadySessionKeys.has(workspaceKey) ||
      workspaceClearSubmissionReplayReadySessionKeys.get(workspaceKey) !== activeSessionKey
    ) {
      return;
    }
    const queued = peekSettledWorkspaceClearSubmission(workspaceKey);
    if (
      queued?.outcome === "preserved" &&
      queued.targetSessionKey &&
      queued.targetSessionKey === activeSessionKey &&
      latest.runtimeBySessionKey[queued.targetSessionKey]
    ) {
      // A Session activation may begin an async disk restore in App.tsx. The
      // clear failure path already owns a complete terminal in-memory runtime;
      // publish that exact snapshot before replay instead of racing disk I/O.
      latest.restoreRuntimeForSession(queued.targetSessionKey, {
        resetPanels: true,
      });
    }
    const pending = takeSettledWorkspaceClearSubmission({
      workspaceKey,
      activeSessionKey,
    });
    if (!pending) return;
    let started = false;
    try {
      started = await pending.replay(pending.outcome) === true;
    } catch (error) {
      logStoreEvent("workspace_clear_submission_replay_failed", {
        workspaceKey,
        submissionId: pending.id,
        outcome: pending.outcome,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (!started) {
      const attempt = (workspaceClearSubmissionReplayAttempts.get(pending.id)?.attempt || 0) + 1;
      if (attempt >= WORKSPACE_CLEAR_SUBMISSION_MAX_AUTO_REPLAYS) {
        workspaceClearSubmissionReplayAttempts.delete(pending.id);
        try {
          pending.onDiscard?.("replay_failed");
        } catch {
          // The head is already removed. A diagnostic callback must not block
          // later user instructions from reaching their own conclusion.
        }
        logStoreEvent("workspace_clear_submission_replay_exhausted", {
          workspaceKey,
          submissionId: pending.id,
          outcome: pending.outcome,
          attempt,
          maxAutoReplays: WORKSPACE_CLEAR_SUBMISSION_MAX_AUTO_REPLAYS,
          disposition: "discarded_after_visible_failure",
        });
        const exhaustedState = useAppStore.getState();
        if (resolveSessionWorkspaceKey(exhaustedState.currentWorkspace) === workspaceKey) {
          workspaceClearSubmissionReplayReadySessionKeys.set(
            workspaceKey,
            resolveSessionRuntimeKey(workspaceKey, exhaustedState.currentSessionId),
          );
        }
        if (peekSettledWorkspaceClearSubmission(workspaceKey)) {
          scheduleWorkspaceClearSubmissionReplay(workspaceKey);
        }
        return;
      }
      const retained = restoreSettledWorkspaceClearSubmission(pending);
      if (retained) {
        workspaceClearSubmissionReplayAttempts.set(pending.id, { workspaceKey, attempt });
      }
      else workspaceClearSubmissionReplayAttempts.delete(pending.id);
      logStoreEvent("workspace_clear_submission_replay_retained", {
        workspaceKey,
        submissionId: pending.id,
        outcome: pending.outcome,
        retained,
        attempt,
        maxAutoReplays: WORKSPACE_CLEAR_SUBMISSION_MAX_AUTO_REPLAYS,
      });
      if (retained) {
        setTimeout(
          () => scheduleWorkspaceClearSubmissionReplay(workspaceKey),
          attempt * 75,
        );
      }
      return;
    }
    workspaceClearSubmissionReplayAttempts.delete(pending.id);
    logStoreEvent("workspace_clear_submission_replayed", {
      workspaceKey,
      submissionId: pending.id,
      outcome: pending.outcome,
      targetSessionKey: pending.targetSessionKey,
    });
    const replayedState = useAppStore.getState();
    if (resolveSessionWorkspaceKey(replayedState.currentWorkspace) === workspaceKey) {
      // The first cleared replay can create the replacement Session. Carry the
      // already-published drain lease onto that exact Session so later FIFO
      // entries do not stall behind the obsolete pre-replay null owner.
      workspaceClearSubmissionReplayReadySessionKeys.set(
        workspaceKey,
        resolveSessionRuntimeKey(workspaceKey, replayedState.currentSessionId),
      );
    }
    // Advance only after the exact head reports successful acceptance. A
    // failed head is restored above and therefore always blocks later items.
    if (peekSettledWorkspaceClearSubmission(workspaceKey)) {
      scheduleWorkspaceClearSubmissionReplay(workspaceKey);
    }
  }, 0);
}

function invalidateWorkspaceTreeCache(): void {
  workspaceTreeCache = "";
  workspaceTreeCacheKey = "";
  workspaceTreeCacheVersion = -1;
}

async function getWorkspaceTree(workspace: string): Promise<string> {
  if (!workspace) return "";
  const workspaceContentVersion = useAppStore.getState?.().workspaceContentVersion ?? 0;
  if (
    workspaceTreeCacheKey === workspace &&
    workspaceTreeCache &&
    workspaceTreeCacheVersion === workspaceContentVersion
  ) {
    return workspaceTreeCache;
  }

  try {
    // IPC is an untrusted boundary at runtime even when the TypeScript side
    // declares a string. The adapter degrades malformed/null responses to an
    // empty discovery snapshot instead of aborting Plan execution admission.
    workspaceTreeCache = await getProjectSkeleton(3, workspace);
    workspaceTreeCacheKey = workspace;
    workspaceTreeCacheVersion = workspaceContentVersion;
    return workspaceTreeCache;
  } catch {
    return "";
  }
}

function getLastTurnToolSummary(turnId: string, taskFlow: TaskBlock[]): string {
  for (let index = taskFlow.length - 1; index >= 0; index--) {
    const block = taskFlow[index];
    if (block.turnId !== turnId || block.type !== "tool") continue;
    return `${block.toolName}${block.target ? ` ${block.target}` : ""} (${block.toolStatus})`;
  }
  return "";
}

function getLastVisibleTurnAgentSummary(turnId: string, taskFlow: TaskBlock[]): string {
  for (let index = taskFlow.length - 1; index >= 0; index--) {
    const block = taskFlow[index];
    if (
      block.turnId !== turnId ||
      block.type !== "agent" ||
      block.hiddenProcess ||
      block.visibility !== "assistant_final"
    ) continue;
    const summary = summarizeAssistantText(block.content || "");
    if (summary) return summary;
  }
  for (let index = taskFlow.length - 1; index >= 0; index--) {
    const block = taskFlow[index];
    if (block.turnId !== turnId || block.type !== "agent" || block.hiddenProcess) continue;
    const summary = summarizeAssistantText(block.content || "");
    if (summary) return summary;
  }
  return "";
}

export function compactCompletedTurnAgentMessages(params: {
  agentMessages: AgentMessage[];
  turnStartIndex: number;
  turnSummary: string;
  turnBlocks: TaskBlock[];
  durableContext?: DurableTurnContext | null;
  language: "zh" | "en";
}): AgentMessage[] {
  if (!Array.isArray(params.agentMessages) || params.agentMessages.length === 0) {
    return params.agentMessages;
  }
  if (params.turnStartIndex < 0 || params.turnStartIndex >= params.agentMessages.length) {
    return params.agentMessages;
  }

  const canonicalTurnMessages = buildCanonicalCompletedTurnMessages({
    turnBlocks: params.turnBlocks,
    fallbackAssistantText: params.turnSummary,
  });
  if (canonicalTurnMessages.length === 0) return params.agentMessages;
  const canonicalUserTexts = canonicalTurnMessages
    .filter((message) => message.role === "user")
    .map((message) => message.content);
  const effectiveTurnStartIndex = findCanonicalTurnStartMessageIndex({
    messages: params.agentMessages,
    canonicalUserTexts,
    fallbackStartIndex: params.turnStartIndex,
  });
  const durableSummary = serializeDurableTurnContextForModel(params.durableContext);

  return [
    ...params.agentMessages.slice(0, effectiveTurnStartIndex),
    ...canonicalTurnMessages,
    ...(durableSummary ? [{ role: "system" as const, content: durableSummary }] : []),
  ];
}

// region: 回合标题语义同步

interface SemanticTurnMetadata {
  title: string;
  summary: string;
}

function normalizeSemanticTurnMetadata(
  raw: unknown,
  fallback: {
    input: string;
    intent: ResolvedRunIntent;
    language: "zh" | "en";
    contextSignals?: TurnInputContextSignals;
  },
): SemanticTurnMetadata {
  const candidate = raw && typeof raw === "object" ? raw as Partial<SemanticTurnMetadata> : {};
  const fallbackTitle = buildLocalTurnTitle(
    fallback.input,
    fallback.intent,
    fallback.language,
    normalizeTurnInputContextSignals(fallback.contextSignals),
  );
  const candidateTitle = typeof candidate.title === "string" ? candidate.title : "";
  const titleSource =
    candidateTitle &&
    !looksLikeReasoningLeakTitle(candidateTitle) &&
    !isGenericConversationTitle(candidateTitle)
      ? candidateTitle
      : fallbackTitle;
  const title = normalizeConversationDisplayTitle(
    titleSource,
    fallback.language === "en" ? 48 : 32,
    fallbackTitle || (fallback.language === "en" ? "New task" : "新的任务"),
  );
  const summary = normalizeIntentSummary(typeof candidate.summary === "string" ? candidate.summary : "");
  return {
    title,
    summary: summary
      ? (summary.length <= 72 ? summary : `${summary.slice(0, 72).trim()}...`)
      : buildRunIntentSummary(fallback),
  };
}

// endregion

// ── Safe JSON Serialization ──────────────────────────────────────────
// Prevents Error 13 crashes when state contains non-serializable values
// (e.g., React elements, functions, circular references).

const MAX_PERSISTED_CONTEXT_COMPRESSION_CHARS = 2400;

function trimPersistedContextCompression(value: unknown): string | undefined {
  const text = String(value ?? "").trim();
  if (!text) return undefined;
  return text.length <= MAX_PERSISTED_CONTEXT_COMPRESSION_CHARS
    ? text
    : `${text.slice(0, MAX_PERSISTED_CONTEXT_COMPRESSION_CHARS).trim()}…`;
}

function persistedTurnPhase(block: TaskBlock): {
  turnPhase?: TurnRuntimePhase;
  audience?: "user" | "internal";
} {
  const turnPhase = normalizeTurnRuntimePhase(block.turnPhase);
  return {
    ...(turnPhase ? { turnPhase } : {}),
    ...(block.audience === "internal" || block.audience === "user"
      ? { audience: block.audience }
      : {}),
  };
}

export function sanitizeTaskBlocksForPersist(blocks: TaskBlock[]): TaskBlock[] {
  return blocks.map((b) => {
    switch (b.type) {
      case "user":
        // Strip large image data URLs from persisted state (only keep metadata)
        const contextItems = sanitizeUserContextItemsForPersist(b.contextItems);
        const runtimeGuidanceId = String(b.runtimeGuidance?.id || "").trim();
        return {
          id: b.id,
          turnId: b.turnId,
          ...persistedTurnPhase(b),
          type: "user" as const,
          content: String(b.content),
          ...(contextItems ? { contextItems } : {}),
          ...(runtimeGuidanceId ? { runtimeGuidance: { id: runtimeGuidanceId } } : {}),
        };
      case "agent":
        // Remove streaming flag (transient UI state) — keep content (string)
        const publicProgress = b.publicProgress &&
          b.publicProgress.schemaVersion === 1 &&
          (b.publicProgress.kind === "assistant_commentary" || b.publicProgress.kind === "capsule_activity") &&
          b.publicProgress.source === "model_visible_content" &&
          String(b.publicProgress.sessionKey || "").trim() &&
          String(b.publicProgress.turnId || "").trim() &&
          String(b.publicProgress.displayTurnId || "").trim() &&
          String(b.publicProgress.runId || "").trim()
            ? {
                schemaVersion: 1 as const,
                kind: b.publicProgress.kind,
                source: "model_visible_content" as const,
                sessionKey: String(b.publicProgress.sessionKey).trim(),
                turnId: String(b.publicProgress.turnId).trim(),
                displayTurnId: String(b.publicProgress.displayTurnId).trim(),
                runId: String(b.publicProgress.runId).trim(),
                parentRunId: String(b.publicProgress.parentRunId || "").trim() || null,
                createdAt: Math.max(0, Number(b.publicProgress.createdAt) || 0),
              }
            : null;
        return {
          id: b.id,
          turnId: b.turnId,
          ...persistedTurnPhase(b),
          type: "agent" as const,
          content: stripVisualObservationProtocolComments(String(b.content)),
          ...(b.hiddenProcess ? { hiddenProcess: true } : {}),
          ...(b.visibility ? { visibility: b.visibility } : {}),
          ...(b.runtimeProjectionKey ? { runtimeProjectionKey: b.runtimeProjectionKey } : {}),
          ...(publicProgress ? { publicProgress } : {}),
          ...(b.archivedAfterChoice ? { archivedAfterChoice: true } : {}),
          ...(b.archivedProposal ? { archivedProposal: true } : {}),
          ...(b.selectedOption ? { selectedOption: String(b.selectedOption) } : {}),
          ...(b.choiceRequest?.status === "pending" && b.choiceRequest.requestId && b.choiceRequest.runId
            ? {
                choiceRequest: {
                  sessionKey: String(b.choiceRequest.sessionKey || ""),
                  turnId: String(b.choiceRequest.turnId || b.turnId || ""),
                  runId: String(b.choiceRequest.runId),
                  requestId: String(b.choiceRequest.requestId),
                  parentRunId: b.choiceRequest.parentRunId || null,
                  optionValues: Array.isArray(b.choiceRequest.optionValues)
                    ? b.choiceRequest.optionValues.map((value) => String(value)).filter(Boolean)
                    : [],
                  allowCustomReply: b.choiceRequest.allowCustomReply === true,
                  status: "pending" as const,
                },
              }
            : {}),
          ...(b.options && b.options.length > 0
            ? {
                options: b.options.map((option) => ({
                  label: String(option.label),
                  value: String(option.value),
                  ...(option.action ? { action: option.action } : {}),
                  ...(option.source ? { source: option.source } : {}),
                })),
              }
            : {}),
        };

      case "progress": {
        const progress = normalizeProgressNarration(b);
        return {
          id: b.id,
          turnId: b.turnId,
          ...persistedTurnPhase(b),
          type: "progress" as const,
          ...progress,
          ...(b.toolCallId ? { toolCallId: String(b.toolCallId) } : {}),
          ...(Array.isArray(b.toolCallIds) && b.toolCallIds.length > 0
            ? { toolCallIds: b.toolCallIds.map((id) => String(id)).filter(Boolean).slice(0, 12) }
            : {}),
          ...(b.toolName ? { toolName: String(b.toolName) } : {}),
          ...(b.target ? { target: String(b.target) } : {}),
          ...(b.runId ? { runId: String(b.runId) } : {}),
          ...(b.parentRunId != null ? { parentRunId: String(b.parentRunId) } : {}),
          ...(b.dedupeKey ? { dedupeKey: String(b.dedupeKey).slice(0, 220) } : {}),
          ...(b.phaseReason ? { phaseReason: String(b.phaseReason).slice(0, 240) } : {}),
          ...(b.iteration != null ? { iteration: Math.max(0, Number(b.iteration) || 0) } : {}),
          ...(b.qualityRejectCount != null
            ? { qualityRejectCount: Math.max(0, Number(b.qualityRejectCount) || 0) }
            : {}),
          ...(b.elapsedMs != null ? { elapsedMs: Math.max(0, Number(b.elapsedMs) || 0) } : {}),
          ...(b.createdAt != null ? { createdAt: Math.max(0, Number(b.createdAt) || 0) } : {}),
          ...(b.updatedAt != null ? { updatedAt: Math.max(0, Number(b.updatedAt) || 0) } : {}),
        };
      }
      case "thought":
        return {
          id: b.id,
          turnId: b.turnId,
          ...persistedTurnPhase(b),
          type: "thought" as const,
          // Hidden reasoning text is active-run state, not durable conversation
          // context. Persist only auditable size/duration metrics.
          content: "",
          originalChars: Math.max(Number(b.originalChars) || 0, String(b.content || "").length),
          ...(b.duration != null ? { duration: Number(b.duration) || 0 } : {}),
        };
      case "tool":
        return {
          id: b.id, turnId: b.turnId, ...persistedTurnPhase(b), type: "tool" as const,
          toolName: String(b.toolName), target: String(b.target),
          ...(b.executionName ? { executionName: String(b.executionName) } : {}),
          status: String(b.status),
          toolStatus: b.toolStatus,
          ...(b.toolCallId ? { toolCallId: String(b.toolCallId) } : {}),
          ...(b.runId ? { runId: String(b.runId) } : {}),
          ...(b.parentRunId != null
            ? { parentRunId: String(b.parentRunId) }
            : {}),
          ...(b.dedupeKey
            ? { dedupeKey: String(b.dedupeKey).slice(0, 220) }
            : {}),
          ...(b.message ? { message: String(b.message) } : {}),
          ...(b.intentSummary ? { intentSummary: String(b.intentSummary).slice(0, 160) } : {}),
          ...(b.why ? { why: String(b.why).slice(0, 240) } : {}),
          ...(b.evidence ? { evidence: String(b.evidence).slice(0, 240) } : {}),
          ...(b.observationSummary ? { observationSummary: String(b.observationSummary).slice(0, 240) } : {}),
          ...(b.qualityGateReason ? { qualityGateReason: String(b.qualityGateReason).slice(0, 180) } : {}),
          ...(b.planRecoveryReason ? { planRecoveryReason: String(b.planRecoveryReason).slice(0, 180) } : {}),
          ...(b.shellPermissionDecision ? { shellPermissionDecision: b.shellPermissionDecision } : {}),
          ...(b.diff
            ? {
                diff: {
                  old: String(b.diff.old),
                  new: String(b.diff.new),
                  path: b.diff.path ? String(b.diff.path) : undefined,
                  ...(typeof b.diff.existed === "boolean" ? { existed: b.diff.existed } : {}),
                  ...(typeof b.diff.fullFile === "boolean" ? { fullFile: b.diff.fullFile } : {}),
                },
              }
            : {}),
          ...(b.workspaceEffect === "verified" || b.workspaceEffect === "partial"
            ? { workspaceEffect: b.workspaceEffect }
            : {}),
          ...(b.revertStatus ? { revertStatus: b.revertStatus } : {}),
          ...(b.revertMessage ? { revertMessage: String(b.revertMessage) } : {}),
        };
      case "system": {
        const isValidationVisual = isValidationVisualSystemBlock(b);
        const image = isValidationVisual ? sanitizeValidationVisualImageForPersist(b.image) : undefined;
        const validationVisual = isValidationVisual ? sanitizeValidationVisualForPersist(b.validationVisual) : undefined;
        return {
          id: b.id,
          turnId: b.turnId,
          ...persistedTurnPhase(b),
          type: "system" as const,
          content: String(b.content),
          ...(b.icon ? { icon: String(b.icon) } : {}),
          ...(b.variant ? { variant: b.variant } : {}),
          ...(image ? { image } : {}),
          ...(validationVisual ? { validationVisual } : {}),
          ...(b.planExecutionProgress
            ? { planExecutionProgress: normalizeStoredPlanExecutionProgressSnapshot(b.planExecutionProgress) || undefined }
            : {}),
          ...(b.contextCompression
            ? (() => {
                const compressedContext = trimPersistedContextCompression(b.contextCompression?.compressedContext);
                return {
                  contextCompression: {
                    reason: b.contextCompression.reason,
                    droppedCount: Number(b.contextCompression.droppedCount) || 0,
                    tokenCountBefore: Number(b.contextCompression.tokenCountBefore) || 0,
                    tokenCountAfter: Number(b.contextCompression.tokenCountAfter) || 0,
                    tokenReduction: Number(b.contextCompression.tokenReduction) || 0,
                    ...(compressedContext ? { compressedContext } : {}),
                    ...(b.contextCompression.displaySummary
                      ? { displaySummary: trimPersistedContextCompression(b.contextCompression.displaySummary) }
                      : {}),
                    ...(b.contextCompression.memoryPacket
                      ? { memoryPacket: trimPersistedContextCompression(b.contextCompression.memoryPacket) }
                      : {}),
                    ...(b.contextCompression.microCompactionKind
                      ? { microCompactionKind: b.contextCompression.microCompactionKind }
                      : {}),
                    ...(typeof b.contextCompression.microCompactedCount === "number"
                      ? { microCompactedCount: Number(b.contextCompression.microCompactedCount) || 0 }
                      : {}),
                    ...(typeof b.contextCompression.droppedMessageCount === "number"
                      ? { droppedMessageCount: Number(b.contextCompression.droppedMessageCount) || 0 }
                      : {}),
                    ...(b.contextCompression.topTokenSource
                      ? {
                          topTokenSource: {
                            label: String(b.contextCompression.topTokenSource.label || ""),
                            tokens: Number(b.contextCompression.topTokenSource.tokens) || 0,
                            total: Number(b.contextCompression.topTokenSource.total) || 0,
                          },
                        }
                      : {}),
                  },
                };
              })()
            : {}),
        };
      }
      default:
        return b;
    }
  });
}

export function buildSessionRuntimeSnapshotFromStoreState(state: any): SessionRuntimeSnapshot {
  const taskFlow = sanitizeTaskBlocksForPersist(state.taskFlow || []);
  const conversationTurns = normalizeLiveConversationTurns(state.conversationTurns);
  const planLifecycle = state.planLifecycle || createEmptyPlanLifecycleForSession(
    resolveSessionRuntimeKey(
      resolveSessionWorkspaceKey(state.currentWorkspace),
      state.currentSessionId,
    ),
  );
  const hasBoundPlanLifecycle = planLifecycle.sessionKey !== UNBOUND_PLAN_SESSION_KEY;
  const checkpointWorkspaceKey = "currentWorkspace" in (state || {})
    ? resolveSessionWorkspaceKey(state.currentWorkspace)
    : hasBoundPlanLifecycle
      ? resolveWorkspaceKeyFromBoundSessionKey(planLifecycle.sessionKey) || undefined
      : undefined;
  const subagentClosureReceiptLedger = normalizeSubagentClosureReceiptLedger(
    state.subagentClosureReceiptLedger,
    checkpointWorkspaceKey || hasBoundPlanLifecycle
      ? {
          expectedOwner: {
            ...(checkpointWorkspaceKey ? { workspaceKey: checkpointWorkspaceKey } : {}),
            ...(hasBoundPlanLifecycle
              ? {
                  sessionKey: planLifecycle.sessionKey,
                  sessionEpoch: planLifecycle.sessionEpoch,
                }
              : {}),
          },
        }
      : undefined,
  );
  return {
    runtimeEventSchemaVersion: MAIN_THREAD_EVENT_SCHEMA_VERSION,
    runtimeEvents: state.runtimeEvents || [],
    harnessRunMarker: state.harnessRunMarker || null,
    activeActionRequest: state.activeActionRequest || null,
    rulesDraftReview: state.rulesDraftReview || null,
    turnRuntimeCheckpoints: normalizeTurnRuntimeCheckpointMap(
      state.turnRuntimeCheckpoints,
      {
        ...(checkpointWorkspaceKey ? { expectedWorkspaceKey: checkpointWorkspaceKey } : {}),
        ...(hasBoundPlanLifecycle
          ? {
              expectedSessionKey: planLifecycle.sessionKey,
              expectedSessionEpoch: planLifecycle.sessionEpoch,
            }
          : {}),
        closureReceiptLedger: subagentClosureReceiptLedger,
      },
    ),
    runtimeV2Checkpoints: normalizeRuntimeV2CheckpointMap(
      state.runtimeV2Checkpoints,
      checkpointWorkspaceKey || hasBoundPlanLifecycle
        ? {
            ...(checkpointWorkspaceKey ? { workspaceKey: checkpointWorkspaceKey } : {}),
            ...(hasBoundPlanLifecycle
              ? {
                  sessionKey: planLifecycle.sessionKey,
                  sessionEpoch: planLifecycle.sessionEpoch,
                }
              : {}),
          }
        : undefined,
      { rejectInvalid: true },
    ),
    runtimeV2EmergencyTerminalEnvelopes:
      normalizeRuntimeV2EmergencyTerminalEnvelopeMap(
        state.runtimeV2EmergencyTerminalEnvelopes,
        checkpointWorkspaceKey || hasBoundPlanLifecycle
          ? {
              ...(checkpointWorkspaceKey
                ? { workspaceKey: checkpointWorkspaceKey }
                : {}),
              ...(hasBoundPlanLifecycle
                ? {
                    sessionKey: planLifecycle.sessionKey,
                    sessionEpoch: planLifecycle.sessionEpoch,
                  }
                : {}),
            }
          : undefined,
      ),
    subagentClosureReceiptLedger,
    taskFlow,
    agentMessages: sanitizeAgentMessagesForPersist(state.agentMessages || []),
    contextMemoryState: normalizeContextMemoryState(state.contextMemoryState),
    contextMemoryStateByRuntimeKey: normalizeContextMemoryStateByRuntimeKey(state.contextMemoryStateByRuntimeKey),
    providerCompatibilityByRuntimeKey: normalizeProviderCompatibilityByRuntimeKey(state.providerCompatibilityByRuntimeKey),
    // Building an online persistence snapshot must preserve the live Turn.
    // Restart-only interruption normalization is applied by the restore path.
    conversationTurns,
    currentTurnId: state.currentTurnId ?? null,
    selectedMainModeKey: state.selectedMainModeKey,
    sessionModeAffinity: resolveCurrentSessionModeAffinityFromState(state),

    planArtifacts: state.planArtifacts || [],
    planTasks: state.planTasks || [],
    planExecutionEvidenceLedger: state.planExecutionEvidenceLedger || [],
    planExecutionEvidenceCount: state.planExecutionEvidenceCount ?? 0,
    planAutoResumeCount: Math.max(0, Number(state.planAutoResumeCount) || 0),
    planExecutionProgressSnapshot: normalizeStoredPlanExecutionProgressSnapshot(state.planExecutionProgressSnapshot),
    planLifecycle,
    planStage: state.planStage ?? "idle",
    isPlanApproved: state.isPlanApproved === true,
    planApprovalChoice: state.planApprovalChoice ?? null,
    pendingPlanApprovalHandoff: state.pendingPlanApprovalHandoff || null,
    planApprovalExecutionStartedForTurnId:
      typeof state.planApprovalExecutionStartedForTurnId === "string"
        ? state.planApprovalExecutionStartedForTurnId
        : null,
    clearedPlanTurnId: typeof state.clearedPlanTurnId === "string" ? state.clearedPlanTurnId : null,
    showPlanPanel: state.showPlanPanel === true,
    showDiff: state.showDiff === true,
    showTerminal: state.showTerminal === true,
    showFilePanel: state.showFilePanel === true,
    rightPanelTab: normalizeStoredRightPanelTab(state.rightPanelTab),
    selectedDiffTaskId: state.selectedDiffTaskId ?? null,
    transcriptPartial: state.transcriptPartial === true,
    transcriptLoadedTurns: Math.max(0, Number(state.transcriptLoadedTurns) || 0, conversationTurns.length),
    transcriptTotalTurns: Math.max(0, Number(state.transcriptTotalTurns) || 0, conversationTurns.length),
    autoApproveTools: state.autoApproveTools === true,
    autoApproveToolScopes: state.autoApproveToolScopes || [],
    preferSubagents: state.preferSubagents === true,
    webSearchEnabled: state.webSearchEnabled === true,
    webSearchProvider: normalizeWebSearchProvider(state.webSearchProvider),
    webSearchSelection: normalizeSessionWebSearchSelection(
      state.webSearchSelection,
      state.webSearchSelection === undefined ? state.webSearchProvider : undefined,
    ),
    approvedShellPermissionRules: Array.isArray(state.approvedShellPermissionRules)
      ? state.approvedShellPermissionRules.filter((rule: unknown) => typeof rule === "string")
      : [],
    queuedUserMessage: state.queuedUserMessage ?? null,
    activeGuidance: state.activeGuidance ?? null,
    workspaceTurnQueue: state.workspaceTurnQueue ?? null,
    workspaceInstructionLedger: Array.isArray(state.workspaceInstructionLedger)
      ? state.workspaceInstructionLedger
      : [],

  };
}

function resolveCurrentSessionModeAffinityFromState(state: any): SessionModeAffinity {
  const scopeKey = resolveSessionWorkspaceKey(state.currentWorkspace);
  const activeSession = (state.sessionsByWorkspace?.[scopeKey] || []).find(
    (session: Session) => session.id === state.currentSessionId,
  );
  return resolveSessionModeAffinity(activeSession || state, state.selectedMainModeKey || "main_mode");
}

export function buildEmptySessionRuntimeSnapshot(
  _state: any,
  affinity: SessionModeAffinity,
  owner: {
    sessionKey: string | null;
    sessionEpoch: string | null;
    createdAt: number;
  },
): SessionRuntimeSnapshot {
  const selectedMainModeKey = normalizeSessionModeAffinity(affinity, "main_mode");

  const snapshot = {
    runtimeEventSchemaVersion: MAIN_THREAD_EVENT_SCHEMA_VERSION,
    runtimeEvents: [],
    harnessRunMarker: null,
    activeActionRequest: null,
    rulesDraftReview: null,
    turnRuntimeCheckpoints: {},
    runtimeV2Checkpoints: {},
    runtimeV2EmergencyTerminalEnvelopes: {},
    subagentClosureReceiptLedger: null,
    taskFlow: [],
    agentMessages: [],
    contextMemoryState: null,
    contextMemoryStateByRuntimeKey: {},
    providerCompatibilityByRuntimeKey: {},
    conversationTurns: [],
    currentTurnId: null,
    selectedMainModeKey,
    sessionModeAffinity: selectedMainModeKey,

    planArtifacts: [],
    planTasks: [],
    planExecutionEvidenceLedger: [],
    planExecutionEvidenceCount: 0,
    planAutoResumeCount: 0,
    planExecutionProgressSnapshot: null,
    planLifecycle: createEmptyPlanLifecycleForSession(
      owner.sessionKey,
      {
        ...(owner.sessionEpoch ? { sessionEpoch: owner.sessionEpoch } : {}),
        now: owner.createdAt,
      },
    ),
    planStage: "idle",
    isPlanApproved: false,
    planApprovalChoice: null,
    pendingPlanApprovalHandoff: null,
    planApprovalExecutionStartedForTurnId: null,
    clearedPlanTurnId: null,
    showPlanPanel: false,
    showDiff: false,
    showTerminal: false,
    showFilePanel: false,
    rightPanelTab: "plan",
    selectedDiffTaskId: null,
    transcriptPartial: false,
    transcriptLoadedTurns: 0,
    transcriptTotalTurns: 0,
    autoApproveTools: false,
    autoApproveToolScopes: [],
    preferSubagents: false,
    webSearchEnabled: false,
    webSearchProvider: DEFAULT_WEB_SEARCH_PROVIDER,
    webSearchSelection: FOLLOW_DEFAULT_WEB_SEARCH_SELECTION,
    approvedShellPermissionRules: [],
    queuedUserMessage: null,
    activeGuidance: null,
    workspaceTurnQueue: !owner.sessionKey
      || owner.sessionKey.startsWith(`${GLOBAL_CHAT_KEY}:`)
      ? null
      : createWorkspaceTurnQueueState({
          sessionKey: owner.sessionKey,
          sessionEpoch: owner.sessionEpoch
            || createPlanLifecycleSessionEpoch(owner.createdAt),
          updatedAt: owner.createdAt,
        }),
    workspaceInstructionLedger: [],

  } satisfies Required<SessionRuntimeSnapshot>;
  return snapshot;
}

/** A foreground snapshot belongs to one workspace, id and generation.
 * Checking only the numeric id allows cross-workspace or recycled ids. */
export function foregroundSessionOwned(state: AppState, key: string | null, epoch?: string | null) {
  if (!key || !isSessionRuntimeActive(state, key) || state.planLifecycle.sessionKey !== key) return false;
  const owner = resolveActiveSessionPlanLifecycleEpoch(state, key);
  return !!owner && state.planLifecycle.sessionEpoch === owner && (!epoch || epoch === owner);
}

/** Publish the new owner and its empty view in the same Store update.
 * Hydration will publish the matching live or durable snapshot. Until then
 * no old transcript, checkpoint, queue or write authority can enter it. */
function foregroundTransition(state: AppState, workspaceKey: string, sessionId: number | null): Partial<AppState> {
  const next = resolveSessionRuntimeKey(workspaceKey, sessionId);
  const record = state.sessionsByWorkspace[workspaceKey]?.find(item => item.id === sessionId);
  if (resolveSessionWorkspaceKey(state.currentWorkspace) === workspaceKey && state.currentSessionId === sessionId &&
      (!record?.planLifecycleEpoch || foregroundSessionOwned(state, next))) return {};
  const previous = resolveSessionRuntimeKey(resolveSessionWorkspaceKey(state.currentWorkspace), state.currentSessionId);
  const keepPrevious = previous && foregroundSessionOwned(state, previous) && !state.runtimeBySessionKey[previous];
  const empty = buildEmptySessionRuntimeSnapshot(state, resolveSessionModeAffinity(record, "main_mode"), {
    sessionKey: next, sessionEpoch: record?.planLifecycleEpoch || null, createdAt: Date.now(),
  });
  return {
    ...empty, ...getClosedSessionPanelPatch(), currentSessionId: sessionId,
    ...(keepPrevious ? { runtimeBySessionKey: {
      ...state.runtimeBySessionKey, [previous]: createSessionRuntimeFromState(state),
    } } : {}),
    currentTurnState: createDefaultCurrentTurnState(),
    lockedComposerCommand: null, currentTurnExecutionConsent: { turnId: null, granted: false },
    pendingReviewResolve: null, pendingReviewTaskId: null, pendingToolCall: null, pendingRunDecision: null,
    agentStatus: "idle", isGenerating: false, abortController: null, elapsedTime: 0,
    fullAccess: false, autoApproveTools: false, autoApproveToolScopes: [], approvedShellPermissionRules: [],
    approvedLocalFileReadPaths: [], readOnlyAutoApproveForSession: false,
  };
}

export function buildNewSessionRecord(params: {
  state: any;
  scopeKey: string;
  affinity: SessionModeAffinity;
  language: "zh" | "en";
  title?: string;
}): Session {
  const used = new Set(params.state.sessionsByWorkspace?.[params.scopeKey]?.map((s: Session) => s.id));
  let createdAt = Date.now();
  while (used.has(createdAt)) createdAt += 1;
  const createdAtIso = new Date(createdAt).toISOString();
  const planLifecycleEpoch = createPlanLifecycleSessionEpoch(createdAt);
  const sessionKey = resolveSessionRuntimeKey(params.scopeKey, createdAt)!;
  return {
    id: createdAt,
    planLifecycleEpoch,
    title: params.title || buildStandardSessionDefaultTitle(params.language, params.scopeKey, GLOBAL_CHAT_KEY),
    date: createdAtIso,
    updatedAt: createdAtIso,
    updatedAtMs: createdAt,
    active: true,
    sessionModeAffinity: params.affinity,
    titleSource: "default",
    storageStatus: "temporary",
    recordingDisabled: !params.state.config.sessionRecordingEnabled,
    messages: [],
    runtimeSnapshot: buildEmptySessionRuntimeSnapshot(params.state, params.affinity, {
      sessionKey,
      sessionEpoch: planLifecycleEpoch,
      createdAt,
    }),
  };
}

export function finalizeStreamingTaskBlocks(
  blocks: TaskBlock[],
  turnId: string,
  thoughtDuration?: number,
): TaskBlock[] {
  return blocks.map((block) => {
    if (block.turnId !== turnId) return block;

    if (block.type === "agent" && block.streaming) {
      const cleaned = block.content
        .replace(/<(?:analysis|thought|thinking|reasoning)(?:\s[^>]*)?>[\s\S]*?<\/(?:analysis|thought|thinking|reasoning)>/g, "")
        .replace(/<\/?(?:analysis|thought|thinking|reasoning)(?:\s[^>]*)?>/g, "")
        .trim();
      return { ...block, content: cleaned, streaming: false };
    }

    if (block.type === "thought" && block.isStreaming) {
      return {
        ...block,
        content: compactThoughtContent(block.content),
        isStreaming: false,
        ...(block.duration == null && thoughtDuration !== undefined ? { duration: thoughtDuration } : {}),
      };
    }

    return block;
  });
}

export function sanitizeAgentMessagesForPersist(messages: AgentMessage[]): AgentMessage[] {
  return messages.map((message) => {
    const content: string | ContentPart[] = Array.isArray(message.content)
      ? message.content.reduce<ContentPart[]>((parts, part) => {
          if (part.type === "text") {
            const text = String(part.text ?? "");
            parts.push({
              type: "text",
              text: message.role === "assistant"
                ? stripVisualObservationProtocolComments(text)
                : text,
            });
          }
          // Avoid persisting large data URLs in local storage snapshots.
          return parts;
        }, [])
      : message.role === "assistant"
      ? stripVisualObservationProtocolComments(String(message.content ?? ""))
      : String(message.content ?? "");

    return {
      role: message.role,
      content,
      ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
      ...(message.tool_call_id ? { tool_call_id: message.tool_call_id } : {}),
    };
  });
}

function derivePlanStageFromArtifacts(
  artifacts: PlanArtifact[],
  tasks: PlanTask[],
  isPlanApproved: boolean,
  currentStage: PlanStage,
): PlanStage {
  if (isPlanApproved) {
    return currentStage === "completed" ? "completed" : "executing";
  }

  const artifactKinds = new Set(artifacts.map((artifact) => artifact.kind));

  if (artifactKinds.has("tasks")) {
    return tasks.length > 0 ? "ready_to_execute" : "tasks";
  }
  if (artifactKinds.has("bugfix")) {
    return "bugfix";
  }
  if (artifactKinds.has("plan")) {
    return "plan";
  }
  if (artifactKinds.has("design")) {
    return "design";
  }
  if (artifactKinds.has("requirements")) {
    return "requirements";
  }

  return "idle";
}

function toPlanLifecycleArtifactIdentity(
  identity: ReturnType<typeof buildPlanApprovalIdentity>,
): PlanArtifactIdentity | null {
  if (!identity) return null;
  return {
    revision: identity.revision,
    artifactHash: identity.artifactHash,
    artifactPaths: identity.artifactPaths,
  };
}

function createPlanApprovalLeaseId(now = Date.now()): string {
  const nonce = globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2, 12);
  return `plan-approval-${now}-${nonce}`;
}

function createPlanExecutionLeaseId(now = Date.now()): string {
  const nonce = globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2, 12);
  return `plan-execution-${now}-${nonce}`;
}

function ensurePlanLifecycleSessionOwner(
  lifecycle: PlanLifecycleState | null | undefined,
  sessionKey: string,
  now = Date.now(),
): PlanLifecycleState {
  return ensurePlanLifecycleOwner({
    lifecycle,
    sessionKey,
    at: now,
  });
}

function toPlanLifecycleReviewIdentity(
  request: Extract<ActionRequest, { kind: "plan_review" }>,
  sessionEpoch: string,
): PlanReviewIdentity {
  return {
    sessionKey: request.sessionKey,
    sessionEpoch,
    turnId: request.turnId,
    runId: request.runId,
    parentRunId: request.parentRunId || null,
    requestId: request.requestId,
    planRevision: request.planRevision,
    artifactHash: request.artifactHash,
    artifactPaths: request.artifactPaths,
  };
}

function alignPlanLifecycleWithReview(input: {
  lifecycle: PlanLifecycleState | null | undefined;
  sessionKey: string;
  request: Extract<ActionRequest, { kind: "plan_review" }>;
  artifactIdentity: PlanArtifactIdentity;
  now?: number;
}): PlanLifecycleState | null {
  const now = input.now ?? Date.now();
  const owner = ensurePlanLifecycleSessionOwner(input.lifecycle, input.sessionKey, now);
  return applyPlanReviewIdentity({
    lifecycle: owner,
    artifactIdentity: input.artifactIdentity,
    reviewIdentity: toPlanLifecycleReviewIdentity(input.request, owner.sessionEpoch),
    at: now,
  });
}

function transitionPlanLifecycleArtifactIdentity(input: {
  lifecycle: PlanLifecycleState | null | undefined;
  sessionKey: string;
  artifactIdentity: PlanArtifactIdentity | null;
  now?: number;
}): PlanLifecycleState {
  const now = input.now ?? Date.now();
  return applyPlanArtifactIdentity({
    lifecycle: input.lifecycle,
    sessionKey: input.sessionKey,
    at: now,
    artifactIdentity: input.artifactIdentity,
  });
}

function pausePlanLifecycle(input: {
  lifecycle: PlanLifecycleState;
  reason: string;
  resultKind: "partial" | "blocked" | "error";
  resumeCondition: string;
  now?: number;
}): PlanLifecycleState {
  return applyPlanLifecyclePause({
    lifecycle: input.lifecycle,
    at: input.now ?? Date.now(),
    pause: {
      reason: input.reason,
      resultKind: input.resultKind,
      resumeCondition: input.resumeCondition,
    },
  });
}

function revokePlanLifecycleToDiscovery(input: {
  lifecycle: PlanLifecycleState;
  sessionKey: string;
  artifacts: PlanArtifact[];
  planTurnId?: string | null;
  now?: number;
}): PlanLifecycleState {
  const now = input.now ?? Date.now();
  const owner = ensurePlanLifecycleSessionOwner(input.lifecycle, input.sessionKey, now);
  const reset = reducePlanLifecycle(owner, {
    type: "reset",
    expectedVersion: owner.version,
    at: now,
  });
  if (reset.disposition === "rejected") return owner;
  const artifactIdentity = toPlanLifecycleArtifactIdentity(
    buildPlanApprovalIdentity(input.artifacts),
  );
  if (!artifactIdentity) return reset.state;
  const discovery = reducePlanLifecycle(reset.state, {
    type: "hydrate_discovery",
    expectedVersion: reset.state.version,
    at: now,
    planTurnId: input.planTurnId || null,
    artifactIdentity,
  });
  return discovery.disposition === "rejected" ? reset.state : discovery.state;
}

function supportsFullFileDiffRevert(block: Extract<TaskBlock, { type: "tool" }>): boolean {
  if (!block.diff) return false;
  if (block.diff.fullFile === true) return true;
  if (block.diff.fullFile === false) return false;
  return block.toolName === "write_file";
}

interface PlanArtifactRevertTransition {
  patch: Partial<AppState>;
  pendingPermissionInvalidation: PendingPlanToolPermissionInvalidation | null;
  revokedExecutionAbort: (() => void) | null;
  approvalInvalidated: boolean;
}

function buildPlanArtifactRevertTransition(
  state: AppState,
  path: string,
  oldText: string,
  existed: boolean,
  now = Date.now(),
): PlanArtifactRevertTransition {
  const canonicalPath = canonicalizePlanArtifactPath(path);
  const kind = detectPlanArtifactKind(canonicalPath);
  const noPlanTransition: PlanArtifactRevertTransition = {
    patch: {},
    pendingPermissionInvalidation: null,
    revokedExecutionAbort: null,
    approvalInvalidated: false,
  };
  if (!canonicalPath || !kind || kind === "summary") return noPlanTransition;

  const sanitized = sanitizePlanArtifactContent(oldText);
  const shouldKeepArtifact = existed && sanitized.trim().length > 0;
  const currentMaxPlanRevision = state.planArtifacts.reduce(
    (max, artifact) => Math.max(max, Number(artifact.revision) || 0),
    0,
  );
  const existingIndex = state.planArtifacts.findIndex(
    (artifact) => canonicalizePlanArtifactPath(artifact.path) === canonicalPath,
  );
  const nextArtifacts = state.planArtifacts.slice();
  if (shouldKeepArtifact) {
    const existingArtifact = existingIndex >= 0 ? nextArtifacts[existingIndex] : null;
    const contentChanged = !existingArtifact ||
      existingArtifact.kind !== kind ||
      existingArtifact.content !== sanitized;
    const restoredArtifact: PlanArtifact = {
      kind,
      path: canonicalPath,
      title: getPlanArtifactTitle(kind, state.config.language === "en" ? "en" : "zh"),
      content: sanitized,
      revision: contentChanged
        ? Math.max(1, currentMaxPlanRevision + 1)
        : Math.max(1, Number(existingArtifact?.revision) || 1),
      updatedAt: contentChanged ? now : existingArtifact?.updatedAt || now,
    };
    if (existingIndex >= 0) nextArtifacts[existingIndex] = restoredArtifact;
    else nextArtifacts.push(restoredArtifact);
  } else if (existingIndex >= 0) {
    nextArtifacts.splice(existingIndex, 1);
  }

  let nextTasks = state.planTasks;
  if (kind === "tasks" || kind === "bugfix") {
    const taskArtifact =
      nextArtifacts.find((artifact) => artifact.kind === "tasks") ||
      nextArtifacts.find((artifact) => artifact.kind === "bugfix");
    const parsedTasks = taskArtifact ? extractPlanTasks(taskArtifact.content) : [];
    nextTasks = parsedTasks.length > 0
      ? reconcilePlanTaskCompletion(state.planTasks, parsedTasks, state.planExecutionEvidenceLedger, {
          preserveMissing: state.isPlanApproved || state.planStage === "executing" || state.planStage === "completed",
          highlightNext: state.isPlanApproved && state.planExecutionEvidenceLedger.length > 0,
        })
      : [];
  } else {
    nextTasks = normalizeApprovedPlanTaskStatuses(
      state.planTasks,
      state.planExecutionEvidenceLedger,
      state.isPlanApproved && state.planExecutionEvidenceLedger.length > 0,
    );
  }

  const nextArtifactIdentity = buildPlanApprovalIdentity(nextArtifacts);
  const nextReviewIdentity = buildTypedPlanApprovalIdentity(nextArtifacts);
  const lifecycleSessionKey = resolveSessionRuntimeKey(
    resolveSessionWorkspaceKey(state.currentWorkspace),
    state.currentSessionId,
  ) || UNBOUND_PLAN_SESSION_KEY;
  let nextPlanLifecycle = transitionPlanLifecycleArtifactIdentity({
    lifecycle: state.planLifecycle,
    sessionKey: lifecycleSessionKey,
    artifactIdentity: toPlanLifecycleArtifactIdentity(nextArtifactIdentity),
    now,
  });
  const heldPlanAuthority = state.isPlanApproved ||
    !!state.planLifecycle.approvalLease ||
    !!state.planLifecycle.executionLease;
  const approvalInvalidated = heldPlanAuthority &&
    !isPlanApprovalLeaseBoundToState(nextPlanLifecycle);
  const pendingPermissionInvalidation = buildPendingPlanToolPermissionInvalidation(
    state,
    approvalInvalidated,
  );
  const revokedExecutionAbort = approvalInvalidated &&
    !pendingPermissionInvalidation &&
    isHarnessMarkerOwnedByPlanExecution({
      lifecycle: state.planLifecycle,
      marker: state.harnessRunMarker,
    }) &&
    state.abortController &&
    !state.abortController.signal.aborted
      ? () => state.abortController?.abort()
      : null;
  const effectivePlanApproved = state.isPlanApproved &&
    isPlanApprovalLeaseBoundToState(nextPlanLifecycle);
  const shouldRefreshPlanReviewRequest =
    state.activeActionRequest?.kind === "plan_review" &&
    !!nextReviewIdentity &&
    (
      state.activeActionRequest.planRevision !== nextReviewIdentity.revision ||
      state.activeActionRequest.artifactHash !== nextReviewIdentity.artifactHash
    );
  const clearsPlanReviewRequest =
    state.activeActionRequest?.kind === "plan_review" && !nextReviewIdentity;
  const nextPlanReviewRequest = shouldRefreshPlanReviewRequest &&
    state.activeActionRequest?.kind === "plan_review" &&
    nextReviewIdentity
      ? buildPlanReviewActionRequest({
          sessionKey: state.activeActionRequest.sessionKey,
          turnId: state.activeActionRequest.turnId,
          runId: state.activeActionRequest.runId,
          parentRunId: state.activeActionRequest.parentRunId,
          title: state.activeActionRequest.title,
          planRevision: nextReviewIdentity.revision,
          artifactHash: nextReviewIdentity.artifactHash,
          artifactPaths: nextReviewIdentity.artifactPaths,
        })
      : state.activeActionRequest;
  if (
    shouldRefreshPlanReviewRequest &&
    nextPlanReviewRequest?.kind === "plan_review" &&
    nextReviewIdentity
  ) {
    const alignedLifecycle = alignPlanLifecycleWithReview({
      lifecycle: nextPlanLifecycle,
      sessionKey: lifecycleSessionKey,
      request: nextPlanReviewRequest,
      artifactIdentity: nextReviewIdentity,
      now,
    });
    if (alignedLifecycle) nextPlanLifecycle = alignedLifecycle;
  }
  const effectiveTasks = approvalInvalidated ? [] : nextTasks;
  const nextStage = derivePlanStageFromArtifacts(
    nextArtifacts,
    effectiveTasks,
    effectivePlanApproved,
    state.planStage,
  );
  const shouldAutoOpenPlanPanel = !effectivePlanApproved && state.planStage !== "executing";

  return {
    patch: {
      planArtifacts: nextArtifacts.sort((a, b) => a.updatedAt - b.updatedAt),
      planTasks: effectiveTasks,
      planLifecycle: nextPlanLifecycle,
      planStage: nextStage,
      isPlanApproved: effectivePlanApproved,
      clearedPlanTurnId: null,
      ...(shouldRefreshPlanReviewRequest
        ? { activeActionRequest: nextPlanReviewRequest }
        : clearsPlanReviewRequest
          ? { activeActionRequest: null }
          : {}),
      ...(pendingPermissionInvalidation?.patch || {}),
      ...(approvalInvalidated
        ? {
            planApprovalChoice: null,
            pendingPlanApprovalHandoff: null,
            planApprovalExecutionStartedForTurnId: null,
            currentTurnExecutionConsent: { turnId: null, granted: false },
            planExecutionEvidenceLedger: [],
            planExecutionEvidenceCount: 0,
            planAutoResumeCount: 0,
            planExecutionProgressSnapshot: null,
          }
        : {}),
      ...(shouldAutoOpenPlanPanel
        ? {
            showPlanPanel: true,
            rightPanelTab: state.showDiff && state.rightPanelTab === "diff"
              ? "diff" as const
              : "plan" as const,
          }
        : {}),
    },
    pendingPermissionInvalidation,
    revokedExecutionAbort,
    approvalInvalidated,
  };
}

function buildPlanApprovalHandoffDedupLogPayload(input: {
  state: AppState;
  reason: string;
  planTurnId: string | null;
  executionTurnId?: string | null;
  currentTurnStatus?: ConversationTurnStatus | null;
}) {
  return {
    reason: input.reason,
    planTurnId: input.planTurnId,
    executionTurnId: input.executionTurnId ?? null,
    currentTurnStatus: input.currentTurnStatus ?? null,
    agentStatus: input.state.agentStatus,
    isGenerating: input.state.isGenerating,
    pendingPlanApprovalHandoff: input.state.pendingPlanApprovalHandoff,
    planApprovalExecutionStartedForTurnId: input.state.planApprovalExecutionStartedForTurnId,
    conversationTurns: input.state.conversationTurns.length,
  };
}

export function startApprovedPlanExecutionInCurrentTurn(input: {
  get: () => AppState;
  setActiveState: (patch: Partial<AppState>) => void;
  planTurnId: string;
  handoff: PlanApprovalHandoff;
  sessionKey: string | null;
  source: "workflow_fallback" | "store_fallback";
}): boolean {
  const latest = input.get();
  const currentTurn = latest.conversationTurns.find((turn) => turn.id === input.planTurnId) || null;
  if (!currentTurn) {
    logStoreEvent("plan_approval_same_turn_execution_skipped", buildPlanApprovalHandoffDedupLogPayload({
      state: latest,
      reason: "plan_turn_missing",
      planTurnId: input.planTurnId,
    }));
    return false;
  }
  const lifecycle = latest.planLifecycle;
  const approvalLease = lifecycle.approvalLease;
  const executionLease = lifecycle.executionLease;
  const expectedSessionKey = input.sessionKey || lifecycle.sessionKey;
  const exactLifecycleHandoff =
    lifecycle.status === "handoff_pending" &&
    !!approvalLease &&
    !!executionLease &&
    isPlanApprovalLeaseBoundToState(lifecycle) &&
    lifecycle.sessionKey === expectedSessionKey &&
    approvalLease.planTurnId === input.planTurnId &&
    executionLease.executionTurnId === (input.handoff.executionTurnId || input.planTurnId) &&
    executionLease.executionRunId === input.handoff.executionRunId &&
    executionLease.parentRunId === input.handoff.parentRunId &&
    executionLease.attempt === input.handoff.executionAttempt &&
    executionLease.instructionHash === input.handoff.executionInstructionHash &&
    approvalLease.leaseId === input.handoff.approvalLeaseId &&
    executionLease.executionLeaseId === input.handoff.executionLeaseId &&
    approvalLease.sessionEpoch === input.handoff.sessionEpoch &&
    approvalLease.requestId === input.handoff.reviewRequestId;
  if (!exactLifecycleHandoff || !approvalLease || !executionLease) {
    logStoreEvent("plan_approval_same_turn_execution_skipped", buildPlanApprovalHandoffDedupLogPayload({
      state: latest,
      reason: "approval_lease_mismatch",
      planTurnId: input.planTurnId,
      executionTurnId: input.handoff.executionTurnId || input.planTurnId,
      currentTurnStatus: currentTurn.status,
    }));
    return false;
  }
  if (
    input.handoff.artifactHash &&
    !isPlanApprovalIdentityCurrent({
      artifacts: latest.planArtifacts,
      revision: input.handoff.planRevision,
      artifactHash: input.handoff.artifactHash,
    })
  ) {
    const language = latest.config.language === "en" ? "en" : "zh";
    const currentArtifactIdentity = toPlanLifecycleArtifactIdentity(
      buildPlanApprovalIdentity(latest.planArtifacts),
    );
    const rollbackPatch = {
      planLifecycle: transitionPlanLifecycleArtifactIdentity({
        lifecycle,
        sessionKey: expectedSessionKey,
        artifactIdentity: currentArtifactIdentity,
      }),
      isPlanApproved: false,
      planApprovalChoice: null,
      pendingPlanApprovalHandoff: null,
      planApprovalExecutionStartedForTurnId: null,
      agentStatus: "idle" as const,
      isGenerating: false,
      abortController: null,
    };
    input.setActiveState(rollbackPatch);
    latest.updateConversationTurn(input.planTurnId, {
      status: "paused",
      summary: language === "zh"
        ? "计划内容在批准后发生变化，旧批准已失效；请重新审阅当前计划。"
        : "The plan changed after review, so the prior approval was invalidated. Review the current plan again.",
    });
    logStoreEvent("plan_approval_same_turn_execution_skipped", buildPlanApprovalHandoffDedupLogPayload({
      state: latest,
      reason: "artifact_identity_changed",
      planTurnId: input.planTurnId,
      executionTurnId: input.planTurnId,
      currentTurnStatus: currentTurn.status,
    }));
    return false;
  }
  if (input.sessionKey && !isSessionRuntimeActive(latest, input.sessionKey)) {
    logStoreEvent("plan_approval_same_turn_execution_skipped", buildPlanApprovalHandoffDedupLogPayload({
      state: latest,
      reason: "session_not_active",
      planTurnId: input.planTurnId,
      currentTurnStatus: currentTurn.status,
    }));
    return false;
  }
  const exactPendingDecision = resolveApprovedPlanSameTurnFallbackDecision({
    expectedSessionKey: input.sessionKey || "__active_session__",
    currentSessionKey: input.sessionKey || "__active_session__",
    expectedHandoff: input.handoff,
    currentHandoff: latest.pendingPlanApprovalHandoff,
    hasExactPlanApprovalHandoff: exactLifecycleHandoff,
    isAgentBusy: false,
    busyRetryAttempt: 0,
    maxBusyRetries: 0,
  });
  if (exactPendingDecision !== "start") {
    logStoreEvent("plan_approval_same_turn_execution_skipped", buildPlanApprovalHandoffDedupLogPayload({
      state: latest,
      reason: "stale_or_revoked_handoff",
      planTurnId: input.planTurnId,
      executionTurnId: input.planTurnId,
      currentTurnStatus: currentTurn.status,
    }));
    return false;
  }
  if (
    latest.abortController &&
    (latest.isGenerating || latest.agentStatus === "running" || latest.agentStatus === "pending_review")
  ) {
    logStoreEvent("plan_approval_same_turn_execution_skipped", buildPlanApprovalHandoffDedupLogPayload({
      state: latest,
      reason: "run_owner_still_active",
      planTurnId: input.planTurnId,
      executionTurnId: input.planTurnId,
      currentTurnStatus: currentTurn.status,
    }));
    return false;
  }
  if (!claimPlanExecutionDispatch(executionLease.executionLeaseId)) {
    logStoreEvent("plan_approval_handoff_deduped", buildPlanApprovalHandoffDedupLogPayload({
      state: latest,
      reason: "execution_lease_dispatch_already_claimed",
      planTurnId: input.planTurnId,
      executionTurnId: executionLease.executionTurnId,
      currentTurnStatus: currentTurn.status,
    }));
    return false;
  }

  const language = latest.config.language === "en" ? "en" : "zh";
  const prompt = input.handoff.prompt;
  if (buildPlanExecutionInstructionHash(prompt) !== executionLease.instructionHash) {
    releasePlanExecutionDispatch(executionLease.executionLeaseId);
    logStoreEvent("plan_approval_same_turn_execution_skipped", buildPlanApprovalHandoffDedupLogPayload({
      state: latest,
      reason: "execution_instruction_hash_mismatch",
      planTurnId: input.planTurnId,
      executionTurnId: executionLease.executionTurnId,
      currentTurnStatus: currentTurn.status,
    }));
    return false;
  }
  const initialExecuteRecoveryState = resolveApprovedPlanInitialExecutionRecovery(
    latest.planTasks,
  );

  const reviewRunMarker = latest.harnessRunMarker;
  const reviewedPlanContent = latest.planArtifacts
    .filter((artifact) => ["plan", "design", "bugfix"].includes(artifact.kind))
    .slice()
    .sort((left, right) => left.path.localeCompare(right.path))
    .map((artifact) => [
      `<!-- ${artifact.path} revision ${Number(artifact.revision) || 1} -->`,
      String(artifact.content || "").trim(),
    ].join("\n"))
    .filter(Boolean)
    .join("\n\n");
  const canCompactReviewRun =
    reviewRunMarker?.status === "paused" &&
    reviewRunMarker.turnId === input.planTurnId &&
    Number.isInteger(reviewRunMarker.turnStartMessageIndex) &&
    Number(reviewRunMarker.turnStartMessageIndex) >= 0;
  const reviewTurnBlocks = latest.taskFlow.filter((block) => block.turnId === input.planTurnId);
  const canonicalReviewUserMessageCount = buildCanonicalCompletedTurnMessages({
    turnBlocks: reviewTurnBlocks,
    fallbackAssistantText: reviewedPlanContent,
  }).filter((message) => message.role === "user").length;
  const childAgentMessages = canCompactReviewRun
    ? compactPlanReviewTurnMessages({
        messages: latest.agentMessages,
        turnStartMessageIndex: Number(reviewRunMarker.turnStartMessageIndex),
        turnBlocks: reviewTurnBlocks,
        reviewedPlanContent,
      }) as AgentMessage[]
    : latest.agentMessages;

  if (childAgentMessages !== latest.agentMessages) {
    const contextPatch = { agentMessages: childAgentMessages };
    if (input.sessionKey) latest.updateRuntimeForSession?.(input.sessionKey, contextPatch);
    if (!input.sessionKey || isSessionRuntimeActive(latest, input.sessionKey)) {
      input.setActiveState(contextPatch);
    }
  }
  if (childAgentMessages !== latest.agentMessages) {
    logStoreEvent("plan_approval_child_context_compacted", {
      sessionKey: input.sessionKey,
      turnId: input.planTurnId,
      parentRunId: reviewRunMarker?.runId || null,
      messagesBefore: latest.agentMessages.length,
      messagesAfter: childAgentMessages.length,
      canonicalUserMessageCount: canonicalReviewUserMessageCount,
      omittedRuntimeMessages: Math.max(0, latest.agentMessages.length - childAgentMessages.length),
      reviewedPlanChars: reviewedPlanContent.length,
    });
  }

  let submissionStarted = false;
  let submissionError: string | null = null;
  try {
    submissionStarted = latest.sendMessage(prompt, undefined, {
      hidden: true,
      createVisibleTurnForHiddenMessage: false,
      reuseCurrentTurn: true,
      turnIdOverride: input.planTurnId,
      preservePlanState: true,
      // Approval starts a new execute run. The reviewed Plan remains durable
      // scope/evidence provenance through preservePlanState; it is no longer a
      // second runtime mode that the tool layer has to reinterpret.
      resolvedIntent: "execute",
      ...(initialExecuteRecoveryState
        ? {
            forceExecuteRecoveryMode: initialExecuteRecoveryState.mode,
            forceExecuteRecoveryState: initialExecuteRecoveryState,
          }
        : {}),
      executionConsentGranted: false,
      parentRunIdOverride: input.handoff.parentRunId || undefined,
      runIdOverride: input.handoff.executionRunId,
      planExecutionLeaseId: executionLease.executionLeaseId,
      planExecutionInstructionHash: executionLease.instructionHash,
      skipIntentResolution: true,
      intentSummary: language === "zh"
        ? "用户已批准计划，MAIN 将在当前回合中按 plan.md 落地。"
        : "The user approved the plan; MAIN will execute plan.md in the current turn.",
    }) === true;
  } catch (error) {
    submissionError = error instanceof Error ? error.message : String(error);
  }
  if (!submissionStarted) {
    releasePlanExecutionDispatch(executionLease.executionLeaseId);
    const failedAt = Date.now();
    const failedSnapshot = input.get();
    const failedLifecycle = failedSnapshot.planLifecycle;
    const ownsFailedReservation =
      failedLifecycle.status === "handoff_pending" &&
      failedLifecycle.executionLease?.executionLeaseId === executionLease.executionLeaseId &&
      failedLifecycle.executionLease.executionRunId === input.handoff.executionRunId &&
      failedLifecycle.executionLease.parentRunId === input.handoff.parentRunId &&
      failedLifecycle.approvalLease?.leaseId === input.handoff.approvalLeaseId &&
      isPlanApprovalLeaseBoundToState(failedLifecycle);
    const failedDispatchTransition = ownsFailedReservation
      ? reducePlanLifecycle(failedLifecycle, {
          type: "pause",
          expectedVersion: failedLifecycle.version,
          at: failedAt,
          pause: {
            reason: "plan_execution_dispatch_failed",
            resultKind: "error",
            resumeCondition: "explicit_resume",
          },
        })
      : null;
    const reservedAttemptPaused = !!failedDispatchTransition &&
      failedDispatchTransition.disposition !== "rejected" &&
      failedDispatchTransition.state.status === "paused";
    const rollbackPatch = {
      ...(reservedAttemptPaused
        ? { planLifecycle: failedDispatchTransition.state }
        : {}),
      isPlanApproved: false,
      currentTurnExecutionConsent: { turnId: null, granted: false },
      pendingPlanApprovalHandoff: reservedAttemptPaused ? null : input.handoff,
      planApprovalExecutionStartedForTurnId: null,
      planStage: "ready_to_execute" as const,
      agentStatus: "idle" as const,
      isGenerating: false,
      abortController: null,
    };
    if (input.sessionKey) {
      failedSnapshot.updateRuntimeForSession?.(input.sessionKey, rollbackPatch);
    }
    input.setActiveState(rollbackPatch);
    latest.updateConversationTurn(input.planTurnId, {
      status: "paused",
      summary: language === "zh"
        ? "计划已批准，但当前回合执行启动失败，可从计划面板重试。"
        : "Plan approved, but execution failed to start in the current turn and can be retried from the Plan panel.",
    });
    logStoreEvent("plan_approval_same_turn_execution_start_failed", {
      source: input.source,
      planTurnId: input.planTurnId,
      sessionKey: input.sessionKey,
      error: submissionError,
      pendingPreserved: !reservedAttemptPaused,
      lifecyclePaused: reservedAttemptPaused,
      conversationTurns: input.get().conversationTurns.length,
    });
    return false;
  }

  logStoreEvent("plan_approval_same_turn_execution_restarted", {
    source: input.source,
    planTurnId: input.planTurnId,
    executionTurnId: input.planTurnId,
    currentTurnStatus: currentTurn?.status ?? null,
    agentStatus: input.get().agentStatus,
    isGenerating: input.get().isGenerating,
    pendingPlanApprovalHandoff: input.get().pendingPlanApprovalHandoff,
    conversationTurns: input.get().conversationTurns.length,
    sessionKey: input.sessionKey,
    workspace: latest.currentWorkspace || null,
  });
  return true;
}

async function hydrateExistingPlanArtifactsForWorkspace(
  workspace: string,
  language: "zh" | "en",
) {
  let availablePaths: string[] = [];
  const actualPathByCanonicalPath = new Map<string, string>();
  try {
    const entries = await listDirectory(".MAIN/plans", workspace || undefined);
    const expectedByFileName = new Map(
      PLAN_ARTIFACT_PATHS.map((path) => [path.split("/").pop()?.toLowerCase() || "", path]),
    );
    const fileNames = new Set(
      entries
        .filter((entry) => !entry.is_dir)
        .map((entry) => {
          const fileName = entry.name.toLowerCase();
          const expectedPath = expectedByFileName.get(fileName);
          if (expectedPath) {
            actualPathByCanonicalPath.set(
              expectedPath.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase(),
              `.MAIN/plans/${entry.name}`,
            );
          }
          return fileName;
        }),
    );
    availablePaths = PLAN_ARTIFACT_PATHS.filter((path) => {
      const fileName = path.split("/").pop()?.toLowerCase() || "";
      return fileNames.has(fileName);
    });
  } catch {
    try {
      await listDirectory("", workspace || undefined);
      availablePaths = [];
    } catch {
      availablePaths = [...PLAN_ARTIFACT_PATHS];
    }
  }

  return hydratePlanArtifactsFromReader(
    (path) => {
      const canonicalPath = path.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
      return readFile(actualPathByCanonicalPath.get(canonicalPath) || path, workspace || undefined);
    },
    language,
    Date.now(),
    { availablePaths },
  );
}

/** Helper to keep Skill content from teaching hidden-thinking tags as an output channel. */
function normalizeSkillContent(content: string): string {
  if (!content) return content;
  return content
    .replace(/<\/?(thought|thinking|reasoning|analysis)>/gi, "");
}

const sessionSyncMiddleware =
  (config: StateCreator<AppState, [], []>): StateCreator<AppState, [], []> =>
  (set, get, api) => {
    const customSet: typeof set = (patchOrUpdater, replace) => {
      (set as any)((s: AppState) => {
        const patch =
          typeof patchOrUpdater === "function"
            ? (patchOrUpdater as (state: AppState) => Partial<AppState>)(s)
            : patchOrUpdater;
        // A Zustand updater that returns the current Store object is a semantic
        // no-op. Treating it as an authored patch would feed every runtime field
        // back through the Session synchronizer and replace the opaque owner CAS
        // token. Preserve explicit `replace=true` restores unchanged.
        if (patch === s && replace !== true) return {};
        const currentSessionKey = resolveSessionRuntimeKey(
          resolveSessionWorkspaceKey(s.currentWorkspace),
          s.currentSessionId,
        );
        const nextWorkspace = patch.currentWorkspace !== undefined ? patch.currentWorkspace : s.currentWorkspace;
        const nextSessionId = patch.currentSessionId !== undefined ? patch.currentSessionId : s.currentSessionId;
        const sessionKey = resolveSessionRuntimeKey(resolveSessionWorkspaceKey(nextWorkspace), nextSessionId);
        const runtimePatch = pickSessionRuntimePatch(patch);
        // A patch that changes the visible Session owner is a UI/bootstrap
        // transition, not an implicit publication to the destination runtime.
        // Destination runtime state must be restored or written explicitly via
        // runtimeBySessionKey/updateRuntimeForSession; inferring ownership from
        // the post-transition key can overwrite a live background Session.
        const changesSessionOwner = currentSessionKey !== sessionKey ||
          (!!patch.planLifecycle && s.planLifecycle.sessionKey !== UNBOUND_PLAN_SESSION_KEY &&
            (patch.planLifecycle.sessionKey !== s.planLifecycle.sessionKey ||
             patch.planLifecycle.sessionEpoch !== s.planLifecycle.sessionEpoch));
        if ((changesSessionOwner || nextWorkspace !== s.currentWorkspace) &&
            s.fullAccess && patch.fullAccess === undefined) {
          return { ...patch, fullAccess: false };
        }
        if (sessionKey && !changesSessionOwner && Object.keys(runtimePatch).length > 0) {
          const byKey = patch.runtimeBySessionKey ?? s.runtimeBySessionKey;
          const cached = byKey[sessionKey];
          // An admitted FIFO submission can have an owner token before a
          // lifecycle is hydrated. Only invalidate a *known* foreign owner.
          const bound = cached?.planLifecycle;
          const owner = patch.planLifecycle ?? s.planLifecycle;
          const foreign = bound && bound.sessionKey !== UNBOUND_PLAN_SESSION_KEY &&
            (bound.sessionKey !== sessionKey || (owner.sessionKey === sessionKey &&
              bound.sessionEpoch !== owner.sessionEpoch));
          const existing = cached && !foreign ? cached : createSessionRuntimeFromState(s);
          return {
            ...patch,
            runtimeBySessionKey: {
              ...byKey,
              [sessionKey]: {
                ...existing,
                ...runtimePatch,
              },
            },
          };
        }
        return patch;
      }, replace);
    };
    api.setState = customSet;
    return config(customSet, get, api);
  };

// Transient capability broker: envelopes never enter persisted Zustand state.
// They bridge the synchronous visible submit event to a next-paint Store call.

// Admission persistence is serialized per exact Session. This prevents a
// later A/B/C snapshot from overtaking an earlier one while still allowing
// unrelated Sessions to persist independently.
const workspaceInstructionAdmissionPipelines = new Map<string, Promise<void>>();
const managedProjectRulesRefreshes = new Map<string, Promise<void>>();
let automaticMcpDiscovery: { key: string; finishedAt?: number; promise: Promise<void> } | null = null;
const workspaceInstructionProjectionOwner =
  createWorkspaceInstructionProjectionOwner();
const workspaceInstructionAdmissionsByIdentity = new Map<
  string,
  Promise<WorkspaceInstructionAcceptance>
>();
const workspaceInstructionCancellationRedispatchBySession = new Map<
  string,
  Promise<SessionCancellationSettlement>
>();
interface WorkspaceInstructionCancellationFailure {
  sessionEpoch: string;
  receiptId: string;
  turnId: string;
  disposition: string;
}
const workspaceInstructionCancellationFailureBySession = new Map<
  string,
  WorkspaceInstructionCancellationFailure
>();
const WORKSPACE_INSTRUCTION_START_GRACE_MS = 250;
const workspaceInstructionStartingGraceByClaim = new Map<
  string,
  "scheduled" | "consumed"
>();
const workspaceInstructionStartingGraceTimeoutByClaim = new Map<
  string,
  ReturnType<typeof setTimeout>
>();

function clearWorkspaceInstructionStartingGrace(claimId: string): void {
  const timeoutId = workspaceInstructionStartingGraceTimeoutByClaim.get(claimId);
  if (timeoutId !== undefined) clearTimeout(timeoutId);
  workspaceInstructionStartingGraceTimeoutByClaim.delete(claimId);
  workspaceInstructionStartingGraceByClaim.delete(claimId);
}

function createWorkspaceRuntimeIdentity(prefix: string, at = Date.now()): string {
  const randomPart = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2, 12);
  return `${prefix}-${at}-${randomPart}`;
}

function enqueueWorkspaceInstructionAdmission<T>(
  sessionKey: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = workspaceInstructionAdmissionPipelines.get(sessionKey) || Promise.resolve();
  const current = previous.catch(() => undefined).then(task);
  const settled = current.then(() => undefined, () => undefined);
  workspaceInstructionAdmissionPipelines.set(sessionKey, settled);
  void settled.finally(() => {
    if (workspaceInstructionAdmissionPipelines.get(sessionKey) === settled) {
      workspaceInstructionAdmissionPipelines.delete(sessionKey);
    }
  });
  return current;
}

// ── The Store ─────────────────────────────────────────────────────────

const pendingApprovedPlanFollowups = new Map<string, { sessionKey: string; turnId: string }>();
const pendingPlanReviewDecisions = new Set<string>();
const pendingQueueActions = new Set<string>();
const memberGuidanceAuthority = Symbol("member-guidance");

function isCurrentPlanReview(state: AppState, expected: PlanReviewResolutionIdentity): boolean {
  const request = state.activeActionRequest;
  const marker = state.harnessRunMarker;
  return request?.kind === "plan_review" && request.status === "pending" &&
    isExactPlanReviewResolutionIdentity(request, expected) &&
    isSessionRuntimeActive(state, request.sessionKey) &&
    (!request.sessionEpoch || resolveActiveSessionPlanLifecycleEpoch(state, request.sessionKey) === request.sessionEpoch) &&
    state.currentTurnId === request.turnId && marker?.status === "paused" &&
    marker.sessionKey === request.sessionKey && marker.turnId === request.turnId &&
    getHarnessActionRunId(marker) === request.runId &&
    (marker.parentRunId || null) === (request.parentRunId || null);
}

function hasQueuedPlanReviewRevision(state: AppState, request: PlanReviewActionRequest): boolean {
  return state.workspaceTurnQueue?.entries.some(({ instruction, status }) =>
    status === "queued" && instruction.source === "plan_adjustment" &&
    instruction.sessionKey === request.sessionKey &&
    (!request.sessionEpoch || instruction.sessionEpoch === request.sessionEpoch) &&
    isExactPlanReviewResolutionIdentity(request,
      instruction.payload.dispatchHints?.replacePlanReview as unknown as PlanReviewResolutionIdentity | undefined),
  ) ?? false;
}

async function submitApprovedWorkPlanFollowup(
  get: () => AppState,
  sourceTurnId: string,
  authority: RuntimeV2PlanAuthority,
  intent: "execute" | "plan",
): Promise<boolean> {
  const state = get();
  const source = getContinuableApprovedWorkPlan(state, sourceTurnId);
  const sessionKey = source?.reference.turn.sessionKey;
  if (!source || !sameWorkPlanAuthority(source.reference.authority, authority) ||
      isPlanCleanupPending(state.planFileAvailability, sessionKey) ||
      state.isGenerating || state.abortController || state.activeActionRequest?.status === "pending" ||
      state.workspaceTurnQueue?.entries.length || !["idle", "error"].includes(state.agentStatus)) return false;
  const key = source.reference.approvalEventId;
  if (pendingApprovedPlanFollowups.has(key)) return false;
  const en = state.config.language === "en";
  pendingApprovedPlanFollowups.set(key, { sessionKey: source.reference.turn.sessionKey, turnId: sourceTurnId });
  try {
    const reference = source.commit.artifact.documentRef;
    if (reference && !await state.verifyPlanDocumentAvailable(reference)) return false;
    if (get().getCurrentSessionKey() !== sessionKey) return false;
    const result = await state.acceptWorkspaceInstruction({
      text: intent === "execute" ? (en ? "Continue the approved plan" : "继续完成计划方案")
        : (en ? "Review and revise the approved plan" : "复核变化并修订原计划"),
      source: "plan_adjustment",
      dispatchHints: JSON.parse(JSON.stringify({
        approvedPlanContinuation: { ...source.reference, ...(intent === "plan" ? { revise: true } : {}) },
        resolvedIntent: intent,
        runtimeIntentOverride: intent,
        preservePlanState: true,
        subagentPreference: state.preferSubagents ? "preferred" : "unspecified",
        turnTitle: en ? (intent === "execute" ? "Continue approved plan" : "Review plan changes")
          : (intent === "execute" ? "继续完成计划方案" : "复核计划变化"),
      })),
    });
    return result.accepted;
  } finally {
    pendingApprovedPlanFollowups.delete(key);
  }
}

const selectLocalPreferences = createPersistedAppStateSelector();
const jsonPreferencesStorage = createJSONStorage<Partial<AppState>>(() => window.localStorage);
let lastPreferencesWrite: StorageValue<Partial<AppState>> | undefined;
const localPreferencesStorage: PersistStorage<Partial<AppState>> | undefined = jsonPreferencesStorage && {
  getItem(name) {
    lastPreferencesWrite = undefined;
    return jsonPreferencesStorage.getItem(name);
  },
  setItem(name, value) {
    if (lastPreferencesWrite?.state === value.state && lastPreferencesWrite.version === value.version) return;
    jsonPreferencesStorage.setItem(name, value);
    lastPreferencesWrite = value;
  },
  removeItem(name) {
    lastPreferencesWrite = undefined;
    return jsonPreferencesStorage.removeItem(name);
  },
};

function buildRefreshWorkspaceAdmission(
  get: () => AppState,
  associatedPaths: readonly string[],
): NonNullable<Parameters<typeof startSubmitAsyncWorkflowRun<AppState, AbortController>>[0]["refreshWorkspaceAdmission"]> {
  return async (workspace, userPrompt, options) => {
    if (workspace) await get().refreshManagedProjectRules(workspace);
    const canRefresh = options.mcp !== "cached";
    const discover = () => Promise.race([get().refreshMcpDiscovery(), new Promise<void>(resolve => setTimeout(resolve, 800))]);
    const discovery = options.mcp === "discover" ? discover() : null;
    const admissionState = get();
    const freezeMcp = () => resolveWorkspaceMcpView({
      workspace,
      manualServers: get().mcpServers,
      manualTools: get().mcpDiscoveredTools,
      manualToolServerMap: get().mcpToolServerMap,
      disabledToolKeys: normalizeMcpRoutingConfig(get().config.mcpRouting).disabledToolKeys,
      planObservationsAllowed: isRiskAutoExecutable("external_read", normalizeToolPermissionPolicy(get().config.toolPermissionPolicy)),
    });
    const normalizedAssociatedPaths = [...associatedPaths];
    if (!String(workspace || "").trim()) {
      await discovery;
      return {
        instructions: await get().refreshInstructionAndHookState(
          normalizedAssociatedPaths,
          { workspace, projectToUi: false, userPrompt },
        ),
        baseline: null,
        mcpSnapshot: await bindWorkspaceUnityMcpView(freezeMcp(), undefined),
        warnings: [],
      };
    }
    const snapshot = await resolveWorkspaceAdmissionSnapshot({
      workspace,
      skills: admissionState.skills,
      externalSkillSelections: admissionState.externalSkillSelections,
      externalSkillSources: admissionState.externalSkillSources,
      associatedPaths: normalizedAssociatedPaths,
      userPrompt,
      includeProjectBaseline: options.includeProjectBaseline,
      io: workspaceAdmissionIpcIo,
    });
    const refreshedMetadata = canRefresh && !options.includeProjectBaseline
      ? await buildProjectBaselineContext({ workspace, io: projectBaselineIpcIo, metadataOnly: true }).catch(() => null)
      : null;
    const baseline = snapshot.baseline || (refreshedMetadata?.anchors.length ? refreshedMetadata : null);
    const editorVersion = options.avoidUnityEditor ? undefined : baseline?.facts.runtimes.find(fact => fact.name === "unity")?.version;
    // Scoped reads reuse the local catalog. Only an actual editor project
    // needs a new live binding. Never expose unbound editor operations.
    const refresh = discovery || (canRefresh && editorVersion ? discover() : null);
    if (!refresh) return {
      instructions: snapshot.instructions,
      baseline,
      mcpSnapshot: await bindWorkspaceUnityMcpView(freezeMcp(), undefined),
      warnings: snapshot.warnings.map((warning) => `${warning.code}: ${warning.message}`),
    };
    await refresh;
    const mcpView = freezeMcp();
    const boundMcp = await Promise.race([
      bindWorkspaceUnityMcpView(mcpView, editorVersion),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 800)),
    ]) || Object.freeze({ ...await bindWorkspaceUnityMcpView(mcpView, undefined), unityMcpProbe: "timeout" as const });
    const mcpSnapshot = await bindWorkspaceUnityIntegration(boundMcp, editorVersion, {
      tuanjie: !!baseline?.facts.runtimes.some(fact => fact.name === "tuanjie"),
      officialEnabled: () => get().config.unityOfficialMcpEnabled === true,
      signal: AbortSignal.timeout(10_000),
    });
    logStoreEvent("workspace_mcp_admitted", {
      workspace,
      configured: mcpView.mcpServers.length,
      discovered: mcpView.mcpDiscoveredTools.length,
      admitted: mcpSnapshot.mcpDiscoveredTools.length,
      boundEditors: Object.keys(mcpSnapshot.unityBindings || {}).length,
      unityOfficialMcp: !!mcpSnapshot.unityOfficialMcp,
      unityCliConsole: !!mcpSnapshot.unityCliConsole,
      unityCliCommands: mcpSnapshot.unityCliCatalog?.commands.length,
      unityAvailability: workspaceUnityAvailability(mcpSnapshot, workspace),
    });
    return {
      instructions: snapshot.instructions,
      baseline,
      mcpSnapshot,
      warnings: snapshot.warnings.map((warning) =>
        `${warning.code}: ${warning.message}`
      ),
    };
  };
}

let fileViewerRequestId = 0;

// Reuse the same action implementations for the desktop and for an explicitly
// bound Session. Factory construction itself does not create or hydrate a Store.
const createAppState = (
  set: Parameters<StateCreator<AppState>>[0],
  get: () => AppState,
): AppState => ({
  // Config Slice
  ...createConfigSlice(set, get),

  // Chat
  messages: [],
  isGenerating: false,
  abortController: null,
  closeTurnAsCanceled: (turnId, options) => {
    const current = get();
    const turn = current.conversationTurns.find((candidate) => candidate.id === turnId);
    if (!turn) return false;
    const language = current.config.language === "en" ? "en" : "zh";
    const reason = String(options?.reason || "user_cancelled").trim() || "user_cancelled";
    const message = String(options?.message || "").trim() || (
      language === "en"
        ? "This turn was canceled by the user and is now closed."
        : "用户已取消，本回合已完成收口。"
    );
    const scopeKey = resolveSessionWorkspaceKey(current.currentWorkspace);
    const sessionKey = resolveSessionRuntimeKey(scopeKey, current.currentSessionId);
    if (!sessionKey) return false;
    const pendingCancellation = getPendingSessionCancellation(sessionKey);
    if (pendingCancellation) {
      logStoreEvent("canceled_turn_transaction_already_pending", {
        sessionKey,
        requestedTurnId: turnId,
        pendingTurnId: pendingCancellation.turnId,
      });
      return true;
    }
    const ownedActionRequest = current.activeActionRequest?.sessionKey === sessionKey &&
      current.activeActionRequest.turnId === turnId
        ? current.activeActionRequest
        : null;
    const ownedMarker = current.harnessRunMarker?.sessionKey === sessionKey &&
      current.harnessRunMarker.turnId === turnId
        ? current.harnessRunMarker
        : null;
    const ownerRunId = ownedActionRequest?.runId || getHarnessActionRunId(ownedMarker);
    const ownerParentRunId = ownedActionRequest?.parentRunId || ownedMarker?.parentRunId || null;
    const controlPlaneFence = captureCanceledTurnControlPlaneFence({
      state: current,
      sessionKey,
      turnId,
      runId: ownerRunId,
    });
    const capturedQueue = options?.returnQueuedMessages && scopeKey !== GLOBAL_CHAT_KEY &&
      current.workspaceTurnQueue?.sessionKey === sessionKey && current.workspaceTurnQueue.entries.length
      ? current.workspaceTurnQueue : null;
    const pendingAdmissions = capturedQueue ? workspaceInstructionAdmissionPipelines.get(sessionKey) : undefined;
    const projectQueueAfterCancellation = capturedQueue
      ? (state: AppState) => projectWorkspaceQueueReturn(state, capturedQueue, "edit", turnId)
      : undefined;
    const {
      sessionGet,
      sessionSet,
      getSessionRevisionToken,
      hasSessionRuntimeOwnership,
      publishOwnerScopedRuntimeProjection,
    } = createSubmitSessionRuntimeController<AppState, SessionRuntimeState>({
      get,
      set,
      runSessionKey: sessionKey,
      createRuntimeFromState: createSessionRuntimeFromState,
      pickRuntimePatch: pickSessionRuntimePatch,
      normalizePatch: (patch) =>
        normalizeTaskFlowPatchForConsumedReplyOptions(patch as Record<string, unknown>),
      derivePlanStageFromArtifacts,
      createDefaultCurrentTurnState,
      logStoreEvent,
    });

    let memberStops: Promise<void> | undefined;
    const cancellationStart = beginSessionCancellation(sessionKey, turnId, async () => {
      if (memberStops) await memberStops;
      if (pendingAdmissions) await pendingAdmissions;
      const result = await commitCanceledTurn({
        sessionKey,
        scopeKey,
        sessionId: current.currentSessionId,
        turnId,
        runId: ownerRunId,
        parentRunId: ownerParentRunId,
        reason,
        message,
        controlPlaneFence,
        nextTaskId: () => get()._nextTaskId(),
        sessionGet,
        getSessionRevisionToken,
        isCurrent: hasSessionRuntimeOwnership,
        projectQueueAfterCancellation,
        persistProjection: (projectedState, options) => persistSubmitRuntimeProjection({
          state: projectedState,
          scopeKey,
          sessionId: current.currentSessionId,
          sanitizeTaskBlocksForPersist,
          buildRuntimeSnapshot: buildSessionRuntimeSnapshotFromStoreState,
          persistSessionRecord: saveProjectSession,
          isCurrent: options?.isCurrent,
          nowMs: Date.now,
        }),
        publishProjection: publishOwnerScopedRuntimeProjection,
        persistHarnessMarker: settleCanceledTurnHarnessProjection,
        log: logStoreEvent,
        nowMs: Date.now,
      });
      const settledState = sessionGet();
      const hasExistingTerminal = settledState.runtimeEvents.some((event) =>
        isTerminalTurnEvent(event) &&
        event.threadId === sessionKey &&
        event.turnId === turnId
      );
      const hasVisibleFinal = settledState.taskFlow.some((block) =>
        block.type === "agent" &&
        block.turnId === turnId &&
        block.visibility === "assistant_final"
      );
      const terminalSettled = result.disposition.startsWith("already_closed")
        ? hasExistingTerminal && hasVisibleFinal
        : hasCanceledTurnTerminalProjection({
            sessionKey,
            turnId,
            runtimeEvents: settledState.runtimeEvents,
            taskFlow: settledState.taskFlow,
          });
      logStoreEvent("canceled_turn_transaction_settled", {
        sessionKey,
        turnId,
        runId: result.cancellationRunId,
        committed: result.committed,
        disposition: result.disposition,
        attempts: result.attempts,
        terminalSettled,
      });
      return {
        sessionKey,
        turnId,
        terminalSettled,
        disposition: result.disposition,
      };
    }, {
      maxReconciliationAttempts: 2,
      reconcile: async ({ attempt, previousSettlement, error }) => {
        logStoreEvent("canceled_turn_reconciliation_started", {
          sessionKey,
          turnId,
          attempt,
          previousDisposition: previousSettlement?.disposition || null,
          error: error instanceof Error ? error.message : error ? String(error) : null,
        });
        return reconcileCanceledTurnWithLatestRuntime({
          getState: get,
          setState: set,
          sessionKey,
          scopeKey,
          sessionId: current.currentSessionId,
          turnId,
          runId: ownerRunId,
          parentRunId: ownerParentRunId,
          reason,
          message,
          controlPlaneFence,
          nextTaskId: () => get()._nextTaskId(),
          projectQueueAfterCancellation,
        });
      },
    });
    if (!cancellationStart.started) return true;
    memberStops = stopCollaborationForTurn(sessionGet, sessionSet, scopeKey, sessionKey, turnId);

    // The fence above must exist before revoking any transient control-plane
    // capability. Keep the Turn visibly running/paused until commitCanceledTurn
    // has durably persisted (or explicitly selected memory fallback) and the
    // owner-scoped terminal projection publishes idle with the conclusion.
    if (current.currentTurnId === turnId) current.abortController?.abort();
    sessionSet((state) => {
      const action = state.activeActionRequest;
      const ownsAction = !!action &&
        action.sessionKey === sessionKey &&
        action.turnId === turnId &&
        (!ownerRunId || action.runId === ownerRunId);
      const ownsCurrentExecution = state.currentTurnId === turnId && (
        !ownerRunId ||
        getHarnessActionRunId(state.harnessRunMarker) === ownerRunId ||
        ownsAction
      );
      return {
        ...(ownsAction ? { activeActionRequest: null } : {}),
        ...(ownsAction || ownsCurrentExecution
          ? {
              pendingReviewResolve: null,
              pendingReviewTaskId: null,
              pendingToolCall: null,
            }
          : {}),
      };
    });
    return true;
  },
  continueSessionCollaboration: turnId => continueSessionCollaboration(get, turnId),
  recheckCollaborationStop: async turnId => {
    const state = get();
    const key = state.getCurrentSessionKey();
    if (!key || !state.currentWorkspace) return false;
    const check = stopCollaborationForTurn(get, set, state.currentWorkspace, key, turnId, true);
    if (!check) return false;
    await check;
    return get().conversationTurns.some(t => t.id === turnId && t.collaboration?.state === "stopped");
  },
  enableSessionCollaboration: (sessionKey, turnId) => {
    const state = get();
    if (!state.currentWorkspace || state.currentTurnId !== turnId || state.getCurrentSessionKey() !== sessionKey ||
        state.planLifecycle.sessionKey !== sessionKey || managedCaller(state, sessionKey, turnId) ||
        planningSessionTurn(state, turnId) ||
        !state.conversationTurns.some(t => t.id === turnId && !t.runtimeOutcome?.resultKind) ||
        (!state.isGenerating && state.agentStatus !== "running" && !state.activeActionRequest)) return false;
    const existing = state.conversationTurns.find(turn => turn.id === turnId)?.collaboration;
    if (existing && existing.state !== "active") return false;
    if (!existing) {
      const batch = newSessionCollaboration(turnId, Date.now());
      state.updateConversationTurn(turnId, { collaboration: batch });
      logCollaboration("enabled", { batch, origin: "running" });
    }
    return !!activeCollaboration(get(), turnId);
  },

  stopGeneration: (options) => {
    const { currentTurnId, agentStatus, abortController } = get();
    const clearCurrentTurnOptions = () => {
      if (!currentTurnId) return;
      set((s) => ({
        taskFlow: s.taskFlow.map((block) =>
          block.turnId === currentTurnId && block.type === "agent" && block.options?.length
            ? { ...block, options: undefined }
            : block,
        ),
      }));
    };
    clearCurrentTurnOptions();
    if (currentTurnId) {
      const fenced = get().closeTurnAsCanceled(currentTurnId, {
        reason: agentStatus === "pending_review" ? "review_cancelled" : "user_cancelled",
        returnQueuedMessages: options?.returnQueuedMessages !== false,
      });
      if (!fenced) abortController?.abort();
    } else {
      abortController?.abort();
      set({
        isGenerating: false,
        abortController: null,
        agentStatus: "idle",
        pendingRunDecision: null,
        pendingRunDecisionResolver: null,
      });
    }
  },

  // Layout
  showDiff: false,
  showPlanPanel: false,
  showTerminal: false,
  showFilePanel: false,
  fileViewerPath: "",
  fileViewerContent: "",
  fileViewerWindow: null,
  fileViewerError: "",
  fileViewerLoading: false,
  selectedDiffTaskId: null,
  selectedSubagentId: null,
  gitDiffPreview: null,
  rightPanelTab: "plan",
  rightPanelWidth: 450,
  setShowDiff: (v) => set({
    showDiff: v,
    showPlanPanel: v ? false : get().showPlanPanel,
    showTerminal: v ? false : get().showTerminal,
    rightPanelTab: v ? "diff" : get().rightPanelTab,
  }),
  setShowTerminal: (v) => set({
    showTerminal: v,
    showPlanPanel: v ? false : get().showPlanPanel,
    showDiff: v ? false : get().showDiff,
    rightPanelTab: v ? "terminal" : get().rightPanelTab,
  }),
  openFileTreePanel: () => set({
    showFilePanel: true,
    fileViewerPath: "",
    fileViewerContent: "",
    fileViewerWindow: null,
    fileViewerError: "",
    fileViewerLoading: false,
  }),
  openFileViewer: async (path, workspace, startLine) => {
    const { currentWorkspace, currentSessionId } = get();
    const targetWorkspace = workspace ?? currentWorkspace;
    if (!targetWorkspace || targetWorkspace !== currentWorkspace) return;
    const requestId = ++fileViewerRequestId;
    const requestedLine = startLine && Number.isSafeInteger(startLine) && startLine > 0 ? startLine : undefined;
    const isCurrent = () => {
      const state = get();
      return fileViewerRequestId === requestId && state.showFilePanel && state.fileViewerPath === path &&
        state.currentWorkspace === targetWorkspace && state.currentSessionId === currentSessionId;
    };
    set({
      showFilePanel: true,
      fileViewerPath: path,
      fileViewerContent: "",
      fileViewerWindow: null,
      fileViewerError: "",
      fileViewerLoading: true,
    });
    const previewStrategy = getFilePreviewStrategy({ path });
    if (previewStrategy.mode === "externalOnly") {
      set({ fileViewerContent: "", fileViewerWindow: null, fileViewerError: "", fileViewerLoading: false });
      return;
    }
    try {
      const isImage = isPreviewImage(path);
      const loadPreview = async (file: string) => {
        if (isImage) {
          const metadata = await getFileMetadata(file, targetWorkspace);
          return { path: metadata.path, window: null };
        }
        let window = await readFileWindow(file, targetWorkspace, requestedLine, undefined, 240, 12000);
        if (requestedLine && window.totalLines > 0 && requestedLine > window.totalLines && isCurrent()) {
          window = await readFileWindow(file, targetWorkspace, undefined, undefined, 240, 12000);
        }
        return { path: file, window };
      };
      let preview: Awaited<ReturnType<typeof loadPreview>>;
      try {
        preview = await loadPreview(path);
      } catch (error) {
        if (!isCurrent()) return;
        const message = error instanceof Error ? error.message : String(error);
        if (!message.startsWith(isImage ? "FILE_METADATA_NOT_FOUND:" : "READ_TARGET_NOT_FOUND:") ||
          !/^[\p{L}\p{M}\p{N}_. -]+$/u.test(path) || path === "." || path === "..") throw error;
        const matches = (await globSearch(`**/${path}`, targetWorkspace, true)).filter((candidate) =>
          candidate !== path && candidate.split("/").pop() === path,
        );
        if (!isCurrent()) return;
        if (!matches.length) throw error;
        if (matches.length > 1) {
          throw new Error(get().config.language === "en"
            ? `Several workspace files are named ${path}. Use the full path.`
            : `工作区中有多个名为 ${path} 的文件，请使用完整路径。`);
        }
        preview = await loadPreview(matches[0]);
      }
      if (!isCurrent()) return;
      set({
        fileViewerPath: preview.path,
        fileViewerContent: preview.window?.content ?? "",
        fileViewerWindow: preview.window,
        fileViewerError: "",
        fileViewerLoading: false,
      });
    } catch (error) {
      if (!isCurrent()) return;
      set({
        fileViewerContent: "",
        fileViewerWindow: null,
        fileViewerError: error instanceof Error ? error.message : String(error),
        fileViewerLoading: false,
      });
    }
  },
  loadNextFileViewerWindow: async () => {
    const state = get();
    const path = state.fileViewerPath;
    const targetWorkspace = state.currentWorkspace;
    const nextStartLine = state.fileViewerWindow?.nextStartLine;
    if (!path || !targetWorkspace || !nextStartLine || state.fileViewerLoading) return;
    const requestId = fileViewerRequestId;
    const isCurrent = () => {
      const latest = get();
      return fileViewerRequestId === requestId && latest.showFilePanel && latest.fileViewerPath === path &&
        latest.currentWorkspace === targetWorkspace && latest.currentSessionId === state.currentSessionId;
    };
    set({ fileViewerLoading: true, fileViewerError: "" });
    try {
      const windowResult = await readFileWindow(path, targetWorkspace, nextStartLine, undefined, 240, 12000);
      if (!isCurrent()) return;
      set((s) => ({
        fileViewerContent: [s.fileViewerContent, windowResult.content].filter(Boolean).join("\n"),
        fileViewerWindow: {
          ...windowResult,
          startLine: s.fileViewerWindow?.startLine ?? windowResult.startLine,
          endLine: windowResult.endLine,
          content: [s.fileViewerWindow?.content || s.fileViewerContent, windowResult.content].filter(Boolean).join("\n"),
          returnedChars: (s.fileViewerWindow?.returnedChars ?? s.fileViewerContent.length) + windowResult.returnedChars,
        },
        fileViewerError: "",
        fileViewerLoading: false,
      }));
    } catch (error) {
      if (!isCurrent()) return;
      set({
        fileViewerError: error instanceof Error ? error.message : String(error),
        fileViewerLoading: false,
      });
    }
  },
  clearFileViewer: () => set({
    fileViewerPath: "",
    fileViewerContent: "",
    fileViewerWindow: null,
    fileViewerError: "",
    fileViewerLoading: false,
    showFilePanel: true,
  }),
  closeFilePanel: () => set({
    showFilePanel: false,
    fileViewerPath: "",
    fileViewerContent: "",
    fileViewerWindow: null,
    fileViewerError: "",
    fileViewerLoading: false,
  }),
  openDiffForTask: (taskId) => {
    const task = get().taskFlow.find((block) => block.type === "tool" && block.id === taskId && !!block.diff);
    if (!task || task.type !== "tool" || !task.diff) return;

    set({
      selectedDiffTaskId: taskId,
      gitDiffPreview: null,
      showDiff: true,
      showPlanPanel: false,
      showTerminal: false,
      rightPanelTab: "diff",
    });
  },
  openGitDiffPreview: (entries, sourceLabel) => {
    set({
      gitDiffPreview: { entries, sourceLabel },
      selectedDiffTaskId: null,
      showDiff: true,
      showPlanPanel: false,
      showTerminal: false,
      rightPanelTab: "diff",
    });
  },
  clearGitDiffPreview: () => set({ gitDiffPreview: null }),
  ensurePlanArtifactsHydratedForWorkspace: async (options: { openPanel?: boolean; reason?: string } = {}) => {
    const state = get();
    const hydrationWorkspace = state.currentWorkspace;
    const hydrationSessionKey = resolveSessionRuntimeKey(
      resolveSessionWorkspaceKey(hydrationWorkspace),
      state.currentSessionId,
    );
    const hydrationSessionEpoch = resolveActiveSessionPlanLifecycleEpoch(
      state,
      hydrationSessionKey,
    );
    const cleanupScope = planCleanupScope(hydrationSessionKey) || hydrationWorkspace;
    const cleanupGeneration = state.planFileAvailability.cleanupGenerations.get(cleanupScope);
    if (state.planFileAvailability.pendingScopes.has(cleanupScope)) return false;
    const language = state.config.language === "en" ? "en" : "zh";
    const alreadyHasPlanState =
      state.planArtifacts.length > 0 ||
      state.planTasks.length > 0 ||
      state.planStage !== "idle" ||
      state.planLifecycle.status !== "empty";

    const openPanelPatch = options.openPanel
      ? {
          showPlanPanel: true,
          showDiff: false,
          showTerminal: false,
          rightPanelTab: "plan" as const,
        }
      : {};

    const sessionDocument = resolveSessionPlanDocument(state.conversationTurns, {
      sessionKey: hydrationSessionKey,
      sessionEpoch: hydrationSessionEpoch,
      isDocumentAvailable: reference => isPlanDocumentAvailable(state.planFileAvailability, reference),
    });
    const currentTurn = state.conversationTurns.find(turn => turn.id === state.currentTurnId) ||
      state.conversationTurns[state.conversationTurns.length - 1];
    const hasLivePreview = options.openPanel && currentTurn && isPlanConversationTurn(currentTurn) &&
      currentTurn.id !== state.clearedPlanTurnId && isPlanDocumentAvailable(state.planFileAvailability, currentTurn.planDocument) &&
      isPlanPreviewAvailable(state.planFileAvailability, hydrationSessionKey, hydrationSessionEpoch, currentTurn.id) &&
      selectLatestPlanCandidatePreview(state.taskFlow.filter(block => block.turnId === currentTurn.id));
    if (alreadyHasPlanState || sessionDocument || hasLivePreview) {
      if (options.openPanel && sessionDocument?.planDocument && !await state.verifyPlanDocumentAvailable(sessionDocument.planDocument)) {
        if (get().getCurrentSessionKey() === hydrationSessionKey) await get().reconcileCurrentPlanFiles();
        return false;
      }
      const latest = get();
      if (latest.getCurrentSessionKey() !== hydrationSessionKey ||
          resolveActiveSessionPlanLifecycleEpoch(latest, hydrationSessionKey) !== hydrationSessionEpoch ||
          latest.planFileAvailability.cleanupGenerations.get(cleanupScope) !== cleanupGeneration) return false;
      if (options.openPanel) set(openPanelPatch);
      return true;
    }

    if (!state.currentWorkspace.trim()) {
      return false;
    }

    let hydrated: Awaited<ReturnType<typeof hydrateExistingPlanArtifactsForWorkspace>> | null = null;
    try {
      hydrated = await hydrateExistingPlanArtifactsForWorkspace(hydrationWorkspace, language);
    } catch {
      hydrated = null;
    }
    const stateAfterHydrationRead = get();
    const liveSessionKey = resolveSessionRuntimeKey(
      resolveSessionWorkspaceKey(stateAfterHydrationRead.currentWorkspace),
      stateAfterHydrationRead.currentSessionId,
    );
    const liveSessionEpoch = resolveActiveSessionPlanLifecycleEpoch(
      stateAfterHydrationRead,
      liveSessionKey,
    );
    if (
      stateAfterHydrationRead.currentWorkspace !== hydrationWorkspace ||
      liveSessionKey !== hydrationSessionKey ||
      !hydrationSessionEpoch ||
      liveSessionEpoch !== hydrationSessionEpoch ||
      stateAfterHydrationRead.planFileAvailability.cleanupGenerations.get(cleanupScope) !== cleanupGeneration
    ) {
      logStoreEvent("plan_workspace_hydration_skipped_stale_owner", {
        workspace: hydrationWorkspace || null,
        sessionKey: hydrationSessionKey,
        liveWorkspace: stateAfterHydrationRead.currentWorkspace || null,
        liveSessionKey,
        hydrationSessionEpoch,
        liveSessionEpoch,
        reason: options.reason || "open_plan_panel",
      });
      return false;
    }

    const hasHydratedData = !!hydrated && (hydrated.artifacts.length > 0 || hydrated.tasks.length > 0);
    if (!hydrated || !hasHydratedData) {
      logStoreEvent("plan_workspace_hydration_empty", {
        workspace: state.currentWorkspace || null,
        reason: options.reason || "open_plan_panel",
      });
      return false;
    }
    const hydratedPlan = hydrated;

    set((s) => {
      const scopedSessionKey = resolveSessionRuntimeKey(
        resolveSessionWorkspaceKey(s.currentWorkspace),
        s.currentSessionId,
      );
      const scopedSessionEpoch = resolveActiveSessionPlanLifecycleEpoch(s, scopedSessionKey);
      if (
        s.currentWorkspace !== hydrationWorkspace ||
        scopedSessionKey !== hydrationSessionKey ||
        !hydrationSessionEpoch ||
        scopedSessionEpoch !== hydrationSessionEpoch ||
        s.planFileAvailability.cleanupGenerations.get(cleanupScope) !== cleanupGeneration
      ) {
        return {};
      }
      const liveAlreadyHasPlanState =
        s.planArtifacts.length > 0 ||
        s.planTasks.length > 0 ||
        s.planStage !== "idle" ||
        s.planLifecycle.status !== "empty";
      if (liveAlreadyHasPlanState) return openPanelPatch;

      const nextStage = derivePlanStageFromArtifacts(
        hydratedPlan.artifacts,
        hydratedPlan.tasks,
        false,
        s.planStage,
      );
      const threadId =
        resolveSessionRuntimeKey(resolveSessionWorkspaceKey(s.currentWorkspace), s.currentSessionId) ||
        "default";
      const timestampMs = Date.now();
      const ownerLifecycle =
        s.planLifecycle.sessionKey === threadId &&
        s.planLifecycle.sessionEpoch === hydrationSessionEpoch
        ? s.planLifecycle
        : createPlanLifecycleState({
            sessionKey: threadId,
            sessionEpoch: hydrationSessionEpoch,
            updatedAt: timestampMs,
          });
      const lifecycleTransition = reducePlanLifecycle(ownerLifecycle, {
        type: "hydrate_discovery",
        expectedVersion: ownerLifecycle.version,
        at: timestampMs,
        planTurnId: s.currentTurnId || null,
        artifactIdentity: buildPlanApprovalIdentity(hydratedPlan.artifacts),
      });
      const nextEvent = withEventSchema({
        type: "plan_state_hydrated",
        threadId,
        turnId: s.currentTurnId || undefined,
        timestampMs,
        reason: options.reason || "open_plan_panel",
        taskCount: hydratedPlan.tasks.length,
        artifactPaths: hydratedPlan.artifacts.map((artifact) => artifact.path),
      });

      return {
        planArtifacts: hydratedPlan.artifacts,
        planTasks: hydratedPlan.tasks,
        isPlanApproved: false,
        planStage: nextStage,
        planLifecycle: lifecycleTransition.disposition === "rejected"
          ? ownerLifecycle
          : lifecycleTransition.state,
        ...openPanelPatch,
        runtimeEvents: appendRuntimeEvent(s.runtimeEvents, nextEvent),
      };
    });
    logStoreEvent("plan_workspace_hydrated_for_panel", {
      workspace: state.currentWorkspace || null,
      reason: options.reason || "open_plan_panel",
      artifacts: hydratedPlan.artifacts.map((artifact) => artifact.path),
      taskCount: hydratedPlan.tasks.length,
      promotedToExecuting: false,
    });
    return true;
  },
  openPlanWorkspacePanel: async () =>
    get().ensurePlanArtifactsHydratedForWorkspace({
      openPanel: true,
      reason: "open_plan_panel",
    }),
  setRightPanelTab: (tab) => {
    if (tab === "plan") {
      void get().openPlanWorkspacePanel();
      return;
    }
    set({
      rightPanelTab: tab,
      showPlanPanel: false,
      showDiff: tab === "diff",
      showTerminal: tab === "terminal",
    });
  },
  openRightPanelTab: (tab) => get().setRightPanelTab(tab),
  openSubagentsPanel: (subagentId) => set({
    rightPanelTab: "subagents",
    showPlanPanel: false,
    showDiff: false,
    showTerminal: false,
    ...(subagentId ? { selectedSubagentId: subagentId } : {}),
  }),
  selectSubagent: (subagentId) => set({ selectedSubagentId: subagentId }),
  stopSubagent: (subagentId) => {
    const canceled = cancelSubagentRun(subagentId);
    logStoreEvent("subagent_cancel_requested", { subagentId, controllerFound: canceled });
    if (canceled) return true;
    const run = projectSubagentRuns(get().runtimeEvents).find((candidate) => candidate.id === subagentId);
    if (!run || !isSubagentActiveStatus(run.status)) return false;
    const timestampMs = Date.now();
    const error = "SUBAGENT_RUNTIME_CONTROLLER_MISSING: the live controller no longer exists; the stale record was closed.";
    set((state) => ({
      runtimeEvents: appendRuntimeEvent(
        appendRuntimeEvent(state.runtimeEvents, withEventSchema({
          type: "subagent.updated",
          threadId: run.threadId,
          turnId: run.parentTurnId,
          timestampMs,
          collaborationTaskId: run.collaborationTaskId,
          subagentId,
          runId: run.runId,
          parentRunId: run.parentRunId,
          patch: {
            status: "canceled",
            updatedAt: timestampMs,
            completedAt: timestampMs,
            error,
            progress: {
              phase: "done",
              title: "Stale runtime record closed",
              completedToolCalls: run.progress?.completedToolCalls || 0,
            },
          },
        })),
        withEventSchema({
          type: "subagent.closed",
          threadId: run.threadId,
          turnId: run.parentTurnId,
          timestampMs,
          collaborationTaskId: run.collaborationTaskId,
          subagentId,
          runId: run.runId,
          parentRunId: run.parentRunId,
          closedAt: timestampMs,
          reason: "runtime_controller_missing",
        }),
      ),
    }));
    logStoreEvent("subagent_cancel_result", {
      subagentId,
      result: "stale_record_reconciled",
    });
    return false;
  },
  stopAllSubagents: () => {
    const activeRuns = projectSubagentRuns(get().runtimeEvents).filter((run) =>
      isSubagentActiveStatus(run.status)
    );
    activeRuns.forEach((run) => get().stopSubagent(run.id));
    logStoreEvent("subagent_cancel_all_requested", { count: activeRuns.length });
    return activeRuns.length;
  },
  dismissEndedSubagents: () => {
    const endedRuns = projectSubagentRuns(get().runtimeEvents).filter((run) =>
      isSubagentTerminalStatus(run.status)
    );
    if (endedRuns.length === 0) return 0;
    const timestampMs = Date.now();
    set((state) => ({
      runtimeEvents: endedRuns.reduce((events, run) => appendRuntimeEvent(events, withEventSchema({
        type: "subagent.dismissed",
        threadId: run.threadId,
        turnId: run.parentTurnId,
        timestampMs,
        subagentId: run.id,
      })), state.runtimeEvents),
      selectedSubagentId: endedRuns.some((run) => run.id === state.selectedSubagentId)
        ? null
        : state.selectedSubagentId,
    }));
    logStoreEvent("subagent_history_dismissed", { count: endedRuns.length });
    return endedRuns.length;
  },
  closeRightPanel: () => set((state) => ({
    showPlanPanel: false,
    showDiff: false,
    showTerminal: false,
    rightPanelTab: state.rightPanelTab === "subagents" ? "plan" : state.rightPanelTab,
  })),
  setRightPanelWidth: (w) => set({ rightPanelWidth: w }),
  sidebarWidth: 260,
  setSidebarWidth: (w) => set({ sidebarWidth: Math.max(180, Math.min(450, w)) }),
  showWorkspaceTreePanel: false,
  workspaceTreePanelWidth: 320,
  setWorkspaceTreePanelWidth: (w) => set({ workspaceTreePanelWidth: Math.max(220, Math.min(520, w)) }),
  fileViewerPanelWidth: null,
  setFileViewerPanelWidth: (w) => set({ fileViewerPanelWidth: Math.max(260, Math.round(w)) }),

  // Modals
  isSettingsOpen: false,
  settingsTab: "local",
  isSkillsOpen: false,
  isAddingSkill: false,
  showFilePicker: false,

  setIsSettingsOpen: (v) => set({ isSettingsOpen: v }),
  setSettingsTab: (tab) => set({ settingsTab: tab === "context" ? "local" : tab }),
  setIsSkillsOpen: (v) => set({ isSkillsOpen: v }),
  setIsAddingSkill: (v) => set({ isAddingSkill: v }),

      // Composer / workspace state
      ...createWorkspaceSlice(set),
      pendingRunDecision: null,
      dismissedPendingDecisionInputKey: null,
      executionConsentPolicy: "ask_per_turn" as ExecutionConsentPolicy,

  dismissPendingRunDecision: () =>
    set((s) => {
      const dismissedKey =
        s.pendingRunDecision?.kind === "intent_confirmation"
          ? normalizePendingDecisionInputKey(s.pendingRunDecision.originalInput)
          : null;
      return {
        pendingRunDecision: null,
        pendingRunDecisionResolver: null,
        dismissedPendingDecisionInputKey: dismissedKey,
      };
    }),
  resolvePendingRunDecision: (choice) => {
    const state = get();
    const pending = state.pendingRunDecision;
    if (!pending) return;
    if (state.dismissedPendingDecisionInputKey) {
      set({ dismissedPendingDecisionInputKey: null });
    }

    if (pending.kind === "execution_consent") {
      const resolver = state.pendingRunDecisionResolver;
      set({
        pendingRunDecision: null,
        pendingRunDecisionResolver: null,
      });

      if (choice === "approve_thread") {
        set({
          executionConsentPolicy: "auto_thread",
          autoApproveTools: true,
          autoApproveToolScopes: buildSessionAutoApproveScopes(true),
          currentTurnExecutionConsent: {
            turnId: pending.turnId ?? state.currentTurnId,
            granted: true,
          },
        });
      } else if (choice === "approve_once") {
        set({
          currentTurnExecutionConsent: {
            turnId: pending.turnId ?? state.currentTurnId,
            granted: true,
          },
        });
      } else if (choice === "cancel") {
        state.abortController?.abort();
        set({
          currentTurnExecutionConsent: {
            turnId: null,
            granted: false,
          },
          agentStatus: "idle",
          isGenerating: false,
        });
      }

      scheduleRuntimeTask(() => {
        resolver?.(
          choice === "approve_thread" || choice === "approve_once" || choice === "cancel"
            ? choice
            : "cancel",
        );
      });
      return;
    }

    if (choice === "cancel") {
      set({ pendingRunDecision: null });
      return;
    }

    const intentChoice = isResolvedUserIntentChoice(choice as PendingRunDecisionChoice)
      ? (choice as ResolvedUserIntent)
      : pending.suggestedIntent;
    const originalImages = pending.originalImages;
    const language = resolveTurnResponseLanguage({
      text: pending.originalInput,
      policy: state.config.responseLanguagePolicy,
      systemLanguage: state.config.language === "en" ? "en" : "zh",
      fallbackLanguage: state.config.language === "en" ? "en" : "zh",
    });
    set({ pendingRunDecision: null });
    scheduleRuntimeTask(() => {
      get().sendMessage(pending.originalInput, originalImages, {
        // A mode choice constrains task interpretation. It is not approval of
        // a concrete tool, and must not erase restrictions in the original body.
        ...(pending.remoteWebSubmission ? { remoteWebSubmission: true } : {}),
        ...({ explicitIntent: intentChoice }),
        intentSummary: buildRunIntentSummary({
          input: pending.originalInput,
          intent: intentChoice,
          language,
          reason: pending.reason,
        }),
      });
    });
  },

  // ── Turn Management for Deduplication ────────────────────────────
  currentTurnId: null,
  conversationTurns: [],
  currentTurnState: createDefaultCurrentTurnState(),
  updateConversationTurn: (turnId, patch) =>
    set((s) => ({
      conversationTurns: s.conversationTurns.map((turn) =>
        turn.id === turnId ? { ...turn, ...patch } : turn
      ),
    })),
  setConversationTurnStatus: (turnId, status) =>
    set((s) => ({
      conversationTurns: s.conversationTurns.map((turn) =>
        turn.id === turnId
          ? {
              ...turn,
              status,
              processCollapsed:
                status === "awaiting_approval" || status === "awaiting_input" || status === "error"
                  ? false
                  : (turn.processCollapsed ?? turn.collapsed),
              collapsed:
                status === "awaiting_approval" || status === "awaiting_input" || status === "error"
                  ? false
                  : (turn.processCollapsed ?? turn.collapsed),
              elapsedTime: Math.max(
                0,
                Number(turn.elapsedTime) || 0,
                Number(s.elapsedTime) || 0,
              ),
            }
          : turn
      ),
    })),
  setConversationTurnSummary: (turnId, summary) =>
    set((s) => ({
      conversationTurns: s.conversationTurns.map((turn) =>
        turn.id === turnId ? { ...turn, summary } : turn
      ),
    })),
  toggleConversationTurnCollapsed: (turnId) =>
    set((s) => ({
      conversationTurns: s.conversationTurns.map((turn) =>
        turn.id === turnId
          ? {
              ...turn,
              processCollapsed: !(turn.processCollapsed ?? turn.collapsed),
              collapsed: !(turn.processCollapsed ?? turn.collapsed),
            }
          : turn
      ),
    })),
  startNewTurn: () => {
    set(() => ({
      currentTurnState: {
        ...createDefaultCurrentTurnState(),
        turnId: Date.now().toString(),
      }
    }));
  },
  getCurrentRunIntent: () => {
    const state = get();
    const currentTurn = state.currentTurnId
      ? state.conversationTurns.find((turn) => turn.id === state.currentTurnId) || null
      : null;
    return currentTurn
      ? resolveConversationTurnIntent(currentTurn)
      : resolveRunIntentFromLegacyWorkflowMode(state.config.workflowMode);
  },

  // MCP servers & discovered tools
  mcpServers: DEFAULT_MCP_SERVERS,
  mcpDiscoveredTools: [],
  mcpToolServerMap: {},
  setMcpServers: (servers, options) => {
    set((s) => {
      const normalizedServers = normalizeMcpServers(servers);
      registerStdioMcpServers(normalizedServers);
      const filtered = filterMcpDiscoveryForServers(s.mcpDiscoveredTools, s.mcpToolServerMap, normalizedServers);
      setMcpToolServerMap(filtered.toolServerMap);
      return {
        mcpServers: normalizedServers,
        mcpDiscoveredTools: filtered.tools,
        mcpToolServerMap: filtered.toolServerMap,
      };
    });
    if (!options?.deferDiscovery) void get().refreshMcpDiscovery();
  },
  setMcpDiscoveredTools: (tools, toolServerMap) => {
    const filtered = filterMcpDiscoveryForServers(tools, toolServerMap, get().mcpServers);
    setMcpToolServerMap(filtered.toolServerMap);
    set({ mcpDiscoveredTools: filtered.tools, mcpToolServerMap: filtered.toolServerMap });
  },
  refreshMcpDiscovery: () => {
    const servers = get().mcpServers;
    const key = JSON.stringify(servers);
    if (automaticMcpDiscovery?.key === key &&
      (!automaticMcpDiscovery.finishedAt || Date.now() - automaticMcpDiscovery.finishedAt < 60_000)) {
      return automaticMcpDiscovery.promise;
    }
    const manualSnapshot = get().mcpDiscoveredTools;
    const promise = discoverAllMcpTools(servers, { useFailureBackoff: true, logFailures: false })
      .then(result => {
        if (JSON.stringify(get().mcpServers) !== key) return;
        if (get().mcpDiscoveredTools === manualSnapshot) get().setMcpDiscoveredTools(result.tools, result.toolServerMap);
        logStoreEvent("mcp_discovery_refreshed", {
          configured: servers.length, discovered: result.tools.length,
          connections: result.serverStatuses.map(status => ({ status: status.status, category: status.category, toolCount: status.toolCount })),
        });
      })
      .catch(() => {})
      .finally(() => {
        if (automaticMcpDiscovery?.promise === promise) automaticMcpDiscovery.finishedAt = Date.now();
      });
    automaticMcpDiscovery = { key, promise };
    return promise;
  },
  managedProjectRulesByWorkspace: {},
  managedProjectRulesReviewNeeded: {},
  setManagedProjectRulesPreference: (workspace, preference) => {
    if (!workspace || get().currentWorkspace !== workspace) return;
    set(state => {
      const preferences = { ...state.managedProjectRulesByWorkspace };
      if (preference) preferences[workspace] = preference;
      else delete preferences[workspace];
      return {
        managedProjectRulesByWorkspace: preferences,
        managedProjectRulesReviewNeeded: { ...state.managedProjectRulesReviewNeeded, [workspace]: false },
      };
    });
  },
  refreshManagedProjectRules: async (workspace) => {
    const preference = get().managedProjectRulesByWorkspace[workspace];
    if (!preference || get().currentWorkspace !== workspace) return;
    const pending = managedProjectRulesRefreshes.get(workspace);
    if (pending) return pending;
    const isCurrent = () => get().currentWorkspace === workspace &&
      get().managedProjectRulesByWorkspace[workspace] === preference;
    const refresh = refreshApprovedProjectInitBlock({ workspace, preference, io: projectInitIpcIo, isCurrent })
      .then(result => {
        if (!isCurrent() || !result) return;
        if (result === "needs_review") {
          set(state => ({ managedProjectRulesReviewNeeded: { ...state.managedProjectRulesReviewNeeded, [workspace]: true } }));
        } else {
          get().setManagedProjectRulesPreference(workspace, result);
          get().bumpWorkspaceContentVersion();
        }
      })
      .catch(() => {
        if (isCurrent()) set(state => ({
          managedProjectRulesReviewNeeded: { ...state.managedProjectRulesReviewNeeded, [workspace]: true },
        }));
      })
      .finally(() => managedProjectRulesRefreshes.delete(workspace));
    managedProjectRulesRefreshes.set(workspace, refresh);
    return refresh;
  },
  skills: defaultSkills,
  externalSkillSelections: [],
  externalSkillSources: normalizeExternalSkillSources(undefined),
  setExternalSkillSource: (source, enabled) => set((state) => ({
    externalSkillSources: normalizeExternalSkillSources({ ...state.externalSkillSources, [source]: enabled }),
  })),
  setExternalSkillSelection: (selection) => set((state) => ({
    externalSkillSelections: normalizeExternalSkillSelections([...state.externalSkillSelections, selection]),
  })),
  setSkills: (v) => set({ skills: v }),
  toggleSkill: (id) =>
    set((s) => ({ skills: s.skills.map((sk) => (sk.id === id ? { ...sk, active: !sk.active } : sk)) })),
  deleteSkill: (id) => {
    const skill = get().skills.find((candidate) => candidate.id === id);
    if (!skill || skill.isBuiltIn) return;
    const removeRecord = () => set((state) => ({
      skills: state.skills.filter((candidate) => candidate.id !== id),
    }));
    if (skill.type === "package" && !skill.packageStorage && skill.packagePath) {
      if (get().skills.some((other) => other.id !== id && other.type === "package" &&
        !other.packageStorage && other.packagePath === skill.packagePath && other.workspaceScope === skill.workspaceScope)) {
        removeRecord();
        return;
      }
      void invoke("delete_protocol_package", {
        localPath: skill.packagePath,
        workspace: skill.workspaceScope || null,
      }).then(removeRecord).catch((error) => {
        console.error("Protocol package deletion failed; Skill record was retained.", error);
      });
      return;
    }
    removeRecord();
  },
  addSkill: ({ name, desc, content, type, toolParameters, packagePath, packageStorage, githubSource, entryPoint, entryPoints, workspaceScope, allowImplicitInvocation }) =>
    set((s) => ({
      skills: upsertGlobalSkillRegistration(s.skills, {
        id: packageStorage?.kind === "global" ? `global-skill:${packageStorage.packageId}` : Date.now().toString(),
        name, desc, content: normalizeSkillContent(content), active: true, isBuiltIn: false,
        type: type || "instruction", toolParameters, entryPoint, entryPoints, allowImplicitInvocation,
        ...(type === "package" && packageStorage ? { githubSource: normalizeGithubSkillSource(githubSource) } : {}),
        ...(packageStorage ? { packageStorage } : { packagePath, workspaceScope }),
      }),
    })),
  updateSkill: (id, patch) =>
    set((s) => {
      const packageId = globalSkillPackageId(patch);
      if (packageId && s.skills.some((skill) => skill.id !== id && globalSkillPackageId(skill) === packageId)) {
        return { skills: s.skills.filter((skill) => skill.id !== id) };
      }
      return { skills: s.skills.map((sk) => {
        if (sk.id !== id) return sk;
        const updated = {
        ...sk,
        ...patch,
        content: Object.prototype.hasOwnProperty.call(patch, "content")
          ? normalizeSkillContent(patch.content || "")
          : sk.content,
        };
        if (globalSkillPackageId(updated)) {
          delete updated.packagePath;
          delete updated.workspaceScope;
        }
        if (updated.type === "package" && globalSkillPackageId(updated)) {
          updated.githubSource = normalizeGithubSkillSource(updated.githubSource);
        } else {
          delete updated.githubSource;
        }
        return updated;
      }) };
    }),
  applyGithubSkillUpdate: (candidate) => {
    const before = get().skills;
    const result = applyGithubSkillPackageCandidate(before, candidate);
    if (result.status === "updated") {
      try {
        set({ skills: result.skills });
      } catch (error) {
        // Synchronous persistence follows the memory commit. Restore only this
        // exact update, preserving any later user action from storage callbacks.
        if (get().skills === result.skills) {
          try { set({ skills: before }); } catch { /* Memory is already restored. */ }
        }
        throw error;
      }
    }
    return { status: result.status, ...(result.conflictId ? { conflictId: result.conflictId } : {}) };
  },
  migrateLegacySkillPackages: () => {
    if (legacySkillPackageMigration) return legacySkillPackageMigration;
    legacySkillPackageMigration = migrateLegacySkillRegistrations({
      getSkills: () => get().skills,
      updateSkills: (apply) => set((state) => ({ skills: apply(state.skills) })),
      promote: promoteLegacySkillPackage,
      inspect: inspectGlobalSkillPackage,
    }).then((result) => {
      logStoreEvent("skill_package_migration_completed", result);
    }).catch((error) => {
      logStoreEvent("skill_package_migration_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }).finally(() => { legacySkillPackageMigration = null; });
    return legacySkillPackageMigration;
  },

  knowledgeBases: defaultKnowledgeBases,
  setKnowledgeBases: (v) => set({ knowledgeBases: Array.isArray(v) ? v : [] }),
  upsertKnowledgeBase: (base) =>
    set((s) => {
      const exists = s.knowledgeBases.some((item) => item.id === base.id);
      return {
        knowledgeBases: exists
          ? s.knowledgeBases.map((item) => (item.id === base.id ? base : item))
          : [base, ...s.knowledgeBases],
      };
    }),
  removeKnowledgeBase: (id) =>
    set((s) => ({ knowledgeBases: s.knowledgeBases.filter((item) => item.id !== id) })),

  resolvedInstructionSet: null,
  instructionSources: [],
  loadedHookDefinitions: defaultHookDefinitions,
  hookExecutionRecords: [],
  instructionLastLoadedAt: null,
  hookLastLoadedAt: null,
  sessionHookCache: [],
  refreshInstructionAndHookState: async (
    associatedPaths = [],
    options = {},
  ) => {
    const state = get();
    const requestedWorkspace = String(
      options.workspace ?? state.currentWorkspace,
    ).trim();
    const shouldProjectToUi = options.projectToUi !== false &&
      requestedWorkspace === state.currentWorkspace.trim();
    const projectionLease = shouldProjectToUi
      ? workspaceInstructionProjectionOwner.claim(requestedWorkspace)
      : null;
    if (!requestedWorkspace) {
      const resolved = await loadResolvedInstructions(
        "",
        state.skills,
        associatedPaths,
        options.userPrompt || "",
        undefined,
        state.externalSkillSelections,
        state.externalSkillSources,
      );
      if (
        workspaceInstructionProjectionOwner.canCommit(
          projectionLease,
          get().currentWorkspace,
        )
      ) {
        set({
          resolvedInstructionSet: resolved,
          instructionSources: [],
          loadedHookDefinitions: defaultHookDefinitions,
          instructionLastLoadedAt: resolved.loadedAt,
          hookLastLoadedAt: null,
        });
      }
      return resolved;
    }

    const [resolved, hooksConfig] = await Promise.all([
      loadResolvedInstructions(
        requestedWorkspace,
        state.skills,
        associatedPaths,
        options.userPrompt || "",
        options.instructionIo,
        state.externalSkillSelections,
        state.externalSkillSources,
      ),
      loadHooksConfig(requestedWorkspace),
    ]);

    if (
      workspaceInstructionProjectionOwner.canCommit(
        projectionLease,
        get().currentWorkspace,
      )
    ) {
      set({
        resolvedInstructionSet: resolved,
        instructionSources: resolved.sources,
        instructionLastLoadedAt: resolved.loadedAt,
        loadedHookDefinitions: Object.values(hooksConfig.hooks).flat(),
        hookLastLoadedAt: hooksConfig.loadedAt,
      });
    }
    return resolved;
  },

  // Sessions — nested by workspace
  sessionsByWorkspace: defaultSessionsByWorkspace,
  workspaces: [],
  workspaceGitStatusVersion: {},
  activeSessionByWorkspace: {},
  runtimeBySessionKey: {},
  currentWorkspace: "",
  selectedWorkspace: "",
  currentSessionId: null,

  addWorkspaceEntry: (path: string) => {
    const normalizedPath = path.trim();
    if (!normalizedPath || normalizedPath === GLOBAL_CHAT_KEY) return;
    set((s) => {
      const now = Date.now();
      const existing = s.workspaces.find((entry) => entry.path === normalizedPath);
      const nextEntry: WorkspaceEntry = {
        ...existing,
        path: normalizedPath,
        name: existing?.name || getWorkspaceDisplayName(normalizedPath),
        addedAt: existing?.addedAt || now,
        lastActiveAt: now,
      };
      return {
        workspaces: existing
          ? s.workspaces.map((entry) => entry.path === normalizedPath ? nextEntry : entry)
          : [...s.workspaces, nextEntry],
        sessionsByWorkspace: {
          ...s.sessionsByWorkspace,
          [normalizedPath]: s.sessionsByWorkspace[normalizedPath] || [],
        },
      };
    });
  },
  bumpWorkspaceGitStatusVersion: (workspacePath) => {
    const normalizedPath = String(workspacePath || "").trim();
    if (!normalizedPath) return;
    set((state) => ({
      workspaceGitStatusVersion: {
        ...state.workspaceGitStatusVersion,
        [normalizedPath]: (state.workspaceGitStatusVersion[normalizedPath] || 0) + 1,
      },
    }));
  },
  setWorkspacePinned: (path, pinned) => {
    set((state) => ({
      workspaces: state.workspaces.map((entry) =>
        entry.path === path ? { ...entry, pinned } : entry,
      ),
    }));
  },
  removeWorkspaceEntry: (path: string) => {
    const normalizedPath = path.trim();
    if (!normalizedPath) return;
    invalidateWorkspaceClearTransaction(normalizedPath);
    discardWorkspaceClearSubmissionState(normalizedPath, "workspace_removed");
    discardWorkspaceClearSubmissionReplayState(normalizedPath);
    set((s) => ({
      workspaces: s.workspaces.filter((entry) => entry.path !== normalizedPath),
      ...(s.selectedWorkspace === normalizedPath
        ? { selectedWorkspace: s.currentWorkspace === normalizedPath ? "" : s.currentWorkspace }
        : {}),
      activeSessionByWorkspace: Object.fromEntries(
        Object.entries(s.activeSessionByWorkspace).filter(([key]) => key !== normalizedPath),
      ),
    }));
  },
  getCurrentSessionKey: () => {
    const state = get();
    return resolveSessionRuntimeKey(resolveSessionWorkspaceKey(state.currentWorkspace), state.currentSessionId);
  },
  saveCurrentRuntimeToSession: () => {
    set((s) => {
      const sessionKey = resolveSessionRuntimeKey(
        resolveSessionWorkspaceKey(s.currentWorkspace),
        s.currentSessionId,
      );
      if (!sessionKey) return {};
      const currentSessionGeneration = resolveActiveSessionPlanLifecycleEpoch(s, sessionKey);
      const unbound = s.planLifecycle.sessionKey === UNBOUND_PLAN_SESSION_KEY;
      if (!unbound && !foregroundSessionOwned(s, sessionKey)) return {};
      const previous = s.runtimeBySessionKey[sessionKey];
      const replacement = createSessionRuntimeFromState(unbound && currentSessionGeneration ? {
        ...s, planLifecycle: createEmptyPlanLifecycleForSession(sessionKey, { sessionEpoch: currentSessionGeneration }),
      } : s);
      return {
        runtimeBySessionKey: {
          ...s.runtimeBySessionKey,
          [sessionKey]: preserveSubmitSessionRuntimeOwnership(
            previous,
            replacement,
            currentSessionGeneration,
          ),
        },
      };
    });
  },
  restoreRuntimeForSession: (sessionKey: string | null, options: { requireTranscript?: boolean; resetPanels?: boolean } = {}) => {
    if (!sessionKey) return false;
    const state = get();
    if (!isSessionRuntimeActive(state, sessionKey)) return false;
    const storedRuntime = state.runtimeBySessionKey[sessionKey];
    // runtimeBySessionKey is an in-process cache, not a restart boundary. Running
    // Harness owners and Plan execution leases must survive an ordinary Session
    // switch; restart normalization would incorrectly retire both here.
    const runtime = storedRuntime;
    if (!runtime) return false;
    const expectedEpoch = resolveActiveSessionPlanLifecycleEpoch(state, sessionKey);
    if (expectedEpoch && (runtime.planLifecycle?.sessionKey !== sessionKey ||
        runtime.planLifecycle.sessionEpoch !== expectedEpoch)) return false;
    if (options.requireTranscript && !hasSessionRuntimeTranscript(runtime)) return false;
    set({
      ...getSessionRuntimeUiPatch(runtime, options),
      dismissedPendingDecisionInputKey: null,
    });
    return true;
  },
  markWorkspaceClearSubmissionReplayReady: (workspacePath, sessionId) => {
    const workspaceKey = resolveSessionWorkspaceKey(workspacePath);
    const state = get();
    if (
      resolveSessionWorkspaceKey(state.currentWorkspace) !== workspaceKey ||
      state.currentSessionId !== sessionId
    ) {
      return false;
    }
    workspaceClearSubmissionReplayReadySessionKeys.set(
      workspaceKey,
      resolveSessionRuntimeKey(workspaceKey, sessionId),
    );
    scheduleWorkspaceClearSubmissionReplay(workspaceKey);
    return true;
  },
  updateRuntimeForSession: (sessionKey, patchOrUpdater) => {
    if (!sessionKey) return;
    set((s) => {
      const existing = s.runtimeBySessionKey[sessionKey] || createSessionRuntimeFromState(
        isSessionRuntimeActive(s, sessionKey) ? s : { ...s, fullAccess: false },
      );
      const patch =
        typeof patchOrUpdater === "function"
          ? patchOrUpdater(existing)
          : patchOrUpdater;
      return {
        runtimeBySessionKey: {
          ...s.runtimeBySessionKey,
          [sessionKey]: {
            ...existing,
            ...pickSessionRuntimePatch(patch),
          },
        },
      };
    });
  },
  setCurrentWorkspace: (path: string) => {
    workspaceInstructionProjectionOwner.invalidate();
    invalidateWorkspaceTreeCache();
    const normalizedPath = path.trim();
    if (!normalizedPath) {
      workspaceClearSubmissionReplayNotReady.add(GLOBAL_CHAT_KEY);
      workspaceClearSubmissionReplayReadySessionKeys.delete(GLOBAL_CHAT_KEY);
      set((s) => ({
        activeSessionByWorkspace: {
          ...s.activeSessionByWorkspace,
          [resolveSessionWorkspaceKey(s.currentWorkspace)]: s.currentSessionId,
        },
        ...foregroundTransition(s, GLOBAL_CHAT_KEY, s.currentWorkspace ? null : s.currentSessionId),
        currentWorkspace: "",
        config: {
          ...s.config,
          workspace: "",
          workflowMode: "chat",
        },
        sessionHookCache: [],
        fullAccess: false,
        autoApproveTools: false,
        autoApproveToolScopes: [],
        preferSubagents: false,
        webSearchEnabled: false,
        webSearchProvider: DEFAULT_WEB_SEARCH_PROVIDER,
        webSearchSelection: FOLLOW_DEFAULT_WEB_SEARCH_SELECTION,
        approvedLocalFileReadPaths: [],
        approvedShellPermissionRules: [],
        readOnlyAutoApproveForSession: false,
        queuedUserMessage: null,
        activeGuidance: null,
        workspaceTurnQueue: null,
        workspaceInstructionLedger: [],
        transcriptPartial: false,
        transcriptLoadedTurns: 0,
        transcriptTotalTurns: 0,
        showWorkspaceTreePanel: false,
      }));
      void get().refreshInstructionAndHookState()
        .finally(() => {
          workspaceClearSubmissionReplayNotReady.delete(GLOBAL_CHAT_KEY);
          scheduleWorkspaceClearSubmissionReplay(GLOBAL_CHAT_KEY);
        });
      return;
    }
    workspaceClearSubmissionReplayNotReady.add(resolveSessionWorkspaceKey(normalizedPath));
    workspaceClearSubmissionReplayReadySessionKeys.delete(resolveSessionWorkspaceKey(normalizedPath));
    set((s) => {
      const updated = { ...s.sessionsByWorkspace };
      if (!updated[normalizedPath]) {
        updated[normalizedPath] = [];
      }
      const activeSessionByWorkspace = { ...s.activeSessionByWorkspace };
      activeSessionByWorkspace[resolveSessionWorkspaceKey(s.currentWorkspace)] = s.currentSessionId;
      const now = Date.now();
      const existing = s.workspaces.find((entry) => entry.path === normalizedPath);
      const nextWorkspaceEntry: WorkspaceEntry = {
        ...existing,
        path: normalizedPath,
        name: existing?.name || getWorkspaceDisplayName(normalizedPath),
        addedAt: existing?.addedAt || now,
        lastActiveAt: now,
      };
      return {
        ...foregroundTransition(s, normalizedPath, normalizedPath === s.currentWorkspace ? s.currentSessionId : null),
        currentWorkspace: normalizedPath,
        selectedWorkspace: normalizedPath,
        sessionsByWorkspace: updated,
        workspaces: existing
          ? s.workspaces.map((entry) => entry.path === normalizedPath ? nextWorkspaceEntry : entry)
          : [...s.workspaces, nextWorkspaceEntry],
        activeSessionByWorkspace,
        config: {
          ...s.config,
          workspace: normalizedPath,
          workflowMode: resolveWorkspaceAwareWorkflowMode(
            s.config.workflowMode,
            true,
          ),
        },
        sessionHookCache: [],
        fullAccess: false,
        autoApproveTools: false,
        autoApproveToolScopes: [],
        preferSubagents: false,
        webSearchEnabled: false,
        webSearchProvider: DEFAULT_WEB_SEARCH_PROVIDER,
        webSearchSelection: FOLLOW_DEFAULT_WEB_SEARCH_SELECTION,
        approvedLocalFileReadPaths: [],
        approvedShellPermissionRules: [],
        readOnlyAutoApproveForSession: false,
        queuedUserMessage: null,
        activeGuidance: null,
        workspaceTurnQueue: null,
        workspaceInstructionLedger: [],
        transcriptPartial: false,
        transcriptLoadedTurns: 0,
        transcriptTotalTurns: 0,
      };
    });
    // Register the workspace as a trusted root in the Rust backend before tools run.
    void setWorkspaceRootIpc(normalizedPath)
      .then((canonicalPath) => {
        const stablePath = canonicalPath || normalizedPath;
        set((s) => s.currentWorkspace !== normalizedPath ? s : ({
          ...(stablePath === normalizedPath ? {} : foregroundTransition(s, stablePath, null)),
          currentWorkspace: stablePath,
          selectedWorkspace: stablePath,
          sessionsByWorkspace: {
            ...s.sessionsByWorkspace,
            [stablePath]: s.sessionsByWorkspace[stablePath] || s.sessionsByWorkspace[normalizedPath] || [],
          },
          activeSessionByWorkspace: {
            ...s.activeSessionByWorkspace,
            [stablePath]: s.activeSessionByWorkspace[stablePath] ?? s.activeSessionByWorkspace[normalizedPath] ?? s.currentSessionId,
          },
          workspaces: (() => {
            const existing = s.workspaces.find((entry) => entry.path === stablePath || entry.path === normalizedPath);
            const nextEntry = {
              ...existing,
              path: stablePath,
              name: existing?.name || getWorkspaceDisplayName(stablePath),
              addedAt: existing?.addedAt || Date.now(),
              lastActiveAt: Date.now(),
            };
            if (!existing) return [...s.workspaces, nextEntry];
            return s.workspaces.map((entry) =>
              entry.path === stablePath || entry.path === normalizedPath ? nextEntry : entry
            );
          })(),
          config: {
            ...s.config,
            workspace: stablePath,
            workflowMode: resolveWorkspaceAwareWorkflowMode(
              s.config.workflowMode,
              true,
            ),
          },
        }));
        invalidateWorkspaceTreeCache();
        return get().refreshManagedProjectRules(stablePath)
          .then(() => get().refreshInstructionAndHookState())
          .finally(() => {
            workspaceClearSubmissionReplayNotReady.delete(resolveSessionWorkspaceKey(normalizedPath));
            workspaceClearSubmissionReplayNotReady.delete(resolveSessionWorkspaceKey(stablePath));
            scheduleWorkspaceClearSubmissionReplay(stablePath);
          });
      })
      .catch(() => {});
  },

  addSession: (workspacePath: string, session: Session) => {
    set((s) => {
      const scopeKey = resolveSessionWorkspaceKey(workspacePath);
      const updated = { ...s.sessionsByWorkspace };
      if (!updated[scopeKey]) updated[scopeKey] = [];
      const isActiveWorkspaceContainer =
        scopeKey !== GLOBAL_CHAT_KEY &&
        resolveSessionWorkspaceKey(s.currentWorkspace) === scopeKey;
      return {
        sessionsByWorkspace: {
          ...updated,
          [scopeKey]: [session, ...updated[scopeKey]],
        },
        ...(isActiveWorkspaceContainer
          ? {
              config: {
                ...s.config,
                workflowMode: resolveWorkspaceAwareWorkflowMode(
                  s.config.workflowMode,
                  true,
                ),
              },
            }
          : {}),
      };
    });
  },

  removeSession: (workspacePath: string, sessionId: number, options: { nextSessionId?: number | null } = {}) => {
    const scopeKey = resolveSessionWorkspaceKey(workspacePath);
    const sessionKey = resolveSessionRuntimeKey(scopeKey, sessionId);
    const current = get();
    const activeSessionKey = resolveSessionRuntimeKey(
      resolveSessionWorkspaceKey(current.currentWorkspace),
      current.currentSessionId,
    );
    const ownedRuntime = sessionKey
      ? activeSessionKey === sessionKey
        ? createSessionRuntimeFromState(current)
        : current.runtimeBySessionKey[sessionKey] || null
      : null;
    if (ownedRuntime && sessionKey) {
      const revocation = revokeSessionRuntimeBeforeDelete({
        runtime: ownedRuntime,
        sessionKey,
        closeHarness: (marker) => !!closeHarnessRunMarkerForSessionDeletion({
          runId: marker.runId,
          sessionKey: marker.sessionKey,
          turnId: marker.turnId!,
          instanceId: marker.instanceId,
          startedAt: marker.startedAt,
        }),
        onError: (phase, error) => {
          logStoreEvent("session_delete_runtime_revocation_failed", {
            sessionKey,
            phase,
            error: error instanceof Error ? error.message : String(error),
          });
        },
      });
      logStoreEvent("session_runtime_revoked_before_delete", {
        sessionKey,
        turnId: ownedRuntime.currentTurnId,
        agentStatus: ownedRuntime.agentStatus,
        ...revocation,
      });
    }
    set((s) => {
      const wsSessions = s.sessionsByWorkspace[scopeKey];
      if (!wsSessions) return s;
      const filtered = wsSessions.filter((sess) => sess.id !== sessionId);
      const isCurrentScope = resolveSessionWorkspaceKey(s.currentWorkspace) === scopeKey;
      const isCurrentSession = isCurrentScope && s.currentSessionId === sessionId;
      const isSelectedSession = isCurrentSession ||
        (!isCurrentScope && s.activeSessionByWorkspace[scopeKey] === sessionId);
      const nextSessionId = options.nextSessionId ?? filtered[0]?.id ?? null;
      const runtimeBySessionKey = { ...s.runtimeBySessionKey };
      if (sessionKey) delete runtimeBySessionKey[sessionKey];
      return {
        sessionsByWorkspace: {
          ...s.sessionsByWorkspace,
          [scopeKey]: filtered.map((sess) => ({
            ...sess,
            active: isSelectedSession ? sess.id === nextSessionId : sess.active,
          })),
        },
        activeSessionByWorkspace: isSelectedSession
          ? {
              ...s.activeSessionByWorkspace,
              [scopeKey]: nextSessionId,
            }
          : s.activeSessionByWorkspace,
        ...(isCurrentSession ? foregroundTransition(s, scopeKey, nextSessionId) : {}),
        currentSessionId: isCurrentSession ? nextSessionId : s.currentSessionId,
        runtimeBySessionKey,
        ...(isCurrentSession
          ? {
              fullAccess: false,
              autoApproveTools: false,
              autoApproveToolScopes: [],
              preferSubagents: false,
              webSearchEnabled: false,
              webSearchProvider: DEFAULT_WEB_SEARCH_PROVIDER,
              webSearchSelection: FOLLOW_DEFAULT_WEB_SEARCH_SELECTION,
              approvedLocalFileReadPaths: [],
              approvedShellPermissionRules: [],
              readOnlyAutoApproveForSession: false,
              queuedUserMessage: null,
              activeGuidance: null,
              workspaceTurnQueue: null,
              workspaceInstructionLedger: [],
              transcriptPartial: false,
              transcriptLoadedTurns: 0,
              transcriptTotalTurns: 0,
            }
          : {}),
      };
    });
  },

  updateSession: (workspacePath: string, sessionId: number, patch: Partial<Session>) => {
    set((s) => {
      const wsSessions = s.sessionsByWorkspace[workspacePath];
      // Returning the whole Store for a semantic no-op makes the Session sync
      // middleware interpret every runtime field as an authored patch. That
      // needlessly replaces the opaque owner runtime object and invalidates
      // revision-token CAS used by durable local-fast publication.
      if (!wsSessions) return {};
      let changed = false;
      const nextSessions = wsSessions.map((sess) => {
        if (sess.id !== sessionId) return sess;
        let sessionChanged = false;
        const currentSession = sess as unknown as Record<string, unknown>;
        for (const [key, value] of Object.entries(patch)) {
          if (!Object.is(currentSession[key], value)) {
            sessionChanged = true;
            break;
          }
        }
        if (!sessionChanged) return sess;
        changed = true;
        return { ...sess, ...patch };
      });
      if (!changed) return {};
      return {
        sessionsByWorkspace: {
          ...s.sessionsByWorkspace,
          [workspacePath]: nextSessions,
        },
      };
    });
  },

  setCurrentSessionId: (id: number | null) => {
    const workspaceKey = resolveSessionWorkspaceKey(get().currentWorkspace);
    if (id && get().sessionsByWorkspace[workspaceKey]?.some(s => s.id === id && s.collaborationMember)) return;
    if (get().currentSessionId !== id) {
      workspaceClearSubmissionReplayReadySessionKeys.delete(workspaceKey);
    }
    set((s) => ({
      ...foregroundTransition(s, workspaceKey, id),
      currentSessionId: id,
      activeSessionByWorkspace: {
        ...s.activeSessionByWorkspace,
        [resolveSessionWorkspaceKey(s.currentWorkspace)]: id,
      },
      ...(s.currentSessionId !== id ? { fullAccess: false, autoApproveTools: false, autoApproveToolScopes: [] } : {}),
      ...(s.currentSessionId !== id ? { preferSubagents: false } : {}),
      ...(s.currentSessionId !== id ? { webSearchEnabled: false, webSearchProvider: DEFAULT_WEB_SEARCH_PROVIDER, webSearchSelection: FOLLOW_DEFAULT_WEB_SEARCH_SELECTION } : {}),
      ...(s.currentSessionId !== id ? { readOnlyAutoApproveForSession: false } : {}),
      ...(s.currentSessionId !== id ? { approvedLocalFileReadPaths: [] } : {}),
      ...(s.currentSessionId !== id ? { approvedShellPermissionRules: [] } : {}),
      ...(s.currentSessionId !== id
        ? {
            queuedUserMessage: null,
            activeGuidance: null,
            workspaceTurnQueue: null,
            workspaceInstructionLedger: [],
            transcriptPartial: false,
            transcriptLoadedTurns: 0,
            transcriptTotalTurns: 0,
          }
        : {}),
    }));
    scheduleWorkspaceClearSubmissionReplay(workspaceKey);
  },

  // Task Flow — now starts empty (no more mock data)
  taskFlow: [],

  // Elapsed time
  elapsedTime: 0,

  revertDiffGroups: async (groups) => {
    const sourceInitialState = get();
    const sourceWorkspace = sourceInitialState.currentWorkspace.trim();
    const sourceWorkspaceKey = resolveSessionWorkspaceKey(sourceWorkspace);
    const sourceSessionId = sourceInitialState.currentSessionId;
    const sourceSessionKey = resolveSessionRuntimeKey(sourceWorkspaceKey, sourceSessionId);
    const sourceSessionRecord = sourceSessionId == null
      ? null
      : (sourceInitialState.sessionsByWorkspace[sourceWorkspaceKey] || []).find(
          (session) => session.id === sourceSessionId,
        ) || null;
    const sourceRecordEpoch = String(sourceSessionRecord?.planLifecycleEpoch || "").trim();
    const sourceLifecycleEpoch = sourceInitialState.planLifecycle?.sessionKey === sourceSessionKey
      ? String(sourceInitialState.planLifecycle.sessionEpoch || "").trim()
      : "";
    const sourceSessionEpoch = sourceRecordEpoch || sourceLifecycleEpoch || (
      sourceSessionRecord
        ? createPlanLifecycleSessionEpoch(Number(sourceSessionRecord.id) || Date.now())
        : ""
    );
    const resetGeneration = planDiffRevertResetGeneration;
    planDiffRevertOperationCounter += 1;
    const operationId = `plan-diff-revert-${planDiffRevertOperationCounter}`;
    const language = sourceInitialState.config.language === "en" ? "en" : "zh";
    const copy = {
      noPath: language === "zh" ? "缺少文件路径，无法撤销。" : "Missing file path; cannot revert.",
      noExecuted: language === "zh" ? "没有已执行的修改可撤销。" : "No executed change is available to revert.",
      unsafeLegacy: language === "zh" ? "这条历史 Diff 不是完整文件快照，无法安全撤销。" : "This historical diff is not a full-file snapshot, so it cannot be safely reverted.",
      conflict: language === "zh" ? "文件内容已经变化，未覆盖后续改动。" : "The file has changed since this diff was recorded; later edits were not overwritten.",
      missingExisting: language === "zh" ? "原文件不存在，无法恢复旧内容。" : "The file no longer exists, so the old content cannot be restored.",
      rejected: language === "zh" ? "待审批修改已拒绝。" : "Pending change rejected.",
      restored: language === "zh" ? "已恢复到修改前内容。" : "Restored to the content before this change.",
      deleted: language === "zh" ? "已删除 AI 新建的文件。" : "Deleted the file created by the AI.",
      sourceOwnerUnavailable: language === "zh"
        ? "无法确认发起撤销的 Session 所有权，未执行文件修改。"
        : "The source Session owner could not be verified; no file mutation was performed.",
      settingsReset: (diskMayHaveChanged: boolean) => language === "zh"
        ? diskMayHaveChanged
          ? "设置重置已使本次撤销失效；文件操作可能已经完成，但旧 Session/Plan 状态不会重新注入。"
          : "设置重置已使本次撤销失效；未继续执行文件修改，也不会重新注入旧 Session/Plan 状态。"
        : diskMayHaveChanged
        ? "Settings reset invalidated this revert. The file operation may have completed, but the retired Session/Plan state was not republished."
        : "Settings reset invalidated this revert. No further file mutation was performed and the retired Session/Plan state was not republished.",
      sourceOwnerChanged: (diskMayHaveChanged: boolean) => language === "zh"
        ? diskMayHaveChanged
          ? "源 Session 已被删除或更换所有者；文件操作可能已经完成，但结果未发布到任何其他 Session。"
          : "源 Session 已被删除或更换所有者；未继续执行文件修改，也未污染当前 Session。"
        : diskMayHaveChanged
        ? "The source Session was removed or replaced. The file operation may have completed, but no state was published to another Session."
        : "The source Session was removed or replaced. No further file mutation was performed and the current Session was not changed.",
      invalidPlan: (reason: string) => language === "zh"
        ? `撤销后的 Plan 文件未通过质量校验，未写入：${reason}`
        : `The reverted Plan artifact failed validation and was not written: ${reason}`,
    };
    const results: DiffRevertResult[] = [];

    type SourceFenceDisposition = "current" | "settings_reset" | "source_owner_lost";
    type SourceRuntimeSnapshot = {
      disposition: SourceFenceDisposition;
      state: AppState | null;
      active: boolean;
      runtime: SessionRuntimeState | null;
    };
    type SourcePublication<T> = {
      disposition: "published" | Exclude<SourceFenceDisposition, "current">;
      value: T | null;
    };

    if (!sourceSessionKey || !sourceSessionRecord || !sourceSessionEpoch) {
      return groups.map((group) => ({
        path: String(group.path || "").trim(),
        taskIds: group.taskIds.filter((id) => Number.isFinite(id)),
        ok: false,
        message: copy.sourceOwnerUnavailable,
      }));
    }
    const exactSourceSessionKey = sourceSessionKey;

    // Some temporary Sessions predate the persisted epoch field, and an
    // ordinary Execute run need not bind the Plan lifecycle at all. Materialize
    // the Session-owned generation before the first await so every later CAS
    // can fence the exact container without rejecting non-Plan Diff cards.
    let sourceEpochMaterialized = false;
    set((latest) => {
      if (
        planDiffRevertResetGeneration !== resetGeneration ||
        !isSessionRuntimeActive(latest, exactSourceSessionKey)
      ) {
        return {};
      }
      const sessions = latest.sessionsByWorkspace[sourceWorkspaceKey] || [];
      const owner = sessions.find((session) => session.id === sourceSessionId);
      const currentEpoch = String(owner?.planLifecycleEpoch || "").trim();
      if (!owner || (currentEpoch && currentEpoch !== sourceSessionEpoch)) return {};
      sourceEpochMaterialized = true;
      if (currentEpoch === sourceSessionEpoch) return {};
      return {
        sessionsByWorkspace: {
          ...latest.sessionsByWorkspace,
          [sourceWorkspaceKey]: sessions.map((session) =>
            session.id === sourceSessionId
              ? { ...session, planLifecycleEpoch: sourceSessionEpoch }
              : session
          ),
        },
      };
    });
    if (!sourceEpochMaterialized) {
      return groups.map((group) => ({
        path: String(group.path || "").trim(),
        taskIds: group.taskIds.filter((id) => Number.isFinite(id)),
        ok: false,
        message: copy.sourceOwnerUnavailable,
      }));
    }

    const ownsExactSourceContainer = (candidate: AppState): boolean => {
      const owner = (candidate.sessionsByWorkspace[sourceWorkspaceKey] || []).find(
        (session) => session.id === sourceSessionId,
      );
      if (String(owner?.planLifecycleEpoch || "").trim() !== sourceSessionEpoch) return false;
      const lifecycle = candidate.planLifecycle;
      return lifecycle.sessionKey === UNBOUND_PLAN_SESSION_KEY
        ? lifecycle.sessionEpoch === UNBOUND_PLAN_SESSION_EPOCH
        : lifecycle.sessionKey === exactSourceSessionKey &&
          lifecycle.sessionEpoch === sourceSessionEpoch;
    };

    const readSourceRuntime = (): SourceRuntimeSnapshot => {
      if (planDiffRevertResetGeneration !== resetGeneration) {
        return {
          disposition: "settings_reset",
          state: null,
          active: false,
          runtime: null,
        };
      }
      const latest = get();
      const active = isSessionRuntimeActive(latest, exactSourceSessionKey);
      const runtime = active
        ? createSessionRuntimeFromState(latest)
        : latest.runtimeBySessionKey[exactSourceSessionKey] || null;
      if (!runtime) {
        return {
          disposition: "source_owner_lost",
          state: null,
          active,
          runtime: null,
        };
      }
      const scopedState = (active
        ? latest
        : {
            ...latest,
            ...runtime,
            currentWorkspace: sourceWorkspace,
            currentSessionId: sourceSessionId,
          }) as AppState;
      if (!ownsExactSourceContainer(scopedState)) {
        return {
          disposition: "source_owner_lost",
          state: null,
          active,
          runtime,
        };
      }
      return { disposition: "current", state: scopedState, active, runtime };
    };

    const publishSourceRuntime = <T>(
      build: (sourceState: AppState) => { patch: Partial<AppState>; value: T },
    ): SourcePublication<T> => {
      let publication: SourcePublication<T> = {
        disposition: "source_owner_lost",
        value: null,
      };
      set((latest) => {
        if (planDiffRevertResetGeneration !== resetGeneration) {
          publication = { disposition: "settings_reset", value: null };
          return {};
        }
        const active = isSessionRuntimeActive(latest, exactSourceSessionKey);
        const runtime = active
          ? createSessionRuntimeFromState(latest)
          : latest.runtimeBySessionKey[exactSourceSessionKey] || null;
        if (!runtime) {
          publication = { disposition: "source_owner_lost", value: null };
          return {};
        }
        const scopedState = (active
          ? latest
          : {
              ...latest,
              ...runtime,
              currentWorkspace: sourceWorkspace,
              currentSessionId: sourceSessionId,
            }) as AppState;
        if (!ownsExactSourceContainer(scopedState)) {
          publication = { disposition: "source_owner_lost", value: null };
          return {};
        }
        const built = build(scopedState);
        publication = { disposition: "published", value: built.value };
        if (active) return built.patch;
        const runtimePatch = pickSessionRuntimePatch(built.patch);
        return {
          runtimeBySessionKey: {
            ...latest.runtimeBySessionKey,
            [exactSourceSessionKey]: {
              ...runtime,
              ...runtimePatch,
            },
          },
        };
      });
      return publication;
    };

    const fenceFailureMessage = (
      disposition: SourceFenceDisposition,
      diskMayHaveChanged: boolean,
    ) => disposition === "settings_reset"
      ? copy.settingsReset(diskMayHaveChanged)
      : copy.sourceOwnerChanged(diskMayHaveChanged);
    const publishWorkspaceMutationVersion = () => {
      invalidateWorkspaceTreeCache();
      const latest = get();
      if (
        planDiffRevertResetGeneration === resetGeneration &&
        resolveSessionWorkspaceKey(latest.currentWorkspace) === sourceWorkspaceKey
      ) {
        latest.bumpWorkspaceContentVersion();
      }
    };

    for (const group of groups) {
      const path = String(group.path || "").trim();
      const taskIds = group.taskIds.filter((id) => Number.isFinite(id));
      if (!path) {
        results.push({ path, taskIds, ok: false, message: copy.noPath });
        continue;
      }

      const sourceSnapshot = readSourceRuntime();
      if (sourceSnapshot.disposition !== "current" || !sourceSnapshot.state) {
        results.push({
          path,
          taskIds,
          ok: false,
          message: fenceFailureMessage(sourceSnapshot.disposition, false),
        });
        continue;
      }
      const state = sourceSnapshot.state;
      const taskIdSet = new Set(taskIds);
      const relatedBlocks = state.taskFlow.filter(
        (block): block is Extract<TaskBlock, { type: "tool" }> =>
          block.type === "tool" && taskIdSet.has(block.id) && !!block.diff,
      );
      const pendingBlock = relatedBlocks.find((block) => block.toolStatus === "pending");
      if (pendingBlock) {
        const rejected = publishSourceRuntime((sourceState) => {
          const request = sourceState.activeActionRequest;
          const marker = sourceState.harnessRunMarker;
          const ownsExactPendingReview =
            request?.kind === "tool_permission" &&
            request.status === "pending" &&
            request.sessionKey === exactSourceSessionKey &&
            request.turnId === pendingBlock.turnId &&
            request.taskId === pendingBlock.id &&
            sourceState.pendingReviewTaskId === pendingBlock.id &&
            typeof sourceState.pendingReviewResolve === "function" &&
            marker?.sessionKey === exactSourceSessionKey &&
            (marker.status === "running" || marker.status === "paused") &&
            marker.turnId === request.turnId &&
            getHarnessActionRunId(marker) === request.runId &&
            (marker.activeParentRunId || null) === (request.parentRunId || null);
          const resolve = ownsExactPendingReview
            ? sourceState.pendingReviewResolve
            : null;
          return {
            patch: {
              taskFlow: sourceState.taskFlow.map((block) =>
                block.id === pendingBlock.id && block.type === "tool"
                  ? {
                      ...block,
                      status: "error",
                      toolStatus: "rejected",
                      message: "Changes rejected by user.",
                    }
                  : block
              ),
              showDiff: false,
              ...(resolve
                ? {
                    pendingReviewResolve: null,
                    pendingReviewTaskId: null,
                    activeActionRequest: null,
                    pendingToolCall: null,
                  }
                : {}),
            },
            value: resolve,
          };
        });
        if (rejected.disposition !== "published") {
          results.push({
            path,
            taskIds,
            ok: false,
            message: fenceFailureMessage(rejected.disposition, false),
          });
          continue;
        }
        if (rejected.value) {
          scheduleRuntimeTask(() => rejected.value?.({ action: "reject" }));
        }
        results.push({ path, taskIds, ok: true, message: copy.rejected });
        continue;
      }

      const executedBlocks = relatedBlocks.filter((block) => block.toolStatus === "executed");
      if (executedBlocks.length === 0) {
        results.push({ path, taskIds, ok: false, message: copy.noExecuted });
        continue;
      }

      const canRevert = executedBlocks.every(supportsFullFileDiffRevert);
      if (!canRevert) {
        const message = copy.unsafeLegacy;
        const publication = publishSourceRuntime((sourceState) => ({
          patch: {
            taskFlow: sourceState.taskFlow.map((block) =>
              block.type === "tool" && taskIdSet.has(block.id)
                ? { ...block, revertStatus: "failed" as const, revertMessage: message }
                : block
            ),
          },
          value: true,
        }));
        results.push({
          path,
          taskIds,
          ok: false,
          message: publication.disposition === "published"
            ? message
            : fenceFailureMessage(publication.disposition, false),
        });
        continue;
      }

      const existed = group.existed ?? executedBlocks[0]?.diff?.existed ?? true;
      const chatTempSessionKey = !sourceWorkspace
        ? resolveGlobalChatSessionKey(sourceSessionId)
        : null;
      const useChatTempStorage = !!chatTempSessionKey && !sourceWorkspace;

      const reverting = publishSourceRuntime((sourceState) => ({
        patch: {
          taskFlow: sourceState.taskFlow.map((block) =>
            block.type === "tool" && taskIdSet.has(block.id) && block.toolStatus === "executed"
              ? { ...block, revertStatus: "reverting" as const, revertMessage: "" }
              : block
          ),
        },
        value: true,
      }));
      if (reverting.disposition !== "published") {
        results.push({
          path,
          taskIds,
          ok: false,
          message: fenceFailureMessage(reverting.disposition, false),
        });
        continue;
      }

      let diskMutationStarted = false;
      try {
        const canonicalPlanPath = canonicalizePlanArtifactPath(path);
        const planArtifactKind = detectPlanArtifactKind(canonicalPlanPath);
        const sanitizedOldText = sanitizePlanArtifactContent(group.oldText);
        if (
          existed &&
          planArtifactKind &&
          planArtifactKind !== "summary" &&
          sanitizedOldText.trim().length > 0
        ) {
          const validation = validatePlanArtifactContent(sanitizedOldText, planArtifactKind);
          if (!validation.ok) {
            throw new Error(copy.invalidPlan(validation.reason || "invalid_plan_artifact"));
          }
        }

        let currentContent = "";
        let missingCurrentFile = false;
        try {
          currentContent = useChatTempStorage
            ? await readChatTempFile(chatTempSessionKey!, path)
            : await readFile(path, sourceWorkspace || undefined);
        } catch {
          missingCurrentFile = true;
        }

        const afterReadFence = readSourceRuntime();
        if (afterReadFence.disposition !== "current") {
          results.push({
            path,
            taskIds,
            ok: false,
            message: fenceFailureMessage(afterReadFence.disposition, false),
          });
          continue;
        }

        if (missingCurrentFile) {
          if (existed) throw new Error(copy.missingExisting);
        } else if (currentContent !== group.newText) {
          throw new Error(copy.conflict);
        }

        diskMutationStarted = true;
        if (!existed) {
          if (useChatTempStorage) {
            await deleteChatTempPath(chatTempSessionKey!, path);
          } else {
            await deleteWorkspacePath(path, sourceWorkspace || undefined);
          }
        } else if (useChatTempStorage) {
          await writeChatTempFile(chatTempSessionKey!, path, group.oldText);
        } else {
          await writeFile(path, group.oldText, sourceWorkspace || undefined);
        }

        const message = existed ? copy.restored : copy.deleted;
        const publication = publishSourceRuntime((sourceState) => {
          const planTransition = buildPlanArtifactRevertTransition(
            sourceState,
            path,
            group.oldText,
            existed,
          );
          return {
            patch: {
              taskFlow: sourceState.taskFlow.map((block) =>
                block.type === "tool" && taskIdSet.has(block.id) && block.toolStatus === "executed"
                  ? { ...block, revertStatus: "reverted" as const, revertMessage: message }
                  : block
              ),
              ...planTransition.patch,
            },
            value: planTransition,
          };
        });
        if (publication.disposition !== "published") {
          publishWorkspaceMutationVersion();
          results.push({
            path,
            taskIds,
            ok: false,
            message: fenceFailureMessage(publication.disposition, true),
          });
          continue;
        }
        const planTransition = publication.value;
        const sideEffectFence = readSourceRuntime();
        if (sideEffectFence.disposition !== "current") {
          publishWorkspaceMutationVersion();
          results.push({
            path,
            taskIds,
            ok: false,
            message: fenceFailureMessage(sideEffectFence.disposition, true),
          });
          continue;
        }
        const pendingPermissionInvalidation = planTransition?.pendingPermissionInvalidation;
        if (pendingPermissionInvalidation) {
          let settled = false;
          try {
            settled = settlePendingPlanToolPermissionInvalidation(pendingPermissionInvalidation);
          } catch (settlementError) {
            logStoreEvent("plan_tool_permission_revert_settlement_failed", {
              requestId: pendingPermissionInvalidation.requestId,
              taskId: pendingPermissionInvalidation.taskId,
              error: settlementError instanceof Error
                ? settlementError.message
                : String(settlementError),
            });
          }
          logStoreEvent("plan_tool_permission_invalidated_by_diff_revert", {
            requestId: pendingPermissionInvalidation.requestId,
            taskId: pendingPermissionInvalidation.taskId,
            sessionKey: exactSourceSessionKey,
            operationId,
            settled,
          });
        } else if (planTransition?.revokedExecutionAbort) {
          try {
            planTransition.revokedExecutionAbort();
            logStoreEvent("plan_execution_aborted_by_diff_revert", {
              path: canonicalPlanPath,
              sessionKey: exactSourceSessionKey,
              operationId,
            });
          } catch (abortError) {
            // The filesystem mutation and source-Session CAS are already
            // committed. An observer/controller throwing during revocation
            // must not rewrite that successful result as a failed revert.
            logStoreEvent("plan_execution_diff_revert_abort_failed", {
              path: canonicalPlanPath,
              sessionKey: exactSourceSessionKey,
              operationId,
              error: abortError instanceof Error
                ? abortError.message
                : String(abortError),
            });
          }
        }
        if (planTransition?.approvalInvalidated) {
          logStoreEvent("plan_authority_invalidated_by_diff_revert", {
            path: canonicalPlanPath,
            sessionKey: exactSourceSessionKey,
            operationId,
          });
        }
        publishWorkspaceMutationVersion();
        results.push({ path, taskIds, ok: true, message });
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const publication = publishSourceRuntime((sourceState) => ({
          patch: {
            taskFlow: sourceState.taskFlow.map((block) =>
              block.type === "tool" && taskIdSet.has(block.id) && block.toolStatus === "executed"
                ? { ...block, revertStatus: "failed" as const, revertMessage: errorMessage }
                : block
            ),
          },
          value: true,
        }));
        if (diskMutationStarted) publishWorkspaceMutationVersion();
        results.push({
          path,
          taskIds,
          ok: false,
          message: publication.disposition === "published"
            ? errorMessage
            : fenceFailureMessage(publication.disposition, diskMutationStarted),
        });
      }
    }

    return results;
  },

  // ── Data Management ──────────────────────────────────────────────────

  clearChatHistory: (workspacePath, review, discardDrafts) => {
    const current = get();
    const visibleWorkspaceKey = resolveSessionWorkspaceKey(current.currentWorkspace);
    const workspaceKey = workspacePath === undefined
      ? visibleWorkspaceKey
      : resolveSessionWorkspaceKey(workspacePath);
    const activeSessionId = workspaceKey === visibleWorkspaceKey ? current.currentSessionId : null;
    if ((review && (review.workspace !== workspaceKey || review.parentId !== undefined || review.scope.running ||
         !review.current() || (review.scope.drafts.length && !discardDrafts))) ||
        (!review && current.sessionsByWorkspace[workspaceKey]?.some(s => s.collaborationMember))) {
      return Promise.reject(new Error("Review all collaboration records before clearing history."));
    }
    const existingTransaction = workspaceClearTransactions.get(workspaceKey);
    if (existingTransaction) return existingTransaction;
    let resolveTransaction!: () => void;
    let rejectTransaction!: (error: unknown) => void;
    const transaction = new Promise<void>((resolve, reject) => {
      resolveTransaction = resolve;
      rejectTransaction = reject;
    });
    workspaceClearTransactions.set(workspaceKey, transaction);
    void (async () => {
    const workspaceClearBarrierToken = beginWorkspaceClearSubmissionBarrier(workspaceKey);
    workspaceClearSubmissionReplayReadySessionKeys.delete(workspaceKey);
    let workspaceClearBarrierOutcome: "cleared" | "preserved" = "preserved";
    let workspaceClearReplayPublicationReady = false;
    let workspaceClearBarrierSettled = false;
    try {
    const activeSessionKey = resolveSessionRuntimeKey(workspaceKey, activeSessionId);
    const activeRuntime = activeSessionKey ? createSessionRuntimeFromState(current) : null;
    const ownedRuntimesForRecovery = new Map<string, SessionRuntimeState>();
    const ownedSessionId = (sessionKey: string) => {
      const owner = parseSessionRuntimeKey(sessionKey);
      return owner?.workspaceKey === workspaceKey ? String(owner.sessionId) : null;
    };
    Object.entries(current.runtimeBySessionKey).forEach(([sessionKey, runtime]) => {
      if (ownedSessionId(sessionKey)) {
        ownedRuntimesForRecovery.set(sessionKey, runtime);
      }
    });
    if (activeSessionKey && activeRuntime) {
      ownedRuntimesForRecovery.set(activeSessionKey, activeRuntime);
    }
    const sessionIds = new Set<string>(
      (current.sessionsByWorkspace[workspaceKey] || []).map((session) => String(session.id)),
    );
    if (activeSessionId != null) sessionIds.add(String(activeSessionId));
    ownedRuntimesForRecovery.forEach((_, sessionKey) => {
      const sessionId = ownedSessionId(sessionKey);
      if (sessionId) sessionIds.add(sessionId);
    });

    const revocations = revokeWorkspaceSessionRuntimesBeforeClear({
      workspaceKey,
      activeSessionKey,
      activeRuntime,
      runtimeBySessionKey: current.runtimeBySessionKey,
      closeHarness: (marker) => !!closeHarnessRunMarkerForSessionDeletion({
        runId: marker.runId,
        sessionKey: marker.sessionKey,
        turnId: marker.turnId!,
        instanceId: marker.instanceId,
        startedAt: marker.startedAt,
      }),
      onError: (sessionKey, phase, error) => {
        logStoreEvent("workspace_history_runtime_revocation_failed", {
          workspaceKey,
          sessionKey,
          phase,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
    revocations.forEach((revocation) => {
      logStoreEvent("workspace_history_runtime_revoked", {
        workspaceKey,
        ...revocation,
      });
    });

    const pendingSummary = current.config.language === "en"
      ? "History clearing was requested. The previous runtime was revoked before storage mutation."
      : "已请求清空历史；旧运行已在存储变更前撤销。";
    set((state) => {
      const runtimeBySessionKey = { ...state.runtimeBySessionKey };
      Object.keys(runtimeBySessionKey).forEach((sessionKey) => {
        if (ownedSessionId(sessionKey)) delete runtimeBySessionKey[sessionKey];
      });
      const ownsVisibleSession = resolveSessionWorkspaceKey(state.currentWorkspace) === workspaceKey &&
        state.currentSessionId === activeSessionId;
      if (!ownsVisibleSession) return { runtimeBySessionKey };
      return {
        ...buildHistoryClearRevokedRuntime(
          createSessionRuntimeFromState(state),
          pendingSummary,
        ),
        currentSessionId: null,
        activeSessionByWorkspace: {
          ...state.activeSessionByWorkspace,
          [workspaceKey]: null,
        },
        runtimeBySessionKey,
      };
    });
    logStoreEvent("workspace_history_runtime_generation_revoked", {
      workspaceKey,
      activeSessionKey,
      runtimeOwnerCount: ownedRuntimesForRecovery.size,
    });

    try {
      await clearProjectSessions(workspaceKey, Array.from(sessionIds), review?.persisted);
    } catch (error) {
      if (invalidatedWorkspaceClearTransactions.has(transaction)) {
        logStoreEvent("workspace_history_clear_recovery_skipped_invalidated", {
          workspaceKey,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
      const failureSummary = current.config.language === "en"
        ? "History clearing could not be persisted. The Session was preserved, and its revoked turn was canceled and closed. Send a new instruction to continue."
        : "历史清理未能持久化。Session 已保留，已撤销的回合已取消并收口；可发送新指令继续。";
      const terminalizedAt = Date.now();
      const recoveryState = get();
      const recoverySessions = recoveryState.sessionsByWorkspace[workspaceKey] || [];
      const terminalRuntimes = new Map<string, SessionRuntimeState>();
      const terminalSessionRecords = new Map<string, Session>();
      let memoryFallbackCount = 0;

      ownedRuntimesForRecovery.forEach((runtime, sessionKey) => {
        const terminalRuntime = createSessionRuntimeFromState(
          buildHistoryClearFailedTerminalRuntime({
            runtime: createSessionRuntimeFromState(runtime),
            sessionKey,
            message: failureSummary,
            nextTaskId: get()._nextTaskId,
            now: terminalizedAt,
          }),
        );
        terminalRuntimes.set(sessionKey, terminalRuntime);
        const ownerSessionId = ownedSessionId(sessionKey);
        const ownerSession = recoverySessions.find(
          (session) => String(session.id) === ownerSessionId,
        );
        if (!ownerSession) {
          memoryFallbackCount += 1;
          logStoreEvent("workspace_history_terminal_snapshot_memory_fallback", {
            workspaceKey,
            sessionKey,
            sessionId: ownerSessionId || null,
            reason: "session_record_missing",
          });
          return;
        }
        const updatedAt = new Date(terminalizedAt).toISOString();
        terminalSessionRecords.set(sessionKey, {
          ...ownerSession,
          messages: sanitizeTaskBlocksForPersist(terminalRuntime.taskFlow || []),
          runtimeSnapshot: buildSessionRuntimeSnapshotFromStoreState({
            ...recoveryState,
            ...terminalRuntime,
            currentWorkspace: workspaceKey,
            currentSessionId: ownerSession.id,
          }),
          updatedAt,
          updatedAtMs: terminalizedAt,
        });
      });

      // Keep the Session invisible until every affected owner has had a chance
      // to durably record its terminal Turn projection. A failed owner save is
      // an explicit memory fallback, never a reason to republish an open Turn.
      for (const [sessionKey, terminalSession] of terminalSessionRecords) {
        if (invalidatedWorkspaceClearTransactions.has(transaction)) break;
        try {
          const saved = await saveProjectSession(workspaceKey, terminalSession);
          if (saved && typeof saved === "object") {
            terminalSessionRecords.set(sessionKey, {
              ...terminalSession,
              ...(saved as Partial<Session>),
              id: terminalSession.id,
              messages: terminalSession.messages,
              runtimeSnapshot: terminalSession.runtimeSnapshot,
            });
          }
          logStoreEvent("workspace_history_terminal_snapshot_persisted", {
            workspaceKey,
            sessionKey,
            sessionId: terminalSession.id,
          });
        } catch (saveError) {
          memoryFallbackCount += 1;
          logStoreEvent("workspace_history_terminal_snapshot_memory_fallback", {
            workspaceKey,
            sessionKey,
            sessionId: terminalSession.id,
            reason: "session_save_failed",
            error: saveError instanceof Error ? saveError.message : String(saveError),
          });
        }
      }

      if (invalidatedWorkspaceClearTransactions.has(transaction)) {
        logStoreEvent("workspace_history_clear_recovery_skipped_invalidated", {
          workspaceKey,
          phase: "after_terminal_persistence",
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }

      set((state) => {
        const workspaceSessions = state.sessionsByWorkspace[workspaceKey] || [];
        const survivingSessionIds = new Set(workspaceSessions.map((session) => String(session.id)));
        const runtimeBySessionKey = { ...state.runtimeBySessionKey };
        terminalRuntimes.forEach((runtime, sessionKey) => {
          const ownerSessionId = ownedSessionId(sessionKey);
          if (!ownerSessionId || !survivingSessionIds.has(ownerSessionId)) return;
          runtimeBySessionKey[sessionKey] = createSessionRuntimeFromState(runtime);
        });
        const sessionsByWorkspace = {
          ...state.sessionsByWorkspace,
          [workspaceKey]: workspaceSessions.map((session) => {
            const sessionKey = `${workspaceKey}:${session.id}`;
            const terminalSession = terminalSessionRecords.get(sessionKey);
            return terminalSession
              ? { ...session, ...terminalSession, id: session.id, active: session.active }
              : session;
          }),
        };
        const visibleRuntime = activeSessionKey && survivingSessionIds.has(String(activeSessionId))
          ? terminalRuntimes.get(activeSessionKey) || null
          : null;
        const shouldPublishVisibleRuntime = !!visibleRuntime &&
          resolveSessionWorkspaceKey(state.currentWorkspace) === workspaceKey &&
          state.currentSessionId == null;
        return shouldPublishVisibleRuntime
          ? { ...visibleRuntime, sessionsByWorkspace, runtimeBySessionKey }
          : { sessionsByWorkspace, runtimeBySessionKey };
      });
      if (activeSessionKey && activeSessionId != null) {
        set((state) => {
          const sessionStillExists = (state.sessionsByWorkspace[workspaceKey] || []).some(
            (session) => String(session.id) === String(activeSessionId),
          );
          if (!sessionStillExists) return {};
          const shouldRestoreVisibleSession =
            resolveSessionWorkspaceKey(state.currentWorkspace) === workspaceKey &&
            state.currentSessionId == null;
          const shouldRestoreWorkspacePointer = state.activeSessionByWorkspace[workspaceKey] == null;
          if (!shouldRestoreVisibleSession && !shouldRestoreWorkspacePointer) return {};
          return {
            ...(shouldRestoreVisibleSession ? { currentSessionId: activeSessionId } : {}),
            ...(shouldRestoreWorkspacePointer
              ? {
                  activeSessionByWorkspace: {
                    ...state.activeSessionByWorkspace,
                    [workspaceKey]: activeSessionId,
                  },
                }
              : {}),
          };
        });
      }
      workspaceClearReplayPublicationReady = true;
      logStoreEvent("workspace_history_clear_failed", {
        workspaceKey,
        ownerCount: sessionIds.size,
        terminalOwnerCount: terminalRuntimes.size,
        memoryFallbackCount,
        recovery: "session_preserved_turns_canceled",
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    if (invalidatedWorkspaceClearTransactions.has(transaction)) {
      logStoreEvent("workspace_history_clear_publication_skipped_invalidated", {
        workspaceKey,
        outcome: "cleared",
      });
      return;
    }
    // Durable deletion is the monotonic capability boundary. Even if a later
    // local publication hook throws, no replay may reuse the deleted Session.
    workspaceClearBarrierOutcome = "cleared";

    set((s) => {
      const sessionsByWorkspace = { ...s.sessionsByWorkspace };
      const activeSessionByWorkspace = { ...s.activeSessionByWorkspace };
      const runtimeBySessionKey = { ...s.runtimeBySessionKey };
      delete sessionsByWorkspace[workspaceKey];
      delete activeSessionByWorkspace[workspaceKey];
      Object.keys(runtimeBySessionKey).forEach((key) => {
        if (ownedSessionId(key)) delete runtimeBySessionKey[key];
      });
      const workspaceStillVisible = resolveSessionWorkspaceKey(s.currentWorkspace) === workspaceKey;
      if (!workspaceStillVisible) {
        return { sessionsByWorkspace, activeSessionByWorkspace, runtimeBySessionKey };
      }
      return {
        taskFlow: [],
        runtimeEvents: [],
        harnessRunMarker: null,
        agentMessages: [],
        contextMemoryState: null,
        contextMemoryStateByRuntimeKey: {},
        providerCompatibilityByRuntimeKey: {},
        messages: [],
        selectedDiffTaskId: null,
        selectedMainModeKey: "main_mode",
        conversationTurns: [],
        currentTurnId: null,
        currentTurnState: createDefaultCurrentTurnState(),
        pendingRunDecision: null,
        pendingRunDecisionResolver: null,
        isGenerating: false,
        agentStatus: "idle",
        abortController: null,
        elapsedTime: 0,
        pendingReviewResolve: null,
        pendingReviewTaskId: null,
        activeActionRequest: null,
        turnRuntimeCheckpoints: {},
        runtimeV2Checkpoints: {},
        runtimeV2EmergencyTerminalEnvelopes: {},
        subagentClosureReceiptLedger: null,
        pendingToolCall: null,
        executionConsentPolicy: "ask_per_turn",
        currentTurnExecutionConsent: { turnId: null, granted: false },
        fullAccess: false,
        autoApproveTools: false,
        autoApproveToolScopes: [],
        preferSubagents: false,
        webSearchEnabled: false,
        webSearchProvider: DEFAULT_WEB_SEARCH_PROVIDER,
        webSearchSelection: FOLLOW_DEFAULT_WEB_SEARCH_SELECTION,
        approvedLocalFileReadPaths: [],
        approvedShellPermissionRules: [],
        readOnlyAutoApproveForSession: false,
        queuedUserMessage: null,
        activeGuidance: null,
        workspaceTurnQueue: null,
        workspaceInstructionLedger: [],
        transcriptPartial: false,
        transcriptLoadedTurns: 0,
        transcriptTotalTurns: 0,
        planArtifacts: [],
        planTasks: [],
        planExecutionEvidenceLedger: [],
        planExecutionEvidenceCount: 0,
        planAutoResumeCount: 0,
        planExecutionProgressSnapshot: null,
        planLifecycle: createEmptyPlanLifecycleForSession(null),
        planStage: "idle",
        isPlanApproved: false,
        planApprovalChoice: null,
        pendingPlanApprovalHandoff: null,
        planApprovalExecutionStartedForTurnId: null,
        clearedPlanTurnId: null,
        showPlanPanel: false,
        normalizedStreamState: defaultNormalizedStreamState,
        resolvedInstructionSet: null,
        instructionSources: [],
        loadedHookDefinitions: defaultHookDefinitions,
        hookExecutionRecords: [],
        instructionLastLoadedAt: null,
        hookLastLoadedAt: null,
        sessionHookCache: [],

        currentSessionId: null,
        sessionsByWorkspace,
        activeSessionByWorkspace,
        runtimeBySessionKey,
      };
    });
    workspaceClearReplayPublicationReady = true;
    logStoreEvent("workspace_history_cleared", {
      workspaceKey,
      ownerCount: sessionIds.size,
      runtimeOwnerCount: revocations.length,
    });
    } finally {
      if (!workspaceClearBarrierSettled) {
        workspaceClearBarrierSettled = true;
        const barrierSettlement = settleWorkspaceClearSubmissionBarrier({
          token: workspaceClearBarrierToken,
          outcome: workspaceClearBarrierOutcome,
        });
        if (barrierSettlement.settled) {
          const latest = get();
          if (
            workspaceClearReplayPublicationReady &&
            resolveSessionWorkspaceKey(latest.currentWorkspace) === workspaceKey
          ) {
            get().markWorkspaceClearSubmissionReplayReady(
              workspaceKey,
              latest.currentSessionId,
            );
          }
          scheduleWorkspaceClearSubmissionReplay(workspaceKey);
        }
      }
    }
    })().then(
      () => {
        if (workspaceClearTransactions.get(workspaceKey) === transaction) {
          workspaceClearTransactions.delete(workspaceKey);
        }
        resolveTransaction();
      },
      (error) => {
        if (workspaceClearTransactions.get(workspaceKey) === transaction) {
          workspaceClearTransactions.delete(workspaceKey);
        }
        rejectTransaction(error);
      },
    );
    return transaction;
  },

  resetAllSettings: () => {
    // Invalidate every async Diff revert before revocation or state clearing.
    // A late filesystem promise may settle, but it can no longer republish a
    // retired Plan or transient capability into the reset Store.
    planDiffRevertResetGeneration += 1;
    const current = get();
    const activeSessionKey = resolveSessionRuntimeKey(
      resolveSessionWorkspaceKey(current.currentWorkspace),
      current.currentSessionId,
    );
    const hasActiveRuntimeCapability = current.currentSessionId != null ||
      !!current.abortController ||
      !!current.pendingRunDecisionResolver ||
      !!current.pendingReviewResolve ||
      !!current.harnessRunMarker;
    const revocations = revokeAllSessionRuntimesBeforeSettingsReset({
      activeSessionKey,
      activeRuntime: hasActiveRuntimeCapability
        ? createSessionRuntimeFromState(current)
        : null,
      runtimeBySessionKey: current.runtimeBySessionKey,
      closeHarness: (marker) => !!closeHarnessRunMarkerForSessionDeletion({
        runId: marker.runId,
        sessionKey: marker.sessionKey,
        turnId: marker.turnId!,
        instanceId: marker.instanceId,
        startedAt: marker.startedAt,
      }),
      onError: (identity, phase, error) => {
        logStoreEvent("settings_reset_runtime_revocation_failed", {
          ...identity,
          phase,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
    revocations.forEach(({ identity, ...result }) => {
      logStoreEvent("settings_reset_runtime_revoked", {
        ...identity,
        ...result,
      });
    });
    for (const transaction of workspaceClearTransactions.values()) {
      invalidatedWorkspaceClearTransactions.add(transaction);
    }
    workspaceClearTransactions.clear();
    discardAllWorkspaceClearSubmissionStateForSettingsReset();
    scheduledWorkspaceClearSubmissionReplays.clear();
    workspaceClearSubmissionReplayAttempts.clear();
    workspaceClearSubmissionReplayNotReady.clear();
    workspaceClearSubmissionReplayReadySessionKeys.clear();
    set({
      config: defaultConfig,
      skills: defaultSkills,
      externalSkillSelections: [],
      externalSkillSources: normalizeExternalSkillSources(undefined),
      knowledgeBases: defaultKnowledgeBases,
      mcpServers: DEFAULT_MCP_SERVERS,
      mcpDiscoveredTools: [],
      mcpToolServerMap: {},
      sessionsByWorkspace: {},
      workspaces: [],
      workspaceGitStatusVersion: {},
      activeSessionByWorkspace: {},
      runtimeBySessionKey: {},
      selectedWorkspace: "",
      currentSessionId: null,
      selectedMainModeKey: "main_mode",

      taskFlow: [],
      runtimeEvents: [],
      agentMessages: [],
      contextMemoryState: null,
      contextMemoryStateByRuntimeKey: {},
      providerCompatibilityByRuntimeKey: {},
      messages: [],
      selectedDiffTaskId: null,
      input: "",
      contextMentions: [],
      attachedFiles: [],
      lockedComposerIntent: null,
      lockedComposerCommand: null,
      conversationTurns: [],
      currentTurnId: null,
      currentTurnState: createDefaultCurrentTurnState(),
      pendingRunDecision: null,
      pendingRunDecisionResolver: null,
      pendingReviewResolve: null,
      pendingReviewTaskId: null,
      activeActionRequest: null,
      turnRuntimeCheckpoints: {},
      runtimeV2Checkpoints: {},
      runtimeV2EmergencyTerminalEnvelopes: {},
      subagentClosureReceiptLedger: null,
      pendingToolCall: null,
      abortController: null,
      agentStatus: "idle",
      isGenerating: false,
      elapsedTime: 0,
      executionConsentPolicy: "ask_per_turn",
      currentTurnExecutionConsent: { turnId: null, granted: false },
      fullAccess: false,
      autoApproveTools: false,
      autoApproveToolScopes: [],
      preferSubagents: false,
      webSearchEnabled: false,
      webSearchProvider: DEFAULT_WEB_SEARCH_PROVIDER,
      webSearchSelection: FOLLOW_DEFAULT_WEB_SEARCH_SELECTION,
      approvedLocalFileReadPaths: [],
      approvedShellPermissionRules: [],
      readOnlyAutoApproveForSession: false,
      queuedUserMessage: null,
      activeGuidance: null,
      workspaceTurnQueue: null,
      workspaceInstructionLedger: [],
      transcriptPartial: false,
      transcriptLoadedTurns: 0,
      transcriptTotalTurns: 0,
      resolvedInstructionSet: null,
      instructionSources: [],
      loadedHookDefinitions: defaultHookDefinitions,
      hookExecutionRecords: [],
      instructionLastLoadedAt: null,
      hookLastLoadedAt: null,
      sessionHookCache: [],

      planArtifacts: [],
      planTasks: [],
      planExecutionEvidenceLedger: [],
      planExecutionEvidenceCount: 0,
      planAutoResumeCount: 0,
      planExecutionProgressSnapshot: null,
      planLifecycle: createEmptyPlanLifecycleForSession(null),
      planStage: "idle",
      isPlanApproved: false,
      planApprovalChoice: null,
      pendingPlanApprovalHandoff: null,
      planApprovalExecutionStartedForTurnId: null,
      clearedPlanTurnId: null,
      showPlanPanel: false,
      normalizedStreamState: defaultNormalizedStreamState,
      harnessRunMarker: null,
      ...getClosedSessionPanelPatch(),
    });
  },

  // ── Workflow Mode ──────────────────────────────────────────────────

  planLifecycle: createEmptyPlanLifecycleForSession(null, { now: 0 }),
  isPlanApproved: false,
  planApprovalChoice: null,
  pendingPlanApprovalHandoff: null,
  planApprovalExecutionStartedForTurnId: null,
  clearedPlanTurnId: null,
  planArtifacts: [],
  planStage: "idle",
  planTasks: [],
  planExecutionEvidenceLedger: [],
  planExecutionEvidenceCount: 0,
  planAutoResumeCount: 0,
  planExecutionProgressSnapshot: null,
  normalizedStreamState: defaultNormalizedStreamState,
  runtimeEvents: [],
  harnessRunMarker: null,
  turnRuntimeCheckpoints: {},
  runtimeV2Checkpoints: {},
  runtimeV2EmergencyTerminalEnvelopes: {},
  subagentClosureReceiptLedger: null,
  setWorkflowMode: (mode) => set((s) => {
    const workflowMode = resolveWorkspaceAwareWorkflowMode(
      mode,
      Boolean(String(s.currentWorkspace || "").trim()),
    );
    return {
      config: { ...s.config, workflowMode },
      ...(workflowMode === "chat" ? { showPlanPanel: false, showDiff: false } : {}),
    };
  }),
  setPlanStage: (stage) => set({ planStage: stage }),
  upsertPlanArtifact: (artifact) => {
    const invalidatedPlanToolReviewRef: {
      current: PendingPlanToolPermissionInvalidation | null;
    } = { current: null };
    const revokedPlanExecutionAbortRef: { current: (() => void) | null } = { current: null };
    set((s) => {
      const preparedCommit = preparePlanArtifactCommit(artifact);
      if (!preparedCommit.accepted) {
        if (preparedCommit.gate === "authority") {
          logStoreEvent("plan_artifact_rejected_by_authority_gate", {
            path: artifact.path,
            kind: artifact.kind,
            reason: preparedCommit.reason,
          });
        } else if (preparedCommit.gate === "typed_contract") {
          logStoreEvent("plan_artifact_rejected_by_typed_contract_gate", {
            path: artifact.path,
            kind: artifact.kind,
            failures: preparedCommit.failures,
            candidateHashMismatch: preparedCommit.candidateHashMismatch,
            authoringContractMismatch: preparedCommit.authoringContractMismatch,
          });
        } else {
          logStoreEvent("plan_artifact_rejected_before_commit", {
            path: artifact.path,
            kind: artifact.kind,
            gate: preparedCommit.gate,
          });
        }
        return {};
      }
      const commit = reducePlanArtifactCommit({
        state: {
          artifacts: s.planArtifacts,
          tasks: s.planTasks,
          evidenceLedger: s.planExecutionEvidenceLedger,
          isApproved: s.isPlanApproved,
          stage: s.planStage,
        },
        commit: preparedCommit.commit,
      });
      if (!commit.accepted) {
        if (commit.gate === "authority") {
          logStoreEvent("plan_artifact_rejected_by_authority_gate", {
            path: artifact.path,
            kind: artifact.kind,
            reason: commit.reason,
          });
        } else if (commit.gate === "identity") {
          logStoreEvent("plan_artifact_rejected_by_identity_gate", {
            path: artifact.path,
            canonicalPath: commit.canonicalPath,
            kind: artifact.kind,
          });
        } else if (commit.gate === "typed_contract") {
          logStoreEvent("plan_artifact_rejected_by_typed_contract_gate", {
            path: artifact.path,
            kind: artifact.kind,
            failures: commit.failures,
            candidateHashMismatch: commit.candidateHashMismatch,
            authoringContractMismatch: commit.authoringContractMismatch,
          });
        } else {
          logStoreEvent("plan_artifact_rejected_by_quality_gate", {
            path: artifact.path,
            kind: artifact.kind,
            reason: commit.reason,
            contentChars: commit.contentChars,
          });
        }
        return {};
      }

      const {
        canonicalPath,
        artifacts: nextArtifacts,
        tasks: normalizedTasks,
        droppedTasks,
        artifactIdentity: nextArtifactIdentity,
        reviewIdentity: nextReviewIdentity,
      } = commit;
      if (droppedTasks.length > 0) {
        logStoreEvent("plan_tasks_preserved_missing_history", {
          path: artifact.path,
          droppedTasks: droppedTasks.map((task) => task.text).slice(0, 8),
          droppedCount: droppedTasks.length,
        });
      }
      const lifecycleSessionKey = resolveSessionRuntimeKey(
        resolveSessionWorkspaceKey(s.currentWorkspace),
        s.currentSessionId,
      ) || UNBOUND_PLAN_SESSION_KEY;
      const lifecycleNow = Date.now();
      let nextPlanLifecycle = transitionPlanLifecycleArtifactIdentity({
        lifecycle: s.planLifecycle,
        sessionKey: lifecycleSessionKey,
        artifactIdentity: toPlanLifecycleArtifactIdentity(nextArtifactIdentity),
        now: lifecycleNow,
      });
      const approvalInvalidated = Boolean(
        (s.isPlanApproved || s.planLifecycle.approvalLease) &&
        !nextPlanLifecycle.approvalLease,
      );
      const planToolInvalidation = buildPendingPlanToolPermissionInvalidation(
        s,
        approvalInvalidated,
      );
      invalidatedPlanToolReviewRef.current = planToolInvalidation;
      if (
        approvalInvalidated &&
        !planToolInvalidation &&
        isHarnessMarkerOwnedByPlanExecution({
          lifecycle: s.planLifecycle,
          marker: s.harnessRunMarker,
        }) &&
        s.abortController &&
        !s.abortController.signal.aborted
      ) {
        revokedPlanExecutionAbortRef.current = () => s.abortController?.abort();
      }
      const effectivePlanApproved = s.isPlanApproved &&
        isPlanApprovalLeaseBoundToState(nextPlanLifecycle);
      const shouldRefreshPlanReviewRequest =
        s.activeActionRequest?.kind === "plan_review" &&
        !!nextReviewIdentity &&
        (
          s.activeActionRequest.planRevision !== nextReviewIdentity.revision ||
          s.activeActionRequest.artifactHash !== nextReviewIdentity.artifactHash
        );
      const clearsPlanReviewRequest =
        s.activeActionRequest?.kind === "plan_review" && !nextReviewIdentity;
      const nextPlanReviewRequest = shouldRefreshPlanReviewRequest &&
        s.activeActionRequest?.kind === "plan_review" &&
        nextReviewIdentity
        ? buildPlanReviewActionRequest({
            sessionKey: s.activeActionRequest.sessionKey,
            turnId: s.activeActionRequest.turnId,
            runId: s.activeActionRequest.runId,
            parentRunId: s.activeActionRequest.parentRunId,
            title: s.activeActionRequest.title,
            planRevision: nextReviewIdentity.revision,
            artifactHash: nextReviewIdentity.artifactHash,
            artifactPaths: nextReviewIdentity.artifactPaths,
          })
        : s.activeActionRequest;
      if (
        shouldRefreshPlanReviewRequest &&
        nextPlanReviewRequest?.kind === "plan_review" &&
        nextReviewIdentity
      ) {
        const alignedLifecycle = alignPlanLifecycleWithReview({
          lifecycle: nextPlanLifecycle,
          sessionKey: lifecycleSessionKey,
          request: nextPlanReviewRequest,
          artifactIdentity: nextReviewIdentity,
          now: lifecycleNow,
        });
        if (alignedLifecycle) nextPlanLifecycle = alignedLifecycle;
      }
      const nextStage = derivePlanStageFromArtifacts(
        nextArtifacts,
        approvalInvalidated ? [] : normalizedTasks,
        effectivePlanApproved,
        s.planStage,
      );
      logStoreEvent("plan_artifact_stage_transition", {
        path: canonicalPath,
        kind: artifact.kind,
        previousStage: s.planStage,
        nextStage,
        artifacts: nextArtifacts.length,
        tasks: normalizedTasks.length,
        approved: effectivePlanApproved,
        approvalInvalidated,
        lifecycleStatus: nextPlanLifecycle.status,
        lifecycleVersion: nextPlanLifecycle.version,
      });

      const shouldAutoOpenPlanPanel = !effectivePlanApproved && s.planStage !== "executing";

      return {
        planArtifacts: nextArtifacts,
        planStage: nextStage,
        planTasks: approvalInvalidated ? [] : normalizedTasks,
        planLifecycle: nextPlanLifecycle,
        ...(shouldRefreshPlanReviewRequest
          ? { activeActionRequest: nextPlanReviewRequest }
          : clearsPlanReviewRequest
            ? { activeActionRequest: null }
            : {}),
        ...(planToolInvalidation?.patch || {}),
        clearedPlanTurnId: null,
        ...(approvalInvalidated
          ? {
              isPlanApproved: false,
              planApprovalChoice: null,
              pendingPlanApprovalHandoff: null,
              planApprovalExecutionStartedForTurnId: null,
              currentTurnExecutionConsent: { turnId: null, granted: false },
              planExecutionEvidenceLedger: [],
              planExecutionEvidenceCount: 0,
              planAutoResumeCount: 0,
              planExecutionProgressSnapshot: null,
            }
          : {}),
        ...(shouldAutoOpenPlanPanel
          ? {
              showPlanPanel: true,
              rightPanelTab: s.showDiff && s.rightPanelTab === "diff" ? "diff" as const : "plan" as const,
            }
          : {}),
      };
    });
    const invalidatedPlanToolReview = invalidatedPlanToolReviewRef.current;
    if (invalidatedPlanToolReview) {
      const settled = settlePendingPlanToolPermissionInvalidation(invalidatedPlanToolReview);
      logStoreEvent("plan_tool_permission_invalidated_by_artifact_change", {
        requestId: invalidatedPlanToolReview.requestId,
        taskId: invalidatedPlanToolReview.taskId,
        sessionKey: get().getCurrentSessionKey(),
        settled,
        source: "global_upsert",
      });
    }
    if (revokedPlanExecutionAbortRef.current) {
      try {
        revokedPlanExecutionAbortRef.current();
        logStoreEvent("plan_execution_aborted_by_artifact_change", {
          sessionKey: get().getCurrentSessionKey(),
          source: "global_upsert",
        });
      } catch (error) {
        logStoreEvent("plan_execution_abort_failed_after_artifact_change", {
          sessionKey: get().getCurrentSessionKey(),
          source: "global_upsert",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  },
  clearPlanArtifacts: () => {
    const invalidatedPlanToolReviewRef: {
      current: PendingPlanToolPermissionInvalidation | null;
    } = { current: null };
    const revokedPlanExecutionAbortRef: { current: (() => void) | null } = { current: null };
    set((s) => {
      const before = summarizePlanWorkspaceStateForLog(s);
      const nextRightPanelTab = s.rightPanelTab === "plan" ? "terminal" as const : s.rightPanelTab;
      const sessionKey = resolveSessionRuntimeKey(resolveSessionWorkspaceKey(s.currentWorkspace), s.currentSessionId);
      const lifecycleOwner = ensurePlanLifecycleSessionOwner(
        s.planLifecycle,
        sessionKey || UNBOUND_PLAN_SESSION_KEY,
      );
      const lifecycleReset = reducePlanLifecycle(lifecycleOwner, {
        type: "reset",
        expectedVersion: lifecycleOwner.version,
        at: Date.now(),
      });
      const planToolInvalidation = buildPendingPlanToolPermissionInvalidation(s, true);
      invalidatedPlanToolReviewRef.current = planToolInvalidation;
      if (
        !planToolInvalidation &&
        (s.planLifecycle.approvalLease || s.planLifecycle.executionLease) &&
        isHarnessMarkerOwnedByPlanExecution({
          lifecycle: s.planLifecycle,
          marker: s.harnessRunMarker,
        }) &&
        s.abortController &&
        !s.abortController.signal.aborted
      ) {
        revokedPlanExecutionAbortRef.current = () => s.abortController?.abort();
      }
      const clearsPlanReviewRequest = s.activeActionRequest?.kind === "plan_review";
      const patch = {
        planLifecycle: lifecycleReset.disposition === "rejected"
          ? lifecycleOwner
          : lifecycleReset.state,
        planArtifacts: [],
        planStage: "idle" as const,
        planTasks: [],
        planExecutionEvidenceLedger: [],
        planExecutionEvidenceCount: 0,
        planAutoResumeCount: 0,
        planExecutionProgressSnapshot: null,
        normalizedStreamState: defaultNormalizedStreamState,
        planApprovalChoice: null,
        pendingPlanApprovalHandoff: null,
        planApprovalExecutionStartedForTurnId: null,
        ...(clearsPlanReviewRequest ? { activeActionRequest: null } : {}),
        ...(planToolInvalidation?.patch || {}),
        clearedPlanTurnId: s.conversationTurns.find((turn) => turn.id === s.currentTurnId && isPlanConversationTurn(turn))?.id ||
          [...s.conversationTurns].reverse().find(isPlanConversationTurn)?.id || null,
        isPlanApproved: false,
        showPlanPanel: false,
        rightPanelTab: nextRightPanelTab,
      };
      const runtimeBySessionKey = sessionKey
        ? {
            ...s.runtimeBySessionKey,
            [sessionKey]: {
              ...(s.runtimeBySessionKey[sessionKey] || createSessionRuntimeFromState(s)),
              ...patch,
            },
          }
        : s.runtimeBySessionKey;
      logStoreEvent("planWorkspaceStateChanged", {
        reason: "clearPlanArtifacts",
        before,
        after: summarizePlanWorkspaceStateForLog({ ...s, ...patch }),
        sessionKey,
      });
      return {
        ...patch,
        runtimeBySessionKey,
      };
    });
    const invalidatedPlanToolReview = invalidatedPlanToolReviewRef.current;
    if (invalidatedPlanToolReview) {
      const settled = settlePendingPlanToolPermissionInvalidation(invalidatedPlanToolReview);
      logStoreEvent("plan_tool_permission_invalidated_by_artifact_change", {
        requestId: invalidatedPlanToolReview.requestId,
        taskId: invalidatedPlanToolReview.taskId,
        sessionKey: get().getCurrentSessionKey(),
        settled,
        source: "global_clear",
      });
    }
    if (revokedPlanExecutionAbortRef.current) {
      try {
        revokedPlanExecutionAbortRef.current();
        logStoreEvent("plan_execution_aborted_by_artifact_change", {
          sessionKey: get().getCurrentSessionKey(),
          source: "global_clear",
        });
      } catch (error) {
        logStoreEvent("plan_execution_abort_failed_after_artifact_change", {
          sessionKey: get().getCurrentSessionKey(),
          source: "global_clear",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  },
  planFileAvailability: createPlanFileAvailability(),
  verifyPlanDocumentAvailable: async (reference) => {
    if (reference.kind !== "plan") return true;
    const availability = get().planFileAvailability;
    const scope = planCleanupScope(reference.owner.sessionKey);
    if (!scope || isPlanCleanupPending(availability, reference.owner.sessionKey) ||
        !isPlanDocumentAvailable(availability, reference)) return false;
    const generation = availability.cleanupGenerations.get(scope);
    try {
      const saved = await readPlanDocument(reference);
      if (!saved || !samePlanDocumentRef(saved, reference)) return false;
    } catch (error) {
      const latest = get().planFileAvailability;
      if (latest.cleanupGenerations.get(scope) === generation &&
          String(error).includes("PLAN_DOCUMENT_NOT_FOUND")) {
        const owner = reference.owner;
        set({ planFileAvailability: {
          ...latest,
          missingRevisions: new Set([...latest.missingRevisions, planFileRevisionKey(reference)]),
          unavailablePreviews: new Set([...latest.unavailablePreviews, planPreviewKey(owner.sessionKey, owner.sessionEpoch, owner.turnId)]),
        } });
      }
      return false;
    }
    const latest = get().planFileAvailability;
    return latest.cleanupGenerations.get(scope) === generation && isPlanDocumentAvailable(latest, reference);
  },
  reconcileCurrentPlanFiles: async () => {
    const captured = get();
    const sessionKey = captured.getCurrentSessionKey();
    const sessionEpoch = resolveActiveSessionPlanLifecycleEpoch(captured, sessionKey);
    const scope = planCleanupScope(sessionKey);
    if (!sessionKey || !sessionEpoch || !scope || isPlanCleanupPending(captured.planFileAvailability, sessionKey)) return;
    const references = planFileReferencesForSession(captured, sessionKey, sessionEpoch);
    const legacyArtifacts = captured.planArtifacts.length > 0 && captured.planArtifacts.every(artifact =>
      PLAN_ARTIFACT_PATHS.some(path => canonicalizePlanArtifactPath(path) === canonicalizePlanArtifactPath(artifact.path)))
      ? captured.planArtifacts : null;
    const checkLegacyFiles = legacyArtifacts && references.length === 0 && !captured.isGenerating && captured.agentStatus !== "running" &&
      captured.currentWorkspace.trim() && !captured.planFileAvailability.clearedLegacyAt.has(scope);
    const [, legacyMissingResults] = await Promise.all([
      Promise.all(references.map(reference => captured.verifyPlanDocumentAvailable(reference))),
      checkLegacyFiles ? Promise.all(legacyArtifacts.map(async artifact => {
        try {
          await getFileMetadata(artifact.path, captured.currentWorkspace);
          return false;
        } catch (error) {
          return String(error).includes("FILE_METADATA_NOT_FOUND");
        }
      })) : [],
    ]);
    const latest = get();
    const availability = latest.planFileAvailability;
    if (latest.getCurrentSessionKey() !== sessionKey ||
        resolveActiveSessionPlanLifecycleEpoch(latest, sessionKey) !== sessionEpoch ||
        availability.cleanupGenerations.get(scope) !== captured.planFileAvailability.cleanupGenerations.get(scope) ||
        isPlanCleanupPending(availability, sessionKey)) return;
    const survivingRefs = planFileReferencesForSession(latest, sessionKey, sessionEpoch);
    const missingRefs = survivingRefs.filter(reference => !isPlanDocumentAvailable(availability, reference));
    if (missingRefs.length) {
      const unavailablePreviews = new Set(availability.unavailablePreviews);
      for (const { owner } of missingRefs) {
        unavailablePreviews.add(planPreviewKey(owner.sessionKey, owner.sessionEpoch, owner.turnId));
      }
      if (unavailablePreviews.size !== availability.unavailablePreviews.size) {
        set({ planFileAvailability: { ...availability, unavailablePreviews } });
      }
    }
    const request = latest.activeActionRequest;
    const reviewMissing = request?.kind === "plan_review" && request.sessionKey === sessionKey &&
      !isPlanDocumentAvailable(availability, request.documentRef);
    const clearedLegacyAt = availability.clearedLegacyAt.get(scope);
    const legacyCleared = legacyArtifacts === latest.planArtifacts && (
      (clearedLegacyAt !== undefined && legacyArtifacts.every(artifact => artifact.updatedAt <= clearedLegacyAt)) ||
      (legacyMissingResults.length > 0 && legacyMissingResults.every(Boolean))
    );
    const ownedDocument = resolveSessionPlanDocument(latest.conversationTurns, { sessionKey, sessionEpoch })?.planDocument;
    const visiblePlanMissing = ownedDocument && !isPlanDocumentAvailable(availability, ownedDocument);
    if (latest.isGenerating || latest.agentStatus === "running" || latest.abortController?.signal.aborted === false) return;
    if (reviewMissing || legacyCleared && request?.kind === "plan_review" && !request.documentRef && request.sessionKey === sessionKey) {
      latest.closeTurnAsCanceled(request.turnId, {
        reason: "plan_files_cleared",
        message: latest.config.language === "en" ? "Plan files were cleared." : "计划文件已清理。",
      });
    } else if (request?.status === "pending") {
      return;
    }
    if (reviewMissing || legacyCleared || visiblePlanMissing && !survivingRefs.some(reference => isPlanDocumentAvailable(availability, reference))) {
      get().clearPlanArtifacts();
    }
  },
  deletePersistedPlanFiles: () => {
    const state = get();
    const workspace = state.currentWorkspace.trim();
    const chatTempSessionKey = workspace ? null : resolveGlobalChatSessionKey(state.currentSessionId);
    const scope = workspace ? { workspace } : chatTempSessionKey ? { chatTempSessionKey } : null;
    const scopeKey = workspace || chatTempSessionKey;
    if (!scope || !scopeKey) return Promise.resolve(null);
    const existing = planFileCleanupTransactions.get(scopeKey);
    if (existing) return existing;
    const runtimeSessionKey = state.getCurrentSessionKey();
    const before = summarizePlanWorkspaceStateForLog(state);
    const protectedTurnIds = new Set<string>();
    let protectLegacyFiles = false;
    const collectLivePlanTurns = (sessionKey: string | null, runtime: SessionRuntimeState | AppState) => {
      const active = runtime.isGenerating || runtime.agentStatus === "running" || runtime.harnessRunMarker?.status === "running";
      const review = runtime.activeActionRequest?.kind === "plan_review" ? runtime.activeActionRequest : null;
      const reviewInFlight = !!sessionKey && state.isPlanReviewDecisionPending?.(sessionKey) && review;
      if (reviewInFlight) protectedTurnIds.add(reviewInFlight.turnId);
      if (runtime.pendingPlanApprovalHandoff) protectedTurnIds.add(runtime.pendingPlanApprovalHandoff.planTurnId);
      for (const turn of runtime.conversationTurns) {
        if (!isConversationTurnRuntimeClosed(turn.runtimeOutcome) &&
            (turn.planDocument?.kind === "plan" || isPlanConversationTurn(turn) || turn.approvedPlanContinuation) &&
            (turn.status === "executing" || active && turn.id === runtime.currentTurnId)) {
          protectedTurnIds.add(turn.id);
          if (turn.approvedPlanContinuation) protectedTurnIds.add(turn.approvedPlanContinuation.turn.turnId);
        }
      }
      if ((active || reviewInFlight || runtime.pendingPlanApprovalHandoff) && runtime.planArtifacts.some(artifact =>
        PLAN_ARTIFACT_PATHS.some(path => canonicalizePlanArtifactPath(path) === canonicalizePlanArtifactPath(artifact.path)))) {
        protectLegacyFiles = true;
      }
    };
    collectLivePlanTurns(runtimeSessionKey, state);
    for (const owner of pendingApprovedPlanFollowups.values()) {
      if (planCleanupScope(owner.sessionKey) === scopeKey) protectedTurnIds.add(owner.turnId);
    }
    if (workspace) {
      for (const [key, runtime] of Object.entries(state.runtimeBySessionKey)) {
        if (key !== runtimeSessionKey && planCleanupScope(key) === scopeKey) collectLivePlanTurns(key, runtime);
      }
    }
    const startedAt = Date.now();
    const availability = state.planFileAvailability;
    const cleanupGenerations = new Map(availability.cleanupGenerations);
    cleanupGenerations.set(scopeKey, (cleanupGenerations.get(scopeKey) || 0) + 1);
    const transaction = Promise.resolve().then(async () => {
      try {
        const result = await deletePlanFiles({
          ...scope,
          ...(protectedTurnIds.size ? { protectedTurnIds: [...protectedTurnIds] } : {}),
          ...(protectLegacyFiles ? { protectLegacyFiles } : {}),
        });
        const { removedDocumentIds, removedLegacyFiles } = result;
        const protectedPlanFiles = result.protectedPlanFiles ?? protectedTurnIds.size;
        set((latest) => {
          const availability = latest.planFileAvailability;
          const removedDocuments = new Set(availability.removedDocuments);
          const clearedLegacyAt = new Map(availability.clearedLegacyAt);
          for (const id of removedDocumentIds) removedDocuments.add(planFileKey(scopeKey, id));
          if (removedLegacyFiles) clearedLegacyAt.set(scopeKey, startedAt);
          return { planFileAvailability: { ...availability, removedDocuments, clearedLegacyAt } };
        });
        logStoreEvent("planFilesCleared", {
          path: ".MAIN/plans",
          workspace: workspace || null,
          chatTempSessionKey,
          runtimeSessionKey,
          removedDocumentCount: removedDocumentIds.length,
          removedLegacyFiles,
          protectedPlanFiles,
          before,
        });
        return { removedDocumentIds, removedLegacyFiles, protectedPlanFiles };
      } catch (error) {
        logStoreEvent("planFilesClearFailed", {
          workspace: workspace || null,
          chatTempSessionKey,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      } finally {
        set((latest) => {
          const availability = latest.planFileAvailability;
          const pendingScopes = new Set(availability.pendingScopes);
          pendingScopes.delete(scopeKey);
          return { planFileAvailability: { ...availability, pendingScopes } };
        });
        invalidateWorkspaceTreeCache();
        get().bumpWorkspaceContentVersion();
        try {
          if (planCleanupScope(get().getCurrentSessionKey()) === scopeKey) await get().reconcileCurrentPlanFiles();
        } finally {
          planFileCleanupTransactions.delete(scopeKey);
        }
      }
    });
    planFileCleanupTransactions.set(scopeKey, transaction);
    set({ planFileAvailability: { ...availability, cleanupGenerations, pendingScopes: new Set([...availability.pendingScopes, scopeKey]) } });
    return transaction;
  },
  deleteBrowserValidationArtifacts: async () => {
    const state = get();
    const sessionKey = !state.currentWorkspace.trim()
      ? resolveGlobalChatSessionKey(state.currentSessionId)
      : null;
    try {
      if (sessionKey) {
        await deleteChatTempPath(sessionKey, ".MAIN/browser-validation");
      } else {
        await deleteWorkspacePath(".MAIN/browser-validation", state.currentWorkspace || undefined);
      }
    } finally {
      invalidateWorkspaceTreeCache();
      get().bumpWorkspaceContentVersion();
    }
  },
  setPlanTasks: (tasks) => set((s) => ({
    planTasks: reconcilePlanTaskCompletion(
      s.planTasks,
      tasks,
      s.planExecutionEvidenceLedger,
      {
        preserveMissing: s.isPlanApproved || s.planStage === "executing" || s.planStage === "completed" || s.planTasks.length > 0,
        highlightNext: s.isPlanApproved && s.planExecutionEvidenceLedger.length > 0,
      },
    ),
  })),
  setNormalizedStreamState: (state) => set({ normalizedStreamState: state }),
  isPlanReviewDecisionPending: (sessionKey) => pendingPlanReviewDecisions.has(sessionKey),
  requestPlanRevision: async (request, feedback) => {
    const text = feedback.trim();
    const state = get();
    if (!text || !isCurrentPlanReview(state, request) || hasQueuedPlanReviewRevision(state, request) ||
        pendingPlanReviewDecisions.has(request.sessionKey) || isPlanCleanupPending(state.planFileAvailability, request.sessionKey)) return false;
    pendingPlanReviewDecisions.add(request.sessionKey);
    try {
      if (request.documentRef && !await get().verifyPlanDocumentAvailable(request.documentRef)) return false;
      if (!isCurrentPlanReview(get(), request)) return false;
      const accepted = await get().acceptWorkspaceInstruction({
        text,
        source: "plan_adjustment",
        contextMentions: [],
        attachedFiles: [],
        dispatchHints: {
          resolvedIntent: "plan",
          runtimeIntentOverride: "plan",
          skipIntentResolution: true,
          preservePlanState: true,
          parentPlanTurnId: request.turnId,
          replacePlanReview: JSON.parse(JSON.stringify(request)),
        },
      });
      if (!accepted.accepted || (accepted.durability === "memory" && accepted.queuePosition === 0)) return false;
      get().dispatchNextWorkspaceInstruction(request.sessionKey);
      return true;
    } finally {
      pendingPlanReviewDecisions.delete(request.sessionKey);
    }
  },
  approvePlan: async (approvalChoice, expectedIdentity, collaborate) => {
    const initial = get();
    const request = initial.activeActionRequest?.kind === "plan_review" ? initial.activeActionRequest : null;
    if (collaborate !== undefined && (!expectedIdentity || !request || typeof collaborate !== "boolean")) return false;
    const collaborationChoice = (turn: ConversationTurn) => {
      if (collaborate === undefined || turn.id !== request?.turnId || turn.collaboration?.assignments.length) return {};
      const collaboration = collaborate ? turn.collaboration ?? newSessionCollaboration(turn.id, Date.now()) : undefined;
      if (collaboration) logCollaboration("enabled", { batch: collaboration, origin: "approval" });
      return { collaboration };
    };
    if (expectedIdentity && (!request || !isCurrentPlanReview(initial, expectedIdentity))) return false;
    if (request && (pendingPlanReviewDecisions.has(request.sessionKey) || hasQueuedPlanReviewRevision(initial, request) ||
        isPlanCleanupPending(initial.planFileAvailability, request.sessionKey))) return false;
    if (request) pendingPlanReviewDecisions.add(request.sessionKey);
    try {
      if (request?.documentRef && (!await get().verifyPlanDocumentAvailable(request.documentRef) || !isCurrentPlanReview(get(), request))) return false;
      const state = get();
      const approvedTurnId = state.currentTurnId;
      const runtimeV2Checkpoint = approvedTurnId
        ? normalizeRuntimeV2Checkpoint(
            state.runtimeV2Checkpoints[approvedTurnId],
            { turnId: approvedTurnId },
          )
        : null;
      const runtimeV2Review = resolveRuntimeV2PlanReviewFromAggregate(
        runtimeV2Checkpoint?.aggregate,
      );
      if (
        runtimeV2Checkpoint?.aggregate.strategy === "plan" &&
        runtimeV2Checkpoint.aggregate.planReviewCommit &&
        !runtimeV2Review
      ) {
        logStoreEvent("runtime_v2_plan_approval_rejected", {
          reason: "runtime_v2_plan_review_authority_invalid",
          planTurnId: approvedTurnId,
        });
        return false;
      }
      if (runtimeV2Checkpoint && runtimeV2Review && !runtimeV2Review.pending) {
        logStoreEvent("runtime_v2_plan_approval_deduped", {
          reason: "runtime_v2_plan_already_resolved",
          planTurnId: runtimeV2Review.commit.review.turnId,
          runId: runtimeV2Review.commit.review.runId,
          requestId: runtimeV2Review.commit.review.requestId,
        });
        return false;
      }
      if (runtimeV2Checkpoint && runtimeV2Review?.pending) {
        const runtimeV2PlanTurnId = runtimeV2Review.commit.review.turnId;
        const pendingRequest = state.activeActionRequest?.kind === "plan_review"
          ? state.activeActionRequest
          : null;
        const reviewScopeKey = resolveSessionWorkspaceKey(state.currentWorkspace);
        const reviewSessionKey = resolveSessionRuntimeKey(
          reviewScopeKey,
          state.currentSessionId,
        );
        if (
          !reviewSessionKey ||
          reviewSessionKey !== runtimeV2Review.commit.review.sessionKey
        ) {
          logStoreEvent("runtime_v2_plan_approval_rejected", {
            reason: "runtime_v2_plan_session_owner_mismatch",
            planTurnId: runtimeV2PlanTurnId,
            requestId: pendingRequest?.requestId || null,
          });
          return false;
        }
        const {
          sessionGet,
          sessionSet,
          getSessionRevisionToken,
          publishOwnerScopedRuntimeProjection,
        } = createSubmitSessionRuntimeController<AppState, SessionRuntimeState>({
          get,
          set,
          runSessionKey: reviewSessionKey,
          createRuntimeFromState: createSessionRuntimeFromState,
          pickRuntimePatch: pickSessionRuntimePatch,
          normalizePatch: (patch) =>
            normalizeTaskFlowPatchForConsumedReplyOptions(patch as Record<string, unknown>),
          derivePlanStageFromArtifacts,
          createDefaultCurrentTurnState,
          logStoreEvent,
        });
        const port = createRuntimeV2CheckpointPort({
          get: sessionGet,
          set: sessionSet,
          scopeKey: reviewScopeKey,
          sessionId: state.currentSessionId,
          getSessionRevisionToken,
          sanitizeTaskBlocksForPersist,
          buildSessionRuntimeSnapshot: buildSessionRuntimeSnapshotFromStoreState,
          persistSessionRecord: saveProjectSession,
          publishOwnerScopedRuntimeProjection,
          logStoreEvent,
        });
        const projectionPort = createRuntimeV2ProjectionPort({
          get: sessionGet,
          set: sessionSet,
          nextTaskId: () => sessionGet()._nextTaskId(),
          language: sessionGet().config.language === "en" ? "en" : "zh",
          logStoreEvent,
        });
        return await approveAndDispatchRuntimeV2Plan({
          checkpoint: runtimeV2Checkpoint,
          checkpointPort: port,
          projectionPort,
          review: runtimeV2Review,
          request: pendingRequest,
          expected: expectedIdentity,
          language: sessionGet().config.language === "en" ? "en" : "zh",
          onApproved: () => {
            sessionSet((current) => ({
              activeActionRequest: current.activeActionRequest?.requestId === pendingRequest?.requestId
                ? null
                : current.activeActionRequest,
              isPlanApproved: true,
              planStage: "ready_to_execute" as const,
              agentStatus: "idle" as const,
              isGenerating: false,
              abortController: null,
              conversationTurns: current.conversationTurns.map((turn: ConversationTurn) =>
                turn.id === runtimeV2PlanTurnId
                  ? {
                      ...turn,
                      ...collaborationChoice(turn),
                      status: "executing" as const,
                      summary: current.config.language === "en"
                        ? "The Runtime v2 WorkPlan is approved and sealed as the execution input."
                        : "Runtime v2 WorkPlan 已批准，并已封存为后续执行输入。",
                    }
                  : turn
              ),
            }));
          },
          dispatch: ({ prompt, turnId, runId }) =>
            sessionGet().sendMessage(
              prompt,
              undefined,
              {
                hidden: true,
                createVisibleTurnForHiddenMessage: false,
                reuseCurrentTurn: true,
                turnIdOverride: turnId,
                preservePlanState: true,
                resolvedIntent: "execute",
                runtimeIntentOverride: "execute",
                executionConsentGranted: true,
                skipIntentResolution: true,
                skipAutoPlanHydration: true,
                runIdOverride: runId,
                intentSummary: sessionGet().config.language === "en"
                  ? "Execute the approved Runtime v2 WorkPlan."
                  : "执行已批准的 Runtime v2 WorkPlan。",
              },
            ),
          log: logStoreEvent,
        }).catch((error) => {
          logStoreEvent("runtime_v2_plan_approval_failed", {
            planTurnId: runtimeV2PlanTurnId,
            requestId: pendingRequest?.requestId || null,
            error: error instanceof Error ? error.message : String(error),
          });
          return false;
        });
      }
      if (state.isPlanApproved && isPlanApprovalLeaseBoundToState(state.planLifecycle)) {
        logStoreEvent("plan_approval_handoff_deduped", {
          reason: "already_approved",
          planTurnId: approvedTurnId,
          agentStatus: state.agentStatus,
          isGenerating: state.isGenerating,
          pendingPlanApprovalHandoff: state.pendingPlanApprovalHandoff,
          planApprovalExecutionStartedForTurnId: state.planApprovalExecutionStartedForTurnId,
          conversationTurns: state.conversationTurns.length,
        });
        return false;
      }

      const approvalIdentity = buildTypedPlanApprovalIdentity(state.planArtifacts);
      if (!approvedTurnId || !hasReviewablePlanArtifact(state.planArtifacts) || !approvalIdentity) {
        const language = state.config.language === "en" ? "en" : "zh";
        const approvalSessionKey = resolveSessionRuntimeKey(
          resolveSessionWorkspaceKey(state.currentWorkspace),
          state.currentSessionId,
        ) || UNBOUND_PLAN_SESSION_KEY;
        state.abortController?.abort();
        set((s) => ({
          planLifecycle: revokePlanLifecycleToDiscovery({
            lifecycle: s.planLifecycle,
            sessionKey: approvalSessionKey,
            artifacts: s.planArtifacts,
            planTurnId: approvedTurnId,
          }),
          isPlanApproved: false,
          planApprovalChoice: null,
          pendingPlanApprovalHandoff: null,
          planApprovalExecutionStartedForTurnId: null,
          activeActionRequest: null,
          agentStatus: "idle",
          isGenerating: false,
          abortController: null,
          conversationTurns: approvedTurnId
            ? s.conversationTurns.map((turn) =>
                turn.id === approvedTurnId
                  ? {
                      ...turn,
                      status: "paused" as const,
                      summary: language === "zh"
                        ? "计划产物尚未成功生成或已失效，无法批准执行。"
                        : "No valid materialized plan artifact is available for approval.",
                      elapsedTime: Math.max(
                        0,
                        Number(turn.elapsedTime) || 0,
                        Number(s.elapsedTime) || 0,
                      ),
                    }
                  : turn,
              )
            : s.conversationTurns,
        }));
        logStoreEvent("plan_approval_blocked_missing_artifact", {
          planTurnId: approvedTurnId,
          planStage: state.planStage,
          artifactCount: state.planArtifacts.length,
        });
        return false;
      }

      const reviewRequest = state.activeActionRequest;
      const reviewSessionKey = resolveSessionRuntimeKey(
        resolveSessionWorkspaceKey(state.currentWorkspace),
        state.currentSessionId,
      );
      const reviewRunMatches = !!getHarnessActionRunId(state.harnessRunMarker) &&
        state.harnessRunMarker?.status === "paused" &&
        getHarnessActionRunId(state.harnessRunMarker) === reviewRequest?.runId &&
        state.harnessRunMarker?.turnId === approvedTurnId &&
        state.harnessRunMarker?.sessionKey === reviewSessionKey;
      if (
        reviewRequest?.kind !== "plan_review" ||
        reviewRequest.status !== "pending" ||
        reviewRequest.sessionKey !== reviewSessionKey ||
        reviewRequest.turnId !== approvedTurnId ||
        (expectedIdentity && (
          expectedIdentity.requestId !== reviewRequest.requestId ||
          expectedIdentity.sessionKey !== reviewRequest.sessionKey ||
          expectedIdentity.turnId !== reviewRequest.turnId ||
          expectedIdentity.runId !== reviewRequest.runId ||
          expectedIdentity.planRevision !== reviewRequest.planRevision ||
          expectedIdentity.artifactHash !== reviewRequest.artifactHash
        )) ||
        !reviewRunMatches
      ) {
        logStoreEvent("plan_approval_blocked_missing_review_request", {
          planTurnId: approvedTurnId,
          sessionKey: reviewSessionKey,
          actionRequestId: reviewRequest?.requestId || null,
          actionKind: reviewRequest?.kind || null,
          actionTurnId: reviewRequest?.turnId || null,
          actionRunId: reviewRequest?.runId || null,
          harnessRunId: state.harnessRunMarker?.runId || null,
        });
        return false;
      }

      if (
        (
          reviewRequest.planRevision !== approvalIdentity.revision ||
          reviewRequest.artifactHash !== approvalIdentity.artifactHash
        )
      ) {
        const refreshedRequest = buildPlanReviewActionRequest({
          sessionKey: reviewRequest.sessionKey,
          turnId: reviewRequest.turnId,
          runId: reviewRequest.runId,
          parentRunId: reviewRequest.parentRunId,
          title: reviewRequest.title,
          planRevision: approvalIdentity.revision,
          artifactHash: approvalIdentity.artifactHash,
          artifactPaths: approvalIdentity.artifactPaths,
        });
        const refreshedLifecycle = alignPlanLifecycleWithReview({
          lifecycle: state.planLifecycle,
          sessionKey: reviewSessionKey || UNBOUND_PLAN_SESSION_KEY,
          request: refreshedRequest,
          artifactIdentity: approvalIdentity,
        });
        set({
          activeActionRequest: refreshedRequest,
          ...(refreshedLifecycle ? { planLifecycle: refreshedLifecycle } : {}),
          isPlanApproved: false,
        });
        logStoreEvent("plan_approval_blocked_stale_review_request", {
          planTurnId: approvedTurnId,
          staleRequestId: reviewRequest.requestId,
          staleRevision: reviewRequest.planRevision,
          currentRevision: approvalIdentity.revision,
          currentArtifactHash: approvalIdentity.artifactHash,
        });
        return false;
      }

      const normalizedApprovalChoice = normalizePlanApprovalChoice(approvalChoice);
      const language = state.config.language === "en" ? "en" : "zh";
      const executionPlanTasks = ensureApprovedPlanRuntimeTasksForState(state, language);
      const executionReadiness = evaluateApprovedPlanExecutionReadiness({
        planArtifacts: state.planArtifacts,
        executionPlanTasks,
      });
      if (!executionReadiness.ok) {
        const qualityDetail = executionReadiness.qualityReason
          ? `${executionReadiness.reason}:${executionReadiness.qualityReason}`
          : executionReadiness.reason || "unknown_plan_execution_readiness_failure";
        state.abortController?.abort();
        set((s) => ({
          planLifecycle: pausePlanLifecycle({
            lifecycle: ensurePlanLifecycleSessionOwner(
              s.planLifecycle,
              reviewSessionKey || UNBOUND_PLAN_SESSION_KEY,
            ),
            reason: "plan_execution_materialization_failed",
            resultKind: "blocked",
            resumeCondition: "revise_and_review_plan",
          }),
          isPlanApproved: false,
          planApprovalChoice: null,
          pendingPlanApprovalHandoff: null,
          planApprovalExecutionStartedForTurnId: null,
          currentTurnExecutionConsent: { turnId: null, granted: false },
          activeActionRequest: null,
          planTasks: [],
          planExecutionEvidenceLedger: [],
          planExecutionEvidenceCount: 0,
          planAutoResumeCount: 0,
          planExecutionProgressSnapshot: null,
          planStage: "plan",
          agentStatus: "idle",
          isGenerating: false,
          abortController: null,
          conversationTurns: s.conversationTurns.map((turn) =>
            turn.id === approvedTurnId
              ? {
                  ...turn,
                  status: "paused" as const,
                  summary: language === "zh"
                    ? `计划执行物化失败（plan_execution_materialization_failed）：${qualityDetail}。请修订或重新生成计划。`
                    : `Plan execution materialization failed (plan_execution_materialization_failed): ${qualityDetail}. Revise or regenerate the plan before approval.`,
                  elapsedTime: Math.max(
                    0,
                    Number(turn.elapsedTime) || 0,
                    Number(s.elapsedTime) || 0,
                  ),
                }
              : turn,
          ),
        }));
        logStoreEvent("plan_approval_blocked_execution_materialization", {
          stopClass: executionReadiness.stopClass,
          reason: executionReadiness.reason,
          qualityReason: executionReadiness.qualityReason,
          planTurnId: approvedTurnId,
          sessionKey: reviewSessionKey,
          runId: reviewRequest.runId,
          parentRunId: reviewRequest.parentRunId || null,
          actionRequestId: reviewRequest.requestId,
          planRevision: reviewRequest.planRevision,
          artifactHash: reviewRequest.artifactHash,
          taskCount: executionReadiness.taskCount,
          mutationOriented: executionReadiness.mutationOriented,
          requiresExecutableValidation: executionReadiness.requiresExecutableValidation,
          concreteMutationTaskCount: executionReadiness.concreteMutationTaskCount,
          executableValidationTaskCount: executionReadiness.executableValidationTaskCount,
        });
        return false;
      }
      const currentTurn = approvedTurnId
        ? state.conversationTurns.find((turn) => turn.id === approvedTurnId)
        : null;
      const hasPendingHandoffForTurn =
        !!approvedTurnId && state.pendingPlanApprovalHandoff?.planTurnId === approvedTurnId;
      const isAlreadyExecutingCurrentAttempt =
        !!approvedTurnId &&
        state.planLifecycle.status === "executing" &&
        state.planLifecycle.execution?.turnId === approvedTurnId;
      if (hasPendingHandoffForTurn || isAlreadyExecutingCurrentAttempt) {
        logStoreEvent("plan_approval_handoff_deduped", {
          reason: hasPendingHandoffForTurn
            ? "pending_same_turn_execution_exists"
            : "execution_attempt_already_started",
          planTurnId: approvedTurnId,
          executionTurnId: approvedTurnId,
          currentTurnStatus: currentTurn?.status ?? null,
          agentStatus: state.agentStatus,
          isGenerating: state.isGenerating,
          pendingPlanApprovalHandoff: state.pendingPlanApprovalHandoff,
          planApprovalExecutionStartedForTurnId: state.planApprovalExecutionStartedForTurnId,
          conversationTurns: state.conversationTurns.length,
        });
        return false;
      }

      const executionPrompt = buildApprovedPlanExecutionPrompt({
        state,
        language,
        executionPlanTasks,
        normalizedApprovalChoice,
      });
      const approvalChoicePatch = { planApprovalChoice: normalizedApprovalChoice || null };
      // Reserve the child owner before stopping the review run. This closes
      // the slow-first-token gap where an approved plan was executing but its
      // only visible checkpoint still belonged to no run at all.
      const approvalTimestamp = Date.now();
      const executionRunId = createSubmitHarnessRunId(approvalTimestamp);
      const executionParentRunId = reviewRequest.runId;
      const executionInstructionHash = buildPlanExecutionInstructionHash(executionPrompt);
      const reviewLifecycle = alignPlanLifecycleWithReview({
        lifecycle: state.planLifecycle,
        sessionKey: reviewSessionKey || UNBOUND_PLAN_SESSION_KEY,
        request: reviewRequest,
        artifactIdentity: approvalIdentity,
        now: approvalTimestamp,
      });
      if (!reviewLifecycle) {
        logStoreEvent("plan_approval_blocked_lifecycle_alignment", {
          planTurnId: approvedTurnId,
          sessionKey: reviewSessionKey,
          requestId: reviewRequest.requestId,
          planRevision: approvalIdentity.revision,
        });
        return false;
      }
      const approvalLease: PlanApprovalLease = Object.freeze({
        schemaVersion: PLAN_LIFECYCLE_SCHEMA_VERSION,
        leaseId: createPlanApprovalLeaseId(approvalTimestamp),
        sessionKey: reviewRequest.sessionKey,
        sessionEpoch: reviewLifecycle.sessionEpoch,
        planTurnId: approvedTurnId,
        reviewRunId: reviewRequest.runId,
        requestId: reviewRequest.requestId,
        planRevision: approvalIdentity.revision,
        artifactHash: approvalIdentity.artifactHash,
        artifactPaths: Object.freeze([...approvalIdentity.artifactPaths]),
        approvedAt: approvalTimestamp,
        approvalTurnId: approvedTurnId,
        approvalRunId: reviewRequest.runId,
        approvalDecisionKind: "action_decision",
      });
      const approvalDecision = Object.freeze({
        sessionKey: reviewRequest.sessionKey,
        sessionEpoch: reviewLifecycle.sessionEpoch,
        turnId: approvedTurnId,
        runId: reviewRequest.runId,
        requestId: reviewRequest.requestId,
        kind: "action_decision" as const,
      });
      const executionLease: PlanExecutionLease = Object.freeze({
        schemaVersion: PLAN_LIFECYCLE_SCHEMA_VERSION,
        executionLeaseId: createPlanExecutionLeaseId(approvalTimestamp),
        approvalLeaseId: approvalLease.leaseId,
        sessionKey: approvalLease.sessionKey,
        sessionEpoch: approvalLease.sessionEpoch,
        planTurnId: approvedTurnId,
        executionTurnId: approvedTurnId,
        executionRunId,
        parentRunId: executionParentRunId,
        attempt: 1,
        issuedAt: approvalTimestamp,
        reason: "initial_approval",
        instructionHash: executionInstructionHash,
        authorization: approvalDecision,
      });
      const approvalTransition = reducePlanLifecycle(reviewLifecycle, {
        type: "approve",
        expectedVersion: reviewLifecycle.version,
        at: approvalTimestamp,
        expectedReviewIdentity: toPlanLifecycleReviewIdentity(
          reviewRequest,
          reviewLifecycle.sessionEpoch,
        ),
        decisionIdentity: approvalDecision,
        lease: approvalLease,
        executionLease,
      });
      if (approvalTransition.disposition === "rejected") {
        logStoreEvent("plan_approval_blocked_lifecycle_transition", {
          reason: approvalTransition.reason || "unknown",
          planTurnId: approvedTurnId,
          sessionKey: reviewSessionKey,
          requestId: reviewRequest.requestId,
          lifecycleVersion: reviewLifecycle.version,
        });
        return false;
      }
      const approvedPlanLifecycle = approvalTransition.state;
      const pendingHandoffPatch: PlanApprovalHandoff = {
        planTurnId: approvedTurnId,
        requestedAt: approvalTimestamp,
        executionTurnId: approvedTurnId,
        executionRunId,
        executionAttempt: executionLease.attempt,
        executionInstructionHash,
        prompt: executionPrompt,
        planRevision: approvalIdentity.revision,
        artifactHash: approvalIdentity.artifactHash,
        artifactPaths: approvalIdentity.artifactPaths,
        parentRunId: executionParentRunId,
        approvalLeaseId: approvalLease.leaseId,
        executionLeaseId: executionLease.executionLeaseId,
        sessionEpoch: approvalLease.sessionEpoch,
        reviewRequestId: approvalLease.requestId,
      };
      const activePlanLoop = !!approvedTurnId && isPlanReviewExecutionLeaseActive({
        agentStatus: state.agentStatus,
        isGenerating: state.isGenerating,
        hasAbortController: state.abortController !== null,
      });
      const sessionKey = resolveSessionRuntimeKey(resolveSessionWorkspaceKey(state.currentWorkspace), state.currentSessionId);

      set((s) => ({
        planLifecycle: approvedPlanLifecycle,
        isPlanApproved: false,
        ...approvalChoicePatch,
        currentTurnExecutionConsent: { turnId: null, granted: false },
        pendingPlanApprovalHandoff: pendingHandoffPatch,
        planApprovalExecutionStartedForTurnId: null,
        activeActionRequest: null,
        planExecutionEvidenceLedger: [],
        planExecutionEvidenceCount: 0,
        planAutoResumeCount: 0,
        planExecutionProgressSnapshot: null,
        ...(executionPlanTasks.length > 0 ? { planTasks: executionPlanTasks } : {}),
        agentStatus: activePlanLoop ? s.agentStatus : "idle",
        isGenerating: activePlanLoop ? s.isGenerating : false,
        abortController: activePlanLoop ? s.abortController : null,
        planStage: "ready_to_execute",
        conversationTurns: approvedTurnId
          ? s.conversationTurns.map((turn) =>
              turn.id === approvedTurnId
                ? {
                    ...turn,
                    ...collaborationChoice(turn),
                    status: "paused" as const,
                    summary: language === "zh"
                      ? "计划已批准，正在接纳新的执行 Run。"
                      : "Plan approved; the new execution Run is being admitted.",
                  }
                : turn,
            )
          : s.conversationTurns,
      }));

      // Approval is a boundary between two execution leases. Stop the review
      // run after recording the handoff so the approved plan starts in a fresh
      // child run with the same logical turnId and a parentRunId link.
      if (activePlanLoop) {
        state.abortController?.abort();
      }

      logStoreEvent("plan_approval_same_turn_execution_queued", {
        reason: activePlanLoop ? "plan_review_run_paused_for_child_execution" : "same_turn_restart_required",
        planTurnId: approvedTurnId,
        executionTurnId: approvedTurnId,
        currentTurnStatus: currentTurn?.status ?? null,
        agentStatus: state.agentStatus,
        isGenerating: state.isGenerating,
        pendingPlanApprovalHandoff: state.pendingPlanApprovalHandoff,
        conversationTurns: state.conversationTurns.length,
      });

      if (!activePlanLoop && approvedTurnId && pendingHandoffPatch) {
        scheduleRuntimeTask(() => {
          startApprovedPlanExecutionInCurrentTurn({
            get,
            setActiveState: (patch) => set(patch),
            planTurnId: approvedTurnId,
            handoff: pendingHandoffPatch,
            sessionKey,
            source: "store_fallback",
          });
        });
      }
      return true;
    } finally {
      if (request) pendingPlanReviewDecisions.delete(request.sessionKey);
    }
  },
  continueApprovedWorkPlan: (sourceTurnId, authority) =>
    submitApprovedWorkPlanFollowup(get, sourceTurnId, authority, "execute"),
  reviseApprovedWorkPlan: (sourceTurnId, authority) =>
    submitApprovedWorkPlanFollowup(get, sourceTurnId, authority, "plan"),
  resumePlanExecution: (instruction) => {
    const state = get();
    const lifecycle = state.planLifecycle;
    const prompt = String(instruction || "").trim();
    const sessionKey = resolveSessionRuntimeKey(
      resolveSessionWorkspaceKey(state.currentWorkspace),
      state.currentSessionId,
    );
    if (isPlanCleanupPending(state.planFileAvailability, sessionKey)) return false;
    const planTurnAlreadyTerminal = !!sessionKey &&
      !!lifecycle.planTurnId &&
      state.runtimeEvents.some((event) =>
        isTerminalTurnEvent(event) &&
        event.threadId === sessionKey &&
        event.turnId === lifecycle.planTurnId
      );
    const buildTerminalPlanOwnerRevocationPatch = (latest: AppState): Partial<AppState> => ({
      planLifecycle: revokePlanLifecycleToDiscovery({
        lifecycle: latest.planLifecycle,
        sessionKey: sessionKey || UNBOUND_PLAN_SESSION_KEY,
        artifacts: latest.planArtifacts,
        planTurnId: lifecycle.planTurnId,
      }),
      isPlanApproved: false,
      planApprovalChoice: null,
      pendingPlanApprovalHandoff: null,
      planApprovalExecutionStartedForTurnId: null,
      currentTurnExecutionConsent: { turnId: null, granted: false },
      planStage: derivePlanStageFromArtifacts(
        latest.planArtifacts,
        latest.planTasks,
        false,
        "idle",
      ),
      showPlanPanel: latest.planArtifacts.length > 0,
    });
    if (planTurnAlreadyTerminal) {
      if (
        lifecycle.status !== "paused" ||
        !lifecycle.approvalLease ||
        !isPlanApprovalLeaseBoundToState(lifecycle)
      ) {
        logStoreEvent("plan_explicit_resume_rejected", {
          reason: "plan_turn_already_terminal_without_resumable_owner",
          sessionKey,
          planTurnId: lifecycle.planTurnId,
          lifecycleStatus: lifecycle.status,
        });
        return false;
      }
      let revoked = false;
      set((latest) => {
        const owner = latest.planLifecycle;
        const stillTerminal = latest.runtimeEvents.some((event) =>
          isTerminalTurnEvent(event) &&
          event.threadId === sessionKey &&
          event.turnId === lifecycle.planTurnId
        );
        if (
          !stillTerminal ||
          owner.sessionKey !== lifecycle.sessionKey ||
          owner.sessionEpoch !== lifecycle.sessionEpoch ||
          owner.version !== lifecycle.version
        ) return {};
        revoked = true;
        return buildTerminalPlanOwnerRevocationPatch(latest);
      });
      logStoreEvent("plan_explicit_resume_rejected", {
        reason: revoked
          ? "plan_turn_terminal_owner_revoked_to_discovery"
          : "plan_turn_terminal_owner_compare_and_swap_conflict",
        sessionKey,
        planTurnId: lifecycle.planTurnId,
        lifecycleStatus: lifecycle.status,
      });
      return false;
    }
    const busy = !!state.abortController || state.isGenerating ||
      state.agentStatus === "running" || state.agentStatus === "pending_review";
    if (
      !prompt ||
      !sessionKey ||
      lifecycle.sessionKey !== sessionKey ||
      lifecycle.status !== "paused" ||
      !lifecycle.planTurnId ||
      !lifecycle.approvalLease ||
      !isPlanApprovalLeaseBoundToState(lifecycle) ||
      busy ||
      !!state.activeActionRequest
    ) {
      logStoreEvent("plan_explicit_resume_rejected", {
        reason: !prompt
          ? "empty_instruction"
          : !sessionKey || lifecycle.sessionKey !== sessionKey
          ? "session_owner_mismatch"
          : lifecycle.status !== "paused"
          ? "plan_execution_not_paused"
          : !lifecycle.approvalLease || !isPlanApprovalLeaseBoundToState(lifecycle)
          ? "approval_lease_missing_or_stale"
          : busy
          ? "run_owner_still_active"
          : state.activeActionRequest
          ? "action_request_pending"
          : "plan_turn_missing",
        sessionKey,
        planTurnId: lifecycle.planTurnId,
        lifecycleStatus: lifecycle.status,
      });
      return false;
    }

    const issuedAt = Date.now();
    const executionRunId = createSubmitHarnessRunId(issuedAt);
    const requestId = `plan-resume-action-${executionRunId}`;
    const resumeActionOwner = lifecycle.execution
      ? {
          turnId: lifecycle.execution.turnId,
          runId: lifecycle.execution.runId,
        }
      : {
          turnId: lifecycle.approvalLease.approvalTurnId,
          runId: lifecycle.approvalLease.approvalRunId,
        };
    const issued = issuePlanExplicitResumeAttempt({
      lifecycle,
      instruction: prompt,
      executionRunId,
      executionLeaseId: `plan-execution-resume-${executionRunId}`,
      authorization: {
        kind: "action_decision",
        turnId: resumeActionOwner.turnId,
        runId: resumeActionOwner.runId,
        requestId,
      },
      issuedAt,
    });
    if (!issued.ok) {
      logStoreEvent("plan_explicit_resume_rejected", {
        reason: issued.reason,
        sessionKey,
        planTurnId: lifecycle.planTurnId,
        priorRunId: lifecycle.execution?.runId || lifecycle.approvalLease.approvalRunId,
      });
      return false;
    }

    let reserved = false;
    let reservationRejectionReason = "lifecycle_compare_and_swap_conflict";
    set((latest) => {
      const owner = latest.planLifecycle;
      const ownerTurnAlreadyTerminal = latest.runtimeEvents.some((event) =>
        isTerminalTurnEvent(event) &&
        event.threadId === sessionKey &&
        event.turnId === lifecycle.planTurnId
      );
      if (
        owner.sessionKey !== lifecycle.sessionKey ||
        owner.sessionEpoch !== lifecycle.sessionEpoch ||
        owner.version !== lifecycle.version ||
        owner.status !== "paused" ||
        latest.abortController ||
        latest.isGenerating ||
        latest.agentStatus === "running" ||
        latest.agentStatus === "pending_review" ||
        latest.activeActionRequest ||
        ownerTurnAlreadyTerminal
      ) {
        if (ownerTurnAlreadyTerminal) {
          reservationRejectionReason = "plan_turn_terminal_owner_revoked_to_discovery";
          if (
            owner.sessionKey === lifecycle.sessionKey &&
            owner.sessionEpoch === lifecycle.sessionEpoch &&
            owner.version === lifecycle.version
          ) {
            return buildTerminalPlanOwnerRevocationPatch(latest);
          }
        }
        return {};
      }
      reserved = true;
      return {
        planLifecycle: issued.lifecycle,
        isPlanApproved: false,
        pendingPlanApprovalHandoff: issued.handoff,
        planApprovalExecutionStartedForTurnId: null,
        currentTurnExecutionConsent: { turnId: null, granted: false },
        planStage: "ready_to_execute",
        conversationTurns: latest.conversationTurns.map((turn) =>
          turn.id === lifecycle.planTurnId
            ? {
                ...turn,
                status: "paused" as const,
                summary: latest.config.language === "en"
                  ? "The explicit Plan resume was accepted and its child Run is being admitted."
                  : "计划续跑操作已接受，正在接纳新的子 Run。",
              }
            : turn
        ),
      };
    });
    if (!reserved) {
      logStoreEvent("plan_explicit_resume_rejected", {
        reason: reservationRejectionReason,
        sessionKey,
        planTurnId: lifecycle.planTurnId,
        expectedVersion: lifecycle.version,
      });
      return false;
    }

    logStoreEvent("plan_explicit_resume_reserved", {
      sessionKey,
      planTurnId: lifecycle.planTurnId,
      requestId,
      executionRunId,
      executionLeaseId: issued.handoff.executionLeaseId,
      executionAttempt: issued.handoff.executionAttempt,
    });
    scheduleRuntimeTask(() => {
      startApprovedPlanExecutionInCurrentTurn({
        get,
        setActiveState: (patch) => set(patch),
        planTurnId: lifecycle.planTurnId!,
        handoff: issued.handoff,
        sessionKey,
        source: "store_fallback",
      });
    });
    return true;
  },
  rejectPlan: (expectedIdentity) => {
    const state = get();
    if (state.activeActionRequest?.kind === "plan_review" &&
        (pendingPlanReviewDecisions.has(state.activeActionRequest.sessionKey) ||
          isPlanCleanupPending(state.planFileAvailability, state.activeActionRequest.sessionKey))) return false;
    if (expectedIdentity) {
      const request = state.activeActionRequest;
      if (!isCurrentPlanReview(state, expectedIdentity)) {
        logStoreEvent("plan_rejection_identity_mismatch", {
          expectedRequestId: expectedIdentity.requestId,
          activeRequestId: request?.requestId || null,
        });
        return false;
      }
    }
    const canceledTurnId = state.activeActionRequest?.kind === "plan_review"
      ? state.activeActionRequest.turnId
      : state.currentTurnId;
    if (canceledTurnId) {
      const fenced = get().closeTurnAsCanceled(canceledTurnId, {
        reason: "plan_rejected",
        message: state.config.language === "en"
          ? "The plan was rejected by the user; this turn is now closed."
          : "用户已拒绝计划，本回合已完成收口。",
      });
      if (!fenced) state.abortController?.abort();
    } else {
      state.abortController?.abort();
    }
    const rejectionSessionKey = resolveSessionRuntimeKey(
      resolveSessionWorkspaceKey(state.currentWorkspace),
      state.currentSessionId,
    ) || UNBOUND_PLAN_SESSION_KEY;
    set((latest) => ({
      planLifecycle: revokePlanLifecycleToDiscovery({
        lifecycle: latest.planLifecycle,
        sessionKey: rejectionSessionKey,
        artifacts: latest.planArtifacts,
        planTurnId: canceledTurnId,
      }),
      isPlanApproved: false,
      planApprovalChoice: null,
      pendingPlanApprovalHandoff: null,
      planApprovalExecutionStartedForTurnId: null,
      activeActionRequest: null,
      planExecutionEvidenceLedger: [],
      planExecutionEvidenceCount: 0,
      planAutoResumeCount: 0,
      planExecutionProgressSnapshot: null,
      ...(canceledTurnId
        ? {}
        : { agentStatus: "idle", isGenerating: false, abortController: null }),
    }));
    return true;
  },
  rejectPlanAndDeleteFiles: async (expectedIdentity) => {
    if (!get().rejectPlan(expectedIdentity)) return;
    await get().deletePersistedPlanFiles();
  },
  showWorkflowMenu: false,

  // ── Agent Orchestrator ──────────────────────────────────────────────

  agentStatus: "idle",
  agentMessages: [],
  contextMemoryState: null,
  contextMemoryStateByRuntimeKey: {},
  providerCompatibilityByRuntimeKey: {},
  pendingReviewResolve: null,
  pendingReviewTaskId: null,
  activeActionRequest: null,
  pendingToolCall: null,
  fullAccess: false,
  autoApproveTools: false,
  autoApproveToolScopes: [],
  preferSubagents: false,
  webSearchEnabled: false,
  webSearchProvider: DEFAULT_WEB_SEARCH_PROVIDER,
  webSearchSelection: FOLLOW_DEFAULT_WEB_SEARCH_SELECTION,
  webSearchServiceStatus: createDefaultWebSearchServiceStatus(),
  approvedLocalFileReadPaths: [],
  approvedShellPermissionRules: [],
  readOnlyAutoApproveForSession: false,
  currentTurnExecutionConsent: { turnId: null, granted: false },
  queuedUserMessage: null,
  activeGuidance: null,
  workspaceTurnQueue: null,
  workspaceInstructionLedger: [],
  transcriptPartial: false,
  transcriptLoadedTurns: 0,
  transcriptTotalTurns: 0,
  pendingRunDecisionResolver: null,
  setFullAccess: (enabled) => {
    const state = get();
    if (selectCurrentTurnIngress(state).mode !== "submit") return;
    set({
      fullAccess: enabled,
      autoApproveTools: enabled,
      autoApproveToolScopes: buildSessionAutoApproveScopes(enabled),
    });
  },
  setAutoApproveTools: (v) => {
    const state = get();
    if ((state.fullAccess && selectCurrentTurnIngress(state).mode !== "submit") ||
        (!v && state.autoApproveTools && (state.isGenerating || state.agentStatus === "running"))) {
      logStoreEvent("auto_review_disable_blocked", {
        agentStatus: state.agentStatus,
        isGenerating: state.isGenerating,
      });
      return;
    }

    set({
      fullAccess: false,
      autoApproveTools: v,
      autoApproveToolScopes: v ? buildSessionAutoApproveScopes(true) : [],
    });
  },
  setPreferSubagents: (v) => {
    const state = get();
    if (state.isGenerating || state.agentStatus === "running") {
      logStoreEvent("subagent_preference_toggle_blocked", {
        agentStatus: state.agentStatus,
        isGenerating: state.isGenerating,
      });
      return;
    }
    set({ preferSubagents: v });
    logStoreEvent("subagent_preference_toggled", { enabled: v });
  },
  setWebSearchEnabled: (v) => set({ webSearchEnabled: v }),
  setWebSearchProvider: (provider) => set((s: AppState) => {
    const normalized = isBuiltinWebSearchEngine(provider)
      ? provider
      : DEFAULT_WEB_SEARCH_PROVIDER;
    const selection: SessionWebSearchSelection = isBuiltinWebSearchEngine(provider)
      ? Object.freeze({ mode: "pinned" as const, provider: normalized, engines: Object.freeze([normalized]) })
      : normalizeSessionWebSearchSelection({
          mode: "pinned",
          provider,
          ...(provider === "aggregate"
            ? { engines: ["yahoo", "duckduckgo", "bing"] }
            : provider === "aggregate_custom"
              ? { engines: s.config.webSearch.customEngines }
              : provider === "brave"
                ? { bindingRevision: s.webSearchServiceStatus.braveBindingRevision ?? undefined }
                : provider === "searxng"
                  ? { bindingRevision: s.webSearchServiceStatus.searxngBindingRevision ?? undefined }
                  : {}),
        });
    return {
      webSearchProvider: normalized,
      webSearchSelection: selection,
    };
  }),
  setWebSearchSelection: (selection) => set((s: AppState) => {
    const normalized = normalizeSessionWebSearchSelection(selection);
    const fallbackProvider = normalized.mode === "pinned" && isBuiltinWebSearchEngine(normalized.provider)
      ? normalized.provider
      : isBuiltinWebSearchEngine(s.config.webSearch?.defaultProvider)
        ? s.config.webSearch.defaultProvider
        : DEFAULT_WEB_SEARCH_PROVIDER;
    return {
      webSearchSelection: normalized,
      webSearchProvider: fallbackProvider,
    };
  }),
  setWebSearchServiceStatus: (status) => set({ webSearchServiceStatus: status }),
  refreshWebSearchServiceStatus: async () => {
    if (!isTauri()) return null;
    try {
      const result = await getWebSearchServiceConfig();
      if (result && typeof result === "object" && typeof result.braveConfigured === "boolean") {
        set({ webSearchServiceStatus: result });
        return result;
      }
      return null;
    } catch {
      return null;
    }
  },

  resolveExecutionChoice: async (choice, executionChoice, source) => {
    const state = get();
    const scopeKey = resolveSessionWorkspaceKey(state.currentWorkspace);
    const sessionKey = resolveSessionRuntimeKey(scopeKey, state.currentSessionId);
    if (sessionKey !== executionChoice.sessionKey) return false;
    return resolveRuntimeV2ExecutionBlocker({ get, set, identity: executionChoice,
      choice,
      ...(source ? { source } : {}),
      sessionEpoch: resolveActiveSessionPlanLifecycleEpoch(state, sessionKey) || "",
      persist: (projected, isCurrent) => persistSubmitRuntimeProjection({ state: projected, scopeKey, sessionId: state.currentSessionId,
        sanitizeTaskBlocksForPersist, buildRuntimeSnapshot: buildSessionRuntimeSnapshotFromStoreState, persistSessionRecord: saveProjectSession, isCurrent }),
      dispatch: (turn, requestId) => {
        const aggregate = normalizeRuntimeV2Checkpoint(get().runtimeV2Checkpoints?.[turn.id])?.aggregate;
        const intent = runtimeV2BlockerResumeIntent(aggregate);
        get().sendMessage(turn.userPrompt, undefined, { hidden: true, reuseCurrentTurn: true, turnIdOverride: turn.id,
          runIdOverride: executionChoice.runId, executionResumeRequestId: requestId, resolvedIntent: intent, runtimeIntentOverride: intent,
          skipIntentResolution: true, submissionOriginSessionKey: executionChoice.sessionKey });
      },
      stop: turnId => { get().closeTurnAsCanceled(turnId, { reason: "user_cancelled", message: "用户停止了暂停的任务。", returnQueuedMessages: true }); },
    });
  },
  resolveStructuredUserChoice: async (answer, identity) => {
    const state = get();
    const scopeKey = resolveSessionWorkspaceKey(state.currentWorkspace);
    const sessionKey = resolveSessionRuntimeKey(scopeKey, state.currentSessionId);
    if (sessionKey !== identity.sessionKey) return false;
    return resolveRuntimeV2StructuredUserChoice({ get, set, answer, identity,
      sessionEpoch: resolveActiveSessionPlanLifecycleEpoch(state, sessionKey) || "",
      persist: (projected, isCurrent) => persistSubmitRuntimeProjection({ state: projected, scopeKey, sessionId: state.currentSessionId,
        sanitizeTaskBlocksForPersist, buildRuntimeSnapshot: buildSessionRuntimeSnapshotFromStoreState, persistSessionRecord: saveProjectSession, isCurrent }),
      dispatch: (turn, requestId) => {
        const aggregate = normalizeRuntimeV2Checkpoint(get().runtimeV2Checkpoints?.[turn.id])?.aggregate;
        const intent = runtimeV2BlockerResumeIntent(aggregate);
        get().sendMessage(turn.userPrompt, undefined, { hidden: true, reuseCurrentTurn: true, turnIdOverride: turn.id,
          runIdOverride: identity.runId, executionResumeRequestId: requestId, resolvedIntent: intent, runtimeIntentOverride: intent,
          skipIntentResolution: true, submissionOriginSessionKey: identity.sessionKey });
      },
      stop: turnId => { get().closeTurnAsCanceled(turnId, { reason: "user_cancelled", message: "用户停止了暂停的任务。", returnQueuedMessages: true }); },
    });
  },
  queueUserMessage: (text, images, options) => {
    const state = get();
    const sessionKey = resolveSubmissionSessionKey(state);
    if (!sessionKey.startsWith(`${GLOBAL_CHAT_KEY}:`)) {
      logStoreEvent("workspace_legacy_queue_write_rejected", {
        sessionKey,
        reason: "workspace_fifo_is_authoritative",
      });
      return null;
    }
    const sessionEpoch = options?.sessionEpoch
      || options?.remoteWeb?.sessionEpoch
      || (state.planLifecycle?.sessionKey === sessionKey ? state.planLifecycle.sessionEpoch : "");
    const frozenNetworkRead = options?.networkRead !== undefined
      ? normalizeNetworkRead(options.networkRead)
      : captureNetworkReadFromState(state, {
          enabledOverride: options?.remoteWeb ? options.remoteWeb.webSearchEnabled === true : undefined,
        });
    const queued = normalizeQueuedUserMessage({
      id: `queued-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      sessionKey,
      ...(sessionEpoch ? { sessionEpoch } : {}),
      afterTurnId: options?.afterTurnId,
      networkRead: frozenNetworkRead,
      remoteWeb: options?.remoteWeb,
      text,
      images,
      contextMentions: options?.contextMentions,
      attachedFiles: options?.attachedFiles,
      knowledgeReferences: options?.knowledgeReferences,
      runtimeIntentOverride: options?.runtimeIntentOverride,
      planInterviewMode: options?.planInterviewMode,
      createdAt: Date.now(),
      status: "queued",
    });
    if (!queued) return null;
    const replacedQueueId = state.queuedUserMessage?.id || null;
    set({ queuedUserMessage: queued });
    logStoreEvent("queued_user_message_set", {
      queueId: queued.id,
      queuePolicy: "single_slot_latest_wins",
      replacedQueueId,
      chars: queued.text.length,
      images: queued.images?.length || 0,
      contextMentions: queued.contextMentions?.length || 0,
      attachedFiles: queued.attachedFiles?.length || 0,
      runtimeIntentOverride: queued.runtimeIntentOverride || null,

    });
    return queued;
  },
  clearQueuedUserMessage: (options) => {
    const state = get();
    const queuedMessage = state.queuedUserMessage;
    if (!queuedMessage) return false;
    if (options?.expectedId && queuedMessage.id !== options.expectedId) {
      logStoreEvent("queued_user_message_clear_identity_mismatch", {
        expectedId: options.expectedId,
        activeId: queuedMessage.id,
      });
      return false;
    }
    const disposition = options?.disposition || "discarded";
    set({ queuedUserMessage: null });
    logStoreEvent("queued_user_message_cleared", {
      queueId: queuedMessage.id,
      disposition,
      reason: options?.reason || null,

    });
    return true;
  },
  setActiveGuidance: (text, target) => {
    const state = get();
    const normalizedTarget = normalizeCanonicalRunIdentity(target);
    const selection = selectCurrentTurnIngress(state);
    if (
      !normalizedTarget ||
      selection.mode !== "guidance_or_queue" ||
      !selection.guidanceTarget ||
      !isSameCanonicalRunIdentity(selection.guidanceTarget, normalizedTarget) ||
      !!normalizeActiveGuidance(state.activeGuidance)
    ) {
      logStoreEvent("active_guidance_rejected", {
        reason: !normalizedTarget
          ? "invalid_target"
          : selection.mode !== "guidance_or_queue" || !selection.guidanceTarget
            ? "run_not_guidable"
            : !isSameCanonicalRunIdentity(selection.guidanceTarget, normalizedTarget)
              ? "run_identity_mismatch"
              : "guidance_already_pending",
        turnId: normalizedTarget?.turnId || null,
        runId: normalizedTarget?.runId || null,
      });
      return false;
    }
    const createdAt = Date.now();
    const guidance = createActiveGuidance({
      id: `guidance-${createdAt}-${Math.random().toString(36).slice(2, 8)}`,
      text,
      target: normalizedTarget,
      createdAt,
    });
    if (!guidance) return false;
    set({ activeGuidance: guidance, input: "" });
    logStoreEvent("active_guidance_set", {
      turnId: guidance.target.turnId,
      runId: guidance.target.runId,
      attemptId: guidance.target.attemptId,
      chars: guidance.text.length,
    });
    return true;
  },
  guideCollaborationMember: async (input) => {
    const { target, text, callerRun, workspace, callerSessionKey } = input;
    const current = captureSessionCaller(get, workspace, input);
    const state = get();
    if (!callerRun || !current() || managedCaller(state, callerSessionKey, callerRun.turnId)) return false;
    const parent = isSessionRuntimeActive(state, callerSessionKey) ? state : state.runtimeBySessionKey[callerSessionKey];
    const batch = parent && activeCollaboration(parent, callerRun.turnId);
    const order = batch?.assignments.find(a => a.phase === "running" && a.member?.sessionKey === target.sessionKey);
    if (!order?.member || !sameSessionRun(order.member, target)) return false;
    const child = state.sessionsByWorkspace[workspace]?.find(s => s.id === order.member?.sessionId);
    const link = child?.collaborationMember;
    if (!link || link.taskId !== order.taskId || link.attempt !== order.attempt || link.batchId !== batch?.id ||
        child?.planLifecycleEpoch !== target.sessionEpoch || child.managedDispatch?.turnId !== target.turnId ||
        link.parent.sessionKey !== callerSessionKey || !sameSessionRun(link.parent, callerRun)) return false;
    const bound = bindSessionActions({ sessionKey: target.sessionKey, sessionEpoch: target.sessionEpoch,
      get, set, pick: pickSessionRuntimePatch, createActions: createAppState });
    return !!bound && current() && bound.guideWorkspaceRun({ text, target, coordinator: memberGuidanceAuthority });
  },
  guideWorkspaceRun: async ({ text, receiptId, queuedMessageId, target, coordinator }) => {
    const initial = get();
    const scopeKey = resolveSessionWorkspaceKey(initial.currentWorkspace);
    const sessionId = initial.currentSessionId;
    const sessionKey = resolveSessionRuntimeKey(scopeKey, sessionId);
    if (!sessionKey || sessionKey !== target.sessionKey || pendingQueueActions.has(sessionKey)) return false;
    if (initial.sessionsByWorkspace[scopeKey]?.some(s => s.id === sessionId && s.collaborationMember) &&
        coordinator !== memberGuidanceAuthority) return false;
    const ingress = selectCurrentTurnIngress(initial);
    if (!ingress.runtimeV2Guidance || ingress.guidancePending || !ingress.guidanceTarget ||
      !isSameCanonicalRunIdentity(ingress.guidanceTarget, target)) return false;
    const checkpoint = normalizeRuntimeV2Checkpoint(initial.runtimeV2Checkpoints?.[target.turnId], {
      workspaceKey: scopeKey, sessionKey, sessionEpoch: target.sessionEpoch, turnId: target.turnId,
    });
    if (!checkpoint) return false;

    const queue = initial.workspaceTurnQueue;
    const entry = receiptId ? queue?.entries.find(candidate => candidate.receipt.receiptId === receiptId) : null;
    if (receiptId && (!entry || !isQueuedWorkspaceGuidanceEligible(entry))) return false;
    const chatMessage = queuedMessageId ? initial.queuedUserMessage : null;
    if (queuedMessageId && (receiptId || scopeKey !== GLOBAL_CHAT_KEY ||
      chatMessage?.id !== queuedMessageId || chatMessage.sessionKey !== sessionKey ||
      (chatMessage.afterTurnId && chatMessage.afterTurnId !== target.turnId) ||
      !isQueuedChatGuidanceEligible(chatMessage))) return false;
    const guidanceText = entry?.instruction.payload.text || chatMessage?.text || text;
    if (!guidanceText || !isWorkspaceGuidanceText(guidanceText)) return false;
    const eventId = createWorkspaceRuntimeIdentity("guidance");
    const blockId = entry?.receipt.userBlockId ?? initial._nextTaskId();
    const { sessionGet, sessionSet, getSessionRevisionToken, hasSessionRuntimeOwnership,
      publishOwnerScopedRuntimeProjection } = createSubmitSessionRuntimeController<AppState, SessionRuntimeState>({
      get, set, runSessionKey: sessionKey, borrowExistingRuntimeOwnership: true,
      createRuntimeFromState: createSessionRuntimeFromState, pickRuntimePatch: pickSessionRuntimePatch,
      normalizePatch: (patch) => normalizeTaskFlowPatchForConsumedReplyOptions(patch as Record<string, unknown>),
      derivePlanStageFromArtifacts, createDefaultCurrentTurnState, logStoreEvent,
    });
    const port = createRuntimeV2CheckpointPort({
      get: sessionGet, set: sessionSet, scopeKey, sessionId, getSessionRevisionToken,
      sanitizeTaskBlocksForPersist, buildSessionRuntimeSnapshot: buildSessionRuntimeSnapshotFromStoreState,
      persistSessionRecord: saveProjectSession, publishOwnerScopedRuntimeProjection, logStoreEvent,
      projectGuidance: (candidate: AppState, stage) => {
        if (!hasSessionRuntimeOwnership() || (stage === "persist" &&
          (candidate.currentTurnId !== target.turnId || candidate.abortController?.signal.aborted ||
            getPendingSessionCancellation(sessionKey)))) return null;
        const owner = candidate.conversationTurns.find(turn => turn.id === target.turnId);
        if (!owner || (stage === "persist" && owner.runtimeOutcome?.status === "completed")) return null;
        const ownsChatMessage = !!chatMessage && candidate.queuedUserMessage === chatMessage;
        if (chatMessage && stage === "persist" && !ownsChatMessage) return null;
        const currentQueue = candidate.workspaceTurnQueue;
        if (stage === "persist" && currentQueue?.version !== queue?.version) return null;
        const currentEntry = entry && currentQueue?.entries.find(item => item.receipt.receiptId === entry.receipt.receiptId);
        if (entry && (!currentQueue || !currentEntry || !isQueuedWorkspaceGuidanceEligible(currentEntry) ||
          workspaceInstructionEnvelopeIdentity(currentEntry) !== workspaceInstructionEnvelopeIdentity(entry))) return null;
        const promoted = currentQueue && currentEntry ? reduceWorkspaceTurnQueue(currentQueue, {
          type: "promote_to_guidance", expectedVersion: currentQueue.version,
          at: Math.max(Date.now(), currentQueue.updatedAt),
          clientSubmissionId: currentEntry.receipt.clientSubmissionId,
          receiptId: currentEntry.receipt.receiptId, sessionKey, sessionEpoch: target.sessionEpoch,
        }) : null;
        if (promoted && promoted.disposition !== "applied") return null;
        const sourceTurnId = currentEntry?.receipt.turnId;
        const guidanceBlock: TaskBlock = {
          id: blockId, turnId: target.turnId, type: "user", content: guidanceText,
          runtimeGuidance: { id: eventId },
        };
        const conversationTurns = candidate.conversationTurns
          .filter(turn => turn.id !== sourceTurnId)
          .map(turn => turn.id === target.turnId ? { ...turn, blockIds: [...turn.blockIds, blockId] } : turn);
        return {
          ...(promoted ? { workspaceTurnQueue: promoted.state } : {}),
          // A newer Chat submission may replace the slot while storage commits.
          ...(ownsChatMessage ? { queuedUserMessage: null } : {}),
          taskFlow: [...candidate.taskFlow.filter(block => block.turnId !== sourceTurnId || !sourceTurnId), guidanceBlock],
          conversationTurns,
          ...resolveSessionTranscriptPageMetadata({
            loadedTurns: conversationTurns.length,
            totalTurns: Math.max(conversationTurns.length, candidate.transcriptTotalTurns - (sourceTurnId ? 1 : 0)),
            hasMore: candidate.transcriptPartial === true,
          }),
        };
      },
    });
    pendingQueueActions.add(sessionKey);
    try {
      const result = await enqueueWorkspaceInstructionAdmission(sessionKey, () => port.append({
        owner: checkpoint.owner, expectedRevision: checkpoint.revision,
        event: {
          schemaVersion: RUNTIME_V2_EVENT_SCHEMA_VERSION, type: "guidance.admitted",
          sequence: checkpoint.aggregate.nextSequence, at: Math.max(Date.now(), checkpoint.aggregate.updatedAt),
          eventId, run: target, text: guidanceText,
          ...(receiptId || queuedMessageId ? { sourceReceiptId: receiptId || queuedMessageId } : {}),
        },
      }));
      if (result.disposition === "conflict") {
        logStoreEvent("active_guidance_rejected", { turnId: target.turnId, runId: target.runId, reason: "ownership_conflict" });
      }
      if (result.disposition === "committed") logStoreEvent("runtime_v2_guidance_admitted", {
        sessionKey, turnId: target.turnId, runId: target.runId, attemptId: target.attemptId, guidanceId: eventId,
      });
      return result.disposition !== "conflict" && !!result.checkpoint;
    } catch (error) {
      logStoreEvent("active_guidance_rejected", {
        turnId: target.turnId, runId: target.runId, reason: error instanceof Error ? error.message : "persistence_failed",
      });
      return false;
    } finally {
      pendingQueueActions.delete(sessionKey);
      scheduleRuntimeTask(() => get().dispatchNextWorkspaceInstruction(sessionKey));
    }
  },
  clearActiveGuidance: () => {
    set({ activeGuidance: null });
    logStoreEvent("active_guidance_cleared");
  },
  withdrawWorkspaceInstruction: async (entry, action) => {
    const { sessionKey, sessionEpoch, receiptId } = entry.receipt;
    const initial = get();
    const scopeKey = resolveSessionWorkspaceKey(initial.currentWorkspace);
    const sessionId = initial.currentSessionId;
    if (scopeKey === GLOBAL_CHAT_KEY || entry.status !== "queued" || entry.claim ||
        resolveActiveSessionPlanLifecycleEpoch(initial, sessionKey) !== sessionEpoch ||
        pendingQueueActions.has(sessionKey) || getPendingSessionCancellation(sessionKey)) return false;

    const captured = { sessionKey, sessionEpoch, entries: [entry] };
    const borrow = () => createSubmitSessionRuntimeFacade<AppState, SessionRuntimeState>({
      get, set, runSessionKey: sessionKey, borrowExistingRuntimeOwnership: true,
      createRuntimeFromState: createSessionRuntimeFromState, pickRuntimePatch: pickSessionRuntimePatch,
    });
    const project = (owner: ReturnType<typeof borrow>) => {
      if (!owner.hasSessionRuntimeOwnership()) return null;
      const state = owner.sessionGet();
      if (resolveActiveSessionPlanLifecycleEpoch(state, sessionKey) !== sessionEpoch) return null;
      const next = projectWorkspaceQueueReturn(state, captured, action);
      return next === state ? null : next;
    };

    pendingQueueActions.add(sessionKey);
    try {
      return await enqueueWorkspaceInstructionAdmission(sessionKey, () => withRuntimeV2SessionWriter(sessionKey, async () => {
        const owner = borrow();
        const projected = project(owner);
        if (!projected) return false;
        const durable = await persistSubmitRuntimeProjection({
          state: projected, scopeKey, sessionId, sanitizeTaskBlocksForPersist,
          buildRuntimeSnapshot: buildSessionRuntimeSnapshotFromStoreState, persistSessionRecord: saveProjectSession,
          isCurrent: () => !!project(owner),
        });
        // Stop may have taken the Run lease while waiting for this write.
        // Apply only the same unclaimed receipt to the latest Session state.
        const current = borrow();
        const rebased = project(current);
        if (!rebased) return false;
        return current.publishOwnerScopedRuntimeProjection({
          scopeKey, sessionId, expectedRevisionToken: current.getSessionRevisionToken(),
          projectedState: rebased, durableState: { ...rebased, sessionsByWorkspace: durable.sessionsByWorkspace },
        }).published;
      }));
    } catch (error) {
      logStoreEvent("workspace_queue_withdrawal_failed", {
        sessionKey, receiptId, action, reason: error instanceof Error ? error.message : "persistence_failed",
      });
      return false;
    } finally {
      pendingQueueActions.delete(sessionKey);
      scheduleRuntimeTask(() => get().dispatchNextWorkspaceInstruction(sessionKey));
    }
  },
  restoreReturnedWorkspaceDrafts: (expectedQueue, draftText, hasDraftPayload) => {
    const state = get();
    const queue = state.workspaceTurnQueue;
    const drafts = queue?.returnedDrafts;
    if (queue !== expectedQueue || !drafts?.length || !isSessionRuntimeActive(state, queue.sessionKey) ||
      resolveActiveSessionPlanLifecycleEpoch(state, queue.sessionKey) !== queue.sessionEpoch) return null;
    const consumed = reduceWorkspaceTurnQueue(queue, {
      type: "consume_returned_drafts", expectedVersion: queue.version, at: Math.max(Date.now(), queue.updatedAt),
      sessionKey: queue.sessionKey, sessionEpoch: queue.sessionEpoch,
    });
    if (consumed.disposition !== "applied") return null;

    const text = [draftText, ...drafts.map(draft => draft.text)].filter(Boolean).join("\n\n");
    const contextMentions = [...new Set([...state.contextMentions, ...drafts.flatMap(draft => draft.contextMentions ?? [])])];
    const attachedFiles = mergeAttachedFiles(state.attachedFiles, drafts.flatMap(draft => draft.attachedFiles ?? []));
    const restoredDraft = !hasDraftPayload && !state.lockedComposerIntent && drafts.length === 1 ? drafts[0] : null;
    const hints = restoredDraft?.dispatchHints;
    const restoreGrill = isPlanInterviewMode(hints?.planInterviewMode) && !!restoredDraft && !parseGrillMeCommand(restoredDraft.text);
    const restoreRules = hints?.planPurpose === "rules" && !!restoredDraft && !parseProjectInitCommand(restoredDraft.text);
    const restorePlan = hints?.explicitIntent === "plan" && hints.planPurpose !== "rules" && hints.planInterviewMode !== "grill";
    set({
      workspaceTurnQueue: consumed.state,
      input: text,
      contextMentions,
      attachedFiles,
      ...(restorePlan ? { lockedComposerIntent: "plan",
        ...(state.lockedComposerCommand?.mode === "collaborate" && { lockedComposerCommand: null }) } : {}),
    });
    return {
      text,
      images: drafts.flatMap(draft => draft.images ?? []),
      knowledgeReferences: drafts.flatMap(draft => draft.knowledgeReferences ?? []),
      command: restoreRules ? "rules" : restoreGrill ? "grill" : hints?.sessionCollaboration === true ? "collaborate" : undefined,
    };
  },
  acceptWorkspaceInstruction: async (input) => {
    let initial = get();
    if (currentSessionIsMember(initial)) return { accepted: false, reason: "admission_conflict", retryable: false };
    const text = String(input.text || "");
    const images = Array.isArray(input.images)
      ? input.images.filter((value): value is string => typeof value === "string" && value.length > 0)
      : [];
    const contextMentions = Array.isArray(input.contextMentions)
      ? input.contextMentions.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      : [...initial.contextMentions];
    const attachedFiles = (input.attachedFiles || initial.attachedFiles)
      .map((file) => normalizeAttachedFile(file));
    const knowledgeReferences = normalizeKnowledgeReferences(input.knowledgeReferences);
    if (!knowledgeReferences) return { accepted: false, reason: "admission_conflict", retryable: false };
    if (!text.trim() && images.length === 0 && contextMentions.length === 0 && attachedFiles.length === 0 && knowledgeReferences.length === 0) {
      return { accepted: false, reason: "empty", retryable: false };
    }

    if (input.dispatchHints?.sourcePlanDraft !== undefined && !resolvePlanDraftContinuationSource(initial, input.dispatchHints.sourcePlanDraft)) {
      return { accepted: false, reason: "admission_conflict", retryable: false };
    }
    const requestedWorkPlan = input.dispatchHints?.approvedPlanContinuation as unknown as ApprovedWorkPlanContinuationReference | undefined;
    if (requestedWorkPlan !== undefined && !resolveApprovedWorkPlanContinuation(initial, requestedWorkPlan)) {
      return { accepted: false, reason: "admission_conflict", retryable: false };
    }
    const workspace = String(initial.currentWorkspace || "").trim();
    const scopeKey = resolveSessionWorkspaceKey(workspace);
    if (!workspace || scopeKey === GLOBAL_CHAT_KEY) {
      return { accepted: false, reason: "workspace_required", retryable: false };
    }
    if (parseProjectInitCommand(text)) input = { ...input, dispatchHints: { ...input.dispatchHints, explicitIntent: "plan", planPurpose: "rules" } };
    else if (parseGrillMeCommand(text) && input.dispatchHints?.planInterviewMode !== "grill_then_plan") {
      const combined = input.dispatchHints?.explicitIntent === "plan" && !input.dispatchHints.planInterviewMode;
      input = { ...input, dispatchHints: { ...input.dispatchHints, explicitIntent: "plan", planInterviewMode: combined ? "grill_then_plan" : "grill" } };
    }
    const requestedAt = Date.now();
    const clientSubmissionId = String(input.clientSubmissionId || "").trim() ||
      createWorkspaceRuntimeIdentity("workspace-submission", requestedAt);
    const instructionSource = input.source || "composer";
    const originSessionId = initial.currentSessionId;
    const originSession = originSessionId == null
      ? null
      : (initial.sessionsByWorkspace[scopeKey] || []).find(
          (candidate) => candidate.id === originSessionId,
        ) || null;
    const originSessionKey = originSession
      ? resolveSessionRuntimeKey(scopeKey, originSession.id)
      : null;
    const workspaceClearBarrierWorkspace = resolveWorkspaceClearBarrierForSubmission({
      currentWorkspaceKey: scopeKey,
      submissionOriginSessionKey: originSessionKey,
    });
    if (workspaceClearBarrierWorkspace) {
      let settleDeferredAdmission!: (result: WorkspaceInstructionAcceptance) => void;
      const deferredAdmission = new Promise<WorkspaceInstructionAcceptance>((resolve) => {
        settleDeferredAdmission = resolve;
      });
      let admissionSettled = false;
      const settleOnce = (result: WorkspaceInstructionAcceptance) => {
        if (admissionSettled) return;
        admissionSettled = true;
        settleDeferredAdmission(result);
      };
      const deferred = deferSubmissionForWorkspaceClear({
        currentWorkspaceKey: scopeKey,
        submissionOriginSessionKey: originSessionKey,
        submission: {
          id: `workspace-clear-admission-${clientSubmissionId}`,
          targetSessionKey: originSessionKey,
          createdAt: requestedAt,
          replay: async () => {
            const acceptance = await get().acceptWorkspaceInstruction({
              text,
              ...(images.length > 0 ? { images: [...images] } : {}),
              contextMentions: [...contextMentions],
              attachedFiles: attachedFiles.map((file) => ({ ...file })),
                knowledgeReferences,
              source: instructionSource,
              clientSubmissionId,
              ...(input.dispatchHints ? { dispatchHints: input.dispatchHints } : {}),

            });
            if (acceptance.accepted || !acceptance.retryable) {
              settleOnce(acceptance);
              return true;
            }
            return false;
          },
          onDiscard: (reason) => {
            if (reason === "replay_failed") {
              void get().acceptWorkspaceInstruction({
                text,
                ...(images.length > 0 ? { images: [...images] } : {}),
                contextMentions: [...contextMentions],
                attachedFiles: attachedFiles.map((file) => ({ ...file })),
                knowledgeReferences,
                source: instructionSource,
                clientSubmissionId,
                forceVisibleErrorConclusion: "workspace_clear_replay_exhausted",
              }).then(settleOnce, () => {
                settleOnce({ accepted: false, reason: "session_changed", retryable: true });
              });
              return;
            }
            settleOnce({ accepted: false, reason: "session_changed", retryable: true });
          },
        },
      });
      if (deferred.deferred) {
        // The UI envelope is a short-lived, one-shot transport capability.
        // Consume it only after the synchronous fence accepted this item, then
        // retain the exact authorization in this closure and mint a fresh
        // envelope for each replay attempt. Long clears cannot expire it.
        logStoreEvent("workspace_instruction_admission_deferred_for_clear", {
          workspaceKey: deferred.workspaceKey,
          clientSubmissionId,
          queuePosition: deferred.queuePosition,
          source: instructionSource,
          queuePolicy: "strict_fifo",
        });
        return deferredAdmission;
      }
    }
    let sessionId = initial.currentSessionId;
    let sessionKey = resolveSessionRuntimeKey(scopeKey, sessionId);
    let session = sessionId == null
      ? null
      : (initial.sessionsByWorkspace[scopeKey] || []).find((candidate) => candidate.id === sessionId) || null;
    if (!sessionId || !sessionKey || !session) {
      const language = initial.config.language === "en" ? "en" : "zh";
      const createdSession = buildNewSessionRecord({
        state: initial,
        scopeKey,
        affinity: "main_mode",
        language,
      });
      const autoSession = {
        ...createdSession,
        runtimeSnapshot: {
          ...createdSession.runtimeSnapshot!,
          autoApproveTools: initial.autoApproveTools,
          autoApproveToolScopes: [...initial.autoApproveToolScopes],
          preferSubagents: initial.preferSubagents,
        },
      };
      const autoSessionRuntimePatch = getSessionRuntimeUiPatch(
        createSessionRuntimeFromState(autoSession.runtimeSnapshot || {}),
        { resetPanels: true },
      );
      set((state) => ({
        sessionsByWorkspace: {
          ...state.sessionsByWorkspace,
          [scopeKey]: [
            autoSession,
            ...(state.sessionsByWorkspace[scopeKey] || []).map((candidate) => ({
              ...candidate,
              active: false,
            })),
          ],
        },
        activeSessionByWorkspace: {
          ...state.activeSessionByWorkspace,
          [scopeKey]: autoSession.id,
        },
        currentSessionId: autoSession.id,
        ...autoSessionRuntimePatch,
        fullAccess: state.fullAccess && state.autoApproveTools,
        // Composer evidence and its one-shot intent belong to the submission
        // that is creating this Session. Preserve them until admission has
        // captured the exact payload/capability and the UI performs its
        // acceptance CAS cleanup.
        input: state.input,
        contextMentions: state.contextMentions,
        attachedFiles: state.attachedFiles,
        lockedComposerIntent: state.lockedComposerIntent,
        lockedComposerCommand: state.lockedComposerCommand,
      }));
      initial = get();
      sessionId = autoSession.id;
      sessionKey = resolveSessionRuntimeKey(scopeKey, sessionId);
      session = autoSession;
    }
    if (!sessionKey || !session) {
      return { accepted: false, reason: "session_required", retryable: true };
    }
    if (resolveWorkspaceClearBarrierForSubmission({
      currentWorkspaceKey: scopeKey,
      submissionOriginSessionKey: sessionKey,
    })) {
      return { accepted: false, reason: "session_changed", retryable: true };
    }

    if (input.forceVisibleErrorConclusion === "workspace_clear_replay_exhausted") {
      const sessionEpoch = String(session.planLifecycleEpoch || "").trim();
      if (!sessionEpoch) {
        return { accepted: false, reason: "session_changed", retryable: true };
      }
      const existing = initial.workspaceInstructionLedger.find(
        (entry) => entry.clientSubmissionId === clientSubmissionId,
      );
      if (existing) {
        return {
          accepted: true,
          receipt: existing.receipt,
          disposition: "duplicate",
          durability: "memory",
          queuePosition: 0,
        };
      }
      const concludedAt = Date.now();
      const turnId = createWorkspaceRuntimeIdentity("turn", concludedAt);
      const userBlockId = initial._nextTaskId();
      const finalBlockId = initial._nextTaskId();
      const receipt: WorkspaceInstructionReceipt = {
        schemaVersion: WORKSPACE_INSTRUCTION_SCHEMA_VERSION,
        kind: "workspace_turn_receipt",
        receiptId: createWorkspaceRuntimeIdentity("workspace-receipt", concludedAt),
        clientSubmissionId,
        sessionKey,
        sessionEpoch,
        turnId,
        userBlockId,
        acceptedAt: concludedAt,
      };
      const summary = initial.config.language === "en"
        ? "MAIN could not safely replay this instruction after workspace history clearing. The instruction was preserved as a Turn and closed with a visible error; retrying creates a new Turn."
        : "工作区历史清理后，MAIN 无法安全重放这条指令。该指令已保留为独立回合并以可见错误结论收口；重试会创建新的回合。";
      const runId = `run-clear-replay-${turnId}`;
      const payloadIdentity = buildWorkspaceInstructionPayloadIdentity({
        text,
        images,
        contextMentions,
        attachedFiles,
        knowledgeReferences,
        source: instructionSource,
      });
      let terminalized = false;
      set((state) => {
        const activeSessionKey = resolveSessionRuntimeKey(
          resolveSessionWorkspaceKey(state.currentWorkspace),
          state.currentSessionId,
        );
        const activeSession = (state.sessionsByWorkspace[scopeKey] || []).find(
          (candidate) => candidate.id === sessionId,
        );
        if (
          activeSessionKey !== sessionKey ||
          !activeSession ||
          String(activeSession.planLifecycleEpoch || "").trim() !== sessionEpoch ||
          state.workspaceInstructionLedger.some(
            (entry) => entry.clientSubmissionId === clientSubmissionId,
          )
        ) return {};
        const userContextItems = buildWorkspaceInstructionUserContext({
          contextMentions,
          attachedFiles,
        knowledgeReferences,
          images,
          workspace,
          language: state.config.language === "en" ? "en" : "zh",
        });
        let runtimeEvents = appendRuntimeEvent(state.runtimeEvents, withEventSchema({
          type: "run.started",
          threadId: sessionKey,
          turnId,
          timestampMs: concludedAt,
          runId,
          parentRunId: null,
        }));
        runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
          type: "run.completed",
          threadId: sessionKey,
          turnId,
          timestampMs: concludedAt,
          runId,
          parentRunId: null,
          resultKind: "error",
          summary,
        }));
        runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
          type: "turn.completed",
          threadId: sessionKey,
          turnId,
          timestampMs: concludedAt,
          resultKind: "error",
        }));
        const conversationTurns = [...state.conversationTurns, {
          id: turnId,
          clientSubmissionId,
          workspaceInstructionReceiptId: receipt.receiptId,
          workspaceInstructionSource: instructionSource,
          userPrompt: text,
          title: normalizeConversationDisplayTitle(
            text,
            state.config.language === "en" ? 48 : 40,
            state.config.language === "en" ? "Workspace instruction" : "工作区指令",
          ),
          intentSummary: summary,
          mode: "edit" as const,
          intent: "respond" as const,
          displayIntent: "respond" as const,
          status: "error" as const,
          summary,
          blockIds: [userBlockId, finalBlockId],
          processCollapsed: false,
          collapsed: false,
          createdAt: concludedAt,
          runtimeOutcome: {
            status: "completed" as const,
            reason: "workspace_clear_replay_exhausted",
            resultKind: "error" as const,
            runId,
            parentRunId: null,
            updatedAt: concludedAt,
          },
        }];
        const transcriptMetadata = resolveSessionTranscriptPageMetadata({
          loadedTurns: conversationTurns.length,
          totalTurns: Math.max(
            state.conversationTurns.length,
            Number(state.transcriptLoadedTurns) || 0,
            Number(state.transcriptTotalTurns) || 0,
          ) + 1,
          hasMore: state.transcriptPartial === true,
        });
        terminalized = true;
        return {
          workspaceInstructionLedger: [
            ...state.workspaceInstructionLedger,
            { clientSubmissionId, payloadIdentity, receipt },
          ],
          taskFlow: [
            ...state.taskFlow,
            {
              id: userBlockId,
              turnId,
              type: "user" as const,
              content: text,
              ...(images.length > 0 ? { images: [...images] } : {}),
              ...(userContextItems.length > 0 ? { contextItems: userContextItems } : {}),
            },
            {
              id: finalBlockId,
              turnId,
              type: "agent" as const,
              content: summary,
              streaming: false,
              visibility: "assistant_final" as const,
            },
          ],
          runtimeEvents,
          conversationTurns,
          currentTurnId: turnId,
          ...transcriptMetadata,
        };
      });
      if (!terminalized) {
        return { accepted: false, reason: "session_changed", retryable: true };
      }
      logStoreEvent("workspace_clear_submission_memory_terminalized", {
        sessionKey,
        sessionEpoch,
        clientSubmissionId,
        receiptId: receipt.receiptId,
        turnId,
        durability: "memory",
        resultKind: "error",
      });
      return {
        accepted: true,
        receipt,
        disposition: "admitted",
        durability: "memory",
        queuePosition: 0,
      };
    }

    const initialSessionEpoch = String(session.planLifecycleEpoch || "").trim();
    const admissionReadiness = await waitForSessionAdmissionReadiness({
      sessionKey,
      sessionEpoch: initialSessionEpoch,
    });
    initial = get();
    const readySessionKey = resolveSessionRuntimeKey(
      resolveSessionWorkspaceKey(initial.currentWorkspace),
      initial.currentSessionId,
    );
    session = (initial.sessionsByWorkspace[scopeKey] || []).find(
      (candidate) => candidate.id === sessionId,
    ) || null;
    if (
      admissionReadiness !== "ready" ||
      readySessionKey !== sessionKey ||
      !session ||
      String(session.planLifecycleEpoch || "").trim() !== initialSessionEpoch
    ) {
      return { accepted: false, reason: "session_changed", retryable: true };
    }

    const submittedAt = Date.now();
    const payloadIdentity = buildWorkspaceInstructionPayloadIdentity({
      text,
      images,
      contextMentions,
      attachedFiles,
        knowledgeReferences,
      source: instructionSource,
      dispatchHints: input.dispatchHints,
    });
    const admissionIdentityKey = JSON.stringify([sessionKey, clientSubmissionId]);
    const existingLedgerEntry = initial.workspaceInstructionLedger.find(
      (entry) => entry.clientSubmissionId === clientSubmissionId,
    );
    const duplicateTurn = initial.conversationTurns.find(
      (turn) => turn.clientSubmissionId === clientSubmissionId,
    );
    if (existingLedgerEntry || duplicateTurn) {
      if (
        (existingLedgerEntry && existingLedgerEntry.payloadIdentity !== payloadIdentity) ||
        (!existingLedgerEntry && duplicateTurn?.userPrompt !== text)
      ) {
        return { accepted: false, reason: "admission_conflict", retryable: false };
      }
      const inFlight = workspaceInstructionAdmissionsByIdentity.get(admissionIdentityKey);
      if (inFlight) {
        const settled = await inFlight;
        return settled.accepted
          ? { ...settled, disposition: "duplicate" as const }
          : settled;
      }
      const existingEntry = initial.workspaceTurnQueue?.entries.find(
        (entry) => entry.instruction.clientSubmissionId === clientSubmissionId,
      );
      const durableReceipt = existingLedgerEntry?.receipt || existingEntry?.receipt;
      const duplicateUserBlock = durableReceipt
        ? null
        : duplicateTurn!.blockIds
          .map((blockId) => initial.taskFlow.find((block) => block.id === blockId))
          .find((block) => block?.type === "user" && block.turnId === duplicateTurn!.id);
      if (!durableReceipt && (!duplicateUserBlock || duplicateUserBlock.type !== "user")) {
        return { accepted: false, reason: "admission_conflict", retryable: false };
      }
      const receipt: WorkspaceInstructionReceipt = durableReceipt || {
          schemaVersion: WORKSPACE_INSTRUCTION_SCHEMA_VERSION,
          kind: "workspace_turn_receipt",
          receiptId: duplicateTurn!.workspaceInstructionReceiptId ||
            createWorkspaceRuntimeIdentity("workspace-receipt", duplicateTurn!.createdAt),
          clientSubmissionId,
          sessionKey,
          sessionEpoch: String(session.planLifecycleEpoch || initial.planLifecycle.sessionEpoch || ""),
          turnId: duplicateTurn!.id,
          userBlockId: duplicateUserBlock!.id,
          acceptedAt: duplicateTurn!.createdAt,
        };
      return {
        accepted: true,
        receipt,
        disposition: "duplicate",
        durability: session.recordingDisabled || !initial.config.sessionRecordingEnabled
          ? "memory"
          : "session",
        queuePosition: existingEntry
          ? Math.max(1, (initial.workspaceTurnQueue?.entries.indexOf(existingEntry) ?? 0) + 1)
          : 0,
      };
    }
    let dispatchHints: WorkspaceJsonObject;
    try {
      dispatchHints = JSON.parse(JSON.stringify({
        ...(input.dispatchHints || {}),

      })) as WorkspaceJsonObject;
    } catch {
      return { accepted: false, reason: "admission_conflict", retryable: false };
    }

    let receipt: WorkspaceInstructionReceipt | null = null;
    let queuePosition = 0;
    let admissionEpoch = String(session.planLifecycleEpoch || "").trim();
    let admissionApplied = false;
    set((state) => {
      const activeSessionKey = resolveSessionRuntimeKey(
        resolveSessionWorkspaceKey(state.currentWorkspace),
        state.currentSessionId,
      );
      if (activeSessionKey !== sessionKey) return {};
      const activeSession = (state.sessionsByWorkspace[scopeKey] || []).find(
        (candidate) => candidate.id === sessionId,
      );
      if (!activeSession) return {};
      if (String(activeSession.planLifecycleEpoch || "").trim() !== initialSessionEpoch) return {};
      const lifecycle = state.planLifecycle;
      const unbound = lifecycle.sessionKey === UNBOUND_PLAN_SESSION_KEY;
      if (!unbound && lifecycle.sessionKey !== sessionKey) return {};
      admissionEpoch = initialSessionEpoch || (unbound ? createPlanLifecycleSessionEpoch(submittedAt) : lifecycle.sessionEpoch);
      if (!unbound && lifecycle.sessionEpoch !== admissionEpoch) return {};
      const currentQueue = state.workspaceTurnQueue?.sessionKey === sessionKey &&
        state.workspaceTurnQueue.sessionEpoch === admissionEpoch
        ? state.workspaceTurnQueue
        : createWorkspaceTurnQueueState({
            sessionKey,
            sessionEpoch: admissionEpoch,
            updatedAt: submittedAt,
          });
      const turnId = createWorkspaceRuntimeIdentity("turn", submittedAt);
      const userBlockId = state._nextTaskId();
      const nextReceipt: WorkspaceInstructionReceipt = {
        schemaVersion: WORKSPACE_INSTRUCTION_SCHEMA_VERSION,
        kind: "workspace_turn_receipt",
        receiptId: createWorkspaceRuntimeIdentity("workspace-receipt", submittedAt),
        clientSubmissionId,
        sessionKey,
        sessionEpoch: admissionEpoch,
        turnId,
        userBlockId,
        acceptedAt: submittedAt,
        networkRead: captureNetworkReadFromState(state, {
          enabledOverride: dispatchHints.remoteWeb === true
            ? dispatchHints.webSearchEnabled === true
            : undefined,
        }),
      };
      const instruction: WorkspaceInstruction = {
        schemaVersion: WORKSPACE_INSTRUCTION_SCHEMA_VERSION,
        kind: "workspace_instruction",
        clientSubmissionId,
        sessionKey,
        sessionEpoch: admissionEpoch,
        source: instructionSource,
        submittedAt,
        payload: {
          text,
          ...(images.length > 0 ? { images } : {}),
          ...(contextMentions.length > 0 ? { contextMentions } : {}),
          ...(attachedFiles.length > 0 ? { attachedFiles } : {}),
          ...(knowledgeReferences.length > 0 ? { knowledgeReferences } : {}),
          ...(Object.keys(dispatchHints).length > 0 ? { dispatchHints } : {}),
        },
      };
      const appended = reduceWorkspaceTurnQueue(currentQueue, {
        type: "append",
        expectedVersion: currentQueue.version,
        at: submittedAt,
        instruction,
        receipt: nextReceipt,
      });
      if (appended.disposition !== "applied") return {};

      const language = state.config.language === "en" ? "en" : "zh";
      const userContextItems = buildWorkspaceInstructionUserContext({
        contextMentions,
        attachedFiles,
        knowledgeReferences,
        images,
        workspace,
        language,
      });
      const userBlock: TaskBlock = {
        id: userBlockId,
        turnId,
        type: "user",
        content: text,
        ...(images.length > 0 ? { images: [...images] } : {}),
        ...(userContextItems.length > 0 ? { contextItems: userContextItems } : {}),
      };
      const turn = buildWorkspaceInstructionConversationTurn({
        instruction,
        receipt: nextReceipt,
        language,
        blockIds: [userBlockId],
      });
      const resume = input.collaborationResume;
      if (resume) {
        const prior = state.conversationTurns.find(t => t.id === resume.sourceTurn.id);
        if (!turn.collaboration || !prior || prior.collaboration !== resume.sourceTurn.collaboration ||
            prior.workspaceInstructionReceiptId !== resume.sourceTurn.workspaceInstructionReceiptId ||
            state.conversationTurns.some(t => t.collaboration?.previousTurnId === prior.id) ||
            state.isGenerating || state.abortController || state.activeActionRequest || currentQueue.entries.length ||
            resume.sessionKey !== sessionKey || resume.sessionEpoch !== admissionEpoch) return {};
        turn.collaboration = resume.build(turnId, submittedAt);
      }
      const editedTurnId = instructionSource === "composer" && input.dispatchHints?.fromHistory === true
        ? input.dispatchHints.editedTurnId : undefined;
      const conversationTurns = [...archiveEditedCancellation(state.conversationTurns, editedTurnId), turn];
      const transcriptMetadata = resolveSessionTranscriptPageMetadata({
        loadedTurns: conversationTurns.length,
        totalTurns: Math.max(
          state.conversationTurns.length,
          Number(state.transcriptLoadedTurns) || 0,
          Number(state.transcriptTotalTurns) || 0,
        ) + 1,
        hasMore: state.transcriptPartial === true,
      });
      receipt = nextReceipt;
      queuePosition = appended.state.entries.length;
      admissionApplied = true;
      const ledgerEntry: WorkspaceInstructionLedgerEntry = {
        clientSubmissionId,
        payloadIdentity,
        receipt: nextReceipt,
      };
      return {
        // Bind before the first asynchronous admission. The foreground may
        // switch during preflight, before the first Run establishes an owner.
        ...(unbound ? { planLifecycle: createEmptyPlanLifecycleForSession(sessionKey, {
          sessionEpoch: admissionEpoch, now: submittedAt,
        }) } : {}),
        workspaceTurnQueue: appended.state,
        workspaceInstructionLedger: [
          ...state.workspaceInstructionLedger,
          ledgerEntry,
        ],
        taskFlow: [...state.taskFlow, userBlock],
        conversationTurns,
        ...transcriptMetadata,
        sessionsByWorkspace: activeSession.planLifecycleEpoch
          ? state.sessionsByWorkspace
          : {
              ...state.sessionsByWorkspace,
              [scopeKey]: (state.sessionsByWorkspace[scopeKey] || []).map((candidate) =>
                candidate.id === sessionId
                  ? { ...candidate, planLifecycleEpoch: admissionEpoch }
                  : candidate
              ),
            },
      };
    });

    if (!admissionApplied || !receipt) {
      return { accepted: false, reason: "session_changed", retryable: true };
    }
    const admittedReceipt = receipt as WorkspaceInstructionReceipt;
    if (input.dispatchHints?.sessionCollaboration === true) {
      const latest = get();
      const runtime = isSessionRuntimeActive(latest, sessionKey) ? latest : latest.runtimeBySessionKey[sessionKey];
      const batch = runtime && activeCollaboration(runtime, admittedReceipt.turnId);
      if (batch) logCollaboration("enabled", { batch, origin: input.collaborationResume ? "continuation" :
        instructionSource === "remote_web" ? "mobile" : "composer" });
    }

    const persistOwnerProjection = async (): Promise<"session" | "memory"> => {
      const latest = get();
      const ownerSession = (latest.sessionsByWorkspace[scopeKey] || []).find(
        (candidate) => candidate.id === sessionId,
      );
      if (!ownerSession || ownerSession.planLifecycleEpoch !== admissionEpoch) {
        throw new Error("workspace instruction Session owner changed before persistence");
      }
      const ownerRuntime = isSessionRuntimeActive(latest, sessionKey)
        ? createSessionRuntimeFromState(latest)
        : latest.runtimeBySessionKey[sessionKey];
      if (!ownerRuntime) {
        throw new Error("workspace instruction runtime owner disappeared before persistence");
      }
      const ownerQueue = ownerRuntime.workspaceTurnQueue;
      const exactPersistingEntry = ownerQueue?.entries.find((entry) =>
        entry.receipt.receiptId === admittedReceipt.receiptId &&
        entry.instruction.clientSubmissionId === clientSubmissionId &&
        entry.status === "persisting"
      );
      if (!ownerQueue || !exactPersistingEntry) {
        throw new Error("workspace instruction persistence owner is no longer exact");
      }
      // Concurrent callers may already have materialized later persisting
      // placeholders in memory. They are not durable yet and must never hitch
      // a ride in this transaction's snapshot.
      const excludedPendingTurnIds = new Set(
        ownerQueue.entries
          .filter((entry) =>
            entry.status === "persisting" &&
            entry.receipt.receiptId !== admittedReceipt.receiptId
          )
          .map((entry) => entry.receipt.turnId),
      );
      const persistenceRuntimeBase: SessionRuntimeState = excludedPendingTurnIds.size === 0
        ? ownerRuntime
        : {
            ...ownerRuntime,
            workspaceTurnQueue: {
              ...ownerQueue,
              entries: ownerQueue.entries.filter((entry) =>
                !excludedPendingTurnIds.has(entry.receipt.turnId)
              ),
            },
            workspaceInstructionLedger: ownerRuntime.workspaceInstructionLedger.filter((entry) =>
              !excludedPendingTurnIds.has(entry.receipt.turnId)
            ),
            taskFlow: ownerRuntime.taskFlow.filter((block) =>
              !block.turnId || !excludedPendingTurnIds.has(block.turnId)
            ),
            conversationTurns: ownerRuntime.conversationTurns.filter((turn) =>
              !excludedPendingTurnIds.has(turn.id)
            ),
          };
      const omittedLoadedTurnCount = Math.max(
        0,
        ownerRuntime.conversationTurns.length - persistenceRuntimeBase.conversationTurns.length,
      );
      const persistenceTranscriptMetadata = resolveSessionTranscriptPageMetadata({
        loadedTurns: persistenceRuntimeBase.conversationTurns.length,
        totalTurns: Math.max(
          ownerRuntime.conversationTurns.length,
          Number(ownerRuntime.transcriptLoadedTurns) || 0,
          Number(ownerRuntime.transcriptTotalTurns) || 0,
        ) - omittedLoadedTurnCount,
        hasMore: ownerRuntime.transcriptPartial === true,
      });
      const persistenceRuntime: SessionRuntimeState = {
        ...persistenceRuntimeBase,
        ...persistenceTranscriptMetadata,
      };
      const runtimeSnapshot = sanitizeSessionRuntimeSnapshotForPersist(
        buildSessionRuntimeSnapshotFromStoreState({
          ...latest,
          ...persistenceRuntime,
          currentWorkspace: scopeKey,
          currentSessionId: sessionId,
        }),
      );
      const messages = sanitizeTaskBlocksForPersist(persistenceRuntime.taskFlow || []);
      const updatedAtMs = Date.now();
      const sessionRecord: Session = {
        ...ownerSession,
        messages,
        runtimeSnapshot,
        ...persistenceTranscriptMetadata,
        updatedAt: new Date(updatedAtMs).toISOString(),
        updatedAtMs,
        storageStatus: latest.config.sessionRecordingEnabled && ownerSession.recordingDisabled !== true
          ? "ok"
          : "temporary",
        recordingDisabled: !latest.config.sessionRecordingEnabled || ownerSession.recordingDisabled === true,
      };
      const persistedProjectionIdentity = JSON.stringify({
        messages,
        runtimeSnapshot,
        transcriptPartial: sessionRecord.transcriptPartial === true,
        transcriptLoadedTurns: sessionRecord.transcriptLoadedTurns || 0,
        transcriptTotalTurns: sessionRecord.transcriptTotalTurns || 0,
      });
      if (!latest.config.sessionRecordingEnabled || ownerSession.recordingDisabled === true) {
        get().updateSession(scopeKey, sessionId, sessionRecord);
        return "memory";
      }
      const saved = await saveProjectSession(scopeKey, sessionRecord, {
        allowPersistingWorkspaceReceiptId: admittedReceipt.receiptId,
      });
      const postSave = get();
      const currentOwner = (postSave.sessionsByWorkspace[scopeKey] || []).find(
        (candidate) => candidate.id === sessionId,
      );
      if (currentOwner?.planLifecycleEpoch === admissionEpoch) {
        const currentRuntime = isSessionRuntimeActive(postSave, sessionKey)
          ? createSessionRuntimeFromState(postSave)
          : postSave.runtimeBySessionKey[sessionKey];
        const currentRuntimeSnapshot = currentRuntime
          ? sanitizeSessionRuntimeSnapshotForPersist(
              buildSessionRuntimeSnapshotFromStoreState({
                ...postSave,
                ...currentRuntime,
                currentWorkspace: scopeKey,
                currentSessionId: sessionId,
              }),
            )
          : null;
        const currentProjectionIdentity = currentRuntime && currentRuntimeSnapshot
          ? JSON.stringify({
              messages: sanitizeTaskBlocksForPersist(currentRuntime.taskFlow || []),
              runtimeSnapshot: currentRuntimeSnapshot,
              transcriptPartial: currentRuntime.transcriptPartial === true,
              transcriptLoadedTurns: Math.max(
                0,
                Number(currentRuntime.transcriptLoadedTurns) || currentRuntime.conversationTurns.length,
              ),
              transcriptTotalTurns: Math.max(
                currentRuntime.conversationTurns.length,
                Number(currentRuntime.transcriptTotalTurns) || 0,
              ),
            })
          : "";
        const projectionStillCurrent =
          currentProjectionIdentity === persistedProjectionIdentity;
        const recordingStillEnabled =
          postSave.config.sessionRecordingEnabled && currentOwner.recordingDisabled !== true;
        const savedProjection = saved && typeof saved === "object"
          ? saved as Partial<Session>
          : {};
        if (projectionStillCurrent && recordingStillEnabled) {
          const savedUpdatedAtMs = Number(savedProjection.updatedAtMs) ||
            (typeof savedProjection.updatedAt === "string"
              ? Date.parse(savedProjection.updatedAt)
              : Number(savedProjection.updatedAt)) ||
            Number(sessionRecord.updatedAtMs) || 0;
          const currentUpdatedAtMs = Number(currentOwner.updatedAtMs) ||
            (typeof currentOwner.updatedAt === "string"
              ? Date.parse(currentOwner.updatedAt)
              : Number(currentOwner.updatedAt)) ||
            0;
          const keepCurrentTimestamp = currentUpdatedAtMs > savedUpdatedAtMs;
          // The disk writer owns transcript/runtime persistence fields only.
          // Keep the live Session container's title, active flag, mode
          // affinity, and any newer timestamp written while I/O was pending.
          get().updateSession(scopeKey, sessionId, {
            messages,
            runtimeSnapshot,
            transcriptPartial: savedProjection.transcriptPartial ?? sessionRecord.transcriptPartial,
            transcriptLoadedTurns:
              savedProjection.transcriptLoadedTurns ?? sessionRecord.transcriptLoadedTurns,
            transcriptTotalTurns:
              savedProjection.transcriptTotalTurns ?? sessionRecord.transcriptTotalTurns,
            ...(typeof savedProjection.turnCount === "number"
              ? { turnCount: savedProjection.turnCount }
              : {}),
            ...(typeof savedProjection.messageCount === "number"
              ? { messageCount: savedProjection.messageCount }
              : {}),
            ...(typeof savedProjection.storageRevision === "number"
              ? { storageRevision: savedProjection.storageRevision }
              : {}),
            updatedAt: keepCurrentTimestamp
              ? currentOwner.updatedAt
              : savedProjection.updatedAt ?? sessionRecord.updatedAt,
            updatedAtMs: keepCurrentTimestamp
              ? currentOwner.updatedAtMs
              : savedProjection.updatedAtMs ?? sessionRecord.updatedAtMs,
            ...(typeof savedProjection.workspaceRoot === "string"
              ? { workspaceRoot: savedProjection.workspaceRoot }
              : {}),
            ...(typeof savedProjection.projectId === "string"
              ? { projectId: savedProjection.projectId }
              : {}),
            storageStatus: "ok",
            recordingDisabled: false,
          });
        } else {
          logStoreEvent("workspace_instruction_persistence_ack_stale", {
            sessionKey,
            sessionEpoch: admissionEpoch,
            receiptId: admittedReceipt.receiptId,
            projectionStillCurrent,
            recordingStillEnabled,
          });
        }
      }
      return "session";
    };

    const admissionPromise = enqueueWorkspaceInstructionAdmission(sessionKey, async () => {
      let durability: "session" | "memory";
      try {
        durability = await persistOwnerProjection();
        // The one-shot capabilities are now part of the durable (or explicitly
        // memory-only) queue projection. From this point a retry must resolve
        // through the receipt ledger, never by restoring the UI envelope.
      } catch (error) {
        const failureSummary = get().config.language === "en"
          ? "MAIN accepted this workspace instruction, but durable Session recording failed. The Turn was closed with a visible error; retrying creates a new Turn."
          : "MAIN 已接纳这条工作区指令，但 Session 持久化失败。本回合已以可见错误结论收口；重试会创建新的回合。";
        let memoryTerminalized = false;
        set((state) => {
          const ownerActive = isSessionRuntimeActive(state, sessionKey);
          const ownerRuntime = ownerActive
            ? createSessionRuntimeFromState(state)
            : state.runtimeBySessionKey[sessionKey];
          const ownerQueue = ownerRuntime?.workspaceTurnQueue;
          if (!ownerRuntime || !ownerQueue) return {};
          const rolledBack = reduceWorkspaceTurnQueue(ownerQueue, {
            type: "rollback",
            expectedVersion: ownerQueue.version,
            at: Date.now(),
            clientSubmissionId,
            receiptId: admittedReceipt.receiptId,
            sessionKey,
            sessionEpoch: admissionEpoch,
          });
          if (rolledBack.disposition !== "applied") return {};
          const ownedTurn = ownerRuntime.conversationTurns.find((turn) =>
            turn.id === admittedReceipt.turnId &&
            turn.clientSubmissionId === clientSubmissionId &&
            turn.workspaceInstructionReceiptId === admittedReceipt.receiptId
          );
          const ownedUserBlock = ownerRuntime.taskFlow.find((block) =>
            block.id === admittedReceipt.userBlockId &&
            block.turnId === admittedReceipt.turnId &&
            block.type === "user"
          );
          if (!ownedTurn || !ownedUserBlock) return {};
          const timestampMs = Date.now();
          const runId = `run-admission-persistence-${admittedReceipt.turnId}`;
          const finalBlockId = state._nextTaskId();
          let runtimeEvents = appendRuntimeEvent(ownerRuntime.runtimeEvents, withEventSchema({
            type: "run.started",
            threadId: sessionKey,
            turnId: admittedReceipt.turnId,
            timestampMs,
            runId,
            parentRunId: null,
          }));
          runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
            type: "run.completed",
            threadId: sessionKey,
            turnId: admittedReceipt.turnId,
            timestampMs,
            runId,
            parentRunId: null,
            resultKind: "error",
            summary: failureSummary,
          }));
          runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
            type: "turn.completed",
            threadId: sessionKey,
            turnId: admittedReceipt.turnId,
            timestampMs,
            resultKind: "error",
          }));
          const conversationTurns = ownerRuntime.conversationTurns.map((turn) =>
            turn.id === admittedReceipt.turnId &&
              turn.clientSubmissionId === clientSubmissionId &&
              turn.workspaceInstructionReceiptId === admittedReceipt.receiptId
              ? {
                  ...turn,
                  status: "error" as const,
                  summary: failureSummary,
                  blockIds: turn.blockIds.includes(finalBlockId)
                    ? turn.blockIds
                    : [...turn.blockIds, finalBlockId],
                  runtimeOutcome: {
                    status: "completed" as const,
                    reason: "workspace_instruction_persistence_failed",
                    resultKind: "error" as const,
                    runId,
                    parentRunId: null,
                    updatedAt: timestampMs,
                  },
                }
              : turn
          );
          const runtimePatch = {
            workspaceTurnQueue: rolledBack.state,
            // Keep the receipt ledger in memory so a client retry with the
            // same id resolves to this exact concluded Turn instead of
            // materializing a duplicate after the failed durable write.
            workspaceInstructionLedger: ownerRuntime.workspaceInstructionLedger,
            taskFlow: [
              ...ownerRuntime.taskFlow,
              {
                id: finalBlockId,
                turnId: admittedReceipt.turnId,
                type: "agent" as const,
                content: failureSummary,
                streaming: false,
                visibility: "assistant_final" as const,
              },
            ],
            runtimeEvents,
            conversationTurns,
            transcriptLoadedTurns: Math.max(
              ownerRuntime.transcriptLoadedTurns,
              conversationTurns.length,
            ),
            transcriptTotalTurns: Math.max(
              ownerRuntime.transcriptTotalTurns,
              conversationTurns.length,
            ),
          };
          memoryTerminalized = true;
          return ownerActive
            ? runtimePatch
            : {
                runtimeBySessionKey: {
                  ...state.runtimeBySessionKey,
                  [sessionKey]: { ...ownerRuntime, ...runtimePatch },
                },
              };
        });
        logStoreEvent("workspace_instruction_admission_rolled_back", {
          sessionKey,
          sessionEpoch: admissionEpoch,
          clientSubmissionId,
          receiptId: admittedReceipt.receiptId,
          error: error instanceof Error ? error.message : String(error),
          memoryTerminalized,
        });
        if (memoryTerminalized) {
          logStoreEvent("workspace_instruction_admission_memory_terminalized", {
            sessionKey,
            sessionEpoch: admissionEpoch,
            clientSubmissionId,
            receiptId: admittedReceipt.receiptId,
            turnId: admittedReceipt.turnId,
            durability: "memory",
            resultKind: "error",
          });
          scheduleRuntimeTask(() => get().dispatchNextWorkspaceInstruction(sessionKey));
          return {
            accepted: true,
            receipt: admittedReceipt,
            disposition: "admitted",
            durability: "memory",
            queuePosition: 0,
          } as const;
        }
        return { accepted: false, reason: "persistence_failed", retryable: true } as const;
      }

      let committed = false;
      set((state) => {
        const ownerActive = isSessionRuntimeActive(state, sessionKey);
        const ownerRuntime = ownerActive
          ? createSessionRuntimeFromState(state)
          : state.runtimeBySessionKey[sessionKey];
        const ownerQueue = ownerRuntime?.workspaceTurnQueue;
        if (!ownerRuntime || !ownerQueue) return {};
        const transition = reduceWorkspaceTurnQueue(ownerQueue, {
          type: "commit",
          expectedVersion: ownerQueue.version,
          at: Date.now(),
          clientSubmissionId,
          receiptId: admittedReceipt.receiptId,
          sessionKey,
          sessionEpoch: admissionEpoch,
        });
        if (transition.disposition === "rejected") return {};
        committed = true;
        return ownerActive
          ? { workspaceTurnQueue: transition.state }
          : {
              runtimeBySessionKey: {
                ...state.runtimeBySessionKey,
                [sessionKey]: { ...ownerRuntime, workspaceTurnQueue: transition.state },
              },
            };
      });
      if (!committed) {
        logStoreEvent("workspace_instruction_admitted_restore_pending", {
          sessionKey,
          sessionEpoch: admissionEpoch,
          clientSubmissionId,
          receiptId: admittedReceipt.receiptId,
          turnId: admittedReceipt.turnId,
          queuePosition,
          durability,
        });
        // Persistence is the admission commit point. The durable `persisting`
        // entry is intentionally reconciled to `queued` on the next exact
        // Session restore, so a UI owner switch must not tell the caller to
        // resend and create a second Turn.
        return {
          accepted: true,
          receipt: admittedReceipt,
          disposition: "admitted",
          durability,
          queuePosition,
        } as const;
      }
      logStoreEvent("workspace_instruction_admitted", {
        sessionKey,
        sessionEpoch: admissionEpoch,
        clientSubmissionId,
        receiptId: admittedReceipt.receiptId,
        turnId: admittedReceipt.turnId,
        queuePosition,
        durability,
      });
      scheduleRuntimeTask(() => {
        get().dispatchNextWorkspaceInstruction(sessionKey);
      });
      return {
        accepted: true,
        receipt: admittedReceipt,
        disposition: "admitted",
        durability,
        queuePosition,
      } as const;
    });
    workspaceInstructionAdmissionsByIdentity.set(admissionIdentityKey, admissionPromise);
    const clearAdmissionIdentity = () => {
      if (workspaceInstructionAdmissionsByIdentity.get(admissionIdentityKey) === admissionPromise) {
        workspaceInstructionAdmissionsByIdentity.delete(admissionIdentityKey);
      }
    };
    // Observe both outcomes directly. `finally()` would create an unobserved
    // derived rejection if an unexpected admission bug escaped the task.
    void admissionPromise.then(clearAdmissionIdentity, clearAdmissionIdentity);
    return admissionPromise;
  },
  dispatchNextWorkspaceInstruction: (expectedSessionKey) => {
    let state = get();
    if (currentSessionIsMember(state)) return false;
    const sessionKey = resolveSessionRuntimeKey(
      resolveSessionWorkspaceKey(state.currentWorkspace),
      state.currentSessionId,
    );
    if (expectedSessionKey && expectedSessionKey !== sessionKey) return false;
    if (!sessionKey) return false;
    let queue = state.workspaceTurnQueue;
    if (!queue || queue.sessionKey !== sessionKey) return false;
    const deferDispatchUntilCancellationSettles = (phase: "before_claim" | "claim_race") => {
      const pendingCancellation = getPendingSessionCancellation(sessionKey);
      if (!pendingCancellation) return false;
      const fencedEntry = queue?.entries[0] || null;
      if (
        workspaceInstructionCancellationRedispatchBySession.get(sessionKey) !==
          pendingCancellation.promise
      ) {
        workspaceInstructionCancellationRedispatchBySession.set(
          sessionKey,
          pendingCancellation.promise,
        );
        void pendingCancellation.promise.then(
          (settlement) => {
            const ownsFence =
              workspaceInstructionCancellationRedispatchBySession.get(sessionKey) ===
                pendingCancellation.promise;
            if (!ownsFence) return;
            workspaceInstructionCancellationRedispatchBySession.delete(sessionKey);
            logStoreEvent("workspace_instruction_cancellation_fence_settled", {
              sessionKey,
              canceledTurnId: settlement.turnId,
              terminalSettled: settlement.terminalSettled,
              queueDisposition: settlement.queueDisposition || null,
              disposition: settlement.disposition,
            });
            if (fencedEntry) {
              const existingFailure = workspaceInstructionCancellationFailureBySession.get(
                sessionKey,
              );
              const exactFailure = !!existingFailure &&
                existingFailure.sessionEpoch === fencedEntry.receipt.sessionEpoch &&
                existingFailure.receiptId === fencedEntry.receipt.receiptId &&
                existingFailure.turnId === fencedEntry.receipt.turnId;
              if (settlement.terminalSettled || settlement.queueDisposition === "discard") {
                if (exactFailure) {
                  workspaceInstructionCancellationFailureBySession.delete(sessionKey);
                }
              } else {
                workspaceInstructionCancellationFailureBySession.set(sessionKey, {
                  sessionEpoch: fencedEntry.receipt.sessionEpoch,
                  receiptId: fencedEntry.receipt.receiptId,
                  turnId: fencedEntry.receipt.turnId,
                  disposition: settlement.disposition,
                });
              }
            }
            if (settlement.terminalSettled || settlement.queueDisposition === "discard") {
              scheduleRuntimeTask(() => get().dispatchNextWorkspaceInstruction(sessionKey));
              return;
            }
            // Reconciliation exhausted without a terminal cancel conclusion.
            // The fence has been released, so retry the dispatcher in an exact
            // fail-closed mode that completes the admitted Turn with a visible
            // error instead of executing it or leaving FIFO silently wedged.
            scheduleRuntimeTask(() => get().dispatchNextWorkspaceInstruction(sessionKey));
          },
          (error) => {
            const ownsFence =
              workspaceInstructionCancellationRedispatchBySession.get(sessionKey) ===
                pendingCancellation.promise;
            if (!ownsFence) return;
            workspaceInstructionCancellationRedispatchBySession.delete(sessionKey);
            if (fencedEntry) {
              workspaceInstructionCancellationFailureBySession.set(sessionKey, {
                sessionEpoch: fencedEntry.receipt.sessionEpoch,
                receiptId: fencedEntry.receipt.receiptId,
                turnId: fencedEntry.receipt.turnId,
                disposition: error instanceof Error ? error.message : String(error),
              });
            }
            logStoreEvent("workspace_instruction_cancellation_fence_retained", {
              sessionKey,
              canceledTurnId: pendingCancellation.turnId,
              error: error instanceof Error ? error.message : String(error),
            });
            scheduleRuntimeTask(() => get().dispatchNextWorkspaceInstruction(sessionKey));
          },
        );
      }
      logStoreEvent("workspace_instruction_dispatch_deferred_for_cancellation", {
        sessionKey,
        canceledTurnId: pendingCancellation.turnId,
        queuedTurnId: queue?.entries[0]?.receipt.turnId || null,
        phase,
      });
      return true;
    };

    const terminalHead = queue.entries[0];
    if (terminalHead?.status === "dispatching" && terminalHead.claim) {
        const inspection = inspectWorkspaceInstructionTerminalProjection({
          entry: terminalHead,
          sessionKey,
          taskFlow: state.taskFlow,
          conversationTurns: state.conversationTurns,
          runtimeEvents: state.runtimeEvents,
        });
        const sourceStarts = state.runtimeEvents.filter(
          (event): event is Extract<MainThreadEvent, { type: "run.started" }> =>
            event.type === "run.started" &&
            event.threadId === sessionKey &&
            event.turnId === terminalHead.receipt.turnId,
        );
        const openSourceStarts = sourceStarts.filter((start) =>
          !state.runtimeEvents.some((event) =>
            (event.type === "run.completed" || event.type === "run.aborted") &&
            event.threadId === sessionKey &&
            event.turnId === terminalHead.receipt.turnId &&
            event.runId === start.runId
          )
        );
        const sourceHasTerminalBoundary = inspection.terminals.length > 0 ||
          isConversationTurnRuntimeClosed(inspection.owner?.turn.runtimeOutcome);
        // Cancellation owns the terminal transaction through intake and its
        // resumed dispatch. No re-entrant drain may classify the still-open
        // claim as stale before that transaction settles.
        if (!sourceHasTerminalBoundary &&
          deferDispatchUntilCancellationSettles("before_claim")) return false;
        if (!sourceHasTerminalBoundary && isSubmitWorkspacePreflightLive(state)) {
          return false;
        }
        const liveMarkerRunId = getHarnessActionRunId(state.harnessRunMarker);
        const liveMarkerParentRunId = state.harnessRunMarker?.activeParentRunId ||
          state.harnessRunMarker?.parentRunId ||
          null;
        const exactLiveMarkerStarts = liveMarkerRunId
          ? sourceStarts.filter((start) =>
              start.runId === liveMarkerRunId &&
              start.parentRunId === liveMarkerParentRunId
            )
          : [];
        const allLiveMarkerStarts = liveMarkerRunId
          ? sourceStarts.filter((start) => start.runId === liveMarkerRunId)
          : [];
        const markerProvesRuntimeOwner = !!state.harnessRunMarker &&
          state.harnessRunMarker.sessionKey === sessionKey &&
          state.harnessRunMarker.turnId === terminalHead.receipt.turnId &&
          (state.harnessRunMarker.status === "running" ||
            state.harnessRunMarker.status === "paused") &&
          !!liveMarkerRunId &&
          exactLiveMarkerStarts.length === 1 &&
          allLiveMarkerStarts.length === 1 &&
          openSourceStarts.some((start) => start === exactLiveMarkerStarts[0]);
        const activeGenerationProvesRuntimeOwner =
          state.currentTurnId === terminalHead.receipt.turnId &&
          (state.isGenerating ||
            state.agentStatus === "running" ||
            state.agentStatus === "pending_review") &&
          openSourceStarts.length === 1 &&
          sourceStarts.filter(
            (start) => start.runId === openSourceStarts[0].runId,
          ).length === 1;
        const exactRuntimeIsActive = !!inspection.owner &&
          !sourceHasTerminalBoundary &&
          (markerProvesRuntimeOwner || activeGenerationProvesRuntimeOwner);
        const exactRuntimeIsStarting = !!inspection.owner &&
          !sourceHasTerminalBoundary &&
          sourceStarts.length === 0 &&
          state.currentTurnId === terminalHead.receipt.turnId &&
          (state.isGenerating || state.agentStatus === "running");
        if (exactRuntimeIsStarting) {
          const claimId = terminalHead.claim.claimId;
          const graceState = workspaceInstructionStartingGraceByClaim.get(claimId);
          const claimAgeMs = Math.max(0, Date.now() - terminalHead.claim.claimedAt);
          if (claimAgeMs <= WORKSPACE_INSTRUCTION_START_GRACE_MS && !graceState) {
            // A synchronous re-entrant dispatch can observe the adopted Turn
            // immediately before run.started. Give that handoff exactly one
            // next-paint retry; a second observation fails closed below.
            workspaceInstructionStartingGraceByClaim.set(claimId, "scheduled");
            const retryStartingClaim = () => {
              if (workspaceInstructionStartingGraceByClaim.get(claimId) !== "scheduled") {
                return;
              }
              workspaceInstructionStartingGraceByClaim.set(claimId, "consumed");
              const timeoutId = workspaceInstructionStartingGraceTimeoutByClaim.get(claimId);
              if (timeoutId !== undefined) clearTimeout(timeoutId);
              workspaceInstructionStartingGraceTimeoutByClaim.delete(claimId);
              try {
                if (isSessionRuntimeActive(get(), sessionKey)) {
                  get().dispatchNextWorkspaceInstruction(sessionKey);
                }
              } finally {
                if (workspaceInstructionStartingGraceByClaim.get(claimId) === "consumed") {
                  clearWorkspaceInstructionStartingGrace(claimId);
                }
              }
            };
            workspaceInstructionStartingGraceTimeoutByClaim.set(
              claimId,
              setTimeout(retryStartingClaim, WORKSPACE_INSTRUCTION_START_GRACE_MS),
            );
            scheduleRuntimeTask(retryStartingClaim);
            return false;
          }
          if (graceState === "scheduled") return false;
          clearWorkspaceInstructionStartingGrace(claimId);
        } else {
          clearWorkspaceInstructionStartingGrace(terminalHead.claim.claimId);
        }
        const at = Date.now();
        const exactOwner = {
          sessionKey: queue.sessionKey,
          sessionEpoch: queue.sessionEpoch,
          turnId: terminalHead.receipt.turnId,
          receiptId: terminalHead.receipt.receiptId,
          clientSubmissionId: terminalHead.instruction.clientSubmissionId,
          instructionEnvelopeIdentity: workspaceInstructionEnvelopeIdentity(terminalHead),
        };
        const transition = exactRuntimeIsActive
          ? reduceWorkspaceTurnQueue(queue, {
              type: "ack",
              expectedVersion: queue.version,
              at,
              claimId: terminalHead.claim.claimId,
              sessionKey: queue.sessionKey,
              sessionEpoch: queue.sessionEpoch,
              turnOwner: exactOwner,
            })
          : reduceWorkspaceTurnQueue(queue, {
              type: "remove",
              expectedVersion: queue.version,
              at,
              claimId: terminalHead.claim.claimId,
              sessionKey: queue.sessionKey,
              sessionEpoch: queue.sessionEpoch,
              terminalOwner: exactOwner,
            });
        if (transition.disposition === "applied") {
          if (exactRuntimeIsActive) {
            set({ workspaceTurnQueue: transition.state });
          } else {
            const useChinese = /[^\x00-\x7F]/.test(
              terminalHead.instruction.payload.text,
            );
            const conclusion = concludeLiveWorkspaceInstructionEntry({
              entry: terminalHead,
              sessionKey,
              taskFlow: state.taskFlow,
              conversationTurns: state.conversationTurns,
              runtimeEvents: state.runtimeEvents,
              resultKind: "error",
              summary: useChinese
                ? "MAIN 无法证明这个遗留调度声明仍由精确执行器持有。为避免重复执行，已保留无关历史，并用可见错误结论收口。"
                : "MAIN could not prove that this stale dispatch claim was still owned by its exact executor. To prevent duplicate execution, unrelated history was preserved and a visible error conclusion was recorded.",
              timestampMs: at,
              forceRecovery: !inspection.owner,
              recoveryReason: inspection.owner
                ? "workspace_instruction_stale_claim_unverified"
                : "workspace_instruction_stale_claim_owner_conflict",
              language: useChinese ? "zh" : "en",
            }, queue);
            const staleExactTurnOwnsControlPlane = !!inspection.owner &&
              state.currentTurnId === terminalHead.receipt.turnId;
            const staleActionOwnsControlPlane =
              state.activeActionRequest?.sessionKey === sessionKey &&
              state.activeActionRequest.turnId === terminalHead.receipt.turnId;
            const staleDecisionOwnsControlPlane =
              state.pendingRunDecision?.turnId === terminalHead.receipt.turnId;
            if (staleExactTurnOwnsControlPlane) {
              state.abortController?.abort();
            }
            set({
              workspaceTurnQueue: transition.state,
              taskFlow: conclusion.taskFlow,
              conversationTurns: conclusion.conversationTurns,
              runtimeEvents: conclusion.runtimeEvents,
              transcriptLoadedTurns: Math.max(
                state.transcriptLoadedTurns,
                conclusion.conversationTurns.length,
              ),
              transcriptTotalTurns: Math.max(
                state.transcriptTotalTurns,
                conclusion.conversationTurns.length,
              ),
              ...(staleExactTurnOwnsControlPlane
                ? {
                    currentTurnId: null,
                    currentTurnState: createDefaultCurrentTurnState(),
                    isGenerating: false,
                    agentStatus: "idle" as const,
                    abortController: null,
                    harnessRunMarker:
                      state.harnessRunMarker?.sessionKey === sessionKey &&
                        state.harnessRunMarker.turnId === terminalHead.receipt.turnId
                        ? null
                        : state.harnessRunMarker,
                    activeActionRequest:
                      staleActionOwnsControlPlane
                        ? null
                        : state.activeActionRequest,
                    pendingReviewResolve: staleActionOwnsControlPlane
                      ? null
                      : state.pendingReviewResolve,
                    pendingReviewTaskId: staleActionOwnsControlPlane
                      ? null
                      : state.pendingReviewTaskId,
                    pendingToolCall: staleActionOwnsControlPlane
                      ? null
                      : state.pendingToolCall,
                    pendingRunDecision: staleDecisionOwnsControlPlane
                      ? null
                      : state.pendingRunDecision,
                    pendingRunDecisionResolver: staleDecisionOwnsControlPlane
                      ? null
                      : state.pendingRunDecisionResolver,
                    normalizedStreamState: defaultNormalizedStreamState,
                  }
                : {}),
            });
          }
          get().saveCurrentRuntimeToSession();
          queue = transition.state;
          state = get();
        }
    }

    const head = queue.entries[0];
    if (!head || head.status !== "queued" || pendingQueueActions.has(sessionKey)) return false;
    // A cancel transaction owns the Session until its terminal projection is
    // durable. Keep the exact FIFO head queued; it must never become a second
    // owner or fall back to the legacy latest-wins message slot.
    if (deferDispatchUntilCancellationSettles("before_claim")) return false;
    const review = state.activeActionRequest;
    if (review?.kind === "plan_review" && isCurrentPlanReview(state, review) && hasQueuedPlanReviewRevision(state, review)) {
      if (state.closeTurnAsCanceled(review.turnId, {
        reason: "plan_revision_requested",
        message: state.config.language === "en"
          ? "Review closed. The plan was kept for the requested revision."
          : "已结束此版审批，保留原计划供修订。",
      })) deferDispatchUntilCancellationSettles("before_claim");
      return false;
    }
    const candidateCancellationFailure =
      workspaceInstructionCancellationFailureBySession.get(sessionKey) || null;
    const cancellationFailure =
      candidateCancellationFailure &&
      candidateCancellationFailure.sessionEpoch === queue.sessionEpoch &&
      candidateCancellationFailure.receiptId === head.receipt.receiptId &&
      candidateCancellationFailure.turnId === head.receipt.turnId
        ? candidateCancellationFailure
        : null;
    if (candidateCancellationFailure && !cancellationFailure) {
      workspaceInstructionCancellationFailureBySession.delete(sessionKey);
    }
    const projection = reconcileWorkspaceInstructionProjection({
      entry: head,
      taskFlow: state.taskFlow,
      conversationTurns: state.conversationTurns,
      userContextItems: buildWorkspaceInstructionUserContext({
        contextMentions: head.instruction.payload.contextMentions
          ? [...head.instruction.payload.contextMentions]
          : [],
        attachedFiles: head.instruction.payload.attachedFiles
          ? head.instruction.payload.attachedFiles.map((file) => ({ ...file }))
          : [],
        knowledgeReferences: head.instruction.payload.knowledgeReferences || [],
        images: head.instruction.payload.images
          ? [...head.instruction.payload.images]
          : [],
        workspace: resolveSessionWorkspaceKey(state.currentWorkspace),
        language: state.config.language === "en" ? "en" : "zh",
      }),
      language: state.config.language === "en" ? "en" : "zh",
    });
    const projectionConflictReason = projection.disposition === "conflict"
      ? projection.reason
      : null;
    if (projection.disposition === "ready" && projection.changed) {
      syncTaskIdCounterFromBlocks(projection.taskFlow);
      set({
        taskFlow: projection.taskFlow,
        conversationTurns: projection.conversationTurns,
        transcriptLoadedTurns: Math.max(
          state.transcriptLoadedTurns,
          projection.conversationTurns.length,
        ),
        transcriptTotalTurns: Math.max(
          state.transcriptTotalTurns,
          projection.conversationTurns.length,
        ),
      });
      state = get();
      logStoreEvent("workspace_instruction_projection_rebuilt", {
        sessionKey,
        sessionEpoch: queue.sessionEpoch,
        receiptId: head.receipt.receiptId,
        turnId: head.receipt.turnId,
        userBlockId: head.receipt.userBlockId,
      });
    } else if (projectionConflictReason) {
      logStoreEvent("workspace_instruction_projection_conflict", {
        sessionKey,
        sessionEpoch: queue.sessionEpoch,
        receiptId: head.receipt.receiptId,
        turnId: head.receipt.turnId,
        userBlockId: head.receipt.userBlockId,
        reason: projectionConflictReason,
      });
    }
    const admittedUserBlock = projection.disposition === "ready"
      ? projection.userBlock
      : null;

    const hints = head.instruction.payload.dispatchHints || {};
    const sourcePlanDraft = hints.sourcePlanDraft === undefined ? undefined : resolvePlanDraftContinuationSource(state, hints.sourcePlanDraft)?.record;
    const sourcePlanDraftInvalid = hints.sourcePlanDraft !== undefined && !sourcePlanDraft;
    if (sourcePlanDraftInvalid) logStoreEvent("plan_draft_continuation_rejected", { sessionKey, turnId: head.receipt.turnId, reason: "source_owner_or_receipt_changed" });
    const requestedWorkPlan = hints.approvedPlanContinuation as unknown as ApprovedWorkPlanContinuationReference | undefined;
    const workPlanSource = requestedWorkPlan === undefined ? null : resolveApprovedWorkPlanContinuation(state, requestedWorkPlan);
    const approvedPlanContinuation = workPlanSource ? {
      ...workPlanSource.reference, ...(requestedWorkPlan?.revise === true ? { revise: true as const } : {}),
    } : undefined;
    const workPlanContinuationInvalid = requestedWorkPlan !== undefined && !approvedPlanContinuation;
    const pendingReviewActionDecision = state.agentStatus === "pending_review"
      ? resolveWorkspaceInstructionActionDecision({
          sessionKey,
          taskFlow: state.taskFlow,
          hints,
          activeActionRequest: state.activeActionRequest,
        })
      : { actionDecision: null, reason: "not_requested" as const };
    if (shouldDeferWorkspaceInstructionDispatchForActiveOwner({
      isGenerating: state.isGenerating,
      agentStatus: state.agentStatus,
      hasPendingActionRequest: state.activeActionRequest?.status === "pending",
      hasExactPendingReviewActionDecision:
        pendingReviewActionDecision.actionDecision !== null,
      cancellationFenceFailed: !!cancellationFailure,
    })) {
      return false;
    }

    const claimId = createWorkspaceRuntimeIdentity("workspace-claim");
    const claimed = reduceWorkspaceTurnQueue(queue, {
      type: "claim",
      expectedVersion: queue.version,
      at: Date.now(),
      claimId,
      sessionKey: queue.sessionKey,
      sessionEpoch: queue.sessionEpoch,
    });
    if (claimed.disposition !== "applied" || !claimed.entry?.claim) return false;
    set({ workspaceTurnQueue: claimed.state });
    const exactClaim: WorkspaceInstructionDispatchClaim = {
      claimId,
      receiptId: head.receipt.receiptId,
      clientSubmissionId: head.instruction.clientSubmissionId,
      sessionKey: queue.sessionKey,
      sessionEpoch: queue.sessionEpoch,
      turnId: head.receipt.turnId,
      admittedUserBlockId: head.receipt.userBlockId,
      instructionEnvelopeIdentity: workspaceInstructionEnvelopeIdentity(head),
    };
    const hintedIntent = normalizeWorkspaceInstructionIntentHint(
      hints.resolvedIntent,
    ) || undefined;
    const hintedRuntimeIntent = normalizeWorkspaceInstructionIntentHint(
      hints.runtimeIntentOverride,
    ) || undefined;
    const hintedSubagentPreference = typeof hints.subagentPreference === "string"
      ? normalizeSubagentDelegationPreference(hints.subagentPreference)
      : undefined;
    const executionConsentDecision = resolveWorkspaceInstructionExecutionConsent({
      sessionKey,
      taskFlow: state.taskFlow,
      hints,
      activeActionRequest: state.activeActionRequest,
    });
    const hintedReplyRequestId =
      hints.replyOptionRequestIdentity &&
      typeof hints.replyOptionRequestIdentity === "object" &&
      !Array.isArray(hints.replyOptionRequestIdentity)
        ? (hints.replyOptionRequestIdentity as WorkspaceJsonObject).requestId
        : null;
    if (hints.executionConsentGranted === true && !executionConsentDecision.granted) {
      logStoreEvent("workspace_instruction_execution_consent_rejected", {
        sessionKey,
        turnId: head.receipt.turnId,
        receiptId: head.receipt.receiptId,
        reason: executionConsentDecision.reason,
        requestId: typeof hintedReplyRequestId === "string" ? hintedReplyRequestId : null,
      });
    }

    let pendingReviewActionApplied = false;
    if (
      !projectionConflictReason &&
      !cancellationFailure &&
      pendingReviewActionDecision.actionDecision
    ) {
      const current = get();
      const identity = pendingReviewActionDecision.identity;
      const pendingResolver = current.pendingReviewResolve;
      if (pendingResolver) {
        try {
          pendingResolver({
            action: pendingReviewActionDecision.actionDecision === "approve"
              ? "accept"
              : "reject",
          });
        } catch (error) {
          logStoreEvent("workspace_instruction_pending_review_resolver_error", {
            sessionKey,
            sourceTurnId: identity.turnId,
            requestId: identity.requestId,
            actionDecision: pendingReviewActionDecision.actionDecision,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        const selectedText = typeof hints.selectedReplyOptionText === "string"
          ? hints.selectedReplyOptionText
          : head.instruction.payload.text;
        const baseState = pendingReviewActionDecision.actionDecision === "reject"
          ? (() => {
              current.abortController?.abort();
              return projectCanceledTurn({
                state: current,
                sessionKey,
                turnId: identity.turnId,
                runId: identity.runId,
                parentRunId: identity.parentRunId,
                reason: "operation_cancelled",
                message: current.config.language === "en"
                  ? "The proposed operation was rejected; the previous turn is now closed."
                  : "用户已拒绝拟议操作，旧回合已完成收口。",
                nextTaskId: () => get()._nextTaskId(),
                nowMs: Date.now(),
              });
            })()
          : { state: current, disposition: "committed" as const };
        const archived = archiveReplyOptionBlocksForChoice(
          baseState.state.taskFlow,
          identity.turnId,
          selectedText,
          identity,
        );
        if (baseState.disposition !== "ownership_lost") {
          const actionDecision = pendingReviewActionDecision.actionDecision;
          set({
            ...baseState.state,
            taskFlow: archived.taskFlow,
            activeActionRequest: null,
            pendingReviewResolve: null,
            pendingReviewTaskId: null,
            pendingToolCall: null,
            agentStatus: actionDecision === "approve" ? "running" : "idle",
            isGenerating: actionDecision === "approve",
            ...(actionDecision === "reject" ? { abortController: null } : {}),
            conversationTurns: baseState.state.conversationTurns.map((turn) =>
              turn.id === identity.turnId && turn.pendingOperationProposal
                ? {
                    ...turn,
                    pendingOperationProposal: {
                      ...turn.pendingOperationProposal,
                      approvalStatus: actionDecision === "approve"
                        ? "approved" as const
                        : "cancelled" as const,
                      ...(actionDecision === "approve" ? { approvedAt: Date.now() } : {}),
                    },
                  }
                : turn
            ),
          });
          pendingReviewActionApplied = true;
          logStoreEvent("workspace_instruction_pending_review_action_applied", {
            sessionKey,
            sourceTurnId: identity.turnId,
            admittedTurnId: head.receipt.turnId,
            requestId: identity.requestId,
            actionDecision,
          });
        }
      }
    }

    const sender = hints.remoteWeb === true
      ? bindWorkspaceSession(sessionKey, queue.sessionEpoch,
        typeof hints.remoteModelId === "string" ? hints.remoteModelId : undefined)
      : get();
    const started = !sender || projectionConflictReason || cancellationFailure || sourcePlanDraftInvalid || workPlanContinuationInvalid
      ? false
      : pendingReviewActionDecision.actionDecision
        ? pendingReviewActionApplied
      : sender.sendMessage(
      head.instruction.payload.text,
      head.instruction.payload.images ? [...head.instruction.payload.images] : undefined,
      {
        contextMentionsSnapshot: head.instruction.payload.contextMentions
          ? [...head.instruction.payload.contextMentions]
          : [],
        attachedFilesSnapshot: head.instruction.payload.attachedFiles
          ? head.instruction.payload.attachedFiles.map((file) => ({ ...file }))
          : [],
        knowledgeReferencesSnapshot: (head.instruction.payload.knowledgeReferences || []).map(reference => ({ ...reference })),
        submissionOriginSessionKey: sessionKey,
        ...(head.instruction.source === "composer" && hints.fromHistory === true ? { fromHistory: true as const } : {}),
        ...(hints.planPurpose === "rules" || hints.planPurpose === "plan" ? { planPurpose: hints.planPurpose } : {}),
        ...(isPlanInterviewMode(hints.planInterviewMode) ? { planInterviewMode: hints.planInterviewMode } : {}),
        ...(sourcePlanDraft ? { sourcePlanDraft } : {}),
        ...(approvedPlanContinuation ? { approvedPlanContinuation } : {}),
        turnIdOverride: head.receipt.turnId,
        adoptExistingTurn: true,
        admittedUserBlockId: admittedUserBlock!.id,
        workspaceInstructionClaim: exactClaim,
        ...(hints.remoteWeb === true ? { remoteWebSubmission: true } : {}),
        ...(head.instruction.source === "managed_session" ||
            activeCollaboration(state, head.receipt.turnId)?.previousTurnId ? {
          suppressFullAccess: true as const,
          managedLimits: {
            restrictions: normalizeTurnCapabilityRestrictions(hints.inheritedRestrictions),
            approvalRequired: normalizeTurnApprovalCapabilities(hints.inheritedApprovals),
          },
        } : {}),
        skipAutoPlanHydration: true,
        ...(hintedIntent ? { resolvedIntent: hintedIntent } : {}),
        ...(normalizeWorkspaceInstructionIntentHint(hints.explicitIntent)
          ? { explicitIntent: normalizeWorkspaceInstructionIntentHint(hints.explicitIntent)! }
          : {}),
        ...(hintedRuntimeIntent ? { runtimeIntentOverride: hintedRuntimeIntent } : {}),
        ...(hintedSubagentPreference !== undefined
          ? { subagentPreferenceOverride: hintedSubagentPreference }
          : {}),
        ...(hintedIntent || hints.skipIntentResolution === true
          ? { skipIntentResolution: true }
          : {}),
        ...(typeof hints.turnTitle === "string" ? { turnTitle: hints.turnTitle } : {}),
        ...(typeof hints.intentSummary === "string" ? { intentSummary: hints.intentSummary } : {}),
        ...(executionConsentDecision.granted ? { executionConsentGranted: true } : {}),
        ...(typeof hints.replyOptionSourceTurnId === "string"
          ? { replyOptionSourceTurnId: hints.replyOptionSourceTurnId }
          : {}),
        ...(typeof hints.selectedReplyOptionText === "string"
          ? { selectedReplyOptionText: hints.selectedReplyOptionText }
          : {}),
        ...(hints.replyOptionRequestIdentity && typeof hints.replyOptionRequestIdentity === "object" && !Array.isArray(hints.replyOptionRequestIdentity)
          ? { replyOptionRequestIdentity: hints.replyOptionRequestIdentity as unknown as UserChoiceResolutionIdentity }
          : {}),
        ...(hints.replyOptionIsCustom === true ? { replyOptionIsCustom: true } : {}),
        ...(typeof hints.parentRunIdOverride === "string"
          ? { parentRunIdOverride: hints.parentRunIdOverride }
          : {}),
        ...(typeof hints.parentPlanTurnId === "string"
          ? { parentPlanTurnId: hints.parentPlanTurnId }
          : {}),
        ...(hints.preservePlanState === true ? { preservePlanState: true } : {}),

      },
    );

    const completeAdmittedTurn = (
      resultKind: WorkspaceInstructionTerminalResultKind,
      summary: string,
    ) => {
      let completed = false;
      set((current) => {
        const activeQueue = current.workspaceTurnQueue;
        const activeHead = activeQueue?.entries[0];
        if (
          !activeQueue ||
          activeHead?.status !== "dispatching" ||
          activeHead.claim?.claimId !== claimId ||
          activeHead.receipt.receiptId !== head.receipt.receiptId ||
          activeHead.receipt.turnId !== head.receipt.turnId ||
          activeHead.receipt.userBlockId !== head.receipt.userBlockId ||
          activeHead.instruction.clientSubmissionId !==
            head.instruction.clientSubmissionId ||
          workspaceInstructionEnvelopeIdentity(activeHead) !==
            exactClaim.instructionEnvelopeIdentity ||
          activeQueue.sessionKey !== head.receipt.sessionKey ||
          activeQueue.sessionEpoch !== head.receipt.sessionEpoch
        ) return {};
        const timestampMs = Date.now();
        const removed = reduceWorkspaceTurnQueue(activeQueue, {
          type: "remove",
          expectedVersion: activeQueue.version,
          at: timestampMs,
          claimId,
          sessionKey: activeQueue.sessionKey,
          sessionEpoch: activeQueue.sessionEpoch,
          terminalOwner: {
            sessionKey: activeQueue.sessionKey,
            sessionEpoch: activeQueue.sessionEpoch,
            turnId: head.receipt.turnId,
            receiptId: head.receipt.receiptId,
            clientSubmissionId: head.instruction.clientSubmissionId,
            instructionEnvelopeIdentity: exactClaim.instructionEnvelopeIdentity,
          },
        });
        if (removed.disposition !== "applied") return {};
        completed = true;
        const conclusion = concludeLiveWorkspaceInstructionEntry({
          entry: activeHead,
          sessionKey,
          taskFlow: current.taskFlow,
          conversationTurns: current.conversationTurns,
          runtimeEvents: current.runtimeEvents,
          resultKind,
          summary,
          timestampMs,
          forceRecovery: !!projectionConflictReason,
          recoveryReason: projectionConflictReason,
          language: current.config.language === "en" ? "en" : "zh",
        }, activeQueue);
        return {
          workspaceTurnQueue: removed.state,
          taskFlow: conclusion.taskFlow,
          runtimeEvents: conclusion.runtimeEvents,
          conversationTurns: conclusion.conversationTurns,
          transcriptLoadedTurns: Math.max(
            current.transcriptLoadedTurns,
            conclusion.conversationTurns.length,
          ),
          transcriptTotalTurns: Math.max(
            current.transcriptTotalTurns,
            conclusion.conversationTurns.length,
          ),
        };
      });
      if (completed) {
        get().saveCurrentRuntimeToSession();
        scheduleRuntimeTask(() => get().dispatchNextWorkspaceInstruction(sessionKey));
      }
      return completed;
    };

    const acknowledgeAdmittedTurn = () => {
      let acknowledged = false;
      set((current) => {
        const acknowledgedQueue = acknowledgeWorkspaceInstructionClaim(current, exactClaim);
        if (!acknowledgedQueue) return {};
        acknowledged = true;
        return { workspaceTurnQueue: acknowledgedQueue };
      });
      if (acknowledged) {
        get().saveCurrentRuntimeToSession();
        scheduleRuntimeTask(() => get().dispatchNextWorkspaceInstruction(sessionKey));
      }
      return acknowledged;
    };

    const releaseAdmittedTurnClaim = () => {
      let releasedClaim = false;
      set((current) => {
        const activeQueue = current.workspaceTurnQueue;
        const activeHead = activeQueue?.entries[0];
        if (
          !activeQueue ||
          activeHead?.status !== "dispatching" ||
          activeHead.claim?.claimId !== claimId ||
          activeHead.receipt.receiptId !== head.receipt.receiptId ||
          workspaceInstructionEnvelopeIdentity(activeHead) !==
            exactClaim.instructionEnvelopeIdentity
        ) return {};
        const released = reduceWorkspaceTurnQueue(activeQueue, {
          type: "release",
          expectedVersion: activeQueue.version,
          at: Date.now(),
          claimId,
          sessionKey: activeQueue.sessionKey,
          sessionEpoch: activeQueue.sessionEpoch,
        });
        if (released.disposition !== "applied") return {};
        releasedClaim = true;
        return { workspaceTurnQueue: released.state };
      });
      return releasedClaim;
    };

    const latest = get();
    if (!started) {
      if (getPendingSessionCancellation(sessionKey)) {
        releaseAdmittedTurnClaim();
        deferDispatchUntilCancellationSettles("claim_race");
        return false;
      }
      if (cancellationFailure) {
        const summary = latest.config.language === "en"
          ? "MAIN could not verify the preceding cancellation terminal state, so this admitted workspace Turn was not executed and was closed with a visible error. Retry creates a new Turn after the Session is reconciled."
          : "MAIN 无法确认前一回合的取消终态，因此未执行这条已接纳的工作区指令，并已用可见错误结论收口；Session 完成协调后，重试会创建新回合。";
        logStoreEvent("workspace_instruction_cancellation_fence_failed_closed", {
          sessionKey,
          turnId: head.receipt.turnId,
          receiptId: head.receipt.receiptId,
          disposition: cancellationFailure.disposition,
        });
        if (completeAdmittedTurn("error", summary)) {
          if (
            workspaceInstructionCancellationFailureBySession.get(sessionKey) ===
              cancellationFailure
          ) {
            workspaceInstructionCancellationFailureBySession.delete(sessionKey);
          }
          return true;
        }
        releaseAdmittedTurnClaim();
        return false;
      }
      const busyRace = latest.isGenerating ||
        latest.agentStatus === "running" ||
        latest.agentStatus === "pending_review";
      if (!busyRace) {
        const summary = projectionConflictReason
          ? latest.config.language === "en"
            ? "MAIN found an ownership conflict while restoring this admitted workspace Turn. It was closed with a visible error without adopting unrelated history."
            : "MAIN 在恢复这条已接纳的工作区回合时发现所有权冲突；已在不采用无关历史记录的前提下，以可见错误结论收口。"
          : latest.config.language === "en"
            ? "MAIN could not start this admitted workspace instruction. The turn was closed with an error; retrying creates a new Turn."
            : "MAIN 无法启动这条已接纳的工作区指令；本回合已按错误结论收口，重试会创建新的回合。";
        if (completeAdmittedTurn("error", summary)) return true;
      }
      releaseAdmittedTurnClaim();
      return false;
    }
    const postDispatch = get();
    const postDispatchInspection = inspectWorkspaceInstructionTerminalProjection({
      entry: head,
      sessionKey,
      taskFlow: postDispatch.taskFlow,
      conversationTurns: postDispatch.conversationTurns,
      runtimeEvents: postDispatch.runtimeEvents,
    });
    const adoptedTurnOwnsRuntime = !!postDispatchInspection.owner && (
      postDispatch.currentTurnId === head.receipt.turnId ||
      (
        postDispatch.harnessRunMarker?.sessionKey === sessionKey &&
        postDispatch.harnessRunMarker.turnId === head.receipt.turnId
      )
    );
    const admittedTurnAlreadyTerminal = postDispatchInspection.terminals.length > 0 ||
      isConversationTurnRuntimeClosed(
        postDispatchInspection.owner?.turn.runtimeOutcome,
    );
    if (admittedTurnAlreadyTerminal) {
      const closedOutcome = postDispatchInspection.owner?.turn.runtimeOutcome;
      const completedOutcome = closedOutcome?.status === "completed" ? closedOutcome : null;
      const outcomeResultKind: WorkspaceInstructionTerminalResultKind =
        closedOutcome?.status === "aborted"
          ? "canceled"
          : completedOutcome?.resultKind || "success";
      const durableResultKind = postDispatchInspection.terminals.length === 1
        ? postDispatchInspection.terminals[0].resultKind || outcomeResultKind
        : outcomeResultKind;
      const terminalSummary = String(
        postDispatchInspection.owner?.turn.summary || "",
      ).trim() || (
        postDispatch.config.language === "en"
          ? "The admitted workspace Turn reached its terminal conclusion."
          : "已接纳的工作区回合已得出最终结论。"
      );
      completeAdmittedTurn(durableResultKind, terminalSummary);
      return true;
    }
    if (isWorkspaceInstructionDispatchClaimCurrent(postDispatch.workspaceTurnQueue, {
      adoptExistingTurn: true,
      workspaceInstructionClaim: exactClaim,
      turnIdOverride: head.receipt.turnId,
      admittedUserBlockId: head.receipt.userBlockId,
    }) && isSubmitWorkspacePreflightLive(postDispatch)) {
      return true;
    }
    if (adoptedTurnOwnsRuntime) {
      acknowledgeAdmittedTurn();
      return true;
    }
    const summary = postDispatchInspection.owner
      ? postDispatch.config.language === "en"
        ? "The instruction was accepted and applied to the active workflow. Any resulting execution continues in its owning Turn."
        : "该指令已接纳并应用到当前工作流；由它触发的后续执行将在所属回合中继续。"
      : postDispatch.config.language === "en"
      ? "The execution adapter lost the exact admitted Turn owner. Unrelated history was preserved and a recovery Turn recorded the visible error."
      : "执行适配器失去了已接纳回合的精确所有权；无关历史保持不变，并由恢复回合记录可见错误。";
    completeAdmittedTurn(postDispatchInspection.owner ? "success" : "error", summary);
    return true;
  },
  resolveReview: (action) => {
    const state = get();
    if (state.pendingReviewResolve) {
      if (action === "accept") {
        get().allowToolAction(state.pendingReviewTaskId!);
      } else {
        get().rejectToolAction(state.pendingReviewTaskId!);
      }
    }
  },
  approvePendingReviewOnce: (identity) => {
    const state = get();
    const taskId = identity?.taskId ?? state.pendingReviewTaskId;
    if (taskId != null) {
      get().allowToolAction(taskId, identity);
    }
  },
  approvePendingReviewForSession: (identity) => {
    const state = get();
    const taskId = identity?.taskId ?? state.pendingReviewTaskId;
    if (taskId == null) return;
    if (
      isToolPermissionActionRequest(state.activeActionRequest) &&
      requiresPerCallToolPermissionApproval(state.activeActionRequest.risk, state.activeActionRequest.approvalRequiredCapability)
    ) {
      logStoreEvent("tool_permission_session_approval_blocked", {
        taskId,
        toolName: state.activeActionRequest.toolName,
        risk: state.activeActionRequest.risk || "unknown",
      });
      return;
    }
    if (!isPendingToolPermissionResolutionCurrent(state, taskId, identity, "approve_session")) {
      invalidateStalePendingPlanToolPermission({
        state,
        action: "approve_session",
        applyPatch: (patch) => set(patch),
      });
      return;
    }
    const pendingLocalFileReadPath = normalizeLocalFileReadPath(state.pendingToolCall?.localFileReadPath);
    const pendingShellDecision = state.pendingToolCall?.shellPermissionDecision || null;
    const shellRules = suggestedShellPermissionRules(pendingShellDecision);
    set((s) => ({
      autoApproveTools: true,
      autoApproveToolScopes: buildSessionAutoApproveScopes(true),
      approvedLocalFileReadPaths:
        pendingLocalFileReadPath && !isLocalFileReadApproved(pendingLocalFileReadPath, s.approvedLocalFileReadPaths)
          ? [...s.approvedLocalFileReadPaths, pendingLocalFileReadPath]
          : s.approvedLocalFileReadPaths,
      approvedShellPermissionRules: [
        ...s.approvedShellPermissionRules,
        ...shellRules.filter((rule) => !s.approvedShellPermissionRules.includes(rule)),
      ],
    }));
    logStoreEvent("auto_review_enabled_pending_review_approved", {
      taskId,
      toolName: state.pendingToolCall?.name || null,
      localFileRead: !!pendingLocalFileReadPath,
      shellRules: shellRules.length,
    });
    get().allowToolAction(taskId, identity);
  },

  /**
   * Called when user clicks "Allow & Run" on an Action Card.
   * Resolves the review gate and lets the orchestrator execute the tool once.
   */
  allowToolAction: (taskId: number, identity) => {
    const state = get();
    if (!isPendingToolPermissionResolutionCurrent(state, taskId, identity, "approve_once")) {
      invalidateStalePendingPlanToolPermission({
        state,
        action: "approve_once",
        applyPatch: (patch) => set(patch),
      });
      return;
    }

    const resolve = state.pendingReviewResolve;
    if (!resolve) return;
    const request = state.activeActionRequest as ToolPermissionActionRequest;
    const reviewOwner = {
      taskId: request.taskId,
      turnIds: [request.turnId],
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      target: request.target,
    };
    const reviewTurnId = request.turnId;
    const localFileReadPath = normalizeLocalFileReadPath(state.pendingToolCall?.localFileReadPath);
    const shellDecision = state.pendingToolCall?.shellPermissionDecision || null;
    const shellApproval = shellDecision?.requiresApproval
      ? buildShellPermissionApproval(
          shellDecision,
          !requiresPerCallToolPermissionApproval(request.risk, request.approvalRequiredCapability) &&
            shellDecision.riskLevel !== "critical" && isShellDecisionCoveredBySessionRules(shellDecision, state.approvedShellPermissionRules)
            ? "session" : "once",
        )
      : undefined;

    set((s) => ({
      approvedLocalFileReadPaths: localFileReadPath && !isLocalFileReadApproved(localFileReadPath, s.approvedLocalFileReadPaths)
        ? [...s.approvedLocalFileReadPaths, localFileReadPath]
        : s.approvedLocalFileReadPaths,
      pendingReviewResolve: null,
      pendingReviewTaskId: null,
      activeActionRequest: null,
      turnRuntimeCheckpoints: {},
      pendingToolCall: null,
      agentStatus: "running",
      isGenerating: true,
      taskFlow: s.taskFlow.map((task) =>
        isExactPendingToolReviewOwner(task, reviewOwner)
          ? {
              ...task,
              status: "running",
              toolStatus: "running",
              message: "Executing...",
            }
          : task
      ),
    }));
    if (state.currentTurnId) {
      get().setConversationTurnStatus(state.currentTurnId, "executing");
    }
    if (reviewTurnId && reviewTurnId !== state.currentTurnId) {
      get().setConversationTurnStatus(reviewTurnId, "executing");
    }
    scheduleRuntimeTask(() => {
      resolve({
        action: "accept",
        ...(localFileReadPath ? { grantLocalFileReadPath: localFileReadPath } : {}),
        ...(shellApproval ? { shellPermissionApproval: shellApproval } : {}),
      });
    });
  },

  /**
   * Called when user clicks "Reject" on an Action Card.
   */
  rejectToolAction: (taskId: number, identity) => {
    const state = get();
    if (!isPendingToolPermissionResolutionCurrent(state, taskId, identity, "reject")) {
      invalidateStalePendingPlanToolPermission({
        state,
        action: "reject",
        applyPatch: (patch) => set(patch),
      });
      return;
    }

    const resolve = state.pendingReviewResolve;
    if (!resolve) return;
    const request = state.activeActionRequest as ToolPermissionActionRequest;
    const reviewOwner = {
      taskId: request.taskId,
      turnIds: [request.turnId],
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      target: request.target,
    };

    // Clear pending state
    set({ pendingReviewResolve: null, pendingReviewTaskId: null, activeActionRequest: null, pendingToolCall: null });

    // Update the Action Card
    set((s) => ({
      taskFlow: s.taskFlow.map((t) =>
        isExactPendingToolReviewOwner(t, reviewOwner)
          ? { ...t, toolStatus: "rejected" as const, status: "error", message: "Rejected by user." }
          : t
      ),
      showDiff: false,
    }));

    // Resolve the orchestrator's pending review promise → loop auto-resumes
    scheduleRuntimeTask(() => {
      resolve({ action: "reject" });
    });
  },

  updateJobList: (blockId: number, updater: (jobs: JobItem[]) => JobItem[]) => {
    set((s) => ({
      taskFlow: s.taskFlow.map((t) =>
        t.id === blockId && t.type === "jobList"
          ? { ...t, jobs: updater((t as Extract<TaskBlock, { type: "jobList" }>).jobs) }
          : t
      ),
    }));
  },

  _nextTaskId: () => ++taskIdCounter,

  /**
   * Main entry point: called when user clicks Send or presses Enter.
   *
   * Enhanced with features from the old App.tsx handleSendMessage:
   *   - Workspace tree context injection
   *   - File content reading for @-mentions and attached files
   *   - Persona system prompt
   *   - Auto-summarization on first reply
   *   - Elapsed timer tracking
   *
   * 1. Pushes user message to taskFlow
   * 2. Appends it to agentMessages (LLM conversation history)
   * 3. Launches the agent execution loop
   */
  sendMessage: (text: string, images?: string[], options?: {
    hidden?: boolean;
    reuseCurrentTurn?: boolean;
    preservePlanState?: boolean;
    resolvedIntent?: ResolvedRunIntent;
    explicitIntent?: ResolvedUserIntent;
    semanticIntent?: SemanticTaskIntent;
    preparedChatAnswer?: import("../lib/submissionRuntimeContracts").RuntimeV2PreparedChatAnswer;
    preparedWorkspaceRead?: import("../lib/submissionRuntimeContracts").RuntimeV2PreparedWorkspaceRead;
    sourceInvestigationTurnId?: string;
    runtimeIntentOverride?: ResolvedRunIntent;
    forceExecuteRecoveryMode?: ExecuteRecoveryMode;
    forceExecuteRecoveryState?: ForcedExecuteRecoveryRuntimeState;
      commandDirective?: CommandDirective | null;
      executionConsentGranted?: boolean;
      skipIntentResolution?: boolean;
      turnTitle?: string;
    intentSummary?: string;
    uiParentTurnId?: string;
    parentPlanTurnId?: string;
    turnIdOverride?: string;
    createVisibleTurnForHiddenMessage?: boolean;
    contextMentionsSnapshot?: string[];
    attachedFilesSnapshot?: Array<AttachedFile | string>;
    knowledgeReferencesSnapshot?: readonly import("../lib/knowledgeReferences").KnowledgeReference[];
    planPurpose?: "plan" | "rules";
    planInterviewMode?: PlanInterviewMode;
    sourcePlanDraft?: import("../lib/planDrafts").PlanDraftRecord;
    approvedPlanContinuation?: ApprovedWorkPlanContinuationReference;

    skipAutoPlanHydration?: boolean;
    replyOptionSourceTurnId?: string;
    selectedReplyOptionText?: string;
    replyOptionRequestIdentity?: UserChoiceResolutionIdentity;
    replyOptionIsCustom?: boolean;
    parentRunIdOverride?: string;
    runIdOverride?: string;
    executionResumeRequestId?: string;
    editorVerificationReconnect?: UserChoiceResolutionIdentity;
    planExecutionLeaseId?: string;
    planExecutionInstructionHash?: string;

    queuedUserMessageId?: string;
    webSearchEnabledOverride?: boolean;
    networkReadOverride?: NetworkReadPolicy;
    remoteWebSubmission?: boolean;
    suppressFullAccess?: true;
    managedLimits?: Pick<ManagedSessionCaller, "restrictions" | "approvalRequired">;
    fromHistory?: true;
    editedTurnId?: string;
    onQueuedReplayPreflight?: (settled: Promise<{ kind: string }>) => void;
    submissionOriginSessionKey?: string;
    workspaceInstructionClaim?: WorkspaceInstructionDispatchClaim;
    adoptExistingTurn?: boolean;
    admittedUserBlockId?: number;
    subagentPreferenceOverride?: SubagentDelegationPreference;
  }) => {
    let state = get();
    if (currentSessionIsMember(state)) return false;
    // The visible Composer and the background Web host can drain the same
    // Global Chat slot. Its owner, not the UI that drains it, sets the origin.
    const queuedEntry = options?.queuedUserMessageId && options.queuedUserMessageId === state.queuedUserMessage?.id
      ? state.queuedUserMessage : undefined;
    const queuedRemote = queuedEntry?.remoteWeb;
    if (queuedRemote) {
      if (queuedRemote.sessionEpoch !== state.planLifecycle.sessionEpoch) return false;
      options = {
        ...options,
        remoteWebSubmission: true,
        webSearchEnabledOverride: queuedRemote.webSearchEnabled,
        networkReadOverride: queuedEntry.networkRead ?? createDisabledNetworkReadPolicy(),
      };
    } else if (queuedEntry) {
      if (queuedEntry.sessionEpoch && queuedEntry.sessionEpoch !== state.planLifecycle.sessionEpoch) return false;
      options = {
        ...options,
        networkReadOverride: queuedEntry.networkRead ?? createDisabledNetworkReadPolicy(),
      };
    }
    const capturedNetworkRead = captureNetworkReadFromState(state, {
      enabledOverride: options?.webSearchEnabledOverride,
      networkReadOverride: options?.networkReadOverride,
    });
    const remoteWeb: QueuedUserMessage["remoteWeb"] = queuedRemote ?? (options?.remoteWebSubmission && !state.currentWorkspace ? {
      sessionEpoch: state.planLifecycle.sessionEpoch,
      webSearchEnabled: options.webSearchEnabledOverride === true,
      modelId: state.config.activeProfile === "local" ? "local"
        : state.config.activeCloudServerId ? `cloud:${state.config.activeCloudServerId}` : undefined,
    } : undefined);
    if (options?.sourcePlanDraft && !resolvePlanDraftContinuationSource(state, options.sourcePlanDraft)) {
      logStoreEvent("plan_draft_continuation_rejected", { reason: "source_owner_or_receipt_changed" });
      return false;
    }
    if (options?.approvedPlanContinuation &&
        !resolveApprovedWorkPlanContinuation(state, options.approvedPlanContinuation)) {
      logStoreEvent("approved_work_plan_continuation_rejected", { reason: "source_owner_or_approval_changed" });
      return false;
    }
    const executionChoice = options?.editorVerificationReconnect || options?.replyOptionRequestIdentity;
    if (executionChoice && state.activeActionRequest?.kind === "user_choice" && state.activeActionRequest.executionBlocker) {
      if (get().getCurrentSessionKey() !== executionChoice.sessionKey) return false;
      void get().resolveExecutionChoice(options?.selectedReplyOptionText || text, executionChoice,
        options?.editorVerificationReconnect ? "editor_reconnected" : undefined
      ).catch(error => logStoreEvent("runtime_v2_blocker_resolution_failed", { requestId: executionChoice.requestId, error: String(error) }));
      return true;
    }
    if (options?.editorVerificationReconnect) return false;
    if (options?.executionResumeRequestId) {
      const checkpoint = normalizeRuntimeV2Checkpoint(state.runtimeV2Checkpoints?.[String(options.turnIdOverride)]);
      if (!checkpoint || checkpoint.aggregate.run?.blocker?.requestId !== options.executionResumeRequestId ||
        checkpoint.aggregate.run.status !== "paused" || state.harnessRunMarker?.status !== "paused" ||
        !checkpoint.aggregate.run.blocker.decision || checkpoint.aggregate.run.identity.runId !== options.runIdOverride ||
        checkpoint.owner.sessionKey !== resolveSessionRuntimeKey(resolveSessionWorkspaceKey(state.currentWorkspace), state.currentSessionId) ||
        checkpoint.owner.sessionEpoch !== resolveActiveSessionPlanLifecycleEpoch(state, checkpoint.owner.sessionKey)) return false;
      set({ activeActionRequest: null, agentStatus: "idle", isGenerating: false });
      state = get();
    }
    if (options?.adoptExistingTurn) {
      const claim = options.workspaceInstructionClaim;
      const head = state.workspaceTurnQueue?.entries[0];
      const exactClaimMatches = isWorkspaceInstructionDispatchClaimCurrent(state.workspaceTurnQueue, options);
      if (!exactClaimMatches) {
        logStoreEvent("workspace_turn_dispatch_claim_rejected", {
          expectedSessionKey: claim?.sessionKey || null,
          activeSessionKey: state.workspaceTurnQueue?.sessionKey || null,
          expectedTurnId: claim?.turnId || null,
          activeTurnId: head?.receipt.turnId || null,
          expectedClaimId: claim?.claimId || null,
          activeClaimId: head?.claim?.claimId || null,
        });
        return false;
      }
    } else if (options?.workspaceInstructionClaim) {
      logStoreEvent("workspace_turn_dispatch_claim_rejected", {
        reason: "claim_without_adoption",
        claimId: options.workspaceInstructionClaim.claimId,
      });
      return false;
    }
    if (parseProjectInitCommand(text)) {
      if (!String(state.currentWorkspace || "").trim()) return false;
      options = { ...options, explicitIntent: "plan", planPurpose: "rules", planInterviewMode: undefined };
    } else if (options?.planInterviewMode === "grill_then_plan") {
      options = { ...options, explicitIntent: "plan", planPurpose: undefined };
    } else if (parseGrillMeCommand(text) || options?.planInterviewMode === "grill") {
      options = { ...options, explicitIntent: "plan", planPurpose: undefined, planInterviewMode: "grill" };
    } else if (requestsExplicitPlanInterview(text) && !options?.planPurpose) {
      options = { ...options, planPurpose: "plan" };
    }
    const suppliedSubmissionOriginSessionKey = String(
      options?.submissionOriginSessionKey || "",
    ).trim();
    const capturedImages = images ? [...images] : undefined;
    const capturedUserContext = {
      contextMentionsSnapshot: [
        ...(options?.contextMentionsSnapshot || state.contextMentions),
      ],
      attachedFilesSnapshot: (
        options?.attachedFilesSnapshot || state.attachedFiles
      ).map((file) => normalizeAttachedFile(file)),
      knowledgeReferencesSnapshot: normalizeKnowledgeReferences(options?.knowledgeReferencesSnapshot) || [],
    };
    const workspaceClearBarrierWorkspace = resolveWorkspaceClearBarrierForSubmission({
      currentWorkspaceKey: resolveSessionWorkspaceKey(state.currentWorkspace),
      submissionOriginSessionKey: suppliedSubmissionOriginSessionKey,
    });
    if (workspaceClearBarrierWorkspace && options?.workspaceInstructionClaim) {
      logStoreEvent("workspace_turn_dispatch_deferred_for_clear", {
        workspaceKey: workspaceClearBarrierWorkspace,
        sessionKey: options.workspaceInstructionClaim.sessionKey,
        turnId: options.workspaceInstructionClaim.turnId,
        claimId: options.workspaceInstructionClaim.claimId,
      });
      return false;
    }
    const staleContinuationDuringClear = !!workspaceClearBarrierWorkspace && (
      options?.hidden === true ||
      !!options?.queuedUserMessageId ||
      options?.reuseCurrentTurn === true ||
      !!options?.turnIdOverride ||
      !!options?.runIdOverride ||
      !!options?.parentRunIdOverride ||
      !!options?.uiParentTurnId ||
      !!options?.parentPlanTurnId ||
      !!options?.replyOptionSourceTurnId ||
      !!options?.replyOptionRequestIdentity ||
      !!options?.forceExecuteRecoveryMode ||
      !!options?.forceExecuteRecoveryState ||
      false
    );
    if (staleContinuationDuringClear) {
      logStoreEvent("workspace_clear_stale_continuation_discarded", {
        workspaceKey: workspaceClearBarrierWorkspace,
        submissionOriginSessionKey: suppliedSubmissionOriginSessionKey || null,
        hidden: options?.hidden === true,
        queuedReplay: !!options?.queuedUserMessageId,
        turnBound: !!options?.turnIdOverride || options?.reuseCurrentTurn === true,
        runBound: !!options?.runIdOverride || !!options?.parentRunIdOverride,
        approvalBound: !!options?.replyOptionRequestIdentity,
        textChars: text.length,
        disposition: "discarded_stale_continuation",
      });
      return true;
    }
    const workspaceClearSubmissionId =
      `workspace-clear-submission-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const workspaceClearDeferral = deferSubmissionForWorkspaceClear({
      currentWorkspaceKey: resolveSessionWorkspaceKey(state.currentWorkspace),
      submissionOriginSessionKey: suppliedSubmissionOriginSessionKey,
      submission: {
        id: workspaceClearSubmissionId,
        targetSessionKey:
          suppliedSubmissionOriginSessionKey &&
          !suppliedSubmissionOriginSessionKey.startsWith("workspace-only:")
            ? suppliedSubmissionOriginSessionKey
            : null,
        createdAt: Date.now(),
        replay: async () => {
          // Rebuild a fresh durable Turn from user-owned input only. A
          // successful clear invalidates every old Session capability. A

          // so admission can revalidate it for the new Turn.
          const acceptance = await get().acceptWorkspaceInstruction({
            text,
            ...(capturedImages?.length ? { images: capturedImages } : {}),
            contextMentions: capturedUserContext.contextMentionsSnapshot,
            attachedFiles: capturedUserContext.attachedFilesSnapshot,
            knowledgeReferences: capturedUserContext.knowledgeReferencesSnapshot,
            source: "replay",
            clientSubmissionId: workspaceClearSubmissionId,

          });
          return acceptance.accepted;
        },
        onDiscard: (reason) => {
          logStoreEvent("workspace_clear_submission_discarded", {
            workspaceKey: workspaceClearBarrierWorkspace,
            reason,
            textChars: text.length,
          });
          if (reason === "replay_failed") {
            void get().acceptWorkspaceInstruction({
              text,
              ...(capturedImages?.length ? { images: capturedImages } : {}),
              contextMentions: capturedUserContext.contextMentionsSnapshot,
              attachedFiles: capturedUserContext.attachedFilesSnapshot,
            knowledgeReferences: capturedUserContext.knowledgeReferencesSnapshot,
              source: "replay",
              clientSubmissionId: workspaceClearSubmissionId,
              forceVisibleErrorConclusion: "workspace_clear_replay_exhausted",
            });
          }
        },
      },
    });
    if (workspaceClearDeferral.deferred) {
      logStoreEvent("workspace_clear_submission_deferred", {
        workspaceKey: workspaceClearDeferral.workspaceKey,
        disposition: workspaceClearDeferral.disposition,
        submissionOriginSessionKey: suppliedSubmissionOriginSessionKey || null,
        queuePosition: workspaceClearDeferral.queuePosition,
        textChars: text.length,
        images: capturedImages?.length || 0,
        queuePolicy: "strict_fifo",
      });
      return true;
    }
    const visibleSubmissionSessionKey =
      resolveSubmissionSessionKey(state);
    if (
      suppliedSubmissionOriginSessionKey &&
      suppliedSubmissionOriginSessionKey !== visibleSubmissionSessionKey
    ) {
      logStoreEvent("send_async_resume_skipped_inactive_session", {
        phase: "submission_origin_guard",
        sessionKey: suppliedSubmissionOriginSessionKey,
        activeSessionKey: visibleSubmissionSessionKey,
      });
      return false;
    }
    const submissionOriginSessionKey = suppliedSubmissionOriginSessionKey ||
      visibleSubmissionSessionKey;
    type CancellationQueueContext = {
      runtimeIntentOverride?: ResolvedRunIntent;

    };
    type CancellationSubmissionGate =
      | "none"
      | "legacy_deferred"
      | "workspace_durable_admitted"
      | "workspace_claim_fenced";
    const readCancellationQueuedMessage = (
      candidate: AppState,
    ): QueuedUserMessage | null => normalizeQueuedUserMessage(
      isSessionRuntimeActive(candidate, submissionOriginSessionKey)
        ? candidate.queuedUserMessage
        : candidate.runtimeBySessionKey[submissionOriginSessionKey]?.queuedUserMessage,
    );
    const deferCurrentSubmissionForCancellation = (
      replayOptions: typeof options = options,
      queuedRunContext: CancellationQueueContext = {},
    ): CancellationSubmissionGate => {
      const pendingCancellation = getPendingSessionCancellation(
        submissionOriginSessionKey,
      );
      if (!pendingCancellation) return "none";
      if (replayOptions?.workspaceInstructionClaim) {
        // Durable workspace FIFO already owns this exact Turn. Returning false
        // lets its dispatcher release the claim and retry it after cancel
        // settlement; copying it into queuedUserMessage would lose identity and
        // let the dispatcher fabricate a successful completion.
        logStoreEvent("workspace_turn_dispatch_claim_fenced_by_cancellation", {
          sessionKey: submissionOriginSessionKey,
          canceledTurnId: pendingCancellation.turnId,
          queuedTurnId: replayOptions.workspaceInstructionClaim.turnId,
          claimId: replayOptions.workspaceInstructionClaim.claimId,
        });
        return "workspace_claim_fenced";
      }
      if (!submissionOriginSessionKey.startsWith(`${GLOBAL_CHAT_KEY}:`)) {
        const dispatchHints = JSON.parse(JSON.stringify({
          ...(queuedRunContext.runtimeIntentOverride || replayOptions?.runtimeIntentOverride
            ? { resolvedIntent: queuedRunContext.runtimeIntentOverride || replayOptions?.runtimeIntentOverride }
            : {}),
          ...(replayOptions?.planPurpose ? { planPurpose: replayOptions.planPurpose } : {}),
          ...(replayOptions?.planInterviewMode ? { planInterviewMode: replayOptions.planInterviewMode } : {}),
        })) as WorkspaceJsonObject;
        void get().acceptWorkspaceInstruction({
          text,
          images,
          contextMentions: replayOptions?.contextMentionsSnapshot || state.contextMentions,
          attachedFiles: (replayOptions?.attachedFilesSnapshot || state.attachedFiles)
            .map((file) => normalizeAttachedFile(file)),
          knowledgeReferences: replayOptions?.knowledgeReferencesSnapshot || [],
          source: "replay",
          dispatchHints,
        }).then((acceptance) => {
          logStoreEvent(
            acceptance.accepted
              ? "send_cancellation_barrier_workspace_admitted"
              : "send_cancellation_barrier_workspace_rejected",
            acceptance.accepted
              ? { sessionKey: submissionOriginSessionKey, turnId: acceptance.receipt.turnId }
              : { sessionKey: submissionOriginSessionKey, reason: acceptance.reason },
          );
        });
        return "workspace_durable_admitted";
      }
      const replayOptionsWithoutSessionOrigin = replayOptions
        ? { ...replayOptions }
        : undefined;
      if (replayOptionsWithoutSessionOrigin) {
        delete replayOptionsWithoutSessionOrigin.submissionOriginSessionKey;
      }

      let queued = readCancellationQueuedMessage(get());
      const reusesExactQueuedMessage = !!replayOptions?.queuedUserMessageId &&
        !!queued &&
        isExactQueuedMessageReplay({
          queuedMessageId: queued.id,
          replayMessageId: replayOptions.queuedUserMessageId,
          queuedText: queued.text,
          replayText: text,
          queuedSessionKey: queued.sessionKey,
          replaySessionKey: submissionOriginSessionKey,
        });
      if (!reusesExactQueuedMessage) {
        queued = get().queueUserMessage(text, images, {
          remoteWeb,
          networkRead: capturedNetworkRead,
          contextMentions: replayOptions?.contextMentionsSnapshot || state.contextMentions,
          attachedFiles: (replayOptions?.attachedFilesSnapshot || state.attachedFiles)
            .map((file) => normalizeAttachedFile(file)),
          knowledgeReferences: replayOptions?.knowledgeReferencesSnapshot || [],
          runtimeIntentOverride:
            queuedRunContext.runtimeIntentOverride ||
            replayOptions?.runtimeIntentOverride,
          planInterviewMode: replayOptions?.planInterviewMode,
          replyOptionRequestIdentity: replayOptions?.replyOptionRequestIdentity,
          replyOptionIsCustom: replayOptions?.replyOptionIsCustom,
          parentRunIdOverride: replayOptions?.parentRunIdOverride,
        });
      }
      if (!queued) {
        logStoreEvent("send_cancellation_barrier_queue_rejected", {
          sessionKey: submissionOriginSessionKey,
          textChars: text.length,
          images: images?.length || 0,
        });
        return "legacy_deferred";
      }

      const queuedMessageId = queued.id;
      const deferred = deferUntilSessionCancellationSettled({
        sessionKey: submissionOriginSessionKey,
        onSettled: (settlement) => {
          const latest = get();
          const latestQueued = readCancellationQueuedMessage(latest);
          const activeSessionKey = resolveSubmissionSessionKey(latest);
          const decision = resolveDeferredSessionSubmissionDecision({
            expectedQueueId: queuedMessageId,
            currentQueueId: latestQueued?.id,
            targetSessionKey: submissionOriginSessionKey,
            activeSessionKey,
            terminalSettled: settlement.terminalSettled,
            queueDisposition: settlement.queueDisposition,
          });
          if (decision !== "replay") {
            logStoreEvent(
              decision === "discard_session_deleted"
                ? "send_cancellation_barrier_queue_discarded"
                : "send_cancellation_barrier_queue_retained",
              {
                sessionKey: submissionOriginSessionKey,
                activeSessionKey,
                turnId: settlement.turnId,
                queueId: queuedMessageId,
                activeQueueId: latestQueued?.id || null,
                disposition: settlement.disposition,
                decision,
              },
            );
            return;
          }
          const started = latest.sendMessage(latestQueued!.text, latestQueued!.images, {
            ...replayOptionsWithoutSessionOrigin,
            contextMentionsSnapshot: latestQueued!.contextMentions || [],
            attachedFilesSnapshot: latestQueued!.attachedFiles || [],
            knowledgeReferencesSnapshot: latestQueued!.knowledgeReferences || [],
            runtimeIntentOverride: latestQueued!.runtimeIntentOverride,
            ...(latestQueued!.planInterviewMode ? {
              explicitIntent: "plan", planInterviewMode: latestQueued!.planInterviewMode,
            } : {}),
            queuedUserMessageId: latestQueued!.id,
            submissionOriginSessionKey,
          });
          if (started) {
            get().clearQueuedUserMessage({
              expectedId: latestQueued!.id,
              disposition: "consumed",
              reason: "cancellation_barrier_run_lease_acquired",
            });
          }
          logStoreEvent("send_cancellation_barrier_replayed", {
            sessionKey: submissionOriginSessionKey,
            turnId: settlement.turnId,
            queueId: latestQueued!.id,
            started,
          });
        },
        onError: (error) => {
          const latestQueued = readCancellationQueuedMessage(get());
          logStoreEvent("send_cancellation_barrier_queue_retained", {
            sessionKey: submissionOriginSessionKey,
            queueId: queuedMessageId,
            activeQueueId: latestQueued?.id || null,
            decision: "retain_for_reconciliation",
            error: error instanceof Error ? error.message : String(error),
          });
        },
      });
      if (!deferred) {
        logStoreEvent("send_cancellation_barrier_queue_retained", {
          sessionKey: submissionOriginSessionKey,
          queueId: queuedMessageId,
          decision: "barrier_changed_before_registration",
        });
      }
      return "legacy_deferred";
    };
    const entryCancellationGate = deferCurrentSubmissionForCancellation();
    if (entryCancellationGate !== "none") {
      if (entryCancellationGate === "workspace_claim_fenced") return false;
      logStoreEvent("send_deferred_for_cancellation_barrier", {
        sessionKey: submissionOriginSessionKey,
        phase: "entry",
      });
      return true;
    }
    const pendingReviewTransition = applySubmitPendingReviewTransition({
      text,
      executionConsentGranted: options?.executionConsentGranted,
      state,
      getState: get,
      setState: set,
      closeTurnAsCanceled: (turnId, cancellationOptions) => {
        return get().closeTurnAsCanceled(turnId, cancellationOptions);
      },
      logStoreEvent,
    });
    if (pendingReviewTransition.aborted) {
      state = pendingReviewTransition.state;
      const supersededCancellationGate = deferCurrentSubmissionForCancellation();
      if (supersededCancellationGate !== "none") {
        if (supersededCancellationGate === "workspace_claim_fenced") return false;
        logStoreEvent("send_deferred_for_cancellation_barrier", {
          sessionKey: submissionOriginSessionKey,
          phase: "pending_review_superseded",
        });
        return true;
      }
    }
    const sendOriginSessionKey = resolveSessionRuntimeKey(resolveSessionWorkspaceKey(state.currentWorkspace), state.currentSessionId);
    const applyPreRunSessionPatch = createSubmitPreRunSessionPatcher<AppState, SessionRuntimeState>({
      originSessionKey: sendOriginSessionKey,
      originSnapshot: state,
      get,
      set,
      createRuntimeFromState: createSessionRuntimeFromState,
      pickRuntimePatch: pickSessionRuntimePatch,
    });
    const sendStartedAt = nowMs();
    logStoreEvent("send_message_called", {
      textChars: text?.length ?? 0,
      agentStatus: state.agentStatus,
      workspace: state.currentWorkspace || null,
      activeProfile: state.config.activeProfile,
      targetSessionKey: sendOriginSessionKey,
    });
    const inputEnvelope = buildSubmitInputEnvelope({
      text,
      options,
      state,
      cache: {},
    });
    const {
      isHidden,
      createVisibleTurnForHiddenMessage,
      parentPlanTurnId,
      uiParentTurnId,
      mentionSnapshot,
      attachedFilesSnapshot,
      hasSupplementalInput,
      currentMainModeKey,
      preferredLanguage,
    } = inputEnvelope;
    if (options?.queuedUserMessageId && !isExactQueuedMessageReplay({
      queuedMessageId: state.queuedUserMessage?.id,
      replayMessageId: options.queuedUserMessageId,
      queuedText: state.queuedUserMessage?.text,
      replayText: text,
      queuedSessionKey: state.queuedUserMessage?.sessionKey,
      replaySessionKey: visibleSubmissionSessionKey,
    })) {
      logStoreEvent("queued_user_message_replay_identity_mismatch", {
        queuedUserMessageId: options.queuedUserMessageId,
        activeQueuedMessageId: state.queuedUserMessage?.id || null,
        activeQueuedSessionKey: state.queuedUserMessage?.sessionKey || null,
        replaySessionKey: visibleSubmissionSessionKey,
      });
      return false;
    }
    const submitPipelineDecision = buildSubmitPipelineDecision({
      text,
      images,
      options,

      preferredLanguage: preferredLanguage === "en" ? "en" : "zh",
      snapshot: {
        agentStatus: state.agentStatus,
        currentTurnId: state.currentTurnId,
        currentSessionKey: sendOriginSessionKey,
        runtimeEvents: state.runtimeEvents,
        conversationTurns: state.conversationTurns,
        taskFlow: state.taskFlow,
        selectedMainModeKey: currentMainModeKey,
        currentWorkspace: state.currentWorkspace,
        contextMentions: mentionSnapshot,
        attachedFilesCount: attachedFilesSnapshot.length,
        planArtifactsCount: state.planArtifacts.length,
        planTasksCount: state.planTasks.length,
        planStage: state.planStage,
        isPlanApproved: state.isPlanApproved,
        pendingRunDecision: state.pendingRunDecision,
        lockedComposerIntent: state.lockedComposerIntent,
      },
    });
    const {
      currentTurn,
      currentTurnHasReplyOptions,
      currentTurnIntent,
      hasPlanArtifacts,
      planExecutionResumeContinuationTarget,
      shouldRouteContinuationToPlanResume,
      shouldContinuePlanIntent,
      previousTurnContinuationTarget,
      shouldContinuePreviousTurnIntent,
      previousTurnContinuationIntent,
      shouldAutoResumeChoiceTurn,
      shouldExplicitlyReuseCurrentTurn,
      reusableTurnId,
      reuseCurrentTurn,
      isInternalTurn,
      shouldReuseExistingTurnIntent,
      shouldExecuteOnceFromReplyOption,
      operationProposalChoiceAction,
      preservePlanState,
    } = submitPipelineDecision.turnReuse;
    const autoHydrationReason = submitPipelineDecision.planHydration.reason;
    const applyCurrentSendGate = (
      gateState: AppState,
      queuedRunContext?: {
        runtimeIntentOverride?: ResolvedRunIntent;

      },
    ) => applySubmitSendGateEffects({
      // A busy visible /goal submission must retain the explicit shortcut so
      // its later dequeue can mint a fresh one-shot authorization. The normal
      // execution path still uses the already stripped canonical objective.
      text,
      images,
      hasSupplementalInput,
      isHidden,
      shouldExecuteOnceFromReplyOption,
      state: gateState,
      options: {
        executionConsentGranted: options?.executionConsentGranted,
        runtimeIntentOverride: options?.runtimeIntentOverride,
        turnIdOverride: options?.turnIdOverride,
        workspaceInstructionClaim: options?.workspaceInstructionClaim,
      },
      mentionSnapshot,
      attachedFilesSnapshot,
      knowledgeReferencesSnapshot: options?.knowledgeReferencesSnapshot || [],
      queuedRunContext,
      queueUserMessage: (queuedText, queuedImages, queuedOptions) => {
        const latest = get();
        const activeSessionKey = resolveSubmissionSessionKey(latest);
        if (!activeSessionKey.startsWith(`${GLOBAL_CHAT_KEY}:`)) {
          const dispatchHints = JSON.parse(JSON.stringify({
            ...(queuedOptions?.runtimeIntentOverride
              ? { resolvedIntent: queuedOptions.runtimeIntentOverride }
              : {}),
            ...(options?.planPurpose ? { planPurpose: options.planPurpose } : {}),
            ...(options?.planInterviewMode ? { planInterviewMode: options.planInterviewMode } : {}),
          })) as WorkspaceJsonObject;
          void latest.acceptWorkspaceInstruction({
            text: queuedText,
            images: queuedImages,
            contextMentions: queuedOptions?.contextMentions || [],
            attachedFiles: queuedOptions?.attachedFiles || [],
            knowledgeReferences: queuedOptions?.knowledgeReferences || [],
            source: "replay",
            dispatchHints,
          });
          return;
        }
        latest.queueUserMessage(queuedText, queuedImages, {
          ...queuedOptions,
          remoteWeb,
          networkRead: capturedNetworkRead,
          planInterviewMode: options?.planInterviewMode,
          knowledgeReferences: options?.knowledgeReferencesSnapshot || [],
        });
      },
      approvePendingReviewOnce: () => {
        get().approvePendingReviewOnce();
      },
      approvePlan: (approvalChoice) => {
        get().approvePlan(approvalChoice);
      },
      setState: set,
      closeTurnAsCanceled: (turnId, cancellationOptions) => {
        return get().closeTurnAsCanceled(turnId, cancellationOptions);
      },
      logStoreEvent,
    });
    const deferResetSubmissionForCancellation = (
      queuedRunContext?: CancellationQueueContext,
    ): CancellationSubmissionGate => {
      if (!getPendingSessionCancellation(submissionOriginSessionKey)) return "none";
      return deferCurrentSubmissionForCancellation(options, {
        ...queuedRunContext,

      });
    };

    const shouldUseEarlyPlanSendGate = !!autoHydrationReason || shouldRouteContinuationToPlanResume;
    // Async Plan hydration and semantic Resume both mutate Plan state before
    // they recursively submit a hidden execution prompt. Acquire the owner gate
    // before either route can run.
    if (shouldUseEarlyPlanSendGate) {
      const planResumeSendGateEffect = applyCurrentSendGate(
        state,
        undefined,
      );
      const earlyResetCancellationGate =
        planResumeSendGateEffect.decision.action.kind === "reset_stuck_state"
          ? deferResetSubmissionForCancellation(undefined)
          : "none";
      if (earlyResetCancellationGate !== "none") {
        if (earlyResetCancellationGate === "workspace_claim_fenced") return false;
        logStoreEvent("send_deferred_for_cancellation_barrier", {
          sessionKey: submissionOriginSessionKey,
          phase: "early_stuck_state_reset",
        });
        return true;
      }
      if (!planResumeSendGateEffect.shouldContinue) {
        return planResumeSendGateEffect.returnValue ?? false;
      }
      state = get();
    }
    if (autoHydrationReason) {
      startSubmitPlanHydrationEffect({
        reason: autoHydrationReason,
        text,
        images,
        options,
        preferredLanguage: preferredLanguage === "en" ? "en" : "zh",
        workspace: state.currentWorkspace,
        sendOriginSessionKey: submissionOriginSessionKey,
        sendOriginSessionEpoch: resolveActiveSessionPlanLifecycleEpoch(
          state,
          submissionOriginSessionKey,
        ),
        getState: get,
        setState: set,
        hydrateExistingPlanArtifactsForWorkspace,
        derivePlanStageFromArtifacts,
        isSessionRuntimeOwnerActive: (
          latestState,
          expectedSessionKey,
          expectedSessionEpoch,
        ) =>
          resolveSubmissionSessionKey(latestState) === expectedSessionKey &&
          resolveActiveSessionPlanLifecycleEpoch(
            latestState,
            expectedSessionKey,
          ) === expectedSessionEpoch,
        resumeSubmission: (nextText, nextImages, nextOptions) => {
          get().sendMessage(nextText, nextImages, {
            ...nextOptions,
            submissionOriginSessionKey,

          });
        },
        logStoreEvent,
      });
      return true;
    }
    const mainDebugShortcut = submitPipelineDecision.shortcuts.mainDebugShortcut;
    if (mainDebugShortcut) {
      text = buildMainDebugPrompt(mainDebugShortcut.rest);
    }
    const mainIntentShortcut = submitPipelineDecision.shortcuts.mainIntentShortcut;
    if (mainIntentShortcut) {
      text = submitPipelineDecision.shortcuts.textAfterIntentShortcut;
    }
    const lockedComposerIntent = submitPipelineDecision.shortcuts.lockedComposerIntent;
    if (!text.trim() && !hasSupplementalInput && !images?.length) {
      return false;
    }
    logStoreEvent("send_start", {
      textChars: text.length,
      isHidden,
      reuseCurrentTurn,
      shouldExplicitlyReuseCurrentTurn,
      shouldAutoResumeChoiceTurn,
      shouldReuseExistingTurnIntent,
      skipIntentResolution: options?.skipIntentResolution === true,
      preservePlanState,
      currentTurnId: state.currentTurnId,
      currentTurnStatus: currentTurn?.status ?? null,
      currentTurnIntent,
      previousTurnContinuationTargetId: previousTurnContinuationTarget?.id ?? null,
      previousTurnContinuationIntent,
      shouldContinuePreviousTurnIntent,
      shouldRouteContinuationToPlanResume,
      planExecutionResumeContinuationTargetId: planExecutionResumeContinuationTarget?.id ?? null,
      selectedMainModeKey: currentMainModeKey,
      taskFlowBlocks: state.taskFlow.length,
      agentMessages: state.agentMessages.length,
      conversationTurns: state.conversationTurns.length,
      contextMentions: mentionSnapshot.length,
      attachedFiles: attachedFilesSnapshot.length,
      images: images?.length ?? 0,
      preferSubagents: state.preferSubagents,
      mainDebugShortcut: !!mainDebugShortcut,
    });
    const intentRouting = resolveAndApplySubmitIntentRouting({
      text,
      submittedText: submitPipelineDecision.originalText,
      preferredLanguage: preferredLanguage === "en" ? "en" : "zh",
      images,
      options,
      currentMainModeKey,
      hasWorkspace: !!state.currentWorkspace?.trim(),
      isHidden,
      autoApproveTools: state.autoApproveTools,
      fallbackRunIntent: resolveRunIntentFromLegacyWorkflowMode(state.config.workflowMode),
      mainDebugShortcut,
      mainIntentShortcut,
      lockedComposerIntent,

      currentTurn,
      currentTurnIntent,
      hasPlanArtifacts,
      planContinuationCandidates: options?.skipIntentResolution ? [] : getApprovedWorkPlanContinuationCandidates(state),
      shouldContinuePlanIntent,
      shouldContinuePreviousTurnIntent,
      previousTurnContinuationTarget,
      previousTurnContinuationIntent,
      shouldReuseExistingTurnIntent,
      shouldExecuteOnceFromReplyOption,
      shouldRouteContinuationToPlanResume,
      planExecutionResumeContinuationTarget,
      planStage: state.planStage,
      isPlanApproved: state.isPlanApproved,
      currentTurnId: state.currentTurnId,
      dismissedPendingDecisionInputKey: state.dismissedPendingDecisionInputKey,
      currentConfig: get().config,
      sendOriginSessionKey,
      setState: set,
      applyPreRunSessionPatch,
      approvePlan: () => get().approvePlan(),
      startPlanExecutionResume: (resumeRequest) => {
        void runSubmitPlanExecutionResumeEffect({
          text: resumeRequest.text,
          images: resumeRequest.images,
          preferredLanguage: resumeRequest.preferredLanguage,
          shouldRouteContinuationToPlanResume: resumeRequest.shouldRouteContinuationToPlanResume,
          uiParentTurnId: resumeRequest.uiParentTurnId,
          commandDirective: resumeRequest.commandDirective,
          getState: get,
          setState: set,
          applyPreRunSessionPatch,
          hydrateExistingPlanArtifactsForWorkspace,
          onResumeBlocked: (message) => {
            const ownerTurnId = resumeRequest.uiParentTurnId || get().currentTurnId;
            if (!ownerTurnId) return;
            set((s) => {
              const existingFinal = [...s.taskFlow].reverse().find((block) =>
                block.turnId === ownerTurnId &&
                block.type === "agent" &&
                block.visibility === "assistant_final"
              );
              const finalBlockId = existingFinal?.id ?? s._nextTaskId();
              let foundFinal = false;
              const taskFlow = s.taskFlow.map((block) => {
                if (block.id === finalBlockId && block.type === "agent") {
                  foundFinal = true;
                  return {
                    ...stripAssistantPublicProgress(block),
                    content: message,
                    streaming: false,
                    hiddenProcess: false,
                    visibility: "assistant_final" as const,
                  };
                }
                if (
                  block.turnId === ownerTurnId &&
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
                taskFlow.push({
                  id: finalBlockId,
                  turnId: ownerTurnId,
                  type: "agent",
                  content: message,
                  streaming: false,
                  visibility: "assistant_final",
                });
              }
              return {
                taskFlow,
                conversationTurns: s.conversationTurns.map((turn) =>
                  turn.id === ownerTurnId
                    ? {
                        ...turn,
                        status: "paused" as const,
                        summary: message,
                        blockIds: turn.blockIds.includes(finalBlockId)
                          ? turn.blockIds
                          : [...turn.blockIds, finalBlockId],
                      }
                    : turn
                ),
                agentStatus: "idle",
                isGenerating: false,
                abortController: null,
              };
            });
          },
          logStoreEvent,
        });
      },
      startBlockingPreflight: (blockingPreflightEffect) => {
        const hadFullAccess = state.fullAccess && !options?.suppressFullAccess;
        const chatOwner = hadFullAccess && !blockingPreflightEffect.request.hasWorkspace
          ? resolveSubmissionSessionKey(state) : null;
        // A global resend has no durable FIFO claim. Only the same idle
        // session generation may adopt it after the model returns.
        const historyChat = options?.fromHistory && !blockingPreflightEffect.request.hasWorkspace;
        const epoch = resolveActiveSessionPlanLifecycleEpoch(state, sendOriginSessionKey);
        const priorTurn = state.currentTurnId;
        const preflight = startSubmitBlockingPreflightEffect({
          effect: blockingPreflightEffect,
          runIntentPreflight: async (request) => {
            const usageOwner = blockingPreflightEffect.originalOptions?.workspaceInstructionClaim;
            const turnId = usageOwner?.turnId ?? null;
            const turnNetworkRead = state.conversationTurns.find((turn) => turn.id === turnId)?.networkRead;
            // Pending FIFO rows and errors before workflow startup carry no
            // investigation. Never skip a real intervening workflow or answer.
            const currentIndex = state.conversationTurns.findIndex(turn => turn.id === turnId);
            const history = archiveEditedCancellation(state.conversationTurns, options?.editedTurnId)
              .slice(0, currentIndex < 0 ? undefined : currentIndex)
              .filter(turn => {
                if (turn.uiVisibility === "internal" || isUnexecutedAdmissionError(turn)) return false;
                const outcome = turn.runtimeOutcome;
                // A Stop during intake synthesizes a cancellation Run. A
                // started workflow, even a canceled one, still owns its place.
                return !(options?.fromHistory && turn.workspaceInstructionReceiptId &&
                  outcome?.resultKind === "canceled" && !outcome.parentRunId && outcome.runId?.startsWith("run-cancel-") &&
                  !state.runtimeV2Checkpoints[turn.id] && !state.turnRuntimeCheckpoints[turn.id] &&
                  !state.runtimeEvents.some(e => e.type === "run.started" && e.turnId === turn.id && e.runId !== outcome.runId));
              });
            const preceding = history[history.length - 1];
            const findings = preceding?.durableContext?.finalAssistantAnswer || preceding?.summary;
            const previousInvestigation = preceding && findings && ["success", "done"].includes(preceding.status) &&
              (!preceding.runtimeOutcome || (preceding.runtimeOutcome.status === "completed" &&
                preceding.runtimeOutcome.resultKind === "success")) &&
              resolveConversationTurnIntent(preceding) === "analyze"
              ? { turnId: preceding.id, request: preceding.userPrompt, findings } : undefined;
            const intakeRequest = {
              ...request,
              ...(hadFullAccess ? { fullAccess: true } : {}),
              sessionCollaboration: !!turnId && !!activeCollaboration(state, turnId),
            };
            const intake = previousInvestigation
              ? { ...intakeRequest, previousRequest: previousInvestigation.request, previousInvestigation, usageOwner }
              : { ...intakeRequest, ...(options?.fromHistory ? { previousRequest: preceding?.userPrompt } : {}), usageOwner };
            if (!request.explicitIntent &&
                !images?.length && !attachedFilesSnapshot.length &&
                !options?.knowledgeReferencesSnapshot?.length &&
                !getWorkspaceEngineManualBinding(state.currentWorkspace) &&
                !hasExplicitSkillInvocation(request.input) &&
                !(options?.networkReadOverride?.enabled ?? turnNetworkRead?.enabled ?? state.webSearchEnabled)) {
              const recentConversation = history.filter((turn) =>
                (turn.durableContext?.finalAssistantAnswer || ["success", "done", "completed_with_changes"].includes(turn.status))
              ).slice(-2).flatMap((turn) => [
                { role: "user" as const, content: turn.userPrompt.slice(0, 1500) },
                { role: "assistant" as const, content: (turn.durableContext?.finalAssistantAnswer || turn.summary || "").slice(0, 1500) },
              ].filter(({ content }) => !!content.trim()));
              const firstResponse = { recentConversation, mentionedPaths: mentionSnapshot, replyLanguage: preferredLanguage };
              if (!supportsOmlxFirstResponse(request.config)) {
                return runIntentPreflight({ ...intake, firstResponse });
              }
              const first = await runIntentFirstResponse({
                ...intake, ...firstResponse,
                offerWorkspaceReads: !!request.hasWorkspace,
                onOutcome: (outcome) => logStoreEvent("intent_first_response", { turnId, outcome }),
              });
              if (first || request.signal?.aborted) return first;
            }
            return runIntentPreflight(intake);
          },
          getState: get,
          setState: set,
          isSessionRuntimeActive: historyChat ? (latest, key) =>
            isSessionRuntimeActive(latest, key) && resolveActiveSessionPlanLifecycleEpoch(latest, key) === epoch &&
            latest.currentTurnId === priorTurn && !latest.isGenerating && !latest.queuedUserMessage &&
            (latest.agentStatus === "idle" || latest.agentStatus === "error") &&
            latest.activeActionRequest?.status !== "pending" && !getPendingSessionCancellation(key)
            : isSessionRuntimeActive,
          applyPreRunSessionPatch: ({ pendingRunDecision }) => applyPreRunSessionPatch({
            pendingRunDecision: options?.remoteWebSubmission
              ? { ...pendingRunDecision, remoteWebSubmission: true } : pendingRunDecision,
          }),
          concludeWithoutExecution: (action) => {
            const originalOptions = blockingPreflightEffect.originalOptions;
            const claim = originalOptions?.workspaceInstructionClaim;
            if (!claim) return;
            let concluded = false;
            set((current) => {
              if (!isSessionRuntimeActive(current, claim.sessionKey) ||
                !isWorkspaceInstructionDispatchClaimCurrent(current.workspaceTurnQueue, originalOptions) ||
                getPendingSessionCancellation(claim.sessionKey)) return {};
              const queue = current.workspaceTurnQueue!;
              const head = queue.entries[0];
              const timestampMs = Date.now();
              const removed = reduceWorkspaceTurnQueue(queue, {
                type: "remove", expectedVersion: queue.version, at: timestampMs,
                claimId: claim.claimId, sessionKey: claim.sessionKey, sessionEpoch: claim.sessionEpoch,
                terminalOwner: {
                  sessionKey: claim.sessionKey, sessionEpoch: claim.sessionEpoch,
                  turnId: claim.turnId, receiptId: claim.receiptId,
                  clientSubmissionId: claim.clientSubmissionId,
                  instructionEnvelopeIdentity: claim.instructionEnvelopeIdentity,
                },
              });
              if (removed.disposition !== "applied") return {};
              const conclusion = concludeLiveWorkspaceInstructionEntry({
                entry: head, sessionKey: claim.sessionKey,
                taskFlow: current.taskFlow, conversationTurns: current.conversationTurns,
                runtimeEvents: current.runtimeEvents,
                resultKind: action.resultKind, summary: action.summary, timestampMs,
                language: current.config.language === "en" ? "en" : "zh",
              }, queue);
              concluded = true;
              return {
                workspaceTurnQueue: removed.state,
                taskFlow: conclusion.taskFlow, conversationTurns: conclusion.conversationTurns,
                runtimeEvents: conclusion.runtimeEvents,
                transcriptLoadedTurns: Math.max(current.transcriptLoadedTurns, conclusion.conversationTurns.length),
                transcriptTotalTurns: Math.max(current.transcriptTotalTurns, conclusion.conversationTurns.length),
              };
            });
            if (concluded) {
              get().saveCurrentRuntimeToSession();
              scheduleRuntimeTask(() => get().dispatchNextWorkspaceInstruction(claim.sessionKey));
            }
          },
          closeTurnAsCanceled: (turnId) => {
            get().closeTurnAsCanceled(turnId, { reason: "intent_preflight_superseded" });
          },
          redispatchWorkspaceInstruction: (sessionKey) => {
            get().dispatchNextWorkspaceInstruction(sessionKey);
          },
          resumeSubmission: (nextText, nextImages, nextOptions) => {
            const current = get();
            if (chatOwner && (resolveSubmissionSessionKey(current) !== chatOwner ||
                resolveActiveSessionPlanLifecycleEpoch(current, sendOriginSessionKey) !== epoch)) return false;
            // A later permission change cannot elevate an already submitted message.
            const accessCeiling = hadFullAccess ? {} : { suppressFullAccess: true as const };
            const decision = nextOptions.planContinuation;
            const ceiling = blockingPreflightEffect.request.explicitIntent;
            if (!nextOptions.semanticIntent?.clarification &&
                ((decision?.kind === "continue" && (!ceiling || ceiling === "execute")) ||
                  (decision?.kind === "revise" && (!ceiling || ceiling === "plan")))) {
              const source = getContinuableApprovedWorkPlan(current, decision.candidateId);
              if (!source) return false;
              const intent = decision.kind === "continue" ? "execute" : "plan";
              logStoreEvent("approved_work_plan_continuation_routed", {
                turnId: nextOptions.turnIdOverride, sourceTurnId: source.reference.turn.turnId, intent,
              });
              return current.sendMessage(nextText, nextImages, {
                ...nextOptions, ...accessCeiling, resolvedIntent: intent, runtimeIntentOverride: intent,
                approvedPlanContinuation: { ...source.reference, ...(intent === "plan" ? { revise: true } : {}) },
                preservePlanState: true,
              });
            }
            return current.sendMessage(nextText, nextImages, { ...nextOptions, ...accessCeiling });
          },
          onWorkspaceResumeAccepted: (nextOptions) => {
            const claim = nextOptions.workspaceInstructionClaim;
            if (!claim) return false;
            let acknowledged = false;
            set((current) => {
              const queue = acknowledgeWorkspaceInstructionClaim(current, claim);
              if (!queue) return {};
              acknowledged = true;
              return { workspaceTurnQueue: queue };
            });
            if (acknowledged) {
              get().saveCurrentRuntimeToSession();
              scheduleRuntimeTask(() => get().dispatchNextWorkspaceInstruction(claim.sessionKey));
            }
            return acknowledged;
          },
          onWorkspaceResumeRejected: (nextOptions) => {
            const claim = nextOptions.workspaceInstructionClaim;
            if (!claim) return;
            let released = false;
            let reconcileRejectedClaim = false;
            set((current) => {
              const queue = current.workspaceTurnQueue;
              if (!queue || !isSessionRuntimeActive(current, claim.sessionKey) ||
                !isWorkspaceInstructionDispatchClaimCurrent(queue, nextOptions)) return {};
              if (getPendingSessionCancellation(claim.sessionKey) ||
                hasCanceledTurnTerminalProjection({
                  sessionKey: claim.sessionKey, turnId: claim.turnId,
                  taskFlow: current.taskFlow, runtimeEvents: current.runtimeEvents,
                })) {
                // Keep cancellation's canonical transaction ahead of removal.
                reconcileRejectedClaim = true;
                return {};
              }
              if (!current.isGenerating && current.agentStatus !== "running" &&
                current.agentStatus !== "pending_review") {
                // A rejected idle submit cannot be retried as another intake.
                // Let the ordinary dispatcher conclude this exact lost claim.
                reconcileRejectedClaim = true;
                return {};
              }
              const transition = reduceWorkspaceTurnQueue(queue, {
                type: "release", expectedVersion: queue.version, at: Date.now(),
                claimId: claim.claimId, sessionKey: claim.sessionKey, sessionEpoch: claim.sessionEpoch,
              });
              if (transition.disposition !== "applied") return {};
              released = true;
              return { workspaceTurnQueue: transition.state };
            });
            if (released) {
              get().saveCurrentRuntimeToSession();
              scheduleRuntimeTask(() => get().dispatchNextWorkspaceInstruction(claim.sessionKey));
            } else if (reconcileRejectedClaim) {
              scheduleRuntimeTask(() => {
                const current = get();
                if (isSessionRuntimeActive(current, claim.sessionKey) &&
                  isWorkspaceInstructionDispatchClaimCurrent(current.workspaceTurnQueue, nextOptions)) {
                  current.dispatchNextWorkspaceInstruction(claim.sessionKey);
                }
              });
            }
          },
          logStoreEvent,
        });
        options?.onQueuedReplayPreflight?.(preflight);
      },
      logStoreEvent,
    });
    if (intentRouting.handled) {
      return intentRouting.returnValue;
    }
    const {
      effectiveRunIntent,
      effectiveIntentSummary,
      effectiveCommandDirective,
    } = intentRouting;

    const hasLivePlanApprovalCapability =
      !!state.planLifecycle.approvalLease &&
      isPlanApprovalLeaseBoundToState(state.planLifecycle);
    const requestsPlanExecution =
      effectiveRunIntent === "execute" &&
      !options?.approvedPlanContinuation &&
      (
        hasLivePlanApprovalCapability ||
        state.planLifecycle.status === "handoff_pending" ||
        state.planLifecycle.status === "executing"
      );
    const requiresPlanExecutionAdmission = Boolean(
      options?.planExecutionLeaseId ||
      options?.planExecutionInstructionHash ||
      requestsPlanExecution
    );
    const runtimeDecision = resolveSubmitRuntimeDecision({
      effectiveRunIntent,
      runtimeIntentOverride: options?.runtimeIntentOverride,
      currentMainModeKey,
      isPlanApproved: state.isPlanApproved,
      autoApproveTools: state.autoApproveTools,
      executionConsentGranted: options?.executionConsentGranted,
      shouldExecuteOnceFromReplyOption,
      preservePlanState,

      requiresPlanExecutionAdmission,
    });
    const effectiveWorkflowMode = resolveWorkspaceAwareWorkflowMode(
      runtimeDecision.effectiveWorkflowMode,
      !!String(state.currentWorkspace || "").trim(),
    );
    const runtimeRunIntent = runtimeDecision.runtimeRunIntent;
    const effectiveDisplayIntent = runtimeDecision.effectiveDisplayIntent;
    const shouldGrantExecutionConsentForTurn = runtimeDecision.shouldGrantExecutionConsentForTurn;
    const initialTurnStatus = runtimeDecision.initialTurnStatus;
    const sendGateQueuedRunContext: CancellationQueueContext | undefined =
      undefined;
    const sendGateEffect = applyCurrentSendGate(
      state,
      sendGateQueuedRunContext,
    );
    const resetCancellationGate =
      sendGateEffect.decision.action.kind === "reset_stuck_state"
        ? deferResetSubmissionForCancellation(sendGateQueuedRunContext)
        : "none";
    if (resetCancellationGate !== "none") {
      if (resetCancellationGate === "workspace_claim_fenced") return false;
      logStoreEvent("send_deferred_for_cancellation_barrier", {
        sessionKey: submissionOriginSessionKey,
        phase: "stuck_state_reset",
      });
      return true;
    }
    if (!sendGateEffect.shouldContinue) {
      return sendGateEffect.returnValue ?? false;
    }

    // Do not clear Plan artifacts until this submission actually owns the run
    // lease. A busy submission is queued as canonical user input and rebuilt
    // when it is dequeued; keeping the Plan here preserves the source context

    applySubmitPlanStateReset({
      shouldResetPlanState: runtimeDecision.shouldResetPlanState,
      defaultNormalizedStreamState,
      planLifecycle: state.planLifecycle,
      setState: set,
    });

    const sessionBootstrapDecision = applySubmitSessionBootstrap({
      state,
      set,
      updateSession: (scopeKey, sessionId, patch) => {
        get().updateSession(scopeKey, sessionId, patch);
      },
      autoSessionNowMs: Date.now(),
      commandIssuedAtMs: Date.now(),
    });
    const {
      sessionScopeKey,
      ensuredSessionId,
      runWorkspace,
      runScopeKey,
      runSessionId,
      runSessionKey,
    } = sessionBootstrapDecision;
    const backgroundRunningSessions = (Object.entries(state.runtimeBySessionKey) as [string, SessionRuntimeState][])
      .filter(([sessionKey, runtime]) =>
        sessionKey !== runSessionKey &&
        (runtime.isGenerating || runtime.agentStatus === "running" || runtime.agentStatus === "pending_review")
      )
      .map(([sessionKey, runtime]) => ({
        sessionKey,
        turnId: runtime.currentTurnId,
        agentStatus: runtime.agentStatus,
        isGenerating: runtime.isGenerating,
      }));
    logStoreEvent("session_run_start", {
      sessionKey: runSessionKey,
      workspace: runWorkspace || null,
      sessionId: runSessionId,
      intent: effectiveRunIntent,
      initialTurnStatus,
      backgroundRunningCount: backgroundRunningSessions.length,
      backgroundRunningSessions: backgroundRunningSessions.slice(0, 8),
    });
    const {
      sessionGet,
      sessionSet,
      getSessionRuntimeOwnerToken,
      hasSessionRuntimeOwnership,
      getSessionRevisionToken,
      publishOwnerScopedRuntimeProjection,
    } = createSubmitSessionRuntimeController<AppState, SessionRuntimeState>({
      get,
      set,
      runSessionKey,
      createRuntimeFromState: createSessionRuntimeFromState,
      pickRuntimePatch: pickSessionRuntimePatch,
      normalizePatch: (patch) =>
        normalizeTaskFlowPatchForConsumedReplyOptions(patch as Record<string, unknown>),
      derivePlanStageFromArtifacts,
      createDefaultCurrentTurnState,
      logStoreEvent,
    });

    const turnDraft = prepareSubmitTurnDraft({
      sessionGet,
      conversationTurns: state.conversationTurns,
      text,
      images,
      mentionSnapshot,
      attachedFilesSnapshot,
      knowledgeReferencesSnapshot: options?.knowledgeReferencesSnapshot || [],
      runSessionKey,
      runWorkspace,
      preferredLanguage,
      preferSubagents: state.preferSubagents,
      subagentPreference: options?.subagentPreferenceOverride,
      effectiveRunIntent,
      isMainDebugShortcut: !!mainDebugShortcut,
      reuseCurrentTurn,
      adoptExistingTurn: options?.adoptExistingTurn,
      admittedUserBlockId: options?.admittedUserBlockId,
      reusableTurnId,
      turnIdOverride: options?.turnIdOverride,
      uiParentTurnId,
      ensuredSessionId,
      sessionScopeKey,
      optionTurnTitle: options?.turnTitle,
    });
    if (turnDraft.adoptionDecision.kind === "rejected") {
      logStoreEvent("workspace_turn_adoption_rejected_before_run", {
        sessionKey: runSessionKey,
        turnId: options?.turnIdOverride || null,
        admittedUserBlockId: options?.admittedUserBlockId ?? null,
        reason: turnDraft.adoptionDecision.reason,
      });
      return false;
    }
    const nextId = turnDraft.nextTaskId;
    const turnId = turnDraft.turnId;
    const uiDisplayTurnId = turnDraft.uiDisplayTurnId;
    const currentImages = turnDraft.currentImages;
    const turnInputContextSignals = turnDraft.turnInputContextSignals;
    const userContextItems = turnDraft.userContextItems;
    const existingTurn = turnDraft.existingTurn;
    const titleDecision = turnDraft.titleDecision;
    const {
      turnTitle,
      titleIntentSignature,
      shouldSeedSessionTitleForTurn,
      seededSessionTitleCandidate,
    } = titleDecision;
    const visibleTurnSubmission = applySubmitVisibleTurn({
      editedTurnId: options?.editedTurnId,
      webSearchEnabledOverride: options?.webSearchEnabledOverride,
      networkReadOverride: capturedNetworkRead,
      sessionGet,
      sessionSet,
      nextTaskId: nextId,
      nowMs,
      logStoreEvent,
      sendStartedAt,
      runSessionKey,
      runWorkspace,
      text,
      turnId,
      userContextItems,
      currentImages,
      isHidden,
      reuseCurrentTurn,
      adoptExistingTurn: options?.adoptExistingTurn,
      admittedUserBlockId: options?.admittedUserBlockId,
      uiParentTurnId,
      parentPlanTurnId,
      sourcePlanDraft: options?.sourcePlanDraft,
      approvedPlanContinuation: options?.approvedPlanContinuation,
      isInternalTurn,
      shouldExplicitlyReuseCurrentTurn,
      shouldAutoResumeChoiceTurn,
      currentTurnHasReplyOptions,
      explicitReplyOptionSourceTurnId: !isHidden ? options?.replyOptionSourceTurnId : undefined,
      selectedReplyOptionText: options?.selectedReplyOptionText,
      submittedChoiceIdentity: !isHidden ? options?.replyOptionRequestIdentity : undefined,
      effectiveRunIntent,
      effectiveDisplayIntent,
      effectiveIntentSummary,
      effectiveCommandDirective,
      effectiveWorkflowMode,
      initialTurnStatus,
      operationProposalChoiceAction,
      turnTitle,
      preferredLanguage,
      preservePlanState,
      preserveComposerDraft: !!options?.queuedUserMessageId || !!options?.fromHistory,
      preserveComposerMode: (!!options?.approvedPlanContinuation &&
        sessionGet().workspaceTurnQueue?.entries[0]?.instruction.source === "plan_adjustment") ||
        (isHidden && reuseCurrentTurn && !!existingTurn?.approvedPlanContinuation),
      shouldGrantExecutionConsentForTurn: shouldGrantExecutionConsentForTurn &&
        !options?.approvedPlanContinuation &&
        !(reuseCurrentTurn && existingTurn?.approvedPlanContinuation && !existingTurn.approvedPlanContinuation.revise),
      requiresPlanExecutionAdmission,
    });
    if (visibleTurnSubmission.adoptionDecision.kind === "rejected") {
      return false;
    }
    if (options?.queuedUserMessageId) {
      get().clearQueuedUserMessage({
        expectedId: options.queuedUserMessageId,
        disposition: "consumed",
        reason: "replay_run_lease_acquired",
      });
    }
    const selectedChoiceText = visibleTurnSubmission.selectedChoiceText;
    const markUserContextItemFailed = visibleTurnSubmission.markUserContextItemFailed;

    applySubmitSeedSessionTitle({
      isHidden,
      shouldSeedSessionTitleForTurn,
      ensuredSessionId,
      sessionScopeKey,
      turnTitle,
      titleIntentSignature,
      taskFlow: sessionGet().taskFlow,
      sessionRecordingEnabled: sessionGet().config.sessionRecordingEnabled,
      sanitizeTaskBlocksForPersist,
      updateSession: (scopeKey, sessionId, patch) => {
        sessionGet().updateSession(scopeKey, sessionId, patch);
      },
    });

    // 每个新 turn 都异步请求一次轻量语义标题：
    // 先用本地标题占位，不阻塞发送；模型结果回来后再覆盖 turn/sidebar 标题。
    const priorSemanticTurn = [...sessionGet().conversationTurns]
      .reverse()
      .find((candidate) =>
        candidate.id !== turnId &&
        candidate.uiVisibility !== "internal"
      );
    const semanticMetadataDecision = resolveSubmitSemanticMetadataDecision({
      text,
      isHidden,
      reuseCurrentTurn,
      optionTurnTitle: options?.turnTitle,
      currentMainModeKey,
      turnId,
      ensuredSessionId,
      sessionScopeKey,
      effectiveRunIntent,
      preferredLanguage,
      currentConfig: sessionGet().config,
      contextSignals: turnInputContextSignals,
      priorTurnContext: priorSemanticTurn
        ? {
            userPrompt: priorSemanticTurn.userPrompt,
            title: priorSemanticTurn.title,
            summary: priorSemanticTurn.summary,
          }
        : null,
      titleIntentSignature,
      seededSessionTitleCandidate,
    });
    void startSubmitSemanticMetadataEffect({
      decision: semanticMetadataDecision,
      requestSemanticTurnMetadata: (request) => requestSemanticTurnMetadata({
        ...request,
        usageOwner: { sessionKey: runSessionKey, turnId },
      }),
      getLatestSnapshot: () => {
        const latestState = sessionGet();
        return {
          conversationTurns: latestState.conversationTurns,
          sessionsByWorkspace: latestState.sessionsByWorkspace,
        };
      },
      updateConversationTurn: (targetTurnId, patch) => {
        sessionGet().updateConversationTurn(targetTurnId, patch);
      },
      updateSession: (scopeKey, sessionId, patch) => {
        sessionGet().updateSession(scopeKey, sessionId, patch);
      },
      logStoreEvent,
      runSessionKey,
      runWorkspace,
    });

    // 2. Start elapsed timer
    const elapsedOwnerTurnIds = new Set([turnId, uiDisplayTurnId].filter(Boolean));
    const initialElapsedSeconds = sessionGet().conversationTurns.reduce(
      (maxElapsed, turn) => elapsedOwnerTurnIds.has(turn.id)
        ? Math.max(maxElapsed, Number(turn.elapsedTime) || 0)
        : maxElapsed,
      0,
    );
    const elapsedTimer = startSubmitElapsedTimer({
      sessionGet,
      sessionSet,
      initialElapsedSeconds,
    });

    void startSubmitAsyncWorkflowRun({
      text,
      turnId,
      uiDisplayTurnId,
      currentImages,
      mentionSnapshot,
      attachedFilesSnapshot,
      preserveComposerDraft: !!options?.queuedUserMessageId || !!options?.fromHistory,
      runSessionKey,
      runWorkspace,
      runSessionId,
      runScopeKey,
      currentMainModeKey,
      preferredLanguage: preferredLanguage === "en" ? "en" : "zh",
      effectiveRunIntent,
      semanticIntent: options?.semanticIntent,
      preparedChatAnswer: options?.preparedChatAnswer,
      preparedWorkspaceRead: options?.preparedWorkspaceRead,
      sourceInvestigationTurnId: options?.sourceInvestigationTurnId,
      runtimeRunIntent,

      effectiveWorkflowMode,
      effectiveCommandDirective,
      effectiveIntentSummary,
      preservePlanState,
      shouldContinuePlanIntent,
      shouldContinuePreviousTurnIntent,
      shouldExecuteOnceFromReplyOption,
      currentTurn,
      previousTurnContinuationTarget,
      existingTurn,
      selectedChoiceText,

      parentRunIdOverride: options?.parentRunIdOverride,
      runIdOverride: options?.runIdOverride,
      planExecutionLeaseId: options?.planExecutionLeaseId,
      planExecutionInstructionHash: options?.planExecutionInstructionHash,
      requiresPlanExecutionAdmission,
      turnInputContextSignals,
      inheritedRestrictions: options?.managedLimits?.restrictions,
      inheritedApprovals: options?.managedLimits?.approvalRequired,
      options,
      isHidden,
      createVisibleTurnForHiddenMessage,
      nextTaskId: nextId,
      sessionGet,
      sessionSet,
      getSessionRuntimeOwnerToken,
      hasSessionRuntimeOwnership,
      getSessionRevisionToken,
      publishOwnerScopedRuntimeProjection,
      elapsedTimer,
      markUserContextItemFailed,
      ingestAttachmentFile,
      readFile,
      readDocument,
      analyzeTabularDocument,
      createAbortController: () => new AbortController(),
      getCurrentHarnessInstanceId,
      readHarnessRunMarker,
      acquireHarnessRunMarker,
      persistHarnessRunMarkerIfOwned,
      getWorkspaceTree,
      refreshWorkspaceAdmission: buildRefreshWorkspaceAdmission(get, [
        ...turnInputContextSignals.mentionedFilePaths,
        ...turnInputContextSignals.attachedFilePaths,
      ]),
      nowMs,
      sendStartedAt,
      getLastTurnToolSummary,
      getLastVisibleTurnAgentSummary,
      persistBootstrapProjection: (projectedState) => persistSubmitRuntimeProjection({
        state: projectedState,
        scopeKey: runScopeKey,
        sessionId: runSessionId,
        sanitizeTaskBlocksForPersist,
        buildRuntimeSnapshot: buildSessionRuntimeSnapshotFromStoreState,
        persistSessionRecord: saveProjectSession,
        isCurrent: hasSessionRuntimeOwnership,
        nowMs: Date.now,
      }),
      PLAN_EXECUTION_PROGRESS_DEFAULT_MAX_ITERATIONS,
      PROVIDER_COMPATIBILITY_FORCE_XML_TTL_MS,
      PROVIDER_COMPATIBILITY_NATIVE_RECOVERY_SUCCESS_STREAK,
      sanitizeTaskBlocksForPersist,
      sanitizeAgentMessagesForPersist,
      buildSessionRuntimeSnapshot: buildSessionRuntimeSnapshotFromStoreState,
      normalizeProviderCompatibilityByRuntimeKey,
      compactCompletedTurnAgentMessages,
      normalizeQueuedUserMessage,
      startApprovedPlanExecutionInCurrentTurn,
      logStoreEvent,
    });

    return true;
  },

  performMainControl: async input => {
    const { performMainControl } = await import("./mainControlHost");
    return performMainControl(input);
  },

  launchWorkspaceSessionTask: async (input) => {
    const { workspace, sessionId, title, prompt, mode: rawMode, callerSessionKey } = input;
    const cleanWorkspace = String(workspace || "").trim();
    if (!cleanWorkspace) {
      return { ok: false, errorCode: "WORKSPACE_REQUIRED", message: "An open workspace is required." };
    }
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) {
      return { ok: false, errorCode: "INVALID_PROMPT", message: "A non-empty prompt is required." };
    }
    const scopeKey = resolveSessionWorkspaceKey(cleanWorkspace);
    const cleanCallerKey = String(callerSessionKey || "").trim();
    const callerCurrent = captureSessionCaller(get, scopeKey, input);
    if (!callerCurrent()) return staleCaller();
    const mode: "analyze" | "execute" = rawMode === "execute" ? "execute" : "analyze";

    const source = get();
    if (managedCaller(source, cleanCallerKey, input.callerRun?.turnId)) {
      return {
        ok: false,
        errorCode: "RECURSION_DEPTH_EXCEEDED",
        message: "Managed workspace child sessions cannot spawn or message nested child sessions (max recursion depth is 1).",
      };
    }
    const member = input.collaborationMember;
    const caller = parseSessionRuntimeKey(cleanCallerKey);
    const owner = source.sessionsByWorkspace[scopeKey]?.find(s => s.id === caller?.sessionId);
    if (member) {
      const runtime = isSessionRuntimeActive(source, cleanCallerKey) ? source : source.runtimeBySessionKey[cleanCallerKey];
      const batch = runtime?.conversationTurns.find(turn => turn.id === member.parent.turnId)?.collaboration;
      const order = batch?.assignments.find(item => item.taskId === member.taskId);
      if (!input.callerRun || !sameSessionRun(input.callerRun, member.parent) || member.parent.sessionKey !== cleanCallerKey ||
          !owner || owner.planLifecycleEpoch !== member.parent.sessionEpoch || !input.operationId ||
          batch?.state !== "active" || batch.id !== member.batchId || order?.phase !== "queued" ||
          order.attempt !== member.attempt || JSON.stringify(order.targets) !== JSON.stringify(member.targets) ||
          mode !== "analyze" || sessionId != null) {
        return sessionControlFailure("STALE_ASSIGNMENT", "This order is not active in the coordinating turn.");
      }
    }

    // A delegated execution has its own objective. The parent only requested
    // dispatch, so neither its acceptance channel nor its permission mode
    // describes the work expected from the target. Interpret the task before
    // allocating a session, then repeat ownership and admission checks.
    const previousDispatch = input.operationId && source.sessionsByWorkspace[scopeKey]?.some(
      s => s.managedDispatch?.operationId === input.operationId,
    );
    let semanticIntent: SemanticTaskIntent | undefined;
    if (mode === "execute" && !previousDispatch) {
      const intent = await runIntentPreflight({
        input: cleanPrompt, explicitIntent: mode, hasWorkspace: true, delegatedRequest: input.useRequestContext,
        language: source.config.language === "en" ? "en" : "zh",
        mainModeKey: mapLegacyNexusModeToMainMode(source.selectedMainModeKey),
        config: source.config, signal: input.signal, isCurrent: callerCurrent,
        usageOwner: input.callerRun && { sessionKey: cleanCallerKey, turnId: input.callerRun.turnId },
      });
      if (!callerCurrent()) return staleCaller();
      if (!intent) return sessionControlFailure("TASK_INTENT_UNAVAILABLE",
        "The delegated task could not be interpreted. No session was created or started.");
      semanticIntent = intent.semantic;
      if (semanticIntent.mainOperations?.length) return sessionControlFailure("RECURSION_DEPTH_EXCEEDED",
        "A managed session cannot control MAIN or delegate further.");
    }

    let diskSession: Session | null = null;
    if (sessionId != null) {
      const numericId = Number(sessionId);
      if (source.sessionsByWorkspace[scopeKey]?.some(s => s.id === numericId && s.collaborationMember)) {
        return sessionControlFailure("MEMBER_READ_ONLY", "Only the coordinator can assign collaborative work.");
      }
      if (!Number.isSafeInteger(numericId) || numericId <= 0) {
        return { ok: false, errorCode: "SESSION_NOT_FOUND", message: `Session ${sessionId} was not found.` };
      }
      const initialState = get();
      const targetSessionKey = resolveSessionRuntimeKey(scopeKey, numericId);
      if (
        !targetSessionKey ||
        (cleanCallerKey && targetSessionKey === cleanCallerKey) ||
        isSessionRuntimeActive(initialState, targetSessionKey)
      ) {
        return {
          ok: false,
          errorCode: "CANNOT_TARGET_CURRENT_SESSION",
          message: "Cannot send a background task to the currently active or calling session.",
        };
      }
      const inMemory = (initialState.sessionsByWorkspace[scopeKey] || []).find((s) => s.id === numericId);
      if (sessionRequiresHydration(inMemory) && !initialState.runtimeBySessionKey[targetSessionKey]?.isGenerating) {
        let loaded: unknown;
        try {
          loaded = await loadProjectSession(scopeKey, numericId);
        } catch {
          return sessionControlFailure("SESSION_LOAD_FAILED", "Could not read the target session.");
        }
        if (!callerCurrent()) return staleCaller();
        if (!isStoredSessionRecord(loaded, numericId, scopeKey)) {
          return sessionControlFailure("SESSION_NOT_FOUND", "The target session does not exist.");
        }
        diskSession = { ...loaded, id: numericId } as unknown as Session;
        const current = get().sessionsByWorkspace[scopeKey]?.find(s => s.id === numericId);
        if (current !== inMemory || !isCompleteSessionBase(diskSession, targetSessionKey, current)) return staleTarget();
      }
    }

    const state = get();
    const existingSessions = state.sessionsByWorkspace[scopeKey] || [];
    const isSessionLiveBusy = (candidate: Session): boolean => {
      const candidateKey = resolveSessionRuntimeKey(scopeKey, candidate.id);
      if (!candidateKey) return false;
      const runtime = isSessionRuntimeActive(state, candidateKey)
        ? state
        : state.runtimeBySessionKey[candidateKey] ?? candidate.runtimeSnapshot;
      return Boolean(
        getPendingSessionCancellation(candidateKey) ||
        runtime?.isGenerating === true ||
        runtime?.agentStatus === "running" ||
        runtime?.activeActionRequest?.status === "pending" ||
        (isSessionRuntimeActive(state, candidateKey) ? state.abortController : runtime?.abortController) != null,
      );
    };

    const previous = input.operationId ? existingSessions.find(s => s.managedDispatch?.operationId === input.operationId) : undefined;
    if (previous?.managedDispatch) {
      const { turnId, created, mode: previousMode } = previous.managedDispatch;
      const durable = state.config.sessionRecordingEnabled && !previous.recordingDisabled;
      const run = admittedSessionRun(previous, scopeKey, turnId, durable);
      if (!run) return sessionControlFailure("DISPATCH_OUTCOME_UNKNOWN", "Reconcile the earlier dispatch before retrying.");
      return { ok: true, ...run, sessionId: previous.id, created, mode: previousMode,
        title: previous.title, durable, phase: "accepted" };
    }
    if (previousDispatch) return staleTarget();
    if (semanticIntent && (source.config.activeProfile !== state.config.activeProfile ||
        source.config[source.config.activeProfile] !== state.config[state.config.activeProfile])) {
      return sessionControlFailure("PROVIDER_CHANGED", "The selected model changed during task admission. Inspect the active profile and retry.");
    }
    const activeManagedCount = existingSessions.filter(
      (candidate) => Boolean(candidate.managedByParentSessionKey) && isSessionLiveBusy(candidate),
    ).length;

    const now = Date.now();
    const language = state.config.language === "en" ? "en" : "zh";
    let targetSession: Session;
    let targetSessionId: number;
    let targetSessionKey: string;
    let baseRuntime: SessionRuntimeState;
    const isCreated = sessionId == null;

    if (!isCreated) {
      targetSessionId = Number(sessionId);
      targetSessionKey = resolveSessionRuntimeKey(scopeKey, targetSessionId)!;
      if (
        (cleanCallerKey && targetSessionKey === cleanCallerKey) ||
        isSessionRuntimeActive(state, targetSessionKey)
      ) {
        return {
          ok: false,
          errorCode: "CANNOT_TARGET_CURRENT_SESSION",
          message: "Cannot send a background task to the currently active or calling session.",
        };
      }
      const existing = diskSession || existingSessions.find((s) => s.id === targetSessionId);
      if (!existing) {
        return { ok: false, errorCode: "SESSION_NOT_FOUND", message: `Session ${targetSessionId} was not found.` };
      }
      if ((input.callerRun || input.targetEpoch !== undefined) &&
          (!input.targetEpoch || existing.planLifecycleEpoch !== input.targetEpoch)) return staleTarget();
      if (isSessionLiveBusy(existing)) {
        return {
          ok: false,
          errorCode: "SESSION_BUSY",
          message: `Session ${targetSessionId} is currently running or awaiting user approval.`,
        };
      }
      if (
        existing.managedByParentSessionKey &&
        activeManagedCount >= MAX_CONCURRENT_MANAGED_WORKSPACE_SESSIONS
      ) {
        return {
          ok: false,
          errorCode: "MAX_CONCURRENT_MANAGED_SESSIONS_REACHED",
          message: `Reached the limit of ${MAX_CONCURRENT_MANAGED_WORKSPACE_SESSIONS} concurrent active managed workspace sessions.`,
        };
      }
      const ensuredEpoch = existing.planLifecycleEpoch || createPlanLifecycleSessionEpoch(now);
      targetSession = existing.planLifecycleEpoch
        ? existing
        : { ...existing, planLifecycleEpoch: ensuredEpoch };
      const existingRuntime = state.runtimeBySessionKey[targetSessionKey];
      if (existingRuntime && existingRuntime.planLifecycle?.sessionEpoch !== ensuredEpoch) return staleTarget();
      if (existingRuntime && !diskSession && !existingRuntime.transcriptPartial &&
          existingRuntime.conversationTurns.length >= (existing.turnCount ?? 0) &&
          existingRuntime.taskFlow.length >= (existing.messageCount ?? 0)) {
        baseRuntime = existingRuntime;
      } else {
        const affinity = resolveSessionModeAffinity(
          targetSession as SessionModeAffinityLike,
          state.selectedMainModeKey || "main_mode",
        );
        const restoredPatch = buildRestoredSessionRuntimePatch({
          snapshot: targetSession.runtimeSnapshot,
          fallbackState: state,
          workspacePath: scopeKey,
          expectedSessionKey: targetSessionKey,
          expectedSessionEpoch: ensuredEpoch,
          taskFlow: targetSession.messages,
          conversationTurns: targetSession.runtimeSnapshot?.conversationTurns,
          resetPanels: false,
        });
        const emptySnapshot = buildEmptySessionRuntimeSnapshot(state, affinity, {
          sessionKey: targetSessionKey,
          sessionEpoch: ensuredEpoch,
          createdAt: Number(targetSession.updatedAtMs) || now,
        });
        baseRuntime = createSessionRuntimeFromState({
          ...state,
          ...emptySnapshot,
          ...restoredPatch,
          currentWorkspace: scopeKey,
          currentSessionId: targetSessionId,
          isGenerating: false,
          agentStatus: "idle",
          abortController: null,
        });
      }
    } else {
      if (activeManagedCount >= MAX_CONCURRENT_MANAGED_WORKSPACE_SESSIONS) {
        return {
          ok: false,
          errorCode: "MAX_CONCURRENT_MANAGED_SESSIONS_REACHED",
          message: `Reached the limit of ${MAX_CONCURRENT_MANAGED_WORKSPACE_SESSIONS} concurrent active managed workspace sessions.`,
        };
      }
      const usedIds = new Set<number>(
        existingSessions.map((candidate) => Number(candidate.id)).filter((id) => Number.isSafeInteger(id)),
      );
      let candidateId = now;
      while (usedIds.has(candidateId) || candidateId === state.currentSessionId) {
        candidateId += 1;
      }
      targetSessionId = candidateId;
      targetSessionKey = resolveSessionRuntimeKey(scopeKey, targetSessionId)!;
      const planLifecycleEpoch = createPlanLifecycleSessionEpoch(targetSessionId);
      const createdAtIso = new Date(now).toISOString();
      const cleanTitle = String(title || "").trim() || cleanPrompt.replace(/\s+/g, " ").slice(0, 48);
      const affinity = resolveCurrentSessionModeAffinityFromState(state);
      const emptySnapshot = buildEmptySessionRuntimeSnapshot(state, affinity, {
        sessionKey: targetSessionKey,
        sessionEpoch: planLifecycleEpoch,
        createdAt: now,
      });
      targetSession = {
        id: targetSessionId,
        planLifecycleEpoch,
        title: cleanTitle,
        date: createdAtIso,
        updatedAt: createdAtIso,
        updatedAtMs: now,
        active: false,
        managedByParentSessionKey: cleanCallerKey || null,
        ...(member ? { collaborationMember: member } : {}),
        sessionModeAffinity: affinity,
        titleSource: "manual",
        storageStatus: "temporary",
        recordingDisabled: !state.config.sessionRecordingEnabled || (!!member && owner?.recordingDisabled === true),
        messages: [],
        runtimeSnapshot: emptySnapshot,
      };
      baseRuntime = createSessionRuntimeFromState({
        ...state,
        ...emptySnapshot,
        currentWorkspace: scopeKey,
        currentSessionId: targetSessionId,
        isGenerating: false,
        agentStatus: "idle",
        abortController: null,
      });
    }

    const turnId = createWorkspaceRuntimeIdentity("turn", now);
    if (input.operationId) {
      targetSession = { ...targetSession, managedDispatch: { operationId: input.operationId, turnId, created: isCreated, mode } };
    }
    const userBlockId = get()._nextTaskId();
    const userBlock: TaskBlock = {
      id: userBlockId,
      turnId,
      type: "user",
      content: cleanPrompt,
    };
    const turnTitle = targetSession.title || cleanPrompt.replace(/\s+/g, " ").slice(0, 48);
    const effectiveWorkflowMode = mode === "execute" ? "edit" : "chat";
    const newTurn: ConversationTurn = {
      id: turnId,
      workspaceInstructionSource: "managed_session",
      runtimeEngineVersion: "v2",
      userPrompt: cleanPrompt,
      title: turnTitle,
      intentSummary: turnTitle,
      mode: effectiveWorkflowMode,
      intent: mode,
      displayIntent: mode,
      status: "executing",
      summary: "",
      blockIds: [userBlockId],
      collapsed: false,
      processCollapsed: false,
      createdAt: now,
    };
    const nextTaskFlow = [...(baseRuntime.taskFlow || []), userBlock];
    const nextConversationTurns = [...(baseRuntime.conversationTurns || []), newTurn];
    const ensuredLifecycle = baseRuntime.planLifecycle?.sessionKey === targetSessionKey
      ? baseRuntime.planLifecycle
      : createEmptyPlanLifecycleForSession(targetSessionKey, {
          sessionEpoch: targetSession.planLifecycleEpoch,
          now,
        });
    const seededRuntime: SessionRuntimeState = {
      ...baseRuntime,
      fullAccess: false,
      taskFlow: nextTaskFlow,
      conversationTurns: nextConversationTurns,
      currentTurnId: turnId,
      currentTurnState: { ...createDefaultCurrentTurnState(), turnId },
      planLifecycle: ensuredLifecycle,
      isGenerating: true,
      agentStatus: "running",
      abortController: null,
      elapsedTime: 0,
      transcriptLoadedTurns: Math.max(
        Number(baseRuntime.transcriptLoadedTurns) || 0,
        nextConversationTurns.length,
      ),
      transcriptTotalTurns: Math.max(
        Number(baseRuntime.transcriptTotalTurns) || 0,
        nextConversationTurns.length,
      ),
    };

    set((s) => {
      const currentList = s.sessionsByWorkspace[scopeKey] || [];
      const alreadyListed = currentList.some((candidate) => candidate.id === targetSessionId);
      const nextList = alreadyListed
        ? currentList.map((candidate) =>
            candidate.id === targetSessionId
              ? {
                  ...targetSession,
                  active: candidate.active,
                  planLifecycleEpoch: targetSession.planLifecycleEpoch,
                  updatedAt: new Date(now).toISOString(),
                  updatedAtMs: now,
                }
              : candidate
          )
        : [targetSession, ...currentList];
      return {
        sessionsByWorkspace: {
          ...s.sessionsByWorkspace,
          [scopeKey]: nextList,
        },
        runtimeBySessionKey: {
          ...s.runtimeBySessionKey,
          [targetSessionKey]: seededRuntime,
        },
      };
    });

    const {
      sessionGet,
      sessionSet,
      getSessionRuntimeOwnerToken,
      hasSessionRuntimeOwnership,
      getSessionRevisionToken,
      publishOwnerScopedRuntimeProjection,
    } = createSubmitSessionRuntimeController<AppState, SessionRuntimeState>({
      get,
      set,
      runSessionKey: targetSessionKey,
      createRuntimeFromState: createSessionRuntimeFromState,
      pickRuntimePatch: pickSessionRuntimePatch,
      normalizePatch: (patch) =>
        normalizeTaskFlowPatchForConsumedReplyOptions(patch as Record<string, unknown>),
      derivePlanStageFromArtifacts,
      createDefaultCurrentTurnState,
      logStoreEvent,
    });
    const elapsedTimer = startSubmitElapsedTimer({
      sessionGet,
      sessionSet,
      initialElapsedSeconds: 0,
    });
    const registered = get();
    const sessionRegistered = (registered.sessionsByWorkspace[scopeKey] || []).some(
      (candidate) => candidate.id === targetSessionId && candidate.planLifecycleEpoch === targetSession.planLifecycleEpoch,
    );
    if (!sessionRegistered || !hasSessionRuntimeOwnership()) {
      elapsedTimer.dispose();
      logStoreEvent("launch_workspace_session_registration_failed", {
        scopeKey,
        targetSessionId,
        targetSessionKey,
        callerSessionKey: cleanCallerKey || null,
        sessionRegistered,
        hasOwnership: hasSessionRuntimeOwnership(),
      });
      return {
        ok: false,
        errorCode: "SESSION_REGISTRATION_FAILED",
        message: "Failed to register the target workspace session in the store.",
      };
    }
    const currentMainModeKey = mapLegacyNexusModeToMainMode(state.selectedMainModeKey);
    const sendStartedAt = nowMs();

    // The worker stays asynchronous. Only acknowledge its own published,
    // durable run.started record. Bootstrap failure and owner loss also settle
    // this waiter, without retrying an operation with an uncertain outcome.
    const durable = state.config.sessionRecordingEnabled && !targetSession.recordingDisabled;
    type Receipt = Awaited<ReturnType<AppState["launchWorkspaceSessionTask"]>>;
    let settle!: (receipt: Receipt) => void;
    const admission = new Promise<Receipt>(resolve => { settle = resolve; });
    let admitted = false;
    const ownsDispatch = (token?: object) => hasSessionRuntimeOwnership(token) &&
      (admitted || callerCurrent());
    const dispatch = startSubmitAsyncWorkflowRun({
      text: cleanPrompt,
      turnId,
      uiDisplayTurnId: turnId,
      currentImages: [],
      mentionSnapshot: [],
      attachedFilesSnapshot: [],
      runSessionKey: targetSessionKey,
      runWorkspace: cleanWorkspace,
      runSessionId: targetSessionId,
      runScopeKey: scopeKey,
      currentMainModeKey,
      preferredLanguage: language,
      semanticIntent,
      inheritedRestrictions: input.restrictions,
      inheritedApprovals: input.approvalRequired,
      effectiveRunIntent: mode,
      runtimeRunIntent: mode,
      effectiveWorkflowMode,
      effectiveCommandDirective: null,
      effectiveIntentSummary: turnTitle,
      preservePlanState: false,
      shouldContinuePlanIntent: false,
      shouldContinuePreviousTurnIntent: false,
      shouldExecuteOnceFromReplyOption: false,
      currentTurn: null,
      previousTurnContinuationTarget: null,
      existingTurn: null,
      selectedChoiceText: "",
      turnInputContextSignals: {
        imageParts: 0,
        mentionedFilePaths: [],
        attachedFilePaths: [],
        subagentPreference: "unspecified",
        subagentRequirement: "optional",
      },
      options: {
        hidden: false,
        suppressFullAccess: true,
        skipIntentResolution: true,
        resolvedIntent: mode,
        runtimeIntentOverride: mode,
        submissionOriginSessionKey: targetSessionKey,
      },
      isHidden: false,
      createVisibleTurnForHiddenMessage: false,
      nextTaskId: () => get()._nextTaskId(),
      sessionGet,
      sessionSet,
      getSessionRuntimeOwnerToken,
      hasSessionRuntimeOwnership: ownsDispatch,
      getSessionRevisionToken,
      publishOwnerScopedRuntimeProjection: (projection) => {
        const result = publishOwnerScopedRuntimeProjection(projection);
        if (admitted || !result.published || !projection.durableState) return result;
        const record = get().sessionsByWorkspace[scopeKey]?.find(s => s.id === targetSessionId);
        if (!record || record.planLifecycleEpoch !== targetSession.planLifecycleEpoch || !ownsDispatch()) return result;
        const run = admittedSessionRun(record, scopeKey, turnId, durable);
        if (!run || sessionGet().currentTurnId !== turnId) return result;
        admitted = true;
        settle({ ok: true, ...run, sessionId: targetSessionId, title: turnTitle, mode, created: isCreated,
          phase: "accepted", durable });
        return result;
      },
      elapsedTimer,
      markUserContextItemFailed: () => {},
      ingestAttachmentFile,
      readFile,
      readDocument,
      analyzeTabularDocument,
      createAbortController: () => new AbortController(),
      getCurrentHarnessInstanceId,
      readHarnessRunMarker,
      acquireHarnessRunMarker,
      persistHarnessRunMarkerIfOwned,
      getWorkspaceTree,
      refreshWorkspaceAdmission: buildRefreshWorkspaceAdmission(get, []),
      nowMs,
      sendStartedAt,
      getLastTurnToolSummary,
      getLastVisibleTurnAgentSummary,
      persistBootstrapProjection: (projectedState) => persistSubmitRuntimeProjection({
        state: projectedState,
        scopeKey,
        sessionId: targetSessionId,
        sanitizeTaskBlocksForPersist,
        buildRuntimeSnapshot: buildSessionRuntimeSnapshotFromStoreState,
        persistSessionRecord: saveProjectSession,
        isCurrent: ownsDispatch,
        nowMs: Date.now,
      }),
      PLAN_EXECUTION_PROGRESS_DEFAULT_MAX_ITERATIONS,
      PROVIDER_COMPATIBILITY_FORCE_XML_TTL_MS,
      PROVIDER_COMPATIBILITY_NATIVE_RECOVERY_SUCCESS_STREAK,
      sanitizeTaskBlocksForPersist,
      sanitizeAgentMessagesForPersist,
      buildSessionRuntimeSnapshot: buildSessionRuntimeSnapshotFromStoreState,
      normalizeProviderCompatibilityByRuntimeKey,
      compactCompletedTurnAgentMessages,
      normalizeQueuedUserMessage,
      startApprovedPlanExecutionInCurrentTurn,
      logStoreEvent,
    });

    const finish = () => {
      try {
        if (admitted) return;
        elapsedTimer.dispose();
        if (hasSessionRuntimeOwnership() && sessionGet().currentTurnId === turnId && sessionGet().isGenerating) {
          sessionSet({ isGenerating: false, agentStatus: "error", abortController: null });
        }
        settle(callerCurrent()
          ? { ...sessionControlFailure("DISPATCH_OUTCOME_UNKNOWN", "Run admission was not confirmed. Inspect the target before retrying."),
              sessionId: targetSessionId, sessionKey: targetSessionKey, turnId }
          : staleCaller());
      } finally {
        if (member) notifySessionCoordinators();
      }
    };
    void dispatch.then(finish, finish);
    return admission;
  },

  cancelWorkspaceSessionTask: async (input) => {
    const { workspace, sessionId, callerSessionKey, reason: rawReason } = input;
    const cleanWorkspace = String(workspace || "").trim();
    if (!cleanWorkspace) {
      return { ok: false, errorCode: "WORKSPACE_REQUIRED", message: "An open workspace is required." };
    }
    const numericId = Number(sessionId);
    if (!Number.isSafeInteger(numericId) || numericId <= 0) {
      return { ok: false, errorCode: "SESSION_NOT_FOUND", message: `Session ${sessionId} was not found.` };
    }
    const scopeKey = resolveSessionWorkspaceKey(cleanWorkspace);
    const callerCurrent = captureSessionCaller(get, scopeKey, input);
    if (!callerCurrent()) return staleCaller();
    if (managedCaller(get(), input.callerSessionKey, input.callerRun?.turnId)) {
      return sessionControlFailure("MANAGED_CHILD", "A delegated turn cannot cancel another session.");
    }
    const targetSessionKey = resolveSessionRuntimeKey(scopeKey, numericId);
    const cleanCallerKey = String(callerSessionKey || "").trim();
    const initialState = get();
    if (
      !targetSessionKey ||
      (cleanCallerKey && targetSessionKey === cleanCallerKey) ||
      isSessionRuntimeActive(initialState, targetSessionKey)
    ) {
      return {
        ok: false,
        errorCode: "CANNOT_CANCEL_CURRENT_SESSION",
        message: "Cannot cancel the currently active foreground or calling session.",
      };
    }

    const inMemorySession = (initialState.sessionsByWorkspace[scopeKey] || []).find((s) => s.id === numericId);
    const keyedRuntime = initialState.runtimeBySessionKey[targetSessionKey];
    if (!inMemorySession && !keyedRuntime) {
      let diskSession: unknown;
      try { diskSession = await loadProjectSession(scopeKey, numericId); }
      catch { return sessionControlFailure("SESSION_LOAD_FAILED", "Could not read the target session."); }
      if (!callerCurrent()) return staleCaller();
      if (get().sessionsByWorkspace[scopeKey]?.some(s => s.id === numericId) ||
          isSessionRuntimeActive(get(), targetSessionKey) || input.expectedTarget) return staleTarget();
      if (!isStoredSessionRecord(diskSession, numericId, scopeKey)) {
        return { ok: false, errorCode: "SESSION_NOT_FOUND", message: `Session ${numericId} was not found.` };
      }
      return {
        ok: true,
        sessionId: numericId,
        sessionKey: targetSessionKey,
        turnId: null,
        alreadyIdle: true,
      };
    }

    if (!inMemorySession) return staleTarget();
    const latest = get();
    const link = inMemorySession.collaborationMember;
    if (link) {
      const owner = isSessionRuntimeActive(latest, cleanCallerKey) ? latest : latest.runtimeBySessionKey[cleanCallerKey];
      const batch = owner?.conversationTurns?.find(t => t.id === link.parent.turnId)?.collaboration;
      const order = batch?.assignments.find(o => o.taskId === link.taskId);
      if (!order || order.attempt !== link.attempt || batch?.id !== link.batchId ||
          link.parent.sessionKey !== cleanCallerKey || link.parent.sessionEpoch !== input.callerEpoch ||
          !(input.callerRun && sameSessionRun(input.callerRun, link.parent) && batch.state === "active" ||
            input.stoppingBatch === batch.id && batch.state === "stopping")) {
        return sessionControlFailure("COORDINATOR_REQUIRED", "Only the owning collaboration can stop this member.");
      }
    }
    const targetActive = isSessionRuntimeActive(latest, targetSessionKey);
    const runtime = targetActive ? createSessionRuntimeFromState(latest) : latest.runtimeBySessionKey[targetSessionKey];
    const isBusy = Boolean(
      runtime && (
        runtime.isGenerating === true ||
        runtime.agentStatus === "running" ||
        runtime.activeActionRequest?.status === "pending" ||
        runtime.abortController != null
      ),
    );
    const turnId = runtime?.currentTurnId;
    const targetRun = turnId && runtime
      ? normalizeRuntimeV2Checkpoint(runtime.runtimeV2Checkpoints?.[turnId])?.aggregate.run?.identity : undefined;
    if (input.expectedTarget && (!sameSessionRun(targetRun, input.expectedTarget) ||
        targetRun?.sessionKey !== targetSessionKey || inMemorySession.planLifecycleEpoch !== input.expectedTarget.sessionEpoch)) {
      return staleTarget();
    }
    if (!runtime || !isBusy) {
      return {
        ok: true,
        sessionId: numericId,
        sessionKey: targetSessionKey,
        turnId: runtime?.currentTurnId || null,
        alreadyIdle: true,
      };
    }

    if (!turnId || (input.callerRun && !input.expectedTarget) ||
        runtime.planLifecycle?.sessionEpoch !== inMemorySession.planLifecycleEpoch) return staleTarget();

    const language = latest.config.language === "en" ? "en" : "zh";
    const reason = String(rawReason || "canceled_by_workspace_orchestrator").trim() || "canceled_by_workspace_orchestrator";
    const message = language === "en"
      ? `Canceled by workspace orchestrator (${reason}).`
      : `已被工作区协同调度终止（${reason}）。`;
    const ownedActionRequest = runtime.activeActionRequest?.sessionKey === targetSessionKey &&
      runtime.activeActionRequest.turnId === turnId
      ? runtime.activeActionRequest
      : null;
    const ownedMarker = runtime.harnessRunMarker?.sessionKey === targetSessionKey &&
      runtime.harnessRunMarker.turnId === turnId
      ? runtime.harnessRunMarker
      : null;
    const ownerRunId = targetRun?.runId || ownedActionRequest?.runId || getHarnessActionRunId(ownedMarker);
    const ownerParentRunId = ownedActionRequest?.parentRunId || ownedMarker?.parentRunId || null;
    const scopedStateForFence = ({
      ...latest,
      ...runtime,
      currentWorkspace: scopeKey === GLOBAL_CHAT_KEY ? "" : scopeKey,
      currentSessionId: numericId,
    }) as AppState;
    const controlPlaneFence = captureCanceledTurnControlPlaneFence({
      state: scopedStateForFence,
      sessionKey: targetSessionKey,
      turnId,
      runId: ownerRunId,
    });
    const {
      sessionGet,
      sessionSet,
      getSessionRevisionToken,
      hasSessionRuntimeOwnership,
      publishOwnerScopedRuntimeProjection,
    } = createSubmitSessionRuntimeController<AppState, SessionRuntimeState>({
      get,
      set,
      runSessionKey: targetSessionKey,
      createRuntimeFromState: createSessionRuntimeFromState,
      pickRuntimePatch: pickSessionRuntimePatch,
      normalizePatch: (patch) =>
        normalizeTaskFlowPatchForConsumedReplyOptions(patch as Record<string, unknown>),
      derivePlanStageFromArtifacts,
      createDefaultCurrentTurnState,
      logStoreEvent,
    });
    let memberStops: Promise<void> | undefined;
    const cancellationStart = beginSessionCancellation(targetSessionKey, turnId, async () => {
      if (memberStops) await memberStops;
      const result = await commitCanceledTurn({
        sessionKey: targetSessionKey,
        scopeKey,
        sessionId: numericId,
        turnId,
        runId: ownerRunId,
        parentRunId: ownerParentRunId,
        reason,
        message,
        controlPlaneFence,
        nextTaskId: () => get()._nextTaskId(),
        sessionGet,
        getSessionRevisionToken,
        isCurrent: hasSessionRuntimeOwnership,
        persistProjection: (projectedState, options) => persistSubmitRuntimeProjection({
          state: projectedState,
          scopeKey,
          sessionId: numericId,
          sanitizeTaskBlocksForPersist,
          buildRuntimeSnapshot: buildSessionRuntimeSnapshotFromStoreState,
          persistSessionRecord: saveProjectSession,
          isCurrent: options?.isCurrent,
          nowMs: Date.now,
        }),
        publishProjection: publishOwnerScopedRuntimeProjection,
        persistHarnessMarker: settleCanceledTurnHarnessProjection,
        log: logStoreEvent,
        nowMs: Date.now,
      });
      const settledState = sessionGet();
      const terminalSettled = result.disposition.startsWith("already_closed")
        ? hasTurnTerminalConclusion(settledState, targetSessionKey, turnId)
        : hasCanceledTurnTerminalProjection({
            sessionKey: targetSessionKey,
            turnId,
            runtimeEvents: settledState.runtimeEvents,
            taskFlow: settledState.taskFlow,
          });
      if (!terminalSettled && hasSessionRuntimeOwnership() && sessionGet().currentTurnId === turnId) {
        sessionSet({
          isGenerating: false,
          agentStatus: "idle",
          abortController: null,
          activeActionRequest: null,
          pendingReviewResolve: null,
          pendingReviewTaskId: null,
          pendingToolCall: null,
        });
      }
      return {
        sessionKey: targetSessionKey,
        turnId,
        terminalSettled,
        disposition: result.disposition,
      };
    });
    if (cancellationStart.cancellation.turnId !== turnId) return staleTarget();
    if (cancellationStart.started) {
      // Install the exact-turn fence before triggering any synchronous callbacks.
      memberStops = stopCollaborationForTurn(sessionGet, sessionSet, scopeKey, targetSessionKey, turnId);
      runtime.abortController?.abort();
      runtime.pendingReviewResolve?.({ action: "reject" });
      sessionSet((s) => ({
        activeActionRequest: s.activeActionRequest?.turnId === turnId ? null : s.activeActionRequest,
        pendingReviewResolve: null,
        pendingReviewTaskId: null,
        pendingToolCall: null,
      }));
    }

    const settled = await cancellationStart.cancellation.promise.catch(() => null);
    if (!callerCurrent()) return staleCaller();
    if (!settled?.terminalSettled || settled.turnId !== turnId ||
        !hasCanceledTurnTerminalProjection({ sessionKey: targetSessionKey, turnId,
          runtimeEvents: sessionGet().runtimeEvents, taskFlow: sessionGet().taskFlow })) {
      return sessionControlFailure("CANCELLATION_UNCONFIRMED", "The target run did not confirm cancellation.");
    }
    return {
      ok: true,
      sessionId: numericId,
      sessionKey: targetSessionKey,
      turnId,
      ...(targetRun && { sessionEpoch: targetRun.sessionEpoch, runId: targetRun.runId, attemptId: targetRun.attemptId }),
      alreadyIdle: false,
    };
  },

});

export const useAppStore = create<AppState>()(
  persist(
    sessionSyncMiddleware(createAppState),
    {
      name: "local-agent-ide",
      version: LOCAL_PERSIST_SCHEMA_VERSION,
      storage: localPreferencesStorage,
      partialize: (state: AppState) =>
        selectLocalPreferences(state) as Partial<AppState>,
      migrate: (persistedState: unknown): Partial<AppState> =>
        stripLegacyRuntimeFieldsFromPersistedState(
          (persistedState || {}) as Record<string, unknown>,
        ) as Partial<AppState>,
      onRehydrateStorage: () => {
        const startedAt = nowMs();
        logStoreEvent("rehydrate_start", {});
        return (state, error) => {
        if (error || !state) {
          logStoreEvent("rehydrate_done", {
            ok: false,
            elapsedMs: Math.round(nowMs() - startedAt),
            error: error instanceof Error ? error.message : error ? String(error) : "missing_state",
          });
          return;
        }

        const hydratedTaskFlow = sanitizeTaskBlocksForPersist(state.taskFlow || []);
        syncTaskIdCounterFromBlocks(hydratedTaskFlow);
        logStoreEvent("rehydrate_done", {
          ok: true,
          elapsedMs: Math.round(nowMs() - startedAt),
          taskFlowBlocks: hydratedTaskFlow.length,
          agentMessages: (state.agentMessages || []).length,
          conversationTurns: (state.conversationTurns || []).length,
          sessions: Object.values(state.sessionsByWorkspace || {}).reduce((count, sessions) => count + (Array.isArray(sessions) ? sessions.length : 0), 0),
          currentWorkspace: state.currentWorkspace || "global",
          currentSessionId: state.currentSessionId ?? null,
        });
        const uncleanRestart = consumePendingUncleanRestartDiagnostic();
        if (uncleanRestart) {
          const marker = uncleanRestart.marker;
          const details = {
            previousInstanceId: uncleanRestart.previousInstanceId,
            detectedAt: uncleanRestart.detectedAt,
            sessionKey: marker.sessionKey,
            workspace: marker.workspace,
            sessionId: marker.sessionId,
            turnId: marker.turnId,
            runtimeIntent: marker.runtimeIntent,
            workflowMode: marker.workflowMode,
            planStage: marker.planStage,
            isPlanApproved: marker.isPlanApproved,
            iteration: marker.iteration,
            maxIterations: marker.maxIterations,
            activeStreamId: marker.activeStreamId,
            streamStatus: marker.streamStatus,
            streamChunkCount: marker.streamChunkCount,
            streamByteCount: marker.streamByteCount,
            latestTool: marker.latestTool,
            latestToolTarget: marker.latestToolTarget,
            lastStreamError: marker.lastStreamError,
            lastUpdatedAt: marker.updatedAt,
          };
          logStoreEvent("unclean_restart_detected", details);
          const restoredMarker = normalizeHarnessRunMarker({
            ...marker,
            status: "paused",
            closedAt: Date.now(),
            closeReason: "application_restarted",
          }) || marker;
          const applyUncleanRestartTelemetry = () => {
            try {
              useAppStore.setState((s: AppState) => ({
                harnessRunMarker: restoredMarker,
                agentStatus: "idle",
                isGenerating: false,
                abortController: null,
                pendingReviewResolve: null,
                pendingReviewTaskId: null,
                pendingToolCall: null,
                activeActionRequest: null,
                conversationTurns: s.conversationTurns.map((turn) =>
                  turn.id === marker.turnId &&
                  (turn.status === "planning" || turn.status === "executing" || turn.status === "awaiting_approval")
                    ? {
                        ...turn,
                        status: "paused",
                        summary: turn.summary || "Application restarted; resume from the last checkpoint.",
                        elapsedTime: Math.max(
                          0,
                          Number(turn.elapsedTime) || 0,
                          Number(s.elapsedTime) || 0,
                        ),
                      }
                    : turn
                ),
                runtimeEvents: appendRuntimeEvent(s.runtimeEvents, withEventSchema({
                  type: "harness.telemetry",
                  threadId: marker.sessionKey || resolveSessionRuntimeKey(resolveSessionWorkspaceKey(s.currentWorkspace), s.currentSessionId) || "default",
                  turnId: marker.turnId || undefined,
                  runId: marker.activeRunId || marker.runId || undefined,
                  parentRunId: marker.activeParentRunId || marker.parentRunId || null,
                  timestampMs: Date.now(),
                  telemetry: {
                    name: "unclean_termination",
                    details,
                  },
                })),
              }));
            } catch (stateError) {
              logStoreEvent("unclean_restart_state_apply_failed", {
                error: stateError instanceof Error ? stateError.message : String(stateError),
              });
            }
          };
          if (typeof queueMicrotask === "function") {
            queueMicrotask(applyUncleanRestartTelemetry);
          } else {
            setTimeout(applyUncleanRestartTelemetry, 0);
          }
          if (marker.workspace) {
            void invoke("record_session_failure", {
              stepId: "unclean_termination",
              toolCall: marker.latestTool || marker.activeStreamId || "runtime",
              stderr: JSON.stringify(details),
              verification: "MAIN restarted before the active run closed cleanly.",
              workspace: marker.workspace,
            }).catch((reflectionError) => {
              logStoreEvent("unclean_restart_reflection_failed", {
                error: reflectionError instanceof Error ? reflectionError.message : String(reflectionError),
              });
            });
          }
        }
        };
      },
    // Merge persisted data back into the default state on hydration,
    // so newly-added fields get their defaults instead of being undefined.
    merge: (persisted, current) => {
      const persistedState = (persisted as Partial<AppState> & {
        selectedAgentKey?: string;
        selectedNexusModeKey?: string;
        activeStudioAgentKey?: unknown;
        gameStudioInitialized?: unknown;
        pendingSlashCommand?: unknown;
        rightPanelTab?: unknown;
        showTaskCenterPanel?: unknown;
        taskCenter?: unknown;
        taskCenterActiveTaskId?: unknown;
        geminiExtensions?: unknown;
        extensionMcpDiscovery?: unknown;
      }) || {};
      const {
        showTaskCenterPanel: _legacyShowTaskCenterPanel,
        taskCenter: _legacyTaskCenter,
        taskCenterActiveTaskId: _legacyTaskCenterActiveTaskId,
        selectedNexusModeKey: legacySelectedNexusModeKey,
        selectedAgentKey: legacySelectedAgentKey,
        activeStudioAgentKey: _legacyActiveStudioAgentKey,
        gameStudioInitialized: _legacyGameStudioInitialized,
        pendingSlashCommand: _legacyPendingSlashCommand,
        geminiExtensions: _retiredGeminiExtensions,
        extensionMcpDiscovery: _retiredExtensionMcpDiscovery,
        ...persistedStateWithoutTaskCenter
      } = persistedState;
      const persistedConfig = stripLegacyConfigFields(persistedState.config) ?? {};
      const normalizedSessionsByWorkspace = normalizeSessionsByWorkspace(persistedState.sessionsByWorkspace);
      const hydratedCurrentWorkspace =
        typeof persistedState.currentWorkspace === "string"
          ? persistedState.currentWorkspace
          : current.currentWorkspace;
      const hydratedCurrentScopeKey = resolveSessionWorkspaceKey(hydratedCurrentWorkspace);
      const persistedCurrentSessionId =
        typeof persistedState.currentSessionId === "number" && Number.isFinite(persistedState.currentSessionId)
          ? persistedState.currentSessionId
          : null;
      const hasHydratedCurrentSession =
        persistedCurrentSessionId != null &&
        (normalizedSessionsByWorkspace[hydratedCurrentScopeKey] || []).some(
          (session) => session.id === persistedCurrentSessionId,
        );
      const hydratedCurrentSession = hasHydratedCurrentSession
        ? (normalizedSessionsByWorkspace[hydratedCurrentScopeKey] || []).find(
            (session) => session.id === persistedCurrentSessionId,
          ) || null
        : null;
      const normalizedHydratedRuntime = hasHydratedCurrentSession
        ? normalizeSessionRuntimeSnapshot({
            ...persistedState,

          }, {

            coldRestore: true,
            workspacePath: hydratedCurrentScopeKey,
            expectedSessionKey: resolveSessionRuntimeKey(
              hydratedCurrentScopeKey,
              hydratedCurrentSession?.id || null,
            ),
            expectedSessionEpoch: hydratedCurrentSession?.planLifecycleEpoch || null,
          })
        : undefined;

      const selectedMainModeKey = mapLegacyNexusModeToMainMode(
        persistedState.selectedMainModeKey ||
          legacySelectedNexusModeKey ||
          legacySelectedAgentKey,
      );
      const rightPanelTab = hasHydratedCurrentSession
        ? normalizeStoredRightPanelTab(persistedState.rightPanelTab)
        : "plan";
      const cloudState = normalizeCloudServerState({
        cloud: {
          ...current.config.cloud,
          ...((persistedConfig as any).cloud ?? {}),
        },
        cloudServers: (persistedConfig as any).cloudServers,
        activeCloudServerId: (persistedConfig as any).activeCloudServerId,
      });
      const localConfig = normalizeLocalConfig(
        (persistedConfig as any).local,
        current.config.local,
      );
      const hydratedTaskFlow = normalizedHydratedRuntime?.taskFlow || [];
      return {
        ...current,
        ...persistedStateWithoutTaskCenter,
        skills: normalizePersistedSkills(persistedState.skills ?? current.skills),
        externalSkillSelections: normalizeExternalSkillSelections(persistedState.externalSkillSelections),
        externalSkillSources: normalizeExternalSkillSources(persistedState.externalSkillSources),
        config: {
          ...current.config,
          // Rehydrate only supported fields. Retired integrations must not be re-persisted.
          ...Object.fromEntries(Object.entries(persistedConfig).filter(([key]) => Object.prototype.hasOwnProperty.call(current.config, key))),
          responseLanguagePolicy: normalizeResponseLanguagePolicy((persistedConfig as any).responseLanguagePolicy),
          local: localConfig,
          cloud: cloudState.cloud,
          cloudServers: cloudState.cloudServers,
          activeCloudServerId: cloudState.activeCloudServerId,
          cloudExperimentalLoginEnabled: CLOUD_EXPERIMENTAL_LOGIN_AVAILABLE,
          promptLanguageStrategy:
            (persistedConfig as any).promptLanguageStrategy === "english_core_localized_output"
              ? (persistedConfig as any).promptLanguageStrategy
              : current.config.promptLanguageStrategy,
          themeMode: normalizeThemeMode((persistedConfig as any).themeMode),
          ...normalizeThemeConfigFields(
            persistedConfig as Record<string, unknown>,
            (persistedConfig as any).theme,
          ),
          appIconVariant: normalizeAppIconVariant((persistedConfig as any).appIconVariant),
          toolPermissionPolicy: normalizeToolPermissionPolicy((persistedConfig as any).toolPermissionPolicy),
          mcpRouting: normalizeMcpRoutingConfig((persistedConfig as any).mcpRouting),
          unityOfficialMcpEnabled: persistedConfig.unityOfficialMcpEnabled === true,
          sessionRecordingEnabled: (persistedConfig as any).sessionRecordingEnabled ?? current.config.sessionRecordingEnabled,
          debugRecordFullTurnProcess: (persistedConfig as any).debugRecordFullTurnProcess === true,
          experimentalOmlxFirstResponse: persistedConfig.experimentalOmlxFirstResponse === true,
          eventStreamMode: normalizeEventStreamMode(
            (persistedConfig as any).eventStreamMode,
            current.config.eventStreamMode,
          ),
          toolFeedbackFormat: normalizeToolFeedbackFormat(
            (persistedConfig as any).toolFeedbackFormat,
            current.config.toolFeedbackFormat,
          ),
          reasoningDisplay: normalizeReasoningDisplay(
            (persistedConfig as any).reasoningDisplay,
            current.config.reasoningDisplay,
          ),
        },
        sessionsByWorkspace: normalizedSessionsByWorkspace,
        mcpServers: normalizeMcpServers(persistedState.mcpServers),
        managedProjectRulesByWorkspace: Object.fromEntries(Object.entries(persistedState.managedProjectRulesByWorkspace || {})
          .filter(([, preference]: [string, any]) =>
            preference && /^[a-f0-9]{64}$/.test(preference.blockDigest) && ["en", "zh"].includes(preference.locale))),
        managedProjectRulesReviewNeeded: {},
        mcpDiscoveredTools: [],
        mcpToolServerMap: {},
        runtimeBySessionKey: {},
        workspaces: normalizeWorkspaceEntries(
          (persistedState as Partial<AppState>).workspaces,
          normalizedSessionsByWorkspace,
          hydratedCurrentWorkspace,
        ),
        activeSessionByWorkspace: persistedState.activeSessionByWorkspace || {},
        taskFlow: hydratedTaskFlow,
        runtimeEvents: normalizedHydratedRuntime?.runtimeEvents || [],
        harnessRunMarker: normalizedHydratedRuntime?.harnessRunMarker || null,
        agentMessages: normalizedHydratedRuntime?.agentMessages || [],
        conversationTurns: normalizedHydratedRuntime?.conversationTurns || [],
        selectedWorkspace: persistedState.selectedWorkspace || persistedState.currentWorkspace || current.selectedWorkspace,
        selectedMainModeKey,

        workspaceTurnQueue: normalizedHydratedRuntime?.workspaceTurnQueue || null,
        workspaceInstructionLedger: normalizedHydratedRuntime?.workspaceInstructionLedger || [],
        transcriptPartial: normalizedHydratedRuntime?.transcriptPartial === true,
        transcriptLoadedTurns: Math.max(
          0,
          Number(normalizedHydratedRuntime?.transcriptLoadedTurns) || 0,
        ),
        transcriptTotalTurns: Math.max(
          0,
          Number(normalizedHydratedRuntime?.transcriptTotalTurns) || 0,
        ),
        lockedComposerIntent: sanitizeHydratedLockedComposerIntent(
          persistedState.lockedComposerIntent,
        ) as MainIntentShortcut | null,
        rightPanelTab,
        currentSessionId: hasHydratedCurrentSession ? persistedCurrentSessionId : null,
        currentTurnId: normalizedHydratedRuntime?.currentTurnId || null,
        currentTurnState: createDefaultCurrentTurnState(),
        planArtifacts: normalizedHydratedRuntime?.planArtifacts || [],
        planTasks: normalizedHydratedRuntime?.planTasks || [],
        planExecutionEvidenceLedger: normalizedHydratedRuntime?.planExecutionEvidenceLedger || [],
        planExecutionEvidenceCount: normalizedHydratedRuntime?.planExecutionEvidenceCount || 0,
        planAutoResumeCount: normalizedHydratedRuntime?.planAutoResumeCount || 0,
        planExecutionProgressSnapshot: normalizedHydratedRuntime?.planExecutionProgressSnapshot || null,
        planStage: normalizedHydratedRuntime?.planStage || "idle",
        isPlanApproved: normalizedHydratedRuntime?.isPlanApproved === true,

        pendingPlanApprovalHandoff: null,
        showPlanPanel: hasHydratedCurrentSession ? persistedState.showPlanPanel === true : false,
        showDiff: hasHydratedCurrentSession ? persistedState.showDiff === true : false,
        showTerminal: hasHydratedCurrentSession ? persistedState.showTerminal === true : false,
        showFilePanel: hasHydratedCurrentSession ? persistedState.showFilePanel === true : false,
        selectedDiffTaskId: hasHydratedCurrentSession ? persistedState.selectedDiffTaskId ?? null : null,
        agentStatus: "idle",
        isGenerating: false,
        abortController: null,
        pendingReviewResolve: null,
        pendingReviewTaskId: null,
        activeActionRequest: normalizedHydratedRuntime?.activeActionRequest || null,
        rulesDraftReview: normalizedHydratedRuntime?.rulesDraftReview || null,
        pendingToolCall: null,
        fullAccess: false,
        autoApproveTools: false,
        autoApproveToolScopes: [],
        preferSubagents: normalizedHydratedRuntime?.preferSubagents === true,
        webSearchEnabled: hasHydratedCurrentSession ? persistedState.webSearchEnabled === true : false,
        webSearchProvider: hasHydratedCurrentSession
          ? normalizeWebSearchProvider(persistedState.webSearchProvider)
          : DEFAULT_WEB_SEARCH_PROVIDER,
        webSearchSelection: hasHydratedCurrentSession
          ? normalizeSessionWebSearchSelection(
              persistedState.webSearchSelection,
              persistedState.webSearchSelection === undefined ? persistedState.webSearchProvider : undefined,
            )
          : FOLLOW_DEFAULT_WEB_SEARCH_SELECTION,
        readOnlyAutoApproveForSession: false,
        pendingRunDecision: null,
        pendingRunDecisionResolver: null,
        executionConsentPolicy: "ask_per_turn",
        currentTurnExecutionConsent: { turnId: null, granted: false },
        approvedLocalFileReadPaths: [],
        approvedShellPermissionRules: [],
        messages: [],
        elapsedTime: 0,
      };
    },
  }
  )
);

installRuntimeV2ExecutionDecisionReplay(useAppStore);

export function bindWorkspaceSession(sessionKey: string, sessionEpoch: string, modelId?: string) {
  return bindSessionActions({
    sessionKey, sessionEpoch, modelId,
    get: useAppStore.getState,
    set: useAppStore.setState,
    pick: pickSessionRuntimePatch,
    createActions: createAppState,
  });
}

async function requestSemanticTurnMetadata(params: {
  input: string;
  intent: ResolvedRunIntent;
  language: "zh" | "en";
  config: AppConfig;
  usageOwner: ProviderUsageOwner;
  contextSignals?: TurnInputContextSignals;
  priorTurnContext?: {
    userPrompt: string;
    title: string;
    summary: string;
  };
}): Promise<SemanticTurnMetadata | null> {
  let settleUsage: ReturnType<typeof beginProviderUsageAttempt> | undefined;
  try {
    const isCloud = params.config.activeProfile === "cloud";
    const ac = isCloud ? params.config.cloud : params.config.local;
    const endpoint = isCloud ? (params.config.cloud.endpoint || "") : params.config.local.endpoint;
    const model = ac.model;
    const provider = isCloud ? params.config.cloud.provider : params.config.local.provider;
    const cloudProtocol = normalizeCloudProtocol(isCloud ? params.config.cloud.protocol : "openai");
    const cloudExperimentalLoginEnabled = CLOUD_EXPERIMENTAL_LOGIN_AVAILABLE;
    const cloudAuthMode = isCloud && cloudExperimentalLoginEnabled
      ? params.config.cloud.auth?.mode ?? "api_key"
      : "api_key";
    const cloudApiFormat = resolveEffectiveCloudApiFormat({
      protocol: isCloud ? params.config.cloud.protocol : "openai",
      apiFormat: isCloud ? params.config.cloud.apiFormat : "chat_completions",
      authMode: cloudAuthMode,
    });
    const cloudTokenRef = cloudExperimentalLoginEnabled ? params.config.cloud.auth?.tokenRef : undefined;
    if (!model || (!endpoint && cloudAuthMode !== "gemini_google_oauth")) return null;
    const contextLines = buildSemanticMetadataContextLines({
      signals: params.contextSignals || {},
      language: params.language,
    });

    const msgs: Array<{ role: "system" | "user"; content: string }> = [
      {
        role: "system",
        content: [
          "You are MAIN's hidden semantic title generator.",
          "Return strict JSON only. No markdown, no prose, no code fences.",
          "This is a tiny background UI-label task, not the main conversation.",
          "Infer the user's actual task intent from the raw input.",
          "When prior-turn context is supplied, treat the raw input as a continuation in the same conversation and resolve short references such as 'continue fixing' from that context.",
          "Never describe the input as a first message, mention system prompts, or expose your title-generation analysis.",
          "If image/file context is listed, use it to infer the task subject. Do not ignore screenshots, attachments, or @ files.",
          "Ignore usernames, timestamps, transcript prefixes, copied meta text, and reasoning-style wording.",
          "Generate:",
          "- title: short clean UI title for sidebar / ExecutionCapsule, plain text only, no quotes, no markdown, no intent prefix.",
          "- summary: one concise user-facing summary of the real intent, plain text only.",
          "Keep the output in the user's language.",
          "JSON shape:",
          "{\"title\":\"修正标题同步逻辑\",\"summary\":\"调整 sidebar 与 ExecutionCapsule 的标题与摘要生成逻辑\"}",
        ].join("\n"),
      },
      {
        role: "user",
        content: [
          `Resolved intent: ${params.intent}`,
          `Preferred language: ${params.language}`,
          ...(contextLines.length > 0 ? ["Provided context:", ...contextLines] : []),
          ...(params.priorTurnContext
            ? [
                "Prior turn in this same conversation:",
                `- User request: ${params.priorTurnContext.userPrompt}`,
                `- Turn title: ${params.priorTurnContext.title}`,
                `- Outcome summary: ${params.priorTurnContext.summary}`,
              ]
            : []),
          `Raw user input: ${params.input.slice(0, 800)}`,
          "Return strict JSON now.",
        ].join("\n"),
      },
    ];
    const isAnthropicCloud = isCloud && cloudProtocol === "anthropic";
    const isGeminiCloud = isCloud && cloudProtocol === "gemini";
    let url: string;
    let body: Record<string, unknown>;
    let headers: Record<string, string>;

    if (provider === "Ollama") {
      url = `${endpoint.replace("/v1", "")}/api/chat`;
      body = { model, messages: msgs, stream: false };
      headers = { "Content-Type": "application/json" };
    } else if (isAnthropicCloud) {
      url = buildCloudMessagesApiUrl(endpoint, "anthropic");
      body = buildAnthropicRequestBody({
        messages: msgs,
        model,
        maxTokens: 120,
        stream: false,
      });
      headers = buildCloudHeaders("anthropic", ac.apiKey, true, params.config.cloud.customHeaders, cloudAuthMode);
    } else if (isGeminiCloud) {
      const request = buildGeminiRequestForAuthMode(endpoint, {
        messages: msgs,
        model,
        maxTokens: 120,
      }, cloudAuthMode);
      url = request.url;
      body = request.body;
      headers = buildCloudHeaders("gemini", ac.apiKey, true, params.config.cloud.customHeaders, cloudAuthMode);
    } else {
      url = buildCloudMessagesApiUrl(endpoint, "openai", cloudApiFormat);
      body = cloudApiFormat === "responses"
        ? {
            model,
            ...(extractOpenAiResponsesInstructions(msgs as Array<{ role: "system" | "user"; content: string }>) ? {
              instructions: extractOpenAiResponsesInstructions(msgs as Array<{ role: "system" | "user"; content: string }>),
            } : {}),
            input: buildOpenAiResponsesInputCandidates(msgs as Array<{ role: "system" | "user"; content: string }>)[0].input,
            ...buildOpenAiResponsesRequestExtras({
              disableResponseStorage: params.config.cloud.disableResponseStorage,
              reasoningEffort: "none",
            }),
            ...(cloudAuthMode === "openai_chatgpt_oauth" ? { user_prompt_id: "main-turn-metadata" } : {}),
          }
        : {
            model, messages: msgs, stream: false, max_tokens: 120,
            ...buildOpenAiCompatibleReasoningRequestExtras({
              ...deriveStreamSettings(params.config),
              reasoningRequest: "off",
            }, 120),
          };
      headers = buildCloudHeaders("openai", ac.apiKey, true, params.config.cloud.customHeaders, cloudAuthMode);
    }

    let j: any;
    if (isCloud) {
      settleUsage = beginProviderUsageAttempt(params.usageOwner);
      const result = await invoke<string>("proxy_request", {
        url,
        method: "POST",
        headers,
        body: JSON.stringify(body),
        authMode: cloudAuthMode,
        tokenRef: cloudTokenRef,
      });
      const contentType = (result.match(/^__CONTENT_TYPE__:(.*)\n/) || [])[1]?.trim() || "";
      if (contentType.includes("text/event-stream")) {
        j = parseOpenAiResponsesSsePayload(result.replace(/^__CONTENT_TYPE__:.*\n/, ""));
        settleUsage(extractProviderTokenUsage(j));
        const { status } = resolveOpenAiResponsesTerminalState(j);
        if (status === "failed" || status === "incomplete" || status === "in_progress") return null;
      } else {
        j = JSON.parse(result);
        settleUsage(extractProviderTokenUsage(j));
      }
    } else {
      const r = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
      if (!r.ok) return null;
      j = await r.json();
    }

    const rawText = provider === "Ollama"
      ? j.message?.content?.trim()
      : isAnthropicCloud
        ? extractAnthropicResponseText(j).trim()
        : isGeminiCloud
          ? extractGeminiResponseText(j).trim()
          : extractOpenAiResponseText(j, cloudApiFormat).trim();

    const rawReasoningText = provider === "Ollama"
      ? String(
          j.message?.reasoning_content ||
          j.message?.reasoning ||
          j.message?.thinking ||
          j.message?.thought ||
          "",
        ).trim()
      : !isAnthropicCloud && !isGeminiCloud
      ? String(
          j.choices?.[0]?.message?.reasoning_content ||
          j.choices?.[0]?.message?.reasoning ||
          j.reasoning_content ||
          j.reasoning ||
          "",
        ).trim()
      : "";

    const titleParse = parseIntentTitleCandidate({
      content: rawText || "",
      reasoning: rawReasoningText,
    });
    const parsedMetadata = titleParse.metadata;
    if (!parsedMetadata) {
      if (!isCloud) {
        logStoreEvent("semantic_title_local_fallback_used", {
          provider,
          model,
          reason: titleParse.failureReason || "unparseable_title_output",
          contentChars: String(rawText || "").length,
          reasoningChars: rawReasoningText.length,
        });
      }
      return null;
    }
    return normalizeSemanticTurnMetadata(parsedMetadata, {
      input: params.input,
      intent: params.intent,
      language: params.language,
      contextSignals: params.contextSignals,
    });
  } catch {
    return null;
  } finally {
    settleUsage?.();
  }
}

// ── Selector Helpers ──────────────────────────────────────────────────

export {
  resolveRuntimeLaneKey,
  resolveContextMemoryStateForRuntimeLane,
  normalizeTurnRuntimePhase,
  makeTurnRuntimePhase,
  resolveConversationTurnIntent,
  getIntentPolicy,
  normalizePlanExecutionProgressSnapshot,
  resolveStreamingAssistantDisplay,
};
export type { CommandDirective };
export type { ResolvedRunIntent };
export type { TurnRuntimePhase };
export type { ExecuteRecoveryMode };
export type { AttachedFile };
