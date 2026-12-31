import { commitProviderToolPrefix, projectProviderToolPrefix } from "./providerToolPrefix";
import { markRuntimeV2AnchorSent } from "./executionProviderAnchors";
import {
  runProviderRequestLifecycle,
  type RuntimeV2ProviderRequestInput,
  type RuntimeV2ProviderRequestResult,
} from "./executionProviderRequestLifecycle";
import { RuntimeV2InputRebuild } from "./executionInputRecovery";
import { immediateShellCorrection } from "./executionRecoveryContext";
import { canSuggestManagedBrowser } from "./executionAuthorizationContext";
import { executionReadPressure } from "../../lib/runtime/executionReadPressure";
import { executionDeliveryProgress } from "../../lib/runtime/executionDeliveryProgress";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { hasExplicitExecutableSkill } from "../../lib/agentSkills";
import {
  adaptiveReasoningPolicy,
  createReasoningOnlyBudget,
  isLowerLocalReasoningEffort,
  isOmlxReasoningProvider,
  resolveLocalThinkingBudgetTokens,
  stepDownLocalReasoningEffort,
  stepUpLocalReasoningEffort,
} from "./adaptiveReasoning";
import { claimReasoningRecovery, reasoningRepetitionScope } from "./executionReasoningRepetition";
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
import { acquireModelLane, getModelLaneActiveRequestCount } from "../../lib/modelLaneCoordinator";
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
  type RuntimeV2ProviderRecoveryPressure,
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
  RUNTIME_V2_EXECUTION_ACTIONLESS_CHAR_LIMIT,
  RUNTIME_V2_EXECUTION_REASONING_ONLY_CHAR_LIMIT,
  RUNTIME_V2_EXECUTION_REQUIRED_ACTIONLESS_CHAR_LIMIT,
  beginRuntimeV2ActionReasoningScope,
  buildRuntimeV2ConcludePrompt,
  canRuntimeV2RequestConcludeWithProse,
  recordRuntimeV2ReasoningSample,
  stalledReasoningCharLimit,
  providerMessageChars,
  runtimeV2ExecutionEffectiveToolChoice,
  runtimeV2ExecutionProviderOutputTokenLimit,
  runtimeV2ExecutionReasoningRequest,
  runtimeV2RecoveryRequiresStructuredAction,
  shouldRetryRuntimeV2WithoutReasoning,
} from "./executionProviderRequestPolicy";
import {
  createRuntimeV2RetryMessageRebuilder,
  heldDraft, createRuntimeV2WireCallbacks,
} from "./executionProviderStream";
import { processExecutionProviderResponse, recordObservedDecodeThroughput } from "./executionProviderResponse";
import { createRuntimeV2ExecuteRequestAssembler, directDecisionTargets } from "./executionProviderRequestContext";
import { createExecuteHistoryCompactionState } from "./executionProviderDecisionView";
import { isPrivateReasoningTruncation, runRuntimeV2ReasoningTruncationRetry } from "./executionProviderReasoningRetry";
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
  const recovery = adaptiveReasoningPolicy(state.config, settings);
  const allowEffortFallback = state.config.allowReasoningEffortFallback !== false;
  const truncationRecoveryOccurrence = recoveryPressure?.reason === "output_truncated"
    ? Math.max(1, Number(recoveryPressure.occurrence) || 1)
    : 0;
  const runAdaptiveEffort =
    recovery.enabled &&
    recovery.manual &&
    allowEffortFallback &&
    input.live.adaptiveLocalReasoningEffort &&
    isLowerLocalReasoningEffort(input.live.adaptiveLocalReasoningEffort, recovery.effort)
      ? input.live.adaptiveLocalReasoningEffort
      : undefined;
  const steppedRecoveryEffort = truncationRecoveryOccurrence > 0 && recovery.enabled && recovery.manual
    ? stepDownLocalReasoningEffort(runAdaptiveEffort ?? recovery.effort, truncationRecoveryOccurrence)
    : undefined;
  const recoveryEffort = steppedRecoveryEffort && runAdaptiveEffort
    ? isLowerLocalReasoningEffort(steppedRecoveryEffort, runAdaptiveEffort) ? steppedRecoveryEffort : runAdaptiveEffort
    : steppedRecoveryEffort ?? runAdaptiveEffort;
  const delivery = executing && !readOnly && aggregate?.run?.identity &&
    isSameCanonicalRunIdentity(aggregate.run.identity, input.command.run) ? executionDeliveryProgress(aggregate) : null;
  const repetitionScope = delivery
    ? reasoningRepetitionScope(input.live, input.command.run, delivery.boundarySequence) : undefined;
  const { guardReasoningOnly, reasoningActionScope, reuseReasoningFallback, measureActionCost } = beginRuntimeV2ActionReasoningScope({
    live: input.live, aggregate, run: input.command.run, mode: requestMode, approvalKey: approvedPlan?.approvalKey,
    directPhase: executing && !canReportValidation && !readOnly ? input.command.phase : undefined,
    guidanceSequence: aggregate?.events.reduce((latest, e) => e.type === "guidance.admitted" ? e.sequence : latest, 0),
    compilerKey: compilerRecoveryScope, settings, textEnvelope: input.textEnvelope,
    eligible: input.tools.length > 0 && recovery.enabled,
  });
  // A repeated held reply needs a different decision. Preserve the full
  // output budget for large actions, and leave normal prose recovery alone.
  const forceStructuredAction = !readOnly && !canReportValidation && (
    trailingRepetitionFeedback ||
    !!actionWindow ||
    (executing && recoveryPressure?.repeatedWithheldReply === true) ||
    runtimeV2RecoveryRequiresStructuredAction(
      recoveryPressure as RuntimeV2ProviderRecoveryPressure | null,
    ));
  const recoveryStage = String(recoveryPressure?.stage || "").trim();
  const structuredActionRequired = forceStructuredAction || !readOnly && !canReportValidation && (
    executionContractAdvance.required || validationCorrection.active || validationCorrection.validationCommandUnavailable
  );
  const effectiveToolChoice = runtimeV2ExecutionEffectiveToolChoice({
    requested: input.toolChoice,
    tools: providerTools,
    textEnvelope: input.textEnvelope,
    forceStructuredAction,
  });
  const actionOnlyCharLimit =
    (requestMode === "execute" || requestMode === "validate") && !canConcludeWithProse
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
  });
  // A parser rejection already has an exact correction. Use the adapter's
  // direct response for this decision only, without changing prior history,
  // the user's reasoning preference, or the next action's reasoning scope.
  const shellCorrection = guardReasoningOnly && settings.localReasoningMode === "auto" &&
    derivedReasoningRequest === "auto" && !reuseReasoningFallback && !canReportValidation &&
    !readOnly && !compilerDecision && !validationCorrection.active && toolNames.has("run_command")
      ? immediateShellCorrection(aggregate, input.command) : undefined;
  const reasoningRequest = reuseReasoningFallback || shellCorrection ? "off" : derivedReasoningRequest;
  const maxOutputTokens = rebuild?.outputTokens ?? runtimeV2ExecutionProviderOutputTokenLimit(
    input.command,
    input.textEnvelope,
    budget,
    input.live.latestProviderActionWindow,
    { reasoningActive: reasoningRequest !== "off" },
  );
  const reasoningOnlyCharLimit = structuredActionRequired ? RUNTIME_V2_EXECUTION_REASONING_ONLY_CHAR_LIMIT
    : stalledReasoningCharLimit(recoveryPressure as RuntimeV2ProviderRecoveryPressure | null, maxOutputTokens,
        guardReasoningOnly && !recovery.manual && executing && !canReportValidation && !readOnly && reasoningRequest !== "off");
  const requestSettings = reasoningRequest === settings.reasoningRequest && !recoveryEffort
    ? settings
    : {
        ...settings,
        reasoningRequest,
        ...(recoveryEffort ? { localReasoningEffort: recoveryEffort } : {}),
        preserveAssistantReasoning:
          reasoningRequest === settings.reasoningRequest || shellCorrection || measureActionCost
            ? settings.preserveAssistantReasoning
            : false,
      };
  const omitMaxTokens = !budget && !isLocalProfile(requestSettings);
  const decisionContextBase = {
    managedBrowserAvailable: executing && !readOnly && !approvedPlan && !executionContract &&
      (toolNames.has("browser_evaluate") || toolNames.has("tool_search")) && canSuggestManagedBrowser(input.ports),
    fullAccess: runtimeV2FullAccess(input.ports, input.command),
    globalChatRoot: input.ports.context.globalChatRoot,
    hasExplicitScriptSkill: hasExplicitExecutableSkill(input.ports.context.skillCatalog),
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
  const budgetForLane = (queued: boolean, deadline: () => number | undefined, retry = false,
    effort = requestSettings.localReasoningEffort ?? recovery.effort, recoveryLimitMs?: number) =>
    guardReasoningOnly && reasoningRequest !== "off" ? createReasoningOnlyBudget(() => ({
      readPressure: measureActionCost || recovery.manual ? repeatedReads : null,
      deliveryModelMs: delivery?.modelMs,
      isLocal: isLocalProfile(requestSettings),
      effort, reserveRetry: (recovery.manual || preserveReasoningOnRepairTimeout) && !retry,
      ...(truncationRecoveryOccurrence > 0 ? { truncationRecoveryOccurrence } : {}),
      activeLaneRequests: Math.max(1, getModelLaneActiveRequestCount(state.config) + Number(queued)),
      estimatedInputTokens, contextLimit: budget?.contextLimit,
      outputBudgetTokens: budget?.outputBudget ? maxOutputTokens : undefined,
      observedDecodeTokensPerSec: input.live.observedLocalDecodeTokensPerSec,
      remainingDeadlineMs: deadline(),
    }), recoveryLimitMs) : undefined;
  const preAcquireReasoningOnlyTimeoutMs = budgetForLane(true, () => input.timeoutMs)?.options.reasoningOnlyTimeoutMs;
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
      reasoningRequest, preAcquireReasoningOnlyTimeoutMs, reuseReasoningFallback,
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
    sending = true;
    const initialThinkingBudgetTokens =
      isOmlxReasoningProvider(requestSettings) &&
      guardReasoningOnly &&
      reasoningRequest !== "off" &&
      requestSettings.localReasoningMode === "on"
        ? resolveLocalThinkingBudgetTokens({
            effort: requestSettings.localReasoningEffort ?? recovery.effort,
            maxOutputTokens,
            timeoutMs: reasoningBudget?.options.reasoningOnlyTimeoutMs,
            observedDecodeTokensPerSec: input.live.observedLocalDecodeTokensPerSec,
            activeLaneRequests: typeof getModelLaneActiveRequestCount === "function"
              ? Math.max(1, getModelLaneActiveRequestCount(state.config))
              : 1,
            isRetry: false,
          })
        : undefined;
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
        ...(repetitionScope && { reasoningRepetitionScope: repetitionScope }),
        actionOnlyCharLimit,
        ...(omitMaxTokens ? { omitMaxTokens: true } : {}),
      },
    );
    recordObservedDecodeThroughput(input, result, local, attemptDecodeStartedAt || attemptStartedAt);
    const repeatedReasoning = result.clientStopReason === "reasoning_repetition";
    const reasoningOnly = isPrivateReasoningTruncation(result);
    const recoveryLimitMs = reasoningOnly ? reasoningBudget?.recoveryMs() : undefined;
    // A different timeout signal or an unproductive read must not reopen
    // recovery. The next ordinary decision still gets its normal first pass.
    const privateStall = reasoningOnly && (repeatedReasoning || result.clientStopReason === "reasoning_only_timeout");
    privateRecoveryExhausted = recoveryLimitMs === 0 ||
      !!(repetitionScope && privateStall && !claimReasoningRecovery(repetitionScope));
    const canRecover = !privateRecoveryExhausted && (repeatedReasoning ? !!repetitionScope : !rebuild && !reuseReasoningFallback);
    if (
      canRecover && shouldRetryRuntimeV2WithoutReasoning({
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
      reasoningFallbackApplied = true;
      privateRecoveryExhausted = reasoningOnly;
      retryFact = {
        reason: repeatedReasoning ? "reasoning_repetition" :
          result.clientStopReason === "reasoning_only_timeout" ? "reasoning_only_timeout" : "output_truncated",
        at: Date.now(),
        elapsedMs: Math.max(0, Date.now() - streamWallStartedAt),
      };
      const keepThinkingOnThisRetry =
        preserveReasoningOnRepairTimeout &&
        result.clientStopReason === "reasoning_only_timeout" &&
        !repeatedReasoning;
      const retry = await runRuntimeV2ReasoningTruncationRetry({
        result, live: input.live, ports: input.ports, command: input.command,
        signal: input.signal, activity, requestSettings, wireTools, maxOutputTokens,
        effectiveToolChoice, visualOptions: visualContext.options, timeoutMs: remainingDeadlineMs(),
        repetitionScope,
        truncationRecoveryOccurrence,
        ...((recovery.manual || keepThinkingOnThisRetry) && guardReasoningOnly ? {
          ...(recovery.manual ? {
            retryEffort: truncationRecoveryOccurrence > 0
              ? stepDownLocalReasoningEffort(requestSettings.localReasoningEffort ?? recovery.effort, 1)
              : runAdaptiveEffort
                ? stepDownLocalReasoningEffort(runAdaptiveEffort, 1)
                : recovery.retryEffort,
          } : {}),
          retryReasoningBudget: (effort) => budgetForLane(false, remainingDeadlineMs, true, effort, recoveryLimitMs),
        } : {}),
        reasoningOnlyCharLimit, actionOnlyCharLimit, omitMaxTokens,
        reasoningToggle: !keepThinkingOnThisRetry &&
          adapterCapabilities.reasoningToggle && settings.reasoningRequest !== "explicit" && settings.localReasoningMode !== "on" &&
          (!repeatedReasoning || recovery.enabled),
        compilerRecoveryScope, reasoningActionScope, streamedText, toolsClosed,
        structuredActionRequired, canConcludeWithProse, canReportPartial,
        rebuildRetryMessages, wireCallbacks,
      });
      recordObservedDecodeThroughput(input, retry.result, local, attemptDecodeStartedAt || attemptStartedAt);
      streamedText = "";
      carryReasoningFallback = retry.carryReasoningFallback;
      result = retry.result;
      if (
        result.clientStopReason === "reasoning_only_timeout" &&
        isPrivateReasoningTruncation(result) &&
        !input.signal.aborted &&
        adapterCapabilities.reasoningToggle &&
        recovery.manual &&
        allowEffortFallback &&
        providerTools.length > 0 &&
        !input.textEnvelope &&
        (requestMode === "execute" || requestMode === "validate")
      ) {
        input.ports.logStoreEvent("runtime_v2_provider_reasoning_truncated", {
          turnId: input.command.run.turnId,
          runId: input.command.run.runId,
          commandKey: input.command.idempotencyKey,
          phase: input.command.phase,
          mode: String(input.command.payload.mode || ""),
          finishReason: result.finishReason,
          stopSource: "client_guard",
          clientStopReason: "reasoning_only_timeout",
          reasoningChars: result.streamDiagnostics?.reasoningChars ?? result.reasoningContent?.length ?? 0,
          actionChars: 0,
          truncationKind: "reasoning_without_action",
          recovery: "tier2_reasoning_off_fallback",
          inputTokens: result.usage?.inputTokens ?? null,
          outputTokens: result.usage?.outputTokens ?? null,
        });
        const tier2Settings: StreamSettings = {
          ...requestSettings,
          reasoningRequest: "off",
          localReasoningEffort: undefined,
          thinkingBudgetTokens: undefined,
          preserveAssistantReasoning: false,
        };
        const tier2Messages = rebuildRetryMessages(input.live.messages.length);
        const tier2Result = await streamChatCompletion(
          tier2Messages,
          tier2Settings,
          wireCallbacks("reasoning_retry"),
          input.signal,
          wireTools,
          maxOutputTokens,
          {
            usageOwner: input.command.run,
            ...(effectiveToolChoice ? { toolChoice: effectiveToolChoice } : {}),
            ...visualContext.options,
            timeoutMs: remainingDeadlineMs(),
            contextOwnership: "caller",
            actionOnlyCharLimit,
            ...(omitMaxTokens ? { omitMaxTokens: true } : {}),
          },
        );
        recordObservedDecodeThroughput(input, tier2Result, local, attemptDecodeStartedAt || attemptStartedAt);
        result = tier2Result;
        carryReasoningFallback = false;
      }
      if (!result.toolCalls.length || input.signal.aborted) input.live.consecutiveReasoningTruncations = 0;
    } else if (result.toolCalls.length > 0 || (result.semanticContent || result.content).trim()) {
      input.live.consecutiveReasoningTruncations = 0;
    }
    if (!input.signal.aborted) {
      if (retryFact?.reason === "reasoning_only_timeout") {
        input.live.runReasoningTimeoutCount += 1;
        input.live.runReasoningCleanStreak = 0;
        if (recovery.enabled && recovery.manual && allowEffortFallback && input.live.runReasoningTimeoutCount >= 2) {
          const currentBase = input.live.adaptiveLocalReasoningEffort ?? recovery.effort;
          const stepped = stepDownLocalReasoningEffort(currentBase, 1);
          if (stepped) {
            input.live.adaptiveLocalReasoningEffort = stepped;
            input.live.runReasoningTimeoutCount = 0;
          }
        }
      } else if (result.toolCalls.length > 0 || (result.semanticContent || result.content).trim()) {
        input.live.runReasoningCleanStreak += 1;
        if (input.live.adaptiveLocalReasoningEffort && input.live.runReasoningCleanStreak >= 3) {
          const nextUp = stepUpLocalReasoningEffort(input.live.adaptiveLocalReasoningEffort, recovery.effort);
          input.live.adaptiveLocalReasoningEffort = nextUp === recovery.effort ? undefined : nextUp;
          input.live.runReasoningCleanStreak = 0;
        }
      }
    }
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
