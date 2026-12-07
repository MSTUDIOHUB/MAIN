import { appendRuntimeV2GuidanceHistory } from "../../lib/runtime-v2/guidance";
import { createTerminalCredentialProjection, projectTerminalCredentialModelMessages } from "../../lib/terminalCredentialHistory";
import { boundReadOnlyHistory } from "./readOnlyHistory";
import { beginCapsuleModelActivity } from "../../lib/capsuleLiveActivity";
import { buildCapsuleModelActivityContext } from "../../lib/capsuleModelContext";
import { runtimeV2TranscriptSkillGuidanceWindows } from "./executionProviderSkillTranscript";
import { runtimeV2MainProviderContextAudit, runtimeV2ProviderTimingLogger } from "./providerContextAudit";
import { computeContextBudgets, estimateMessagesTokens, estimateTokens } from "../../lib/contextTrim";
import {
  ensureOmlxOutboundCacheCompatibility,
  estimateOmlxOutboundMessageTokens,
  hasNonLeadingMainDynamicSystemMessage,
  projectOmlxOutboundMessages,
} from "../../lib/omlxOutboundCacheCompatibility";
import {
  deriveBudgetedStreamSettings,
  deriveProviderAdapterCapabilities,
} from "../../lib/providerLaneSettings";
import { acquireModelLane } from "../../lib/modelLaneCoordinator";
import { buildCompactRuntimeV2ConcludeConversation } from "./executionConcludeContext";
import {
  streamChatCompletion,
  type OpenAiToolChoice,
} from "../../lib/streaming";
import { runtimeV2ExecutionEditorGuidance } from "./executionEditorGuidance";
import { runtimeV2UnityCompilerDecision } from "../../lib/runtime-v2/unityRepairLoop";
import { runtimeV2DeclaredUnityPlayModeInstruction } from "../../lib/runtime-v2/unityPlayMode";
import { RUNTIME_V2_EDITOR_READ_TOOL_NAMES, UNITY_GAME_VIEW_TOOL } from "../../lib/runtime-v2/workspaceReadPolicy";
import { runtimeV2GameViewRequestContext, withRuntimeV2GameViewFallback } from "./executionUnityGameView";
import type { ToolDefinition } from "../../lib/toolSchemas";
import { deriveUnityCompilation } from "../../lib/runtime-v2/unityCompilation";
import {
  formatRuntimeV2TurnTasksAnchor,
  normalizeProviderResponseV1,
  runtimeV2DirectExecuteContractCoverage,
  runtimeV2PublicProgressCommentary,
  latestRuntimeV2ProactiveSkipReason,
  type RuntimeV2Command,
  type RuntimeV2NormalizedProviderResult,
  type RuntimeV2ProviderRecoveryPressure,
} from "../../lib/runtime-v2";
import {
  appendRuntimeV2ProviderFeedbackHistory,
  aggregateForCurrentTurn,
  compactTextEnvelopeCatalog,
  containsProviderTextEnvelopePrompt,
  deriveRuntimeV2ProviderEffectFacts,
  materializedRuntimeV2SourceCoverage,
  preferredFiniteValidationCommand,
  providerHistory,
  recordApprovedPlanContext,
  restoreRuntimeV2ProviderRecoveryHistory,
  type RuntimeV2ExecutionPortsInput,
  type RuntimeV2LiveExecutionState,
} from "./executionContext";
import {
  prioritizeRuntimeV2ProviderToolDefinitions,
} from "./executionProviderTools";
import {
  collectOutboundRejectedActionIdentities,
  shouldPruneAlternativeRecoveryExamples,
} from "./executionProviderFeedback";
import { projectFiniteValidationCommands, projectValidationRecoveryReceipt } from "./executionProviderContext";
import {
  deriveRuntimeV2ExecutionContract,
} from "./executionContract";
import { deriveRuntimeV2ExecutionContractAdvance } from "./executionContractAdvance";
import {
  deriveRuntimeV2ValidationCorrectionWindow,
} from "./executionValidationCorrection";
import {
  providerModeInstruction,
} from "./executionProviderInstruction";
import {
  RUNTIME_V2_EXECUTION_ACTIONLESS_CHAR_LIMIT,
  RUNTIME_V2_EXECUTION_REASONING_ONLY_CHAR_LIMIT,
  RUNTIME_V2_EXECUTION_REASONING_ONLY_TIMEOUT_MS,
  RUNTIME_V2_EXECUTION_REQUIRED_ACTIONLESS_CHAR_LIMIT,
  beginRuntimeV2ActionReasoningScope,
  buildRuntimeV2ConcludePrompt,
  canRuntimeV2RequestConcludeWithProse,
  providerMessageChars,
  runtimeV2CurrentToolSurfaceInstruction,
  runtimeV2ExecutionEffectiveToolChoice,
  runtimeV2ExecutionProviderOutputTokenLimit,
  runtimeV2ExecutionReasoningRequest,
  runtimeV2ProviderOutputWasTruncated,
  runtimeV2ProviderWireShape,
  runtimeV2RecoveryRequiresStructuredAction,
  shouldRetryRuntimeV2WithoutReasoning,
} from "./executionProviderRequestPolicy";
import {
  createRuntimeV2RetryMessageRebuilder,
  createRuntimeV2WireCallbacks,
  retryRuntimeV2ProviderLanguageMismatch,
  suppressMismatchedToolCommentary,
} from "./executionProviderLanguageRetry";
import { createRuntimeV2ExecuteRequestAssembler } from "./executionProviderRequestContext";
import { ASK_USER_QUESTIONS } from "./executionQuestionControl";

