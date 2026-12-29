import type { RuntimeContextBudget } from "../../lib/runtimeContextBudget";
import { advanceReasoningCost, hasProductiveAction, shouldReuseReasoningCost } from "./executionReasoningCost";
import type { ExecutionReadPressure } from "../../lib/runtime-v2/executionReadPressure";
import type { RuntimeV2NormalizedProviderResult } from "../../lib/runtime-v2/contracts";
import { isStreamOutputLimited, type OpenAiToolChoice, type StreamResult, type StreamSettings } from "../../lib/streaming";
import type { ToolDefinition } from "../../lib/toolSchemas";
import {
  deriveRuntimeV2PlanExecutionCoverage,
  normalizeProviderResponseV1,
  RuntimeV2ProviderProtocolError,
  runtimeV2NaturalConclusionReady,
  type RuntimeV2Command,
  type RuntimeV2ProviderRecoveryPressure,
  type TurnAggregateV1,
} from "../../lib/runtime-v2";
import type {
  RuntimeV2ExecutionPortsInput,
  RuntimeV2LiveExecutionState,
  RuntimeV2ProviderActionWindow,
} from "./executionTypes";

export const RUNTIME_V2_EXECUTION_PROVIDER_MAX_OUTPUT_TOKENS = 32_768;
export const RUNTIME_V2_EXECUTION_ACTION_MAX_OUTPUT_TOKENS = 32_768;
export const RUNTIME_V2_EXECUTION_REASONING_MAX_OUTPUT_TOKENS = 32_768;
export const RUNTIME_V2_EXECUTION_RECOVERY_MAX_OUTPUT_TOKENS = 16_384;
export const RUNTIME_V2_EXECUTION_VALIDATION_MAX_OUTPUT_TOKENS = 16_384;
export const RUNTIME_V2_EXECUTION_CONCLUSION_MAX_OUTPUT_TOKENS = 16_384;
export const RUNTIME_V2_EXECUTION_REASONING_ONLY_CHAR_LIMIT = 96_000;
export const RUNTIME_V2_EXECUTION_REASONING_ONLY_TIMEOUT_MS = 60_000;

/** Only a stalled local auto request can stop a private-only draft early.
 * Trigger on repeated non-novel or repeated-rejection stalls (reframe /
 * alternative), keeping first-time reasoning, single reconsider turns, and
 * active debugging (tool_execution_failed) unguarded. Visible output and tool
 * calls are exempt. */
export function stalledReasoningCharLimit(pressure: RuntimeV2ProviderRecoveryPressure | null,
    outputTokens: number, localAuto: boolean) {
  if (!localAuto || !pressure ||
      (pressure.reason !== "non_novel_evidence" && pressure.reason !== "repeated_action_rejected") ||
      (pressure.stage !== "reframe" && pressure.stage !== "alternative") ||
      !Number.isFinite(outputTokens) || outputTokens <= 0) return null;
  // Conservative estimate for mixed code and prose. Keep the provider's
  // full token budget for the action, including large file writes.
  return Math.min(RUNTIME_V2_EXECUTION_REASONING_ONLY_CHAR_LIMIT, Math.ceil(outputTokens * 2));
}

