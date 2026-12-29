import { logCollaboration } from "../../lib/sessionCollaborationLog";
import { sessionMemberFor, activeCollaboration } from "../../lib/sessionCollaboration";
import { commitProviderToolPrefix, projectProviderToolPrefix } from "./providerToolPrefix";
import { markRuntimeV2AnchorSent } from "./executionProviderAnchors";
import { RuntimeV2InputRebuild } from "./executionInputRecovery";
import { immediateShellCorrection } from "./executionRecoveryContext";
import { executionReadPressure } from "../../lib/runtime-v2/executionReadPressure";
import { explicitProviderInputOverflow } from "../../lib/providerRequestFailure";
import { isRuntimeContextBudgetExceededError, RuntimeContextBudgetExceededError } from "../../lib/runtimeContextBudgetError";
import { reclassifyMemoryConstrainedBudgetError } from "../../lib/runtimeContextBudget";
import { runtimeV2FullAccess } from "./executionFullAccess";
import { appendRuntimeV2GuidanceHistory } from "../../lib/runtime-v2/guidance";
import { compilerHandoffStatus } from "./executionCompilerHandoff";
import { runtimeV2CommandFailureForReport } from "../../lib/runtime-v2/completion";
import { createTerminalCredentialProjection, projectTerminalCredentialModelMessages } from "../../lib/terminalCredentialHistory";
import { boundReadOnlyHistory, createReadOnlyHistoryCompactionState } from "./readOnlyHistory";
import { beginCapsuleModelActivity } from "../../lib/capsuleLiveActivity";
import { collaborationInstruction } from "./sessionCoordinator";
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
import { isLocalProfile, streamChatCompletion, type OpenAiToolChoice } from "../../lib/streaming";
import { runtimeV2WorkspaceMcpSnapshot } from "./executionUnityOfficialMcp";
import { runtimeV2UnityRouteGuidance, runtimeV2ExecutionEditorGuidance } from "./executionEditorGuidance";
import { runtimeV2UnityCompilerDecision } from "../../lib/runtime-v2/unityRepairLoop";
import { runtimeV2TurnVisualRequestContext, withRuntimeV2VisualFallbacks } from "./executionValidationVisual";
import { runtimeV2VerificationObstacleHandoffReady } from "./executionVerificationGuidance";
import type { ToolDefinition } from "../../lib/toolSchemas";
import {
  runtimeV2PublicProgressCommentary,
  type RuntimeV2Command,
  type RuntimeV2NormalizedProviderResult,
  type RuntimeV2ProviderRecoveryPressure,
} from "../../lib/runtime-v2";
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
  type RuntimeV2ExecutionPortsInput,
  type RuntimeV2LiveExecutionState,
} from "./executionContext";
import type { RuntimeV2NextRequestReadBudgetContext } from "./executionBatchReadBudget";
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
  deriveRuntimeV2ReasoningOnlyTimeoutMs,
  recordRuntimeV2ReasoningSample,
  stalledReasoningCharLimit,
  providerMessageChars,
  runtimeV2ExecutionEffectiveToolChoice,
  runtimeV2ExecutionProviderOutputTokenLimit,
  runtimeV2ExecutionReasoningRequest,
  normalizeRuntimeV2ExecutionResponse,
  runtimeV2ProviderWireShape,
  runtimeV2RecoveryRequiresStructuredAction,
  shouldRetryRuntimeV2WithoutReasoning,
} from "./executionProviderRequestPolicy";
import {
  createRuntimeV2RetryMessageRebuilder,
  heldDraft, createRuntimeV2WireCallbacks,
} from "./executionProviderStream";
import { createRuntimeV2ExecuteRequestAssembler, directDecisionTargets } from "./executionProviderRequestContext";
import { createExecuteHistoryCompactionState } from "./executionProviderDecisionView";
import { runRuntimeV2ReasoningTruncationRetry } from "./executionProviderReasoningRetry";
import { buildRuntimeV2ContextPreparedEvent, logRuntimeV2NormalizedShape, resolveRuntimeV2ConcludeWireTools } from "./executionProviderRequestTelemetry";

export * from "./executionProviderRequestPolicy";

export { providerModeInstruction, runtimeV2EditableSourceAnchor } from "./executionProviderInstruction";

interface RuntimeV2ProviderRequestInput {
  preparedRead?: RuntimeV2NormalizedProviderResult | null;
  allowInputRebuild?: boolean;
  onInputRebuild?: () => void;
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
  readonly canConcludeWithProse?: boolean;
  readonly canReportPartial?: boolean;
  /** Process-local next-request budget snapshot used to size admitted tool batches. */
  readonly nextRequestReadBudget?: RuntimeV2NextRequestReadBudgetContext;
};