export * from "./executionProviderRequestPolicy";

export { providerModeInstruction, runtimeV2EditableSourceAnchor } from "./executionProviderInstruction";

interface RuntimeV2ProviderRequestInput {
  live: RuntimeV2LiveExecutionState;
  ports: RuntimeV2ExecutionPortsInput;
  command: RuntimeV2Command;
  tools: ToolDefinition[];
  textEnvelope: boolean;
  toolChoice: OpenAiToolChoice | null;
  signal: AbortSignal;
  timeoutMs?: number;
  deferPresentationCleanup?: (cleanup: () => void) => void;
}

type RuntimeV2ProviderRequestResult = RuntimeV2NormalizedProviderResult & {
  /** Consumed by the provider port after it admits the normalized tool call. */
  readonly reasoningActionScope?: string;
};
export async function requestRuntimeV2ProviderOnce(
  input: RuntimeV2ProviderRequestInput,
): Promise<RuntimeV2ProviderRequestResult> {
  const activity = beginCapsuleModelActivity(input.command.run, input.command.idempotencyKey, input.signal);
  let deferred = false;
  try {
    const result = await withRuntimeV2GameViewFallback(input.ports, input.command, input.signal, () => performRuntimeV2ProviderRequest(input, activity));
    if (input.deferPresentationCleanup && !input.signal.aborted && !input.textEnvelope &&
        runtimeV2PublicProgressCommentary(result)) {
      input.deferPresentationCleanup(activity.finish);
      deferred = true;
    }
    return result;
  } finally {
    if (!deferred) activity.finish();
  }
}