export function deriveRuntimeV2ReasoningOnlyTimeoutMs(input: {
  readonly baseTimeoutMs?: number;
  readonly readPressure?: ExecutionReadPressure | null;
  readonly isLocal: boolean;
  readonly activeLaneRequests?: number;
  readonly estimatedInputTokens?: number;
  readonly contextLimit?: number | null;
  readonly remainingDeadlineMs?: number;
}): number {
  const rawBase = input.baseTimeoutMs;
  const defaultBase =
    typeof rawBase === "number" && Number.isFinite(rawBase) && rawBase > 0
      ? rawBase
      : RUNTIME_V2_EXECUTION_REASONING_ONLY_TIMEOUT_MS;
  // Scale only the local private-only wait. Never cut the output budget,
  // change the available tools or interrupt a visible action.
  const reads = input.readPressure;
  const base = reads && input.isLocal && reads.repeated > 0
    ? defaultBase * (1 - 0.5 * reads.repeated / (reads.repeated + reads.fresh)) : defaultBase;
  let derived: number;
  if (!input.isLocal) {
    derived = base;
  } else {
    const activeLaneRequests =
      typeof input.activeLaneRequests === "number" && Number.isFinite(input.activeLaneRequests)
        ? input.activeLaneRequests
        : 1;
    const contentionFactor = Math.max(
      1,
      Math.min(2.5, 1 + 0.5 * Math.max(0, activeLaneRequests - 1)),
    );
    const contextRatio =
      typeof input.contextLimit === "number" &&
      Number.isFinite(input.contextLimit) &&
      input.contextLimit > 0
        ? Math.min(
            1,
            Math.max(
              0,
              (typeof input.estimatedInputTokens === "number" &&
              Number.isFinite(input.estimatedInputTokens)
                ? input.estimatedInputTokens
                : 0) / input.contextLimit,
            ),
          )
        : 0;
    const scaleFactor = 1 + 0.75 * contextRatio;
    derived = Math.round(Math.min(3 * base, base * contentionFactor * scaleFactor));
  }
  const remaining = input.remainingDeadlineMs;
  if (typeof remaining === "number" && Number.isFinite(remaining) && remaining > 0) {
    if (remaining < 1_000) {
      return Math.max(1, Math.floor(remaining));
    }
    return Math.max(1_000, Math.min(derived, Math.floor(remaining * 0.8)));
  }
  return derived;
}

export function runtimeV2ProviderWireShape(result: StreamResult, protocolContent: string, reasoningFallbackApplied: boolean) {
  return {
    finishReason: result.finishReason || null, clientStopReason: result.clientStopReason || null,
    rawContentChars: result.content.length,
    actionableContentChars: result.actionableContent?.length || 0,
    semanticContentChars: result.semanticContent?.length || 0,
    reasoningChars: result.reasoningContent?.length || 0,
    mirrorKind: result.streamDiagnostics?.mirrorKind || null,
    nativeToolCalls: result.toolCalls.length,
    envelopeOpenMarkers: protocolContent.match(/<runtime-v2-tools>/g)?.length || 0,
    envelopeCloseMarkers: protocolContent.match(/<\/runtime-v2-tools>/g)?.length || 0,
    protocolViolation: result.protocolViolation || null,
    reasoningFallbackApplied,
    inputTokens: result.usage?.inputTokens ?? null,
    outputTokens: result.usage?.outputTokens ?? null,
    cachedInputTokens: result.usage?.cachedInputTokens ?? null,
    uncachedInputTokens: result.usage?.cachedInputTokens === undefined ? null : result.usage.inputTokens - result.usage.cachedInputTokens,
    firstSemanticVisibleElapsedMs: result.streamDiagnostics?.firstSemanticVisibleElapsedMs ?? null,
    firstToolElapsedMs: result.streamDiagnostics?.firstToolElapsedMs ?? null,
  };
}
export const RUNTIME_V2_EXECUTION_ACTIONLESS_CHAR_LIMIT = 16_000;
export const RUNTIME_V2_EXECUTION_REQUIRED_ACTIONLESS_CHAR_LIMIT = 12_000;

/** Assess utility on the next decision, after admission and actual receipts. */
export function recordRuntimeV2ReasoningSample(
  live: RuntimeV2LiveExecutionState, commandKey: string, startedAt: number,
  retry: RuntimeV2NormalizedProviderResult["retry"], reused: boolean, endedAt = Date.now(),
) {
  live.reasoningSample = {
    commandKey,
    kind: retry?.reason === "reasoning_only_timeout" ? "retry" : reused ? "reuse" : "auto",
    elapsedMs: Math.max(0, endedAt - startedAt - (retry?.elapsedMs ?? 0)),
    interruptedMs: retry?.elapsedMs,
  };
}

