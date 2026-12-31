import type { AgentMessage } from "../../lib/agentMessages";
import type { ExecutionReadPressure } from "../../lib/runtime/executionReadPressure";
import { executionDeliveryProgress } from "../../lib/runtime/executionDeliveryProgress";
import { sourceProjectionDiagnostic } from "./executionSourceDiagnostics";
import { executionProgressDiagnostic } from "./executionProgressDiagnostic";
import type { OpenAiToolChoice, StreamSettings } from "../../lib/streaming";
import type { ToolDefinition } from "../../lib/toolSchemas";
import {
  latestRuntimeV2ProactiveSkipReason,
  type RuntimeV2Command,
  type RuntimeV2NormalizedProviderResult,
  type TurnAggregateV1,
} from "../../lib/runtime";
import { RUNTIME_V2_EDITOR_READ_TOOL_NAMES } from "../../lib/runtime/workspaceReadPolicy";
import type { RuntimeV2ExecutionContract } from "./executionContract";
import type { RuntimeV2ExecutionContractAdvance } from "./executionContractAdvance";
import type { RuntimeV2ValidationCorrectionWindow } from "./executionValidationCorrection";
import type {
  RuntimeV2ExecutionPortsInput,
  RuntimeV2LiveExecutionState,
  RuntimeV2ProviderActionWindow,
} from "./executionTypes";

export function logRuntimeV2NormalizedShape(
  ports: Pick<RuntimeV2ExecutionPortsInput, "logStoreEvent">,
  command: RuntimeV2Command,
  providerResult: RuntimeV2NormalizedProviderResult,
  protocolContent: string,
) {
  ports.logStoreEvent("runtime_v2_provider_normalized_shape", {
    turnId: command.run.turnId, runId: command.run.runId,
    mode: command.payload.mode,
    toolNames: providerResult.toolCalls.map((call) => call.name),
    diagnosticCodes: providerResult.diagnostics.map((item) => item.code),
    explicitActionMarkers: [...new Set(protocolContent.match(/<\/?(?:runtime-v2-tools|tool_call|function_call|tool_use|tool_code)\b/gi) || [])],
    visibleTextChars: providerResult.visibleText?.length || 0,
  });
}

export function resolveRuntimeV2ConcludeWireTools(input: {
  readonly requestMode: string;
  readonly readOnly: boolean;
  readonly textEnvelope: boolean;
  readonly isRebuild: boolean;
  readonly providerTools: readonly ToolDefinition[];
  readonly recoveryPressure: Record<string, unknown> | null;
  readonly lastExecutedProviderTools?: readonly ToolDefinition[];
}): ToolDefinition[] {
  const preserveConcludeWireToolPrefix =
    input.requestMode === "conclude" &&
    !input.readOnly &&
    !input.textEnvelope &&
    !input.isRebuild &&
    input.providerTools.length === 0 &&
    !input.recoveryPressure &&
    (input.lastExecutedProviderTools?.length ?? 0) > 0;
  return input.textEnvelope
    ? []
    : preserveConcludeWireToolPrefix
      ? [...input.lastExecutedProviderTools!]
      : [...input.providerTools];
}