async function performRuntimeV2ProviderRequest(
  input: RuntimeV2ProviderRequestInput,
  activity: ReturnType<typeof beginCapsuleModelActivity>,
): Promise<RuntimeV2ProviderRequestResult> {
  const state = input.ports.get();
  const budget = input.ports.context.runtimeContextBudget;
  const settings = deriveBudgetedStreamSettings(state.config, budget);
  const adapterCapabilities = deriveProviderAdapterCapabilities(
    settings,
  );
  input.live.latestProviderAssistantReasoning = null;
  input.live.latestProviderRequestSkillGuidanceWindows = [];
  const requestMode = String(input.command.payload.mode || "").trim();
  let streamedText = "";
  const aggregate = aggregateForCurrentTurn(input.ports);
  const gameView = runtimeV2GameViewRequestContext(input.ports, input.command, aggregate);
  const approvedPlan = recordApprovedPlanContext(input.ports, aggregate);
  const projectValidationReceipt = projectValidationRecoveryReceipt(aggregate);
  const compilerDecision = runtimeV2UnityCompilerDecision(aggregate);
  const compilerRecoveryScope = approvedPlan ? undefined : compilerDecision?.key;
  const { reasoningActionScope, reuseReasoningFallback } = beginRuntimeV2ActionReasoningScope({
    live: input.live, run: input.command.run, mode: requestMode, approvalKey: approvedPlan?.approvalKey,
    compilerKey: compilerRecoveryScope, settings, textEnvelope: input.textEnvelope,
    eligible: input.tools.length > 0 && state.config.activeProfile === "local" && adapterCapabilities.reasoningToggle,
  });
  restoreRuntimeV2ProviderRecoveryHistory(input.ports, aggregate, input.command);
  appendRuntimeV2GuidanceHistory(input.live.messages, aggregate, input.command.run, input.command.idempotencyKey);
  const history = providerHistory(input.live, input.ports, approvedPlan ? aggregate : null);
  const projectHistory = createTerminalCredentialProjection({ events: aggregate?.events, agentMessages: history.messages });
  const sealedPreferredValidation = String(input.command.payload.mode || "") === "validate"
    ? preferredFiniteValidationCommand(input.ports)
    : "";
  const providerEffectFacts = deriveRuntimeV2ProviderEffectFacts(aggregate);
  const executionContract = deriveRuntimeV2ExecutionContract(aggregate);
  const executionContractAdvance =
    deriveRuntimeV2ExecutionContractAdvance(aggregate);
  const validationCorrection =
    deriveRuntimeV2ValidationCorrectionWindow(aggregate);
  const preferredValidation = validationCorrection.validationCommandUnavailable
    ? ""
    : sealedPreferredValidation;
  const readOnly = requestMode === "chat" || requestMode === "analyze" || input.command.payload.conclusionKind === "read_only";
  const canonicalDecisionConversation = projectTerminalCredentialModelMessages(requestMode === "conclude"
    ? buildCompactRuntimeV2ConcludeConversation({
        messages: history.messages,
        aggregate,
        language: input.ports.context.phaseLanguage,
      })
    : history.messages, projectHistory);
  input.live.latestProviderRequestSourceCoverage =
    materializedRuntimeV2SourceCoverage(
      canonicalDecisionConversation,
      input.ports.context.runWorkspace || "",
      providerEffectFacts,
    );
  const providerTools = prioritizeRuntimeV2ProviderToolDefinitions({
    command: input.command,
    tools: input.tools,
    hasMaterializedSourceEvidence:
      input.live.latestProviderRequestSourceCoverage.length > 0,
    preserveOrderForPrefixCache: state?.config?.activeProfile === "cloud",
  });
  const toolNames = new Set(providerTools.map(tool => tool.function.name));
  const editorGuidance = runtimeV2ExecutionEditorGuidance(aggregate, toolNames);
  const { editorRepair } = editorGuidance;
  const projectValidationCommands = requestMode === "validate" && !editorRepair && toolNames.has("run_command") &&
    !approvedPlan && !executionContract && !validationCorrection.active && !validationCorrection.validationCommandUnavailable &&
    !aggregate?.evidence.some(evidence => evidence.kind === "mutation" && evidence.target === "package.json")
    ? projectFiniteValidationCommands(input.ports).slice(0, 4) : [];
  const effectPressure =
    input.command.payload.effectPressure &&
      typeof input.command.payload.effectPressure === "object" &&
      !Array.isArray(input.command.payload.effectPressure)
      ? input.command.payload.effectPressure as Record<string, unknown>
      : null;
  let sourceOnlyFrontier =
    effectPressure?.reason === "source_only_frontier" &&
    input.live.latestProviderRequestSourceCoverage.length > 0;
  const recoveryPressure =
    input.command.payload.recoveryPressure &&
      typeof input.command.payload.recoveryPressure === "object" &&
      !Array.isArray(input.command.payload.recoveryPressure)
      ? input.command.payload.recoveryPressure as Record<string, unknown>
      : null;
  const recoveringFromRejectedAction =
    recoveryPressure?.reason === "repeated_action_rejected";
  const actionWindow = input.live.latestProviderActionWindow;
  const hasMutationTool =
    toolNames.has("replace_in_file") ||
    toolNames.has("apply_patch") ||
    toolNames.has("write_file");
  const trailingRepetitionFeedback =
    typeof input.live.messages[input.live.messages.length - 1]?.content === "string" &&
    String(input.live.messages[input.live.messages.length - 1]?.content).includes("[runtime-v2 provider feedback: visible_stream_repetition]");
  const structuredActionRequired = !readOnly && (
    trailingRepetitionFeedback ||
    !!actionWindow ||
    executionContractAdvance.required ||
    validationCorrection.active ||
    validationCorrection.validationCommandUnavailable ||
    runtimeV2RecoveryRequiresStructuredAction(
      recoveryPressure as RuntimeV2ProviderRecoveryPressure | null,
    ));
  const recoveryStage = String(recoveryPressure?.stage || "").trim();
  const reasoningOnlyCharLimit = structuredActionRequired
    ? RUNTIME_V2_EXECUTION_REASONING_ONLY_CHAR_LIMIT
    : null;
  const forceStructuredAction = structuredActionRequired;
  const effectiveToolChoice = runtimeV2ExecutionEffectiveToolChoice({
    requested: input.toolChoice,
    tools: providerTools,
    textEnvelope: input.textEnvelope,
    forceStructuredAction,
  });
  const actionOnlyCharLimit =
    requestMode === "execute" || requestMode === "validate"
      ? structuredActionRequired
        ? RUNTIME_V2_EXECUTION_REQUIRED_ACTIONLESS_CHAR_LIMIT
        : RUNTIME_V2_EXECUTION_ACTIONLESS_CHAR_LIMIT
      : undefined;
  const derivedReasoningRequest = runtimeV2ExecutionReasoningRequest({
    configured: settings.reasoningRequest,
    providerSupportsReasoningToggle:
      adapterCapabilities.reasoningToggle,
    structuredActionRequired,
    recoveringFromRejectedAction,
    recoveryStage,
    actionWindow,
    consecutiveReasoningTruncations: input.live.consecutiveReasoningTruncations,
  });
  const reasoningRequest = reuseReasoningFallback ? "off" : derivedReasoningRequest;
  const maxOutputTokens = runtimeV2ExecutionProviderOutputTokenLimit(
    input.command,
    input.textEnvelope,
    budget,
    input.live.latestProviderActionWindow,
    { reasoningActive: reasoningRequest !== "off" },
  );
  const reasoningOnlyTimeoutMs = reasoningActionScope && reasoningRequest !== "off"
    ? RUNTIME_V2_EXECUTION_REASONING_ONLY_TIMEOUT_MS
    : undefined;
  const requestSettings = reasoningRequest === settings.reasoningRequest
    ? settings
    : {
        ...settings,
        reasoningRequest,
        preserveAssistantReasoning: false,
      };
  const decisionInstructionFor = (coverage: typeof input.live.latestProviderRequestSourceCoverage) => ({
    role: "system" as const,
    runtimeSystemOrigin: "main_runtime_v2" as const,
    content: [
      approvedPlan?.frontierInstruction || "",
      editorGuidance.instruction,
      requestMode === "validate" ? runtimeV2DeclaredUnityPlayModeInstruction(aggregate) : "",
      projectValidationReceipt,
      toolNames.has(ASK_USER_QUESTIONS)
        ? "Use ask_user_questions alone at a check-in explicitly requested by the user, or before an action that depends on a consequential decision only they can make. Continue from confirmed answers within the existing scope."
        : "",
      aggregate?.strategy === "execute" && executionContract
        ? `Execution contract coverage (current mutation boundary): ${JSON.stringify(runtimeV2DirectExecuteContractCoverage(aggregate))}. Complete the missing targets and declared checks before a success report.`
        : "",
      providerModeInstruction(input.command, preferredValidation, {
        hasReadFile: toolNames.has("read_file"),
        hasProjectSkeleton: toolNames.has("get_project_skeleton"),
        editorDiagnosticRepair: editorRepair,
        hasMutation: hasMutationTool,
        hasCreateFile: toolNames.has("write_file"),
        hasSpawnSubagent: toolNames.has("spawn_subagent"),
        hasWaitSubagents: toolNames.has("wait_subagents"),
        hasMaterializedSourceEvidence: coverage.length > 0,
        sourceOnlyFrontier: effectPressure?.reason === "source_only_frontier" && coverage.length > 0,
        materializedSourceCoverage: coverage,
        actionWindow,
        executionContract: validationCorrection.active ? null : executionContract,
        executionContractAdvanceRequired: executionContractAdvance.required,
        executionContractCommittedTargets: executionContractAdvance.committedTargets,
        executionContractPendingTargets: executionContractAdvance.pendingTargets,
        executionContractSourceReviewAvailable: executionContractAdvance.sourceReviewAvailable,
        executionContractSourceReviewTargets: executionContractAdvance.sourceReviewTargets,
        validationCorrectionActive: validationCorrection.active,
        validationCommandUnavailable: validationCorrection.validationCommandUnavailable,
        failedValidationCommand: validationCorrection.failedValidationCommand,
        replacementValidationExhausted: validationCorrection.validationCommandUnavailable && validationCorrection.repeatedFailedValidations >= 1,
        consecutiveFailedValidations: validationCorrection.consecutiveFailedValidations,
        turnTasksAnchor: formatRuntimeV2TurnTasksAnchor(aggregate),
        unityProjectFragment: deriveUnityCompilation(aggregate)?.receipt?.result.status === "project_fragment" && projectValidationCommands.length === 0,
        responseLanguage: input.ports.context.phaseLanguage,
      }),
      projectValidationCommands.length
        ? `Project validation commands from package.json: ${projectValidationCommands.map(option => JSON.stringify(option.command)).join(", ")}. Call run_command with a command that covers the outstanding check, then continue from its result.`
        : "",
      runtimeV2CurrentToolSurfaceInstruction(
        providerTools,
        structuredActionRequired,
      ),
      gameView.instruction(toolNames.has(UNITY_GAME_VIEW_TOOL)),
    ].join(" "),
  });
  const textEnvelopeInstructions = input.textEnvelope
    ? [{
        role: "system" as const,
        runtimeSystemOrigin: "main_runtime_v2" as const,
        content: containsProviderTextEnvelopePrompt(
          input.ports.context.phaseLanguage,
          structuredActionRequired,
        ),
      }, {
        role: "system" as const,
        runtimeSystemOrigin: "main_runtime_v2" as const,
        content: compactTextEnvelopeCatalog(providerTools),
      }]
    : [];
  const toolsClosed =
    requestMode === "conclude" ||
    input.command.payload.conclusionKind === "read_only" ||
    providerTools.length === 0 ||
    (Array.isArray(input.command.payload.allowedToolNames) && input.command.payload.allowedToolNames.length === 0);
  const concludePrompt = buildRuntimeV2ConcludePrompt(
    input.ports.context.phaseLanguage,
  );
  const needsConcludePrompt = toolsClosed && requestMode !== "chat";
  const directChat = requestMode === "chat" && providerTools.length === 0 && !recoveryPressure;
  const concludeInstructions = needsConcludePrompt ? [{ role: "user" as const, content: concludePrompt }] : [];
  const projectRuntimeNotes = (!directChat || hasNonLeadingMainDynamicSystemMessage(canonicalDecisionConversation)) &&
    await ensureOmlxOutboundCacheCompatibility(requestSettings, { signal: input.signal });
  input.signal.throwIfAborted();
  const measureMessages = projectRuntimeNotes ? estimateOmlxOutboundMessageTokens : estimateMessagesTokens;
  const projectMessages = projectRuntimeNotes ? projectOmlxOutboundMessages : undefined;
  const initialCoverage = input.live.latestProviderRequestSourceCoverage;
  const inputBudget = budget ? budget.inputBudget ?? computeContextBudgets(budget.contextLimit, maxOutputTokens).inputBudget : null;
  const toolSchemaTokens = estimateTokens(JSON.stringify(input.textEnvelope ? [] : providerTools));
  const pruneStaleExamplesForAlternativeRecovery = shouldPruneAlternativeRecoveryExamples({
    recoveryStage,
    aggregate,
    recoveringFromRejectedAction,
    trailingRepetitionFeedback,
    recoveryReason: recoveryPressure?.reason,
    liveMessages: input.live.messages,
  });
  const assembleExecuteRequest = createRuntimeV2ExecuteRequestAssembler({
    workspace: input.ports.context.runWorkspace || "",
    contextLimit: budget?.contextLimit,
    inputBudget,
    maxOutputTokens,
    toolSchemaTokens,
    providerEffectFacts,
    preferWorkset: Boolean(compilerDecision && (reuseReasoningFallback || compilerDecision.repeated || recoveryPressure?.stage === "reframe")),
    pruneStaleExamplesForAlternativeRecovery,
    decisionInstructionFor,
    protocolInstructions: [...textEnvelopeInstructions, ...concludeInstructions],
    visualMessages: gameView.messages,
    projectHistory,
    measureMessages,
    projectMessages,
    clearCoverage: () => { input.live.latestProviderRequestSourceCoverage = []; },
  });
  const executeRequest = readOnly ? null : assembleExecuteRequest(canonicalDecisionConversation);
  const standardConversation = executeRequest?.standard || canonicalDecisionConversation;
  const decisionInstruction = projectHistory(decisionInstructionFor(initialCoverage));
  const unboundedMessages = [
    // Keep stable instructions, objectives and receipt pairs as the cacheable
    // prefix. Per-decision authority and protocol guidance belong at the
    // current frontier, after the evidence they govern.
    ...standardConversation,
    ...(directChat ? [] : [decisionInstruction]),
    ...textEnvelopeInstructions,
    ...gameView.messages,
  ];
  const boundedMessages = readOnly && budget ? boundReadOnlyHistory(unboundedMessages, {
    contextLimit: budget.contextLimit,
    reservedOutputTokens: maxOutputTokens + (needsConcludePrompt ? 40 : 0),
    tools: providerTools,
    measureMessages,
    preserveUserMessages: unboundedMessages.some(message => "runtimeGuidanceId" in message && !!message.runtimeGuidanceId),
  }) : unboundedMessages;
  const preparedMessages = executeRequest?.preparedMessages || (
    needsConcludePrompt && boundedMessages[boundedMessages.length - 1]?.content !== concludePrompt
      ? [...boundedMessages, { role: "user" as const, content: concludePrompt }]
      : boundedMessages);
  const messages = executeRequest?.messages || projectMessages?.(preparedMessages) || preparedMessages;
  input.live.latestProviderRequestSourceCoverage = executeRequest?.coverage || materializedRuntimeV2SourceCoverage(
      messages, input.ports.context.runWorkspace || "", providerEffectFacts,
    );
  input.live.latestProviderRequestSkillGuidanceWindows = runtimeV2TranscriptSkillGuidanceWindows(messages)
    .map(({ documentKey, version, returnedRange, readTarget }) => ({ documentKey, version, returnedRange, readTarget }));
  sourceOnlyFrontier = effectPressure?.reason === "source_only_frontier" && input.live.latestProviderRequestSourceCoverage.length > 0;
  const estimatedInputTokens = executeRequest?.tokens || measureMessages(preparedMessages) + toolSchemaTokens;
  input.live.latestProviderRequestRejectedIdentities = collectOutboundRejectedActionIdentities(
    messages,
    aggregate,
  );
  const removedDecisionMessages = Math.max(
    0,
    readOnly ? unboundedMessages.length - messages.length : history.messages.length - standardConversation.length,
  );
  const approximateMessageChars = messages.reduce((total, message) => total + providerMessageChars(message), 0);
  input.ports.logStoreEvent("runtime_v2_context_prepared", {
    turnId: input.command.run.turnId, runId: input.command.run.runId, commandKey: input.command.idempotencyKey, sessionKey: input.command.run.sessionKey,
    guidanceIds: messages.flatMap(message => "runtimeGuidanceId" in message && message.runtimeGuidanceId ? [message.runtimeGuidanceId] : []),
    phase: input.command.phase, mode: String(input.command.payload.mode || ""),
    sourceReadAvailable: toolNames.has("read_file"),
    sourceEvidenceCount: (aggregate?.evidence || []).filter((entry) => entry.kind === "source" && Boolean(entry.version)).length,
    mutationToolAvailable: hasMutationTool,
    conversationHistoryMessages: standardConversation.length, unboundedConversationHistoryMessages: history.historyMessages, priorConversationTurns: history.priorTurns,
    approximateMessageChars,
    approximateToolSchemaChars: JSON.stringify(providerTools).length, preferredValidationAvailable: !!preferredValidation,
    allowedToolCount: providerTools.length, nativeToolCount: input.textEnvelope ? 0 : providerTools.length,
    allowedToolNames: providerTools.map((tool) => tool.function.name),
    editorObservationTools: [...toolNames].filter(name => RUNTIME_V2_EDITOR_READ_TOOL_NAMES.has(name)),
    projectBaselineFingerprint: input.ports.context.projectBaselineContext?.fingerprints.overall || null, toolChoice: effectiveToolChoice || null,
    collaborationAllowed: input.command.payload.collaborationAllowed === true, collaborationPreferred: input.command.payload.collaborationPreferred === true,
    spawnSubagentAvailable: toolNames.has("spawn_subagent"), proactiveCollaborationSkipReason: latestRuntimeV2ProactiveSkipReason(aggregate) ?? null,
    proactiveCollaborationCandidateCount: Array.isArray(input.command.payload.delegationHints) ? input.command.payload.delegationHints.length : 0,
    proactiveCollaborationSourceTargetCount: Array.isArray(input.command.payload.delegationSourceTargets) ? input.command.payload.delegationSourceTargets.length : 0,
    collaborationRequestMode: String(input.command.payload.collaborationRequestMode || "serialized"),
    remainingSubagentCapacity: Math.max(0, Math.floor(Number(input.command.payload.remainingSubagentCapacity) || 0)),
    sourceOnlyFrontier,
    providerActionWindow: actionWindow,
    executionContractRevision: executionContract?.revision || null,
    executionContractAdvanceRequired: executionContractAdvance.required,
    executionContractCommittedTargets:
      executionContractAdvance.committedTargets,
    executionContractPendingTargets:
      executionContractAdvance.pendingTargets,
    executionContractSourceReviewAvailable:
      executionContractAdvance.sourceReviewAvailable,
    executionContractSourceReviewTargets:
      executionContractAdvance.sourceReviewTargets,
    executionContractSourceReviewReceiptCount:
      executionContractAdvance.sourceReviewReceiptCount,
    validationCorrectionActive: validationCorrection.active,
    validationCorrectionRepeatedFailures:
      validationCorrection.repeatedFailedValidations,
    validationCommandUnavailable:
      validationCorrection.validationCommandUnavailable,
    failedValidationCommand:
      validationCorrection.failedValidationCommand,
    structuredActionRequired,
    forceStructuredAction,
    actionOnlyCharLimit: actionOnlyCharLimit || null,
    maxOutputTokens,
    inputBudget,
    estimatedInputTokens,
    reasoningRequest: requestSettings.reasoningRequest || null,
    reasoningOnlyTimeoutMs: reasoningOnlyTimeoutMs ?? null,
    reuseReasoningFallback,
    compilerDiagnosticsRepeated: compilerDecision?.repeated ?? null,
    effectPressureActionDecoding:
      reasoningRequest === "off" &&
      settings.reasoningRequest !== "off",
    recoveryStage: recoveryPressure?.stage || null,
    recoveryOccurrence: Number(recoveryPressure?.occurrence) || 0,
    recoveryReasoningEscalated:
      reasoningRequest === "explicit" &&
      settings.reasoningRequest !== "explicit",
    decisionViewApplied: !readOnly && (standardConversation.length !== canonicalDecisionConversation.length || standardConversation.some((message, index) => message !== canonicalDecisionConversation[index])),
    contextPolicy: readOnly ? "read_only_budget" : "execute_decision",
    canonicalConversationMessages: history.messages.length,
    visibleSkillGuidanceWindows: input.live.latestProviderRequestSkillGuidanceWindows.length,
    visibleSkillGuidanceDocuments: new Set(input.live.latestProviderRequestSkillGuidanceWindows.map(window => window.documentKey)).size,
    removedDecisionMessages,
  });
  const requestTokenBudget = Math.max(2_048, Math.ceil(approximateMessageChars / 4) + maxOutputTokens);
  const logRequestTiming = runtimeV2ProviderTimingLogger(input.command, input.textEnvelope, input.ports.logStoreEvent);
  activity.setContext(buildCapsuleModelActivityContext({
    aggregate,
    messages: preparedMessages,
    mode: String(input.command.payload.mode || ""),
    estimatedInputTokens,
    objectiveText: aggregate?.objective.text,
  }));
  activity.setResponseCapabilities({
    canCallTools: providerTools.length > 0,
    canConcludeWithProse: canRuntimeV2RequestConcludeWithProse({
      aggregate,
      requestMode,
      readOnly: readOnly || input.command.payload.readOnly === true,
    }),
  });
  activity.acquiringLane();
  const laneStartedAt = Date.now();
  logRequestTiming("lane_requested");
  const lane = await acquireModelLane({
    config: state.config,
    contextLimit: budget?.contextLimit,
    requestTokenBudget,
    agentKind: "parent",
    parentRunId: input.command.run.runId,
    signal: input.signal,
    onDebugEvent: (event, data) =>
      input.ports.logStoreEvent(event, {
        turnId: input.command.run.turnId,
        runId: input.command.run.runId,
        commandKey: input.command.idempotencyKey,
        ...data,
      }),
  });
  logRequestTiming("lane_acquired", { elapsedMs: Date.now() - laneStartedAt });
  let result: Awaited<ReturnType<typeof streamChatCompletion>>;
  let reasoningFallbackApplied = false;
  let carryReasoningFallback = reuseReasoningFallback;
  const rebuildRetryMessages = createRuntimeV2RetryMessageRebuilder({
    live: input.live,
    ports: input.ports,
    initialMessages: preparedMessages,
    canonicalDecisionConversation,
    initialLiveMessageCount: input.live.messages.length,
    readOnly,
    budget,
    maxOutputTokens,
    providerTools,
    providerEffectFacts,
    assembleExecuteRequest,
    projectMessages,
    measureMessages,
  });
  const wireCallbacks = createRuntimeV2WireCallbacks({
    lane,
    activity,
    logRequestTiming,
    contextAudit: runtimeV2MainProviderContextAudit(input.command, input.ports, input.live.authorization?.toolCatalog, removedDecisionMessages > 0),
    // Transient native prose can be shown while the request runs. Only
    // commentary attached to an admitted action reaches the durable history.
    allowPublicText: !input.textEnvelope && (readOnly || requestMode === "conclude" || providerTools.length > 0),
    phaseLanguage: input.ports.context.phaseLanguage,
    appendStreamedText: (token) => {
      streamedText += token;
    },
  });
  try {
    activity.preparing();
    result = await streamChatCompletion(
      messages,
      requestSettings,
      wireCallbacks("initial"),
      input.signal,
      input.textEnvelope ? [] : providerTools,
      maxOutputTokens,
      {
        usageOwner: input.command.run,
        ...(effectiveToolChoice ? { toolChoice: effectiveToolChoice } : {}),
        ...gameView.options,
        timeoutMs: input.timeoutMs,
        contextOwnership: "caller",
        reasoningOnlyCharLimit,
        reasoningOnlyTimeoutMs,
        actionOnlyCharLimit,
      },
    );
    if (
      !reuseReasoningFallback && shouldRetryRuntimeV2WithoutReasoning({
        finishReason: result.finishReason,
        clientStopReason: result.clientStopReason,
        reasoningChars: result.reasoningContent?.length || 0,
        actionChars:
          result.actionableContent?.length ||
          result.semanticContent?.length ||
          result.content.length,
        toolCallCount: result.toolCalls.length,
        availableToolCount: providerTools.length,
        reasoningRequest: requestSettings.reasoningRequest,
        providerSupportsReasoningToggle:
          adapterCapabilities.reasoningToggle,
        structuredActionRequired,
      })
    ) {
      activity.preparing();
      reasoningFallbackApplied = true;
      const partialToolCall = result.streamDiagnostics?.firstToolElapsedMs != null;
      const reasoningOnly = !!result.reasoningContent?.trim() && !partialToolCall &&
        !(result.actionableContent || result.semanticContent || result.content).trim();
      if (reasoningOnly) {
        input.live.consecutiveReasoningTruncations += 1;
      }
      carryReasoningFallback = !!reasoningActionScope && reasoningOnly;
      if (compilerRecoveryScope && reasoningActionScope && !partialToolCall && !input.signal.aborted) {
        input.live.actionReasoningScope = reasoningActionScope;
      }
      input.ports.logStoreEvent(
        "runtime_v2_provider_reasoning_truncated",
        {
          turnId: input.command.run.turnId,
          runId: input.command.run.runId,
          commandKey: input.command.idempotencyKey,
          phase: input.command.phase,
          mode: String(input.command.payload.mode || ""),
          finishReason: result.finishReason,
          stopSource: result.clientStopReason ? "client_guard" : "provider",
          clientStopReason: result.clientStopReason || null,
          reasoningChars: result.reasoningContent?.length || 0,
          actionChars: result.actionableContent?.length || result.semanticContent?.length || result.content.length,
          truncationKind: partialToolCall ? "incomplete_tool_call"
            : reasoningOnly
              ? "reasoning_without_action"
              : "visible_prose_without_action",
          recovery: adapterCapabilities.reasoningToggle
            ? "provider_reasoning_toggle_off"
            : "bounded_structured_action_feedback",
          inputTokens: result.usage?.inputTokens ?? null,
          outputTokens: result.usage?.outputTokens ?? null,
        },
      );
      const truncatedVisibleText = result.semanticContent || streamedText;
      streamedText = "";
      const recoveryRequiresAction = !toolsClosed &&
        (structuredActionRequired || !readOnly);
      const recoveryHistoryStart = input.live.messages.length;
      appendRuntimeV2ProviderFeedbackHistory(input.live, {
        visibleText: truncatedVisibleText,
        code: "output_truncated",
        feedback: recoveryRequiresAction
          ? [
              result.clientStopReason
                ? `CLIENT_OUTPUT_GUARD_REACHED: the client's ${result.clientStopReason} guard ended the previous decision before a tool call.`
                : "ACTION_OUTPUT_BUDGET_EXHAUSTED: the previous attempt spent the bounded action output on reasoning or visible prose without producing a tool call.",
              "Do not repeat or explain the analysis. Submit the next required structured tool call(s) now without prose preamble.",
            ].join(" ")
          : [
              result.clientStopReason
                ? `CLIENT_OUTPUT_GUARD_REACHED: the client's ${result.clientStopReason} guard ended the previous incomplete answer.`
                : "ANSWER_OUTPUT_BUDGET_EXHAUSTED: the previous attempt reached the output limit without a complete answer. Its draft is incomplete and is not an accepted conclusion.",
              "Do not repeat the analysis or continue the unfinished draft. Return one complete concise answer from the available evidence, stating any uncertainty.",
              toolsClosed
                ? "No tools are available in this decision."
                : "If a specific missing fact still requires verification, the currently advertised tools remain available.",
            ].join(" "),
      });
      const recoveryMessages = rebuildRetryMessages(recoveryHistoryStart);
      result = await streamChatCompletion(
        recoveryMessages,
        adapterCapabilities.reasoningToggle
          ? {
              ...requestSettings,
              reasoningRequest: "off",
              preserveAssistantReasoning: false,
            }
          : requestSettings,
        wireCallbacks("reasoning_retry"),
        input.signal,
        input.textEnvelope ? [] : providerTools,
        maxOutputTokens,
        {
          usageOwner: input.command.run,
          ...(effectiveToolChoice ? { toolChoice: effectiveToolChoice } : {}),
          ...gameView.options,
          timeoutMs: input.timeoutMs,
          contextOwnership: "caller",
          reasoningOnlyCharLimit,
          actionOnlyCharLimit:
            actionOnlyCharLimit === undefined
              ? undefined
              : Math.min(actionOnlyCharLimit, 1_000),
        },
      );
    } else if (result.toolCalls.length > 0 || (result.semanticContent || result.content).trim()) {
      input.live.consecutiveReasoningTruncations = 0;
    }
    result = await retryRuntimeV2ProviderLanguageMismatch({
      live: input.live,
      ports: input.ports,
      command: input.command,
      requestMode,
      result,
      streamedText,
      resetStreamedText: () => {
        streamedText = "";
      },
      providerTools,
      requestSettings,
      textEnvelope: input.textEnvelope,
      effectiveToolChoice,
      maxOutputTokens,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      reasoningOnlyCharLimit,
      actionOnlyCharLimit,
      activity,
      rebuildRetryMessages,
      wireCallbacks,
      ...gameView.options,
    });
  } catch (error) {
    lane.reportFailure(error);
    throw error;
  } finally {
    lane.release();
  }
  gameView.record(result.visualTransportReceipt);
  const protocolContent = result.actionableContent || result.content || streamedText;
  const visibleText = suppressMismatchedToolCommentary({
    visibleText: result.semanticContent || streamedText,
    toolCallCount: result.toolCalls.length,
    targetLanguage: input.ports.context.phaseLanguage,
    live: input.live,
    ports: input.ports,
    command: input.command,
    mode: requestMode,
  });
  input.ports.logStoreEvent("runtime_v2_provider_wire_shape", {
    turnId: input.command.run.turnId, runId: input.command.run.runId,
    commandKey: input.command.idempotencyKey, phase: input.command.phase,
    mode: String(input.command.payload.mode || ""), textEnvelope: input.textEnvelope,
    ...runtimeV2ProviderWireShape(result, protocolContent, reasoningFallbackApplied),
  });
  const providerReasoning = String(result.reasoningContent || "").trim();
  if (
    !reasoningFallbackApplied &&
    requestSettings.preserveAssistantReasoning === true &&
    providerReasoning
  ) {
    input.live.latestProviderAssistantReasoning = {
      content: providerReasoning,
      field: result.reasoningField === "reasoning"
        ? "reasoning"
        : "reasoning_content",
    };
  }
  const outputTruncated = runtimeV2ProviderOutputWasTruncated({
    finishReason: result.finishReason,
    clientStopReason: result.clientStopReason,
    toolCallCount: result.toolCalls.length,
    availableToolCount: providerTools.length,
  });
  const normalized = normalizeProviderResponseV1({
    visibleText,
    content: protocolContent,
    toolCalls: result.toolCalls,
    usage: result.usage,
    diagnostics: [
      ...(result.protocolViolation
        ? [{
          code: result.protocolViolation,
          message: "Provider tool protocol mismatch",
          retryable: true,
        }]
        : []),
      ...(outputTruncated
        ? [{
          code: "output_truncated",
          message:
            result.clientStopReason
              ? `Client ${result.clientStopReason} guard ended output before a structured action or complete conclusion.`
              : "Provider output reached its token limit before a structured action or complete conclusion.",
          retryable: true,
        }]
        : []),
    ],
  });
  const providerResult = result.providerAssistantReplay && !outputTruncated
    ? { ...normalized, providerAssistantReplay: result.providerAssistantReplay }
    : normalized;
  input.ports.logStoreEvent("runtime_v2_provider_normalized_shape", {
    turnId: input.command.run.turnId, runId: input.command.run.runId,
    mode: input.command.payload.mode,
    toolNames: normalized.toolCalls.map((call) => call.name),
    diagnosticCodes: normalized.diagnostics.map((item) => item.code),
    explicitActionMarkers: [...new Set(protocolContent.match(/<\/?(?:runtime-v2-tools|tool_call|function_call|tool_use|tool_code)\b/gi) || [])],
    visibleTextChars: normalized.visibleText?.length || 0,
  });
  return carryReasoningFallback && normalized.toolCalls.length > 0 && !normalized.diagnostics.length
    ? { ...providerResult, reasoningActionScope }
    : providerResult;
}