export function beginRuntimeV2ActionReasoningScope(input: {
  live: RuntimeV2LiveExecutionState;
  aggregate?: TurnAggregateV1 | null;
  run: RuntimeV2Command["run"];
  mode: string;
  approvalKey?: string;
  compilerKey?: string;
  directPhase?: RuntimeV2Command["phase"];
  guidanceSequence?: number;
  settings: StreamSettings;
  textEnvelope: boolean;
  eligible: boolean;
}) {
  const { live, run, mode, approvalKey, compilerKey, settings, eligible, textEnvelope } = input;
  const guardReasoningOnly = eligible && settings.reasoningRequest === "auto" &&
    (!settings.localReasoningMode || settings.localReasoningMode === "auto") &&
    (mode === "execute" || mode === "validate" || mode === "analyze");
  const direct = !approvalKey && !compilerKey && !!input.directPhase;
  const boundary = approvalKey ? ["approved-plan", approvalKey, mode] : compilerKey ? ["compiler", compilerKey]
    : direct ? ["active-tools", input.directPhase, mode] : undefined;
  const scope = boundary && guardReasoningOnly ? JSON.stringify([
    run.sessionKey, run.sessionEpoch, run.turnId, run.runId, run.parentRunId, run.attemptId, boundary,
    input.guidanceSequence, settings.provider, settings.baseUrl, settings.model, settings.reasoningEffort,
    settings.toolProtocol, settings.localReasoningMode, settings.localReasoningEffort, textEnvelope,
  ]) : undefined;
  if (!scope || live.reasoningObservationScope !== scope) {
    live.consecutiveReasoningTruncations = 0;
    live.reasoningObservationScope = scope;
    delete live.reasoningCost;
    delete live.reasoningSample;
    delete live.actionReasoningScope;
  }
  const measureActionCost = !!scope && direct && !!input.aggregate;
  if (measureActionCost && live.reasoningSample) {
    const sample = live.reasoningSample;
    const productive = sample.kind === "auto" || hasProductiveAction(input.aggregate!, sample.commandKey);
    live.reasoningCost = advanceReasoningCost(live.reasoningCost, sample, productive);
    if (!productive) live.consecutiveReasoningTruncations = 0;
    delete live.reasoningSample;
    // A prior admission alone cannot extend a measured trial.
    delete live.actionReasoningScope;
  }
  const reuseReasoningFallback = !!scope && (measureActionCost
    ? shouldReuseReasoningCost(live.reasoningCost) : live.actionReasoningScope === scope);
  // A single timeout on an ordinary tool request is only a local retry.
  // Repeated stalls may carry the successful retry *after* tool admission.
  // Each next result must earn continuation again (including recovery).
  const reasoningActionScope = !direct || reuseReasoningFallback || live.consecutiveReasoningTruncations > 0
    ? scope : undefined;
  if (!compilerKey || !reuseReasoningFallback) delete live.actionReasoningScope;
  return { guardReasoningOnly, reasoningActionScope, reuseReasoningFallback, measureActionCost };
}

export function runtimeV2CurrentToolSurfaceInstruction(
  tools: readonly ToolDefinition[],
  actionRequired = false,
): string {
  const names = tools.map((tool) => tool.function.name);
  if (names.length === 0) {
    return "CURRENT_TOOL_SURFACE: this decision exposes no tools. Return your response directly; do not emit a tool name.";
  }
  return [
    `CURRENT_TOOL_SURFACE: this decision exposes exactly ${names.length} ${names.length === 1 ? "tool" : "tools"}: ${names.join(", ")}.`,
    names.includes("run_command") && names.includes("write_file")
      ? [
          "Create a file directly with write_file(path, content), including multiline JSON, scripts and fixtures.",
          names.includes("replace_in_file") && "Edit one block with replace_in_file.",
          names.includes("apply_patch") && "Use apply_patch for multiple edits.",
          "Use run_command to run programs. Pass stdin in input. Avoid cat > and <<EOF.",
        ].filter(Boolean).join(" ")
      : "",
    names.includes("tool_search")
      ? "Call tool_search if you need specialized or MCP tools not listed above."
      : "",
    actionRequired ? "This decision requires a structured tool call." : "",
  ].filter(Boolean).join(" ");
}

