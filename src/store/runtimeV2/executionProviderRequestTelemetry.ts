import type { AgentMessage } from "../../lib/agentMessages";
import type { OpenAiToolChoice, StreamSettings } from "../../lib/streaming";
import type { ToolDefinition } from "../../lib/toolSchemas";
import {
  latestRuntimeV2ProactiveSkipReason,
  type RuntimeV2Command,
  type TurnAggregateV1,
} from "../../lib/runtime-v2";
import { RUNTIME_V2_EDITOR_READ_TOOL_NAMES } from "../../lib/runtime-v2/workspaceReadPolicy";
import type { RuntimeV2ExecutionContract } from "./executionContract";
import type { RuntimeV2ExecutionContractAdvance } from "./executionContractAdvance";
import type { RuntimeV2ValidationCorrectionWindow } from "./executionValidationCorrection";
import type {
  RuntimeV2ExecutionPortsInput,
  RuntimeV2LiveExecutionState,
  RuntimeV2ProviderActionWindow,
} from "./executionTypes";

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
  readonly reuseReasoningFallback: boolean;
  readonly compilerDiagnosticsRepeated: boolean | null;
  readonly recoveryPressure: Record<string, unknown> | null;
  readonly readOnly: boolean;
  readonly removedDecisionMessages: number;
}): Record<string, unknown> {
  const {
    command, ports, live, aggregate, messages, standardConversation,
    canonicalDecisionConversation, providerTools, wireTools, toolNames,
    executionContract, executionContractAdvance, validationCorrection,
    requestSettings, settings, reasoningRequest, recoveryPressure, readOnly,
  } = input;
  return {
    turnId: command.run.turnId, runId: command.run.runId, commandKey: command.idempotencyKey, sessionKey: command.run.sessionKey,
    guidanceIds: messages.flatMap(message => "runtimeGuidanceId" in message && message.runtimeGuidanceId ? [message.runtimeGuidanceId] : []),
    phase: command.phase, mode: String(command.payload.mode || ""),
    sourceReadAvailable: toolNames.has("read_file"),
    sourceEvidenceCount: (aggregate?.evidence || []).filter((entry) => entry.kind === "source" && Boolean(entry.version)).length,
    mutationToolAvailable: input.hasMutationTool,
    conversationHistoryMessages: standardConversation.length,
    unboundedConversationHistoryMessages: input.historyTotalMessages,
    priorConversationTurns: input.priorConversationTurns,
    approximateMessageChars: input.approximateMessageChars,
    approximateToolSchemaChars: JSON.stringify(wireTools).length,
    preferredValidationAvailable: !!input.preferredValidation,
    allowedToolCount: providerTools.length,
    nativeToolCount: wireTools.length,
    allowedToolNames: providerTools.map((tool) => tool.function.name),
    editorObservationTools: [...toolNames].filter(name => RUNTIME_V2_EDITOR_READ_TOOL_NAMES.has(name)),
    projectBaselineFingerprint: ports.context.projectBaselineContext?.fingerprints.overall || null,
    toolChoice: input.effectiveToolChoice || null,
    collaborationAllowed: command.payload.collaborationAllowed === true,
    collaborationPreferred: command.payload.collaborationPreferred === true,
    spawnSubagentAvailable: toolNames.has("spawn_subagent"),
    proactiveCollaborationSkipReason: latestRuntimeV2ProactiveSkipReason(aggregate) ?? null,
    subagentCapacityReason: command.payload.subagentCapacityReason ?? null,
    subagentImplementationAvailable: providerTools.some(tool => tool.function.name === "spawn_subagent" &&
      !!tool.function.parameters.properties.implementation_plan),
    proactiveCollaborationCandidateCount: Array.isArray(command.payload.delegationHints) ? command.payload.delegationHints.length : 0,
    proactiveCollaborationSourceTargetCount: Array.isArray(command.payload.delegationSourceTargets) ? command.payload.delegationSourceTargets.length : 0,
    collaborationRequestMode: String(command.payload.collaborationRequestMode || "serialized"),
    remainingSubagentCapacity: Math.max(0, Math.floor(Number(command.payload.remainingSubagentCapacity) || 0)),
    sourceOnlyFrontier: input.sourceOnlyFrontier,
    providerActionWindow: input.actionWindow,
    executionContractRevision: executionContract?.revision || null,
    executionContractAdvanceRequired: executionContractAdvance.required,
    executionContractCommittedTargets: executionContractAdvance.committedTargets,
    executionContractPendingTargets: executionContractAdvance.pendingTargets,
    executionContractSourceReviewAvailable: executionContractAdvance.sourceReviewAvailable,
    executionContractSourceReviewTargets: executionContractAdvance.sourceReviewTargets,
    executionContractSourceReviewReceiptCount: executionContractAdvance.sourceReviewReceiptCount,
    validationCorrectionActive: validationCorrection.active,
    validationCorrectionRepeatedFailures: validationCorrection.repeatedFailedValidations,
    validationCommandUnavailable: validationCorrection.validationCommandUnavailable,
    failedValidationCommand: validationCorrection.failedValidationCommand,
    structuredActionRequired: input.structuredActionRequired,
    forceStructuredAction: input.forceStructuredAction,
    actionOnlyCharLimit: input.actionOnlyCharLimit || null,
    maxOutputTokens: input.maxOutputTokens,
    inputBudget: input.inputBudget,
    estimatedInputTokens: input.estimatedInputTokens,
    reasoningRequest: requestSettings.reasoningRequest || null,
    reasoningOnlyTimeoutMs: input.preAcquireReasoningOnlyTimeoutMs ?? null,
    reuseReasoningFallback: input.reuseReasoningFallback,
    compilerDiagnosticsRepeated: input.compilerDiagnosticsRepeated,
    effectPressureActionDecoding: reasoningRequest === "off" && settings.reasoningRequest !== "off",
    recoveryStage: recoveryPressure?.stage || null,
    recoveryOccurrence: Number(recoveryPressure?.occurrence) || 0,
    recoveryReasoningEscalated: reasoningRequest === "explicit" && settings.reasoningRequest !== "explicit",
    decisionViewApplied: !readOnly && (standardConversation.length !== canonicalDecisionConversation.length ||
      standardConversation.some((message, index) => message !== canonicalDecisionConversation[index])),
    contextPolicy: readOnly ? "read_only_budget" : "execute_decision",
    canonicalConversationMessages: input.historyMessagesCount,
    visibleSkillGuidanceWindows: live.latestProviderRequestSkillGuidanceWindows.length,
    visibleSkillGuidanceDocuments: new Set(live.latestProviderRequestSkillGuidanceWindows.map(window => window.documentKey)).size,
    removedDecisionMessages: input.removedDecisionMessages,
  };
}
