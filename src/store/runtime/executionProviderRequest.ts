import { commitProviderToolPrefix, projectProviderToolPrefix } from "./providerToolPrefix";
import { markRuntimeV2AnchorSent } from "./executionProviderAnchors";
import {
  runProviderRequestLifecycle,
  type RuntimeV2ProviderRequestInput,
  type RuntimeV2ProviderRequestResult,
} from "./executionProviderRequestLifecycle";
import { RuntimeV2InputRebuild } from "./executionInputRecovery";
import { canSuggestManagedBrowser } from "./executionAuthorizationContext";
import { executionReadPressure } from "../../lib/runtime/executionReadPressure";
import { hasExplicitExecutableSkill } from "../../lib/agentSkills";
import {
  createRuntimeV2LaneReasoningBudget,
  resolveRuntimeV2LocalStreamTuning,
  resolveRuntimeV2ProviderReasoningSetup,
  runRuntimeV2ReasoningRecoveryIfNeeded,
} from "./executionProviderAdaptiveReasoning";
import { resolveArtifactTurnSurface } from "./readOnlyPolicy";
import { explicitProviderInputOverflow } from "../../lib/providerRequestFailure";
import { isRuntimeContextBudgetExceededError, RuntimeContextBudgetExceededError } from "../../lib/runtimeContextBudgetError";
import { reclassifyMemoryConstrainedBudgetError } from "../../lib/runtimeContextBudget";
import { runtimeV2FullAccess } from "./executionFullAccess";
import { appendRuntimeV2GuidanceHistory } from "../../lib/runtime/guidance";
import { compilerHandoffStatus } from "./executionCompilerHandoff";
import { runtimeV2CommandFailureForReport } from "../../lib/runtime/completion";
import { createTerminalCredentialProjection, projectTerminalCredentialModelMessages } from "../../lib/terminalCredentialHistory";
import { boundReadOnlyHistory, createReadOnlyHistoryCompactionState } from "./readOnlyHistory";
import type { beginCapsuleModelActivity } from "../../lib/capsuleLiveActivity";
import { buildCapsuleModelActivityContext } from "../../lib/capsuleModelContext";
import { visibleRuntimeV2CharacterReplays } from "./executionProviderSourceCoverage";
import { runtimeV2TranscriptSkillGuidanceWindows } from "./executionProviderSkillTranscript";
import { runtimeV2MainProviderContextAudit, runtimeV2ProviderTimingLogger } from "./providerContextAudit";
import { computeContextBudgets, estimateMessagesTokens, estimateTokens } from "../../lib/contextTrim";
import {
  ensureOmlxOutboundCacheCompatibility,
  estimateOmlxOutboundMessageTokens,
  hasNonLeadingMainDynamicSystemMessage,
  projectOmlxOutboundMessages,
} from "../../lib/omlxOutboundCacheCompatibility";
import { deriveBudgetedStreamSettings, deriveProviderAdapterCapabilities } from "../../lib/providerLaneSettings";
import { acquireModelLane } from "../../lib/modelLaneCoordinator";
import {
  buildCompactRuntimeV2ConcludeConversation,
  buildRuntimeV2ConcludeReceiptMessage,
} from "./executionConcludeContext";
import { isLocalProfile, streamChatCompletion, type StreamSettings } from "../../lib/streaming";
import { runtimeV2WorkspaceMcpSnapshot } from "./executionUnityOfficialMcp";
import { runtimeV2UnityRouteGuidance, runtimeV2ExecutionEditorGuidance } from "./executionEditorGuidance";
import { runtimeV2UnityCompilerDecision } from "../../lib/runtime/unityRepairLoop";
import { runtimeV2TurnVisualRequestContext } from "./executionValidationVisual";
import { runtimeV2VerificationObstacleHandoffReady } from "./executionVerificationGuidance";
import {
  RuntimeV2ProviderSetupError,
  type RuntimeV2NormalizedProviderResult,
} from "../../lib/runtime";
import {
  aggregateForCurrentTurn,
  compactTextEnvelopeCatalog,
  containsProviderTextEnvelopePrompt,
  deriveRuntimeV2ProviderEffectFacts,
  materializedRuntimeV2SourceCoverage,
  preferredFiniteValidationCommand,
  providerHistory,
  recordApprovedPlanContext,
  restoreRuntimeV2ProviderRecoveryHistory,
} from "./executionContext";
import { prepareRuntimeV2DecisionInstruction, buildRuntimeV2NextRequestReadBudget } from "./executionNextRequestBudget";
import {
  collectOutboundRejectedActionIdentities,
  isRepetitionFeedback,
  shouldPruneAlternativeRecoveryExamples,
} from "./executionProviderFeedback";
import { projectFiniteValidationCommands, projectValidationRecoveryReceipt } from "./executionProviderContext";
import { deriveRuntimeV2ExecutionContract } from "./executionContract";
import { deriveRuntimeV2ExecutionContractAdvance } from "./executionContractAdvance";
import { deriveRuntimeV2ValidationCorrectionWindow } from "./executionValidationCorrection";
import {
  buildRuntimeV2ConcludePrompt,
  canRuntimeV2RequestConcludeWithProse,
  recordRuntimeV2ReasoningSample,
  providerMessageChars,
} from "./executionProviderRequestPolicy";
import {
  createRuntimeV2RetryMessageRebuilder,
  heldDraft, createRuntimeV2WireCallbacks,
} from "./executionProviderStream";
import { processExecutionProviderResponse, recordObservedDecodeThroughput } from "./executionProviderResponse";
import { createRuntimeV2ExecuteRequestAssembler, directDecisionTargets } from "./executionProviderRequestContext";
import { createExecuteHistoryCompactionState } from "./executionProviderDecisionView";
import { buildRuntimeV2ContextPreparedEvent, logRuntimeV2NormalizedShape, resolveRuntimeV2ConcludeWireTools } from "./executionProviderRequestTelemetry";