export function runtimeV2ExecutionEffectiveToolChoice(input: {
  readonly requested: OpenAiToolChoice | null;
  readonly tools: readonly ToolDefinition[];
  readonly textEnvelope: boolean;
  readonly forceStructuredAction?: boolean;
}): OpenAiToolChoice | null {
  if (
    !input.textEnvelope &&
    input.forceStructuredAction &&
    input.tools.length > 0
  ) {
    return "required";
  }
  return input.requested;
}

export function runtimeV2RecoveryRequiresStructuredAction(
  pressure: RuntimeV2ProviderRecoveryPressure | null | undefined,
): boolean {
  // A complete ordinary reply carries a strategy/acceptance gap, not a failed
  // structured decoding attempt. Keep prose and optional authorized actions
  // available so recovery can use its exact causal feedback.
  return !!pressure && ["empty_response", "provider_response_rejected", "output_truncated"].includes(pressure.reason);
}

export function shouldRetryRuntimeV2WithoutReasoning(input: {
  readonly finishReason: string | null | undefined;
  readonly clientStopReason?: StreamResult["clientStopReason"];
  readonly reasoningChars: number;
  readonly actionChars?: number;
  readonly toolCallCount: number;
  readonly availableToolCount: number;
  readonly reasoningRequest: string | null | undefined;
  readonly providerSupportsReasoningToggle: boolean;
  readonly structuredActionRequired?: boolean;
}): boolean {
  // A client guard is authoritative even when the transport elides private
  // reasoning or returns only whitespace. No raw reasoning is required.
  const boundedReasoningDraft = input.providerSupportsReasoningToggle &&
    (input.reasoningChars > 0 || input.clientStopReason === "reasoning_only_timeout" || input.clientStopReason === "reasoning_char_limit");
  const boundedVisibleDraft =
    input.structuredActionRequired === true &&
    Number(input.actionChars) > 0;
  return isStreamOutputLimited(input) &&
    input.toolCallCount === 0 &&
    (boundedReasoningDraft ||
      (input.availableToolCount > 0 && boundedVisibleDraft));
}

export function runtimeV2ProviderOutputWasTruncated(input: {
  readonly finishReason: string | null | undefined;
  readonly clientStopReason?: StreamResult["clientStopReason"];
  readonly toolCallCount: number;
  readonly availableToolCount: number;
}): boolean {
  return isStreamOutputLimited(input) &&
    input.toolCallCount === 0;
}

export function providerMessageChars(
  message: {
    readonly content: string | readonly {
      readonly type: string;
      readonly text?: string;
    }[];
    readonly reasoning_content?: string;
    readonly reasoning?: string;
    readonly providerAssistantReplay?: {
      readonly reasoningContent?: string;
    };
  },
): number {
  const contentChars = typeof message.content === "string"
    ? message.content.length
    : message.content.reduce(
        (sum, part) =>
          sum + (part.type === "text" ? String(part.text || "").length : 128),
        0,
      );
  return contentChars +
    String(
      message.reasoning_content ||
        message.reasoning ||
        message.providerAssistantReplay?.reasoningContent ||
        "",
    ).length;
}