export function buildRuntimeV2ContextPreparedEvent(input: {
  readonly command: RuntimeV2Command;
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly live: RuntimeV2LiveExecutionState;
  readonly aggregate: TurnAggregateV1 | null;
  readonly messages: readonly AgentMessage[];
  readonly standardConversation: readonly AgentMessage[];
  readonly canonicalDecisionConversation: readonly AgentMessage[];
  readonly historyMessagesCount: number;
  readonly historyTotalMessages: number;
  readonly priorConversationTurns: number;
  readonly providerTools: readonly ToolDefinition[];
  readonly wireTools: readonly ToolDefinition[];
  readonly toolNames: ReadonlySet<string>;
  readonly hasMutationTool: boolean;
  readonly approximateMessageChars: number;
  readonly preferredValidation: string;
  readonly effectiveToolChoice: OpenAiToolChoice | null;
  readonly sourceOnlyFrontier: boolean;
  readonly actionWindow: RuntimeV2ProviderActionWindow | null;
  readonly executionContract: RuntimeV2ExecutionContract | null;
  readonly executionContractAdvance: RuntimeV2ExecutionContractAdvance;
  readonly validationCorrection: RuntimeV2ValidationCorrectionWindow;
  readonly structuredActionRequired: boolean;
  readonly forceStructuredAction: boolean;
  readonly actionOnlyCharLimit: number | undefined;
  readonly maxOutputTokens: number;
  readonly inputBudget: number | null;
  readonly estimatedInputTokens: number;
  readonly requestSettings: StreamSettings;
  readonly settings: StreamSettings;
  readonly reasoningRequest: StreamSettings["reasoningRequest"];
  readonly preAcquireReasoningOnlyTimeoutMs: number | undefined;
  readonly escapedArtifactViaScriptSkill?: boolean;
  readonly preAcquireThinkingBudgetTokens?: number;
  readonly preAcquireBufferedToolTimeouts?: {
    readonly bufferedToolTimeoutMs: number;
    readonly bufferedToolSilenceTimeoutMs: number;
  };
  readonly reuseReasoningFallback: boolean;
  readonly compilerDiagnosticsRepeated: boolean | null;
  readonly recoveryPressure: Record<string, unknown> | null;
  readonly readOnly: boolean;
  readonly removedDecisionMessages: number;
  readonly initialCoverage?: RuntimeV2LiveExecutionState["latestProviderRequestSourceCoverage"];
  readonly repeatedReads?: ExecutionReadPressure | null;
  readonly pendingTargetCount?: number;
}): Record<string, unknown> {
  const {
    command, ports, live, aggregate, messages, standardConversation,
    canonicalDecisionConversation, providerTools, wireTools, toolNames,
    executionContract, executionContractAdvance, validationCorrection,
    requestSettings, settings, reasoningRequest, recoveryPressure, readOnly,
  } = input;
  const guidanceIds = messages.flatMap(message => "runtimeGuidanceId" in message && message.runtimeGuidanceId ? [message.runtimeGuidanceId] : []);
  const sourceEvidenceCount = (aggregate?.evidence || []).filter((entry) => entry.kind === "source" && Boolean(entry.version)).length;
  const delivery = aggregate && executionDeliveryProgress(aggregate);
  const editorObservationTools = [...toolNames].filter(name => RUNTIME_V2_EDITOR_READ_TOOL_NAMES.has(name));
  const projectBaselineFingerprint = ports.context.projectBaselineContext?.fingerprints.overall || null;
  const collaborationAllowed = command.payload.collaborationAllowed === true;
  const collaborationPreferred = command.payload.collaborationPreferred === true;
  const spawnSubagentAvailable = toolNames.has("spawn_subagent");
  const proactiveCollaborationSkipReason = latestRuntimeV2ProactiveSkipReason(aggregate) ?? null;
  const subagentCapacityReason = command.payload.subagentCapacityReason ?? null;
  const subagentImplementationAvailable = providerTools.some(tool => tool.function.name === "spawn_subagent" &&
    !!tool.function.parameters.properties.implementation_plan);
  const proactiveCollaborationCandidateCount = Array.isArray(command.payload.delegationHints) ? command.payload.delegationHints.length : 0;
  const proactiveCollaborationSourceTargetCount = Array.isArray(command.payload.delegationSourceTargets) ? command.payload.delegationSourceTargets.length : 0;
  const hasCollaborationSignal =
    collaborationAllowed ||
    collaborationPreferred ||
    spawnSubagentAvailable ||
    proactiveCollaborationSkipReason !== null ||
    subagentCapacityReason !== null ||
    subagentImplementationAvailable ||
    proactiveCollaborationCandidateCount > 0 ||
    proactiveCollaborationSourceTargetCount > 0;
  const hasExecutionContractSignal =
    Boolean(executionContract?.revision) ||
    executionContractAdvance.required ||
    executionContractAdvance.committedTargets.length > 0 ||
    executionContractAdvance.pendingTargets.length > 0 ||
    executionContractAdvance.sourceReviewAvailable ||
    executionContractAdvance.sourceReviewTargets.length > 0 ||
    executionContractAdvance.sourceReviewReceiptCount > 0;
  const hasValidationCorrectionSignal =
    validationCorrection.active ||
    validationCorrection.repeatedFailedValidations > 0 ||
    validationCorrection.validationCommandUnavailable ||
    validationCorrection.failedValidationCommand != null ||
    Boolean(validationCorrection.diagnosticDelta?.hasPrevious);
  const visibleSkillGuidanceDocuments = new Set(live.latestProviderRequestSkillGuidanceWindows.map(window => window.documentKey)).size;
  const recoveryOccurrence = Number(recoveryPressure?.occurrence) || 0;
  let diagnostics: Record<string, unknown> = {};
  try {
    if (input.initialCoverage) {
      diagnostics = sourceProjectionDiagnostic(input.initialCoverage, live.latestProviderRequestSourceCoverage);
    }
    if ((input.repeatedReads || recoveryPressure) && aggregate) {
      Object.assign(diagnostics, executionProgressDiagnostic(aggregate, input.pendingTargetCount, recoveryPressure?.reason, Date.now()));
    }
  } catch { diagnostics = { diagnosticsUnavailable: true }; }

  return {
    turnId: command.run.turnId,
    runId: command.run.runId,
    commandKey: command.idempotencyKey,
    sessionKey: command.run.sessionKey,
    ...(guidanceIds.length > 0 ? { guidanceIds } : {}),
    phase: command.phase,
    mode: String(command.payload.mode || ""),
    ...(toolNames.has("read_file") ? { sourceReadAvailable: true } : {}),
    ...(sourceEvidenceCount > 0 ? { sourceEvidenceCount } : {}),
    ...(delivery && { deliveryProgress: delivery }),
    ...(input.hasMutationTool ? { mutationToolAvailable: true } : {}),
    conversationHistoryMessages: standardConversation.length,
    ...(input.historyTotalMessages !== standardConversation.length ? { unboundedConversationHistoryMessages: input.historyTotalMessages } : {}),
    ...(input.priorConversationTurns > 0 ? { priorConversationTurns: input.priorConversationTurns } : {}),
    approximateMessageChars: input.approximateMessageChars,
    approximateToolSchemaChars: JSON.stringify(wireTools).length,
    ...(input.preferredValidation ? { preferredValidationAvailable: true } : {}),
    allowedToolCount: providerTools.length,
    ...(wireTools.length !== providerTools.length ? { nativeToolCount: wireTools.length } : {}),
    allowedToolNames: providerTools.map((tool) => tool.function.name),
    ...(editorObservationTools.length > 0 ? { editorObservationTools } : {}),
    ...(projectBaselineFingerprint ? { projectBaselineFingerprint } : {}),
    ...(input.effectiveToolChoice ? { toolChoice: input.effectiveToolChoice } : {}),
    ...(collaborationAllowed ? { collaborationAllowed: true } : {}),
    ...(collaborationPreferred ? { collaborationPreferred: true } : {}),
    ...(spawnSubagentAvailable ? { spawnSubagentAvailable: true } : {}),
    ...(proactiveCollaborationSkipReason !== null ? { proactiveCollaborationSkipReason } : {}),
    ...(subagentCapacityReason !== null ? { subagentCapacityReason } : {}),
    ...(subagentImplementationAvailable ? { subagentImplementationAvailable: true } : {}),
    ...(proactiveCollaborationCandidateCount > 0 ? { proactiveCollaborationCandidateCount } : {}),
    ...(proactiveCollaborationSourceTargetCount > 0 ? { proactiveCollaborationSourceTargetCount } : {}),
    ...(hasCollaborationSignal ? {
      automaticDelegation: command.payload.automaticDelegation === true,
      modelDelegationAllowed: command.payload.modelDelegationAllowed === true,
      collaborationRequestMode: String(command.payload.collaborationRequestMode || "serialized"),
      remainingSubagentCapacity: Math.max(0, Math.floor(Number(command.payload.remainingSubagentCapacity) || 0)),
    } : {}),
    ...(input.sourceOnlyFrontier ? { sourceOnlyFrontier: true } : {}),
    ...(input.actionWindow !== null ? { providerActionWindow: input.actionWindow } : {}),
    ...(hasExecutionContractSignal ? {
      ...(executionContract?.revision ? { executionContractRevision: executionContract.revision } : {}),
      ...(executionContractAdvance.required ? { executionContractAdvanceRequired: true } : {}),
      ...(executionContractAdvance.committedTargets.length > 0 ? { executionContractCommittedTargets: executionContractAdvance.committedTargets } : {}),
      ...(executionContractAdvance.pendingTargets.length > 0 ? { executionContractPendingTargets: executionContractAdvance.pendingTargets } : {}),
      ...(executionContractAdvance.sourceReviewAvailable ? { executionContractSourceReviewAvailable: true } : {}),
      ...(executionContractAdvance.sourceReviewTargets.length > 0 ? { executionContractSourceReviewTargets: executionContractAdvance.sourceReviewTargets } : {}),
      ...(executionContractAdvance.sourceReviewReceiptCount > 0 ? { executionContractSourceReviewReceiptCount: executionContractAdvance.sourceReviewReceiptCount } : {}),
    } : {}),
    ...(hasValidationCorrectionSignal ? {
      ...(validationCorrection.active ? { validationCorrectionActive: true } : {}),
      ...(validationCorrection.repeatedFailedValidations > 0 ? { validationCorrectionRepeatedFailures: validationCorrection.repeatedFailedValidations } : {}),
      ...(validationCorrection.validationCommandUnavailable ? { validationCommandUnavailable: true } : {}),
      ...(validationCorrection.failedValidationCommand != null ? { failedValidationCommand: validationCorrection.failedValidationCommand } : {}),
      ...(validationCorrection.diagnosticDelta?.hasPrevious ? {
        validationDiagnosticDelta: {
          previousCount: validationCorrection.diagnosticDelta.previousCount,
          fixedCount: validationCorrection.diagnosticDelta.fixedCount,
          newCount: validationCorrection.diagnosticDelta.newCount,
          remainingCount: validationCorrection.diagnosticDelta.remainingCount,
        },
      } : {}),
    } : {}),
    structuredActionRequired: input.structuredActionRequired,
    ...(input.forceStructuredAction ? { forceStructuredAction: true } : {}),
    ...(input.actionOnlyCharLimit ? { actionOnlyCharLimit: input.actionOnlyCharLimit } : {}),
    maxOutputTokens: input.maxOutputTokens,
    ...(input.inputBudget !== null ? { inputBudget: input.inputBudget } : {}),
    estimatedInputTokens: input.estimatedInputTokens,
    ...(requestSettings.reasoningRequest ? { reasoningRequest: requestSettings.reasoningRequest } : {}),
    ...(requestSettings.localReasoningMode && { localReasoningMode: requestSettings.localReasoningMode }),
    ...(requestSettings.localReasoningEffort && { localReasoningEffort: requestSettings.localReasoningEffort }),
    ...(input.preAcquireReasoningOnlyTimeoutMs != null ? { reasoningOnlyTimeoutMs: input.preAcquireReasoningOnlyTimeoutMs } : {}),
    ...(input.escapedArtifactViaScriptSkill ? { escapedArtifactViaScriptSkill: true } : {}),
    ...(input.preAcquireThinkingBudgetTokens ? { thinkingBudgetTokens: input.preAcquireThinkingBudgetTokens } : {}),
    ...(input.preAcquireBufferedToolTimeouts
      ? {
          bufferedToolTimeoutMs: input.preAcquireBufferedToolTimeouts.bufferedToolTimeoutMs,
          bufferedToolSilenceTimeoutMs: input.preAcquireBufferedToolTimeouts.bufferedToolSilenceTimeoutMs,
        }
      : {}),
    ...(input.reuseReasoningFallback ? { reuseReasoningFallback: true } : {}),
    ...(input.compilerDiagnosticsRepeated !== null ? { compilerDiagnosticsRepeated: input.compilerDiagnosticsRepeated } : {}),
    effectPressureActionDecoding: reasoningRequest === "off" && settings.reasoningRequest !== "off",
    ...(recoveryPressure?.stage ? { recoveryStage: recoveryPressure.stage } : {}),
    ...(recoveryOccurrence > 0 ? { recoveryOccurrence } : {}),
    ...(reasoningRequest === "explicit" && settings.reasoningRequest !== "explicit" ? { recoveryReasoningEscalated: true } : {}),
    decisionViewApplied: !readOnly && (standardConversation.length !== canonicalDecisionConversation.length ||
      standardConversation.some((message, index) => message !== canonicalDecisionConversation[index])),
    contextPolicy: readOnly ? "read_only_budget" : "execute_decision",
    canonicalConversationMessages: input.historyMessagesCount,
    visibleSkillGuidanceWindows: live.latestProviderRequestSkillGuidanceWindows.length,
    ...(visibleSkillGuidanceDocuments > 0 ? { visibleSkillGuidanceDocuments } : {}),
    removedDecisionMessages: input.removedDecisionMessages,
    ...(input.repeatedReads && { repeatedReads: input.repeatedReads }),
    ...diagnostics,
  };
}