export * from "./executionProviderRequestPolicy";

export { providerModeInstruction, runtimeV2EditableSourceAnchor } from "./executionProviderInstruction";

export function requestRuntimeV2ProviderOnce(
  input: RuntimeV2ProviderRequestInput,
): Promise<RuntimeV2ProviderRequestResult> {
  return runProviderRequestLifecycle(input, performRuntimeV2ProviderRequest);
}

async function performRuntimeV2ProviderRequest(
  input: RuntimeV2ProviderRequestInput,
  activity: ReturnType<typeof beginCapsuleModelActivity>,
  rebuild?: RuntimeV2InputRebuild,
): Promise<RuntimeV2ProviderRequestResult> {
  input.signal.throwIfAborted();
  const state = input.ports.get();
  const budget = rebuild?.budget ?? input.ports.context.runtimeContextBudget;
  const settings = deriveBudgetedStreamSettings(state.config, budget);
  const adapterCapabilities = deriveProviderAdapterCapabilities(
    settings,
  );
  input.live.latestProviderAssistantReasoning = null;
  input.live.latestProviderRequestSkillGuidanceWindows = [];
  const requestMode = String(input.command.payload.mode || "").trim();
  let streamedText = "";
  const aggregate = aggregateForCurrentTurn(input.ports);
  const visualContext = runtimeV2TurnVisualRequestContext(input.ports, input.command, aggregate,
    JSON.stringify([settings.provider, settings.baseUrl, settings.model, settings.apiProtocol, settings.apiFormat]));
  const approvedPlan = recordApprovedPlanContext(input.ports, aggregate, new Set(input.tools.map(tool => tool.function.name)));
  const projectValidationReceipt = projectValidationRecoveryReceipt(aggregate);
  const compilerDecision = runtimeV2UnityCompilerDecision(aggregate);
  const compilerRecoveryScope = approvedPlan ? undefined : compilerDecision?.key;
  if (!rebuild) restoreRuntimeV2ProviderRecoveryHistory(input.ports, aggregate, input.command);
  appendRuntimeV2GuidanceHistory(input.live.messages, aggregate, input.command.run, input.command.idempotencyKey);
  const providerEffectFacts = deriveRuntimeV2ProviderEffectFacts(aggregate);
  const history = providerHistory(input.live, input.ports, approvedPlan ? aggregate : null, providerEffectFacts.workspaceMayHaveChanged);
  const projectHistory = createTerminalCredentialProjection({ events: aggregate?.events, agentMessages: history.messages });
  const sealedPreferredValidation = String(input.command.payload.mode || "") === "validate"
    ? preferredFiniteValidationCommand(input.ports)
    : "";
  const executionContract = deriveRuntimeV2ExecutionContract(aggregate);
  const executionContractAdvance =
    deriveRuntimeV2ExecutionContractAdvance(aggregate);
  const validationCorrection =
    deriveRuntimeV2ValidationCorrectionWindow(aggregate);
  const preferredValidation = validationCorrection.validationCommandUnavailable
    ? ""
    : sealedPreferredValidation;
  const readOnly = requestMode === "chat" || requestMode === "analyze" || input.command.payload.conclusionKind === "read_only";
  const concludeReceiptMessage = requestMode === "conclude" && !readOnly
    ? buildRuntimeV2ConcludeReceiptMessage(aggregate, input.ports.context.phaseLanguage)
    : null;
  const canonicalDecisionConversation = projectTerminalCredentialModelMessages(
    requestMode === "conclude" && readOnly
      ? buildCompactRuntimeV2ConcludeConversation({
          messages: history.messages,
          aggregate,
          language: input.ports.context.phaseLanguage,
        })
      : history.messages,
    projectHistory,
  );
  input.live.latestProviderRequestSourceCoverage =
    materializedRuntimeV2SourceCoverage(
      canonicalDecisionConversation,
      input.ports.context.runWorkspace || "",
      providerEffectFacts,
    );
  const providerTools = input.tools;
  const nativeDecision = !input.textEnvelope && requestMode !== "conclude" && providerTools.length > 0;
  const toolNames = new Set(providerTools.map(tool => tool.function.name));
  const editorGuidance = runtimeV2ExecutionEditorGuidance(aggregate, toolNames);
  const { editorRepair } = editorGuidance;
  const projectValidationCommands = requestMode === "validate" && !editorRepair && toolNames.has("run_command") &&
    !approvedPlan && !executionContract && !validationCorrection.active && !validationCorrection.validationCommandUnavailable &&
    !aggregate?.evidence.some(evidence => evidence.kind === "mutation" && evidence.target === "package.json")
    ? projectFiniteValidationCommands(input.ports, aggregate).slice(0, 4) : [];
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
  const trailingRepetitionFeedback = isRepetitionFeedback(input.live.messages[input.live.messages.length - 1]);
  const canConcludeWithProse = canRuntimeV2RequestConcludeWithProse({
    aggregate, requestMode, readOnly: readOnly || input.command.payload.readOnly === true,
  });
  const executing = requestMode === "validate" || requestMode === "execute";
  // Allow a report without forcing one more tool. Keep normal acceptance
  // closed until the runner checks the response against the latest ledger.
  const canReportPartial = !!(executing && !canConcludeWithProse && aggregate && !editorRepair &&
    (runtimeV2CommandFailureForReport(aggregate) ||
      (compilerHandoffStatus(aggregate, true)?.delivered || runtimeV2VerificationObstacleHandoffReady(aggregate)) &&
        !projectFiniteValidationCommands(input.ports, aggregate).length));
  const canReportValidation = executing && (canConcludeWithProse || canReportPartial);
  const recoveryStage = String(recoveryPressure?.stage || "").trim();
  const {
    recovery,
    allowEffortFallback,
    truncationRecoveryOccurrence,
    runAdaptiveEffort,
    delivery,
    repetitionScope,
    guardReasoningOnly,
    reasoningActionScope,
    reuseReasoningFallback,
    measureActionCost,
    forceStructuredAction,
    structuredActionRequired,
    effectiveToolChoice,
    actionOnlyCharLimit,
    shellCorrection,
    reasoningRequest,
    maxOutputTokens,
    reasoningOnlyCharLimit,
    requestSettings,
  } = resolveRuntimeV2ProviderReasoningSetup({
    config: state.config,
    settings,
    providerSupportsReasoningToggle: adapterCapabilities.reasoningToggle,
    live: input.live,
    aggregate,
    command: input.command,
    requestMode,
    readOnly,
    executing,
    canConcludeWithProse,
    canReportValidation,
    trailingRepetitionFeedback,
    recoveringFromRejectedAction,
    recoveryPressure,
    recoveryStage,
    executionContractAdvanceRequired: executionContractAdvance.required,
    validationCorrectionActive: validationCorrection.active,
    validationCommandUnavailable: validationCorrection.validationCommandUnavailable,
    compilerDecisionActive: Boolean(compilerDecision),
    compilerRecoveryScope,
    approvedPlanApprovalKey: approvedPlan?.approvalKey,
    hasRunCommandTool: toolNames.has("run_command"),
    providerTools,
    toolChoice: input.toolChoice,
    textEnvelope: input.textEnvelope,
    budget,
    rebuildOutputTokens: rebuild?.outputTokens,
  });
  const omitMaxTokens = !budget && !isLocalProfile(requestSettings);
  const artifactSurface = resolveArtifactTurnSurface({
    aggregate,
    liveMessages: input.live.messages,
    skillCatalog: input.ports.context.skillCatalog,
    hasExecutionAccess: Boolean(input.ports.context.runWorkspace?.trim() || runtimeV2FullAccess(input.ports, input.command)),
  });
  const priorPartialLengthTruncation = input.live.lastPartialLengthTruncation ?? null;
  const decisionContextBase = {
    managedBrowserAvailable: executing && !readOnly && !approvedPlan && !executionContract &&
      (toolNames.has("browser_evaluate") || toolNames.has("tool_search")) && canSuggestManagedBrowser(input.ports),
    fullAccess: runtimeV2FullAccess(input.ports, input.command),
    globalChatRoot: input.ports.context.globalChatRoot,
    hasExplicitScriptSkill: hasExplicitExecutableSkill(input.ports.context.skillCatalog),
    hasLoadedScriptSkill: artifactSurface.hasLoadedScriptSkill,
    escapedArtifactViaScriptSkill: artifactSurface.escapedViaScriptSkill,
    priorPartialLengthTruncation,
    aggregate,
    preferredValidation,
    hasBaselineTopology: Boolean(input.ports.context.projectBaselineContext?.topology.length),
    approvedPlan,
    editorInstruction: [editorGuidance.instruction, runtimeV2UnityRouteGuidance(
      aggregate, toolNames, runtimeV2WorkspaceMcpSnapshot(input.ports), input.ports.context.runWorkspace,
    )].filter(Boolean).join("\n"),
    editorDiagnosticRepair: editorRepair,
    projectValidationReceipt,
    executionContract,
    executionContractAdvance,
    validationCorrection,
    canReportValidation,
    canReportPartial,
    projectValidationCommands,
    textEnvelope: input.textEnvelope,
    phaseLanguage: input.ports.context.phaseLanguage,
    commentaryLanguageReminder: input.live.messages.some(
      message =>
        message.role === "system" &&
        typeof message.content === "string" &&
        message.content.startsWith("[runtime-v2 context: language-contract]"),
    ),
    gameViewInstruction: visualContext.instruction,
  };
  const decisionInstructionFor = prepareRuntimeV2DecisionInstruction({
    ...decisionContextBase, command: input.command, tools: providerTools,
    sourceOnlyFrontier: effectPressure?.reason === "source_only_frontier",
    actionWindow, structuredActionRequired,
  });
  const textEnvelopeInstructions = input.textEnvelope
    ? [
        { role: "system" as const, runtimeSystemOrigin: "main_runtime_v2" as const,
          content: containsProviderTextEnvelopePrompt(input.ports.context.phaseLanguage, structuredActionRequired) },
        { role: "system" as const, runtimeSystemOrigin: "main_runtime_v2" as const,
          content: compactTextEnvelopeCatalog(providerTools) },
      ]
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
  let wireTools = resolveRuntimeV2ConcludeWireTools({
    requestMode, readOnly, textEnvelope: input.textEnvelope, isRebuild: Boolean(rebuild),
    providerTools, recoveryPressure, lastExecutedProviderTools: input.live.lastExecutedProviderTools,
  });
  if (nativeDecision || input.command.payload.visualRepair === true) {
    wireTools = projectProviderToolPrefix(input.live, input.command.run, wireTools);
  }
  let toolSchemaTokens = estimateTokens(JSON.stringify(wireTools));
  const pruneStaleExamplesForAlternativeRecovery = shouldPruneAlternativeRecoveryExamples({
    recoveryStage,
    aggregate,
    recoveringFromRejectedAction,
    trailingRepetitionFeedback,
    recoveryReason: recoveryPressure?.reason,
    liveMessages: input.live.messages,
  });
  if (rebuild) input.live.executeCompaction = undefined;
  const pendingTargetPaths = [...new Set([
    ...executionContractAdvance.pendingTargets,
    ...(approvedPlan?.pendingTargets || []),
    ...(!executionContract && !approvedPlan && executing ? directDecisionTargets(aggregate) : []),
  ])];
  const baseExecuteRequestAssemblerInput = {
    workspace: input.ports.context.runWorkspace || "",
    contextLimit: budget?.contextLimit,
    inputBudget,
    maxOutputTokens,
    toolSchemaTokens,
    providerEffectFacts,
    preferWorkset: Boolean(compilerDecision && (reuseReasoningFallback || compilerDecision.repeated || recoveryPressure?.stage === "reframe")),
    pruneStaleExamplesForAlternativeRecovery,
    stickyState: rebuild ? undefined : (input.live.executeCompaction ??= createExecuteHistoryCompactionState()),
    pendingTargetPaths,
    diagnosticSourceHints: validationCorrection.diagnosticSourceHints,
    decisionInstructionFor,
    visualMessages: visualContext.messages,
    selectVisualMessages: visualContext.selectForHistory,
    projectHistory,
    measureMessages,
    projectMessages,
    clearCoverage: () => { input.live.latestProviderRequestSourceCoverage = []; },
  };
  let activeExecuteRequestAssembler = createRuntimeV2ExecuteRequestAssembler({
    ...baseExecuteRequestAssemblerInput,
    protocolInstructions: [
      ...textEnvelopeInstructions,
      ...(concludeReceiptMessage ? [concludeReceiptMessage] : []),
      ...concludeInstructions,
    ],
  });
  let executeRequest: ReturnType<typeof activeExecuteRequestAssembler> | null = null;
  let usedExecuteStickyState = false;
  if (!readOnly) {
    try {
      executeRequest = activeExecuteRequestAssembler(canonicalDecisionConversation);
      usedExecuteStickyState = Boolean(baseExecuteRequestAssemblerInput.stickyState);
    } catch (error) {
      if (requestMode === "conclude" && isRuntimeContextBudgetExceededError(error)) {
        wireTools = input.textEnvelope ? [] : providerTools;
        toolSchemaTokens = estimateTokens(JSON.stringify(wireTools));
        const compactedConversation = projectTerminalCredentialModelMessages(
          buildCompactRuntimeV2ConcludeConversation({
            messages: history.messages,
            aggregate,
            language: input.ports.context.phaseLanguage,
          }),
          projectHistory,
        );
        activeExecuteRequestAssembler = createRuntimeV2ExecuteRequestAssembler({
          ...baseExecuteRequestAssemblerInput,
          stickyState: undefined,
          toolSchemaTokens,
          protocolInstructions: [...textEnvelopeInstructions, ...concludeInstructions],
        });
        try {
          executeRequest = activeExecuteRequestAssembler(compactedConversation);
          usedExecuteStickyState = false;
        } catch (fallbackError) {
          throw reclassifyMemoryConstrainedBudgetError(fallbackError, budget);
        }
      } else {
        throw reclassifyMemoryConstrainedBudgetError(error, budget);
      }
    }
  }
  const nextRequestReadBudget = input.tools.length === 0 ? undefined : buildRuntimeV2NextRequestReadBudget({
    ports: input.ports, command: input.command, aggregate, providerTools,
    canonicalDecisionConversation, providerEffectFacts, pruneStaleExamplesForAlternativeRecovery,
    readOnly, preferredValidation, budget, inputBudget, maxOutputTokens, needsConcludePrompt,
    toolSchemaTokens, textEnvelope: input.textEnvelope, concludeInstructions, gameView: visualContext,
    projectHistory, measureMessages, decisionBase: decisionContextBase, decisionInstructionFor,
  });
  const standardConversation = executeRequest?.standard || canonicalDecisionConversation;
  const decisionInstruction = projectHistory(decisionInstructionFor(initialCoverage));
  const unboundedMessages = [
    // Keep stable instructions, objectives and receipt pairs as the cacheable
    // prefix. Per-decision authority and protocol guidance belong at the
    // current frontier, after the evidence they govern.
    ...standardConversation,
    ...(directChat ? [] : [decisionInstruction]),
    ...textEnvelopeInstructions,
    ...visualContext.messages,
  ];
  const boundedMessages = readOnly && budget ? boundReadOnlyHistory(unboundedMessages, {
    contextLimit: budget.contextLimit,
    reservedOutputTokens: maxOutputTokens + (needsConcludePrompt ? 40 : 0),
    tools: providerTools,
    measureMessages,
    preserveUserMessages: unboundedMessages.some(message => "runtimeGuidanceId" in message && !!message.runtimeGuidanceId),
    stickyState: (input.live.readOnlyCompaction ??= createReadOnlyHistoryCompactionState()),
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
  input.live.latestProviderRequestCharacterPages = visibleRuntimeV2CharacterReplays(messages, providerEffectFacts);
  input.live.latestProviderRequestRejectedIdentities = collectOutboundRejectedActionIdentities(
    messages,
    aggregate,
  );
  const removedDecisionMessages = Math.max(
    0,
    readOnly ? unboundedMessages.length - messages.length : history.messages.length - standardConversation.length,
  );
  const approximateMessageChars = messages.reduce((total, message) => total + providerMessageChars(message), 0);
  const repeatedReads = executing && !canReportValidation && !readOnly ? executionReadPressure(aggregate) : null;
  const preserveReasoningOnRepairTimeout =
    requestMode === "validate" &&
    hasMutationTool &&
    isLocalProfile(requestSettings) &&
    settings.localReasoningMode !== "on";
  // Measure lane contention again after acquiring a slot. Queue time is
  // neither provider latency nor evidence of a private reasoning stall.
  const budgetForLane = createRuntimeV2LaneReasoningBudget({
    config: state.config,
    requestSettings,
    guardReasoningOnly,
    reasoningRequest,
    measureActionCost,
    recoveryManual: recovery.manual,
    recoveryEffort: recovery.effort,
    preserveReasoningOnRepairTimeout,
    repeatedReads,
    deliveryModelMs: delivery?.modelMs,
    truncationRecoveryOccurrence,
    estimatedInputTokens,
    budget,
    maxOutputTokens,
    observedDecodeTokensPerSec: input.live.observedLocalDecodeTokensPerSec,
  });
  const preAcquireReasoningOnlyTimeoutMs = budgetForLane(true, () => input.timeoutMs)?.options.reasoningOnlyTimeoutMs;
  const {
    thinkingBudgetTokens: preAcquireThinkingBudgetTokens,
    bufferedToolTimeouts: preAcquireBufferedToolTimeouts,
  } = resolveRuntimeV2LocalStreamTuning({
    config: state.config,
    requestSettings,
    guardReasoningOnly,
    reasoningRequest,
    recoveryEffort: recovery.effort,
    wireToolsCount: wireTools.length,
    maxOutputTokens,
    reasoningOnlyTimeoutMs: preAcquireReasoningOnlyTimeoutMs,
    observedDecodeTokensPerSec: input.live.observedLocalDecodeTokensPerSec,
    remainingDeadlineMs: input.timeoutMs,
    activeLaneOffset: 1,
  });
  if (rebuild) {
    rebuild.verify(canonicalDecisionConversation, standardConversation, requestSettings, estimatedInputTokens, approximateMessageChars);
    input.ports.logStoreEvent("runtime_v2_provider_input_rebuilt", {
      turnId: input.command.run.turnId, runId: input.command.run.runId, commandKey: input.command.idempotencyKey,
      previousInputTokens: rebuild.previousTokens, estimatedInputTokens, inputBudget, maxOutputTokens,
    });
  }
  const getDisposition = () => readOnly && budget ? input.live.readOnlyCompaction?.lastDisposition :
    usedExecuteStickyState ? input.live.executeCompaction?.lastDisposition : null;
  const stickyCompactionStatus = getDisposition() ?? null;
  input.ports.logStoreEvent("runtime_v2_context_prepared", {
    ...buildRuntimeV2ContextPreparedEvent({
      command: input.command, ports: input.ports, live: input.live, aggregate, messages,
      standardConversation, canonicalDecisionConversation, historyMessagesCount: history.messages.length,
      historyTotalMessages: history.historyMessages, priorConversationTurns: history.priorTurns,
      providerTools, wireTools, toolNames, hasMutationTool, approximateMessageChars,
      preferredValidation, effectiveToolChoice, sourceOnlyFrontier, actionWindow,
      executionContract, executionContractAdvance, validationCorrection,
      structuredActionRequired, forceStructuredAction, actionOnlyCharLimit,
      maxOutputTokens, inputBudget, estimatedInputTokens, requestSettings, settings,
      reasoningRequest, preAcquireReasoningOnlyTimeoutMs,
      escapedArtifactViaScriptSkill: artifactSurface.escapedViaScriptSkill,
      preAcquireThinkingBudgetTokens,
      preAcquireBufferedToolTimeouts,
      reuseReasoningFallback,
      compilerDiagnosticsRepeated: compilerDecision?.repeated ?? null,
      recoveryPressure, readOnly, removedDecisionMessages,
      initialCoverage: input.preparedRead ? undefined : initialCoverage, repeatedReads,
      pendingTargetCount: executionContract || approvedPlan ? pendingTargetPaths.length : undefined,
    }),
    ...(shellCorrection ? { shellInputCorrection: shellCorrection } : {}),
    ...(stickyCompactionStatus ? { stickyCompactionStatus } : {}),
  });
  // Even a read proposed during intake needs the real next-request budget.
  // No native transport has been proven and no source has been shown yet.
  if (input.preparedRead) {
    input.signal.throwIfAborted();
    input.ports.logStoreEvent("runtime_v2_prepared_workspace_read_adopted", {
      turnId: input.command.run.turnId, runId: input.command.run.runId,
      commandKey: input.command.idempotencyKey,
      toolNames: input.preparedRead.toolCalls.map(call => call.name),
    });
    input.live.latestProviderRequestSourceCoverage = [];
    input.live.latestProviderRequestSkillGuidanceWindows = [];
    return { ...input.preparedRead, nextRequestReadBudget };
  }
  const requestTokenBudget = Math.max(2_048, estimatedInputTokens + maxOutputTokens);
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
    canConcludeWithProse: canConcludeWithProse || canReportPartial,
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
  const laneWaitMs = Math.max(0, Date.now() - laneStartedAt);
  const streamWallStartedAt = Date.now();
  const remainingDeadlineMs = () => typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
    ? Math.max(1, input.timeoutMs - (Date.now() - laneStartedAt)) : input.timeoutMs;
  let result: Awaited<ReturnType<typeof streamChatCompletion>>;
  let reasoningFallbackApplied = false;
  let privateRecoveryExhausted = false;
  let retryFact: RuntimeV2NormalizedProviderResult["retry"];
  let carryReasoningFallback = reuseReasoningFallback;
  let responseStarted = false;
  let attemptStartedAt = 0;
  let attemptDecodeStartedAt = 0;
  let dispatchCount = 0;
  const withheldDraft = executing && !canReportValidation ? heldDraft(aggregate) : undefined;
  const wireCallbacks = createRuntimeV2WireCallbacks({
    retryDisposition: getDisposition,
    onResponseStarted: () => {
      responseStarted = true;
      if (!attemptDecodeStartedAt) attemptDecodeStartedAt = Date.now();
    },
    onDispatch: () => {
      dispatchCount++;
      attemptStartedAt = Date.now();
      attemptDecodeStartedAt = 0;
      if (retryFact) activity.retrying(retryFact);
    },
    lane,
    activity,
    logRequestTiming,
    contextAudit: runtimeV2MainProviderContextAudit(input.command, input.ports, input.live.authorization?.toolCatalog,
      stickyCompactionStatus, laneWaitMs),
    // Suppress a live replay of an already held public draft. The Capsule
    // can recover the original from the committed response.
    withheldDraft,
    // If a compacted recovery has no surviving draft, the stream cannot
    // be distinguished from a replay until the decision is admitted.
    allowPublicText: !input.textEnvelope &&
      !(executing && !canReportValidation && !withheldDraft && recoveryPressure?.reason === "non_actionable_response") &&
      (readOnly || requestMode === "conclude" || providerTools.length > 0),
    phaseLanguage: input.ports.context.phaseLanguage,
    localReasoning: state.config.activeProfile === "local",
    showLocalReasoningDetails: () => input.ports.get().config.showLocalReasoningDetails === true,
    appendStreamedText: (token) => {
      streamedText += token;
    },
  });
  let sending = false;
  try {
    logRequestTiming("lane_acquired", { elapsedMs: laneWaitMs });
    // Resolve adapter settings before sending. Sampling throughput after a
    // completed stream must not redispatch that model request on setup failure.
    const local = isLocalProfile(requestSettings);
    const reasoningBudget = budgetForLane(false, remainingDeadlineMs);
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
      assembleExecuteRequest: activeExecuteRequestAssembler,
      projectMessages,
      measureMessages,
    });
    activity.preparing();
    const callbacks = wireCallbacks(rebuild ? "input_retry" : "initial");
    if (nativeDecision) {
      commitProviderToolPrefix(input.live, input.command.run, wireTools);
      if (executing) input.live.lastExecutedProviderTools = [...wireTools];
    }
    markRuntimeV2AnchorSent(input.live);
    input.live.lastPartialLengthTruncation = null;
    sending = true;
    const {
      thinkingBudgetTokens: initialThinkingBudgetTokens,
      bufferedToolTimeouts: initialBufferedToolTimeouts,
    } = resolveRuntimeV2LocalStreamTuning({
      config: state.config,
      requestSettings,
      guardReasoningOnly,
      reasoningRequest,
      recoveryEffort: recovery.effort,
      wireToolsCount: wireTools.length,
      maxOutputTokens,
      reasoningOnlyTimeoutMs: reasoningBudget?.options.reasoningOnlyTimeoutMs,
      observedDecodeTokensPerSec: input.live.observedLocalDecodeTokensPerSec,
      remainingDeadlineMs: input.timeoutMs,
    });
    const initialStreamSettings: StreamSettings = initialThinkingBudgetTokens
      ? { ...requestSettings, thinkingBudgetTokens: initialThinkingBudgetTokens }
      : requestSettings;
    result = await streamChatCompletion(
      messages,
      initialStreamSettings,
      callbacks,
      input.signal,
      wireTools,
      maxOutputTokens,
      {
        usageOwner: input.command.run,
        ...(effectiveToolChoice ? { toolChoice: effectiveToolChoice } : {}),
        ...visualContext.options,
        timeoutMs: input.timeoutMs,
        contextOwnership: "caller",
        reasoningOnlyCharLimit,
        ...reasoningBudget?.options,
        ...initialBufferedToolTimeouts,
        ...(repetitionScope && { reasoningRepetitionScope: repetitionScope }),
        actionOnlyCharLimit,
        ...(omitMaxTokens ? { omitMaxTokens: true } : {}),
      },
    );
    recordObservedDecodeThroughput(input, result, local, attemptDecodeStartedAt || attemptStartedAt);
    const recovered = await runRuntimeV2ReasoningRecoveryIfNeeded({
      input,
      result,
      activity,
      settings,
      requestSettings,
      local,
      streamWallStartedAt,
      getAttemptStartedAt: () => attemptDecodeStartedAt || attemptStartedAt,
      wireTools,
      maxOutputTokens,
      effectiveToolChoice,
      visualOptions: visualContext.options,
      remainingDeadlineMs,
      repetitionScope,
      reasoningBudget,
      rebuild: Boolean(rebuild),
      reuseReasoningFallback,
      providerToolsCount: providerTools.length,
      reasoningToggle: adapterCapabilities.reasoningToggle,
      structuredActionRequired,
      preserveReasoningOnRepairTimeout,
      recovery,
      allowEffortFallback,
      guardReasoningOnly,
      truncationRecoveryOccurrence,
      runAdaptiveEffort,
      budgetForLane,
      reasoningOnlyCharLimit,
      actionOnlyCharLimit,
      omitMaxTokens,
      compilerRecoveryScope,
      reasoningActionScope,
      streamedText,
      toolsClosed,
      canConcludeWithProse,
      canReportPartial,
      requestMode,
      rebuildRetryMessages,
      wireCallbacks,
      onRetryFact: (fact) => { retryFact = fact; },
    });
    result = recovered.result;
    streamedText = recovered.streamedText;
    reasoningFallbackApplied = recovered.reasoningFallbackApplied;
    privateRecoveryExhausted = recovered.privateRecoveryExhausted;
    retryFact = recovered.retryFact;
    carryReasoningFallback = recovered.carryReasoningFallback;
  } catch (error) {
    if (measureActionCost) delete input.live.reasoningCost;
    input.live.latestProviderRequestSourceCoverage = [];
    input.live.latestProviderRequestSkillGuidanceWindows = [];
    input.signal.throwIfAborted();
    if (!sending && (error instanceof TypeError || error instanceof ReferenceError)) {
      throw new RuntimeV2ProviderSetupError(error);
    }
    lane.reportFailure(error);
    const rejection = explicitProviderInputOverflow(error);
    if (rejection === null) throw error;
    if (rebuild || input.allowInputRebuild === false || readOnly || responseStarted || dispatchCount > 1 ||
        reasoningFallbackApplied || visualContext.messages.length || input.live.unityGameViewImageRejected || input.live.validationVisualImageRejected ||
        (requestMode !== "execute" && requestMode !== "validate" && requestMode !== "conclude")) {
      throw new RuntimeContextBudgetExceededError("RUNTIME_CONTEXT_BUDGET_EXCEEDED: provider rejected the request input");
    }
    throw new RuntimeV2InputRebuild({
      rejection, budget, tokens: estimatedInputTokens, chars: approximateMessageChars, outputTokens: maxOutputTokens,
      messages, effects: providerEffectFacts, settings: requestSettings,
    });
  } finally {
    lane.release();
  }
  visualContext.record(result.visualTransportReceipt);
  const { protocolContent, providerResult } = processExecutionProviderResponse({
    input, result, streamedText, reasoningFallbackApplied, repetitionScope, privateRecoveryExhausted,
    preserveAssistantReasoning: requestSettings.preserveAssistantReasoning === true,
    toolCount: providerTools.length,
  });
  if (measureActionCost && !input.signal.aborted && (reasoningRequest === "auto" || reuseReasoningFallback)) {
    recordRuntimeV2ReasoningSample(input.live, input.command.idempotencyKey, streamWallStartedAt, retryFact, reuseReasoningFallback);
  }
  if (!input.signal.aborted && !providerResult.diagnostics.length &&
      (providerResult.toolCalls.length || (!canConcludeWithProse && providerResult.visibleText?.trim()))) {
    void input.ports.context.contextBudgetRefresh?.afterResponse(state.config);
  }
  logRuntimeV2NormalizedShape(input.ports, input.command, providerResult, protocolContent);
  return {
    ...providerResult,
    ...(retryFact ? { retry: retryFact } : {}),
    canConcludeWithProse,
    canReportPartial,
    ...(carryReasoningFallback && providerResult.toolCalls.length > 0 && !providerResult.diagnostics.length
      ? { reasoningActionScope }
      : {}),
    ...(nextRequestReadBudget ? { nextRequestReadBudget } : {}),
  };
}