export function runtimeV2ExecutionProviderOutputTokenLimit(
  command: RuntimeV2Command,
  _textEnvelope: boolean,
  budget?: Pick<RuntimeContextBudget, "outputBudget"> | null,
  actionWindow?: RuntimeV2ProviderActionWindow | null,
  options?: { readonly reasoningActive?: boolean },
): number {
  const mode = String(command.payload.mode || "").trim();
  const recoveryPressure = command.payload.recoveryPressure as RuntimeV2ProviderRecoveryPressure | undefined;
  const shrinkForRecovery =
    !!actionWindow ||
    (runtimeV2RecoveryRequiresStructuredAction(recoveryPressure) &&
      recoveryPressure?.reason !== "output_truncated");
  const answering = mode === "chat" || mode === "analyze" || mode === "conclude";
  // Answer synthesis uses the Run's output allocation, bounded by the same
  // parent-request ceiling as an ordinary observation. An action recovery
  // cap must not consume the answer budget merely because prior output was
  // truncated. The smaller conclusion value is only a no-budget fallback.
  const baseModeLimit = answering
    ? mode === "conclude" && !budget
      ? RUNTIME_V2_EXECUTION_CONCLUSION_MAX_OUTPUT_TOKENS
      : RUNTIME_V2_EXECUTION_PROVIDER_MAX_OUTPUT_TOKENS
    : shrinkForRecovery
    ? RUNTIME_V2_EXECUTION_RECOVERY_MAX_OUTPUT_TOKENS
    : mode === "validate"
      ? RUNTIME_V2_EXECUTION_VALIDATION_MAX_OUTPUT_TOKENS
      : mode === "execute"
        ? RUNTIME_V2_EXECUTION_ACTION_MAX_OUTPUT_TOKENS
        : RUNTIME_V2_EXECUTION_PROVIDER_MAX_OUTPUT_TOKENS;
  const modeLimit =
    options?.reasoningActive &&
    !answering &&
    !shrinkForRecovery &&
    (mode === "execute" || mode === "validate") &&
    (budget?.outputBudget ?? 0) > baseModeLimit
      ? RUNTIME_V2_EXECUTION_REASONING_MAX_OUTPUT_TOKENS
      : baseModeLimit;
  return Math.max(
    1,
    Math.min(
      budget?.outputBudget ??
        modeLimit,
      modeLimit,
    ),
  );
}

/**
 * Preserve configured reasoning outside a real action/recovery boundary.
 * Visible source alone does not require action decoding or a workspace effect.
 */
export function runtimeV2ExecutionReasoningRequest(input: {
  readonly configured: StreamSettings["reasoningRequest"];
  readonly providerSupportsReasoningToggle: boolean;
  readonly structuredActionRequired?: boolean;
  readonly recoveringFromRejectedAction?: boolean;
  readonly recoveryStage?: string;
  readonly actionWindow?: RuntimeV2ProviderActionWindow | null;
  readonly consecutiveReasoningTruncations?: number;
}): StreamSettings["reasoningRequest"] {
  // Semantic rejection is not evidence of a reasoning/decoder failure.
  // A configured, explicit preference always wins over adaptive decoding.
  if (
    (input.consecutiveReasoningTruncations ?? 0) >= 2 &&
    input.providerSupportsReasoningToggle &&
    input.configured === "auto"
  ) {
    return "off";
  }
  if (
    input.actionWindow &&
    input.providerSupportsReasoningToggle &&
    input.configured !== "off"
  ) {
    return "explicit";
  }
  return input.configured;
}

export function runtimeV2ProviderProtocolError(input: {
  ports: RuntimeV2ExecutionPortsInput;
  command: RuntimeV2Command;
  code:
    | "required_tool_missing"
    | "output_truncated"
    | "tool_surface_rejected"
    | "tool_arguments_rejected"
    | "repeated_action_rejected";
  requestedToolNames: readonly string[];
  allowedToolNames: readonly string[];
  detail?: string;
  preferredValidationCommand?: string;
}): RuntimeV2ProviderProtocolError {
  const message = input.detail || (
    input.code === "required_tool_missing"
      ? "The previous response did not submit the structured tool call required by the current phase."
      : input.code === "output_truncated"
        ? "The previous response reached the provider output limit before it produced a complete action or conclusion."
      : `The previous response requested unavailable tools: ${input.requestedToolNames.join(", ") || "unknown"}.`
  );
  return new RuntimeV2ProviderProtocolError(
    input.code,
    message,
    input.code === "output_truncated" ? "output_truncated" : undefined,
  );
}


