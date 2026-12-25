import { RuntimeV2InputRebuild } from "./executionInputRecovery";
import { explicitProviderInputOverflow } from "../../lib/providerRequestFailure";
import {
  isRuntimeContextBudgetExceededError,
  RuntimeContextBudgetExceededError,
} from "../../lib/runtimeContextBudgetError";
import { reclassifyMemoryConstrainedBudgetError } from "../../lib/runtimeContextBudget";
import { runtimeV2FullAccess } from "./executionFullAccess";
import { appendRuntimeV2GuidanceHistory } from "../../lib/runtime-v2/guidance";
import { compilerHandoffStatus } from "./executionCompilerHandoff";
import { runtimeV2CommandFailureForReport } from "../../lib/runtime-v2/completion";
import { createTerminalCredentialProjection, projectTerminalCredentialModelMessages } from "../../lib/terminalCredentialHistory";
import { boundReadOnlyHistory, createReadOnlyHistoryCompactionState } from "./readOnlyHistory";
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
import {
  acquireModelLane,
  getModelLaneActiveRequestCount,
} from "../../lib/modelLaneCoordinator";
import {
  buildCompactRuntimeV2ConcludeConversation,
  buildRuntimeV2ConcludeReceiptMessage,
} from "./executionConcludeContext";
import {
  isLocalProfile,
  streamChatCompletion,
  type OpenAiToolChoice,
} from "../../lib/streaming";
import { runtimeV2WorkspaceMcpSnapshot } from "./executionUnityOfficialMcp";
import { runtimeV2UnityRouteGuidance, runtimeV2ExecutionEditorGuidance } from "./executionEditorGuidance";
import { runtimeV2UnityCompilerDecision } from "../../lib/runtime-v2/unityRepairLoop";
import { runtimeV2TurnVisualRequestContext, withRuntimeV2VisualFallbacks } from "./executionValidationVisual";
import { runtimeV2VerificationObstacleHandoffReady } from "./executionVerificationGuidance";
import type { ToolDefinition } from "../../lib/toolSchemas";
import {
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
import type { RuntimeV2NextRequestReadBudgetContext } from "./executionBatchReadBudget";
import {
  prepareRuntimeV2DecisionInstruction,
  buildRuntimeV2NextRequestReadBudget,
} from "./executionNextRequestBudget";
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
  RUNTIME_V2_EXECUTION_ACTIONLESS_CHAR_LIMIT,
  RUNTIME_V2_EXECUTION_REASONING_ONLY_CHAR_LIMIT,
  RUNTIME_V2_EXECUTION_REQUIRED_ACTIONLESS_CHAR_LIMIT,
  beginRuntimeV2ActionReasoningScope,
  buildRuntimeV2ConcludePrompt,
  buildRuntimeV2TruncationRecoveryFeedback,
  canRuntimeV2RequestConcludeWithProse,
  deriveRuntimeV2ReasoningOnlyTimeoutMs,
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
  createRuntimeV2WireCallbacks,
} from "./executionProviderStream";
import { RUNTIME_V2_EDITOR_READ_TOOL_NAMES } from "../../lib/runtime-v2/workspaceReadPolicy";
import { createRuntimeV2ExecuteRequestAssembler } from "./executionProviderRequestContext";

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
  const { guardReasoningOnly, reasoningActionScope, reuseReasoningFallback } = beginRuntimeV2ActionReasoningScope({
    live: input.live, run: input.command.run, mode: requestMode, approvalKey: approvedPlan?.approvalKey,
    compilerKey: compilerRecoveryScope, settings, textEnvelope: input.textEnvelope,
    eligible: input.tools.length > 0 && state.config.activeProfile === "local" && adapterCapabilities.reasoningToggle,
  });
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
  if (
    (requestMode === "execute" || requestMode === "validate") &&
    !input.textEnvelope &&
    providerTools.length > 0
  ) {
    input.live.lastExecutedProviderTools = [...providerTools];
  }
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
  const trailingRepetitionFeedback =
    typeof input.live.messages[input.live.messages.length - 1]?.content === "string" &&
    String(input.live.messages[input.live.messages.length - 1]?.content).includes("[runtime-v2 provider feedback: visible_stream_repetition]");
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
  const structuredActionRequired = !readOnly && !canReportValidation && (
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
    consecutiveReasoningTruncations: input.live.consecutiveReasoningTruncations,
  });
  const reasoningRequest = reuseReasoningFallback ? "off" : derivedReasoningRequest;
  const maxOutputTokens = rebuild?.outputTokens ?? runtimeV2ExecutionProviderOutputTokenLimit(
    input.command,
    input.textEnvelope,
    budget,
    input.live.latestProviderActionWindow,
    { reasoningActive: reasoningRequest !== "off" },
  );
  const requestSettings = reasoningRequest === settings.reasoningRequest
    ? settings
    : {
        ...settings,
        reasoningRequest,
        preserveAssistantReasoning: false,
      };
  const omitMaxTokens = !budget && !isLocalProfile(requestSettings);
  const decisionContextBase = {
    fullAccess: runtimeV2FullAccess(input.ports, input.command),
    globalChatRoot: input.ports.context.globalChatRoot,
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
  const preserveConcludeWireToolPrefix =
    requestMode === "conclude" &&
    !readOnly &&
    !input.textEnvelope &&
    !rebuild &&
    providerTools.length === 0 &&
    !recoveryPressure &&
    (input.live.lastExecutedProviderTools?.length ?? 0) > 0;
  let wireTools = input.textEnvelope
    ? []
    : preserveConcludeWireToolPrefix
      ? [...input.live.lastExecutedProviderTools!]
      : providerTools;
  let toolSchemaTokens = estimateTokens(JSON.stringify(wireTools));
  const pruneStaleExamplesForAlternativeRecovery = shouldPruneAlternativeRecoveryExamples({
    recoveryStage,
    aggregate,
    recoveringFromRejectedAction,
    trailingRepetitionFeedback,
    recoveryReason: recoveryPressure?.reason,
    liveMessages: input.live.messages,
  });
  const baseExecuteRequestAssemblerInput = {
    workspace: input.ports.context.runWorkspace || "",
    contextLimit: budget?.contextLimit,
    inputBudget,
    maxOutputTokens,
    toolSchemaTokens,
    providerEffectFacts,
    preferWorkset: Boolean(compilerDecision && (reuseReasoningFallback || compilerDecision.repeated || recoveryPressure?.stage === "reframe")),
    pruneStaleExamplesForAlternativeRecovery,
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
  if (!readOnly) {
    try {
      executeRequest = activeExecuteRequestAssembler(canonicalDecisionConversation);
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
          toolSchemaTokens,
          protocolInstructions: [...textEnvelopeInstructions, ...concludeInstructions],
        });
        try {
          executeRequest = activeExecuteRequestAssembler(compactedConversation);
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
  input.live.latestProviderRequestRejectedIdentities = collectOutboundRejectedActionIdentities(
    messages,
    aggregate,
  );
  const removedDecisionMessages = Math.max(
    0,
    readOnly ? unboundedMessages.length - messages.length : history.messages.length - standardConversation.length,
  );
  const approximateMessageChars = messages.reduce((total, message) => total + providerMessageChars(message), 0);
  const preAcquireReasoningOnlyTimeoutMs = guardReasoningOnly && reasoningRequest !== "off"
    ? deriveRuntimeV2ReasoningOnlyTimeoutMs({
        isLocal: isLocalProfile(requestSettings),
        activeLaneRequests: Math.max(1, getModelLaneActiveRequestCount(state.config) + 1),
        estimatedInputTokens,
        contextLimit: budget?.contextLimit,
        remainingDeadlineMs: input.timeoutMs,
      })
    : undefined;
  if (rebuild) {
    rebuild.verify(canonicalDecisionConversation, standardConversation, requestSettings, estimatedInputTokens, approximateMessageChars);
    input.ports.logStoreEvent("runtime_v2_provider_input_rebuilt", {
      turnId: input.command.run.turnId, runId: input.command.run.runId, commandKey: input.command.idempotencyKey,
      previousInputTokens: rebuild.previousTokens, estimatedInputTokens, inputBudget, maxOutputTokens,
    });
  }
  input.ports.logStoreEvent("runtime_v2_context_prepared", {
    turnId: input.command.run.turnId, runId: input.command.run.runId, commandKey: input.command.idempotencyKey, sessionKey: input.command.run.sessionKey,
    guidanceIds: messages.flatMap(message => "runtimeGuidanceId" in message && message.runtimeGuidanceId ? [message.runtimeGuidanceId] : []),
    phase: input.command.phase, mode: String(input.command.payload.mode || ""),
    sourceReadAvailable: toolNames.has("read_file"),
    sourceEvidenceCount: (aggregate?.evidence || []).filter((entry) => entry.kind === "source" && Boolean(entry.version)).length,
    mutationToolAvailable: hasMutationTool,
    conversationHistoryMessages: standardConversation.length, unboundedConversationHistoryMessages: history.historyMessages, priorConversationTurns: history.priorTurns,
    approximateMessageChars,
    approximateToolSchemaChars: JSON.stringify(wireTools).length, preferredValidationAvailable: !!preferredValidation,
    allowedToolCount: providerTools.length, nativeToolCount: wireTools.length,
    allowedToolNames: providerTools.map((tool) => tool.function.name),
    editorObservationTools: [...toolNames].filter(name => RUNTIME_V2_EDITOR_READ_TOOL_NAMES.has(name)),
    projectBaselineFingerprint: input.ports.context.projectBaselineContext?.fingerprints.overall || null, toolChoice: effectiveToolChoice || null,
    collaborationAllowed: input.command.payload.collaborationAllowed === true, collaborationPreferred: input.command.payload.collaborationPreferred === true,
    spawnSubagentAvailable: toolNames.has("spawn_subagent"), proactiveCollaborationSkipReason: latestRuntimeV2ProactiveSkipReason(aggregate) ?? null,
    subagentCapacityReason: input.command.payload.subagentCapacityReason ?? null,
    subagentImplementationAvailable: providerTools.some(tool => tool.function.name === "spawn_subagent" &&
      !!tool.function.parameters.properties.implementation_plan),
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
    reasoningOnlyTimeoutMs: preAcquireReasoningOnlyTimeoutMs ?? null,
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
  logRequestTiming("lane_acquired", { elapsedMs: Date.now() - laneStartedAt });
  const reasoningOnlyTimeoutMs = guardReasoningOnly && reasoningRequest !== "off"
    ? deriveRuntimeV2ReasoningOnlyTimeoutMs({
        isLocal: isLocalProfile(requestSettings),
        activeLaneRequests: Math.max(1, getModelLaneActiveRequestCount(state.config)),
        estimatedInputTokens,
        contextLimit: budget?.contextLimit,
        remainingDeadlineMs: input.timeoutMs,
      })
    : undefined;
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
    assembleExecuteRequest: activeExecuteRequestAssembler,
    projectMessages,
    measureMessages,
  });
  let responseStarted = false;
  let dispatchCount = 0;
  const wireCallbacks = createRuntimeV2WireCallbacks({
    onResponseStarted: () => { responseStarted = true; },
    onDispatch: () => { dispatchCount++; },
    lane,
    activity,
    logRequestTiming,
    contextAudit: runtimeV2MainProviderContextAudit(input.command, input.ports, input.live.authorization?.toolCatalog, removedDecisionMessages > 0),
    // Transient native prose can be shown while the request runs. Only
    // commentary attached to an admitted action reaches the durable history.
    // Avoid streaming repeated unaccepted prose during non_actionable_response recovery.
    allowPublicText: !input.textEnvelope &&
      !(executing && !canReportValidation && recoveryPressure?.reason === "non_actionable_response") &&
      (readOnly || requestMode === "conclude" || providerTools.length > 0),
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
      activity.preparing();
      reasoningFallbackApplied = true;
      const partialToolCall = result.streamDiagnostics?.firstToolElapsedMs != null;
      const reasoningOnly = (!!result.reasoningContent?.trim() || result.clientStopReason === "reasoning_only_timeout" ||
        result.clientStopReason === "reasoning_char_limit") && !partialToolCall &&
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
      const recoveryRequiresAction = !toolsClosed && (structuredActionRequired || !canConcludeWithProse && !canReportPartial);
      const recoveryHistoryStart = input.live.messages.length;
      appendRuntimeV2ProviderFeedbackHistory(input.live, {
        visibleText: truncatedVisibleText,
        code: "output_truncated",
        feedback: buildRuntimeV2TruncationRecoveryFeedback({
          recoveryRequiresAction,
          clientStopReason: result.clientStopReason,
          toolsClosed,
        }),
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
        wireTools,
        maxOutputTokens,
        {
          usageOwner: input.command.run,
          ...(effectiveToolChoice ? { toolChoice: effectiveToolChoice } : {}),
          ...visualContext.options,
          timeoutMs: input.timeoutMs,
          contextOwnership: "caller",
          reasoningOnlyCharLimit,
          actionOnlyCharLimit:
            actionOnlyCharLimit === undefined
              ? undefined
              : Math.min(actionOnlyCharLimit, 1_000),
          ...(omitMaxTokens ? { omitMaxTokens: true } : {}),
        },
      );
    } else if (result.toolCalls.length > 0 || (result.semanticContent || result.content).trim()) {
      input.live.consecutiveReasoningTruncations = 0;
    }
  } catch (error) {
    lane.reportFailure(error);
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
  if (!input.signal.aborted && !providerResult.diagnostics.length &&
      (providerResult.toolCalls.length || (!canConcludeWithProse && providerResult.visibleText?.trim()))) {
    void input.ports.context.contextBudgetRefresh?.afterResponse(state.config);
  }
  input.ports.logStoreEvent("runtime_v2_provider_normalized_shape", {
    turnId: input.command.run.turnId, runId: input.command.run.runId,
    mode: input.command.payload.mode,
    toolNames: providerResult.toolCalls.map((call) => call.name),
    diagnosticCodes: providerResult.diagnostics.map((item) => item.code),
    explicitActionMarkers: [...new Set(protocolContent.match(/<\/?(?:runtime-v2-tools|tool_call|function_call|tool_use|tool_code)\b/gi) || [])],
    visibleTextChars: providerResult.visibleText?.length || 0,
  });
  return {
    ...providerResult,
    canConcludeWithProse,
    canReportPartial,
    ...(carryReasoningFallback && providerResult.toolCalls.length > 0 && !providerResult.diagnostics.length
      ? { reasoningActionScope }
      : {}),
    ...(nextRequestReadBudget ? { nextRequestReadBudget } : {}),
  };
}