export async function requestRuntimeV2ProviderOnce(
  input: RuntimeV2ProviderRequestInput,
): Promise<RuntimeV2ProviderRequestResult> {
  const activity = beginCapsuleModelActivity(input.command.run, input.command.idempotencyKey, input.signal);
  let deferred = false;
  try {
    let result: RuntimeV2ProviderRequestResult;
    try {
      result = await withRuntimeV2VisualFallbacks(input.ports, input.command, input.signal,
        () => performRuntimeV2ProviderRequest(input, activity));
    } catch (error) {
      input.signal.throwIfAborted();
      if (!(error instanceof RuntimeV2InputRebuild)) throw error;
      // This is the same decision, deadline and tool surface. No new Run,
      // tool call, extra summarizer or transport negotiation is involved.
      try {
        input.onInputRebuild?.();
        result = await performRuntimeV2ProviderRequest(input, activity, error);
        input.live.parentDecisionBudget = error.budget;
      } catch (retryError) {
        input.live.latestProviderRequestSourceCoverage = [];
        input.live.latestProviderRequestSkillGuidanceWindows = [];
        input.signal.throwIfAborted();
        throw retryError;
      }
    }
    // Keep streamed text until the command commits its presentation decision.
    // Only admission can say why a reply was withheld.
    const awaitingAdmission = (input.command.payload.mode === "execute" || input.command.payload.mode === "validate") &&
      !result.canConcludeWithProse && !result.toolCalls.length && !result.diagnostics.length && result.visibleText?.trim();
    if (input.deferPresentationCleanup && !input.signal.aborted && !input.textEnvelope &&
        (awaitingAdmission || runtimeV2PublicProgressCommentary(result))) {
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
  const visualContext = runtimeV2TurnVisualRequestContext(input.ports, input.command, aggregate);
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
  const { guardReasoningOnly, reasoningActionScope, reuseReasoningFallback, measureActionCost } = beginRuntimeV2ActionReasoningScope({
    live: input.live, aggregate, run: input.command.run, mode: requestMode, approvalKey: approvedPlan?.approvalKey,
    directPhase: executing && !canReportValidation && !readOnly ? input.command.phase : undefined,
    guidanceSequence: aggregate?.events.reduce((latest, e) => e.type === "guidance.admitted" ? e.sequence : latest, 0),
    compilerKey: compilerRecoveryScope, settings, textEnvelope: input.textEnvelope,
    eligible: input.tools.length > 0 && state.config.activeProfile === "local" && adapterCapabilities.reasoningToggle,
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
        guardReasoningOnly && executing && !canReportValidation && !readOnly && reasoningRequest !== "off");
  const requestSettings = reasoningRequest === settings.reasoningRequest
    ? settings
    : {
        ...settings,
        reasoningRequest,
        preserveAssistantReasoning: shellCorrection || measureActionCost ? settings.preserveAssistantReasoning : false,
      };
  const omitMaxTokens = !budget && !isLocalProfile(requestSettings);
  const decisionContextBase = {
    fullAccess: runtimeV2FullAccess(input.ports, input.command),
    globalChatRoot: input.ports.context.globalChatRoot,
    aggregate,
    preferredValidation,
    hasBaselineTopology: Boolean(input.ports.context.projectBaselineContext?.topology.length),
    approvedPlan,
    editorInstruction: [collaborationInstruction(input.ports), editorGuidance.instruction, runtimeV2UnityRouteGuidance(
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
    phaseLanguage: input.ports.context.phaseLanguage,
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
  if (nativeDecision) wireTools = projectProviderToolPrefix(input.live, input.command.run, wireTools);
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
  // Measure lane contention again after acquiring a slot. Queue time is
  // neither provider latency nor evidence of a private reasoning stall.
  const timeoutForLane = (queued: boolean, remainingDeadlineMs?: number) =>
    guardReasoningOnly && reasoningRequest !== "off" ? deriveRuntimeV2ReasoningOnlyTimeoutMs({
      readPressure: measureActionCost ? repeatedReads : null,
      isLocal: isLocalProfile(requestSettings),
      activeLaneRequests: Math.max(1, getModelLaneActiveRequestCount(state.config) + Number(queued)),
      estimatedInputTokens, contextLimit: budget?.contextLimit, remainingDeadlineMs,
    }) : undefined;
  const preAcquireReasoningOnlyTimeoutMs = timeoutForLane(true, input.timeoutMs);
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
  const link = sessionMemberFor(state, input.ports.context);
  const batch = activeCollaboration(state, input.ports.context.turnId);
  const collaboration = link || batch ? { link, batch, sessionId: link ? input.ports.context.runSessionId ?? undefined : undefined } : null;
  if (collaboration) logCollaboration("model_wait", collaboration);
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
  logRequestTiming("lane_acquired", { elapsedMs: laneWaitMs });
  const streamWallStartedAt = Date.now();
  const resolveReasoningOnlyTimeoutMs = preAcquireReasoningOnlyTimeoutMs === undefined ? undefined : () =>
    timeoutForLane(false, typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
      ? Math.max(1, input.timeoutMs - (Date.now() - streamWallStartedAt)) : input.timeoutMs);
  const reasoningOnlyTimeoutMs = resolveReasoningOnlyTimeoutMs?.();
  let result: Awaited<ReturnType<typeof streamChatCompletion>>;
  let reasoningFallbackApplied = false;
  let retryFact: RuntimeV2NormalizedProviderResult["retry"];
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
    assembleExecuteRequest: activeExecuteRequestAssembler,
    projectMessages,
    measureMessages,
  });
  let responseStarted = false;
  let dispatchCount = 0;
  const withheldDraft = executing && !canReportValidation ? heldDraft(aggregate) : undefined;
  const wireCallbacks = createRuntimeV2WireCallbacks({
    retryDisposition: getDisposition,
    onResponseStarted: () => {
      if (!responseStarted && collaboration) logCollaboration("model_started", {
        ...collaboration, elapsedMs: Date.now() - laneStartedAt,
      });
      responseStarted = true;
    },
    onDispatch: () => {
      dispatchCount++;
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
    appendStreamedText: (token) => {
      streamedText += token;
    },
  });
  try {
    activity.preparing();
    if (nativeDecision) {
      commitProviderToolPrefix(input.live, input.command.run, wireTools);
      if (executing) input.live.lastExecutedProviderTools = [...wireTools];
    }
    markRuntimeV2AnchorSent(input.live);
    result = await streamChatCompletion(
      messages,
      requestSettings,
      wireCallbacks(rebuild ? "input_retry" : "initial"),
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
        reasoningOnlyTimeoutMs,
        ...(resolveReasoningOnlyTimeoutMs ? { resolveReasoningOnlyTimeoutMs } : {}),
        actionOnlyCharLimit,
        ...(omitMaxTokens ? { omitMaxTokens: true } : {}),
      },
    );
    if (
      !rebuild && !reuseReasoningFallback && shouldRetryRuntimeV2WithoutReasoning({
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
      retryFact = {
        reason: result.clientStopReason === "reasoning_only_timeout" ? "reasoning_only_timeout" : "output_truncated",
        at: Date.now(),
        elapsedMs: Math.max(0, Date.now() - streamWallStartedAt),
      };
      const retry = await runRuntimeV2ReasoningTruncationRetry({
        result, live: input.live, ports: input.ports, command: input.command,
        signal: input.signal, activity, requestSettings, wireTools, maxOutputTokens,
        effectiveToolChoice, visualOptions: visualContext.options, timeoutMs: input.timeoutMs,
        reasoningOnlyCharLimit, actionOnlyCharLimit, omitMaxTokens,
        reasoningToggle: adapterCapabilities.reasoningToggle && settings.reasoningRequest !== "explicit" && settings.localReasoningMode !== "on",
        compilerRecoveryScope, reasoningActionScope, streamedText, toolsClosed,
        structuredActionRequired, canConcludeWithProse, canReportPartial,
        rebuildRetryMessages, wireCallbacks,
      });
      streamedText = "";
      carryReasoningFallback = retry.carryReasoningFallback;
      result = retry.result;
      if (!result.toolCalls.length || input.signal.aborted) input.live.consecutiveReasoningTruncations = 0;
    } else if (result.toolCalls.length > 0 || (result.semanticContent || result.content).trim()) {
      input.live.consecutiveReasoningTruncations = 0;
    }
  } catch (error) {
    lane.reportFailure(error);
    if (measureActionCost) delete input.live.reasoningCost;
    input.live.latestProviderRequestSourceCoverage = [];
    input.live.latestProviderRequestSkillGuidanceWindows = [];
    input.signal.throwIfAborted();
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
    if (collaboration) logCollaboration("model_finished", { ...collaboration, elapsedMs: Date.now() - streamWallStartedAt,
      reason: input.signal.aborted ? "aborted" : responseStarted ? "output" : "no_output" });
  }
  visualContext.record(result.visualTransportReceipt);
  const protocolContent = result.actionableContent || result.content || streamedText;
  const visibleText = result.semanticContent || streamedText;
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
  const providerResult = normalizeRuntimeV2ExecutionResponse(
    result, protocolContent, visibleText, providerTools.length,
  );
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