export function runtimeV2ExecutionProviderDeadlineAt(
  _now: number,
  lifecycleDeadlineAt?: number,
): number | undefined {
  // Ordinary Execute has no whole-request wall-clock budget. Streaming owns a
  // phase watchdog, so a slow but active local model can keep producing output
  // without its request being canceled merely because total generation time is
  // long. An explicit caller-owned lifecycle budget remains enforceable.
  return Number.isFinite(lifecycleDeadlineAt)
    ? Number(lifecycleDeadlineAt)
    : undefined;
}

export function buildRuntimeV2ConcludePrompt(language: "zh" | "en"): string {
  return language === "en"
    ? "Tools are closed. Answer from the available evidence in the user's requested language and format."
    : "工具已关闭。请根据已有证据，按照用户要求的语言和格式直接作答。";
}

export function canRuntimeV2RequestConcludeWithProse(input: {
  readonly aggregate: TurnAggregateV1 | null;
  readonly requestMode: string;
  readonly readOnly?: boolean;
}): boolean {
  if (
    input.readOnly === true ||
    input.requestMode === "conclude" ||
    input.aggregate?.phase === "finalizing" ||
    input.aggregate?.strategy === "chat" ||
    input.aggregate?.strategy === "analyze"
  ) {
    return true;
  }
  if (input.requestMode === "observe") return false;
  if (input.requestMode === "execute" || input.requestMode === "validate") {
    if (!input.aggregate) return false;
    if (input.aggregate.strategy === "plan") {
      const coverage = deriveRuntimeV2PlanExecutionCoverage(input.aggregate);
      return Boolean(
        coverage &&
          coverage.allMutationTargetsCovered &&
          coverage.allRequiredValidationsPassed,
      );
    }
    return runtimeV2NaturalConclusionReady(input.aggregate);
  }
  return true;
}

/** A truncated response is never an exact assistant replay for a later request. */
export function normalizeRuntimeV2ExecutionResponse(
  result: StreamResult, protocolContent: string, visibleText: string, availableToolCount: number,
) {
  const outputTruncated = runtimeV2ProviderOutputWasTruncated({
    finishReason: result.finishReason,
    clientStopReason: result.clientStopReason,
    toolCallCount: result.toolCalls.length,
    availableToolCount,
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
  return result.providerAssistantReplay && !outputTruncated
    ? { ...normalized, providerAssistantReplay: result.providerAssistantReplay }
    : normalized;
}

export function buildRuntimeV2TruncationRecoveryFeedback(input: {
  readonly recoveryRequiresAction: boolean;
  readonly clientStopReason?: string | null;
  readonly toolsClosed: boolean;
}): string {
  if (input.recoveryRequiresAction) {
    return [
      input.clientStopReason
        ? `CLIENT_OUTPUT_GUARD_REACHED: the client's ${input.clientStopReason} guard ended the previous decision before a tool call.`
        : "ACTION_OUTPUT_BUDGET_EXHAUSTED: the previous attempt spent the bounded action output on reasoning or visible prose without producing a tool call.",
      "Do not repeat or explain the analysis. Submit the next required structured tool call(s) now without prose preamble.",
    ].join(" ");
  }
  return [
    input.clientStopReason
      ? `CLIENT_OUTPUT_GUARD_REACHED: the client's ${input.clientStopReason} guard ended the previous incomplete answer.`
      : "ANSWER_OUTPUT_BUDGET_EXHAUSTED: the previous attempt reached the output limit without a complete answer. Its draft is incomplete and is not an accepted conclusion.",
    "Do not repeat the analysis or continue the unfinished draft. Return one complete concise answer from the available evidence, stating any uncertainty.",
    input.toolsClosed
      ? "No tools are available in this decision."
      : "If a specific missing fact still requires verification, the currently advertised tools remain available.",
  ].join(" ");
}
